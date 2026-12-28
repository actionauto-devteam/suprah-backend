import { decideAiInternalNote, shortAiPauseNote, aiInternalNoteFilterEnabled } from '../../src/utils/aiInternalNotePolicy';

describe('AI internal note keep vs drop', () => {
  const original = process.env.AI_INTERNAL_NOTE_FILTER;

  afterEach(() => {
    if (original === undefined) delete process.env.AI_INTERNAL_NOTE_FILTER;
    else process.env.AI_INTERNAL_NOTE_FILTER = original;
  });

  it('defaults the filter on', () => {
    delete process.env.AI_INTERNAL_NOTE_FILTER;
    expect(aiInternalNoteFilterEnabled()).toBe(true);
  });

  it('drops a note that only restates the customer message', () => {
    const decision = decideAiInternalNote('Customer asked about holiday hours and whether this is a real person.', {
      agentName: 'Anna',
      kind: 'milestone',
    });
    expect(decision.keep).toBe(false);
  });

  it('keeps a short pause alert with a few-word reason and no paraphrase', () => {
    const decision = decideAiInternalNote('Jordan is questioning whether this conversation is automated. Anna is paused — a human needs to respond.', {
      agentName: 'Anna',
      kind: 'handoff',
      mentionPrefix: '@Keaton, ',
    });
    expect(decision.keep).toBe(true);
    expect(decision.text).toBe('@Keaton, Anna paused, needs a human reply — asked if automated');
    expect(decision.text.toLowerCase()).not.toContain('questioning whether');
  });

  it('keeps a sold-car alert so a rep does not miss it', () => {
    const decision = decideAiInternalNote('The Camry the customer asked about has sold.', {
      agentName: 'Anna',
      kind: 'milestone',
    });
    expect(decision.keep).toBe(true);
    expect(decision.text).toMatch(/sold car/i);
  });

  it('keeps appointment and buy-signal notes', () => {
    expect(decideAiInternalNote('Booked a test drive for Saturday 10am', { kind: 'milestone' }).keep).toBe(true);
    expect(decideAiInternalNote('Customer is ready to buy and asked for a deposit', { kind: 'milestone' }).keep).toBe(true);
  });

  it('builds the short pause line', () => {
    expect(shortAiPauseNote('Anna', 'Customer requested a human')).toBe('Anna paused, needs a human reply — asked for a person');
  });
});
