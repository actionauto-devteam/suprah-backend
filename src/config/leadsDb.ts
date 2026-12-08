import mongoose, { Connection, Model, Schema } from 'mongoose';
import config from './index';

export const leadsDatabaseName = (): string => String(config?.mongoose?.leadsDbName ?? process.env.LEADS_DB_NAME ?? '').trim();

export const leadsConnection = (): Connection => {
  const name = leadsDatabaseName();
  if (!name) return mongoose.connection;
  const connection = mongoose.connection.useDb(name, { useCache: true });
  (connection as unknown as { config: unknown }).config = mongoose.connection.config;
  return connection;
};

export const leadsDb = () => {
  const db = leadsConnection().db;
  if (!db) throw new Error('Leads database is not connected');
  return db;
};

export function leadsModel<T>(name: string, schema: Schema<T, any, any>): Model<T> {
  const connection = leadsConnection();
  if (connection === mongoose.connection) return mongoose.model<T>(name, schema);
  const model = connection.model<T>(name, schema);
  (mongoose.models as Record<string, Model<any>>)[name] = model;
  (mongoose.connection.models as Record<string, Model<any>>)[name] = model;
  return model;
}
