import fs from 'fs';
import path from 'path';
import {
  initDealersCloudApptSyncScheduler,
  resetDealersCloudApptSyncSchedulerForTests,
  runDealersCloudApptSyncTick,
  schedulerCliArgs,
} from '../../src/schedulers/dealersCloudApptSync.scheduler';
import { processOverlapLock } from '../../src/services/dealersCloudApptSync/overlapLock';

describe('DealersCloud appointment sync scheduler', () => {
  beforeEach(() => {
    resetDealersCloudApptSyncSchedulerForTests();
  });

  test('stays disabled unless DEALERSCLOUD_APPT_SYNC_ENABLED=true', async () => {
    const result = await runDealersCloudApptSyncTick({}, async () => {
      throw new Error('should not run');
    });
    expect(result).toBe('disabled');
    initDealersCloudApptSyncScheduler({});
  });

  test('registers in server.ts and defaults the hourly schedule to dry-run', () => {
    const server = fs.readFileSync(path.join(__dirname, '../../src/server.ts'), 'utf8');
    expect(server).toMatch(/initDealersCloudApptSyncScheduler/);
    expect(schedulerCliArgs({}).dryRun).toBe(true);
    expect(schedulerCliArgs({ DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED: 'true' }).apply).toBe(true);
    expect(schedulerCliArgs({ DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH: 'true' }).applySuprah).toBe(true);
  });

  test('skips a tick when the overlap lock is held', async () => {
    await processOverlapLock.acquire('held');
    try {
      const result = await runDealersCloudApptSyncTick(
        { DEALERSCLOUD_APPT_SYNC_ENABLED: 'true' },
        async () => {
          throw new Error('should not run');
        },
      );
      expect(result).toBe('overlap');
    } finally {
      await processOverlapLock.release('held');
    }
  });

  test('runs the worker when enabled', async () => {
    let ran = false;
    const result = await runDealersCloudApptSyncTick(
      { DEALERSCLOUD_APPT_SYNC_ENABLED: 'true' },
      async () => {
        ran = true;
        return {
          mode: 'dry-run',
          dryRun: true,
          wroteDealersCloud: false,
          wroteSuprah: false,
          generatedAt: new Date().toISOString(),
          counts: {},
          actions: [],
          probe: null,
          screenshots: [],
          warnings: [],
          errors: [],
          notes: [],
        };
      },
    );
    expect(result).toBe('ran');
    expect(ran).toBe(true);
  });
});
