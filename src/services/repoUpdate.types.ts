export type RepoUpdateSource = 'webhook' | 'poll';

export interface RepoUpdateChanges {
  added: string[];
  modified: string[];
  removed: string[];
  filesChanged: number;
  additions: number;
  deletions: number;
}

/** Snapshot of a tracked repository copied onto each stored update. */
export interface TrackedRepoRef {
  key: string;
  fullName: string;
  displayName: string;
  category: string;
  defaultBranch: string;
}

export interface TrackedRepositorySeed extends TrackedRepoRef {
  enabled?: boolean;
}

/**
 * A commit ready to upsert. `source` is applied by the caller (webhook vs poll)
 * so the same draft shape is used for both ingestion paths.
 */
export interface RepoUpdateDraft {
  repoKey: string;
  repoFullName: string;
  repoName: string;
  displayName: string;
  category: string;
  branch: string;
  commitId: string;
  shortCommitId: string;
  commitMessage: string;
  commitTitle: string;
  authorName: string;
  authorUsername: string;
  authorEmail: string;
  authorAvatarUrl: string;
  pusherName: string;
  timestamp: Date;
  commitUrl: string;
  compareUrl: string;
  changes: RepoUpdateChanges;
}

export interface SerializedRepoUpdate {
  _id: string;
  repoKey: string;
  repoFullName: string;
  repoName: string;
  displayName: string;
  category: string;
  branch: string;
  commitId: string;
  shortCommitId: string;
  commitMessage: string;
  commitTitle: string;
  authorName: string;
  authorUsername: string;
  authorEmail: string;
  authorAvatarUrl: string;
  pusherName: string;
  timestamp: string;
  commitUrl: string;
  compareUrl: string;
  changes: RepoUpdateChanges;
  source: RepoUpdateSource;
  createdAt?: string;
}

export interface SerializedTrackedRepository {
  _id?: string;
  key: string;
  fullName: string;
  displayName: string;
  category: string;
  enabled: boolean;
  defaultBranch: string;
  repoUrl: string;
  lastSyncedAt: string | null;
  lastEtag?: string | null;
  lastEventsEtag?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface RepoUpdateListQuery {
  category?: string;
  repo?: string;
  branch?: string;
  author?: string;
  search?: string;
  page?: number | string;
  limit?: number | string;
}

export interface GithubGetResult<T> {
  status: number;
  data: T | null;
  etag: string | null;
  remaining: number | null;
  resetAt: number | null;
  rateLimited: boolean;
  networkError: boolean;
}
