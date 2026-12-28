import { readDealsSyncGates } from '../../src/services/dealersCloudClosedDeals/gates';
import { parseCliArgs } from '../../src/workers/dealersCloudClosedDealsSync/cliArgs';
import {
  resetDealersCloudClosedDealsSyncSchedulerForTests,
  runDealersCloudClosedDealsSyncTick,
  schedulerCliArgs,
} from '../../src/schedulers/dealersCloudClosedDealsSync.scheduler';
import { createMemoryOverlapLock } from '../../src/services/dealersCloudClosedDeals/overlapLock';

describe('DealersCloud closed-deals scheduler gates', () => {
  afterEach(() => {
    resetDealersCloudClosedDealsSyncSchedulerForTests();
  });

  it('defaults scheduler, apply, and Sales switch off', () => {
    const gates = readDealsSyncGates({});
    expect(gates.schedulerEnabled).toBe(false);
    expect(gates.applySuprahEnabled).toBe(false);
    expect(gates.salesLeaderboardEnabled).toBe(false);
    expect(schedulerCliArgs({}).dryRun).toBe(true);
  });

  it('skips a tick when the scheduler is disabled', async () => {
    const result = await runDealersCloudClosedDealsSyncTick({ DEALERSCLOUD_DEALS_SYNC_ENABLED: 'false' });
    expect(result).toBe('disabled');
  });

  it('rejects DealersCloud write flags', () => {
    expect(() => parseCliArgs(['--apply'])).toThrow(/read-only/);
    expect(createMemoryOverlapLock().isHeld()).toBe(false);
  });
});
