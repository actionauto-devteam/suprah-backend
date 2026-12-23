import fs from 'fs';
import path from 'path';
import { parseCliArgs } from '../../src/workers/dealersCloudApptSync/cliArgs';
import { assertApplyWriteGate, assertClickAllowed, isDcWriteSelector } from '../../src/workers/dealersCloudApptSync/safety';
import { canWriteDealersCloud, readSyncGates } from '../../src/services/dealersCloudApptSync/gates';
import { createMemoryOverlapLock, withOverlapLock } from '../../src/services/dealersCloudApptSync/overlapLock';
import { runAppointmentSync } from '../../src/workers/dealersCloudApptSync/runner';
import { loadPlaywright, PLAYWRIGHT_MISSING_MESSAGE } from '../../src/workers/dealerscloudDryRun/playwrightLoader';
import type { ApptBrowserPage } from '../../src/workers/dealersCloudApptSync/types';

function mockPage(clicks: string[]): ApptBrowserPage {
  return {
    goto: async () => undefined,
    currentUrl: async () => 'https://example.test/home',
    fillFirst: async (selectors) => selectors[0] || null,
    clickFirst: async (selectors, allowWrite) => {
      const selector = selectors[0];
      if (!selector) return null;
      assertClickAllowed(selector, allowWrite);
      clicks.push(selector);
      return selector;
    },
    selectFirst: async (selectors) => selectors[0] || null,
    isVisible: async () => true,
    evaluate: async () => [] as any,
    dumpControls: async () => [],
    screenshot: async () => undefined,
    waitForTimeout: async () => undefined,
    close: async () => undefined,
  };
}

describe('DealersCloud appointment sync gates and worker safety', () => {
  test('CLI defaults to dry-run and apply requires the write env flag', async () => {
    expect(parseCliArgs([]).dryRun).toBe(true);
    expect(readSyncGates({}).schedulerEnabled).toBe(false);
    expect(readSyncGates({}).writeEnabled).toBe(false);
    expect(canWriteDealersCloud(true, {})).toBe(false);
    expect(() => assertApplyWriteGate(true, false)).toThrow(/WRITE_ENABLED/);
    await expect(runAppointmentSync(parseCliArgs(['--apply']), { env: {}, lock: createMemoryOverlapLock() }))
      .rejects.toThrow(/WRITE_ENABLED/);
  });

  test('dry-run blocks Save and Delete clicks', () => {
    expect(isDcWriteSelector('#btn-task-submit')).toBe(true);
    expect(() => assertClickAllowed('#btn-task-submit', false)).toThrow(/blocked/);
    expect(() => assertClickAllowed('javascript:DeleteTask(12)', false)).toThrow(/blocked/);
    expect(() => assertClickAllowed('#TaskName', false)).not.toThrow();
  });

  test('overlap guard refuses a second concurrent run', async () => {
    const lock = createMemoryOverlapLock();
    let releaseFirst: () => void = () => undefined;
    const first = withOverlapLock(lock, 'one', () => new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    await expect(withOverlapLock(lock, 'two', async () => 'nope')).rejects.toThrow(/already in progress/);
    releaseFirst();
    await first;
  });

  test('offline dry-run plans actions without writing DealersCloud', async () => {
    const report = await runAppointmentSync(
      parseCliArgs([
        '--dry-run',
        '--snapshot-file',
        'dc.json',
        '--suprah-snapshot-file',
        'suprah.json',
      ]),
      {
        env: {
          DEALERSCLOUD_APPT_SYNC_STAFF_MAP: '{"44":{"userId":"507f1f77bcf86cd799439011","name":"Alex Rep"}}',
        },
        lock: createMemoryOverlapLock(),
        readFile: (file) => {
          if (file === 'dc.json') {
            return JSON.stringify([{
              taskId: '501',
              leadId: '9001',
              attendeeId: '44',
              title: 'Visit',
              date: '12/23/2026',
              time: '11:00 AM',
              statusId: '7',
              location: 'Lehi',
            }]);
          }
          return JSON.stringify({ appointments: [], leadsByDcId: { '9001': { leadId: 'lead-1', dcLeadId: '9001' } } });
        },
      },
    );
    expect(report.mode).toBe('dry-run');
    expect(report.wroteDealersCloud).toBe(false);
    expect(report.wroteSuprah).toBe(false);
    expect(report.actions.some((action) => action.type === 'import_dc')).toBe(true);
  });

  test('Playwright stays out of package.json and is loaded only at runtime', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
    expect(pkg.dependencies?.playwright).toBeUndefined();
    expect(pkg.devDependencies?.playwright).toBeUndefined();
    expect(pkg.optionalDependencies?.playwright).toBeUndefined();
    expect(() => loadPlaywright()).toThrow(PLAYWRIGHT_MISSING_MESSAGE);
  });

  test('probe mode dumps controls and never writes', async () => {
    const clicks: string[] = [];
    const report = await runAppointmentSync(parseCliArgs(['--probe-selectors']), {
      env: {
        DEALERSCLOUD_BOT_URL: 'https://example.test',
        DEALERSCLOUD_BOT_USERNAME: 'bot',
        DEALERSCLOUD_BOT_PASSWORD: 'secret-password',
      },
      lock: createMemoryOverlapLock(),
      launchPage: async () => mockPage(clicks),
    });
    expect(report.mode).toBe('probe-selectors');
    expect(report.wroteDealersCloud).toBe(false);
    expect(clicks.some((selector) => /btn-task-submit|DeleteTask/.test(selector))).toBe(false);
    expect(JSON.stringify(report)).not.toContain('secret-password');
  });
});
