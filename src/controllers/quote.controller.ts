import mongoose from 'mongoose';
import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import Quote from '../models/Quote.model';
import Load from '../models/Load.model';
import Vehicle from '../models/Vehicle.model';
import Organization from '../models/Organization.model';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { QUOTE_NOT_FOUND, SIGN_IN_AGAIN, describeValidationIssues } from '../utils/userMessages';
import { quoteStatusCounts } from '../utils/quoteStatusCounts';
import { QUOTE_BEING_CONVERTED, quoteConversionClaimFilter, quoteConversionClaimUntil } from '../utils/quoteConversionClaim';
import type { IQuote } from '../models/Quote.model';
import {
    QUOTE_CHANGED_WHILE_EDITING,
    QUOTE_STATUS_CHANGED_TYPE,
    openedQuoteVersion,
    quoteStatusChangedMeanwhile,
} from '../utils/quoteEditConflict';
import logger from '../utils/logger';
import { planListingQuery } from '../services/planListings.service';
import activityService from '../services/activity.service';
import { safeCreateNotification, notifyOrgAdmins } from '../utils/safeNotification';
import { notificationTemplates } from '../utils/notificationTemplates';
import { IUser } from '../models/User.model';
import cacheService from '../services/cache.service';
import { getSocketIO } from '../utils/socketEmitter';
import {
    getCoordinatesFromZip,
    calculateDistance,
    calculateRate,
    calculateETA
} from '../utils/calculations';
import { createLoadSchema } from '../validations/load.validation';
import { findLeadLinkById, findQuoteLeadLink, listLeadShipments, QuoteLeadLink } from '../services/quoteLeadLink.service';
import { listCustomerShipments, notifyCustomerOfDeletedRequest, notifyQuoteCustomer } from '../services/customerShipments.service';
import { notifyQuoteSalesperson } from '../services/leadSalesperson.service';
import { quoteDeliveryContact } from '../services/quoteDeliveryContact';
import { vehicleStateOf, type VehicleState } from '../services/vehicleAvailability';
import { findVehicleShipping } from '../services/vehicleShipping.service';
import { QUOTE_VEHICLE_NOT_IN_INVENTORY, ownDealershipVehicleFilter } from '../utils/quoteVehicle';
import { emailStaffQuoteCustomer } from '../services/staffQuoteCustomerEmail';
import { normalizeIdentityEmail, normalizeIdentityPhone } from '../utils/contactIdentity';
import { findPortalCustomerByEmail, findPortalCustomersByEmail, isStaffQuote, type PortalCustomer } from '../services/shipmentFollower';
import { customerShipmentTracking } from '../services/customerShipmentTracking';
import { announceShipmentSharing, forgetShipmentFollowers } from '../services/customerShipmentLive';
import { billConvertedQuoteLoad } from '../services/loadBilling.service';

/**
 * The CRM lead for a quote's customer, preferring the lead about the quote's
 * car. Never blocks saving the quote: if the lookup fails, returns undefined
 * so callers leave any existing link alone.
 */
async function leadLinkFor(
    orgId: string,
    contact: { email?: unknown; phone?: unknown },
    car: { vehicleId?: unknown; vin?: unknown },
): Promise<QuoteLeadLink | null | undefined> {
    try {
        return await findQuoteLeadLink(orgId, contact, car);
    } catch (err) {
        logger.warn({ err, orgId }, 'Could not look up the CRM lead for a quote');
        return undefined;
    }
}

const QUOTE_CACHE_TTL = 60 * 5;

const escapeRegex = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeSearchQuery = (value: unknown): string => {
    if (typeof value !== "string") return "";
    return value.trim().slice(0, 120);
};

const getUserId = (req: Request): string | undefined => {
    return (req.user as IUser)?._id?.toString();
};

type QuoteLocationInput = Partial<{
    name: string;
    streetAddress: string;
    city: string;
    state: string;
    zip: string;
    country: string;
}>;

const ZIP_RE = /^\d{5}(-\d{4})?$/;

function normalizeStructuredQuoteLocation(
    raw: QuoteLocationInput | undefined,
    label: 'Origin' | 'Destination',
) {
    if (!raw) return undefined;

    const city = String(raw.city || '').trim();
    const state = String(raw.state || '').trim().toUpperCase();
    const zip = String(raw.zip || '').trim();

    if (!city) {
        throw new ApiError(400, `Enter the ${label.toLowerCase()} city.`);
    }
    if (!state) {
        throw new ApiError(400, `Enter the ${label.toLowerCase()} state.`);
    }
    if (!/^[A-Z]{2}$/.test(state)) {
        throw new ApiError(400, `Use the 2-letter state code for the ${label.toLowerCase()} (for example UT).`);
    }
    if (!ZIP_RE.test(zip)) {
        throw new ApiError(400, `Enter a 5-digit ZIP code for the ${label.toLowerCase()}.`);
    }

    return {
        name: String(raw.name || '').trim(),
        streetAddress: String(raw.streetAddress || '').trim(),
        city,
        state,
        zip,
        country: String(raw.country || 'US').trim().toUpperCase(),
    };
}

function formatLegacyQuoteAddress(
    location: {
        streetAddress?: string;
        city: string;
        state: string;
    },
) {
    return [
        String(location.streetAddress || '').trim(),
        [location.city, location.state].filter(Boolean).join(', '),
    ]
        .filter(Boolean)
        .join(', ');
}

const createQuote = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const {
        firstName,
        lastName,
        email,
        phone,
        vehicleId,
        vehicleName,
        vin,
        stockNumber,
        vehiclePrice,
        vehicleMarketPrice,
        vehicleLocation,
        vehicleImage,
        vehicleStatus,
        daysOnLot,
        fromZip,
        toZip,
        fromAddress,
        toAddress,
        fromLocation,
        toLocation,
        units = 1,
        enclosedTrailer = false,
        vehicleInoperable = false,
        // Set when staff create the quote from a CRM lead (Create shipping quote).
        leadId: requestedLeadId,
    } = req.body;
    const orgId = req.orgId as string;

    if (!firstName || !lastName || !email || !phone) {
        throw new ApiError(400, 'Enter the customer\'s first name, last name, email and phone number.');
    }

    const normalizedFromLocation = normalizeStructuredQuoteLocation(
        fromLocation as QuoteLocationInput | undefined,
        'Origin',
    );
    const normalizedToLocation = normalizeStructuredQuoteLocation(
        toLocation as QuoteLocationInput | undefined,
        'Destination',
    );

    const resolvedFromZip =
        normalizedFromLocation?.zip || String(fromZip || '').trim();
    const resolvedToZip =
        normalizedToLocation?.zip || String(toZip || '').trim();

    const resolvedFromAddress = normalizedFromLocation
        ? formatLegacyQuoteAddress(normalizedFromLocation)
        : String(fromAddress || '').trim();

    const resolvedToAddress = normalizedToLocation
        ? formatLegacyQuoteAddress(normalizedToLocation)
        : String(toAddress || '').trim();

    // Legacy clients are still supported. New clients send structured
    // locations, where Street is optional but City/State/ZIP are required.
    if (
        !resolvedFromZip ||
        !resolvedToZip ||
        !resolvedFromAddress ||
        !resolvedToAddress
    ) {
        throw new ApiError(400, 'Enter the origin and destination (city, state and ZIP code) for this quote.');
    }

    if (!ZIP_RE.test(resolvedFromZip) || !ZIP_RE.test(resolvedToZip)) {
        throw new ApiError(400, 'ZIP codes must be 5 digits. Check the origin and destination ZIP codes.');
    }

    /*
     * A quote may come from:
     * 1. Inventory, with a real MongoDB Vehicle ObjectId.
     * 2. CRM Leads, with only a vehicle snapshot and a stock number.
     *
     * Preserve the request snapshot first. If a valid inventory vehicle is
     * found, replace those values with the authoritative database values.
     */
    let vehicleData: any = {
        ...(vehicleName && { vehicleName: String(vehicleName).trim() }),
        ...(vin && { vin: String(vin).trim() }),
        ...(stockNumber && { stockNumber: String(stockNumber).trim() }),
        ...(vehiclePrice !== undefined && {
            vehiclePrice: Number(vehiclePrice),
        }),
        ...(vehicleMarketPrice !== undefined && {
            vehicleMarketPrice: Number(vehicleMarketPrice),
        }),
        ...(vehicleLocation && {
            vehicleLocation: String(vehicleLocation).trim(),
        }),
        ...(vehicleImage && {
            vehicleImage: String(vehicleImage).trim(),
        }),
        ...(vehicleStatus && {
            vehicleStatus: String(vehicleStatus).trim(),
        }),
        ...(daysOnLot !== undefined && {
            daysOnLot: Number(daysOnLot),
        }),
    };

    if (vehicleId) {
        const normalizedVehicleId = String(vehicleId).trim();

        if (mongoose.Types.ObjectId.isValid(normalizedVehicleId)) {
            // Only a car from this dealership's own inventory can be linked.
            const vehicle = await Vehicle.findOne(ownDealershipVehicleFilter(normalizedVehicleId, orgId));
            if (!vehicle) {
                throw new ApiError(400, QUOTE_VEHICLE_NOT_IN_INVENTORY);
            }

            if (vehicle) {
                vehicleData = {
                    ...vehicleData,
                    vehicleId: vehicle._id,
                    vehicleName: `${vehicle.year} ${vehicle.make} ${vehicle.modelName}`,
                    vin: vehicle.vin || vehicleData.vin,
                    stockNumber: vehicle.stockNumber || vehicleData.stockNumber,
                    vehiclePrice: vehicle.price ?? vehicleData.vehiclePrice,
                    vehicleMarketPrice:
                        vehicle.msrp ?? vehicleData.vehicleMarketPrice,
                    vehicleLocation: vehicle.dealerCity
                        ? `${vehicle.dealerCity}, ${vehicle.dealerState}`
                        : vehicleData.vehicleLocation || 'Unknown',
                    vehicleImage:
                        vehicle.images && vehicle.images.length > 0
                            ? vehicle.images[0]
                            : vehicleData.vehicleImage ||
                              'https://images.unsplash.com/photo-1552519507-da3b142c6e3d?w=800&h=600&fit=crop',
                    vehicleStatus:
                        vehicle.status || vehicleData.vehicleStatus,
                    daysOnLot:
                        vehicle.daysOnLot ?? vehicleData.daysOnLot,
                };
            }
        } else {
            logger.warn(
                {
                    vehicleId: normalizedVehicleId,
                    stockNumber: vehicleData.stockNumber,
                    vin: vehicleData.vin,
                },
                'Quote received a non-ObjectId vehicle reference; using the CRM vehicle snapshot',
            );
        }
    }

    const fromCoords = await getCoordinatesFromZip(resolvedFromZip);
    if (!fromCoords) {
        throw new ApiError(400, `We couldn't find the origin ZIP code ${resolvedFromZip}. Check it and try again.`);
    }

    const toCoords = await getCoordinatesFromZip(resolvedToZip);
    if (!toCoords) {
        throw new ApiError(400, `We couldn't find the destination ZIP code ${resolvedToZip}. Check it and try again.`);
    }

    const miles = calculateDistance(
        fromCoords.lat,
        fromCoords.lon,
        toCoords.lat,
        toCoords.lon
    );
    const rate = calculateRate(miles, units, enclosedTrailer, vehicleInoperable);
    const eta = calculateETA(miles);
    // A quote made from a lead links to that lead when it's this dealership's;
    // otherwise the usual email/phone match applies.
    const chosenLeadLink = requestedLeadId
        ? await findLeadLinkById(orgId, requestedLeadId).catch((err) => {
            logger.warn({ err, orgId }, 'Could not look up the lead a quote was made from');
            return null;
        })
        : null;
    const leadLink = chosenLeadLink
        ?? await leadLinkFor(orgId, { email, phone }, { vehicleId: vehicleData.vehicleId, vin: vehicleData.vin });

    const quote = await Quote.create({
        firstName,
        lastName,
        email,
        phone,
        ...leadLink,
        ...vehicleData,
        fromZip: resolvedFromZip,
        toZip: resolvedToZip,
        fromAddress: resolvedFromAddress,
        toAddress: resolvedToAddress,
        ...(normalizedFromLocation && {
            fromLocation: normalizedFromLocation,
        }),
        ...(normalizedToLocation && {
            toLocation: normalizedToLocation,
        }),
        units,
        enclosedTrailer,
        vehicleInoperable,
        miles,
        rate,
        eta,
        status: 'pending',
        organizationId: orgId,
        ...(userId && { createdBy: userId })
    });

    const populatedQuote = await Quote.findById(quote._id)
        .populate('vehicleId', 'year make modelName vin stockNumber images dealerCity dealerState')
        .populate('createdBy', 'name email avatar')
        .populate('leadId', 'firstName lastName');

    // Create notification safely
    if (userId) {
        const { title, message } = notificationTemplates.quote_created({
            customerName: `${firstName} ${lastName}`,
            vehicleName: vehicleData.vehicleName,
            rate,
        });

        await safeCreateNotification({
            userId,
            organizationId: orgId,
            type: 'quote_created',
            title,
            message,
            metadata: {
                quoteId: quote._id.toString(),
                customerName: `${firstName} ${lastName}`,
                vehicleName: vehicleData.vehicleName,
                rate,
            },
        });
    }

    notifyOrgAdmins(
        orgId,
        'quote_created',
        'New Quote Created',
        `A new transportation quote has been created for ${firstName} ${lastName} — ${vehicleData.vehicleName}.`,
        { quoteId: quote._id.toString(), customerName: `${firstName} ${lastName}`, vehicleName: vehicleData.vehicleName }
    );

    res.status(201).json(
        new ApiResponse(201, populatedQuote, 'Quote created successfully')
    );

    // Real-time: notify org members
    const _ioC = getSocketIO();
    if (_ioC) _ioC.to(`org:${orgId}`).emit('quote:change', { action: 'created' });

    // Invalidate quote cache after creation
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);

    await activityService.createActivity({
        userId: userId || 'GUEST',
        organizationId: orgId,
        type: 'quote_created',
        title: 'Quote Created',
        description: `New transportation quote created for ${firstName} ${lastName}`,
        metadata: { quoteId: quote._id.toString(), vehicleName: vehicleData.vehicleName, rate },
        ipAddress: req.ip,
        userAgent: req.get('user-agent')
    });

    logger.info({ quoteId: quote._id, orgId }, 'New shipping quote created');
});

/** The longest reason staff can give a customer when declining their request. */
const DECLINE_REASON_MAX = 300;

const CUSTOMER_REQUEST_ALREADY_SENT = 'You already asked for this shipping quote. The dealership has your request.';

function splitAccountName(name: unknown): { firstName: string; lastName: string } {
    const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return { firstName: parts[0] ?? '', lastName: '' };
    return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

/** A phone number with its area code (10 to 15 digits), or "" when it isn't one. */
function usablePhone(value: unknown): string {
    const phone = String(value ?? '').trim();
    const digits = phone.replace(/\D/g, '');
    return phone.length <= 30 && digits.length >= 10 && digits.length <= 15 ? phone : '';
}

// What a customer types ends up on the dealership's quote cards and notices,
// so each field keeps a sensible length: [field, what the customer calls it, max].
const CUSTOMER_REQUEST_TEXT_LIMITS: ReadonlyArray<readonly [string, string, number]> = [
    ['firstName', 'first name', 80],
    ['lastName', 'last name', 80],
    ['toLocationName', 'delivery place name', 200],
    ['toStreetAddress', 'delivery street address', 200],
    ['toAddress', 'delivery address', 300],
    ['fullAddress', 'delivery address', 300],
    ['fromLocationName', 'pickup place name', 200],
    ['fromStreetAddress', 'pickup street address', 200],
    ['fromAddress', 'pickup address', 300],
];

/** The plain message for the first typed field that is too long, or null. */
function customerRequestTextTooLong(body: Record<string, unknown>): string | null {
    for (const [field, label, max] of CUSTOMER_REQUEST_TEXT_LIMITS) {
        if (String(body[field] ?? '').trim().length > max) {
            return `Keep the ${label} under ${max} characters, then send your request again.`;
        }
    }
    return null;
}

/** What a customer sees about their own request: no dealership internals. */
function customerRequestView(quote: any) {
    return {
        id: String(quote._id),
        vehicleName: quote.vehicleName,
        toAddress: quote.toAddress,
        miles: quote.miles,
        rate: quote.rate,
        eta: quote.eta,
        status: quote.status,
    };
}

/**
 * POST /api/quote-requests
 * A customer asks for shipping on a marketplace vehicle from the customer
 * portal. The request goes to the dealership that owns the vehicle, picks up
 * from that dealership's lot, and uses the customer's own account details,
 * never names or emails typed into the form.
 */
const createCustomerQuoteRequest = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as IUser | undefined;
    if (!user?._id) throw new ApiError(401, SIGN_IN_AGAIN);
    const body = (req.body ?? {}) as Record<string, any>;
    const tooLong = customerRequestTextTooLong(body);
    if (tooLong) throw new ApiError(400, tooLong);

    const vehicleId = String(body.vehicleId ?? '').trim();
    if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
        throw new ApiError(400, 'Choose a vehicle to get a shipping quote for.');
    }
    // Only vehicles customers can see on the marketplace (and shown on the dealership's plan, 2026-11-28).
    const vehicle: any = await Vehicle.findOne({
        _id: vehicleId,
        isDeleted: false,
        isArchived: { $ne: true },
        status: 'Ready for Sale',
        ...(await planListingQuery()),
    }).lean();
    if (!vehicle?.organizationId) {
        throw new ApiError(404, "This vehicle is no longer available, so we can't quote shipping for it. Refresh the page and choose another vehicle.");
    }
    const orgId = String(vehicle.organizationId);

    // Who is asking: the signed-in account. The form only fills gaps the
    // account doesn't have (a last name). The phone is the number typed on the
    // form, which starts filled in from the account, so a customer can give a
    // different number for this request; the account's is used when the form's
    // isn't a phone number (2026-11-10).
    const accountName = splitAccountName(user.name);
    const firstName = accountName.firstName || String(body.firstName ?? '').trim();
    const lastName = accountName.lastName || String(body.lastName ?? '').trim();
    const email = String(user.email ?? '').trim().toLowerCase();
    const accountPhone = usablePhone((user as any).personalInfo?.phone);
    const phone = usablePhone(body.phone) || accountPhone;
    if (!firstName || !lastName) {
        throw new ApiError(400, 'Enter your first and last name so the dealership knows who the quote is for.');
    }
    if (!phone) {
        throw new ApiError(400, 'Enter your phone number with the area code, for example (801) 555-0123, so the dealership can reach you about shipping.');
    }

    // Where to: the delivery address the customer entered.
    const toZipInput = String(body.toZip ?? body.zipCode ?? '').trim();
    const toLocation = body.toCity || body.toState
        ? normalizeStructuredQuoteLocation(
            { name: body.toLocationName, streetAddress: body.toStreetAddress, city: body.toCity, state: body.toState, zip: toZipInput },
            'Destination',
        )
        : undefined;
    const toZip = toLocation?.zip || toZipInput;
    const toAddress = toLocation ? formatLegacyQuoteAddress(toLocation) : String(body.toAddress ?? body.fullAddress ?? '').trim();
    if (!toZip || !toAddress) {
        throw new ApiError(400, 'Enter where the vehicle should go (city, state and ZIP code).');
    }
    if (!ZIP_RE.test(toZip)) {
        throw new ApiError(400, 'ZIP codes must be 5 digits. Check the delivery ZIP code.');
    }

    // Where from: the dealership's lot. The form's pickup is only used when the
    // vehicle has no lot address on file.
    const dealerZip = String(vehicle.dealerZip ?? '').trim();
    const dealerState = String(vehicle.dealerState ?? '').trim().toUpperCase();
    const fromLocation = ZIP_RE.test(dealerZip) && vehicle.dealerCity && /^[A-Z]{2}$/.test(dealerState)
        ? {
            name: String(vehicle.dealerName ?? '').trim(),
            streetAddress: String(vehicle.dealerAddress ?? '').trim(),
            city: String(vehicle.dealerCity).trim(),
            state: dealerState,
            zip: dealerZip,
            country: 'US',
        }
        : body.fromCity || body.fromState
            ? normalizeStructuredQuoteLocation(
                { name: body.fromLocationName, streetAddress: body.fromStreetAddress, city: body.fromCity, state: body.fromState, zip: body.fromZip },
                'Origin',
            )
            : undefined;
    const fromZip = fromLocation?.zip || String(body.fromZip ?? '').trim();
    const fromAddress = fromLocation ? formatLegacyQuoteAddress(fromLocation) : String(body.fromAddress ?? '').trim();
    if (!ZIP_RE.test(fromZip) || !fromAddress) {
        throw new ApiError(400, "We couldn't find where this vehicle is picked up from. Contact the dealership, or try again later.");
    }

    // While a request for the same car and destination is still pending,
    // asking again returns it instead of adding a duplicate to the Quotes tab.
    const pendingRequestFilter = {
        source: 'customer_portal',
        requestedBy: user._id,
        vehicleId: vehicle._id,
        toZip,
        status: 'pending',
    };
    const repeat = await Quote.findOne(pendingRequestFilter).lean();
    if (repeat) {
        return res.status(200).json(new ApiResponse(200, customerRequestView(repeat), CUSTOMER_REQUEST_ALREADY_SENT));
    }

    const fromCoords = await getCoordinatesFromZip(fromZip);
    if (!fromCoords) {
        throw new ApiError(400, `We couldn't find the pickup ZIP code ${fromZip}. Contact the dealership, or try again later.`);
    }
    const toCoords = await getCoordinatesFromZip(toZip);
    if (!toCoords) {
        throw new ApiError(400, `We couldn't find the delivery ZIP code ${toZip}. Check it and try again.`);
    }
    const enclosedTrailer = body.enclosedTrailer === true;
    const vehicleInoperable = body.vehicleInoperable === true;
    const miles = calculateDistance(fromCoords.lat, fromCoords.lon, toCoords.lat, toCoords.lon);
    const rate = calculateRate(miles, 1, enclosedTrailer, vehicleInoperable);
    const eta = calculateETA(miles);
    const vehicleName = `${vehicle.year} ${vehicle.make} ${vehicle.modelName}`;
    // Matched on the account's own details, so a number typed for this
    // request can't link it to someone else's lead.
    const leadLink = await leadLinkFor(orgId, { email, phone: accountPhone || phone }, { vehicleId: vehicle._id, vin: vehicle.vin });

    let quote;
    try {
        quote = await Quote.create({
            firstName,
            lastName,
            email,
            phone,
            vehicleId: vehicle._id,
            vehicleName,
            vin: vehicle.vin,
            stockNumber: vehicle.stockNumber,
            vehiclePrice: vehicle.price,
            vehicleMarketPrice: vehicle.msrp,
            vehicleLocation: vehicle.dealerCity ? `${vehicle.dealerCity}, ${vehicle.dealerState}` : 'Unknown',
            ...(vehicle.images?.length ? { vehicleImage: vehicle.images[0] } : {}),
            vehicleStatus: vehicle.status,
            daysOnLot: vehicle.daysOnLot,
            fromZip,
            toZip,
            fromAddress,
            toAddress,
            ...(fromLocation && { fromLocation }),
            ...(toLocation && { toLocation }),
            units: 1,
            enclosedTrailer,
            vehicleInoperable,
            miles,
            rate,
            eta,
            status: 'pending',
            organizationId: orgId,
            source: 'customer_portal',
            requestedBy: user._id,
            ...leadLink,
        });
    } catch (error: any) {
        // Another device sent the same request at the same moment and won;
        // the database rule refused this one, so return that request.
        if (error?.code !== 11000) throw error;
        const winner = await Quote.findOne(pendingRequestFilter).lean();
        if (!winner) throw error;
        return res.status(200).json(new ApiResponse(200, customerRequestView(winner), CUSTOMER_REQUEST_ALREADY_SENT));
    }

    res.status(201).json(
        new ApiResponse(201, customerRequestView(quote), 'Your shipping quote request was sent to the dealership.'),
    );

    const destination = toLocation ? `${toLocation.city}, ${toLocation.state}` : toZip;
    notifyOrgAdmins(
        orgId,
        'quote_created',
        'New Shipping Request',
        `${firstName} ${lastName} asked for a shipping quote for ${vehicleName} to ${destination}.`,
        { quoteId: quote._id.toString(), customerName: `${firstName} ${lastName}`, vehicleName, source: 'customer_portal' },
    );
    // The linked lead's salesperson hears it too, unless they're an admin
    // and already got the notice above.
    void notifyQuoteSalesperson(orgId, quote._id, { skipAdmins: true });
    getSocketIO()?.to(`org:${orgId}`).emit('quote:change', { action: 'created' });
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);
    await activityService.createActivity({
        userId: user._id.toString(),
        organizationId: orgId,
        type: 'quote_created',
        title: 'Customer Shipping Request',
        description: `${firstName} ${lastName} asked for a shipping quote from the customer portal`,
        metadata: { quoteId: quote._id.toString(), vehicleName, rate, source: 'customer_portal' },
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
    });

    logger.info({ quoteId: quote._id, orgId }, 'Customer shipping quote request created');
});

/**
 * GET /api/quote-requests/mine
 * The signed-in customer's shipments and how each one is going, newest first
 * (the driver's name, photo and truck once they accept; see
 * customerShipments.service).
 */
const getMyShipments = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as IUser | undefined;
    if (!user?._id) throw new ApiError(401, SIGN_IN_AGAIN);
    const shipments = await listCustomerShipments(String(user._id));
    return res.status(200).json(new ApiResponse(200, shipments, 'Your shipments'));
});

/**
 * GET /api/quote-requests/:id/tracking
 * The live map for one of the customer's own shipments, from pickup until
 * delivery (see customerShipmentTracking). Anyone else's shipment is "not found".
 */
const getShipmentTracking = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as IUser | undefined;
    if (!user?._id) throw new ApiError(401, SIGN_IN_AGAIN);
    const view = await customerShipmentTracking(String(user._id), req.params.id);
    return res.status(200).json(new ApiResponse(200, view, 'Shipment tracking'));
});

/**
 * POST /api/quote-requests/:id/withdraw
 * The customer withdraws their own request while it's still waiting for the
 * dealership (decided 2026-11-02). It closes as withdrawn, kept for history,
 * and the dealership's admins and the lead's salesperson are told. Once the
 * dealership has answered, the customer contacts them instead.
 */
const withdrawCustomerQuoteRequest = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as IUser | undefined;
    if (!user?._id) throw new ApiError(401, SIGN_IN_AGAIN);
    const quoteId = String(req.params.id ?? '').trim();
    if (!mongoose.Types.ObjectId.isValid(quoteId)) {
        throw new ApiError(400, "This request link isn't valid. Open My Shipments and try again.");
    }

    const mine = { _id: quoteId, requestedBy: user._id, source: 'customer_portal' };
    const quote: any = await Quote.findOneAndUpdate(
        { ...mine, status: 'pending' },
        { $set: { status: 'rejected', closedReason: 'customer_withdrew', closedAt: new Date() }, $unset: { declineReason: '' } },
        { new: true },
    ).lean();
    if (!quote) {
        const existing = await Quote.findOne(mine).select('status closedReason').lean<{ status?: string; closedReason?: string }>();
        if (!existing) throw new ApiError(404, "We couldn't find this request. Refresh My Shipments to see your latest requests.");
        if (existing.status === 'rejected' && existing.closedReason === 'customer_withdrew') {
            return res.status(200).json(new ApiResponse(200, { id: quoteId, stage: 'withdrawn' }, 'You already withdrew this request.'));
        }
        throw new ApiError(409, 'The dealership has already answered this request, so it can\'t be withdrawn here. Contact the dealership to cancel it.');
    }

    res.status(200).json(new ApiResponse(200, { id: quoteId, stage: 'withdrawn' }, 'Your request was withdrawn. The dealership has been told.'));

    const orgId = String(quote.organizationId ?? '');
    const customerName = [quote.firstName, quote.lastName].map((part: unknown) => String(part ?? '').trim()).filter(Boolean).join(' ') || 'A customer';
    const vehicleName = String(quote.vehicleName ?? '').trim() || 'a vehicle';
    notifyOrgAdmins(
        orgId,
        'quote_updated',
        'Shipping Request Withdrawn',
        `${customerName} withdrew their shipping request for ${vehicleName}. No action is needed.`,
        { quoteId, customerName, vehicleName, source: 'customer_portal' },
    );
    void notifyQuoteSalesperson(orgId, quote._id, { skipAdmins: true }, 'withdrawn');
    getSocketIO()?.to(`org:${orgId}`).emit('quote:change', { action: 'updated' });
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);
    await activityService.createActivity({
        userId: user._id.toString(),
        organizationId: orgId,
        type: 'quote_updated',
        title: 'Customer Withdrew a Shipping Request',
        description: `${customerName} withdrew their shipping request from the customer portal`,
        metadata: { quoteId, vehicleName, source: 'customer_portal' },
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
    });
});

/**
 * GET /api/quotes/for-lead/:leadId
 * A CRM lead's shipping quotes and the load each became, newest first, for
 * the lead page. Staff only; this dealership's records only.
 */
const getQuotesForLead = asyncHandler(async (req: Request, res: Response) => {
    const orgId = req.orgId as string;
    const shipments = await listLeadShipments(orgId, req.params.leadId);
    return res.status(200).json(new ApiResponse(200, shipments, 'Shipping quotes for this lead'));
});

/**
 * What staff see about a staff quote's portal account: who follows the
 * shipment in their customer portal, and whether staff stopped sharing it.
 * Null for portal requests (labelled "From customer portal") and for emails
 * no verified customer account uses.
 */
function portalCustomerView(
    quote: { source?: string | null; email?: unknown; portalShareOff?: boolean | null },
    accounts: Map<string, PortalCustomer>,
): { name: string; shared: boolean } | null {
    if (!isStaffQuote(quote)) return null;
    const account = accounts.get(String(quote.email ?? '').trim().toLowerCase());
    return account ? { name: account.name || 'Customer', shared: !quote.portalShareOff } : null;
}

/**
 * POST /api/quotes/:id/portal-share  { share: boolean }
 * Staff stop sharing a staff quote's shipment with the customer's portal
 * account ("Unlink"), or share it again ("Link again"). The account is always
 * the one whose verified email is the quote's email; staff can't pick another.
 */
const setPortalShare = asyncHandler(async (req: Request, res: Response) => {
    const orgId = req.orgId as string;
    const userId = getUserId(req);
    const share = req.body?.share;
    if (typeof share !== 'boolean') {
        throw new ApiError(400, 'Choose whether to share this shipment with the customer\'s portal.');
    }
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) {
        throw new ApiError(404, QUOTE_NOT_FOUND);
    }
    const quote = await Quote.findOne({ _id: req.params.id, organizationId: orgId })
        .select('source email portalShareOff');
    if (!quote) throw new ApiError(404, QUOTE_NOT_FOUND);
    if (!isStaffQuote(quote)) {
        throw new ApiError(409, 'This request came from the customer\'s own portal, so it always shows there. Decline it or delete it instead.');
    }

    await Quote.updateOne(
        { _id: quote._id, organizationId: orgId },
        share
            ? { $unset: { portalShareOff: '', portalShareOffAt: '', portalShareOffBy: '' } }
            : { $set: { portalShareOff: true, portalShareOffAt: new Date(), ...(userId ? { portalShareOffBy: userId } : {}) } },
    );
    // An unlinked customer stops getting the driver's live position at once.
    forgetShipmentFollowers();

    const account = await findPortalCustomerByEmail(quote.email);
    const portalCustomer = account ? { name: account.name || 'Customer', shared: share } : null;
    // The customer, driver and dispatcher see the change at once.
    void announceShipmentSharing(orgId, String(quote._id), account?.id ?? null, share);

    await cacheService.invalidateByPrefix(`quotes:${orgId}`);
    getSocketIO()?.to(`org:${orgId}`).emit('quote:change', { action: 'updated', quoteId: String(quote._id) });
    logger.info({ quoteId: String(quote._id), orgId, share }, 'Staff changed whether a quote shows in the customer portal');

    return res.status(200).json(new ApiResponse(
        200,
        { portalCustomer },
        share
            ? (account
                ? `${account.name || 'The customer'} can follow this shipment in their portal again.`
                : 'Sharing is back on. No verified customer account uses this email yet, so nobody follows it for now.')
            : 'The customer no longer sees this shipment in their portal or gets its updates.',
    ));
});

/**
 * Get all quotes (cross-org — all orgs visible for transparency)
 */
const getQuotes = asyncHandler(async (req: Request, res: Response) => {
    const { status, search, origin, destination } = req.query;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;
    const orgId = req.orgId as string;

    const filter: any = {
        organizationId: orgId,
    };
    if (status && status !== 'all') {
        filter.status = status;
    }
    // The Quotes tab's "From customer portal" filter.
    const customerRequestsOnly = req.query.source === 'customer_portal';
    if (customerRequestsOnly) {
        filter.source = 'customer_portal';
    }
    const safeSearch = normalizeSearchQuery(search);
    const safeOrigin = normalizeSearchQuery(origin);
    const safeDestination = normalizeSearchQuery(destination);
    const andConditions: any[] = [];

    if (safeSearch) {
        const escapedSearch = escapeRegex(safeSearch);
        andConditions.push({
            $or: [
                { firstName: { $regex: escapedSearch, $options: 'i' } },
                { lastName: { $regex: escapedSearch, $options: 'i' } },
                { email: { $regex: escapedSearch, $options: 'i' } },
                { phone: { $regex: escapedSearch, $options: 'i' } },
                { vin: { $regex: escapedSearch, $options: 'i' } },
                { stockNumber: { $regex: escapedSearch, $options: 'i' } },
                { vehicleName: { $regex: escapedSearch, $options: 'i' } },
                { fromAddress: { $regex: escapedSearch, $options: 'i' } },
                { toAddress: { $regex: escapedSearch, $options: 'i' } },
                { 'fromLocation.city': { $regex: escapedSearch, $options: 'i' } },
                { 'fromLocation.state': { $regex: escapedSearch, $options: 'i' } },
                { 'toLocation.city': { $regex: escapedSearch, $options: 'i' } },
                { 'toLocation.state': { $regex: escapedSearch, $options: 'i' } },
            ],
        });
    }

    if (safeOrigin) {
        const escapedOrigin = escapeRegex(safeOrigin);
        andConditions.push({
            $or: [
                { fromAddress: { $regex: escapedOrigin, $options: 'i' } },
                { fromZip: { $regex: escapedOrigin, $options: 'i' } },
                { 'fromLocation.name': { $regex: escapedOrigin, $options: 'i' } },
                { 'fromLocation.streetAddress': { $regex: escapedOrigin, $options: 'i' } },
                { 'fromLocation.city': { $regex: escapedOrigin, $options: 'i' } },
                { 'fromLocation.state': { $regex: escapedOrigin, $options: 'i' } },
                { 'fromLocation.zip': { $regex: escapedOrigin, $options: 'i' } },
            ],
        });
    }

    if (safeDestination) {
        const escapedDestination = escapeRegex(safeDestination);
        andConditions.push({
            $or: [
                { toAddress: { $regex: escapedDestination, $options: 'i' } },
                { toZip: { $regex: escapedDestination, $options: 'i' } },
                { 'toLocation.name': { $regex: escapedDestination, $options: 'i' } },
                { 'toLocation.streetAddress': { $regex: escapedDestination, $options: 'i' } },
                { 'toLocation.city': { $regex: escapedDestination, $options: 'i' } },
                { 'toLocation.state': { $regex: escapedDestination, $options: 'i' } },
                { 'toLocation.zip': { $regex: escapedDestination, $options: 'i' } },
            ],
        });
    }

    if (andConditions.length > 0) {
        filter.$and = andConditions;
    }

    const isCacheable = !safeSearch && !safeOrigin && !safeDestination;
    const cacheKey = `quotes:${orgId}:list:${status || 'all'}${customerRequestsOnly ? ':customer_portal' : ''}:p${page}:l${limit}`;

    if (isCacheable) {
        const cached = await cacheService.get(cacheKey);
        if (cached) {
            return res.json(new ApiResponse(200, cached, 'Quotes fetched successfully'));
        }
    }

    const [total, quotes, statusCounts] = await Promise.all([
        Quote.countDocuments(filter),
        Quote.find(filter)
            .populate('vehicleId', 'year make modelName vin stockNumber images dealerCity dealerState')
            .populate('createdBy', 'name email avatar')
            .populate('leadId', 'firstName lastName')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        // The Quotes tab counts: every quote of the dealership, by status
        // (first page only; the tabs read them from there).
        page === 1
            ? Quote.aggregate([
                { $match: { organizationId: orgId } },
                { $group: { _id: '$status', count: { $sum: 1 } } },
            ]).then(quoteStatusCounts)
            : Promise.resolve(undefined),
    ]);

    // Attach organization name to each quote
    const uniqueOrgIds = [...new Set(quotes.map(q => q.organizationId).filter(Boolean))]
        .filter(id => /^[0-9a-fA-F]{24}$/.test(String(id)));
    const orgs = await Organization.find({ _id: { $in: uniqueOrgIds } }).select('name logoUrl');
    const orgMap = new Map<string, { name: string; logoUrl?: string }>();
    orgs.forEach(o => orgMap.set(o._id.toString(), { name: o.name, logoUrl: o.logoUrl }));

    // Staff see when a quote's vehicle was sold or removed from inventory.
    const vehicleIdOf = (q: any) => String(q.populated?.('vehicleId') ?? q.vehicleId?._id ?? q.vehicleId ?? '');
    const quoteVehicleIds = [...new Set(quotes.map(vehicleIdOf).filter((id) => /^[0-9a-fA-F]{24}$/.test(id)))];
    const vehicleStates = new Map<string, VehicleState>();
    if (quoteVehicleIds.length) {
        const vehicles = await Vehicle.find({ _id: { $in: quoteVehicleIds } }).select('status isDeleted isArchived').lean<any[]>();
        const found = new Map(vehicles.map((vehicle) => [String(vehicle._id), vehicle]));
        for (const id of quoteVehicleIds) vehicleStates.set(id, vehicleStateOf(found.get(id)));
    }

    // Staff quotes: the customer account that follows the shipment in its
    // portal (verified email match), so staff can spot a wrong email.
    const portalCustomers = await findPortalCustomersByEmail(
        quotes.filter((q) => isStaffQuote(q)).map((q) => q.email),
    ).catch((err) => {
        logger.warn({ err, orgId }, 'Could not look up the portal accounts for staff quotes');
        return new Map();
    });

    const quotesWithOrg = quotes.map(q => {
        const vehicleState = vehicleStates.get(vehicleIdOf(q));
        return {
            ...(q.toJSON()),
            organization: orgMap.get(q.organizationId) || { name: 'Unknown Org' },
            ...(vehicleState && vehicleState !== 'available' ? { vehicleState } : {}),
            portalCustomer: portalCustomerView(q, portalCustomers),
        };
    });

    const totalPages = Math.ceil(total / limit);
    const responseData = {
        quotes: quotesWithOrg,
        pagination: { page, limit, total, totalPages, hasMore: page < totalPages },
        ...(statusCounts ? { statusCounts } : {}),
    };

    if (isCacheable) {
        await cacheService.set(cacheKey, responseData, QUOTE_CACHE_TTL);
    }

    res.json(new ApiResponse(200, responseData, 'Quotes fetched successfully'));
});

/**
 * Get quote by ID
 */
const getQuoteById = asyncHandler(async (req: Request, res: Response) => {
    const orgId = req.orgId as string;
    const quote = await Quote.findOne({ _id: req.params.id, organizationId: orgId })
        .populate('vehicleId', 'year make modelName vin stockNumber images dealerCity dealerState')
        .populate('createdBy', 'name email avatar')
        .populate('leadId', 'firstName lastName');

    if (!quote) {
        throw new ApiError(404, QUOTE_NOT_FOUND);
    }

    res.json(new ApiResponse(200, quote, 'Quote fetched successfully'));
});

/**
 * Update quote - FULL UPDATE
 */
const updateQuote = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const orgId = req.orgId as string;
    const {
        firstName,
        lastName,
        email,
        phone,
        fromZip,
        toZip,
        fromAddress,
        toAddress,
        fromLocation,
        toLocation,
        units,
        enclosedTrailer,
        vehicleInoperable,
        vehicleName,
        vin,
        stockNumber,
        vehicleLocation,
        rate,
        miles,
        eta,
        status,
        expectedUpdatedAt
    } = req.body;

    const updateData: any = {};
    const normalizedFromLocation =
        fromLocation !== undefined
            ? normalizeStructuredQuoteLocation(
                  fromLocation as QuoteLocationInput,
                  'Origin',
              )
            : undefined;

    const normalizedToLocation =
        toLocation !== undefined
            ? normalizeStructuredQuoteLocation(
                  toLocation as QuoteLocationInput,
                  'Destination',
              )
            : undefined;

    if (firstName !== undefined) updateData.firstName = firstName;
    if (lastName !== undefined) updateData.lastName = lastName;
    if (email !== undefined) updateData.email = email;
    if (phone !== undefined) updateData.phone = phone;

    // New contact details can point to a different CRM lead, or to none.
    // Unchanged details keep the current link, so a quote made from a lead
    // stays with that lead when staff edit something else.
    if (email !== undefined || phone !== undefined) {
        const current = await Quote.findOne({ _id: req.params.id, organizationId: orgId })
            .select('email phone vehicleId vin leadId')
            .lean<{ email?: string; phone?: string; vehicleId?: unknown; vin?: string; leadId?: unknown }>();
        const nextEmail = email !== undefined ? email : current?.email;
        const nextPhone = phone !== undefined ? phone : current?.phone;
        const contactChanged = normalizeIdentityEmail(nextEmail) !== normalizeIdentityEmail(current?.email)
            || normalizeIdentityPhone(nextPhone) !== normalizeIdentityPhone(current?.phone);
        if (contactChanged || !current?.leadId) {
            const leadLink = await leadLinkFor(
                orgId,
                { email: nextEmail, phone: nextPhone },
                { vehicleId: current?.vehicleId, vin: vin !== undefined ? vin : current?.vin },
            );
            if (leadLink !== undefined) {
                updateData.leadId = leadLink?.leadId ?? null;
                updateData.customerRecordId = leadLink?.customerRecordId ?? null;
            }
        }
    }
    if (vehicleName !== undefined) updateData.vehicleName = vehicleName;
    if (vin !== undefined) updateData.vin = vin;
    if (stockNumber !== undefined) updateData.stockNumber = stockNumber;
    if (vehicleLocation !== undefined) updateData.vehicleLocation = vehicleLocation;
    if (normalizedFromLocation) {
        updateData.fromLocation = normalizedFromLocation;
        updateData.fromZip = normalizedFromLocation.zip;
        updateData.fromAddress = formatLegacyQuoteAddress(
            normalizedFromLocation,
        );
    } else {
        if (fromZip !== undefined) updateData.fromZip = fromZip;
        if (fromAddress !== undefined) updateData.fromAddress = fromAddress;

        // A legacy route edit cannot safely keep an older structured object,
        // so null it and let conversion fall back to the updated legacy fields.
        if (fromZip !== undefined || fromAddress !== undefined) {
            updateData.fromLocation = null;
        }
    }

    if (normalizedToLocation) {
        updateData.toLocation = normalizedToLocation;
        updateData.toZip = normalizedToLocation.zip;
        updateData.toAddress = formatLegacyQuoteAddress(
            normalizedToLocation,
        );
    } else {
        if (toZip !== undefined) updateData.toZip = toZip;
        if (toAddress !== undefined) updateData.toAddress = toAddress;

        if (toZip !== undefined || toAddress !== undefined) {
            updateData.toLocation = null;
        }
    }
    if (units !== undefined) updateData.units = units;
    if (enclosedTrailer !== undefined) updateData.enclosedTrailer = enclosedTrailer;
    if (vehicleInoperable !== undefined) updateData.vehicleInoperable = vehicleInoperable;
    if (rate !== undefined) updateData.rate = rate;
    if (miles !== undefined) updateData.miles = miles;
    if (eta !== undefined) updateData.eta = eta;

    if (status !== undefined) {
        const validStatuses = ['pending', 'accepted', 'rejected', 'booked'];
        if (!validStatuses.includes(status)) {
            throw new ApiError(400, 'Choose a valid quote status: Pending, Accepted, Rejected or Booked.');
        }
        updateData.status = status;
    }

    if (
        fromZip !== undefined ||
        toZip !== undefined ||
        normalizedFromLocation ||
        normalizedToLocation
    ) {
        const quote = await Quote.findOne({ _id: req.params.id, organizationId: orgId });
        if (!quote) {
            throw new ApiError(404, QUOTE_NOT_FOUND);
        }

        const finalFromZip =
            updateData.fromZip || fromZip || quote.fromZip;
        const finalToZip =
            updateData.toZip || toZip || quote.toZip;
        const finalUnits = units !== undefined ? units : quote.units;
        const finalEnclosed = enclosedTrailer !== undefined ? enclosedTrailer : quote.enclosedTrailer;
        const finalInoperable = vehicleInoperable !== undefined ? vehicleInoperable : quote.vehicleInoperable;

        try {
            const fromCoords = await getCoordinatesFromZip(finalFromZip);
            const toCoords = await getCoordinatesFromZip(finalToZip);

            if (fromCoords && toCoords) {
                const newMiles = calculateDistance(
                    fromCoords.lat,
                    fromCoords.lon,
                    toCoords.lat,
                    toCoords.lon
                );
                const newRate = calculateRate(newMiles, finalUnits, finalEnclosed, finalInoperable);
                const newEta = calculateETA(newMiles);

                updateData.miles = newMiles;
                updateData.rate = newRate;
                updateData.eta = newEta;
            }
        } catch (error) {
            console.error('Error recalculating shipping details:', error);
        }
    }

    // The status before this edit, so a customer is told only when it really changes.
    const statusBefore = status !== undefined
        ? await Quote.findOne({ _id: req.params.id, organizationId: orgId })
            .select('status source')
            .lean<{ status?: string; source?: string }>()
        : null;
    // A request closed because its vehicle left the marketplace stops saying
    // so once staff give it another status.
    if (status !== undefined && status !== 'rejected') {
        updateData.$unset = { closedReason: '', closedAt: '', declineReason: '' };
    }

    // Saved only if nobody changed the quote since this staff member opened it.
    const quote = await Quote.findOneAndUpdate(
        { _id: req.params.id, organizationId: orgId, ...openedQuoteVersion(expectedUpdatedAt) },
        updateData,
        { new: true, runValidators: true }
    ).populate('vehicleId', 'year make modelName vin stockNumber images dealerCity dealerState')
        .populate('leadId', 'firstName lastName');

    if (!quote) {
        const stillThere = await Quote.exists({ _id: req.params.id, organizationId: orgId });
        throw stillThere ? new ApiError(409, QUOTE_CHANGED_WHILE_EDITING) : new ApiError(404, QUOTE_NOT_FOUND);
    }

    // Create notification safely
    if (userId || status === 'accepted') {
        const nType = status === 'accepted' ? 'quote_accepted' : 'quote_updated';
        const { title, message } = notificationTemplates[nType]({
            customerName: `${quote.firstName} ${quote.lastName}`,
            vehicleName: quote.vehicleName,
        });

        if (userId) {
            await safeCreateNotification({
                userId,
                organizationId: orgId,
                type: nType,
                title,
                message,
                metadata: {
                    quoteId: quote._id.toString(),
                    customerName: `${quote.firstName} ${quote.lastName}`,
                    vehicleName: quote.vehicleName,
                    status: quote.status,
                },
            });
        }

        // If it was accepted, also broadcast to the whole org
        if (status === 'accepted') {
            await notifyOrgAdmins(
                orgId,
                'quote_accepted',
                title,
                message,
                { quoteId: quote._id.toString(), customerName: `${quote.firstName} ${quote.lastName}` }
            );
        }
    }  

    res.json(new ApiResponse(200, quote, 'Quote updated successfully'));

    // A customer who sent this request from the customer portal hears the answer.
    if (
        statusBefore?.source === 'customer_portal' &&
        statusBefore.status !== status &&
        (status === 'accepted' || status === 'rejected')
    ) {
        await notifyQuoteCustomer(orgId, quote._id, status === 'accepted' ? 'accepted' : 'declined');
    }

    // Real-time: notify org members
    const _ioU = getSocketIO();
    if (_ioU) _ioU.to(`org:${orgId}`).emit('quote:change', { action: 'updated' });

    // Invalidate quote cache on update
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);

    await activityService.createActivity({
        userId: userId || 'SYSTEM',
        organizationId: orgId,
        type: 'quote_updated',
        title: 'Quote Updated',
        description: `Quote details modified for ${quote.firstName} ${quote.lastName}`,
        metadata: { quoteId: quote._id.toString(), status: quote.status },
        ipAddress: req.ip
    });

    logger.info({ quoteId: quote._id, orgId }, 'Quote details updated');
});

/**
 * Update quote status (kept for backward compatibility)
 */
const updateQuoteStatus = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const orgId = req.orgId as string;
    const { status, expectedStatus } = req.body;

    const validStatuses = ['pending', 'accepted', 'rejected', 'booked'];
    if (!validStatuses.includes(status)) {
        throw new ApiError(400, 'Choose a valid quote status: Pending, Accepted, Rejected or Booked.');
    }

    // An optional reason when declining, which a customer portal requester sees.
    const declineReason = status === 'rejected' && typeof req.body?.declineReason === 'string'
        ? req.body.declineReason.trim()
        : '';
    if (declineReason.length > DECLINE_REASON_MAX) {
        throw new ApiError(400, `Keep the reason under ${DECLINE_REASON_MAX} characters, then decline again.`);
    }

    // The status before this change, so a customer is told only when it really changes.
    const before = await Quote.findOne({ _id: req.params.id, organizationId: orgId })
        .select('status source leadId email phone vehicleId vin')
        .lean<{ status?: string; source?: string; leadId?: unknown; email?: string; phone?: string; vehicleId?: unknown; vin?: string }>();
    if (!before) {
        throw new ApiError(404, QUOTE_NOT_FOUND);
    }

    // Someone else answered (or changed) it since this staff member looked.
    const changedMeanwhile = quoteStatusChangedMeanwhile(before.status, expectedStatus);
    if (changedMeanwhile) {
        throw new ApiError(409, changedMeanwhile, [{ type: QUOTE_STATUS_CHANGED_TYPE, status: before.status ?? null }]);
    }

    // A lead added to the CRM after the quote was made is linked when staff
    // accept or decline it. An existing link is never changed here.
    const lateLeadLink = before && !before.leadId && (status === 'accepted' || status === 'rejected')
        ? await leadLinkFor(orgId, { email: before.email, phone: before.phone }, { vehicleId: before.vehicleId, vin: before.vin })
        : undefined;
    const statusSet = { status, ...(lateLeadLink ?? {}) };

    // Saved only if the status is still the one just checked, so two staff
    // answering at the same moment can't both send the customer an answer.
    const quote = await Quote.findOneAndUpdate(
        { _id: req.params.id, organizationId: orgId, status: before.status ?? null },
        // A request closed because its vehicle left the marketplace (or a
        // decline reason) stops applying once staff give it another status.
        status === 'rejected'
            ? declineReason
                ? { $set: { ...statusSet, declineReason } }
                : { $set: statusSet, $unset: { declineReason: '' } }
            : { $set: statusSet, $unset: { closedReason: '', closedAt: '', declineReason: '' } },
        { new: true }
    ).populate('vehicleId', 'year make modelName vin stockNumber images dealerCity dealerState')
        .populate('leadId', 'firstName lastName');

    if (!quote) {
        const latest = await Quote.findOne({ _id: req.params.id, organizationId: orgId })
            .select('status')
            .lean<{ status?: string }>();
        if (!latest) throw new ApiError(404, QUOTE_NOT_FOUND);
        throw new ApiError(
            409,
            quoteStatusChangedMeanwhile(latest.status, before.status ?? '') ?? QUOTE_CHANGED_WHILE_EDITING,
            [{ type: QUOTE_STATUS_CHANGED_TYPE, status: latest.status ?? null }],
        );
    }

    // Create notification safely
    if (userId || status === 'accepted') {
        const nType = status === 'accepted' ? 'quote_accepted' : 'quote_updated';
        const { title, message } = notificationTemplates[nType]({
            customerName: `${quote.firstName} ${quote.lastName}`,
            vehicleName: quote.vehicleName || 'N/A',
        });

        if (userId) {
            await safeCreateNotification({
                userId,
                organizationId: orgId,
                type: nType,
                title: status === 'accepted' ? 'Quote Accepted' : 'Quote Status Updated',
                message: status === 'accepted' ? message : `Quote status changed to ${status} for ${quote.firstName} ${quote.lastName}`,
                metadata: {
                    quoteId: quote._id.toString(),
                    customerName: `${quote.firstName} ${quote.lastName}`,
                    status,
                },
            });
        }

        if (status === 'accepted') {
            await notifyOrgAdmins(
                orgId,
                'quote_accepted',
                'Quote Accepted',
                message,
                { quoteId: quote._id.toString(), customerName: `${quote.firstName} ${quote.lastName}` }
            );
        }
    }

    res.json(new ApiResponse(200, quote, 'Quote status updated successfully'));

    // A customer who sent this request from the customer portal hears the answer.
    if (
        before?.source === 'customer_portal' &&
        before.status !== status &&
        (status === 'accepted' || status === 'rejected')
    ) {
        await notifyQuoteCustomer(
            orgId,
            quote._id,
            status === 'accepted' ? 'accepted' : 'declined',
            declineReason ? { declineReason } : {},
        );
    }

    // Invalidate quote cache on status change
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);

    await activityService.createActivity({
        userId: userId || 'SYSTEM',
        organizationId: orgId,
        type: 'quote_updated',
        title: 'Status Changed',
        description: `Quote status changed to ${status} for ${quote.firstName} ${quote.lastName}`,
        metadata: { quoteId: quote._id.toString(), status }
    });

    logger.info({ quoteId: quote._id, status }, 'Quote status updated');
});

/**
 * Delete quote
 */
const deleteQuote = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const orgId = req.orgId as string;
    const quoteId = req.params.id;

    /*
     * Delete in one atomic database operation.
     *
     * Production can briefly display an already-deleted quote when a cached
     * quote list or another browser session is stale. Treating a repeated
     * DELETE as success makes the endpoint idempotent and prevents the UI from
     * remaining stuck on "Deleting..." because of a harmless 404.
     */
    // A customer's request linked to a load (not cancelled) stays: the
    // customer follows that shipment in My Shipments.
    if (mongoose.Types.ObjectId.isValid(String(quoteId))) {
        const existing = await Quote.findOne({ _id: quoteId, organizationId: orgId })
            .select('source')
            .lean<{ source?: string }>();
        if (existing?.source === 'customer_portal') {
            const liveLoad = await Load.findOne({ quoteId, organizationId: orgId, status: { $ne: 'Cancelled' } })
                .select('loadNumber')
                .lean<{ loadNumber?: string }>();
            if (liveLoad) {
                throw new ApiError(
                    409,
                    `This customer's request is linked to load ${liveLoad.loadNumber}, which they follow in My Shipments, so it can't be deleted. If that shipment isn't happening, cancel the load first, then delete the request.`,
                );
            }
        }
    }

    const quote = await Quote.findOneAndDelete({
        _id: quoteId,
        organizationId: orgId,
    });

    /*
     * Always invalidate list caches, including when the record was already
     * deleted. This removes stale quote cards from production immediately.
     */
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);

    if (!quote) {
        logger.info(
            { quoteId, orgId },
            'Quote was already deleted or was no longer visible to this organization',
        );

        return res.json(
            new ApiResponse(
                200,
                null,
                'Quote is already deleted',
            ),
        );
    }

    const customerName = `${quote.firstName} ${quote.lastName}`;
    const vehicleName = quote.vehicleName;

    // Update connected clients immediately.
    const io = getSocketIO();
    if (io) {
        io.to(`org:${orgId}`).emit('quote:change', {
            action: 'deleted',
            quoteId,
        });
    }

    /*
     * Return success as soon as the database deletion and cache invalidation
     * are complete. Notifications and activity logging are non-critical and
     * should not keep the production Delete button loading.
     */
    res.json(
        new ApiResponse(
            200,
            null,
            'Quote deleted successfully',
        ),
    );

    void (async () => {
        const backgroundTasks: Promise<unknown>[] = [];

        // A customer whose open request was deleted is told it was closed,
        // so it doesn't just vanish from My Shipments.
        if (quote.source === 'customer_portal' && ['pending', 'accepted'].includes(String(quote.status))) {
            backgroundTasks.push(notifyCustomerOfDeletedRequest(orgId, quote));
        }

        if (userId) {
            const { title, message } = notificationTemplates.quote_deleted({
                customerName,
                vehicleName,
            });

            backgroundTasks.push(
                safeCreateNotification({
                    userId,
                    organizationId: orgId,
                    type: 'quote_deleted',
                    title,
                    message,
                    metadata: {
                        customerName,
                        vehicleName,
                    },
                }),
            );
        }

        backgroundTasks.push(
            Promise.resolve(
                notifyOrgAdmins(
                    orgId,
                    'quote_deleted',
                    'Quote Deleted',
                    `Quote for ${customerName} (${vehicleName}) has been deleted.`,
                    { customerName, vehicleName },
                ),
            ),
        );

        backgroundTasks.push(
            activityService.createActivity({
                userId: userId || 'SYSTEM',
                organizationId: orgId,
                type: 'quote_deleted',
                title: 'Quote Deleted',
                description: `Quote for ${customerName} was removed from the system`,
            }),
        );

        const results = await Promise.allSettled(backgroundTasks);
        const failures = results.filter(
            (result) => result.status === 'rejected',
        );

        if (failures.length > 0) {
            logger.error(
                {
                    quoteId,
                    orgId,
                    failures: failures.map((failure) =>
                        failure.status === 'rejected'
                            ? failure.reason
                            : undefined,
                    ),
                },
                'Quote was deleted, but one or more background tasks failed',
            );
        }
    })();

    logger.warn({ quoteId, orgId }, 'Quote deleted');
});

/**
 * Convert a quote into a Load for dispatch
 * POST /api/quotes/:id/convert-to-load
 */
const convertToLoad = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const orgId = req.orgId as string;

    if (!userId) {
        throw new ApiError(
            401,
            SIGN_IN_AGAIN
        );
    }

    const quote = await Quote.findOne({
        _id: req.params.id,
        organizationId: orgId,
    });

    if (!quote) {
        throw new ApiError(404, QUOTE_NOT_FOUND);
    }

    if (quote.status === 'rejected') {
        throw new ApiError(400, 'This quote was rejected, so it can\'t be converted into a load. If the customer still wants the shipment, create a new quote for them.');
    }

    // One conversion at a time: claim the quote first (utils/quoteConversionClaim).
    const now = new Date();
    const claimed = await Quote.findOneAndUpdate(
        quoteConversionClaimFilter(quote._id, orgId, now),
        { $set: { convertingUntil: quoteConversionClaimUntil(now) } },
        { new: true, timestamps: false },
    );
    if (!claimed) {
        const converted = await Load.findOne({ quoteId: quote._id, organizationId: orgId, status: { $ne: 'Cancelled' } })
            .select('loadNumber')
            .lean<{ loadNumber?: string }>();
        throw new ApiError(
            409,
            converted
                ? `This quote was already converted into load ${converted.loadNumber}. Open that load in Transportation instead.`
                : QUOTE_BEING_CONVERTED,
        );
    }

    try {
        return await convertClaimedQuote(req, res, quote, orgId, userId);
    } finally {
        await Quote.updateOne({ _id: quote._id, organizationId: orgId }, { $unset: { convertingUntil: '' } }, { timestamps: false })
            .catch((err) => logger.warn({ err, quoteId: quote._id }, 'Could not release the quote conversion claim'));
    }
});

/** Convert to load, once this request holds the quote's claim. */
async function convertClaimedQuote(req: Request, res: Response, quote: IQuote, orgId: string, userId: string) {
    // One live load per quote. A quote still marked "booked" whose load was
    // deleted or cancelled has no live load anymore, so it may be converted
    // again (the cancelled load stays as its own record).
    const existingLoad = await Load.findOne({
        quoteId: quote._id,
        organizationId: orgId,
        status: { $ne: "Cancelled" },
    });

    if (existingLoad) {
        quote.status = "booked";
        await quote.save();

        throw new ApiError(
            409,
            `This quote was already converted into load ${existingLoad.loadNumber}. Open that load in Transportation instead.`
        );
    }

    if (quote.status === 'booked') {
        logger.info({ quoteId: quote._id, orgId }, 'Converting a booked quote whose load no longer exists');
    }

    /*
     * Quotes intentionally keep route entry lightweight and flexible.
     * Load records, however, need a structured location for dispatch,
     * driver routing, editing, and reporting.
     *
     * The frontend may therefore send optional structured route details:
     *   {
     *     pickupLocation: { address, city, state, zip },
     *     deliveryLocation: { address, city, state, zip }
     *   }
     *
     * If those overrides are absent, make a best-effort inference from the
     * quote's free-form address. Missing structure is left empty and the SAME
     * createLoadSchema used by normal Load creation remains the authority.
     */
    const US_STATE_CODES = new Set<string>(["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY"]);

    type ConversionLocationOverride = Partial<{
        name: string;
        address: string;
        city: string;
        state: string;
        zip: string;
        country: string;
    }>;

    const inferQuoteLocation = (
        address: string,
        zip: string,
    ) => {
        const normalizedAddress = String(address || '').trim();
        const normalizedZip = String(zip || '').trim();

        const inferred = {
            name: '',
            address: normalizedAddress,
            city: '',
            state: '',
            zip: normalizedZip,
            country: 'US',
        };

        if (!normalizedAddress) return inferred;

        const withoutTrailingZip = normalizedAddress
            .replace(/\s+\d{5}(?:-\d{4})?\s*$/, '')
            .trim();

        const stateMatch = withoutTrailingZip.match(
            /(,\s*|\s)([A-Za-z]{2})\s*$/
        );

        // Loose quote text such as "123 MABIN ST" is valid. Do not confuse a
        // street suffix with a state code or invent a city/state.
        if (!stateMatch || stateMatch.index == null) return inferred;

        const stateCandidate = stateMatch[2].toUpperCase();
        if (!US_STATE_CODES.has(stateCandidate)) return inferred;

        const beforeState = withoutTrailingZip
            .slice(0, stateMatch.index)
            .replace(/,\s*$/, '')
            .trim();

        // "Orem UT" can be inferred, but "123 Main CT" should not be treated
        // as City=123 Main / State=CT just because CT is a valid state code.
        const delimiter = stateMatch[1];
        if (!delimiter.includes(',') && /\d/.test(beforeState)) {
            return inferred;
        }

        inferred.state = stateCandidate;

        if (!beforeState) return inferred;

        const commaParts = beforeState
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);

        let city = commaParts[commaParts.length - 1] || '';

        if (commaParts.length === 1 && city.includes(' - ')) {
            const dashParts = city
                .split(/\s+-\s+/)
                .map((part) => part.trim())
                .filter(Boolean);

            if (dashParts.length >= 2) {
                city = dashParts[dashParts.length - 1];
                inferred.name = dashParts.slice(0, -1).join(' - ');
            }
        }

        inferred.city = city;
        return inferred;
    };

    const mergeConversionLocation = (
        quoteAddress: string,
        quoteZip: string,
        storedLocation:
            | {
                  name?: string;
                  streetAddress?: string;
                  city?: string;
                  state?: string;
                  zip?: string;
                  country?: string;
              }
            | null
            | undefined,
        override?: ConversionLocationOverride,
    ) => {
        const inferred = inferQuoteLocation(quoteAddress, quoteZip);

        return {
            name: String(
                override?.name ??
                    storedLocation?.name ??
                    inferred.name ??
                    ''
            ).trim(),
            address: String(
                override?.address ??
                    storedLocation?.streetAddress ??
                    inferred.address ??
                    ''
            ).trim(),
            city: String(
                override?.city ??
                    storedLocation?.city ??
                    inferred.city ??
                    ''
            ).trim(),
            state: String(
                override?.state ??
                    storedLocation?.state ??
                    inferred.state ??
                    ''
            ).trim().toUpperCase(),
            zip: String(
                override?.zip ??
                    storedLocation?.zip ??
                    inferred.zip ??
                    ''
            ).trim(),
            country: String(
                override?.country ??
                    storedLocation?.country ??
                    inferred.country ??
                    'US'
            ).trim().toUpperCase(),
        };
    };

    const requestedPickup =
        (req.body?.pickupLocation ?? undefined) as
            | ConversionLocationOverride
            | undefined;

    const requestedDelivery =
        (req.body?.deliveryLocation ?? undefined) as
            | ConversionLocationOverride
            | undefined;

    const pickupLocation = mergeConversionLocation(
        quote.fromAddress,
        quote.fromZip,
        quote.fromLocation as any,
        requestedPickup,
    );

    const deliveryLocation = {
        ...mergeConversionLocation(
            quote.toAddress,
            quote.toZip,
            quote.toLocation as any,
            requestedDelivery,
        ),
        // The quote's customer is who receives the car.
        ...quoteDeliveryContact(quote),
    };

    // Quote only stores open/enclosed. Map that choice to an existing,
    // canonical Load trailer type so converted loads behave like manually
    // created loads in validation, editing, cards, and driver compatibility.
    const trailerType = quote.enclosedTrailer
        ? 'enclosed_2car'
        : 'open_2car';

    const vehicleNameParts = (quote.vehicleName || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

    const possibleYear = Number.parseInt(vehicleNameParts[0] || '', 10);
    const vehicleYear = Number.isNaN(possibleYear)
        ? undefined
        : possibleYear;

    const convertedVehicle = {
        ...(quote.vehicleId && {
            vehicleId: quote.vehicleId.toString(),
        }),
        ...(quote.vin && { vin: quote.vin }),
        condition: quote.vehicleInoperable
            ? 'Inoperable' as const
            : 'Operable' as const,
        ...(quote.vehicleName
            ? {
                year: vehicleYear,
                make: vehicleNameParts[1] || undefined,
                model:
                    vehicleNameParts.slice(2).join(' ') ||
                    undefined,
            }
            : {}),
    };

    /*
     * Validate the generated Load-shaped data with the SAME schema used by
     * normal Create Load. This prevents the conversion endpoint from drifting
     * into a second, less strict Load format.
     *
     * Miles/estimatedRate are intentionally added after this validation because
     * normal createLoadSchema accepts dispatcher-entered pricing only; the
     * normal load controller computes those two server-side.
     */
    const conversionPayload = {
        postType: 'load-board' as const,
        pickupLocation,
        deliveryLocation,
        vehicles: [convertedVehicle],
        trailerType,
        additionalInfo: {
            visibility: 'public' as const,
            notes: `Converted from quote for ${quote.firstName} ${quote.lastName}`,
        },
        contract: {
            agreedToTerms: false,
        },
        pricing: {
            carrierPayAmount: quote.rate,
            copCodAmount: 0,
        },
    };

    const parsedConversion = createLoadSchema.safeParse(conversionPayload);

    if (!parsedConversion.success) {
        // The shared helper names the stop (Pickup/Delivery) for each problem.
        throw new ApiError(
            400,
            `This quote is missing route details, so it can't be converted into a load yet. ${describeValidationIssues(parsedConversion.error.issues)}`
        );
    }

    const load = await Load.create({
        organizationId: orgId,
        orgId: (req as Request & { orgObjectId?: unknown }).orgObjectId,
        createdBy: userId,
        quoteId: quote._id,

        ...parsedConversion.data,

        // A converted quote remains a Draft until dispatch intentionally posts
        // or assigns it; preserve the existing conversion workflow.
        status: 'Draft',

        pricing: {
            miles: quote.miles,
            estimatedRate: quote.rate,
            carrierPayAmount: quote.rate,
            copCodAmount: 0,
        },
    });

    // The customer's automatic SuprahPay shipping invoice at the quote price
    // (2026-11-25). Never blocks the conversion.
    await billConvertedQuoteLoad(load._id, quote, orgId, userId);

    // Preserve the quote for history and mark it as converted.
    quote.status = 'booked';
    // A lead added to the CRM after the quote was made is linked now, so the
    // load page and the salesperson's notices find it. An existing link stays.
    if (!quote.leadId) {
        const lateLeadLink = await leadLinkFor(orgId, { email: quote.email, phone: quote.phone }, { vehicleId: quote.vehicleId, vin: quote.vin });
        if (lateLeadLink) {
            quote.leadId = lateLeadLink.leadId;
            if (lateLeadLink.customerRecordId) quote.customerRecordId = lateLeadLink.customerRecordId;
        }
    }
    await quote.save();

    // Clear cached quote lists so the booked status is reflected.
    await cacheService.invalidateByPrefix(`quotes:${orgId}`);

    const io = getSocketIO();
    if (io) {
        io.to(`org:${orgId}`).emit('load:change', {
            action: 'created',
            loadId: load._id.toString(),
        });

        io.to(`org:${orgId}`).emit('quote:change', {
            action: 'updated',
            quoteId: quote._id.toString(),
        });
    }

    {
        const { title, message } = notificationTemplates.quote_converted({
            customerName: `${quote.firstName} ${quote.lastName}`,
            trackingNumber: load.loadNumber,
        });
        notifyOrgAdmins(orgId, 'quote_converted', title, message, {
            quoteId: quote._id.toString(),
            loadId: load._id.toString(),
            route: '/transportation?tab=shipments',
        }).catch((err) => logger.error(err, 'Failed to notify admins of quote conversion'));
    }

    // A customer who sent this request from the customer portal hears it's
    // booked. In the background, like the admins' notice; it never throws.
    if (quote.source === 'customer_portal') {
        void notifyQuoteCustomer(orgId, quote._id, 'booked', { loadNumber: load.loadNumber });
    } else {
        // A customer of a staff-made quote hears it by email instead.
        void emailStaffQuoteCustomer(orgId, quote._id, 'booked', { loadNumber: load.loadNumber });
    }

    logger.info(
        {
            quoteId: quote._id,
            loadId: load._id,
            orgId,
        },
        'Quote converted to load'
    );

    // Do not let activity logging prevent a successful conversion response.
    try {
        await activityService.createActivity({
            userId,
            organizationId: orgId,
            type: 'quote_updated',
            title: 'Quote Converted to Load',
            description: `Quote for ${quote.firstName} ${quote.lastName} converted to load ${load.loadNumber}`,
            metadata: {
                quoteId: quote._id.toString(),
                loadId: load._id.toString(),
            },
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
        });
    } catch (activityError) {
        logger.error(
            {
                err: activityError,
                quoteId: quote._id,
                loadId: load._id,
                orgId,
            },
            'Quote was converted, but activity logging failed'
        );
    }

    // Other live loads for the same car, so staff can check the new one isn't
    // a duplicate. Never blocks the conversion.
    const sameVehicleLoads = await findVehicleShipping(
        orgId,
        { vehicleIds: quote.vehicleId ? [String(quote.vehicleId)] : [], vins: quote.vin ? [quote.vin] : [] },
        { excludeLoadId: load._id },
    )
        .then((result) => result.loads.map(({ _id, loadNumber, status }) => ({ _id, loadNumber, status })))
        .catch((err) => {
            logger.warn({ err, quoteId: quote._id, loadId: load._id }, 'Could not check for other loads with the same car');
            return [];
        });

    return res.status(201).json(
        new ApiResponse(
            201,
            { ...load.toJSON(), sameVehicleLoads },
            'Quote converted to load successfully'
        )
    );
}

export default {
    createQuote,
    createCustomerQuoteRequest,
    getMyShipments,
    getShipmentTracking,
    withdrawCustomerQuoteRequest,
    getQuotesForLead,
    getQuotes,
    getQuoteById,
    updateQuote,
    updateQuoteStatus,
    deleteQuote,
    convertToLoad,
    setPortalShare,
};