jest.mock('../../src/utils/conversationOwnership', () => ({
  isAutomatedActor: (userId: unknown) => ['ai-agent', 'system', 'system-webchat-ack'].includes(String(userId || '')),
}));

jest.mock('../../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
}));

import fs from 'fs';
import path from 'path';
import { senderClearsNeedsReply } from '../../src/utils/leadActivity';

describe('needs-reply stays set after AI or automation replies', () => {
  it('treats only a human sender as clearing needs-reply', () => {
    expect(senderClearsNeedsReply('507f1f77bcf86cd799439011')).toBe(true);
    expect(senderClearsNeedsReply('ai-agent')).toBe(false);
    expect(senderClearsNeedsReply('system')).toBe(false);
    expect(senderClearsNeedsReply('system-webchat-ack')).toBe(false);
    expect(senderClearsNeedsReply('')).toBe(false);
  });

  it('does not record an AI SMS reply as a human answer', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/services/communication.service.ts'), 'utf8');
    expect(source).toContain('senderClearsNeedsReply(opts.user?.userId)');
    expect(source).toContain('An AI reply does not clear needs-reply');
  });

  it('does not clear needs-reply when the webchat AI sends', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/controllers/webchat.controller.ts'), 'utf8');
    expect(source).toContain('AI webchat replies leave needs-reply set until a human answers');
    const aiSend = source.slice(source.indexOf('aiDispatchPending: false'), source.indexOf('notifyHandoff:'));
    expect(aiSend).not.toContain('recordLeadAnswered');
    expect(aiSend).not.toContain('lastRepResponseAt');
  });

  it('does not clear needs-reply when the email AI sends', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/controllers/lead.controller.ts'), 'utf8');
    expect(source).toContain('if (senderClearsNeedsReply(userId)) await recordLeadAnswered(lead._id, orgId)');
  });

  it('keeps the inbox needs-reply filter and count on awaitingReplySince', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/controllers/lead.controller.ts'), 'utf8');
    expect(source).toContain("if (req.query.needsReply === 'true')");
    expect(source).toContain("'followUp.awaitingReplySince': { $ne: null }");
    expect(source).toContain('export const getNeedsReplyCount');
  });
});
