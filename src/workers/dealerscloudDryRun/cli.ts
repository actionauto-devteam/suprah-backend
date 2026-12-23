#!/usr/bin/env node
/**
 * DealersCloud Phase B dry-run worker.
 * Never saves a DealersCloud record. Never PATCHes dc-handoff entered.
 */
import dotenv from 'dotenv';
import path from 'path';
import { CLI_HELP, parseCliArgs } from './cliArgs';
import { runWorker } from './runner';
import { redactLogLine } from './redact';

dotenv.config({ path: path.join(process.cwd(), '.env') });

export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      console.log(CLI_HELP);
      return 0;
    }
    await runWorker(args);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(redactLogLine(`[dc-dry-run] ${message}`));
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
