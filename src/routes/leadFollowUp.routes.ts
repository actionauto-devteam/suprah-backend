import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import { createLeadFollowUp, listLeadFollowUps, markLeadFollowUpDone, removeLeadFollowUp } from '../controllers/leadFollowUp.controller';

const router = express.Router();

router.use(crmAuth());

router.get('/', listLeadFollowUps);
router.post('/', createLeadFollowUp);
router.post('/:id/done', markLeadFollowUpDone);
router.delete('/:id', removeLeadFollowUp);

export default router;
