/**
 * Soft Deal Desk checks for cash deals.
 *
 * A cash deal with a $0 or missing trade asks the desk to confirm there is
 * really no trade. Marking that deal Signed stays allowed. When the read-only
 * DealersCloud closed-deals sync shows the same deal as Finance, the desk
 * gets a warning. Trade allowance and payoff are not on that sync today, so
 * negative equity is shown only when those amounts are actually present.
 *
 * DEAL_DESK_CASH_TRADE_CHECK turns these checks off when set to false, 0, off, or no.
 */
import { envEnabled } from '../../utils/envFlag';
import { isCashDeal } from './constants';

function enteredNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed.replace(/[$,%\s]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function cashTradeCheckEnabled(): boolean {
  return envEnabled('DEAL_DESK_CASH_TRADE_CHECK');
}

export const CASH_TRADE_CONFIRM_CODE = 'cash_trade_confirm';
export const CASH_TRADE_CONFIRM_LABEL = 'Confirm there is no trade-in';
export const CASH_TRADE_CONFIRM_MESSAGE =
  'This cash deal has a $0 or missing trade-in. Confirm there is really no trade before treating it as cash.';

export const CASH_TO_FINANCE_CODE = 'cash_closed_as_finance';
export const DC_TRADE_DATA_MISSING_CODE = 'dc_trade_data_missing';
export const DC_NEGATIVE_EQUITY_CODE = 'dc_negative_equity';

/** Trade amounts the closed-deals sync does not store. */
export const DC_CLOSED_DEAL_MISSING_TRADE_FIELDS = ['tradeAllowance', 'tradePayoff'] as const;

export const DC_TRADE_DATA_MISSING_MESSAGE =
  'DealersCloud closed-deals sync does not include trade allowance or trade payoff, so negative equity cannot be checked from that sync. Missing fields: tradeAllowance, tradePayoff.';

export interface CashDealWarning {
  code: string;
  label: string;
  message: string;
  blocksSubmit: false;
  blocksFi: false;
  readOnly: true;
}

export interface DcClosedDealSnapshot {
  dealId?: string | null;
  vin?: string | null;
  stockNumber?: string | null;
  typeOfDeal?: string | null;
  dealTypeText?: string | null;
  effectiveTypeOfDeal?: string | null;
  lienHolderName?: string | null;
  bankName?: string | null;
  paymentModeText?: string | null;
  amountFinanced?: number | null;
  tradeAllowance?: number | null;
  tradePayoff?: number | null;
}

export interface SuprahTradeAmounts {
  allowance: number;
  payoff: number;
  missing: boolean;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());

function money(value: number): string {
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return value < 0 ? `-$${formatted}` : `$${formatted}`;
}

function tradeRows(deal: any): any[] {
  const trades = Array.isArray(deal?.trades) ? deal.trades : [];
  if (trades.length) return trades;
  if (deal?.tradeIn?.present === true) return [deal.tradeIn];
  const trade = deal?.tradeIn || {};
  if (text(trade.vin) || (trade.year && text(trade.make) && text(trade.model)) || text(trade.make) || text(trade.model)) {
    return [trade];
  }
  return [];
}

/** Allowance and payoff recorded on the Suprah deal. Missing means no trade row. */
export function suprahTradeAmounts(deal: any): SuprahTradeAmounts {
  const rows = tradeRows(deal);
  if (!rows.length) return { allowance: 0, payoff: 0, missing: true };
  let allowance = 0;
  let payoff = 0;
  let sawAmount = false;
  for (const row of rows) {
    const rowAllowance = enteredNumber(row?.allowance) ?? enteredNumber(row?.acv) ?? enteredNumber(row?.value);
    const rowPayoff = enteredNumber(row?.payoff);
    if (rowAllowance != null) {
      allowance += rowAllowance;
      sawAmount = true;
    }
    if (rowPayoff != null) {
      payoff += rowPayoff;
      sawAmount = true;
    }
  }
  if (!sawAmount) return { allowance: 0, payoff: 0, missing: true };
  return { allowance, payoff, missing: false };
}

export function cashTradeNeedsConfirm(deal: any): boolean {
  if (!cashTradeCheckEnabled() || !isCashDeal(deal)) return false;
  const trade = suprahTradeAmounts(deal);
  if (trade.missing) return true;
  return trade.allowance === 0 && trade.payoff === 0;
}

export function cashTradeConfirmWarning(deal: any): CashDealWarning | null {
  if (!cashTradeNeedsConfirm(deal)) return null;
  return {
    code: CASH_TRADE_CONFIRM_CODE,
    label: CASH_TRADE_CONFIRM_LABEL,
    message: CASH_TRADE_CONFIRM_MESSAGE,
    blocksSubmit: false,
    blocksFi: false,
    readOnly: true,
  };
}

export function dcDealTypeText(dc: DcClosedDealSnapshot | null | undefined): string {
  return text(dc?.effectiveTypeOfDeal || dc?.dealTypeText || dc?.typeOfDeal);
}

export function dcLooksLikeFinance(dc: DcClosedDealSnapshot | null | undefined): boolean {
  if (!dc) return false;
  const type = dcDealTypeText(dc).toLowerCase();
  if (type.includes('finance')) return true;
  if (type === 'cash') return false;
  const lender = text(dc.lienHolderName) || text(dc.bankName);
  if (lender) return true;
  const financed = enteredNumber(dc.amountFinanced);
  return financed != null && financed > 0;
}

export function dcLenderName(dc: DcClosedDealSnapshot | null | undefined): string | null {
  const name = text(dc?.lienHolderName) || text(dc?.bankName);
  return name || null;
}

export function dcHasTradeAmounts(dc: DcClosedDealSnapshot | null | undefined): boolean {
  if (!dc) return false;
  return enteredNumber(dc.tradeAllowance) != null || enteredNumber(dc.tradePayoff) != null;
}

function signedOrLater(deal: any): boolean {
  const stage = text(deal?.stage).toLowerCase();
  return stage === 'signed' || stage === 'funded';
}

export function cashClosedAsFinanceWarning(deal: any, dc: DcClosedDealSnapshot | null | undefined): CashDealWarning | null {
  if (!cashTradeCheckEnabled() || !isCashDeal(deal) || !signedOrLater(deal)) return null;
  if (!dcLooksLikeFinance(dc)) return null;
  const type = dcDealTypeText(dc) || 'Finance';
  const lender = dcLenderName(dc);
  const lenderBit = lender ? ` with ${lender}` : '';
  return {
    code: CASH_TO_FINANCE_CODE,
    label: 'DealersCloud shows Finance',
    message: `This deal is marked Cash in Suprah, but DealersCloud shows it as ${type}${lenderBit}. The Signed stage is unchanged.`,
    blocksSubmit: false,
    blocksFi: false,
    readOnly: true,
  };
}

export function dcTradeDataMissingWarning(deal: any, dc: DcClosedDealSnapshot | null | undefined): CashDealWarning | null {
  if (!cashTradeCheckEnabled() || !isCashDeal(deal)) return null;
  if (!dc) return null;
  if (dcHasTradeAmounts(dc)) return null;
  const trade = suprahTradeAmounts(deal);
  if (!trade.missing && !(trade.allowance === 0 && trade.payoff === 0)) return null;
  return {
    code: DC_TRADE_DATA_MISSING_CODE,
    label: 'DealersCloud trade amounts missing',
    message: DC_TRADE_DATA_MISSING_MESSAGE,
    blocksSubmit: false,
    blocksFi: false,
    readOnly: true,
  };
}

export function dcNegativeEquityWarning(deal: any, dc: DcClosedDealSnapshot | null | undefined): CashDealWarning | null {
  if (!cashTradeCheckEnabled() || !dcHasTradeAmounts(dc)) return null;
  const trade = suprahTradeAmounts(deal);
  if (!trade.missing && !(trade.allowance === 0 && trade.payoff === 0)) return null;
  const allowance = enteredNumber(dc?.tradeAllowance) ?? 0;
  const payoff = enteredNumber(dc?.tradePayoff) ?? 0;
  const equity = Math.round((allowance - payoff) * 100) / 100;
  if (!(equity < 0)) return null;
  return {
    code: DC_NEGATIVE_EQUITY_CODE,
    label: 'Negative equity on DealersCloud trade',
    message: `Suprah has the trade at $0/$0, but DealersCloud has a ${money(allowance)} allowance against a ${money(payoff)} payoff (${money(equity)} equity).`,
    blocksSubmit: false,
    blocksFi: false,
    readOnly: true,
  };
}

export function cashDealWarnings(deal: any, dc?: DcClosedDealSnapshot | null): CashDealWarning[] {
  const warnings: CashDealWarning[] = [];
  const trade = cashTradeConfirmWarning(deal);
  if (trade) warnings.push(trade);
  const finance = cashClosedAsFinanceWarning(deal, dc);
  if (finance) warnings.push(finance);
  const equity = dcNegativeEquityWarning(deal, dc);
  if (equity) warnings.push(equity);
  else {
    const missing = dcTradeDataMissingWarning(deal, dc);
    if (missing) warnings.push(missing);
  }
  return warnings;
}

export function dcDealIdOf(deal: any): string | null {
  if (deal?.dcDealNumber != null && String(deal.dcDealNumber).trim()) return String(deal.dcDealNumber).trim();
  const ref = text(deal?.externalRefs?.dealersCloud?.dealId);
  return ref || null;
}
