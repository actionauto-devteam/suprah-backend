/**
 * Credit-union membership for Deal Builder.
 *
 * DEAL_BUILDER_CU_MEMBERSHIP is on unless it is set to false, 0, off, or no.
 * Rules live in cuMembershipRules.json so a later CUDL sheet can replace them.
 * Unknown never hides a lender. A lender moves to Doesn't qualify only when
 * the known details rule out every path, and that miss is labeled soft.
 */
import { envEnabled } from '../../utils/envFlag';
import rulesFile from './cuMembershipRules.json';
import { utahCountyFromAddress, normalizeCountyName } from './utahCounty';

export type MembershipStatus = 'qualifies' | 'association' | 'unknown' | 'not_eligible';

export interface MembershipAssociation {
  name: string;
  fee: number;
  feeNote?: string;
  altName?: string;
  altFee?: number;
  anyone?: boolean;
  utahOnly?: boolean;
}

export interface CuMembershipRule {
  id: string;
  partnerKeys?: string[];
  names: string[];
  excludeNames?: string[];
  coverage: 'full' | 'partial' | 'unknown';
  membershipRequired: boolean;
  liveCounties?: string[];
  partialLiveCounties?: string[];
  workCounties?: string[];
  partialWorkCounties?: string[];
  liveOnly?: boolean;
  liveStates?: string[];
  otherLiveStates?: string[];
  geographyIncomplete?: boolean;
  employers?: string[];
  employerOpen?: boolean;
  schools?: string[];
  unions?: string[];
  unionRequired?: boolean;
  family?: boolean;
  existingMember?: boolean;
  association?: MembershipAssociation;
  unconfirmedPath?: boolean;
  identityUnconfirmed?: boolean;
  /** Indirect loans are for existing members. A listed join path stays confirm. */
  existingMembersOnly?: boolean;
  confirmJoin?: string;
  /** Entire states that qualify, such as Wyoming for Trona Valley. */
  wholeStates?: string[];
  /** New-member score floor. Soft note only; never a hard block. */
  newMemberMinScore?: number;
  branchBelowScore?: number;
  softNotes?: string[];
  sources?: string[];
}

export interface MembershipPersonFacts {
  state?: string;
  county?: string;
  workCounty?: string;
  employer?: string;
  unionOrSchool?: string;
  currentCreditUnions?: string[];
  familyCreditUnions?: string[];
  willingToJoinAssociation?: boolean;
  /** Older deals: true meant a member of some credit union. */
  creditUnionMember?: boolean;
  addressKnown?: boolean;
}

export interface MembershipDealFacts {
  borrower: MembershipPersonFacts;
  coBorrower?: MembershipPersonFacts | null;
  score?: number;
  creditHistoryMonths?: number;
}

export interface LenderMembership {
  status: MembershipStatus;
  path: string;
  associationName?: string;
  associationFee?: number;
  viaCoBorrower?: boolean;
  soft?: boolean;
  ruleId?: string;
  coverage?: CuMembershipRule['coverage'];
  notes?: string[];
}

interface RulesFile {
  version: string;
  lenders: CuMembershipRule[];
}

const RULES = rulesFile as RulesFile;

export const CU_MEMBERSHIP_RULES_VERSION = RULES.version;

export function cuMembershipEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DEAL_BUILDER_CU_MEMBERSHIP;
  if (raw == null || String(raw).trim() === '') return envEnabled('DEAL_BUILDER_CU_MEMBERSHIP');
  return envEnabled('DEAL_BUILDER_CU_MEMBERSHIP');
}

function text(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t || undefined;
}

function norm(v: unknown): string {
  return String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function list(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.map((item) => text(item)).filter((item): item is string => !!item);
  return out;
}

function bool(v: unknown): boolean | undefined {
  return v === true || v === false ? v : undefined;
}

function stateCode(v: unknown): string | undefined {
  const raw = text(v);
  if (!raw) return undefined;
  if (/^[a-z]{2}$/i.test(raw)) return raw.toUpperCase();
  if (/^utah$/i.test(raw)) return 'UT';
  return raw.toUpperCase();
}

function namesMatch(have: string, wants: string[]): boolean {
  const h = norm(have);
  if (!h) return false;
  return wants.some((want) => {
    const w = norm(want);
    return w.length >= 2 && (h.includes(w) || w.includes(h));
  });
}

function listMatchesLender(values: string[] | undefined, rule: CuMembershipRule, lenderName: string): boolean {
  if (!values?.length) return false;
  const aliases = [...(rule.names || []), lenderName, rule.id];
  return values.some((value) => namesMatch(value, aliases));
}

export function findMembershipRule(lender: { partnerKey?: string | null; name?: string | null; type?: string | null }): CuMembershipRule | null {
  const key = text(lender.partnerKey);
  const name = norm(lender.name);
  for (const rule of RULES.lenders) {
    if (key && rule.partnerKeys?.includes(key)) return rule;
  }
  for (const rule of RULES.lenders) {
    if (rule.excludeNames?.some((ex) => name.includes(norm(ex)))) continue;
    if (rule.names.some((alias) => name.includes(norm(alias)))) return rule;
  }
  return null;
}

function personFrom(input: {
  address?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null;
  employer?: string | null;
  membership?: {
    workCounty?: string | null;
    unionOrSchool?: string | null;
    currentCreditUnions?: string[] | null;
    familyCreditUnions?: string[] | null;
    willingToJoinAssociation?: boolean | null;
  } | null;
  creditUnionMember?: boolean | null;
}): MembershipPersonFacts {
  const address = input.address || undefined;
  const state = stateCode(address?.state);
  const county = utahCountyFromAddress(address || undefined);
  const current = list(input.membership?.currentCreditUnions);
  const family = list(input.membership?.familyCreditUnions);
  return {
    state,
    county,
    workCounty: normalizeCountyName(input.membership?.workCounty) || text(input.membership?.workCounty),
    employer: text(input.employer),
    unionOrSchool: text(input.membership?.unionOrSchool),
    currentCreditUnions: current,
    familyCreditUnions: family,
    willingToJoinAssociation: bool(input.membership?.willingToJoinAssociation),
    creditUnionMember: bool(input.creditUnionMember),
    addressKnown: !!(text(address?.city) || text(address?.zip) || text(address?.state) || text(address?.street)),
  };
}

export function readMembershipFacts(deal: {
  customer?: { address?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null } | null;
  coBuyer?: {
    present?: boolean | null;
    address?: { street?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null;
    employer?: string | null;
  } | null;
  creditApp?: { employer?: string | null; creditUnionMember?: boolean | null; creditScore?: number | null; creditHistoryMonths?: number | null } | null;
  membership?: {
    borrower?: MembershipPersonFacts extends never ? never : {
      workCounty?: string | null;
      unionOrSchool?: string | null;
      currentCreditUnions?: string[] | null;
      familyCreditUnions?: string[] | null;
      willingToJoinAssociation?: boolean | null;
    } | null;
    coBorrower?: {
      workCounty?: string | null;
      unionOrSchool?: string | null;
      currentCreditUnions?: string[] | null;
      familyCreditUnions?: string[] | null;
      willingToJoinAssociation?: boolean | null;
    } | null;
  } | null;
} | null | undefined): MembershipDealFacts {
  const borrower = personFrom({
    address: deal?.customer?.address,
    employer: deal?.creditApp?.employer,
    membership: deal?.membership?.borrower,
    creditUnionMember: deal?.creditApp?.creditUnionMember,
  });
  const coPresent = deal?.coBuyer?.present === true;
  const score = typeof deal?.creditApp?.creditScore === 'number' ? deal.creditApp.creditScore : undefined;
  const creditHistoryMonths = typeof deal?.creditApp?.creditHistoryMonths === 'number' ? deal.creditApp.creditHistoryMonths : undefined;
  return {
    borrower,
    coBorrower: coPresent
      ? personFrom({
          address: deal?.coBuyer?.address,
          employer: deal?.coBuyer?.employer,
          membership: deal?.membership?.coBorrower,
        })
      : null,
    score,
    creditHistoryMonths,
  };
}

type PathHit = { kind: 'direct' | 'association' | 'unknown' | 'miss'; path: string; associationName?: string; associationFee?: number };

function countyIn(county: string | undefined, list: string[] | undefined): boolean {
  if (!county || !list?.length) return false;
  const want = county.toLowerCase();
  return list.some((item) => item.toLowerCase() === want);
}

function employerHit(person: MembershipPersonFacts, rule: CuMembershipRule): boolean {
  if (!person.employer || !rule.employers?.length) return false;
  return namesMatch(person.employer, rule.employers);
}

function schoolOrUnionHit(person: MembershipPersonFacts, rule: CuMembershipRule): string | undefined {
  const value = person.unionOrSchool;
  if (!value) return undefined;
  if (rule.unions?.length && namesMatch(value, rule.unions)) return `Union: ${value}`;
  if (rule.schools?.length && namesMatch(value, rule.schools)) return `School: ${value}`;
  if (rule.unionRequired && namesMatch(value, ['union', 'operating', 'engineer'])) return `Union: ${value}`;
  return undefined;
}

function associationOpen(person: MembershipPersonFacts, rule: CuMembershipRule): boolean {
  if (!rule.association) return false;
  if (person.willingToJoinAssociation === false) return false;
  if (rule.association.utahOnly && person.state && person.state !== 'UT') return false;
  if (rule.association.utahOnly && !person.state && person.addressKnown) return false;
  return true;
}

function associationLabel(rule: CuMembershipRule): { path: string; associationName: string; associationFee: number } {
  const assoc = rule.association!;
  const fee = assoc.fee;
  const feeText = assoc.feeNote || (fee === 0 ? 'free' : `$${fee}`);
  const alt = assoc.altName ? ` or ${assoc.altName}${assoc.altFee != null ? ` ($${assoc.altFee})` : ''}` : '';
  return {
    path: `${assoc.name}${alt} · ${feeText}`,
    associationName: assoc.name,
    associationFee: fee,
  };
}

function onlyAddressKnown(person: MembershipPersonFacts): boolean {
  return (
    !!person.addressKnown &&
    !person.workCounty &&
    !person.employer &&
    !person.unionOrSchool &&
    person.currentCreditUnions == null &&
    person.familyCreditUnions == null &&
    person.willingToJoinAssociation === undefined &&
    person.creditUnionMember !== true &&
    person.creditUnionMember !== false
  );
}

function evaluatePerson(person: MembershipPersonFacts, rule: CuMembershipRule, lenderName: string): PathHit {
  if (rule.membershipRequired === false) return { kind: 'direct', path: 'No membership needed' };
  if (rule.identityUnconfirmed || rule.coverage === 'unknown') return { kind: 'unknown', path: 'Membership: confirm' };

  if (listMatchesLender(person.currentCreditUnions, rule, lenderName)) return { kind: 'direct', path: 'Existing member' };
  if (person.currentCreditUnions == null && person.creditUnionMember === true) return { kind: 'direct', path: 'Existing member' };

  if (rule.family && listMatchesLender(person.familyCreditUnions, rule, lenderName)) return { kind: 'direct', path: 'Family member' };

  if (rule.existingMembersOnly) return { kind: 'unknown', path: 'Membership: confirm' };

  if (person.state && rule.wholeStates?.includes(person.state)) return { kind: 'direct', path: `Lives in ${person.state}` };
  if (person.county && countyIn(person.county, rule.liveCounties)) return { kind: 'direct', path: `Lives in ${person.county} County` };
  if (person.workCounty && countyIn(person.workCounty, rule.workCounties || rule.liveCounties) && !rule.liveOnly) {
    return { kind: 'direct', path: `Works in ${person.workCounty} County` };
  }

  if (employerHit(person, rule)) return { kind: 'direct', path: `Employer: ${person.employer}` };
  const group = schoolOrUnionHit(person, rule);
  if (group) return { kind: 'direct', path: group };

  const partialLive = person.county && countyIn(person.county, rule.partialLiveCounties);
  const partialWork = person.workCounty && countyIn(person.workCounty, rule.partialWorkCounties);
  if (partialLive || partialWork) return { kind: 'unknown', path: 'Membership: confirm' };

  if (person.state && rule.otherLiveStates?.includes(person.state)) return { kind: 'unknown', path: 'Membership: confirm' };

  if (associationOpen(person, rule) && (rule.association?.anyone || person.state === 'UT' || !rule.association?.utahOnly)) {
    const label = associationLabel(rule);
    return { kind: 'association', ...label };
  }

  if (rule.geographyIncomplete || rule.unconfirmedPath || rule.employerOpen) return { kind: 'unknown', path: 'Membership: confirm' };
  if (onlyAddressKnown(person)) return { kind: 'unknown', path: 'Membership: confirm' };

  const memberRuledOut =
    (person.currentCreditUnions != null && !listMatchesLender(person.currentCreditUnions, rule, lenderName)) ||
    (person.currentCreditUnions == null && person.creditUnionMember === false);
  const familyRuledOut = !rule.family || (person.familyCreditUnions != null && !listMatchesLender(person.familyCreditUnions, rule, lenderName));
  const liveRuledOut =
    (!rule.liveCounties?.length && !rule.wholeStates?.length) ||
    (!!person.state && !!rule.wholeStates?.length && !rule.wholeStates.includes(person.state) && person.state !== 'UT' && !(rule.otherLiveStates || []).includes(person.state)) ||
    (!!person.county && !countyIn(person.county, rule.liveCounties) && !countyIn(person.county, rule.partialLiveCounties) && !(person.state && rule.wholeStates?.includes(person.state))) ||
    (!!person.state && person.state !== 'UT' && !(rule.otherLiveStates || []).includes(person.state) && !(rule.wholeStates || []).includes(person.state) && !rule.liveCounties?.length);
  const workNeeded = !rule.liveOnly && !!(rule.workCounties?.length || rule.liveCounties?.length);
  const workRuledOut = !workNeeded || (!!person.workCounty && !countyIn(person.workCounty, rule.workCounties || rule.liveCounties) && !countyIn(person.workCounty, rule.partialWorkCounties));
  const employerNeeded = !!rule.employers?.length;
  const employerRuledOut = !employerNeeded || (!!person.employer && !employerHit(person, rule));
  const groupNeeded = !!(rule.schools?.length || rule.unions?.length || rule.unionRequired);
  const groupRuledOut = !groupNeeded || (!!person.unionOrSchool && !schoolOrUnionHit(person, rule));
  const associationRuledOut = !rule.association || person.willingToJoinAssociation === false || (!!rule.association.utahOnly && !!person.state && person.state !== 'UT');

  if (person.currentCreditUnions == null && person.creditUnionMember !== false) return { kind: 'unknown', path: 'Membership: confirm' };
  if (rule.family && person.familyCreditUnions == null) return { kind: 'unknown', path: 'Membership: confirm' };
  if ((rule.liveCounties?.length || rule.partialLiveCounties?.length) && !person.county && person.state === 'UT') return { kind: 'unknown', path: 'Membership: confirm' };
  if (workNeeded && !person.workCounty) return { kind: 'unknown', path: 'Membership: confirm' };
  if (employerNeeded && !person.employer) return { kind: 'unknown', path: 'Membership: confirm' };
  if (groupNeeded && !person.unionOrSchool) return { kind: 'unknown', path: 'Membership: confirm' };
  if (!person.county && !person.state && (rule.liveCounties?.length || rule.otherLiveStates?.length)) return { kind: 'unknown', path: 'Membership: confirm' };

  if (memberRuledOut && familyRuledOut && liveRuledOut && workRuledOut && employerRuledOut && groupRuledOut && associationRuledOut) {
    return { kind: 'miss', path: 'Not eligible' };
  }
  return { kind: 'unknown', path: 'Membership: confirm' };
}

function rankOf(status: MembershipStatus): number {
  if (status === 'qualifies') return 3;
  if (status === 'association') return 2;
  if (status === 'unknown') return 1;
  return 0;
}

function better(a: PathHit, b: PathHit): PathHit {
  const score = (hit: PathHit) => (hit.kind === 'direct' ? 3 : hit.kind === 'association' ? 2 : hit.kind === 'unknown' ? 1 : 0);
  return score(b) > score(a) ? b : a;
}

function softNotesFor(rule: CuMembershipRule | null, facts: MembershipDealFacts, path: string): string[] {
  if (!rule) return [];
  const notes = [...(rule.softNotes || [])];
  if (rule.confirmJoin) notes.push(rule.confirmJoin);
  const existing = /^Existing member/.test(path) || facts.borrower.creditUnionMember === true;
  if (rule.newMemberMinScore != null && !existing) {
    if (facts.score == null) notes.push(`New members need ${rule.newMemberMinScore}+ — confirm the score`);
    else if (facts.score < rule.newMemberMinScore) notes.push(`New members need ${rule.newMemberMinScore}+ (this score is ${facts.score}) — soft note, confirm with the lender`);
  }
  if (rule.branchBelowScore != null && facts.score != null && facts.score < rule.branchBelowScore) {
    notes.push(`Score under ${rule.branchBelowScore} must apply in branch — soft note`);
  }
  if (rule.branchBelowScore != null && facts.creditHistoryMonths != null && facts.creditHistoryMonths < 24) {
    notes.push('Thin file must apply in branch — soft note');
  }
  return [...new Set(notes)];
}

function toResult(hit: PathHit, rule: CuMembershipRule | null, viaCoBorrower: boolean, facts: MembershipDealFacts): LenderMembership {
  const status: MembershipStatus = hit.kind === 'direct' ? 'qualifies' : hit.kind === 'association' ? 'association' : hit.kind === 'miss' ? 'not_eligible' : 'unknown';
  let path = hit.path;
  if (viaCoBorrower && status === 'qualifies') path = `${hit.path} · via co-borrower, confirm with lender`;
  else if (viaCoBorrower && status === 'association') path = `${hit.path} · via co-borrower, confirm with lender`;
  const notes = softNotesFor(rule, facts, path);
  return {
    status,
    path: status === 'unknown' ? 'Membership: confirm' : path,
    associationName: hit.associationName,
    associationFee: hit.associationFee,
    viaCoBorrower: viaCoBorrower || undefined,
    soft: status === 'not_eligible' || notes.length ? true : undefined,
    ruleId: rule?.id,
    coverage: rule?.coverage || 'unknown',
    notes: notes.length ? notes : undefined,
  };
}

export function evaluateLenderMembership(
  lender: { partnerKey?: string | null; name?: string | null; type?: string | null },
  facts: MembershipDealFacts,
): LenderMembership {
  const rule = findMembershipRule(lender);
  const lenderName = text(lender.name) || 'This lender';
  if (!rule) {
    const creditUnion = lender.type === 'credit_union' || /credit union|\bcu\b|fcu/i.test(lenderName);
    if (!creditUnion && lender.type && lender.type !== 'credit_union') {
      return { status: 'qualifies', path: 'No membership needed', coverage: 'unknown' };
    }
    return { status: 'unknown', path: 'Membership: confirm', coverage: 'unknown' };
  }
  const borrower = evaluatePerson(facts.borrower, rule, lenderName);
  const co = facts.coBorrower ? evaluatePerson(facts.coBorrower, rule, lenderName) : null;
  if (!co) return toResult(borrower, rule, false, facts);
  const best = better(borrower, co);
  const viaCo = rankOf(toResult(borrower, rule, false, facts).status) < rankOf(toResult(co, rule, false, facts).status);
  return toResult(best, rule, viaCo && (best.kind === 'direct' || best.kind === 'association'), facts);
}

interface RankedMembershipMatch {
  name: string;
  partnerKey?: string | null;
  type?: string | null;
  fit?: string;
  membership?: LenderMembership;
  eligibility?: { status?: string; reasons?: string[]; info?: string[] };
  notes?: string[];
}

export function applyCuMembership<T extends RankedMembershipMatch>(
  matches: T[],
  doesntQualify: T[] | undefined,
  facts: MembershipDealFacts,
): { kept: T[]; doesntQualify: T[] } {
  if (!cuMembershipEnabled()) return { kept: matches, doesntQualify: doesntQualify || [] };
  const kept: T[] = [];
  const blocked: T[] = [...(doesntQualify || [])];
  for (const match of matches) {
    const membership = evaluateLenderMembership(match, facts);
    const next = { ...match, membership };
    const notes = [...(next.notes || [])];
    for (const note of membership.notes || []) if (!notes.includes(note)) notes.push(note);
    if (membership.status === 'unknown') {
      if (!notes.includes('Membership: confirm')) notes.unshift('Membership: confirm');
      kept.push({ ...next, notes });
    } else if (membership.status === 'not_eligible') {
      blocked.push({ ...next, notes });
    } else {
      kept.push(notes.length ? { ...next, notes } : next);
    }
  }
  blocked.sort((a, b) => a.name.localeCompare(b.name));
  return { kept, doesntQualify: blocked };
}

/**
 * Qualifies and unknown keep the order they already have.
 * Association sits just below those direct paths.
 * Unverified demotions stay in place: membership ranking does not lift a
 * demoted lender above a verified one.
 */
export function applyCuMembershipRanking<T extends { membership?: LenderMembership | null; fit?: string; ratesUnverified?: boolean }>(matches: T[]): T[] {
  if (!cuMembershipEnabled() || !matches.length) return matches;
  const tier = (match: T) => {
    const unverified = match.ratesUnverified === true ? 2 : 0;
    const association = match.membership?.status === 'association' ? 1 : 0;
    return unverified + association;
  };
  return matches
    .map((match, index) => ({ match, index }))
    .sort((a, b) => tier(a.match) - tier(b.match) || a.index - b.index)
    .map((row) => row.match);
}

/**
 * Deals priced before this check have stored lender matches with no membership.
 * Opening the deal has to evaluate those stored lists, or Numbers & lenders
 * shows only the fit badges. Soft membership misses already stored in
 * doesntQualify are checked again so a later fact can put the lender back.
 */
export function applyStoredCuMembership<T extends RankedMembershipMatch>(deal: {
  lenderMatches?: T[] | null;
  doesntQualify?: T[] | null;
  customer?: unknown;
  coBuyer?: unknown;
  creditApp?: unknown;
  membership?: unknown;
} | null | undefined): { lenderMatches: T[]; doesntQualify: T[] | undefined } {
  const matches = Array.isArray(deal?.lenderMatches) ? deal!.lenderMatches! : [];
  const blocked = Array.isArray(deal?.doesntQualify) ? deal!.doesntQualify! : undefined;
  if (!cuMembershipEnabled()) return { lenderMatches: matches, doesntQualify: blocked };
  const membershipBlocked = (blocked || []).filter((match) => match?.membership?.status === 'not_eligible' && match.membership.soft);
  const programBlocked = (blocked || []).filter((match) => !(match?.membership?.status === 'not_eligible' && match.membership.soft));
  const split = applyCuMembership([...matches, ...membershipBlocked], programBlocked, readMembershipFacts(deal as any));
  return {
    lenderMatches: applyCuMembershipRanking(split.kept),
    doesntQualify: blocked || split.doesntQualify.length ? split.doesntQualify : blocked,
  };
}

export function membershipUseAnywayAllowed(match: { membership?: LenderMembership | null; eligibility?: { status?: string } | null } | null | undefined): boolean {
  if (!match?.membership?.soft || match.membership.status !== 'not_eligible') return false;
  return match.eligibility?.status !== 'ineligible';
}

export function membershipPathLabel(match: { membership?: LenderMembership | null } | null | undefined): string {
  const membership = match?.membership;
  if (!membership) return '';
  if (membership.status === 'unknown') return 'Membership: confirm';
  if (membership.status === 'association') {
    const fee = membership.associationFee === 0 ? 'free' : membership.associationFee != null ? `$${membership.associationFee}` : '';
    return [membership.associationName || membership.path, fee].filter(Boolean).join(' · ');
  }
  return membership.path || '';
}
