/**
 * One Room (2026-12-04), mounted at /api/crm/one-room, ABOVE "/crm" (see
 * routes/index.ts). Every route except /me needs One Room access, checked
 * fresh each time (utils/oneRoomAccess). Requesting a vehicle and starting a
 * deal use Vehicle Transfers and Deal Desk themselves, with their own rules.
 */
import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import crmAuth from '../middleware/crmAuth.middleware';
import { uploadDispatchChatFiles } from '../middleware/dispatchChatAttachment.middleware';
import { extensionEmployeeKey } from '../middleware/rate-limit.middleware';
import {
  customerMessages, customerThread, findThread, leadThread, listAttention, listLocations, listMessages, listPrep, listThreads, markRead, paymentDetails, postMessage, subjectsOf, threadDetails,
} from '../services/oneRoom.service';
import { checkOneRoom, chooseCar, markReady, startOneRoomSync } from '../services/oneRoomSync.service';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../utils/asyncHandler';
import { oneRoomPeople, oneRoomPersonFor, oneRoomRollout, OneRoomPerson, requireOneRoom } from '../utils/oneRoomAccess';

startOneRoomSync();

const router = express.Router();
router.use(crmAuth());

const ok = (res: Response, data: unknown, message = 'OK') => res.json(new ApiResponse(200, data, message));
const orgOf = (req: Request) => String(req.orgId);
const personOf = (res: Response) => res.locals.person as OneRoomPerson;

const hasFiles = (req: Request) => Boolean(req.is('multipart/form-data'));
const limiter = (name: string, minutes: number, message: string, applies: (req: Request) => boolean = () => true) =>
  rateLimit({
    windowMs: minutes * 60_000,
    max: 30,
    skip: (req) => process.env.SKIP_RATE_LIMIT === 'true' || !applies(req),
    keyGenerator: extensionEmployeeKey(name),
    handler: (_req, _res, next) => next(new ApiError(429, message)),
    standardHeaders: true,
    legacyHeaders: false,
  });
/** Each message can notify people, so this only stops runaway repeats. */
const messageLimiter = limiter('one-room-message', 1, "You're sending messages very quickly. Wait a minute, then send your message again.");
const fileLimiter = limiter('one-room-file', 10, "You've sent a lot of files in the last few minutes. Wait a few minutes, then send the rest.", hasFiles);

// For the sidebar: people without access get an empty list, not an error.
router.get('/me', asyncHandler(async (req, res) => {
  const person = await oneRoomPersonFor(req);
  ok(res, { id: person?.id || null, features: person?.features || [], finance: Boolean(person?.finance), open: oneRoomRollout.open });
}));

// One team only. These come before the check below, so access is looked up once.
router.get('/threads/:id/customer-messages', requireOneRoom('crm'), asyncHandler(async (req, res) => {
  const { leadId } = await threadDetails(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id));
  if (!leadId) throw new ApiError(404, 'This customer has no texts or emails to show.');
  ok(res, await customerMessages(orgOf(req), leadId, req.query.before ? String(req.query.before) : undefined));
}));

router.post('/prep/:id/ready', requireOneRoom('lot'), asyncHandler(async (req, res) => {
  ok(res, await markReady(personOf(res), orgOf(req), req.params.id), 'Vehicle marked ready');
}));

router.put('/appointments/:id/vehicle', requireOneRoom('crm'), asyncHandler(async (req, res) => {
  ok(res, await chooseCar(personOf(res), orgOf(req), req.params.id, req.body?.vehicleId), 'Vehicle saved');
}));

// Anyone in One Room.
router.use(requireOneRoom());

router.get('/people', asyncHandler(async (req, res) => {
  ok(res, (await oneRoomPeople(orgOf(req))).map(({ id, name }) => ({ id, name })));
}));

router.get('/threads', asyncHandler(async (req, res) => {
  void checkOneRoom(orgOf(req));
  const { search, page, status, location } = req.query;
  ok(res, await listThreads(personOf(res), orgOf(req), { search, page, status, location }));
}));

router.get('/locations', asyncHandler(async (req, res) => {
  ok(res, await listLocations(orgOf(req)));
}));

router.get('/attention', asyncHandler(async (req, res) => {
  ok(res, await listAttention(personOf(res), orgOf(req)));
}));

router.post('/threads', asyncHandler(async (req, res) => {
  const { leadId, customerId } = req.body || {};
  const thread = leadId ? await leadThread(orgOf(req), leadId) : await customerThread(orgOf(req), customerId);
  if (!thread) throw new ApiError(404, "That customer couldn't be found.");
  ok(res, { id: String(thread._id) });
}));

router.get('/threads/:id', asyncHandler(async (req, res) => {
  const details = await threadDetails(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id));
  ok(res, { ...details, subjects: subjectsOf(details) });
}));

router.get('/threads/:id/messages', asyncHandler(async (req, res) => {
  ok(res, await listMessages(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id), req.query.before));
}));

// Files are checked the same way as Dispatch Chat's: their type, contents, size and number.
router.post('/threads/:id/messages', messageLimiter, fileLimiter, uploadDispatchChatFiles, asyncHandler(async (req, res) => {
  ok(res, await postMessage(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id), req.body, req.files as Express.Multer.File[] | undefined), 'Message sent');
}));

// To look at only, for people with Finance access (checked in paymentDetails).
router.get('/threads/:id/payments/:paymentId', asyncHandler(async (req, res) => {
  ok(res, await paymentDetails(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id), req.params.paymentId));
}));

router.post('/threads/:id/read', asyncHandler(async (req, res) => {
  await markRead(personOf(res), await findThread(orgOf(req), req.params.id));
  ok(res, null);
}));

router.get('/prep', asyncHandler(async (req, res) => {
  ok(res, await listPrep(orgOf(req)));
}));

export default router;
