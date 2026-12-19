import crypto from 'crypto';
import { purchaseContractEnabled } from './dealDesk/flags';
import { customerName, stageLabelOf, vehicleLabel } from './dealDesk/serialize';

/** 32 bytes, base64url, no padding. 256 bits, unguessable. */
export function createShareToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function isShareToken(raw: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(raw);
}

export function snapshotDeal(deal: any) {
  const purchaseType =
    purchaseContractEnabled() && deal?.fourSquare?.purchaseType === 'purchase_contract'
      ? 'purchase_contract'
      : deal?.fourSquare?.purchaseType === 'cash'
        ? 'cash'
        : 'finance';
  return {
    dealId: deal._id,
    dealNumber: deal.dealNumber,
    customerName: customerName(deal.customer),
    customerEmail: deal.customer?.email || undefined,
    vehicleLabel: vehicleLabel(deal.vehicle) || undefined,
    stockNumber: deal.vehicle?.stockNumber || undefined,
    purchaseType,
    amountFinanced: deal.analysis?.amountFinanced ?? null,
    stage: deal.stage,
    stageLabel: stageLabelOf(deal.stage, deal.closedAs),
    salespersonName: deal.salesperson?.name || undefined,
    financeManagerName: deal.financeManager?.name || undefined,
  };
}

export function defaultDealMeetingTitle(deal: any): string {
  const who = customerName(deal?.customer);
  const num = deal?.dealNumber ? `Deal #${deal.dealNumber}` : 'Deal';
  const title = who && who !== 'Unnamed customer' ? `${num} — ${who}` : num;
  return title.slice(0, 120);
}

/** What the sales / finance team sees on an authenticated meeting payload. */
export function teamDealView(meeting: any) {
  const deal = meeting?.dealRef;
  if (!deal?.dealId) return null;
  return {
    id: String(deal.dealId),
    dealNumber: deal.dealNumber ?? null,
    customerName: deal.customerName || null,
    customerEmail: deal.customerEmail || null,
    vehicleLabel: deal.vehicleLabel || null,
    stockNumber: deal.stockNumber || null,
    purchaseType: deal.purchaseType || null,
    amountFinanced: deal.amountFinanced ?? null,
    stage: deal.stage || null,
    stageLabel: deal.stageLabel || null,
    salespersonName: deal.salespersonName || null,
    financeManagerName: deal.financeManagerName || null,
    shareActive: meeting.shareActive === true,
  };
}

/**
 * Safe for the customer and for the shared socket room. No email, no price,
 * no credit fields — enough to tell which deal the call belongs to.
 */
export function publicDealView(meeting: any) {
  const deal = teamDealView(meeting);
  if (!deal) return null;
  return {
    id: deal.id,
    dealNumber: deal.dealNumber,
    customerName: deal.customerName,
    vehicleLabel: deal.vehicleLabel,
    purchaseType: deal.purchaseType,
  };
}
