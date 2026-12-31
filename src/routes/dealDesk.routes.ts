/**
 * Deal Desk routes — mounted at /api/crm/deal-desk (see routes/index.ts).
 * Must be registered ABOVE "/crm" so crm.route's dynamic routes don't
 * shadow it (same rule as /crm/communications, /crm/contacts, …).
 */
import express from 'express';
import multer from 'multer';
import crmAuth from '../middleware/crmAuth.middleware';
import { requireMobileAiConsent } from '../middleware/requireMobileAiConsent.middleware';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/dealDesk.controller';
import * as lenderRules from '../controllers/dealDeskLenderRules.controller';
import * as lenderNotes from '../controllers/dealDeskLenderNotes.controller';
import * as dc from '../controllers/dealDeskDcHandoff.controller';
import * as customerStatus from '../controllers/dealDeskCustomerStatus.controller';
import dealMeetings from '../controllers/suprahMeetDealLink.controller';
import * as vt from '../controllers/vehicleTransfer.controller';
import { bootDealDesk } from '../services/dealDesk/boot';
import approvalAccuracy from './dealDeskApprovalAccuracy.routes';
import * as turnCars from '../controllers/dealDeskTurnCars.controller';

bootDealDesk();

const ALLOWED_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIMES.has(file.mimetype)) cb(null, true);
    else cb(new ApiError(400, 'Upload a PDF or a photo (JPG, PNG, WEBP, HEIC).') as any);
  },
});

const router = express.Router();
router.use(crmAuth());
router.use(approvalAccuracy);

router.get('/me', c.getBootstrap);
router.post('/quote', c.quoteHandler);
router.get('/rate-guide', c.rateGuideHandler);
router.get('/metrics', c.getMetrics);

router.get('/deals', c.listDeals);
router.post('/deals', c.createDeal);
// Before /deals/:id so "from-lead", "stock-check", and "by-number" are never treated as a deal id.
router.post('/deals/from-lead/:leadId', c.startDealFromLead);
router.get('/deals/stock-check', c.stockCheck);
router.get('/deals/lookup', c.lookupDealsHandler);
router.get('/deals/by-number/:dealNumber', dc.getDealByNumber);
router.get('/duplicates/likely', c.likelyDuplicatesHandler);
router.post('/duplicates/close-bulk', c.bulkCloseDuplicatesHandler);
router.get('/dc-handoffs', dc.listDcHandoffs);
router.post('/deals/:id/dc-handoff', dc.requestDcHandoff);
router.patch('/deals/:id/dc-handoff', dc.updateDcHandoff);
router.post('/deals/:id/customer-status-link', customerStatus.createCustomerStatusLink);
router.delete('/deals/:id/customer-status-link', customerStatus.revokeCustomerStatusLinkHandler);
router.post('/deals/:id/customer-status-text', customerStatus.textCustomerStatus);
router.get('/deals/:id/reassign-options', turnCars.getReassignOptions);
router.post('/deals/:id/reassign-vehicle', turnCars.postReassignVehicle);
router.get('/deals/:id/turn-cars', turnCars.getTurnCarsHandler);
router.post('/deals/:id/turn-cars/select', turnCars.postTurnCarSelect);
router.post('/deals/:id/turn-cars/recalculate', turnCars.postTurnCarsRecalculate);
router.post('/deals/:id/turn-cars-link', turnCars.postTurnCarsLink);
router.delete('/deals/:id/turn-cars-link', turnCars.deleteTurnCarsLink);
router.post('/deals/:id/turn-cars-link/shared', turnCars.postTurnCarsLinkShared);
router.post('/deals/:id/turn-cars-text', turnCars.postTurnCarsText);
router.get('/deals/:id/backend-profit-prefill', c.backendProfitPrefillHandler);
router.get('/deals/:id', c.getDeal);
router.get('/deals/:id/dc-match-debug', c.dcMatchDebugHandler);
router.get('/deals/:id/fm-clock', c.getFmClockHandler);
router.post('/deals/:id/fm-clock/test-expire', c.testExpireFmClockHandler);
router.get('/fm-clock/scoreboard', c.fmClockScoreboardHandler);
router.post('/fm-clock/test-deal', c.createFmClockTestDealHandler);
router.delete('/fm-clock/test-deal/:id', c.deleteFmClockTestDealHandler);
router.post('/fm-clock/restore', c.restoreFmClockHandler);
router.get('/deals/:id/auto-advance', c.getAutoAdvance);
router.post('/deals/:id/auto-advance/pause', c.pauseAutoAdvance);
router.post('/deals/:id/auto-advance/resume', c.resumeAutoAdvance);
router.post('/deals/:id/meetings', dealMeetings.create);
router.get('/deals/:id/meetings', dealMeetings.list);
router.post('/deals/:id/meetings/:code/revoke', dealMeetings.revoke);
router.patch('/deals/:id', c.updateDeal);
router.delete('/deals/:id', c.deleteDraftDeal);
router.post('/deals/:id/submit', c.submitDeal);
router.post('/deals/:id/pickup', c.pickupDeal);
router.post('/deals/:id/return', c.returnToQueue);
router.post('/deals/:id/analyze', requireMobileAiConsent, c.analyzeDealHandler);
router.post('/deals/:id/request-info', c.requestInfo);
router.post('/deals/:id/approve', c.approveDeal);
router.post('/deals/:id/offer/accept', c.acceptOfferHandler);
router.post('/deals/:id/offer/decline', c.declineOfferHandler);
router.post('/deals/:id/release', c.releaseHandler);
router.post('/deals/:id/stage', c.changeStage);
router.post('/deals/:id/release-held-car', c.releaseHeldCarHandler);
router.post('/deals/:id/stage/back', c.moveStageBack);
router.post('/deals/:id/undo-funded', c.undoFunded);
router.post('/deals/:id/start-fi', c.startFi);
router.post('/deals/:id/dead', c.markDead);
router.post('/deals/:id/restore', c.restoreDead);
router.post('/deals/:id/duplicate', c.closeAsDuplicate);
router.post('/deals/:id/duplicate/reopen', c.reopenDuplicate);
router.post('/deals/:id/reveal-ssn', c.revealSsn);
router.post('/deals/:id/assign', c.assignDealHandler);
router.post('/deals/:id/claim', c.claimHandler);
router.post('/deals/:id/take-salesperson', c.takeSalespersonHandler);
router.post('/deals/:id/select-lender', c.selectLenderHandler);
router.post('/deals/:id/back', c.backStepHandler);
router.get('/deals/:id/summary.pdf', c.summaryPdfHandler);

router.post('/deals/:id/documents', upload.single('file'), c.uploadDocument);
router.get('/deals/:id/documents/:docId', c.getDocument);
router.delete('/deals/:id/documents/:docId', c.deleteDocument);

router.get('/deals/:id/messages', c.listMessages);
router.post('/deals/:id/messages', c.postMessage);

router.get('/fm', c.getPresence);
router.post('/fm/availability', c.updateAvailability);

router.get('/settings', c.getSettingsHandler);
router.put('/settings', c.updateSettingsHandler);
router.get('/people', c.listPeople);

router.get('/lenders', c.listLenders);
router.post('/lenders', c.createLender);
router.post('/lenders/import-partners', c.importPartnerLenders);
router.put('/lenders/:lenderId', c.updateLender);
router.delete('/lenders/:lenderId', c.deleteLender);

router.get('/lender-rules', lenderRules.listLenderRules);
router.post('/lender-rules/seed', lenderNotes.seedLenderRules);
router.post('/lender-rules/proposals', lenderRules.proposeLenderRule);
router.post('/lender-rules', lenderRules.proposeLenderRule);
router.get('/lender-rules/:ruleId/history', lenderRules.lenderRuleHistory);
router.post('/lender-rules/:ruleId/approve', lenderRules.approveLenderRule);
router.post('/lender-rules/:ruleId/reject', lenderRules.rejectLenderRule);
router.post('/lender-rules/:ruleId/expire', lenderRules.expireLenderRule);
router.post('/lender-rules/:ruleId/verify', lenderRules.verifyLenderRule);
router.get('/lender-rules/:ruleId', lenderRules.getLenderRule);
router.patch('/lender-rules/:ruleId', lenderRules.updateLenderRule);
router.delete('/lender-rules/:ruleId', lenderRules.deleteLenderRule);

router.get('/lender-notes', lenderNotes.listLenderNotes);
router.post('/lender-notes', lenderNotes.createLenderNote);
router.patch('/lender-notes/:noteId', lenderNotes.updateLenderNote);
router.delete('/lender-notes/:noteId', lenderNotes.deleteLenderNote);

/* Vehicle transfers — the lot "order line" (same auth, prefix and socket namespace) */
router.get('/transfers', vt.getBoard);
router.post('/transfers', vt.createTransfer);
router.get('/transfers/stats', vt.getTransferStats);
router.put('/transfers/settings', vt.updateTransferSettings);
router.get('/transfers/people', vt.listTransferPeople);
router.get('/transfers/notes', vt.listNotes);
router.post('/transfers/notes', vt.createNote);
router.patch('/transfers/notes/:noteId', vt.updateNote);
router.delete('/transfers/notes/:noteId', vt.deleteNote);
router.post('/transfers/up-next', vt.upNext);
router.get('/transfers/:id', vt.getTransfer);
router.patch('/transfers/:id', vt.updateTransfer);
router.post('/transfers/:id/start', vt.startTransfer);
router.post('/transfers/:id/complete', vt.completeTransfer);
router.post('/transfers/:id/release', vt.releaseTransfer);
router.post('/transfers/:id/cancel', vt.cancelTransfer);
router.post('/transfers/:id/move', vt.moveTransfer);

export default router;
