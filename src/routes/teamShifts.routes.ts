/**
 * Team shifts and availability — mounted at /api/crm/hr/shifts.
 * Must stay ABOVE "/crm" so crm.route does not swallow these paths.
 */
import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import * as c from '../controllers/teamShifts.controller';

const router = express.Router();
router.use(crmAuth());

router.get('/board', c.getBoard);
router.get('/week', c.getWeek);
router.get('/schedules', c.listSchedules);
router.put('/schedules/:userId', c.updateSchedule);
router.post('/schedules/bulk', c.bulkUpdateSchedules);
router.put('/overrides', c.upsertOverride);

export default router;
