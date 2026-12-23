import { DC_TASK_STATUS, SUPRAH_APPOINTMENT_STATUSES, type DcTaskStatusId, type SuprahAppointmentStatus } from './types';

export class StatusMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatusMapError';
  }
}

const DC_TO_SUPRAH: Record<string, SuprahAppointmentStatus> = {
  [DC_TASK_STATUS.NONE]: 'scheduled',
  none: 'scheduled',
  [DC_TASK_STATUS.SCHEDULED]: 'scheduled',
  scheduled: 'scheduled',
  [DC_TASK_STATUS.CONFIRMED]: 'confirmed',
  confirmed: 'confirmed',
  'appointment confirmed': 'confirmed',
  [DC_TASK_STATUS.SHOWED]: 'completed',
  showed: 'completed',
  completed: 'completed',
  [DC_TASK_STATUS.NO_SHOW]: 'no-show',
  'no-show': 'no-show',
  noshow: 'no-show',
  [DC_TASK_STATUS.RESCHEDULED]: 'scheduled',
  rescheduled: 'scheduled',
  cancelled: 'cancelled',
  canceled: 'cancelled',
};

export function dcStatusToSuprah(raw: DcTaskStatusId | null | undefined): SuprahAppointmentStatus {
  const key = String(raw ?? '').trim().toLowerCase();
  const mapped = DC_TO_SUPRAH[key] ?? DC_TO_SUPRAH[String(raw ?? '').trim()];
  if (!mapped) throw new StatusMapError(`Unmapped DealersCloud appointment status: ${String(raw ?? '')}`);
  return mapped;
}

export function suprahStatusToDc(status: SuprahAppointmentStatus, opts?: { rescheduled?: boolean }): string {
  if (!SUPRAH_APPOINTMENT_STATUSES.includes(status)) {
    throw new StatusMapError(`Unmapped Suprah appointment status: ${status}`);
  }
  if (status === 'cancelled') return 'cancelled';
  if (status === 'confirmed') return DC_TASK_STATUS.CONFIRMED;
  if (status === 'completed') return DC_TASK_STATUS.SHOWED;
  if (status === 'no-show') return DC_TASK_STATUS.NO_SHOW;
  if (opts?.rescheduled) return DC_TASK_STATUS.RESCHEDULED;
  return DC_TASK_STATUS.SCHEDULED;
}

export function isSuprahStatus(value: string): value is SuprahAppointmentStatus {
  return (SUPRAH_APPOINTMENT_STATUSES as readonly string[]).includes(value);
}
