/**
 * Urgent tenant and offboarding guards. Models are stand-ins; no database.
 */
import mongoose from 'mongoose';
import { requireOrg } from '../../src/middleware/org.middleware';
import { redactForLog } from '../../src/utils/logRedaction';
import { shiftBoardRoom } from '../../src/utils/socketEmitter';

describe('requireOrg fails closed for staff without a dealership', () => {
  const run = (req: Record<string, unknown>) => {
    const next = jest.fn();
    requireOrg(req as any, {} as any, next);
    return next;
  };

  it('rejects an employee whose organization was removed', () => {
    const next = run({ user: { role: 'employee' }, orgId: undefined, auth: {} });
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });
  });

  it('lets a super admin continue without a dealership', () => {
    const req: any = { user: { role: 'super_admin' }, auth: {} };
    const next = run(req);
    expect(next).toHaveBeenCalledWith();
    expect(req.orgId).toBe('global');
  });

  it('keeps a staff member who still belongs to a dealership', () => {
    const next = run({ user: { role: 'employee' }, orgId: 'org1', auth: { orgId: 'org1' } });
    expect(next).toHaveBeenCalledWith();
  });
});

describe('log redaction covers identity and bank keys', () => {
  it('redacts date of birth, license numbers and bank fields', () => {
    const redacted = redactForLog({
      dob: '1990-01-02',
      dateOfBirth: '1990-01-02',
      driversLicenseNumber: 'D1234567',
      licenseNumber: 'D1234567',
      bankAccount: '123456789',
      routingNumber: '124000054',
      accountNumber: '123456789',
      firstName: 'Pat',
    }) as Record<string, unknown>;

    expect(redacted.dob).toBe('[REDACTED]');
    expect(redacted.dateOfBirth).toBe('[REDACTED]');
    expect(redacted.driversLicenseNumber).toBe('[REDACTED]');
    expect(redacted.licenseNumber).toBe('[REDACTED]');
    expect(redacted.bankAccount).toBe('[REDACTED]');
    expect(redacted.routingNumber).toBe('[REDACTED]');
    expect(redacted.accountNumber).toBe('[REDACTED]');
    expect(redacted.firstName).toBe('Pat');
  });
});

describe('shift board rooms are per dealership', () => {
  it('includes the organization id in the room name', () => {
    expect(shiftBoardRoom('org-a')).toBe('crm:shift-board:org-a');
    expect(shiftBoardRoom('org-a')).not.toBe(shiftBoardRoom('org-b'));
  });
});

describe('Mongoose drops an undefined organization filter', () => {
  it('removes organizationId when the value is undefined', () => {
    const Payment = mongoose.models.UrgentOrgProbe || mongoose.model(
      'UrgentOrgProbe',
      new mongoose.Schema({ organizationId: { type: String, required: true } }),
    );
    const query = Payment.find({ organizationId: undefined });
    query.cast(Payment);
    expect(query.getFilter()).toEqual({});
  });
});
