import express from 'express';
import shopAssistantController from '../controllers/shopAssistant.controller';
import * as safety from '../controllers/appSafety.controller';
import { isMobileAppRequest } from '../utils/mobileClientContext';
import { shopSessionHasConsent } from '../controllers/appSafety.controller';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';

const router = express.Router();

async function requireShopMobileConsent(req: express.Request, _res: express.Response, next: express.NextFunction) {
  try {
    if (!isMobileAppRequest(req)) return next();
    const sessionId = String(req.header('x-shop-session-id') || req.body?.sessionId || req.query?.sessionId || '');
    const orgId = String((req as any).user?.organizationId || 'platform');
    if (sessionId && (await shopSessionHasConsent(sessionId, orgId))) return next();
    return next(safetyError(403, 'Allow sharing with AI providers before using this assistant on the mobile app.', APP_SAFETY_ERROR.AI_CONSENT_REQUIRED));
  } catch (error) {
    return next(error);
  }
}

router.post('/chat', requireShopMobileConsent, shopAssistantController.chat);
router.get('/session', shopAssistantController.getSession);
router.delete('/session', shopAssistantController.resetSession);
router.get('/ai-consent', safety.getShopAiConsent);
router.post('/ai-consent', safety.grantShopAiConsent);
router.delete('/ai-consent', safety.revokeShopAiConsent);

export default router;