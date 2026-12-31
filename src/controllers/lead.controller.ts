import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { createHash } from 'crypto';
import appointmentService from '../services/appointment.service';
import googleCalendarService from '../services/googleCalendar.service';
import Lead from '../models/lead.model';
import {
  notifyLeadStatusChange,
  recordLeadStatusActivity,
  recordSoldPurchase,
  statusHistoryEntry,
  writeLeadStatusChange,
} from '../services/leadStatusUpdate.service';
import Appointment from '../models/Appointment.model';
import User, { IUser } from '../models/User.model';
import { google } from 'googleapis';
import { asyncHandler } from '../utils/asyncHandler';
import logger from '../utils/logger';
import activityService from '../services/activity.service';
import { ApiResponse } from '../utils/ApiResponse';
import { safeCreateNotification, safeBroadcastNotification } from '../utils/safeNotification';
import { notificationTemplates } from '../utils/notificationTemplates';
import { notifyLeadPeople } from '../services/leadNoticeRouting.service';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import {
  parseADF,
  parseEmailBody,
  isADFContent,
  extractADFFromBody,
  detectChannel,
} from '../utils/adfParser';
import { getSocketIO, emitToUser } from '../utils/socketEmitter';
import OrgLeadConfig from '../models/OrgLeadConfig.model';
import LeadInquiry from '../models/LeadInquiry.model';
import { contactIdentity, normalizeIdentityEmail } from '../utils/contactIdentity';
import { decrypt, encrypt } from '../utils/crypto';
import { cacheService } from '../services/cache.service';
import { ApiError } from '../utils/ApiError';
import CrmUser from '../models/CrmUser.model';
import { inventoryVehicleForLead, leadVehicleFieldsFrom, leadVehicleLabel } from '../services/leadVehiclePick.service';
import Customer from '../models/Customer.model';
import { buildLeadSearchCondition } from '../utils/leadSearch';
import { customerAreaFilterCondition, leadCustomerArea, postalAddressLine } from '../utils/customerArea';
import { LIFECYCLE_TERMINAL_STATUSES, NOT_A_LEAD_STATUS, UNANSWERED_LEAD_STATUSES, countedLeadFilter, isContactRestrictedStatus, leadInboxStatusCondition, leadStatusBucketCondition } from '../constants/leadStatus';
import {
  assertContactAllowed,
  isContactRestrictedError,
  isOrganizationAdmin,
  protectPreviousContact,
  recordContactRestrictionAudit,
  releaseProtectedContacts,
  CONTACT_RESTRICTION_ADMIN_ONLY_CODE,
  CONTACT_RESTRICTION_MESSAGES,
  CONTACT_RESTRICTION_REASON_REQUIRED_CODE,
  LEAD_STATUS_CHANGED_CODE,
} from '../services/contactRestriction.service';
import { normalizeIdentityPhone } from '../utils/contactIdentity';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import { clearLeadAwaitingReply, recordLeadAnswered, touchLeadActivity, touchLeadEngagement } from '../utils/leadActivity';
import { resolveCrmStaff } from '../utils/crmStaff';
import { manualLeadCreateAssignment } from '../services/manualLeadCreate.service';
import { withRetry } from '../utils/withRetry';
import { isMissingGmailThread, readLeadEmailThreads } from '../utils/gmailThread';
import { readPreviousMailboxThread } from '../services/previousMailbox.service';
import {
  LEAD_SOURCE,
  buildLeadSourceFilterCondition,
  normalizeLeadSourceForDisplay,
  isGenuineDemoLead,
} from '../constants/leadSource';
import { UNMAPPED_LEAD_LOCATION_LABEL } from '../services/leadLocation.service';
import { activeLeadStores, labelsForStore, resolveLeadStore, storeForLabel, storeForStock } from '../utils/leadStore';
import { stockLetterCountsFrom, stockLetterCountsStages, stockLetterFilterCondition } from '../utils/leadStockLetter';
import { claimUnassignedLeadSafely } from '../services/leadAutoAssign.service';
import { clearSplitAfterOwnerChange, isSoldStatus, setLeadSplit } from '../services/leadSplit.service';
import { leadOnlineRepPayload, setLeadOnlineRep } from '../services/leadOnlineRep.service';
import { leadOnlineRepFilterCondition, leadPersonMatchCondition, leadSalesRepFilterCondition } from '../utils/leadAssignees';
import { onlineTeamUserIds } from '../utils/leadRepSlot';
import { resolveLeadPersonMatch, resolveLeadViewerIdentity, type LeadViewer } from '../utils/leadRepAccess';
import { ensureSoldCreditSaved, entersSoldGroup, saveSoldCredit } from '../services/leadSoldCredit.service';
import { attemptedToContactEnabled, replyStatusChange } from '../services/contactAttempt.service';
import { canMergeLeads } from '../services/leadIntakeReview.service';
import { findOpenContactMatches } from '../services/leadDuplicateCombine.service';
import { getCompanyDayRange } from '../utils/companyTimezone';
import {
  campaignDateCondition,
  campaignKindsFor,
  campaignSummary,
  firstContactForStaffLead,
  leadTypeCondition,
  leadTypeCountsFromGroup,
  leadTypeCountsGroup,
  parseLeadTypeFilter,
} from '../utils/leadType';
import { triggerAiReplyForNewInquiry } from '../services/communication.service';
import { triggerAiEmailReplyForNewInquiry } from '../services/aiEmailReply.service';
import { getLeadIntakeMode } from '../services/leadIntakeControl.service';
import { submitLeadInquiry } from '../services/leadIntake.service';
import { adfInquiryRequest, intakeHandled, startNewLeadAutomations } from '../services/leadIntakeIntegration';
import { prepareDealersCloudCreditApp } from '../services/dealersCloud/creditAppDetection';
import { finishDealersCloudCreditApp } from '../services/dealersCloud/creditAppDeal';
import { applyImportedSmsConsent, lookupSmsConsentBadge } from '../services/smsConsent';
import { processGmailMessageThroughIntake } from '../services/gmailLeadIntake';
import { CLOSED_LEAD_SEND_MESSAGE, isClosedForManualSend } from '../utils/closedLeadGuard';
import { clearLeadConversationEmailCache, withoutOtherLeadsEmails } from '../services/leadConversation.service';
import { extractGmailText } from '../utils/gmailMessageParser';
import { isLocalUiAcceptanceMode } from '../utils/aiOutboundSafety';
import { LeadReplyRecipientError, resolveLeadReplyRecipient } from '../utils/leadReplyRecipient';
import { cleanEmailSubject, encodeEmailHeader, formatEmailFrom, resolveLeadEmailSubject } from '../utils/leadEmailSubject';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { getLeadHandlers, leadIdsHandledBy, recordLeadHandling } from '../services/leadHandling.service';
import {
  COMPOSER_MESSAGES,
  SEND_UNCERTAIN_CODE,
  beginComposerSend,
  composerRequestHash,
  finishComposerSend,
  normalizeClientRequestId,
  type ComposerSendStart,
} from '../services/leadComposer.service';
const LEAD_LIST_LOOKUP_CACHE_MS = 60_000;
const LEAD_LIST_LOOKUP_CACHE_MAX = 1000;
const leadListLookupCache = new Map<string, { until: number; value: unknown }>();

async function rememberedLeadLookup<T>(key: string, load: () => Promise<T>, keep: (value: T) => boolean): Promise<T> {
  const hit = leadListLookupCache.get(key);
  if (hit && hit.until > Date.now()) return hit.value as T;
  const value = await load();
  leadListLookupCache.delete(key);
  if (keep(value)) {
    if (leadListLookupCache.size >= LEAD_LIST_LOOKUP_CACHE_MAX) {
      const oldest = leadListLookupCache.keys().next().value;
      if (oldest !== undefined) leadListLookupCache.delete(oldest);
    }
    leadListLookupCache.set(key, { until: Date.now() + LEAD_LIST_LOOKUP_CACHE_MS, value });
  }
  return value;
}

function cachedLeadStores(orgId: string) {
  return rememberedLeadLookup(`stores:${orgId}`, () => activeLeadStores(orgId), (stores) => stores.length > 0);
}

function cachedSavedLeadLocations(orgId: string) {
  return rememberedLeadLookup(`locations:${orgId}`, async () => Lead.distinct('location', { organizationId: orgId }), () => true);
}

async function viewerUserId(req: Request): Promise<string> {
  const actor = (req as any).crmUser || (req as any).user;
  if (!actor?._id || !req.orgId) return '';
  const staff = await resolveCrmStaff(String(req.orgId), actor).catch(() => null);
  return staff?.userId || '';
}

const LEADS_SOURCE_EMAIL = 'leads@dealerscloud.com';
const DUPLICATE_NOTE_WINDOW_MS = 5 * 60 * 1000;
const LINKED_CHAT_REOPEN_MESSAGE = "This chat was added to the customer's lead, so it can't be reopened. Open that lead to keep working with the customer.";

async function syncNotLeadSender(orgId: unknown, lead: any, markedNotALead: boolean): Promise<void> {
  if (lead?.source !== LEAD_SOURCE.EMAIL_INQUIRY) return;
  const sender = normalizeIdentityEmail(lead.email);
  if (!sender) return;
  const config: any = await OrgLeadConfig.findOne({ organizationId: orgId })
    .select('leadSourceEmail gmailAddress previousMailbox.gmailAddress')
    .lean();
  if (!config) return;
  const protectedAddresses = [config.leadSourceEmail, config.gmailAddress, config.previousMailbox?.gmailAddress]
    .map((address) => normalizeIdentityEmail(address))
    .filter(Boolean);
  if (protectedAddresses.includes(sender)) return;
  await OrgLeadConfig.updateOne(
    { organizationId: orgId },
    markedNotALead ? { $addToSet: { notLeadSenders: sender } } : { $pull: { notLeadSenders: sender } },
  );
  if (markedNotALead || !lead.identityEmailExcluded) return;
  const inquiry: any = lead.sourceInquiryId
    ? await LeadInquiry.findOne({ _id: lead.sourceInquiryId, organizationId: orgId }).select('sourceIds.gmailThreadId').lean()
    : null;
  const threadId = inquiry?.sourceIds?.gmailThreadId;
  await Lead.findOneAndUpdate(
    { _id: lead._id, organizationId: orgId },
    { $unset: { identityEmailExcluded: 1 }, ...(threadId && !lead.threadId ? { $set: { threadId } } : {}) },
  );
}

async function isLinkedChatLead(orgId: unknown, leadId: unknown): Promise<boolean> {
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select('combinedInto.via').lean();
  return lead?.combinedInto?.via === 'link';
}
const DEFAULT_UNANSWERED_THRESHOLD_MINUTES = Number(process.env.CRM_UNANSWERED_INQUIRY_THRESHOLD_MINUTES || 60);

function createAdfIngestionFingerprint(xmlData: string) {
  const canonicalPayload = xmlData
    .replace(/\r\n/g, '\n')
    .replace(/>\s+</g, '><')
    .trim();

  return `adf:${createHash('sha256').update(canonicalPayload).digest('hex')}`;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appendLeadCondition(query: any, condition: Record<string, unknown>) {
  if (!condition || Object.keys(condition).length === 0) return;
  if (!query.$and) query.$and = [];
  query.$and.push(condition);
}

const ASSIGNED_REP_FILTER = 'assigned';
const UNASSIGNED_REP_FILTER = 'unassigned';
const isRepFilterId = (value: string): boolean => /^[a-f0-9]{24}$/i.test(value);

function leadNeedsReplySince(lead: any): Date | null {
  const since = lead?.followUp?.awaitingReplySince;
  if (!since || LIFECYCLE_TERMINAL_STATUSES.includes(String(lead?.status || ''))) return null;
  return since;
}

function parseDateOnlyBoundary(value: unknown, boundary: 'start' | 'end'): Date | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  const range = getCompanyDayRange(trimmed);
  return boundary === 'start' ? range.start : new Date(range.end.getTime() - 1);
}

const NOT_APPOINTMENT_ENTRIES = ['event', 'task', 'reminder'];

type ListAppointment = { leadId?: unknown; startTime?: Date | null; createdAt?: Date | null; status?: string | null };

function dateRangeCondition(from: Date | null, to: Date | null): Record<string, Date> | null {
  if (!from && !to) return null;
  return { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
}

async function leadIdsWithAppointmentIn(orgId: string, field: 'startTime' | 'createdAt', range: Record<string, Date>) {
  return Appointment.distinct('leadId', {
    organizationId: orgId,
    [field]: range,
    status: { $ne: 'cancelled' },
    entryType: { $nin: NOT_APPOINTMENT_ENTRIES },
    leadId: { $ne: null },
  });
}

function isBetterListAppointment(candidate: ListAppointment, current: ListAppointment, now: number) {
  const at = new Date(candidate.startTime || 0).getTime();
  const currentAt = new Date(current.startTime || 0).getTime();
  const upcoming = at >= now;
  if (upcoming !== currentAt >= now) return upcoming;
  return upcoming ? at < currentAt : at > currentAt;
}

async function listAppointmentFields(orgId: string, leads: any[], now = Date.now()) {
  const ids = leads.map((lead) => lead?._id).filter(Boolean);
  const rows = ids.length
    ? await Appointment.find({ organizationId: orgId, leadId: { $in: ids }, entryType: { $nin: NOT_APPOINTMENT_ENTRIES } })
      .select('leadId startTime createdAt status')
      .lean<ListAppointment[]>()
    : [];
  const linked = new Set<string>();
  const picked = new Map<string, ListAppointment>();
  for (const row of rows) {
    const key = String(row.leadId);
    linked.add(key);
    if (row.status === 'cancelled' || !row.startTime) continue;
    const current = picked.get(key);
    if (!current || isBetterListAppointment(row, current, now)) picked.set(key, row);
  }
  return (lead: any) => {
    const key = String(lead?._id);
    const chosen = picked.get(key);
    if (chosen) {
      return { appointmentAt: chosen.startTime, appointmentBookedAt: chosen.createdAt || null, appointmentStatus: chosen.status || null };
    }
    const saved = !linked.has(key) && lead?.appointment?.date ? new Date(lead.appointment.date) : null;
    return {
      appointmentAt: saved && !Number.isNaN(saved.getTime()) ? saved : null,
      appointmentBookedAt: null,
      appointmentStatus: null,
    };
  };
}

function parseReminderThreshold(value: unknown) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_UNANSWERED_THRESHOLD_MINUTES;
  return Math.min(Math.max(Math.round(parsed), 5), 1440);
}

function leadCustomerName(lead: any) {
  return `${lead.firstName || 'Unknown'} ${lead.lastName || ''}`.trim();
}

function leadLastCustomerActivityAt(lead: any) {
  return lead.followUp?.lastCustomerActivityAt || lead.createdAt || lead.updatedAt;
}

function serializeUnansweredLead(lead: any, now = Date.now()) {
  const lastActivity = leadLastCustomerActivityAt(lead);
  const lastActivityTime = lastActivity ? new Date(lastActivity).getTime() : now;

  return {
    _id: lead._id.toString(),
    customerName: leadCustomerName(lead),
    email: lead.email,
    phone: lead.phone,
    subject: lead.subject,
    source: lead.source,
    channel: lead.channel,
    status: lead.status,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
    lastCustomerActivityAt: lastActivity,
    lastReminderSentAt: lead.followUp?.lastReminderSentAt || null,
    reminderCount: lead.followUp?.reminderCount || 0,
    minutesUnanswered: Math.max(0, Math.floor((now - lastActivityTime) / 60000)),
  };
}

async function getCrmReminderTargets(orgId: string, lead: any) {
  const crmUsers = await CrmUser.find({ organizationId: orgId, isActive: true })
    .select('_id')
    .lean();
  const targetIds = crmUsers.map((crmUser: any) => crmUser._id.toString());
  if (lead.createdBy) targetIds.push(lead.createdBy.toString());
  return Array.from(new Set(targetIds));
}

function buildUnansweredReminderQuery(orgId: string, cutoff: Date) {
  return {
    organizationId: orgId,
    status: { $in: UNANSWERED_LEAD_STATUSES },
    $or: [
      { 'followUp.lastCustomerActivityAt': { $lte: cutoff } },
      {
        'followUp.lastCustomerActivityAt': { $exists: false },
        createdAt: { $lte: cutoff },
      },
    ],
  };
}

// ─── Cached system user lookup ────────────────────────────────────────────────
// Cached in-process to avoid a DB round-trip on every single lead ingested.
// Cleared on process restart only.
let _cachedSystemUserId: string | null = null;

async function getSystemUserId(orgId?: string): Promise<string | null> {
  if (_cachedSystemUserId) return _cachedSystemUserId;

  // Priority: super_admin → admin → any user in the system
  const user =
    await User.findOne({ role: 'super_admin' }).select('_id').lean() ||
    await User.findOne({ role: 'admin' }).select('_id').lean() ||
    await User.findOne({}).select('_id').lean();

  if (user) {
    _cachedSystemUserId = (user as any)._id.toString();
    return _cachedSystemUserId;
  }

  logger.error({ orgId }, '[AUTO-SYNC] No system user found — cannot sync leads to customers');
  return null;
}

export async function getCentralOAuth2Client(orgId: string) {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  );

  const cacheKey = `config:org:${orgId}`;
  let orgConfig = await cacheService.get(cacheKey);

  if (!orgConfig) {
    orgConfig = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).lean();
    if (orgConfig) {
      await cacheService.set(cacheKey, orgConfig, 3600);
    }
  }

  if (orgConfig && orgConfig.gmailConnected && orgConfig.refreshToken) {
    const isCached = !!(await cacheService.get(cacheKey));
    console.log(`[CENTRAL-AUTH] Using tokens from OrgLeadConfig for org: ${orgId}${isCached ? ' (Cached)' : ''}`);

    oauth2Client.setCredentials({
      access_token: orgConfig.accessToken ? decrypt(orgConfig.accessToken) : undefined,
      refresh_token: decrypt(orgConfig.refreshToken),
      expiry_date: orgConfig.expiryDate,
    });
  } else {
    console.error(`[CENTRAL-AUTH] ERROR: No Gmail credentials found for organization: ${orgId}`);
    throw new Error('Please connect your email leads into the CRM settings.');
  }

  oauth2Client.on('tokens', async (tokens) => {
    try {
      console.log(`[CENTRAL-AUTH] Tokens refreshed for org ${orgId}, updating OrgLeadConfig...`);
      const update: any = { expiryDate: tokens.expiry_date };
      if (tokens.access_token) update.accessToken = encrypt(tokens.access_token);
      if (tokens.refresh_token) update.refreshToken = encrypt(tokens.refresh_token);
      await OrgLeadConfig.updateOne({ organizationId: orgId, refreshToken: orgConfig.refreshToken }, { $set: update });
      await cacheService.del(`config:org:${orgId}`);
    } catch (err) {
      console.error('[CENTRAL-AUTH] Failed to persist refreshed tokens:', err);
    }
  });

  return oauth2Client;
}

async function gmailThreadExists(gmail: ReturnType<typeof google.gmail>, threadId: string): Promise<boolean> {
  try {
    await withRetry(() => gmail.users.threads.get({ userId: 'me', id: threadId, format: 'minimal' }));
    return true;
  } catch (error) {
    return !isMissingGmailThread(error);
  }
}

/**
 * Sends a plain-text reply to a lead via the org's centralized Gmail account,
 * threading it onto the original inquiry when possible. Shared by single-reply
 * and bulk-reply flows so the MIME/threading logic only lives in one place.
 */
export async function sendLeadReplyEmail(
  lead: any,
  message: string,
  userId: any,
  orgId: string,
  attachments: Express.Multer.File[] = [],
  forcedSenderEmail?: string,
  options: { beforeDispatch?: () => Promise<void>; requireVerifiedRecipient?: boolean; subject?: string; skipEngagement?: boolean } = {},
): Promise<{ gmailMessageId: string | null; threadId: string | null; subject: string; recipientEmail: string }> {
  if (isLocalUiAcceptanceMode()) {
    throw new Error('[LOCAL_UI_ACCEPTANCE_MODE] Blocked outbound Gmail send.');
  }
  const needsReplyEmailStartedAt = new Date();
  let needsReplyBeforeEmail: Date | null = null;
  {
    const { senderClearsNeedsReply } = await import('../utils/leadActivity');
    if (!senderClearsNeedsReply(userId)) {
      const { captureNeedsReply } = await import('../services/repActiveHold.service');
      needsReplyBeforeEmail = await captureNeedsReply(lead?._id);
    }
  }

  const config = await OrgLeadConfig.findOne({
    organizationId: orgId,
    isActive: true,
  });

  const verifiedRecipient = options.requireVerifiedRecipient
    ? resolveLeadReplyRecipient(lead, [config?.gmailAddress, config?.leadSourceEmail])
    : null;

  if (options.requireVerifiedRecipient && !verifiedRecipient) {
    throw new LeadReplyRecipientError();
  }

  const oauth2Client = await getCentralOAuth2Client(orgId);
  const gmail = google.gmail({
    version: 'v1',
    auth: oauth2Client,
  });
  const mailboxThreadId = lead.threadId && (await gmailThreadExists(gmail, String(lead.threadId)))
    ? String(lead.threadId)
    : null;

  const staffSender = !forcedSenderEmail && mongoose.isValidObjectId(String(userId || ''));
  const replyingUser: any = staffSender ? await User.findById(userId).select('name email').lean() : null;
  const replyingCrmUser: any = staffSender && !replyingUser?.name
    ? await CrmUser.findById(userId).select('fullName email').lean()
    : null;

  const senderAddress =
    forcedSenderEmail ||
    config?.gmailAddress ||
    replyingUser?.email ||
    replyingCrmUser?.email ||
    'actionautoutah.dev@gmail.com';
  const senderName = staffSender ? replyingUser?.name || replyingCrmUser?.fullName || '' : '';

  const recipientEmail =
    verifiedRecipient ||
    lead.senderEmail ||
    lead.email;

  if (!recipientEmail) {
    throw new Error(
      'Lead does not have a recipient email address',
    );
  }

  const { subject } = resolveLeadEmailSubject(lead, options.subject);

  const commonHeaders = [
    `From: ${formatEmailFrom(senderName, senderAddress)}`,
    `To: ${recipientEmail}`,
    `Subject: ${encodeEmailHeader(subject)}`,
    ...(mailboxThreadId && lead.messageId
      ? [`In-Reply-To: ${lead.messageId}`]
      : []),
    ...(mailboxThreadId
      ? [`References: ${mailboxThreadId}`]
      : []),
    'MIME-Version: 1.0',
  ];

  let rawEmail: string;

  if (attachments.length === 0) {
    rawEmail = [
      ...commonHeaders,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 7bit',
      '',
      message,
    ].join('\r\n');
  } else {
    const boundary =
      `----=_Suprah_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2)}`;

    const mimeParts: string[] = [
      ...commonHeaders,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 7bit',
      '',
      message || '',
    ];

    for (const file of attachments) {
      const safeFileName =
        file.originalname.replace(
          /[\r\n"]/g,
          '_',
        );

      mimeParts.push(
        `--${boundary}`,
        `Content-Type: ${file.mimetype}; name="${safeFileName}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${safeFileName}"`,
        '',
        file.buffer.toString('base64'),
      );
    }

    mimeParts.push(
      `--${boundary}--`,
      '',
    );

    rawEmail = mimeParts.join('\r\n');
  }

  const encodedMessage =
    Buffer.from(rawEmail)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');

  await assertContactAllowed({
    organizationId: orgId,
    leadId: lead._id,
    email: recipientEmail,
    phone: lead.phone,
    customerId: lead.customerId,
  }, {
    channel: 'email',
    purpose: 'lead_reply',
    actor: String(userId) === 'ai-agent'
      ? { kind: 'ai', userId: 'ai-agent', name: null }
      : { kind: 'staff', userId: userId ? String(userId) : null, name: null },
  });
  await options.beforeDispatch?.();
  const sendResult = await gmail.users.messages.send({
    userId: 'me',
    requestBody: {
      raw: encodedMessage,
      ...(mailboxThreadId
        ? { threadId: mailboxThreadId }
        : {}),
    },
  });

  /*
   * FIX: persist the Gmail threadId created by this reply. ADF/website leads
   * arrive with NO Gmail thread, so the first reply creates one — but the
   * threadId was previously discarded, leaving lead.threadId empty forever.
   * Result: getThreadMessages 404'd, the frontend never fetched the thread,
   * and customer email replies were permanently invisible. Persisting via
   * updateOne (not just the in-memory doc) also covers the bulk-reply path,
   * which saves the lead BEFORE calling this helper.
   */
  const sentThreadId = sendResult?.data?.threadId;
  if (sentThreadId && !mailboxThreadId) {
    const replacedThreadId = lead.threadId ? String(lead.threadId) : null;
    const moved = await Lead.updateOne(
      { _id: lead._id, threadId: replacedThreadId ?? { $in: [null, ''] } },
      {
        $set: { threadId: sentThreadId, emailThreadSubject: subject },
        ...(replacedThreadId && replacedThreadId !== String(sentThreadId) ? { $addToSet: { previousThreadIds: replacedThreadId } } : {}),
      },
    );
    if (moved.matchedCount) {
      lead.threadId = sentThreadId;
      lead.emailThreadSubject = subject;
    } else {
      await Lead.updateOne({ _id: lead._id, threadId: { $ne: sentThreadId } }, { $addToSet: { previousThreadIds: sentThreadId } });
    }
  }

  const io = getSocketIO();
  if (io) {
    io.to(crmStaffRoom(String(orgId))).emit('email:message:new', {
      leadId: String(lead._id),
      threadId: sentThreadId || lead.threadId,
    });
  }

  console.log(
    `[REPLY] Email sent to ${recipientEmail} with ${attachments.length} attachment(s)`,
  );

  await Promise.all([touchLeadActivity(lead._id, orgId), options.skipEngagement ? undefined : touchLeadEngagement(lead._id)]);
  const { senderClearsNeedsReply } = await import('../utils/leadActivity');
  if (senderClearsNeedsReply(userId)) await recordLeadAnswered(lead._id, orgId);
  else if (needsReplyBeforeEmail) {
    const { restoreNeedsReplyAfterAutomation } = await import('../services/repActiveHold.service');
    await restoreNeedsReplyAfterAutomation(lead._id, orgId, needsReplyBeforeEmail, needsReplyEmailStartedAt);
  }

  return {
    gmailMessageId: sendResult?.data?.id || null,
    threadId: sentThreadId || lead.threadId || null,
    subject,
    recipientEmail,
  };
}

function isDefiniteGmailRejection(err: any): boolean {
  const status = Number(err?.response?.status ?? err?.status ?? err?.code);
  return Number.isInteger(status) && status >= 400 && status < 500;
}

function staffAuditActor(user: any) {
  return {
    kind: 'staff' as const,
    userId: user?._id ? String(user._id) : null,
    name: user?.fullName || user?.name || user?.email || null,
  };
}

async function guardRestrictedContactChange(
  req: Request,
  input: {
    orgId: string;
    user: any;
    current: { _id: any; status?: string; email?: string; phone?: string; identityEmailExcluded?: boolean };
    nextEmail?: string;
    nextPhone?: string;
  },
): Promise<{ changed: boolean; reason?: string; error?: { status: number; body: Record<string, unknown> } }> {
  const emailChanged = input.nextEmail !== undefined
    && input.nextEmail !== String(input.current.email || '').trim().toLowerCase();
  const phoneChanged = input.nextPhone !== undefined
    && normalizeIdentityPhone(input.nextPhone) !== normalizeIdentityPhone(input.current.phone);
  if (!isContactRestrictedStatus(input.current.status) || (!emailChanged && !phoneChanged)) return { changed: false };
  if (!(await isOrganizationAdmin(input.user, input.orgId))) {
    return {
      changed: true,
      error: { status: 403, body: { message: CONTACT_RESTRICTION_MESSAGES.contactEditAdminOnly, code: CONTACT_RESTRICTION_ADMIN_ONLY_CODE } },
    };
  }
  const reason = String(req.body?.restrictionReason || '').trim().slice(0, 1000);
  if (!reason) {
    return {
      changed: true,
      error: { status: 400, body: { message: CONTACT_RESTRICTION_MESSAGES.contactEditReasonRequired, code: CONTACT_RESTRICTION_REASON_REQUIRED_CODE } },
    };
  }
  try {
    await protectPreviousContact({
      organizationId: input.orgId,
      leadId: input.current._id,
      previous: input.current,
      next: {
        phone: input.nextPhone !== undefined ? input.nextPhone : input.current.phone,
        email: input.nextEmail !== undefined ? input.nextEmail : input.current.email,
      },
      actorUserId: input.user?._id,
    });
  } catch (err) {
    logger.error({ err, leadId: input.current._id }, 'Could not protect the previous contact details of a Do Not Contact lead');
    return {
      changed: true,
      error: { status: 503, body: { message: "We couldn't protect the previous contact details, so nothing was changed. Please try again." } },
    };
  }
  return { changed: true, reason };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ─────────────────────────────────────────────────────────────────────────────
// AUTO-SYNC: Convert Lead to Customer immediately on lead creation.
// Non-fatal — a sync failure NEVER blocks lead creation.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Handle incoming ADF XML (public endpoint for email webhooks)
// ─────────────────────────────────────────────────────────────────────────────
export const receiveADF = async (req: Request, res: Response) => {
  try {
    let xmlData = (req as any).rawBody || req.body;

    if (!xmlData || typeof xmlData !== 'string') {
      return res.status(400).json({ message: 'No valid XML data received' });
    }

    const adfData = await parseADF(xmlData);
    if (!adfData) {
      return res.status(400).json({ message: 'Invalid ADF format — could not parse' });
    }
    const preparedCreditApp = prepareDealersCloudCreditApp({
      adf: adfData,
      body: typeof xmlData === 'string' ? xmlData : undefined,
    });
    const adf = preparedCreditApp?.adf ?? adfData;

    const orgId = req.query.orgId || req.body.organizationId;
    const config = (req as any).orgLeadConfig;
    const ingestionFingerprint = createAdfIngestionFingerprint(xmlData);

    const systemUserId = await getSystemUserId(orgId as string);
    if (!systemUserId) {
      console.error('[ADF-ERROR] No administrative user found to associate with lead creation');
      return res.status(500).json({ message: 'Internal server error: No administrative context' });
    }

    if ((await getLeadIntakeMode(orgId)) !== 'off') {
      const intakeVehicle = await resolveLeadStore(orgId, adf.vehicle).catch(() => null);
      const intake = await submitLeadInquiry(adfInquiryRequest({
        organizationId: String(orgId),
        adf,
        receivedAt: new Date(),
        channel: 'adf',
        source: LEAD_SOURCE.THIRD_PARTY_LEAD,
        sourceProvider: preparedCreditApp?.sourceProvider,
        sourceIds: { adfPayloadHash: ingestionFingerprint },
        leadDraft: {
          createdBy: systemUserId,
          vehicle: adf.vehicle,
          vehicleId: intakeVehicle?.vehicleId,
          location: intakeVehicle?.location,
          parsedContent: adf.parsedContent,
          ...(preparedCreditApp?.leadDraft || {}),
          senderEmail: config?.leadSourceEmail || LEADS_SOURCE_EMAIL,
          centralIngestion: true,
          ingestionFingerprint,
          sourceSubmittedAt: adf.requestDate ? new Date(adf.requestDate) : undefined,
          followUp: { lastCustomerActivityAt: new Date(), reminderCount: 0, reminderHistory: [] },
        },
      }));
      if (intakeHandled(intake)) {
        await startNewLeadAutomations(String(orgId), intake).catch((err) =>
          logger.warn({ err, orgId }, '[ADF] New-lead automations will not run for this inquiry'));
        if ((intake.status === 'associated' || intake.status === 'duplicate') && intake.leadId) {
          await applyImportedSmsConsent({
            organizationId: orgId,
            phone: adf.phone,
            rawPayload: xmlData,
            source: preparedCreditApp ? 'dealerscloud_credit_app' : 'adf',
            leadId: intake.leadId,
          }).catch((err) => logger.warn({ err, orgId }, '[ADF] SMS consent was not recorded'));
        }
        if (preparedCreditApp && (intake.status === 'associated' || intake.status === 'duplicate') && intake.leadId) {
          await finishDealersCloudCreditApp({
            organizationId: String(orgId),
            leadId: intake.leadId,
            leadDraft: preparedCreditApp.leadDraft,
            salespersonName: preparedCreditApp.salespersonName,
            rawPayload: xmlData,
          }).catch((err) => logger.warn({ err, orgId }, '[DealersCloud] Credit app deal was not created'));
        }
        logger.info({ orgId, intake }, '[ADF] Inquiry received through lead intake');
        return res.status(200).send(intake.status === 'duplicate' ? 'Lead already processed' : 'Lead received');
      }
    }

    // ADF senders (Cars.com, dealer.com, etc.) commonly redeliver the same
    // webhook call on a timeout/no-ack, with no stable message id to key off
    // of. Treat the same email + vehicle landing again within a short window
    // as a redelivery of the same lead rather than a brand-new inquiry.
    const dedupWindowMs = 15 * 60 * 1000;
    const duplicateLead = adf.email
      ? await Lead.findOne({
        organizationId: orgId,
        email: adf.email,
        'vehicle.year': adf.vehicle?.year,
        'vehicle.make': adf.vehicle?.make,
        'vehicle.model': adf.vehicle?.model,
        createdAt: { $gte: new Date(Date.now() - dedupWindowMs) },
      })
      : null;

    if (duplicateLead) {
      logger.info(
        { leadId: duplicateLead._id, orgId, email: adf.email },
        'Duplicate ADF webhook delivery ignored',
      );
      return res.status(200).send('Lead already processed');
    }

    const vehicleContext = await resolveLeadStore(orgId, adf.vehicle).catch(() => null);

    const leadToInsert = {
      organizationId: orgId,
      createdBy: systemUserId,
      firstName: adf.firstName,
      lastName: adf.lastName,
      email: adf.email,
      phone: adf.phone,
      vehicle: adf.vehicle,
      vehicleId: vehicleContext?.vehicleId,
      location: vehicleContext?.location,
      comments: adf.comments,
      address: postalAddressLine(adf.rawFields),
      parsedContent: adf.parsedContent,
      channel: 'adf',
      source: LEAD_SOURCE.THIRD_PARTY_LEAD,
      sourceProvider: preparedCreditApp?.sourceProvider || adf.provider || adf.vendor || undefined,
      ...(preparedCreditApp?.leadDraft || {}),
      senderEmail: config?.leadSourceEmail || LEADS_SOURCE_EMAIL,
      centralIngestion: true,
      ingestionFingerprint,
      sourceSubmittedAt: adf.requestDate ? new Date(adf.requestDate) : undefined,
      followUp: {
        lastCustomerActivityAt: new Date(),
        reminderCount: 0,
        reminderHistory: [],
      },
    };

    const upsertResult = await Lead.findOneAndUpdate(
      { organizationId: orgId, ingestionFingerprint },
      { $setOnInsert: leadToInsert },
      {
        new: true,
        upsert: true,
        includeResultMetadata: true,
        setDefaultsOnInsert: true,
      },
    );
    const newLead = upsertResult.value;

    if (!newLead) {
      throw new Error('Unable to persist ADF lead');
    }

    if (upsertResult.lastErrorObject?.updatedExisting) {
      logger.info(
        { leadId: newLead._id, orgId, ingestionFingerprint },
        'Duplicate ADF webhook delivery ignored',
      );
      return res.status(200).send('Lead already processed');
    }

    await applyImportedSmsConsent({
      organizationId: orgId,
      phone: adf.phone,
      rawPayload: xmlData,
      source: preparedCreditApp ? 'dealerscloud_credit_app' : 'adf',
      leadId: newLead._id,
    }).catch((err) => logger.warn({ err, orgId }, '[ADF] SMS consent was not recorded'));

    if (preparedCreditApp) {
      await finishDealersCloudCreditApp({
        organizationId: String(orgId),
        leadId: String(newLead._id),
        leadDraft: preparedCreditApp.leadDraft,
        salespersonName: preparedCreditApp.salespersonName,
        rawPayload: xmlData,
      }).catch((err) => logger.warn({ err, orgId }, '[DealersCloud] Credit app deal was not created'));
    }

    console.log(`[ADF] New Lead Saved: ${adf.firstName} ${adf.lastName}`);

    const { notifyExternalRepSafe } = await import('../services/externalRepNotify');
    notifyExternalRepSafe({
      organizationId: orgId,
      leadId: newLead._id,
      inboundMessageId: `adf:${ingestionFingerprint}`,
      event: 'new_lead',
      channel: 'email',
      message: newLead.comments,
      direction: 'inbound',
      authorType: 'customer',
    });

    triggerAiReplyForNewInquiry(orgId, newLead, newLead.phone, newLead.comments).catch((err) => {
      console.error('[ADF] triggerAiReplyForNewInquiry failed:', err);
    });
    triggerAiEmailReplyForNewInquiry(orgId, newLead, newLead.comments).catch((err) => {
      console.error('[ADF] triggerAiEmailReplyForNewInquiry failed:', err);
    });

    // ✨ AUTO-SYNC: Immediately add to customer database

    const io = getSocketIO();
    if (io) {
      const orgIdString = req.query.orgId || req.body.organizationId || 'global';
      io.to(crmStaffRoom(String(orgIdString))).emit('lead:new', newLead);
    }

    const vehicleInterest = adf.vehicle
      ? `${adf.vehicle.year} ${adf.vehicle.make} ${adf.vehicle.model}`.trim()
      : undefined;

    const { title, message } = notificationTemplates.new_lead({
      customerName: `${adf.firstName} ${adf.lastName}`.trim(),
      source: 'ADF Email',
      vehicleInterest: vehicleInterest || undefined,
    });

    await notifyLeadPeople({
      organizationId: orgId,
      leadId: newLead._id,
      type: 'new_lead',
      title,
      message,
      metadata: {
        leadId: newLead._id.toString(),
        customerName: `${adf.firstName} ${adf.lastName}`.trim(),
        email: adf.email,
        source: 'ADF Email',
        channel: 'adf',
      },
      topicText: newLead.comments,
    });

    await activityService.createActivity({
      userId: systemUserId,
      organizationId: orgId || 'global',
      type: 'other',
      title: 'New Lead Ingested',
      description: `New lead ${adf.firstName} ${adf.lastName} from ${newLead.source}`,
      metadata: { leadId: newLead._id.toString(), channel: 'adf' },
      ipAddress: req.ip,
    });

    logger.info({ leadId: newLead._id, orgId, source: newLead.source }, 'New lead via ADF webhook');

    res.status(200).send('Lead processed successfully');
  } catch (error) {
    console.error('Error processing ADF:', error);
    res.status(500).send('Internal Server Error');
  }
};

export const getAllLeads = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const search =
      typeof req.query.search === 'string'
        ? req.query.search.trim().slice(0, 100)
        : '';
    const status = req.query.status as string;
    const assignedTo = req.query.assignedTo as string;
    const location = req.query.location as string;
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const leadTypeFilter = parseLeadTypeFilter(req.query.leadType);
    const campaignKinds = campaignKindsFor(leadTypeFilter);
    const dateFrom = parseDateOnlyBoundary(req.query.dateFrom, 'start');
    const dateTo = parseDateOnlyBoundary(req.query.dateTo, 'end');
    const appointmentFrom = parseDateOnlyBoundary(req.query.appointmentFrom, 'start');
    const appointmentTo = parseDateOnlyBoundary(req.query.appointmentTo, 'end');
    const bookedFrom = parseDateOnlyBoundary(req.query.bookedFrom, 'start');
    const bookedTo = parseDateOnlyBoundary(req.query.bookedTo, 'end');

    if (
      (req.query.dateFrom && !dateFrom) || (req.query.dateTo && !dateTo) ||
      (req.query.appointmentFrom && !appointmentFrom) || (req.query.appointmentTo && !appointmentTo) ||
      (req.query.bookedFrom && !bookedFrom) || (req.query.bookedTo && !bookedTo)
    ) {
      return res.status(400).json({ message: 'Date filters must use YYYY-MM-DD format' });
    }

    if (
      (dateFrom && dateTo && dateFrom.getTime() > dateTo.getTime()) ||
      (appointmentFrom && appointmentTo && appointmentFrom.getTime() > appointmentTo.getTime()) ||
      (bookedFrom && bookedTo && bookedFrom.getTime() > bookedTo.getTime())
    ) {
      return res.status(400).json({ message: 'Start date must be before or equal to end date' });
    }

    const sortBy =
      req.query.sortBy === "oldest" ||
      req.query.sortBy === "waiting_longest" ||
      req.query.sortBy === "latest_activity" ||
      req.query.sortBy === "customer_activity" ||
      req.query.sortBy === "last_attempt"
        ? req.query.sortBy
        : "newest";

    const skip = (page - 1) * limit;

    const query: any = {
      organizationId: orgId,
      'combinedInto.leadId': { $exists: false },
    };

    const searchCondition = buildLeadSearchCondition(search);
    if (searchCondition) appendLeadCondition(query, searchCondition);

    const statusGroup = typeof req.query.statusGroup === 'string' ? req.query.statusGroup : '';
    query.status = leadInboxStatusCondition({ status, statusGroup, searching: Boolean(searchCondition) });

    if (assignedTo === 'unassigned') {
      query.assignedTo = null;
    } else if (assignedTo) {
      if (!mongoose.isValidObjectId(assignedTo)) {
        return res.status(400).json({ message: 'Pick a team member from the list' });
      }
      appendLeadCondition(query, leadPersonMatchCondition(await resolveLeadPersonMatch(String(orgId), assignedTo)));
    }

    const salesRepFilter = typeof req.query.salesRep === 'string' ? req.query.salesRep.trim() : '';
    const onlineRepFilter = typeof req.query.onlineRep === 'string' ? req.query.onlineRep.trim() : '';
    if (salesRepFilter === ASSIGNED_REP_FILTER) {
      appendLeadCondition(query, { assignedTo: { $ne: null } });
    } else if (salesRepFilter === UNASSIGNED_REP_FILTER) {
      appendLeadCondition(query, { assignedTo: null });
    } else if (salesRepFilter) {
      if (!isRepFilterId(salesRepFilter)) return res.status(400).json({ message: 'Pick a team member from the list' });
      appendLeadCondition(query, leadSalesRepFilterCondition(await resolveLeadPersonMatch(String(orgId), salesRepFilter)));
    }
    if (onlineRepFilter === ASSIGNED_REP_FILTER) {
      appendLeadCondition(query, { onlineRep: { $exists: true, $ne: null } });
    } else if (onlineRepFilter === UNASSIGNED_REP_FILTER) {
      appendLeadCondition(query, { onlineRep: null });
    } else if (onlineRepFilter) {
      if (!isRepFilterId(onlineRepFilter)) return res.status(400).json({ message: 'Pick a team member from the list' });
      appendLeadCondition(query, leadOnlineRepFilterCondition(await resolveLeadPersonMatch(String(orgId), onlineRepFilter)));
    }

    const handledBy = typeof req.query.handledBy === 'string' ? req.query.handledBy.trim() : '';
    if (handledBy) {
      appendLeadCondition(query, { _id: { $in: await leadIdsHandledBy(String(orgId), handledBy) } });
    }

    const appointmentRange = dateRangeCondition(appointmentFrom, appointmentTo);
    if (appointmentRange) {
      appendLeadCondition(query, { _id: { $in: await leadIdsWithAppointmentIn(String(orgId), 'startTime', appointmentRange) } });
    }

    const bookedRange = dateRangeCondition(bookedFrom, bookedTo);
    if (bookedRange) {
      appendLeadCondition(query, { _id: { $in: await leadIdsWithAppointmentIn(String(orgId), 'createdAt', bookedRange) } });
    }

    const customerAreaCondition = typeof req.query.customerArea === 'string' ? customerAreaFilterCondition(req.query.customerArea) : null;
    if (customerAreaCondition) appendLeadCondition(query, customerAreaCondition);

    const stockLetterCondition = stockLetterFilterCondition(req.query.stockLetter);
    if (stockLetterCondition) appendLeadCondition(query, stockLetterCondition);

    if (req.query.needsReply === 'true') {
      appendLeadCondition(query, {
        'followUp.awaitingReplySince': { $ne: null },
        status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
      });
    }

    if (location && location !== 'All') {
      if (location === UNMAPPED_LEAD_LOCATION_LABEL) {
        appendLeadCondition(query, {
          $or: [
            { location: { $exists: false } },
            { location: null },
            { location: '' },
          ],
        });
      } else {
        const stores = await cachedLeadStores(orgId);
        const storeName = storeForLabel(stores, location);
        if (storeName) {
          const savedLabels = await cachedSavedLeadLocations(orgId);
          query.location = { $in: labelsForStore(stores, storeName, savedLabels) };
        } else {
          query.location = { $regex: `^${escapeRegex(location)}$`, $options: 'i' };
        }
      }
    }

    const sourceCondition = buildLeadSourceFilterCondition(source);
    if (sourceCondition) {
      appendLeadCondition(query, sourceCondition);
    }

    if (leadTypeFilter) {
      appendLeadCondition(query, leadTypeCondition(leadTypeFilter));
    }

    if (dateFrom || dateTo) {
      const range = {
        ...(dateFrom ? { $gte: dateFrom } : {}),
        ...(dateTo ? { $lte: dateTo } : {}),
      };
      if (campaignKinds) {
        appendLeadCondition(query, campaignDateCondition(campaignKinds, range));
      } else {
        query.createdAt = range;
      }
    }

    let sort: Record<string, 1 | -1>;

    switch (sortBy) {
      case "oldest":
        sort = {
          createdAt: 1,
          _id: 1,
        };
        break;

      case "waiting_longest":
        sort = {
          createdAt: 1,
        };
        break;

      case "newest":
      default:
        sort = {
          createdAt: -1,
          _id: -1,
        };
        break;
    }

    const totalLeads = await Lead.countDocuments(query);
    const listFields =
      'firstName lastName email phone senderEmail senderName subject ' +
      'customerId customerLink normalizedEmail normalizedPhone identityEmailExcluded ' +
      'threadId messageId isRead isPending channel ' +
      'source sourceProvider status vehicle vehicleId location dealershipLine address tags opportunityValue appointment createdAt updatedAt ' +
      'centralIngestion labels followUp assignedTo assignedAt assignmentUnseenBy aiSummaryGeneratedAt ' +
      'aiPausedAt aiPausedBy aiAutoPausedUntil intakeIdentity sourceInquiryId inquiryCount lastInquiryAt ' +
      'firstContactBy firstContactVia campaignSentAt openedBy splitRep onlineRep soldCredit' +
      (req.query.include === 'comments' ? ' comments' : '');
    const listColumns: Record<string, 1> = Object.fromEntries(listFields.split(' ').filter(Boolean).map((field) => [field, 1]));
    const listProjection = { ...listColumns, statusHistory: { $slice: -1 } };

    let leads: any[];
    if (sortBy === "waiting_longest") {
      const customerAt = { $ifNull: ['$followUp.lastCustomerActivityAt', '$createdAt'] };
      const repAt = {
        $max: [
          { $ifNull: ['$followUp.lastRepResponseAt', new Date(0)] },
          { $ifNull: ['$followUp.lastAnsweredAt', new Date(0)] },
        ],
      };
      leads = await Lead.aggregate([
        { $match: Lead.find().cast(Lead, { ...query }) },
        {
          $addFields: {
            waitingSince: {
              $cond: [
                { $and: [{ $gt: [customerAt, repAt] }, { $not: [{ $in: ['$status', LIFECYCLE_TERMINAL_STATUSES] }] }] },
                customerAt,
                null,
              ],
            },
          },
        },
        { $addFields: { waitingRank: { $cond: [{ $eq: ['$waitingSince', null] }, 1, 0] } } },
        { $sort: { waitingRank: 1, waitingSince: 1, createdAt: 1, _id: 1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: { ...listColumns, statusHistory: { $slice: [{ $ifNull: ['$statusHistory', []] }, -1] } } },
      ]);
    } else if (sortBy === "last_attempt") {
      const ranked: Array<{ _id: unknown }> = await Lead.aggregate([
        { $match: Lead.find().cast(Lead, { ...query }) },
        { $project: { createdAt: 1, attemptAt: { $ifNull: ['$followUp.lastAttemptAt', '$followUp.lastRepResponseAt'] } } },
        { $addFields: { attemptRank: { $cond: [{ $eq: [{ $ifNull: ['$attemptAt', null] }, null] }, 1, 0] } } },
        { $sort: { attemptRank: 1, attemptAt: 1, createdAt: 1, _id: 1 } },
        { $skip: skip },
        { $limit: limit },
      ]);
      const rows = await Lead.find({ _id: { $in: ranked.map((row) => row._id) } }).select(listProjection).lean();
      const byId = new Map(rows.map((row: any) => [String(row._id), row]));
      leads = ranked.map((row) => byId.get(String(row._id))).filter(Boolean);
    } else if (sortBy === "latest_activity" || sortBy === "customer_activity") {
      const customerAt = { $ifNull: ['$followUp.lastCustomerActivityAt', '$createdAt'] };
      const activityAt = sortBy === "latest_activity"
        ? { $max: ['$createdAt', customerAt, { $ifNull: ['$followUp.lastActivityAt', '$createdAt'] }] }
        : { $max: ['$createdAt', customerAt] };
      const ranked: Array<{ _id: unknown }> = await Lead.aggregate([
        { $match: Lead.find().cast(Lead, { ...query }) },
        {
          $project: {
            createdAt: 1,
            activityAt,
          },
        },
        { $sort: { activityAt: -1, createdAt: -1, _id: -1 } },
        { $skip: skip },
        { $limit: limit },
      ]);
      const rows = await Lead.find({ _id: { $in: ranked.map((row) => row._id) } }).select(listProjection).lean();
      const byId = new Map(rows.map((row: any) => [String(row._id), row]));
      leads = ranked.map((row) => byId.get(String(row._id))).filter(Boolean);
    } else {
      leads = await Lead.find(query)
        .select(listProjection)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .lean();
    }

    const [leadStores, appointmentFieldsFor] = await Promise.all([
      cachedLeadStores(orgId),
      listAppointmentFields(String(orgId), leads),
    ]);
    const normalizedLeads = leads.map((lead: any) => {
      const isDemoLead = isGenuineDemoLead(lead.source, lead.phone);
      const normalized = normalizeLeadSourceForDisplay({
        source: lead.source,
        channel: lead.channel,
        sourceProvider: lead.sourceProvider,
      });
      const storeName = storeForLabel(leadStores, lead.location) || (typeof lead.location === 'string' ? lead.location.trim() : '') || null;
      const campaign = campaignSummary(lead, campaignKinds || undefined);
      return { ...lead, source: normalized.source, sourceProvider: normalized.sourceProvider, isDemoLead, storeName, campaign, customerArea: leadCustomerArea(lead), needsReplySince: leadNeedsReplySince(lead), ...appointmentFieldsFor(lead) };
    });

    res.json(
      new ApiResponse(200, {
        leads: normalizedLeads,
        total: totalLeads,
        page,
        pages: Math.ceil(totalLeads / limit),
      })
    );
  } catch (error) {
    console.error('[ERROR] Error fetching leads:', error);

    res.status(500).json({
      message: 'Error fetching leads',
    });
  }
};

export const getLeadStatusCounts = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const match: Record<string, unknown> = { organizationId: new mongoose.Types.ObjectId(orgId), 'combinedInto.leadId': { $exists: false } };
    if (req.query.mine === 'true') {
      const identity = await resolveLeadViewerIdentity(String(orgId), await leadViewer(req));
      if (!identity.ids.length && !(identity.names || []).length) return res.json(new ApiResponse(200, { counts: {} }));
      match.$or = (leadPersonMatchCondition(identity) as any).$or;
    }

    const results = await Lead.aggregate([
      { $match: match },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);

    const counts: Record<string, number> = {};
    for (const row of results) {
      if (row._id) counts[row._id] = row.count;
    }

    res.json(new ApiResponse(200, { counts }));
  } catch (error) {
    console.error('[ERROR] Error fetching lead status counts:', error);

    res.status(500).json({
      message: 'Error fetching lead status counts',
    });
  }
};

export const getLeadLocationCounts = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const results = await Lead.aggregate([
      { $match: { organizationId: new mongoose.Types.ObjectId(orgId), ...countedLeadFilter() } },
      {
        $group: {
          _id: {
            $cond: [
              { $in: [{ $ifNull: ['$location', null] }, [null, '']] },
              UNMAPPED_LEAD_LOCATION_LABEL,
              '$location',
            ],
          },
          count: { $sum: 1 },
        },
      },
    ]);

    const stores = await cachedLeadStores(orgId);
    const counts: Record<string, number> = {};
    for (const row of results) {
      if (!row._id) continue;
      const label = row._id === UNMAPPED_LEAD_LOCATION_LABEL ? row._id : storeForLabel(stores, row._id) || String(row._id).trim();
      if (!label) continue;
      counts[label] = (counts[label] || 0) + row.count;
    }

    res.json(new ApiResponse(200, { counts }));
  } catch (error) {
    console.error('[ERROR] Error fetching lead location counts:', error);

    res.status(500).json({
      message: 'Error fetching lead location counts',
    });
  }
};

export const getLeadTypeCounts = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(orgId)) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    const [row] = await Lead.aggregate([
      { $match: { organizationId: new mongoose.Types.ObjectId(orgId), ...countedLeadFilter() } },
      { $group: leadTypeCountsGroup() },
    ]);
    res.json(new ApiResponse(200, { counts: leadTypeCountsFromGroup(row) }));
  } catch (error) {
    console.error('[ERROR] Error fetching lead type counts:', error);
    res.status(500).json({ message: 'Error fetching lead type counts' });
  }
};

export const getLeadStockCounts = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(orgId)) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    const rows = await Lead.aggregate([
      { $match: { organizationId: new mongoose.Types.ObjectId(orgId), ...countedLeadFilter() } },
      ...stockLetterCountsStages,
    ]);
    res.json(new ApiResponse(200, { counts: stockLetterCountsFrom(rows) }));
  } catch (error) {
    console.error('[ERROR] Error fetching lead stock counts:', error);
    res.status(500).json({ message: 'Error fetching lead stock counts' });
  }
};

export const getAssignedNewCount = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    const identity = await resolveLeadViewerIdentity(String(orgId), await leadViewer(req));
    if (!identity.ids.length && !(identity.names || []).length) {
      return res.json(new ApiResponse(200, { count: 0, total: 0, open: 0 }));
    }
    const mine = leadPersonMatchCondition(identity);
    const unseen = identity.ids.length
      ? { $expr: { $in: [{ $convert: { input: '$assignmentUnseenBy', to: 'string', onError: '', onNull: '' } }, identity.ids] } }
      : { _id: { $in: [] } };
    const assignedMine = identity.ids.length || (identity.names || []).length
      ? { $or: [
          ...(identity.ids.length ? [{ $expr: { $in: [{ $convert: { input: '$assignedTo', to: 'string', onError: '', onNull: '' } }, identity.ids] } }] : []),
          ...((identity.names || []).length ? [{ $expr: { $in: [{ $toLower: { $trim: { input: { $convert: { input: '$assignedTo', to: 'string', onError: '', onNull: '' } } } } }, (identity.names || []).map((name) => name.toLowerCase())] } }] : []),
        ] }
      : { _id: { $in: [] } };
    const [count, total, open] = await Promise.all([
      Lead.countDocuments({
        organizationId: orgId,
        $and: [assignedMine, unseen],
        ...countedLeadFilter(),
      }),
      Lead.countDocuments({
        organizationId: orgId,
        ...mine,
        ...countedLeadFilter(),
      }),
      Lead.countDocuments({
        organizationId: orgId,
        ...mine,
        ...countedLeadFilter(),
        status: leadStatusBucketCondition('open'),
      }),
    ]);
    res.json(new ApiResponse(200, { count, total, open }));
  } catch (error) {
    console.error('[ERROR] Error counting newly assigned leads:', error);
    res.status(500).json({ message: 'Error counting newly assigned leads' });
  }
};

export const getRepSlotsHandler = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(String(orgId))) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    const [ids, me] = await Promise.all([onlineTeamUserIds(String(orgId)), viewerUserId(req)]);
    return res.json(new ApiResponse(200, {
      onlineRepIds: Array.from(ids),
      mySlot: me && ids.has(me) ? 'online' : 'sales',
    }));
  } catch (error) {
    console.error('[ERROR] Error loading the rep spots:', error);
    return res.status(500).json({ message: 'Error loading the rep spots' });
  }
};

export const getAppointmentsForLead = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    const { id } = req.params;

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const appointments = await Appointment.find({
      organizationId: orgId,
      leadId: id,
      status: { $in: ['scheduled', 'confirmed'] },
    })
      .populate('createdBy participants', 'fullName name email avatar')
      .sort({ startTime: 1 })
      .lean();

    res.json(new ApiResponse(200, { appointments }));
  } catch (error) {
    console.error('[ERROR] Error fetching appointments for lead:', error);

    res.status(500).json({
      message: 'Error fetching appointments for lead',
    });
  }
};

export const getLeadById = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    const { id } = req.params;

    const lead: any = await Lead.findOne({ _id: id, organizationId: orgId })
      .select(
        'firstName lastName email phone senderEmail senderName subject ' +
        'customerId customerLink normalizedEmail normalizedPhone identityEmailExcluded ' +
        'parsedContent threadId messageId isRead isPending channel ' +
        'source sourceProvider status vehicle vehicleId location dealershipLine comments address tags opportunityValue appointment createdAt updatedAt ' +
        'centralIngestion labels followUp statusHistory notes assignedTo assignedAt assignmentUnseenBy aiSummary aiSummaryGeneratedAt ' +
        'aiPausedAt aiPausedBy aiAutoPausedUntil intakeIdentity sourceInquiryId inquiryCount lastInquiryAt combinedInto openedBy splitRep onlineRep soldCredit smsConsent'
      )
      .lean();

    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    const isDemoLead = isGenuineDemoLead(lead.source, lead.phone);
    const normalized = normalizeLeadSourceForDisplay({
      source: lead.source,
      channel: lead.channel,
      sourceProvider: lead.sourceProvider,
    });
    const smsConsent = await lookupSmsConsentBadge(orgId, lead.phone).catch(() => lead.smsConsent || { status: 'unknown', at: null, source: null });
    res.json(
      new ApiResponse(200, {
        ...lead,
        source: normalized.source,
        sourceProvider: normalized.sourceProvider,
        isDemoLead,
        customerArea: leadCustomerArea(lead),
        needsReplySince: leadNeedsReplySince(lead),
        smsConsent,
      }),
    );
  } catch (error) {
    console.error('[ERROR] Error fetching lead by id:', error);
    res.status(500).json({ message: 'Error fetching lead' });
  }
};

export const getUnansweredInquiryReminders = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }

    const thresholdMinutes = parseReminderThreshold(req.query.thresholdMinutes);
    const limit = Math.min(parseInt(req.query.limit as string) || 10, 50);
    const cutoff = new Date(Date.now() - thresholdMinutes * 60000);

    const leads = await Lead.find(buildUnansweredReminderQuery(orgId, cutoff))
      .select(
        'firstName lastName email phone subject channel source status ' +
        'createdAt updatedAt followUp'
      )
      .sort({ 'followUp.lastCustomerActivityAt': 1, createdAt: 1 })
      .limit(limit)
      .lean();

    res.json(new ApiResponse(200, {
      thresholdMinutes,
      count: leads.length,
      reminders: leads.map((lead) => serializeUnansweredLead(lead)),
    }));
  } catch (error) {
    logger.error(error, '[LEAD-REMINDERS] Error fetching unanswered inquiries');
    res.status(500).json({ message: 'Error fetching unanswered inquiry reminders' });
  }
};

export const runUnansweredInquiryReminderCheck = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }

    const thresholdMinutes = parseReminderThreshold(req.query.thresholdMinutes || req.body?.thresholdMinutes);
    const limit = Math.min(parseInt((req.query.limit || req.body?.limit) as string) || 25, 50);
    const now = Date.now();
    const cutoff = new Date(now - thresholdMinutes * 60000);

    const leads = await Lead.find(buildUnansweredReminderQuery(orgId, cutoff))
      .select(
        'createdBy firstName lastName email phone subject channel source status ' +
        'createdAt updatedAt followUp'
      )
      .sort({ 'followUp.lastCustomerActivityAt': 1, createdAt: 1 })
      .limit(limit)
      .lean();

    const remindedLeads: any[] = [];
    let notificationCount = 0;

    for (const lead of leads) {
      const lastReminderSentAt = lead.followUp?.lastReminderSentAt
        ? new Date(lead.followUp.lastReminderSentAt).getTime()
        : 0;

      if (lastReminderSentAt > now - thresholdMinutes * 60000) {
        continue;
      }

      const customerName = leadCustomerName(lead);
      const targetUserIds = await getCrmReminderTargets(orgId, lead);
      const notifications = [];

      for (const userId of targetUserIds) {
        const notification = await safeCreateNotification({
          userId,
          organizationId: orgId,
          type: 'crm_task_due',
          title: 'Unanswered customer inquiry',
          message: `${customerName} has not received a response for ${thresholdMinutes}+ minutes.`,
          metadata: {
            reminderKind: 'unanswered_inquiry',
            leadId: lead._id.toString(),
            customerName,
            email: lead.email,
            channel: lead.channel,
            thresholdMinutes,
            route: `/crm/leads?leadId=${lead._id.toString()}`,
          },
        });

        if (notification) {
          notificationCount++;
          notifications.push({
            sentAt: new Date(),
            userId,
            thresholdMinutes,
            notificationId: (notification as any)._id,
            note: 'Automated unanswered inquiry reminder',
          });
        }
      }

      if (notifications.length > 0) {
        await Lead.updateOne(
          { _id: lead._id, organizationId: orgId },
          {
            $set: { 'followUp.lastReminderSentAt': new Date() },
            $inc: { 'followUp.reminderCount': 1 },
            $push: { 'followUp.reminderHistory': { $each: notifications } },
          }
        );
        remindedLeads.push(serializeUnansweredLead(lead, now));
      }
    }

    res.json(new ApiResponse(200, {
      thresholdMinutes,
      scanned: leads.length,
      reminderCount: remindedLeads.length,
      notificationCount,
      reminders: remindedLeads,
    }));
  } catch (error) {
    logger.error(error, '[LEAD-REMINDERS] Error running unanswered inquiry reminders');
    res.status(500).json({ message: 'Error running unanswered inquiry reminder check' });
  }
};

export const updateLeadContact = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    const { id } = req.params;
    const user = req.user || req.crmUser;

    if (!user) {
      throw new ApiError(401, 'Please authenticate');
    }

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const firstName = String(req.body?.firstName || '').trim();
    const lastName = String(req.body?.lastName || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || '').trim();
    const previousContact = await Lead.findOne({ _id: id, organizationId: orgId }).select('email phone status identityEmailExcluded').lean();

    if (!firstName) {
      return res.status(400).json({
        message: 'First name is required',
      });
    }

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        message: 'A valid email address is required',
      });
    }

    const contactGuard = previousContact
      ? await guardRestrictedContactChange(req, { orgId, user, current: previousContact as any, nextEmail: email, nextPhone: phone })
      : { changed: false as const };
    if ('error' in contactGuard && contactGuard.error) {
      return res.status(contactGuard.error.status).json(contactGuard.error.body);
    }
    const restrictedContactChanged = contactGuard.changed;

    const lead = await Lead.findOneAndUpdate(
      {
        _id: id,
        organizationId: orgId,
        ...(previousContact ? { status: previousContact.status } : {}),
      },
      {
        $set: {
          firstName,
          lastName,
          email,
          phone,
          ...(previousContact?.identityEmailExcluded && email !== String(previousContact.email || '').trim().toLowerCase() ? { identityEmailExcluded: false } : {}),
        },
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (!lead) {
      if (previousContact) {
        return res.status(409).json({ message: CONTACT_RESTRICTION_MESSAGES.statusChanged, code: LEAD_STATUS_CHANGED_CODE });
      }
      return res.status(404).json({
        message: 'Lead not found',
      });
    }

    if (restrictedContactChanged) {
      await recordContactRestrictionAudit({
        organizationId: orgId,
        leadId: lead._id,
        event: 'dnc_contact_changed',
        actor: staffAuditActor(user),
        reason: 'reason' in contactGuard ? contactGuard.reason : null,
        previousContact: { phone: previousContact?.phone || null, email: previousContact?.email || null },
        newContact: { phone: phone || null, email: email || null },
      });
    }

    await activityService.createActivity({
      userId: user._id.toString(),
      organizationId: orgId,
      type: 'other',
      title: 'Lead contact updated',
      description: `Contact details updated for ${lead.firstName} ${lead.lastName || ''}`.trim(),
      metadata: {
        leadId: lead._id.toString(),
        activityKind: 'lead_contact_update',
        ...(restrictedContactChanged
          ? { doNotContactContactChange: { previousEmail: previousContact?.email || '', previousPhone: previousContact?.phone || '' } }
          : {}),
      },
      ipAddress: req.ip,
    });

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
    }

    logger.info(
      {
        leadId: lead._id,
        userId: user._id,
        orgId,
      },
      'Lead contact information updated',
    );

    return res.json(
      new ApiResponse(
        200,
        lead,
        'Contact information updated',
      ),
    );
  } catch (error) {
    console.error('[ERROR] Error updating lead contact:', error);
    return res.status(500).json({
      message: 'Error updating lead contact',
    });
  }
};

const UNKNOWN_NAME = /^\s*unknown\s*$/i;

export const updateLeadDetails = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    const { id } = req.params;
    const user = req.user || req.crmUser;

    if (!user) throw new ApiError(401, 'Please authenticate');
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }

    const currentLead = await Lead.findOne({ _id: id, organizationId: orgId });
    if (!currentLead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const setValues: Record<string, unknown> = {};
    const body = req.body || {};

    if (Object.prototype.hasOwnProperty.call(body, 'firstName')) {
      const firstName = String(body.firstName || '').trim();
      if (!firstName) {
        return res.status(400).json({ message: 'First name is required' });
      }
      setValues.firstName = firstName;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'lastName')) {
      setValues.lastName = String(body.lastName || '').trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, 'email')) {
      const email = String(body.email || '').trim().toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'A valid email address is required' });
      }
      setValues.email = email;
      if (currentLead.identityEmailExcluded && email !== String(currentLead.email || '').trim().toLowerCase()) setValues.identityEmailExcluded = false;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'phone')) {
      setValues.phone = String(body.phone || '').trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, 'address')) {
      setValues.address = String(body.address || '').trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
      const rawTags = Array.isArray(body.tags)
        ? body.tags
        : String(body.tags || '').split(',');
      setValues.tags = Array.from(
        new Set(rawTags.map((tag: unknown) => String(tag || '').trim()).filter(Boolean)),
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'source')) {
      setValues.source = String(body.source || '').trim() || LEAD_SOURCE.MANUAL_ENTRY;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'location')) {
      setValues.location = String(body.location || '').trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, 'opportunityValue')) {
      if (body.opportunityValue === null || body.opportunityValue === '') {
        setValues.opportunityValue = null;
      } else {
        const opportunityValue = Number(body.opportunityValue);
        if (!Number.isFinite(opportunityValue) || opportunityValue < 0) {
          return res.status(400).json({ message: 'Opportunity value must be zero or greater' });
        }
        setValues.opportunityValue = opportunityValue;
      }
    }

    if (body.vehicle && typeof body.vehicle === 'object') {
      for (const key of ['year', 'make', 'model'] as const) {
        if (Object.prototype.hasOwnProperty.call(body.vehicle, key)) {
          setValues[`vehicle.${key}`] = String(body.vehicle[key] || '').trim();
        }
      }
    }

    let pickedVehicle: any = null;
    if (Object.prototype.hasOwnProperty.call(body, 'vehicleId')) {
      pickedVehicle = await inventoryVehicleForLead(String(orgId), body.vehicleId);
      if (!pickedVehicle) {
        return res.status(400).json({ message: 'That vehicle is not in your inventory. Search again and pick it from the list.' });
      }
      Object.assign(setValues, leadVehicleFieldsFrom(pickedVehicle));
      if (!Object.prototype.hasOwnProperty.call(body, 'location')) {
        const stores = await activeLeadStores(orgId);
        const stockStore = storeForStock(stores, pickedVehicle.stockNumber);
        if (stockStore && storeForLabel(stores, currentLead.location) !== stockStore) setValues.location = stockStore;
      }
    }

    if (Object.keys(setValues).length === 0) {
      return res.status(400).json({ message: 'No editable lead details were provided' });
    }

    const contactGuard = await guardRestrictedContactChange(req, {
      orgId,
      user,
      current: currentLead as any,
      nextEmail: setValues.email !== undefined ? String(setValues.email) : undefined,
      nextPhone: setValues.phone !== undefined ? String(setValues.phone) : undefined,
    });
    if (contactGuard.error) {
      return res.status(contactGuard.error.status).json(contactGuard.error.body);
    }
    const restrictedContactChanged = contactGuard.changed;
    const contactFieldsChanged = setValues.email !== undefined || setValues.phone !== undefined;

    const lead = await Lead.findOneAndUpdate(
      { _id: id, organizationId: orgId, ...(contactFieldsChanged ? { status: currentLead.status } : {}) },
      { $set: setValues },
      { new: true, runValidators: true },
    );

    if (!lead) {
      if (contactFieldsChanged) {
        return res.status(409).json({ message: CONTACT_RESTRICTION_MESSAGES.statusChanged, code: LEAD_STATUS_CHANGED_CODE });
      }
      return res.status(404).json({ message: 'Lead not found' });
    }
    if (!lead.customerArea?.code) Object.assign(lead, { customerArea: leadCustomerArea(lead) || null });

    const nameChanged = setValues.firstName !== undefined || setValues.lastName !== undefined;
    if (nameChanged && lead.customerId && !UNKNOWN_NAME.test(String(lead.firstName || ''))) {
      await Customer.updateOne(
        { _id: lead.customerId, organizationId: String(orgId), firstName: { $regex: UNKNOWN_NAME } },
        { $set: { firstName: String(lead.firstName).trim(), lastName: String(lead.lastName || '').trim() } },
      ).catch((error) => logger.warn({ err: error, leadId: String(lead._id) }, 'Could not update the Unknown saved contact name'));
    }

    if (restrictedContactChanged) {
      await recordContactRestrictionAudit({
        organizationId: orgId,
        leadId: lead._id,
        event: 'dnc_contact_changed',
        actor: staffAuditActor(user),
        reason: contactGuard.reason || null,
        previousContact: { phone: currentLead.phone || null, email: currentLead.email || null },
        newContact: { phone: lead.phone || null, email: lead.email || null },
      });
    }

    await activityService.createActivity({
      userId: user._id.toString(),
      organizationId: orgId,
      type: 'other',
      title: 'Lead details updated',
      description: `Customer and dealership lead details updated for ${lead.firstName} ${lead.lastName || ''}`.trim(),
      metadata: {
        leadId: lead._id.toString(),
        activityKind: 'lead_details_update',
        updatedFields: Object.keys(setValues),
        ...(pickedVehicle
          ? { vehicleChange: { from: leadVehicleLabel(currentLead.vehicle), to: leadVehicleLabel(lead.vehicle), vehicleId: String(pickedVehicle._id) } }
          : {}),
        ...(pickedVehicle && setValues.location !== undefined && !Object.prototype.hasOwnProperty.call(body, 'location')
          ? { locationChange: { from: currentLead.location || '', to: lead.location || '', reason: 'stock_number' } }
          : {}),
        ...(restrictedContactChanged
          ? { doNotContactContactChange: { previousEmail: currentLead.email || '', previousPhone: currentLead.phone || '' } }
          : {}),
      },
      ipAddress: req.ip,
    });

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
    }

    return res.json(new ApiResponse(200, lead, 'Lead details updated'));
  } catch (error) {
    console.error('[ERROR] Error updating lead details:', error);
    return res.status(500).json({ message: 'Error updating lead details' });
  }
};

export const assignLead = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    const { id } = req.params;
    const actingUser = req.user || req.crmUser;

    if (!actingUser) throw new ApiError(401, 'Please authenticate');
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }

    const body = req.body || {};
    const { assignedTo, expectedAssignedTo } = body;

    const lead = await Lead.findOne({ _id: id, organizationId: orgId });
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }
    if (isSoldStatus(lead.status) && !(await canMergeLeads((req as any).crmUser || actingUser, String(orgId)))) {
      return res.status(403).json({ message: 'This lead is sold, so only a manager or an admin can change its rep.' });
    }
    if (Object.prototype.hasOwnProperty.call(body, 'expectedAssignedTo') && String(expectedAssignedTo || '') !== String(lead.assignedTo || '')) {
      return res.status(409).json({ message: 'This lead just changed. Refresh and try again.' });
    }

    let assigneeUser: IUser | null = null;
    if (assignedTo) {
      assigneeUser = await User.findOne({ _id: assignedTo, organizationId: orgId });
      if (!assigneeUser) {
        return res.status(400).json({ message: 'Assignee must belong to this organization' });
      }
    }

    const previousAssignee = lead.assignedTo;
    const actingUserId = await viewerUserId(req);
    const now = new Date();
    const historyEntry: Record<string, unknown> = { changedAt: now, changedBy: (actingUser as any)._id };
    if (previousAssignee) historyEntry.from = previousAssignee;
    if (assigneeUser) historyEntry.to = assigneeUser._id;
    const unseen = assigneeUser && String(assigneeUser._id) !== actingUserId ? assigneeUser._id : null;
    const movesOnline = Boolean(assigneeUser) && String(lead.onlineRep || '') === String(assigneeUser!._id);
    const onlineEntry: Record<string, unknown> | null = movesOnline
      ? { from: assigneeUser!._id, to: null, changedAt: now, via: 'became_sales_rep' }
      : null;
    if (onlineEntry && mongoose.isValidObjectId(actingUserId)) onlineEntry.changedBy = new mongoose.Types.ObjectId(actingUserId);

    await ensureSoldCreditSaved(String(orgId), lead._id);
    const saved = await Lead.findOneAndUpdate(
      {
        _id: lead._id,
        organizationId: orgId,
        assignedTo: previousAssignee ?? null,
        ...(assigneeUser ? { onlineRep: movesOnline ? assigneeUser._id : { $ne: assigneeUser._id } } : {}),
      },
      {
        $set: { assignedTo: assigneeUser?._id ?? null, assignedAt: assigneeUser ? now : null, assignmentUnseenBy: unseen },
        $push: { assignmentHistory: historyEntry, ...(onlineEntry ? { onlineRepHistory: onlineEntry } : {}) },
        ...(movesOnline ? { $unset: { onlineRep: '' } } : {}),
      },
      { new: true },
    );
    if (!saved) {
      return res.status(409).json({ message: 'This lead just changed. Refresh and try again.' });
    }
    const splitEntry = await clearSplitAfterOwnerChange(String(orgId), saved._id, assigneeUser ? String(assigneeUser._id) : null, {
      userId: actingUserId || null,
      name: String((actingUser as any).fullName || (actingUser as any).name || (actingUser as any).email || ''),
    });
    if (splitEntry) saved.set('splitRep', undefined);

    await activityService.createActivity({
      userId: (actingUser as any)._id.toString(),
      organizationId: orgId,
      type: 'other',
      title: assigneeUser ? 'Lead assigned' : 'Lead unassigned',
      description: assigneeUser
        ? `${lead.firstName} ${lead.lastName || ''}`.trim() + ` assigned to ${assigneeUser.name || assigneeUser.email}`
        : `${lead.firstName} ${lead.lastName || ''}`.trim() + ' unassigned',
      metadata: {
        leadId: lead._id.toString(),
        assignedTo: assigneeUser?._id?.toString() || null,
      },
      ipAddress: req.ip,
    });

    if (assigneeUser) {
      const { title, message } = notificationTemplates.lead_assigned({
        customerName: `${lead.firstName} ${lead.lastName || ''}`.trim(),
        assignedTo: assigneeUser.name || assigneeUser.email,
      });

      const assigneeId = assigneeUser._id.toString();
      const [assigneeRecipient] = await crmNotificationRecipients(String(orgId), [assigneeId]).catch(() => [assigneeId]);
      await safeCreateNotification({
        userId: assigneeRecipient || assigneeId,
        organizationId: orgId,
        type: 'lead_assigned',
        title,
        message,
        metadata: {
          leadId: lead._id.toString(),
          customerName: `${lead.firstName} ${lead.lastName || ''}`.trim(),
          route: `/crm/leads?leadId=${lead._id.toString()}`,
        },
      });
    }

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', saved);
    }
    if (assigneeUser) {
      emitToUser(assigneeUser._id.toString(), 'lead:assigned', {
        leadId: lead._id.toString(),
        leadName: `${lead.firstName} ${lead.lastName || ''}`.trim(),
        assignedBy: (actingUser as any).fullName || (actingUser as any).name || (actingUser as any).email,
      });
    }

    return res.json(new ApiResponse(200, saved, assigneeUser ? 'Lead assigned' : 'Lead unassigned'));
  } catch (error) {
    console.error('[ERROR] Error assigning lead:', error);
    return res.status(500).json({ message: 'Error assigning lead' });
  }
};

export const updateLead = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, reason, afterReply } = req.body;
    const user = req.user || req.crmUser;
    if (!user) throw new ApiError(401, 'Please authenticate');
    const userId = user._id;
    const orgId = req.orgId;

    const currentLead = await Lead.findOne({ _id: id, organizationId: orgId });
    if (!currentLead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const fromStatus = currentLead.status;
    if (afterReply === true && status === 'Contacted' && isSoldStatus(fromStatus)) {
      return res.json(currentLead);
    }
    if (afterReply === true && status === 'Contacted' && (await attemptedToContactEnabled(orgId))) {
      const repliedAt = new Date();
      const change = replyStatusChange(fromStatus, userId, repliedAt, true);
      const answered = { isPending: false, 'followUp.lastRepResponseAt': repliedAt, 'followUp.lastAttemptAt': repliedAt };
      const lead =
        (await Lead.findOneAndUpdate(
          { _id: currentLead._id, organizationId: orgId, status: fromStatus },
          { $set: { ...change.set, ...answered }, ...(change.history ? { $push: { statusHistory: change.history } } : {}) },
          { new: true, runValidators: true },
        ))
        || (await Lead.findOneAndUpdate({ _id: currentLead._id, organizationId: orgId }, { $set: answered }, { new: true }));
      if (!lead) return res.status(404).json({ message: 'Lead not found' });
      await recordLeadAnswered(lead._id, orgId);
      const io = getSocketIO();
      if (io) io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
      return res.json(lead);
    }
    const isClosing = status === 'Closed' && fromStatus !== 'Closed';
    const isReopening = fromStatus === 'Closed' && status !== 'Closed';
    if (isReopening && currentLead.combinedInto?.via === 'link') {
      return res.status(409).json({ message: LINKED_CHAT_REOPEN_MESSAGE });
    }
    const isRemovingDoNotContact = isContactRestrictedStatus(fromStatus) && !isContactRestrictedStatus(status);
    const isApplyingDoNotContact = !isContactRestrictedStatus(fromStatus) && isContactRestrictedStatus(status);
    if (isRemovingDoNotContact && !(await isOrganizationAdmin(user, orgId))) {
      return res.status(403).json({ message: CONTACT_RESTRICTION_MESSAGES.adminOnly, code: CONTACT_RESTRICTION_ADMIN_ONLY_CODE });
    }
    if (isRemovingDoNotContact && !(reason && String(reason).trim())) {
      return res.status(400).json({ message: CONTACT_RESTRICTION_MESSAGES.reasonRequired });
    }
    if ((isClosing || isReopening) && !(reason && String(reason).trim())) {
      return res.status(400).json({ message: 'A reason is required to close or reopen this ticket.' });
    }

    const statusSet: Record<string, unknown> = { status };
    if (['Contacted', 'Appointment Set', 'Closed'].includes(status)) {
      statusSet.isPending = false;
      statusSet['followUp.lastRepResponseAt'] = new Date();
    }
    if (afterReply === true) statusSet['followUp.lastAttemptAt'] = new Date();
    const notALeadReason = status === NOT_A_LEAD_STATUS && !(reason && String(reason).trim()) ? 'Not a lead' : reason;
    const historyEntry = statusHistoryEntry(fromStatus, status, userId, notALeadReason);
    const lead = await writeLeadStatusChange({
      filter: { _id: currentLead._id, organizationId: orgId, status: fromStatus, ...(isReopening ? { 'combinedInto.via': { $ne: 'link' } } : {}) },
      statusSet,
      historyEntry,
    });
    if (!lead) {
      if (isReopening && await isLinkedChatLead(orgId, currentLead._id)) {
        return res.status(409).json({ message: LINKED_CHAT_REOPEN_MESSAGE });
      }
      return res.status(409).json({ message: CONTACT_RESTRICTION_MESSAGES.statusChanged, code: LEAD_STATUS_CHANGED_CODE });
    }
    if (entersSoldGroup(fromStatus, status)) await saveSoldCredit(String(orgId), lead._id);
    if (statusSet['followUp.lastRepResponseAt']) await recordLeadAnswered(lead._id, orgId);
    else if (LIFECYCLE_TERMINAL_STATUSES.includes(status)) await clearLeadAwaitingReply(lead._id, orgId, new Date());
    if (status !== fromStatus && (status === NOT_A_LEAD_STATUS || fromStatus === NOT_A_LEAD_STATUS)) {
      await syncNotLeadSender(orgId, lead, status === NOT_A_LEAD_STATUS).catch((err) =>
        logger.warn({ err, leadId: lead._id }, 'Could not update the Not a lead sender list'));
    }

    if (isRemovingDoNotContact) {
      await releaseProtectedContacts({ organizationId: orgId, leadId: lead._id, actorUserId: userId }).catch((err) => {
        logger.error({ err, leadId: lead._id }, 'Could not release protected contact details after Do Not Contact was removed');
      });
    }
    if (isRemovingDoNotContact || isApplyingDoNotContact) {
      await recordContactRestrictionAudit({
        organizationId: orgId,
        leadId: lead._id,
        event: isRemovingDoNotContact ? 'dnc_removed' : 'dnc_applied',
        actor: staffAuditActor(user),
        fromStatus,
        toStatus: status,
        reason: reason ? String(reason).trim().slice(0, 1000) : null,
      });
    }

    await notifyLeadStatusChange({ lead, status, userId, notificationOrgId: (req as any).orgId });
    await recordLeadStatusActivity({ lead, status, userId, orgId, reason, isRemovingDoNotContact, fromStatus });

    logger.info({ leadId: lead._id, status, userId, ...(isRemovingDoNotContact ? { fromStatus, doNotContactRemoved: true } : {}) }, 'Lead status updated');

    if (status === 'Sold' && fromStatus !== 'Sold') {
      const purchaseActor = { userId: String(userId), name: staffAuditActor(user).name || 'Team member' };
      recordSoldPurchase(orgId, lead._id, purchaseActor);
    }

    if (isClosing && isRemovingDoNotContact) {
      logger.info({ leadId: lead._id }, 'Closed-ticket email skipped: the lead was marked Do Not Contact');
    } else if (isClosing) {
      try {
        const closingMessage = `Hi ${lead.firstName || 'there'},\n\nWe've marked your inquiry as resolved. If you have any more questions, feel free to reply to this email anytime.\n\nThanks!`;
        await sendLeadReplyEmail(lead, closingMessage, userId, orgId as string, [], undefined, { requireVerifiedRecipient: true, skipEngagement: true });
      } catch (emailError) {
        if (emailError instanceof LeadReplyRecipientError) {
          logger.info({ leadId: lead._id }, 'Closed-ticket email skipped: no customer email on file');
        } else {
          console.error('[STATUS] Failed to send closed-ticket email to customer:', emailError);
        }
      }
    }

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
    }

    res.json(lead);
  } catch (error) {
    res.status(500).json({ message: 'Error updating lead' });
  }
};

export const createInquiry = async (req: Request, res: Response) => {
  try {
    const { firstName, lastName, email, phone, address, vehicle, comments, source, channel, location, note, duplicateCheck, addAnyway, assignedTo } = req.body;
    const user = req.user || req.crmUser;
    if (!user) throw new ApiError(401, 'Please authenticate');
    const userId = user._id;

    if (!firstName || (!email && !phone)) {
      return res.status(400).json({
        message: 'First name and an email or phone are required',
        received: { firstName, email, phone },
      });
    }

    const teamNote = typeof note === 'string' ? note.trim() : '';
    if (teamNote.length > 5000) {
      return res.status(400).json({ message: 'Note cannot exceed 5000 characters' });
    }

    if (duplicateCheck === true && addAnyway !== true) {
      const matches = await findOpenContactMatches(String(req.orgId), contactIdentity({ email, phone })).catch((err) => {
        logger.warn({ err, orgId: req.orgId }, 'Add Lead duplicate check failed');
        return [];
      });
      if (matches.length) {
        return res.status(409).json({
          code: 'possible_duplicate',
          message: 'This customer is already in your leads.',
          matches,
        });
      }
    }
    const createdAt = new Date();
    const createAssignment = await manualLeadCreateAssignment({
      orgId: String(req.orgId),
      actor: user,
      assignedTo: Object.prototype.hasOwnProperty.call(req.body || {}, 'assignedTo') ? assignedTo : undefined,
      now: createdAt,
    });

    const detectedChannel = channel || detectChannel('', comments || '', '', source || '');
    const vehicleContext = vehicle
      ? await resolveLeadStore(req.orgId, vehicle).catch(() => null)
      : null;
    const manualLocation = String(location || '').trim();

    const newLead = new Lead({
      organizationId: req.orgId,
      createdBy: userId,
      firstName,
      lastName: lastName || '',
      email,
      phone,
      address: String(address || '').trim(),
      vehicle: {
        year: vehicle?.year || '',
        make: vehicle?.make || '',
        model: vehicle?.model || '',
      },
      vehicleId: vehicleContext?.vehicleId,
      location: manualLocation || vehicleContext?.location,
      comments: comments || '',
      source: source || LEAD_SOURCE.MANUAL_ENTRY,
      ...firstContactForStaffLead(source),
      channel: detectedChannel,
      status: createAssignment.status,
      ...(createAssignment.assignedTo
        ? {
            assignedTo: createAssignment.assignedTo,
            assignedAt: createAssignment.assignedAt,
            assignmentUnseenBy: createAssignment.assignmentUnseenBy,
            assignmentHistory: createAssignment.assignmentHistory,
          }
        : {}),
      ...(createAssignment.onlineRep
        ? {
            onlineRep: createAssignment.onlineRep,
            onlineRepHistory: createAssignment.onlineRepHistory,
          }
        : {}),
      followUp: {
        lastCustomerActivityAt: createdAt,
        reminderCount: 0,
        reminderHistory: [],
      },
      ...(teamNote
        ? {
            notes: [{
              text: teamNote,
              createdAt,
              createdBy: userId,
              authorType: 'user',
              authorName: (user as any).fullName || (user as any).name || 'Team member',
              mentionedUserIds: [],
            }],
          }
        : {}),
    });

    const savedLead = await newLead.save();

    const { notifyExternalRepSafe } = await import('../services/externalRepNotify');
    notifyExternalRepSafe({
      organizationId: req.orgId,
      leadId: savedLead._id,
      inboundMessageId: `manual:${savedLead._id}`,
      event: 'new_lead',
      channel: savedLead.channel === 'email' ? 'email' : savedLead.channel === 'webchat' ? 'webchat' : savedLead.channel === 'phone' ? 'phone' : 'sms',
      message: savedLead.comments,
      direction: 'inbound',
      authorType: 'customer',
    });

    triggerAiReplyForNewInquiry(req.orgId, savedLead, savedLead.phone, savedLead.comments).catch((err) => {
      console.error('[createInquiry] triggerAiReplyForNewInquiry failed:', err);
    });
    triggerAiEmailReplyForNewInquiry(req.orgId, savedLead, savedLead.comments).catch((err) => {
      console.error('[createInquiry] triggerAiEmailReplyForNewInquiry failed:', err);
    });

    // ✨ AUTO-SYNC: Immediately add to customer database

    console.log(`[SUCCESS] New Inquiry Created: ${firstName} ${lastName} (ID: ${savedLead._id})`);

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(req.orgId))).emit('lead:new', savedLead);
    }

    if (req.orgId) {
      const vehicleInterest = vehicle
        ? `${vehicle?.year || ''} ${vehicle?.make || ''} ${vehicle?.model || ''}`.trim()
        : undefined;
      const { title, message } = notificationTemplates.new_lead({
        customerName: `${firstName} ${lastName || ''}`.trim(),
        source: source || LEAD_SOURCE.MANUAL_ENTRY,
        vehicleInterest: vehicleInterest || undefined,
      });

      await notifyLeadPeople({
        organizationId: req.orgId,
        leadId: savedLead._id,
        type: 'new_lead',
        title,
        message,
        metadata: {
          leadId: savedLead._id.toString(),
          customerName: `${firstName} ${lastName || ''}`.trim(),
          email,
          source: source || LEAD_SOURCE.MANUAL_ENTRY,
          channel: detectedChannel,
        },
        excludeUserId: createAssignment.creatorUserId || userId,
        topicText: savedLead.comments,
      });
    }

    await activityService.createActivity({
      userId: userId.toString(),
      organizationId: req.orgId || 'global',
      type: 'other',
      title: 'Manual Lead Created',
      description: `Manual lead ${firstName} ${lastName} created by ${userId}`,
      metadata: { leadId: savedLead._id.toString(), source: savedLead.source }
    });

    logger.info({ leadId: savedLead._id, userId, orgId: req.orgId }, 'Manual lead created');

    res.status(201).json({ success: true, message: 'Inquiry created successfully', data: savedLead });
  } catch (error) {
    if (error instanceof ApiError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('[ERROR] Error creating inquiry:', error);
    res.status(500).json({
      message: 'Error creating inquiry',
      error: process.env.NODE_ENV === 'development' ? error : 'Internal server error',
    });
  }
};

export const getNeedsReplyCount = async (req: Request, res: Response) => {
  try {
    const orgId = req.orgId;
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    const identity = await resolveLeadViewerIdentity(String(orgId), await leadViewer(req));
    if (!identity.ids.length && !(identity.names || []).length) {
      return res.json(new ApiResponse(200, { count: 0 }));
    }
    const count = await Lead.countDocuments({
      organizationId: orgId,
      ...leadPersonMatchCondition(identity),
      'followUp.awaitingReplySince': { $ne: null },
      status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
      'combinedInto.leadId': { $exists: false },
    });
    res.json(new ApiResponse(200, { count }));
  } catch (error) {
    console.error('[ERROR] Error counting leads that need a reply:', error);
    res.status(500).json({ message: 'Error counting leads that need a reply' });
  }
};

export const markNoReplyNeeded = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    const user = req.user || req.crmUser;
    if (!user) throw new ApiError(401, 'Please authenticate');
    if (!orgId) {
      return res.status(400).json({ message: 'Organization context missing' });
    }
    if (!mongoose.isValidObjectId(String(id))) {
      return res.status(404).json({ message: 'Lead not found' });
    }
    const lead = await Lead.findOne({ _id: id, organizationId: orgId }).select('_id firstName lastName followUp.awaitingReplySince').lean();
    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    const cleared = await clearLeadAwaitingReply(lead._id, orgId, new Date());
    if (cleared) {
      await activityService.createActivity({
        userId: user._id.toString(),
        organizationId: orgId,
        type: 'other',
        title: 'Marked as no reply needed',
        description: `No reply needed for the last message from ${lead.firstName || 'the customer'} ${lead.lastName || ''}`.trim(),
        metadata: { leadId: lead._id.toString(), activityKind: 'lead_no_reply_needed' },
        ipAddress: req.ip,
      });
    }
    res.json(new ApiResponse(200, { leadId: String(lead._id), needsReply: false }, 'Marked as no reply needed'));
  } catch (error) {
    if (error instanceof ApiError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('[ERROR] Error marking a lead as no reply needed:', error);
    res.status(500).json({ message: 'Could not mark this lead as no reply needed' });
  }
};

export const markAsRead = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    const viewerId = await viewerUserId(req);
    if (mongoose.isValidObjectId(viewerId) && mongoose.isValidObjectId(String(id))) {
      await Lead.updateOne(
        { _id: id, organizationId: orgId, assignmentUnseenBy: viewerId },
        { $set: { assignmentUnseenBy: null } },
      );
    }
    const lead = await Lead.findOneAndUpdate(
      { _id: id, organizationId: orgId },
      { isRead: true },
      { new: true }
    );
    if (!lead) return res.status(404).json({ message: 'Inquiry not found' });

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
    }

    res.json(lead);
  } catch (error) {
    console.error('[ERROR] Error marking as read:', error);
    res.status(500).json({ message: 'Error marking inquiry as read' });
  }
};

const MAX_LEAD_OPENERS = 50;

export const markLeadOpened = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(String(id))) return res.status(404).json({ message: 'Lead not found' });
    const actor: any = (req as any).crmUser || (req as any).user;
    const staff = await resolveCrmStaff(String(orgId), actor).catch(() => null);
    const userId = String(staff?.userId || staff?.actorId || '');
    if (!mongoose.isValidObjectId(userId)) return res.json({ recorded: false });
    const name = String(staff?.name || '').trim().slice(0, 120);
    const result = await Lead.updateOne(
      { _id: id, organizationId: orgId, openedBy: { $type: 'array' }, 'openedBy.userId': { $ne: userId } },
      { $push: { openedBy: { $each: [{ userId, ...(name ? { name } : {}), at: new Date() }], $slice: MAX_LEAD_OPENERS } } },
      { timestamps: false },
    );
    res.json({ recorded: result.modifiedCount > 0 });
  } catch (error) {
    console.error('[ERROR] Error recording that a lead was opened:', error);
    res.status(500).json({ message: 'Error recording that the lead was opened' });
  }
};

export const setLeadSplitHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(String(id))) {
      return res.status(404).json({ message: 'Lead not found' });
    }
    const actor: any = (req as any).crmUser || (req as any).user;
    if (!actor) return res.status(401).json({ message: 'Please authenticate' });
    const raw = req.body?.userId;
    if (raw !== null && raw !== undefined && typeof raw !== 'string') {
      return res.status(400).json({ message: 'Pick a team member from the list' });
    }
    const [canManage, userId] = await Promise.all([canMergeLeads(actor, String(orgId)), viewerUserId(req)]);
    const result = await setLeadSplit({
      orgId: String(orgId),
      leadId: String(id),
      partnerId: raw ?? null,
      actor: {
        userId: userId || null,
        actorId: String(actor._id),
        name: String(actor.fullName || actor.name || actor.email || 'Team member'),
        canManage,
      },
      ipAddress: req.ip,
    });
    const saved: any = result.lead;
    const message = !result.changed ? 'No change' : saved.splitRep ? 'Split deal saved' : 'Split deal removed';
    return res.json(new ApiResponse(200, {
      _id: String(saved._id),
      assignedTo: saved.assignedTo ? String(saved.assignedTo) : null,
      status: saved.status,
      splitRep: saved.splitRep || null,
    }, message));
  } catch (error) {
    if (error instanceof ApiError) return res.status(error.statusCode).json({ message: error.message });
    console.error('[ERROR] Error saving the split deal:', error);
    return res.status(500).json({ message: 'Error saving the split deal' });
  }
};

async function leadRepActor(req: Request) {
  const actor: any = (req as any).crmUser || (req as any).user;
  if (!actor) return null;
  const [canManage, userId] = await Promise.all([canMergeLeads(actor, String(req.orgId)), viewerUserId(req)]);
  return {
    userId: userId || null,
    actorId: String(actor._id),
    name: String(actor.fullName || actor.name || actor.email || 'Team member'),
    email: actor.email ? String(actor.email) : null,
    canManage,
  };
}

async function leadViewer(req: Request): Promise<LeadViewer | null> {
  const actor = await leadRepActor(req);
  return actor ? { userId: actor.userId, actorId: actor.actorId, canManage: actor.canManage, role: (req as any).crmUser?.role, name: actor.name, email: actor.email } : null;
}

export const setLeadOnlineRepHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    if (!orgId || !mongoose.isValidObjectId(String(id))) {
      return res.status(404).json({ message: 'Lead not found' });
    }
    const body = req.body || {};
    const raw = body.userId;
    if (raw !== null && raw !== undefined && typeof raw !== 'string') {
      return res.status(400).json({ message: 'Pick a team member from the list' });
    }
    const actor = await leadRepActor(req);
    if (!actor) return res.status(401).json({ message: 'Please authenticate' });
    const result = await setLeadOnlineRep({
      orgId: String(orgId),
      leadId: String(id),
      userId: typeof raw === 'string' ? raw.trim() : null,
      expectedUserId: body.expectedUserId,
      hasExpected: Object.prototype.hasOwnProperty.call(body, 'expectedUserId'),
      actor,
      ipAddress: req.ip,
    });
    const saved: any = result.lead;
    const message = !result.changed ? 'No change' : saved.onlineRep ? 'Online rep saved' : 'Online rep removed';
    return res.json(new ApiResponse(200, leadOnlineRepPayload(saved), message));
  } catch (error) {
    if (error instanceof ApiError) return res.status(error.statusCode).json({ message: error.message });
    console.error('[ERROR] Error saving the online rep:', error);
    return res.status(500).json({ message: 'Error saving the online rep' });
  }
};

export const markAsPending = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orgId = req.orgId;
    const user = req.user || req.crmUser;

    const currentLead = await Lead.findOne({ _id: id, organizationId: orgId });
    if (!currentLead) return res.status(404).json({ message: 'Inquiry not found' });
    if (isContactRestrictedStatus(currentLead.status)) {
      return res.status(403).json({ message: CONTACT_RESTRICTION_MESSAGES.statusLocked, code: CONTACT_RESTRICTION_ADMIN_ONLY_CODE });
    }
    if (currentLead.combinedInto?.via === 'link' && LIFECYCLE_TERMINAL_STATUSES.includes(currentLead.status)) {
      return res.status(409).json({ message: LINKED_CHAT_REOPEN_MESSAGE });
    }

    const historyEntry = statusHistoryEntry(currentLead.status, 'Pending', user?._id);
    const lead = await Lead.findOneAndUpdate(
      { _id: currentLead._id, organizationId: orgId, status: currentLead.status, 'combinedInto.via': { $ne: 'link' } },
      { $set: { isPending: true, status: 'Pending' }, ...(historyEntry ? { $push: { statusHistory: historyEntry } } : {}) },
      { new: true },
    );
    if (!lead) {
      if (await isLinkedChatLead(orgId, currentLead._id)) {
        return res.status(409).json({ message: LINKED_CHAT_REOPEN_MESSAGE });
      }
      return res.status(409).json({ message: CONTACT_RESTRICTION_MESSAGES.statusChanged, code: LEAD_STATUS_CHANGED_CODE });
    }
    if (currentLead.status === NOT_A_LEAD_STATUS) {
      await syncNotLeadSender(orgId, lead, false).catch((err) =>
        logger.warn({ err, leadId: lead._id }, 'Could not update the Not a lead sender list'));
    }

    const io = getSocketIO();
    if (io) {
      io.to(crmStaffRoom(String(orgId))).emit('lead:update', lead);
    }

    res.json(lead);
  } catch (error) {
    console.error('[ERROR] Error marking as pending:', error);
    res.status(500).json({ message: 'Error marking inquiry as pending' });
  }
};

export const addLeadNote = async (
  req: Request,
  res: Response,
) => {
  try {
    const { id } = req.params;
    const { note, mentionedUserIds, mentionedGroupIds } = req.body;

    const orgId = req.orgId;
    const user = req.user || req.crmUser;

    if (!user) {
      throw new ApiError(401, 'Please authenticate');
    }

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    if (
      typeof note !== 'string' ||
      !note.trim()
    ) {
      return res.status(400).json({
        message: 'Note is required',
      });
    }

    const authorName = (user as any).fullName || (user as any).name || 'Team member';

    const sameNote = await Lead.findOne(
      {
        _id: id,
        organizationId: orgId,
        notes: {
          $elemMatch: {
            createdBy: user._id,
            text: note.trim(),
            createdAt: { $gte: new Date(Date.now() - DUPLICATE_NOTE_WINDOW_MS) },
          },
        },
      },
      { 'notes.$': 1 },
    ).lean();
    if (sameNote?.notes?.[0]) {
      return res.status(200).json(
        new ApiResponse(200, { note: sameNote.notes[0], duplicate: true }, 'This note was already saved'),
      );
    }

    let result;
    try {
      result = await addLeadNoteAndNotify({
        organizationId: String(orgId),
        leadId: String(id),
        text: note,
        authorType: 'user',
        createdBy: String(user._id),
        authorName,
        mentionedUserIds: Array.isArray(mentionedUserIds) ? mentionedUserIds.map(String) : [],
        mentionedGroupIds: Array.isArray(mentionedGroupIds) ? mentionedGroupIds.map(String) : [],
      });
    } catch (err: any) {
      if (err?.message === 'Lead not found') {
        return res.status(404).json({ message: 'Lead not found' });
      }
      if (err?.message === 'Note cannot exceed 5000 characters') {
        return res.status(400).json({ message: err.message });
      }
      throw err;
    }

    logger.info(
      {
        leadId: id,
        userId: user._id,
        orgId,
      },
      'Internal note added to lead',
    );

    return res.status(201).json(
      new ApiResponse(
        201,
        {
          lead: result.lead,
          note: result.note,
        },
        'Note added successfully',
      ),
    );
  } catch (error) {
    console.error(
      '[ERROR] Error adding lead note:',
      error,
    );

    return res.status(500).json({
      message: 'Error adding lead note',
    });
  }
};

export const pauseEmailAi = async (req: Request, res: Response) => {
  const orgId = req.orgId;
  const { id } = req.params;
  const user = req.user || req.crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');

  const lead = await Lead.findOneAndUpdate(
    { _id: id, organizationId: orgId },
    {
      $set: { aiPausedAt: new Date(), aiPausedBy: { userId: String(user._id), name: (user as any).fullName || (user as any).name } },
      $unset: { aiAutoPausedUntil: '' },
      $inc: { aiResponseVersion: 1 },
    },
    { new: true },
  );
  if (!lead) throw new ApiError(404, 'Lead not found');
  await recordLeadHandling({
    organizationId: orgId,
    leadId: lead._id,
    action: 'took_over',
    channel: 'email',
    actor: { userId: String(user._id), name: (user as any).fullName || (user as any).name },
  });

  const io = getSocketIO();
  if (io) {
    io.to(crmStaffRoom(String(orgId))).emit('email:ai_paused', {
      leadId: String(lead._id),
      paused: true,
      pausedBy: (user as any).fullName || (user as any).name,
    });
  }
  res.json(new ApiResponse(200, { paused: true }, 'AI agent paused for this lead'));
};

export const resumeEmailAi = async (req: Request, res: Response) => {
  const orgId = req.orgId;
  const { id } = req.params;
  const user = req.user || req.crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');

  const lead = await Lead.findOneAndUpdate(
    { _id: id, organizationId: orgId },
    {
      $unset: { aiPausedAt: '', aiPausedBy: '', aiAutoPausedUntil: '', aiHumanAttention: '', aiAttentionPendingIds: '' },
      $inc: { aiResponseVersion: 1 },
    },
    { new: true },
  );
  if (!lead) throw new ApiError(404, 'Lead not found');
  await recordLeadHandling({
    organizationId: orgId,
    leadId: lead._id,
    action: 'resumed',
    channel: 'email',
    actor: { userId: String(user._id), name: (user as any).fullName || (user as any).name },
  });

  const io = getSocketIO();
  if (io) {
    io.to(crmStaffRoom(String(orgId))).emit('email:ai_paused', {
      leadId: String(lead._id),
      paused: false,
    });
  }
  res.json(new ApiResponse(200, { paused: false }, 'AI agent resumed for this lead'));
};

export const getLeadHandlersHandler = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId;
  if (!orgId) throw new ApiError(400, 'Organization context missing');
  const result = await getLeadHandlers(String(orgId), String(req.params.id || ''));
  res.json(new ApiResponse(200, result, 'Who handled this lead'));
});

export type LeadEmailReplyOutcome = { status: number; body: any };

export async function sendLeadEmailReply(input: {
  orgId: string;
  userId: any;
  leadId: string;
  message: string;
  attachments: Express.Multer.File[];
  rawRequestId: unknown;
  subject?: string;
  ipAddress?: string;
  source?: 'chrome_extension';
}): Promise<LeadEmailReplyOutcome> {
  const { orgId, userId, leadId: id, message, attachments, rawRequestId } = input;
  const requestedSubject = input.subject;
  const sourceDetail = input.source ? { source: input.source } : {};

  if (
    !message &&
    attachments.length === 0
  ) {
    return { status: 400, body: {
      message:
        'Enter a reply or attach at least one file',
    } };
  }

  const lead = await Lead.findOne({
    _id: id,
    organizationId: orgId,
  });

  if (!lead) {
    return { status: 404, body: {
      message: 'Inquiry not found',
    } };
  }

  if (await isClosedForManualSend(orgId, lead)) {
    return { status: 409, body: { message: CLOSED_LEAD_SEND_MESSAGE, code: 'lead_closed' } };
  }

  const clientRequestId = normalizeClientRequestId(rawRequestId);
  if (rawRequestId !== undefined && rawRequestId !== '' && !clientRequestId) {
    return { status: 400, body: { message: 'This send request is not valid. Refresh and try again.' } };
  }

  let claim: ComposerSendStart | null = null;
  if (clientRequestId) {
    try {
      claim = await beginComposerSend({
        organizationId: orgId,
        leadId: lead._id,
        channel: 'email',
        clientRequestId,
        requestHash: composerRequestHash([
          'email',
          String(lead._id),
          message,
          cleanEmailSubject(requestedSubject),
          attachments.map((file) => [file.originalname, file.size]),
        ]),
        userId,
      });
    } catch (claimError) {
      if (claimError instanceof ApiError) {
        return { status: claimError.statusCode, body: {
          message: claimError.message,
          code: claimError.errors[0]?.code,
          errors: claimError.errors,
        } };
      }
      throw claimError;
    }
    if (claim.kind === 'duplicate') {
      const current = await Lead.findOne({ _id: lead._id, organizationId: orgId }).lean();
      return { status: 200, body: {
        success: true,
        message: 'Reply already sent',
        duplicate: true,
        data: current,
        sendResult: claim.result,
      } };
    }
  }

  let dispatched = false;
  try {
    const sent = await sendLeadReplyEmail(
      lead,
      message,
      userId,
      orgId,
      attachments,
      undefined,
      {
        requireVerifiedRecipient: true,
        subject: requestedSubject,
        beforeDispatch: async () => {
          dispatched = true;
        },
      },
    );
    if (claim?.kind === 'proceed') {
      await finishComposerSend(claim.claimId, {
        state: 'sent',
        result: { gmailMessageId: sent.gmailMessageId, threadId: sent.threadId, subject: sent.subject },
      });
    }
  } catch (gmailError) {
    if (claim?.kind === 'proceed') {
      const uncertain = dispatched && !isDefiniteGmailRejection(gmailError);
      await finishComposerSend(claim.claimId, { state: uncertain ? 'uncertain' : 'failed', error: gmailError });
      if (uncertain) {
        console.error('[REPLY] Gmail send outcome unknown:', gmailError);
        return { status: 409, body: { message: COMPOSER_MESSAGES.uncertain, code: SEND_UNCERTAIN_CODE } };
      }
    }
    if (gmailError instanceof LeadReplyRecipientError) {
      return { status: 400, body: {
        message: gmailError.message,
        code: gmailError.code,
      } };
    }
    if (isContactRestrictedError(gmailError)) {
      return { status: gmailError.statusCode, body: {
        message: gmailError.message,
        code: gmailError.errors[0]?.code,
        errors: gmailError.errors,
      } };
    }

    console.error(
      '[REPLY] Failed to send reply via centralized account:',
      gmailError,
    );

    return { status: 502, body: {
      message:
        'The reply could not be sent through Gmail',
    } };
  }

  await recordLeadHandling({ organizationId: orgId, leadId: lead._id, action: 'email_sent', channel: 'email', actor: { userId } });

  const previousStatus = lead.status;
  const repliedAt = new Date();
  const change = replyStatusChange(previousStatus, userId, repliedAt, await attemptedToContactEnabled(orgId));

  const updatedLead =
    (await Lead.findOneAndUpdate(
      { _id: lead._id, organizationId: orgId, status: previousStatus },
      {
        $set: { ...change.set, isRead: true, isPending: false, 'followUp.lastRepResponseAt': repliedAt, 'followUp.lastAttemptAt': repliedAt },
        ...(change.history ? { $push: { statusHistory: change.history } } : {}),
      },
      { new: true },
    ))
    || (await Lead.findOneAndUpdate(
      { _id: lead._id, organizationId: orgId },
      { $set: { isRead: true, 'followUp.lastRepResponseAt': repliedAt, 'followUp.lastAttemptAt': repliedAt } },
      { new: true },
    ))
    || lead;
  const claimable = !LIFECYCLE_TERMINAL_STATUSES.includes(previousStatus) && !(lead as any).combinedInto?.leadId;
  const repliedLead =
    (claimable
      ? await claimUnassignedLeadSafely({ orgId, leadId: lead._id, sender: { userId }, channel: 'email', ipAddress: input.ipAddress, emit: false })
      : null)
    || updatedLead;

  await activityService.createActivity({
    userId: userId.toString(),
    organizationId: orgId,
    type: 'other',
    title: 'Lead Replied',
    description:
      attachments.length > 0
        ? `Reply sent to lead ${lead.firstName} with ${attachments.length} attachment(s)`
        : `Reply sent to lead ${lead.firstName}`,
    metadata: {
      leadId: lead._id.toString(),
      attachmentCount:
        attachments.length,
      ...sourceDetail,
    },
    ipAddress: input.ipAddress,
  });

  logger.info(
    {
      leadId: lead._id,
      userId,
      attachmentCount:
        attachments.length,
      ...sourceDetail,
    },
    'Staff replied to lead',
  );

  await cacheService.del(
    `lead:thread:${id}`,
  );
  await clearLeadConversationEmailCache(id, lead.threadId);

  const io = getSocketIO();

  if (io) {
    io.to(crmStaffRoom(String(orgId))).emit(
      'lead:update',
      repliedLead,
    );
  }

  return { status: 200, body: {
    success: true,
    message:
      'Reply sent successfully',
    data: repliedLead,
  } };
}

export const replyToInquiry = async (
  req: Request,
  res: Response,
) => {
  try {
    const { id } = req.params;

    const message =
      typeof req.body?.message === 'string'
        ? req.body.message.trim()
        : '';

    const attachments =
      (req.files as Express.Multer.File[] | undefined) ||
      [];

    const user =
      req.user ||
      req.crmUser;

    if (!user) {
      throw new ApiError(
        401,
        'Please authenticate',
      );
    }

    const orgId = req.orgId;

    if (!orgId) {
      return res.status(400).json({
        message: 'Organization context missing',
      });
    }

    const outcome = await sendLeadEmailReply({
      orgId,
      userId: user._id,
      leadId: id,
      message,
      attachments,
      rawRequestId: req.body?.clientRequestId,
      subject: typeof req.body?.subject === 'string' ? req.body.subject : undefined,
      ipAddress: req.ip,
    });
    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    console.error(
      '[ERROR] Error replying to inquiry:',
      error,
    );

    return res.status(500).json({
      message:
        error instanceof Error
          ? error.message
          : 'Error sending reply',
    });
  }
};

const MAX_BULK_REPLY_LEADS = 50;

export const bulkReplyToInquiries = async (req: Request, res: Response) => {
  try {
    const { leadIds, message } = req.body;
    const user = req.user || req.crmUser;
    if (!user) throw new ApiError(401, 'Please authenticate');
    const userId = user._id;
    const orgId = req.orgId;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ message: 'Reply message is required' });
    }
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({ message: 'At least one lead must be selected' });
    }
    if (leadIds.length > MAX_BULK_REPLY_LEADS) {
      return res.status(400).json({ message: `You can reply to at most ${MAX_BULK_REPLY_LEADS} leads at once` });
    }

    const leads = await Lead.find({ _id: { $in: leadIds }, organizationId: orgId });
    const replyConfig = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).lean();
    const dealershipAddresses = [replyConfig?.gmailAddress, replyConfig?.leadSourceEmail];
    const attemptMode = await attemptedToContactEnabled(orgId);

    const results = await Promise.allSettled(
      leads.map(async (lead) => {
        if (await isClosedForManualSend(orgId, lead)) throw new Error(CLOSED_LEAD_SEND_MESSAGE);
        const bulkRecipient = resolveLeadReplyRecipient(lead, dealershipAddresses);
        if (!bulkRecipient) {
          throw new LeadReplyRecipientError();
        }
        await assertContactAllowed({
          organizationId: String(orgId),
          leadId: lead._id,
          email: bulkRecipient,
          phone: lead.phone,
          customerId: lead.customerId,
        }, { channel: 'email', purpose: 'bulk_reply', actor: staffAuditActor(user) });
        const repliedAt = new Date();
        const change = replyStatusChange(lead.status, userId, repliedAt, attemptMode);
        const contactedLead = await Lead.findOneAndUpdate(
          { _id: lead._id, organizationId: orgId, status: lead.status },
          {
            $set: { ...change.set, isRead: true, isPending: false, 'followUp.lastRepResponseAt': repliedAt, 'followUp.lastAttemptAt': repliedAt },
            ...(change.history ? { $push: { statusHistory: change.history } } : {}),
          },
          { new: true },
        );
        if (!contactedLead) throw new Error(CONTACT_RESTRICTION_MESSAGES.statusChanged);

        await sendLeadReplyEmail(contactedLead, message, userId, orgId as string, [], undefined, { requireVerifiedRecipient: true });
        await recordLeadHandling({
          organizationId: orgId,
          leadId: lead._id,
          action: 'email_sent',
          channel: 'email',
          actor: { userId, name: (user as any).fullName || (user as any).name },
        });

        await activityService.createActivity({
          userId: userId.toString(),
          organizationId: orgId || 'global',
          type: 'other',
          title: 'Lead Replied (Bulk)',
          description: `Bulk reply sent to lead ${lead.firstName}`,
          metadata: { leadId: lead._id.toString() }
        });

        await cacheService.del(`lead:thread:${lead._id}`);
        await clearLeadConversationEmailCache(lead._id, contactedLead.threadId || lead.threadId);

        const io = getSocketIO();
        if (io) {
          io.to(crmStaffRoom(String(orgId))).emit('lead:update', contactedLead);
        }

        return lead._id.toString();
      })
    );

    const failed: { leadId: string; error: string }[] = [];
    let sent = 0;
    results.forEach((result, idx) => {
      if (result.status === 'fulfilled') {
        sent += 1;
      } else {
        failed.push({ leadId: leads[idx]?._id?.toString() || leadIds[idx], error: result.reason?.message || 'Failed to send' });
      }
    });

    logger.info({ orgId, userId, requested: leadIds.length, sent, failed: failed.length }, 'Bulk reply completed');

    res.json({ success: true, sent, failed });
  } catch (error) {
    console.error('[ERROR] Error sending bulk reply:', error);
    res.status(500).json({ message: 'Error sending bulk reply' });
  }
};

async function fetchAllMessageIds(
  gmail: any,
  query: string,
  maxPerPage = 500,
): Promise<{ id: string, threadId: string }[]> {
  const all: { id: string, threadId: string }[] = [];
  let pageToken: string | undefined = undefined;

  do {
    const response: any = await gmail.users.messages.list({
      userId: 'me',
      maxResults: maxPerPage,
      q: query,
      ...(pageToken ? { pageToken } : {}),
    });

    const msgs = response.data.messages || [];
    all.push(...msgs);
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  return all;
}

export const syncCentralGmail = asyncHandler(async (req: Request, res: Response) => {
  try {
    const userId = (req.user as IUser)._id.toString();
    console.log(`[CENTRAL-SYNC] Starting sync for user: ${userId} — source filter: ${LEADS_SOURCE_EMAIL}`);

    const config = await OrgLeadConfig.findOne({ organizationId: req.orgId, isActive: true });
    const isConfigured = !!(config && config.gmailConnected && config.refreshToken);

    if (!isConfigured) {
      return res.status(400).json(
        new ApiResponse(400, null, 'Gmail ingestion not configured for this organization. Please connect Google via Settings.')
      );
    }

    const oauth2Client = await getCentralOAuth2Client(req.orgId as string);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    console.log(`[CENTRAL-SYNC] Fetching recent emails (7d) from: ${LEADS_SOURCE_EMAIL}`);
    let messages: { id: string, threadId: string }[];
    try {
      messages = await withRetry(() =>
        fetchAllMessageIds(gmail, `in:inbox from:${LEADS_SOURCE_EMAIL} newer_than:7d`)
      );
    } catch (gmailError: any) {
      console.error(`[CENTRAL-SYNC] Gmail API error:`, gmailError.message);
      throw new Error(`Gmail API error: ${gmailError.message}`);
    }

    console.log(`[CENTRAL-SYNC] Found ${messages.length} recent emails from ${LEADS_SOURCE_EMAIL}`);

    const existingThreadIds = new Set(
      (await Lead.find({ organizationId: req.orgId, threadId: { $exists: true, $ne: null } })
        .select('threadId')
        .lean()).map((l: any) => l.threadId)
    );

    let syncedCount = 0;
    const errors: string[] = [];
    const MAX_SYNC_PER_RUN = 20;

    if ((await getLeadIntakeMode(req.orgId)) !== 'off') {
      let processed = 0;
      for (const message of [...messages].reverse()) {
        if (processed >= 50) break;
        try {
          const details: any = await withRetry(() => gmail.users.messages.get({ userId: 'me', id: message.id!, format: 'full' }));
          processed++;
          const rawBody = extractGmailText(details.data);
          if (!rawBody) continue;
          const result = await processGmailMessageThroughIntake({
            organizationId: String(req.orgId),
            message: details.data,
            rawBody,
            leadSourceEmail: LEADS_SOURCE_EMAIL,
            systemUserId: userId,
            allowNewInquiry: true,
          });
          if (result.status === 'associated' && result.created) syncedCount++;
        } catch (error: any) {
          const isQuota = error?.code === 403 || error?.code === 429;
          if (isQuota) break;
          console.error(`[CENTRAL-SYNC] Lead intake failed for message ${message.id}:`, error?.message);
          errors.push(`Message ${message.id}: Processing failed`);
        }
      }
      return res.json(
        new ApiResponse(
          200,
          { syncedCount, totalFound: messages.length, errors: errors.length > 0 ? errors : undefined },
          `Sync completed. ${syncedCount} new leads added from ${LEADS_SOURCE_EMAIL}.`,
        ),
      );
    }

    for (const message of messages) {
      if (syncedCount >= MAX_SYNC_PER_RUN) {
        console.log(`[CENTRAL-SYNC] Reached safe limit of ${MAX_SYNC_PER_RUN} per run. Stopping this batch.`);
        break;
      }

      try {
        if (existingThreadIds.has(message.threadId)) continue;
        await sleep(1000);

        let details: any;
        try {
          details = await withRetry(() =>
            gmail.users.messages.get({
              userId: 'me',
              id: message.id!,
              format: 'full',
            })
          );
        } catch (retryError: any) {
          const isQuota = retryError.code === 403 || retryError.code === 429;
          if (isQuota) {
            console.warn(`[CENTRAL-SYNC] Persistent Quota hit. Ending this sync session early with partial results.`);
            break;
          }
          throw retryError;
        }

        const headers = details.data.payload?.headers || [];
        const getHeader = (name: string) =>
          headers.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

        const from = getHeader('from');
        const subject = getHeader('subject');
        const emailMatch = from.match(/<([^>]+)>|([^\s"<>]+@[^\s"<>]+)/);
        const emailAddr = (emailMatch?.[1] || emailMatch?.[2] || '').toLowerCase().trim();
        const senderName = from.replace(/<[^>]*>/g, '').replace(/['"]/g, '').trim() || emailAddr;

        if (emailAddr && !emailAddr.includes(LEADS_SOURCE_EMAIL.toLowerCase())) {
          console.log(`[CENTRAL-SYNC] Skipping unexpected secondary sender in thread: ${emailAddr}`);
          existingThreadIds.add(message.threadId);
          continue;
        }

        let body = '';
        if (details.data.payload?.parts) {
          const textPart = details.data.payload.parts.find((p: any) => p.mimeType === 'text/plain');
          const htmlPart = details.data.payload.parts.find((p: any) => p.mimeType === 'text/html');
          const part = textPart || htmlPart;
          if (part?.body?.data) {
            body = Buffer.from(part.body.data, 'base64').toString('utf-8');
          }
          if (!body) {
            for (const p of details.data.payload.parts) {
              if (p.parts) {
                const nested = p.parts.find((np: any) => np.mimeType === 'text/plain');
                if (nested?.body?.data) {
                  body = Buffer.from(nested.body.data, 'base64').toString('utf-8');
                  break;
                }
              }
            }
          }
        } else if (details.data.payload?.body?.data) {
          body = Buffer.from(details.data.payload.body.data, 'base64').toString('utf-8');
        }

        const parsed = await parseEmailBody(body, subject, from);
        let firstName = '';
        let lastName = '';
        let leadEmail = emailAddr;
        let leadPhone = '';
        let vehicleInfo = { year: '', make: '', model: '' };
        let comments = '';
        let leadSource: string = LEAD_SOURCE.THIRD_PARTY_LEAD;
        let leadSourceProvider: string | undefined;

        if (parsed.adfData) {
          firstName = parsed.adfData.firstName;
          lastName = parsed.adfData.lastName;
          leadEmail = parsed.adfData.email || emailAddr;
          leadPhone = parsed.adfData.phone;
          vehicleInfo = {
            year: parsed.adfData.vehicle.year,
            make: parsed.adfData.vehicle.make,
            model: parsed.adfData.vehicle.model,
          };
          comments = parsed.adfData.comments || (parsed as any).comments || '';
          leadSource = LEAD_SOURCE.THIRD_PARTY_LEAD;
          leadSourceProvider = parsed.adfData.provider || parsed.adfData.vendor || undefined;
        } else {
          const nameParts = senderName.split(' ').filter((p: string) => p.length > 0);
          firstName = nameParts[0] || emailAddr.split('@')[0];
          lastName = nameParts.slice(1).join(' ') || '';
          // FIX: plain-text (non-ADF) lead emails can still carry the
          // customer's message — recovered by extractPlainTextInquiry.
          comments = (parsed as any).comments || '';
          leadSource = LEAD_SOURCE.EMAIL_INQUIRY;
        }

        const vehicleContext = parsed.adfData
          ? await resolveLeadStore(req.orgId, parsed.adfData.vehicle).catch(() => null)
          : null;

        const newLead = new Lead({
          organizationId: req.orgId,
          createdBy: userId,
          firstName,
          lastName,
          email: leadEmail,
          identityEmailExcluded: !parsed.adfData?.email,
          phone: leadPhone,
          senderName,
          senderEmail: LEADS_SOURCE_EMAIL,
          subject,
          body: body.substring(0, 2000),
          parsedContent: parsed.parsedContent,
          channel: parsed.channel,
          threadId: details.data.threadId,
          messageId: message.id,
          source: leadSource,
          sourceProvider: leadSourceProvider,
          vehicleId: vehicleContext?.vehicleId,
          location: vehicleContext?.location,
          status: 'New',
          isRead: false,
          centralIngestion: true,
          vehicle: vehicleInfo,
          comments,
          address: postalAddressLine(parsed.adfData?.rawFields),
          followUp: {
            lastCustomerActivityAt: new Date(),
            reminderCount: 0,
            reminderHistory: [],
          },
        });

        try {
          await newLead.save();

          triggerAiReplyForNewInquiry(req.orgId, newLead, newLead.phone, newLead.comments).catch((err) => {
            console.error('[CENTRAL-SYNC] triggerAiReplyForNewInquiry failed:', err);
          });
          triggerAiEmailReplyForNewInquiry(req.orgId, newLead, newLead.comments).catch((err) => {
            console.error('[CENTRAL-SYNC] triggerAiEmailReplyForNewInquiry failed:', err);
          });

          // ✨ AUTO-SYNC: Immediately add to customer database

          existingThreadIds.add(details.data.threadId);
          syncedCount++;
          console.log(`[CENTRAL-SYNC] Created lead: ${firstName} ${lastName} [${parsed.channel}] — ${leadEmail}`);

          const io = getSocketIO();
          if (io) {
            io.to(crmStaffRoom(String(req.orgId))).emit('lead:new', newLead);
          }

          await activityService.createActivity({
            userId: userId,
            organizationId: req.orgId || 'global',
            type: 'other',
            title: 'Lead Synced from Gmail',
            description: `Lead ${firstName} ${lastName} synced from DealersCloud filter`,
            metadata: { leadId: newLead._id.toString(), threadId: details.data.threadId }
          });

          logger.info({ leadId: newLead._id, threadId: details.data.threadId }, 'Lead synced via Gmail');
        } catch (saveError: any) {
          if (saveError.code === 11000) {
            console.log(`[CENTRAL-SYNC] Skipping already synced lead (Duplicate Key): ${message.id}`);
            existingThreadIds.add(message.threadId);
            continue;
          }
          throw saveError;
        }

      } catch (error: any) {
        console.error(`[CENTRAL-SYNC] Error processing message ${message.id}:`, error.message);
        errors.push(`Message ${message.id}: Processing failed`);
      }
    }

    res.json(
      new ApiResponse(
        200,
        { syncedCount, totalFound: messages.length, errors: errors.length > 0 ? errors : undefined },
        `Sync completed. ${syncedCount} new leads added from ${LEADS_SOURCE_EMAIL}.`
      )
    );
  } catch (error: any) {
    console.error('[CENTRAL-SYNC] Unhandled error:', error);
    throw error;
  }
});

export const syncGmailInquiries = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  console.log('[SYNC] Legacy syncGmailInquiries called — redirecting to centralized sync');
  return syncCentralGmail(req, res, next);
});

export const getCentralSyncStatus = asyncHandler(async (req: Request, res: Response) => {
  const config = await OrgLeadConfig.findOne({ organizationId: req.orgId, isActive: true });
  const connected = !!(config && config.gmailConnected && config.refreshToken);
  const email = connected ? config.gmailAddress : null;

  res.json(
    new ApiResponse(
      200,
      {
        connected,
        email,
        leadsSourceEmail: LEADS_SOURCE_EMAIL,
        mode: connected ? 'organization' : 'unconfigured',
      },
      connected ? 'Lead ingestion active' : 'Not configured'
    )
  );
});

export const setAppointmentForLead = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { date, time, notes, locationOrVehicle, type, notifyCustomer, customerMessagesOff } = req.body;
  const user = req.user || req.crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');

  const userId = user._id;
  const orgId = req.orgId;

  const crmUser = await CrmUser.exists({ _id: userId });
  if (crmUser) {
    const isConnected = await googleCalendarService.isCrmUserCalendarConnected(userId.toString());
    if (!isConnected) {
      throw new ApiError(401, 'Google Calendar is not connected. Please go to Settings to link your account before scheduling lead appointments.');
    }
  }

  const lead = await Lead.findOne({ _id: id, organizationId: orgId });
  if (!lead) {
    throw new ApiError(404, 'Lead not found');
  }

  const startTime = new Date(date);
  const [hours, minutes] = time.split(':');
  startTime.setHours(parseInt(hours), parseInt(minutes), 0, 0);

  const endTime = new Date(startTime);
  endTime.setHours(startTime.getHours() + 1);

  const appointmentData = {
    title: `Appointment: ${lead.firstName} ${lead.lastName || ''}`,
    description: notes || `Lead Appointment for ${lead.firstName}`,
    startTime,
    endTime,
    location: locationOrVehicle || '',
    type: type || 'in-person',
    entryType: 'appointment' as const,
    participants: [userId.toString()],
    leadId: lead._id.toString(),
    customerBooking: {
      isCustomerBooking: true,
      firstName: lead.firstName,
      lastName: lead.lastName || '',
      email: lead.email || '',
      phone: lead.phone || '',
    },
    ...(notifyCustomer === false || customerMessagesOff === true ? { notifyCustomer: false, customerMessagesOff: true } : {}),
    ...(notifyCustomer === true ? { notifyCustomer: true } : {}),
  };

  const appointment = await appointmentService.createAppointment(
    userId.toString(),
    orgId as string,
    appointmentData,
    { staffBooking: true },
  );

  const appointmentInfo = {
    date: new Date(date),
    time,
    notes: notes || '',
    location: locationOrVehicle || '',
  };
  const historyEntry = statusHistoryEntry(lead.status, 'Appointment Set', userId);
  const scheduledLead =
    (!isContactRestrictedStatus(lead.status)
      ? await Lead.findOneAndUpdate(
          { _id: lead._id, organizationId: orgId, status: { $in: [lead.status, 'Appointment Set'] }, 'combinedInto.leadId': { $exists: false } },
          {
            $set: { status: 'Appointment Set', appointment: appointmentInfo },
            ...(historyEntry ? { $push: { statusHistory: historyEntry } } : {}),
          },
          { new: true },
        )
      : null)
    || (await Lead.findOneAndUpdate(
      { _id: lead._id, organizationId: orgId },
      { $set: { appointment: appointmentInfo } },
      { new: true },
    ))
    || lead;

  await activityService.createActivity({
    userId: userId.toString(),
    organizationId: orgId || 'global',
    type: 'other',
    title: 'Appointment Set for Lead',
    description: `Scheduled ${lead.firstName}'s appointment for ${date} at ${time}`,
    metadata: { leadId: lead._id.toString(), appointmentId: appointment._id, date, time }
  });

  const io = getSocketIO();
  if (io) {
    io.to(crmStaffRoom(String(orgId))).emit('lead:update', scheduledLead);
  }

  res.json(new ApiResponse(200, { lead: scheduledLead, appointment }, 'Appointment scheduled and synced successfully'));
});

export async function fetchGmailThreadMessages(orgId: string, threadId: string | undefined | null, excludeMessageId?: string | null): Promise<any[]> {
  if (isLocalUiAcceptanceMode()) return [];
  if (!threadId) return [];

  const config = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true });
  const oauth2Client = await getCentralOAuth2Client(orgId);
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

  let threadMessages: any[];
  let ownAddress = config?.gmailAddress;
  try {
    const threadData = await withRetry(() => gmail.users.threads.get({
      userId: 'me',
      id: threadId,
      format: 'full',
    }));
    threadMessages = threadData.data.messages || [];
  } catch (error) {
    if (!isMissingGmailThread(error)) throw error;
    const previous = await readPreviousMailboxThread(orgId, threadId);
    if (!previous) return [];
    threadMessages = previous.messages;
    ownAddress = previous.gmailAddress;
  }

  return threadMessages
    .filter((msg: any) => msg.id !== excludeMessageId)
    .map((msg: any) => {
      const hdrs = msg.payload?.headers || [];
      const getHeader = (name: string) =>
        hdrs.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

      const from = getHeader('from');
      const email = from.match(/([^\s<]+@[^\s>]+)/)?.[0] || '';
      const sender = from.replace(/<[^>]*>/g, '').trim() || email;

      let body = '';
      if (msg.payload?.parts) {
        const textPart = msg.payload.parts.find((p: any) => p.mimeType === 'text/plain');
        if (textPart?.body?.data) {
          body = Buffer.from(textPart.body.data, 'base64').toString('utf-8');
        }
      } else if (msg.payload?.body?.data) {
        body = Buffer.from(msg.payload.body.data, 'base64').toString('utf-8');
      }
      if (!body) body = extractGmailText(msg);

      const isOwn = ownAddress === email;

      return {
        id: msg.id,
        _id: msg.id,
        messageId: msg.id,
        sender,
        senderName: sender,
        senderEmail: email,
        message: body,
        body,
        direction: isOwn ? 'outbound' : 'inbound',
        timestamp: new Date(parseInt(msg.internalDate || Date.now())),
        createdAt: new Date(parseInt(msg.internalDate || Date.now())),
        isOwn,
      };
    });
}

export const getThreadMessages = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = req.user || req.crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');

  const lead = await Lead.findOne({ _id: id, organizationId: req.orgId });
  if (!lead) {
    return res.status(404).json(new ApiResponse(404, null, 'Lead not found'));
  }
  // FIX: a lead with no Gmail thread yet is a normal state (ADF/web leads
  // before the first reply) — return an empty thread instead of a 404.
  if (!lead.threadId) {
    return res.json(new ApiResponse(200, { messages: [] }, 'No email thread yet'));
  }

  if (isLocalUiAcceptanceMode()) {
    return res.json(new ApiResponse(200, { messages: [] }, '[LOCAL_UI_ACCEPTANCE_MODE] Live Gmail thread fetch blocked'));
  }

  try {
    const threadCacheKey = `lead:thread:${id}`;
    const cachedThread = await cacheService.get(threadCacheKey);
    if (cachedThread) {
      return res.json(new ApiResponse(200, cachedThread, 'Thread messages fetched (Cached)'));
    }

    const messages = await readLeadEmailThreads(lead, async (threadId: string) =>
      withoutOtherLeadsEmails(String(req.orgId), String(lead._id), threadId, await fetchGmailThreadMessages(req.orgId as string, threadId, lead.messageId)));

    // FIX: was 1800s (30 min) — customer replies took up to half an hour to
    // appear while the UI polls every 15s. 45s keeps Gmail quota safe and
    // messages fresh.
    await cacheService.set(threadCacheKey, { messages }, 45);
    res.json(new ApiResponse(200, { messages }, 'Thread messages fetched'));
  } catch (error: any) {
    if (error.message?.includes('connect your email leads') || error.message?.includes('configuration not found')) {
      return res.json(new ApiResponse(200, { messages: [] }, 'Centralized sync not configured'));
    }
    console.error('[THREAD] Error fetching thread messages:', error);
    res.status(400).json(new ApiResponse(400, null, 'Failed to fetch thread messages'));
  }
});

export default {
  receiveADF,
  getAllLeads,
  updateLeadContact,
  updateLeadDetails,
  updateLead,
  createInquiry,
  markAsRead,
  markAsPending,
  addLeadNote,
  replyToInquiry,
  bulkReplyToInquiries,
  syncCentralGmail,
  syncGmailInquiries,
  setAppointmentForLead,
  getThreadMessages,
  getCentralSyncStatus,
};
