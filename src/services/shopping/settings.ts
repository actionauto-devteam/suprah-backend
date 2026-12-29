import { ApiError } from '../../utils/ApiError';
import {
  ASSISTANT_VALUATION_SOURCES,
  AssistantValuationSource,
  ShoppingEstimateSettings,
} from '../../models/ShoppingEstimateSettings.model';

export interface ShoppingSettingsRecord {
  enabled?: boolean;
  standardTermMonths?: number | null;
  assumedAprPercent?: number | null;
  docFee?: number | null;
  otherFees?: number | null;
  taxRatePercent?: number | null;
  taxTradeCredit?: boolean | null;
  valuationMaxAgeDays?: number | null;
  mileageConfirmationMaxAgeDays?: number | null;
  mileageToleranceMiles?: number | null;
  maxImplausibleJumpMiles?: number | null;
  maxSwingPercent?: number | null;
  assistantValuationSource?: AssistantValuationSource | null;
}

export interface ShoppingSettingsView {
  enabled: boolean;
  readyToEnable: boolean;
  missingRequired: string[];
  standardTermMonths: number | null;
  assumedAprPercent: number | null;
  docFee: number | null;
  otherFees: number | null;
  taxRatePercent: number | null;
  taxTradeCredit: boolean | null;
  valuationMaxAgeDays: number | null;
  mileageConfirmationMaxAgeDays: number | null;
  mileageToleranceMiles: number | null;
  maxImplausibleJumpMiles: number | null;
  maxSwingPercent: number | null;
  assistantValuationSource: AssistantValuationSource | null;
}

const REQUIRED_FIELDS: Array<keyof ShoppingSettingsView> = [
  'standardTermMonths',
  'assumedAprPercent',
  'docFee',
  'otherFees',
  'taxRatePercent',
  'taxTradeCredit',
  'valuationMaxAgeDays',
  'mileageConfirmationMaxAgeDays',
  'mileageToleranceMiles',
  'maxImplausibleJumpMiles',
  'maxSwingPercent',
];

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function missingRequiredSettings(settings: ShoppingSettingsRecord | null | undefined): string[] {
  if (!settings) return [...REQUIRED_FIELDS];
  return REQUIRED_FIELDS.filter((field) => {
    const value = (settings as any)[field];
    return value === null || value === undefined;
  });
}

export function toSettingsView(settings: ShoppingSettingsRecord | null | undefined): ShoppingSettingsView {
  const missingRequired = missingRequiredSettings(settings);
  return {
    enabled: Boolean(settings?.enabled),
    readyToEnable: missingRequired.length === 0,
    missingRequired,
    standardTermMonths: finiteOrNull(settings?.standardTermMonths),
    assumedAprPercent: finiteOrNull(settings?.assumedAprPercent),
    docFee: finiteOrNull(settings?.docFee),
    otherFees: finiteOrNull(settings?.otherFees),
    taxRatePercent: finiteOrNull(settings?.taxRatePercent),
    taxTradeCredit: typeof settings?.taxTradeCredit === 'boolean' ? settings.taxTradeCredit : null,
    valuationMaxAgeDays: finiteOrNull(settings?.valuationMaxAgeDays),
    mileageConfirmationMaxAgeDays: finiteOrNull(settings?.mileageConfirmationMaxAgeDays),
    mileageToleranceMiles: finiteOrNull(settings?.mileageToleranceMiles),
    maxImplausibleJumpMiles: finiteOrNull(settings?.maxImplausibleJumpMiles),
    maxSwingPercent: finiteOrNull(settings?.maxSwingPercent),
    assistantValuationSource: ASSISTANT_VALUATION_SOURCES.includes(settings?.assistantValuationSource as AssistantValuationSource)
      ? (settings!.assistantValuationSource as AssistantValuationSource)
      : null,
  };
}

export async function loadSettings(organizationId: string) {
  return ShoppingEstimateSettings.findOne({ organizationId }).lean();
}

export async function getOrCreateSettings(organizationId: string) {
  const existing = await ShoppingEstimateSettings.findOne({ organizationId });
  if (existing) return existing;
  return ShoppingEstimateSettings.create({ organizationId, enabled: false });
}

function requireRange(name: string, value: number, min: number, max: number) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ApiError(400, `${name} must be between ${min} and ${max}.`);
  }
}

export function parseSettingsPatch(body: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if ('standardTermMonths' in body) {
    const value = Number(body.standardTermMonths);
    requireRange('standardTermMonths', value, 12, 96);
    patch.standardTermMonths = Math.round(value);
  }
  if ('assumedAprPercent' in body) {
    const value = Number(body.assumedAprPercent);
    requireRange('assumedAprPercent', value, 0, 40);
    patch.assumedAprPercent = value;
  }
  if ('docFee' in body) {
    const value = Number(body.docFee);
    requireRange('docFee', value, 0, 5000);
    patch.docFee = value;
  }
  if ('otherFees' in body) {
    const value = Number(body.otherFees);
    requireRange('otherFees', value, 0, 10000);
    patch.otherFees = value;
  }
  if ('taxRatePercent' in body) {
    const value = Number(body.taxRatePercent);
    requireRange('taxRatePercent', value, 0, 20);
    patch.taxRatePercent = value;
  }
  if ('taxTradeCredit' in body) {
    if (typeof body.taxTradeCredit !== 'boolean') {
      throw new ApiError(400, 'taxTradeCredit must be true or false.');
    }
    patch.taxTradeCredit = body.taxTradeCredit;
  }
  if ('valuationMaxAgeDays' in body) {
    const value = Number(body.valuationMaxAgeDays);
    requireRange('valuationMaxAgeDays', value, 1, 365);
    patch.valuationMaxAgeDays = Math.round(value);
  }
  if ('mileageConfirmationMaxAgeDays' in body) {
    const value = Number(body.mileageConfirmationMaxAgeDays);
    requireRange('mileageConfirmationMaxAgeDays', value, 1, 365);
    patch.mileageConfirmationMaxAgeDays = Math.round(value);
  }
  if ('mileageToleranceMiles' in body) {
    const value = Number(body.mileageToleranceMiles);
    requireRange('mileageToleranceMiles', value, 0, 20000);
    patch.mileageToleranceMiles = Math.round(value);
  }
  if ('maxImplausibleJumpMiles' in body) {
    const value = Number(body.maxImplausibleJumpMiles);
    requireRange('maxImplausibleJumpMiles', value, 1, 100000);
    patch.maxImplausibleJumpMiles = Math.round(value);
  }
  if ('maxSwingPercent' in body) {
    const value = Number(body.maxSwingPercent);
    requireRange('maxSwingPercent', value, 1, 90);
    patch.maxSwingPercent = value;
  }
  if ('assistantValuationSource' in body) {
    if (body.assistantValuationSource === null || body.assistantValuationSource === '') {
      patch.assistantValuationSource = null;
    } else if (ASSISTANT_VALUATION_SOURCES.includes(body.assistantValuationSource as AssistantValuationSource)) {
      patch.assistantValuationSource = body.assistantValuationSource;
    } else {
      throw new ApiError(400, "assistantValuationSource must be 'carketa' or 'manheim'.");
    }
  }
  return patch;
}

export function assertFeatureReady(settings: ShoppingSettingsRecord | null | undefined) {
  const missing = missingRequiredSettings(settings);
  if (missing.length) {
    throw new ApiError(409, `Payment-difference shopping cannot be enabled until these settings are saved: ${missing.join(', ')}.`);
  }
}
