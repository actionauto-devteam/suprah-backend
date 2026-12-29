import {
  isCompletedSale,
  isExcludedDemoOrg,
  paidThirdPartyFromSource,
  realizedProfitFromFields,
  saleKeyFor,
  salePriceMeaning,
} from '../../src/services/lifetimeValue/rules';
import { isClientActivityType } from '../../src/services/lifetimeValue/rules';

describe('lifetime value rules', () => {
  it('keeps tracking off for the reviewer demo org', () => {
    expect(isExcludedDemoOrg({ slug: 'suprah-reviewer-demo' })).toBe(true);
    expect(isExcludedDemoOrg({ isDemoWorkspace: true, slug: 'other' })).toBe(true);
    expect(isExcludedDemoOrg({ slug: 'lehi' })).toBe(false);
  });

  it('treats funded deals as completed by default and lead Sold as provisional', () => {
    expect(isCompletedSale('lead_sold', 'funded')).toBe(false);
    expect(isCompletedSale('deal_desk_signed', 'funded')).toBe(false);
    expect(isCompletedSale('deal_desk_funded', 'funded')).toBe(true);
    expect(isCompletedSale('dealerscloud_closed', 'funded')).toBe(true);
    expect(isCompletedSale('deal_desk_signed', 'signed')).toBe(true);
    expect(isCompletedSale('lead_sold', 'lead_sold')).toBe(true);
  });

  it('never treats sale price as profit', () => {
    expect(salePriceMeaning(18995)).toBe('sale_price');
    expect(realizedProfitFromFields(null)).toBeNull();
    expect(realizedProfitFromFields({ vgp: null, netPl: null, backendProducts: 1200 })).toBeNull();
    expect(realizedProfitFromFields({ vgp: 2100, netPl: 1800 })).toBe(1800);
    expect(realizedProfitFromFields({ vgp: 2100, netPl: null })).toBe(2100);
  });

  it('marks third-party lead sources as paid acquisition', () => {
    expect(paidThirdPartyFromSource('Third-Party Lead')).toBe(true);
    expect(paidThirdPartyFromSource('DealersCloud Lead')).toBe(true);
    expect(paidThirdPartyFromSource('Website Inquiry')).toBe(false);
  });

  it('builds a stable sale key and allowlists client events', () => {
    expect(saleKeyFor({ dealDeskDealId: 'abc' })).toBe('dd:abc');
    expect(saleKeyFor({ dealersCloudDealId: '99' })).toBe('dc:99');
    expect(isClientActivityType('shop_view')).toBe(true);
    expect(isClientActivityType('login')).toBe(false);
    expect(isClientActivityType('password')).toBe(false);
  });
});
