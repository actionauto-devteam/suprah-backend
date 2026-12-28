import mongoose, { Document, Schema } from 'mongoose';

export type WebAuthnChallengeType = 'registration' | 'authentication';

export interface IWebAuthnChallenge extends Document {
    challengeId: string;
    challenge: string;
    type: WebAuthnChallengeType;
    userId?: mongoose.Types.ObjectId;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
}

const WebAuthnChallengeSchema = new Schema<IWebAuthnChallenge>(
    {
        challengeId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        challenge: {
            type: String,
            required: true,
        },
        type: {
            type: String,
            enum: ['registration', 'authentication'],
            required: true,
        },
        userId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
        },
        expiresAt: {
            type: Date,
            required: true,
            index: { expires: 0 },
        },
    },
    { timestamps: true },
);

const WebAuthnChallenge = mongoose.model<IWebAuthnChallenge>(
    'WebAuthnChallenge',
    WebAuthnChallengeSchema,
);

export default WebAuthnChallenge;
