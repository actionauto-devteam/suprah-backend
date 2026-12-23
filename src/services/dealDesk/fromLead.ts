import mongoose, { Types } from 'mongoose';
import DealDeskDeal, { IDealDeskDeal } from '../../models/DealDeskDeal.model';
import { IDealDeskSettings, nextDealNumber } from '../../models/DealDeskSupport.model';
import Lead from '../../models/lead.model';
import Vehicle from '../../models/Vehicle.model';
import Customer from '../../models/Customer.model';
import { ApiError } from '../../utils/ApiError';
import { orgIdVariants } from '../../utils/crmStaff';
import { canViewDeal, isUnassignedSalesperson, Actor, Roles } from './access';
import { logEvent } from './queue';
import { emitDealChanged } from './realtime';
import { takeDealSalesperson } from './takeSalesperson';
import { ownerForLeadDeal, ownerFromLead } from './ownerFallback';
import { syncDealLocalityTax } from './localityTax';
import { lookupSmsConsentBadge } from '../smsConsent';
import { findOpenDealForLead } from './crmLeadLink';

const PLACEHOLDER_NAME = /^unknown$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const text = (value: unknown, max: number): string | undefined => {
  const v = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  return v ? v.slice(0, max) : undefined;
};

const numberIn = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const match = String(value ?? '').match(/\d[\d,]*(?:\.\d+)?/);
  if (!match) return undefined;
  const n = Number(match[0].replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
};

const positive = (value: unknown) => {
  const n = numberIn(value);
  return n !== undefined && n > 0 ? n : undefined;
};

const mileageOf = (value: unknown) => {
  const n = numberIn(value);
  return n !== undefined && n >= 0 ? Math.round(n) : undefined;
};

const yearOf = (value: unknown) => {
  const n = numberIn(value);
  return n !== undefined && Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : undefined;
};

const vinOf = (value: unknown) => {
  const vin = String(value ?? '').toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  return vin.length === 17 ? vin : undefined;
};

const conditionOf = (value: unknown): 'new' | 'used' | 'cpo' | undefined => {
  const v = String(value ?? '').toLowerCase();
  if (/cert|cpo/.test(v)) return 'cpo';
  if (/\bnew\b/.test(v)) return 'new';
  if (/used|pre-?owned/.test(v)) return 'used';
  return undefined;
};

const nameOf = (value: unknown) => {
  const v = text(value, 80);
  return v && !PLACEHOLDER_NAME.test(v) ? v : undefined;
};

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

function addressOf(lead: any, customer: any) {
  const a = customer?.address || {};
  const structured = compact({ street: text(a.street, 160), city: text(a.city, 80), state: text(a.state, 40), zip: text(a.postalCode, 20) });
  if (Object.keys(structured).length) return structured;
  const street = text(lead?.address, 160);
  return street ? { street } : undefined;
}

function sameCar(lead: any, inventory: any) {
  const v = lead?.vehicle || {};
  const leadVin = vinOf(v.vin);
  if (leadVin) return vinOf(inventory?.vin) === leadVin;
  const leadStock = String(v.stock || '').trim().toUpperCase();
  return !!leadStock && String(inventory?.stockNumber || '').trim().toUpperCase() === leadStock;
}

function vehicleOf(lead: any, inventory: any) {
  if (inventory && sameCar(lead, inventory)) {
    return compact({
      vin: vinOf(inventory.vin),
      stockNumber: text(inventory.stockNumber, 40),
      dealerCity: text(inventory.dealerCity, 80),
      year: yearOf(inventory.year),
      make: text(inventory.make, 60),
      model: text(inventory.modelName, 60),
      trim: text(inventory.trim, 80),
      color: text(inventory.exteriorColor, 40),
      mileage: mileageOf(inventory.mileage),
      price: positive(inventory.price),
      condition: inventory.isNewVehicle ? 'new' : inventory.certified ? 'cpo' : 'used',
    });
  }
  const v = lead?.vehicle || {};
  return compact({
    vin: vinOf(v.vin),
    stockNumber: text(v.stock, 40),
    year: yearOf(v.year),
    make: text(v.make, 60),
    model: text(v.model, 60),
    trim: text(v.trim, 80),
    mileage: mileageOf(v.odometer),
    price: positive(v.price),
    condition: conditionOf(v.condition),
  });
}

export function dealSeedFromLead(
  lead: any,
  inventory: any,
  customer: any,
  settings: Partial<Pick<IDealDeskSettings, 'defaultTaxRate' | 'defaultDocFee' | 'dealerTaxCity'>>,
) {
  const email = lead?.identityEmailExcluded ? undefined : text(lead?.email, 160)?.toLowerCase();
  const dob = customer?.dateOfBirth ? new Date(customer.dateOfBirth) : null;
  const vehicle = vehicleOf(lead, inventory);
  const seed = {
    customer: compact({
      firstName: nameOf(lead?.firstName),
      lastName: nameOf(lead?.lastName),
      email: email && EMAIL.test(email) ? email : undefined,
      phone: text(lead?.phone, 40),
      dob: dob && !Number.isNaN(dob.getTime()) ? dob : undefined,
      address: addressOf(lead, customer),
      leadId: lead?._id,
    }),
    worksheet: compact({ leadSource: text(lead?.source, 80), sourceProvider: text(lead?.sourceProvider, 80) }),
    vehicle,
    fourSquare: compact({
      salePrice: vehicle.price,
      taxRate: typeof settings.defaultTaxRate === 'number' ? settings.defaultTaxRate : undefined,
      docFee: typeof settings.defaultDocFee === 'number' ? settings.defaultDocFee : undefined,
    }),
  };
  syncDealLocalityTax(seed, {
    defaultTaxRate: typeof settings.defaultTaxRate === 'number' ? settings.defaultTaxRate : 7.25,
    dealerTaxCity: settings.dealerTaxCity,
  });
  return seed;
}

export async function startDealForLead(
  actor: Actor,
  roles: Roles,
  settings: IDealDeskSettings,
  leadId: string,
): Promise<{ deal: IDealDeskDeal; reused: boolean }> {
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const orgIds = orgIdVariants(actor.orgId);
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: { $in: orgIds } })
    .select('firstName lastName email identityEmailExcluded phone address source sourceProvider vehicle vehicleId customerId customerLink.status assignedTo onlineRep')
    .lean();
  if (!lead) throw new ApiError(404, 'Lead not found');

  const organizationId = new Types.ObjectId(actor.orgId);
  const open = await findOpenDealForLead(organizationId, lead);
  if (open) {
    if (isUnassignedSalesperson(open)) {
      const leadOwner = await ownerFromLead(actor.orgId, lead);
      if (leadOwner) {
        const owned = await DealDeskDeal.findOneAndUpdate(
          { _id: open._id, organizationId },
          { $set: { salesperson: { id: new Types.ObjectId(leadOwner.id), name: leadOwner.name }, 'worksheet.salesRepName': leadOwner.name, lastActivityAt: new Date() } },
          { new: true },
        );
        return { deal: owned || open, reused: true };
      }
      const claimed = await takeDealSalesperson(actor, String(open._id));
      return { deal: claimed, reused: true };
    }
    if (!canViewDeal(actor, roles, open)) {
      throw new ApiError(409, `Deal #${open.dealNumber} for this customer is already open with ${open.salesperson?.name || 'another salesperson'}.`);
    }
    return { deal: open, reused: true };
  }

  const linkedCustomerId = lead.customerLink?.status === 'linked' && lead.customerId && mongoose.isValidObjectId(lead.customerId) ? lead.customerId : null;
  const [inventory, customer] = await Promise.all([
    lead.vehicleId && mongoose.isValidObjectId(lead.vehicleId)
      ? Vehicle.findOne({ _id: lead.vehicleId, organizationId: { $in: orgIds }, isDeleted: { $ne: true } })
          .select('vin year make modelName trim exteriorColor stockNumber price mileage certified isNewVehicle dealerCity')
          .lean()
      : null,
    linkedCustomerId
      ? Customer.findOne({ _id: linkedCustomerId, organizationId: { $in: orgIds }, isActive: { $ne: false } }).select('address dateOfBirth').lean()
      : null,
  ]);

  const now = new Date();
  const me = { id: new Types.ObjectId(actor.id), name: actor.name };
  const owner = await ownerForLeadDeal(actor.orgId, lead, actor);
  const seed = dealSeedFromLead(lead, inventory, customer, settings);
  const deal = new DealDeskDeal({
    organizationId,
    dealNumber: await nextDealNumber(actor.orgId),
    source: 'crm',
    stage: 'draft',
    stageEnteredAt: now,
    stageHistory: [{ stage: 'draft', enteredAt: now, actorId: me.id, actorName: actor.name }],
    ...(owner ? { salesperson: { id: new Types.ObjectId(owner.id), name: owner.name } } : {}),
    createdBy: me,
    lastActivityAt: now,
    ...seed,
    worksheet: { ...(seed.worksheet || {}), ...(owner ? { salesRepName: owner.name } : {}) },
  });
  const { assertVehicleAssignable } = await import('./vehicleSoldGuard');
  await assertVehicleAssignable(
    { organizationId: deal.organizationId, vehicle: deal.vehicle, fourSquare: deal.fourSquare },
    { isManager: roles.isManager },
  );
  await deal.save();
  const { ensureDealLinkedToCrmLeadSafe } = await import('./crmLeadLink');
  await ensureDealLinkedToCrmLeadSafe(deal);
  const consent = await lookupSmsConsentBadge(actor.orgId, lead.phone).catch(() => null);
  if (consent) {
    deal.smsConsent = consent;
    await deal.save().catch(() => undefined);
  }
  await logEvent(deal, actor, 'created', { source: 'crm', leadId: String(lead._id) });
  emitDealChanged(deal, 'created');
  return { deal, reused: false };
}
