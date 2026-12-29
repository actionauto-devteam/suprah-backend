import { Router } from 'express';
import auth from '../middleware/auth.middleware';
import {
  getShoppingInventory,
  getShoppingStatus,
  getShoppingVehicleDetail,
  postMileageConfirmation,
  postShoppingInterest,
  putLoanInputs,
  putTradeVehicle,
} from '../controllers/customerShopping.controller';

const router = Router();

router.use(auth());

router.get('/status', getShoppingStatus);
router.put('/trade-vehicle', putTradeVehicle);
router.post('/mileage', postMileageConfirmation);
router.put('/loan', putLoanInputs);
router.get('/inventory', getShoppingInventory);
router.get('/inventory/:vehicleId', getShoppingVehicleDetail);
router.post('/inventory/:vehicleId/interest', postShoppingInterest);

export default router;
