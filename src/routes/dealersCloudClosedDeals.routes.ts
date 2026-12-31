import { Router } from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import { requireCrmAdminManagerOwner } from '../middleware/crmAdminManager.middleware';
import {
  clearDealersCloudClosedDealOverride,
  listDealersCloudClosedDeals,
  patchDealersCloudClosedDealOverride,
} from '../controllers/dealersCloudClosedDeals.controller';

const router = Router();

router.use(crmAuth());
router.use(requireCrmAdminManagerOwner);

router.get('/', listDealersCloudClosedDeals);
router.patch('/:dealId/override', patchDealersCloudClosedDealOverride);
router.delete('/:dealId/override', clearDealersCloudClosedDealOverride);
router.patch('/:dealId/override/clear', clearDealersCloudClosedDealOverride);

export default router;
