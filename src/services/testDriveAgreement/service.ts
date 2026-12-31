import mongoose from 'mongoose';
import { Request } from 'express';
import Lead from '../../models/lead.model';
import Organization from '../../models/Organization.model';
import TestDriveAgreement, {
  ITestDriveAgreement,
  TestDriveVehicleSnapshot,
} from '../../models/TestDriveAgreement.model';
import { ApiError } from '../../utils/ApiError';
import { CLOSED_LEAD_SEND_MESSAGE, isClosedForManualSend } from '../../utils/closedLeadGuard';
import { manualSmsPhoneProblem } from '../../utils/manualSmsPhone';
import { recordHumanTakeover } from '../../utils/aiAutoPause';
import { addLeadNoteAndNotify } from '../../utils/leadNote';
import { isSmsOptedOut } from '../communication.service';
import { CONTACT_RESTRICTION_MESSAGES, resolveContactRestriction } from '../contactRestriction.service';
import { decryptPii, encryptPii, ensurePiiKeysReady, piiEncryptionAvailable } from '../dealDesk/pii';
import { currentTestDriveDisclosure } from './disclosure';
import { readSignerSubmission, type SignerFields } from './fields';
import { buildSignedAgreementPdf } from './pdf';
import { buildTestDriveAgreementSmsBody, sendTestDriveAgreementSms } from './sms';
import {
  decryptPublicToken,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
  testDriveAgreementUrl,
  testDriveTokenExpiry,
} from './token';
import { resolveSendVehicle, snapshotIsUsable, snapshotsMatch, suggestedVehicleForLead, vehicleLabel } from './vehicle';

const SEND_COOLDOWN_MS = 45_000;
const SMS_OPTED_OUT_CODE = 'SMS_OPTED_OUT';
const SMS_OPTED_OUT_MESSAGE =
  'This customer replied STOP, so texting is turned off. Texting turns back on only after they reply START.';

export class PublicAgreementError extends ApiError {
  publicCode?: 'EXPIRED' | 'SIGNED' | 'INVALID';
  constructor(statusCode: number, message: string, publicCode?: 'EXPIRED' | 'SIGNED' | 'INVALID') {
    super(statusCode, message);
    this.publicCode = publicCode;
  }
}

type StaffActor = { userId?: unknown; name?: string; email?: string };

function clientIp(req: Request): string {
  return String(req.ip || req.socket.remoteAddress || '').slice(0, 80);
}

function clientUa(req: Request): string {
  return String(req.headers['user-agent'] || '').slice(0, 240);
}

function firstNameOf(lead: any): string {
  const first = String(lead?.firstName || '').trim();
  if (!first || /^unknown$/i.test(first)) return '';
  return first.split(/\s+/)[0].slice(0, 40);
}

async function loadLead(orgId: string, leadId: string) {
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(leadId)) {
    throw new ApiError(404, 'Lead not found');
  }
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId })
    .select('firstName lastName phone status vehicle vehicleId customerId source')
    .lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  return lead;
}

async function dealershipName(orgId: string): Promise<string> {
  const org: any = await Organization.findById(orgId).select('name').lean();
  return String(org?.name || '').trim() || 'Your dealership';
}

async function dealershipTimeZone(orgId: string): Promise<string> {
  try {
    const LeaderboardSettings = (await import('../../models/LeaderboardSettings.model')).default;
    const settings: any = await LeaderboardSettings.findOne({ organizationId: orgId }).select('timezone').lean();
    const zone = String(settings?.timezone || '').trim();
    if (zone) {
      Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date());
      return zone;
    }
  } catch {
    // Fall through to the dealership default.
  }
  return 'America/Denver';
}

async function sendBlockers(orgId: string, lead: any): Promise<Array<{ code: string; message: string }>> {
  const blockers: Array<{ code: string; message: string }> = [];
  const phoneProblem = manualSmsPhoneProblem(lead.phone);
  if (phoneProblem) blockers.push({ code: 'NO_PHONE', message: phoneProblem });
  if (await isClosedForManualSend(orgId, lead)) {
    blockers.push({ code: 'LEAD_CLOSED', message: CLOSED_LEAD_SEND_MESSAGE });
  }
  if (lead.phone && (await isSmsOptedOut(orgId, lead.phone))) {
    blockers.push({ code: SMS_OPTED_OUT_CODE, message: SMS_OPTED_OUT_MESSAGE });
  }
  const restriction = await resolveContactRestriction({
    organizationId: orgId,
    leadId: lead._id,
    phone: lead.phone,
    customerId: lead.customerId,
  });
  if (restriction.status === 'restricted') {
    blockers.push({
      code: 'CONTACT_RESTRICTED',
      message: restriction.onThisLead ? CONTACT_RESTRICTION_MESSAGES.restricted : CONTACT_RESTRICTION_MESSAGES.restrictedElsewhere,
    });
  } else if (restriction.status === 'unavailable') {
    blockers.push({ code: 'CONTACT_RESTRICTION_UNAVAILABLE', message: CONTACT_RESTRICTION_MESSAGES.unavailable });
  }
  return blockers;
}

function publicVehicle(vehicle: TestDriveVehicleSnapshot) {
  return {
    year: vehicle.year || '',
    make: vehicle.make || '',
    model: vehicle.model || '',
    trim: vehicle.trim || '',
    vin: vehicle.vin || '',
    stock: vehicle.stock || '',
    label: vehicleLabel(vehicle),
  };
}

function staffSummary(agreement: ITestDriveAgreement) {
  const expired = agreement.status !== 'signed' && isPublicTokenExpired(agreement.publicTokenExpiresAt);
  return {
    id: String(agreement._id),
    status: agreement.status === 'signed' ? 'signed' : expired ? 'expired' : agreement.status,
    vehicle: publicVehicle(agreement.vehicle),
    sentAt: agreement.sentAt || null,
    lastSentAt: agreement.lastSentAt || null,
    sendCount: agreement.sendCount || 0,
    expiresAt: agreement.publicTokenExpiresAt || null,
    signedAt: agreement.signedAt || null,
    lastSmsError: agreement.lastSmsError || null,
    disclosureVersion: agreement.disclosureVersion,
  };
}

async function issueToken(agreement: ITestDriveAgreement): Promise<string> {
  await ensurePiiKeysReady();
  const token = generatePublicToken();
  agreement.publicTokenHash = hashPublicToken(token);
  agreement.publicTokenEncrypted = await encryptPublicToken(token);
  agreement.publicTokenExpiresAt = testDriveTokenExpiry();
  return token;
}

async function existingToken(agreement: ITestDriveAgreement): Promise<string | null> {
  if (isPublicTokenExpired(agreement.publicTokenExpiresAt)) return null;
  if (agreement.publicTokenEncrypted) return decryptPublicToken(agreement.publicTokenEncrypted);
  const withSecret = await TestDriveAgreement.findById(agreement._id).select('+publicTokenEncrypted');
  if (!withSecret?.publicTokenEncrypted) return null;
  return decryptPublicToken(withSecret.publicTokenEncrypted);
}

async function decryptSigner(agreement: ITestDriveAgreement): Promise<SignerFields | null> {
  const withSecret = agreement.signerEncrypted
    ? agreement
    : await TestDriveAgreement.findById(agreement._id).select('+signerEncrypted +signatureDataUrl');
  if (!withSecret?.signerEncrypted) return null;
  await ensurePiiKeysReady();
  const plain = decryptPii(withSecret.signerEncrypted);
  if (!plain) return null;
  try {
    return JSON.parse(plain) as SignerFields;
  } catch {
    return null;
  }
}

export async function getLeadAgreementState(orgId: string, leadId: string) {
  const lead = await loadLead(orgId, leadId);
  const [{ preview, suggested }, agreements, blockers, dealer] = await Promise.all([
    suggestedVehicleForLead(orgId, leadId),
    TestDriveAgreement.find({ organizationId: orgId, leadId }).sort({ createdAt: -1 }).limit(10),
    sendBlockers(orgId, lead),
    dealershipName(orgId),
  ]);
  const latest = agreements[0] || null;
  const disclosure = currentTestDriveDisclosure(dealer);
  return {
    leadId,
    dealershipName: dealer,
    customerFirstName: firstNameOf(lead),
    suggestedVehicle: suggested && snapshotIsUsable(suggested) ? publicVehicle(suggested) : null,
    vehiclePreview: preview,
    canSend: blockers.length === 0,
    blockers,
    disclosure,
    latest: latest ? staffSummary(latest) : null,
    agreements: agreements.map(staffSummary),
  };
}

async function deliverAgreement(params: {
  agreement: ITestDriveAgreement;
  lead: any;
  orgId: string;
  actor: StaffActor;
  clientRequestId?: unknown;
  ipAddress?: string;
  resent: boolean;
}) {
  const token = (await existingToken(params.agreement)) || (await issueToken(params.agreement));
  const signingUrl = testDriveAgreementUrl(token);
  const body = buildTestDriveAgreementSmsBody({
    customerFirstName: firstNameOf(params.lead) || params.agreement.customerFirstName,
    dealershipName: params.agreement.dealershipName,
    signingUrl,
  });

  try {
    const outcome = await sendTestDriveAgreementSms({
      orgId: params.orgId,
      user: params.actor,
      leadId: String(params.lead._id),
      toPhone: params.lead.phone,
      body,
      customerName: [params.lead.firstName, params.lead.lastName].filter(Boolean).join(' '),
      clientRequestId: params.clientRequestId,
      ipAddress: params.ipAddress,
    });
    if (outcome.duplicate) {
      params.agreement.status = params.agreement.status === 'signed' ? 'signed' : 'sent';
      await params.agreement.save();
      return { agreement: params.agreement, signingUrl, duplicate: true as const };
    }
    const now = new Date();
    params.agreement.status = 'sent';
    params.agreement.sentAt = params.agreement.sentAt || now;
    params.agreement.lastSentAt = now;
    params.agreement.sendCount = (params.agreement.sendCount || 0) + 1;
    params.agreement.lastSmsError = undefined;
    params.agreement.sentBy = { userId: String(params.actor.userId || ''), name: params.actor.name };
    if (typeof params.clientRequestId === 'string') params.agreement.lastClientRequestId = params.clientRequestId;
    params.agreement.audit.push({
      type: params.resent ? 'resent' : 'sent',
      at: now,
      actorUserId: String(params.actor.userId || ''),
      actorName: params.actor.name,
      ipAddress: params.ipAddress,
    });
    await params.agreement.save();

    const conversationId = outcome.conversation?._id;
    if (conversationId) {
      await recordHumanTakeover({
        kind: 'sms',
        organizationId: params.orgId,
        conversationId,
        leadId: params.lead._id,
        pausedBy: { userId: String(params.actor.userId || 'staff'), name: params.actor.name },
      });
    }
    await addLeadNoteAndNotify({
      organizationId: params.orgId,
      leadId: String(params.lead._id),
      text: `Test drive agreement ${params.resent ? 'resent' : 'sent'} for ${vehicleLabel(params.agreement.vehicle) || 'the selected vehicle'}.`,
      authorType: 'user',
      createdBy: params.actor.userId ? String(params.actor.userId) : undefined,
      authorName: params.actor.name || 'Team member',
      suppressNotification: true,
    }).catch(() => undefined);

    return { agreement: params.agreement, signingUrl, duplicate: false as const, messageId: outcome.message?._id };
  } catch (error) {
    params.agreement.lastSmsError = error instanceof Error ? error.message.slice(0, 240) : 'The text could not be sent.';
    params.agreement.audit.push({
      type: 'send_failed',
      at: new Date(),
      actorUserId: String(params.actor.userId || ''),
      actorName: params.actor.name,
      detail: params.agreement.lastSmsError,
    });
    await params.agreement.save().catch(() => undefined);
    throw error;
  }
}

export async function sendLeadAgreement(params: {
  orgId: string;
  leadId: string;
  actor: StaffActor;
  body: Record<string, unknown>;
  ipAddress?: string;
  resendOnly?: boolean;
}) {
  const lead = await loadLead(params.orgId, params.leadId);
  const blockers = await sendBlockers(params.orgId, lead);
  if (blockers.length) {
    const status = blockers[0].code === 'NO_PHONE' ? 400 : blockers[0].code === 'LEAD_CLOSED' ? 409 : 403;
    throw new ApiError(status, blockers[0].message, blockers);
  }

  const clientRequestId = typeof params.body.clientRequestId === 'string' ? params.body.clientRequestId.trim().slice(0, 80) : '';
  const latest = await TestDriveAgreement.findOne({ organizationId: params.orgId, leadId: params.leadId }).sort({ createdAt: -1 });

  if (clientRequestId && latest?.lastClientRequestId === clientRequestId && latest.status !== 'pending_send') {
    const token = await existingToken(latest);
    return {
      agreement: staffSummary(latest),
      signingUrl: token ? testDriveAgreementUrl(token) : undefined,
      duplicate: true,
    };
  }

  if (params.resendOnly) {
    if (!latest || latest.status === 'signed') throw new ApiError(409, 'There is no unsigned test drive agreement to resend.');
    if (latest.lastSentAt && Date.now() - latest.lastSentAt.getTime() < SEND_COOLDOWN_MS) {
      throw new ApiError(409, 'This agreement was just sent. Wait a moment before sending it again.');
    }
    if (isPublicTokenExpired(latest.publicTokenExpiresAt) || latest.status === 'pending_send') {
      await issueToken(latest);
    }
    const delivered = await deliverAgreement({
      agreement: latest,
      lead,
      orgId: params.orgId,
      actor: params.actor,
      clientRequestId: clientRequestId || undefined,
      ipAddress: params.ipAddress,
      resent: true,
    });
    return { agreement: staffSummary(delivered.agreement), signingUrl: delivered.signingUrl, duplicate: delivered.duplicate };
  }

  const vehicle = await resolveSendVehicle({
    organizationId: params.orgId,
    leadId: params.leadId,
    vehicleId: params.body.vehicleId,
    vehicle: params.body.vehicle,
  });

  if (latest && latest.status !== 'signed') {
    if (latest.lastSentAt && Date.now() - latest.lastSentAt.getTime() < SEND_COOLDOWN_MS && snapshotsMatch(latest.vehicle, vehicle)) {
      throw new ApiError(409, 'This agreement was just sent. Wait a moment before sending it again.');
    }
    if (!snapshotsMatch(latest.vehicle, vehicle)) {
      latest.vehicle = vehicle;
      latest.audit.push({
        type: 'vehicle_updated',
        at: new Date(),
        actorUserId: String(params.actor.userId || ''),
        actorName: params.actor.name,
      });
      // A customer who already has the old page open must not sign for a different car.
      await issueToken(latest);
    } else if (isPublicTokenExpired(latest.publicTokenExpiresAt) || !latest.publicTokenHash) {
      await issueToken(latest);
    }
    const delivered = await deliverAgreement({
      agreement: latest,
      lead,
      orgId: params.orgId,
      actor: params.actor,
      clientRequestId: clientRequestId || undefined,
      ipAddress: params.ipAddress,
      resent: latest.sendCount > 0,
    });
    return { agreement: staffSummary(delivered.agreement), signingUrl: delivered.signingUrl, duplicate: delivered.duplicate };
  }

  const dealer = await dealershipName(params.orgId);
  const disclosure = currentTestDriveDisclosure(dealer);
  const agreement = new TestDriveAgreement({
    organizationId: params.orgId,
    leadId: params.leadId,
    status: 'pending_send',
    dealershipName: dealer,
    customerFirstName: firstNameOf(lead),
    vehicle,
    disclosureText: disclosure.text,
    disclosureVersion: disclosure.version,
    sendCount: 0,
    audit: [{ type: 'created', at: new Date(), actorUserId: String(params.actor.userId || ''), actorName: params.actor.name }],
  });
  await issueToken(agreement);
  await agreement.save();
  const delivered = await deliverAgreement({
    agreement,
    lead,
    orgId: params.orgId,
    actor: params.actor,
    clientRequestId: clientRequestId || undefined,
    ipAddress: params.ipAddress,
    resent: false,
  });
  return { agreement: staffSummary(delivered.agreement), signingUrl: delivered.signingUrl, duplicate: delivered.duplicate };
}

export async function getStaffAgreement(orgId: string, leadId: string, agreementId: string) {
  await loadLead(orgId, leadId);
  if (!mongoose.isValidObjectId(agreementId)) throw new ApiError(404, 'Agreement not found');
  const agreement = await TestDriveAgreement.findOne({ _id: agreementId, organizationId: orgId, leadId }).select(
    '+signerEncrypted +signatureDataUrl',
  );
  if (!agreement) throw new ApiError(404, 'Agreement not found');
  const summary = staffSummary(agreement);
  if (agreement.status !== 'signed') {
    return { ...summary, disclosureText: agreement.disclosureText, dealershipName: agreement.dealershipName };
  }
  const signer = await decryptSigner(agreement);
  return {
    ...summary,
    dealershipName: agreement.dealershipName,
    disclosureText: agreement.disclosureText,
    disclosureAcknowledged: Boolean(agreement.disclosureAcknowledged),
    entryMethod: agreement.entryMethod || null,
    signer,
    signatureDataUrl: agreement.signatureDataUrl || null,
    signatureSha256: agreement.signatureSha256 || null,
    signerIp: agreement.signerIp || null,
    signerUserAgent: agreement.signerUserAgent || null,
    audit: agreement.audit,
  };
}

export async function getStaffAgreementPdf(orgId: string, leadId: string, agreementId: string) {
  await loadLead(orgId, leadId);
  if (!mongoose.isValidObjectId(agreementId)) throw new ApiError(404, 'Agreement not found');
  const agreement = await TestDriveAgreement.findOne({ _id: agreementId, organizationId: orgId, leadId }).select(
    '+signerEncrypted +signatureDataUrl',
  );
  if (!agreement || agreement.status !== 'signed') throw new ApiError(404, 'Signed agreement not found');
  const signer = await decryptSigner(agreement);
  if (!signer || !agreement.signatureDataUrl) throw new ApiError(500, 'The signed agreement could not be opened.');
  const { decodeSignatureDataUrl } = await import('./signature');
  const pdf = await buildSignedAgreementPdf({
    agreement,
    signer,
    signaturePng: decodeSignatureDataUrl(agreement.signatureDataUrl),
    timeZone: await dealershipTimeZone(orgId),
  });
  const label = vehicleLabel(agreement.vehicle).replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'vehicle';
  return { pdf, filename: `test-drive-agreement-${label}.pdf` };
}

async function loadByPublicToken(token: string) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > 128) throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  const agreement = await TestDriveAgreement.findOne({ publicTokenHash: hashPublicToken(raw) });
  if (!agreement) throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  if (agreement.status === 'pending_send') throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  if (agreement.status !== 'signed' && isPublicTokenExpired(agreement.publicTokenExpiresAt)) {
    throw new PublicAgreementError(410, 'This signing link has expired. Ask the dealership to send a new one.', 'EXPIRED');
  }
  return agreement;
}

export async function getPublicAgreement(token: string) {
  const agreement = await loadByPublicToken(token);
  if (agreement.status === 'signed') {
    return {
      status: 'signed' as const,
      dealershipName: agreement.dealershipName,
      vehicle: publicVehicle(agreement.vehicle),
      signedAt: agreement.signedAt,
    };
  }
  return {
    status: 'sent' as const,
    dealershipName: agreement.dealershipName,
    customerFirstName: agreement.customerFirstName || '',
    vehicle: publicVehicle(agreement.vehicle),
    disclosure: {
      version: agreement.disclosureVersion,
      text: agreement.disclosureText,
    },
    expiresAt: agreement.publicTokenExpiresAt,
  };
}

export async function submitPublicAgreement(token: string, body: Record<string, unknown>, req: Request) {
  const agreement = await loadByPublicToken(token);
  if (agreement.status === 'signed') {
    throw new PublicAgreementError(409, 'This test drive agreement has already been signed.', 'SIGNED');
  }
  if (String(body.disclosureVersion || '') !== agreement.disclosureVersion) {
    throw new ApiError(409, 'This agreement was updated. Refresh the page and review the disclosure again.');
  }

  const submission = readSignerSubmission(body || {});
  await ensurePiiKeysReady();
  if (!piiEncryptionAvailable()) {
    throw new ApiError(503, 'This agreement cannot be saved right now. Please try again in a moment.');
  }
  const encrypted = encryptPii(JSON.stringify(submission.signer));
  if (!encrypted) throw new ApiError(503, 'This agreement cannot be saved right now. Please try again in a moment.');

  const now = new Date();
  const updated = await TestDriveAgreement.findOneAndUpdate(
    { _id: agreement._id, status: 'sent' },
    {
      $set: {
        status: 'signed',
        signedAt: now,
        signerIp: clientIp(req),
        signerUserAgent: clientUa(req),
        signerEncrypted: encrypted,
        signatureDataUrl: submission.signatureDataUrl,
        signatureSha256: submission.signatureSha256,
        entryMethod: submission.entryMethod,
        disclosureAcknowledged: true,
      },
      $push: {
        audit: {
          type: 'signed',
          at: now,
          ipAddress: clientIp(req),
          userAgent: clientUa(req),
        },
      },
    },
    { new: true },
  );
  if (!updated) throw new PublicAgreementError(409, 'This test drive agreement has already been signed.', 'SIGNED');

  // No staff or "Customer" actor: Handled-by counts any note that has a name or user id.
  await addLeadNoteAndNotify({
    organizationId: String(updated.organizationId),
    leadId: String(updated.leadId),
    text: `Test drive agreement signed for ${vehicleLabel(updated.vehicle) || 'the selected vehicle'}.`,
    authorType: 'user',
    authorName: '',
    suppressNotification: true,
  }).catch(() => undefined);

  return {
    status: 'signed' as const,
    dealershipName: updated.dealershipName,
    vehicle: publicVehicle(updated.vehicle),
    signedAt: updated.signedAt,
  };
}
