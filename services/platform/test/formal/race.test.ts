import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workTimeout } from '../../vitest.config.js';
import { postgres, type Sql } from '../../src/db.js';
import { migrate } from '../../src/migrate.js';
import { kept, moment, object, open, random, sent, shown, World } from './cases.js';
import { Replay, type Tables, type Value } from './replay.js';

const native = process.env.PLATFORM_TEST_DATABASE_URL;
if (process.env.CI && !native) throw Error('The comparison under concurrency needs PLATFORM_TEST_DATABASE_URL in CI.');
describe.skipIf(!native)('two transactions on PostgreSQL', () => {
  let replay: Replay, clients: pg.Client[] = [], cleanup = async () => {};
  beforeAll(async () => {
    const url = new URL(native!), schema = `race_${randomUUID().replaceAll('-', '')}`;
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/tonswap_platform_test_')) throw Error('Only an owned disposable loopback database is allowed.');
    const admin = postgres(native!); await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set('options', `-csearch_path=${schema} -ctimezone=UTC`); const db = postgres(url.toString()); await migrate(db); await db.close();
    cleanup = async () => { replay?.stop(); await Promise.all(clients.map(client => client.end())); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); };
    clients = Array.from({ length: 3 }, () => new pg.Client({ connectionString: url.toString() })); await Promise.all(clients.map(client => client.connect()));
    replay = await Replay.start('race');
  }, workTimeout(15_000));
  afterAll(async () => { await cleanup(); });

  it('wait for each other, see and leave what the model says', async () => {
    const { found } = replay.service.statements, world = new World(replay, random(52)), sql = clients.map((client): Sql => ({ query: async (text, values) => client.query(text, values) as never }));
    const [first, second, observer] = sql as [Sql, Sql, Sql], pid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const table = (n: number) => /tbl := "(\w+)"/.exec(found[n]!.parsed.lean)?.[1], shared = ['challenges', 'sessions', 'preferences', 'subscriptions', 'price_rules', 'price_rule_monitoring', 'notifications', 'jobs'].map(name => `platform_${name}`);
    const all = found.map((_, n) => n).filter(n => shared.includes(table(n) ?? '')), writes = all.filter(n => found[n]!.parsed.kind !== 'select' || /lock := true/.test(found[n]!.parsed.lean));
    let raced = 0, waited = 0, changed = 0, tables: Tables = await replay.dump(observer); const waits = new Set<number>();
    for (let round = 0; round < 900; round++) {
      const n = world.pick(writes), m = world.pick(all.filter(item => table(item) === table(n)));
      for (let i = 0; i < 2; i++) await world.stir(observer, n).catch(() => {}); tables = await replay.dump(observer);
      // Both often mean the same rows: the second takes the values of the first where they fit.
      const mine = world.values(n, tables), yours = m === n && world.next() < 0.7 ? mine : world.values(m, tables), end = world.next() < 0.7 ? 'commit' as const : 'rollback' as const;
      const about = () => `${found[n]!.where} ${JSON.stringify(mine)} then ${end}, against ${found[m]!.where} ${JSON.stringify(yours)}`;
      await first.query('BEGIN'); await second.query('BEGIN'); const [now, later] = [await moment(first), await moment(second)], asked = await open(replay, n, observer);
      let chosen: Value[] = asked;
      try { const { rows } = await first.query<{ id: string }>(found[n]!.sql, mine); if (/SKIP LOCKED/.test(found[n]!.sql)) chosen = rows.map(row => row.id); } catch { await first.query('ROLLBACK'); await second.query('ROLLBACK'); continue; }
      const other = await open(replay, m, second); let done = false, rows: unknown[] = [], code: string | null = null, blocked = false;
      const work = second.query(found[m]!.sql, yours).then(result => { rows = result.rows; }, (error: { code?: string; message: string }) => { code = error.code ?? 'none'; if (!/^23/.test(code)) throw new Error(`${about()}: ${error.message}`); }).finally(() => { done = true; });
      while (!done && !blocked) blocked = (await observer.query<{ wait_event_type: string | null }>('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0]?.wait_event_type === 'Lock';
      if (!blocked) { await work; await second.query(code ? 'ROLLBACK' : 'COMMIT'); }
      await first.query(end === 'commit' ? 'COMMIT' : 'ROLLBACK'); await work; if (blocked) await second.query(code ? 'ROLLBACK' : 'COMMIT');
      const after = await replay.dump(observer), picked = /SKIP LOCKED/.test(found[m]!.sql) ? (rows as { id: string }[]).map(row => row.id) : other;
      const model = await replay.race(tables, sent(replay, n, mine, now, chosen), sent(replay, m, yours, later, picked), end); expect(model, about()).not.toBeNull();
      const said = blocked ? model!.late : model!.early; raced++; if (blocked) { waited++; waits.add(m); }
      if (code) { if (code === '23505') expect(said, about()).toBeNull(); continue; }
      // What the model does not allow must not have happened. PostgreSQL may wait where the model need not: a reference locks
      // the row it names, and an insert waits for an update that changes nothing. The statement then acts later, as it may in the model.
      expect(said, `${about()}, ${blocked ? 'after waiting' : 'without waiting'}`).not.toBeNull();
      if (blocked && model!.early) expect(found[m]!.sql, about()).toMatch(/DO NOTHING|INTO platform_(subscriptions|price_rule_monitoring)|DELETE FROM platform_(sessions|price_rules)|UPDATE platform_(sessions|price_rules)/);
      const clock = /clock_timestamp/.test(found[n]!.sql + found[m]!.sql), steady = (item: unknown) => { const text = shown(item, true); return clock ? text.replace(/"at (\d+)"/g, (whole, ms) => Math.abs(Number(ms) - later.clock / 1000) < 60_000 ? '"at the time"' : whole).replace(/"revision":"[^"]*"/g, '"revision":"at the time"') : text; };
      const list = (items: unknown[]) => items.map(steady).sort(), values = (items: Value[]) => list(items.map(object));
      if (found[m]!.parsed.rows) expect(values(said!.rows), about()).toEqual(list(rows)); else expect(rows, about()).toEqual([]);
      const left = kept(said!.tables); for (const name of shared) expect(values(left[name]!), `${about()} ${name}`).toEqual(values(after[name]!));
      if (JSON.stringify(after) !== JSON.stringify(tables)) changed++;
    }
    console.log(`${raced} races agree, ${waited} waited (${waits.size} statements), ${changed} changed rows`); expect(waited).toBeGreaterThan(30); expect(waits.size).toBeGreaterThan(10);
  }, workTimeout(60_000));
});
