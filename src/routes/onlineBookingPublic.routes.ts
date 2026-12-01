import express from 'express';
import { customerFeedbackLimiter } from '../middleware/rate-limit.middleware';
import { bookPublicHandler, cancelPublicHandler, changePublicHandler, getPublicBookingHandler } from '../controllers/onlineBooking.controller';

const router = express.Router();

router.get('/:token', customerFeedbackLimiter, getPublicBookingHandler);
router.post('/:token', customerFeedbackLimiter, bookPublicHandler);
router.post('/:token/change', customerFeedbackLimiter, changePublicHandler);
router.post('/:token/cancel', customerFeedbackLimiter, cancelPublicHandler);

export default router;
