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
  DEMO_REVIEWER_STAFF_EMAIL,
  DEMO_WORKSPACE_SLUG,
  invalidateDemoWorkspaceCache,
} from './demoWorkspace.service';
import { invalidateActiveOrganizations } from './activeOrganizations.service';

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

function unusablePassword(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function normalizeEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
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
 * Creates or refreshes the isolated reviewer dealership. The staff account
 * starts with an unusable password. Existing real organizations are never modified.
 */
export async function provisionDemoReviewerWorkspace(): Promise<DemoReviewerProvisionResult> {
  const requestedStaffEmail = DEMO_REVIEWER_STAFF_EMAIL;

  const taken = await User.findOne({ email: requestedStaffEmail }).select('organizationId').lean();
  const takenCrm = await CrmUser.findOne({ email: requestedStaffEmail }).select('organizationId').lean();
  for (const account of [taken, takenCrm]) {
    if (!account) continue;
    const takenOrg = await Organization.findById((account as any).organizationId).select('isDemoWorkspace slug').lean();
    if (!takenOrg || !(takenOrg as any).isDemoWorkspace || (takenOrg as any).slug !== DEMO_WORKSPACE_SLUG) {
      throw new Error(`Refusing to provision: ${requestedStaffEmail} already belongs to another account.`);
    }
  }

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
        demoStaffEmail: requestedStaffEmail,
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
    const storedEmail = normalizeEmail((org.metadata as any)?.demoStaffEmail);
    if (storedEmail && storedEmail !== requestedStaffEmail) {
      throw new Error('Refusing to provision: the demo staff email is already set to a different address.');
    }
    org.isDemoWorkspace = true;
    org.status = 'active';
    org.suprahPay = { ...(org.suprahPay || {}), enabled: false };
    org.subscription = {
      tier: 'suprah_premium_ultra',
      status: 'active',
      seatLimit: 10,
      startedAt: org.subscription?.startedAt || new Date(),
      updatedAt: new Date(),
    };
    org.metadata = { ...(org.metadata || {}), demoWorkspace: true, demoStaffEmail: requestedStaffEmail };
    await org.save();
    await Organization.updateOne({ _id: org._id }, { $unset: { planBilling: 1 } });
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
    email: requestedStaffEmail,
    password: unusablePassword(),
    name: 'Store Reviewer',
    role: 'admin',
    organizationId: orgId,
    organizationRole: 'admin',
    phone: '+18015550100',
  });

  org.ownerId = owner._id;
  org.members = [owner._id, staff._id];
  await org.save();

  const staffCrm = await ensureCrmUser({
    email: requestedStaffEmail,
    username: CRM_STAFF_USERNAME,
    password: unusablePassword(),
    fullName: 'Store Reviewer',
    role: 'admin',
    organizationId: orgId,
    department: 'SalesAndFinance',
  });
  staffCrm.monitoringModeOverride = 'always';
  staffCrm.locationRequiredOverride = 'required';
  await staffCrm.save();
  const teammatePassword = unusablePassword();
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

  await seedSampleData(org, staff, staffCrm, teammateCrm, null);
  invalidateDemoWorkspaceCache();
  invalidateActiveOrganizations();

  logger.info(
    {
      orgId: String(orgId),
      slug: DEMO_WORKSPACE_SLUG,
      staffEmail: requestedStaffEmail,
      staffCrmUsername: CRM_STAFF_USERNAME,
      createdOrg,
    },
    '[demo-reviewer] Isolated reviewer workspace is ready',
  );

  return {
    skipped: false,
    orgId: String(orgId),
    staffEmail: requestedStaffEmail,
    driverEmail: null,
    createdOrg,
  };
}

export async function provisionDemoReviewerWorkspaceOnStartup(): Promise<void> {
  if (process.env.NODE_ENV !== 'production') return;
  try {
    await provisionDemoReviewerWorkspace();
  } catch (err) {
    logger.error(
      { reason: err instanceof Error ? err.message : 'error' },
      '[demo-reviewer] Provisioning failed; real dealerships were not changed',
    );
  }
}

/** Copies a password only between the demo staff User and its linked CRM login. */
export async function syncDemoReviewerPassword(email: unknown, newPassword: string): Promise<void> {
  const normalized = normalizeEmail(email);
  if (normalized !== DEMO_REVIEWER_STAFF_EMAIL) return;
  const { isAllowedDemoPasswordReset } = await import('./demoWorkspace.service');
  if (!(await isAllowedDemoPasswordReset(normalized))) return;
  const [user, crm] = await Promise.all([
    User.findOne({ email: normalized }).select('+password organizationId'),
    CrmUser.findOne({ email: normalized }).select('+password organizationId'),
  ]);
  if (!user || !crm) return;
  if (String(user.organizationId) !== String(crm.organizationId)) return;
  user.password = newPassword;
  crm.password = newPassword;
  await user.save();
  await crm.save();
}
