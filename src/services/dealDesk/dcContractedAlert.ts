/**
 * Deal Desk: amber "Contracted in DealersCloud" alert.
 *
 * DealersCloud can contract a deal while the matching Suprah Deal Desk deal is
 * still Draft / Structured / In review. The read-only DealersCloud closed-deals
 * sync (#85) stores non-PII rows in `DealersCloudClosedDeal` with the DC deal #
 * (`dealId`), VIN, stock number, status text (Contracted / Funded / ...) and
 * deal date. This module reads those rows and, when one that is Contracted or
 * Funded matches an open Suprah deal by DC deal #, VIN or stock number, puts a
 * `dcContractedAlert` on the deal summary and detail.
 *
 * Alert only: it never changes a stage, never writes to DealersCloud, and never
 * texts a customer. Behind DEAL_DESK_DC_CONTRACTED_ALERT (on unless false).
 */
import mongoose, { Types } from 'mongoose';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import { ACTIVE_STAGES } from './constants';
import { dcContractedAlertEnabled } from './flags';
import { normalizeVin } from './inventoryMatcher';
import { normalizeStockNumber } from './duplicateStock';
import { dcDealIdOf } from './cashDealChecks';

/** Draft plus every stage still being worked, including Follow Up. */
export const DC_CONTRACTED_ALERT_STAGES: readonly string[] = ['draft', ...ACTIVE_STAGES];

/** DealersCloud statuses that mean the deal is contracted (or already funded). */
export const DC_CONTRACTED_STATUSES = ['contracted', 'funded'] as const;

export type DcContractedMatchedBy = 'dcDealNumber' | 'vin' | 'stock';

export interface DcClosedDealRow {
  dealId?: string | null;
  vin?: string | null;
  stockNumber?: string | null;
  dealStatusText?: string | null;
  effectiveDealStatus?: string | null;
  dealTypeText?: string | null;
  dealDate?: Date | string | null;
  dealDateText?: string | null;
  lienHolderName?: string | null;
  bankName?: string | null;
  syncedAt?: Date | string | null;
}

export interface DcContractedAlert {
  contracted: true;
  dcDealNumber: string | null;
  status: string;
  /** DealersCloud deal date, M/D/YYYY as DealersCloud shows it. */
  date: string | null;
  contractedAt: string | null;
  lender: string | null;
  matchedBy: DcContractedMatchedBy;
  vin: string | null;
  stockNumber: string | null;
  message: string;
}

const ALERT_STAGES = new Set<string>(DC_CONTRACTED_ALERT_STAGES);

function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

export function dcStatusOf(row: DcClosedDealRow | null | undefined): string {
  return text(row?.effectiveDealStatus) || text(row?.dealStatusText);
}

export function isDcContractedOrFunded(row: DcClosedDealRow | null | undefined): boolean {
  const status = dcStatusOf(row).toLowerCase();
  if (!(DC_CONTRACTED_STATUSES as readonly string[]).includes(status)) return false;
  const type = text(row?.dealTypeText).toLowerCase();
  return type !== 'wholesale' && type !== 'internal';
}

export function dealQualifiesForDcContractedAlert(
  deal: { stage?: unknown; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null } | null | undefined,
): boolean {
  if (!deal || deal.dead?.at || deal.duplicateOf?.at) return false;
  return ALERT_STAGES.has(String(deal.stage || ''));
}

function timeOf(value: unknown): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(t) ? t : 0;
}

function dateLabel(row: DcClosedDealRow): string | null {
  const label = text(row.dealDateText);
  if (label) return label;
  const t = timeOf(row.dealDate);
  if (!t) return null;
  const d = new Date(t);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}

function isoOf(value: unknown): string | null {
  const t = timeOf(value);
  return t ? new Date(t).toISOString() : null;
}

/** Newest DealersCloud deal wins; ties go to the higher DC deal #. */
function newer(a: DcClosedDealRow, b: DcClosedDealRow): DcClosedDealRow {
  const at = timeOf(a.dealDate);
  const bt = timeOf(b.dealDate);
  if (at !== bt) return bt > at ? b : a;
  return (Number(b.dealId) || 0) >= (Number(a.dealId) || 0) ? b : a;
}

function pick(rows: DcClosedDealRow[]): DcClosedDealRow | null {
  return rows.length ? rows.reduce(newer) : null;
}

function toAlert(row: DcClosedDealRow, matchedBy: DcContractedMatchedBy): DcContractedAlert {
  const status = dcStatusOf(row) || 'Contracted';
  const dcDealNumber = text(row.dealId) || null;
  const date = dateLabel(row);
  const verb = status.toLowerCase() === 'funded' ? 'Funded' : 'Contracted';
  const dealBit = dcDealNumber ? `DealersCloud #${dcDealNumber}` : 'DealersCloud';
  const message = `${verb} in ${dealBit}${date ? ` on ${date}` : ''}, update this deal`;
  return {
    contracted: true,
    dcDealNumber,
    status,
    date,
    contractedAt: isoOf(row.dealDate),
    lender: text(row.lienHolderName) || text(row.bankName) || null,
    matchedBy,
    vin: normalizeVin(row.vin) || null,
    stockNumber: normalizeStockNumber(row.stockNumber) || null,
    message,
  };
}

/**
 * Match order: the DC deal # typed on the Suprah deal, then VIN, then stock
 * number. A DC deal # or stock match is rejected when both sides have a VIN
 * and the VINs differ, so a mistyped number or a reused stock number does not
 * raise a false alert.
 */
export function matchDcContractedAlert(deal: any, rows: DcClosedDealRow[]): DcContractedAlert | null {
  if (!dealQualifiesForDcContractedAlert(deal)) return null;
  const candidates = (rows || []).filter(isDcContractedOrFunded);
  if (!candidates.length) return null;

  const dealVin = normalizeVin(deal?.vehicle?.vin);
  const vinConflicts = (row: DcClosedDealRow) => {
    const rowVin = normalizeVin(row.vin);
    return !!dealVin && !!rowVin && rowVin !== dealVin;
  };

  const dcId = text(dcDealIdOf(deal));
  if (dcId) {
    const hit = pick(candidates.filter((row) => text(row.dealId) === dcId && !vinConflicts(row)));
    if (hit) return toAlert(hit, 'dcDealNumber');
  }

  if (dealVin) {
    const hit = pick(candidates.filter((row) => normalizeVin(row.vin) === dealVin));
    if (hit) return toAlert(hit, 'vin');
  }

  const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  if (stock) {
    const hit = pick(candidates.filter((row) => normalizeStockNumber(row.stockNumber) === stock && !vinConflicts(row)));
    if (hit) return toAlert(hit, 'stock');
  }
  return null;
}

function orgObjectId(organizationId: unknown): Types.ObjectId | null {
  const raw = String(organizationId || '');
  return Types.ObjectId.isValid(raw) ? new Types.ObjectId(raw) : null;
}

const ROW_FIELDS = 'dealId vin stockNumber dealStatusText effectiveDealStatus dealTypeText dealDate dealDateText lienHolderName bankName syncedAt';

/** Read-only load of the org's Contracted / Funded DealersCloud rows. */
export async function loadDcContractedRows(organizationId: unknown): Promise<DcClosedDealRow[]> {
  const orgId = orgObjectId(organizationId);
  if (!orgId) return [];
  if (mongoose.connection.readyState !== 1) return [];
  try {
    return await DealersCloudClosedDeal.find({ organizationId: orgId })
      .select(ROW_FIELDS)
      .lean<DcClosedDealRow[]>();
  } catch (err) {
    console.error('[deal-desk] DealersCloud contracted lookup failed', err);
    return [];
  }
}

/** True when attaching the alert for this deal needs a DealersCloud query (flag on, open deal, DB connected). */
export function dcContractedAlertLookupNeeded(deal: any): boolean {
  if (!deal || !dcContractedAlertEnabled()) return false;
  if (!dealQualifiesForDcContractedAlert(deal)) return false;
  if (mongoose.connection.readyState !== 1) return false;
  return !!orgObjectId(deal.organizationId);
}

/** Sets `dcContractedAlert` on each deal (null when nothing matches or the flag is off). */
export async function attachDcContractedAlerts(organizationId: unknown, deals: any[]): Promise<void> {
  if (!deals?.length) return;
  if (!dcContractedAlertEnabled()) {
    for (const deal of deals) if (deal) deal.dcContractedAlert = null;
    return;
  }
  const qualifying = deals.filter((deal) => deal && dealQualifiesForDcContractedAlert(deal));
  let rows: DcClosedDealRow[] = [];
  if (qualifying.length) rows = await loadDcContractedRows(organizationId ?? qualifying[0]?.organizationId);
  for (const deal of deals) {
    if (!deal) continue;
    deal.dcContractedAlert = rows.length ? matchDcContractedAlert(deal, rows) : null;
  }
}

export async function attachDcContractedAlert(deal: any): Promise<any> {
  if (!deal) return deal;
  await attachDcContractedAlerts(deal.organizationId, [deal]);
  return deal;
}
