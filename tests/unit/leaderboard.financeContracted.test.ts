import {
  dcBackendProfitAmount,
  dcBackendProfitFromRow,
  dedupeContractedDeals,
  firstContractAt,
  isContractedState,
  pickBackendProfit,
  signingFinanceManager,
} from '../../src/services/leaderboard/financeContracted';

describe('F&I contracted deal rules', () => {
  it('uses the earliest signed history entry when firstSignedAt is missing', () => {
    const first = new Date('2026-12-16T18:00:00Z');
    const later = new Date('2026-12-20T18:00:00Z');
    expect(firstContractAt({
      stageHistory: [
        { stage: 'signed', enteredAt: later },
        { stage: 'signed', enteredAt: first },
      ],
      timestamps: { signedAt: later },
    })?.toISOString()).toBe(first.toISOString());
  });

  it('keeps signed, funded, and follow-up after signing, and drops dead or cancelled deals', () => {
    expect(isContractedState({ stage: 'signed' })).toBe(true);
    expect(isContractedState({ stage: 'funded' })).toBe(true);
    expect(isContractedState({ stage: 'follow_up', followUpFromStatus: 'funded' })).toBe(true);
    expect(isContractedState({ stage: 'follow_up', followUpFromStatus: 'in_fi' })).toBe(false);
    expect(isContractedState({ stage: 'cancelled' })).toBe(false);
    expect(isContractedState({ stage: 'signed', dead: { at: new Date() } })).toBe(false);
    expect(isContractedState({ stage: 'in_fi' })).toBe(false);
  });

  it('credits the signing FM before the current FM', () => {
    expect(signingFinanceManager({
      signedFinanceManager: { id: 'sign-fm' },
      signedConfirmation: { financeManager: { id: 'confirm-fm' } },
      financeManager: { id: 'current-fm' },
    })?.id).toBe('sign-fm');
    expect(signingFinanceManager({
      signedConfirmation: { financeManager: { id: 'confirm-fm' } },
      financeManager: { id: 'current-fm' },
    })?.id).toBe('confirm-fm');
    expect(signingFinanceManager({ financeManager: { id: 'current-fm' } })?.id).toBe('current-fm');
  });

  it('dedupes the same stock and customer and keeps the earlier contract', () => {
    const kept = dedupeContractedDeals([
      { dealNumber: 2, vehicle: { stockNumber: 'L1' }, customer: { firstName: 'Sam', lastName: 'Buyer' }, timestamps: { firstSignedAt: new Date('2026-12-20') } },
      { dealNumber: 1, vehicle: { stockNumber: 'l1' }, customer: { firstName: 'Sam', lastName: 'Buyer' }, timestamps: { firstSignedAt: new Date('2026-12-18') } },
      { dealNumber: 3, vehicle: { stockNumber: 'L2' }, customer: { firstName: 'Sam', lastName: 'Buyer' }, timestamps: { firstSignedAt: new Date('2026-12-18') } },
    ]);
    expect(kept.map((deal) => deal.dealNumber).sort()).toEqual([1, 3]);
  });

  it('prefers DealersCloud back-end profit and does not use VGP', () => {
    expect(dcBackendProfitFromRow({ VGP: 2200, NetPL: 1800 }).backendGross).toBeNull();
    expect(dcBackendProfitAmount({ backendGross: 1450, productProfit: 10, reserve: 5 })).toBe(1450);
    expect(dcBackendProfitAmount({ productProfit: 1050, financeReserve: 400 })).toBe(1450);
    expect(pickBackendProfit({ fourSquare: { backendProducts: 800 } }, { backendGross: 1450 })).toEqual({ amount: 1450, source: 'dc', missing: false });
    expect(pickBackendProfit({ fourSquare: { backendProducts: 800 } }, { amPrice: 1800 })).toEqual({ amount: 800, source: 'desk', missing: false });
    expect(pickBackendProfit({ signedConfirmation: { backendProfit: 900 }, fourSquare: { backendProducts: 800 } }, { amPrice: 1800, vscPrice: 1200 })).toEqual({ amount: 900, source: 'desk', missing: false });
    expect(pickBackendProfit({ fourSquare: { backendProducts: 800 } }, { vgp: 2200 })).toEqual({ amount: 800, source: 'desk', missing: false });
    expect(pickBackendProfit({ fourSquare: {} }, null)).toEqual({ amount: null, source: 'missing', missing: true });
  });
});
