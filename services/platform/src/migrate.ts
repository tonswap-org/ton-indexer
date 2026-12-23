import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { postgres, type Database } from './db.js';
import { platformSchemaSql, verifyPlatformSchema } from './schemaShape.js';
import { readDatabaseConnection } from './secrets.js';
/** Creates what is missing and refuses, changing nothing, a database whose existing tables have another shape. Every
 * statement of the schema can run again, so a deployment may run this on each start. */
export async function migrate(db: Database): Promise<void> {
  const schema = await platformSchemaSql();
  await db.transaction(async sql => {
    // PostgreSQL serializes concurrent schema changes; deployment should normally run this once before rollout.
    await sql.query(schema);
    await verifyPlatformSchema(sql);
    await sql.query("INSERT INTO platform_migrations(id) VALUES('001_init') ON CONFLICT DO NOTHING");
  });
}
export async function migrateFromEnvironment(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const databaseUrl = readDatabaseConnection(env);
  const db = postgres(databaseUrl);
  try { await migrate(db); } finally { await db.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await migrateFromEnvironment();
}
