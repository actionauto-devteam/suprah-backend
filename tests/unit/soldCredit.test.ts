import mongoose from 'mongoose';
import { creditOwnerId, leadSoldCreditShares, soldCreditShares } from '../../src/utils/soldCredit';

const SOLD = ['Sold', 'In Finance', 'Online Financing'];
const newId = () => new mongoose.Types.ObjectId();
const seller = newId();
const partner = newId();
const recon = newId();
const online = newId();
const saved = (sellerId: unknown, partnerId: unknown = null) => ({ sellerId, partnerId, savedAt: new Date('2026-12-18T17:00:00Z') });

describe('Phase 129 saved sale credit', () => {
  it('uses the saved credit when the lead has one', () => {
    expect(leadSoldCreditShares({ assignedTo: recon, soldCredit: saved(seller) })).toEqual([{ userId: String(seller), credit: 1 }]);
    expect(leadSoldCreditShares({ assignedTo: recon, splitRep: { userId: online }, soldCredit: saved(seller, partner) })).toEqual([
      { userId: String(seller), credit: 0.5 },
      { userId: String(partner), credit: 0.5 },
    ]);
    expect(leadSoldCreditShares({ assignedTo: recon, soldCredit: saved(seller, seller) })).toEqual([{ userId: String(seller), credit: 1 }]);
    expect(leadSoldCreditShares({ assignedTo: recon, splitRep: { userId: partner }, soldCredit: saved(null) })).toEqual([]);
    expect(leadSoldCreditShares({ assignedTo: recon, soldCredit: saved(null, partner) })).toEqual([]);
  });

  it('falls back to the live sales rep and split when nothing was saved', () => {
    expect(leadSoldCreditShares({ assignedTo: seller })).toEqual([{ userId: String(seller), credit: 1 }]);
    expect(leadSoldCreditShares({ assignedTo: seller, splitRep: { userId: partner } })).toEqual(soldCreditShares(seller, { userId: partner }));
    expect(leadSoldCreditShares({ assignedTo: null })).toEqual([]);
    expect(leadSoldCreditShares(null)).toEqual([]);
    expect(leadSoldCreditShares(undefined)).toEqual([]);
  });

  it('the online rep never gets credit', () => {
    const lead = { assignedTo: seller, onlineRep: online, soldCredit: saved(seller) };
    expect(leadSoldCreditShares(lead).map((share) => share.userId)).not.toContain(String(online));
    expect(leadSoldCreditShares({ assignedTo: null, onlineRep: online })).toEqual([]);
  });

  it('the credit owner is the saved seller only while the lead is in the Sold group', () => {
    expect(creditOwnerId({ status: 'Sold', assignedTo: recon, soldCredit: saved(seller) }, SOLD)).toBe(String(seller));
    expect(creditOwnerId({ status: 'In Finance', assignedTo: recon, soldCredit: saved({ _id: seller }) }, SOLD)).toBe(String(seller));
    expect(creditOwnerId({ status: 'Sold', assignedTo: recon, soldCredit: saved(null) }, SOLD)).toBe('');
    expect(creditOwnerId({ status: 'Working', assignedTo: recon, soldCredit: saved(seller) }, SOLD)).toBe(String(recon));
    expect(creditOwnerId({ status: 'Sold', assignedTo: recon }, SOLD)).toBe(String(recon));
    expect(creditOwnerId({ status: 'Sold', assignedTo: null }, SOLD)).toBe('');
    expect(creditOwnerId(null, SOLD)).toBe('');
  });
});
