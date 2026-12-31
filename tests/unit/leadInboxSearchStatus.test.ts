import { leadInboxStatusCondition, MY_LEADS_CLOSED_STATUSES } from '../../src/constants/leadStatus';

describe('Lead Inbox search status', () => {
  it('keeps In Finance in the closed browsing bucket', () => {
    expect(MY_LEADS_CLOSED_STATUSES).toContain('In Finance');
    expect(leadInboxStatusCondition({ statusGroup: 'open' })).toEqual({
      $nin: expect.arrayContaining(['In Finance', 'Sold', 'Not a Lead', 'Test Lead']),
    });
  });

  it('lets a name or phone search find In Finance and other sold leads', () => {
    expect(leadInboxStatusCondition({ statusGroup: 'open', searching: true })).toEqual({ $nin: ['Not a Lead', 'Test Lead'] });
    expect(leadInboxStatusCondition({ statusGroup: 'closed', searching: true })).toEqual({ $nin: ['Not a Lead', 'Test Lead'] });
    expect(leadInboxStatusCondition({ searching: true })).toEqual({ $nin: ['Not a Lead', 'Test Lead'] });
  });

  it('still honors an exact status the user picked while searching', () => {
    expect(leadInboxStatusCondition({ status: 'In Finance', statusGroup: 'open', searching: true })).toBe('In Finance');
    expect(leadInboxStatusCondition({ statusGroup: 'Sold', searching: true })).toEqual({
      $in: ['Sold', 'In Finance', 'Online Financing'],
    });
  });
});
