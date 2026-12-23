import { afterAll, beforeAll, expect, it } from 'vitest';
import { workTimeout } from '../../vitest.config.js';
import type { Database } from '../../src/db.js';
import { database } from '../helpers.js';
import { kept, moment, object, open, random, sent, shown, World } from './cases.js';
import { Replay, type Tables } from './replay.js';

let replay: Replay, db: Database;
beforeAll(async () => { [replay, db] = await Promise.all([Replay.start('sql'), database()]); }, workTimeout(15_000));
afterAll(async () => { replay?.stop(); await db?.close(); });

it('does with every statement what PostgreSQL does', async () => {
  const { found } = replay.service.statements, world = new World(replay, random(20261222)), hits = found.map(() => ({ ran: 0, did: 0 })); let refused = 0;
  await db.query("SET TIME ZONE 'UTC'"); let tables: Tables = await replay.dump(db);
  // The model answers while the database goes on; what it says is compared at the end.
  const compared: Promise<void>[] = [], step = async (n: number) => {
    if (world.next() < 0.6) { await db.transaction(sql => world.stir(sql, n)).catch(() => {}); tables = await replay.dump(db); }
    const { sql: statement, where, parsed } = found[n]!, values = world.values(n, tables), before = tables, about = () => `${where} ${JSON.stringify(values)}`;
    let at = { now: 0, clock: 0 }, asked: Awaited<ReturnType<typeof open>> = [], code: string | null = null, rows: unknown[] = [], after = 0;
    try {
      await db.transaction(async sql => { at = await moment(sql); asked = await open(replay, n, sql); rows = (await sql.query(statement, values)).rows; tables = await replay.dump(sql); after = (await moment(sql)).clock; });
    } catch (error) { code = String((error as { code?: unknown }).code); if (!/^23/.test(code)) throw new Error(`${about()}: ${(error as Error).message}`); }
    if (/SKIP LOCKED/.test(statement)) asked = (rows as { id: string }[]).map(row => row.id);
    const now = tables, answer = replay.alone(before, sent(replay, n, values, at, asked)); if (code) refused++; else { hits[n]!.ran++; if (rows.length || JSON.stringify(before) !== JSON.stringify(now)) hits[n]!.did++; }
    const comparison = answer.then(model => {
    // A row that breaks a CHECK or a reference is refused by PostgreSQL alone: in the model any statement may fail.
    if (code) { if (code === '23505') expect(model, about()).toBeNull(); return; }
    expect(model, about()).not.toBeNull();
    // The clock moves on within a statement, so what came from it is only known to lie between two readings.
    const clock = /clock_timestamp/.test(statement), steady = (text: string) => clock ? text.replace(/"at (\d+)"/g, (all, ms) => Number(ms) * 1000 >= at.now - 1_000_000 && Number(ms) * 1000 <= after ? '"at the time"' : all) : text;
    const exact = (value: unknown) => steady(clock ? shown(value, true) : JSON.stringify(value)), ordered = !/order := \[\]/.test(parsed.lean);
    const list = (items: string[]) => ordered ? items : items.sort();
    // Without RETURNING PostgreSQL gives no rows; scripts/formal/program.ts refuses a program that looks at them.
    expect(parsed.rows ? list(model!.rows.map(row => steady(shown(object(row), true)))) : [], about()).toEqual(list(rows.map(row => steady(shown(row, true)))));
    const left = kept(model!.tables);
    for (const name of Object.keys(now)) {
      const same = (items: unknown[]) => items.map(item => exact(clock ? object(item as never) : item)).sort();
      expect(same(left[name]!), `${about()} ${name}`).toEqual(same(now[name]!));
    }
    }); comparison.catch(() => {}); compared.push(comparison);
  };
  for (let round = 0; round < 20; round++) for (let n = 0; n < found.length; n++) await step(n);
  // Some need a rare state: they go on until each has run three times and once with an effect.
  const rare = () => found.map((_, n) => n).filter(n => hits[n]!.ran < 3 || !hits[n]!.did);
  for (let left = 600; left > 0 && rare().length; left--) await step(world.pick(rare()));
  for (const outcome of await Promise.allSettled(compared)) if (outcome.status === 'rejected') throw outcome.reason;
  console.log(`${hits.reduce((sum, item) => sum + item.ran, 0)} statements agree, ${refused} refused; fewest ${Math.min(...hits.map(item => item.ran))}`);
  expect(rare().map(n => `${found[n]!.where} ran ${hits[n]!.ran}, did ${hits[n]!.did}`)).toEqual([]);
}, workTimeout(60_000));
