import mongoose, { Schema } from 'mongoose';
import {
  preferSecondaryForAggregate,
  preferSecondaryForQuery,
  readFromSecondaries,
  runWithSecondaryReads,
} from '../../src/utils/secondaryReads';

const fakeQuery = (options: Record<string, unknown> = {}) => {
  const query: any = { options: { ...options } };
  query.read = jest.fn((mode: string) => { query.options.readPreference = { mode }; return query; });
  query.maxTimeMS = jest.fn((ms: number) => { query.options.maxTimeMS = ms; return query; });
  return query;
};

const fakeAggregate = (pipeline: any[], options: Record<string, unknown> = {}) => {
  const aggregate: any = { options: { ...options }, pipeline: () => pipeline };
  aggregate.read = jest.fn((mode: string) => { aggregate.options.readPreference = { mode }; return aggregate; });
  aggregate.option = jest.fn((value: Record<string, unknown>) => { Object.assign(aggregate.options, value); return aggregate; });
  return aggregate;
};

describe('secondary reads for read-only routes', () => {
  it('leaves queries alone outside a read-only route', () => {
    const query = fakeQuery();
    preferSecondaryForQuery(query, 'find');
    expect(query.read).not.toHaveBeenCalled();
    expect(query.maxTimeMS).not.toHaveBeenCalled();
  });

  it('sends reads to secondaries with a time limit inside a read-only route', () => {
    for (const op of ['find', 'findOne', 'countDocuments', 'distinct']) {
      const query = fakeQuery();
      runWithSecondaryReads(() => preferSecondaryForQuery(query, op));
      expect(query.options.readPreference).toEqual({ mode: 'secondaryPreferred' });
      expect(query.options.maxTimeMS).toBe(15000);
    }
  });

  it('never moves writes', () => {
    for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'replaceOne']) {
      const query = fakeQuery();
      runWithSecondaryReads(() => preferSecondaryForQuery(query, op));
      expect(query.read).not.toHaveBeenCalled();
    }
  });

  it('keeps a read preference or time limit the code already chose', () => {
    const query = fakeQuery({ readPreference: { mode: 'primary' }, maxTimeMS: 5000 });
    runWithSecondaryReads(() => preferSecondaryForQuery(query, 'find'));
    expect(query.read).not.toHaveBeenCalled();
    expect(query.maxTimeMS).not.toHaveBeenCalled();
    expect(query.options.maxTimeMS).toBe(5000);
  });

  it('skips reads inside a transaction', () => {
    const query = fakeQuery({ session: { inTransaction: () => true } });
    runWithSecondaryReads(() => preferSecondaryForQuery(query, 'find'));
    expect(query.read).not.toHaveBeenCalled();
  });

  it('moves read-only aggregations but not ones that write', () => {
    const reading = fakeAggregate([{ $match: { status: 'New' } }, { $group: { _id: '$status', count: { $sum: 1 } } }]);
    runWithSecondaryReads(() => preferSecondaryForAggregate(reading));
    expect(reading.options.readPreference).toEqual({ mode: 'secondaryPreferred' });
    expect(reading.options.maxTimeMS).toBe(15000);

    for (const stage of [{ $out: 'copy' }, { $merge: { into: 'copy' } }]) {
      const writing = fakeAggregate([{ $match: {} }, stage]);
      runWithSecondaryReads(() => preferSecondaryForAggregate(writing));
      expect(writing.read).not.toHaveBeenCalled();
    }
  });

  it('keeps the read-only scope through the async route handler', async () => {
    const middleware = readFromSecondaries(8000);
    const query = fakeQuery();
    await new Promise<void>((resolve) => {
      middleware({} as any, {} as any, () => {
        setTimeout(() => {
          Promise.resolve().then(() => {
            preferSecondaryForQuery(query, 'find');
            resolve();
          });
        }, 5);
      });
    });
    expect(query.options.readPreference).toEqual({ mode: 'secondaryPreferred' });
    expect(query.options.maxTimeMS).toBe(8000);
  });

  it('applies to real mongoose queries and aggregations when they run', async () => {
    readFromSecondaries();
    const connection = new mongoose.Mongoose().connection;
    const Thing = connection.model('SecondaryReadThing', new Schema({ name: String }, { bufferCommands: false, autoCreate: false, autoIndex: false }));

    const inside = Thing.find({ name: 'a' });
    await runWithSecondaryReads(() => inside.exec()).catch(() => undefined);
    expect(inside.getOptions().readPreference).toMatchObject({ mode: 'secondaryPreferred' });
    expect(inside.getOptions().maxTimeMS).toBe(15000);

    const outside = Thing.find({ name: 'a' });
    await outside.exec().catch(() => undefined);
    expect(outside.getOptions().readPreference).toBeUndefined();

    const write = Thing.updateOne({ name: 'a' }, { name: 'b' });
    await runWithSecondaryReads(() => write.exec()).catch(() => undefined);
    expect(write.getOptions().readPreference).toBeUndefined();

    const aggregate = Thing.aggregate([{ $match: { name: 'a' } }]);
    await runWithSecondaryReads(() => aggregate.exec()).catch(() => undefined);
    expect((aggregate.options as any).readPreference).toBeDefined();
    expect((aggregate.options as any).maxTimeMS).toBe(15000);

    await connection.close();
  });
});
