/** Random statements of the service over a small world, where wallets, devices and keys meet often. */
import type { Sql } from '../../src/db.js';
import { micros, type Replay, type Sent, type Tables, typed, type Value } from './replay.js';

/** The same sequence for the same seed. */
export function random(seed: number): () => number { return () => { seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const HOUR = 3_600_000, repeat = (text: string, times: number) => text.repeat(times);
const UUIDS = ['a', 'b', 'c', 'd', 'e', 'f', '1', '2'].map(digit => `${repeat(digit, 8)}-0000-4000-8000-${repeat(digit, 12)}`), HASHES = ['1', '2', '3', '4', '5', '6', '7', '8'].map(digit => repeat(digit, 64)), PLAIN = ['x', 'y', 'z'];
const settings = [true, false].flatMap(activity => [true, false].map(walletProtocol => JSON.stringify({ activity, walletProtocol, priceAlerts: activity, governance: walletProtocol, language: 'en' })));
const POOLS: Record<string, unknown[]> = { wallet_address: [`0:${repeat('1', 64)}`, `0:${repeat('2', 64)}`], network: ['testnet', 'mainnet'], id: UUIDS, category: ['priceAlerts', 'activity', 'governance', 'walletProtocol'], state: ['ready', 'leased', 'done', 'failed'],
  direction: ['above', 'below'], asset_kind: ['ton'], asset_id: ['native', `0:${repeat('a', 64)}`], currency: ['T3'], quote_asset_id: [`0:${repeat('b', 64)}`], last_direction: ['up', 'down', 'inside'], source: ['tonswap-dex', null], outcome: ['observed', 'stale', 'unavailable'],
  issue: [null, 'late'], application_server_key: [repeat('k', 87), repeat('m', 87)], target_price: ['1.25', '300'], preferences: settings, source_event_id: PLAIN };
const TIMES = [-40 * 24, -20 * 24, -30, -1, 1, 30].map(hours => hours * HOUR);

export interface Parameter { type: string; column: string | null }
/** What each parameter of a statement is compared with or stored in. */
export function parameters(lean: string, sql: string): Parameter[] {
  const count = Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])));
  return Array.from({ length: count }, (_, i) => {
    const type = new RegExp(`\\(\\.par ${i} "(\\w+)"\\)`).exec(lean)?.[1] ?? 'text';
    return { type, column: (new RegExp(`\\("(\\w+)", \\(\\.par ${i} "`).exec(lean) ?? new RegExp(`\\(\\.col "\\w*" "(\\w+)"\\) \\(\\.par ${i} "`).exec(lean) ?? new RegExp(`\\(\\.par ${i} "\\w+"\\) \\(\\.col "\\w*" "(\\w+)"\\)`).exec(lean))?.[1] ?? null };
  });
}
export class World {
  readonly now = Date.now();
  constructor(readonly replay: Replay, readonly next: () => number) {}
  pick<T>(from: readonly T[]): T { return from[Math.floor(this.next() * from.length)]!; }
  private value({ type, column }: Parameter, fetchedAt: string): unknown {
    if (column === 'fetched_at' && type === 'timestamptz') return fetchedAt;
    if (column === 'evidence') return JSON.stringify({ fetchedAt, n: 1 });
    if (column === 'session_id' && this.next() < 0.4) return null;
    if (type === 'uuid') return this.pick(UUIDS);
    if (column && column in POOLS && !(column === 'id' && type === 'text')) return this.pick(POOLS[column]!);
    if (type === 'timestamptz') return this.next() < 0.15 ? null : new Date(this.now + this.pick(TIMES)).toISOString();
    if (type === 'integer') return this.pick([1, 2, 3, 30]);
    if (type === 'boolean') return this.next() < 0.5;
    if (type === 'numeric') return this.pick(['1.25', '300']);
    if (type === 'jsonb') return this.pick(['{"a":1}', '{"b":{"c":[1,2]},"aa":null}']);
    return column?.endsWith('_hash') || column === 'id' ? this.pick(HASHES) : this.pick(PLAIN);
  }
  /** Parameters for statement `n`: often those of a row that is there. */
  values(n: number, tables: Tables): unknown[] {
    const { sql, parsed } = this.replay.service.statements.found[n]!, table = /tbl := "(\w+)"/.exec(parsed.lean)?.[1], rows = table ? tables[table]! : [], fetchedAt = new Date(this.now - this.pick([1, 2]) * HOUR).toISOString();
    const row = rows.length && this.next() < (parsed.kind === 'insert' ? 0.4 : 0.7) ? new Map((this.pick(rows) as { o: [string, Value][] }).o) : null;
    return parameters(parsed.lean, sql).map(parameter => {
      const known = row && parameter.column && this.next() < 0.93 ? row.get(parameter.column) : undefined;
      if (known === undefined || known === null || parameter.column === 'evidence' || parameter.column === 'fetched_at') return this.value(parameter, fetchedAt);
      return plain(known, parameter.type);
    });
  }
  /** Adds a row to a table that the service keeps for its users. */
  private async stock(sql: Sql, wanted: string | undefined): Promise<void> {
    const kept = ['sessions', 'subscriptions', 'subscriptions', 'preferences', 'price_rules', 'price_rule_monitoring', 'jobs', 'source_events', 'notifications', 'challenges'];
    const table = this.replay.service.statements.schema.get(wanted && kept.includes(wanted) && this.next() < 0.5 ? `platform_${wanted}` : `platform_${this.pick(kept)}`)!, recent = new Date(this.now - HOUR).toISOString();
    const row = new Map<string, unknown>(table.columns.map(({ name, type }) => [name, /^(used|revoked|retired|read)_at$/.test(name) && this.next() < 0.7 ? null
      : name === 'expires_at' && this.next() < 0.7 ? new Date(this.now + 30 * HOUR).toISOString() : this.value({ type, column: name }, recent)]));
    if (table.name === 'platform_preferences') {
      const chosen = JSON.parse(String(row.get('preferences'))) as { activity: boolean; walletProtocol: boolean };
      row.set('activity_enabled_at', chosen.activity ? recent : null); row.set('wallet_protocol_enabled_at', chosen.walletProtocol ? recent : null);
    }
    if (row.get('outcome') === 'observed') { row.set('observed_at', recent); row.set('source', 'tonswap-dex'); row.set('issue', null); }
    const names = [...row.keys()]; await sql.query(`INSERT INTO ${table.name}(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT DO NOTHING`, [...row.values()]);
  }
  /** Changes some rows without the service: some are there already, time passes, and what fills up is emptied. */
  async stir(sql: Sql, n: number): Promise<void> {
    const wanted = /tbl := "platform_(\w+)"/.exec(this.replay.service.statements.found[n]!.parsed.lean)?.[1];
    if (this.next() < 0.6) return this.stock(sql, wanted);
    const free = [...this.replay.service.statements.schema.values()].filter(item => !item.name.startsWith('platform_historical') && item.name !== 'platform_migrations');
    const table = this.next() < 0.5 && free.find(item => item.name === `platform_${wanted}`) || this.pick(free);
    const times = table.columns.filter(column => column.type === 'timestamptz' && !column.name.endsWith('enabled_at')), one = `(SELECT ctid FROM ${table.name} ORDER BY random() LIMIT 1)`;
    if (this.next() < 0.75 && times.length) await sql.query(`UPDATE ${table.name} SET ${this.pick(times).name}=now()+make_interval(hours => $1) WHERE ctid=${one}`, [this.pick(TIMES) / HOUR]);
    else await sql.query(`DELETE FROM ${table.name} WHERE ctid=${one}`);
  }
}
/** The parameter a program would send for this value of a column. */
function plain(value: Value, type: string): unknown {
  if (value !== null && typeof value === 'object') return 't' in value ? `${new Date(Math.floor(value.t / 1000)).toISOString().slice(0, 19)}.${String(((value.t % 1_000_000) + 1_000_000) % 1_000_000).padStart(6, '0')}Z` : JSON.stringify(object(value));
  return type === 'text' ? String(value) : value;
}
export function object(value: Value): unknown {
  if (value === null || typeof value !== 'object') return value;
  return 'o' in value ? Object.fromEntries(value.o.map(([key, item]) => [key, object(item)])) : 'l' in value ? value.l.map(object) : 't' in value ? { t: value.t } : undefined;
}
/** The tables of the model without the monitoring of deleted rules: the database removes it with the rule, and in the model nothing can reach it. */
export function kept(tables: Tables): Tables {
  const rules = new Set(tables.platform_price_rules!.map(row => (object(row) as { id: string }).id));
  return { ...tables, platform_price_rule_monitoring: tables.platform_price_rule_monitoring!.filter(row => rules.has((object(row) as { rule_id: string }).rule_id)) };
}
export async function moment(sql: Sql): Promise<{ now: number; clock: number }> {
  const { rows } = await sql.query<{ now: string; clock: string }>("SELECT (now() AT TIME ZONE 'UTC')::text||'Z' AS now, (clock_timestamp() AT TIME ZONE 'UTC')::text||'Z' AS clock"); return { now: micros(rows[0]!.now), clock: micros(rows[0]!.clock) };
}
/** The statement as the model gets it. The rows for which a question that the model leaves open is true come from the database: those in the
 * other table of `NOT IN (SELECT ...)`, and those that `SKIP LOCKED LIMIT` chose. */
export function sent(replay: Replay, n: number, values: unknown[], at: { now: number; clock: number }, unknown: Value[] = []): Sent {
  const { sql, parsed } = replay.service.statements.found[n]!; return { n, ps: parameters(parsed.lean, sql).map(({ type }, i) => typed(values[i], type)), ...at, unknown };
}
export async function open(replay: Replay, n: number, sql: Sql): Promise<Value[]> {
  const other = /NOT IN \((SELECT [^)]*)\)/.exec(replay.service.statements.found[n]!.sql)?.[1]; if (!other) return [];
  return (await sql.query<Record<string, string>>(other)).rows.map(row => Object.values(row)[0]!);
}
/** A result as text to compare: moments to the millisecond, as the driver gives them. `loose` is for a driver that gives a count as a number. */
export function shown(value: unknown, loose: boolean): string {
  const show = (item: unknown): unknown => {
    if (item instanceof Date) return `at ${item.getTime()}`; if (item === undefined) return null;
    if (typeof item === 'number' || typeof item === 'bigint') return loose ? String(item) : item;
    if (item === null || typeof item !== 'object') return item;
    if ('t' in item && Object.keys(item).length === 1) return `at ${Math.floor(Number(item.t) / 1000)}`;
    return Array.isArray(item) ? item.map(show) : Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1).map(([key, part]) => [key, show(part)]));
  };
  return JSON.stringify(show(value));
}
