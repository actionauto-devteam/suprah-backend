import { NextFunction, Request, Response } from 'express';
import CrmUser from '../models/CrmUser.model';
import { DealDeskSettings } from '../models/DealDeskSupport.model';
import User from '../models/User.model';
import { VehicleTransferSettings } from '../models/VehicleTransfer.model';
import { transferRolesFor } from '../controllers/vehicleTransfer.controller';
import { Actor, Roles, rolesFor } from '../services/dealDesk/access';
import { ApiError } from './ApiError';
import { hasFinanceAccess } from './financeAccess';
import { resolveCrmStaff, staffName, staffTeamQuery } from './crmStaff';

/**
 * One Room access (2026-12-04). Since 2026-12-08 every staff member has every
 * feature unless a dealership admin removes one for them on the Members page,
 * like Finance and Dispatch Access. Alerts meant for a whole team still go only
 * to the people whose CRM, Deal Desk or Vehicle Transfers role covers that
 * feature (`roleFeatures`), so a booking doesn't alert every staff member.
 *
 * Read fresh on every request, so a change applies straight away.
 */

export const ONE_ROOM_FEATURES = ['crm', 'lot', 'dealDesk'] as const;
export type OneRoomFeature = (typeof ONE_ROOM_FEATURES)[number];
export const ONE_ROOM_FEATURE_NAMES: Record<OneRoomFeature, string> = { crm: 'Leads & Appointments', lot: 'Lot Techs', dealDesk: 'Deal Desk' };

/**
 * Open to every dealership's staff since 2026-12-08. If `open` is set back to
 * false, only these early access accounts can enter again.
 */
export const oneRoomRollout = {
  open: true,
  pilotEmails: ['jovialis@suprahai.com', 'charl@suprahai.com', 'rj@suprahai.com', 'jasmin@suprahai.com', 'jeanette@suprahai.com'],
};

export interface OneRoomPerson {
  /** Their website account, used for notifications and mentions. */
  id: string;
  name: string;
  features: OneRoomFeature[];
  /** The features they have that their role covers. Alerts meant for a whole team go only to them. */
  roleFeatures: OneRoomFeature[];
  /** Who they are in the CRM, Deal Desk and Vehicle Transfers. */
  actor: Actor;
  deskRoles: Roles;
  /** SuprahPay's Finance access (2026-12-08): only they see payments in One Room. */
  finance: boolean;
}

type StoredAccess = { organizationId?: unknown; feature?: string; allowed?: boolean }[] | null | undefined;

/** What an admin set for this person in this dealership. Anything not listed is allowed. */
export function manualOneRoomAccess(stored: StoredAccess, orgId: string): Partial<Record<OneRoomFeature, boolean>> {
  const entries = (Array.isArray(stored) ? stored : []).filter((entry) => String(entry?.organizationId) === String(orgId));
  return Object.fromEntries(entries.map((entry) => [entry.feature, entry.allowed === true]));
}

/** Everyone who can enter this dealership's One Room now (or only `userId`, if they can). */
export async function oneRoomPeople(orgId: string, userId?: string | null): Promise<OneRoomPerson[]> {
  const users: any[] = await User.find({
    ...staffTeamQuery(orgId),
    ...(userId ? { _id: userId } : {}),
    ...(oneRoomRollout.open ? {} : { email: { $in: oneRoomRollout.pilotEmails } }),
  })
    .select('name email role organizationRole oneRoomAccess financeOrganizationIds')
    .lean();
  if (!users.length) return [];

  const [crmUsers, desk, transfers]: any[] = await Promise.all([
    CrmUser.find({ organizationId: orgId, email: { $in: users.map((user) => String(user.email).toLowerCase()) } }).select('email role isActive').lean(),
    DealDeskSettings.findOne({ organizationId: orgId }).lean(),
    VehicleTransferSettings.findOne({ organizationId: orgId }).lean(),
  ]);

  return users.flatMap((user) => {
    const crmUser = crmUsers.find((entry: any) => entry.email === String(user.email).toLowerCase());
    if (crmUser?.isActive === false) return [];
    // The same CRM role this person gets when they open the CRM (crmAuth.middleware).
    const websiteRole = user.role !== 'employee' || user.organizationRole === 'admin' ? 'admin' : user.organizationRole === 'manager' ? 'manager' : 'employee';
    const actor: Actor = { id: String(crmUser?._id || user._id), name: staffName(user), email: user.email, role: crmUser?.role || websiteRole, orgId };
    const deskRoles = rolesFor(actor, desk || {});
    const transferRoles = transferRolesFor(actor, transfers || {}, deskRoles.isManager);
    const manual = manualOneRoomAccess(user.oneRoomAccess, orgId);
    const features = ONE_ROOM_FEATURES.filter((feature) => manual[feature] !== false);
    const byRole: Record<OneRoomFeature, boolean> = { crm: actor.role !== 'employee', lot: transferRoles.isTech || transferRoles.isManager, dealDesk: deskRoles.isStaff };
    const roleFeatures = features.filter((feature) => byRole[feature]);
    return features.length
      ? [{ id: String(user._id), name: actor.name, features, roleFeatures, actor, deskRoles, finance: hasFinanceAccess(user, orgId, user.organizationRole) }]
      : [];
  });
}

/** The signed-in person, when they can enter One Room. Use after crmAuth. */
export async function oneRoomPersonFor(req: Request): Promise<OneRoomPerson | null> {
  const orgId = String(req.orgId || '');
  const { userId } = await resolveCrmStaff(orgId, req.crmUser);
  return userId ? (await oneRoomPeople(orgId, userId))[0] || null : null;
}

/** Route guard: anyone in One Room, or only people with one of these features. */
export function requireOneRoom(...features: OneRoomFeature[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    oneRoomPersonFor(req)
      .then((person) => {
        if (!person) {
          throw new ApiError(403, oneRoomRollout.open ? "You don't have access to One Room. Ask one of your dealership's admins if you need it." : "One Room is being tested and isn't open to everyone yet.");
        }
        if (features.length && !features.some((feature) => person.features.includes(feature))) {
          throw new ApiError(403, "Your One Room access doesn't include this. Ask one of your dealership's admins if you need it.");
        }
        res.locals.person = person;
        next();
      })
      .catch(next);
  };
}
