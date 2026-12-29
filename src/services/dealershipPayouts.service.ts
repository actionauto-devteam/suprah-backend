import Stripe from 'stripe';
import mongoose from 'mongoose';
import config from '../config';
import Payment from '../models/Payment.model';
import Organization from '../models/Organization.model';
import DealershipPayout, { IDealershipPayout } from '../models/DealershipPayout.model';
import AuditLog from '../models/AuditLog.model';
import SystemConfig from '../models/SystemConfig.model';
import emailService from './email.service';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { notifyOrgAdmins, safeCreateNotification } from '../utils/safeNotification';
import User from '../models/User.model';
import { SUPPORT_EMAIL } from '../utils/userMessages';
import { payoutAccountStatus } from '../utils/driverPayoutAccount';
import { isLocalServerOnLiveDatabase } from '../utils/localServer';
import {
  OwedSummary,
  PayoutPayment,
  owedFor,
  payoutAccountHold,
  payoutBankOf,
  payoutHoldMessage,
  weekStartUtah,
  normalizePayoutSchedule,
  parsePayoutScheduleInput,
  payoutCutoff,
  payoutDayLabel,
  payoutScheduleView,
  utahToday,
} from '../utils/dealershipPayouts';
import { getPlatformSettings } from './suprahPaySettings.service';
import { createPayoutAccount, payoutSetupLink } from './stripePayoutAccounts.service';
import { isStripeError, payoutSetupProblemMessage, stripeErrorForLog } from '../utils/stripeErrors';

/**
 * Suprah's payouts to dealerships (2026-11-21, decision A4): each dealership
 * connects a Stripe payout account; on its payout day (its schedule, Phase 3
 * 2026-12-01; weekly on Mondays unless a super admin set another) a super
 * admin reviews what the dealership is owed and presses Send.
 *
 * Safety: only one payout per dealership at a time; the super admin's
 * reviewed amount must match; the payout is recorded before Stripe is asked,
 * so a stop half-way never lets the same money go twice; Stripe is told not
 * to repeat the transfer; an unclear answer from Stripe leaves the payout as
 * "sending" (never "failed") until it is checked.
 */

const stripe = new Stripe(config.stripe.secretKey, { apiVersion: '2026-02-25.clover' });

const cents = (n: number) => Math.round(n * 100) / 100;
const dollars = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
/** Stripe forgets a "don't repeat this" key after about a day. */
const SAFE_RETRY_MS = 20 * 60 * 60 * 1000;

const PAYOUT_PAYMENT_FIELDS = 'organizationId status amount refundedAmount disputeStatus disputedAmount suprahFeePercent suprahFeeFixed paidAt';

/** What earlier payouts (sending or sent) covered for each payment. */
async function alreadySentByPayment(orgIds: string[]): Promise<Map<string, number>> {
  const rows: Array<{ _id: unknown; sent: number }> = await DealershipPayout.aggregate([
    { $match: { organizationId: { $in: orgIds }, status: { $in: ['sending', 'sent'] } } },
    { $unwind: '$allocations' },
    { $group: { _id: '$allocations.paymentId', sent: { $sum: '$allocations.amount' } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), cents(Number(row.sent) || 0)]));
}

/**
 * What each dealership is owed for payments paid before `cutoff` (and from
 * when it connected its payout account). A dealership's own `cutoff` (its
 * latest payout day, 2026-12-01) wins over the shared one. Two database reads
 * for all of them.
 */
export async function owedByDealership(
  orgs: Array<{ _id: unknown; payoutsStartAt?: Date | null; cutoff?: Date }>,
  cutoff: Date,
): Promise<Map<string, OwedSummary>> {
  const started = orgs.filter((org) => org.payoutsStartAt instanceof Date || org.payoutsStartAt);
  const owed = new Map<string, OwedSummary>();
  if (!started.length) return owed;

  const orgIds = started.map((org) => String(org._id));
  const startOf = new Map(started.map((org) => [String(org._id), new Date(org.payoutsStartAt as Date)]));
  const cutoffOf = new Map(started.map((org) => [String(org._id), org.cutoff ?? cutoff]));
  const latestCutoff = new Date(Math.max(...[...cutoffOf.values()].map((c) => c.getTime())));
  const [payments, alreadySent, platform] = await Promise.all([
    Payment.find({
      organizationId: { $in: orgIds },
      status: { $in: ['succeeded', 'refunded'] },
      paidAt: { $lt: latestCutoff },
    }).select(PAYOUT_PAYMENT_FIELDS).lean(),
    alreadySentByPayment(orgIds),
    getPlatformSettings(),
  ]);

  const byOrg = new Map<string, PayoutPayment[]>();
  for (const payment of payments as Array<PayoutPayment & { paidAt?: Date }>) {
    const orgId = String(payment.organizationId);
    const start = startOf.get(orgId);
    if (!start || !payment.paidAt || new Date(payment.paidAt) < start) continue;
    if (new Date(payment.paidAt) >= (cutoffOf.get(orgId) as Date)) continue;
    const list = byOrg.get(orgId) ?? [];
    list.push(payment);
    byOrg.set(orgId, list);
  }
  for (const orgId of orgIds) owed.set(orgId, owedFor(byOrg.get(orgId) ?? [], alreadySent, platform.feePercent));
  return owed;
}

/* ─────────────────────────── Payout account ─────────────────────────────── */

const isMissingAccount = (error: any) =>
  error?.code === 'resource_missing' || error?.code === 'account_invalid' || error?.type === 'StripePermissionError';

/** The dealership's payout account status (connected, ready, or what Stripe still needs). */
export async function payoutAccountFor(orgId: string) {
  const org = await Organization.findById(orgId)
    .select('suprahPay.stripeAccountId suprahPay.payoutsStartAt suprahPay.payoutConfirmedAccountId suprahPay.payoutBankChangedAt')
    .lean();
  const accountId = org?.suprahPay?.stripeAccountId;
  if (!accountId) return { connected: false as const };
  try {
    return {
      ...payoutAccountStatus(await stripe.accounts.retrieve(accountId)),
      payoutsStartAt: org?.suprahPay?.payoutsStartAt,
      // Payouts wait until a Suprah super admin confirms the account (2026-11-23).
      awaitingConfirmation: payoutAccountHold(org?.suprahPay) !== null,
    };
  } catch (error: any) {
    if (isMissingAccount(error)) {
      // A developer's computer can use the live database with another Stripe
      // account's keys, so only the live site removes a saved account (2026-12-03).
      if (isLocalServerOnLiveDatabase()) {
        logger.warn({ orgId }, "Payout account not found with this computer's Stripe keys; left as it is");
        return { connected: true as const, error: "This computer can't check the payout account. Open it on the live site." };
      }
      // The account isn't in this Stripe account any more (for example after a
      // move to a new Stripe account): set up again.
      await Organization.updateOne(
        { _id: orgId, 'suprahPay.stripeAccountId': accountId },
        { $unset: { 'suprahPay.stripeAccountId': '' } },
      );
      return { connected: false as const, needsReconnect: true };
    }
    logger.warn({ orgId, code: error?.code }, 'Could not check a dealership payout account');
    return { connected: true as const, error: "The payout account couldn't be checked just now. Try again in a moment." };
  }
}

/** Tells every Suprah super admin. A notice that fails never stops the action. */
export async function notifySuperAdmins(title: string, message: string) {
  try {
    const superAdmins = await User.find({ role: 'super_admin' }).select('_id organizationId').lean();
    await Promise.all(superAdmins.map((admin) => safeCreateNotification({
      userId: String(admin._id),
      organizationId: admin.organizationId ? String(admin.organizationId) : 'global',
      type: 'admin_system_alert',
      title,
      message,
      metadata: { route: '/admin/suprahpay' },
    })));
  } catch {
    logger.warn('Super admins were not told about a payout account change');
  }
}

/**
 * Payout account safety (2026-11-23): when a payout account is set up or
 * replaced, the dealership's admins and Suprah's super admins are told, and
 * the dealership's payouts wait until a super admin confirms the account.
 */
function alertPayoutAccountSetUp(orgId: string, dealership: string, setUpBy: string, replaced: boolean) {
  void notifyOrgAdmins(
    orgId,
    'admin_broadcast',
    'SuprahPay payout account set up',
    `${setUpBy} started setting up your dealership's SuprahPay payout account. Suprah checks it before any payout goes to it. If this wasn't expected, contact Suprah AI support at ${SUPPORT_EMAIL}.`,
    { route: '/billing' },
  );
  void notifySuperAdmins(
    'Payout account needs confirming',
    replaced
      ? `${dealership} replaced its SuprahPay payout account. Its payouts are on hold until a super admin confirms the new one in Admin, SuprahPay.`
      : `${dealership} is setting up a SuprahPay payout account. Its payouts are on hold until a super admin confirms it in Admin, SuprahPay.`,
  );
}

function alertPayoutBankChanged(orgId: string, dealership: string) {
  void notifyOrgAdmins(
    orgId,
    'admin_broadcast',
    'SuprahPay payout bank details changed',
    `The bank details on your dealership's SuprahPay payout account changed in Stripe. Suprah holds your payouts until it confirms them with you. If this wasn't expected, contact Suprah AI support at ${SUPPORT_EMAIL}.`,
    { route: '/billing' },
  );
  void notifySuperAdmins(
    'Payout bank details changed',
    `${dealership}'s payout bank details changed in Stripe since they were confirmed. Its payouts are on hold until a super admin confirms them in Admin, SuprahPay.`,
  );
}

/** A Stripe setup link for the dealership's payout account, created on first use. */
export async function payoutAccountLink(
  orgId: string,
  admin: { email?: string; name?: string } = {},
): Promise<string> {
  const adminEmail = admin.email;
  const org = await Organization.findById(orgId).select('name suprahPay.stripeAccountId suprahPay.payoutConfirmedAccountId').lean();
  if (!org) throw new ApiError(404, "Your dealership couldn't be found.");

  // Stripe's refusal (for example, payout accounts not switched on in
  // Suprah's Stripe account) is logged by type and code; the dealership's
  // admin gets a plain message, never Stripe's developer text (2026-11-23).
  const refused = (error: unknown): never => {
    if (!isStripeError(error)) throw error;
    logger.warn({ orgId, ...stripeErrorForLog(error) }, 'Dealership payout account setup refused');
    throw new ApiError(502, payoutSetupProblemMessage(error));
  };

  let accountId = org.suprahPay?.stripeAccountId;
  if (!accountId) {
    // Stripe needs a contact email for an account that receives payouts (2026-12-02).
    if (!adminEmail?.trim()) {
      throw new ApiError(400, 'Your account needs an email address before you can set up the payout account. Add one in your profile, then try again.');
    }
    const newAccountId = await createPayoutAccount(stripe, {
      kind: 'dealership',
      email: adminEmail.trim(),
      name: String(org.name || ''),
      organizationId: String(orgId),
    }).catch(refused);
    // Saved only if no other admin connected one at the same moment. Payouts
    // count payments from the first time a payout account was connected; a
    // later reconnect keeps that date, so no payment is ever skipped.
    const saved = await Organization.findOneAndUpdate(
      { _id: orgId, $or: [{ 'suprahPay.stripeAccountId': { $exists: false } }, { 'suprahPay.stripeAccountId': null }] },
      [{
        $set: {
          'suprahPay.stripeAccountId': newAccountId,
          'suprahPay.payoutsStartAt': { $ifNull: ['$suprahPay.payoutsStartAt', '$$NOW'] },
          'suprahPay.payoutAccountSetAt': '$$NOW',
        },
      }],
      { new: true, projection: { 'suprahPay.stripeAccountId': 1 } },
    ).lean();
    if (saved?.suprahPay?.stripeAccountId === newAccountId) {
      alertPayoutAccountSetUp(
        String(orgId),
        String(org.name || 'A dealership'),
        admin.name?.trim() || 'One of your admins',
        !!org.suprahPay?.payoutConfirmedAccountId,
      );
    }
    accountId = saved?.suprahPay?.stripeAccountId
      ?? (await Organization.findById(orgId).select('suprahPay.stripeAccountId').lean())?.suprahPay?.stripeAccountId
      ?? newAccountId;
  }

  const site = String(config.frontendUrl || config.corsOrigin || 'http://localhost:3000').split(',')[0].trim();
  return payoutSetupLink(
    stripe,
    accountId,
    { refresh: `${site}/billing?payoutAccount=refresh`, return: `${site}/billing?payoutAccount=done` },
    { orgId: String(orgId) },
  ).catch(refused);
}

/* ─────────────────────────── Sending a payout ───────────────────────────── */

/** What Stripe's refusal means, for the super admin. */
function stripeRefusal(error: any): { definite: boolean; message: string } {
  if (error?.code === 'balance_insufficient') {
    return {
      definite: true,
      message: "Suprah's Stripe balance doesn't have enough available money for this payout yet. Card payments take a few days to become available; try again later.",
    };
  }
  const definite = ['StripeInvalidRequestError', 'StripePermissionError', 'StripeAuthenticationError', 'StripeCardError']
    .includes(String(error?.type));
  return {
    definite,
    message: definite
      // Stripe's own text stays off the screen; its type and code are logged.
      ? "The payout wasn't sent, so no money left Suprah's account. Check that the dealership's payout account is ready, then try again. If it keeps happening, ask the Suprah developers to check the payment logs."
      : "Stripe didn't confirm the payout. It stays marked as sending so it can't be sent twice; press Check again, or look in the Stripe dashboard.",
  };
}

async function transferFor(payout: IDealershipPayout) {
  return stripe.transfers.create(
    {
      amount: Math.round(payout.amount * 100),
      currency: 'usd',
      destination: payout.stripeAccountId,
      description: `SuprahPay payout to ${payout.organizationName || 'dealership'}`.slice(0, 350),
      metadata: { payoutId: String(payout._id), organizationId: payout.organizationId },
    },
    // Stripe never makes this transfer twice, even if asked again.
    { idempotencyKey: `dealership-payout-${String(payout._id)}` },
  );
}

async function markSent(payout: IDealershipPayout, transferId: string, approvedBy: string) {
  await DealershipPayout.updateOne(
    { _id: payout._id, status: 'sending' },
    { $set: { status: 'sent', stripeTransferId: transferId, sentAt: new Date() }, $unset: { failureReason: '' } },
  );
  notifyOrgAdmins(
    payout.organizationId,
    'admin_broadcast',
    'SuprahPay payout sent',
    `Suprah sent ${dollars(payout.amount)} to your payout account for ${payout.paymentCount} card payment${payout.paymentCount === 1 ? '' : 's'}. It usually reaches your bank in 2 business days.`,
    { route: '/billing' },
  );
  AuditLog.create({
    entityType: 'Billing',
    entityId: String(payout._id),
    organizationId: payout.organizationId,
    action: 'UPDATE',
    reason: 'SuprahPay payout sent to dealership',
    performedBy: approvedBy,
    changes: { amount: payout.amount, stripeTransferId: transferId },
  }).catch(() => undefined);
}

/** The dealership's Stripe payout account, or a plain reason it can't be read. */
async function retrievePayoutAccount(accountId: string): Promise<Stripe.Account> {
  try {
    return await stripe.accounts.retrieve(accountId);
  } catch (error: any) {
    throw new ApiError(409, isMissingAccount(error)
      ? "This dealership's payout account isn't in Suprah's Stripe account. Ask them to connect it again."
      : "Stripe couldn't be reached to check the payout account. Try again in a moment.");
  }
}

async function dealershipWithPayoutAccount(orgId: string) {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, "That dealership couldn't be found.");
  const org = await Organization.findById(orgId).select('name suprahPay').lean();
  if (!org) throw new ApiError(404, "That dealership couldn't be found.");
  const accountId = org.suprahPay?.stripeAccountId;
  if (!accountId) throw new ApiError(409, "This dealership hasn't connected a Stripe payout account yet.");
  return { org, accountId, account: await retrievePayoutAccount(accountId) };
}

/**
 * What a super admin checks before confirming a payout account (2026-11-23):
 * whether it's ready, the business name and the bank it pays out to.
 */
export async function payoutAccountForAdmin(orgId: string) {
  const { org, account } = await dealershipWithPayoutAccount(orgId);
  const status = payoutAccountStatus(account);
  const bank = payoutBankOf(account);
  const confirmedBank = org.suprahPay?.payoutConfirmedBankId;
  return {
    ready: status.ready,
    needsMoreInfo: status.needsMoreInfo,
    businessName: account.business_profile?.name ?? account.company?.name ?? null,
    bank,
    hold: payoutAccountHold(org.suprahPay) ?? (confirmedBank && bank && bank.id !== confirmedBank ? 'bank_changed' : null),
    setAt: org.suprahPay?.payoutAccountSetAt ?? null,
    confirmedAt: org.suprahPay?.payoutConfirmedAt ?? null,
  };
}

/**
 * A super admin confirms the payout account they checked (2026-11-23): the
 * bank they saw must still be the one in Stripe. Payouts can then go to it;
 * the dealership's admins are told, and it's recorded.
 */
export async function confirmPayoutAccount(orgId: string, bankIdSeen: unknown, confirmedBy: string) {
  if (bankIdSeen !== undefined && bankIdSeen !== null && typeof bankIdSeen !== 'string') {
    throw new ApiError(400, 'Open the payout account again and confirm what you see.');
  }
  const { org, accountId, account } = await dealershipWithPayoutAccount(orgId);
  if (!payoutAccountStatus(account).ready) {
    throw new ApiError(409, "This dealership's payout account isn't ready yet: Stripe needs more details or is still checking them. Confirm it once it's ready.");
  }
  const bank = payoutBankOf(account);
  if ((bankIdSeen ?? null) !== (bank?.id ?? null)) {
    throw new ApiError(409, 'The bank details changed since you opened this. Close it and check them again.');
  }

  const confirmed = await Organization.findOneAndUpdate(
    { _id: orgId, 'suprahPay.stripeAccountId': accountId },
    {
      $set: {
        'suprahPay.payoutConfirmedAccountId': accountId,
        'suprahPay.payoutConfirmedBankId': bank?.id ?? null,
        'suprahPay.payoutConfirmedAt': new Date(),
        'suprahPay.payoutConfirmedBy': confirmedBy,
      },
      $unset: { 'suprahPay.payoutBankChangedAt': '' },
    },
    { new: true, projection: { _id: 1 } },
  ).lean();
  if (!confirmed) throw new ApiError(409, "This dealership's payout account changed a moment ago. Refresh and check it again.");

  AuditLog.create({
    entityType: 'Billing',
    entityId: String(orgId),
    organizationId: String(orgId),
    action: 'UPDATE',
    reason: 'SuprahPay payout account confirmed',
    performedBy: confirmedBy,
    changes: { bankLast4: bank?.last4 ?? null },
  }).catch(() => undefined);
  void notifyOrgAdmins(
    String(orgId),
    'admin_broadcast',
    'SuprahPay payout account confirmed',
    `Suprah confirmed your dealership's SuprahPay payout account${bank?.last4 ? ` (bank account ending in ${bank.last4})` : ''}. Your payouts go to it from now on. If you don't recognize it, contact Suprah AI support at ${SUPPORT_EMAIL}.`,
    { route: '/billing' },
  );
  logger.info({ orgId: String(orgId) }, 'Dealership payout account confirmed');
  return { confirmed: true as const, dealership: org.name, bankLast4: bank?.last4 ?? null };
}

/**
 * Sends a dealership what it's owed up to its latest payout day (super
 * admins). Before its payout day there is nothing to send, so the server
 * refuses too. The amount the super admin reviewed must still be right.
 */
export async function sendDealershipPayout(orgId: string, expectedAmount: unknown, approvedBy: string) {
  const { suppressExternalSideEffects } = await import('./demoWorkspace.service');
  if (await suppressExternalSideEffects(orgId)) {
    throw new ApiError(403, 'This demo dealership cannot send real payouts.');
  }
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, "That dealership couldn't be found.");
  const expected = typeof expectedAmount === 'number' ? expectedAmount : Number(expectedAmount);
  if (!Number.isFinite(expected) || expected <= 0) throw new ApiError(400, 'Send the amount you reviewed.');

  const org = await Organization.findById(orgId).select('name suprahPay').lean();
  if (!org) throw new ApiError(404, "That dealership couldn't be found.");
  const accountId = org.suprahPay?.stripeAccountId;
  if (!accountId) throw new ApiError(409, "This dealership hasn't connected a Stripe payout account yet.");

  const account = await retrievePayoutAccount(accountId);
  if (!payoutAccountStatus(account).ready) throw new ApiError(409, "This dealership's Stripe payout account isn't ready yet: Stripe needs more details or is still checking them.");

  // Payout account safety (2026-11-23): only to an account a super admin
  // confirmed, with the bank details that were confirmed.
  const hold = payoutAccountHold(org.suprahPay);
  if (hold) throw new ApiError(409, payoutHoldMessage(hold));
  const bank = payoutBankOf(account);
  const confirmedBank = org.suprahPay?.payoutConfirmedBankId;
  if (confirmedBank && bank && bank.id !== confirmedBank) {
    const flagged = await Organization.updateOne(
      { _id: orgId, 'suprahPay.payoutConfirmedBankId': confirmedBank, 'suprahPay.payoutBankChangedAt': null },
      { $set: { 'suprahPay.payoutBankChangedAt': new Date() } },
    );
    if (flagged.modifiedCount) alertPayoutBankChanged(String(orgId), String(org.name || 'A dealership'));
    throw new ApiError(409, payoutHoldMessage('bank_changed'));
  }

  // One payout at a time for this dealership (a stuck claim expires after 10 minutes).
  const claimed = await Organization.findOneAndUpdate(
    {
      _id: orgId,
      $or: [
        { 'suprahPay.payoutClaimedAt': null },
        { 'suprahPay.payoutClaimedAt': { $lt: new Date(Date.now() - CLAIM_TIMEOUT_MS) } },
      ],
    },
    { $set: { 'suprahPay.payoutClaimedAt': new Date() } },
    { new: true, projection: { _id: 1 } },
  ).lean();
  if (!claimed) throw new ApiError(409, 'A payout for this dealership is already being sent. Refresh in a moment.');

  try {
    const now = new Date();
    const schedule = normalizePayoutSchedule(org.suprahPay?.payoutSchedule);
    const cutoff = payoutCutoff(schedule, now);
    const owed = (await owedByDealership([{ _id: orgId, payoutsStartAt: org.suprahPay?.payoutsStartAt }], cutoff)).get(String(orgId));
    if (!owed || owed.amount <= 0) {
      const next = payoutScheduleView(org.suprahPay?.payoutSchedule, now).nextPayoutDay;
      throw new ApiError(409, `There is nothing to send to this dealership until its next payout day, ${payoutDayLabel(next)}.`);
    }
    if (cents(owed.amount) !== cents(expected)) {
      throw new ApiError(409, `The amount changed since the list was opened: it is now ${dollars(owed.amount)}. Refresh and check it again.`);
    }

    // Recorded before Stripe is asked: from here on this money counts as sent.
    const payout = await DealershipPayout.create({
      organizationId: String(orgId),
      organizationName: String(org.name || ''),
      cutoff,
      amount: owed.amount,
      paymentsTotal: owed.paymentsTotal,
      suprahFee: owed.suprahFee,
      adjustments: owed.adjustments,
      paymentCount: owed.paymentCount,
      allocations: owed.allocations.map((a) => ({ paymentId: new mongoose.Types.ObjectId(a.paymentId), amount: a.amount })),
      status: 'sending',
      stripeAccountId: accountId,
      approvedBy,
    });

    let transfer: Stripe.Transfer;
    try {
      transfer = await transferFor(payout);
    } catch (error: any) {
      const refusal = stripeRefusal(error);
      if (refusal.definite) {
        await DealershipPayout.updateOne({ _id: payout._id, status: 'sending' }, { $set: { status: 'failed', failureReason: refusal.message } });
      } else {
        await DealershipPayout.updateOne({ _id: payout._id }, { $set: { failureReason: refusal.message } });
      }
      logger.warn({ payoutId: payout._id, orgId, code: error?.code, type: error?.type }, 'Dealership payout not sent');
      throw new ApiError(402, refusal.message);
    }

    await markSent(payout, transfer.id, approvedBy);
    logger.info({ payoutId: payout._id, orgId, amount: payout.amount }, 'Dealership payout sent');
    return DealershipPayout.findById(payout._id).select('-allocations').lean();
  } finally {
    await Organization.updateOne({ _id: orgId }, { $set: { 'suprahPay.payoutClaimedAt': null } }).catch(() => undefined);
  }
}

/**
 * Checks a payout Stripe didn't confirm (super admins): asks Stripe again with
 * the same "don't repeat" key, so it is either confirmed or refused, never
 * sent twice. Only within a day, while Stripe still remembers the key.
 */
export async function checkSendingPayout(payoutId: string, approvedBy: string) {
  if (!mongoose.isValidObjectId(payoutId)) throw new ApiError(400, "That payout couldn't be found.");
  const payout = await DealershipPayout.findById(payoutId);
  if (!payout) throw new ApiError(404, "That payout couldn't be found.");
  if (payout.status !== 'sending') throw new ApiError(409, 'Only a payout that is still sending can be checked.');
  if (Date.now() - payout.createdAt.getTime() > SAFE_RETRY_MS) {
    throw new ApiError(409, 'This payout is too old to check here safely. Look for it in the Stripe dashboard and tell the Suprah team what you find before sending anything else.');
  }
  try {
    const transfer = await transferFor(payout);
    await markSent(payout, transfer.id, approvedBy);
  } catch (error: any) {
    const refusal = stripeRefusal(error);
    if (refusal.definite) {
      await DealershipPayout.updateOne({ _id: payout._id, status: 'sending' }, { $set: { status: 'failed', failureReason: refusal.message } });
    }
    throw new ApiError(402, refusal.message);
  }
  return DealershipPayout.findById(payout._id).select('-allocations').lean();
}

/** The latest payouts, without which payments they covered. */
export function recentPayouts(filter: Record<string, unknown>, limit: number) {
  return DealershipPayout.find(filter)
    .select('-allocations -stripeAccountId')
    .sort({ createdAt: -1 })
    .limit(Math.min(200, Math.max(1, limit)))
    .lean();
}

/* ─────────────────────── Payout schedules (Phase 3, 2026-12-01) ─────────────────────── */

/**
 * Sets a dealership's payout schedule (super admins). The dealership's admins
 * are told the new schedule and their next payout day.
 */
export async function setPayoutSchedule(orgId: string, body: unknown, updatedBy: string) {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, "That dealership couldn't be found.");
  const now = new Date();
  const parsed = parsePayoutScheduleInput(body, now);
  if (typeof parsed === 'string') throw new ApiError(400, parsed);

  const org = await Organization.findOneAndUpdate(
    { _id: orgId },
    {
      $set: {
        'suprahPay.payoutSchedule': {
          ...parsed,
          updatedAt: now,
          ...(mongoose.isValidObjectId(updatedBy) ? { updatedBy: new mongoose.Types.ObjectId(updatedBy) } : {}),
        },
      },
    },
    { new: true, projection: { name: 1 } },
  ).lean();
  if (!org) throw new ApiError(404, "That dealership couldn't be found.");

  const view = payoutScheduleView(parsed, now);
  const nextDay = view.payoutDayToday ? view.lastPayoutDay : view.nextPayoutDay;
  AuditLog.create({
    entityType: 'Billing',
    entityId: String(orgId),
    organizationId: String(orgId),
    action: 'UPDATE',
    reason: 'SuprahPay payout schedule changed',
    performedBy: updatedBy,
    changes: { schedule: view.label },
  }).catch(() => undefined);
  void notifyOrgAdmins(
    String(orgId),
    'admin_broadcast',
    'SuprahPay payout schedule changed',
    `Suprah now sends your dealership's payouts ${view.label.charAt(0).toLowerCase()}${view.label.slice(1)}. Your next payout day is ${payoutDayLabel(nextDay)}.`,
    { route: '/billing' },
  );
  logger.info({ orgId: String(orgId), schedule: view.label }, 'Dealership payout schedule changed');
  return view;
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The payout day notice (2026-12-01): on the morning of a payout day, every
 * super admin gets one bell notification and one email listing the
 * dealerships whose payout day is today and that have money to send, plus any
 * still waiting from an earlier payout day. Sent once a day, even after a
 * restart. Nothing is sent on days without a payout due.
 */
export async function sendPayoutDayNotices(now: Date = new Date()) {
  const today = utahToday(now);
  const orgs = await Organization.find({})
    .select('name status subscription.tier suprahPay')
    .sort({ name: 1 })
    .limit(1000)
    .lean();
  // Every dealership with a payout account: money it's owed is still paid
  // after SuprahPay is turned off or the dealership is archived.
  const relevant = orgs.filter((org) => !!org.suprahPay?.stripeAccountId);
  const rows = relevant.map((org) => {
    const schedule = normalizePayoutSchedule(org.suprahPay?.payoutSchedule);
    return { org, view: payoutScheduleView(schedule, now), cutoff: payoutCutoff(schedule, now) };
  });
  const owed = await owedByDealership(
    rows.map(({ org, cutoff }) => ({ _id: org._id, payoutsStartAt: org.suprahPay?.payoutsStartAt, cutoff })),
    now,
  );
  const withAmount = rows
    .map((row) => ({ ...row, amount: owed.get(String(row.org._id))?.amount ?? 0 }))
    .filter((row) => row.amount > 0);
  const dueToday = withAmount.filter((row) => row.view.lastPayoutDay === today);
  const overdue = withAmount.filter((row) => row.view.lastPayoutDay < today);
  if (!dueToday.length) return { sent: false as const, dueToday: 0, overdue: overdue.length };

  // Once a day: whoever records today's notice first sends it.
  const claim = await SystemConfig.updateOne(
    { key: `payout_day_notice:${today}` },
    { $setOnInsert: { key: `payout_day_notice:${today}`, value: { sentAt: now.toISOString(), dealerships: dueToday.length } } },
    { upsert: true },
  );
  if (!claim.upsertedCount) return { sent: false as const, alreadySent: true as const, dueToday: dueToday.length, overdue: overdue.length };

  const line = (row: (typeof withAmount)[number]) => {
    const hold = payoutAccountHold(row.org.suprahPay);
    return `${String(row.org.name || 'A dealership')}: ${dollars(row.amount)}${hold ? ' (confirm its payout account first)' : ''}`;
  };
  const total = dollars(cents(dueToday.reduce((sum, row) => sum + row.amount, 0)));
  const count = `${dueToday.length} dealership${dueToday.length === 1 ? '' : 's'}`;
  const shown = dueToday.slice(0, 5).map(line).join('; ');
  const more = dueToday.length > 5 ? `; and ${dueToday.length - 5} more` : '';
  const late = overdue.length ? ` ${overdue.length} more from an earlier payout day ${overdue.length === 1 ? 'is' : 'are'} still waiting.` : '';
  await notifySuperAdmins(
    `Payout day: ${count} to pay`,
    `${shown}${more}. Total ${total}.${late} Open Admin, SuprahPay to review and send.`,
  );

  const link = `${String(config.frontendUrl || '').replace(/\/+$/, '')}/admin/suprahpay`;
  const day = payoutDayLabel(today);
  const textLines = [
    `Today (${day}) is the payout day for ${count}. Total: ${total}.`,
    '',
    ...dueToday.map((row) => `- ${line(row)}`),
    ...(overdue.length ? ['', 'Still waiting from an earlier payout day:', ...overdue.map((row) => `- ${line(row)}`)] : []),
    '',
    `Review and send them in Admin, SuprahPay: ${link}`,
  ];
  const item = (row: (typeof withAmount)[number]) => `<li>${escapeHtml(line(row))}</li>`;
  const html = [
    `<p>Today (${escapeHtml(day)}) is the payout day for ${escapeHtml(count)}. Total: <strong>${escapeHtml(total)}</strong>.</p>`,
    `<ul>${dueToday.map(item).join('')}</ul>`,
    overdue.length ? `<p>Still waiting from an earlier payout day:</p><ul>${overdue.map(item).join('')}</ul>` : '',
    `<p><a href="${escapeHtml(link)}">Review and send them in Admin, SuprahPay</a></p>`,
  ].join('');
  const superAdmins = await User.find({ role: 'super_admin' }).select('email').lean();
  const results = await Promise.allSettled(
    superAdmins
      .filter((admin) => typeof admin.email === 'string' && admin.email.includes('@'))
      .map((admin) => emailService.sendEmail({
        to: String(admin.email),
        subject: `Suprah AI payout day: ${count} to pay (${day})`,
        text: textLines.join('\n'),
        html,
      })),
  );
  const failed = results.filter((r) => r.status === 'rejected').length;
  if (failed) logger.warn({ failed }, 'Some payout day emails were not sent');
  logger.info({ dueToday: dueToday.length, overdue: overdue.length }, 'Payout day notice sent');
  return { sent: true as const, dueToday: dueToday.length, overdue: overdue.length };
}

export { weekStartUtah };
