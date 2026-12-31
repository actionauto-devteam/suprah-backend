import { hashShoppingValuationApiKey } from '../../src/services/shopping/apiKey';
import { usableValuation, valuationIsFresh } from '../../src/services/shopping/valuation';

describe('valuation freshness and hash', () => {
  test('stores only a hash of the assistant key', () => {
    const hash = hashShoppingValuationApiKey('svk_secret');
    expect(hash).toHaveLength(64);
    expect(hash).not.toContain('svk_secret');
    expect(hashShoppingValuationApiKey('svk_secret')).toBe(hash);
  });

  test('stale or mileage-drifted valuations do not back estimates', () => {
    const settings: any = { valuationMaxAgeDays: 14, mileageToleranceMiles: 500 };
    const now = new Date('2026-12-29T00:00:00.000Z');
    expect(valuationIsFresh(new Date('2026-12-20T00:00:00.000Z'), 14, now)).toBe(true);
    expect(valuationIsFresh(new Date('2026-12-01T00:00:00.000Z'), 14, now)).toBe(false);
    expect(
      usableValuation({
        valuation: {
          value: 12000,
          asOf: new Date('2026-12-20T00:00:00.000Z'),
          mileageBasis: 40000,
          grade: 4,
          source: 'carketa',
          status: 'active',
        },
        confirmedMileage: 40000,
        settings,
        now,
      }),
    ).toBe(true);
    expect(
      usableValuation({
        valuation: {
          value: 12000,
          asOf: new Date('2026-12-20T00:00:00.000Z'),
          mileageBasis: 40000,
          grade: 4,
          source: 'manheim',
          status: 'active',
        },
        confirmedMileage: 41000,
        settings,
        now,
      }),
    ).toBe(false);
  });
});
