/**
 * Prepare deal documents for Deal AI.
 * Parsing stays on this server. Raw files never leave. Driver licenses are not sent.
 */
import { parseCreditDocumentOffLoop } from './docParseHost';
import { allowlistedPromptText, hasAllowlistedFields } from './fieldAllowlist';
import { residualDobRisk, residualSsnRisk, scrubSsnLikeText } from './ssnRedact';

export const SAFE_CREDIT_KINDS = ['credit_app', 'proof_income'] as const;
export const LOCAL_ONLY_KINDS = ['credit_app', 'proof_income', 'drivers_license', 'four_square', 'proof_residence', 'trade_title'] as const;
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
  drivers_license: "Driver's license",
  four_square: 'Four square',
  proof_residence: 'Proof of residence',
  trade_title: 'Trade title',
};

export function safeCreditSkipNote(skips: SafeCreditSkip[]): string {
  if (!skips.length) return '';
  const labels = [...new Set(skips.map((skip) => KIND_LABEL[skip.kind] || skip.kind))];
  const subject = labels.length === 2 ? `${labels[0]} and ${labels[1]}` : labels[0] || 'A sensitive document';
  const verb = labels.length === 1 ? 'was' : 'were';
  return `${subject} ${verb} skipped because the server could not prepare a safe extract. Enter those details by hand.`;
}

export async function prepareSafeCreditDocument(doc: {
  kind: string;
  mime: string;
  size: number;
  buffer: Buffer;
}): Promise<{ ok: true; value: SafeCreditDoc } | { ok: false; skip: SafeCreditSkip }> {
  const skip = (reason: string) => ({ ok: false as const, skip: { kind: doc.kind, reason } });
  if (doc.kind === 'drivers_license') {
    return skip('driver licenses stay on this server');
  }
  if (doc.size > 10 * 1024 * 1024 || doc.buffer.length > 10 * 1024 * 1024) {
    return skip('file too large');
  }
  if (doc.mime !== 'application/pdf' && !IMAGE_MIMES.includes(doc.mime)) {
    return skip('unsupported file type');
  }
  const parsed = await parseCreditDocumentOffLoop({ mime: doc.mime, kind: doc.kind, buffer: doc.buffer });
  if (!parsed.ok) return skip(parsed.reason);

  const creditKind = doc.kind === 'credit_app' || doc.kind === 'proof_income';
  if (creditKind) {
    if (!hasAllowlistedFields(parsed.data)) return skip('no allowlisted fields could be read');
    return {
      ok: true,
      value: {
        kind: doc.kind,
        data: parsed.data,
        text: allowlistedPromptText(doc.kind, parsed.data),
      },
    };
  }

  const text = scrubSsnLikeText(parsed.text || '');
  if (!text || residualSsnRisk(text) || residualDobRisk(text)) {
    return skip('document text could not be made safe for AI');
  }
  return {
    ok: true,
    value: {
      kind: doc.kind,
      data: parsed.data || {},
      text: `Document type: ${doc.kind.replace(/_/g, ' ')}\nRedacted text parsed on the server:\n${text}`,
    },
  };
}
