const mockSchedule = jest.fn();
const mockSyncNow = jest.fn();
const mockDisabled = jest.fn();

jest.mock('node-cron', () => ({
  __esModule: true,
  default: {
    schedule: (...args: unknown[]) => mockSchedule(...args),
    validate: (value: string) => typeof value === 'string' && value.trim().split(/\s+/).length >= 5,
  },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/config/backgroundJobs', () => ({
  areBackgroundJobsDisabled: () => mockDisabled(),
}));
jest.mock('../../src/services/repoUpdate.service', () => ({
  __esModule: true,
  default: {
    syncNow: (...args: unknown[]) => mockSyncNow(...args),
  },
}));

import fs from 'fs';
import path from 'path';
import { initRepoUpdateScheduler } from '../../src/schedulers/repoUpdate.scheduler';

describe('repo update scheduler', () => {
  const originalCron = process.env.REPO_UPDATE_SYNC_CRON;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.REPO_UPDATE_SYNC_CRON;
    mockSyncNow.mockResolvedValue({ syncedCount: 0, lastSyncedAt: null });
  });

  afterAll(() => {
    if (originalCron === undefined) delete process.env.REPO_UPDATE_SYNC_CRON;
    else process.env.REPO_UPDATE_SYNC_CRON = originalCron;
  });

  it('does not run when background jobs are disabled', () => {
    mockDisabled.mockReturnValue(true);
    initRepoUpdateScheduler();
    expect(mockSchedule).not.toHaveBeenCalled();
    expect(mockSyncNow).not.toHaveBeenCalled();
  });

  it('syncs on the configured cron and once at startup', async () => {
    mockDisabled.mockReturnValue(false);
    process.env.REPO_UPDATE_SYNC_CRON = '*/5 * * * *';
    initRepoUpdateScheduler();
    expect(mockSchedule).toHaveBeenCalledWith('*/5 * * * *', expect.any(Function));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSyncNow).toHaveBeenCalledTimes(1);

    mockSyncNow.mockClear();
    const tick = mockSchedule.mock.calls[0][1] as () => void;
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSyncNow).toHaveBeenCalledTimes(1);
  });

  it('falls back to every 3 minutes when the cron expression is invalid', () => {
    mockDisabled.mockReturnValue(false);
    process.env.REPO_UPDATE_SYNC_CRON = 'not a cron';
    initRepoUpdateScheduler();
    expect(mockSchedule).toHaveBeenCalledWith('*/3 * * * *', expect.any(Function));
  });

  it('is started from the server only when schedulers are enabled', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/server.ts'), 'utf8');
    const gated = source.slice(
      source.indexOf('if (areBackgroundJobsDisabled())'),
      source.indexOf('let recoveringIvr'),
    );
    const [disabled, enabled] = gated.split('} else {');
    expect(disabled).not.toContain('initRepoUpdateScheduler');
    expect(enabled).toContain('initRepoUpdateScheduler()');
  });
});
