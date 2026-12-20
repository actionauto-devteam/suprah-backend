import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import * as ctrl from '../controllers/aiSalesRep.controller';

const router = express.Router();

router.use(crmAuth());

router.get('/', ctrl.getSalesRepSettings);
router.patch('/', ctrl.patchSalesRepSettings);
router.get('/coaching', ctrl.listSalesRepCoaching);
router.post('/coaching', ctrl.createSalesRepCoaching);
router.delete('/coaching/:id', ctrl.deleteSalesRepCoaching);

export default router;
