import { isSalesmanCreator } from '../../src/services/manualLeadCreate.service';

describe('isSalesmanCreator', () => {
  it('treats a mapped CRM employee as a salesman', () => {
    expect(isSalesmanCreator({ role: 'employee', userId: 'u1' }, { role: 'employee' })).toBe(true);
  });

  it('does not treat managers or admins as salesmen', () => {
    expect(isSalesmanCreator({ role: 'manager', userId: 'u1' }, { role: 'employee', organizationRole: 'manager' })).toBe(false);
    expect(isSalesmanCreator({ role: 'admin', userId: 'u1' }, { role: 'admin', organizationRole: 'admin' })).toBe(false);
    expect(isSalesmanCreator({ role: 'employee', userId: 'u1' }, { role: 'admin' })).toBe(false);
    expect(isSalesmanCreator({ role: 'employee', userId: 'u1' }, { role: 'employee', organizationRole: 'manager' })).toBe(false);
  });

  it('does not auto-assign when the CRM user cannot be mapped to a staff User', () => {
    expect(isSalesmanCreator({ role: 'employee', userId: null }, { role: 'employee' })).toBe(false);
    expect(isSalesmanCreator(null, { role: 'employee' })).toBe(false);
  });
});
