import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import { createBookingLinkHandler, getBookingSettingsHandler, saveBookingSettingsHandler } from '../controllers/onlineBooking.controller';

const router = express.Router();

router.use(crmAuth());
router.get('/settings', getBookingSettingsHandler);
router.put('/settings', saveBookingSettingsHandler);
router.post('/links', createBookingLinkHandler);

export default router;
