import { rejectLiveFlag } from './safety';

export class CliArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgError';
  }
}

export interface CliArgs {
  snapshotFile: string | null;
  dealNumber: number | null;
  dealId: string | null;
  listRequested: boolean;
  probeSelectors: boolean;
  planOnly: boolean;
  outDir: string | null;
  headless: boolean;
  live: boolean;
  help: boolean;
}

function takeValue(argv: string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) throw new CliArgError(`${flag} requires a value.`);
  return value;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    snapshotFile: null,
    dealNumber: null,
    dealId: null,
    listRequested: false,
    probeSelectors: false,
    planOnly: false,
    outDir: null,
    headless: true,
    live: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (token === '--snapshot-file') {
      args.snapshotFile = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--deal-number') {
      const raw = takeValue(argv, i, token);
      if (!/^\d+$/.test(raw)) throw new CliArgError('--deal-number must be a positive integer.');
      args.dealNumber = Number(raw);
      i += 1;
      continue;
    }
    if (token === '--deal-id') {
      args.dealId = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--list-requested') {
      args.listRequested = true;
      continue;
    }
    if (token === '--probe-selectors') {
      args.probeSelectors = true;
      continue;
    }
    if (token === '--plan-only') {
      args.planOnly = true;
      continue;
    }
    if (token === '--out-dir') {
      args.outDir = takeValue(argv, i, token);
      i += 1;
      continue;
    }
    if (token === '--headless') {
      const next = argv[i + 1];
      if (next === 'false' || next === '0') {
        args.headless = false;
        i += 1;
      } else if (next === 'true' || next === '1') {
        args.headless = true;
        i += 1;
      } else {
        args.headless = true;
      }
      continue;
    }
    if (token === '--headed') {
      args.headless = false;
      continue;
    }
    if (token === '--live' || token === '--save' || token === '--write') {
      args.live = true;
      continue;
    }
    if (token.startsWith('--')) throw new CliArgError(`Unknown flag ${token}.`);
    throw new CliArgError(`Unexpected argument ${token}.`);
  }

  rejectLiveFlag(args.live);

  const sources = [args.snapshotFile, args.dealNumber, args.dealId, args.listRequested, args.probeSelectors].filter(Boolean);
  if (!args.help && sources.length === 0) {
    throw new CliArgError('Provide --snapshot-file, --deal-number, --deal-id, --list-requested, or --probe-selectors.');
  }
  if (!args.help && sources.length > 1) {
    throw new CliArgError('Use only one of --snapshot-file, --deal-number, --deal-id, --list-requested, or --probe-selectors.');
  }
  return args;
}

export const CLI_HELP = `DealersCloud dry-run worker (Phase B)

Read-only. Never saves a DealersCloud deal or customer. Never PATCHes dc-handoff entered.

  --snapshot-file <path>   Offline Phase A snapshot JSON
  --deal-number <n>        Fetch snapshot from Suprah by deal number
  --deal-id <id>           Fetch snapshot from Suprah by deal id
  --list-requested         List GET /dc-handoffs?status=requested
  --probe-selectors        Open blank /sales/deal/create and dump control metadata
  --plan-only              Build the fill plan without launching a browser
  --out-dir <path>         Write report JSON and screenshots
  --headless               Default true. Use --headed to show the browser
  --live                   Rejected. Live save is disabled.

Env (worker host only):
  DEALERSCLOUD_BOT_URL DEALERSCLOUD_BOT_USERNAME DEALERSCLOUD_BOT_PASSWORD
  SUPRAH_API_URL SUPRAH_BOT_TOKEN
`;
