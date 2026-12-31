import fs from 'fs';
import path from 'path';

jest.mock('../../src/models/lead.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findById: jest.fn(), updateOne: jest.fn(), find: jest.fn(), exists: jest.fn() } }));
jest.mock('../../src/models/communication.model', () => ({ CommunicationMessage: { findOne: jest.fn() } }));
jest.mock('../../src/models/WebChatMessage.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/utils/leadNote', () => ({ addLeadNoteAndNotify: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/utils/sendingWindow', () => ({ isWithinSendingHours: jest.fn(() => true) }));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn() }));

import Lead from '../../src/models/lead.model';
import { CommunicationMessage } from '../../src/models/communication.model';
import WebChatMessage from '../../src/models/WebChatMessage.model';
import { addLeadNoteAndNotify } from '../../src/utils/leadNote';
import { isWithinSendingHours } from '../../src/utils/sendingWindow';
import {
  REP_ACTIVE_ONE_LINER,
  getRepActiveState,
  holdAiForActiveRep,
  repActiveHoldEnabled,
  restoreNeedsReplyAfterAutomation,
} from '../../src/services/repActiveHold.service';
import { senderClearsNeedsReply } from '../../src/utils/leadActivity';
import { reviewRequestHoldEnabled, reviewRequestHoldMaxAgeHours, reviewRequestHoldReason } from '../../src/services/reviewRequestHold.service';

const LEAD = '507f1f77bcf86cd799439011';
const REP = '507f1f77bcf86cd799439022';
const ORG = '507f1f77bcf86cd799439033';
const HOUR = 60 * 60 * 1000;

function lean(value: any) {
  return { select: () => ({ lean: async () => value }) } as any;
}
function sorted(value: any) {
  return { sort: () => ({ select: () => ({ lean: async () => value }) }) } as any;
}

function setupLead(lead: any, sms: any = null, chat: any = null) {
  (Lead.findOne as jest.Mock).mockReturnValue(lean(lead));
  (CommunicationMessage.findOne as jest.Mock).mockReturnValue(sorted(sms));
  (WebChatMessage.findOne as jest.Mock).mockReturnValue(sorted(chat));
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.AI_REP_ACTIVE_HOLD_ENABLED;
  delete process.env.AI_REP_ACTIVE_WINDOW_HOURS;
  delete process.env.AI_REP_ACTIVE_ASSIGNED_COLD_HOURS;
  delete process.env.REVIEW_REQUEST_HOLD_ENABLED;
  (isWithinSendingHours as jest.Mock).mockReturnValue(true);
});

describe('Needs Reply: only a human team reply clears it', () => {
  it('does not treat AI, system, ack, or external-rep senders as human', () => {
    expect(senderClearsNeedsReply(REP)).toBe(true);
    for (const id of ['ai-agent', 'system', 'system-webchat-ack', 'external-rep', '', undefined]) {
      expect(senderClearsNeedsReply(id)).toBe(false);
    }
  });

  it('puts Needs Reply back when an automated message cleared it and no rep replied', async () => {
    const before = new Date(Date.now() - 10 * 60 * 1000);
    (Lead.findById as jest.Mock).mockReturnValue(lean({ followUp: {} }));
    (CommunicationMessage.findOne as jest.Mock).mockReturnValue(sorted(null));
    (WebChatMessage.findOne as jest.Mock).mockReturnValue(sorted(null));
    (Lead.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
    expect(await restoreNeedsReplyAfterAutomation(LEAD, ORG, before, new Date(Date.now() - 1000))).toBe(true);
    expect((Lead.updateOne as jest.Mock).mock.calls[0][1]).toEqual({ $set: { 'followUp.awaitingReplySince': before } });
  });

  it('leaves it cleared when a human rep replied while the automated message went out', async () => {
    const before = new Date(Date.now() - 10 * 60 * 1000);
    (Lead.findById as jest.Mock).mockReturnValue(lean({ followUp: {} }));
    (CommunicationMessage.findOne as jest.Mock).mockReturnValue(sorted({ createdAt: new Date(), sentBy: { userId: REP } }));
    (WebChatMessage.findOne as jest.Mock).mockReturnValue(sorted(null));
    expect(await restoreNeedsReplyAfterAutomation(LEAD, ORG, before, new Date(Date.now() - 5000))).toBe(false);
    expect(Lead.updateOne).not.toHaveBeenCalled();
  });

  it('leaves it cleared when a rep marked the lead "no reply needed" while the automated message went out', async () => {
    const before = new Date(Date.now() - 10 * 60 * 1000);
    (Lead.findById as jest.Mock).mockReturnValue(lean({ followUp: { lastAnsweredAt: new Date() } }));
    (CommunicationMessage.findOne as jest.Mock).mockReturnValue(sorted(null));
    (WebChatMessage.findOne as jest.Mock).mockReturnValue(sorted(null));
    expect(await restoreNeedsReplyAfterAutomation(LEAD, ORG, before, new Date(Date.now() - 5000))).toBe(false);
    expect(Lead.updateOne).not.toHaveBeenCalled();
  });

  it('guards the SMS, webchat and email AI send paths with the restore net', () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');
    expect(read('services/communication.service.ts')).toContain('restoreNeedsReplyAfterAutomation(leadId, opts.orgId, needsReplyBefore, needsReplyStartedAt)');
    expect(read('services/communication.service.ts')).toContain('await restoreNeedsReplyAfterAutomation(lead._id, orgId, needsReplyBefore, needsReplyStartedAt);');
    expect(read('controllers/webchat.controller.ts')).toContain('repHold.restoreNeedsReplyAfterAutomation');
    expect(read('controllers/lead.controller.ts')).toContain('restoreNeedsReplyAfterAutomation(lead._id, orgId, needsReplyBeforeEmail');
  });
});

describe('Rep-active hold', () => {
  it('is on by default, with a 12 hour window, and can be switched off', () => {
    expect(repActiveHoldEnabled()).toBe(true);
    process.env.AI_REP_ACTIVE_HOLD_ENABLED = 'false';
    expect(repActiveHoldEnabled()).toBe(false);
  });

  it('counts a rep who texted in the last 12 hours as active', async () => {
    setupLead({ _id: LEAD }, { createdAt: new Date(Date.now() - 3 * HOUR), sentBy: { userId: REP } });
    expect((await getRepActiveState(LEAD, ORG)).active).toBe(true);
  });

  it('is not active when the last human reply is older than the window', async () => {
    setupLead({ _id: LEAD, followUp: { lastRepResponseAt: new Date(Date.now() - 30 * HOUR) } });
    expect((await getRepActiveState(LEAD, ORG)).active).toBe(false);
    process.env.AI_REP_ACTIVE_WINDOW_HOURS = '48';
    expect((await getRepActiveState(LEAD, ORG)).active).toBe(true);
  });

  it('ignores AI messages when deciding whether a rep is active', async () => {
    setupLead({ _id: LEAD }, { createdAt: new Date(), sentBy: { userId: 'ai-agent' } });
    expect((await getRepActiveState(LEAD, ORG)).active).toBe(false);
  });

  it('sends the one-liner once per stretch, notes it, then stays silent', async () => {
    setupLead({ _id: LEAD }, { createdAt: new Date(Date.now() - HOUR), sentBy: { userId: REP } });
    const send = jest.fn().mockResolvedValue(true);
    (Lead.updateOne as jest.Mock).mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValue({ modifiedCount: 0 });
    const input = { organizationId: ORG, lead: { _id: LEAD }, channel: 'sms' as const, customerWaiting: true, sendOneLiner: send };
    expect(await holdAiForActiveRep(input)).toBe(true);
    expect(await holdAiForActiveRep(input)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(REP_ACTIVE_ONE_LINER);
    expect(addLeadNoteAndNotify).toHaveBeenCalledTimes(1);
  });

  it('does not send the one-liner in quiet hours, and lets the normal flow run when no rep is active', async () => {
    setupLead({ _id: LEAD }, { createdAt: new Date(Date.now() - HOUR), sentBy: { userId: REP } });
    (isWithinSendingHours as jest.Mock).mockReturnValue(false);
    (Lead.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
    const send = jest.fn().mockResolvedValue(true);
    expect(await holdAiForActiveRep({ organizationId: ORG, lead: { _id: LEAD }, channel: 'sms', customerWaiting: true, sendOneLiner: send })).toBe(true);
    expect(send).not.toHaveBeenCalled();

    setupLead({ _id: LEAD });
    expect(await holdAiForActiveRep({ organizationId: ORG, lead: { _id: LEAD }, channel: 'sms', customerWaiting: true, sendOneLiner: send })).toBe(false);
  });

  it('does nothing when the hold is switched off', async () => {
    process.env.AI_REP_ACTIVE_HOLD_ENABLED = 'off';
    setupLead({ _id: LEAD }, { createdAt: new Date(), sentBy: { userId: REP } });
    expect(await holdAiForActiveRep({ organizationId: ORG, lead: { _id: LEAD }, channel: 'sms', customerWaiting: true })).toBe(false);
  });

  it('is wired into SMS, webchat, email and proactive follow-up paths', () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');
    for (const p of ['services/communication.service.ts', 'controllers/webchat.controller.ts', 'services/aiEmailReply.service.ts', 'schedulers/aiLeadFollowup.scheduler.ts', 'schedulers/aiSalesRepSweep.scheduler.ts', 'services/crmAutomationAi.service.ts']) {
      expect(read(p)).toContain('holdAiForActiveRep(');
    }
  });
});

describe('Review request hold', () => {
  it('is on by default with a 7 day hold window', () => {
    expect(reviewRequestHoldEnabled()).toBe(true);
    expect(reviewRequestHoldMaxAgeHours()).toBe(168);
    process.env.REVIEW_REQUEST_HOLD_ENABLED = 'false';
    expect(reviewRequestHoldEnabled()).toBe(false);
  });

  it('holds while the customer has a message waiting for a reply', async () => {
    (Lead.find as jest.Mock).mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
    (Lead.exists as jest.Mock).mockResolvedValue({ _id: LEAD });
    const reason = await reviewRequestHoldReason({ organizationId: ORG, leadId: LEAD, customerBooking: { phone: '8015550100' } });
    expect(reason).toMatch(/waiting for a reply/);
  });

  it('holds while the customer has an open Deal Desk deal that is not signed', async () => {
    (Lead.find as jest.Mock).mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
    (Lead.exists as jest.Mock).mockResolvedValue(null);
    const exists = jest.fn().mockResolvedValue({ _id: 'deal' });
    (require('mongoose') as any).models.DealDeskDeal = { exists };
    const reason = await reviewRequestHoldReason({ organizationId: ORG, leadId: LEAD, customerBooking: { phone: '8015550100' } });
    expect(reason).toMatch(/open Deal Desk deal/);
    const query = exists.mock.calls[0][0];
    expect(query.stage).toEqual({ $nin: ['signed', 'funded', 'cancelled'] });
    delete (require('mongoose') as any).models.DealDeskDeal;
  });

  it('does not hold when nothing is open, or when switched off', async () => {
    (Lead.find as jest.Mock).mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
    (Lead.exists as jest.Mock).mockResolvedValue(null);
    (require('mongoose') as any).models.DealDeskDeal = { exists: jest.fn().mockResolvedValue(null) };
    expect(await reviewRequestHoldReason({ organizationId: ORG, leadId: LEAD, customerBooking: {} })).toBeNull();
    process.env.REVIEW_REQUEST_HOLD_ENABLED = 'false';
    expect(await reviewRequestHoldReason({ organizationId: ORG, leadId: LEAD, customerBooking: {} })).toBeNull();
    delete (require('mongoose') as any).models.DealDeskDeal;
  });

  it('is checked by the review request sweep for texts and emails', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/schedulers/reviewRequest.scheduler.ts'), 'utf8');
    expect(src.match(/reviewRequestHoldReason\(appointment\)/g)?.length).toBe(2);
  });
});
