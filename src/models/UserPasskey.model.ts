import mongoose, { Document, Schema } from 'mongoose';

export interface IUserPasskey extends Document {
    userId: mongoose.Types.ObjectId;
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[];
    deviceType: string;
    backedUp: boolean;
    name: string;
    createdAt: Date;
    lastUsedAt?: Date | null;
    updatedAt: Date;
}

const UserPasskeySchema = new Schema<IUserPasskey>(
    {
        userId: {
            type: Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        credentialId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        publicKey: {
            type: String,
            required: true,
        },
        counter: {
            type: Number,
            required: true,
            default: 0,
        },
        transports: {
            type: [String],
            default: [],
        },
        deviceType: {
            type: String,
            default: 'singleDevice',
        },
        backedUp: {
            type: Boolean,
            default: false,
        },
        name: {
            type: String,
            required: true,
            trim: true,
            maxlength: 100,
            default: 'Passkey',
        },
        lastUsedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true },
);

UserPasskeySchema.index({ userId: 1, createdAt: -1 });

const UserPasskey = mongoose.model<IUserPasskey>('UserPasskey', UserPasskeySchema);

export default UserPasskey;
