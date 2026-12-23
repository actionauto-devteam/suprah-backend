import { loadPlaywright } from '../dealerscloudDryRun/playwrightLoader';
import { wrapApptPlaywrightPage } from './pageAdapter';
import { APPT_SELECTORS, DC_APPT_PATHS, selectorList } from './selectors';
import { collectRawAppointments, scrapeAppointmentsFromDocument } from './scrape';
import { utcToDcLocal } from '../../services/dealersCloudApptSync/timezone';
import { suprahStatusToDc } from '../../services/dealersCloudApptSync/statusMap';
import type { ApptBrowserPage, ControlMetadata, DcWritePlan } from './types';
import type { RawDcAppointment } from '../../services/dealersCloudApptSync/normalize';
import type { StaffMapping, SyncAction } from '../../services/dealersCloudApptSync/types';

export async function defaultLaunch(headless: boolean): Promise<ApptBrowserPage> {
  const playwright = loadPlaywright();
  const browser = await playwright.chromium.launch({ headless });
  const page = await browser.newPage();
  return wrapApptPlaywrightPage(page, browser);
}

function joinUrl(base: string, pathName: string): string {
  return `${base.replace(/\/$/, '')}${pathName}`;
}

export async function login(page: ApptBrowserPage, baseUrl: string, username: string, password: string): Promise<void> {
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.login));
  const userSel = await page.fillFirst(selectorList('loginUsername'), username);
  const passSel = await page.fillFirst(selectorList('loginPassword'), password);
  if (!userSel || !passSel) {
    throw new Error('DealersCloud login fields were not found. Run --probe-selectors after login markup is confirmed.');
  }
  const clicked = await page.clickFirst(selectorList('loginSubmit'), false);
  if (!clicked) throw new Error('DealersCloud login submit was not found.');
  await page.waitForTimeout(1500);
}

export async function probeAppointmentSelectors(
  page: ApptBrowserPage,
  baseUrl: string,
  probeLeadId?: string,
): Promise<ControlMetadata[]> {
  const probe: ControlMetadata[] = [];
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.home));
  probe.push(...(await page.dumpControls(null)));
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.console));
  await page.waitForTimeout(800);
  probe.push(...(await page.dumpControls(null)));
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.appointmentSummary));
  probe.push(...(await page.dumpControls(null)));
  if (probeLeadId) {
    await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.leadDetail(probeLeadId)));
    await page.waitForTimeout(800);
    probe.push(...(await page.dumpControls(null)));
    await page.clickFirst(selectorList('openNewAppointment'), false);
    await page.waitForTimeout(500);
    probe.push(...(await page.dumpControls('#responsive')));
  }
  return probe;
}

export async function scrapeDealersCloudAppointments(
  page: ApptBrowserPage,
  baseUrl: string,
  leadIds: string[],
): Promise<RawDcAppointment[]> {
  const scraped: RawDcAppointment[] = [];
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.console));
  await page.waitForTimeout(800);
  await page.clickFirst(selectorList('consoleListView'), false);
  scraped.push(...collectRawAppointments(await page.evaluate(scrapeAppointmentsFromDocument)));

  for (const leadId of leadIds) {
    await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.leadDetail(leadId)));
    await page.waitForTimeout(500);
    const rows = collectRawAppointments(await page.evaluate(scrapeAppointmentsFromDocument)).map((row) => ({
      ...row,
      leadId: row.leadId || leadId,
    }));
    scraped.push(...rows);
  }

  return collectRawAppointments(scraped);
}

function attendeeIdFor(action: SyncAction, staffByDcAttendeeId: Record<string, StaffMapping>, fallback?: string | null): string {
  const key = action.fields?.salespersonKey || '';
  const mapped = Object.values(staffByDcAttendeeId).find(
    (row) => row.userId === key || row.crmUserId === key || row.dcAttendeeId === key,
  );
  return mapped?.dcAttendeeId || fallback || '';
}

export function planDcWrite(
  action: SyncAction,
  staffByDcAttendeeId: Record<string, StaffMapping>,
  attendeeFallback?: string | null,
): DcWritePlan | null {
  if (!action.fields || !action.dcLeadId) return null;
  if (!['create_dc', 'update_dc', 'cancel_dc'].includes(action.type)) return null;
  const local = utcToDcLocal(new Date(action.fields.startTimeUtc));
  const rescheduled = action.type === 'update_dc' && action.reason.toLowerCase().includes('changed');
  return {
    kind: action.type === 'create_dc' ? 'create' : action.type === 'cancel_dc' ? 'cancel' : 'update',
    dcLeadId: action.dcLeadId,
    dcTaskId: action.dcTaskId,
    title: action.fields.title,
    date: local.date,
    time: local.time12,
    statusId: action.fields.status === 'cancelled' ? 'cancelled' : suprahStatusToDc(action.fields.status, { rescheduled }),
    location: action.fields.location,
    description: action.fields.description,
    attendeeId: attendeeIdFor(action, staffByDcAttendeeId, attendeeFallback),
  };
}

async function fillAppointmentForm(page: ApptBrowserPage, plan: DcWritePlan): Promise<void> {
  await page.fillFirst(selectorList('taskName'), plan.title);
  await page.fillFirst(selectorList('taskDate'), plan.date);
  await page.fillFirst(selectorList('taskTime'), plan.time);
  if (plan.attendeeId) await page.selectFirst(selectorList('attendeeId'), plan.attendeeId);
  if (plan.statusId && plan.statusId !== 'cancelled') await page.selectFirst(selectorList('taskStatusId'), plan.statusId);
  await page.fillFirst(selectorList('location'), plan.location);
  await page.fillFirst(selectorList('memo'), plan.description);
}

export async function applyDcWrite(
  page: ApptBrowserPage,
  baseUrl: string,
  plan: DcWritePlan,
  allowWrite: boolean,
): Promise<{ submitted: boolean; filled: boolean }> {
  await page.goto(joinUrl(baseUrl, DC_APPT_PATHS.leadDetail(plan.dcLeadId)));
  await page.waitForTimeout(500);

  if (plan.kind === 'cancel') {
    if (!allowWrite) return { submitted: false, filled: false };
    if (!plan.dcTaskId) throw new Error('Cancel requires a DealersCloud task id.');
    await page.evaluate(() => undefined);
    const deleted = await page.clickFirst([`a[href="javascript:DeleteTask(${plan.dcTaskId})"]`, `[onclick*="DeleteTask(${plan.dcTaskId})"]`], true);
    return { submitted: Boolean(deleted), filled: false };
  }

  if (plan.kind === 'update' && plan.dcTaskId) {
    await page.clickFirst(
      [`a[href="javascript:EditTask('${plan.dcTaskId}','${plan.dcTaskId}')"]`, `[onclick*="EditTask('${plan.dcTaskId}'"]`],
      false,
    );
  } else {
    await page.clickFirst(selectorList('openNewAppointment'), false);
  }
  await page.waitForTimeout(400);
  await fillAppointmentForm(page, plan);

  if (!allowWrite) return { submitted: false, filled: true };
  const saved = await page.clickFirst(selectorList('save'), true);
  if (!saved) throw new Error('DealersCloud appointment Save button was not found.');
  await page.waitForTimeout(800);
  return { submitted: true, filled: true };
}

export { APPT_SELECTORS };
