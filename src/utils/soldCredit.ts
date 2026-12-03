import mongoose from 'mongoose';

export type SoldCreditShare = { userId: string; credit: number };

const idOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

export function soldCreditShares(assignedTo: unknown, splitRep?: { userId?: unknown } | null): SoldCreditShare[] {
  const owner = idOf(assignedTo);
  if (!owner) return [];
  const partner = idOf(splitRep?.userId);
  if (!partner || partner === owner) return [{ userId: owner, credit: 1 }];
  return [
    { userId: owner, credit: 0.5 },
    { userId: partner, credit: 0.5 },
  ];
}
