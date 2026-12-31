import type { Request } from 'express';
import AiConsent, { type AiConsentActorKind } from '../models/AiConsent.model';
import { listAiProviders } from './aiProviders.service';
import { resolveSafetyActor, type SafetyActor } from './appSafetyActor.service';
import { isMobileAppRequest, isMobileAppContext } from '../utils/mobileClientContext';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';

export const AI_CONSENT_TEXT_VERSION = '2026-12-29';

export interface ConsentSubject {
  organizationId: string;
  actorKind: AiConsentActorKind;
  actorId: string;
  userId?: string | null;
  crmUserId?: string | null;
}

function clientMeta(req?: Request) {
  return {
    ip: req?.ip,
    userAgent: req ? String(req.headers['user-agent'] || '') : undefined,
  };
}

function identityIds(subject: ConsentSubject): string[] {
  return [...new Set([subject.actorId, subject.userId, subject.crmUserId].filter(Boolean) as string[])];
}

function identityQuery(subject: ConsentSubject) {
  const ids = identityIds(subject);
  if (subject.actorKind === 'webchat' || subject.actorKind === 'shop') {
    return {
      organizationId: subject.organizationId,
      actorKind: subject.actorKind,
      actorId: subject.actorId,
    };
  }
  return {
    organizationId: subject.organizationId,
    $or: [
      { actorId: { $in: ids } },
      { userId: { $in: ids } },
      { crmUserId: { $in: ids } },
    ],
  };
}

function canonicalKey(subject: ConsentSubject) {
  if (subject.actorKind === 'webchat' || subject.actorKind === 'shop') {
    return { actorKind: subject.actorKind, actorId: subject.actorId };
  }
  if (subject.userId) return { actorKind: 'user' as const, actorId: subject.userId };
  if (subject.crmUserId) return { actorKind: 'crm' as const, actorId: subject.crmUserId };
  return { actorKind: subject.actorKind, actorId: subject.actorId };
}

async function findConsentRow(subject: ConsentSubject) {
  const rows = await AiConsent.find(identityQuery(subject)).sort({ updatedAt: -1 }).lean();
  return rows.find((row) => row.granted && row.status === 'granted') || rows[0] || null;
}

export async function readConsent(subject: ConsentSubject) {
  const row = await findConsentRow(subject);

  const granted = row?.granted === true && row?.status === 'granted';
  return {
    granted,
    status: granted ? 'granted' : row?.status === 'revoked' ? 'revoked' : 'unknown',
    textVersion: row?.textVersion || AI_CONSENT_TEXT_VERSION,
    grantedAt: row?.grantedAt || null,
    revokedAt: row?.revokedAt || null,
    providers: listAiProviders(),
    enforcement: {
      mobileUserInitiatedAiRequiresConsent: true,
      desktopAndAutomatedFlowsUngated: true,
    },
  };
}

export async function grantConsent(subject: ConsentSubject, req?: Request, textVersion?: string) {
  const now = new Date();
  const meta = clientMeta(req);
  const key = canonicalKey(subject);
  await AiConsent.findOneAndUpdate(
    {
      organizationId: subject.organizationId,
      actorKind: key.actorKind,
      actorId: key.actorId,
    },
    {
      $set: {
        userId: subject.userId || null,
        crmUserId: subject.crmUserId || null,
        status: 'granted',
        granted: true,
        textVersion: textVersion || AI_CONSENT_TEXT_VERSION,
        source: 'app_safety',
        ip: meta.ip,
        userAgent: meta.userAgent,
        grantedAt: now,
        revokedAt: null,
      },
    },
    { upsert: true, new: true },
  );
  if (subject.actorKind !== 'webchat' && subject.actorKind !== 'shop') {
    await AiConsent.updateMany(
      { ...identityQuery(subject), actorId: { $ne: key.actorId } },
      { $set: { status: 'granted', granted: true, userId: subject.userId || null, crmUserId: subject.crmUserId || null, grantedAt: now, revokedAt: null } },
    );
  }
  return readConsent(subject);
}

export async function revokeConsent(subject: ConsentSubject, req?: Request) {
  const now = new Date();
  const meta = clientMeta(req);
  const key = canonicalKey(subject);
  await AiConsent.findOneAndUpdate(
    {
      organizationId: subject.organizationId,
      actorKind: key.actorKind,
      actorId: key.actorId,
    },
    {
      $set: {
        userId: subject.userId || null,
        crmUserId: subject.crmUserId || null,
        status: 'revoked',
        granted: false,
        source: 'app_safety',
        ip: meta.ip,
        userAgent: meta.userAgent,
        revokedAt: now,
      },
    },
    { upsert: true, new: true },
  );
  if (subject.actorKind !== 'webchat' && subject.actorKind !== 'shop') {
    await AiConsent.updateMany(
      identityQuery(subject),
      { $set: { status: 'revoked', granted: false, userId: subject.userId || null, crmUserId: subject.crmUserId || null, revokedAt: now } },
    );
  }
  return readConsent(subject);
}

export function subjectFromActor(actor: SafetyActor): ConsentSubject {
  return {
    organizationId: actor.organizationId,
    actorKind: actor.actorKind,
    actorId: actor.actorId,
    userId: actor.userId || null,
    crmUserId: actor.crmUserId || null,
  };
}

export async function actorHasGrantedConsent(actor: SafetyActor): Promise<boolean> {
  const ids = [actor.actorId, actor.userId, actor.crmUserId].filter(Boolean) as string[];
  const row = await AiConsent.findOne({
    organizationId: actor.organizationId,
    granted: true,
    status: 'granted',
    $or: [
      { actorId: { $in: ids } },
      { userId: { $in: ids } },
      { crmUserId: { $in: ids } },
    ],
  }).lean();
  return Boolean(row);
}

export async function subjectHasGrantedConsent(subject: ConsentSubject): Promise<boolean> {
  const row = await AiConsent.findOne({
    organizationId: subject.organizationId,
    actorKind: subject.actorKind,
    actorId: subject.actorId,
    granted: true,
    status: 'granted',
  }).lean();
  return Boolean(row);
}

export async function assertMobileAiConsentForRequest(req: Request): Promise<void> {
  if (!isMobileAppRequest(req) && !isMobileAppContext()) return;
  const actor = await resolveSafetyActor(req);
  if (await actorHasGrantedConsent(actor)) return;
  throw safetyError(
    403,
    'Allow sharing with AI providers before using this assistant on the mobile app.',
    APP_SAFETY_ERROR.AI_CONSENT_REQUIRED,
  );
}

export async function mobileRequestNeedsAiConsent(req: Request, subject: ConsentSubject): Promise<boolean> {
  if (!isMobileAppRequest(req) && !isMobileAppContext()) return false;
  return !(await subjectHasGrantedConsent(subject));
}

export async function shouldSkipThirdPartyAiForMobileSender(input: {
  organizationId: string;
  senderIds: string[];
}): Promise<boolean> {
  if (!isMobileAppContext()) return false;
  const ids = input.senderIds.filter(Boolean);
  if (!ids.length) return true;
  const row = await AiConsent.findOne({
    organizationId: input.organizationId,
    granted: true,
    status: 'granted',
    $or: [{ actorId: { $in: ids } }, { userId: { $in: ids } }, { crmUserId: { $in: ids } }],
  }).lean();
  return !row;
}
