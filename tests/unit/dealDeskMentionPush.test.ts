import { NOTIFICATION_TYPES } from '../../src/constants/notificationTypes';
import { dealDeskMentionPushEnabled } from '../../src/services/dealDesk/flags';
import {
  buildDealDeskMentionPush,
  mentionPreview,
  resolveMentionRecipients,
  MentionPerson,
} from '../../src/services/dealDesk/mentionResolve';

const mockGetSettings = jest.fn();
const mockCrmFind = jest.fn();
const mockUserFind = jest.fn();
const mockNotifCreate = jest.fn();
const mockSend = jest.fn();
const mockSamePerson = jest.fn();
const mockEmitToUser = jest.fn();
const mockEmitToCrmUser = jest.fn();

jest.mock('../../src/services/dealDesk/access', () => {
  const actual = jest.requireActual('../../src/services/dealDesk/access');
  return {
    ...actual,
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
  };
});
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockCrmFind(...args) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockUserFind(...args) },
}));
jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  NOTIFICATION_CATEGORIES: ['crm'],
  default: { create: (...args: unknown[]) => mockNotifCreate(...args) },
}));
jest.mock('../../src/services/crmPush.service', () => ({
  __esModule: true,
  default: { sendToUsers: (...args: unknown[]) => mockSend(...args) },
}));
jest.mock('../../src/utils/samePersonIds', () => ({
  samePersonIds: (...args: unknown[]) => mockSamePerson(...args),
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  emitToUser: (...args: unknown[]) => mockEmitToUser(...args),
  emitToCrmUser: (...args: unknown[]) => mockEmitToCrmUser(...args),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { notifyDealDeskMentions } from '../../src/services/dealDesk/mentionPush';

const FLAG = 'DEAL_DESK_MENTION_PUSH';
const org = '64b0000000000000000000aa';
const otherOrg = '64b0000000000000000000bb';
const author = '64b000000000000000000001';
const linkedAuthor = '64b000000000000000000011';
const finn = '64b000000000000000000002';
const sam = '64b000000000000000000003';
const alexRivera = '64b000000000000000000004';
const alexChen = '64b000000000000000000005';
const outsider = '64b000000000000000000006';
const reviewer = '64b000000000000000000007';
const inactive = '64b000000000000000000008';
const dealId = '64b0000000000000000000dd';

const person = (id: string, fullName: string, extra: Partial<MentionPerson> = {}): MentionPerson => ({
  id,
  organizationId: org,
  fullName,
  role: 'employee',
  isActive: true,
  ...extra,
});

const deal = {
  salesperson: { id: author },
  financeManager: { id: finn },
};

const openSettings = { reviewerIds: [] as string[], financeManagerIds: [] as string[], managerIds: [] as string[] };

function recipients(over: Partial<Parameters<typeof resolveMentionRecipients>[0]> = {}) {
  return resolveMentionRecipients({
    body: '',
    mentions: [],
    authorIds: [author, linkedAuthor],
    orgId: org,
    deal,
    settings: openSettings,
    people: [
      person(author, 'Avery Author', { username: 'avery' }),
      person(linkedAuthor, 'Avery Author', { username: 'avery.main' }),
      person(finn, 'Finn Finance', { username: 'finn' }),
      person(sam, 'Sam Sales', { username: 'sam' }),
      person(alexRivera, 'Alex Rivera', { role: 'manager', username: 'arivera' }),
      person(alexChen, 'Alex Chen', { role: 'manager', username: 'achen' }),
      person(outsider, 'Olivia Outside', { organizationId: otherOrg, role: 'admin', username: 'olivia' }),
      person(reviewer, 'Riley Reviewer', { username: 'riley' }),
      person(inactive, 'Ira Inactive', { isActive: false, role: 'manager', username: 'ira' }),
    ],
    ...over,
  });
}

describe('deal desk mention resolution', () => {
  test('uses structured ids, drops the author and anyone who cannot view the deal, and dedupes', () => {
    const ids = recipients({
      mentions: [finn, finn.toUpperCase(), author, linkedAuthor, sam, outsider, 'not-an-id', reviewer],
      settings: { ...openSettings, reviewerIds: [reviewer] },
    });
    expect(ids.sort()).toEqual([finn, reviewer].sort());
  });

  test('resolves a unique @Name and a @[Name](id) token, and ignores @all and email addresses', () => {
    expect(recipients({ body: 'Hey @Finn Finance can you look?' })).toEqual([finn]);
    expect(recipients({ body: `@[Finn Finance](${finn}) the structure is ready` })).toEqual([finn]);
    expect(recipients({ body: '@all please review, and email finn@example.com' })).toEqual([]);
    expect(recipients({ body: '@Finn', mentions: [finn] })).toEqual([finn]);
  });

  test('does not notify on a shared first name, and does notify on a unique full name', () => {
    expect(recipients({ body: '@Alex can you check this deal?' })).toEqual([]);
    expect(recipients({ body: '@Alex Rivera the lender is asking' })).toEqual([alexRivera]);
  });

  test('keeps a mention inside the organization even when another org has the same name', () => {
    const ids = recipients({
      body: '@Olivia Outside',
      mentions: [outsider],
      people: [
        person(finn, 'Finn Finance'),
        person(outsider, 'Olivia Outside', { organizationId: otherOrg, role: 'admin' }),
      ],
    });
    expect(ids).toEqual([]);
  });

  test('excludes the author when the text @mentions their own name', () => {
    expect(recipients({ body: '@Avery Author note to self' })).toEqual([]);
  });
});

describe('deal desk mention push payload', () => {
  const previousUrl = process.env.FRONTEND_URL;

  afterAll(() => {
    if (previousUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = previousUrl;
  });

  test('builds an absolute deal URL from FRONTEND_URL and strips SSN, DOB, and card data from the preview', () => {
    const secret = 'SSN 123-45-6789 DOB: 04/02/1990 FICO 640 card 4111 1111 1111 1111';
    const filler = ' Need the stip before funding.'.repeat(8);
    const payload = buildDealDeskMentionPush({
      dealNumber: 1042,
      authorName: 'Avery Author',
      body: `${secret}${filler}`,
      dealId,
      frontendUrl: 'https://www.suprah-app.com/',
    });
    expect(payload).toEqual({
      title: 'Deal #1042 - Avery Author mentioned you',
      body: payload.body,
      tag: `deal-mention:${dealId}`,
      data: {
        url: `https://www.suprah-app.com/crm/deal-desk/${dealId}`,
        dealId,
      },
    });
    expect(Object.keys(payload)).toEqual(['title', 'body', 'tag', 'data']);
    expect(Object.keys(payload.data)).toEqual(['url', 'dealId']);
    expect(payload).not.toHaveProperty('conversationId');
    expect(payload).not.toHaveProperty('url');
    expect(payload.body.length).toBeLessThanOrEqual(120);
    expect(payload.body).not.toMatch(/123-45-6789/);
    expect(payload.body).not.toMatch(/04\/02\/1990/);
    expect(payload.body).not.toMatch(/4111/);
    expect(payload.body).not.toMatch(/\b640\b/);
    expect(mentionPreview('short note')).toBe('short note');
  });
});

describe('DEAL_DESK_MENTION_PUSH', () => {
  const previous = process.env[FLAG];

  afterEach(() => {
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
    jest.clearAllMocks();
  });

  test.each(['false', '0', 'off', 'no', 'OFF'])('%s disables the push', (value) => {
    process.env[FLAG] = value;
    expect(dealDeskMentionPushEnabled()).toBe(false);
  });

  test('unset or blank leaves the push on', () => {
    delete process.env[FLAG];
    expect(dealDeskMentionPushEnabled()).toBe(true);
    process.env[FLAG] = '   ';
    expect(dealDeskMentionPushEnabled()).toBe(true);
  });

  test('registers an in-app notification type', () => {
    expect((NOTIFICATION_TYPES as readonly string[]).includes('deal_desk_mention')).toBe(true);
  });
});

describe('notifyDealDeskMentions', () => {
  const previousFlag = process.env[FLAG];
  const previousUrl = process.env.FRONTEND_URL;

  beforeEach(() => {
    delete process.env[FLAG];
    process.env.FRONTEND_URL = 'https://www.suprah-app.com';
    mockGetSettings.mockResolvedValue(openSettings);
    mockSamePerson.mockImplementation(async (_org: string, id: string) => [id, linkedAuthor]);
    mockNotifCreate.mockResolvedValue({ _id: 'notice-1', toObject() { return { _id: 'notice-1' }; } });
    mockSend.mockResolvedValue({ sent: 2, failed: 0, subscriptions: 2 });
    mockUserFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    const roster = [
      { _id: author, fullName: 'Avery Author', username: 'avery', role: 'employee', organizationId: org, isActive: true, email: 'avery@example.com' },
      { _id: finn, fullName: 'Finn Finance', username: 'finn', role: 'employee', organizationId: org, isActive: true, email: 'finn@example.com' },
      { _id: sam, fullName: 'Sam Sales', username: 'sam', role: 'employee', organizationId: org, isActive: true, email: 'sam@example.com' },
    ];
    mockCrmFind.mockImplementation(() => ({
      select: () => ({
        lean: async () => roster,
        limit: () => ({ lean: async () => roster }),
      }),
    }));
  });

  afterEach(() => {
    if (previousFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previousFlag;
    if (previousUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = previousUrl;
    jest.clearAllMocks();
  });

  test('sends one push per mentioned viewer and records the in-app notice', async () => {
    await notifyDealDeskMentions({
      deal: { _id: dealId, organizationId: org, dealNumber: 1042, ...deal },
      actor: { id: author, name: 'Avery Author', orgId: org },
      body: '@Finn Finance the SSN 123-45-6789 is on the app',
      mentions: [finn, author, sam, outsider],
    });

    expect(mockCrmFind).toHaveBeenCalledWith(expect.objectContaining({ organizationId: org }));
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sent = mockSend.mock.calls[0][1];
    expect(mockSend).toHaveBeenCalledWith([finn], sent);
    expect(sent).toEqual({
      title: 'Deal #1042 - Avery Author mentioned you',
      body: sent.body,
      tag: `deal-mention:${dealId}`,
      data: {
        url: `https://www.suprah-app.com/crm/deal-desk/${dealId}`,
        dealId,
      },
    });
    expect(sent).not.toHaveProperty('conversationId');
    expect(sent.data).not.toHaveProperty('messageId');
    expect(sent.body).not.toMatch(/123-45-6789/);
    expect(mockNotifCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: finn,
      organizationId: org,
      type: 'deal_desk_mention',
      category: 'crm',
      metadata: { dealId, route: `/crm/deal-desk/${dealId}` },
    }));
    expect(mockEmitToCrmUser).toHaveBeenCalledWith(finn, 'crm:notification:new', expect.anything());
    expect(mockEmitToUser).toHaveBeenCalledWith(finn, 'notification:new', expect.anything());
  });

  test('does not query or push when the flag is off', async () => {
    process.env[FLAG] = '0';
    await notifyDealDeskMentions({
      deal: { _id: dealId, organizationId: org, dealNumber: 1042, ...deal },
      actor: { id: author, name: 'Avery Author', orgId: org },
      body: '@Finn Finance',
      mentions: [finn],
    });
    expect(mockCrmFind).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockNotifCreate).not.toHaveBeenCalled();
  });

  test('a push failure does not reject', async () => {
    mockSend.mockRejectedValue(new Error('push down'));
    mockNotifCreate.mockRejectedValue(new Error('db down'));
    await expect(notifyDealDeskMentions({
      deal: { _id: dealId, organizationId: org, dealNumber: 1042, ...deal },
      actor: { id: author, name: 'Avery Author', orgId: org },
      body: '@Finn Finance',
      mentions: [finn],
    })).resolves.toBeUndefined();
  });

  test('a main-account user id is delivered to the linked CRM user', async () => {
    const mainUser = '64b000000000000000000099';
    mockUserFind.mockReturnValue({
      select: () => ({ lean: async () => [{ _id: mainUser, email: 'Finn@Example.com' }] }),
    });
    await notifyDealDeskMentions({
      deal: { _id: dealId, organizationId: org, dealNumber: 1042, ...deal },
      actor: { id: author, name: 'Avery Author', orgId: org },
      body: 'please review',
      mentions: [mainUser],
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toEqual([finn]);
    expect(mockSend.mock.calls[0][1].data).toEqual({
      url: `https://www.suprah-app.com/crm/deal-desk/${dealId}`,
      dealId,
    });
  });
});
