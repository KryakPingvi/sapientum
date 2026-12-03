import { readFile } from 'node:fs/promises';

export async function migrate(database, files) {
  for (const file of files)
    await database.migrate(await readFile(new URL(`../../apps/api/migrations/${file}`, import.meta.url), 'utf8'));
}
