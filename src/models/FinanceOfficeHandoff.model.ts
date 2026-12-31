import mongoose, { Document, Schema, Model } from 'mongoose';
import type { HandoffDelivery, HandoffStatus } from '../services/financeOfficeHandoff.rules';

export interface IFinanceOfficeHandoff extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealDeskDealId: mongoose.Types.ObjectId;
  inviteTokenId?: mongoose.Types.ObjectId | null;
  shortCode?: string | null;
  boundEmail: string;
  boundPhone?: string | null;
  buyerName: string;
  vin: string;
  vehicleId?: mongoose.Types.ObjectId | null;
  vehicleLabel: string;
  status: HandoffStatus;
  customerUserId?: mongoose.Types.ObjectId | null;
  garageTransferId?: mongoose.Types.ObjectId | null;
  ownedVehicleId?: mongoose.Types.ObjectId | null;
  issuedBy: mongoose.Types.ObjectId;
  issuedByName: string;
  expiresAt: Date;
  lastSentAt?: Date | null;
  lastSentChannel?: HandoffDelivery | null;
  registeredAt?: Date | null;
  acceptedAt?: Date | null;
  revokedAt?: Date | null;
  revokeReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const FinanceOfficeHandoffSchema = new Schema<IFinanceOfficeHandoff>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealDeskDealId: { type: Schema.Types.ObjectId, ref: 'DealDeskDeal', required: true, index: true },
    inviteTokenId: { type: Schema.Types.ObjectId, ref: 'CustomerInviteToken', default: null },
    shortCode: { type: String, default: null },
    boundEmail: { type: String, required: true, trim: true, lowercase: true },
    boundPhone: { type: String, default: null },
    buyerName: { type: String, default: '' },
    vin: { type: String, required: true },
    vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    vehicleLabel: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'registered', 'completed', 'revoked', 'expired'],
      default: 'pending',
      index: true,
    },
    customerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    garageTransferId: { type: Schema.Types.ObjectId, ref: 'GarageTransfer', default: null },
    ownedVehicleId: { type: Schema.Types.ObjectId, ref: 'OwnedVehicle', default: null },
    issuedBy: { type: Schema.Types.ObjectId, required: true },
    issuedByName: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    lastSentAt: { type: Date, default: null },
    lastSentChannel: { type: String, enum: ['link', 'email', 'sms'], default: null },
    registeredAt: { type: Date, default: null },
    acceptedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, default: null },
  },
  { timestamps: true },
);

FinanceOfficeHandoffSchema.index({ organizationId: 1, dealDeskDealId: 1, createdAt: -1 });
FinanceOfficeHandoffSchema.index(
  { dealDeskDealId: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['pending', 'registered'] } } },
);
FinanceOfficeHandoffSchema.index({ organizationId: 1, boundEmail: 1, status: 1 });

const FinanceOfficeHandoff: Model<IFinanceOfficeHandoff> =
  mongoose.models.FinanceOfficeHandoff ||
  mongoose.model<IFinanceOfficeHandoff>('FinanceOfficeHandoff', FinanceOfficeHandoffSchema);

export default FinanceOfficeHandoff;
