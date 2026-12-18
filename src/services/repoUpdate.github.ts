import axios from 'axios';
import crypto from 'crypto';
import {
  GithubGetResult,
  RepoUpdateChanges,
  RepoUpdateDraft,
  TrackedRepoRef,
} from './repoUpdate.types';
import { repoNameFromFullName } from './repoUpdate.registry';

const SHA = /^[a-f0-9]{7,40}$/i;
const MAX_FILES = 200;
const MAX_MESSAGE = 10000;
const MAX_PATH = 500;

export function branchFromRef(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const value = ref.trim();
  if (!value) return null;
  if (value.startsWith('refs/heads/')) {
    const branch = value.slice('refs/heads/'.length).trim();
    return branch || null;
  }
  if (value.startsWith('refs/')) return null;
  return value;
}

export function shortCommitId(commitId: string): string {
  return commitId.slice(0, 7);
}

export function commitTitle(message: string): string {
  const line = message.split(/\r?\n/, 1)[0] || '';
  return line.trim().slice(0, 300);
}

export function verifyGithubSignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const provided = Buffer.from(signatureHeader);
  const computed = Buffer.from(expected);
  if (provided.length !== computed.length) return false;
  return crypto.timingSafeEqual(provided, computed);
}

/** When GITHUB_WEBHOOK_SECRET is unset, deliveries are accepted. When it is set, the HMAC must match. */
export function isGithubWebhookAuthorized(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string | undefined = process.env.GITHUB_WEBHOOK_SECRET,
): boolean {
  const trimmed = secret?.trim() ?? '';
  if (!trimmed) return true;
  return verifyGithubSignature(rawBody, signatureHeader, trimmed);
}

function text(value: unknown, max = 300): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const paths: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const path = entry.trim().slice(0, MAX_PATH);
    if (path) paths.push(path);
  }
  return paths;
}

function cap(paths: string[]): string[] {
  return paths.slice(0, MAX_FILES);
}

function emptyChanges(added: string[] = [], modified: string[] = [], removed: string[] = []): RepoUpdateChanges {
  return {
    added: cap(added),
    modified: cap(modified),
    removed: cap(removed),
    filesChanged: added.length + modified.length + removed.length,
    additions: 0,
    deletions: 0,
  };
}

function commitUrlFor(fullName: string, sha: string, explicit?: unknown): string {
  const url = text(explicit, 500);
  if (url) return url;
  return `https://github.com/${fullName}/commit/${sha}`;
}

function baseDraft(
  repo: TrackedRepoRef,
  branch: string,
  commitId: string,
  message: string,
  timestamp: Date,
  extras: Partial<RepoUpdateDraft> & { changes: RepoUpdateChanges },
): RepoUpdateDraft {
  const commitMessage = text(message, MAX_MESSAGE);
  return {
    repoKey: repo.key,
    repoFullName: repo.fullName,
    repoName: repoNameFromFullName(repo.fullName),
    displayName: repo.displayName,
    category: repo.category,
    branch,
    commitId,
    shortCommitId: shortCommitId(commitId),
    commitMessage,
    commitTitle: commitTitle(commitMessage),
    authorName: '',
    authorUsername: '',
    authorEmail: '',
    authorAvatarUrl: '',
    pusherName: '',
    timestamp,
    commitUrl: commitUrlFor(repo.fullName, commitId),
    compareUrl: '',
    ...extras,
    changes: extras.changes,
  };
}

export function parseGithubPush(repo: TrackedRepoRef, payload: any): RepoUpdateDraft[] {
  const branch = branchFromRef(payload?.ref);
  if (!branch || payload?.deleted === true) return [];
  const commits = Array.isArray(payload?.commits) ? payload.commits : [];
  const compareUrl = text(payload?.compare, 500);
  const pusherName = text(payload?.pusher?.name || payload?.pusher?.username || payload?.sender?.login, 200);
  const drafts: RepoUpdateDraft[] = [];
  for (const commit of commits) {
    const commitId = text(commit?.id || commit?.sha, 64).toLowerCase();
    if (!SHA.test(commitId)) continue;
    const added = stringList(commit?.added);
    const modified = stringList(commit?.modified);
    const removed = stringList(commit?.removed);
    const timestamp = parseDate(commit?.timestamp) || new Date();
    drafts.push(baseDraft(repo, branch, commitId, text(commit?.message, MAX_MESSAGE), timestamp, {
      authorName: text(commit?.author?.name, 200),
      authorUsername: text(commit?.author?.username, 200),
      authorEmail: text(commit?.author?.email, 320),
      pusherName,
      commitUrl: commitUrlFor(repo.fullName, commitId, commit?.url),
      compareUrl,
      changes: emptyChanges(added, modified, removed),
    }));
  }
  return drafts;
}

export function normalizeCommitListItem(repo: TrackedRepoRef, item: any, branch: string): RepoUpdateDraft | null {
  const commitId = text(item?.sha, 64).toLowerCase();
  if (!SHA.test(commitId)) return null;
  const message = text(item?.commit?.message, MAX_MESSAGE);
  const timestamp = parseDate(item?.commit?.author?.date || item?.commit?.committer?.date) || new Date();
  const parent = text(item?.parents?.[0]?.sha, 64).toLowerCase();
  const compareUrl = parent && SHA.test(parent)
    ? `https://github.com/${repo.fullName}/compare/${parent}...${commitId}`
    : commitUrlFor(repo.fullName, commitId, item?.html_url);
  return baseDraft(repo, branch, commitId, message, timestamp, {
    authorName: text(item?.commit?.author?.name, 200),
    authorEmail: text(item?.commit?.author?.email, 320),
    authorUsername: text(item?.author?.login, 200),
    authorAvatarUrl: text(item?.author?.avatar_url, 500),
    pusherName: text(item?.author?.login || item?.commit?.author?.name, 200),
    commitUrl: commitUrlFor(repo.fullName, commitId, item?.html_url),
    compareUrl,
    changes: emptyChanges(),
  });
}

export function normalizePushEventCommit(
  repo: TrackedRepoRef,
  event: any,
): RepoUpdateDraft[] {
  if (event?.type !== 'PushEvent') return [];
  const branch = branchFromRef(event?.payload?.ref);
  if (!branch) return [];
  const compareUrl = text(event?.payload?.compare, 500);
  const pusherName = text(event?.actor?.login || event?.payload?.pusher?.name, 200);
  const commits = Array.isArray(event?.payload?.commits) ? event.payload.commits : [];
  const drafts: RepoUpdateDraft[] = [];
  for (const commit of commits) {
    const commitId = text(commit?.sha || commit?.id, 64).toLowerCase();
    if (!SHA.test(commitId)) continue;
    const timestamp = parseDate(event?.created_at) || new Date();
    drafts.push(baseDraft(repo, branch, commitId, text(commit?.message, MAX_MESSAGE), timestamp, {
      authorName: text(commit?.author?.name, 200),
      authorEmail: text(commit?.author?.email, 320),
      pusherName,
      commitUrl: commitUrlFor(repo.fullName, commitId, commit?.url),
      compareUrl,
      changes: emptyChanges(),
    }));
  }
  return drafts;
}

export function applyCommitDetail(draft: RepoUpdateDraft, detail: any): RepoUpdateDraft {
  const message = text(detail?.commit?.message, MAX_MESSAGE) || draft.commitMessage;
  const files = Array.isArray(detail?.files) ? detail.files : null;
  let changes = draft.changes;
  if (files) {
    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];
    for (const file of files) {
      const name = text(file?.filename, MAX_PATH);
      if (!name) continue;
      const status = text(file?.status, 40);
      if (status === 'removed') removed.push(name);
      else if (status === 'added' || status === 'copied') added.push(name);
      else modified.push(name);
    }
    changes = {
      added: cap(added),
      modified: cap(modified),
      removed: cap(removed),
      filesChanged: files.length,
      additions: nonNegative(detail?.stats?.additions),
      deletions: nonNegative(detail?.stats?.deletions),
    };
  }
  const parent = text(detail?.parents?.[0]?.sha, 64).toLowerCase();
  const compareUrl = parent && SHA.test(parent)
    ? `https://github.com/${draft.repoFullName}/compare/${parent}...${draft.commitId}`
    : draft.compareUrl || text(detail?.html_url, 500) || draft.commitUrl;
  const timestamp = parseDate(detail?.commit?.author?.date) || draft.timestamp;
  return {
    ...draft,
    commitMessage: message,
    commitTitle: commitTitle(message),
    authorName: text(detail?.commit?.author?.name, 200) || draft.authorName,
    authorEmail: text(detail?.commit?.author?.email, 320) || draft.authorEmail,
    authorUsername: text(detail?.author?.login, 200) || draft.authorUsername,
    authorAvatarUrl: text(detail?.author?.avatar_url, 500) || draft.authorAvatarUrl,
    timestamp,
    commitUrl: commitUrlFor(draft.repoFullName, draft.commitId, detail?.html_url) || draft.commitUrl,
    compareUrl,
    changes,
  };
}

function nonNegative(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.floor(number);
}

function headerValue(headers: Record<string, unknown> | undefined, name: string): string | null {
  if (!headers) return null;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0] != null ? String(raw[0]) : null;
  if (raw == null || raw === '') return null;
  return String(raw);
}

function headerNumber(headers: Record<string, unknown> | undefined, name: string): number | null {
  const raw = headerValue(headers, name);
  if (raw == null) return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : null;
}

function isRateLimited(status: number, data: unknown, remaining: number | null): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (remaining === 0) return true;
  const message = JSON.stringify(data || '').toLowerCase();
  return message.includes('rate limit') || message.includes('secondary rate');
}

export async function githubGet<T>(
  url: string,
  params?: Record<string, string | number | undefined>,
  etag?: string | null,
): Promise<GithubGetResult<T>> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'suprah-backend-repo-updates',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (etag) headers['If-None-Match'] = etag;

  const query: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== '') query[key] = value;
  }

  try {
    const response = await axios.get(url, {
      headers,
      params: query,
      timeout: 15000,
      validateStatus: (status) => status === 200 || status === 304 || status === 403 || status === 404 || status === 422 || status === 429,
    });
    const responseHeaders = response.headers as Record<string, unknown>;
    const remaining = headerNumber(responseHeaders, 'x-ratelimit-remaining');
    const resetAt = headerNumber(responseHeaders, 'x-ratelimit-reset');
    const rateLimited = isRateLimited(response.status, response.data, remaining);
    return {
      status: response.status,
      data: response.status === 200 ? (response.data as T) : null,
      etag: headerValue(responseHeaders, 'etag'),
      remaining,
      resetAt,
      rateLimited,
      networkError: false,
    };
  } catch {
    return {
      status: 0,
      data: null,
      etag: null,
      remaining: null,
      resetAt: null,
      rateLimited: false,
      networkError: true,
    };
  }
}
