/**
 * When America First cuts a deal back for DTI, suggest Cyprus Credit Union.
 *
 * Evidence: deal #408 — AFCU cut the deal back for DTI, and it went to
 * Cyprus at 5.49% / 78 months with a $3,541 service contract.
 *
 * DEAL_BUILDER_AFCU_DTI_FALLBACK turns this suggestion off when set to false, 0, off, or no.
 */
import { envEnabled } from '../../utils/envFlag';
import { CREDIT_UNION_DTI_DEFAULT } from './rankingV2';

export const AFCU_DTI_FALLBACK_CODE = 'afcu_dti_cyprus_fallback';
export const AFCU_DTI_FALLBACK_MESSAGE =
  'America First cut this deal back for DTI. Try Cyprus Credit Union as the fallback.';

export function afcuDtiFallbackEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_AFCU_DTI_FALLBACK');
}

function norm(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isAmericaFirst(match: { partnerKey?: string | null; name?: string | null } | null | undefined): boolean {
  const key = String(match?.partnerKey || '').trim().toLowerCase();
  if (key === 'america-first-cu') return true;
  const name = norm(match?.name);
  return name.includes('america first') || name === 'afcu';
}

export function isCyprus(match: { partnerKey?: string | null; name?: string | null } | null | undefined): boolean {
  const key = String(match?.partnerKey || '').trim().toLowerCase();
  if (key === 'cyprus-cu') return true;
  return norm(match?.name).includes('cyprus');
}

function dtiReason(match: { reasons?: string[]; eligibility?: { reasons?: string[] } | null } | null | undefined): boolean {
  const lines = [...(match?.reasons || []), ...(match?.eligibility?.reasons || [])];
  return lines.some((line) => /\bDTI\b/i.test(line));
}

export function afcuCutBackForDti(
  match: { fit?: string; dti?: number | null; maxDti?: number | null; reasons?: string[]; eligibility?: { reasons?: string[] } | null } | null | undefined,
  dealDti?: number | null,
): boolean {
  if (!match) return false;
  if (dtiReason(match) && (match.fit === 'fail' || match.fit === 'stretch')) return true;
  const cap = match.maxDti != null && match.maxDti > 0 ? match.maxDti : CREDIT_UNION_DTI_DEFAULT;
  const dti = match.dti ?? dealDti;
  return dti != null && Number.isFinite(dti) && dti > cap;
}

export interface AfcuFallbackResult<T> {
  matches: T[];
  warning: { code: string; message: string } | null;
}

export function applyAfcuDtiFallback<
  T extends {
    fit?: string;
    partnerKey?: string | null;
    name?: string | null;
    dti?: number | null;
    maxDti?: number | null;
    reasons?: string[];
    notes?: string[];
    eligibility?: { reasons?: string[] } | null;
    fallbackFor?: string;
  },
>(input: { matches: T[]; doesntQualify?: T[]; dealDti?: number | null }): AfcuFallbackResult<T> {
  if (!afcuDtiFallbackEnabled()) return { matches: input.matches, warning: null };
  const pool = [...input.matches, ...(input.doesntQualify || [])];
  const afcu = pool.find((match) => isAmericaFirst(match));
  if (!afcuCutBackForDti(afcu, input.dealDti)) return { matches: input.matches, warning: null };
  const cyprus = input.matches.find((match) => isCyprus(match) && match.fit !== 'fail');
  if (!cyprus) return { matches: input.matches, warning: null };
  const matches = input.matches.map((match) => {
    if (!isCyprus(match) || match.fit === 'fail') return match;
    const notes = match.notes || [];
    const reasons = match.reasons || [];
    return {
      ...match,
      fallbackFor: 'america-first-cu',
      notes: notes.includes(AFCU_DTI_FALLBACK_MESSAGE) ? notes : [AFCU_DTI_FALLBACK_MESSAGE, ...notes],
      reasons: reasons.includes(AFCU_DTI_FALLBACK_MESSAGE) ? reasons : [...reasons, AFCU_DTI_FALLBACK_MESSAGE],
    };
  });
  return {
    matches,
    warning: { code: AFCU_DTI_FALLBACK_CODE, message: AFCU_DTI_FALLBACK_MESSAGE },
  };
}
