import { computeStructure, monthlyPayment } from '../../src/services/dealDesk/calc';
import {
  estimatePaymentDifference,
  mileageMovedBeyondTolerance,
  remainingAmortizedBalance,
  swingExceeds,
} from '../../src/services/shopping/calc';
import { checkMileageConfirmation, mileageConfirmationFresh } from '../../src/services/shopping/mileage';
import { missingRequiredSettings, parseSettingsPatch, toSettingsView } from '../../src/services/shopping/settings';

describe('payment-difference shopping math', () => {
  const base = {
    salePrice: 30000,
    docFee: 400,
    otherFees: 0,
    taxRatePercent: 7.25,
    taxTradeCredit: true,
    tradeAllowance: 8000,
    tradePayoff: 10000,
    assumedAprPercent: 6.9,
    standardTermMonths: 60,
    currentMonthlyPayment: 350,
  };

  test('reuses Deal Desk tax-after-trade-credit and negative equity', () => {
    const dealDesk = computeStructure({
      salePrice: 30000,
      docFee: 400,
      taxRate: 7.25,
      tradeAllowance: 8000,
      tradePayoff: 10000,
    });
    const estimate = estimatePaymentDifference(base);
    expect(estimate.taxableAmount).toBe(dealDesk.taxableAmount);
    expect(estimate.taxAmount).toBe(dealDesk.taxAmount);
    expect(estimate.netTrade).toBe(-2000);
    expect(estimate.amountFinanced).toBe(dealDesk.amountFinanced);
    expect(estimate.estimatedNewPayment).toBe(monthlyPayment(dealDesk.amountFinanced, 6.9, 60));
    expect(estimate.paymentDifference).toBe(
      Math.round((estimate.estimatedNewPayment - 350) * 100) / 100,
    );
  });

  test('caps the trade-in tax credit so taxable amount cannot go below zero', () => {
    const estimate = estimatePaymentDifference({
      ...base,
      salePrice: 5000,
      docFee: 400,
      tradeAllowance: 20000,
      tradePayoff: 0,
      currentMonthlyPayment: 0,
    });
    expect(estimate.taxableAmount).toBe(0);
    expect(estimate.taxAmount).toBe(0);
  });

  test('paid-off cash cars use zero payment and zero payoff', () => {
    const estimate = estimatePaymentDifference({
      ...base,
      tradePayoff: 0,
      currentMonthlyPayment: 0,
    });
    expect(estimate.currentMonthlyPayment).toBe(0);
    expect(estimate.netTrade).toBe(8000);
    expect(estimate.paymentDifference).toBe(estimate.estimatedNewPayment);
  });

  test('negative differences are kept when the new payment is lower', () => {
    const estimate = estimatePaymentDifference({
      ...base,
      salePrice: 12000,
      tradeAllowance: 15000,
      tradePayoff: 0,
      currentMonthlyPayment: 450,
    });
    expect(estimate.paymentDifference).toBeLessThan(0);
  });

  test('amortizes a remaining balance and can reach zero at term', () => {
    expect(remainingAmortizedBalance(24000, 0, 48, 12)).toBe(18000);
    expect(remainingAmortizedBalance(24000, 6.9, 60, 60)).toBe(0);
    expect(remainingAmortizedBalance(25000, 6.9, 60, 0)).toBe(25000);
  });

  test('flags valuation swings and mileage drift', () => {
    expect(swingExceeds(10000, 13000, 25)).toBe(true);
    expect(swingExceeds(10000, 12000, 25)).toBe(false);
    expect(mileageMovedBeyondTolerance(40000, 40600, 500)).toBe(true);
    expect(mileageMovedBeyondTolerance(40000, 40400, 500)).toBe(false);
  });
});

describe('mileage confirmation rules', () => {
  test('rejects a customer reading below the last known mileage', () => {
    expect(() =>
      checkMileageConfirmation({
        proposedMiles: 39000,
        lastKnownMiles: 40000,
        lastKnownAt: new Date(),
        now: new Date(),
        maxImplausibleJumpMiles: 3000,
        staffCorrection: false,
      }),
    ).toThrow(/lower than the last known mileage/);
  });

  test('lets staff correct a lower reading and flags implausible jumps', () => {
    expect(
      checkMileageConfirmation({
        proposedMiles: 39000,
        lastKnownMiles: 40000,
        lastKnownAt: new Date(),
        now: new Date(),
        maxImplausibleJumpMiles: 3000,
        staffCorrection: true,
      }).miles,
    ).toBe(39000);
    expect(
      checkMileageConfirmation({
        proposedMiles: 45000,
        lastKnownMiles: 40000,
        lastKnownAt: new Date(),
        now: new Date(),
        maxImplausibleJumpMiles: 3000,
        staffCorrection: false,
      }).implausibleJump,
    ).toBe(true);
  });

  test('expires confirmations after the configured period', () => {
    const confirmedAt = new Date('2026-11-01T00:00:00.000Z');
    expect(mileageConfirmationFresh(confirmedAt, 30, new Date('2026-11-20T00:00:00.000Z'))).toBe(true);
    expect(mileageConfirmationFresh(confirmedAt, 30, new Date('2026-12-15T00:00:00.000Z'))).toBe(false);
  });
});

describe('shopping settings gate', () => {
  test('does not treat missing rates as live defaults', () => {
    const view = toSettingsView({ enabled: false });
    expect(view.assumedAprPercent).toBeNull();
    expect(view.standardTermMonths).toBeNull();
    expect(view.readyToEnable).toBe(false);
    expect(missingRequiredSettings({ enabled: false }).length).toBeGreaterThan(0);
  });

  test('accepts carketa or manheim as the assistant source', () => {
    expect(parseSettingsPatch({ assistantValuationSource: 'manheim' }).assistantValuationSource).toBe('manheim');
    expect(parseSettingsPatch({ assistantValuationSource: 'carketa' }).assistantValuationSource).toBe('carketa');
    expect(() => parseSettingsPatch({ assistantValuationSource: 'kbb' })).toThrow(/carketa/);
  });
});
