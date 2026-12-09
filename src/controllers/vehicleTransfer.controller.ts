/**
 * Vehicle Transfers API — /api/crm/deal-desk/transfers
 *
 * Anyone in the CRM:   see the line, request a vehicle, cancel their own request.
 * Lot techs (settings): "Up next <location>", Done, put back in line.
 * Managers:            move requests up/down, mark urgent, cancel any, see coaching stats,
 *                      edit settings (locations, lot techs, key sources, targets).
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import CrmUser from '../models/CrmUser.model';
import {
  VehicleTransfer,
  VehicleTransferSettings,
  IVehicleTransferSettings,
  nextTransferNumber,
  DEFAULT_TRANSFER_LOCATIONS,
  DEFAULT_KEY_SOURCES,
  DEFAULT_VEHICLE_LOTS,
  TransferNote,
  TRANSFER_NOTE_KINDS,
} from '../models/VehicleTransfer.model';
import { actorFromRequest, getSettings as getDeskSettings, rolesFor, Actor } from '../services/dealDesk/access';
import { emitTransfers, emitToUser } from '../services/dealDesk/realtime';
import { normalizeVehicleRef, priorityForMove, sortLine, transferStats } from '../services/transfers/logic';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

/* ───────────────────────── context ───────────────────────── */

const settingsCache = new Map<string, { at: number; value: IVehicleTransferSettings; techEmails: Set<string> }>();

async function getTransferSettings(orgId: string): Promise<IVehicleTransferSettings> {
  return (await loadTransferSettings(orgId)).value;
}

/**
 * Settings plus the lot techs' emails. People can reach Suprah with more than one
 * account (a CRM login, or the main app / iPhone app login that is linked by email),
 * so a tech is recognised by account id OR email — otherwise someone picked as a lot
 * tech never saw "Up next" / "Take it".
 */
async function loadTransferSettings(orgId: string) {
  const hit = settingsCache.get(orgId);
  if (hit && Date.now() - hit.at < 10_000) return hit;
  const value = (await VehicleTransferSettings.findOneAndUpdate(
    { organizationId: new Types.ObjectId(orgId) },
    { $setOnInsert: { organizationId: new Types.ObjectId(orgId) } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  )) as IVehicleTransferSettings;
  const ids = (value.techIds || []).map(String).filter((id) => mongoose.isValidObjectId(id));
  const techs: any[] = ids.length ? await CrmUser.find({ _id: { $in: ids }, organizationId: orgId }).select('email').lean() : [];
  const entry = { at: Date.now(), value, techEmails: new Set(techs.map((t) => String(t.email || '').toLowerCase()).filter(Boolean)) };
  settingsCache.set(orgId, entry);
  return entry;
}

const inList = (list: unknown[] | undefined, id: string) => !!list?.some((x) => String(x) === id);

export interface TransferRoles {
  isTech: boolean;
  isManager: boolean;
  isAdmin: boolean;
}

export function transferRolesFor(actor: Actor, settings: IVehicleTransferSettings, deskManager: boolean, techEmails?: Set<string>): TransferRoles {
  const isAdmin = actor.role === 'admin';
  const isManager = isAdmin || deskManager || inList(settings.managerIds, actor.id);
  const email = String(actor.email || '').toLowerCase();
  const isTech = inList(settings.techIds, actor.id) || (!!email && !!techEmails?.has(email));
  return { isTech, isManager, isAdmin };
}

async function context(req: Request) {
  const actor = actorFromRequest(req);
  const [{ value: settings, techEmails }, desk] = await Promise.all([loadTransferSettings(actor.orgId), getDeskSettings(actor.orgId)]);
  const roles = transferRolesFor(actor, settings, rolesFor(actor, desk).isManager, techEmails);
  return { actor, settings, roles };
}

function activeLocations(settings: IVehicleTransferSettings) {
  const list = (settings.locations?.length ? settings.locations : DEFAULT_TRANSFER_LOCATIONS).filter((l) => l.active !== false);
  return list.map((l) => ({ key: l.key, name: l.name }));
}

function settingsDTO(s: IVehicleTransferSettings) {
  return {
    locations: (s.locations?.length ? s.locations : DEFAULT_TRANSFER_LOCATIONS).map((l) => ({ key: l.key, name: l.name, active: l.active !== false })),
    techIds: (s.techIds || []).map(String),
    managerIds: (s.managerIds || []).map(String),
    keySources: s.keySources?.length ? s.keySources : DEFAULT_KEY_SOURCES,
    vehicleLots: s.vehicleLots?.length ? s.vehicleLots : DEFAULT_VEHICLE_LOTS,
    targetWaitMinutes: s.targetWaitMinutes ?? 10,
    targetTransferMinutes: s.targetTransferMinutes ?? 15,
  };
}

export function toTransferDTO(x: any) {
  return {
    id: String(x._id),
    number: x.number,
    vehicleRef: x.vehicleRef,
    refType: x.refType,
    vehicleLabel: x.vehicleLabel || null,
    keySource: x.keySource,
    vehicleLot: x.vehicleLot || null,
    locationKey: x.locationKey,
    locationName: x.locationName,
    notes: x.notes || null,
    urgent: !!x.urgent,
    priority: x.priority,
    status: x.status,
    requestedBy: x.requestedBy ? { id: x.requestedBy.id ? String(x.requestedBy.id) : null, name: x.requestedBy.name } : null,
    tech: x.tech?.id ? { id: String(x.tech.id), name: x.tech.name } : null,
    dealId: x.dealId ? String(x.dealId) : null,
    requestedAt: x.requestedAt,
    startedAt: x.startedAt || null,
    completedAt: x.completedAt || null,
    cancelledAt: x.cancelledAt || null,
    cancelReason: x.cancelReason || null,
  };
}

function broadcast(doc: any, reason: string) {
  emitTransfers(String(doc.organizationId), 'transfer:upsert', { reason, transfer: toTransferDTO(doc) });
}

const hist = (actor: Actor, action: string, note?: string) => ({ at: new Date(), action, actorId: new Types.ObjectId(actor.id), actorName: actor.name, ...(note ? { note } : {}) });

async function loadTransfer(req: Request, orgId: string) {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Request not found');
  const doc = await VehicleTransfer.findOne({ _id: id, organizationId: new Types.ObjectId(orgId) });
  if (!doc) throw new ApiError(404, 'Request not found');
  return doc;
}

/* ───────────────────────── board ───────────────────────── */

export const getBoard = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  const org = new Types.ObjectId(actor.orgId);
  const since = new Date(Date.now() - 12 * 3600_000);
  const [active, recent, notes, noteCounts] = await Promise.all([
    VehicleTransfer.find({ organizationId: org, status: { $in: ['waiting', 'in_progress'] } }).limit(500).lean(),
    VehicleTransfer.find({ organizationId: org, status: { $in: ['done', 'cancelled'] }, updatedAt: { $gte: since } })
      .sort({ updatedAt: -1 })
      .limit(40)
      .lean(),
    TransferNote.find({ organizationId: org, transferId: null }).sort({ pinned: -1, createdAt: -1 }).limit(60).lean(),
    TransferNote.aggregate([{ $match: { organizationId: org, transferId: { $ne: null } } }, { $group: { _id: '$transferId', n: { $sum: 1 } } }]).catch(() => [] as any[]),
  ]);
  ok(res, {
    actor: { id: actor.id, name: actor.name },
    roles,
    settings: settingsDTO(settings),
    locations: activeLocations(settings),
    active: sortLine(active.map(toTransferDTO)),
    recent: recent.map(toTransferDTO),
    notes: (notes as any[]).map(toNoteDTO),
    noteCounts: Object.fromEntries(((noteCounts as any[]) || []).map((c: any) => [String(c._id), c.n])),
    serverTime: new Date().toISOString(),
  });
});

/* ───────────────────────── request ───────────────────────── */

const requestSchema = z.object({
  vehicleRef: z.string().trim().min(3, 'Enter the last 6 of the VIN or the stock #').max(17),
  refType: z.enum(['vin', 'stock']).optional(),
  vehicleLabel: z.string().trim().max(120).optional(),
  keySource: z.string().trim().min(2, 'Where are the keys?').max(80),
  vehicleLot: z.string().trim().max(80).optional(),
  locationKey: z.string().trim().min(1).max(40),
  notes: z.string().trim().max(500).optional(),
  urgent: z.boolean().optional(),
  dealId: z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid deal').optional(),
});

export const createTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  const input = requestSchema.parse(req.body || {});
  const loc = activeLocations(settings).find((l) => l.key === input.locationKey.toLowerCase());
  if (!loc) throw new ApiError(400, 'Pick a location for this vehicle.');
  const { ref, refType } = normalizeVehicleRef(input.vehicleRef, input.refType);
  if (ref.length < 3) throw new ApiError(400, 'Enter the last 6 of the VIN or the stock #');

  // the same car already in line for the same store? don't double-queue it
  const dup = await VehicleTransfer.findOne({ organizationId: actor.orgId, vehicleRef: ref, locationKey: loc.key, status: { $in: ['waiting', 'in_progress'] } }).lean();
  if (dup) throw new ApiError(409, `${ref} is already in line for ${loc.name} (#${(dup as any).number}).`);

  const now = new Date();
  const doc = await VehicleTransfer.create({
    organizationId: new Types.ObjectId(actor.orgId),
    number: await nextTransferNumber(actor.orgId),
    vehicleRef: ref,
    refType,
    vehicleLabel: input.vehicleLabel || undefined,
    keySource: input.keySource,
    vehicleLot: input.vehicleLot || undefined,
    locationKey: loc.key,
    locationName: loc.name,
    notes: input.notes || undefined,
    // only managers can jump the line at request time
    urgent: !!input.urgent && roles.isManager,
    priority: now.getTime(),
    status: 'waiting',
    requestedBy: { id: new Types.ObjectId(actor.id), name: actor.name },
    dealId: input.dealId ? new Types.ObjectId(input.dealId) : undefined,
    requestedAt: now,
    history: [hist(actor, 'requested')],
  });
  broadcast(doc, 'requested');
  ok(res, { transfer: toTransferDTO(doc) }, 'In line', 201);
});

/* ───────────────────────── lot tech ───────────────────────── */

async function assertFree(orgId: string, techId: string) {
  const mine: any = await VehicleTransfer.findOne({ organizationId: orgId, 'tech.id': new Types.ObjectId(techId), status: 'in_progress' }).select('number vehicleRef').lean();
  if (mine) throw new ApiError(409, `Finish #${mine.number} (${mine.vehicleRef}) first.`);
}

function notifyStarted(doc: any) {
  if (doc.requestedBy?.id) {
    emitToUser(String(doc.requestedBy.id), 'transfer:started', {
      transfer: toTransferDTO(doc),
      message: `${doc.tech?.name || 'A lot tech'} is getting ${doc.vehicleRef} for ${doc.locationName}.`,
    });
  }
}

/** "Up next Orem" — take the top of that location's line. */
export const upNext = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  if (!roles.isTech && !roles.isManager) throw new ApiError(403, 'Only lot techs can take the next vehicle. Ask a manager to add you in Transfer settings.');
  const { locationKey } = z.object({ locationKey: z.string().trim().min(1) }).parse(req.body || {});
  const loc = activeLocations(settings).find((l) => l.key === locationKey.toLowerCase());
  if (!loc) throw new ApiError(400, 'Unknown location');
  await assertFree(actor.orgId, actor.id);

  const now = new Date();
  // atomic: two techs pressing at once can't take the same car
  const doc = await VehicleTransfer.findOneAndUpdate(
    { organizationId: new Types.ObjectId(actor.orgId), status: 'waiting', locationKey: loc.key },
    {
      $set: { status: 'in_progress', tech: { id: new Types.ObjectId(actor.id), name: actor.name }, startedAt: now },
      $push: { history: hist(actor, 'started') },
    },
    { sort: { urgent: -1, priority: 1, requestedAt: 1 }, new: true },
  );
  if (!doc) return ok(res, { transfer: null }, `Nothing waiting for ${loc.name}`);
  broadcast(doc, 'started');
  notifyStarted(doc);
  ok(res, { transfer: toTransferDTO(doc) }, `You’re on #${doc.number}`);
});

/** Take a specific request (a tech choosing one, or a manager handing it to a tech). */
export const startTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  const { techId } = z.object({ techId: z.string().optional() }).parse(req.body || {});
  let tech = { id: actor.id, name: actor.name };
  if (techId && techId !== actor.id) {
    if (!roles.isManager) throw new ApiError(403, 'Only managers can hand a transfer to someone else.');
    if (!inList(settings.techIds, techId)) throw new ApiError(400, 'That person isn’t a lot tech. Add them in Transfer settings.');
    const u: any = await CrmUser.findOne({ _id: techId, organizationId: actor.orgId }).select('fullName').lean();
    if (!u) throw new ApiError(400, 'Lot tech not found');
    tech = { id: techId, name: u.fullName };
  } else if (!roles.isTech && !roles.isManager) {
    throw new ApiError(403, 'Only lot techs can start a transfer.');
  }
  const existing = await loadTransfer(req, actor.orgId);
  if (existing.status !== 'waiting') throw new ApiError(409, 'Someone already has this one.');
  await assertFree(actor.orgId, tech.id);
  const by = tech.id === actor.id ? hist(actor, 'started') : hist(actor, 'started', `Handed to ${tech.name}`);
  const doc = await VehicleTransfer.findOneAndUpdate(
    { _id: existing._id, status: 'waiting' },
    { $set: { status: 'in_progress', tech: { id: new Types.ObjectId(tech.id), name: tech.name }, startedAt: new Date() }, $push: { history: by } },
    { new: true },
  );
  if (!doc) throw new ApiError(409, 'Someone already has this one.');
  broadcast(doc, 'started');
  notifyStarted(doc);
  if (tech.id !== actor.id) emitToUser(tech.id, 'transfer:assigned', { transfer: toTransferDTO(doc), from: actor.name });
  ok(res, { transfer: toTransferDTO(doc) }, `#${doc.number} started`);
});

export const completeTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const doc = await loadTransfer(req, actor.orgId);
  if (doc.status !== 'in_progress') throw new ApiError(409, 'This transfer isn’t in progress.');
  if (String(doc.tech?.id) !== actor.id && !roles.isManager) throw new ApiError(403, 'Only the tech on it (or a manager) can mark it done.');
  doc.status = 'done';
  doc.completedAt = new Date();
  doc.history.push(hist(actor, 'done'));
  await doc.save();
  broadcast(doc, 'done');
  if (doc.requestedBy?.id) {
    emitToUser(String(doc.requestedBy.id), 'transfer:done', { transfer: toTransferDTO(doc), message: `${doc.vehicleRef} is at ${doc.locationName}.` });
  }
  ok(res, { transfer: toTransferDTO(doc) }, 'Done');
});

/** Tech can't finish it (no keys, dead battery…) — back to its place in line. */
export const releaseTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const { note } = z.object({ note: z.string().trim().max(300).optional() }).parse(req.body || {});
  const doc = await loadTransfer(req, actor.orgId);
  if (doc.status !== 'in_progress') throw new ApiError(409, 'This transfer isn’t in progress.');
  if (String(doc.tech?.id) !== actor.id && !roles.isManager) throw new ApiError(403, 'Only the tech on it (or a manager) can put it back.');
  doc.status = 'waiting';
  doc.tech = null;
  doc.startedAt = undefined;
  doc.history.push(hist(actor, 'released', note));
  await doc.save();
  broadcast(doc, 'released');
  if (doc.requestedBy?.id) emitToUser(String(doc.requestedBy.id), 'transfer:released', { transfer: toTransferDTO(doc), message: `${doc.vehicleRef} is back in line${note ? ` — ${note}` : ''}.` });
  ok(res, { transfer: toTransferDTO(doc) }, 'Back in line');
});

export const cancelTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const { reason } = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body || {});
  const doc = await loadTransfer(req, actor.orgId);
  if (!['waiting', 'in_progress'].includes(doc.status)) throw new ApiError(409, 'This request is already closed.');
  const mine = String(doc.requestedBy?.id) === actor.id;
  if (!mine && !roles.isManager) throw new ApiError(403, 'Only the person who asked (or a manager) can cancel it.');
  const techId = doc.tech?.id ? String(doc.tech.id) : null;
  doc.status = 'cancelled';
  doc.cancelledAt = new Date();
  doc.cancelReason = reason || undefined;
  doc.history.push(hist(actor, 'cancelled', reason));
  await doc.save();
  broadcast(doc, 'cancelled');
  if (techId && techId !== actor.id) emitToUser(techId, 'transfer:cancelled', { transfer: toTransferDTO(doc), message: `#${doc.number} (${doc.vehicleRef}) was cancelled by ${actor.name}.` });
  ok(res, { transfer: toTransferDTO(doc) }, 'Cancelled');
});

/* ───────────────────────── manager ───────────────────────── */

export const moveTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  if (!roles.isManager) throw new ApiError(403, 'Only managers can change the order.');
  const { direction } = z.object({ direction: z.enum(['up', 'down', 'top', 'bottom']) }).parse(req.body || {});
  const doc = await loadTransfer(req, actor.orgId);
  if (doc.status !== 'waiting') throw new ApiError(409, 'Only waiting requests can be moved.');
  const line = await VehicleTransfer.find({ organizationId: doc.organizationId, status: 'waiting', locationKey: doc.locationKey }).select('status urgent priority requestedAt').lean();
  const next = priorityForMove(line.map((x: any) => ({ id: String(x._id), status: x.status, urgent: x.urgent, priority: x.priority, requestedAt: x.requestedAt })), String(doc._id), direction);
  if (next == null) return ok(res, { transfer: toTransferDTO(doc) }, 'Already there');
  doc.priority = next;
  doc.history.push(hist(actor, 'moved', direction));
  await doc.save();
  broadcast(doc, 'moved');
  ok(res, { transfer: toTransferDTO(doc) }, 'Moved');
});

const patchSchema = z.object({
  urgent: z.boolean().optional(),
  keySource: z.string().trim().min(2).max(80).optional(),
  vehicleLot: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(500).optional(),
  vehicleLabel: z.string().trim().max(120).optional(),
  locationKey: z.string().trim().min(1).max(40).optional(),
});

export const updateTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  const input = patchSchema.parse(req.body || {});
  const doc = await loadTransfer(req, actor.orgId);
  if (!['waiting', 'in_progress'].includes(doc.status)) throw new ApiError(409, 'This request is already closed.');
  const mine = String(doc.requestedBy?.id) === actor.id;
  if (input.urgent !== undefined && !roles.isManager) throw new ApiError(403, 'Only managers can mark a request urgent.');
  if (!mine && !roles.isManager) throw new ApiError(403, 'Only the person who asked (or a manager) can edit it.');
  if (input.urgent !== undefined && input.urgent !== doc.urgent) {
    doc.urgent = input.urgent;
    doc.history.push(hist(actor, 'urgent', input.urgent ? 'on' : 'off'));
  }
  if (input.keySource !== undefined) doc.keySource = input.keySource;
  if (input.vehicleLot !== undefined) doc.vehicleLot = input.vehicleLot || undefined;
  if (input.notes !== undefined) doc.notes = input.notes || undefined;
  if (input.vehicleLabel !== undefined) doc.vehicleLabel = input.vehicleLabel || undefined;
  if (input.locationKey && input.locationKey !== doc.locationKey) {
    if (doc.status !== 'waiting') throw new ApiError(409, 'A tech is already moving it — cancel and re-request to change the location.');
    const loc = activeLocations(settings).find((l) => l.key === input.locationKey!.toLowerCase());
    if (!loc) throw new ApiError(400, 'Unknown location');
    doc.locationKey = loc.key;
    doc.locationName = loc.name;
  }
  if (input.keySource !== undefined || input.vehicleLot !== undefined || input.notes !== undefined || input.vehicleLabel !== undefined || input.locationKey) doc.history.push(hist(actor, 'edited'));
  await doc.save();
  broadcast(doc, 'updated');
  ok(res, { transfer: toTransferDTO(doc) }, 'Updated');
});

export const getTransfer = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await context(req);
  const doc = await loadTransfer(req, actor.orgId);
  ok(res, { transfer: toTransferDTO(doc), history: (doc.history || []).map((h: any) => ({ at: h.at, action: h.action, actorName: h.actorName, note: h.note || null })) });
});

/* ───────────────────────── coaching stats ───────────────────────── */

export const getTransferStats = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings, roles } = await context(req);
  if (!roles.isManager && !roles.isTech) throw new ApiError(403, 'Not allowed');
  const range = ['today', '7d', '30d', '90d'].includes(String(req.query.range)) ? String(req.query.range) : '7d';
  const tz = Number(req.query.tzOffset);
  const now = new Date();
  let from: Date;
  if (range === 'today') {
    // local midnight for the caller (tzOffset = minutes from Date#getTimezoneOffset)
    const off = Number.isFinite(tz) ? tz : 0;
    const local = new Date(now.getTime() - off * 60000);
    local.setUTCHours(0, 0, 0, 0);
    from = new Date(local.getTime() + off * 60000);
  } else {
    from = new Date(now.getTime() - parseInt(range, 10) * 86400_000);
  }
  const location = req.query.location ? String(req.query.location).toLowerCase() : null;
  const docs = await VehicleTransfer.find({
    organizationId: new Types.ObjectId(actor.orgId),
    requestedAt: { $gte: from },
    ...(location ? { locationKey: location } : {}),
  })
    .select('status locationKey requestedAt startedAt completedAt tech')
    .limit(10_000)
    .lean();
  const stats = transferStats(docs as any[], settings.targetTransferMinutes ?? 15);
  // techs only see their own row
  if (!roles.isManager) stats.techs = stats.techs.filter((t) => t.techId === actor.id);
  ok(res, { range, from, ...stats, targetWaitMinutes: settings.targetWaitMinutes ?? 10, targetTransferMinutes: settings.targetTransferMinutes ?? 15 });
});

/* ───────────────────────── settings ───────────────────────── */

const idList = z.array(z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid id')).max(200);
const settingsSchema = z
  .object({
    locations: z
      .array(
        z.object({
          key: z.string().trim().max(40).optional(),
          name: z.string().trim().min(1).max(60),
          active: z.boolean().optional(),
        }),
      )
      .min(1, 'Keep at least one location')
      .max(20)
      .optional(),
    techIds: idList.optional(),
    managerIds: idList.optional(),
    keySources: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
    vehicleLots: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
    targetWaitMinutes: z.number().int().min(1).max(240).optional(),
    targetTransferMinutes: z.number().int().min(1).max(240).optional(),
  })
  .strict();

export const slugLocation = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'location';

export const updateTransferSettings = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  if (!roles.isManager) throw new ApiError(403, 'Only managers can change transfer settings.');
  const input = settingsSchema.parse(req.body || {});
  const set: Record<string, unknown> = {};
  if (input.locations) {
    // keep existing keys stable (open requests point at them); new ones get a slug
    const used = new Set<string>();
    set.locations = input.locations.map((l) => {
      let key = (l.key || slugLocation(l.name)).toLowerCase();
      while (used.has(key)) key = `${key}-2`;
      used.add(key);
      return { key, name: l.name, active: l.active !== false };
    });
    if (!(set.locations as any[]).some((l) => l.active)) throw new ApiError(400, 'Keep at least one location turned on.');
  }
  if (input.techIds) set.techIds = [...new Set(input.techIds)].map((id) => new Types.ObjectId(id));
  if (input.managerIds) {
    if (!roles.isAdmin) throw new ApiError(403, 'Only admins can change who manages the transfer line.');
    set.managerIds = [...new Set(input.managerIds)].map((id) => new Types.ObjectId(id));
  }
  if (input.keySources) set.keySources = [...new Set(input.keySources)];
  if (input.vehicleLots) set.vehicleLots = [...new Set(input.vehicleLots)];
  if (input.targetWaitMinutes) set.targetWaitMinutes = input.targetWaitMinutes;
  if (input.targetTransferMinutes) set.targetTransferMinutes = input.targetTransferMinutes;
  const saved = await VehicleTransferSettings.findOneAndUpdate({ organizationId: new Types.ObjectId(actor.orgId) }, { $set: set }, { new: true, upsert: true });
  settingsCache.delete(actor.orgId);
  emitTransfers(actor.orgId, 'transfer:settings', { settings: settingsDTO(saved as any) });
  ok(res, { settings: settingsDTO(saved as any) }, 'Saved');
});

export const listTransferPeople = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  if (!roles.isManager) throw new ApiError(403, 'Not allowed');
  const people = await CrmUser.find({ organizationId: actor.orgId, isActive: true, isSystem: { $ne: true } })
    .select('fullName email role department')
    .sort({ fullName: 1 })
    .limit(1000)
    .lean();
  ok(res, { people: (people as any[]).map((p) => ({ id: String(p._id), name: p.fullName, email: p.email, role: p.role, department: p.department })) });
});

/* ───────────────────────── notes board ─────────────────────────
 * Anyone in the CRM can leave a note, a message for the lot, or a disclosure
 * (e.g. "Lehi Ranch gate locked after 6", "#58 has a cracked windshield — tell the customer").
 * Notes either sit on the shared board or belong to one transfer.
 * Authors edit/delete their own; managers can pin, edit or delete any.
 */

export function toNoteDTO(n: any) {
  return {
    id: String(n._id),
    transferId: n.transferId ? String(n.transferId) : null,
    kind: n.kind || 'note',
    body: n.body,
    pinned: !!n.pinned,
    locationKey: n.locationKey || null,
    author: n.author ? { id: n.author.id ? String(n.author.id) : null, name: n.author.name } : null,
    createdAt: n.createdAt,
    editedAt: n.editedAt || null,
  };
}

const noteSchema = z.object({
  body: z.string().trim().min(1, 'Write something first').max(2000),
  kind: z.enum(TRANSFER_NOTE_KINDS).optional(),
  transferId: z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid transfer').optional(),
  locationKey: z.string().trim().max(40).optional(),
  pinned: z.boolean().optional(),
});

export const listNotes = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await context(req);
  const transferId = req.query.transferId ? String(req.query.transferId) : null;
  if (transferId && !mongoose.isValidObjectId(transferId)) throw new ApiError(400, 'Invalid transfer');
  const notes = await TransferNote.find({ organizationId: new Types.ObjectId(actor.orgId), transferId: transferId ? new Types.ObjectId(transferId) : null })
    .sort(transferId ? { createdAt: 1 } : { pinned: -1, createdAt: -1 })
    .limit(200)
    .lean();
  ok(res, { notes: (notes as any[]).map(toNoteDTO) });
});

export const createNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const input = noteSchema.parse(req.body || {});
  let transfer: any = null;
  if (input.transferId) {
    transfer = await VehicleTransfer.findOne({ _id: input.transferId, organizationId: actor.orgId }).select('number vehicleRef requestedBy tech').lean();
    if (!transfer) throw new ApiError(404, 'Request not found');
  }
  const note = await TransferNote.create({
    organizationId: new Types.ObjectId(actor.orgId),
    transferId: transfer ? transfer._id : null,
    kind: input.kind || 'note',
    body: input.body,
    pinned: !!input.pinned && roles.isManager && !transfer,
    locationKey: input.locationKey || null,
    author: { id: new Types.ObjectId(actor.id), name: actor.name },
  });
  const dto = toNoteDTO(note);
  emitTransfers(actor.orgId, 'transfer:note', { note: dto });
  // ping the people on that transfer (the rep and the tech), not the author
  if (transfer) {
    const who = new Set([transfer.requestedBy?.id, transfer.tech?.id].filter(Boolean).map(String));
    who.delete(actor.id);
    for (const uid of who) emitToUser(uid, 'transfer:note-for-you', { note: dto, number: transfer.number, vehicleRef: transfer.vehicleRef });
  }
  ok(res, { note: dto }, 'Posted', 201);
});

export const updateNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const input = noteSchema.partial().omit({ transferId: true }).parse(req.body || {});
  const id = String(req.params.noteId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Note not found');
  const note = await TransferNote.findOne({ _id: id, organizationId: actor.orgId });
  if (!note) throw new ApiError(404, 'Note not found');
  const mine = String(note.author?.id) === actor.id;
  if (input.pinned !== undefined) {
    if (!roles.isManager) throw new ApiError(403, 'Only managers can pin notes.');
    note.pinned = input.pinned && !note.transferId;
  }
  if (input.body !== undefined || input.kind !== undefined || input.locationKey !== undefined) {
    if (!mine && !roles.isManager) throw new ApiError(403, 'You can only edit your own notes.');
    if (input.body !== undefined) note.body = input.body;
    if (input.kind !== undefined) note.kind = input.kind;
    if (input.locationKey !== undefined) note.locationKey = input.locationKey || null;
    note.editedAt = new Date();
  }
  await note.save();
  const dto = toNoteDTO(note);
  emitTransfers(actor.orgId, 'transfer:note', { note: dto });
  ok(res, { note: dto }, 'Saved');
});

export const deleteNote = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await context(req);
  const id = String(req.params.noteId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Note not found');
  const note: any = await TransferNote.findOne({ _id: id, organizationId: actor.orgId }).lean();
  if (!note) throw new ApiError(404, 'Note not found');
  if (String(note.author?.id) !== actor.id && !roles.isManager) throw new ApiError(403, 'You can only delete your own notes.');
  await TransferNote.deleteOne({ _id: note._id });
  emitTransfers(actor.orgId, 'transfer:note-removed', { id: String(note._id), transferId: note.transferId ? String(note.transferId) : null });
  ok(res, { id: String(note._id) }, 'Deleted');
});
