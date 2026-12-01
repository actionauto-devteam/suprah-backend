import express from 'express';
import { customerFeedbackLimiter } from '../middleware/rate-limit.middleware';
import { bookPublicHandler, getPublicBookingHandler } from '../controllers/onlineBooking.controller';

const router = express.Router();

router.get('/:token', customerFeedbackLimiter, getPublicBookingHandler);
router.post('/:token', customerFeedbackLimiter, bookPublicHandler);

export default router;
