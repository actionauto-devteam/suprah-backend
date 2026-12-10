import express from "express";
import loadController from "../controllers/load.controller";
import loadAttentionController from "../controllers/loadAttention.controller";
import loadCalendarController from "../controllers/loadCalendar.controller";
import auth from "../middleware/auth.middleware";
import { requireOrg } from "../middleware/org.middleware";
import authorize from "../middleware/role.middleware";
import { requireFinanceAccess } from "../utils/financeAccess";
import { uploadProofImage, validateUploadedImageContent } from "../middleware/upload.middleware";
import { mapPlaceLookupLimiter, uploadLimiter } from "../middleware/rate-limit.middleware";
import mapPlacesController from "../controllers/mapPlaces.controller";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { ApiError } from "../utils/ApiError";

const router = express.Router();

// Load details can be emailed to any address, so cap how many one person sends.
const loadDetailsEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === "true",
  keyGenerator: (req: any) => req.user?._id?.toString() ?? ipKeyGenerator(req.ip ?? "unknown"),
  message: { success: false, message: "You've sent a lot of load detail emails in the last hour. Please wait a while and try again." },
  handler: (req, res, next, options) => {
    next(new ApiError(429, options.message.message));
  },
  standardHeaders: true,
  legacyHeaders: false,
});

router.use(auth());
router.use(requireOrg);
router.use((req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

const staffOnly = authorize(["super_admin", "admin", "employee"]);

router.get("/vin/:vin", staffOnly, loadController.lookupVin);
router.get("/vehicles", staffOnly, loadController.getInventoryVehicles);
router.post("/calculate-rate", staffOnly, loadController.calculateLoadRate);
// Create Load's map picker: the street address at the picked spot, the search
// box and a searched place's details (Amazon Location, 2026-11-11).
router.get("/address-at", staffOnly, mapPlaceLookupLimiter, mapPlacesController.getAddressAtPosition);
router.get("/place-search", staffOnly, mapPlaceLookupLimiter, mapPlacesController.searchPlacesForLoad);
router.get("/place-details", staffOnly, mapPlaceLookupLimiter, mapPlacesController.getPlaceForLoad);

router.get("/stats", staffOnly, loadController.getLoadStats);
// Pickup windows and delivery deadlines for the Suprah Calendar. Declared before /:id.
router.get("/calendar", staffOnly, loadCalendarController.getCalendarShipments);
// Transportation's "Needs attention" list. Declared before /:id so it isn't read as a load id.
router.get("/attention", staffOnly, loadAttentionController.getLoadAttention);
// Which cars are already on a live load or a waiting quote (Inventory tags, Create Load warning).
router.get("/vehicle-shipping", staffOnly, loadController.getVehicleShipping);
// A delivered customer request's car goes to the customer's My Garage (and is marked Sold).
router.post("/:id/add-to-garage", staffOnly, loadController.addToGarage);

router
  .route("/")
  .post(staffOnly, loadController.createLoad)
  .get(staffOnly, loadController.getLoads);

router
  .route("/:id")
  .get(staffOnly, loadController.getLoadById)
  .put(staffOnly, loadController.updateLoad)
  .delete(staffOnly, loadController.deleteLoad);

// Who pays for the load's shipping (SuprahPay, 2026-11-25). It sends or
// cancels invoices, so like every invoice action it's for dealership admins
// and staff with Finance access (decision B4).
router.put("/:id/billing", staffOnly, requireFinanceAccess, loadController.updateLoadBilling);
// The car's SuprahPay invoice, sent again (a car sold to the receiver, 2026-11-26).
router.post("/:id/billing/car-invoice", staffOnly, requireFinanceAccess, loadController.sendLoadCarInvoice);
// An unpaid shipping or car invoice, emailed to the customer again with a new link to pay (2026-12-09).
router.post("/:id/billing/send-again", staffOnly, requireFinanceAccess, loadController.resendLoadInvoiceToCustomer);

router.post("/:id/notes", staffOnly, loadController.addNote);

router.post("/:id/send-email", staffOnly, loadDetailsEmailLimiter, loadController.sendDetailsEmail);

router.post("/:id/submit-proof", uploadLimiter, uploadProofImage, validateUploadedImageContent, loadController.submitProofOfDelivery);

router.post("/:id/vehicles/:index/inspection-photo", staffOnly, uploadLimiter, uploadProofImage, validateUploadedImageContent, loadController.uploadInspectionPhoto);

router.get("/:id/proof-image", staffOnly, loadController.streamProofImage);

router.post("/:id/confirm-delivery", staffOnly, loadController.confirmDelivery);

export default router;