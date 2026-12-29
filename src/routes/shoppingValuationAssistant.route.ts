import { Router } from 'express';
import { requireShoppingValuationKey } from '../middleware/shoppingValuationAuth.middleware';
import { listValuationJobs, submitValuationJob } from '../controllers/shoppingValuationAssistant.controller';

const router = Router();

router.get('/jobs', requireShoppingValuationKey('valuation:list'), listValuationJobs);
router.post('/jobs/:lookupId', requireShoppingValuationKey('valuation:submit'), submitValuationJob);

export default router;
