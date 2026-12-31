/**
 * Payment-difference shopping math.
 *
 * Reuses Deal Desk structure and amortization from `dealDesk/calc.ts`
 * without changing Deal Desk behavior. Every figure is an estimate pending
 * inspection.
 */
import { computeStructure, monthlyPayment, round2 } from '../dealDesk/calc';

export const REQUIRED_TRADE_GRADE = 4;

export interface PaymentDifferenceInput {
  salePrice: number;
  docFee: number;
  otherFees: number;
  taxRatePercent: number;
  taxTradeCredit: boolean;
  tradeAllowance: number;
  tradePayoff: number;
  assumedAprPercent: number;
  standardTermMonths: number;
  currentMonthlyPayment: number;
}

export interface PaymentDifferenceResult {
  taxableAmount: number;
  taxAmount: number;
  netTrade: number;
  amountFinanced: number;
  estimatedNewPayment: number;
  currentMonthlyPayment: number;
  paymentDifference: number;
}

export function estimatePaymentDifference(input: PaymentDifferenceInput): PaymentDifferenceResult {
  const structure = computeStructure({
    salePrice: input.salePrice,
    docFee: input.docFee,
    otherFees: input.otherFees,
    taxRate: input.taxRatePercent,
    downPayment: 0,
    backendProducts: 0,
    tradeAllowance: input.tradeAllowance,
    tradePayoff: input.tradePayoff,
    taxTradeCredit: input.taxTradeCredit,
  });
  const estimatedNewPayment = monthlyPayment(
    structure.amountFinanced,
    input.assumedAprPercent,
    input.standardTermMonths,
  );
  const currentMonthlyPayment = round2(Math.max(0, Number(input.currentMonthlyPayment) || 0));
  return {
    taxableAmount: structure.taxableAmount,
    taxAmount: structure.taxAmount,
    netTrade: structure.netTrade,
    amountFinanced: structure.amountFinanced,
    estimatedNewPayment,
    currentMonthlyPayment,
    paymentDifference: round2(estimatedNewPayment - currentMonthlyPayment),
  };
}

/**
 * Remaining amortizing balance after `paymentsMade` monthly payments.
 * Used only when a signed deal is verifiably tied to this customer and the
 * original amount financed, APR, and term are on that deal.
 */
export function remainingAmortizedBalance(
  principal: number,
  aprPercent: number,
  termMonths: number,
  paymentsMade: number,
): number {
  const p = Math.max(0, Number(principal) || 0);
  const term = Math.max(1, Math.round(Number(termMonths) || 0));
  const made = Math.max(0, Math.min(term, Math.floor(Number(paymentsMade) || 0)));
  if (p <= 0) return 0;
  if (made >= term) return 0;
  const r = (Number(aprPercent) || 0) / 1200;
  if (r === 0) return round2(p * (1 - made / term));
  const factor = Math.pow(1 + r, term);
  const remainingFactor = Math.pow(1 + r, made);
  return round2((p * (factor - remainingFactor)) / (factor - 1));
}

export function monthsBetween(from: Date, to: Date): number {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  return (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
}

export function swingExceeds(previous: number, next: number, maxSwingPercent: number): boolean {
  if (!(previous > 0) || !(maxSwingPercent >= 0)) return false;
  const change = Math.abs(next - previous) / previous;
  return change * 100 > maxSwingPercent;
}

export function mileageMovedBeyondTolerance(
  valuationMileage: number,
  confirmedMileage: number,
  toleranceMiles: number,
): boolean {
  return Math.abs(confirmedMileage - valuationMileage) > toleranceMiles;
}
