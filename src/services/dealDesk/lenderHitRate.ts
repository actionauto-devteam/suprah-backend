/**
 * Recent Deal Builder hit rate against DealersCloud funded or contracted deals.
 *
 * A hit is a DealersCloud finance outcome whose lender matches the Deal Builder
 * prediction for that deal. Read-only. Does not write to DealersCloud.
 */
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskApprovalPrediction } from '../../models/DealDeskApproval.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import { isDcContractedOrFunded } from './dcContractedAlert';
import { dcLenderName } from './cashDealChecks';
import { normalizeVin } from './inventoryMatcher';
import { normalizeStockNumber } from './duplicateStock';
import {
  HIT_RATE_FLOOR,
  HIT_RATE_MIN_SAMPLES,
  setDataDemotedLenders,
  unverifiedLenderRankingEnabled,
} from './unverifiedLenders';

export interface HitRateSample {
  predictedLender?: string | null;
  actualLender?: string | null;
}

export interface LenderHitRate {
  lender: string;
  samples: number;
  hits: number;
  hitRate: number;
}

function norm(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function lenderHitKey(value: unknown): string {
  const name = norm(value);
  if (!name) return '';
  if (name === 'macu' || name.includes('mountain america')) return 'mountain america';
  if (name === 'uccu' || name.includes('utah community')) return 'utah community';
  if (name === 'afcu' || name.includes('america first')) return 'america first';
  if (name.includes('ridgeline')) return 'ridgeline';
  if (name.includes('cyprus')) return 'cyprus';
  return name;
}

export function lendersAgree(predicted: unknown, actual: unknown): boolean {
  const left = lenderHitKey(predicted);
  const right = lenderHitKey(actual);
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

export function computeLenderHitRates(samples: HitRateSample[]): LenderHitRate[] {
  const tallies = new Map<string, { samples: number; hits: number }>();
  for (const sample of samples) {
    const lender = lenderHitKey(sample.predictedLender);
    if (!lender || !lenderHitKey(sample.actualLender)) continue;
    const row = tallies.get(lender) || { samples: 0, hits: 0 };
    row.samples += 1;
    if (lendersAgree(sample.predictedLender, sample.actualLender)) row.hits += 1;
    tallies.set(lender, row);
  }
  return [...tallies.entries()].map(([lender, row]) => ({
    lender,
    samples: row.samples,
    hits: row.hits,
    hitRate: row.samples ? row.hits / row.samples : 0,
  }));
}

export function lendersBelowHitRate(rates: LenderHitRate[], minSamples = HIT_RATE_MIN_SAMPLES, floor = HIT_RATE_FLOOR): string[] {
  return rates.filter((row) => row.samples >= minSamples && row.hitRate < floor).map((row) => row.lender);
}

const cache = new Map<string, { at: number; demoted: string[] }>();
const CACHE_MS = 5 * 60_000;

function orgId(value: unknown): Types.ObjectId | null {
  const raw = String(value || '');
  return Types.ObjectId.isValid(raw) ? new Types.ObjectId(raw) : null;
}

export async function refreshLenderHitRates(organizationId: unknown): Promise<string[]> {
  if (!unverifiedLenderRankingEnabled()) {
    setDataDemotedLenders([]);
    return [];
  }
  const org = orgId(organizationId);
  if (!org || mongoose.connection.readyState !== 1) return [];
  const key = String(org);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    setDataDemotedLenders(hit.demoted);
    return hit.demoted;
  }
  try {
    const [predictions, deals, rows] = await Promise.all([
      DealDeskApprovalPrediction.find({ organizationId: org }).sort({ predictedAt: -1 }).limit(400).lean(),
      DealDeskDeal.find({ organizationId: org, 'lenderMatches.0': { $exists: true }, 'duplicateOf.at': null })
        .select('dcDealNumber externalRefs vehicle.vin vehicle.stockNumber lenderMatches')
        .limit(400)
        .lean(),
      DealersCloudClosedDeal.find({ organizationId: org })
        .select('dealId vin stockNumber dealStatusText effectiveDealStatus dealTypeText lienHolderName bankName amountFinanced')
        .limit(800)
        .lean(),
    ]);
    const dcRows = (rows as any[]).filter(isDcContractedOrFunded);
    const samples: HitRateSample[] = [];
    const seen = new Set<string>();

    const dcFor = (deal: any) => {
      const dcId = String(deal?.dcDealNumber || deal?.externalRefs?.dealersCloud?.dealId || '').trim();
      if (dcId) {
        const byId = dcRows.find((row) => String(row.dealId || '') === dcId);
        if (byId) return byId;
      }
      const vin = normalizeVin(deal?.vehicle?.vin);
      if (vin) {
        const byVin = dcRows.find((row) => normalizeVin(row.vin) === vin);
        if (byVin) return byVin;
      }
      const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
      if (stock) return dcRows.find((row) => normalizeStockNumber(row.stockNumber) === stock) || null;
      return null;
    };

    const dealById = new Map((deals as any[]).map((deal) => [String(deal._id), deal]));
    for (const prediction of predictions as any[]) {
      const dealKey = String(prediction.dealId || '');
      if (!dealKey || seen.has(dealKey)) continue;
      const deal = dealById.get(dealKey);
      if (!deal) continue;
      const dc = dcFor(deal);
      const actual = dc ? dcLenderName(dc) : null;
      if (!prediction.lender?.name || !actual) continue;
      seen.add(dealKey);
      samples.push({ predictedLender: prediction.lender.name, actualLender: actual });
    }

    for (const deal of deals as any[]) {
      const dealKey = String(deal._id);
      if (seen.has(dealKey)) continue;
      const predicted = (deal.lenderMatches || []).find((match: any) => match?.fit !== 'fail')?.name;
      const dc = dcFor(deal);
      const actual = dc ? dcLenderName(dc) : null;
      if (!predicted || !actual) continue;
      seen.add(dealKey);
      samples.push({ predictedLender: predicted, actualLender: actual });
    }

    const demoted = lendersBelowHitRate(computeLenderHitRates(samples));
    cache.set(key, { at: Date.now(), demoted });
    setDataDemotedLenders(demoted);
    return demoted;
  } catch (err) {
    console.error('[deal-desk] lender hit rate lookup failed', err);
    return [];
  }
}
