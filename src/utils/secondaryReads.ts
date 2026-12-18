import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';

type SecondaryReadScope = { maxTimeMS: number };

export const SECONDARY_READ_MAX_TIME_MS = 15000;

const scope = new AsyncLocalStorage<SecondaryReadScope>();
const READ_OPS = new Set(['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct']);
const WRITE_STAGES = ['$out', '$merge'];

const inTransaction = (session: any): boolean =>
  Boolean(session && typeof session.inTransaction === 'function' && session.inTransaction());

export const preferSecondaryForQuery = (query: any, op: unknown): void => {
  const active = scope.getStore();
  if (!active || !READ_OPS.has(String(op))) return;
  const options = query.options || {};
  if (inTransaction(options.session)) return;
  if (!options.readPreference) query.read('secondaryPreferred');
  if (options.maxTimeMS == null) query.maxTimeMS(active.maxTimeMS);
};

export const preferSecondaryForAggregate = (aggregate: any): void => {
  const active = scope.getStore();
  if (!active) return;
  const options = aggregate.options || {};
  if (inTransaction(options.session)) return;
  const pipeline: any[] = typeof aggregate.pipeline === 'function' ? aggregate.pipeline() : [];
  if (pipeline.some((stage) => stage && WRITE_STAGES.some((name) => name in stage))) return;
  if (!options.readPreference) aggregate.read('secondaryPreferred');
  if (options.maxTimeMS == null) aggregate.option({ maxTimeMS: active.maxTimeMS });
};

let installed = false;

const install = (): void => {
  if (installed) return;
  installed = true;
  const queryExec = mongoose.Query.prototype.exec;
  mongoose.Query.prototype.exec = function execWithSecondaryReads(this: any, ...args: any[]) {
    preferSecondaryForQuery(this, typeof args[0] === 'string' ? args[0] : this.op);
    return (queryExec as any).apply(this, args);
  } as any;
  const aggregateExec = mongoose.Aggregate.prototype.exec;
  mongoose.Aggregate.prototype.exec = function execWithSecondaryReads(this: any, ...args: any[]) {
    preferSecondaryForAggregate(this);
    return (aggregateExec as any).apply(this, args);
  } as any;
};

export const runWithSecondaryReads = <T>(fn: () => T, maxTimeMS = SECONDARY_READ_MAX_TIME_MS): T => {
  install();
  return scope.run({ maxTimeMS }, fn);
};

export const readFromSecondaries = (maxTimeMS = SECONDARY_READ_MAX_TIME_MS) => {
  install();
  return (_req: Request, _res: Response, next: NextFunction): void => {
    scope.run({ maxTimeMS }, next);
  };
};
