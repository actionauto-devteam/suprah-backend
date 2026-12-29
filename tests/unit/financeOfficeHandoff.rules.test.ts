import {
  canIssueHandoff,
  dealEligibleForHandoff,
  dealHandoffBlockers,
  emailsMatch,
  HANDOFF_INVITE_TTL_MS,
  maskEmail,
  payloadLeaksFinancing,
} from '../../src/services/financeOfficeHandoff.rules';

const salesperson = { id: 'sales-1', role: 'employee' as const };
const outsider = { id: 'emp-9', role: 'employee' as const };
const deal = {
  stage: 'signed',
  customer: { email: 'Alex@Example.com', firstName: 'Alex', lastName: 'Rivera' },
  vehicle: { vin: '1hgcm82633a004352' },
  salesperson: { id: 'sales-1' },
  financeManager: { id: 'fm-1' },
};

describe('finance-office handoff rules', () => {
  it('uses a 7-day invite lifetime', () => {
    expect(HANDOFF_INVITE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('treats signed, funded, and follow-up from signed as eligible', () => {
    expect(dealEligibleForHandoff({ stage: 'signed' })).toBe(true);
    expect(dealEligibleForHandoff({ stage: 'funded' })).toBe(true);
    expect(dealEligibleForHandoff({ stage: 'follow_up', followUpFromStatus: 'signed' })).toBe(true);
    expect(dealEligibleForHandoff({ stage: 'in_fi' })).toBe(false);
    expect(dealEligibleForHandoff({ stage: 'signed', dead: { at: new Date() } })).toBe(false);
    expect(dealEligibleForHandoff({ stage: 'cancelled' })).toBe(false);
  });

  it('requires a bound buyer email and VIN', () => {
    expect(dealHandoffBlockers(deal)).toEqual([]);
    expect(dealHandoffBlockers({ ...deal, customer: { email: '' } })).toContain('buyer_email_required');
    expect(dealHandoffBlockers({ ...deal, vehicle: { vin: '' } })).toContain('vehicle_vin_required');
  });

  it('lets finance managers, managers, admins, and the deal salesperson invite', () => {
    expect(canIssueHandoff({ id: 'admin-1', role: 'admin' }, { isAdmin: true }, deal)).toBe(true);
    expect(canIssueHandoff({ id: 'mgr-1', role: 'manager' }, { isManager: true }, deal)).toBe(true);
    expect(canIssueHandoff({ id: 'fm-2', role: 'employee' }, { isFm: true }, deal)).toBe(true);
    expect(canIssueHandoff(salesperson, {}, deal)).toBe(true);
    expect(canIssueHandoff({ id: 'fm-1', role: 'employee' }, {}, deal)).toBe(true);
  });

  it('does not let an unrelated employee invite the buyer', () => {
    expect(canIssueHandoff(outsider, { isAdmin: false, isManager: false, isFm: false }, deal)).toBe(false);
  });

  it('matches buyer email exactly and never by a partial value', () => {
    expect(emailsMatch('Alex@Example.com', 'alex@example.com')).toBe(true);
    expect(emailsMatch('alex@example.com', 'alex+shop@example.com')).toBe(false);
    expect(emailsMatch('', 'alex@example.com')).toBe(false);
  });

  it('masks the bound email on the public invite', () => {
    expect(maskEmail('Alex@Example.com')).toBe('a***@example.com');
  });

  it('flags financing fields if they ever appear on a payload', () => {
    expect(payloadLeaksFinancing({ buyer: { email: 'a@b.c' }, vehicle: { vin: '1' } })).toBe(false);
    expect(payloadLeaksFinancing({ selectedLender: { apr: 7.9 } })).toBe(true);
    expect(payloadLeaksFinancing({ deal: { monthlyPayment: 412 } })).toBe(true);
  });
});
