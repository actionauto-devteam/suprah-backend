import crypto from 'crypto';
import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import Vehicle from '../models/Vehicle.model';
import Lead from '../models/lead.model';
import Load from '../models/Load.model';
import Feed from '../models/Feed.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import DriverProfile from '../models/DriverProfile.model';
import Department from '../models/Department.model';
import { getOrgDepartments } from './department.service';
import { LEAD_SOURCE } from '../constants/leadSource';
import logger from '../utils/logger';
import {
  DEMO_WORKSPACE_SLUG,
  invalidateDemoWorkspaceCache,
} from './demoWorkspace.service';
import { invalidateActiveOrganizations } from './activeOrganizations.service';

const STAFF_EMAIL_DEFAULT = 'store-reviewer@example.com';
const DRIVER_EMAIL_DEFAULT = 'driver-reviewer@example.com';
const TEAMMATE_EMAIL = 'teammate@example.com';
const OWNER_EMAIL = 'demo-owner@example.com';
const CRM_STAFF_USERNAME = 'REVIEWERDEMO';
const CRM_TEAMMATE_USERNAME = 'REVIEWTEAM';

export interface DemoReviewerProvisionResult {
  skipped: boolean;
  reason?: string;
  orgId?: string;
  staffEmail?: string;
  driverEmail?: string | null;
  createdOrg?: boolean;
}

function envFlag(name: string): boolean {
  return String(process.env[name] ?? '').trim().toLowerCase() === 'true';
}

function requiredPassword(name: string): string | null {
  const value = String(process.env[name] ?? '');
  if (!value) return null;
  if (value.length < 12) {
    throw new Error(`${name} must be at least 12 characters.`);
  }
  return value;
}

function passwordHash(name: string): string | null {
  const value = String(process.env[name] ?? '').trim();
  if (!value) return null;
  if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(value)) {
    throw new Error(`${name} must be a bcrypt hash.`);
  }
  return value;
}

async function applyStoredPassword(model: { updateOne: Function }, id: unknown, hash: string | null): Promise<void> {
  if (!hash) return;
  await model.updateOne({ _id: id }, { $set: { password: hash } });
}

function staffEmail(): string {
  return String(process.env.DEMO_REVIEWER_STAFF_EMAIL || STAFF_EMAIL_DEFAULT).trim().toLowerCase();
}

function driverEmail(): string {
  return String(process.env.DEMO_REVIEWER_DRIVER_EMAIL || DRIVER_EMAIL_DEFAULT).trim().toLowerCase();
}

async function refuseIfEmailTakenByRealAccount(email: string, orgId: mongoose.Types.ObjectId): Promise<void> {
  const user = await User.findOne({ email }).select('organizationId isActive').lean();
  if (user && String((user as any).organizationId ?? '') !== String(orgId)) {
    throw new Error(`Refusing to provision: ${email} already belongs to another account.`);
  }
  const crm = await CrmUser.findOne({ email }).select('organizationId isActive').lean();
  if (crm && String((crm as any).organizationId ?? '') !== String(orgId)) {
    throw new Error(`Refusing to provision: CRM email ${email} already belongs to another account.`);
  }
}

async function ensureUser(opts: {
  email: string;
  password: string | null;
  name: string;
  role: 'admin' | 'employee' | 'driver';
  organizationId: mongoose.Types.ObjectId;
  organizationRole: string;
  phone?: string;
}): Promise<any> {
  await refuseIfEmailTakenByRealAccount(opts.email, opts.organizationId);
  let user = await User.findOne({ email: opts.email });
  if (!user) {
    if (!opts.password) {
      throw new Error(`Cannot create ${opts.email}: password env var is missing.`);
    }
    user = await User.create({
      email: opts.email,
      password: opts.password,
      name: opts.name,
      role: opts.role,
      organizationId: opts.organizationId,
      organizationRole: opts.organizationRole,
      emailVerified: true,
      onboardingCompleted: true,
      isActive: true,
      isApproved: true,
      personalInfo: opts.phone ? { phone: opts.phone } : undefined,
    });
    return user;
  }

  const updates: Record<string, unknown> = {
    organizationId: opts.organizationId,
    organizationRole: opts.organizationRole,
    role: opts.role,
    emailVerified: true,
    onboardingCompleted: true,
    isActive: true,
    isApproved: true,
  };
  if (opts.password && envFlag('DEMO_REVIEWER_RESET_PASSWORDS')) {
    user.password = opts.password;
  }
  Object.assign(user, updates);
  await user.save();
  return user;
}

async function ensureCrmUser(opts: {
  email: string;
  username: string;
  password: string | null;
  fullName: string;
  role: 'admin' | 'employee';
  organizationId: mongoose.Types.ObjectId;
  department: string;
}): Promise<any> {
  let crm = await CrmUser.findOne({ email: opts.email });
  if (!crm) {
    if (!opts.password) {
      throw new Error(`Cannot create CRM user ${opts.email}: password env var is missing.`);
    }
    crm = await CrmUser.create({
      organizationId: opts.organizationId,
      fullName: opts.fullName,
      username: opts.username,
      email: opts.email,
      password: opts.password,
      role: opts.role,
      department: opts.department,
      isActive: true,
    });
    return crm;
  }
  if (String(crm.organizationId) !== String(opts.organizationId)) {
    throw new Error(`Refusing to provision: CRM email ${opts.email} already belongs to another account.`);
  }
  crm.fullName = opts.fullName;
  crm.role = opts.role;
  crm.department = opts.department;
  crm.isActive = true;
  if (opts.password && envFlag('DEMO_REVIEWER_RESET_PASSWORDS')) {
    crm.password = opts.password;
  }
  await crm.save();
  return crm;
}

async function seedSampleData(org: any, staff: any, staffCrm: any, teammateCrm: any, driver: any | null): Promise<void> {
  const orgId = String(org._id);

  const vehicles = [
    { vin: 'DEMOREVIEWER00001', year: 2022, make: 'Honda', modelName: 'Civic', price: 18950, mileage: 24100, stockNumber: 'DEMO-1001' },
    { vin: 'DEMOREVIEWER00002', year: 2021, make: 'Toyota', modelName: 'RAV4', price: 24600, mileage: 31800, stockNumber: 'DEMO-1002' },
    { vin: 'DEMOREVIEWER00003', year: 2020, make: 'Ford', modelName: 'F-150', price: 27400, mileage: 40200, stockNumber: 'DEMO-1003' },
  ];
  for (const spec of vehicles) {
    const existing = await Vehicle.findOne({ vin: spec.vin });
    if (existing) {
      if (String(existing.organizationId) !== orgId) {
        throw new Error(`Refusing to reuse VIN ${spec.vin}: it belongs to another dealership.`);
      }
      continue;
    }
    await Vehicle.create({
      ...spec,
      status: 'Ready for Sale',
      organizationId: orgId,
      dealerName: org.name,
      dealerCity: 'Salt Lake City',
      dealerState: 'UT',
      dealerZip: '84101',
      dealerAddress: '100 Sample Street',
      isDeleted: false,
      isArchived: false,
      dateAdded: new Date(),
    });
  }

  const leads = [
    { firstName: 'Avery', lastName: 'Sample', email: 'avery.sample@example.com', phone: '+18015550101' },
    { firstName: 'Jordan', lastName: 'Demo', email: 'jordan.demo@example.com', phone: '+18015550102' },
    { firstName: 'Riley', lastName: 'Fictional', email: 'riley.fictional@example.com', phone: '+18015550103' },
  ];
  for (const spec of leads) {
    const existing = await Lead.findOne({ organizationId: org._id, email: spec.email });
    if (existing) continue;
    await Lead.create({
      organizationId: org._id,
      createdBy: staff._id,
      firstName: spec.firstName,
      lastName: spec.lastName,
      email: spec.email,
      phone: spec.phone,
      source: LEAD_SOURCE.DEMO,
      status: 'New',
      channel: 'web',
      comments: 'Fictional reviewer sample lead. No real texts or emails are sent.',
    });
  }

  if (staffCrm && teammateCrm) {
    let conversation = await SupraSpaceConversation.findOne({
      type: 'direct',
      members: { $all: [staffCrm._id, teammateCrm._id], $size: 2 },
    });
    if (!conversation) {
      conversation = await SupraSpaceConversation.create({
        type: 'direct',
        members: [staffCrm._id, teammateCrm._id],
        admins: [staffCrm._id],
        createdBy: staffCrm._id,
        isActive: true,
      });
    }
    const chatText = 'Hi, this is a fictional teammate. You can try reporting or blocking this chat.';
    const existingChat = await SupraSpaceMessage.findOne({ conversationId: conversation._id, content: chatText });
    if (!existingChat) {
      const message = await SupraSpaceMessage.create({
        conversationId: conversation._id,
        sender: teammateCrm._id,
        content: chatText,
        type: 'text',
      });
      conversation.lastMessage = message._id;
      conversation.lastMessageAt = new Date();
      await conversation.save();
    }
  }

  const feedExists = await Feed.findOne({ organizationId: org._id, content: 'Welcome to the Suprah reviewer demo. This workspace uses fictional sample data only.' });
  if (!feedExists && teammateCrm) {
    await Feed.create({
      organizationId: org._id,
      userId: teammateCrm._id,
      authorName: teammateCrm.fullName,
      authorRole: teammateCrm.role,
      content: 'Welcome to the Suprah reviewer demo. This workspace uses fictional sample data only.',
    });
  }

  if (driver) {
    const loadNumber = 'DEMO-LOAD-1';
    const existingLoad = await Load.findOne({ organizationId: orgId, loadNumber });
    if (!existingLoad) {
      await Load.create({
        organizationId: orgId,
        createdBy: staff._id,
        loadNumber,
        postType: 'load-board',
        status: 'Posted',
        trailerType: 'open_3car_wedge',
        pickupLocation: {
          address: '100 Sample Street',
          city: 'Salt Lake City',
          state: 'UT',
          zip: '84101',
        },
        deliveryLocation: {
          address: '200 Example Avenue',
          city: 'Provo',
          state: 'UT',
          zip: '84601',
        },
        vehicles: [{ year: 2022, make: 'Honda', model: 'Civic', vin: 'DEMOREVIEWER00001' }],
        pricing: { carrierPayAmount: 350, estimatedRate: 350 },
        additionalInfo: { visibility: 'public', notes: 'Fictional reviewer sample load.' },
        dates: { firstAvailable: new Date(), pickupDeadline: new Date(Date.now() + 3 * 86400000) },
      });
    }

    const profile = await DriverProfile.findOne({ userId: driver._id });
    if (!profile) {
      await DriverProfile.create({
        userId: driver._id,
        organizationId: orgId,
        firstName: 'Demo',
        lastName: 'Driver',
        phone: '+18015550110',
        city: 'Salt Lake City',
        state: 'UT',
        zipCode: '84101',
        trailerType: 'open_3car_wedge',
        maxVehicleCapacity: 3,
        verificationStatus: 'verified',
        backgroundCheckConsent: true,
        backgroundCheckConsentDate: new Date(),
        verificationAgreement: true,
        verificationAgreementDate: new Date(),
        profileCompletionScore: 100,
        isComplianceExpired: false,
      });
    }
  }
}

/**
 * Idempotent production provisioner for the isolated reviewer dealership.
 * Runs only when DEMO_REVIEWER_PROVISION=true. Passwords come from env and
 * are never logged. Existing real organizations are never modified.
 */
export async function provisionDemoReviewerWorkspace(): Promise<DemoReviewerProvisionResult> {
  if (!envFlag('DEMO_REVIEWER_PROVISION')) {
    return { skipped: true, reason: 'DEMO_REVIEWER_PROVISION is not true' };
  }

  const staffPassword = requiredPassword('DEMO_REVIEWER_STAFF_PASSWORD');
  const staffPasswordHash = passwordHash('DEMO_REVIEWER_STAFF_PASSWORD_HASH');
  if (!staffPassword && !staffPasswordHash) {
    logger.error('[demo-reviewer] DEMO_REVIEWER_PROVISION=true but no staff password or hash is set. Skipping.');
    return { skipped: true, reason: 'missing staff password' };
  }

  const driverPassword = process.env.DEMO_REVIEWER_DRIVER_PASSWORD
    ? requiredPassword('DEMO_REVIEWER_DRIVER_PASSWORD')
    : null;
  const driverPasswordHash = passwordHash('DEMO_REVIEWER_DRIVER_PASSWORD_HASH');

  let org = await Organization.findOne({ slug: DEMO_WORKSPACE_SLUG });
  let createdOrg = false;
  if (org && !org.isDemoWorkspace) {
    throw new Error(`Refusing to provision: slug ${DEMO_WORKSPACE_SLUG} belongs to a non-demo organization.`);
  }

  if (!org) {
    org = await Organization.create({
      name: 'Suprah Reviewer Demo',
      slug: DEMO_WORKSPACE_SLUG,
      status: 'active',
      isDemoWorkspace: true,
      metadata: {
        physicalMailingAddress: '100 Sample Street, Salt Lake City, UT 84101',
        demoWorkspace: true,
      },
      subscription: {
        tier: 'suprah_premium_ultra',
        status: 'active',
        seatLimit: 10,
        startedAt: new Date(),
        updatedAt: new Date(),
      },
      suprahPay: { enabled: false },
    });
    createdOrg = true;
  } else {
    org.isDemoWorkspace = true;
    org.status = 'active';
    org.suprahPay = { ...(org.suprahPay || {}), enabled: false };
    await org.save();
  }

  const orgId = org._id as mongoose.Types.ObjectId;
  await getOrgDepartments(String(orgId));
  await Department.updateOne(
    { organizationId: orgId, key: 'LotTechTeam' },
    { $set: { mobileMonitoringMode: 'always', isMobileMonitoringDept: true, locationRequiredForTimeproof: true } },
  );

  const ownerPassword = crypto.randomBytes(24).toString('base64url');
  const owner = await ensureUser({
    email: OWNER_EMAIL,
    password: ownerPassword,
    name: 'Demo Dealership Owner',
    role: 'admin',
    organizationId: orgId,
    organizationRole: 'owner',
    phone: '+18015550112',
  });

  const staff = await ensureUser({
    email: staffEmail(),
    password: staffPassword || crypto.randomBytes(24).toString('base64url'),
    name: 'Store Reviewer',
    role: 'admin',
    organizationId: orgId,
    organizationRole: 'admin',
    phone: '+18015550100',
  });
  if (staffPasswordHash) {
    await applyStoredPassword(User, staff._id, staffPasswordHash);
  }

  org.ownerId = owner._id;
  org.members = [owner._id, staff._id];
  await org.save();

  const staffCrm = await ensureCrmUser({
    email: staffEmail(),
    username: CRM_STAFF_USERNAME,
    password: staffPassword || crypto.randomBytes(24).toString('base64url'),
    fullName: 'Store Reviewer',
    role: 'admin',
    organizationId: orgId,
    department: 'SalesAndFinance',
  });
  staffCrm.monitoringModeOverride = 'always';
  staffCrm.locationRequiredOverride = 'required';
  await staffCrm.save();
  if (staffPasswordHash) {
    await applyStoredPassword(CrmUser, staffCrm._id, staffPasswordHash);
  }

  const teammatePassword = crypto.randomBytes(24).toString('base64url');
  const teammateCrm = await ensureCrmUser({
    email: TEAMMATE_EMAIL,
    username: CRM_TEAMMATE_USERNAME,
    password: teammatePassword,
    fullName: 'Demo Teammate',
    role: 'employee',
    organizationId: orgId,
    department: 'SalesAndFinance',
  });
  await ensureUser({
    email: TEAMMATE_EMAIL,
    password: teammatePassword,
    name: 'Demo Teammate',
    role: 'employee',
    organizationId: orgId,
    organizationRole: 'employee',
    phone: '+18015550111',
  });

  let driver: any = null;
  if (driverPassword || driverPasswordHash) {
    driver = await ensureUser({
      email: driverEmail(),
      password: driverPassword || crypto.randomBytes(24).toString('base64url'),
      name: 'Demo Driver',
      role: 'driver',
      organizationId: orgId,
      organizationRole: 'driver',
      phone: '+18015550110',
    });
    if (driverPasswordHash) {
      await applyStoredPassword(User, driver._id, driverPasswordHash);
    }
  }

  await seedSampleData(org, staff, staffCrm, teammateCrm, driver);
  invalidateDemoWorkspaceCache();
  invalidateActiveOrganizations();

  logger.info(
    {
      orgId: String(orgId),
      slug: DEMO_WORKSPACE_SLUG,
      staffEmail: staffEmail(),
      staffCrmUsername: CRM_STAFF_USERNAME,
      driverEmail: driver ? driverEmail() : null,
      createdOrg,
    },
    '[demo-reviewer] Isolated reviewer workspace is ready',
  );

  return {
    skipped: false,
    orgId: String(orgId),
    staffEmail: staffEmail(),
    driverEmail: driver ? driverEmail() : null,
    createdOrg,
  };
}

export async function provisionDemoReviewerWorkspaceOnStartup(): Promise<void> {
  if (process.env.NODE_ENV === 'test') return;
  try {
    await provisionDemoReviewerWorkspace();
  } catch (err) {
    logger.error(
      { reason: err instanceof Error ? err.message : 'error' },
      '[demo-reviewer] Provisioning failed; real dealerships were not changed',
    );
  }
}
