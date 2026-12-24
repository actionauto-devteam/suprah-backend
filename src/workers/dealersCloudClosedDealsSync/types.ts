import type {
  ClosedDealIntegrityIssue,
  DealersCloudDealsSyncMode,
  DuplicateVehicleDealReport,
  ParsedDealersCloudEmployee,
} from '../../services/dealersCloudClosedDeals/types';

export interface DealsBrowserPage {
  goto(url: string): Promise<void>;
  currentUrl(): Promise<string>;
  fillFirst(selectors: string[], value: string): Promise<string | null>;
  clickFirst(selectors: string[], purpose: 'login' | 'read'): Promise<string | null>;
  content(): Promise<string>;
  dumpControls(): Promise<Array<{ tag: string; id: string | null; name: string | null; label: string | null; type: string | null }>>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface DealsSyncReport {
  mode: DealersCloudDealsSyncMode;
  dryRun: boolean;
  wroteDealersCloud: false;
  wroteSuprah: boolean;
  generatedAt: string;
  dateFrom: string | null;
  dateTo: string | null;
  counts: Record<string, number>;
  unmatchedSellerNames: string[];
  unmatchedSignerNames: string[];
  integrity: ClosedDealIntegrityIssue[];
  duplicateVehicles: DuplicateVehicleDealReport[];
  employees: Array<Pick<ParsedDealersCloudEmployee, 'businessId' | 'name' | 'designation' | 'roles' | 'isSalesRep' | 'isFinanceRep'>>;
  probe: Array<{ tag: string; id: string | null; name: string | null; label: string | null; type: string | null }> | null;
  warnings: string[];
  errors: string[];
  notes: string[];
}
