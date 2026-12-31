/**
 * Safe, idempotent lifetime-value backfill. Not started by the server.
 *
 *   npx ts-node --transpile-only src/scripts/backfill-lifetime-value.ts --org <organizationId> --dry-run
 *   npx ts-node --transpile-only src/scripts/backfill-lifetime-value.ts --org <organizationId>
 *
 * Tracking must already be enabled for the dealership. The reviewer demo org is skipped.
 */
import '../config/productionDbGuard';
import mongoose from 'mongoose';
import config from '../config';
import { backfillLifetimeValue } from '../services/lifetimeValue/backfill';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

async function main() {
  const organizationId = arg('--org');
  const dryRun = process.argv.includes('--dry-run');
  if (!organizationId) {
    console.error('Pass --org <organizationId>. Add --dry-run to count rows without writing.');
    process.exit(1);
  }
  await mongoose.connect(config.mongoose.url);
  const result = await backfillLifetimeValue(organizationId, { dryRun });
  console.log(JSON.stringify(result, null, 2));
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
