import {
  dealMatchesLead,
  isLinkableLead,
  matchedByOf,
  pickUniqueLeadMatch,
} from '../../src/services/dealDesk/crmLeadLink';
import { toDealDetail } from '../../src/services/dealDesk/serialize';

const seth = {
  _id: '6b209ccdb4b8294e292640c0',
  firstName: 'Seth',
  lastName: 'Hyatt',
  phone: '(801) 555-0148',
  email: 'seth.hyatt@example.com',
  status: 'In Finance',
};

const other = {
  _id: '507f1f77bcf86cd799439099',
  firstName: 'Sam',
  lastName: 'Hyatt',
  phone: '801-555-0199',
  email: 'sam.hyatt@example.com',
  status: 'Contacted',
};

describe('Deal Desk CRM lead matching', () => {
  it('matches a unique phone even when the lead is In Finance', () => {
    const picked = pickUniqueLeadMatch({ phone: '8015550148', email: '' }, [seth, other]);
    expect(picked.reason).toBe('matched');
    expect(String(picked.lead?._id)).toBe(seth._id);
    expect(dealMatchesLead({ phone: '+1 801-555-0148' }, seth)).toBe(true);
  });

  it('matches a unique email when the deal has no usable phone', () => {
    const picked = pickUniqueLeadMatch({ email: 'Seth.Hyatt@example.com' }, [seth, other]);
    expect(picked).toMatchObject({ reason: 'matched', lead: seth });
    expect(matchedByOf({ email: 'seth.hyatt@example.com' }, seth)).toBe('email');
  });

  it('does not link when two live leads share the same phone', () => {
    const twin = { ...other, _id: 'twin', phone: seth.phone };
    expect(pickUniqueLeadMatch({ phone: seth.phone }, [seth, twin]).reason).toBe('ambiguous');
  });

  it('uses email to break a shared-phone tie, and refuses a phone/email conflict', () => {
    const twin = { ...other, _id: 'twin', phone: seth.phone, email: 'other@example.com' };
    expect(pickUniqueLeadMatch({ phone: seth.phone, email: seth.email }, [seth, twin]).lead).toEqual(seth);
    expect(pickUniqueLeadMatch({ phone: seth.phone, email: other.email }, [seth, other]).reason).toBe('conflict');
  });

  it('does not match placeholder contacts, combined leads, Not a Lead, or Test Lead', () => {
    expect(pickUniqueLeadMatch({ phone: '111-111-1111', email: 'none@none.com' }, [seth]).reason).toBe('no_contact');
    expect(isLinkableLead({ ...seth, combinedInto: { leadId: other._id } })).toBe(false);
    expect(pickUniqueLeadMatch({ phone: seth.phone }, [{ ...seth, status: 'Not a Lead' }]).reason).toBe('no_match');
    expect(pickUniqueLeadMatch({ phone: seth.phone }, [{ ...seth, status: 'Test Lead' }]).reason).toBe('no_match');
  });

  it('refuses an email-only match when that lead already has a different phone', () => {
    expect(pickUniqueLeadMatch({ phone: '801-555-0100', email: seth.email }, [seth]).reason).toBe('conflict');
  });

  it('returns the linked lead id as a string so CRM Chat can open', () => {
    const detail = toDealDetail({
      _id: 'deal-217',
      dealNumber: 217,
      stage: 'structured',
      customer: { firstName: 'Aden', lastName: 'Bertola', leadId: { toString: () => seth._id } },
      vehicle: {},
      fourSquare: {},
      documents: [],
    });
    expect(detail.customer.leadId).toBe(seth._id);
  });
});
