import { createHash, randomBytes } from 'crypto';
import mongoose from 'mongoose';
import MemberVerificationToken from '../models/MemberVerificationToken.model';
import User from '../models/User.model';
import Organization from '../models/Organization.model';
import LoyaltyPerk from '../models/LoyaltyPerk.model';
import { getLaunchSettings } from './loyaltyLaunch.service';
import { ApiError } from '../utils/ApiError';

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const ROTATE_GRACE_MS = 15 * 60 * 1000;

export function hashMemberToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isEnumerableMemberId(value: string): boolean {
  return mongoose.isValidObjectId(value) && /^[a-fA-F0-9]{24}$/.test(value);
}

export function firstNameOf(user: { name?: string; firstName?: string }): string {
  const first = String(user.firstName || '').trim();
  if (first) return first.split(/\s+/)[0];
  const name = String(user.name || '').trim();
  return name ? name.split(/\s+/)[0] : 'Member';
}

export async function issueMemberVerificationToken(userId: string, organizationId: string): Promise<{
  token: string;
  expiresAt: Date;
}> {
  if (!mongoose.isValidObjectId(userId) || !mongoose.isValidObjectId(organizationId)) {
    throw new ApiError(400, 'A linked membership is required to issue a verification token.');
  }

  const now = new Date();
  await MemberVerificationToken.updateMany(
    { userId, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { expiresAt: new Date(now.getTime() + ROTATE_GRACE_MS) } },
  );

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS);
  await MemberVerificationToken.create({
    organizationId,
    userId,
    tokenHash: hashMemberToken(token),
    expiresAt,
    revokedAt: null,
  });
  return { token, expiresAt };
}

export async function revokeMemberVerificationTokens(userId: string): Promise<number> {
  const result = await MemberVerificationToken.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  return result.modifiedCount ?? 0;
}

export async function verifyMemberToken(rawToken: string): Promise<{
  valid: boolean;
  firstName?: string;
  dealership?: string;
  offer?: { text: string; terms: string } | null;
}> {
  const token = String(rawToken || '').trim();
  if (!token || isEnumerableMemberId(token) || token.length < 20) {
    return { valid: false };
  }

  const record = await MemberVerificationToken.findOne({ tokenHash: hashMemberToken(token) }).lean();
  if (!record || record.revokedAt || record.expiresAt.getTime() <= Date.now()) {
    return { valid: false };
  }

  const user = await User.findOne({
    _id: record.userId,
    organizationId: record.organizationId,
    role: 'customer',
    isActive: { $ne: false },
  }).select('name firstName organizationId').lean() as { name?: string; firstName?: string; organizationId?: mongoose.Types.ObjectId } | null;

  if (!user) return { valid: false };

  const org = await Organization.findById(record.organizationId).select('name status').lean();
  if (!org || org.status !== 'active') return { valid: false };

  const settings = await getLaunchSettings(record.organizationId.toString());
  const counterPerk = await LoyaltyPerk.findOne({
    organizationId: record.organizationId,
    active: true,
    counterVisible: true,
  }).sort({ updatedAt: -1 }).lean();

  const text = (settings.counterOfferText || counterPerk?.description || counterPerk?.name || '').trim();
  const terms = (settings.counterOfferTerms || counterPerk?.terms || '').trim();

  return {
    valid: true,
    firstName: firstNameOf(user),
    dealership: org.name,
    offer: text || terms ? { text, terms } : null,
  };
}
