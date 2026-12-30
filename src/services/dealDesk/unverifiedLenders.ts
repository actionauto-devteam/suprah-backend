/**
 * Rank lenders that have not matched recent funded deals below lenders that have.
 *
 * DEAL_BUILDER_UNVERIFIED_LENDERS defaults to "Ridgeline,Alpine,OE Federal",
 * the lenders the Dec 24 ranking already demoted. A comma list names the
 * seeded lenders. false, 0, off, or no turns the demotion off.
 *
 * The lenders stay on the matrix and can still be chosen. They are labeled
 * "Unverified: hasn't matched recent funded deals" and are not the default
 * top pick while another qualifying lender remains.
 *
 * A lender is also demoted when DealersCloud funded or contracted outcomes,
 * compared with Deal Builder predictions, show a hit rate below the floor
 * after enough samples. Ridgeline, Alpine, and OE Federal stay seeded even
 * before that data loads. OE Federal's Utah-residency rule is separate and unchanged.
 */
import { envEnabled } from '../../utils/envFlag';

export const RATES_UNVERIFIED_LABEL = "Unverified: hasn't matched recent funded deals";

export const CORE_UTAH_CU_KEYS = ['uccu', 'mountain-america-cu', 'america-first-cu', 'cyprus-cu'] as const;

export const HIT_RATE_MIN_SAMPLES = 5;
export const HIT_RATE_FLOOR = 0.25;

export interface UnverifiedLenderConfig {
  partnerKey: string;
  names: string[];
}

/** Known aliases. The env list picks which of these are seeded. */
export const KNOWN_UNVERIFIED_LENDERS: UnverifiedLenderConfig[] = [
  { partnerKey: 'ridgeline-fcu', names: ['ridgeline'] },
  { partnerKey: 'alpine-fcu', names: ['alpine'] },
  { partnerKey: 'oe-fcu', names: ['oe federal', 'oe fcu', 'operating engineers'] },
];

/** Default seed. Same lenders the Dec 24 unverified-lender ranking demoted. */
export const DEFAULT_UNVERIFIED_LENDERS = 'Ridgeline,Alpine,OE Federal';

/** Lenders demoted when the flag is unset. */
export const unverifiedLenders: UnverifiedLenderConfig[] = KNOWN_UNVERIFIED_LENDERS;

const OFF = new Set(['0', 'false', 'off', 'no']);

function norm(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function unverifiedLenderRankingEnabled(): boolean {
  const raw = process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
  if (raw == null || String(raw).trim() === '') return true;
  return !OFF.has(String(raw).trim().toLowerCase());
}

/** Seeded lender names. Unset or blank means Ridgeline, Alpine, and OE Federal. */
export function unverifiedLenderSeedNames(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!unverifiedLenderRankingEnabled()) return [];
  const raw = env.DEAL_BUILDER_UNVERIFIED_LENDERS;
  if (raw == null || String(raw).trim() === '' || ['1', 'true', 'on', 'yes'].includes(String(raw).trim().toLowerCase())) {
    return DEFAULT_UNVERIFIED_LENDERS.split(',').map((part) => norm(part));
  }
  return String(raw)
    .split(',')
    .map((part) => norm(part))
    .filter(Boolean);
}

export function seededUnverifiedLenders(): UnverifiedLenderConfig[] {
  const seeds = unverifiedLenderSeedNames();
  if (!seeds.length) return [];
  return KNOWN_UNVERIFIED_LENDERS.filter((row) => seeds.some((seed) => row.names.some((alias) => alias === seed || alias.includes(seed) || seed.includes(alias))));
}

let dataDemotedKeys = new Set<string>();

export function setDataDemotedLenders(keys: Iterable<string>): void {
  dataDemotedKeys = new Set([...keys].map((key) => norm(key)).filter(Boolean));
}

export function dataDemotedLenderKeys(): string[] {
  return [...dataDemotedKeys];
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

function matchesSeed(match: { partnerKey?: string | null; name?: string | null }, seeds: string[]): boolean {
  const key = String(match.partnerKey || '').trim().toLowerCase();
  const name = norm(match.name);
  return seeds.some((seed) => {
    if (key && (key === seed || key.includes(seed.replace(/\s+/g, '-')))) return true;
    if (name && (name === seed || name.includes(seed))) return true;
    const known = KNOWN_UNVERIFIED_LENDERS.find((row) => row.partnerKey === key || row.names.some((alias) => name.includes(alias)));
    return !!known && known.names.some((alias) => alias === seed || alias.includes(seed) || seed.includes(alias));
  });
}

export function isUnverifiedLender(match: { partnerKey?: string | null; name?: string | null } | null | undefined): boolean {
  if (!match || !unverifiedLenderRankingEnabled()) return false;
  if (matchesSeed(match, unverifiedLenderSeedNames())) return true;
  const key = norm(match.partnerKey);
  const name = norm(match.name);
  if (key && dataDemotedKeys.has(key)) return true;
  if (name && [...dataDemotedKeys].some((demoted) => name === demoted || name.includes(demoted) || demoted.includes(name))) return true;
  return false;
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
    rateSheetLabel: RATES_UNVERIFIED_LABEL,
    reasons: reasons.includes(RATES_UNVERIFIED_LABEL) ? reasons : [...reasons, RATES_UNVERIFIED_LABEL],
    notes: notes.includes(RATES_UNVERIFIED_LABEL) ? notes : [...notes, RATES_UNVERIFIED_LABEL],
  };
}

/**
 * Keep the existing order, then move qualifying unverified lenders to sit
 * after the last qualifying core Utah credit union. Same placement as the
 * Dec 24 ranking, so Alpine and OE Federal stay demoted the way they were.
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

/** Used by envEnabled callers that still import the old helper name. */
export function unverifiedFlagUsesEnvEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_UNVERIFIED_LENDERS');
}
