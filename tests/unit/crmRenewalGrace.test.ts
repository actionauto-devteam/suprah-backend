import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';

type GraceToken = { hash: string; validUntil: Date };

type SessionDoc = {
  _id: mongoose.Types.ObjectId;
  authKind?: string;
  crmUserId?: mongoose.Types.ObjectId | string;
  userId?: mongoose.Types.ObjectId;
  familyId?: mongoose.Types.ObjectId;
  parentSessionFamilyId?: mongoose.Types.ObjectId;
  refreshTokenHash: string;
  expiresAt: Date;
  rotatedAt?: Date;
  revokedAt?: Date;
  crmGraceTokens?: GraceToken[];
};

const sessions: SessionDoc[] = [];
const crmUsers = new Map<string, any>();
const mainUsers = new Map<string, any>();

const idOf = (value: unknown) => String((value as { toString?: () => string })?.toString?.() ?? value ?? '');

function valueAt(doc: SessionDoc, path: string): unknown {
  if (path === 'crmGraceTokens.hash') return (doc.crmGraceTokens || []).map((entry) => entry.hash);
  return (doc as any)[path];
}

function matches(doc: SessionDoc, query: Record<string, any>): boolean {
  if (query.$or && !query.$or.some((part: Record<string, any>) => matches(doc, part))) return false;
  for (const [key, expected] of Object.entries(query)) {
    if (key === '$or') continue;
    const actual = valueAt(doc, key);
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
      if ('$in' in expected) {
        const wanted = expected.$in.map(idOf);
        if (Array.isArray(actual)) {
          if (!actual.map(idOf).some((item) => wanted.includes(item))) return false;
        } else if (!wanted.includes(idOf(actual))) {
          return false;
        }
        continue;
      }
    }
    if (idOf(actual) !== idOf(expected)) return false;
  }
  return true;
}

function applyUpdate(doc: SessionDoc, update: Record<string, any>) {
  Object.assign(doc, update.$set || {});
  for (const key of Object.keys(update.$unset || {})) delete (doc as any)[key];
}

jest.mock('../../src/models/Session.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(async (query: Record<string, any>) => sessions.find((doc) => matches(doc, query)) || null),
    find: jest.fn(async (query: Record<string, any>) => sessions.filter((doc) => matches(doc, query))),
    create: jest.fn(async (input: Record<string, any>) => {
      const doc: SessionDoc = {
        _id: input._id || new mongoose.Types.ObjectId(),
        authKind: input.authKind,
        crmUserId: input.crmUserId,
        userId: input.userId,
        familyId: input.familyId,
        parentSessionFamilyId: input.parentSessionFamilyId,
        refreshTokenHash: input.refreshTokenHash,
        expiresAt: input.expiresAt,
        rotatedAt: input.rotatedAt,
        revokedAt: input.revokedAt,
        crmGraceTokens: input.crmGraceTokens,
      };
      sessions.push(doc);
      return doc;
    }),
    updateOne: jest.fn(async (query: Record<string, any>, update: Record<string, any>) => {
      const doc = sessions.find((item) => matches(item, query));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(doc, update);
      return { matchedCount: 1, modifiedCount: 1 };
    }),
    deleteMany: jest.fn(async (query: Record<string, any>) => {
      const remaining = sessions.filter((doc) => !matches(doc, query));
      const deletedCount = sessions.length - remaining.length;
      sessions.splice(0, sessions.length, ...remaining);
      return { deletedCount };
    }),
    exists: jest.fn(async (query: Record<string, any>) => sessions.some((doc) => matches(doc, query))),
  },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(async (id: string) => crmUsers.get(idOf(id)) || null),
    findOne: jest.fn(async (query: Record<string, any>) => {
      return [...crmUsers.values()].find((user) => user.email === query.email && idOf(user.organizationId) === idOf(query.organizationId)) || null;
    }),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findById: jest.fn((id: string) => ({
      select: async () => mainUsers.get(idOf(id)) || null,
    })),
  },
}));

import crmAuth, {
  activeCrmSession,
  authTokenHash,
  issueCrmSessionToken,
  renewCrmSessionToken,
  revokeCrmSession,
} from '../../src/middleware/crmAuth.middleware';
import { refreshGraceMs } from '../../src/utils/refreshGrace';
import tokenService from '../../src/services/token.service';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

function makeCrmUser() {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: 'crm-grace@example.test',
    role: 'employee',
    isActive: true,
    organizationId: new mongoose.Types.ObjectId(),
  };
  crmUsers.set(idOf(user._id), user);
  return user;
}

function makeMainUser(orgId: mongoose.Types.ObjectId) {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Main User',
    email: 'crm-grace@example.test',
    role: 'employee',
    organizationRole: 'employee',
    isActive: true,
    organizationId: orgId,
  };
  mainUsers.set(idOf(user._id), user);
  return user;
}

function appWithCrmAuth() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const header = req.headers.cookie || '';
    req.cookies = Object.fromEntries(
      header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
        const index = part.indexOf('=');
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      }),
    );
    next();
  });
  app.use(crmAuth());
  app.get('/crm/ping', (req, res) => res.json({ id: String(req.crmUser?._id), token: req.crmAuthToken || null }));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode || 500).json({ message: error.message });
  });
  return app;
}

describe('CRM session renewal grace window', () => {
  const originalGrace = process.env.AUTH_REFRESH_GRACE_SECONDS;

  beforeEach(() => {
    sessions.splice(0, sessions.length);
    crmUsers.clear();
    mainUsers.clear();
    delete process.env.AUTH_REFRESH_GRACE_SECONDS;
  });

  afterAll(() => {
    if (originalGrace === undefined) delete process.env.AUTH_REFRESH_GRACE_SECONDS;
    else process.env.AUTH_REFRESH_GRACE_SECONDS = originalGrace;
  });

  it('keeps the previous CRM token valid for the default 60-second grace window', async () => {
    expect(refreshGraceMs()).toBe(60_000);
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());
    const renewed = await renewCrmSessionToken(original, user._id.toString());

    expect(renewed).not.toBe(original);
    await expect(activeCrmSession(renewed)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
    await expect(activeCrmSession(original)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));

    const session = sessions[0];
    expect(session.refreshTokenHash).toBe(hashToken(renewed));
    expect(session.crmGraceTokens?.some((entry) => entry.hash === hashToken(original))).toBe(true);
    const grace = session.crmGraceTokens?.find((entry) => entry.hash === hashToken(original));
    expect(grace?.validUntil.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(grace?.validUntil.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('rejects the previous CRM token after the grace window', async () => {
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());
    const renewed = await renewCrmSessionToken(original, user._id.toString());
    const session = sessions[0];
    session.crmGraceTokens = (session.crmGraceTokens || []).map((entry) => ({
      ...entry,
      validUntil: new Date(Date.now() - 1_000),
    }));

    await expect(activeCrmSession(original)).rejects.toMatchObject({
      statusCode: 401,
      message: 'CRM session is no longer active',
    });
    await expect(activeCrmSession(renewed)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
  });

  it('lets concurrent renewals of the same session succeed without a race 401', async () => {
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());

    const [first, second] = await Promise.all([
      renewCrmSessionToken(original, user._id.toString()),
      renewCrmSessionToken(original, user._id.toString()),
    ]);

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    await expect(activeCrmSession(first)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
    await expect(activeCrmSession(second)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
    await expect(activeCrmSession(original)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
    expect(sessions).toHaveLength(1);
  });

  it('lets a stale tab renew with the previous token during the grace window', async () => {
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());
    const first = await renewCrmSessionToken(original, user._id.toString());
    const second = await renewCrmSessionToken(original, user._id.toString());

    expect(second).not.toBe(first);
    await expect(activeCrmSession(first)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
    await expect(activeCrmSession(second)).resolves.toEqual(expect.objectContaining({ userId: user._id.toString() }));
  });

  it('falls back to a valid CRM bearer when the CRM cookie is invalid', async () => {
    const user = makeCrmUser();
    const valid = await issueCrmSessionToken(user._id.toString());
    const app = appWithCrmAuth();

    const response = await request(app)
      .get('/crm/ping')
      .set('Cookie', 'crm_token=not-a-valid-crm-token')
      .set('Authorization', `Bearer ${valid}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: user._id.toString(), token: valid });
  });

  it('falls back to a valid main bearer when the CRM cookie session is no longer active', async () => {
    const user = makeCrmUser();
    const mainUser = makeMainUser(user.organizationId);
    const stale = await issueCrmSessionToken(user._id.toString());
    await renewCrmSessionToken(stale, user._id.toString());
    sessions[0].crmGraceTokens = [];
    const access = tokenService.generateAccessToken(mainUser as any);
    const app = appWithCrmAuth();

    const response = await request(app)
      .get('/crm/ping')
      .set('Cookie', `crm_token=${stale}`)
      .set('Authorization', `Bearer ${access}`);

    expect(response.status).toBe(200);
    expect(response.body.id).toBe(user._id.toString());
  });

  it('still rejects an invalid CRM cookie when no valid bearer is present', async () => {
    const app = appWithCrmAuth();
    const response = await request(app)
      .get('/crm/ping')
      .set('Cookie', 'crm_token=not-a-valid-crm-token');

    expect(response.status).toBe(401);
  });

  it('kills current and previous CRM tokens immediately on revocation', async () => {
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());
    const renewed = await renewCrmSessionToken(original, user._id.toString());

    const req = {
      cookies: { crm_token: renewed },
      header: () => undefined,
    } as any;
    const res = { clearCookie: jest.fn() } as any;
    await revokeCrmSession(req, res);

    expect(sessions).toHaveLength(0);
    await expect(activeCrmSession(renewed)).rejects.toMatchObject({
      statusCode: 401,
      message: 'CRM session is no longer active',
    });
    await expect(activeCrmSession(original)).rejects.toMatchObject({
      statusCode: 401,
      message: 'CRM session is no longer active',
    });
  });

  it('revokes the session when logout still presents the previous CRM token', async () => {
    const user = makeCrmUser();
    const original = await issueCrmSessionToken(user._id.toString());
    const renewed = await renewCrmSessionToken(original, user._id.toString());

    const req = {
      cookies: { crm_token: original },
      header: () => undefined,
    } as any;
    const res = { clearCookie: jest.fn() } as any;
    await revokeCrmSession(req, res);

    expect(sessions).toHaveLength(0);
    await expect(activeCrmSession(renewed)).rejects.toMatchObject({ statusCode: 401 });
    await expect(activeCrmSession(original)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('still rejects an expired CRM session', async () => {
    const user = makeCrmUser();
    const token = await issueCrmSessionToken(user._id.toString());
    sessions[0].expiresAt = new Date(Date.now() - 1_000);

    await expect(activeCrmSession(token)).rejects.toMatchObject({
      statusCode: 401,
      message: 'CRM session is no longer active',
    });
    await expect(renewCrmSessionToken(token, user._id.toString())).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('still rejects a CRM JWT whose session hash never matched', async () => {
    const user = makeCrmUser();
    const token = await issueCrmSessionToken(user._id.toString());
    const payload = jwt.decode(token) as { sid: string };
    const forged = jwt.sign(
      { id: user._id.toString(), type: 'crm', sid: payload.sid, jti: 'forged' },
      process.env.CRM_JWT_SECRET as string,
      { expiresIn: '12h' },
    );

    expect(authTokenHash(forged)).not.toBe(sessions[0].refreshTokenHash);
    await expect(activeCrmSession(forged)).rejects.toMatchObject({
      statusCode: 401,
      message: 'CRM session is no longer active',
    });
  });
});
