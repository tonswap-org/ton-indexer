import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Sql } from './db.js';

/** The platform's whole schema: every table, index, constraint, trigger and function the service uses. */
export const platformSchemaSql = () => readFile(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');

/** A platform table that is missing, unknown, or shaped differently from the schema, named with what differs. */
export class PlatformSchemaMismatch extends Error {
  constructor(readonly differences: string[]) {
    super(`The database does not have the platform schema: ${differences.join('; ')}.`);
    this.name = 'PlatformSchemaMismatch';
  }
}

type Shape = Map<string, Set<string>>;
const identifier = (value: string) => /^[a-z_][a-z0-9_]*$/.test(value) ? value : `"${value.replaceAll('"', '""')}"`;

/** Every fact of each platform_ table and function in `schema`, written without the schema's name. */
async function describe(sql: Sql, schema: string): Promise<Shape> {
  const unqualified = (text: string) => text.replaceAll(`${identifier(schema)}.`, '');
  const shape: Shape = new Map(), add = (object: string, fact: string) => {
    if (!shape.has(object)) shape.set(object, new Set());
    shape.get(object)!.add(unqualified(fact));
  };
  const tables = await sql.query<{ name: string }>(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND c.relname LIKE 'platform\\_%'`, [schema]);
  for (const { name } of tables.rows) shape.set(`table ${name}`, new Set());
  const columns = await sql.query<{ name: string; column: string; type: string; notnull: boolean; fallback: string | null }>(
    `SELECT c.relname AS name, a.attname AS column, format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull AS notnull,
       pg_get_expr(d.adbin,d.adrelid) AS fallback
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
     LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
     WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND c.relname LIKE 'platform\\_%'`, [schema]);
  for (const c of columns.rows)
    add(`table ${c.name}`, `column ${c.column} ${c.type}${c.notnull ? ' NOT NULL' : ''}${c.fallback === null ? '' : ` DEFAULT ${c.fallback}`}`);
  const constraints = await sql.query<{ name: string; constraint: string; definition: string }>(
    `SELECT c.relname AS name, k.conname AS constraint, pg_get_constraintdef(k.oid) AS definition
     FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relname LIKE 'platform\\_%'`, [schema]);
  for (const k of constraints.rows) add(`table ${k.name}`, `constraint ${k.constraint} ${k.definition}`);
  const indexes = await sql.query<{ name: string; index: string; definition: string }>(
    `SELECT c.relname AS name, i.relname AS index, pg_get_indexdef(i.oid) AS definition
     FROM pg_index x JOIN pg_class c ON c.oid=x.indrelid JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relname LIKE 'platform\\_%'`, [schema]);
  for (const i of indexes.rows) add(`table ${i.name}`, `index ${i.definition}`);
  const triggers = await sql.query<{ name: string; definition: string }>(
    `SELECT c.relname AS name, pg_get_triggerdef(t.oid) AS definition
     FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND NOT t.tgisinternal AND c.relname LIKE 'platform\\_%'`, [schema]);
  for (const t of triggers.rows) add(`table ${t.name}`, `trigger ${t.definition}`);
  const functions = await sql.query<{ name: string; definition: string }>(
    `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname=$1 AND p.proname LIKE 'platform\\_%'`, [schema]);
  for (const f of functions.rows) add(`function ${f.name}`, f.definition);
  return shape;
}

/** What differs between the schema and the database, one line per object, naming the object and the facts. */
function differences(expected: Shape, actual: Shape): string[] {
  const lines: string[] = [];
  for (const [object, facts] of [...expected].sort(([a], [b]) => a.localeCompare(b))) {
    const found = actual.get(object);
    if (!found) { lines.push(`${object} is missing`); continue; }
    const absent = [...facts].filter(fact => !found.has(fact)).sort(), extra = [...found].filter(fact => !facts.has(fact)).sort();
    if (absent.length || extra.length)
      lines.push(`${object} differs (${[...absent.map(fact => `expected ${fact}`), ...extra.map(fact => `found ${fact}`)].join(', ')})`);
  }
  for (const object of [...actual.keys()].filter(object => !expected.has(object)).sort()) lines.push(`${object} is not in the schema`);
  return lines;
}

/**
 * Refuses a database whose platform tables are not exactly the schema's. `CREATE TABLE IF NOT EXISTS` leaves an
 * existing table as it is, so a database made by an earlier schema keeps its old columns, defaults and checks; the
 * service must not run on it. The expected shape is the schema itself, applied to a scratch schema inside `sql`'s
 * transaction and rolled back, so nothing is written. Needs a transaction and the right to create a schema.
 */
export async function verifyPlatformSchema(sql: Sql): Promise<void> {
  const live = (await sql.query<{ schema: string }>('SELECT current_schema() AS schema')).rows[0]?.schema;
  if (!live) throw new PlatformSchemaMismatch(['no schema is selected']);
  const scratch = `platform_expected_${randomUUID().replaceAll('-', '')}`, text = await platformSchemaSql();
  await sql.query('SAVEPOINT platform_schema_shape');
  let expected: Shape;
  try {
    await sql.query(`CREATE SCHEMA ${scratch}`);
    await sql.query(`SET LOCAL search_path TO ${scratch}`);
    await sql.query(text);
    await sql.query(`SET LOCAL search_path TO ${identifier(live)}`);
    expected = await describe(sql, scratch);
  } finally { await sql.query('ROLLBACK TO SAVEPOINT platform_schema_shape'); }
  const found = differences(expected, await describe(sql, live));
  if (found.length) throw new PlatformSchemaMismatch(found);
}
