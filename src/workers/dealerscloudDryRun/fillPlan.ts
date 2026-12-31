/**
 * Pure snapshot → DealersCloud fill plan. No browser imports.
 * Covers all 11 Phase A sections. Dry-run never plans a Save click.
 */
import { splitPersonName } from './snapshot';
import type {
  DcHandoffSection,
  DcHandoffSnapshot,
  FillActionKind,
  FillFieldPlan,
  FillPlan,
} from './types';

function money(v: number | null): string | null {
  if (v == null) return null;
  return v.toFixed(2);
}

function num(v: number | null): string | null {
  if (v == null) return null;
  return String(v);
}

function field(
  section: DcHandoffSection,
  name: string,
  selectorKey: string,
  kind: FillActionKind,
  value: string | number | boolean | null,
  opts: { modal?: string | null; optional?: boolean; notImplemented?: boolean } = {},
): FillFieldPlan {
  const empty = value == null || value === '';
  return {
    section,
    field: name,
    modal: opts.modal ?? null,
    selectorKey,
    kind,
    value: empty ? null : value,
    optional: opts.optional !== false,
    planStatus: opts.notImplemented ? 'not_implemented' : empty ? 'skipped_empty' : 'planned',
  };
}

function action(
  section: DcHandoffSection,
  name: string,
  selectorKey: string,
  kind: FillActionKind,
  modal: string | null,
): FillFieldPlan {
  return {
    section,
    field: name,
    modal,
    selectorKey,
    kind,
    value: true,
    optional: false,
    planStatus: 'planned',
  };
}

function partyFields(
  section: DcHandoffSection,
  prefix: string,
  party: { name: string; cell: string | null; email: string | null; address: DcHandoffSnapshot['buyer']['address'] },
): FillFieldPlan[] {
  const names = splitPersonName(party.name);
  const modal = '#BuyerInfo';
  return [
    field(section, `${prefix}.first`, 'buyerFirst', 'fill', names.first || null, { modal }),
    field(section, `${prefix}.middle`, 'buyerMiddle', 'fill', names.middle, { modal }),
    field(section, `${prefix}.last`, 'buyerLast', 'fill', names.last || null, { modal }),
    field(section, `${prefix}.street`, 'buyerStreet', 'fill', party.address?.street ?? null, { modal }),
    field(section, `${prefix}.zip`, 'buyerZip', 'fill', party.address?.zip ?? null, { modal }),
    field(section, `${prefix}.city`, 'buyerCity', 'fill', party.address?.city ?? null, { modal }),
    field(section, `${prefix}.state`, 'buyerState', 'fill', party.address?.state ?? null, { modal }),
    field(section, `${prefix}.email`, 'buyerEmail', 'fill', party.email, { modal }),
    field(section, `${prefix}.cell`, 'buyerCell', 'fill', party.cell, { modal }),
    field(section, `${prefix}.ssn`, 'buyerSsn', 'fill', null, { modal, notImplemented: true }),
    field(section, `${prefix}.dob`, 'buyerDob', 'fill', null, { modal, notImplemented: true }),
    field(section, `${prefix}.dl`, 'buyerDl', 'fill', null, { modal, notImplemented: true }),
  ];
}

export function buildFillPlan(snapshot: DcHandoffSnapshot): FillPlan {
  const fields: FillFieldPlan[] = [];

  fields.push(
    action('customer_search', 'openBuyer', 'openBuyer', 'open_modal', '#BuyerInfo'),
    action('customer_search', 'selectBuyer', 'selectBuyerButton', 'open_modal', '#SelectCustomer'),
    field('customer_search', 'search.phone', 'searchCustomerPhone', 'fill', snapshot.buyer.cell, { modal: '#SelectCustomer' }),
    field('customer_search', 'search.email', 'searchCustomerEmail', 'fill', snapshot.buyer.email, { modal: '#SelectCustomer' }),
    field('customer_search', 'search.name', 'searchCustomerName', 'fill', snapshot.buyer.name || null, { modal: '#SelectCustomer' }),
    action('customer_search', 'search.submit', 'searchCustomerSubmit', 'search', '#SelectCustomer'),
    action('customer_search', 'search.close', 'searchCustomerClose', 'close_modal', '#SelectCustomer'),
  );

  fields.push(
    field('buyer', 'buyer.type', 'buyerType', 'select', 'Customer', { modal: '#BuyerInfo' }),
    ...partyFields('buyer', 'buyer', snapshot.buyer),
    action('buyer', 'closeBuyer', 'buyerModalClose', 'close_modal', '#BuyerInfo'),
  );

  if (snapshot.coBuyer) {
    fields.push(
      action('co_buyer', 'reopenBuyer', 'openBuyer', 'open_modal', '#BuyerInfo'),
      field('co_buyer', 'coBuyer.enabled', 'coBuyerCheckbox', 'check', true, { modal: '#BuyerInfo', optional: false }),
      ...partyFields('co_buyer', 'coBuyer', snapshot.coBuyer),
      field('co_buyer', 'coBuyer.relationship', 'coBuyerRelationship', 'fill', snapshot.coBuyer.relationship, {
        modal: '#BuyerInfo',
      }),
      action('co_buyer', 'closeBuyer', 'buyerModalClose', 'close_modal', '#BuyerInfo'),
    );
  } else {
    fields.push(field('co_buyer', 'coBuyer', 'coBuyerCheckbox', 'check', null, { modal: '#BuyerInfo' }));
  }

  fields.push(
    field('salesperson_lead_source', 'leadSource', 'source', 'select', snapshot.leadSource),
    action('salesperson_lead_source', 'openOther', 'openOther', 'open_modal', '#OtherInfo'),
    field('salesperson_lead_source', 'salesperson', 'otherSeller1', 'select', snapshot.salesperson, { modal: '#OtherInfo' }),
    field('salesperson_lead_source', 'secondSeller', 'otherSeller2', 'select', null, { modal: '#OtherInfo' }),
    field('salesperson_lead_source', 'fiManager', 'otherFiManager', 'select', null, { modal: '#OtherInfo' }),
    action('salesperson_lead_source', 'closeOther', 'otherModalClose', 'close_modal', '#OtherInfo'),
  );

  fields.push(
    action('vehicle_by_stock', 'openChangeVehicle', 'changeVehicleButton', 'open_modal', '#ChangeVehicle'),
    field('vehicle_by_stock', 'vehicle.stock', 'searchVehicleStock', 'fill', snapshot.vehicle.stock, { modal: '#ChangeVehicle' }),
    field('vehicle_by_stock', 'vehicle.vin', 'searchVehicleVin', 'fill', snapshot.vehicle.vin, { modal: '#ChangeVehicle' }),
    field('vehicle_by_stock', 'vehicle.year', 'searchVehicleYear', 'fill', num(snapshot.vehicle.year), { modal: '#ChangeVehicle' }),
    field('vehicle_by_stock', 'vehicle.make', 'searchVehicleMake', 'select', snapshot.vehicle.make, { modal: '#ChangeVehicle' }),
    field('vehicle_by_stock', 'vehicle.model', 'searchVehicleModel', 'fill', snapshot.vehicle.model, { modal: '#ChangeVehicle' }),
    action('vehicle_by_stock', 'vehicle.search', 'searchVehicleSubmit', 'search', '#ChangeVehicle'),
    action('vehicle_by_stock', 'closeChangeVehicle', 'searchVehicleClose', 'close_modal', '#ChangeVehicle'),
    field('vehicle_by_stock', 'vehicle.mileage', 'vehicleMileage', 'fill', num(snapshot.vehicle.mileage)),
  );

  if (snapshot.trades.length === 0) {
    fields.push(field('trades', 'trades', 'openTrade', 'note', null, { modal: '#TradeinInfo' }));
  } else {
    fields.push(action('trades', 'openTrade', 'openTrade', 'open_modal', '#TradeinInfo'));
    snapshot.trades.forEach((trade, i) => {
      const n = i + 1;
      fields.push(
        field('trades', `trade${n}.vin`, 'tradeVin', 'fill', trade.vin, { modal: '#TradeinInfo' }),
        field('trades', `trade${n}.ymm`, 'tradeYmm', 'fill', trade.ymm, { modal: '#TradeinInfo' }),
        field('trades', `trade${n}.mileage`, 'tradeMileage', 'fill', num(trade.mileage), { modal: '#TradeinInfo' }),
        field('trades', `trade${n}.allowance`, 'tradeAllowance', 'fill', money(trade.allowance), { modal: '#TradeinInfo' }),
        field('trades', `trade${n}.payoff`, 'tradePayoff', 'fill', money(trade.payoff), { modal: '#TradeinInfo' }),
        field('trades', `trade${n}.lienholder`, 'tradeLienholder', 'fill', trade.lienholder, { modal: '#TradeinInfo' }),
      );
    });
    fields.push(action('trades', 'closeTrade', 'tradeModalClose', 'close_modal', '#TradeinInfo'));
  }

  fields.push(
    field('price_fees', 'sellingPrice', 'salePrice', 'fill', money(snapshot.sellingPrice), { optional: false }),
    action('price_fees', 'openFees', 'openFees', 'open_modal', '#FeeTaxInfo'),
    field('price_fees', 'docFee', 'feeDoc', 'fill', money(snapshot.fees.docFee), { modal: '#FeeTaxInfo' }),
    field('price_fees', 'otherFees', 'feeOther', 'fill', money(snapshot.fees.otherFees), { modal: '#FeeTaxInfo' }),
    action('price_fees', 'closeFees', 'feeModalClose', 'close_modal', '#FeeTaxInfo'),
  );

  fields.push(field('down_rebates', 'cashDown', 'downPayment', 'fill', money(snapshot.cashDown)));
  if (snapshot.rebates.length === 0) {
    fields.push(field('down_rebates', 'rebates', 'openDiscount', 'note', null, { modal: '#DiscountInfo' }));
  } else {
    fields.push(action('down_rebates', 'openDiscount', 'openDiscount', 'open_modal', '#DiscountInfo'));
    snapshot.rebates.forEach((rebate, i) => {
      const n = i + 1;
      fields.push(
        field('down_rebates', `rebate${n}.name`, 'discountName', 'fill', rebate.name, { modal: '#DiscountInfo' }),
        field('down_rebates', `rebate${n}.amount`, 'discountAmount', 'fill', money(rebate.amount), { modal: '#DiscountInfo' }),
      );
    });
    fields.push(action('down_rebates', 'closeDiscount', 'discountModalClose', 'close_modal', '#DiscountInfo'));
  }

  if (snapshot.cashDeal) {
    fields.push(
      field('finance', 'dealType', 'dealType', 'select', 'Cash', { optional: false }),
      field('finance', 'lender', 'lienholder', 'select', 'Cash'),
      field('finance', 'rate', 'financeRate', 'fill', null),
      field('finance', 'term', 'financeTerm', 'fill', null),
      field('finance', 'payment', 'financePayment', 'fill', null),
      field('finance', 'amountFinanced', 'financeAmount', 'fill', null),
    );
  } else {
    fields.push(
      field('finance', 'dealType', 'dealType', 'select', 'Finance', { optional: false }),
      field('finance', 'lender', 'lienholder', 'select', snapshot.lender),
      action('finance', 'openFinance', 'openFinance', 'open_modal', '#FinanceInfo'),
      field('finance', 'rate', 'financeRate', 'fill', num(snapshot.rate), { modal: '#FinanceInfo' }),
      field('finance', 'term', 'financeTerm', 'fill', num(snapshot.term), { modal: '#FinanceInfo' }),
      field('finance', 'payment', 'financePayment', 'fill', money(snapshot.payment), { modal: '#FinanceInfo' }),
      field('finance', 'amountFinanced', 'financeAmount', 'fill', money(snapshot.amountFinanced), { modal: '#FinanceInfo' }),
      action('finance', 'closeFinance', 'financeModalClose', 'close_modal', '#FinanceInfo'),
    );
  }

  if (snapshot.backendProducts.length === 0) {
    fields.push(field('backend_products', 'backendProducts', 'openAftermarket', 'note', null, { modal: '#AftermarketInfo' }));
  } else {
    fields.push(action('backend_products', 'openAftermarket', 'openAftermarket', 'open_modal', '#AftermarketInfo'));
    snapshot.backendProducts.forEach((product, i) => {
      const n = i + 1;
      fields.push(
        field('backend_products', `product${n}.name`, 'aftermarketName', 'fill', product.name, { modal: '#AftermarketInfo' }),
        field('backend_products', `product${n}.price`, 'aftermarketPrice', 'fill', money(product.price), { modal: '#AftermarketInfo' }),
        field('backend_products', `product${n}.cost`, 'aftermarketCost', 'fill', money(product.cost), { modal: '#AftermarketInfo' }),
      );
    });
    fields.push(action('backend_products', 'closeAftermarket', 'aftermarketModalClose', 'close_modal', '#AftermarketInfo'));
  }

  fields.push(
    field('save_as_prospect_or_working', 'dealStatus', 'dealStatus', 'set_status', 'Prospect', { optional: false }),
    field('save_as_prospect_or_working', 'save', 'saveSkipped', 'note', null, { notImplemented: true, optional: false }),
  );

  return {
    mode: 'dry-run',
    neverSave: true,
    cashDeal: snapshot.cashDeal,
    dealStatusIntent: 'Prospect',
    customerSearch: {
      queries: [
        { by: 'phone', present: !!snapshot.buyer.cell, value: snapshot.buyer.cell },
        { by: 'email', present: !!snapshot.buyer.email, value: snapshot.buyer.email },
        { by: 'name', present: !!snapshot.buyer.name, value: snapshot.buyer.name || null },
      ],
      purpose: 'detect_duplicates_before_fill',
    },
    fields,
    saveAction: {
      planned: false,
      reason: 'dry-run never clicks Save, Submit, Create, Update, or Delete',
    },
  };
}

export function sectionsInPlan(plan: FillPlan): DcHandoffSection[] {
  const seen: DcHandoffSection[] = [];
  for (const fieldPlan of plan.fields) {
    if (!seen.includes(fieldPlan.section)) seen.push(fieldPlan.section);
  }
  return seen;
}
