const mockOrgFind = jest.fn();
const mockLeadFind = jest.fn();
const mockLeadFindOne = jest.fn();
const mockLeadUpdateOne = jest.fn();
const mockAppointmentFind = jest.fn();
const mockDealFind = jest.fn();
const mockResolveSalesRep = jest.fn();
const mockCanSend = jest.fn();
const mockClaimLock = jest.fn();
const mockOpenDeal = jest.fn();
const mockHandoff = jest.fn();
const mockNote = jest.fn();
const mockWithinHours = jest.fn();

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { find: mockOrgFind },
}));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { find: mockLeadFind, findOne: mockLeadFindOne, updateOne: mockLeadUpdateOne },
}));
jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { find: mockAppointmentFind },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { find: mockDealFind },
}));
jest.mock('../../src/services/aiSalesRepSettings.service', () => ({
  isSalesRepEnvOn: () => process.env.AI_SALES_REP_ENABLED === 'true',
  resolveSalesRepSettings: (...args: unknown[]) => mockResolveSalesRep(...args),
}));
jest.mock('../../src/services/aiSalesRepGate.service', () => ({
  canSendAutomatedText: (...args: unknown[]) => mockCanSend(...args),
  claimAutomatedOutreachLock: (...args: unknown[]) => mockClaimLock(...args),
  leadHasOpenDealDeskDeal: (...args: unknown[]) => mockOpenDeal(...args),
}));
jest.mock('../../src/services/aiHandoffRouting.service', () => ({
  writeAiHandoff: (...args: unknown[]) => mockHandoff(...args),
}));
jest.mock('../../src/utils/leadNote', () => ({
  addLeadNoteAndNotify: (...args: unknown[]) => mockNote(...args),
}));
jest.mock('../../src/utils/sendingWindow', () => ({
  isWithinSendingHours: (...args: unknown[]) => mockWithinHours(...args),
}));
jest.mock('../../src/services/aiAgent.service', () => ({
  resolveAiAgentSettings: jest.fn().mockResolvedValue({ agentName: 'Alex' }),
  generateProactiveFollowUp: jest.fn().mockResolvedValue({ text: 'Are you still looking to come in tomorrow at 4?' }),
  classifyAlexReplySafety: jest.fn().mockResolvedValue('SAFE'),
}));
jest.mock('../../src/utils/aiOutboundSafety', () => ({
  validateOutboundMessage: jest.fn().mockReturnValue({ ok: true, reasons: [] }),
}));
jest.mock('../../src/services/communication.service', () => ({
  sendStaffAttributedSms: jest.fn().mockResolvedValue({ message: { _id: 'm1' } }),
  resolveDealerName: jest.fn().mockResolvedValue('Action Auto'),
}));
jest.mock('../../src/services/aiOperatingMode.service', () => ({
  decideAiDelivery: jest.fn().mockResolvedValue({ action: 'send', mode: 'live' }),
}));
jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: jest.fn().mockResolvedValue({ slaMinutes: { needs_info: 120 } }),
  slaFor: jest.fn().mockReturnValue({ needs_info: 120 }),
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  slaStatus: jest.fn().mockReturnValue('late'),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runAiSalesRepSweep, selectSalesRepSweepCandidates } from '../../src/schedulers/aiSalesRepSweep.scheduler';
import { sendStaffAttributedSms } from '../../src/services/communication.service';

function listChain(value: any) {
  return {
    select: () => ({
      limit: () => ({ lean: () => Promise.resolve(value) }),
      lean: () => Promise.resolve(value),
    }),
  };
}

describe('AI sales rep no-cracks sweep', () => {
  const env = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env, AI_SALES_REP_ENABLED: 'true' };
    mockResolveSalesRep.mockResolvedValue({ active: true, enabled: true, mode: 'live', displayName: 'Alex', envOn: true });
    mockOrgFind.mockReturnValue(listChain([{ _id: 'org-1' }]));
    mockLeadFind.mockReturnValue(listChain([]));
    mockAppointmentFind.mockReturnValue(listChain([]));
    mockDealFind.mockReturnValue(listChain([]));
    mockCanSend.mockResolvedValue({ ok: true });
    mockClaimLock.mockResolvedValue(true);
    mockOpenDeal.mockResolvedValue(false);
    mockHandoff.mockResolvedValue({});
    mockNote.mockResolvedValue({});
    mockWithinHours.mockReturnValue(true);
    mockLeadUpdateOne.mockResolvedValue({});
  });

  afterAll(() => {
    process.env = env;
  });

  it('does nothing when the env kill switch is off', async () => {
    process.env.AI_SALES_REP_ENABLED = 'false';
    const stats = await runAiSalesRepSweep();
    expect(stats.scanned).toBe(0);
    expect(sendStaffAttributedSms).not.toHaveBeenCalled();
    expect(mockHandoff).not.toHaveBeenCalled();
  });

  it('selects first-touch, awaiting, untouched, appointment, and needs-info candidates', async () => {
    mockLeadFind
      .mockReturnValueOnce(listChain([{ _id: 'lead-new' }]))
      .mockReturnValueOnce(listChain([{ _id: 'lead-wait' }]))
      .mockReturnValueOnce(listChain([{ _id: 'lead-quiet' }]));
    mockAppointmentFind.mockReturnValue(listChain([{ _id: 'appt-1' }]));
    mockDealFind.mockReturnValue(listChain([{ _id: 'deal-1' }]));
    const selected = await selectSalesRepSweepCandidates(new Date('2026-12-19T18:00:00Z'));
    expect(selected.firstTouch).toHaveLength(1);
    expect(selected.awaiting).toHaveLength(1);
    expect(selected.untouched).toHaveLength(1);
    expect(selected.appointments).toHaveLength(1);
    expect(selected.deals).toHaveLength(1);
  });

  it('hands off a silent new lead and does not text the customer', async () => {
    mockLeadFind
      .mockReturnValueOnce(listChain([{ _id: 'lead-new', organizationId: 'org-1', firstName: 'Sam', assignedTo: 'rep-1' }]))
      .mockReturnValueOnce(listChain([]))
      .mockReturnValueOnce(listChain([]));
    const stats = await runAiSalesRepSweep();
    expect(stats.firstTouchHandoffs).toBe(1);
    expect(mockHandoff).toHaveBeenCalled();
    expect(sendStaffAttributedSms).not.toHaveBeenCalled();
  });

  it('does not double-send an untouched follow-up when the outreach lock is held', async () => {
    mockLeadFind
      .mockReturnValueOnce(listChain([]))
      .mockReturnValueOnce(listChain([]))
      .mockReturnValueOnce(listChain([{ _id: 'lead-quiet', organizationId: 'org-1', phone: '+13855550100', followUp: { aiFollowUpCount: 0 } }]));
    mockClaimLock.mockResolvedValue(false);
    const stats = await runAiSalesRepSweep();
    expect(stats.untouchedFollowUps).toBe(0);
    expect(sendStaffAttributedSms).not.toHaveBeenCalled();
  });

  it('nudges the assigned FM or salesperson when a needs-info deal is past SLA', async () => {
    mockDealFind.mockReturnValue(listChain([{
      _id: 'deal-1',
      organizationId: 'org-1',
      stage: 'needs_info',
      stageEnteredAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
      customer: { leadId: 'lead-1' },
      salesperson: { id: 'sp-1', name: 'Sam' },
      financeManager: { id: 'fm-1', name: 'Riley' },
    }]));
    const stats = await runAiSalesRepSweep();
    expect(stats.dealNudges).toBe(1);
    expect(mockNote).toHaveBeenCalled();
    expect(sendStaffAttributedSms).not.toHaveBeenCalled();
  });
});
