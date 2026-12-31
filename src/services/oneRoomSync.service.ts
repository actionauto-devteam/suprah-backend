import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import Lead from '../models/lead.model';
import Payment from '../models/Payment.model';
import Vehicle from '../models/Vehicle.model';
import { VehicleTransfer } from '../models/VehicleTransfer.model';
import { IOneRoomPrepTask, IOneRoomThread, OneRoomMessage, OneRoomPrepTask, OneRoomThread } from '../models/OneRoom.model';
import { areBackgroundJobsDisabled } from '../config/backgroundJobs';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { oneRoomPeople, OneRoomPerson } from '../utils/oneRoomAccess';
import { notifyUsers } from '../utils/safeNotification';
import { DEAL_STAGES, DealStage, STAGE_LABELS } from './dealDesk/constants';
import {
  ACTIVE_VISIT, appointmentThread, canEditVisit, carsOf, CUSTOMER_PAYMENTS, findThread, idsIn, leadsOf, leadThread, paymentLabel, postUpdate, prepDTO, teamThread, tellRoom, transferText, vehicleName, vehicleRefs,
} from './oneRoom.service';
import { findOpenLeadForContact } from './leadIntake.service';
import { inventoryVehicleForLead } from './leadVehiclePick.service';

/**
 * One Room updates (2026-12-04). Every few seconds this reads appointments,
 * transfers, deals and SuprahPay payments (2026-12-08), and posts what's new in
 * the right customer's chat. It never changes them.
 *
 * Booking an appointment with a vehicle (or adding the vehicle later) makes one
 * prep task. It never orders a transfer, and a finished transfer never marks a
 * vehicle ready: only a lot tech's confirmation does.
 *
 * Safe with several servers: prep tasks and updates are unique in the database.
 */

const HOUR = 3_600_000;
const CHECK_EVERY_MS = 15_000;
/** New appointments handled per check, soonest first; the rest follow in the next one. */
const PER_CHECK = 25;
const LIVE_STAGES = DEAL_STAGES.filter((stage) => !['draft', 'cancelled'].includes(stage));

const stillNeeds = (appointment: any, vehicleId: unknown) => Boolean(appointment) && ACTIVE_VISIT.includes(appointment.status) && carsOf(appointment).includes(String(vehicleId));
const prepAbout = (task: Pick<IOneRoomPrepTask, 'vehicleId' | 'vehicleName' | 'vehicleRefs'>) =>
  ({ type: 'vehicle' as const, id: String(task.vehicleId), label: [task.vehicleName, task.vehicleRefs[0]].filter(Boolean).join(' · ') });

/** These updates return true when they posted something new. */
async function syncAppointments(organizationId: string, roomSince: Date): Promise<boolean> {
  let changed = false;
  const appointments: any[] = await Appointment.find({
    organizationId, entryType: 'appointment', status: { $in: ACTIVE_VISIT }, startTime: { $gte: new Date(Date.now() - 2 * HOUR) },
  }).select('startTime status leadId vehicleId vehicleIds customerBooking createdAt updatedAt').sort({ startTime: 1 }).limit(500).lean();
  const ids = appointments.map((appointment) => appointment._id);
  const [posted, tasks]: any[][] = await Promise.all([
    OneRoomMessage.find({ eventKey: { $in: ids.map((id) => `appointment:${id}`) } }).select('eventKey').lean(),
    OneRoomPrepTask.find({ organizationId, $or: [{ appointmentId: { $in: ids } }, { status: { $ne: 'cancelled' }, startTime: { $gte: new Date(Date.now() - 24 * HOUR) } }] }).lean(),
  ]);
  const known = new Set(posted.map((message) => message.eventKey));
  const taskFor = (appointment: any, vehicleId: string) => tasks.find((task) => String(task.appointmentId) === String(appointment._id) && String(task.vehicleId) === vehicleId);
  const unprepared = (appointment: any) => carsOf(appointment).filter((vehicleId) => (taskFor(appointment, vehicleId)?.status ?? 'cancelled') === 'cancelled');
  const carIds = appointments.flatMap(unprepared);
  const cars: any[] = carIds.length
    ? await Vehicle.find({ _id: { $in: carIds }, organizationId, isDeleted: { $ne: true } }).select('year make modelName trim vin stockNumber').lean()
    : [];
  const carsToPrep = (appointment: any) => cars.filter((car) => unprepared(appointment).includes(String(car._id)));

  const work = appointments.filter((appointment) => !known.has(`appointment:${appointment._id}`) || carsToPrep(appointment).length);
  for (const appointment of work.slice(0, PER_CHECK)) {
    const thread = await appointmentThread(organizationId, appointment);
    if (await postUpdate(organizationId, thread, `appointment:${appointment._id}`, 'Appointment booked', { type: 'appointment', id: String(appointment._id), at: appointment.startTime })) {
      changed = true;
    }
    for (const car of carsToPrep(appointment)) {
      const started = await startPrep(organizationId, thread._id, appointment, car, taskFor(appointment, String(car._id)));
      if (!started) continue;
      changed = true;
      await postUpdate(organizationId, thread, `prep:${started._id}:${Date.now()}`, 'Prep needed', prepAbout(started));
      // Visits booked before One Room was first opened are listed without alerting everyone.
      if (new Date(appointment.updatedAt) < roomSince) continue;
      // Lot techs, managers and admins (Vehicle Transfers' own roles), not everyone who can confirm.
      const techs = (await oneRoomPeople(organizationId)).filter((person) => person.roleFeatures.includes('lot')).map((person) => person.id);
      await notifyUsers(techs, organizationId, 'one_room_prep', 'Vehicle needs prep', `Get the ${started.vehicleName} ready for ${thread.name}'s appointment.`, { route: `/crm/one-room?thread=${thread._id}` });
    }
  }

  // Cancelled appointments, changed cars and moved times.
  const current = new Map(appointments.map((appointment) => [String(appointment._id), appointment]));
  const missing = tasks.filter((task) => task.status !== 'cancelled' && !current.has(String(task.appointmentId))).map((task) => task.appointmentId);
  if (missing.length) {
    const others: any[] = await Appointment.find({ _id: { $in: missing }, organizationId }).select('startTime status vehicleId vehicleIds').lean();
    others.forEach((appointment) => current.set(String(appointment._id), appointment));
  }
  for (const task of tasks.filter((entry) => entry.status !== 'cancelled')) {
    const appointment = current.get(String(task.appointmentId));
    if (['completed', 'no-show'].includes(appointment?.status)) continue;
    if (!stillNeeds(appointment, task.vehicleId)) {
      const cancelled = await OneRoomPrepTask.findOneAndUpdate({ _id: task._id, status: task.status }, { $set: { status: 'cancelled' } }, { new: true }).lean();
      if (!cancelled) continue;
      await postUpdate(organizationId, { _id: task.threadId }, `prep-cancelled:${task._id}:${Date.now()}`, 'Prep no longer needed', prepAbout(task));
      changed = true;
    } else if (new Date(task.startTime).getTime() !== new Date(appointment.startTime).getTime()) {
      await OneRoomPrepTask.updateOne({ _id: task._id }, { $set: { startTime: appointment.startTime } });
      await postUpdate(organizationId, { _id: task.threadId }, `moved:${task._id}:${new Date(appointment.startTime).getTime()}`, 'Appointment moved', { type: 'appointment', id: String(task.appointmentId), at: appointment.startTime });
      changed = true;
    }
  }
  return changed;
}

/** One prep task for this appointment and vehicle, or null when it already has one. */
async function startPrep(organizationId: string, threadId: unknown, appointment: any, car: any, cancelled?: any): Promise<IOneRoomPrepTask | null> {
  if (cancelled) {
    return OneRoomPrepTask.findOneAndUpdate(
      { _id: cancelled._id, status: 'cancelled' },
      { $set: { status: 'needed', startTime: appointment.startTime, threadId }, $unset: { readyAt: 1, readyBy: 1 } },
      { new: true },
    ).lean() as Promise<IOneRoomPrepTask | null>;
  }
  try {
    const task = await OneRoomPrepTask.create({
      organizationId, threadId, appointmentId: appointment._id, vehicleId: car._id, startTime: appointment.startTime, vehicleName: vehicleName(car), vehicleRefs: vehicleRefs(car),
    } as any);
    return (task as any).toObject();
  } catch (error: any) {
    if (error?.code === 11000) return null;
    throw error;
  }
}

async function syncTransfers(organizationId: string): Promise<boolean> {
  let changed = false;
  const transfers: any[] = await VehicleTransfer.find({
    organizationId, $or: [{ status: { $in: ['waiting', 'in_progress'] } }, { completedAt: { $gte: new Date(Date.now() - HOUR) }, status: 'done' }],
  }).select('vehicleRef status locationName').limit(500).lean();
  if (!transfers.length) return changed;
  const tasks: any[] = await OneRoomPrepTask.find({
    organizationId, status: { $ne: 'cancelled' }, startTime: { $gte: new Date(Date.now() - 12 * HOUR) }, vehicleRefs: { $in: transfers.map((transfer) => transfer.vehicleRef) },
  }).lean();
  const matches = tasks.flatMap((task) => transfers.filter((transfer) => task.vehicleRefs.includes(transfer.vehicleRef))
    .map((transfer) => ({ task, transfer, eventKey: `transfer:${transfer._id}:${transfer.status}:${task.threadId}` })));
  const known = new Set((await OneRoomMessage.find({ eventKey: { $in: matches.map((match) => match.eventKey) } }).select('eventKey').lean()).map((message) => message.eventKey));
  for (const { task, transfer, eventKey } of matches.filter((match) => !known.has(match.eventKey))) {
    if (await postUpdate(organizationId, { _id: task.threadId }, eventKey, transferText(transfer), { type: 'transfer', id: String(transfer._id), label: prepAbout(task).label })) changed = true;
  }
  return changed;
}

async function syncDeals(organizationId: string, roomSince: Date): Promise<boolean> {
  let changed = false;
  const since = new Date(Math.max(Date.now() - HOUR, roomSince.getTime()));
  const deals: any[] = await DealDeskDeal.find({ organizationId, stage: { $in: LIVE_STAGES }, stageEnteredAt: { $gte: since }, 'customer.leadId': { $exists: true }, 'duplicateOf.at': null })
    .select('dealNumber stage stageEnteredAt customer.leadId').sort({ stageEnteredAt: 1 }).limit(100).lean();
  const keyOf = (deal: any) => `deal:${deal._id}:${new Date(deal.stageEnteredAt).getTime()}`;
  const known = new Set((await OneRoomMessage.find({ eventKey: { $in: deals.map(keyOf) } }).select('eventKey').lean()).map((message) => message.eventKey));
  for (const deal of deals.filter((entry) => !known.has(keyOf(entry)))) {
    const thread = await leadThread(organizationId, deal.customer?.leadId);
    if (thread && (await postUpdate(organizationId, thread, keyOf(deal), `Deal moved to ${STAGE_LABELS[deal.stage as DealStage]}`, { type: 'deal', id: String(deal._id), label: `Deal #${deal.dealNumber}` }))) changed = true;
  }
  return changed;
}

/* ───────────────────────── payments ───────────────────────── */

const PAYMENT_FIELDS = 'invoiceNumber amount status purpose source inquiryId leadId customerEmail customerPhone createdAt updatedAt paidAt refundedAmount refundedAt disputeStatus disputedAt disputeClosedAt';
const money = (amount: unknown) => Number(amount || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** What happened to a payment since `since`, in order. Each one is posted once. */
export function paymentEvents(payment: any, since: Date): { key: string; body: string; paid?: true }[] {
  const id = `payment:${payment._id}`;
  const after = (at: unknown) => Boolean(at) && new Date(at as Date).getTime() >= since.getTime();
  const events: { key: string; body: string; paid?: true }[] = [];
  // A customer buying an aftermarket product online starts the checkout themselves.
  if (after(payment.createdAt)) events.push({ key: `${id}:requested`, body: payment.source === 'aftermarket' && !payment.inquiryId ? 'Checkout started' : 'Payment requested' });
  if (['succeeded', 'refunded'].includes(payment.status) && after(payment.paidAt)) events.push({ key: `${id}:paid`, body: 'Paid', paid: true });
  // Failed and cancelled payments have no time of their own: the search only finds payments changed lately.
  if (payment.status === 'failed') events.push({ key: `${id}:failed`, body: 'Payment failed' });
  if (payment.status === 'cancelled') events.push({ key: `${id}:cancelled`, body: 'Payment cancelled' });
  if (Number(payment.refundedAmount) > 0 && after(payment.refundedAt)) {
    const body = payment.status === 'refunded' ? 'Refunded in full' : `Partly refunded, ${money(payment.refundedAmount)} so far`;
    events.push({ key: `${id}:refund:${new Date(payment.refundedAt).getTime()}`, body });
  }
  if (payment.disputeStatus && after(payment.disputedAt)) events.push({ key: `${id}:dispute`, body: "Disputed with the customer's bank" });
  if (payment.disputeStatus === 'won' && after(payment.disputeClosedAt)) events.push({ key: `${id}:dispute-won`, body: 'Dispute won: the payment stays' });
  if (payment.disputeStatus === 'lost' && after(payment.disputeClosedAt)) events.push({ key: `${id}:dispute-lost`, body: 'Dispute lost: the money went back to the customer' });
  return events;
}

/** The payment's customer: the lead it was sent from, or their open lead with the same email or phone, like online bookings. */
async function paymentThread(organizationId: string, payment: any): Promise<IOneRoomThread | null> {
  const sentFrom = payment.leadId ? await leadThread(organizationId, payment.leadId) : null;
  if (sentFrom) return sentFrom;
  const lead = await findOpenLeadForContact(organizationId, { email: payment.customerEmail, phone: payment.customerPhone }).catch(() => null);
  return lead ? leadThread(organizationId, lead._id) : null;
}

/**
 * A customer paid. The people with Finance access among those handling them
 * (the lead's salespeople, the deal's Deal Desk people) are told; when none of
 * them has it, everyone in One Room with Finance access is. The bell never
 * shows the amount: it can show on a locked phone.
 */
async function tellPaid(organizationId: string, thread: IOneRoomThread, payment: any) {
  const finance = (await oneRoomPeople(organizationId)).filter((person) => person.finance);
  if (!finance.length) return;
  const leadIds = idsIn(thread, 'lead');
  const [current, sentFrom, deal]: any[] = await Promise.all([
    leadsOf(organizationId, [thread]).then((leads) => leads.get(String(thread._id))),
    payment.leadId ? Lead.findOne({ _id: payment.leadId, organizationId }).select('assignedTo splitRep.userId helperReps.userId').lean() : null,
    leadIds.length
      ? DealDeskDeal.findOne({ organizationId, 'customer.leadId': { $in: leadIds }, stage: { $ne: 'cancelled' }, 'duplicateOf.at': null }).select('salesperson reviewer financeManager createdBy').sort({ createdAt: -1 }).lean()
      : null,
  ]);
  const handling = [
    ...[current, sentFrom].flatMap((lead) => (lead ? [lead.assignedTo, lead.splitRep?.userId, ...(lead.helperReps || []).map((rep: any) => rep.userId)] : [])),
    deal?.salesperson?.id, deal?.reviewer?.id, deal?.financeManager?.id, deal?.createdBy?.id,
  ];
  const named = finance.filter((person) => handling.some((id) => id && [person.id, person.actor.id].includes(String(id))));
  const invoice = payment.invoiceNumber ? `invoice ${payment.invoiceNumber}` : 'an invoice';
  await notifyUsers((named.length ? named : finance).map((person) => person.id), organizationId, 'one_room_payment', 'Payment received', `${thread.name} paid ${invoice}.`, { route: `/crm/one-room?thread=${thread._id}` });
}

/** Payments whose customer has no lead yet are looked for again after a few minutes, not at every check. */
const unmatched = new Map<string, number>();

async function syncPayments(organizationId: string, roomSince: Date): Promise<boolean> {
  let changed = false;
  const since = new Date(Math.max(Date.now() - HOUR, roomSince.getTime()));
  const payments: any[] = await Payment.find({ organizationId, ...CUSTOMER_PAYMENTS, updatedAt: { $gte: since } }).select(PAYMENT_FIELDS).sort({ updatedAt: 1 }).limit(200).lean();
  const events = new Map(payments.map((payment) => [String(payment._id), paymentEvents(payment, since)]));
  const keys = [...events.values()].flat().map((event) => event.key);
  const known = new Set(keys.length ? (await OneRoomMessage.find({ eventKey: { $in: keys } }).select('eventKey').lean()).map((message) => message.eventKey) : []);
  for (const [key, at] of unmatched) if (Date.now() - at > HOUR) unmatched.delete(key);

  let lookups = 0;
  for (const payment of payments) {
    const fresh = (events.get(String(payment._id)) || []).filter((event) => !known.has(event.key));
    const tried = `${payment._id}:${new Date(payment.updatedAt).getTime()}`;
    if (!fresh.length || Date.now() - (unmatched.get(tried) || 0) < 5 * 60_000) continue;
    if ((lookups += 1) > PER_CHECK) break;
    const thread = await paymentThread(organizationId, payment);
    if (!thread) {
      unmatched.set(tried, Date.now());
      continue;
    }
    for (const event of fresh) {
      if (!(await postUpdate(organizationId, thread, event.key, event.body, { type: 'payment', id: String(payment._id), label: paymentLabel(payment) }))) continue;
      changed = true;
      if (event.paid) await tellPaid(organizationId, thread, payment).catch((error) => logger.error({ error, paymentId: String(payment._id) }, '[OneRoom] Not everyone was told about a payment'));
    }
  }
  return changed;
}

/** Posts what's new for one dealership. */
export async function syncOneRoom(organizationId: string) {
  // The database must be able to refuse duplicates before anything is added.
  await Promise.all([OneRoomThread.init(), OneRoomMessage.init(), OneRoomPrepTask.init()]);
  const roomSince = new Date((await teamThread(organizationId)).createdAt);
  const changes = [
    await syncAppointments(organizationId, roomSince),
    await syncTransfers(organizationId),
    await syncDeals(organizationId, roomSince),
    await syncPayments(organizationId, roomSince),
  ];
  if (changes.includes(true)) await tellRoom(organizationId);
}

const lastChecked = new Map<string, number>();

/** Checks a dealership unless it was checked in the last few seconds. A problem is logged, and the next check tries again. */
export async function checkOneRoom(organizationId: string) {
  if (Date.now() - (lastChecked.get(organizationId) || 0) < CHECK_EVERY_MS / 2) return;
  lastChecked.set(organizationId, Date.now());
  await syncOneRoom(organizationId).catch((error) => logger.error({ error, organizationId }, '[OneRoom] Updates could not be posted; trying again shortly'));
}

/* ───────────────────────── actions ───────────────────────── */

/** "Ready for appointment": one confirmation from a lot tech tells the CRM and Deal Desk people on this visit. */
export async function markReady(person: OneRoomPerson, organizationId: string, taskId: string) {
  const task: any = mongoose.isValidObjectId(taskId) ? await OneRoomPrepTask.findOne({ _id: taskId, organizationId }).lean() : null;
  if (!task) throw new ApiError(404, "That vehicle's prep couldn't be found.");
  if (task.status === 'ready') return prepDTO(task);
  const appointment: any = await Appointment.findOne({ _id: task.appointmentId, organizationId }).select('status vehicleId vehicleIds leadId salesperson createdBy').lean();
  if (task.status === 'cancelled' || !stillNeeds(appointment, task.vehicleId)) throw new ApiError(409, 'This appointment was cancelled or its vehicle changed, so it no longer needs prep.');

  const ready: any = await OneRoomPrepTask.findOneAndUpdate(
    { _id: task._id, status: 'needed' },
    { $set: { status: 'ready', readyAt: new Date(), readyBy: { id: person.id, name: person.name } } },
    { new: true },
  ).lean();
  // Someone else confirmed it a moment ago: they already told everyone.
  if (!ready) return prepDTO((await OneRoomPrepTask.findOne({ _id: task._id }).lean()) || task);

  // The lot tech doesn't wait for everyone else to be told.
  const tellEveryone = async () => {
    const thread = await findThread(organizationId, task.threadId);
    await postUpdate(organizationId, thread, `ready:${task._id}:${ready.readyAt.getTime()}`, `Ready for appointment, confirmed by ${person.name}`, prepAbout(task));
    const notify = async () => {
      const people = await readyRecipients(person, organizationId, appointment, idsIn(thread, 'lead'));
      await notifyUsers(people, organizationId, 'one_room_ready', 'Vehicle ready', `The ${task.vehicleName} is ready for ${thread.name}'s appointment.`, { route: `/crm/one-room?thread=${thread._id}` });
    };
    await Promise.all([tellRoom(organizationId), notify()]);
  };
  tellEveryone().catch((error) => logger.error({ error, taskId }, '[OneRoom] Not everyone was told that a vehicle is ready'));
  return prepDTO(ready);
}

/** The CRM people on the visit and the Deal Desk people on the customer's deal; when nobody on it can enter One Room, the people whose role covers that team. */
async function readyRecipients(person: OneRoomPerson, organizationId: string, appointment: any, leadIds: string[]): Promise<string[]> {
  const [everyone, lead, deal]: any[] = await Promise.all([
    oneRoomPeople(organizationId),
    appointment.leadId ? Lead.findOne({ _id: appointment.leadId, organizationId }).select('assignedTo helperReps.userId').lean() : null,
    leadIds.length
      ? DealDeskDeal.findOne({ organizationId, 'customer.leadId': { $in: leadIds }, stage: { $nin: ['funded', 'cancelled'] }, 'duplicateOf.at': null }).select('salesperson reviewer financeManager createdBy').sort({ createdAt: -1 }).lean()
      : null,
  ]);
  const onVisit = [appointment.salesperson?.userId, appointment.createdBy, lead?.assignedTo, ...(lead?.helperReps || []).map((rep: any) => rep.userId)];
  const onDeal = [deal?.salesperson?.id, deal?.reviewer?.id, deal?.financeManager?.id, deal?.createdBy?.id];
  const pick = (feature: 'crm' | 'dealDesk', ids: unknown[]) => {
    const team = (everyone as OneRoomPerson[]).filter((entry) => entry.features.includes(feature));
    const named = team.filter((entry) => ids.some((id) => id && [entry.id, entry.actor.id].includes(String(id))));
    return named.length ? named : team.filter((entry) => entry.roleFeatures.includes(feature));
  };
  return [...new Set([...pick('crm', onVisit), ...pick('dealDesk', onDeal)].map((entry) => entry.id))].filter((id) => id !== person.id);
}

/**
 * Chooses the car for a visit. It changes nothing else on the appointment, and
 * nothing is sent to the customer.
 */
export async function chooseCar(person: OneRoomPerson, organizationId: string, appointmentId: string, vehicleId: unknown) {
  const appointment: any = mongoose.isValidObjectId(appointmentId)
    ? await Appointment.findOne({ _id: appointmentId, organizationId, status: { $in: ACTIVE_VISIT } }).select('createdBy participants customerBooking.isCustomerBooking').lean()
    : null;
  if (!appointment) throw new ApiError(404, "That appointment couldn't be found, or it's already finished.");
  if (!canEditVisit(person, appointment)) throw new ApiError(403, 'Only the people on this appointment can choose its vehicle.');
  const car: any = await inventoryVehicleForLead(organizationId, vehicleId);
  if (!car) throw new ApiError(400, "That vehicle couldn't be found. Pick it from the list.");
  await Appointment.updateOne(
    { _id: appointmentId, organizationId },
    {
      $set: { vehicleId: car._id, vehicleIds: [car._id] },
      $push: { changeHistory: { at: new Date(), byUserId: person.actor.id, byName: person.name, action: 'updated', changes: [{ field: 'vehicle', label: 'Vehicle', to: vehicleName(car) }] } },
    },
  );
  // Asks for prep now instead of at the next check, without making this person wait for it.
  lastChecked.delete(organizationId);
  void checkOneRoom(organizationId);
  return { id: String(car._id), name: vehicleName(car), stock: car.stockNumber || null };
}

/* ───────────────────────── timer ───────────────────────── */

let started = false;
let busy = false;

export function startOneRoomSync() {
  if (started || areBackgroundJobsDisabled()) return;
  started = true;
  const timer = setInterval(async () => {
    if (busy || mongoose.connection.readyState !== 1) return;
    busy = true;
    try {
      // Dealerships where someone has opened One Room.
      for (const organizationId of await OneRoomThread.distinct('organizationId', { keys: 'team' })) {
        await checkOneRoom(String(organizationId));
      }
    } catch (error) {
      logger.error({ error }, '[OneRoom] Updates could not be checked; trying again shortly');
    } finally {
      busy = false;
    }
  }, CHECK_EVERY_MS);
  timer.unref();
}
