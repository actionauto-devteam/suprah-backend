import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import { buildLeadStatusChanges } from '../src/services/crmLeadStatusChanges.service';

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const bookingOrgId = new mongoose.Types.ObjectId();
const from = new Date('2026-11-30T07:00:00.000Z');
const to = new Date('2026-12-07T06:59:59.999Z');
const inRange = (day: number) => new Date(Date.UTC(2026, 11, day, 18));
const before = new Date('2026-11-20T18:00:00.000Z');
const after = new Date('2026-12-10T18:00:00.000Z');

function lead(name: string, status: string, history: Array<[string, string, Date]>, extra: Record<string, unknown> = {}) {
  return {
    organizationId: orgId,
    firstName: name,
    phone: '+13852019876',
    source: 'Manual Entry',
    status,
    createdAt: new Date('2026-10-01T18:00:00.000Z'),
    statusHistory: history.map(([fromStatus, toStatus, changedAt]) => ({ from: fromStatus, to: toStatus, changedAt })),
    ...extra,
  };
}

describe('Real-DB P99: leads moved to each status in a date range (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    await Lead.collection.insertMany([
      lead('Ana', 'Bought Elsewhere', [['New', 'Contacted', inRange(1)], ['Contacted', 'Bought Elsewhere', inRange(2)]]),
      lead('Ben', 'Bought Elsewhere', [['New', 'Contacted', before], ['Contacted', 'Bought Elsewhere', inRange(3)]]),
      lead('Cam', 'Bought Elsewhere', [['New', 'Bought Elsewhere', inRange(1)], ['Bought Elsewhere', 'Sold', inRange(2)], ['Sold', 'Bought Elsewhere', inRange(4)]]),
      lead('Dee', 'Bought Elsewhere', [['New', 'Bought Elsewhere', before]]),
      lead('Eve', 'Bought Elsewhere', [['New', 'Bought Elsewhere', after]]),
      lead('Fay', 'Contacted', [['New', 'Not a Lead', inRange(2)], ['Not a Lead', 'Contacted', after]]),
      lead('Gus', 'Sold', [['Sold', 'Sold', inRange(3)]]),
      lead('Hal', 'Bought Elsewhere', [['New', 'Bought Elsewhere', inRange(3)]], { source: 'Demo', phone: '+18015550142' }),
      lead('Ivy', 'Bought Elsewhere', [['New', 'Bought Elsewhere', inRange(3)]], { combinedInto: { leadId: new mongoose.Types.ObjectId(), at: inRange(5) } }),
      lead('Jon', 'Not a Lead', [['New', 'Contacted', inRange(2)], ['Contacted', 'Not a Lead', inRange(3)]]),
      lead('Kim', 'Bought Elsewhere', [['New', 'Bought Elsewhere', inRange(2)]], { organizationId: otherOrgId }),
      lead('Lou', 'Contacted', [['New', 'Contacted', from]]),
      lead('Max', 'Lost', [['New', 'Lost', to]]),
      lead('Ned', 'New', []),
      lead('Ola', 'Bought Elsewhere', [['New', 'Bought Elsewhere', inRange(2)]], { source: 'Demo', phone: '+13852019876' }),
    ] as any[]);
  });

  afterAll(async () => {
    await Lead.collection.deleteMany({ organizationId: { $in: [orgId, otherOrgId] } });
  });

  it('counts each lead once per status it was moved to, including leads created before the range', async () => {
    const result = await buildLeadStatusChanges(String(orgId), from, to);

    expect(result.byStatus).toEqual({
      Contacted: 2,
      'Bought Elsewhere': 4,
      Sold: 1,
      Lost: 1,
    });
    expect(result.leads).toBe(6);
  });

  it('only counts moves for the requested dealership', async () => {
    const result = await buildLeadStatusChanges(String(otherOrgId), from, to);
    expect(result).toEqual({ leads: 1, byStatus: { 'Bought Elsewhere': 1 } });
  });

  it('returns nothing for a range with no moves', async () => {
    const result = await buildLeadStatusChanges(String(orgId), new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-31T23:59:59.999Z'));
    expect(result).toEqual({ leads: 0, byStatus: {} });
  });

  it('returns nothing for a bad dealership id', async () => {
    await expect(buildLeadStatusChanges('not-an-id', from, to)).resolves.toEqual({ leads: 0, byStatus: {} });
  });
});

describe('Real-DB P99: booking an appointment counts as a move to Appointment Set (local MongoDB only)', () => {
  const ids: Record<string, mongoose.Types.ObjectId> = {};
  const bookingLead = (name: string, status: string, history: Array<[string, string, Date]>, extra: Record<string, unknown> = {}) => {
    ids[name] = new mongoose.Types.ObjectId();
    const doc: Record<string, unknown> = { ...lead(name, status, history, { organizationId: bookingOrgId, ...extra }), _id: ids[name] };
    if (!history.length) delete doc.statusHistory;
    return doc;
  };
  const booking = (name: string | null, createdAt: Date, extra: Record<string, unknown> = {}) => ({
    organizationId: String(bookingOrgId),
    leadId: name ? ids[name] : null,
    title: `Visit ${name || 'walk-in'}`,
    entryType: 'appointment',
    status: 'scheduled',
    startTime: new Date(createdAt.getTime() + 86_400_000),
    endTime: new Date(createdAt.getTime() + 90_000_000),
    createdAt,
    ...extra,
  });

  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    await Lead.collection.insertMany([
      bookingLead('Pat', 'Appointment Set', []),
      bookingLead('Quinn', 'Sold', [['Appointment Set', 'Sold', inRange(4)]]),
      bookingLead('Rae', 'Appointment Set', [['New', 'Appointment Set', inRange(1)]]),
      bookingLead('Sam', 'Appointment Set', []),
      bookingLead('Tia', 'Contacted', []),
      bookingLead('Uma', 'Not a Lead', []),
      bookingLead('Vic', 'Appointment Set', [], { combinedInto: { leadId: new mongoose.Types.ObjectId(), at: inRange(5) } }),
      bookingLead('Wes', 'Appointment Set', []),
      bookingLead('Xia', 'Appointment Set', [], { source: 'Demo', phone: '+18015550142' }),
      bookingLead('Yan', 'Appointment Set', []),
    ] as any[]);
    await Appointment.collection.insertMany([
      booking('Pat', inRange(2)),
      booking('Quinn', inRange(1)),
      booking('Rae', inRange(2)),
      booking('Sam', before),
      booking('Tia', inRange(2), { entryType: 'task' }),
      booking('Uma', inRange(2)),
      booking('Vic', inRange(2)),
      booking('Wes', inRange(2), { organizationId: String(otherOrgId) }),
      booking('Xia', inRange(2)),
      booking('Yan', inRange(3), { status: 'cancelled' }),
      booking(null, inRange(3)),
    ] as any[]);
  });

  afterAll(async () => {
    await Appointment.collection.deleteMany({ organizationId: { $in: [String(bookingOrgId), String(otherOrgId)] } });
    await Lead.collection.deleteMany({ organizationId: bookingOrgId });
  });

  it('adds leads booked in the range under Appointment Set, once per lead, even with no status history', async () => {
    const result = await buildLeadStatusChanges(String(bookingOrgId), from, to);
    expect(result.byStatus).toEqual({ 'Appointment Set': 4, Sold: 1 });
    expect(result.leads).toBe(4);
  });

  it('leaves out bookings from before the range', async () => {
    const result = await buildLeadStatusChanges(String(bookingOrgId), new Date('2026-11-01T06:00:00.000Z'), new Date('2026-11-30T06:59:59.999Z'));
    expect(result).toEqual({ leads: 1, byStatus: { 'Appointment Set': 1 } });
  });
});
