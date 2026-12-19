const mockFindOne = jest.fn();
const mockFind = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockAuditCreate = jest.fn();

jest.mock('../../src/models/SupraSpaceAgentConfig.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockFindOne(...args),
    find: (...args: unknown[]) => mockFind(...args),
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
    updateOne: async () => ({}),
  },
}));
jest.mock('../../src/models/AuditLog.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockAuditCreate(...args) },
}));
const mockCrmFind = jest.fn();
const mockCrmCount = jest.fn();
const mockOrgFindById = jest.fn();
const mockUserFindOne = jest.fn();

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    find: (...args: unknown[]) => mockCrmFind(...args),
    countDocuments: (...args: unknown[]) => mockCrmCount(...args),
  },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockUserFindOne(...args) },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));
const mockSystemFindOne = jest.fn();
const mockSystemFindOneAndUpdate = jest.fn();
const mockSystemUpdateOne = jest.fn();
jest.mock('../../src/models/SystemConfig.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockSystemFindOne(...args),
    findOneAndUpdate: (...args: unknown[]) => mockSystemFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockSystemUpdateOne(...args),
  },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import mongoose from 'mongoose';
import { encryptPii, ensurePiiKeysReady } from '../../src/services/dealDesk/pii';
import {
  createMemoryPiiKeyStoreForTests,
  resetPiiKeyProviderForTests,
  setPiiKeyStoreForTests,
} from '../../src/services/dealDesk/piiKeyProvider';
import {
  getPublicAgentConfig,
  resolveAgentWebhookDelivery,
  saveAgentConfig,
  savePlatformAgentConfig,
  searchOrgUsers,
  toPublicAgentConfig,
  userCanEditAgentConfig,
  userCanManageOrgBilling,
  userCanToggleGrok,
} from '../../src/services/supraspaceAgentSettings.service';

const ORG_ID = '665f0c0d0d0d0d0d0d0d0d0d';
const PLAINTEXT = 'db-webhook-secret-value';

describe('SupraSpace agent settings', () => {
  beforeAll(() => {
    process.env.DEAL_PII_KEY = 'ab'.repeat(32);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuditCreate.mockResolvedValue({});
    mockFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    mockSystemFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    mockSystemFindOneAndUpdate.mockResolvedValue({});
    mockSystemUpdateOne.mockResolvedValue({});
  });

  it('never returns the webhook secret or its ciphertext', async () => {
    const ciphertext = encryptPii(PLAINTEXT);
    expect(ciphertext).toBeTruthy();
    const stored = {
      webhookUrl: 'https://hooks.example.test/grok',
      webhookSecretCiphertext: ciphertext,
      enabled: true,
      updatedById: '665f0c0c0c0c0c0c0c0c0c0c',
      updatedByName: 'Ada Lovelace',
      updatedAt: new Date('2026-12-19T03:00:00.000Z'),
    };
    const view = toPublicAgentConfig(stored);
    const viewJson = JSON.stringify(view);
    expect(viewJson).not.toContain(PLAINTEXT);
    expect(viewJson).not.toContain(String(ciphertext));
    expect(view).toEqual({
      webhookUrl: 'https://hooks.example.test/grok',
      enabled: true,
      hasSecret: true,
      grokToggleUserIds: [],
      grokToggleUsers: [],
      updatedBy: { id: '665f0c0c0c0c0c0c0c0c0c0c', name: 'Ada Lovelace' },
      updatedAt: '2026-12-19T03:00:00.000Z',
      scope: 'organization',
      platformDefaultActive: false,
      inheritsPlatformDefault: false,
      hideWebhookFields: false,
      canEditWebhook: true,
      canEditPlatformDefault: false,
    });

    mockFindOne.mockResolvedValue(null);
    mockFindOneAndUpdate.mockImplementation((_query: unknown, update: { $set: Record<string, unknown> }) => ({
      lean: async () => ({ ...update.$set, updatedAt: stored.updatedAt }),
    }));

    const saved = await saveAgentConfig({
      organizationId: ORG_ID,
      actorId: '665f0c0c0c0c0c0c0c0c0c0c',
      actorName: 'Ada Lovelace',
      webhookUrl: 'https://hooks.example.test/grok',
      webhookSecret: PLAINTEXT,
      enabled: true,
    });
    const savedJson = JSON.stringify(saved);
    expect(savedJson).not.toContain(PLAINTEXT);
    const written = mockFindOneAndUpdate.mock.calls[0][1].$set.webhookSecretCiphertext as string;
    expect(written.startsWith('v2:env:') || written.startsWith('v1:')).toBe(true);
    expect(written).not.toBe(PLAINTEXT);
    expect(savedJson).not.toContain(written);
    const audit = mockAuditCreate.mock.calls[0][0];
    const auditJson = JSON.stringify(audit);
    expect(auditJson).not.toContain(PLAINTEXT);
    expect(auditJson).not.toContain(written);
    expect(audit.changes).toEqual({
      webhookUrl: 'https://hooks.example.test/grok',
      enabled: true,
      secretChanged: true,
      grokToggleUserIds: [],
    });
  });

  it('lets the env URL and secret override the saved values', async () => {
    mockFindOne.mockReturnValue({
      lean: async () => ({
        webhookUrl: 'https://db.example.test/hook',
        webhookSecretCiphertext: encryptPii('db-secret'),
        enabled: false,
      }),
    });
    const delivery = await resolveAgentWebhookDelivery({
      organizationId: ORG_ID,
      env: {
        SUPRASPACE_AGENT_WEBHOOK_URL: 'https://env.example.test/hook',
        SUPRASPACE_AGENT_WEBHOOK_SECRET: 'env-secret',
      },
    });
    expect(delivery).toEqual({
      url: 'https://env.example.test/hook',
      secret: 'env-secret',
      active: true,
    });
    expect(mockFindOne).not.toHaveBeenCalled();
  });

  it('keeps each organization\'s Grok list and webhook on its own record', async () => {
    const orgA = '665f0c0a0a0a0a0a0a0a0a0a';
    const orgB = '665f0c0b0b0b0b0b0b0b0b0b';
    mockFindOne.mockImplementation((query: { organizationId?: string }) => ({
      select: () => ({
        lean: async () => ({ grokToggleUserIds: query.organizationId === orgA ? ['user-a'] : ['user-b'] }),
      }),
      lean: async () => ({
        organizationId: query.organizationId,
        webhookUrl: query.organizationId === orgA ? 'https://a.example.test/hook' : 'https://b.example.test/hook',
        webhookSecretCiphertext: query.organizationId === orgA ? 'v1:cipher-a' : 'v1:cipher-b',
        enabled: true,
        grokToggleUserIds: query.organizationId === orgA ? ['user-a'] : ['user-b'],
      }),
    }));
    const crmQuery: { select: () => typeof crmQuery; limit: () => typeof crmQuery; lean: () => Promise<unknown[]> } = {
      select: () => crmQuery,
      limit: () => crmQuery,
      lean: async () => [],
    };
    mockCrmFind.mockReturnValue(crmQuery);

    const configA = await getPublicAgentConfig(orgA);
    const configB = await getPublicAgentConfig(orgB);
    expect(configA.webhookUrl).toBe('https://a.example.test/hook');
    expect(configB.webhookUrl).toBe('https://b.example.test/hook');
    expect(configA.grokToggleUserIds).toEqual(['user-a']);
    expect(configB.grokToggleUserIds).toEqual(['user-b']);
    expect(JSON.stringify(configA)).not.toContain('cipher-a');
    expect(JSON.stringify(configB)).not.toContain('cipher-b');
    expect(mockFindOne).toHaveBeenCalledWith({ organizationId: orgA });
    expect(mockFindOne).toHaveBeenCalledWith({ organizationId: orgB });

    await expect(userCanToggleGrok({ _id: 'user-a', organizationId: orgA, role: 'employee' })).resolves.toBe(true);
    await expect(userCanToggleGrok({ _id: 'user-a', organizationId: orgB, role: 'employee' })).resolves.toBe(false);
    await expect(userCanToggleGrok({ _id: 'user-b', organizationId: orgA, role: 'admin' })).resolves.toBe(false);

    mockOrgFindById.mockReturnValue({ select: () => ({ lean: async () => ({ ownerId: 'owner-a' }) }) });
    mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    await expect(userCanEditAgentConfig({ _id: 'admin-a', organizationId: orgA, role: 'admin' })).resolves.toBe(true);
    await expect(userCanEditAgentConfig({ _id: 'staff-a', organizationId: orgA, role: 'employee', email: 'staff@example.test' })).resolves.toBe(false);

    const matches = await searchOrgUsers(orgA, 'Ada');
    expect(mockCrmFind).toHaveBeenCalledWith(expect.objectContaining({ organizationId: orgA }));
    expect(matches).toEqual([]);
  });

  it('returns false from the conversation-list Grok helper when a lookup throws', async () => {
    mockFindOne.mockImplementation(() => {
      throw new Error('toggle list lookup failed');
    });
    mockCrmFind.mockImplementation(() => {
      throw new Error('env toggle lookup failed');
    });
    mockOrgFindById.mockImplementation(() => {
      throw new Error('organization lookup failed');
    });

    await expect(userCanToggleGrok({
      _id: '665f0c0c0c0c0c0c0c0c0c0c',
      organizationId: ORG_ID,
      role: 'employee',
      email: 'staff@example.test',
    })).resolves.toBe(false);
  });

  it('still treats a CRM admin as a billing manager when a lookup throws', async () => {
    mockOrgFindById.mockImplementation(() => {
      throw new Error('organization lookup failed');
    });
    await expect(userCanManageOrgBilling({
      _id: 'admin-a',
      organizationId: ORG_ID,
      role: 'admin',
      email: 'admin@example.test',
    })).resolves.toBe(true);

    mockOrgFindById.mockReturnValue({ select: () => ({ lean: async () => ({ ownerId: 'owner-user' }) }) });
    mockUserFindOne.mockImplementation(() => {
      throw new Error('website account lookup failed');
    });
    await expect(userCanManageOrgBilling({
      _id: 'admin-a',
      organizationId: ORG_ID,
      role: 'admin',
      email: 'admin@example.test',
    })).resolves.toBe(true);
    await expect(userCanManageOrgBilling({
      _id: 'owner-user',
      organizationId: ORG_ID,
      role: 'employee',
      email: 'owner@example.test',
    })).resolves.toBe(true);
    await expect(userCanManageOrgBilling({
      _id: 'staff-a',
      organizationId: ORG_ID,
      role: 'employee',
      email: 'staff@example.test',
    })).resolves.toBe(false);
  });

  it('accepts crmAuth ObjectId fields without throwing', async () => {
    mockFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ grokToggleUserIds: [] }) }),
    });
    mockCrmFind.mockReturnValue({
      select: () => ({ lean: async () => [] }),
    });
    mockOrgFindById.mockReturnValue({ select: () => ({ lean: async () => ({ ownerId: 'owner-user' }) }) });
    mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });

    const crmUser = {
      _id: new mongoose.Types.ObjectId('665f0c0c0c0c0c0c0c0c0c0c'),
      organizationId: new mongoose.Types.ObjectId(ORG_ID),
      role: 'employee',
      email: 'staff@example.test',
    };
    await expect(userCanToggleGrok(crmUser)).resolves.toBe(false);
    await expect(userCanManageOrgBilling({ ...crmUser, role: 'admin' })).resolves.toBe(true);
  });

  it('saves a webhook secret when DEAL_PII_KEY is unset', async () => {
    const previous = process.env.DEAL_PII_KEY;
    delete process.env.DEAL_PII_KEY;
    const store = createMemoryPiiKeyStoreForTests();
    setPiiKeyStoreForTests(store);
    resetPiiKeyProviderForTests();
    mockFindOne.mockResolvedValue(null);
    mockFindOneAndUpdate.mockImplementation((_query: unknown, update: { $set: Record<string, unknown> }) => ({
      lean: async () => ({ ...update.$set, updatedAt: new Date('2026-12-19T03:00:00.000Z') }),
    }));

    const saved = await saveAgentConfig({
      organizationId: ORG_ID,
      actorId: '665f0c0c0c0c0c0c0c0c0c0c',
      actorName: 'Ada Lovelace',
      webhookUrl: 'https://hooks.example.test/grok',
      webhookSecret: PLAINTEXT,
      enabled: true,
    });
    expect(saved.hasSecret).toBe(true);
    const written = mockFindOneAndUpdate.mock.calls[0][1].$set.webhookSecretCiphertext as string;
    expect(written.startsWith('v2:auto:')).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);

    setPiiKeyStoreForTests(null);
    resetPiiKeyProviderForTests();
    if (previous === undefined) delete process.env.DEAL_PII_KEY;
    else process.env.DEAL_PII_KEY = previous;
  });

  it('lets an organization inherit the platform default webhook', async () => {
    await ensurePiiKeysReady();
    const ciphertext = encryptPii('platform-secret');
    mockSystemFindOne.mockReturnValue({
      select: () => ({
        lean: async () => ({
          value: {
            webhookUrl: 'https://platform.example.test/grok',
            webhookSecretCiphertext: ciphertext,
          },
        }),
      }),
    });
    mockFindOne.mockReturnValue({ lean: async () => null });

    const view = await getPublicAgentConfig(ORG_ID);
    expect(view.platformDefaultActive).toBe(true);
    expect(view.inheritsPlatformDefault).toBe(true);
    expect(view.hideWebhookFields).toBe(true);
    expect(view.enabled).toBe(true);
    expect(view.webhookUrl).toBe('');
    expect(view.hasSecret).toBe(true);
    expect(JSON.stringify(view)).not.toContain('platform-secret');
    expect(JSON.stringify(view)).not.toContain(String(ciphertext));

    const delivery = await resolveAgentWebhookDelivery({
      organizationId: ORG_ID,
      env: {},
    });
    expect(delivery).toEqual({
      url: 'https://platform.example.test/grok',
      secret: 'platform-secret',
      active: true,
    });
  });

  it('lets a previously Grok-on channel deliver after the platform default is saved', async () => {
    await ensurePiiKeysReady();
    mockFindOne.mockReturnValue({ lean: async () => null });
    mockSystemFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    await expect(resolveAgentWebhookDelivery({ organizationId: ORG_ID, env: {} })).resolves.toEqual({
      url: '',
      secret: '',
      active: false,
    });

    mockSystemFindOneAndUpdate.mockImplementation(async (_query: unknown, update: { $set: { value: Record<string, unknown> } }) => {
      mockSystemFindOne.mockReturnValue({
        select: () => ({ lean: async () => ({ value: update.$set.value }) }),
      });
      return {};
    });
    await savePlatformAgentConfig({
      actorId: '665f0c0c0c0c0c0c0c0c0c0c',
      actorName: 'Platform Admin',
      webhookUrl: 'https://platform.example.test/grok',
      webhookSecret: 'platform-secret',
    });

    const delivery = await resolveAgentWebhookDelivery({
      organizationId: ORG_ID,
      env: {},
    });
    expect(delivery.active).toBe(true);
    expect(delivery.url).toBe('https://platform.example.test/grok');
    expect(delivery.secret).toBe('platform-secret');
  });
});
