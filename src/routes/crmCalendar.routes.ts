import express from 'express';
import crmCalendarController from '../controllers/crmCalendar.controller';
import crmAuth from '../middleware/crmAuth.middleware';
import { getAppointmentLocations } from '../controllers/appointmentPlace.controller';
import { getAppointmentAccess, getAppointmentCars, getAppointmentStaff } from '../controllers/appointmentAccess.controller';
import { sendAppointmentsToGoogle, sendToGoogleLimiter } from '../controllers/appointmentGoogle.controller';

const router = express.Router();

router.get('/callback', crmCalendarController.callback);

router.use(crmAuth());

router.get('/auth', crmCalendarController.connect);
router.get('/status', crmCalendarController.getStatus);
router.get('/team', crmCalendarController.getTeamStatus);
router.get('/booked-today', crmCalendarController.getBookedToday);
router.get('/appointment-locations', getAppointmentLocations);
router.get('/appointment-staff', getAppointmentStaff);
router.get('/appointments', crmCalendarController.getAppointments);
router.post('/appointments', crmCalendarController.createAppointment);
router.get('/appointments/:id/access', getAppointmentAccess);
router.get('/appointments/:id/cars', getAppointmentCars);
router.post('/appointments/send-to-google', sendToGoogleLimiter, sendAppointmentsToGoogle);
router.put('/appointments/:id', crmCalendarController.updateAppointment);
router.post('/appointments/:id/cancel', crmCalendarController.cancelAppointment);
router.post('/appointments/:id/status', crmCalendarController.updateStatus);
router.delete('/appointments/:id', crmCalendarController.deleteAppointment);
router.post('/sync', crmCalendarController.sync);
router.post('/disconnect', crmCalendarController.disconnect);


export default router;
