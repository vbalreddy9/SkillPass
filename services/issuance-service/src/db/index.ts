import fs from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type IssuanceDb = ReturnType<typeof drizzle<typeof schema>>;

export function createPool(): pg.Pool {
  const connectionString =
    process.env.DATABASE_URL ||
    `postgresql://${process.env.POSTGRES_USER || 'skillpass'}:${process.env.POSTGRES_PASSWORD || 'skillpass_secret'}@${process.env.POSTGRES_HOST || 'localhost'}:${process.env.POSTGRES_PORT || '5432'}/${process.env.POSTGRES_DB || 'skillpass_issuance'}`;
  return new pg.Pool({ connectionString });
}

export function createDb(pool: pg.Pool): IssuanceDb {
  return drizzle(pool, { schema });
}

export async function runMigrations(executor: { query: (sql: string) => Promise<unknown>; exec?: (sql: string) => Promise<unknown> }): Promise<void> {
  const sqlPath = path.resolve(__dirname, '../../drizzle/0000_init.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  if (typeof executor.exec === 'function') {
    await executor.exec(sql);
  } else {
    await executor.query(sql);
  }
}
