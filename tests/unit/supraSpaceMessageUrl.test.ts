jest.mock('web-push', () => ({
  __esModule: true,
  default: { setVapidDetails: jest.fn(), sendNotification: jest.fn() },
}));
jest.mock('../../src/config', () => ({
  __esModule: true,
  default: {
    push: { vapidSubject: 'mailto:test@example.com', vapidPublicKey: 'pub', vapidPrivateKey: 'priv' },
    jwt: { secret: 'test-secret' },
    aws: {},
    r2: {},
    redis: { enabled: false },
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/SupraSpaceSpace.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  NOTIFICATION_CATEGORIES: ['crm', 'system'],
  default: {},
}));
jest.mock('../../src/models/Daypulse.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/notification.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  emitToOrg: jest.fn(),
  emitPresenceUpdate: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../../src/socket/supraspace.socket', () => ({
  getIO: () => ({ to: () => ({ emit: jest.fn() }) }),
}));
jest.mock('sharp', () => jest.fn());
jest.mock('../../src/services/storage.service', () => ({
  storageService: {},
  BucketType: {},
}));
jest.mock('../../src/utils/signedUrlCache', () => ({ getCachedSignedUrl: jest.fn() }));
jest.mock('../../src/services/profile.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/utils/presenceBridge', () => ({ resolvePresenceForCrmRoster: jest.fn() }));
jest.mock('../../src/middleware/crmAuth.middleware', () => ({ generateCrmToken: jest.fn() }));
jest.mock('../../src/services/supraspaceDelivery.service', () => ({
  createSupraSpaceMessageOnce: jest.fn(),
  validateClientMessageId: jest.fn(),
}));
jest.mock('../../src/services/supraspaceGrok.service', () => ({
  presentChannelGrok: jest.fn(),
  setSupraSpaceChannelGrok: jest.fn(),
}));
jest.mock('../../src/services/supraspaceAgentSettings.service', () => ({ userCanToggleGrok: jest.fn() }));
jest.mock('../../src/services/supraspaceValidation.service', () => ({
  validateSupraSpaceMembers: jest.fn(),
  validateSupraSpaceReply: jest.fn(),
  resolveSupraSpaceAttachments: jest.fn(),
}));
jest.mock('../../src/utils/employeeId.util', () => ({ resolveNextEmployeeId: jest.fn() }));

import { supraSpaceMessageUrl } from '../../src/controllers/supraspace.controller';

describe('supraSpaceMessageUrl', () => {
  it('preserves conversationId and messageId on a path that works on Space and the main app', () => {
    expect(supraSpaceMessageUrl('conv-1', 'msg-9')).toBe('/supraspace?conversationId=conv-1&messageId=msg-9');
    expect(supraSpaceMessageUrl('conv-1')).toBe('/supraspace?conversationId=conv-1');
  });

  it('does not emit the main-app /crm/supra-space path that 404s on space.suprah-app.com', () => {
    const url = supraSpaceMessageUrl('conv-1', 'msg-9');
    expect(url.startsWith('/supraspace?')).toBe(true);
    expect(url).not.toContain('/crm/supra-space');
    const parsed = new URL(url, 'https://space.suprah-app.com');
    expect(parsed.searchParams.get('conversationId')).toBe('conv-1');
    expect(parsed.searchParams.get('messageId')).toBe('msg-9');
    const main = new URL(url, 'https://www.suprah-app.com');
    expect(main.pathname).toBe('/supraspace');
    expect(main.searchParams.get('conversationId')).toBe('conv-1');
  });
});
