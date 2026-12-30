import mongoose, { Document, Schema, Types } from 'mongoose';
import type { ManualOverrideFields, OverrideHistoryEntry } from '../services/dealersCloudClosedDeals/effective';

export interface IDealersCloudStaffMatch {
  userId?: string | null;
  crmUserId?: string | null;
  name?: string | null;
  source?: 'staff-map' | 'exact-name' | 'unmatched' | null;
}

export interface IDealersCloudClosedDeal extends Document {
  organizationId: Types.ObjectId;
  dealId: string;
  storeCode: 'lehi' | 'orem';
  soldAtId: string;
  dealDate?: Date | null;
  dealDateText?: string | null;
  vehicleId?: string | null;
  vin?: string | null;
  stockNumber?: string | null;
  modelYear?: number | null;
  make?: string | null;
  vehicleModel?: string | null;
  mileage?: number | null;
  salePrice?: number | null;
  saleTotal?: number | null;
  balanceDue?: number | null;
  typeOfDeal?: string | null;
  dealTypeText?: string | null;
  dealStatusId?: string | null;
  dealStatusText?: string | null;
  sellerName?: string | null;
  secondSellerName?: string | null;
  signerName?: string | null;
  buyerName?: string | null;
  coBuyerName?: string | null;
  sellerMatch?: IDealersCloudStaffMatch | null;
  secondSellerMatch?: IDealersCloudStaffMatch | null;
  signerMatch?: IDealersCloudStaffMatch | null;
  lienHolderName?: string | null;
  leadSourceName?: string | null;
  paymentModeText?: string | null;
  bankName?: string | null;
  lastFundedDateAddText?: string | null;
  totalCostPlusPackFee?: number | null;
  vgp?: number | null;
  netPl?: number | null;
  commissionPaid?: number | null;
  amountFinanced?: number | null;
  /** Back-end profit from deal detail: product price minus cost, plus finance reserve. */
  backendProfit?: number | null;
  profitFetchedAt?: Date | null;
  backendGross?: number | null;
  productProfit?: number | null;
  financeReserve?: number | null;
  reserve?: number | null;
  /** Aftermarket retail total from the DealersCloud deal list (`AMPrice`). */
  amPrice?: number | null;
  vscPrice?: number | null;
  vtrPrice?: number | null;
  /** Second gross figure on the deal list. Stored, not used as back-end profit. */
  vgp2?: number | null;
  syncedAt: Date;
  manualOverride?: ManualOverrideFields | null;
  overrideHistory: OverrideHistoryEntry[];
  missingFields: string[];
  hasManualOverride: boolean;
  anomalies: string[];
  effectiveSellerName?: string | null;
  effectiveSecondSellerName?: string | null;
  effectiveSignerName?: string | null;
  effectiveStore?: string | null;
  effectiveSoldAtId?: string | null;
  effectiveTypeOfDeal?: string | null;
  effectiveSalePrice?: number | null;
  effectiveVgp?: number | null;
  effectiveNetPl?: number | null;
  effectiveDealStatus?: string | null;
  effectiveDealDate?: Date | null;
  effectiveDealDateText?: string | null;
}

const StaffMatchSchema = new Schema<IDealersCloudStaffMatch>(
  {
    userId: { type: String, default: null },
    crmUserId: { type: String, default: null },
    name: { type: String, default: null },
    source: { type: String, enum: ['staff-map', 'exact-name', 'unmatched', null], default: null },
  },
  { _id: false },
);

const OverrideHistorySchema = new Schema<OverrideHistoryEntry>(
  {
    field: { type: String, required: true },
    previousValue: { type: Schema.Types.Mixed, default: null },
    newValue: { type: Schema.Types.Mixed, default: null },
    updatedBy: {
      id: { type: String },
      name: { type: String },
      role: { type: String },
    },
    updatedAt: { type: Date, required: true },
    reason: { type: String, required: true },
    action: { type: String, enum: ['set', 'clear'], required: true },
  },
  { _id: false },
);

const DealersCloudClosedDealSchema = new Schema<IDealersCloudClosedDeal>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    dealId: { type: String, required: true },
    storeCode: { type: String, enum: ['lehi', 'orem'], required: true, index: true },
    soldAtId: { type: String, required: true },
    dealDate: { type: Date, default: null, index: true },
    dealDateText: { type: String, default: null },
    vehicleId: { type: String, default: null, index: true },
    vin: { type: String, default: null, index: true },
    stockNumber: { type: String, default: null, index: true },
    modelYear: { type: Number, default: null },
    make: { type: String, default: null },
    vehicleModel: { type: String, default: null },
    mileage: { type: Number, default: null },
    salePrice: { type: Number, default: null },
    saleTotal: { type: Number, default: null },
    balanceDue: { type: Number, default: null },
    typeOfDeal: { type: String, default: null },
    dealTypeText: { type: String, default: null, index: true },
    dealStatusId: { type: String, default: null },
    dealStatusText: { type: String, default: null, index: true },
    sellerName: { type: String, default: null },
    secondSellerName: { type: String, default: null },
    signerName: { type: String, default: null },
    buyerName: { type: String, default: null },
    coBuyerName: { type: String, default: null },
    sellerMatch: { type: StaffMatchSchema, default: null },
    secondSellerMatch: { type: StaffMatchSchema, default: null },
    signerMatch: { type: StaffMatchSchema, default: null },
    lienHolderName: { type: String, default: null },
    leadSourceName: { type: String, default: null },
    paymentModeText: { type: String, default: null },
    bankName: { type: String, default: null },
    lastFundedDateAddText: { type: String, default: null },
    totalCostPlusPackFee: { type: Number, default: null },
    vgp: { type: Number, default: null },
    netPl: { type: Number, default: null },
    commissionPaid: { type: Number, default: null },
    amountFinanced: { type: Number, default: null },
    backendProfit: { type: Number, default: null },
    profitFetchedAt: { type: Date, default: null },
    backendGross: { type: Number, default: null },
    productProfit: { type: Number, default: null },
    financeReserve: { type: Number, default: null },
    reserve: { type: Number, default: null },
    amPrice: { type: Number, default: null },
    vscPrice: { type: Number, default: null },
    vtrPrice: { type: Number, default: null },
    vgp2: { type: Number, default: null },
    syncedAt: { type: Date, required: true },
    manualOverride: { type: Schema.Types.Mixed, default: null },
    overrideHistory: { type: [OverrideHistorySchema], default: [] },
    missingFields: { type: [String], default: [] },
    hasManualOverride: { type: Boolean, default: false },
    anomalies: { type: [String], default: [] },
    effectiveSellerName: { type: String, default: null },
    effectiveSecondSellerName: { type: String, default: null },
    effectiveSignerName: { type: String, default: null },
    effectiveStore: { type: String, default: null },
    effectiveSoldAtId: { type: String, default: null },
    effectiveTypeOfDeal: { type: String, default: null },
    effectiveSalePrice: { type: Number, default: null },
    effectiveVgp: { type: Number, default: null },
    effectiveNetPl: { type: Number, default: null },
    effectiveDealStatus: { type: String, default: null },
    effectiveDealDate: { type: Date, default: null },
    effectiveDealDateText: { type: String, default: null },
  },
  { timestamps: true },
);

DealersCloudClosedDealSchema.index(
  { organizationId: 1, dealId: 1 },
  { unique: true, name: 'dc_closed_deal_org_deal_unique' },
);
DealersCloudClosedDealSchema.index({ organizationId: 1, dealDate: 1, storeCode: 1 });
DealersCloudClosedDealSchema.index({ organizationId: 1, vin: 1 });
DealersCloudClosedDealSchema.index({ organizationId: 1, stockNumber: 1 });
DealersCloudClosedDealSchema.index({ organizationId: 1, hasManualOverride: 1 });
DealersCloudClosedDealSchema.index({ organizationId: 1, missingFields: 1 });

const DealersCloudClosedDeal = mongoose.model<IDealersCloudClosedDeal>(
  'DealersCloudClosedDeal',
  DealersCloudClosedDealSchema,
);

export default DealersCloudClosedDeal;
