/**
 * Phase 2a (2026-11-27): plan limits. What each plan includes, the day limits
 * start, the shared helper (locks, seats one per person, locations), and the
 * downgrade check. The database, sign-in checks and notices are stand-ins.
 */
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), find: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { find: jest.fn(), findById: jest.fn(), exists: jest.fn() } }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { find: jest.fn(), findById: jest.fn() } }));
jest.mock('../../src/models/CrmLocation.model', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));
jest.mock('../../src/models/Invitation.model', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/SystemConfig.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn(() => Promise.resolve()) }));
const signIn = { site: jest.fn(), crm: jest.fn() };
jest.mock('../../src/middleware/auth.middleware', () => ({ __esModule: true, default: () => (req: any, res: any, next: any) => signIn.site(req, res, next) }));
jest.mock('../../src/middleware/crmAuth.middleware', () => ({ __esModule: true, default: () => (req: any, res: any, next: any) => signIn.crm(req, res, next) }));

import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import CrmUser from '../../src/models/CrmUser.model';
import CrmLocation from '../../src/models/CrmLocation.model';
import Invitation from '../../src/models/Invitation.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import { notifyOrgAdmins } from '../../src/utils/safeNotification';
import { lockedFeaturesFor, routeMatches, tierIncludes, PLAN_GATED_ROUTES } from '../../src/utils/planFeatures';
import {
  PLAN_LIMIT_CODE,
  PLAN_LOCKED_CODE,
  clearPlanLimitsCache,
  downgradeProblem,
  planGatesFor,
  savePlanLimitsStart,
  seatHolders,
  utahMidnight,
} from '../../src/services/planLimits.service';

const orgs = Organization as unknown as Record<string, jest.Mock>;
const users = User as unknown as Record<string, jest.Mock>;
const crmUsers = CrmUser as unknown as Record<string, jest.Mock>;
const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const OWNER_ID = '64b7f0c2a1b2c3d4e5f60801';

function q(value: unknown) {
  const query: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail) };
  for (const step of ['select', 'lean', 'sort', 'limit']) query[step] = jest.fn(() => query);
  return query;
}
/** Limits start (or not) and the dealership's plan. */
function setUp({ active = true, tier = 'suprah_go' }: { active?: boolean; tier?: string } = {}) {
  (SystemConfig.findOne as jest.Mock).mockReturnValue(q(active ? { value: { startsAt: '2026-01-01T07:00:00.000Z' } } : null));
  orgs.findById.mockImplementation(() => q({ _id: ORG_ID, ownerId: OWNER_ID, subscription: { tier } }));
}
/** The module's own sign-in check, as a staff member of the dealership (or someone else). */
function signedInAs(who: Record<string, unknown> | null, kind: 'site' | 'crm' = 'site') {
  signIn[kind].mockImplementation((req: any, _res: any, next: any) => {
    if (!who) return next(new Error('Not signed in'));
    req.user = who;
    req.orgId = ORG_ID;
    return next();
  });
}
function run(prefix: string, method: string, reqPath: string, body: Record<string, unknown> = {}): Promise<{ error: any; res: EventEmitter }> {
  const [gate] = planGatesFor(prefix);
  const res = new EventEmitter();
  return new Promise((resolve) => gate({ method, path: reqPath, body } as any, res as any, (error?: unknown) => resolve({ error, res })));
}
/** Seat holders: website staff, CRM accounts, waiting invites and the owner. */
function people({ staff = [] as string[], crm = [] as string[], invites = [] as string[], owner = 'owner@dealer.com' } = {}) {
  users.find.mockReturnValue(q(staff.map((email) => ({ email }))));
  crmUsers.find.mockReturnValue(q(crm.map((email) => ({ email }))));
  (Invitation.find as jest.Mock).mockReturnValue(q(invites.map((email) => ({ email }))));
  users.findById.mockReturnValue(q({ email: owner, role: 'admin' }));
}

beforeEach(() => {
  jest.resetAllMocks();
  clearPlanLimitsCache();
  (notifyOrgAdmins as jest.Mock).mockResolvedValue(undefined);
  orgs.updateOne.mockReturnValue({ catch: () => undefined });
});

describe('what each plan includes', () => {
  it('follows the Plans page: calling, SMS campaigns, Autrix AI and Mail from Premium; new loads and Security from Premium Pro', () => {
    expect(lockedFeaturesFor('suprah_go')).toEqual(expect.arrayContaining(['calling', 'sms_campaigns', 'autrix_ai', 'suprah_mail', 'transportation']));
    expect(lockedFeaturesFor('suprah_premium')).toEqual(['team_pulse_pro', 'transportation', 'security_module']);
    expect(lockedFeaturesFor('suprah_premium_pro')).toEqual([]);
    expect(lockedFeaturesFor('suprah_premium_ultra')).toEqual([]);
    expect(lockedFeaturesFor('suprah_origin')).toEqual([]);
    expect(tierIncludes('suprah_premium', 'calling')).toBe(true);
  });

  it('locks calls but never customer conversations or texts; only turning a quote into a load; only the Team Pulse parts the plan lacks', () => {
    const comm = PLAN_GATED_ROUTES.find((r) => r.prefix === '/crm/communications' && r.feature === 'calling')!;
    for (const p of ['/calls', '/calls/abc/claim', '/calls/log', '/rtc/token', '/recordings/1', '/recording-settings', '/ivr-configs']) expect(routeMatches(comm, 'GET', p)).toBe(true);
    // Reading the lists of active and ringing calls stays open (pages check them every few seconds).
    for (const p of ['/conversations', '/conversations/1/reply', '/messages', '/threads/by-phone', '/leads/1/timeline', '/callsign', '/calls/active', '/calls/ringing']) expect(routeMatches(comm, 'POST', p)).toBe(false);
    const quote = PLAN_GATED_ROUTES.find((r) => r.prefix === '/quotes')!;
    expect(routeMatches(quote, 'POST', '/q1/convert-to-load')).toBe(true);
    expect(routeMatches(quote, 'GET', '/q1')).toBe(false);
    expect(routeMatches(quote, 'POST', '/q1/reply')).toBe(false);
    const board = PLAN_GATED_ROUTES.find((r) => r.prefix === '/team-pulse' && r.feature === 'team_pulse_leaderboard')!;
    expect(routeMatches(board, 'GET', '/leaderboard')).toBe(true);
    expect(routeMatches(board, 'GET', '/board')).toBe(false);
  });
});

describe('the day plan limits start', () => {
  it('is midnight Utah time on the chosen day (winter and summer), and only a real day is accepted', () => {
    expect(utahMidnight('2027-01-15')?.toISOString()).toBe('2027-01-15T07:00:00.000Z');
    expect(utahMidnight('2027-07-15')?.toISOString()).toBe('2027-07-15T06:00:00.000Z');
    expect(utahMidnight('2027-02-30')).toBeNull();
    expect(utahMidnight('tomorrow')).toBeNull();
  });

  it('a super admin sets it, dealerships are told, and clearing it switches limits off', async () => {
    (SystemConfig.findOne as jest.Mock).mockReturnValue(q(null));
    (SystemConfig.findOneAndUpdate as jest.Mock).mockResolvedValue({});
    orgs.find.mockReturnValue(q([{ _id: ORG_ID }]));
    await expect(savePlanLimitsStart({ $gt: '' }, OWNER_ID)).rejects.toMatchObject({ statusCode: 400 });
    const start = await savePlanLimitsStart('2027-01-15', OWNER_ID);
    expect(start?.toISOString()).toBe('2027-01-15T07:00:00.000Z');
    expect((SystemConfig.findOneAndUpdate as jest.Mock).mock.calls[0][1].$set.value.startsAt).toBe('2027-01-15T07:00:00.000Z');
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'general', 'Plan limits start soon', expect.stringMatching(/From January 15, 2027/), expect.anything());
    expect(orgs.find.mock.calls[0][0]).toMatchObject({ 'subscription.tier': { $ne: 'suprah_origin' } });
    expect(await savePlanLimitsStart(null, OWNER_ID)).toBeNull();
  });
});

describe('the shared helper', () => {
  it('does nothing for modules no plan locks, and nothing until limits start', async () => {
    expect(planGatesFor('/vehicles')).toEqual([]);
    expect(planGatesFor('/leads')).toEqual([]);
    setUp({ active: false });
    signedInAs({ role: 'employee' });
    expect((await run('/loads', 'POST', '/')).error).toBeUndefined();
    expect(signIn.site).not.toHaveBeenCalled();
  });

  it("a Suprah Go dealership's staff can't create new loads (told plainly), but loads already made keep working", async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({ role: 'employee' });
    const { error } = await run('/loads', 'POST', '/');
    expect(error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LOCKED_CODE, feature: 'transportation' }] });
    expect(error.message).toMatch(/doesn't include creating new loads\. It starts with Suprah Premium Pro; your dealership owner or an admin can upgrade/);
    expect((await run('/quotes', 'POST', '/q1/convert-to-load')).error).toMatchObject({ statusCode: 403 });
    // Viewing, editing, delivering and paying the driver for existing loads aren't locked at all.
    for (const [method, p] of [['GET', '/'], ['GET', '/l1'], ['PUT', '/l1'], ['POST', '/l1/confirm-delivery']]) {
      expect((await run('/loads', method, p)).error).toBeUndefined();
    }
    expect(planGatesFor('/driver-tracking')).toEqual([]);
    expect(planGatesFor('/driver-payouts')).toEqual([]);
  });

  it('Premium Pro and up pass; drivers, customers, super admins and requests without a staff sign-in are never stopped', async () => {
    setUp({ tier: 'suprah_premium_pro' });
    signedInAs({ role: 'employee' });
    expect((await run('/loads', 'POST', '/')).error).toBeUndefined();
    setUp({ tier: 'suprah_go' });
    for (const who of [{ role: 'driver' }, { role: 'customer' }, { role: 'super_admin' }, null]) {
      signedInAs(who);
      expect((await run('/loads', 'POST', '/')).error).toBeUndefined();
    }
  });

  it('Go keeps customer conversations and texts, but not calls (CRM sign-in)', async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    expect((await run('/crm/communications', 'POST', '/conversations/c1/reply')).error).toBeUndefined();
    const call = await run('/crm/communications', 'POST', '/rtc/token');
    expect(call.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LOCKED_CODE, feature: 'calling' }] });
    // A part of a module that isn't locked never runs the sign-in check twice.
    signIn.crm.mockClear();
    await run('/crm/communications', 'GET', '/conversations');
    expect(signIn.crm).not.toHaveBeenCalled();
  });

  it('never breaks a module when the plan check itself fails', async () => {
    (SystemConfig.findOne as jest.Mock).mockImplementation(() => { throw new Error('database down'); });
    signedInAs({ role: 'employee' });
    expect((await run('/loads', 'POST', '/')).error).toBeUndefined();
  });
});

describe('seats (one per person) and locations', () => {
  it('a website account and a CRM account with the same email are one seat; the owner and waiting invites count', async () => {
    people({ staff: ['Pat@Dealer.com', 'sam@dealer.com'], crm: ['pat@dealer.com', 'kim@dealer.com'], invites: ['new@dealer.com'] });
    orgs.findById.mockReturnValue(q({ ownerId: OWNER_ID }));
    expect([...(await seatHolders(ORG_ID))].sort()).toEqual(['kim@dealer.com', 'new@dealer.com', 'owner@dealer.com', 'pat@dealer.com', 'sam@dealer.com']);
    expect(users.find.mock.calls[0][0]).toMatchObject({ organizationId: ORG_ID, role: { $in: ['admin', 'employee'] } });
    expect((Invitation.find as jest.Mock).mock.calls[0][0]).toMatchObject({ status: 'pending', role: { $in: ['admin', 'member'] } });
  });

  it("Go's 5 seats: inviting a sixth person is refused; someone who already has a seat, or a driver, isn't counted", async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({ role: 'admin' });
    people({ staff: ['a@d.com', 'b@d.com', 'c@d.com', 'd@d.com'] }); // + the owner = 5
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    const full = await run('/invitations', 'POST', '/', { email: 'new@d.com', role: 'member' });
    expect(full.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'seats' }] });
    expect(full.error.message).toMatch(/All 5 seats on your plan are used/);
    // Held while checked, so two admins at once can't pass the limit; released when answered.
    expect(orgs.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { 'planBilling.limitLockUntil': expect.any(Date) } });
    full.res.emit('finish');
    expect(orgs.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: ORG_ID }), { $unset: { 'planBilling.limitLockUntil': '' } });

    expect((await run('/invitations', 'POST', '/', { email: 'A@d.com', role: 'member' })).error).toBeUndefined();
    expect((await run('/invitations', 'POST', '/', { email: 'drv@d.com', role: 'driver' })).error).toBeUndefined();
    const bulk = await run('/invitations', 'POST', '/bulk', { emails: ['x@d.com'], role: 'member' });
    expect(bulk.error).toMatchObject({ statusCode: 403 });
  });

  it('a new CRM account counts the same way; Premium Ultra is unlimited', async () => {
    setUp({ tier: 'suprah_premium' });
    signedInAs({}, 'crm');
    people({ staff: Array.from({ length: 14 }, (_, i) => `s${i}@d.com`) }); // + owner = 15
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    expect((await run('/crm', 'POST', '/users', { email: 'one-more@d.com' })).error).toMatchObject({ statusCode: 403 });
    expect((await run('/crm', 'POST', '/users', { email: 's3@d.com' })).error).toBeUndefined();
    setUp({ tier: 'suprah_premium_ultra' });
    clearPlanLimitsCache();
    expect((await run('/crm', 'POST', '/users', { email: 'one-more@d.com' })).error).toBeUndefined();
  });

  it("Go's 1 location: adding or restoring a second is refused", async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    (CrmLocation.countDocuments as jest.Mock).mockResolvedValue(1);
    expect((await run('/crm/locations', 'POST', '/')).error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'locations' }] });
    expect((await run('/crm/locations', 'POST', '/loc1/restore')).error).toMatchObject({ statusCode: 403 });
    expect((await run('/crm/locations', 'PATCH', '/loc1')).error).toBeUndefined();
  });

  it('when another admin is adding at the same moment, it asks to try again instead of passing the limit', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      setUp({ tier: 'suprah_go' });
      signedInAs({ role: 'admin' });
      orgs.findOneAndUpdate.mockResolvedValue(null);
      const pending = run('/invitations', 'POST', '/', { email: 'new@d.com', role: 'member' });
      for (let i = 0; i < 15; i += 1) await jest.advanceTimersByTimeAsync(300);
      expect((await pending).error).toMatchObject({ statusCode: 409 });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('downgrading with more staff or locations than the smaller plan allows', () => {
  it('is refused with what to remove, only once limits are on', async () => {
    setUp();
    people({ staff: Array.from({ length: 19 }, (_, i) => `s${i}@d.com`) }); // + owner = 20
    orgs.findById.mockReturnValue(q({ ownerId: OWNER_ID }));
    expect(await downgradeProblem(ORG_ID, 'suprah_premium')).toMatch(/Suprah Premium has 15 seats, and your dealership uses 20 .* Remove 5 first/);
    expect(await downgradeProblem(ORG_ID, 'suprah_premium_ultra')).toBeNull();
    (SystemConfig.findOne as jest.Mock).mockReturnValue(q(null));
    clearPlanLimitsCache();
    expect(await downgradeProblem(ORG_ID, 'suprah_go')).toBeNull();
    const billing = fs.readFileSync(path.join(__dirname, '../../src/services/planBilling.service.ts'), 'utf8');
    expect(billing.match(/const tooMany = await downgradeProblem\(String\(org\._id\), tier\);/g)).toHaveLength(2);
  });

  it('the lock field stays out of every normal read of the dealership', () => {
    const Real = jest.requireActual('../../src/models/Organization.model').default;
    const plain = Real.findById(ORG_ID);
    plain._applyPaths();
    expect(plain._fields['planBilling.limitLockUntil']).toBe(0);
  });
});

describe('wiring into the shared route list (needs sir RJ OK before release)', () => {
  it('every module the helper names is in the route list, and the list runs the helper first', () => {
    const list = fs.readFileSync(path.join(__dirname, '../../src/routes/index.ts'), 'utf8');
    expect(list).toMatch(/router\.use\(route\.path, \.\.\.planGatesFor\(route\.path\), route\.route\);/);
    const { COUNT_CHECKS } = jest.requireActual('../../src/services/planLimits.service');
    const prefixes = new Set([...PLAN_GATED_ROUTES.map((r) => r.prefix), ...COUNT_CHECKS.map((c: { prefix: string }) => c.prefix)]);
    for (const prefix of prefixes) expect(list).toContain(`path: "${prefix}",`);
  });
});

describe('testing on a computer that uses the live database', () => {
  const saved = { env: process.env.NODE_ENV, start: process.env.PLAN_LIMITS_TEST_START };
  afterEach(() => {
    process.env.NODE_ENV = saved.env;
    if (saved.start === undefined) delete process.env.PLAN_LIMITS_TEST_START;
    else process.env.PLAN_LIMITS_TEST_START = saved.start;
    clearPlanLimitsCache();
  });

  it('the local test switch turns limits on without reading or saving the live setting, and production ignores it', async () => {
    const { limitsActive } = jest.requireActual('../../src/services/planLimits.service');
    process.env.NODE_ENV = 'development';
    process.env.PLAN_LIMITS_TEST_START = 'now';
    (SystemConfig.findOne as jest.Mock).mockReturnValue(q(null));
    expect(await limitsActive()).toBe(true);
    expect(SystemConfig.findOne).not.toHaveBeenCalled();
    process.env.NODE_ENV = 'production';
    clearPlanLimitsCache();
    expect(await limitsActive()).toBe(false);
    expect(SystemConfig.findOne).toHaveBeenCalled();
  });
});

describe('deep check fixes (2026-11-28)', () => {
  it("SupraLeo's reminders (the CRM dashboard's calendar, feeds and team chat alerts) stay open on Go; its AI doesn't", async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    expect((await run('/supraleo', 'GET', '/reminders/appointments')).error).toBeUndefined();
    expect((await run('/supraleo', 'POST', '/chat')).error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LOCKED_CODE, feature: 'autrix_ai' }] });
  });

  it('signing in with a passkey or key is never locked, even with a session still open; setting one up is', async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    for (const p of ['/auth/options', '/auth/verify', '/ssh/challenge', '/ssh/verify']) {
      expect((await run('/crm/biometric', 'POST', p)).error).toBeUndefined();
    }
    expect((await run('/crm/biometric', 'POST', '/register/options')).error).toMatchObject({ statusCode: 403 });
  });

  it("customers calling their dealership through the app stay open on every plan, for both sides", () => {
    expect(planGatesFor('/customer-call')).toEqual([]);
  });

  it('a Suprah super admin working through the CRM is never stopped', async () => {
    setUp({ tier: 'suprah_go' });
    signIn.crm.mockImplementation((req: any, _res: any, next: any) => {
      req.crmUser = { email: 'Boss@Suprah.ai', role: 'admin' };
      req.orgId = ORG_ID;
      next();
    });
    (User.exists as jest.Mock).mockResolvedValue({ _id: 'sa' });
    expect((await run('/mail', 'GET', '/inbox')).error).toBeUndefined();
    expect((User.exists as jest.Mock).mock.calls[0][0]).toEqual({ email: 'boss@suprah.ai', role: 'super_admin' });
    (User.exists as jest.Mock).mockResolvedValue(null);
    expect((await run('/mail', 'GET', '/inbox')).error).toMatchObject({ statusCode: 403 });
  });

  it('unlimited plans add people and locations without holding or counting', async () => {
    setUp({ tier: 'suprah_premium_ultra' });
    signedInAs({ role: 'admin' });
    expect((await run('/invitations', 'POST', '/', { email: 'new@d.com', role: 'member' })).error).toBeUndefined();
    expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
    expect(users.find).not.toHaveBeenCalled();
  });

  it("dealerships are told only when the day really changes, and 'are on' when it's today or earlier", async () => {
    (SystemConfig.findOneAndUpdate as jest.Mock).mockResolvedValue({});
    orgs.find.mockReturnValue(q([{ _id: ORG_ID }]));
    (SystemConfig.findOne as jest.Mock).mockReturnValue(q({ value: { startsAt: '2027-01-15T07:00:00.000Z' } }));
    await savePlanLimitsStart('2027-01-15', OWNER_ID);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyOrgAdmins).not.toHaveBeenCalled();

    clearPlanLimitsCache();
    (SystemConfig.findOne as jest.Mock).mockReturnValue(q(null));
    await savePlanLimitsStart('2020-01-01', OWNER_ID);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'general', 'Plan limits are on', expect.stringMatching(/^From today, your plan's limits apply/), expect.anything());
  });
});
