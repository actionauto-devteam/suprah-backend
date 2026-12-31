/**
 * Finance Manager confirmation when a deal is marked Signed.
 *
 * The Mark signed dialog shows a pre-checked box, "I, <FM name>, confirm this
 * deal is signed". The client sends `fmConfirmed: true` (and, when the person
 * clicking picked a different FM, `confirmedFmId`). The server records who
 * confirmed and when on the deal (`signedConfirmation`) and on the Signed
 * audit event, so the header and timeline can show it.
 *
 * Soft by design: a request without `fmConfirmed` (an older cached page, or
 * another caller) still marks the deal Signed and simply records no
 * confirmation. Only an explicit `fmConfirmed: false` is refused.
 * Nothing here writes to DealersCloud or texts the customer.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';

export const SIGNED_CONFIRM_REQUIRED_MESSAGE = 'Tick the box to confirm this deal is signed.';
export const SIGNED_CONFIRM_FM_MESSAGE = 'Pick an active finance manager to confirm this deal is signed.';

export interface SignedConfirmationRecord {
  confirmedBy: { id: Types.ObjectId | string; name: string };
  confirmedAt: Date;
  financeManager?: { id: Types.ObjectId | string; name: string } | null;
  onBehalf?: boolean;
  backendProfit?: number | null;
}

/** true / false when the client sent the flag, undefined when it did not. */
export function parseFmConfirmed(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  throw new ApiError(400, SIGNED_CONFIRM_REQUIRED_MESSAGE);
}

/** Returns true when the client confirmed. Throws only on an explicit false. */
export function assertSignedConfirmed(raw: unknown): boolean {
  const flag = parseFmConfirmed(raw);
  if (flag === false) throw new ApiError(400, SIGNED_CONFIRM_REQUIRED_MESSAGE);
  return flag === true;
}

function personId(id: unknown): Types.ObjectId | string {
  const text = String(id ?? '');
  return /^[a-f0-9]{24}$/i.test(text) ? new Types.ObjectId(text) : text;
}

export function buildSignedConfirmation(input: {
  actor: { id: string; name: string };
  financeManager?: { id?: unknown; name?: unknown } | null;
  at?: Date;
}): SignedConfirmationRecord {
  const fm = input.financeManager;
  const fmId = fm?.id != null && String(fm.id).trim() ? String(fm.id) : '';
  const record: SignedConfirmationRecord = {
    confirmedBy: { id: personId(input.actor.id), name: input.actor.name || 'User' },
    confirmedAt: input.at || new Date(),
  };
  if (fmId) {
    record.financeManager = { id: personId(fmId), name: String(fm?.name || '') };
    record.onBehalf = fmId !== String(input.actor.id);
  }
  return record;
}

/** Flat fields for the Signed audit event, so the timeline can show the confirmation. */
export function signedConfirmationMeta(record: SignedConfirmationRecord | null | undefined): Record<string, unknown> {
  if (!record) return {};
  return {
    fmConfirmed: true,
    confirmedById: String(record.confirmedBy.id),
    confirmedByName: record.confirmedBy.name,
    confirmedAt: record.confirmedAt,
    ...(record.financeManager?.id ? { confirmedFmId: String(record.financeManager.id), confirmedFmName: record.financeManager.name || '' } : {}),
    ...(record.onBehalf ? { confirmedOnBehalf: true } : {}),
  };
}

export function signedConfirmationSentence(record: SignedConfirmationRecord | null | undefined): string {
  if (!record) return '';
  const fmName = record.financeManager?.name;
  if (record.onBehalf && fmName) return ` Confirmed by ${record.confirmedBy.name} for Finance Manager ${fmName}.`;
  return ` Confirmed by ${record.confirmedBy.name}.`;
}

/** API shape for the deal detail. Null when the deal was signed without a confirmation. */
export function signedConfirmationDTO(raw: any) {
  if (!raw || (!raw.confirmedAt && !raw.confirmedBy)) return null;
  const person = (p: any) => (p && (p.id || p.name) ? { id: p.id != null ? String(p.id) : null, name: p.name || '' } : null);
  return {
    confirmedBy: person(raw.confirmedBy),
    confirmedAt: raw.confirmedAt || null,
    financeManager: person(raw.financeManager),
    onBehalf: !!raw.onBehalf,
    backendProfit: typeof raw.backendProfit === 'number' && Number.isFinite(raw.backendProfit) ? raw.backendProfit : null,
  };
}
