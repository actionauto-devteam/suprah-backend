import logger from '../utils/logger';
import { ApiError } from '../utils/ApiError';
import TrackedRepository from '../models/TrackedRepository.model';
import RepoUpdate from '../models/RepoUpdate.model';
import { emitRepoUpdateBroadcasts } from './repoUpdate.broadcast';
import {
  applyCommitDetail,
  githubGet,
  normalizeCommitListItem,
  normalizePushEventCommit,
  parseGithubPush,
} from './repoUpdate.github';
import {
  githubRepoUrl,
  repoKeyFromFullName,
  repoNameFromFullName,
  trackedRepositorySeeds,
} from './repoUpdate.registry';
import {
  RepoUpdateDraft,
  RepoUpdateListQuery,
  RepoUpdateSource,
  SerializedRepoUpdate,
  SerializedTrackedRepository,
  TrackedRepoRef,
} from './repoUpdate.types';

const DETAIL_BUDGET_WITH_TOKEN = 8;
const DETAIL_BUDGET_ANON = 1;
const MIN_REMAINING_FOR_DETAILS = 25;
const MIN_REMAINING_FOR_EVENTS = 8;
const MIN_REMAINING_FOR_BRANCHES = 40;
const MAX_BRANCH_TIPS = 5;

let syncCycle = 0;
let rateLimitUntil = 0;
let syncQueue: Promise<void> = Promise.resolve();

export function resetRepoUpdateSyncStateForTests(): void {
  syncCycle = 0;
  rateLimitUntil = 0;
  syncQueue = Promise.resolve();
}

interface RateBudget {
  remaining: number | null;
  rateLimited: boolean;
}

function hasGithubToken(): boolean {
  return Boolean(process.env.GITHUB_TOKEN?.trim());
}

function noteRate(
  budget: RateBudget,
  result: { remaining: number | null; rateLimited: boolean; resetAt: number | null },
): void {
  if (result.remaining != null) budget.remaining = result.remaining;
  if (!result.rateLimited) return;
  budget.rateLimited = true;
  const resetMs = result.resetAt ? result.resetAt * 1000 : Date.now() + 15 * 60 * 1000;
  rateLimitUntil = Math.max(rateLimitUntil, resetMs);
}

function allows(budget: RateBudget, minimum: number): boolean {
  if (budget.rateLimited) return false;
  if (budget.remaining == null) return hasGithubToken();
  return budget.remaining >= minimum;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function exact(value: string): RegExp {
  return new RegExp(`^${escapeRegex(value)}$`, 'i');
}

function contains(value: string): RegExp {
  return new RegExp(escapeRegex(value), 'i');
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return fallback;
  return Math.min(max, number);
}

export function buildUpdateFilter(query: RepoUpdateListQuery): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  const category = String(query.category || '').trim().toLowerCase();
  if (category && category !== 'all') and.push({ category: exact(category) });

  const repo = String(query.repo || '').trim();
  if (repo) {
    const matcher = exact(repo);
    and.push({ $or: [{ repoFullName: matcher }, { repoKey: matcher }, { repoName: matcher }] });
  }

  const branch = String(query.branch || '').trim();
  if (branch) and.push({ branch });

  const author = String(query.author || '').trim().slice(0, 200);
  if (author) {
    const matcher = contains(author);
    and.push({
      $or: [
        { authorName: matcher },
        { authorUsername: matcher },
        { authorEmail: matcher },
        { pusherName: matcher },
      ],
    });
  }

  const search = String(query.search || '').trim().slice(0, 200);
  if (search) {
    const matcher = contains(search);
    and.push({
      $or: [
        { commitMessage: matcher },
        { commitTitle: matcher },
        { commitId: matcher },
        { shortCommitId: matcher },
        { authorName: matcher },
        { authorUsername: matcher },
        { authorEmail: matcher },
        { pusherName: matcher },
        { repoFullName: matcher },
        { repoName: matcher },
        { displayName: matcher },
        { 'changes.added': matcher },
        { 'changes.modified': matcher },
        { 'changes.removed': matcher },
      ],
    });
  }

  return and.length ? { $and: and } : {};
}

function toRef(doc: any): TrackedRepoRef {
  return {
    key: doc.key,
    fullName: doc.fullName,
    displayName: doc.displayName,
    category: doc.category,
    defaultBranch: doc.defaultBranch || 'main',
  };
}

export function serializeUpdate(doc: any): SerializedRepoUpdate {
  const timestamp = doc.timestamp ? new Date(doc.timestamp) : new Date();
  const createdAt = doc.createdAt ? new Date(doc.createdAt) : null;
  return {
    _id: String(doc._id),
    repoKey: doc.repoKey || '',
    repoFullName: doc.repoFullName || '',
    repoName: doc.repoName || '',
    displayName: doc.displayName || '',
    category: doc.category || '',
    branch: doc.branch || '',
    commitId: doc.commitId || '',
    shortCommitId: doc.shortCommitId || String(doc.commitId || '').slice(0, 7),
    commitMessage: doc.commitMessage || '',
    commitTitle: doc.commitTitle || '',
    authorName: doc.authorName || '',
    authorUsername: doc.authorUsername || '',
    authorEmail: doc.authorEmail || '',
    authorAvatarUrl: doc.authorAvatarUrl || '',
    pusherName: doc.pusherName || '',
    timestamp: Number.isNaN(timestamp.getTime()) ? new Date().toISOString() : timestamp.toISOString(),
    commitUrl: doc.commitUrl || '',
    compareUrl: doc.compareUrl || '',
    changes: {
      added: doc.changes?.added || [],
      modified: doc.changes?.modified || [],
      removed: doc.changes?.removed || [],
      filesChanged: Number(doc.changes?.filesChanged) || 0,
      additions: Number(doc.changes?.additions) || 0,
      deletions: Number(doc.changes?.deletions) || 0,
    },
    source: doc.source === 'webhook' ? 'webhook' : 'poll',
    ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt: createdAt.toISOString() } : {}),
  };
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as string | number | Date);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function serializeRepository(doc: any, summary = false): SerializedTrackedRepository {
  const base: SerializedTrackedRepository = {
    key: doc.key,
    fullName: doc.fullName,
    displayName: doc.displayName,
    category: doc.category,
    enabled: Boolean(doc.enabled),
    defaultBranch: doc.defaultBranch || 'main',
    repoUrl: doc.repoUrl || githubRepoUrl(doc.fullName),
    lastSyncedAt: iso(doc.lastSyncedAt),
  };
  if (summary) return base;
  return {
    ...base,
    _id: doc._id ? String(doc._id) : undefined,
    lastEtag: doc.lastEtag || null,
    lastEventsEtag: doc.lastEventsEtag || null,
    ...(iso(doc.createdAt) ? { createdAt: iso(doc.createdAt) as string } : {}),
    ...(iso(doc.updatedAt) ? { updatedAt: iso(doc.updatedAt) as string } : {}),
  };
}

function latestSync(repos: any[]): string | null {
  let latest = 0;
  for (const repo of repos) {
    if (!repo?.lastSyncedAt) continue;
    const time = new Date(repo.lastSyncedAt).getTime();
    if (time > latest) latest = time;
  }
  return latest ? new Date(latest).toISOString() : null;
}

export async function ensureTrackedRepositories(): Promise<any[]> {
  const { seeds, invalidExtra } = trackedRepositorySeeds();
  if (invalidExtra) {
    logger.warn('[repo-updates] REPO_UPDATE_EXTRA_REPOS has invalid entries and they were skipped');
  }
  for (const seed of seeds) {
    await TrackedRepository.updateOne(
      { key: seed.key },
      {
        $setOnInsert: {
          key: seed.key,
          fullName: seed.fullName,
          displayName: seed.displayName,
          category: seed.category,
          defaultBranch: seed.defaultBranch || 'main',
          repoUrl: githubRepoUrl(seed.fullName),
          enabled: seed.enabled !== false,
          lastSyncedAt: null,
          lastEtag: null,
          lastEventsEtag: null,
        },
      },
      { upsert: true },
    );
  }
  return TrackedRepository.find({}).sort({ displayName: 1 }).lean();
}

async function loadRepositories(): Promise<any[]> {
  return TrackedRepository.find({}).sort({ displayName: 1 }).lean();
}

export async function listUpdates(query: RepoUpdateListQuery) {
  const repositories = await ensureTrackedRepositories();
  const page = positiveInt(query.page, 1, 100000);
  const limit = positiveInt(query.limit, 25, 100);
  const filter = buildUpdateFilter(query);
  const [rows, total] = await Promise.all([
    RepoUpdate.find(filter)
      .sort({ timestamp: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    RepoUpdate.countDocuments(filter),
  ]);
  return {
    data: rows.map(serializeUpdate),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
    meta: {
      lastSyncedAt: latestSync(repositories),
      repositories: repositories.map((repo) => serializeRepository(repo, true)),
    },
  };
}

export async function listRepositories() {
  const repositories = await ensureTrackedRepositories();
  return repositories.map((repo) => serializeRepository(repo));
}

function repoLookup(value: string) {
  const matcher = exact(value.trim());
  return { $or: [{ key: matcher }, { fullName: matcher }] };
}

export async function addRepository(input: {
  fullName: string;
  displayName: string;
  category: string;
  defaultBranch?: string;
  enabled?: boolean;
  key?: string;
}) {
  await ensureTrackedRepositories();
  const fullName = input.fullName.trim();
  const key = input.key?.trim() || repoKeyFromFullName(fullName);
  if (!key) throw new ApiError(400, 'A repository key could not be created from that name.');

  const existing = await TrackedRepository.findOne({
    $or: [{ key }, { fullName: exact(fullName) }],
  }).lean();
  if (existing) throw new ApiError(409, 'That repository is already being tracked.');

  let created: any;
  try {
    created = await TrackedRepository.create({
      key,
      fullName,
      displayName: input.displayName.trim(),
      category: input.category.trim().toLowerCase(),
      defaultBranch: (input.defaultBranch || 'main').trim(),
      repoUrl: githubRepoUrl(fullName),
      enabled: input.enabled !== false,
      lastSyncedAt: null,
      lastEtag: null,
      lastEventsEtag: null,
    });
  } catch (err: any) {
    if (err?.code === 11000) throw new ApiError(409, 'That repository is already being tracked.');
    throw err;
  }

  let syncedCount = 0;
  try {
    const synced = await syncNow({ repo: key });
    syncedCount = synced.syncedCount;
  } catch (err) {
    logger.warn({ err, fullName }, '[repo-updates] initial sync failed');
  }

  const fresh = await TrackedRepository.findOne({ key }).lean();
  return {
    data: serializeRepository(fresh || created.toObject?.() || created),
    syncedCount,
  };
}

export async function updateRepository(
  key: string,
  input: {
    displayName?: string;
    category?: string;
    defaultBranch?: string;
    enabled?: boolean;
    fullName?: string;
  },
) {
  await ensureTrackedRepositories();
  const current = await TrackedRepository.findOne({ key: exact(key) }).lean();
  if (!current) throw new ApiError(404, 'Tracked repository not found.');

  const patch: Record<string, unknown> = {};
  if (input.displayName !== undefined) patch.displayName = input.displayName.trim();
  if (input.category !== undefined) patch.category = input.category.trim().toLowerCase();
  if (input.defaultBranch !== undefined) patch.defaultBranch = input.defaultBranch.trim();
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.fullName !== undefined) {
    const fullName = input.fullName.trim();
    const clash = await TrackedRepository.findOne({
      fullName: exact(fullName),
      key: { $ne: current.key },
    })
      .select('_id')
      .lean();
    if (clash) throw new ApiError(409, 'That repository is already being tracked.');
    patch.fullName = fullName;
    patch.repoUrl = githubRepoUrl(fullName);
  }

  const updated = await TrackedRepository.findOneAndUpdate(
    { key: current.key },
    { $set: patch },
    { new: true },
  ).lean();

  const denormalized: Record<string, unknown> = {};
  if (patch.displayName) denormalized.displayName = patch.displayName;
  if (patch.category) denormalized.category = patch.category;
  if (patch.fullName) {
    denormalized.repoFullName = patch.fullName;
    denormalized.repoName = repoNameFromFullName(String(patch.fullName));
  }
  if (Object.keys(denormalized).length > 0) {
    await RepoUpdate.updateMany({ repoKey: current.key }, { $set: denormalized });
  }

  return serializeRepository(updated);
}

function upsertedIds(result: any): unknown[] {
  const raw = result?.upsertedIds || result?.result?.upsertedIds;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean);
  return Object.values(raw).filter(Boolean);
}

export async function upsertDrafts(
  drafts: RepoUpdateDraft[],
  source: RepoUpdateSource,
): Promise<SerializedRepoUpdate[]> {
  const unique = new Map<string, RepoUpdateDraft>();
  for (const draft of drafts) {
    if (!draft.commitId || !draft.repoFullName) continue;
    unique.set(`${draft.repoFullName}\n${draft.commitId}`, draft);
  }
  const list = [...unique.values()];
  if (list.length === 0) return [];

  const ops = list.map((draft) => ({
    updateOne: {
      filter: { repoFullName: draft.repoFullName, commitId: draft.commitId },
      update: { $setOnInsert: { ...draft, source } },
      upsert: true,
    },
  }));

  let result: any;
  try {
    result = await RepoUpdate.bulkWrite(ops, { ordered: false });
  } catch (err: any) {
    if (err?.result || err?.writeErrors) result = err.result || err;
    else throw err;
  }

  const ids = upsertedIds(result);
  if (ids.length === 0) return [];
  const docs = await RepoUpdate.find({ _id: { $in: ids } }).lean();
  const serialized = docs
    .map(serializeUpdate)
    .sort((left, right) => new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime());
  emitRepoUpdateBroadcasts(serialized);
  return serialized;
}

export async function ingestGithubPush(payload: any): Promise<{ inserted: number; ignored?: string }> {
  const fullName = typeof payload?.repository?.full_name === 'string' ? payload.repository.full_name.trim() : '';
  if (!fullName) return { inserted: 0, ignored: 'missing repository' };
  await ensureTrackedRepositories();
  const repo = await TrackedRepository.findOne({ fullName: exact(fullName) }).lean();
  if (!repo) return { inserted: 0, ignored: 'repository not tracked' };
  if (!repo.enabled) return { inserted: 0, ignored: 'repository disabled' };
  if (payload?.deleted === true) return { inserted: 0, ignored: 'branch deleted' };
  const drafts = parseGithubPush(toRef(repo), payload);
  if (drafts.length === 0) return { inserted: 0, ignored: 'no commits' };
  const inserted = await upsertDrafts(drafts, 'webhook');
  return { inserted: inserted.length };
}

async function knownCommitIds(fullName: string, shas: string[]): Promise<Set<string>> {
  if (shas.length === 0) return new Set();
  const rows = await RepoUpdate.find({ repoFullName: fullName, commitId: { $in: shas } })
    .select('commitId')
    .lean();
  return new Set(rows.map((row: any) => String(row.commitId)));
}

async function syncOne(repoDoc: any, budget: RateBudget, cycle: number): Promise<number> {
  if (budget.rateLimited) return 0;
  if (budget.remaining != null && budget.remaining < 1) return 0;
  const repo = toRef(repoDoc);
  const branch = repo.defaultBranch || 'main';
  const candidates = new Map<string, RepoUpdateDraft>();
  const needsDetail = new Set<string>();

  const commits = await githubGet<any[]>(
    `https://api.github.com/repos/${repo.fullName}/commits`,
    { sha: branch, per_page: 30 },
    repoDoc.lastEtag || null,
  );
  noteRate(budget, commits);
  if (commits.networkError) {
    logger.warn({ repo: repo.fullName }, '[repo-updates] GitHub request failed');
    return 0;
  }
  if (commits.status === 404 || commits.status === 422) {
    logger.warn({ repo: repo.fullName, status: commits.status }, '[repo-updates] repository or branch was not readable');
    return 0;
  }
  if (commits.rateLimited) return 0;

  const commitsEtag = commits.etag;
  if (commits.status === 200 && Array.isArray(commits.data)) {
    for (const item of commits.data) {
      const draft = normalizeCommitListItem(repo, item, branch);
      if (!draft) continue;
      candidates.set(draft.commitId, draft);
      if (draft.changes.filesChanged === 0) needsDetail.add(draft.commitId);
    }
  } else if (commits.status !== 304 && commits.status !== 200) {
    logger.warn({ repo: repo.fullName, status: commits.status }, '[repo-updates] commit list was not read');
    return 0;
  }

  const anon = !hasGithubToken();
  const fetchEvents = !anon || cycle % 3 === 0;
  let eventsEtag: string | null = null;
  if (fetchEvents && allows(budget, MIN_REMAINING_FOR_EVENTS)) {
    const events = await githubGet<any[]>(
      `https://api.github.com/repos/${repo.fullName}/events`,
      { per_page: 30 },
      repoDoc.lastEventsEtag || null,
    );
    noteRate(budget, events);
    eventsEtag = events.etag;
    if (events.status === 200 && Array.isArray(events.data)) {
      for (const event of events.data) {
        for (const draft of normalizePushEventCommit(repo, event)) {
          if (candidates.has(draft.commitId)) continue;
          candidates.set(draft.commitId, draft);
          needsDetail.add(draft.commitId);
        }
      }
    }
  }

  const fetchBranches = !anon && allows(budget, MIN_REMAINING_FOR_BRANCHES);
  if (fetchBranches && !budget.rateLimited) {
    const branches = await githubGet<any[]>(
      `https://api.github.com/repos/${repo.fullName}/branches`,
      { per_page: 30 },
    );
    noteRate(budget, branches);
    if (branches.status === 200 && Array.isArray(branches.data)) {
      let tips = 0;
      for (const item of branches.data) {
        if (tips >= MAX_BRANCH_TIPS) break;
        const name = typeof item?.name === 'string' ? item.name : '';
        const sha = typeof item?.commit?.sha === 'string' ? item.commit.sha.toLowerCase() : '';
        if (!name || name === branch || !/^[a-f0-9]{7,40}$/.test(sha)) continue;
        if (candidates.has(sha)) continue;
        tips += 1;
        const placeholder = normalizeCommitListItem(repo, { sha, commit: { message: '' } }, name);
        if (!placeholder) continue;
        candidates.set(sha, placeholder);
        needsDetail.add(sha);
      }
    }
  }

  const existing = await knownCommitIds(repo.fullName, [...candidates.keys()]);
  const detailBudget = anon ? DETAIL_BUDGET_ANON : DETAIL_BUDGET_WITH_TOKEN;
  let detailsFetched = 0;
  for (const sha of needsDetail) {
    if (!existing.has(sha) && candidates.has(sha)) {
      if (detailsFetched >= detailBudget || !allows(budget, MIN_REMAINING_FOR_DETAILS)) break;
      const detail = await githubGet<any>(`https://api.github.com/repos/${repo.fullName}/commits/${sha}`);
      noteRate(budget, detail);
      detailsFetched += 1;
      if (detail.status === 200 && detail.data) {
        const current = candidates.get(sha);
        if (current) candidates.set(sha, applyCommitDetail(current, detail.data));
      }
      if (budget.rateLimited) break;
    }
  }

  const drafts = [...candidates.values()].filter((draft) => {
    if (existing.has(draft.commitId)) return false;
    if (needsDetail.has(draft.commitId) && !draft.commitMessage && draft.changes.filesChanged === 0) return false;
    return true;
  });

  const inserted = await upsertDrafts(drafts, 'poll');
  const touched = commits.status === 200 || commits.status === 304;
  if (touched) {
    await TrackedRepository.updateOne(
      { key: repo.key },
      {
        $set: {
          lastSyncedAt: new Date(),
          ...(commitsEtag ? { lastEtag: commitsEtag } : {}),
          ...(eventsEtag ? { lastEventsEtag: eventsEtag } : {}),
        },
      },
    );
  }
  return inserted.length;
}

async function syncNowBody(options: { repo?: string }): Promise<{ syncedCount: number; lastSyncedAt: string | null }> {
  await ensureTrackedRepositories();
  if (Date.now() < rateLimitUntil) {
    logger.warn('[repo-updates] skipping sync until the GitHub rate limit resets');
    const repos = await loadRepositories();
    return { syncedCount: 0, lastSyncedAt: latestSync(repos) };
  }

  let repos: any[];
  if (options.repo?.trim()) {
    const match = await TrackedRepository.findOne(repoLookup(options.repo)).lean();
    if (!match) throw new ApiError(404, 'Tracked repository not found.');
    repos = [match];
  } else {
    repos = await TrackedRepository.find({ enabled: true }).sort({ key: 1 }).lean();
  }

  syncCycle += 1;
  const cycle = syncCycle;
  const budget: RateBudget = { remaining: null, rateLimited: false };
  let syncedCount = 0;
  for (const repo of repos) {
    if (budget.rateLimited) break;
    if (budget.remaining != null && budget.remaining < 1) break;
    try {
      syncedCount += await syncOne(repo, budget, cycle);
    } catch (err) {
      logger.error({ err, repo: repo.fullName }, '[repo-updates] repository sync failed');
    }
  }

  const fresh = await loadRepositories();
  return { syncedCount, lastSyncedAt: latestSync(fresh) };
}

export function syncNow(options: { repo?: string } = {}): Promise<{ syncedCount: number; lastSyncedAt: string | null }> {
  const run = syncQueue.then(() => syncNowBody(options));
  syncQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const repoUpdateService = {
  ensureTrackedRepositories,
  listUpdates,
  listRepositories,
  addRepository,
  updateRepository,
  syncNow,
  ingestGithubPush,
};

export default repoUpdateService;
