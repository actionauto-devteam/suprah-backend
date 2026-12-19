/**
 * Public customer turn-car routes — mounted at /api/public/turn-cars.
 * No auth. 30 requests per minute per IP.
 */
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { getPublicTurnCars, postPublicTurnCarPick } from '../controllers/dealDeskTurnCarsPublic.controller';

const limiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip || ''),
  message: { success: false, message: 'Too many requests. Please wait a minute and try again.' },
});

const router = express.Router();
router.use(limiter);
router.get('/:token', getPublicTurnCars);
router.post('/:token/pick', postPublicTurnCarPick);

export default router;
