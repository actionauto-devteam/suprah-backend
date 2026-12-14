import { audioView, cleanEmoji, clientAudioPolicy, parseLayout, parseTheme, recentReactions, roomSync } from '../../src/services/suprahMeetExperience.service';
import { createShareToken, isShareToken, publicDealView, snapshotDeal, teamDealView } from '../../src/services/suprahMeetDealContext';
import { dealLinkPassMatches } from '../../src/services/suprahMeetDealLink.policy';
import { buildCreateMeetingInput, echoReductionRejected } from '../../src/services/suprahMeetAws.service';

describe('meeting room experience', () => {
  it('defaults noise cancellation, volume leveling, and echo reduction on', () => {
    const audio = audioView({});
    expect(audio).toMatchObject({ noiseCancellation: true, volumeLeveling: true, echoReduction: true });
    expect(audio.clientAudio).toMatchObject({
      noiseSuppression: true, autoGainControl: true, echoCancellation: true, voiceFocus: true, echoReduction: true,
    });
    expect(audio.clientAudio.volumeLeveling).toMatchObject({ enabled: true, maxGainDb: 12, targetRms: 0.08 });
  });

  it('turns the local processors off when the host disables them, and keeps echo cancellation', () => {
    const policy = clientAudioPolicy({ noiseCancellation: false, volumeLeveling: false, echoReduction: false });
    expect(policy.noiseSuppression).toBe(false);
    expect(policy.voiceFocus).toBe(false);
    expect(policy.autoGainControl).toBe(false);
    expect(policy.volumeLeveling).toEqual({ enabled: false });
    expect(policy.echoCancellation).toBe(true);
  });

  it('accepts the shared layouts and themes and rejects unknown ones', () => {
    expect(parseLayout('Together')).toBe('together');
    expect(parseLayout('classroom')).toBe('classroom');
    expect(parseTheme(undefined, 'slate')).toBe('slate');
    expect(parseTheme('Showroom')).toBe('showroom');
    expect(() => parseLayout('grid')).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => parseTheme('neon')).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects reactions that are empty or markup', () => {
    expect(cleanEmoji('  👍 ')).toBe('👍');
    expect(() => cleanEmoji('<img>')).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => cleanEmoji('   ')).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it('keeps only fresh reactions and raised hands in the room sync payload', () => {
    const now = Date.parse('2026-12-14T20:00:00Z');
    const view = roomSync({
      participants: [
        { crmUserId: 'host', fullName: 'Host', handRaised: true, handRaisedAt: new Date(now - 1000) },
        { guestId: 'g1', fullName: 'Guest', handRaised: true, leftAt: new Date(now) },
      ],
      signals: { reactions: [
        { id: 'old', emoji: '👍', name: 'Host', participantId: 'host', at: new Date(now - 20_000) },
        { id: 'new', emoji: '🎉', name: 'Host', participantId: 'host', at: new Date(now - 1000) },
      ] },
    }, now);
    expect(view.experience).toMatchObject({ layout: 'conference', theme: 'default', updatedBy: null });
    expect(view.hands).toEqual([{ participantId: 'host', name: 'Host', raised: true, at: new Date(now - 1000).toISOString() }]);
    expect(recentReactions({ signals: view && { reactions: [
      { id: 'new', emoji: '🎉', name: 'Host', participantId: 'host', at: new Date(now - 1000) },
    ] } }, now)).toHaveLength(1);
    expect(view.reactions.map((reaction) => reaction.id)).toEqual(['new']);
  });
});

describe('deal meeting context', () => {
  const deal = {
    _id: 'deal-1',
    dealNumber: 42,
    stage: 'in_fi',
    customer: { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' },
    vehicle: { year: 2021, make: 'Honda', model: 'Civic' },
    fourSquare: { purchaseType: 'finance' },
    analysis: { amountFinanced: 18000 },
    salesperson: { name: 'Sam Sales' },
    financeManager: { name: 'Fran Finance' },
  };

  it('snapshots the deal and hides price and email from the customer view', () => {
    const meeting = { shareActive: true, dealRef: snapshotDeal(deal) };
    expect(teamDealView(meeting)).toMatchObject({
      id: 'deal-1', dealNumber: 42, customerName: 'Jane Doe', customerEmail: 'jane@example.com',
      vehicleLabel: '2021 Honda Civic', purchaseType: 'finance', amountFinanced: 18000,
      stage: 'in_fi', salespersonName: 'Sam Sales', financeManagerName: 'Fran Finance', shareActive: true,
    });
    expect(publicDealView(meeting)).toEqual({
      id: 'deal-1', dealNumber: 42, customerName: 'Jane Doe', vehicleLabel: '2021 Honda Civic', purchaseType: 'finance',
    });
  });

  it('issues 256-bit share tokens and only accepts that shape', () => {
    const a = createShareToken();
    const b = createShareToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(isShareToken(a)).toBe(true);
    expect(isShareToken('MEET-1234')).toBe(false);
    expect(isShareToken(`${a}extra`)).toBe(false);
  });

  it('matches a deal-link pass only while the link is active and the nonce is current', () => {
    const meeting = { dealRef: { dealId: 'deal-1' }, shareActive: true, dealLinkNonce: 2 };
    expect(dealLinkPassMatches(meeting, { dealLink: true, dealLinkNonce: 2 })).toBe(true);
    expect(dealLinkPassMatches(meeting, { dealLink: true, dealLinkNonce: 1 })).toBe(false);
    expect(dealLinkPassMatches({ ...meeting, shareActive: false }, { dealLink: true, dealLinkNonce: 2 })).toBe(false);
    expect(dealLinkPassMatches({ shareActive: true, dealLinkNonce: 2 }, { dealLink: true, dealLinkNonce: 2 })).toBe(false);
  });
});

describe('Chime room audio', () => {
  it('requests server echo reduction unless the room turned it off', () => {
    expect(buildCreateMeetingInput('meeting-1', 'token-1', true).MeetingFeatures).toEqual({
      Audio: { EchoReduction: 'AVAILABLE' },
    });
    expect(buildCreateMeetingInput('meeting-1', 'token-1', false).MeetingFeatures).toBeUndefined();
  });

  it('treats an echo-reduction rejection as retryable and leaves other errors alone', () => {
    expect(echoReductionRejected({ name: 'BadRequestException', message: 'EchoReduction is not enabled' })).toBe(true);
    expect(echoReductionRejected({ name: 'AccessDeniedException', message: 'not allowed' })).toBe(false);
  });
});
