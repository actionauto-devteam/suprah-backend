import crypto from 'crypto';
import mongoose from 'mongoose';

type SessionDoc = {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  familyId?: mongoose.Types.ObjectId;
  refreshTokenHash: string;
  expiresAt: Date;
  rotatedAt?: Date;
  revokedAt?: Date;
  save: () => Promise<SessionDoc>;
  deleteOne: () => Promise<{ deletedCount: number }>;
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
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof mongoose.Types.ObjectId)) {
      if ('$exists' in expected) {
        const present = actual !== undefined && actual !== null;
        if (Boolean(expected.$exists) !== present) return false;
        continue;
      }
      if ('$gt' in expected) {
        if (!(actual instanceof Date) || !(expected.$gt instanceof Date) || actual.getTime() <= expected.$gt.getTime()) return false;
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

function wrap(doc: Omit<SessionDoc, 'save' | 'deleteOne'>): SessionDoc {
  const wrapped = doc as SessionDoc;
  wrapped.save = async () => {
    const index = sessions.findIndex((item) => idOf(item._id) === idOf(wrapped._id));
    if (index >= 0) sessions[index] = wrapped;
    return wrapped;
  };
  wrapped.deleteOne = async () => {
    const index = sessions.findIndex((item) => idOf(item._id) === idOf(wrapped._id));
    if (index < 0) return { deletedCount: 0 };
    sessions.splice(index, 1);
    return { deletedCount: 1 };
  };
  return wrapped;
}

jest.mock('../../src/models/Session.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(async (query: Record<string, any>) => sessions.find((doc) => matches(doc, query)) || null),
    find: jest.fn((query: Record<string, any>) => {
      const found = sessions.filter((doc) => matches(doc, query));
      const chain: any = Promise.resolve(found);
      chain.sort = () => chain;
      chain.select = () => chain;
      return chain;
    }),
    findOneAndUpdate: jest.fn(async (query: Record<string, any>, update: Record<string, any>) => {
      const doc = sessions.find((item) => matches(item, query));
      if (!doc) return null;
      const previous = wrap({
        _id: doc._id,
        userId: doc.userId,
        familyId: doc.familyId,
        refreshTokenHash: doc.refreshTokenHash,
        expiresAt: doc.expiresAt,
        rotatedAt: doc.rotatedAt,
        revokedAt: doc.revokedAt,
      });
      Object.assign(doc, update.$set || {});
      return previous;
    }),
    create: jest.fn(async (input: Record<string, any>) => {
      const doc = wrap({
        _id: new mongoose.Types.ObjectId(),
        userId: input.userId,
        familyId: input.familyId,
        refreshTokenHash: input.refreshTokenHash,
        expiresAt: input.expiresAt,
        rotatedAt: input.rotatedAt,
        revokedAt: input.revokedAt,
      });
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
import tokenService from '../../src/services/token.service';
import Session from '../../src/models/Session.model';
import { refreshGraceMs } from '../../src/utils/refreshGrace';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

function makeUser() {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: 'refresh-grace@example.test',
    role: 'customer',
    isActive: true,
    organizationId: undefined,
  };
  users.set(idOf(user._id), user);
  return user;
}

async function seedSession(user: { _id: mongoose.Types.ObjectId }) {
  const refreshToken = tokenService.generateRefreshToken(user as any);
  const familyId = new mongoose.Types.ObjectId();
  await (Session as any).create({
    userId: user._id,
    familyId,
    refreshTokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  return { refreshToken, familyId };
}

describe('refresh token grace window', () => {
  const originalGrace = process.env.AUTH_REFRESH_GRACE_SECONDS;

  beforeEach(() => {
    sessions.splice(0, sessions.length);
    users.clear();
    delete process.env.AUTH_REFRESH_GRACE_SECONDS;
  });

  afterAll(() => {
    if (originalGrace === undefined) delete process.env.AUTH_REFRESH_GRACE_SECONDS;
    else process.env.AUTH_REFRESH_GRACE_SECONDS = originalGrace;
  });

  it('defaults the grace window on, and turns it off for 0 or false', () => {
    expect(refreshGraceMs(undefined)).toBe(60_000);
    expect(refreshGraceMs('')).toBe(60_000);
    expect(refreshGraceMs('0')).toBe(0);
    expect(refreshGraceMs('false')).toBe(0);
    expect(refreshGraceMs('45')).toBe(45_000);
  });

  it('lets two concurrent refreshes with the same token succeed and keeps the session alive', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);

    const [first, second] = await Promise.all([
      authService.refreshTokens(refreshToken),
      authService.refreshTokens(refreshToken),
    ]);

    expect(first.accessToken).toBeTruthy();
    expect(second.accessToken).toBeTruthy();
    expect(first.refreshToken).toBeTruthy();
    expect(second.refreshToken).toBeTruthy();

    const followUp = await authService.refreshTokens(first.refreshToken);
    expect(followUp.accessToken).toBeTruthy();
    const otherFollowUp = await authService.refreshTokens(second.refreshToken);
    expect(otherFollowUp.accessToken).toBeTruthy();
    expect(sessions.some((session) => !session.rotatedAt && !session.revokedAt && session.expiresAt.getTime() > Date.now())).toBe(true);
  });

  it('still accepts the just-rotated token inside the grace window', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);

    const rotated = await authService.refreshTokens(refreshToken);
    const reused = await authService.refreshTokens(refreshToken);

    expect(rotated.refreshToken).toBeTruthy();
    expect(reused.refreshToken).toBeTruthy();
    await expect(authService.refreshTokens(rotated.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
    }));
  });

  it('rejects reuse of the old token after the grace window and ends the session', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '30';
    const user = makeUser();
    const { refreshToken } = await seedSession(user);

    const rotated = await authService.refreshTokens(refreshToken);
    const original = sessions.find((session) => session.refreshTokenHash === hashToken(refreshToken));
    expect(original?.rotatedAt).toBeTruthy();
    original!.rotatedAt = new Date(Date.now() - 31_000);

    await expect(authService.refreshTokens(refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });
    await expect(authService.refreshTokens(rotated.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
    }));
    expect(sessions.some((session) => !session.rotatedAt && session.expiresAt.getTime() > Date.now())).toBe(true);
  });

  it('lets two tabs refresh about 30 minutes in without signing the session out', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);

    const firstCycle = await authService.refreshTokens(refreshToken);
    const firstSession = sessions.find((session) => session.refreshTokenHash === hashToken(refreshToken));
    expect(firstSession?.rotatedAt).toBeTruthy();
    firstSession!.rotatedAt = new Date(Date.now() - 15 * 60 * 1000);
    firstSession!.expiresAt = new Date(Date.now() - 1000);

    await expect(authService.refreshTokens(refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });

    const [tabA, tabB] = await Promise.all([
      authService.refreshTokens(firstCycle.refreshToken),
      authService.refreshTokens(firstCycle.refreshToken),
    ]);

    expect(tabA.refreshToken).toBeTruthy();
    expect(tabB.refreshToken).toBeTruthy();
    await expect(authService.refreshTokens(tabA.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
    await expect(authService.refreshTokens(tabB.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
  });

  it('restores rotate-once rejection when AUTH_REFRESH_GRACE_SECONDS=0', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '0';
    const user = makeUser();
    const { refreshToken } = await seedSession(user);

    const [first, second] = await Promise.allSettled([
      authService.refreshTokens(refreshToken),
      authService.refreshTokens(refreshToken),
    ]);

    const fulfilled = [first, second].filter((result) => result.status === 'fulfilled');
    const rejected = [first, second].filter((result) => result.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ statusCode: 401, message: 'Invalid refresh token' });

    const winner = (fulfilled[0] as PromiseFulfilledResult<{ refreshToken: string }>).value;
    await expect(authService.refreshTokens(refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });
    await expect(authService.refreshTokens(winner.refreshToken)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
  });
});
