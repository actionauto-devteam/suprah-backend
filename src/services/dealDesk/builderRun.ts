/**
 * Deal Builder run helpers: labeled assumptions, the structured missing
 * list, plain-English fatal errors, and id-only run logs.
 *
 * Missing worksheet inputs are never a crash. The builder prices what it
 * can, records what it assumed, and names what is still open.
 */
import { CREDIT_BANDS } from './calc';
import { enteredNumber } from './completeness';
import { isCashDeal } from './constants';
import { isPurchaseContract } from './flags';
import logger from '../../utils/logger';

export interface BuilderMissingItem {
  field: string;
  label: string;
  why: string;
}

export interface BuilderAssumption {
  field: string;
  label: string;
  value: string | number;
  why: string;
}

export interface BuilderLenderReason {
  name: string;
  fit?: string;
  reasons: string[];
}

export interface ResolvedBuilderScore {
  /** Score used to price rate sheets. Undefined only when nothing can be assumed. */
  score?: number;
  entered: boolean;
  assumed: boolean;
  band?: string;
  source: 'entered' | 'band' | 'default_band' | 'none';
}

export type BuilderOutcome =
  | 'priced'
  | 'priced_with_gaps'
  | 'held'
  | 'no_lender'
  | 'failed'
  | 'timeout'
  | 'rejected';

export interface BuilderRunLog {
  dealId: string;
  outcome: BuilderOutcome;
  missingFields: string[];
  errorCode?: string;
  durationMs: number;
}

const SCORE_MIN = 300;
const SCORE_MAX = 900;
export const DEFAULT_BUILDER_BAND = 'unsure';
export const DEFAULT_BUILDER_SCORE = CREDIT_BANDS[DEFAULT_BUILDER_BAND];
export const DEFAULT_BUILDER_TERM = 72;
export const BUILDER_TIMEOUT_MS = 90_000;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());

function bandKey(value: unknown): string | undefined {
  const key = text(value).toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return undefined;
  if (CREDIT_BANDS[key] != null) return key;
  if (key === 'poor' || key === 'bad' || key === 'subprime') return 'rebuilding';
  return undefined;
}

function enteredScore(value: unknown): number | undefined {
  const n = enteredNumber(value);
  if (n == null || n < SCORE_MIN || n > SCORE_MAX) return undefined;
  return Math.round(n);
}

function readBand(deal: any): string | undefined {
  return (
    bandKey(deal?.creditApp?.creditBand) ||
    bandKey(deal?.fourSquare?.creditBand) ||
    bandKey(deal?.worksheet?.creditBand) ||
    bandKey(deal?.customer?.creditBand) ||
    bandKey(deal?.creditBand)
  );
}

/** Use the entered score, else a credit band, else the unsure band (660). */
export function resolveBuilderScore(deal: any): ResolvedBuilderScore {
  const entered = enteredScore(deal?.creditApp?.creditScore);
  if (entered != null) return { score: entered, entered: true, assumed: false, source: 'entered' };
  const band = readBand(deal);
  if (band) {
    return { score: CREDIT_BANDS[band], entered: false, assumed: true, band, source: 'band' };
  }
  return {
    score: DEFAULT_BUILDER_SCORE,
    entered: false,
    assumed: true,
    band: DEFAULT_BUILDER_BAND,
    source: 'default_band',
  };
}

function hasVehicle(vehicle: any): boolean {
  if (!vehicle) return false;
  if (text(vehicle.vin)) return true;
  return !!(vehicle.year && text(vehicle.make) && text(vehicle.model));
}

function positive(value: unknown): boolean {
  const n = enteredNumber(value);
  return n != null && n > 0;
}

function pushMissing(items: BuilderMissingItem[], field: string, label: string, why: string) {
  if (items.some((item) => item.field === field)) return;
  items.push({ field, label, why });
}

/**
 * What the builder could not read from the deal. Packet uploads stay on the
 * desk missing-items list; this list is only what pricing needed.
 */
export function collectBuilderMissing(deal: any, opts?: { lenderCount?: number }): BuilderMissingItem[] {
  const d = deal || {};
  const items: BuilderMissingItem[] = [];
  const cash = isCashDeal(d);
  const contract = isPurchaseContract(d);

  if (!positive(d.fourSquare?.salePrice) && !positive(d.vehicle?.price)) {
    pushMissing(items, 'sale_price', 'Sale price', 'Amount financed cannot be calculated until a selling price is entered.');
  }
  if (!hasVehicle(d.vehicle)) {
    pushMissing(items, 'vehicle', 'Vehicle', 'Year, make, model, or VIN is needed to match lender vehicle limits.');
  }
  if (!cash) {
    if (!positive(d.vehicle?.bookValue)) {
      pushMissing(items, 'book_value', 'Book value', 'LTV cannot be calculated until a book value is entered.');
    }
    if (!positive(d.creditApp?.grossMonthlyIncome) && !positive(d.creditApp?.otherMonthlyIncome) && !positive(d.coBuyer?.grossMonthlyIncome)) {
      pushMissing(items, 'gross_monthly_income', 'Gross monthly income', 'DTI and payment-to-income stay unknown until income is entered.');
    }
  }
  if (!cash && !contract) {
    const resolved = resolveBuilderScore(d);
    if (!resolved.entered) {
      pushMissing(
        items,
        'credit_score',
        'Credit score',
        resolved.source === 'band'
          ? `No score is on the deal. Pricing used the ${resolved.band} band (${resolved.score}).`
          : `No score or credit band is on the deal. Pricing used the ${DEFAULT_BUILDER_BAND} band (${DEFAULT_BUILDER_SCORE}).`,
      );
    }
    if (!d.creditApp?.consent?.granted) {
      pushMissing(items, 'credit_authorization', 'Credit authorization', 'The deal can still be priced. Credit authorization is still needed before F&I.');
    }
    if (opts?.lenderCount === 0) {
      pushMissing(items, 'lenders', 'Lender matrix', 'No active lenders are set up for this store, so no lender can be matched.');
    }
  }
  if (contract) {
    if (enteredNumber(d.fourSquare?.rate) == null) {
      pushMissing(items, 'rate', 'Rate', 'The contract rate is not entered yet.');
    }
    if (!(enteredNumber(d.fourSquare?.term) != null && (enteredNumber(d.fourSquare?.term) as number) >= 1)) {
      pushMissing(items, 'term', 'Term', 'The contract term is not entered yet.');
    }
    if (!positive(d.fourSquare?.monthlyPayment)) {
      pushMissing(items, 'monthly_payment', 'Monthly payment', 'The contract payment is not entered yet.');
    }
  }
  return items;
}

export function collectBuilderAssumptions(deal: any, opts?: { defaultTaxRate?: number; defaultDocFee?: number }): BuilderAssumption[] {
  const d = deal || {};
  const assumptions: BuilderAssumption[] = [];
  const cash = isCashDeal(d);
  const contract = isPurchaseContract(d);

  if (!cash && !contract) {
    const resolved = resolveBuilderScore(d);
    if (resolved.assumed && resolved.score != null) {
      assumptions.push({
        field: 'credit_score',
        label: 'Estimated credit score',
        value: resolved.score,
        why:
          resolved.source === 'band'
            ? `Estimated from the ${resolved.band} credit band because no score was entered.`
            : `Estimated from the ${DEFAULT_BUILDER_BAND} credit band because no score or band was entered.`,
      });
    }
    if (enteredNumber(d.fourSquare?.desiredTerm) == null) {
      assumptions.push({
        field: 'desired_term',
        label: 'Estimated term',
        value: DEFAULT_BUILDER_TERM,
        why: 'No desired term was entered, so pricing used 72 months.',
      });
    }
  }
  if (enteredNumber(d.fourSquare?.taxRate) == null && opts?.defaultTaxRate != null) {
    assumptions.push({
      field: 'tax_rate',
      label: 'Estimated tax rate',
      value: opts.defaultTaxRate,
      why: 'No tax rate was entered, so the store default was used.',
    });
  }
  if (enteredNumber(d.fourSquare?.docFee) == null && opts?.defaultDocFee != null) {
    assumptions.push({
      field: 'doc_fee',
      label: 'Estimated doc fee',
      value: opts.defaultDocFee,
      why: 'No doc fee was entered, so the store default was used.',
    });
  }
  return assumptions;
}

export function lenderReasonsWhenNoneFit(matches: Array<{ name?: string; fit?: string; reasons?: string[] }> | undefined, doesntQualify?: Array<{ name?: string; fit?: string; reasons?: string[] }>): BuilderLenderReason[] {
  const rows = [...(matches || []), ...(doesntQualify || [])];
  if (!rows.length) return [];
  if (rows.some((row) => row.fit && row.fit !== 'fail')) return [];
  return rows.map((row) => ({
    name: String(row.name || 'Lender'),
    fit: row.fit,
    reasons: Array.isArray(row.reasons) && row.reasons.length ? row.reasons : ['This lender does not fit the deal as structured.'],
  }));
}

export class BuilderRunError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BuilderRunError';
    this.code = code;
  }
}

/** Plain-English text for a fatal builder failure. Never a stack or a raw 500. */
export function builderFatalMessage(err: unknown): { code: string; message: string } {
  if (err instanceof BuilderRunError) return { code: err.code, message: err.message };
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (/timed out|timeout|aborted|AbortError/i.test(cleaned) || (err as any)?.name === 'TimeoutError' || (err as any)?.name === 'AbortError') {
    return { code: 'BUILDER_TIMEOUT', message: 'Deal Builder took too long to finish. The deal is back in review. Try running it again.' };
  }
  if (/Cast to ObjectId|BSON|ObjectId/i.test(cleaned)) {
    return { code: 'BUILDER_SAVE', message: 'Deal Builder priced the deal but could not save a lender match. Try running it again.' };
  }
  if (/ECONNREFUSED|ENOTFOUND|MongoNetwork|not connected|buffering timed out/i.test(cleaned)) {
    return { code: 'BUILDER_DB', message: 'Deal Builder could not reach the database. The deal is back in review. Try again in a moment.' };
  }
  if (cleaned && cleaned.length < 180 && !/^\s*at\s/.test(cleaned) && !/internal server error/i.test(cleaned)) {
    return { code: 'BUILDER_FAILED', message: `Deal Builder stopped: ${cleaned}` };
  }
  return { code: 'BUILDER_FAILED', message: 'Deal Builder stopped because of an unexpected problem. The deal is back in review. Try again.' };
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new BuilderRunError('BUILDER_TIMEOUT', message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Structured run log. Ids and codes only — no customer names, scores, or income. */
export function logBuilderRun(entry: BuilderRunLog) {
  logger.info(
    {
      event: 'deal_builder_run',
      dealId: entry.dealId,
      outcome: entry.outcome,
      missingFields: entry.missingFields,
      errorCode: entry.errorCode || null,
      durationMs: entry.durationMs,
    },
    'deal_builder_run',
  );
}

export function previewBuilderRun(deal: any, opts?: { lenderCount?: number; defaultTaxRate?: number; defaultDocFee?: number }) {
  const missing = collectBuilderMissing(deal, { lenderCount: opts?.lenderCount });
  const assumptions = collectBuilderAssumptions(deal, opts);
  return { missing, assumptions };
}
