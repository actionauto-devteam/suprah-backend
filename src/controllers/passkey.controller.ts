import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import passkeyService from '../services/passkey.service';
import activityService from '../services/activity.service';
import logger from '../utils/logger';
import { sendPersistentLogin } from './auth.controller';

class PasskeyController {
    registerOptions = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        if (!user) throw new ApiError(401, 'Please sign in to continue.');
        const data = await passkeyService.registrationOptions(user);
        res.json({ success: true, data });
    });

    registerVerify = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        if (!user) throw new ApiError(401, 'Please sign in to continue.');
        const data = await passkeyService.verifyRegistration(user, req.body || {});
        res.json({ success: true, data });
    });

    list = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        if (!user) throw new ApiError(401, 'Please sign in to continue.');
        const data = await passkeyService.list(user._id.toString());
        res.json({ success: true, data });
    });

    remove = asyncHandler(async (req: Request, res: Response) => {
        const user = (req as any).user;
        if (!user) throw new ApiError(401, 'Please sign in to continue.');
        await passkeyService.remove(user._id.toString(), req.params.credentialId);
        res.json({ success: true });
    });

    loginOptions = asyncHandler(async (req: Request, res: Response) => {
        const data = await passkeyService.loginOptions(req.body?.email);
        res.json({ success: true, data });
    });

    loginVerify = asyncHandler(async (req: Request, res: Response) => {
        const result = await passkeyService.verifyLogin(req.body || {});

        await activityService.logLogin(
            result.user._id.toString(),
            result.user.organizationId?.toString(),
            req.ip,
            req.get('user-agent'),
        );
        const { hookCustomerLogin } = await import('../services/lifetimeValue/hooks');
        hookCustomerLogin(result.user);
        logger.info({ userId: result.user._id, email: result.user.email }, 'User passkey login successful');

        await sendPersistentLogin(res, result, 'Login successful');
    });
}

export default new PasskeyController();
