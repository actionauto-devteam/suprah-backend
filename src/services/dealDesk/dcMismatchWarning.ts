/**
 * Deal Desk: amber warning when DealersCloud and the desk disagree.
 *
 * Reads the same read-only DealersCloudClosedDeal rows as the contracted
 * alert. Matches by DC deal #, customer name + VIN (when the row has a
 * customer name), VIN, stock, or another desk deal for the same customer
 * whose VIN or stock is the contracted unit. The closed-deal sync strips
 * customer names, so a name on the row is used only when one is present.
 *
 * Compares stock #, cash vs finance, and lender. Alert only until someone
 * confirms "Release held car". Never writes to DealersCloud and never texts.
 * Behind DEAL_DESK_DC_MISMATCH_WARN (on unless false).
 */
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import { ApiError } from '../../utils/ApiError';
import { ACTIVE_STAGES, isCashDeal } from './constants';
import { dcDealIdOf, dcLenderName, dcLooksLikeFinance } from './cashDealChecks';
import { dcMismatchWarnEnabled } from './flags';
import { normalizeVin } from './inventoryMatcher';
import { normalizeStockNumber } from './duplicateStock';
import { dcStatusOf, isDcContractedOrFunded, type DcClosedDealRow } from './dcContractedAlert';
import { logEvent, postSystemMessage } from './queue';
import { dealCountsAsSold, releaseSoldFlagsFromDeal } from './vehicleSoldGuard';
import type { Actor } from './access';

export const DC_MISMATCH_STAGES: readonly string[] = ['draft', ...ACTIVE_STAGES, 'signed', 'funded'];

export type DcMismatchMatchedBy = 'dcDealNumber' | 'customerVin' | 'customerName' | 'customerDeal' | 'vin' | 'stock';

export interface DcMismatchRow extends DcClosedDealRow {
  make?: string | null;
  vehicleModel?: string | null;
  typeOfDeal?: string | null;
  effectiveTypeOfDeal?: string | null;
  paymentModeText?: string | null;
  amountFinanced?: number | null;
  customerName?: string | null;
  buyerName?: string | null;
  coBuyerName?: string | null;
}

export interface DcMismatchWarning {
  mismatch: true;
  label: 'DealersCloud mismatch';
  message: string;
  matchedBy: DcMismatchMatchedBy;
  dcDealNumber: string | null;
  dcStockNumber: string | null;
  dcVin: string | null;
  dcVehicle: string | null;
  dcDealType: 'cash' | 'finance' | null;
  dcLender: string | null;
  deskStockNumber: string | null;
  deskVehicle: string | null;
  deskDealType: 'cash' | 'finance';
  deskLender: string | null;
  differentCar: boolean;
  canReleaseHeldCar: boolean;
  heldCarReleased: boolean;
}

export interface SiblingDeal {
  _id?: unknown;
  customer?: { firstName?: string | null; lastName?: string | null; leadId?: unknown } | null;
  vehicle?: { vin?: string | null; stockNumber?: string | null } | null;
}

const STAGES = new Set<string>(DC_MISMATCH_STAGES);

function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

function normName(value: unknown): string {
  return text(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function dealCustomerName(deal: { customer?: { firstName?: unknown; lastName?: unknown } | null } | null | undefined): string {
  const first = normName(deal?.customer?.firstName);
  const last = normName(deal?.customer?.lastName);
  if (!first || !last) return '';
  return `${first} ${last}`;
}

/** DC deal # from the signed field, the stored DealersCloud ref, or the handoff id. */
export function dcDealNumberOf(deal: any): string | null {
  const direct = text(dcDealIdOf(deal));
  if (direct) return direct;
  const handoff = text(deal?.dcHandoff?.dcDealId);
  if (handoff) return handoff;
  const url = text(deal?.dcHandoff?.dcUrl) || text(deal?.externalRefs?.dealersCloud?.dealUrl);
  const fromUrl = url.match(/(?:deal\/edit\/|DealID=|dealId=)(\d{4,})/i);
  return fromUrl?.[1] || null;
}

function rowCustomerNames(row: DcMismatchRow): string[] {
  return [row.customerName, row.buyerName, row.coBuyerName].map(normName).filter(Boolean);
}

function dealCustomerNames(deal: any): string[] {
  const names = [dealCustomerName(deal)];
  const co = deal?.coBuyer;
  if (co?.present !== false) {
    const coName = dealCustomerName({ customer: co });
    if (coName) names.push(coName);
  }
  return names.filter(Boolean);
}

function nameTokens(value: string): string[] {
  return normName(value).split(' ').filter(Boolean);
}

/** Match "Miguel Reales", "Reales, Miguel", and "Miguel A Reales". */
export function customerNamesMatch(deskName: string, dcName: string): boolean {
  const desk = nameTokens(deskName);
  const dc = nameTokens(dcName);
  if (desk.length < 2 || dc.length < 2) return false;
  if (desk.join(' ') === dc.join(' ')) return true;
  if ([...desk].reverse().join(' ') === dc.join(' ')) return true;
  const dcSet = new Set(dc);
  return dcSet.has(desk[0]) && dcSet.has(desk[desk.length - 1]);
}

function rowMatchesDealName(deal: any, row: DcMismatchRow): boolean {
  const desk = dealCustomerNames(deal);
  if (!desk.length) return false;
  return rowCustomerNames(row).some((name) => desk.some((deskName) => customerNamesMatch(deskName, name)));
}

const NAME_DATE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

function deskDealTime(deal: any): number {
  return timeOf(deal?.timestamps?.signedAt) || timeOf(deal?.stageEnteredAt) || timeOf(deal?.createdAt) || timeOf(deal?.updatedAt);
}

function dateClose(deal: any, row: DcMismatchRow): boolean {
  const desk = deskDealTime(deal);
  const dc = timeOf(row.dealDate) || timeOf(row.dealDateText);
  if (!desk || !dc) return true;
  return Math.abs(desk - dc) <= NAME_DATE_WINDOW_MS;
}

function pickClosest(deal: any, rows: DcMismatchRow[]): DcMismatchRow | null {
  if (!rows.length) return null;
  const desk = deskDealTime(deal);
  if (!desk) return pick(rows);
  return [...rows].sort((a, b) => {
    const da = Math.abs((timeOf(a.dealDate) || 0) - desk);
    const db = Math.abs((timeOf(b.dealDate) || 0) - desk);
    if (da !== db) return da - db;
    return (Number(b.dealId) || 0) - (Number(a.dealId) || 0);
  })[0];
}

export function dealQualifiesForDcMismatch(deal: { stage?: unknown; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null } | null | undefined): boolean {
  if (!deal || deal.dead?.at || deal.duplicateOf?.at) return false;
  return STAGES.has(String(deal.stage || ''));
}

export function heldCarWasReleased(deal: { heldCarReleased?: { at?: unknown } | null } | null | undefined): boolean {
  return !!deal?.heldCarReleased?.at;
}

function timeOf(value: unknown): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(t) ? t : 0;
}

function newer(a: DcMismatchRow, b: DcMismatchRow): DcMismatchRow {
  const at = timeOf(a.dealDate);
  const bt = timeOf(b.dealDate);
  if (at !== bt) return bt > at ? b : a;
  return (Number(b.dealId) || 0) >= (Number(a.dealId) || 0) ? b : a;
}

function pick(rows: DcMismatchRow[]): DcMismatchRow | null {
  return rows.length ? rows.reduce(newer) : null;
}

function vehicleWord(model: unknown, make: unknown): string {
  return text(model) || text(make);
}

function deskVehicleWord(deal: any): string {
  return vehicleWord(deal?.vehicle?.model, deal?.vehicle?.make);
}

function dcVehicleWord(row: DcMismatchRow): string {
  return vehicleWord(row.vehicleModel, row.make);
}

function deskDealType(deal: any): 'cash' | 'finance' {
  return isCashDeal(deal) ? 'cash' : 'finance';
}

function dcDealType(row: DcMismatchRow): 'cash' | 'finance' | null {
  const type = text(row.effectiveTypeOfDeal || row.dealTypeText || row.typeOfDeal).toLowerCase();
  if (type.includes('finance')) return 'finance';
  if (type === 'cash' || type.includes('cash')) return 'cash';
  if (dcLooksLikeFinance(row)) return 'finance';
  return null;
}

function lenderKey(value: unknown): string {
  const name = normName(value);
  if (!name) return '';
  if (name === 'macu' || name.includes('mountain america')) return 'macu';
  if (name === 'uccu' || name.includes('utah community')) return 'uccu';
  if (name === 'afcu' || name.includes('america first')) return 'afcu';
  if (name.includes('cyprus')) return 'cyprus';
  return name;
}

function deskLender(deal: any): string | null {
  const name = text(deal?.selectedLender?.name);
  return name || null;
}

function carPhrase(vehicle: string, stock: string): string {
  return [vehicle, stock].filter(Boolean).join(' ');
}

function typePhrase(kind: 'cash' | 'finance' | null, lender: string | null): string {
  if (kind === 'cash') return 'cash';
  if (kind === 'finance') return lender ? `financed with ${lender}` : 'financed';
  return lender ? `financed with ${lender}` : 'an unknown deal type';
}

export function dcMismatchMessage(input: {
  dcVehicle: string;
  dcStock: string;
  dcType: 'cash' | 'finance' | null;
  dcLender: string | null;
  deskVehicle: string;
  deskStock: string;
  deskType: 'cash' | 'finance';
  deskLender: string | null;
}): string {
  const dcCar = carPhrase(input.dcVehicle, input.dcStock) || 'a vehicle';
  const deskCar = carPhrase(input.deskVehicle, input.deskStock) || 'this deal';
  return `DealersCloud shows ${dcCar} ${typePhrase(input.dcType, input.dcLender)}; desk shows ${typePhrase(input.deskType, input.deskLender)} on ${deskCar}.`;
}

function carsDiffer(deal: any, row: DcMismatchRow): boolean {
  const deskStock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  const dcStock = normalizeStockNumber(row.stockNumber);
  if (deskStock && dcStock && deskStock !== dcStock) return true;
  const deskVin = normalizeVin(deal?.vehicle?.vin);
  const dcVin = normalizeVin(row.vin);
  if (deskVin && dcVin && deskVin !== dcVin) return true;
  return false;
}

function structuresDisagree(deal: any, row: DcMismatchRow): boolean {
  if (carsDiffer(deal, row)) return true;
  const deskType = deskDealType(deal);
  const dcType = dcDealType(row);
  if (dcType && dcType !== deskType) return true;
  if (deskType === 'finance' && dcType === 'finance') {
    const left = lenderKey(deskLender(deal));
    const right = lenderKey(dcLenderName(row));
    if (left && right && left !== right) return true;
  }
  return false;
}

function vinConflicts(deal: any, row: DcMismatchRow): boolean {
  const dealVin = normalizeVin(deal?.vehicle?.vin);
  const rowVin = normalizeVin(row.vin);
  return !!dealVin && !!rowVin && rowVin !== dealVin;
}

function toWarning(deal: any, row: DcMismatchRow, matchedBy: DcMismatchMatchedBy): DcMismatchWarning {
  const dcStock = normalizeStockNumber(row.stockNumber) || null;
  const deskStock = normalizeStockNumber(deal?.vehicle?.stockNumber) || null;
  const dcType = dcDealType(row);
  const deskType = deskDealType(deal);
  const dcLender = dcLenderName(row);
  const deskLenderName = deskType === 'finance' ? deskLender(deal) : null;
  const differentCar = carsDiffer(deal, row);
  const released = heldCarWasReleased(deal);
  const stage = String(deal?.stage || '');
  const holdsCar = stage === 'signed' || stage === 'funded';
  return {
    mismatch: true,
    label: 'DealersCloud mismatch',
    message: dcMismatchMessage({
      dcVehicle: dcVehicleWord(row),
      dcStock: dcStock || '',
      dcType,
      dcLender,
      deskVehicle: deskVehicleWord(deal),
      deskStock: deskStock || '',
      deskType,
      deskLender: deskLenderName,
    }),
    matchedBy,
    dcDealNumber: text(row.dealId) || null,
    dcStockNumber: dcStock,
    dcVin: normalizeVin(row.vin) || null,
    dcVehicle: dcVehicleWord(row) || null,
    dcDealType: dcType,
    dcLender,
    deskStockNumber: deskStock,
    deskVehicle: deskVehicleWord(deal) || null,
    deskDealType: deskType,
    deskLender: deskLenderName,
    differentCar,
    canReleaseHeldCar: differentCar && holdsCar && !released && !!deskStock,
    heldCarReleased: released,
  };
}

function siblingRows(deal: any, rows: DcMismatchRow[], siblings: SiblingDeal[]): DcMismatchRow[] {
  const name = dealCustomerName(deal);
  const leadId = text(deal?.customer?.leadId);
  if (!name && !leadId) return [];
  const hits: DcMismatchRow[] = [];
  for (const sibling of siblings) {
    if (!sibling || String(sibling._id || '') === String(deal?._id || '')) continue;
    const sameLead = !!leadId && text(sibling.customer?.leadId) === leadId;
    const sameName = !!name && dealCustomerName(sibling) === name;
    if (!sameLead && !sameName) continue;
    const vin = normalizeVin(sibling.vehicle?.vin);
    const stock = normalizeStockNumber(sibling.vehicle?.stockNumber);
    for (const row of rows) {
      if (vin && normalizeVin(row.vin) === vin) hits.push(row);
      else if (stock && normalizeStockNumber(row.stockNumber) === stock && !vinConflicts(sibling, row)) hits.push(row);
    }
  }
  return hits;
}

/**
 * Find the DealersCloud contracted/funded row for this desk deal and return a
 * warning when stock, cash/finance, or lender disagrees. Null when they agree
 * or nothing matches.
 */
export function matchDcMismatchWarning(deal: any, rows: DcMismatchRow[], siblings: SiblingDeal[] = []): DcMismatchWarning | null {
  if (!dealQualifiesForDcMismatch(deal)) return null;
  const candidates = (rows || []).filter(isDcContractedOrFunded);
  if (!candidates.length) return null;

  const consider = (hit: DcMismatchRow | null, matchedBy: DcMismatchMatchedBy): DcMismatchWarning | null => {
    if (!hit || !structuresDisagree(deal, hit)) return null;
    return toWarning(deal, hit, matchedBy);
  };

  const dcId = text(dcDealNumberOf(deal)).replace(/^0+/, '');
  if (dcId) {
    const hit = pick(candidates.filter((row) => text(row.dealId).replace(/^0+/, '') === dcId));
    const warning = consider(hit, 'dcDealNumber');
    if (warning) return warning;
    if (hit) return null;
  }

  const dealVin = normalizeVin(deal?.vehicle?.vin);
  if (dealCustomerNames(deal).length && dealVin) {
    const hit = pick(candidates.filter((row) => rowMatchesDealName(deal, row) && normalizeVin(row.vin) === dealVin));
    const warning = consider(hit, 'customerVin');
    if (warning) return warning;
    if (hit) return null;
  }

  if (dealCustomerNames(deal).length) {
    // A different stock or deal type still warns when the same customer has a
    // contracted or funded DealersCloud deal. Date only picks the closest row.
    const named = candidates.filter((row) => rowMatchesDealName(deal, row));
    const hit = pickClosest(deal, named);
    const warning = consider(hit, 'customerName');
    if (warning) return warning;
    if (hit) return null;
  }

  const bridged = pick(siblingRows(deal, candidates, siblings));
  const bridgedWarning = consider(bridged, 'customerDeal');
  if (bridgedWarning) return bridgedWarning;

  if (dealVin) {
    const hit = pick(candidates.filter((row) => normalizeVin(row.vin) === dealVin));
    const warning = consider(hit, 'vin');
    if (warning) return warning;
    if (hit) return null;
  }

  const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  if (stock) {
    const hit = pick(candidates.filter((row) => normalizeStockNumber(row.stockNumber) === stock && !vinConflicts(deal, row)));
    return consider(hit, 'stock');
  }
  return null;
}

function orgObjectId(organizationId: unknown): Types.ObjectId | null {
  const raw = String(organizationId || '');
  return Types.ObjectId.isValid(raw) ? new Types.ObjectId(raw) : null;
}

const ROW_FIELDS =
  'dealId vin stockNumber make vehicleModel dealStatusText effectiveDealStatus dealTypeText typeOfDeal effectiveTypeOfDeal paymentModeText amountFinanced dealDate dealDateText lienHolderName bankName buyerName coBuyerName';

export async function loadDcMismatchRows(organizationId: unknown): Promise<DcMismatchRow[]> {
  const orgId = orgObjectId(organizationId);
  if (!orgId) return [];
  if (mongoose.connection.readyState !== 1) return [];
  try {
    return await DealersCloudClosedDeal.find({ organizationId: orgId }).select(ROW_FIELDS).lean<DcMismatchRow[]>();
  } catch (err) {
    console.error('[deal-desk] DealersCloud mismatch lookup failed', err);
    return [];
  }
}

async function loadSiblingDeals(organizationId: unknown): Promise<SiblingDeal[]> {
  const orgId = orgObjectId(organizationId);
  if (!orgId || mongoose.connection.readyState !== 1) return [];
  try {
    return await DealDeskDeal.find({
      organizationId: orgId,
      stage: { $nin: ['cancelled'] },
      'dead.at': null, 'duplicateOf.at': null,
    })
      .select('customer.firstName customer.lastName customer.leadId vehicle.vin vehicle.stockNumber')
      .limit(2000)
      .lean<SiblingDeal[]>();
  } catch (err) {
    console.error('[deal-desk] DealersCloud mismatch sibling lookup failed', err);
    return [];
  }
}

export function dcMismatchLookupNeeded(deal: any): boolean {
  if (!deal || !dcMismatchWarnEnabled()) return false;
  if (!dealQualifiesForDcMismatch(deal)) return false;
  if (mongoose.connection.readyState !== 1) return false;
  return !!orgObjectId(deal.organizationId);
}

let closedDealSync: Promise<void> | null = null;

/** Populate the closed-deal collection from the last 120 days. Read-only toward DealersCloud. */
export async function ensureClosedDealRows(organizationId: unknown): Promise<void> {
  if (closedDealSync) return closedDealSync;
  closedDealSync = (async () => {
    const { dealersCloudBotCredentialsReady, last120DayRange } = await import('../dealersCloudClosedDeals/botConfig');
    if (!dealersCloudBotCredentialsReady()) {
      console.info('[deal-desk] closed-deal sync skipped; DEALERSCLOUD_BOT_URL, DEALERSCLOUD_BOT_USERNAME, or DEALERSCLOUD_BOT_PASSWORD is unset');
      return;
    }
    const range = last120DayRange();
    const org = String(organizationId || '');
    const env = {
      ...process.env,
      DEALERSCLOUD_DEALS_SYNC_ORG_ID: org || process.env.DEALERSCLOUD_DEALS_SYNC_ORG_ID,
      DEALERSCLOUD_DEALS_SYNC_DATE_FROM: range.from,
      DEALERSCLOUD_DEALS_SYNC_DATE_TO: range.to,
      DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH: 'true',
    };
    const { parseCliArgs } = await import('../../workers/dealersCloudClosedDealsSync/cliArgs');
    const { runClosedDealsSync } = await import('../../workers/dealersCloudClosedDealsSync/runner');
    const report = await runClosedDealsSync(parseCliArgs(['--apply-suprah']), { env, persistRun: true });
    console.info('[deal-desk] closed-deal sync on read finished', {
      wroteDealersCloud: report.wroteDealersCloud,
      wroteSuprah: report.wroteSuprah,
      deals: report.counts?.deals ?? null,
    });
  })()
    .catch((err) => {
      console.error('[deal-desk] closed-deal sync on read failed', err);
    })
    .finally(() => {
      closedDealSync = null;
    });
  return closedDealSync;
}

let buyerNameBackfill: Promise<void> | null = null;
let buyerNameBackfillStarted = false;

/** Next closed-deal sync stores buyer names on existing rows. Runs once per process. */
export function backfillClosedDealBuyerNames(): void {
  if (buyerNameBackfillStarted || buyerNameBackfill) return;
  buyerNameBackfillStarted = true;
  buyerNameBackfill = Promise.all([
    import('../../schedulers/dealersCloudClosedDealsSync.scheduler'),
    import('../../workers/dealersCloudClosedDealsSync/cliArgs'),
    import('../../workers/dealersCloudClosedDealsSync/runner'),
    import('../dealersCloudClosedDeals/gates'),
  ])
    .then(async ([scheduler, cli, runner, gates]) => {
      const state = gates.readDealsSyncGates();
      // The hourly tick returns immediately when the scheduler flag is off.
      // Buyer-name backfill still applies when Suprah writes are already allowed.
      if (state.applySuprahEnabled) {
        const report = await runner.runClosedDealsSync(cli.parseCliArgs(['--apply-suprah']), { persistRun: true });
        console.info('[deal-desk] closed-deal buyer-name backfill finished', {
          wroteDealersCloud: report.wroteDealersCloud,
          wroteSuprah: report.wroteSuprah,
          deals: report.counts?.deals ?? null,
        });
        return;
      }
      const result = await scheduler.runDealersCloudClosedDealsSyncTick();
      console.info('[deal-desk] closed-deal buyer-name backfill skipped apply', { result, applySuprahEnabled: state.applySuprahEnabled });
    })
    .catch((err) => {
      console.error('[deal-desk] closed-deal buyer-name backfill failed', err);
    })
    .finally(() => {
      buyerNameBackfill = null;
    });
}

export async function attachDcMismatchWarnings(organizationId: unknown, deals: any[]): Promise<void> {
  if (!deals?.length) return;
  if (!dcMismatchWarnEnabled()) {
    for (const deal of deals) if (deal) deal.dcMismatchWarning = null;
    return;
  }
  const qualifying = deals.filter((deal) => deal && dealQualifiesForDcMismatch(deal));
  let rows: DcMismatchRow[] = [];
  let siblings: SiblingDeal[] = [];
  if (qualifying.length) {
    const org = organizationId ?? qualifying[0]?.organizationId;
    rows = await loadDcMismatchRows(org);
    if (!rows.length) {
      await ensureClosedDealRows(org);
      rows = await loadDcMismatchRows(org);
    }
    if (rows.length) siblings = await loadSiblingDeals(org);
    if (rows.some((row) => isDcContractedOrFunded(row) && !text(row.buyerName))) backfillClosedDealBuyerNames();
  }
  for (const deal of deals) {
    if (!deal) continue;
    deal.dcMismatchWarning = rows.length ? matchDcMismatchWarning(deal, rows, siblings) : null;
  }
}

async function rowsForDeal(deal: any, rows: DcMismatchRow[]): Promise<DcMismatchRow[]> {
  const dcId = text(dcDealNumberOf(deal));
  if (!dcId) return rows;
  if (rows.some((row) => text(row.dealId) === dcId)) return rows;
  try {
    const { cachedDcDeal, fetchDcDealReadOnly } = await import('./dcDealLookup');
    const cached = cachedDcDeal(dcId);
    const fetched = cached !== undefined ? cached : await fetchDcDealReadOnly(dcId);
    return fetched ? [...rows, fetched] : rows;
  } catch (err) {
    console.error('[deal-desk] read-only DealersCloud deal lookup failed', err);
    return rows;
  }
}

export async function attachDcMismatchWarning(deal: any): Promise<any> {
  if (!deal) return deal;
  await attachDcMismatchWarnings(deal.organizationId, [deal]);
  if (!dcMismatchWarnEnabled() || !dealQualifiesForDcMismatch(deal)) return deal;
  const orgRows = await loadDcMismatchRows(deal.organizationId);
  const rows = await rowsForDeal(deal, orgRows);
  if (rows.length !== orgRows.length) {
    const siblings = await loadSiblingDeals(deal.organizationId);
    deal.dcMismatchWarning = matchDcMismatchWarning(deal, rows, siblings);
  }
  return deal;
}

function publicDcRow(row: DcMismatchRow | null | undefined) {
  if (!row) return null;
  return {
    dcDealNumber: text(row.dealId) || null,
    stockNumber: text(row.stockNumber) || null,
    vinPresent: !!text(row.vin),
    dealType: text(row.effectiveTypeOfDeal || row.dealTypeText || row.typeOfDeal) || null,
    lender: text(row.lienHolderName) || text(row.bankName) || null,
    status: dcStatusOf(row) || null,
    buyerNamePresent: !!text(row.buyerName) || !!text(row.customerName),
    contractedOrFunded: isDcContractedOrFunded(row),
  };
}

async function lastClosedDealSync(organizationId: unknown): Promise<Record<string, unknown>> {
  try {
    const DealersCloudDealsSyncRun = (await import('../../models/DealersCloudDealsSyncRun.model')).default;
    const row: any = await DealersCloudDealsSyncRun.findOne({ organizationId: String(organizationId || '') }).sort({ startedAt: -1 }).lean();
    if (!row) return { lastRunAt: null, rowCount: 0, lastError: null, status: null };
    return {
      lastRunAt: row.finishedAt || row.startedAt || null,
      rowCount: Number(row.counts?.deals || row.counts?.upserted || 0),
      lastError: Array.isArray(row.runErrors) && row.runErrors.length ? String(row.runErrors[0]).slice(0, 180) : null,
      status: row.status || null,
    };
  } catch (err) {
    return { lastRunAt: null, rowCount: 0, lastError: err instanceof Error ? err.message : 'sync status unavailable', status: null };
  }
}

/** Admin diagnostic. Omits buyer names and other customer PII. */
export async function debugDcMatch(deal: any): Promise<Record<string, unknown>> {
  const dcId = dcDealNumberOf(deal);
  let synced = await loadDcMismatchRows(deal.organizationId);
  if (!synced.length) {
    await ensureClosedDealRows(deal.organizationId);
    synced = await loadDcMismatchRows(deal.organizationId);
  }
  const syncedHit = dcId ? synced.find((row) => text(row.dealId) === String(dcId)) || null : null;
  let fetched: DcMismatchRow | null = null;
  let fetchError: string | null = null;
  if (dcId && !syncedHit) {
    try {
      const { fetchDcDealReadOnly } = await import('./dcDealLookup');
      fetched = await fetchDcDealReadOnly(String(dcId));
    } catch (err) {
      fetchError = err instanceof Error ? err.message : 'lookup failed';
    }
  }
  const rows = fetched ? [...synced, fetched] : synced;
  const siblings = await loadSiblingDeals(deal.organizationId);
  const warning = dcMismatchWarnEnabled() ? matchDcMismatchWarning(deal, rows, siblings) : null;
  return {
    flag: process.env.DEAL_DESK_DC_MISMATCH_WARN ?? null,
    flagOn: dcMismatchWarnEnabled(),
    stage: deal?.stage || null,
    qualifies: dealQualifiesForDcMismatch(deal),
    deskStockNumber: text(deal?.vehicle?.stockNumber) || null,
    deskDealType: isCashDeal(deal) ? 'cash' : 'finance',
    dcDealNumber: dcId,
    dcDealNumberSource: text(deal?.dcDealNumber) ? 'dcDealNumber' : text(deal?.externalRefs?.dealersCloud?.dealId) ? 'externalRefs' : text(deal?.dcHandoff?.dcDealId) ? 'dcHandoff' : null,
    syncedRowCount: synced.length,
    syncedRow: publicDcRow(syncedHit),
    fetchedRow: publicDcRow(fetched),
    fetchError,
    env: (await import('../dealersCloudClosedDeals/botConfig')).dealersCloudBotEnvPresence(),
    sync: await lastClosedDealSync(deal.organizationId),
    pathsTried: ['dcDealNumber', 'customerVin', 'customerName', 'customerDeal', 'vin', 'stock'],
    matchedBy: warning?.matchedBy || null,
    warning: warning ? { message: warning.message, differentCar: warning.differentCar, canReleaseHeldCar: warning.canReleaseHeldCar } : null,
  };
}

/**
 * Staff confirmed the desk car is not the one DealersCloud sold. Clears this
 * deal's sold-hold on its stock so other deals can use that unit. Does not
 * change the stage and does not write to DealersCloud.
 */
export async function releaseHeldCar(deal: any, actor: Actor): Promise<any> {
  if (!dcMismatchWarnEnabled()) throw new ApiError(404, 'DealersCloud mismatch warnings are turned off.');
  if (!deal?._id) throw new ApiError(404, 'Deal not found');
  await attachDcMismatchWarning(deal);
  const warning: DcMismatchWarning | null = deal.dcMismatchWarning || null;
  if (!warning?.differentCar) throw new ApiError(409, 'DealersCloud does not show a different car for this customer.');
  if (heldCarWasReleased(deal)) throw new ApiError(409, 'The held car was already released.');
  if (!dealCountsAsSold(deal)) throw new ApiError(409, 'This deal is not holding the car.');
  const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  if (!stock) throw new ApiError(409, 'This deal has no stock number to release.');

  const now = new Date();
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        heldCarReleased: {
          at: now,
          by: { id: actor.id, name: actor.name },
          stockNumber: stock,
          vin: normalizeVin(deal?.vehicle?.vin) || null,
          dcDealNumber: warning.dcDealNumber,
          dcStockNumber: warning.dcStockNumber,
        },
        lastActivityAt: now,
      },
    },
  );
  const fresh: any = await DealDeskDeal.findById(deal._id);
  await logEvent(fresh || deal, actor, 'held_car_released', {
    stockNumber: stock,
    dcDealNumber: warning.dcDealNumber,
    dcStockNumber: warning.dcStockNumber,
    message: warning.message,
  });
  await postSystemMessage(
    fresh || deal,
    `${actor.name} released the hold on ${stock}. ${warning.message}`,
  );
  if (fresh) await releaseSoldFlagsFromDeal(fresh);
  if (fresh) await attachDcMismatchWarning(fresh);
  return fresh || deal;
}

export function dcMismatchStatusOf(row: DcMismatchRow): string {
  return dcStatusOf(row);
}
