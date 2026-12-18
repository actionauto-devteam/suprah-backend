import { TrackedRepositorySeed } from './repoUpdate.types';

const FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const DEFAULT_TRACKED_REPOSITORIES: TrackedRepositorySeed[] = [
  {
    key: 'suprah-frontend',
    fullName: 'actionauto-devteam/suprah-frontend',
    displayName: 'Suprah Frontend',
    category: 'frontend',
    defaultBranch: 'main',
    enabled: true,
  },
  {
    key: 'suprah-backend',
    fullName: 'actionauto-devteam/suprah-backend',
    displayName: 'Suprah Backend',
    category: 'backend',
    defaultBranch: 'main',
    enabled: true,
  },
];

export function githubRepoUrl(fullName: string): string {
  return `https://github.com/${fullName}`;
}

export function repoNameFromFullName(fullName: string): string {
  const name = fullName.split('/')[1] || fullName;
  return name.trim();
}

export function repoKeyFromFullName(fullName: string): string {
  const slug = repoNameFromFullName(fullName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'repo';
}

export function isGithubFullName(value: string): boolean {
  return FULL_NAME.test(value);
}

function asText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function normalizeExtra(entry: unknown): TrackedRepositorySeed | null {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as Record<string, unknown>;
  const fullName = asText(record.fullName, 200);
  if (!isGithubFullName(fullName)) return null;
  const displayName = asText(record.displayName, 120) || repoNameFromFullName(fullName);
  const category = asText(record.category, 50).toLowerCase();
  if (!category) return null;
  const explicitKey = asText(record.key, 80).toLowerCase();
  const key = explicitKey || repoKeyFromFullName(fullName);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) return null;
  const defaultBranch = asText(record.defaultBranch, 200) || 'main';
  const enabled = record.enabled === undefined ? true : Boolean(record.enabled);
  return { key, fullName, displayName, category, defaultBranch, enabled };
}

export function readExtraRepositories(raw: string | undefined): { repos: TrackedRepositorySeed[]; invalid: boolean } {
  if (!raw || !raw.trim()) return { repos: [], invalid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { repos: [], invalid: true };
  }
  if (!Array.isArray(parsed)) return { repos: [], invalid: true };
  const repos: TrackedRepositorySeed[] = [];
  let skipped = 0;
  for (const entry of parsed) {
    const seed = normalizeExtra(entry);
    if (seed) repos.push(seed);
    else skipped += 1;
  }
  return { repos, invalid: skipped > 0 };
}

/**
 * Default frontend and backend repos, plus any valid extras from
 * REPO_UPDATE_EXTRA_REPOS. Extras cannot replace a built-in key.
 */
export function trackedRepositorySeeds(env: NodeJS.ProcessEnv = process.env): {
  seeds: TrackedRepositorySeed[];
  invalidExtra: boolean;
} {
  const extra = readExtraRepositories(env.REPO_UPDATE_EXTRA_REPOS);
  const seeds = DEFAULT_TRACKED_REPOSITORIES.map((seed) => ({ ...seed }));
  const seen = new Set(seeds.map((seed) => seed.key));
  for (const repo of extra.repos) {
    if (seen.has(repo.key)) continue;
    seen.add(repo.key);
    seeds.push(repo);
  }
  return { seeds, invalidExtra: extra.invalid };
}
