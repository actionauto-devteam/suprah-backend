import crypto from 'crypto';
import {
  applyCommitDetail,
  branchFromRef,
  isGithubWebhookAuthorized,
  normalizeCommitListItem,
  normalizePushEventCommit,
  parseGithubPush,
  verifyGithubSignature,
} from '../../src/services/repoUpdate.github';
import {
  readExtraRepositories,
  trackedRepositorySeeds,
} from '../../src/services/repoUpdate.registry';
import { TrackedRepoRef } from '../../src/services/repoUpdate.types';

const repo: TrackedRepoRef = {
  key: 'suprah-frontend',
  fullName: 'actionauto-devteam/suprah-frontend',
  displayName: 'Suprah Frontend',
  category: 'frontend',
  defaultBranch: 'main',
};

const sha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

function sign(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('GitHub webhook signature', () => {
  const body = '{"zen":"keep it logically awesome"}';
  const secret = 'webhook-secret';

  it('accepts a matching sha256 HMAC and rejects a mismatch', () => {
    expect(verifyGithubSignature(body, sign(body, secret), secret)).toBe(true);
    expect(verifyGithubSignature(body, sign(body, 'other-secret'), secret)).toBe(false);
    expect(verifyGithubSignature(body, 'sha256=abcd', secret)).toBe(false);
    expect(verifyGithubSignature(body, undefined, secret)).toBe(false);
  });

  it('requires a signature only when a webhook secret is configured', () => {
    expect(isGithubWebhookAuthorized(body, undefined, '')).toBe(true);
    expect(isGithubWebhookAuthorized(body, undefined, '   ')).toBe(true);
    expect(isGithubWebhookAuthorized(body, undefined, secret)).toBe(false);
    expect(isGithubWebhookAuthorized(body, sign(body, secret), secret)).toBe(true);
  });
});

describe('GitHub push parsing', () => {
  it('reads the branch, author, files and compare link from a push', () => {
    const drafts = parseGithubPush(repo, {
      ref: 'refs/heads/feature/payments',
      compare: 'https://github.com/actionauto-devteam/suprah-frontend/compare/abc...def',
      pusher: { name: 'Ada Lovelace' },
      commits: [
        {
          id: sha.toUpperCase(),
          message: 'Fix checkout\n\nCover the empty cart.',
          timestamp: '2026-12-18T09:08:00.000Z',
          url: `https://github.com/actionauto-devteam/suprah-frontend/commit/${sha}`,
          author: { name: 'Ada Lovelace', email: 'ada@example.com', username: 'ada' },
          added: ['src/cart.ts'],
          modified: ['src/pay.ts'],
          removed: ['src/old.ts'],
        },
      ],
    });

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      repoKey: 'suprah-frontend',
      repoFullName: 'actionauto-devteam/suprah-frontend',
      repoName: 'suprah-frontend',
      displayName: 'Suprah Frontend',
      category: 'frontend',
      branch: 'feature/payments',
      commitId: sha,
      shortCommitId: sha.slice(0, 7),
      commitTitle: 'Fix checkout',
      commitMessage: 'Fix checkout\n\nCover the empty cart.',
      authorName: 'Ada Lovelace',
      authorUsername: 'ada',
      authorEmail: 'ada@example.com',
      pusherName: 'Ada Lovelace',
      compareUrl: 'https://github.com/actionauto-devteam/suprah-frontend/compare/abc...def',
      changes: {
        added: ['src/cart.ts'],
        modified: ['src/pay.ts'],
        removed: ['src/old.ts'],
        filesChanged: 3,
        additions: 0,
        deletions: 0,
      },
    });
    expect(drafts[0].timestamp.toISOString()).toBe('2026-12-18T09:08:00.000Z');
  });

  it('ignores tags, deleted branches and commits without a sha', () => {
    expect(branchFromRef('refs/tags/v1.2.0')).toBeNull();
    expect(branchFromRef('refs/heads/main')).toBe('main');
    expect(parseGithubPush(repo, { ref: 'refs/tags/v1', commits: [{ id: sha, message: 'tag' }] })).toEqual([]);
    expect(parseGithubPush(repo, { ref: 'refs/heads/main', deleted: true, commits: [{ id: sha, message: 'gone' }] })).toEqual([]);
    expect(parseGithubPush(repo, { ref: 'refs/heads/main', commits: [{ message: 'missing sha' }] })).toEqual([]);
  });

  it('maps commit details and a push event on another branch', () => {
    const listed = normalizeCommitListItem(repo, {
      sha,
      html_url: `https://github.com/actionauto-devteam/suprah-frontend/commit/${sha}`,
      commit: {
        message: 'List commit',
        author: { name: 'Grace', email: 'grace@example.com', date: '2026-12-18T10:00:00.000Z' },
      },
      author: { login: 'grace', avatar_url: 'https://example.com/grace.png' },
      parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }],
    }, 'main');
    expect(listed?.authorUsername).toBe('grace');
    expect(listed?.compareUrl).toContain('/compare/dddddddddddddddddddddddddddddddddddddddd...');

    const detailed = applyCommitDetail(listed!, {
      html_url: listed?.commitUrl,
      commit: { message: 'List commit\n\nMore', author: { name: 'Grace', email: 'grace@example.com', date: '2026-12-18T10:00:00.000Z' } },
      author: { login: 'grace', avatar_url: 'https://example.com/grace.png' },
      parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }],
      stats: { additions: 42, deletions: 10 },
      files: [
        { filename: 'src/new.ts', status: 'added' },
        { filename: 'src/old.ts', status: 'renamed' },
        { filename: 'src/gone.ts', status: 'removed' },
        ...Array.from({ length: 200 }, (_, index) => ({ filename: `extra/file-${index}.ts`, status: 'modified' })),
      ],
    });
    expect(detailed.changes.additions).toBe(42);
    expect(detailed.changes.deletions).toBe(10);
    expect(detailed.changes.filesChanged).toBe(203);
    expect(detailed.changes.added).toEqual(['src/new.ts']);
    expect(detailed.changes.removed).toEqual(['src/gone.ts']);
    expect(detailed.changes.modified).toHaveLength(200);
    expect(detailed.commitTitle).toBe('List commit');

    const fromEvent = normalizePushEventCommit(repo, {
      type: 'PushEvent',
      created_at: '2026-12-18T11:00:00.000Z',
      actor: { login: 'pusher' },
      payload: {
        ref: 'refs/heads/feature/login',
        compare: 'https://github.com/actionauto-devteam/suprah-frontend/compare/a...b',
        commits: [{ sha, message: 'Login branch', author: { name: 'Grace', email: 'grace@example.com' } }],
      },
    });
    expect(fromEvent[0]).toMatchObject({ branch: 'feature/login', commitTitle: 'Login branch', pusherName: 'pusher' });
    expect(normalizePushEventCommit(repo, { type: 'IssuesEvent' })).toEqual([]);
  });
});

describe('tracked repository registry', () => {
  it('seeds the frontend and backend repositories', () => {
    const { seeds, invalidExtra } = trackedRepositorySeeds({} as NodeJS.ProcessEnv);
    expect(invalidExtra).toBe(false);
    expect(seeds.map((seed) => seed.key)).toEqual(['suprah-frontend', 'suprah-backend']);
    expect(seeds[0]).toMatchObject({
      fullName: 'actionauto-devteam/suprah-frontend',
      displayName: 'Suprah Frontend',
      category: 'frontend',
      defaultBranch: 'main',
    });
    expect(seeds[1]).toMatchObject({
      fullName: 'actionauto-devteam/suprah-backend',
      displayName: 'Suprah Backend',
      category: 'backend',
    });
  });

  it('adds extra repositories from the env var without replacing a built-in key', () => {
    const raw = JSON.stringify([
      {
        key: 'suprah-frontend',
        fullName: 'someone/else',
        displayName: 'Not ours',
        category: 'frontend',
      },
      {
        fullName: 'actionauto-devteam/suprah-mobile',
        displayName: 'Suprah Mobile',
        category: 'Mobile',
        defaultBranch: 'develop',
      },
      { fullName: 'not a repo', displayName: 'Bad', category: 'mobile' },
    ]);
    const parsed = readExtraRepositories(raw);
    expect(parsed.invalid).toBe(true);
    expect(parsed.repos.map((seed) => seed.key)).toEqual(['suprah-frontend', 'suprah-mobile']);

    const { seeds } = trackedRepositorySeeds({ REPO_UPDATE_EXTRA_REPOS: raw } as NodeJS.ProcessEnv);
    expect(seeds.map((seed) => `${seed.key}:${seed.fullName}`)).toEqual([
      'suprah-frontend:actionauto-devteam/suprah-frontend',
      'suprah-backend:actionauto-devteam/suprah-backend',
      'suprah-mobile:actionauto-devteam/suprah-mobile',
    ]);
    expect(seeds[2]).toMatchObject({ category: 'mobile', defaultBranch: 'develop', displayName: 'Suprah Mobile' });
    expect(readExtraRepositories('{').invalid).toBe(true);
  });
});
