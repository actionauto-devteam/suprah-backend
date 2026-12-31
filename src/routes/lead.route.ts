import { Router } from "express";
import {
  receiveADF,
  getAllLeads,
  getLeadStatusCounts,
  getLeadLocationCounts,
  getLeadTypeCounts,
  getLeadStockCounts,
  getAssignedNewCount,
  getNeedsReplyCount,
  getLeadById,
  getUnansweredInquiryReminders,
  runUnansweredInquiryReminderCheck,
  updateLeadContact,
  updateLeadDetails,
  assignLead,
  setLeadSplitHandler,
  setLeadOnlineRepHandler,
  getRepSlotsHandler,
  updateLead,
  createInquiry,
  markAsRead,
  markLeadOpened,
  markNoReplyNeeded,
  markAsPending,
  replyToInquiry,
  bulkReplyToInquiries,
  syncCentralGmail,
  syncGmailInquiries,
  setAppointmentForLead,
  getAppointmentsForLead,
  getThreadMessages,
  getCentralSyncStatus,
  addLeadNote,
  pauseEmailAi,
  resumeEmailAi,
  getLeadHandlersHandler,
} from "../controllers/lead.controller";
import { getLeadAiSummary, regenerateLeadAiSummary } from "../controllers/leadAiSummary.controller";
import { getLeadConversation, getLeadEarlierConversation } from "../controllers/leadConversation.controller";
import { generateLeadAiDraftHandler, getLeadReplyOptionsHandler } from "../controllers/leadComposer.controller";
import { staffAiDraftLimiter } from "../middleware/trainingLabRateLimit";
import { requireMobileAiConsent } from "../middleware/requireMobileAiConsent.middleware";
import { getLeadVehiclePreviewHandler } from "../controllers/leadVehiclePreview.controller";
import { searchLeadVehiclesHandler } from "../controllers/leadVehiclePick.controller";
import { getLicensePossibleMatchesHandler } from "../controllers/licensePossibleMatch.controller";
import { completeLeadMentionsHandler, getLeadMentionCountHandler, listLeadMentionsHandler } from "../controllers/leadMention.controller";
import crmAuth from "../middleware/crmAuth.middleware";
import {
  adfLimiter,
  syncLimiter,
  replyLimiter,
  bulkReplyLimiter,
} from "../middleware/rate-limit.middleware";
import { validateAdfSignature } from "../middleware/adfValidation.middleware";
import { uploadLeadReplyAttachments } from "../middleware/lead-reply-upload.middleware";
import { downloadLeadEmailAttachment } from "../controllers/leadEmailAttachment.controller";
import {
  addLeadTestDriveAgreementVehicle,
  downloadLeadTestDriveAddendumPdf,
  downloadLeadTestDriveAgreementPdf,
  getDealLicenseImagesHandler,
  getLeadLicenseImagesHandler,
  getLeadTestDriveAgreement,
  getLeadTestDriveAgreementDetail,
  getLeadTestDriveAgreementLocations,
  streamLeadLicenseImageHandler,
  removeLeadTestDriveAgreementVehicle,
  resendLeadTestDriveAgreement,
  sendLeadTestDriveAddendum,
  sendLeadTestDriveAgreement,
  updateLeadTestDriveAgreementLocation,
} from "../controllers/testDriveAgreement.controller";
import { readFromSecondaries } from "../utils/secondaryReads";

const router = Router();
const secondaryReads = readFromSecondaries();

router.post("/adf", adfLimiter, validateAdfSignature, receiveADF);

router.use(crmAuth());

router.post("/sync-central", syncLimiter, syncCentralGmail);
router.post("/sync-gmail", syncLimiter, syncGmailInquiries);

router.get("/sync-status", getCentralSyncStatus);

router.get("/reminders/unanswered", getUnansweredInquiryReminders);
router.post(
  "/reminders/unanswered/run",
  runUnansweredInquiryReminderCheck,
);

router.get("/", secondaryReads, getAllLeads);
router.post("/", syncLimiter, createInquiry);

router.get("/status-counts", secondaryReads, getLeadStatusCounts);
router.get("/location-counts", secondaryReads, getLeadLocationCounts);
router.get("/lead-type-counts", secondaryReads, getLeadTypeCounts);
router.get("/stock-counts", secondaryReads, getLeadStockCounts);
router.get("/assigned-new-count", secondaryReads, getAssignedNewCount);
router.get("/vehicle-search", searchLeadVehiclesHandler);
router.get("/needs-reply-count", secondaryReads, getNeedsReplyCount);
router.get("/rep-slots", getRepSlotsHandler);
router.get("/mentions", secondaryReads, listLeadMentionsHandler);
router.get("/mentions/count", secondaryReads, getLeadMentionCountHandler);
router.post("/mentions/complete", completeLeadMentionsHandler);
router.get("/possible-matches", getLicensePossibleMatchesHandler);
router.get("/license-images/deal/:dealId", getDealLicenseImagesHandler);

router.post(
  "/bulk-reply",
  bulkReplyLimiter,
  bulkReplyToInquiries,
);

router.get("/:id/license-images", getLeadLicenseImagesHandler);
router.get("/:id/license-images/:side", streamLeadLicenseImageHandler);
router.get("/:id/test-drive-agreement", getLeadTestDriveAgreement);
router.get("/:id/test-drive-agreement/locations", getLeadTestDriveAgreementLocations);
router.post("/:id/test-drive-agreement/send", replyLimiter, sendLeadTestDriveAgreement);
router.post("/:id/test-drive-agreement/resend", replyLimiter, resendLeadTestDriveAgreement);
router.patch("/:id/test-drive-agreement/location", updateLeadTestDriveAgreementLocation);
router.post("/:id/test-drive-agreement/vehicles", addLeadTestDriveAgreementVehicle);
router.post("/:id/test-drive-agreement/vehicles/remove", removeLeadTestDriveAgreementVehicle);
router.post("/:id/test-drive-agreement/addendum", replyLimiter, sendLeadTestDriveAddendum);
router.get("/:id/test-drive-agreement/:agreementId/pdf", downloadLeadTestDriveAgreementPdf);
router.get("/:id/test-drive-agreement/:agreementId/addendums/:addendumId/pdf", downloadLeadTestDriveAddendumPdf);
router.get("/:id/test-drive-agreement/:agreementId", getLeadTestDriveAgreementDetail);

router.get("/:id", getLeadById);
router.get("/:id/thread", getThreadMessages);
router.get("/:id/email-attachments/:gmailId/:index", downloadLeadEmailAttachment);
router.get("/:id/conversation", getLeadConversation);
router.get("/:id/conversation/earlier/:earlierId", getLeadEarlierConversation);
router.get("/:id/reply-options", getLeadReplyOptionsHandler);
router.get("/:id/vehicle-preview", getLeadVehiclePreviewHandler);
router.post("/:id/ai-draft", staffAiDraftLimiter, requireMobileAiConsent, generateLeadAiDraftHandler);
router.get("/:id/ai-summary", requireMobileAiConsent, getLeadAiSummary);
router.post("/:id/ai-summary/regenerate", requireMobileAiConsent, regenerateLeadAiSummary);
router.patch("/:id/read", markAsRead);
router.patch("/:id/opened", markLeadOpened);
router.patch("/:id/no-reply-needed", markNoReplyNeeded);
router.patch("/:id/pending", markAsPending);
router.post("/:id/appointment", setAppointmentForLead);
router.get("/:id/appointments", getAppointmentsForLead);
router.get("/:id/handlers", getLeadHandlersHandler);

router.post(
  "/:id/reply",
  replyLimiter,
  uploadLeadReplyAttachments,
  replyToInquiry,
);

router.post("/:id/notes", addLeadNote);
router.post("/:id/ai-pause", pauseEmailAi);
router.post("/:id/ai-resume", resumeEmailAi);
router.patch("/:id/contact", updateLeadContact);
router.patch("/:id/details", updateLeadDetails);
router.patch("/:id/assign", assignLead);
router.patch("/:id/split", setLeadSplitHandler);
router.patch("/:id/online-rep", setLeadOnlineRepHandler);

router.patch("/:id", updateLead);

export default router;