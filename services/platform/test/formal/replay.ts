/** The model of the database in formal/, run by Lean on recorded statements, and the values both sides use. */
import { spawn } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { check } from '../../scripts/formal/lean.js';
import { readService, type Service } from '../../scripts/formal/service.js';
import type { Sql } from '../../src/db.js';

export const root = fileURLToPath(new URL('../..', import.meta.url));
/** A value as Replay.lean reads it. */
export type Value = null | boolean | number | string | { t: number } | { o: [string, Value][] } | { l: Value[] } | { u: 1 };
export type Tables = Record<string, Value[]>;
export interface Sent { n: number; ps: Value[]; now: number; clock: number; unknown: Value[] }
export interface Result { rows: Value[]; tables: Tables }

/** Keys as jsonb keeps them: by length, then by bytes. */
const byKey = (a: string, b: string) => Buffer.byteLength(a) - Buffer.byteLength(b) || Buffer.compare(Buffer.from(a), Buffer.from(b));
export function json(value: unknown): Value {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') { if (!Number.isSafeInteger(value)) throw Error(`No number ${value} in the model`); return value; }
  if (Array.isArray(value)) return { l: value.map(json) };
  return { o: Object.entries(value as object).sort(([a], [b]) => byKey(a, b)).map(([key, item]) => [key, json(item)]) };
}
/** Microseconds since 1970 of a moment as PostgreSQL or JavaScript writes it. */
export function micros(value: string | Date): number {
  if (value instanceof Date) return value.getTime() * 1000;
  const match = /^(.{19})(?:\.(\d{1,6}))?(Z|\+00(?::00)?)$/.exec(value); if (!match) throw Error(`Not a moment in UTC: ${value}`);
  return Date.parse(`${match[1]!.replace(' ', 'T')}Z`) * 1000 + Number((match[2] ?? '').padEnd(6, '0'));
}
/** A value of a column, or a parameter, of this type. */
export function typed(value: unknown, type: string): Value {
  if (value === null || value === undefined) return null;
  if (type === 'timestamptz') return { t: micros(value as string | Date) };
  if (type === 'jsonb') return json(typeof value === 'string' ? JSON.parse(value) : value);
  if (type === 'integer') return Number(value);
  if (type === 'boolean') return value === true || value === 'true';
  return type === 'uuid' ? String(value).toLowerCase() : String(value);
}

/** A Lean program of this directory that answers one line of JSON with one line of JSON, over the generated file. */
export class Program {
  private readonly child; private readonly waiting: ((line: string) => void)[] = [];
  protected constructor(readonly service: Service, build: string, file: string) {
    this.child = spawn('lean', ['--run', file], { cwd: build, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:${join(homedir(), '.elan/bin')}`, LEAN_PATH: build }, stdio: ['pipe', 'pipe', 'inherit'] });
    createInterface({ input: this.child.stdout }).on('line', line => this.waiting.shift()?.(line));
    this.child.on('exit', () => { for (const done of this.waiting.splice(0)) done('{"error":"Lean has stopped"}'); });
  }
  /** Checks `modules`, with the proofs they rest on, and starts `file` on them. */
  static async start(name: string, file = 'Replay.lean', modules = ['World', 'Numbered']): Promise<Replay> {
    const service = readService(root), build = join(root, 'node_modules/.cache', `platform-lean-${name}`);
    const numbered = `import Source\nnamespace Numbered\ndef statements : Array Platform.Stmt := #[${service.statements.found.map(item => `Platform.Source.${item.name}`).join(', ')}]\ndef programs : List (String × Platform.S) := [${[...service.lean.matchAll(/^def (\w+) : S :=/gm)].map(([, name]) => `("${name}", Platform.Source.${name})`).join(', ')}]\nend Numbered\n`;
    await check(root, { Source: service.lean, Numbered: numbered }, build, modules);
    copyFileSync(join(root, 'test/formal', file), join(build, file)); return new Replay(service, build, file);
  }
  async ask(question: object): Promise<unknown> {
    const line = await new Promise<string>(resolve => { this.waiting.push(resolve); this.child.stdin.write(`${JSON.stringify(question)}\n`); });
    const answer = JSON.parse(line) as { error?: string } | null; if (answer?.error) throw Error(answer.error); return answer;
  }
  stop(): void { this.child.kill(); }
}
export class Replay extends Program {
  /** What the model says of one statement: null when it cannot run. */
  alone(tables: Tables, first: Sent): Promise<Result | null> { return this.ask({ tables, first }) as Promise<Result | null>; }
  race(tables: Tables, first: Sent, second: Sent, end: 'commit' | 'rollback'): Promise<{ early: Result | null; late: Result | null } | null> { return this.ask({ tables, first, second, end }) as never; }

  /** What the tables hold, with every microsecond and every digit. */
  async dump(sql: Sql): Promise<Tables> {
    const parts = [...this.service.statements.schema.values()].map(table => {
      const exact = table.columns.filter(column => column.type === 'numeric').map(column => `, '${column.name}', t.${column.name}::text`).join('');
      return `SELECT '${table.name}' AS name, coalesce(json_agg(to_jsonb(t) || jsonb_build_object(${exact.slice(2)}) ORDER BY t.ctid), '[]')::text AS rows FROM ${table.name} t`;
    });
    const { rows } = await sql.query<{ name: string; rows: string }>(parts.join(' UNION ALL '));
    return Object.fromEntries(rows.map(({ name, rows }) => {
      const { columns } = this.service.statements.schema.get(name)!;
      return [name, (JSON.parse(rows) as Record<string, unknown>[]).map((row): Value => ({ o: columns.map(column => [column.name, typed(row[column.name], column.type)]) }))];
    }));
  }
}
