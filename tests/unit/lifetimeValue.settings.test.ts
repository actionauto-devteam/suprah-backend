const findOne = jest.fn();
const findById = jest.fn();

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return { ...actual, connection: { readyState: 1 } };
});

jest.mock('../../src/models/LifetimeValueSettings.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => ({ lean: () => findOne(...args) }) },
}));

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => ({ select: () => ({ lean: () => findById(...args) }) }) },
}));

import { getLifetimeValueSettings, isTrackingEnabled } from '../../src/services/lifetimeValue/settings';

describe('lifetime value settings', () => {
  beforeEach(() => {
    findOne.mockReset();
    findById.mockReset();
  });

  it('defaults tracking to off', async () => {
    findById.mockResolvedValue({ slug: 'lehi' });
    findOne.mockResolvedValue(null);
    const settings = await getLifetimeValueSettings('org1');
    expect(settings.trackingEnabled).toBe(false);
    expect(settings.saleAuthority).toBe('funded');
    expect(await isTrackingEnabled('org1')).toBe(false);
  });

  it('keeps the reviewer demo org off even if a settings row says on', async () => {
    findById.mockResolvedValue({ slug: 'suprah-reviewer-demo' });
    findOne.mockResolvedValue({ trackingEnabled: true, saleAuthority: 'funded', activityRetentionDays: 2555 });
    expect(await isTrackingEnabled('demo')).toBe(false);
  });
});
