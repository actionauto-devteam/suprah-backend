export type DealersCloudStoreCode = 'lehi' | 'orem';

export type DealersCloudDealsSyncMode = 'probe-selectors' | 'dry-run' | 'apply-suprah';

export interface DealersCloudStaffMatch {
  userId: string | null;
  crmUserId: string | null;
  name: string;
  source: 'staff-map' | 'exact-name' | 'unmatched';
}

export interface DealersCloudSalesCreditShare {
  sellerName: string;
  credit: number;
  role: 'seller' | 'second-seller';
  match: DealersCloudStaffMatch | null;
}

export interface ParsedDealersCloudDeal {
  dealId: string;
  storeCode: DealersCloudStoreCode;
  soldAtId: string;
  dealDate: Date | null;
  dealDateText: string | null;
  vehicleId: string | null;
  vin: string | null;
  stockNumber: string | null;
  modelYear: number | null;
  make: string | null;
  model: string | null;
  mileage: number | null;
  salePrice: number | null;
  saleTotal: number | null;
  balanceDue: number | null;
  typeOfDeal: string | null;
  dealTypeText: string | null;
  dealStatusId: string | null;
  dealStatusText: string | null;
  sellerName: string | null;
  secondSellerName: string | null;
  signerName: string | null;
  /** Buyer name from the closed-deal feed. Used only to match a desk deal. */
  buyerName: string | null;
  coBuyerName: string | null;
  lienHolderName: string | null;
  leadSourceName: string | null;
  paymentModeText: string | null;
  bankName: string | null;
  lastFundedDateAddText: string | null;
  totalCostPlusPackFee: number | null;
  vgp: number | null;
  netPl: number | null;
  commissionPaid: number | null;
  amountFinanced: number | null;
  backendProfit: number | null;
  profitFetchedAt?: Date | null;
  backendGross: number | null;
  productProfit: number | null;
  financeReserve: number | null;
  reserve: number | null;
  amPrice: number | null;
  vscPrice: number | null;
  vtrPrice: number | null;
  vgp2: number | null;
}

export interface ParsedDealersCloudEmployee {
  businessId: string;
  name: string;
  designation: string | null;
  roles: string[];
  isSalesRep: boolean;
  isFinanceRep: boolean;
}

export interface DealersCloudDealParseResult {
  deals: ParsedDealersCloudDeal[];
  errors: string[];
  strippedPiiKeys: string[];
}

export interface ClosedRetailDealView extends ParsedDealersCloudDeal {
  sellerMatch: DealersCloudStaffMatch | null;
  secondSellerMatch: DealersCloudStaffMatch | null;
  signerMatch: DealersCloudStaffMatch | null;
  salesCredits: DealersCloudSalesCreditShare[];
}

export interface DuplicateVehicleDealReport {
  vehicleKey: string;
  dealIds: string[];
  statuses: string[];
}

export interface ClosedDealIntegrityIssue {
  dealId: string;
  code:
    | 'missing_seller'
    | 'duplicate_second_seller'
    | 'missing_signer'
    | 'unmatched_seller'
    | 'unmatched_second_seller'
    | 'unmatched_signer';
  message: string;
}

export interface DealersCloudClosedDealsSnapshot {
  dateFrom?: string;
  dateTo?: string;
  stores?: Partial<Record<DealersCloudStoreCode, { html?: string; deals?: unknown[] }>>;
  employeesHtml?: string;
  employees?: unknown[];
}

export interface StaffDirectoryPerson {
  userId: string | null;
  crmUserId: string | null;
  name: string;
  department: string | null;
  title: string | null;
}
