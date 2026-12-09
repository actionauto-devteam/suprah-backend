import '../config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import {
  CollectionCheck,
  LEADS_DATABASE_COLLECTIONS,
  LEADS_DATABASE_NAME_PATTERN,
  RenamedCollection,
  checkLeadsCollection,
  copyLeadsCollection,
  finishLeadsMove,
  finishLeadsMoveBack,
  leadCollectionsIn,
  moveRefusal,
  planLeadsDatabaseMove,
  readLeadsMarker,
  renameLeadCollections,
} from '../services/leadsDatabaseMove.service';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const back = args.includes('--back');
const dbArg = args.find((arg) => arg.startsWith('--db='));
const switchValue = String(process.env.LEADS_DB_NAME || '').trim();
const leadsDbName = (dbArg ? dbArg.slice('--db='.length) : switchValue).trim();

const denverNow = () => new Date().toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'medium' });
const denverStamp = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replace(/-/g, '');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const listCounts = (items: { name: string; count: number }[]) => items.map((item) => `"${item.name}" (${item.count} records)`).join(', ');

async function main() {
  if (!leadsDbName) throw new Error('Give the leads database name, for example --db=suprah_leads');
  if (!LEADS_DATABASE_NAME_PATTERN.test(leadsDbName)) throw new Error('The leads database name may only use letters, numbers, _ and - (max 38)');
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGODB_URI as string, apply ? {} : { readPreference: 'secondaryPreferred' });
  const mainName = mongoose.connection.name;
  if (mainName === leadsDbName) throw new Error('The leads database name must be different from the main database name');
  const client = mongoose.connection.getClient();
  const main = client.db(mainName);
  const leads = client.db(leadsDbName);
  const marked = await readLeadsMarker(main);
  const leftInMain = marked ? await leadCollectionsIn(main) : [];
  const refusal = moveRefusal({ apply, back, switchValue, leadsDbName, marked, leftInMain: leftInMain.length });
  if (refusal) throw new Error(refusal);
  const finishing = apply && !back && marked === leadsDbName;
  const source = back ? leads : main;
  const target = back ? main : leads;
  const label = (db: mongoose.mongo.Db) => (db === main ? `main database "${mainName}"` : `leads database "${leadsDbName}"`);
  const stamp = denverStamp();

  console.log(`${denverNow()} (Denver)`);
  console.log(apply ? 'APPLY: copying now.' : 'PREVIEW ONLY: nothing will be copied. Add --apply to copy.');
  console.log(marked ? `The leads currently live in "${marked}".` : `The leads currently live in the main database "${mainName}".`);
  if (leftInMain.length && !apply) {
    console.log(`WARNING: the main database still has ${listCounts(leftInMain)}. The app does not read these while the leads live in "${marked}".`);
    console.log('If the last --apply was cut off, run it again to finish it. Otherwise something saved leads in the wrong place: tell the developer before doing anything else.');
  }
  if (finishing) {
    console.log(`An earlier move to "${leadsDbName}" was cut off before it finished. Checking those collections again and finishing the move.`);
  } else if (!back && marked === leadsDbName) {
    for (const item of await leadCollectionsIn(leads)) console.log(`- ${item.name}: ${item.count} records in the leads database "${leadsDbName}"`);
  } else {
    console.log(`From ${label(source)} to ${label(target)}`);
    for (const plan of await planLeadsDatabaseMove(source, target)) {
      const size = plan.sourceMb === null ? '' : `, about ${plan.sourceMb} MB with indexes`;
      console.log(`- ${plan.name}: ${plan.sourceExists ? `${plan.sourceCount} records${size}` : 'not found'} to copy, ${plan.targetCount} already there, ${plan.indexes.length} indexes`);
    }
  }
  if (!apply) return;

  const checks: CollectionCheck[] = [];
  if (finishing) {
    for (const { name } of leftInMain) checks.push(await checkLeadsCollection(main, leads, name));
  } else {
    const setAside = await renameLeadCollections(target, `leftover_${stamp}`);
    for (const item of setAside) {
      console.log(`- The ${label(target)} already had "${item.name}" (${item.count} records). Kept it as "${item.renamedTo}" and copying into a new one.`);
    }
    if (back && setAside.some((item) => item.count > 0)) {
      console.log('WARNING: those records were saved in the main database after the move, so the app never showed them. Tell the developer so they can be checked.');
    }
    for (const name of LEADS_DATABASE_COLLECTIONS) {
      const copy = await copyLeadsCollection(source, target, name);
      console.log(`- ${name}: copied ${copy.copied}, new indexes ${copy.indexesCreated.length}`);
      checks.push(await checkLeadsCollection(source, target, name));
    }
  }
  for (const check of checks) {
    console.log(`  check ${check.name}: source ${check.sourceCount}, target ${check.targetCount}, missing ${check.missing}, different ${check.different}, only in target ${check.extra}, missing or different indexes ${check.indexesMissing.length}`);
  }
  if (checks.some((check) => !check.ok)) {
    console.log(finishing
      ? 'STOPPED: the leads left in the main database do not match the copy. Do not start the API. Send this output to the developer.'
      : 'STOPPED: some records or indexes do not match. Nothing was switched. Do not change LEADS_DB_NAME.');
    process.exitCode = 1;
    return;
  }

  const renamed: RenamedCollection[] = back
    ? await finishLeadsMoveBack(main, leads, stamp)
    : await finishLeadsMove(main, leadsDbName, stamp, checks.map((check) => check.name));
  const renamedFrom = back ? leads : main;
  await pause(3000);
  const reappeared = await leadCollectionsIn(renamedFrom);
  const expectedCounts = new Map(checks.map((check) => [check.name, check.sourceCount]));
  const changed = renamed.filter((item) => expectedCounts.has(item.name) && item.count !== expectedCounts.get(item.name));
  console.log(`The old copies in the ${label(renamedFrom)} were kept as a backup under new names: ${renamed.map((item) => item.renamedTo).join(', ') || 'none'}.`);
  if (reappeared.length || changed.length) {
    if (reappeared.length) console.log(`WARNING: something is still saving leads in the ${label(renamedFrom)}: ${listCounts(reappeared)} came back after the rename.`);
    if (changed.length) console.log(`WARNING: these changed while they were being checked: ${changed.map((item) => `"${item.renamedTo}" has ${item.count}, expected ${expectedCounts.get(item.name)}`).join('; ')}.`);
    console.log('Find and stop whatever is still running (sudo docker ps), then send this output to the developer before starting the API.');
    process.exitCode = 1;
    return;
  }
  console.log('DONE: every record and index matches.');
  console.log(back
    ? 'Next: remove LEADS_DB_NAME from the server settings and start the API. The API will not start while it is still set.'
    : `Next: add LEADS_DB_NAME=${leadsDbName} to the server settings and start the API. The API will not start without it.`);
}

main()
  .catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
