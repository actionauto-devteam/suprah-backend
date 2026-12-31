/**
 * Lender eligibility for the Deal Builder.
 *
 * DEAL_BUILDER_LENDER_RULES is on unless it is set to false, 0, off, or no.
 * While it is off, callers must not attach these results, so ranking and
 * the deal payload stay as they were before the flag existed.
 *
 * Blank rules match everyone. Finance-manager defaults are seeded separately
 * (source `fm_notes`) and only onto lenders the org already has.
 */
import { z } from 'zod';
import { appliedRuleView, isRuleInForce, DEFAULT_STALE_DAYS, type AppliedLenderRule, type GovernedLenderRule, type LenderRuleSource } from './lenderRuleGovernance';

export type EligibilityStatus = 'eligible' | 'ineligible' | 'unknown';

export interface LenderEligibility {
  status: EligibilityStatus;
  reasons: string[];
  /** Positive ranks the lender higher among those that still qualify. Negative ranks it lower. */
  rankingAdjustment?: number;
  /** Non-blocking context, such as how membership is met. */
  info?: string[];
}

/** What an admin can store for one lender. Every field is optional. */
export interface LenderEligibilityRule {
  active?: boolean;
  /** Name used in reasons, e.g. "Alpine". Falls back to the lender's name. */
  shortName?: string;
  /** Credit-union (or other) membership is required. `false` means no separate membership check. */
  membershipRequired?: boolean;
  /** How membership is met when a separate check is not required. */
  membershipHow?: string;
  /** Free-text membership requirement the desk can read. */
  membershipRequirement?: string;
  /** Out-of-state buyers, compared with the dealership's home state. */
  outOfState?: 'allowed' | 'not_allowed' | 'in_person_only';
  /** The buyer must have a credit score on the deal. Missing score stays unknown. */
  establishedCreditRequired?: boolean;
  /**
   * Added to the sort when the condition matches. Positive boosts, negative demotes.
   * `ftbWithEstablishedCredit` is one preference step, not a rate.
   */
  rankingAdjustments?: {
    ftbWithEstablishedCredit?: number | null;
  };
  /** Where the rule came from. */
  source?: LenderRuleSource;
  /** Free-text geographic eligibility (county, membership field of membership, etc.). */
  geographicEligibility?: string;
  /** Two-letter states that satisfy the geographic rule. */
  states?: string[];
  /**
   * Two-letter states the buyer must live in.
   * A known miss is ineligible. A missing state stays unknown with a confirmation.
   */
  residencyStates?: string[];
  /** Free-text employer eligibility. */
  employerEligibility?: string;
  /** Employer names that satisfy the employer rule (matched loosely). */
  employers?: string[];
  /** Any other free-text requirement. Always needs a person to confirm it. */
  requirement?: string;
  /**
   * Whether a first-time buyer is allowed on each channel.
   * `false` is a ban. Omit a channel when the program doesn't limit it.
   */
  firstTimeBuyer?: {
    /** Overall ban when false. Omit when the program doesn't ban first-time buyers. */
    allowed?: boolean | null;
    direct?: boolean | null;
    /** False means the program will not take a first-time buyer on an indirect deal. */
    indirect?: boolean | null;
    /** First-time buyers need a credit score on the deal. */
    establishedCreditRequired?: boolean | null;
    /**
     * Minimum months on the job for first-time buyers.
     * `null` means the desk requires longer time but has not set the number yet.
     */
    minEmploymentMonths?: number | null;
  };
  minEmploymentMonths?: number;
  minResidenceMonths?: number;
  /** Minimum age of the credit file, in months. */
  minCreditHistoryMonths?: number;
  minScore?: number;
  maxTerm?: number;
  maxLtv?: number;
  /** Debt-to-income cap, percent. Null or omitted means the cap is unknown. */
  maxDti?: number | null;
  maxMileage?: number;
  /** Oldest model year the program will finance. */
  minModelYear?: number;
}

/** No limits. Not written to the database — orgs have zero rules until an admin adds one. */
export const EMPTY_LENDER_ELIGIBILITY_RULE: LenderEligibilityRule = {};

export interface DealEligibilityFacts {
  isFirstTimeBuyer?: boolean;
  /** true = indirect (dealer submits the loan), false = direct. */
  isIndirect?: boolean;
  /** Buyer will sign the contract at the dealership. */
  signingInPerson?: boolean;
  state?: string;
  employer?: string;
  employmentMonths?: number;
  residenceMonths?: number;
  creditHistoryMonths?: number;
  creditUnionMember?: boolean;
  score?: number;
  term?: number;
  ltv?: number;
  mileage?: number;
  vehicleYear?: number;
}

export interface LenderFmNote {
  id?: string;
  author?: { id?: string; name?: string };
  authorName?: string;
  text: string;
  createdAt?: Date | string;
  tags?: string[];
}

export interface LenderEligibilityCarrier {
  _id?: unknown;
  name?: string;
  eligibilityRule?: LenderEligibilityRule | null;
  fmNotes?: LenderFmNote[];
}

const STATE_NAMES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH',
  'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND',
  ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
  washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

const STATE_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(STATE_NAMES).map(([name, code]) => [
    code,
    name.replace(/\b\w/g, (ch) => ch.toUpperCase()).replace(/\bOf\b/g, 'of'),
  ]),
);

function stateLabel(code: string): string {
  return STATE_LABELS[code] || code;
}

function residencyFailReason(name: string, states: string[]): string {
  if (states.length === 1) return `${name} lends to ${stateLabel(states[0])} residents only`;
  return `${name} lends to ${states.map(stateLabel).join(', ')} residents only`;
}

function residencyConfirmReason(name: string, states: string[]): string {
  if (states.length === 1) return `Confirm ${stateLabel(states[0])} residency for ${name}`;
  return `Confirm residency (${states.map(stateLabel).join(', ')}) for ${name}`;
}

const OFF_VALUES = new Set(['0', 'false', 'no', 'off']);

/** On unless the flag is explicitly false, 0, off, or no. Unset stays on. */
export function lenderEligibilityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DEAL_BUILDER_LENDER_RULES;
  if (raw == null || String(raw).trim() === '') return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

/** Home state used when the org has not saved one. Action Auto is in Utah. */
export const DEFAULT_DEALERSHIP_STATE = 'UT';

export function normalizeStateCode(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const raw = input.trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
  if (!raw) return undefined;
  if (/^[a-z]{2}$/.test(raw)) return raw.toUpperCase();
  return STATE_NAMES[raw];
}

function text(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t || undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function bool(v: unknown): boolean | undefined {
  return v === true || v === false ? v : undefined;
}

function positive(v: unknown): number | undefined {
  const n = num(v);
  return n != null && n > 0 ? n : undefined;
}

function numText(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
}

function miles(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** Keep the existing first-time-buyer field and the newer name in step on save. */
export function mirrorFirstTimeBuyer(set: Record<string, unknown>): Record<string, unknown> {
  const next = set['fourSquare.isFirstTimeBuyer'];
  const prev = set['fourSquare.firstTimeBuyer'];
  if (next !== undefined && prev === undefined) set['fourSquare.firstTimeBuyer'] = next;
  if (prev !== undefined && next === undefined) set['fourSquare.isFirstTimeBuyer'] = prev;
  return set;
}

export function readDealFacts(
  deal: {
    customer?: { address?: { state?: string | null } | null } | null;
    worksheet?: { signingInPerson?: boolean | null } | null;
    fourSquare?: {
      firstTimeBuyer?: boolean | null;
      isFirstTimeBuyer?: boolean | null;
      isIndirect?: boolean | null;
      signingInPerson?: boolean | null;
      desiredTerm?: number | null;
    } | null;
    creditApp?: {
      isFirstTimeBuyer?: boolean | null;
      employer?: string | null;
      employmentMonths?: number | null;
      residenceMonths?: number | null;
      creditHistoryMonths?: number | null;
      creditAgeMonths?: number | null;
      creditUnionMember?: boolean | null;
      creditScore?: number | null;
      state?: string | null;
      residenceState?: string | null;
      address?: { state?: string | null } | null;
    } | null;
    vehicle?: { mileage?: number | null; year?: number | null } | null;
  } | null | undefined,
  computed: { ltv?: number; term?: number } = {},
): DealEligibilityFacts {
  const fs = deal?.fourSquare || {};
  const ca = deal?.creditApp || {};
  const vehicle = deal?.vehicle || {};
  const ftbValues = [fs.isFirstTimeBuyer, fs.firstTimeBuyer, ca.isFirstTimeBuyer];
  let isFirstTimeBuyer: boolean | undefined;
  if (ftbValues.some((v) => v === true)) isFirstTimeBuyer = true;
  else if (ftbValues.some((v) => v === false)) isFirstTimeBuyer = false;

  return {
    isFirstTimeBuyer,
    isIndirect: bool(fs.isIndirect),
    signingInPerson: bool(fs.signingInPerson) ?? bool(deal?.worksheet?.signingInPerson),
    state:
      normalizeStateCode(deal?.customer?.address?.state) ||
      normalizeStateCode(ca.address?.state) ||
      normalizeStateCode(ca.state) ||
      normalizeStateCode(ca.residenceState),
    employer: text(ca.employer),
    employmentMonths: num(ca.employmentMonths),
    residenceMonths: num(ca.residenceMonths),
    creditHistoryMonths: num(ca.creditHistoryMonths) ?? num(ca.creditAgeMonths),
    creditUnionMember: bool(ca.creditUnionMember),
    score: num(ca.creditScore),
    term: computed.term !== undefined ? num(computed.term) : num(fs.desiredTerm),
    ltv: num(computed.ltv),
    mileage: num(vehicle.mileage),
    vehicleYear: num(vehicle.year),
  };
}

export function ruleHasConstraints(rule: LenderEligibilityRule | null | undefined): boolean {
  if (!rule || rule.active === false) return false;
  if (rule.membershipRequired === true || text(rule.membershipHow)) return true;
  if (rule.outOfState === 'allowed' || rule.outOfState === 'not_allowed' || rule.outOfState === 'in_person_only') return true;
  if (rule.establishedCreditRequired === true) return true;
  if (text(rule.membershipRequirement) || text(rule.geographicEligibility) || text(rule.employerEligibility) || text(rule.requirement)) return true;
  if (rule.states?.some((s) => normalizeStateCode(s)) || rule.residencyStates?.some((s) => normalizeStateCode(s)) || rule.employers?.some((e) => text(e))) return true;
  const ftb = rule.firstTimeBuyer;
  if (ftb) {
    if (ftb.allowed === false || ftb.direct === false || ftb.indirect === false || ftb.establishedCreditRequired === true) return true;
    if (ftb.minEmploymentMonths === null || positive(ftb.minEmploymentMonths) != null) return true;
  }
  const boost = rule.rankingAdjustments?.ftbWithEstablishedCredit;
  if (typeof boost === 'number' && Number.isFinite(boost) && boost !== 0) return true;
  return [rule.minEmploymentMonths, rule.minResidenceMonths, rule.minCreditHistoryMonths, rule.minScore, rule.maxTerm, rule.maxLtv, rule.maxDti, rule.maxMileage, rule.minModelYear].some(
    (n) => positive(n) != null,
  );
}

function employerOk(employer: string, allowed: string[]): boolean {
  const have = employer.trim().toLowerCase();
  if (!have) return false;
  return allowed.some((raw) => {
    const want = String(raw || '').trim().toLowerCase();
    if (want.length < 2) return false;
    return have.includes(want) || want.includes(have);
  });
}

/**
 * Compare one lender's saved rule to this deal. No rule, an inactive rule,
 * or a blank rule is eligible. Missing facts stay in the ranking with a
 * confirmation note. A hard miss is ineligible.
 */
export interface EligibilityContext {
  /** Dealership home state. Defaults to Utah. */
  dealershipState?: string;
  now?: Date;
  /** Rules not verified in this many days are flagged. Default 90. */
  staleDays?: number;
}

export function evaluateLenderEligibility(
  rule: LenderEligibilityRule | null | undefined,
  facts: DealEligibilityFacts,
  lenderName: string,
  context: EligibilityContext = {},
): LenderEligibility {
  const name = text(rule?.shortName) || lenderName || 'This lender';
  if (!ruleHasConstraints(rule) || !rule) return { status: 'eligible', reasons: [] };

  const hard: string[] = [];
  const unknown: string[] = [];
  const info: string[] = [];
  let rankingAdjustment = 0;
  const home = normalizeStateCode(context.dealershipState) || DEFAULT_DEALERSHIP_STATE;

  const membershipText = text(rule.membershipRequirement);
  const membershipHow = text(rule.membershipHow);
  // The membership check owns credit-union join rules while its flag is on.
  const skipGenericMembership = process.env.DEAL_BUILDER_CU_MEMBERSHIP == null || !['0', 'false', 'no', 'off'].includes(String(process.env.DEAL_BUILDER_CU_MEMBERSHIP).trim().toLowerCase());
  if (skipGenericMembership) {
    if (membershipHow) info.push(membershipHow);
  } else if (rule.membershipRequired === true) {
    if (facts.creditUnionMember === false) hard.push(`${name} requires credit-union membership${membershipText ? ` — ${membershipText}` : ''}`);
    else if (facts.creditUnionMember !== true) unknown.push(`Confirm credit-union membership — ${name} requires it${membershipText ? `: ${membershipText}` : ''}`);
  } else if (rule.membershipRequired === false) {
    if (membershipHow) info.push(membershipHow);
  } else if (membershipHow) {
    info.push(membershipHow);
  } else if (membershipText) {
    unknown.push(`Confirm membership — ${membershipText}`);
  }

  if (rule.outOfState) {
    if (!facts.state) {
      unknown.push(`Confirm the buyer's state — ${name} ${outOfStateAsk(rule.outOfState)}`);
    } else if (facts.state !== home) {
      if (rule.outOfState === 'not_allowed') hard.push(`${name} doesn't finance out-of-state buyers`);
      else if (rule.outOfState === 'allowed') info.push(`${name} allows out-of-state buyers`);
      else if (facts.signingInPerson === true) info.push(`${name} allows this out-of-state buyer because they are signing in person`);
      else if (facts.signingInPerson === false) hard.push(`${name} allows out-of-state buyers only if they sign in person`);
      else unknown.push(`Confirm whether this buyer will sign in person — ${name} allows out-of-state buyers only if they sign in person`);
    }
  }

  const residencyStates = (rule.residencyStates || []).map((s) => normalizeStateCode(s)).filter((s): s is string => !!s);
  if (residencyStates.length) {
    if (!facts.state) unknown.push(residencyConfirmReason(name, residencyStates));
    else if (!residencyStates.includes(facts.state)) hard.push(residencyFailReason(name, residencyStates));
  }

  const geoText = text(rule.geographicEligibility);
  const states = (rule.states || []).map((s) => normalizeStateCode(s)).filter((s): s is string => !!s);
  if (states.length || geoText) {
    if (states.length && facts.state && !states.includes(facts.state)) {
      hard.push(`${name} doesn't meet the geographic requirement (buyer is in ${facts.state}${geoText ? `: ${geoText}` : ''})`);
    } else if (states.length && !facts.state) {
      unknown.push(`Confirm the buyer's state — ${name} requires geographic eligibility${geoText ? `: ${geoText}` : `: ${states.join(', ')}`}`);
    } else if (geoText) {
      // A county or employer-area sentence can't be checked from the state alone.
      unknown.push(`Confirm geographic eligibility — ${geoText}`);
    }
  }

  const employerText = text(rule.employerEligibility);
  const employers = (rule.employers || []).map((e) => text(e)).filter((e): e is string => !!e);
  if (employers.length || employerText) {
    if (employers.length && facts.employer && !employerOk(facts.employer, employers)) {
      hard.push(`${name} doesn't accept this employer (${facts.employer}${employerText ? `: ${employerText}` : ''})`);
    } else if (employers.length && !facts.employer) {
      unknown.push(`Confirm the employer — ${name} requires employer eligibility${employerText ? `: ${employerText}` : ''}`);
    } else if (employerText && !employers.length) {
      unknown.push(`Confirm employer eligibility — ${employerText}`);
    }
  }

  const extra = text(rule.requirement);
  if (extra) unknown.push(`Confirm this requirement — ${extra}`);

  const ftbRule = rule.firstTimeBuyer;
  const ftb = facts.isFirstTimeBuyer;
  if (ftbRule?.establishedCreditRequired === true) {
    if (ftb === true && facts.score == null) unknown.push(`Confirm the credit score — ${name} requires established credit for first-time buyers`);
    else if (ftb === undefined) unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} requires established credit for first-time buyers`);
  }
  if (ftbRule && (ftbRule.minEmploymentMonths === null || positive(ftbRule.minEmploymentMonths) != null)) {
    const months = ftbRule.minEmploymentMonths;
    if (ftb === true && months === null) unknown.push(`${name} requires longer time on the job for first-time buyers — the months minimum is not set yet`);
    else if (ftb === true && typeof months === 'number') {
      if (facts.employmentMonths == null) unknown.push(`Confirm time on the job — ${name} requires ${numText(months)} months for first-time buyers`);
      else if (facts.employmentMonths < months) hard.push(`${name} requires ${numText(months)} months on the job for first-time buyers (this buyer has ${numText(facts.employmentMonths)})`);
    } else if (ftb === undefined && months === null) unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} requires longer time on the job for first-time buyers (months not set yet)`);
    else if (ftb === undefined && typeof months === 'number') unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} requires ${numText(months)} months on the job for first-time buyers`);
  }
  const boost = rule.rankingAdjustments?.ftbWithEstablishedCredit;
  if (typeof boost === 'number' && Number.isFinite(boost) && boost !== 0) {
    if (ftb === true && facts.score != null) {
      rankingAdjustment += boost;
      info.push(`${name} prefers first-time buyers with established credit`);
    } else if (ftb === true && facts.score == null) unknown.push(`Confirm the credit score — ${name} prefers first-time buyers with established credit`);
    else if (ftb === undefined) unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} prefers first-time buyers with established credit`);
  }
  if (rule.establishedCreditRequired === true && facts.score == null) unknown.push(`Confirm the credit score — ${name} requires established credit`);

  const banDirect = ftbRule?.direct === false || ftbRule?.allowed === false;
  const banIndirect = ftbRule?.indirect === false || ftbRule?.allowed === false;
  if ((ftbRule?.direct === false || ftbRule?.indirect === false || ftbRule?.allowed === false) && (banDirect || banIndirect)) {
    const ftb = facts.isFirstTimeBuyer;
    const channel = facts.isIndirect;
    if (ftb === false) {
      /* Not a first-time buyer — the program limit doesn't apply. */
    } else if (banDirect && banIndirect) {
      if (ftb === true) hard.push(`${name} doesn't take first-time buyers`);
      else unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} doesn't take first-time buyers`);
    } else if (banIndirect) {
      if (ftb === true && channel === true) hard.push(`${name} doesn't take first-time buyers through indirect`);
      else if (ftb === true && channel === undefined) unknown.push(`Confirm whether this deal is indirect — ${name} doesn't take first-time buyers through indirect`);
      else if (ftb === undefined && channel === true) unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} doesn't take first-time buyers through indirect`);
      else if (ftb === undefined && channel === undefined) unknown.push(`Confirm first-time buyer status and whether this deal is indirect — ${name} doesn't take first-time buyers through indirect`);
    } else if (banDirect) {
      if (ftb === true && channel === false) hard.push(`${name} doesn't take first-time buyers through direct`);
      else if (ftb === true && channel === undefined) unknown.push(`Confirm whether this deal is direct — ${name} doesn't take first-time buyers through direct`);
      else if (ftb === undefined && channel === false) unknown.push(`Confirm whether the buyer is a first-time buyer — ${name} doesn't take first-time buyers through direct`);
      else if (ftb === undefined && channel === undefined) unknown.push(`Confirm first-time buyer status and whether this deal is direct — ${name} doesn't take first-time buyers through direct`);
    }
  }

  const job = positive(rule.minEmploymentMonths);
  if (job != null) {
    if (facts.employmentMonths == null) unknown.push(`Confirm time on the job — ${name} requires ${numText(job)} months`);
    else if (facts.employmentMonths < job) hard.push(`${name} requires ${numText(job)} months on the job (this buyer has ${numText(facts.employmentMonths)})`);
  }
  const residenceMin = positive(rule.minResidenceMonths);
  if (residenceMin != null) {
    if (facts.residenceMonths == null) unknown.push(`Confirm time at the residence — ${name} requires ${numText(residenceMin)} months`);
    else if (facts.residenceMonths < residenceMin) hard.push(`${name} requires ${numText(residenceMin)} months at the current residence (this buyer has ${numText(facts.residenceMonths)})`);
  }
  const history = positive(rule.minCreditHistoryMonths);
  if (history != null) {
    if (facts.creditHistoryMonths == null) unknown.push(`Confirm credit history — ${name} requires ${numText(history)} months of credit history`);
    else if (facts.creditHistoryMonths < history) hard.push(`${name} requires ${numText(history)} months of credit history (this file has ${numText(facts.creditHistoryMonths)})`);
  }
  const score = positive(rule.minScore);
  if (score != null) {
    if (facts.score == null) unknown.push(`Confirm the credit score — ${name} requires at least ${numText(score)}`);
    else if (facts.score < score) hard.push(`${name} requires a ${numText(score)} credit score (this buyer has ${numText(facts.score)})`);
  }
  const term = positive(rule.maxTerm);
  if (term != null) {
    if (facts.term == null) unknown.push(`Confirm the term — ${name}'s max term is ${numText(term)} months`);
    else if (facts.term > term) hard.push(`${name}'s max term is ${numText(term)} months (this deal is ${numText(facts.term)})`);
  }
  const ltv = positive(rule.maxLtv);
  if (ltv != null) {
    if (facts.ltv == null) unknown.push(`Confirm LTV — ${name}'s max LTV is ${numText(ltv)}%`);
    else if (facts.ltv > ltv) hard.push(`${name}'s max LTV is ${numText(ltv)}% (this deal is ${numText(facts.ltv)}%)`);
  }
  const mileage = positive(rule.maxMileage);
  if (mileage != null) {
    if (facts.mileage == null) unknown.push(`Confirm mileage — ${name}'s max mileage is ${miles(mileage)}`);
    else if (facts.mileage > mileage) hard.push(`${name}'s max mileage is ${miles(mileage)} (this vehicle has ${miles(facts.mileage)})`);
  }
  const minYear = positive(rule.minModelYear);
  if (minYear != null) {
    if (facts.vehicleYear == null) unknown.push(`Confirm the model year — ${name} requires ${numText(minYear)} or newer`);
    else if (facts.vehicleYear < minYear) hard.push(`${name} requires a ${numText(minYear)} or newer model (this vehicle is ${numText(facts.vehicleYear)})`);
  }

  const result: LenderEligibility = hard.length
    ? { status: 'ineligible', reasons: [...hard, ...unknown] }
    : unknown.length
      ? { status: 'unknown', reasons: unknown }
      : { status: 'eligible', reasons: [] };
  if (info.length && !hard.length) result.info = info;
  if (rankingAdjustment && !hard.length && !unknown.length) result.rankingAdjustment = rankingAdjustment;
  return result;
}

function outOfStateAsk(policy: NonNullable<LenderEligibilityRule['outOfState']>): string {
  if (policy === 'not_allowed') return "doesn't finance out-of-state buyers";
  if (policy === 'in_person_only') return 'allows out-of-state buyers only if they sign in person';
  return 'has a rule for out-of-state buyers';
}

interface RankedMatch {
  lenderId?: unknown;
  name: string;
  notes?: string[];
  eligibility?: LenderEligibility;
  appliedRules?: AppliedLenderRule[];
}

function decorate<T extends RankedMatch>(match: T, eligibility: LenderEligibility): T & { eligibility: LenderEligibility } {
  if (eligibility.status !== 'unknown' || !eligibility.reasons.length) return { ...match, eligibility };
  const notes = [...eligibility.reasons];
  for (const note of match.notes || []) if (!notes.includes(note)) notes.push(note);
  return { ...match, eligibility, notes };
}

function findCarrier(lenders: LenderEligibilityCarrier[], match: RankedMatch): LenderEligibilityCarrier | undefined {
  if (match.lenderId != null) {
    const byId = lenders.find((l) => l._id != null && String(l._id) === String(match.lenderId));
    if (byId) return byId;
  }
  return lenders.find((l) => l.name === match.name);
}

/**
 * Split a priced list. Ineligible lenders leave the ranking and come back
 * in `doesntQualify` (the "Doesn't qualify" group). Unknown and eligible
 * lenders keep their order.
 */
export function applyLenderEligibility<T extends RankedMatch>(
  matches: T[],
  lenders: LenderEligibilityCarrier[],
  facts: DealEligibilityFacts,
  context: EligibilityContext = {},
): { kept: Array<T & { eligibility: LenderEligibility; fmNotes?: LenderFmNote[] }>; doesntQualify: Array<T & { eligibility: LenderEligibility; fmNotes?: LenderFmNote[] }> } {
  const kept: Array<T & { eligibility: LenderEligibility; fmNotes?: LenderFmNote[] }> = [];
  const doesntQualify: Array<T & { eligibility: LenderEligibility; fmNotes?: LenderFmNote[] }> = [];
  const now = context.now || new Date();
  const staleDays = context.staleDays && context.staleDays > 0 ? context.staleDays : DEFAULT_STALE_DAYS;
  for (const match of matches) {
    const lender = findCarrier(lenders, match);
    const rule = lender?.eligibilityRule as (GovernedLenderRule & { _id?: unknown }) | null | undefined;
    const inForce = !rule || isRuleInForce(rule, now);
    const eligibility = inForce ? evaluateLenderEligibility(rule, facts, match.name, context) : { status: 'eligible' as const, reasons: [] as string[] };
    let next: T & { eligibility: LenderEligibility; fmNotes?: LenderFmNote[]; appliedRules?: AppliedLenderRule[] } = decorate(match, eligibility);
    if (rule && inForce && (rule.status || rule.source || rule._id)) {
      const view = appliedRuleView(rule, now, staleDays);
      next.appliedRules = [view];
      if (view.stale) {
        const note = view.lastVerifiedAt
          ? `This lender rule was last verified on ${view.lastVerifiedAt.slice(0, 10)}`
          : 'This lender rule has not been verified';
        next = { ...next, eligibility: { ...next.eligibility, info: [...(next.eligibility.info || []), note] } };
      }
    }
    if (lender && Array.isArray(lender.fmNotes)) next.fmNotes = lender.fmNotes;
    if (next.eligibility.status === 'ineligible') doesntQualify.push(next);
    else kept.push(next);
  }
  doesntQualify.sort((a, b) => a.name.localeCompare(b.name));
  return { kept, doesntQualify };
}

export function attachEligibilityRules<L extends { _id?: unknown }>(
  lenders: L[],
  rules: Array<{ lenderId?: unknown; active?: boolean } & LenderEligibilityRule>,
): L[] {
  const byId = new Map<string, LenderEligibilityRule>();
  for (const rule of rules) {
    if (!rule || rule.active === false || rule.lenderId == null) continue;
    byId.set(String(rule.lenderId), rule);
  }
  if (!byId.size) return lenders;
  return lenders.map((lender) => {
    const rule = lender._id != null ? byId.get(String(lender._id)) : undefined;
    return rule ? { ...lender, eligibilityRule: rule } : lender;
  });
}

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const optionalNum = (min: number, max: number) => z.number().finite().min(min).max(max).nullable().optional();
const optionalBool = z.boolean().nullable().optional();

export const lenderRuleBodySchema = z
  .object({
    active: optionalBool,
    shortName: optionalText(80),
    membershipRequired: optionalBool,
    membershipRequirement: optionalText(500),
    geographicEligibility: optionalText(500),
    states: z.array(z.string().trim().min(1).max(32)).max(60).nullable().optional(),
    residencyStates: z.array(z.string().trim().min(1).max(32)).max(60).nullable().optional(),
    employerEligibility: optionalText(500),
    employers: z.array(z.string().trim().min(1).max(120)).max(40).nullable().optional(),
    requirement: optionalText(500),
    membershipHow: optionalText(500),
    outOfState: z.enum(['allowed', 'not_allowed', 'in_person_only']).nullable().optional(),
    establishedCreditRequired: optionalBool,
    rankingAdjustments: z
      .object({
        ftbWithEstablishedCredit: z.number().finite().min(-100).max(100).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    source: z
      .object({
        kind: z.enum(['fm_note', 'rate_sheet', 'lender_rep']),
        reference: z.string().trim().max(500).nullable().optional(),
        attachmentUrl: z.string().trim().max(2000).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    firstTimeBuyer: z
      .object({
        allowed: optionalBool,
        direct: optionalBool,
        indirect: optionalBool,
        establishedCreditRequired: optionalBool,
        minEmploymentMonths: z.number().finite().min(0).max(1200).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    minEmploymentMonths: optionalNum(0, 1200),
    minResidenceMonths: optionalNum(0, 1200),
    minCreditHistoryMonths: optionalNum(0, 1200),
    minScore: optionalNum(0, 900),
    maxTerm: optionalNum(0, 240),
    maxLtv: optionalNum(0, 500),
    maxDti: optionalNum(0, 200),
    maxMileage: optionalNum(0, 2_000_000),
    minModelYear: optionalNum(1900, 2100),
  })
  .strict();

export const lenderRuleCreateSchema = lenderRuleBodySchema.extend({
  lenderId: z.string().regex(/^[a-fA-F0-9]{24}$/, 'Pick a lender'),
});

export const lenderRulePatchSchema = lenderRuleBodySchema;

export interface LenderRuleWrite {
  set: Record<string, unknown>;
  unset: string[];
  error?: string;
}

function cleanStringList(values: string[] | null | undefined, kind: 'state' | 'text'): { value?: string[]; error?: string } {
  if (values == null) return {};
  const out: string[] = [];
  for (const raw of values) {
    if (kind === 'state') {
      const code = normalizeStateCode(raw);
      if (!code) return { error: `Unknown state "${raw}"` };
      if (!out.includes(code)) out.push(code);
    } else {
      const t = raw.trim();
      if (t && !out.some((e) => e.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return { value: out };
}

/** Turn a validated admin payload into $set / $unset. Null clears a field. */
export function lenderRuleWrite(body: z.infer<typeof lenderRuleBodySchema>): LenderRuleWrite {
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const assign = (key: string, value: unknown) => {
    if (value === undefined) return;
    if (value === null) unset.push(key);
    else set[key] = value;
  };

  assign('active', body.active);
  assign('shortName', body.shortName === null ? null : text(body.shortName));
  assign('membershipRequired', body.membershipRequired);
  assign('membershipHow', body.membershipHow === null ? null : text(body.membershipHow));
  assign('membershipRequirement', body.membershipRequirement === null ? null : text(body.membershipRequirement));
  assign('outOfState', body.outOfState);
  assign('establishedCreditRequired', body.establishedCreditRequired);
  if (body.source !== undefined) {
    if (body.source === null) unset.push('source');
    else {
      set.source = {
        kind: body.source.kind,
        ...(body.source.reference ? { reference: body.source.reference } : {}),
        ...(body.source.attachmentUrl ? { attachmentUrl: body.source.attachmentUrl } : {}),
      };
    }
  }
  assign('geographicEligibility', body.geographicEligibility === null ? null : text(body.geographicEligibility));
  assign('employerEligibility', body.employerEligibility === null ? null : text(body.employerEligibility));
  assign('requirement', body.requirement === null ? null : text(body.requirement));
  assign('minEmploymentMonths', body.minEmploymentMonths);
  assign('minResidenceMonths', body.minResidenceMonths);
  assign('minCreditHistoryMonths', body.minCreditHistoryMonths);
  assign('minScore', body.minScore);
  assign('maxTerm', body.maxTerm);
  assign('maxLtv', body.maxLtv);
  assign('maxDti', body.maxDti);
  assign('maxMileage', body.maxMileage);
  assign('minModelYear', body.minModelYear);

  if (body.states !== undefined) {
    if (body.states === null) unset.push('states');
    else {
      const cleaned = cleanStringList(body.states, 'state');
      if (cleaned.error) return { set, unset, error: cleaned.error };
      set.states = cleaned.value || [];
    }
  }
  if (body.residencyStates !== undefined) {
    if (body.residencyStates === null) unset.push('residencyStates');
    else {
      const cleaned = cleanStringList(body.residencyStates, 'state');
      if (cleaned.error) return { set, unset, error: cleaned.error };
      set.residencyStates = cleaned.value || [];
    }
  }
  if (body.employers !== undefined) {
    if (body.employers === null) unset.push('employers');
    else {
      const cleaned = cleanStringList(body.employers, 'text');
      if (cleaned.error) return { set, unset, error: cleaned.error };
      set.employers = cleaned.value || [];
    }
  }
  if (body.rankingAdjustments !== undefined) {
    if (body.rankingAdjustments === null) unset.push('rankingAdjustments');
    else {
      const boost = body.rankingAdjustments.ftbWithEstablishedCredit;
      if (boost === null) unset.push('rankingAdjustments.ftbWithEstablishedCredit');
      else if (boost !== undefined) set['rankingAdjustments.ftbWithEstablishedCredit'] = boost;
    }
  }
  if (body.firstTimeBuyer !== undefined) {
    if (body.firstTimeBuyer === null) unset.push('firstTimeBuyer');
    else {
      const ftbFields = ['allowed', 'direct', 'indirect', 'establishedCreditRequired', 'minEmploymentMonths'] as const;
      for (const key of ftbFields) {
        const value = body.firstTimeBuyer[key];
        if (value === null) unset.push(`firstTimeBuyer.${key}`);
        else if (value !== undefined) set[`firstTimeBuyer.${key}`] = value;
      }
    }
  }
  return { set, unset };
}

/** Nested document for create. Patch keeps the dotted $set keys. */
export function expandRuleSet(set: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(set)) {
    if (!key.includes('.')) {
      out[key] = value;
      continue;
    }
    const parts = key.split('.');
    let cursor = out;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof cursor[parts[i]] !== 'object' || cursor[parts[i]] == null) cursor[parts[i]] = {};
      cursor = cursor[parts[i]];
    }
    cursor[parts[parts.length - 1]] = value;
  }
  return out;
}

function firstTimeBuyerDTO(ftb: any) {
  if (!ftb) return undefined;
  const out: Record<string, unknown> = {};
  if (ftb.allowed != null) out.allowed = ftb.allowed === true;
  if (ftb.direct != null) out.direct = ftb.direct === true;
  if (ftb.indirect != null) out.indirect = ftb.indirect === true;
  if (ftb.establishedCreditRequired != null) out.establishedCreditRequired = ftb.establishedCreditRequired === true;
  if (ftb.minEmploymentMonths === null) out.minEmploymentMonths = null;
  else if (num(ftb.minEmploymentMonths) != null) out.minEmploymentMonths = num(ftb.minEmploymentMonths);
  return Object.keys(out).length ? out : undefined;
}

export function toLenderRuleDTO(rule: any, lenderName?: string) {
  const boost = rule?.rankingAdjustments?.ftbWithEstablishedCredit;
  const rankingAdjustments = num(boost) != null ? { ftbWithEstablishedCredit: num(boost) } : undefined;
  return {
    id: rule?._id ? String(rule._id) : undefined,
    lenderId: rule?.lenderId ? String(rule.lenderId) : undefined,
    lenderName: lenderName || undefined,
    active: rule?.active !== false,
    version: typeof rule?.version === 'number' ? rule.version : undefined,
    status: rule?.status,
    owner: rule?.owner ? String(rule.owner) : rule?.owner === null ? null : undefined,
    effectiveFrom: rule?.effectiveFrom || undefined,
    effectiveTo: rule?.effectiveTo || undefined,
    source: rule?.source && typeof rule.source === 'object' ? rule.source : undefined,
    lastVerifiedAt: rule?.lastVerifiedAt || undefined,
    lastVerifiedBy: rule?.lastVerifiedBy ? String(rule.lastVerifiedBy) : rule?.lastVerifiedBy === null ? null : undefined,
    history: Array.isArray(rule?.history) ? rule.history : undefined,
    shortName: text(rule?.shortName),
    membershipRequired: bool(rule?.membershipRequired),
    membershipHow: text(rule?.membershipHow),
    membershipRequirement: text(rule?.membershipRequirement),
    outOfState: rule?.outOfState === 'allowed' || rule?.outOfState === 'not_allowed' || rule?.outOfState === 'in_person_only' ? rule.outOfState : undefined,
    establishedCreditRequired: bool(rule?.establishedCreditRequired),
    rankingAdjustments,
    geographicEligibility: text(rule?.geographicEligibility),
    states: Array.isArray(rule?.states) && rule.states.length ? rule.states : undefined,
    residencyStates: Array.isArray(rule?.residencyStates) && rule.residencyStates.length ? rule.residencyStates : undefined,
    employerEligibility: text(rule?.employerEligibility),
    employers: Array.isArray(rule?.employers) && rule.employers.length ? rule.employers : undefined,
    requirement: text(rule?.requirement),
    firstTimeBuyer: firstTimeBuyerDTO(rule?.firstTimeBuyer),
    minEmploymentMonths: num(rule?.minEmploymentMonths),
    minResidenceMonths: num(rule?.minResidenceMonths),
    minCreditHistoryMonths: num(rule?.minCreditHistoryMonths),
    minScore: num(rule?.minScore),
    maxTerm: num(rule?.maxTerm),
    maxLtv: num(rule?.maxLtv),
    maxDti: num(rule?.maxDti),
    maxMileage: num(rule?.maxMileage),
    minModelYear: num(rule?.minModelYear),
    updatedAt: rule?.updatedAt,
  };
}
