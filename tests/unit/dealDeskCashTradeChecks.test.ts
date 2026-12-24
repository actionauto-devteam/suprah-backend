/**
 * Cash-to-finance and trade checks modeled on Dec 23 Deal Desk cases.
 * Soft warnings only: Signed is never blocked, and nothing writes to DealersCloud.
 */
import { missingItems, submitProblems } from '../../src/services/dealDesk/completeness';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { toDealSummary } from '../../src/services/dealDesk/serialize';
import {
  CASH_TO_FINANCE_CODE,
  CASH_TRADE_CONFIRM_CODE,
  CASH_TRADE_CONFIRM_LABEL,
  DC_NEGATIVE_EQUITY_CODE,
  DC_TRADE_DATA_MISSING_CODE,
  DC_TRADE_DATA_MISSING_MESSAGE,
  cashDealWarnings,
  cashTradeCheckEnabled,
} from '../../src/services/dealDesk/cashDealChecks';

const named = {
  customer: { firstName: 'Desk', lastName: 'Check', phone: '+18015550142' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

function cashDeal(over: Record<string, unknown> = {}) {
  return {
    ...named,
    _id: 'deal-cash',
    vehicle: { stockNumber: 'C388', vin: '1HGCM82633A004388', price: 18000 },
    fourSquare: { purchaseType: 'cash', salePrice: 18000, downPayment: 18000 },
    tradeIn: { present: false },
    ...over,
  };
}

describe('cash trade confirm', () => {
  test('a cash deal with no trade asks the desk to confirm there is no trade', () => {
    const deal = cashDeal();
    const items = missingItems(deal);
    const confirm = items.find((item) => item.code === CASH_TRADE_CONFIRM_CODE);
    expect(confirm).toEqual({
      code: CASH_TRADE_CONFIRM_CODE,
      label: CASH_TRADE_CONFIRM_LABEL,
      blocksSubmit: false,
      blocksFi: false,
    });
    expect(submitProblems(deal)).toEqual([]);
    expect(toDealSummary(deal).warnings?.some((row: { code: string }) => row.code === CASH_TRADE_CONFIRM_CODE)).toBe(true);
  });

  test('a $0/$0 trade on a cash deal still asks for confirmation', () => {
    const deal = cashDeal({ tradeIn: { present: true, allowance: 0, payoff: 0, year: 2014, make: 'Ford', model: 'Focus' } });
    expect(missingItems(deal).some((item) => item.code === CASH_TRADE_CONFIRM_CODE)).toBe(true);
  });

  test('a recorded trade on a cash deal does not ask for the no-trade confirmation', () => {
    const deal = cashDeal({ tradeIn: { present: true, allowance: 14000, payoff: 0, year: 2016, make: 'Honda', model: 'Civic' } });
    expect(missingItems(deal).some((item) => item.code === CASH_TRADE_CONFIRM_CODE)).toBe(false);
  });

  test('#370 missing $14,000 trade-in is flagged on a cash-labeled deal', () => {
    const deal = cashDeal({
      dealNumber: 370,
      customer: { firstName: 'Trade', lastName: 'Missing', phone: '+18015550370' },
      tradeIn: { present: false },
    });
    const analysis = analyzeDeal(deal as any, [], { now: new Date('2026-12-23') });
    expect(analysis.flags.some((flag) => flag.code === CASH_TRADE_CONFIRM_CODE)).toBe(true);
    expect(analysis.flags.find((flag) => flag.code === CASH_TRADE_CONFIRM_CODE)?.message).toMatch(/\$0 or missing trade-in/);
  });

  test('the cash trade check can be turned off', () => {
    const prev = process.env.DEAL_DESK_CASH_TRADE_CHECK;
    try {
      process.env.DEAL_DESK_CASH_TRADE_CHECK = 'false';
      expect(cashTradeCheckEnabled()).toBe(false);
      expect(missingItems(cashDeal()).some((item) => item.code === CASH_TRADE_CONFIRM_CODE)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.DEAL_DESK_CASH_TRADE_CHECK;
      else process.env.DEAL_DESK_CASH_TRADE_CHECK = prev;
    }
  });
});

describe('cash deals that closed as Finance in DealersCloud', () => {
  test('#388 Brandon Lopez: Signed cash deal, DC Finance at UCCU, trade $0/$0', () => {
    const deal = cashDeal({
      dealNumber: 388,
      stage: 'signed',
      customer: { firstName: 'Brandon', lastName: 'Lopez', phone: '+18015550388' },
      dcDealNumber: 919388,
      tradeIn: { present: true, allowance: 0, payoff: 0 },
    });
    const dc = {
      dealId: '919388',
      dealTypeText: 'Finance',
      lienHolderName: 'UCCU',
      amountFinanced: 18000,
    };
    const warnings = cashDealWarnings(deal, dc);
    expect(warnings.map((row) => row.code)).toEqual(
      expect.arrayContaining([CASH_TRADE_CONFIRM_CODE, CASH_TO_FINANCE_CODE, DC_TRADE_DATA_MISSING_CODE]),
    );
    expect(warnings.find((row) => row.code === CASH_TO_FINANCE_CODE)?.message).toMatch(/UCCU/);
    expect(warnings.find((row) => row.code === CASH_TO_FINANCE_CODE)?.message).toMatch(/Signed stage is unchanged/);
    expect(warnings.find((row) => row.code === DC_TRADE_DATA_MISSING_CODE)?.message).toBe(DC_TRADE_DATA_MISSING_MESSAGE);
  });

  test('#388 shows -$5,726.31 when DealersCloud trade amounts are present', () => {
    const deal = cashDeal({
      dealNumber: 388,
      stage: 'signed',
      customer: { firstName: 'Brandon', lastName: 'Lopez', phone: '+18015550388' },
      tradeIn: { present: true, allowance: 0, payoff: 0 },
    });
    const warnings = cashDealWarnings(deal, {
      dealTypeText: 'Finance',
      lienHolderName: 'UCCU',
      tradeAllowance: 8250,
      tradePayoff: 13976.31,
    });
    const equity = warnings.find((row) => row.code === DC_NEGATIVE_EQUITY_CODE);
    expect(equity?.message).toMatch(/\$8,250\.00/);
    expect(equity?.message).toMatch(/\$13,976\.31/);
    expect(equity?.message).toMatch(/-\$5,726\.31/);
    expect(warnings.some((row) => row.code === DC_TRADE_DATA_MISSING_CODE)).toBe(false);
  });

  test('#413 Molly Parker: Signed cash deal closed as Finance at AFCU', () => {
    const deal = cashDeal({
      dealNumber: 413,
      stage: 'signed',
      customer: { firstName: 'Molly', lastName: 'Parker', phone: '+18015550413' },
      vehicle: { stockNumber: 'L24018', vin: '1HGCM82633A004352', price: 16000 },
    });
    const warnings = cashDealWarnings(deal, {
      dealTypeText: 'Finance',
      bankName: 'America First Credit Union',
    });
    expect(warnings.find((row) => row.code === CASH_TO_FINANCE_CODE)?.message).toMatch(/America First Credit Union/);
  });

  test('#381 Mauricio Garcia: Signed cash deal closed as Finance at MACU', () => {
    const deal = cashDeal({
      dealNumber: 381,
      stage: 'signed',
      customer: { firstName: 'Mauricio', lastName: 'Garcia', phone: '+18015550381' },
    });
    const warnings = cashDealWarnings(deal, {
      typeOfDeal: 'Finance',
      lienHolderName: 'Mountain America Credit Union',
    });
    expect(warnings.find((row) => row.code === CASH_TO_FINANCE_CODE)?.message).toMatch(/Mountain America Credit Union/);
  });

  test('a Signed cash deal that DealersCloud also shows as Cash has no finance warning', () => {
    const deal = cashDeal({ stage: 'signed' });
    const warnings = cashDealWarnings(deal, { dealTypeText: 'Cash', lienHolderName: null, amountFinanced: 0 });
    expect(warnings.some((row) => row.code === CASH_TO_FINANCE_CODE)).toBe(false);
  });

  test('the cash-to-finance warning is read-only and does not appear before Signed', () => {
    const deal = cashDeal({ stage: 'in_fi' });
    const warnings = cashDealWarnings(deal, { dealTypeText: 'Finance', lienHolderName: 'UCCU' });
    expect(warnings.some((row) => row.code === CASH_TO_FINANCE_CODE)).toBe(false);
  });
});
