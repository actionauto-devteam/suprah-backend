export const SUPRAH_APPOINTMENT_STATUSES = ['scheduled', 'confirmed', 'cancelled', 'completed', 'no-show'] as const;
export type SuprahAppointmentStatus = (typeof SUPRAH_APPOINTMENT_STATUSES)[number];

export const DC_TASK_STATUS = {
  NONE: '',
  SCHEDULED: '7',
  SHOWED: '8',
  NO_SHOW: '12',
  RESCHEDULED: '28',
  CONFIRMED: '30',
} as const;

export type DcTaskStatusId = (typeof DC_TASK_STATUS)[keyof typeof DC_TASK_STATUS] | string;

export const SYNCED_FIELDS = ['title', 'startTime', 'status', 'location', 'description', 'salesperson'] as const;
export type SyncedField = (typeof SYNCED_FIELDS)[number];

export const DEFAULT_APPOINTMENT_MINUTES = 60;
export const SYNC_TIMEZONE = 'America/Denver';

export interface SyncedAppointmentFields {
  title: string;
  startTimeUtc: string;
  endTimeUtc: string;
  status: SuprahAppointmentStatus;
  location: string;
  description: string;
  salespersonKey: string;
}

export interface StaffMapping {
  dcAttendeeId: string;
  userId: string;
  crmUserId?: string | null;
  name: string;
}

export interface LeadLink {
  leadId: string;
  dcLeadId: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
}

export interface SuprahAppointmentSnapshot {
  id: string;
  leadId: string | null;
  dcLeadId: string | null;
  dcTaskId: string | null;
  dcCustomerId: string | null;
  dcAttendeeId: string | null;
  fields: SyncedAppointmentFields;
  lastSyncedSuprahHash: string | null;
  lastSyncedDcHash: string | null;
  customerMessagesOff: boolean;
}

export interface DcAppointmentSnapshot {
  taskId: string;
  leadId: string | null;
  customerId: string | null;
  attendeeId: string | null;
  attendeeName: string | null;
  rawStatusId: string;
  fields: SyncedAppointmentFields;
}

export type SyncActionType =
  | 'noop'
  | 'link'
  | 'import_dc'
  | 'update_suprah_from_dc'
  | 'create_dc'
  | 'update_dc'
  | 'cancel_dc'
  | 'skip'
  | 'warn'
  | 'error';

export interface SyncAction {
  type: SyncActionType;
  reason: string;
  suprahId?: string | null;
  dcTaskId?: string | null;
  dcLeadId?: string | null;
  leadId?: string | null;
  fields?: SyncedAppointmentFields;
  unmatchedLead?: boolean;
  conflict?: boolean;
  warning?: string;
}

export interface ReconcileInput {
  suprah: SuprahAppointmentSnapshot[];
  dealersCloud: DcAppointmentSnapshot[];
  leadsByDcId: Record<string, LeadLink>;
  staffByDcAttendeeId: Record<string, StaffMapping>;
}

export interface ReconcileResult {
  actions: SyncAction[];
  counts: Record<SyncActionType, number>;
}

export type SyncRunMode = 'probe-selectors' | 'dry-run' | 'apply-suprah' | 'apply';
