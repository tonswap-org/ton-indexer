import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { TestProject } from 'vitest/node';
import { migrate } from '../src/migrate.js';
import { pgliteDatabase } from './pglite.js';

declare module 'vitest' {
  export interface ProvidedContext { migratedDatabase: string }
}

/** Creates and migrates one PGlite database for the whole run and hands the tests the path of its data directory.
 * Each test database starts from a copy (test/helpers.ts database()): loading a copy costs about 0.3 s of CPU,
 * where creating a cluster and migrating it cost 1.1 to 2.2 s, which on a loaded host was a whole hook's time. */
export default async function setup(project: TestProject) {
  const pg = new PGlite();
  let image: Blob;
  try { await migrate(pgliteDatabase(pg)); image = await pg.dumpDataDir('none'); } finally { await pg.close(); }
  const cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, 'platform-test-database-')), file = join(directory, 'migrated.tar');
  writeFileSync(file, new Uint8Array(await image.arrayBuffer()));
  project.provide('migratedDatabase', file);
  return () => rmSync(directory, { recursive: true, force: true });
}
