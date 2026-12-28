import mongoose, { Document, Schema } from 'mongoose';

export interface IDealersCloudDealsSyncLock extends Document {
  key: string;
  owner: string;
  acquiredAt: Date;
  expiresAt: Date;
}

const DealersCloudDealsSyncLockSchema = new Schema<IDealersCloudDealsSyncLock>({
  key: { type: String, required: true },
  owner: { type: String, required: true },
  acquiredAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});

DealersCloudDealsSyncLockSchema.index({ key: 1 }, { unique: true, name: 'dc_deals_sync_lock_key_unique' });
DealersCloudDealsSyncLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'dc_deals_sync_lock_ttl' });

const DealersCloudDealsSyncLock = mongoose.model<IDealersCloudDealsSyncLock>(
  'DealersCloudDealsSyncLock',
  DealersCloudDealsSyncLockSchema,
);

export default DealersCloudDealsSyncLock;
