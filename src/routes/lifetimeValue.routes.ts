import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import {
  getLifetimeValueCohortsHandler,
  getLifetimeValueSettingsHandler,
  patchLifetimeValueSettingsHandler,
  postLifetimeValueBackfillHandler,
} from '../controllers/lifetimeValue.controller';

const router = express.Router();

router.use(crmAuth());
router.get('/settings', getLifetimeValueSettingsHandler);
router.patch('/settings', patchLifetimeValueSettingsHandler);
router.get('/cohorts', getLifetimeValueCohortsHandler);
router.post('/backfill', postLifetimeValueBackfillHandler);

export default router;
