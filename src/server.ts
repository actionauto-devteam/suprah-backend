import dns from "node:dns";

dns.setServers(["8.8.8.8", "1.1.1.1"]);
dns.setDefaultResultOrder("ipv4first");
import express, { Application } from "express";
import mongoose from "mongoose";
import { createServer } from "http";
import path from "path";
import { Server } from "socket.io";
import { setupSocket } from "./socket";
import { setSocketIO, streamLogToAdmins } from "./utils/socketEmitter";
import { initTabCredentialCleanup, recoverPendingIvrCalls } from './services/communication.service';
import { initCallSweep } from './services/callLifecycle.service';
import { recoverRecordings } from './services/callRecording.service';
import cors from "cors";
import helmet from "helmet";
import mongoSanitize from "express-mongo-sanitize";
import cookieParser from "cookie-parser";
import connectDB from "./config/db";
import routes from "./routes";
import dealDeskPublicRoute from "./routes/dealDeskPublic.routes";
import { errorHandler } from "./middleware/error.middleware";
import { mobileClientMiddleware } from "./utils/mobileClientContext";
import passport from "./config/passport";
import config from "./config";
import { initSyncScheduler } from "./schedulers/sync.scheduler";
import { initRepoUpdateScheduler } from "./schedulers/repoUpdate.scheduler";
import { initCleanupScheduler } from "./schedulers/cleanup.scheduler";
import { initMilestoneScheduler } from "./schedulers/milestone.scheduler";
import { initScreenshotRetentionScheduler } from "./schedulers/screenshotRetention.scheduler";
import { initTimeproofArchiveRetentionScheduler } from "./schedulers/timeproofArchiveRetention.scheduler";
import { initIdleRecordingRetentionScheduler } from "./schedulers/idleRecordingRetention.scheduler";
import { initLeadInactivityReminderScheduler } from "./schedulers/leadInactivityReminder.scheduler";
import { initLeadFollowUpScheduler } from "./schedulers/leadFollowUp.scheduler";
import { initAppointmentReminderScheduler } from "./schedulers/appointmentReminder.scheduler";
import { initNoShowFollowUpScheduler } from "./schedulers/appointmentNoShowFollowUp.scheduler";
import { initLeadNurtureScheduler } from "./schedulers/leadNurture.scheduler";
import { initAiLeadFollowupScheduler } from "./schedulers/aiLeadFollowup.scheduler";
import { initAiSalesRepSweepScheduler } from "./schedulers/aiSalesRepSweep.scheduler";
import { initReviewRequestScheduler } from "./schedulers/reviewRequest.scheduler";
import { initDelayedRepAlertScheduler } from "./schedulers/delayedRepAlert.scheduler";
import { initVehicleReengagementScheduler } from "./schedulers/vehicleReengagement.scheduler";
import { initSmsCampaignScheduler } from "./schedulers/smsCampaign.scheduler";
import { initPriceDropEmailScheduler } from "./schedulers/priceDropEmail.scheduler";
import { initLeadIntakeRecoveryScheduler } from "./schedulers/leadIntakeRecovery.scheduler";
import { initLeadDuplicateCombineScheduler } from "./schedulers/leadDuplicateCombine.scheduler";
import { initEmailCampaignScheduler } from "./schedulers/emailCampaign.scheduler";
import { initWebchatSmsFallbackScheduler } from "./schedulers/webchatSmsFallback.scheduler";
import { initCrmAutomationScheduler } from "./schedulers/crmAutomation.scheduler";
import { initSupraSpaceScheduledMessageScheduler } from "./schedulers/supraspaceScheduledMessage.scheduler";
import { initStaleShiftAutoClockoutScheduler } from "./schedulers/staleShiftAutoClockout.scheduler";
import { initConnectionLossShiftAlertScheduler } from "./schedulers/connectionLossShiftAlert.scheduler";
import { initLotTechLocationEscalationScheduler } from "./schedulers/lotTechLocationEscalation.scheduler";
import { initPresenceOfflineScheduler } from "./schedulers/presenceOffline.scheduler";
import { initPayoutDayScheduler } from "./schedulers/payoutDay.scheduler";
import { initDriverComplianceExpiryScheduler } from "./schedulers/driverComplianceExpiry.scheduler";
import { initDriverCredentialReminderScheduler } from "./schedulers/driverCredentialReminder.scheduler";
import { initCustomerRequestAvailabilityScheduler } from "./schedulers/customerRequestAvailability.scheduler";
import { initCalendarShipmentSyncScheduler } from "./schedulers/calendarShipmentSync.scheduler";
import { initDealersCloudClosedDealsSyncScheduler } from "./schedulers/dealersCloudClosedDealsSync.scheduler";
import { initDealersCloudApptSyncScheduler } from "./schedulers/dealersCloudApptSync.scheduler";
import { initFmResponseClockScheduler } from "./schedulers/fmResponseClock.scheduler";
// Driver GPS silence is monitored by startDriverLocationMonitor in driverTracking.routes.
import { startProjectDeadlineReminders } from "./services/projectDeadlineReminder.service";
import { startCalendarReminderSweep } from "./services/calendarReminderSweep.service";
import { initSuprahMeetReminders } from "./services/suprahMeetReminder.service";
import { initCrmCalendarSync } from './services/crmCalendarSync.service';
import healthRoute from "./routes/health.route";
import crmExtensionRoute from "./routes/crmExtension.routes";
import supraSpaceRoute from "./routes/supraspace.route";
import { initSupraSpaceSocket } from "./socket/supraspace.socket";
import { attachAiStoreCallRelay } from "./services/aiStoreCallRelay.service";

import { globalLimiter } from "./middleware/rate-limit.middleware";
import { httpLogger } from "./utils/logger";
import logger from "./utils/logger";
import { correlationIdMiddleware } from "./middleware/correlationId.middleware";
import { metricsMiddleware } from "./middleware/metrics.middleware";
import { activityAuditMiddleware } from "./middleware/activityAudit.middleware";
import { userActivityLogMiddleware } from "./middleware/userActivityLog.middleware";
import { userActivityLog } from "./services/userActivityLog.service";
import mailSyncService from './services/mailSync.service';
import { areBackgroundJobsDisabled } from "./config/backgroundJobs";
import "./jobs/push.worker";

const app: Application = express();

// api.suprah-app.com sits behind a single nginx hop on AWS EC2 (no
// Cloudflare proxy in front of the API), so exactly 1 trusted hop is
// correct. Do NOT change this to `true` — a blanket trust lets clients
// spoof X-Forwarded-For and evade the per-IP rate limiters.
app.set("trust proxy", 1);

app.use(globalLimiter);

app.use(correlationIdMiddleware);

app.use(metricsMiddleware);

app.use(httpLogger);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: config.env === "production" ? undefined : false,
  }),
);
const httpServer = createServer(app);

// Kick off the DB connection early (during middleware setup) so it's ready
// as soon as possible. We intentionally do NOT block here — schedulers and
// the HTTP listener wait on `waitForDbConnection()` in the bootstrap below.
connectDB();

/**
 * Resolves once Mongoose has an open connection.
 * Prevents startup queries (e.g. the LeadReminder check) from being issued
 * against a not-yet-connected DB, which otherwise buffer and hit
 * `bufferTimeoutMS`, throwing "Operation `leads.find()` buffering timed out".
 */
const waitForDbConnection = (): Promise<void> => {
  if (mongoose.connection.readyState === 1) return Promise.resolve();

  return new Promise((resolve, reject) => {
    mongoose.connection.once("open", () => resolve());
    mongoose.connection.once("error", (err) => reject(err));
  });
};

const captureRawBody = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf.toString("utf8");
};
const jsonParser = express.json({ limit: "512kb", verify: captureRawBody });
// GitHub push deliveries can list every file in a large commit. Give that
// one public route a higher ceiling and keep the raw body for HMAC checks.
const githubWebhookJson = express.json({ limit: "2mb", verify: captureRawBody });
app.use((req, res, next) => {
  const requestPath = req.originalUrl || req.url || "";
  if (requestPath.startsWith("/api/repo-updates/webhook/github")) {
    return githubWebhookJson(req, res, next);
  }
  return jsonParser(req, res, next);
});

app.use(express.urlencoded({ extended: true, limit: "512kb" }));

app.use(
  express.text({ type: ["application/xml", "text/xml"], limit: "512kb" }),
);

app.use(mongoSanitize());


const corsOptions = {
  origin: (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    const allowedOrigins = config.corsOrigin
      .split(",")
      .map((o: string) => o.trim());

    if (!origin) {
      logger.debug("CORS allowed: No Origin");
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin) || allowedOrigins.includes("*")) {
      return callback(null, true);
    }

    if (config.env === "development") {
      logger.debug("CORS allowed (Dev Mode): %s", origin);
      return callback(null, true);
    }

    logger.warn("CORS blocked: %s", origin);
    return callback(new Error(`Origin ${origin} not allowed by CORS`));
  },

  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "x-impersonate-org-id",
    "x-suprah-client",
    "x-shop-session-id",
  ],
  exposedHeaders: ["Content-Range", "X-Content-Range"],
  maxAge: 86400,
};

app.use(userActivityLogMiddleware);

app.use("/api/crm/extension", crmExtensionRoute);

// Website Purchase Widget is embedded on dealer sites (e.g. actionautoutah.com),
// which are not app origins in CORS_ORIGIN. Mount it ahead of the app CORS check
// so the route's own per-dealer widgetCors decides which sites may read it.
app.use("/api/public/deal-desk", dealDeskPublicRoute);

app.use(cors(corsOptions));

// ========================================
// Socket.IO
// ========================================
const io = new Server(httpServer, {
  cors: corsOptions,
});

setupSocket(io);
setSocketIO(io);
initSupraSpaceSocket(httpServer); // Initialize the specialized SupraSpace socket server
attachAiStoreCallRelay(httpServer);

logger.info("✓ CORS configured with origins: %s", config.corsOrigin);
logger.info("✓ Environment: %s", config.env);

app.use(cookieParser());
app.use(passport.initialize());

// ========================================
// Health Checks (Liveness & Readiness)
// ========================================
app.use(healthRoute);

// ========================================
// API Routes
// ========================================
app.use(activityAuditMiddleware);
app.use("/api", mobileClientMiddleware, routes);
app.use("/supraspace", mobileClientMiddleware, supraSpaceRoute); // Aliased for client-side legacy compatibility

// ========================================
// Global Error Handler
// ========================================
app.use(errorHandler);

// ========================================
// Server Start
// ========================================
if (require.main === module) {
  const startServer = async () => {
    // Wait for the DB to be connected BEFORE starting any scheduler.
    // Several schedulers run an immediate startup query; issuing those before
    // the connection is open is what caused the buffering timeout.
    try {
      await waitForDbConnection();
      logger.info("✓ Database connected. Starting schedulers...");
      try {
        const { ensurePiiKeysReady } = await import("./services/dealDesk/pii");
        await ensurePiiKeysReady();
      } catch (err) {
        logger.error({ reason: err instanceof Error ? err.name : "error" }, "PII encryption key provisioning failed");
      }
      try {
        const { syncPartnerLendersOnStartup } = await import("./services/dealDesk/partnerLenderSync");
        await syncPartnerLendersOnStartup();
      } catch (err) {
        logger.error({ reason: err instanceof Error ? err.message : "error" }, "Partner lender sheet sync failed");
      }
      void import("./services/demoReviewerProvision.service")
        .then(({ provisionDemoReviewerWorkspaceOnStartup }) => provisionDemoReviewerWorkspaceOnStartup())
        .catch((err) => {
          logger.error({ reason: err instanceof Error ? err.message : "error" }, "Demo reviewer workspace provisioning failed");
        });
    } catch (err) {
      logger.fatal({ err }, "Failed to establish DB connection on startup");
      process.exit(1);
      return;
    }

    if (areBackgroundJobsDisabled()) {
      logger.warn("[background-jobs] DISABLE_SCHEDULERS=true: schedulers, reminder sweeps, the Suprah Meet reminder loop and the mail sync engine are NOT running.");
    } else {
      initSyncScheduler();
      initRepoUpdateScheduler();
      initCleanupScheduler();
      initMilestoneScheduler();
      initScreenshotRetentionScheduler();
      initTimeproofArchiveRetentionScheduler();
      initIdleRecordingRetentionScheduler();
      initLeadInactivityReminderScheduler();
      initLeadFollowUpScheduler();
      initAppointmentReminderScheduler();
      initNoShowFollowUpScheduler();
      initLeadNurtureScheduler();
      initAiLeadFollowupScheduler();
      initAiSalesRepSweepScheduler();
      initReviewRequestScheduler();
      initDelayedRepAlertScheduler();
      initVehicleReengagementScheduler();
      initSmsCampaignScheduler();
      initPriceDropEmailScheduler();
      initLeadIntakeRecoveryScheduler();
      initLeadDuplicateCombineScheduler();
      initEmailCampaignScheduler();
      initWebchatSmsFallbackScheduler();
      initCrmAutomationScheduler();
      initSupraSpaceScheduledMessageScheduler();
      initStaleShiftAutoClockoutScheduler();
      initConnectionLossShiftAlertScheduler();
      initLotTechLocationEscalationScheduler();
      initPresenceOfflineScheduler();
      initDriverComplianceExpiryScheduler();
      initDriverCredentialReminderScheduler();
      initCustomerRequestAvailabilityScheduler();
      initCalendarShipmentSyncScheduler();
      initDealersCloudClosedDealsSyncScheduler();
      initDealersCloudApptSyncScheduler();
      initFmResponseClockScheduler();
      // SuprahPay payout day notice for super admins (2026-12-01).
      initPayoutDayScheduler();
      // Do not also start the legacy org-wide driver alert scheduler.
      startProjectDeadlineReminders();
      startCalendarReminderSweep();
      // ➕ SUPRAH MEET — dispatch the "starts in 10 minutes" reminders to
      // tagged users. Safe here: first tick runs after the DB is open, same
      // guard the schedulers above rely on.
      initSuprahMeetReminders();
      initCrmCalendarSync();
      initTabCredentialCleanup();

      // Suprah Mail — start the Gmail history poll + socket fan-out engine.
      // Placed after waitForDbConnection() so its first tick never queries a
      // not-yet-open DB (same guard the schedulers above rely on).
      mailSyncService.start();
      logger.info("✓ Suprah Mail sync engine started.");
    }

    let recoveringIvr = false;
    const ivrRecoveryTimer = areBackgroundJobsDisabled() ? undefined : setInterval(() => {
      if (recoveringIvr) return;
      recoveringIvr = true;
      recoverPendingIvrCalls().catch(err => logger.error({ err }, 'IVR recovery failed')).finally(() => { recoveringIvr = false; });
    }, 5000);
    ivrRecoveryTimer?.unref();
    const recordingRecoveryTimer = areBackgroundJobsDisabled() ? undefined : setInterval(() => { recoverRecordings().catch(err => logger.error({ err }, 'Recording recovery failed')); }, 5000);
    recordingRecoveryTimer?.unref();
    const callSweepTimer = areBackgroundJobsDisabled() ? undefined : initCallSweep();
    const server = httpServer.listen(config.port, () => {
      logger.info(`Server running on port ${config.port}`);
    });
    let syncingCustomers = false;
    const customerIdentityTimer = areBackgroundJobsDisabled() ? undefined : setInterval(() => {
      if (syncingCustomers) return;
      syncingCustomers = true;
      retryPendingLeadCustomers()
        .then(() => catchUpLeadCustomersInBackground())
        .catch(error => logger.error({ error }, 'Customer identity retry failed'))
        .finally(() => { syncingCustomers = false; });
    }, 60000);
    customerIdentityTimer?.unref();

    // ─── Graceful Shutdown ────────────────────────────────────────────────────
    const shutdown = async (signal: string) => {
      clearInterval(ivrRecoveryTimer);
      clearInterval(recordingRecoveryTimer);
      if (callSweepTimer) clearInterval(callSweepTimer);
      if (customerIdentityTimer) clearInterval(customerIdentityTimer);
      logger.info(`[${signal}] Received. Starting graceful shutdown...`);

      // 1. Stop accepting new requests
      server.close(() => {
        logger.info("HTTP server closed.");
      });

      // Stop the mail sync poll timer so no tick fires against a closing DB
      // connection during the drain window.
      try {
        mailSyncService.stop();
      } catch (err) {
        logger.error({ err }, "Error stopping mail sync engine");
      }

      try {
        await userActivityLog.shutdown();
      } catch (err) {
        logger.error({ err }, "Error saving the last user activity file");
      }

      // 2. Disconnect from DB and Cache
      try {
        const { disconnectDB } = require("./config/db");
        const { cacheService } = require("./services/cache.service");
        const { pushWorker } = require("./jobs/push.worker");

        await Promise.all([
          disconnectDB(),
          cacheService.disconnect(),
          pushWorker ? pushWorker.close() : Promise.resolve(),
        ]);

        logger.info("Graceful shutdown completed. Exiting process.");
        process.exit(0);
      } catch (err) {
        logger.error({ err }, "Error during graceful shutdown");
        process.exit(1);
      }
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));

    // ─── Global Error Handlers ────────────────────────────────────────────────
    process.on("unhandledRejection", (reason, promise) => {
      // FIXED: previously this called shutdown() in production, which
      // restarted the entire API whenever ANY promise anywhere (12
      // schedulers, socket handlers, fire-and-forget calls) rejected
      // without a .catch(). Every restart killed all in-flight requests —
      // including token refreshes — and users mid-refresh were logged out.
      //
      // Unhandled rejections are now logged loudly and streamed to admins,
      // but the process stays up. Process exit remains reserved for
      // uncaughtException, where process state is genuinely undefined.
      logger.error({ reason, promise }, "Unhandled Rejection at Promise");
      try {
        streamLogToAdmins({
          level: "error",
          message: `Unhandled rejection: ${(reason as any)?.message || String(reason)}`,
          timestamp: new Date().toISOString(),
        });
      } catch {
        // Never let the reporter itself throw here.
      }
    });

    process.on("uncaughtException", (err) => {
      logger.fatal({ err }, "Uncaught Exception thrown");
      shutdown("UNCAUGHT_EXCEPTION");
    });
  };

  startServer();
}

export default app;
import { retryPendingLeadCustomers } from './services/customerIdentity.service';
import { catchUpLeadCustomersInBackground } from './services/customerCatchUp.service';
