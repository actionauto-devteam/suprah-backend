import mongoose from 'mongoose';
import User, { IUser } from '../models/User.model';
import Organization from '../models/Organization.model';
import CustomerInviteToken from '../models/CustomerInviteToken.model';
import Customer from '../models/Customer.model';
import { ApiError } from '../utils/ApiError';

export const SUPPORT_FALLBACK_EMAIL = 'support@suprahai.com';

export const UNLINKED_SUPPORT_MESSAGE =
  `Your account is not linked to a dealership yet. Email ${SUPPORT_FALLBACK_EMAIL} for help.`;

export interface DealershipLink {
  linked: boolean;
  organizationId?: string;
  dealershipName?: string;
  repaired?: boolean;
  fallback?: {
    channel: 'email';
    email: string;
    message: string;
  };
}

function fallbackLink(): DealershipLink {
  return {
    linked: false,
    fallback: {
      channel: 'email',
      email: SUPPORT_FALLBACK_EMAIL,
      message: UNLINKED_SUPPORT_MESSAGE,
    },
  };
}

async function orgIfActive(organizationId: unknown): Promise<{ id: string; name: string } | null> {
  const id = String(organizationId ?? '').trim();
  if (!mongoose.isValidObjectId(id)) return null;
  const org = await Organization.findById(id).select('name status').lean();
  if (!org || org.status !== 'active') return null;
  return { id, name: org.name };
}

/**
 * Resolve the dealership for a buyer. Invited and bulk-created accounts
 * already store organizationId. Legacy accounts missing that field are
 * repaired from the invite they used, or from a unique CRM customer email
 * match. The single-org database fallback is not used: that would send a
 * buyer to the wrong dealership once more than one exists, and it hides
 * unlinked accounts.
 */
export async function resolveCustomerDealership(user: {
  _id: mongoose.Types.ObjectId | string;
  email?: string;
  organizationId?: mongoose.Types.ObjectId | string | null;
  role?: string;
}): Promise<DealershipLink> {
  const existing = await orgIfActive(user.organizationId);
  if (existing) {
    return { linked: true, organizationId: existing.id, dealershipName: existing.name, repaired: false };
  }

  const userId = user._id.toString();

  const invite = await CustomerInviteToken.findOne({
    usedBy: userId,
    accountType: 'customer',
    organizationId: { $exists: true, $ne: null },
  }).sort({ usedAt: -1 }).lean();

  if (invite?.organizationId) {
    const org = await orgIfActive(invite.organizationId);
    if (org) {
      await User.updateOne(
        { _id: userId, $or: [{ organizationId: { $exists: false } }, { organizationId: null }] },
        { $set: { organizationId: org.id } },
      );
      return { linked: true, organizationId: org.id, dealershipName: org.name, repaired: true };
    }
  }

  const email = String(user.email || '').trim().toLowerCase();
  if (email) {
    const matches = await Customer.find({ email, isActive: { $ne: false } }).select('organizationId').limit(3).lean();
    const orgIds = [...new Set(matches.map((row) => String(row.organizationId || '')).filter(Boolean))];
    if (orgIds.length === 1) {
      const org = await orgIfActive(orgIds[0]);
      if (org) {
        await User.updateOne(
          { _id: userId, $or: [{ organizationId: { $exists: false } }, { organizationId: null }] },
          { $set: { organizationId: org.id } },
        );
        return { linked: true, organizationId: org.id, dealershipName: org.name, repaired: true };
      }
    }
  }

  return fallbackLink();
}

export async function requireCustomerDealership(user: IUser | { _id: any; email?: string; organizationId?: any; role?: string }): Promise<DealershipLink & { organizationId: string }> {
  const link = await resolveCustomerDealership(user);
  if (!link.linked || !link.organizationId) {
    const error = new ApiError(403, UNLINKED_SUPPORT_MESSAGE);
    (error as any).fallback = link.fallback;
    throw error;
  }
  return link as DealershipLink & { organizationId: string };
}

export function supportRoutingPayload(link: DealershipLink) {
  if (link.linked) {
    return {
      linked: true,
      organizationId: link.organizationId,
      dealershipName: link.dealershipName,
      repaired: Boolean(link.repaired),
      fallback: null,
    };
  }
  return {
    linked: false,
    organizationId: null,
    dealershipName: null,
    repaired: false,
    fallback: link.fallback,
  };
}
