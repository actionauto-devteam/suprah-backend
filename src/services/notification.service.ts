import Notification from '../models/Notification.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import { NotificationCategory } from '../models/Notification.model';
import { NOTIFICATION_TYPES } from '../constants/notificationTypes';
import { ApiError } from '../utils/ApiError';
import { emitToCrmUser, emitToUser } from '../utils/socketEmitter';
import UnifiedPushService from './unifiedPush.service';
import logger from '../utils/logger';
import { createHash } from 'crypto';
import { Types } from 'mongoose';

interface CreateNotificationParams {
  userId: string;
  organizationId: string;
  type: string;
  title: string;
  message: string;
  metadata?: any;
  dedupeKey?: string;
  groupWindowMinutes?: number;
  idempotencyKey?: string;
  /** Await device delivery and retry it when an idempotent row already exists. */
  ensurePushDelivery?: boolean;
}

const formatOccurrenceTime = (date: Date) =>
  date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

const VALID_NOTIFICATION_TYPES = NOTIFICATION_TYPES;

const TYPE_CATEGORY_MAP: Record<string, NotificationCategory> = {
  quote_created: 'transportation', quote_updated: 'transportation', quote_deleted: 'transportation',
  quote_converted: 'transportation', quote_accepted: 'transportation',
  shipment_created: 'transportation', shipment_updated: 'transportation', shipment_deleted: 'transportation',
  shipment_status_changed: 'transportation', shipment_assigned: 'transportation',
  shipment_picked_up: 'transportation', shipment_delivered: 'transportation', proof_of_delivery: 'transportation',
  shipment_arrived_at_pickup: 'transportation', shipment_arrived_at_delivery: 'transportation',
  proof_submitted: 'transportation', delivery_confirmed: 'transportation',
  driver_request: 'transportation', driver_request_approved: 'transportation',
  driver_request_rejected: 'transportation', driver_assigned: 'transportation',
  load_accepted: 'transportation', load_amendment_acknowledged: 'transportation',
  load_amendment_required: 'transportation', load_picked_up: 'transportation',
  load_in_transit: 'transportation', load_delivered: 'transportation',
  load_details_changed: 'transportation',
  driver_payout: 'transportation',
  driver_document_verified: 'transportation', driver_document_rejected: 'transportation',
  driver_document_expiring: 'transportation',
  driver_profile_approved: 'transportation',
  new_load_available: 'transportation', new_load_check_first: 'transportation',
  new_load_unavailable: 'transportation',

  vehicle_added: 'inventory', vehicle_updated: 'inventory', vehicle_sold: 'inventory',
  vehicle_status_changed: 'inventory', inventory_sync: 'inventory', new_inventory_alert: 'inventory',

  appointment_created: 'appointments', appointment_updated: 'appointments',
  appointment_cancelled: 'appointments', appointment_reminder: 'appointments', guest_response: 'appointments',
  appointment_confirmed_via_sms: 'appointments', appointment_reschedule_requested: 'appointments',
  appointment_reschedule_preference_received: 'appointments',

  new_lead: 'crm', lead_assigned: 'crm', lead_status_changed: 'crm', lead_new_inquiry: 'crm', lead_inquiry_review: 'crm', crm_message: 'crm',
  deal_desk_mention: 'crm',
  crm_task_assigned: 'crm', crm_task_due: 'crm', crm_biometric: 'crm', crm_timeproof: 'crm',
  reminder: 'crm', location_share_requested: 'crm',
  employee_document_assigned: 'crm', employee_document_reminder: 'crm',
  employee_document_submitted: 'crm', employee_document_completed: 'crm',
  employee_document_manager_approval: 'crm', employee_onboarding_checklist: 'crm',
  aftermarket_inquiry: 'crm', aftermarket_invoice: 'crm', aftermarket_order: 'crm',
  customer_call_requested: 'crm', sms_opt_out: 'crm', vehicle_reengagement_blocked: 'crm',
  ai_agent_handoff_needed: 'crm',
  ai_technical_failures_alert: 'crm',
  lead_note_mention: 'crm',
  // Sent to website accounts, where the bell leaves out the 'crm' category.
  one_room_mention: 'team', one_room_prep: 'appointments', one_room_ready: 'appointments', one_room_payment: 'wallet',
  missed_call: 'crm',
  lead_message: 'crm',
  lead_rep_replied: 'crm',
  lead_split_deal: 'crm',
  automation_alert: 'crm',
  suprah_meet_invited: 'crm', suprah_meet_reminder: 'crm', suprah_meet_live: 'crm',
  deal_desk_ready: 'crm', deal_desk_options: 'crm', deal_desk_missing_info: 'crm',
  // Vehicle sold, turn cars and customer pick are saved as CRM notices; reading one now clears CRM, not System (2026-12-30).
  deal_desk_vehicle_sold: 'crm', deal_desk_turn_cars: 'crm', deal_desk_customer_pick: 'crm',

  feed_mention_post: 'feeds', feed_mention_comment: 'feeds', feed_comment_on_post: 'feeds', feed_announcement: 'feeds',

  pm_task_assigned: 'projectManagement', pm_task_comment: 'projectManagement', pm_task_status: 'projectManagement',
  pm_task_updated: 'projectManagement', pm_group_added: 'projectManagement', pm_task_mention: 'projectManagement',
  pm_task_deadline: 'projectManagement',

  calendar_event_reminder: 'calendar', calendar_event_today: 'calendar', calendar_event_assigned: 'calendar',

  driver_location_update: 'driverTracker', driver_tracker_geofence_alert: 'driverTracker',
  driver_tracker_offline_alert: 'driverTracker', driver_tracker_place_visit: 'driverTracker',
  driver_dispatch_alert: 'driverTracker', driver_dispatch_message: 'driverTracker',
  dispatch_channel: 'driverTracker',
  driver_status_request: 'driverTracker', driver_status_request_approved: 'driverTracker',
  driver_status_request_rejected: 'driverTracker', driver_status_request_completed: 'driverTracker',
  driver_emergency_request: 'driverTracker',

  payment_received: 'wallet', payment_pending: 'wallet', payment_failed: 'wallet', payment_request: 'wallet', payment_refunded: 'wallet',
  payout_processed: 'wallet', wallet_low_balance: 'wallet', wallet_payout_failed: 'wallet',

  team_invite_sent: 'team', team_member_joined: 'team', team_member_left: 'team', role_changed: 'team',
  board_note_posted: 'team', absence_requested: 'team', absence_approved: 'team', absence_rejected: 'team', ping: 'team',
  time_off_requested: 'team', time_off_approved: 'team', time_off_denied: 'team', time_off_canceled: 'team',
  eotm_winner_announced: 'team',

  password_changed: 'account', email_changed: 'account', profile_updated: 'account', login_alert: 'account',

  referral_joined: 'referrals', referral_rewarded: 'referrals',

  system_announcement: 'system', message_received: 'system', general: 'system',

  admin_broadcast: 'adminBroadcasts',
  admin_system_alert: 'adminSystemAlerts',
  admin_staff_activity: 'adminStaffActivity',
  admin_security_audit: 'adminSecurityAudit',
  dealership_inquiry: 'adminSystemAlerts',

  agent_idle: 'adminStaffActivity',
  agent_idle_escalation: 'adminStaffActivity',
  agent_idle_stage2: 'adminStaffActivity',
  agent_idle_stage3: 'adminStaffActivity',
  agent_screen_recording_missing: 'adminStaffActivity',
};

const SECURITY_CRITICAL_TYPES = new Set([
  'password_changed',
  'login_alert',
  'driver_dispatch_alert',
  'driver_emergency_request',
]);

const CATEGORY_PUSH_LABELS: Record<NotificationCategory, string> = {
  transportation: 'Transportation', inventory: 'Inventory', appointments: 'Appointments',
  crm: 'CRM', feeds: 'Feeds', projectManagement: 'Project Mgmt', calendar: 'Calendar',
  driverTracker: 'Driver Tracker', wallet: 'SuprahPay', team: 'Team', account: 'Account',
  referrals: 'Referrals', system: 'System', adminBroadcasts: 'Admin', adminSystemAlerts: 'Admin',
  adminStaffActivity: 'Admin', adminSecurityAudit: 'Admin',
};

const PROJECT_MANAGEMENT_NOTIFICATION_TYPES = new Set([
  'pm_task_assigned',
  'pm_task_comment',
  'pm_task_status',
  'pm_task_updated',
  'pm_group_added',
  'pm_task_mention',
  'pm_task_deadline',
]);

const LEGACY_PROJECT_MANAGEMENT_PATHS = new Set([
  '/crm/project',
  '/crm/project/',
  '/projects',
  '/projects/',
]);

function parseInternalRoute(route: string): URL | null {
  try {
    return new URL(route, 'http://suprah.local');
  } catch {
    return null;
  }
}

function getProjectManagementTargetUrl(metadata?: any): string {
  const metadataTaskId = String(metadata?.taskId ?? '').trim();
  const metadataGroupId = String(metadata?.groupId ?? '').trim();
  const route = typeof metadata?.route === 'string' ? metadata.route.trim() : '';
  const parsedRoute = route ? parseInternalRoute(route) : null;
  const routeTaskId = String(parsedRoute?.searchParams.get('task') ?? '').trim();
  const routeGroupId = String(parsedRoute?.searchParams.get('group') ?? '').trim();
  const taskId = metadataTaskId || routeTaskId;
  const groupId = metadataGroupId || routeGroupId;

  const params = new URLSearchParams();
  if (groupId) params.set('group', groupId);
  if (taskId) params.set('task', taskId);

  const query = params.toString();
  return query ? `/project?${query}` : '/project';
}

function resolveMetadataRoute(type: string, metadata?: any): string | undefined {
  const route = typeof metadata?.route === 'string' ? metadata.route : '';

  // Non-PM notification routing is intentionally untouched.
  if (!PROJECT_MANAGEMENT_NOTIFICATION_TYPES.has(type)) {
    return route || undefined;
  }

  const normalizedRoute = route.trim();
  const parsedRoute = normalizedRoute ? parseInternalRoute(normalizedRoute) : null;
  const routePathname = parsedRoute?.pathname ?? '';

  if (!normalizedRoute || LEGACY_PROJECT_MANAGEMENT_PATHS.has(routePathname)) {
    return getProjectManagementTargetUrl(metadata);
  }

  return route;
}

const LEAD_LINK_TYPES = new Set([
  'new_lead', 'lead_assigned', 'lead_status_changed', 'lead_new_inquiry', 'lead_message', 'lead_rep_replied',
  'lead_note_mention', 'missed_call', 'sms_opt_out', 'ai_agent_handoff_needed', 'lead_split_deal',
  'crm_task_due', 'crm_task_assigned', 'reminder',
]);

const GENERIC_LEAD_ROUTES = new Set(['/crm', '/crm/', '/crm/dashboard', '/crm/dashboard/', '/crm/leads', '/crm/leads/']);

function leadIdOf(metadata?: any): string {
  const id = metadata?.leadId ? String(metadata.leadId) : '';
  return /^[a-f0-9]{24}$/i.test(id) ? id : '';
}

function withLeadLink(type: string, metadata?: any): any {
  if (!LEAD_LINK_TYPES.has(type)) return metadata;
  const leadId = leadIdOf(metadata);
  if (!leadId) return metadata;
  const route = typeof metadata.route === 'string' ? metadata.route.trim() : '';
  if (route && !GENERIC_LEAD_ROUTES.has(route)) return metadata;
  return { ...metadata, route: `/crm/leads?leadId=${leadId}` };
}

function opensLead(route: unknown, leadId: string): boolean {
  const parsed = typeof route === 'string' ? parseInternalRoute(route.trim()) : null;
  return parsed?.pathname === '/crm/leads' && parsed.searchParams.get('leadId') === leadId;
}

function leadPushTag(metadata?: any): string {
  const leadId = leadIdOf(metadata);
  if (!leadId) return '';
  return opensLead(metadata?.route, leadId) ? `lead-${leadId}` : '';
}

// A personal notice with no tag of its own (no push tag, lead or repeat key) used to share its group's
// tag, so on computers and phones each new one replaced the last one in that group. It now gets a tag
// from its own words: different notices each show, while a copy of the same notice sent to someone's
// linked account still counts as a repeat (2026-12-30).
function ownPushTag(type: string, title: unknown, message: unknown): string {
  const words = JSON.stringify([type, String(title ?? ''), String(message ?? '')]);
  return `notice-${createHash('sha256').update(words).digest('hex').slice(0, 16)}`;
}

const createNotification = async (params: CreateNotificationParams) => {
  const {
    userId, organizationId, type, title, message, dedupeKey,
    groupWindowMinutes, idempotencyKey, ensurePushDelivery = false,
  } = params;
  const metadata = withLeadLink(type, params.metadata);

  if (!userId || !type || !title || !message) {
    throw new ApiError(400, 'Missing required notification fields');
  }

  if (!VALID_NOTIFICATION_TYPES.includes(type as any)) {
    throw new ApiError(400, `Invalid notification type: ${type}`);
  }

  if (title.length > 200) throw new ApiError(400, 'Notification title must be less than 200 characters');
  if (message.length > 1000) throw new ApiError(400, 'Notification message must be less than 1000 characters');

  // Preserve the historical identity precedence exactly: a matching main User
  // wins; only fall back to CrmUser when no main User exists for this id.
  // Keeping the two lookups explicit also tells us which real-time channel to
  // use without guessing from the ObjectId value.
  const mainUser = await User.findById(userId);
  const crmUser = mainUser ? null : await CrmUser.findById(userId);
  const user = mainUser || crmUser;
  if (!user) throw new ApiError(404, 'Notification target user not found');
  if (idempotencyKey && String(user.organizationId) !== String(organizationId)) {
    throw new ApiError(403, 'Notification target is outside this organization');
  }

  const isCrmTarget = Boolean(crmUser);
  const category = TYPE_CATEGORY_MAP[type] || 'system';

  if (!SECURITY_CRITICAL_TYPES.has(type) && (user as any).notificationPreferences) {
    const prefs = (user as any).notificationPreferences as any;
    const isEnabled = prefs[category];
    if (isEnabled === false) return null;
    if (Array.isArray(prefs.mutedTypes) && prefs.mutedTypes.includes(type)) return null;
  }

  let notification: any = null;
  let isGroupedUpdate = false;
  let isExistingIdempotent = false;

  if (idempotencyKey) {
    const id = new Types.ObjectId(createHash('sha256')
      .update(JSON.stringify([organizationId, userId, type, idempotencyKey])).digest('hex').slice(0, 24));
    const result = await Notification.findOneAndUpdate({ _id: id, organizationId, userId }, {
      $setOnInsert: { userId, organizationId, type, category, title, message,
        metadata: metadata || {}, isRead: false },
    }, { new: true, upsert: true, includeResultMetadata: true });
    notification = result.value;
    isExistingIdempotent = Boolean(result.lastErrorObject?.updatedExisting);
    if (isExistingIdempotent && !ensurePushDelivery) return notification;
  }

  if (!notification && dedupeKey) {
    const windowMinutes = groupWindowMinutes ?? 20;
    const windowStart = new Date(Date.now() - windowMinutes * 60_000);
    const existing = await Notification.findOne({
      userId, dedupeKey, lastOccurredAt: { $gte: windowStart },
    }).sort({ lastOccurredAt: -1 });

    if (existing) {
      existing.occurrenceCount = (existing.occurrenceCount || 1) + 1;
      existing.lastOccurredAt = new Date();
      existing.isRead = false;
      if (type === 'lead_inquiry_review') {
        const latestName = typeof metadata?.customerName === 'string' && metadata.customerName.trim() ? metadata.customerName.trim() : 'a customer';
        existing.title = `${existing.occurrenceCount} inquiries need review`;
        existing.message = `Latest: ${latestName}. Open Needs review to choose which lead each one belongs to.`;
      } else {
        existing.title = title;
        existing.message = `${message} — ${existing.occurrenceCount}× in the last ${windowMinutes} min, most recently at ${formatOccurrenceTime(existing.lastOccurredAt)}`;
      }
      if (metadata) existing.metadata = { ...(existing.metadata || {}), ...metadata };
      await existing.save();
      notification = existing;
      isGroupedUpdate = true;
    }
  }

  if (!notification) {
    notification = await Notification.create({
      userId, organizationId, type, category, title, message,
      metadata: metadata || {}, isRead: false,
      ...(dedupeKey ? { dedupeKey, occurrenceCount: 1, lastOccurredAt: new Date() } : {}),
    });
  }

  const realtimeEvent = isGroupedUpdate ? 'notification:updated' : 'notification:new';

  // Keep the legacy user:{id} event untouched for existing clients (including
  // the dedicated SupraSpace socket). Linked CRM identities additionally get
  // a namespaced event on crm-user:{CrmUser._id}; the dashboard can therefore
  // receive CRM notifications in real time without the main NotificationContext
  // accidentally ingesting the same record as a main-account notification.
  if (!isExistingIdempotent) {
    emitToUser(userId, realtimeEvent, notification);
    if (isCrmTarget) {
      emitToCrmUser(userId, `crm:${realtimeEvent}`, notification);
    }
  }

  try {
    const resolvedMetadataRoute = resolveMetadataRoute(type, metadata);
    const projectManagementTargetUrl = getProjectManagementTargetUrl(metadata);

    const urlMap: Record<string, string> = {
      shipment_assigned: '/driver/loads',
      message_received: '/driver/notifications',
      quote_created: '/transportation?tab=drafts',
      quote_accepted: '/transportation?tab=quotes',
      shipment_delivered: '/transportation?tab=shipments',
      proof_of_delivery: '/driver-tracker',
      shipment_arrived_at_pickup: '/driver-tracker',
      shipment_arrived_at_delivery: '/driver-tracker',
      appointment_created: '/crm/appointments',
      appointment_updated: '/crm/appointments',
      appointment_cancelled: '/crm/appointments',
      appointment_reminder: '/crm/appointments',
      guest_response: '/crm/appointments',
      appointment_confirmed_via_sms: '/crm/appointments',
      appointment_reschedule_requested: '/crm/appointments',
      appointment_reschedule_preference_received: '/crm/appointments',
      sms_opt_out: '/crm/leads',
      vehicle_reengagement_blocked: metadata?.route || '/crm/vehicle-reengagement',
      ai_agent_handoff_needed: metadata?.route || '/crm/leads',
      ai_technical_failures_alert: metadata?.route || '/crm/ai-tasks',
      lead_note_mention: metadata?.route || '/crm/leads',
      one_room_mention: metadata?.route || '/crm/one-room',
      one_room_prep: metadata?.route || '/crm/one-room',
      one_room_ready: metadata?.route || '/crm/one-room',
      one_room_payment: metadata?.route || '/crm/one-room',
      missed_call: metadata?.route || '/crm/leads',
      lead_message: metadata?.route || '/crm/leads',
      lead_rep_replied: metadata?.route || '/crm/leads',
      lead_split_deal: metadata?.route || '/crm/leads',
      automation_alert: metadata?.route || '/crm/settings/ai-agent?tab=automation',
      new_lead: metadata?.route || '/crm/leads',
      lead_assigned: '/crm/leads',
      lead_status_changed: '/crm/leads',
      lead_new_inquiry: metadata?.route || '/crm/leads',
      lead_inquiry_review: metadata?.route || '/crm/leads?review=1',
      crm_message: metadata?.route || '/supraspace',
      deal_desk_mention: metadata?.route || '/crm/deal-desk',
      crm_task_assigned: metadata?.route || '/crm/leads',
      crm_task_due: metadata?.route || '/crm/leads',
      crm_biometric: metadata?.route || '/crm/biometrics',
      crm_timeproof: metadata?.route || '/crm/biometrics',
      reminder: metadata?.route || '/crm/leads',
      driver_request: '/driver-tracker',
      driver_request_approved: '/driver/loads',
      driver_request_rejected: '/driver/loads',
      driver_assigned: '/driver/loads',
      load_accepted: metadata?.route || '/driver-tracker',
      load_amendment_acknowledged: metadata?.route || '/transportation',
      load_amendment_required: metadata?.route || '/driver',
      load_picked_up: metadata?.route || '/transportation',
      load_in_transit: metadata?.route || '/transportation',
      load_delivered: metadata?.route || '/transportation',
      load_details_changed: metadata?.route || '/driver-tracker',
      driver_payout: '/driver/earnings',
      driver_document_expiring: metadata?.route || '/driver/documents',
      new_load_available: metadata?.route || '/driver/available-loads',
      new_load_check_first: metadata?.route || '/driver/available-loads',
      payment_request: metadata?.route || '/customer/payments',
      payment_refunded: metadata?.route || '/customer/payments',
      payment_received: metadata?.route || '/billing',
      payment_pending: metadata?.route || '/billing',
      payment_failed: metadata?.route || '/billing',
      payout_processed: metadata?.route || '/billing',
      referral_joined: metadata?.route || '/customer/refer',
      referral_rewarded: metadata?.route || '/customer/refer',
      system_announcement: metadata?.route || '/notifications',
      general: metadata?.route || '/notifications',
      // ── Aftermarket ──
      aftermarket_inquiry: metadata?.route || '/crm/support-center?tab=aftermarket',
      aftermarket_invoice: metadata?.route || '/customer/payments',
      aftermarket_order: metadata?.route || '/crm/aftermarket',
      // ── Feeds ──
      feed_mention_post: metadata?.route || '/crm/feeds',
      feed_mention_comment: metadata?.route || '/crm/feeds',
      feed_comment_on_post: metadata?.route || '/crm/feeds',
      feed_announcement: metadata?.route || '/crm/feeds',
      // ── Project Management ──
      pm_task_assigned: projectManagementTargetUrl,
      pm_task_comment: projectManagementTargetUrl,
      pm_task_status: projectManagementTargetUrl,
      pm_task_updated: projectManagementTargetUrl,
      pm_group_added: projectManagementTargetUrl,
      pm_task_mention: projectManagementTargetUrl,
      pm_task_deadline: projectManagementTargetUrl,
      // ── Calendar ──
      calendar_event_reminder: metadata?.route || '/crm/suprah-calendar',
      calendar_event_today: metadata?.route || '/crm/suprah-calendar',
      calendar_event_assigned: metadata?.route || '/crm/suprah-calendar',
      // ── Driver Tracker ──
      driver_location_update: metadata?.route || '/driver-tracker',
      driver_tracker_geofence_alert: metadata?.route || '/driver-tracker',
      driver_tracker_offline_alert: metadata?.route || '/driver-tracker',
      driver_tracker_place_visit: metadata?.route || '/driver-tracker',
      driver_dispatch_alert: metadata?.route || '/driver/notifications',
      driver_dispatch_message: metadata?.route || '/notifications',
      driver_status_request: metadata?.route || '/driver-tracker',
      driver_emergency_request: metadata?.route || '/driver-tracker',
      driver_status_request_approved: metadata?.route || '/driver',
      driver_status_request_rejected: metadata?.route || '/driver',
      driver_status_request_completed: metadata?.route || '/driver',
      // ── Wallet ──
      wallet_low_balance: metadata?.route || '/billing',
      wallet_payout_failed: metadata?.route || '/billing',
      // ── Admin ──
      admin_broadcast: metadata?.route || '/notifications',
      admin_system_alert: metadata?.route || '/notifications',
      admin_staff_activity: metadata?.route || '/notifications',
      admin_security_audit: metadata?.route || '/notifications',
      dealership_inquiry: metadata?.route || '/admin/organizations',
    };

    const targetUrl = resolvedMetadataRoute || urlMap[type] || '/notifications';

    const pushPayload: any = {
      title: notification.title,
      body: notification.message,
      tag: metadata?.pushTag || leadPushTag(metadata) || dedupeKey || ownPushTag(type, notification.title, notification.message),
      topic: metadata?.pushTopic || dedupeKey,
      source: metadata?.pushPresentation === 'conversation' ? undefined : (metadata?.pushSource || CATEGORY_PUSH_LABELS[category]),
      data: {
        url: targetUrl,
        notificationId: notification._id,
        leadId: leadIdOf(metadata) || undefined,
        conversationId: LEAD_LINK_TYPES.has(type) ? undefined : metadata?.conversationId,
        messageId: metadata?.messageId,
        threadId: metadata?.threadId,
        driverId: metadata?.driverId,
        dispatcherId: metadata?.dispatcherId,
        pushPresentation: metadata?.pushPresentation,
        soundProfile: metadata?.soundProfile,
        priority: metadata?.priority,
        meetingId: metadata?.meetingId,
        meetingCode: metadata?.meetingCode,
        meetingTitle: metadata?.meetingTitle,
        scheduledAt: metadata?.scheduledAt,
      },
    };

    if (typeof metadata?.pushIcon === 'string' && metadata.pushIcon.trim()) {
      pushPayload.icon = metadata.pushIcon.trim();
    }

    if (type === 'driver_request' && metadata?.suppressActions !== true) {
      pushPayload.actions = [
        { action: 'approve', title: 'Approve' },
        { action: 'reject', title: 'Reject' },
      ];
      pushPayload.data.driverRequestId = metadata?.driverRequestId || notification._id;
    }

    if (type === 'driver_dispatch_alert') {
      const allowed = Array.isArray(metadata?.allowedResponses)
        ? metadata.allowedResponses.map((value: unknown) => String(value))
        : [];
      const actionMap: Record<string, { action: string; title: string }> = {
        acknowledged: { action: 'acknowledge', title: 'Acknowledge' },
        on_my_way: { action: 'on-my-way', title: 'On My Way' },
        unable: { action: 'unable', title: 'Unable' },
      };

      // Web Notification implementations commonly expose at most two actions.
      // New schema-v2 alerts choose the two actions that fit the alert; legacy
      // records keep the historical Acknowledge + On My Way behavior.
      const selectedActions = (allowed.length > 0 ? allowed : ['acknowledged', 'on_my_way'])
        .map((value: string) => actionMap[value])
        .filter(Boolean)
        .slice(0, 2);
      pushPayload.actions = selectedActions;
      pushPayload.data.alertId = notification._id.toString();
      if (metadata?.alertType) pushPayload.data.alertType = metadata.alertType;
      if (metadata?.priority) pushPayload.data.priority = metadata.priority;
      if (metadata?.soundProfile) pushPayload.data.soundProfile = metadata.soundProfile;
      if (metadata?.soundFile) pushPayload.data.soundFile = metadata.soundFile;
    }

    if (metadata?.playSound) {
      pushPayload.data.playSound = true;
      if (metadata.soundFile) pushPayload.data.soundFile = metadata.soundFile;
    }

    if (ensurePushDelivery && isCrmTarget && type.startsWith('suprah_meet_')) {
      const { deliverMeetingDevicePush } = await import('./suprahMeetPush.service');
      await deliverMeetingDevicePush(notification, crmUser?.pushSubscriptions ?? [], pushPayload);
    } else if (ensurePushDelivery) {
      const delivery = await UnifiedPushService.sendToUser(userId, pushPayload, type === 'crm_message');
      if (delivery.failed > 0) {
        throw new Error(`Device push failed for ${delivery.failed} subscription(s)`);
      }
    } else {
      void UnifiedPushService.sendToUser(userId, pushPayload, type === 'crm_message').catch((error) =>
        logger.error(error, `[UnifiedPushService] Failed to send push for user ${userId}`));
    }
  } catch (error: any) {
    logger.error(error, '[NotificationService] Error triggering web push');
    if (ensurePushDelivery) throw error;
  }

  return notification;
};

const createNotificationBatch = async (notifications: CreateNotificationParams[]) => {
  const results = await Promise.allSettled(notifications.map(params => createNotification(params)));
  return {
    successful: results.filter(r => r.status === 'fulfilled').length,
    failed: results.filter(r => r.status === 'rejected').length,
    results,
  };
};

// Same rule as the app's resolveNotificationCategory: the stored category, or
// for older rows without one, the CRM type names.
const CRM_CATEGORY_FILTER = {
  $or: [
    { category: 'crm' },
    {
      category: null,
      type: { $regex: /^(new_lead|lead_|crm_|aftermarket_)|^(reminder|location_share_requested|sms_opt_out)$/ },
    },
  ],
};

const getUserNotifications = async (
  userId: string,
  orgId: string,
  options: { limit?: number; skip?: number; isRead?: boolean; userRole?: string; types?: string[] } = {}
) => {
  const { limit = 50, skip = 0, isRead, userRole, types } = options;
  const normalizedLimit = Number.isFinite(limit) ? Math.max(limit, 0) : 50;
  const normalizedSkip = Number.isFinite(skip) ? Math.max(skip, 0) : 0;
  const shouldFetchAll = normalizedLimit === 0;

  const personalFilter: any = { userId };
  if (isRead !== undefined) personalFilter.isRead = isRead;
  if (types?.length) personalFilter.type = { $in: types };

  const broadcastFilter: any = {
    organizationId: orgId,
    isBroadcast: true,
    $or: [{ userId: { $exists: false } }, { userId: null }],
  };
  if (userRole) broadcastFilter.roleTargets = { $in: [userRole] };
  if (isRead !== undefined) broadcastFilter.isRead = isRead;
  if (types?.length) broadcastFilter.type = { $in: types };

  const fetchLimit = shouldFetchAll ? undefined : normalizedLimit + normalizedSkip;
  const personalQuery = Notification.find(personalFilter).sort({ createdAt: -1 });
  const broadcastQuery = Notification.find(broadcastFilter).sort({ createdAt: -1 });

  if (fetchLimit !== undefined) {
    personalQuery.limit(fetchLimit);
    broadcastQuery.limit(fetchLimit);
  }

  const [
    personalNotifs,
    broadcastNotifs,
    totalPersonal,
    totalBroadcast,
    unreadPersonal,
    unreadBroadcast,
    unreadCrmPersonal,
    unreadCrmBroadcast,
  ] =
    await Promise.all([
      personalQuery.lean(),
      broadcastQuery.lean(),
      Notification.countDocuments(personalFilter),
      Notification.countDocuments(broadcastFilter),
      Notification.countDocuments({ ...personalFilter, isRead: false }),
      Notification.countDocuments({ ...broadcastFilter, isRead: false }),
      Notification.countDocuments({ ...personalFilter, isRead: false, $and: [CRM_CATEGORY_FILTER] }),
      Notification.countDocuments({ ...broadcastFilter, isRead: false, $and: [CRM_CATEGORY_FILTER] }),
    ]);

  const mergedNotifs = [...personalNotifs, ...broadcastNotifs]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(normalizedSkip, shouldFetchAll ? undefined : normalizedSkip + normalizedLimit);

  return {
    notifications: mergedNotifs,
    total: totalPersonal + totalBroadcast,
    unreadCount: unreadPersonal + unreadBroadcast,
    // Unread CRM-category notifications (counted by the CRM badge instead), so
    // badges don't depend on how many notifications happen to be loaded.
    unreadCrmCount: unreadCrmPersonal + unreadCrmBroadcast,
  };
};

// Personal notifications belong to their recipient, whichever organization
// sent them. The list and unread count are already scoped by userId only, so
// read/delete must match: drivers are a shared pool without a home
// organization and receive notifications from each load's organization.
// (orgId is kept in these signatures for callers; broadcasts are separate.)
const NOTIFICATION_GONE = 'This notification is no longer available. It may have already been deleted.';

const markAsRead = async (notificationId: string, _orgId: string, userId: string) => {
  const notification = await Notification.findOneAndUpdate(
    { _id: notificationId, userId },
    { isRead: true },
    { new: true }
  );
  if (!notification) throw new ApiError(404, NOTIFICATION_GONE);

  const category = TYPE_CATEGORY_MAP[notification.type] || 'system';
  UnifiedPushService.dismiss(userId, category).catch(err =>
    logger.error(err, '[NotificationService] Sync dismiss failed')
  );
  // The group tag above still closes copies shown before notices had their own tag, and role-wide ones (2026-12-30).
  const leadTag = leadPushTag(notification.metadata);
  const ownTag = notification.metadata?.pushTag || notification.dedupeKey || notification.isBroadcast
    ? '' : ownPushTag(notification.type, notification.title, notification.message);
  const shownTag = leadTag ? (notification.metadata?.pushTag || leadTag) : ownTag;
  if (shownTag && shownTag !== category) {
    UnifiedPushService.dismiss(userId, shownTag).catch(err =>
      logger.error(err, '[NotificationService] Sync dismiss failed')
    );
  }

  emitToUser(userId, 'notification:read', { notificationId });
  return notification;
};

export type NotificationTypeScope = { types?: string[]; excludeTypes?: string[] };

const typeScopeFilter = (scope: NotificationTypeScope = {}) => {
  if (scope.types?.length) return { type: { $in: scope.types } };
  if (scope.excludeTypes?.length) return { type: { $nin: scope.excludeTypes } };
  return {};
};

const markAllAsRead = async (userId: string, _orgId: string, scope: NotificationTypeScope = {}) => {
  await Notification.updateMany({ userId, isRead: false, ...typeScopeFilter(scope) }, { isRead: true });
  emitToUser(userId, 'notification:readAll', {});
  return { message: 'All notifications marked as read' };
};

const deleteNotification = async (notificationId: string, _orgId: string, userId: string) => {
  const notification = await Notification.findOneAndDelete({ _id: notificationId, userId });
  if (!notification) throw new ApiError(404, NOTIFICATION_GONE);
  emitToUser(userId, 'notification:deleted', { notificationId });
  return notification;
};

const deleteAllRead = async (userId: string, _orgId: string, scope: NotificationTypeScope = {}) => {
  const result = await Notification.deleteMany({ userId, isRead: true, ...typeScopeFilter(scope) });
  emitToUser(userId, 'notification:deleteAllRead', { deletedCount: result.deletedCount });
  return { message: 'All read notifications deleted', deletedCount: result.deletedCount };
};

const getUnreadCount = async (userId: string, orgId: string, userRole?: string) => {
  const broadcastFilter: any = {
    organizationId: orgId, isBroadcast: true, isRead: false,
    $or: [{ userId: { $exists: false } }, { userId: null }],
  };
  if (userRole) broadcastFilter.roleTargets = { $in: [userRole] };

  const [personalCount, broadcastCount] = await Promise.all([
    Notification.countDocuments({ userId, isRead: false }),
    Notification.countDocuments(broadcastFilter),
  ]);
  return personalCount + broadcastCount;
};

const cleanupOldNotifications = async (userId: string, daysOld: number = 30) => {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysOld);
  const result = await Notification.deleteMany({ userId, isRead: true, createdAt: { $lt: cutoffDate } });
  return result.deletedCount;
};

const broadcastNotification = async (params: {
  organizationId: string;
  roleTargets: string[];
  type: string;
  title: string;
  message: string;
  metadata?: any;
}) => {
  const { organizationId, roleTargets, type, title, message } = params;
  const metadata = withLeadLink(type, params.metadata);

  const users = await User.find({ organizationId, $or: roleTargets.map(role => ({ role })) })
    .select('_id notificationPreferences');
  if (users.length === 0) return null;

  const category = TYPE_CATEGORY_MAP[type] || 'system';
  const eligibleUsers = SECURITY_CRITICAL_TYPES.has(type)
    ? users
    : users.filter(u => {
      const prefs = (u as any).notificationPreferences;
      if (prefs?.[category] === false) return false;
      if (Array.isArray(prefs?.mutedTypes) && prefs.mutedTypes.includes(type)) return false;
      return true;
    });
  if (eligibleUsers.length === 0) return null;

  const notifications = eligibleUsers.map(user => ({
    userId: user._id, organizationId, roleTargets, type, category, title, message, metadata,
    isRead: false, isBroadcast: true,
  }));

  const created = await Notification.insertMany(notifications);

  eligibleUsers.forEach(user => {
    const userNotif = created.find(n => n.userId?.toString() === user._id.toString());
    if (userNotif) emitToUser(user._id.toString(), 'notification:new', userNotif);
  });

  try {
    const urlMap: Record<string, string> = {
      shipment_assigned: '/driver/loads',
      message_received: '/driver/notifications',
      quote_created: '/transportation?tab=drafts',
      shipment_delivered: '/transportation?tab=shipments',
      new_lead: '/crm/dashboard',
      lead_new_inquiry: '/crm/leads',
      lead_inquiry_review: '/crm/leads?review=1',
      driver_request: '/driver-tracker',
      admin_broadcast: '/notifications',
    };
    const broadcastPayload = { title, body: message, tag: leadPushTag(metadata) || category, source: CATEGORY_PUSH_LABELS[category], data: { url: metadata?.route || urlMap[type] || '/notifications' } };
    const userIds = eligibleUsers.map(u => u._id.toString());
    UnifiedPushService.broadcastToUsers(userIds, broadcastPayload).catch(err =>
      logger.error(err, '[UnifiedPushService] Broadcast failed')
    );
  } catch (error: any) {
    logger.error(error, '[NotificationService] Error triggering web push broadcast');
  }

  return created;
};

export default {
  createNotification,
  createNotificationBatch,
  getUserNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  deleteAllRead,
  getUnreadCount,
  cleanupOldNotifications,
  broadcastNotification,
};
