import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import User, { IUser } from '../models/User.model';
import Session from '../models/Session.model';
import tokenService from './token.service';
import emailService from './email.service';
import membershipService from './membership.service';
import { ApiError } from '../utils/ApiError';
import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import { findOrCreatePendingDriverRequest } from './driverApplication.service';
import DriverProfile from '../models/DriverProfile.model';
import notificationService from './notification.service';
import { codeEmail } from '../utils/codeEmail';
import { INVITATION_MESSAGES } from '../utils/invitationAcceptance';
import { refreshGraceMs } from '../utils/refreshGrace';
import {
    MAX_SESSIONS_PER_USER,
    refreshSessionExpiry,
} from '../utils/sessionTtl';
import {
    AuthLogContext,
    logAuthSession,
    sessionLogIds,
    userIdFromRefreshToken,
} from '../utils/authSessionLog';

const OTP_LIFETIME_MS = 15 * 60 * 1000;
// A code with at least this long left is emailed again instead of replaced.
const OTP_REUSE_MIN_LEFT_MS = 5 * 60 * 1000;

/**
 * The code to email: the account's current code while it still has a while to
 * run, otherwise a new 15-minute one. Sending the same code again means a
 * second request (Resend, a repeated password reset, a slow email) never makes
 * the code in an earlier email stop working. The expiry is never extended.
 */
function currentOrNewOtp(user: IUser, now = Date.now()) {
    const expiresAt = user.otpExpiresAt ? new Date(user.otpExpiresAt).getTime() : 0;
    if (user.otpCode && expiresAt - now >= OTP_REUSE_MIN_LEFT_MS) {
        return { otp: user.otpCode, minutesLeft: Math.floor((expiresAt - now) / 60_000) };
    }
    const otp = crypto.randomInt(100000, 1000000).toString();
    user.otpCode = otp;
    user.otpExpiresAt = new Date(now + OTP_LIFETIME_MS);
    return { otp, minutesLeft: OTP_LIFETIME_MS / 60_000 };
}

class AuthService {
    /**
     * Resolve a tenant's display name for account-related email copy.
     * Falls back to the platform brand when there's no org context yet
     * (e.g. a customer verifying their account before being linked to a
     * dealership) — never to a specific dealership name.
     */
    private async resolveDealerName(organizationId?: mongoose.Types.ObjectId | string | null): Promise<string> {
        if (!organizationId) return 'Suprah.AI';
        try {
            const org = await Organization.findById(organizationId).select('name').lean();
            return org?.name || 'Suprah.AI';
        } catch {
            return 'Suprah.AI';
        }
    }

    async register(userData: {
        name: string;
        email: string;
        password: string;
        role?: string;
        inviteToken?: string;
        organizationId?: string;
        dealershipSlug?: string;
    }) {
        const { email, password, name, role, inviteToken, organizationId, dealershipSlug } = userData;

        const existingUser = await User.findOne({ email: email?.toLowerCase() });
        if (existingUser) {
            throw new ApiError(400, "An account with this email already exists. Sign in instead, or use Forgot password if you don't remember it.");
        }

        let roleToAssign = role === 'dealership' ? 'admin' : (role || 'customer');
        let orgId: mongoose.Types.ObjectId | undefined = undefined;
        let orgRole = undefined;
        let onboardingCompleted = false;
        let isApproved = true;

        try {
            if (inviteToken) {
                const InvitationModel = mongoose.model('Invitation');
                const invite: any = await InvitationModel.findOne({ token: inviteToken, status: 'pending' });

                if (!invite) {
                    throw new ApiError(410, 'This invitation link is no longer valid. Please ask for a new invite.');
                }

                // An expired invitation can't create an account either; the
                // invitation page already says it has expired (2026-11-11).
                if (invite.expiresAt && new Date(invite.expiresAt).getTime() < Date.now()) {
                    throw new ApiError(410, INVITATION_MESSAGES.expired);
                }

                if (invite.email.toLowerCase().trim() !== email.toLowerCase().trim()) {
                    throw new ApiError(403, 'This invitation was sent to a different email address.');
                }

                // A leftover driver invitation would make an approved driver
                // that skips the Suprah AI team's review; accepting one is
                // already refused, so signing up with one is too (2026-11-11).
                if (invite.role === 'driver') {
                    throw new ApiError(410, 'Driver invitations are no longer supported. Please use the driver application form instead.');
                }

                roleToAssign = invite.role;
                orgId = invite.organizationId;
                orgRole = invite.role;
                onboardingCompleted = true;
                isApproved = true;

                invite.status = 'accepted';
                await invite.save();
            }

            if (roleToAssign === 'driver' && !inviteToken) {
                isApproved = false;
                // The dedicated /sign-up/driver form already collects everything
                // needed, so there's no separate role-selection step needed —
                // treat registration itself as onboarding-complete (approval is
                // a distinct, separate gate handled by isApproved).
                onboardingCompleted = true;
            }

            // Driver is the only role that may self-register without an
            // invite (they're a shared pool, gated by superadmin approval
            // instead — see isApproved above). Every other role — customer,
            // dealership/admin, employee, member — must come from a valid
            // inviteToken (Invitation-based, handled above) or, for
            // dealerships, the superadmin-issued setup link (a completely
            // separate path — see registerViaInvite's 'dealership' branch,
            // which never calls this method). A general check here — rather
            // than special-casing individual role strings — also closes off
            // posting an arbitrary role value (e.g. 'admin' directly instead
            // of 'dealership') to route around the intent of this gate.
            if (!inviteToken && roleToAssign !== 'driver') {
                throw new ApiError(403, 'This account type requires an invite to sign up.');
            }

            let finalGlobalRole = roleToAssign;
            if (roleToAssign === 'member') {
                finalGlobalRole = 'employee';
            }

            // Drivers are a shared pool across every organization, not owned by
            // one dealership — never resolve/assign an org for them, even via
            // the single-org fallback in resolveCustomerOrgId.
            if (!orgId && finalGlobalRole !== 'customer' && finalGlobalRole !== 'driver') {
                orgId = await this.resolveCustomerOrgId({ organizationId, dealershipSlug });
            }

            const user = await User.create({
                email: email?.toLowerCase(),
                password,
                name,
                role: finalGlobalRole,
                organizationId: orgId,
                organizationRole: orgRole,
                emailVerified: false,
                isApproved,
                onboardingCompleted,
            });

            if (finalGlobalRole === 'driver' && !inviteToken) {
                await this.ensureDriverRequest(user as any);
            }

            const otp = crypto.randomInt(100000, 1000000).toString();
            user.otpCode = otp;
            user.otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
            await user.save();

            let emailSent = true;
            try {
                const dealerName = await this.resolveDealerName(orgId);
                await emailService.sendEmail({
                    to: user.email,
                    subject: `Verify Your ${dealerName} Account`,
                    ...codeEmail({
                        brandName: dealerName,
                        heading: 'Verify your email',
                        intro: `Welcome to ${dealerName}! Enter this code to verify your email and finish creating your account.`,
                        code: otp,
                        minutesLeft: OTP_LIFETIME_MS / 60_000,
                    }),
                });
            } catch (emailErr) {
                console.error('[AuthService] Failed to send verification email:', emailErr);
                emailSent = false;
            }

            return { user: this.sanitizeUser(user), emailSent };
        } catch (error) {
            console.error('[AuthService] Register Error:', error);
            throw error;
        }
    }

    /**
     * Verify email with OTP
     */
    async verifyEmail(email: string, otp: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+otpCode +otpExpiresAt');
        if (!user || user.otpCode !== otp || !user.otpExpiresAt || user.otpExpiresAt < new Date()) {
            throw new ApiError(400, "That verification code is wrong or has expired. Check the latest email from Suprah, or send a new code.");
        }

        user.emailVerified = true;
        user.otpCode = undefined;
        user.otpExpiresAt = undefined;
        await user.save();

        const tokens = await this.generateAuthTokens(user);
        return { user: this.sanitizeUser(user), ...tokens };
    }

    /**
     * Resend verification OTP
     */
    async resendOTP(email: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+otpCode +otpExpiresAt');
        if (!user) {
            throw new ApiError(404, "We couldn't find an account with that email. Check the email address, or sign up first.");
        }

        if (user.emailVerified) {
            throw new ApiError(400, 'This email is already verified. You can sign in now.');
        }

        const { otp, minutesLeft } = currentOrNewOtp(user);
        await user.save();

        try {
            const dealerName = await this.resolveDealerName(user.organizationId);
            await emailService.sendEmail({
                to: user.email,
                subject: `Your ${dealerName} Verification Code`,
                ...codeEmail({
                    brandName: dealerName,
                    heading: 'Your verification code',
                    intro: 'Here is your code again. Enter it to verify your email and finish creating your account. A code from an earlier email still works until it expires.',
                    code: otp,
                    minutesLeft,
                }),
            });
        } catch (emailErr) {
            console.error('[AuthService] Failed to resend OTP email:', emailErr);
            throw new ApiError(500, "We couldn't send the email right now. Wait a minute, then tap Resend Code again.");
        }

        return { message: 'New verification code sent' };
    }

    /**
     * Emails a new account its first 6-digit code (2026-11-11): invite-link
     * sign-ups confirm their email the same way as every other sign-up.
     * Returns false when the email couldn't be sent; Resend Code on the code
     * page sends it again.
     */
    async sendSignupCode(user: IUser, intro: string): Promise<boolean> {
        const { otp, minutesLeft } = currentOrNewOtp(user);
        await user.save();
        try {
            const dealerName = await this.resolveDealerName(user.organizationId);
            await emailService.sendEmail({
                to: user.email,
                subject: `Verify Your ${dealerName} Account`,
                ...codeEmail({
                    brandName: dealerName,
                    heading: 'Verify your email',
                    intro,
                    code: otp,
                    minutesLeft,
                }),
            });
            return true;
        } catch (emailErr) {
            console.error('[AuthService] Failed to send a sign-up code email:', emailErr);
            return false;
        }
    }

    /**
     * Register a new dealership (User + Organization). No longer reachable
     * publicly — self-serve dealership signup is closed. This method now
     * exists only as the shared implementation behind the superadmin-issued
     * setup-link flow (customerInvite.controller's 'dealership' branch calls
     * createDealershipOrgAndAdmin directly). The route that used to call this
     * unconditionally now always hits the guard below.
     */
    async registerDealership(_data: any): Promise<never> {
        throw new ApiError(403, 'Dealership self-registration is no longer available. Request an invite from the dealership sign-up page.');
    }

    /**
     * Shared org+admin creation transaction, used by both the (now-guarded)
     * direct registerDealership path and the invite-gated setup-link flow in
     * customerInvite.controller.ts. Keeping this in one place means a future
     * fix to org-creation logic can't drift between two copies.
     */
    async createDealershipOrgAndAdmin(data: {
        name: string;
        email: string;
        password: string;
        dealershipName: string;
        dealershipSlug: string;
    }) {
        const { name, email, password, dealershipName, dealershipSlug } = data;

        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const existingUser = await User.findOne({ email: email.toLowerCase() }).session(session);
            if (existingUser) {
                throw new ApiError(400, "An account with this email already exists. Sign in instead, or use Forgot password if you don't remember it.");
            }

            const existingOrg = await Organization.findOne({ slug: dealershipSlug }).session(session);
            if (existingOrg) {
                throw new ApiError(400, 'That dealership web address is already taken. Choose a different one.');
            }

            const user = new User({
                email: email.toLowerCase(),
                password,
                name,
                role: 'admin',
                emailVerified: false,
                onboardingCompleted: true, // Dealership registration is a single complete flow
            });
            await user.save({ session });

            const organization = new Organization({
                name: dealershipName,
                slug: dealershipSlug,
                ownerId: user._id,
                members: [user._id],
            });
            await organization.save({ session });

            user.organizationId = organization._id as any;
            user.organizationRole = 'owner';

            const otp = crypto.randomInt(100000, 1000000).toString();
            user.otpCode = otp;
            user.otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
            await user.save({ session });

            await session.commitTransaction();

            await emailService.sendEmail({
                to: user.email,
                subject: 'Verify Your Dealership Account',
                text: `Your verification code is: ${otp}`,
                html: `<h1>Dealership Verification</h1><p>Your verification code is: <strong>${otp}</strong></p>`
            });

            return {
                user: this.sanitizeUser(user),
                organization,
                status: 'pending_verification'
            };
        } catch (error) {
            await session.abortTransaction();
            throw error;
        } finally {
            session.endSession();
        }
    }

    /**
     * Login with local credentials
     */
    async login(email: string, password?: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+password');

        if (!user) {
            throw new ApiError(401, 'The email or password is incorrect. Check them and try again, or use Forgot password.');
        }

        if (!user.password && !user.googleId) {
            throw new ApiError(401, 'LEGACY_USER_UPGRADE_REQUIRED');
        }

        if (!password) {
            throw new ApiError(401, 'Enter your password to sign in.');
        }

        if (!user.password && user.googleId) {
            throw new ApiError(401, 'This account signs in with Google. Use the "Sign in with Google" button instead.');
        }

        if (!user.password) {
            throw new ApiError(401, 'The email or password is incorrect. Check them and try again, or use Forgot password.');
        }

        const isMatch = await user.isPasswordMatch(password);
        if (!isMatch) {
            throw new ApiError(401, 'The email or password is incorrect. Check them and try again, or use Forgot password.');
        }

        // An unapproved driver may still log in WHILE their application is
        // incomplete (they need to be able to resume the documents/compliance/
        // agreement wizard). Once they've actually submitted it — the
        // DriverProfile has reached "under_review" — there's nothing left for
        // them to do, so login is blocked until an admin approves the account.
        await this.assertDriverMayLogin(user);

        const tokens = await this.generateAuthTokens(user);
        return { user: this.sanitizeUser(user), ...tokens };
    }

    /**
     * Issue the same persistent session payload as password login.
     * Used by passkey login after the authenticator assertion is verified.
     */
    async issueLoginSession(user: IUser) {
        await this.assertDriverMayLogin(user);
        const tokens = await this.generateAuthTokens(user);
        return { user: this.sanitizeUser(user), ...tokens };
    }

    private async assertDriverMayLogin(user: IUser) {
        // An unapproved driver may still log in WHILE their application is
        // incomplete (they need to be able to resume the documents/compliance/
        // agreement wizard). Once they've actually submitted it — the
        // DriverProfile has reached "under_review" — there's nothing left for
        // them to do, so login is blocked until an admin approves the account.
        if (user.role === 'driver' && !user.isApproved) {
            const profile = await DriverProfile.findOne({ userId: user._id })
                .select('verificationStatus')
                .lean();
            const verificationStatus = (profile as any)?.verificationStatus;
            if (verificationStatus === 'under_review' || verificationStatus === 'verified') {
                throw new ApiError(403, 'Your driver application has been submitted and is awaiting admin approval. You will be able to log in once it is approved.');
            }
        }
    }

    /**
     * Send OTP to legacy user
     */
    async sendUpgradeOTP(email: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+password');
        if (!user || user.password || user.googleId) {
            throw new ApiError(404, 'User not found or not a legacy user');
        }

        const otp = crypto.randomInt(100000, 1000000).toString();
        user.otpCode = otp;
        user.otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
        await user.save();

        const upgradeDealerName = await this.resolveDealerName(user.organizationId);
        await emailService.sendEmail({
            to: user.email,
            subject: `Your ${upgradeDealerName} Security Code`,
            text: `Your upgrade code is: ${otp}. This code expires in 15 minutes.`,
            html: `<h1>Security Upgrade</h1><p>Your security code is: <strong>${otp}</strong></p><p>Use this to set your new account password.</p>`
        });

        return { message: 'OTP sent to email' };
    }

    /**
     * Upgrade legacy user with OTP and new password
     */
    async upgradeLegacyUser(email: string, otp: string, newPassword: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+password +otpCode +otpExpiresAt');
        if (!user || user.otpCode !== otp || !user.otpExpiresAt || user.otpExpiresAt < new Date()) {
            throw new ApiError(400, "That code is wrong or has expired. Send a new code and try again.");
        }

        user.password = newPassword;
        user.otpCode = undefined;
        user.otpExpiresAt = undefined;
        await user.save();

        const tokens = await this.generateAuthTokens(user);
        return { user: this.sanitizeUser(user), ...tokens };
    }

    /**
     * Refresh tokens — rotation with a short reuse grace window.
     *
     * WHY THIS EXISTS:
     * Multiple tabs (or a page reload racing the 15-minute access-token
     * expiry) can fire concurrent refresh calls carrying the SAME refresh
     * cookie. Hard-deleting the session on first use made the losing tab's
     * refresh return 401, which the frontend treated as a revoked session.
     *
     * AUTH_REFRESH_GRACE_SECONDS is ON unless set to 0/false:
     * - First use: atomically mark rotated, shorten TTL, issue a new pair.
     * - Reuse WITHIN the window: benign multi-tab/script race → issue fresh
     *   tokens without rotating again.
     * - Reuse AFTER the window: reject the stale token, but leave the
     *   successor session alive so another tab that already rotated is
     *   not signed out. Logout still revokes the family.
     * - Grace 0: restore the old rotate-once behaviour (reuse is rejected).
     */
    async refreshTokens(refreshToken: string, context?: AuthLogContext) {
        const graceMs = refreshGraceMs();

        let payload: any;
        try {
            payload = tokenService.verifyRefreshToken(refreshToken);
        } catch (error) {
            logAuthSession('warn', 'Refresh token rejected', {
                userId: userIdFromRefreshToken(refreshToken),
                reason: 'jwt_invalid',
            }, context);
            throw error;
        }
        const refreshTokenHash = this.hashToken(refreshToken);

        if (graceMs <= 0) {
            const session = await Session.findOne({ refreshTokenHash, userId: payload.sub, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } });
            if (!session) {
                await this.logRefreshSessionMiss(refreshTokenHash, payload.sub, context);
                throw new ApiError(401, 'Invalid refresh token');
            }
            const user = await User.findById(payload.sub);
            if (!user) {
                logAuthSession('warn', 'Refresh token rejected', {
                    ...sessionLogIds(session),
                    userId: payload.sub,
                    reason: 'user_not_found',
                }, context);
                throw new ApiError(401, 'User not found');
            }
            const deleted = await Session.deleteOne({ _id: session._id, refreshTokenHash, rotatedAt: { $exists: false } });
            if (!deleted.deletedCount) {
                logAuthSession('warn', 'Refresh token rejected', {
                    ...sessionLogIds(session),
                    reason: 'already_rotated',
                }, context);
                throw new ApiError(401, 'Invalid refresh token');
            }
            logAuthSession('info', 'Session removed', {
                ...sessionLogIds(session),
                reason: 'rotated',
            }, context);
            return await this.generateAuthTokens(user, session.familyId || session._id as mongoose.Types.ObjectId, context);
        }

        const now = new Date();
        const claimed = await Session.findOneAndUpdate(
            {
                refreshTokenHash,
                userId: payload.sub,
                revokedAt: { $exists: false },
                expiresAt: { $gt: now },
                rotatedAt: { $exists: false },
            },
            {
                $set: {
                    rotatedAt: now,
                    expiresAt: new Date(now.getTime() + graceMs + 10 * 1000),
                },
            },
            { new: false }
        );

        if (claimed) {
            const user = await User.findById(payload.sub);
            if (!user) {
                logAuthSession('warn', 'Refresh token rejected', {
                    ...sessionLogIds(claimed),
                    userId: payload.sub,
                    reason: 'user_not_found',
                }, context);
                throw new ApiError(401, 'User not found');
            }
            return await this.generateAuthTokens(user, claimed.familyId || claimed._id as mongoose.Types.ObjectId, context);
        }

        const session = await Session.findOne({ refreshTokenHash, userId: payload.sub, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } });
        if (!session) {
            await this.logRefreshSessionMiss(refreshTokenHash, payload.sub, context);
            throw new ApiError(401, 'Invalid refresh token');
        }

        const user = await User.findById(payload.sub);
        if (!user) {
            logAuthSession('warn', 'Refresh token rejected', {
                ...sessionLogIds(session),
                userId: payload.sub,
                reason: 'user_not_found',
            }, context);
            throw new ApiError(401, 'User not found');
        }

        if (session.rotatedAt) {
            const sinceRotation = Date.now() - session.rotatedAt.getTime();

            if (sinceRotation > graceMs) {
                // A stale tab can replay the previous cookie after the grace
                // window, especially on the second 15-minute access-token
                // cycle. Reject that replay, but keep the successor session
                // so the tab that already rotated stays signed in.
                logAuthSession('warn', 'Refresh token rejected', {
                    ...sessionLogIds(session),
                    reason: 'rotated_outside_grace',
                }, context);
                throw new ApiError(401, 'Invalid refresh token');
            }

            // Benign concurrent reuse (another tab just rotated this token).
            // Issue fresh tokens; do NOT touch rotatedAt again.
            logAuthSession('info', 'Refresh token reused within grace window', {
                ...sessionLogIds(session),
                reason: 'grace_window_reuse',
            }, context);
            return await this.generateAuthTokens(user, session.familyId || session._id as mongoose.Types.ObjectId, context);
        }

        logAuthSession('warn', 'Refresh token rejected', {
            ...sessionLogIds(session),
            reason: 'unrotated_session_unclaimable',
        }, context);
        throw new ApiError(401, 'Invalid refresh token');
    }

    /**
     * Logout
     */
    async logout(refreshToken: string, context?: AuthLogContext) {
        const refreshTokenHash = this.hashToken(refreshToken);
        const session = await Session.findOne({ refreshTokenHash });
        if (session) {
            await Session.updateMany({ $or: [{ _id: session._id }, { familyId: session.familyId || session._id }] }, { $set: { revokedAt: new Date(), expiresAt: new Date(Date.now() + 7 * 86400000) } });
            logAuthSession('info', 'Session family revoked', {
                ...sessionLogIds(session),
                reason: 'logout',
            }, context);
        } else {
            logAuthSession('info', 'Logout found no matching session', {
                userId: userIdFromRefreshToken(refreshToken),
                reason: 'session_missing_or_evicted',
            }, context);
        }
    }

    /**
     * Send OTP for forgot password
     */
    async sendForgotPasswordOTP(email: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+password +otpCode +otpExpiresAt');
        if (!user) {
            return { message: 'If an account exists, a reset code has been sent' };
        }

        const { otp, minutesLeft } = currentOrNewOtp(user);
        await user.save();

        const resetDealerName = await this.resolveDealerName(user.organizationId);
        const { DEMO_REVIEWER_STAFF_EMAIL } = await import('./demoWorkspace.service');
        const demoReset = String(user.email).toLowerCase() === DEMO_REVIEWER_STAFF_EMAIL;
        await emailService.sendEmail({
            to: user.email,
            ...(demoReset ? {
                organizationId: user.organizationId ? String(user.organizationId) : undefined,
                purpose: 'demo_password_reset',
            } : {}),
            subject: `Reset Your ${resetDealerName} Password`,
            ...codeEmail({
                brandName: resetDealerName,
                heading: 'Reset your password',
                intro: 'Enter this code on the password reset page, then choose a new password with at least 8 characters, an uppercase letter, a number and a symbol.',
                code: otp,
                minutesLeft,
            }),
        });

        return { message: 'If an account exists, a reset code has been sent' };
    }

    /**
     * Reset password with OTP
     */
    async resetPassword(email: string, otp: string, newPassword: string) {
        const user = await User.findOne({ email: email.toLowerCase() }).select('+password +otpCode +otpExpiresAt');

        if (!user || user.otpCode !== otp || !user.otpExpiresAt || user.otpExpiresAt < new Date()) {
            throw new ApiError(400, "That reset code is wrong or has expired. Check the latest email from Suprah, or request a new code.");
        }

        user.password = newPassword;
        user.otpCode = undefined;
        user.otpExpiresAt = undefined;
        await user.save();

        try {
            const { syncDemoReviewerPassword } = await import('./demoReviewerProvision.service');
            await syncDemoReviewerPassword(user.email, newPassword);
        } catch (err) {
            const { default: logger } = await import('../utils/logger');
            logger.error({ reason: err instanceof Error ? err.message : 'error' }, 'Demo reviewer password sync failed');
        }

        return { user: this.sanitizeUser(user), message: 'Password reset successfully' };
    }

    /**
     * Handle OAuth (Google) Callback Logic
     */
    async handleOAuthCallback(user: IUser) {
        return await this.generateAuthTokens(user);
    }

    /**
     * Step 1 of onboarding — set role.
     *
     * For dealers this also flips onboardingCompleted immediately since
     * they create their own org and don't need the org-select step.
     *
     * For customers, pass { skipComplete: true } from the controller so
     * onboardingCompleted stays false until selectOnboardingOrg is called.
     */
    async completeOnboarding(userId: string, role: string, options?: { skipComplete?: boolean }) {
        const user = await User.findById(userId);
        if (!user) {
            throw new ApiError(404, 'User not found');
        }

        // Allow re-entry if only the role was set but onboarding isn't done yet
        // (i.e. customer who set role but hasn't picked an org).
        // Block true re-entry where onboarding is already fully complete.
        if (user.onboardingCompleted) {
            throw new ApiError(400, 'Your account setup is already complete. Refresh the page to continue.');
        }

        // Dealership accounts are invite-only now (see registerViaInvite's
        // 'dealership' branch) — this onboarding step must not be a second,
        // ungated way to become an org-less admin who then self-creates an
        // Organization from /org-selection.
        if (role === 'dealership') {
            throw new ApiError(403, 'Dealership signup now requires an invite. Request one at the dealership sign-up page.');
        }

        const roleToAssign = role === 'dealership' ? 'admin' : (role || 'customer');
        user.role = roleToAssign as any;

        if (roleToAssign === 'driver') {
            user.isApproved = false;
            await this.ensureDriverRequest(user);
        }

        // Only flip the flag when we're not deferring to the org-select step.
        // Dealers finish here; customers finish in selectOnboardingOrg.
        if (!options?.skipComplete) {
            user.onboardingCompleted = true;
        }

        await user.save();

        if (roleToAssign === 'customer') {
            membershipService.rewardProfileCompletion(
                user._id.toString(),
                user.organizationId?.toString() || 'global',
            ).catch(() => null);
        }

        return this.sanitizeUser(user);
    }

    // -- Private Helpers --

    /**
     * Resolve which dealership Organization a new customer belongs to.
     * Priority: explicit id → slug → single-org deployment fallback.
     * Returns undefined when it genuinely can't be determined.
     */
    private async resolveCustomerOrgId(opts: {
        organizationId?: string;
        dealershipSlug?: string;
    }): Promise<mongoose.Types.ObjectId | undefined> {
        if (opts.organizationId && mongoose.isValidObjectId(opts.organizationId)) {
            const org = await Organization.findById(opts.organizationId).select('_id');
            if (org) return org._id as any;
        }

        if (opts.dealershipSlug) {
            const org = await Organization.findOne({ slug: opts.dealershipSlug }).select('_id');
            if (org) return org._id as any;
        }

        const orgCount = await Organization.countDocuments({});
        if (orgCount === 1) {
            const only = await Organization.findOne().select('_id');
            if (only) return only._id as any;
        }

        return undefined;
    }

    // Public so other creation paths (e.g. driver invite-link registration)
    // can reuse the same DriverRequest + super_admin notification flow.
    async ensureDriverRequest(user: IUser) {
        try {
            // One step, so two sign-up attempts at once can't create two
            // applications; admins are notified only when one is created.
            const { request: driverRequest, created } = await findOrCreatePendingDriverRequest(user._id);
            if (created) {
                // Drivers are a shared platform-wide pool — only the SUPRAH.AI
                // super_admin reviews and approves new driver applications.
                const recipients = await User.find({ role: 'super_admin' });

                for (const admin of recipients) {
                    await notificationService.createNotification({
                        userId: admin._id.toString(),
                        organizationId: admin.organizationId?.toString() || 'global',
                        type: 'driver_request',
                        title: 'New Driver Request',
                        message: `${user.name} (${user.email}) has requested to join as a driver.`,
                        metadata: {
                            driverRequestId: driverRequest._id.toString(),
                            driverName: user.name,
                            driverEmail: user.email
                        }
                    }).catch(err => console.error('[AuthService] Notification failed:', err));
                }
            }
        } catch (err) {
            console.error('[AuthService] Failed to create driver request:', err);
        }
    }

    private async generateAuthTokens(user: IUser, familyId?: mongoose.Types.ObjectId, context?: AuthLogContext) {
        if (user.isActive === false) {
            logAuthSession('warn', 'Auth session rejected', {
                userId: user._id,
                familyId,
                reason: 'user_inactive',
            }, context);
            throw new ApiError(403, 'Your account has been suspended. Contact your administrator for help.');
        }
        if (familyId && await Session.exists({ $or: [{ familyId }, { _id: familyId }], revokedAt: { $exists: true } })) {
            logAuthSession('warn', 'Auth session rejected', {
                userId: user._id,
                familyId,
                reason: 'revoked',
            }, context);
            throw new ApiError(401, 'Login session revoked');
        }
        const accessToken = tokenService.generateAccessToken(user);
        const refreshToken = tokenService.generateRefreshToken(user);

        const refreshTokenHash = this.hashToken(refreshToken);
        const expiresAt = refreshSessionExpiry();
        const sessionFamilyId = familyId || new mongoose.Types.ObjectId();

        if (!familyId) {
            await this.enforceSessionCap(user._id as mongoose.Types.ObjectId, context);
        }

        await Session.create({
            userId: user._id,
            familyId: sessionFamilyId,
            refreshTokenHash,
            expiresAt
        });

        if (familyId && await Session.exists({ $or: [{ familyId }, { _id: familyId }], revokedAt: { $exists: true } })) {
            logAuthSession('warn', 'Auth session rejected', {
                userId: user._id,
                familyId,
                reason: 'revoked',
            }, context);
            throw new ApiError(401, 'Login session revoked');
        }

        return { accessToken, refreshToken, familyId: sessionFamilyId };
    }

    /**
     * Keep the most recent device sessions and drop the oldest families when
     * a user is already at the concurrent-session cap. Signing in on a phone
     * must not invalidate a desktop session.
     */
    private async enforceSessionCap(userId: mongoose.Types.ObjectId, context?: AuthLogContext) {
        const active = await Session.find({
            userId,
            authKind: { $ne: 'crm' },
            revokedAt: { $exists: false },
            rotatedAt: { $exists: false },
            expiresAt: { $gt: new Date() },
        }).sort({ createdAt: 1 }).select('familyId createdAt expiresAt rotatedAt');

        const families: string[] = [];
        const familySessions = new Map<string, { _id?: unknown; familyId?: unknown; rotatedAt?: Date; expiresAt?: Date }>();
        for (const session of active) {
            const family = String(session.familyId || session._id);
            if (!families.includes(family)) {
                families.push(family);
                familySessions.set(family, session);
            }
        }

        const overflow = families.length - (MAX_SESSIONS_PER_USER - 1);
        if (overflow <= 0) return;

        const dropIds = families.slice(0, overflow);
        const drop = dropIds.map((id) => new mongoose.Types.ObjectId(id));
        await Session.deleteMany({
            userId,
            $or: [{ familyId: { $in: drop } }, { _id: { $in: drop } }],
        });

        for (const family of dropIds) {
            const session = familySessions.get(family);
            logAuthSession('info', 'Session family evicted by session cap', {
                userId,
                familyId: family,
                sessionId: session?._id,
                reason: 'session_cap_evicted',
                rotatedAt: session?.rotatedAt,
                expiresAt: session?.expiresAt,
                evictedFamilyId: family,
                evictedCount: dropIds.length,
            }, context);
        }
    }

    /**
     * Classify a refresh miss for diagnostics only. The caller still rejects
     * with the same 401 it used before this lookup existed.
     */
    private async logRefreshSessionMiss(refreshTokenHash: string, userId: unknown, context?: AuthLogContext) {
        try {
            const session = await Session.findOne({ refreshTokenHash, userId });
            if (!session) {
                logAuthSession('warn', 'Refresh token rejected', {
                    userId,
                    reason: 'session_missing_or_evicted',
                }, context);
                return;
            }

            const ids = { ...sessionLogIds(session), userId };
            if (session.revokedAt) {
                logAuthSession('warn', 'Refresh token rejected', { ...ids, reason: 'revoked' }, context);
                return;
            }

            if (session.rotatedAt) {
                const graceMs = refreshGraceMs();
                const sinceRotation = Date.now() - session.rotatedAt.getTime();
                if (graceMs <= 0 || sinceRotation > graceMs) {
                    logAuthSession('warn', 'Refresh token rejected', { ...ids, reason: 'rotated_outside_grace' }, context);
                    return;
                }
            }

            if (session.expiresAt && session.expiresAt.getTime() <= Date.now()) {
                logAuthSession('warn', 'Refresh token rejected', { ...ids, reason: 'expired' }, context);
                return;
            }

            logAuthSession('warn', 'Refresh token rejected', {
                ...ids,
                reason: 'session_missing_or_evicted',
            }, context);
        } catch {
            logAuthSession('warn', 'Refresh token rejected', {
                userId,
                reason: 'session_missing_or_evicted',
            }, context);
        }
    }

    private hashToken(token: string): string {
        return crypto.createHash('sha256').update(token).digest('hex');
    }

    private sanitizeUser(user: IUser) {
        const userObj = user.toObject();
        delete userObj.password;
        delete userObj.otpCode;
        delete userObj.otpExpiresAt;
        return userObj;
    }
}

export default new AuthService();
