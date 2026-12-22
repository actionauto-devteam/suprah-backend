import mongoose from 'mongoose';
import { google } from 'googleapis';
import Lead from '../models/lead.model';
import LeadInquiry from '../models/LeadInquiry.model';
import OrgLeadConfig from '../models/OrgLeadConfig.model';
import SmsOptOut from '../models/SmsOptOut.model';
import WebChatSession from '../models/WebChatSession.model';
import WebChatMessage from '../models/WebChatMessage.model';
import { CallLog, CommunicationMessage, Conversation } from '../models/communication.model';
import { CallRecording } from '../models/CallRecording.model';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { SAME_REQUEST_WINDOW_MS, inquiryHasText, inquiryTextAddsNothing, isSameRequest } from '../utils/inquiryKeys';
import { ApiError } from '../utils/ApiError';
import { cacheService } from './cache.service';
import { describeSmsFailure } from '../utils/smsFailure';
import { readableSmsErrorDetail } from '../utils/telnyxDeliveryErrors';
import { customerNumberOf, dealershipNumberOf, isLiveCall } from '../utils/callActivity';
import { extractGmailText, gmailAttachmentNames, gmailHeader, stripQuotedReply } from '../utils/gmailMessageParser';
import { isLocalUiAcceptanceMode } from '../utils/aiOutboundSafety';
import { normalizeIdentityEmail, normalizeIdentityPhone } from '../utils/contactIdentity';
import { withRetry } from '../utils/withRetry';
import { loadLeadAssociationInputs } from './leadLifecycle.service';
import { decideLeadIntake } from './leadIntakeDecision';
import { getLeadIntakeMode } from './leadIntakeControl.service';
import { describeWebchatContactPolicy } from './contactRestriction.service';
import { combineInfoForLead } from './leadDuplicateCombine.service';
import { AI_AGENT_FALLBACK_LABEL, resolveAiAgentIdentity } from '../utils/aiAgentIdentity';
import { isMissingGmailThread, leadEmailThreadIds } from '../utils/gmailThread';
import { readPreviousMailboxThread } from './previousMailbox.service';
import { readableEmailText } from '../utils/readableEmailText';

export type ConversationChannel = 'sms' | 'email' | 'webchat' | 'call' | 'note' | 'inquiry';
export type DeliveryCode = 'sending' | 'sent' | 'delivered' | 'failed' | 'unconfirmed' | 'received';

export interface ConversationItem {
  id: string;
  kind: 'message' | 'call' | 'note' | 'inquiry';
  channel: ConversationChannel;
  direction?: 'inbound' | 'outbound';
  occurredAt: string;
  body: string;
  subject?: string;
  author: { name: string; kind: 'customer' | 'staff' | 'ai' | 'system'; userId?: string | null };
  status?: { code: DeliveryCode; label: string; failureMessage?: string; errorDetail?: string };
  call?: {
    id: string;
    status: string;
    label: string;
    outcome?: string | null;
    live: boolean;
    durationSec?: number | null;
    answeredBy?: string | null;
    placedBy?: string | null;
    number?: string | null;
    customerNumber?: string | null;
    lineLabel?: string | null;
    selectedOption?: string | null;
    startedAt?: string | null;
    answeredAt?: string | null;
    endedAt?: string | null;
    recording?: { id: string; state: string; employeeId: string | null; kind: 'call' | 'voicemail'; listenerIds: string[]; openToAllStaff: boolean; summaryReady: boolean } | null;
  };
  inquiry?: { isOriginal: boolean; kind: string; source?: string | null; sourceProvider?: string | null; channel?: string | null; vehicle?: Record<string, unknown> | null };
  attachments?: string[];
  media?: Array<{ index: number; name: string; contentType: string; size: number; kind: 'image' | 'file' }>;
  messageId?: string;
  sourceLeadId?: string;
  note?: { authorType?: string; milestone?: boolean; kind?: string; combined?: boolean };
}

const DELIVERY_LABELS: Record<DeliveryCode, string> = {
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Failed',
  unconfirmed: "Couldn't confirm delivery",
  received: 'Received',
};

const deliveryStatus = (code: DeliveryCode, extra: Partial<NonNullable<ConversationItem['status']>> = {}) => ({ code, label: DELIVERY_LABELS[code], ...extra });

export function smsDeliveryStatus(message: { direction?: string; status?: string; errorDetail?: string | null }) {
  if (message.direction === 'inbound') return deliveryStatus('received');
  switch (message.status) {
    case 'queued':
      return deliveryStatus('sending');
    case 'delivered':
      return deliveryStatus('delivered');
    case 'failed': {
      const failure = message.errorDetail ? describeSmsFailure(message.errorDetail) : null;
      return deliveryStatus('failed', {
        failureMessage: failure?.friendlyMessage || 'This message could not be delivered',
        errorDetail: readableSmsErrorDetail(message.errorDetail)?.slice(0, 300),
      });
    }
    case 'pending_reconciliation':
      return deliveryStatus('unconfirmed');
    default:
      return deliveryStatus('sent');
  }
}

const CALL_LABELS: Record<string, string> = {
  ivr: 'In the phone menu',
  ringing: 'Ringing',
  answering: 'Connecting',
  'in-progress': 'In progress',
  completed: 'Answered',
  missed: 'Missed',
  failed: 'Failed',
  canceled: 'Ended before answer',
};

const OUTBOUND_OUTCOME_LABELS: Record<string, string> = {
  'no-answer': 'No answer',
  busy: 'Busy',
  rejected: 'Declined',
  'bad-number': 'Number not reachable',
  'rep-ended': 'Ended before answer',
};

const callLabel = (call: any): string => {
  if (call.direction === 'outbound' && !call.answeredAt && OUTBOUND_OUTCOME_LABELS[call.outcome]) return OUTBOUND_OUTCOME_LABELS[call.outcome];
  return call.status === 'missed' && call.abandonedAt ? 'Missed (caller hung up)' : CALL_LABELS[call.status] || call.status;
};

const AI_ACTOR = 'ai-agent';
const SYSTEM_ACTORS = ['system', 'system-webchat-ack'];
const OLD_AUTOMATIC_NAME = 'Suprah AI';

function authorFor(sentBy: any, customerName: string, inbound: boolean, agentName = AI_AGENT_FALLBACK_LABEL) {
  if (inbound) return { name: customerName, kind: 'customer' as const };
  const userId = sentBy?.userId ? String(sentBy.userId) : null;
  if (userId === AI_ACTOR) return { name: sentBy?.name || 'AI Agent', kind: 'ai' as const, userId };
  if (userId && SYSTEM_ACTORS.includes(userId)) return { name: sentBy?.name === OLD_AUTOMATIC_NAME ? agentName : sentBy?.name || 'Automatic message', kind: 'system' as const, userId };
  return { name: sentBy?.name || 'Team member', kind: 'staff' as const, userId };
}

const toIso = (value: unknown) => {
  const date = new Date(value as any);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
};

const orgIdsOf = (organizationId: string) => ({ $in: [organizationId, new mongoose.Types.ObjectId(organizationId)] });

export interface EmailEntry {
  gmailId: string;
  direction: 'inbound' | 'outbound';
  from: string;
  fromName: string;
  subject: string;
  body: string;
  occurredAt: string;
  attachments: string[];
}

export function personNameOf(fromName: unknown): string {
  const name = String(fromName || '').trim();
  if (!name || name.includes('@') || /=\?[^?]+\?[bq]\?/i.test(name)) return '';
  return name;
}

export function parseGmailThreadMessages(messages: any[], ownAddresses: string[]): EmailEntry[] {
  const own = new Set(ownAddresses.map((address) => normalizeIdentityEmail(address)).filter(Boolean) as string[]);
  return (messages || []).map((message: any) => {
    const fromHeader = gmailHeader(message, 'from');
    const fromAddress = normalizeIdentityEmail(fromHeader.match(/<([^<>]+)>/)?.[1] || fromHeader) || '';
    const fromName = fromHeader.replace(/<[^>]*>/g, '').replace(/"/g, '').trim() || fromAddress;
    const outbound = (message.labelIds || []).includes('SENT') || (fromAddress ? own.has(fromAddress) : false);
    const text = extractGmailText(message);
    return {
      gmailId: String(message.id),
      direction: outbound ? 'outbound' : 'inbound',
      from: fromAddress,
      fromName,
      subject: gmailHeader(message, 'subject'),
      body: stripQuotedReply(text),
      occurredAt: toIso(Number(message.internalDate) || Date.now()),
      attachments: gmailAttachmentNames(message),
    };
  });
}

async function loadEmailThread(organizationId: string, leadId: string, threadId: string): Promise<EmailEntry[]> {
  if (isLocalUiAcceptanceMode()) return [];
  const cacheKey = `lead:conversation-email:${leadId}:${threadId}`;
  const cached = await cacheService.get(cacheKey).catch(() => null);
  if (cached) return cached as EmailEntry[];
  const { getCentralOAuth2Client } = await import('../controllers/lead.controller');
  const [config, oauth2Client] = await Promise.all([
    OrgLeadConfig.findOne({ organizationId, isActive: true }).select('gmailAddress').lean(),
    getCentralOAuth2Client(organizationId),
  ]);
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
  let messages: any[];
  let ownAddress = config?.gmailAddress || '';
  try {
    const thread: any = await withRetry(() => gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' }));
    messages = thread.data.messages || [];
  } catch (error) {
    if (!isMissingGmailThread(error)) throw error;
    const previous = await readPreviousMailboxThread(organizationId, threadId);
    if (!previous) throw error;
    messages = previous.messages;
    ownAddress = previous.gmailAddress;
  }
  const entries = parseGmailThreadMessages(messages, [ownAddress, config?.gmailAddress || ''].filter(Boolean));
  await cacheService.set(cacheKey, entries, 45).catch(() => undefined);
  return entries;
}

export async function withoutOtherLeadsEmails<T extends { id?: string; messageId?: string }>(
  organizationId: string,
  leadId: string,
  threadId: string,
  messages: T[],
): Promise<T[]> {
  if ((await getLeadIntakeMode(organizationId).catch(() => 'paused')) === 'off') return messages;
  const foreign = await LeadInquiry.find({
    organizationId,
    'sourceIds.gmailThreadId': threadId,
    $or: [{ 'association.leadId': { $ne: new mongoose.Types.ObjectId(leadId) } }, { 'association.state': { $in: ['received', 'pending_review'] } }],
  }).select('sourceIds.gmailMessageId').lean();
  const hidden = new Set(foreign.map((entry: any) => entry.sourceIds?.gmailMessageId).filter(Boolean));
  return hidden.size ? messages.filter((message) => !hidden.has(String(message.id || message.messageId || ''))) : messages;
}

export async function loadLeadEmails(organizationId: string, leadId: string): Promise<{ emails: EmailEntry[]; originalMessageId: string; failed: boolean }> {
  const lead: any = await Lead.findOne({ _id: leadId, organizationId }).select('threadId previousThreadIds messageId').lean();
  const threadIds = lead ? leadEmailThreadIds(lead) : [];
  const originalMessageId = String(lead?.messageId || '');
  if (!threadIds.length) return { emails: [], originalMessageId, failed: false };
  let failed = false;
  const [loaded, foreign] = await Promise.all([
    Promise.all(threadIds.map((threadId) => loadEmailThread(organizationId, leadId, threadId).catch(() => {
      failed = true;
      return [] as EmailEntry[];
    }))).then((threads) => threads.flat()),
    LeadInquiry.find({
      organizationId,
      'sourceIds.gmailThreadId': { $in: threadIds },
      $or: [{ 'association.leadId': { $ne: new mongoose.Types.ObjectId(leadId) } }, { 'association.state': { $in: ['received', 'pending_review'] } }],
    }).select('sourceIds.gmailMessageId').lean().catch(() => {
      failed = true;
      return [] as any[];
    }),
  ]);
  const hidden = new Set((foreign as any[]).map((entry) => entry.sourceIds?.gmailMessageId).filter(Boolean));
  const seen = new Set<string>();
  const emails = loaded.filter((email) => {
    if (hidden.has(email.gmailId) || seen.has(email.gmailId)) return false;
    seen.add(email.gmailId);
    return true;
  });
  return { emails, originalMessageId, failed };
}

export async function clearLeadConversationEmailCache(leadId: unknown, threadId: unknown): Promise<void> {
  if (!leadId || !threadId) return;
  try {
    await cacheService.del(`lead:conversation-email:${leadId}:${threadId}`);
  } catch {
    return;
  }
}

interface Cursor { occurredAt: string; id: string }

function decodeCursor(value?: string | null): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    if (typeof parsed?.occurredAt === 'string' && typeof parsed?.id === 'string') return parsed;
  } catch {
    return null;
  }
  return null;
}

const encodeCursor = (item: ConversationItem) => Buffer.from(JSON.stringify({ occurredAt: item.occurredAt, id: item.id })).toString('base64url');

const isOlder = (item: ConversationItem, cursor: Cursor | null) =>
  !cursor || item.occurredAt < cursor.occurredAt || (item.occurredAt === cursor.occurredAt && item.id < cursor.id);

const newestFirst = (a: ConversationItem, b: ConversationItem) =>
  a.occurredAt === b.occurredAt ? (a.id < b.id ? 1 : -1) : a.occurredAt < b.occurredAt ? 1 : -1;

const LEAD_FIELDS = 'firstName lastName email phone status channel source sourceProvider subject comments parsedContent createdAt notes threadId previousThreadIds sourceInquiryId intakeIdentity identityEmailExcluded customerId aiPausedAt aiPausedBy aiAutoPausedUntil vehicle combinedInto';

function leadName(lead: any) {
  return [lead?.firstName, lead?.lastName].filter(Boolean).join(' ').trim() || lead?.email || lead?.phone || 'Customer';
}

export const MERGED_LEAD_LIMIT = 50;
const MERGED_LEAD_FIELDS = 'createdAt comments subject source sourceProvider channel vehicle sourceInquiryId notes threadId previousThreadIds combinedInto';

export async function leadsMergedInto(organizationId: string, leadId: unknown, max = MERGED_LEAD_LIMIT): Promise<any[]> {
  if (!mongoose.isValidObjectId(String(leadId))) return [];
  const found: any[] = [];
  const seen = new Set<string>([String(leadId)]);
  let parents = [new mongoose.Types.ObjectId(String(leadId))];
  while (parents.length && found.length < max) {
    const rows: any[] = await Lead.find({
      organizationId,
      'combinedInto.leadId': { $exists: true, $in: parents },
      'combinedInto.via': { $ne: 'link' },
    })
      .select(MERGED_LEAD_FIELDS)
      .sort({ createdAt: -1, _id: -1 })
      .limit(max - found.length)
      .lean();
    parents = [];
    for (const row of rows) {
      const id = String(row._id);
      if (seen.has(id)) continue;
      seen.add(id);
      found.push(row);
      parents.push(row._id);
    }
  }
  return found;
}

const sameInquiryWindow = (a: unknown, b: unknown) =>
  Math.abs(new Date(a as any).getTime() - new Date(b as any).getTime()) <= SAME_REQUEST_WINDOW_MS;

export async function loadConversationItems(
  organizationId: string,
  lead: any,
  options: { before?: string | null; limit?: number; mergedLeads?: any[] } = {},
) {
  const limit = Math.min(200, Math.max(1, options.limit || 100));
  const cursor = decodeCursor(options.before);
  const cursorDate = cursor ? new Date(cursor.occurredAt) : null;
  const leadId = String(lead._id);
  const merged = Array.isArray(options.mergedLeads) ? options.mergedLeads.filter((entry) => entry?._id && String(entry._id) !== leadId) : [];
  const leadObjectIds = [lead._id, ...merged.map((entry) => entry._id)].map((id) => new mongoose.Types.ObjectId(String(id)));
  const leadMatch = merged.length ? { $in: leadObjectIds } : leadId;
  const customerName = leadName(lead);
  const orgIds = orgIdsOf(organizationId);
  const unavailableSources: string[] = [];
  const safe = async <T>(name: string, load: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load();
    } catch {
      unavailableSources.push(name);
      return fallback;
    }
  };
  const timeFilter = cursorDate ? { $lte: cursorDate } : undefined;
  const fetchLimit = limit + 1;
  const threadOwners = new Map<string, string>();
  for (const source of [lead, ...merged]) {
    for (const threadId of leadEmailThreadIds(source)) {
      if (!threadOwners.has(threadId)) threadOwners.set(threadId, String(source._id));
    }
  }
  const emailThreadIds = [...threadOwners.keys()];
  const emailOwners = new Map<string, string>();

  const [sms, calls, chats, inquiries, emails, foreignGmail, agent] = await Promise.all([
    safe('sms', () => CommunicationMessage.find({ orgId: orgIds, leadId: leadMatch, ...(timeFilter ? { createdAt: timeFilter } : {}) })
      .sort({ createdAt: -1, _id: -1 }).limit(fetchLimit).lean(), [] as any[]),
    safe('call', () => CallLog.find({ orgId: orgIds, leadId: leadMatch, ...(timeFilter ? { createdAt: timeFilter } : {}) })
      .sort({ createdAt: -1, _id: -1 }).limit(fetchLimit).lean(), [] as any[]),
    safe('webchat', () => WebChatMessage.find({ organizationId, leadId: leadMatch, aiDispatchPending: { $ne: true }, ...(timeFilter ? { createdAt: timeFilter } : {}) })
      .sort({ createdAt: -1, _id: -1 }).limit(fetchLimit).lean(), [] as any[]),
    safe('inquiry', () => LeadInquiry.find({ organizationId, 'association.leadId': leadMatch, 'association.state': 'associated' })
      .select('kind source sourceProvider channel subject comments vehicle receivedAt sourceIds contact')
      .sort({ receivedAt: -1 }).limit(200).lean(), [] as any[]),
    emailThreadIds.length
      ? safe('email', async () => (await Promise.all(emailThreadIds.map((threadId) => {
          const owner = threadOwners.get(threadId) || leadId;
          return loadEmailThread(organizationId, owner, threadId)
            .then((entries) => {
              for (const entry of entries) if (!emailOwners.has(entry.gmailId)) emailOwners.set(entry.gmailId, owner);
              return entries;
            })
            .catch((error) => {
              unavailableSources.push(isMissingGmailThread(error) ? 'email_not_in_mailbox' : 'email');
              return [] as EmailEntry[];
            });
        }))).flat(), [] as EmailEntry[])
      : Promise.resolve([] as EmailEntry[]),
    emailThreadIds.length
      ? safe('email', () => LeadInquiry.find({
          organizationId,
          'sourceIds.gmailThreadId': { $in: emailThreadIds },
          $or: [
            { 'association.leadId': merged.length ? { $nin: leadObjectIds } : { $ne: new mongoose.Types.ObjectId(leadId) } },
            { 'association.state': { $in: ['received', 'pending_review'] } },
          ],
        }).select('sourceIds.gmailMessageId association').lean(), [] as any[])
      : Promise.resolve([] as any[]),
    resolveAiAgentIdentity(organizationId),
  ]);

  const recordings: any[] = (calls as any[]).length
    ? await safe('call', () => CallRecording.find({
        organizationId,
        callLogId: { $in: (calls as any[]).map((call) => call._id) },
        startedAt: { $ne: null },
        state: { $nin: ['deleted', 'deleting'] },
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      }).select('callLogId state employeeId kind listenerIds openToAllStaff summaryAt summaryError').lean(), [] as any[])
    : [];
  const recordingByCall = new Map(recordings.map((recording) => [String(recording.callLogId), recording]));

  const items: ConversationItem[] = [];
  const chatTexts = new Set((chats as any[]).filter((chat) => chat.direction === 'inbound').map((chat) => String(chat.body || '').trim()));
  for (const message of sms as any[]) {
    const inbound = message.direction === 'inbound';
    if (inbound && message.origin === 'inquiry' && chatTexts.has(String(message.body || '').trim())) continue;
    items.push({
      id: `sms:${message._id}`,
      kind: 'message',
      channel: 'sms',
      direction: inbound ? 'inbound' : 'outbound',
      occurredAt: toIso(message.createdAt),
      body: message.body || '',
      author: authorFor(message.sentBy, customerName, inbound, agent.displayName),
      status: smsDeliveryStatus(message),
      messageId: String(message._id),
      ...(message.leadId && String(message.leadId) !== leadId ? { sourceLeadId: String(message.leadId) } : {}),
      ...(Array.isArray(message.media) && message.media.length
        ? { media: message.media.map((item: any, index: number) => ({ index, name: String(item.name || ''), contentType: String(item.contentType || ''), size: Number(item.size) || 0, kind: item.kind === 'image' ? 'image' as const : 'file' as const })) }
        : {}),
    });
  }
  for (const call of calls as any[]) {
    const recording = recordingByCall.get(String(call._id));
    const live = isLiveCall(call);
    items.push({
      id: `call:${call._id}`,
      kind: 'call',
      channel: 'call',
      direction: call.direction === 'outbound' ? 'outbound' : 'inbound',
      occurredAt: toIso(call.startedAt || call.createdAt),
      body: call.direction === 'outbound' ? 'Outgoing call' : 'Incoming call',
      author: call.direction === 'outbound'
        ? authorFor(call.placedBy, customerName, false)
        : { name: customerName, kind: 'customer' },
      call: {
        id: String(call._id),
        status: call.status,
        label: callLabel(call),
        outcome: call.direction === 'outbound' ? call.outcome || null : null,
        live,
        durationSec: call.durationSec ?? null,
        answeredBy: call.answeredBy?.name || null,
        placedBy: call.placedBy?.name || null,
        number: dealershipNumberOf(call),
        customerNumber: customerNumberOf(call),
        lineLabel: call.lineLabel || null,
        selectedOption: call.routing?.selectedLabel || null,
        startedAt: call.startedAt ? toIso(call.startedAt) : null,
        answeredAt: call.answeredAt ? toIso(call.answeredAt) : null,
        endedAt: call.endedAt ? toIso(call.endedAt) : null,
        recording: recording ? { id: String(recording._id), state: recording.state, employeeId: recording.employeeId ? String(recording.employeeId) : null, kind: recording.kind === 'voicemail' ? 'voicemail' : 'call', listenerIds: (recording.listenerIds || []).map(String), openToAllStaff: Boolean(recording.openToAllStaff), summaryReady: Boolean(recording.summaryAt || recording.summaryError) } : null,
      },
    });
  }
  for (const chat of chats as any[]) {
    const inbound = chat.direction === 'inbound';
    items.push({
      id: `webchat:${chat._id}`,
      kind: 'message',
      channel: 'webchat',
      direction: inbound ? 'inbound' : 'outbound',
      occurredAt: toIso(chat.createdAt),
      body: chat.body || '',
      author: authorFor(chat.sentBy, customerName, inbound, agent.displayName),
      status: deliveryStatus(inbound ? 'received' : 'sent'),
      messageId: String(chat._id),
      ...(chat.leadId && String(chat.leadId) !== leadId ? { sourceLeadId: String(chat.leadId) } : {}),
    });
  }

  const foreignIds = new Set((foreignGmail as any[]).map((entry) => entry.sourceIds?.gmailMessageId).filter(Boolean));
  const sentEmails = (emails as EmailEntry[]).filter((email) => email.direction === 'outbound');
  const senderIds = new Map<string, string>();
  const senderNames = new Map<string, string>();
  if (sentEmails.length) {
    const sentByLead = new Map<string, EmailEntry[]>();
    for (const email of sentEmails) {
      const owner = emailOwners.get(email.gmailId) || leadId;
      sentByLead.set(owner, [...(sentByLead.get(owner) || []), email]);
    }
    await import('./leadHandling.service')
      .then(async ({ emailReplySenders }) => {
        for (const [owner, list] of sentByLead) {
          const names = await emailReplySenders(organizationId, owner, list, senderIds);
          names.forEach((name, gmailId) => senderNames.set(gmailId, name));
        }
      })
      .catch(() => undefined);
  }
  const threadIds = new Set<string>();
  for (const email of emails as EmailEntry[]) {
    threadIds.add(email.gmailId);
    if (foreignIds.has(email.gmailId)) continue;
    if (cursorDate && new Date(email.occurredAt) > cursorDate) continue;
    items.push({
      id: `email:${email.gmailId}`,
      kind: 'message',
      channel: 'email',
      direction: email.direction,
      occurredAt: email.occurredAt,
      body: email.body,
      subject: email.subject || undefined,
      author: email.direction === 'inbound'
        ? { name: email.fromName || customerName, kind: 'customer' }
        : { name: senderNames.get(email.gmailId) || personNameOf(email.fromName) || email.fromName || 'Your dealership', kind: 'staff', userId: senderIds.get(email.gmailId) || null },
      status: deliveryStatus(email.direction === 'inbound' ? 'received' : 'sent'),
      attachments: email.attachments.length ? email.attachments : undefined,
      messageId: email.gmailId,
    });
  }

  let hasOriginal = false;
  const inboundShown = items
    .filter((item) => item.kind === 'message' && item.direction === 'inbound')
    .map((item) => ({ at: new Date(item.occurredAt).getTime(), body: item.body, channel: item.channel }));
  const shownNear = (text: string, at: number, channels?: string[]) => inboundShown.some((message) =>
    (!channels || channels.includes(message.channel))
    && Math.abs(message.at - at) <= SAME_REQUEST_WINDOW_MS
    && inquiryHasText(text)
    && inquiryTextAddsNothing(message.body, text));
  const shownRequests: any[] = [];
  if (merged.length) {
    const mainOriginal = (inquiries as any[]).find((inquiry) => String(inquiry._id) === String(lead.sourceInquiryId || ''));
    shownRequests.push(mainOriginal || { comments: lead.comments, vehicle: lead.vehicle, receivedAt: lead.createdAt });
  }
  const inquiriesOldestFirst = [...(inquiries as any[])].sort((a, b) => new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime());
  for (const inquiry of inquiriesOldestFirst) {
    if (['sms', 'call'].includes(inquiry.kind)) continue;
    const gmailId = inquiry.sourceIds?.gmailMessageId;
    const receivedAtMs = new Date(inquiry.receivedAt).getTime();
    if (inquiry.kind === 'email_reply') {
      if (gmailId && threadIds.has(gmailId)) continue;
      const replyText = stripQuotedReply(String(inquiry.comments || ''));
      if (shownNear(replyText, receivedAtMs, ['email'])) continue;
      inboundShown.push({ at: receivedAtMs, body: replyText, channel: 'email' });
      items.push({
        id: `email:inquiry:${inquiry._id}`,
        kind: 'message',
        channel: 'email',
        direction: 'inbound',
        occurredAt: toIso(inquiry.receivedAt),
        body: stripQuotedReply(String(inquiry.comments || '')),
        subject: inquiry.subject || undefined,
        author: { name: customerName, kind: 'customer' },
        status: deliveryStatus('received'),
      });
      continue;
    }
    const isOriginal = String(inquiry._id) === String(lead.sourceInquiryId || '');
    if (isOriginal) hasOriginal = true;
    const comments = String(inquiry.comments || '');
    const repeatOfShown = !isOriginal && shownRequests.some((earlier) =>
      Math.abs(new Date(earlier.receivedAt).getTime() - receivedAtMs) <= SAME_REQUEST_WINDOW_MS && isSameRequest(earlier, inquiry));
    shownRequests.push(inquiry);
    if (repeatOfShown) continue;
    const shownAsMessage = !isOriginal && (
      (inquiry.kind === 'webchat_session' && chatTexts.has(comments.trim()))
      || shownNear(comments, receivedAtMs)
    );
    items.push({
      id: `inquiry:${inquiry._id}`,
      kind: 'inquiry',
      channel: 'inquiry',
      direction: 'inbound',
      occurredAt: toIso(inquiry.receivedAt),
      body: shownAsMessage ? '' : comments,
      subject: inquiry.subject || undefined,
      author: { name: customerName, kind: 'customer' },
      inquiry: {
        isOriginal,
        kind: inquiry.kind,
        source: inquiry.source || null,
        sourceProvider: inquiry.sourceProvider || null,
        channel: inquiry.channel || null,
        vehicle: inquiry.vehicle || null,
      },
    });
  }
  const leadComments = String(lead.comments || '').trim();
  const leadCreatedAt = new Date(lead.createdAt).getTime();
  const originalAlreadyStored = Boolean(leadComments) && items.some((item) =>
    item.kind === 'message'
    && item.direction === 'inbound'
    && (item.channel === 'sms' || item.channel === 'webchat')
    && item.body.trim() === leadComments
    && Math.abs(new Date(item.occurredAt).getTime() - leadCreatedAt) <= 10 * 60 * 1000);
  if (!hasOriginal && !originalAlreadyStored) {
    items.push({
      id: `inquiry:lead:${leadId}`,
      kind: 'inquiry',
      channel: 'inquiry',
      direction: 'inbound',
      occurredAt: toIso(lead.createdAt),
      body: String(lead.comments || ''),
      subject: lead.subject || undefined,
      author: { name: customerName, kind: 'customer' },
      inquiry: {
        isOriginal: true,
        kind: 'original',
        source: lead.source || null,
        sourceProvider: lead.sourceProvider || null,
        channel: lead.channel || null,
        vehicle: lead.vehicle || null,
      },
    });
  }

  const loadedInquiryIds = new Set((inquiries as any[]).map((inquiry) => String(inquiry._id)));
  for (const source of merged) {
    if (source.sourceInquiryId && loadedInquiryIds.has(String(source.sourceInquiryId))) continue;
    const comments = String(source.comments || '');
    const createdAtMs = new Date(source.createdAt).getTime();
    const alreadyStored = Boolean(comments.trim()) && items.some((item) =>
      item.kind === 'message'
      && item.direction === 'inbound'
      && (item.channel === 'sms' || item.channel === 'webchat')
      && item.body.trim() === comments.trim()
      && Math.abs(new Date(item.occurredAt).getTime() - createdAtMs) <= 10 * 60 * 1000);
    if (alreadyStored) continue;
    const request = { comments, vehicle: source.vehicle, receivedAt: source.createdAt };
    if (shownRequests.some((earlier) => sameInquiryWindow(earlier.receivedAt, source.createdAt) && isSameRequest(earlier, request))) continue;
    shownRequests.push(request);
    items.push({
      id: `inquiry:lead:${source._id}`,
      kind: 'inquiry',
      channel: 'inquiry',
      direction: 'inbound',
      occurredAt: toIso(source.createdAt),
      body: shownNear(comments, createdAtMs) ? '' : comments,
      subject: source.subject || undefined,
      author: { name: customerName, kind: 'customer' },
      inquiry: {
        isOriginal: false,
        kind: 'original',
        source: source.source || null,
        sourceProvider: source.sourceProvider || null,
        channel: source.channel || null,
        vehicle: source.vehicle || null,
      },
    });
  }

  for (const source of [lead, ...merged]) {
    const sourceId = String(source._id);
    const combined = sourceId !== leadId;
    (Array.isArray(source.notes) ? source.notes : []).forEach((note: any, index: number) => {
      items.push({
        id: `note:${note._id || `${sourceId}-${index}`}`,
        kind: 'note',
        channel: 'note',
        occurredAt: toIso(note.createdAt),
        body: note.text || '',
        author: { name: note.authorName || 'Team member', kind: note.authorType === 'ai' ? 'ai' : 'staff' },
        note: {
          authorType: note.authorType || 'user',
          milestone: Boolean(note.milestone),
          ...(note.noteKind ? { kind: note.noteKind } : {}),
          ...(combined ? { combined: true } : {}),
        },
      });
    });
  }

  const listedIds = new Set<string>();
  const listed = merged.length ? items.filter((item) => !listedIds.has(item.id) && Boolean(listedIds.add(item.id))) : items;
  const ordered = listed.filter((item) => isOlder(item, cursor)).sort(newestFirst);
  const page = ordered.slice(0, limit);
  await Promise.all(page.map(async (item: any) => {
    if (item.channel === 'email' || item.kind === 'inquiry') item.body = await readableEmailText(item.body);
  }));
  const sourceFull = [sms, calls, chats].some((list) => (list as any[]).length > limit);
  const hasMore = ordered.length > limit || sourceFull;
  return {
    items: page.reverse(),
    nextCursor: hasMore && page.length ? encodeCursor(page[0]) : null,
    unavailableSources: [...new Set(unavailableSources)],
  };
}

async function sameCustomerLeadIds(organizationId: string, lead: any) {
  if (lead.intakeIdentity === 'unverified') return { available: false as const, reason: 'unverified' };
  if (!lead.phone && !lead.email) return { available: false as const, reason: 'no_contact' };
  const inputs = await loadLeadAssociationInputs({
    organizationId,
    phone: lead.phone,
    email: lead.email,
    emailExcluded: lead.identityEmailExcluded,
  });
  if (!inputs.lookupComplete) return { available: false as const, reason: 'lookup_incomplete' };
  if (inputs.identity.status === 'ambiguous') return { available: false as const, reason: 'identity_ambiguous' };
  const decision = decideLeadIntake({ ...inputs, policy: 'associate' });
  const same = new Set([...decision.candidateLeadIds, ...decision.previousLeadIds].map(String));
  same.delete(String(lead._id));
  const phoneShared = inputs.candidates.some((candidate) =>
    candidate.leadId !== String(lead._id) && !same.has(candidate.leadId) && candidate.matchedBy.includes('phone'));
  return { available: true as const, leadIds: [...same], phoneSafe: !phoneShared };
}

async function unlinkedPhoneRecords(organizationId: string, phone: string | null | undefined) {
  const normalized = normalizeIdentityPhone(phone);
  if (!normalized) return { messages: [] as any[], calls: [] as any[] };
  const orgIds = orgIdsOf(organizationId);
  const conversations = await Conversation.find({ orgId: orgIds, customerPhone: normalized }).select('_id').lean();
  const conversationIds = conversations.map((conversation: any) => conversation._id);
  const unowned = { $or: [{ leadId: null }, { leadId: { $exists: false } }] };
  const [messages, calls] = await Promise.all([
    conversationIds.length
      ? CommunicationMessage.find({ orgId: orgIds, conversationId: { $in: conversationIds }, ...unowned }).sort({ createdAt: -1 }).limit(200).lean()
      : Promise.resolve([] as any[]),
    CallLog.find({ orgId: orgIds, ...unowned, $and: [{ $or: [{ from: normalized }, { to: normalized }] }] }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  return { messages, calls };
}

async function leadsCombinedInto(organizationId: string, leadId: unknown): Promise<string[]> {
  const rows: any[] = await Lead.find({ organizationId, 'combinedInto.leadId': leadId, 'combinedInto.via': { $ne: 'link' } })
    .select('_id')
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();
  return rows.map((row) => String(row._id));
}

export async function listEarlierConversations(organizationId: string, lead: any, options: { combinedInline?: boolean } = {}) {
  const [same, combinedIds] = await Promise.all([
    sameCustomerLeadIds(organizationId, lead),
    options.combinedInline ? Promise.resolve([] as string[]) : leadsCombinedInto(organizationId, lead._id),
  ]);
  if (!same.available && !combinedIds.length) return { available: false, reason: same.reason, leads: [], unlinkedCount: 0 };
  const earlierIds = [...new Set([...combinedIds, ...(same.available ? same.leadIds : [])])];
  const combinedFilter = options.combinedInline ? { 'combinedInto.leadId': { $exists: false } } : { 'combinedInto.via': { $ne: 'link' } };
  const leads = earlierIds.length
    ? await Lead.find({ _id: { $in: earlierIds }, organizationId, ...combinedFilter }).select('firstName lastName status source channel createdAt updatedAt combinedInto').sort({ createdAt: -1 }).limit(10).lean()
    : [];
  let unlinkedCount = 0;
  if (same.available && same.phoneSafe && lead.phone) {
    const unlinked = await unlinkedPhoneRecords(organizationId, lead.phone);
    unlinkedCount = unlinked.messages.length + unlinked.calls.length;
  }
  return {
    available: true,
    reason: null,
    unlinkedCount,
    leads: leads.map((entry: any) => ({
      _id: String(entry._id),
      name: leadName(entry),
      status: entry.status,
      source: entry.source || null,
      channel: entry.channel || null,
      createdAt: entry.createdAt,
      closed: LIFECYCLE_TERMINAL_STATUSES.includes(entry.status),
      combined: Boolean(entry.combinedInto?.leadId),
      previousStatus: entry.combinedInto?.previousStatus || null,
    })),
  };
}

export async function channelStateFor(organizationId: string, lead: any) {
  const phone = normalizeIdentityPhone(lead.phone);
  const [conversation, optOut, session] = await Promise.all([
    phone ? Conversation.findOne({ orgId: orgIdsOf(organizationId), customerPhone: phone }).select('_id leadId aiPausedAt aiPausedBy aiAutoPausedUntil').lean() : Promise.resolve(null),
    phone ? SmsOptOut.findOne({ organizationId, phone, optedOut: true }).select('_id').lean() : Promise.resolve(null),
    WebChatSession.findOne({ leadId: lead._id, organizationId }).sort({ createdAt: -1 })
      .select('_id organizationId leadId visitorPhone visitorEmail aiPausedAt aiPausedBy aiAutoPausedUntil').lean(),
  ]);
  const ownsConversation = conversation && String((conversation as any).leadId || '') === String(lead._id);
  const contactPolicy = session ? await describeWebchatContactPolicy(session as any).catch(() => null) : null;
  return {
    sms: {
      conversationId: conversation ? String((conversation as any)._id) : null,
      ownsConversation: Boolean(ownsConversation),
      aiPausedAt: ownsConversation ? (conversation as any).aiPausedAt || null : null,
      aiPausedBy: ownsConversation ? (conversation as any).aiPausedBy || null : null,
      aiAutoPausedUntil: ownsConversation ? (conversation as any).aiAutoPausedUntil || null : null,
      optedOut: Boolean(optOut),
    },
    webchat: session
      ? {
          sessionId: String((session as any)._id),
          aiPausedAt: (session as any).aiPausedAt || null,
          aiPausedBy: (session as any).aiPausedBy || null,
          aiAutoPausedUntil: (session as any).aiAutoPausedUntil || null,
          contactPolicy,
        }
      : null,
    email: {
      aiPausedAt: lead.aiPausedAt || null,
      aiPausedBy: lead.aiPausedBy || null,
      aiAutoPausedUntil: lead.aiAutoPausedUntil || null,
    },
  };
}

async function loadLead(organizationId: string, leadId: string) {
  if (!mongoose.isValidObjectId(leadId) || !mongoose.isValidObjectId(organizationId)) throw new ApiError(404, 'Lead not found');
  const lead: any = await Lead.findOne({ _id: leadId, organizationId }).select(LEAD_FIELDS).lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  return lead;
}

export async function buildLeadConversation(
  organizationId: string,
  leadId: string,
  options: { before?: string | null; limit?: number; includeCombined?: boolean } = {},
) {
  const lead = await loadLead(organizationId, leadId);
  const includeCombined = options.includeCombined === true;
  let mergedUnavailable = false;
  const mergedLeads = includeCombined
    ? await leadsMergedInto(organizationId, lead._id).catch(() => {
        mergedUnavailable = true;
        return [] as any[];
      })
    : [];
  const [page, earlier, channelState, intakeMode, combine] = await Promise.all([
    loadConversationItems(organizationId, lead, { before: options.before, limit: options.limit, mergedLeads }),
    options.before
      ? Promise.resolve(null)
      : listEarlierConversations(organizationId, lead, { combinedInline: includeCombined }).catch(() => ({ available: false, reason: 'unavailable', leads: [], unlinkedCount: 0 })),
    channelStateFor(organizationId, lead).catch(() => null),
    getLeadIntakeMode(organizationId).catch(() => 'off' as const),
    options.before ? Promise.resolve(null) : combineInfoForLead(organizationId, lead).catch(() => null),
  ]);
  const closed = LIFECYCLE_TERMINAL_STATUSES.includes(lead.status);
  return {
    lead: {
      _id: String(lead._id),
      name: leadName(lead),
      status: lead.status,
      channel: lead.channel || null,
      closed,
      unverified: lead.intakeIdentity === 'unverified',
    },
    composer: {
      closed,
      blocked: closed && intakeMode !== 'off' && lead.status !== 'Do Not Contact',
      intakeMode,
    },
    items: page.items,
    nextCursor: page.nextCursor,
    unavailableSources: mergedUnavailable ? [...page.unavailableSources, 'combined'] : page.unavailableSources,
    earlier,
    channelState,
    combine,
  };
}

export async function getEarlierConversation(organizationId: string, leadId: string, earlierId: string) {
  const lead = await loadLead(organizationId, leadId);
  const [same, combinedIds] = await Promise.all([sameCustomerLeadIds(organizationId, lead), leadsCombinedInto(organizationId, lead._id)]);
  if (!same.available && !combinedIds.length) throw new ApiError(404, 'Earlier conversations are not available for this lead');
  if (earlierId === 'unlinked') {
    if (!same.available || !same.phoneSafe || !lead.phone) throw new ApiError(404, 'No earlier messages for this number');
    const [{ messages, calls }, agent] = await Promise.all([unlinkedPhoneRecords(organizationId, lead.phone), resolveAiAgentIdentity(organizationId)]);
    const customerName = leadName(lead);
    const items: ConversationItem[] = [
      ...messages.map((message: any) => ({
        id: `sms:${message._id}`,
        kind: 'message' as const,
        channel: 'sms' as const,
        direction: message.direction === 'inbound' ? 'inbound' as const : 'outbound' as const,
        occurredAt: toIso(message.createdAt),
        body: message.body || '',
        author: authorFor(message.sentBy, customerName, message.direction === 'inbound', agent.displayName),
        status: smsDeliveryStatus(message),
      })),
      ...calls.map((call: any) => ({
        id: `call:${call._id}`,
        kind: 'call' as const,
        channel: 'call' as const,
        direction: call.direction === 'outbound' ? 'outbound' as const : 'inbound' as const,
        occurredAt: toIso(call.startedAt || call.createdAt),
        body: call.direction === 'outbound' ? 'Outgoing call' : 'Incoming call',
        author: { name: customerName, kind: 'customer' as const },
        call: { id: String(call._id), status: call.status, label: callLabel(call), live: false, durationSec: call.durationSec ?? null, answeredBy: call.answeredBy?.name || null },
      })),
    ].sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : 1));
    return { lead: null, items };
  }
  const allowed = combinedIds.includes(String(earlierId)) || (same.available && same.leadIds.includes(String(earlierId)));
  if (!allowed) throw new ApiError(404, 'Earlier conversation not found');
  const earlierLead = await loadLead(organizationId, earlierId);
  const mergedLeads = (await leadsMergedInto(organizationId, earlierLead._id).catch(() => [] as any[]))
    .filter((entry) => String(entry._id) !== String(lead._id));
  const page = await loadConversationItems(organizationId, earlierLead, { limit: 200, mergedLeads });
  return {
    lead: { _id: String(earlierLead._id), name: leadName(earlierLead), status: earlierLead.status },
    items: page.items,
    unavailableSources: page.unavailableSources,
  };
}
