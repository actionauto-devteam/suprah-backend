/**
 * Time-off requests — mounted at /api/crm/hr/time-off.
 * Must stay ABOVE "/crm" so crm.route does not swallow these paths.
 */
import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import * as c from '../controllers/teamShifts.controller';

const router = express.Router();
router.use(crmAuth());

router.post('/', c.createTimeOff);
router.get('/', c.listTimeOff);
router.patch('/:id/review', c.reviewTimeOff);
router.patch('/:id/cancel', c.cancelTimeOff);

export default router;
