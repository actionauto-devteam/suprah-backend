import express from "express";
import crmAuth from "../middleware/crmAuth.middleware";
import * as ctrl from "../controllers/communication.controller";
import * as recording from '../controllers/callRecording.controller';
import { listRoutingConfigs, saveRoutingConfig } from '../controllers/callRoutingConfig.controller';
import { uploadTextFiles } from '../middleware/text-file-upload.middleware';

const router = express.Router();
router.use((req, res, next) => {
  if (req.path.startsWith('/record') || /^\/calls\/[^/]+\/recording(?:\/|$)/.test(req.path)) res.setHeader('Cache-Control', 'private, no-store');
  next();
});

router.get('/recordings/media/:id', recording.mediaSession);
router.use(crmAuth());
router.get('/recording-access', recording.getAccess);
router.get('/recording-settings', recording.getSettings);
router.put('/recording-settings', recording.saveSettings);
router.put('/recording-grants', recording.saveGrant);
router.get('/calls/:id/recording', recording.getCallRecording);
router.post('/calls/:id/recording/control', recording.control);
router.get('/recording-shares/:id', recording.resolveShare);
router.delete('/recording-shares/:id', recording.revokeShare);
router.get('/recordings', recording.listRecordings);
router.get('/recordings/:id', recording.getRecording);
router.post('/recordings/:id/review', recording.reviewRecording);
router.post('/recordings/:id/retry', recording.retryImport);
router.delete('/recordings/:id', recording.removeRecording);
router.post('/recordings/:id/shares', recording.createShare);
router.post('/recordings/:id/media-session', recording.createMediaSession);

router.get('/ivr-configs', listRoutingConfigs);
router.post('/ivr-configs', saveRoutingConfig);
router.put('/ivr-configs/:id', saveRoutingConfig);

router.get("/conversations", ctrl.listConversations);
router.get("/threads/by-phone", ctrl.getThreadByPhone);
router.post("/messages", uploadTextFiles, ctrl.sendMessage);
router.get("/messages/:id/media/:index", ctrl.getMessageMedia);
router.get("/lookup", ctrl.lookupCaller);
router.get("/calls/ringing", ctrl.listRingingCalls);
router.get("/calls/active", ctrl.listActiveCalls);
router.post("/calls/log", ctrl.logClientCall);
router.get("/calls", ctrl.listCalls);
router.post("/rtc/token", ctrl.getRtcToken);
router.get("/customers/:customerId/thread", ctrl.getCustomerThread);
router.get("/leads/:leadId/timeline", ctrl.getLeadTimeline);
router.post("/leads/:leadId/ai-pause", ctrl.pauseSmsAi);
router.post("/leads/:leadId/ai-resume", ctrl.resumeSmsAi);

router.get("/conversations/:id/messages", ctrl.getConversationMessages);
router.post("/conversations/:id/reply", ctrl.replyToConversation);
router.post("/calls/:id/claim", ctrl.claimCall);
router.post("/calls/:id/answered", ctrl.confirmCallAnswered);
router.post("/calls/:id/quality", ctrl.reportCallQuality);

export default router;
