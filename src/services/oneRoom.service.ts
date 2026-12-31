import mongoose from 'mongoose';
import { attachmentViews, removeStoredFiles } from '../controllers/dispatchChannel.controller';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import Appointment from '../models/Appointment.model';
import Customer from '../models/Customer.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import Lead from '../models/lead.model';
import Payment from '../models/Payment.model';
import Vehicle from '../models/Vehicle.model';
import { VehicleTransfer } from '../models/VehicleTransfer.model';
import { IOneRoomAbout, IOneRoomFile, IOneRoomThread, OneRoomMessage, OneRoomPrepTask, OneRoomThread } from '../models/OneRoom.model';
import { ApiError } from '../utils/ApiError';
import { parseClientRequestId } from '../utils/clientRequestId';
import { PAYMENT_PURPOSE_LABELS, PaymentPurpose } from '../utils/paymentPurpose';
import { activeLeadStores, LeadStore, storeForLabel } from '../utils/leadStore';
import logger from '../utils/logger';
import { oneRoomPeople, OneRoomPerson } from '../utils/oneRoomAccess';
import { notifyUsers } from '../utils/safeNotification';
import { emitToUser } from '../utils/socketEmitter';
import { canViewDeal } from './dealDesk/access';
import { DealStage, STAGE_LABELS } from './dealDesk/constants';
import { buildLeadConversation, listEarlierConversations } from './leadConversation.service';
import { findOpenLeadForContact } from './leadIntake.service';
import { UNMAPPED_LEAD_LOCATION_LABEL } from './leadLocation.service';
import { searchWords } from './leadVehiclePick.service';
import { BucketType, storageService } from './storage.service';
import { normalizeVehicleRef } from './transfers/logic';

/**
 * One Room chats (2026-12-04). One chat per customer, plus the team chat.
 * Everyone in One Room shares the chats. What a person sees around them
 * (customer texts and emails, deals, payments) depends on their own features
 * and records.
 */

const HOUR = 3_600_000;
const PAGE = 30;
/** Chats on each page, like the CRM's leads. */
const CHATS = 20;
const TEAM_KEY = 'team';
export const ACTIVE_VISIT = ['scheduled', 'confirmed'];
export const MESSAGE_MAX = 4000;

const distinct = <T>(list: T[]) => [...new Set(list)];
const isDuplicate = (error: any) => error?.code === 11000;
const nameOf = (person: any) => [person?.firstName, person?.lastName].map((part) => String(part || '').trim()).filter(Boolean).join(' ').slice(0, 160) || 'Customer';
export const idsIn = (thread: Pick<IOneRoomThread, 'keys'>, kind: string) => thread.keys.filter((key) => key.startsWith(`${kind}:`)).map((key) => key.slice(kind.length + 1));
const threadIds = (thread: any) => [thread._id, ...(thread.oldIds || [])];

export const vehicleName = (vehicle: any) =>
  [vehicle?.year, vehicle?.make, vehicle?.modelName, vehicle?.trim].map((part) => String(part || '').trim()).filter(Boolean).join(' ') || 'Vehicle';

/** How Vehicle Transfers may name this car: stock #, full VIN or its last 6. */
export const vehicleRefs = (vehicle: any) =>
  distinct([vehicle?.stockNumber, vehicle?.vin, String(vehicle?.vin || '').slice(-6)].map((ref) => normalizeVehicleRef(String(ref || '')).ref).filter((ref) => ref.length >= 3));

export const carsOf = (appointment: any): string[] => distinct([appointment?.vehicleId, ...(appointment?.vehicleIds || [])].filter(Boolean).map(String));

/* ───────────────────────── finding a customer's chat ───────────────────────── */

/**
 * The chat with any of these keys, made if it doesn't exist. When the keys
 * belong to more than one chat, they become one: the older chat keeps
 * everyone's messages.
 */
export async function saveThread(organizationId: string, keys: string[], name: string): Promise<IOneRoomThread> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const [thread, ...others]: any[] = await OneRoomThread.find({ organizationId, keys: { $in: keys } }).sort({ _id: 1 }).lean();
      if (!thread) return (await OneRoomThread.create({ organizationId, keys, name })).toObject();
      for (const other of others) {
        await OneRoomThread.updateOne({ _id: thread._id }, { $addToSet: { oldIds: { $each: threadIds(other) } }, $max: { lastActivityAt: other.lastActivityAt } });
        await OneRoomThread.deleteOne({ _id: other._id });
      }
      const all = distinct([...thread.keys, ...others.flatMap((other) => other.keys), ...keys]);
      if (!others.length && all.length === thread.keys.length && thread.name === name) return thread;
      return (await OneRoomThread.findOneAndUpdate({ _id: thread._id }, { $addToSet: { keys: { $each: all } }, $set: { name } }, { new: true }).lean()) as any;
    } catch (error) {
      // Someone else opened the same customer at the same moment: use theirs.
      if (!isDuplicate(error) || attempt >= 3) throw error;
    }
  }
}

export const teamThread = (organizationId: string) => saveThread(organizationId, [TEAM_KEY], 'Team chat');

const LEAD_FIELDS = 'firstName lastName phone email identityEmailExcluded intakeIdentity customerId customerLink.status combinedInto';

/** The chat for the customer on this lead. The CRM decides which leads are the same customer. */
export async function leadThread(organizationId: string, leadId: unknown): Promise<IOneRoomThread | null> {
  if (!mongoose.isValidObjectId(leadId)) return null;
  const opened: any = await Lead.findOne({ _id: leadId, organizationId }).select(LEAD_FIELDS).lean();
  if (!opened) return null;
  const kept: any = opened.combinedInto?.leadId ? await Lead.findOne({ _id: opened.combinedInto.leadId, organizationId }).select(LEAD_FIELDS).lean() : null;
  const lead = kept || opened;
  // If this lookup fails, the customer's chats join the next time one is opened.
  const earlier = await listEarlierConversations(organizationId, lead).catch(() => ({ leads: [] as { _id: string }[] }));
  const keys = [opened._id, lead._id, ...earlier.leads.map((entry) => entry._id)].map((id) => `lead:${id}`);
  if (lead.customerId && lead.customerLink?.status === 'linked') keys.push(`customer:${lead.customerId}`);
  return saveThread(organizationId, distinct(keys), nameOf(lead));
}

/** The chat for a customer record. */
export async function customerThread(organizationId: string, customerId: unknown): Promise<IOneRoomThread | null> {
  if (!mongoose.isValidObjectId(customerId)) return null;
  const customer: any = await Customer.findOne({ _id: customerId, organizationId }).select('firstName lastName').lean();
  if (!customer) return null;
  const leads: any[] = await Lead.find({ organizationId, customerId, 'customerLink.status': 'linked' }).select('_id').sort({ createdAt: -1 }).limit(50).lean();
  return saveThread(organizationId, [`customer:${customerId}`, ...leads.map((lead) => `lead:${lead._id}`)], nameOf(customer));
}

/** The chat for an appointment's customer. Appointments with no customer use the team chat. */
export async function appointmentThread(organizationId: string, appointment: any): Promise<IOneRoomThread> {
  const booking = appointment.customerBooking;
  let thread = appointment.leadId ? await leadThread(organizationId, appointment.leadId) : null;
  if (!thread && booking?.isCustomerBooking) {
    const lead = await findOpenLeadForContact(organizationId, { phone: booking.phone, email: booking.email }).catch(() => null);
    thread = (lead && (await leadThread(organizationId, lead._id))) || (await saveThread(organizationId, [`appointment:${appointment._id}`], nameOf(booking)));
  }
  return thread || teamThread(organizationId);
}

export async function findThread(organizationId: string, id: unknown): Promise<IOneRoomThread> {
  const thread: any = mongoose.isValidObjectId(id) ? await OneRoomThread.findOne({ organizationId, $or: [{ _id: id }, { oldIds: id }] }).lean() : null;
  if (!thread) throw new ApiError(404, "That conversation couldn't be found.");
  return thread;
}

/* ───────────────────────── lists ───────────────────────── */

/** Something new since this person last read the chat. For chats they never opened: in the last 3 days. */
const isUnread = (thread: any, userId: string) =>
  new Date(thread.lastActivityAt).getTime() > new Date(thread.reads?.[userId] || Math.max(new Date(thread.createdAt).getTime(), Date.now() - 72 * HOUR)).getTime();

/** Closed the same way as in the CRM's leads. */
const isClosed = (lead: any) => LIFECYCLE_TERMINAL_STATUSES.includes(lead?.status);

/** Each chat's lead: the customer's newest open one, or their newest closed one when none is open. */
export async function leadsOf(organizationId: string, threads: any[]): Promise<Map<string, any>> {
  const leads: any[] = await Lead.find({ _id: { $in: threads.flatMap((thread) => idsIn(thread, 'lead')) }, organizationId, 'combinedInto.leadId': { $exists: false } })
    .select('status location vehicleId assignedTo splitRep.userId helperReps.userId').sort({ updatedAt: -1 }).lean();
  // Newest first, open ones before closed ones.
  const order = new Map([...leads.filter((lead) => !isClosed(lead)), ...leads.filter(isClosed)].map((lead, index) => [String(lead._id), { lead, index }]));
  return new Map(threads.map((thread) => {
    const [first] = idsIn(thread, 'lead').flatMap((id) => order.get(id) || []).sort((a, b) => a.index - b.index);
    return [String(thread._id), first?.lead];
  }));
}

/** The dealership's chats with their lead's state and location, newest first. Locations are named like in the CRM's leads. */
async function chatsWithLeads(organizationId: string, filter: Record<string, unknown>, stores: LeadStore[]) {
  const threads = await OneRoomThread.find(filter).select('keys').sort({ lastActivityAt: -1, _id: -1 }).lean();
  const leads = await leadsOf(organizationId, threads);
  return threads.map((thread) => {
    const lead = leads.get(String(thread._id));
    return { id: thread._id, closed: isClosed(lead), location: storeForLabel(stores, lead?.location) || String(lead?.location || '').trim() || UNMAPPED_LEAD_LOCATION_LABEL };
  });
}

/** The dealership's locations and how many chats each one has. */
export async function listLocations(organizationId: string) {
  const stores = await activeLeadStores(organizationId);
  const counts = new Map(stores.map((store) => [store.name, 0]));
  for (const { location } of await chatsWithLeads(organizationId, { organizationId, keys: { $ne: TEAM_KEY } }, stores)) counts.set(location, (counts.get(location) || 0) + 1);
  const unknown = (name: string) => Number(name === UNMAPPED_LEAD_LOCATION_LABEL);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => unknown(a.name) - unknown(b.name) || a.name.localeCompare(b.name));
}

const nameMatches = (text: unknown, fields: string[]) => {
  const words = searchWords(text).map((word) => new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  return words.length ? { $and: words.map((word) => ({ $or: fields.map((field) => ({ [field]: word })) })) } : null;
};

export async function listThreads(person: OneRoomPerson, organizationId: string, options: { search?: unknown; page?: unknown; status?: unknown; location?: unknown }) {
  const search = nameMatches(options.search, ['name']);
  const filter = { organizationId, keys: { $ne: TEAM_KEY }, ...(search || {}) };
  const status = ['open', 'closed'].includes(String(options.status)) ? String(options.status) : null;
  const location = options.location ? String(options.location) : null;
  const [team, chosen] = await Promise.all([
    teamThread(organizationId),
    status || location
      ? activeLeadStores(organizationId)
          .then((stores) => chatsWithLeads(organizationId, filter, stores))
          .then((chats) => chats.filter((chat) => (!status || chat.closed === (status === 'closed')) && (!location || chat.location === location)).map((chat) => chat.id))
      : null,
  ]);
  const total = chosen ? chosen.length : await OneRoomThread.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / CHATS));
  const page = Math.min(Math.max(1, Math.trunc(Number(options.page)) || 1), pages);
  const start = (page - 1) * CHATS;
  const threads: any[] = await OneRoomThread.find(chosen ? { _id: { $in: chosen.slice(start, start + CHATS) } } : filter)
    .sort({ lastActivityAt: -1, _id: -1 }).skip(chosen ? 0 : start).limit(CHATS).lean();
  const soon = new Date(Date.now() - 2 * HOUR);
  const [visits, tasks, leads, leadByChat]: any[] = await Promise.all([
    Appointment.find({ organizationId, leadId: { $in: threads.flatMap((thread) => idsIn(thread, 'lead')) }, startTime: { $gte: soon }, status: { $in: ACTIVE_VISIT } })
      .select('leadId startTime').sort({ startTime: 1 }).limit(500).lean(),
    OneRoomPrepTask.find({ organizationId, threadId: { $in: threads.flatMap(threadIds) }, startTime: { $gte: soon }, status: { $ne: 'cancelled' } }).select('threadId status').lean(),
    // Customers who don't have a chat yet, for people who work with leads.
    search && page === 1 && !status && !location && person.features.includes('crm')
      ? Lead.find({ organizationId, 'combinedInto.leadId': { $exists: false }, ...nameMatches(options.search, ['firstName', 'lastName']) })
          .select('firstName lastName').sort({ updatedAt: -1 }).limit(8).lean()
      : [],
    leadsOf(organizationId, threads),
  ]);
  return {
    team: { id: String(team._id), name: team.name, unread: isUnread(team, person.id) },
    threads: threads.map((thread) => {
      const prep = tasks.filter((task: any) => threadIds(thread).map(String).includes(String(task.threadId)));
      return {
        id: String(thread._id),
        name: thread.name,
        unread: isUnread(thread, person.id),
        closed: isClosed(leadByChat.get(String(thread._id))),
        nextVisit: visits.find((visit: any) => thread.keys.includes(`lead:${visit.leadId}`))?.startTime || null,
        prep: prep.length ? (prep.every((task: any) => task.status === 'ready') ? 'ready' : 'needed') : null,
      };
    }),
    page,
    pages,
    total,
    perPage: CHATS,
    customers: leads.filter((lead: any) => !threads.some((thread) => thread.keys.includes(`lead:${lead._id}`))).map((lead: any) => ({ leadId: String(lead._id), name: nameOf(lead) })),
  };
}

/**
 * What needs this person in the last 30 days: messages that mention them, and
 * the chats of customers they handle in the CRM.
 */
export async function listAttention(person: OneRoomPerson, organizationId: string) {
  const since = new Date(Date.now() - 30 * 24 * HOUR);
  const [messages, recent]: any[][] = await Promise.all([
    OneRoomMessage.find({ organizationId, 'mentions.id': person.id, 'author.id': { $ne: person.id }, createdAt: { $gte: since } }).sort({ _id: -1 }).limit(50).lean(),
    OneRoomThread.find({ organizationId, keys: { $ne: TEAM_KEY }, lastActivityAt: { $gte: since } }).sort({ lastActivityAt: -1 }).limit(300).lean(),
  ]);
  const ids = messages.map((message) => message.threadId);
  const [threads, leads] = await Promise.all([
    ids.length ? OneRoomThread.find({ organizationId, $or: [{ _id: { $in: ids } }, { oldIds: { $in: ids } }] }).lean() : [],
    leadsOf(organizationId, recent),
  ]);

  const mentions = messages.flatMap((message) => {
    const thread = threads.find((entry) => threadIds(entry).map(String).includes(String(message.threadId)));
    if (!thread) return [];
    const read = thread.reads?.[person.id];
    const text = String(message.body || '');
    return [{
      messageId: String(message._id),
      threadId: String(thread._id),
      name: thread.name,
      by: message.author?.name || null,
      text: text.length > 200 ? `${text.slice(0, 200).replace(/\s+\S*$/, '')} (more)` : text,
      at: message.createdAt,
      isNew: !read || new Date(message.createdAt) > new Date(read),
    }];
  });
  const mine = (lead: any) =>
    [lead.assignedTo, lead.splitRep?.userId, ...(lead.helperReps || []).map((rep: any) => rep.userId)].some((id) => id && [person.id, person.actor.id].includes(String(id)));
  const customers = recent
    .filter((thread) => { const lead = leads.get(String(thread._id)); return lead && !isClosed(lead) && mine(lead); })
    .slice(0, 50)
    .map((thread) => ({ threadId: String(thread._id), name: thread.name, at: thread.lastActivityAt, isNew: isUnread(thread, person.id) }));
  // A chat with a new mention counts once.
  const fresh = [...mentions, ...customers].filter((entry) => entry.isNew).map((entry) => entry.threadId);
  return { mentions, customers, count: distinct(fresh).length };
}

/** Cars to prepare for upcoming visits, soonest first. */
export async function listPrep(organizationId: string) {
  const tasks: any[] = await OneRoomPrepTask.find({ organizationId, status: { $ne: 'cancelled' }, startTime: { $gte: new Date(Date.now() - 12 * HOUR) } }).sort({ startTime: 1 }).limit(200).lean();
  const ids = tasks.map((task) => task.threadId);
  const threads: any[] = await OneRoomThread.find({ organizationId, $or: [{ _id: { $in: ids } }, { oldIds: { $in: ids } }] }).select('name oldIds').lean();
  return tasks.map((task) => {
    const thread = threads.find((entry) => threadIds(entry).map(String).includes(String(task.threadId)));
    return { ...prepDTO(task), appointmentAt: task.startTime, vehicle: task.vehicleName, stock: task.vehicleRefs[0] || null, threadId: String(thread?._id || task.threadId), customer: thread?.name || 'Customer' };
  });
}

export const prepDTO = (task: any) => ({ id: String(task._id), status: task.status, readyAt: task.readyAt || null, readyBy: task.readyBy?.name || null });

/* ───────────────────────── what a chat is about ───────────────────────── */

const TRANSFER_TEXT: Record<string, string> = { waiting: 'In line for', in_progress: 'On the way to', done: 'Arrived at' };
export const transferText = (transfer: any) => `${TRANSFER_TEXT[transfer.status] || 'In line for'} ${transfer.locationName}`;

/** The deals this person may see: the Deal Desk feature, then Deal Desk's own rule for each deal. */
async function visibleDeals(person: OneRoomPerson, organizationId: string, filter: Record<string, unknown>) {
  if (!person.features.includes('dealDesk')) return [];
  const deals: any[] = await DealDeskDeal.find({ ...filter, organizationId, 'duplicateOf.at': null })
    .select('dealNumber stage salesperson reviewer financeManager createdBy').sort({ createdAt: -1 }).limit(50).lean();
  return deals.filter((deal) => canViewDeal(person.actor, person.deskRoles, deal));
}

/* ───────────────────────── payments ───────────────────────── */

const FINANCE_ONLY = "Only people with Finance access can see payments. Ask one of your dealership's admins if you need it.";
const money = (amount: unknown) => Number(amount || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** How a payment is named in a chat, e.g. "$500.00 · Deposit to hold a car · INV-202612-0001". */
export const paymentLabel = (payment: any) =>
  [money(payment.amount), PAYMENT_PURPOSE_LABELS[payment.purpose as PaymentPurpose], payment.invoiceNumber].filter(Boolean).join(' · ');

/** Bills Suprah sends to a dealership are never part of One Room. */
export const CUSTOMER_PAYMENTS = { billedTo: { $ne: 'dealership' } };
const PAYMENT_LIST = 'invoiceNumber amount status purpose refundedAmount disputeStatus createdAt paidAt';
const PAYMENT_DETAILS = `${PAYMENT_LIST} description lineItems subtotal taxRate taxAmount refundedAt dueDate disputedAmount disputedAt disputeClosedAt`;

/**
 * The SuprahPay payments of this chat's customer (2026-12-08), for people with
 * Finance access only: requests sent from their leads, payments made with
 * their leads' email, and any payment already posted in this chat.
 */
async function chatPayments(person: OneRoomPerson, organizationId: string, thread: IOneRoomThread, fields: string, only?: string): Promise<any[]> {
  if (!person.finance) return [];
  const leadIds = idsIn(thread, 'lead');
  const [leads, notes]: any[][] = await Promise.all([
    leadIds.length ? Lead.find({ _id: { $in: leadIds }, organizationId }).select('email normalizedEmail identityEmailExcluded').lean() : [],
    OneRoomMessage.find({ organizationId, threadId: { $in: threadIds(thread) }, 'about.type': 'payment' }).select('about').sort({ _id: -1 }).limit(200).lean(),
  ]);
  // An email the CRM doesn't use to tell customers apart (a shared one) isn't used here either.
  const emails = distinct(leads.filter((lead) => !lead.identityEmailExcluded).map((lead) => String(lead.normalizedEmail || lead.email || '').trim().toLowerCase()).filter(Boolean));
  const posted = distinct(notes.map((note) => String(note.about?.id))).filter((id) => mongoose.isValidObjectId(id));
  const ways = [
    ...(leadIds.length ? [{ leadId: { $in: leadIds } }] : []),
    ...(emails.length ? [{ customerEmail: { $in: emails } }] : []),
    ...(posted.length ? [{ _id: { $in: posted } }] : []),
  ];
  if (!ways.length) return [];
  return Payment.find({ organizationId, ...CUSTOMER_PAYMENTS, $or: ways, ...(only ? { _id: only } : {}) }).select(fields).sort({ createdAt: -1 }).limit(50).lean();
}

const paymentDTO = (payment: any) => ({
  id: String(payment._id),
  number: payment.invoiceNumber || null,
  label: paymentLabel(payment),
  purpose: PAYMENT_PURPOSE_LABELS[payment.purpose as PaymentPurpose] || null,
  amount: Number(payment.amount || 0),
  status: String(payment.status),
  refundedAmount: Number(payment.refundedAmount || 0),
  disputeStatus: payment.disputeStatus || null,
  createdAt: payment.createdAt,
  paidAt: payment.paidAt || null,
});

/** One payment to look at in One Room. Sending, cancelling and refunding stay in SuprahPay. */
export async function paymentDetails(person: OneRoomPerson, organizationId: string, thread: IOneRoomThread, paymentId: unknown) {
  if (!person.finance) throw new ApiError(403, FINANCE_ONLY);
  const [payment] = mongoose.isValidObjectId(paymentId) ? await chatPayments(person, organizationId, thread, PAYMENT_DETAILS, String(paymentId)) : [];
  if (!payment) throw new ApiError(404, "That payment couldn't be found in this customer's chat.");
  return {
    ...paymentDTO(payment),
    description: payment.description || '',
    lines: (payment.lineItems || []).map(({ label, kind, quantity, unitPrice, lineTotal }: any) => ({ label, kind, quantity, unitPrice, lineTotal })),
    subtotal: payment.subtotal ?? null,
    taxRate: Number(payment.taxRate || 0),
    taxAmount: Number(payment.taxAmount || 0),
    refundedAt: payment.refundedAt || null,
    dueDate: payment.dueDate || null,
    dispute: payment.disputeStatus
      ? { status: payment.disputeStatus, amount: Number(payment.disputedAmount ?? payment.amount), at: payment.disputedAt || null, closedAt: payment.disputeClosedAt || null }
      : null,
  };
}

/** The same people who can edit an appointment in the CRM: its creator and participants, and any CRM staff for a customer's booking. */
export function canEditVisit(person: OneRoomPerson, appointment: any) {
  const people = [appointment.createdBy, ...(appointment.participants || [])].map(String);
  return person.features.includes('crm') && (Boolean(appointment.customerBooking?.isCustomerBooking) || people.includes(person.actor.id) || people.includes(person.id));
}

export async function threadDetails(person: OneRoomPerson, organizationId: string, thread: IOneRoomThread) {
  const leadIds = idsIn(thread, 'lead');
  const appointmentIds = idsIn(thread, 'appointment');
  const isCrm = person.features.includes('crm');
  const [appointments, deals, leads, payments]: any[] = await Promise.all([
    leadIds.length || appointmentIds.length
      ? Appointment.find({ organizationId, $or: [{ leadId: { $in: leadIds } }, { _id: { $in: appointmentIds } }], startTime: { $gte: new Date(Date.now() - 24 * HOUR) }, status: { $ne: 'cancelled' } })
          .select('startTime status location salesperson vehicleId vehicleIds createdBy participants customerBooking.isCustomerBooking').sort({ startTime: 1 }).limit(50).lean()
      : [],
    leadIds.length ? visibleDeals(person, organizationId, { 'customer.leadId': { $in: leadIds }, stage: { $ne: 'cancelled' } }) : [],
    leadsOf(organizationId, [thread]),
    chatPayments(person, organizationId, thread, PAYMENT_LIST),
  ]);
  const lead = leads.get(String(thread._id));
  const wanted = isCrm && lead?.vehicleId ? String(lead.vehicleId) : null;
  const carIds = distinct([...appointments.flatMap(carsOf), ...(wanted ? [wanted] : [])]);
  const [cars, tasks]: any[][] = await Promise.all([
    carIds.length ? Vehicle.find({ _id: { $in: carIds }, organizationId }).select('year make modelName trim vin stockNumber').lean() : Promise.resolve([]),
    OneRoomPrepTask.find({ organizationId, appointmentId: { $in: appointments.map((entry: any) => entry._id) }, status: { $ne: 'cancelled' } }).lean(),
  ]);
  const transfers: any[] = cars.length
    ? await VehicleTransfer.find({
        organizationId,
        vehicleRef: { $in: cars.flatMap(vehicleRefs) },
        $or: [{ status: { $in: ['waiting', 'in_progress'] } }, { status: 'done', completedAt: { $gte: new Date(Date.now() - 7 * 24 * HOUR) } }],
      }).sort({ requestedAt: -1 }).limit(50).lean()
    : [];

  const carDTO = (id: string) => {
    const car = cars.find((entry) => String(entry._id) === id);
    return car ? { id, name: vehicleName(car), stock: car.stockNumber || null } : null;
  };
  const visits = appointments.map((appointment: any) => ({
    id: String(appointment._id),
    startTime: appointment.startTime as Date,
    status: appointment.status as string,
    location: appointment.location || null,
    salesperson: appointment.salesperson?.name || null,
    canChooseCar: ACTIVE_VISIT.includes(appointment.status) && canEditVisit(person, appointment),
    cars: carsOf(appointment).flatMap((id) => {
      const car = carDTO(id);
      if (!car) return [];
      const task = tasks.find((entry) => String(entry.appointmentId) === String(appointment._id) && String(entry.vehicleId) === id);
      const transfer = transfers.find((entry) => vehicleRefs(cars.find((item) => String(item._id) === id)).includes(entry.vehicleRef));
      return [{ ...car, prep: task ? prepDTO(task) : null, transfer: transfer ? { id: String(transfer._id), text: transferText(transfer) } : null }];
    }),
  }));
  return {
    id: String(thread._id),
    name: thread.name,
    team: thread.keys.includes(TEAM_KEY),
    /** For the CRM link and starting a deal. */
    leadId: lead && (isCrm || person.features.includes('dealDesk')) ? String(lead._id) : null,
    /** The lead's status when it's closed in the CRM. The chat is then locked. */
    closed: isClosed(lead) ? String(lead.status) : null,
    canReadCustomerMessages: isCrm && Boolean(lead),
    suggestedCar: wanted ? carDTO(wanted) : null,
    visits,
    deals: deals.map((deal: any) => ({ id: String(deal._id), number: deal.dealNumber, stage: STAGE_LABELS[deal.stage as DealStage] || deal.stage })),
    /** Empty for people without Finance access. */
    payments: (payments as any[]).map(paymentDTO),
  };
}

/** The visits, cars, transfers, deals and payments a message in this chat can be about. */
export function subjectsOf(details: Awaited<ReturnType<typeof threadDetails>>): IOneRoomAbout[] {
  const subjects: IOneRoomAbout[] = [
    ...details.visits.map((visit: any) => ({ type: 'appointment' as const, id: visit.id, at: visit.startTime })),
    ...details.visits.flatMap((visit: any) => visit.cars).flatMap((car: any) => [
      { type: 'vehicle' as const, id: car.id, label: [car.name, car.stock].filter(Boolean).join(' · ') },
      ...(car.transfer ? [{ type: 'transfer' as const, id: car.transfer.id, label: `${car.name}: ${car.transfer.text}` }] : []),
    ]),
    ...details.deals.map((deal: any) => ({ type: 'deal' as const, id: deal.id, label: `Deal #${deal.number}` })),
    ...details.payments.map((payment) => ({ type: 'payment' as const, id: payment.id, label: payment.label })),
  ];
  return subjects.filter((subject, index) => subjects.findIndex((other) => other.type === subject.type && other.id === subject.id) === index);
}

/* ───────────────────────── messages ───────────────────────── */

/** Tells everyone in One Room that something changed. No content: each person's page reads it again with their own access. */
export async function tellRoom(organizationId: string) {
  for (const person of await oneRoomPeople(organizationId)) emitToUser(person.id, 'one_room:changed', {});
}

const messageDTO = async (message: any, hideAbout = false) => ({
  id: String(message._id),
  author: message.author?.id ? { id: String(message.author.id), name: message.author.name } : null,
  body: message.body,
  attachments: await attachmentViews(message.attachments),
  mentions: (message.mentions || []).map((mention: any) => mention.name),
  about: message.about && !hideAbout ? message.about : null,
  at: message.createdAt,
});

export async function listMessages(person: OneRoomPerson, organizationId: string, thread: IOneRoomThread, before?: unknown) {
  if (before && !mongoose.isValidObjectId(before)) throw new ApiError(400, 'Refresh the page and try again.');
  const rows: any[] = await OneRoomMessage.find({ organizationId, threadId: { $in: threadIds(thread) }, ...(before ? { _id: { $lt: before } } : {}) }).sort({ _id: -1 }).limit(PAGE + 1).lean();
  const page = rows.slice(0, PAGE);
  const dealIds = page.filter((message) => message.about?.type === 'deal').map((message) => message.about.id);
  const deals = dealIds.length ? (await visibleDeals(person, organizationId, { _id: { $in: dealIds } })).map((deal) => String(deal._id)) : [];
  // Deals only for people who can see that deal; payments only for people with Finance access.
  const hidden = (message: any) => (message.about?.type === 'deal' && !deals.includes(message.about.id)) || (message.about?.type === 'payment' && !person.finance);
  const shown = page.filter((message) => message.author?.id || !hidden(message)).reverse();
  return {
    messages: await Promise.all(shown.map((message) => messageDTO(message, hidden(message)))),
    before: rows.length > PAGE ? String(page[page.length - 1]._id) : null,
  };
}

/** Keeps all of the files, or none of them. */
async function storeFiles(files: Express.Multer.File[]): Promise<IOneRoomFile[]> {
  const results = await Promise.allSettled(
    files.map(async (file) => ({
      fileKey: await storageService.upload(file, 'one-room-attachments', BucketType.PRIVATE, { allowLocalFallback: false }),
      originalName: file.originalname.slice(-255),
      mimeType: file.mimetype,
      size: file.size,
    })),
  );
  const stored = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  if (stored.length === files.length) return stored;
  await removeStoredFiles(stored);
  logger.error({ errors: results.flatMap((result) => (result.status === 'rejected' ? [String(result.reason)] : [])) }, '[OneRoom] Files could not be stored');
  throw new ApiError(500, "Your files couldn't be sent right now. Please try again in a moment.");
}

export async function postMessage(person: OneRoomPerson, organizationId: string, thread: IOneRoomThread, input: any, files: Express.Multer.File[] = []) {
  const body = typeof input?.body === 'string' ? input.body.trim() : '';
  if (!body && !files.length) throw new ApiError(400, 'Write a message or add a file first.');
  if (body.length > MESSAGE_MAX) throw new ApiError(400, `Messages can be up to ${MESSAGE_MAX} characters.`);
  if (isClosed((await leadsOf(organizationId, [thread])).get(String(thread._id)))) {
    throw new ApiError(409, "This customer's lead is closed, so this chat is locked. It opens again when the lead is reopened in the CRM.");
  }

  let about: IOneRoomAbout | undefined;
  if (input?.about) {
    about = subjectsOf(await threadDetails(person, organizationId, thread)).find((subject) => subject.type === input.about.type && subject.id === input.about.id);
    if (!about) throw new ApiError(400, 'What this message is about has changed. Pick it again.');
  }
  // Only people who can enter One Room now can be mentioned.
  const wanted = Array.isArray(input?.mentions) ? input.mentions.slice(0, 50).map(String) : [];
  const mentioned = wanted.length ? (await oneRoomPeople(organizationId)).filter((entry) => wanted.includes(entry.id)) : [];

  const sendId = parseClientRequestId(input?.sendId);
  const eventKey = sendId ? `message:${person.id}:${sendId}` : undefined;
  const attachments = await storeFiles(files);
  let message: any;
  try {
    message = await OneRoomMessage.create({
      organizationId,
      threadId: thread._id,
      author: { id: person.id, name: person.name },
      body,
      attachments,
      about,
      mentions: mentioned.map(({ id, name }) => ({ id, name })),
      eventKey,
    });
  } catch (error) {
    await removeStoredFiles(attachments);
    // Sent again after a lost connection: it's already in the chat.
    const sent = isDuplicate(error) ? await OneRoomMessage.findOne({ organizationId, eventKey }).lean() : null;
    if (!sent) throw error;
    return messageDTO(sent);
  }

  // The sender doesn't wait for everyone else to be told.
  const tellEveryone = async () => {
    await OneRoomThread.updateOne({ _id: thread._id }, { $max: { lastActivityAt: message.createdAt }, $set: { [`reads.${person.id}`]: message.createdAt } });
    const others = mentioned.filter((entry) => entry.id !== person.id).map((entry) => entry.id);
    await Promise.all([
      tellRoom(organizationId),
      // The message itself stays in One Room: notifications can show on a locked phone.
      others.length && notifyUsers(others, organizationId, 'one_room_mention', 'You were mentioned', `${person.name} mentioned you in One Room: ${thread.name}.`, { route: `/crm/one-room?thread=${thread._id}&message=${message._id}` }),
    ]);
  };
  tellEveryone().catch((error) => logger.error({ error, threadId: String(thread._id) }, '[OneRoom] Not everyone was told about a message'));
  return messageDTO(message.toObject());
}

/** An automatic update. Posting the same one again does nothing. */
export async function postUpdate(organizationId: string, thread: Pick<IOneRoomThread, '_id'>, eventKey: string, body: string, about: IOneRoomAbout): Promise<boolean> {
  try {
    const message = await OneRoomMessage.create({ organizationId, threadId: thread._id, eventKey, body, about });
    // Deal and payment updates don't mark a chat unread: not everyone may see them.
    if (!['deal', 'payment'].includes(about.type)) await OneRoomThread.updateOne({ $or: [{ _id: thread._id }, { oldIds: thread._id }] }, { $max: { lastActivityAt: message.createdAt } });
    return true;
  } catch (error) {
    if (isDuplicate(error)) return false;
    throw error;
  }
}

export async function markRead(person: OneRoomPerson, thread: IOneRoomThread) {
  await OneRoomThread.updateOne({ _id: thread._id }, { $set: { [`reads.${person.id}`]: new Date() } }, { timestamps: false });
}

/** The customer's texts and emails, to read only. Replies are sent from the CRM. */
export async function customerMessages(organizationId: string, leadId: string, before?: string) {
  const conversation = await buildLeadConversation(organizationId, leadId, { before, limit: 40 });
  if (conversation.unavailableSources?.length) logger.warn({ leadId, sources: conversation.unavailableSources }, '[OneRoom] Some customer messages could not be loaded');
  return {
    messages: conversation.items
      .filter((item) => item.kind === 'message')
      .map((item) => ({ id: item.id, channel: item.channel, fromCustomer: item.direction === 'inbound', author: item.author.name, subject: item.subject || null, body: item.body, at: item.occurredAt, status: item.status?.label || null })),
    before: conversation.nextCursor,
    incomplete: Boolean(conversation.unavailableSources?.length),
  };
}
