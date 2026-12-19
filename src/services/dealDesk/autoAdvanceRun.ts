/**
 * One pass of auto-advance, with the database and the Deal Builder injected
 * so the stage rules can be tested without Mongo.
 */
import { autoAdvanceNote, decideAdvance, isAutoForward, makeAutoHistory, type AdvanceDecision } from './autoAdvanceDecision';

function withContext(from: any, to: any) {
  if (!to) return to;
  if (from?.autoAdvanceHoldContext) to.autoAdvanceHoldContext = from.autoAdvanceHoldContext;
  if (from?.threadMessages) to.threadMessages = from.threadMessages;
  return to;
}

export interface AutoAdvanceDeps {
  enabled: () => boolean;
  minReadiness: () => number;
  move: (deal: any, to: 'picked_up' | 'ready_for_fi', entry: ReturnType<typeof makeAutoHistory>, note: string) => Promise<any>;
  selectLender: (deal: any, lender: any) => Promise<any>;
  runBuilder: (deal: any) => Promise<void>;
  notifyReady: (deal: any) => Promise<void>;
  draftSigning: (deal: any) => Promise<void>;
  saveStatus: (deal: any, decision: AdvanceDecision) => Promise<void>;
}

export async function runAutoAdvanceLoop(deal: any, deps: AutoAdvanceDeps, steps = 0): Promise<any> {
  if (!deal || steps > 4) return deal;
  if (!deps.enabled()) return deal;
  const decision = decideAdvance(deal, { minReadiness: deps.minReadiness() });
  if (decision.action === 'move' && decision.to) {
    if (!isAutoForward(deal.stage, decision.to)) return deal;
    const lenderId = decision.to === 'ready_for_fi' ? (deal.selectedLender?.lenderId ? String(deal.selectedLender.lenderId) : null) : null;
    const entry = makeAutoHistory({
      from: deal.stage,
      to: decision.to,
      reasons: decision.reasons,
      readiness: typeof deal.analysis?.readiness === 'number' ? deal.analysis.readiness : null,
      lenderId,
    });
    const note = autoAdvanceNote(entry, deal);
    const updated = withContext(deal, await deps.move(deal, decision.to, entry, note));
    if (!updated) return deal;
    if (decision.to === 'ready_for_fi') {
      await deps.notifyReady(updated);
      await deps.draftSigning(updated);
      return updated;
    }
    return runAutoAdvanceLoop(updated, deps, steps + 1);
  }
  if (decision.action === 'select_lender' && decision.lender) {
    const updated = withContext(deal, await deps.selectLender(deal, decision.lender));
    if (!updated) return deal;
    return runAutoAdvanceLoop(updated, deps, steps + 1);
  }
  if (decision.action === 'run_builder') {
    await deps.runBuilder(deal);
    return deal;
  }
  await deps.saveStatus(deal, decision);
  return deal;
}
