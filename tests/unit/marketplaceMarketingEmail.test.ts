import { classifyPlainEmail, isBulkOrSystemEmail, isMarketplaceMarketingSender } from '../../src/services/emailInquiryEvidence';

const message = (headers: Array<{ name: string; value: string }> = []) => ({ payload: { headers } });

describe('car marketplace alert and marketing emails (Phase 82)', () => {
  it('spots alert and marketing senders of car marketplaces', () => {
    expect(isMarketplaceMarketingSender('email@emalert.cars.com')).toBe(true);
    expect(isMarketplaceMarketingSender('Email@EM.Cars.com')).toBe(true);
    expect(isMarketplaceMarketingSender('news@news.cargurus.com')).toBe(true);
    expect(isMarketplaceMarketingSender('deals@email.autotrader.com')).toBe(true);
  });

  it('does not treat real lead senders or other domains as marketing', () => {
    expect(isMarketplaceMarketingSender('salesleads@cars.com')).toBe(false);
    expect(isMarketplaceMarketingSender('leads@cargurus.com')).toBe(false);
    expect(isMarketplaceMarketingSender('pat@gmail.com')).toBe(false);
    expect(isMarketplaceMarketingSender('promo@em.notcars.com')).toBe(false);
    expect(isMarketplaceMarketingSender('promo@em.cars.com.example.net')).toBe(false);
    expect(isMarketplaceMarketingSender('')).toBe(false);
  });

  it('counts them as mass email even when the forward dropped the list headers', () => {
    expect(isBulkOrSystemEmail(message(), 'email@emalert.cars.com')).toBe(true);
    expect(isBulkOrSystemEmail(message(), 'pat@gmail.com')).toBe(false);
  });

  it('sends a Cars.com saved-search alert to Others instead of making a new lead', () => {
    const route = classifyPlainEmail({
      message: message([{ name: 'Subject', value: 'Beth, we found new listings near you!' }]),
      subject: 'Beth, we found new listings near you!',
      senderAddress: 'email@emalert.cars.com',
      staffEmails: new Set(),
      ownDomains: new Set(['actionautoutah.com']),
      notLeadSenders: new Set(),
    });
    expect(route).toEqual({ route: 'others', reason: 'Mass email or automatic notice' });
  });

  it('still makes a lead from a real customer email', () => {
    const route = classifyPlainEmail({
      message: message([{ name: 'Subject', value: 'Is the Tacoma available?' }]),
      subject: 'Is the Tacoma available?',
      senderAddress: 'pat@gmail.com',
      staffEmails: new Set(),
      ownDomains: new Set(['actionautoutah.com']),
      notLeadSenders: new Set(),
    });
    expect(route).toEqual({ route: 'customer' });
  });
});
