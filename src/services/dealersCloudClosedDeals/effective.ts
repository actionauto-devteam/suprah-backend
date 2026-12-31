export const OVERRIDABLE_FIELDS = [
  'sellerName',
  'secondSellerName',
  'signerName',
  'storeCode',
  'soldAtId',
  'typeOfDeal',
  'dealTypeText',
  'salePrice',
  'vgp',
  'netPl',
  'dealStatusText',
  'dealDate',
  'dealDateText',
] as const;

export type OverridableField = (typeof OVERRIDABLE_FIELDS)[number];

export const REQUIRED_EFFECTIVE_FIELDS: OverridableField[] = [
  'sellerName',
  'signerName',
  'storeCode',
  'soldAtId',
  'dealTypeText',
  'salePrice',
  'vgp',
  'netPl',
  'dealStatusText',
  'dealDate',
];

export interface ManualOverrideFields {
  sellerName?: string | null;
  secondSellerName?: string | null;
  signerName?: string | null;
  storeCode?: 'lehi' | 'orem' | null;
  soldAtId?: string | null;
  typeOfDeal?: string | null;
  dealTypeText?: string | null;
  salePrice?: number | null;
  vgp?: number | null;
  netPl?: number | null;
  dealStatusText?: string | null;
  dealDate?: Date | string | null;
  dealDateText?: string | null;
  sellerUserId?: string | null;
  sellerCrmUserId?: string | null;
  secondSellerUserId?: string | null;
  secondSellerCrmUserId?: string | null;
  signerUserId?: string | null;
  signerCrmUserId?: string | null;
  updatedBy?: { id?: string; name?: string; role?: string } | null;
  updatedAt?: Date | null;
  reason?: string | null;
}

export interface OverrideHistoryEntry {
  field: string;
  previousValue: unknown;
  newValue: unknown;
  updatedBy: { id?: string; name?: string; role?: string };
  updatedAt: Date;
  reason: string;
  action: 'set' | 'clear';
}

function present(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

export function effectiveValue<T>(overrideValue: T | undefined, rawValue: T): T {
  return overrideValue !== undefined ? overrideValue : rawValue;
}

export function computeEffectiveDeal(deal: Record<string, any>): {
  effective: Record<string, unknown>;
  missingFields: string[];
  hasManualOverride: boolean;
  anomalies: string[];
} {
  const override = (deal.manualOverride || {}) as ManualOverrideFields;
  const effective = {
    effectiveSellerName: effectiveValue(override.sellerName, deal.sellerName ?? null),
    effectiveSecondSellerName: effectiveValue(override.secondSellerName, deal.secondSellerName ?? null),
    effectiveSignerName: effectiveValue(override.signerName, deal.signerName ?? null),
    effectiveStore: effectiveValue(override.storeCode, deal.storeCode ?? null),
    effectiveSoldAtId: effectiveValue(override.soldAtId, deal.soldAtId ?? null),
    effectiveTypeOfDeal: effectiveValue(override.dealTypeText ?? override.typeOfDeal, deal.dealTypeText ?? deal.typeOfDeal ?? null),
    effectiveSalePrice: effectiveValue(override.salePrice, deal.salePrice ?? null),
    effectiveVgp: effectiveValue(override.vgp, deal.vgp ?? null),
    effectiveNetPl: effectiveValue(override.netPl, deal.netPl ?? null),
    effectiveDealStatus: effectiveValue(override.dealStatusText, deal.dealStatusText ?? null),
    effectiveDealDate: effectiveValue(override.dealDate, deal.dealDate ?? null),
    effectiveDealDateText: effectiveValue(override.dealDateText, deal.dealDateText ?? null),
  };

  const missingFields: string[] = [];
  if (!present(effective.effectiveSellerName)) missingFields.push('sellerName');
  if (!present(effective.effectiveSignerName)) missingFields.push('signerName');
  if (!present(effective.effectiveStore)) missingFields.push('store');
  if (!present(effective.effectiveSoldAtId)) missingFields.push('soldAt');
  if (!present(effective.effectiveTypeOfDeal)) missingFields.push('typeOfDeal');
  if (!present(effective.effectiveSalePrice)) missingFields.push('salePrice');
  if (!present(effective.effectiveVgp)) missingFields.push('vgp');
  if (!present(effective.effectiveNetPl)) missingFields.push('netPL');
  if (!present(effective.effectiveDealStatus)) missingFields.push('dealStatus');
  if (!present(effective.effectiveDealDate) && !present(effective.effectiveDealDateText)) missingFields.push('dealDate');

  const anomalies: string[] = [];
  if (
    present(effective.effectiveSellerName)
    && present(effective.effectiveSecondSellerName)
    && String(effective.effectiveSellerName).trim().toLowerCase() === String(effective.effectiveSecondSellerName).trim().toLowerCase()
  ) {
    anomalies.push('duplicate_second_seller');
  }
  if (deal.sellerMatch?.source === 'unmatched' && present(effective.effectiveSellerName) && override.sellerName === undefined) {
    anomalies.push('unmatched_seller');
  }
  if (deal.signerMatch?.source === 'unmatched' && present(effective.effectiveSignerName) && override.signerName === undefined) {
    anomalies.push('unmatched_signer');
  }

  const hasManualOverride = OVERRIDABLE_FIELDS.some((field) => override[field] !== undefined)
    || Boolean(override.sellerUserId || override.sellerCrmUserId || override.secondSellerUserId || override.secondSellerCrmUserId || override.signerUserId || override.signerCrmUserId);

  return { effective, missingFields, hasManualOverride, anomalies };
}

export function applyEffectiveFields<T extends Record<string, any>>(deal: T): T & ReturnType<typeof computeEffectiveDeal>['effective'] & {
  missingFields: string[];
  hasManualOverride: boolean;
  anomalies: string[];
} {
  const computed = computeEffectiveDeal(deal);
  return {
    ...deal,
    ...computed.effective,
    missingFields: computed.missingFields,
    hasManualOverride: computed.hasManualOverride,
    anomalies: computed.anomalies,
  };
}
