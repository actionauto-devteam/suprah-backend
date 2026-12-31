import { readFileSync } from 'fs';
import { join } from 'path';

describe('FM clock stays manual after rotation removal', () => {
  test('the clock never reassigns a deal, including during signing', () => {
    const clock = readFileSync(join(__dirname, '../../src/services/dealDesk/fmResponseClock.ts'), 'utf8');
    expect(clock).toContain('Overdue clocks stay with the assigned Finance Manager. A person reassigns.');
    expect(clock).not.toMatch(/reassignOverdueDeal/);
    expect(clock).not.toMatch(/fmClockAutoReassign/);
    expect(clock).not.toMatch(/assertFmMayTakeDeal/);
  });

  test('assignment has no offer rotation', () => {
    const assignment = readFileSync(join(__dirname, '../../src/services/dealDesk/assignment.ts'), 'utf8');
    expect(assignment).not.toMatch(/offerNext/);
    expect(assignment).not.toMatch(/expireOffer/);
    expect(assignment).toMatch(/manual claim and manual assign only/);
  });
});
