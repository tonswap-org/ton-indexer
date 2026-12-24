import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workTimeout } from '../../vitest.config.js';
import { postgres, type Sql } from '../../src/db.js';
import { migrate } from '../../src/migrate.js';
import { moment, object, open, random, sent, shown, World } from './cases.js';
import { Replay, type Tables, type Value } from './replay.js';

const native = process.env.PLATFORM_TEST_DATABASE_URL;
if (process.env.CI && !native) throw Error('The comparison under concurrency needs PLATFORM_TEST_DATABASE_URL in CI.');
describe.skipIf(!native)('two transactions on PostgreSQL', () => {
  let replay: Replay, clients: pg.Client[] = [], cleanup = async () => {}, found: Replay['service']['statements']['found'], first: Sql, second: Sql, observer: Sql, pid: number;
  const shared = ['challenges', 'sessions', 'preferences', 'subscriptions', 'price_rules', 'price_rule_monitoring', 'notifications', 'jobs'].map(name => `platform_${name}`);
  const table = (n: number) => /tbl := "(\w+)"/.exec(found[n]!.parsed.lean)?.[1];
  beforeAll(async () => {
    const url = new URL(native!), schema = `race_${randomUUID().replaceAll('-', '')}`;
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/tonswap_platform_test_')) throw Error('Only an owned disposable loopback database is allowed.');
    const admin = postgres(native!); await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set('options', `-csearch_path=${schema} -ctimezone=UTC`); const db = postgres(url.toString()); await migrate(db); await db.close();
    cleanup = async () => { replay?.stop(); await Promise.all(clients.map(client => client.end())); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); };
    clients = Array.from({ length: 3 }, () => new pg.Client({ connectionString: url.toString() })); await Promise.all(clients.map(client => client.connect()));
    replay = await Replay.start('race'); ({ found } = replay.service.statements);
    [first, second, observer] = clients.map((client): Sql => ({ query: async (text, values) => client.query(text, values) as never })) as [Sql, Sql, Sql];
    pid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  }, workTimeout(15_000));
  afterAll(async () => { await cleanup(); });

  /** Sends `n` and then `m` in two transactions, ends the first and compares what both did with the model. */
  const race = async (n: number, m: number, mine: unknown[], yours: unknown[], end: 'commit' | 'rollback', tables: Tables): Promise<{ waited: boolean; changed: boolean } | null> => {
    const about = () => `${found[n]!.where} ${JSON.stringify(mine)} then ${end}, against ${found[m]!.where} ${JSON.stringify(yours)}`;
    await first.query('BEGIN'); await second.query('BEGIN'); const [now, later] = [await moment(first), await moment(second)], asked = await open(replay, n, observer);
    let chosen: Value[] = asked;
    try { const { rows } = await first.query<{ id: string }>(found[n]!.sql, mine); if (/SKIP LOCKED/.test(found[n]!.sql)) chosen = rows.map(row => row.id); } catch { await first.query('ROLLBACK'); await second.query('ROLLBACK'); return null; }
    const other = await open(replay, m, second); let done = false, rows: unknown[] = [], code: string | null = null, blocked = false;
    const work = second.query(found[m]!.sql, yours).then(result => { rows = result.rows; }, (error: { code?: string; message: string }) => { code = error.code ?? 'none'; if (!/^23/.test(code)) throw new Error(`${about()}: ${error.message}`); }).finally(() => { done = true; });
    while (!done && !blocked) blocked = (await observer.query<{ wait_event_type: string | null }>('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0]?.wait_event_type === 'Lock';
    if (!blocked) { await work; await second.query(code ? 'ROLLBACK' : 'COMMIT'); }
    await first.query(end === 'commit' ? 'COMMIT' : 'ROLLBACK'); await work; if (blocked) await second.query(code ? 'ROLLBACK' : 'COMMIT');
    const after = await replay.dump(observer), picked = /SKIP LOCKED/.test(found[m]!.sql) ? (rows as { id: string }[]).map(row => row.id) : other;
    const model = await replay.race(tables, sent(replay, n, mine, now, chosen), sent(replay, m, yours, later, picked), end); expect(model, about()).not.toBeNull();
    const said = blocked ? model!.late : model!.early;
    if (code) { if (code === '23505') expect(said, about()).toBeNull(); return { waited: blocked, changed: false }; }
    // What the model does not allow must not have happened. PostgreSQL may wait where the model need not: a reference locks
    // the row it names, and an insert waits for an update that changes nothing. The statement then acts later, as it may in the model.
    expect(said, `${about()}, ${blocked ? 'after waiting' : 'without waiting'}`).not.toBeNull();
    if (blocked && model!.early) expect(found[m]!.sql, about()).toMatch(/DO NOTHING|INTO platform_(subscriptions|price_rule_monitoring)|DELETE FROM platform_(sessions|price_rules)|UPDATE platform_(sessions|price_rules)/);
    const clock = /clock_timestamp/.test(found[n]!.sql + found[m]!.sql), steady = (item: unknown) => { const text = shown(item, true); return clock ? text.replace(/"at (\d+)"/g, (whole, ms) => Math.abs(Number(ms) - later.clock / 1000) < 60_000 ? '"at the time"' : whole).replace(/"revision":"[^"]*"/g, '"revision":"at the time"') : text; };
    const list = (items: unknown[]) => items.map(steady).sort(), values = (items: Value[]) => list(items.map(object));
    if (found[m]!.parsed.rows) expect(values(said!.rows), about()).toEqual(list(rows)); else expect(rows, about()).toEqual([]);
    const left = said!.tables; for (const name of shared) expect(values(left[name]!), `${about()} ${name}`).toEqual(values(after[name]!));
    return { waited: blocked, changed: JSON.stringify(after) !== JSON.stringify(tables) };
  };

  it('take the monitoring of a price rule with the rule, also when a new rule gets its identifier', async () => {
    const the = (start: string) => { const n = found.findIndex(item => item.sql.trim().startsWith(start)); expect(n, start).toBeGreaterThanOrEqual(0); return n; };
    const remove = the('DELETE FROM platform_price_rules'), save = the('INSERT INTO platform_price_rules('), watch = the('INSERT INTO platform_price_rule_monitoring(');
    const id = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa', wallet = `0:${'1'.repeat(64)}`, at = new Date().toISOString();
    const gone = [id, wallet, 'mainnet'], saved = [id, wallet, 'mainnet', 'ton', 'native', true, '300', 'above', 'T3', `0:${'b'.repeat(64)}`, '2'.repeat(64)], watched = [id, 'x', at, at, null, null, 'unavailable', 'late'];
    const outcomes: unknown[] = [];
    for (const [n, m, mine, yours] of [[remove, save, gone, saved], [watch, remove, watched, gone], [remove, watch, gone, watched]] as const) for (const end of ['commit', 'rollback'] as const) {
      await observer.query('DELETE FROM platform_price_rules'); await observer.query(found[save]!.sql, saved); if (n !== watch) await observer.query(found[watch]!.sql, watched);
      const outcome = await race(n, m, [...mine], [...yours], end, await replay.dump(observer));
      const { rows } = await observer.query<{ rules: number; watched: number }>('SELECT (SELECT count(*)::int FROM platform_price_rules) AS rules,(SELECT count(*)::int FROM platform_price_rule_monitoring) AS watched');
      outcomes.push([end, outcome!.waited, rows[0]!.rules, rows[0]!.watched]);
    }
    await observer.query('DELETE FROM platform_price_rules');
    expect(outcomes).toEqual([['commit', true, 1, 0], ['rollback', true, 1, 1], ['commit', true, 0, 0], ['rollback', true, 0, 0], ['commit', true, 0, 0], ['rollback', true, 1, 1]]);
  }, workTimeout(10_000));

  it('wait for each other, see and leave what the model says', async () => {
    const world = new World(replay, random(52));
    // A table whose rows go with those of another races with that one too.
    const tied = (a: number, b: number) => replay.service.statements.schema.get(table(a)!)!.follows.some(([to]) => to === table(b));
    const all = found.map((_, n) => n).filter(n => shared.includes(table(n) ?? '')), writes = all.filter(n => found[n]!.parsed.kind !== 'select' || /lock := true/.test(found[n]!.parsed.lean));
    let raced = 0, waited = 0, changed = 0, tables: Tables = await replay.dump(observer); const waits = new Set<number>();
    for (let round = 0; round < 900; round++) {
      const n = world.pick(writes), m = world.pick(all.filter(item => table(item) === table(n) || tied(item, n) || tied(n, item)));
      for (let i = 0; i < 2; i++) await world.stir(observer, n).catch(() => {}); tables = await replay.dump(observer);
      // Both often mean the same rows: the second takes the values of the first where they fit.
      const mine = world.values(n, tables), yours = m === n && world.next() < 0.7 ? mine : world.values(m, tables), end = world.next() < 0.7 ? 'commit' as const : 'rollback' as const;
      const outcome = await race(n, m, mine, yours, end, tables); if (!outcome) continue;
      raced++; if (outcome.waited) { waited++; waits.add(m); } if (outcome.changed) changed++;
    }
    console.log(`${raced} races agree, ${waited} waited (${waits.size} statements), ${changed} changed rows`); expect(waited).toBeGreaterThan(30); expect(waits.size).toBeGreaterThan(10);
  }, workTimeout(60_000));
});
