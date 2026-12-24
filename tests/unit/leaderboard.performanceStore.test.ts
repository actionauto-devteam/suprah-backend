import { ApiError } from '../../src/utils/ApiError';
import { STANDINGS_NOTE } from '../../src/services/leaderboard/performanceWeights';
import {
  bumpStoreBucket,
  parseStoreFilter,
  resolveFinanceStoreCode,
  resolveSalesStoreCode,
  storeLabelForCode,
  totalsFromBuckets,
  unassignedStoreRow,
  UNASSIGNED_STORE,
} from '../../src/services/leaderboard/performanceStore';

const stores = [
  {
    code: 'aa-orem',
    name: 'Action Auto - Orem',
    keys: ['action auto orem', 'aa orem'],
    stockPrefixes: ['M'],
  },
  {
    code: 'aa-lehi',
    name: 'Action Auto - Lehi',
    keys: ['action auto lehi', 'lehi'],
    stockPrefixes: ['L'],
  },
];

describe('performance store resolution and totals', () => {
  it('matches orem and lehi aliases against non-standard CrmLocation codes', () => {
    expect(parseStoreFilter('orem', stores)).toBe('aa-orem');
    expect(parseStoreFilter('lehi', stores)).toBe('aa-lehi');
    expect(parseStoreFilter('Action Auto - Orem', stores)).toBe('aa-orem');
    expect(parseStoreFilter('aa-lehi', stores)).toBe('aa-lehi');
    expect(parseStoreFilter('online', stores)).toBe('online');
    expect(parseStoreFilter('unassigned', stores)).toBe('unassigned');
    expect(parseStoreFilter('all', stores)).toBe('all');
    expect(() => parseStoreFilter('provo', stores)).toThrow(ApiError);
  });

  it('resolves F&I stores through dealerCity, stock prefix, linked lead, then Unassigned', () => {
    expect(resolveFinanceStoreCode(stores, { dealDealerCity: 'Orem' })).toBe('aa-orem');
    expect(resolveFinanceStoreCode(stores, { dealStock: 'M24871' })).toBe('aa-orem');
    expect(resolveFinanceStoreCode(stores, { leadLocation: 'Action Auto - Lehi' })).toBe('aa-lehi');
    expect(resolveFinanceStoreCode(stores, { leadDealerCity: 'Lehi' })).toBe('aa-lehi');
    expect(resolveFinanceStoreCode(stores, { inventoryDealerCity: 'Orem' })).toBe('aa-orem');
    expect(resolveFinanceStoreCode(stores, {})).toBe(UNASSIGNED_STORE.code);
    expect(storeLabelForCode(stores, UNASSIGNED_STORE.code)).toBe('Unassigned');
    expect(storeLabelForCode(stores, 'unknown')).toBe('Unassigned');
    expect(storeLabelForCode(stores, 'unknown')).not.toBe('unknown');
  });

  it('resolves Sales stores through location, dealerCity, deal city, stock prefix, then Unassigned', () => {
    expect(resolveSalesStoreCode(stores, { online: false, location: 'Lehi' })).toBe('aa-lehi');
    expect(resolveSalesStoreCode(stores, { online: false, leadDealerCity: 'Orem' })).toBe('aa-orem');
    expect(resolveSalesStoreCode(stores, { online: false, inventoryDealerCity: 'Lehi' })).toBe('aa-lehi');
    expect(resolveSalesStoreCode(stores, { online: false, dealDealerCity: 'Orem' })).toBe('aa-orem');
    expect(resolveSalesStoreCode(stores, { online: false, leadStock: 'L1001' })).toBe('aa-lehi');
    expect(resolveSalesStoreCode(stores, { online: false, dealStock: 'M2002' })).toBe('aa-orem');
    expect(resolveSalesStoreCode(stores, { online: false })).toBe(UNASSIGNED_STORE.code);
    expect(resolveSalesStoreCode(stores, { online: true, location: 'Lehi' })).toBe('online');
  });

  it('counts unassigned closed deals in all-store totals, including F&I backend and PVR', () => {
    const buckets = new Map();
    bumpStoreBucket(buckets, 'aa-orem', 18000, 1200);
    bumpStoreBucket(buckets, UNASSIGNED_STORE.code, 21145, 3400);
    bumpStoreBucket(buckets, UNASSIGNED_STORE.code, 16850, 900);

    const all = totalsFromBuckets(buckets, 'all');
    expect(all.units).toBe(3);
    expect(all.revenue).toBe(55995);
    expect(all.backendTotal).toBe(5500);
    expect(all.avgBackendPerDeal).toBe(1833.33);

    const unassigned = totalsFromBuckets(buckets, 'unassigned');
    expect(unassigned.units).toBe(2);
    expect(unassigned.revenue).toBe(37995);
    expect(unassigned.backendTotal).toBe(4300);

    const row = unassignedStoreRow(buckets);
    expect(row).toEqual(expect.objectContaining({ code: 'unassigned', label: 'Unassigned', units: 2 }));
  });

  it('returns numeric F&I backend totals when closed deals exist without recorded backend', () => {
    const buckets = new Map();
    bumpStoreBucket(buckets, UNASSIGNED_STORE.code, 21145, null);
    const totals = totalsFromBuckets(buckets, 'all');
    expect(totals.units).toBe(1);
    expect(totals.revenue).toBe(21145);
    expect(totals.backendTotal).toBe(0);
    expect(totals.avgBackendPerDeal).toBe(0);
  });

  it('includes unresolved sales deals in units and revenue totals', () => {
    const buckets = new Map();
    bumpStoreBucket(buckets, 'aa-lehi', 12000, null);
    bumpStoreBucket(buckets, UNASSIGNED_STORE.code, 25995, null);
    const totals = totalsFromBuckets(buckets, 'all');
    expect(totals.units).toBe(2);
    expect(totals.revenue).toBe(37995);
  });

  it('drops the duplicate pay-period reset wording from the standings note', () => {
    expect(STANDINGS_NOTE).toBe('Daily, Weekly & Monthly standings at 3 PM MT');
    expect(STANDINGS_NOTE).not.toContain('Pay period resets');
  });
});
