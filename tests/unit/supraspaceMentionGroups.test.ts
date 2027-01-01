import {
  canManageMentionGroups,
  conversationAllowsGroupMentionAccess,
  expandMentionedGroupMemberIds,
  extractGroupMentionIds,
  matchMentionedGroups,
  mentionGroupAliases,
  mentionGroupContentQueries,
  normalizeMentionGroupName,
  normalizeMentionHandle,
  slugifyMentionHandle,
} from '../../src/services/supraspaceMentionGroups.service';

const group = {
  _id: '665f0c0c0c0c0c0c0c0c0c0c',
  name: 'Lehi FMs',
  handle: 'lehi-fms',
  members: ['member-a', 'member-b', 'sender-1'],
};

describe('SupraSpace mention groups', () => {
  it('lets managers and admins manage groups', () => {
    expect(canManageMentionGroups({ role: 'admin' })).toBe(true);
    expect(canManageMentionGroups({ role: 'manager' })).toBe(true);
    expect(canManageMentionGroups({ role: 'employee' })).toBe(false);
  });

  it('builds a handle from a display name', () => {
    expect(slugifyMentionHandle("Lehi FM's")).toBe('lehi-fms');
    expect(normalizeMentionHandle(undefined, 'Lehi FMs')).toBe('lehi-fms');
    expect(normalizeMentionGroupName('  Lehi   FMs ')).toBe('Lehi FMs');
  });

  it('rejects reserved handles', () => {
    expect(() => normalizeMentionHandle('all')).toThrow('reserved');
  });

  it('matches structured tokens, names, and handles', () => {
    expect(extractGroupMentionIds('Ping @[Lehi FMs](group:665f0c0c0c0c0c0c0c0c0c0c) please')).toEqual([
      '665f0c0c0c0c0c0c0c0c0c0c',
    ]);
    expect(matchMentionedGroups('Need @Lehi FMs on this', [group]).map((item) => item.handle)).toEqual(['lehi-fms']);
    expect(matchMentionedGroups('Need @lehi-fms on this', [group])).toHaveLength(1);
    expect(matchMentionedGroups('Need @lehi fms on this', [group])).toHaveLength(1);
    expect(matchMentionedGroups('Need @Lehi FM\'s on this', [group])).toHaveLength(1);
    expect(matchMentionedGroups('Need @alice on this', [group])).toHaveLength(0);
  });

  it('prefers the longest group alias', () => {
    const short = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Lehi', handle: 'lehi', members: ['x'] };
    const matched = matchMentionedGroups('@Lehi FMs check this', [short, group]);
    expect(matched.map((item) => item.handle)).toEqual(['lehi-fms']);
  });

  it('expands every member of a mentioned group', () => {
    const ids = expandMentionedGroupMemberIds('@lehi-fms please review', [group]);
    expect([...ids].sort()).toEqual(['member-a', 'member-b', 'sender-1']);
  });

  it('still allows callers to limit expansion to a conversation', () => {
    const ids = expandMentionedGroupMemberIds(
      '@lehi-fms please review',
      [group],
      ['member-a', 'outsider', 'sender-1'],
    );
    expect([...ids].sort()).toEqual(['member-a', 'sender-1']);
  });

  it('does not pull outsiders into customer or read-only system chats', () => {
    expect(conversationAllowsGroupMentionAccess({ type: 'group', name: 'Sales Floor' })).toBe(true);
    expect(conversationAllowsGroupMentionAccess({ type: 'direct' })).toBe(true);
    expect(conversationAllowsGroupMentionAccess({ type: 'group', name: 'DayPulse Reports' })).toBe(false);
    expect(conversationAllowsGroupMentionAccess({ type: 'group', name: 'Shift Alerts' })).toBe(false);
    expect(conversationAllowsGroupMentionAccess({ type: 'group', metadata: { type: 'customer_concern' } })).toBe(false);
  });

  it('builds unread-mention queries for a member\'s groups', () => {
    const queries = mentionGroupContentQueries([group]);
    expect(queries.some((query) => query.content.test('hello @Lehi FMs'))).toBe(true);
    expect(queries.some((query) => query.content.test('hello @[Lehi FMs](group:665f0c0c0c0c0c0c0c0c0c0c)'))).toBe(true);
    expect(mentionGroupAliases(group)).toEqual(expect.arrayContaining(['Lehi FMs', 'lehi-fms', 'lehi fms']));
  });
});
