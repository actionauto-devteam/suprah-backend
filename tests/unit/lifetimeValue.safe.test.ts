import { trackLifetimeValueSafe } from '../../src/services/lifetimeValue/safe';

describe('lifetime value safe tracking', () => {
  it('swallows tracking failures so core flows keep running', async () => {
    expect(() => {
      trackLifetimeValueSafe('unit', async () => {
        throw new Error('tracking down');
      });
    }).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});
