import mongoose, { Document, Schema } from 'mongoose';

export interface IDealersCloudApptSyncLock extends Document {
  key: string;
  owner: string;
  acquiredAt: Date;
  expiresAt: Date;
}

const DealersCloudApptSyncLockSchema = new Schema<IDealersCloudApptSyncLock>({
  key: { type: String, required: true },
  owner: { type: String, required: true },
  acquiredAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});

DealersCloudApptSyncLockSchema.index({ key: 1 }, { unique: true, name: 'dc_appt_sync_lock_key_unique' });
DealersCloudApptSyncLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'dc_appt_sync_lock_ttl' });

const DealersCloudApptSyncLock = mongoose.model<IDealersCloudApptSyncLock>(
  'DealersCloudApptSyncLock',
  DealersCloudApptSyncLockSchema,
);

export default DealersCloudApptSyncLock;
