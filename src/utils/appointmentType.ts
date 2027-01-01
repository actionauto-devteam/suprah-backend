/**
 * CRM appointment types. Existing values stay valid so older appointments keep
 * working. Video walkaround is new: the sales agent sends videos at that time.
 */
export const APPOINTMENT_TYPE_TEST_DRIVE = 'test-drive';
export const APPOINTMENT_TYPE_PHONE = 'phone';
export const APPOINTMENT_TYPE_VIDEO = 'video';
export const APPOINTMENT_TYPE_VIDEO_WALKAROUND = 'video-walkaround';
export const APPOINTMENT_TYPE_IN_PERSON = 'in-person';

const TYPE_ALIASES: Record<string, string> = {
  'test-drive': APPOINTMENT_TYPE_TEST_DRIVE,
  test_drive: APPOINTMENT_TYPE_TEST_DRIVE,
  testdrive: APPOINTMENT_TYPE_TEST_DRIVE,
  'test drive': APPOINTMENT_TYPE_TEST_DRIVE,
  phone: APPOINTMENT_TYPE_PHONE,
  'phone-call': APPOINTMENT_TYPE_PHONE,
  phone_call: APPOINTMENT_TYPE_PHONE,
  'phone call': APPOINTMENT_TYPE_PHONE,
  video: APPOINTMENT_TYPE_VIDEO,
  'video-call': APPOINTMENT_TYPE_VIDEO,
  video_call: APPOINTMENT_TYPE_VIDEO,
  'video call': APPOINTMENT_TYPE_VIDEO,
  'video-walkaround': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  video_walkaround: APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  'video walkaround': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  'video-walk-around': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  video_walk_around: APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  'video walk around': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  walkaround: APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  'walk-around': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  walk_around: APPOINTMENT_TYPE_VIDEO_WALKAROUND,
  'walk around': APPOINTMENT_TYPE_VIDEO_WALKAROUND,
};

const TYPE_LABELS: Record<string, string> = {
  [APPOINTMENT_TYPE_TEST_DRIVE]: 'Test drive',
  [APPOINTMENT_TYPE_PHONE]: 'Phone call',
  [APPOINTMENT_TYPE_VIDEO]: 'Video call',
  [APPOINTMENT_TYPE_VIDEO_WALKAROUND]: 'Video walkaround',
  meeting: 'Meeting',
  [APPOINTMENT_TYPE_IN_PERSON]: 'Appointment',
  other: 'Appointment',
};

function aliasKey(type: unknown): string {
  return String(type ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_]+/g, '-')
    .replace(/\s+/g, ' ');
}

/** Canonical stored value when the input is a known alias; otherwise the original trimmed value. */
export function normalizeAppointmentType(type: unknown, fallback = ''): string {
  const raw = String(type ?? '').trim();
  if (!raw) return fallback;
  const spaced = aliasKey(raw);
  const dashed = spaced.replace(/\s+/g, '-');
  return TYPE_ALIASES[spaced] || TYPE_ALIASES[dashed] || raw;
}

export function appointmentTypeKey(type: unknown): string {
  return normalizeAppointmentType(type).toLowerCase();
}

export function appointmentTypeLabel(type: unknown): string {
  const key = appointmentTypeKey(type);
  return TYPE_LABELS[key] || (key ? String(type).trim() : 'Appointment');
}

export function isRemoteAppointmentType(type: unknown): boolean {
  const key = appointmentTypeKey(type);
  return key === APPOINTMENT_TYPE_PHONE || key === APPOINTMENT_TYPE_VIDEO || key === APPOINTMENT_TYPE_VIDEO_WALKAROUND;
}

export function isVideoWalkaroundType(type: unknown): boolean {
  return appointmentTypeKey(type) === APPOINTMENT_TYPE_VIDEO_WALKAROUND;
}

export function isPhoneAppointmentType(type: unknown): boolean {
  return appointmentTypeKey(type) === APPOINTMENT_TYPE_PHONE;
}

export function isTestDriveAppointmentType(type: unknown): boolean {
  return appointmentTypeKey(type) === APPOINTMENT_TYPE_TEST_DRIVE;
}

function agentName(repFirstName?: string): string {
  const name = String(repFirstName || '').trim();
  return name || 'Your sales agent';
}

/** Extra customer-facing sentence for the three sales appointment kinds. */
export function appointmentKindNote(type: unknown, repFirstName?: string): string {
  if (isTestDriveAppointmentType(type)) {
    return 'This is an in-person test drive at the dealership.';
  }
  if (isPhoneAppointmentType(type)) {
    return `${agentName(repFirstName)} will call you at that time.`;
  }
  if (isVideoWalkaroundType(type)) {
    return `${agentName(repFirstName)} will send your video walkaround(s) at that time.`;
  }
  return '';
}

/** True when staff chose not to notify the customer about this appointment. */
export function appointmentMessagesOff(appointment: { customerMessagesOff?: unknown; notifyCustomer?: unknown } | null | undefined): boolean {
  if (!appointment) return false;
  if (appointment.notifyCustomer === false) return true;
  return appointment.customerMessagesOff === true;
}

/**
 * Create/update bodies may send notifyCustomer (true = notify) or the stored
 * customerMessagesOff flag. notifyCustomer wins when both are present.
 */
export function customerMessagesOffFromBody(body: { customerMessagesOff?: unknown; notifyCustomer?: unknown } | null | undefined): boolean | undefined {
  if (!body || typeof body !== 'object') return undefined;
  if (body.notifyCustomer === false || body.notifyCustomer === 'false') return true;
  if (body.notifyCustomer === true || body.notifyCustomer === 'true') return false;
  if (body.customerMessagesOff === true || body.customerMessagesOff === 'true') return true;
  if (body.customerMessagesOff === false || body.customerMessagesOff === 'false') return false;
  return undefined;
}

export function appointmentEmailIntro(type: unknown, when: string, repFirstName?: string): string {
  const at = when ? ` on ${when}` : '';
  if (isTestDriveAppointmentType(type)) {
    return `This confirms your in-person test drive at the dealership${at}.`;
  }
  if (isPhoneAppointmentType(type)) {
    return `This confirms your phone call appointment. ${agentName(repFirstName)} will call you${at}.`;
  }
  if (isVideoWalkaroundType(type)) {
    return `This confirms your video walkaround appointment. ${agentName(repFirstName)} will send your video walkaround(s)${at}.`;
  }
  if (appointmentTypeKey(type) === APPOINTMENT_TYPE_VIDEO) {
    return `This confirms your video call appointment${at}.`;
  }
  return `This confirms your appointment${at}.`;
}

export function appointmentHidesPlace(type: unknown): boolean {
  return isRemoteAppointmentType(type);
}

export function appointmentHidesMeetingLink(type: unknown): boolean {
  const key = appointmentTypeKey(type);
  return key === APPOINTMENT_TYPE_PHONE || key === APPOINTMENT_TYPE_VIDEO_WALKAROUND;
}
