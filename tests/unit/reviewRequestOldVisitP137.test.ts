const mockAppointmentFind = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { find: mockAppointmentFind, findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
}));

jest.mock('../../src/services/communication.service', () => ({
  sendReviewRequestText: jest.fn(),
  sendNoShowFollowUpText: jest.fn(),
  checkConversationPauseForLead: jest.fn(),
  shouldDeferAutomatedFollowUp: () => false,
}));

jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendReviewRequestEmail: jest.fn() },
}));

jest.mock('../../src/services/crmAutomationTexts.service', () => ({ automationForNoShowText: jest.fn() }));

jest.mock('../../src/utils/sendingWindow', () => ({ isWithinSendingHours: jest.fn(() => true) }));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runReviewRequestSweep } from '../../src/schedulers/reviewRequest.scheduler';
import { runNoShowFollowUpSweep } from '../../src/schedulers/appointmentNoShowFollowUp.scheduler';
import { OLD_VISIT_MS } from '../../src/utils/oldVisit';

function noRows() {
  const lean = jest.fn().mockResolvedValue([]);
  const limit = jest.fn(() => ({ lean }));
  const select = jest.fn(() => ({ limit }));
  return { select };
}

function cutoffs(): number[] {
  return mockAppointmentFind.mock.calls.map(([filter]: any[]) => filter.startTime.$gte.getTime());
}

describe('Phase 137 Task 3: review request and no-show texts only look at recent visits', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    mockAppointmentFind.mockReset();
    mockAppointmentFind.mockImplementation(noRows);
    process.env = { ...originalEnv, REVIEW_REQUEST_ENABLED: 'true', REVIEW_REQUEST_EMAIL_ENABLED: 'true' };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('skips visits older than 3 days for both the review text and the review email', async () => {
    const before = Date.now();
    await runReviewRequestSweep();
    const after = Date.now();
    expect(mockAppointmentFind).toHaveBeenCalledTimes(2);
    for (const cutoff of cutoffs()) {
      expect(cutoff).toBeGreaterThanOrEqual(before - OLD_VISIT_MS);
      expect(cutoff).toBeLessThanOrEqual(after - OLD_VISIT_MS);
    }
  });

  it('keeps the same 3-day rule for the no-show text', async () => {
    const before = Date.now();
    await runNoShowFollowUpSweep();
    const after = Date.now();
    expect(mockAppointmentFind).toHaveBeenCalledTimes(1);
    const [cutoff] = cutoffs();
    expect(cutoff).toBeGreaterThanOrEqual(before - OLD_VISIT_MS);
    expect(cutoff).toBeLessThanOrEqual(after - OLD_VISIT_MS);
  });
});
