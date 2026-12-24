/**
 * Finance-manager defaults. These are the rules Dillon Turner and Nicholas
 * Cable described. They are inserted only for lenders that already exist in
 * the org, matched by name, and never overwritten once an admin has a rule.
 *
 * Months Dillon did not give are stored as null. The ranking boost is one
 * sort step, not a rate.
 */
import type { LenderEligibilityRule } from './lenderEligibility';

export const FM_NOTES_SOURCE = { kind: 'fm_note' as const, reference: 'FM notes, Dec 18, 2026' };

/** One preference step in the ranking. Orgs can edit the number. */
export const FTB_ESTABLISHED_CREDIT_BOOST = 1;

const PROGRAM_MEMBERSHIP = 'Signing up for one of their programs makes the borrower eligible — no separate membership check';

export interface FmLenderSeed {
  key: 'america_first' | 'uccu' | 'canyon_view' | 'alpine' | 'oe_federal';
  rule: LenderEligibilityRule;
}

export const FM_LENDER_SEEDS: FmLenderSeed[] = [
  {
    key: 'america_first',
    rule: {
      source: FM_NOTES_SOURCE,
      shortName: 'America First',
      membershipRequired: false,
      membershipHow: PROGRAM_MEMBERSHIP,
      outOfState: 'in_person_only',
      firstTimeBuyer: { allowed: true },
      rankingAdjustments: { ftbWithEstablishedCredit: FTB_ESTABLISHED_CREDIT_BOOST },
    },
  },
  {
    key: 'uccu',
    rule: {
      source: FM_NOTES_SOURCE,
      shortName: 'UCCU',
      membershipRequired: false,
      membershipHow: PROGRAM_MEMBERSHIP,
      outOfState: 'allowed',
    },
  },
  {
    key: 'canyon_view',
    rule: {
      source: FM_NOTES_SOURCE,
      shortName: 'Canyon View',
      firstTimeBuyer: {
        allowed: true,
        establishedCreditRequired: true,
        // Dillon asked for a longer time on the job and did not give a number.
        minEmploymentMonths: null,
      },
    },
  },
  {
    key: 'alpine',
    rule: {
      source: FM_NOTES_SOURCE,
      shortName: 'Alpine',
      firstTimeBuyer: { indirect: false },
    },
  },
  {
    key: 'oe_federal',
    rule: {
      source: { kind: 'fm_note', reference: 'Finance team: OE Federal lends to Utah residents only' },
      shortName: 'OE Federal',
      residencyStates: ['UT'],
    },
  },
];

function norm(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Which FM default applies to this lender name, if any. */
export function matchFmLenderSeed(name: string): FmLenderSeed | undefined {
  const n = norm(name);
  if (!n) return undefined;
  if (n.includes('america first')) return FM_LENDER_SEEDS[0];
  // "Eastern Utah Community Credit Union" is a different lender and must not match.
  if (/\buccu\b/.test(n) || n === 'utah community credit union' || n === 'utah community cu') return FM_LENDER_SEEDS[1];
  if (n.includes('canyon view')) return FM_LENDER_SEEDS[2];
  if (n.includes('alpine')) return FM_LENDER_SEEDS[3];
  if (n.includes('oe federal') || n.includes('oe fcu') || n.includes('operating engineers')) {
    return FM_LENDER_SEEDS.find((seed) => seed.key === 'oe_federal');
  }
  return undefined;
}

export interface LenderNameRow {
  _id: unknown;
  name?: string;
}

/**
 * Rules to insert. Lenders that already have any rule are skipped so a
 * second run, or an admin edit, is left alone.
 */
export function fmRulesToInsert(lenders: LenderNameRow[], existingLenderIds: Iterable<unknown>): Array<LenderEligibilityRule & { lenderId: unknown }> {
  const have = new Set(Array.from(existingLenderIds, (id) => String(id)));
  const rows: Array<LenderEligibilityRule & { lenderId: unknown }> = [];
  for (const lender of lenders) {
    if (lender._id == null || have.has(String(lender._id)) || !lender.name) continue;
    const seed = matchFmLenderSeed(lender.name);
    if (!seed) continue;
    rows.push({ ...seed.rule, lenderId: lender._id });
    have.add(String(lender._id));
  }
  return rows;
}
