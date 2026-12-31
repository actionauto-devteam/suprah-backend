import mongoose from 'mongoose';
import Appointment from '../../models/Appointment.model';
import Lead from '../../models/lead.model';
import DealersCloudApptSyncLock from '../../models/DealersCloudApptSyncLock.model';
import DealersCloudApptSyncRun from '../../models/DealersCloudApptSyncRun.model';
import { orgIdVariants } from '../../utils/crmStaff';
import { hashSyncedFields } from './hash';
import { addMinutesUtc, toUtcIsoMinute } from './timezone';
import type { ApplySuprahStore, ImportedAppointmentWrite } from './applySuprah';
import type { OverlapLock } from './overlapLock';
import type { LeadLink, StaffMapping, SuprahAppointmentSnapshot } from './types';
import type { DealersCloudApptSyncMode } from '../../models/DealersCloudApptSyncRun.model';

const LOCK_KEY = 'dealerscloud-appt-sync';
const LOCK_TTL_MS = 50 * 60 * 1000;

export function createMongoOverlapLock(): OverlapLock {
  return {
    async acquire(owner: string) {
      const now = new Date();
      await DealersCloudApptSyncLock.deleteMany({ key: LOCK_KEY, expiresAt: { $lte: now } });
      try {
        await DealersCloudApptSyncLock.create({
          key: LOCK_KEY,
          owner,
          acquiredAt: now,
          expiresAt: new Date(now.getTime() + LOCK_TTL_MS),
        });
        return true;
      } catch (err: any) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },
    async release(owner: string) {
      await DealersCloudApptSyncLock.deleteOne({ key: LOCK_KEY, owner });
    },
    isHeld() {
      return false;
    },
  };
}

function salespersonKey(appointment: {
  salesperson?: { userId?: unknown; crmUserId?: unknown } | null;
  externalRefs?: { dealersCloud?: { attendeeId?: string } };
}): string {
  return String(
    appointment.salesperson?.userId
    || appointment.salesperson?.crmUserId
    || appointment.externalRefs?.dealersCloud?.attendeeId
    || '',
  );
}

export async function loadSuprahSnapshots(organizationId: string): Promise<SuprahAppointmentSnapshot[]> {
  const rows = await Appointment.find({
    organizationId,
    entryType: 'appointment',
  }).lean();

  const leadIds = rows.map((row) => row.leadId).filter(Boolean);
  const leads = leadIds.length
    ? await Lead.find({ _id: { $in: leadIds }, organizationId: { $in: orgIdVariants(organizationId) } })
      .select('externalRefs firstName lastName email phone')
      .lean()
    : [];
  const leadById = new Map(leads.map((lead) => [String(lead._id), lead]));

  return rows.map((row) => {
    const lead = row.leadId ? leadById.get(String(row.leadId)) : undefined;
    const start = new Date(row.startTime);
    const end = row.endTime ? new Date(row.endTime) : addMinutesUtc(start);
    return {
      id: String(row._id),
      leadId: row.leadId ? String(row.leadId) : null,
      dcLeadId: row.externalRefs?.dealersCloud?.leadId || lead?.externalRefs?.dealersCloud?.id || null,
      dcTaskId: row.externalRefs?.dealersCloud?.id || null,
      dcCustomerId: row.externalRefs?.dealersCloud?.customerId || null,
      dcAttendeeId: row.externalRefs?.dealersCloud?.attendeeId || null,
      fields: {
        title: row.title || '',
        startTimeUtc: toUtcIsoMinute(start),
        endTimeUtc: toUtcIsoMinute(end),
        status: row.status,
        location: row.location || '',
        description: row.description || '',
        salespersonKey: salespersonKey(row),
      },
      lastSyncedSuprahHash: row.dealersCloudSync?.lastSyncedSuprahHash || null,
      lastSyncedDcHash: row.dealersCloudSync?.lastSyncedDcHash || null,
      customerMessagesOff: Boolean(row.customerMessagesOff),
    };
  });
}

export async function loadLeadLinks(organizationId: string): Promise<Record<string, LeadLink>> {
  const leads = await Lead.find({
    organizationId: { $in: orgIdVariants(organizationId) },
    'externalRefs.dealersCloud.id': { $type: 'string' },
  }).select('externalRefs firstName lastName email phone').lean();

  const out: Record<string, LeadLink> = {};
  for (const lead of leads) {
    const dcLeadId = String(lead.externalRefs?.dealersCloud?.id || '').trim();
    if (!dcLeadId) continue;
    out[dcLeadId] = {
      leadId: String(lead._id),
      dcLeadId,
      firstName: lead.firstName,
      lastName: lead.lastName,
      email: lead.email,
      phone: lead.phone,
    };
  }
  return out;
}

function toCreateDoc(write: ImportedAppointmentWrite) {
  const actor = new mongoose.Types.ObjectId(write.actorUserId);
  return {
    title: write.title,
    description: write.description,
    startTime: write.startTime,
    endTime: write.endTime,
    location: write.location,
    type: 'in-person',
    status: write.status,
    entryType: 'appointment',
    organizationId: write.organizationId,
    createdBy: actor,
    createdByModel: 'User',
    participants: [actor],
    participantModel: 'User',
    leadId: write.leadId ? new mongoose.Types.ObjectId(write.leadId) : undefined,
    customerMessagesOff: true,
    customerBooking: write.customerBooking,
    salesperson: write.salesperson
      ? {
        userId: new mongoose.Types.ObjectId(write.salesperson.userId),
        crmUserId: write.salesperson.crmUserId ? new mongoose.Types.ObjectId(write.salesperson.crmUserId) : null,
        name: write.salesperson.name,
      }
      : null,
    reminderSent: false,
    syncedWithGoogleCalendar: false,
    externalRefs: write.externalRefs,
    dealersCloudSync: write.dealersCloudSync,
  };
}

export function createMongoApplyStore(): ApplySuprahStore {
  return {
    async createImportedAppointment(write) {
      const created = await Appointment.create(toCreateDoc(write));
      return { id: String(created._id) };
    },
    async updateAppointmentFromDc(id, write) {
      await Appointment.updateOne(
        { _id: id, organizationId: write.organizationId },
        {
          $set: {
            title: write.title,
            description: write.description,
            startTime: write.startTime,
            endTime: write.endTime,
            location: write.location,
            status: write.status,
            customerMessagesOff: true,
            salesperson: write.salesperson
              ? {
                userId: new mongoose.Types.ObjectId(write.salesperson.userId),
                crmUserId: write.salesperson.crmUserId ? new mongoose.Types.ObjectId(write.salesperson.crmUserId) : null,
                name: write.salesperson.name,
              }
              : null,
            externalRefs: write.externalRefs,
            dealersCloudSync: write.dealersCloudSync,
          },
        },
      );
    },
    async linkAppointment(id, dcTaskId, hashes) {
      await Appointment.updateOne(
        { _id: id },
        {
          $set: {
            'externalRefs.dealersCloud.id': dcTaskId,
            'dealersCloudSync.lastSyncedAt': new Date(),
            'dealersCloudSync.lastSyncedSuprahHash': hashes.suprah,
            'dealersCloudSync.lastSyncedDcHash': hashes.dc,
            'dealersCloudSync.lastDirection': 'linked',
            'dealersCloudSync.lastError': null,
          },
        },
      );
    },
    async markSynced(id, hashes) {
      await Appointment.updateOne(
        { _id: id },
        {
          $set: {
            'dealersCloudSync.lastSyncedAt': new Date(),
            'dealersCloudSync.lastSyncedSuprahHash': hashes.suprah,
            'dealersCloudSync.lastSyncedDcHash': hashes.dc,
            'dealersCloudSync.lastDirection': hashes.direction,
            'dealersCloudSync.lastError': null,
          },
        },
      );
    },
  };
}

export async function recordSyncRun(input: {
  organizationId: string;
  mode: DealersCloudApptSyncMode;
  writeEnabled: boolean;
  status: 'running' | 'completed' | 'failed' | 'skipped_overlap';
  counts?: Record<string, number>;
  warnings?: string[];
  errors?: string[];
  notes?: string[];
  runId?: string;
}): Promise<string> {
  if (input.runId) {
    await DealersCloudApptSyncRun.updateOne(
      { _id: input.runId },
      {
        $set: {
          status: input.status,
          finishedAt: new Date(),
          counts: input.counts,
          warnings: input.warnings ?? [],
          runErrors: input.errors ?? [],
          notes: input.notes ?? [],
        },
      },
    );
    return input.runId;
  }
  const created = await DealersCloudApptSyncRun.create({
    organizationId: input.organizationId,
    mode: input.mode,
    status: input.status,
    writeEnabled: input.writeEnabled,
    startedAt: new Date(),
    counts: input.counts ?? {},
    warnings: input.warnings ?? [],
    runErrors: input.errors ?? [],
    notes: input.notes ?? [],
  });
  return String(created._id);
}

export async function markSuprahQueuedWrites(
  actions: Array<{ type: string; suprahId?: string | null; fields?: SuprahAppointmentSnapshot['fields'] }>,
): Promise<void> {
  for (const action of actions) {
    if (!action.suprahId || !action.fields) continue;
    if (!['create_dc', 'update_dc', 'cancel_dc'].includes(action.type)) continue;
    const hash = hashSyncedFields(action.fields);
    await Appointment.updateOne(
      { _id: action.suprahId },
      {
        $set: {
          'dealersCloudSync.lastSyncedAt': new Date(),
          'dealersCloudSync.lastSyncedSuprahHash': hash,
          'dealersCloudSync.lastDirection': action.type === 'update_dc' ? 'conflict_suprah_wins' : 'suprah_to_dc',
        },
      },
    );
  }
}

export type { StaffMapping };
