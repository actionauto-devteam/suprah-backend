    import { Request, Response } from "express";
    import mongoose from "mongoose";
    import { asyncHandler } from "../utils/asyncHandler";
    import { ApiResponse } from "../utils/ApiResponse";
    import { ApiError } from "../utils/ApiError";
    import {
      LOAD_NOT_FOUND,
      LOAD_UNAVAILABLE_FOR_DRIVER,
      describeValidationIssues,
    } from "../utils/userMessages";
    import Load from "../models/Load.model";
    import Vehicle from "../models/Vehicle.model";
    import User, { IUser } from "../models/User.model";
    import logger from "../utils/logger";
    import { createLoadSchema, calculateRateSchema, updateLoadSchema, MAX_TRAILER_VEHICLES } from "../validations/load.validation";
    import { GPS_TRACKING_LOAD_STATUSES } from "../constants/loadStatus";
    import {
      getCoordinatesForPair,
      calculateDistance,
      calculateRate,
      calculateETA,
    } from "../utils/calculations";
    import { storageService, BucketType } from "../services/storage.service";
    import { INSPECTION_PHOTO_CHANGED, inspectionPhotoFilter } from "../utils/inspectionPhotoReplace";
    import { containsText, queryText } from "../services/marketplaceQuery";
    import { getSignedProofUrl } from "../utils/signedUrlCache";
    import {
      omitConditionReportsFromList,
      presentConditionReportsForStaff,
    } from "../services/loadConditionReport.service";
    import {
      collectLoadPhotoKeys,
      deletePhotosOfDeletedLoad,
      keyFromSignedPhotoUrl,
      restoreInspectionPhotoKeys,
    } from "../services/loadPhotoStorage.service";
    import { notifyOrgAdmins, safeCreateNotification } from "../utils/safeNotification";
    import { withStopPoint } from "../services/loadStopPoint.service";
    import { notificationTemplates } from "../utils/notificationTemplates";
    import { getSocketIO } from "../utils/socketEmitter";
    import activityService from "../services/activity.service";
    import emailService from "../services/email.service";
    import Quote from "../models/Quote.model";
    import { applyQuotePhotos, quoteIdsNeedingPhotos } from "../utils/loadQuotePhoto";
    import { announceReopenedQuotes, reopenQuotesOfDeletedLoads } from "../services/quoteReopen.service";
    import { findLoadQuoteOrigin } from "../services/quoteLeadLink.service";
    import { addLoadCarToGarage, loadGarageState } from "../services/loadGarageTransfer.service";
    import {
      BILLING_PRIVATE_FIELDS,
      afterLoadCancelled,
      afterPricingSaved,
      issueLoadInvoice,
      issueVehicleInvoice,
      sendVehicleInvoice,
      loadBillingOn,
      loadBillingSummary,
      pricingEditProblem,
      resendLoadInvoice,
      setLoadBilling,
    } from "../services/loadBilling.service";
    import { deliverySummary } from "../services/invoiceDelivery.service";
    import { signalSuprahPayChange } from "../utils/suprahPayLive";
    import { billingFromInput, carrierPayOf, invoiceTermsFor, vehicleInvoiceTerms } from "../utils/loadBilling";
    import { dealershipForPayments, paymentLimitProblem } from "../services/suprahPaySettings.service";
    import {
      buildLoadMaterialChanges,
      getLoadAcceptanceMaterialVersion,
    } from "../services/loadAcceptanceMaterial.service";
    import {
      appendLoadLifecycleOutbox,
      createLoadLifecycleOutboxEvent,
      flushLoadLifecycleOutboxAfterRequest,
    } from "../services/loadLifecycleOutbox.service";
    import {
      canStaffDeleteLoad,
      checkDeliveryConfirmation,
      checkProofOfDeliverySubmission,
      staffDeleteBlockedMessage,
      staffDeletableLoadFilter,
    } from "../services/loadLifecyclePolicy";
    import { announceNewBoardLoad, markNewLoadAlertsUnavailable } from "../services/newLoadAlert.service";
    import { findVehicleShipping } from "../services/vehicleShipping.service";


    const getUser = (req: Request) => req.user as IUser;

    const escapeRegex = (value: string) =>
      value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const normalizeListQuery = (value: unknown) =>
      typeof value === "string" ? value.trim().slice(0, 120) : "";

    const TRANSPORTATION_TIME_ZONE = "America/Denver";

    const mountainDatePartsFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: TRANSPORTATION_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });

    function partsToDateKey(parts: Intl.DateTimeFormatPart[]) {
      const values: Record<string, string> = {};
      for (const part of parts) {
        if (part.type !== "literal") values[part.type] = part.value;
      }
      return `${values.year}-${values.month}-${values.day}`;
    }

    function mountainTodayDateKey() {
      return partsToDateKey(
        mountainDatePartsFormatter.formatToParts(new Date()),
      );
    }

    /** Preserve date-only Load schedule fields as YYYY-MM-DD business dates. */
    function scheduleDateKey(value: unknown): string | null {
      if (!value) return null;

      const raw =
        value instanceof Date
          ? value.toISOString()
          : String(value).trim();

      const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!match) return null;
      return `${match[1]}-${match[2]}-${match[3]}`;
    }

    function formatScheduleDate(value: unknown) {
      const key = scheduleDateKey(value);
      if (!key) return "N/A";
      const [year, month, day] = key.split("-").map(Number);
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(new Date(Date.UTC(year, month - 1, day, 12, 0, 0)));
    }

    /**
     * Convert an America/Denver wall-clock boundary to its UTC instant without
     * depending on the API server's local timezone. The second pass corrects for
     * MDT/MST offset differences.
     */
    function mountainWallTimeToUtc(
      year: number,
      monthIndex: number,
      day: number,
      hour = 0,
      minute = 0,
      second = 0,
    ) {
      const targetWallUtc = Date.UTC(
        year,
        monthIndex,
        day,
        hour,
        minute,
        second,
      );
      let instant = new Date(targetWallUtc);

      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: TRANSPORTATION_TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });

      for (let index = 0; index < 2; index += 1) {
        const values: Record<string, string> = {};
        for (const part of formatter.formatToParts(instant)) {
          if (part.type !== "literal") values[part.type] = part.value;
        }

        const renderedWallUtc = Date.UTC(
          Number(values.year),
          Number(values.month) - 1,
          Number(values.day),
          Number(values.hour),
          Number(values.minute),
          Number(values.second),
        );

        instant = new Date(
          instant.getTime() + (targetWallUtc - renderedWallUtc),
        );
      }

      return instant;
    }

    function mountainMonthUtcRange(year: number, month: number) {
      return {
        start: mountainWallTimeToUtc(year, month - 1, 1),
        end: mountainWallTimeToUtc(year, month, 1),
      };
    }

    // ── Inspect step: sign each vehicle's private-bucket inspection photo key
    // the same way proofOfDelivery.imageUrl is signed — an unsigned key is not
    // directly viewable against the PRIVATE bucket. ──
    async function signInspectionPhotos(load: Record<string, any>) {
      const vehicles = load?.vehicles;
      if (!Array.isArray(vehicles) || !vehicles.length) return;
      await Promise.all(
        vehicles.map(async (v: any) => {
          if (v?.inspectionPhotoUrl) {
            // Loads edited before the fix below may have stored an (expired)
            // signed link; sign its storage key again so the photo still opens.
            const key = keyFromSignedPhotoUrl(v.inspectionPhotoUrl) ?? v.inspectionPhotoUrl;
            const signed = await getSignedProofUrl(key);
            if (signed) v.inspectionPhotoUrl = signed;
          }
        }),
      );
    }

    async function signPickupProof(load: Record<string, any>) {
      const proof = load?.proofOfPickup;
      if (!proof?.imageUrl) return;
      const signed = await getSignedProofUrl(proof.imageUrl);
      if (signed) proof.imageUrl = signed;
    }

    // ─── Inventory Image Enrichment ───────────────────────────────────────────────
    // Load vehicles only persist vin/year/make/model — real photos live on the
    // Vehicle (inventory) collection in `images[]`. This helper batch-resolves
    // inventory matches (by vehicleId first, then VIN fallback) for a page of
    // loads and attaches `imageUrl` to each load vehicle so the frontend can
    // render actual vehicle photos instead of a stock placeholder.
    // One query per request regardless of page size.

    const attachInventoryImages = async (
      loads: Array<Record<string, any>>,
      organizationId: string,
    ): Promise<void> => {
      const idSet = new Set<string>();
      const vinSet = new Set<string>();

      for (const load of loads) {
        for (const v of load?.vehicles ?? []) {
          if (!v) continue;
          if (v.vehicleId) idSet.add(String(v.vehicleId));
          if (v.vin) vinSet.add(String(v.vin).toUpperCase().trim());
        }
      }

      const or: Record<string, unknown>[] = [];
      if (idSet.size) or.push({ _id: { $in: Array.from(idSet) } });
      if (vinSet.size) or.push({ vin: { $in: Array.from(vinSet) } });

      try {
        // A load with no VIN or inventory car skips the inventory lookup.
        const inventory = !or.length ? [] : await Vehicle.find({ organizationId, isDeleted: false, $or: or })
          .select("vin images exteriorColor")
          .lean();

        const byId = new Map(inventory.map((v) => [String(v._id), v]));
        const byVin = new Map(
          inventory
            .filter((v) => v.vin)
            .map((v) => [String(v.vin).toUpperCase().trim(), v]),
        );

        for (const load of loads) {
          for (const v of load?.vehicles ?? []) {
            if (!v) continue;
            const match =
              (v.vehicleId && byId.get(String(v.vehicleId))) ||
              (v.vin && byVin.get(String(v.vin).toUpperCase().trim()));
            const image = match?.images?.[0];
            if (image) v.imageUrl = image;
            if (!v.color && match?.exteriorColor) v.color = match.exteriorColor;
          }
        }
      } catch (err) {
        // Non-fatal: loads render without photos rather than failing the request
        logger.error({ err, organizationId }, "Failed to attach inventory images to loads");
      }

      // A car that isn't in this dealership's inventory (e.g. a customer's own
      // car) keeps the photo from the quote the load was made from. One query
      // per request, and only this dealership's quotes.
      const quoteIds = quoteIdsNeedingPhotos(loads);
      if (!quoteIds.length) return;
      try {
        const quotes = await Quote.find({
          _id: { $in: quoteIds },
          organizationId,
          vehicleImage: { $exists: true, $nin: [null, ""] },
        })
          .select("vehicleImage vin vehicleId")
          .lean();
        applyQuotePhotos(loads, new Map(quotes.map((quote) => [String(quote._id), quote])));
      } catch (err) {
        logger.error({ err, organizationId }, "Failed to attach quote photos to loads");
      }
    };


    const lookupVin = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;
      const vin = req.params.vin?.toUpperCase().trim();

      if (!vin || vin.length > 17) {
        throw new ApiError(400, "That VIN isn't valid. A VIN has 17 letters and numbers (no I, O or Q). Check it and try again.");
      }

      const vehicle = await Vehicle.findOne({ vin, organizationId, isDeleted: false }).lean();

      if (!vehicle) {
        throw new ApiError(404, "No vehicle with that VIN is in your inventory. Check the VIN, or enter the vehicle details manually.");
      }

      return res.status(200).json(
        new ApiResponse(200, {
          year: vehicle.year,
          make: vehicle.make,
          model: vehicle.modelName,
          color: vehicle.exteriorColor || "",
          condition: vehicle.status === "In Recon" ? "Inoperable" : "Operable",
        }, "Vehicle found in inventory")
      );
    });


    const calculateLoadRate = asyncHandler(async (req: Request, res: Response) => {
      const parsed = calculateRateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(400, describeValidationIssues(parsed.error.issues));
      }

      const { pickupZip, deliveryZip, vehicles, trailerType } = parsed.data;

      const [pickupCoords, deliveryCoords] = await getCoordinatesForPair(pickupZip, deliveryZip);

      if (!pickupCoords) throw new ApiError(400, `We couldn't find the pickup ZIP code ${pickupZip}. Check the ZIP code and try again.`);
      if (!deliveryCoords) throw new ApiError(400, `We couldn't find the delivery ZIP code ${deliveryZip}. Check the ZIP code and try again.`);

      const miles = calculateDistance(
        pickupCoords.lat, pickupCoords.lon,
        deliveryCoords.lat, deliveryCoords.lon
      );

      const units = vehicles.length || 1;
      const hasEnclosed = trailerType.toLowerCase().includes("enclosed");
      const hasInoperable = vehicles.some((v) => v.condition === "Inoperable");

      const rate = calculateRate(miles, units, hasEnclosed, hasInoperable);
      const eta = calculateETA(miles);

      return res.status(200).json(
        new ApiResponse(200, { miles, estimatedRate: rate, eta }, "Rate calculated")
      );
    });

    // ─── Create Load ──────────────────────────────────────────────────────────────

    const createLoad = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;

      const parsed = createLoadSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(400, describeValidationIssues(parsed.error.issues));
      }

      const { postType, pickupLocation, deliveryLocation, vehicles, trailerType, dates, additionalInfo, contract, pricing: clientPricing, soldOnDelivery } = parsed.data;

      const pricingEnabled = clientPricing?.isPricingEnabled !== false;

      // Compute route mileage server-side for operations. The estimated financial
      // rate is stored only when Dispatch chose to include pricing.
      let computedMiles: number | undefined;
      let estimatedRate: number | undefined;
      let pricingWarning: string | undefined;
      try {
        const [pc, dc] = await getCoordinatesForPair(pickupLocation.zip, deliveryLocation.zip);
        if (pc && dc) {
          computedMiles = calculateDistance(pc.lat, pc.lon, dc.lat, dc.lon);
          const units = vehicles.length || 1;
          const hasEnclosed = trailerType.toLowerCase().includes("enclosed");
          const hasInoperable = vehicles.some((v) => v.condition === "Inoperable");
          if (pricingEnabled) {
            estimatedRate = calculateRate(computedMiles, units, hasEnclosed, hasInoperable);
          }
        } else if (pricingEnabled) {
          pricingWarning =
            postType === "assign-carrier"
              ? "Could not compute route mileage. Total Driver Pay was saved as entered."
              : "Could not compute miles and rate from ZIP codes. Set carrier pay manually.";
        }
      } catch {
        if (pricingEnabled) {
          pricingWarning =
            postType === "assign-carrier"
              ? "Could not compute route mileage. Total Driver Pay was saved as entered."
              : "Could not compute miles and rate from ZIP codes. Set carrier pay manually.";
        }
      }

      // Load Board keeps the dispatcher's persisted $/mi rate. Assign Carrier
      // ignores this field and treats carrierPayAmount as the authoritative total.
      // NOTE: requires `pricePerMile` in createLoadSchema's pricing shape,
      // otherwise zod strips it before we get here (see load.validation.ts).
      const rawPpm = (clientPricing as any)?.pricePerMile;
      const pricePerMile =
        typeof rawPpm === "number" && Number.isFinite(rawPpm) && rawPpm >= 0
          ? rawPpm
          : undefined;

      const pricing = !pricingEnabled
        ? {
            miles: computedMiles,
            isPricingEnabled: false,
            // Keep the visibility preference for a later edit, but no compensation
            // fields are persisted while pricing is intentionally skipped.
            isVisibleToDriver: clientPricing?.isVisibleToDriver !== false,
          }
        : postType === "assign-carrier"
          ? {
              miles: computedMiles,
              estimatedRate,
              // Direct assignment uses one authoritative, dispatcher-entered total.
              // Do not derive or persist load-board-only pricing inputs here.
              carrierPayAmount: clientPricing?.carrierPayAmount,
              isPricingEnabled: true,
              isVisibleToDriver: clientPricing?.isVisibleToDriver !== false,
            }
          : {
              miles: computedMiles,
              estimatedRate,
              pricePerMile,
              carrierPayAmount: clientPricing?.carrierPayAmount,
              copCodAmount: clientPricing?.copCodAmount ?? 0,
              isPricingEnabled: true,
              isVisibleToDriver: clientPricing?.isVisibleToDriver !== false,
              // balanceAmount computed automatically by pre-save hook in the model
            };

      const contractWithTimestamp = contract?.agreedToTerms
        ? { ...contract, signedAt: new Date() }
        : contract;

      // Who pays for shipping (SuprahPay, 2026-11-25), for dealerships with
      // SuprahPay on. Pricing skipped: settled outside Suprah, the staff pay
      // the driver directly. A car sold to the person receiving it (2026-11-26):
      // the dealership also invoices them the car's price and sales tax.
      // Checked before anything is saved.
      let billing: Record<string, unknown> | undefined;
      if (await loadBillingOn(organizationId)) {
        const dealership = await dealershipForPayments(organizationId);
        const decided = billingFromInput((parsed.data as any).billing, pricing as any, {
          soldToReceiver: soldOnDelivery === true,
          defaultTaxRate: dealership.defaultTaxRate,
        });
        if (!decided.ok) throw new ApiError(400, decided.message);
        billing = decided.billing.outside
          ? { outside: true }
          : { ...decided.billing, decidedAt: new Date(), decidedBy: user._id };
        const terms = invoiceTermsFor(decided.billing, pricing as any);
        if (terms) {
          const limit = paymentLimitProblem(terms.amount, dealership.maxPaymentAmount);
          if (limit) throw new ApiError(400, `The shipping invoice couldn't be sent: ${limit.charAt(0).toLowerCase()}${limit.slice(1)}`);
        }
        const car = vehicleInvoiceTerms(decided.billing);
        if (car) {
          const limit = paymentLimitProblem(car.amount, dealership.maxPaymentAmount);
          if (limit) throw new ApiError(400, `The car's invoice couldn't be sent: ${limit.charAt(0).toLowerCase()}${limit.slice(1)}`);
        }
        // Cash on delivery: the driver collects their whole pay in cash. SuprahPay: no cash.
        const pay = carrierPayOf(pricing as any);
        if (pay !== null && decided.billing.method && postType === "load-board") {
          (pricing as any).copCodAmount = decided.billing.method === "suprahpay" ? 0 : pay;
        }
      }

      // Validation 1: Check for duplicate VINs
      const vins = vehicles?.map((v: any) => v.vin).filter(Boolean) || [];
      if (new Set(vins).size !== vins.length) {
        return res.status(400).json({
          success: false,
          error: 'Duplicate VINs not allowed',
          message: 'The same VIN is entered on more than one vehicle. Each vehicle on a load needs its own VIN; remove or correct the duplicate.',
          code: 'DUPLICATE_VIN',
          field: 'vehicles',
        });
      }

      // Validation 2: Vehicle count limits.
      // HARD LIMIT: 20 vehicles per load (applies to both load-board and
      // assign-carrier). Per-trailer capacity is now a NON-BLOCKING warning —
      // the dispatcher may intentionally post multi-trip or oversized loads,
      // but they're told when the selected trailer's rated capacity is exceeded.
      const MAX_VEHICLES_PER_LOAD = 20;

      const TRAILER_CAPACITY: Record<string, number> = {
        open_3car_wedge: 3,
        open_2car: 2,
        enclosed_2car: 2,
        enclosed_3car: 3,
        flatbed: 2,
        hotshot: 1,
        dually_flatbed: 1,
        gooseneck: 2,
        lowboy: 1,
        step_deck: 2,
        '9car_stinger': 9,
        '7car_stinger': 7,
        '5car_open': 5,
        rgn: 2,
        double_drop: 2,
        power_only: 0,
        other: MAX_TRAILER_VEHICLES,
      };

      const vehicleCount = vehicles?.length || 0;

      if (vehicleCount > MAX_VEHICLES_PER_LOAD) {
        return res.status(400).json({
          success: false,
          error: `Max ${MAX_VEHICLES_PER_LOAD} vehicles allowed per load`,
          message: `A load can have at most ${MAX_VEHICLES_PER_LOAD} vehicles, and this one has ${vehicleCount}. Split the vehicles into separate loads.`,
          code: 'CAPACITY_EXCEEDED',
          field: 'vehicles',
        });
      }

      let capacityWarning: string | undefined;
      const ratedCapacity = TRAILER_CAPACITY[trailerType];
      if (ratedCapacity !== undefined && vehicleCount > ratedCapacity) {
        capacityWarning = `This load has ${vehicleCount} vehicles but the selected trailer (${trailerType.replace(/_/g, ' ')}) is rated for ${ratedCapacity}. Multiple trips or a larger trailer may be required.`;
      }

      // Validation 3: Check against the Transportation business calendar
      // (America/Denver), never the API server's local date.
      if (dates?.firstAvailable) {
        const selectedDateKey = scheduleDateKey(dates.firstAvailable);
        const todayDateKey = mountainTodayDateKey();

        if (selectedDateKey && selectedDateKey < todayDateKey) {
          return res.status(400).json({
            success: false,
            error: 'Cannot select a date in the past',
          message: 'The First Available date is in the past. Choose today or a later date (Mountain Time).',
            code: 'INVALID_DATE',
            field: 'dates.firstAvailable',
          });
        }
      }

      // Link load vehicles to inventory by VIN so photos resolve on every fetch.
      // Non-fatal: an unmatched VIN just means no photo enrichment for that unit.
      const vehiclesWithLinks = [...(vehicles ?? [])] as Array<Record<string, any>>;
      if (vins.length) {
        try {
          const inventoryMatches = await Vehicle.find({
            organizationId,
            isDeleted: false,
            vin: { $in: vins.map((v: string) => v.toUpperCase().trim()) },
          })
            .select("vin")
            .lean();
          const vinToId = new Map(
            inventoryMatches.map((v) => [String(v.vin).toUpperCase().trim(), v._id]),
          );
          for (const v of vehiclesWithLinks) {
            if (v.vin && !v.vehicleId) {
              const match = vinToId.get(String(v.vin).toUpperCase().trim());
              if (match) v.vehicleId = match;
            }
          }
        } catch (err) {
          logger.error({ err, orgId: organizationId }, "Non-fatal: failed to link load vehicles to inventory");
        }
      }

      // A stop typed without a map pin gets its spot from the street address
      // (2026-12-01), so every screen and the best route use the same spot.
      const [pickupWithSpot, deliveryWithSpot] = await Promise.all([
        withStopPoint(pickupLocation),
        withStopPoint(deliveryLocation),
      ]);

      const load = await Load.create({
        organizationId,
        orgId: (user as any).orgId,
        createdBy: user._id,
        postType,
        pickupLocation: pickupWithSpot,
        deliveryLocation: deliveryWithSpot,
        vehicles: vehiclesWithLinks,
        trailerType,
        dates,
        pricing,
        additionalInfo,
        contract: contractWithTimestamp,
        ...(soldOnDelivery !== undefined ? { soldOnDelivery } : {}),
        ...(billing ? { billing } : {}),
        status: "Posted",
      });

      // The automatic SuprahPay shipping invoice. The load is saved either way;
      // if the invoice couldn't go out, staff can send it from the load.
      let billingWarning: string | undefined;
      if (billing && !billing.outside && billing.method === "suprahpay") {
        try {
          await issueLoadInvoice(load._id);
        } catch (error) {
          logger.warn({ loadId: String(load._id), err: (error as Error)?.message }, "Load shipping invoice not sent");
          billingWarning = "The load was saved, but its SuprahPay shipping invoice wasn't sent. Open the load and send it from Billing.";
        }
      }
      // The car's invoice from the dealership, when the car is sold to the receiver.
      if (billing && !billing.outside && billing.vehiclePrice) {
        try {
          await issueVehicleInvoice(load._id);
        } catch (error) {
          logger.warn({ loadId: String(load._id), err: (error as Error)?.message }, "Load car invoice not sent");
          const carWarning = "The load was saved, but the car's SuprahPay invoice wasn't sent. Open the load and send it from Billing.";
          billingWarning = billingWarning ? `${billingWarning} ${carWarning}` : carWarning;
        }
      }

      const _io = getSocketIO();
      if (_io) _io.to(`org:${organizationId}`).emit("load:change", { action: "created" });

      // Log activity
      await activityService.logLoadActivity(
        user._id.toString(),
        organizationId,
        'load_posted',
        load._id.toString(),
        `Created load ${load.loadNumber}`
      );

      {
        const { title, message } = notificationTemplates.shipment_created({
          trackingNumber: load.loadNumber,
          customerName: `${load.pickupLocation.city || ''} → ${load.deliveryLocation.city || ''}`.trim(),
        });
        notifyOrgAdmins(organizationId, 'shipment_created', title, message, {
          loadId: load._id.toString(),
          loadNumber: load.loadNumber,
          route: '/transportation?tab=shipments',
        }, user._id.toString()).catch((err) => logger.error(err, 'Failed to notify admins of new load'));
      }

      // Tell drivers who can request it, without delaying the response.
      if (load.additionalInfo?.visibility !== "private") {
        void announceNewBoardLoad(load._id.toString());
      }

      logger.info({ loadId: load._id, loadNumber: load.loadNumber, orgId: organizationId }, 'Load created successfully');

      const warnings = [pricingWarning, capacityWarning, billingWarning].filter(Boolean);
      return res.status(201).json(
        new ApiResponse(
          201,
          {
            load,
            ...(warnings.length ? { warning: warnings.join(' ') } : {}),
          },
          "Load created successfully",
        ),
      );
    });

    // ─── Get Inventory Vehicles (for VIN picker) ──────────────────────────────────
    // GET /api/loads/vehicles?q=search
    // Returns org vehicles for VIN combobox — vin, year, make, model, color only

    const getInventoryVehicles = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;
      // Matched literally (2026-11-17): one value, trimmed and capped, so a
      // repeated "q" or a bracket in a model name can't break the picker.
      const match = containsText(queryText(req.query.q).toUpperCase());

      const filter: Record<string, unknown> = { organizationId, isDeleted: false };
      if (match) {
        filter.$or = [
          { vin: match },
          { make: match },
          { modelName: match },
        ];
      }

      const vehicles = await Vehicle.find(filter)
        .select("vin year make modelName exteriorColor status images")
        .limit(50)
        .lean();

      const data = vehicles.map((v) => ({
        vin: v.vin,
        year: v.year,
        make: v.make,
        model: v.modelName,
        color: v.exteriorColor || "",
        condition: v.status === "In Recon" ? "Inoperable" : "Operable",
        imageUrl: v.images?.[0] || undefined,
      }));

      return res.status(200).json(new ApiResponse(200, data, "Vehicles fetched"));
    });

    // ─── Get Loads (with filters, search, pagination) ────────────────────────────
    // GET /api/loads?status=Posted&q=LD-2026&postType=load-board&page=1&limit=20

    const LOAD_STATUSES = ["Posted", "Assigned", "Accepted", "Picked Up", "In-Transit", "Delivered", "Cancelled"] as const;
    // Draft is queryable for pipeline/history visibility, but remains excluded from
    // the generic update-status allowlist so this visibility fix cannot downgrade
    // an active load back to Draft through PUT /api/loads/:id.
    const LOAD_QUERY_STATUSES = ["Draft", ...LOAD_STATUSES] as const;

    const getLoads = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;

      const isReportRequest = req.query.report === "true";
      const requestedLimit = parseInt(req.query.limit as string) || (isReportRequest ? 5000 : 20);
      const maxLimit = isReportRequest ? 5000 : 100;
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(maxLimit, Math.max(1, requestedLimit));
      const skip = (page - 1) * limit;

      const filter: Record<string, unknown> = { organizationId };

      const status = req.query.status as string | undefined;
      if (status && LOAD_QUERY_STATUSES.includes(status as typeof LOAD_QUERY_STATUSES[number])) {
        filter.status = status;
      }

      const postType = req.query.postType as string | undefined;
      if (postType === "load-board" || postType === "assign-carrier") {
        filter.postType = postType;
      }

      const origin = normalizeListQuery(req.query.origin);
      const destination = normalizeListQuery(req.query.destination);
      const visibility = normalizeListQuery(req.query.visibility).toLowerCase();
      const q = normalizeListQuery(req.query.q);

      const andConditions: Record<string, unknown>[] = [];

      if (visibility === "private") {
        filter["additionalInfo.visibility"] = "private";
      } else if (visibility === "public") {
        // Older Load records may not have an explicit visibility field. The UI
        // already treats those records as Public, so the server-side filter must
        // preserve that same backward-compatible meaning.
        andConditions.push({
          $or: [
            { "additionalInfo.visibility": "public" },
            { "additionalInfo.visibility": { $exists: false } },
            { "additionalInfo.visibility": null },
          ],
        });
      }

      if (origin) {
        const pattern = { $regex: escapeRegex(origin), $options: "i" };
        andConditions.push({
          $or: [
            { "pickupLocation.name": pattern },
            { "pickupLocation.address": pattern },
            { "pickupLocation.city": pattern },
            { "pickupLocation.state": pattern },
            { "pickupLocation.zip": pattern },
            { "pickupLocation.contactName": pattern },
          ],
        });
      }

      if (destination) {
        const pattern = { $regex: escapeRegex(destination), $options: "i" };
        andConditions.push({
          $or: [
            { "deliveryLocation.name": pattern },
            { "deliveryLocation.address": pattern },
            { "deliveryLocation.city": pattern },
            { "deliveryLocation.state": pattern },
            { "deliveryLocation.zip": pattern },
            { "deliveryLocation.contactName": pattern },
          ],
        });
      }

      if (q) {
        // A full load number (LD-YYYYMMDD-###, e.g. from a Driver Tracker link)
        // is matched exactly: text search splits it into words ("LD", the date,
        // the counter) that other load numbers share.
        if (/^LD-\d{8}-\d{3,}$/i.test(q)) {
          filter.loadNumber = q.toUpperCase();
        } else {
          filter.$text = { $search: q };
        }
      }

      if (andConditions.length > 0) {
        filter.$and = andConditions;
      }

      // Report period support. Accepts either month/year or date=YYYY-MM.
      const dateParam = (req.query.date as string | undefined)?.trim();
      const dateMatch = dateParam?.match(/^(\d{4})-(\d{2})$/);
      const year = Number(req.query.year ?? dateMatch?.[1]);
      const month = Number(req.query.month ?? dateMatch?.[2]);

      if (Number.isInteger(year) && Number.isInteger(month) && month >= 1 && month <= 12) {
        // Monthly reports follow the same America/Denver dealership calendar as
        // the Transportation UI, including MDT/MST boundary changes.
        const { start: startDate, end: endDate } =
          mountainMonthUtcRange(year, month);
        filter.createdAt = { $gte: startDate, $lt: endDate };
      }

      const [rawLoads, total, summaryRows] = await Promise.all([
        Load.find(filter)
          // Lists never show the drawn signatures (each can be up to 200 KB):
          // only the load details page does, through getLoadById. Leaving them
          // out keeps Transportation and the Driver Tracker's 15-second
          // refresh light.
          .select("-contract.signatureDataUrl -driverContract.signatureDataUrl")
          .populate("assignedDriverId", "name email phone avatar")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Load.countDocuments(filter),
        Load.aggregate([
          { $match: filter },
          {
            $group: {
              _id: null,
              totalLoads: { $sum: 1 },
              delivered: { $sum: { $cond: [{ $eq: ["$status", "Delivered"] }, 1, 0] } },
              cancelled: { $sum: { $cond: [{ $eq: ["$status", "Cancelled"] }, 1, 0] } },
              totalRevenue: { $sum: { $ifNull: ["$pricing.estimatedRate", 0] } },
              totalCarrierPay: { $sum: { $ifNull: ["$pricing.carrierPayAmount", 0] } },
              totalMiles: { $sum: { $ifNull: ["$pricing.miles", 0] } },
            },
          },
        ]),
      ]);

      // BUSINESS RULE CHANGE: drivers now receive the COMPLETE load record —
      // no simplified/masked version. Drivers need full pickup/delivery contact,
      // pricing, notes, and reference data to perform the transport task.
      const loads = rawLoads;

      // Attach real inventory photos
      await attachInventoryImages(loads as Array<Record<string, any>>, organizationId);

      const loadsWithSignedProofs = await Promise.all(
        loads.map(async (load: any) => {
          if (load.proofOfDelivery?.imageUrl) {
            const signed = await getSignedProofUrl(load.proofOfDelivery.imageUrl);
            if (signed) load.proofOfDelivery.imageUrl = signed;
          }
          await signPickupProof(load);
          await signInspectionPhotos(load);
          omitConditionReportsFromList(load);
          return load;
        }),
      );

      const aggregate = summaryRows[0] ?? {};
      const totalRevenue = aggregate.totalRevenue ?? 0;
      const totalCarrierPay = aggregate.totalCarrierPay ?? 0;
      const summary = {
        totalLoads: aggregate.totalLoads ?? 0,
        delivered: aggregate.delivered ?? 0,
        cancelled: aggregate.cancelled ?? 0,
        totalRevenue,
        totalCarrierPay,
        grossProfit: totalRevenue - totalCarrierPay,
        totalMiles: aggregate.totalMiles ?? 0,
      };

      return res.status(200).json(
        new ApiResponse(
          200,
          {
            loads: loadsWithSignedProofs,
            summary,
            pagination: {
              page,
              limit,
              total,
              totalPages: Math.ceil(total / limit),
              hasMore: page * limit < total,
            },
          },
          "Loads fetched successfully",
        ),
      );
    });

    // ─── Get Load Stats (counts per status) ──────────────────────────────────────
    // GET /api/loads/stats
    // Returns { all, Draft, Posted, Assigned, Accepted, Picked Up, In-Transit, Delivered, Cancelled }

    const getLoadStats = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;

      const postType = req.query.postType as string | undefined;
      const countBy = req.query.countBy as string | undefined;

      const match: Record<string, unknown> = { organizationId };

      if (postType === "load-board" || postType === "assign-carrier") {
        match.postType = postType;
      }

      const countVehicles = countBy === "vehicles";

      // organizationId is stored as String on the Load model — do NOT cast to ObjectId.
      //
      // Normal Transportation stats count LOAD RECORDS.
      // Board stats can request countBy=vehicles, in which case each status count is
      // the number of vehicles contained in matching Board loads instead.
      const agg = await Load.aggregate([
        { $match: match },
        {
          $group: {
            _id: "$status",
            count: {
              $sum: countVehicles
                ? { $size: { $ifNull: ["$vehicles", []] } }
                : 1,
            },
          },
        },
      ]);

      const stats: Record<string, number> = {
        all: 0,
        Draft: 0,
        Posted: 0,
        Assigned: 0,
        Accepted: 0,
        "Picked Up": 0,
        "In-Transit": 0,
        Delivered: 0,
        Cancelled: 0,
      };

      for (const { _id, count } of agg) {
        const numericCount = Number(count ?? 0);
        if (_id && _id in stats) stats[_id] = numericCount;
        stats.all += numericCount;
      }

      return res.status(200).json(
        new ApiResponse(
          200,
          stats,
          countVehicles ? "Vehicle stats fetched" : "Load stats fetched",
        ),
      );
    });

    // ─── Get Load by ID ───────────────────────────────────────────────────────────

    const getLoadById = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;

      const raw = await Load.findOne({ _id: req.params.id, organizationId })
        .select(BILLING_PRIVATE_FIELDS)
        .populate("assignedDriverId", "name email phone avatar")
        .lean();
      if (!raw) throw new ApiError(404, LOAD_NOT_FOUND);

      // BUSINESS RULE CHANGE: no driver masking — full load record for all roles.
      const load = raw;

      // Attach real inventory photos (single-item batch)
      await attachInventoryImages([load as Record<string, any>], organizationId);

      // Sign proof of delivery URL if exists
      const loadObj = load as any;
      if (loadObj.proofOfDelivery?.imageUrl) {
        const signed = await getSignedProofUrl(loadObj.proofOfDelivery.imageUrl);
        if (signed) loadObj.proofOfDelivery.imageUrl = signed;
      }
      await signPickupProof(loadObj);
      await signInspectionPhotos(loadObj);
      await presentConditionReportsForStaff(loadObj);

      // Who the shipment is for and their CRM lead, when the load came from a
      // quote. Never blocks the load page.
      if (loadObj.quoteId) {
        loadObj.quoteOrigin = await findLoadQuoteOrigin(organizationId, loadObj.quoteId).catch((err) => {
          logger.warn({ err, loadId: String(loadObj._id) }, "Could not look up the quote this load came from");
          return null;
        });
      }

      // Whether a delivered customer request's car can go to the customer's
      // My Garage. Never blocks the load page.
      if (loadObj.status === "Delivered" && loadObj.quoteId) {
        loadObj.garage = await loadGarageState(organizationId, loadObj).catch((err) => {
          logger.warn({ err, loadId: String(loadObj._id) }, "Could not check whether this car can go to the customer's garage");
          return null;
        });
      }

      // Who pays for shipping and its SuprahPay invoice (2026-11-25). Never blocks the load page.
      if (loadObj.billing || loadObj.status === "Delivered") {
        loadObj.billingSummary = await loadBillingSummary(loadObj).catch((err) => {
          logger.warn({ err, loadId: String(loadObj._id) }, "Could not read this load's shipping bill");
          return null;
        });
      }

      return res.status(200).json(new ApiResponse(200, loadObj, "Load fetched successfully"));
    });

    /**
     * Who pays for a load's shipping, and how (SuprahPay, 2026-11-25)
     * PUT /api/loads/:id/billing  { billTo, method, customerName, customerEmail, shippingPrice }
     * For an older load the first time its driver is paid, switching a
     * customer load between SuprahPay and cash on delivery, or sending the invoice again.
     */
    const updateLoadBilling = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(404, LOAD_NOT_FOUND);
      const saved = await setLoadBilling(req.params.id, organizationId, req.body, user._id.toString());
      const summary = await loadBillingSummary({ _id: req.params.id, ...(saved as any) });
      const _io = getSocketIO();
      if (_io) _io.to(`org:${organizationId}`).emit("load:change", { action: "updated", loadId: req.params.id });
      return res.json(new ApiResponse(200, summary, "Load billing saved"));
    });

    /**
     * Send a load's car invoice again (a car sold to the person receiving it, 2026-11-26)
     * POST /api/loads/:id/billing/car-invoice  (staff with Finance access)
     */
    const sendLoadCarInvoice = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(404, LOAD_NOT_FOUND);
      const saved = await sendVehicleInvoice(req.params.id, organizationId, user._id.toString());
      const summary = await loadBillingSummary({ _id: req.params.id, ...(saved as any) });
      const _io = getSocketIO();
      if (_io) _io.to(`org:${organizationId}`).emit("load:change", { action: "updated", loadId: req.params.id });
      return res.json(new ApiResponse(200, summary, "Car invoice sent"));
    });

    /**
     * Send a load's unpaid invoice to its customer again, by email with a new link to pay (2026-12-09)
     * POST /api/loads/:id/billing/send-again  { invoice: "shipping" | "car" }  (staff with Finance access)
     */
    const resendLoadInvoiceToCustomer = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(404, LOAD_NOT_FOUND);
      const kind = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>).invoice : undefined;
      const delivery = await resendLoadInvoice(req.params.id, organizationId, kind, { userId: user._id.toString(), name: user.name });
      signalSuprahPayChange(organizationId);
      return res.json(new ApiResponse(200, delivery, deliverySummary(delivery)));
    });

    /**
     * Add a delivered customer request's car to the customer's My Garage
     * POST /api/loads/:id/add-to-garage
     * Marks the car Sold and tells the customer (see loadGarageTransfer.service).
     */
    const addToGarage = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(404, LOAD_NOT_FOUND);
      const load = await Load.findOne({ _id: req.params.id, organizationId })
        .select("status quoteId vehicles loadNumber")
        .lean();
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      const result = await addLoadCarToGarage(organizationId, load, user);
      const car = result.vehicleLabel || "car";
      const message = result.alreadyInGarage
        ? `The ${car} was already in ${result.customerName}'s My Garage.`
        : `Added the ${car} to ${result.customerName}'s My Garage. They've been told.`;

      try {
        await activityService.createActivity({
          userId: user._id.toString(),
          organizationId,
          type: "load_updated",
          title: "Added to customer's garage",
          description: `${user.name || "Staff"} added the ${car} from load ${load.loadNumber} to ${result.customerName}'s My Garage`,
          metadata: { loadId: String(load._id), vehicleMarkedSold: result.vehicleMarkedSold },
          ipAddress: req.ip,
          userAgent: req.get("user-agent"),
        });
      } catch (err) {
        logger.error({ err, loadId: String(load._id) }, "Car was added to the garage, but activity logging failed");
      }

      return res.status(200).json(new ApiResponse(200, result, message));
    });

    /**
     * Which of these cars the dealership is already shipping
     * GET /api/loads/vehicle-shipping?vehicleIds=a,b&vins=X,Y&excludeLoadId=&quotes=1
     * Inventory tags its cars with it, and Create Load warns before saving.
     */
    const getVehicleShipping = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;
      const result = await findVehicleShipping(
        organizationId,
        { vehicleIds: req.query.vehicleIds, vins: req.query.vins },
        { excludeLoadId: req.query.excludeLoadId, includeQuotes: req.query.quotes === "1" },
      );
      return res.status(200).json(new ApiResponse(200, result, "Vehicle shipping status fetched"));
    });

    const DRIVER_ACK_REQUIRED_LOAD_STATUSES = new Set<string>(GPS_TRACKING_LOAD_STATUSES);

    // Driver-facing changes on these statuses are announced to the driver and
    // to the load creator / assigning dispatcher.
    const CHANGE_NOTICE_LOAD_STATUSES = new Set([
      "Assigned",
      ...DRIVER_ACK_REQUIRED_LOAD_STATUSES,
    ]);
    const STAFF_ROLES = ["employee", "admin", "super_admin"];

    function canOverrideActiveLoadMaterial(req: Request, load: any) {
      const user = getUser(req);
      const effectiveRole = String((req as any).orgRole ?? user.role ?? "");
      if (
        user.role === "super_admin" ||
        ["admin", "super_admin"].includes(effectiveRole)
      ) {
        return true;
      }
      return (
        String(load?.dispatchOwnerId ?? "").trim() !== "" &&
        String(load.dispatchOwnerId) === user._id.toString()
      );
    }

    /**
     * Update Load
     * PUT /api/loads/:id
     * Allows dispatchers to edit load details (pickup, delivery, pricing, vehicles, etc.)
     */
    const updateLoad = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;
      
      const loadId = req.params.id;

      const load = await Load.findOne({ _id: loadId, organizationId });
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      // Prevent editing if load is Delivered or Cancelled
      if (["Delivered", "Cancelled"].includes(load.status)) {
        throw new ApiError(
          400,
          `You can't edit load ${load.loadNumber} because it is already ${load.status}. Finished loads are kept as a record and can't be changed.`,
        );
      }

      // Same field rules as Create Load; unknown fields are refused.
      const parsed = updateLoadSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const unknownField = parsed.error.issues.some((issue) => issue.code === "unrecognized_keys");
        throw new ApiError(
          400,
          unknownField
            ? "This edit includes a field that can't be changed here. Refresh the load and try again."
            : describeValidationIssues(parsed.error.issues),
        );
      }

      const {
        postType,
        pickupLocation,
        deliveryLocation,
        vehicles,
        trailerType,
        dates,
        pricing,
        additionalInfo,
        contract,
        status,
        expectedUpdatedAt,
        soldOnDelivery,
      } = parsed.data;

      // The dispatcher must be editing the current version. Otherwise someone
      // else (or the driver) changed the load meanwhile, and saving would undo it.
      const expectedVersion = new Date(expectedUpdatedAt).getTime();
      if (!load.updatedAt || expectedVersion !== new Date(load.updatedAt).getTime()) {
        const creatorId = String(load.createdBy ?? "");
        const creator: any =
          creatorId && creatorId !== user._id.toString()
            ? await User.findById(creatorId).select("name").lean()
            : null;
        const creatorName = String(creator?.name ?? "").trim();
        throw new ApiError(
          409,
          `Load ${load.loadNumber} was changed while you were editing it, so your changes weren't saved. ` +
            (creatorName
              ? `Refresh the load to see the latest version, and check with ${creatorName}, who created this load, before changing it again.`
              : "Refresh the load to see the latest version, then make your change again."),
        );
      }

      // Load Board vs Assign Carrier can't be switched once a driver has the load.
      if (postType !== undefined && postType !== load.postType && (load.assignedDriverId || !["Draft", "Posted"].includes(load.status))) {
        throw new ApiError(
          409,
          `You can't change load ${load.loadNumber} between Load Board and Assign Carrier after a driver has been assigned. Remove the driver in Driver Tracker first if you need to change it.`,
        );
      }

      const updateData: any = {};
      const effectivePostType = postType ?? load.postType;

      if (postType !== undefined) updateData.postType = postType;
      // Spots from the street address are kept while the address stays the
      // same, found again when it changes; a dispatcher's pin is kept (2026-12-01).
      const [pickupWithSpot, deliveryWithSpot] = await Promise.all([
        pickupLocation !== undefined ? withStopPoint(pickupLocation, (load as any).pickupLocation) : undefined,
        deliveryLocation !== undefined ? withStopPoint(deliveryLocation, (load as any).deliveryLocation) : undefined,
      ]);
      if (pickupWithSpot !== undefined) updateData.pickupLocation = pickupWithSpot;
      if (deliveryWithSpot !== undefined) updateData.deliveryLocation = deliveryWithSpot;
      // The edit form sends inspection photos back as signed links (they expire
      // in an hour); store their storage keys instead so the photos keep working.
      if (vehicles !== undefined) updateData.vehicles = restoreInspectionPhotoKeys(vehicles, (load as any).vehicles);
      if (trailerType !== undefined) updateData.trailerType = trailerType;
      if (dates !== undefined) updateData.dates = dates;
      if (soldOnDelivery !== undefined && soldOnDelivery !== Boolean((load as any).soldOnDelivery)) {
        // The car's status was already set when the load was delivered.
        if (String(load.status) === "Delivered") {
          throw new ApiError(
            409,
            `Load ${load.loadNumber} was already delivered, so its car's status was already set. To change the car's status, use Change status on the car in Inventory.`,
          );
        }
        updateData.soldOnDelivery = soldOnDelivery;
      }
      if (additionalInfo !== undefined) {
        // Leaving visibility out keeps the load's current Public / Private setting.
        updateData.additionalInfo = {
          ...additionalInfo,
          visibility: additionalInfo.visibility ?? (load as any).additionalInfo?.visibility ?? "public",
        };
      }
      if (contract !== undefined) {
        updateData.contract = {
          ...contract,
          signedAt: contract.agreedToTerms ? new Date() : load.contract?.signedAt,
        };
      }
      if (pricing !== undefined) {
        const nextPricing = { ...pricing };
        const storedPricing = (load.pricing as any)?.toObject
          ? (load.pricing as any).toObject()
          : { ...((load.pricing as any) ?? {}) };

        if (nextPricing.isPricingEnabled !== undefined && typeof nextPricing.isPricingEnabled !== "boolean") {
          throw new ApiError(400, "The Include Pricing setting is invalid. Turn it on or off and save again.");
        }
        if (nextPricing.isVisibleToDriver !== undefined && typeof nextPricing.isVisibleToDriver !== "boolean") {
          throw new ApiError(400, "The pricing visibility setting is invalid. Choose whether drivers can see pricing and save again.");
        }

        const effectivePricingEnabled =
          nextPricing.isPricingEnabled ?? (storedPricing.isPricingEnabled !== false);

        if (!effectivePricingEnabled) {
          // Intentionally skipped pricing is represented by absence, not zero.
          // Replacing the whole pricing object prevents stale compensation from
          // leaking back into cards, reports or driver-facing responses.
          updateData.pricing = {
            ...(storedPricing.miles != null ? { miles: storedPricing.miles } : {}),
            isPricingEnabled: false,
            isVisibleToDriver:
              nextPricing.isVisibleToDriver ?? storedPricing.isVisibleToDriver ?? true,
          };
        } else {
          if (nextPricing.carrierPayAmount !== undefined) {
            const total = Number(nextPricing.carrierPayAmount);
            if (!Number.isFinite(total) || total < 0 || total > 1_000_000) {
              throw new ApiError(400, "Enter a carrier pay amount between $0 and $1,000,000.");
            }
          }

          updateData.pricing = {
            ...storedPricing,
            ...nextPricing,
            isPricingEnabled: true,
          };

          if (effectivePostType === "assign-carrier") {
            const total = Number(updateData.pricing.carrierPayAmount);
            if (!Number.isFinite(total) || total <= 0 || total > 1_000_000) {
              throw new ApiError(400, "Enter a Total Driver Pay greater than $0 for this direct assignment, or turn off Include Pricing.");
            }
          }
        }
      }

      // Status transitions carry side effects (driver notifications, GPS,
      // assignment cleanup, outbox) that only the Driver Tracker actions
      // perform. Echoing the current status is harmless and still accepted.
      // The one exception is posting a draft (a load converted from a quote):
      // it has no driver yet, so Posted only makes it assignable and, when
      // public, visible on the load board.
      const postsDraft = status === "Posted" && load.status === "Draft" && !load.assignedDriverId;
      if (status !== undefined && status !== load.status && !postsDraft) {
        throw new ApiError(
          409,
          `The status of load ${load.loadNumber} can't be changed from this form. Use the Driver Tracker actions to assign, reassign, or remove a driver; the driver completes pickup and delivery from their app.`,
        );
      }
      if (postsDraft) updateData.status = "Posted";

      // If pickup or delivery locations changed, recalculate miles/rate if not manually overridden
      if (pickupLocation?.zip || deliveryLocation?.zip) {
        try {
          const finalPickupZip = pickupLocation?.zip || load.pickupLocation.zip;
          const finalDeliveryZip = deliveryLocation?.zip || load.deliveryLocation.zip;
          const [pc, dc] = await getCoordinatesForPair(finalPickupZip, finalDeliveryZip);
          
          if (pc && dc) {
            const miles = calculateDistance(pc.lat, pc.lon, dc.lat, dc.lon);
            const units = (vehicles || load.vehicles).length || 1;
            const currentTrailerType = trailerType || load.trailerType;
            const hasEnclosed = currentTrailerType.toLowerCase().includes("enclosed");
            const hasInoperable = (vehicles || load.vehicles).some((v: any) => v.condition === "Inoperable");
            const estimatedRate = calculateRate(miles, units, hasEnclosed, hasInoperable);

            if (!updateData.pricing) {
              const storedPricing = (load.pricing as any)?.toObject
                ? (load.pricing as any).toObject()
                : { ...((load.pricing as any) ?? {}) };
              updateData.pricing = storedPricing;
            }
            updateData.pricing.miles = miles;

            const pricingStillEnabled = updateData.pricing.isPricingEnabled !== false;
            if (pricingStillEnabled) {
              updateData.pricing.estimatedRate = estimatedRate;
            } else {
              delete updateData.pricing.estimatedRate;
            }

            // ── NEW: keep the dispatcher's rate consistent over a NEW distance ──
            // Mirrors the Create Load frontend behavior: if a $/mi rate is on
            // file and this edit did NOT explicitly set carrierPayAmount, the
            // rate wins and pay is re-derived against the recalculated mileage.
            // An explicit carrierPayAmount in the payload always takes priority.
            const storedPpm = updateData.pricing.pricePerMile;
            const payExplicitlyProvided =
              pricing !== undefined && pricing.carrierPayAmount !== undefined;
            if (
              pricingStillEnabled &&
              effectivePostType === "load-board" &&
              !payExplicitlyProvided &&
              typeof storedPpm === "number" &&
              Number.isFinite(storedPpm) &&
              storedPpm > 0
            ) {
              updateData.pricing.carrierPayAmount = Math.round(storedPpm * miles);
            }
          }
        } catch (err) {
          logger.error({ err, loadId }, "Error recalculating pricing on update");
        }
      }

      // BUG FIX: the model's pre("save") hook computes balanceAmount, but
      // Mongoose pre-save hooks do NOT run on findOneAndUpdate — the old comment
      // claimed otherwise, leaving balanceAmount stale after carrier pay edits.
      // Recompute it explicitly whenever pricing is part of this update.
      if (
        updateData.pricing &&
        effectivePostType === "load-board" &&
        updateData.pricing.isPricingEnabled !== false
      ) {
        const pay = updateData.pricing.carrierPayAmount ?? 0;
        const cod = updateData.pricing.copCodAmount ?? 0;
        updateData.pricing.balanceAmount = pay - cod;
      }

      const beforeMaterialVersion = getLoadAcceptanceMaterialVersion(load);
      const beforeObject = load.toObject({ depopulate: true });
      const afterCandidate = {
        ...beforeObject,
        ...updateData,
      };
      const afterMaterialVersion = getLoadAcceptanceMaterialVersion(afterCandidate);
      const materialChanges = buildLoadMaterialChanges(load, afterCandidate);
      const requiresDriverAcknowledgement =
        DRIVER_ACK_REQUIRED_LOAD_STATUSES.has(load.status) &&
        materialChanges.length > 0;

      if (requiresDriverAcknowledgement) {
        if (!load.assignedDriverId) {
          throw new ApiError(
            409,
            `You can't save these changes because load ${load.loadNumber} is marked ${load.status} but has no driver assigned. Fix the driver assignment in Driver Tracker first, then edit the load.`,
          );
        }

        if (!canOverrideActiveLoadMaterial(req, load)) {
          const owner: any = (load as any).dispatchOwnerId
            ? await User.findById((load as any).dispatchOwnerId).select("name").lean()
            : null;
          const ownerName = String(owner?.name ?? "").trim();
          const stage =
            load.status === "Accepted"
              ? "the driver has already accepted it"
              : load.status === "Picked Up"
                ? "the driver has already picked it up"
                : "the driver is already on the way to deliver it";
          throw new ApiError(
            403,
            `You can't update load ${load.loadNumber} because ${stage}. Once a driver accepts a load, only ${ownerName ? `${ownerName} (the dispatcher responsible for this load)` : "the dispatcher responsible for this load"} or an organization admin can change its route, vehicles, schedule, pay, or notes. Ask ${ownerName || "them"} or an admin to make this change.`,
          );
        }
      }

      const amendment = requiresDriverAcknowledgement
        ? {
            _id: new mongoose.Types.ObjectId(),
            driverId: load.assignedDriverId,
            createdBy: user._id,
            createdAt: new Date(),
            loadStatusAtChange: load.status,
            materialVersionBefore: beforeMaterialVersion,
            materialVersionAfter: afterMaterialVersion,
            changes: materialChanges,
            status: "pending" as const,
          }
        : null;

      const atomicUpdate: any = { $set: updateData };
      // A pickup photo taken before an Accepted load's material terms change
      // must not satisfy the pickup requirement for the newly reviewed terms.
      // Preserve historical proof once the load is already Picked Up/In-Transit.
      if (requiresDriverAcknowledgement && load.status === "Accepted") {
        atomicUpdate.$unset = { proofOfPickup: "" };
      }
      if (amendment) {
        atomicUpdate.$push = {
          driverAmendments: {
            $each: [amendment],
            // Prevent an accidental unbounded embedded history while preserving a
            // substantial audit window in the Load itself.
            $slice: -100,
          },
        };
      }

      const loadId_ = load._id.toString();
      const assignedDriverId = load.assignedDriverId ? load.assignedDriverId.toString() : "";
      const announceChange =
        Boolean(assignedDriverId) &&
        CHANGE_NOTICE_LOAD_STATUSES.has(load.status) &&
        materialChanges.length > 0;
      const changedFields = materialChanges.map((change) => change.field);
      const changedSummary = [...new Set(materialChanges.map((change) => change.label))].join(", ");
      const changeOutbox: any[] = [];

      // The driver must learn about the amendment: pickup, start-route and
      // delivery are blocked until it is acknowledged. Queue the notification
      // in the same write as the amendment so it is durable and retried.
      if (amendment && assignedDriverId) {
        changeOutbox.push(
          createLoadLifecycleOutboxEvent("user_notification", {
            userId: assignedDriverId,
            organizationId,
            type: "load_amendment_required",
            title: "Load Updated by Dispatch",
            message: `Material details changed on load ${load.loadNumber}. Review and acknowledge the update before continuing the load lifecycle.`,
            metadata: {
              loadId: loadId_,
              loadNumber: load.loadNumber,
              amendmentId: amendment._id.toString(),
              changedFields,
              route: "/driver",
              pushSource: "Driver Tracker",
            },
          }),
        );
      } else if (announceChange && load.status === "Assigned") {
        // Not accepted yet: the driver can't accept until Dispatch
        // reconfirms the changed assignment, so tell them now.
        changeOutbox.push(
          createLoadLifecycleOutboxEvent("user_notification", {
            userId: assignedDriverId,
            organizationId,
            type: "load_amendment_required",
            title: "Load Updated by Dispatch",
            message: `Dispatch changed ${changedSummary} on load ${load.loadNumber}. Dispatch will reconfirm the assignment before you can accept it.`,
            metadata: {
              loadId: loadId_,
              loadNumber: load.loadNumber,
              changedFields,
              requiresDispatchReconfirmation: true,
              route: `/driver/loads/${encodeURIComponent(loadId_)}`,
            },
          }),
        );
      }

      // The load creator and the dispatcher who assigned it review the change
      // (one notice when they are the same person; never to the editor).
      if (announceChange) {
        const editorId = user._id.toString();
        const reviewerIds = [
          ...new Set(
            [load.createdBy, (load as any).dispatchOwnerId]
              .map((id) => String(id ?? "").trim())
              .filter((id) => id && mongoose.Types.ObjectId.isValid(id) && id !== editorId),
          ),
        ];
        const [reviewers, assignedDriver] = await Promise.all([
          reviewerIds.length
            ? User.find({ _id: { $in: reviewerIds }, isActive: true, role: { $in: STAFF_ROLES } })
                .select("_id")
                .lean()
            : Promise.resolve([]),
          User.findById(assignedDriverId).select("name").lean(),
        ]);
        const editorName = String(user.name || "A team member").trim() || "A team member";
        const driverName = String((assignedDriver as any)?.name || "the assigned driver").trim();
        const nextStep =
          load.status === "Assigned"
            ? "Review and reconfirm the assignment so the driver can accept it."
            : "The driver must acknowledge the update before continuing.";

        for (const reviewer of reviewers as any[]) {
          changeOutbox.push(
            createLoadLifecycleOutboxEvent("user_notification", {
              userId: String(reviewer._id),
              organizationId,
              type: "load_details_changed",
              title: "Load Details Changed",
              message: `${editorName} changed ${changedSummary} on load ${load.loadNumber} (${load.status}, ${driverName}). ${nextStep}`,
              metadata: {
                loadId: loadId_,
                loadNumber: load.loadNumber,
                driverId: assignedDriverId,
                changedFields,
                editedBy: editorId,
                loadStatus: load.status,
                route: `/driver-tracker?driverId=${encodeURIComponent(assignedDriverId)}&reviewLoadId=${encodeURIComponent(loadId_)}`,
              },
            }),
          );
        }
      }

      // Before acceptance nothing needs the driver's acknowledgement (Dispatch
      // reconfirms instead), but the driver still gets a visible record of
      // what changed. "informational" entries never block the lifecycle.
      if (!amendment && announceChange && load.status === "Assigned") {
        atomicUpdate.$push = {
          driverAmendments: {
            $each: [
              {
                _id: new mongoose.Types.ObjectId(),
                driverId: load.assignedDriverId,
                createdBy: user._id,
                createdAt: new Date(),
                loadStatusAtChange: load.status,
                materialVersionBefore: beforeMaterialVersion,
                materialVersionAfter: afterMaterialVersion,
                changes: materialChanges,
                status: "informational" as const,
              },
            ],
            $slice: -100,
          },
        };
      }

      // The driver's pay can't be more than the customer's shipping price, and
      // a paid bill fixes it (SuprahPay, 2026-11-25).
      if (updateData.pricing) {
        const billingProblem = await pricingEditProblem(loadId, updateData.pricing);
        if (billingProblem) throw new ApiError(400, billingProblem);
      }

      const updatedLoad = await Load.findOneAndUpdate(
        {
          _id: loadId,
          organizationId,
          updatedAt: load.updatedAt,
        },
        appendLoadLifecycleOutbox(atomicUpdate, changeOutbox),
        { new: true, runValidators: true },
      );

      if (!updatedLoad) {
        throw new ApiError(
          409,
          `Someone else changed load ${load.loadNumber} while you were editing it, so your changes were not saved. Refresh the load and apply your changes again.`,
        );
      }

      if (updateData.pricing) {
        await afterPricingSaved(loadId).catch((error) => {
          logger.error({ error, loadId }, "Non-fatal: the load's shipping bill wasn't updated after a pricing change");
        });
      }

      if (
        requiresDriverAcknowledgement &&
        load.status === "Accepted" &&
        (load as any).proofOfPickup?.imageUrl
      ) {
        try {
          await storageService.delete(
            (load as any).proofOfPickup.imageUrl,
            BucketType.PRIVATE,
          );
        } catch (error) {
          logger.error(
            { error, loadId },
            "Non-fatal: failed to delete invalidated pickup proof",
          );
        }
      }

      const _io = getSocketIO();
      if (_io) {
        _io.to(`org:${organizationId}`).emit("load:change", {
          action: "updated",
          loadId,
        });
      }

      // A load that just appeared on the board (a private load made public, or
      // a public draft posted) is announced to drivers who can request it
      // (once per load, only while it's still Posted).
      if (
        (updatedLoad as any).additionalInfo?.visibility !== "private" &&
        (postsDraft || (load as any).additionalInfo?.visibility === "private")
      ) {
        void announceNewBoardLoad(loadId);
      }
      // Made private: it left the board, so drivers' new-load alerts stop offering it.
      if (
        (load as any).additionalInfo?.visibility !== "private" &&
        (updatedLoad as any).additionalInfo?.visibility === "private"
      ) {
        void markNewLoadAlertsUnavailable(loadId);
      }

      if (changeOutbox.length > 0) {
        // Immediate delivery for UX; failures stay queued for the worker.
        try {
          await flushLoadLifecycleOutboxAfterRequest(loadId);
        } catch (error) {
          logger.error(
            { error, loadId },
            "Non-fatal: immediate Load amendment notification flush failed",
          );
        }
      }

      if (amendment && load.assignedDriverId) {
        if (_io) {
          _io.to(`user:${load.assignedDriverId.toString()}`).emit(
            "driver:loads_updated",
            {
              loadId,
              amendmentId: amendment._id.toString(),
              amendmentStatus: "pending",
            },
          );
        }
      } else if (announceChange && _io) {
        // Assigned (not yet accepted): refresh the driver's view of the load.
        _io.to(`user:${assignedDriverId}`).emit("driver:loads_updated", {
          loadId,
          reason: "load_updated_before_acceptance",
        });
      }

      await activityService.logLoadActivity(
        user._id.toString(),
        organizationId,
        "load_updated",
        loadId,
        amendment
          ? `Updated active load ${load.loadNumber}; driver acknowledgement required`
          : postsDraft
            ? `Posted draft load ${load.loadNumber}`
            : `Updated load ${load.loadNumber}`,
      );

      return res.json(
        new ApiResponse(
          200,
          updatedLoad,
          amendment
            ? "Load updated — driver acknowledgement required"
            : "Load updated successfully",
        ),
      );
    });

    const deleteLoad = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;

      // Earlier drivers' proof photos live in assignmentHistory (hidden by default).
      const load = await Load.findOne({ _id: req.params.id, organizationId }).select("+assignmentHistory");
      const billingBefore = load ? { _id: load._id, organizationId, loadNumber: load.loadNumber, billing: (load as any).billing } : null;
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      // Active loads have a driver relying on them. Deleting one here would skip
      // the driver notification, GPS cleanup and outbox that Remove performs.
      if (load.status === "Delivered") {
        throw new ApiError(
          409,
          `Load ${load.loadNumber} is Delivered, so it's kept as the permanent record of the driver's work and pay. Delivered loads can't be deleted.`,
        );
      }
      if (!canStaffDeleteLoad(load)) {
        throw new ApiError(409, staffDeleteBlockedMessage(load));
      }

      // Conditional delete: a concurrent assign or start-route must not be
      // wiped out between the check above and this write.
      const deleted = await Load.deleteOne({
        _id: load._id,
        organizationId,
        ...staffDeletableLoadFilter(),
      });
      if (deleted.deletedCount === 0) {
        throw new ApiError(
          409,
          `Load ${load.loadNumber} changed while it was being deleted, so it was not deleted. Refresh and try again.`,
        );
      }

      // Its photos (inspection, pickup, delivery, condition) go with it; nothing
      // could open them once the load is gone. Never fails the delete.
      await deletePhotosOfDeletedLoad(collectLoadPhotoKeys(load.toObject()), load._id);
      if (billingBefore) await afterLoadCancelled(billingBefore);
      // Drivers' new-load alerts stop offering it.
      void markNewLoadAlertsUnavailable(load._id.toString());

      // Drivers with a pending request must see the load disappear.
      const requesterIds = new Set<string>(
        ((load as any).driverRequests ?? [])
          .map((request: any) => String(request?.driverId ?? "").trim())
          .filter(Boolean),
      );
      const _io = getSocketIO();
      if (_io) {
        _io.to(`org:${organizationId}`).emit("load:change", { action: "deleted", loadId: load._id.toString() });

        for (const driverId of requesterIds) {
          _io.to(`user:${driverId}`).emit("driver:loads_updated", { reason: "load_deleted" });
          _io.to(`user:${driverId}`).emit("driver:load_request_updated", { reason: "load_deleted" });
        }
      }

      // ...and are told why, so the request doesn't just vanish.
      for (const driverId of requesterIds) {
        await safeCreateNotification({
          userId: driverId,
          organizationId,
          type: "general",
          title: "Requested Load Withdrawn",
          message: `Load ${load.loadNumber} that you requested was withdrawn by Dispatch, so your request was closed.`,
          metadata: {
            loadId: load._id.toString(),
            loadNumber: load.loadNumber,
            route: "/driver/available-loads",
          },
        });
      }

      // A quote converted into this load was marked "booked". With the load
      // gone, it goes back to Pending instead of staying stuck as "Converted
      // to Load". NON-FATAL, like the logging below.
      if (load.quoteId) {
        try {
          const reopened = await reopenQuotesOfDeletedLoads(organizationId, [load.quoteId]);
          await announceReopenedQuotes(organizationId, reopened);
        } catch (err) {
          logger.error({ err, loadId: load._id, quoteId: load.quoteId }, "Non-fatal: failed to reopen the quote of a deleted load");
        }
      }

      // Log activity — NON-FATAL. The load is already deleted at this point;
      // a logging failure must not turn a successful delete into a 500 response
      // (root-cause fix: the client was reporting "delete not working" while the
      // document was in fact removed).
      try {
        await activityService.createActivity({
          userId: user._id.toString(),
          organizationId,
          type: 'load_deleted',
          title: 'Load Deleted',
          description: `Deleted load ${load.loadNumber}`,
          metadata: { loadId: load._id.toString(), loadNumber: load.loadNumber }
        });
      } catch (err) {
        logger.error({ err, loadId: load._id }, 'Non-fatal: failed to log load deletion activity');
      }

      logger.warn({ loadId: load._id, loadNumber: load.loadNumber, orgId: organizationId }, 'Load deleted');

      return res.status(200).json(new ApiResponse(200, null, "Load deleted successfully"));
    });

    // ─── Submit Proof of Pickup ───────────────────────────────────────────────────
    // Driver uploads required pickup evidence while the load is Accepted. The
    // actual Accepted -> Picked Up transition remains in Driver Tracking and
    // re-validates this proof atomically before changing lifecycle state.

    const submitProofOfPickup = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const userId = user._id.toString();
      const { note } = req.body;
      const file = (req as any).file as Express.Multer.File | undefined;

      if (!file) throw new ApiError(400, "Take or choose a pickup photo before submitting.");

      const load = await Load.findById(req.params.id);
      if (!load) throw new ApiError(404, LOAD_UNAVAILABLE_FOR_DRIVER);
      if (!load.assignedDriverId || load.assignedDriverId.toString() !== userId) {
        throw new ApiError(403, `Load ${load.loadNumber} is not assigned to you, so you can't upload a pickup photo for it.`);
      }
      if (load.status !== "Accepted") {
        throw new ApiError(400, `You can't upload a pickup photo for load ${load.loadNumber} because it is ${load.status}. Pickup photos are taken after you accept the load and before you mark it Picked Up.`);
      }

      const imageUrl = await storageService.upload(file, "proof-of-pickup", BucketType.PRIVATE);
      const submittedAt = new Date();
      const previousImageUrl = (load as any).proofOfPickup?.imageUrl as string | undefined;
      // Pages showing this load (payout review, load details, Tracker) refresh
      // as soon as the pickup photo is saved.
      const pickupOrgId = load.organizationId?.toString();
      const pickupOutbox = pickupOrgId
        ? [
            createLoadLifecycleOutboxEvent("load_sync", {
              organizationId: pickupOrgId,
              driverIds: [userId],
              loadId: load._id.toString(),
            }),
          ]
        : [];

      const updated = await Load.findOneAndUpdate(
        {
          _id: load._id,
          status: "Accepted",
          assignedDriverId: user._id,
        },
        appendLoadLifecycleOutbox(
          {
            $set: {
              proofOfPickup: {
                imageUrl,
                submittedAt,
                note: String(note ?? "").trim().slice(0, 2000) || undefined,
                submittedBy: user._id,
              },
            },
          },
          pickupOutbox,
        ),
        { new: true, runValidators: true },
      );

      if (!updated) {
        try { await storageService.delete(imageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
        throw new ApiError(409, `Load ${load.loadNumber} changed while your pickup photo was uploading, so it was not saved. Refresh the load and try again.`);
      }

      if (previousImageUrl && previousImageUrl !== imageUrl) {
        try { await storageService.delete(previousImageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
      }

      if (pickupOutbox.length > 0) {
        // Immediate delivery for UX; failures stay queued for the worker.
        try {
          await flushLoadLifecycleOutboxAfterRequest(load._id.toString());
        } catch (error) {
          logger.error(
            { error, loadId: load._id },
            "Non-fatal: immediate pickup-proof load sync flush failed",
          );
        }
      }

      const signed = await getSignedProofUrl(imageUrl);
      logger.info({ loadId: load._id, userId }, "Pickup proof submitted for load");

      return res.status(200).json(
        new ApiResponse(
          200,
          { imageUrl: signed || imageUrl, submittedAt },
          "Pickup proof submitted",
        ),
      );
    });

    // ─── Submit Proof of Delivery ─────────────────────────────────────────────────
    // POST /api/loads/:id/submit-proof
    // Driver submits a proof-of-delivery image for a Load-type assignment.

    const submitProofOfDelivery = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const userId = user._id.toString();
      const { note } = req.body;
      const file = (req as any).file as Express.Multer.File | undefined;

      if (!file) throw new ApiError(400, "Take or choose a proof-of-delivery photo before submitting.");

      const load = await Load.findById(req.params.id);
      if (!load) throw new ApiError(404, LOAD_UNAVAILABLE_FOR_DRIVER);

      const submissionCheck = checkProofOfDeliverySubmission(load, userId);
      if (!submissionCheck.ok) {
        throw new ApiError(submissionCheck.statusCode, submissionCheck.message);
      }

      // Upload to PRIVATE bucket for security. The previous image is only
      // deleted after the new record is committed, so a failed upload or a
      // lost race never leaves the load without proof.
      const imageUrl = await storageService.upload(file, "proof-of-delivery", BucketType.PRIVATE);
      const previousImageUrl = load.proofOfDelivery?.imageUrl as string | undefined;

      // Auto-route proof to whoever created/posted the load
      const submittedTo = load.createdBy ? load.createdBy.toString() : undefined;

      // Notify org admins through the outbox, without the raw storage key.
      const orgId = load.organizationId?.toString();
      const { title, message } = notificationTemplates.proof_of_delivery({
        driverName: user.name || "A driver",
        trackingNumber: load.loadNumber || req.params.id,
      });
      const proofOutbox = orgId
        ? [
            createLoadLifecycleOutboxEvent("org_admin_notification", {
              organizationId: orgId,
              type: "proof_of_delivery",
              title,
              message,
              metadata: {
                loadId: load._id.toString(),
                loadNumber: load.loadNumber,
                driverName: user.name,
                route: `/transportation/load/${encodeURIComponent(load._id.toString())}`,
              },
              excludeUserId: userId,
            }),
            // Pages showing this load (payout review, load details, Tracker)
            // refresh as soon as the delivery photo is saved.
            createLoadLifecycleOutboxEvent("load_sync", {
              organizationId: orgId,
              driverIds: [userId],
              loadId: load._id.toString(),
            }),
          ]
        : [];

      const updated = await Load.findOneAndUpdate(
        {
          _id: load._id,
          status: "In-Transit",
          assignedDriverId: user._id,
          "proofOfDelivery.confirmedAt": { $exists: false },
        },
        appendLoadLifecycleOutbox(
          {
            $set: {
              proofOfDelivery: {
                imageUrl,
                submittedAt: new Date(),
                note: String(note ?? "").trim().slice(0, 2000) || undefined,
                submittedTo: submittedTo || undefined,
                submittedBy: user._id,
              },
            },
          },
          proofOutbox,
        ),
        { new: true, runValidators: true },
      );

      if (!updated) {
        try { await storageService.delete(imageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
        throw new ApiError(409, `Load ${load.loadNumber} changed while your proof-of-delivery photo was uploading, so it was not saved. Refresh the load and try again.`);
      }

      if (previousImageUrl && previousImageUrl !== imageUrl) {
        try { await storageService.delete(previousImageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
      }

      if (proofOutbox.length > 0) {
        // Immediate delivery for UX; failures stay queued for the worker.
        try {
          await flushLoadLifecycleOutboxAfterRequest(load._id.toString());
        } catch (error) {
          logger.error(
            { error, loadId: load._id },
            "Non-fatal: immediate proof-of-delivery notification flush failed",
          );
        }
      }

      logger.info({ loadId: load._id, userId }, 'Proof of delivery submitted for load');

      return res.status(200).json(new ApiResponse(200, { imageUrl }, "Proof of delivery submitted"));
    });

    // ─── Inspect step: vehicle condition photo ───────────────────────────────────
    // POST /api/loads/:id/vehicles/:index/inspection-photo
    // Dispatcher uploads a per-vehicle condition photo (or a photo of a QR/
    // inventory tag) during Create Load / Edit Load. Same storage pattern as
    // submitProofOfDelivery — PRIVATE bucket, key stored raw, signed on read.

    const uploadInspectionPhoto = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;
      const file = (req as any).file as Express.Multer.File | undefined;
      const index = Number(req.params.index);

      if (!file) throw new ApiError(400, "Choose a photo to upload.");
      if (!Number.isInteger(index) || index < 0) {
        throw new ApiError(400, "That vehicle couldn't be found on this load. Refresh the page and try again.");
      }

      const load = await Load.findOne({ _id: req.params.id, organizationId })
        .select("loadNumber vehicles")
        .lean<{ _id: unknown; loadNumber?: string; vehicles?: Array<{ vin?: string; inspectionPhotoUrl?: string }> }>();
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);
      const vehicle = load.vehicles?.[index];
      if (!vehicle) {
        throw new ApiError(404, `That vehicle is no longer on load ${load.loadNumber}. Refresh the page and try again.`);
      }

      // New photo first; saved for this one car only if nothing changed
      // meanwhile; the old photo is deleted only after that (2026-11-16).
      const existing = vehicle.inspectionPhotoUrl || "";
      const imageUrl = await storageService.upload(file, "load-inspection", BucketType.PRIVATE);
      const updated = await Load.findOneAndUpdate(
        inspectionPhotoFilter(load._id, organizationId, index, vehicle),
        { $set: { [`vehicles.${index}.inspectionPhotoUrl`]: imageUrl } },
        { new: true },
      );
      if (!updated) {
        try { await storageService.delete(imageUrl, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
        throw new ApiError(409, INSPECTION_PHOTO_CHANGED);
      }
      if (existing && existing !== imageUrl) {
        try { await storageService.delete(existing, BucketType.PRIVATE); } catch { /* non-fatal cleanup */ }
      }

      const _io = getSocketIO();
      if (_io) _io.to(`org:${organizationId}`).emit("load:change", { action: "updated", loadId: String(load._id) });

      const signed = await getSignedProofUrl(imageUrl);
      return res.status(200).json(new ApiResponse(200, { inspectionPhotoUrl: signed || imageUrl }, "Inspection photo uploaded"));
    });

    // ─── Proof Image Proxy ────────────────────────────────────────────────────────
    // GET /api/loads/:id/proof-image
    // Streams the private proof image to authenticated admin/dealer clients.

    const streamProofImage = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;

      const load = await Load.findOne({ _id: req.params.id, organizationId }).lean();
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      const key = (load as any).proofOfDelivery?.imageUrl;
      if (!key) throw new ApiError(404, `No proof-of-delivery photo has been submitted for load ${(load as any).loadNumber} yet.`);

      const result = await storageService.streamPrivateFile(key);
      if (!result) throw new ApiError(404, `The proof-of-delivery photo for load ${(load as any).loadNumber} couldn't be opened. Ask the driver to upload it again.`);

      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Cache-Control", "private, max-age=300");
      result.stream.pipe(res);
    });

    // ─── Confirm Delivery ─────────────────────────────────────────────────────────
    // POST /api/loads/:id/confirm-delivery
    // Admin/dealer confirms the driver's submitted proof, marking the load as Delivered.

    const confirmDelivery = asyncHandler(async (req: Request, res: Response) => {
      const user = getUser(req);
      const organizationId = req.orgId as string;

      const load = await Load.findOne({ _id: req.params.id, organizationId });
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      // Delivered is set by the driver's completeDelivery (or Dispatch's
      // markLoadDeliveredByDispatch override), which also clears GPS, resolves
      // release requests and finalizes status changes.
      // Confirmation here is the staff sign-off on that proof, not a
      // status transition.
      const confirmationCheck = checkDeliveryConfirmation(load);
      if (!confirmationCheck.ok) {
        throw new ApiError(confirmationCheck.statusCode, confirmationCheck.message);
      }
      if (confirmationCheck.alreadyConfirmed) {
        return res.status(200).json(new ApiResponse(200, load, "Delivery already confirmed"));
      }

      const confirmedAt = new Date();
      const confirmationOutbox = [
        ...(load.assignedDriverId
          ? [
            createLoadLifecycleOutboxEvent("user_notification", {
              userId: load.assignedDriverId.toString(),
              organizationId,
              type: "load_delivered",
              title: "Delivery Confirmed",
              message: `Your delivery for load ${load.loadNumber} has been confirmed`,
              metadata: {
                loadId: load._id.toString(),
                loadNumber: load.loadNumber,
                // Drivers can't open /transportation (the type's default link).
                route: `/driver/loads/${encodeURIComponent(load._id.toString())}`,
              },
            }),
          ]
          : []),
        // The payout review and load pages, and the driver's own pages, show
        // the confirmation without a manual refresh.
        createLoadLifecycleOutboxEvent("load_sync", {
          organizationId,
          driverIds: [load.assignedDriverId?.toString()],
          loadId: load._id.toString(),
        }),
      ];

      const updated = await Load.findOneAndUpdate(
        {
          _id: load._id,
          organizationId,
          status: "Delivered",
          "proofOfDelivery.imageUrl": load.proofOfDelivery!.imageUrl,
          "proofOfDelivery.confirmedAt": { $exists: false },
        },
        appendLoadLifecycleOutbox(
          {
            $set: {
              "proofOfDelivery.confirmedAt": confirmedAt,
              "proofOfDelivery.confirmedBy": user._id,
              // Loads delivered before completeDelivery recorded deliveredAt.
              ...(load.deliveredAt ? {} : { deliveredAt: confirmedAt }),
            },
          },
          confirmationOutbox,
        ),
        { new: true },
      );

      if (!updated) {
        throw new ApiError(
          409,
          `Load ${load.loadNumber} changed while delivery was being confirmed, so it was not confirmed. Refresh and try again.`,
        );
      }

      if (confirmationOutbox.length > 0) {
        // Immediate delivery for UX; failures stay queued for the worker.
        try {
          await flushLoadLifecycleOutboxAfterRequest(load._id.toString());
        } catch (error) {
          logger.error(
            { error, loadId: load._id },
            "Non-fatal: immediate delivery confirmation notification flush failed",
          );
        }
      }

      await activityService.logLoadActivity(
        user._id.toString(),
        organizationId,
        "load_delivered",
        load._id.toString(),
        `Admin confirmed proof of delivery for load ${load.loadNumber}`
      );

      logger.info({ loadId: load._id, userId: user._id }, "Delivery confirmed by admin for load");

      return res.status(200).json(new ApiResponse(200, updated, "Delivery confirmed successfully"));
    });

    /**
     * Add internal note to load
     */
    const addNote = asyncHandler(async (req: Request, res: Response) => {
      const { text } = req.body;
      const user = getUser(req);
      const organizationId = req.orgId as string;

      if (!text) throw new ApiError(400, "Write a note before saving.");

      const load = await Load.findOneAndUpdate(
        { _id: req.params.id, organizationId },
        {
          $push: {
            notes: {
              text,
              author: user._id,
              date: new Date(),
            },
          },
        },
        { new: true }
      ).populate("notes.author", "name email avatar");

      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      res.json(new ApiResponse(200, load, "Note added successfully"));
    });

    /**
     * Send load details via email
     */
    const sendDetailsEmail = asyncHandler(async (req: Request, res: Response) => {
      const organizationId = req.orgId as string;
      const { id } = req.params;
      const { recipientEmail } = req.body as { recipientEmail?: string };

      const email = (recipientEmail || "").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new ApiError(400, "Enter a valid email address to send the load details to.");
      }

      const load = await Load.findOne({ _id: id, organizationId }).populate("createdBy", "name email");
      if (!load) throw new ApiError(404, LOAD_NOT_FOUND);

      const pickup = load.pickupLocation;
      const delivery = load.deliveryLocation;
      const vehicles = load.vehicles.map(v => `${v.year ?? ""} ${v.make ?? ""} ${v.model ?? ""} (${v.condition})`.trim()).join(", ");
      // Load fields are typed by people; escape them so they can't add links
      // or other markup to an email that may go to any address.
      const esc = (value: unknown) =>
        String(value ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");

      const text = [
        "Load Details",
        "",
        `Load Number: ${load.loadNumber}`,
        `Status: ${load.status}`,
        `Vehicles: ${vehicles}`,
        `Origin: ${pickup.city}, ${pickup.state} ${pickup.zip}`,
        `Destination: ${delivery.city}, ${delivery.state} ${delivery.zip}`,
        `Pickup: ${load.dates?.firstAvailable ? formatScheduleDate(load.dates.firstAvailable) : 'N/A'}`,
      ].join("\n");

      const html = `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937;">
          <h2 style="margin-bottom: 12px;">Load Details</h2>
          <p><strong>Load Number:</strong> ${esc(load.loadNumber)}</p>
          <p><strong>Status:</strong> ${esc(load.status)}</p>
          <p><strong>Vehicles:</strong> ${esc(vehicles)}</p>
          <p><strong>Origin:</strong> ${esc(pickup.city)}, ${esc(pickup.state)} ${esc(pickup.zip)}</p>
          <p><strong>Destination:</strong> ${esc(delivery.city)}, ${esc(delivery.state)} ${esc(delivery.zip)}</p>
          <p><strong>Pickup:</strong> ${load.dates?.firstAvailable ? esc(formatScheduleDate(load.dates.firstAvailable)) : 'N/A'}</p>
        </div>
      `;

      await emailService.sendEmail({
        to: email,
        subject: `Load Update: ${load.loadNumber}`,
        text,
        html,
        organizationId,
      });

      res.json(new ApiResponse(200, { sentTo: email }, "Load details email sent successfully"));
    });

    export default { lookupVin, getInventoryVehicles, calculateLoadRate, createLoad, getLoads, getLoadStats, getLoadById, getVehicleShipping, addToGarage, updateLoad, updateLoadBilling, sendLoadCarInvoice, resendLoadInvoiceToCustomer, deleteLoad, submitProofOfPickup, submitProofOfDelivery, streamProofImage, confirmDelivery, addNote, sendDetailsEmail, uploadInspectionPhoto };