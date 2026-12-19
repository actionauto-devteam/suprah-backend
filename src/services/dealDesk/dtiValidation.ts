/**
 * Check the unverified 43% DTI guidance against recorded lender outcomes.
 *
 * Approval predictions store lender, rate, payment, and LTV. Outcomes store
 * the result and the lender. Neither record stores DTI, so this report can
 * only count a row when a caller supplies a DTI from somewhere else.
 */
export const DTI_VALIDATION_THRESHOLD = 43;

export interface DtiOutcomeRow {
  lenderName?: string | null;
  dti?: number | null;
  result?: string | null;
}

export interface DtiLenderSplit {
  lender: string;
  approvedAtOrBelow: number;
  declinedAtOrBelow: number;
  approvedAbove: number;
  declinedAbove: number;
}

export function approvalDtiValidation(rows: DtiOutcomeRow[]): {
  dtiRecorded: boolean;
  threshold: number;
  note: string;
  lenders: DtiLenderSplit[];
} {
  const usable = rows.filter((row) => typeof row.dti === 'number' && Number.isFinite(row.dti) && row.lenderName);
  if (!usable.length) {
    return {
      dtiRecorded: false,
      threshold: DTI_VALIDATION_THRESHOLD,
      note: 'Approval predictions and outcomes store the lender, result, rate, payment, and LTV. They do not store DTI, so approvals and declines above and below 43% cannot be counted from that data.',
      lenders: [],
    };
  }
  const byLender = new Map<string, DtiLenderSplit>();
  for (const row of usable) {
    const lender = String(row.lenderName);
    const split = byLender.get(lender) || { lender, approvedAtOrBelow: 0, declinedAtOrBelow: 0, approvedAbove: 0, declinedAbove: 0 };
    const approved = row.result === 'approved_as_is' || row.result === 'countered';
    const declined = row.result === 'declined';
    if (!approved && !declined) {
      byLender.set(lender, split);
      continue;
    }
    const above = (row.dti as number) > DTI_VALIDATION_THRESHOLD;
    if (above && approved) split.approvedAbove += 1;
    else if (above && declined) split.declinedAbove += 1;
    else if (!above && approved) split.approvedAtOrBelow += 1;
    else if (!above && declined) split.declinedAtOrBelow += 1;
    byLender.set(lender, split);
  }
  return {
    dtiRecorded: true,
    threshold: DTI_VALIDATION_THRESHOLD,
    note: 'Counts use the DTI supplied with each row. Approval tracking itself does not store DTI.',
    lenders: [...byLender.values()].sort((a, b) => a.lender.localeCompare(b.lender)),
  };
}
