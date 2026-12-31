import cron from 'node-cron';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import Appointment from '../models/Appointment.model';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import emailService from '../services/email.service';
import { sendSystemSms } from '../services/communication.service';
import { isDemoPhone } from '../utils/demoPhone';
import logger from '../utils/logger';
import { resolveSmsDestination } from '../utils/smsDestination';
import { isContactRestrictedError } from '../services/contactRestriction.service';
import {
  finishAppointmentSmsNotice,
  noticeOutcomeFromSendError,
  noticeOutcomeFromSendResult,
  startAppointmentSmsNotice,
} from '../utils/appointmentSmsNotice';
import { REMINDER_LEAD_MINUTES, runDayBeforeReminderSweep, soonReminderText } from '../services/appointmentTexts.service';

const CRON_SCHEDULE = process.env.APPOINTMENT_REMINDER_CRON || '*/10 * * * *';
const LEAD_MINUTES = REMINDER_LEAD_MINUTES;
const FIRST_REMINDER_HOUR = 8;
const WAIT_MIN_LEAD_MS = 30 * 60 * 1000;
const BATCH_LIMIT = 100;

interface ReminderStats {
  scanned: number;
  sent: number;
  errors: number;
}

export async function sendReminderFor(appointment: any): Promise<void> {
  const sends: Array<Promise<unknown>> = [];

  // Re-read at send time so turning notify off after the sweep started still holds.
  let latest: any = null;
  if (appointment?._id && typeof Appointment.findById === 'function') {
    try {
      latest = await Appointment.findById(appointment._id).select('customerMessagesOff customerBooking status startTime').lean();
    } catch {
      latest = null;
    }
  }
  const current = latest || appointment;
  if (latest) {
    appointment.status = latest.status;
    appointment.startTime = latest.startTime;
    if (latest.customerBooking) appointment.customerBooking = latest.customerBooking;
  }
  const stillOpen = ['scheduled', 'confirmed'].includes(String(current.status || appointment.status || 'scheduled'));
  if (!stillOpen) return;
  const messagesOff = Boolean(current.customerMessagesOff);

  // Guests are still reminded when the customer's messages are off (2026-12-19).
  const phone = messagesOff ? '' : appointment.customerBooking?.phone;
  const email = messagesOff ? '' : appointment.customerBooking?.email;
  const customerName =
    [appointment.customerBooking?.firstName, appointment.customerBooking?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim() || 'there';

  const isDemoCustomer = Boolean(phone) && isDemoPhone(phone);

  const forStartTime = new Date(appointment.startTime);
  const destination = phone ? resolveSmsDestination(phone, 'automated') : null;
  if (destination && !destination.ok) {
    logger.warn({ appointmentId: appointment._id, reason: destination.reason }, '[AppointmentReminder] SMS skipped: phone number cannot be texted');
    sends.push(
      startAppointmentSmsNotice(appointment._id, 'reminderSms', forStartTime, 'not_sent', destination.message).catch((err) => {
        logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] Could not record skipped SMS');
      }),
    );
  } else if (phone) {
    sends.push(
      (async () => {
        const text = await soonReminderText(appointment);
        const started = await startAppointmentSmsNotice(appointment._id, 'reminderSms', forStartTime, 'sending');
        if (!started) {
          logger.warn({ appointmentId: appointment._id }, '[AppointmentReminder] SMS skipped: appointment time changed before sending');
          return;
        }
        const outcome = await sendSystemSms({
          orgId: appointment.organizationId,
          toPhone: phone,
          body: text,
          leadId: appointment.leadId,
        }).then(noticeOutcomeFromSendResult, noticeOutcomeFromSendError);
        if (outcome.status !== 'accepted') {
          logger.warn({ appointmentId: appointment._id, status: outcome.status }, '[AppointmentReminder] SMS not sent');
        }
        await finishAppointmentSmsNotice(appointment._id, 'reminderSms', forStartTime, outcome);
      })().catch((err) => {
        logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] SMS send failed');
      }),
    );
  }

  let emailBlockedReason: string | null = null;
  let customerEmailSent = false;
  if (email && !isDemoCustomer) {
    sends.push(
      emailService
        .sendAppointmentReminder(appointment, email, customerName, appointment.organizationId)
        .then(() => {
          customerEmailSent = true;
        })
        .catch((err: unknown) => {
          if (isContactRestrictedError(err)) emailBlockedReason = err.message;
          logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] Customer email send failed');
        }),
    );
  }

  const guestRecipients = (appointment.guestEmails || []).filter(
    (guest: any) => guest?.email && guest.status !== 'declined',
  );

  for (const guest of guestRecipients) {
    sends.push(
      emailService
        .sendAppointmentReminder(appointment, guest.email, guest.guestName || 'there', appointment.organizationId)
        .catch((err: unknown) => {
          logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] Guest email send failed');
        }),
    );
  }

  await Promise.allSettled(sends);

  if (emailBlockedReason) {
    await Appointment.updateOne(
      { _id: appointment._id, startTime: appointment.startTime },
      { $set: { customerEmailNotice: { status: 'not_sent', emailType: 'reminder', reason: emailBlockedReason, updatedAt: new Date() } } },
      { timestamps: false },
    ).catch((err: unknown) => logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] Could not save the email warning'));
  } else if (customerEmailSent && appointment.customerEmailNotice) {
    await Appointment.updateOne(
      { _id: appointment._id, startTime: appointment.startTime },
      { $unset: { customerEmailNotice: '' } },
      { timestamps: false },
    ).catch((err: unknown) => logger.warn({ err, appointmentId: appointment._id }, '[AppointmentReminder] Could not clear the email warning'));
  }
}

function reminderMustWait(startTime: unknown, now: Date): boolean {
  const opensAt = fromZonedTime(`${formatInTimeZone(now, CALENDAR_TZ, 'yyyy-MM-dd')}T${String(FIRST_REMINDER_HOUR).padStart(2, '0')}:00:00`, CALENDAR_TZ);
  return now < opensAt && new Date(startTime as any).getTime() >= opensAt.getTime() + WAIT_MIN_LEAD_MS;
}

export async function runAppointmentReminderSweep(now = new Date()): Promise<ReminderStats> {
  const windowEnd = new Date(now.getTime() + LEAD_MINUTES * 60 * 1000);

  const candidates = await Appointment.find({
    entryType: 'appointment',
    status: { $in: ['scheduled', 'confirmed'] },
    reminderSent: false,
    // Nobody to remind: the customer's messages are off and there are no guests.
    $nor: [{ customerMessagesOff: true, 'guestEmails.0': { $exists: false } }],
    $or: [
      { reminderTime: { $ne: null, $lte: now } },
      { reminderTime: { $in: [null, undefined] }, startTime: { $gte: now, $lte: windowEnd } },
    ],
  })
    .select('title type startTime organizationId customerBooking customerMessagesOff guestEmails reminderTime leadId salesperson location storeCode locationTyped meetingLink meetingRoomCode vehicleId vehicleIds')
    .limit(BATCH_LIMIT)
    .lean();

  let sent = 0;
  let errors = 0;

  for (const appointment of candidates as any[]) {
    if (reminderMustWait(appointment.startTime, now)) continue;
    try {
      const claimed = await Appointment.updateOne(
        { _id: appointment._id, reminderSent: false, startTime: appointment.startTime, status: { $in: ['scheduled', 'confirmed'] } },
        { $set: { reminderSent: true, reminderSentAt: now } },
      );
      if (claimed.modifiedCount === 0) continue;

      await sendReminderFor(appointment);
      sent++;
    } catch (err) {
      errors++;
      logger.error({ err, appointmentId: appointment._id }, '[AppointmentReminder] Failed to process appointment');
    }
  }

  return { scanned: candidates.length, sent, errors };
}

export function initAppointmentReminderScheduler(): void {
  runAppointmentReminderSweep().catch((err) =>
    logger.error(err, '[AppointmentReminder] Startup sweep failed'),
  );

  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runAppointmentReminderSweep();
      if (stats.sent > 0 || stats.errors > 0) {
        logger.info(stats, '[AppointmentReminder] Sweep complete');
      }
      const dayBefore = await runDayBeforeReminderSweep();
      if (dayBefore.sent > 0 || dayBefore.errors > 0) {
        logger.info(dayBefore, '[AppointmentReminder] Day-before reminders');
      }
    } catch (err) {
      logger.error(err, '[AppointmentReminder] Sweep failed');
    }
  });

  logger.info(
    `[AppointmentReminder] Initialized — schedule: ${CRON_SCHEDULE}, lead time: ${LEAD_MINUTES}m`,
  );
}
