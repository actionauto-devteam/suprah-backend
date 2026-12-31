import express from 'express';
import multer from 'multer';
import crmAuth from '../middleware/crmAuth.middleware';
import { requireMobileAiConsent } from '../middleware/requireMobileAiConsent.middleware';
import supraLeoController from '../controllers/supraLeo.controller';

const router = express.Router();

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

router.use(crmAuth());

router.get('/status', supraLeoController.getStatus);

router.post('/chat', requireMobileAiConsent, supraLeoController.chat);
router.get('/chat/history', supraLeoController.getChatHistory);
router.delete('/chat/history', supraLeoController.clearChatHistory);

router.post('/summarize', requireMobileAiConsent, supraLeoController.summarizeConversation);
router.post('/draft', requireMobileAiConsent, supraLeoController.draftReply);
router.post('/draft-lead-reply', requireMobileAiConsent, supraLeoController.draftLeadReply);
router.post('/refine', requireMobileAiConsent, supraLeoController.refineMessage);

router.get('/reminders/:module', supraLeoController.getReminders);
router.get('/context/:module', supraLeoController.getModuleContext);

router.post('/transcribe-chunk', requireMobileAiConsent, audioUpload.single('audio'), supraLeoController.transcribeChunk);

router.get('/prepare-message/:leadId', requireMobileAiConsent, supraLeoController.prepareMessage);
router.post('/prepare-thread-message', requireMobileAiConsent, supraLeoController.prepareThreadMessage);

export default router;
