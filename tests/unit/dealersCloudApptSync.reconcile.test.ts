import { hashSyncedFields } from '../../src/services/dealersCloudApptSync/hash';
import { reconcileAppointments } from '../../src/services/dealersCloudApptSync/reconcile';
import type {
  DcAppointmentSnapshot,
  LeadLink,
  StaffMapping,
  SuprahAppointmentSnapshot,
  SyncedAppointmentFields,
} from '../../src/services/dealersCloudApptSync/types';

const STAFF: Record<string, StaffMapping> = {
  '44': { dcAttendeeId: '44', userId: '507f1f77bcf86cd799439011', name: 'Alex Rep' },
};

const LEADS: Record<string, LeadLink> = {
  '9001': { leadId: '507f1f77bcf86cd799439022', dcLeadId: '9001', firstName: 'Pat', lastName: 'Lee' },
};

function fields(overrides: Partial<SyncedAppointmentFields> = {}): SyncedAppointmentFields {
  return {
    title: 'Test drive',
    startTimeUtc: '2026-12-23T18:00:00.000Z',
    endTimeUtc: '2026-12-23T19:00:00.000Z',
    status: 'scheduled',
    location: 'Lehi',
    description: 'Bring license',
    salespersonKey: '507f1f77bcf86cd799439011',
    ...overrides,
  };
}

function suprah(overrides: Partial<SuprahAppointmentSnapshot> = {}): SuprahAppointmentSnapshot {
  const nextFields = overrides.fields || fields();
  return {
    id: 'suprah-1',
    leadId: '507f1f77bcf86cd799439022',
    dcLeadId: '9001',
    dcTaskId: '501',
    dcCustomerId: '77',
    dcAttendeeId: '44',
    lastSyncedSuprahHash: hashSyncedFields(nextFields),
    lastSyncedDcHash: hashSyncedFields(nextFields),
    customerMessagesOff: true,
    ...overrides,
    fields: nextFields,
  };
}

function dc(overrides: Partial<DcAppointmentSnapshot> = {}): DcAppointmentSnapshot {
  return {
    taskId: '501',
    leadId: '9001',
    customerId: '77',
    attendeeId: '44',
    attendeeName: 'Alex Rep',
    rawStatusId: '7',
    fields: fields(),
    ...overrides,
  };
}

describe('DealersCloud appointment reconciliation', () => {
  test('Suprah wins when both sides changed', () => {
    const original = fields();
    const result = reconcileAppointments({
      suprah: [suprah({
        fields: fields({ title: 'Suprah title' }),
        lastSyncedSuprahHash: hashSyncedFields(original),
        lastSyncedDcHash: hashSyncedFields(original),
      })],
      dealersCloud: [dc({ fields: fields({ title: 'DC title' }) })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    const update = result.actions.find((action) => action.type === 'update_dc');
    expect(update?.conflict).toBe(true);
    expect(update?.fields?.title).toBe('Suprah title');
    expect(result.actions.some((action) => action.type === 'update_suprah_from_dc')).toBe(false);
  });

  test('applies DC-only changes when Suprah has not diverged', () => {
    const original = fields();
    const result = reconcileAppointments({
      suprah: [suprah({
        fields: original,
        lastSyncedSuprahHash: hashSyncedFields(original),
        lastSyncedDcHash: hashSyncedFields(original),
      })],
      dealersCloud: [dc({ fields: fields({ location: 'Orem' }) })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'update_suprah_from_dc' && action.fields?.location === 'Orem')).toBe(true);
  });

  test('imports a new DC appointment and links the lead', () => {
    const result = reconcileAppointments({
      suprah: [],
      dealersCloud: [dc({ taskId: '777' })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    const imported = result.actions.find((action) => action.type === 'import_dc');
    expect(imported?.leadId).toBe('507f1f77bcf86cd799439022');
    expect(imported?.unmatchedLead).toBe(false);
  });

  test('imports unmatched DC appointments with a warning', () => {
    const result = reconcileAppointments({
      suprah: [],
      dealersCloud: [dc({ taskId: '888', leadId: '4040' })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    const imported = result.actions.find((action) => action.type === 'import_dc');
    expect(imported?.unmatchedLead).toBe(true);
    expect(imported?.leadId).toBeNull();
  });

  test('queues a DC create for a Suprah-only appointment with a DC lead id', () => {
    const result = reconcileAppointments({
      suprah: [suprah({ dcTaskId: null, lastSyncedSuprahHash: null, lastSyncedDcHash: null })],
      dealersCloud: [],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'create_dc')).toBe(true);
  });

  test('queues a DC update when only Suprah changed', () => {
    const original = fields();
    const result = reconcileAppointments({
      suprah: [suprah({
        fields: fields({ description: 'Updated in Suprah' }),
        lastSyncedSuprahHash: hashSyncedFields(original),
        lastSyncedDcHash: hashSyncedFields(original),
      })],
      dealersCloud: [dc({ fields: original })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'update_dc' && action.fields?.description === 'Updated in Suprah')).toBe(true);
  });

  test('skips Suprah creates with no DC lead id or unmapped staff', () => {
    const noLead = reconcileAppointments({
      suprah: [suprah({ dcTaskId: null, dcLeadId: null, leadId: null })],
      dealersCloud: [],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(noLead.actions.some((action) => action.type === 'skip' && /no DealersCloud lead id/.test(action.reason))).toBe(true);

    const noStaff = reconcileAppointments({
      suprah: [suprah({
        dcTaskId: null,
        fields: fields({ salespersonKey: 'unmapped-user' }),
        dcAttendeeId: null,
      })],
      dealersCloud: [],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(noStaff.actions.some((action) => action.type === 'skip' && /staff mapping/.test(action.reason))).toBe(true);
  });

  test('fallback matching links only when lead and start time are unique', () => {
    const result = reconcileAppointments({
      suprah: [suprah({ dcTaskId: null, lastSyncedSuprahHash: null, lastSyncedDcHash: null })],
      dealersCloud: [dc({ taskId: '999' })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'link' && action.dcTaskId === '999')).toBe(true);
    expect(result.actions.some((action) => action.type === 'import_dc')).toBe(false);
    expect(result.actions.some((action) => action.type === 'create_dc')).toBe(false);
  });

  test('does not fallback-match ambiguous duplicates', () => {
    const result = reconcileAppointments({
      suprah: [
        suprah({ id: 'a', dcTaskId: null }),
        suprah({ id: 'b', dcTaskId: null }),
      ],
      dealersCloud: [dc({ taskId: '1' }), dc({ taskId: '2' })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.counts.link).toBe(0);
    expect(result.counts.import_dc).toBe(2);
    expect(result.counts.create_dc).toBe(2);
  });

  test('repeated identical snapshots are noops (idempotent hashes)', () => {
    const current = fields();
    const first = reconcileAppointments({
      suprah: [suprah({ fields: current })],
      dealersCloud: [dc({ fields: current })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    const second = reconcileAppointments({
      suprah: [suprah({ fields: current })],
      dealersCloud: [dc({ fields: current })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(first.actions.every((action) => action.type === 'noop')).toBe(true);
    expect(second.counts).toEqual(first.counts);
    expect(hashSyncedFields(current)).toBe(hashSyncedFields({ ...current, title: 'Test drive' }));
  });

  test('cancellation on Suprah queues a DC cancel and wins a conflict', () => {
    const original = fields();
    const result = reconcileAppointments({
      suprah: [suprah({
        fields: fields({ status: 'cancelled' }),
        lastSyncedSuprahHash: hashSyncedFields(original),
        lastSyncedDcHash: hashSyncedFields(original),
      })],
      dealersCloud: [dc({ fields: fields({ title: 'Still open in DC' }) })],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'cancel_dc' && action.conflict)).toBe(true);
  });

  test('isolates a bad record without dropping the rest', () => {
    const result = reconcileAppointments({
      suprah: [suprah()],
      dealersCloud: [
        dc(),
        dc({
          taskId: 'bad',
          leadId: '9001',
          fields: fields({ startTimeUtc: 'not-a-date' }),
        }),
      ],
      leadsByDcId: LEADS,
      staffByDcAttendeeId: STAFF,
    });
    expect(result.actions.some((action) => action.type === 'error' && action.dcTaskId === 'bad')).toBe(true);
    expect(result.actions.some((action) => action.dcTaskId === '501')).toBe(true);
  });
});
