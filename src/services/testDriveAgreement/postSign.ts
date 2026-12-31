import Lead from '../../models/lead.model';
import TestDriveAgreement, { ITestDriveAddendum, ITestDriveAgreement, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import { recordHumanTakeover } from '../../utils/aiAutoPause';
import { addLeadNoteAndNotify } from '../../utils/leadNote';
import logger from '../../utils/logger';
import { ensurePiiKeysReady } from '../dealDesk/pii';
import { fetchVehiclePhotoFile, photoUrlOf } from './listing';
import {
  buildAddendumSignedSmsBody,
  buildSignedCopySmsBody,
  buildVehiclePhotoSmsBody,
  sendTestDriveAgreementSms,
} from './sms';
import {
  decryptPublicToken,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
  testDriveAddendumCopyUrl,
  testDriveCopyTokenExpiry,
  testDriveCopyUrl,
} from './token';
import { vehicleLabel } from './vehicle';
import { vehiclesOf } from './vehicles';

function noticeSent(records: Array<{ key: string; sentAt?: Date }> | undefined, key: string): boolean {
  return Boolean(records?.some((item) => item.key === key && item.sentAt));
}

async function issueCopyToken(agreement: ITestDriveAgreement): Promise<string> {
  await ensurePiiKeysReady();
  if (agreement.copyTokenEncrypted && !isPublicTokenExpired(agreement.copyTokenExpiresAt)) {
    const existing = await decryptPublicToken(agreement.copyTokenEncrypted);
    if (existing) return existing;
  }
  const token = generatePublicToken();
  agreement.copyTokenHash = hashPublicToken(token);
  agreement.copyTokenEncrypted = await encryptPublicToken(token);
  agreement.copyTokenExpiresAt = testDriveCopyTokenExpiry();
  await agreement.save();
  return token;
}

async function issueAddendumCopyToken(agreement: ITestDriveAgreement, addendum: ITestDriveAddendum): Promise<string> {
  await ensurePiiKeysReady();
  const withSecret = await TestDriveAgreement.findById(agreement._id).select('+addendums.copyTokenEncrypted');
  const stored = withSecret?.addendums?.find((item) => String(item._id) === String(addendum._id));
  if (stored?.copyTokenEncrypted && !isPublicTokenExpired(stored.copyTokenExpiresAt)) {
    const existing = await decryptPublicToken(stored.copyTokenEncrypted);
    if (existing) return existing;
  }
  const token = generatePublicToken();
  await TestDriveAgreement.updateOne(
    { _id: agreement._id, 'addendums._id': addendum._id },
    {
      $set: {
        'addendums.$.copyTokenHash': hashPublicToken(token),
        'addendums.$.copyTokenEncrypted': await encryptPublicToken(token),
        'addendums.$.copyTokenExpiresAt': testDriveCopyTokenExpiry(),
      },
    },
  );
  return token;
}

function staffActor(agreement: ITestDriveAgreement) {
  return {
    userId: agreement.sentBy?.userId || agreement.salesAgent?.userId || 'staff',
    name: agreement.sentBy?.name || agreement.salesAgent?.name || 'Team member',
  };
}

async function loadLeadPhone(agreement: ITestDriveAgreement) {
  const lead: any = await Lead.findOne({ _id: agreement.leadId, organizationId: agreement.organizationId })
    .select('firstName lastName phone')
    .lean();
  return lead;
}

async function sendNotice(params: {
  agreement: ITestDriveAgreement;
  lead: any;
  key: string;
  body: string;
  files?: Array<{ buffer: Buffer; originalname: string; mimetype: string; size: number }>;
  addendumId?: string;
}): Promise<boolean> {
  const actor = staffActor(params.agreement);
  try {
    const outcome = await sendTestDriveAgreementSms({
      orgId: String(params.agreement.organizationId),
      user: actor,
      leadId: String(params.agreement.leadId),
      toPhone: params.lead.phone,
      body: params.body,
      customerName: [params.lead.firstName, params.lead.lastName].filter(Boolean).join(' '),
      clientRequestId: `tda-${String(params.agreement._id)}-${params.key}`.slice(0, 80),
      files: params.files,
    });
    const conversationId = outcome.duplicate ? outcome.response?.data?.conversationId : outcome.conversation?._id;
    if (conversationId) {
      await recordHumanTakeover({
        kind: 'sms',
        organizationId: params.agreement.organizationId,
        conversationId,
        leadId: params.agreement.leadId,
        pausedBy: { userId: String(actor.userId || 'staff'), name: actor.name },
      });
    }
    if (params.addendumId) {
      await TestDriveAgreement.updateOne(
        { _id: params.agreement._id, 'addendums._id': params.addendumId },
        {
          $set: { 'addendums.$.lastPostSignSmsError': undefined },
          $push: {
            'addendums.$.notices': { key: params.key, sentAt: new Date() },
            audit: { type: 'post_sign_sent', at: new Date(), detail: params.key },
          },
        },
      );
    } else {
      await TestDriveAgreement.updateOne(
        { _id: params.agreement._id },
        {
          $set: { lastPostSignSmsError: undefined },
          $push: {
            notices: { key: params.key, sentAt: new Date() },
            audit: { type: 'post_sign_sent', at: new Date(), detail: params.key },
          },
        },
      );
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 240) : 'The follow-up text could not be sent.';
    logger.error({ err: error, agreementId: String(params.agreement._id), key: params.key }, '[TestDriveAgreement] Post-sign text failed');
    if (params.addendumId) {
      await TestDriveAgreement.updateOne(
        { _id: params.agreement._id, 'addendums._id': params.addendumId },
        {
          $set: { 'addendums.$.lastPostSignSmsError': message },
          $push: {
            'addendums.$.notices': { key: params.key, error: message },
            audit: { type: 'post_sign_failed', at: new Date(), detail: message },
          },
        },
      ).catch(() => undefined);
    } else {
      await TestDriveAgreement.updateOne(
        { _id: params.agreement._id },
        {
          $set: { lastPostSignSmsError: message },
          $push: {
            notices: { key: params.key, error: message },
            audit: { type: 'post_sign_failed', at: new Date(), detail: message },
          },
        },
      ).catch(() => undefined);
    }
    await addLeadNoteAndNotify({
      organizationId: String(params.agreement.organizationId),
      leadId: String(params.agreement.leadId),
      text: `Test drive follow-up text failed: ${message}`,
      authorType: 'user',
      authorName: '',
      suppressNotification: true,
    }).catch(() => undefined);
    return false;
  }
}

async function photoFileFor(vehicle: TestDriveVehicleSnapshot) {
  const url = photoUrlOf(vehicle);
  if (!url) return null;
  const label = (vehicleLabel(vehicle) || 'vehicle').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'vehicle';
  return fetchVehiclePhotoFile(url, `${label}.jpg`);
}

export async function ensureSignedCopyToken(agreement: ITestDriveAgreement): Promise<string> {
  const withSecret = agreement.copyTokenEncrypted
    ? agreement
    : await TestDriveAgreement.findById(agreement._id).select('+copyTokenEncrypted');
  if (!withSecret) throw new Error('Agreement not found');
  return issueCopyToken(withSecret);
}

export async function deliverPostSignNotices(agreementId: string): Promise<void> {
  const agreement = await TestDriveAgreement.findById(agreementId).select('+copyTokenEncrypted +addendums.copyTokenEncrypted');
  if (!agreement || agreement.status !== 'signed') return;
  const lead = await loadLeadPhone(agreement);
  if (!lead?.phone) return;

  const copyToken = await issueCopyToken(agreement);
  const vehicles = vehiclesOf(agreement);
  if (!noticeSent(agreement.notices, 'signed-copy')) {
    await sendNotice({
      agreement,
      lead,
      key: 'signed-copy',
      body: buildSignedCopySmsBody({
        customerFirstName: lead.firstName || agreement.customerFirstName,
        copyUrl: testDriveCopyUrl(copyToken),
        agentName: agreement.salesAgent?.name || agreement.sentBy?.name || 'your sales agent',
        location: agreement.location,
        vehicles,
      }),
    });
  }

  for (const vehicle of vehicles) {
    const key = `vehicle-photo:${String(vehicle.vehicleId || vehicle.vin || vehicle.stock || vehicleLabel(vehicle))}`;
    const fresh = await TestDriveAgreement.findById(agreement._id);
    if (noticeSent(fresh?.notices, key)) continue;
    const file = await photoFileFor(vehicle);
    if (!file) {
      await TestDriveAgreement.updateOne(
        { _id: agreement._id },
        { $push: { notices: { key, sentAt: new Date(), error: 'no_photo' } } },
      );
      continue;
    }
    const sent = await sendNotice({
      agreement,
      lead,
      key,
      body: buildVehiclePhotoSmsBody(vehicle),
      files: [file],
    });
    if (!sent) {
      const fallback = await sendNotice({
        agreement,
        lead,
        key: `${key}:sms`,
        body: buildVehiclePhotoSmsBody(vehicle),
      });
      if (fallback) {
        await TestDriveAgreement.updateOne(
          { _id: agreement._id },
          { $push: { notices: { key, sentAt: new Date(), error: 'mms_fallback_sms' } } },
        );
      }
    }
  }
}

export async function deliverAddendumPostSignNotices(agreementId: string, addendumId: string): Promise<void> {
  const agreement = await TestDriveAgreement.findById(agreementId).select('+addendums.copyTokenEncrypted');
  if (!agreement) return;
  const addendum = agreement.addendums.find((item) => String(item._id) === addendumId);
  if (!addendum || addendum.status !== 'signed') return;
  const lead = await loadLeadPhone(agreement);
  if (!lead?.phone) return;

  const copyToken = await issueAddendumCopyToken(agreement, addendum);
  if (!noticeSent(addendum.notices, 'addendum-copy')) {
    await sendNotice({
      agreement,
      lead,
      addendumId,
      key: 'addendum-copy',
      body: buildAddendumSignedSmsBody({
        customerFirstName: lead.firstName || agreement.customerFirstName,
        copyUrl: testDriveAddendumCopyUrl(copyToken),
        vehicle: addendum.vehicle,
      }),
    });
  }

  const photoKey = `addendum-photo:${addendumId}`;
  const fresh = await TestDriveAgreement.findById(agreement._id);
  const freshAddendum = fresh?.addendums.find((item) => String(item._id) === addendumId);
  if (noticeSent(freshAddendum?.notices, photoKey)) return;
  const file = await photoFileFor(addendum.vehicle);
  if (!file) {
    await TestDriveAgreement.updateOne(
      { _id: agreement._id, 'addendums._id': addendumId },
      { $push: { 'addendums.$.notices': { key: photoKey, sentAt: new Date(), error: 'no_photo' } } },
    );
    return;
  }
  const sent = await sendNotice({
    agreement,
    lead,
    addendumId,
    key: photoKey,
    body: buildVehiclePhotoSmsBody(addendum.vehicle),
    files: [file],
  });
  if (!sent) {
    const fallback = await sendNotice({
      agreement,
      lead,
      addendumId,
      key: `${photoKey}:sms`,
      body: buildVehiclePhotoSmsBody(addendum.vehicle),
    });
    if (fallback) {
      await TestDriveAgreement.updateOne(
        { _id: agreement._id, 'addendums._id': addendumId },
        { $push: { 'addendums.$.notices': { key: photoKey, sentAt: new Date(), error: 'mms_fallback_sms' } } },
      );
    }
  }
}
