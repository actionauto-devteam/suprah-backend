import fs from 'fs';
import path from 'path';

describe('lifetime value inventory snapshot', () => {
  it('is scheduled from server startup and included on the cohort report', () => {
    const server = fs.readFileSync(path.join(__dirname, '../../src/server.ts'), 'utf8');
    const scheduler = fs.readFileSync(path.join(__dirname, '../../src/schedulers/lifetimeValue.scheduler.ts'), 'utf8');
    const cohorts = fs.readFileSync(path.join(__dirname, '../../src/services/lifetimeValue/cohorts.ts'), 'utf8');
    expect(server).toContain('initLifetimeValueScheduler()');
    expect(scheduler).toContain('snapshotInventoryForAllOrgs');
    expect(scheduler).toContain("cron.schedule('20 2 * * *'");
    expect(cohorts).toContain('inventorySnapshots');
  });
});
