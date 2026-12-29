import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import mongoose from "mongoose";
import { createHash } from "crypto";
// t
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { ApiError } from "../utils/ApiError";
import {
  DOCUMENT_FILE_UNAVAILABLE,
  DOCUMENT_NOT_FOUND,
  DRIVER_NOT_FOUND,
  DRIVER_PROFILE_NOT_FOUND,
  INVALID_LINK,
  LOAD_NOT_FOUND,
  LOAD_UNAVAILABLE_FOR_DRIVER,
  SELECT_ORGANIZATION,
  responsibleDispatcherPhrase,
} from "../utils/userMessages";
import Load from "../models/Load.model";
import {
  getLoadAcceptanceMaterialVersion,
} from "../services/loadAcceptanceMaterial.service";
import {
  assertNoDriverCommitmentConflict,
  withDriverCommitmentLock,
} from "../services/driverWorkCommitment.service";
import { markNewLoadAlertsUnavailable } from "../services/newLoadAlert.service";
import User, { IUser } from "../models/User.model";
import DriverProfile, {
  REQUIRED_COMPLIANCE_DOCS,
  complianceExpiryItems,
  expiringSoonItems,
  describeComplianceItems,
  isComplianceExpiredAt,
} from "../models/DriverProfile.model";
import DriverRequest from "../models/DriverRequest.model";
import DriverLocation from "../models/DriverLocation.model";
import LoadTripPoint, { TRIP_HISTORY_RETENTION_DAYS } from "../models/LoadTripPoint.model";
import storageService from "../services/storage.service";
import { BucketType } from "../services/storage.service";
import DriverPayout from "../models/DriverPayout.model";
import { driverEarningsSummary } from "../services/driverEarnings.service";
import logger from "../utils/logger";
import { getSignedProofUrl } from "../utils/signedUrlCache";
import {
  activeOrganizationObjectIds,
  isOrganizationActive,
} from "../services/activeOrganizations.service";
import { getSocketIO, emitToOrg, emitToUser } from "../utils/socketEmitter";
import { safeCreateNotification, notifyOrgAdmins } from "../utils/safeNotification";
import activityService from "../services/activity.service";
import Notification from "../models/Notification.model";
import { parseClientRequestId } from "../utils/clientRequestId";
import { GPS_LIVE_MS, GPS_SILENCE_ALERT_MS } from "../constants/driverGps";
import { countBy, driverTrackerMetrics } from "../utils/metrics";
import {
  ACTIVE_LOAD_STATUSES,
  VEHICLES_ON_BOARD_STATUSES as SHARED_VEHICLES_ON_BOARD_STATUSES,
  isAllowedLoadTransition,
} from "../constants/loadStatus";
import DispatchChatMessage from "../models/DispatchChatMessage.model";
import LoadReleaseRequest, {
  LOAD_RELEASE_REQUEST_REASONS,
  LoadReleaseRequestReason,
} from "../models/LoadReleaseRequest.model";
import {
  emitToDispatchChatThreadParticipants,
  ensureDispatchChatThread,
  touchDispatchChatThread,
} from "../services/dispatchChat.service";
import notificationService from "../services/notification.service";
import { driverSignSchema } from "../validations/load.validation";
import {
  assertDriverCanTakeNewWork,
  finalizeDriverStatusChangeIfClear,
  getDriverLocationRequirement,
  getDriverStatusContext,
  getDriverWorkEligibility,
} from "../services/driverStatusTransition.service";
import {
  assertDriverLoadCompatibility,
  evaluateDriverLoadCompatibilityWithRecommendations,
} from "../services/driverLoadCompatibility.service";
import { getDispatchProximityOrigins } from "../services/driverDispatchProximity.service";
import { MAX_PLACE_QUERY_LENGTH, positionOf } from "../services/placeLookup.service";
import { stopAddressText } from "../services/loadRoute.service";
import { getCoordinatesFromZip } from "../utils/calculations";
import {
  GPS_TRACKING_LOAD_STATUSES,
  emitDriverLocationToResponsibleDispatchers,
  getDriverGpsTrackingLoads,
} from "../services/driverLocationAccess.service";
import {
  clearDriverExactLocationIfUnneeded,
} from "../services/driverLocationRetention.service";
import {
  getDriverGpsPolicyAcrossOrganizations,
  ingestDriverLocation,
} from "../services/driverLocationIngest.service";
import { isOrganizationAdminFor } from "../services/driverLocationAccess.service";
import {
  appendLoadLifecycleOutbox,
  createLoadLifecycleOutboxEvent,
  flushLoadLifecycleOutboxAfterRequest,
  handOffReleaseRequestNotices,
} from "../services/loadLifecycleOutbox.service";
import {
  DRIVER_ACTIVE_LOAD_STATUSES,
  assertDriverReviewCenterAccess,
  assertDriverReviewMutationAccess,
  resolveDriverReviewAccess,
} from "../services/driverReviewAccess.service";
import {
  checkLoadCancellation,
  isReassignableLoad,
  parseLoadCancellationInput,
  proofOfDeliveryBelongsTo,
  proofOfDeliveryOwnedByFilter,
} from "../services/loadLifecyclePolicy";
import { LOAD_CANCELLATION_REASON_LABELS } from "../constants/loadCancellation";
import { inventoryStatusAtDelivery, inventoryVehicleIdsFollowingLoad, type LoadInventoryStatus } from "../services/loadInventoryStatus";
import { announceReopenedQuotes, reopenQuotesOfDeletedLoads } from "../services/quoteReopen.service";
import { afterLoadCancelled } from "../services/loadBilling.service";
import {
  customerHearsEvent,
  customerShipmentNotification,
  findQuoteCustomer,
  type CustomerShipmentEvent,
} from "../services/customerShipments.service";
import {
  findQuoteSalesperson,
  salespersonNotification,
  type SalespersonOptions,
} from "../services/leadSalesperson.service";
import { emailStaffQuoteCustomer, type StaffQuoteEmailEvent } from "../services/staffQuoteCustomerEmail";
import { previewLoadIds } from "../utils/previewLoadIds";
import {
  DRIVER_CURRENT_LOAD_STATUSES,
  driverLoadHistoryFilter,
  driverLoadHistoryParams,
  historyPagination,
} from "../utils/driverLoadHistory";
import {
  approveDriverVerification,
  evaluateDriverVerificationEligibility,
  listDriverReviewEvents,
  missingVerificationDetails,
  recordDriverReviewEvent,
  reviewDriverDocument,
} from "../services/driverVerificationReview.service";

// ── Driver contract signature — required on both accept and request; a
// driver cannot take a load without agreeing to terms and signing. ──
function parseDriverSignature(body: unknown) {
  const result = driverSignSchema.safeParse(body);
  if (!result.success) {
    const message =
      result.error.issues[0]?.message || "A signed contract is required";
    throw new ApiError(400, message);
  }
  return result.data;
}

const getUser = (req: ExpressRequest) => req.user as IUser;

const buildDriverTrackerLoadRoute = (
  loadId: unknown,
  driverId: unknown,
  loadNumber?: unknown,
) => {
  const safeLoadId = String(loadId ?? "").trim();
  const safeDriverId = String(driverId ?? "").trim();
  const safeLoadNumber = String(loadNumber ?? safeLoadId).trim() || safeLoadId;
  return `/driver-tracker?loadInquiryId=${encodeURIComponent(safeLoadId)}&inquiryDriverId=${encodeURIComponent(safeDriverId)}&inquiryLoadNumber=${encodeURIComponent(safeLoadNumber)}`;
};


function assignmentCompatibilityOverrides(load: any) {
  const stored = load?.assignmentCompatibilityOverrides;
  if (
    stored &&
    typeof stored.overrideAvailability === "boolean" &&
    typeof stored.overrideCapacity === "boolean"
  ) {
    return {
      overrideAvailability: stored.overrideAvailability,
      overrideCapacity: stored.overrideCapacity,
      legacyFallback: false,
    };
  }

  // Legacy Assigned loads predate persisted override decisions. Preserve their
  // existing ability to accept when no material edit is detected; all newly
  // assigned loads persist the exact override decisions and are fully rechecked.
  return {
    overrideAvailability: true,
    overrideCapacity: true,
    legacyFallback: true,
  };
}


/**
 * Remove staff-only/internal fields before a Load leaves a driver-facing API.
 * Drivers still receive the operational route, contacts, vehicles, dates,
 * instructions and compensation they need to evaluate or execute the load.
 */
function sanitizeLoadForDriver(load: any, driverId: string) {
  const source = load?.toJSON ? load.toJSON() : { ...(load ?? {}) };
  const requests = Array.isArray(source.driverRequests)
    ? source.driverRequests
    : [];
  const myRequest = requests.find(
    (request: any) => String(request?.driverId ?? "") === String(driverId),
  );

  const vehicles = Array.isArray(source.vehicles)
    ? source.vehicles.map((vehicle: any) => {
        const { inspectionPhotoUrl: _privateInspectionKey, ...safeVehicle } =
          vehicle ?? {};
        return safeVehicle;
      })
    : [];

  const contract = source.contract
    ? {
        agreedToTerms: Boolean(source.contract.agreedToTerms),
        signedAt: source.contract.signedAt ?? null,
        signerName: source.contract.signerName ?? "",
      }
    : undefined;

  const driverContract = source.driverContract
    ? {
        agreedToTerms: Boolean(source.driverContract.agreedToTerms),
        signedAt: source.driverContract.signedAt ?? null,
        signerName: source.driverContract.signerName ?? "",
      }
    : undefined;

  const proofOfDelivery = source.proofOfDelivery
    ? {
        submittedAt: source.proofOfDelivery.submittedAt ?? null,
        note: source.proofOfDelivery.note ?? "",
        confirmedAt: source.proofOfDelivery.confirmedAt ?? null,
      }
    : undefined;

  const proofOfPickup = source.proofOfPickup
    ? {
        submittedAt: source.proofOfPickup.submittedAt ?? null,
        note: source.proofOfPickup.note ?? "",
      }
    : undefined;

  const pricingEnabled = source.pricing?.isPricingEnabled !== false;
  const pricingVisible = source.pricing?.isVisibleToDriver !== false;
  const driverPricing = source.pricing
    ? !pricingEnabled
      ? {
          // Dispatch intentionally skipped compensation. Preserve route distance
          // but never synthesize a zero-dollar price.
          miles: source.pricing.miles ?? null,
          isPricingEnabled: false,
          isVisibleToDriver: false,
        }
      : pricingVisible
        ? source.postType === "assign-carrier"
          ? {
              // Direct assignments expose one authoritative compensation value.
              miles: source.pricing.miles ?? null,
              carrierPayAmount: source.pricing.carrierPayAmount ?? null,
              isPricingEnabled: true,
              isVisibleToDriver: true,
            }
          : {
              ...source.pricing,
              isPricingEnabled: true,
              isVisibleToDriver: true,
            }
        : {
            // Route distance is operational, not compensation.
            miles: source.pricing.miles ?? null,
            isPricingEnabled: true,
            isVisibleToDriver: false,
          }
    : undefined;

  const myAmendments: any[] = Array.isArray(source.driverAmendments)
    ? source.driverAmendments.filter(
        (amendment: any) => String(amendment?.driverId ?? "") === String(driverId),
      )
    : [];
  const assignedAtMs = source.assignedAt ? new Date(source.assignedAt).getTime() : 0;
  // A hidden-pricing load may still change its actual compensation, but the
  // driver-facing change must not reveal the hidden amount.
  const driverVisibleChanges = (amendment: any) =>
    Array.isArray(amendment?.changes)
      ? amendment.changes.map((change: any) => {
          const field = String(change.field ?? "");
          const label = String(change.label ?? "Load Details");
          if (!pricingVisible && field === "pricing") {
            return {
              field,
              label,
              before: "Pricing hidden by Dispatch",
              after: "Pricing hidden by Dispatch",
            };
          }
          return {
            field,
            label,
            before: String(change.before ?? ""),
            after: String(change.after ?? ""),
          };
        })
      : [];

  const {
    orgId: _legacyOrgId,
    createdBy: _createdBy,
    quoteId: _quoteId,
    dispatchOwnerId: _dispatchOwnerId,
    assignmentMaterialFingerprint: _assignmentMaterialFingerprint,
    assignmentCompatibilityOverrides: _assignmentCompatibilityOverrides,
    driverAmendments: _driverAmendments,
    driverRequests: _driverRequests,
    pricing: _pricing,
    notes: _staffNotes,
    arrivals: _arrivals,
    // Drivers read their condition report (with photo links) from /condition.
    conditionReports: _conditionReports,
    deliverySignature: _deliverySignature,
    ...rest
  } = source;

  // Only this driver's own "I've arrived" taps (an earlier driver's don't count).
  const myArrivals = Object.fromEntries(
    (["pickup", "delivery"] as const).flatMap((stop) => {
      const arrival = source.arrivals?.[stop];
      return arrival?.at && String(arrival.driverId ?? "") === String(driverId)
        ? [[stop, { at: arrival.at }]]
        : [];
    }),
  );

  return {
    ...rest,
    vehicles,
    ...(driverPricing ? { pricing: driverPricing } : {}),
    ...(contract ? { contract } : {}),
    ...(driverContract ? { driverContract } : {}),
    ...(proofOfPickup ? { proofOfPickup } : {}),
    ...(proofOfDelivery ? { proofOfDelivery } : {}),
    ...(Object.keys(myArrivals).length ? { arrivals: myArrivals } : {}),
    // Opaque material version only; internal assignment fingerprints and
    // dispatcher override decisions never leave the server.
    acceptanceMaterialVersion: getLoadAcceptanceMaterialVersion(source),
    pendingDriverAmendments: myAmendments
      .filter((amendment: any) => amendment?.status === "pending")
      .map((amendment: any) => ({
        id: String(amendment._id),
        createdAt: amendment.createdAt ?? null,
        loadStatusAtChange: amendment.loadStatusAtChange ?? null,
        materialVersionBefore: amendment.materialVersionBefore ?? null,
        materialVersionAfter: amendment.materialVersionAfter ?? null,
        changes: driverVisibleChanges(amendment),
      })),
    // Every change Dispatch made during this driver's current assignment,
    // newest first, for the Current Load "View changes" history.
    driverLoadChanges: myAmendments
      .filter((amendment: any) => {
        if (!assignedAtMs) return true;
        const createdMs = new Date(amendment?.createdAt ?? 0).getTime();
        return Number.isFinite(createdMs) && createdMs >= assignedAtMs;
      })
      .sort(
        (a: any, b: any) =>
          new Date(b?.createdAt ?? 0).getTime() - new Date(a?.createdAt ?? 0).getTime(),
      )
      .map((amendment: any) => ({
        id: String(amendment._id),
        createdAt: amendment.createdAt ?? null,
        loadStatusAtChange: amendment.loadStatusAtChange ?? null,
        status: amendment.status ?? "pending",
        acknowledgedAt: amendment.acknowledgedAt ?? null,
        seenAt: amendment.seenAt ?? null,
        changes: driverVisibleChanges(amendment),
      })),
    hasRequested: Boolean(myRequest),
    myRequestedAt: myRequest?.requestedAt ?? null,
  };
}


/**
 * Staged disclosure for the shared Available Loads board.
 *
 * A Posted/unassigned Load can be browsed by drivers from across the platform.
 * Before assignment they receive enough information to make a work decision,
 * but not customer/contact identifiers or exact operational access details.
 *
 * Requesting a Load does NOT unlock these fields. Full operational details are
 * returned only after this exact driver is assigned to the Load.
 */
function sanitizeAvailableLoadForDriver(load: any, driverId: string) {
  const source = load?.toJSON ? load.toJSON() : { ...(load ?? {}) };
  const requests = Array.isArray(source.driverRequests)
    ? source.driverRequests
    : [];
  const myRequest = requests.find(
    (request: any) => String(request?.driverId ?? "") === String(driverId),
  );

  const redactLocation = (location: any) => ({
    // Coarse route information is sufficient for evaluating geography.
    city: String(location?.city ?? ""),
    state: String(location?.state ?? ""),
    zip: String(location?.zip ?? ""),
    country: String(location?.country ?? ""),
    locationType: location?.locationType ?? undefined,

    // Preserve the normal frontend object shape without exposing PII.
    name: "",
    address: "Available after assignment",
    phone: "",
    phoneExt: "",
    email: "",
    contactName: "",
    notes: "",
  });

  const vehicles = Array.isArray(source.vehicles)
    ? source.vehicles.map((vehicle: any) => {
        const vin = String(vehicle?.vin ?? "").trim();
        return {
          year: vehicle?.year ?? undefined,
          make: String(vehicle?.make ?? ""),
          model: String(vehicle?.model ?? ""),
          color: String(vehicle?.color ?? ""),
          condition: vehicle?.condition ?? "Operable",
          // A full VIN is an exact asset identifier. Show only a recognizable
          // suffix until Dispatch actually assigns this driver.
          vin: vin
            ? `••••••${vin.slice(-6).toUpperCase()}`
            : "",
        };
      })
    : [];

  const publicInfo =
    source.additionalInfo?.visibility === "public"
      ? {
          visibility: "public",
          notes: String(source.additionalInfo?.notes ?? ""),
          instructions: String(source.additionalInfo?.instructions ?? ""),
          // Reference numbers can identify a customer/order in another org.
          referenceNumber: "",
        }
      : {
          visibility: source.additionalInfo?.visibility ?? "private",
          notes: "",
          instructions: "",
          referenceNumber: "",
        };

  const dates = source.dates
    ? {
        firstAvailable: source.dates.firstAvailable ?? null,
        pickupDeadline: source.dates.pickupDeadline ?? null,
        deliveryDeadline: source.dates.deliveryDeadline ?? null,
        // Date notes often contain appointment/contact/gate instructions.
        notes: "",
      }
    : undefined;

  const pricingEnabled = source.pricing?.isPricingEnabled !== false;
  const pricingVisible = source.pricing?.isVisibleToDriver !== false;
  const pricing = source.pricing
    ? !pricingEnabled
      ? {
          miles: source.pricing.miles ?? null,
          isPricingEnabled: false,
          isVisibleToDriver: false,
        }
      : pricingVisible
        ? source.postType === "assign-carrier"
          ? {
              // Available loads created from Assign Carrier also use one flat
              // Total Driver Pay. Never expose legacy $/mi or COD fields here.
              miles: source.pricing.miles ?? null,
              carrierPayAmount: source.pricing.carrierPayAmount ?? null,
              isPricingEnabled: true,
              isVisibleToDriver: true,
            }
          : {
              // Load Board keeps the existing posted compensation structure.
              miles: source.pricing.miles ?? null,
              pricePerMile: source.pricing.pricePerMile ?? null,
              carrierPayAmount: source.pricing.carrierPayAmount ?? null,
              isPricingEnabled: true,
              isVisibleToDriver: true,

              // Internal estimate, cash-collection and balance details unlock only
              // after assignment.
              estimatedRate: undefined,
              copCodAmount: undefined,
              balanceAmount: undefined,
            }
        : {
            // Hidden pricing must be redacted server-side, not merely hidden in UI.
            miles: source.pricing.miles ?? null,
            isPricingEnabled: true,
            isVisibleToDriver: false,
          }
    : undefined;

  return {
    _id: source._id,
    loadNumber: source.loadNumber,
    postType: source.postType,
    status: source.status,
    pickupLocation: redactLocation(source.pickupLocation),
    deliveryLocation: redactLocation(source.deliveryLocation),
    vehicles,
    trailerType: source.trailerType,
    ...(dates ? { dates } : {}),
    ...(pricing ? { pricing } : {}),
    additionalInfo: publicInfo,
    createdAt: source.createdAt ?? null,
    updatedAt: source.updatedAt ?? null,

    // Explicit UI/API contract: this is intentionally a limited Load view.
    detailsDisclosure: {
      stage: "available",
      exactLocationsAvailableAfterAssignment: true,
      contactDetailsAvailableAfterAssignment: true,
      fullVinAvailableAfterAssignment: true,
      privateInstructionsAvailableAfterAssignment: true,
      pricingVisibleToDriver: pricingVisible,
    },

    hasRequested: Boolean(myRequest),
    myRequestedAt: myRequest?.requestedAt ?? null,
  };
}

// The active workload statuses are centralized in driverReviewAccess.service
// so Driver Tracking and Review Center cannot drift on relationship state.

// ─── Loosely-typed service aliases ───────────────────────────────────────────
// activityService and the notification utils type their `type` param as
// closed string unions that don't yet include the driver-lifecycle events
// introduced here (load_reassigned, load_dropped, load_request_approved, …).
// Until those unions are extended in the service files, these aliases keep
// the controller compiling; every call site is wrapped in a non-fatal
// try/catch, so an unknown enum value at runtime logs and moves on instead
// of failing the request. PROPER FIX: add the new event names to the
// ActivityType / NotificationType unions (and the Activity model enum).
const logLoadActivityLoose = activityService.logLoadActivity.bind(
  activityService,
) as unknown as (
  userId: string,
  organizationId: string,
  type: string,
  loadId: string,
  description: string,
) => Promise<unknown>;

const safeCreateNotificationLoose = safeCreateNotification as unknown as (
  args: Record<string, unknown>,
) => Promise<unknown>;

const notifyOrgAdminsLoose = notifyOrgAdmins as unknown as (
  organizationId: string,
  type: string,
  title: string,
  message: string,
  metadata?: Record<string, unknown>,
  excludeUserId?: string,
) => Promise<unknown>;

// ─── Real-time helpers ────────────────────────────────────────────────────────
// EVERY load status change must reach BOTH audiences:
//   · the driver's Account/app        → user:{driverId} "driver:loads_updated"
//   · the Transportation page + Tracker → org:{orgId}   "load:change"
// The org broadcast was previously missing from driver-side actions, which
// left the Transportation page stale until a manual refresh.

const emitLoadSync = (
  organizationId: string | undefined,
  driverIds: Array<string | undefined | null>,
  loadId: string,
) => {
  const io = getSocketIO();
  if (!io) return;
  if (organizationId) {
    io.to(`org:${organizationId}`).emit("load:change", {
      action: "updated",
      loadId,
    });
  }
  for (const driverId of driverIds) {
    if (driverId) {
      io.to(`user:${driverId}`).emit("driver:loads_updated", { loadId });
    }
  }
};


// Persist dispatcher-triggered load assignment/reassignment activity inside
// the exact private Dispatcher ↔ Driver chat. This is intentionally non-fatal:
// the load state and the normal notification remain authoritative even if the
// chat timeline is temporarily unavailable.
async function persistDispatcherLoadChatEvent(params: {
  dispatcher: IUser;
  organizationId: string;
  driverId: string;
  eventType: string;
  title: string;
  message: string;
  metadata: Record<string, unknown>;
}) {
  const {
    dispatcher,
    organizationId,
    driverId,
    eventType,
    title,
    message,
    metadata,
  } = params;

  try {
    const thread: any = await ensureDispatchChatThread({
      organizationId,
      dispatcherId: dispatcher._id,
      driverId,
    });

    const explicitUnreadParticipantIds = new Set(
      Array.isArray((metadata as any)?.unreadForParticipantIds)
        ? ((metadata as any).unreadForParticipantIds as unknown[])
            .map((value) => String(value ?? "").trim())
            .filter(Boolean)
        : [],
    );
    const participantIds = [
      dispatcher._id.toString(),
      String(driverId),
    ];
    const readBy =
      explicitUnreadParticipantIds.size > 0
        ? participantIds.filter(
            (participantId) =>
              !explicitUnreadParticipantIds.has(participantId),
          )
        : [dispatcher._id.toString()];

    const chatMessage: any = await DispatchChatMessage.create({
      organizationId,
      threadId: thread._id,
      dispatcherId: dispatcher._id,
      driverId,
      senderId: dispatcher._id,
      senderRole: "dispatcher",
      messageType: "system",
      systemEvent: {
        type: eventType,
        title,
        message,
        metadata: {
          ...metadata,
          sentByUserId: dispatcher._id.toString(),
          sentByName: dispatcher.name || "Dispatch",
        },
      },
      content: message,
      attachments: [],
      // Existing events preserve their previous semantics. Test-14
      // lifecycle events opt in through unreadForParticipantIds so the same
      // durable system row can surface to both participants.
      readBy,
    });

    await touchDispatchChatThread({
      threadId: thread._id,
      senderId: dispatcher._id,
      messageType: "system",
      content: message,
      fallbackPreview: title,
      at: chatMessage.createdAt,
    });

    emitToDispatchChatThreadParticipants(
      thread,
      "dispatch-chat:message",
      {
        id: String(chatMessage._id),
        threadId: String(thread._id),
        dispatcherId: dispatcher._id.toString(),
        driverId,
        sender: {
          id: dispatcher._id.toString(),
          name: dispatcher.name || "Dispatcher",
          email: dispatcher.email || "",
          role: dispatcher.role,
        },
        senderRole: "dispatcher" as const,
        messageType: "system" as const,
        systemEvent: chatMessage.systemEvent,
        content: message,
        attachments: [],
        readBy: readBy.map((id) => String(id)),
        createdAt: chatMessage.createdAt,
        updatedAt: chatMessage.updatedAt,
      },
    );
  } catch (err) {
    logger.error(
      {
        err,
        driverId,
        dispatcherId: dispatcher._id.toString(),
        eventType,
      },
      "Non-fatal: failed to persist load activity into private Dispatch Chat",
    );
  }
}

// Resolve ownership for an older assigned load only when the private chat
// history contains explicit dispatcher-authored assignment evidence. Never
// guess from organization membership: privacy is more important than forcing
// a recipient for legacy data.
async function resolveExplicitDispatchOwnerFromAssignmentHistory(params: {
  organizationId: string;
  driverId: string;
  loadId: string;
}) {
  const { organizationId, driverId, loadId } = params;

  const evidence: any = await DispatchChatMessage.findOne({
    organizationId,
    driverId,
    senderRole: "dispatcher",
    messageType: "system",
    "systemEvent.metadata.loadId": loadId,
    "systemEvent.type": {
      $in: [
        "driver_load_assigned",
        "driver_load_request_approved",
      ],
    },
  })
    .select("dispatcherId senderId createdAt")
    .sort({ createdAt: -1 })
    .lean();

  const candidateId = String(
    evidence?.dispatcherId ?? evidence?.senderId ?? "",
  ).trim();
  if (!candidateId) return null;

  const dispatcher = await User.findOne({
    _id: candidateId,
    organizationId,
    role: { $in: ["employee", "admin", "super_admin"] },
    isActive: true,
  })
    .select("_id")
    .lean();

  return dispatcher?._id ?? null;
}


const RELEASE_REQUEST_ELIGIBLE_STATUSES = ACTIVE_LOAD_STATUSES;

function releaseRequestSummary(request: any) {
  if (!request) return null;
  return {
    id: String(request._id),
    status: request.status,
    priority: request.priority,
    reason: request.reason,
    message: request.message ?? null,
    requestedAt: request.requestedAt ?? request.createdAt ?? null,
    dispatcherId: request.dispatcherId ? String(request.dispatcherId) : null,
  };
}

function compatibilityNoticeMessages(compatibility: any): string[] {
  if (!compatibility) return [];
  const messages: string[] = [];
  const pickupDay = compatibility.availability?.pickupDay;
  if (compatibility.availability?.status === "off_schedule") {
    messages.push(
      `Pickup is outside your regular Work Availability${pickupDay ? ` (${pickupDay})` : ""}.`,
    );
  }
  if (compatibility.capacity?.status !== "match" && !compatibility.trailer?.driverTrailerType) {
    messages.push(
      "You haven't set up your trailer yet. On the Equipment page, choose your trailer type and how many vehicles it carries, so Dispatch can see which loads fit.",
    );
  } else if (compatibility.capacity?.status === "exceeded") {
    messages.push(
      `This load has ${compatibility.capacity.requiredVehicles} vehicles, more than the ${compatibility.capacity.maxVehicles} your trailer is set to carry. If your trailer can carry more, update it on the Equipment page.`,
    );
  } else if (compatibility.capacity?.status === "unknown") {
    messages.push("We couldn't check this load against your trailer. Check your trailer details on the Equipment page.");
  }
  if (compatibility.trailer?.status === "mismatch") {
    messages.push(
      `Trailer mismatch: load requires ${compatibility.trailer.requiredTrailerType || "another trailer type"}, while your profile lists ${compatibility.trailer.driverTrailerType || "a different trailer"}.`,
    );
  }
  if (compatibility.serviceArea?.status === "outside") {
    messages.push("Pickup is outside your configured service radius.");
  }
  if (compatibility.preferredRoute?.status === "not_preferred") {
    messages.push("This route is outside your saved route preferences.");
  }
  return messages;
}

async function findActiveDispatcherForLoad(
  load: any,
  candidateId: string,
) {
  const normalizedId = String(candidateId ?? "").trim();
  if (!normalizedId || !mongoose.Types.ObjectId.isValid(normalizedId)) {
    return null;
  }

  const dispatcher: any = await User.findOne({
    _id: normalizedId,
    role: { $in: ["employee", "admin", "super_admin"] },
    isActive: true,
  })
    .select("_id role organizationId dispatcherOrganizationIds name email")
    .lean();

  if (!dispatcher) return null;

  const targetOrganizationId = String(load.organizationId ?? "");
  const directOrganizationMatch =
    String(dispatcher.organizationId ?? "") === targetOrganizationId;
  const scopedDispatcherMatch =
    dispatcher.role === "employee" &&
    Array.isArray(dispatcher.dispatcherOrganizationIds) &&
    dispatcher.dispatcherOrganizationIds.some(
      (id: unknown) => String(id) === targetOrganizationId,
    );

  // Keep the same explicit dispatcherOrganizationIds capability recognized by
  // trackingOrganizationOnly. A designated cross-org dispatcher must remain a
  // valid responsible dispatcher after assignment/reconfirmation.
  if (
    dispatcher.role !== "super_admin" &&
    !directOrganizationMatch &&
    !scopedDispatcherMatch
  ) {
    return null;
  }

  return dispatcher;
}

async function resolveActiveDispatcherForLoad(load: any, driverId: string) {
  let dispatcher = await findActiveDispatcherForLoad(
    load,
    String((load as any).dispatchOwnerId ?? ""),
  );
  if (dispatcher) return dispatcher;

  const recovered = await resolveExplicitDispatchOwnerFromAssignmentHistory({
    organizationId: String(load.organizationId),
    driverId,
    loadId: String(load._id),
  });

  dispatcher = await findActiveDispatcherForLoad(
    load,
    String(recovered ?? ""),
  );
  if (!dispatcher) return null;

  // Repair legacy ownership without calling load.save(), which could write a
  // stale in-memory Load over a newer concurrent state. The repair is
  // best-effort; callers still receive the exact validated dispatcher.
  // timestamps:false keeps updatedAt, so the caller's own revision-checked
  // write in this same request still matches.
  const repairResult = await Load.updateOne(
    expectedLoadRevisionFilter(load, {
      organizationId: load.organizationId,
    }),
    { $set: { dispatchOwnerId: dispatcher._id } },
    { timestamps: false },
  );

  if (repairResult.modifiedCount > 0) {
    (load as any).dispatchOwnerId = dispatcher._id;
    // Should stop appearing once migrate-load-dispatch-owner has run.
    logger.warn(
      { event: "dispatch_owner_recovered", loadId: String(load._id), dispatcherId: String(dispatcher._id) },
      "Recovered a missing responsible dispatcher from Dispatch Chat history",
    );
  }

  return dispatcher;
}

function assertNoPendingLoadAmendments(load: any, driverId: string) {
  const pending = Array.isArray((load as any)?.driverAmendments)
    ? (load as any).driverAmendments.find(
        (amendment: any) =>
          amendment?.status === "pending" &&
          String(amendment?.driverId ?? "") === driverId,
      )
    : null;

  if (!pending) return;

  throw new ApiError(
    409,
    `Dispatch changed the details of load ${load.loadNumber}. Open "Load Updated by Dispatch" on your Current Load card and acknowledge the changes before you continue.`,
    [
      {
        type: "load_amendment_acknowledgement_required",
        amendmentId: String(pending._id),
        loadId: String(load._id),
      },
    ],
  );
}

async function requireDispatchOwnerBeforeAcceptance(
  load: any,
  driverId: string,
) {
  const existingOwner = await findActiveDispatcherForLoad(
    load,
    String((load as any).dispatchOwnerId ?? ""),
  );
  if (existingOwner) {
    return {
      dispatcher: existingOwner,
      recoveredFromHistory: false,
    };
  }

  const recoveredId =
    await resolveExplicitDispatchOwnerFromAssignmentHistory({
      organizationId: String(load.organizationId),
      driverId,
      loadId: String(load._id),
    });

  const recoveredOwner = await findActiveDispatcherForLoad(
    load,
    String(recoveredId ?? ""),
  );
  if (recoveredOwner) {
    return {
      dispatcher: recoveredOwner,
      recoveredFromHistory: true,
    };
  }

  throw new ApiError(
    409,
    `You can't accept load ${load.loadNumber} yet because the dispatcher responsible for it is no longer available. Contact Dispatch so they can reconfirm the assignment, then try again.`,
    [
      {
        type: "dispatch_owner_required_before_acceptance",
        requiresDispatchOwnerReconfirmation: true,
        loadId: String(load._id),
      },
    ],
  );
}

function canReviewReleaseRequest(req: ExpressRequest, load: any, request: any) {
  const user = getUser(req);
  const effectiveRole = String((req as any).orgRole ?? user.role ?? "");
  if (user.role === "super_admin" || ["admin", "super_admin"].includes(effectiveRole)) {
    return true;
  }
  const ownerId = String(request?.dispatcherId ?? (load as any).dispatchOwnerId ?? "");
  return Boolean(ownerId && ownerId === user._id.toString());
}

function assertCanReviewReleaseRequest(req: ExpressRequest, load: any, request: any) {
  if (canReviewReleaseRequest(req, load, request)) return;
  throw new ApiError(
    403,
    `You can't review the release request on load ${load.loadNumber}. Only the dispatcher responsible for this load or an organization admin can approve or decline it.`,
  );
}


const DISPATCH_OWNER_PROTECTED_LOAD_STATUSES = new Set<string>([
  "Accepted",
  "Picked Up",
  "In-Transit",
]);

function isOrganizationAdminOverride(req: ExpressRequest) {
  const user = getUser(req);
  const effectiveRole = String((req as any).orgRole ?? user.role ?? "");
  return (
    user.role === "super_admin" ||
    ["admin", "super_admin"].includes(effectiveRole)
  );
}

function getActiveLoadControlContext(
  req: ExpressRequest,
  load: any,
) {
  const user = getUser(req);
  const actorId = user._id.toString();
  const originalDispatcherId = String(load?.dispatchOwnerId ?? "").trim() || null;
  const protectedActiveLoad = DISPATCH_OWNER_PROTECTED_LOAD_STATUSES.has(
    String(load?.status ?? ""),
  );

  // Remove/Reassign are organization-support actions. The controller already
  // scopes the Load lookup to req.orgId, so another organization cannot use
  // these actions. A different member of the SAME organization may step in
  // when the responsible dispatcher is unavailable; that intervention is
  // recorded durably in the original dispatcher↔driver private chat.
  return {
    protectedActiveLoad,
    adminOverride: protectedActiveLoad && isOrganizationAdminOverride(req),
    originalDispatcherId,
    supportMemberAction: Boolean(
      originalDispatcherId && originalDispatcherId !== actorId,
    ),
  };
}

async function resolveOriginalDispatcherIdForSupportAudit(
  load: any,
  driverId: string | null,
) {
  const stored = String(load?.dispatchOwnerId ?? "").trim();
  if (stored && mongoose.Types.ObjectId.isValid(stored)) return stored;
  if (!driverId) return null;

  const recovered = await resolveExplicitDispatchOwnerFromAssignmentHistory({
    organizationId: String(load.organizationId),
    driverId,
    loadId: String(load._id),
  });
  return recovered ? String(recovered) : null;
}

// ─── Location Heartbeat ───────────────────────────────────────────────────────
// POST /api/driver-tracking/heartbeat  { lat, lng, status? }

const heartbeat = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const receivedAt = new Date();
  const { lat, lng, status, manualSharingEnabled = false, locationRecordedAt, accuracy } = req.body as {
    lat?: number;
    lng?: number;
    status?: string;
    manualSharingEnabled?: boolean;
    locationRecordedAt?: string;
    accuracy?: number;
  };

  if (user.role !== "driver") {
    throw new ApiError(403, "Location sharing is only available on driver accounts. Sign in with your driver account to share your location.");
  }

  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    countBy(driverTrackerMetrics.heartbeatRejects, "unreadable_location");
    throw new ApiError(400, "Your location couldn't be read. Make sure location services are turned on for this app, then try again.");
  }

  // Every sample must say when the phone measured it; without that an older
  // reading could replace a newer one.
  const measuredAt = typeof locationRecordedAt === "string" ? new Date(locationRecordedAt) : null;
  if (!measuredAt || !Number.isFinite(measuredAt.getTime()) ||
      measuredAt.getTime() > Date.now() + 60_000 || Date.now() - measuredAt.getTime() > 120_000) {
    countBy(driverTrackerMetrics.heartbeatRejects, "missing_or_old_reading");
    throw new ApiError(400, "Your phone didn't provide a recent location reading. Check that location services are on, then try again.");
  }
  if (accuracy !== undefined && (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0)) {
    countBy(driverTrackerMetrics.heartbeatRejects, "invalid_accuracy");
    throw new ApiError(400, "Your phone sent an invalid location reading. Turn location services off and on again, then try again.");
  }

  const driverId = user._id.toString();
  const manualSharingOptIn = manualSharingEnabled === true;
  // Same pipeline as every other location source (driverLocationIngest.service).
  const result = await ingestDriverLocation({
    driverId,
    source: "browser",
    lat,
    lng,
    measuredAt,
    receivedAt,
    accuracy: accuracy ?? null,
    manualSharingOptIn,
    requestedStatus: status,
    fallbackOrganizationId: req.orgId as string | undefined,
  });

  if (!result.accepted) {
    if (result.reason === "no_tracking_relationship") {
      return res.status(200).json(
        new ApiResponse(
          200,
          {
            ok: true,
            locationAccepted: false,
            exactLocationRetained: false,
            isSharing: false,
            visibleToResponsibleDispatch: false,
          },
          "GPS is not retained because there is no active tracking relationship or Manual GPS opt-in",
        ),
      );
    }
    // A newer measurement, or a fresh one from the driver's primary GPS source
    // (Traccar), already owns the stored location.
    return res.status(200).json(new ApiResponse(200, { ok: true, locationAccepted: false }, "A newer GPS measurement is already stored"));
  }

  const { location, policy, hasTrackingRelationship } = result;

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        ok: true,
        locationAccepted: true,
        isSharing: true,
        exactLocationRetained: true,
        manualSharingOptIn,
        status: location.status,
        visibleToResponsibleDispatch: hasTrackingRelationship,
      },
      policy.operationalStatus === "maintenance"
        ? "Location shared while driver remains In Shop"
        : policy.operationalStatus === "on_leave"
          ? "Location shared while driver remains On Leave"
          : "Location updated",
    ),
  );
});

// POST /api/driver-tracking/location-offline
const markLocationOffline = asyncHandler(
  async (req: ExpressRequest, res: ExpressResponse) => {
    const user = getUser(req);

    if (user.role !== "driver") {
      throw new ApiError(
        403,
        "Online status is only available on driver accounts. Sign in with your driver account to go online.",
      );
    }

    const driverId = user._id.toString();
    const policy = await getDriverGpsPolicyAcrossOrganizations(
      driverId,
      req.orgId as string | undefined,
    );
    const forcedStatus =
      policy.operationalStatus === "maintenance" ? "waiting" : "offline";
    const locationRequired = policy.required;
    // Emergency release: the driver isn't forced to share GPS, but Dispatch
    // keeps the last known position (and silence alerts) for vehicles on board.
    const keepForVehiclesOnBoard =
      !locationRequired &&
      policy.emergencyReleaseActive &&
      policy.trackingLoads.some((load: any) => VEHICLES_ON_BOARD_STATUSES.has(String(load.status ?? "")));

    const now = new Date();
    const existing: any = await DriverLocation.findOne({ userId: user._id });
    let location: any = existing;

    if (!locationRequired && !keepForVehiclesOnBoard) {
      await DriverLocation.deleteOne({ userId: user._id });
      return res.status(200).json(
        new ApiResponse(
          200,
          {
            ok: true,
            required: false,
            requirementReason: null,
            status: forcedStatus,
            isSharing: false,
            exactLocationRetained: false,
            silenceStartedAt: null,
          },
          policy.operationalStatus === "maintenance"
            ? "GPS sharing turned off while driver remains In Shop"
            : policy.operationalStatus === "on_leave"
              ? "GPS sharing turned off while driver remains On Leave"
              : "GPS sharing turned off",
        ),
      );
    }
    let silenceStartedAt: Date | null =
      existing?.lastSeenAt ? new Date(existing.lastSeenAt) : null;

    if (existing) {
      const update: Record<string, any> = {
        status: forcedStatus,
        isSharing: false,
        manualSharingOptIn: false,
        offlineAlertSentAt: null,
        sharingStoppedAt: now,
      };
      if (locationRequired) {
        update.lastSeenAt = now;
        silenceStartedAt = now;
      }
      location = await DriverLocation.findOneAndUpdate(
        { _id: existing._id },
        { $set: update },
        { new: true },
      );
    } else if (locationRequired) {
      silenceStartedAt = now;
    }

    await emitDriverLocationToResponsibleDispatchers(driverId, {
      coords: location?.coords ?? null,
      status: forcedStatus,
      isSharing: false,
      lastSeenAt: location?.lastSeenAt ?? silenceStartedAt,
    });

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          ok: true,
          required: locationRequired,
          requirementReason: policy.reason,
          status: forcedStatus,
          isSharing: false,
          silenceStartedAt: locationRequired
            ? silenceStartedAt?.toISOString() ?? now.toISOString()
            : null,
        },
        locationRequired
          ? policy.reason === "dispatch_retained_load"
            ? "GPS is required by Dispatch while retained loads remain assigned"
            : "Driver location marked offline; required GPS silence monitoring remains active"
          : policy.operationalStatus === "maintenance"
            ? "GPS sharing turned off while driver remains In Shop"
            : policy.operationalStatus === "on_leave"
              ? "GPS sharing turned off while driver remains On Leave"
              : "GPS sharing turned off",
      ),
    );
  },
);

// ─── Active Drivers (map view) ────────────────────────────────────────────────
// GET /api/driver-tracking/active-drivers
// Identity always comes from the User record (Driver's Account is the
// source of truth); equipment from DriverProfile; presence from tracker.

const getActiveDrivers = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const dispatcherId = user._id.toString();

  // Exact GPS: the dispatcher responsible for the load, and the load
  // organization's admins (business rule, 2026-09-30). Assigned-only loads do
  // not qualify because tracking begins only after the driver accepts.
  const viewerIsOrgAdmin = isOrganizationAdminFor(user, organizationId);
  const loads: any[] = await Load.find({
    organizationId,
    ...(viewerIsOrgAdmin ? {} : { dispatchOwnerId: user._id }),
    assignedDriverId: { $ne: null },
    status: { $in: GPS_TRACKING_LOAD_STATUSES },
  })
    .select(
      "loadNumber status pickupLocation deliveryLocation assignedDriverId dispatchOwnerId vehicles trailerType dates",
    )
    .lean();

  const activeDriverIds = [
    ...new Set(loads.map((load: any) => String(load.assignedDriverId ?? "")).filter(Boolean)),
  ];
  if (!activeDriverIds.length) {
    return res.status(200).json(new ApiResponse(200, [], "Active drivers fetched"));
  }

  const [locations, users, profiles] = await Promise.all([
    DriverLocation.find({ userId: { $in: activeDriverIds } }).lean(),
    User.find({ _id: { $in: activeDriverIds }, role: "driver", isActive: true })
      .select("name email avatar phone")
      .lean(),
    DriverProfile.find({ userId: { $in: activeDriverIds } }).lean(),
  ]);

  const userById = new Map(users.map((u: any) => [String(u._id), u]));
  const profileByUser = new Map(profiles.map((p: any) => [String(p.userId), p]));
  const loadsByDriver = new Map<string, any[]>();
  for (const load of loads) {
    const key = String(load.assignedDriverId);
    const current = loadsByDriver.get(key) ?? [];
    current.push(load);
    loadsByDriver.set(key, current);
  }

  const data = locations
    .filter((loc: any) => userById.has(String(loc.userId)))
    .map((loc: any) => {
      const key = String(loc.userId);
      const u: any = userById.get(key);
      const p: any = profileByUser.get(key) ?? null;
      const driverLoads = loadsByDriver.get(key) ?? [];
      const operationalStatus = p?.operationalStatus ?? "active";
      const persistedSharing =
        typeof loc.isSharing === "boolean" ? loc.isSharing : loc.status !== "offline";
      // Fresh means the phone measured this position recently, not merely
      // that the server heard from the driver.
      const locationIsFresh =
        Boolean(loc.locationRecordedAt) &&
        Date.now() - new Date(loc.locationRecordedAt).getTime() <= GPS_LIVE_MS;
      const effectiveSharing =
        Boolean(loc.coords) && locationIsFresh && Boolean(persistedSharing);
      const effectiveStatus =
        operationalStatus === "on_leave"
          ? "offline"
          : operationalStatus === "maintenance"
            ? "waiting"
            : effectiveSharing
              ? (loc.status ?? "idle")
              : "offline";

      return {
        id: key,
        status: effectiveStatus,
        coords: effectiveSharing ? (loc.coords ?? null) : null,
        lastSeenAt: loc.lastSeenAt ?? null,
        locationRecordedAt: loc.locationRecordedAt ?? null,
        accuracy: effectiveSharing ? (loc.accuracy ?? null) : null,
        isSharing: effectiveSharing,
        dispatcherId,
        driver: {
          id: key,
          name: u.name ?? "",
          email: u.email ?? "",
          avatar: u.avatar ?? undefined,
        },
        equipment: p
          ? {
              trailerType: p.trailerType ?? null,
              maxVehicleCapacity:
                typeof p.maxVehicleCapacity === "number" ? p.maxVehicleCapacity : null,
              operationalStatus: p.operationalStatus ?? "active",
              truckMake: p.truckMake ?? undefined,
              truckModel: p.truckModel ?? undefined,
              isComplianceExpired: isComplianceExpiredAt(p),
            }
          : null,
        availability: {
          availableDays: Array.isArray(p?.availableDays) ? p.availableDays : [],
        },
        shipments: driverLoads.map((load: any) => ({
          id: String(load._id),
          trackingNumber: load.loadNumber,
          status: load.status,
          origin: `${load.pickupLocation?.city ?? ""}, ${load.pickupLocation?.state ?? ""}`,
          destination: `${load.deliveryLocation?.city ?? ""}, ${load.deliveryLocation?.state ?? ""}`,
          vehicleCount: Array.isArray(load.vehicles) ? load.vehicles.length : 0,
          trailerType: load.trailerType ?? null,
          pickupDate: load.dates?.firstAvailable ?? load.dates?.pickupDeadline ?? null,
        })),
      };
    });

  return res.status(200).json(new ApiResponse(200, data, "Active drivers fetched"));
});


// Stock vehicles on this load follow it in Inventory (see
// deliverInventoryStatus): In Transit from pickup, then at delivery Ready for
// Sale, or Sold when the load took the car to its buyer (load from a quote).
function lifecycleInventoryStatusEvents(
  organizationId: string,
  load: any,
  toStatus: LoadInventoryStatus,
) {
  const vehicleIds = inventoryVehicleIdsFollowingLoad(load, toStatus);
  if (!vehicleIds.length) return [];
  return [
    createLoadLifecycleOutboxEvent("inventory_status", {
      organizationId: String(organizationId),
      loadId: String(load?._id ?? ""),
      vehicleIds,
      toStatus,
    }),
  ];
}

function lifecycleSyncEvent(
  organizationId: string,
  driverIds: Array<string | null | undefined>,
  loadId: string,
) {
  return createLoadLifecycleOutboxEvent("load_sync", {
    organizationId,
    driverIds: driverIds.filter(Boolean),
    loadId,
  });
}

function lifecycleUserNotificationEvent(params: {
  userId: string;
  organizationId: string;
  type: string;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
}) {
  return createLoadLifecycleOutboxEvent("user_notification", params);
}

function lifecycleAdminNotificationEvent(params: {
  organizationId: string;
  type: string;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
  excludeUserId?: string;
}) {
  return createLoadLifecycleOutboxEvent("org_admin_notification", params);
}

/**
 * Snapshot of the outgoing driver's evidence and lifecycle times, kept in
 * Load.assignmentHistory when a driver leaves through Reassign, Remove or
 * Cancel, instead of deleting the pickup photo, delivery photo and signature.
 */
function buildAssignmentHistoryEntry(
  load: any,
  params: {
    endedBy: unknown;
    endReason: "reassigned" | "removed" | "cancelled";
    replacementDriverId?: unknown;
  },
) {
  const pickup = load?.proofOfPickup?.imageUrl ? load.proofOfPickup : null;
  const delivery = load?.proofOfDelivery?.imageUrl ? load.proofOfDelivery : null;
  const contract = load?.driverContract?.agreedToTerms ? load.driverContract : null;
  return {
    _id: new mongoose.Types.ObjectId(),
    driverId: load.assignedDriverId,
    ...(load.dispatchOwnerId ? { dispatchOwnerId: load.dispatchOwnerId } : {}),
    statusAtEnd: String(load.status ?? ""),
    endReason: params.endReason,
    endedAt: new Date(),
    endedBy: params.endedBy,
    ...(params.replacementDriverId ? { replacementDriverId: params.replacementDriverId } : {}),
    ...(load.assignedAt ? { assignedAt: load.assignedAt } : {}),
    ...(load.acceptedAt ? { acceptedAt: load.acceptedAt } : {}),
    ...(load.pickedUpAt ? { pickedUpAt: load.pickedUpAt } : {}),
    ...(load.inTransitAt ? { inTransitAt: load.inTransitAt } : {}),
    ...(pickup
      ? { proofOfPickup: { imageUrl: pickup.imageUrl, submittedAt: pickup.submittedAt, note: pickup.note } }
      : {}),
    ...(delivery
      ? { proofOfDelivery: { imageUrl: delivery.imageUrl, submittedAt: delivery.submittedAt, note: delivery.note } }
      : {}),
    ...(contract
      ? {
          driverContract: {
            signedAt: contract.signedAt,
            signerName: contract.signerName,
            signatureDataUrl: contract.signatureDataUrl,
          },
        }
      : {}),
  };
}

const MID_TRIP_STATUSES = new Set<string>(SHARED_VEHICLES_ON_BOARD_STATUSES);
// Loads with vehicles on the trailer.
const VEHICLES_ON_BOARD_STATUSES = MID_TRIP_STATUSES;
const RECENT_GPS_MS = GPS_SILENCE_ALERT_MS;

const GPS_GAP_STEPS = {
  picked_up: { label: "Picked Up", type: "load_picked_up" },
  in_transit: { label: "In Transit", type: "load_in_transit" },
  delivered: { label: "Delivered", type: "load_delivered" },
} as const;

/**
 * Pickup, start route and delivery always go through. When GPS is required for
 * this load but the driver hasn't shared a location in the last 10 minutes,
 * the step is recorded on the load and the responsible dispatcher is told.
 */
async function buildMissingGpsFlag(
  load: any,
  driver: any,
  step: keyof typeof GPS_GAP_STEPS,
) {
  const organizationId = String(load.organizationId);
  const driverId = String(driver._id);
  const loadId = String(load._id);
  const requirement = await getDriverLocationRequirement(driverId, organizationId);
  const requiredForLoad =
    requirement.required &&
    (requirement.reason === "dispatch_retained_load"
      ? requirement.retainedLoadIds.includes(loadId)
      : requirement.activeLoadIds.includes(loadId));
  if (!requiredForLoad) return null;

  const location: any = await DriverLocation.findOne({ userId: driver._id })
    .select("locationRecordedAt")
    .lean();
  const lastGpsAt = location?.locationRecordedAt ? new Date(location.locationRecordedAt) : null;
  const now = new Date();
  if (lastGpsAt && now.getTime() - lastGpsAt.getTime() <= RECENT_GPS_MS) return null;

  const { label, type } = GPS_GAP_STEPS[step];
  const minutes = lastGpsAt ? Math.round((now.getTime() - lastGpsAt.getTime()) / 60_000) : null;
  const title = `${label} without recent GPS`;
  const message =
    `${driver.name || "The driver"} marked load ${load.loadNumber} as ${label} without a recent GPS location. ` +
    (minutes != null
      ? `Their last GPS location was ${minutes} minutes earlier.`
      : "They haven't shared a GPS location for this load.");
  const metadata = {
    loadId,
    loadNumber: load.loadNumber,
    driverId,
    gpsMissing: true,
    route: `/transportation/load/${encodeURIComponent(loadId)}`,
  };
  const ownerId = String(load.dispatchOwnerId ?? "").trim();
  const event = ownerId
    ? lifecycleUserNotificationEvent({ userId: ownerId, organizationId, type, title, message, metadata })
    : lifecycleAdminNotificationEvent({ organizationId, type, title, message, metadata, excludeUserId: driverId });

  return { entry: { step, recordedAt: now, lastGpsAt }, event };
}

function withGpsGap(update: Record<string, any>, flag: Awaited<ReturnType<typeof buildMissingGpsFlag>>) {
  return flag ? { ...update, $push: { ...(update.$push ?? {}), gpsGapEvents: flag.entry } } : update;
}

function lifecycleActivityEvent(params: {
  userId: string;
  organizationId: string;
  type: string;
  title: string;
  description: string;
  loadId: string;
  metadata?: Record<string, unknown>;
}) {
  return createLoadLifecycleOutboxEvent("activity", params);
}

function lifecycleDispatchChatEvent(params: {
  organizationId: string;
  dispatcherId: string;
  driverId: string;
  eventType: string;
  title: string;
  message: string;
  metadata: Record<string, unknown>;
  // Optional actor lets a same-org support member write an auditable system
  // event into the ORIGINAL dispatcher's private thread without pretending
  // that the original dispatcher performed the action.
  performedByUserId?: string;
  performedByName?: string;
  performedByRole?: "driver" | "dispatcher";
  notifyThreadOwner?: boolean;
}) {
  return createLoadLifecycleOutboxEvent("dispatch_chat_system", params);
}

function releaseRequestSnapshot(request: any) {
  return {
    dispatcherId: request?.dispatcherId
      ? String(request.dispatcherId)
      : null,
    priority: request?.priority ?? "standard",
    reason: request?.reason ?? "other",
    message: request?.message ?? "",
    loadStatusAtRequest:
      request?.loadStatusAtRequest ?? "Assigned",
    requestedAt: request?.requestedAt ?? null,
  };
}

function lifecycleReleaseResolutionEvent(params: {
  request: any;
  organizationId: string;
  loadId: string;
  driverId: string;
  status: "approved" | "cancelled";
  decision:
    | "reassign"
    | "return_available"
    | "delivery_completed"
    | "load_cancelled";
  reviewedBy?: string;
  replacementDriverId?: string;
}) {
  return createLoadLifecycleOutboxEvent(
    "release_request_resolution",
    {
      requestId: String(params.request._id),
      organizationId: params.organizationId,
      loadId: params.loadId,
      driverId: params.driverId,
      status: params.status,
      decision: params.decision,
      reviewedAt: new Date(),
      reviewedBy: params.reviewedBy,
      replacementDriverId: params.replacementDriverId,
      requestSnapshot: releaseRequestSnapshot(params.request),
    },
  );
}

/**
 * The notice for the customer who follows this shipment in their portal
 * (they asked for it, or it's a staff quote with their verified email; see
 * shipmentFollower), queued with the load's own change so it's sent exactly
 * once. Loads made without a quote have no customer. Never blocks the
 * driver's or Dispatch's step.
 */
async function customerShipmentEvents(
  organizationId: string,
  load: any,
  event: CustomerShipmentEvent,
  extra: { reasonLabel?: string; driverName?: string } = {},
) {
  if (!load?.quoteId) return [];
  try {
    const customer = await findQuoteCustomer(organizationId, load.quoteId);
    return customer && customerHearsEvent(customer, event)
      ? [
          lifecycleUserNotificationEvent(
            customerShipmentNotification(customer, organizationId, event, {
              loadNumber: String(load.loadNumber ?? ""),
              ...extra,
            }),
          ),
        ]
      : [];
  } catch (err) {
    logger.error({ err, loadId: String(load?._id ?? ""), event }, "Non-fatal: failed to prepare the customer's shipment notice");
    return [];
  }
}

/**
 * The quote's customer hears about this step by email when it's one of the
 * steps they get by email (see staffQuoteCustomerEmail), after the step is
 * saved. Never blocks the step.
 */
function emailQuoteCustomerStep(organizationId: string, load: any, event: StaffQuoteEmailEvent, driverName?: string) {
  if (!load?.quoteId) return;
  void emailStaffQuoteCustomer(organizationId, load.quoteId, event, { loadNumber: load.loadNumber, driverName });
}

/**
 * When a driver who had accepted the load hands it back (dropped, removed,
 * released or reassigned), the customer hears that a new driver is being
 * found. Nothing is sent when the driver never accepted: the customer was
 * never told about them.
 */
async function customerHandBackEvents(organizationId: string, load: any) {
  if (!load?.acceptedAt) return [];
  return customerShipmentEvents(organizationId, load, "finding_driver");
}

/**
 * The notice for the salesperson on the CRM lead linked to this load's quote
 * (see leadSalesperson.service), queued with the load's own change like the
 * customer's. Never blocks the driver's or Dispatch's step.
 */
async function salespersonEvents(
  organizationId: string,
  load: any,
  event: "delivered" | "cancelled",
  options: SalespersonOptions & { reason?: string } = {},
) {
  if (!load?.quoteId) return [];
  try {
    const salesperson = await findQuoteSalesperson(organizationId, load.quoteId, options);
    return salesperson
      ? [
          lifecycleUserNotificationEvent(
            salespersonNotification(salesperson, organizationId, event, {
              loadId: String(load._id),
              loadNumber: String(load.loadNumber ?? ""),
              ...(options.reason ? { reason: options.reason } : {}),
            }),
          ),
        ]
      : [];
  } catch (err) {
    logger.error({ err, loadId: String(load?._id ?? ""), event }, "Non-fatal: failed to prepare the salesperson's shipment notice");
    return [];
  }
}

async function flushLifecycleOutbox(loadId: string) {
  // Delivered right after the response (see flushLoadLifecycleOutboxAfterRequest).
  // Any failed effect remains durably queued and the worker retries it later;
  // lifecycle requests never become 500s because a notification/socket/audit
  // service is temporarily unavailable.
  await flushLoadLifecycleOutboxAfterRequest(loadId);
}

// ─── Atomic Load transition helpers ──────────────────────────────────────────
//
// Driver Tracker actions frequently need to perform compatibility/permission
// checks before changing a Load. Those checks operate on a snapshot. The final
// write must therefore prove that the same Load state is still current; without
// this guard, two concurrent actions can both validate an old snapshot and the
// later save can overwrite the earlier winner.
function expectedLoadRevisionFilter(
  load: any,
  expected: Record<string, unknown> = {},
) {
  const filter: Record<string, any> = {
    _id: load._id,
    ...expected,
  };

  const rawUpdatedAt = load?.updatedAt;
  if (rawUpdatedAt) {
    const updatedAt =
      rawUpdatedAt instanceof Date ? rawUpdatedAt : new Date(rawUpdatedAt);
    if (!Number.isNaN(updatedAt.getTime())) {
      filter.updatedAt = updatedAt;
    }
  }

  return filter;
}

function lifecycleOutboxEventIds(update: Record<string, any>): string[] {
  const events = update?.$push?.lifecycleOutbox?.$each;
  return Array.isArray(events)
    ? events.map((event: any) => String(event?.eventId ?? "")).filter(Boolean)
    : [];
}

/**
 * One structured log line per load status change, so a load's history can be
 * traced across requests and the outbox. Ids and statuses only: never
 * coordinates, signatures or chat text.
 */
function logLoadTransition(details: {
  load: any;
  from: string;
  to: string;
  actorId?: string;
  action: string;
  outboxEventIds: string[];
}) {
  driverTrackerMetrics.loadTransitions += 1;
  logger.info(
    {
      event: "load_status_transition",
      loadId: String(details.load?._id ?? ""),
      loadNumber: details.load?.loadNumber,
      organizationId: String(details.load?.organizationId ?? ""),
      from: details.from,
      to: details.to,
      actorId: details.actorId ?? null,
      action: details.action,
      outboxEventIds: details.outboxEventIds,
    },
    "Load status changed",
  );
}

async function updateLoadIfCurrent(params: {
  load: any;
  expected: Record<string, unknown>;
  update: Record<string, unknown>;
  action: string;
  actorId?: string;
}) {
  const update = params.update as Record<string, any>;
  const nextStatus =
    typeof update?.$set?.status === "string" ? String(update.$set.status) : null;
  const fromStatus = String(
    typeof params.expected.status === "string"
      ? params.expected.status
      : params.load?.status ?? "",
  );

  // Every status change must follow the lifecycle table in
  // constants/loadStatus.ts. Reaching this means a code path is wrong.
  if (nextStatus && !isAllowedLoadTransition(fromStatus, nextStatus)) {
    driverTrackerMetrics.loadTransitionsRefused += 1;
    logger.error(
      {
        event: "load_status_transition_refused",
        loadId: String(params.load?._id ?? ""),
        from: fromStatus,
        to: nextStatus,
        actorId: params.actorId ?? null,
        action: params.action,
      },
      "Refused a load status change the lifecycle doesn't allow",
    );
    throw new ApiError(
      409,
      `Load ${params.load?.loadNumber ?? ""} can't move from ${fromStatus || "its current status"} to ${nextStatus}. Refresh to see the latest version and try again.`,
    );
  }

  const updated = await Load.findOneAndUpdate(
    expectedLoadRevisionFilter(params.load, params.expected),
    params.update as any,
    { new: true, runValidators: true },
  );

  if (!updated) {
    driverTrackerMetrics.staleLoadWrites += 1;
    throw new ApiError(
      409,
      `Load ${params.load?.loadNumber ?? ""} changed while you were ${params.action}, so nothing was saved. Refresh to see the latest version and try again.`,
    );
  }

  if (nextStatus) {
    logLoadTransition({
      load: updated,
      from: fromStatus,
      to: nextStatus,
      actorId: params.actorId,
      action: params.action,
      outboxEventIds: lifecycleOutboxEventIds(update),
    });
  }

  return updated;
}


type PendingLoadRequestAssignmentRequester = {
  driverId: string;
  driverName: string;
  requestedAt: string | null;
  selected: boolean;
};

type PendingLoadRequestAssignmentConflict = {
  type: "pending_load_request_assignment_confirmation";
  loadId: string;
  loadNumber: string;
  fingerprint: string;
  selectedDriverId: string;
  selectedDriverName: string;
  selectedDriverRequested: boolean;
  creatorDispatcherId: string | null;
  creatorDispatcherName: string | null;
  pendingRequesters: PendingLoadRequestAssignmentRequester[];
};

function pendingLoadRequestSnapshot(load: any) {
  const requests = Array.isArray(load?.driverRequests)
    ? load.driverRequests
    : [];

  return requests
    .map((request: any) => {
      const driverId = String(request?.driverId ?? "").trim();
      if (!driverId) return null;

      const rawRequestedAt = request?.requestedAt;
      const date = rawRequestedAt ? new Date(rawRequestedAt) : null;
      const requestedAt =
        date && !Number.isNaN(date.getTime())
          ? date.toISOString()
          : rawRequestedAt
            ? String(rawRequestedAt)
            : "";

      return {
        requestId: String(request?._id ?? ""),
        driverId,
        requestedAt,
      };
    })
    .filter(Boolean)
    .sort((a: any, b: any) =>
      `${a.driverId}:${a.requestedAt}:${a.requestId}`.localeCompare(
        `${b.driverId}:${b.requestedAt}:${b.requestId}`,
      ),
    );
}

function pendingLoadRequestFingerprint(load: any) {
  return createHash("sha256")
    .update(JSON.stringify(pendingLoadRequestSnapshot(load)))
    .digest("hex");
}

async function buildPendingLoadRequestAssignmentConflict(params: {
  load: any;
  selectedDriverId: string;
  selectedDriverName: string;
}): Promise<PendingLoadRequestAssignmentConflict> {
  const { load, selectedDriverId, selectedDriverName } = params;
  const pendingRequests = Array.isArray(load?.driverRequests)
    ? load.driverRequests
    : [];
  const requesterIds = [
    ...new Set(
      pendingRequests
        .map((request: any) => String(request?.driverId ?? "").trim())
        .filter(Boolean),
    ),
  ];

  const creatorDispatcherId = String(load?.createdBy ?? "").trim();
  const [requesters, creatorDispatcher] = await Promise.all([
    requesterIds.length > 0
      ? User.find({
          _id: { $in: requesterIds },
          role: "driver",
        })
          .select("_id name")
          .lean()
      : Promise.resolve([]),
    creatorDispatcherId
      ? findActiveDispatcherForLoad(load, creatorDispatcherId)
      : Promise.resolve(null),
  ]);

  const nameByDriverId = new Map(
    (requesters as any[]).map((requester: any) => [
      String(requester._id),
      String(requester.name || "Driver").trim() || "Driver",
    ]),
  );

  const pendingRequesters: PendingLoadRequestAssignmentRequester[] =
    pendingRequests
      .map((request: any) => {
        const requestDriverId = String(request?.driverId ?? "").trim();
        if (!requestDriverId) return null;
        const rawRequestedAt = request?.requestedAt;
        const date = rawRequestedAt ? new Date(rawRequestedAt) : null;
        return {
          driverId: requestDriverId,
          driverName:
            nameByDriverId.get(requestDriverId) ||
            (requestDriverId === selectedDriverId
              ? selectedDriverName
              : "Driver"),
          requestedAt:
            date && !Number.isNaN(date.getTime())
              ? date.toISOString()
              : null,
          selected: requestDriverId === selectedDriverId,
        };
      })
      .filter(Boolean) as PendingLoadRequestAssignmentRequester[];

  return {
    type: "pending_load_request_assignment_confirmation",
    loadId: String(load._id),
    loadNumber: String(load.loadNumber || load._id),
    fingerprint: pendingLoadRequestFingerprint(load),
    selectedDriverId,
    selectedDriverName,
    selectedDriverRequested: pendingRequesters.some(
      (requester) => requester.driverId === selectedDriverId,
    ),
    creatorDispatcherId: creatorDispatcher
      ? String((creatorDispatcher as any)._id)
      : null,
    creatorDispatcherName: creatorDispatcher
      ? String((creatorDispatcher as any).name || "Dispatch").trim() ||
        "Dispatch"
      : null,
    pendingRequesters,
  };
}

function pendingLoadRequestAssignmentMessage(
  conflict: PendingLoadRequestAssignmentConflict,
) {
  const requestCount = conflict.pendingRequesters.length;
  const requestLabel = requestCount === 1 ? "request" : "requests";

  return conflict.selectedDriverRequested
    ? `Load ${conflict.loadNumber} has ${requestCount} pending driver ${requestLabel}. Confirm the assignment to fulfill ${conflict.selectedDriverName}'s request and resolve the remaining requests.`
    : `Load ${conflict.loadNumber} has ${requestCount} pending driver ${requestLabel}. Confirm the assignment to ${conflict.selectedDriverName}; the pending requests will be marked not selected.`;
}

/**
 * Outbox events that resolve every pending requester other than the selected
 * driver with an explicit Not Selected outcome (notification + Dispatch Chat),
 * rather than letting their request silently disappear from driverRequests.
 * Shared by direct assignment and request approval.
 */
function buildRequestNotSelectedOutboxEvents(params: {
  organizationId: string;
  load: any;
  dispatcherId: string;
  dispatcherName: string;
  selectedDriverId: string;
  selectedDriverName: string;
  pendingRequesters: PendingLoadRequestAssignmentRequester[];
  creatorDispatcherId: string | null;
  creatorDispatcherName: string;
}) {
  const {
    organizationId,
    load,
    dispatcherId,
    dispatcherName,
    pendingRequesters,
    creatorDispatcherId,
    creatorDispatcherName,
  } = params;
  const driverId = params.selectedDriverId;
  const assignedDriverName = params.selectedDriverName;
  const requestDispatcherId = String(load.createdBy ?? "").trim();
  const actorIsLoadRequestDispatcher = Boolean(
    requestDispatcherId && requestDispatcherId === dispatcherId,
  );
  const events: any[] = [];

  for (const requester of pendingRequesters) {
    if (requester.driverId === driverId) continue;

    events.push(
      lifecycleUserNotificationEvent({
        userId: requester.driverId,
        organizationId,
        type: "driver_request_rejected",
        title: "Load Request Not Selected",
        message: `Your request for load ${load.loadNumber} was not selected because the load was assigned to another driver.`,
        metadata: {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          driverId: requester.driverId,
          assignmentResolution: "not_selected",
          route: "/driver/available-loads",
        },
      }),
    );

    if (actorIsLoadRequestDispatcher) {
      events.push(
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId,
          driverId: requester.driverId,
          eventType: "driver_load_request_not_selected",
          title: "Load Request Not Selected",
          message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName}; ${requester.driverName}'s pending request was not selected.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_not_selected_by_load_dispatcher",
            actorId: dispatcherId,
            actorName: dispatcherName,
            actorRole: "dispatcher",
            dispatcherId,
            dispatcherName,
            driverId: requester.driverId,
            driverName: requester.driverName,
            selectedDriverId: driverId,
            selectedDriverName: assignedDriverName,
            hideSelectedDriverIdentityFromDriver: true,
            originalDispatcherId: requestDispatcherId || dispatcherId,
            unreadForParticipantIds: [dispatcherId, requester.driverId],
            audienceMessages: {
              actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}. ${requester.driverName}'s pending request was not selected.`,
              dispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}. ${requester.driverName}'s pending request was not selected.`,
              driver: `${dispatcherName} assigned load ${load.loadNumber} to another driver. Your request was not selected.`,
            },
          },
        }),
      );
    } else {
      events.push(
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId,
          driverId: requester.driverId,
          eventType: "driver_load_request_not_selected",
          title: "Load Request Not Selected",
          message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName}; ${requester.driverName}'s pending request was not selected.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_not_selected_by_support_dispatcher",
            actorId: dispatcherId,
            actorName: dispatcherName,
            actorRole: "dispatcher",
            dispatcherId,
            dispatcherName,
            driverId: requester.driverId,
            driverName: requester.driverName,
            selectedDriverId: driverId,
            selectedDriverName: assignedDriverName,
            hideSelectedDriverIdentityFromDriver: true,
            originalDispatcherId: requestDispatcherId || null,
            performedByUserId: dispatcherId,
            performedByName: dispatcherName,
            hidePerformerIdentityFromDriver: true,
            unreadForParticipantIds: [dispatcherId, requester.driverId],
            audienceMessages: {
              actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}. ${requester.driverName}'s pending request was not selected.`,
              dispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}. ${requester.driverName}'s pending request was not selected.`,
              driver: `Your request for load ${load.loadNumber} was not selected because another dispatcher assigned the load to another driver.`,
            },
          },
          performedByUserId: dispatcherId,
          performedByName: dispatcherName,
        }),
      );

      if (creatorDispatcherId && creatorDispatcherId !== dispatcherId) {
        events.push(
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: creatorDispatcherId,
            driverId: requester.driverId,
            eventType: "driver_load_request_not_selected_by_org_member",
            title: "Load Request Not Selected",
            message: `${requester.driverName}'s request for load ${load.loadNumber} was closed because ${dispatcherName} assigned the load to ${assignedDriverName}.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "request_not_selected_by_org_member",
              actorId: dispatcherId,
              actorName: dispatcherName,
              actorRole: "dispatcher",
              dispatcherId: creatorDispatcherId,
              dispatcherName: creatorDispatcherName,
              driverId: requester.driverId,
              driverName: requester.driverName,
              selectedDriverId: driverId,
              selectedDriverName: assignedDriverName,
              hideSelectedDriverIdentityFromDriver: true,
              originalDispatcherId: creatorDispatcherId,
              performedByUserId: dispatcherId,
              performedByName: dispatcherName,
              hidePerformerIdentityFromDriver: true,
              unreadForParticipantIds: [creatorDispatcherId],
              audienceMessages: {
                actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}. ${requester.driverName}'s pending request was not selected.`,
                threadDispatcher: `${requester.driverName}'s request for load ${load.loadNumber} was closed because ${dispatcherName} assigned the load to ${assignedDriverName}.`,
                dispatcher: `${requester.driverName}'s request for load ${load.loadNumber} was closed because ${dispatcherName} assigned the load to ${assignedDriverName}.`,
                driver: `Your request for load ${load.loadNumber} was not selected because another dispatcher assigned the load to another driver.`,
              },
            },
            performedByUserId: dispatcherId,
            performedByName: dispatcherName,
            notifyThreadOwner: true,
          }),
        );
      }
    }
  }

  return events;
}

// ─── Assign / Reassign / Remove (dispatcher actions) ─────────────────────────

// POST /api/driver-tracking/assign-load  { loadId, driverId }
const assignLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const {
    loadId,
    driverId,
    overrideAvailability = false,
    overrideCapacity = false,
    pendingRequestFingerprint,
  } = req.body as {
    loadId?: string;
    driverId?: string;
    overrideAvailability?: boolean;
    overrideCapacity?: boolean;
    pendingRequestFingerprint?: string;
  };

  if (!loadId || !driverId) {
    throw new ApiError(400, "Choose both a load and a driver, then try again.");
  }

  let [load, driver] = await Promise.all([
    Load.findOne({ _id: loadId, organizationId }),
    // Drivers are a shared platform-wide pool — assignable regardless of org.
    User.findOne({ _id: driverId, role: "driver", isActive: true }).lean(),
  ]);

  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (!driver) throw new ApiError(404, DRIVER_NOT_FOUND);
  await assertDriverCanTakeNewWork(driverId, organizationId, "assign");

  // Normal assignment owns only Posted + unassigned loads. Already-assigned
  // records must go through the dedicated reassign path so one action cannot
  // silently replace another driver's assignment.
  if (load.status !== "Posted" || load.assignedDriverId) {
    throw new ApiError(
      409,
      load.assignedDriverId
        ? `Load ${load.loadNumber} already has a driver. Use Reassign to give it to a different driver.`
        : `Load ${load.loadNumber} can't be assigned because it is ${load.status}. Only Posted loads without a driver can be assigned.`,
    );
  }

  const dispatcherId = user._id.toString();
  const dispatcherName =
    String(user.name || "Dispatch").trim() || "Dispatch";
  const assignedDriverName =
    String((driver as any).name || "Driver").trim() || "Driver";
  const pendingRequests = Array.isArray((load as any).driverRequests)
    ? ((load as any).driverRequests as any[])
    : [];

  // A pending driver request is a real workflow state. Direct assignment is
  // still allowed, but it can no longer erase that state silently. Dispatch
  // must confirm the exact request snapshot it reviewed before assignment.
  let pendingRequestConflict: PendingLoadRequestAssignmentConflict | null = null;
  if (pendingRequests.length > 0) {
    pendingRequestConflict =
      await buildPendingLoadRequestAssignmentConflict({
        load,
        selectedDriverId: driverId,
        selectedDriverName: assignedDriverName,
      });

    if (
      !pendingRequestFingerprint ||
      pendingRequestFingerprint !== pendingRequestConflict.fingerprint
    ) {
      throw new ApiError(
        409,
        pendingLoadRequestAssignmentMessage(pendingRequestConflict),
        [pendingRequestConflict],
      );
    }
  }

  // Preserve the existing compatibility gate after Dispatch has acknowledged
  // the pending-request consequences. The confirmation fingerprint travels
  // through the compatibility review so both protections remain active.
  await assertDriverLoadCompatibility({
    driverId,
    organizationId,
    load,
    actor: "dispatcher",
    overrides: { overrideAvailability, overrideCapacity },
  });

  const validatedLoad = load;
  const requestDispatcherId = String((load as any).createdBy ?? "").trim();
  const actorIsLoadRequestDispatcher = Boolean(
    requestDispatcherId && requestDispatcherId === dispatcherId,
  );
  const creatorDispatcherId =
    pendingRequestConflict?.creatorDispatcherId ?? null;
  const creatorDispatcherName =
    pendingRequestConflict?.creatorDispatcherName ?? "Dispatch";
  const selectedDriverRequested = Boolean(
    pendingRequestConflict?.selectedDriverRequested,
  );
  const pendingRequesters =
    pendingRequestConflict?.pendingRequesters ?? [];
  const affectedDriverIds = [
    ...new Set([
      driverId,
      ...pendingRequesters.map((requester) => requester.driverId),
    ]),
  ];

  const assignmentOutbox: any[] = [
    lifecycleSyncEvent(
      organizationId,
      affectedDriverIds,
      load._id.toString(),
    ),
  ];

  if (selectedDriverRequested) {
    assignmentOutbox.push(
      lifecycleUserNotificationEvent({
        userId: driverId,
        organizationId,
        type: "driver_request_approved",
        title: "Load Request Fulfilled",
        message: `Your request for load ${load.loadNumber} was fulfilled and the load was assigned to you.`,
        metadata: {
          route: `/driver/loads/${encodeURIComponent(load._id.toString())}`,
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          driverId,
          assignmentResolution: "fulfilled",
        },
      }),
    );

    if (actorIsLoadRequestDispatcher) {
      assignmentOutbox.push(
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId,
          driverId,
          eventType: "driver_load_request_fulfilled",
          title: "Load Request Fulfilled",
          message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled the pending request.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_fulfilled_by_load_dispatcher",
            actorId: dispatcherId,
            actorName: dispatcherName,
            actorRole: "dispatcher",
            driverId,
            driverName: assignedDriverName,
            dispatcherId,
            dispatcherName,
            originalDispatcherId: requestDispatcherId || dispatcherId,
            unreadForParticipantIds: [dispatcherId, driverId],
            audienceMessages: {
              actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled their pending request.`,
              dispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled their pending request.`,
              driver: `${dispatcherName} assigned load ${load.loadNumber} to you and fulfilled your pending request.`,
            },
          },
        }),
      );
    } else {
      // B ↔ X is a separate private thread. B sees their own identity; X sees
      // only "another dispatcher" because B is not the dispatcher tied to
      // THIS requested load, regardless of any unrelated B ↔ X relationship.
      assignmentOutbox.push(
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId,
          driverId,
          eventType: "driver_load_request_fulfilled_by_support_dispatcher",
          title: "Load Request Fulfilled",
          message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled the pending request.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_fulfilled_by_support_dispatcher",
            actorId: dispatcherId,
            actorName: dispatcherName,
            actorRole: "dispatcher",
            dispatcherId,
            dispatcherName,
            driverId,
            driverName: assignedDriverName,
            originalDispatcherId: requestDispatcherId || null,
            performedByUserId: dispatcherId,
            performedByName: dispatcherName,
            hidePerformerIdentityFromDriver: true,
            unreadForParticipantIds: [dispatcherId, driverId],
            audienceMessages: {
              actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled their pending request.`,
              dispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled their pending request.`,
              driver: `Another dispatcher assigned load ${load.loadNumber} to you and fulfilled your pending request.`,
            },
          },
          performedByUserId: dispatcherId,
          performedByName: dispatcherName,
        }),
      );

      if (creatorDispatcherId && creatorDispatcherId !== dispatcherId) {
        assignmentOutbox.push(
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: creatorDispatcherId,
            driverId,
            eventType: "driver_load_request_fulfilled_by_org_member",
            title: "Load Request Fulfilled",
            message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName}, fulfilling ${assignedDriverName}'s pending request.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "request_fulfilled_by_org_member",
              actorId: dispatcherId,
              actorName: dispatcherName,
              actorRole: "dispatcher",
              dispatcherId: creatorDispatcherId,
              dispatcherName: creatorDispatcherName,
              driverId,
              driverName: assignedDriverName,
              originalDispatcherId: creatorDispatcherId,
              performedByUserId: dispatcherId,
              performedByName: dispatcherName,
              hidePerformerIdentityFromDriver: true,
              unreadForParticipantIds: [creatorDispatcherId],
              audienceMessages: {
                actorDispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName} and fulfilled their pending request.`,
                threadDispatcher: `${assignedDriverName}'s request for load ${load.loadNumber} was fulfilled by ${dispatcherName}, who assigned the load to ${assignedDriverName}.`,
                dispatcher: `${assignedDriverName}'s request for load ${load.loadNumber} was fulfilled by ${dispatcherName}, who assigned the load to ${assignedDriverName}.`,
                driver: `Your request for load ${load.loadNumber} was fulfilled by another dispatcher.`,
              },
            },
            performedByUserId: dispatcherId,
            performedByName: dispatcherName,
            notifyThreadOwner: true,
          }),
        );
      }
    }
  } else {
    // No request from the selected driver: preserve the normal direct
    // assignment notification. This newly assigned driver now has a direct
    // relationship to the acting dispatcher for this specific load.
    assignmentOutbox.push(
      lifecycleUserNotificationEvent({
        userId: driverId,
        organizationId,
        type: "driver_assigned",
        title: "New Load Assigned",
        message: `You've been assigned load ${load.loadNumber}`,
        metadata: {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          route: `/driver/loads/${encodeURIComponent(load._id.toString())}`,
        },
      }),
      lifecycleDispatchChatEvent({
        organizationId,
        dispatcherId,
        driverId,
        eventType: "driver_load_assigned",
        title: "New Load Assigned",
        message: `${dispatcherName} assigned load ${load.loadNumber} to ${assignedDriverName}.`,
        metadata: {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          action: "assigned",
          actorId: dispatcherId,
          actorName: dispatcherName,
          actorRole: "dispatcher",
          driverId,
          driverName: assignedDriverName,
          dispatcherId,
          dispatcherName,
          unreadForParticipantIds: [dispatcherId, driverId],
          audienceMessages: {
            dispatcher: `You assigned load ${load.loadNumber} to ${assignedDriverName}.`,
            driver: `${dispatcherName} assigned load ${load.loadNumber} to you.`,
          },
        },
      }),
    );
  }

  // Resolve every outstanding requester. The selected requester (if any) was
  // handled above as fulfilled; every other requester receives an explicit
  // Not Selected outcome rather than disappearing from driverRequests.
  assignmentOutbox.push(
    ...buildRequestNotSelectedOutboxEvents({
      organizationId,
      load,
      dispatcherId,
      dispatcherName,
      selectedDriverId: driverId,
      selectedDriverName: assignedDriverName,
      pendingRequesters,
      creatorDispatcherId,
      creatorDispatcherName,
    }),
  );

  assignmentOutbox.push(
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_assigned",
      title: "Load Assigned",
      description: pendingRequesters.length
        ? `Assigned load ${load.loadNumber} to ${assignedDriverName} and resolved ${pendingRequesters.length} pending driver request${pendingRequesters.length === 1 ? "" : "s"}`
        : `Assigned load ${load.loadNumber} to ${assignedDriverName}`,
      loadId: load._id.toString(),
      metadata: {
        driverId,
        pendingRequestCount: pendingRequesters.length,
        selectedDriverRequested,
      },
    }),
  );

  load = await withDriverCommitmentLock(driverId, async (lock) => {
    // Re-read eligibility while holding the global driver lock so a concurrent
    // cross-org Work Availability transition cannot slip between checks.
    await assertDriverCanTakeNewWork(driverId, organizationId, "assign");
    await assertNoDriverCommitmentConflict({
      driverId,
      targetLoad: validatedLoad,
      excludeLoadId: validatedLoad._id.toString(),
      actor: "dispatcher",
    });

    await lock.ensureHeld();
    const updated = await Load.findOneAndUpdate(
      expectedLoadRevisionFilter(validatedLoad, {
        organizationId,
        status: "Posted",
        assignedDriverId: null,
      }),
      appendLoadLifecycleOutbox(
        {
          $set: {
            assignedDriverId: driver._id,
            dispatchOwnerId: user._id,
            status: "Assigned",
            assignedAt: new Date(),
            // Safe only after every request in this exact confirmed snapshot
            // has received a durable fulfilled/not-selected resolution above.
            driverRequests: [],
            assignmentMaterialFingerprint:
              getLoadAcceptanceMaterialVersion(validatedLoad),
            assignmentCompatibilityOverrides: {
              overrideAvailability: Boolean(overrideAvailability),
              overrideCapacity: Boolean(overrideCapacity),
            },
          },
          $unset: {
            proofOfPickup: "",
            // Leftover proof or a requester's signature must never be
            // attributed to the newly assigned driver.
            proofOfDelivery: "",
            driverContract: "",
            assignmentReconfirmedAt: "",
            assignmentReconfirmedBy: "",
          },
        },
        assignmentOutbox,
      ) as any,
      { new: true, runValidators: true },
    );

    if (updated) {
      logLoadTransition({
        load: updated,
        from: "Posted",
        to: "Assigned",
        actorId: user._id.toString(),
        action: "assigning the load",
        outboxEventIds: assignmentOutbox.map((event) => event.eventId),
      });
      return updated;
    }

    // The revision guard protects the gap between confirmation and commit. If
    // another driver requested the load during that gap, return a NEW
    // confirmation snapshot instead of silently resolving a request Dispatch
    // never saw.
    const latest = await Load.findOne({ _id: loadId, organizationId });
    if (latest && latest.status === "Posted" && !latest.assignedDriverId) {
      const latestPendingRequests = Array.isArray(
        (latest as any).driverRequests,
      )
        ? ((latest as any).driverRequests as any[])
        : [];
      const latestFingerprint = latestPendingRequests.length
        ? pendingLoadRequestFingerprint(latest)
        : "";

      if (
        latestPendingRequests.length > 0 &&
        latestFingerprint !== String(pendingRequestFingerprint ?? "")
      ) {
        const latestConflict =
          await buildPendingLoadRequestAssignmentConflict({
            load: latest,
            selectedDriverId: driverId,
            selectedDriverName: assignedDriverName,
          });
        throw new ApiError(
          409,
          `Driver requests for load ${validatedLoad.loadNumber} changed before the assignment was saved. Review the updated requests and confirm again.`,
          [latestConflict],
        );
      }
    }

    throw new ApiError(
      409,
      `Load ${validatedLoad.loadNumber} changed while you were assigning it, so nothing was saved. Refresh and try again.`,
    );
  });

  await flushLifecycleOutbox(load._id.toString());
  // Off the board now: other drivers' new-load alerts stop offering it.
  void markNewLoadAlertsUnavailable(load._id.toString(), driverId);

  logger.info(
    {
      loadId,
      driverId,
      orgId: organizationId,
      resolvedPendingRequests: pendingRequesters.length,
      selectedDriverRequested,
    },
    "Load assigned to driver",
  );

  return res
    .status(200)
    .json(new ApiResponse(200, load, "Load assigned successfully"));
});

// POST /api/driver-tracking/reassign-load  { loadId, driverId }
const reassignLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const {
    loadId,
    driverId,
    overrideAvailability = false,
    overrideCapacity = false,
  } = req.body as {
    loadId?: string;
    driverId?: string;
    overrideAvailability?: boolean;
    overrideCapacity?: boolean;
  };

  if (!loadId || !driverId) throw new ApiError(400, "Choose both a load and a driver, then try again.");

  let load = await Load.findOne({ _id: loadId, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (["Delivered", "Cancelled"].includes(load.status)) {
    throw new ApiError(400, `Load ${load.loadNumber} can't be reassigned because it is already ${load.status}.`);
  }
  // Reassign replaces an existing driver. Unassigned loads must go through
  // Assign, which enforces the pending-request confirmation and resolves
  // every requester.
  if (!isReassignableLoad(load as any)) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} has no driver to replace. Use Assign instead to give it a driver.`,
    );
  }

  const previousDriverId = load.assignedDriverId
    ? load.assignedDriverId.toString()
    : null;
  let pendingReleaseRequest = previousDriverId
    ? await LoadReleaseRequest.findOne({
        loadId: load._id,
        driverId: previousDriverId,
        status: "pending",
      })
    : null;
  const originalDispatcherId =
    await resolveOriginalDispatcherIdForSupportAudit(load, previousDriverId);
  const activeAuthority = {
    ...getActiveLoadControlContext(req, load),
    originalDispatcherId,
    supportMemberAction: Boolean(
      originalDispatcherId && originalDispatcherId !== user._id.toString(),
    ),
  };

  // Reassign/Remove are intentionally available to any authenticated member
  // of the same organization so another dispatcher can support the trip when
  // the original dispatcher is unavailable. If a release request is pending,
  // the actual reassignment resolves it and records reviewedBy = this actor;
  // the dedicated approve/reject review endpoints retain their stricter rules.

  const [driver, previousDriver] = await Promise.all([
    User.findOne({
      _id: driverId,
      role: "driver",
      isActive: true,
    }).lean(),
    previousDriverId
      ? User.findOne({ _id: previousDriverId, role: "driver" })
          .select("_id name")
          .lean()
      : Promise.resolve(null),
  ]);
  if (!driver) throw new ApiError(404, DRIVER_NOT_FOUND);
  await assertDriverCanTakeNewWork(driverId, organizationId, "reassign");

  await assertDriverLoadCompatibility({
    driverId,
    organizationId,
    load,
    actor: "dispatcher",
    overrides: { overrideAvailability, overrideCapacity },
  });

  const previousStatus = load.status;
  const previousAssignedDriver = load.assignedDriverId ?? null;
  const validatedLoad = load;
  const actorName = String(user.name || "Organization member").trim();
  const previousDriverName = String(
    (previousDriver as any)?.name || "the assigned driver",
  ).trim();
  const newDriverName = String(
    (driver as any)?.name || "the replacement driver",
  ).trim();

  // The customer was told this driver accepted; now a new one has to.
  const reassignCustomerEvents = await customerHandBackEvents(organizationId, load);
  const reassignmentOutbox = [
    ...reassignCustomerEvents,
    lifecycleSyncEvent(
      organizationId,
      [previousDriverId, driverId],
      load._id.toString(),
    ),
    ...(previousDriverId && previousDriverId !== driverId
      ? [
          lifecycleUserNotificationEvent({
            userId: previousDriverId,
            organizationId,
            type: "driver_assigned",
            title: pendingReleaseRequest ? "Release Request Approved" : "Load Reassigned",
            message: pendingReleaseRequest
              ? `Dispatch approved your release request for load ${load.loadNumber} and reassigned the load to another driver. Location sharing for this load is no longer required.`
              : `Load ${load.loadNumber} has been reassigned to another driver`,
            metadata: { loadId: load._id.toString(), loadNumber: load.loadNumber, route: "/driver/loads" },
          }),
          ...(!activeAuthority.supportMemberAction
            ? [
                lifecycleDispatchChatEvent({
                  organizationId,
                  dispatcherId: user._id.toString(),
                  driverId: previousDriverId,
                  eventType: "driver_load_reassigned",
                  title: "Load Reassigned",
                  message: `${actorName} reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                  metadata: {
                    loadId: load._id.toString(),
                    loadNumber: load.loadNumber,
                    action: "reassigned_away",
                    actorId: user._id.toString(),
                    actorName,
                    actorRole: "dispatcher",
                    driverId: previousDriverId,
                    driverName: previousDriverName,
                    dispatcherId: user._id.toString(),
                    dispatcherName: actorName,
                    previousDriverId,
                    previousDriverName,
                    newDriverId: driverId,
                    newDriverName,
                    unreadForParticipantIds: [
                      user._id.toString(),
                      previousDriverId,
                    ],
                    audienceMessages: {
                      actorDispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      threadDispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      dispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      driver: `${actorName} reassigned load ${load.loadNumber} from you to another driver.`,
                    },
                  },
                }),
              ]
            : []),
        ]
      : []),
    ...(activeAuthority.supportMemberAction &&
    activeAuthority.originalDispatcherId &&
    previousDriverId
      ? [
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: activeAuthority.originalDispatcherId,
            driverId: previousDriverId,
            eventType: "driver_load_reassigned_by_org_member",
            title: "Load Reassigned",
            message:
              previousDriverId === driverId
                ? `${actorName} reassigned load ${load.loadNumber} for ${previousDriverName} and became the responsible dispatcher.`
                : `${actorName} reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "organization_member_reassigned",
              actorId: user._id.toString(),
              actorName,
              actorRole: "dispatcher",
              driverId: previousDriverId,
              driverName: previousDriverName,
              dispatcherId: activeAuthority.originalDispatcherId,
              previousDriverId,
              previousDriverName,
              newDriverId: driverId,
              newDriverName,
              originalDispatcherId: activeAuthority.originalDispatcherId,
              performedByUserId: user._id.toString(),
              performedByName: actorName,
              hidePerformerIdentityFromDriver: true,
              unreadForParticipantIds: [
                activeAuthority.originalDispatcherId,
              ],
              audienceMessages: {
                actorDispatcher:
                  previousDriverId === driverId
                    ? `You took over load ${load.loadNumber} for ${previousDriverName}.`
                    : `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                threadDispatcher:
                  previousDriverId === driverId
                    ? `Load ${load.loadNumber} for ${previousDriverName} was taken over by ${actorName}.`
                    : `Load ${load.loadNumber} was reassigned from ${previousDriverName} to ${newDriverName} by ${actorName}.`,
                dispatcher:
                  previousDriverId === driverId
                    ? `Load ${load.loadNumber} for ${previousDriverName} was taken over by ${actorName}.`
                    : `Load ${load.loadNumber} was reassigned from ${previousDriverName} to ${newDriverName} by ${actorName}.`,
                driver:
                  previousDriverId === driverId
                    ? `Your load ${load.loadNumber} is now managed by another dispatcher.`
                    : `Your load ${load.loadNumber} was reassigned by another dispatcher.`,
              },
            },
            performedByUserId: user._id.toString(),
            performedByName: actorName,
            notifyThreadOwner: true,
          }),
          ...(previousDriverId !== driverId
            ? [
                lifecycleDispatchChatEvent({
                  organizationId,
                  dispatcherId: user._id.toString(),
                  driverId: previousDriverId,
                  eventType: "driver_load_reassigned_by_support_dispatcher",
                  title: "Load Reassigned",
                  message: `${actorName} reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                  metadata: {
                    loadId: load._id.toString(),
                    loadNumber: load.loadNumber,
                    action: "support_dispatcher_reassigned_away",
                    actorId: user._id.toString(),
                    actorName,
                    actorRole: "dispatcher",
                    dispatcherId: user._id.toString(),
                    dispatcherName: actorName,
                    driverId: previousDriverId,
                    driverName: previousDriverName,
                    previousDriverId,
                    previousDriverName,
                    newDriverId: driverId,
                    newDriverName,
                    originalDispatcherId: activeAuthority.originalDispatcherId,
                    performedByUserId: user._id.toString(),
                    performedByName: actorName,
                    hidePerformerIdentityFromDriver: true,
                    threadPreview: `Load ${load.loadNumber} reassigned.`,
                    unreadForParticipantIds: [
                      user._id.toString(),
                      previousDriverId,
                    ],
                    audienceMessages: {
                      actorDispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      threadDispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      dispatcher: `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`,
                      driver: `Your load ${load.loadNumber} was reassigned by another dispatcher.`,
                    },
                  },
                  performedByUserId: user._id.toString(),
                  performedByName: actorName,
                }),
              ]
            : []),
        ]
      : []),
    lifecycleUserNotificationEvent({
      userId: driverId,
      organizationId,
      type: "driver_assigned",
      title: previousDriverId && previousDriverId !== driverId
        ? "Load Reassigned to You"
        : "New Load Assigned",
      message: previousDriverId && previousDriverId !== driverId
        ? `${actorName} reassigned load ${load.loadNumber} to you.`
        : `${actorName} assigned load ${load.loadNumber} to you.`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: `/driver/loads/${encodeURIComponent(load._id.toString())}`,
        driverId,
        driverName: newDriverName,
        dispatcherId: user._id.toString(),
        dispatcherName: actorName,
        previousDriverId,
        previousDriverName,
        action: previousDriverId && previousDriverId !== driverId
          ? "reassigned_to"
          : "assigned_to",
      },
    }),
    lifecycleDispatchChatEvent({
      organizationId,
      dispatcherId: user._id.toString(),
      driverId,
      eventType: "driver_load_assigned",
      title: previousDriverId && previousDriverId !== driverId
        ? "Load Reassigned to You"
        : "New Load Assigned",
      message: previousDriverId && previousDriverId !== driverId
        ? `${actorName} reassigned load ${load.loadNumber} to ${newDriverName}.`
        : `${actorName} assigned load ${load.loadNumber} to ${newDriverName}.`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        action: previousDriverId && previousDriverId !== driverId
          ? "reassigned_to"
          : "assigned_to",
        actorId: user._id.toString(),
        actorName,
        actorRole: "dispatcher",
        driverId,
        driverName: newDriverName,
        dispatcherId: user._id.toString(),
        dispatcherName: actorName,
        previousDriverId,
        previousDriverName,
        newDriverId: driverId,
        newDriverName,
        unreadForParticipantIds: [
          user._id.toString(),
          driverId,
        ],
        audienceMessages: {
          actorDispatcher: previousDriverId && previousDriverId !== driverId
            ? `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`
            : `You assigned load ${load.loadNumber} to ${newDriverName}.`,
          threadDispatcher: previousDriverId && previousDriverId !== driverId
            ? `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`
            : `You assigned load ${load.loadNumber} to ${newDriverName}.`,
          dispatcher: previousDriverId && previousDriverId !== driverId
            ? `You reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}.`
            : `You assigned load ${load.loadNumber} to ${newDriverName}.`,
          driver: previousDriverId && previousDriverId !== driverId
            ? `${actorName} reassigned load ${load.loadNumber} to you.`
            : `${actorName} assigned load ${load.loadNumber} to you.`,
        },
      },
    }),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_reassigned",
      title: "Load Reassigned",
      description: activeAuthority.supportMemberAction
        ? `${actorName} supported the transaction by reassigning load ${load.loadNumber} from ${previousDriverName} to ${newDriverName}`
        : activeAuthority.adminOverride
          ? `Administrator override: reassigned active load ${load.loadNumber} to ${newDriverName}`
          : `Reassigned load ${load.loadNumber} to ${newDriverName}`,
      loadId: load._id.toString(),
      metadata: {
        previousDriverId,
        newDriverId: driverId,
        originalDispatcherId: activeAuthority.originalDispatcherId,
        performedByUserId: user._id.toString(),
        supportMemberAction: activeAuthority.supportMemberAction,
      },
    }),
    ...(pendingReleaseRequest
      ? [
          lifecycleReleaseResolutionEvent({
            request: pendingReleaseRequest,
            organizationId,
            loadId: load._id.toString(),
            driverId: previousDriverId as string,
            status: "approved",
            decision: "reassign",
            reviewedBy: user._id.toString(),
            replacementDriverId: driverId,
          }),
        ]
      : []),
  ];

  // A driver change after pickup means the vehicles were already on the
  // previous driver's truck. The load creator and the previous responsible
  // dispatcher are told, with a link to the assignment history.
  if (MID_TRIP_STATUSES.has(previousStatus)) {
    const involvedIds = [
      ...new Set(
        [(load as any).createdBy, (load as any).dispatchOwnerId]
          .map((id) => String(id ?? "").trim())
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id) && id !== user._id.toString()),
      ),
    ];
    const involved: any[] = involvedIds.length
      ? await User.find({
          _id: { $in: involvedIds },
          isActive: true,
          role: { $in: ["employee", "admin", "super_admin"] },
        })
          .select("_id")
          .lean()
      : [];
    for (const dispatcher of involved) {
      reassignmentOutbox.push(
        lifecycleUserNotificationEvent({
          userId: String(dispatcher._id),
          organizationId,
          type: "load_details_changed",
          title: "Driver Changed Mid-Trip",
          message: `${actorName} reassigned load ${load.loadNumber} from ${previousDriverName} to ${newDriverName} while it was ${previousStatus}. ${previousDriverName}'s pickup photo, signature and times are kept in the assignment history.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            driverId,
            previousDriverId,
            loadStatus: previousStatus,
            route: `/transportation/load/${encodeURIComponent(load._id.toString())}?history=1`,
          },
        }),
      );
    }
  }

  load = await withDriverCommitmentLock(driverId, async (lock) => {
    await assertDriverCanTakeNewWork(driverId, organizationId, "reassign");
    await assertNoDriverCommitmentConflict({
      driverId,
      targetLoad: validatedLoad,
      excludeLoadId: validatedLoad._id.toString(),
      actor: "dispatcher",
    });

    await lock.ensureHeld();
    return updateLoadIfCurrent({
      load: validatedLoad,
      actorId: user._id.toString(),
      expected: {
        organizationId,
        status: previousStatus,
        assignedDriverId: previousAssignedDriver,
      },
      update: appendLoadLifecycleOutbox(
        {
          $set: {
            assignedDriverId: driver._id,
            dispatchOwnerId: user._id,
            status: "Assigned",
            assignedAt: new Date(),
            assignmentMaterialFingerprint: getLoadAcceptanceMaterialVersion(validatedLoad),
            assignmentCompatibilityOverrides: {
              overrideAvailability: Boolean(overrideAvailability),
              overrideCapacity: Boolean(overrideCapacity),
            },
          },
          $unset: {
            // The outgoing driver's evidence and times move to
            // assignmentHistory (below); the new driver starts fresh.
            proofOfPickup: "",
            proofOfDelivery: "",
            driverContract: "",
            acceptedAt: "",
            pickedUpAt: "",
            inTransitAt: "",
            assignmentReconfirmedAt: "",
            assignmentReconfirmedBy: "",
          },
          $push: {
            assignmentHistory: {
              $each: [
                buildAssignmentHistoryEntry(validatedLoad, {
                  endedBy: user._id,
                  endReason: "reassigned",
                  replacementDriverId: driver._id,
                }),
              ],
              $slice: -50,
            },
          },
        },
        reassignmentOutbox,
      ),
      action: "reassigning it",
    });
  });

  await flushLifecycleOutbox(load._id.toString());

  if (previousDriverId && previousDriverId !== driverId) {
    try {
      await clearDriverExactLocationIfUnneeded(
        previousDriverId,
        "load_reassigned_away",
      );
    } catch (err) {
      logger.error(
        { err, previousDriverId },
        "Non-fatal: failed to clear exact GPS after reassignment",
      );
    }

    try {
      await finalizeDriverStatusChangeIfClear(previousDriverId, organizationId);
    } catch (err) {
      logger.error({ err, previousDriverId }, "Non-fatal: failed to finalize driver status transition after reassignment");
    }
  }

  return res.status(200).json(new ApiResponse(200, load, "Load reassigned successfully"));
});

// POST /api/driver-tracking/remove-load  { loadId }
// Dispatcher pulls a load back from a driver → returns to the available pool
const removeLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const { loadId } = req.body as { loadId?: string };

  if (!loadId) throw new ApiError(400, "Choose the load you want to remove the driver from, then try again.");

  let load = await Load.findOne({ _id: loadId, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (!load.assignedDriverId) throw new ApiError(400, `Load ${load.loadNumber} doesn't have a driver to remove.`);
  if (["Delivered", "Cancelled"].includes(load.status)) {
    throw new ApiError(400, `You can't remove the driver from load ${load.loadNumber} because it is already ${load.status}.`);
  }
  // Once picked up, the vehicles are on the driver's truck: the load can't go
  // back to the public board. Reassign it to another driver instead.
  if (MID_TRIP_STATUSES.has(load.status)) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} is already ${load.status}, so it can't go back to the load board while the vehicles are on the driver's truck. Use Reassign to hand it to another driver.`,
    );
  }

  const previousDriverId = load.assignedDriverId.toString();
  let pendingReleaseRequest = await LoadReleaseRequest.findOne({
    loadId: load._id,
    driverId: previousDriverId,
    status: "pending",
  });
  const originalDispatcherId =
    await resolveOriginalDispatcherIdForSupportAudit(load, previousDriverId);
  const activeAuthority = {
    ...getActiveLoadControlContext(req, load),
    originalDispatcherId,
    supportMemberAction: Boolean(
      originalDispatcherId && originalDispatcherId !== user._id.toString(),
    ),
  };
  const previousDriver: any = await User.findOne({
    _id: previousDriverId,
    role: "driver",
  })
    .select("_id name")
    .lean();
  const actorName = String(user.name || "Organization member").trim();
  const previousDriverName = String(
    previousDriver?.name || "the assigned driver",
  ).trim();

  const previousStatus = load.status;
  const removalCustomerEvents = await customerHandBackEvents(organizationId, load);
  const removalOutbox = [
    ...removalCustomerEvents,
    lifecycleSyncEvent(organizationId, [previousDriverId], load._id.toString()),
    lifecycleUserNotificationEvent({
      userId: previousDriverId,
      organizationId,
      type: "general",
      title: pendingReleaseRequest ? "Release Request Approved" : "Load Removed",
      message: pendingReleaseRequest
        ? `Dispatch approved your release request for load ${load.loadNumber}. The load has returned to Available Loads and location sharing for it is no longer required.`
        : `Load ${load.loadNumber} has been removed from your assignments`,
      metadata: { loadId: load._id.toString(), loadNumber: load.loadNumber },
    }),
    ...(!activeAuthority.supportMemberAction
      ? [
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: user._id.toString(),
            driverId: previousDriverId,
            eventType: "driver_load_removed",
            title: "Load Removed",
            message: `${actorName} removed load ${load.loadNumber} from ${previousDriverName}.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "removed",
              actorId: user._id.toString(),
              actorName,
              actorRole: "dispatcher",
              driverId: previousDriverId,
              driverName: previousDriverName,
              dispatcherId: user._id.toString(),
              dispatcherName: actorName,
              previousDriverId,
              previousDriverName,
              unreadForParticipantIds: [
                user._id.toString(),
                previousDriverId,
              ],
              audienceMessages: {
                actorDispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                threadDispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                dispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                driver: `${actorName} removed load ${load.loadNumber} from you.`,
              },
            },
          }),
        ]
      : []),
    ...(activeAuthority.supportMemberAction &&
    activeAuthority.originalDispatcherId
      ? [
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: activeAuthority.originalDispatcherId,
            driverId: previousDriverId,
            eventType: "driver_load_removed_by_org_member",
            title: "Load Removed",
            message: `${actorName} removed load ${load.loadNumber} from ${previousDriverName} and returned it to Available Loads.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "organization_member_removed",
              actorId: user._id.toString(),
              actorName,
              actorRole: "dispatcher",
              driverId: previousDriverId,
              driverName: previousDriverName,
              dispatcherId: activeAuthority.originalDispatcherId,
              previousDriverId,
              previousDriverName,
              originalDispatcherId: activeAuthority.originalDispatcherId,
              performedByUserId: user._id.toString(),
              performedByName: actorName,
              hidePerformerIdentityFromDriver: true,
              unreadForParticipantIds: [
                activeAuthority.originalDispatcherId,
              ],
              audienceMessages: {
                actorDispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                threadDispatcher: `Load ${load.loadNumber} was removed from ${previousDriverName} by ${actorName}.`,
                dispatcher: `Load ${load.loadNumber} was removed from ${previousDriverName} by ${actorName}.`,
                driver: `Your load ${load.loadNumber} was removed by another dispatcher.`,
              },
            },
            performedByUserId: user._id.toString(),
            performedByName: actorName,
            notifyThreadOwner: true,
          }),
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: user._id.toString(),
            driverId: previousDriverId,
            eventType: "driver_load_removed_by_support_dispatcher",
            title: "Load Removed",
            message: `${actorName} removed load ${load.loadNumber} from ${previousDriverName}.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              action: "support_dispatcher_removed",
              actorId: user._id.toString(),
              actorName,
              actorRole: "dispatcher",
              dispatcherId: user._id.toString(),
              dispatcherName: actorName,
              driverId: previousDriverId,
              driverName: previousDriverName,
              previousDriverId,
              previousDriverName,
              originalDispatcherId: activeAuthority.originalDispatcherId,
              performedByUserId: user._id.toString(),
              performedByName: actorName,
              hidePerformerIdentityFromDriver: true,
              threadPreview: `Load ${load.loadNumber} removed.`,
              unreadForParticipantIds: [
                user._id.toString(),
                previousDriverId,
              ],
              audienceMessages: {
                actorDispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                threadDispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                dispatcher: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
                driver: `Your load ${load.loadNumber} was removed by another dispatcher.`,
              },
            },
            performedByUserId: user._id.toString(),
            performedByName: actorName,
          }),
          // Keep the existing Notification Center self-audit as a second,
          // durable confirmation for the support dispatcher. The new private
          // B ↔ X system row above is the Dispatch Chat notification.
          lifecycleUserNotificationEvent({
            userId: user._id.toString(),
            organizationId,
            type: "general",
            title: "Load Removed",
            message: `You removed load ${load.loadNumber} from ${previousDriverName}.`,
            metadata: {
              loadId: load._id.toString(),
              loadNumber: load.loadNumber,
              driverId: previousDriverId,
              driverName: previousDriverName,
              action: "organization_member_removed",
              route: "/driver-tracker",
            },
          }),
        ]
      : []),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_removed",
      title: "Driver Removed from Load",
      description: activeAuthority.supportMemberAction
        ? `${actorName} supported the transaction by removing load ${load.loadNumber} from ${previousDriverName}`
        : activeAuthority.adminOverride
          ? `Administrator override: removed driver from active load ${load.loadNumber}`
          : `Removed driver from load ${load.loadNumber}`,
      loadId: load._id.toString(),
      metadata: {
        previousDriverId,
        originalDispatcherId: activeAuthority.originalDispatcherId,
        performedByUserId: user._id.toString(),
        supportMemberAction: activeAuthority.supportMemberAction,
      },
    }),
    ...(pendingReleaseRequest
      ? [
          lifecycleReleaseResolutionEvent({
            request: pendingReleaseRequest,
            organizationId,
            loadId: load._id.toString(),
            driverId: previousDriverId,
            status: "approved",
            decision: "return_available",
            reviewedBy: user._id.toString(),
          }),
        ]
      : []),
  ];
  load = await updateLoadIfCurrent({
    load,
    actorId: user._id.toString(),
    expected: {
      organizationId,
      status: previousStatus,
      assignedDriverId: previousDriverId,
    },
    update: appendLoadLifecycleOutbox(
      {
        $set: { status: "Posted" },
        $unset: {
          assignedDriverId: "",
          dispatchOwnerId: "",
          assignmentMaterialFingerprint: "",
          assignmentCompatibilityOverrides: "",
          assignmentReconfirmedAt: "",
          assignmentReconfirmedBy: "",
          // Evidence and times move to assignmentHistory (below).
          proofOfPickup: "",
          driverContract: "",
          acceptedAt: "",
        },
        $push: {
          assignmentHistory: {
            $each: [
              buildAssignmentHistoryEntry(load, {
                endedBy: user._id,
                endReason: "removed",
              }),
            ],
            $slice: -50,
          },
        },
      },
      removalOutbox,
    ),
    action: "returning it to Available Loads",
  });

  await flushLifecycleOutbox(load._id.toString());

  try {
    await clearDriverExactLocationIfUnneeded(
      previousDriverId,
      "load_returned_available",
    );
  } catch (err) {
    logger.error(
      { err, previousDriverId },
      "Non-fatal: failed to clear exact GPS after returning load to Available",
    );
  }

  try {
    await finalizeDriverStatusChangeIfClear(previousDriverId, organizationId);
  } catch (err) {
    logger.error({ err, previousDriverId }, "Non-fatal: failed to finalize driver status transition after load removal");
  }

  return res.status(200).json(new ApiResponse(200, load, "Driver removed from load"));
});

// ─── Driver's Account: dashboard statistics ─────────────────────────────────
// GET /api/driver-tracking/dashboard-stats
//
// Read-only summary used by the /driver Command Center.
// IMPORTANT:
// - Drivers are a shared platform-wide pool and may work with multiple orgs.
// - These metrics therefore follow the authenticated driver across orgs.
// - Total earnings come from PAID DriverPayout records, not quoted/carrier pay.
// - No load, payout, profile, notification, GPS, or messaging records are changed.
const getDashboardStats = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  if (user.role !== "driver") {
    throw new ApiError(403, "Dashboard statistics are only available on driver accounts.");
  }

  const [pendingRequests, completedLoads, profile, payoutTotals] =
    await Promise.all([
      // A request is pending only while the load is still Posted and this
      // authenticated driver's request entry still exists. The driver may
      // have pending requests with more than one organization.
      Load.countDocuments({
        status: "Posted",
        "driverRequests.driverId": user._id,
      }),

      // Completed Loads follow the driver across every organization where
      // they performed transportation work.
      Load.countDocuments({
        assignedDriverId: user._id,
        status: "Delivered",
      }),

      // DriverProfile is already platform-wide/shared. A missing profile must
      // not prevent a valid driver account from loading the dashboard.
      DriverProfile.findOne({
        userId: user._id,
      })
        .select("profileCompletionScore isComplianceExpired licenseExpirationDate medicalCardExpirationDate insuranceExpirationDate documents.type documents.label documents.expiresAt documents.reviewStatus trailerType verificationStatus firstName lastName driversLicenseNumber licenseState insuranceProvider insurancePolicyNumber vin ssnLast4 backgroundCheckConsent")
        .lean(),

      // Earnings are authoritative only after a payout reaches paid. Because
      // the payout belongs to the exact authenticated driver, organization
      // membership is intentionally not used as the dashboard filter.
      DriverPayout.aggregate<{ _id: null; total: number }>([
        {
          $match: {
            driverId: user._id,
            status: "paid",
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: "$amount" },
          },
        },
      ]),
    ]);

  const totalEarnings =
    payoutTotals.length > 0 && Number.isFinite(payoutTotals[0]?.total)
      ? payoutTotals[0].total
      : 0;

  const complianceExpiredItems = complianceExpiryItems(profile)
    .filter((item) => item.expired)
    .map(({ label, date }) => ({ label, date }));
  const expiredLabels = new Set(complianceExpiredItems.map((item) => item.label));

  const data = {
    pendingRequests,
    totalEarnings,
    profileCompletionScore: profile?.profileCompletionScore ?? 0,
    isComplianceExpired: isComplianceExpiredAt(profile),
    // The driver's own credentials that have expired, so the Driver Page can say which.
    complianceExpiredItems,
    // Credentials and documents expiring within 30 days (the same items the
    // Documents page shows as "Xd left"), so the Driver Page can remind them
    // to renew. One already shown as expired isn't repeated.
    complianceExpiringItems: expiringSoonItems(profile, 30)
      .filter((item) => !expiredLabels.has(item.label))
      .map(({ label, date, daysLeft }) => ({ label, date, daysLeft })),
    completedLoads,
    // Whether the driver has told us their trailer (type and how many vehicles
    // it carries). Until then their capacity is the default of 1 vehicle.
    trailerSetUp: Boolean(profile?.trailerType),
    // Driver Verification details still missing (labels only, never values),
    // so the Driver Page can ask for them. Empty once verified.
    verificationDetailsMissing:
      profile?.verificationStatus === "verified" ? [] : missingVerificationDetails(profile),
  };

  return res
    .status(200)
    .json(new ApiResponse(200, data, "Driver dashboard statistics fetched"));
});

// ─── Driver's Account: my loads / available loads / detail ───────────────────

// GET /api/driver-tracking/my-loads
const getMyLoads = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const driverId = user._id.toString();
  // Views (2026-11-15):
  // - ?view=active: current loads only, without Accept details, for callers
  //   that just need to know what the driver is carrying (the GPS check).
  // - ?view=current: current loads with Accept details (dashboard, Schedule,
  //   the Loads page's Active tab).
  // - ?view=history&page=&limit=&q=: delivered loads, newest first, a page at
  //   a time (the Loads page's Completed and All tabs).
  // - ?view=earnings: the Earnings page's counts and unpaid delivered loads
  //   (2026-11-16; see driverEarnings.service).
  // - no view: every load except cancelled ones, as before.
  const view = String(req.query.view ?? "");
  if (view === "earnings") {
    return res.status(200).json(new ApiResponse(200, await driverEarningsSummary(user._id), "My earnings loads fetched"));
  }
  const activeOnly = view === "active";
  const history = view === "history" ? driverLoadHistoryParams(req.query as Record<string, unknown>) : null;

  let loads: any[];
  let total = 0;
  if (history) {
    const filter = driverLoadHistoryFilter(user._id, history.q);
    [loads, total] = await Promise.all([
      Load.find(filter)
        .sort({ deliveredAt: -1, createdAt: -1 })
        .skip((history.page - 1) * history.limit)
        .limit(history.limit)
        .lean(),
      Load.countDocuments(filter),
    ]);
  } else {
    loads = await Load.find({
      assignedDriverId: user._id,
      status: activeOnly || view === "current"
        ? { $in: DRIVER_CURRENT_LOAD_STATUSES }
        : { $nin: ["Cancelled"] },
    })
      .sort({ createdAt: -1 })
      .lean();
  }

  // Work Availability and retained-GPS policy are evaluated across every
  // organization for a shared driver. No first-organization fallback is used.
  const gpsPolicy = await getDriverGpsPolicyAcrossOrganizations(
    driverId,
    req.orgId as string | undefined,
  );
  const retainedRequiredIds = new Set(gpsPolicy.retainedLoadIds);

  const [profile, pendingReleaseRequests] = await Promise.all([
    DriverProfile.findOne({ userId: user._id }).lean(),
    LoadReleaseRequest.find({
      driverId: user._id,
      loadId: { $in: (loads as any[]).map((load) => load._id) },
      status: "pending",
    }).lean(),
  ]);
  const releaseByLoadId = new Map(
    (pendingReleaseRequests as any[]).map((request) => [String(request.loadId), request]),
  );

  const data = await Promise.all(
    (loads as any[]).map(async (load) => ({
      ...sanitizeLoadForDriver(load, driverId),
      // Only the Accept dialog uses this, so only loads waiting to be accepted
      // get it. It can look up map locations, and this list is reloaded after
      // every driver step, so accepted and delivered loads skip it.
      compatibility:
        activeOnly || load.status !== "Assigned"
          ? null
          : await evaluateDriverLoadCompatibilityWithRecommendations(
              profile,
              load,
              null,
            ),
      releaseRequest: releaseRequestSummary(releaseByLoadId.get(String(load._id))),
      // Only retained On Leave/In Shop policy needs this explicit flag. Normal
      // Accepted/Picked Up/In-Transit GPS enforcement still comes from status.
      dispatchGpsRequired: retainedRequiredIds.has(String(load._id)),
    })),
  );

  if (history) {
    return res.status(200).json(new ApiResponse(
      200,
      { loads: data, pagination: historyPagination(history.page, history.limit, total) },
      "My loads fetched",
    ));
  }
  return res.status(200).json(new ApiResponse(200, data, "My loads fetched"));
});

// POST /api/driver-tracking/compatibility-preview
// Staff-only compatibility preview used by Create Load and Driver Tracker.
// It supports one load or a small load matrix and never mutates assignments,
// profiles, Dispatch Status, or GPS state.
const previewDriverLoadCompatibility = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const organizationId = req.orgId as string;
  const body = (req.body ?? {}) as {
    driverIds?: string[];
    loadId?: string;
    load?: Record<string, any>;
    loads?: Array<{ key?: string; loadId?: string; load?: Record<string, any> }>;
  };

  const requestedDriverIds = Array.isArray(body.driverIds)
    ? [...new Set(body.driverIds.map((id) => String(id)).filter(Boolean))].slice(0, 100)
    : [];

  if (requestedDriverIds.length === 0) {
    throw new ApiError(400, "Choose at least one driver to check compatibility.");
  }

  const normalizePreviewLoad = async (previewLoad: any) => {
    const pickupZip = String(
      previewLoad?.pickupLocation?.zip ?? previewLoad?.pickupZip ?? "",
    ).trim();
    let pickupCoordinates = previewLoad?.pickupLocation?.coordinates;

    // Resolve the pickup once per previewed load instead of once per driver.
    // This avoids a burst of identical ZIP geocoding calls when Dispatch is
    // comparing many drivers against the same load. Failure is non-blocking.
    if (!pickupCoordinates && /^\d{5}(?:-\d{4})?$/.test(pickupZip)) {
      try {
        const coords = await getCoordinatesFromZip(pickupZip.slice(0, 5));
        if (coords) {
          pickupCoordinates = { lat: coords.lat, lng: coords.lon };
        }
      } catch {
        // Recommendation preview degrades to unknown proximity/service area.
      }
    }
    // No pin and no ZIP: the pickup address itself, the same lookup Driver
    // Tracker uses for stops (kept for an hour).
    if (!pickupCoordinates) {
      const address = stopAddressText(previewLoad?.pickupLocation);
      const place = address ? await positionOf(address.slice(0, MAX_PLACE_QUERY_LENGTH)).catch(() => null) : null;
      if (place) pickupCoordinates = { lat: place.lat, lng: place.lng };
    }

    return {
      pickupLocation: {
        city: previewLoad?.pickupLocation?.city ?? "",
        state: previewLoad?.pickupLocation?.state ?? previewLoad?.originState ?? "",
        zip: pickupZip,
        coordinates: pickupCoordinates,
      },
      deliveryLocation: {
        city: previewLoad?.deliveryLocation?.city ?? "",
        state:
          previewLoad?.deliveryLocation?.state ?? previewLoad?.destinationState ?? "",
        zip: previewLoad?.deliveryLocation?.zip ?? previewLoad?.deliveryZip ?? "",
        coordinates: previewLoad?.deliveryLocation?.coordinates,
      },
      dates: previewLoad?.dates ?? null,
      requestedPickupDate: previewLoad?.requestedPickupDate ?? null,
      trailerType:
        previewLoad?.trailerType ?? previewLoad?.trailerTypeRequired ?? null,
      vehicleCount: Array.isArray(previewLoad?.vehicles)
        ? previewLoad.vehicles.length
        : Number(previewLoad?.vehicleCount ?? 0),
    };
  };

  const previewEntries: Array<{ key: string; load: any }> = [];

  if (Array.isArray(body.loads) && body.loads.length > 0) {
    const entries = body.loads.slice(0, 50);
    // One lookup for every saved load in the preview, this dealership's only.
    const savedIds = previewLoadIds(entries);
    const savedLoads = savedIds.length
      ? await Load.find({ _id: { $in: savedIds }, organizationId }).lean()
      : [];
    const savedById = new Map((savedLoads as any[]).map((load) => [String(load._id), load]));

    for (const entry of entries) {
      const key = String(entry?.key ?? "").trim();
      if (!key) continue;

      let previewLoad: any = entry?.load ?? null;
      if (entry?.loadId) {
        previewLoad = savedById.get(String(entry.loadId).trim()) ?? null;
      }
      if (!previewLoad) continue;
      previewEntries.push({ key, load: await normalizePreviewLoad(previewLoad) });
    }
  } else {
    let previewLoad: any = body.load ?? null;
    if (body.loadId) {
      previewLoad = await Load.findOne({
        _id: body.loadId,
        organizationId,
      }).lean();
      if (!previewLoad) throw new ApiError(404, LOAD_NOT_FOUND);
    }

    if (!previewLoad || typeof previewLoad !== "object") {
      throw new ApiError(400, "Add the load's route, vehicles and trailer type before checking driver compatibility.");
    }

    previewEntries.push({ key: "single", load: await normalizePreviewLoad(previewLoad) });
  }

  if (previewEntries.length === 0) {
    throw new ApiError(400, "None of the selected loads could be checked. Refresh the page and try again.");
  }

  // Drivers are a shared platform-wide pool — not restricted to this org.
  const [drivers, profiles] = await Promise.all([
    User.find({
      _id: { $in: requestedDriverIds },
      role: "driver",
      isActive: true,
    })
      .select("_id")
      .lean(),
    DriverProfile.find({
      userId: { $in: requestedDriverIds },
    }).lean(),
  ]);

  const allowedDriverIds = new Set(
    drivers.map((driver: any) => String(driver._id)),
  );
  const profileById = new Map(
    profiles.map((profile: any) => [String(profile.userId), profile]),
  );

  const compatibilityByLoadKey: Record<string, Record<string, any>> = {};
  const validDriverIds = requestedDriverIds.filter((driverId) =>
    allowedDriverIds.has(driverId),
  );
  // Where each driver's distance is measured from when it isn't home base:
  // a location they chose to share, or their delivery in the last 12 hours.
  const dispatchOriginByDriverId = await getDispatchProximityOrigins(validDriverIds);

  const PREVIEW_CONCURRENCY = 8;
  for (const entry of previewEntries) {
    const compatibilityByDriverId: Record<string, any> = {};

    // Home-base city/state geocoding is cached, but the first lookup for many
    // drivers can still touch an external geocoder. Keep that work bounded so
    // the read-only recommendation endpoint cannot create a request burst.
    for (let index = 0; index < validDriverIds.length; index += PREVIEW_CONCURRENCY) {
      const batch = validDriverIds.slice(index, index + PREVIEW_CONCURRENCY);
      await Promise.all(
        batch.map(async (driverId) => {
          compatibilityByDriverId[driverId] =
            await evaluateDriverLoadCompatibilityWithRecommendations(
              profileById.get(driverId) ?? null,
              entry.load,
              // Pre-assignment compatibility must not use the driver's live
              // GPS. Dispatch can evaluate equipment, availability, home base,
              // service radius, preferred routes, and the load route without
              // gaining location visibility before an accepted relationship
              // exists. The dispatch origin gives only a rounded distance.
              null,
              dispatchOriginByDriverId.get(driverId) ?? null,
            );
        }),
      );
    }

    compatibilityByLoadKey[entry.key] = compatibilityByDriverId;
  }

  const singleCompatibility =
    previewEntries.length === 1 && previewEntries[0].key === "single"
      ? compatibilityByLoadKey.single
      : undefined;

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        compatibilityByLoadKey,
        ...(singleCompatibility
          ? { compatibilityByDriverId: singleCompatibility }
          : {}),
      },
      "Driver compatibility preview generated",
    ),
  );
});

// GET /api/driver-tracking/available-loads
// Drivers receive the operational load data needed to evaluate a Posted load
// (route/contact details, dates, instructions, pricing, trailer and vehicles),
// while staff-only notes, other drivers' requests, private file keys and raw
// signatures are stripped by sanitizeLoadForDriver().
const getAvailableLoads = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
  const skip = (page - 1) * limit;

  // Drivers are a shared platform-wide pool, not tied to one org — default to
  // loads across every dealership. An explicit ?organizationId= narrows to one.
  const requestedOrgId = req.query.organizationId as string | undefined;
  const filter: any = {
    status: "Posted",
    "additionalInfo.visibility": { $ne: "private" },
    $or: [{ assignedDriverId: null }, { assignedDriverId: { $exists: false } }],
  };
  // Only active organizations can approve and dispatch board loads.
  const { boardOrganizationIdsForDriver } = await import("../services/demoWorkspace.service");
  const activeOrgIds = await boardOrganizationIdsForDriver(user);
  filter.organizationId =
    requestedOrgId && mongoose.isValidObjectId(requestedOrgId)
      ? { $in: activeOrgIds.filter((orgId) => String(orgId) === requestedOrgId) }
      : { $in: activeOrgIds };

  const [loads, total, profile, location] = await Promise.all([
    Load.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Load.countDocuments(filter),
    DriverProfile.findOne({ userId: user._id }).lean(),
    DriverLocation.findOne({ userId: user._id })
      .select("coords isSharing lastSeenAt")
      .lean(),
  ]);

  const myId = user._id.toString();
  const data = await Promise.all(
    (loads as any[]).map(async (l) => ({
      ...sanitizeAvailableLoadForDriver(l, myId),
      compatibility: await evaluateDriverLoadCompatibilityWithRecommendations(
        profile,
        l,
        location,
      ),
    })),
  );

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        loads: data,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasMore: page * limit < total,
        },
      },
      "Available loads fetched",
    ),
  );
});

// GET /api/driver-tracking/my-requests
// Loads this driver has requested that are still awaiting a dispatcher
// decision. There's no persisted "rejected" state — rejectLoadRequest
// removes the entry outright — so every driverRequests match here is
// inherently pending.
const getMyRequests = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  const loads = await Load.find({
    status: "Posted",
    "driverRequests.driverId": user._id,
  })
    .sort({ createdAt: -1 })
    .lean();

  const myId = user._id.toString();
  const data = (loads as any[]).map((l) => {
    const mine = (l.driverRequests ?? []).find((r: any) => String(r.driverId) === myId);
    return {
      ...sanitizeAvailableLoadForDriver(l, myId),
      myRequestStatus: "pending",
      myRequestedAt: mine?.requestedAt ?? null,
    };
  });

  return res.status(200).json(new ApiResponse(200, data, "My requests fetched"));
});

// GET /api/driver-tracking/loads/:id
// Driver-facing detail keeps the operational Load shape but enforces exact
// object-level access and strips staff-only/internal fields before returning.
// GET /api/driver-tracking/loads/:id/assignment-history
// Every driver who left this load through Reassign or Remove, with their
// pickup/delivery photos (short-lived links), contract signature and times.
// Open to the dispatchers involved with the load and organization admins.
const getLoadAssignmentHistory = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw new ApiError(400, INVALID_LINK);
  }

  const load: any = await Load.findOne({ _id: req.params.id, organizationId })
    .select("+assignmentHistory loadNumber status createdBy dispatchOwnerId assignedDriverId")
    .lean();
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  const history: any[] = Array.isArray(load.assignmentHistory) ? load.assignmentHistory : [];
  const userId = user._id.toString();
  const effectiveRole = String((req as any).orgRole ?? user.role ?? "");
  const isAdmin = user.role === "super_admin" || ["admin", "super_admin"].includes(effectiveRole);
  const involvedIds = new Set(
    [
      load.createdBy,
      load.dispatchOwnerId,
      ...history.flatMap((entry) => [entry.dispatchOwnerId, entry.endedBy]),
    ]
      .map((id) => String(id ?? ""))
      .filter(Boolean),
  );
  if (!isAdmin && !involvedIds.has(userId)) {
    throw new ApiError(
      403,
      `You can't view the assignment history of load ${load.loadNumber}. It's available to the dispatchers involved with this load and organization admins.`,
    );
  }

  const peopleIds = [
    ...new Set(
      history
        .flatMap((entry) => [entry.driverId, entry.dispatchOwnerId, entry.endedBy, entry.replacementDriverId])
        .map((id) => String(id ?? ""))
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  ];
  const people: any[] = peopleIds.length
    ? await User.find({ _id: { $in: peopleIds } }).select("_id name").lean()
    : [];
  const nameOf = (id: unknown) => {
    const match = people.find((person) => String(person._id) === String(id ?? ""));
    return match ? String(match.name || "Unnamed user") : null;
  };
  const signed = async (key?: string) => (key ? await getSignedProofUrl(key) : null);

  const entries = await Promise.all(
    [...history]
      .sort((a, b) => new Date(b.endedAt).getTime() - new Date(a.endedAt).getTime())
      .map(async (entry) => ({
        id: String(entry._id),
        driverName: nameOf(entry.driverId),
        dispatcherName: nameOf(entry.dispatchOwnerId),
        endedByName: nameOf(entry.endedBy),
        replacementDriverName: nameOf(entry.replacementDriverId),
        endReason: entry.endReason,
        statusAtEnd: entry.statusAtEnd,
        endedAt: entry.endedAt ?? null,
        assignedAt: entry.assignedAt ?? null,
        acceptedAt: entry.acceptedAt ?? null,
        pickedUpAt: entry.pickedUpAt ?? null,
        inTransitAt: entry.inTransitAt ?? null,
        pickupPhoto: entry.proofOfPickup?.imageUrl
          ? {
              url: await signed(entry.proofOfPickup.imageUrl),
              submittedAt: entry.proofOfPickup.submittedAt ?? null,
              note: entry.proofOfPickup.note ?? "",
            }
          : null,
        deliveryPhoto: entry.proofOfDelivery?.imageUrl
          ? {
              url: await signed(entry.proofOfDelivery.imageUrl),
              submittedAt: entry.proofOfDelivery.submittedAt ?? null,
              note: entry.proofOfDelivery.note ?? "",
            }
          : null,
        signature: entry.driverContract?.signedAt
          ? {
              signerName: entry.driverContract.signerName ?? "",
              signedAt: entry.driverContract.signedAt,
              imageDataUrl: entry.driverContract.signatureDataUrl ?? null,
            }
          : null,
      })),
  );

  return res.status(200).json(
    new ApiResponse(200, { loadNumber: load.loadNumber, entries }, "Assignment history fetched"),
  );
});

// GET /api/driver-tracking/loads/:id/trip-history
// The positions the driver's phone reported while this load was tracked
// (Accepted → Delivered), kept 30 days. Same viewers as live GPS: the load's
// responsible dispatcher and its organization's admins.
const TRIP_HISTORY_MAX_POINTS = 2_000;
const TRIP_HISTORY_READ_LIMIT = 50_000;

const getLoadTripHistory = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw new ApiError(400, INVALID_LINK);
  }

  const load: any = await Load.findOne({ _id: req.params.id, organizationId })
    .select("loadNumber status dispatchOwnerId organizationId")
    .lean();
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  const isResponsibleDispatcher = String(load.dispatchOwnerId ?? "") === user._id.toString();
  if (!isResponsibleDispatcher && !isOrganizationAdminFor(user, load.organizationId)) {
    throw new ApiError(
      403,
      `You can't view the trip history of load ${load.loadNumber}. It's available to the load's responsible dispatcher and organization admins.`,
    );
  }

  const rows: any[] = await LoadTripPoint.find({ loadId: load._id })
    .sort({ measuredAt: 1 })
    .limit(TRIP_HISTORY_READ_LIMIT)
    .select("driverId lat lng measuredAt accuracy speed heading source loadStatus")
    .lean();
  // Long trips are thinned evenly (always keeping the first and last point)
  // so the history stays quick to open.
  const step = Math.max(1, Math.ceil(rows.length / TRIP_HISTORY_MAX_POINTS));
  const points = step === 1 ? rows : rows.filter((_, index) => index % step === 0 || index === rows.length - 1);

  const driverIds = [...new Set(rows.map((row) => String(row.driverId)))];
  const drivers: any[] = driverIds.length
    ? await User.find({ _id: { $in: driverIds } }).select("_id name").lean()
    : [];

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        loadId: String(load._id),
        loadNumber: load.loadNumber,
        status: load.status,
        retentionDays: TRIP_HISTORY_RETENTION_DAYS,
        totalPoints: rows.length,
        thinned: step > 1,
        drivers: drivers.map((driver) => ({ id: String(driver._id), name: String(driver.name || "Driver") })),
        points: points.map((point) => ({
          driverId: String(point.driverId),
          lat: point.lat,
          lng: point.lng,
          measuredAt: point.measuredAt,
          accuracyMeters: point.accuracy ?? null,
          speedMetersPerSecond: point.speed ?? null,
          heading: point.heading ?? null,
          source: point.source,
          loadStatus: point.loadStatus,
        })),
      },
      "Trip history fetched",
    ),
  );
});

const getLoadDetail = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  // Staff callers still need org isolation (a dispatcher shouldn't see
  // another dealership's load) — drivers are a shared pool with no org to
  // scope by, so the constraint only applies when the caller is staff.
  const lookup: any = { _id: req.params.id };
  if (user.role !== "driver") {
    lookup.organizationId = req.orgId as string;
  }

  const load = await Load.findOne(lookup)
    .populate("assignedDriverId", "name email phone avatar")
    .lean();
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  if (user.role !== "driver") {
    const currentMaterialVersion = getLoadAcceptanceMaterialVersion(load);
    const activeDispatchOwner = await findActiveDispatcherForLoad(
      load,
      String((load as any).dispatchOwnerId ?? ""),
    );
    const storedMaterialVersion = String(
      (load as any).assignmentMaterialFingerprint ?? "",
    ).trim();
    const assignedAtMs = (load as any).assignedAt
      ? new Date((load as any).assignedAt).getTime()
      : Number.NaN;
    const updatedAtMs = (load as any).updatedAt
      ? new Date((load as any).updatedAt).getTime()
      : Number.NaN;
    const legacyChangedAfterAssignment =
      !storedMaterialVersion &&
      Number.isFinite(assignedAtMs) &&
      Number.isFinite(updatedAtMs) &&
      updatedAtMs > assignedAtMs + 2000;

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          ...(load as any),
          acceptanceMaterialVersion: currentMaterialVersion,
          requiresDispatchReconfirmation:
            load.status === "Assigned" &&
            (
              !activeDispatchOwner ||
              (storedMaterialVersion
                ? storedMaterialVersion !== currentMaterialVersion
                : legacyChangedAfterAssignment)
            ),
        },
        "Load fetched",
      ),
    );
  }

  const driverId = user._id.toString();
  const isAssignedDriver =
    String((load as any).assignedDriverId?._id ?? (load as any).assignedDriverId ?? "") === driverId;
  const hasRequested =
    Array.isArray((load as any).driverRequests) &&
    (load as any).driverRequests.some(
      (request: any) => String(request?.driverId ?? "") === driverId,
    );
  const isAvailableBoardLoad =
    load.status === "Posted" &&
    !(load as any).assignedDriverId &&
    (load as any).additionalInfo?.visibility !== "private" &&
    (await isOrganizationActive((load as any).organizationId)) &&
    (await (await import("../services/demoWorkspace.service")).driverMaySeeBoardLoad(user, (load as any).organizationId));

  // Object-level authorization: knowing a Load id is never enough. A driver
  // can read a load only when they are the assigned participant, have an
  // existing request on it, or the load is legitimately visible on the shared
  // Available Loads board.
  if (!isAssignedDriver && !hasRequested && !isAvailableBoardLoad) {
    throw new ApiError(404, LOAD_UNAVAILABLE_FOR_DRIVER);
  }

  const [profile, location, pendingReleaseRequest] = await Promise.all([
    DriverProfile.findOne({ userId: user._id }).lean(),
    DriverLocation.findOne({ userId: user._id })
      .select("coords isSharing lastSeenAt")
      .lean(),
    isAssignedDriver
      ? LoadReleaseRequest.findOne({
          loadId: (load as any)._id,
          driverId: user._id,
          status: "pending",
        }).lean()
      : Promise.resolve(null),
  ]);

  const compatibility =
    await evaluateDriverLoadCompatibilityWithRecommendations(
      profile,
      load,
      location,
    );

  const driverLoadView = isAssignedDriver
    ? sanitizeLoadForDriver(load, driverId)
    : sanitizeAvailableLoadForDriver(load, driverId);

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        ...driverLoadView,
        compatibility,
        releaseRequest: releaseRequestSummary(pendingReleaseRequest),
      },
      "Load fetched",
    ),
  );
});

// ─── Available-load request / approval flow ──────────────────────────────────

// POST /api/driver-tracking/loads/:id/request
const requestLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const {
    note,
    overrideAvailability = false,
    action,
  } = req.body as {
    note?: string;
    overrideAvailability?: boolean;
    action?: "cancel";
  };

  // Drivers are a shared pool with no org of their own — the load being
  // requested determines which dealership's rules apply, not req.orgId.
  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  const driverId = user._id.toString();
  const driverName = String(user.name || "Driver").trim() || "Driver";

  // Cancellation deliberately reuses the existing request endpoint so the
  // route contract does not change. A pending request never takes ownership of
  // the Load: removing only this driver's embedded request restores the Load
  // to its original Posted/unassigned workflow while preserving postType,
  // visibility, pricing, route, and every other source field.
  if (action === "cancel") {
    if (load.status !== "Posted" || load.assignedDriverId) {
      throw new ApiError(
        409,
        `Your request for load ${load.loadNumber} can't be cancelled because the load is no longer available. Refresh your requests to see its current status.`,
      );
    }

    const hasPendingRequest = Array.isArray((load as any).driverRequests) &&
      (load as any).driverRequests.some(
        (request: any) => String(request?.driverId ?? "") === driverId,
      );
    if (!hasPendingRequest) {
      throw new ApiError(409, `You don't have a pending request for load ${load.loadNumber} anymore. Refresh your requests to see its current status.`);
    }

    const creatorDispatcher = await findActiveDispatcherForLoad(
      load,
      String((load as any).createdBy ?? ""),
    );
    const creatorDispatcherId = creatorDispatcher
      ? String(creatorDispatcher._id)
      : "";
    const creatorDispatcherName = creatorDispatcher
      ? String(creatorDispatcher.name || "Dispatch").trim() || "Dispatch"
      : "";

    const cancellationOutbox: any[] = [
      lifecycleSyncEvent(organizationId, [driverId], load._id.toString()),
      lifecycleActivityEvent({
        userId: driverId,
        organizationId,
        type: "load_updated",
        title: "Load Request Cancelled",
        description: `${driverName} cancelled the request for load ${load.loadNumber}`,
        loadId: load._id.toString(),
        metadata: { driverId },
      }),
    ];

    if (creatorDispatcher) {
      cancellationOutbox.push(
        lifecycleUserNotificationEvent({
          userId: creatorDispatcherId,
          organizationId,
          type: "driver_request",
          title: "Load Request Cancelled",
          message: `${driverName} cancelled the request for load ${load.loadNumber}.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            driverId,
            requestResolution: "cancelled_by_driver",
            // This is an informational resolution, not an actionable request.
            // Prevent web-push Approve/Reject buttons from being attached.
            suppressActions: true,
            route: buildDriverTrackerLoadRoute(load._id, driverId, load.loadNumber),
          },
        }),
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId: creatorDispatcherId,
          driverId,
          eventType: "driver_load_request_cancelled",
          title: "Load Request Cancelled",
          message: `${driverName} cancelled the request for load ${load.loadNumber}.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_cancelled_by_driver",
            actorId: driverId,
            actorName: driverName,
            actorRole: "driver",
            driverId,
            driverName,
            dispatcherId: creatorDispatcherId,
            dispatcherName: creatorDispatcherName,
            unreadForParticipantIds: [creatorDispatcherId],
            audienceMessages: {
              dispatcher: `${driverName} cancelled the request for load ${load.loadNumber}.`,
              driver: `You cancelled your request for load ${load.loadNumber}.`,
            },
          },
          performedByUserId: driverId,
          performedByName: driverName,
          performedByRole: "driver",
        }),
      );
    }

    const cancelledLoad = await Load.findOneAndUpdate(
      {
        _id: load._id,
        organizationId,
        status: "Posted",
        assignedDriverId: null,
        "driverRequests.driverId": user._id,
      },
      appendLoadLifecycleOutbox(
        {
          $pull: { driverRequests: { driverId: user._id } },
        },
        cancellationOutbox,
      ) as any,
      { new: true, runValidators: true },
    );

    if (!cancelledLoad) {
      throw new ApiError(
        409,
        `Your request for load ${load.loadNumber} changed while it was being cancelled. Refresh your requests and try again.`,
      );
    }

    await flushLifecycleOutbox(cancelledLoad._id.toString());

    // A removed/inactive creator cannot own a valid private Dispatch Chat
    // thread. In that legacy case, still inform the organization's admins.
    if (!creatorDispatcher) {
      try {
        await notifyOrgAdminsLoose(
          organizationId,
          "driver_request",
          "Load Request Cancelled",
          `${driverName} cancelled the request for load ${cancelledLoad.loadNumber}.`,
          {
            loadId: cancelledLoad._id.toString(),
            loadNumber: cancelledLoad.loadNumber,
            driverId,
            requestResolution: "cancelled_by_driver",
            suppressActions: true,
            route: buildDriverTrackerLoadRoute(cancelledLoad._id, driverId, cancelledLoad.loadNumber),
          },
          driverId,
        );
      } catch (err) {
        logger.error({ err }, "Non-fatal: cancelled load-request admin notification failed");
      }
    }

    return res.status(200).json(
      new ApiResponse(200, null, "Load request cancelled"),
    );
  }

  const signature = parseDriverSignature(req.body);

  if (!(await isOrganizationActive(load.organizationId))) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} is no longer available because the organization that posted it isn't active on the load board.`,
    );
  }

  const { driverMaySeeBoardLoad } = await import("../services/demoWorkspace.service");
  if (!(await driverMaySeeBoardLoad(user, load.organizationId))) {
    throw new ApiError(404, "Load not found");
  }

  if (
    load.status !== "Posted" ||
    load.assignedDriverId ||
    load.additionalInfo?.visibility === "private"
  ) {
    throw new ApiError(400, `Load ${load.loadNumber} is no longer available to request. It may have been assigned to another driver or removed from the load board.`);
  }

  await assertDriverCanTakeNewWork(
    user._id.toString(),
    organizationId,
    "request",
  );

  // Vehicle capacity is a per-load equipment constraint. It must never be
  // compared with the number of active load records. Existing active loads are
  // left untouched; this check evaluates only whether this specific load fits.
  await assertDriverLoadCompatibility({
    driverId: user._id.toString(),
    organizationId,
    load,
    actor: "driver",
    overrides: { overrideAvailability },
  });
  await assertNoDriverCommitmentConflict({
    driverId: user._id.toString(),
    targetLoad: load,
    excludeLoadId: load._id.toString(),
    actor: "driver",
  });

  const creatorDispatcher = await findActiveDispatcherForLoad(
    load,
    String((load as any).createdBy ?? ""),
  );
  const creatorDispatcherId = creatorDispatcher
    ? String(creatorDispatcher._id)
    : "";
  const creatorDispatcherName = creatorDispatcher
    ? String(creatorDispatcher.name || "Dispatch").trim() || "Dispatch"
    : "";

  const requestChatEvents = creatorDispatcher
    ? [
        lifecycleDispatchChatEvent({
          organizationId,
          dispatcherId: creatorDispatcherId,
          driverId,
          eventType: "driver_load_requested",
          title: "Load Request",
          message: `${driverName} requested load ${load.loadNumber}.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            action: "request_created",
            actorId: driverId,
            actorName: driverName,
            actorRole: "driver",
            driverId,
            driverName,
            dispatcherId: creatorDispatcherId,
            dispatcherName: creatorDispatcherName,
            unreadForParticipantIds: [
              creatorDispatcherId,
              driverId,
            ],
            audienceMessages: {
              dispatcher: `${driverName} requested load ${load.loadNumber}.`,
              driver: `You requested load ${load.loadNumber}.`,
            },
          },
          performedByUserId: driverId,
          performedByName: driverName,
          performedByRole: "driver",
        }),
      ]
    : [];

  if (!creatorDispatcher) {
    logger.warn(
      {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        createdBy: String((load as any).createdBy ?? ""),
        driverId,
      },
      "Load request has no safe active creator dispatcher for a private Dispatch Chat event",
    );
  }

  const requestedAt = new Date();
  const requestedLoad = await Load.findOneAndUpdate(
    {
      _id: load._id,
      organizationId,
      status: "Posted",
      assignedDriverId: null,
      "driverRequests.driverId": { $ne: user._id },
      // Still the load the checks above looked at: on the board, with the
      // same vehicle count, trailer and dates. A change in between refuses
      // the request, so the driver checks the load again.
      "additionalInfo.visibility": { $ne: "private" },
      trailerType: load.trailerType ?? null,
      vehicles: { $size: Array.isArray(load.vehicles) ? load.vehicles.length : 0 },
      "dates.firstAvailable": load.dates?.firstAvailable ?? null,
      "dates.pickupDeadline": load.dates?.pickupDeadline ?? null,
      "dates.deliveryDeadline": load.dates?.deliveryDeadline ?? null,
    },
    appendLoadLifecycleOutbox(
      {
        // The signature stays with this driver's own request; the load-level
        // driverContract is only set for the approved requester.
        $push: {
          driverRequests: {
            driverId: user._id,
            requestedAt,
            note: (note ?? "").slice(0, 500),
            signature: {
              signedAt: requestedAt,
              signatureDataUrl: signature.signatureDataUrl,
              signerName: signature.signerName || user.name || "",
            },
          },
        },
      },
      requestChatEvents,
    ) as any,
    { new: true, runValidators: true },
  );

  if (!requestedLoad) {
    const alreadyRequested = await Load.exists({
      _id: load._id,
      status: "Posted",
      assignedDriverId: null,
      "driverRequests.driverId": user._id,
    });
    // A repeat (double tap, or a retry after a lost response) is a success.
    if (alreadyRequested) {
      return res.status(200).json(
        new ApiResponse(200, null, `You've already requested load ${load.loadNumber}. Dispatch will review your request.`),
      );
    }
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while your request was being submitted. Refresh Available Loads and try again.`,
    );
  }
  load = requestedLoad;

  if (requestChatEvents.length > 0) {
    await flushLifecycleOutbox(load._id.toString());
  }

  emitLoadSync(organizationId, [], load._id.toString());

  // Non-fatal: the state change + socket emit already succeeded —
  // a logging/notification failure must not turn success into a 500
  try {
    await notifyOrgAdminsLoose(
      organizationId,
      "driver_request",
      "Load Request",
      `${user.name} requested load ${load.loadNumber}`,
      {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        driverId: user._id.toString(),
        route: buildDriverTrackerLoadRoute(load._id, user._id, load.loadNumber),
      },
      user._id.toString(),
    );
  } catch (err) {
    logger.error({ err }, "Non-fatal: post-update side effect failed");
  }

  return res.status(200).json(new ApiResponse(200, null, "Load requested"));
});

// POST /api/driver-tracking/loads/:id/approve-request  { driverId }
const approveLoadRequest = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const {
    driverId,
    overrideAvailability = false,
    overrideCapacity = false,
  } = req.body as {
    driverId?: string;
    overrideAvailability?: boolean;
    overrideCapacity?: boolean;
  };

  if (!driverId) throw new ApiError(400, "Choose which driver's request you want to review, then try again.");

  let load = await Load.findOne({ _id: req.params.id, organizationId })
    // The approved requester's signature becomes the load's driverContract.
    .select("+driverRequests.signature.signatureDataUrl");
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (load.status !== "Posted" || load.assignedDriverId) {
    throw new ApiError(400, `Load ${load.loadNumber} can no longer be approved for a driver because it is ${load.status}${load.assignedDriverId ? " and already has a driver" : ""}. Refresh the request list.`);
  }

  const requests: any[] = (load as any).driverRequests ?? [];
  const approvedRequest = requests.find((r) => String(r.driverId) === driverId);
  if (!approvedRequest) {
    throw new ApiError(400, `That driver doesn't have a pending request for load ${load.loadNumber}. Refresh the request list.`);
  }
  const approvedSignature = approvedRequest.signature?.signatureDataUrl
    ? approvedRequest.signature
    : null;

  await assertDriverCanTakeNewWork(driverId, organizationId, "approve");
  await assertDriverLoadCompatibility({
    driverId,
    organizationId,
    load,
    actor: "dispatcher",
    overrides: { overrideAvailability, overrideCapacity },
  });

  const validatedLoad = load;
  const requestingDriver: any = await User.findOne({
    _id: driverId,
    role: "driver",
  })
    .select("_id name")
    .lean();
  const requestingDriverName =
    String(requestingDriver?.name || "Driver").trim() || "Driver";
  const approvingDispatcherId = user._id.toString();
  const approvingDispatcherName =
    String(user.name || "Dispatch").trim() || "Dispatch";

  // Every other requester gets the same explicit Not Selected outcome that
  // direct assignment gives them. The revision guard below ensures this is
  // exactly the request list that gets cleared.
  const requestResolution = await buildPendingLoadRequestAssignmentConflict({
    load,
    selectedDriverId: driverId,
    selectedDriverName: requestingDriverName,
  });
  const notSelectedRequesterIds = requestResolution.pendingRequesters
    .map((requester) => requester.driverId)
    .filter((requesterId) => requesterId !== driverId);

  const approvalOutbox = [
    lifecycleSyncEvent(
      organizationId,
      [driverId, ...notSelectedRequesterIds],
      load._id.toString(),
    ),
    lifecycleUserNotificationEvent({
      userId: driverId,
      organizationId,
      type: "driver_request_approved",
      title: "Load Request Approved",
      message: `Your request for load ${load.loadNumber} was approved`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: `/driver/loads/${encodeURIComponent(load._id.toString())}`,
      },
    }),
    lifecycleDispatchChatEvent({
      organizationId,
      dispatcherId: approvingDispatcherId,
      driverId,
      eventType: "driver_load_request_approved",
      title: "Load Request Approved",
      message: `${approvingDispatcherName} approved ${requestingDriverName}'s request and assigned load ${load.loadNumber}.`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        action: "request_approved_assigned",
        actorId: approvingDispatcherId,
        actorName: approvingDispatcherName,
        actorRole: "dispatcher",
        driverId,
        driverName: requestingDriverName,
        dispatcherId: approvingDispatcherId,
        dispatcherName: approvingDispatcherName,
        unreadForParticipantIds: [
          approvingDispatcherId,
          driverId,
        ],
        audienceMessages: {
          dispatcher: `You approved ${requestingDriverName}'s request and assigned load ${load.loadNumber} to ${requestingDriverName}.`,
          driver: `${approvingDispatcherName} approved your request and assigned load ${load.loadNumber} to you.`,
        },
      },
    }),
    ...buildRequestNotSelectedOutboxEvents({
      organizationId,
      load,
      dispatcherId: approvingDispatcherId,
      dispatcherName: approvingDispatcherName,
      selectedDriverId: driverId,
      selectedDriverName: requestingDriverName,
      pendingRequesters: requestResolution.pendingRequesters,
      creatorDispatcherId: requestResolution.creatorDispatcherId,
      creatorDispatcherName: requestResolution.creatorDispatcherName ?? "Dispatch",
    }),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_assigned",
      title: "Driver Request Approved",
      description: notSelectedRequesterIds.length
        ? `Approved driver request for load ${load.loadNumber} and resolved ${notSelectedRequesterIds.length} other pending request${notSelectedRequesterIds.length === 1 ? "" : "s"}`
        : `Approved driver request for load ${load.loadNumber}`,
      loadId: load._id.toString(),
      metadata: { driverId, notSelectedRequestCount: notSelectedRequesterIds.length },
    }),
  ];

  load = await withDriverCommitmentLock(driverId, async (lock) => {
    await assertDriverCanTakeNewWork(driverId, organizationId, "approve");
    await assertNoDriverCommitmentConflict({
      driverId,
      targetLoad: validatedLoad,
      excludeLoadId: validatedLoad._id.toString(),
      actor: "dispatcher",
    });

    await lock.ensureHeld();
    return updateLoadIfCurrent({
      load: validatedLoad,
      actorId: user._id.toString(),
      expected: {
        organizationId,
        status: "Posted",
        assignedDriverId: null,
        "driverRequests.driverId": driverId,
      },
      update: appendLoadLifecycleOutbox(
        {
          $set: {
            assignedDriverId: driverId,
            dispatchOwnerId: user._id,
            status: "Assigned",
            assignedAt: new Date(),
            driverRequests: [],
            assignmentMaterialFingerprint: getLoadAcceptanceMaterialVersion(validatedLoad),
            assignmentCompatibilityOverrides: {
              overrideAvailability: Boolean(overrideAvailability),
              overrideCapacity: Boolean(overrideCapacity),
            },
            ...(approvedSignature
              ? {
                  driverContract: {
                    agreedToTerms: true,
                    signedAt: approvedSignature.signedAt,
                    signatureDataUrl: approvedSignature.signatureDataUrl,
                    signerName: approvedSignature.signerName || requestingDriverName,
                  },
                }
              : {}),
          },
          $unset: {
            proofOfPickup: "",
            proofOfDelivery: "",
            // Legacy requests stored no per-request signature; clear the
            // load-level one rather than attribute another requester's.
            ...(approvedSignature ? {} : { driverContract: "" }),
            assignmentReconfirmedAt: "",
            assignmentReconfirmedBy: "",
          },
        },
        approvalOutbox,
      ),
      action: "approving the driver request",
    });
  });

  await flushLifecycleOutbox(load._id.toString());
  // Off the board now: other drivers' new-load alerts stop offering it.
  void markNewLoadAlertsUnavailable(load._id.toString(), driverId);

  return res.status(200).json(new ApiResponse(200, load, "Request approved"));
});

// POST /api/driver-tracking/loads/:id/reject-request  { driverId }
const rejectLoadRequest = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const dispatcher = getUser(req);
  const organizationId = req.orgId as string;
  const { driverId } = req.body as { driverId?: string };

  if (!driverId) throw new ApiError(400, "Choose which driver's request you want to review, then try again.");

  let load = await Load.findOne({ _id: req.params.id, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  const rejectedDriver: any = mongoose.Types.ObjectId.isValid(String(driverId))
    ? await User.findOne({ _id: driverId, role: "driver" }).select("_id name").lean()
    : null;
  const rejectedDriverName =
    String(rejectedDriver?.name || "Driver").trim() || "Driver";
  const rejectingDispatcherId = dispatcher._id.toString();
  const rejectingDispatcherName =
    String(dispatcher.name || "Dispatch").trim() || "Dispatch";

  // The decline, the driver's notice and the Dispatch Chat card are saved in
  // one write (outbox), so a crash can't lose the notice or the chat card.
  const rejectOutbox = [
    lifecycleSyncEvent(organizationId, [driverId], load._id.toString()),
    // The driver's normal Notification Center update, with the acting
    // dispatcher as explicit ownership metadata. It is never used as the
    // private-chat source.
    lifecycleUserNotificationEvent({
      userId: driverId,
      organizationId,
      type: "driver_request_rejected",
      title: "Load Request Declined",
      message: `Your request for load ${load.loadNumber} was declined`,
      metadata: {
        route: "/driver/available-loads",
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        driverId,
        dispatcherId: dispatcher._id.toString(),
        sentByUserId: dispatcher._id.toString(),
        sentByName: dispatcher.name || "Dispatch",
      },
    }),
    // A system card in the exact dispatcher↔driver thread (mirrors assignment),
    // so the decline never appears under another dispatcher's tab.
    lifecycleDispatchChatEvent({
      organizationId,
      dispatcherId: rejectingDispatcherId,
      driverId,
      eventType: "driver_load_request_rejected",
      title: "Load Request Declined",
      message: `${rejectingDispatcherName} declined ${rejectedDriverName}'s request for load ${load.loadNumber}.`,
      metadata: {
      loadId: load._id.toString(),
      loadNumber: load.loadNumber,
      action: "request_rejected",
      actorId: rejectingDispatcherId,
      actorName: rejectingDispatcherName,
      actorRole: "dispatcher",
      driverId,
      driverName: rejectedDriverName,
      dispatcherId: rejectingDispatcherId,
      dispatcherName: rejectingDispatcherName,
      unreadForParticipantIds: [
        rejectingDispatcherId,
        driverId,
      ],
      audienceMessages: {
        dispatcher: `You declined ${rejectedDriverName}'s request for load ${load.loadNumber}.`,
        driver: `${rejectingDispatcherName} declined your request for load ${load.loadNumber}.`,
      },
    },
    }),
  ];

  const updatedLoad = await Load.findOneAndUpdate(
    {
      _id: load._id,
      organizationId,
      status: "Posted",
      assignedDriverId: null,
      "driverRequests.driverId": driverId,
    },
    appendLoadLifecycleOutbox(
      { $pull: { driverRequests: { driverId } } },
      rejectOutbox,
    ) as any,
    { new: true, runValidators: true },
  );
  if (!updatedLoad) {
    throw new ApiError(
      409,
      `This driver's request for load ${load.loadNumber} is no longer pending. It may already have been approved or declined. Refresh the request list.`,
    );
  }
  load = updatedLoad;

  await flushLifecycleOutbox(load._id.toString());

  return res.status(200).json(new ApiResponse(200, load, "Request rejected"));
});


// ─── Pending Load Requests (dispatcher view) ─────────────────────────────────
// GET /api/driver-tracking/load-requests

const getPendingLoadRequests = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const organizationId = req.orgId as string;

  const loads = await Load.find({
    organizationId,
    assignedDriverId: null,
    status: "Posted",
    "driverRequests.0": { $exists: true },
  })
    .select("loadNumber pickupLocation deliveryLocation vehicles trailerType dates pricing driverRequests")
    .lean();

  const driverIds: string[] = [
    ...new Set<string>(
      loads.flatMap((load: any) =>
        (load.driverRequests ?? []).map((request: any) => String(request.driverId)),
      ),
    ),
  ];

  // Drivers are a shared platform-wide pool — not restricted to this org.
  // P1 #14: pending requests are still pre-assignment, so this endpoint must
  // not fetch or use exact DriverLocation coordinates for compatibility. The
  // dispatch origins give only a rounded distance (driverDispatchProximity).
  const [drivers, profiles, eligibilityPairs, dispatchOriginByDriverId] = await Promise.all([
    User.find({
      _id: { $in: driverIds },
      role: "driver",
    })
      .select("name email avatar")
      .lean(),
    DriverProfile.find({ userId: { $in: driverIds } }).lean(),
    Promise.all(
      driverIds.map(async (driverId) => [
        driverId,
        await getDriverWorkEligibility(driverId, organizationId),
      ] as const),
    ),
    getDispatchProximityOrigins(driverIds),
  ]);

  const driverById = new Map(drivers.map((driver: any) => [String(driver._id), driver]));
  const profileById = new Map(profiles.map((profile: any) => [String(profile.userId), profile]));
  const eligibilityById = new Map<string, any>(eligibilityPairs as any);

  const requestRows = loads.flatMap((load: any) =>
    (load.driverRequests ?? []).map((request: any) => ({ load, request })),
  );

  const requests = await Promise.all(
    requestRows.map(async ({ load, request }: any) => {
      const driverId = String(request.driverId);
      const driver: any = driverById.get(driverId);
      const profile: any = profileById.get(driverId) ?? null;
      const eligibility = eligibilityById.get(driverId);
      return {
        id: `${load._id}:${request.driverId}`,
        loadId: String(load._id),
        loadNumber: load.loadNumber,
        trackingNumber: load.loadNumber,
        driverId: String(request.driverId),
        driverName: driver?.name ?? "Unknown Driver",
        driverEmail: driver?.email ?? "",
        driverAvatar: driver?.avatar ?? null,
        requestedAt: request.requestedAt,
        note: request.note ?? "",
        origin: [load.pickupLocation?.city, load.pickupLocation?.state].filter(Boolean).join(", "),
        destination: [load.deliveryLocation?.city, load.deliveryLocation?.state].filter(Boolean).join(", "),
        vehicleCount: Array.isArray(load.vehicles) ? load.vehicles.length : 0,
        trailerType: load.trailerType ?? null,
        trailerTypeRequired: load.trailerType ?? null,
        requestedPickupDate:
          load.dates?.firstAvailable ?? load.dates?.pickupDeadline ?? null,
        carrierPayAmount: load.pricing?.carrierPayAmount ?? null,
        compatibility: await evaluateDriverLoadCompatibilityWithRecommendations(
          profile,
          load,
          // P1 #14: a request does not create an active tracking relationship.
          // Compatibility may use profile/schedule/equipment data, but never
          // the driver's exact live GPS before assignment/acceptance.
          null,
          dispatchOriginByDriverId.get(driverId) ?? null,
        ),
        equipment: profile
          ? {
              trailerType: profile.trailerType ?? undefined,
              maxVehicleCapacity: profile.maxVehicleCapacity ?? undefined,
              operationalStatus: profile.operationalStatus ?? "active",
              isComplianceExpired: isComplianceExpiredAt(profile),
              truckMake: profile.truckMake ?? undefined,
              truckModel: profile.truckModel ?? undefined,
              profileCompletionScore: Number(profile.profileCompletionScore ?? 0),
            }
          : null,
        workEligible: eligibility?.eligible ?? true,
        workEligibilityReason: eligibility?.reason ?? null,
      };
    }),
  );

  requests.sort(
    (a: any, b: any) =>
      new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime(),
  );

  return res
    .status(200)
    .json(new ApiResponse(200, requests, "Pending load requests fetched"));
});

// ─── Dispatcher → Driver Alert ───────────────────────────────────────────────
// The alert system keeps the existing exact dispatcher↔driver authorization
// boundary while allowing reusable, load-aware alert types. New clients send
// an alertType/priority/loadId contract; the old destination payload remains
// accepted during rolling deploys so cached clients do not break.

type DriverDispatchAlertResponse = "acknowledged" | "on_my_way" | "unable";
type DriverDispatchAlertPriority = "normal" | "important" | "urgent";
type DriverDispatchAlertMode = "quick_attention" | "operational" | "critical";
type DriverDispatchAlertSoundProfile = "none" | "attention" | "urgent";
type DriverDispatchQuickPreset =
  | "check_dispatch_chat"
  | "please_respond"
  | "contact_dispatch"
  | "custom";
type DriverDispatchAlertType =
  | "quick_attention"
  | "proceed_to_pickup"
  | "proceed_to_delivery"
  | "route_changed"
  | "pickup_instructions_updated"
  | "delivery_instructions_updated"
  | "schedule_changed"
  | "hold_position"
  | "resume_route"
  | "return_to_dealership"
  | "contact_dispatch"
  | "check_in"
  | "load_updated"
  | "load_cancelled"
  | "safety_warning"
  | "stop_do_not_proceed"
  | "custom";

type DriverDispatchAlertConfig = {
  label: string;
  mode: DriverDispatchAlertMode;
  requiresLoad: boolean;
  defaultPriority: DriverDispatchAlertPriority;
  allowedResponses: DriverDispatchAlertResponse[];
};

const DRIVER_DISPATCH_ALERT_CONFIG: Record<
  DriverDispatchAlertType,
  DriverDispatchAlertConfig
> = {
  quick_attention: {
    label: "Quick Attention",
    mode: "quick_attention",
    requiresLoad: false,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  proceed_to_pickup: {
    label: "Proceed to Pickup",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "on_my_way", "unable"],
  },
  proceed_to_delivery: {
    label: "Proceed to Delivery",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "on_my_way", "unable"],
  },
  route_changed: {
    label: "Route / Destination Changed",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  pickup_instructions_updated: {
    label: "Pickup Instructions Updated",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  delivery_instructions_updated: {
    label: "Delivery Instructions Updated",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  schedule_changed: {
    label: "Schedule Changed",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  hold_position: {
    label: "Hold Position",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  resume_route: {
    label: "Resume Route",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "on_my_way", "unable"],
  },
  return_to_dealership: {
    label: "Return to Dealership",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "on_my_way", "unable"],
  },
  contact_dispatch: {
    label: "Contact Dispatch",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "important",
    allowedResponses: ["acknowledged", "unable"],
  },
  check_in: {
    label: "Check In",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "normal",
    allowedResponses: ["acknowledged", "unable"],
  },
  load_updated: {
    label: "Load Updated",
    mode: "operational",
    requiresLoad: true,
    defaultPriority: "normal",
    allowedResponses: ["acknowledged", "unable"],
  },
  load_cancelled: {
    label: "Load Cancelled",
    mode: "critical",
    requiresLoad: true,
    defaultPriority: "urgent",
    allowedResponses: ["acknowledged"],
  },
  safety_warning: {
    label: "Safety Warning",
    mode: "critical",
    requiresLoad: false,
    defaultPriority: "urgent",
    allowedResponses: ["acknowledged"],
  },
  stop_do_not_proceed: {
    label: "Stop / Do Not Proceed",
    mode: "critical",
    requiresLoad: false,
    defaultPriority: "urgent",
    allowedResponses: ["acknowledged"],
  },
  custom: {
    label: "Custom Alert",
    mode: "operational",
    requiresLoad: false,
    defaultPriority: "normal",
    allowedResponses: ["acknowledged", "unable"],
  },
};

const DRIVER_DISPATCH_QUICK_PRESET_MESSAGES: Record<
  DriverDispatchQuickPreset,
  string
> = {
  check_dispatch_chat: "Dispatch needs your attention. Please check your Messages.",
  please_respond: "Dispatch needs your attention. Please respond when it is safe to do so.",
  contact_dispatch: "Please contact Dispatch when safely parked.",
  custom: "",
};

const DRIVER_DISPATCH_ALERT_LOAD_SELECT = [
  "_id",
  "loadNumber",
  "status",
  "pickupLocation",
  "deliveryLocation",
  "vehicles",
  "trailerType",
  "dates",
  "additionalInfo",
  "createdAt",
  "updatedAt",
].join(" ");

function alertContextText(value: unknown, maxLength: number) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function sanitizeDriverAlertLocation(location: any) {
  if (!location) return null;
  return {
    name: alertContextText(location.name, 160),
    address: alertContextText(location.address, 300),
    city: alertContextText(location.city, 100),
    state: alertContextText(location.state, 80),
    zip: alertContextText(location.zip, 20),
    country: alertContextText(location.country, 80),
    contactName: alertContextText(location.contactName, 160),
    phone: alertContextText(location.phone, 50),
    phoneExt: alertContextText(location.phoneExt, 20),
    email: alertContextText(location.email, 200),
    locationType: location.locationType ?? null,
    notes: alertContextText(location.notes, 1000),
  };
}

function sanitizeDriverAlertVehicle(vehicle: any) {
  return {
    year: vehicle?.year ?? null,
    make: alertContextText(vehicle?.make, 100),
    model: alertContextText(vehicle?.model, 100),
    color: alertContextText(vehicle?.color, 60),
    vin: alertContextText(vehicle?.vin, 64),
    condition: vehicle?.condition ?? null,
  };
}

function buildDriverAlertLoadContext(load: any) {
  if (!load) return null;
  return {
    id: String(load._id),
    loadNumber: String(load.loadNumber ?? "").trim(),
    status: String(load.status ?? "").trim(),
    trailerType: String(load.trailerType ?? "").trim(),
    pickup: sanitizeDriverAlertLocation(load.pickupLocation),
    delivery: sanitizeDriverAlertLocation(load.deliveryLocation),
    vehicles: Array.isArray(load.vehicles)
      ? load.vehicles.map(sanitizeDriverAlertVehicle)
      : [],
    dates: load.dates
      ? {
          firstAvailable: load.dates.firstAvailable ?? null,
          pickupDeadline: load.dates.pickupDeadline ?? null,
          deliveryDeadline: load.dates.deliveryDeadline ?? null,
          notes: alertContextText(load.dates.notes, 1000),
        }
      : null,
    // Intentionally omit pricing, internal staff notes, assignment ownership,
    // signatures, compatibility overrides, and other non-operational fields.
    additionalInfo: load.additionalInfo
      ? {
          instructions: alertContextText(load.additionalInfo.instructions, 2000),
          referenceNumber: alertContextText(load.additionalInfo.referenceNumber, 160),
        }
      : null,
  };
}

function driverAlertLocationLabel(location: any) {
  if (!location) return "";
  const named = String(location.name ?? "").trim();
  if (named) return named;
  return [location.city, location.state].filter(Boolean).join(", ");
}

function driverAlertLocationAddress(location: any) {
  if (!location) return "";
  const cityStateZip = [
    [location.city, location.state].filter(Boolean).join(", "),
    location.zip,
  ]
    .filter(Boolean)
    .join(" ");
  return [location.address, cityStateZip].filter(Boolean).join(", ");
}

function resolveDriverAlertDestination(
  alertType: DriverDispatchAlertType,
  loadContext: any,
  alertLabel: string,
) {
  const pickup = loadContext?.pickup;
  const delivery = loadContext?.delivery;

  if (
    alertType === "proceed_to_pickup" ||
    alertType === "pickup_instructions_updated"
  ) {
    return {
      destinationName: driverAlertLocationLabel(pickup) || "Pickup",
      address: driverAlertLocationAddress(pickup),
    };
  }

  if (
    alertType === "proceed_to_delivery" ||
    alertType === "delivery_instructions_updated" ||
    alertType === "route_changed"
  ) {
    return {
      destinationName: driverAlertLocationLabel(delivery) || "Delivery",
      address: driverAlertLocationAddress(delivery),
    };
  }

  if (alertType === "quick_attention") {
    return {
      destinationName: "Attention Request",
      address: "No destination — attention only.",
    };
  }

  return {
    destinationName: alertLabel,
    address: loadContext
      ? "See the related load context and dispatch instruction."
      : "No destination required for this alert.",
  };
}

function buildDriverDispatchAlertMessage(params: {
  alertType: DriverDispatchAlertType;
  alertLabel: string;
  loadNumber?: string;
  quickPreset?: DriverDispatchQuickPreset;
  dispatcherMessage: string;
}) {
  const {
    alertType,
    alertLabel,
    loadNumber,
    quickPreset,
    dispatcherMessage,
  } = params;

  if (alertType === "quick_attention") {
    const preset =
      DRIVER_DISPATCH_QUICK_PRESET_MESSAGES[
        quickPreset ?? "check_dispatch_chat"
      ];
    if (quickPreset === "custom") return dispatcherMessage;
    return dispatcherMessage ? `${preset} ${dispatcherMessage}` : preset;
  }

  const loadSuffix = loadNumber ? ` for Load ${loadNumber}` : "";
  const defaults: Record<DriverDispatchAlertType, string> = {
    quick_attention: "Dispatch needs your attention.",
    proceed_to_pickup: `Please proceed to pickup${loadSuffix}.`,
    proceed_to_delivery: `Please proceed to delivery${loadSuffix}.`,
    route_changed: `The route or destination has changed${loadSuffix}. Review the updated load details before continuing.`,
    pickup_instructions_updated: `Pickup instructions were updated${loadSuffix}. Review the current pickup details before continuing.`,
    delivery_instructions_updated: `Delivery instructions were updated${loadSuffix}. Review the current delivery details before continuing.`,
    schedule_changed: `The schedule changed${loadSuffix}. Review the current pickup and delivery dates before continuing.`,
    hold_position: `Hold position and wait for further instructions${loadSuffix}.`,
    resume_route: `You may resume the route${loadSuffix}.`,
    return_to_dealership: `Please return to the dealership${loadSuffix}.`,
    contact_dispatch: "Please contact Dispatch when safely parked.",
    check_in: "Please check in with Dispatch when it is safe to do so.",
    load_updated: `Load details were updated${loadSuffix}. Please review the current information.`,
    load_cancelled: `Stop work on the cancelled load${loadSuffix} and wait for Dispatch instructions.`,
    safety_warning: `Safety warning${loadSuffix}. Review this alert before continuing.`,
    stop_do_not_proceed: `Stop and do not proceed${loadSuffix} until Dispatch gives further instructions.`,
    custom: `${alertLabel}${loadSuffix}.`,
  };

  const base = defaults[alertType];
  return dispatcherMessage ? `${base} ${dispatcherMessage}` : base;
}

function resolveDriverAlertPriority(
  config: DriverDispatchAlertConfig,
  requestedPriority: unknown,
): DriverDispatchAlertPriority {
  if (config.mode === "critical") return "urgent";
  if (config.mode === "quick_attention") return "important";
  return requestedPriority === "normal" ||
    requestedPriority === "important" ||
    requestedPriority === "urgent"
    ? requestedPriority
    : config.defaultPriority;
}

function resolveDriverAlertSoundProfile(
  config: DriverDispatchAlertConfig,
  priority: DriverDispatchAlertPriority,
): DriverDispatchAlertSoundProfile {
  if (config.mode === "quick_attention") return "attention";
  return priority === "urgent" ? "urgent" : "none";
}

// GET /api/driver-tracking/drivers/:driverId/alert-context
const getDriverAlertContext = asyncHandler(
  async (req: ExpressRequest, res: ExpressResponse) => {
    const sender = getUser(req);
    const organizationId = req.orgId as string;
    const driverId = String(req.params.driverId || "").trim();

    if (!organizationId) {
      throw new ApiError(403, SELECT_ORGANIZATION);
    }
    if (!mongoose.Types.ObjectId.isValid(driverId)) {
      throw new ApiError(404, "This driver can't receive alerts from your organization right now. They may not have an active load with you, or their account is inactive.");
    }

    const [driver, loads] = await Promise.all([
      User.findOne({
        _id: driverId,
        role: "driver",
        isActive: true,
      })
        .select("_id name")
        .lean(),
      Load.find({
        organizationId,
        assignedDriverId: driverId,
        dispatchOwnerId: sender._id,
        status: { $in: DRIVER_ACTIVE_LOAD_STATUSES },
      })
        .select(DRIVER_DISPATCH_ALERT_LOAD_SELECT)
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean(),
    ]);

    // Match sendDriverAlert's indistinguishable failure behavior. The endpoint
    // never confirms a platform-wide driver unless this dispatcher currently
    // owns an active operational relationship with them.
    if (!driver || loads.length === 0) {
      throw new ApiError(404, "This driver can't receive alerts from your organization right now. They may not have an active load with you, or their account is inactive.");
    }

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          driver: {
            id: String(driver._id),
            name: driver.name || "Driver",
          },
          loads: loads.map(buildDriverAlertLoadContext),
        },
        "Driver alert context fetched",
      ),
    );
  },
);

// POST /api/driver-tracking/drivers/:driverId/alert
const sendDriverAlert = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const sender = getUser(req);
  const organizationId = req.orgId as string;
  const driverId = String(req.params.driverId || "").trim();
  const body = (req.body ?? {}) as Record<string, any>;

  if (!organizationId) {
    throw new ApiError(403, SELECT_ORGANIZATION);
  }
  if (!mongoose.Types.ObjectId.isValid(driverId)) {
    throw new ApiError(404, "This driver can't receive alerts from your organization right now. They may not have an active load with you, or their account is inactive.");
  }

  const requestedAlertType = String(body.alertType ?? "").trim();
  const isNewAlertType = Object.prototype.hasOwnProperty.call(
    DRIVER_DISPATCH_ALERT_CONFIG,
    requestedAlertType,
  );
  const isLegacyDestinationAlert =
    !requestedAlertType &&
    typeof body.destinationName === "string" &&
    typeof body.destinationType === "string";

  if (!isNewAlertType && !isLegacyDestinationAlert) {
    throw new ApiError(400, "Choose an alert type, then send the alert again.");
  }

  const cleanMessage = String(body.message ?? "").trim().slice(0, 500);
  const requestedLoadId = String(body.loadId ?? "").trim();

  let alertType: DriverDispatchAlertType | "legacy_destination";
  let alertLabel: string;
  let alertMode: DriverDispatchAlertMode;
  let priority: DriverDispatchAlertPriority;
  let soundProfile: DriverDispatchAlertSoundProfile;
  let allowedResponses: DriverDispatchAlertResponse[];
  let quickPreset: DriverDispatchQuickPreset | undefined;
  let config: DriverDispatchAlertConfig | null = null;

  if (isLegacyDestinationAlert) {
    const allowedDestinationTypes = ["site", "carshop", "specific-shop"];
    if (!allowedDestinationTypes.includes(String(body.destinationType))) {
      throw new ApiError(400, "Choose where the driver should go, then send the alert again.");
    }
    if (!String(body.destinationName ?? "").trim()) {
      throw new ApiError(400, "Enter the destination name, then send the alert again.");
    }

    alertType = "legacy_destination";
    alertLabel = "Dispatch Alert";
    alertMode = "critical";
    priority = "urgent";
    soundProfile = "urgent";
    allowedResponses = ["acknowledged", "on_my_way", "unable"];
  } else {
    alertType = requestedAlertType as DriverDispatchAlertType;
    config = DRIVER_DISPATCH_ALERT_CONFIG[alertType];
    alertLabel = config.label;
    alertMode = config.mode;
    priority = resolveDriverAlertPriority(config, body.priority);
    soundProfile = resolveDriverAlertSoundProfile(config, priority);
    allowedResponses = [...config.allowedResponses];

    if (config.requiresLoad && !requestedLoadId) {
      throw new ApiError(400, "Choose the load this alert is about, then send it again.");
    }
    if (requestedLoadId && !mongoose.Types.ObjectId.isValid(requestedLoadId)) {
      throw new ApiError(400, "The selected load can't be used for this alert. Choose one of the driver's current loads.");
    }

    if (alertType === "quick_attention") {
      const rawPreset = String(body.quickPreset ?? "check_dispatch_chat").trim();
      const allowedQuickPresets: DriverDispatchQuickPreset[] = [
        "check_dispatch_chat",
        "please_respond",
        "contact_dispatch",
        "custom",
      ];
      quickPreset = allowedQuickPresets.includes(rawPreset as DriverDispatchQuickPreset)
        ? (rawPreset as DriverDispatchQuickPreset)
        : "check_dispatch_chat";
      if (quickPreset === "custom" && !cleanMessage) {
        throw new ApiError(400, "Enter a message for the custom Quick Attention alert");
      }
    }

    if (alertType === "custom" && !cleanMessage) {
      throw new ApiError(400, "Enter a message for the custom alert");
    }
  }

  // Shared-driver-safe authorization. A global driver id or an old chat thread
  // is never sufficient. For a load-specific alert the exact selected load
  // must belong to this organization, driver, responsible dispatcher, and an
  // active status. For a general/quick alert, the latest matching active load
  // is used only as authorization proof and is not silently attached as alert
  // context unless the client explicitly selected it.
  const relationshipQuery: Record<string, any> = {
    organizationId,
    assignedDriverId: driverId,
    dispatchOwnerId: sender._id,
    status: { $in: DRIVER_ACTIVE_LOAD_STATUSES },
  };
  if (requestedLoadId) relationshipQuery._id = requestedLoadId;

  const [driver, alertRelationship] = await Promise.all([
    User.findOne({
      _id: driverId,
      role: "driver",
      isActive: true,
    })
      .select("name email")
      .lean(),
    Load.findOne(relationshipQuery)
      .select(DRIVER_DISPATCH_ALERT_LOAD_SELECT)
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean(),
  ]);

  if (!driver || !alertRelationship) {
    throw new ApiError(404, "This driver can't receive alerts from your organization right now. They may not have an active load with you, or their account is inactive.");
  }

  // Optional id the dispatcher's app sets per alert: a retry of the same send
  // (for example after a timeout) returns the alert already sent instead of
  // alerting the driver a second time.
  const clientRequestId = parseClientRequestId(body.clientRequestId);
  if (clientRequestId) {
    const alreadySent = await Notification.findOne({
      userId: driverId,
      type: "driver_dispatch_alert",
      "metadata.sentByUserId": sender._id.toString(),
      "metadata.clientRequestId": clientRequestId,
    }).lean();
    if (alreadySent) {
      return res.status(200).json(new ApiResponse(200, alreadySent, "Driver alert already sent"));
    }
  }

  if (isLegacyDestinationAlert) {
    const cleanDestinationName = String(body.destinationName).trim().slice(0, 160);
    const cleanAddress = String(body.address ?? "").trim().slice(0, 300);
    const alertMessage = cleanMessage
      ? `${cleanMessage} Destination: ${cleanDestinationName}.`
      : `Please proceed to ${cleanDestinationName}.`;

    const notification: any = await notificationService.createNotification({
      userId: driverId,
      organizationId,
      type: "driver_dispatch_alert",
      title: alertLabel,
      message: alertMessage,
      metadata: {
        alertSchemaVersion: 1,
        alertType,
        alertLabel,
        alertMode,
        priority,
        soundProfile,
        allowedResponses,
        driverId,
        driverName: driver.name,
        loadId: String(alertRelationship._id),
        loadNumber: alertRelationship.loadNumber,
        loadStatus: alertRelationship.status,
        dispatchOwnerId: sender._id.toString(),
        destinationType: body.destinationType,
        destinationName: cleanDestinationName,
        address: cleanAddress,
        dispatcherMessage: cleanMessage,
        sentByUserId: sender._id.toString(),
        sentByName: sender.name,
        ...(clientRequestId ? { clientRequestId } : {}),
        response: "pending",
        playSound: true,
        soundFile: "/sounds/warning_sound.wav",
        route: "/driver/notifications",
        pushSource: "Driver Tracker",
      },
    });

    if (!notification) {
      throw new ApiError(409, "This driver has turned off Driver Tracker notifications, so the alert can't be delivered. Message them in Dispatch Chat instead.");
    }

    await persistDriverDispatchAlertInChat({
      notification,
      sender,
      organizationId,
      driverId,
      driverName: driver.name,
    });

    emitDriverDispatchAlertRealtime({
      notification,
      sender,
      driverId,
      driverName: driver.name,
    });

    return res.status(201).json(
      new ApiResponse(201, notification, "Driver alert sent"),
    );
  }

  const selectedLoad = requestedLoadId ? alertRelationship : null;
  const loadContext = buildDriverAlertLoadContext(selectedLoad);
  const loadNumber = loadContext?.loadNumber || undefined;
  const dispatcherMessage = cleanMessage;
  const { destinationName, address } = resolveDriverAlertDestination(
    alertType as DriverDispatchAlertType,
    loadContext,
    alertLabel,
  );
  const alertMessage = buildDriverDispatchAlertMessage({
    alertType: alertType as DriverDispatchAlertType,
    alertLabel,
    loadNumber,
    quickPreset,
    dispatcherMessage,
  });

  const notification: any = await notificationService.createNotification({
    userId: driverId,
    organizationId,
    type: "driver_dispatch_alert",
    title: alertLabel,
    message: alertMessage,
    metadata: {
      alertSchemaVersion: 2,
      alertType,
      alertLabel,
      alertMode,
      priority,
      soundProfile,
      allowedResponses,
      quickPreset: quickPreset ?? null,
      driverId,
      driverName: driver.name,
      ...(loadContext
        ? {
            loadId: loadContext.id,
            loadNumber: loadContext.loadNumber,
            loadStatus: loadContext.status,
            loadContext,
          }
        : {}),
      // Keep these compatibility fields populated because the existing private
      // Dispatch Chat card and older notification UI understand them. They are
      // derived only from authoritative server data, never client-posted route
      // details in schema v2.
      destinationName,
      address,
      // The current Dispatch Chat SystemEventCard renders this field for
      // driver_dispatch_alert rows. Store the complete resolved instruction so
      // preset Quick Attention and no-extra-message operational alerts remain
      // meaningful in both dispatcher and driver chats during rollout.
      dispatcherMessage: alertMessage,
      dispatchOwnerId: sender._id.toString(),
      sentByUserId: sender._id.toString(),
      sentByName: sender.name,
      ...(clientRequestId ? { clientRequestId } : {}),
      response: "pending",
      playSound: soundProfile === "urgent",
      soundFile:
        soundProfile === "attention"
          ? "/sounds/ElevenLabs.wav"
          : soundProfile === "urgent"
            ? "/sounds/warning_sound.wav"
            : undefined,
      route: "/driver/notifications",
      pushSource: "Driver Tracker",
    },
  });

  if (!notification) {
    throw new ApiError(409, "This driver has turned off Driver Tracker notifications, so the alert can't be delivered. Message them in Dispatch Chat instead.");
  }

  await persistDriverDispatchAlertInChat({
    notification,
    sender,
    organizationId,
    driverId,
    driverName: driver.name,
  });

  emitDriverDispatchAlertRealtime({
    notification,
    sender,
    driverId,
    driverName: driver.name,
  });

  return res
    .status(201)
    .json(new ApiResponse(201, notification, "Driver alert sent"));
});

// Keep private-chat persistence non-fatal after the authoritative notification
// is created. Retrying the HTTP request because chat storage briefly failed
// would otherwise risk delivering the driver the same safety alert twice.
async function persistDriverDispatchAlertInChat(params: {
  notification: any;
  sender: IUser;
  organizationId: string;
  driverId: string;
  driverName?: string;
}) {
  const { notification, sender, organizationId, driverId } = params;

  try {
    const thread: any = await ensureDispatchChatThread({
      organizationId,
      dispatcherId: sender._id,
      driverId,
    });

    const chatAlert: any = await DispatchChatMessage.create({
      organizationId,
      threadId: thread._id,
      dispatcherId: sender._id,
      driverId,
      senderId: sender._id,
      senderRole: "dispatcher",
      messageType: "system",
      systemEvent: {
        type: "driver_dispatch_alert",
        title: notification.title,
        message: notification.message,
        metadata: {
          ...(notification.metadata ?? {}),
          alertId: notification._id.toString(),
        },
      },
      content: notification.message,
      attachments: [],
      // Sender has already seen the action. The driver receives this exact
      // private chat row as unread.
      readBy: [sender._id],
    });

    await touchDispatchChatThread({
      threadId: thread._id,
      senderId: sender._id,
      messageType: "system",
      content: notification.message,
      fallbackPreview: notification.title || "Dispatch Alert",
      at: chatAlert.createdAt,
    });

    emitToDispatchChatThreadParticipants(
      thread,
      "dispatch-chat:message",
      {
        id: String(chatAlert._id),
        threadId: String(thread._id),
        dispatcherId: sender._id.toString(),
        driverId,
        sender: {
          id: sender._id.toString(),
          name: sender.name || "Dispatcher",
          email: sender.email || "",
          role: sender.role,
        },
        senderRole: "dispatcher" as const,
        messageType: "system" as const,
        systemEvent: chatAlert.systemEvent,
        content: notification.message,
        attachments: [],
        readBy: [sender._id.toString()],
        createdAt: chatAlert.createdAt,
        updatedAt: chatAlert.updatedAt,
      },
    );
  } catch (err) {
    logger.error(
      { err, driverId, dispatcherId: sender._id.toString() },
      "Non-fatal: failed to persist Dispatch Alert into private Dispatch Chat",
    );
  }
}

function emitDriverDispatchAlertRealtime(params: {
  notification: any;
  sender: IUser;
  driverId: string;
  driverName?: string;
}) {
  const { notification, sender, driverId, driverName } = params;
  const payload = {
    alertId: notification._id.toString(),
    title: notification.title,
    message: notification.message,
    metadata: notification.metadata,
    createdAt: notification.createdAt,
  };

  emitToUser(driverId, "driver:dispatch_alert", payload);
  emitToUser(sender._id.toString(), "driver:dispatch_alert_sent", {
    ...payload,
    driverId,
    driverName,
  });
}

// POST /api/driver-tracking/alerts/:alertId/respond
const respondToDriverAlert = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const { alertId } = req.params;
  const { response } = req.body as {
    response?: DriverDispatchAlertResponse;
  };

  const allowedResponses: DriverDispatchAlertResponse[] = [
    "acknowledged",
    "on_my_way",
    "unable",
  ];
  if (!response || !allowedResponses.includes(response)) {
    throw new ApiError(400, "Choose a response, then send it again.");
  }

  const alertGone = "This alert is no longer available. It may have expired or already been answered.";
  if (!mongoose.Types.ObjectId.isValid(String(alertId ?? ""))) {
    throw new ApiError(404, alertGone);
  }

  const existingAlert: any = await Notification.findOne({
    _id: alertId,
    userId: user._id,
    type: "driver_dispatch_alert",
  }).lean();

  if (!existingAlert) throw new ApiError(404, alertGone);

  const configuredResponses = Array.isArray(existingAlert.metadata?.allowedResponses)
    ? existingAlert.metadata.allowedResponses
        .map((value: unknown) => String(value))
        .filter((value: string) => allowedResponses.includes(value as DriverDispatchAlertResponse))
    : [];
  if (configuredResponses.length > 0 && !configuredResponses.includes(response)) {
    throw new ApiError(400, "That response isn't available for this alert. Choose one of the listed options.");
  }

  const labelFor = (value: unknown) =>
    value === "on_my_way"
      ? "On My Way"
      : value === "unable"
        ? "Unable to Respond"
        : "Acknowledged";

  // Only the first response counts, saved in one atomic step so two taps (or
  // two devices) can't overwrite each other.
  const organizationId = existingAlert.organizationId as string;
  const respondedAt = new Date();
  const notification: any = await Notification.findOneAndUpdate(
    {
      _id: alertId,
      userId: user._id,
      type: "driver_dispatch_alert",
      $or: [
        { "metadata.response": { $exists: false } },
        { "metadata.response": null },
        { "metadata.response": "pending" },
      ],
    },
    {
      $set: {
        "metadata.response": response,
        "metadata.respondedAt": respondedAt.toISOString(),
        "metadata.respondedByUserId": user._id.toString(),
        isRead: true,
      },
    },
    { new: true },
  ).lean();

  if (!notification) {
    const current: any = await Notification.findById(alertId).lean();
    const earlier = current?.metadata?.response;
    if (earlier === response) {
      // The same answer again (a double tap or a retry) is a success.
      return res.status(200).json(new ApiResponse(200, current, "Driver alert response already saved"));
    }
    throw new ApiError(
      409,
      `You already responded "${labelFor(earlier)}" to this alert. If something changed, message Dispatch in Messages.`,
    );
  }

  const responseLabel = labelFor(response);

  const alertLabel = String(
    notification.metadata?.alertLabel || notification.title || "Dispatch Alert",
  ).trim();
  const loadNumber = String(notification.metadata?.loadNumber || "").trim();
  const destinationName = String(
    notification.metadata?.destinationName || "",
  ).trim();
  const responseMessage = `${user.name || "Driver"} responded “${responseLabel}” to ${alertLabel}${
    loadNumber ? ` for Load ${loadNumber}` : ""
  }.`;

  const dispatcherId = String(notification.metadata?.sentByUserId || "").trim();

  // Never guess a private recipient. Legacy malformed records can still store
  // the driver's response, but chat/real-time feedback is sent only when the
  // original dispatcher is explicit and belongs to this organization.
  if (dispatcherId && mongoose.Types.ObjectId.isValid(dispatcherId)) {
    // The sender may be a member of this organization, a designated
    // Dispatcher for it from another organization, or a super admin.
    const dispatcher = await User.findOne({
      _id: dispatcherId,
      role: { $in: ["employee", "admin", "super_admin"] },
      $or: [
        { organizationId },
        { dispatcherOrganizationIds: organizationId },
        { role: "super_admin" },
      ],
    })
      .select("_id name email role")
      .lean();

    if (dispatcher) {
      try {
        const thread: any = await ensureDispatchChatThread({
          organizationId,
          dispatcherId,
          driverId: user._id,
        });

        const chatResponse: any = await DispatchChatMessage.create({
          organizationId,
          threadId: thread._id,
          dispatcherId,
          driverId: user._id,
          senderId: user._id,
          senderRole: "driver",
          messageType: "system",
          systemEvent: {
            type: "driver_dispatch_alert_response",
            title: `Driver Response: ${responseLabel}`,
            message: responseMessage,
            metadata: {
              alertId: notification._id.toString(),
              alertType: notification.metadata?.alertType ?? null,
              alertLabel,
              priority: notification.metadata?.priority ?? null,
              loadId: notification.metadata?.loadId ?? null,
              loadNumber: loadNumber || null,
              driverId: user._id.toString(),
              driverName: user.name,
              response,
              responseLabel,
              respondedAt: respondedAt.toISOString(),
              destinationName: destinationName || null,
              sentByUserId: dispatcherId,
              audienceMessages: {
                driver: `You responded “${responseLabel}” to ${alertLabel}${
                  loadNumber ? ` for Load ${loadNumber}` : ""
                }.`,
                dispatcher: responseMessage,
                threadDispatcher: responseMessage,
              },
            },
          },
          content: responseMessage,
          attachments: [],
          // Driver has already seen their own response; only the originating
          // dispatcher receives this exact private response row as unread.
          readBy: [user._id],
        });

        await touchDispatchChatThread({
          threadId: thread._id,
          senderId: user._id,
          messageType: "system",
          content: responseMessage,
          fallbackPreview: `Driver Response: ${responseLabel}`,
          at: chatResponse.createdAt,
        });

        emitToDispatchChatThreadParticipants(
          thread,
          "dispatch-chat:message",
          {
            id: String(chatResponse._id),
            threadId: String(thread._id),
            dispatcherId,
            driverId: user._id.toString(),
            sender: {
              id: user._id.toString(),
              name: user.name ?? "Driver",
              email: user.email ?? "",
              role: "driver",
            },
            senderRole: "driver" as const,
            messageType: "system" as const,
            systemEvent: chatResponse.systemEvent,
            content: responseMessage,
            attachments: [],
            readBy: [user._id.toString()],
            createdAt: chatResponse.createdAt,
            updatedAt: chatResponse.updatedAt,
          },
        );
      } catch (err) {
        logger.error(
          { err, alertId, driverId: user._id.toString(), dispatcherId },
          "Non-fatal: failed to persist driver alert response into private Dispatch Chat",
        );
      }

      emitToUser(dispatcherId, "driver:dispatch_alert_acknowledged", {
        alertId: notification._id.toString(),
        driverId: user._id.toString(),
        driverName: user.name,
        response,
        respondedAt: respondedAt.toISOString(),
        alertType: notification.metadata?.alertType,
        alertLabel,
        priority: notification.metadata?.priority,
        loadNumber: loadNumber || undefined,
        destinationName: destinationName || undefined,
        sentByUserId: dispatcherId,
      });
    }
  }

  emitToUser(user._id.toString(), "notification:updated", notification);

  return res
    .status(200)
    .json(new ApiResponse(200, notification, "Driver alert response saved"));
});

// ─── Driver status transitions ───────────────────────────────────────────────

const requireAssignedDriver = (load: any, userId: string) => {
  if (!load.assignedDriverId || load.assignedDriverId.toString() !== userId) {
    throw new ApiError(403, `Load ${load.loadNumber} is not assigned to you, so you can't update it. Refresh your loads.`);
  }
};

// A pending release request temporarily pauses forward lifecycle progression.
// The driver is still assigned to the load, but Dispatch must either resolve
// the request or the driver must explicitly cancel it before Accept/Pickup/
// Start Route can continue. Complete Delivery remains a deliberate terminal
// exception: the existing delivery flow closes a still-pending release request
// as delivery_completed after proof of delivery is submitted.
async function assertNoPendingReleaseRequestForProgression(
  load: any,
  driverId: string,
  actionLabel: string,
) {
  const pendingReleaseRequest = await LoadReleaseRequest.exists({
    loadId: load._id,
    driverId,
    status: "pending",
  });

  if (pendingReleaseRequest) {
    throw new ApiError(
      409,
      `Your release request for load ${load.loadNumber} is still waiting for Dispatch. Cancel the request or wait for Dispatch's decision before ${actionLabel}.`,
    );
  }
}

// POST /api/driver-tracking/loads/:id/reconfirm-assignment
// Dispatch revalidates the CURRENT Assigned-load material version after an edit
// (or repairs missing dispatcher ownership) without changing the assigned driver.
const reconfirmAssignment = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const reviewedMaterialVersion = String(
    (req.body as any)?.reviewedMaterialVersion ?? "",
  ).trim();

  if (!/^[a-f0-9]{64}$/i.test(reviewedMaterialVersion)) {
    throw new ApiError(
      400,
      "Your review screen is out of date. Reload the load details, review them again, and then confirm.",
    );
  }

  const load: any = await Load.findOne({ _id: req.params.id, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (load.status !== "Assigned") {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} is ${load.status}, so there is no assignment to reconfirm. Only Assigned loads that are waiting for the driver can be reconfirmed.`,
    );
  }
  if (!load.assignedDriverId) {
    throw new ApiError(409, `Load ${load.loadNumber} no longer has a driver, so there is nothing to reconfirm. Refresh Driver Tracker.`);
  }

  const effectiveRole = String((req as any).orgRole ?? user.role ?? "");
  const scopedOrganizations = (user as any)?.dispatcherOrganizationIds;
  const designatedDispatcher =
    user.role === "employee" &&
    Array.isArray(scopedOrganizations) &&
    scopedOrganizations.some((id: unknown) => String(id) === organizationId);
  const activeDispatchOwner = await findActiveDispatcherForLoad(
    load,
    String(load.dispatchOwnerId ?? ""),
  );
  const actorAsDispatcher = await findActiveDispatcherForLoad(
    load,
    user._id.toString(),
  );
  const responsibleDispatcher =
    String(activeDispatchOwner?._id ?? "") === user._id.toString();
  const adminOverride =
    user.role === "super_admin" ||
    ["admin", "super_admin"].includes(effectiveRole);

  if (!adminOverride && !responsibleDispatcher && !designatedDispatcher) {
    const { phrase, name } = await responsibleDispatcherPhrase(load);
    throw new ApiError(
      403,
      `You can't reconfirm load ${load.loadNumber}. Only ${phrase}, a designated dispatcher, or an organization admin can reconfirm this assignment. Ask ${name || "them"} or an admin to review it.`,
    );
  }

  // A reconfirmation should not silently transfer a healthy dispatch
  // relationship. Keep the current valid owner; repair ownership to the actor
  // only when the prior owner is missing/inactive/out of scope.
  const confirmedDispatchOwner = activeDispatchOwner ?? actorAsDispatcher;
  if (!confirmedDispatchOwner) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} has no active responsible dispatcher. Reconfirm it from an account with dispatcher access to this organization.`,
    );
  }

  const currentMaterialVersion = getLoadAcceptanceMaterialVersion(load);
  if (reviewedMaterialVersion !== currentMaterialVersion) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while you were reviewing it, so it was not reconfirmed. Reload the details and review the latest version before confirming.`,
      [
        {
          type: "load_assignment_review_stale",
          requiresFreshReview: true,
          loadId: load._id.toString(),
        },
      ],
    );
  }

  const overrides = assignmentCompatibilityOverrides(load);
  await assertDriverLoadCompatibility({
    driverId: load.assignedDriverId.toString(),
    organizationId,
    load,
    actor: "dispatcher",
    overrides: {
      overrideAvailability: overrides.overrideAvailability,
      overrideCapacity: overrides.overrideCapacity,
    },
  });

  const driverId = load.assignedDriverId.toString();
  const reconfirmedAt = new Date();
  const reconfirmOutbox = [
    lifecycleSyncEvent(organizationId, [driverId], load._id.toString()),
    lifecycleUserNotificationEvent({
      userId: driverId,
      organizationId,
      type: "general",
      title: "Assignment Reviewed by Dispatch",
      message: `Dispatch reviewed the current details for load ${load.loadNumber}. Review the latest load information before accepting.`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: `/driver/loads/${load._id.toString()}`,
        action: "assignment_reconfirmed",
      },
    }),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_assigned",
      title: "Assignment Reconfirmed",
      description: `Reconfirmed the current material terms for load ${load.loadNumber}`,
      loadId: load._id.toString(),
      metadata: { driverId, materialVersion: currentMaterialVersion },
    }),
  ];

  const updated = await updateLoadIfCurrent({
    load,
    actorId: user._id.toString(),
    expected: {
      organizationId,
      status: "Assigned",
      assignedDriverId: load.assignedDriverId,
    },
    update: appendLoadLifecycleOutbox(
      {
        $set: {
          dispatchOwnerId: confirmedDispatchOwner._id,
          assignmentMaterialFingerprint: currentMaterialVersion,
          assignmentReconfirmedAt: reconfirmedAt,
          assignmentReconfirmedBy: user._id,
        },
      },
      reconfirmOutbox,
    ),
    action: "reconfirming the assignment",
  });

  await flushLifecycleOutbox(updated._id.toString());

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        loadId: updated._id.toString(),
        acceptanceMaterialVersion: currentMaterialVersion,
        requiresDispatchReconfirmation: false,
        assignmentReconfirmedAt: reconfirmedAt,
      },
      "Assignment reconfirmed successfully",
    ),
  );
});

// POST /api/driver-tracking/loads/:id/accept  { signatureDataUrl, signerName }
const acceptLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const signature = parseDriverSignature(req.body);

  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  requireAssignedDriver(load, user._id.toString());
  // A repeat (double tap, or a retry after a lost response) is a success.
  if (load.status === "Accepted") {
    return res.status(200).json(new ApiResponse(200, load, "Load already accepted"));
  }
  if (load.status !== "Assigned") {
    throw new ApiError(400, `You can't accept load ${load.loadNumber} because it is ${load.status}. Only loads waiting for your acceptance can be accepted.`);
  }

  const pendingReleaseRequest = await LoadReleaseRequest.findOne({
    loadId: load._id,
    driverId: user._id,
    status: "pending",
  }).lean();
  if (pendingReleaseRequest) {
    throw new ApiError(
      409,
      `Your release request for load ${load.loadNumber} is still waiting for Dispatch. You can't accept the load until Dispatch decides on that request.`,
    );
  }

  await assertDriverCanTakeNewWork(
    user._id.toString(),
    organizationId,
    "accept",
  );

  const currentMaterialVersion = getLoadAcceptanceMaterialVersion(load);
  const assignmentMaterialFingerprint = String(
    (load as any).assignmentMaterialFingerprint ?? "",
  ).trim();

  if (
    assignmentMaterialFingerprint &&
    assignmentMaterialFingerprint !== currentMaterialVersion
  ) {
    throw new ApiError(
      409,
      `You can't accept load ${load.loadNumber} yet because Dispatch changed its route, vehicles, schedule, pay, or instructions after assigning it to you. Dispatch must reconfirm the assignment first; you can accept once they do.`,
      [
        {
          type: "load_assignment_material_changed",
          requiresDispatchReconfirmation: true,
          loadId: load._id.toString(),
        },
      ],
    );
  }

  // Backward-compatible safety for legacy Assigned rows created before P1 #5.
  // If no assignment fingerprint exists, a later Load update means we cannot
  // prove that the current material terms are the terms Dispatch validated.
  if (!assignmentMaterialFingerprint) {
    const assignedAtMs = (load as any).assignedAt
      ? new Date((load as any).assignedAt).getTime()
      : Number.NaN;
    const updatedAtMs = (load as any).updatedAt
      ? new Date((load as any).updatedAt).getTime()
      : Number.NaN;

    if (
      Number.isFinite(assignedAtMs) &&
      Number.isFinite(updatedAtMs) &&
      updatedAtMs > assignedAtMs + 2000
    ) {
      throw new ApiError(
        409,
        `You can't accept load ${load.loadNumber} yet because it was updated after it was assigned to you. Dispatch must reconfirm the assignment first; you can accept once they do.`,
        [
          {
            type: "legacy_load_assignment_changed",
            requiresDispatchReconfirmation: true,
            loadId: load._id.toString(),
          },
        ],
      );
    }
  }

  const reviewedMaterialVersion = String(
    (req.body as any)?.reviewedMaterialVersion ?? "",
  ).trim();

  if (
    reviewedMaterialVersion &&
    !/^[a-f0-9]{64}$/i.test(reviewedMaterialVersion)
  ) {
    throw new ApiError(400, "Your copy of this load is out of date. Refresh the load, review it again, and then sign.");
  }

  if (
    reviewedMaterialVersion &&
    reviewedMaterialVersion !== currentMaterialVersion
  ) {
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while you were reviewing it, so your signature was not saved. Review the latest route, vehicles, schedule, pay, and instructions, then sign again.`,
      [
        {
          type: "load_reviewed_material_version_mismatch",
          requiresFreshReview: true,
          loadId: load._id.toString(),
        },
      ],
    );
  }

  // Acceptance starts the exact dispatcher↔driver operational/GPS
  // relationship. Do not allow an Accepted load to exist without a valid,
  // active responsible dispatcher.
  const dispatchOwnership = await requireDispatchOwnerBeforeAcceptance(
    load,
    user._id.toString(),
  );
  const dispatchOwner = dispatchOwnership.dispatcher;
  const dispatchOwnerId = dispatchOwner._id;

  const storedOverrides = assignmentCompatibilityOverrides(load);
  await assertDriverLoadCompatibility({
    driverId: user._id.toString(),
    organizationId,
    load,
    actor: "dispatcher",
    overrides: {
      overrideAvailability: storedOverrides.overrideAvailability,
      overrideCapacity: storedOverrides.overrideCapacity,
    },
  });

  const acceptedAt = new Date();
  const acceptSet: Record<string, unknown> = {
    status: "Accepted",
    acceptedAt,
    driverContract: {
      agreedToTerms: true,
      signedAt: acceptedAt,
      signatureDataUrl: signature.signatureDataUrl,
      signerName: signature.signerName || user.name || "",
    },
  };
  acceptSet.dispatchOwnerId = dispatchOwnerId;

  const validatedLoad = load;

  const acceptCustomerEvents = await customerShipmentEvents(organizationId, load, "driver_accepted", {
    driverName: String(user.name ?? ""),
  });

  const acceptanceOutbox = [
    ...acceptCustomerEvents,
    lifecycleSyncEvent(
      organizationId,
      [user._id.toString()],
      load._id.toString(),
    ),
    lifecycleUserNotificationEvent({
      userId: dispatchOwner._id.toString(),
      organizationId,
      type: "load_accepted",
      title: "Load Accepted",
      message: `${user.name} accepted load ${load.loadNumber}. Live GPS sharing is now required for this load.`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        driverId: user._id.toString(),
        route: buildDriverTrackerLoadRoute(load._id, user._id, load.loadNumber),
      },
    }),
    lifecycleUserNotificationEvent({
      userId: user._id.toString(),
      organizationId,
      type: "general",
      title: "Location Sharing Required",
      message: `Load ${load.loadNumber} is accepted. Location sharing is now required until this load is delivered, released by Dispatch, cancelled, or reassigned. Only the dispatcher responsible for this load can view your live location${load.quoteId ? ", and from pickup until delivery the customer receiving the vehicle sees where you are on their shipment map" : ""}.${load.quoteId ? " If that customer follows the shipment in the customer portal, they can message you about it from now until 24 hours after delivery; reply from Messages (under Customers) or from the load." : ""}`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: "/driver",
        requiresLocationSharing: true,
      },
    }),
  ];

  load = await withDriverCommitmentLock(user._id.toString(), async (lock) => {
    await assertDriverCanTakeNewWork(
      user._id.toString(),
      organizationId,
      "accept",
    );
    await assertNoDriverCommitmentConflict({
      driverId: user._id.toString(),
      targetLoad: validatedLoad,
      excludeLoadId: validatedLoad._id.toString(),
      actor: "driver",
    });

    await lock.ensureHeld();
    return updateLoadIfCurrent({
      load: validatedLoad,
      actorId: user._id.toString(),
      expected: {
        organizationId,
        status: "Assigned",
        assignedDriverId: user._id,
        ...(dispatchOwnership.recoveredFromHistory
          ? {}
          : { dispatchOwnerId }),
      },
      update: appendLoadLifecycleOutbox(
        { $set: acceptSet },
        acceptanceOutbox,
      ),
      action: "accepting it",
    });
  });

  await flushLifecycleOutbox(load._id.toString());
  emailQuoteCustomerStep(organizationId, load, "driver_accepted", String(user.name ?? ""));

  // Compatibility warnings are derived informational notices rather than the
  // authoritative lifecycle event. Keep them best-effort; the durable outbox
  // above owns the acceptance/GPS-required notifications. Worked out after the
  // response: it can look up map locations, which the driver shouldn't wait on.
  const acceptedLoad = load;
  void (async () => {
    try {
      const profile = await DriverProfile.findOne({ userId: user._id }).lean();
      const compatibility = await evaluateDriverLoadCompatibilityWithRecommendations(
        profile,
        acceptedLoad,
        null,
      );
      const notices = compatibilityNoticeMessages(compatibility);
      if (notices.length) {
        await safeCreateNotificationLoose({
          userId: user._id.toString(),
          organizationId,
          type: "general",
          title: "Load Compatibility Notice",
          message: notices.join(" ").slice(0, 1200),
          metadata: {
            loadId: acceptedLoad._id.toString(),
            loadNumber: acceptedLoad.loadNumber,
            route: "/driver",
            compatibilityWarnings: compatibility.warnings,
          },
        });
      }
    } catch (err) {
      logger.error({ err }, "Non-fatal: driver acceptance notice failed");
    }
  })();

  return res.status(200).json(new ApiResponse(200, load, "Load accepted"));
});

// POST /api/driver-tracking/loads/:id/pickup
const markPickedUp = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  requireAssignedDriver(load, user._id.toString());
  // A repeat (double tap, or a retry after a lost response) is a success.
  if (load.status === "Picked Up") {
    return res.status(200).json(new ApiResponse(200, load, "Pickup already recorded"));
  }
  if (load.status !== "Accepted") {
    throw new ApiError(400, `You can't mark load ${load.loadNumber} as Picked Up because it is ${load.status}. ${load.status === "Assigned" ? "Accept the load first." : "Only accepted loads can be marked Picked Up."}`);
  }

  const pickupProof = (load as any).proofOfPickup;
  if (
    !pickupProof?.imageUrl ||
    String(pickupProof?.submittedBy ?? "") !== user._id.toString()
  ) {
    throw new ApiError(
      400,
      `Take and upload a pickup photo for load ${load.loadNumber} before marking it Picked Up.`,
    );
  }

  assertNoPendingLoadAmendments(load, user._id.toString());
  await assertNoPendingReleaseRequestForProgression(
    load,
    user._id.toString(),
    "recording pickup",
  );

  const pickupGpsFlag = await buildMissingGpsFlag(load, user, "picked_up");
  const pickupCustomerEvents = await customerShipmentEvents(organizationId, load, "picked_up", {
    driverName: String(user.name ?? ""),
  });
  const pickupOutbox = [
    ...(pickupGpsFlag ? [pickupGpsFlag.event] : []),
    ...pickupCustomerEvents,
    ...lifecycleInventoryStatusEvents(organizationId, load, "In Transit"),
    lifecycleSyncEvent(
      organizationId,
      [user._id.toString()],
      load._id.toString(),
    ),
    lifecycleAdminNotificationEvent({
      organizationId,
      type: "load_picked_up",
      title: "Vehicles Picked Up",
      message: `${user.name} picked up load ${load.loadNumber}`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        pickupProofSubmitted: true,
        route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
      },
      excludeUserId: user._id.toString(),
    }),
  ];

  load = await updateLoadIfCurrent({
    load,
    actorId: user._id.toString(),
    expected: {
      organizationId,
      status: "Accepted",
      assignedDriverId: user._id,
      "proofOfPickup.imageUrl": { $exists: true, $ne: "" },
      "proofOfPickup.submittedBy": user._id,
    },
    update: appendLoadLifecycleOutbox(
      withGpsGap({
        $set: {
          status: "Picked Up",
          pickedUpAt: new Date(),
        },
      }, pickupGpsFlag),
      pickupOutbox,
    ),
    action: "recording pickup",
  });

  await flushLifecycleOutbox(load._id.toString());
  emailQuoteCustomerStep(organizationId, load, "picked_up", String(user.name ?? ""));

  return res.status(200).json(new ApiResponse(200, load, "Pickup recorded"));
});

// POST /api/driver-tracking/loads/:id/start-route
const startRoute = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  requireAssignedDriver(load, user._id.toString());
  // A repeat (double tap, or a retry after a lost response) is a success.
  if (load.status === "In-Transit") {
    return res.status(200).json(new ApiResponse(200, load, "Route already started"));
  }
  if (load.status !== "Picked Up") {
    throw new ApiError(400, `You can't start the route for load ${load.loadNumber} because it is ${load.status}. ${load.status === "Accepted" ? "Mark it Picked Up first." : "Only picked-up loads can start their route."}`);
  }

  assertNoPendingLoadAmendments(load, user._id.toString());
  await assertNoPendingReleaseRequestForProgression(
    load,
    user._id.toString(),
    "starting the route",
  );

  const routeGpsFlag = await buildMissingGpsFlag(load, user, "in_transit");
  const routeCustomerEvents = await customerShipmentEvents(organizationId, load, "on_the_way");
  const routeOutbox = [
    ...(routeGpsFlag ? [routeGpsFlag.event] : []),
    ...routeCustomerEvents,
    lifecycleSyncEvent(
      organizationId,
      [user._id.toString()],
      load._id.toString(),
    ),
    lifecycleAdminNotificationEvent({
      organizationId,
      type: "load_in_transit",
      title: "Load In Transit",
      message: `${user.name} started the route for load ${load.loadNumber}`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
      },
      excludeUserId: user._id.toString(),
    }),
  ];

  load = await updateLoadIfCurrent({
    load,
    actorId: user._id.toString(),
    expected: {
      organizationId,
      status: "Picked Up",
      assignedDriverId: user._id,
    },
    update: appendLoadLifecycleOutbox(
      withGpsGap({
        $set: {
          status: "In-Transit",
          inTransitAt: new Date(),
        },
      }, routeGpsFlag),
      routeOutbox,
    ),
    action: "starting the route",
  });

  // Only the activity changes: starting the route is not a new GPS reading,
  // so the last position must not start looking fresh again.
  await DriverLocation.findOneAndUpdate(
    { userId: user._id },
    { $set: { status: "on-route" } },
  );

  await flushLifecycleOutbox(load._id.toString());
  emailQuoteCustomerStep(organizationId, load, "on_the_way");

  return res.status(200).json(new ApiResponse(200, load, "Route started"));
});

// Which load statuses each "I've arrived" stop applies to.
const ARRIVAL_STOP_STATUSES: Record<"pickup" | "delivery", readonly string[]> = {
  pickup: ["Accepted"],
  delivery: ["Picked Up", "In-Transit"],
};

// POST /api/driver-tracking/loads/:id/arrive   { stop: "pickup" | "delivery" }
// The driver tells Dispatch they've arrived at the pickup or the delivery. The
// time is kept (with the driver) so Dispatch can see how long the driver
// waited there before pickup or delivery. It doesn't change the load status.
const markArrived = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const stop: unknown = req.body?.stop;
  if (stop !== "pickup" && stop !== "delivery") {
    throw new ApiError(400, "Choose whether you've arrived at the pickup or the delivery.");
  }

  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  requireAssignedDriver(load, user._id.toString());

  // A repeat (double tap, or a retry after a lost response) is a success.
  const existing = (load as any).arrivals?.[stop];
  if (existing?.at && String(existing.driverId ?? "") === user._id.toString()) {
    return res
      .status(200)
      .json(new ApiResponse(200, sanitizeLoadForDriver(load, user._id.toString()), "Arrival already recorded"));
  }
  if (!ARRIVAL_STOP_STATUSES[stop].includes(load.status)) {
    throw new ApiError(
      400,
      stop === "pickup"
        ? `You can tell Dispatch you've arrived at the pickup after accepting load ${load.loadNumber} and before picking it up.`
        : `You can tell Dispatch you've arrived at the delivery once load ${load.loadNumber} is picked up.`,
    );
  }

  const place = stop === "pickup" ? load.pickupLocation : load.deliveryLocation;
  const where = [place?.city, place?.state].filter(Boolean).join(", ");
  const notice = {
    organizationId,
    type: stop === "pickup" ? "shipment_arrived_at_pickup" : "shipment_arrived_at_delivery",
    title: stop === "pickup" ? "Driver Arrived at Pickup" : "Driver Arrived at Delivery",
    message: `${user.name} arrived at the ${stop}${where ? ` in ${where}` : ""} for load ${load.loadNumber}`,
    metadata: {
      loadId: load._id.toString(),
      loadNumber: load.loadNumber,
      route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
    },
  };
  // The dispatcher in charge hears about it; without one, the org admins do.
  const dispatchOwnerId = String((load as any).dispatchOwnerId ?? "").trim();
  // The customer following the shipment hears when the driver reaches them.
  const arrivalCustomerEvents = stop === "delivery" ? await customerShipmentEvents(organizationId, load, "arrived") : [];
  const arrivalOutbox = [
    lifecycleSyncEvent(organizationId, [user._id.toString()], load._id.toString()),
    dispatchOwnerId && dispatchOwnerId !== user._id.toString()
      ? lifecycleUserNotificationEvent({ userId: dispatchOwnerId, ...notice })
      : lifecycleAdminNotificationEvent({ ...notice, excludeUserId: user._id.toString() }),
    ...arrivalCustomerEvents,
  ];

  load = await updateLoadIfCurrent({
    load,
    actorId: user._id.toString(),
    expected: {
      organizationId,
      status: load.status,
      assignedDriverId: user._id,
    },
    update: appendLoadLifecycleOutbox(
      { $set: { [`arrivals.${stop}`]: { at: new Date(), driverId: user._id } } },
      arrivalOutbox,
    ),
    action: "recording your arrival",
  });

  await flushLifecycleOutbox(load._id.toString());

  return res
    .status(200)
    .json(new ApiResponse(200, sanitizeLoadForDriver(load, user._id.toString()), "Arrival recorded"));
});

// POST /api/driver-tracking/loads/:id/deliver
// Driver completes an in-transit load only after the existing proof-of-delivery
// upload flow has successfully stored a proof image. Proof verification remains
// available to Dispatch through the existing confirm-delivery workflow.
const completeDelivery = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);

  let load = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = load.organizationId as unknown as string;
  requireAssignedDriver(load, user._id.toString());

  // Make delivery completion safe to retry if the browser lost the first
  // successful response after the server had already persisted Delivered.
  if (load.status === "Delivered") {
    return res
      .status(200)
      .json(new ApiResponse(200, load, "Load already delivered"));
  }

  if (load.status !== "In-Transit") {
    throw new ApiError(
      400,
      `You can't complete delivery for load ${load.loadNumber} because it is ${load.status}. ${load.status === "Picked Up" ? "Start the route first." : "Only loads that are In-Transit can be delivered."}`,
    );
  }

  if (!(load as any).proofOfDelivery?.imageUrl) {
    throw new ApiError(
      400,
      `Upload a proof-of-delivery photo for load ${load.loadNumber} before completing delivery.`,
    );
  }

  // Proof left by a previously assigned driver must not complete this
  // driver's delivery.
  if (!proofOfDeliveryBelongsTo(load as any, user._id.toString())) {
    throw new ApiError(
      400,
      `The proof-of-delivery photo on load ${load.loadNumber} was uploaded by a previous driver. Upload your own proof-of-delivery photo before completing this load.`,
    );
  }

  assertNoPendingLoadAmendments(load, user._id.toString());

  const pendingReleaseRequest = await LoadReleaseRequest.findOne({
    organizationId,
    loadId: load._id,
    driverId: user._id,
    status: "pending",
  });

  const deliveryGpsFlag = await buildMissingGpsFlag(load, user, "delivered");
  const deliveryCustomerEvents = await customerShipmentEvents(organizationId, load, "delivered");
  // Admins already get "Load Delivered" below.
  const deliverySalespersonEvents = await salespersonEvents(organizationId, load, "delivered", {
    excludeUserIds: [user._id.toString()],
    skipAdmins: true,
  });
  const deliveryOutbox = [
    ...(deliveryGpsFlag ? [deliveryGpsFlag.event] : []),
    ...deliveryCustomerEvents,
    ...deliverySalespersonEvents,
    ...lifecycleInventoryStatusEvents(organizationId, load, inventoryStatusAtDelivery(load)),
    lifecycleSyncEvent(
      organizationId,
      [user._id.toString()],
      load._id.toString(),
    ),
    lifecycleAdminNotificationEvent({
      organizationId,
      type: "load_delivered",
      title: "Load Delivered",
      message: `${user.name} completed load ${load.loadNumber} and submitted proof of delivery`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        proofSubmitted: true,
        route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
      },
      excludeUserId: user._id.toString(),
    }),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_delivered",
      title: "Load Delivered",
      description: `Driver completed load ${load.loadNumber} with proof of delivery`,
      loadId: load._id.toString(),
      metadata: { proofSubmitted: true },
    }),
    ...(pendingReleaseRequest
      ? [
          lifecycleReleaseResolutionEvent({
            request: pendingReleaseRequest,
            organizationId,
            loadId: load._id.toString(),
            driverId: user._id.toString(),
            status: "cancelled",
            decision: "delivery_completed",
          }),
        ]
      : []),
  ];

  const deliveredLoad = await Load.findOneAndUpdate(
    expectedLoadRevisionFilter(load, {
      organizationId,
      status: "In-Transit",
      assignedDriverId: user._id,
      "proofOfDelivery.imageUrl": { $exists: true, $ne: "" },
      ...proofOfDeliveryOwnedByFilter(user._id),
    }),
    appendLoadLifecycleOutbox(
      withGpsGap({
        $set: {
          status: "Delivered",
          deliveredAt: new Date(),
        },
      }, deliveryGpsFlag),
      deliveryOutbox,
    ) as any,
    { new: true, runValidators: true },
  );

  if (!deliveredLoad) {
    const current = await Load.findOne({ _id: load._id });
    if (
      current &&
      current.status === "Delivered" &&
      String(current.assignedDriverId ?? "") === user._id.toString()
    ) {
      return res
        .status(200)
        .json(new ApiResponse(200, current, "Load already delivered"));
    }
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while delivery was being completed. Refresh the load before trying again.`,
    );
  }
  load = deliveredLoad;
  logLoadTransition({
    load,
    from: "In-Transit",
    to: "Delivered",
    actorId: user._id.toString(),
    action: "completing delivery",
    outboxEventIds: deliveryOutbox.map((event) => event.eventId),
  });

  await flushLifecycleOutbox(load._id.toString());
  emailQuoteCustomerStep(organizationId, load, "delivered");

  try {
    await clearDriverExactLocationIfUnneeded(
      user._id.toString(),
      "load_delivered",
    );
  } catch (err) {
    logger.error(
      { err, driverId: user._id.toString(), loadId: load._id.toString() },
      "Non-fatal: failed to clear exact GPS after delivery",
    );
  }

  // Keep the driver's delivery completion separate from Dispatch proof
  // confirmation. We intentionally do not set proofOfDelivery.confirmedAt or
  // confirmedBy here; the existing staff confirmation workflow still owns
  // those fields.
  try {
    await finalizeDriverStatusChangeIfClear(
      user._id.toString(),
      organizationId,
    );
  } catch (err) {
    logger.error(
      { err, driverId: user._id },
      "Non-fatal: failed to finalize driver status transition after delivery",
    );
  }

  return res
    .status(200)
    .json(new ApiResponse(200, load, "Delivery completed"));
});

// POST /api/driver-tracking/loads/:id/mark-delivered
// Dispatch override (business rule, 2026-10-01): the load's responsible
// dispatcher or an admin of its organization marks an active load Delivered
// when the driver can't complete it in the app. A reason is required and kept
// on the load and in its activity. A delivery photo is optional; a photo the
// driver already uploaded is kept. The driver isn't notified (their app just
// refreshes). Otherwise the same follow-up as the driver's own delivery: GPS
// tracking for the load stops, stock vehicles return to Ready for Sale, and a
// pending release request is closed.
const DELIVERY_OVERRIDE_REASON_MAX = 500;

const markLoadDeliveredByDispatch = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw new ApiError(400, INVALID_LINK);
  }

  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (reason.length < 3) {
    throw new ApiError(400, "Write why you're marking this load as delivered.");
  }
  if (reason.length > DELIVERY_OVERRIDE_REASON_MAX) {
    throw new ApiError(400, `Keep the reason under ${DELIVERY_OVERRIDE_REASON_MAX} characters.`);
  }

  const load: any = await Load.findOne({ _id: req.params.id, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  const isResponsibleDispatcher = String(load.dispatchOwnerId ?? "") === user._id.toString();
  if (!isResponsibleDispatcher && !isOrganizationAdminFor(user as any, load.organizationId)) {
    throw new ApiError(
      403,
      `You can't mark load ${load.loadNumber} as delivered. Only its responsible dispatcher and organization admins can.`,
    );
  }

  // Safe to retry after a lost response.
  if (load.status === "Delivered") {
    return res.status(200).json(new ApiResponse(200, load, "Load already delivered"));
  }
  const previousStatus = String(load.status ?? "");
  if (!ACTIVE_LOAD_STATUSES.includes(previousStatus as any) || !load.assignedDriverId) {
    throw new ApiError(
      400,
      `Load ${load.loadNumber} is ${previousStatus}. Only a load with a driver (Assigned, Accepted, Picked Up or In-Transit) can be marked as delivered.`,
    );
  }
  const driverId = String(load.assignedDriverId);
  const loadId = String(load._id);

  const existingProof = load.proofOfDelivery?.imageUrl ? String(load.proofOfDelivery.imageUrl) : "";
  const imageUrl = file && !existingProof
    ? await storageService.upload(file, "proof-of-delivery", BucketType.PRIVATE)
    : null;

  const pendingReleaseRequest = await LoadReleaseRequest.findOne({
    organizationId,
    loadId: load._id,
    driverId: load.assignedDriverId,
    status: "pending",
  });

  const now = new Date();
  const actorName = String(user.name || "Dispatch");
  const customerEvents = await customerShipmentEvents(organizationId, load, "delivered");
  const deliverySalespersonEvents = await salespersonEvents(organizationId, load, "delivered", {
    excludeUserIds: [user._id.toString()],
  });
  const outbox = [
    ...lifecycleInventoryStatusEvents(organizationId, load, inventoryStatusAtDelivery(load)),
    ...customerEvents,
    ...deliverySalespersonEvents,
    // Refreshes open screens (Transportation, Driver Tracker, the driver's
    // app). Not a notification.
    lifecycleSyncEvent(organizationId, [driverId], loadId),
    lifecycleActivityEvent({
      userId: user._id.toString(),
      organizationId,
      type: "load_delivered",
      title: "Load marked delivered by dispatch",
      description: `${actorName} marked load ${load.loadNumber} as delivered (it was ${previousStatus}). Reason: ${reason}`,
      loadId,
      metadata: { deliveryOverride: true, previousStatus, proofSubmitted: Boolean(imageUrl || existingProof) },
    }),
    ...(pendingReleaseRequest
      ? [
          lifecycleReleaseResolutionEvent({
            request: pendingReleaseRequest,
            organizationId,
            loadId,
            driverId,
            status: "cancelled",
            decision: "delivery_completed",
            reviewedBy: user._id.toString(),
          }),
        ]
      : []),
  ];

  const set: Record<string, unknown> = {
    status: "Delivered",
    deliveredAt: now,
    deliveryOverride: {
      by: user._id,
      byName: actorName,
      at: now,
      reason,
      previousStatus,
      proofAdded: Boolean(imageUrl),
    },
  };
  if (imageUrl) {
    set.proofOfDelivery = {
      imageUrl,
      submittedAt: now,
      submittedBy: user._id,
      note: "Added by dispatch when marking the load delivered.",
    };
  }

  const delivered = await Load.findOneAndUpdate(
    expectedLoadRevisionFilter(load, {
      organizationId,
      status: previousStatus,
      assignedDriverId: load.assignedDriverId,
    }),
    appendLoadLifecycleOutbox({ $set: set }, outbox) as any,
    { new: true, runValidators: true },
  );
  if (!delivered) {
    if (imageUrl) {
      try { await storageService.delete(imageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
    }
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while it was being marked delivered, so nothing was changed. Refresh the load and try again.`,
    );
  }

  logLoadTransition({
    load: delivered,
    from: previousStatus,
    to: "Delivered",
    actorId: user._id.toString(),
    action: "marking delivered by dispatch",
    outboxEventIds: outbox.map((event) => event.eventId),
  });
  await flushLifecycleOutbox(loadId);
  emailQuoteCustomerStep(organizationId, delivered, "delivered");

  try {
    await clearDriverExactLocationIfUnneeded(driverId, "load_delivered");
  } catch (err) {
    logger.error({ err, driverId, loadId }, "Non-fatal: failed to clear exact GPS after dispatch delivery");
  }
  try {
    await finalizeDriverStatusChangeIfClear(driverId, organizationId);
  } catch (err) {
    logger.error({ err, driverId }, "Non-fatal: failed to finalize driver status transition after dispatch delivery");
  }

  return res
    .status(200)
    .json(new ApiResponse(200, delivered, `Load ${load.loadNumber} marked as delivered`));
});

/**
 * The urgent "Load Cancelled" Dispatch Alert for the driver who had the load,
 * built like one sent from Driver Tracker so the driver's app shows it, plays
 * the warning sound and offers Acknowledge. Drivers see only the reason, never
 * the staff note.
 */
function cancelledLoadDriverAlertEvent(params: {
  load: any;
  organizationId: string;
  driverId: string;
  driverName: string;
  sender: IUser;
  dispatchOwnerId: string;
  reasonLabel: string;
}) {
  const config = DRIVER_DISPATCH_ALERT_CONFIG.load_cancelled;
  const priority = resolveDriverAlertPriority(config, config.defaultPriority);
  const soundProfile = resolveDriverAlertSoundProfile(config, priority);
  const loadContext = { ...buildDriverAlertLoadContext(params.load)!, status: "Cancelled" };
  const { destinationName, address } = resolveDriverAlertDestination("load_cancelled", loadContext, config.label);
  const message = buildDriverDispatchAlertMessage({
    alertType: "load_cancelled",
    alertLabel: config.label,
    loadNumber: loadContext.loadNumber || undefined,
    dispatcherMessage: `Reason: ${params.reasonLabel}.`,
  });

  return lifecycleUserNotificationEvent({
    userId: params.driverId,
    organizationId: params.organizationId,
    type: "driver_dispatch_alert",
    title: config.label,
    message,
    metadata: {
      alertSchemaVersion: 2,
      alertType: "load_cancelled",
      alertLabel: config.label,
      alertMode: config.mode,
      priority,
      soundProfile,
      allowedResponses: [...config.allowedResponses],
      quickPreset: null,
      driverId: params.driverId,
      driverName: params.driverName,
      loadId: loadContext.id,
      loadNumber: loadContext.loadNumber,
      loadStatus: "Cancelled",
      loadContext,
      destinationName,
      address,
      dispatcherMessage: message,
      dispatchOwnerId: params.dispatchOwnerId,
      sentByUserId: params.sender._id.toString(),
      sentByName: params.sender.name,
      response: "pending",
      playSound: true,
      soundFile: "/sounds/warning_sound.wav",
      route: "/driver/notifications",
      pushSource: "Driver Tracker",
    },
  });
}

// POST /api/driver-tracking/loads/:id/cancel  { reason, note? }
// Staff cancel a load before pickup (Draft, Posted, Assigned or Accepted) with
// a required reason. The load is kept, read-only, with the reason, who
// cancelled it and when; it can still be deleted later. A driver who had it
// gets the urgent "Load Cancelled" alert, leaves the load (kept in its
// assignment history like Remove) and is no longer tracked for it. Drivers who
// only requested it are told it was withdrawn. The quote it came from goes
// back to Pending. A load with a driver can be cancelled only by its
// responsible dispatcher or an organization admin, like Mark as delivered.
const cancelLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = String(req.orgId ?? "").trim();
  if (!organizationId) throw new ApiError(403, SELECT_ORGANIZATION);
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw new ApiError(400, INVALID_LINK);
  }

  const input = parseLoadCancellationInput(req.body);
  if (!input.ok) throw new ApiError(400, input.message);

  const load: any = await Load.findOne({ _id: req.params.id, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  // Safe to retry after a lost response.
  if (load.status === "Cancelled") {
    return res.status(200).json(new ApiResponse(200, load, `Load ${load.loadNumber} is already cancelled`));
  }
  const check = checkLoadCancellation(load);
  if (!check.ok) throw new ApiError(check.statusCode, check.message);

  const actorId = user._id.toString();
  const driverId = load.assignedDriverId ? String(load.assignedDriverId) : null;
  if (driverId) {
    const isResponsibleDispatcher = String(load.dispatchOwnerId ?? "") === actorId;
    if (!isResponsibleDispatcher && !isOrganizationAdminFor(user as any, load.organizationId)) {
      throw new ApiError(
        403,
        `You can't cancel load ${load.loadNumber} because a driver is assigned to it. Only its responsible dispatcher and organization admins can.`,
      );
    }
  }

  const loadId = String(load._id);
  const loadNumber = String(load.loadNumber ?? "");
  const previousStatus = String(load.status);
  const now = new Date();
  const actorName = String(user.name || "Dispatch").trim();
  const reasonLabel = LOAD_CANCELLATION_REASON_LABELS[input.reason];
  const staffReason = input.note ? `${reasonLabel}: ${input.note}` : reasonLabel;
  const requesterIds = [
    ...new Set<string>(
      (Array.isArray(load.driverRequests) ? load.driverRequests : [])
        .map((request: any) => String(request?.driverId ?? "").trim())
        .filter((id: string) => id && id !== driverId),
    ),
  ];

  let driverName = "";
  let dispatchOwnerId: string | null = load.dispatchOwnerId ? String(load.dispatchOwnerId) : null;
  let pendingReleaseRequest: any = null;
  if (driverId) {
    const [driver, releaseRequest, originalDispatcherId]: [any, any, string | null] = await Promise.all([
      User.findOne({ _id: driverId, role: "driver" }).select("_id name").lean(),
      LoadReleaseRequest.findOne({
        organizationId,
        loadId: load._id,
        driverId: load.assignedDriverId,
        status: "pending",
      }),
      resolveOriginalDispatcherIdForSupportAudit(load, driverId),
    ]);
    driverName = String(driver?.name || "the assigned driver").trim();
    pendingReleaseRequest = releaseRequest;
    dispatchOwnerId = originalDispatcherId ?? dispatchOwnerId;
  }

  // The private Dispatch Chat row lands in the responsible dispatcher's thread
  // with the driver. When an admin steps in, the driver isn't shown who.
  const chatOwnerId = dispatchOwnerId || actorId;
  const supportAction = chatOwnerId !== actorId;
  // The customer who asked for this shipment hears the reason, never the note.
  const customerEvents = await customerShipmentEvents(organizationId, load, "cancelled", { reasonLabel });
  // Not the person who cancelled, and not the dispatcher, who's told below.
  const cancelSalespersonEvents = await salespersonEvents(organizationId, load, "cancelled", {
    excludeUserIds: [actorId, dispatchOwnerId],
    reason: staffReason,
  });
  const outbox = [
    // Refreshes Transportation, Driver Tracker and the drivers' apps.
    lifecycleSyncEvent(organizationId, [driverId, ...requesterIds], loadId),
    ...customerEvents,
    ...cancelSalespersonEvents,
    ...(driverId
      ? [
          cancelledLoadDriverAlertEvent({
            load,
            organizationId,
            driverId,
            driverName,
            sender: user,
            dispatchOwnerId: chatOwnerId,
            reasonLabel,
          }),
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId: chatOwnerId,
            driverId,
            eventType: "driver_load_cancelled",
            title: "Load Cancelled",
            message: `${actorName} cancelled load ${loadNumber}. Reason: ${reasonLabel}.`,
            metadata: {
              loadId,
              loadNumber,
              action: "cancelled",
              actorId,
              actorName,
              actorRole: "dispatcher",
              driverId,
              driverName,
              dispatcherId: chatOwnerId,
              previousDriverId: driverId,
              previousDriverName: driverName,
              reason: input.reason,
              reasonLabel,
              threadPreview: `Load ${loadNumber} cancelled.`,
              unreadForParticipantIds: supportAction ? [chatOwnerId, driverId] : [driverId],
              ...(supportAction
                ? {
                    originalDispatcherId: chatOwnerId,
                    performedByUserId: actorId,
                    performedByName: actorName,
                    hidePerformerIdentityFromDriver: true,
                  }
                : {}),
              audienceMessages: {
                actorDispatcher: `You cancelled load ${loadNumber}. Reason: ${reasonLabel}.`,
                threadDispatcher: supportAction
                  ? `${actorName} cancelled load ${loadNumber}. Reason: ${reasonLabel}.`
                  : `You cancelled load ${loadNumber}. Reason: ${reasonLabel}.`,
                dispatcher: `${actorName} cancelled load ${loadNumber}. Reason: ${reasonLabel}.`,
                driver: `Dispatch cancelled load ${loadNumber}. Reason: ${reasonLabel}.`,
              },
            },
            ...(supportAction
              ? { performedByUserId: actorId, performedByName: actorName, notifyThreadOwner: true }
              : {}),
          }),
        ]
      : []),
    ...requesterIds.map((requesterId) =>
      lifecycleUserNotificationEvent({
        userId: requesterId,
        organizationId,
        type: "general",
        title: "Requested Load Withdrawn",
        message: `Load ${loadNumber} that you requested was cancelled by Dispatch, so your request was closed.`,
        metadata: { loadId, loadNumber, route: "/driver/available-loads" },
      }),
    ),
    // The responsible dispatcher hears about it when someone else cancelled.
    ...(dispatchOwnerId && dispatchOwnerId !== actorId
      ? [
          lifecycleUserNotificationEvent({
            userId: dispatchOwnerId,
            organizationId,
            type: "general",
            title: "Load Cancelled",
            message: `${actorName} cancelled load ${loadNumber}, which you were dispatching. Reason: ${staffReason}.`,
            metadata: { loadId, loadNumber, route: `/transportation/load/${encodeURIComponent(loadId)}` },
          }),
        ]
      : []),
    lifecycleActivityEvent({
      userId: actorId,
      organizationId,
      type: "load_updated",
      title: "Load Cancelled",
      description: `${actorName} cancelled load ${loadNumber} (it was ${previousStatus}). Reason: ${staffReason}`,
      loadId,
      metadata: { cancelled: true, reason: input.reason, previousStatus, ...(driverId ? { driverId } : {}) },
    }),
    ...(pendingReleaseRequest && driverId
      ? [
          lifecycleReleaseResolutionEvent({
            request: pendingReleaseRequest,
            organizationId,
            loadId,
            driverId,
            status: "cancelled",
            decision: "load_cancelled",
            reviewedBy: actorId,
          }),
        ]
      : []),
  ];

  const update: Record<string, any> = {
    $set: {
      status: "Cancelled",
      // Open requests are closed (requesters are told above).
      driverRequests: [],
      cancellation: {
        reason: input.reason,
        ...(input.note ? { note: input.note } : {}),
        by: user._id,
        byName: actorName,
        at: now,
        previousStatus,
        ...(driverId ? { driverId: load.assignedDriverId, driverName } : {}),
      },
    },
  };
  if (driverId) {
    // Same hand-back as Remove: the driver's evidence and times move to
    // assignmentHistory, and the load no longer counts as theirs.
    update.$unset = {
      assignedDriverId: "",
      dispatchOwnerId: "",
      assignmentMaterialFingerprint: "",
      assignmentCompatibilityOverrides: "",
      assignmentReconfirmedAt: "",
      assignmentReconfirmedBy: "",
      proofOfPickup: "",
      driverContract: "",
      acceptedAt: "",
    };
    update.$push = {
      assignmentHistory: {
        $each: [buildAssignmentHistoryEntry(load, { endedBy: user._id, endReason: "cancelled" })],
        $slice: -50,
      },
    };
  }

  const cancelled = await updateLoadIfCurrent({
    load,
    actorId,
    expected: {
      organizationId,
      status: previousStatus,
      assignedDriverId: driverId ?? null,
    },
    update: appendLoadLifecycleOutbox(update, outbox),
    action: "cancelling it",
  });

  await flushLifecycleOutbox(loadId);
  // Its unpaid SuprahPay shipping invoice is cancelled; a paid one is refunded by Suprah (2026-11-25).
  await afterLoadCancelled({ _id: load._id, organizationId, loadNumber: load.loadNumber, billing: load.billing });
  // Drivers' new-load alerts stop offering it.
  void markNewLoadAlertsUnavailable(loadId);
  for (const requesterId of requesterIds) {
    emitToUser(requesterId, "driver:load_request_updated", { reason: "load_cancelled", loadId });
  }

  // NON-FATAL: the load is already cancelled.
  if (load.quoteId) {
    try {
      const reopened = await reopenQuotesOfDeletedLoads(organizationId, [load.quoteId]);
      await announceReopenedQuotes(organizationId, reopened);
    } catch (err) {
      logger.error({ err, loadId, quoteId: load.quoteId }, "Non-fatal: failed to reopen the quote of a cancelled load");
    }
  }
  if (driverId) {
    try {
      await clearDriverExactLocationIfUnneeded(driverId, "load_cancelled");
    } catch (err) {
      logger.error({ err, driverId, loadId }, "Non-fatal: failed to clear exact GPS after cancelling a load");
    }
    try {
      await finalizeDriverStatusChangeIfClear(driverId, organizationId);
    } catch (err) {
      logger.error({ err, driverId }, "Non-fatal: failed to finalize driver status transition after cancelling a load");
    }
  }

  return res.status(200).json(new ApiResponse(200, cancelled, `Load ${loadNumber} cancelled`));
});

// POST /api/driver-tracking/loads/:id/release-request
// POST /api/driver-tracking/loads/:id/drop (compatibility alias)
// A driver can request release, but only Dispatch can change ownership/state.
const createReleaseRequest = async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const { reason, message, priority } = req.body as {
    reason?: string;
    message?: string;
    priority?: "standard" | "emergency";
  };

  const load: any = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  const organizationId = String(load.organizationId);
  requireAssignedDriver(load, user._id.toString());

  if (!RELEASE_REQUEST_ELIGIBLE_STATUSES.includes(load.status as any)) {
    throw new ApiError(
      400,
      `You can't request release from load ${load.loadNumber} because it is ${load.status}.`,
    );
  }

  const normalizedReason = String(reason ?? "").trim() as LoadReleaseRequestReason;
  if (!LOAD_RELEASE_REQUEST_REASONS.includes(normalizedReason as any)) {
    throw new ApiError(400, "Choose a reason for your release request, then submit it again.");
  }

  const existing = await LoadReleaseRequest.findOne({
    loadId: load._id,
    driverId: user._id,
    status: "pending",
  });
  if (existing) {
    throw new ApiError(
      409,
      `A release request for load ${load.loadNumber} is already waiting for Dispatch. You'll be notified when Dispatch decides.`,
    );
  }

  const dispatcher = await resolveActiveDispatcherForLoad(
    load,
    user._id.toString(),
  );
  const emergencyLifecycle = MID_TRIP_STATUSES.has(load.status);
  const requestPriority = emergencyLifecycle || priority === "emergency"
    ? "emergency"
    : "standard";

  let request: any;
  try {
    request = await LoadReleaseRequest.create({
      organizationId,
      loadId: load._id,
      driverId: user._id,
      dispatcherId: dispatcher?._id,
      priority: requestPriority,
      reason: normalizedReason,
      message: String(message ?? "").trim().slice(0, 1500),
      loadStatusAtRequest: load.status,
      status: "pending",
      requestedAt: new Date(),
    });
  } catch (error: any) {
    if (Number(error?.code) === 11000) {
      throw new ApiError(
        409,
        `A release request for load ${load.loadNumber} is already waiting for Dispatch. You'll be notified when Dispatch decides.`,
      );
    }
    throw error;
  }

  const loadStillMatchesRequest = await Load.exists(
    expectedLoadRevisionFilter(load, {
      organizationId,
      status: load.status,
      assignedDriverId: user._id,
    }),
  );
  if (!loadStillMatchesRequest) {
    await LoadReleaseRequest.deleteOne({ _id: request._id, status: "pending" });
    throw new ApiError(
      409,
      `Load ${load.loadNumber} changed while your release request was being submitted. Refresh the load and try again.`,
    );
  }

  emitLoadSync(organizationId, [user._id.toString()], load._id.toString());

  const reasonLabel = normalizedReason.replace(/_/g, " ");
  const requestMessage =
    `${user.name} requested ${requestPriority === "emergency" ? "an emergency " : ""}` +
    `release from load ${load.loadNumber}. Reason: ${reasonLabel}. ` +
    "The load remains assigned until Dispatch decides.";

  try {
    if (dispatcher) {
      await safeCreateNotificationLoose({
        userId: dispatcher._id.toString(),
        organizationId,
        type: "general",
        title: requestPriority === "emergency"
          ? "Emergency Load Release Requested"
          : "Load Release Requested",
        message: requestMessage,
        metadata: {
          releaseRequestId: request._id.toString(),
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          driverId: user._id.toString(),
          priority: requestPriority,
          reason: normalizedReason,
          route:
            `/driver-tracker?driverId=${encodeURIComponent(user._id.toString())}`,
          requiresAttention: true,
        },
      });
    } else {
      await notifyOrgAdminsLoose(
        organizationId,
        "general",
        "Load Release Request Needs Review",
        `${requestMessage} No active dispatcher owner was available, so an administrator must review it.`,
        {
          releaseRequestId: request._id.toString(),
          loadId: load._id.toString(),
          driverId: user._id.toString(),
        },
        user._id.toString(),
      );
    }

    await safeCreateNotificationLoose({
      userId: user._id.toString(),
      organizationId,
      type: "general",
      title: "Release Request Sent",
      message:
        `Dispatch has been asked to review your release request for load ${load.loadNumber}. ` +
        "The load remains assigned to you until Dispatch decides. If location sharing is already required for this load, it remains required while the request is pending.",
      metadata: {
        releaseRequestId: request._id.toString(),
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: "/driver",
      },
    });
  } catch (err) {
    logger.error({ err }, "Non-fatal: release-request notification failed");
  }

  return res.status(202).json(
    new ApiResponse(
      202,
      releaseRequestSummary(request),
      "Release request sent to Dispatch. The load remains assigned until a decision is made.",
    ),
  );
};

const requestLoadRelease = asyncHandler(createReleaseRequest);

// POST /api/driver-tracking/loads/:id/drop
// Before acceptance, /drop is the driver's explicit rejection of a dispatcher
// assignment. After acceptance it preserves the existing release-request flow.
// This keeps the public route stable while making "Reject Load" immediate for
// an Assigned load and approval-based for operational/accepted loads.
const dropLoad = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const driverId = user._id.toString();
  const load: any = await Load.findOne({ _id: req.params.id });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

  requireAssignedDriver(load, driverId);

  // Status is authoritative for the current assignment lifecycle. Acceptance
  // atomically advances Assigned -> Accepted, while historical lifecycle
  // timestamps may survive an older remove/reassign cycle. Using status avoids
  // mistaking a stale timestamp for acceptance of the current assignment.
  if (load.status !== "Assigned") {
    return createReleaseRequest(req, res);
  }

  const organizationId = String(load.organizationId);
  const pendingReleaseRequest = await LoadReleaseRequest.findOne({
    organizationId,
    loadId: load._id,
    driverId,
    status: "pending",
  }).lean();
  if (pendingReleaseRequest) {
    throw new ApiError(
      409,
      `A release request for load ${load.loadNumber} is already waiting for Dispatch. Cancel that request before rejecting the assignment.`,
    );
  }

  // Resolve the responsible dispatcher without repairing legacy ownership on
  // the Load first. A repair write would advance updatedAt and invalidate the
  // revision guard used by the rejection commit below.
  let dispatcher = await findActiveDispatcherForLoad(
    load,
    String((load as any).dispatchOwnerId ?? ""),
  );
  if (!dispatcher) {
    const recoveredDispatcherId =
      await resolveExplicitDispatchOwnerFromAssignmentHistory({
        organizationId,
        driverId,
        loadId: String(load._id),
      });
    dispatcher = await findActiveDispatcherForLoad(
      load,
      String(recoveredDispatcherId ?? ""),
    );
  }

  const dispatcherId = dispatcher ? String(dispatcher._id) : "";
  const dispatcherName = dispatcher
    ? String(dispatcher.name || "Dispatch").trim() || "Dispatch"
    : "";
  const driverName = String(user.name || "Driver").trim() || "Driver";
  const rejectionNote = String((req.body as any)?.message ?? (req.body as any)?.reason ?? "")
    .trim()
    .slice(0, 500);

  const rejectionOutbox: any[] = [
    lifecycleSyncEvent(organizationId, [driverId], load._id.toString()),
    lifecycleActivityEvent({
      userId: driverId,
      organizationId,
      type: "load_updated",
      title: "Load Assignment Rejected",
      description: `${driverName} rejected assignment for load ${load.loadNumber}`,
      loadId: load._id.toString(),
      metadata: {
        driverId,
        dispatcherId: dispatcherId || null,
        reason: rejectionNote || null,
      },
    }),
  ];

  if (dispatcher) {
    rejectionOutbox.push(
      lifecycleUserNotificationEvent({
        userId: dispatcherId,
        organizationId,
        type: "driver_request",
        title: "Load Assignment Rejected",
        message: `${driverName} rejected load ${load.loadNumber}.`,
        metadata: {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          driverId,
          assignmentResolution: "rejected_by_driver",
          // The assignment has already been resolved, so push actions would be
          // stale and misleading on this informational notification.
          suppressActions: true,
          route: buildDriverTrackerLoadRoute(load._id, driverId, load.loadNumber),
        },
      }),
      lifecycleDispatchChatEvent({
        organizationId,
        dispatcherId,
        driverId,
        eventType: "driver_load_assignment_rejected",
        title: "Load Assignment Rejected",
        message: `${driverName} rejected load ${load.loadNumber}.`,
        metadata: {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          action: "assignment_rejected_by_driver",
          actorId: driverId,
          actorName: driverName,
          actorRole: "driver",
          driverId,
          driverName,
          dispatcherId,
          dispatcherName,
          rejectionReason: rejectionNote || null,
          unreadForParticipantIds: [dispatcherId],
          audienceMessages: {
            dispatcher: `${driverName} rejected load ${load.loadNumber}.`,
            driver: `You rejected load ${load.loadNumber}.`,
          },
        },
        performedByUserId: driverId,
        performedByName: driverName,
        performedByRole: "driver",
      }),
    );
  }

  const updatedLoad: any = await Load.findOneAndUpdate(
    expectedLoadRevisionFilter(load, {
      organizationId,
      status: "Assigned",
      assignedDriverId: user._id,
    }),
    appendLoadLifecycleOutbox(
      {
        $set: { status: "Posted" },
        $unset: {
          assignedDriverId: "",
          dispatchOwnerId: "",
          assignedAt: "",
          assignmentMaterialFingerprint: "",
          assignmentCompatibilityOverrides: "",
          assignmentReconfirmedAt: "",
          assignmentReconfirmedBy: "",
          proofOfPickup: "",
          driverContract: "",
        },
      },
      rejectionOutbox,
    ) as any,
    { new: true, runValidators: true },
  );

  if (!updatedLoad) {
    throw new ApiError(
      409,
      "This assignment changed while it was being rejected. Refresh the load to see the current assignment state.",
    );
  }

  await flushLifecycleOutbox(updatedLoad._id.toString());

  if (!dispatcher) {
    try {
      await notifyOrgAdminsLoose(
        organizationId,
        "driver_request",
        "Load Assignment Rejected",
        `${driverName} rejected load ${updatedLoad.loadNumber}. No active responsible dispatcher was available, so administrators were notified.`,
        {
          loadId: updatedLoad._id.toString(),
          loadNumber: updatedLoad.loadNumber,
          driverId,
          assignmentResolution: "rejected_by_driver",
          suppressActions: true,
          route: buildDriverTrackerLoadRoute(updatedLoad._id, driverId, updatedLoad.loadNumber),
        },
        driverId,
      );
    } catch (err) {
      logger.error({ err }, "Non-fatal: rejected assignment admin notification failed");
    }
  }

  try {
    await finalizeDriverStatusChangeIfClear(driverId, organizationId);
  } catch (err) {
    logger.error(
      { err, driverId, loadId: updatedLoad._id },
      "Non-fatal: failed to finalize driver status after rejecting assignment",
    );
  }

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        loadId: updatedLoad._id.toString(),
        status: updatedLoad.status,
      },
      "Load assignment rejected and returned to its original available workflow",
    ),
  );
});

// POST /api/driver-tracking/loads/:id/release-request/cancel
// Driver withdraws only their own still-pending request. This does not mutate
// the Load assignment/status. The status:"pending" predicate makes the action
// safe against a dispatcher approval/rejection racing the driver's click.
const cancelReleaseRequest = asyncHandler(
  async (req: ExpressRequest, res: ExpressResponse) => {
    const user = getUser(req);
    const driverId = user._id.toString();

    const load: any = await Load.findOne({ _id: req.params.id });
    if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

    const organizationId = String(load.organizationId);
    requireAssignedDriver(load, driverId);

    if (!RELEASE_REQUEST_ELIGIBLE_STATUSES.includes(load.status as any)) {
      throw new ApiError(
        409,
        `Load ${load.loadNumber} is now ${load.status}. Refresh the load before changing your release request.`,
      );
    }

    const request: any = await LoadReleaseRequest.findOne({
      organizationId,
      loadId: load._id,
      driverId,
      status: "pending",
    });

    if (!request) {
      throw new ApiError(
        409,
        "This release request is no longer pending. Dispatch or another load action may already have resolved it. Refresh the load before trying again.",
      );
    }

    // Keep the notification private to the dispatcher tied to this exact
    // release request/load relationship. Never broadcast the request details
    // to unrelated organization members when an explicit dispatcher exists.
    let dispatcherId = String(request.dispatcherId ?? "").trim();
    let dispatcher: any = dispatcherId && mongoose.Types.ObjectId.isValid(dispatcherId)
      ? await User.findOne({
          _id: dispatcherId,
          role: { $in: ["employee", "admin", "super_admin"] },
          isActive: true,
          $or: [
            { organizationId },
            { dispatcherOrganizationIds: organizationId },
            { role: "super_admin" },
          ],
        })
          .select("_id name email role")
          .lean()
      : null;

    if (!dispatcher) {
      dispatcher = await resolveActiveDispatcherForLoad(load, driverId);
      dispatcherId = dispatcher?._id ? String(dispatcher._id) : "";
    }

    const dispatcherMessage =
      `${user.name || "Driver"} cancelled their release request for load ${load.loadNumber}. ` +
      `The load remains assigned to ${user.name || "the driver"}.`;
    const driverMessage =
      `You cancelled your release request for load ${load.loadNumber}. ` +
      "The load remains assigned to you and its normal workflow is available again.";

    // Saved in the same write as the cancel, then moved to the load's outbox,
    // so the dispatcher's notice and the chat card can't be lost in between.
    const cancelMetadata = {
      releaseRequestId: request._id.toString(),
      loadId: load._id.toString(),
      loadNumber: load.loadNumber,
      driverId,
    };
    const cancelNotices = dispatcherId
      ? [
          lifecycleUserNotificationEvent({
            userId: dispatcherId,
            organizationId,
            type: "general",
            title: "Release Request Cancelled",
            message: dispatcherMessage,
            metadata: {
              ...cancelMetadata,
              route: buildDriverTrackerLoadRoute(load._id, driverId, load.loadNumber),
              requiresAttention: false,
            },
          }),
          // One driver-authored system row in the exact private
          // dispatcher↔driver thread. The driver has already seen the
          // action, so only the dispatcher sees it as unread.
          lifecycleDispatchChatEvent({
            organizationId,
            dispatcherId,
            driverId,
            eventType: "driver_load_release_cancelled",
            title: "Release Request Cancelled",
            message: dispatcherMessage,
            metadata: {
              ...cancelMetadata,
              driverName: user.name || "Driver",
              dispatcherId,
              action: "release_request_cancelled",
              unreadForParticipantIds: [dispatcherId],
              audienceMessages: {
                driver: driverMessage,
                dispatcher: dispatcherMessage,
                threadDispatcher: dispatcherMessage,
              },
            },
            performedByUserId: driverId,
            performedByName: user.name || "Driver",
            performedByRole: "driver",
          }),
        ]
      : [
          lifecycleAdminNotificationEvent({
            organizationId,
            type: "general",
            title: "Release Request Cancelled",
            message: dispatcherMessage,
            metadata: cancelMetadata,
            excludeUserId: driverId,
          }),
        ];

    const cancelledAt = new Date();
    const cancelledRequest: any = await LoadReleaseRequest.findOneAndUpdate(
      {
        _id: request._id,
        organizationId,
        loadId: load._id,
        driverId,
        status: "pending",
      },
      {
        $set: {
          status: "cancelled",
          // Reuse the existing, schema-safe keep_assigned outcome: cancelling
          // the request means the underlying Load remains exactly as it was.
          decision: "keep_assigned",
          reviewedAt: cancelledAt,
          reviewedBy: user._id,
          pendingNotices: cancelNotices,
          pendingNoticesAt: cancelledAt,
        },
        $unset: {
          decisionReason: "",
          replacementDriverId: "",
        },
      },
      { new: true, runValidators: true },
    );

    if (!cancelledRequest) {
      throw new ApiError(
        409,
        "This release request was resolved while you were cancelling it. Refresh the load to see the current decision.",
      );
    }

    try {
      await handOffReleaseRequestNotices(cancelledRequest._id.toString());
      await flushLifecycleOutbox(load._id.toString());
    } catch (err) {
      // The cancel and its notices are saved; the outbox worker hands them
      // off and retries.
      logger.error(
        { err, loadId: load._id.toString(), driverId, dispatcherId },
        "Non-fatal: release-request cancellation notices could not be queued",
      );
    }

    // Re-check the ownership relationship after the request write. Load and
    // release-request records are separate collections, so this catches the
    // practical dispatcher-reassign race without pretending they are one DB
    // transaction. The existing lifecycle outbox remains canonical if a
    // reassignment committed concurrently.
    const loadStillAssignedToDriver = await Load.exists({
      _id: load._id,
      organizationId,
      assignedDriverId: user._id,
      status: { $in: [...RELEASE_REQUEST_ELIGIBLE_STATUSES] },
    });

    emitLoadSync(organizationId, [driverId], load._id.toString());

    if (!loadStillAssignedToDriver) {
      throw new ApiError(
        409,
        "The load changed while the release request was being cancelled. Refresh the Current Load card to see the final assignment state.",
      );
    }

    return res.status(200).json(
      new ApiResponse(
        200,
        releaseRequestSummary(cancelledRequest),
        "Release request cancelled. The load remains assigned to you.",
      ),
    );
  },
);

// POST /api/driver-tracking/loads/:id/release-request/reject
const rejectReleaseRequest = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const user = getUser(req);
  const organizationId = req.orgId as string;
  const decisionReason = String(req.body?.decisionReason ?? "").trim().slice(0, 1000);

  const load: any = await Load.findOne({ _id: req.params.id, organizationId });
  if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
  if (!load.assignedDriverId) throw new ApiError(409, `Load ${load.loadNumber} no longer has a driver, so there is no release request to review.`);

  let request: any = await LoadReleaseRequest.findOne({
    organizationId,
    loadId: load._id,
    driverId: load.assignedDriverId,
    status: "pending",
  });
  if (!request) throw new ApiError(404, `There is no pending release request on load ${load.loadNumber}. It may already have been approved, declined, or cancelled.`);

  assertCanReviewReleaseRequest(req, load, request);

  const driverId = String(load.assignedDriverId);

  // Saved in the same write as the decision, then moved to the load's outbox,
  // so the driver's notice and the chat card can't be lost in between.
  const rejectionNotices = [
    lifecycleSyncEvent(organizationId, [driverId], load._id.toString()),
    lifecycleUserNotificationEvent({
      userId: driverId,
      organizationId,
      type: "general",
      title: "Release Request Not Approved",
      message:
        `Dispatch kept load ${load.loadNumber} assigned to you.` +
        (decisionReason ? ` ${decisionReason}` : "") +
        (["Accepted", "Picked Up", "In-Transit"].includes(load.status)
          ? " Location sharing remains required while this accepted active load is assigned to you."
          : ""),
      metadata: {
        releaseRequestId: request._id.toString(),
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        route: "/driver",
      },
    }),
    lifecycleDispatchChatEvent({
      organizationId,
      dispatcherId: user._id.toString(),
      driverId,
      eventType: "driver_load_release_rejected",
      title: "Release Request Not Approved",
      message: `Dispatch kept load ${load.loadNumber} assigned to you.${decisionReason ? ` ${decisionReason}` : ""}`,
      metadata: {
        loadId: load._id.toString(),
        loadNumber: load.loadNumber,
        releaseRequestId: request._id.toString(),
        action: "keep_assigned",
      },
    }),
  ];

  const rejectedAt = new Date();
  const rejectedRequest = await LoadReleaseRequest.findOneAndUpdate(
    {
      _id: request._id,
      organizationId,
      loadId: load._id,
      driverId: load.assignedDriverId,
      status: "pending",
    },
    {
      $set: {
        status: "rejected",
        decision: "keep_assigned",
        reviewedAt: rejectedAt,
        reviewedBy: user._id,
        decisionReason,
        pendingNotices: rejectionNotices,
        pendingNoticesAt: rejectedAt,
      },
    },
    { new: true },
  );
  if (!rejectedRequest) {
    throw new ApiError(
      409,
      "This release request was already resolved by another action. Refresh the load before trying again.",
    );
  }
  request = rejectedRequest;

  try {
    await handOffReleaseRequestNotices(request._id.toString());
    await flushLifecycleOutbox(load._id.toString());
  } catch (err) {
    // The decision and its notices are saved; the outbox worker hands them
    // off and retries.
    logger.error({ err, loadId: load._id.toString() }, "Non-fatal: release rejection notices could not be queued");
    emitLoadSync(organizationId, [driverId], load._id.toString());
  }

  return res.status(200).json(
    new ApiResponse(200, releaseRequestSummary(request), "Load remains assigned"),
  );
});

// POST /api/driver-tracking/loads/:id/amendments/:amendmentId/acknowledge
// POST /api/driver-tracking/loads/:id/changes/seen
// The assigned driver opened the Current Load change history. Marks their
// unseen changes as seen so the card stops alerting. Bookkeeping only: it
// never changes lifecycle state and does not bump the load revision.
const markLoadChangesSeen = asyncHandler(
  async (req: ExpressRequest, res: ExpressResponse) => {
    const user = getUser(req);
    const loadId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(loadId)) {
      throw new ApiError(400, INVALID_LINK);
    }

    const seenAt = new Date();
    const result = await Load.updateOne(
      { _id: loadId, assignedDriverId: user._id },
      { $set: { "driverAmendments.$[change].seenAt": seenAt } },
      {
        arrayFilters: [
          { "change.driverId": user._id, "change.seenAt": { $exists: false } },
        ],
        timestamps: false,
      },
    );

    if (result.matchedCount === 0) {
      throw new ApiError(404, LOAD_NOT_FOUND);
    }

    return res
      .status(200)
      .json(new ApiResponse(200, { seenAt }, "Load changes marked as seen"));
  },
);

const acknowledgeLoadAmendment = asyncHandler(
  async (req: ExpressRequest, res: ExpressResponse) => {
    const user = getUser(req);
    if (user.role !== "driver") {
      throw new ApiError(403, "Only the driver assigned to this load can acknowledge its updates.");
    }

    const { id: loadId, amendmentId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(loadId) ||
      !mongoose.Types.ObjectId.isValid(amendmentId)
    ) {
      throw new ApiError(400, "This update link isn't valid. Refresh your loads and open the update again.");
    }

    const acknowledgedAt = new Date();
    const load: any = await Load.findOneAndUpdate(
      {
        _id: loadId,
        assignedDriverId: user._id,
        driverAmendments: {
          $elemMatch: {
            _id: amendmentId,
            driverId: user._id,
            status: "pending",
          },
        },
      },
      {
        $set: {
          "driverAmendments.$[amendment].status": "acknowledged",
          "driverAmendments.$[amendment].acknowledgedAt": acknowledgedAt,
          "driverAmendments.$[amendment].acknowledgedBy": user._id,
        },
      },
      {
        new: true,
        runValidators: true,
        arrayFilters: [
          {
            "amendment._id": new mongoose.Types.ObjectId(amendmentId),
            "amendment.driverId": user._id,
            "amendment.status": "pending",
          },
        ],
      },
    );

    if (!load) {
      const existing: any = await Load.findOne({
        _id: loadId,
        assignedDriverId: user._id,
        "driverAmendments._id": amendmentId,
      })
        .select("driverAmendments")
        .lean();
      const amendment = Array.isArray(existing?.driverAmendments)
        ? existing.driverAmendments.find(
            (entry: any) => String(entry?._id ?? "") === amendmentId,
          )
        : null;

      if (amendment?.status === "acknowledged") {
        return res.status(200).json(
          new ApiResponse(
            200,
            { amendmentId, acknowledgedAt: amendment.acknowledgedAt ?? null },
            "Load Update already acknowledged",
          ),
        );
      }

      throw new ApiError(
        404,
        "This load update is no longer available, or the load is no longer assigned to you. Refresh your loads.",
      );
    }

    const acknowledged = Array.isArray(load.driverAmendments)
      ? load.driverAmendments.find(
          (entry: any) => String(entry?._id ?? "") === amendmentId,
        )
      : null;

    try {
      const dispatcher = await resolveActiveDispatcherForLoad(
        load,
        user._id.toString(),
      );
      if (dispatcher) {
        await safeCreateNotificationLoose({
          userId: dispatcher._id.toString(),
          organizationId: String(load.organizationId),
          type: "load_amendment_acknowledged",
          title: "Driver Acknowledged Load Update",
          message: `${user.name} acknowledged the latest material changes for load ${load.loadNumber}.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            amendmentId,
            driverId: user._id.toString(),
            route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
          },
        });
      }
    } catch (error) {
      logger.error(
        { error, loadId, amendmentId },
        "Non-fatal: failed to notify dispatcher about Load Update acknowledgement",
      );
    }

    emitToUser(user._id.toString(), "driver:loads_updated", {
      loadId: load._id.toString(),
      amendmentId,
      amendmentStatus: "acknowledged",
    });

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          amendmentId,
          acknowledgedAt: acknowledged?.acknowledgedAt ?? acknowledgedAt,
        },
        "Load Update acknowledged",
      ),
    );
  },
);

// GET /api/driver-tracking/drivers/:driverId/profile
// Permission-aware Driver Review Center projection. The server decides exactly
// which fields can leave the API for this viewer; React never receives secrets
// that the viewer is not authorized to access.
const getDriverComplianceProfile = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const viewer = getUser(req);
  const driverId = String(req.params.driverId || "").trim();
  const access = await resolveDriverReviewAccess({
    viewer,
    organizationId: req.orgId,
    organizationRole: req.orgRole,
    driverId,
  });
  assertDriverReviewCenterAccess(access);

  const profile: any = await DriverProfile.findOne({ userId: driverId })
    .populate("userId", "name email avatar personalInfo.phone")
    .lean();

  if (!profile) throw new ApiError(404, DRIVER_PROFILE_NOT_FOUND);

  const rawDocuments = Array.isArray(profile.documents) ? profile.documents : [];
  const uploadedTypes = new Set(rawDocuments.map((document: any) => document.type));
  const uploadedCount = REQUIRED_COMPLIANCE_DOCS.filter((type) =>
    uploadedTypes.has(type),
  ).length;
  const complianceSummary = {
    uploadedCount,
    totalRequired: REQUIRED_COMPLIANCE_DOCS.length,
    percentage: Math.round(
      (uploadedCount / Math.max(1, REQUIRED_COMPLIANCE_DOCS.length)) * 100,
    ),
    missingTypes: REQUIRED_COMPLIANCE_DOCS.filter(
      (type) => !uploadedTypes.has(type),
    ),
  };

  const documentFact = (type: string) => {
    const candidates = rawDocuments.filter((document: any) => document.type === type);
    const approved = candidates.find(
      (document: any) => document.verified || document.reviewStatus === "approved",
    );
    const rejected = candidates.find(
      (document: any) => document.reviewStatus === "rejected",
    );
    const document = approved || rejected || candidates[0];
    if (!document) return { status: "missing" as const, expiresAt: null };
    return {
      status: document.verified || document.reviewStatus === "approved"
        ? ("approved" as const)
        : document.reviewStatus === "rejected"
          ? ("rejected" as const)
          : ("pending" as const),
      expiresAt: document.expiresAt ?? null,
    };
  };

  const daysUntil = (value: unknown) => {
    if (!value) return null;
    const time = new Date(String(value)).getTime();
    if (!Number.isFinite(time)) return null;
    return Math.ceil((time - Date.now()) / 86_400_000);
  };

  const expiringSoon = [
    profile.licenseExpirationDate,
    profile.medicalCardExpirationDate,
    profile.insuranceExpirationDate,
  ].some((value) => {
    const days = daysUntil(value);
    return days != null && days >= 0 && days <= 30;
  });
  // Worked out from the dates now: once a date has passed it's "expired",
  // even if the profile hasn't been saved since (the stored flag can lag).
  const complianceExpired = isComplianceExpiredAt(profile);
  const expiryItems = complianceExpiryItems(profile);
  const expiredItems = expiryItems.filter((item) => item.expired);
  const expiringSoonItems = expiryItems.filter((item) => !item.expired && item.daysLeft <= 30);

  const requiredReviewNeedsAttention = REQUIRED_COMPLIANCE_DOCS.some(
    (type) => documentFact(type).status !== "approved",
  );
  const complianceState = complianceExpired || requiredReviewNeedsAttention
    ? "needs_attention"
    : expiringSoon
      ? "expiring_soon"
      : "valid";
  // Each warning names the credential and says what to do next. Both the
  // operational and the full (administrative) review views include them; only
  // people allowed to open the Driver Review Center see either view.
  const complianceWarnings = [
    ...(expiredItems.length
      ? [
          `Expired: ${describeComplianceItems(expiredItems)}. Ask the driver to replace the expired ${expiredItems.length > 1 ? "documents with the renewed ones" : "document with the renewed one"} on the Documents page of the Driver Portal. This warning clears once the renewal is approved.`,
        ]
      : []),
    ...(requiredReviewNeedsAttention
      ? [
          "Some required documents are missing, waiting for review, or were rejected. Review the documents below, and ask the driver to upload any that are missing or rejected.",
        ]
      : []),
    ...(expiringSoonItems.length
      ? [
          `Expiring within 30 days: ${describeComplianceItems(expiringSoonItems)}. Remind the driver to renew and upload the new ${expiringSoonItems.length > 1 ? "documents" : "document"} before then.`,
        ]
      : []),
  ];

  const userObject = profile.userId && typeof profile.userId === "object"
    ? profile.userId
    : null;
  const driverName = userObject?.name || [profile.firstName, profile.lastName].filter(Boolean).join(" ") || "Driver";

  const accessProjection = {
    level: access.level,
    canOpenReviewCenter: access.canOpenReviewCenter,
    canReviewDocuments: access.canReviewDocuments,
    canViewDocumentContents: access.canViewDocumentContents,
    canViewReviewHistory: access.canViewReviewHistory,
    canFinalizeVerification: access.canFinalizeVerification,
    hasActiveLoadRelationship: access.hasActiveLoadRelationship,
    activeLoads: access.activeLoads,
    reason: access.reason,
  };

  const baseData: Record<string, any> = {
    access: accessProjection,
    driver: {
      id: driverId,
      name: driverName,
      avatar: userObject?.avatar ?? null,
    },
    verificationStatus: profile.verificationStatus,
    operationalStatus: profile.operationalStatus,
    profileCompletionScore: Number(profile.profileCompletionScore ?? 0),
    isComplianceExpired: complianceExpired,
    complianceState,
    equipment: {
      trailerType: profile.trailerType,
      maxVehicleCapacity: profile.maxVehicleCapacity,
      truckMake: profile.truckMake,
      truckModel: profile.truckModel,
      trailerMake: profile.trailerMake,
      trailerModel: profile.trailerModel,
      specialFeatures: Array.isArray(profile.specialFeatures) ? profile.specialFeatures : [],
    },
  };

  if (access.level === "DISPATCH_LIMITED") {
    return res.status(200).json(
      new ApiResponse(200, baseData, "Driver Review Center limited profile fetched"),
    );
  }

  if (access.level === "DISPATCH_ACTIVE_LOAD" || access.level === "OPERATIONAL_ONLY") {
    const protectedData = {
      ...baseData,
      contact: {
        email: userObject?.email || undefined,
        phone: profile.phone || userObject?.personalInfo?.phone || undefined,
      },
      credentialFacts: {
        cdl: {
          review: documentFact("drivers_license"),
          state: profile.licenseState,
          expiresAt: profile.licenseExpirationDate ?? null,
        },
        medicalCard: {
          review: documentFact("medical_card"),
          expiresAt: profile.medicalCardExpirationDate ?? null,
        },
        insurance: {
          review: documentFact("insurance_certificate"),
          provider: profile.insuranceProvider,
          expiresAt: profile.insuranceExpirationDate ?? null,
        },
      },
      complianceWarnings,
    };

    const relationshipLoad = access.activeLoads[0];
    await recordDriverReviewEvent({
      driverId,
      actor: viewer,
      action: "protected_compliance_opened",
      targetType: "access",
      organizationId: req.orgId,
      loadId: relationshipLoad?.id,
      loadNumber: relationshipLoad?.loadNumber,
      metadata: { accessLevel: access.level },
    });

    return res.status(200).json(
      new ApiResponse(200, protectedData, "Driver Review Center operational profile fetched"),
    );
  }

  const documents = rawDocuments.map((document: any) => ({
    _id: document._id ? String(document._id) : undefined,
    type: document.type,
    label: document.label,
    fileName: document.fileName,
    fileSize: Number(document.fileSize || 0),
    mimeType: document.mimeType,
    uploadedAt: document.uploadedAt ?? null,
    expiresAt: document.expiresAt ?? null,
    verified: Boolean(document.verified),
    reviewStatus: document.reviewStatus,
    verifiedBy: document.verifiedBy ? String(document.verifiedBy) : undefined,
    verifiedAt: document.verifiedAt ?? null,
    rejectionReason: document.rejectionReason ?? undefined,
    rejectedAt: document.rejectedAt ?? null,
    fileAvailable: Boolean(document.fileKey || document.fileUrl),
    // Saved at a public link before private storage: admins only (see the file route).
    legacyPublicFile: /^https?:\/\//i.test(String(document.fileKey || document.fileUrl || "")),
    fileEndpoint: document._id
      ? `/api/driver-tracking/drivers/${encodeURIComponent(driverId)}/documents/${encodeURIComponent(String(document._id))}/file`
      : undefined,
  }));

  const baseEligibility = evaluateDriverVerificationEligibility(profile);
  const latestDriverRequest: any = await DriverRequest.findOne({
    driverUserId: driverId,
  })
    .sort({ createdAt: -1 })
    .select("status reviewedAt")
    .lean();
  const accountRequestRejected = latestDriverRequest?.status === "rejected";
  const eligibility = accountRequestRejected
    ? {
        ...baseEligibility,
        eligible: false,
        blockers: [
          ...baseEligibility.blockers,
          "Latest Driver Account application is rejected; a new pending application is required",
        ],
      }
    : baseEligibility;
  const reviewHistory = await listDriverReviewEvents(driverId);

  const adminData = {
    ...baseData,
    driver: {
      ...baseData.driver,
      email: userObject?.email || undefined,
      phone: profile.phone || userObject?.personalInfo?.phone || undefined,
    },
    information: {
      firstName: profile.firstName,
      lastName: profile.lastName,
      phone: profile.phone,
      address: profile.address,
      city: profile.city,
      state: profile.state,
      zipCode: profile.zipCode,
      ssnLast4: profile.ssnLast4,
      backgroundCheckConsent: Boolean(profile.backgroundCheckConsent),
      backgroundCheckConsentDate: profile.backgroundCheckConsentDate ?? null,
    },
    agreement: {
      accepted: Boolean(profile.verificationAgreement),
      acceptedAt: profile.verificationAgreementDate ?? null,
    },
    credentialFacts: {
      cdl: {
        review: documentFact("drivers_license"),
        state: profile.licenseState,
        expiresAt: profile.licenseExpirationDate ?? null,
      },
      medicalCard: {
        review: documentFact("medical_card"),
        expiresAt: profile.medicalCardExpirationDate ?? null,
      },
      insurance: {
        review: documentFact("insurance_certificate"),
        provider: profile.insuranceProvider,
        expiresAt: profile.insuranceExpirationDate ?? null,
      },
    },
    credentials: {
      driversLicenseNumber: profile.driversLicenseNumber,
      licenseState: profile.licenseState,
      licenseExpirationDate: profile.licenseExpirationDate ?? null,
      medicalCardExpirationDate: profile.medicalCardExpirationDate ?? null,
      insuranceProvider: profile.insuranceProvider,
      insurancePolicyNumber: profile.insurancePolicyNumber,
      insuranceExpirationDate: profile.insuranceExpirationDate ?? null,
      dotNumber: profile.dotNumber,
      mcNumber: profile.mcNumber,
    },
    equipment: {
      ...baseData.equipment,
      customTrailerName: profile.customTrailerName,
      truckYear: profile.truckYear,
      truckColor: profile.truckColor,
      vin: profile.vin,
      plateNumber: profile.plateNumber,
      gvwr: profile.gvwr,
      engineType: profile.engineType,
      trailerYear: profile.trailerYear,
      trailerLength: profile.trailerLength,
      trailerAxles: profile.trailerAxles,
      trailerGvwr: profile.trailerGvwr,
      rigHeightInches: profile.rigHeightInches,
      rigLengthFeet: profile.rigLengthFeet,
      hitchType: profile.hitchType,
    },
    logistics: {
      serviceRadius: profile.serviceRadius ?? null,
      preferredRoutes: Array.isArray(profile.preferredRoutes) ? profile.preferredRoutes : [],
      availableDays: Array.isArray(profile.availableDays) ? profile.availableDays : [],
      homeBase: profile.homeBase
        ? {
            address: profile.homeBase.address || "",
            city: profile.homeBase.city || "",
            state: profile.homeBase.state || "",
            zip: profile.homeBase.zip || "",
          }
        : undefined,
    },
    complianceSummary,
    complianceWarnings,
    documents,
    eligibility,
    accountApplicationStatus: latestDriverRequest?.status ?? null,
    reviewHistory,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };

  return res.status(200).json(
    new ApiResponse(200, adminData, "Driver Review Center admin profile fetched"),
  );
});

// GET /api/driver-tracking/drivers/:driverId/documents/:documentId/file
// Document bytes are streamed only after server-side reviewer authorization.
const getDriverReviewDocumentFile = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const viewer = getUser(req);
  const driverId = String(req.params.driverId || "").trim();
  const documentId = String(req.params.documentId || "").trim();
  const access = await resolveDriverReviewAccess({
    viewer,
    organizationId: req.orgId,
    organizationRole: req.orgRole,
    driverId,
  });
  if (!access.canViewDocumentContents) {
    throw new ApiError(403, "You don't have permission to view this driver's documents. Only authorized Driver Verification reviewers can open them.");
  }

  const profile: any = await DriverProfile.findOne({ userId: driverId });
  if (!profile) throw new ApiError(404, DRIVER_PROFILE_NOT_FOUND);
  const document: any = profile.documents.find(
    (item: any) => item._id?.toString() === documentId,
  );
  if (!document) throw new ApiError(404, DOCUMENT_NOT_FOUND);

  const storageKey = String(document.fileKey || document.fileUrl || "").trim();
  if (!storageKey) throw new ApiError(404, DOCUMENT_FILE_UNAVAILABLE);

  if (/^https?:\/\//i.test(storageKey)) {
    // Older documents were saved at a public link before private storage was
    // used. Opening one hands the reviewer that link, so only admins may.
    if (!["admin", "super_admin"].includes(String(viewer.role))) {
      throw new ApiError(
        403,
        "This is an older document saved before secure storage was added. For privacy, only an admin can open it.",
      );
    }
    await recordDriverReviewEvent({
      driverId,
      actor: viewer,
      action: "document_viewed",
      targetType: "document",
      targetId: documentId,
      organizationId: req.orgId,
      metadata: { documentType: document.type, documentLabel: document.label },
    });
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    return res.redirect(storageKey);
  }

  const file = await storageService.streamPrivateFile(storageKey);
  if (!file) throw new ApiError(404, DOCUMENT_FILE_UNAVAILABLE);

  await recordDriverReviewEvent({
    driverId,
    actor: viewer,
    action: "document_viewed",
    targetType: "document",
    targetId: documentId,
    organizationId: req.orgId,
    metadata: { documentType: document.type, documentLabel: document.label },
  });

  const safeFileName = String(
    document.fileName || document.label || "driver-document",
  ).replace(/[\r\n"]/g, "_");
  res.setHeader(
    "Content-Type",
    document.mimeType || file.contentType || "application/octet-stream",
  );
  res.setHeader("Content-Disposition", `inline; filename="${safeFileName}"`);
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");

  file.stream.on("error", (error) => {
    logger.error(
      { error, driverId, documentId, viewerId: viewer._id.toString() },
      "Driver Review document stream failed",
    );
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  file.stream.pipe(res);
});

const approveDriverReviewDocument = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const viewer = getUser(req);
  const driverId = String(req.params.driverId || "").trim();
  const documentId = String(req.params.documentId || "").trim();
  const access = await resolveDriverReviewAccess({
    viewer,
    organizationId: req.orgId,
    organizationRole: req.orgRole,
    driverId,
  });
  assertDriverReviewMutationAccess(access);

  const profile = await reviewDriverDocument({
    driverId,
    documentId,
    reviewer: viewer,
    organizationId: req.orgId,
    decision: "approved",
    expectedUploadedAt: req.body?.expectedUploadedAt,
  });
  return res.status(200).json(
    new ApiResponse(200, profile, "Document approved"),
  );
});

const rejectDriverReviewDocument = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const viewer = getUser(req);
  const driverId = String(req.params.driverId || "").trim();
  const documentId = String(req.params.documentId || "").trim();
  const access = await resolveDriverReviewAccess({
    viewer,
    organizationId: req.orgId,
    organizationRole: req.orgRole,
    driverId,
  });
  assertDriverReviewMutationAccess(access);

  const reason = String(req.body?.reason || "").trim();
  const profile = await reviewDriverDocument({
    driverId,
    documentId,
    reviewer: viewer,
    organizationId: req.orgId,
    decision: "rejected",
    reason,
    expectedUploadedAt: req.body?.expectedUploadedAt,
  });
  return res.status(200).json(
    new ApiResponse(200, profile, "Document rejected"),
  );
});

const approveDriverReview = asyncHandler(async (req: ExpressRequest, res: ExpressResponse) => {
  const viewer = getUser(req);
  const driverId = String(req.params.driverId || "").trim();
  const access = await resolveDriverReviewAccess({
    viewer,
    organizationId: req.orgId,
    organizationRole: req.orgRole,
    driverId,
  });
  assertDriverReviewMutationAccess(access);

  const result = await approveDriverVerification({
    driverId,
    reviewer: viewer,
    organizationId: req.orgId,
    expectedUpdatedAt: req.body?.expectedUpdatedAt,
  });
  return res.status(200).json(
    new ApiResponse(200, result, "Driver Verification approved"),
  );
});

export default {
  heartbeat,
  markLocationOffline,
  getActiveDrivers,
  getDriverComplianceProfile,
  getDriverReviewDocumentFile,
  approveDriverReviewDocument,
  rejectDriverReviewDocument,
  approveDriverReview,
  getDashboardStats,
  getPendingLoadRequests,
  previewDriverLoadCompatibility,
  getDriverAlertContext,
  sendDriverAlert,
  respondToDriverAlert,
  assignLoad,
  reassignLoad,
  removeLoad,
  getMyLoads,
  getMyRequests,
  getAvailableLoads,
  getLoadDetail,
  getLoadAssignmentHistory,
  getLoadTripHistory,
  requestLoad,
  approveLoadRequest,
  rejectLoadRequest,
  reconfirmAssignment,
  acceptLoad,
  markPickedUp,
  startRoute,
  markArrived,
  completeDelivery,
  markLoadDeliveredByDispatch,
  cancelLoad,
  requestLoadRelease,
  cancelReleaseRequest,
  rejectReleaseRequest,
  acknowledgeLoadAmendment,
  markLoadChangesSeen,
  dropLoad,
};