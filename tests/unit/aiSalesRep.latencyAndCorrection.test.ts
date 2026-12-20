import {
  classifyHumanAttentionDeterministic,
  parseStructuredSalesRepReply,
  validateSalesRepReply,
} from '../../src/utils/aiSalesRepSafety';
import { coachingInstructionFromCorrection } from '../../src/services/aiSalesRepCorrection.service';

describe('sales rep one-call safety and training helpers', () => {
  it('detects human and identity requests without a model call', () => {
    expect(classifyHumanAttentionDeterministic('Can I talk to a real person?')).toBe('human_request');
    expect(classifyHumanAttentionDeterministic('Are you a bot?')).toBe('ai_identity_concern');
    expect(classifyHumanAttentionDeterministic('Is the Civic still there?')).toBe('none');
  });

  it('parses structured generation output with handoff and attention flags', () => {
    expect(parseStructuredSalesRepReply(JSON.stringify({
      reply: 'Want to come in today at 4?',
      handoff: false,
      attention: 'none',
    }))).toMatchObject({ text: 'Want to come in today at 4?', attention: 'none' });
    expect(parseStructuredSalesRepReply(JSON.stringify({
      reply: 'I will have someone call you.',
      handoff: true,
      handoffReason: 'Customer asked for a call',
      attention: 'human_request',
    }))).toMatchObject({ attention: 'human_request', handoffReason: 'Customer asked for a call' });
  });

  it('blocks SSN/DOB requests and opt-out language with deterministic checks', () => {
    expect(validateSalesRepReply('Please send your SSN and date of birth.').ok).toBe(false);
    expect(validateSalesRepReply('You have been unsubscribed from texts.').ok).toBe(false);
    expect(validateSalesRepReply('Want to come in tomorrow at 10?').ok).toBe(true);
  });

  it('builds a short coaching rule from a staff correction', () => {
    const instruction = coachingInstructionFromCorrection({
      customerMessage: 'Can I come Saturday?',
      draftText: 'We are open this weekend.',
      correctedText: 'Yes, Saturday at 11 works. Want me to hold that time?',
    });
    expect(instruction.length).toBeLessThanOrEqual(320);
    expect(instruction).toContain('Saturday at 11');
  });
});
