#!/usr/bin/env node
/**
 * DealersCloud appointment sync worker.
 * Default is dry-run. Live DealersCloud writes need --apply AND
 * DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true.
 */
import dotenv from 'dotenv';
import path from 'path';
import { CLI_HELP, parseCliArgs } from './cliArgs';
import { runAppointmentSync } from './runner';
import { redactLogLine } from './redact';

dotenv.config({ path: path.join(process.cwd(), '.env') });

export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      console.log(CLI_HELP);
      return 0;
    }
    await runAppointmentSync(args, { persistRun: true });
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(redactLogLine(`[dc-appt-sync] ${message}`));
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
