/**
 * Real-time fan-out for the Deal Desk (socket.io namespace "/deal-desk").
 *
 * Rooms:
 *   org:<orgId>:staff   reviewers, FMs and managers — the whole queue
 *   user:<userId>       a person's own deals, offers and alerts
 *   deal:<dealId>       anyone with the deal workspace open (thread, detail)
 *   org:<orgId>:transfers  everyone in the org — the vehicle transfer line
 */
import { toDealSummary, toMessageDTO } from './serialize';
import { duplicateStockWarningEnabled, normalizeStockNumber } from './duplicateStock';
import { findOpenDuplicateStock } from './duplicateStockQuery';
import { attachDcContractedAlert, dcContractedAlertLookupNeeded } from './dcContractedAlert';
import { attachDcMismatchWarning, dcMismatchLookupNeeded } from './dcMismatchWarning';

type Nsp = {
  to: (room: string | string[]) => { emit: (event: string, payload: unknown) => void };
};

let nsp: Nsp | null = null;

export function setDealDeskNamespace(namespace: Nsp) {
  nsp = namespace;
}

export const rooms = {
  staff: (orgId: string) => `org:${orgId}:staff`,
  user: (userId: string) => `user:${userId}`,
  deal: (dealId: string) => `deal:${dealId}`,
  transfers: (orgId: string) => `org:${orgId}:transfers`,
};

function safeEmit(targets: string[], event: string, payload: unknown) {
  if (!nsp || !targets.length) return;
  try {
    nsp.to(targets).emit(event, payload);
  } catch (err) {
    console.error('[deal-desk] socket emit failed', event, err);
  }
}

/** Broadcast a deal change to the queue (staff), its salesperson, and open workspaces. */
export function emitDealChanged(deal: any, reason = 'updated') {
  const orgId = String(deal.organizationId);
  const targets = [rooms.staff(orgId), rooms.deal(String(deal._id))];
  if (deal.salesperson?.id) targets.push(rooms.user(String(deal.salesperson.id)));
  if (deal.createdBy?.id && String(deal.createdBy.id) !== String(deal.salesperson?.id)) targets.push(rooms.user(String(deal.createdBy.id)));
  const send = (summary: ReturnType<typeof toDealSummary>) => safeEmit(targets, 'deal:upsert', { reason, deal: summary });
  const emitRest = () => {
    if (!duplicateStockWarningEnabled()) {
      send(toDealSummary(deal));
      return;
    }
    // No stock number means there is nothing to match, so the card can update immediately.
    if (!normalizeStockNumber(deal.vehicle?.stockNumber)) {
      send(toDealSummary(deal, { hasDuplicateStock: false }));
      return;
    }
    void findOpenDuplicateStock({
      organizationId: deal.organizationId,
      stockNumber: deal.vehicle?.stockNumber,
      excludeDealId: deal._id,
    })
      .then((rows) => send(toDealSummary(deal, { hasDuplicateStock: rows.length > 0 })))
      .catch((err) => {
        console.error('[deal-desk] duplicate stock lookup failed', err);
        send(toDealSummary(deal, { hasDuplicateStock: false }));
      });
  };
  // Only wait on the DealersCloud lookup when it can actually change the card; otherwise
  // keep the original (synchronous) emit timing.
  if (!dcContractedAlertLookupNeeded(deal) && !dcMismatchLookupNeeded(deal)) {
    emitRest();
    return;
  }
  void Promise.all([
    dcContractedAlertLookupNeeded(deal)
      ? attachDcContractedAlert(deal).catch((err) => console.error('[deal-desk] DealersCloud contracted lookup failed', err))
      : Promise.resolve(),
    dcMismatchLookupNeeded(deal)
      ? attachDcMismatchWarning(deal).catch((err) => console.error('[deal-desk] DealersCloud mismatch lookup failed', err))
      : Promise.resolve(),
  ]).then(emitRest);
}

export function emitDealMessage(message: any) {
  safeEmit([rooms.deal(String(message.dealId))], 'deal:message', toMessageDTO(message));
}

export function emitToUser(userId: string, event: string, payload: unknown) {
  safeEmit([rooms.user(userId)], event, payload);
}

export function emitToStaff(orgId: string, event: string, payload: unknown) {
  safeEmit([rooms.staff(orgId)], event, payload);
}

/** Vehicle transfer line — everyone in the org sees it. */
export function emitTransfers(orgId: string, event: string, payload: unknown) {
  safeEmit([rooms.transfers(orgId)], event, payload);
}
