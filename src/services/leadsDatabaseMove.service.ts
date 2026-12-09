import { createHash } from 'crypto';
import mongoose from 'mongoose';

type Db = mongoose.mongo.Db;

export const LEADS_DATABASE_COLLECTIONS = ['leads', 'leadinquiries'] as const;
export const LEADS_DATABASE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,38}$/;

const COLLECTION_OPTIONS = ['collation', 'validator', 'validationLevel', 'validationAction'] as const;
const BATCH_SIZE = 500;
const MARKER_COLLECTION = 'leadsdatabase';
const MARKER_ID = 'leads';
const RAW_READ = { promoteValues: false } as const;

export async function readLeadsMarker(main: Db): Promise<string> {
  const marker = await main.collection(MARKER_COLLECTION).findOne({ _id: MARKER_ID as any });
  return String(marker?.name || '').trim();
}

export function leadsSettingProblem(marked: string, configured: string): string | null {
  if (marked === configured) return null;
  if (!configured) return `The leads were moved to the "${marked}" database, but LEADS_DB_NAME is not set. Add LEADS_DB_NAME=${marked} to the server settings and start again. To undo the move instead, keep LEADS_DB_NAME=${marked}, stop the API and run move-leads-database --back --apply.`;
  if (!marked) return `LEADS_DB_NAME is "${configured}", but the leads still live in the main database. Remove LEADS_DB_NAME from the server settings and start again. To move the leads, run move-leads-database --db=${configured} --apply while LEADS_DB_NAME is removed, then add it back.`;
  return `The leads live in the "${marked}" database, but LEADS_DB_NAME is "${configured}". Set LEADS_DB_NAME=${marked} and start again.`;
}

export async function leadsLocationProblem(uri: string, dbName: string | undefined, bound: string): Promise<string | null> {
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 30000 });
  try {
    await client.connect();
    return leadsSettingProblem(await readLeadsMarker(client.db(dbName || undefined)), bound);
  } finally {
    await client.close();
  }
}

export function moveRefusal(input: { apply: boolean; back: boolean; switchValue: string; leadsDbName: string; marked: string; leftInMain: number }): string | null {
  if (!input.apply) return null;
  if (!input.back) {
    if (input.switchValue) return 'LEADS_DB_NAME is set, so the app may already be saving leads in the new database. Copying again would overwrite newer data. To move, remove LEADS_DB_NAME first. To undo the move, use --back.';
    if (input.marked && input.marked !== input.leadsDbName) return `The leads were already moved to "${input.marked}". Copying again would overwrite newer data.`;
    if (input.marked && !input.leftInMain) return `The move to "${input.marked}" is already finished. Add LEADS_DB_NAME=${input.marked} to the server settings and start the API.`;
    return null;
  }
  if (input.marked !== input.leadsDbName || input.switchValue !== input.leadsDbName) {
    return `Copy back only while the leads live in "${input.leadsDbName}" and LEADS_DB_NAME is still ${input.leadsDbName} with the API stopped. Otherwise newer leads in the main database would be overwritten.`;
  }
  return null;
}

export type CollectionCount = { name: string; count: number };
export type RenamedCollection = { name: string; renamedTo: string; count: number };

async function collectionExists(db: Db, name: string) {
  return Boolean(await db.listCollections({ name }, { nameOnly: true }).next());
}

async function freeName(db: Db, name: string) {
  let candidate = name;
  for (let attempt = 2; await collectionExists(db, candidate); attempt += 1) candidate = `${name}_${attempt}`;
  return candidate;
}

export async function leadCollectionsIn(db: Db): Promise<CollectionCount[]> {
  const found: CollectionCount[] = [];
  for (const name of LEADS_DATABASE_COLLECTIONS) {
    if (await collectionExists(db, name)) found.push({ name, count: await db.collection(name).countDocuments({}) });
  }
  return found;
}

export async function renameLeadCollections(db: Db, suffix: string, names: readonly string[] = LEADS_DATABASE_COLLECTIONS): Promise<RenamedCollection[]> {
  const renamed: RenamedCollection[] = [];
  for (const name of names) {
    if (!(await collectionExists(db, name))) continue;
    const renamedTo = await freeName(db, `${name}_${suffix}`);
    await db.collection(name).rename(renamedTo);
    renamed.push({ name, renamedTo, count: await db.collection(renamedTo).countDocuments({}) });
  }
  return renamed;
}

export async function finishLeadsMove(main: Db, leadsDbName: string, stamp: string, names: readonly string[] = LEADS_DATABASE_COLLECTIONS): Promise<RenamedCollection[]> {
  await main.collection(MARKER_COLLECTION).updateOne({ _id: MARKER_ID as any }, { $set: { name: leadsDbName, movedAt: new Date() } }, { upsert: true });
  return renameLeadCollections(main, `before_move_${stamp}`, names);
}

export async function finishLeadsMoveBack(main: Db, leads: Db, stamp: string): Promise<RenamedCollection[]> {
  await main.collection(MARKER_COLLECTION).deleteOne({ _id: MARKER_ID as any });
  return renameLeadCollections(leads, `moved_back_${stamp}`);
}

export type CollectionPlan = {
  name: string;
  sourceExists: boolean;
  sourceCount: number;
  sourceMb: number | null;
  targetCount: number;
  indexes: string[];
};

export type CollectionCopy = {
  name: string;
  copied: number;
  indexesCreated: string[];
};

export type CollectionCheck = {
  name: string;
  sourceCount: number;
  targetCount: number;
  missing: number;
  different: number;
  extra: number;
  indexesMissing: string[];
  ok: boolean;
};

const fingerprint = (doc: unknown) =>
  createHash('sha1').update(mongoose.mongo.BSON.EJSON.stringify(doc as any, { relaxed: false })).digest('hex');

async function indexList(db: Db, name: string) {
  if (!(await collectionExists(db, name))) return [];
  return (await db.collection(name).listIndexes().toArray()).filter((index) => index.name !== '_id_');
}

const indexDefinition = (index: any) => {
  const { key, v, ns, ...options } = index;
  const sorted = Object.fromEntries(Object.keys(options).sort().map((option) => [option, options[option]]));
  return mongoose.mongo.BSON.EJSON.stringify({ key, ...sorted } as any, { relaxed: false });
};

async function sizeMb(db: Db, name: string): Promise<number | null> {
  try {
    const [stats] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    const bytes = Number(stats?.storageStats?.storageSize || 0) + Number(stats?.storageStats?.totalIndexSize || 0);
    return Math.round((bytes / 1048576) * 10) / 10;
  } catch {
    return null;
  }
}

export async function planLeadsDatabaseMove(source: Db, target: Db): Promise<CollectionPlan[]> {
  const plans: CollectionPlan[] = [];
  for (const name of LEADS_DATABASE_COLLECTIONS) {
    const sourceExists = await collectionExists(source, name);
    plans.push({
      name,
      sourceExists,
      sourceCount: sourceExists ? await source.collection(name).countDocuments({}) : 0,
      sourceMb: sourceExists ? await sizeMb(source, name) : null,
      targetCount: (await collectionExists(target, name)) ? await target.collection(name).countDocuments({}) : 0,
      indexes: (await indexList(source, name)).map((index) => String(index.name)),
    });
  }
  return plans;
}

export async function copyLeadsCollection(source: Db, target: Db, name: string): Promise<CollectionCopy> {
  const info: any = await source.listCollections({ name }).next();
  if (!info) return { name, copied: 0, indexesCreated: [] };
  if (!(await collectionExists(target, name))) {
    const options = Object.fromEntries(COLLECTION_OPTIONS.filter((key) => info.options?.[key] !== undefined).map((key) => [key, info.options[key]]));
    await target.createCollection(name, options);
  }
  const existing = new Set((await indexList(target, name)).map((index) => String(index.name)));
  const indexesCreated: string[] = [];
  for (const index of await indexList(source, name)) {
    if (existing.has(String(index.name))) continue;
    const { key, v, ns, ...options } = index as any;
    await target.collection(name).createIndex(key, options);
    indexesCreated.push(String(index.name));
  }
  let copied = 0;
  let batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await target.collection(name).bulkWrite(batch, { ordered: true });
    copied += batch.length;
    batch = [];
  };
  for await (const doc of source.collection(name).find({}, RAW_READ).sort({ _id: 1 })) {
    batch.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
    if (batch.length >= BATCH_SIZE) await flush();
  }
  await flush();
  return { name, copied, indexesCreated };
}

export async function checkLeadsCollection(source: Db, target: Db, name: string): Promise<CollectionCheck> {
  const expected = new Map<string, string>();
  for await (const doc of source.collection(name).find({}, RAW_READ)) expected.set(String(doc._id), fingerprint(doc));
  let missing = expected.size;
  let different = 0;
  let extra = 0;
  let targetCount = 0;
  if (await collectionExists(target, name)) {
    for await (const doc of target.collection(name).find({}, RAW_READ)) {
      targetCount += 1;
      const want = expected.get(String(doc._id));
      if (want === undefined) {
        extra += 1;
        continue;
      }
      missing -= 1;
      if (want !== fingerprint(doc)) different += 1;
    }
  }
  const targetIndexes = new Map((await indexList(target, name)).map((index) => [String(index.name), indexDefinition(index)]));
  const indexesMissing = (await indexList(source, name))
    .filter((index) => targetIndexes.get(String(index.name)) !== indexDefinition(index))
    .map((index) => String(index.name));
  return {
    name,
    sourceCount: expected.size,
    targetCount,
    missing,
    different,
    extra,
    indexesMissing,
    ok: missing === 0 && different === 0 && extra === 0 && indexesMissing.length === 0,
  };
}
