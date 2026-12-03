import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import Organization from '../models/Organization.model';
import { suprahPayOn } from '../services/suprahPaySettings.service';
import {
  checkSendingPayout,
  confirmPayoutAccount,
  owedByDealership,
  payoutAccountFor,
  payoutAccountLink,
  payoutAccountForAdmin,
  recentPayouts,
  sendDealershipPayout,
  setPayoutSchedule,
  weekStartUtah,
} from '../services/dealershipPayouts.service';
import { isDealershipAdmin } from './suprahPaySettings.controller';
import { normalizePayoutSchedule, payoutAccountHold, payoutCutoff, payoutScheduleView, utahToday } from '../utils/dealershipPayouts';

/**
 * Suprah's payouts to dealerships (2026-11-21), on each dealership's payout
 * schedule (2026-12-01). Dealership routes sit behind the payments router's
 * staff check (connecting needs a dealership admin); super admin routes behind
 * the admin router's super-admin check.
 */

const orgIdOf = (req: Request) => {
  const orgId = req.orgId;
  if (!orgId || !mongoose.isValidObjectId(orgId)) throw new ApiError(400, 'Choose a dealership first.');
  return orgId;
};

/* ─────────────────────────── Dealerships ────────────────────────────────── */

/** GET /api/payments/payout-account: is the dealership's Stripe payout account set up? */
export const getDealershipPayoutAccount = asyncHandler(async (req: Request, res: Response) => {
  res.json(new ApiResponse(200, await payoutAccountFor(orgIdOf(req)), 'Payout account'));
});

/** POST /api/payments/payout-account/connect (dealership admins): a Stripe setup link. */
export const connectDealershipPayoutAccount = asyncHandler(async (req: Request, res: Response) => {
  if (!isDealershipAdmin(req)) throw new ApiError(403, "Only your dealership's admins can set up the payout account.");
  // Who set it up goes in the alert to the dealership's admins (2026-11-23).
  const url = await payoutAccountLink(orgIdOf(req), { email: req.user?.email, name: req.user?.name });
  res.json(new ApiResponse(200, { url }, 'Payout account setup link'));
});

/**
 * GET /api/payments/payouts: what Suprah owes the dealership now, what next
 * week's payout covers so far, and its payout history.
 */
export const getDealershipPayouts = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgIdOf(req);
  const org = await Organization.findById(orgId)
    .select('suprahPay.payoutsStartAt suprahPay.stripeAccountId suprahPay.payoutSchedule.frequency suprahPay.payoutSchedule.weekday suprahPay.payoutSchedule.monthDay suprahPay.payoutSchedule.anchor')
    .lean();
  if (!org) throw new ApiError(404, "Your dealership couldn't be found.");

  const now = new Date();
  const cutoff = payoutCutoff(normalizePayoutSchedule(org.suprahPay?.payoutSchedule), now);
  const starts = [{ _id: orgId, payoutsStartAt: org.suprahPay?.payoutsStartAt }];
  const [dueNow, everything, history] = await Promise.all([
    owedByDealership(starts, cutoff),
    owedByDealership(starts, new Date()),
    recentPayouts({ organizationId: String(orgId) }, 20),
  ]);
  const summary = (owed?: { amount: number; paymentCount: number; heldCount: number }) => ({
    amount: owed?.amount ?? 0,
    paymentCount: owed?.paymentCount ?? 0,
    heldCount: owed?.heldCount ?? 0,
  });

  res.json(new ApiResponse(200, {
    payoutAccountConnected: !!org.suprahPay?.stripeAccountId,
    payoutsStartAt: org.suprahPay?.payoutsStartAt ?? null,
    /** Everything Suprah owes the dealership right now. */
    balance: summary(everything.get(String(orgId))),
    /**
     * Paid before the latest payout day (Utah time): goes in the next payout
     * once approved. Named thisWeek from when every payout was weekly.
     */
    thisWeek: { ...summary(dueNow.get(String(orgId))), cutoff },
    /** The dealership's payout schedule and payout days (2026-12-01). */
    schedule: payoutScheduleView(org.suprahPay?.payoutSchedule, now),
    history: history.map((p) => ({
      _id: String(p._id),
      amount: p.amount,
      paymentsTotal: p.paymentsTotal,
      suprahFee: p.suprahFee,
      adjustments: p.adjustments ?? 0,
      paymentCount: p.paymentCount,
      status: p.status,
      cutoff: p.cutoff,
      sentAt: p.sentAt ?? null,
      createdAt: p.createdAt,
    })),
  }, 'Payouts'));
});

/* ─────────────────────────── Super admins ───────────────────────────────── */

/**
 * GET /api/admin/suprahpay/payouts: the payouts list (each dealership on its own payout days), one row per dealership
 * with SuprahPay on or a payout account, and the latest payouts. An archived
 * dealership stays on the list while Suprah still owes it money, or a payment
 * is on hold for a dispute (2026-11-23).
 */
export const listPayoutsForAdmin = asyncHandler(async (_req: Request, res: Response) => {
  const orgs = await Organization.find({})
    .select('name status subscription.tier suprahPay')
    .sort({ name: 1 })
    .limit(1000)
    .lean();
  const relevant = orgs.filter((org) => suprahPayOn(org) || org.suprahPay?.stripeAccountId);
  const now = new Date();
  const today = utahToday(now);
  const cutoff = weekStartUtah(now);
  // Each dealership's own payout days (2026-12-01).
  const scheduleOf = new Map(relevant.map((org) => {
    const schedule = normalizePayoutSchedule(org.suprahPay?.payoutSchedule);
    return [String(org._id), { view: payoutScheduleView(schedule, now), cutoff: payoutCutoff(schedule, now) }];
  }));
  const [owed, history] = await Promise.all([
    owedByDealership(
      relevant.map((org) => ({ _id: org._id, payoutsStartAt: org.suprahPay?.payoutsStartAt, cutoff: scheduleOf.get(String(org._id))?.cutoff })),
      cutoff,
    ),
    recentPayouts({}, 50),
  ]);
  const listed = relevant.filter((org) => {
    if (org.status !== 'archived') return true;
    const row = owed.get(String(org._id));
    return !!row && (row.amount !== 0 || row.heldCount > 0);
  });

  res.json(new ApiResponse(200, {
    cutoff,
    dealerships: listed.map((org) => {
      const row = owed.get(String(org._id));
      const planned = scheduleOf.get(String(org._id));
      const view = planned?.view ?? payoutScheduleView(undefined, now);
      return {
        // Payout schedule (2026-12-01): Send shows from the payout day until it's sent.
        schedule: view,
        payoutCutoff: planned?.cutoff ?? cutoff,
        overdue: (row?.amount ?? 0) > 0 && view.lastPayoutDay < today,
        _id: String(org._id),
        name: org.name,
        archived: org.status === 'archived',
        suprahPayOn: suprahPayOn(org),
        payoutAccountConnected: !!org.suprahPay?.stripeAccountId,
        // Held until a super admin confirms the payout account (2026-11-23).
        payoutAccountHold: payoutAccountHold(org.suprahPay),
        payoutAccountSetAt: org.suprahPay?.payoutAccountSetAt ?? null,
        sending: !!org.suprahPay?.payoutClaimedAt,
        amount: row?.amount ?? 0,
        paymentsTotal: row?.paymentsTotal ?? 0,
        suprahFee: row?.suprahFee ?? 0,
        adjustments: row?.adjustments ?? 0,
        paymentCount: row?.paymentCount ?? 0,
        heldCount: row?.heldCount ?? 0,
      };
    }),
    history: history.map((p) => ({
      _id: String(p._id),
      organizationId: p.organizationId,
      organizationName: p.organizationName,
      amount: p.amount,
      paymentCount: p.paymentCount,
      status: p.status,
      failureReason: p.failureReason ?? null,
      cutoff: p.cutoff,
      sentAt: p.sentAt ?? null,
      createdAt: p.createdAt,
    })),
  }, 'Dealership payouts'));
});

/** POST /api/admin/suprahpay/payouts/:orgId/send  { amount } — the amount the super admin reviewed. */
export const sendPayoutForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const payout = await sendDealershipPayout(req.params.orgId, req.body?.amount, String(req.user?._id));
  res.json(new ApiResponse(200, payout, 'Payout sent'));
});

/**
 * PUT /api/admin/suprahpay/payouts/:orgId/schedule
 * { frequency: 'weekly' | 'biweekly', weekday: 1–7 } or { frequency: 'monthly', monthDay: 1–28 }
 */
export const setPayoutScheduleForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const schedule = await setPayoutSchedule(req.params.orgId, req.body, String(req.user?._id));
  res.json(new ApiResponse(200, schedule, 'Payout schedule saved'));
});

/** GET /api/admin/suprahpay/payouts/:orgId/payout-account — what to check before confirming it. */
export const getPayoutAccountForAdmin = asyncHandler(async (req: Request, res: Response) => {
  res.json(new ApiResponse(200, await payoutAccountForAdmin(req.params.orgId), 'Payout account'));
});

/** POST /api/admin/suprahpay/payouts/:orgId/confirm-account  { bankId } — the bank the super admin checked. */
export const confirmPayoutAccountForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const result = await confirmPayoutAccount(req.params.orgId, req.body?.bankId, String(req.user?._id));
  res.json(new ApiResponse(200, result, 'Payout account confirmed'));
});

/** POST /api/admin/suprahpay/payouts/record/:payoutId/check — a payout Stripe didn't confirm. */
export const checkPayoutForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const payout = await checkSendingPayout(req.params.payoutId, String(req.user?._id));
  res.json(new ApiResponse(200, payout, 'Payout confirmed'));
});

