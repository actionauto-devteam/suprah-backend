import mongoose from 'mongoose';

export const leadPersonIdOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

export function leadPersonCondition(userId: unknown) {
  return { $or: [{ assignedTo: userId }, { 'splitRep.userId': userId }, { onlineRep: userId }] };
}

export function leadExtraRepIds(lead: any): string[] {
  const owner = leadPersonIdOf(lead?.assignedTo);
  const ids = [leadPersonIdOf(lead?.splitRep?.userId), leadPersonIdOf(lead?.onlineRep)].filter((id) => id && id !== owner);
  return [...new Set<string>(ids)];
}
