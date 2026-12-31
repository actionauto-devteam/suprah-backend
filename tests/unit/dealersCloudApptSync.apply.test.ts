import fs from 'fs';
import path from 'path';
import { applySuprahActions, buildImportedWrite, CUSTOMER_MESSAGE_SAFEGUARD } from '../../src/services/dealersCloudApptSync/applySuprah';
import type { ApplySuprahStore } from '../../src/services/dealersCloudApptSync/applySuprah';
import type { SyncAction } from '../../src/services/dealersCloudApptSync/types';

function memoryStore(): ApplySuprahStore & { created: any[]; updated: any[] } {
  const created: any[] = [];
  const updated: any[] = [];
  return {
    created,
    updated,
    async createImportedAppointment(input) {
      created.push(input);
      return { id: `new-${created.length}` };
    },
    async updateAppointmentFromDc(id, input) {
      updated.push({ id, input });
    },
    async linkAppointment() {
      return undefined;
    },
    async markSynced() {
      return undefined;
    },
  };
}

const action: SyncAction = {
  type: 'import_dc',
  reason: 'new',
  dcTaskId: '501',
  dcLeadId: '9001',
  leadId: '507f1f77bcf86cd799439022',
  fields: {
    title: 'Visit',
    startTimeUtc: '2026-12-23T18:00:00.000Z',
    endTimeUtc: '2026-12-23T19:00:00.000Z',
    status: 'scheduled',
    location: 'Lehi',
    description: '',
    salespersonKey: '507f1f77bcf86cd799439011',
  },
};

describe('DealersCloud appointment Suprah apply path', () => {
  test('imports with customerMessagesOff and never uses appointment.service', async () => {
    const store = memoryStore();
    const result = await applySuprahActions([action], store, {
      organizationId: 'org-1',
      actorUserId: '507f1f77bcf86cd799439011',
      leadsByDcId: {
        '9001': { leadId: '507f1f77bcf86cd799439022', dcLeadId: '9001', firstName: 'Pat', lastName: 'Lee' },
      },
      staffByDcAttendeeId: {
        '44': { dcAttendeeId: '44', userId: '507f1f77bcf86cd799439011', name: 'Alex Rep' },
      },
      dcByTaskId: { '501': { customerId: '77', attendeeId: '44', leadId: '9001' } },
    });
    expect(result.imported).toBe(1);
    expect(store.created[0].customerMessagesOff).toBe(true);
    expect(CUSTOMER_MESSAGE_SAFEGUARD.customerMessagesOff).toBe(true);
  });

  test('isolates a failed import and continues', async () => {
    const store = memoryStore();
    store.createImportedAppointment = async () => {
      throw new Error('write failed');
    };
    const result = await applySuprahActions(
      [action, { ...action, dcTaskId: '502' }],
      store,
      {
        organizationId: 'org-1',
        actorUserId: '507f1f77bcf86cd799439011',
        leadsByDcId: {},
        staffByDcAttendeeId: {},
        dcByTaskId: {},
      },
    );
    expect(result.errors).toHaveLength(2);
    expect(result.imported).toBe(0);
  });

  test('apply module does not import appointment messaging services', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/services/dealersCloudApptSync/applySuprah.ts'), 'utf8');
    expect(src).not.toMatch(/from ['"].*appointment\.service|from ['"].*appointmentTexts|from ['"].*communication\.service|sendAutomatedSms|from ['"].*email\.service/);
    const write = buildImportedWrite(action, {
      organizationId: 'org-1',
      actorUserId: '507f1f77bcf86cd799439011',
      leadsByDcId: {},
      staffByDcAttendeeId: {},
      dcByTaskId: {},
    });
    expect(write.customerMessagesOff).toBe(true);
  });
});
