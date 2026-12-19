/**
 * Action Auto partner lenders — transcribed from the dealer rate sheets
 * (Dec 19, 2026 credit-union set, plus lenders whose sheets were not in that set).
 * Each grid below follows the sheet's own row/column order.
 * Re-import from Settings → Lender matrix → "Load partner lenders"; lenders
 * are matched by partnerKey and updated in place.
 *
 * ⚠ Rate sheets change monthly. Update the numbers here (or edit a lender
 * in Settings) when a new sheet arrives — the effectiveDate shows which one
 * each lender is on.
 */
import type { LenderProgram, LenderTier, RateRow } from './lenderTypes';

type TermCol = { maxTerm: number; minTerm?: number; minAmount?: number; maxLtv?: number; maxMileage?: number };

/** One rate row per term column. `null` = N/A on the sheet. */
function rows(cols: TermCol[], rates: (number | null)[], extra: Partial<RateRow> = {}): RateRow[] {
  return cols.map((c, i) => ({ ...extra, ...c, rate: rates[i] ?? null })).filter((r) => r.rate != null);
}

/** Build tiers from a classic grid: same term columns, one rate list per tier. */
function grid(
  cols: TermCol[],
  defs: { label: string; minScore: number; maxScore?: number; maxLtv?: number; rates: (number | null)[]; extra?: Partial<RateRow>; tier?: Partial<LenderTier> }[],
): LenderTier[] {
  return defs.map((d) => ({ label: d.label, minScore: d.minScore, maxScore: d.maxScore, maxLtv: d.maxLtv, rates: rows(cols, d.rates, d.extra), ...(d.tier || {}) }));
}

/** Merge extra rate rows into tiers with the same label. */
function mergeRows(tiers: LenderTier[], label: string, extra: RateRow[]) {
  const t = tiers.find((x) => x.label === label);
  if (t) t.rates.push(...extra);
  return tiers;
}

const CY = 2026; // model-year reference for "under 10 years" style rules on these sheets

/* ───────────────────────── 1. Alpine FCU ───────────────────────── */
const alpine: LenderProgram = (() => {
  const newer = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }];
  const t = grid(newer, [
    { label: 'FICO 720+', minScore: 720, maxLtv: 125, rates: [5.24, 5.49] },
    { label: 'FICO 680–719', minScore: 680, maxScore: 719, maxLtv: 120, rates: [6.24, 6.49] },
    { label: 'FICO 640–679', minScore: 640, maxScore: 679, maxLtv: 110, rates: [7.24, 7.49] },
    { label: 'FICO 600–639', minScore: 600, maxScore: 639, maxLtv: 100, rates: [9.24, 9.49] },
    { label: 'FICO 599 & below', minScore: 0, maxScore: 599, rates: [12.24, 12.49] },
  ]).map((tier): LenderTier => ({ ...tier, rates: tier.rates.map((r): RateRow => ({ ...r, minYear: 2017 })) }));
  const r84: Record<string, number> = { 'FICO 720+': 6.24, 'FICO 680–719': 7.24, 'FICO 640–679': 8.24, 'FICO 600–639': 10.24, 'FICO 599 & below': 13.24 };
  const old: Record<string, number> = { 'FICO 720+': 5.99, 'FICO 680–719': 6.99, 'FICO 640–679': 7.99, 'FICO 600–639': 9.99, 'FICO 599 & below': 12.99 };
  for (const tier of t) {
    tier.rates.push({ minYear: 2019, minTerm: 73, maxTerm: 84, rate: r84[tier.label] });
    tier.rates.push({ maxYear: 2016, maxTerm: 60, rate: old[tier.label] });
  }
  return {
    partnerKey: 'alpine-fcu',
    name: 'Alpine Federal Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-11-11',
    scoreModel: 'FICO (Alpine credit report)',
    maxOtdLtv: 150,
    processingFee: 0,
    tiers: t,
    rateAdds: [{ label: '2016 & older with 125k+ miles', add: 0.25, maxYear: 2016, minMileage: 125001 }],
    flats: [
      { label: '2017+, under 125k mi, 680+', minScore: 680, minYear: 2017, maxMileage: 125000, minAmount: 7500, pct: 2 },
      { label: '640–679, or 2016 & older, or 125k+ mi', minScore: 640, minAmount: 7500, pct: 1 },
    ],
    flatMax: 1500,
    flatMinAmount: 7500,
    valuation: 'NADA clean retail; MSRP invoice on new. No CPO add.',
    contact: { phone: '801-426-1508', email: 'indirect@alpinecu.com' },
    lienholder: 'Alpine Federal Credit Union, PO Box 217, Orem, UT 84059',
    notes: [
      'Income verification required below 720',
      '2 personal references in the funding packet',
      '599 & below: LTV is not printed on the sheet, so no LTV cap is stored',
      'No rebuilt/restored/branded titles; 125k+ mi deal-by-deal',
      '0.25% discount for education employees/students',
      'Up to 6-month term extension on 60/72 mo with warranty/GAP (2017+)',
    ],
    source: 'efcb-alpinerates12-19-26.pdf (effective 2026-11-11)',
  };
})();

/* ───────────────────────── 2. America First CU ───────────────────────── */
const americaFirst: LenderProgram = (() => {
  const cols = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }, { minTerm: 73, maxTerm: 84 }];
  const c96 = { minTerm: 85, maxTerm: 96, minAmount: 30000, maxLtv: 120 };
  const tier = (label: string, minScore: number, maxScore: number | undefined, a: [number, number[], number?], b: [number, number[]]): LenderTier => ({
    label,
    minScore,
    maxScore,
    rates: [
      ...rows(cols, a[1], { maxLtv: a[0] }),
      ...(a[2] != null ? [{ ...c96, rate: a[2] }] : []),
      ...rows(cols, b[1], { maxLtv: b[0] }),
    ],
  });
  return {
    partnerKey: 'america-first-cu',
    name: 'America First Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-17',
    scoreModel: 'FICO',
    minScore: 640,
    maxRate: 18,
    processingFee: 100,
    tiers: [
      tier('FICO 760+', 760, undefined, [120, [5.49, 5.74, 6.49], 8.24], [135, [6.24, 6.49, 7.24]]),
      tier('FICO 720–759', 720, 759, [120, [5.74, 5.99, 6.74], 8.49], [125, [6.49, 6.74, 7.49]]),
      tier('FICO 680–719', 680, 719, [110, [6.74, 6.99, 7.74], 9.49], [120, [7.24, 7.49, 8.24]]),
      tier('FICO 660–679', 660, 679, [110, [8.49, 8.74, 9.49]], [120, [9.24, 9.49, 10.24]]),
      tier('FICO 640–659', 640, 659, [110, [9.99, 10.24, 10.99]], [120, [11.24, 11.49, 12.24]]),
    ],
    rateAdds: [{ label: 'Model year 2018 & older', add: 2.5, maxYear: 2018 }],
    flats: [
      { label: '2022+, 720+, $20k+, 48–84 mo', minYear: 2022, minScore: 720, minAmount: 20000, minTerm: 48, maxMileage: 100000, pct: 2.25 },
      { label: '2019+, 640+, $10k+, 48–84 mo', minYear: 2019, minScore: 640, minAmount: 10000, minTerm: 48, maxMileage: 100000, pct: 1.5 },
      { label: '2019+, $10k+', minYear: 2019, minAmount: 10000, maxMileage: 100000, pct: 1.25 },
    ],
    flatMax: 2000,
    valuation: 'New: invoice. Used: J.D. Power.',
    contact: { phone: '801-827-8881' },
    states: ['ID', 'MT', 'UT', 'WY'],
    notes: [
      '560–639 scores: America First Auto Connect. Rates are not printed on this sheet (submit). Flat 1.00%, scores to 560, LTV up to 115%, loan $5,000–$65,000. Term limits: ≤48 mo 11 yrs/150k; 49–60 11 yrs/125k; 61–78 9 yrs/100k; 79–84 6 yrs/80k.',
      '0 FICO program: $20k max, 2014+, 150k miles, 60 month max, 18.00%. Membership 91+ days: 90% LTV. 90 days or less: 90% on 2019+, 80% on 2018 and older.',
      'POI required for 680 & below',
      'No fully electric vehicles; no branded titles',
      '6-month term extension on 60/72 mo with $1,000+ products; 2-month extension with GAP',
      'No flats over 100,000 miles',
      'Backend over advance: available front-end may be used for backend. 2021+ NTE 25% of vehicle value; 2020 and older NTE 15%. 640–679 at the higher advance shows 15% backend over advance.',
      '90 days to first payment for FICO 720+ and model year 2019+',
      'Team guidance (unverified), not from this sheet: no separate membership check; out-of-state buyers in person only; preferred for first-time buyers with established credit.',
    ],
    source: 'efcb-americafirstrates12-19-26.pdf (Utah Auto, December 17, 2026)',
  };
})();

/* ───────────────────────── 3. Canyon View CU ───────────────────────── */
const canyonView: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 66 }, { minTerm: 67, maxTerm: 75, minAmount: 15000 }, { minTerm: 76, maxTerm: 78, minAmount: 20000 }, { minTerm: 79, maxTerm: 84, minAmount: 20000 }];
  const r = (ltv: number, minYear: number, maxYear: number, rates: (number | null)[]) => rows(cols, rates, { maxLtv: ltv, minYear, maxYear });
  return {
    partnerKey: 'canyon-view-cu',
    name: 'Canyon View Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-01',
    scoreModel: 'Experian FICO 8/9/10 or Vantage 3/4',
    minScore: 640,
    maxOtdLtv: 150,
    processingFee: 75,
    tiers: [
      { label: 'Tier 1 (780+)', minScore: 780, rates: [...r(90, 2023, 2026, [5.24, 5.49, 5.99, 6.24]), ...r(100, 2023, 2026, [5.39, 5.64, 6.14, 6.39]), ...r(130, 2018, 2026, [5.49, 5.74, 6.24, 6.49])] },
      { label: 'Tier 2 (740–779)', minScore: 740, maxScore: 779, rates: [...r(90, 2023, 2026, [5.49, 5.74, 6.24, 6.49]), ...r(100, 2023, 2026, [5.64, 5.89, 6.39, 6.64]), ...r(125, 2023, 2026, [5.74, 5.99, 6.49, 6.74]), ...r(125, 2020, 2022, [6.24, 6.49, 6.99, 7.24]), ...r(125, 2018, 2019, [6.74, 6.99, null, null])] },
      { label: 'Tier 3 (700–739)', minScore: 700, maxScore: 739, rates: [...r(90, 2023, 2026, [5.99, 6.24, 6.74, 6.99]), ...r(110, 2023, 2026, [6.24, 6.49, 6.99, 7.24]), ...r(110, 2020, 2022, [6.74, 6.99, 7.49, null]), ...r(110, 2018, 2019, [7.24, 7.49, null, null])] },
      { label: 'Tier 4 (670–699)', minScore: 670, maxScore: 699, rates: [...r(90, 2023, 2026, [6.49, 6.74, 7.24, 7.49]), ...r(105, 2023, 2026, [6.74, 6.99, 7.49, 7.74]), ...r(105, 2020, 2022, [7.24, 7.49, null, null])] },
      { label: 'Tier 5 (640–669)', minScore: 640, maxScore: 669, rates: r(100, 2023, 2026, [9.24, 9.49, 9.99, 10.24]) },
    ],
    flats: [
      { label: 'Tier 1–2', minScore: 740, minAmount: 10000, pct: 2.25 },
      { label: 'Tier 3–5', minScore: 640, minAmount: 10000, pct: 1.5 },
    ],
    flatMax: 1600,
    flatMinAmount: 10000,
    valuation: 'New: invoice (≤15k mi). Used: NADA retail, no CPO add.',
    contact: { phone: '801-463-3557', email: 'indirectlending@CanyonviewCU.com', rep: 'Justine Skinner (385) 509-2366' },
    lienholder: 'PO Box 58025, SLC UT 84158',
    states: ['UT'],
    notes: [
      'Utah only; Salt Lake, Utah, Davis, Tooele, Summit, Wasatch counties. Sheet: will not lend outside Utah.',
      'No new members under 640; no POA, TPO or business on title',
      'Backend: $4,000 up to $20,000 front end; $5,000 from $20,000.01 to $39,999.99; $6,000 at $40,000 and above. Max $1,000 CUDL GAP. MAX OTD 150%.',
      'Minimum amounts per term read from the sheet header: 75 mo $15,000, 78/84 mo $20,000',
      '1% flat on deals outside program parameters. Dealer score or rate match pays 1% flat. Floor rates 5.24 / 5.49 / 5.99 / 6.24.',
      'Team guidance (unverified), not from this sheet: OK with longer job time.',
    ],
    source: 'efcb-canyonviewrates12-19-26.pdf (effective 2026-12-01)',
  };
})();

/* ───────────────────────── 4. CPS (Consumer Portfolio Services) ───────────────────────── */
const cps: LenderProgram = {
  partnerKey: 'cps',
  name: 'CPS — Consumer Portfolio Services',
  type: 'subprime',
  effectiveDate: '2026-01-01',
  scoreModel: 'Proprietary (no minimum score)',
  estimateOnly: true,
  minAmount: 5000,
  maxAmount: 75000,
  maxTerm: 78,
  maxDti: 50,
  maxPti: 20,
  maxVehicleAge: 15,
  minIncome: 1400,
  tiers: [
    { label: 'Upper tiers (ICON+/Meta/Pref/SUAL)', minScore: 660, maxLtv: 140, rates: [{ maxTerm: 84, rate: 6 }], note: 'Upper-tier pricing “as low as 6%”' },
    { label: 'Lower tiers (STD/Delta/FTB)', minScore: 0, maxScore: 659, maxLtv: 130, maxAmount: 55000, rates: [{ maxTerm: 78, rate: 14.55 }], note: 'Lower-tier pricing “as low as 14.55%”' },
  ],
  termMileageCaps: [
    { maxMileage: 60000, maxTerm: 78 },
    { maxMileage: 65000, maxTerm: 75 },
    { maxMileage: 100000, maxTerm: 72 },
    { maxMileage: 110000, maxTerm: 66 },
    { maxMileage: 120000, maxTerm: 60 },
    { maxMileage: 130000, maxTerm: 48 },
    { maxMileage: 150000, maxTerm: 36 },
    { maxMileage: 200000, maxTerm: 24 },
  ],
  flats: [{ label: 'Participation up to 2% flat (ICON+)', pct: 2 }],
  valuation: 'Used: KBB retail / triple play (JD Power, KBB lender, Black Book)',
  contact: { phone: 'Originations (866) 874-6277' },
  lienholder: 'Consumer Portfolio Services, Inc., P.O. Box 57071, Irvine, CA 92619',
  notes: [
    'Program fees: $100 program + $200 assignment fee',
    'Finances open/discharged Ch 7 & 13 BK; no minimum score',
    'Min 6 months on job; PTI 15–20%, DTI 45–80% by tier',
    'Pricing, advance and max amount set at approval ($30k–$75k by tier)',
  ],
  source: 'CPS.pdf',
};

/* ───────────────────────── 5. Credit Union of Colorado ───────────────────────── */
const cuColorado: LenderProgram = (() => {
  const t = (label: string, minScore: number, maxScore: number | undefined, fe: number, otd: number, r: number[]): LenderTier => ({
    label,
    minScore,
    maxScore,
    maxLtv: fe,
    maxOtdLtv: otd,
    rates: [
      { minYear: 2016, maxTerm: 66, rate: r[0] },
      { minYear: 2016, minTerm: 67, maxTerm: 75, rate: r[1] },
      { minYear: 2016, minTerm: 76, maxTerm: 84, minAmount: 18000, rate: r[2] },
      { minYear: 2011, maxYear: 2015, maxTerm: 63, rate: r[3] },
      { minYear: 2007, maxYear: 2010, maxTerm: 63, rate: r[4] },
    ],
  });
  return {
    partnerKey: 'cu-of-colorado',
    name: 'Credit Union of Colorado',
    type: 'credit_union',
    effectiveDate: '2026-10-01',
    scoreModel: 'TransUnion FICO 9',
    minScore: 640,
    minYear: 2007,
    maxRate: 18,
    processingFee: 50,
    tiers: [
      t('Super Tier+ (780+)', 780, undefined, 125, 140, [6.74, 6.99, 7.49, 8.89, 9.89]),
      t('Super Tier (760–779)', 760, 779, 125, 140, [6.74, 6.99, 7.49, 8.89, 9.89]),
      t('A+ (740–759)', 740, 759, 125, 140, [6.99, 7.24, 7.74, 9.14, 10.14]),
      t('A (720–739)', 720, 739, 125, 140, [7.09, 7.59, 8.24, 9.49, 10.49]),
      t('B+ (700–719)', 700, 719, 105, 120, [7.75, 8.5, 9.75, 10.0, 11.0]),
      t('B (680–699)', 680, 699, 105, 120, [8.5, 9.25, 10.5, 10.75, 11.75]),
      t('C+ (660–679)', 660, 679, 100, 115, [10.5, 11.25, 12.5, 12.75, 13.75]),
      t('C (640–659)', 640, 659, 100, 115, [12.0, 12.75, 14.25, 14.5, 15.5]),
    ],
    ltvOverageAdds: [
      { upTo: 5, add: 0.5 },
      { upTo: 10, add: 1 },
      { upTo: 15, add: 2 },
    ],
    flats: [{ label: '1.65% of amount financed, no cap', minAmount: 7500, pct: 1.65 }],
    flatMinAmount: 7500,
    valuation: 'MSRP (new, <2,000 mi); JD Power adjusted retail (used)',
    contact: { phone: 'Underwriting (303) 812-1894', email: 'ConsLendUnderwriters@cuofco.org' },
    states: ['AZ', 'CO', 'ID', 'IA', 'KS', 'MT', 'NE', 'NM', 'ND', 'SD', 'UT', 'WY'],
    notes: [
      'Under 640: Boost Auto Loan program. Rates are not printed (submit). Scores to 560, LTV up to 115%. Term limits: ≤48 mo 11 yrs/150k; 49–60 11 yrs/125k; 61–72 9 yrs/100k; 73–75 6 yrs/100k; 79–84 4 yrs/60k.',
      '45 days to first payment',
      'FE LTV ≤80% discount −0.50% for 640+ (not applied by default)',
      'Auto Pay discount −0.25% applied at funding, not on the contract (not applied by default)',
      'Rate adds for FE LTV overage up to 15 pts (max rate 18%)',
      'Backend: warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%; GAP $700 or 3% of amount financed, whichever is greater; anti-theft max $1,000',
      'Rate-sheet header lists ID, KS, MT, ND, NM & UT. The addendum lists AZ, CO, ID, IA, KS, MT, NE, NM, ND, SD, UT, WY. Loaded the addendum list.',
      'D (600–639) and E (under 600) rates are not printed — see Boost.',
    ],
    source: 'efcb-creditunionofcoloradorates12-19-26.pdf (effective 2026-10-01)',
  };
})();

/* ───────────────────────── 6. Cyprus CU ───────────────────────── */
const cyprus: LenderProgram = (() => {
  const cols = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }, { minTerm: 73, maxTerm: 84 }];
  const tiers = grid(cols, [
    { label: 'A+ (750+)', minScore: 750, maxLtv: 125, rates: [5.24, 5.49, 6.24], extra: { minYear: 2017 } },
    { label: 'A (690–749)', minScore: 690, maxScore: 749, maxLtv: 120, rates: [5.74, 5.99, 6.74], extra: { minYear: 2017 } },
    { label: 'B (660–689)', minScore: 660, maxScore: 689, maxLtv: 110, rates: [7.24, 7.49, 8.24], extra: { minYear: 2017 } },
    { label: 'C (620–659)', minScore: 620, maxScore: 659, maxLtv: 100, rates: [10.24, 10.49, 11.24], extra: { minYear: 2017 } },
    { label: 'D (619 or less)', minScore: 0, maxScore: 619, maxLtv: 90, rates: [15.24, 15.49, 16.24], extra: { minYear: 2017 } },
  ]);
  mergeRows(tiers, 'A+ (750+)', [
    { minYear: 2007, maxYear: 2016, maxTerm: 60, rate: 6.49 },
    { minYear: 2007, maxYear: 2016, minTerm: 61, maxTerm: 72, rate: 6.74 },
  ]);
  return {
    partnerKey: 'cyprus-cu',
    name: 'Cyprus Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-11-16',
    scoreModel: 'Vantage 4.0',
    maxMileage: 100000,
    maxOtdLtv: 150,
    processingFee: 75,
    tiers,
    flats: [
      { label: '750+, 2017+', minScore: 750, minYear: 2017, pct: 2.25 },
      { label: '720–749, 2017+', minScore: 720, minYear: 2017, pct: 2 },
      { label: '690–719, 2017+', minScore: 690, minYear: 2017, pct: 1.75 },
      { label: '620–689, 2017+', minScore: 620, minYear: 2017, pct: 1.25 },
      { label: '620+, 2016 & older', minScore: 620, maxYear: 2016, pct: 1 },
    ],
    flatMax: 1600,
    flatMinAmount: 7500,
    valuation: 'NADA retail (Pacific NW), month of contract; no CPO',
    contact: { phone: '(801) 260-7600 x5230', email: 'Indirect@cypruscu.com', rep: 'Mike Hanson (801) 834-5388' },
    lienholder: 'Cyprus Federal Credit Union, P.O. Box 9002, West Jordan UT 84084',
    notes: [
      'Membership: Salt Lake County (or Utah + $5 CRA)',
      '2007–2016 vehicles: 750+ only on this sheet (lower tiers risk-priced)',
      'Income verification waived on most 720+ deals under $75k',
      'No EIN/ITIN, refinances, cash out, POA, commercial',
      'New-auto flat special, current model year, not applied by default: Vantage 720+ 2.50%, under 719 2.00%, max $2,000',
      '1% flat for first-time buyer program and rate matches',
      'Backend: extended service up to $6,000 or 15% of value; GAP up to $1,000; max OTD 150%',
    ],
    source: 'efcb-cyprusrates12-19-26.pdf (effective 2026-11-16)',
  };
})();

/* ───────────────────────── 7. Deseret First CU ───────────────────────── */
const deseret: LenderProgram = (() => {
  const cols = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }, { minTerm: 73, maxTerm: 84 }];
  return {
    partnerKey: 'deseret-first-cu',
    name: 'Deseret First Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-11-02',
    scoreModel: 'Vantage 4.0',
    minScore: 630,
    processingFee: 100,
    tiers: grid(cols, [
      { label: 'A+ (750+)', minScore: 750, maxLtv: 125, rates: [5.49, 5.74, 6.49] },
      { label: 'A (720–749)', minScore: 720, maxScore: 749, maxLtv: 115, rates: [5.89, 6.14, 6.89] },
      { label: 'B+ (690–719)', minScore: 690, maxScore: 719, maxLtv: 110, rates: [7.29, 7.54, 8.29] },
      { label: 'B (660–689)', minScore: 660, maxScore: 689, maxLtv: 105, rates: [9.29, 9.54, 10.29] },
      { label: 'C (630–659)', minScore: 630, maxScore: 659, maxLtv: 95, rates: [12.29, 12.54, null] },
    ]),
    ltvOverageAdds: [
      { upTo: 5, add: 1 },
      { upTo: 10, add: 2 },
      { upTo: 15, add: 3 },
      { upTo: 20, add: 4 },
      { upTo: 25, add: 5 },
    ],
    rateAdds: [
      { label: 'Vehicle 2+ yrs & 35k+ mi', add: 0.25, minAge: 2, minMileage: 35000 },
      { label: 'Vehicle 3+ yrs & 50k+ mi', add: 0.5, minAge: 3, minMileage: 50000 },
      { label: 'Vehicle 4+ yrs & 65k+ mi', add: 0.75, minAge: 4, minMileage: 65000 },
      { label: 'Vehicle 5+ yrs & 80k+ mi', add: 1.0, minAge: 5, minMileage: 80000 },
      { label: 'Vehicle 6+ yrs (any miles)', add: 1.25, minAge: 6 },
      { label: '100k+ miles', add: 2.0, minMileage: 100000 },
    ],
    flats: [{ label: '$10,000+', minAmount: 10000, pct: 2.25 }],
    flatMinAmount: 10000,
    contact: { phone: 'Buyers/Funders 801-456-7180', email: 'Indirect.funding@dfcu.com' },
    lienholder: 'Deseret First Credit Union, 3999 W Parkway Blvd, West Valley City, UT 84120',
    notes: [
      'Membership: LDS Church members/employees and family',
      '600–629 and ≤599: submit for rate and LTV',
      'Current members −0.25%; new members +0.25% (630+ only)',
      'Each 5% over LTV adds 1% (max +5%); +2% fragile credit',
      '10% cash down/trade waives vehicle rate adds (not applied here)',
      'Rates are printed as "as low as"',
      'Sheet conflict: the tier table prints B 105% and C 95% LTV; a later line says B max 100% and C max 90%. Loaded the tier-table limits.',
      'Backend guideline: GAP up to $1,200, warranty up to $7,000, key/rim/tire up to $1,000, windshield up to $2,000. D and E: submit for backend.',
    ],
    source: 'efcb-deseretfirstrates12-19-26.pdf (effective 2026-11-02)',
  };
})();

/* ───────────────────────── 8. Eastern Utah Community CU ───────────────────────── */
const easternUtah: LenderProgram = (() => {
  const cols = [{ maxTerm: 48 }, { minTerm: 49, maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }, { minTerm: 73, maxTerm: 84 }];
  const col = (i: number) => [
    [4.99, 5.49, 5.99, 6.24, 7.74, 11.24, 14.24, 16.75, 18.0],
    [5.49, 5.74, 5.99, 6.24, 7.74, 11.24, 14.24, 16.75, 18.0],
    [5.74, 5.99, 6.24, 6.49, 7.99, 11.49, 14.49, 16.75, 18.0],
    [6.49, 6.74, 6.99, 7.24, 8.74, 12.24, 15.24, 16.75, 18.0],
  ].map((termRates) => termRates[i]);
  const bands: [string, number, number | undefined][] = [
    ['Tier 1 (770+)', 770, undefined],
    ['Tier 2 (740–769)', 740, 769],
    ['Tier 3 (710–739)', 710, 739],
    ['Tier 4 (680–709)', 680, 709],
    ['Tier 5 (640–679)', 640, 679],
    ['Tier 6 (610–639)', 610, 639],
    ['Tier 7 (590–609)', 590, 609],
    ['Tier 8 (550–589)', 550, 589],
    ['Tier 9 (549 & below)', 0, 549],
  ];
  return {
    partnerKey: 'eastern-utah-ccu',
    name: 'Eastern Utah Community Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-10-02',
    scoreModel: 'FICO',
    maxRate: 18,
    processingFee: 75,
    tiers: bands.map(([label, minScore, maxScore], i) => ({ label, minScore, maxScore, rates: rows(cols, col(i)) })),
    rateAdds: [
      { label: 'Vehicle 2019 or older', add: 1, maxYear: 2019, group: 'year' },
    ],
    flats: [
      { label: 'FICO 710+, 2019+', minScore: 710, minYear: 2019, maxMileage: 100000, pct: 2 },
      { label: 'FICO 640–709, 2019+', minScore: 640, minYear: 2019, maxMileage: 100000, pct: 1.5 },
      { label: 'FICO 600+, 2018 & older', minScore: 600, maxMileage: 100000, pct: 1 },
    ],
    flatMax: 1500,
    notes: [
      'Membership: Carbon, Emery, Grand, Duchesne, San Juan counties',
      'No LTV limit printed on the sheet',
      'Income verification waived 680+',
      '$25 membership fee; no branded or rebuilt vehicles',
      'Rate adjustment prints "vehicles with > $100,000" (dollar sign). Not applied as a mileage add. Flat table separately says > 100,000 miles pays no flat.',
      'Flat row "FICO 600-640 / 2018 and less / 1.00%" loaded as 600+ and 2018 or older, under 100,000 miles.',
    ],
    source: 'efcb-easternutahrates12-19-26.pdf (effective 2026-10-02)',
  };
})();

/* ───────────────────────── 9. Elevate CU ───────────────────────── */
const elevate: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 66 }, { minTerm: 67, maxTerm: 72, minAmount: 12000 }, { minTerm: 73, maxTerm: 84, minAmount: 25000 }];
  const defs: { label: string; minScore: number; maxScore?: number; maxLtv?: number; r: (number | null)[] }[] = [
    { label: 'A+ (720+)', minScore: 720, maxLtv: 125, r: [5.49, 5.74, 6.49] },
    { label: 'A (680–719)', minScore: 680, maxScore: 719, maxLtv: 125, r: [6.24, 6.49, 7.24] },
    { label: 'B (660–679)', minScore: 660, maxScore: 679, maxLtv: 115, r: [7.74, 7.99, 8.74] },
    { label: 'C (620–659)', minScore: 620, maxScore: 659, maxLtv: 110, r: [10.99, 11.24, 11.99] },
    { label: 'D (580–619)', minScore: 580, maxScore: 619, maxLtv: 100, r: [13.74, 13.99, 14.74] },
    { label: 'E (0–579)', minScore: 0, maxScore: 579, r: [16.49, 16.74, null] },
  ];
  return {
    partnerKey: 'elevate-cu',
    name: 'Elevate Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-11',
    scoreModel: 'FICO',
    minYear: 2011,
    maxMileage: 150000,
    maxDti: 40,
    tiers: defs.map((d) => ({
      label: d.label,
      minScore: d.minScore,
      maxScore: d.maxScore,
      maxLtv: d.maxLtv,
      rates: [...rows(cols, d.r, { minYear: 2016 }), { minYear: 2011, maxYear: 2015, maxTerm: 60, rate: Math.round((d.r[0]! + 1.5) * 100) / 100 }],
    })),
    flats: [
      { label: 'A+ & A, over $7,500', minScore: 680, minAmount: 7501, pct: 1.5 },
      { label: 'B–E or under $7,500', pct: 1 },
    ],
    flatMax: 1500,
    contact: { phone: '(435) 538-5126', email: 'cindyb@elevatecu.com', rep: 'Cindy Badillo' },
    lienholder: 'Elevate Credit Union, 1023 Medical Dr, Brigham City, UT 84302',
    notes: [
      'Membership: Box Elder, Cache & Rich counties',
      'DTI cannot exceed 40%; POI required',
      'Flat reduced 0.50% on loans under 60 months; 180-day chargeback',
      '2011–2015: +1.50% and max 60 months',
      'Advances on the sheet are OTD, not front-end only. Rebuilt/restored max LTV 80%.',
      '72-month term needs $12,000 financed; 84-month term needs $25,000.',
    ],
    source: 'efcb-elevatecreditunionrates12-19-26.pdf (effective 2026-12-11)',
  };
})();

/* ───────────────────────── 10. Elko FCU ───────────────────────── */
const elko: LenderProgram = (() => {
  const colsNew: TermCol[] = [{ maxTerm: 24 }, { minTerm: 25, maxTerm: 36 }, { minTerm: 37, maxTerm: 48 }, { minTerm: 49, maxTerm: 60, minAmount: 20000 }, { minTerm: 61, maxTerm: 72, minAmount: 25000 }, { minTerm: 73, maxTerm: 84, minAmount: 30000 }];
  const colsOld = colsNew.slice(0, 5);
  const t = (label: string, minScore: number, maxScore: number | undefined, newer: (number | null)[], older: (number | null)[]): LenderTier => ({
    label,
    minScore,
    maxScore,
    rates: [...rows(colsNew, newer, { minYear: 2023 }), ...rows(colsOld, older, { minYear: 2016, maxYear: 2022, maxMileage: 100000 })],
  });
  return {
    partnerKey: 'elko-fcu',
    name: 'Elko Federal Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-04-09',
    scoreModel: 'FICO',
    minScore: 600,
    minYear: 2016,
    processingFee: 50,
    tiers: [
      t('A+ (720+)', 720, undefined, [5.2, 5.49, 5.49, 5.49, 5.65, 6.49], [5.7, 5.99, 5.99, 5.99, 6.15]),
      // Sheet prints "690.00%" for 2016–2022 / 72 mo / A — read as 6.90%
      t('A (680–719)', 680, 719, [5.45, 5.74, 5.99, 6.24, 6.4, 7.49], [5.95, 6.24, 6.49, 6.74, 6.9]),
      t('B (640–679)', 640, 679, [6.9, 7.25, 7.5, 7.75, 8.44, null], [7.6, 7.85, 8.1, 8.35, 8.84]),
      t('C (600–639)', 600, 639, [11.25, 11.4, 11.75, 12.0, 12.25, null], [11.85, 12.1, 12.35, 12.6, null]),
    ],
    rateAdds: [{ label: 'LTV over 120%', add: 0.5, minLtv: 120 }],
    flats: [{ label: '2% flat ($100 min)', minAmount: 5000, pct: 2 }],
    flatMax: 2000,
    flatMinAmount: 5000,
    contact: { phone: 'Office 775-738-4083', rep: 'Daniela Galaviz 775-934-4853' },
    lienholder: 'EFCU, 2397 Mountain City Hwy, Elko NV 89801',
    notes: [
      'Rate sheet dated April 9, 2026 — rate sheet may be stale',
      'Sheet prints 690.00% for 2016–2022 / 72 mo / A tier. Loaded as 6.90% to match the surrounding grid; confirm.',
      'Minimum amounts on the sheet: 60 mo $20,000, 72 mo $25,000, 84 mo $30,000',
      '2016–2022: max odometer 100,000. +0.50% on deals over 120% LTV.',
      'Under 600 or thin files apply in branch; no EIN/ITIN',
      'No state footprint is printed on the sheet. The previous NV-only limit was not on this sheet and was removed.',
      'LTV advance limits are not printed except the 120% rate-add line.',
    ],
    source: 'efcb-efcurates12-19-26.pdf (April 9, 2026)',
  };
})();

/* ───────────────────────── 11. Global Lending Services ───────────────────────── */
const gls: LenderProgram = {
  partnerKey: 'global-lending-services',
  name: 'Global Lending Services',
  type: 'subprime',
  effectiveDate: '2026',
  scoreModel: 'FICO 400–700 (zero FICO considered)',
  estimateOnly: true,
  minAmount: 7000,
  maxAmount: 55000,
  maxTerm: 84,
  maxPti: 24,
  minIncome: 1800,
  tiers: [{ label: 'Program (Select–Tier 4)', minScore: 0, maxLtv: 140, rates: [{ maxTerm: 84, rate: 9.95 }], note: 'Rates “as low as 9.95%”; front-end up to 130%' }],
  termMileageCaps: [
    { maxMileage: 80000, maxTerm: 78 },
    { maxMileage: 120000, maxTerm: 75 },
    { maxMileage: 140000, maxTerm: 72 },
    { maxMileage: 160000, maxTerm: 66 },
    { maxMileage: 180000, maxTerm: 60 },
  ],
  flats: [{ label: 'Tier 1 up to 3% of front-end', pct: 3 }],
  valuation: 'Used: KBB (UT and western states) or JD Power clean trade',
  contact: { phone: 'Buying 877-524-9380 · Funding 877-538-2071' },
  lienholder: 'Global Lending Services, P.O. Box 970, Wilmington, OH 45177',
  notes: [
    'Flats up to 4% (Select) / 3% (T1–T2) / 2% (T3–T4), no chargebacks',
    '$199 contract fee; no self-employed / 1099 income',
    'Mileage-to-term caps shown for Select/T1 column',
  ],
  source: 'Global_Lending_Services.pdf',
};

/* ───────────────────────── 12. Goldenwest / USU / Health Care CU ───────────────────────── */
const goldenwest: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 36 }, { minTerm: 37, maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }, { minTerm: 73, maxTerm: 84, minAmount: 20000 }];
  const t = (label: string, minScore: number, maxScore: number | undefined, a: [number, number[]], b?: [number, number[]]): LenderTier => ({
    label,
    minScore,
    maxScore,
    rates: [...rows(cols, a[1], { maxLtv: a[0] }), ...(b ? rows(cols, b[1], { maxLtv: b[0] }) : [])],
  });
  return {
    partnerKey: 'goldenwest-cu',
    name: 'Goldenwest / USU / Health Care Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-09-28',
    scoreModel: 'Experian Vantage 4.0',
    minAmount: 5000,
    processingFee: 75,
    tiers: [
      t('Tier 1 (740+)', 740, undefined, [125, [5.24, 5.49, 5.74, 6.49]], [140, [5.49, 5.74, 5.99, 6.74]]),
      t('Tier 2 (720–739, new members)', 720, 739, [125, [5.49, 5.74, 5.99, 6.74]], [140, [5.74, 5.99, 6.24, 6.99]]),
      t('Tier 3 (680–719)', 680, 719, [110, [5.99, 6.49, 6.74, 7.24]], [125, [6.24, 6.74, 6.99, 7.49]]),
      t('Tier 4 (660–679)', 660, 679, [110, [6.99, 7.49, 7.74, 8.24]], [125, [7.24, 7.74, 7.99, 8.49]]),
      t('Tier 5 (640–659)', 640, 659, [110, [9.74, 10.24, 10.49, 10.99]], [125, [9.99, 10.49, 10.74, 11.24]]),
      t('Tier 6 (600–639)', 600, 639, [100, [12.74, 13.24, 13.49, 13.99]]),
      t('Tier 7 (599 & below)', 0, 599, [100, [17.74, 18.0, 18.0, 18.0]]),
    ],
    flats: [
      { label: 'Over 750', minScore: 751, maxMileage: 100000, pct: 1.5, cap: 1500 },
      { label: '680–749', minScore: 680, maxMileage: 100000, pct: 1.25, cap: 500 },
      { label: '640–679', minScore: 640, maxMileage: 100000, pct: 1, cap: 500 },
      { label: 'Under 640', maxMileage: 100000, fixed: 100 },
    ],
    valuation: 'New: invoice / 110% MSRP OTD. Used: JD Power retail OTD.',
    contact: { phone: '801-337-8303', email: 'Indirect@gwcu.org' },
    lienholder: 'Goldenwest Credit Union, PO Box 1111, Ogden, UT 84402',
    notes: [
      'Current Goldenwest members in tier 2 get tier 1 rates',
      '140%/125% front-end rows are at underwriter discretion',
      'No flat/reserve on vehicles over 100k miles or 10+ years old',
      'No-FICO applicants: 9.74–10.49% at 100% (submit)',
      'No rate matching; 90-day chargeback',
    ],
    source: 'efcb-goldenwestrates12-19-26.pdf (effective 2026-09-28)',
  };
})();

/* ───────────────────────── 13. Granite CU ───────────────────────── */
const granite: LenderProgram = (() => {
  const cols = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }];
  return {
    partnerKey: 'granite-cu',
    name: 'Granite Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-11-01',
    scoreModel: 'Credit score',
    maxTerm: 72,
    processingFee: 100,
    tiers: [
      { label: 'A (720+)', minScore: 720, rates: [...rows(cols, [6.99, 7.74], { maxLtv: 100 }), ...rows(cols, [7.24, 7.99], { maxLtv: 110 }), ...rows(cols, [7.74, 8.49], { maxLtv: 125 })] },
      { label: 'B (680–719)', minScore: 680, maxScore: 719, rates: [...rows(cols, [8.99, 9.74], { maxLtv: 100 }), ...rows(cols, [9.49, 10.24], { maxLtv: 115 })] },
      { label: 'C (650–679)', minScore: 650, maxScore: 679, maxLtv: 95, rates: rows(cols, [12.74, 13.49]) },
      { label: 'D (620–649)', minScore: 620, maxScore: 649, maxLtv: 80, rates: rows(cols, [15.74, 16.49]) },
      { label: 'E (619 & below)', minScore: 0, maxScore: 619, maxLtv: 70, rates: rows(cols, [17.74, 17.99]), note: 'E tier is an exception loan (lending manager discretion)' },
    ],
    valuation: 'New: invoice. Used: JD Power retail (no CPO add).',
    contact: { phone: '(801) 288-3190', email: 'autoloans@granite.org' },
    lienholder: 'Granite Credit Union, 3675 S 900 E, Millcreek, UT 84106',
    notes: [
      'Membership: Juab or Utah County residents',
      'Flats for A, B, C grades — % not printed on the sheet; 1% first-time borrowers',
      'Back-end products max $4,000',
      '+0.50% for part-time business use (rideshare, delivery)',
      'Filename says 12-1-26; the sheet itself says Effective November 1, 2026. Loaded the printed date.',
      'No term past 72 months is printed. No mileage cap is printed.',
    ],
    source: '8e4d-graniterates12-1--26.pdf (effective 2026-11-01)',
  };
})();

/* ───────────────────────── 14. Haven CU (American United FCU) ───────────────────────── */
const haven: LenderProgram = (() => {
  const minYear = CY - 9; // "under 10 years"
  const t = (label: string, minScore: number, maxScore: number | undefined, adj: number, ltv: number, maxDti: number, maxAmount: number, maxTerm: number): LenderTier => ({
    label,
    minScore,
    maxScore,
    maxLtv: ltv,
    maxDti,
    maxAmount,
    maxTerm,
    rates: [
      { minYear, maxTerm: 60, rate: Math.round((5.99 + adj) * 100) / 100 },
      { minYear, minTerm: 61, maxTerm: 72, minAmount: 15000, rate: Math.round((6.24 + adj) * 100) / 100 },
      { minYear, minTerm: 73, maxTerm: 84, minAmount: 20000, rate: Math.round((7.49 + adj) * 100) / 100 },
      { maxYear: minYear - 1, maxTerm: 48, rate: Math.round((6.99 + adj) * 100) / 100 },
    ],
  });
  return {
    partnerKey: 'haven-cu',
    name: 'Haven Credit Union (American United FCU)',
    type: 'credit_union',
    effectiveDate: '2026-11-16',
    scoreModel: 'Classic FICO',
    minScore: 650,
    maxMileage: 100000,
    tiers: [
      t('A+ (740+)', 740, undefined, 0, 115, 45, 65000, 84),
      t('A1 (700–739)', 700, 739, 0, 115, 45, 50000, 84),
      t('A2 (690–699)', 690, 699, 0, 115, 45, 50000, 84),
      t('B1 (680–689)', 680, 689, 1.5, 110, 45, 50000, 84),
      t('B2 (670–679)', 670, 679, 3.0, 110, 40, 35000, 78),
      t('B3 (660–669)', 660, 669, 3.5, 110, 40, 35000, 78),
      t('B4 (650–659)', 650, 659, 4.5, 105, 40, 35000, 66),
    ],
    flats: [{ label: '1% of amount financed', minAmount: 7500, pct: 1, cap: 500 }],
    flatMinAmount: 7500,
    valuation: 'MSRP (current model year); clean retail (used)',
    notes: [
      'Base rates + tier adjustment (A+ to B4)',
      'NALN loans allow higher LTV and 2.5% flat',
      'Up to $795 dealer GAP advance; add-on caps $2,000–$5,000 by tier',
      'Utah driver license only; 2 references; NADA value ≥ $3,000',
    ],
    source: '8e4d-havencreditunionrates12-19-26.pdf (as of 2026-11-16)',
  };
})();

/* ───────────────────────── 15. Jordan CU ───────────────────────── */
const jordan: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 66 }, { minTerm: 67, maxTerm: 72 }, { minTerm: 73, maxTerm: 84, minAmount: 20000 }, { minTerm: 85, maxTerm: 96, minAmount: 50000 }];
  const old = (rate: number): RateRow => ({ minYear: 2007, maxYear: 2017, maxTerm: 60, maxLtv: 105, rate });
  return {
    partnerKey: 'jordan-cu',
    name: 'Jordan Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-17',
    scoreModel: 'Credit score',
    minScore: 600,
    minYear: 2007,
    maxOtdLtv: 140,
    processingFee: 100,
    tiers: [
      { label: '751+', minScore: 751, rates: [...rows(cols, [5.49, 5.74, 5.74, 6.49, 7.99], { minYear: 2018, maxLtv: 125 }), old(6.69)] },
      { label: '721–750', minScore: 721, maxScore: 750, rates: [...rows(cols, [5.94, 5.99, 6.24, 6.74], { minYear: 2018, maxLtv: 125 }), old(6.94)] },
      { label: '690–720', minScore: 690, maxScore: 720, rates: [...rows(cols, [6.14, 6.69, 6.99, 7.49], { minYear: 2018, maxLtv: 120 }), old(7.14)] },
      { label: '660–689', minScore: 660, maxScore: 689, rates: [...rows(cols, [6.74, 7.29, 7.59, 8.29], { minYear: 2018, maxLtv: 115 }), old(7.74)] },
      { label: '630–659', minScore: 630, maxScore: 659, rates: [...rows(cols, [9.74, 10.29, 10.59, 11.29], { minYear: 2024, maxLtv: 115 }), ...rows(cols, [10.99, 11.54, 11.84, 12.54], { minYear: 2018, maxYear: 2023, maxLtv: 105 }), old(11.99)] },
      { label: '600–629', minScore: 600, maxScore: 629, rates: [...rows(cols, [14.84, 14.99, 15.24], { minYear: 2024, maxLtv: 115 }), ...rows(cols, [16.19, 16.24, 16.49], { minYear: 2018, maxYear: 2023, maxLtv: 105 }), old(17.19)] },
    ],
    flats: [
      { label: '751+', minScore: 751, minAmount: 10000, maxMileage: 100000, pct: 2.25 },
      { label: '721–750', minScore: 721, minAmount: 10000, maxMileage: 100000, pct: 2 },
      { label: '690–720', minScore: 690, minAmount: 10000, maxMileage: 100000, pct: 1.65 },
      { label: '660–689', minScore: 660, minAmount: 10000, maxMileage: 100000, pct: 1.25 },
      { label: '600–659', minScore: 600, minAmount: 10000, maxMileage: 100000, pct: 1 },
    ],
    flatMax: 1600,
    flatMinAmount: 10000,
    valuation: 'Pacific Northwest J.D. Power. No CPO add.',
    contact: { phone: '(801) 567-3351', rep: 'Jim Colby (801) 567-3355' },
    lienholder: 'Jordan Credit Union, 9260 S 300 E, Sandy, UT 84070',
    notes: [
      'Special promo rates effective 12/17/26',
      'Membership: Salt Lake, Utah, Tooele, Davis, Weber or Morgan County ($5)',
      'Loans cannot exceed 140% LTV incl. backend; warranty up to $5,000 or 15% JDP; GAP $1,000. CUDL GAP up to $995.',
      '0.25% discount with active rewards checking (not applied by default)',
      '2007–2017: max 60 mo, 105% LTV + $1,000 GAP',
      '84 mo needs $20,000+; 96 mo needs $50,000+ and is printed only for 751+',
      '100,000+ miles: no flat. Borrowers with fewer than 3 lines of credit for 1 year receive a 1% flat.',
    ],
    source: '8e4d-jordanrates12-19-26.pdf (promo effective 2026-12-17)',
  };
})();

/* ───────────────────────── 16. Members First CU ───────────────────────── */
const membersFirst: LenderProgram = (() => {
  const bands: [string, number, number | undefined, number][] = [
    ['FICO 740+', 740, undefined, 125],
    ['FICO 690–739', 690, 739, 125],
    ['FICO 660–689', 660, 689, 115],
    ['FICO 620–659', 620, 659, 100],
    ['FICO 580–619', 580, 619, 80],
    ['FICO under 580', 0, 579, 80],
  ];
  const r36 = [4.74, 4.99, 5.24, 7.49, 13.5, 17.5];
  const r48 = [4.95, 5.2, 5.45, 7.7, 13.5, 17.5];
  const r60 = [5.24, 5.49, 5.74, 7.99, 13.5, 17.5];
  const r72 = [5.49, 5.74, 5.99, 8.24, null, null];
  const r84 = [5.74, 5.99, 6.24, null, null, null];
  const rOld = [6.99, 7.24, 7.49, 9.74, 14.5, 18.0];
  return {
    partnerKey: 'members-first-cu',
    name: 'Members First Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-02',
    scoreModel: 'Experian FICO (Ver 2), highest income holder',
    minYear: 2007,
    tiers: bands.map(([label, minScore, maxScore, ltv], i) => ({
      label,
      minScore,
      maxScore,
      maxLtv: ltv,
      rates: [
        { minYear: 2016, maxTerm: 36, maxMileage: 100000, rate: r36[i] },
        { minYear: 2016, minTerm: 37, maxTerm: 48, maxMileage: 100000, rate: r48[i] },
        { minYear: 2016, minTerm: 49, maxTerm: 60, minAmount: 10000, maxMileage: 100000, rate: r60[i] },
        { minYear: 2016, minTerm: 61, maxTerm: 72, minAmount: 20000, maxMileage: 100000, rate: r72[i] },
        { minYear: 2016, minTerm: 73, maxTerm: 84, minAmount: 25000, maxMileage: 60000, maxLtv: 110, rate: r84[i] },
        { minYear: 2007, maxYear: 2015, maxTerm: 60, minAmount: 7500, maxMileage: 150000, rate: rOld[i] },
      ].filter((r) => r.rate != null) as RateRow[],
    })),
    flats: [
      { label: '740+', minScore: 740, pct: 1.5 },
      { label: '690–739', minScore: 690, pct: 1.25 },
      { label: '660–689', minScore: 660, pct: 1 },
      { label: '620–659', minScore: 620, pct: 0.5 },
    ],
    flatMax: 400,
    valuation: 'New: factory invoice OTD. Used: NADA retail OTD.',
    contact: { phone: '435-723-5231', email: 'brianc@memfirstcu.com', rep: 'Brian Collom (435) 734-3781' },
    lienholder: 'Members First Credit Union, 120 East 1000 South, Brigham City, UT 84302',
    notes: [
      'Membership: Box Elder or Cache County, listed employers, USU',
      'Credit history: 5 years, 6 trade lines, comparable auto credit',
      'Income verification required unless waived; 2 references',
      '84 months: $25k+, under 60,000 miles, max 110% LTV',
      '60 months needs $10,000+; 72 months needs $20,000+. 2007–2015: 48 or 60 months, $7,500+, max 150,000 miles.',
      '1% flat on vehicles outside program parameters. Max flat $400.',
      'No LTV or backend dollar cap beyond the advance table is printed. Processing fee is not printed.',
    ],
    source: '8e4d-memberfirstrates12-19-26.pdf (2-Dec-26)',
  };
})();

/* ───────────────────────── 17. Mountain America CU ───────────────────────── */
const macu: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 60 }, { minTerm: 61, maxTerm: 72 }];
  const t = (label: string, minScore: number, maxScore: number | undefined, ltv: number, r: number[], r84: number | null): LenderTier => ({
    label,
    minScore,
    maxScore,
    maxLtv: ltv,
    rates: [...rows(cols, r, { minYear: 2017 }), ...(r84 != null ? [{ minYear: 2023, minTerm: 73, maxTerm: 84, minAmount: 25000, rate: r84 }] : [])],
  });
  return {
    partnerKey: 'mountain-america-cu',
    name: 'Mountain America Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-12-01',
    scoreModel: 'Experian V2 Risk Scoring',
    minScore: 625,
    minYear: 2017,
    maxMileage: 149999,
    processingFee: 75,
    tiers: [
      t('Tier 1 (730+)', 730, undefined, 110, [5.74, 5.99], 6.74),
      t('Tier 2 (675–729)', 675, 729, 110, [5.99, 6.24], 6.99),
      t('Tier 3 (645–674)', 645, 674, 100, [6.74, 7.74], 8.49),
      t('Tier 4 (625–644)', 625, 644, 100, [10.99, 11.99], null),
    ],
    flats: [
      { label: 'Tier 1 & 2', minScore: 675, minAmount: 10000, pct: 2 },
      { label: 'Tier 3', minScore: 645, minAmount: 10000, pct: 1.75 },
      { label: 'Tier 4', minScore: 625, minAmount: 10000, pct: 1.25 },
    ],
    flatMax: 2000,
    flatMinAmount: 10000,
    valuation: 'New: factory invoice (current model year only; no invoice values on 2025 units). Used: JD Power clean retail or KBB retail.',
    contact: { phone: '801-363-1949' },
    lienholder: 'Mountain America Credit Union, PO Box 18489, SLC, UT 84118',
    states: ['UT', 'AZ', 'CO', 'NM', 'NV', 'MT', 'WA', 'OR', 'WY', 'ID'],
    notes: [
      'No flat on first-time buyers; 1% flat for aged collateral',
      '6-mo term extension with GAP or warranty; 12-mo with both (max 84)',
      'Service contract up to $6,500 or 15% of value; GAP max $1,200',
      'No EIN/ITIN, trusts, POA; no cash back on dealer purchases',
      'Sheet says the table is a general guideline and pricing is based on Experian V2.',
      '150k miles or more is ineligible. 84 months needs $25,000 and model years 2023–2026.',
    ],
    source: '8e4d-mountainamericarates12-19-26.pdf (effective 2026-12-01)',
  };
})();

/* ───────────────────────── 18. OE Federal CU (Operating Engineers No. 3) ───────────────────────── */
const oe: LenderProgram = (() => {
  const cols: TermCol[] = [{ minTerm: 36, maxTerm: 48, minAmount: 7500 }, { minTerm: 49, maxTerm: 60, minAmount: 15000 }, { minTerm: 61, maxTerm: 72, minAmount: 15000 }, { minTerm: 73, maxTerm: 84, minAmount: 25000 }];
  const t = (label: string, minScore: number, maxScore: number | undefined, n: number[], u: number[]): LenderTier => ({
    label,
    minScore,
    maxScore,
    maxLtv: 125,
    rates: [...rows(cols, n, { condition: 'new' }), ...rows(cols, u, { condition: 'used' })],
  });
  return {
    partnerKey: 'oe-fcu',
    name: 'OE Federal Credit Union (Operating Engineers No. 3)',
    type: 'credit_union',
    effectiveDate: '2026-07-01',
    scoreModel: 'FICO',
    minTerm: 36,
    maxVehicleAge: 13,
    termMileageCaps: [
      { maxMileage: 199999, maxTerm: 84 },
      { maxMileage: 9999999, maxTerm: 60 },
    ],
    tiers: [
      t('Tier 1 (700+)', 700, undefined, [5.24, 5.49, 5.74, 5.99], [5.49, 5.74, 5.99, 6.24]),
      t('Tier 2 (680–699)', 680, 699, [5.49, 5.74, 5.99, 6.24], [5.74, 5.99, 6.24, 6.74]),
      t('Tier 3 (640–679)', 640, 679, [6.74, 7.49, 7.74, 7.84], [6.99, 7.74, 7.99, 8.34]),
      t('Tier 4 (639 & below)', 0, 639, [10.24, 10.74, 11.24, 11.49], [10.49, 10.99, 11.49, 11.99]),
    ],
    valuation: 'New: MSRP. Used: KBB retail. LTV includes tax, license, service contract and GAP.',
    contact: { phone: 'Gerardo 925-454-4175 · Jessica 925-454-4127' },
    notes: [
      'New = current or previous model year under 7,500 miles',
      'Max negative trade-in $5,000; GAP max $995; service contract max $3,500',
      '14 model years or older not financed; 200k+ miles max 60 months',
      'Minimum term 36 months',
      'Rates listed are base rates only. Dealer flat is not printed on this sheet.',
      'rate sheet may be stale',
    ],
    source: '8e4d-oefederalrates12-19-26.pdf (effective 2026-07-01)',
  };
})();

/* ───────────────────────── 19. Ridgeline FCU ───────────────────────── */
const ridgeline: LenderProgram = {
  partnerKey: 'ridgeline-fcu',
  name: 'Ridgeline Federal Credit Union',
  type: 'credit_union',
  effectiveDate: '2026-06-18',
  scoreModel: 'Credit score',
  maxVehicleAge: 10,
  tiers: [
    {
      label: 'A (670 & up)',
      minScore: 670,
      maxLtv: 110,
      rates: [
        { maxTerm: 60, rate: 4.74 },
        { minTerm: 61, maxTerm: 72, rate: 4.99 },
        { minYear: 2024, minTerm: 73, maxTerm: 84, minAmount: 25000, rate: 5.24 },
      ],
    },
    {
      label: 'B (600–669)',
      minScore: 600,
      maxScore: 669,
      maxLtv: 100,
      rates: [
        { maxTerm: 60, rate: 8.24 },
        { minTerm: 61, maxTerm: 72, rate: 8.74 },
      ],
    },
    { label: 'C (599 & below)', minScore: 0, maxScore: 599, maxLtv: 100, rates: [{ maxTerm: 60, rate: 16.99 }] },
  ],
  valuation: 'New: 110%/100% MSRP or cash price. Used: NADA clean retail.',
  notes: [
    'ACH payment, payroll deduction or auto transfer required',
    '84 months only on current + 2 previous model years, $25,000 minimum',
    'Used vehicles must be 10 years old or newer',
    'Scanned sheet — no flat schedule or contact printed',
  ],
  source: 'Ridgeline_Federal_Credit_Union.pdf',
};

/* ───────────────────────── 20. UCCU ─────────────────────────
 * Main program only. The subprime program and the college-grad program
 * have limits on the sheet but no subprime rate grid, and the lender
 * model holds one program per lender, so those two are notes.
 */
const uccu: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 63 }, { minTerm: 64, maxTerm: 75 }, { minTerm: 76, maxTerm: 84 }];
  const band = (label: string, minScore: number, maxScore: number | undefined, rowsForBand: { maxLtv?: number; rates: number[] }[]): LenderTier => ({
    label,
    minScore,
    maxScore,
    rates: rowsForBand.flatMap((row) => rows(cols, row.rates, { minYear: 2011, maxYear: 2026, ...(row.maxLtv != null ? { maxLtv: row.maxLtv } : {}) })),
  });
  return {
    partnerKey: 'uccu',
    name: 'UCCU',
    type: 'credit_union',
    effectiveDate: '2026-12-11',
    scoreModel: 'TransUnion Vantage 4',
    minScore: 560,
    maxTerm: 84,
    maxOtdLtv: 150,
    processingFee: 75,
    tiers: [
      band('A+ (760+)', 760, undefined, [
        { maxLtv: 120, rates: [5.49, 5.74, 6.49] },
        { maxLtv: 130, rates: [5.74, 5.99, 6.74] },
      ]),
      band('A (720–759)', 720, 759, [
        { maxLtv: 120, rates: [5.74, 5.99, 6.74] },
        { maxLtv: 125, rates: [5.99, 6.24, 6.99] },
      ]),
      band('B (680–719)', 680, 719, [
        { maxLtv: 110, rates: [6.74, 6.99, 7.74] },
        { maxLtv: 120, rates: [6.99, 7.24, 7.99] },
      ]),
      band('C (620–679)', 620, 679, [{ maxLtv: 100, rates: [8.74, 8.99, 9.74] }]),
      // Advance is case-by-case on the sheet, so no LTV cap is stored.
      band('D (560–619)', 560, 619, [{ rates: [11.99, 12.24, 12.99] }]),
      band('Q (no score)', 0, 0, [{ maxLtv: 90, rates: [11.99, 12.24, 12.99] }]),
    ],
    rateAdds: [
      { label: 'Model year 2011–2018, up to 63 mo', add: 1.25, maxYear: 2018, maxTerm: 63, group: 'uccu-year' },
      { label: 'Model year 2011–2018, 64–84 mo', add: 1.5, maxYear: 2018, minTerm: 64, group: 'uccu-year' },
    ],
    flats: [
      { label: 'First-time buyer 1%', firstTimeBuyer: true, pct: 1 },
      { label: '720+, 2019+, under 100k mi', minScore: 720, minYear: 2019, maxMileage: 99999, pct: 2.25 },
      { label: '680+, 2019+, under 100k mi', minScore: 680, minYear: 2019, maxMileage: 99999, pct: 1.5 },
      { label: '620+, 2017+, under 125k mi', minScore: 620, minYear: 2017, maxMileage: 125000, pct: 1 },
    ],
    flatMax: 1600,
    flatMinAmount: 10000,
    valuation: 'Pacific NW J.D. Power Retail. No CPO add. Max out-the-door advance 150% LTV.',
    notes: [
      'Main program DTI is not on the sheet — credit union default 43% applies',
      'A+ backend max $4,500 warranty + $1,000 GAP; A $4,000 + $1,000 GAP; B $3,500 + $1,000 GAP; C $3,000 + $1,000 GAP',
      'D advance and backend are case-by-case; Q advance is 80–90%',
      'Funding discounts, not applied to the quoted rate: −0.25% UCCU Elevated Checking, −0.25% ACH',
      'Rate match with America First, Mountain America, Cyprus, Goldenwest, and Canyon View',
      '$75 processing fee per funded loan, short-funded, not on the contract',
      'No flat at 619 or below, 2016 or older, or over 125,000 miles',
      'Dealer score may be used case-by-case for at most a 1-tier bump',
      'Membership: family, Financial Fitness Association, or $10 new-member fee — no separate membership check',
      'Out-of-state buyers accepted',
      'Not accepted: ITIN, cash-out, power of attorney, business loans, trust accounts',
      'Subprime program (rates not printed): scores to 560, 1.50% flat, backend up to $5,000, max 84 months, vehicle age 11, $60,000 before backend / $65,000 after, 150,000 miles, DTI 50%, PTI 18%. Term limits: ≤48 mo 11 yrs/150k; 49–60 11 yrs/125k; 61–72 9 yrs/100k; 73–75 6 yrs/100k; 76–84 4 yrs/60k. Apps valid 30 days, first payment within 45 days. No fully electric, motorcycles, commercial, or branded/salvage. No rate match. Modeled as limits only.',
      'College grad program: TransUnion Classic 08, max front end $35,000, max backend $3,000, 90–100% LTV, bachelor’s or master’s within 4 years. Stored as a note — the lender model has one program per lender.',
    ],
    source: '8e4d-UCCU_rates10-19-26.pdf (effective 2026-12-11; same sheet already loaded)',
  };
})();

/* ───────────────────────── 21. Hercules First FCU ─────────────────────────
 * Sheet as of Feb 1, 2026. Freedom Loan rates for 599 and below are not printed.
 */
const hercules: LenderProgram = (() => {
  const cols: TermCol[] = [{ maxTerm: 59 }, { minTerm: 60, maxTerm: 60 }, { minTerm: 72, maxTerm: 72 }, { minTerm: 84, maxTerm: 84 }];
  const band = (ltv: number, rates: number[]) => rows(cols, rates, { maxLtv: ltv, minYear: 2017, maxYear: 2026, maxMileage: 125000 });
  const tier = (label: string, minScore: number, maxScore: number | undefined, low: number[], mid: number[], high: number[]): LenderTier => ({
    label,
    minScore,
    maxScore,
    maxLtv: 125,
    rates: [...band(80, low), ...band(125, mid), ...rows(cols, high, { minYear: 2017, maxYear: 2026, maxMileage: 125000 })],
  });
  return {
    partnerKey: 'hercules-ffcu',
    name: 'Hercules First Federal Credit Union',
    type: 'credit_union',
    effectiveDate: '2026-02-01',
    scoreModel: 'Experian FICO V9',
    minScore: 600,
    minYear: 2017,
    maxMileage: 125000,
    maxVehicleAge: 9,
    processingFee: 39,
    firstTimeBuyerAllowed: false,
    tiers: [
      tier('Platinum (750+)', 750, undefined, [4.89, 5.19, 5.69, 6.19], [5.19, 5.49, 5.99, 6.49], [5.49, 5.79, 6.24, 6.79]),
      tier('A+ (720–749)', 720, 749, [5.19, 5.49, 5.99, 6.49], [5.49, 5.79, 6.29, 6.79], [5.79, 6.09, 6.59, 7.09]),
      // Sheet prints 7.79 for A / >125% / under 60 months, then 6.84 at 60 months. Loaded as printed.
      tier('A (680–719)', 680, 719, [6.19, 6.24, 6.99, 7.49], [6.49, 6.54, 7.29, 7.79], [7.79, 6.84, 7.59, 8.09]),
      tier('B (650–679)', 650, 679, [8.19, 8.49, 8.99, 9.49], [8.49, 8.79, 9.29, 9.79], [8.79, 9.09, 9.59, 10.09]),
      tier('C (600–649)', 600, 649, [11.19, 11.49, 11.99, 12.49], [11.49, 11.79, 12.29, 12.79], [11.79, 12.09, 12.59, 13.09]),
    ],
    flats: [
      { label: 'Platinum, A+, A', minScore: 680, minAmount: 7500, pct: 2.25 },
      { label: 'B and below', minScore: 600, minAmount: 7500, pct: 2 },
    ],
    flatMax: 1700,
    flatMinAmount: 7500,
    valuation: 'Used: JD Power Pacific Northwest retail, or KBB if not listed. No CPO add. Front end limited to 125%. New: current or previous model year through March under 15,000 miles, front end limited to 115% of invoice.',
    lienholder: 'Hercules First Federal Credit Union, 3141 West 4700 So, Salt Lake City, UT 84129',
    states: ['UT'],
    notes: [
      'rate sheet may be stale',
      '550–599 and 549 or less: refer to Hercules Freedom Loan Program. Rates are not printed.',
      'No first-time buyers. No vehicles older than 9 model years or over 125,000 miles.',
      'Will not lend outside Utah. Membership: live or work in Salt Lake, Utah, Davis, or Tooele counties, or immediate family of a member.',
      'Existing-member discounts are not applied by default: 0.50% loyalty on the header, and 0.25% for each open product.',
      'Backend: $4,000 up to $20,000 front end; $5,000 from $20,000.01 to $29,999.99; $6,000 at $40,000 and above. The sheet does not print a band for $30,000 to $39,999.99.',
      'A tier, over 125% LTV, under 60 months is printed as 7.79, higher than the 60-month rate of 6.84. Loaded as printed.',
      'Columns are labeled <60 mo, 60 mo, 72 mo, and 84 mo. No rate is printed for 61–71 or 73–83.',
      'DTI cap is not printed.',
    ],
    source: '8e4d-herculesrates12-19-26.pdf (as of 2026-02-01)',
  };
})();

/** Caps printed on the Dec 19 sheets. A missing field means the sheet did not print it. */
const TIER_CAPS: Record<string, Record<string, Partial<LenderTier>>> = {
  'alpine-fcu': {
    'FICO 720+': { warrantyCap: 4000, warrantyCapPct: 15, gapCap: 1000 },
    'FICO 680–719': { warrantyCap: 3500, warrantyCapPct: 15, gapCap: 1000 },
    'FICO 640–679': { warrantyCap: 3000, warrantyCapPct: 15, gapCap: 1000 },
    'FICO 600–639': { gapCap: 1000, backendNote: 'Warranty cap is not printed for this tier. 2016 and older: CUDL GAP only.' },
    'FICO 599 & below': { backendNote: 'LTV and backend caps are not printed for this tier.' },
  },
  'america-first-cu': {
    'FICO 760+': { maxLtv: 135, backendNote: 'Backend over advance: 2021+ not to exceed 25% of vehicle value; 2020 and older 15%. No warranty or GAP dollar cap is printed.' },
    'FICO 720–759': { maxLtv: 125, backendNote: 'Backend over advance: 2021+ not to exceed 25% of vehicle value; 2020 and older 15%. No warranty or GAP dollar cap is printed.' },
    'FICO 680–719': { maxLtv: 120, backendNote: 'Backend over advance: 2021+ not to exceed 25% of vehicle value; 2020 and older 15%. No warranty or GAP dollar cap is printed.' },
    'FICO 660–679': { maxLtv: 120, backendNote: 'Higher advance shows 15% backend over advance. No warranty or GAP dollar cap is printed.' },
    'FICO 640–659': { maxLtv: 120, backendNote: 'Higher advance shows 15% backend over advance. No warranty or GAP dollar cap is printed.' },
  },
  'canyon-view-cu': {
    'Tier 1 (780+)': { maxLtv: 130, gapCap: 1000, backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount, not by tier. Max OTD 150%.' },
    'Tier 2 (740–779)': { maxLtv: 125, gapCap: 1000, backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount, not by tier. Max OTD 150%.' },
    'Tier 3 (700–739)': { maxLtv: 110, gapCap: 1000, backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount, not by tier. Max OTD 150%.' },
    'Tier 4 (670–699)': { maxLtv: 105, gapCap: 1000, backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount, not by tier. Max OTD 150%.' },
    'Tier 5 (640–669)': { maxLtv: 100, gapCap: 1000, backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount, not by tier. Max OTD 150%.' },
  },
  'cu-of-colorado': {
    'Super Tier+ (780+)': { maxOtdLtv: 140, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'Super Tier (760–779)': { maxOtdLtv: 140, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'A+ (740–759)': { maxOtdLtv: 140, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'A (720–739)': { maxOtdLtv: 140, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'B+ (700–719)': { maxOtdLtv: 120, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'B (680–699)': { maxOtdLtv: 120, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'C+ (660–679)': { maxOtdLtv: 115, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
    'C (640–659)': { maxOtdLtv: 115, backendNote: 'Warranty 2WD $3,000 or 10% of value; 4WD $4,000 or 10%. GAP $700 or 3% of amount financed, whichever is greater. Anti-theft max $1,000. Not split by tier.' },
  },
  'cyprus-cu': {
    'A+ (750+)': { warrantyCap: 6000, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 150 },
    'A (690–749)': { warrantyCap: 6000, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 150 },
    'B (660–689)': { gapCap: 1000, maxOtdLtv: 150, backendNote: 'Warranty cap is not printed for this tier.' },
    'C (620–659)': { gapCap: 1000, maxOtdLtv: 150, backendNote: 'Warranty cap is not printed for this tier.' },
    'D (619 or less)': { gapCap: 1000, maxOtdLtv: 150, backendNote: 'Warranty cap is not printed for this tier.' },
  },
  'deseret-first-cu': {
    'A+ (750+)': { gapCap: 1200, warrantyCap: 7000, backendNote: 'Also up to $1,000 key/rim/tire and $2,000 windshield. Guideline, not a hard tier split.' },
    'A (720–749)': { gapCap: 1200, warrantyCap: 7000, backendNote: 'Also up to $1,000 key/rim/tire and $2,000 windshield. Guideline, not a hard tier split.' },
    'B+ (690–719)': { gapCap: 1200, warrantyCap: 7000, backendNote: 'Also up to $1,000 key/rim/tire and $2,000 windshield. Guideline, not a hard tier split.' },
    'B (660–689)': { gapCap: 1200, warrantyCap: 7000, backendNote: 'Also up to $1,000 key/rim/tire and $2,000 windshield. Guideline, not a hard tier split.' },
    'C (630–659)': { gapCap: 1200, warrantyCap: 7000, backendNote: 'Also up to $1,000 key/rim/tire and $2,000 windshield. Guideline, not a hard tier split.' },
  },
  'elevate-cu': {
    'A+ (720+)': { maxOtdLtv: 125, backendNote: 'Advance is printed as OTD. No warranty or GAP dollar cap is printed.' },
    'A (680–719)': { maxOtdLtv: 125, backendNote: 'Advance is printed as OTD. No warranty or GAP dollar cap is printed.' },
    'B (660–679)': { maxOtdLtv: 115, backendNote: 'Advance is printed as OTD. No warranty or GAP dollar cap is printed.' },
    'C (620–659)': { maxOtdLtv: 110, backendNote: 'Advance is printed as OTD. No warranty or GAP dollar cap is printed.' },
    'D (580–619)': { maxOtdLtv: 100, backendNote: 'Advance is printed as OTD. No warranty or GAP dollar cap is printed.' },
    'E (0–579)': { backendNote: 'OTD advance and backend caps are not printed for this tier.' },
  },
  'goldenwest-cu': {
    'Tier 1 (740+)': { maxLtv: 140, backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed. 140% row is underwriter discretion.' },
    'Tier 2 (720–739, new members)': { maxLtv: 140, backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed. 140% row is underwriter discretion.' },
    'Tier 3 (680–719)': { maxLtv: 125, backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed.' },
    'Tier 4 (660–679)': { maxLtv: 125, backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed.' },
    'Tier 5 (640–659)': { maxLtv: 125, backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed.' },
    'Tier 6 (600–639)': { backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed.' },
    'Tier 7 (599 & below)': { backendNote: 'May over-advance $995 for CUDL GAP. No warranty dollar cap is printed.' },
  },
  'granite-cu': {
    'A (720+)': { maxLtv: 125, backendCap: 4000 },
    'B (680–719)': { maxLtv: 115, backendCap: 4000 },
    'C (650–679)': { backendCap: 4000 },
    'D (620–649)': { backendCap: 4000 },
    'E (619 & below)': { backendCap: 4000 },
  },
  'haven-cu': {
    'A+ (740+)': { maxOtdLtv: 125, backendCap: 5000, backendNote: 'NALN max LTV 125%. Dealer GAP advance up to $795.' },
    'A1 (700–739)': { maxOtdLtv: 125, backendCap: 4000, backendNote: 'NALN max LTV 125%. Dealer GAP advance up to $795.' },
    'A2 (690–699)': { maxOtdLtv: 125, backendCap: 4000, backendNote: 'NALN max LTV 125%. Dealer GAP advance up to $795.' },
    'B1 (680–689)': { maxOtdLtv: 120, backendCap: 4000, backendNote: 'NALN max LTV 120%. Dealer GAP advance up to $795.' },
    'B2 (670–679)': { maxOtdLtv: 120, backendCap: 3000, backendNote: 'NALN max LTV 120%. Dealer GAP advance up to $795.' },
    'B3 (660–669)': { maxOtdLtv: 120, backendCap: 3000, backendNote: 'NALN max LTV 120%. Dealer GAP advance up to $795.' },
    'B4 (650–659)': { maxOtdLtv: 115, backendCap: 2000, backendNote: 'NALN max LTV 115%. Dealer GAP advance up to $795.' },
  },
  'jordan-cu': {
    '751+': { maxLtv: 125, warrantyCap: 5000, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 140 },
    '721–750': { maxLtv: 125, warrantyCap: 5000, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 140 },
    '690–720': { maxLtv: 120, warrantyCap: 5000, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 140 },
    '660–689': { maxLtv: 115, warrantyCap: 3500, warrantyCapPct: 15, gapCap: 1000, maxOtdLtv: 140 },
    '630–659': { maxLtv: 115, gapCap: 1000, maxOtdLtv: 140, backendNote: 'Warranty dollar cap is not printed for this tier. 2018–2023 is 105% LTV.' },
    '600–629': { maxLtv: 115, gapCap: 1000, maxOtdLtv: 140, backendNote: 'Warranty dollar cap is not printed for this tier. 2018–2023 is 105% LTV.' },
  },
  'members-first-cu': {
    'FICO 740+': { backendNote: 'No warranty or GAP dollar cap is printed. 84-month max LTV is 110%.' },
    'FICO 690–739': { backendNote: 'No warranty or GAP dollar cap is printed. 84-month max LTV is 110%.' },
    'FICO 660–689': { backendNote: 'No warranty or GAP dollar cap is printed. 84-month max LTV is 110%.' },
    'FICO 620–659': { backendNote: 'No warranty or GAP dollar cap is printed.' },
    'FICO 580–619': { backendNote: 'No warranty or GAP dollar cap is printed.' },
    'FICO under 580': { backendNote: 'No warranty or GAP dollar cap is printed.' },
  },
  'mountain-america-cu': {
    'Tier 1 (730+)': { warrantyCap: 6500, warrantyCapPct: 15, gapCap: 1200 },
    'Tier 2 (675–729)': { warrantyCap: 6500, warrantyCapPct: 15, gapCap: 1200 },
    'Tier 3 (645–674)': { warrantyCap: 6500, warrantyCapPct: 15, gapCap: 1200 },
    'Tier 4 (625–644)': { warrantyCap: 6500, warrantyCapPct: 15, gapCap: 1200 },
  },
  'oe-fcu': {
    'Tier 1 (700+)': { warrantyCap: 3500, gapCap: 995, backendNote: 'LTV includes tax, license, service contract, and GAP.' },
    'Tier 2 (680–699)': { warrantyCap: 3500, gapCap: 995, backendNote: 'LTV includes tax, license, service contract, and GAP.' },
    'Tier 3 (640–679)': { warrantyCap: 3500, gapCap: 995, backendNote: 'LTV includes tax, license, service contract, and GAP.' },
    'Tier 4 (639 & below)': { warrantyCap: 3500, gapCap: 995, backendNote: 'LTV includes tax, license, service contract, and GAP.' },
  },
  'eastern-utah-ccu': {
    'Tier 1 (770+)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 2 (740–769)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 3 (710–739)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 4 (680–709)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 5 (640–679)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 6 (610–639)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 7 (590–609)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 8 (550–589)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
    'Tier 9 (549 & below)': { backendNote: 'No LTV, warranty, or GAP cap is printed on the sheet.' },
  },
  'elko-fcu': {
    'A+ (720+)': { backendNote: 'No LTV, warranty, or GAP dollar cap is printed. Deals over 120% LTV add 0.50%.' },
    'A (680–719)': { backendNote: 'No LTV, warranty, or GAP dollar cap is printed. Deals over 120% LTV add 0.50%.' },
    'B (640–679)': { backendNote: 'No LTV, warranty, or GAP dollar cap is printed. Deals over 120% LTV add 0.50%.' },
    'C (600–639)': { backendNote: 'No LTV, warranty, or GAP dollar cap is printed. Deals over 120% LTV add 0.50%.' },
  },
  uccu: {
    'A+ (760+)': { maxLtv: 130, warrantyCap: 4500, gapCap: 1000 },
    'A (720–759)': { maxLtv: 125, warrantyCap: 4000, gapCap: 1000 },
    'B (680–719)': { maxLtv: 120, warrantyCap: 3500, gapCap: 1000 },
    'C (620–679)': { maxLtv: 100, warrantyCap: 3000, gapCap: 1000 },
    'D (560–619)': { backendNote: 'Advance and backend are case-by-case.' },
    'Q (no score)': { maxLtv: 90, backendNote: 'Advance is 80–90%. Backend cap is not printed.' },
  },
  'hercules-ffcu': {
    'Platinum (750+)': { backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount. No band is printed for $30,000–$39,999.99. GAP cap is not printed separately.' },
    'A+ (720–749)': { backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount. No band is printed for $30,000–$39,999.99. GAP cap is not printed separately.' },
    'A (680–719)': { backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount. No band is printed for $30,000–$39,999.99. GAP cap is not printed separately.' },
    'B (650–679)': { backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount. No band is printed for $30,000–$39,999.99. GAP cap is not printed separately.' },
    'C (600–649)': { backendNote: 'Total backend $4,000 / $5,000 / $6,000 by front-end loan amount. No band is printed for $30,000–$39,999.99. GAP cap is not printed separately.' },
  },
};

function stampTierCaps(program: LenderProgram): LenderProgram {
  const caps = program.partnerKey ? TIER_CAPS[program.partnerKey] : undefined;
  if (!caps) return program;
  for (const tier of program.tiers) {
    const extra = caps[tier.label];
    if (extra) Object.assign(tier, extra);
  }
  return program;
}

export const PARTNER_LENDERS: LenderProgram[] = [
  alpine,
  americaFirst,
  canyonView,
  cps,
  cuColorado,
  cyprus,
  deseret,
  easternUtah,
  elevate,
  elko,
  gls,
  goldenwest,
  granite,
  haven,
  jordan,
  membersFirst,
  macu,
  oe,
  ridgeline,
  uccu,
  hercules,
].map(stampTierCaps);
