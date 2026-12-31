import fs from 'fs';
import path from 'path';
import { parseDealRow, parseDealersCloudDate, parseDealsFromHtml, mergeStoreDealLists } from '../../src/services/dealersCloudClosedDeals/parseDealsHtml';
import { parseEmployeesFromHtml, computeIsSalesRep } from '../../src/services/dealersCloudClosedDeals/parseEmployeesHtml';
import { isClosedRetailDeal } from '../../src/services/dealersCloudClosedDeals/closedDealRules';
import { salesCreditSharesForDeal } from '../../src/services/dealersCloudClosedDeals/credit';
import { resolveDealStaff, summarizeResolvedDeals } from '../../src/services/dealersCloudClosedDeals/resolveDeals';
import { assertNoCustomerPii } from '../../src/services/dealersCloudClosedDeals/pii';
import { buildDealsIndexUrl } from '../../src/workers/dealersCloudClosedDealsSync/selectors';
import { assertReadOnlyDealersCloudUrl } from '../../src/workers/dealersCloudClosedDealsSync/safety';
import { parseCliArgs } from '../../src/workers/dealersCloudClosedDealsSync/cliArgs';
import { runClosedDealsSync } from '../../src/workers/dealersCloudClosedDealsSync/runner';
import { shouldIncludeOnDealersCloudSalesRoster, isTestLeaderboardAccount } from '../../src/services/dealersCloudClosedDeals/salesLeaderboard';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, '../fixtures/dealerscloud', name), 'utf8');

describe('DealersCloud closed-deals parser', () => {
  it('parses embedded data.list JSON, /Date(ms)/ values, and escaped JSON', () => {
    const lehi = parseDealsFromHtml(fixture('closed-deals-lehi.html'), 'lehi');
    expect(lehi.deals.length).toBeGreaterThanOrEqual(8);
    const first = lehi.deals.find((deal) => deal.dealId === '1001');
    expect(first?.dealDate).toBeInstanceOf(Date);
    expect(first?.dealDateText).toBe('12/23/2026');
    expect(first?.storeCode).toBe('lehi');
    expect(first?.soldAtId).toBe('1359428');
    expect(first?.vgp).toBe(2200);
    expect(first?.backendProfit).toBeNull();
    expect(first?.backendGross).toBeNull();
    const escaped = lehi.deals.find((deal) => deal.dealId === '1002');
    expect(escaped?.dealDate).toBeInstanceOf(Date);
    expect(parseDealersCloudDate('/Date(1797984000000)/')?.getTime()).toBe(1797984000000);
  });

  it('reads explicit back-end profit columns and does not treat VGP as back-end profit', () => {
    const parsed = parseDealRow({
      DealID: 1099,
      StockNumber: 'L1099',
      VGP: 2200,
      NetPL: 1800,
      BackEndGross: 1450,
      FinanceReserve: 400,
      ProductProfit: 1050,
    }, 'lehi');
    expect(parsed.deal?.backendGross).toBe(1450);
    expect(parsed.deal?.financeReserve).toBe(400);
    expect(parsed.deal?.productProfit).toBe(1050);
    expect(parsed.deal?.vgp).toBe(2200);
    const listed = parseDealRow({ DealID: 1100, AMPrice: 1800, VSCPrice: 1200, VTRPrice: 0, VGP: 900, VGP2: 400 }, 'lehi');
    expect(listed.deal?.amPrice).toBe(1800);
    expect(listed.deal?.vscPrice).toBe(1200);
    expect(listed.deal?.vgp2).toBe(400);
  });

  it('keeps the buyer name for deal matching and still strips contact fields', () => {
    const lehi = parseDealsFromHtml(fixture('closed-deals-lehi.html'), 'lehi');
    const first = lehi.deals.find((deal) => deal.dealId === '1001');
    expect(first?.buyerName).toBe('REDACT ME BUYER');
    const packed = JSON.stringify(lehi.deals);
    expect(packed).not.toMatch(/8015550100/);
    expect(packed).not.toMatch(/buyer\.one@example\.test/);
    expect(packed).not.toMatch(/10 S Main/);
    expect(lehi.strippedPiiKeys).toEqual(expect.arrayContaining(['Customer', 'Phone', 'Email', 'Address']));
    assertNoCustomerPii(lehi.deals);
  });

  it('tags Lehi and Orem from SoldAtID queries and deduplicates DealID', () => {
    const lehi = parseDealsFromHtml(fixture('closed-deals-lehi.html'), 'lehi');
    const orem = parseDealsFromHtml(fixture('closed-deals-orem.html'), 'orem');
    expect(orem.deals.every((deal) => deal.storeCode === 'orem' && deal.soldAtId === '1375472')).toBe(true);
    const merged = mergeStoreDealLists([
      { storeCode: 'lehi', deals: lehi.deals },
      { storeCode: 'orem', deals: orem.deals },
    ]);
    expect(merged.deals.filter((deal) => deal.dealId === '1001')).toHaveLength(1);
    expect(merged.deals.find((deal) => deal.dealId === '1001')?.storeCode).toBe('lehi');
    expect(merged.deals.find((deal) => deal.dealId === '2001')?.storeCode).toBe('orem');
    expect(merged.duplicateDealIds).toContain('1001');
  });

  it('excludes Wholesale, Internal, Prospect, Cancelled, and Working from closed retail', () => {
    const lehi = parseDealsFromHtml(fixture('closed-deals-lehi.html'), 'lehi');
    const closed = lehi.deals.filter((deal) => isClosedRetailDeal(deal));
    expect(closed.map((deal) => deal.dealId).sort()).toEqual(['1001', '1002', '1006']);
    expect(closed.some((deal) => deal.dealTypeText === 'Wholesale')).toBe(false);
    expect(closed.some((deal) => deal.dealStatusText === 'Working')).toBe(false);
  });

  it('splits credit 0.5/0.5 and reports unmatched sellers plus integrity issues', () => {
    const lehi = parseDealsFromHtml(fixture('closed-deals-lehi.html'), 'lehi');
    const split = lehi.deals.find((deal) => deal.dealId === '1002')!;
    expect(salesCreditSharesForDeal(split, null, null).shares.map((share) => share.credit)).toEqual([0.5, 0.5]);
    const resolved = resolveDealStaff(lehi.deals, {}, [
      { userId: 'u1', crmUserId: 'c1', name: 'Alex Rivera', department: 'SalesAndFinance', title: 'Sales' },
    ]);
    const summary = summarizeResolvedDeals(resolved);
    expect(summary.unmatchedSellerNames).toEqual(expect.arrayContaining(['Jordan Hale']));
    expect(summary.integrity.some((issue) => issue.code === 'duplicate_second_seller' && issue.dealId === '1006')).toBe(true);
    expect(summary.integrity.some((issue) => issue.code === 'missing_signer' && issue.dealId === '1006')).toBe(true);
    expect(summary.duplicateVehicles.some((row) => row.vehicleKey === '1HGCM82633A004005')).toBe(true);
    const identical = resolved.find((deal) => deal.dealId === '1006')!;
    expect(identical.salesCredits).toEqual([expect.objectContaining({ sellerName: 'Alex Rivera', credit: 1 })]);
  });

  it('parses employees, marks Sales Rep, and ignores recon/detail look-alikes', () => {
    const parsed = parseEmployeesFromHtml(fixture('employees.html'));
    expect(parsed.employees.find((row) => row.name === 'Alex Rivera')?.isSalesRep).toBe(true);
    expect(parsed.employees.find((row) => row.name === 'Steena Berry')?.isFinanceRep).toBe(true);
    expect(parsed.employees.find((row) => row.name === 'Steena Berry')?.isSalesRep).toBe(false);
    expect(parsed.employees.find((row) => row.name === 'Recon Lookalike')?.isSalesRep).toBe(false);
    expect(parsed.employees.find((row) => row.name === 'Detail Lookalike')?.isSalesRep).toBe(false);
    expect(computeIsSalesRep(['Recon Team'], 'Recon Team')).toBe(false);
    const packed = JSON.stringify(parsed.employees);
    expect(packed).not.toMatch(/8015550199/);
    expect(packed).not.toMatch(/alex\.rivera@example\.test/);
  });

  it('never puts DealStatusID on the deals URL and defaults CLI to dry-run', () => {
    const url = buildDealsIndexUrl('https://actionauto.autodealerscloud.com', {
      dateFrom: '12/16/2026',
      dateTo: '12/23/2026',
      soldAtId: '1359428',
    });
    expect(url).toContain('FilterDeal.SoldAtID=1359428');
    expect(url).toContain('FilterDeal.PageSize=10000');
    expect(url).not.toContain('DealStatusID');
    expect(() => assertReadOnlyDealersCloudUrl(`${url}&DealStatusID=12`)).toThrow(/DealStatusID/);
    expect(parseCliArgs([]).dryRun).toBe(true);
    expect(() => parseCliArgs(['--apply'])).toThrow(/read-only/);
  });

  it('runs offline --dry-run from a snapshot file without a browser', async () => {
    const snapshotPath = path.join('/tmp', `closed-deals-snapshot-${Date.now()}.json`);
    fs.writeFileSync(snapshotPath, JSON.stringify({
      dateFrom: '12/16/2026',
      dateTo: '12/23/2026',
      stores: {
        lehi: { html: fixture('closed-deals-lehi.html') },
        orem: { html: fixture('closed-deals-orem.html') },
      },
      employeesHtml: fixture('employees.html'),
    }));
    const report = await runClosedDealsSync(parseCliArgs(['--dry-run', '--snapshot-file', snapshotPath]), {
      env: { DEALERSCLOUD_DEALS_SYNC_STAFF_MAP: '' },
      loadDirectory: async () => [
        { userId: 'u1', crmUserId: 'c1', name: 'Alex Rivera', department: 'SalesAndFinance', title: 'Sales' },
        { userId: 'u2', crmUserId: 'c2', name: 'Jordan Hale', department: 'SalesAndFinance', title: 'Sales' },
        { userId: 'u3', crmUserId: 'c3', name: 'Casey Nguyen', department: 'SalesAndFinance', title: 'Sales' },
        { userId: 'u4', crmUserId: 'c4', name: 'Steena Berry', department: 'FundingTeam', title: 'F&I Manager' },
      ],
      lock: {
        acquire: async () => true,
        release: async () => undefined,
        isHeld: () => false,
      },
    });
    fs.unlinkSync(snapshotPath);
    expect(report.dryRun).toBe(true);
    expect(report.wroteDealersCloud).toBe(false);
    expect(report.wroteSuprah).toBe(false);
    expect(report.counts.closedRetail).toBe(4);
    expect(report.unmatchedSellerNames).toEqual([]);
    expect(JSON.stringify(report)).not.toMatch(/REDACT ME/);
    expect(JSON.stringify(report)).not.toMatch(/801555/);
    expect(report.employees.find((row) => row.name === 'Alex Rivera')?.isSalesRep).toBe(true);
  });

  it('keeps non-sales, wholesale, finance, online, and test accounts off the Sales roster', () => {
    expect(isTestLeaderboardAccount({ name: 'Customer Test', email: 'customer.test@example.test' })).toBe(true);
    expect(shouldIncludeOnDealersCloudSalesRoster({
      person: { key: 'steena', ids: ['1'], name: 'Steena Berry', department: 'FundingTeam', title: 'F&I Manager' },
      hasClosedRetailCredit: false,
      employeeIsFinanceRep: true,
    })).toBe(false);
    expect(shouldIncludeOnDealersCloudSalesRoster({
      person: { key: 'marielle', ids: ['2'], name: 'Marielle Babano', department: 'SalesAndFinance', title: 'Wholesale' },
      hasClosedRetailCredit: false,
      wholesaleOnly: true,
    })).toBe(false);
    expect(shouldIncludeOnDealersCloudSalesRoster({
      person: { key: 'web', ids: ['3'], name: 'Charl Narvaez', department: 'Web Dev', title: 'Web Dev' },
      hasClosedRetailCredit: false,
    })).toBe(false);
    expect(shouldIncludeOnDealersCloudSalesRoster({
      person: { key: 'alex', ids: ['4'], name: 'Alex Rivera', department: 'SalesAndFinance', title: 'Sales' },
      hasClosedRetailCredit: false,
      employeeIsSalesRep: true,
    })).toBe(true);
    expect(shouldIncludeOnDealersCloudSalesRoster({
      person: { key: 'online', ids: ['5'], name: 'Online Rep', department: 'OnlineTeam', title: 'Online' },
      hasClosedRetailCredit: true,
    })).toBe(false);
  });
});
