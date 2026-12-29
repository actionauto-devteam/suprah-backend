import { Router } from 'express';
import auth from '../middleware/auth.middleware';
import { requireOrg } from '../middleware/org.middleware';
import {
  deleteValuationKey,
  getAdminSettings,
  getHeldValuations,
  getShoppingAudit,
  getStaffInterests,
  getStaffShoppingCustomers,
  getValuationKeys,
  postEnableFeature,
  postReviewHeldValuation,
  postStaffMileageCorrection,
  postStaffValuation,
  postValuationKey,
  putAdminSettings,
} from '../controllers/shoppingEstimateAdmin.controller';

const router = Router();

router.use(auth());
router.use(requireOrg);

router.get('/settings', getAdminSettings);
router.put('/settings', putAdminSettings);
router.post('/settings/enabled', postEnableFeature);
router.post('/valuations', postStaffValuation);
router.get('/customers', getStaffShoppingCustomers);
router.post('/customers/:userId/mileage', postStaffMileageCorrection);
router.get('/valuations/held', getHeldValuations);
router.post('/valuations/:valuationId/review', postReviewHeldValuation);
router.get('/keys', getValuationKeys);
router.post('/keys', postValuationKey);
router.delete('/keys/:keyId', deleteValuationKey);
router.get('/audit', getShoppingAudit);
router.get('/interests', getStaffInterests);

export default router;
