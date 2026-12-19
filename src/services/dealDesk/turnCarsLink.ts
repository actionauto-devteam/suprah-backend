/**
 * Customer pre-qualified turn-car link.
 *
 * Same pattern as a customer status link: 32-byte token, store only the
 * SHA-256 hash, 30-day expiry, revocable. Public reads never include rate,
 * lender, LTV, or credit fields unless the FM turned those on.
 *
 * On unless DEAL_DESK_TURN_CARS_CUSTOMER_LINK is false.
 * SMS is sent only from the explicit staff text endpoint, never automatically.
 */
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Organization from '../../models/Organization.model';
import Notification from '../../models/Notification.model';
import CrmPushService from '../crmPush.service';
import { ApiError } from '../../utils/ApiError';
import { emitToCrmUser, emitToUser } from '../../utils/socketEmitter';
import logger from '../../utils/logger';
import { turnCarsCustomerLinkEnabled } from './flags';
import { computeTurnCars, type TurnCarOption } from './turnCars';
import { findInventoryUnit } from './inventoryMatcher';
import { logEvent, postSystemMessage } from './queue';
import { decryptPii, encryptPii } from './pii';
import { createStatusToken, hashStatusToken, isStatusToken, STATUS_LINK_OPEN_MS, tokenMatches } from './customerStatus';
import type { Actor, Roles } from './access';

export const TURN_CARS_LINK_TTL_MS = STATUS_LINK_OPEN_MS;
export const TURN_CARS_PUBLIC_BASE = 'https://www.suprah-app.com/cars';
export const TURN_CARS_DISCLAIMER = 'Estimates are subject to final lender approval.';
export const TURN_CARS_TEXT_COOLDOWN_MS = 60_000;
export const TURN_CARS_SHARE_METHODS = ['text', 'copy', 'in_person'] as const;
export type TurnCarsShareMethod = (typeof TURN_CARS_SHARE_METHODS)[number];

export function canCreateTurnCarsLink(
  deal: { salesperson?: { id?: unknown } | null; financeManager?: { id?: unknown } | null },
  actor: { id: string },
  roles: Pick<Roles, 'isFm' | 'isManager' | 'isAdmin'>,
): boolean {
  if (roles.isAdmin || roles.isManager || roles.isFm) return true;
  if (String(deal.financeManager?.id || '') === actor.id) return true;
  return String(deal.salesperson?.id || '') === actor.id;
}

export function canSetTurnCarsLinkCredit(roles: Pick<Roles, 'isFm' | 'isManager' | 'isAdmin'>): boolean {
  return !!(roles.isFm || roles.isManager || roles.isAdmin);
}

export function turnCarsTextBody(firstName: string | null | undefined, dealership: string, url: string): string {
  const first = String(firstName || '').trim() || 'there';
  const dealer = String(dealership || '').trim() || 'the dealership';
  return `Hi ${first}, here are cars you're pre-qualified for at ${dealer}: ${url} Estimates are subject to final lender approval. Reply STOP to opt out.`;
}

export function turnCarsUpdatedTextBody(firstName: string | null | undefined, dealership: string, url: string): string {
  const first = String(firstName || '').trim() || 'there';
  const dealer = String(dealership || '').trim() || 'the dealership';
  return `Hi ${first}, good news — your options at ${dealer} were updated: ${url} Reply STOP to opt out.`;
}

export function mintTurnCarsToken(): string {
  return createStatusToken().token;
}

export function hashTurnCarsToken(token: string): string {
  return hashStatusToken(String(token || ''));
}

export function turnCarsPublicUrl(token: string): string {
  return `${TURN_CARS_PUBLIC_BASE}/${token}`;
}

export function linkIsActive(link: { tokenHash?: string | null; expiresAt?: Date | string | null; revokedAt?: Date | string | null } | null | undefined, now = new Date()): boolean {
  if (!link?.tokenHash) return false;
  if (link.revokedAt) return false;
  if (!link.expiresAt) return false;
  return new Date(link.expiresAt).getTime() > now.getTime();
}

export function publicTurnCarOption(
  option: TurnCarOption,
  flags: { showRates?: boolean; showCreditDetails?: boolean },
): Record<string, unknown> {
  const row: Record<string, unknown> = {
    vehicleId: option.vehicleId,
    photoUrl: option.photoUrl,
    year: option.year,
    make: option.make,
    model: option.model,
    trim: option.trim,
    bodyType: option.bodyType,
    color: option.color || null,
    miles: option.miles,
    price: option.price,
    estimatedPayment: option.paymentWithBackend ?? option.payment,
    estimatedDown: option.downNeeded,
    coSignerRequired: option.coSignerRequired,
  };
  if (flags.showRates) {
    row.rate = option.rate;
    row.termMonths = option.termMonths;
  }
  if (flags.showCreditDetails) {
    row.bestLender = option.bestLender;
    row.ltv = option.ltv;
    row.backendRoom = option.backendRoom;
    row.stips = option.stips;
    row.coSignerReason = option.coSignerReason;
  }
  return row;
}

export async function createTurnCarsLink(
  deal: any,
  actor: Actor,
  body: { showRates?: boolean; showCreditDetails?: boolean } = {},
  opts: { allowCreditToggles?: boolean } = {},
) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  await computeTurnCars(deal, { notify: false });
  const token = mintTurnCarsToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TURN_CARS_LINK_TTL_MS);
  const allowCredit = opts.allowCreditToggles === true;
  const showRates = allowCredit && body.showRates === true;
  const showCreditDetails = allowCredit && body.showCreditDetails === true;
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        turnCarsLink: {
          tokenHash: hashTurnCarsToken(token),
          tokenEncrypted: encryptPii(token),
          createdAt: now,
          expiresAt,
          revokedAt: null,
          createdBy: { id: actor.id, name: actor.name },
          showRates,
          showCreditDetails,
          views: 0,
          firstViewedAt: null,
          lastViewedAt: null,
          shareMethod: deal?.turnCarsLink?.shareMethod || null,
          sharedAt: deal?.turnCarsLink?.sharedAt || null,
          lastTextedAt: deal?.turnCarsLink?.lastTextedAt || null,
        },
      },
    },
  );
  await logEvent(deal, actor, 'turn_cars_link_created', { showRates, showCreditDetails, expiresAt });
  await postSystemMessage(deal, `${actor.name} created a customer cars link.`);
  return {
    url: turnCarsPublicUrl(token),
    expiresAt,
    showRates,
    showCreditDetails,
  };
}

async function activeLinkUrl(deal: any): Promise<string | null> {
  if (!linkIsActive(deal?.turnCarsLink)) return null;
  const encrypted = deal?.turnCarsLink?.tokenEncrypted;
  const token = decryptPii(encrypted);
  return token ? turnCarsPublicUrl(token) : null;
}

export async function ensureTurnCarsLink(
  deal: any,
  actor: Actor,
  body: { showRates?: boolean; showCreditDetails?: boolean } = {},
  opts: { allowCreditToggles?: boolean } = {},
) {
  const fresh: any = await DealDeskDeal.findById(deal._id).select('+turnCarsLink.tokenHash +turnCarsLink.tokenEncrypted');
  const current = fresh || deal;
  const existing = await activeLinkUrl(current);
  if (existing) {
    return {
      url: existing,
      expiresAt: current.turnCarsLink.expiresAt,
      showRates: !!current.turnCarsLink.showRates,
      showCreditDetails: !!current.turnCarsLink.showCreditDetails,
      created: false,
    };
  }
  const created = await createTurnCarsLink(current, actor, body, opts);
  return { ...created, created: true };
}

export async function recordTurnCarsShare(deal: any, actor: Actor, method: TurnCarsShareMethod) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  if (!TURN_CARS_SHARE_METHODS.includes(method)) throw new ApiError(400, 'method must be text, copy, or in_person.');
  if (!deal?.turnCarsLink?.createdAt || deal.turnCarsLink.revokedAt) throw new ApiError(409, 'Create a customer cars link first.');
  const now = new Date();
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { 'turnCarsLink.shareMethod': method, 'turnCarsLink.sharedAt': now } },
  );
  await logEvent(deal, actor, 'turn_cars_link_shared', { method });
  return { method, sharedAt: now };
}

export interface TurnCarsTextDeps {
  isOptedOut(orgId: unknown, phone: string): Promise<boolean>;
  sendSms(input: { orgId: unknown; actor: Actor; toPhone: string; body: string; customerName?: string; leadId?: unknown }): Promise<unknown>;
  dealershipName(orgId: unknown): Promise<string>;
}

async function defaultTextDeps(): Promise<TurnCarsTextDeps> {
  const comm = await import('../communication.service');
  return {
    isOptedOut: (orgId, phone) => comm.isSmsOptedOut(orgId, phone),
    sendSms: (input) =>
      comm.sendSmsFromUser({
        orgId: input.orgId,
        user: { userId: input.actor.id, name: input.actor.name },
        toPhone: input.toPhone,
        body: input.body,
        customerName: input.customerName,
        leadId: input.leadId,
        destinationPolicy: 'manual',
      }),
    dealershipName: async (orgId) => {
      const org: any = await Organization.findById(orgId).select('name').lean();
      return org?.name || 'the dealership';
    },
  };
}

/** Manual staff send only. Never called from Deal Builder, sweeps, or link create. */
export async function sendTurnCarsText(
  deal: any,
  actor: Actor,
  opts: { allowCreditToggles?: boolean; template?: 'default' | 'updated' } = {},
  deps?: TurnCarsTextDeps,
) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  const phone = String(deal?.customer?.phone || '').trim();
  if (!phone) throw new ApiError(400, 'This deal has no customer phone number.');
  const io = deps || (await defaultTextDeps());
  if (await io.isOptedOut(deal.organizationId, phone)) {
    throw new ApiError(409, 'This customer opted out of texts (replied STOP), so the cars link was not sent.');
  }
  const last = deal?.turnCarsLink?.lastTextedAt ? new Date(deal.turnCarsLink.lastTextedAt).getTime() : 0;
  if (last && Date.now() - last < TURN_CARS_TEXT_COOLDOWN_MS) {
    throw new ApiError(429, 'A cars link text was just sent for this deal. Wait a minute and try again.');
  }
  const link = await ensureTurnCarsLink(deal, actor, {}, opts);
  const dealer = await io.dealershipName(deal.organizationId);
  const body =
    opts.template === 'updated'
      ? turnCarsUpdatedTextBody(deal.customer?.firstName, dealer, link.url)
      : turnCarsTextBody(deal.customer?.firstName, dealer, link.url);
  await io.sendSms({
    orgId: deal.organizationId,
    actor,
    toPhone: phone,
    body,
    customerName: [deal.customer?.firstName, deal.customer?.lastName].filter(Boolean).join(' '),
    leadId: deal.customer?.leadId,
  });
  const now = new Date();
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { 'turnCarsLink.lastTextedAt': now, 'turnCarsLink.shareMethod': 'text', 'turnCarsLink.sharedAt': now } },
  );
  await logEvent(deal, actor, 'turn_cars_text_sent', { to: phone.slice(-4) });
  await postSystemMessage(deal, `${actor.name} texted the customer the pre-qualified cars link.`);
  return { sent: true, url: link.url, body, createdLink: link.created };
}

export async function revokeTurnCarsLink(deal: any, actor: Actor) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  if (!deal?.turnCarsLink?.createdAt && !deal?.turnCarsLink?.tokenHash) throw new ApiError(404, 'No customer cars link on this deal.');
  const now = new Date();
  await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'turnCarsLink.revokedAt': now } });
  await logEvent(deal, actor, 'turn_cars_link_revoked', {});
  await postSystemMessage(deal, `${actor.name} revoked the customer cars link.`);
  return { revoked: true, revokedAt: now };
}

async function dealForToken(token: string) {
  if (!isStatusToken(token)) throw new ApiError(404, 'This cars link is not valid.');
  const hash = hashTurnCarsToken(token);
  const deal: any = await DealDeskDeal.findOne({ 'turnCarsLink.tokenHash': hash }).select('+turnCarsLink.tokenHash');
  if (!deal || !linkIsActive(deal.turnCarsLink) || !tokenMatches(token, deal.turnCarsLink?.tokenHash)) {
    throw new ApiError(404, 'This cars link is not valid.');
  }
  return deal;
}

async function recordView(deal: any) {
  const now = new Date();
  const first = deal.turnCarsLink?.firstViewedAt || now;
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $inc: { 'turnCarsLink.views': 1 },
      $set: { 'turnCarsLink.lastViewedAt': now, 'turnCarsLink.firstViewedAt': first },
    },
  );
}

export const PUBLIC_TURN_CAR_SORTS = ['best_fit', 'payment_asc', 'down_asc', 'price_asc', 'miles_asc', 'year_desc'] as const;
export type PublicTurnCarSort = (typeof PUBLIC_TURN_CAR_SORTS)[number];

function csvList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.join(',') : String(value ?? '');
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function truthyFlag(value: unknown): boolean {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function numQuery(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function publicTurnCarFacets(options: TurnCarOption[]) {
  const bodyTypes = [...new Set(options.map((row) => row.bodyType).filter(Boolean) as string[])].sort();
  const makes = [...new Set(options.map((row) => row.make).filter(Boolean) as string[])].sort();
  const payments = options.map((row) => row.payment).filter((n): n is number => n != null && Number.isFinite(n));
  const downs = options.map((row) => row.downNeeded).filter((n): n is number => n != null && Number.isFinite(n));
  return {
    bodyTypes,
    makes,
    minPayment: payments.length ? Math.min(...payments) : null,
    maxPayment: payments.length ? Math.max(...payments) : null,
    minDown: downs.length ? Math.min(...downs) : null,
    maxDown: downs.length ? Math.max(...downs) : null,
  };
}

export function filterPublicTurnCars(options: TurnCarOption[], query: Record<string, unknown> = {}): TurnCarOption[] {
  const q = String(query.q || '')
    .trim()
    .toLowerCase();
  const bodyTypes = csvList(query.bodyType);
  const makes = csvList(query.make);
  const maxPayment = numQuery(query.maxPayment);
  const maxDown = numQuery(query.maxDown);
  const maxMiles = numQuery(query.maxMiles);
  const minYear = numQuery(query.minYear);
  const noCo = truthyFlag(query.noCoSigner);
  return options.filter((option) => {
    if (q) {
      const hay = [option.year, option.make, option.model, option.trim, option.bodyType, option.color]
        .filter((part) => part != null && part !== '')
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (bodyTypes.length && !bodyTypes.includes(String(option.bodyType || '').trim().toLowerCase())) return false;
    if (makes.length && !makes.includes(String(option.make || '').trim().toLowerCase())) return false;
    if (maxPayment != null && (option.payment == null || option.payment > maxPayment)) return false;
    if (maxDown != null && (option.downNeeded == null || option.downNeeded > maxDown)) return false;
    if (maxMiles != null && (option.miles == null || option.miles > maxMiles)) return false;
    if (minYear != null && (option.year == null || option.year < minYear)) return false;
    if (noCo && option.coSignerRequired === true) return false;
    return true;
  });
}

export function sortPublicTurnCars(options: TurnCarOption[], sortRaw: unknown): TurnCarOption[] {
  const sort = PUBLIC_TURN_CAR_SORTS.includes(String(sortRaw) as PublicTurnCarSort) ? (String(sortRaw) as PublicTurnCarSort) : 'best_fit';
  const copy = [...options];
  if (sort === 'payment_asc') return copy.sort((a, b) => (a.payment ?? 1e12) - (b.payment ?? 1e12) || b.fitScore - a.fitScore);
  if (sort === 'down_asc') return copy.sort((a, b) => (a.downNeeded ?? 1e12) - (b.downNeeded ?? 1e12) || (a.payment ?? 1e12) - (b.payment ?? 1e12));
  if (sort === 'price_asc') return copy.sort((a, b) => (a.price ?? 1e12) - (b.price ?? 1e12) || (a.payment ?? 1e12) - (b.payment ?? 1e12));
  if (sort === 'miles_asc') return copy.sort((a, b) => (a.miles ?? 1e12) - (b.miles ?? 1e12) || (a.price ?? 1e12) - (b.price ?? 1e12));
  if (sort === 'year_desc') return copy.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || (a.price ?? 1e12) - (b.price ?? 1e12));
  return copy.sort((a, b) => b.fitScore - a.fitScore || (a.payment ?? 1e12) - (b.payment ?? 1e12));
}

export function queryPublicTurnCars(options: TurnCarOption[], query: Record<string, unknown> = {}) {
  const facets = publicTurnCarFacets(options);
  const filtered = sortPublicTurnCars(filterPublicTurnCars(options, query), query.sort);
  const limit = Math.min(Math.max(Number(query.limit) || 24, 1), 100);
  const page = Math.max(Number(query.page) || 1, 1);
  const start = (page - 1) * limit;
  return {
    cars: filtered.slice(start, start + limit),
    facets: {
      ...facets,
      totalCount: options.length,
      filteredCount: filtered.length,
    },
    page,
    limit,
    totalCount: options.length,
    filteredCount: filtered.length,
  };
}

export async function publicTurnCarsPayload(token: string, query: Record<string, unknown> = {}) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(404, 'This cars link is not valid.');
  const deal = await dealForToken(token);
  await recordView(deal);
  const org: any = await Organization.findById(deal.organizationId).select('name').lean();
  const cache = await computeTurnCars(deal, { notify: false });
  const flags = {
    showRates: deal.turnCarsLink?.showRates === true,
    showCreditDetails: deal.turnCarsLink?.showCreditDetails === true,
  };
  const queried = queryPublicTurnCars(cache?.options || [], query);
  const seen = new Set((deal.turnCarsLink?.lastViewedVehicleIds || []).map((id: unknown) => String(id)));
  const hadPriorView = !!deal.turnCarsLink?.lastViewedAt;
  const cars = queried.cars.map((option) => ({
    ...publicTurnCarOption(option, flags),
    isNew: hadPriorView && !!option.vehicleId && !seen.has(String(option.vehicleId)),
  }));
  const viewedIds = (cache?.options || []).map((option) => option.vehicleId).filter(Boolean);
  await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'turnCarsLink.lastViewedVehicleIds': viewedIds } });
  return {
    dealershipName: org?.name || 'Dealership',
    customerFirstName: deal.customer?.firstName || '',
    disclaimer: TURN_CARS_DISCLAIMER,
    updatedAt: deal.turnCarsLink?.updatedAt || cache?.generatedAt || deal.turnCarsLink?.createdAt || null,
    version: deal.turnCarsLink?.version || 1,
    cars,
    facets: queried.facets,
    page: queried.page,
    limit: queried.limit,
    totalCount: queried.totalCount,
    filteredCount: queried.filteredCount,
  };
}

export function markNewTurnCars<T extends { vehicleId?: string | null }>(
  options: T[],
  lastViewedVehicleIds: unknown,
  lastViewedAt: unknown,
): Array<T & { isNew: boolean }> {
  const seen = new Set((Array.isArray(lastViewedVehicleIds) ? lastViewedVehicleIds : []).map((id) => String(id)));
  const hadPriorView = !!lastViewedAt;
  return options.map((option) => ({
    ...option,
    isNew: hadPriorView && !!option.vehicleId && !seen.has(String(option.vehicleId)),
  }));
}

export async function publicPickTurnCar(token: string, vehicleId: unknown) {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(404, 'This cars link is not valid.');
  const deal = await dealForToken(token);
  const unit = await findInventoryUnit(deal.organizationId, { vehicleId });
  if (!unit) throw new ApiError(404, 'That vehicle is not available.');
  const cache = await computeTurnCars(deal, { notify: false });
  const allowed = (cache?.options || []).some((option) => option.vehicleId && option.vehicleId === unit.vehicleId);
  if (!allowed) throw new ApiError(409, 'That vehicle is not on this list.');

  const beforeVehicle = {
    stockNumber: deal.vehicle?.stockNumber || null,
    vin: deal.vehicle?.vin || null,
  };
  const now = new Date();
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { customerPick: { vehicleId: unit.vehicleId, at: now }, lastActivityAt: now } },
  );

  const ymm = [unit.year, unit.make, unit.model].filter(Boolean).join(' ');
  const customer = deal.customer?.firstName || 'Customer';
  const note = `${customer} likes ${ymm} (stock ${unit.stockNumber || 'n/a'})`;
  await postSystemMessage(deal, note);

  const recipients = [...new Set([deal.salesperson?.id, deal.financeManager?.id].filter(Boolean).map((id) => String(id)))];
  const route = `/crm/deal-desk/${deal._id}?tab=turn-cars`;
  const frontend = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const url = frontend ? `${frontend}${route}` : route;
  await Promise.allSettled(
    recipients.map(async (userId) => {
      try {
        const notification = await Notification.create({
          userId,
          organizationId: String(deal.organizationId),
          type: 'deal_desk_customer_pick',
          category: 'crm',
          title: note,
          message: note,
          metadata: { dealId: String(deal._id), route, vehicleId: unit.vehicleId },
        });
        try { emitToCrmUser(userId, 'crm:notification:new', notification); } catch { /* optional */ }
        try { emitToUser(userId, 'notification:new', notification); } catch { /* optional */ }
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] customer pick notification failed');
      }
      try {
        await CrmPushService.sendToUsers([userId], {
          title: note,
          body: note,
          tag: `deal-customer-pick:${deal._id}:${unit.vehicleId}`,
          data: { url, dealId: String(deal._id) },
        });
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] customer pick push failed');
      }
    }),
  );

  const fresh: any = await DealDeskDeal.findById(deal._id).lean();
  return {
    recorded: true,
    vehicleUnchanged: (fresh?.vehicle?.stockNumber || null) === beforeVehicle.stockNumber && (fresh?.vehicle?.vin || null) === beforeVehicle.vin,
    customerPick: { vehicleId: unit.vehicleId, at: now },
    message: note,
  };
}
