/**
 * Approval-accuracy routes. Mounted on the Deal Desk router, which already
 * requires CRM auth. Registered paths:
 *   POST /deals/:id/outcome
 *   GET  /deals/:id/outcome
 *   GET  /approval-accuracy
 *   GET  /approval-accuracy/summary
 *   GET  /lenders/track-record
 *   POST /lender-rules/:ruleId/review-clear
 */
import { Router } from 'express';
import * as c from '../controllers/dealDeskApprovalAccuracy.controller';

const router = Router();

router.post('/deals/:id/outcome', c.postOutcome);
router.get('/deals/:id/outcome', c.getOutcome);
router.get('/approval-accuracy/summary', c.getAccuracySummary);
router.get('/approval-accuracy', c.getAccuracy);
router.get('/lenders/track-record', c.getLenderTrackRecord);
router.post('/lender-rules/:ruleId/review-clear', c.clearLenderRuleReview);

export default router;
