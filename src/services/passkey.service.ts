import crypto from 'crypto';
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
    AuthenticationResponseJSON,
    AuthenticatorTransportFuture,
    RegistrationResponseJSON,
} from '@simplewebauthn/types';
import User, { IUser } from '../models/User.model';
import UserPasskey from '../models/UserPasskey.model';
import WebAuthnChallenge, { WebAuthnChallengeType } from '../models/WebAuthnChallenge.model';
import { ApiError } from '../utils/ApiError';
import authService from './auth.service';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const DEFAULT_ORIGINS = [
    'https://www.suprah-app.com',
    'https://suprah-app.com',
    'https://space.suprah-app.com',
    'capacitor://localhost',
    'http://localhost:3000',
];

export function passkeyRpId(): string {
    return process.env.WEBAUTHN_RP_ID || (process.env.NODE_ENV === 'production' ? 'suprah-app.com' : 'localhost');
}

export function passkeyRpName(): string {
    return 'Suprah';
}

export function passkeyOrigins(): string[] {
    const raw = process.env.WEBAUTHN_ORIGINS?.trim();
    if (!raw) return DEFAULT_ORIGINS;
    return raw.split(',').map((origin) => origin.trim()).filter(Boolean);
}

function toBase64Url(value: Uint8Array | Buffer | string): string {
    if (typeof value === 'string') return value;
    return Buffer.from(value).toString('base64url');
}

function fromBase64Url(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, 'base64url'));
}

async function storeChallenge(opts: {
    challenge: string;
    type: WebAuthnChallengeType;
    userId?: IUser['_id'];
}) {
    const challengeId = crypto.randomBytes(24).toString('hex');
    await WebAuthnChallenge.create({
        challengeId,
        challenge: opts.challenge,
        type: opts.type,
        userId: opts.userId,
        expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    });
    return challengeId;
}

async function consumeChallenge(challengeId: string, type: WebAuthnChallengeType) {
    if (!challengeId) throw new ApiError(400, 'Passkey challenge is missing. Start sign-in again.');
    const pending = await WebAuthnChallenge.findOneAndDelete({
        challengeId,
        type,
        expiresAt: { $gt: new Date() },
    });
    if (!pending) {
        throw new ApiError(400, 'That passkey challenge is invalid or has expired. Try again.');
    }
    return pending;
}

function publicPasskey(passkey: {
    _id: { toString(): string };
    credentialId: string;
    name: string;
    deviceType: string;
    backedUp: boolean;
    createdAt: Date;
    lastUsedAt?: Date | null;
}) {
    return {
        id: passkey.credentialId,
        name: passkey.name,
        deviceType: passkey.deviceType,
        backedUp: passkey.backedUp,
        createdAt: passkey.createdAt,
        lastUsedAt: passkey.lastUsedAt || null,
    };
}

class PasskeyService {
    async registrationOptions(user: IUser) {
        const existing = await UserPasskey.find({ userId: user._id }).select('credentialId transports');
        const options = await generateRegistrationOptions({
            rpName: passkeyRpName(),
            rpID: passkeyRpId(),
            userID: user._id.toString(),
            userName: user.email,
            userDisplayName: user.name || user.email,
            attestationType: 'none',
            excludeCredentials: existing.map((cred) => ({
                id: fromBase64Url(cred.credentialId),
                type: 'public-key' as const,
                transports: (cred.transports || []) as AuthenticatorTransportFuture[],
            })),
            authenticatorSelection: {
                residentKey: 'required',
                userVerification: 'required',
                requireResidentKey: true,
            },
        });

        const challengeId = await storeChallenge({
            challenge: options.challenge,
            type: 'registration',
            userId: user._id,
        });

        return { challengeId, options };
    }

    async verifyRegistration(user: IUser, body: {
        challengeId?: string;
        response?: RegistrationResponseJSON;
        deviceName?: string;
    }) {
        const pending = await consumeChallenge(String(body.challengeId || ''), 'registration');
        if (pending.userId && String(pending.userId) !== String(user._id)) {
            throw new ApiError(400, 'That passkey challenge is invalid or has expired. Try again.');
        }
        if (!body.response) throw new ApiError(400, 'Passkey registration response is missing.');

        let verification;
        try {
            verification = await verifyRegistrationResponse({
                response: body.response,
                expectedChallenge: pending.challenge,
                expectedOrigin: passkeyOrigins(),
                expectedRPID: passkeyRpId(),
                requireUserVerification: true,
            });
        } catch (error: any) {
            throw new ApiError(400, error?.message || 'Passkey registration could not be verified.');
        }

        if (!verification.verified || !verification.registrationInfo) {
            throw new ApiError(400, 'Passkey registration could not be verified.');
        }

        const info = verification.registrationInfo;
        const credentialId = toBase64Url(info.credentialID);
        const existing = await UserPasskey.findOne({ credentialId });
        if (existing) throw new ApiError(400, 'This passkey is already registered.');

        const transports = body.response.response?.transports || [];
        const passkey = await UserPasskey.create({
            userId: user._id,
            credentialId,
            publicKey: toBase64Url(info.credentialPublicKey),
            counter: info.counter,
            transports,
            deviceType: info.credentialDeviceType,
            backedUp: info.credentialBackedUp,
            name: (body.deviceName || '').trim() || 'Passkey',
            lastUsedAt: null,
        });

        return { passkey: publicPasskey(passkey) };
    }

    async list(userId: string) {
        const passkeys = await UserPasskey.find({ userId }).sort({ createdAt: -1 });
        return { passkeys: passkeys.map(publicPasskey) };
    }

    async remove(userId: string, credentialId: string) {
        const decoded = decodeURIComponent(credentialId);
        const deleted = await UserPasskey.findOneAndDelete({ userId, credentialId: decoded });
        if (!deleted) throw new ApiError(404, 'Passkey not found.');
        return { success: true };
    }

    async loginOptions(email?: string) {
        let allowCredentials: Array<{
            id: Uint8Array;
            type: 'public-key';
            transports?: AuthenticatorTransportFuture[];
        }> | undefined;
        let userId: IUser['_id'] | undefined;

        if (email?.trim()) {
            const user = await User.findOne({ email: email.trim().toLowerCase() });
            if (user) {
                userId = user._id;
                const creds = await UserPasskey.find({ userId: user._id }).select('credentialId transports');
                if (creds.length) {
                    allowCredentials = creds.map((cred) => ({
                        id: fromBase64Url(cred.credentialId),
                        type: 'public-key' as const,
                        transports: (cred.transports || []) as AuthenticatorTransportFuture[],
                    }));
                }
            }
        }

        const options = await generateAuthenticationOptions({
            rpID: passkeyRpId(),
            userVerification: 'required',
            allowCredentials,
        });

        const challengeId = await storeChallenge({
            challenge: options.challenge,
            type: 'authentication',
            userId,
        });

        return { challengeId, options };
    }

    async verifyLogin(body: {
        challengeId?: string;
        response?: AuthenticationResponseJSON;
    }) {
        const pending = await consumeChallenge(String(body.challengeId || ''), 'authentication');
        if (!body.response?.id) throw new ApiError(400, 'Passkey login response is missing.');

        const credentialId = body.response.id;
        const stored = await UserPasskey.findOne({ credentialId });
        if (!stored) throw new ApiError(401, 'This passkey is not registered.');

        if (pending.userId && String(pending.userId) !== String(stored.userId)) {
            throw new ApiError(401, 'This passkey does not match the requested account.');
        }

        let verification;
        try {
            verification = await verifyAuthenticationResponse({
                response: body.response,
                expectedChallenge: pending.challenge,
                expectedOrigin: passkeyOrigins(),
                expectedRPID: passkeyRpId(),
                requireUserVerification: true,
                authenticator: {
                    credentialID: fromBase64Url(stored.credentialId),
                    credentialPublicKey: fromBase64Url(stored.publicKey),
                    counter: stored.counter,
                    transports: (stored.transports || []) as AuthenticatorTransportFuture[],
                },
            });
        } catch (error: any) {
            throw new ApiError(401, error?.message || 'Passkey sign-in could not be verified.');
        }

        if (!verification.verified) {
            throw new ApiError(401, 'Passkey sign-in could not be verified.');
        }

        stored.counter = verification.authenticationInfo.newCounter;
        stored.lastUsedAt = new Date();
        stored.backedUp = verification.authenticationInfo.credentialBackedUp;
        stored.deviceType = verification.authenticationInfo.credentialDeviceType;
        await stored.save();

        const user = await User.findById(stored.userId);
        if (!user) throw new ApiError(401, 'Account not found. Please sign in again.');
        if (user.isActive === false) {
            throw new ApiError(403, 'Your account has been suspended. Contact your administrator for help.');
        }

        return authService.issueLoginSession(user);
    }
}

export default new PasskeyService();
