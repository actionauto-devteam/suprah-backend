import {
  aiCallsEnabled,
  consentRefusal,
  customerAskedForHuman,
  customerAskedToStopCalling,
  phonesMatch,
  preflightAiCall,
  replyLeavesTheBrief,
  restrictionRefusal,
  safeSpokenReply,
} from '../../src/services/aiStoreCallGates';

const ready = {
  enabled: true,
  connectionId: 'conn-1',
  relayUrl: 'wss://api.example.com/api/external-rep/conversation-relay',
  dealNumber: 354,
  purpose: 'Confirm the appointment',
  brief: 'Ask whether Saturday morning still works. Do not discuss price.',
};

describe('AI store call gates', () => {
  it('stays off unless DEAL_DESK_AI_CALLS_ENABLED is exactly true', () => {
    expect(aiCallsEnabled({})).toBe(false);
    expect(aiCallsEnabled({ DEAL_DESK_AI_CALLS_ENABLED: 'false' })).toBe(false);
    expect(aiCallsEnabled({ DEAL_DESK_AI_CALLS_ENABLED: 'true' })).toBe(true);
  });

  it('refuses when the kill switch is off', () => {
    expect(preflightAiCall({ ...ready, enabled: false })).toEqual({ ok: false, reason: 'disabled' });
  });

  it('refuses when the Call Control connection or relay URL is missing', () => {
    expect(preflightAiCall({ ...ready, connectionId: '' }).ok).toBe(false);
    expect(preflightAiCall({ ...ready, relayUrl: 'https://example.com' })).toEqual({ ok: false, reason: 'notConfigured' });
  });

  it('refuses lists and retries-shaped requests', () => {
    expect(preflightAiCall({ ...ready, dealNumber: [354, 355] as unknown as number })).toEqual({ ok: false, reason: 'list' });
    expect(preflightAiCall({ ...ready, deals: [354] })).toEqual({ ok: false, reason: 'list' });
    expect(preflightAiCall({ ...ready, phones: ['8015550100'] })).toEqual({ ok: false, reason: 'list' });
  });

  it('requires one deal or lead plus a brief', () => {
    expect(preflightAiCall({ ...ready, dealNumber: undefined })).toEqual({ ok: false, reason: 'missingTarget' });
    expect(preflightAiCall({ ...ready, brief: '' })).toEqual({ ok: false, reason: 'missingBrief' });
    expect(preflightAiCall(ready)).toEqual({ ok: true, dealNumber: 354, leadId: null });
  });

  it('matches the deal or lead phone on the last ten digits', () => {
    expect(phonesMatch('(801) 555-0100', '+18015550100')).toBe(true);
    expect(phonesMatch('8015550100', '8015550199')).toBe(false);
  });

  it('blocks STOP, revoked consent, missing consent, and a failed lookup', () => {
    expect(consentRefusal({ optedOut: true, consentStatus: 'granted', consented: true }, false)).toBe('stop');
    expect(consentRefusal({ optedOut: false, consentStatus: 'revoked', consented: false, revokedAt: new Date() }, false)).toBe('revoked');
    expect(consentRefusal({ optedOut: false, consentStatus: 'unknown', consented: false }, false)).toBe('noConsent');
    expect(consentRefusal(null, true)).toBe('lookupFailed');
    expect(consentRefusal({ optedOut: false, consentStatus: 'granted', consented: true }, false)).toBeNull();
  });

  it('blocks Do Not Contact and fails closed when that lookup fails', () => {
    expect(restrictionRefusal('restricted')).toBe('dnc');
    expect(restrictionRefusal('unavailable')).toBe('lookupFailed');
    expect(restrictionRefusal('allowed')).toBeNull();
  });

  it('hears a request for a person and a request to stop calling', () => {
    expect(customerAskedForHuman('Can I talk to a real person?')).toBe(true);
    expect(customerAskedToStopCalling('Please stop calling me')).toBe(true);
    expect(customerAskedForHuman('Saturday still works')).toBe(false);
  });

  it('does not let the spoken reply promise a price that is not in the brief', () => {
    const brief = 'Ask whether Saturday morning still works.';
    expect(replyLeavesTheBrief('I can do $18,000 and you are approved.', brief)).toBe(true);
    expect(safeSpokenReply('I can do $18,000 and you are approved.', brief)).toMatch(/sales rep/i);
    expect(safeSpokenReply('Does Saturday morning still work?', brief)).toBe('Does Saturday morning still work?');
  });
});
