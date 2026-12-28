import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import { LEAD_STATUS_CATEGORIES } from '../constants/leadStatus';
import { orgIdVariants } from '../utils/crmStaff';

export const SOLD_GROUP: string[] = LEAD_STATUS_CATEGORIES.Sold;

const isSoldGroup = (status: unknown): boolean => SOLD_GROUP.includes(String(status ?? ''));

const leadIdOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

const creditFromLead = (now: Date) => [
  {
    $set: {
      soldCredit: {
        sellerId: { $ifNull: ['$assignedTo', null] },
        partnerId: {
          $cond: [
            { $and: [{ $ne: [{ $ifNull: ['$splitRep.userId', null] }, null] }, { $ne: ['$splitRep.userId', '$assignedTo'] }] },
            '$splitRep.userId',
            null,
          ],
        },
        savedAt: now,
      },
    },
  },
];

export function entersSoldGroup(from: unknown, to: unknown): boolean {
  return !isSoldGroup(from) && isSoldGroup(to);
}

export async function saveSoldCredit(orgId: string, leadId: unknown, now: Date = new Date()): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  await Lead.updateOne(
    { _id: id, organizationId: { $in: orgIdVariants(orgId) }, status: { $in: SOLD_GROUP } },
    creditFromLead(now),
    { timestamps: false },
  );
}

export async function ensureSoldCreditSaved(orgId: string, leadId: unknown, now: Date = new Date()): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  await Lead.updateOne(
    {
      _id: id,
      organizationId: { $in: orgIdVariants(orgId) },
      soldCredit: { $exists: false },
      $or: [{ status: { $in: SOLD_GROUP } }, { 'statusHistory.to': { $in: SOLD_GROUP } }],
    },
    creditFromLead(now),
    { timestamps: false },
  );
}

export async function saveEmptySoldCreditIfSoldBefore(orgId: string, lead: any, now: Date = new Date()): Promise<void> {
  if (!lead || lead.soldCredit) return;
  const history = Array.isArray(lead.statusHistory) ? lead.statusHistory : [];
  if (!history.some((entry: any) => isSoldGroup(entry?.to))) return;
  const id = leadIdOf(lead._id);
  if (!id) return;
  await Lead.updateOne(
    { _id: id, organizationId: { $in: orgIdVariants(orgId) }, soldCredit: { $exists: false } },
    { $set: { soldCredit: { sellerId: null, partnerId: null, savedAt: now } } },
    { timestamps: false },
  );
}

export async function setSoldCreditPartner(orgId: string, leadId: unknown, partnerId: mongoose.Types.ObjectId | null): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  const filter = { _id: id, organizationId: { $in: orgIdVariants(orgId) }, status: { $in: SOLD_GROUP }, soldCredit: { $exists: true } };
  if (!partnerId) {
    await Lead.updateOne(filter, { $set: { 'soldCredit.partnerId': null } }, { timestamps: false });
    return;
  }
  await Lead.updateOne(
    filter,
    [
      {
        $set: {
          'soldCredit.partnerId': { $literal: partnerId },
          'soldCredit.sellerId': { $ifNull: ['$soldCredit.sellerId', { $ifNull: ['$assignedTo', null] }] },
        },
      },
    ],
    { timestamps: false },
  );
}
