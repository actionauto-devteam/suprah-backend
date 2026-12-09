import { Router } from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import {
  listPriceDropLogs,
  getPriceDropLog,
  getPriceDropSettings,
  updatePriceDropSettings,
} from '../controllers/priceDropEmail.controller';

const router = Router();

router.use(crmAuth());

router.get('/', listPriceDropLogs);
router.get('/settings', getPriceDropSettings);
router.put('/settings', updatePriceDropSettings);
router.get('/:id', getPriceDropLog);

export default router;
