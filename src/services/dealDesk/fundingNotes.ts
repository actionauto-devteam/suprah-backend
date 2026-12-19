/**
 * Soft Deal Builder notes for missing funding documents and per-lender
 * proof-of-income score rules. These are info flags and structured data —
 * they do not change readiness and they do not block a manual builder run.
 */
import { missingHoldDocuments } from './autoAdvanceHolds';

export const MISSING_BEFORE_FUNDING_CODE = 'missing_before_funding';
export const POI_SCORE_NOTE_CODE = 'poi_score_note';
export const POI_SHEET_SOURCE = 'rate sheet';

export interface FundingFlag {
  level: 'block' | 'warn' | 'info';
  code: string;
  message: string;
}

export interface LenderPoiNote {
  lenderKey: string;
  lenderName: string;
  partnerKey?: string;
  source: string;
  sheet: 'Dec 2026';
  rule: string;
  threshold: number;
  score: number;
  amountFinanced?: number | null;
  selfEmployed?: boolean;
  waivedByScore: boolean;
  likelyRequired: boolean;
  message: string;
}

interface PoiRule {
  key: string;
  shortName: string;
  partnerKeys: string[];
  aliases: string[];
  threshold: number;
  rule: string;
  waivedWhen: (input: { score: number; amountFinanced?: number | null; selfEmployed: boolean }) => boolean;
  waivedSummary: string;
  requiredSummary: string;
}

const POI_RULES: PoiRule[] = [
  {
    key: 'alpine',
    shortName: 'Alpine',
    partnerKeys: ['alpine-fcu'],
    aliases: ['alpine'],
    threshold: 720,
    rule: 'required_below_720',
    waivedWhen: ({ score }) => score >= 720,
    waivedSummary: 'Alpine requires it below 720',
    requiredSummary: 'Alpine requires it below 720',
  },
  {
    key: 'america_first',
    shortName: 'America First',
    partnerKeys: ['america-first-cu'],
    aliases: ['america first'],
    threshold: 680,
    rule: 'required_at_or_below_680',
    waivedWhen: ({ score }) => score > 680,
    waivedSummary: 'America First requires it at 680 and below',
    requiredSummary: 'America First requires it at 680 and below',
  },
  {
    key: 'cu_of_colorado',
    shortName: 'CU of Colorado',
    partnerKeys: ['cu-of-colorado'],
    aliases: ['credit union of colorado', 'cu of colorado', 'cu colorado'],
    threshold: 660,
    rule: 'required_below_660',
    waivedWhen: ({ score }) => score >= 660,
    waivedSummary: 'CU of Colorado requires it below 660',
    requiredSummary: 'CU of Colorado requires it below 660',
  },
  {
    key: 'cyprus',
    shortName: 'Cyprus',
    partnerKeys: ['cyprus-cu'],
    aliases: ['cyprus'],
    threshold: 720,
    rule: 'waived_at_720_vantage_under_75k',
    waivedWhen: ({ score, amountFinanced }) => score >= 720 && typeof amountFinanced === 'number' && Number.isFinite(amountFinanced) && amountFinanced < 75000,
    waivedSummary: 'Cyprus waives it at 720+ (Vantage) under $75k amount financed',
    requiredSummary: 'Cyprus waives it at 720+ (Vantage) under $75k amount financed',
  },
  {
    key: 'eastern_utah',
    shortName: 'Eastern Utah',
    partnerKeys: ['eastern-utah-ccu'],
    aliases: ['eastern utah'],
    threshold: 680,
    rule: 'waived_at_680',
    waivedWhen: ({ score }) => score >= 680,
    waivedSummary: 'Eastern Utah waives it at 680+',
    requiredSummary: 'Eastern Utah waives it at 680+',
  },
  {
    key: 'haven',
    shortName: 'Haven',
    partnerKeys: ['haven-cu'],
    aliases: ['haven', 'american united'],
    threshold: 690,
    rule: 'waived_at_690_unless_underwriter_or_self_employed',
    waivedWhen: ({ score, selfEmployed }) => score >= 690 && !selfEmployed,
    waivedSummary: 'Haven waives it at 690+ unless the underwriter requires it; self-employed must verify',
    requiredSummary: 'Haven waives it at 690+ unless the underwriter requires it; self-employed must verify',
  },
  {
    key: 'hercules',
    shortName: 'Hercules',
    partnerKeys: ['hercules', 'hercules-fcu', 'hercules-cu'],
    aliases: ['hercules'],
    threshold: 680,
    rule: 'required_below_680',
    waivedWhen: ({ score }) => score >= 680,
    waivedSummary: 'Hercules requires it below 680',
    requiredSummary: 'Hercules requires it below 680',
  },
  {
    key: 'jordan',
    shortName: 'Jordan',
    partnerKeys: ['jordan-cu'],
    aliases: ['jordan'],
    threshold: 689,
    rule: 'required_at_or_below_689',
    waivedWhen: ({ score }) => score > 689,
    waivedSummary: 'Jordan requires it at 689 or less',
    requiredSummary: 'Jordan requires it at 689 or less',
  },
];

function norm(name: unknown): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Same style of name matching as the FM lender seeds: partner key, then alias. */
export function matchLenderPoiRule(lender: { name?: string; partnerKey?: string } | null | undefined): PoiRule | undefined {
  if (!lender) return undefined;
  const partnerKey = String(lender.partnerKey || '').trim().toLowerCase();
  if (partnerKey) {
    const byKey = POI_RULES.find((rule) => rule.partnerKeys.includes(partnerKey));
    if (byKey) return byKey;
  }
  const n = norm(lender.name);
  if (!n) return undefined;
  if (n.includes('america first')) return POI_RULES.find((rule) => rule.key === 'america_first');
  if (n.includes('eastern utah')) return POI_RULES.find((rule) => rule.key === 'eastern_utah');
  if (n.includes('credit union of colorado') || n.includes('cu of colorado') || n === 'cu colorado') {
    return POI_RULES.find((rule) => rule.key === 'cu_of_colorado');
  }
  if (n.includes('american united') || /\bhaven\b/.test(n)) return POI_RULES.find((rule) => rule.key === 'haven');
  if (/\balpine\b/.test(n)) return POI_RULES.find((rule) => rule.key === 'alpine');
  if (/\bcyprus\b/.test(n)) return POI_RULES.find((rule) => rule.key === 'cyprus');
  if (/\bhercules\b/.test(n)) return POI_RULES.find((rule) => rule.key === 'hercules');
  if (/\bjordan\b/.test(n) && !n.includes('west jordan')) return POI_RULES.find((rule) => rule.key === 'jordan');
  return undefined;
}

export function dealCreditScore(deal: any): number | undefined {
  const raw = deal?.creditApp?.creditScore;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const score = Number(raw);
  return Number.isFinite(score) ? score : undefined;
}

export function isSelfEmployed(deal: any): boolean {
  const bits = [
    deal?.creditApp?.employer,
    deal?.creditApp?.jobTitle,
    deal?.creditApp?.employmentStatus,
    deal?.creditApp?.incomeType,
    deal?.employmentStatus,
  ]
    .map((value) => String(value ?? '').toLowerCase())
    .join(' ');
  return /self[-\s]?employed|1099|independent contractor/.test(bits);
}

function amountFinancedOf(deal: any, analysis?: { amountFinanced?: number } | null): number | null {
  const value = analysis?.amountFinanced ?? deal?.analysis?.amountFinanced;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function missingBeforeFundingLabels(deal: any): string[] {
  return missingHoldDocuments(deal)
    .filter((row) => row.code === 'missing_documents')
    .map((row) => row.label.replace(/^Auto-advance held:\s*/i, '').replace(/ is missing$/i, ''));
}

export function missingBeforeFundingFlag(deal: any): FundingFlag | null {
  const labels = missingBeforeFundingLabels(deal);
  if (!labels.length) return null;
  return {
    level: 'info',
    code: MISSING_BEFORE_FUNDING_CODE,
    message: `Missing before funding: ${labels.join(', ')}`,
  };
}

export function buildLenderPoiNote(deal: any, analysis?: { amountFinanced?: number } | null): LenderPoiNote | null {
  const selected = deal?.selectedLender;
  if (!selected) return null;
  const score = dealCreditScore(deal);
  if (score == null) return null;
  const rule = matchLenderPoiRule(selected);
  if (!rule) return null;

  const amountFinanced = amountFinancedOf(deal, analysis);
  const selfEmployed = isSelfEmployed(deal);
  const waivedByScore = rule.waivedWhen({ score, amountFinanced, selfEmployed });
  const likelyRequired = !waivedByScore;
  const message = waivedByScore
    ? `Proof of income: ${rule.waivedSummary} (${POI_SHEET_SOURCE}); this deal's score is ${score}, so it may not be required.`
    : `Proof of income: ${rule.requiredSummary} (${POI_SHEET_SOURCE}); this deal's score is ${score}, so it is likely required.`;

  return {
    lenderKey: rule.key,
    lenderName: String(selected.name || rule.shortName),
    partnerKey: selected.partnerKey ? String(selected.partnerKey) : undefined,
    source: POI_SHEET_SOURCE,
    sheet: 'Dec 2026',
    rule: rule.rule,
    threshold: rule.threshold,
    score,
    amountFinanced,
    ...(rule.key === 'haven' ? { selfEmployed } : {}),
    waivedByScore,
    likelyRequired,
    message,
  };
}

function stripFundingFlags(flags: FundingFlag[] | undefined): FundingFlag[] {
  return (flags || []).filter((flag) => flag.code !== MISSING_BEFORE_FUNDING_CODE && flag.code !== POI_SCORE_NOTE_CODE);
}

function attachPoiToMatches(matches: any[] | undefined, deal: any, analysis?: { amountFinanced?: number } | null): any[] {
  const score = dealCreditScore(deal);
  return (matches || []).map((match) => {
    if (!match) return match;
    const { poiRequirement: _drop, ...rest } = match;
    if (score == null) return rest;
    const note = buildLenderPoiNote({ ...deal, selectedLender: match }, analysis);
    return note ? { ...rest, poiRequirement: note } : rest;
  });
}

/** Append funding notes without changing readiness. Safe to re-run. */
export function applyFundingNotes<T extends { flags?: FundingFlag[]; lenderMatches?: any[]; doesntQualify?: any[]; amountFinanced?: number }>(
  analysis: T,
  deal: any,
): T & { flags: FundingFlag[]; lenderMatches: any[]; lenderPoiNote: LenderPoiNote | null } {
  const flags = stripFundingFlags(analysis.flags);
  const missing = missingBeforeFundingFlag(deal);
  if (missing) flags.push(missing);

  const selected = deal?.selectedLender;
  const score = dealCreditScore(deal);
  const poi = selected && score != null ? buildLenderPoiNote(deal, analysis) : null;
  if (poi) flags.push({ level: 'info', code: POI_SCORE_NOTE_CODE, message: poi.message });

  return {
    ...analysis,
    flags,
    lenderMatches: attachPoiToMatches(analysis.lenderMatches, deal, analysis),
    ...(analysis.doesntQualify ? { doesntQualify: attachPoiToMatches(analysis.doesntQualify, deal, analysis) } : {}),
    lenderPoiNote: poi,
  };
}

export function selectedLenderWithPoi(selected: any, deal: any, analysis?: { amountFinanced?: number } | null) {
  if (!selected) return selected;
  const { poiRequirement: _drop, ...rest } = typeof selected.toObject === 'function' ? selected.toObject() : selected;
  const note = buildLenderPoiNote({ ...deal, selectedLender: rest }, analysis);
  return note ? { ...rest, poiRequirement: note } : rest;
}
