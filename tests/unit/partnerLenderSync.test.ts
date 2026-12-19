import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { findStoredPartner, planPartnerSync } from '../../src/services/dealDesk/partnerLenderSync';
import { manualMoveBackActive } from '../../src/services/dealDesk/autoAdvanceHolds';
import { readyMessage } from '../../src/services/dealDesk/autoAdvanceDecision';

const productionNineteen = PARTNER_LENDERS
  .filter((lender) => lender.partnerKey !== 'uccu' && lender.partnerKey !== 'hercules-ffcu')
  .map((lender, index) => ({
    _id: `id-${index}`,
    name: lender.partnerKey === 'elko-fcu' ? 'Elko Federal Credit Union' : lender.name,
    partnerKey: lender.partnerKey,
    active: true,
    effectiveDate: '2026-01-01',
    states: lender.partnerKey === 'elko-fcu' ? ['NV'] : undefined,
  }));

describe('partner sheet sync', () => {
  test('a 19-lender org list inserts UCCU and Hercules and updates the stored sheets', () => {
    expect(productionNineteen).toHaveLength(19);
    const plan = planPartnerSync(productionNineteen);
    expect(plan.find((row) => row.partnerKey === 'uccu')).toMatchObject({ action: 'insert' });
    expect(plan.find((row) => row.partnerKey === 'hercules-ffcu')).toMatchObject({ action: 'insert' });
    expect(plan.filter((row) => row.action === 'update')).toHaveLength(19);
    expect(plan.some((row) => row.action === 'insert' && row.partnerKey !== 'uccu' && row.partnerKey !== 'hercules-ffcu')).toBe(false);
  });

  test('Utah Community Credit Union and EFCU match the existing records', () => {
    const uccu = PARTNER_LENDERS.find((lender) => lender.partnerKey === 'uccu')!;
    const elko = PARTNER_LENDERS.find((lender) => lender.partnerKey === 'elko-fcu')!;
    expect(findStoredPartner(uccu, [{ _id: 'u', name: 'Utah Community Credit Union' }])?._id).toBe('u');
    expect(findStoredPartner(elko, [{ _id: 'e', name: 'EFCU' }])?._id).toBe('e');
    expect(findStoredPartner(uccu, [{ _id: 'x', name: 'Eastern Utah Community Credit Union', partnerKey: 'eastern-utah-ccu' }])).toBeUndefined();
  });

  test('a Settings edit newer than the sheet is kept, and a hand-added lender is not planned for deletion', () => {
    const stored = [
      ...productionNineteen,
      { _id: 'hand', name: 'Local Credit Union', active: true },
      { _id: 'edited', name: 'UCCU', partnerKey: 'uccu', manualEditedAt: '2026-12-19T18:00:00Z' },
    ];
    const plan = planPartnerSync(stored);
    expect(plan.find((row) => row.partnerKey === 'uccu')).toMatchObject({ action: 'keep', matchId: 'edited' });
    expect(plan.some((row) => row.matchId === 'hand')).toBe(false);
  });
});

describe('manual send-back and system labels', () => {
  test('a send-back stays held after the deal data changes', () => {
    const deal = {
      stage: 'picked_up',
      autoAdvance: { manualMoveBack: { at: new Date(), from: 'structured', to: 'picked_up', materialFingerprint: 'old' } },
      documents: [{ kind: 'other', name: 'new.pdf' }],
    };
    expect(manualMoveBackActive(deal)).toBe(true);
  });

  test('the ready notice is labeled as a system message', () => {
    expect(readyMessage({ dealNumber: 7, customerName: 'Dana', lenderName: 'UCCU' })).toMatch(/^System:/);
  });
});
