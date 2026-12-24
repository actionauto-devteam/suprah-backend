/**
 * Rank Ridgeline, Alpine, and OE Federal below the core Utah credit unions
 * until their rate sheets and eligibility rules are verified.
 *
 * The lenders stay on the matrix. Each match is labeled "Rates unverified".
 * DEAL_BUILDER_UNVERIFIED_LENDERS turns the demotion off when set to false, 0, off, or no.
 *
 * Evidence: finance predictions were 0 for 19 (Ridgeline 0/11, Alpine 0/5,
 * OE Federal 0/3). Dec 23 financed DealersCloud deals went to Cyprus, UCCU,
 * MACU, America First, and Wells Fargo.
 */
import { envEnabled } from '../../utils/envFlag';

export const RATES_UNVERIFIED_LABEL = 'Rates unverified';

export const CORE_UTAH_CU_KEYS = ['uccu', 'mountain-america-cu', 'america-first-cu', 'cyprus-cu'] as const;

export interface UnverifiedLenderConfig {
  partnerKey: string;
  names: string[];
}

/** Override by editing this list. An empty list ranks every lender as verified. */
export const unverifiedLenders: UnverifiedLenderConfig[] = [
  { partnerKey: 'ridgeline-fcu', names: ['ridgeline'] },
  { partnerKey: 'alpine-fcu', names: ['alpine'] },
  { partnerKey: 'oe-fcu', names: ['oe federal', 'oe fcu', 'operating engineers'] },
];

export function unverifiedLenderRankingEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_UNVERIFIED_LENDERS');
}

function norm(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isCoreUtahCu(match: { partnerKey?: string | null; name?: string | null } | null | undefined): boolean {
  const key = String(match?.partnerKey || '').trim().toLowerCase();
  if ((CORE_UTAH_CU_KEYS as readonly string[]).includes(key)) return true;
  const name = norm(match?.name);
  if (!name) return false;
  if (name === 'uccu' || name.includes('utah community')) return true;
  if (name.includes('mountain america') || name === 'macu') return true;
  if (name.includes('america first') || name === 'afcu') return true;
  if (name.includes('cyprus')) return true;
  return false;
}

export function isUnverifiedLender(match: { partnerKey?: string | null; name?: string | null } | null | undefined): boolean {
  const key = String(match?.partnerKey || '').trim().toLowerCase();
  if (unverifiedLenders.some((row) => row.partnerKey === key)) return true;
  const name = norm(match?.name);
  if (!name) return false;
  return unverifiedLenders.some((row) => row.names.some((alias) => name === alias || name.includes(alias)));
}

export function stampUnverifiedLender<T extends { partnerKey?: string | null; name?: string | null; reasons?: string[]; notes?: string[]; ratesUnverified?: boolean; rateSheetLabel?: string }>(
  match: T,
): T {
  if (!unverifiedLenderRankingEnabled() || !isUnverifiedLender(match)) return match;
  const reasons = match.reasons || [];
  const notes = match.notes || [];
  return {
    ...match,
    ratesUnverified: true,
    rateSheetLabel: match.rateSheetLabel || RATES_UNVERIFIED_LABEL,
    reasons: reasons.includes(RATES_UNVERIFIED_LABEL) ? reasons : [...reasons, RATES_UNVERIFIED_LABEL],
    notes: notes.includes(RATES_UNVERIFIED_LABEL) ? notes : [...notes, RATES_UNVERIFIED_LABEL],
  };
}

/**
 * Keep the existing order, then move qualifying unverified lenders to sit
 * after the last qualifying core Utah credit union.
 */
export function rankUnverifiedLendersBelowCore<T extends { fit?: string; partnerKey?: string | null; name?: string | null }>(
  matches: T[],
): T[] {
  if (!unverifiedLenderRankingEnabled() || !matches.length) return matches;
  const qualifyingCore = matches.some((match) => match.fit !== 'fail' && isCoreUtahCu(match));
  if (!qualifyingCore) return matches;
  const held: T[] = [];
  const deferred: T[] = [];
  for (const match of matches) {
    if (match.fit !== 'fail' && isUnverifiedLender(match)) deferred.push(match);
    else held.push(match);
  }
  if (!deferred.length) return matches;
  let lastCore = -1;
  held.forEach((match, index) => {
    if (match.fit !== 'fail' && isCoreUtahCu(match)) lastCore = index;
  });
  if (lastCore < 0) return matches;
  return [...held.slice(0, lastCore + 1), ...deferred, ...held.slice(lastCore + 1)];
}

export function applyUnverifiedLenderRanking<T extends { fit?: string; partnerKey?: string | null; name?: string | null; reasons?: string[]; notes?: string[] }>(
  matches: T[],
): T[] {
  if (!unverifiedLenderRankingEnabled()) return matches;
  return rankUnverifiedLendersBelowCore(matches.map((match) => stampUnverifiedLender(match)));
}
