import crypto from "crypto";
import { isDemoPhone } from "../utils/demoPhone";
import { isLocalUiAcceptanceMode } from "../utils/aiOutboundSafety";

const API_BASE = "https://api.telnyx.com/v2";

const {
  TELNYX_API_KEY = "",
  TELNYX_PUBLIC_KEY = "",
  TELNYX_PHONE_NUMBER = "",
  TELNYX_MESSAGING_PROFILE_ID = "",
  TELNYX_SIP_CONNECTION_ID = "",
} = process.env;

export const COMPANY_NUMBER = TELNYX_PHONE_NUMBER;
export const MESSAGING_PROFILE_ID = TELNYX_MESSAGING_PROFILE_ID;
export const REQUEST_TIMEOUT_MS = 8000;
export const AGENT_CALL_HEADER = "X-Suprah-Call-Id";

import { LocalUiAcceptanceModeBlockedError, TelnyxError } from './telnyxErrors';

export { LocalUiAcceptanceModeBlockedError, TelnyxError };

async function tx<T = any>(
  method: "GET" | "POST" | "DELETE" | "PATCH",
  path: string,
  body?: any,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<T> {
  if (isLocalUiAcceptanceMode()) throw new LocalUiAcceptanceModeBlockedError(method, path);

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TELNYX_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) throw new TelnyxError(res.status, json?.errors ?? json);
  return json as T;
}

/* --------------------------------- SMS ---------------------------------- */

export const SMS_SEND_TIMEOUT_MS = 20_000;

export async function sendSms(to: string, text: string, from?: string, mediaUrls: string[] = [], organizationId?: string) {
  if (isDemoPhone(to)) {
    return { id: `demo-${crypto.randomUUID()}`, to: [{ phone_number: to }] };
  }
  if (organizationId) {
    const { suppressExternalSideEffects } = await import('./demoWorkspace.service');
    if (await suppressExternalSideEffects(organizationId)) {
      return { id: `demo-org-${crypto.randomUUID()}`, to: [{ phone_number: to }] };
    }
  }

  const res = await tx<{ data: { id: string; to: any[] } }>("POST", "/messages", {
    from: from || TELNYX_PHONE_NUMBER,
    to,
    ...(text ? { text } : {}),
    ...(mediaUrls.length ? { media_urls: mediaUrls } : {}),
    messaging_profile_id: TELNYX_MESSAGING_PROFILE_ID || undefined,
  }, SMS_SEND_TIMEOUT_MS);
  return res.data; // { id, ... }
}

export async function findAccountPhoneNumber(phoneNumber: string) {
  const result = await tx<{ data?: any[] }>("GET", `/phone_numbers?filter[phone_number]=${encodeURIComponent(phoneNumber)}&page[size]=1`, undefined, 8000);
  const digits = phoneNumber.replace(/\D/g, "");
  const row = Array.isArray(result?.data) ? result.data.find((item) => String(item?.phone_number || "").replace(/\D/g, "") === digits) : null;
  if (!row) return null;
  return {
    status: String(row.status || ""),
    connectionId: String(row.connection_id || ""),
    messagingProfileId: String(row.messaging_profile_id || ""),
  };
}

export async function findVoiceApplication(connectionId: string) {
  try {
    const result = await tx<{ data?: { webhook_event_url?: string } }>("GET", `/call_control_applications/${encodeURIComponent(connectionId)}`, undefined, 8000);
    return { webhookUrl: String(result?.data?.webhook_event_url || "") };
  } catch (error) {
    if (error instanceof TelnyxError && (error.status === 404 || error.status === 422)) return null;
    throw error;
  }
}

/* ------------------------------ Call Control ---------------------------- */
/** Bridge an unanswered inbound call to an agent's WebRTC endpoint.
 *  Transferring without answering first keeps ringback playing for the
 *  caller until the agent's browser picks up. `client_state` tags the new
 *  leg so the webhook handler can tell agent legs from fresh inbound calls. */
export async function transferToAgent(
  callControlId: string,
  sipUsername: string,
  clientState: Record<string, any>
) {
  const state = Buffer.from(JSON.stringify(clientState)).toString("base64");
  const callLogId = typeof clientState.callLogId === "string" ? clientState.callLogId : "";
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/transfer`, {
    to: `sip:${sipUsername}@sip.telnyx.com`,
    from: TELNYX_PHONE_NUMBER,
    client_state: state,
    target_leg_client_state: state,
    timeout_secs: clientState.revision !== undefined ? 20 : 45,
    ...(callLogId ? { custom_headers: [{ name: AGENT_CALL_HEADER, value: callLogId }] } : {}),
    ...(clientState.revision !== undefined && callLogId ? { command_id: `agent-transfer-${callLogId}-${clientState.revision}` } : {}),
  });
}

export async function answerCall(callControlId: string, clientState?: Record<string, unknown>) {
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/answer`, clientState ? {
    client_state: Buffer.from(JSON.stringify(clientState)).toString('base64'),
    command_id: `ivr-answer-${callControlId}`,
  } : {}, clientState ? 8000 : undefined);
}

const IVR_VOICE = 'AWS.Polly.Joanna-Neural';
const STANDARD_VOICE = { voice: 'female', language: 'en-US' };
const SPEECH_LIMIT = 3000;

const escapeSsml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function ivrSpeech(text: string, leadInMs: number): Record<string, unknown> {
  const pause = leadInMs > 0 ? `<break time="${leadInMs}ms"/>` : '';
  const payload = `<speak>${pause}<prosody volume="+6dB">${escapeSsml(text)}</prosody></speak>`;
  return payload.length <= SPEECH_LIMIT ? { payload, payload_type: 'ssml', voice: IVR_VOICE } : { payload: text, voice: IVR_VOICE };
}

async function withVoiceFallback<T>(text: string, leadInMs: number, send: (speech: Record<string, unknown>, attempt: string) => Promise<T>): Promise<T> {
  try {
    return await send(ivrSpeech(text, leadInMs), '');
  } catch (error) {
    if (!(error instanceof TelnyxError)) throw error;
    console.error('[ivr] Voice refused; using the standard voice', error.message);
    return send({ payload: text, ...STANDARD_VOICE }, '-standard');
  }
}

export async function gatherIvr(callControlId: string, payload: string, digits: string, clientState: Record<string, unknown>, leadInMs = 0) {
  return withVoiceFallback(payload, leadInMs, (speech, attempt) => tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/gather_using_speak`, {
    ...speech,
    minimum_digits: 1, maximum_digits: 1, maximum_tries: 1,
    valid_digits: digits, timeout_millis: 10000,
    client_state: Buffer.from(JSON.stringify(clientState)).toString('base64'),
    command_id: `ivr-menu-${clientState.callLogId}-${clientState.revision}${attempt}`,
  }, 8000));
}

export async function speakIvr(callControlId: string, payload: string, clientState: Record<string, unknown>) {
  return withVoiceFallback(payload, 0, (speech, attempt) => tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
    ...speech,
    client_state: Buffer.from(JSON.stringify(clientState)).toString('base64'),
    command_id: `ivr-speak-${clientState.callLogId}-${clientState.revision}-${clientState.kind}${attempt}`,
  }, 8000));
}

export async function playHoldMusic(callControlId: string, audioUrl: string, clientState: Record<string, unknown>) {
  return tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/playback_start`, {
    audio_url: audioUrl, loop: 'infinity', target_legs: 'self',
    client_state: Buffer.from(JSON.stringify(clientState)).toString('base64'),
    command_id: `ivr-music-${clientState.callLogId}-${clientState.revision}`,
  }, 8000);
}

export async function stopPlayback(callControlId: string) {
  return tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/playback_stop`, { stop: 'all' }, 8000);
}

export async function speak(callControlId: string, payload: string) {
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
    payload,
    voice: "female",
    language: "en-US",
  });
}

function encodeClientState(state: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(state)).toString("base64");
}

/** Place one outbound Call Control call. Recording starts when the customer answers. */
export async function dialCall(input: {
  connectionId: string;
  to: string;
  from: string;
  clientState: Record<string, unknown>;
  commandId: string;
}) {
  return tx<{ data: { call_control_id: string; call_leg_id: string; call_session_id: string; recording_id?: string } }>(
    "POST",
    "/calls",
    {
      connection_id: input.connectionId,
      to: input.to,
      from: input.from,
      client_state: encodeClientState(input.clientState),
      command_id: input.commandId,
      record: "record-from-answer",
      record_channels: "dual",
      record_format: "mp3",
      record_track: "both",
      timeout_secs: 30,
    },
    15000,
  );
}

export async function speakCall(callControlId: string, payload: string, clientState: Record<string, unknown>, commandId: string) {
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
    payload,
    voice: "female",
    language: "en-US",
    client_state: encodeClientState(clientState),
    command_id: commandId,
  });
}

export async function startConversationRelay(callControlId: string, input: {
  url: string;
  greeting: string;
  commandId: string;
  clientState: Record<string, unknown>;
}) {
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/conversation_relay_start`, {
    url: input.url,
    greeting: input.greeting,
    voice: "Telnyx.Ultra.Callie",
    tts_provider: "telnyx",
    language: "en-US",
    interruptible: "speech",
    interruptible_greeting: "none",
    transcription_engine: "Deepgram",
    command_id: input.commandId,
    client_state: encodeClientState(input.clientState),
  }, 15000);
}

export async function hangupCall(callControlId: string) {
  return tx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
}

export async function recordingCommand(callControlId: string, action: 'start' | 'pause' | 'resume' | 'stop', commandId: string, options: Record<string, unknown> = {}) {
  const response = await tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/record_${action}`, {
    command_id: commandId,
    ...(action === 'start' ? { format: 'mp3', channels: 'dual', recording_track: 'both', transcription: true, transcription_engine: 'A', transcription_language: 'en-US', play_beep: false, ...options } : {}),
  }, 8000);
  if (response?.data?.result !== 'ok') throw new Error('Provider recording command was not acknowledged');
  return response;
}

export async function recordingDisclosure(callControlId: string, text: string, language: string, commandId: string, clientState: string) {
  const response = await tx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
    payload: text, language, voice: 'female', target_legs: 'both', command_id: commandId, client_state: clientState,
  }, 8000);
  if (response?.data?.result !== 'ok') throw new Error('Provider disclosure command was not acknowledged');
  return response;
}

export async function deleteRecordingTranscription(id: string) {
  return tx('DELETE', `/recording_transcriptions/${encodeURIComponent(id)}`, undefined, 8000);
}

export async function findRecordings(callSessionId: string) {
  const result = await tx('GET', `/recordings?filter[call_session_id]=${encodeURIComponent(callSessionId)}&page[size]=50`, undefined, 8000);
  if (!Array.isArray(result?.data)) throw new Error('Provider recording list is malformed');
  return result.data;
}

export async function deleteProviderRecording(id: string) {
  return tx('DELETE', `/recordings/${encodeURIComponent(id)}`, undefined, 8000);
}

/** Answer + play an "we missed you" message + hang up (missed-call path). */
export async function playMissedAndHangup(callControlId: string, message: string) {
  try {
    await answerCall(callControlId);
    await speak(callControlId, message);
    // speak triggers call.speak.ended → we hang up from the webhook handler;
    // as a belt-and-suspenders fallback, schedule a hangup:
    setTimeout(() => hangupCall(callControlId).catch(() => {}), 15_000);
  } catch {
    await hangupCall(callControlId).catch(() => {});
  }
}

/* --------------------------- WebRTC credentials ------------------------- */

/** Create a per-user on-demand telephony credential on the SIP connection. */
export async function createTelephonyCredential(tagName: string) {
  const res = await tx<{ data: { id: string; sip_username: string } }>(
    "POST",
    "/telephony_credentials",
    {
      connection_id: TELNYX_SIP_CONNECTION_ID,
      name: tagName.slice(0, 100),
    }
  );
  return res.data; // { id, sip_username }
}

export async function deleteTelephonyCredential(credentialId: string): Promise<void> {
  try {
    await tx("DELETE", `/telephony_credentials/${encodeURIComponent(credentialId)}`);
  } catch (error) {
    if (error instanceof TelnyxError && error.status === 404) return;
    throw error;
  }
}

/** Short-lived JWT the browser uses to log the TelnyxRTC client in. */
export async function createRtcLoginToken(credentialId: string): Promise<string> {
  if (isLocalUiAcceptanceMode()) throw new LocalUiAcceptanceModeBlockedError("POST", `/telephony_credentials/${credentialId}/token`);

  const res = await fetch(
    `${API_BASE}/telephony_credentials/${encodeURIComponent(credentialId)}/token`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${TELNYX_API_KEY}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );
  const token = await res.text();
  if (!res.ok) throw new TelnyxError(res.status, token);
  return token.trim();
}

/* -------------------------- Webhook verification ------------------------ */
/** Telnyx signs webhooks with Ed25519 over `${timestamp}|${rawBody}`.
 *  TELNYX_PUBLIC_KEY is the base64 raw 32-byte key from the portal; wrap it
 *  in an SPKI DER header so Node's crypto can consume it. */
let cachedPublicKey: crypto.KeyObject | null = null;

function getPublicKey(): crypto.KeyObject {
  if (!cachedPublicKey) {
    const der = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), // SPKI prefix for Ed25519
      Buffer.from(TELNYX_PUBLIC_KEY, "base64"),
    ]);
    cachedPublicKey = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  }
  return cachedPublicKey;
}

export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signatureBase64: string,
  timestamp: string,
  toleranceSec = 300
): boolean {
  try {
    if (!signatureBase64 || !timestamp) return false;
    const ts = parseInt(timestamp, 10);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;

    const payload = Buffer.concat([
      Buffer.from(timestamp, "utf8"),
      Buffer.from("|", "utf8"),
      Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8"),
    ]);
    return crypto.verify(null, payload, getPublicKey(), Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}
