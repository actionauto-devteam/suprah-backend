/**
 * Phase 2a (2026-11-27): plan limits. What each plan includes, the day limits
 * start, the shared helper (locks, seats one per person, locations), and the
 * downgrade check. Phase 2b (2026-11-28): the counted caps (active leads added
 * by hand, projects, Suprah Space channels) and car listings in Shop. The
 * database, sign-in checks and notices are stand-ins.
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
jest.mock('../../src/models/lead.model', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));
jest.mock('../../src/models/ProjectGroup.model', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));
jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: { aggregate: jest.fn(), countDocuments: jest.fn() } }));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn(() => Promise.resolve()) }));
const signIn = { site: jest.fn(), crm: jest.fn() };
jest.mock('../../src/middleware/auth.middleware', () => ({ __esModule: true, default: () => (req: any, res: any, next: any) => signIn.site(req, res, next) }));
jest.mock('../../src/middleware/crmAuth.middleware', () => ({ __esModule: true, default: () => (req: any, res: any, next: any) => signIn.crm(req, res, next) }));

import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { EventEmitter } from 'events';
import Lead from '../../src/models/lead.model';
import ProjectGroup from '../../src/models/ProjectGroup.model';
import SupraSpaceConversation from '../../src/models/SupraSpaceConversation.model';
import Vehicle from '../../src/models/Vehicle.model';
import { LIFECYCLE_ACTIVE_STATUSES } from '../../src/constants/leadStatus';
import { wishlistEntries } from '../../src/utils/wishlist';
import {
  forgetPlanListings,
  listingDatabase,
  planListingCondition,
  planListingQuery,
  planListingVersion,
  planListingsFor,
  planShowsCheck,
  withPlanListings,
} from '../../src/services/planListings.service';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import CrmUser from '../../src/models/CrmUser.model';
import CrmLocation from '../../src/models/CrmLocation.model';
import Invitation from '../../src/models/Invitation.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import { notifyOrgAdmins } from '../../src/utils/safeNotification';
import { lockedFeaturesFor, routeMatches, tierIncludes, PLAN_GATED_ROUTES } from '../../src/utils/planFeatures';
import {
  AUTOMATIC_CHANNEL_NAMES,
  PLAN_LIMIT_CODE,
  PLAN_LOCKED_CODE,
  capOf,
  clearPlanLimitsCache,
  downgradeProblem,
  leadByHandProblem,
  planBlocksAutrixAi,
  planDatabase,
  planGatesFor,
  planLimitsView,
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

// Tests never take the computer-only testing switches from the terminal they run in (2026-11-30).
for (const name of ['PLAN_BUYING_TEST_OPEN', 'PLAN_LIMITS_TEST_START', 'PLAN_TEST_CAPS']) delete process.env[name];

beforeEach(() => {
  jest.resetAllMocks();
  clearPlanLimitsCache();
  forgetPlanListings();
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
    expect(planGatesFor('/dashboard')).toEqual([]);
    expect(planGatesFor('/appointments')).toEqual([]);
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
    expect(error.message).toMatch(/doesn't include creating new loads\. It starts with Suprah Premium Pro; your dealership owner or an admin can change the plan on the Subscription page\./);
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

describe('Phase 2b: counted caps (2026-11-28)', () => {
  const ROOM = '64b7f0c2a1b2c3d4e5f60999';
  function crmStaff() {
    signedInAs({}, 'crm');
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
  }

  it('follow the Plans page: 250 active leads, 50 listings and 1 channel on Go; 2 projects on Go and Premium', () => {
    expect(capOf('leads', 'suprah_go')).toBe(250);
    expect(capOf('leads', 'suprah_premium')).toBeNull();
    expect(capOf('projects', 'suprah_go')).toBe(2);
    expect(capOf('projects', 'suprah_premium')).toBe(2);
    expect(capOf('projects', 'suprah_premium_pro')).toBeNull();
    expect(capOf('channels', 'suprah_go')).toBe(1);
    expect(capOf('channels', 'suprah_premium')).toBeNull();
    for (const kind of ['leads', 'projects', 'channels'] as const) {
      expect(capOf(kind, 'suprah_premium_ultra')).toBeNull();
      expect(capOf(kind, 'suprah_origin')).toBeNull();
    }
  });

  it("Go's 250 active leads: Add Lead and Start a new lead are refused at 250; customers' inquiries and other lead work never are", async () => {
    setUp({ tier: 'suprah_go' });
    crmStaff();
    (Lead.countDocuments as jest.Mock).mockResolvedValue(250);
    const added = await run('/leads', 'POST', '/');
    expect(added.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'leads' }] });
    expect(added.error.message).toMatch(/allows 250 active leads and your dealership has 250, so a lead can't be added by hand\. Customers' inquiries still come in/);
    expect((await run('/crm/lead-intake', 'POST', '/leads/l1/fresh-lead')).error).toMatchObject({ statusCode: 403 });
    // Only active leads count: not closed, sold or lost ones, Not a Lead, combined ones, or Demo Lab customers.
    const counted = (Lead.countDocuments as jest.Mock).mock.calls[0][0];
    expect(counted).toEqual({
      organizationId: ORG_ID,
      status: { $in: LIFECYCLE_ACTIVE_STATUSES },
      'combinedInto.leadId': { $exists: false },
      source: { $ne: 'Demo' },
    });
    for (const closed of ['Sold', 'Bought Elsewhere', 'Closed', 'Not a Lead', 'Test Lead', 'Do Not Contact']) expect(LIFECYCLE_ACTIVE_STATUSES).not.toContain(closed);
    expect(LIFECYCLE_ACTIVE_STATUSES).toEqual(expect.arrayContaining(['New', 'Contacted', 'Appointment Set']));

    // Leads from email, texts and the website never pass through these, and other lead work isn't counted.
    signIn.crm.mockClear();
    for (const [prefix, method, p] of [
      ['/leads', 'POST', '/adf'],
      ['/leads', 'PUT', '/l1'],
      ['/leads', 'POST', '/l1/notes'],
      ['/crm/lead-intake', 'POST', '/reviews/i1/resolve'],
      ['/crm/lead-intake', 'POST', '/leads/l1/merge'],
    ] as const) {
      expect((await run(prefix, method, p)).error).toBeUndefined();
    }
    expect(signIn.crm).not.toHaveBeenCalled();

    (Lead.countDocuments as jest.Mock).mockResolvedValue(249);
    expect((await run('/leads', 'POST', '/')).error).toBeUndefined();
  });

  it('Premium and up add leads without counting or holding', async () => {
    setUp({ tier: 'suprah_premium' });
    crmStaff();
    expect((await run('/leads', 'POST', '/')).error).toBeUndefined();
    expect(Lead.countDocuments).not.toHaveBeenCalled();
    expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('projects: a third project group is refused on Go and Premium; editing one is not; Premium Pro is unlimited', async () => {
    setUp({ tier: 'suprah_premium' });
    crmStaff();
    (ProjectGroup.countDocuments as jest.Mock).mockResolvedValue(2);
    const third = await run('/crm/projects', 'POST', '/groups');
    expect(third.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'projects' }] });
    expect(third.error.message).toMatch(/allows 2 active projects \(project groups\) and your dealership has 2/);
    expect((ProjectGroup.countDocuments as jest.Mock).mock.calls[0][0]).toEqual({ organizationId: ORG_ID, deletedAt: null });
    for (const [method, p] of [['PATCH', '/groups/g1'], ['POST', '/groups/g1/sections'], ['POST', '/folders/f1/tasks']] as const) {
      expect((await run('/crm/projects', method, p)).error).toBeUndefined();
    }
    (ProjectGroup.countDocuments as jest.Mock).mockResolvedValue(1);
    expect((await run('/crm/projects', 'POST', '/groups')).error).toBeUndefined();
    setUp({ tier: 'suprah_premium_pro' });
    clearPlanLimitsCache();
    (ProjectGroup.countDocuments as jest.Mock).mockResolvedValue(40);
    expect((await run('/crm/projects', 'POST', '/groups')).error).toBeUndefined();
  });

  it("channels: Go's one Suprah Space channel; direct messages, support chats and the automatic channels never count", async () => {
    setUp({ tier: 'suprah_go' });
    crmStaff();
    crmUsers.find.mockReturnValue(q([{ _id: 'u1' }, { _id: 'u2' }]));
    (SupraSpaceConversation.countDocuments as jest.Mock).mockResolvedValue(1);
    const second = await run('/supraspace', 'POST', '/conversations/group');
    expect(second.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'channels' }] });
    expect(second.error.message).toMatch(/allows 1 Suprah Space channel and your dealership has 1\. Direct messages aren't limited/);
    expect(crmUsers.find.mock.calls[0][0]).toEqual({ organizationId: ORG_ID });
    expect((SupraSpaceConversation.countDocuments as jest.Mock).mock.calls[0][0]).toEqual({
      type: 'group',
      members: { $in: ['u1', 'u2'] },
      createdBy: { $in: ['u1', 'u2'] },
      isActive: { $ne: false },
      deletedAt: null,
      'metadata.type': null,
      name: { $nin: AUTOMATIC_CHANNEL_NAMES },
    });
    for (const [method, p] of [['POST', '/conversations/direct'], ['POST', '/spaces'], ['POST', `/conversations/${ROOM}/messages`], ['PATCH', `/conversations/${ROOM}`]] as const) {
      expect((await run('/supraspace', method, p)).error).toBeUndefined();
    }
    // The automatic channels' names match the ones Suprah Space makes.
    const shift = fs.readFileSync(path.join(__dirname, '../../src/services/shiftAlerts.service.ts'), 'utf8');
    const space = fs.readFileSync(path.join(__dirname, '../../src/controllers/supraspace.controller.ts'), 'utf8');
    expect(shift).toContain("const SHIFT_ALERTS_CHANNEL_NAME = 'Shift Alerts';");
    expect(space).toContain("const DAYPULSE_REPORT_CHANNEL_NAME = 'DayPulse Reports';");
    expect(AUTOMATIC_CHANNEL_NAMES).toEqual(['Shift Alerts', 'DayPulse Reports']);
  });

  it("existing leads, projects and channels keep working, a downgrade isn't refused for them, and nothing counts until limits start", async () => {
    setUp({ active: false, tier: 'suprah_go' });
    crmStaff();
    expect((await run('/leads', 'POST', '/')).error).toBeUndefined();
    expect((await run('/supraspace', 'POST', '/conversations/group')).error).toBeUndefined();
    expect(Lead.countDocuments).not.toHaveBeenCalled();
    setUp({ tier: 'suprah_go' });
    clearPlanLimitsCache();
    people({ staff: ['a@d.com'] });
    orgs.findById.mockReturnValue(q({ ownerId: OWNER_ID }));
    (CrmLocation.countDocuments as jest.Mock).mockResolvedValue(1);
    (Lead.countDocuments as jest.Mock).mockResolvedValue(900);
    expect(await downgradeProblem(ORG_ID, 'suprah_go')).toBeNull();
    expect(Lead.countDocuments).not.toHaveBeenCalled();
  });

  it('the Subscription page shows each count with its limit, and how many cars customers see', async () => {
    setUp({ tier: 'suprah_go' });
    people({ staff: ['a@d.com'] });
    orgs.findById.mockReturnValue(q({ ownerId: OWNER_ID }));
    (CrmLocation.countDocuments as jest.Mock).mockResolvedValue(1);
    (Lead.countDocuments as jest.Mock).mockResolvedValue(120);
    (ProjectGroup.countDocuments as jest.Mock).mockResolvedValue(1);
    crmUsers.find.mockReturnValue(q([{ _id: 'u1', email: 'a@d.com' }]));
    (SupraSpaceConversation.countDocuments as jest.Mock).mockResolvedValue(1);
    (Vehicle.countDocuments as jest.Mock).mockResolvedValue(62);
    const view = await planLimitsView(ORG_ID, 'suprah_go');
    expect(view).toMatchObject({
      leads: { used: 120, limit: 250 },
      projects: { used: 1, limit: 2 },
      channels: { used: 1, limit: 1 },
      listings: { ready: 62, limit: 50, shown: 50 },
    });
    expect((Vehicle.countDocuments as jest.Mock).mock.calls[0][0]).toEqual({ organizationId: ORG_ID, isDeleted: false, status: 'Ready for Sale', isArchived: { $ne: true } });
    const ultra = await planLimitsView(ORG_ID, 'suprah_premium_ultra');
    expect(ultra.listings).toEqual({ ready: 62, limit: null, shown: 62 });
  });
});

describe('Phase 2b: car listings in Shop (2026-11-28)', () => {
  const OTHER = '64b7f0c2a1b2c3d4e5f60aaa';
  const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => new mongoose.Types.ObjectId((from + i).toString(16).padStart(24, '0')));
  let connected: jest.SpyInstance;
  beforeEach(() => {
    connected = jest.spyOn(listingDatabase, 'connected').mockReturnValue(true);
  });
  afterEach(() => connected.mockRestore());

  /** A Go dealership with 62 cars ready for sale (the 50 listed longest show) and one with 10. */
  function twoGoDealerships() {
    setUp({ tier: 'suprah_go' });
    orgs.find.mockReturnValue(q([{ _id: ORG_ID, subscription: { tier: 'suprah_go' } }, { _id: OTHER }]));
    const first50 = ids(50);
    (Vehicle.aggregate as jest.Mock)
      .mockResolvedValueOnce([{ _id: ORG_ID, ready: 62 }, { _id: OTHER, ready: 10 }])
      .mockResolvedValueOnce(first50.map((_id) => ({ _id })));
    return first50;
  }

  it('only Go dealerships with more than 50 cars ready for sale are limited, to the 50 listed longest', async () => {
    const first50 = twoGoDealerships();
    const condition = await planListingCondition();
    expect(condition).toEqual({ $or: [{ organizationId: { $nin: [ORG_ID] } }, { _id: { $in: first50 } }] });
    expect(orgs.find.mock.calls[0][0]).toEqual({ 'subscription.tier': { $nin: ['suprah_premium', 'suprah_premium_pro', 'suprah_premium_ultra', 'suprah_origin'] } });
    const [countStep] = (Vehicle.aggregate as jest.Mock).mock.calls[0][0];
    expect(countStep.$match).toEqual({ isDeleted: false, status: 'Ready for Sale', isArchived: { $ne: true }, organizationId: { $in: [ORG_ID, OTHER] } });
    const pick = (Vehicle.aggregate as jest.Mock).mock.calls[1][0];
    expect(pick).toEqual([
      { $match: { isDeleted: false, status: 'Ready for Sale', isArchived: { $ne: true }, organizationId: ORG_ID } },
      { $addFields: { listedSince: { $ifNull: ['$dateAdded', '$createdAt'] } } },
      { $sort: { listedSince: 1, _id: 1 } },
      { $limit: 50 },
      { $project: { _id: 1 } },
    ]);
    // Worked out once a minute, not on every search.
    await planListingCondition();
    expect(Vehicle.aggregate).toHaveBeenCalledTimes(2);

    const shows = await planShowsCheck();
    expect(shows({ _id: first50[0], organizationId: ORG_ID })).toBe(true);
    expect(shows({ _id: ids(1, 900)[0], organizationId: ORG_ID })).toBe(false);
    expect(shows({ _id: ids(1, 901)[0], organizationId: OTHER })).toBe(true);
    expect(await planListingsFor(ORG_ID)).toEqual({ limit: 50, ready: 62, shownIds: first50.map(String) });
    expect(await planListingsFor(OTHER)).toBeNull();
  });

  it("is added next to a search's own conditions, and adds nothing when nothing waits", async () => {
    twoGoDealerships();
    const search = await withPlanListings({ status: 'Ready for Sale', $and: [{ make: 'Ford' }] });
    expect(search.$and).toHaveLength(2);
    expect(search.$and[0]).toEqual({ make: 'Ford' });
    expect(await planListingQuery()).toEqual({ $and: [expect.objectContaining({ $or: expect.any(Array) })] });

    forgetPlanListings();
    orgs.find.mockReturnValue(q([{ _id: OTHER }]));
    (Vehicle.aggregate as jest.Mock).mockReset().mockResolvedValueOnce([{ _id: OTHER, ready: 10 }]);
    expect(await planListingQuery()).toEqual({});
    expect(await withPlanListings({ status: 'Ready for Sale' })).toEqual({ status: 'Ready for Sale' });
  });

  it('every car shows until limits start, while the database reconnects, or if the check fails', async () => {
    setUp({ active: false });
    expect(await planListingCondition()).toBeNull();
    expect(orgs.find).not.toHaveBeenCalled();

    forgetPlanListings();
    clearPlanLimitsCache();
    setUp({ tier: 'suprah_go' });
    connected.mockReturnValue(false);
    expect(await planListingCondition()).toBeNull();
    expect(orgs.find).not.toHaveBeenCalled();

    connected.mockReturnValue(true);
    orgs.find.mockImplementation(() => { throw new Error('database down'); });
    expect(await planListingCondition()).toBeNull();
    expect((await planShowsCheck())({ _id: 'x', organizationId: ORG_ID })).toBe(true);
  });

  it("a waiting car is listed as not available in the customer's Wishlist", () => {
    const car = { _id: 'c1', organizationId: ORG_ID, status: 'Ready for Sale', year: 2020, make: 'Ford', modelName: 'F-150' };
    const shown = wishlistEntries(['c1'], [car], () => ({ make: 'Ford' }));
    expect(shown[0]).toMatchObject({ id: 'c1', available: true });
    const waiting = wishlistEntries(['c1'], [car], () => ({ make: 'Ford' }), () => false);
    expect(waiting[0]).toMatchObject({ id: 'c1', available: false, make: 'Ford' });
  });

  it("customers' car page, shared links, saving, asking and shipping quotes use it; staff lookups don't", () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');
    const vehicles = read('controllers/vehicle.controller.ts');
    expect(vehicles).toContain('...scope.filter, ...(scope.staff ? {} : await planListingQuery()) };');
    expect(vehicles).toContain('isDeleted: false, ...MARKETPLACE_VEHICLE_FILTER, ...(await planListingQuery()) })');
    expect(vehicles.match(/\.\.\.\(await planListingQuery\(\)\),/g)).toHaveLength(1);
    const saved = read('controllers/savedVehicle.controller.ts');
    expect(saved).toContain("select('status isArchived isDeleted organizationId')");
    expect(saved).toContain('!(await planShows(vehicle as any))');
    expect(saved).toContain('await planShowsCheck());');
    expect(read('middleware/leadContext.middleware.ts')).toContain("user.role !== 'super_admin' && (!isOnMarketplace(vehicle) || !(await planShows(vehicle)))");
    expect(read('controllers/quote.controller.ts')).toMatch(/status: 'Ready for Sale',\r?\n\s+\.\.\.\(await planListingQuery\(\)\),/);
    const routes = read('routes/payment.routes.ts');
    expect(routes.indexOf("router.get('/plan/listings'")).toBeGreaterThan(routes.indexOf("\"Only your dealership's staff can view or manage payments.\""));
  });
});

describe("Phase 2b: Shop's own searches (separate commit for sir RJ's review)", () => {
  it('the Shop list and its filters, the shopping assistant and Shop AI only offer cars the plan shows', () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');
    const vehicles = read('controllers/vehicle.controller.ts');
    expect(vehicles).toMatch(/const shownByPlan = await planListingCondition\(\);\r?\n\s+if \(shownByPlan\) and\.push\(shownByPlan\);\r?\n\s+if \(and\.length\) filter\.\$and = and;/);
    expect(vehicles.match(/isArchived: \{ \$ne: true \},\r?\n\s+\.\.\.shownByPlan,/g)).toHaveLength(2);
    const assistant = read('controllers/shopAssistant.controller.ts');
    expect(assistant).toContain('Vehicle.find(await withPlanListings(filter))');
    expect(assistant).toContain('const forSale = await withPlanListings({ ...MARKETPLACE_VEHICLE_FILTER, isDeleted: false });');
    const shopAi = read('controllers/customerShopAi.controller.ts');
    expect(shopAi.match(/Vehicle\.find\(await withPlanListings\(/g)).toHaveLength(3);
  });
});

describe('Phase 2b: adding a car by hand, and testing with lower caps', () => {
  const saved = { env: process.env.NODE_ENV, caps: process.env.PLAN_TEST_CAPS };
  afterEach(() => {
    process.env.NODE_ENV = saved.env;
    if (saved.caps === undefined) delete process.env.PLAN_TEST_CAPS;
    else process.env.PLAN_TEST_CAPS = saved.caps;
  });

  it('on Suprah Go, adding a car by hand stops at 50 cars ready for sale; changing or reading cars never does', async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({ role: 'admin' });
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    (Vehicle.countDocuments as jest.Mock).mockResolvedValue(50);
    const added = await run('/vehicles', 'POST', '/');
    expect(added.error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'listings' }] });
    expect(added.error.message).toMatch(/Your plan shows 50 cars in Shop and your dealership has 50 ready for sale, so a car can't be added by hand\. Cars from your inventory feed still come in and wait for a spot\./);
    expect((Vehicle.countDocuments as jest.Mock).mock.calls[0][0]).toEqual({ organizationId: ORG_ID, isDeleted: false, status: 'Ready for Sale', isArchived: { $ne: true } });
    for (const [method, p] of [['GET', '/'], ['PUT', '/v1'], ['PATCH', '/v1/status'], ['POST', '/v1/notes'], ['POST', '/v1/reserve']] as const) {
      expect((await run('/vehicles', method, p)).error).toBeUndefined();
    }
    (Vehicle.countDocuments as jest.Mock).mockResolvedValue(49);
    expect((await run('/vehicles', 'POST', '/')).error).toBeUndefined();
    setUp({ tier: 'suprah_premium' });
    clearPlanLimitsCache();
    (Vehicle.countDocuments as jest.Mock).mockClear().mockResolvedValue(900);
    expect((await run('/vehicles', 'POST', '/')).error).toBeUndefined();
    expect(Vehicle.countDocuments).not.toHaveBeenCalled();
  });

  it('the computer-only test switch lowers the counted caps; seats, unlimited plans and production stay as they are', () => {
    process.env.NODE_ENV = 'development';
    process.env.PLAN_TEST_CAPS = 'leads=3, listings=0,projects=1,channels=1,seats=1,locations=0,junk,leads2=9';
    expect(capOf('leads', 'suprah_go')).toBe(3);
    expect(capOf('listings', 'suprah_go')).toBe(0);
    expect(capOf('projects', 'suprah_premium')).toBe(1);
    expect(capOf('channels', 'suprah_go')).toBe(1);
    expect(capOf('seats', 'suprah_go')).toBe(5);
    expect(capOf('locations', 'suprah_go')).toBe(1);
    expect(capOf('leads', 'suprah_premium')).toBeNull();
    expect(capOf('projects', 'suprah_premium_pro')).toBeNull();
    // Never raises a cap.
    process.env.PLAN_TEST_CAPS = 'leads=999';
    expect(capOf('leads', 'suprah_go')).toBe(250);
    process.env.PLAN_TEST_CAPS = 'leads=3';
    process.env.NODE_ENV = 'production';
    expect(capOf('leads', 'suprah_go')).toBe(250);
  });

  it('with the test switch at 0 cars, a Go dealership shows none (no car is picked)', async () => {
    process.env.NODE_ENV = 'development';
    process.env.PLAN_TEST_CAPS = 'listings=0';
    const connected = jest.spyOn(listingDatabase, 'connected').mockReturnValue(true);
    try {
      setUp({ tier: 'suprah_go' });
      orgs.find.mockReturnValue(q([{ _id: ORG_ID, subscription: { tier: 'suprah_go' } }]));
      (Vehicle.aggregate as jest.Mock).mockResolvedValueOnce([{ _id: ORG_ID, ready: 2 }]);
      expect(await planListingCondition()).toEqual({ $or: [{ organizationId: { $nin: [ORG_ID] } }, { _id: { $in: [] } }] });
      expect(Vehicle.aggregate).toHaveBeenCalledTimes(1);
      expect(await planListingsFor(ORG_ID)).toEqual({ limit: 0, ready: 2, shownIds: [] });
    } finally {
      connected.mockRestore();
    }
  });
});

describe('plan gaps (2026-11-29): AI tools inside other modules', () => {
  it('locks an AI reply draft, a new AI summary and pausing the AI in Leads, the website chat and Suprah Meet; reading stays open', () => {
    const leads = PLAN_GATED_ROUTES.find((r) => r.prefix === '/leads' && r.feature === 'autrix_ai')!;
    for (const p of ['/l1/ai-draft', '/l1/ai-summary/regenerate', '/l1/ai-pause', '/l1/ai-resume']) expect(routeMatches(leads, 'POST', p)).toBe(true);
    expect(routeMatches(leads, 'GET', '/l1/ai-summary')).toBe(false);
    for (const p of ['/', '/l1/notes', '/l1/appointment', '/adf', '/l1/ai-summaryx']) expect(routeMatches(leads, 'POST', p)).toBe(false);
    const chat = PLAN_GATED_ROUTES.find((r) => r.prefix === '/crm/webchat')!;
    expect(routeMatches(chat, 'POST', '/leads/l1/ai-pause')).toBe(true);
    expect(routeMatches(chat, 'POST', '/leads/l1/ai-resume')).toBe(true);
    expect(routeMatches(chat, 'POST', '/leads/l1/messages')).toBe(false);
    const meet = PLAN_GATED_ROUTES.find((r) => r.prefix === '/crm/meet')!;
    expect(routeMatches(meet, 'POST', '/meetings/abc-def/ai/process')).toBe(true);
    expect(routeMatches(meet, 'GET', '/meetings/abc-def/ai')).toBe(false);
    expect(routeMatches(meet, 'POST', '/meetings/abc-def/recording/stop')).toBe(false);
  });

  it('Go is refused with the plan message; Premium passes; adding a lead by hand is still counted on the same module', async () => {
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    expect((await run('/leads', 'POST', '/l1/ai-draft')).error).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LOCKED_CODE, feature: 'autrix_ai' }] });
    expect((await run('/crm/meet', 'POST', '/meetings/m1/ai/process')).error).toMatchObject({ statusCode: 403 });
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    (Lead.countDocuments as jest.Mock).mockResolvedValue(250);
    expect((await run('/leads', 'POST', '/')).error).toMatchObject({ errors: [{ code: PLAN_LIMIT_CODE, limit: 'leads' }] });
    setUp({ tier: 'suprah_premium' });
    clearPlanLimitsCache();
    expect((await run('/leads', 'POST', '/l1/ai-draft')).error).toBeUndefined();
    expect((await run('/crm/webchat', 'POST', '/leads/l1/ai-pause')).error).toBeUndefined();
  });
});

describe('plan gaps (2026-11-29): checks for code outside the shared route list', () => {
  let connected: jest.SpyInstance;
  beforeEach(() => {
    connected = jest.spyOn(planDatabase, 'connected').mockReturnValue(true);
  });
  afterEach(() => connected.mockRestore());

  it('Autrix AI is blocked only on plans without it, only once limits are on, and never on a failure', async () => {
    setUp({ tier: 'suprah_go' });
    expect(await planBlocksAutrixAi(ORG_ID)).toBe(true);
    setUp({ tier: 'suprah_premium' });
    clearPlanLimitsCache();
    expect(await planBlocksAutrixAi(ORG_ID)).toBe(false);
    setUp({ active: false, tier: 'suprah_go' });
    clearPlanLimitsCache();
    expect(await planBlocksAutrixAi(ORG_ID)).toBe(false);
    // Not a dealership id, the database reconnecting, or the check failing: the AI works as before.
    setUp({ tier: 'suprah_go' });
    clearPlanLimitsCache();
    expect(await planBlocksAutrixAi('global')).toBe(false);
    expect(await planBlocksAutrixAi(undefined)).toBe(false);
    connected.mockReturnValue(false);
    expect(await planBlocksAutrixAi(ORG_ID)).toBe(false);
    connected.mockReturnValue(true);
    (SystemConfig.findOne as jest.Mock).mockImplementation(() => { throw new Error('database down'); });
    expect(await planBlocksAutrixAi(ORG_ID)).toBe(false);
  });

  it('a lead from outside the CRM pages is refused at the active lead cap, except for super admins and unlimited plans', async () => {
    setUp({ tier: 'suprah_go' });
    (Lead.countDocuments as jest.Mock).mockResolvedValue(250);
    const refused = await leadByHandProblem(ORG_ID, { email: 'rep@dealer.com' });
    expect(refused).toMatchObject({ statusCode: 403, errors: [{ code: PLAN_LIMIT_CODE, limit: 'leads' }] });
    expect(refused?.message).toMatch(/allows 250 active leads and your dealership has 250, so a lead can't be added by hand/);
    (User.exists as jest.Mock).mockResolvedValue({ _id: 'sa' });
    expect(await leadByHandProblem(ORG_ID, { email: 'Boss@Suprah.ai' })).toBeNull();
    expect(User.exists).toHaveBeenLastCalledWith({ email: 'boss@suprah.ai', role: 'super_admin' });
    (User.exists as jest.Mock).mockResolvedValue(null);
    (Lead.countDocuments as jest.Mock).mockResolvedValue(249);
    expect(await leadByHandProblem(ORG_ID, { email: 'rep@dealer.com' })).toBeNull();
    setUp({ tier: 'suprah_premium' });
    clearPlanLimitsCache();
    (Lead.countDocuments as jest.Mock).mockClear();
    expect(await leadByHandProblem(ORG_ID, null)).toBeNull();
    expect(Lead.countDocuments).not.toHaveBeenCalled();
    setUp({ active: false });
    clearPlanLimitsCache();
    expect(await leadByHandProblem(ORG_ID, null)).toBeNull();
  });

  it("Shop's saved copies get a new tag whenever the cars shown change", async () => {
    expect(await planListingVersion()).toBe('all');
    forgetPlanListings();
    setUp({ tier: 'suprah_go' });
    orgs.find.mockReturnValue(q([{ _id: ORG_ID, subscription: { tier: 'suprah_go' } }]));
    const car = (n: number) => ({ _id: new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0')) });
    (Vehicle.aggregate as jest.Mock)
      .mockResolvedValueOnce([{ _id: ORG_ID, ready: 62 }])
      .mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => car(i + 1)));
    const first = await planListingVersion();
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    forgetPlanListings();
    (Vehicle.aggregate as jest.Mock)
      .mockResolvedValueOnce([{ _id: ORG_ID, ready: 62 }])
      .mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => car(i + 2)));
    const second = await planListingVersion();
    expect(second).toMatch(/^[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
  });
});

describe("plan gaps: automatic AI on plans without Autrix AI (shared AI setting, for sir RJ's review)", () => {
  const saved = process.env.AI_AGENT_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.AI_AGENT_ENABLED;
    else process.env.AI_AGENT_ENABLED = saved;
  });

  it('every channel is off, as if the dealership turned the AI off, so nothing is written or sent; other plans keep their own settings', async () => {
    const { resolveAiChannelModes, decideAiDelivery } = jest.requireActual('../../src/services/aiOperatingMode.service');
    process.env.AI_AGENT_ENABLED = 'true';
    const connected = jest.spyOn(planDatabase, 'connected').mockReturnValue(true);
    try {
      (SystemConfig.findOne as jest.Mock).mockReturnValue(q({ value: { startsAt: '2026-01-01T07:00:00.000Z' } }));
      let tier = 'suprah_go';
      orgs.findById.mockImplementation(() => q({ _id: ORG_ID, subscription: { tier }, metadata: { aiAgentModes: { sms: 'live', email: 'live', webchat: 'live' } } }));
      // "configured" off is what makes the website chat send its usual "a member of our team will get back to you" note.
      expect(await resolveAiChannelModes(ORG_ID)).toEqual({ sms: 'off', email: 'off', webchat: 'off', source: 'configured' });
      const decision = await decideAiDelivery({ organizationId: ORG_ID, channel: 'sms', workflow: 'sms_followup' });
      expect(decision).toMatchObject({ action: 'skip', mode: 'off' });

      tier = 'suprah_premium';
      clearPlanLimitsCache();
      expect(await resolveAiChannelModes(ORG_ID)).toEqual({ sms: 'live', email: 'live', webchat: 'live', source: 'configured' });
    } finally {
      connected.mockRestore();
    }
  });

  it('the website chat sends its usual note when the AI is configured off', () => {
    const chat = fs.readFileSync(path.join(__dirname, '../../src/controllers/webchat.controller.ts'), 'utf8');
    expect(chat).toContain("if (webchatSource === 'configured') await sendWebchatUnavailableAck(session);");
    const ack = fs.readFileSync(path.join(__dirname, '../../src/utils/webchatAck.ts'), 'utf8');
    expect(ack).toContain('a member of our team will get back to you as soon as possible.');
  });
});

describe("plan gaps: the Chrome extension's new lead (for sir RJ's review)", () => {
  it('checks the active lead cap after looking for an existing lead and before adding one', () => {
    const ext = fs.readFileSync(path.join(__dirname, '../../src/services/crmExtension.service.ts'), 'utf8');
    expect(ext).toMatch(/if \(existing\) return \{ created: false[^\n]*\r?\n[^\n]*\r?\n\s+const overPlan = await leadByHandProblem\(orgId, crmUser\);\r?\n\s+if \(overPlan\) throw overPlan;/);
    expect(ext.indexOf('await leadByHandProblem(orgId, crmUser)')).toBeLessThan(ext.indexOf('const lead: any = await new Lead({'));
  });
});

describe("plan gaps: Shop's filter lists follow the plan (for sir RJ's review)", () => {
  it("saves the filter list under the plan's tag, and clearing car caches still clears it", () => {
    const vehicles = fs.readFileSync(path.join(__dirname, '../../src/controllers/vehicle.controller.ts'), 'utf8');
    expect(vehicles).toContain('const cacheKey = `veh:filters:marketplace:${await planListingVersion()}`;');
    expect(vehicles).toContain('await cacheService.invalidateByPrefix("veh:");');
  });
});

describe("plan gaps: Shop AI and the shopping assistant skip archived cars (for sir RJ's review)", () => {
  it("start from the same cars Shop lists (ready for sale and not archived)", () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');
    const assistant = read('controllers/shopAssistant.controller.ts');
    const shopAi = read('controllers/customerShopAi.controller.ts');
    expect(assistant).toContain('const filter: any = { ...MARKETPLACE_VEHICLE_FILTER, isDeleted: false };');
    expect(shopAi).toContain('const filter: any = { ...MARKETPLACE_VEHICLE_FILTER, isDeleted: false };');
    expect(shopAi).toMatch(/withPlanListings\(\{\r?\n\s+\.\.\.MARKETPLACE_VEHICLE_FILTER,\r?\n\s+isDeleted: false,/);
    for (const text of [assistant, shopAi]) expect(text).not.toMatch(/status: ['"]Ready for Sale['"], isDeleted: false/);
  });
});

describe('plan messages never read as AI credit errors (2026-11-29)', () => {
  // SupraLeo, its panel and Suprah Space show any error matching this as
  // "Low Suprah Autrix credits", so no plan message may match it.
  const AI_CREDIT_RULE = /credit balance|plans? & billing|billing|upgrade|purchase credits|anthropic api/i;

  it('locked features, seats, locations, leads, cars, projects and channels all say "change the plan"', async () => {
    const messages: string[] = [];
    setUp({ tier: 'suprah_go' });
    signedInAs({}, 'crm');
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    for (const [prefix, method, p] of [['/supraleo', 'POST', '/chat'], ['/mail', 'GET', '/inbox'], ['/crm/communications', 'POST', '/rtc/token'], ['/crm/biometric', 'GET', '/credentials']] as const) {
      messages.push((await run(prefix, method, p)).error.message);
    }
    (CrmLocation.countDocuments as jest.Mock).mockResolvedValue(1);
    messages.push((await run('/crm/locations', 'POST', '/')).error.message);
    (Lead.countDocuments as jest.Mock).mockResolvedValue(250);
    messages.push((await run('/leads', 'POST', '/')).error.message);
    (ProjectGroup.countDocuments as jest.Mock).mockResolvedValue(2);
    messages.push((await run('/crm/projects', 'POST', '/groups')).error.message);
    crmUsers.find.mockReturnValue(q([{ _id: 'u1' }]));
    (SupraSpaceConversation.countDocuments as jest.Mock).mockResolvedValue(1);
    messages.push((await run('/supraspace', 'POST', '/conversations/group')).error.message);
    signedInAs({ role: 'admin' });
    (Vehicle.countDocuments as jest.Mock).mockResolvedValue(50);
    messages.push((await run('/vehicles', 'POST', '/')).error.message);
    people({ staff: ['a@d.com', 'b@d.com', 'c@d.com', 'd@d.com'] });
    messages.push((await run('/invitations', 'POST', '/', { email: 'new@d.com', role: 'member' })).error.message);
    people({ staff: ['a@d.com', 'b@d.com', 'c@d.com'] });
    messages.push((await run('/invitations', 'POST', '/bulk', { emails: ['x@d.com', 'y@d.com'], role: 'member' })).error.message);

    expect(messages).toHaveLength(11);
    for (const message of messages) {
      expect(message).toMatch(/change the plan on the Subscription page/);
      expect(message).not.toMatch(AI_CREDIT_RULE);
    }
  });
});
