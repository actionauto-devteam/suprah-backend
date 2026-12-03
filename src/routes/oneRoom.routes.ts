/**
 * One Room (2026-12-04), mounted at /api/crm/one-room, ABOVE "/crm" (see
 * routes/index.ts). Every route except /me needs One Room access, checked
 * fresh each time (utils/oneRoomAccess). Requesting a vehicle and starting a
 * deal use Vehicle Transfers and Deal Desk themselves, with their own rules.
 */
import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import crmAuth from '../middleware/crmAuth.middleware';
import { extensionEmployeeKey } from '../middleware/rate-limit.middleware';
import {
  customerMessages, customerThread, findThread, leadThread, listMessages, listPrep, listThreads, markRead, postMessage, subjectsOf, threadDetails,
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

/** Each message can notify people, so this only stops runaway repeats. */
const messageLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: extensionEmployeeKey('one-room-message'),
  handler: (_req, _res, next) => next(new ApiError(429, "You're sending messages very quickly. Wait a minute, then send your message again.")),
  standardHeaders: true,
  legacyHeaders: false,
});

// For the sidebar: people without access get an empty list, not an error.
router.get('/me', asyncHandler(async (req, res) => {
  const person = await oneRoomPersonFor(req);
  ok(res, { id: person?.id || null, features: person?.features || [], open: oneRoomRollout.open });
}));

router.use(requireOneRoom());

router.get('/people', asyncHandler(async (req, res) => {
  ok(res, (await oneRoomPeople(orgOf(req))).map(({ id, name }) => ({ id, name })));
}));

router.get('/threads', asyncHandler(async (req, res) => {
  void checkOneRoom(orgOf(req));
  ok(res, await listThreads(personOf(res), orgOf(req), { search: req.query.search, before: req.query.before }));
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

router.post('/threads/:id/messages', messageLimiter, asyncHandler(async (req, res) => {
  ok(res, await postMessage(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id), req.body), 'Message sent');
}));

router.post('/threads/:id/read', asyncHandler(async (req, res) => {
  await markRead(personOf(res), await findThread(orgOf(req), req.params.id));
  ok(res, null);
}));

router.get('/threads/:id/customer-messages', requireOneRoom('crm'), asyncHandler(async (req, res) => {
  const { leadId } = await threadDetails(personOf(res), orgOf(req), await findThread(orgOf(req), req.params.id));
  if (!leadId) throw new ApiError(404, 'This customer has no texts or emails to show.');
  ok(res, await customerMessages(orgOf(req), leadId, req.query.before ? String(req.query.before) : undefined));
}));

router.get('/prep', asyncHandler(async (req, res) => {
  ok(res, await listPrep(orgOf(req)));
}));
router.post('/prep/:id/ready', requireOneRoom('lot'), asyncHandler(async (req, res) => {
  ok(res, await markReady(personOf(res), orgOf(req), req.params.id), 'Everyone on this visit was told');
}));

router.put('/appointments/:id/vehicle', requireOneRoom('crm'), asyncHandler(async (req, res) => {
  await chooseCar(personOf(res), orgOf(req), req.params.id, req.body?.vehicleId);
  ok(res, null, 'Vehicle saved');
}));

export default router;
