import { readFile } from 'node:fs/promises';

export async function migrate(database, files) {
  const texts = await Promise.all(
    files.map((file) => readFile(new URL(`../../apps/api/migrations/${file}`, import.meta.url), 'utf8')),
  );
  await database.transaction(async (sql) => {
    await sql.query("SELECT pg_advisory_xact_lock(hashtext('stand-migrations'))");
    for (const text of texts) await sql.query(text);
  });
}
