import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { REFRESH_SESSION_TTL_MS, MAX_SESSIONS_PER_USER } from '../../src/utils/sessionTtl';

type SessionDoc = {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  familyId?: mongoose.Types.ObjectId;
  refreshTokenHash: string;
  expiresAt: Date;
  rotatedAt?: Date;
  revokedAt?: Date;
  createdAt?: Date;
  authKind?: string;
};

const sessions: SessionDoc[] = [];
const users = new Map<string, any>();

const idOf = (value: unknown) => String((value as { toString?: () => string })?.toString?.() ?? value ?? '');

function matches(doc: SessionDoc, query: Record<string, any>): boolean {
  if (query.$or && !query.$or.some((part: Record<string, any>) => matches(doc, part))) {
    return false;
  }
  for (const [key, expected] of Object.entries(query)) {
    if (key === '$or') continue;
    const actual = (doc as any)[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof mongoose.Types.ObjectId) && !Array.isArray(expected)) {
      if ('$exists' in expected) {
        const present = actual !== undefined && actual !== null;
        if (Boolean(expected.$exists) !== present) return false;
        continue;
      }
      if ('$gt' in expected) {
        if (!(actual instanceof Date) || !(expected.$gt instanceof Date) || actual.getTime() <= expected.$gt.getTime()) return false;
        continue;
      }
      if ('$ne' in expected) {
        if (idOf(actual) === idOf(expected.$ne)) return false;
        continue;
      }
      if ('$in' in expected) {
        if (!expected.$in.map(idOf).includes(idOf(actual))) return false;
        continue;
      }
    }
    if (idOf(actual) !== idOf(expected)) return false;
  }
  return true;
}

jest.mock('../../src/models/Session.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(async (query: Record<string, any>) => sessions.find((doc) => matches(doc, query)) || null),
    find: jest.fn((query: Record<string, any>) => {
      const found = sessions.filter((doc) => matches(doc, query)).sort((a, b) => (a.createdAt?.getTime() || 0) - (b.createdAt?.getTime() || 0));
      const chain: any = Promise.resolve(found);
      chain.sort = () => chain;
      chain.select = () => chain;
      return chain;
    }),
    findOneAndUpdate: jest.fn(async (query: Record<string, any>, update: Record<string, any>) => {
      const doc = sessions.find((item) => matches(item, query));
      if (!doc) return null;
      const previous = { ...doc };
      Object.assign(doc, update.$set || {});
      return previous;
    }),
    create: jest.fn(async (input: Record<string, any>) => {
      const doc: SessionDoc = {
        _id: new mongoose.Types.ObjectId(),
        userId: input.userId,
        familyId: input.familyId,
        refreshTokenHash: input.refreshTokenHash,
        expiresAt: input.expiresAt,
        rotatedAt: input.rotatedAt,
        revokedAt: input.revokedAt,
        createdAt: new Date(),
        authKind: input.authKind || 'main',
      };
      sessions.push(doc);
      return doc;
    }),
    deleteOne: jest.fn(async (query: Record<string, any>) => {
      const index = sessions.findIndex((doc) => matches(doc, query));
      if (index < 0) return { deletedCount: 0 };
      sessions.splice(index, 1);
      return { deletedCount: 1 };
    }),
    deleteMany: jest.fn(async (query: Record<string, any>) => {
      const remaining = sessions.filter((doc) => !matches(doc, query));
      const deletedCount = sessions.length - remaining.length;
      sessions.splice(0, sessions.length, ...remaining);
      return { deletedCount };
    }),
    exists: jest.fn(async (query: Record<string, any>) => sessions.some((doc) => matches(doc, query))),
    updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(async (id: string) => users.get(idOf(id)) || null),
  },
}));

jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/DriverProfile.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/email.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/membership.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/notification.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/driverApplication.service', () => ({ findOrCreatePendingDriverRequest: jest.fn() }));

import authService from '../../src/services/auth.service';
import Session from '../../src/models/Session.model';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

function makeUser() {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: 'persist@example.test',
    role: 'customer',
    isActive: true,
    organizationId: undefined,
    toObject() { return { ...this }; },
  };
  users.set(idOf(user._id), user);
  return user;
}

describe('persistent multi-device sessions', () => {
  beforeEach(() => {
    sessions.splice(0, sessions.length);
    users.clear();
    delete process.env.AUTH_REFRESH_GRACE_SECONDS;
  });

  it('issues a sliding 90-day refresh session', async () => {
    const user = makeUser();
    const before = Date.now();
    const tokens = await authService.handleOAuthCallback(user as any);
    const decoded = jwt.decode(tokens.refreshToken) as { exp: number; iat: number };

    expect(decoded.exp - decoded.iat).toBeGreaterThanOrEqual(89 * 24 * 60 * 60);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].expiresAt.getTime()).toBeGreaterThanOrEqual(before + REFRESH_SESSION_TTL_MS - 5_000);
    expect(sessions[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + REFRESH_SESSION_TTL_MS + 5_000);
  });

  it('keeps desktop signed in when the same user signs in on a phone', async () => {
    const user = makeUser();
    const desktop = await authService.handleOAuthCallback(user as any);
    const phone = await authService.handleOAuthCallback(user as any);

    expect(desktop.refreshToken).not.toBe(phone.refreshToken);
    expect(sessions.filter((session) => !session.rotatedAt)).toHaveLength(2);

    const desktopRefresh = await authService.refreshTokens(desktop.refreshToken);
    const phoneRefresh = await authService.refreshTokens(phone.refreshToken);
    expect(desktopRefresh.accessToken).toBeTruthy();
    expect(phoneRefresh.accessToken).toBeTruthy();
  });

  it('slides the 90-day expiry forward on refresh', async () => {
    const user = makeUser();
    const tokens = await authService.handleOAuthCallback(user as any);
    const original = sessions.find((session) => session.refreshTokenHash === hashToken(tokens.refreshToken));
    original!.expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);

    const refreshed = await authService.refreshTokens(tokens.refreshToken);
    const next = sessions.find((session) => session.refreshTokenHash === hashToken(refreshed.refreshToken) && !session.rotatedAt);
    expect(next).toBeTruthy();
    expect(next!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 80 * 24 * 60 * 60 * 1000);
  });

  it('lets concurrent refreshes succeed and keeps both devices alive', async () => {
    const user = makeUser();
    const desktop = await authService.handleOAuthCallback(user as any);
    const phone = await authService.handleOAuthCallback(user as any);

    const [first, second] = await Promise.all([
      authService.refreshTokens(desktop.refreshToken),
      authService.refreshTokens(desktop.refreshToken),
    ]);

    expect(first.refreshToken).toBeTruthy();
    expect(second.refreshToken).toBeTruthy();
    await expect(authService.refreshTokens(phone.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
  });

  it('does not revoke other devices when a rotated token is replayed after the grace window', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '30';
    const user = makeUser();
    const desktop = await authService.handleOAuthCallback(user as any);
    const phone = await authService.handleOAuthCallback(user as any);

    const rotated = await authService.refreshTokens(desktop.refreshToken);
    const original = sessions.find((session) => session.refreshTokenHash === hashToken(desktop.refreshToken));
    original!.rotatedAt = new Date(Date.now() - 31_000);

    await expect(authService.refreshTokens(desktop.refreshToken)).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(authService.refreshTokens(rotated.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
    await expect(authService.refreshTokens(phone.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
  });

  it('caps concurrent sessions at 20 without dropping the newest login', async () => {
    const user = makeUser();
    const issued: string[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 1; i += 1) {
      const tokens = await authService.handleOAuthCallback(user as any);
      issued.push(tokens.refreshToken);
    }

    const activeFamilies = new Set(
      sessions.filter((session) => !session.rotatedAt).map((session) => String(session.familyId)),
    );
    expect(activeFamilies.size).toBe(MAX_SESSIONS_PER_USER);
    await expect(authService.refreshTokens(issued[issued.length - 1])).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
    await expect(authService.refreshTokens(issued[0])).rejects.toMatchObject({ statusCode: 401 });
    expect(Session.create).toHaveBeenCalled();
  });
});
