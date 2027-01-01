import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import Appointment from '../models/Appointment.model';
import { NON_CUSTOMER_LEAD_STATUSES, countedLeadFilter } from '../constants/leadStatus';
import { isGenuineDemoLead } from '../constants/leadSource';

const APPOINTMENT_SET = 'Appointment Set';
const NOT_APPOINTMENTS = ['event', 'task', 'reminder'];

export interface LeadStatusChanges {
  leads: number;
  byStatus: Record<string, number>;
}

type MovedRow = { source?: string | null; phone?: string | null; moved?: unknown[] };

export async function buildLeadStatusChanges(orgId: string, from: Date, to: Date): Promise<LeadStatusChanges> {
  if (!mongoose.isValidObjectId(orgId)) return { leads: 0, byStatus: {} };

  const bookedIds: unknown[] = await Appointment.distinct('leadId', {
    organizationId: String(orgId),
    createdAt: { $gte: from, $lte: to },
    entryType: { $nin: NOT_APPOINTMENTS },
    leadId: { $ne: null },
  });
  const booked = bookedIds
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(String(id)));

  const rows: MovedRow[] = await Lead.aggregate([
    {
      $match: {
        organizationId: new mongoose.Types.ObjectId(orgId),
        ...countedLeadFilter(),
        $or: [
          { statusHistory: { $elemMatch: { changedAt: { $gte: from, $lte: to } } } },
          { _id: { $in: booked } },
        ],
      },
    },
    {
      $project: {
        _id: 0,
        source: 1,
        phone: 1,
        moved: {
          $setUnion: [
            {
              $map: {
                input: {
                  $filter: {
                    input: { $ifNull: ['$statusHistory', []] },
                    as: 'entry',
                    cond: {
                      $and: [
                        { $gte: ['$$entry.changedAt', from] },
                        { $lte: ['$$entry.changedAt', to] },
                        { $not: [{ $in: ['$$entry.to', NON_CUSTOMER_LEAD_STATUSES] }] },
                        { $ne: ['$$entry.to', '$$entry.from'] },
                      ],
                    },
                  },
                },
                as: 'entry',
                in: '$$entry.to',
              },
            },
            { $cond: [{ $in: ['$_id', booked] }, [APPOINTMENT_SET], []] },
          ],
        },
      },
    },
  ]);

  const byStatus: Record<string, number> = {};
  let leads = 0;
  for (const row of rows) {
    if (isGenuineDemoLead(row.source, row.phone)) continue;
    const statuses = (Array.isArray(row.moved) ? row.moved : []).filter(
      (status): status is string => typeof status === 'string' && status.trim().length > 0,
    );
    if (statuses.length === 0) continue;
    leads += 1;
    for (const status of statuses) byStatus[status] = (byStatus[status] || 0) + 1;
  }

  return { leads, byStatus };
}
