    import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import authService from '../services/auth.service';
import {
    registerSchema,
    loginSchema,
    registerDealershipSchema,
    verifyEmailSchema,
    forgotPasswordSchema,
    resetPasswordSchema,
    completeOnboardingSchema
} from '../validations/auth.validation';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import activityService from '../services/activity.service';
import { userAuthCache } from '../utils/cache.util';
import CrmUser from '../models/CrmUser.model';
import { issueCrmSessionToken, revokeCrmSession, authTokenHash } from '../middleware/crmAuth.middleware';
import Session from '../models/Session.model';
import { revokeRecordingMediaForLogin } from '../services/recordingMediaAuth.service';
import {
    crmCookieSetOptions,
    refreshCookieOptions,
    refreshCookieSetOptions,
} from '../utils/authCookies';
import { CRM_SESSION_TTL } from '../utils/sessionTtl';
import { CRM_TOKEN_COOKIE } from '../middleware/crmAuth.middleware';
import {
    authLogContextFromRequest,
    logAuthSession,
    runWithAuthLogContext,
    userIdFromRefreshToken,
} from '../utils/authSessionLog';

async function resolveParentLoginSession(req: Request, userId: unknown) {
    const now = new Date();
    if (req.cookies?.refreshToken) {
        const byCookie = await Session.findOne({
            refreshTokenHash: authTokenHash(req.cookies.refreshToken),
            userId,
            expiresAt: { $gt: now },
            revokedAt: { $exists: false },
        });
        if (byCookie) return byCookie;
    }

    // Access-token SSO must still work when the refresh cookie is missing
    // (cross-subdomain, Capacitor, or a cookie that has not been rewritten yet).
    return Session.findOne({
        userId,
        authKind: { $ne: 'crm' },
        expiresAt: { $gt: now },
        rotatedAt: { $exists: false },
        revokedAt: { $exists: false },
    }).sort({ createdAt: -1 });
}

async function attachLinkedCrmSession(
    res: Response,
    user: { email?: string; organizationId?: { toString(): string } | string | null },
    familyId?: unknown,
) {
    if (!user?.email || !user.organizationId) return {};
    try {
        const crmUser = await CrmUser.findOne({
            email: user.email,
            organizationId: user.organizationId,
            isActive: true,
        }).select('_id email fullName role username avatar').lean();
        if (!crmUser) return {};
        const token = await issueCrmSessionToken(
            crmUser._id.toString(),
            CRM_SESSION_TTL,
            familyId as any,
        );
        res.cookie(CRM_TOKEN_COOKIE, token, crmCookieSetOptions());
        return {
            crmToken: token,
            crmUser: {
                _id: crmUser._id,
                email: crmUser.email,
                fullName: crmUser.fullName,
                role: crmUser.role,
                username: crmUser.username,
                avatar: crmUser.avatar,
            },
            crmUserId: crmUser._id.toString(),
        };
    } catch (error) {
        logger.warn({ err: error }, 'Linked CRM session could not be issued during login');
        return {};
    }
}

export async function sendPersistentLogin(
    res: Response,
    result: { user: any; accessToken: string; refreshToken: string; familyId?: unknown },
    message: string,
    status = 200,
) {
    res.cookie('refreshToken', result.refreshToken, refreshCookieSetOptions());
    const crm = await attachLinkedCrmSession(res, result.user, result.familyId);
    res.status(status).json(
        new ApiResponse(status, {
            user: result.user,
            accessToken: result.accessToken,
            ...crm,
        }, message),
    );
}

class AuthController {
    register = asyncHandler(async (req: Request, res: Response) => {
        const validatedData = registerSchema.parse(req.body);
        const result = await authService.register(validatedData);

        logger.info({ email: validatedData.email, emailSent: result.emailSent }, 'User registered');

        const message = result.emailSent
            ? 'Registration successful. Please verify your email.'
            : 'Registration successful. We could not send the verification email — please use Resend Code on the verification page.';

        res.status(201).json(
            new ApiResponse(201, { user: result.user, emailSent: result.emailSent }, message)
        );
    });

    verifyEmail = asyncHandler(async (req: Request, res: Response) => {
        const { email, otp } = verifyEmailSchema.parse(req.body);
        const result = await authService.verifyEmail(email, otp);

        await activityService.logLogin(
            result.user._id.toString(),
            result.user.organizationId?.toString(),
            req.ip,
            req.get('user-agent')
        );

        await sendPersistentLogin(res, result, 'Email verified successfully');
    });

    login = asyncHandler(async (req: Request, res: Response) => {
        const { email, password } = loginSchema.parse(req.body);
        const result = await authService.login(email, password);

        await activityService.logLogin(
            result.user._id.toString(),
            result.user.organizationId?.toString(),
            req.ip,
            req.get('user-agent')
        );

        logger.info({ userId: result.user._id, email }, 'User login successful');

        await sendPersistentLogin(res, result, 'Login successful');
    });

    registerDealership = asyncHandler(async (req: Request, res: Response) => {
        const validatedData = registerDealershipSchema.parse(req.body);
        const result = await authService.registerDealership(validatedData);

        res.status(201).json(
            new ApiResponse(201, result, 'Dealership registered. Please verify your email.')
        );
    });

    sendUpgradeOTP = asyncHandler(async (req: Request, res: Response) => {
        const { email } = req.body;
        const result = await authService.sendUpgradeOTP(email);
        res.json(new ApiResponse(200, result, 'Verification code sent'));
    });

    upgradeLegacyUser = asyncHandler(async (req: Request, res: Response) => {
        const { email, otp, newPassword } = req.body;
        const result = await authService.upgradeLegacyUser(email, otp, newPassword);

        await activityService.createActivity({
            userId: result.user._id.toString(),
            organizationId: result.user.organizationId?.toString(),
            type: 'password_change',
            title: 'Account Upgraded',
            description: 'Legacy account upgraded with new password',
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
        });

        await sendPersistentLogin(res, result, 'Account upgraded successfully');
    });

    refreshTokens = asyncHandler(async (req: Request, res: Response) => {
        const context = authLogContextFromRequest(req);
        return runWithAuthLogContext(context, async () => {
            const cookieToken = typeof req.cookies?.refreshToken === 'string' ? req.cookies.refreshToken : '';
            const bodyToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';
            const refreshToken = cookieToken || bodyToken;
            const source = cookieToken ? 'cookie' : (bodyToken ? 'body' : 'none');

            if (!refreshToken) {
                // FIXED: previously sent HTTP 401 with a body code of 419,
                // which made the frontend's status-based branching ambiguous.
                // HTTP status and body code now agree: 401.
                logAuthSession('warn', 'Refresh token rejected', {
                    reason: 'refresh_token_missing',
                    source,
                    fellBack: false,
                }, context);
                return res.status(401).json(new ApiResponse(401, null, 'Refresh token missing'));
            }

            logAuthSession('info', 'Refresh token source', {
                userId: userIdFromRefreshToken(refreshToken),
                reason: 'refresh_attempt',
                source,
                fellBack: false,
            }, context);

            let tokens;
            let fellBack = false;
            try {
                tokens = await authService.refreshTokens(refreshToken, context);
            } catch (error) {
                // Cookie and body can diverge when one tab still holds the
                // previous refresh token. Prefer the cookie, then fall back
                // to a different body token before rejecting the session.
                const canFallback = Boolean(
                    cookieToken
                    && bodyToken
                    && cookieToken !== bodyToken
                    && error instanceof ApiError
                    && error.statusCode === 401,
                );
                if (!canFallback) throw error;
                fellBack = true;
                logAuthSession('info', 'Refresh token fell back from cookie to body', {
                    userId: userIdFromRefreshToken(bodyToken),
                    reason: 'cookie_rejected_fallback_body',
                    source: 'body',
                    fellBack: true,
                }, context);
                tokens = await authService.refreshTokens(bodyToken, context);
            }

            logAuthSession('info', 'Refresh token accepted', {
                userId: userIdFromRefreshToken(tokens.refreshToken),
                familyId: tokens.familyId,
                reason: fellBack ? 'cookie_rejected_fallback_body' : 'refresh_ok',
                source: fellBack ? 'body' : source,
                fellBack,
            }, context);

            res.cookie('refreshToken', tokens.refreshToken, refreshCookieSetOptions());

            res.json(new ApiResponse(200, {
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
            }, 'Tokens refreshed successfully'));
        });
    });

    logout = asyncHandler(async (req: Request, res: Response) => {
        const context = authLogContextFromRequest(req);
        return runWithAuthLogContext(context, async () => {
            await revokeRecordingMediaForLogin(req);
            await revokeCrmSession(req, res);
            const refreshToken = req.cookies.refreshToken || req.body.refreshToken;
            const user = req.user as any;

            if (refreshToken) {
                await authService.logout(refreshToken, context);
            }

            if (user) {
                await activityService.createActivity({
                    userId: user._id.toString(),
                    organizationId: user.organizationId?.toString(),
                    type: 'logout',
                    title: 'Signed Out',
                    description: 'User successfully signed out',
                    ipAddress: req.ip,
                });
                logger.info({ userId: user._id }, 'User logout');
            }

            // FIXED: clearCookie must carry the same secure/sameSite attributes
            // the cookie was set with, or some browsers silently keep it.
            res.clearCookie('refreshToken', refreshCookieOptions());
            res.json(new ApiResponse(200, null, 'Logged out successfully'));
        });
    });

    forgotPassword = asyncHandler(async (req: Request, res: Response) => {
        const { email } = forgotPasswordSchema.parse(req.body);
        const result = await authService.sendForgotPasswordOTP(email);
        res.status(200).json(new ApiResponse(200, result, 'Reset code sent if account exists'));
    });

    resetPassword = asyncHandler(async (req: Request, res: Response) => {
        const { email, otp, newPassword } = resetPasswordSchema.parse(req.body);
        const result = await authService.resetPassword(email, otp, newPassword) as any;

        await activityService.createActivity({
            userId: result.user._id.toString(),
            organizationId: result.user.organizationId?.toString(),
            type: 'password_change',
            title: 'Password Reset',
            description: 'Password was successfully reset via OTP',
            ipAddress: req.ip,
        });

        logger.info({ email }, 'Password reset successful');

        res.status(200).json(new ApiResponse(200, result, 'Password reset successfully'));
    });

    resendOTP = asyncHandler(async (req: Request, res: Response) => {
        const { email } = req.body;
        if (!email) throw new ApiError(400, 'Enter your email address.');

        await authService.resendOTP(email);
        res.json(new ApiResponse(200, null, 'Verification code resent successfully'));
    });

    completeOnboarding = asyncHandler(async (req: any, res: Response) => {
        const { role } = completeOnboardingSchema.parse(req.body);
        const result = await authService.completeOnboarding(req.user._id, role);

        userAuthCache.delete(req.user._id.toString());

        res.status(200).json(
            new ApiResponse(200, result, 'Onboarding completed successfully')
        );
    });


    handleOAuthCallback = async (user: any) => {
        return await authService.handleOAuthCallback(user);
    };

    getCrmSsoToken = asyncHandler(async (req: Request, res: Response) => {
        const mainUser = (req as any).user;
        if (!mainUser?.email) throw new ApiError(401, 'Unauthorized');

        const crmUser = await CrmUser.findOne({ email: mainUser.email, organizationId: mainUser.organizationId, isActive: true })
            .select('_id email fullName role')
            .lean();

        if (!crmUser) throw new ApiError(404, 'No CRM account found for this user. Contact your admin.');

        const parent = await resolveParentLoginSession(req, mainUser._id);
        const token = await issueCrmSessionToken(
            crmUser._id.toString(),
            CRM_SESSION_TTL,
            parent ? ((parent.familyId || parent._id) as any) : undefined,
        );
        res.cookie(CRM_TOKEN_COOKIE, token, crmCookieSetOptions());

        res.json(new ApiResponse(200, { token, crmUserId: crmUser._id.toString() }, 'CRM token issued'));
    });
}

export default new AuthController();
