import mongoose from 'mongoose';
import ContentReport, {
  REPORT_REASONS,
  REPORT_STATUSES,
  REPORT_SURFACES,
  type ReportReason,
  type ReportStatus,
  type ReportSurface,
} from '../models/ContentReport.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import DispatchChatMessage from '../models/DispatchChatMessage.model';
import DispatchChatThread from '../models/DispatchChatThread.model';
import DispatchChannel from '../models/DispatchChannel.model';
import DispatchChannelMessage from '../models/DispatchChannelMessage.model';
import ShipmentChatMessage from '../models/ShipmentChatMessage.model';
import ShipmentChatThread from '../models/ShipmentChatThread.model';
import WebChatMessage from '../models/WebChatMessage.model';
import WebChatSession from '../models/WebChatSession.model';
import ShopAssistantChat from '../models/ShopAssistantChat.model';
import SupraLeoChat from '../models/SupraLeoChat.model';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';
import type { SafetyActor } from './appSafetyActor.service';
import { actorIdSet } from './appSafetyActor.service';
import { notifyReportCreated } from './contentReportNotify.service';

export interface ReportInput {
  surface: string;
  conversationId?: string;
  messageId: string;
  reason: string;
  details?: string;
  targetKind?: string;
  content?: string;
}

interface LoadedTarget {
  organizationId: string;
  conversationId?: string | null;
  body: string;
  senderId?: string | null;
  senderName?: string | null;
  createdAt?: Date | null;
  isAi: boolean;
  clientSupplied?: boolean;
  reportedUserId?: string | null;
  reportedCrmUserId?: string | null;
  reportedLabel?: string | null;
}

function assertSurface(surface: string): ReportSurface {
  if (!(REPORT_SURFACES as readonly string[]).includes(surface)) {
    throw safetyError(400, 'Unknown chat surface.', APP_SAFETY_ERROR.VALIDATION);
  }
  return surface as ReportSurface;
}

function assertReason(reason: string): ReportReason {
  if (!(REPORT_REASONS as readonly string[]).includes(reason)) {
    throw safetyError(400, 'Choose a valid report reason.', APP_SAFETY_ERROR.VALIDATION);
  }
  return reason as ReportReason;
}

function idIn(list: unknown[], id: string): boolean {
  return (list || []).map(String).includes(id);
}

function definedIds(...ids: unknown[]): string[] {
  return [...new Set(ids.filter((id) => id != null && String(id) !== '' && String(id) !== 'undefined').map(String))];
}

function isClientAiReply(surface: ReportSurface, input: ReportInput): boolean {
  return (surface === 'supra_leo' || surface === 'shop_assistant')
    && input.targetKind === 'ai_reply'
    && String(input.messageId || '').startsWith('client-');
}

function clientAiTarget(actor: SafetyActor, surface: ReportSurface, input: ReportInput): LoadedTarget {
  const content = String(input.content || '').trim();
  if (!content) throw safetyError(400, 'content is required for an unsaved AI reply.', APP_SAFETY_ERROR.VALIDATION);
  if (!/^client-[A-Za-z0-9._:-]{1,120}$/.test(String(input.messageId))) {
    throw safetyError(400, 'Invalid client message id.', APP_SAFETY_ERROR.VALIDATION);
  }
  return {
    organizationId: actor.organizationId,
    conversationId: input.conversationId || null,
    body: content.slice(0, 4000),
    senderName: surface === 'supra_leo' ? 'SupraLeo' : 'Shop assistant',
    isAi: true,
    clientSupplied: true,
    reportedLabel: surface === 'supra_leo' ? 'SupraLeo' : 'Shop assistant',
  };
}

async function loadSupraSpaceTarget(actor: SafetyActor, input: ReportInput, supportOnly: boolean): Promise<LoadedTarget> {
  if (!mongoose.isValidObjectId(input.messageId)) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  const message = await SupraSpaceMessage.findById(input.messageId).lean();
  if (!message || message.isDeleted) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation) throw safetyError(404, 'Conversation not found.', APP_SAFETY_ERROR.NOT_FOUND);

  const concernType = (conversation as any).metadata?.type;
  if (supportOnly && concernType !== 'customer_concern' && concernType !== 'customer_call') {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }

  const viewerIds = actorIdSet(actor);
  const isMember = viewerIds.some((id) => idIn(conversation.members as any, id));
  const customerUserId = String((conversation as any).metadata?.customerUserId || '');
  const isCustomer = Boolean(actor.userId && customerUserId && customerUserId === actor.userId);
  if (!isMember && !isCustomer && !actor.isAdmin) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }

  const senderId = message.sender ? String(message.sender) : (message as any).metadata?.customerUserId || null;
  return {
    organizationId: actor.organizationId,
    conversationId: String(conversation._id),
    body: String(message.content || ''),
    senderId,
    senderName: (message as any).metadata?.customerName || null,
    createdAt: message.createdAt,
    isAi: Boolean((conversation as any).grokEnabled && (message as any).metadata?.source === 'agent'),
    reportedCrmUserId: message.sender ? String(message.sender) : null,
    reportedUserId: (message as any).metadata?.customerUserId || null,
    reportedLabel: (message as any).metadata?.crmUserName || (message as any).metadata?.customerName || null,
  };
}

async function loadDispatchChatTarget(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  if (!actor.userId) throw safetyError(403, 'Sign in with your main account to report this chat.', APP_SAFETY_ERROR.FORBIDDEN);
  if (!mongoose.isValidObjectId(input.messageId)) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const message = await DispatchChatMessage.findById(input.messageId).lean();
  if (!message || String(message.organizationId) !== actor.organizationId) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  const thread = message.threadId ? await DispatchChatThread.findById(message.threadId).lean() : null;
  const participantIds = definedIds(
    message.driverId,
    message.dispatcherId,
    thread ? (thread as any).driverId : null,
    thread ? (thread as any).dispatcherId : null,
  );
  if (!participantIds.includes(actor.userId) && !actor.isAdmin) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }
  return {
    organizationId: actor.organizationId,
    conversationId: message.threadId ? String(message.threadId) : input.conversationId || null,
    body: String(message.content || ''),
    senderId: String(message.senderId),
    createdAt: message.createdAt,
    isAi: false,
    reportedUserId: String(message.senderId),
  };
}

async function loadDispatchChannelTarget(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  if (!actor.userId) throw safetyError(403, 'Sign in with your main account to report this chat.', APP_SAFETY_ERROR.FORBIDDEN);
  if (!mongoose.isValidObjectId(input.messageId)) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const message = await DispatchChannelMessage.findById(input.messageId).lean();
  if (!message) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const channel = await DispatchChannel.findById(message.channelId).lean();
  if (!channel || String((channel as any).organizationId) !== actor.organizationId) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  const members = ((channel as any).members || []).map((m: any) => String(m.userId || m));
  if (!members.includes(actor.userId) && !actor.isAdmin) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }
  return {
    organizationId: actor.organizationId,
    conversationId: String(message.channelId),
    body: String(message.content || ''),
    senderId: String(message.senderId),
    createdAt: message.createdAt,
    isAi: false,
    reportedUserId: String(message.senderId),
  };
}

async function loadShipmentChatTarget(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  if (!actor.userId) throw safetyError(403, 'Sign in to report this chat.', APP_SAFETY_ERROR.FORBIDDEN);
  if (!mongoose.isValidObjectId(input.messageId)) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const message = await ShipmentChatMessage.findById(input.messageId).lean();
  if (!message || String(message.organizationId) !== actor.organizationId) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  const thread = await ShipmentChatThread.findById(message.threadId).lean();
  if (!thread) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const participants = definedIds((thread as any).customerId, (thread as any).staffId);
  if (!participants.includes(actor.userId) && !actor.isAdmin) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }
  return {
    organizationId: actor.organizationId,
    conversationId: String(message.threadId),
    body: String(message.content || ''),
    senderId: String(message.senderId),
    createdAt: message.createdAt,
    isAi: false,
    reportedUserId: String(message.senderId),
  };
}

async function loadWebchatTargetForActor(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  if (!mongoose.isValidObjectId(input.messageId)) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const message = await WebChatMessage.findById(input.messageId).lean();
  if (!message || String(message.organizationId) !== actor.organizationId) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  if (actor.role !== 'staff' && !actor.isAdmin) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }
  const isAi = message.direction === 'outbound' && !message.sentBy?.userId;
  return {
    organizationId: actor.organizationId,
    conversationId: String(message.sessionId),
    body: String(message.body || ''),
    senderId: message.sentBy?.userId || null,
    senderName: message.sentBy?.name || (isAi ? 'AI assistant' : 'Visitor'),
    createdAt: message.createdAt,
    isAi: message.direction === 'outbound' && (!message.sentBy?.userId || /ai|alex|assistant/i.test(String(message.sentBy?.name || ''))),
    reportedUserId: message.sentBy?.userId || null,
    reportedLabel: message.sentBy?.name || null,
  };
}

async function loadShopAssistantTarget(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  const clauses: Record<string, unknown>[] = [];
  if (actor.userId) clauses.push({ userId: actor.userId });
  if (input.conversationId) {
    const owned: Record<string, unknown> = { sessionId: input.conversationId };
    if (actor.userId) owned.$or = [{ userId: actor.userId }, { userId: null }];
    else throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
    clauses.push(owned);
  }
  if (!clauses.length) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const chat = await ShopAssistantChat.findOne(clauses.length === 1 ? clauses[0] : { $or: clauses }).lean();
  if (!chat) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  if (actor.userId && (chat as any).userId && String((chat as any).userId) !== actor.userId) {
    throw safetyError(403, 'You cannot report a message you cannot see.', APP_SAFETY_ERROR.FORBIDDEN);
  }
  const messages = ((chat as any).messages || []) as any[];
  const match = messages.find((m, index) => String(m._id || index) === String(input.messageId) || String(index) === String(input.messageId));
  if (!match) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  return {
    organizationId: actor.organizationId,
    conversationId: String((chat as any).sessionId || chat._id),
    body: String(match.content || ''),
    senderName: match.role === 'assistant' ? 'Shop assistant' : actor.label || null,
    createdAt: match.createdAt || null,
    isAi: match.role === 'assistant',
    reportedLabel: match.role === 'assistant' ? 'Shop assistant' : actor.label || null,
  };
}

async function loadSupraLeoTarget(actor: SafetyActor, input: ReportInput): Promise<LoadedTarget> {
  const ownerIds = definedIds(actor.crmUserId, actor.userId);
  if (!ownerIds.length) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const filter: Record<string, unknown> = {
    organizationId: actor.organizationId,
    userId: { $in: ownerIds },
  };
  if (input.conversationId) {
    if (!mongoose.isValidObjectId(input.conversationId)) {
      throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
    }
    filter._id = input.conversationId;
  }
  const chat = await SupraLeoChat.findOne(filter).lean();
  if (!chat) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  const messages = ((chat as any).messages || []) as any[];
  const match = messages.find((m, index) => String(m._id || index) === String(input.messageId) || String(index) === String(input.messageId));
  if (!match) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  return {
    organizationId: actor.organizationId,
    conversationId: String(chat._id),
    body: String(match.content || ''),
    senderName: match.role === 'assistant' ? 'SupraLeo' : actor.label || null,
    createdAt: match.createdAt || null,
    isAi: match.role === 'assistant',
    reportedLabel: match.role === 'assistant' ? 'SupraLeo' : actor.label || null,
  };
}

async function loadTarget(actor: SafetyActor, surface: ReportSurface, input: ReportInput): Promise<LoadedTarget> {
  switch (surface) {
    case 'supraspace':
      return loadSupraSpaceTarget(actor, input, false);
    case 'support_chat':
      return loadSupraSpaceTarget(actor, input, true);
    case 'dispatch_chat':
      return loadDispatchChatTarget(actor, input);
    case 'dispatch_channel':
      return loadDispatchChannelTarget(actor, input);
    case 'shipment_chat':
      return loadShipmentChatTarget(actor, input);
    case 'webchat':
      return loadWebchatTargetForActor(actor, input);
    case 'shop_assistant':
      return loadShopAssistantTarget(actor, input);
    case 'supra_leo':
      return loadSupraLeoTarget(actor, input);
    default:
      throw safetyError(400, 'Unknown chat surface.', APP_SAFETY_ERROR.VALIDATION);
  }
}

export async function createAuthenticatedReport(actor: SafetyActor, input: ReportInput) {
  const surface = assertSurface(input.surface);
  const reason = assertReason(input.reason);
  if (!input.messageId) throw safetyError(400, 'messageId is required.', APP_SAFETY_ERROR.VALIDATION);
  const target = isClientAiReply(surface, input)
    ? clientAiTarget(actor, surface, input)
    : await loadTarget(actor, surface, input);
  if (target.organizationId !== actor.organizationId) {
    throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }

  try {
    const report = await ContentReport.create({
      organizationId: actor.organizationId,
      surface,
      conversationId: target.conversationId || input.conversationId || null,
      messageId: String(input.messageId),
      targetKind: target.isAi || input.targetKind === 'ai_reply' ? 'ai_reply' : 'user_message',
      reason,
      details: input.details ? String(input.details).slice(0, 2000) : undefined,
      reporterKind: actor.actorKind,
      reporterId: actor.actorId,
      reporterUserId: actor.userId || null,
      reporterCrmUserId: actor.crmUserId || null,
      reporterRole: actor.role,
      reportedUserId: target.reportedUserId || null,
      reportedCrmUserId: target.reportedCrmUserId || null,
      reportedLabel: target.reportedLabel || null,
      messageSnapshot: {
        body: target.body.slice(0, 4000),
        senderId: target.senderId || null,
        senderName: target.senderName || null,
        createdAt: target.createdAt || null,
        isAi: target.isAi,
        clientSupplied: Boolean(target.clientSupplied),
      },
    });
    const serialized = serializeReport(report.toObject());
    void notifyReportCreated(serialized).catch(() => undefined);
    return serialized;
  } catch (error: any) {
    if (error?.code === 11000) {
      throw safetyError(409, 'You already reported this message.', APP_SAFETY_ERROR.REPORT_DUPLICATE);
    }
    throw error;
  }
}

export async function createWebchatVisitorReport(input: {
  sessionId: string;
  token: string;
  messageId: string;
  reason: string;
  details?: string;
  loadSession: (sessionId: string, token: string) => Promise<any>;
}) {
  const reason = assertReason(input.reason);
  const session = await input.loadSession(input.sessionId, input.token);
  const message = await WebChatMessage.findOne({
    _id: input.messageId,
    sessionId: session._id,
    organizationId: session.organizationId,
  }).lean();
  if (!message) throw safetyError(404, 'Message not found.', APP_SAFETY_ERROR.NOT_FOUND);

  const isAi = message.direction === 'outbound';
  try {
    const report = await ContentReport.create({
      organizationId: String(session.organizationId),
      surface: 'webchat',
      conversationId: String(session._id),
      messageId: String(message._id),
      targetKind: isAi ? 'ai_reply' : 'user_message',
      reason,
      details: input.details ? String(input.details).slice(0, 2000) : undefined,
      reporterKind: 'webchat',
      reporterId: String(session._id),
      reporterRole: 'visitor',
      reportedUserId: message.sentBy?.userId || null,
      reportedLabel: message.sentBy?.name || (isAi ? 'AI assistant' : 'Visitor'),
      messageSnapshot: {
        body: String(message.body || '').slice(0, 4000),
        senderId: message.sentBy?.userId || null,
        senderName: message.sentBy?.name || null,
        createdAt: message.createdAt,
        isAi,
      },
    });
    const serialized = serializeReport(report.toObject());
    void notifyReportCreated(serialized).catch(() => undefined);
    return serialized;
  } catch (error: any) {
    if (error?.code === 11000) {
      throw safetyError(409, 'You already reported this message.', APP_SAFETY_ERROR.REPORT_DUPLICATE);
    }
    throw error;
  }
}

export async function listReports(actor: SafetyActor, query: { status?: string; surface?: string; page?: number; limit?: number }) {
  const filter: Record<string, unknown> = { organizationId: actor.organizationId };
  if (query.status) {
    if (!(REPORT_STATUSES as readonly string[]).includes(query.status)) {
      throw safetyError(400, 'Unknown report status.', APP_SAFETY_ERROR.VALIDATION);
    }
    filter.status = query.status;
  }
  if (query.surface) filter.surface = assertSurface(query.surface);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const [rows, total] = await Promise.all([
    ContentReport.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ContentReport.countDocuments(filter),
  ]);
  return {
    results: rows.map(serializeReport),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
  };
}

export async function resolveReport(actor: SafetyActor, reportId: string, input: { status: string; resolution?: string }) {
  if (!mongoose.isValidObjectId(reportId)) {
    throw safetyError(404, 'Report not found.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  if (input.status !== 'resolved' && input.status !== 'dismissed') {
    throw safetyError(400, 'Resolve a report as resolved or dismissed.', APP_SAFETY_ERROR.VALIDATION);
  }
  const report = await ContentReport.findOne({ _id: reportId, organizationId: actor.organizationId });
  if (!report) throw safetyError(404, 'Report not found.', APP_SAFETY_ERROR.NOT_FOUND);
  report.status = input.status as ReportStatus;
  report.resolution = input.resolution ? String(input.resolution).slice(0, 2000) : null;
  report.resolvedAt = new Date();
  report.resolvedByUserId = actor.userId || null;
  report.resolvedByCrmUserId = actor.crmUserId || null;
  await report.save();
  return serializeReport(report.toObject());
}

function serializeReport(row: any) {
  return {
    id: String(row._id),
    organizationId: row.organizationId,
    surface: row.surface,
    conversationId: row.conversationId || null,
    messageId: row.messageId,
    targetKind: row.targetKind,
    reason: row.reason,
    details: row.details || null,
    status: row.status,
    reporterRole: row.reporterRole,
    reportedUserId: row.reportedUserId || null,
    reportedCrmUserId: row.reportedCrmUserId || null,
    reportedLabel: row.reportedLabel || null,
    messageSnapshot: row.messageSnapshot,
    resolution: row.resolution || null,
    resolvedAt: row.resolvedAt || null,
    createdAt: row.createdAt,
  };
}

export async function loadWebchatSessionByToken(sessionId: string, token: string) {
  if (!mongoose.isValidObjectId(sessionId) || !token) {
    throw safetyError(404, 'Chat session expired.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  const crypto = await import('crypto');
  const session = await WebChatSession.findById(sessionId).select('+tokenHash');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  if (!session || session.tokenHash !== hash) {
    throw safetyError(404, 'Chat session expired.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  return session;
}
