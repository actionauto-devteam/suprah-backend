import type { RawDcAppointment } from '../../services/dealersCloudApptSync/normalize';

export interface ScrapedDomAppointment {
  taskId?: string | null;
  leadId?: string | null;
  customerId?: string | null;
  attendeeId?: string | null;
  title?: string | null;
  date?: string | null;
  time?: string | null;
  statusId?: string | null;
  location?: string | null;
  description?: string | null;
  href?: string | null;
}

const EDIT_TASK = /EditTask\(['"]?(\d+)['"]?/i;
const UPDATE_TASK = /UpdateScheduledTask\((\d+)\)/i;
const LEAD_DETAIL = /\/marketing\/crm\/detail\/(\d+)/i;

export function taskIdFromHref(href: string | null | undefined): string | null {
  const value = String(href || '');
  const edit = EDIT_TASK.exec(value);
  if (edit) return edit[1];
  const update = UPDATE_TASK.exec(value);
  if (update) return update[1];
  return null;
}

export function leadIdFromHref(href: string | null | undefined): string | null {
  const match = LEAD_DETAIL.exec(String(href || ''));
  return match ? match[1] : null;
}

export function normalizeScrapedRow(row: ScrapedDomAppointment): RawDcAppointment | null {
  const taskId = String(row.taskId || taskIdFromHref(row.href) || '').trim();
  if (!taskId) return null;
  return {
    taskId,
    leadId: row.leadId || leadIdFromHref(row.href),
    customerId: row.customerId || null,
    attendeeId: row.attendeeId || null,
    title: row.title || 'Appointment',
    date: row.date || null,
    time: row.time || null,
    statusId: row.statusId || null,
    location: row.location || null,
    description: row.description || null,
  };
}

/** Browser-side scrape of appointment rows. Self-contained so Playwright can serialize it. */
export function scrapeAppointmentsFromDocument(): ScrapedDomAppointment[] {
  const doc = (globalThis as unknown as { document: any }).document;
  const rows: ScrapedDomAppointment[] = [];
  const seen = new Set<string>();
  const taskIdFrom = (href: string) => {
    const edit = /EditTask\(['"]?(\d+)['"]?/i.exec(href);
    if (edit) return edit[1];
    const update = /UpdateScheduledTask\((\d+)\)/i.exec(href);
    return update ? update[1] : '';
  };
  const leadIdFrom = (href: string) => {
    const match = /\/marketing\/crm\/detail\/(\d+)/i.exec(href);
    return match ? match[1] : '';
  };

  const push = (row: ScrapedDomAppointment) => {
    const href = String(row.href || '');
    const id = String(row.taskId || taskIdFrom(href) || '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    rows.push({ ...row, taskId: id, leadId: row.leadId || leadIdFrom(href) || null });
  };

  const activityNodes = Array.from(doc.querySelectorAll('[data-activity-id]')) as any[];
  for (const node of activityNodes) {
    push({
      taskId: node.getAttribute('data-activity-id'),
      leadId: node.getAttribute('data-lead-id') || node.getAttribute('data-customer-id'),
      title: (node.getAttribute('data-title') || node.textContent || '').trim(),
      date: node.getAttribute('data-date'),
      time: node.getAttribute('data-time'),
      statusId: node.getAttribute('data-status'),
      location: node.getAttribute('data-location'),
      href: node.querySelector('a')?.getAttribute('href') || node.getAttribute('href'),
    });
  }

  const links = Array.from(doc.querySelectorAll('a[href*="EditTask"], a[href*="UpdateScheduledTask"], [onclick*="EditTask"]')) as any[];
  for (const node of links) {
    const href = node.getAttribute('href') || node.getAttribute('onclick') || '';
    push({
      href,
      title: (node.textContent || '').trim(),
      leadId: leadIdFrom(node.closest('a[href*="/marketing/crm/detail/"]')?.getAttribute('href') || ''),
    });
  }

  const events = Array.from(doc.querySelectorAll('.fc-event, .fc-list-event, [data-task-id]')) as any[];
  for (const node of events) {
    push({
      taskId: node.getAttribute('data-task-id') || node.getAttribute('data-id'),
      title: (node.getAttribute('title') || node.textContent || '').trim(),
      date: node.getAttribute('data-date'),
      time: node.getAttribute('data-time'),
      href: node.getAttribute('href') || node.querySelector('a')?.getAttribute('href'),
      leadId: node.getAttribute('data-lead-id'),
    });
  }

  return rows;
}

export function collectRawAppointments(rows: ScrapedDomAppointment[]): RawDcAppointment[] {
  const out: RawDcAppointment[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const normalized = normalizeScrapedRow(row);
    if (!normalized || seen.has(normalized.taskId)) continue;
    seen.add(normalized.taskId);
    out.push(normalized);
  }
  return out;
}
