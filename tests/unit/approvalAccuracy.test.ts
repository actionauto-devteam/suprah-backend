/**
 * Approval accuracy: classification, aggregation, lender track record,
 * rule review flags, prediction immutability, and the off switch.
 */
import { DealDeskApprovalPrediction } from '../../src/models/DealDeskApproval.model';
import {
  PAYMENT_SAME_DOLLARS,
  TRACK_RECORD_MIN_SAMPLE,
  appendOutcomeVersion,
  aggregateAccuracy,
  applyTrackRecords,
  approverTypeFor,
  assertPredictionOp,
  buildPrediction,
  buildTrackIndex,
  classifyOutcome,
  clearRuleReview,
  decorateMatchesIfEnabled,
  denverWeekRange,
  flagRuleForOutcome,
  freezeDeep,
  lendersMatch,
  ltvBand,
  outcomeDiff,
  reviewedRuleAfterVerify,
  ruleBody,
  shouldFreezePrediction,
  shouldRequestOutcome,
  similarityBucket,
  trackRecordNudge,
  weekSummary,
  type AccuracyRow,
  type OutcomeSnapshot,
  type PredictionSnapshot,
} from '../../src/services/dealDesk/approvalAccuracy';
import { approvalTrackingEnabled } from '../../src/services/dealDesk/flags';
import { trackApprovalTransition, type ApprovalTrackingDeps } from '../../src/services/dealDesk/approvalAccuracy.service';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';

const FLAG = 'DEAL_DESK_APPROVAL_TRACKING';

afterEach(() => {
  delete process.env[FLAG];
});

function prediction(over: Partial<PredictionSnapshot> = {}): PredictionSnapshot {
  return {
    id: 'pred-1',
    dealId: 'deal-1',
    dealNumber: 41,
    predictedAt: '2026-12-10T15:00:00.000Z',
    predictedBy: { id: 'user-1', name: 'Riley Desk' },
    approverType: 'desk',
    lender: { id: 'lender-a', name: 'Alpine' },
    rate: 6.9,
    term: 72,
    payment: 400,
    down: 2000,
    amountFinanced: 24000,
    ltv: 110,
    bookValue: 22000,
    bookSource: 'KBB',
    readiness: 82,
    appliedRules: [{ id: 'rule-1', version: 3 }],
    ...over,
  };
}

function outcome(over: Partial<OutcomeSnapshot> = {}): OutcomeSnapshot {
  return {
    result: 'approved_as_is',
    lender: { id: 'lender-a', name: 'Alpine' },
    rate: 6.9,
    term: 72,
    payment: 400,
    amountFinanced: 24000,
    backendProducts: [],
    reason: null,
    reasonCode: null,
    source: 'fm',
    recordedAt: '2026-12-12T18:00:00.000Z',
    recordedBy: { id: 'fm-1', name: 'Dana FM' },
    predictionId: 'pred-1',
    financeManager: { id: 'fm-1', name: 'Dana FM' },
    ...over,
  };
}

function row(over: Partial<AccuracyRow> = {}, predictionOver: Partial<PredictionSnapshot> = {}, outcomeOver: Partial<OutcomeSnapshot> = {}): AccuracyRow {
  return {
    dealId: 'deal-1',
    dealNumber: 41,
    prediction: prediction(predictionOver),
    outcome: outcome(outcomeOver),
    ...over,
  };
}

describe('hit / miss classification', () => {
  test('approved as-is with the same lender and payment within $25 is a hit', () => {
    expect(PAYMENT_SAME_DOLLARS).toBe(25);
    expect(classifyOutcome(prediction(), outcome({ payment: 425 }))).toBe('hit');
    expect(classifyOutcome(prediction(), outcome({ payment: 375 }))).toBe('hit');
    expect(classifyOutcome(prediction(), outcome({ payment: null }))).toBe('hit');
    expect(lendersMatch({ id: 'lender-a', name: 'Alpine CU' }, { id: 'lender-a', name: 'Different label' })).toBe(true);
    expect(lendersMatch({ id: null, name: 'Alpine' }, { id: null, name: ' alpine ' })).toBe(true);
  });

  test('a larger payment gap or a different lender is partial, countered is partial, declined is a miss', () => {
    expect(classifyOutcome(prediction(), outcome({ payment: 425.01 }))).toBe('partial');
    expect(classifyOutcome(prediction(), outcome({ lender: { id: 'lender-b', name: 'Other' } }))).toBe('partial');
    expect(classifyOutcome(prediction(), outcome({ result: 'countered', lender: { id: 'lender-a', name: 'Alpine' }, payment: 400 }))).toBe('partial');
    expect(classifyOutcome(prediction(), outcome({ result: 'declined', reasonCode: 'ltv_too_high' }))).toBe('miss');
    expect(classifyOutcome(null, outcome({ result: 'declined' }))).toBe('miss');
  });

  test('customer walked is its own bucket and an as-is outcome with no prediction is not scored', () => {
    expect(classifyOutcome(prediction(), outcome({ result: 'customer_walked' }))).toBe('walked');
    expect(classifyOutcome(null, outcome())).toBeNull();
    const diff = outcomeDiff(prediction({ payment: 400, rate: 6.9 }), outcome({ payment: 450, rate: 7.4 }));
    expect(diff).toEqual({ paymentGap: 50, rateGap: 0.5, lenderMatched: true });
  });
});

describe('aggregation', () => {
  const rows: AccuracyRow[] = [
    row({ dealId: 'd1', dealNumber: 1 }, { id: 'p1', approverType: 'desk', predictedBy: { id: 'user-1', name: 'Riley Desk' } }, { result: 'approved_as_is', payment: 410, recordedAt: '2026-12-15T18:00:00.000Z' }),
    row({ dealId: 'd2', dealNumber: 2 }, { id: 'p2', approverType: 'auto', predictedBy: 'auto', lender: { id: 'lender-b', name: 'Canyon' }, appliedRules: [{ id: 'rule-2', version: 1 }] }, { result: 'countered', payment: 500, lender: { id: 'lender-b', name: 'Canyon' }, financeManager: { id: 'fm-2', name: 'Jordan FM' }, reasonCode: 'rate_higher', recordedAt: '2026-12-16T18:00:00.000Z' }),
    row({ dealId: 'd3', dealNumber: 3 }, { id: 'p3' }, { result: 'declined', payment: 480, reasonCode: 'ltv_too_high', recordedAt: '2026-12-17T18:00:00.000Z' }),
    row({ dealId: 'd4', dealNumber: 4 }, { id: 'p4' }, { result: 'declined', payment: 460, reasonCode: 'ltv_too_high', recordedAt: '2026-12-18T18:00:00.000Z' }),
    row({ dealId: 'd5', dealNumber: 5 }, { id: 'p5', lender: { id: 'lender-b', name: 'Canyon' } }, { result: 'customer_walked', payment: 400, lender: { id: 'lender-b', name: 'Canyon' }, financeManager: { id: 'fm-2', name: 'Jordan FM' }, recordedAt: '2026-12-18T20:00:00.000Z' }),
    row({ dealId: 'd6', dealNumber: 6 }, { id: 'p6', predictedAt: '2026-11-01T00:00:00.000Z' }, { result: 'declined', reasonCode: 'stips', recordedAt: '2026-11-02T00:00:00.000Z', payment: 430 }),
  ];

  test('walked deals stay out of the hit rate and breakdowns keep FM and approver', () => {
    const report = aggregateAccuracy(rows, { from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.999Z') });
    expect(report.totals).toMatchObject({ outcomes: 5, scored: 4, hits: 1, partials: 1, misses: 2, walked: 1, unscored: 0 });
    expect(report.hitRate).toBe(0.25);
    expect(report.partialRate).toBe(0.25);
    expect(report.missRate).toBe(0.5);
    expect(report.walkedCount).toBe(1);
    expect(report.paymentGap).toEqual({ average: 62.5, median: 70, count: 4 });
    expect(report.topMissReasons).toEqual([{ reasonCode: 'ltv_too_high', count: 2 }]);
    expect(report.recentMisses.map((miss) => miss.dealNumber)).toEqual([4, 3]);
    expect(report.recentMisses[0]).toMatchObject({ dealId: 'd4', dealNumber: 4, href: '/api/crm/deal-desk/deals/d4' });
    expect(report.byLender.find((lender) => lender.lenderId === 'lender-a')).toMatchObject({ hits: 1, partials: 0, misses: 2, walked: 0 });
    expect(report.byRule.find((rule) => rule.ruleId === 'rule-1')).toMatchObject({ version: 3, hits: 1, misses: 2 });
    expect(report.byFm).toEqual(expect.arrayContaining([
      expect.objectContaining({ fmId: 'fm-1', fmName: 'Dana FM', hits: 1, misses: 2 }),
      expect.objectContaining({ fmId: 'fm-2', fmName: 'Jordan FM', partials: 1, walked: 1 }),
    ]));
    expect(report.byApprover).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'desk', userId: 'user-1', userName: 'Riley Desk', hits: 1, misses: 2 }),
      expect.objectContaining({ type: 'auto', userId: null, userName: null, partials: 1 }),
    ]));
  });

  test('lender filter and an empty window leave the rates empty', () => {
    const canyon = aggregateAccuracy(rows, { lenderId: 'lender-b' });
    expect(canyon.totals.outcomes).toBe(2);
    expect(canyon.hitRate).toBe(0);
    const empty = aggregateAccuracy(rows, { from: new Date('2020-01-01'), to: new Date('2020-01-02') });
    expect(empty.hitRate).toBeNull();
    expect(empty.totals.scored).toBe(0);
    expect(empty.recentMisses).toEqual([]);
  });
});

describe('lender track record and ranking', () => {
  test('LTV bands and rule buckets', () => {
    expect(ltvBand(100)).toBe('<=100');
    expect(ltvBand(100.01)).toBe('100-115');
    expect(ltvBand(115)).toBe('100-115');
    expect(ltvBand(125)).toBe('115-125');
    expect(ltvBand(135)).toBe('125-135');
    expect(ltvBand(135.01)).toBe('>135');
    expect(ltvBand(null)).toBe('unknown');
    expect(similarityBucket(['rule-b', 'rule-a'], 140).label).toBe('rule:rule-a+rule-b');
    expect(similarityBucket([], 110).label).toBe('100-115');
  });

  test('same rule bucket beats LTV, and the dollar gap prefers payment', () => {
    const rows = [
      row({ dealId: 'a' }, { lender: { id: 'lender-a', name: 'Alpine' }, ltv: 90, payment: 400, amountFinanced: 20000, appliedRules: [{ id: 'rule-1', version: 1 }] }, { result: 'approved_as_is', payment: 410, amountFinanced: 21000 }),
      row({ dealId: 'b' }, { id: 'p-b', lender: { id: 'lender-a', name: 'Alpine' }, ltv: 150, payment: 400, appliedRules: [{ id: 'rule-1', version: 2 }] }, { result: 'countered', payment: 460 }),
      row({ dealId: 'c' }, { id: 'p-c', lender: { id: 'lender-a', name: 'Alpine' }, ltv: 90, appliedRules: [], payment: null, amountFinanced: 20000 }, { result: 'declined', payment: null, amountFinanced: 22000 }),
      row({ dealId: 'w' }, { id: 'p-w', lender: { id: 'lender-a', name: 'Alpine' }, appliedRules: [{ id: 'rule-1', version: 1 }], payment: 400 }, { result: 'customer_walked', payment: 900 }),
    ];
    const index = buildTrackIndex(rows);
    const ruled = index.get('lender-a|rule:rule-1')!;
    expect(ruled).toMatchObject({ approvedAsIs: 1, partial: 1, miss: 0, sampleSize: 2, total: 3, bucket: 'rule:rule-1' });
    expect(ruled.avgDeltaDollars).toBe(35);
    const ltv = index.get('lender-a|ltv:<=100')!;
    expect(ltv).toMatchObject({ miss: 1, sampleSize: 1, avgDeltaDollars: 2000, bucket: '<=100' });

    const match = { lenderId: 'lender-a', name: 'Alpine', fit: 'good' as const, score: 40, rate: 6, appliedRules: [{ id: 'rule-1', version: 9 }] };
    expect(applyTrackRecords([match], index, 150)[0].trackRecord.bucket).toBe('rule:rule-1');
    expect(applyTrackRecords([{ ...match, appliedRules: [] }], index, 90)[0].trackRecord.bucket).toBe('<=100');
  });

  test('a strong record nudges ranking without overriding eligibility or a wide rate gap', () => {
    const strong = { approvedAsIs: 5, partial: 0, miss: 0, total: 5, sampleSize: 5, avgDeltaDollars: 0, bucket: '<=100' };
    const poor = { approvedAsIs: 0, partial: 0, miss: 5, total: 5, sampleSize: 5, avgDeltaDollars: 80, bucket: '<=100' };
    const thin = { ...strong, sampleSize: TRACK_RECORD_MIN_SAMPLE - 1, approvedAsIs: 4, total: 4 };
    expect(trackRecordNudge(strong)).toBe(5);
    expect(trackRecordNudge(poor)).toBe(-5);
    expect(trackRecordNudge(thin)).toBe(0);
    expect(trackRecordNudge({ ...strong, sampleSize: 5, approvedAsIs: 0, partial: 5, miss: 0 })).toBe(-5);

    const index = new Map<string, typeof strong>([
      ['fast|ltv:<=100', strong],
      ['slow|ltv:<=100', poor],
    ]);
    const matches = [
      { lenderId: 'slow', name: 'Slow', fit: 'good', score: 80, rate: 5.2, appliedRules: [] as { id: string }[] },
      { lenderId: 'fast', name: 'Fast', fit: 'good', score: 10, rate: 5.2, appliedRules: [] },
      { lenderId: 'fast', name: 'Fast Fail', fit: 'fail', score: 0, rate: 1, appliedRules: [] },
    ];
    const ranked = applyTrackRecords(matches, index, 100);
    expect(ranked.map((match) => match.name)).toEqual(['Fast', 'Slow', 'Fast Fail']);
    expect(ranked[2].fit).toBe('fail');
    expect(matches[2].fit).toBe('fail');
    expect((matches[0] as { trackRecord?: unknown }).trackRecord).toBeUndefined();

    const wide = applyTrackRecords(
      [
        { lenderId: 'slow', name: 'Cheap', fit: 'strong', score: 10, rate: 5, eligibility: { rankingAdjustment: 0 } },
        { lenderId: 'fast', name: 'Dear', fit: 'strong', score: 90, rate: 6, eligibility: { rankingAdjustment: 0 } },
      ],
      index,
      100,
    );
    expect(wide.map((match) => match.name)).toEqual(['Cheap', 'Dear']);

    const adjusted = applyTrackRecords(
      [
        { lenderId: 'fast', name: 'Boosted', fit: 'good', score: 10, rate: 9, eligibility: { rankingAdjustment: 4 } },
        { lenderId: 'slow', name: 'Plain', fit: 'good', score: 90, rate: 4, eligibility: { rankingAdjustment: 0 } },
      ],
      index,
      100,
    );
    expect(adjusted.map((match) => match.name)).toEqual(['Boosted', 'Plain']);
  });
});

describe('desk week', () => {
  test('Monday through Sunday in America/Denver', () => {
    const winter = denverWeekRange(new Date('2026-12-19T15:00:00.000Z'));
    expect(winter.from.toISOString()).toBe('2026-12-14T07:00:00.000Z');
    expect(winter.to.toISOString()).toBe('2026-12-21T06:59:59.999Z');
    const summer = denverWeekRange(new Date('2026-07-15T18:00:00.000Z'));
    expect(summer.from.toISOString()).toBe('2026-07-13T06:00:00.000Z');
    expect(summer.to.toISOString()).toBe('2026-07-20T05:59:59.999Z');

    const summary = weekSummary(
      [
        row({}, {}, { result: 'approved_as_is', recordedAt: '2026-12-16T18:00:00.000Z', payment: 400 }),
        row({ dealId: 'old' }, { id: 'old' }, { result: 'declined', recordedAt: '2026-12-01T18:00:00.000Z' }),
        row({ dealId: 'walk' }, { id: 'walk' }, { result: 'customer_walked', recordedAt: '2026-12-18T18:00:00.000Z' }),
      ],
      new Date('2026-12-19T15:00:00.000Z'),
    );
    expect(summary).toMatchObject({ range: 'week', timezone: 'America/Denver', hits: 1, partials: 0, misses: 0, walked: 1, scored: 1, hitRate: 1 });
  });
});

describe('rule review flag', () => {
  const rule = { _id: 'rule-1', minScore: 640, maxLtv: 125, status: 'active', active: true, history: [{ action: 'seeded', reason: 'Seeded' }] };

  test('a miss or counter flags the applied rule and leaves the rule body alone', () => {
    const flagged = flagRuleForOutcome(rule, { ruleIds: ['rule-1'], dealId: 'deal-9', dealNumber: 9, result: 'declined', reasonCode: 'ltv_too_high', now: new Date('2026-12-18T00:00:00.000Z') });
    expect(flagged.changed).toBe(true);
    expect(flagged.rule.needsReview).toBe(true);
    expect(flagged.rule.reviewDealId).toBe('deal-9');
    expect(flagged.rule.reviewReason).toMatch(/Deal #9/);
    expect(flagged.rule.history).toHaveLength(2);
    expect(flagged.rule.history[1].action).toBe('needs_review');
    expect(ruleBody(flagged.rule)).toEqual(ruleBody(rule));
    expect(rule.history).toHaveLength(1);
    expect(rule.needsReview).toBeUndefined();
    expect(flagRuleForOutcome(flagged.rule, { ruleIds: ['rule-1'], dealId: 'deal-9', dealNumber: 9, result: 'countered' }).changed).toBe(false);

    const countered = flagRuleForOutcome(rule, { ruleIds: ['rule-1'], dealId: 'deal-2', dealNumber: 2, result: 'countered' });
    expect(countered.changed).toBe(true);
    expect(flagRuleForOutcome(rule, { ruleIds: ['rule-1'], dealId: 'deal-2', dealNumber: 2, result: 'approved_as_is' }).changed).toBe(false);
    expect(flagRuleForOutcome(rule, { ruleIds: ['other'], dealId: 'deal-2', dealNumber: 2, result: 'declined' }).changed).toBe(false);
    expect(flagRuleForOutcome(rule, { ruleIds: ['rule-1'], dealId: 'deal-2', dealNumber: 2, result: 'customer_walked' }).changed).toBe(false);
  });

  test('clearing the flag appends history and does not change the rule', () => {
    const flagged = flagRuleForOutcome(rule, { ruleIds: ['rule-1'], dealId: 'deal-9', dealNumber: 9, result: 'declined' }).rule;
    const cleared = clearRuleReview(flagged, { id: 'admin-1', name: 'Avery' }, 'Checked with the rep', new Date('2026-12-19T00:00:00.000Z'));
    expect(cleared.changed).toBe(true);
    expect(cleared.rule.needsReview).toBe(false);
    expect(cleared.rule.minScore).toBe(640);
    expect(cleared.rule.maxLtv).toBe(125);
    expect(cleared.rule.history.at(-1)).toMatchObject({ action: 'review_cleared', actorId: 'admin-1', reason: 'Checked with the rep' });
    expect(flagged.needsReview).toBe(true);
    expect(clearRuleReview(rule, { id: 'admin-1', name: 'Avery' }).changed).toBe(false);

    process.env[FLAG] = 'off';
    expect(reviewedRuleAfterVerify(flagged, { id: 'admin-1', name: 'Avery' })).toBe(flagged);
    delete process.env[FLAG];
    expect(reviewedRuleAfterVerify(flagged, { id: 'admin-1', name: 'Avery' }).needsReview).toBe(false);
  });
});

describe('prediction immutability', () => {
  const deal = {
    _id: 'deal-1',
    dealNumber: 41,
    selectedLender: { lenderId: 'lender-a', name: 'Alpine', rate: 6.5, term: 60, payment: 389, appliedRules: [{ id: 'rule-1', version: 2 }] },
    fourSquare: { downPayment: 1500 },
    analysis: { amountFinanced: 21000, ltv: 108, readiness: 77, estRate: 9 },
    vehicle: { bookValue: 20000, bookSource: 'Black Book' },
  };

  test('a frozen prediction cannot be edited, and a re-approval is a new record', () => {
    const first = buildPrediction(deal, { id: 'user-1', name: 'Riley Desk' }, false, new Date('2026-12-10T15:00:00.000Z'));
    expect(first).toMatchObject({
      dealId: 'deal-1',
      dealNumber: 41,
      predictedBy: { id: 'user-1', name: 'Riley Desk' },
      approverType: 'desk',
      lender: { id: 'lender-a', name: 'Alpine' },
      rate: 6.5,
      term: 60,
      payment: 389,
      down: 1500,
      amountFinanced: 21000,
      ltv: 108,
      bookValue: 20000,
      bookSource: 'Black Book',
      readiness: 77,
      appliedRules: [{ id: 'rule-1', version: 2 }],
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.appliedRules)).toBe(true);
    expect(() => {
      (first as { rate: number }).rate = 99;
    }).toThrow();
    expect(() => first.appliedRules.push({ id: 'x', version: 1 })).toThrow();

    const again = buildPrediction({ ...deal, analysis: { ...deal.analysis, ltv: 130 } }, null, false, new Date('2026-12-11T15:00:00.000Z'));
    expect(again.predictedBy).toBe('auto');
    expect(again.approverType).toBe('auto');
    expect(again.ltv).toBe(130);
    expect(first.ltv).toBe(108);
    expect(approverTypeFor({ id: 'user-1' }, true)).toBe('manual');

    const automatic = buildPrediction(deal, { id: 'auto', name: 'Auto' }, false, new Date('2026-12-19T12:00:00.000Z'));
    expect(automatic.predictedBy).toBe('auto');
    expect(automatic.approverType).toBe('auto');
    expect(approverTypeFor({ id: 'auto', name: 'Auto' }, false)).toBe('auto');
  });

  test('outcome history appends, and the model rejects prediction updates and deletes', () => {
    const prior = freezeDeep([{ result: 'declined', payment: 100 }]);
    const next = appendOutcomeVersion(prior, { result: 'approved_as_is', payment: 90 });
    expect(next).toHaveLength(2);
    expect(prior).toHaveLength(1);
    expect(() => {
      (next[0] as { payment: number }).payment = 1;
    }).toThrow();
    expect(prior[0].payment).toBe(100);

    expect(() => assertPredictionOp('insert')).not.toThrow();
    expect(() => assertPredictionOp('update')).toThrow(/immutable/);
    expect(() => assertPredictionOp('delete')).toThrow(/immutable/);
    const pres = (DealDeskApprovalPrediction.schema as any).s.hooks._pres as Map<string, unknown[]>;
    expect(pres.get('updateOne')?.length).toBeGreaterThan(0);
    expect(pres.get('deleteOne')?.length).toBeGreaterThan(0);
    expect(pres.get('findOneAndUpdate')?.length).toBeGreaterThan(0);
  });

  test('only a new approval for F&I freezes a prediction', () => {
    expect(shouldFreezePrediction('structured', 'ready_for_fi')).toBe(true);
    expect(shouldFreezePrediction('processing', 'ready_for_fi')).toBe(true);
    expect(shouldFreezePrediction('offered', 'ready_for_fi')).toBe(false);
    expect(shouldFreezePrediction('working', 'ready_for_fi')).toBe(false);
    expect(shouldFreezePrediction('in_fi', 'ready_for_fi')).toBe(false);
    expect(shouldRequestOutcome({ to: 'signed' })).toBe(true);
    expect(shouldRequestOutcome({ to: 'funded' })).toBe(true);
    expect(shouldRequestOutcome({ dead: true })).toBe(true);
    expect(shouldRequestOutcome({ to: 'cancelled' })).toBe(false);
  });
});

describe('flag off', () => {
  test('false, 0, off, and no disable tracking; unset stays on', () => {
    delete process.env[FLAG];
    expect(approvalTrackingEnabled()).toBe(true);
    for (const value of ['false', '0', 'off', 'no', ' OFF ']) {
      process.env[FLAG] = value;
      expect(approvalTrackingEnabled()).toBe(false);
    }
  });

  test('stage changes and ranking do nothing while the flag is off', async () => {
    process.env[FLAG] = 'off';
    const deps: ApprovalTrackingDeps = {
      insertPrediction: jest.fn(),
      outcomeExists: jest.fn(),
      setOutcomePending: jest.fn(),
      notifyOutcomePending: jest.fn(),
    };
    const deal = { _id: 'deal-1', organizationId: 'org-1', dealNumber: 1, stage: 'structured' };
    await expect(trackApprovalTransition({ deal, from: 'structured', to: 'ready_for_fi', actor: { id: 'u', name: 'Riley' } }, deps)).resolves.toEqual({ enabled: false });
    await expect(trackApprovalTransition({ deal, from: 'in_fi', to: 'signed', actor: null }, deps)).resolves.toEqual({ enabled: false });
    expect(deps.insertPrediction).not.toHaveBeenCalled();
    expect(deps.setOutcomePending).not.toHaveBeenCalled();
    expect(deps.notifyOutcomePending).not.toHaveBeenCalled();

    const matches = [{ lenderId: 'lender-a', name: 'Alpine', fit: 'good', score: 20, rate: 6 }];
    expect(decorateMatchesIfEnabled(matches, new Map(), 100, false)).toBe(matches);

    const summary = toDealSummary({ _id: 'deal-1', dealNumber: 1, customer: {}, fourSquare: {}, outcomePending: true });
    expect(summary.outcomePending).toBeUndefined();
    expect(toDealDetail({ _id: 'deal-1', dealNumber: 1, customer: {}, fourSquare: {} }).currentPrediction).toBeUndefined();
  });

  test('the flag on records a prediction and shows the pending outcome on the deal', async () => {
    const deps: ApprovalTrackingDeps = {
      insertPrediction: jest.fn(async () => undefined),
      outcomeExists: jest.fn(async () => false),
      setOutcomePending: jest.fn(async (deal, pending) => {
        deal.outcomePending = pending;
      }),
      notifyOutcomePending: jest.fn(async () => undefined),
    };
    const deal = { _id: 'deal-1', organizationId: 'org-1', dealNumber: 7, stage: 'ready_for_fi', analysis: { readiness: 80, amountFinanced: 10000 }, fourSquare: {}, vehicle: {} };
    const approved = await trackApprovalTransition({ deal, from: 'structured', to: 'ready_for_fi', actor: { id: 'u', name: 'Riley' } }, deps);
    expect(approved).toEqual({ enabled: true, prediction: true, outcomePending: false });
    expect(deps.insertPrediction).toHaveBeenCalledTimes(1);
    const snapshot = (deps.insertPrediction as jest.Mock).mock.calls[0][0] as PredictionSnapshot;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.predictedBy).toEqual({ id: 'u', name: 'Riley' });

    const rotated = await trackApprovalTransition({ deal, from: 'offered', to: 'ready_for_fi', actor: null }, deps);
    expect(rotated.prediction).toBe(false);
    expect(deps.insertPrediction).toHaveBeenCalledTimes(1);

    deal.stage = 'signed';
    const pending = await trackApprovalTransition({ deal, from: 'in_fi', to: 'signed', actor: { id: 'fm', name: 'Dana' } }, deps);
    expect(pending.outcomePending).toBe(true);
    expect(deps.notifyOutcomePending).toHaveBeenCalledTimes(1);
    expect(deal.outcomePending).toBe(true);

    const summary = toDealSummary(deal);
    expect(summary.outcomePending).toBe(true);
    const detail = toDealDetail(deal, { approval: { currentPrediction: snapshot, outcome: { result: 'declined', classification: 'miss' } } });
    expect(detail.currentPrediction).toMatchObject({ dealNumber: 7 });
    expect(detail.outcome).toMatchObject({ result: 'declined', classification: 'miss' });
  });
});
