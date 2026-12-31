import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import Appointment from '../models/Appointment.model';
import ServiceSlot from '../models/ServiceSlot.model';
import User from '../models/User.model';
import Vehicle from '../models/Vehicle.model';
import Lead from '../models/lead.model';
import IntakeClaim from '../models/IntakeClaim.model';
import { LEAD_SOURCE } from '../constants/leadSource';
import appointmentService from '../services/appointment.service';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import customerBookingService from '../services/customerbooking.service';
import enhancedGoogleCalendarService from '../services/googleCalendar.service';
import membershipService from '../services/membership.service';
import { ApiResponse } from '../utils/ApiResponse';
import { IUser } from '../models/User.model';
import logger from '../utils/logger';
import activityService from '../services/activity.service';
import { safeCreateNotification } from '../utils/safeNotification';
import { notificationTemplates } from '../utils/notificationTemplates';
import { emitToOrg } from '../utils/socketEmitter';
import { notifyLeadPeople } from '../services/leadNoticeRouting.service';
import { triggerAiReplyForNewInquiry } from '../services/communication.service';
import { getLeadIntakeMode } from '../services/leadIntakeControl.service';
import { submitLeadInquiry } from '../services/leadIntake.service';
import { captureSmsConsentSafe } from '../services/smsConsent';
import { startNewLeadAutomations } from '../services/leadIntakeIntegration';
import { startDrivingSessionForAppointment, endDrivingSessionForAppointment } from './locator.controller';
import { recordAppointmentHistory } from '../services/appointmentHistory.service';
import { storeForInventoryCar } from '../utils/leadStore';
import { assertNoDuplicateVisit, summarizeAppointmentCounts } from '../services/appointmentDedup';
import { applyAppointmentPeriod } from '../services/appointmentPeriod';

async function notifyAppointmentPeople(
    orgId: string,
    appointment: any,
    actorId: string,
    type: string,
    title: string,
    message: string,
    tagText: string,
) {
    await notifyLeadPeople({
        organizationId: orgId,
        leadId: appointment?.leadId,
        ownerIds: [appointment?.salesperson?.userId],
        excludeUserId: actorId,
        type,
        title,
        message,
        metadata: { appointmentId: appointment?._id?.toString() },
        topicText: 'appointment',
        tagText,
    });
}

const createAppointment = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const orgId = req.orgId as string;

    if (req.body.customerBooking?.isCustomerBooking) {
        const bookingData = { ...req.body.customerBooking, organizationId: orgId };
        const duplicateCheck = await customerBookingService.checkDuplicateBooking(
            bookingData,
            new Date(req.body.startTime)
        );

        if (duplicateCheck.isDuplicate) {
            return res.status(400).json(
                new ApiResponse(400, null, duplicateCheck.reason!)
            );
        }
    }

    let slotConsumed = false;
    if (req.body.slotId) {
        const slot = await ServiceSlot.findOneAndUpdate(
            {
                _id: req.body.slotId,
                isBlocked: false,
                $expr: { $lt: ['$currentBookings', '$maxBookings'] },
            },
            { $inc: { currentBookings: 1 } },
            { new: true }
        );
        if (!slot) {
            return res.status(409).json(
                new ApiResponse(409, null, 'This time slot is no longer available. Please choose another time.')
            );
        }
        slotConsumed = true;
    }

    let appointment: any;
    try {
        const staffRole = ['employee', 'admin', 'super_admin'].includes(String((req.user as IUser).role || ''));
        appointment = await appointmentService.createAppointment(userId, orgId, req.body, staffRole ? { staffBooking: true } : {});
    } catch (err) {
        if (slotConsumed) {
            await ServiceSlot.findByIdAndUpdate(req.body.slotId, { $inc: { currentBookings: -1 } });
        }
        throw err;
    }

    if (orgId) {
        emitToOrg(orgId, 'appointment:new', {
            _id: appointment._id?.toString(),
            title: appointment.title,
            startTime: appointment.startTime,
            status: appointment.status,
            slotId: req.body.slotId,
        });
        if (slotConsumed && req.body.slotId) {
            const updatedSlot = await ServiceSlot.findById(req.body.slotId).lean();
            if (updatedSlot) {
                emitToOrg(orgId, 'slot:availability_changed', {
                    _id: updatedSlot._id?.toString(),
                    currentBookings: updatedSlot.currentBookings,
                    maxBookings: updatedSlot.maxBookings,
                    isFull: updatedSlot.currentBookings >= updatedSlot.maxBookings,
                    date: updatedSlot.date,
                    time: updatedSlot.time,
                });
            }
        }

        const { title, message } = notificationTemplates.appointment_created({
            title: appointment.title || 'Untitled',
            startTime: appointment.startTime ? new Date(appointment.startTime).toLocaleString('en-US', { timeZone: CALENDAR_TZ }) : undefined,
        });
        await notifyAppointmentPeople(orgId, appointment, userId, 'appointment_created', title, message,
            `New appointment "${appointment.title || 'Untitled'}"`);
    }

    await activityService.createActivity({
        userId,
        organizationId: orgId || 'global',
        type: 'appointment_created',
        title: 'Appointment Scheduled',
        description: `New appointment "${appointment.title}" scheduled`,
        metadata: { appointmentId: appointment._id?.toString(), startTime: appointment.startTime }
    });

    logger.info({ appointmentId: appointment._id, userId, orgId }, 'Appointment created successfully');

    res.status(201).json(
        new ApiResponse(201, appointment, 'Appointment created successfully')
    );
});

const getAppointments = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const { status, entryType, startDate, endDate, limit, skip, includeCustomerBookings, period, from, to } = req.query;

    const options: any = {};
    if (status) options.status = status;
    if (entryType) options.entryType = entryType;
    if (startDate) options.startDate = new Date(startDate as string);
    if (endDate) options.endDate = new Date(endDate as string);
    if (period) options.period = period;
    if (from) options.from = from;
    if (to) options.to = to;
    if (limit) options.limit = parseInt(limit as string);
    if (skip) options.skip = parseInt(skip as string);
    if (includeCustomerBookings) options.includeCustomerBookings = includeCustomerBookings === 'true';

    const orgId = req.orgId as string;
    const result = await appointmentService.getUserAppointments(userId, orgId, options);

    res.json(
        new ApiResponse(200, result, 'Appointments fetched successfully')
    );
});

const getCustomerBookings = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const orgId = req.orgId as string;
    const { startDate, endDate, status, period, from, to } = req.query;

    const options: any = {
        customerBookingsOnly: true
    };

    if (startDate) options.startDate = new Date(startDate as string);
    if (endDate) options.endDate = new Date(endDate as string);
    if (period) options.period = period;
    if (from) options.from = from;
    if (to) options.to = to;
    if (status) options.status = status;

    const result = await appointmentService.getCustomerBookings(userId, orgId, options);

    res.json(
        new ApiResponse(200, result, 'Customer bookings fetched successfully')
    );
});

const getCustomerHistory = asyncHandler(async (req: Request, res: Response) => {
    const { email, phone, firstName, lastName } = req.query;

    const orgId = req.orgId as string;
    const result = await customerBookingService.getCustomerHistory(
        orgId,
        email as string,
        phone as string,
        firstName as string,
        lastName as string
    );

    res.json(
        new ApiResponse(200, result, 'Customer history fetched successfully')
    );
});

const getDateStatistics = asyncHandler(async (req: Request, res: Response) => {
    const { date } = req.query;
    const orgId = req.orgId as string;

    if (!date) {
        return res.status(400).json(
            new ApiResponse(400, null, 'Date parameter is required')
        );
    }

    const statistics = await customerBookingService.getDateStatistics(
        new Date(date as string),
        orgId
    );

    res.json(
        new ApiResponse(200, statistics, 'Date statistics fetched successfully')
    );
});

const syncWithGoogleCalendar = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const orgId = req.orgId as string;

    const result = await enhancedGoogleCalendarService.syncAllEvents(orgId, userId);

    res.json(
        new ApiResponse(200, result, 'Synced with Google Calendar successfully')
    );

    logger.info({ userId, orgId }, 'Google Calendar sync completed');
});

const getAppointmentById = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const orgId = req.orgId as string;

    const appointment = await Appointment.findOne({ _id: id, organizationId: orgId })
        .populate({
            path: 'createdBy',
            select: 'fullName email username name',
            model: 'CrmUser'
        })
        .populate({
            path: 'participants',
            select: 'fullName email username name avatar',
            model: 'CrmUser'
        })
        // This dealership's cars, and only what identifies them: never their cost or notes (2026-12-22).
        .populate({
            path: 'vehicleIds',
            match: { organizationId: orgId },
            select: 'year make modelName trim stockNumber vin price status',
            model: 'Vehicle'
        })
        .lean();

    if (!appointment) {
        return res.status(404).json(
            new ApiResponse(404, null, 'Appointment not found')
        );
    }

    res.json(
        new ApiResponse(200, appointment, 'Appointment fetched successfully')
    );
});

const updateAppointment = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const { id } = req.params;

    if (req.body.customerBooking?.isCustomerBooking) {
        const orgId = req.orgId as string;
        const bookingData = { ...req.body.customerBooking, organizationId: orgId };
        const duplicateCheck = await customerBookingService.checkDuplicateBooking(
            bookingData,
            new Date(req.body.startTime),
            id
        );

        if (duplicateCheck.isDuplicate) {
            return res.status(400).json(
                new ApiResponse(400, null, duplicateCheck.reason!)
            );
        }
    }

    const orgId = req.orgId as string;
    const prevAppointment = await Appointment.findById(id).lean();
    const staffRole = ['employee', 'admin', 'super_admin'].includes(String((req.user as IUser).role || ''));
    const appointment = await appointmentService.updateAppointment(id, orgId, userId, req.body, staffRole ? { staffEditor: true } : {});

    if (prevAppointment?.status !== 'completed' && appointment.status === 'completed') {
      const isTestDrive = (appointment.type || '').toLowerCase().includes('test_drive') || (appointment.type || '').toLowerCase().includes('test drive');
      const delta = isTestDrive ? 50 : 75;
      const sourceType = isTestDrive ? 'test_drive' as const : 'service_appointment' as const;

      let customerUserId: string | undefined;
      if (appointment.customerBooking?.email) {
        const cu = await User.findOne({ email: appointment.customerBooking.email }).select('_id').lean();
        customerUserId = cu?._id?.toString();
      }
      if (!customerUserId && appointment.createdByModel === 'User') {
        customerUserId = appointment.createdBy?.toString();
      }

      if (customerUserId) {
        membershipService.creditPoints({
          userId: customerUserId,
          organizationId: orgId || 'global',
          delta,
          sourceType,
          sourceId: appointment._id!.toString(),
          description: `${isTestDrive ? 'Test drive' : 'Service appointment'} completed`,
          metadata: { appointmentId: appointment._id!.toString(), type: appointment.type },
        }).catch((err: unknown) => logger.error({ err }, 'Membership: appointment credit failed'));
      }
    }

    const isTestDriveAppointment = (appointment.type || '').toLowerCase().includes('test_drive') || (appointment.type || '').toLowerCase().includes('test drive');
    if (isTestDriveAppointment && orgId && prevAppointment?.status !== appointment.status) {
      if (appointment.status === 'confirmed') {
        const staffIds = [
          ...(appointment.createdByModel === 'User' ? [appointment.createdBy?.toString()] : []),
          ...(appointment.participantModel === 'User' ? appointment.participants.map(p => p.toString()) : []),
        ].filter(Boolean) as string[];

        User.findOne({
          _id: { $in: staffIds },
          employmentLocationType: 'onsite',
          'locationConsent.granted': true,
        }).select('_id name').lean().then(driver => {
          if (driver) {
            startDrivingSessionForAppointment(orgId, appointment._id!.toString(), driver._id.toString(), driver.name, appointment.vehicleId?.toString())
              .catch((err: unknown) => logger.error({ err }, 'Locator: failed to start driving session'));
          }
        }).catch(() => {});
      } else if (['completed', 'cancelled', 'no-show'].includes(appointment.status)) {
        endDrivingSessionForAppointment(appointment._id!.toString())
          .catch((err: unknown) => logger.error({ err }, 'Locator: failed to end driving session'));
      }
    }

    if (orgId) {
        const { title, message } = notificationTemplates.appointment_updated({
            title: appointment.title || 'Untitled',
        });
        await notifyAppointmentPeople(orgId, appointment, userId, 'appointment_updated', title, message,
            `Appointment "${appointment.title || 'Untitled'}" was changed`);
    }

    await activityService.createActivity({
        userId,
        organizationId: orgId || 'global',
        type: 'appointment_updated',
        title: 'Appointment Updated',
        description: `Appointment "${appointment.title}" was modified`,
        metadata: { appointmentId: appointment._id?.toString() }
    });

    logger.info({ appointmentId: appointment._id, userId }, 'Appointment updated');

    res.json(
        new ApiResponse(200, appointment, 'Appointment updated successfully')
    );
});

/**
 * Cancel an appointment
 */
const cancelAppointment = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const { id } = req.params;

    const orgId = req.orgId as string;
    const appointment = await appointmentService.cancelAppointment(id, orgId, userId);

    if (orgId) {
        const { title, message } = notificationTemplates.appointment_cancelled({
            title: appointment.title || 'Untitled',
        });
        await notifyAppointmentPeople(orgId, appointment, userId, 'appointment_cancelled', title, message,
            `Appointment "${appointment.title || 'Untitled'}" was cancelled`);
    }

    await activityService.createActivity({
        userId,
        organizationId: orgId || 'global',
        type: 'appointment_cancelled',
        title: 'Appointment Cancelled',
        description: `Appointment "${appointment.title}" was cancelled`,
        metadata: { appointmentId: appointment._id?.toString() }
    });

    logger.warn({ appointmentId: appointment._id, userId }, 'Appointment cancelled');

    res.json(
        new ApiResponse(200, appointment, 'Appointment cancelled successfully')
    );
});

/**
 * Delete an appointment
 */
const deleteAppointment = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const { id } = req.params;

    const orgId = req.orgId as string;
    const removed: any = orgId
        ? await Appointment.findOne({ _id: id, organizationId: orgId }).select('leadId salesperson').lean().catch(() => null)
        : null;
    await appointmentService.deleteAppointment(id, orgId, userId);

    if (orgId) {
        const { title, message } = notificationTemplates.appointment_cancelled({
            title: 'Appointment',
        });
        await notifyAppointmentPeople(orgId, { ...(removed || {}), _id: id }, userId, 'appointment_cancelled', title, message,
            'An appointment was removed');
    }

    await activityService.createActivity({
        userId,
        organizationId: orgId || 'global',
        type: 'appointment_cancelled',
        title: 'Appointment Permanently Deleted',
        description: `Appointment record ${id} was removed from the system`,
        metadata: { appointmentId: id }
    });

    logger.warn({ appointmentId: id, userId }, 'Appointment deleted');

    res.json(
        new ApiResponse(200, null, 'Appointment deleted successfully')
    );
});

/**
 * Handle guest response to appointment invitation
 */
const handleGuestResponse = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { token, status, googleAccessToken } = req.body;

    if (!token || !status) {
        return res.status(400).json(
            new ApiResponse(400, null, 'Token and status are required')
        );
    }

    if (!['accepted', 'declined'].includes(status)) {
        return res.status(400).json(
            new ApiResponse(400, null, 'Status must be either "accepted" or "declined"')
        );
    }

    const appointment = await appointmentService.handleGuestResponse(
        id,
        token,
        status,
        googleAccessToken
    );

    if (appointment.createdBy) {
        const { title, message } = notificationTemplates.guest_response({
            guestName: req.body.guestName || 'A guest',
            appointmentTitle: appointment.title || 'your appointment',
            response: status,
        });
        await safeCreateNotification({
            userId: appointment.createdBy.toString(),
            organizationId: appointment.organizationId || '',
            type: 'guest_response',
            title,
            message,
            metadata: { appointmentId: id, guestResponse: status },
        });
    }

    logger.info({ appointmentId: id, status, guestName: req.body.guestName }, 'Guest responded to appointment');

    res.json(
        new ApiResponse(200, appointment, `Invitation ${status} successfully`)
    );
});

const createPublicTestDriveBooking = asyncHandler(async (req: Request, res: Response) => {
    const { vehicleId, firstName, lastName, email, phone, startTime, notes } = req.body || {};
    const clientRequestId = String(req.body?.clientRequestId || '').trim().slice(0, 80);

    if (!vehicleId || !firstName || !lastName || !String(email || '').trim() || !String(phone || '').trim() || !startTime) {
        return res.status(400).json(
            new ApiResponse(400, null, 'vehicleId, firstName, lastName, email, phone, and startTime are required')
        );
    }

    const start = new Date(startTime);
    if (isNaN(start.getTime()) || start < new Date()) {
        return res.status(400).json(
            new ApiResponse(400, null, 'Please choose a valid future date and time')
        );
    }

    const vehicle = await Vehicle.findById(vehicleId).lean();
    if (!vehicle) {
        return res.status(404).json(new ApiResponse(404, null, 'Vehicle not found'));
    }

    const orgId = vehicle.organizationId;
    if (!orgId) {
        return res.status(400).json(new ApiResponse(400, null, 'This vehicle is not linked to a dealership'));
    }

    const systemUser = await User.findOne({
        organizationId: orgId,
        role: { $in: ['admin', 'employee'] },
    })
        .sort({ role: 1 })
        .select('_id')
        .lean();

    if (!systemUser) {
        return res.status(400).json(
            new ApiResponse(400, null, 'This dealership is not yet set up to receive online bookings')
        );
    }

    const systemUserId = (systemUser as any)._id;
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const vehicleLabel = [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ');
    const intakeMode = await getLeadIntakeMode(String(orgId));

    if (clientRequestId) {
        const claimResult = await IntakeClaim.findOneAndUpdate(
            { organizationId: orgId, kind: 'test_drive_booking', claimKey: clientRequestId },
            {
                $setOnInsert: {
                    organizationId: orgId,
                    kind: 'test_drive_booking',
                    claimKey: clientRequestId,
                    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                },
            },
            { new: true, upsert: true, includeResultMetadata: true },
        );

        if (claimResult.lastErrorObject?.updatedExisting) {
            const claim = claimResult.value;
            if (claim?.appointmentId && (claim?.leadId || intakeMode !== 'off')) {
                return res.status(201).json(
                    new ApiResponse(
                        201,
                        { leadId: claim.leadId || null, appointmentId: claim.appointmentId },
                        'Test drive request submitted',
                    )
                );
            }
            return res.status(409).json(
                new ApiResponse(409, null, 'This request is already being processed.')
            );
        }
    }

    const bookingStore = await storeForInventoryCar(orgId, vehicle);

    if (intakeMode !== 'off') {
        const bookingTime = start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: CALENDAR_TZ });
        const inquiryVehicle = {
            year: vehicle.year ? String(vehicle.year) : undefined,
            make: vehicle.make,
            model: (vehicle as any).modelName || (vehicle as any).model,
            vin: vehicle.vin,
            stock: vehicle.stockNumber,
        };
        await assertNoDuplicateVisit({
            organizationId: String(orgId),
            startTime: start,
            email,
            phone,
        });
        const bookingAppointment = await Appointment.create({
            organizationId: orgId,
            createdBy: systemUserId,
            createdByModel: 'User',
            participants: [systemUserId],
            participantModel: 'User',
            title: `Test Drive Request — ${vehicleLabel}`,
            startTime: start,
            endTime: end,
            type: 'test-drive',
            entryType: 'appointment',
            status: 'scheduled',
            vehicleId: vehicle._id,
            customerBooking: { firstName, lastName, email, phone, isCustomerBooking: true },
            notes,
        });
        let intake;
        try {
            intake = await submitLeadInquiry({
                organizationId: String(orgId),
                kind: 'test_drive',
                receivedAt: new Date(),
                channel: 'web',
                source: LEAD_SOURCE.WEBSITE_BOOKING,
                contact: { firstName, lastName, email, phone, assurance: 'self_reported' },
                vehicle: inquiryVehicle,
                comments: notes || `Requested a test drive for ${vehicleLabel} via the website.`,
                sourceIds: { appointmentId: bookingAppointment._id },
                leadDraft: {
                    createdBy: systemUserId,
                    vehicleId: vehicle._id,
                    location: bookingStore,
                    status: 'Appointment Set',
                    appointment: { date: start, time: bookingTime, notes },
                },
            });
        } catch (err) {
            await Appointment.deleteOne({ _id: bookingAppointment._id }).catch(() => undefined);
            if (clientRequestId) {
                await IntakeClaim.deleteOne({ organizationId: orgId, kind: 'test_drive_booking', claimKey: clientRequestId }).catch(() => undefined);
            }
            throw err;
        }
        if (intake.status !== 'inactive') {
            const intakeLeadId = intake.status === 'associated' || intake.status === 'duplicate' ? intake.leadId : null;
            await captureSmsConsentSafe(req, {
                organizationId: orgId,
                phone,
                source: 'test_drive',
                leadId: intakeLeadId,
            });
            await recordAppointmentHistory(
                { _id: bookingAppointment._id, organizationId: orgId, leadId: intakeLeadId || bookingAppointment.leadId, type: 'test-drive', startTime: start },
                { userId: null, name: 'Website booking' },
                'created',
            );
            if (clientRequestId) {
                await IntakeClaim.updateOne(
                    { organizationId: orgId, kind: 'test_drive_booking', claimKey: clientRequestId },
                    { $set: { leadId: intakeLeadId, appointmentId: bookingAppointment._id } },
                );
            }
            await startNewLeadAutomations(String(orgId), intake, { email: false }).catch((err) =>
                logger.warn({ err, appointmentId: bookingAppointment._id }, '[public-booking] New-lead automation failed'));
            emitToOrg(String(orgId), 'appointment:new', {
                _id: bookingAppointment._id?.toString(),
                title: bookingAppointment.title,
                startTime: bookingAppointment.startTime,
                status: bookingAppointment.status,
            });
            logger.info({ appointmentId: bookingAppointment._id, intake: intake.status }, 'Public test drive booking sent through lead intake');
            return res.status(201).json(
                new ApiResponse(201, { leadId: intakeLeadId, appointmentId: bookingAppointment._id }, 'Test drive request submitted')
            );
        }
        await Appointment.deleteOne({ _id: bookingAppointment._id }).catch(() => undefined);
    }

    const lead = await Lead.create({
        organizationId: orgId,
        createdBy: systemUserId,
        firstName,
        lastName,
        email,
        phone,
        vehicle: {
            year: vehicle.year ? String(vehicle.year) : undefined,
            make: vehicle.make,
            model: vehicle.model,
            stock: vehicle.stockNumber,
        },
        vehicleId: vehicle._id,
        location: bookingStore,
        comments: notes || `Requested a test drive for ${vehicleLabel} via the website.`,
        source: LEAD_SOURCE.WEBSITE_BOOKING,
        channel: 'web',
        status: 'New',
    });
    await captureSmsConsentSafe(req, {
        organizationId: orgId,
        phone,
        source: 'test_drive',
        leadId: lead._id,
    });

    await assertNoDuplicateVisit({
        organizationId: String(orgId),
        startTime: start,
        leadId: lead._id,
        email,
        phone,
    });
    const appointment = await Appointment.create({
        organizationId: orgId,
        createdBy: systemUserId,
        createdByModel: 'User',
        participants: [systemUserId],
        participantModel: 'User',
        title: `Test Drive Request — ${vehicleLabel}`,
        startTime: start,
        endTime: end,
        type: 'test-drive',
        entryType: 'appointment',
        status: 'scheduled',
        vehicleId: vehicle._id,
        leadId: lead._id,
        customerBooking: {
            firstName,
            lastName,
            email,
            phone,
            isCustomerBooking: true,
        },
        notes,
    });
    await recordAppointmentHistory(appointment, { userId: null, name: 'Website booking' }, 'created');

    lead.status = 'Appointment Set';
    lead.appointment = {
        date: start,
        time: start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: CALENDAR_TZ }),
        notes,
    };
    lead.statusHistory = lead.statusHistory || [];
    lead.statusHistory.push({
        from: 'New',
        to: 'Appointment Set',
        changedAt: new Date(),
        changedBy: systemUserId,
    });
    await lead.save();

    triggerAiReplyForNewInquiry(orgId, lead, lead.phone, lead.comments).catch((err) => {
        console.error('[public-booking] triggerAiReplyForNewInquiry failed:', err);
    });

    if (clientRequestId) {
        await IntakeClaim.updateOne(
            { organizationId: orgId, kind: 'test_drive_booking', claimKey: clientRequestId },
            { $set: { leadId: lead._id, appointmentId: appointment._id } },
        );
    }

    emitToOrg(String(orgId), 'lead:new', lead.toObject());
    emitToOrg(String(orgId), 'appointment:new', {
        _id: appointment._id?.toString(),
        title: appointment.title,
        startTime: appointment.startTime,
        status: appointment.status,
    });

    logger.info({ leadId: lead._id, appointmentId: appointment._id, vehicleId }, 'Public test drive booking submitted');

    res.status(201).json(
        new ApiResponse(201, { leadId: lead._id, appointmentId: appointment._id }, 'Test drive request submitted')
    );
});

/**
 * Get appointment statistics
 */
const getAppointmentStats = asyncHandler(async (req: Request, res: Response) => {
    const userId = (req.user as IUser)._id.toString();
    const orgId = req.orgId as string;

    const result = await appointmentService.getUserAppointments(userId, orgId, {
        period: req.query.period,
        from: req.query.from,
        to: req.query.to,
        startDate: req.query.startDate ? new Date(req.query.startDate as string) : undefined,
        endDate: req.query.endDate ? new Date(req.query.endDate as string) : undefined,
    });
    const appointments = result.appointments;
    const counts = result.counts || summarizeAppointmentCounts(appointments as any);

    const now = new Date();

    const stats = {
        total: counts.total,
        open: counts.open,
        counts,
        period: result.period,
        upcoming: appointments.filter(a =>
            new Date(a.startTime) > now &&
            a.status !== 'cancelled'
        ).length,
        past: appointments.filter(a =>
            new Date(a.endTime) < now
        ).length,
        cancelled: appointments.filter(a =>
            a.status === 'cancelled'
        ).length,
        completed: appointments.filter(a =>
            a.status === 'completed'
        ).length,
        customerBookings: appointments.filter(a =>
            a.customerBooking?.isCustomerBooking
        ).length,
        byType: {
            appointment: appointments.filter(a => a.entryType === 'appointment').length,
            event: appointments.filter(a => a.entryType === 'event').length,
            task: appointments.filter(a => a.entryType === 'task').length,
            reminder: appointments.filter(a => a.entryType === 'reminder').length,
        },
        byStatus: {
            scheduled: appointments.filter(a => a.status === 'scheduled').length,
            confirmed: appointments.filter(a => a.status === 'confirmed').length,
            cancelled: appointments.filter(a => a.status === 'cancelled').length,
            completed: appointments.filter(a => a.status === 'completed').length,
        }
    };

    res.json(
        new ApiResponse(200, stats, 'Appointment statistics fetched successfully')
    );
});

export default {
    createAppointment,
    getAppointments,
    getCustomerBookings,
    getCustomerHistory,
    getDateStatistics,
    syncWithGoogleCalendar,
    getAppointmentById,
    updateAppointment,
    cancelAppointment,
    deleteAppointment,
    handleGuestResponse,
    getAppointmentStats,
    createPublicTestDriveBooking
};