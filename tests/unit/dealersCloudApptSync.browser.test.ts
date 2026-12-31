import { collectRawAppointments, normalizeScrapedRow, scrapeAppointmentsFromDocument, taskIdFromHref } from '../../src/workers/dealersCloudApptSync/scrape';
import { applyDcWrite, planDcWrite } from '../../src/workers/dealersCloudApptSync/browser';
import { assertClickAllowed } from '../../src/workers/dealersCloudApptSync/safety';
import type { ApptBrowserPage } from '../../src/workers/dealersCloudApptSync/types';

function fixtureDocument() {
  const htmlRows = [
    { id: '501', href: "javascript:EditTask('501','501')", title: 'Visit', lead: '9001' },
  ];
  return {
    querySelectorAll(selector: string) {
      if (selector === '[data-activity-id]') {
        return htmlRows.map((row) => ({
          getAttribute: (name: string) => {
            if (name === 'data-activity-id') return row.id;
            if (name === 'data-lead-id') return row.lead;
            if (name === 'data-title') return row.title;
            if (name === 'data-date') return '12/23/2026';
            if (name === 'data-time') return '11:00 AM';
            if (name === 'data-status') return '7';
            return null;
          },
          querySelector: () => ({ getAttribute: () => row.href }),
          textContent: row.title,
        }));
      }
      return [];
    },
  };
}

describe('DealersCloud appointment browser driver', () => {
  test('parses EditTask ids and fixture appointment rows', () => {
    expect(taskIdFromHref("javascript:EditTask('501','501')")).toBe('501');
    expect(normalizeScrapedRow({ href: 'javascript:UpdateScheduledTask(88)', title: 'Call' })?.taskId).toBe('88');
    (globalThis as any).document = fixtureDocument();
    const scraped = collectRawAppointments(scrapeAppointmentsFromDocument());
    expect(scraped).toHaveLength(1);
    expect(scraped[0].taskId).toBe('501');
    expect(scraped[0].leadId).toBe('9001');
  });

  test('dry-run fills the appointment modal and does not submit', async () => {
    const clicks: Array<{ selector: string; allowWrite: boolean }> = [];
    const page: ApptBrowserPage = {
      goto: async () => undefined,
      currentUrl: async () => 'https://example.test/marketing/crm/detail/9001',
      fillFirst: async (selectors) => selectors[0] || null,
      clickFirst: async (selectors, allowWrite) => {
        const selector = selectors[0];
        if (!selector) return null;
        assertClickAllowed(selector, allowWrite);
        clicks.push({ selector, allowWrite });
        return selector;
      },
      selectFirst: async (selectors) => selectors[0] || null,
      isVisible: async () => true,
      evaluate: async () => undefined as any,
      dumpControls: async () => [],
      screenshot: async () => undefined,
      waitForTimeout: async () => undefined,
      close: async () => undefined,
    };
    const plan = planDcWrite(
      {
        type: 'create_dc',
        reason: 'create',
        dcLeadId: '9001',
        fields: {
          title: 'Visit',
          startTimeUtc: '2026-12-23T18:00:00.000Z',
          endTimeUtc: '2026-12-23T19:00:00.000Z',
          status: 'scheduled',
          location: 'Lehi',
          description: '',
          salespersonKey: '507f1f77bcf86cd799439011',
        },
      },
      { '44': { dcAttendeeId: '44', userId: '507f1f77bcf86cd799439011', name: 'Alex Rep' } },
    );
    expect(plan?.date).toBe('12/23/2026');
    const result = await applyDcWrite(page, 'https://example.test', plan!, false);
    expect(result.submitted).toBe(false);
    expect(result.filled).toBe(true);
    expect(clicks.some((click) => click.selector === '#btn-task-submit')).toBe(false);
  });
});
