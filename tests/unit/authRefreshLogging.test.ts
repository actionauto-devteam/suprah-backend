import crypto from 'crypto';
import mongoose from 'mongoose';
import { MAX_SESSIONS_PER_USER } from '../../src/utils/sessionTtl';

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
    updateMany: jest.fn(async (query: Record<string, any>, update: Record<string, any>) => {
      let modifiedCount = 0;
      for (const doc of sessions) {
        if (!matches(doc, query)) continue;
        Object.assign(doc, update.$set || {});
        modifiedCount += 1;
      }
      return { modifiedCount };
    }),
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
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/services/email.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/membership.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/notification.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/driverApplication.service', () => ({ findOrCreatePendingDriverRequest: jest.fn() }));
jest.mock('../../src/services/activity.service', () => ({
  __esModule: true,
  default: { createActivity: jest.fn(), logLogin: jest.fn() },
}));
jest.mock('../../src/services/recordingMediaAuth.service', () => ({
  revokeRecordingMediaForLogin: jest.fn(async () => undefined),
}));
jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  issueCrmSessionToken: jest.fn(),
  revokeCrmSession: jest.fn(async () => undefined),
  authTokenHash: (token: string) => crypto.createHash('sha256').update(token).digest('hex'),
  CRM_TOKEN_COOKIE: 'crm_token',
}));

import authService from '../../src/services/auth.service';
import authController from '../../src/controllers/auth.controller';
import tokenService from '../../src/services/token.service';
import Session from '../../src/models/Session.model';
import logger from '../../src/utils/logger';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const LOG_CONTEXT = { origin: 'https://app.example.test', host: 'api.example.test' };

function makeUser(overrides: Record<string, unknown> = {}) {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: 'refresh-logging@example.test',
    role: 'customer',
    isActive: true,
    organizationId: undefined,
    toObject() { return { ...this }; },
    ...overrides,
  };
  users.set(idOf(user._id), user);
  return user;
}

async function seedSession(user: { _id: mongoose.Types.ObjectId }, overrides: Partial<SessionDoc> = {}) {
  const refreshToken = tokenService.generateRefreshToken(user as any);
  const familyId = overrides.familyId || new mongoose.Types.ObjectId();
  await (Session as any).create({
    userId: user._id,
    familyId,
    refreshTokenHash: hashToken(refreshToken),
    expiresAt: overrides.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    rotatedAt: overrides.rotatedAt,
    revokedAt: overrides.revokedAt,
  });
  return { refreshToken, familyId };
}

function spyLogs() {
  return {
    info: jest.spyOn(logger, 'info').mockImplementation(() => logger),
    warn: jest.spyOn(logger, 'warn').mockImplementation(() => logger),
    error: jest.spyOn(logger, 'error').mockImplementation(() => logger),
    debug: jest.spyOn(logger, 'debug').mockImplementation(() => logger),
  };
}

function collectedLogs(spies: ReturnType<typeof spyLogs>) {
  return (['info', 'warn', 'error', 'debug'] as const).flatMap((level) =>
    spies[level].mock.calls.map((call) => ({ level, payload: call[0], message: call[1] })),
  );
}

function loggedReasons(spies: ReturnType<typeof spyLogs>) {
  return collectedLogs(spies)
    .map((entry) => (entry.payload && typeof entry.payload === 'object' ? (entry.payload as any).reason : undefined))
    .filter(Boolean);
}

function assertNoSecrets(spies: ReturnType<typeof spyLogs>, secrets: string[]) {
  const blob = JSON.stringify(collectedLogs(spies));
  for (const secret of secrets.filter(Boolean)) {
    expect(blob).not.toContain(secret);
  }
  expect(blob).not.toContain('refresh-logging@example.test');
}

function mockReq(overrides: Record<string, any> = {}) {
  const headers = {
    origin: LOG_CONTEXT.origin,
    host: LOG_CONTEXT.host,
    ...(overrides.headers || {}),
  };
  return {
    cookies: overrides.cookies || {},
    body: overrides.body || {},
    headers,
    user: overrides.user,
    ip: '127.0.0.1',
    get(name: string) {
      return headers[name.toLowerCase() as keyof typeof headers];
    },
  } as any;
}

function mockRes() {
  const res: any = {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function invoke(handler: (req: any, res: any, next: any) => void, req: any, res: any) {
  let nextError: unknown;
  await new Promise<void>((resolve) => {
    const next = (error?: unknown) => {
      nextError = error;
      resolve();
    };
    res.json.mockImplementation(() => {
      resolve();
      return res;
    });
    res.status.mockImplementation(() => res);
    handler(req, res, next);
  });
  if (nextError) throw nextError;
}

describe('auth refresh diagnostic logging', () => {
  const originalGrace = process.env.AUTH_REFRESH_GRACE_SECONDS;
  let spies: ReturnType<typeof spyLogs>;

  beforeEach(() => {
    sessions.splice(0, sessions.length);
    users.clear();
    delete process.env.AUTH_REFRESH_GRACE_SECONDS;
    spies = spyLogs();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    if (originalGrace === undefined) delete process.env.AUTH_REFRESH_GRACE_SECONDS;
    else process.env.AUTH_REFRESH_GRACE_SECONDS = originalGrace;
  });

  it('logs jwt_invalid without writing the token', async () => {
    const token = 'not-a-valid-refresh-token';
    await expect(authService.refreshTokens(token, LOG_CONTEXT)).rejects.toMatchObject({ statusCode: 401 });
    expect(loggedReasons(spies)).toContain('jwt_invalid');
    assertNoSecrets(spies, [token, hashToken(token)]);
  });

  it('logs session_missing_or_evicted when no session matches the refresh token', async () => {
    const user = makeUser();
    const refreshToken = tokenService.generateRefreshToken(user as any);
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });
    expect(loggedReasons(spies)).toContain('session_missing_or_evicted');
    const miss = collectedLogs(spies).find((entry) => (entry.payload as any)?.reason === 'session_missing_or_evicted');
    expect(miss?.payload).toEqual(expect.objectContaining({
      userId: String(user._id),
      reason: 'session_missing_or_evicted',
      origin: LOG_CONTEXT.origin,
      host: LOG_CONTEXT.host,
    }));
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs revoked when the stored session was revoked', async () => {
    const user = makeUser();
    const { refreshToken, familyId } = await seedSession(user, { revokedAt: new Date() });
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({ statusCode: 401 });
    expect(loggedReasons(spies)).toContain('revoked');
    const line = collectedLogs(spies).find((entry) => (entry.payload as any)?.reason === 'revoked');
    expect(line?.payload).toEqual(expect.objectContaining({
      userId: String(user._id),
      familyId: String(familyId),
      reason: 'revoked',
    }));
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs expired when the stored session is past expiresAt', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user, { expiresAt: new Date(Date.now() - 1000) });
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({ statusCode: 401 });
    expect(loggedReasons(spies)).toContain('expired');
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs rotated_outside_grace and keeps the successor session', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '30';
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    const rotated = await authService.refreshTokens(refreshToken, LOG_CONTEXT);
    const original = sessions.find((session) => session.refreshTokenHash === hashToken(refreshToken));
    original!.rotatedAt = new Date(Date.now() - 31_000);

    spies.info.mockClear();
    spies.warn.mockClear();
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });
    expect(loggedReasons(spies)).toContain('rotated_outside_grace');
    await expect(authService.refreshTokens(rotated.refreshToken, LOG_CONTEXT)).resolves.toEqual(expect.objectContaining({
      accessToken: expect.any(String),
    }));
    assertNoSecrets(spies, [refreshToken, rotated.refreshToken, hashToken(refreshToken), hashToken(rotated.refreshToken)]);
  });

  it('logs grace-window reuse as info', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    await authService.refreshTokens(refreshToken, LOG_CONTEXT);
    spies.info.mockClear();
    spies.warn.mockClear();
    await authService.refreshTokens(refreshToken, LOG_CONTEXT);
    expect(loggedReasons(spies)).toContain('grace_window_reuse');
    const line = collectedLogs(spies).find((entry) => (entry.payload as any)?.reason === 'grace_window_reuse');
    expect(line?.level).toBe('info');
    expect(line?.payload).toEqual(expect.objectContaining({
      userId: String(user._id),
      reason: 'grace_window_reuse',
      origin: LOG_CONTEXT.origin,
      host: LOG_CONTEXT.host,
    }));
    expect(line?.payload).toHaveProperty('rotatedAt');
    expect(line?.payload).toHaveProperty('expiresAt');
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs user_inactive when the account is suspended', async () => {
    const user = makeUser({ isActive: false });
    const { refreshToken } = await seedSession(user);
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({ statusCode: 403 });
    expect(loggedReasons(spies)).toContain('user_inactive');
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs user_not_found when the token subject no longer exists', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    users.delete(idOf(user._id));
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({
      statusCode: 401,
      message: 'User not found',
    });
    expect(loggedReasons(spies)).toContain('user_not_found');
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs already_rotated when grace is disabled and the session cannot be deleted', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '0';
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    const [first, second] = await Promise.allSettled([
      authService.refreshTokens(refreshToken, LOG_CONTEXT),
      authService.refreshTokens(refreshToken, LOG_CONTEXT),
    ]);
    const rejected = [first, second].filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(loggedReasons(spies).some((reason) => reason === 'already_rotated' || reason === 'session_missing_or_evicted')).toBe(true);
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs each session-cap eviction with family id and count', async () => {
    const user = makeUser();
    const issued: string[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 1; i += 1) {
      const tokens = await authService.handleOAuthCallback(user as any);
      issued.push(tokens.refreshToken);
    }
    const evictions = collectedLogs(spies).filter((entry) => (entry.payload as any)?.reason === 'session_cap_evicted');
    expect(evictions).toHaveLength(1);
    expect(evictions[0].payload).toEqual(expect.objectContaining({
      userId: String(user._id),
      reason: 'session_cap_evicted',
      evictedCount: 1,
    }));
    expect((evictions[0].payload as any).familyId).toBeTruthy();
    expect((evictions[0].payload as any).evictedFamilyId).toBe((evictions[0].payload as any).familyId);
    assertNoSecrets(spies, issued.flatMap((token) => [token, hashToken(token)]));
  });

  it('logs family revocation on logout', async () => {
    const user = makeUser();
    const tokens = await authService.handleOAuthCallback(user as any);
    spies.info.mockClear();
    await authService.logout(tokens.refreshToken, LOG_CONTEXT);
    expect(loggedReasons(spies)).toContain('logout');
    const line = collectedLogs(spies).find((entry) => (entry.payload as any)?.reason === 'logout');
    expect(line?.payload).toEqual(expect.objectContaining({
      userId: String(user._id),
      familyId: String(tokens.familyId),
      reason: 'logout',
      origin: LOG_CONTEXT.origin,
      host: LOG_CONTEXT.host,
    }));
    assertNoSecrets(spies, [tokens.refreshToken, tokens.accessToken, hashToken(tokens.refreshToken)]);
  });

  it('logs family revocation when refresh hits a revoked family', async () => {
    const user = makeUser();
    const { refreshToken, familyId } = await seedSession(user);
    await (Session as any).create({
      userId: user._id,
      familyId,
      refreshTokenHash: hashToken('revoked-sibling'),
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: new Date(),
    });
    await expect(authService.refreshTokens(refreshToken, LOG_CONTEXT)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Login session revoked',
    });
    expect(loggedReasons(spies)).toContain('revoked');
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken), 'revoked-sibling']);
  });

  it('logs cookie vs body source and cookie-to-body fallback', async () => {
    process.env.AUTH_REFRESH_GRACE_SECONDS = '30';
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    const rotated = await authService.refreshTokens(refreshToken);
    const original = sessions.find((session) => session.refreshTokenHash === hashToken(refreshToken));
    original!.rotatedAt = new Date(Date.now() - 31_000);

    spies.info.mockClear();
    spies.warn.mockClear();

    const req = mockReq({
      cookies: { refreshToken },
      body: { refreshToken: rotated.refreshToken },
    });
    const res = mockRes();
    await invoke(authController.refreshTokens, req, res);

    expect(res.json).toHaveBeenCalled();
    const logs = collectedLogs(spies);
    expect(logs.some((entry) => (entry.payload as any)?.source === 'cookie' && (entry.payload as any)?.fellBack === false)).toBe(true);
    expect(loggedReasons(spies)).toContain('cookie_rejected_fallback_body');
    expect(logs.some((entry) => (entry.payload as any)?.fellBack === true && (entry.payload as any)?.source === 'body')).toBe(true);
    expect(logs.some((entry) => (entry.payload as any)?.origin === LOG_CONTEXT.origin && (entry.payload as any)?.host === LOG_CONTEXT.host)).toBe(true);
    assertNoSecrets(spies, [refreshToken, rotated.refreshToken, hashToken(refreshToken), hashToken(rotated.refreshToken)]);
  });

  it('logs body source when the cookie is absent', async () => {
    const user = makeUser();
    const { refreshToken } = await seedSession(user);
    const req = mockReq({ body: { refreshToken } });
    const res = mockRes();
    await invoke(authController.refreshTokens, req, res);
    expect(collectedLogs(spies).some((entry) => (entry.payload as any)?.source === 'body' && (entry.payload as any)?.reason === 'refresh_attempt')).toBe(true);
    assertNoSecrets(spies, [refreshToken, hashToken(refreshToken)]);
  });

  it('logs a missing refresh token without cookie values', async () => {
    const req = mockReq({ cookies: {}, body: {} });
    const res = mockRes();
    await invoke(authController.refreshTokens, req, res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(loggedReasons(spies)).toContain('refresh_token_missing');
    assertNoSecrets(spies, []);
  });
});
