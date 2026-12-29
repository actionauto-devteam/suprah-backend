import express from "express";
import adminController from "../controllers/admin.controller";
import adminReferralController from "../controllers/admin.referral.controller";
import driverAdminController from "../controllers/driverAdmin.controller";
import reviewQueueController from "../controllers/reviewQueue.controller";
import adminAnalyticsController from "../controllers/adminAnalytics.controller";
import {
  listDealershipInquiries,
  getDealershipInquiry,
  sendDealershipSetupLink,
  dismissDealershipInquiry,
} from "../controllers/dealershipInquiry.controller";
import { adminAdjustPoints } from "../controllers/membership.controller";
import {
  getInvoiceTextsForAdmin,
  getPlatformSettingsForAdmin,
  listDealershipsForAdmin,
  setDealershipSuprahPayForAdmin,
  updateInvoiceTextsForAdmin,
  updatePlatformSettingsForAdmin,
} from "../controllers/suprahPaySettings.controller";
import {
  checkPayoutForAdmin,
  confirmPayoutAccountForAdmin,
  getPayoutAccountForAdmin,
  listPayoutsForAdmin,
  sendPayoutForAdmin,
  setPayoutScheduleForAdmin,
} from "../controllers/dealershipPayouts.controller";
import auth from "../middleware/auth.middleware";
import { requireSuperAdmin } from "../middleware/rbac.middleware";
import {
  getPlanBuyingForAdmin,
  getPlanLimitsForAdmin,
  updatePlanBuyingForAdmin,
  updatePlanLimitsForAdmin,
} from "../controllers/planBilling.controller";

const router = express.Router();

router.use(auth());
router.use(requireSuperAdmin);

router.get("/organizations", adminController.getAllOrganizations);

router.post("/demo-reviewer/provision", async (req, res, next) => {
  try {
    const staffEmail = String(req.body?.staffEmail ?? "").trim().toLowerCase();
    const driverEmail = String(req.body?.driverEmail ?? "").trim().toLowerCase();
    if (!staffEmail) {
      res.status(400).json({ success: false, message: "staffEmail is required" });
      return;
    }
    const { provisionDemoReviewerWorkspace } = await import("../services/demoReviewerProvision.service");
    const result = await provisionDemoReviewerWorkspace({
      staffEmail,
      driverEmail: driverEmail || undefined,
    });
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// SuprahPay (2026-11-21): Suprah's fee (percentage and fixed amount), the largest payment, and the switch per dealership.
router.get("/suprahpay/settings", getPlatformSettingsForAdmin);
// The day plan limits start (2026-11-27, Phase 2a); unset = limits off.
router.get("/plan-limits", getPlanLimitsForAdmin);
router.put("/plan-limits", updatePlanLimitsForAdmin);
router.put("/suprahpay/settings", updatePlatformSettingsForAdmin);
router.get("/suprahpay/dealerships", listDealershipsForAdmin);
router.put("/suprahpay/dealerships/:id", setDealershipSuprahPayForAdmin);
// Invoice texts (2026-12-10): off until a super admin turns them on.
router.get("/suprahpay/invoice-texts", getInvoiceTextsForAdmin);
router.put("/suprahpay/invoice-texts", updateInvoiceTextsForAdmin);
// Payouts to dealerships: review the list, then Send per dealership on its payout day.
router.get("/suprahpay/payouts", listPayoutsForAdmin);
router.post("/suprahpay/payouts/:orgId/send", sendPayoutForAdmin);
// Each dealership's payout schedule (2026-12-01): weekly, every two weeks or monthly.
router.put("/suprahpay/payouts/:orgId/schedule", setPayoutScheduleForAdmin);
// A new or replaced payout account is held until a super admin confirms it (2026-11-23).
router.get("/suprahpay/payouts/:orgId/payout-account", getPayoutAccountForAdmin);
router.post("/suprahpay/payouts/:orgId/confirm-account", confirmPayoutAccountForAdmin);
router.post("/suprahpay/payouts/record/:payoutId/check", checkPayoutForAdmin);
// Online plan buying (2026-11-28): off until a super admin turns it on.
router.get("/plan-buying", getPlanBuyingForAdmin);
router.put("/plan-buying", updatePlanBuyingForAdmin);
router.get("/users", adminController.getAllUsers);
router.get("/stats", adminController.getSystemStats);
router.get("/financials", adminController.getFinancialStats);
router.get("/analytics/overview", adminAnalyticsController.getPlatformAnalytics);

router.get("/system/stats", adminController.getProcessStats);
router.get("/system/logs", adminController.getSystemLogs);
router.get("/system/logs/stats", adminController.getLogStats);
router.post("/system/logs/clear", adminController.clearSystemLogs);

router.get("/audit-logs", adminController.getAuditLogs);
router.get("/audit-logs/stats", adminController.getAuditLogStats);
router.get("/sync-logs", adminController.getSyncLogs);
router.get("/sync-logs/stats", adminController.getSyncStats);

router.post("/users/invite", adminAnalyticsController.inviteUser);
router.get("/users/:id", adminAnalyticsController.getUserDetail);
router.post("/users/:id/suspend", adminController.suspendUser);
router.post("/users/:id/activate", adminController.activateUser);
router.put("/users/:id/role", adminController.updateUserRole);
router.put("/users/:id/organization", adminController.updateUserOrganization);
router.delete("/users/:id", adminController.deleteUser);

router.get("/organizations/:id", adminAnalyticsController.getOrganizationDetail);
router.put("/organizations/:id/status", adminController.suspendOrganization);
router.put("/organizations/:id/activate", adminController.activateOrganization);
router.put("/organizations/:id/suspend", adminController.suspendOrganization);
router.put(
  "/organizations/:id/subscription",
  adminController.updateOrganizationSubscription,
);

router.post(
  "/referrals/:referralId/issue-reward",
  adminReferralController.issueReward,
);
router.get(
  "/referrals/withdrawals",
  adminReferralController.getPendingWithdrawals,
);
router.get(
  "/referrals/withdrawals/:transactionId/audit",
  adminReferralController.getWithdrawalAudit,
);
router.post(
  "/referrals/withdrawals/:transactionId/approve",
  adminReferralController.approveWithdrawal,
);
router.post(
  "/referrals/withdrawals/:transactionId/reject",
  adminReferralController.rejectWithdrawal,
);

router.post("/membership/adjust-points", adminAdjustPoints);

// Dealership inquiries — public email capture reviewed here, superadmin
// triggers the private setup link.
router.get("/dealership-inquiries", listDealershipInquiries);
router.get("/dealership-inquiries/:id", getDealershipInquiry);
router.post("/dealership-inquiries/:id/send-link", sendDealershipSetupLink);
router.post("/dealership-inquiries/:id/dismiss", dismissDealershipInquiry);

// Drivers are a shared platform-wide pool — administered here, not per org.
router.post("/drivers/invite-link", driverAdminController.generateDriverInviteLink);
router.post("/drivers/invite-link/bulk", driverAdminController.bulkGenerateDriverInviteLinks);
router.get("/drivers", driverAdminController.getAllDrivers);
router.get("/compliance/expiring", driverAdminController.getExpiringCompliance);
router.get("/drivers/:driverId", driverAdminController.getDriverById);
router.post("/drivers/:driverId/notes", driverAdminController.addDriverNote);
router.patch("/drivers/:driverId/approve", driverAdminController.approveDriverProfile);
router.patch("/drivers/:driverId/documents/:documentId/verify", driverAdminController.verifyDocument);
router.patch("/drivers/:driverId/documents/:documentId/reject", driverAdminController.rejectDocument);

// Unified review queue — merges driver applications, document review, and
// work-availability status-change requests into one queue, with claim/release
// so multiple super_admins can work it concurrently without colliding.
router.get("/review-queue", reviewQueueController.getReviewQueue);
router.post("/review-queue/:entityType/:id/claim", reviewQueueController.claimReviewItem);
router.post("/review-queue/:entityType/:id/release", reviewQueueController.releaseReviewItem);

export default router;
