/**
 * Persistence for Deal Desk approval accuracy.
 * Reads and writes Deal Desk collections only. Does not call DealersCloud.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskApprovalOutcome, DealDeskApprovalPrediction } from '../../models/DealDeskApproval.model';
import { DealDeskLenderRule } from '../../models/DealDeskSupport.model';
import { ApiError } from '../../utils/ApiError';
import { getSettings, type Actor } from './access';
import {
  aggregateAccuracy,
  applyTrackRecords,
  buildPrediction,
  buildTrackIndex,
  classifyOutcome,
  flagRuleForOutcome,
  outcomeDiff,
  outcomeSummary,
  shouldFreezePrediction,
  shouldRequestOutcome,
  weekSummary,
  type AccuracyRow,
  type OutcomeResult,
  type OutcomeSnapshot,
  type PersonRef,
  type PredictionSnapshot,
  type ReasonCode,
  type TrackRecord,
} from './approvalAccuracy';
import { approvalTrackingEnabled } from './flags';
import { emitToUser } from './realtime';

export interface ApprovalTrackingDeps {
  insertPrediction(snapshot: PredictionSnapshot, organizationId: string): Promise<void>;
  outcomeExists(organizationId: string, dealId: string): Promise<boolean>;
  setOutcomePending(deal: any, pending: boolean): Promise<void>;
  notifyOutcomePending(deal: any): Promise<void>;
}

function oid(id: unknown) {
  return new Types.ObjectId(String(id));
}

function person(value: any): PersonRef | null {
  if (!value?.id) return null;
  return { id: String(value.id), name: value.name || '' };
}

function lender(value: any) {
  if (!value) return null;
  return { id: value.id ? String(value.id) : null, name: value.name || null };
}

export function predictionFromDoc(doc: any): PredictionSnapshot {
  const by = doc.predictedBy;
  return {
    id: doc._id ? String(doc._id) : undefined,
    dealId: String(doc.dealId),
    dealNumber: doc.dealNumber,
    predictedAt: new Date(doc.predictedAt).toISOString(),
    predictedBy: by && by !== 'auto' && by.id ? { id: String(by.id), name: by.name || '' } : 'auto',
    approverType: doc.approverType || 'desk',
    lender: lender(doc.lender) || { id: null, name: null },
    rate: doc.rate ?? null,
    term: doc.term ?? null,
    payment: doc.payment ?? null,
    down: doc.down ?? null,
    amountFinanced: doc.amountFinanced ?? null,
    ltv: doc.ltv ?? null,
    bookValue: doc.bookValue ?? null,
    bookSource: doc.bookSource ?? null,
    readiness: doc.readiness ?? null,
    appliedRules: (doc.appliedRules || []).map((rule: any) => ({ id: String(rule.id), version: rule.version ?? null })),
  };
}

export function outcomeFromDoc(doc: any): OutcomeSnapshot {
  return {
    result: doc.result,
    lender: lender(doc.lender),
    rate: doc.rate ?? null,
    term: doc.term ?? null,
    payment: doc.payment ?? null,
    amountFinanced: doc.amountFinanced ?? null,
    backendProducts: (doc.backendProducts || []).map((item: any) => ({ name: item.name, price: item.price })),
    reason: doc.reason ?? null,
    reasonCode: doc.reasonCode ?? null,
    source: doc.source,
    recordedAt: new Date(doc.recordedAt).toISOString(),
    recordedBy: { id: String(doc.recordedBy?.id || ''), name: doc.recordedBy?.name || '' },
    predictionId: doc.predictionId ? String(doc.predictionId) : null,
    financeManager: person(doc.financeManager),
  };
}

function withCurrent(predictions: PredictionSnapshot[]) {
  return predictions.map((prediction, index) => ({ ...prediction, current: index === predictions.length - 1 }));
}

function bindPrediction(predictions: PredictionSnapshot[], outcome: OutcomeSnapshot): PredictionSnapshot | null {
  if (outcome.predictionId) return predictions.find((prediction) => prediction.id === outcome.predictionId) || null;
  const at = new Date(outcome.recordedAt).getTime();
  const earlier = predictions.filter((prediction) => new Date(prediction.predictedAt).getTime() <= at);
  return earlier.length ? earlier[earlier.length - 1] : predictions[predictions.length - 1] || null;
}

const mongoDeps = (): ApprovalTrackingDeps => ({
  async insertPrediction(snapshot, organizationId) {
    const plain = JSON.parse(JSON.stringify(snapshot));
    await DealDeskApprovalPrediction.create({
      ...plain,
      organizationId: oid(organizationId),
      dealId: oid(snapshot.dealId),
      predictedAt: new Date(snapshot.predictedAt),
    });
  },
  async outcomeExists(organizationId, dealId) {
    const doc = await DealDeskApprovalOutcome.findOne({ organizationId: oid(organizationId), dealId: oid(dealId) }).select('_id').lean();
    return !!doc;
  },
  async setOutcomePending(deal, pending) {
    await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { outcomePending: pending } });
    if (typeof deal.set === 'function') deal.set('outcomePending', pending);
    else deal.outcomePending = pending;
  },
  async notifyOutcomePending(deal) {
    const settings = await getSettings(String(deal.organizationId));
    const ids = deal.financeManager?.id ? [String(deal.financeManager.id)] : (settings.financeManagerIds || []).map(String);
    const payload = { dealId: String(deal._id), dealNumber: deal.dealNumber, stage: deal.stage, dead: !!deal.dead?.at, outcomePending: true };
    for (const id of [...new Set(ids)].filter(Boolean)) emitToUser(id, 'deal:outcome_pending', payload);
  },
});

async function requestOutcome(deal: any, deps: ApprovalTrackingDeps) {
  const exists = await deps.outcomeExists(String(deal.organizationId), String(deal._id));
  if (exists) {
    if (deal.outcomePending) await deps.setOutcomePending(deal, false);
    return false;
  }
  if (deal.outcomePending === true) return false;
  await deps.setOutcomePending(deal, true);
  try {
    await deps.notifyOutcomePending(deal);
  } catch (err) {
    console.error('[deal-desk] outcome reminder failed', err);
  }
  return true;
}

/** Stage-change hook. Flag off, offer rotation, and FM release do not write a prediction. */
export async function trackApprovalTransition(
  input: { deal: any; from: string; to: string; actor: { id?: string; name?: string } | null; override?: boolean },
  deps?: ApprovalTrackingDeps,
) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const io = deps || mongoDeps();
  let prediction = false;
  if (shouldFreezePrediction(input.from, input.to)) {
    await io.insertPrediction(buildPrediction(input.deal, input.actor, !!input.override, new Date()), String(input.deal.organizationId));
    prediction = true;
  }
  const outcomePending = shouldRequestOutcome({ to: input.to }) ? await requestOutcome(input.deal, io) : false;
  return { enabled: true as const, prediction, outcomePending };
}

export async function trackDealDead(deal: any, deps?: ApprovalTrackingDeps) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const outcomePending = await requestOutcome(deal, deps || mongoDeps());
  return { enabled: true as const, outcomePending };
}

export async function trackDealRestored(deal: any) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  if (deal.stage === 'signed' || deal.stage === 'funded' || deal.outcomePending !== true) return { enabled: true as const, outcomePending: !!deal.outcomePending };
  await mongoDeps().setOutcomePending(deal, false);
  return { enabled: true as const, outcomePending: false };
}

async function predictionsFor(orgId: string, dealId: string) {
  const docs = await DealDeskApprovalPrediction.find({ organizationId: oid(orgId), dealId: oid(dealId) }).sort({ predictedAt: 1, _id: 1 }).lean();
  return withCurrent(docs.map(predictionFromDoc));
}

async function readDeal(deal: any) {
  const orgId = String(deal.organizationId);
  const dealId = String(deal._id);
  const [predictions, outcomeDoc] = await Promise.all([
    predictionsFor(orgId, dealId),
    DealDeskApprovalOutcome.findOne({ organizationId: oid(orgId), dealId: oid(dealId) }).lean(),
  ]);
  const versions = (outcomeDoc?.versions || []).map(outcomeFromDoc);
  const outcome = versions.length ? versions[versions.length - 1] : null;
  const bound = outcome ? bindPrediction(predictions, outcome) : null;
  return {
    predictions,
    currentPrediction: predictions.length ? predictions[predictions.length - 1] : null,
    outcome,
    history: versions,
    diff: outcomeDiff(bound, outcome || { lender: null, payment: null, rate: null }),
    outcomeView: outcomeSummary(bound, outcome),
  };
}

export async function loadDealApprovalView(deal: any) {
  if (!approvalTrackingEnabled()) return null;
  try {
    const view = await readDeal(deal);
    return { currentPrediction: view.currentPrediction, outcome: view.outcomeView };
  } catch (err) {
    console.error('[deal-desk] approval view failed', err);
    return { currentPrediction: null, outcome: null };
  }
}

export async function getDealOutcome(deal: any) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const view = await readDeal(deal);
  const history = view.history.map((version) => {
    const prediction = bindPrediction(view.predictions, version);
    return { ...version, classification: classifyOutcome(prediction, version), ...outcomeDiff(prediction, version) };
  });
  return { enabled: true as const, predictions: view.predictions, currentPrediction: view.currentPrediction, outcome: history.at(-1) || null, history, diff: view.diff };
}

export interface OutcomeWrite {
  result: OutcomeResult;
  lender?: { id?: string | null; name?: string | null } | null;
  rate?: number | null;
  term?: number | null;
  payment?: number | null;
  amountFinanced?: number | null;
  backendProducts?: { name: string; price: number }[];
  reason?: string | null;
  reasonCode?: ReasonCode | null;
  source?: 'fm' | 'dc';
}

export async function saveDealOutcome(deal: any, actor: Actor, body: OutcomeWrite) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const orgId = String(deal.organizationId);
  const dealId = String(deal._id);
  const predictions = await predictionsFor(orgId, dealId);
  const current = predictions.length ? predictions[predictions.length - 1] : null;
  const fm = person(deal.financeManager);
  const version = {
    result: body.result,
    lender: body.lender ? { id: body.lender.id || null, name: body.lender.name || null } : null,
    rate: body.rate ?? null,
    term: body.term ?? null,
    payment: body.payment ?? null,
    amountFinanced: body.amountFinanced ?? null,
    backendProducts: body.backendProducts || [],
    reason: body.reason || undefined,
    reasonCode: body.reasonCode || undefined,
    source: body.source || 'fm',
    recordedAt: new Date(),
    recordedBy: { id: actor.id, name: actor.name },
    predictionId: current?.id ? oid(current.id) : null,
    financeManager: fm,
  };
  await DealDeskApprovalOutcome.findOneAndUpdate(
    { organizationId: oid(orgId), dealId: oid(dealId) },
    { $setOnInsert: { organizationId: oid(orgId), dealId: oid(dealId), dealNumber: deal.dealNumber }, $push: { versions: version } },
    { upsert: true, new: true },
  );
  await mongoDeps().setOutcomePending(deal, false);
  clearTrackRecordCache(orgId);
  try {
    await flagRules(orgId, current, outcomeFromDoc(version), deal.dealNumber);
  } catch (err) {
    console.error('[deal-desk] lender-rule review flag failed', err);
  }
  return getDealOutcome(deal);
}

async function flagRules(orgId: string, prediction: PredictionSnapshot | null, outcome: OutcomeSnapshot, dealNumber: number) {
  const ruleIds = (prediction?.appliedRules || []).map((rule) => rule.id);
  if (!ruleIds.length || (outcome.result !== 'declined' && outcome.result !== 'countered')) return;
  const rules = await DealDeskLenderRule.find({ organizationId: oid(orgId), _id: { $in: ruleIds.filter((id) => Types.ObjectId.isValid(id)) } });
  for (const rule of rules) {
    const flagged = flagRuleForOutcome(rule.toObject(), {
      ruleIds,
      dealId: String(prediction?.dealId || ''),
      dealNumber,
      result: outcome.result,
      reasonCode: outcome.reasonCode,
      reason: outcome.reason,
    });
    if (!flagged.changed) continue;
    const entry = flagged.rule.history[flagged.rule.history.length - 1];
    await DealDeskLenderRule.updateOne(
      { _id: rule._id, organizationId: oid(orgId) },
      {
        $set: {
          needsReview: true,
          reviewReason: flagged.rule.reviewReason,
          reviewDealId: Types.ObjectId.isValid(prediction?.dealId || '') ? oid(prediction!.dealId) : null,
        },
        $push: { history: entry },
      },
    );
  }
}

async function loadRows(orgId: string): Promise<AccuracyRow[]> {
  const outcomes = await DealDeskApprovalOutcome.find({ organizationId: oid(orgId) }).lean();
  if (!outcomes.length) return [];
  const predictions = await DealDeskApprovalPrediction.find({ organizationId: oid(orgId), dealId: { $in: outcomes.map((doc) => doc.dealId) } })
    .sort({ predictedAt: 1, _id: 1 })
    .lean();
  const byDeal = new Map<string, PredictionSnapshot[]>();
  for (const doc of predictions) {
    const key = String(doc.dealId);
    const list = byDeal.get(key) || [];
    list.push(predictionFromDoc(doc));
    byDeal.set(key, list);
  }
  return outcomes.flatMap((doc) => {
    const versions = doc.versions || [];
    const latest = versions[versions.length - 1];
    if (!latest) return [];
    const list = withCurrent(byDeal.get(String(doc.dealId)) || []);
    const outcome = outcomeFromDoc(latest);
    return [{ dealId: String(doc.dealId), dealNumber: doc.dealNumber, prediction: bindPrediction(list, outcome), outcome }];
  });
}

export async function approvalAccuracyReport(orgId: string, query: { from?: Date | null; to?: Date | null; lenderId?: string | null }) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const rows = await loadRows(orgId);
  const report = { enabled: true as const, ...aggregateAccuracy(rows, query) };
  try {
    const { turnCarsEnabled } = await import('./flags');
    if (turnCarsEnabled()) {
      const { turnCarMetrics } = await import('./turnCars');
      return { ...report, turnCars: await turnCarMetrics(orgId) };
    }
  } catch (err) {
    console.error('[deal-desk] turn car metrics failed', err);
  }
  return report;
}

export async function approvalAccuracySummary(orgId: string, now = new Date()) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  return { enabled: true as const, ...weekSummary(await loadRows(orgId), now) };
}

let trackCache = new Map<string, { at: number; index: Map<string, TrackRecord & { lenderId: string | null; lenderName: string | null }> }>();

export function clearTrackRecordCache(orgId?: string) {
  if (orgId) trackCache.delete(orgId);
  else trackCache = new Map();
}

async function trackIndex(orgId: string) {
  const hit = trackCache.get(orgId);
  if (hit && Date.now() - hit.at < 15_000) return hit.index;
  const index = buildTrackIndex(await loadRows(orgId));
  trackCache.set(orgId, { at: Date.now(), index });
  return index;
}

export async function listLenderTrackRecords(orgId: string) {
  if (!approvalTrackingEnabled()) return { enabled: false as const };
  const index = await trackIndex(orgId);
  const records = [...index.values()]
    .map((record) => ({
      lenderId: record.lenderId,
      lenderName: record.lenderName,
      approvedAsIs: record.approvedAsIs,
      total: record.total,
      partial: record.partial,
      miss: record.miss,
      avgDeltaDollars: record.avgDeltaDollars,
      bucket: record.bucket,
      sampleSize: record.sampleSize,
    }))
    .sort((a, b) => (a.lenderName || '').localeCompare(b.lenderName || '') || a.bucket.localeCompare(b.bucket));
  return { enabled: true as const, records };
}

export async function decorateAnalysisWithTrackRecord<T extends { lenderMatches: any[]; doesntQualify?: any[]; ltv?: number }>(orgId: string, result: T): Promise<T> {
  if (!approvalTrackingEnabled()) return result;
  try {
    const index = await trackIndex(orgId);
    return {
      ...result,
      lenderMatches: applyTrackRecords(result.lenderMatches, index, result.ltv ?? null, true),
      ...(Array.isArray(result.doesntQualify) ? { doesntQualify: applyTrackRecords(result.doesntQualify, index, result.ltv ?? null, false) } : {}),
    };
  } catch (err) {
    console.error('[deal-desk] lender track record failed', err);
    return result;
  }
}

export async function orderMatchesByTrackRecord<T extends { lenderId?: unknown; fit: string; score: number; rate?: number }>(orgId: string, matches: T[], ltv: number | null | undefined, rank = true): Promise<T[]> {
  if (!approvalTrackingEnabled() || !matches.length) return matches;
  try {
    return applyTrackRecords(matches, await trackIndex(orgId), ltv ?? null, rank);
  } catch (err) {
    console.error('[deal-desk] lender track record failed', err);
    return matches;
  }
}

export function assertOutcomeRole(roles: { isFm: boolean; isManager: boolean }) {
  if (!roles.isFm && !roles.isManager) throw new ApiError(403, 'Only a Finance Manager or a manager can record the outcome.');
}

export function parseAccuracyRange(fromRaw: unknown, toRaw: unknown) {
  const parse = (value: unknown, end: boolean) => {
    if (value == null || value === '') return null;
    const text = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      const [year, month, day] = text.split('-').map(Number);
      return new Date(Date.UTC(year, month - 1, day, end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0));
    }
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) throw new ApiError(400, 'Use a from and to date like 2026-12-01.');
    return date;
  };
  return { from: parse(fromRaw, false), to: parse(toRaw, true) };
}
