import mongoose from 'mongoose';
import CrmLocation from '../models/CrmLocation.model';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import { locationHasStoredAddress } from './crmLocation.service';

function normalizeEmail(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

export async function resolveAssignedLocationId(organizationId: string, locationId: unknown): Promise<mongoose.Types.ObjectId | null> {
  if (locationId === null || locationId === '') return null;
  const id = String(locationId || '').trim();
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Pick an active store location.');
  const location = await CrmLocation.findOne({ _id: id, organizationId, status: 'active' }).select('_id').lean();
  if (!location) throw new ApiError(400, 'Pick an active store location from this dealership.');
  return location._id as mongoose.Types.ObjectId;
}

export async function setStaffAssignedLocation(params: {
  organizationId: string;
  crmUserId: string;
  locationId: unknown;
}) {
  if (!mongoose.isValidObjectId(params.crmUserId)) throw new ApiError(404, 'User not found');
  const user = await CrmUser.findOne({ _id: params.crmUserId, organizationId: params.organizationId });
  if (!user) throw new ApiError(404, 'User not found');
  const assignedLocationId = await resolveAssignedLocationId(params.organizationId, params.locationId);
  user.assignedLocationId = assignedLocationId;
  await user.save({ validateModifiedOnly: true });
  const email = normalizeEmail(user.email);
  if (email) {
    await User.updateOne(
      { email, organizationId: params.organizationId },
      { $set: { assignedLocationId } },
    );
  }
  return {
    userId: String(user._id),
    assignedLocationId: assignedLocationId ? String(assignedLocationId) : null,
  };
}

export async function staffStoreAssignmentCounts(organizationId: string) {
  const agentFilter = {
    organizationId,
    isSystem: { $ne: true },
    isBot: { $ne: true },
    isOffboarded: { $ne: true },
    isActive: true,
  };
  const [agentsTotal, agentsWithAssignedStore, locations] = await Promise.all([
    CrmUser.countDocuments(agentFilter),
    CrmUser.countDocuments({ ...agentFilter, assignedLocationId: { $ne: null } }),
    CrmLocation.find({ organizationId, status: 'active' }).select('streetAddress city').lean(),
  ]);
  const locationsWithAddress = locations.filter((row) => locationHasStoredAddress(row)).length;
  return {
    agents: {
      total: agentsTotal,
      withAssignedStore: agentsWithAssignedStore,
      withoutAssignedStore: agentsTotal - agentsWithAssignedStore,
    },
    locations: {
      active: locations.length,
      withAddress: locationsWithAddress,
      withoutAddress: locations.length - locationsWithAddress,
    },
  };
}
