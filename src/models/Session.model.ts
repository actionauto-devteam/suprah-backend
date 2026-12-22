import mongoose, { Document, Schema } from 'mongoose';

export interface ISession extends Document {
    userId: mongoose.Types.ObjectId;
    authKind?: 'main' | 'crm';
    crmUserId?: mongoose.Types.ObjectId;
    familyId?: mongoose.Types.ObjectId;
    revokedAt?: Date;
    parentSessionFamilyId?: mongoose.Types.ObjectId;
    refreshTokenHash: string;
    deviceHeader?: string;
    ip?: string;
    expiresAt: Date;
    /**
     * Set the first time this refresh token is used (rotated).
     * While `Date.now() - rotatedAt` is within AUTH_REFRESH_GRACE_SECONDS
     * (default 60, 0 disables), concurrent reuse is treated as benign and
     * fresh tokens are issued. Outside the window, reuse is treated as
     * theft and all of the user's sessions are revoked.
     */
    rotatedAt?: Date;
    /**
     * CRM tokens rotated out by /api/crm/token-refresh. Each hash stays
     * valid until validUntil (AUTH_REFRESH_GRACE_SECONDS, default 60) so
     * concurrent tabs keep working. Logout and revocation delete the
     * session immediately, which drops every grace hash with it.
     */
    crmGraceTokens?: { hash: string; validUntil: Date }[];
    createdAt: Date;
    updatedAt: Date;
}

const SessionSchema = new Schema(
    {
        userId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: function (this: any) { return this.authKind !== 'crm'; },
            index: true,
        },
        authKind: { type: String, enum: ['main', 'crm'], default: 'main' },
        crmUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', index: true },
        familyId: { type: Schema.Types.ObjectId, index: true },
        revokedAt: Date,
        parentSessionFamilyId: { type: Schema.Types.ObjectId },
        refreshTokenHash: {
            type: String,
            required: true,
            unique: true,
        },
        deviceHeader: {
            type: String,
        },
        ip: {
            type: String,
        },
        expiresAt: {
            type: Date,
            required: true,
            index: { expires: 0 },
        },
        rotatedAt: {
            type: Date,
        },
        crmGraceTokens: {
            type: [{
                hash: { type: String, required: true },
                validUntil: { type: Date, required: true },
            }],
            default: undefined,
        },
    },
    {
        timestamps: true,
    }
);

SessionSchema.index({ userId: 1, expiresAt: 1 });

const Session = mongoose.model<ISession>('Session', SessionSchema);

export default Session;
