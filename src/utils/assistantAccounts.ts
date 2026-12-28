import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { orgIdVariants } from './crmStaff';

export interface AssistantSenders {
  ids: string[];
  emails: string[];
}

const emailKey = (value: unknown): string => String(value || '').trim().toLowerCase();

export async function assistantSenders(orgId: unknown): Promise<AssistantSenders> {
  const id = String(orgId || '');
  if (!mongoose.isValidObjectId(id)) return { ids: [], emails: [] };
  const crmUsers = await CrmUser.find({ organizationId: { $in: orgIdVariants(id) }, isAssistant: true })
    .select('_id email')
    .lean();
  const emails = Array.from(new Set((crmUsers as any[]).map((row) => emailKey(row.email)).filter(Boolean)));
  const users = emails.length
    ? await User.find({ email: { $in: emails }, organizationId: { $in: orgIdVariants(id) } }).select('_id').lean()
    : [];
  const ids = [...(crmUsers as any[]), ...(users as any[])].map((row) => String(row._id));
  return { ids: Array.from(new Set(ids)), emails };
}

export async function isAssistantEmail(orgId: unknown, email: unknown): Promise<boolean> {
  const id = String(orgId || '');
  const key = emailKey(email);
  if (!key || !mongoose.isValidObjectId(id)) return false;
  const found = await CrmUser.exists({ organizationId: { $in: orgIdVariants(id) }, email: key, isAssistant: true });
  return Boolean(found);
}
