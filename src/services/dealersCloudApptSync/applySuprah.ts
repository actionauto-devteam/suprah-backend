/**
 * Applies DealersCloud -> Suprah appointment changes on the Appointment model
 * directly, so import/sync never sends customer SMS or email.
 * Every imported or DC-updated visit is stored with customerMessagesOff: true.
 */
import { hashSyncedFields } from './hash';
import type { LeadLink, StaffMapping, SyncAction } from './types';

export interface ApplySuprahStore {
  createImportedAppointment(input: ImportedAppointmentWrite): Promise<{ id: string }>;
  updateAppointmentFromDc(id: string, input: ImportedAppointmentWrite): Promise<void>;
  linkAppointment(id: string, dcTaskId: string, hashes: { suprah: string; dc: string }): Promise<void>;
  markSynced(id: string, hashes: { suprah: string; dc: string; direction: string }): Promise<void>;
}

export interface ImportedAppointmentWrite {
  organizationId: string;
  actorUserId: string;
  title: string;
  description: string;
  startTime: Date;
  endTime: Date;
  location: string;
  status: string;
  leadId: string | null;
  customerMessagesOff: true;
  customerBooking?: {
    isCustomerBooking: true;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  };
  salesperson: { userId: string; crmUserId?: string | null; name: string } | null;
  externalRefs: {
    dealersCloud: {
      id: string;
      leadId?: string;
      customerId?: string;
      attendeeId?: string;
    };
  };
  dealersCloudSync: {
    lastSyncedAt: Date;
    lastSyncedSuprahHash: string;
    lastSyncedDcHash: string;
    lastDirection: string;
    lastError: null;
  };
}

export interface ApplySuprahContext {
  organizationId: string;
  actorUserId: string;
  leadsByDcId: Record<string, LeadLink>;
  staffByDcAttendeeId: Record<string, StaffMapping>;
  dcByTaskId: Record<string, { customerId: string | null; attendeeId: string | null; leadId: string | null }>;
}

export interface ApplySuprahResult {
  imported: number;
  updated: number;
  linked: number;
  errors: string[];
}

function bookingFromLead(lead: LeadLink | undefined): ImportedAppointmentWrite['customerBooking'] | undefined {
  if (!lead) return undefined;
  const firstName = String(lead.firstName || '').trim() || 'DealersCloud';
  const lastName = String(lead.lastName || '').trim() || 'Import';
  return {
    isCustomerBooking: true,
    firstName,
    lastName,
    email: String(lead.email || '').trim(),
    phone: String(lead.phone || '').trim(),
  };
}

function salespersonFromAction(
  action: SyncAction,
  staffByDcAttendeeId: Record<string, StaffMapping>,
  attendeeId: string | null,
): ImportedAppointmentWrite['salesperson'] {
  const mapped = (attendeeId && staffByDcAttendeeId[attendeeId])
    || Object.values(staffByDcAttendeeId).find((row) => row.userId === action.fields?.salespersonKey);
  if (!mapped) return null;
  return { userId: mapped.userId, crmUserId: mapped.crmUserId ?? null, name: mapped.name };
}

export function buildImportedWrite(
  action: SyncAction,
  ctx: ApplySuprahContext,
): ImportedAppointmentWrite {
  if (!action.fields || !action.dcTaskId) {
    throw new Error('Import/update action is missing fields or DealersCloud task id.');
  }
  const dc = ctx.dcByTaskId[action.dcTaskId] || { customerId: null, attendeeId: null, leadId: action.dcLeadId ?? null };
  const lead = (action.dcLeadId && ctx.leadsByDcId[action.dcLeadId]) || undefined;
  const hash = hashSyncedFields(action.fields);
  return {
    organizationId: ctx.organizationId,
    actorUserId: ctx.actorUserId,
    title: action.fields.title,
    description: action.fields.description,
    startTime: new Date(action.fields.startTimeUtc),
    endTime: new Date(action.fields.endTimeUtc),
    location: action.fields.location,
    status: action.fields.status,
    leadId: action.leadId ?? lead?.leadId ?? null,
    customerMessagesOff: true,
    customerBooking: bookingFromLead(lead),
    salesperson: salespersonFromAction(action, ctx.staffByDcAttendeeId, dc.attendeeId),
    externalRefs: {
      dealersCloud: {
        id: action.dcTaskId,
        leadId: action.dcLeadId || dc.leadId || undefined,
        customerId: dc.customerId || undefined,
        attendeeId: dc.attendeeId || undefined,
      },
    },
    dealersCloudSync: {
      lastSyncedAt: new Date(),
      lastSyncedSuprahHash: hash,
      lastSyncedDcHash: hash,
      lastDirection: action.type === 'import_dc' ? 'dc_to_suprah' : 'dc_to_suprah',
      lastError: null,
    },
  };
}

export async function applySuprahActions(
  actions: SyncAction[],
  store: ApplySuprahStore,
  ctx: ApplySuprahContext,
): Promise<ApplySuprahResult> {
  const result: ApplySuprahResult = { imported: 0, updated: 0, linked: 0, errors: [] };
  for (const action of actions) {
    try {
      if (action.type === 'import_dc') {
        const write = buildImportedWrite(action, ctx);
        if (write.customerMessagesOff !== true) {
          throw new Error('Refusing to import an appointment without customerMessagesOff.');
        }
        await store.createImportedAppointment(write);
        result.imported += 1;
        continue;
      }
      if (action.type === 'update_suprah_from_dc' && action.suprahId) {
        const write = buildImportedWrite(action, ctx);
        await store.updateAppointmentFromDc(action.suprahId, write);
        result.updated += 1;
        continue;
      }
      if (action.type === 'link' && action.suprahId && action.dcTaskId && action.fields) {
        const hash = hashSyncedFields(action.fields);
        await store.linkAppointment(action.suprahId, action.dcTaskId, { suprah: hash, dc: hash });
        result.linked += 1;
      }
    } catch (err) {
      result.errors.push(
        `${action.type} ${action.suprahId || action.dcTaskId || 'unknown'}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return result;
}

export const CUSTOMER_MESSAGE_SAFEGUARD = {
  customerMessagesOff: true as const,
  skipsAppointmentService: true as const,
};
