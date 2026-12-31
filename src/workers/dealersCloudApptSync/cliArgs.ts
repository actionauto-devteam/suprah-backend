export class CliArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgError';
  }
}

export interface ApptSyncCliArgs {
  probeSelectors: boolean;
  dryRun: boolean;
  applySuprah: boolean;
  apply: boolean;
  snapshotFile: string | null;
  suprahSnapshotFile: string | null;
  outDir: string | null;
  headless: boolean;
  help: boolean;
}

function takeValue(argv: string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) throw new CliArgError(`${flag} requires a value.`);
  return value;
}

export function parseCliArgs(argv: string[]): ApptSyncCliArgs {
  const args: ApptSyncCliArgs = {
    probeSelectors: false,
    dryRun: false,
    applySuprah: false,
    apply: false,
    snapshotFile: null,
    suprahSnapshotFile: null,
    outDir: null,
    headless: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (token === '--probe-selectors') {
      args.probeSelectors = true;
      continue;
    }
    if (token === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (token === '--apply-suprah') {
      args.applySuprah = true;
      continue;
    }
    if (token === '--apply') {
      args.apply = true;
      continue;
    }
    if (token === '--snapshot-file') {
      args.snapshotFile = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--suprah-snapshot-file') {
      args.suprahSnapshotFile = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--out-dir') {
      args.outDir = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--headed') {
      args.headless = false;
      continue;
    }
    if (token === '--headless') {
      args.headless = true;
      continue;
    }
    if (token.startsWith('--')) throw new CliArgError(`Unknown flag ${token}.`);
    throw new CliArgError(`Unexpected argument ${token}.`);
  }

  const modes = [args.probeSelectors, args.apply, args.applySuprah].filter(Boolean);
  if (!args.help && modes.length > 1) {
    throw new CliArgError('Use only one of --probe-selectors, --apply-suprah, or --apply.');
  }
  if (!args.probeSelectors && !args.apply && !args.applySuprah) args.dryRun = true;
  return args;
}

export const CLI_HELP = `DealersCloud appointment sync worker

Default mode is --dry-run: read DealersCloud, plan Suprah and DealersCloud actions, write a report, and do not mutate DealersCloud.

  --probe-selectors         Read-only DOM/selector verification
  --dry-run                 Default. Plan only; no DealersCloud writes
  --apply-suprah            Apply DC -> Suprah imports/updates; still no DC writes
  --apply                   Two-way apply. DealersCloud writes also require DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true
  --snapshot-file <path>    Offline DealersCloud appointment snapshot JSON
  --suprah-snapshot-file    Offline Suprah appointment snapshot JSON
  --out-dir <path>          Write report JSON
  --headed                  Show the browser

Env (worker host only): see docs/dealerscloud-appt-sync.env.example
`;
