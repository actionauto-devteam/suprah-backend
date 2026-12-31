const PII_KEY = /^(customer|customername|customerfirstname|customerlastname|firstname|lastname|fullname|buyer|cobuyer|phone|cellphone|homephone|workphone|mobile|email|emailaddress|address|address1|address2|street|city|state|zip|zipcode|postal|ssn|dob|dateofbirth|driverlicense|license)$/i;

const PII_KEY_FRAGMENT = /(customer|phone|email|address|ssn|buyer)/i;

export const DEAL_FIELD_ALLOWLIST = [
  'DealID',
  'DealDate',
  'DealDateText',
  'VehicleID',
  'VIN',
  'StockNumber',
  'ModelYear',
  'Make',
  'Model',
  'Mileage',
  'SalePrice',
  'SaleTotal',
  'BalanceDue',
  'TypeOfDeal',
  'TypeOfDealText',
  'DealStatusID',
  'DealStatusIDText',
  'SellerName',
  'SecondSellerName',
  'SignerName',
  'LienHolderName',
  'LeadSourceName',
  'PaymentModeText',
  'BankName',
  'LastFundedDateAddText',
  'TotalCostPlusPackFee',
  'VGP',
  'NetPL',
  'CommissionPaid',
  'AmountFinanced',
  'BackendProfit',
  'BackEndProfit',
  'BackendGross',
  'BackEndGross',
  'TotalBackendGross',
  'TotalBackEndGross',
  'FIGross',
  'FinanceGross',
  'ProductProfit',
  'AftermarketProfit',
  'ProductGross',
  'FinanceReserve',
  'DealerReserve',
  'Reserve',
  'AMPrice',
  'VSCPrice',
  'VTRPrice',
  'VGP2',
] as const;

const ALLOWED = new Set(DEAL_FIELD_ALLOWLIST.map((key) => key.toLowerCase()));

/** Buyer names kept only so Deal Desk can match a closed deal to a customer. Contact fields stay stripped. */
const STORED_BUYER_NAME_KEYS = new Set(['buyername', 'cobuyername']);

export function isCustomerPiiKey(key: string): boolean {
  const trimmed = String(key || '').trim();
  if (!trimmed) return false;
  if (ALLOWED.has(trimmed.toLowerCase()) || STORED_BUYER_NAME_KEYS.has(trimmed.toLowerCase())) return false;
  return PII_KEY.test(trimmed) || PII_KEY_FRAGMENT.test(trimmed);
}

export function stripDealPii(row: Record<string, unknown>): {
  clean: Record<string, unknown>;
  strippedKeys: string[];
} {
  const clean: Record<string, unknown> = {};
  const strippedKeys: string[] = [];
  for (const [key, value] of Object.entries(row || {})) {
    if (ALLOWED.has(key.toLowerCase()) && !isCustomerPiiKey(key)) {
      clean[key] = value;
      continue;
    }
    strippedKeys.push(key);
  }
  return { clean, strippedKeys };
}

export function assertNoCustomerPii(value: unknown, path = 'root'): void {
  if (value == null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCustomerPii(item, `${path}[${index}]`));
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isCustomerPiiKey(key)) {
      throw new Error(`Customer PII key persisted at ${path}.${key}`);
    }
    assertNoCustomerPii(child, `${path}.${key}`);
  }
}

export function stripEmployeePii(row: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row || {})) {
    if (/phone|email/i.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}
