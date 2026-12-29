/**
 * Prepare credit applications and proof of income for Deal AI.
 * Parsing stays on this server. Only allowlisted fields are returned.
 */
import { parseCreditDocumentOffLoop } from './docParseHost';
import { allowlistedPromptText, hasAllowlistedFields } from './fieldAllowlist';

export const SAFE_CREDIT_KINDS = ['credit_app', 'proof_income'] as const;
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export interface SafeCreditDoc {
  kind: string;
  text: string;
  data: Record<string, any>;
}

export interface SafeCreditSkip {
  kind: string;
  reason: string;
}

const KIND_LABEL: Record<string, string> = {
  credit_app: 'Credit application',
  proof_income: 'Proof of income',
};

export function safeCreditSkipNote(skips: SafeCreditSkip[]): string {
  if (!skips.length) return '';
  const labels = [...new Set(skips.map((skip) => KIND_LABEL[skip.kind] || skip.kind))];
  const subject = labels.length === 2 ? `${labels[0]} and ${labels[1]}` : labels[0] || 'A sensitive document';
  const verb = labels.length === 1 ? 'was' : 'were';
  return `${subject} ${verb} skipped because the server could not extract reliable allowlisted fields. Enter those details by hand.`;
}

export async function prepareSafeCreditDocument(doc: {
  kind: string;
  mime: string;
  size: number;
  buffer: Buffer;
}): Promise<{ ok: true; value: SafeCreditDoc } | { ok: false; skip: SafeCreditSkip }> {
  const skip = (reason: string) => ({ ok: false as const, skip: { kind: doc.kind, reason } });
  if (doc.size > 10 * 1024 * 1024 || doc.buffer.length > 10 * 1024 * 1024) {
    return skip('file too large');
  }
  if (doc.mime !== 'application/pdf' && !IMAGE_MIMES.includes(doc.mime)) {
    return skip('unsupported file type');
  }
  const parsed = await parseCreditDocumentOffLoop({ mime: doc.mime, kind: doc.kind, buffer: doc.buffer });
  if (!parsed.ok || !hasAllowlistedFields(parsed.data)) {
    return skip(parsed.ok ? 'no allowlisted fields could be read' : parsed.reason);
  }
  return {
    ok: true,
    value: {
      kind: doc.kind,
      data: parsed.data,
      text: allowlistedPromptText(doc.kind, parsed.data),
    },
  };
}
