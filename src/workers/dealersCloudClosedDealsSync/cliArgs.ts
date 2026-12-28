export class CliArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgError';
  }
}

export interface DealsSyncCliArgs {
  probeSelectors: boolean;
  dryRun: boolean;
  applySuprah: boolean;
  snapshotFile: string | null;
  outDir: string | null;
  headless: boolean;
  help: boolean;
}

function takeValue(argv: string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) throw new CliArgError(`${flag} requires a value.`);
  return value;
}

export function parseCliArgs(argv: string[]): DealsSyncCliArgs {
  const args: DealsSyncCliArgs = {
    probeSelectors: false,
    dryRun: false,
    applySuprah: false,
    snapshotFile: null,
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
    if (token === '--snapshot-file') {
      args.snapshotFile = takeValue(argv, i, token);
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
    if (token === '--apply' || token === '--write' || token === '--live' || token === '--save') {
      throw new CliArgError('DealersCloud writes are not supported. This worker is strictly read-only.');
    }
    if (token.startsWith('--')) throw new CliArgError(`Unknown flag ${token}.`);
    throw new CliArgError(`Unexpected argument ${token}.`);
  }

  const modes = [args.probeSelectors, args.applySuprah].filter(Boolean);
  if (!args.help && modes.length > 1) {
    throw new CliArgError('Use only one of --probe-selectors or --apply-suprah.');
  }
  if (!args.probeSelectors && !args.applySuprah) args.dryRun = true;
  return args;
}

export const CLI_HELP = `DealersCloud closed-deals sync worker

Strictly read-only against DealersCloud: login, GET pages, and parse embedded HTML JSON.
Default mode is --dry-run. Suprah Mongo writes require --apply-suprah AND
DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH=true.

  --probe-selectors         Read-only DOM/selector verification
  --dry-run                 Default. Parse and report; no Suprah writes
  --apply-suprah            Upsert non-PII deals into Suprah Mongo
  --snapshot-file <path>    Offline HTML/JSON snapshot; no browser required
  --out-dir <path>          Write report.json
  --headed                  Show the browser

Env (worker host only): see docs/dealerscloud-closed-deals-sync.env.example
`;
