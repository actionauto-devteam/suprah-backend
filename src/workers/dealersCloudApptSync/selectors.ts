/**
 * Central DealersCloud appointment selectors. Exact live DOM ids besides the
 * 2026-12-23 read-only audit notes still need --probe-selectors confirmation.
 * Tune this file after the first probe; do not scatter selectors elsewhere.
 */

export const DC_APPT_PATHS = {
  login: '/Login/?ReturnUrl=%2fhome',
  home: '/home',
  console: '/marketing/crm/console',
  appointmentSummary: '/Home/EmployeeLeadAppointmentSummary',
  leadDetail: (leadId: string) => `/marketing/crm/detail/${encodeURIComponent(leadId)}#Appointments`,
} as const;

export const DC_APPT_MODAL = '#responsive';
export const DC_APPT_FORM = '#user-task-form';
export const DC_APPT_SAVE = '#btn-task-submit';
export const DC_APPT_CATEGORY = '7';

export interface SelectorSpec {
  key: string;
  fallbacks: string[];
}

function spec(key: string, fallbacks: string[]): SelectorSpec {
  return { key, fallbacks };
}

export const APPT_SELECTORS = {
  loginUsername: spec('loginUsername', [
    '#UserName',
    '#Username',
    'input[name="UserName"]',
    'input[name="Username"]',
    'input[name="username"]',
    'input[type="email"]',
    'input[type="text"]',
  ]),
  loginPassword: spec('loginPassword', [
    '#Password',
    'input[name="Password"]',
    'input[name="password"]',
    'input[type="password"]',
  ]),
  loginSubmit: spec('loginSubmit', [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Log in")',
    'button:has-text("Login")',
  ]),
  openNewAppointment: spec('openNewAppointment', [
    'a[href="javascript:ShowPopup(11)"]',
    'a:has-text("Appt")',
    'button:has-text("Appt")',
    '[onclick*="ShowPopup(11)"]',
  ]),
  modal: spec('modal', [DC_APPT_MODAL, '#responsive.modal', '.modal.show', '.modal.in']),
  form: spec('form', [DC_APPT_FORM, 'form#user-task-form']),
  taskName: spec('taskName', ['#TaskName', `${DC_APPT_FORM} [name="TaskName"]`, `${DC_APPT_MODAL} [name="TaskName"]`]),
  taskDate: spec('taskDate', ['#TaskDate', `${DC_APPT_FORM} [name="TaskDate"]`]),
  taskTime: spec('taskTime', ['#TaskTime', `${DC_APPT_FORM} [name="TaskTime"]`]),
  toDateTime: spec('toDateTime', ['#ToDateTime', '[name="ToDateTime"]']),
  toTime: spec('toTime', ['#ToTime', '[name="ToTime"]']),
  attendeeId: spec('attendeeId', ['#AttendeeID', '[name="AttendeeID"]']),
  taskCategoryId: spec('taskCategoryId', ['#TaskCategoryID', '[name="TaskCategoryID"]']),
  taskStatusId: spec('taskStatusId', ['#TaskStatusID', '[name="TaskStatusID"]']),
  location: spec('location', ['#Location', `${DC_APPT_FORM} [name="Location"]`]),
  memo: spec('memo', ['#Memo', `${DC_APPT_FORM} [name="Memo"]`]),
  customerId: spec('customerId', ['#CustomerID', '[name="CustomerID"]']),
  taskId: spec('taskId', ['#TaskID', '[name="TaskID"]']),
  save: spec('save', [DC_APPT_SAVE, `${DC_APPT_FORM} #btn-task-submit`, 'button#btn-task-submit']),
  appointmentRows: spec('appointmentRows', [
    '[data-activity-id]',
    '#Appointments [data-activity-id]',
    'a[href*="EditTask"]',
  ]),
  consoleEvents: spec('consoleEvents', [
    '.fc-event',
    '.fc-list-event',
    '[data-task-id]',
    'a[href*="UpdateScheduledTask"]',
  ]),
  consoleListView: spec('consoleListView', [
    '.fc-listWeek-button',
    'button:has-text("list")',
    '.fc-list-button',
  ]),
} as const;

export const WRITE_SELECTORS = [DC_APPT_SAVE, 'javascript:DeleteTask', 'DeleteTask'] as const;

export function selectorList(key: keyof typeof APPT_SELECTORS): string[] {
  return [...APPT_SELECTORS[key].fallbacks];
}
