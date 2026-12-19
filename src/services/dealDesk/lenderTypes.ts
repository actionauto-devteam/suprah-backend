/**
 * Lender program model — rich enough to hold a real indirect-lending rate
 * sheet: score tiers × term × model year, LTV limits (per tier or per rate
 * row), minimum amount per term, rate adds, dealer flats, mileage/term caps.
 */

export interface RateRow {
  /** Vehicle model-year range this row applies to (inclusive). */
  minYear?: number;
  maxYear?: number;
  /** Term window in months (inclusive). minTerm defaults to 1. */
  minTerm?: number;
  maxTerm: number;
  /** Minimum amount financed for this row (e.g. 84 mo needs $25,000+). */
  minAmount?: number;
  /** LTV limit for this row — overrides the tier's maxLtv. */
  maxLtv?: number;
  /** Mileage limit for this row. */
  maxMileage?: number;
  /** Only for new or only for used/cpo vehicles. */
  condition?: 'new' | 'used';
  /** null = "N/A" on the sheet (not offered). */
  rate: number | null;
}

export interface LenderTier {
  label: string;
  minScore: number;
  maxScore?: number;
  /** Front-end LTV limit (% of book). */
  maxLtv?: number;
  /** Out-the-door LTV incl. back-end products. */
  maxOtdLtv?: number;
  /** Warranty / service-contract dollar cap printed for this tier. */
  warrantyCap?: number;
  /** Warranty is also limited to this percent of vehicle value, whichever is less. */
  warrantyCapPct?: number;
  /** GAP dollar cap printed for this tier. */
  gapCap?: number;
  /** Combined backend dollar cap when the sheet does not split warranty and GAP. */
  backendCap?: number;
  /** Backend rule that is not a single dollar cap. */
  backendNote?: string;
  /** Tier-level overrides of the lender limits. */
  maxDti?: number;
  maxAmount?: number;
  maxTerm?: number;
  rates: RateRow[];
  note?: string;
}

export interface RateAdd {
  label: string;
  add: number;
  /** Applies when vehicle model year ≤ maxYear. */
  maxYear?: number;
  /** Applies when vehicle age (years) ≥ minAge. */
  minAge?: number;
  /** Applies when mileage ≥ minMileage. */
  minMileage?: number;
  /** Applies when front-end LTV > minLtv. */
  minLtv?: number;
  /** Applies when the priced term is at least this many months. */
  minTerm?: number;
  /** Applies when the priced term is at most this many months. */
  maxTerm?: number;
  /**
   * Adds in the same group are alternatives (only the largest applies, e.g.
   * an age/mileage ladder); adds in different groups stack.
   */
  group?: string;
  /** Several conditions on one add must ALL hold. */
}

/** Rate add when LTV is over the tier limit by up to `upTo` points. */
export interface LtvOverageAdd {
  upTo: number;
  add: number;
}

/** For a vehicle with mileage ≤ maxMileage, the longest term allowed. */
export interface TermMileageCap {
  maxMileage: number;
  maxTerm: number;
}

export interface FlatRule {
  label?: string;
  minScore?: number;
  maxScore?: number;
  minYear?: number;
  maxYear?: number;
  minAmount?: number;
  maxMileage?: number;
  minMileage?: number;
  minTerm?: number;
  /** When set, the rule applies only if the buyer is or is not a first-time buyer. */
  firstTimeBuyer?: boolean;
  /** % of amount financed. */
  pct?: number;
  /** Fixed dollar flat (instead of pct). */
  fixed?: number;
  /** Cap for this rule (falls back to lender.flatMax). */
  cap?: number;
}

export interface LenderProgram {
  /** Stable key used to update partner lenders on re-import. */
  partnerKey?: string;
  name: string;
  type: 'bank' | 'credit_union' | 'captive' | 'subprime' | 'other';
  active?: boolean;
  effectiveDate?: string;
  scoreModel?: string;
  /** Rates shown are "as low as" — the lender sets the real rate at approval. */
  estimateOnly?: boolean;
  /** Sheet rule: this lender does not take first-time buyers. */
  firstTimeBuyerAllowed?: boolean;

  minScore?: number;
  maxMileage?: number;
  maxVehicleAge?: number;
  minYear?: number;
  minAmount?: number;
  maxAmount?: number;
  minTerm?: number;
  maxTerm?: number;
  maxDti?: number;
  /**
   * Overrides the type default. `none` means no cap and no bank guide.
   * Credit unions otherwise soft-cap at 43% when the sheet has no cap.
   */
  dtiCapMode?: 'hard' | 'soft' | 'guide' | 'none';
  maxPti?: number;
  maxOtdLtv?: number;
  maxRate?: number;
  minIncome?: number;
  processingFee?: number;
  flatMax?: number;
  flatMinAmount?: number;

  tiers: LenderTier[];
  rateAdds?: RateAdd[];
  ltvOverageAdds?: LtvOverageAdd[];
  termMileageCaps?: TermMileageCap[];
  flats?: FlatRule[];

  states?: string[];
  valuation?: string;
  contact?: { phone?: string; email?: string; rep?: string };
  lienholder?: string;
  notes?: string[];
  source?: string;
}
