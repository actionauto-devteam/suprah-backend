import crypto from 'crypto';
import { ICrmUser } from '../../models/CrmUser.model';
import EmployerOnboardingSettings, { EmployerWorkLocation } from '../../models/EmployerOnboardingSettings.model';
import Organization from '../../models/Organization.model';
import { ApiError } from '../../utils/ApiError';
import { requireHrManagerOrAdmin } from './access';

export function formatLocationAddress(location?: EmployerWorkLocation | null): string {
  if (!location) return '';
  return [location.streetAddress, location.city, location.state, location.zip].filter(Boolean).join(', ');
}

export async function loadEmployerSettings(organizationId: string) {
  const settings = await EmployerOnboardingSettings.findOne({ organizationId });
  const org = await Organization.findById(organizationId).select('name').lean();
  return {
    ein: settings?.ein || '',
    legalBusinessName: settings?.legalBusinessName || org?.name || '',
    locations: settings?.locations || [],
  };
}

export function publicWorkLocations(locations: EmployerWorkLocation[]) {
  return locations.map((location) => ({
    id: location.id,
    name: location.name,
    streetAddress: location.streetAddress,
    city: location.city || '',
    state: location.state || '',
    zip: location.zip || '',
    address: formatLocationAddress(location),
  }));
}

export async function getEmployerSettings(user: ICrmUser) {
  const actor = await requireHrManagerOrAdmin(user);
  const settings = await loadEmployerSettings(String(actor.organizationId));
  return {
    ein: settings.ein,
    legalBusinessName: settings.legalBusinessName,
    locations: publicWorkLocations(settings.locations),
  };
}

export async function saveEmployerSettings(user: ICrmUser, body: Record<string, any>) {
  const actor = await requireHrManagerOrAdmin(user);
  const locations = Array.isArray(body.locations) ? body.locations : [];
  const cleaned: EmployerWorkLocation[] = locations.map((location: any) => {
    const name = String(location?.name || '').trim();
    const streetAddress = String(location?.streetAddress || location?.address || '').trim();
    if (!name || !streetAddress) throw new ApiError(400, 'Each work location needs a name and street address.');
    return {
      id: String(location.id || crypto.randomUUID()),
      name,
      streetAddress,
      city: String(location.city || '').trim(),
      state: String(location.state || '').trim(),
      zip: String(location.zip || '').trim(),
    };
  });
  const ein = typeof body.ein === 'string' ? body.ein.trim() : undefined;
  const legalBusinessName = typeof body.legalBusinessName === 'string' ? body.legalBusinessName.trim() : undefined;
  const settings = await EmployerOnboardingSettings.findOneAndUpdate(
    { organizationId: actor.organizationId },
    {
      $set: {
        ...(ein !== undefined ? { ein } : {}),
        ...(legalBusinessName !== undefined ? { legalBusinessName } : {}),
        locations: cleaned,
        updatedBy: actor._id,
      },
    },
    { upsert: true, new: true },
  );
  return {
    ein: settings.ein || '',
    legalBusinessName: settings.legalBusinessName || '',
    locations: publicWorkLocations(settings.locations || []),
  };
}

export async function resolveWorkLocation(organizationId: string, workLocationId: unknown) {
  const settings = await loadEmployerSettings(organizationId);
  if (!settings.locations.length) return { settings, location: null as EmployerWorkLocation | null };
  const id = String(workLocationId || '').trim();
  if (!id) throw new ApiError(400, 'Choose the work location for this hire.');
  const location = settings.locations.find((item) => item.id === id || item.name.toLowerCase() === id.toLowerCase());
  if (!location) throw new ApiError(400, 'Choose a work location from the dealership list.');
  return { settings, location };
}
