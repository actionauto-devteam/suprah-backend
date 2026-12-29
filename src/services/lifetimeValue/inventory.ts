import Organization from '../../models/Organization.model';
import Vehicle from '../../models/Vehicle.model';
import InventorySnapshot from '../../models/InventorySnapshot.model';
import { dayKey, isExcludedDemoOrg } from './rules';

export async function snapshotInventoryForOrg(organizationId: string, at = new Date()): Promise<void> {
  const org = await Organization.findById(organizationId).select('slug isDemoWorkspace status').lean<{
    slug?: string;
    isDemoWorkspace?: boolean;
    status?: string;
  } | null>();
  if (!org || isExcludedDemoOrg(org) || org.status === 'archived') return;

  const snapshotDate = dayKey(at);
  const base = { organizationId, isDeleted: { $ne: true } };
  const [readyForSale, inRecon, inTransit, sold, archived] = await Promise.all([
    Vehicle.countDocuments({ ...base, isArchived: { $ne: true }, status: 'Ready for Sale' }),
    Vehicle.countDocuments({ ...base, isArchived: { $ne: true }, status: 'In Recon' }),
    Vehicle.countDocuments({ ...base, isArchived: { $ne: true }, status: 'In Transit' }),
    Vehicle.countDocuments({ ...base, status: 'Sold' }),
    Vehicle.countDocuments({ ...base, isArchived: true }),
  ]);

  await InventorySnapshot.updateOne(
    { organizationId, snapshotDate },
    {
      $set: {
        capturedAt: at,
        readyForSale,
        inRecon,
        inTransit,
        sold,
        archived,
        totalLive: readyForSale + inRecon + inTransit,
      },
      $setOnInsert: { organizationId, snapshotDate },
    },
    { upsert: true },
  );
}

export async function snapshotInventoryForAllOrgs(at = new Date()): Promise<number> {
  const orgs = await Organization.find({ status: { $ne: 'archived' } }).select('_id slug isDemoWorkspace').lean();
  let wrote = 0;
  for (const org of orgs) {
    if (isExcludedDemoOrg(org as any)) continue;
    await snapshotInventoryForOrg(String(org._id), at);
    wrote += 1;
  }
  return wrote;
}
