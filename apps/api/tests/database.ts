import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { PostgresDatabase } from '../src/infrastructure/postgres.js';

const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/sapientum_test';

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function testSchema(t: TestContext, ...migrations: string[]) {
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const opened: PostgresDatabase[] = [];
  const open = (config: pg.PoolConfig = {}) => {
    const database = new PostgresDatabase({ ...config, connectionString: url, options: `-c search_path=${schema}` });
    opened.push(database);
    return database;
  };
  t.after(async () => {
    await Promise.all(opened.map((database) => database.close()));
    await admin(`DROP SCHEMA ${schema} CASCADE`);
  });
  const database = open();
  for (const migration of migrations) await database.migrate(migration);
  return { database, open };
}

export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

export async function waitsForLock(database: PostgresDatabase, applicationName: string): Promise<boolean> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const waiting = await database.transaction(async (sql) => {
      const { rows } = await sql.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
         WHERE application_name = $1 AND wait_event_type = 'Lock') AS waiting`,
        [applicationName],
      );
      return rows[0]!.waiting;
    });
    if (waiting) return true;
    await delay(10);
  }
  return false;
}
