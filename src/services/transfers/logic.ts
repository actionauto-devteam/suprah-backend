/**
 * Vehicle Transfers — pure helpers (no database), unit tested.
 */

export type LineItem = {
  id: string;
  status: string;
  urgent?: boolean;
  priority: number;
  requestedAt: Date | string;
  startedAt?: Date | string | null;
};

const t = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);

/**
 * The order shown on the board and taken by "Up next":
 * in progress first (longest running at the top), then waiting —
 * urgent first, then by priority (request time unless a manager moved it).
 */
export function compareLine(a: LineItem, b: LineItem): number {
  const rank = (x: LineItem) => (x.status === 'in_progress' ? 0 : x.status === 'waiting' ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.status === 'in_progress') return t(a.startedAt) - t(b.startedAt);
  if (!!a.urgent !== !!b.urgent) return a.urgent ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return t(a.requestedAt) - t(b.requestedAt);
}

export function sortLine<T extends LineItem>(items: T[]): T[] {
  return items.slice().sort(compareLine);
}

/**
 * New priority for a waiting item a manager moves.
 * `line` is that location's waiting items in board order (same urgency group is
 * not required — moving past an urgent item just changes priority, urgency still wins).
 * Returns null when the move does nothing.
 */
export function priorityForMove(line: LineItem[], id: string, direction: 'up' | 'down' | 'top' | 'bottom'): number | null {
  const waiting = sortLine(line.filter((x) => x.status === 'waiting'));
  const i = waiting.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const me = waiting[i];
  // only reorder among items with the same urgency — urgency is its own toggle
  const peers = waiting.filter((x) => !!x.urgent === !!me.urgent);
  const j = peers.findIndex((x) => x.id === id);
  if (direction === 'top') return j === 0 ? null : peers[0].priority - 1000;
  if (direction === 'bottom') return j === peers.length - 1 ? null : peers[peers.length - 1].priority + 1000;
  if (direction === 'up') {
    if (j === 0) return null;
    const above = peers[j - 1];
    const twoAbove = peers[j - 2];
    // land between the two items above (or just ahead of the first)
    return twoAbove ? (twoAbove.priority + above.priority) / 2 : above.priority - 1000;
  }
  if (j === peers.length - 1) return null;
  const below = peers[j + 1];
  const twoBelow = peers[j + 2];
  return twoBelow ? (below.priority + twoBelow.priority) / 2 : below.priority + 1000;
}

/**
 * Cleans what the rep typed and guesses whether it is a VIN (full, or the
 * last 6 — almost always digits) or a stock # (e.g. L1234, M5678).
 * The client can override the guess.
 */
export function normalizeVehicleRef(raw: string, hint?: 'vin' | 'stock'): { ref: string; refType: 'vin' | 'stock' } {
  const ref = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 17);
  if (hint) return { ref, refType: hint };
  const looksVin = ref.length === 17 || /^\d{6}$/.test(ref) || (ref.length === 6 && /^[A-Z0-9]\d{5}$/.test(ref) && !/^[LM]/.test(ref));
  return { ref, refType: looksVin ? 'vin' : 'stock' };
}

/* ───────────────────────── stats for coaching ───────────────────────── */

export type StatInput = {
  status: string;
  locationKey: string;
  requestedAt: Date | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  tech?: { id?: unknown; name?: string } | null;
};

export type TechStat = {
  techId: string;
  name: string;
  count: number;
  avgTransferMin: number;
  medianTransferMin: number;
  fastestMin: number;
  slowestMin: number;
  overTarget: number;
};

const minutes = (ms: number) => Math.round((ms / 60000) * 10) / 10;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function transferStats(items: StatInput[], targetTransferMinutes = 15) {
  const done = items.filter((x) => x.status === 'done' && x.startedAt && x.completedAt);
  const started = items.filter((x) => x.startedAt);
  const waits = started.map((x) => t(x.startedAt) - t(x.requestedAt)).filter((x) => x >= 0);
  const transfers = done.map((x) => t(x.completedAt) - t(x.startedAt)).filter((x) => x >= 0);

  const byTech = new Map<string, { name: string; ms: number[] }>();
  for (const x of done) {
    const id = String(x.tech?.id || 'unknown');
    const row = byTech.get(id) || { name: x.tech?.name || 'Unknown', ms: [] };
    row.ms.push(t(x.completedAt) - t(x.startedAt));
    byTech.set(id, row);
  }
  const techs: TechStat[] = [...byTech.entries()]
    .map(([techId, r]) => ({
      techId,
      name: r.name,
      count: r.ms.length,
      avgTransferMin: minutes(avg(r.ms)),
      medianTransferMin: minutes(median(r.ms)),
      fastestMin: minutes(Math.min(...r.ms)),
      slowestMin: minutes(Math.max(...r.ms)),
      overTarget: r.ms.filter((ms) => ms > targetTransferMinutes * 60000).length,
    }))
    .sort((a, b) => b.count - a.count || a.avgTransferMin - b.avgTransferMin);

  const byLocation = new Map<string, { count: number; waits: number[] }>();
  for (const x of started) {
    const row = byLocation.get(x.locationKey) || { count: 0, waits: [] };
    row.count++;
    row.waits.push(t(x.startedAt) - t(x.requestedAt));
    byLocation.set(x.locationKey, row);
  }

  return {
    completed: done.length,
    cancelled: items.filter((x) => x.status === 'cancelled').length,
    avgWaitMin: minutes(avg(waits)),
    avgTransferMin: minutes(avg(transfers)),
    medianTransferMin: minutes(median(transfers)),
    techs,
    locations: [...byLocation.entries()].map(([key, r]) => ({ key, started: r.count, avgWaitMin: minutes(avg(r.waits)) })),
  };
}
