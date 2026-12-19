/**
 * Shape of a suggested rule change an admin would approve later.
 *
 * Not wired to rate-sheet parsing. A future job can read finance-manager
 * notes and an uploaded sheet, then store this draft as
 * DealDeskLenderRuleSuggestion with status `pending`. Approving it means
 * copying `proposedPatch` onto the lender's eligibility rule. This module
 * does not apply the patch and does not read a PDF.
 */

export type LenderRuleSuggestionSource = 'fm_note' | 'rate_sheet';

export interface LenderRuleSuggestionDraft {
  status: 'pending';
  source: LenderRuleSuggestionSource;
  lenderId: string;
  noteIds: string[];
  /** Present when the suggestion came from a sheet the desk uploaded. Parsing is a later step. */
  rateSheet: { storageKey?: string; fileName?: string } | null;
  proposedPatch: Record<string, unknown>;
}

export function draftLenderRuleSuggestion(input: {
  lenderId: string;
  source: LenderRuleSuggestionSource;
  noteIds?: string[];
  rateSheet?: { storageKey?: string; fileName?: string } | null;
  proposedPatch?: Record<string, unknown>;
}): LenderRuleSuggestionDraft {
  return {
    status: 'pending',
    source: input.source,
    lenderId: input.lenderId,
    noteIds: (input.noteIds || []).map(String),
    rateSheet: input.rateSheet ?? null,
    proposedPatch: input.proposedPatch ? { ...input.proposedPatch } : {},
  };
}
