import mongoose, { Document, Schema } from 'mongoose';

/** Wrapped auto-provisioned data-encryption key. Plaintext key bytes are never stored. */
export interface IPiiEncryptionKeyWrap {
  wrappingKeyId: string;
  payload: string;
}

export interface IPiiEncryptionKey extends Document {
  name: string;
  keyId: string;
  wraps: IPiiEncryptionKeyWrap[];
  createdAt: Date;
  updatedAt: Date;
}

const PiiEncryptionKeySchema = new Schema<IPiiEncryptionKey>(
  {
    name: { type: String, required: true, unique: true, index: true },
    keyId: { type: String, required: true },
    wraps: [{
      wrappingKeyId: { type: String, required: true },
      payload: { type: String, required: true },
    }],
  },
  { timestamps: true },
);

const PiiEncryptionKey = mongoose.model<IPiiEncryptionKey>(
  'PiiEncryptionKey',
  PiiEncryptionKeySchema,
);

export default PiiEncryptionKey;
