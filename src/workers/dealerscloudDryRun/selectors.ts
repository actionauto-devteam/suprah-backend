/**
 * Central DealersCloud selector map for `/sales/deal/create` and the nine
 * slide-out modals. Exact DOM ids were not scraped yet, so every control
 * lists resilient fallbacks: id, name, label, and modal-scoped selectors.
 * Tune these after the first `--probe-selectors` dump.
 */

export const DC_PATHS = {
  login: '/',
  home: '/home',
  dealsIndex: '/sales/deal/index',
  dealCreate: '/sales/deal/create',
  dealEdit: (dealId: string) => `/sales/deal/edit/${dealId}`,
  logout: '/login/logout',
} as const;

export const DC_MODALS = {
  buyerInfo: '#BuyerInfo',
  selectCustomer: '#SelectCustomer',
  changeVehicle: '#ChangeVehicle',
  feeTaxInfo: '#FeeTaxInfo',
  aftermarketInfo: '#AftermarketInfo',
  tradeinInfo: '#TradeinInfo',
  financeInfo: '#FinanceInfo',
  discountInfo: '#DiscountInfo',
  otherInfo: '#OtherInfo',
} as const;

export type DcModalId = (typeof DC_MODALS)[keyof typeof DC_MODALS];

export interface SelectorSpec {
  key: string;
  modal: string | null;
  fallbacks: string[];
}

function spec(key: string, modal: string | null, fallbacks: string[]): SelectorSpec {
  return { key, modal, fallbacks };
}

function scoped(modal: string, names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    out.push(`${modal} #${name}`, `${modal} [name="${name}"]`, `${modal} [id="${name}"]`);
  }
  return out;
}

function labeled(modal: string | null, labels: string[]): string[] {
  const prefix = modal ? `${modal} ` : '';
  return labels.flatMap((label) => [
    `${prefix}label:has-text("${label}") + input`,
    `${prefix}label:has-text("${label}") + select`,
    `${prefix}label:has-text("${label}") ~ input`,
    `${prefix}input[placeholder="${label}"]`,
    `${prefix}[aria-label="${label}"]`,
  ]);
}

export const SELECTORS = {
  loginUsername: spec('loginUsername', null, [
    '#UserName',
    '#Username',
    'input[name="UserName"]',
    'input[name="Username"]',
    'input[name="username"]',
    'input[type="email"]',
    'input[type="text"]',
  ]),
  loginPassword: spec('loginPassword', null, [
    '#Password',
    'input[name="Password"]',
    'input[name="password"]',
    'input[type="password"]',
  ]),
  loginSubmit: spec('loginSubmit', null, [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Log in")',
    'button:has-text("Login")',
    'button:has-text("Sign in")',
  ]),

  dealDate: spec('dealDate', null, ['#DealDate', 'input[name="DealDate"]', ...labeled(null, ['DATE', 'Date'])]),
  lienholder: spec('lienholder', null, [
    '#Lienholder',
    'select[name="Lienholder"]',
    'input[name="Lienholder"]',
    '.select2-selection',
    ...labeled(null, ['Lienholder']),
  ]),
  source: spec('source', null, ['#Source', 'select[name="Source"]', ...labeled(null, ['SOURCE', 'Source'])]),
  soldAt: spec('soldAt', null, ['#SoldAt', 'select[name="SoldAt"]', ...labeled(null, ['SELECT SOLD AT', 'Sold At'])]),
  dealType: spec('dealType', null, ['#DealType', 'select[name="DealType"]', ...labeled(null, ['CASH', 'Deal Type'])]),
  dealStatus: spec('dealStatus', null, [
    '#DealStatus',
    'select[name="DealStatus"]',
    ...labeled(null, ['PROSPECT', 'Deal Status']),
  ]),
  salePrice: spec('salePrice', null, ['#SalePrice', 'input[name="SalePrice"]', ...labeled(null, ['SALE PRICE', 'Sale Price'])]),
  downPayment: spec('downPayment', null, [
    '#DownPayment',
    'input[name="DownPayment"]',
    ...labeled(null, ['DOWN PAYMENT', 'Down Payment']),
  ]),
  memo: spec('memo', null, ['#Memo', 'textarea[name="Memo"]', ...labeled(null, ['MEMO (ANNOUNCEMENTS)', 'Memo'])]),
  vehicleMileage: spec('vehicleMileage', null, [
    '#Mileage',
    'input[name="Mileage"]',
    ...labeled(null, ['Mileage', 'DIS']),
  ]),
  changeVehicleButton: spec('changeVehicleButton', null, [
    'button:has-text("CHANGE VEHICLE")',
    'a:has-text("CHANGE VEHICLE")',
    '#ChangeVehicleBtn',
    '[data-target="#ChangeVehicle"]',
    '[href="#ChangeVehicle"]',
  ]),
  openBuyer: spec('openBuyer', null, [
    'a:has-text("BUYER")',
    'button:has-text("BUYER")',
    '[data-target="#BuyerInfo"]',
    '[href="#BuyerInfo"]',
    '#BuyerInfoBtn',
  ]),
  openFees: spec('openFees', null, ['a:has-text("FEES")', '[data-target="#FeeTaxInfo"]', '[href="#FeeTaxInfo"]']),
  openTaxes: spec('openTaxes', null, ['a:has-text("TAXES")', '[data-target="#FeeTaxInfo"]', '[href="#FeeTaxInfo"]']),
  openTrade: spec('openTrade', null, ['a:has-text("TRADE-IN")', '[data-target="#TradeinInfo"]', '[href="#TradeinInfo"]']),
  openAftermarket: spec('openAftermarket', null, [
    'a:has-text("AFTER MARKET")',
    '[data-target="#AftermarketInfo"]',
    '[href="#AftermarketInfo"]',
  ]),
  openFinance: spec('openFinance', null, [
    'a:has-text("FINANCE")',
    '[data-target="#FinanceInfo"]',
    '[href="#FinanceInfo"]',
  ]),
  openDiscount: spec('openDiscount', null, [
    'a:has-text("DISCOUNT")',
    '[data-target="#DiscountInfo"]',
    '[href="#DiscountInfo"]',
  ]),
  openOther: spec('openOther', null, ['a:has-text("OTHERS")', '[data-target="#OtherInfo"]', '[href="#OtherInfo"]']),

  /** Main-page Save. Dry-run must never click this. Listed so guards can recognize it. */
  mainSave: spec('mainSave', null, ['button:has-text("SAVE")', 'input[value="SAVE"]', '#btnSave', 'button.save']),
  mainCancel: spec('mainCancel', null, ['button:has-text("CANCEL")', 'input[value="CANCEL"]']),

  selectBuyerButton: spec('selectBuyerButton', DC_MODALS.buyerInfo, [
    `${DC_MODALS.buyerInfo} button:has-text("SELECT BUYER")`,
    `${DC_MODALS.buyerInfo} a:has-text("SELECT BUYER")`,
    '#SelectBuyer',
  ]),
  buyerType: spec('buyerType', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Type', 'BuyerType', 'CustomerType']),
    ...labeled(DC_MODALS.buyerInfo, ['Type']),
  ]),
  buyerFirst: spec('buyerFirst', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['FirstName', 'First', 'BuyerFirstName']),
    ...labeled(DC_MODALS.buyerInfo, ['FIRST', 'First']),
  ]),
  buyerMiddle: spec('buyerMiddle', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['MiddleName', 'Middle', 'BuyerMiddleName']),
    ...labeled(DC_MODALS.buyerInfo, ['MIDDLE', 'Middle']),
  ]),
  buyerLast: spec('buyerLast', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['LastName', 'Last', 'BuyerLastName']),
    ...labeled(DC_MODALS.buyerInfo, ['LAST', 'Last']),
  ]),
  buyerStreet: spec('buyerStreet', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Street', 'Address', 'Address1']),
    ...labeled(DC_MODALS.buyerInfo, ['STREET', 'Street']),
  ]),
  buyerZip: spec('buyerZip', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Zip', 'ZipCode', 'PostalCode']),
    ...labeled(DC_MODALS.buyerInfo, ['ZIP', 'Zip']),
  ]),
  buyerCity: spec('buyerCity', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['City']),
    ...labeled(DC_MODALS.buyerInfo, ['CITY', 'City']),
  ]),
  buyerState: spec('buyerState', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['State']),
    ...labeled(DC_MODALS.buyerInfo, ['STATE', 'State']),
  ]),
  buyerCounty: spec('buyerCounty', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['County']),
    ...labeled(DC_MODALS.buyerInfo, ['COUNTY', 'County']),
  ]),
  buyerEmail: spec('buyerEmail', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Email']),
    ...labeled(DC_MODALS.buyerInfo, ['EMAIL', 'Email']),
  ]),
  buyerCell: spec('buyerCell', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Cell', 'CellPhone', 'Mobile']),
    ...labeled(DC_MODALS.buyerInfo, ['CELL', 'Cell']),
  ]),
  buyerHome: spec('buyerHome', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Home', 'HomePhone']),
    ...labeled(DC_MODALS.buyerInfo, ['HOME', 'Home']),
  ]),
  buyerWork: spec('buyerWork', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Work', 'WorkPhone']),
    ...labeled(DC_MODALS.buyerInfo, ['WORK', 'Work']),
  ]),
  coBuyerRelationship: spec('coBuyerRelationship', DC_MODALS.buyerInfo, [
    ...scoped(DC_MODALS.buyerInfo, ['Relationship', 'CoBuyerRelationship']),
    ...labeled(DC_MODALS.buyerInfo, ['Relationship']),
  ]),
  coBuyerCheckbox: spec('coBuyerCheckbox', DC_MODALS.buyerInfo, [
    `${DC_MODALS.buyerInfo} input[type="checkbox"][name*="CoBuyer" i]`,
    `${DC_MODALS.buyerInfo} input[type="checkbox"][id*="CoBuyer" i]`,
    ...labeled(DC_MODALS.buyerInfo, ['CO-BUYER', 'Co-Buyer']),
  ]),
  buyerModalSave: spec('buyerModalSave', DC_MODALS.buyerInfo, [
    `${DC_MODALS.buyerInfo} button:has-text("SAVE")`,
    `${DC_MODALS.buyerInfo} input[value="SAVE"]`,
  ]),
  buyerModalClose: spec('buyerModalClose', DC_MODALS.buyerInfo, [
    `${DC_MODALS.buyerInfo} button.close`,
    `${DC_MODALS.buyerInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.buyerInfo} .close`,
    `${DC_MODALS.buyerInfo} button:has-text("×")`,
  ]),

  searchCustomerName: spec('searchCustomerName', DC_MODALS.selectCustomer, [
    ...scoped(DC_MODALS.selectCustomer, ['CustomerName', 'Name', 'SearchName']),
    ...labeled(DC_MODALS.selectCustomer, ['CUSTOMER NAME', 'Customer Name']),
  ]),
  searchCustomerPhone: spec('searchCustomerPhone', DC_MODALS.selectCustomer, [
    ...scoped(DC_MODALS.selectCustomer, ['Phone', 'CustomerPhone']),
    ...labeled(DC_MODALS.selectCustomer, ['PHONE', 'Phone']),
  ]),
  searchCustomerEmail: spec('searchCustomerEmail', DC_MODALS.selectCustomer, [
    ...scoped(DC_MODALS.selectCustomer, ['Email', 'CustomerEmail']),
    ...labeled(DC_MODALS.selectCustomer, ['EMAIL', 'Email']),
  ]),
  searchCustomerSubmit: spec('searchCustomerSubmit', DC_MODALS.selectCustomer, [
    `${DC_MODALS.selectCustomer} button:has-text("SUBMIT")`,
    `${DC_MODALS.selectCustomer} input[value="SUBMIT"]`,
    `${DC_MODALS.selectCustomer} button[type="submit"]`,
  ]),
  searchCustomerResults: spec('searchCustomerResults', DC_MODALS.selectCustomer, [
    `${DC_MODALS.selectCustomer} table tbody tr`,
    `${DC_MODALS.selectCustomer} .search-result`,
  ]),
  searchCustomerClose: spec('searchCustomerClose', DC_MODALS.selectCustomer, [
    `${DC_MODALS.selectCustomer} button.close`,
    `${DC_MODALS.selectCustomer} [data-dismiss="modal"]`,
    `${DC_MODALS.selectCustomer} .close`,
  ]),

  searchVehicleStock: spec('searchVehicleStock', DC_MODALS.changeVehicle, [
    ...scoped(DC_MODALS.changeVehicle, ['Stock', 'StockNumber']),
    ...labeled(DC_MODALS.changeVehicle, ['STOCK', 'Stock']),
  ]),
  searchVehicleVin: spec('searchVehicleVin', DC_MODALS.changeVehicle, [
    ...scoped(DC_MODALS.changeVehicle, ['VIN', 'Vin']),
    ...labeled(DC_MODALS.changeVehicle, ['VIN']),
  ]),
  searchVehicleYear: spec('searchVehicleYear', DC_MODALS.changeVehicle, [
    ...scoped(DC_MODALS.changeVehicle, ['Year']),
    ...labeled(DC_MODALS.changeVehicle, ['YEAR', 'Year']),
  ]),
  searchVehicleMake: spec('searchVehicleMake', DC_MODALS.changeVehicle, [
    ...scoped(DC_MODALS.changeVehicle, ['Make']),
    ...labeled(DC_MODALS.changeVehicle, ['MAKE', 'Make']),
  ]),
  searchVehicleModel: spec('searchVehicleModel', DC_MODALS.changeVehicle, [
    ...scoped(DC_MODALS.changeVehicle, ['Model']),
    ...labeled(DC_MODALS.changeVehicle, ['MODEL', 'Model']),
  ]),
  searchVehicleSubmit: spec('searchVehicleSubmit', DC_MODALS.changeVehicle, [
    `${DC_MODALS.changeVehicle} button:has-text("SUBMIT")`,
    `${DC_MODALS.changeVehicle} input[value="SUBMIT"]`,
    `${DC_MODALS.changeVehicle} button[type="submit"]`,
  ]),
  searchVehicleResults: spec('searchVehicleResults', DC_MODALS.changeVehicle, [
    `${DC_MODALS.changeVehicle} table tbody tr`,
    `${DC_MODALS.changeVehicle} .search-result`,
  ]),
  searchVehicleClose: spec('searchVehicleClose', DC_MODALS.changeVehicle, [
    `${DC_MODALS.changeVehicle} button.close`,
    `${DC_MODALS.changeVehicle} [data-dismiss="modal"]`,
    `${DC_MODALS.changeVehicle} .close`,
  ]),

  feeDoc: spec('feeDoc', DC_MODALS.feeTaxInfo, [
    ...scoped(DC_MODALS.feeTaxInfo, ['DocFee', 'DocumentFee', 'DealerFee']),
    ...labeled(DC_MODALS.feeTaxInfo, ['Doc Fee', 'Document Fee']),
  ]),
  feeOther: spec('feeOther', DC_MODALS.feeTaxInfo, [
    ...scoped(DC_MODALS.feeTaxInfo, ['OtherFees', 'OtherFee']),
    ...labeled(DC_MODALS.feeTaxInfo, ['Other Fees', 'Other Fee']),
  ]),
  feeModalClose: spec('feeModalClose', DC_MODALS.feeTaxInfo, [
    `${DC_MODALS.feeTaxInfo} button.close`,
    `${DC_MODALS.feeTaxInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.feeTaxInfo} .close`,
  ]),

  tradeVin: spec('tradeVin', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['VIN', 'Vin', 'TradeVin']),
    ...labeled(DC_MODALS.tradeinInfo, ['VIN']),
  ]),
  tradeYmm: spec('tradeYmm', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['YMM', 'Vehicle', 'TradeVehicle']),
    ...labeled(DC_MODALS.tradeinInfo, ['YMM', 'Vehicle']),
  ]),
  tradeMileage: spec('tradeMileage', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['Mileage', 'TradeMileage']),
    ...labeled(DC_MODALS.tradeinInfo, ['Mileage']),
  ]),
  tradeAllowance: spec('tradeAllowance', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['Allowance', 'TradeAllowance', 'ACV']),
    ...labeled(DC_MODALS.tradeinInfo, ['Allowance']),
  ]),
  tradePayoff: spec('tradePayoff', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['Payoff', 'TradePayoff']),
    ...labeled(DC_MODALS.tradeinInfo, ['Payoff']),
  ]),
  tradeLienholder: spec('tradeLienholder', DC_MODALS.tradeinInfo, [
    ...scoped(DC_MODALS.tradeinInfo, ['Lienholder', 'TradeLienholder']),
    ...labeled(DC_MODALS.tradeinInfo, ['Lienholder']),
  ]),
  tradeModalClose: spec('tradeModalClose', DC_MODALS.tradeinInfo, [
    `${DC_MODALS.tradeinInfo} button.close`,
    `${DC_MODALS.tradeinInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.tradeinInfo} .close`,
  ]),

  discountName: spec('discountName', DC_MODALS.discountInfo, [
    ...scoped(DC_MODALS.discountInfo, ['Name', 'DiscountName', 'RebateName']),
    ...labeled(DC_MODALS.discountInfo, ['Name', 'Rebate']),
  ]),
  discountAmount: spec('discountAmount', DC_MODALS.discountInfo, [
    ...scoped(DC_MODALS.discountInfo, ['Amount', 'DiscountAmount', 'RebateAmount']),
    ...labeled(DC_MODALS.discountInfo, ['Amount']),
  ]),
  discountModalClose: spec('discountModalClose', DC_MODALS.discountInfo, [
    `${DC_MODALS.discountInfo} button.close`,
    `${DC_MODALS.discountInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.discountInfo} .close`,
  ]),

  financeRate: spec('financeRate', DC_MODALS.financeInfo, [
    ...scoped(DC_MODALS.financeInfo, ['Rate', 'APR', 'InterestRate']),
    ...labeled(DC_MODALS.financeInfo, ['Rate', 'APR']),
    '#Rate',
    'input[name="Rate"]',
  ]),
  financeTerm: spec('financeTerm', DC_MODALS.financeInfo, [
    ...scoped(DC_MODALS.financeInfo, ['Term', 'Months']),
    ...labeled(DC_MODALS.financeInfo, ['Term']),
    '#Term',
    'input[name="Term"]',
  ]),
  financePayment: spec('financePayment', DC_MODALS.financeInfo, [
    ...scoped(DC_MODALS.financeInfo, ['Payment', 'MonthlyPayment']),
    ...labeled(DC_MODALS.financeInfo, ['Payment']),
    '#Payment',
    'input[name="Payment"]',
  ]),
  financeAmount: spec('financeAmount', DC_MODALS.financeInfo, [
    ...scoped(DC_MODALS.financeInfo, ['AmountFinanced', 'Amount']),
    ...labeled(DC_MODALS.financeInfo, ['Amount Financed']),
  ]),
  financeModalClose: spec('financeModalClose', DC_MODALS.financeInfo, [
    `${DC_MODALS.financeInfo} button.close`,
    `${DC_MODALS.financeInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.financeInfo} .close`,
  ]),

  aftermarketName: spec('aftermarketName', DC_MODALS.aftermarketInfo, [
    ...scoped(DC_MODALS.aftermarketInfo, ['Name', 'ProductName', 'Product']),
    ...labeled(DC_MODALS.aftermarketInfo, ['Product', 'Name']),
  ]),
  aftermarketPrice: spec('aftermarketPrice', DC_MODALS.aftermarketInfo, [
    ...scoped(DC_MODALS.aftermarketInfo, ['Price', 'Retail', 'Amount']),
    ...labeled(DC_MODALS.aftermarketInfo, ['Price']),
  ]),
  aftermarketCost: spec('aftermarketCost', DC_MODALS.aftermarketInfo, [
    ...scoped(DC_MODALS.aftermarketInfo, ['Cost', 'DealerCost']),
    ...labeled(DC_MODALS.aftermarketInfo, ['Cost']),
  ]),
  aftermarketModalClose: spec('aftermarketModalClose', DC_MODALS.aftermarketInfo, [
    `${DC_MODALS.aftermarketInfo} button.close`,
    `${DC_MODALS.aftermarketInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.aftermarketInfo} .close`,
  ]),

  otherSeller1: spec('otherSeller1', DC_MODALS.otherInfo, [
    ...scoped(DC_MODALS.otherInfo, ['Seller1', 'FirstSeller', 'Salesperson']),
    ...labeled(DC_MODALS.otherInfo, ['1st Seller', 'First Seller', 'Salesperson']),
  ]),
  otherSeller2: spec('otherSeller2', DC_MODALS.otherInfo, [
    ...scoped(DC_MODALS.otherInfo, ['Seller2', 'SecondSeller']),
    ...labeled(DC_MODALS.otherInfo, ['2nd Seller', 'Second Seller']),
  ]),
  otherFiManager: spec('otherFiManager', DC_MODALS.otherInfo, [
    ...scoped(DC_MODALS.otherInfo, ['FIManager', 'FiManager', 'FinanceManager']),
    ...labeled(DC_MODALS.otherInfo, ['F&I Manager', 'FI Manager']),
  ]),
  otherModalClose: spec('otherModalClose', DC_MODALS.otherInfo, [
    `${DC_MODALS.otherInfo} button.close`,
    `${DC_MODALS.otherInfo} [data-dismiss="modal"]`,
    `${DC_MODALS.otherInfo} .close`,
  ]),
} as const;

export type SelectorKey = keyof typeof SELECTORS;

export function selectorSpec(key: string): SelectorSpec | null {
  if (key in SELECTORS) return SELECTORS[key as SelectorKey];
  return null;
}

export const SAVE_SELECTOR_KEYS: SelectorKey[] = ['mainSave', 'buyerModalSave'];

export const SEARCH_SUBMIT_SELECTOR_KEYS: SelectorKey[] = ['searchCustomerSubmit', 'searchVehicleSubmit'];

export const ALL_MODAL_IDS: string[] = Object.values(DC_MODALS);
