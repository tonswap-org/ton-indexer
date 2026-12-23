import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { workTimeout } from '../vitest.config.js';
import { postgres, type Database, type Sql } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { PlatformSchemaMismatch, platformSchemaSql, verifyPlatformSchema } from '../src/schemaShape.js';

let cleanup: (() => Promise<void>) | undefined;
/** A database with no platform schema yet, behind the service's Database interface: an empty schema of the owned
 * native PostgreSQL named by PLATFORM_TEST_DATABASE_URL, or PGlite. */
function bare(): Database {
  const native = process.env.PLATFORM_TEST_DATABASE_URL;
  if (native) {
    const url = new URL(native);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/tonswap_platform_test_')) throw Error('Disposable owned loopback database required.');
    const admin = postgres(native), schema = `shape_${randomUUID().replaceAll('-', '')}`, ready = admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    const db = postgres(url.toString()), after = <T>(run: () => Promise<T>) => ready.then(run);
    cleanup = async () => { await ready; await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); };
    return { query: (text, values) => after(() => db.query(text, values)), transaction: fn => after(() => db.transaction(fn)), close: () => db.close() };
  }
  const pg = new PGlite();
  const adapter = (client: Pick<PGlite, 'query' | 'exec'>): Sql => ({
    async query<T>(sql: string, values?: unknown[]) {
      if (!values && sql.split(';').filter(value => value.trim()).length > 1) {
        const results = await client.exec(sql); return { rows: (results.at(-1)?.rows ?? []) as T[] };
      }
      const result = await client.query<T>(sql, values); return { rows: result.rows, rowCount: result.affectedRows };
    },
  });
  return { ...adapter(pg), transaction: fn => pg.transaction(tx => fn(adapter(tx as typeof pg))), close: () => pg.close() };
}
/** platform_price_rules as the schema made it before price alerts became target-only (e003a6c). */
const OLD_RULE_COLUMNS = ` kind text NOT NULL DEFAULT 'percent' CHECK(kind IN ('percent','target')),
 threshold_percent numeric, target_price numeric, direction text NOT NULL DEFAULT 'both' CHECK(direction IN ('above','below','both')),
 CHECK((kind='percent' AND threshold_percent IS NOT NULL AND threshold_percent>0 AND target_price IS NULL) OR
       (kind='target' AND target_price IS NOT NULL AND target_price>0 AND threshold_percent IS NULL AND direction IN ('above','below'))),`;
const CURRENT_RULE_COLUMNS = ` target_price numeric NOT NULL CHECK(target_price>0), direction text NOT NULL CHECK(direction IN ('above','below')),`;
const verify = (db: Database) => db.transaction(verifyPlatformSchema);
const refusal = async (run: Promise<unknown>) => {
  const error = await run.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(PlatformSchemaMismatch); return (error as PlatformSchemaMismatch);
};
let db: Database | undefined;
afterEach(async () => { await db?.close(); db = undefined; await cleanup?.(); cleanup = undefined; });

describe('the platform refuses a database whose tables are not the schema\'s', () => {
  it('accepts a migrated database, again on every run, and leaves no scratch schema behind', async () => {
    db = bare(); await migrate(db); await migrate(db); await verify(db);
    expect((await db.query<{ id: string }>('SELECT id FROM platform_migrations')).rows).toEqual([{ id: '001_init' }]);
    expect((await db.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'platform\\_expected\\_%'")).rows).toEqual([]);
    // A new cluster, two migrations and three verifications, each against a scratch copy of the schema: about 2.4 s of CPU.
  }, workTimeout(3_000));
  it('names the price rules table and its old columns, default and checks, and changes nothing', async () => {
    const schema = await platformSchemaSql();
    expect(schema).toContain(CURRENT_RULE_COLUMNS);
    db = bare(); await db.query(schema.replace(CURRENT_RULE_COLUMNS, OLD_RULE_COLUMNS));
    const refused = await refusal(migrate(db));
    expect(refused.differences).toHaveLength(1);
    const [line] = refused.differences;
    expect(line).toMatch(/^table platform_price_rules differs \(/);
    expect(line).toContain("found column kind text NOT NULL DEFAULT 'percent'::text");
    expect(line).toContain('found column threshold_percent numeric');
    expect(line).toContain('expected column target_price numeric NOT NULL');
    expect(line).toContain("found column direction text NOT NULL DEFAULT 'both'::text");
    expect(refused.message).toMatch(/^The database does not have the platform schema: table platform_price_rules differs/);
    // The refused run rolled back: no migration is recorded, and the startup check refuses the same database.
    expect((await db.query('SELECT id FROM platform_migrations')).rows).toEqual([]);
    expect((await refusal(verify(db))).differences).toEqual(refused.differences);
  });
  it('names a missing table, a table the schema does not have, and a changed default', async () => {
    db = bare();
    expect((await refusal(verify(db))).differences).toContain('table platform_migrations is missing');
    await migrate(db);
    await db.query('CREATE TABLE platform_price_alerts (id uuid PRIMARY KEY)');
    await db.query('ALTER TABLE platform_jobs ALTER COLUMN attempts SET DEFAULT 1');
    const { differences } = await refusal(verify(db));
    expect(differences).toEqual([
      'table platform_jobs differs (expected column attempts integer NOT NULL DEFAULT 0, found column attempts integer NOT NULL DEFAULT 1)',
      'table platform_price_alerts is not in the schema',
    ]);
  });
  it('names a changed trigger function', async () => {
    db = bare(); await migrate(db);
    await db.query(`CREATE OR REPLACE FUNCTION platform_preserve_historical_fx_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END; $$`);
    const { differences } = await refusal(verify(db));
    expect(differences).toHaveLength(1); expect(differences[0]).toMatch(/^function platform_preserve_historical_fx_revision differs \(expected CREATE OR REPLACE FUNCTION/);
    // A run of the migration puts the schema's function back.
    await migrate(db); await verify(db);
  });
});
