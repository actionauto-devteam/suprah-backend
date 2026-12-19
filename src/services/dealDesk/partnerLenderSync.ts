/**
 * Push code partner sheets into each org's stored lender list.
 *
 * Deal Builder and Settings read `dealdesk_lenders`, not partnerLenders.ts.
 * A sheet added only in code stays invisible until this sync inserts it.
 *
 * Match order: partnerKey, then normalized name or alias.
 * Insert a missing partner. Update a matched partner unless Settings edited
 * it after the sheet's effective date. Never delete, disable, or rename a
 * lender someone added by hand. `active` is left alone on an existing record.
 */
import { Types } from 'mongoose';
import { DealDeskLender, DealDeskSettings } from '../../models/DealDeskSupport.model';
import { PARTNER_LENDERS } from './partnerLenders';
import type { LenderProgram } from './lenderTypes';

export interface StoredLender {
  _id?: unknown;
  name?: string;
  partnerKey?: string;
  active?: boolean;
  effectiveDate?: string;
  manualEditedAt?: Date | string | null;
  states?: string[];
}

export type SyncAction = 'insert' | 'update' | 'keep';

export interface SyncPlanRow {
  partnerKey: string;
  name: string;
  action: SyncAction;
  matchId?: string;
  reason: string;
}

const ALIASES: Record<string, string[]> = {
  uccu: ['uccu', 'utah community credit union', 'utah community cu', 'utah community'],
  'elko-fcu': ['elko', 'efcu', 'elko federal credit union', 'elko fcu'],
  'america-first-cu': ['america first', 'america first credit union', 'afcu'],
  'mountain-america-cu': ['mountain america', 'mountain america credit union', 'macu'],
  'goldenwest-cu': ['goldenwest', 'goldenwest credit union', 'gwcu', 'usu credit union'],
  'canyon-view-cu': ['canyon view', 'canyon view credit union', 'canyon view federal credit union'],
  'alpine-fcu': ['alpine', 'alpine federal credit union', 'alpine fcu'],
  'cyprus-cu': ['cyprus', 'cyprus credit union', 'cyprus federal credit union'],
  'members-first-cu': ['members first', 'members first credit union'],
  'jordan-cu': ['jordan', 'jordan credit union', 'jordan federal credit union'],
  'oe-fcu': ['oe federal', 'oe fcu', 'operating engineers'],
  'haven-cu': ['haven', 'haven credit union', 'american united'],
  'deseret-first-cu': ['deseret first', 'deseret first credit union', 'dfcu'],
  'eastern-utah-ccu': ['eastern utah', 'eastern utah community credit union'],
  'cu-of-colorado': ['credit union of colorado', 'cu of colorado'],
  'elevate-cu': ['elevate', 'elevate credit union'],
  'granite-cu': ['granite', 'granite credit union'],
  'hercules-ffcu': ['hercules', 'hercules first federal credit union', 'hercules ffcu'],
  'ridgeline-fcu': ['ridgeline', 'ridgeline federal credit union'],
};

export function normalizeLenderName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function aliasHit(partnerKey: string, programName: string, storedName: string): boolean {
  const stored = normalizeLenderName(storedName);
  if (!stored) return false;
  if (stored === normalizeLenderName(programName)) return true;
  const aliases = ALIASES[partnerKey] || [];
  return aliases.some((alias) => stored === alias || stored.includes(alias));
}

export function findStoredPartner(program: LenderProgram, stored: StoredLender[]): StoredLender | undefined {
  const key = program.partnerKey;
  if (key) {
    const byKey = stored.find((row) => row.partnerKey === key);
    if (byKey) return byKey;
  }
  return stored.find((row) => !row.partnerKey || row.partnerKey === key ? aliasHit(key || '', program.name, row.name || '') : false);
}

function editedAfterSheet(row: StoredLender, effectiveDate?: string): boolean {
  if (!row.manualEditedAt || !effectiveDate) return false;
  const edited = new Date(row.manualEditedAt).getTime();
  const sheet = Date.parse(`${effectiveDate}T23:59:59Z`);
  return Number.isFinite(edited) && Number.isFinite(sheet) && edited > sheet;
}

/** Decide insert / update / keep for one org. Pure, so tests do not need Mongo. */
export function planPartnerSync(stored: StoredLender[], programs: LenderProgram[] = PARTNER_LENDERS): SyncPlanRow[] {
  const used = new Set<string>();
  return programs.map((program) => {
    const key = program.partnerKey || program.name;
    const match = findStoredPartner(program, stored.filter((row) => !row._id || !used.has(String(row._id))));
    if (!match) return { partnerKey: key, name: program.name, action: 'insert', reason: 'not in the org lender list' };
    if (match._id) used.add(String(match._id));
    if (editedAfterSheet(match, program.effectiveDate)) {
      return { partnerKey: key, name: program.name, action: 'keep', matchId: String(match._id), reason: 'Settings edit is newer than the sheet' };
    }
    return { partnerKey: key, name: program.name, action: 'update', matchId: String(match._id), reason: 'sheet is current' };
  });
}

const SHEET_FIELDS = [
  'name', 'type', 'partnerKey', 'source', 'effectiveDate', 'scoreModel', 'estimateOnly', 'firstTimeBuyerAllowed',
  'dtiCapMode', 'minScore', 'maxMileage', 'maxVehicleAge', 'minYear', 'minAmount', 'maxAmount', 'minTerm', 'maxTerm',
  'maxDti', 'maxPti', 'maxOtdLtv', 'maxRate', 'minIncome', 'processingFee', 'flatMax', 'flatMinAmount', 'tiers',
  'rateAdds', 'ltvOverageAdds', 'termMileageCaps', 'flats', 'states', 'valuation', 'contact', 'lienholder', 'notes',
] as const;

function sheetSet(program: LenderProgram): Record<string, unknown> {
  const set: Record<string, unknown> = { partnerSheetSyncedAt: new Date() };
  for (const field of SHEET_FIELDS) {
    const value = (program as unknown as Record<string, unknown>)[field];
    if (value !== undefined) set[field] = value;
  }
  return set;
}

function sheetUnset(program: LenderProgram): Record<string, ''> {
  const unset: Record<string, ''> = {};
  for (const field of SHEET_FIELDS) {
    if ((program as unknown as Record<string, unknown>)[field] === undefined) unset[field] = '';
  }
  return unset;
}

export async function syncPartnerLendersForOrg(orgId: string): Promise<{ inserted: string[]; updated: string[]; kept: string[] }> {
  const organizationId = new Types.ObjectId(orgId);
  const stored = (await DealDeskLender.find({ organizationId }).lean()) as StoredLender[];
  const plan = planPartnerSync(stored);
  const inserted: string[] = [];
  const updated: string[] = [];
  const kept: string[] = [];
  for (const row of plan) {
    const program = PARTNER_LENDERS.find((item) => (item.partnerKey || item.name) === row.partnerKey);
    if (!program) continue;
    if (row.action === 'keep') {
      kept.push(row.name);
      continue;
    }
    if (row.action === 'insert') {
      await DealDeskLender.create({ ...sheetSet(program), organizationId, active: program.active !== false });
      inserted.push(row.name);
      continue;
    }
    const unset = sheetUnset(program);
    await DealDeskLender.updateOne(
      { _id: row.matchId, organizationId },
      { $set: sheetSet(program), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    );
    updated.push(row.name);
  }
  return { inserted, updated, kept };
}

/** Sync every org that already uses Deal Desk lenders or settings. */
export async function syncPartnerLendersOnStartup(): Promise<void> {
  const [lenderOrgs, settingOrgs] = await Promise.all([
    DealDeskLender.distinct('organizationId'),
    DealDeskSettings.distinct('organizationId'),
  ]);
  const orgIds = [...new Set([...lenderOrgs, ...settingOrgs].map((id) => String(id)))];
  for (const orgId of orgIds) {
    const result = await syncPartnerLendersForOrg(orgId);
    if (result.inserted.length || result.updated.length) {
      console.log(`[deal-desk] partner sheets synced for ${orgId}: +${result.inserted.length} inserted, ${result.updated.length} updated, ${result.kept.length} kept`);
    }
  }
}
