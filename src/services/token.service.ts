import jwt, { Secret } from 'jsonwebtoken';
import config from '../config';
import { ApiError } from '../utils/ApiError';
import mongoose from 'mongoose';
import crypto from 'crypto';
import { resolveRefreshExpiration } from '../utils/sessionTtl';

export interface TokenPayload {
    sub: string;
    email: string;
    role: string;
    orgId?: string;
    iat?: number;
    exp?: number;
}

class TokenService {
    private readonly accessSecret: Secret;
    private readonly refreshSecret: Secret;
    private readonly accessExpires: string;
    private readonly refreshExpires: string;

    constructor() {
        this.accessSecret = (config.jwt.accessSecret as Secret) || 'access-secret-change-me';
        this.refreshSecret = (config.jwt.refreshSecret as Secret) || 'refresh-secret-change-me';
        this.accessExpires = config.jwt.accessExpiration || '15m';
        this.refreshExpires = resolveRefreshExpiration(config.jwt.refreshExpiration);
    }

    generateAccessToken(user: { _id: mongoose.Types.ObjectId; email: string; role: string; organizationId?: mongoose.Types.ObjectId }): string {
        const payload: TokenPayload = {
            sub: user._id.toString(),
            email: user.email,
            role: user.role,
            orgId: user.organizationId?.toString(),
        };

        return jwt.sign(payload, this.accessSecret, { expiresIn: this.accessExpires as any });
    }

    generateRefreshToken(user: { _id: mongoose.Types.ObjectId }): string {
        const payload = {
            sub: user._id.toString(),
            type: 'refresh',
            jti: crypto.randomBytes(16).toString('hex'),
        };

        return jwt.sign(payload, this.refreshSecret, { expiresIn: this.refreshExpires as any });
    }

    verifyAccessToken(token: string): TokenPayload {
        try {
            return jwt.verify(token, this.accessSecret) as TokenPayload;
        } catch (error: any) {
            console.error('[TokenService] Access Token Verification Failed:', {
                name: error.name,
                message: error.message,
                expiredAt: error.expiredAt
            });
            throw new ApiError(401, 'Invalid or expired access token');
        }
    }

    isValidAccessToken(token: string): boolean {
        try {
            jwt.verify(token, this.accessSecret);
            return true;
        } catch {
            return false;
        }
    }

    verifyRefreshToken(token: string): any {
        try {
            return jwt.verify(token, this.refreshSecret);
        } catch (error) {
            throw new ApiError(401, 'Invalid or expired refresh token');
        }
    }
}

export default new TokenService();
