jest.mock('../../src/models/AiConsent.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    find: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({}),
  },
}));
jest.mock('../../src/models/UserBlock.model', () => ({
  __esModule: true,
  default: {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    deleteOne: jest.fn(),
  },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock('../../src/models/ContentReport.model', () => ({
  __esModule: true,
  REPORT_SURFACES: ['supraspace', 'dispatch_chat', 'dispatch_channel', 'shipment_chat', 'support_chat', 'webchat', 'shop_assistant', 'supra_leo'],
  REPORT_REASONS: ['spam', 'harassment', 'hate', 'sexual', 'violence', 'self_harm', 'scam', 'ai_inaccurate', 'ai_harmful', 'other'],
  REPORT_STATUSES: ['open', 'resolved', 'dismissed'],
  default: {
    create: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    countDocuments: jest.fn(),
  },
}));

import mongoose from 'mongoose';
import AiConsent from '../../src/models/AiConsent.model';
import UserBlock from '../../src/models/UserBlock.model';
import User from '../../src/models/User.model';
import CrmUser from '../../src/models/CrmUser.model';
import { listAiProviders } from '../../src/services/aiProviders.service';
import { grantConsent, readConsent, revokeConsent, actorHasGrantedConsent } from '../../src/services/aiConsent.service';
import { blockUser, filterBlockedMessages, assertDirectMessageAllowed } from '../../src/services/userBlock.service';
import { resolveTargetPerson } from '../../src/services/appSafetyActor.service';
import { isMobileAppRequest, runWithMobileClient } from '../../src/utils/mobileClientContext';
import { shouldSkipThirdPartyAiForMobileSender } from '../../src/services/aiConsent.service';
import { APP_SAFETY_ERROR } from '../../src/utils/appSafetyErrors';

const lean = (value: unknown) => ({ lean: jest.fn().mockResolvedValue(value), select: jest.fn().mockReturnThis() });
const findRows = (value: unknown) => ({ sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(value) }) });

beforeAll(() => {
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
});

describe('app safety providers', () => {
  it('names Gemini, OpenAI, Anthropic, and the Grok webhook, plus the other live providers', () => {
    const ids = listAiProviders().map((provider) => provider.id);
    expect(ids).toEqual(expect.arrayContaining(['gemini', 'openai', 'anthropic', 'grok_webhook', 'groq', 'aws_bedrock']));
    expect(listAiProviders().find((provider) => provider.id === 'grok_webhook')?.name).toBe('Grok webhook');
  });
});

describe('mobile client detection', () => {
  it('treats the Capacitor user-agent markers and X-Suprah-Client as mobile', () => {
    expect(isMobileAppRequest({ headers: { 'user-agent': 'Mozilla SuprahiOSApp' } } as any)).toBe(true);
    expect(isMobileAppRequest({ headers: { 'user-agent': 'Mozilla SuprahAndroidApp' } } as any)).toBe(true);
    expect(isMobileAppRequest({ headers: { 'x-suprah-client': 'mobile' } } as any)).toBe(true);
    expect(isMobileAppRequest({ headers: { 'user-agent': 'Mozilla/5.0' } } as any)).toBe(false);
  });
});

describe('AI consent', () => {
  const subject = { organizationId: 'org-a', actorKind: 'user' as const, actorId: 'user-1', userId: 'user-1' };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns unknown consent and the provider list before a grant', async () => {
    (AiConsent.find as jest.Mock).mockReturnValue(findRows([]));
    const data = await readConsent(subject);
    expect(data.granted).toBe(false);
    expect(data.status).toBe('unknown');
    expect(data.providers.map((provider) => provider.id)).toContain('gemini');
  });

  it('grants and revokes consent for the signed-in actor', async () => {
    (AiConsent.findOneAndUpdate as jest.Mock).mockResolvedValue({});
    (AiConsent.find as jest.Mock).mockReturnValue(findRows([{ granted: true, status: 'granted', textVersion: '2026-12-29' }]));
    const granted = await grantConsent(subject);
    expect(granted.granted).toBe(true);
    expect(AiConsent.findOneAndUpdate).toHaveBeenCalled();

    (AiConsent.find as jest.Mock).mockReturnValue(findRows([{ granted: false, status: 'revoked' }]));
    const revoked = await revokeConsent(subject);
    expect(revoked.granted).toBe(false);
    expect(revoked.status).toBe('revoked');
  });

  it('does not treat another organization consent as a grant', async () => {
    (AiConsent.findOne as jest.Mock).mockReturnValue(lean(null));
    const granted = await actorHasGrantedConsent({
      organizationId: 'org-b',
      actorKind: 'user',
      actorId: 'user-1',
      userId: 'user-1',
      role: 'staff',
      isAdmin: false,
    });
    expect(granted).toBe(false);
    expect(AiConsent.findOne).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-b' }));
  });
});

describe('blocking', () => {
  const actor = {
    organizationId: 'org-a',
    actorKind: 'user' as const,
    actorId: 'user-1',
    userId: 'user-1',
    role: 'driver' as const,
    isAdmin: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('refuses to block a person from another organization', async () => {
    (User.findOne as jest.Mock).mockReturnValue(lean(null));
    (CrmUser.findOne as jest.Mock).mockReturnValue(lean(null));
    await expect(resolveTargetPerson('org-a', '64b0f0f0f0f0f0f0f0f0f0f0')).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(User.findOne).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-a' }));
  });

  it('can block the fictional teammate by CRM id inside the same dealership', async () => {
    (User.findOne as jest.Mock)
      .mockReturnValueOnce(lean(null))
      .mockReturnValueOnce(lean({ _id: '64b0f0f0f0f0f0f0f0f0f0ac', name: 'Demo Teammate' }));
    (CrmUser.findOne as jest.Mock).mockReturnValue(lean({
      _id: '64b0f0f0f0f0f0f0f0f0f0aa',
      fullName: 'Demo Teammate',
      email: 'teammate@example.com',
    }));
    (UserBlock.findOneAndUpdate as jest.Mock).mockResolvedValue({ _id: 'block-1' });
    const blocked = await blockUser({
      organizationId: 'org-a',
      actorKind: 'user',
      actorId: 'staff-1',
      userId: 'staff-1',
      crmUserId: '64b0f0f0f0f0f0f0f0f0f0ab',
      role: 'staff',
      isAdmin: true,
    }, '64b0f0f0f0f0f0f0f0f0f0aa');
    expect(blocked.blockedCrmUserId).toBe('64b0f0f0f0f0f0f0f0f0f0aa');
    expect(CrmUser.findOne).toHaveBeenCalledWith(expect.objectContaining({
      _id: '64b0f0f0f0f0f0f0f0f0f0aa',
      organizationId: 'org-a',
    }));
  });

  it('refuses a self-block', async () => {
    (User.findOne as jest.Mock).mockReturnValue(lean({ _id: 'user-1', name: 'Me', email: 'me@example.test' }));
    (CrmUser.findOne as jest.Mock).mockReturnValue(lean(null));
    await expect(blockUser(actor, 'user-1')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('hides messages from a blocked sender and rejects a blocked DM', async () => {
    (UserBlock.find as jest.Mock).mockReturnValue(lean([
      { blockedActorId: 'user-2', blockedUserId: 'user-2', blockedCrmUserId: null },
    ]));
    const visible = await filterBlockedMessages({
      organizationId: 'org-a',
      viewerIds: ['user-1'],
      messages: [{ senderId: 'user-2', content: 'hidden' }, { senderId: 'user-3', content: 'shown' }],
      senderIdOf: (message) => message.senderId,
    });
    expect(visible).toEqual([{ senderId: 'user-3', content: 'shown' }]);

    (UserBlock.findOne as jest.Mock).mockReturnValue(lean({ _id: 'block-1' }));
    await expect(assertDirectMessageAllowed({
      organizationId: 'org-a',
      senderIds: ['user-2'],
      recipientIds: ['user-1'],
    })).rejects.toMatchObject({ statusCode: 403, errorType: APP_SAFETY_ERROR.USER_BLOCKED });
  });
});

describe('mobile third-party AI skip', () => {
  it('skips Grok webhook delivery for a mobile sender without consent', async () => {
    (AiConsent.findOne as jest.Mock).mockReturnValue(lean(null));
    const skip = await runWithMobileClient(true, () => shouldSkipThirdPartyAiForMobileSender({
      organizationId: 'org-a',
      senderIds: ['crm-1'],
    }));
    expect(skip).toBe(true);
  });

  it('does not skip automated desktop or background delivery', async () => {
    const skip = await runWithMobileClient(false, () => shouldSkipThirdPartyAiForMobileSender({
      organizationId: 'org-a',
      senderIds: ['crm-1'],
    }));
    expect(skip).toBe(false);
  });
});
