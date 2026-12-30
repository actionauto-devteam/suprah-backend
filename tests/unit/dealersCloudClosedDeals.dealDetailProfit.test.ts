import { parseDealDetailProfit } from '../../src/services/dealersCloudClosedDeals/dealDetailProfit';
import { dcBackendProfitAmount } from '../../src/services/leaderboard/financeContracted';

describe('DealersCloud deal-detail back-end profit', () => {
  it('sums product price minus cost plus finance reserve', () => {
    const html = `<script>var deal = {"AfterMarketProducts":[{"Price":1800,"Cost":900,"IsRemoved":false},{"Price":500,"Cost":200}],"_Reserve":{"RetainAmount":400,"FlatReserve":50}};</script>`;
    expect(parseDealDetailProfit(html)).toEqual({
      productProfit: 1200,
      financeReserve: 400,
      backendProfit: 1600,
    });
  });

  it('does not treat a retail price with no cost as profit', () => {
    const html = `<script>{"AfterMarketProducts":[{"Price":1800}],"AMPrice":1800}</script>`;
    expect(parseDealDetailProfit(html).backendProfit).toBeNull();
    expect(dcBackendProfitAmount({ amPrice: 1800, vscPrice: 1200, vtrPrice: 300 })).toBeNull();
  });
});
