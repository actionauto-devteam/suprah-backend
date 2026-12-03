import { AGENT_CALL_HEADER, REQUEST_TIMEOUT_MS, createRtcLoginToken, hangupCall, transferToAgent } from '../../src/services/telnyx.service';
import { TelnyxError, isRequestTimeout } from '../../src/services/telnyxErrors';
import { normalizePushPayload } from '../../src/utils/pushPayload';

describe('Phase 98: Telnyx requests have a time limit, and the browser can tell which call a transfer is for', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, text: async () => '{"data":{"result":"ok"}}' });
    jest.spyOn(global, 'fetch').mockImplementation(fetchMock as any);
  });

  afterEach(() => jest.restoreAllMocks());

  test('every Call Control request is sent with a time limit', async () => {
    await hangupCall('v3:abc');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telnyx.com/v2/calls/v3%3Aabc/actions/hangup');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(REQUEST_TIMEOUT_MS).toBe(8000);
  });

  test('the transfer to a rep carries the call id in a SIP header the browser can read', async () => {
    await transferToAgent('v3:customer', 'sipuser', { kind: 'agent-leg', callLogId: 'abc123', userId: 'u1', revision: 2 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telnyx.com/v2/calls/v3%3Acustomer/actions/transfer');
    const body = JSON.parse(init.body);
    expect(AGENT_CALL_HEADER).toBe('X-Suprah-Call-Id');
    expect(body.custom_headers).toEqual([{ name: 'X-Suprah-Call-Id', value: 'abc123' }]);
    expect(body).toMatchObject({ to: 'sip:sipuser@sip.telnyx.com', timeout_secs: 20, command_id: 'agent-transfer-abc123-2' });
    expect(body.target_leg_client_state).toBe(body.client_state);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test('a transfer without a call id adds no header and keeps the longer ring time', async () => {
    await transferToAgent('v3:customer', 'sipuser', { kind: 'agent-leg' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.custom_headers).toBeUndefined();
    expect(body.command_id).toBeUndefined();
    expect(body.timeout_secs).toBe(45);
  });

  test('getting a phone line token also has a time limit', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => 'token-value\n' });
    await expect(createRtcLoginToken('cred-1')).resolves.toBe('token-value');
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  test('only a time-out counts as "not confirmed"', () => {
    expect(isRequestTimeout(Object.assign(new Error('late'), { name: 'TimeoutError' }))).toBe(true);
    expect(isRequestTimeout(Object.assign(new Error('stopped'), { name: 'AbortError' }))).toBe(true);
    expect(isRequestTimeout(new TelnyxError(503, {}))).toBe(false);
    expect(isRequestTimeout(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isRequestTimeout(null)).toBe(false);
  });

  test('a call notification can ask to expire early; anything else keeps the normal time', () => {
    const shaped = normalizePushPayload({ title: 'Incoming call from Erik', body: 'On Orem', ttlSeconds: 60, topic: 'incoming-call-1' });
    expect(shaped.ttl).toBe(60);
    expect(shaped.topic).toEqual(expect.any(String));
    expect(shaped.payload).toEqual({ title: 'Incoming call from Erik', body: 'On Orem' });
    for (const bad of [-1, 1.5, 86401, '60', undefined]) {
      const result = normalizePushPayload({ title: 't', ttlSeconds: bad as any });
      expect(result.ttl).toBeUndefined();
      expect('ttlSeconds' in result.payload).toBe(false);
    }
  });
});
