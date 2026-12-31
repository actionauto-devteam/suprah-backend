import {
  dealQualifiesForDcContractedAlert,
  isDcContractedOrFunded,
  matchDcContractedAlert,
  type DcClosedDealRow,
} from '../../src/services/dealDesk/dcContractedAlert';
import { dcContractedAlertEnabled } from '../../src/services/dealDesk/flags';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';

const row = (over: Partial<DcClosedDealRow> = {}): DcClosedDealRow => ({
  dealId: '919438',
  vin: '4T1B11HK5KU123456',
  stockNumber: 'L24001',
  dealStatusText: 'Contracted',
  dealTypeText: 'Finance',
  dealDate: new Date('2026-12-21T00:00:00Z'),
  dealDateText: '12/21/2026',
  lienHolderName: 'MACU',
  ...over,
});

const deal = (over: Record<string, unknown> = {}) => ({
  _id: 'd1',
  dealNumber: 381,
  stage: 'structured',
  vehicle: { vin: '4T1B11HK5KU123456', stockNumber: 'L24001' },
  customer: { firstName: 'Test', lastName: 'Buyer' },
  ...over,
});

describe('DealersCloud contracted alert matching', () => {
  it('flags a Structured deal whose VIN is Contracted in DealersCloud (#381 / DC #919438)', () => {
    const alert = matchDcContractedAlert(deal(), [row()]);
    expect(alert).toMatchObject({
      contracted: true,
      dcDealNumber: '919438',
      status: 'Contracted',
      date: '12/21/2026',
      lender: 'MACU',
      matchedBy: 'vin',
    });
    expect(alert?.message).toBe('Contracted in DealersCloud #919438 on 12/21/2026, update this deal');
  });

  it('matches drafts and every open stage, but not signed, funded, cancelled or dead deals', () => {
    for (const stage of ['draft', 'submitted', 'picked_up', 'processing', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'working', 'in_fi', 'follow_up']) {
      expect(dealQualifiesForDcContractedAlert({ stage })).toBe(true);
    }
    for (const stage of ['signed', 'funded', 'cancelled']) {
      expect(matchDcContractedAlert(deal({ stage }), [row()])).toBeNull();
    }
    expect(matchDcContractedAlert(deal({ dead: { at: new Date() } }), [row()])).toBeNull();
  });

  it('treats Funded in DealersCloud as contracted and says Funded', () => {
    const alert = matchDcContractedAlert(deal(), [row({ dealStatusText: 'Funded' })]);
    expect(alert?.message).toBe('Funded in DealersCloud #919438 on 12/21/2026, update this deal');
  });

  it('ignores Working, Prospect, Cancelled, wholesale and internal DealersCloud rows', () => {
    expect(isDcContractedOrFunded(row({ dealStatusText: 'Working' }))).toBe(false);
    expect(isDcContractedOrFunded(row({ dealStatusText: 'Prospect' }))).toBe(false);
    expect(isDcContractedOrFunded(row({ dealStatusText: 'Cancelled' }))).toBe(false);
    expect(isDcContractedOrFunded(row({ dealTypeText: 'Wholesale' }))).toBe(false);
    expect(isDcContractedOrFunded(row({ dealTypeText: 'Internal' }))).toBe(false);
    expect(matchDcContractedAlert(deal(), [row({ dealStatusText: 'Cancelled' }), row({ dealStatusText: 'Working' })])).toBeNull();
  });

  it('uses a manual status override when one is set', () => {
    expect(isDcContractedOrFunded(row({ dealStatusText: 'Contracted', effectiveDealStatus: 'Cancelled' }))).toBe(false);
    expect(isDcContractedOrFunded(row({ dealStatusText: 'Working', effectiveDealStatus: 'Contracted' }))).toBe(true);
  });

  it('matches by the typed DC deal # first', () => {
    const alert = matchDcContractedAlert(
      deal({ dcDealNumber: 919708, vehicle: { vin: '', stockNumber: '' } }),
      [row({ dealId: '919708', vin: 'OTHERVIN0000000001' })],
    );
    expect(alert?.matchedBy).toBe('dcDealNumber');
    expect(alert?.dcDealNumber).toBe('919708');
  });

  it('does not trust a DC deal # or stock match when the VINs differ', () => {
    const byNumber = matchDcContractedAlert(
      deal({ dcDealNumber: 919708, vehicle: { vin: '4T1B11HK5KU123456', stockNumber: '' } }),
      [row({ dealId: '919708', vin: '1HGCM82633A004352', stockNumber: 'L99999' })],
    );
    expect(byNumber).toBeNull();
    const byStock = matchDcContractedAlert(
      deal({ vehicle: { vin: '4T1B11HK5KU123456', stockNumber: 'L24001' } }),
      [row({ vin: '1HGCM82633A004352', stockNumber: 'L24001' })],
    );
    expect(byStock).toBeNull();
  });

  it('falls back to stock number when the deal has no VIN', () => {
    const alert = matchDcContractedAlert(deal({ vehicle: { stockNumber: 'l24001' } }), [row({ vin: null })]);
    expect(alert?.matchedBy).toBe('stock');
  });

  it('picks the newest DealersCloud deal when several match', () => {
    const alert = matchDcContractedAlert(deal(), [
      row({ dealId: '919000', dealDate: new Date('2026-11-02T00:00:00Z'), dealDateText: '11/2/2026' }),
      row({ dealId: '919678', dealDate: new Date('2026-12-22T00:00:00Z'), dealDateText: '12/22/2026' }),
    ]);
    expect(alert?.dcDealNumber).toBe('919678');
  });

  it('leaves out the date when DealersCloud has none', () => {
    const alert = matchDcContractedAlert(deal(), [row({ dealDate: null, dealDateText: null })]);
    expect(alert?.message).toBe('Contracted in DealersCloud #919438, update this deal');
  });
});

describe('DealersCloud contracted alert payload', () => {
  const prev = process.env.DEAL_DESK_DC_CONTRACTED_ALERT;
  afterEach(() => {
    if (prev === undefined) delete process.env.DEAL_DESK_DC_CONTRACTED_ALERT;
    else process.env.DEAL_DESK_DC_CONTRACTED_ALERT = prev;
  });

  it('is on unless DEAL_DESK_DC_CONTRACTED_ALERT is false', () => {
    delete process.env.DEAL_DESK_DC_CONTRACTED_ALERT;
    expect(dcContractedAlertEnabled()).toBe(true);
    process.env.DEAL_DESK_DC_CONTRACTED_ALERT = 'false';
    expect(dcContractedAlertEnabled()).toBe(false);
  });

  it('adds dcContractedAlert to summaries and details only once attached', () => {
    delete process.env.DEAL_DESK_DC_CONTRACTED_ALERT;
    const alert = matchDcContractedAlert(deal(), [row()]);
    expect(toDealSummary(deal())).not.toHaveProperty('dcContractedAlert');
    expect(toDealSummary({ ...deal(), dcContractedAlert: alert }).dcContractedAlert).toEqual(alert);
    expect(toDealSummary({ ...deal(), dcContractedAlert: null }).dcContractedAlert).toBeNull();
    expect(toDealDetail({ ...deal(), dcContractedAlert: alert }).dcContractedAlert).toEqual(alert);
  });

  it('omits dcContractedAlert when the flag is off', () => {
    process.env.DEAL_DESK_DC_CONTRACTED_ALERT = 'false';
    const alert = matchDcContractedAlert(deal(), [row()]);
    expect(toDealSummary({ ...deal(), dcContractedAlert: alert })).not.toHaveProperty('dcContractedAlert');
    expect(toDealDetail({ ...deal(), dcContractedAlert: alert })).not.toHaveProperty('dcContractedAlert');
  });
});
