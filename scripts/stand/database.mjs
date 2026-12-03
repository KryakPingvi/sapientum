import { readFile } from 'node:fs/promises';

export async function migrate(database, files) {
  const texts = await Promise.all(
    files.map((file) => readFile(new URL(`../../apps/api/migrations/${file}`, import.meta.url), 'utf8')),
  );
  await database.transaction(async (sql) => {
    await sql.query("SELECT pg_advisory_xact_lock(hashtext('stand-migrations'))");
    await sql.query(
      'CREATE TABLE IF NOT EXISTS stand_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const { rows } = await sql.query('SELECT name FROM stand_migrations WHERE name = ANY($1::text[])', [files]);
    const applied = new Set(rows.map((row) => row.name));
    for (const [index, file] of files.entries()) {
      if (applied.has(file)) continue;
      await sql.query(texts[index]);
      await sql.query('INSERT INTO stand_migrations (name) VALUES ($1)', [file]);
    }
  });
}
