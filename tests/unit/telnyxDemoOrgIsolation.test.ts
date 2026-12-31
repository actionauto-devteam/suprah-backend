import { sendSms } from '../../src/services/telnyx.service';

jest.mock('../../src/services/demoWorkspace.service', () => ({
  suppressExternalSideEffects: jest.fn(async (orgId: string) => orgId === 'demo-org'),
}));

describe('Demo workspace SMS never reaches Telnyx', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('simulates a send for a real-looking number when the sender org is the demo workspace', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as any;
    const result = await sendSms('+13853365062', 'Hi from reviewer demo', undefined, [], 'demo-org');
    expect(result.id).toMatch(/^demo-org-/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
