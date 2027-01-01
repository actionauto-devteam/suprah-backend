import express, { RequestHandler } from 'express';
import multer from 'multer';
import supraSpaceController from '../controllers/supraspace.controller';
import supraSpaceMentionGroupController from '../controllers/supraspaceMentionGroup.controller';
import crmAuth from '../middleware/crmAuth.middleware';
import mainAuth from '../middleware/auth.middleware';
import { ApiError } from '../utils/ApiError';

const router = express.Router();

const SUPRA_SPACE_MAX_UPLOAD_FILES = 10;
const SUPRA_SPACE_MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;
const SUPRA_SPACE_MAX_VIDEO_FILE_SIZE_BYTES = 100 * 1024 * 1024;
const SUPRA_SPACE_VIDEO_EXTENSIONS = /\.(mp4|mov|webm|m4v|avi|mkv|wmv|flv|3gp|mpeg|mpg|ogv)$/i;

function getSupraSpaceFiles(files: any, field = 'files'): Express.Multer.File[] {
  if (Array.isArray(files)) return field === 'files' ? files : [];
  return Array.isArray(files?.[field]) ? files[field] : [];
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: SUPRA_SPACE_MAX_VIDEO_FILE_SIZE_BYTES,
    files: SUPRA_SPACE_MAX_UPLOAD_FILES * 2,
  },
});

const uploadFiles: RequestHandler = (req, res, next) => {
  upload.fields([
    { name: 'files', maxCount: SUPRA_SPACE_MAX_UPLOAD_FILES },
    { name: 'thumbnails', maxCount: SUPRA_SPACE_MAX_UPLOAD_FILES },
  ])(req, res, (err: any) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE')
        return next(new ApiError(400, 'Attachments must be 25 MB or smaller (100 MB for videos).'));
      if (err.code === 'LIMIT_FILE_COUNT')
        return next(new ApiError(400, `You can attach up to ${SUPRA_SPACE_MAX_UPLOAD_FILES} files.`));
      return next(new ApiError(400, err.message));
    }
    return next(new ApiError(400, err?.message || 'Failed to process uploaded files.'));
  });
};

// ─── Multer: channel avatar (single image, field name 'avatar') ──────────────

const uploadAvatarImage: RequestHandler = (req, res, next) => {
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  }).single('avatar')(req, res, (err: any) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return next(new ApiError(400, 'Channel photo must be 8 MB or smaller.'));
    }
    return next(new ApiError(400, err?.message || 'Failed to process the image.'));
  });
};

// ─── Per-file size validation (video vs. non-video) ──────────────────────────

const validateUploadedFiles: RequestHandler = (req, _res, next) => {
  const files = getSupraSpaceFiles(req.files);
  const thumbnails = getSupraSpaceFiles(req.files, 'thumbnails');
  for (const file of files) {
    const isVideo =
      file.mimetype?.startsWith('video/') ||
      SUPRA_SPACE_VIDEO_EXTENSIONS.test(file.originalname);
    const maxBytes = isVideo
      ? SUPRA_SPACE_MAX_VIDEO_FILE_SIZE_BYTES
      : SUPRA_SPACE_MAX_FILE_SIZE_BYTES;
    if (file.size > maxBytes) {
      return next(
        new ApiError(
          400,
          `${file.originalname} exceeds ${isVideo ? '100 MB (video limit)' : '25 MB'}.`
        )
      );
    }
  }
  for (const file of thumbnails) {
    if (!file.mimetype?.startsWith('image/') || file.size > 3 * 1024 * 1024) {
      return next(new ApiError(400, 'Video thumbnail could not be processed.'));
    }
  }
  return next();
};

// ─── Auth gate (all SupraSpace routes require CRM login) ─────────────────────

router.post('/session-token', mainAuth(), supraSpaceController.getSessionToken);

router.use(crmAuth());

// ─── Users / presence ────────────────────────────────────────────────────────

router.get('/users',  supraSpaceController.getCrmUsers);
router.get('/active', supraSpaceController.getActiveUsers);
router.patch('/me/status', supraSpaceController.updateMyStatus);

// ─── Mention groups / autocomplete ───────────────────────────────────────────

router.get('/mentions', supraSpaceMentionGroupController.searchMentions);
router.get('/mention-groups', supraSpaceMentionGroupController.listGroups);
router.post('/mention-groups', supraSpaceMentionGroupController.createGroup);
router.get('/mention-groups/:id', supraSpaceMentionGroupController.getGroup);
router.patch('/mention-groups/:id', supraSpaceMentionGroupController.updateGroup);
router.delete('/mention-groups/:id', supraSpaceMentionGroupController.removeGroup);

// ─── Global message search ───────────────────────────────────────────────────

router.get('/search', supraSpaceController.searchMessages);
router.get('/gifs', supraSpaceController.searchGifs);
router.post('/daypulse-report', supraSpaceController.postDayPulseReport);

// ─── Conversations ────────────────────────────────────────────────────────────

router.get('/conversations',                supraSpaceController.getConversations);
router.post('/conversations/direct',        supraSpaceController.getOrCreateDirect);
router.post('/conversations/group',         supraSpaceController.createGroup);
router.patch('/conversations/:id',          supraSpaceController.updateConversation);
router.patch('/conversations/:id/grok',     supraSpaceController.setChannelGrok);
router.post('/conversations/:id/avatar',    uploadAvatarImage, supraSpaceController.updateAvatar);
router.delete('/conversations/:id',         supraSpaceController.deleteConversation);
router.post('/conversations/:id/archive',   supraSpaceController.archiveConversation);
router.post('/conversations/:id/mark-unread', supraSpaceController.markConversationUnread);
router.post('/conversations/:id/pin',       supraSpaceController.pinConversation);
router.patch('/conversations/:id/notifications', supraSpaceController.updateConversationNotifications);
router.patch('/conversations/:id/theme',    supraSpaceController.setTheme);
router.patch('/conversations/:id/member-settings', supraSpaceController.updateMemberSettings);

// ─── Messages ─────────────────────────────────────────────────────────────────

router.get('/conversations/:id/messages',   supraSpaceController.getMessages);
router.get('/conversations/:id/messages/:messageId', supraSpaceController.getDeliveredMessage);
router.get('/conversations/:id/attachments', supraSpaceController.getConversationAttachments);
router.get('/conversations/:id/pinned-messages', supraSpaceController.getPinnedMessages);
router.get('/conversations/:id/thread-report', supraSpaceController.getConversationThreadReport);
router.get('/conversations/:id/search',     supraSpaceController.searchInConversation);
router.post('/conversations/:id/messages',  supraSpaceController.sendMessage);
router.post('/messages/:messageId/react',   supraSpaceController.reactToMessage);
router.post('/messages/:messageId/pin',     supraSpaceController.pinMessage);
router.patch('/messages/:messageId',        supraSpaceController.editMessage);
router.patch('/messages/:messageId/attachments', uploadFiles, validateUploadedFiles, supraSpaceController.replaceMessageAttachments);
router.delete('/messages/:messageId',       supraSpaceController.deleteMessage);

// ─── Polls & events ───────────────────────────────────────────────────────────

router.post('/conversations/:id/poll',          supraSpaceController.createPoll);
router.post('/messages/:messageId/poll/vote',   supraSpaceController.votePoll);
router.post('/conversations/:id/event',         supraSpaceController.createEvent);
router.post('/messages/:messageId/event/rsvp',  supraSpaceController.rsvpEvent);

// ─── Spaces ───────────────────────────────────────────────────────────────────

router.get('/spaces',                              supraSpaceController.getSpaces);
router.post('/spaces',                             supraSpaceController.createSpace);
router.patch('/spaces/:id',                        supraSpaceController.updateSpace);
router.delete('/spaces/:id',                       supraSpaceController.deleteSpace);
router.patch('/conversations/:id/space',           supraSpaceController.moveConversationToSpace);

// ─── Voice message audio stream ──────────────────────────────────────────────

router.get('/conversations/:id/messages/:msgId/voice', supraSpaceController.streamVoiceMessage);

// ─── File / voice uploads ─────────────────────────────────────────────────────

const uploadMiddlewareChain = [
  uploadFiles,
  validateUploadedFiles,
  supraSpaceController.uploadAttachment,
] as const;

router.post('/conversations/:id/upload', ...uploadMiddlewareChain);
router.post('/:id/upload',               ...uploadMiddlewareChain); 

export default router;
