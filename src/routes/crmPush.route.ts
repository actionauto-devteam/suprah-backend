import express from 'express';
import crmAuth from '../middleware/crmAuth.middleware';
import { registerCrmNativePush, unregisterCrmNativePush } from '../controllers/crmNativePush.controller';

const router = express.Router();

router.use(crmAuth());
router.post('/native/register', registerCrmNativePush);
router.delete('/native/register', unregisterCrmNativePush);

export default router;
