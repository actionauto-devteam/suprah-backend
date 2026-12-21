import { CallLog } from '../models/communication.model';
import { emitToOrg } from '../utils/socketEmitter';
import { recordLeadAnswered, touchLeadEngagement } from '../utils/leadActivity';
import * as telnyx from './telnyx.service';

export type OutboundOutcome = 'answered' | 'no-answer' | 'busy' | 'rejected' | 'bad-number' | 'rep-ended' | 'not-connected' | 'unknown';

export interface OutboundCloseInput {
  source: 'browser' | 'webhook' | 'sweeper';
  cause?: unknown;
  sipCode?: unknown;
  localHangup?: boolean;
  talkMs?: unknown;
  failed?: boolean;
}

const NO_ANSWER_CAUSES = new Set(['timeout', 'no_answer', 'no_user_response', 'recovery_on_timer_expire']);
const BUSY_CAUSES = new Set(['user_busy']);
const REJECTED_CAUSES = new Set(['call_rejected']);
const BAD_NUMBER_CAUSES = new Set(['not_found', 'unallocated_number', 'invalid_number_format', 'no_route_destination']);
const ENGAGED_OUTCOMES = new Set<OutboundOutcome>(['answered', 'no-answer', 'busy', 'rejected']);
const STALE_RINGING_MS = 3 * 60 * 1000;
const STALE_LIVE_MS = 4 * 60 * 60 * 1000;
const STALE_START_MS = 60 * 1000;
const SWEEP_BATCH = 50;

export function outboundOutcome(input: { answered: boolean; cause?: unknown; sipCode?: unknown; localHangup?: boolean }): OutboundOutcome {
  if (input.answered) return 'answered';
  if (input.localHangup) return 'rep-ended';
  const cause = String(input.cause ?? '').trim().toLowerCase();
  const sip = Number(input.sipCode);
  if (cause === 'originator_cancel' || sip === 487) return 'rep-ended';
  if (BUSY_CAUSES.has(cause) || sip === 486 || sip === 600) return 'busy';
  if (NO_ANSWER_CAUSES.has(cause) || sip === 480 || sip === 408) return 'no-answer';
  if (REJECTED_CAUSES.has(cause) || sip === 603) return 'rejected';
  if (BAD_NUMBER_CAUSES.has(cause) || sip === 404 || sip === 484) return 'bad-number';
  return 'not-connected';
}

export function outboundStatus(outcome: OutboundOutcome, failed = false): 'completed' | 'canceled' | 'failed' {
  if (outcome === 'answered') return 'completed';
  if (failed || outcome === 'bad-number') return 'failed';
  return 'canceled';
}

function talkTime(value: unknown, startedAt: unknown, endedAt: Date): { answeredAt: Date; durationSec: number } | null {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const started = startedAt ? new Date(startedAt as any).getTime() : NaN;
  const longest = Number.isFinite(started) ? Math.max(0, endedAt.getTime() - started) : ms;
  const talk = Math.min(ms, longest);
  return { answeredAt: new Date(endedAt.getTime() - talk), durationSec: Math.round(talk / 1000) };
}

function causeText(cause: unknown): Record<string, string> {
  const text = String(cause ?? '').trim().slice(0, 120);
  return text ? { hangupCause: text } : {};
}

function announce(call: any): void {
  emitToOrg(call.orgId, 'comm:call:update', { call: call.toObject ? call.toObject() : call });
}

async function noteAnswered(call: any): Promise<void> {
  if (call?.leadId && call.answeredAt) await recordLeadAnswered(call.leadId, call.orgId, call.answeredAt).catch(() => undefined);
}

async function noteEngaged(call: any): Promise<void> {
  if (call?.leadId && ENGAGED_OUTCOMES.has(call.outcome)) await touchLeadEngagement(call.leadId, call.startedAt);
}

async function repairFromBrowser(current: any, input: OutboundCloseInput) {
  if (input.source !== 'browser' || current.answeredAt || !['sweeper', 'webhook'].includes(current.closedBy)) return null;
  const endedAt = new Date();
  const talk = talkTime(input.talkMs, current.startedAt, endedAt);
  if (!talk) return null;
  const repaired = await CallLog.findOneAndUpdate(
    { _id: current._id, answeredAt: null, closedBy: current.closedBy },
    { $set: { status: 'completed', outcome: 'answered', closedBy: 'browser', endedAt, answeredAt: talk.answeredAt, durationSec: talk.durationSec, ...causeText(input.cause), ...(input.localHangup ? { localHangup: true } : {}) } },
    { new: true },
  );
  if (!repaired) return null;
  announce(repaired);
  await noteAnswered(repaired);
  await noteEngaged(repaired);
  return repaired;
}

async function refineOutboundClose(current: any, input: OutboundCloseInput) {
  const repaired = await repairFromBrowser(current, input);
  if (repaired) return repaired;
  if (input.source !== 'webhook' || current.closedBy !== 'browser' || current.answeredAt || current.localHangup) return null;
  const outcome = outboundOutcome({ answered: false, cause: input.cause, sipCode: input.sipCode });
  if (outcome === 'not-connected' || outcome === current.outcome) return null;
  const refined = await CallLog.findOneAndUpdate(
    { _id: current._id, closedBy: 'browser', answeredAt: null, localHangup: { $ne: true } },
    { $set: { status: outboundStatus(outcome), outcome, closedBy: 'webhook', ...causeText(input.cause) } },
    { new: true },
  );
  if (refined) {
    announce(refined);
    await noteEngaged(refined);
  }
  return refined;
}

export async function closeOutboundCall(callId: unknown, input: OutboundCloseInput) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current: any = await CallLog.findOne({ _id: callId, direction: 'outbound' })
      .select('orgId leadId status startedAt answeredAt endedAt closedBy localHangup outcome').lean();
    if (!current) return null;
    if (current.endedAt) return refineOutboundClose(current, input);
    const endedAt = new Date();
    const talk = !current.answeredAt && input.source === 'browser' ? talkTime(input.talkMs, current.startedAt, endedAt) : null;
    const answeredAt: Date | null = current.answeredAt ? new Date(current.answeredAt) : talk?.answeredAt || null;
    const outcome: OutboundOutcome = input.source === 'sweeper' && !answeredAt
      ? 'unknown'
      : outboundOutcome({ answered: Boolean(answeredAt), cause: input.cause, sipCode: input.sipCode, localHangup: input.localHangup });
    const durationSec = talk
      ? talk.durationSec
      : current.answeredAt && input.source !== 'sweeper' ? Math.max(0, Math.round((endedAt.getTime() - new Date(current.answeredAt).getTime()) / 1000)) : undefined;
    const update: Record<string, unknown> = {
      status: outboundStatus(outcome, input.failed === true),
      outcome,
      endedAt,
      closedBy: input.source,
      ...causeText(input.cause),
      ...(input.localHangup ? { localHangup: true } : {}),
      ...(talk ? { answeredAt: talk.answeredAt } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
    };
    const saved = await CallLog.findOneAndUpdate(
      { _id: current._id, endedAt: null, answeredAt: current.answeredAt ?? null },
      { $set: update },
      { new: true },
    );
    if (saved) {
      announce(saved);
      if (talk) await noteAnswered(saved);
      await noteEngaged(saved);
      return saved;
    }
  }
  return null;
}

export async function markOutboundAnswered(filter: Record<string, unknown>, at = new Date()) {
  const live = await CallLog.findOneAndUpdate(
    { ...filter, direction: 'outbound', status: 'ringing', endedAt: null },
    { $set: { status: 'in-progress', answeredAt: at } },
    { new: true },
  );
  if (live) await noteAnswered(live);
  return live;
}

export async function sweepStaleCalls(now = new Date()): Promise<number> {
  let closed = 0;
  const ringing: any[] = await CallLog.find({
    direction: 'outbound', status: 'ringing', endedAt: null, answeredAt: null,
    startedAt: { $lte: new Date(now.getTime() - STALE_RINGING_MS) },
  }).select('_id').limit(SWEEP_BATCH).lean();
  const live: any[] = await CallLog.find({
    direction: 'outbound', status: 'in-progress', endedAt: null,
    answeredAt: { $lte: new Date(now.getTime() - STALE_LIVE_MS) },
  }).select('_id').limit(SWEEP_BATCH).lean();
  for (const row of [...ringing, ...live]) {
    if (await closeOutboundCall(row._id, { source: 'sweeper', cause: 'no-end-report' })) closed += 1;
  }
  const unstarted: any[] = await CallLog.find({
    direction: 'inbound', status: 'ivr', routing: { $exists: false },
    createdAt: { $lte: new Date(now.getTime() - STALE_START_MS) },
  }).select('_id').limit(SWEEP_BATCH).lean();
  for (const row of unstarted) {
    const failed = await CallLog.findOneAndUpdate(
      { _id: row._id, status: 'ivr', routing: { $exists: false } },
      { $set: { status: 'failed', endedAt: now, hangupCause: 'not-started' } },
      { new: true },
    );
    if (!failed) continue;
    closed += 1;
    if (failed.providerCallControlId) await telnyx.hangupCall(failed.providerCallControlId).catch(() => undefined);
    announce(failed);
  }
  return closed;
}

let sweeping = false;

export function initCallSweep(intervalMs = 60_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweepStaleCalls()
      .catch((error) => console.error('[comm] Stale call cleanup failed', error))
      .finally(() => { sweeping = false; });
  }, intervalMs);
  timer.unref();
  return timer;
}
