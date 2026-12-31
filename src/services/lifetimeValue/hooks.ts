import { trackLifetimeValueSafe } from './safe';
import { recordCustomerActivity } from './activity';
import { recordAccountCreated, recordGarageTransfer, recordInviteIssued } from './onboarding';
import { captureSaleFromDealDesk, captureSaleFromPurchase } from './sales';
import { recordPerkCost } from './perks';
import { linkAppUserToCustomer } from './identityLink';

export function hookInviteIssued(organizationId: unknown, inviteTokenId: unknown, multiUse?: boolean): void {
  trackLifetimeValueSafe('invite_issued', () => recordInviteIssued({
    organizationId: String(organizationId || ''),
    inviteTokenId: String(inviteTokenId || ''),
    multiUse,
  }));
}

export function hookAccountCreated(input: {
  organizationId: unknown;
  userId: unknown;
  inviteTokenId?: unknown;
  via: 'invite' | 'bulk' | 'referral' | 'other';
}): void {
  trackLifetimeValueSafe('account_created', () => recordAccountCreated({
    organizationId: String(input.organizationId || ''),
    userId: String(input.userId || ''),
    inviteTokenId: input.inviteTokenId ? String(input.inviteTokenId) : null,
    via: input.via,
  }));
}

export function hookGarageTransfer(input: {
  organizationId: unknown;
  userId: unknown;
  garageTransferId: unknown;
  vin?: string;
}): void {
  trackLifetimeValueSafe('garage_transfer', () => recordGarageTransfer({
    organizationId: String(input.organizationId || ''),
    userId: String(input.userId || ''),
    garageTransferId: String(input.garageTransferId || ''),
    vin: input.vin,
  }));
}

export function hookCustomerLogin(user: { _id?: unknown; role?: unknown; organizationId?: unknown }): void {
  if (user?.role !== 'customer' || !user.organizationId || !user._id) return;
  trackLifetimeValueSafe('login', async () => {
    const organizationId = String(user.organizationId);
    const userId = String(user._id);
    await linkAppUserToCustomer(organizationId, userId);
    await recordCustomerActivity({ organizationId, userId, type: 'login', source: 'server' });
  });
}

export function hookVehicleSaved(user: { _id?: unknown; role?: unknown; organizationId?: unknown }, vehicleId: unknown): void {
  if (user?.role !== 'customer' || !user.organizationId || !user._id) return;
  trackLifetimeValueSafe('vehicle_saved', () => recordCustomerActivity({
    organizationId: String(user.organizationId),
    userId: String(user._id),
    type: 'vehicle_saved',
    source: 'server',
    vehicleId: String(vehicleId || ''),
  }));
}

export function hookPurchaseWritten(purchase: unknown): void {
  trackLifetimeValueSafe('purchase', () => captureSaleFromPurchase(purchase));
}

export function hookDealDeskSale(deal: unknown): void {
  trackLifetimeValueSafe('deal_desk_sale', () => captureSaleFromDealDesk(deal));
}

export function hookReferralReward(input: { organizationId: unknown; userId: unknown; referralId: unknown; amount: number }): void {
  trackLifetimeValueSafe('referral_reward', () => recordPerkCost({
    organizationId: String(input.organizationId || ''),
    userId: String(input.userId || ''),
    source: 'referral_reward',
    sourceId: String(input.referralId || ''),
    amount: input.amount,
    amountMeaning: 'dollars',
  }));
}

export function hookDiscountUsed(input: { organizationId: unknown; userId: unknown; jti: unknown; discountPercent: number }): void {
  trackLifetimeValueSafe('discount_token', () => recordPerkCost({
    organizationId: String(input.organizationId || ''),
    userId: String(input.userId || ''),
    source: 'discount_token',
    sourceId: String(input.jti || ''),
    amount: null,
    amountMeaning: 'percent_only',
    discountPercent: input.discountPercent,
    // A used member discount that changed the deal price is already in VGP/netPl.
    alreadyInSaleProfit: true,
  }));
}
