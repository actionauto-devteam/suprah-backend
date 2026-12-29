import mongoose from 'mongoose';
import Customer from '../../models/Customer.model';
import User from '../../models/User.model';
import CustomerAppLink, { type ICustomerAppLink } from '../../models/CustomerAppLink.model';
import { evaluateCustomerIdentity, findIdentityCustomers } from '../customerIdentity.service';
import { isTrackingEnabled } from './settings';

export interface AppLinkResult {
  linked: boolean;
  customerId?: string;
  method?: ICustomerAppLink['method'];
  confidence?: ICustomerAppLink['confidence'];
  reason: string;
}

/**
 * Join an app User to a CRM Customer for analytics only.
 * Callers must not use this link for authorization.
 */
export async function linkAppUserToCustomer(organizationId: string, userId: string): Promise<AppLinkResult> {
  if (!(await isTrackingEnabled(organizationId))) return { linked: false, reason: 'tracking_off' };
  if (!mongoose.isValidObjectId(userId)) return { linked: false, reason: 'invalid_user' };

  const user = await User.findOne({ _id: userId, organizationId, role: 'customer' })
    .select('email personalInfo.phone')
    .lean<{ email?: string; personalInfo?: { phone?: string } } | null>();
  if (!user) return { linked: false, reason: 'user_not_found' };

  const input = { email: user.email, phone: user.personalInfo?.phone };
  const candidates = await findIdentityCustomers(organizationId, input);
  const match = evaluateCustomerIdentity(input, candidates);
  if (match.status !== 'linked' || !match.customerId) {
    return { linked: false, reason: match.reason || match.status };
  }

  const emailMatch = Boolean(user.email);
  const phoneMatch = Boolean(user.personalInfo?.phone);
  const method: ICustomerAppLink['method'] = emailMatch && phoneMatch ? 'email_and_phone' : emailMatch ? 'email' : 'phone';
  const confidence: ICustomerAppLink['confidence'] = method === 'email_and_phone' || method === 'email' ? 'high' : 'medium';

  await CustomerAppLink.findOneAndUpdate(
    { organizationId, userId: new mongoose.Types.ObjectId(userId) },
    {
      $set: {
        customerId: new mongoose.Types.ObjectId(match.customerId),
        method,
        confidence,
        analyticsOnly: true,
        linkedAt: new Date(),
        deidentifiedAt: null,
      },
      $setOnInsert: { organizationId },
    },
    { upsert: true },
  );

  return { linked: true, customerId: match.customerId, method, confidence, reason: match.reason };
}

export async function customerIdForAppUser(organizationId: string, userId: string): Promise<string | null> {
  const link = await CustomerAppLink.findOne({ organizationId, userId }).select('customerId').lean();
  if (link?.customerId) return String(link.customerId);
  const linked = await linkAppUserToCustomer(organizationId, userId);
  return linked.customerId || null;
}

export async function customerIdForEmail(organizationId: string, email: string): Promise<string | null> {
  const customer = await Customer.findOne({ organizationId, email: String(email || '').trim().toLowerCase() }).select('_id').lean();
  return customer ? String(customer._id) : null;
}
