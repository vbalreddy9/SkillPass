import fs from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { hashApiKey } from '@skillpass/shared';
import * as schema from './schema.js';

export type VerificationDb = ReturnType<typeof drizzle<typeof schema>>;

export function createPool(): pg.Pool {
  const connectionString =
    process.env.DATABASE_URL ||
    `postgresql://${process.env.POSTGRES_USER || 'skillpass'}:${process.env.POSTGRES_PASSWORD || 'skillpass_secret'}@${process.env.POSTGRES_HOST || 'localhost'}:${process.env.POSTGRES_PORT || '5432'}/${process.env.POSTGRES_DB || 'skillpass_verify'}`;
  return new pg.Pool({ connectionString });
}

export function createDb(pool: pg.Pool): VerificationDb {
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

export async function seedPartnerPortals(db: VerificationDb): Promise<void> {
  const existing = await db.select().from(schema.partnerPortals).limit(1);
  if (existing.length > 0) return;

  const mockProvidersUrl = process.env.MOCK_PROVIDERS_URL || 'http://mock-providers-service:4005';
  await db.insert(schema.partnerPortals).values([
    {
      id: 'partner-naukri',
      name: 'NaukriHub Jobs Portal',
      apiKeyHash: hashApiKey('partner_key_naukri_demo'),
      webhookUrl: `${mockProvidersUrl}/partners/naukri/webhook`,
      webhookSecret: 'whsec_naukri_demo_secret',
      rateLimitPerMinute: 120,
      active: true,
    },
    {
      id: 'partner-skillindia',
      name: 'SkillConnect Portal',
      apiKeyHash: hashApiKey('partner_key_skillconnect_demo'),
      webhookUrl: `${mockProvidersUrl}/partners/skillconnect/webhook`,
      webhookSecret: 'whsec_skillconnect_demo_secret',
      rateLimitPerMinute: 60,
      active: true,
    },
  ]);
}
