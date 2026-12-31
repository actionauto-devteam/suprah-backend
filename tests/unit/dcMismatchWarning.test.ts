import {
  dealQualifiesForDcMismatch,
  matchDcMismatchWarning,
  type DcMismatchRow,
} from '../../src/services/dealDesk/dcMismatchWarning';
import { dcMismatchWarnEnabled } from '../../src/services/dealDesk/flags';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';
import { dealCountsAsSold, pickCanonicalSoldDeal } from '../../src/services/dealDesk/vehicleSoldGuard';

const dc = (over: Partial<DcMismatchRow> = {}): DcMismatchRow => ({
  dealId: '900343',
  vin: 'KM8R54HE0LU000001',
  stockNumber: 'L22948',
  make: 'Hyundai',
  vehicleModel: 'Palisade',
  dealStatusText: 'Contracted',
  dealTypeText: 'Finance',
  dealDate: new Date('2026-12-20T00:00:00Z'),
  lienHolderName: 'MACU',
  customerName: 'Miguel Reales',
  ...over,
});

const deal343 = (over: Record<string, unknown> = {}) => ({
  _id: 'd343',
  dealNumber: 343,
  stage: 'signed',
  fourSquare: { purchaseType: 'cash' },
  vehicle: { vin: '2C4RC1BG0LR000343', stockNumber: 'L23567', make: 'Chrysler', model: 'Pacifica' },
  customer: { firstName: 'Miguel', lastName: 'Reales' },
  ...over,
});

const deal421 = (over: Record<string, unknown> = {}) => ({
  _id: 'd421',
  dealNumber: 421,
  stage: 'structured',
  fourSquare: { purchaseType: 'cash' },
  vehicle: { stockNumber: 'M22859', make: 'Mazda', model: 'CX-5' },
  customer: { firstName: 'Andrew', lastName: 'Chipponeri' },
  ...over,
});

describe('DealersCloud mismatch warning', () => {
  const prev = process.env.DEAL_DESK_DC_MISMATCH_WARN;
  afterEach(() => {
    if (prev == null) delete process.env.DEAL_DESK_DC_MISMATCH_WARN;
    else process.env.DEAL_DESK_DC_MISMATCH_WARN = prev;
  });

  it('defaults the flag on', () => {
    delete process.env.DEAL_DESK_DC_MISMATCH_WARN;
    expect(dcMismatchWarnEnabled()).toBe(true);
    process.env.DEAL_DESK_DC_MISMATCH_WARN = 'false';
    expect(dcMismatchWarnEnabled()).toBe(false);
  });

  it('does not match a #343-shaped production row that has no buyer name, DC deal #, shared VIN, or shared stock', () => {
    const warning = matchDcMismatchWarning(deal343({ dcDealNumber: null }), [dc({ customerName: null, buyerName: null })]);
    expect(warning).toBeNull();
  });

  it('matches a Last, First buyer name on a Structured deal even when the contract date is old', () => {
    const warning = matchDcMismatchWarning(
      deal421({ stage: 'structured', createdAt: new Date('2026-08-01T00:00:00Z') }),
      [dc({
        dealId: '900421',
        stockNumber: 'M23410',
        vehicleModel: 'CX-30',
        lienHolderName: 'UCCU',
        customerName: null,
        buyerName: 'Chipponeri, Andrew',
        dealDate: new Date('2026-12-20T00:00:00Z'),
      })],
    );
    expect(warning?.matchedBy).toBe('customerName');
    expect(warning?.message).toContain('M23410');
    expect(warning?.canReleaseHeldCar).toBe(false);
  });

  it('matches a #343-shaped row once the closed-deal sync has stored the buyer name', () => {
    const warning = matchDcMismatchWarning(
      deal343({ dcDealNumber: null, timestamps: { signedAt: new Date('2026-12-20T00:00:00Z') } }),
      [dc({ customerName: null, buyerName: 'Miguel Reales' })],
    );
    expect(warning?.matchedBy).toBe('customerName');
    expect(warning?.message).toBe('DealersCloud shows Palisade L22948 financed with MACU; desk shows cash on Pacifica L23567.');
  });

  it('matches #343 by DealersCloud Deal ID 920784 even when stock and VIN differ', () => {
    const warning = matchDcMismatchWarning(
      deal343({ dcDealNumber: 920784, customer: { firstName: 'Miguel', lastName: 'Reales' } }),
      [dc({ dealId: '920784', customerName: null, buyerName: null, stockNumber: 'L22948', vehicleModel: 'Palisade', lienHolderName: 'MACU' })],
    );
    expect(warning?.matchedBy).toBe('dcDealNumber');
    expect(warning?.message).toContain('L22948');
    expect(warning?.canReleaseHeldCar).toBe(true);
  });

  it('reads the DealersCloud deal # from the handoff when the signed field is empty', () => {
    const { dcDealNumberOf } = require('../../src/services/dealDesk/dcMismatchWarning');
    expect(dcDealNumberOf({ dcHandoff: { dcDealId: '920079' } })).toBe('920079');
    expect(dcDealNumberOf({ dcHandoff: { dcUrl: 'https://actionauto.autodealerscloud.com/sales/deal/edit/920079' } })).toBe('920079');
  });

  it('matches #343 by the DealersCloud deal # recorded when the deal was marked signed', () => {
    const warning = matchDcMismatchWarning(deal343({ dcDealNumber: 900343 }), [dc({ customerName: null, buyerName: null })]);
    expect(warning?.matchedBy).toBe('dcDealNumber');
    expect(warning?.canReleaseHeldCar).toBe(true);
  });

  it('warns on #343 when DealersCloud sold a different car, financed, than the signed cash deal', () => {
    const warning = matchDcMismatchWarning(deal343(), [dc()]);
    expect(warning).toMatchObject({
      mismatch: true,
      label: 'DealersCloud mismatch',
      matchedBy: 'customerName',
      differentCar: true,
      canReleaseHeldCar: true,
      dcStockNumber: 'L22948',
      deskStockNumber: 'L23567',
      dcLender: 'MACU',
    });
    expect(warning?.message).toBe('DealersCloud shows Palisade L22948 financed with MACU; desk shows cash on Pacifica L23567.');
  });

  it('warns on #421 while the desk deal is still Structured, and does not offer a hold release yet', () => {
    const warning = matchDcMismatchWarning(deal421(), [
      dc({
        dealId: '900421',
        vin: null,
        stockNumber: 'M23410',
        make: 'Mazda',
        vehicleModel: 'CX-30',
        lienHolderName: 'UCCU',
        customerName: 'Andrew Chipponeri',
      }),
    ]);
    expect(warning?.message).toBe('DealersCloud shows CX-30 M23410 financed with UCCU; desk shows cash on CX-5 M22859.');
    expect(warning?.differentCar).toBe(true);
    expect(warning?.canReleaseHeldCar).toBe(false);
    expect(warning?.matchedBy).toBe('customerName');
  });

  it('matches a signed deal by the DealersCloud deal # even when the VIN differs', () => {
    const warning = matchDcMismatchWarning(deal343({ dcDealNumber: 900343, customer: { firstName: 'Other', lastName: 'Person' } }), [
      dc({ customerName: null }),
    ]);
    expect(warning?.matchedBy).toBe('dcDealNumber');
    expect(warning?.differentCar).toBe(true);
  });

  it('matches customer name and VIN together', () => {
    const warning = matchDcMismatchWarning(
      deal343({ vehicle: { vin: 'KM8R54HE0LU000001', stockNumber: 'L23567', model: 'Pacifica' } }),
      [dc({ stockNumber: 'L22948' })],
    );
    expect(warning?.matchedBy).toBe('customerVin');
  });

  it('finds the contracted car through another desk deal for the same customer when the closed-deal row has no name', () => {
    const warning = matchDcMismatchWarning(deal343(), [dc({ customerName: null })], [
      {
        _id: 'd512',
        customer: { firstName: 'Miguel', lastName: 'Reales' },
        vehicle: { vin: 'KM8R54HE0LU000001', stockNumber: 'L22948' },
      },
    ]);
    expect(warning?.matchedBy).toBe('customerDeal');
    expect(warning?.message).toContain('Palisade L22948');
  });

  it('stays quiet when stock, cash or finance, and lender agree', () => {
    const warning = matchDcMismatchWarning(
      deal343({
        fourSquare: { purchaseType: 'finance' },
        selectedLender: { name: 'Mountain America Credit Union' },
        vehicle: { vin: 'KM8R54HE0LU000001', stockNumber: 'L22948', model: 'Palisade' },
      }),
      [dc()],
    );
    expect(warning).toBeNull();
  });

  it('warns when the same car is financed with a different lender', () => {
    const warning = matchDcMismatchWarning(
      deal343({
        fourSquare: { purchaseType: 'finance' },
        selectedLender: { name: 'UCCU' },
        vehicle: { vin: 'KM8R54HE0LU000001', stockNumber: 'L22948', model: 'Palisade' },
      }),
      [dc()],
    );
    expect(warning?.differentCar).toBe(false);
    expect(warning?.canReleaseHeldCar).toBe(false);
    expect(warning?.message).toContain('financed with MACU');
    expect(warning?.message).toContain('financed with UCCU');
  });

  it('covers open and signed deals, and skips funded, cancelled, and dead deals', () => {
    for (const stage of ['draft', 'structured', 'in_fi', 'follow_up', 'signed']) {
      expect(dealQualifiesForDcMismatch({ stage })).toBe(true);
    }
    expect(dealQualifiesForDcMismatch({ stage: 'funded' })).toBe(true);
    expect(matchDcMismatchWarning(deal343({ stage: 'cancelled' }), [dc()])).toBeNull();
    expect(matchDcMismatchWarning(deal343({ dead: { at: new Date() } }), [dc()])).toBeNull();
  });

  it('hides the release action after the hold was released', () => {
    const warning = matchDcMismatchWarning(deal343({ heldCarReleased: { at: new Date() } }), [dc()]);
    expect(warning?.heldCarReleased).toBe(true);
    expect(warning?.canReleaseHeldCar).toBe(false);
  });

  it('puts the warning on the queue summary and the deal detail', () => {
    const warning = matchDcMismatchWarning(deal343(), [dc()]);
    const summary = toDealSummary({ ...deal343(), dcMismatchWarning: warning, customer: { firstName: 'Miguel', lastName: 'Reales' } });
    expect(summary.dcMismatchWarning?.message).toContain('Palisade L22948');
    const detail = toDealDetail({ ...deal343(), dcMismatchWarning: warning, customer: { firstName: 'Miguel', lastName: 'Reales' } });
    expect(detail.dcMismatchWarning?.canReleaseHeldCar).toBe(true);
  });

  it('stops a released signed deal from holding its stock', () => {
    const released = { _id: 'd343', stage: 'signed', dealNumber: 343, heldCarReleased: { at: new Date() } };
    const other = { _id: 'd400', stage: 'signed', dealNumber: 400 };
    expect(dealCountsAsSold(released)).toBe(false);
    expect(dealCountsAsSold(other)).toBe(true);
    expect(pickCanonicalSoldDeal([released, other])?._id).toBe('d400');
  });
});
