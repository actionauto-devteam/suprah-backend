import { Request, Response } from 'express';
import Stripe from 'stripe';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import DriverPayout, { IDriverPayout } from '../models/DriverPayout.model';
import Load from '../models/Load.model';
import User, { IUser } from '../models/User.model';
import { safeCreateNotification } from '../utils/safeNotification';
import activityService from '../services/activity.service';
import config from '../config';
import logger from '../utils/logger';
import { getSignedProofUrl } from '../utils/signedUrlCache';
import { payoutAccountStatus, payoutFailedNotice } from '../utils/driverPayoutAccount';
import { isLocalServerOnLiveDatabase } from '../utils/localServer';
import { driverPayoutFailureReason, isDriverAccountProblem, isStripeError, isTemporaryStripeError, payoutSetupProblemMessage, stripeErrorForLog } from '../utils/stripeErrors';
import Payment from '../models/Payment.model';
import { driverPayGate } from '../utils/loadBilling';
import { loadBillingOn } from '../services/loadBilling.service';
import { createPayoutAccount, payoutSetupLink } from '../services/stripePayoutAccounts.service';

const stripe = new Stripe(config.stripe.secretKey, {
  apiVersion: "2026-02-25.clover",
});

const getUserId = (req: Request): string => {
  const userId = (req.user as IUser)?._id?.toString();
  if (!userId) throw new ApiError(401, "Your session has ended. Please sign in again.");
  return userId;
};

// The payout lists never show drawn signatures or condition-report photos
// (the review page loads one load in full), so they are left out to keep the
// lists light.
const PAYOUT_LIST_OMITTED_FIELDS =
  "-contract.signatureDataUrl -driverContract.signatureDataUrl -conditionReports -deliverySignature.signatureDataUrl";

const getDeliverableLoads = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId as string;

  // Ready to pay: the driver completed delivery and Dispatch confirmed the
  // proof-of-delivery photo. Unconfirmed proofs are in Pending Proofs.
  const deliverableFilter = {
    organizationId: orgId,
    assignedDriverId: { $exists: true, $ne: null },
    status: "Delivered",
    "proofOfDelivery.confirmedAt": { $exists: true, $ne: null },
  };

  const loads = await Load.find(deliverableFilter)
    .select(PAYOUT_LIST_OMITTED_FIELDS)
    .populate('assignedDriverId', 'name email stripeConnectAccountId')
    .sort({ deliveredAt: -1, createdAt: -1 })
    .lean();

  const allItems = loads.map((l: any) => ({
    ...l,
    _type: 'load',
    trackingNumber: l.loadNumber,
    origin: l.pickupLocation ? `${l.pickupLocation.city}, ${l.pickupLocation.state}` : undefined,
    destination: l.deliveryLocation ? `${l.deliveryLocation.city}, ${l.deliveryLocation.state}` : undefined,
  }));

  const allIds = allItems.map((i) => i._id);
  const existingPayouts = await DriverPayout.find({ organizationId: orgId, loadId: { $in: allIds } }).lean();
  // Whether SuprahPay can pay each driver now, and why not (2026-11-25): one read for all the invoices.
  const invoiceIds = allItems.map((i: any) => i.billing?.invoiceId).filter(Boolean);
  const invoices = invoiceIds.length ? await Payment.find({ _id: { $in: invoiceIds } }).select('status').lean() : [];
  const invoiceStatus = new Map(invoices.map((p: any) => [String(p._id), String(p.status)]));
  const billingOn = await loadBillingOn(orgId);
  const payoutByEntity: Record<string, any> = {};
  existingPayouts.forEach((p) => { payoutByEntity[p.loadId.toString()] = p; });

  const result = await Promise.all(
    allItems.map(async (s) => {
      let item: any = {
        ...s,
        existingPayout: payoutByEntity[s._id.toString()] || null,
        pendingConfirmation: !!(s.proofOfDelivery?.imageUrl && !s.proofOfDelivery?.confirmedAt),
        driverPay: billingOn
          ? driverPayGate(s as any, invoiceStatus.get(String((s as any).billing?.invoiceId ?? '')))
          : { ok: false, code: 'suprahpay_off', message: "SuprahPay isn't turned on for your dealership yet." },
      };
      if (item.proofOfDelivery?.imageUrl) {
        const signed = await getSignedProofUrl(item.proofOfDelivery.imageUrl);
        if (signed) item = { ...item, proofOfDelivery: { ...item.proofOfDelivery, imageUrl: signed } };
      }
      return item;
    })
  );

  res.json(new ApiResponse(200, result, 'Deliverable loads fetched successfully'));
});

// Same roles as the routes' staffOnly check.
const PAYOUT_STAFF_ROLES = ['super_admin', 'admin', 'employee'];

/**
 * GET /driver-payouts/pending-proofs
 * Delivered loads whose proof-of-delivery photo Dispatch hasn't confirmed yet.
 * Staff only (the route checks this too): the list shows drivers' names,
 * emails and delivery photos, so customers and drivers never see it.
 */
const getPendingProofs = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId as string;
  const role = (req.user as IUser)?.role;
  const isStaff =
    PAYOUT_STAFF_ROLES.includes(String(role ?? '')) ||
    PAYOUT_STAFF_ROLES.includes(String(req.orgRole ?? ''));
  if (!isStaff) {
    throw new ApiError(403, "Only your organization's staff can view delivery proofs.");
  }

  const proofFilter: Record<string, any> = {
    organizationId: orgId,
    "proofOfDelivery.imageUrl": { $exists: true, $ne: "" },
    "proofOfDelivery.confirmedAt": { $exists: false },
  };

  const loads = await Load.find(proofFilter)
    .select(PAYOUT_LIST_OMITTED_FIELDS)
    .populate('assignedDriverId', 'name email')
    .sort({ 'proofOfDelivery.submittedAt': -1 })
    .lean();

  const signUrl = async (item: any): Promise<any> => {
    if (item.proofOfDelivery?.imageUrl) {
      const signed = await getSignedProofUrl(item.proofOfDelivery.imageUrl);
      if (signed) return { ...item, proofOfDelivery: { ...item.proofOfDelivery, imageUrl: signed } };
    }
    return item;
  };

  const normalizedLoads = loads.map((l: any) => ({
    ...l,
    _type: "load",
    trackingNumber: l.loadNumber,
    origin: l.pickupLocation
      ? `${l.pickupLocation.city}, ${l.pickupLocation.state}`
      : undefined,
    destination: l.deliveryLocation
      ? `${l.deliveryLocation.city}, ${l.deliveryLocation.state}`
      : undefined,
  }));

  const combined = await Promise.all(
    normalizedLoads
      .sort((a: any, b: any) => new Date(b.proofOfDelivery?.submittedAt).getTime() - new Date(a.proofOfDelivery?.submittedAt).getTime())
      .map(signUrl)
  );

  res.json(
    new ApiResponse(200, combined, "Pending proofs fetched successfully"),
  );
});

/**
 * GET /driver-payouts/org-admins
 */
const getOrgAdmins = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId as string;
  const admins = await User.find({
    organizationId: orgId,
    role: { $in: ["admin", "super_admin", "employee"] },
    isActive: true,
  })
    .select("_id name email role")
    .lean();
  res.json(new ApiResponse(200, admins, "Org admins fetched"));
});

// A payout attempt that stopped without finishing (server restart) stops
// blocking new attempts for the load after this long.
const PAYOUT_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;

/** What staff see when Stripe didn't confirm a driver payout (2026-12-03). */
const UNCONFIRMED_PAYOUT =
  "Stripe didn't confirm this payout, so it may or may not have been sent. Press Send again: Suprah checks with Stripe first and repeats the same payout, so the driver is never paid twice.";

/**
 * The transfer Stripe already made for this payout, if any: found among the
 * driver's recent transfers by the payout id Suprah puts on every transfer.
 */
async function transferMadeFor(destination: string, payoutId: string): Promise<string | null> {
  let recent: Stripe.ApiList<Stripe.Transfer>;
  try {
    recent = await stripe.transfers.list({ destination, limit: 100 });
  } catch (error) {
    logger.warn({ payoutId, ...stripeErrorForLog(error) }, 'Could not check Stripe for an earlier driver payout');
    throw new ApiError(502, "Stripe couldn't be reached to check the earlier payout, so nothing was sent. Try again in a moment.");
  }
  return recent.data.find((transfer) => transfer.metadata?.payoutId === payoutId)?.id ?? null;
}

/**
 * Saves a payout Stripe has sent as paid. If saving fails, it's tried once
 * more as a direct update; if that fails too, the payout stays "sending" (so
 * Send checks Stripe first and finds this transfer) and the developers are told
 * in the log. Never throws: the money has already gone out.
 */
async function savePaid(payout: IDriverPayout, transferId: string): Promise<void> {
  const paidAt = new Date();
  payout.stripeTransferId = transferId;
  payout.status = 'paid';
  payout.paidAt = paidAt;
  payout.failureReason = undefined;
  try {
    await payout.save();
    return;
  } catch (error) {
    logger.warn({ error, payoutId: payout._id, transferId }, 'Sent driver payout not saved; trying again');
  }
  try {
    await DriverPayout.updateOne(
      { _id: payout._id },
      { $set: { status: 'paid', stripeTransferId: transferId, paidAt }, $unset: { failureReason: '' } },
    );
  } catch (error) {
    logger.error({ error, payoutId: payout._id, transferId }, 'Driver payout SENT by Stripe but not saved as paid: it stays "sending" until checked');
  }
}

/**
 * POST /driver-payouts
 */
const createPayout = asyncHandler(async (req: Request, res: Response) => {
  const userId = getUserId(req);
  const orgId = req.orgId as string;
  const { loadId, driverId, amount, description, notes } = req.body;

  if (!loadId || !driverId) {
    throw new ApiError(400, 'Choose the load and driver.');
  }
  if (!(await loadBillingOn(orgId))) {
    throw new ApiError(403, "SuprahPay isn't turned on for your dealership yet, so drivers can't be paid through it.");
  }
  const { suppressExternalSideEffects } = await import('../services/demoWorkspace.service');
  if (await suppressExternalSideEffects(orgId)) {
    throw new ApiError(403, 'This demo dealership cannot send real payouts.');
  }

  const load = await Load.findOne({ _id: loadId, organizationId: orgId, status: 'Delivered' });
  if (!load) throw new ApiError(404, 'This load can\'t be paid out yet. Payouts are only possible for loads that were delivered and confirmed in your organization.');
  if (!load.proofOfDelivery?.confirmedAt) {
    throw new ApiError(409, `Load ${load.loadNumber} can't be paid yet. Confirm the driver's proof-of-delivery photo first (Pending Proofs), then pay the driver.`);
  }

  if (!load.assignedDriverId || load.assignedDriverId.toString() !== driverId) {
    throw new ApiError(400, 'Payouts can only go to the driver who delivered this load.');
  }

  // The driver is paid the load's carrier pay, once its shipping is paid
  // (by the customer, or by the dealership's bill from Suprah), 2026-11-25.
  const invoice = load.billing?.invoiceId ? await Payment.findById(load.billing.invoiceId).select('status').lean() : null;
  const gate = driverPayGate(load as any, invoice?.status);
  if (!gate.ok) throw new ApiError(409, gate.message);
  const numericAmount = gate.amount;
  if (amount !== undefined && amount !== null && Math.round(Number(amount) * 100) !== Math.round(numericAmount * 100)) {
    throw new ApiError(409, `The driver's pay for load ${load.loadNumber} is $${numericAmount.toFixed(2)} now. Refresh and check it again.`);
  }

  // Drivers are a shared platform-wide pool — payable by any org that had them on a load.
  const driver = await User.findOne({ _id: driverId, role: 'driver' });
  if (!driver) throw new ApiError(404, "We couldn't find this driver's account. It may have been deactivated.");
  if (!driver.stripeConnectAccountId) throw new ApiError(400, 'This driver hasn\'t set up their payout account yet. Ask them to finish payout setup in the Driver Portal settings.');

  // One payout attempt at a time per load, so two clicks (or two admins at
  // once) can't both send money. Released when this attempt ends.
  const claimed = await Load.findOneAndUpdate(
    {
      _id: load._id,
      organizationId: orgId,
      $or: [
        { payoutClaimedAt: null },
        { payoutClaimedAt: { $lt: new Date(Date.now() - PAYOUT_CLAIM_TIMEOUT_MS) } },
      ],
    },
    { $set: { payoutClaimedAt: new Date() } },
    { timestamps: false },
  );
  if (!claimed) {
    throw new ApiError(409, `A payout for load ${load.loadNumber} is already being sent. Refresh the page to see its status.`);
  }
  const releaseClaim = () =>
    Load.updateOne({ _id: load._id }, { $unset: { payoutClaimedAt: '' } }, { timestamps: false }).catch((error) => {
      logger.error({ error, loadId: load._id }, 'Non-fatal: failed to release the payout claim on a load');
    });

  try {
  // A payout is sent once (2026-12-03). A paid one, or one Stripe already made
  // a transfer for, is never sent again. One still "sending" is an earlier
  // Send that Stripe didn't confirm: Stripe is asked first whether it sent it,
  // and only if not is the SAME payout repeated, which Stripe never sends twice.
  const earlier = await DriverPayout.findOne({ organizationId: orgId, loadId, status: { $in: ['paid', 'processing'] } });
  if (earlier && (earlier.status === 'paid' || earlier.stripeTransferId)) {
    throw new ApiError(400, 'A payout for this load was already paid.');
  }
  if (earlier && Math.round(Number(earlier.amount) * 100) !== Math.round(numericAmount * 100)) {
    throw new ApiError(409, `An earlier payout of $${Number(earlier.amount).toFixed(2)} for load ${load.loadNumber} wasn't confirmed by Stripe, and the driver's pay is $${numericAmount.toFixed(2)} now. Ask the Suprah developers to check it before sending.`);
  }

  if (earlier) {
    const alreadySent = await transferMadeFor(driver.stripeConnectAccountId, String(earlier._id));
    if (alreadySent) {
      await savePaid(earlier, alreadySent);
      logger.info({ payoutId: earlier._id, driverId }, 'Driver payout was already sent: marked paid');
      res.status(201).json(new ApiResponse(201, earlier, 'This payout was already sent'));
      return;
    }
  }

  const payout = earlier ?? await DriverPayout.create({
    organizationId: orgId,
    loadId,
    driverId,
    driverName: driver.name,
    driverEmail: driver.email,
    amount: numericAmount,
    currency: 'usd',
    description: description || `Payout for load ${load.loadNumber}`,
    status: 'processing',
    notes,
    createdBy: userId,
  });

  let transferId: string;
  try {
    const transfer = await stripe.transfers.create(
      {
        amount: Math.round(numericAmount * 100),
        currency: "usd",
        destination: driver.stripeConnectAccountId,
        description: payout.description,
        metadata: { payoutId: payout._id.toString(), loadId: loadId.toString() },
      },
      // A retried request for this same payout never sends a second transfer.
      { idempotencyKey: `driver-payout-${payout._id.toString()}` },
    );
    transferId = transfer.id;
  } catch (stripeError: any) {
    if (!isStripeError(stripeError) || isTemporaryStripeError(stripeError)) {
      // Stripe may or may not have sent it: the payout stays "sending", so it
      // can't be sent as a new payout, and the next Send checks first.
      payout.failureReason = UNCONFIRMED_PAYOUT;
      logger.warn({ payoutId: payout._id, ...stripeErrorForLog(stripeError) }, 'Driver payout not confirmed by Stripe');
      await payout.save().catch((error: unknown) => logger.error({ error, payoutId: payout._id }, 'Could not note an unconfirmed driver payout'));
      throw new ApiError(502, UNCONFIRMED_PAYOUT);
    }
    payout.status = "failed";
    // Plain words on the payout (staff and the driver see it); Stripe's own
    // text stays out of it and out of the log.
    payout.failureReason = driverPayoutFailureReason(stripeError);
    logger.warn({ payoutId: payout._id, ...stripeErrorForLog(stripeError) }, "Driver payout not sent");
    await payout.save();
    // The driver is told only when their payout account is the problem, so
    // they can fix it; not when Suprah's available balance is short or Stripe
    // couldn't be reached, which staff handle by sending again (2026-12-03).
    if (isDriverAccountProblem(stripeError)) {
      safeCreateNotification({
        userId: driverId,
        organizationId: orgId,
        type: 'driver_payout',
        ...payoutFailedNotice(load.loadNumber, numericAmount),
        metadata: { loadId, amount: numericAmount, payoutId: payout._id.toString(), route: '/driver/settings' },
      });
    }
    // Staff see the real reason (2026-12-03): it used to always say to check
    // the driver's payout account, even when Suprah's balance was short.
    throw new ApiError(402, `${payout.failureReason} The failure was recorded on the payout.`);
  }

  // Stripe sent the money: from here on the payout is paid, whatever happens
  // next. A hiccup in the steps below is logged for the developers and never
  // marks it failed, so Send can't pay the driver twice (2026-12-03).
  await savePaid(payout, transferId);

  safeCreateNotification({
    userId: driverId,
    organizationId: orgId,
    type: 'driver_payout',
    title: 'Payout Received',
    message: `You received a payout of $${numericAmount.toFixed(2)} for load ${load.loadNumber}`,
    metadata: { loadId, amount: numericAmount },
  });

  try {
    await activityService.logFinancialActivity(driverId, orgId, 'payout_received', numericAmount, `Received payout for load ${load.loadNumber}`, { loadId: load._id.toString(), payoutId: payout._id.toString() });
  } catch (error) {
    logger.warn({ error, payoutId: payout._id }, 'Driver payout sent; its activity entry was not saved');
  }

  logger.info(
    { payoutId: payout._id, driverId, amount: numericAmount },
    "Driver payout sent successfully",
  );

  res.status(201).json(new ApiResponse(201, payout, 'Payout sent successfully'));
  } finally {
    await releaseClaim();
  }
});

const VALID_PAYOUT_STATUSES = ["pending", "processing", "paid", "failed"] as const;

const getPayouts = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId as string;
  const { status, driverId } = req.query;
  const isReportRequest = req.query.report === 'true';

  if (status && status !== 'all' && !VALID_PAYOUT_STATUSES.includes(status as any)) {
    throw new ApiError(400, `That payout status filter isn't recognized. Choose one of: all, ${VALID_PAYOUT_STATUSES.join(', ')}.`);
  }

  const filter: Record<string, any> = { organizationId: orgId };
  if (status && status !== 'all') filter.status = status;
  if (driverId) filter.driverId = driverId;

  const dateParam = (req.query.date as string | undefined)?.trim();
  const dateMatch = dateParam?.match(/^(\d{4})-(\d{2})$/);
  const year = Number(req.query.year ?? dateMatch?.[1]);
  const month = Number(req.query.month ?? dateMatch?.[2]);

  if (Number.isInteger(year) && Number.isInteger(month) && month >= 1 && month <= 12) {
    filter.createdAt = {
      $gte: new Date(Date.UTC(year, month - 1, 1)),
      $lt: new Date(Date.UTC(year, month, 1)),
    };
  }

  const requestedLimit = parseInt(req.query.limit as string) || (isReportRequest ? 5000 : 200);
  const limit = Math.min(isReportRequest ? 5000 : 500, Math.max(1, requestedLimit));
  const skip = Math.max(0, parseInt(req.query.skip as string) || 0);

  const [payouts, total, summaryRows] = await Promise.all([
    DriverPayout.find(filter)
      .populate('driverId', 'name email avatar phone')
      .populate(
        'loadId',
        'loadNumber status pricing pickupLocation deliveryLocation vehicles deliveredAt createdAt',
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    DriverPayout.countDocuments(filter),
    DriverPayout.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          totalPayouts: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          totalPaid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amount', 0] } },
          totalPending: {
            $sum: { $cond: [{ $in: ['$status', ['pending', 'processing']] }, '$amount', 0] },
          },
          countPaid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
          countPending: {
            $sum: { $cond: [{ $in: ['$status', ['pending', 'processing']] }, 1, 0] },
          },
          countFailed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
          uniqueDrivers: { $addToSet: '$driverId' },
        },
      },
    ]),
  ]);

  const aggregate = summaryRows[0] ?? {};
  const totalPayouts = aggregate.totalPayouts ?? 0;
  const summary = {
    totalPayouts,
    totalDrivers: aggregate.uniqueDrivers?.length ?? 0,
    totalAmount: aggregate.totalAmount ?? 0,
    totalPaid: aggregate.totalPaid ?? 0,
    totalPending: aggregate.totalPending ?? 0,
    countPaid: aggregate.countPaid ?? 0,
    countPending: aggregate.countPending ?? 0,
    countFailed: aggregate.countFailed ?? 0,
    averagePayout: totalPayouts ? (aggregate.totalAmount ?? 0) / totalPayouts : 0,
  };

  // Preserve the legacy array response for existing payout screens.
  // Reports receive a richer paginated object only when report=true.
  if (!isReportRequest) {
    return res.json(new ApiResponse(200, payouts, 'Payouts fetched successfully'));
  }

  return res.json(
    new ApiResponse(
      200,
      { payouts, total, summary, page: Math.floor(skip / limit) + 1, limit },
      'Report payouts fetched successfully',
    ),
  );
});

const getPayoutStats = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId as string;
  const stats = await DriverPayout.aggregate([
    { $match: { organizationId: orgId } },
    { $group: { _id: '$status', count: { $sum: 1 }, totalAmount: { $sum: '$amount' } } },
  ]);

  const result = { totalPaid: 0, totalPending: 0, countPaid: 0, countPending: 0, countFailed: 0 };
  stats.forEach((s) => {
    if (s._id === 'paid') { result.totalPaid = s.totalAmount; result.countPaid = s.count; }
    else if (['pending', 'processing'].includes(s._id)) { result.totalPending += s.totalAmount; result.countPending += s.count; }
    else if (s._id === 'failed') { result.countFailed = s.count; }
  });

  res.json(new ApiResponse(200, result, 'Stats fetched'));
});

const initiateDriverOnboarding = asyncHandler(async (req: Request, res: Response) => {
  const userId = getUserId(req);
  const user = await User.findById(userId);
  if (!user || user.role !== 'driver') throw new ApiError(403, 'Payout details are only available on driver accounts.');

  // Stripe's refusal (for example, payout accounts not switched on in
  // Suprah's Stripe account) is logged by type and code; the driver gets a
  // plain message, never Stripe's developer text (2026-11-23).
  const refused = (error: unknown): never => {
    if (!isStripeError(error)) throw error;
    logger.warn({ userId, ...stripeErrorForLog(error) }, 'Driver payout account setup refused');
    throw new ApiError(502, payoutSetupProblemMessage(error));
  };

  let accountId = user.stripeConnectAccountId;
  if (!accountId) {
    // Created with Stripe's Accounts v2 (2026-12-02); see stripePayoutAccounts.service.
    accountId = await createPayoutAccount(stripe, { kind: 'driver', email: user.email, userId: String(userId) }).catch(refused);
    user.stripeConnectAccountId = accountId;
    await user.save();
  }

  const frontendUrl = (config.frontendUrl || config.corsOrigin || 'http://localhost:3000').split(',')[0].trim();
  const url = await payoutSetupLink(
    stripe,
    accountId,
    { refresh: `${frontendUrl}/driver/settings?stripe=refresh`, return: `${frontendUrl}/driver/settings?stripe=success` },
    { userId: String(userId) },
  ).catch(refused);

  res.json(new ApiResponse(200, { url }, 'URL generated'));
});

const getMyPayouts = asyncHandler(async (req: Request, res: Response) => {
  const userId = getUserId(req);
  const payouts = await DriverPayout.find({ driverId: userId })
    .populate('loadId', 'loadNumber pickupLocation deliveryLocation')
    .sort({ createdAt: -1 });
  res.json(new ApiResponse(200, payouts, 'Payouts fetched'));
});

const getDriverConnectStatus = asyncHandler(async (req: Request, res: Response) => {
  const userId = getUserId(req);
  const user = await User.findById(userId);
  if (!user?.stripeConnectAccountId) return res.json(new ApiResponse(200, { connected: false }, 'Not connected'));

  try {
    const account = await stripe.accounts.retrieve(user.stripeConnectAccountId);
    res.json(new ApiResponse(200, payoutAccountStatus(account), 'Status retrieved'));
  } catch (err: any) {
    // The account is gone, or it's in another Stripe account (Stripe says
    // account_invalid), for example after a move to a new one: the driver can
    // connect again. Only the live site removes a saved account, because a
    // developer's computer can use the live database with other keys (2026-12-03).
    const accountMissing = err?.code === 'resource_missing' || err?.code === 'account_invalid';
    if (accountMissing && !isLocalServerOnLiveDatabase()) {
      user.stripeConnectAccountId = undefined; await user.save();
      return res.json(new ApiResponse(200, { connected: false }, 'Account deleted'));
    }
    res.json(new ApiResponse(200, { connected: true, accountId: user.stripeConnectAccountId, error: 'Temporary error' }, 'Failed status check'));
  }
});

export default {
  getDeliverableLoads, getPendingProofs, getOrgAdmins, createPayout,
  getPayouts, getPayoutStats, getMyPayouts, initiateDriverOnboarding, getDriverConnectStatus,
};