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

  it('reports DealersCloud bot env names as booleans only', () => {
    const { dealersCloudBotEnvPresence, dealersCloudBotCredentialsReady } = require('../../src/services/dealersCloudClosedDeals/botConfig');
    const presence = dealersCloudBotEnvPresence({ DEALERSCLOUD_BOT_URL: 'https://example.test' });
    expect(presence.DEALERSCLOUD_BOT_URL).toBe(true);
    expect(presence.DEALERSCLOUD_BOT_PASSWORD).toBe(false);
    expect(JSON.stringify(presence)).not.toMatch(/example\.test/);
    expect(dealersCloudBotCredentialsReady({ DEALERSCLOUD_BOT_URL: 'https://example.test' })).toBe(false);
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
