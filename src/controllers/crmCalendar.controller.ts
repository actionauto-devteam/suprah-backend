import { Request, Response } from 'express';
import { google } from 'googleapis';
import CrmUser from '../models/CrmUser.model';
import Appointment from '../models/Appointment.model';
import googleCalendarService from '../services/googleCalendar.service';
import { encrypt } from '../utils/crypto';
import { ApiError } from '../utils/ApiError';
import { asyncHandler } from '../utils/asyncHandler';
import config from '../config';
import appointmentService from '../services/appointment.service';
import { emitToOrg, emitToUser } from '../utils/socketEmitter';
import { readCalendarStateDetails, signCalendarState } from '../utils/calendarOAuthState';
import { appointmentSnapshot, diffAppointment, recordAppointmentHistory } from '../services/appointmentHistory.service';
import { sendBookedText, sendStaffCancelText } from '../services/appointmentTexts.service';
import { refreshAppointmentMeetRoom } from '../services/appointmentPlace.service';
import { leaderboardRole, leaderboardViewer } from '../services/leaderboardAccess.service';
import { bookedToday } from '../services/appointmentBookedToday.service';
import { appointmentListFilter, assertMayChangeAppointment } from '../services/appointmentAccess.service';
import { withCars } from '../services/appointmentCars.service';
import { applyAppointmentPeriod } from '../services/appointmentPeriod';
import {
  APPOINTMENT_COUNT_FIELDS,
  dedupeAppointments,
  summarizeAppointmentCounts,
} from '../services/appointmentDedup';
import { shouldSilencePastClose } from '../services/appointmentSilentClose';
import { sendAppointmentsAfterConnect } from '../services/appointmentGoogleSend.service';

function crmActorName(req: Request): string {
  const actor: any = req.crmUser || {};
  return String(actor.fullName || actor.name || actor.email || 'Team member');
}

function textInBackground(label: string, work: () => Promise<unknown>) {
  work().catch((error: any) => console.error(`[CrmCalendar] ${label} not sent:`, error?.message));
}

const stateBefore = (orgId: string, id: string) =>
  Appointment.findOne({ _id: id, organizationId: orgId }).select('status customerMessagesOff').lean();

/** Only a visit that was still on is worth a cancel text. */
function textAboutCancel(appointmentId: unknown, statusBefore: unknown) {
  if (['scheduled', 'confirmed'].includes(String(statusBefore))) textInBackground('Cancel text', () => sendStaffCancelText(appointmentId));
}

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'openid',
  'email',
];
const CRM_REDIRECT_URI = `${config.backendUrl}/api/crm/calendar/callback`;


export const crmCalendarController = {
  /**
   * 1. Start OAuth Flow
   */
  connect: asyncHandler(async (req: Request, res: Response) => {
    const oauth2Client = new google.auth.OAuth2(
      config.google.clientId,
      config.google.clientSecret,
      CRM_REDIRECT_URI
    );

    const crmUserId = (req.crmUser as any)._id.toString();
    const returnTo = req.query.returnTo === '/crm/suprah-meet' ? '/crm/suprah-meet' : '/crm/appointments';
    const state = signCalendarState(crmUserId, Date.now(), returnTo);
    res.cookie('crm_calendar_oauth_state', state, { httpOnly: true, secure: config.env === 'production',
      sameSite: 'lax', path: '/api/crm/calendar', maxAge: 15 * 60_000 });

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: SCOPES,
      prompt: 'consent',
      state,
    });

    res.json({ url: authUrl });
  }),

  /**
   * 2. Handle Google Callback
   */
  callback: asyncHandler(async (req: Request, res: Response) => {
    const { code, state } = req.query;
    let returnTo = '/crm/appointments';
    const backToAppointments = (result: 'connected' | 'cancelled' | 'error') =>
      res.redirect(`${config.frontendUrl}${returnTo}?calendar=${result}`);

    if (!code || !state) {
      backToAppointments(req.query.error === 'access_denied' ? 'cancelled' : 'error');
      return;
    }

    const oauth2Client = new google.auth.OAuth2(
      config.google.clientId,
      config.google.clientSecret,
      CRM_REDIRECT_URI
    );

    const verifiedState = readCalendarStateDetails(state);
    if (!verifiedState || (verifiedState.requiresCookie && req.cookies?.crm_calendar_oauth_state !== state)) {
      backToAppointments('error');
      return;
    }
    const crmUserId = verifiedState.crmUserId;
    returnTo = verifiedState.returnTo;
    // The Google account it had until now: when that changes, the appointments go to the new one (2026-12-29).
    const before = await CrmUser.findById(crmUserId).select('googleCalendar.gmailAddress').lean().catch(() => null);
    try {
      res.clearCookie('crm_calendar_oauth_state', { path: '/api/crm/calendar' });
      const { tokens } = await oauth2Client.getToken(code as string);

      // Get user info to get email
      oauth2Client.setCredentials(tokens);
      const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
      const userInfo = await oauth2.userinfo.get();

      // Update CrmUser with tokens
      await CrmUser.findByIdAndUpdate(crmUserId, {
        $set: {
          'googleCalendar.calendarConnected': true,
          'googleCalendar.gmailAddress': userInfo.data.email,
          'googleCalendar.accessToken': encrypt(tokens.access_token!),
          ...(tokens.refresh_token ? { 'googleCalendar.refreshToken': encrypt(tokens.refresh_token) } : {}),
          'googleCalendar.expiryDate': tokens.expiry_date,
          'googleCalendar.lastSyncAt': null,
          'googleCalendar.syncToken': null,
          'googleCalendar.meetRoomsSyncedAt': null,
          'googleCalendar.meetRoomsSyncVersion': null,
        },
      });
    } catch (err) {
      console.error('Google Calendar connection failed:', err);
      backToAppointments('error');
      return;
    }

    // Start initial sync in background
    googleCalendarService.syncCrmUserCalendar(crmUserId).catch(err => {
      console.error(`Initial sync failed for CrmUser ${crmUserId}:`, err);
    })
      // Then the appointments Google doesn't have yet go to it, a round at a time (2026-12-29).
      .then(() => sendAppointmentsAfterConnect(crmUserId, before?.googleCalendar?.gmailAddress));

    // Redirect to frontend CRM settings
    backToAppointments('connected');
  }),

  /**
   * 3. Sync Calendar
   */
  sync: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const forceFullSync = req.query.forceFullSync === 'true' || req.body?.forceFullSync === true;
    
    if (forceFullSync) {
      console.log(`🔄 Force full sync requested for CrmUser ${crmUserId}`);
    }
    
    const count = await googleCalendarService.syncCrmUserCalendar(crmUserId, forceFullSync);
    res.json({ 
      success: true, 
      message: forceFullSync 
        ? `Full sync complete: ${count} events updated across 9-month window.`
        : `Quick sync complete: ${count} events updated for current rolling window.`, 
      count,
      forceFullSync 
    });
  }),

  /**
   * 4. Disconnect
   */
  disconnect: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    await googleCalendarService.disconnectCalendar(crmUserId);
    res.json({ success: true, message: 'Calendar disconnected' });
  }),

  /**
   * 5. Get Status
   */
  getStatus: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const user = await CrmUser.findById(crmUserId).select('googleCalendar');
    
    res.json({
      connected: !!user?.googleCalendar?.calendarConnected,
      email: user?.googleCalendar?.gmailAddress,
      lastSyncAt: user?.googleCalendar?.lastSyncAt,
    });
  }),

  getTeamStatus: asyncHandler(async (req: Request, res: Response) => {
    const crmUser = req.crmUser as any;
    const orgId = String(crmUser.organizationId);
    const role = await leaderboardRole(await leaderboardViewer(String(crmUser._id), orgId));
    if (!role.view) throw new ApiError(403, 'Only managers and admins can see the team’s calendars.');
    const team: any[] = await CrmUser.find({
      organizationId: crmUser.organizationId,
      isActive: true,
      isSystem: { $ne: true },
      isOffboarded: { $ne: true },
    })
      .select('fullName email googleCalendar.calendarConnected googleCalendar.lastSyncAt')
      .lean();
    const rows = team
      .map((member) => ({
        id: String(member._id),
        name: String(member.fullName || member.email || 'Team member'),
        connected: Boolean(member.googleCalendar?.calendarConnected),
        lastSyncAt: member.googleCalendar?.calendarConnected ? member.googleCalendar?.lastSyncAt || null : null,
      }))
      .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
    res.json({ data: rows });
  }),

  getBookedToday: asyncHandler(async (req: Request, res: Response) => {
    const crmUser = req.crmUser as any;
    const orgId = String(crmUser.organizationId);
    const role = await leaderboardRole(await leaderboardViewer(String(crmUser._id), orgId));
    if (!role.view) throw new ApiError(403, 'Only managers and admins can see appointments booked today.');
    res.json({ data: await bookedToday(orgId) });
  }),

  /**
   * 6. Get Appointments
   */
  getAppointments: asyncHandler(async (req: Request, res: Response) => {
    const orgId = String((req.crmUser as any).organizationId || '');
    const { skip = 0, limit = 2500, sort, staff, history } = req.query;
    // Newest first when asked (2026-12-12): the Appointments page reads past
    // appointments this way so a long history never hides the recent ones.
    const order = sort === 'desc' ? -1 : 1;

    // Whose appointments (2026-12-15): yours, the whole team's customer
    // appointments ("all"), or one team member's customer appointments.
    // "history" lists those people's finished and cancelled customer appointments.
    const showHistory = history === 'true';
    const filter: any = await appointmentListFilter(req.crmUser, orgId, { staff, history: showHistory });
    const period = applyAppointmentPeriod(filter, req.query as any);

    const appointments = await Appointment
      .find(filter)
      .populate('createdBy participants', 'fullName name email avatar') // SENIOR FIX: Populate for UI
      // Same start time: a fixed order, so reading the list in parts never skips one.
      .sort(showHistory ? { updatedAt: -1, _id: -1 } : { startTime: order, _id: order })
      .skip(Number(skip))
      .limit(Number(limit))
      .lean();

    const countedRows = await Appointment.find(filter).select(APPOINTMENT_COUNT_FIELDS).lean();
    const counts = summarizeAppointmentCounts(countedRows as any[]);

    res.json({
      data: await withCars(orgId, dedupeAppointments(appointments as any[])),
      total: counts.total,
      counts,
      period,
      skip: Number(skip),
      limit: Number(limit),
    });
  }),

  /**
   * 7. Create Appointment
   */
  createAppointment: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const orgId = (req.crmUser as any).organizationId.toString();
    const { textCustomer, ...body } = req.body || {};
    const messagesOff = body.customerMessagesOff === true || body.notifyCustomer === false;

    const appointment = await appointmentService.createAppointment(
      crmUserId,
      orgId,
      body,
      { staffBooking: true }
    );
    if (textCustomer !== false && !messagesOff && !appointment.customerMessagesOff) {
      textInBackground('Booked text', () => sendBookedText(appointment._id));
    }

    res.status(201).json({
      success: true,
      data: appointment,
      message: 'Appointment created successfully',
    });
  }),

  /**
   * 8. Update Appointment
   */
  updateAppointment: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const orgId = (req.crmUser as any).organizationId.toString();
    const { id } = req.params;
    // Unticking "Tell the customer about this change" keeps this edit quiet. The
    // "seen" fields say what the window was showing when it was opened (2026-12-22).
    const { notifyCustomer, textCustomer, seenHistoryId, seenParticipants, seenGuests, ...changes } = req.body || {};
    // Picking Cancelled in the Status list is a cancellation, with the Cancel button's rule and messages (2026-12-22).
    const before = changes.status === 'cancelled' ? await stateBefore(orgId, id) : null;
    const cancels = Boolean(before) && before?.status !== 'cancelled';
    // Any staff member, for a customer's appointment (2026-12-19).
    await assertMayChangeAppointment(req.crmUser, orgId, id, cancels ? 'cancel' : 'change');
    const textsCancel = cancels && (textCustomer === undefined
      ? notifyCustomer !== false && changes.customerMessagesOff !== true && !before?.customerMessagesOff
      : textCustomer === true);

    const appointment = await appointmentService.updateAppointment(
      id,
      orgId,
      crmUserId,
      changes,
      {
        staffEditor: true,
        actorName: crmActorName(req),
        accessChecked: true,
        notifyCustomer: notifyCustomer === false ? false : (!cancels || textsCancel || undefined),
        seen: { historyId: seenHistoryId, participants: seenParticipants, guestEmails: seenGuests },
      }
    );
    if (textsCancel) textAboutCancel(appointment._id, before?.status);

    res.json({
      success: true,
      data: appointment,
      message: cancels ? 'Appointment cancelled successfully' : 'Appointment updated successfully',
    });
  }),

  /**
   * 9. Cancel Appointment
   */
  cancelAppointment: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const orgId = (req.crmUser as any).organizationId.toString();
    const { id } = req.params;
    await assertMayChangeAppointment(req.crmUser, orgId, id, 'cancel');
    const before = await stateBefore(orgId, id);

    const appointment = await appointmentService.cancelAppointment(
      id,
      orgId,
      crmUserId,
      { staffEditor: true, actorName: crmActorName(req), accessChecked: true, notifyCustomer: req.body?.textCustomer === true ? true : undefined }
    );
    if (req.body?.textCustomer === true) textAboutCancel(appointment._id, before?.status);

    res.json({
      success: true,
      data: appointment,
      message: 'Appointment cancelled successfully',
    });
  }),

  /**
   * 11. Update Status (Quick Actions)
   */
  updateStatus: asyncHandler(async (req: Request, res: Response) => {
    const orgId = (req.crmUser as any).organizationId.toString();
    const { id } = req.params;
    const { status, outcomeNotes, customerMessagesOff, textCustomer } = req.body;

    if (!['scheduled', 'confirmed', 'cancelled', 'completed', 'no-show'].includes(status)) {
      throw new ApiError(400, 'Invalid status');
    }
    // Cancelling here does all the Cancel button does, and putting it back on all the edit window does (2026-12-22).
    const before: any = ['scheduled', 'confirmed', 'cancelled'].includes(status) ? await Appointment.findOne({ _id: id, organizationId: orgId }) : null;
    if (status !== 'cancelled' && before?.status === 'cancelled') {
      await assertMayChangeAppointment(req.crmUser, orgId, id);
      const reopened = await appointmentService.updateAppointment(id, orgId, String((req.crmUser as any)._id), { status, outcomeNotes: outcomeNotes || undefined }, {
        staffEditor: true, actorName: crmActorName(req), accessChecked: true,
      });
      emitToUser(String((reopened.createdBy as any)?._id ?? reopened.createdBy), 'appointment:status_updated', { _id: id, status });
      return res.json({ success: true, data: reopened, message: `Appointment status updated to ${status}` });
    }
    // A visit from an earlier day is closed quietly below, like Completed and No-show (2026-12-28).
    const earlierDay = shouldSilencePastClose(before?.startTime, 'cancelled');
    if (status === 'cancelled' && before && before.status !== 'cancelled' && !earlierDay) {
      await assertMayChangeAppointment(req.crmUser, orgId, id, 'cancel');
      // Staff asked for a silent close: the customer isn't told.
      const silent = customerMessagesOff === true;
      const cancelled = await appointmentService.cancelAppointment(id, orgId, String((req.crmUser as any)._id), {
        staffEditor: true, actorName: crmActorName(req), accessChecked: true,
        notifyCustomer: silent ? false : textCustomer === true ? true : undefined,
      });
      if (textCustomer === true && !silent) textAboutCancel(cancelled._id, before.status);
      emitToOrg(orgId, 'appointment:status_updated', { _id: id, status, orgId });
      emitToUser(String((cancelled.createdBy as any)?._id ?? cancelled.createdBy), 'appointment:status_updated', { _id: id, status });
      return res.json({ success: true, data: cancelled, message: `Appointment status updated to ${status}` });
    }
    // The cancel rule still decides who may cancel quietly.
    if (status === 'cancelled') await assertMayChangeAppointment(req.crmUser, orgId, id, 'cancel');
    // Marking Completed or No-show is a change too (2026-12-15).
    await assertMayChangeAppointment(req.crmUser, orgId, id);

    // Direct update — the check above decides who may mark it.
    // This path never texts or emails the customer.
    const current = await Appointment.findOne({ _id: id, organizationId: orgId });
    if (!current) throw new ApiError(404, 'Appointment not found');

    const updateFields: Record<string, any> = { status };
    if (outcomeNotes) updateFields.outcomeNotes = outcomeNotes;
    // Closing a visit from a previous Denver day must not start review or
    // no-show follow-up messages. Staff can also force a silent close.
    if (customerMessagesOff === true || shouldSilencePastClose(current.startTime, status)) {
      updateFields.customerMessagesOff = true;
    }

    const appointment = await Appointment.findOneAndUpdate(
      { _id: id, organizationId: orgId, status: current.status },
      {
        $set: updateFields,
        ...(current.status !== status ? {
          $push: {
            statusHistory: {
              from: current.status,
              to: status,
              changedAt: new Date(),
              changedBy: String((req.crmUser as any)._id),
              actorName: (req.crmUser as any).fullName || (req.crmUser as any).name || (req.crmUser as any).email,
            },
          },
        } : {}),
      },
      { new: true }
    );

    if (!appointment) throw new ApiError(409, 'Appointment status changed. Refresh and try again.');
    // Cancelling removes the Suprah Meet room; restoring makes it again (2026-12-11).
    await refreshAppointmentMeetRoom(appointment);
    await recordAppointmentHistory(
      appointment,
      { userId: String((req.crmUser as any)._id), name: crmActorName(req) },
      'status',
      diffAppointment(appointmentSnapshot(current), appointmentSnapshot(appointment)),
    );

    // Push update to org (CRM table refreshes live) and to the customer (stepper advances live)
    emitToOrg(orgId, 'appointment:status_updated', { _id: id, status, orgId });
    const customerId = (appointment as any)?.createdBy?.toString?.();
    if (customerId) {
      emitToUser(customerId, 'appointment:status_updated', { _id: id, status });
    }

    res.json({
      success: true,
      data: appointment,
      message: `Appointment status updated to ${status}`,
    });
  }),

  /**
   * 12. Delete Appointment
   */
  deleteAppointment: asyncHandler(async (req: Request, res: Response) => {
    const crmUserId = (req.crmUser as any)._id.toString();
    const orgId = (req.crmUser as any).organizationId.toString();
    const { id } = req.params;

    await assertMayChangeAppointment(req.crmUser, orgId, id, 'remove');
    const result = await appointmentService.deleteAppointment(
      id,
      orgId,
      crmUserId,
      { accessChecked: true }
    );

    res.json({
      success: true,
      message: 'Appointment deleted successfully',
      data: { customerEmailNotice: result?.customerEmailNotice || null },
    });
  }),
};

 
export default crmCalendarController;
