import { getSocketIO } from '../utils/socketEmitter';
import { SerializedRepoUpdate } from './repoUpdate.types';

export interface RepoUpdateBroadcast {
  updates: SerializedRepoUpdate[];
  repoFullName: string;
  branch: string;
}

export function groupRepoUpdateBroadcasts(updates: SerializedRepoUpdate[]): RepoUpdateBroadcast[] {
  const groups = new Map<string, SerializedRepoUpdate[]>();
  for (const update of updates) {
    const key = `${update.repoFullName}\n${update.branch}`;
    const existing = groups.get(key);
    if (existing) existing.push(update);
    else groups.set(key, [update]);
  }
  return [...groups.values()].map((group) => ({
    updates: group,
    repoFullName: group[0].repoFullName,
    branch: group[0].branch,
  }));
}

export function emitRepoUpdateBroadcasts(updates: SerializedRepoUpdate[]): void {
  const io = getSocketIO();
  if (!io || updates.length === 0) return;
  for (const payload of groupRepoUpdateBroadcasts(updates)) {
    io.emit('repo-update:new', payload);
  }
}
