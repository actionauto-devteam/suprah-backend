import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import * as c from '../controllers/onboardingChecklist.controller';

const router = express.Router();
router.use(crmAuth());

router.get('/templates', c.listTemplates);
router.put('/templates', c.upsertTemplate);
router.get('/', c.listChecklists);
router.get('/:id', c.getChecklist);
router.patch('/:id/items/:itemId', c.updateChecklistItem);

export default router;
