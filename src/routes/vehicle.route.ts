import express from 'express';
import vehicleController from '../controllers/vehicle.controller';
import { getVehicleLeadSummaries, getVehicleLeads } from '../controllers/vehicleLeads.controller';
import auth from '../middleware/auth.middleware';
import { requireOrg } from '../middleware/org.middleware';
import { marketplaceLimiter } from '../middleware/rate-limit.middleware';
import authorize from '../middleware/role.middleware';

const router = express.Router();

router.get('/public/:id', vehicleController.getPublicVehicleById);

router.use(auth());

const requireOrgForMutation = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.method !== 'GET') {
        return requireOrg(req, res, next);
    }
    next();
};

router.use(requireOrgForMutation);

// Staff inventory reads must stay inside one dealership. A missing org id
// used to drop the organizationId filter and return other dealers' cars.
// Marketplace and single-car views below stay available to customers.
const requireStaffOrg = (req: express.Request, res: express.Response, next: express.NextFunction) =>
    requireOrg(req, res, next);

// Dealer inventory (cost, notes, exports and every change) is for the
// organization's staff. Customers use the marketplace, public and
// single-vehicle views below, which return the customer-safe fields only.
const staffOnly = authorize(
    ['super_admin', 'admin', 'employee'],
    "Only your organization's staff can view or change inventory details.",
);

router.get('/marketplace', marketplaceLimiter, vehicleController.getMarketplaceVehicles);
router.get('/marketplace/filters', vehicleController.getMarketplaceFilters);

router.get('/filters', staffOnly, requireStaffOrg, vehicleController.getFilters);
router.get('/stats', staffOnly, requireStaffOrg, vehicleController.getStats);
router.get('/dashboard/graphs', staffOnly, requireStaffOrg, vehicleController.getDashboardGraphs);

router.get('/dashboard', staffOnly, requireStaffOrg, vehicleController.getDashboard);
// Before /:id so it isn't read as a car's id.
router.get('/inventory-version', staffOnly, requireStaffOrg, vehicleController.getInventoryVersion);
router.get('/export', staffOnly, requireStaffOrg, vehicleController.exportVehicles);
// Before /:id so it isn't read as a car's id.
router.get('/lead-summaries', staffOnly, requireStaffOrg, getVehicleLeadSummaries);

router.get('/search/autocomplete', staffOnly, requireStaffOrg, vehicleController.autocomplete);

router
    .route('/')
    .post(staffOnly, vehicleController.createVehicle)
    .get(staffOnly, requireStaffOrg, vehicleController.getVehicles);

router.get('/:id/price-history', staffOnly, requireStaffOrg, vehicleController.getVehiclePriceHistory);
router.get('/:id/leads', staffOnly, requireStaffOrg, getVehicleLeads);

router
    .route('/:id')
    .get(vehicleController.getVehicleById)
    .put(staffOnly, vehicleController.updateVehicle)
    .delete(staffOnly, vehicleController.deleteVehicle);

router
    .route('/:id/notes')
    .post(staffOnly, vehicleController.addVehicleNote);

router.patch('/:id/status', staffOnly, vehicleController.updateVehicleStatus);

router.get('/:id/availability', staffOnly, requireStaffOrg, vehicleController.checkAvailability);
router.post('/:id/reserve', staffOnly, vehicleController.reserveVehicle);

export default router;