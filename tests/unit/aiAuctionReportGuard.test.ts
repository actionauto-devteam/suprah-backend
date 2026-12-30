import fs from 'fs';
import path from 'path';
import {
  AUCTION_REPORT_PROMPT_RULE,
  AUCTION_REPORT_SAFE_REPLY,
  auctionReportOfferGuardEnabled,
  guardAuctionReportOffer,
  guardCustomerOutboundText,
} from '../../src/utils/aiCustomerOutboundGuard';
import { salesRepPersonaLines } from '../../src/services/aiAgent.service';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '../../src', rel), 'utf8');

describe('auction information guard', () => {
  const originalFlag = process.env.AI_BLOCK_AUCTION_INFO;

  afterEach(() => {
    if (originalFlag == null) delete process.env.AI_BLOCK_AUCTION_INFO;
    else process.env.AI_BLOCK_AUCTION_INFO = originalFlag;
  });

  it('is on unless AI_BLOCK_AUCTION_INFO is explicitly off', () => {
    delete process.env.AI_BLOCK_AUCTION_INFO;
    expect(auctionReportOfferGuardEnabled()).toBe(true);
    process.env.AI_BLOCK_AUCTION_INFO = 'false';
    expect(auctionReportOfferGuardEnabled()).toBe(false);
  });

  it('rewrites a promise to send the full auction-report PDF', () => {
    const result = guardAuctionReportOffer("I'll send you the full PDF of our auction report.");
    expect(result.action).toBe('strip');
    expect(result.text).toBe(AUCTION_REPORT_SAFE_REPLY);
    expect(result.text.toLowerCase()).not.toContain('auction');
    expect(result.reasons).toContain('auction information');
  });

  it('rewrites a promise to pull the auction condition report for a named rep', () => {
    const result = guardAuctionReportOffer("I'll have Keaton pull the auction condition report.");
    expect(result.action).toBe('strip');
    expect(result.text).toBe(AUCTION_REPORT_SAFE_REPLY);
    expect(result.text.toLowerCase()).not.toContain('auction');
  });

  it('rewrites an offer to send auction photos and leaves ordinary listing photos alone', () => {
    const blocked = guardAuctionReportOffer('I can send the auction photos.');
    expect(blocked.action).toBe('strip');
    expect(blocked.text).toBe(AUCTION_REPORT_SAFE_REPLY);

    const listing = guardAuctionReportOffer('I can send photos of this car from our listing.');
    expect(listing.action).toBe('send');
    expect(listing.text).toBe('I can send photos of this car from our listing.');
  });

  it('strips auction grade, announcement, purchase price, and where it was bought', () => {
    for (const draft of [
      'The auction grade is 4.2.',
      'The Manheim announcement says it was a fleet car.',
      'We paid $8,400 at the auction.',
      'We bought it at ADESA last Tuesday.',
    ]) {
      const result = guardAuctionReportOffer(draft);
      expect(result.action).toBe('strip');
      expect(result.text).toBe(AUCTION_REPORT_SAFE_REPLY);
      expect(result.text.toLowerCase()).not.toMatch(/auction|manheim|adesa|\$/);
    }
  });

  it('strips only the auction sentence and keeps the rest', () => {
    const result = guardCustomerOutboundText(
      "The Camry is still here. I'll send you the full PDF of our auction report. Want to come see it tomorrow?",
      { customerText: 'Is the Camry available?' },
    );
    expect(result.action).toBe('strip');
    expect(result.text).toContain('The Camry is still here.');
    expect(result.text).toContain('Want to come see it tomorrow?');
    expect(result.text.toLowerCase()).not.toContain('auction');
  });

  it('still sends only the Carfax link when the customer asks for the Carfax', () => {
    const result = guardCustomerOutboundText(
      'Here is the Carfax: https://www.carfax.com/vehicle/1HGCM82633A004352.',
      {
        customerText: 'Can you send me the Carfax?',
        carfaxLink: 'https://www.carfax.com/vehicle/1HGCM82633A004352',
      },
    );
    expect(result.text).toBe('https://www.carfax.com/vehicle/1HGCM82633A004352');
  });

  it('leaves the draft alone when the flag is off', () => {
    process.env.AI_BLOCK_AUCTION_INFO = 'off';
    const draft = "I'll send you the full PDF of our auction report.";
    expect(guardAuctionReportOffer(draft)).toEqual({
      action: 'send',
      text: draft,
      withheldDetails: [],
      reasons: [],
    });
  });

  it('puts the auction-information rule in the SMS, email, follow-up, and staff-draft prompts', () => {
    expect(salesRepPersonaLines().join('\n')).toContain(AUCTION_REPORT_PROMPT_RULE);
    const source = read('services/aiAgent.service.ts');
    expect(source.split('Never promise or share any auction information with a customer').length - 1).toBeGreaterThanOrEqual(4);
    expect(read('services/aiAgentDraft.service.ts')).toContain('guardAuctionReportOffer');
    expect(read('services/aiShadowDraft.service.ts')).toContain('guardAuctionReportOffer');
    expect(read('services/communication.service.ts')).toContain('guardCustomerOutboundText');
  });
});
