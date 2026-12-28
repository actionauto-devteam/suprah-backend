/**
 * Phase B DealersCloud dry-run types.
 * Snapshot shape mirrors Phase A `DcHandoffSnapshot`. No browser imports.
 */

export const DC_HANDOFF_SECTIONS = [
  'customer_search',
  'buyer',
  'co_buyer',
  'salesperson_lead_source',
  'vehicle_by_stock',
  'trades',
  'price_fees',
  'down_rebates',
  'finance',
  'backend_products',
  'save_as_prospect_or_working',
] as const;

export type DcHandoffSection = (typeof DC_HANDOFF_SECTIONS)[number];

export type FieldRunStatus =
  | 'filled'
  | 'matched'
  | 'missing_selector'
  | 'skipped_empty'
  | 'not_implemented'
  | 'planned'
  | 'blocked_save';

export interface DcAddress {
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface DcParty {
  name: string;
  cell: string | null;
  email: string | null;
  address: DcAddress | null;
}

export interface DcCoBuyer extends DcParty {
  relationship: string | null;
}

export interface DcTrade {
  vin: string | null;
  ymm: string | null;
  mileage: number | null;
  allowance: number | null;
  payoff: number | null;
  lienholder: string | null;
}

export interface DcProduct {
  name: string;
  price: number | null;
  cost: number | null;
}

export interface DcRebate {
  name: string | null;
  amount: number;
}

export interface DcHandoffSnapshot {
  buyer: DcParty;
  coBuyer: DcCoBuyer | null;
  salesperson: string | null;
  leadSource: string | null;
  vehicle: {
    stock: string | null;
    vin: string | null;
    year: number | null;
    make: string | null;
    model: string | null;
    mileage: number | null;
  };
  trades: DcTrade[];
  sellingPrice: number | null;
  fees: { docFee: number | null; otherFees: number | null };
  cashDown: number | null;
  rebates: DcRebate[];
  lender: string | null;
  rate: number | null;
  term: number | null;
  payment: number | null;
  amountFinanced: number | null;
  cashDeal: boolean;
  backendProducts: DcProduct[];
}

export type FillActionKind =
  | 'open_modal'
  | 'close_modal'
  | 'fill'
  | 'select'
  | 'check'
  | 'search'
  | 'set_status'
  | 'note';

export interface FillFieldPlan {
  section: DcHandoffSection;
  field: string;
  modal: string | null;
  selectorKey: string;
  kind: FillActionKind;
  /** Present only in the in-memory plan. Reports redact this. */
  value: string | number | boolean | null;
  optional: boolean;
  planStatus: 'planned' | 'skipped_empty' | 'not_implemented';
}

export interface CustomerSearchQuery {
  by: 'phone' | 'email' | 'name';
  present: boolean;
  value: string | null;
}

export interface FillPlan {
  mode: 'dry-run';
  neverSave: true;
  cashDeal: boolean;
  dealStatusIntent: 'Prospect' | 'Working';
  customerSearch: {
    queries: CustomerSearchQuery[];
    purpose: 'detect_duplicates_before_fill';
  };
  fields: FillFieldPlan[];
  saveAction: {
    planned: false;
    reason: 'dry-run never clicks Save, Submit, Create, Update, or Delete';
  };
}

export interface FieldResult {
  section: DcHandoffSection;
  field: string;
  status: FieldRunStatus;
  selectorKey: string;
  modal: string | null;
}

export interface ControlMetadata {
  tag: string;
  id: string | null;
  name: string | null;
  label: string | null;
  type: string | null;
  modal: string | null;
}

export interface DryRunReport {
  mode: 'dry-run' | 'probe-selectors' | 'plan-only' | 'list-requested';
  saved: false;
  patchedHandoff: false;
  liveSaveEnabled: false;
  generatedAt: string;
  dealNumber: number | null;
  dealId: string | null;
  cashDeal: boolean | null;
  fieldCounts: Record<FieldRunStatus, number>;
  fields: FieldResult[];
  customerSearch: {
    queriesAttempted: number;
    matchCounts: Array<{ by: string; matches: number | null }>;
  } | null;
  screenshots: string[];
  probe: ControlMetadata[] | null;
  notes: string[];
}

export interface RequestedHandoffRow {
  dealId: string;
  dealNumber: number | null;
  stock: string | null;
  requestedAt: string | null;
  status: string | null;
}

/**
 * Future live-save approval gate. Defined so a later PR can require a
 * per-deal human approval. This worker rejects every live attempt today.
 */
export interface FutureLiveSaveApproval {
  dealId: string;
  dealNumber: number;
  approvedBy: string;
  approvedAt: string;
  dcSaveConfirmed: true;
  dryRunReportPath: string;
}

export interface DcBrowserPage {
  goto(url: string): Promise<void>;
  currentUrl(): Promise<string>;
  fillFirst(selectors: string[], value: string): Promise<string | null>;
  clickFirst(selectors: string[], purpose: ClickPurpose): Promise<string | null>;
  selectFirst(selectors: string[], value: string): Promise<string | null>;
  checkFirst(selectors: string[], checked: boolean): Promise<string | null>;
  isVisible(selector: string): Promise<boolean>;
  count(selector: string): Promise<number>;
  press(key: string): Promise<void>;
  screenshot(path: string): Promise<void>;
  dumpControls(scopeSelector?: string | null): Promise<ControlMetadata[]>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

export type ClickPurpose =
  | 'login'
  | 'open_modal'
  | 'close_modal'
  | 'search_customer'
  | 'search_vehicle'
  | 'select_search_result';
