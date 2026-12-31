import { recordClientActivityBatch } from '../../src/services/lifetimeValue/activity';

jest.mock('../../src/services/lifetimeValue/settings', () => ({
  isTrackingEnabled: jest.fn(async () => false),
}));

describe('customer activity client contract', () => {
  it('records nothing while tracking is off', async () => {
    const result = await recordClientActivityBatch('org1', 'user1', [{ type: 'shop_view' }]);
    expect(result).toEqual({ recorded: 0, ignored: 0 });
  });
});
