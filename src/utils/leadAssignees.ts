import mongoose from 'mongoose';

export type LeadPersonMatch = {
  ids: string[];
  names?: string[];
};

export const leadPersonIdOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

const uniqueIds = (ids: unknown[]): string[] => [...new Set(ids.map(leadPersonIdOf).filter(Boolean))];

const uniqueNames = (names: unknown[]): string[] =>
  [...new Set(names.map((name) => String(name ?? '').trim().toLowerCase()).filter((name) => name && !mongoose.isValidObjectId(name)))];

const storedText = (field: string) => ({
  $convert: { input: `$${field}`, to: 'string', onError: '', onNull: '' },
});

const storedName = (field: string) => ({
  $toLower: { $trim: { input: storedText(field) } },
});

/** Match a stored person field whether it is an ObjectId, a hex string, or a legacy name. */
export function leadStoredPersonCondition(field: string, match: LeadPersonMatch): Record<string, unknown> | null {
  const ids = uniqueIds(match.ids);
  const names = uniqueNames(match.names ?? []);
  const clauses: Record<string, unknown>[] = [];
  if (ids.length) clauses.push({ $expr: { $in: [storedText(field), ids] } });
  if (names.length) clauses.push({ $expr: { $in: [storedName(field), names] } });
  if (!clauses.length) return null;
  return clauses.length === 1 ? clauses[0] : { $or: clauses };
}

export function leadHelperRepCondition(match: LeadPersonMatch): Record<string, unknown> | null {
  const ids = uniqueIds(match.ids);
  const names = uniqueNames(match.names ?? []);
  if (!ids.length && !names.length) return null;
  const checks: Record<string, unknown>[] = [];
  if (ids.length) {
    checks.push({ $in: [{ $convert: { input: '$$helper.userId', to: 'string', onError: '', onNull: '' } }, ids] });
  }
  if (names.length) {
    checks.push({
      $in: [
        { $toLower: { $trim: { input: { $convert: { input: '$$helper.name', to: 'string', onError: '', onNull: '' } } } } },
        names,
      ],
    });
  }
  return {
    $expr: {
      $anyElementTrue: {
        $map: {
          input: { $ifNull: ['$helperReps', []] },
          as: 'helper',
          in: checks.length === 1 ? checks[0] : { $or: checks },
        },
      },
    },
  };
}

export function leadUnassignedSalesRepCondition(): Record<string, unknown> {
  return {
    $or: [
      { assignedTo: null },
      { $expr: { $eq: [storedText('assignedTo'), ''] } },
    ],
  };
}

export function leadOwnSalesRepCondition(match: LeadPersonMatch): Record<string, unknown>[] {
  return [
    leadStoredPersonCondition('assignedTo', match),
    leadStoredPersonCondition('splitRep.userId', match),
    leadStoredPersonCondition('splitRep.name', { ids: [], names: match.names }),
    leadStoredPersonCondition('onlineRep', match),
    leadHelperRepCondition(match),
  ].filter((clause): clause is Record<string, unknown> => Boolean(clause));
}

export function leadPersonCondition(userId: unknown) {
  const match = { ids: [leadPersonIdOf(userId)].filter(Boolean) };
  const clauses = [
    leadStoredPersonCondition('assignedTo', match),
    leadStoredPersonCondition('splitRep.userId', match),
    leadStoredPersonCondition('onlineRep', match),
  ].filter((clause): clause is Record<string, unknown> => Boolean(clause));
  return clauses.length ? { $or: clauses } : { _id: { $in: [] } };
}

export function leadPersonMatchCondition(match: LeadPersonMatch) {
  const clauses = leadOwnSalesRepCondition(match);
  return clauses.length ? { $or: clauses } : { _id: { $in: [] } };
}

export function leadSalesRepFilterCondition(match: LeadPersonMatch) {
  const clauses = [
    leadStoredPersonCondition('assignedTo', match),
    leadStoredPersonCondition('splitRep.userId', match),
    leadStoredPersonCondition('splitRep.name', { ids: [], names: match.names }),
  ].filter((clause): clause is Record<string, unknown> => Boolean(clause));
  return clauses.length ? { $or: clauses } : { _id: { $in: [] } };
}

export function leadOnlineRepFilterCondition(match: LeadPersonMatch) {
  return leadStoredPersonCondition('onlineRep', match) || { _id: { $in: [] } };
}

export function leadExtraRepIds(lead: any): string[] {
  const owner = leadPersonIdOf(lead?.assignedTo);
  const ids = [leadPersonIdOf(lead?.splitRep?.userId), leadPersonIdOf(lead?.onlineRep)].filter((id) => id && id !== owner);
  return [...new Set<string>(ids)];
}
