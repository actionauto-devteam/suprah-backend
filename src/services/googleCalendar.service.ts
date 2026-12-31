import mongoose from 'mongoose';
import { google, calendar_v3 } from 'googleapis';
import User from '../models/User.model';
import Appointment from '../models/Appointment.model';
import { ApiError } from '../utils/ApiError';
import { decrypt, encrypt } from '../utils/crypto';
import OrgLeadConfig from '../models/OrgLeadConfig.model';
import CrmUser, { ICrmUser } from '../models/CrmUser.model';
import { IUser } from '../models/User.model';
import { IAppointment } from '../models/Appointment.model';
import { isLocalUiAcceptanceMode } from '../utils/aiOutboundSafety';
import { syncCalendarMeeting } from './calendarMeetSync.service';
import Meeting from '../models/Meeting.model';
import { randomUUID } from 'crypto';
import logger from '../utils/logger';
import Notification from '../models/Notification.model';
import { emitToCrmUser, emitToUser } from '../utils/socketEmitter';
import { appointmentSnapshot, diffAppointment, historyEntry, recordAppointmentHistory } from './appointmentHistory.service';

interface GoogleTokens {
  access_token: string;
  refresh_token?: string;
  expiry_date?: number;
  scope?: string;
  token_type?: string;
}

const MAX_PAGES = 100;
export const GOOGLE_MEET_SYNC_VERSION = 2;

/** Whose name the change history shows for an edit made in Google Calendar (2026-12-22). */
const GOOGLE_ACTOR = { userId: null, name: 'Google Calendar' };

const BREAK = String.raw`(?:\s|&nbsp;|<br\s*/?>){0,20}`;
const DETAILS_BLOCK = new RegExp(
  `${BREAK}--- Appointment Details ---${BREAK}Type: [\\w-]*${BREAK}Meeting Type: [\\w-]*(?:${BREAK}Join Meeting: (?:<a [^>]*>[^<]*</a>|[^\\s<]+))?`,
  'gi',
);

/** The description without the details added for Google, so they don't come back as the staff's own words (2026-12-22). */
export const ownDescription = (description: string | null | undefined): string => (description || '').replace(DETAILS_BLOCK, '').trim();

/** One-time cleanup of invitation bursts from the original calendar backfill. */
async function clearLegacyCalendarInvitations(organizationId: string, roomIds: string[]) {
  for (let start = 0; start < roomIds.length; start += 100) {
    const scope = { organizationId, type: 'suprah_meet_invited',
      'metadata.meetingId': { $in: roomIds.slice(start, start + 100) } };
    const notices = await Notification.find(scope).select('_id userId metadata.pushTag').lean();
    if (!notices.length) continue;
    await Notification.deleteMany({ ...scope, _id: { $in: notices.map(notice => notice._id) } });
    let delivered = 0;
    for (const notice of notices) {
      if (!notice.userId) continue;
      const userId = String(notice.userId), notificationId = String(notice._id);
      emitToUser(userId, 'notification:deleted', { notificationId });
      emitToCrmUser(userId, 'crm:notification:deleted', { notificationId });
      if (notice.metadata?.pushTag) {
        // Close foreground device notifications over sockets, never silent Web Push.
        emitToUser(userId, 'notification:dismiss', { tag: notice.metadata.pushTag });
        emitToCrmUser(userId, 'notification:dismiss', { tag: notice.metadata.pushTag });
      }
      if (++delivered % 50 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
}

/**
 * Transportation writes shipment events (pickup windows and delivery
 * deadlines) to a dispatcher's Google Calendar with this private property.
 * They're one-way: the import below skips them, so they never become
 * appointments.
 */
export const SHIPMENT_EVENT_PROPERTY = 'suprahShipment';

export const isShipmentEvent = (event: calendar_v3.Schema$Event | null | undefined): boolean =>
  Boolean(event?.extendedProperties?.private?.[SHIPMENT_EVENT_PROPERTY]);

/**
 * Appointments Suprah sends to Google carry this private property (2026-12-29),
 * so the pull below knows them: a customer's visit never becomes a second
 * Suprah Meet room just because its title says "call" or "meeting". Events,
 * tasks and reminders aren't marked and work as before.
 */
export const SUPRAH_APPOINTMENT_PROPERTY = 'suprahAppointment';

export const isSuprahAppointmentEvent = (event: calendar_v3.Schema$Event | null | undefined): boolean =>
  Boolean(event?.extendedProperties?.private?.[SUPRAH_APPOINTMENT_PROPERTY]);

/**
 * Deleting its Google copy leaves these as they are (2026-12-29): a cancelled
 * one already is, and a visit marked Completed or No-show keeps its outcome,
 * so tidying old events in Google never changes Suprah's records.
 */
const KEPT_WHEN_DELETED_IN_GOOGLE = ['cancelled', 'completed', 'no-show'];

/** An entry saved without a kind is an appointment, the same as on the page. */
const isAppointmentEntry = (appointment: { entryType?: string | null }): boolean =>
  (appointment.entryType || 'appointment') === 'appointment';

class GoogleCalendarService {

  private createOAuthClient() {
    return new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI
    );
  }



  private async getCalendarClient(target: { type: 'org' | 'crmUser'; id: string }): Promise<calendar_v3.Calendar> {
    let config: any;
    
    if (target.type === 'org') {
      config = await OrgLeadConfig.findOne({ organizationId: target.id });
    } else {
      config = await CrmUser.findById(target.id);
    }

    if (!config) {
      throw new ApiError(404, `Calendar configuration not found for ${target.type}: ${target.id}.`);
    }

    // Handle different field nesting (CrmUser has .googleCalendar sub-doc)
    const tokens = target.type === 'org' ? config : config.googleCalendar;

    if (!tokens || !tokens.calendarConnected || !tokens.accessToken || !tokens.refreshToken) {
      // SENIOR FIX: User-friendly error message
      throw new ApiError(401, 'Google Calendar is not connected. Please go to Settings to link your account before syncing.');
    }

    const oauth2Client = this.createOAuthClient();
    oauth2Client.setCredentials({
      access_token:  decrypt(tokens.accessToken),
      refresh_token: decrypt(tokens.refreshToken),
      expiry_date:   tokens.expiryDate,
    });

    oauth2Client.on('tokens', async (newTokens: any) => {
      try {
        const update: Record<string, any> = {};
        if (newTokens.expiry_date)   update['expiryDate'] = newTokens.expiry_date;
        if (newTokens.access_token)  update['accessToken']  = encrypt(newTokens.access_token);
        if (newTokens.refresh_token) update['refreshToken'] = encrypt(newTokens.refresh_token);

        if (target.type === 'org') {
          await OrgLeadConfig.updateOne({ organizationId: target.id, refreshToken: tokens.refreshToken }, { $set: update });
        } else {
          // Nested update for CrmUser.googleCalendar
          const nestedUpdate: Record<string, any> = {};
          for (const [key, val] of Object.entries(update)) {
            nestedUpdate[`googleCalendar.${key}`] = val;
          }
          await CrmUser.updateOne({ _id: target.id }, { $set: nestedUpdate });
        }
      } catch (error) {
        logger.error({ error, targetType: target.type, targetId: target.id }, '[CalendarSync] Refreshed credentials could not be saved');
      }
    });

    return google.calendar({ version: 'v3', auth: oauth2Client });
  }

  /**
   * Calculates the sync window based on whether it's an initial or daily sync.
   * Initial: 3 months back, 6 months forward (9 months total)
   * Daily: 3 months back, 2 months forward (5 months total)
   */
  private getSyncWindow(isInitial: boolean): { timeMin: Date; timeMax: Date } {
    const now = new Date();
    const timeMin = new Date(now);
    timeMin.setMonth(timeMin.getMonth() - 3);
    timeMin.setHours(0, 0, 0, 0);

    const timeMax = new Date(now);
    const monthsForward = isInitial ? 6 : 2;
    timeMax.setMonth(timeMax.getMonth() + monthsForward);
    timeMax.setHours(23, 59, 59, 999);

    return { timeMin, timeMax };
  }

  async isGoogleCalendarConnected(userId: string): Promise<boolean> {
    try {
      const user = await User.findById(userId).select('organizationId');
      if (!user || !(user as any).organizationId) return false;
      
      const config = await OrgLeadConfig.findOne({ 
        organizationId: (user as any).organizationId,
        calendarConnected: true 
       });
      
      return !!(config && config.accessToken && config.refreshToken);
    } catch {
      return false;
    }
  }

  async isCrmUserCalendarConnected(crmUserId: string): Promise<boolean> {
    try {
      const user = await CrmUser.findById(crmUserId).select('googleCalendar');
      return !!(user?.googleCalendar?.calendarConnected && user.googleCalendar.accessToken);
    } catch {
      return false;
    }
  }

  // ─── Core paginated fetch ───────────────────────────────────────────────────

  private async fetchAllEventsFromGoogle(
    calendar: calendar_v3.Calendar,
    timeMin?: Date,
    timeMax?: Date,
    syncToken?: string
  ): Promise<{ items: calendar_v3.Schema$Event[]; nextSyncToken?: string | null }> {
    const allEvents: calendar_v3.Schema$Event[] = [];
    let pageToken: string | undefined;
    let nextSyncToken: string | null | undefined;
    let page = 0;

    console.log(`📅 Google Calendar fetch: ${syncToken ? 'Incremental (token)' : 'Full Scan'}`);

    do {
      page++;
      if (page > MAX_PAGES) {
        console.warn(`⚠️  MAX_PAGES (${MAX_PAGES}) reached — halting pagination`);
        throw new ApiError(502, 'Google Calendar returned too many pages. The sync was not marked complete; please retry.');
      }

      const params: calendar_v3.Params$Resource$Events$List = {
        calendarId:   'primary',
        maxResults:   2500,
        pageToken,
        singleEvents: true,
      };

      if (syncToken) {
        params.syncToken = syncToken;
      } else if (timeMin && timeMax) {
        params.timeMin = timeMin.toISOString();
        params.timeMax = timeMax.toISOString();
        params.singleEvents = true;
        params.showDeleted = true;
      }

      const response = await calendar.events.list(params, { timeout: 15_000 });

      const items = response.data.items ?? [];
      allEvents.push(...items);
      pageToken = response.data.nextPageToken ?? undefined;
      nextSyncToken = response.data.nextSyncToken;

      console.log(
        `  Page ${page}: ${items.length} events (running total: ${allEvents.length})` +
        (pageToken ? ' — more pages…' : ' — done ✓')
      );
    } while (pageToken);

    return { items: allEvents, nextSyncToken };
  }

  private parseEventTimes(
    event: calendar_v3.Schema$Event
  ): { startTime: Date; endTime: Date; transparency: 'opaque' | 'transparent' } | null {
    const rawStart = event.start?.dateTime ?? event.start?.date;
    const rawEnd   = event.end?.dateTime   ?? event.end?.date;
    if (!rawStart || !rawEnd) return null;

    const isAllDay = !event.start?.dateTime;
    let startTime: Date;
    let endTime:   Date;

    if (isAllDay) {
      const [sy, sm, sd] = rawStart.split('-').map(Number);
      startTime = new Date(Date.UTC(sy, sm - 1, sd, 0, 0, 0));
      const [ey, em, ed] = rawEnd.split('-').map(Number);
      endTime = new Date(Date.UTC(ey, em - 1, ed, 0, 0, 0) - 1);
      return { startTime, endTime, transparency: 'transparent' };
    } else {
      startTime = new Date(rawStart);
      endTime   = new Date(rawEnd);
      if (isNaN(startTime.getTime()) || isNaN(endTime.getTime())) return null;
      return { 
        startTime, 
        endTime, 
        transparency: (event.transparency as 'opaque' | 'transparent') || 'opaque' 
      };
    }
  }

  // ─── Sync Logic ────────────────────────────────────────────────────────────

  /**
   * Internal core sync engine
   */
  private async syncInternal(target: { type: 'org' | 'crmUser'; id: string }, triggeringUserId?: string, forceFullSync?: boolean): Promise<number> {
    const calendar = await this.getCalendarClient(target);
    
    // 1. Resolve Identity and Context
    let organizationId: string;
    let userIdForAttribution: mongoose.Types.ObjectId;
    let currentSyncToken: string | undefined;
    let isInitialSync = false;
    let correctLegacyRooms = false;

    if (target.type === 'org') {
      organizationId = target.id;
      const admin = await User.findOne({ organizationId, role: 'admin', isActive: true });
      if (!admin) throw new ApiError(400, 'No admin found for organization sync attribution.');
      userIdForAttribution = admin._id;
      // For org sync, check OrgLeadConfig for history
      const config = await OrgLeadConfig.findOne({ organizationId });
      isInitialSync = !config?.lastSyncAt;
    } else {
      const crmUser = await CrmUser.findById(target.id);
      if (!crmUser) throw new ApiError(404, 'CRM User not found');
      organizationId = crmUser.organizationId.toString();
      userIdForAttribution = crmUser._id;
      isInitialSync = !crmUser.googleCalendar?.lastSyncAt;
      // One full pass upgrades already-connected accounts whose old sync
      // token predates calendar-to-Meet room creation.
      correctLegacyRooms = crmUser.googleCalendar?.meetRoomsSyncVersion !== GOOGLE_MEET_SYNC_VERSION;
      if (!crmUser.googleCalendar?.meetRoomsSyncedAt || correctLegacyRooms) forceFullSync = true;
      if (!forceFullSync) {
        currentSyncToken = crmUser.googleCalendar?.syncToken;
      }
    }

    // 2. Fetch from Google
    // SENIOR: Use 9 months for initial/forced, otherwise use 5-month rolling window
    const { timeMin, timeMax } = this.getSyncWindow(isInitialSync || !!forceFullSync);
    let result: { items: calendar_v3.Schema$Event[]; nextSyncToken?: string | null };
    let usedFallback = false;
    
    try {
      if (forceFullSync) {
        console.log('🔄 forceFullSync=true, bypassing syncToken and using full date-range scan');
        result = await this.fetchAllEventsFromGoogle(calendar, timeMin, timeMax);
      } else {
        result = await this.fetchAllEventsFromGoogle(calendar, timeMin, timeMax, currentSyncToken);
      }
    } catch (err: any) {
      if (err.code === 410) { // GONE - syncToken invalid
        console.log('🔄 syncToken expired (410 GONE), performing full scan...');
        result = await this.fetchAllEventsFromGoogle(calendar, timeMin, timeMax);
        usedFallback = true;
      } else {
        const msg: string = err?.message ?? '';
        const reasons = (err?.response?.data?.error?.errors ?? err?.errors ?? []).map((item: { reason?: string }) => item.reason);
        // Google also uses 403 for quota/rate limits. Those are retryable and
        // must not disconnect an otherwise healthy calendar account.
        if (err?.code === 429 || reasons.some((reason: string) => ['userRateLimitExceeded', 'rateLimitExceeded', 'quotaExceeded'].includes(reason))) {
          throw new ApiError(429, 'Google Calendar is temporarily rate-limited. Your account is still connected; try syncing again shortly.');
        }
        if (msg.toLowerCase().includes('insufficient') || reasons.includes('insufficientPermissions')) {
          await this.markDisconnected(target);
          throw new ApiError(403, 'Insufficient permissions. Please reconnect your calendar.');
        }
        throw err;
      }
    }

    const { items: fetchedEvents, nextSyncToken: finalSyncToken } = result;
    // Transportation's shipment events are one-way and never imported.
    const finalEvents = fetchedEvents.filter((event) => !isShipmentEvent(event));

    // 3. Process Events
    // SENIOR FIX: Deletions are processed globally. Inserts/Updates are filtered by window.
    const cancelledIds = finalEvents
      .filter(e => e.id && e.status === 'cancelled')
      .map(e => e.id as string);

    const validEvents = finalEvents.filter(e => {
      if (!e.id || e.status === 'cancelled') return false;
      const times = this.parseEventTimes(e);
      if (!times) return false;
      // Filter by window
      return times.startTime >= timeMin && times.startTime <= timeMax;
    });

    console.log(`📊 Sync stats: totalReceived=${finalEvents.length}, filteredToSync=${validEvents.length}, deletions=${cancelledIds.length}, isInitialSync=${isInitialSync}`);

    // Fetch existing docs to avoid duplicates (scoped to THIS user/org)
    const allIds = finalEvents.map(e => e.id).filter(Boolean) as string[];
    const existingDocs = await Appointment.find({ 
      googleCalendarEventId: { $in: allIds },
      createdBy: userIdForAttribution // Important: Isolation
    }).select('_id googleCalendarEventId organizationId leadId type customTypeDetails salesperson.name title description startTime endTime location meetingLink status').lean();
    
    const existingMap = new Map(existingDocs.map(d => [d.googleCalendarEventId, d]));
    // What the change history says about this pull; the customer isn't messaged (2026-12-22).
    const recorded: Array<{ appointment: any; action: 'updated' | 'cancelled'; changes: ReturnType<typeof diffAppointment> }> = [];

    // Bulk Cancel/Remove Deletions
    if (cancelledIds.length > 0) {
      // SENIOR: We perform a hard status update to 'cancelled' for deleted events
      await Appointment.updateMany(
        { googleCalendarEventId: { $in: cancelledIds }, createdBy: userIdForAttribution, status: { $nin: KEPT_WHEN_DELETED_IN_GOOGLE } },
        { $set: { status: 'cancelled' }, $push: { changeHistory: historyEntry(GOOGLE_ACTOR, 'cancelled') } }
      );
      for (const id of cancelledIds) {
        const doc = existingMap.get(id);
        if (doc && !KEPT_WHEN_DELETED_IN_GOOGLE.includes(String(doc.status))) recorded.push({ appointment: doc, action: 'cancelled', changes: [] });
      }
      if (target.type === 'crmUser') {
        await Meeting.deleteMany({ organizationId,
          calendarSourceId: { $in: cancelledIds.map(id => `google:${target.id}:${id}`) }, status: 'scheduled' });
      }
    }

    const ops: any[] = [];
    for (const event of validEvents) {
      const times = this.parseEventTimes(event);
      if (!times) continue;
      const { startTime, endTime, transparency } = times;

      const titleLower = (event.summary ?? '').toLowerCase();
      let entryType: 'event' | 'task' | 'reminder' | 'appointment' = 'event';
      if      (titleLower.includes('task'))        entryType = 'task';
      else if (titleLower.includes('reminder'))    entryType = 'reminder';
      else if (titleLower.includes('appointment')) entryType = 'appointment';

      let type: 'in-person' | 'phone' | 'video' | 'other' = 'other';
      if      (event.hangoutLink || event.conferenceData) type = 'video';
      else if (event.location)                            type = 'in-person';

      const meetingLink = event.hangoutLink ?? event.conferenceData?.entryPoints?.[0]?.uri ?? '';

      const saved = existingMap.get(event.id!);
      if (saved) {
        const incoming = {
          title:       event.summary || saved.title,
          description: event.description ? ownDescription(event.description) : saved.description,
          startTime,
          endTime,
          location:    event.location || saved.location,
          meetingLink: meetingLink || saved.meetingLink,
        };
        const changes = diffAppointment(
          appointmentSnapshot({ ...saved, description: ownDescription(saved.description) }),
          appointmentSnapshot({ ...saved, ...incoming, description: ownDescription(incoming.description) }),
        );
        const entry = historyEntry(GOOGLE_ACTOR, 'updated', changes);
        // Only what's different is written, so a pull that started before a staff edit doesn't undo it.
        const different = Object.fromEntries(Object.entries(incoming).filter(([field, value]) => {
          const was = (saved as Record<string, unknown>)[field];
          return value instanceof Date ? value.getTime() !== new Date(was as Date).getTime() : value !== was;
        }));
        if (entry) recorded.push({ appointment: { ...saved, ...incoming }, action: 'updated', changes });
        ops.push({
          updateOne: {
            filter: { googleCalendarEventId: event.id, createdBy: userIdForAttribution },
            update: {
              $set: { ...different, transparency, lastSyncedAt: new Date() },
              ...(entry ? { $push: { changeHistory: entry } } : {}),
            },
          },
        });
      } else {
        ops.push({
          insertOne: {
            document: {
              title:                    event.summary ?? 'Untitled Event',
              description:              event.description ?? '',
              startTime,
              endTime,
              location:                 event.location ?? '',
              type,
              entryType,
              status:                   'scheduled',
              createdBy:                userIdForAttribution,
              organizationId,
              participants:             [userIdForAttribution],
              googleCalendarEventId:    event.id,
              syncedWithGoogleCalendar: true,
              lastSyncedAt:             new Date(),
              meetingLink,
              transparency,
            },
          },
        });
      }
    }

    let processed = 0;
    if (ops.length > 0) {
      console.log(`📝 Preparing to bulkWrite ${ops.length} operations...`);
      try {
        const bulkResult = await Appointment.bulkWrite(ops, { ordered: false });
        processed = (bulkResult.insertedCount ?? 0) + (bulkResult.modifiedCount ?? 0);
        console.log(`✅ BulkWrite complete: inserted=${bulkResult.insertedCount}, modified=${bulkResult.modifiedCount}, processed=${processed}`);
      } catch (bulkErr: any) {
        console.error(`❌ BulkWrite error: ${bulkErr.message}`, bulkErr);
        throw bulkErr;
      }
    } else {
      console.log(`⚠️  No operations to write (ops.length=${ops.length})`);
    }

    // The lead's notes say it too, like any other edit.
    for (const { appointment, action, changes } of recorded) {
      if (appointment.leadId) await recordAppointmentHistory(appointment, GOOGLE_ACTOR, action, changes, { saved: true });
    }

    // Google imports previously stopped at Appointment documents, so the Meet
    // lobby never saw them. Materialize private rooms for the user's timed
    // meetings, retaining the original Google event and conference link.
    if (target.type === 'crmUser') {
      if (correctLegacyRooms) {
        // Keep the IDs before pruning invalid copies so their old invitations
        // can be removed too. Native rooms and reminder/live alerts are excluded.
        const previous = await Meeting.find({ organizationId,
          calendarSourceId: { $regex: `^google:${target.id}:` } }).select('_id').lean();
        await clearLegacyCalendarInvitations(organizationId, previous.map(room => String(room._id)));
      }
      // Incremental results can include a meeting moved outside the rolling
      // appointment window. Apply those edits too so its room cannot retain
      // the old date after the sync token advances.
      for (const event of finalEvents.filter(event => event.id && event.status !== 'cancelled')) {
        const times = this.parseEventTimes(event);
        const sourceKey = `google:${target.id}:${event.id}`;
        const isMeeting = Boolean(event.hangoutLink || event.conferenceData ||
          /\b(meeting|sync|call)\b/i.test(event.summary || '') || event.attendees?.length);
        const isAvailabilityBlock = event.eventType && event.eventType !== 'default';
        // Google omits false optional booleans. Missing `self` is an attendee
        // copy, not proof that this connected account owns the meeting.
        // A Suprah appointment keeps only the room it has in Suprah, never a second one (2026-12-29).
        if (!times || !event.start?.dateTime || !isMeeting || isAvailabilityBlock || event.organizer?.self !== true
          || isSuprahAppointmentEvent(event)) {
          await Meeting.deleteMany({ organizationId, calendarSourceId: sourceKey, status: 'scheduled',
            participants: { $size: 0 }, startedAt: null, endedAt: null, chimeMeetingId: null,
            'recording.status': { $in: ['idle', null] }, 'recording.videoKey': null,
            'recording.capturePipelineId': null, 'ai.status': { $in: ['idle', null] },
            'ai.transcriptKey': null, 'ai.summary.overview': null, 'distribution.sentAt': null });
          continue;
        }
        const emails = [...new Set((event.attendees ?? []).filter(a => a.responseStatus !== 'declined')
          .map(a => a.email?.trim().toLowerCase()).filter((email): email is string => Boolean(email)))];
        const attendees = await CrmUser.find({ organizationId, isActive: { $ne: false }, $or: [
          { email: { $in: emails } },
          { 'googleCalendar.calendarConnected': true, 'googleCalendar.gmailAddress': { $in: emails } },
        ] })
          .select('_id').lean();
        await syncCalendarMeeting({ _id: event.id, sourceKey,
          organizationId: new mongoose.Types.ObjectId(organizationId), createdBy: userIdForAttribution,
          title: event.summary || 'Calendar meeting', type: 'meeting', status: 'scheduled', deletedAt: null,
          start: times.startTime, end: times.endTime, repeatsDailyWindow: false,
          assignees: attendees.map(user => user._id), generateMeetingLink: true, deferNotifications: true,
          sendInvitations: false, // Google already sent calendar invitations; avoid a backfill notification burst.
          async save() { /* Google remains the owner of its original event. */ },
        });
      }
    }

    // 4. Update syncToken and lastSyncAt
    if (target.type === 'crmUser') {
      await CrmUser.updateOne({ _id: target.id }, { $set: { 'googleCalendar.meetRoomsSyncedAt': new Date(),
        'googleCalendar.meetRoomsSyncVersion': GOOGLE_MEET_SYNC_VERSION } });
    }
    if (finalSyncToken) {
      if (target.type === 'org') {
        await OrgLeadConfig.updateOne(
          { organizationId: target.id },
          { $set: { syncToken: finalSyncToken, lastSyncAt: new Date() } }
        );
        console.log(`🔐 Updated org syncToken for ${target.id}`);
      } else {
        await CrmUser.updateOne(
          { _id: target.id },
          { $set: { 'googleCalendar.syncToken': finalSyncToken, 'googleCalendar.lastSyncAt': new Date() } }
        );
        console.log(`🔐 Updated CrmUser syncToken for ${target.id}`);
      }
    } else {
      console.log(`⚠️  No nextSyncToken received from Google; syncToken not updated`);
    }

    console.log(`✅ Sync complete for ${target.type} ${target.id}: ${processed} events (fallback=${usedFallback})`);
    return processed;
  }

  private async markDisconnected(target: { type: 'org' | 'crmUser'; id: string }) {
    if (target.type === 'org') {
      await OrgLeadConfig.updateOne({ organizationId: target.id }, { $set: { calendarConnected: false } });
    } else {
      await CrmUser.updateOne({ _id: target.id }, { $set: { 'googleCalendar.calendarConnected': false } });
    }
  }

  async syncAllEvents(orgId: string, triggeringUserId?: string, forceFullSync?: boolean): Promise<number> {
    if (isLocalUiAcceptanceMode()) {
      console.log(`[GoogleCalendar] Skipping org ${orgId}: blocked by LOCAL_UI_ACCEPTANCE_MODE.`);
      return 0;
    }
    return this.syncInternal({ type: 'org', id: orgId }, triggeringUserId, forceFullSync);
  }

  async syncCrmUserCalendar(crmUserId: string, forceFullSync?: boolean): Promise<number> {
    if (isLocalUiAcceptanceMode()) return 0;
    const claimToken = randomUUID();
    const leaseMs = 15 * 60_000;
    const claim = await CrmUser.findOneAndUpdate({ _id: crmUserId,
      'googleCalendar.calendarConnected': true,
      $or: [{ 'googleCalendar.syncClaimUntil': null }, { 'googleCalendar.syncClaimUntil': { $lte: new Date() } }],
    }, { $set: { 'googleCalendar.syncClaimToken': claimToken,
      'googleCalendar.syncClaimUntil': new Date(Date.now() + leaseMs) } }, { new: true }).select('_id');
    if (!claim) throw new ApiError(409, 'Calendar sync is already running or Google Calendar needs to be connected.');
    const ownedClaim = { _id: crmUserId, 'googleCalendar.syncClaimToken': claimToken };
    const renewal = setInterval(() => {
      void CrmUser.updateOne(ownedClaim, { $set: { 'googleCalendar.syncClaimUntil': new Date(Date.now() + leaseMs) } })
        .catch(error => logger.warn({ error, crmUserId }, '[CalendarSync] Lease renewal failed'));
    }, 60_000);
    renewal.unref();
    try { return await this.syncInternal({ type: 'crmUser', id: crmUserId }, undefined, forceFullSync); }
    finally {
      clearInterval(renewal);
      await CrmUser.updateOne(ownedClaim, { $unset: { 'googleCalendar.syncClaimToken': '', 'googleCalendar.syncClaimUntil': '' } })
        .catch(error => logger.warn({ error, crmUserId }, '[CalendarSync] Lease release failed'));
    }
  }

  // ─── Outbound Sync ──────────────────────────────────────────────────────────

  // ─── Outbound Sync ──────────────────────────────────────────────────────────
  
  /** `reopened`: cancelling removed its event, so it's brought back, or added again when Google no longer has it (2026-12-22). */
  async syncAppointmentToGoogleCalendar(
    appointment: IAppointment,
    target: { type: 'org' | 'crmUser'; id: string },
    { reopened = false }: { reopened?: boolean } = {},
  ): Promise<string | null> {
    try {
      const calendar = await this.getCalendarClient(target);
      const eventData: calendar_v3.Schema$Event = {
        summary: appointment.title,
        description: this.buildEventDescription(appointment),
        start: { dateTime: appointment.startTime.toISOString() },
        end:   { dateTime: appointment.endTime.toISOString() },
        location: appointment.location || undefined,
        ...(reopened ? { status: 'confirmed' } : {}),
        // Marks a Suprah appointment for the pull (2026-12-29); events, tasks and reminders stay unmarked.
        ...(isAppointmentEntry(appointment)
          ? { extendedProperties: { private: { [SUPRAH_APPOINTMENT_PROPERTY]: String(appointment._id) } } } : {}),
      };

      let response;
      if (appointment.googleCalendarEventId) {
        response = await calendar.events.update({
          calendarId: 'primary',
          eventId: appointment.googleCalendarEventId,
          requestBody: eventData,
        }).catch((error: any) => {
          if (reopened && [404, 410].includes(Number(error?.code))) return null;
          throw error;
        });
      }
      if (!response) {
        response = await calendar.events.insert({
          calendarId: 'primary',
          requestBody: eventData,
        });
        // Linked only while it still has the id this call started from and isn't cancelled, so an
        // edit and a send at the same moment never leave two copies in Google (2026-12-29).
        const linked = await Appointment.findOneAndUpdate({ _id: appointment._id, status: { $ne: 'cancelled' },
          googleCalendarEventId: appointment.googleCalendarEventId || { $in: [null, ''] } }, {
          googleCalendarEventId: response.data.id,
          syncedWithGoogleCalendar: true,
          lastSyncedAt: new Date(),
        });
        if (!linked) return await this.keepOneCopy(calendar, appointment, target, response.data.id);
      }
      return response.data.id ?? null;
    } catch (error: any) {
      console.error('Failed to sync to Google Calendar:', error.message);
      return null;
    }
  }

  /**
   * Someone linked this appointment to Google first, or it was cancelled or
   * deleted meanwhile (2026-12-29): this call's copy comes out of Google again,
   * and the copy Suprah keeps gets the appointment as it's saved now, so the
   * change that came last is the one Google shows. Returns that copy's id, or
   * null when the appointment is cancelled or gone.
   */
  private async keepOneCopy(
    calendar: calendar_v3.Calendar,
    appointment: IAppointment,
    target: { type: 'org' | 'crmUser'; id: string },
    extraEventId: string | null | undefined,
  ): Promise<string | null> {
    if (extraEventId) {
      await calendar.events.delete({ calendarId: 'primary', eventId: extraEventId }).catch((error: any) => {
        logger.warn({ appointmentId: String(appointment._id), code: error?.code }, '[CalendarSync] Extra Google copy not removed');
      });
    }
    const current = await Appointment.findById(appointment._id);
    if (!current || current.status === 'cancelled' || !current.googleCalendarEventId) return null;
    // Its saved Google id makes this an update of the kept copy; it never adds another.
    return this.syncAppointmentToGoogleCalendar(current, target);
  }

  async deleteFromGoogleCalendar(eventId: string, target: { type: 'org' | 'crmUser'; id: string }): Promise<void> {
    try {
      const calendar = await this.getCalendarClient(target);
      await calendar.events.delete({ calendarId: 'primary', eventId });
    } catch (error) {
      console.error('Failed to delete from Google Calendar:', error);
    }
  }

  // ─── Transportation shipment events (one-way) ───────────────────────────────

  /**
   * Writes one shipment event to a CRM user's Google Calendar: updates it
   * when it exists, or adds it again if it was deleted in Google. Returns the
   * event id, or null when it couldn't be written (not connected, or Google
   * refused); the caller tries again later.
   */
  async upsertShipmentEvent(
    target: { type: 'crmUser'; id: string },
    eventId: string | null,
    event: calendar_v3.Schema$Event,
  ): Promise<string | null> {
    try {
      const calendar = await this.getCalendarClient(target);
      if (eventId) {
        try {
          const response = await calendar.events.update({ calendarId: 'primary', eventId, requestBody: event });
          return response.data.id ?? eventId;
        } catch (error: any) {
          // Deleted in Google: Suprah AI stays in charge, so it's added again.
          if (error?.code !== 404 && error?.code !== 410) throw error;
        }
      }
      const response = await calendar.events.insert({ calendarId: 'primary', requestBody: event });
      return response.data.id ?? null;
    } catch (error: any) {
      console.error('Failed to write a shipment event to Google Calendar:', error?.message ?? error);
      return null;
    }
  }

  /** Removes one shipment event. True when it's gone (already deleted counts). */
  async deleteShipmentEvent(target: { type: 'crmUser'; id: string }, eventId: string): Promise<boolean> {
    try {
      const calendar = await this.getCalendarClient(target);
      await calendar.events.delete({ calendarId: 'primary', eventId });
      return true;
    } catch (error: any) {
      if (error?.code === 404 || error?.code === 410) return true;
      console.error('Failed to remove a shipment event from Google Calendar:', error?.message ?? error);
      return false;
    }
  }

  // ─── Webhooks & Maintenance ──────────────────────────────────────────────────

  async disconnectCalendar(crmUserId: string): Promise<void> {
    await CrmUser.updateOne({ _id: crmUserId }, { $set: { 'googleCalendar.calendarConnected': false } });
  }

  async setupWebhook(target: { type: 'org' | 'crmUser'; id: string }, channelId: string): Promise<void> {
    try {
      const calendar   = await this.getCalendarClient(target);
      const webhookUrl = `${process.env.BACKEND_URL}/api/crm-calendar/webhook`;
      await calendar.events.watch({
        calendarId:  'primary',
        requestBody: { id: channelId, type: 'web_hook', address: webhookUrl },
      });
      console.log(`✅ Calendar webhook set up successfully for ${target.type}`);
    } catch (error) {
      console.error('⚠️ Failed to set up calendar webhook:', error);
    }
  }

  async processWebhookNotification(channelId: string, resourceState: string, resourceId: string): Promise<void> {
    // Webhook logic...
    console.log(`Processing webhook for channel ${channelId}`);
  }

  async updateRSVPStatusFromGoogle(appointmentId: string, target: { type: 'org' | 'crmUser'; id: string }): Promise<void> {
    try {
      const appointment = await Appointment.findById(appointmentId);
      if (!appointment || !appointment.googleCalendarEventId) return;
      
      const calendar = await this.getCalendarClient(target);
      const event = await calendar.events.get({ calendarId: 'primary', eventId: appointment.googleCalendarEventId });
      
      // RSVP update logic can be added here if needed
      
      await appointment.save();
    } catch (error) {
      console.error('Failed to update RSVP:', error);
    }
  }

  private buildEventDescription(appointment: IAppointment): string {
    let d = ownDescription(appointment.description);
    d += `\n\n--- Appointment Details ---`;
    d += `\nType: ${appointment.entryType}`;
    d += `\nMeeting Type: ${appointment.type}`;
    if (appointment.meetingLink) d += `\nJoin Meeting: ${appointment.meetingLink}`;
    return d.trim();
  }
}

export default new GoogleCalendarService();
