import mongoose from 'mongoose';
import { Request } from 'express';
import Lead from '../../models/lead.model';
import Organization from '../../models/Organization.model';
import TestDriveAgreement, {
  ITestDriveAddendum,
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
import { parseAamvaBarcode } from './aamva';
import { currentTestDriveDisclosure } from './disclosure';
import { readSignerSubmission, type SignerFields } from './fields';
import { decodeLicenseDataUrl, deleteLicenseImage, prepareLicenseImage, staffLicenseImageUrl, storeLicenseImage, streamLicenseImage } from './licenseImages';
import { enrichVehicleMedia } from './listing';
import { locationPublic, locationsMatch, resolveDefaultStore, snapshotForLocationId } from './location';
import { buildSignedAddendumPdf, buildSignedAgreementPdf } from './pdf';
import { deliverAddendumPostSignNotices, deliverPostSignNotices } from './postSign';
import { decodeSignatureDataUrl } from './signature';
import {
  buildAddendumSigningSmsBody,
  buildTestDriveAgreementSmsBody,
  sendTestDriveAgreementSms,
} from './sms';
import {
  decryptPublicToken,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
  testDriveAddendumUrl,
  testDriveAgreementUrl,
  testDriveCopyUrl,
  testDriveTokenExpiry,
} from './token';
import { resolveSendVehicle, resolveSendVehicles, snapshotIsUsable, suggestedVehicleForLead, vehicleLabel } from './vehicle';
import {
  findVehicleIndex,
  hasVehicle,
  MAX_TEST_DRIVE_VEHICLES,
  primaryVehicle,
  vehicleListsMatch,
  vehiclesLabel,
  vehiclesOf,
} from './vehicles';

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
    .select('firstName lastName phone status vehicle vehicleId customerId source assignedTo location')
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
    listingUrl: vehicle.listingUrl || '',
  };
}

function staffSummary(agreement: ITestDriveAgreement) {
  const expired = agreement.status !== 'signed' && isPublicTokenExpired(agreement.publicTokenExpiresAt);
  const vehicles = vehiclesOf(agreement);
  return {
    id: String(agreement._id),
    status: agreement.status === 'signed' ? 'signed' : expired ? 'expired' : agreement.status,
    vehicle: publicVehicle(primaryVehicle(agreement)),
    vehicles: vehicles.map(publicVehicle),
    location: locationPublic(agreement.location),
    salesAgent: agreement.salesAgent || null,
    sentAt: agreement.sentAt || null,
    lastSentAt: agreement.lastSentAt || null,
    sendCount: agreement.sendCount || 0,
    expiresAt: agreement.publicTokenExpiresAt || null,
    signedAt: agreement.signedAt || null,
    lastSmsError: agreement.lastSmsError || null,
    lastPostSignSmsError: agreement.lastPostSignSmsError || null,
    disclosureVersion: agreement.disclosureVersion,
    addendums: (agreement.addendums || []).map((item) => ({
      id: String(item._id),
      status: item.status === 'signed' ? 'signed' : isPublicTokenExpired(item.publicTokenExpiresAt) ? 'expired' : item.status,
      vehicle: publicVehicle(item.vehicle),
      sentAt: item.sentAt || null,
      signedAt: item.signedAt || null,
      lastSmsError: item.lastSmsError || null,
      lastPostSignSmsError: item.lastPostSignSmsError || null,
    })),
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

async function issueAddendumToken(addendum: ITestDriveAddendum): Promise<string> {
  await ensurePiiKeysReady();
  const token = generatePublicToken();
  addendum.publicTokenHash = hashPublicToken(token);
  addendum.publicTokenEncrypted = await encryptPublicToken(token);
  addendum.publicTokenExpiresAt = testDriveTokenExpiry();
  return token;
}

async function existingAddendumToken(agreementId: unknown, addendum: ITestDriveAddendum): Promise<string | null> {
  if (isPublicTokenExpired(addendum.publicTokenExpiresAt)) return null;
  if (addendum.publicTokenEncrypted) return decryptPublicToken(addendum.publicTokenEncrypted);
  const withSecret = await TestDriveAgreement.findById(agreementId).select('+addendums.publicTokenEncrypted');
  const stored = withSecret?.addendums?.find((item) => String(item._id) === String(addendum._id));
  if (!stored?.publicTokenEncrypted) return null;
  return decryptPublicToken(stored.publicTokenEncrypted);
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

async function enrichVehicles(orgId: string, vehicles: TestDriveVehicleSnapshot[]): Promise<TestDriveVehicleSnapshot[]> {
  return Promise.all(vehicles.map((vehicle) => enrichVehicleMedia(orgId, vehicle)));
}

function applyVehicles(agreement: ITestDriveAgreement, vehicles: TestDriveVehicleSnapshot[]) {
  agreement.vehicles = vehicles;
  agreement.vehicle = vehicles[0];
}

async function latestUnsigned(orgId: string, leadId: string) {
  const latest = await TestDriveAgreement.findOne({ organizationId: orgId, leadId }).sort({ createdAt: -1 });
  if (!latest || latest.status === 'signed') throw new ApiError(409, 'There is no unsigned test drive agreement to update.');
  return latest;
}

async function invalidateIfSent(agreement: ITestDriveAgreement, actor: StaffActor, type: 'vehicles_updated' | 'location_updated', detail?: string) {
  agreement.audit.push({
    type,
    at: new Date(),
    actorUserId: String(actor.userId || ''),
    actorName: actor.name,
    detail,
  });
  if (agreement.status === 'sent' || agreement.publicTokenHash) {
    await issueToken(agreement);
    agreement.status = agreement.sendCount > 0 ? 'sent' : agreement.status;
  }
}

export async function getLeadAgreementState(orgId: string, leadId: string, actor?: StaffActor) {
  const lead = await loadLead(orgId, leadId);
  const [{ preview, suggested }, agreements, blockers, dealer] = await Promise.all([
    suggestedVehicleForLead(orgId, leadId),
    TestDriveAgreement.find({ organizationId: orgId, leadId }).sort({ createdAt: -1 }).limit(10),
    sendBlockers(orgId, lead),
    dealershipName(orgId),
  ]);
  const latest = agreements[0] || null;
  if (latest?.status === 'signed') {
    await deliverPostSignNotices(String(latest._id)).catch(() => undefined);
  }
  const disclosure = currentTestDriveDisclosure(dealer);
  const suggestedList = suggested && snapshotIsUsable(suggested) ? await enrichVehicles(orgId, [suggested]) : [];
  const store = await resolveDefaultStore({
    organizationId: orgId,
    leadId,
    actor,
    vehicles: latest ? vehiclesOf(latest) : suggestedList,
  });
  return {
    leadId,
    dealershipName: dealer,
    customerFirstName: firstNameOf(lead),
    suggestedVehicle: suggestedList[0] ? publicVehicle(suggestedList[0]) : null,
    vehiclePreview: preview,
    canSend: blockers.length === 0,
    blockers,
    disclosure,
    locations: store.locations.map((item) => locationPublic(item)),
    defaultLocation: store.defaultLocation ? { ...locationPublic(store.defaultLocation), source: store.defaultLocation.source } : null,
    salesAgent: store.salesAgent,
    latest: latest ? staffSummary(latest) : null,
    agreements: agreements.map(staffSummary),
  };
}

export async function getLeadAgreementLocations(orgId: string, leadId: string, actor?: StaffActor) {
  await loadLead(orgId, leadId);
  const store = await resolveDefaultStore({ organizationId: orgId, leadId, actor });
  return {
    locations: store.locations.map((item) => locationPublic(item)),
    defaultLocation: store.defaultLocation ? { ...locationPublic(store.defaultLocation), source: store.defaultLocation.source } : null,
    salesAgent: store.salesAgent,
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
      text: `Test drive agreement ${params.resent ? 'resent' : 'sent'} for ${vehiclesLabel(vehiclesOf(params.agreement))}.`,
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

async function resolveAgreementLocation(params: {
  orgId: string;
  leadId: string;
  actor: StaffActor;
  locationId?: unknown;
  vehicles: TestDriveVehicleSnapshot[];
  existing?: ITestDriveAgreement | null;
}) {
  if (params.locationId) return snapshotForLocationId(params.orgId, params.locationId);
  if (params.existing?.location?.name) return params.existing.location;
  const store = await resolveDefaultStore({
    organizationId: params.orgId,
    leadId: params.leadId,
    actor: params.actor,
    vehicles: params.vehicles,
  });
  if (!store.defaultLocation) return null;
  const { id: _id, source: _source, ...snapshot } = store.defaultLocation;
  return snapshot;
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

  const vehicles = await enrichVehicles(params.orgId, await resolveSendVehicles({
    organizationId: params.orgId,
    leadId: params.leadId,
    vehicleId: params.body.vehicleId,
    vehicle: params.body.vehicle,
    vehicleIds: params.body.vehicleIds,
    vehicles: params.body.vehicles,
  }));
  if (vehicles.length > MAX_TEST_DRIVE_VEHICLES) {
    throw new ApiError(400, `A test drive agreement can include up to ${MAX_TEST_DRIVE_VEHICLES} vehicles.`);
  }
  const location = await resolveAgreementLocation({
    orgId: params.orgId,
    leadId: params.leadId,
    actor: params.actor,
    locationId: params.body.locationId,
    vehicles,
    existing: latest && latest.status !== 'signed' ? latest : null,
  });
  const store = await resolveDefaultStore({
    organizationId: params.orgId,
    leadId: params.leadId,
    actor: params.actor,
    vehicles,
  });

  if (latest && latest.status !== 'signed') {
    const currentVehicles = vehiclesOf(latest);
    const vehiclesChanged = !vehicleListsMatch(currentVehicles, vehicles);
    const locationChanged = Boolean(location) && !locationsMatch(latest.location, location);
    if (latest.lastSentAt && Date.now() - latest.lastSentAt.getTime() < SEND_COOLDOWN_MS && !vehiclesChanged && !locationChanged) {
      throw new ApiError(409, 'This agreement was just sent. Wait a moment before sending it again.');
    }
    if (vehiclesChanged) {
      applyVehicles(latest, vehicles);
      latest.audit.push({
        type: 'vehicle_updated',
        at: new Date(),
        actorUserId: String(params.actor.userId || ''),
        actorName: params.actor.name,
      });
      await issueToken(latest);
    } else if (locationChanged) {
      latest.location = location;
      latest.audit.push({
        type: 'location_updated',
        at: new Date(),
        actorUserId: String(params.actor.userId || ''),
        actorName: params.actor.name,
      });
      await issueToken(latest);
    } else if (isPublicTokenExpired(latest.publicTokenExpiresAt) || !latest.publicTokenHash) {
      await issueToken(latest);
    }
    if (location) latest.location = location;
    latest.salesAgent = { userId: store.salesAgent.userId, name: store.salesAgent.name };
    if (!latest.vehicles?.length) applyVehicles(latest, vehicles);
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
    customerId: lead.customerId || null,
    status: 'pending_send',
    dealershipName: dealer,
    customerFirstName: firstNameOf(lead),
    vehicle: vehicles[0],
    vehicles,
    location,
    salesAgent: { userId: store.salesAgent.userId, name: store.salesAgent.name },
    disclosureText: disclosure.text,
    disclosureVersion: disclosure.version,
    sendCount: 0,
    notices: [],
    addendums: [],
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

export async function updateUnsignedLocation(orgId: string, leadId: string, actor: StaffActor, locationId: unknown) {
  await loadLead(orgId, leadId);
  const agreement = await latestUnsigned(orgId, leadId);
  const location = await snapshotForLocationId(orgId, locationId);
  if (locationsMatch(agreement.location, location)) {
    return { agreement: staffSummary(agreement), linkInvalidated: false };
  }
  agreement.location = location;
  const wasSent = agreement.status === 'sent' || Boolean(agreement.sendCount);
  await invalidateIfSent(agreement, actor, 'location_updated', location.name);
  await agreement.save();
  return { agreement: staffSummary(agreement), linkInvalidated: wasSent };
}

export async function addUnsignedVehicle(orgId: string, leadId: string, actor: StaffActor, body: Record<string, unknown>) {
  await loadLead(orgId, leadId);
  const agreement = await latestUnsigned(orgId, leadId);
  const vehicles = vehiclesOf(agreement);
  if (vehicles.length >= MAX_TEST_DRIVE_VEHICLES) {
    throw new ApiError(400, `A test drive agreement can include up to ${MAX_TEST_DRIVE_VEHICLES} vehicles.`);
  }
  const next = (await enrichVehicles(orgId, [await resolveSendVehicle({
    organizationId: orgId,
    leadId,
    vehicleId: body.vehicleId,
    vehicle: body.vehicle,
  })]))[0];
  if (hasVehicle(vehicles, next)) throw new ApiError(409, 'That vehicle is already on this agreement.');
  const updated = [...vehicles, next];
  applyVehicles(agreement, updated);
  const wasSent = agreement.status === 'sent' || Boolean(agreement.sendCount);
  await invalidateIfSent(agreement, actor, 'vehicles_updated', vehicleLabel(next));
  await agreement.save();
  return { agreement: staffSummary(agreement), linkInvalidated: wasSent };
}

export async function removeUnsignedVehicle(orgId: string, leadId: string, actor: StaffActor, body: Record<string, unknown>) {
  await loadLead(orgId, leadId);
  const agreement = await latestUnsigned(orgId, leadId);
  const vehicles = vehiclesOf(agreement);
  const index = findVehicleIndex(vehicles, body);
  if (index < 0) throw new ApiError(404, 'That vehicle is not on this agreement.');
  if (vehicles.length <= 1) throw new ApiError(400, 'Keep at least one vehicle on the agreement.');
  const removed = vehicles[index];
  const updated = vehicles.filter((_, itemIndex) => itemIndex !== index);
  applyVehicles(agreement, updated);
  const wasSent = agreement.status === 'sent' || Boolean(agreement.sendCount);
  await invalidateIfSent(agreement, actor, 'vehicles_updated', vehicleLabel(removed));
  await agreement.save();
  return { agreement: staffSummary(agreement), linkInvalidated: wasSent };
}

async function deliverAddendum(params: {
  agreement: ITestDriveAgreement;
  addendum: ITestDriveAddendum;
  lead: any;
  orgId: string;
  actor: StaffActor;
  clientRequestId?: string;
  ipAddress?: string;
}) {
  const token = (await existingAddendumToken(params.agreement._id, params.addendum)) || (await issueAddendumToken(params.addendum));
  const signingUrl = testDriveAddendumUrl(token);
  const body = buildAddendumSigningSmsBody({
    customerFirstName: firstNameOf(params.lead) || params.agreement.customerFirstName,
    dealershipName: params.agreement.dealershipName,
    vehicle: params.addendum.vehicle,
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
    const now = new Date();
    params.addendum.status = 'sent';
    params.addendum.sentAt = params.addendum.sentAt || now;
    params.addendum.lastSentAt = now;
    params.addendum.sendCount = (params.addendum.sendCount || 0) + 1;
    params.addendum.lastSmsError = undefined;
    if (params.clientRequestId) params.addendum.lastClientRequestId = params.clientRequestId;
    params.agreement.audit.push({
      type: 'addendum_sent',
      at: now,
      actorUserId: String(params.actor.userId || ''),
      actorName: params.actor.name,
      ipAddress: params.ipAddress,
      detail: vehicleLabel(params.addendum.vehicle),
    });
    await params.agreement.save();
    const conversationId = outcome.duplicate ? undefined : outcome.conversation?._id;
    if (conversationId) {
      await recordHumanTakeover({
        kind: 'sms',
        organizationId: params.orgId,
        conversationId,
        leadId: params.lead._id,
        pausedBy: { userId: String(params.actor.userId || 'staff'), name: params.actor.name },
      });
    }
    return { signingUrl, duplicate: Boolean(outcome.duplicate) };
  } catch (error) {
    params.addendum.lastSmsError = error instanceof Error ? error.message.slice(0, 240) : 'The text could not be sent.';
    params.agreement.audit.push({
      type: 'addendum_send_failed',
      at: new Date(),
      actorUserId: String(params.actor.userId || ''),
      actorName: params.actor.name,
      detail: params.addendum.lastSmsError,
    });
    await params.agreement.save().catch(() => undefined);
    throw error;
  }
}

export async function sendSignedAddendum(params: {
  orgId: string;
  leadId: string;
  actor: StaffActor;
  body: Record<string, unknown>;
  ipAddress?: string;
}) {
  const lead = await loadLead(params.orgId, params.leadId);
  const blockers = await sendBlockers(params.orgId, lead);
  if (blockers.length) {
    const status = blockers[0].code === 'NO_PHONE' ? 400 : blockers[0].code === 'LEAD_CLOSED' ? 409 : 403;
    throw new ApiError(status, blockers[0].message, blockers);
  }
  const latest = await TestDriveAgreement.findOne({ organizationId: params.orgId, leadId: params.leadId }).sort({ createdAt: -1 }).select('+addendums.publicTokenEncrypted');
  if (!latest || latest.status !== 'signed') throw new ApiError(409, 'Add a vehicle addendum only after the original agreement is signed.');
  const clientRequestId = typeof params.body.clientRequestId === 'string' ? params.body.clientRequestId.trim().slice(0, 80) : '';
  if (clientRequestId) {
    const existing = latest.addendums.find((item) => item.lastClientRequestId === clientRequestId);
    if (existing) {
      const token = await existingAddendumToken(latest._id, existing);
      return { agreement: staffSummary(latest), addendumId: String(existing._id), signingUrl: token ? testDriveAddendumUrl(token) : undefined, duplicate: true };
    }
  }
  const vehicle = (await enrichVehicles(params.orgId, [await resolveSendVehicle({
    organizationId: params.orgId,
    leadId: params.leadId,
    vehicleId: params.body.vehicleId,
    vehicle: params.body.vehicle,
  })]))[0];
  if (hasVehicle(vehiclesOf(latest), vehicle) || latest.addendums.some((item) => hasVehicle([item.vehicle], vehicle) && item.status !== 'signed')) {
    throw new ApiError(409, 'That vehicle is already on this agreement or a pending addendum.');
  }
  latest.addendums.push({
    status: 'pending_send',
    vehicle,
    sendCount: 0,
    notices: [],
  } as any);
  latest.audit.push({
    type: 'addendum_created',
    at: new Date(),
    actorUserId: String(params.actor.userId || ''),
    actorName: params.actor.name,
    detail: vehicleLabel(vehicle),
  });
  await latest.save();
  const addendum = latest.addendums[latest.addendums.length - 1];
  const delivered = await deliverAddendum({
    agreement: latest,
    addendum,
    lead,
    orgId: params.orgId,
    actor: params.actor,
    clientRequestId: clientRequestId || undefined,
    ipAddress: params.ipAddress,
  });
  return {
    agreement: staffSummary(latest),
    addendumId: String(addendum._id),
    signingUrl: delivered.signingUrl,
    duplicate: delivered.duplicate,
  };
}

export async function getStaffAgreement(orgId: string, leadId: string, agreementId: string, actor: StaffActor = {}) {
  await loadLead(orgId, leadId);
  if (!mongoose.isValidObjectId(agreementId)) throw new ApiError(404, 'Agreement not found');
  const agreement = await TestDriveAgreement.findOne({ _id: agreementId, organizationId: orgId, leadId }).select(
    '+signerEncrypted +signatureDataUrl +copyTokenEncrypted +licenseImages.frontKey +licenseImages.backKey',
  );
  if (!agreement) throw new ApiError(404, 'Agreement not found');
  if (agreement.status === 'signed') {
    await deliverPostSignNotices(String(agreement._id)).catch(() => undefined);
  }
  const summary = staffSummary(agreement);
  if (agreement.status !== 'signed') {
    return { ...summary, disclosureText: agreement.disclosureText, dealershipName: agreement.dealershipName };
  }
  const signer = await decryptSigner(agreement);
  const licenseFrontUrl = await staffLicenseImageUrl(agreement.licenseImages?.frontKey, leadId, 'front');
  const licenseBackUrl = await staffLicenseImageUrl(agreement.licenseImages?.backKey, leadId, 'back');
  if (licenseFrontUrl || licenseBackUrl) {
    await logLicenseImageView(agreement, actor, 'signed_detail');
  }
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
    licenseFrontUrl,
    licenseBackUrl,
    audit: agreement.audit,
  };
}

export async function getStaffAgreementPdf(orgId: string, leadId: string, agreementId: string) {
  await loadLead(orgId, leadId);
  if (!mongoose.isValidObjectId(agreementId)) throw new ApiError(404, 'Agreement not found');
  const agreement = await TestDriveAgreement.findOne({ _id: agreementId, organizationId: orgId, leadId }).select(
    '+signerEncrypted +signatureDataUrl +addendums.signatureDataUrl',
  );
  if (!agreement || agreement.status !== 'signed') throw new ApiError(404, 'Signed agreement not found');
  const signer = await decryptSigner(agreement);
  if (!signer || !agreement.signatureDataUrl) throw new ApiError(500, 'The signed agreement could not be opened.');
  const pdf = await buildSignedAgreementPdf({
    agreement,
    signer,
    signaturePng: decodeSignatureDataUrl(agreement.signatureDataUrl),
    timeZone: await dealershipTimeZone(orgId),
  });
  const label = vehicleLabel(primaryVehicle(agreement)).replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'vehicle';
  return { pdf, filename: `test-drive-agreement-${label}.pdf` };
}

export async function getStaffAddendumPdf(orgId: string, leadId: string, agreementId: string, addendumId: string) {
  await loadLead(orgId, leadId);
  if (!mongoose.isValidObjectId(agreementId) || !mongoose.isValidObjectId(addendumId)) throw new ApiError(404, 'Addendum not found');
  const agreement = await TestDriveAgreement.findOne({ _id: agreementId, organizationId: orgId, leadId }).select(
    '+signerEncrypted +addendums.signatureDataUrl',
  );
  if (!agreement || agreement.status !== 'signed') throw new ApiError(404, 'Signed agreement not found');
  const addendum = agreement.addendums.find((item) => String(item._id) === addendumId);
  if (!addendum || addendum.status !== 'signed' || !addendum.signatureDataUrl) throw new ApiError(404, 'Signed addendum not found');
  const signer = await decryptSigner(agreement);
  if (!signer) throw new ApiError(500, 'The signed addendum could not be opened.');
  const pdf = await buildSignedAddendumPdf({
    agreement,
    addendum,
    signer,
    signaturePng: decodeSignatureDataUrl(addendum.signatureDataUrl),
    timeZone: await dealershipTimeZone(orgId),
  });
  const label = vehicleLabel(addendum.vehicle).replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'vehicle';
  return { pdf, filename: `test-drive-addendum-${label}.pdf` };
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
  const vehicles = vehiclesOf(agreement).map(publicVehicle);
  if (agreement.status === 'signed') {
    await deliverPostSignNotices(String(agreement._id)).catch(() => undefined);
    return {
      status: 'signed' as const,
      dealershipName: agreement.dealershipName,
      vehicle: vehicles[0] || publicVehicle(agreement.vehicle),
      vehicles,
      location: locationPublic(agreement.location),
      signedAt: agreement.signedAt,
    };
  }
  return {
    status: 'sent' as const,
    dealershipName: agreement.dealershipName,
    customerFirstName: agreement.customerFirstName || '',
    vehicle: vehicles[0] || publicVehicle(agreement.vehicle),
    vehicles,
    location: locationPublic(agreement.location),
    disclosure: {
      version: agreement.disclosureVersion,
      text: agreement.disclosureText,
    },
    expiresAt: agreement.publicTokenExpiresAt,
    licensePhotosUploaded: Boolean(agreement.licenseImages?.uploadedAt),
  };
}

export async function uploadPublicLicensePhotos(token: string, files: { front?: { buffer: Buffer; mimetype?: string; size?: number }; back?: { buffer: Buffer; mimetype?: string; size?: number } }, body: Record<string, unknown> = {}) {
  const agreement = await loadByPublicToken(token);
  if (agreement.status === 'signed') {
    throw new PublicAgreementError(409, 'This test drive agreement has already been signed.', 'SIGNED');
  }
  if (!files.front || !files.back) throw new ApiError(400, 'Take a photo of the front and the back of the license.');
  const front = await prepareLicenseImage(files.front);
  const back = await prepareLicenseImage(files.back);
  const withKeys = await TestDriveAgreement.findById(agreement._id).select('+licenseImages.frontKey +licenseImages.backKey');
  const previousFront = withKeys?.licenseImages?.frontKey;
  const previousBack = withKeys?.licenseImages?.backKey;
  const frontKey = await storeLicenseImage({
    organizationId: String(agreement.organizationId),
    agreementId: String(agreement._id),
    side: 'front',
    image: front,
  });
  const backKey = await storeLicenseImage({
    organizationId: String(agreement.organizationId),
    agreementId: String(agreement._id),
    side: 'back',
    image: back,
  });
  const extracted = parseAamvaBarcode(body.aamvaText || body.barcodeText);
  await TestDriveAgreement.updateOne(
    { _id: agreement._id },
    {
      $set: {
        licenseImages: {
          frontKey,
          backKey,
          frontContentType: 'image/jpeg',
          backContentType: 'image/jpeg',
          uploadedAt: new Date(),
          extractionSource: extracted ? 'aamva' : 'none',
        },
      },
      $push: {
        audit: { type: 'license_photos_uploaded', at: new Date(), detail: extracted ? 'aamva' : 'photos_only' },
      },
    },
  );
  await deleteLicenseImage(previousFront);
  await deleteLicenseImage(previousBack);
  return {
    stored: true,
    extracted,
    extractionSource: extracted ? 'aamva' : 'none',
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

  const frontData = decodeLicenseDataUrl(body.licenseFrontDataUrl);
  const backData = decodeLicenseDataUrl(body.licenseBackDataUrl);
  if (frontData && backData) {
    await uploadPublicLicensePhotos(token, { front: frontData, back: backData }, body);
  }
  const withImages = await TestDriveAgreement.findById(agreement._id).select('+licenseImages.frontKey +licenseImages.backKey');
  if (!withImages?.licenseImages?.frontKey || !withImages?.licenseImages?.backKey) {
    throw new ApiError(400, 'Take a photo of the front and the back of the license before signing.');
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
        entryMethod: submission.entryMethod === 'manual' ? 'photo' : submission.entryMethod,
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

  await addLeadNoteAndNotify({
    organizationId: String(updated.organizationId),
    leadId: String(updated.leadId),
    text: `Test drive agreement signed for ${vehiclesLabel(vehiclesOf(updated))}.`,
    authorType: 'user',
    authorName: '',
    suppressNotification: true,
  }).catch(() => undefined);

  await deliverPostSignNotices(String(updated._id)).catch(() => undefined);

  const vehicles = vehiclesOf(updated).map(publicVehicle);
  return {
    status: 'signed' as const,
    dealershipName: updated.dealershipName,
    vehicle: vehicles[0] || publicVehicle(updated.vehicle),
    vehicles,
    signedAt: updated.signedAt,
  };
}

async function loadAddendumByToken(token: string) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > 128) throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  const agreement = await TestDriveAgreement.findOne({ 'addendums.publicTokenHash': hashPublicToken(raw) }).select(
    '+signerEncrypted +addendums.publicTokenEncrypted +addendums.signatureDataUrl',
  );
  if (!agreement) throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  const addendum = agreement.addendums.find((item) => item.publicTokenHash === hashPublicToken(raw));
  if (!addendum) throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  if (addendum.status === 'pending_send') throw new PublicAgreementError(404, 'This signing link is invalid.', 'INVALID');
  if (addendum.status !== 'signed' && isPublicTokenExpired(addendum.publicTokenExpiresAt)) {
    throw new PublicAgreementError(410, 'This signing link has expired. Ask the dealership to send a new one.', 'EXPIRED');
  }
  return { agreement, addendum };
}

export async function getPublicAddendum(token: string) {
  const { agreement, addendum } = await loadAddendumByToken(token);
  const signer = agreement.status === 'signed' ? await decryptSigner(agreement) : null;
  if (addendum.status === 'signed') {
    await deliverAddendumPostSignNotices(String(agreement._id), String(addendum._id)).catch(() => undefined);
    return {
      status: 'signed' as const,
      dealershipName: agreement.dealershipName,
      vehicle: publicVehicle(addendum.vehicle),
      signedAt: addendum.signedAt,
    };
  }
  return {
    status: 'sent' as const,
    dealershipName: agreement.dealershipName,
    customerFirstName: agreement.customerFirstName || '',
    vehicle: publicVehicle(addendum.vehicle),
    vehicles: vehiclesOf(agreement).map(publicVehicle),
    insuranceCarrier: signer?.insuranceCarrier || '',
    originalSignedAt: agreement.signedAt,
    expiresAt: addendum.publicTokenExpiresAt,
  };
}

export async function submitPublicAddendum(token: string, body: Record<string, unknown>, req: Request) {
  const { agreement, addendum } = await loadAddendumByToken(token);
  if (addendum.status === 'signed') {
    throw new PublicAgreementError(409, 'This addendum has already been signed.', 'SIGNED');
  }
  if (body.sameTermsAcknowledged !== true || body.sameInfoAcknowledged !== true || body.insuranceAcknowledged !== true) {
    throw new ApiError(400, 'Confirm that the same terms, information, and insurance carrier apply to this vehicle.');
  }
  const signatureDataUrl = String(body.signatureDataUrl || '');
  const signaturePng = decodeSignatureDataUrl(signatureDataUrl);
  const { signatureSha256 } = await import('./signature');
  const now = new Date();
  const nextVehicles = [...vehiclesOf(agreement), addendum.vehicle];
  const updated = await TestDriveAgreement.findOneAndUpdate(
    { _id: agreement._id, 'addendums._id': addendum._id, 'addendums.status': 'sent' },
    {
      $set: {
        vehicles: nextVehicles,
        vehicle: nextVehicles[0],
        'addendums.$.status': 'signed',
        'addendums.$.signedAt': now,
        'addendums.$.signerIp': clientIp(req),
        'addendums.$.signerUserAgent': clientUa(req),
        'addendums.$.signatureDataUrl': signatureDataUrl,
        'addendums.$.signatureSha256': signatureSha256(signaturePng),
        'addendums.$.sameTermsAcknowledged': true,
        'addendums.$.sameInfoAcknowledged': true,
        'addendums.$.insuranceAcknowledged': true,
      },
      $push: {
        audit: {
          type: 'addendum_signed',
          at: now,
          ipAddress: clientIp(req),
          userAgent: clientUa(req),
          detail: vehicleLabel(addendum.vehicle),
        },
      },
    },
    { new: true },
  );
  if (!updated) throw new PublicAgreementError(409, 'This addendum has already been signed.', 'SIGNED');

  await addLeadNoteAndNotify({
    organizationId: String(updated.organizationId),
    leadId: String(updated.leadId),
    text: `Test drive addendum signed for ${vehicleLabel(addendum.vehicle) || 'the added vehicle'}.`,
    authorType: 'user',
    authorName: '',
    suppressNotification: true,
  }).catch(() => undefined);

  await deliverAddendumPostSignNotices(String(updated._id), String(addendum._id)).catch(() => undefined);

  return {
    status: 'signed' as const,
    dealershipName: updated.dealershipName,
    vehicle: publicVehicle(addendum.vehicle),
    signedAt: now,
  };
}

export async function getPublicCopyPdf(token: string) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > 128) throw new PublicAgreementError(404, 'This copy link is invalid.', 'INVALID');
  const agreement = await TestDriveAgreement.findOne({ copyTokenHash: hashPublicToken(raw) }).select(
    '+signerEncrypted +signatureDataUrl +addendums.signatureDataUrl',
  );
  if (!agreement || agreement.status !== 'signed') throw new PublicAgreementError(404, 'This copy link is invalid.', 'INVALID');
  if (isPublicTokenExpired(agreement.copyTokenExpiresAt)) {
    throw new PublicAgreementError(410, 'This copy link has expired. Ask the dealership for a new one.', 'EXPIRED');
  }
  const signer = await decryptSigner(agreement);
  if (!signer || !agreement.signatureDataUrl) throw new ApiError(500, 'The signed agreement could not be opened.');
  const pdf = await buildSignedAgreementPdf({
    agreement,
    signer,
    signaturePng: decodeSignatureDataUrl(agreement.signatureDataUrl),
    timeZone: await dealershipTimeZone(String(agreement.organizationId)),
  });
  return { pdf, filename: 'test-drive-agreement.pdf' };
}

export async function getPublicAddendumCopyPdf(token: string) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > 128) throw new PublicAgreementError(404, 'This copy link is invalid.', 'INVALID');
  const agreement = await TestDriveAgreement.findOne({ 'addendums.copyTokenHash': hashPublicToken(raw) }).select(
    '+signerEncrypted +addendums.signatureDataUrl +addendums.copyTokenEncrypted',
  );
  if (!agreement) throw new PublicAgreementError(404, 'This copy link is invalid.', 'INVALID');
  const addendum = agreement.addendums.find((item) => item.copyTokenHash === hashPublicToken(raw));
  if (!addendum || addendum.status !== 'signed' || !addendum.signatureDataUrl) {
    throw new PublicAgreementError(404, 'This copy link is invalid.', 'INVALID');
  }
  if (isPublicTokenExpired(addendum.copyTokenExpiresAt)) {
    throw new PublicAgreementError(410, 'This copy link has expired. Ask the dealership for a new one.', 'EXPIRED');
  }
  const signer = await decryptSigner(agreement);
  if (!signer) throw new ApiError(500, 'The signed addendum could not be opened.');
  const pdf = await buildSignedAddendumPdf({
    agreement,
    addendum,
    signer,
    signaturePng: decodeSignatureDataUrl(addendum.signatureDataUrl),
    timeZone: await dealershipTimeZone(String(agreement.organizationId)),
  });
  return { pdf, filename: 'test-drive-addendum.pdf' };
}

function licenseImageSummary(agreement: ITestDriveAgreement, leadId: string) {
  const uploaded = Boolean(agreement.licenseImages?.uploadedAt);
  return {
    agreementId: String(agreement._id),
    leadId,
    customerId: agreement.customerId ? String(agreement.customerId) : null,
    signedAt: agreement.signedAt || null,
    uploadedAt: agreement.licenseImages?.uploadedAt || null,
    hasFront: uploaded,
    hasBack: uploaded,
    frontPath: uploaded ? `/api/leads/${leadId}/license-images/front` : null,
    backPath: uploaded ? `/api/leads/${leadId}/license-images/back` : null,
    licenseFrontUrl: null as string | null,
    licenseBackUrl: null as string | null,
  };
}

async function withStaffLicenseUrls(summary: ReturnType<typeof licenseImageSummary>, agreement: ITestDriveAgreement, leadId: string) {
  return {
    ...summary,
    licenseFrontUrl: await staffLicenseImageUrl(agreement.licenseImages?.frontKey, leadId, 'front'),
    licenseBackUrl: await staffLicenseImageUrl(agreement.licenseImages?.backKey, leadId, 'back'),
  };
}

async function latestSignedAgreementWithImages(orgId: string, leadId: string) {
  return TestDriveAgreement.findOne({ organizationId: orgId, leadId, status: 'signed' })
    .sort({ signedAt: -1, createdAt: -1 })
    .select('+licenseImages.frontKey +licenseImages.backKey');
}

async function logLicenseImageView(agreement: ITestDriveAgreement, actor: StaffActor, detail: string) {
  await TestDriveAgreement.updateOne(
    { _id: agreement._id },
    {
      $push: {
        audit: {
          type: 'license_images_viewed',
          at: new Date(),
          actorUserId: String(actor.userId || ''),
          actorName: actor.name,
          detail,
        },
      },
    },
  );
}

export async function getLeadLicenseImages(orgId: string, leadId: string, actor: StaffActor) {
  const lead = await loadLead(orgId, leadId);
  const agreement = await latestSignedAgreementWithImages(orgId, leadId);
  if (!agreement) throw new ApiError(404, 'No signed test drive license photos were found for this lead.');
  await logLicenseImageView(agreement, actor, 'lead');
  return {
    ...(await withStaffLicenseUrls(licenseImageSummary(agreement, String(lead._id)), agreement, String(lead._id))),
    customerId: lead.customerId ? String(lead.customerId) : (agreement.customerId ? String(agreement.customerId) : null),
  };
}

export async function getDealLicenseImages(orgId: string, dealId: string, actor: StaffActor) {
  if (!mongoose.isValidObjectId(dealId)) throw new ApiError(404, 'Deal not found');
  const DealDeskDeal = (await import('../../models/DealDeskDeal.model')).default;
  const deal: any = await DealDeskDeal.findOne({ _id: dealId, organizationId: orgId }).select('customer.leadId').lean();
  if (!deal) throw new ApiError(404, 'Deal not found');
  const leadId = deal.customer?.leadId ? String(deal.customer.leadId) : '';
  if (!leadId) throw new ApiError(404, 'This deal is not linked to a lead.');
  const data = await getLeadLicenseImages(orgId, leadId, actor);
  return { ...data, dealId };
}

export async function streamLeadLicenseImage(orgId: string, leadId: string, side: string, actor: StaffActor) {
  if (side !== 'front' && side !== 'back') throw new ApiError(404, 'License photo not found');
  await loadLead(orgId, leadId);
  const agreement = await latestSignedAgreementWithImages(orgId, leadId);
  const key = side === 'front' ? agreement?.licenseImages?.frontKey : agreement?.licenseImages?.backKey;
  if (!agreement || !key) throw new ApiError(404, 'License photo not found');
  await logLicenseImageView(agreement, actor, side);
  const file = await streamLicenseImage(key);
  if (!file) throw new ApiError(404, 'License photo not found');
  return file;
}

export { testDriveCopyUrl };
