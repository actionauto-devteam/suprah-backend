import { Router } from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import suprahMeetController from '../controllers/suprahMeet.controller';
import { testMeetingDevicePush } from '../controllers/suprahMeetPush.controller';
import { previewUnusedMeetings, removeUnusedMeetings } from '../controllers/suprahMeetCleanup.controller';
import dealDesk from '../controllers/suprahMeetDealDesk.controller';
import experience from '../controllers/suprahMeetExperience.controller';
import dealLinks from '../controllers/suprahMeetDealLink.controller';
import { bootMeetRealtime } from '../socket/meet.socket';

bootMeetRealtime();

// NOTE: if your existing route file imports the auth middleware differently
// (named import / different filename), keep YOUR import + router.use line and
// just make sure every route below exists.

const router = Router();

// ── Public guest endpoints (NO auth — guests have no Suprah account). The
// guest pass JWT inside each request scopes them to one meeting code. ──
router.post('/guest/:code/request', suprahMeetController.guestRequest);
router.post('/guest/:code/join',    suprahMeetController.guestJoin);
router.post('/guest/:code/leave',   suprahMeetController.guestLeave);
router.post('/guest/:code/heartbeat', suprahMeetController.guestHeartbeat);
router.post('/guest/:code/captions', suprahMeetController.guestCaptions);
router.post('/guest/:code/layout', experience.guestSetLayout);
router.post('/guest/:code/audio', experience.guestSetAudioPolicy);
router.post('/guest/:code/hand', experience.guestSetHand);
router.post('/guest/:code/reactions', experience.guestSendReaction);
router.get('/guest/:code/roster',   suprahMeetController.guestRoster);
router.get('/guest/recording/:code', suprahMeetController.recordingAccess); // token-gated

// Customer meeting links (NO auth). The token is the credential; the short
// MEET- code is not accepted here.
router.get('/deal-links/:token', dealLinks.preview);
router.post('/deal-links/:token/request', dealLinks.guestRequest);

// ── Public Deal Desk (NO auth). Scoped to one organization; never returns
// room passwords. Entering a room requires its password and issues a
// Deal Desk guest pass that the guest endpoints above accept. ──
router.get('/deal-desk/public/:org/rooms',               dealDesk.publicListRooms);
router.post('/deal-desk/public/:org/rooms/:code/enter',  dealDesk.publicEnterRoom);
router.get('/deal-desk/public/:org/rooms/:code/queue',   dealDesk.publicQueueStatus);
router.post('/deal-desk/public/:org/rooms/:code/leave',  dealDesk.publicLeaveQueue);

router.use(crmAuth());

// Deal Desk management (rep). Admit / decline use /meetings/:code/waiting/:userId.
router.get('/deal-desk/rooms',                 dealDesk.listRooms);
router.post('/deal-desk/rooms',                dealDesk.createRoom);
router.patch('/deal-desk/rooms/:code',         dealDesk.updateRoom);
router.delete('/deal-desk/rooms/:code',        dealDesk.closeRoom);
router.post('/deal-desk/rooms/:code/reopen',   dealDesk.reopenRoom);

router.post('/device-notifications/test', testMeetingDevicePush);
router.get('/unused-schedules', previewUnusedMeetings);
router.delete('/unused-schedules', removeUnusedMeetings);

router.post('/meetings',                        suprahMeetController.createMeeting);
router.get('/meetings',                         suprahMeetController.listMeetings);
router.get('/alerts',                           suprahMeetController.getAlerts);
router.get('/meetings/:code',                   suprahMeetController.getMeeting);
router.get('/meetings/:code/people',            suprahMeetController.getPeople);
router.patch('/meetings/:code',                 suprahMeetController.updateMeeting);
router.delete('/meetings/:code',                suprahMeetController.deleteMeeting);

// Waiting room
router.post('/meetings/:code/request-join',     suprahMeetController.requestJoin);
router.get('/meetings/:code/waiting',           suprahMeetController.getWaiting);
router.post('/meetings/:code/waiting/:userId',  suprahMeetController.respondWaiting);

router.post('/meetings/:code/join',             suprahMeetController.joinMeeting);
router.post('/meetings/:code/leave',            suprahMeetController.leaveMeeting);
router.post('/meetings/:code/heartbeat',        suprahMeetController.heartbeatMeeting);
router.post('/meetings/:code/end',              suprahMeetController.endMeeting);
router.post('/meetings/:code/participants/:participantId/audio', suprahMeetController.setParticipantAudio);
router.post('/meetings/:code/participants/:participantId/remove', suprahMeetController.removeParticipant);
router.post('/meetings/:code/layout', experience.setLayout);
router.post('/meetings/:code/audio', experience.setAudioPolicy);
router.post('/meetings/:code/hand', experience.setHand);
router.post('/meetings/:code/reactions', experience.sendReaction);
router.post('/meetings/:code/captions',         suprahMeetController.setCaptions);
router.post('/meetings/:code/recording/start',  suprahMeetController.startRecording);
router.post('/meetings/:code/recording/stop',   suprahMeetController.stopRecording);
router.get('/meetings/:code/recordings',        suprahMeetController.getRecordings);
router.get('/meetings/:code/distribution',      suprahMeetController.getDistribution);
router.post('/meetings/:code/distribute',       suprahMeetController.distributeRecording);
router.post('/meetings/:code/ai/process',       suprahMeetController.processAi);
router.get('/meetings/:code/ai',                suprahMeetController.getAi);

export default router;
