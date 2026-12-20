import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import driverTrackingDeviceController from "../controllers/driverTrackingDevice.controller";
import supraSpaceAgentController from "../controllers/supraspaceAgent.controller";
import { requireSupraSpaceAgentBot } from "../middleware/supraspaceAgentAuth.middleware";
import crmAuth from "../middleware/crmAuth.middleware";
import externalRepController from "../controllers/externalRep.controller";
import { getTraccarConfig } from "../config/traccar";

// Server-to-server integrations. These are not user sessions: each endpoint
// authenticates its caller itself (Traccar: a shared secret, compared in
// constant time). Off unless configured (config/traccar.ts).
const router = express.Router();

// Refused attempts (an address that isn't allowed, or a wrong secret): 20 per
// address in 15 minutes, then that address is refused for the rest of the
// window. Accepted forwards don't count toward this.
const traccarRejectedLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skip: () => process.env.SKIP_RATE_LIMIT === "true",
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401 && res.statusCode !== 403,
  standardHeaders: true,
  legacyHeaders: false,
  message: { accepted: false, reason: "too_many_refused_attempts" },
});

// The whole fleet's positions per minute (TRACCAR_FORWARD_MAX_PER_MINUTE).
const traccarForwardLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => getTraccarConfig().forwardMaxPerMinute,
  standardHeaders: true,
  legacyHeaders: false,
  message: { accepted: false, reason: "too_many_requests" },
});

router.post(
  "/traccar/positions",
  traccarRejectedLimiter,
  traccarForwardLimiter,
  driverTrackingDeviceController.receiveTraccarPosition,
);

// SupraSpace agent bot. Authenticated with SUPRASPACE_AGENT_BOT_TOKEN.
// Refused tokens: 20 per address in 15 minutes. Accepted calls have their own
// per-minute budgets so a listener can read context and reply without
// flooding a channel.
const agentAuthFailureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skip: () => process.env.SKIP_RATE_LIMIT === "true",
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many authentication attempts" },
});

const agentWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === "true",
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many agent messages" },
});

const agentReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  skip: () => process.env.SKIP_RATE_LIMIT === "true",
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many agent reads" },
});

router.get("/agent/config", crmAuth(), supraSpaceAgentController.getConfig);
router.put("/agent/config", crmAuth(), supraSpaceAgentController.putConfig);
router.get("/agent/users", crmAuth(), supraSpaceAgentController.searchUsers);

router.post(
  "/agent/messages",
  agentAuthFailureLimiter,
  requireSupraSpaceAgentBot,
  agentWriteLimiter,
  supraSpaceAgentController.postMessage,
);

router.get(
  "/agent/channels/:idOrName/messages",
  agentAuthFailureLimiter,
  requireSupraSpaceAgentBot,
  agentReadLimiter,
  supraSpaceAgentController.getMessages,
);

router.get("/external-rep/webhook", crmAuth(), externalRepController.getWebhookConfig);
router.put("/external-rep/webhook", crmAuth(), externalRepController.putWebhookConfig);
router.post("/external-rep/webhook/test", crmAuth(), externalRepController.postWebhookTest);
router.post("/external-rep/keys", crmAuth(), externalRepController.postKey);
router.get("/external-rep/keys", crmAuth(), externalRepController.getKeys);
router.post("/external-rep/keys/:id/revoke", crmAuth(), externalRepController.revokeKey);

export default router;
