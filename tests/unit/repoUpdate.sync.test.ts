const mockAxiosGet = jest.fn();
const mockEmit = jest.fn();
const mockRepoUpdateOne = jest.fn();
const mockRepoFind = jest.fn();
const mockRepoFindOne = jest.fn();
const mockRepoCreate = jest.fn();
const mockUpdateFind = jest.fn();
const mockUpdateBulk = jest.fn();
const mockUpdateCount = jest.fn();
const mockUpdateUpdateMany = jest.fn();

jest.mock('axios', () => ({ __esModule: true, default: { get: mockAxiosGet } }));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  getSocketIO: () => ({ emit: mockEmit }),
}));
jest.mock('../../src/models/TrackedRepository.model', () => ({
  __esModule: true,
  default: {
    updateOne: mockRepoUpdateOne,
    find: mockRepoFind,
    findOne: mockRepoFindOne,
    findOneAndUpdate: jest.fn(),
    create: mockRepoCreate,
  },
}));
jest.mock('../../src/models/RepoUpdate.model', () => ({
  __esModule: true,
  default: {
    find: mockUpdateFind,
    bulkWrite: mockUpdateBulk,
    countDocuments: mockUpdateCount,
    updateMany: mockUpdateUpdateMany,
  },
}));

import { groupRepoUpdateBroadcasts } from '../../src/services/repoUpdate.broadcast';
import {
  buildUpdateFilter,
  listUpdates,
  resetRepoUpdateSyncStateForTests,
  syncNow,
} from '../../src/services/repoUpdate.service';

const MAIN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FEATURE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TIP = 'cccccccccccccccccccccccccccccccccccccccc';

const frontend: any = {
  _id: 'repo-frontend',
  key: 'suprah-frontend',
  fullName: 'actionauto-devteam/suprah-frontend',
  displayName: 'Suprah Frontend',
  category: 'frontend',
  defaultBranch: 'main',
  repoUrl: 'https://github.com/actionauto-devteam/suprah-frontend',
  enabled: true,
  lastSyncedAt: null,
  lastEtag: null,
  lastEventsEtag: null,
};

const inserted: any[] = [];
const known = new Set<string>();

function chain(result: any) {
  const query: any = {
    sort: () => query,
    skip: () => query,
    limit: (value?: number) => {
      query.limitValue = value;
      return query;
    },
    select: () => query,
    lean: () => Promise.resolve(result),
  };
  return query;
}

function headers(remaining: string, extra: Record<string, string> = {}) {
  return { 'x-ratelimit-remaining': remaining, 'x-ratelimit-reset': '4102444800', ...extra };
}

function commitListItem(sha: string, message: string) {
  return {
    sha,
    html_url: `https://github.com/actionauto-devteam/suprah-frontend/commit/${sha}`,
    commit: {
      message,
      author: { name: 'Ada Lovelace', email: 'ada@example.com', date: '2026-12-18T09:08:00.000Z' },
    },
    author: { login: 'ada', avatar_url: 'https://example.com/ada.png' },
    parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }],
  };
}

function detailFor(sha: string, message: string) {
  return {
    sha,
    html_url: `https://github.com/actionauto-devteam/suprah-frontend/commit/${sha}`,
    commit: {
      message,
      author: { name: 'Ada Lovelace', email: 'ada@example.com', date: '2026-12-18T09:08:00.000Z' },
    },
    author: { login: 'ada', avatar_url: 'https://example.com/ada.png' },
    parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }],
    stats: { additions: 42, deletions: 10 },
    files: [
      { filename: 'src/feed.ts', status: 'added' },
      { filename: 'src/api.ts', status: 'modified' },
      { filename: 'src/old.ts', status: 'removed' },
    ],
  };
}

describe('repo update sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetRepoUpdateSyncStateForTests();
    delete process.env.GITHUB_TOKEN;
    inserted.length = 0;
    known.clear();
    frontend.lastSyncedAt = null;
    frontend.lastEtag = null;
    frontend.lastEventsEtag = null;
    frontend.enabled = true;

    mockRepoUpdateOne.mockImplementation((_filter: any, update: any) => {
      if (update?.$set) Object.assign(frontend, update.$set);
      return Promise.resolve({ acknowledged: true });
    });
    mockRepoFind.mockImplementation((filter?: any) => chain(filter?.enabled ? [frontend] : [frontend]));
    mockRepoFindOne.mockImplementation(() => chain(frontend));
    mockUpdateCount.mockResolvedValue(0);
    mockUpdateFind.mockImplementation((filter: any) => {
      if (filter?._id?.$in) {
        const ids = new Set(filter._id.$in.map(String));
        return chain(inserted.filter((doc) => ids.has(String(doc._id))));
      }
      return chain([...known].map((commitId) => ({ commitId })));
    });
    mockUpdateBulk.mockImplementation(async (ops: any[]) => {
      const upsertedIds: Record<number, string> = {};
      ops.forEach((op, index) => {
        const doc = op.updateOne.update.$setOnInsert;
        const _id = `id-${index}-${doc.commitId.slice(0, 6)}`;
        upsertedIds[index] = _id;
        inserted.push({ ...doc, _id, createdAt: new Date('2026-12-18T09:09:00.000Z') });
      });
      return { upsertedCount: ops.length, upsertedIds };
    });
  });

  it('uses a bearer token, etag, events, branch tips and commit file stats', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test';
    frontend.lastEtag = '"commits-etag"';
    mockAxiosGet.mockImplementation(async (url: string, config: any) => {
      expect(config.headers.Authorization).toBe('Bearer ghp_test');
      expect(config.headers.Accept).toBe('application/vnd.github+json');
      if (url.endsWith('/commits')) {
        expect(config.headers['If-None-Match']).toBe('"commits-etag"');
        expect(config.params).toEqual({ sha: 'main', per_page: 30 });
        return { status: 200, data: [commitListItem(MAIN, 'Ship the feed')], headers: headers('4000', { etag: '"commits-next"' }) };
      }
      if (url.endsWith('/events')) {
        return {
          status: 200,
          data: [{
            type: 'PushEvent',
            created_at: '2026-12-18T09:10:00.000Z',
            actor: { login: 'octocat' },
            payload: {
              ref: 'refs/heads/feature/login',
              compare: 'https://github.com/actionauto-devteam/suprah-frontend/compare/a...b',
              commits: [{ sha: FEATURE, message: 'Login on a branch', author: { name: 'Octo', email: 'octo@example.com' } }],
            },
          }],
          headers: headers('3990', { etag: '"events-etag"' }),
        };
      }
      if (url.endsWith('/branches')) {
        return {
          status: 200,
          data: [
            { name: 'main', commit: { sha: MAIN } },
            { name: 'feature/tip', commit: { sha: TIP } },
          ],
          headers: headers('3980'),
        };
      }
      const sha = url.split('/').pop();
      return { status: 200, data: detailFor(sha, sha === TIP ? 'Tip commit' : 'Detailed'), headers: headers('3970') };
    });

    const result = await syncNow();

    expect(result.syncedCount).toBe(3);
    expect(result.lastSyncedAt).toEqual(expect.any(String));
    expect(frontend.lastEtag).toBe('"commits-next"');
    expect(frontend.lastEventsEtag).toBe('"events-etag"');
    const stored = inserted.find((doc) => doc.commitId === MAIN);
    expect(stored.changes).toMatchObject({
      added: ['src/feed.ts'],
      modified: ['src/api.ts'],
      removed: ['src/old.ts'],
      filesChanged: 3,
      additions: 42,
      deletions: 10,
    });
    expect(stored.source).toBe('poll');
    expect(mockEmit).toHaveBeenCalledWith('repo-update:new', expect.objectContaining({
      repoFullName: 'actionauto-devteam/suprah-frontend',
      branch: 'main',
    }));
    const branches = mockEmit.mock.calls.map((call) => call[1].branch).sort();
    expect(branches).toEqual(['feature/login', 'feature/tip', 'main']);
  });

  it('does not send a token or spend extra requests when unauthenticated', async () => {
    mockAxiosGet.mockResolvedValue({
      status: 200,
      data: [commitListItem(MAIN, 'Anon commit')],
      headers: headers('50', { etag: '"anon"' }),
    });

    const result = await syncNow();

    expect(result.syncedCount).toBe(1);
    expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    const urls = mockAxiosGet.mock.calls.map((call) => call[0]);
    expect(urls.filter((url: string) => url.endsWith('/commits'))).toHaveLength(1);
    expect(urls.some((url: string) => url.endsWith('/events') || url.endsWith('/branches'))).toBe(false);
    expect(mockAxiosGet.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it('treats an unchanged etag as a successful sync with nothing new', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test';
    mockAxiosGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/commits') || url.endsWith('/events')) {
        return { status: 304, data: '', headers: headers('100', { etag: '"same"' }) };
      }
      return { status: 200, data: [], headers: headers('90') };
    });

    const result = await syncNow();

    expect(result.syncedCount).toBe(0);
    expect(mockUpdateBulk).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
    expect(frontend.lastSyncedAt).toEqual(expect.any(Date));
    expect(frontend.lastEtag).toBe('"same"');
  });

  it('skips file details and other calls when the rate limit is low, and backs off after a 403', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test';
    mockAxiosGet.mockResolvedValue({
      status: 200,
      data: [commitListItem(MAIN, 'Keep the message')],
      headers: headers('3', { etag: '"low"' }),
    });

    const first = await syncNow();
    expect(first.syncedCount).toBe(1);
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(inserted[0].changes.filesChanged).toBe(0);
    expect(inserted[0].commitTitle).toBe('Keep the message');

    mockAxiosGet.mockReset();
    resetRepoUpdateSyncStateForTests();
    mockAxiosGet.mockResolvedValue({
      status: 403,
      data: { message: 'API rate limit exceeded' },
      headers: headers('0', { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) }),
    });
    await syncNow();
    mockAxiosGet.mockClear();
    const skipped = await syncNow();
    expect(skipped.syncedCount).toBe(0);
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('does not insert a commit that is already stored', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test';
    known.add(MAIN);
    mockAxiosGet.mockResolvedValue({
      status: 200,
      data: [commitListItem(MAIN, 'Already stored')],
      headers: headers('3', { etag: '"known"' }),
    });

    const result = await syncNow();
    expect(result.syncedCount).toBe(0);
    expect(mockUpdateBulk).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('stops when GitHub cannot be reached and leaves the sync time unchanged', async () => {
    mockAxiosGet.mockRejectedValue(new Error('offline'));
    const result = await syncNow();
    expect(result.syncedCount).toBe(0);
    expect(frontend.lastSyncedAt).toBeNull();
  });
});

describe('repo update queries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRepoFind.mockImplementation(() => chain([{ ...frontend, lastSyncedAt: new Date('2026-12-18T12:00:00.000Z') }]));
    mockRepoUpdateOne.mockResolvedValue({});
    mockUpdateCount.mockResolvedValue(100);
    mockUpdateFind.mockImplementation(() => chain([]));
  });

  it('matches category, repo, author and an escaped search, and ignores category all', () => {
    expect(buildUpdateFilter({ category: 'all' })).toEqual({});
    const filter = buildUpdateFilter({
      category: 'FrontEnd',
      repo: 'suprah-frontend',
      branch: 'main',
      author: 'Ada',
      search: 'fix (auth)',
    }) as { $and: any[] };
    expect(filter.$and[0].category).toEqual(/^frontend$/i);
    expect(filter.$and[1].$or[0].repoFullName).toEqual(/^suprah-frontend$/i);
    expect(filter.$and[2]).toEqual({ branch: 'main' });
    expect(filter.$and[3].$or.map((clause: any) => Object.keys(clause)[0])).toEqual([
      'authorName',
      'authorUsername',
      'authorEmail',
      'pusherName',
    ]);
    expect(filter.$and[4].$or[0].commitMessage.source).toBe('fix \\(auth\\)');
    expect(filter.$and[4].$or.some((clause: any) => clause['changes.added'])).toBe(true);
  });

  it('returns newest-first pagination and repository meta', async () => {
    const result = await listUpdates({ page: 2, limit: 500, category: 'frontend' });
    expect(result.pagination).toEqual({ page: 2, limit: 100, total: 100, totalPages: 1 });
    expect(result.meta.lastSyncedAt).toBe('2026-12-18T12:00:00.000Z');
    expect(result.meta.repositories[0]).toMatchObject({
      key: 'suprah-frontend',
      fullName: 'actionauto-devteam/suprah-frontend',
      displayName: 'Suprah Frontend',
      category: 'frontend',
      enabled: true,
    });
    expect(result.meta.repositories[0].lastEtag).toBeUndefined();
    const query = mockUpdateFind.mock.results[0].value;
    expect(query.limitValue).toBe(100);
  });
});

describe('repo update broadcasts', () => {
  it('groups new commits by repository and branch', () => {
    const groups = groupRepoUpdateBroadcasts([
      { repoFullName: 'o/r', branch: 'main', commitId: '1' },
      { repoFullName: 'o/r', branch: 'main', commitId: '2' },
      { repoFullName: 'o/r', branch: 'dev', commitId: '3' },
    ] as any);
    expect(groups).toEqual([
      { repoFullName: 'o/r', branch: 'main', updates: [expect.objectContaining({ commitId: '1' }), expect.objectContaining({ commitId: '2' })] },
      { repoFullName: 'o/r', branch: 'dev', updates: [expect.objectContaining({ commitId: '3' })] },
    ]);
  });
});
