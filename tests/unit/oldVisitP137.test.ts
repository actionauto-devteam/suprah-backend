import fs from 'fs';
import path from 'path';
import { isOldVisitResult, OLD_VISIT_MS, recentVisitSince } from '../../src/utils/oldVisit';

const HOUR = 60 * 60 * 1000;
const changedAt = new Date('2026-12-28T16:00:00.000Z');
const hoursBefore = (hours: number) => new Date(changedAt.getTime() - hours * HOUR);

describe('Phase 137 Task 3: clearing an old appointment does not message the customer', () => {
  it('treats a visit more than 3 days before the change as old', () => {
    expect(OLD_VISIT_MS).toBe(72 * HOUR);
    expect(isOldVisitResult('appointment_completed', hoursBefore(73), changedAt)).toBe(true);
    expect(isOldVisitResult('appointment_no_show', hoursBefore(24 * 14), changedAt)).toBe(true);
    expect(isOldVisitResult('appointment_cancelled', hoursBefore(100), changedAt.toISOString())).toBe(true);
  });

  it('still messages for a recent visit, a future visit, and other events', () => {
    expect(isOldVisitResult('appointment_completed', hoursBefore(2), changedAt)).toBe(false);
    expect(isOldVisitResult('appointment_completed', hoursBefore(72), changedAt)).toBe(false);
    expect(isOldVisitResult('appointment_cancelled', new Date(changedAt.getTime() + 48 * HOUR), changedAt)).toBe(false);
    expect(isOldVisitResult('appointment_booked', hoursBefore(200), changedAt)).toBe(false);
    expect(isOldVisitResult('appointment_completed', null, changedAt)).toBe(false);
  });

  it('gives the cut-off time for the review request and no-show sweeps', () => {
    expect(recentVisitSince(changedAt).getTime()).toBe(changedAt.getTime() - 72 * HOUR);
  });

  it('skips customer messages in automations for an old visit before checking the appointment switch', () => {
    const engine = fs.readFileSync(path.join(__dirname, '../../src/services/crmAutomationEngine.service.ts'), 'utf8');
    const oldVisitCheck = engine.indexOf('MESSAGE_STEPS.has(step.type) && isOldVisitResult(run.event, run.targetAt, run.triggerAt)');
    expect(oldVisitCheck).toBeGreaterThan(-1);
    expect(oldVisitCheck).toBeLessThan(engine.indexOf('MESSAGE_STEPS.has(step.type) && await appointmentMessagesOff(run)'));
  });
});
