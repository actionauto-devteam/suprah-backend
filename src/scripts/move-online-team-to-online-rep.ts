import '../config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import { moveOnlineTeamToOnlineRep, onlineRepMoveReportLines, type OnlineRepMoveSplitLeads } from '../services/leadOnlineRepMove.service';
import logger from '../utils/logger';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const orgArgs = args.filter((arg) => arg.startsWith('--org='));
const splitArgs = args.filter((arg) => arg.startsWith('--split-leads='));
const unknownArgs = args.filter((arg) => arg !== '--apply' && !arg.startsWith('--org=') && !arg.startsWith('--split-leads='));

async function main() {
  logger.level = 'silent';
  if (unknownArgs.length) {
    throw new Error(`Unknown option: ${unknownArgs.join(' ')}. Use only --apply, --org=<organization id> and --split-leads=leave or --split-leads=promote (no space after =).`);
  }
  if (orgArgs.length > 1 || splitArgs.length > 1) throw new Error('Give --org= and --split-leads= at most once each.');
  const organizationId = orgArgs.length ? orgArgs[0].slice('--org='.length).trim() : undefined;
  if (orgArgs.length && (!organizationId || !mongoose.isValidObjectId(organizationId))) {
    throw new Error('Write the dealership as --org=<organization id>, with no space');
  }
  const splitValue = splitArgs.length ? splitArgs[0].slice('--split-leads='.length).trim() : 'promote';
  if (splitValue !== 'promote' && splitValue !== 'leave') throw new Error('Write --split-leads=leave or --split-leads=promote');
  const splitLeads: OnlineRepMoveSplitLeads = splitValue;
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGODB_URI as string, apply ? {} : { readPreference: 'secondaryPreferred' });
  const results = await moveOnlineTeamToOnlineRep({ apply, organizationId, splitLeads });
  for (const line of onlineRepMoveReportLines(results, { apply, splitLeads, organizationId })) console.log(line);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
