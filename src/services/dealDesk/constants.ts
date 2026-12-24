import { isPurchaseContract } from './flags';

/**
 * Deal Desk — shared constants.
 *
 * One stage machine for every deal, whatever its source (Supra New Deal
 * channel, website widget, CRM, DealersCloud credit app). Every stage change is timestamped in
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
  // a Finance Manager has the deal and is collecting the deposit before F&I
  'working',
  'in_fi',
  'signed',
  'funded',
  'cancelled',
  // parked until the customer responds; reachable from every other stage
  'follow_up',
] as const;

export type DealStage = (typeof DEAL_STAGES)[number];

export const DEAL_SOURCES = ['supra', 'web', 'crm', 'dealerscloud'] as const;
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
  working: 'Working / Deposit',
  in_fi: 'In F&I',
  signed: 'Signed',
  funded: 'Funded',
  cancelled: 'Cancelled',
  follow_up: 'Follow Up',
};

/** Allowed transitions. Anything not listed here is rejected. */
export const STAGE_TRANSITIONS: Record<DealStage, DealStage[]> = {
  draft: ['submitted', 'cancelled', 'follow_up'],
  submitted: ['picked_up', 'needs_info', 'cancelled', 'follow_up'],
  picked_up: ['processing', 'structured', 'needs_info', 'submitted', 'cancelled', 'follow_up'],
  processing: ['structured', 'needs_info', 'picked_up', 'follow_up'],
  needs_info: ['submitted', 'cancelled', 'follow_up'],
  structured: ['processing', 'ready_for_fi', 'needs_info', 'picked_up', 'cancelled', 'follow_up'],
  // ready_for_fi → in_fi: a manager assigns an FM directly (skips the rotation)
  // a Finance Manager taking the deal puts it in Working / Deposit
  ready_for_fi: ['offered', 'working', 'in_fi', 'structured', 'cancelled', 'follow_up'],
  offered: ['working', 'in_fi', 'ready_for_fi', 'structured', 'cancelled', 'follow_up'],
  // Working / Deposit → In F&I (Start F&I), or the FM releases it / it's pulled back
  working: ['in_fi', 'ready_for_fi', 'structured', 'cancelled', 'follow_up'],
  in_fi: ['signed', 'ready_for_fi', 'structured', 'cancelled', 'follow_up'],
  signed: ['funded', 'in_fi', 'follow_up'],
  funded: ['follow_up'],
  cancelled: ['follow_up'],
  // Exit targets are checked against the stage the deal came from.
  follow_up: [
    'draft',
    'submitted',
    'picked_up',
    'processing',
    'needs_info',
    'structured',
    'ready_for_fi',
    'offered',
    'working',
    'in_fi',
    'signed',
    'funded',
    'cancelled',
  ],
};

/**
 * "Back a step" — where a deal goes when someone fixes an earlier stage.
 * Only these moves are offered; each is also in STAGE_TRANSITIONS.
 */
export const BACK_STEP: Partial<Record<DealStage, DealStage>> = {
  picked_up: 'submitted',
  structured: 'picked_up',
  working: 'structured',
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
  'working',
  'in_fi',
];

export const CLOSED_STAGES: DealStage[] = ['signed', 'funded', 'cancelled'];

/** Still being worked: live desk stages plus Follow Up. Not dead, signed, funded, or cancelled. */
export const ACTIVE_STAGES: DealStage[] = [...OPEN_STAGES, 'follow_up'];

/**
 * Deals that still hold a stock number. Funded and cancelled have released
 * the car. Draft and signed still hold it, so this is wider than OPEN_STAGES.
 * Dead is not a stage: callers also require `dead.at` to be empty.
 */
export const STOCK_HOLDING_STAGES: DealStage[] = DEAL_STAGES.filter(
  (stage) => stage !== 'funded' && stage !== 'cancelled',
);

/** Stages the SLA / ping timers watch. Follow Up is active but never pings. */
export const SLA_WATCH_STAGES: DealStage[] = OPEN_STAGES.filter((stage) => stage !== 'offered');

/** Default target minutes per stage (green until target, amber to 2×, red after). */
export const DEFAULT_SLA_MINUTES: Partial<Record<DealStage, number>> = {
  submitted: 10,
  picked_up: 30,
  processing: 5,
  needs_info: 120,
  structured: 15,
  working: 60,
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
  'references',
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
  // Purchase contracts need the license only, same as cash, and only while
  // DEAL_DESK_PURCHASE_CONTRACT is on. With the flag off that type is not
  // recognized and the finance packet stays required.
  if (isCashDeal(d) || isPurchaseContract(d)) return REQUIRED_DOCUMENTS_CASH;
  return REQUIRED_DOCUMENTS;
}

export const DEFAULT_ACCEPT_WINDOW_SECONDS = 300;

/** How often the desk looks for deals that can move themselves forward. */
export const AUTO_ADVANCE_SWEEP_MS = 10 * 60 * 1000;

export const CONSENT_TEXT =
  'I authorize the dealership and its lending partners to obtain my credit report and verify the information in this application for the purpose of evaluating my request for vehicle financing.';

export const RULES_VERSION = '2026.11.1';
