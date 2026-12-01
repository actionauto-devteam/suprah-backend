/**
 * Deal Desk — shared constants.
 *
 * One stage machine for every deal, whatever its source (Supra New Deal
 * channel, website widget, CRM). Every stage change is timestamped in
 * deal.stageHistory, which is what the Deal Queue metrics are built on.
 */

export const DEAL_STAGES = [
  'draft',
  'submitted',
  'picked_up',
  'processing',
  'needs_info',
  'structured',
  'ready_for_fi',
  'offered',
  'in_fi',
  'signed',
  'funded',
  'cancelled',
] as const;

export type DealStage = (typeof DEAL_STAGES)[number];

export const DEAL_SOURCES = ['supra', 'web', 'crm'] as const;
export type DealSource = (typeof DEAL_SOURCES)[number];

export const STAGE_LABELS: Record<DealStage, string> = {
  draft: 'Draft',
  submitted: 'Waiting pickup',
  picked_up: 'In review',
  processing: 'AI processing',
  needs_info: 'Needs info',
  structured: 'Structured',
  ready_for_fi: 'Ready for F&I',
  offered: 'Offered to FM',
  in_fi: 'In F&I',
  signed: 'Signed',
  funded: 'Funded',
  cancelled: 'Cancelled',
};

/** Allowed transitions. Anything not listed here is rejected. */
export const STAGE_TRANSITIONS: Record<DealStage, DealStage[]> = {
  draft: ['submitted', 'cancelled'],
  submitted: ['picked_up', 'needs_info', 'cancelled'],
  picked_up: ['processing', 'structured', 'needs_info', 'submitted', 'cancelled'],
  processing: ['structured', 'needs_info', 'picked_up'],
  needs_info: ['submitted', 'cancelled'],
  structured: ['processing', 'ready_for_fi', 'needs_info', 'picked_up', 'cancelled'],
  // ready_for_fi → in_fi: a manager assigns an FM directly (skips the rotation)
  ready_for_fi: ['offered', 'in_fi', 'structured', 'cancelled'],
  offered: ['in_fi', 'ready_for_fi', 'structured', 'cancelled'],
  in_fi: ['signed', 'ready_for_fi', 'structured', 'cancelled'],
  signed: ['funded', 'in_fi'],
  funded: [],
  cancelled: [],
};

/**
 * "Back a step" — where a deal goes when someone fixes an earlier stage.
 * Only these moves are offered; each is also in STAGE_TRANSITIONS.
 */
export const BACK_STEP: Partial<Record<DealStage, DealStage>> = {
  picked_up: 'submitted',
  structured: 'picked_up',
  ready_for_fi: 'structured',
  offered: 'structured',
  in_fi: 'structured',
  signed: 'in_fi',
};

/** Stages that count as "open" in the live queue. */
export const OPEN_STAGES: DealStage[] = [
  'submitted',
  'picked_up',
  'processing',
  'needs_info',
  'structured',
  'ready_for_fi',
  'offered',
  'in_fi',
];

export const CLOSED_STAGES: DealStage[] = ['signed', 'funded', 'cancelled'];

export const DEAL_CLOSED_AS = ['declined', 'sold'] as const;
export type DealClosedAs = (typeof DEAL_CLOSED_AS)[number];

export const DECLINE_REASONS = ['credit', 'income', 'customer', 'other'] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];

export const DECLINE_REASON_LABELS: Record<DeclineReason, string> = {
  credit: 'Credit didn’t verify',
  income: 'Income didn’t verify',
  customer: 'Customer backed out',
  other: 'Other',
};

export const SOLD_FROM_STAGES: DealStage[] = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'in_fi'];
export const DECLINE_FROM_STAGES: DealStage[] = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'in_fi'];

/** Default target minutes per stage (green until target, amber to 2×, red after). */
export const DEFAULT_SLA_MINUTES: Partial<Record<DealStage, number>> = {
  submitted: 10,
  picked_up: 30,
  processing: 5,
  needs_info: 120,
  structured: 15,
  ready_for_fi: 5,
  offered: 5,
  in_fi: 90,
};

export const DOCUMENT_KINDS = [
  'four_square',
  'credit_app',
  'drivers_license',
  'proof_income',
  'proof_residence',
  'insurance',
  'trade_title',
  'other',
] as const;
export type DealDocumentKind = (typeof DOCUMENT_KINDS)[number];

/** What the New Deal checklist requires before a salesperson can submit. */
/**
 * Uploads needed to submit (when "Require documents" is on in Settings).
 * The Four Square is filled in on screen and printed from the summary PDF,
 * so it is not a required upload. Cash deals only need the license.
 */
export const REQUIRED_DOCUMENTS: DealDocumentKind[] = ['credit_app', 'drivers_license'];
export const REQUIRED_DOCUMENTS_CASH: DealDocumentKind[] = ['drivers_license'];

export function isCashDeal(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): boolean {
  return d?.fourSquare?.purchaseType === 'cash';
}
export function requiredDocsFor(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): DealDocumentKind[] {
  return isCashDeal(d) ? REQUIRED_DOCUMENTS_CASH : REQUIRED_DOCUMENTS;
}

export const DEFAULT_ACCEPT_WINDOW_SECONDS = 300;

export const CONSENT_TEXT =
  'I authorize the dealership and its lending partners to obtain my credit report and verify the information in this application for the purpose of evaluating my request for vehicle financing.';

export const RULES_VERSION = '2026.11.1';
