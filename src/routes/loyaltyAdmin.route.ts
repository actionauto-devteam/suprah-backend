import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import {
  createLoyaltyPerk,
  getLoyaltyImpact,
  getLoyaltySettings,
  listLoyaltyCostRecords,
  listLoyaltyPerks,
  listPerkHonorReports,
  recordPerkRedemption,
  updateLoyaltyPerk,
  updateLoyaltySettings,
} from '../controllers/loyaltyAdmin.controller';

const router = express.Router();

router.use(crmAuth());

router.get('/settings', getLoyaltySettings);
router.patch('/settings', updateLoyaltySettings);
router.get('/perks', listLoyaltyPerks);
router.post('/perks', createLoyaltyPerk);
router.patch('/perks/:id', updateLoyaltyPerk);
router.post('/perks/:id/redemptions', recordPerkRedemption);
router.get('/cost-records', listLoyaltyCostRecords);
router.get('/perk-reports', listPerkHonorReports);
router.get('/impact', getLoyaltyImpact);

export default router;
