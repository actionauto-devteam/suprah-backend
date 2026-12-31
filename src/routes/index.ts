import express from "express";
import { planGatesFor } from "../services/planLimits.service";
import vehicleRoute from "./vehicle.route";
import dashboardRoute from "./dashboard.route";
import syncRoute from "./sync.route";
import feedSyncRoute from "./feedSync.route";
import quoteRoute from "./quote.routes";
import customerQuoteRequestRoute from "./customerQuoteRequest.routes";
import notificationRoute from "./notification.route";
import crmNotificationRoute from "./crmNotification.route";
import profileRoute from "./profile.route";
import appointmentRoute from "./appointment.route";
import appointmentDashboardRoute from "./appointmentDashboard.routes";
import userRoute from "./user.route";
import googleCalendarRoute from "./googleCalendar.routes";
import organizationRoute from "./organization.routes";
import invitationRoute from "./invitation.routes";
import staffDeletionRequestRoute from "./staffDeletionRequest.routes";
import driverTrackingRoute from "./driverTracking.routes";
import dispatchChannelRoute from "./dispatchChannel.routes";
import integrationsRoute from "./integrations.routes";
import externalRepRoute from "./externalRep.routes";
import driverRequestRoute from "./driverRequest.routes";
import driverProfileRoute from "./driverProfile.routes";
import adminRoute from "./admin.routes";
import paymentRoute from "./payment.routes";
import driverPayoutRoute from "./driverPayout.routes";
import leadRoute from "./lead.route";
import orgLeadRoute from "./orgLead.route";
import crmRoute from "./crm.route";
import serviceRoute from "./service.route";
import ownedVehicleRoute from "./ownedVehicle.route";
import walletRoute from "./wallet.route";
import supraleoRoute from "./supraroute.route";
import crmBiometricRoute from "./crm-biometric.routes";
import supraSpaceRoute from "./supraspace.route";
import authRoute from "./auth.routes";
import crmTimeprofRoute from "./crmTimeproof.route";
import devToolsRoute from "./devTools.routes";
import pushRoute from "./push.route";
import loadRoute from "./load.routes";
import analyticsRoute from "./analytics.routes";
import suprahRadarRoute from "./suprahRadar.routes";
import activityRoute from "./activity.routes";
import userActivityLogRoute from "./userActivityLog.route";
import customerRoute from "./customer.route";
import customerLeadRoute from "./customerLead.route";
import dayPulseRoute from "./dayPulse.routes";
import employeeOfMonthRoute from "./employeeOfMonth.route";
import feedRoute from "./feed.route";
import feedReactionRoute from "./feedReaction.routes";
import crmCalendarRoute from "./crmCalendar.routes";
import crmPushRoute from "./crmPush.route";
import teamPulseRoute from "./teamPulse.routes";
import locatorRoute from "./locator.routes";
import departmentsRoute from "./departments.routes";
import dealBoardRoute from "./dealBoard.routes";
import scheduleRoute from "./schedule.routes";
import aftermarketRoute from "./aftermarket.route";
import crmAftermarketRoute from "./crmAftermarket.route";
import garageReviewRoute from "./garageReview.route";
import dealershipReviewRoute from "./dealershipReview.route";
import customerConcernRoute from "./customerConcern.route";
import customerCallRoute from "./customerCall.route";
import savedVehicleRoute from "./savedVehicle.route";
import customerDealershipChatRoute from "./customerDealershipChat.route";
import auctionListingRoute from "./auctionListing.route";
import linkedAccountRoute from "./linkedAccount.routes";
import auctionListingReviewRoute from "./auctionListingReview.route";
import vehicleReengagementRoute from "./vehicleReengagement.route";
import priceDropEmailRoute from "./priceDropEmail.route";
import referralLeadRoute from "./referralLead.routes";
import membershipRoute from "./membership.route";
import customerPhotoRoute from "./customerPhoto.route";
import customerInviteRoute from "./customerInvite.routes";
import shopAssistantRoute from "./shopAssistant.route";
import generalTimeclockRoute from "./generalTimeclock.route";
import projectManagementRoute from "./projectManagement.route";
import calendarRoutes from "./calendar.routes";
import whatsNewRoute from "./whatsNew.route";
import internalTrayRoute from "./internalTray.route";
import trayDeviceRoute from "./trayDevice.route";
import mailRoute from "./mail.route";
import storyRoute from "./story.route";
import noteRoute from "./note.route";
import spotifyRoute from "./spotify.route";
import yapLineRoute from "./yapline.route";
import communicationRoute from "./communication.routes";
import publicFilesRoute from "./publicFiles.route";
import cannedReplyRoute from "./cannedReply.routes";
import leadFollowUpRoute from "./leadFollowUp.routes";
import webchatRoute from "./webchat.route";
import appSafetyRoute from "./appSafety.route";
import crmWebchatRoute from "./crmWebchat.routes";
import crmDemoRoute from "./crmDemo.routes";
import smsCampaignRoute from "./smsCampaign.routes";
import emailCampaignRoute from "./emailCampaign.routes";
import crmReportsRoute from "./crmReports.routes";
import crmAutomationRoute from "./crmAutomation.routes";
import marketingContactRoute from "./marketingContact.routes";
import aiAgentTaskRoute from "./aiAgentTask.routes";
import aiAgentCoachingRoute from "./aiAgentCoaching.routes";
import aiOperatingModeRoute from "./aiOperatingMode.routes";
import aiSalesRepRoute from "./aiSalesRep.routes";
import aiShadowDraftRoute from "./aiShadowDraft.routes";
import aiTrainingRoute from "./aiTraining.routes";
import crmLeadGroupRoute from "./crmLeadGroup.routes";
import crmCustomerRecordsRoute from "./crmCustomerRecords.routes";
import leadIntakeRoute from "./leadIntake.routes";
import crmLocationRoute from "./crmLocation.routes";
import crmPhoneNumberRoute from "./crmPhoneNumber.routes";
import crmExtensionSignInRoute from "./crmExtensionSignIn.routes";
import aiKnowledgeBaseRoute from "./aiKnowledgeBase.routes";
import contactRoute from "./contact.route";
import telnyxWebhookRoute from "./telnyxWebhook.route";
import emailUnsubscribeRoute from "./emailUnsubscribe.routes";
import customerFeedbackRoute from "./customerFeedback.routes";
import crmDealRoute from "./crmDeal.routes";
import youtubeRoute from "./youtube.route";
import suprahMeetRoute from "./suprahMeet.route";
// ➕ DEAL DESK — AI Deal Builder, Supra New Deal channel, Deal Queue, F&I rotation
import dealDeskRoute from "./dealDesk.routes";
import dealersCloudClosedDealsRoute from "./dealersCloudClosedDeals.routes";
import dealDeskPublicRoute from "./dealDeskPublic.routes";
import dealStatusPublicRoute from "./dealStatusPublic.routes";
import dealDeskTurnCarsPublicRoute from "./dealDeskTurnCarsPublic.routes";
import oneRoomRoute from "./oneRoom.routes";
import onlineBookingRoute from "./onlineBooking.routes";
import onlineBookingPublicRoute from "./onlineBookingPublic.routes";
import repoUpdateRoute from "./repoUpdate.route";
import customerShoppingRoute from "./customerShopping.route";
import shoppingEstimateAdminRoute from "./shoppingEstimateAdmin.route";
import shoppingValuationAssistantRoute from "./shoppingValuationAssistant.route";
import employeeDocumentsRoute from "./employeeDocuments.routes";
import employeeDocumentsPublicRoute from "./employeeDocumentsPublic.routes";
import testDriveAgreementPublicRoute from "./testDriveAgreementPublic.routes";
import teamShiftsRoute from "./teamShifts.routes";
import timeOffRoute from "./timeOff.routes";


const router = express.Router();
const defaultRoutes = [
  {
    path: "/vehicles",
    route: vehicleRoute,
  },
  {
    path: "/dashboard",
    route: dashboardRoute,
  },
  {
    path: "/sync",
    route: syncRoute,
  },
  {
    path: "/crm/meet",
    route: suprahMeetRoute,
  },

  {
    path: "/sync/feeds",
    route: feedSyncRoute,
  },
  {
    path: "/quotes",
    route: quoteRoute,
  },
  {
    path: "/quote-requests",
    route: customerQuoteRequestRoute,
  },
  {
    path: "/youtube",
    route: youtubeRoute,
  },
  {
    path: "/notifications",
    route: notificationRoute,
  },
  {
    path: "/crm/notifications",
    route: crmNotificationRoute,
  },
  {
    path: "/profile",
    route: profileRoute,
  },
  {
    path: "/appointments/dashboard",
    route: appointmentDashboardRoute,
  },
  {
    path: "/appointments",
    route: appointmentRoute,
  },
  {
    path: "/users",
    route: userRoute,
  },
  {
    path: "/google-calendar",
    route: googleCalendarRoute,
  },
  {
    path: "/organizations",
    route: organizationRoute,
  },
  {
    path: "/leads",
    route: leadRoute,
  },
  {
    path: "/crm/projects",
    route: projectManagementRoute,
  },
  {
    path: "/crm/whats-new",
    route: whatsNewRoute,
  },
  // Stories / Notes / Spotify — must stay ABOVE "/crm": keep these dedicated
  // prefixes from being shadowed by crm.route's dynamic "/:id"-style routes.
  {
    path: "/crm/stories",
    route: storyRoute,
  },
  {
    path: "/crm/notes",
    route: noteRoute,
  },
  {
    path: "/crm/spotify",
    route: spotifyRoute,
  },
  // Suprah YapLine — same shadowing rule: must stay ABOVE "/crm" so
  // crm.route's dynamic "/:id"-style routes don't capture
  // "/crm/yapline/sessions" and "/crm/yapline/recent".
  {
    path: "/crm/yapline",
    route: yapLineRoute,
  },
  // Suprah Communications (SMS + Telephony) — same shadowing rule: must
  // stay ABOVE "/crm" so crm.route's dynamic "/:id"-style routes don't
  // capture "/crm/communications/conversations" etc.
  {
    path: "/crm/communications",
    route: communicationRoute,
  },
  // Suprah One Desk Contacts (org-shared phonebook) — same shadowing rule:
  // must stay ABOVE "/crm" so crm.route's dynamic "/:id"-style routes don't
  // capture "/crm/contacts".
  {
    path: "/crm/contacts",
    route: contactRoute,
  },
  // Telnyx webhooks — PUBLIC (signature-verified in controller, no crmAuth).
  {
    path: "/webhooks/telnyx",
    route: telnyxWebhookRoute,
  },
  // Email unsubscribe — PUBLIC (JWT-signed token verified in controller, no crmAuth).
  {
    path: "/email/unsubscribe",
    route: emailUnsubscribeRoute,
  },
  {
    path: "/feedback",
    route: customerFeedbackRoute,
  },
  {
    path: "/mail",
    route: mailRoute,
  },
  {
    path: "/crm/canned-replies",
    route: cannedReplyRoute,
  },
  {
    path: "/crm/follow-ups",
    route: leadFollowUpRoute,
  },
  {
    path: "/crm/webchat",
    route: crmWebchatRoute,
  },
  {
    path: "/crm/demo",
    route: crmDemoRoute,
  },
  {
    path: "/crm/sms-campaigns",
    route: smsCampaignRoute,
  },
  {
    path: "/crm/email-campaigns",
    route: emailCampaignRoute,
  },
  {
    path: "/crm/marketing-contacts",
    route: marketingContactRoute,
  },
  {
    path: "/crm/ai-agent-tasks",
    route: aiAgentTaskRoute,
  },
  {
    path: "/crm/ai-coaching",
    route: aiAgentCoachingRoute,
  },
  {
    path: "/crm/ai-modes",
    route: aiOperatingModeRoute,
  },
  {
    path: "/crm/ai-sales-rep",
    route: aiSalesRepRoute,
  },
  {
    path: "/crm/ai-shadow-drafts",
    route: aiShadowDraftRoute,
  },
  {
    path: "/crm/ai-training",
    route: aiTrainingRoute,
  },
  {
    path: "/crm/lead-groups",
    route: crmLeadGroupRoute,
  },
  {
    path: "/crm/customer-records",
    route: crmCustomerRecordsRoute,
  },
  {
    path: "/crm/deals",
    route: crmDealRoute,
  },
  // ➕ DEAL DESK — same shadowing rule: must stay ABOVE "/crm" so
  // crm.route's dynamic "/:id"-style routes don't capture "/crm/deal-desk/*".
  // Separate from "/crm/deals" (existing crmDeal.routes) on purpose.
  {
    path: "/crm/deal-desk",
    route: dealDeskRoute,
  },
  {
    path: "/crm/dealerscloud/closed-deals",
    route: dealersCloudClosedDealsRoute,
  },
  // One Room: same rule, must stay ABOVE "/crm".
  {
    path: "/crm/one-room",
    route: oneRoomRoute,
  },
  // Website Purchase Widget — PUBLIC (rate-limited, CORS per dealer site, no auth).
  {
    path: "/public/deal-desk",
    route: dealDeskPublicRoute,
  },
  {
    path: "/public/deal-status",
    route: dealStatusPublicRoute,
  },
  {
    path: "/public/turn-cars",
    route: dealDeskTurnCarsPublicRoute,
  },
  {
    path: "/public/files",
    route: publicFilesRoute,
  },
  // Public new-hire fill-and-sign links. Token in the URL is the credential.
  {
    path: "/public/employee-documents",
    route: employeeDocumentsPublicRoute,
  },
  // Public customer test-drive agreement links. Token in the URL is the credential.
  {
    path: "/public/test-drive-agreements",
    route: testDriveAgreementPublicRoute,
  },
  {
    path: "/crm/booking",
    route: onlineBookingRoute,
  },
  {
    path: "/booking",
    route: onlineBookingPublicRoute,
  },
  {
    path: "/crm/lead-intake",
    route: leadIntakeRoute,
  },
  {
    path: "/crm/locations",
    route: crmLocationRoute,
  },
  {
    path: "/crm/phone-numbers",
    route: crmPhoneNumberRoute,
  },
  {
    path: "/crm/extension-sign-in",
    route: crmExtensionSignInRoute,
  },
  {
    path: "/crm/knowledge-base",
    route: aiKnowledgeBaseRoute,
  },
  {
    path: "/webchat",
    route: webchatRoute,
  },
  {
    path: "/app-safety",
    route: appSafetyRoute,
  },
  {
    path: "/crm/calendar",
    route: crmCalendarRoute,
  },
  // Native iOS registration for CRM / SupraSpace. Must stay above "/crm" so
  // "/api/crm/push/native/register" is not swallowed by crm.route.
  {
    path: "/crm/push",
    route: crmPushRoute,
  },
  // Employee Documents (HR packets, form fill, e-sign). Must stay ABOVE "/crm".
  {
    path: "/crm/hr/documents",
    route: employeeDocumentsRoute,
  },
  // Team shifts, days off, and time-off requests. Must stay ABOVE "/crm".
  {
    path: "/crm/hr/shifts",
    route: teamShiftsRoute,
  },
  {
    path: "/crm/hr/time-off",
    route: timeOffRoute,
  },
  {
    path: "/crm",
    route: crmRoute,
  },
  {
    path: "/invitations",
    route: invitationRoute,
  },
  {
    // Staff ask to delete their account; their dealership admin decides (2026-11-12).
    path: "/account-deletion-requests",
    route: staffDeletionRequestRoute,
  },
  {
    path: "/crm/aftermarket",
    route: crmAftermarketRoute,
  },
  {
    path: "/crm/garage-review",
    route: garageReviewRoute,
  },
  {
    path: "/crm/reviews",
    route: dealershipReviewRoute,
  },
  {
    path: "/crm/auction-review",
    route: auctionListingReviewRoute,
  },
  {
    path: "/crm/vehicle-reengagement",
    route: vehicleReengagementRoute,
  },
  {
    path: "/crm/price-drop-emails",
    route: priceDropEmailRoute,
  },
  {
    path: "/crm/reports",
    route: crmReportsRoute,
  },
  {
    path: "/crm/automations",
    route: crmAutomationRoute,
  },
  {
    path: "/aftermarket",
    route: aftermarketRoute,
  },
  {
    path: "/driver-tracking",
    route: driverTrackingRoute,
  },
  {
    path: "/dispatch-channels",
    route: dispatchChannelRoute,
  },
  {
    path: "/integrations",
    route: integrationsRoute,
  },
  {
    path: "/external-rep",
    route: externalRepRoute,
  },
  {
    path: "/admin",
    route: adminRoute,
  },
  {
    path: "/payments",
    route: paymentRoute,
  },
  {
    path: "/driver-requests",
    route: driverRequestRoute,
  },
  {
    path: "/service",
    route: serviceRoute,
  },
  {
    path: "/customer/vehicles",
    route: ownedVehicleRoute,
  },
  {
    path: "/customer/wallet",
    route: walletRoute,
  },
  {
    path: "/driver-payouts",
    route: driverPayoutRoute,
  },
  {
    path: "/supraleo",
    route: supraleoRoute,
  },
  {
    path: "/crm/timeproof",
    route: crmTimeprofRoute,
  },
  {
    path: "/supraspace",
    route: supraSpaceRoute,
  },
  {
    path: "/auth",
    route: authRoute,
  },
  {
    path: "/dev",
    route: devToolsRoute,
  },
  {
    path: "/push",
    route: pushRoute,
  },
  {
    path: "/loads",
    route: loadRoute,
  },
  {
    path: "/analytics",
    route: analyticsRoute,
  },
  {
    path: "/suprah-radar",
    route: suprahRadarRoute,
  },
  {
    path: "/activity",
    route: activityRoute,
  },
  {
    path: "/user-activity",
    route: userActivityLogRoute,
  },
  {
    path: "/customers",
    route: customerRoute,
  },

  {
    path: "/customer/leads",
    route: customerLeadRoute,
  },
  {
    path: "/crm/feeds/reactions",
    route: feedReactionRoute,
  },
  {
    path: "/crm/feeds",
    route: feedRoute,
  },
  {
    path: "/employee-of-month",
    route: employeeOfMonthRoute,
  },
  {
    path: "/crm/biometric",
    route: crmBiometricRoute,
  },
  {
    path: "/crm/daypulse",
    route: dayPulseRoute,
  },
  {
    path: "/org-lead",
    route: orgLeadRoute,
  },
  {
    path: "/driver-profile",
    route: driverProfileRoute,
  },
  {
    path: "/calendar",
    route: calendarRoutes,
  },
  {
    path: "/linked-accounts",
    route: linkedAccountRoute,
  },
  {
    path: "/team-pulse",
    route: teamPulseRoute,
  },
  {
    path: "/locator",
    route: locatorRoute,
  },
  {
    path: "/departments",
    route: departmentsRoute,
  },
  {
    path: "/timeclock",
    route: generalTimeclockRoute,
  },
  {
    path: "/customer-concern",
    route: customerConcernRoute,
  },
  {
    path: "/customer-call",
    route: customerCallRoute,
  },
  {
    path: "/deal-board",
    route: dealBoardRoute,
  },
  {
    path: "/schedules",
    route: scheduleRoute,
  },
  {
    path: "/customer/saved-vehicles",
    route: savedVehicleRoute,
  },
  {
    path: "/customer/shopping",
    route: customerShoppingRoute,
  },
  {
    path: "/shopping-estimates",
    route: shoppingEstimateAdminRoute,
  },
  {
    path: "/shopping-valuation",
    route: shoppingValuationAssistantRoute,
  },
  {
    path: "/customer/dealership-chat",
    route: customerDealershipChatRoute,
  },
  {
    path: "/shop-assistant",
    route: shopAssistantRoute,
  },
  {
    path: "/customer/auction-listings",
    route: auctionListingRoute,
  },
  {
    path: "/referral-leads",
    route: referralLeadRoute,
  },
  {
    path: "/membership",
    route: membershipRoute,
  },
  {
    path: "/photos",
    route: customerPhotoRoute,
  },
  {
    path: "/crm/customer-invites",
    route: customerInviteRoute,
  },
  {
    path: "/internal",
    route: internalTrayRoute,
  },
  {
    path: "/tray-device",
    route: trayDeviceRoute,
  },
  {
    path: "/repo-updates",
    route: repoUpdateRoute,
  },
];
defaultRoutes.forEach((route) => {
  // Plan limits (2026-11-27): a plan check runs first for the modules a plan
  // can lock or count (see services/planLimits); none for every other module.
  router.use(route.path, ...planGatesFor(route.path), route.route);
});
export default router;
