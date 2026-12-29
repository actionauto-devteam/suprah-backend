import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import {
  getDealHandoff,
  inviteBuyer,
  resendBuyerInvite,
  revokeBuyerInvite,
} from '../controllers/financeOfficeHandoff.controller';

const router = express.Router();

router.use(crmAuth());

router.get('/deals/:dealId', getDealHandoff);
router.post('/deals/:dealId/invite', inviteBuyer);
router.post('/deals/:dealId/resend', resendBuyerInvite);
router.post('/deals/:dealId/revoke', revokeBuyerInvite);

export default router;
