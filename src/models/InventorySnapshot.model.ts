import mongoose, { Document, Schema } from 'mongoose';

export interface IInventorySnapshot extends Document {
  organizationId: string;
  snapshotDate: string;
  capturedAt: Date;
  readyForSale: number;
  inRecon: number;
  inTransit: number;
  sold: number;
  archived: number;
  totalLive: number;
  createdAt: Date;
  updatedAt: Date;
}

const InventorySnapshotSchema = new Schema<IInventorySnapshot>(
  {
    organizationId: { type: String, required: true },
    snapshotDate: { type: String, required: true },
    capturedAt: { type: Date, required: true },
    readyForSale: { type: Number, default: 0 },
    inRecon: { type: Number, default: 0 },
    inTransit: { type: Number, default: 0 },
    sold: { type: Number, default: 0 },
    archived: { type: Number, default: 0 },
    totalLive: { type: Number, default: 0 },
  },
  { timestamps: true },
);

InventorySnapshotSchema.index({ organizationId: 1, snapshotDate: 1 }, { unique: true, name: 'ltv_inventory_snapshot_day' });

export default mongoose.model<IInventorySnapshot>('InventorySnapshot', InventorySnapshotSchema);
