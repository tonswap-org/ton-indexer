/** Records what a function of the service does, and lets Lean run the program that scripts/formal read from it: every answer
 * comes from the recording or from the real library, and the program must do the same and end the same. */
import { isAbsolute } from 'node:path';
import { Address, Cell, contractAddress, loadStateInit } from '@ton/core';
import { signVerify } from '@ton/crypto';
import { expect } from 'vitest';
import { alertAssetSchema } from '../../src/alertAssetSchema.js';
import type { Config } from '../../src/config.js';
import { constantEquals, decrypt, hash } from '../../src/crypto.js';
import type { Database, Sql } from '../../src/db.js';
import { governanceBinding } from '../../src/governanceObservations.js';
import { validateApplicationServerKey } from '../../src/push.js';
import { iso, priceRule, Store } from '../../src/store.js';
import { extractPublicKey, proofDigest } from '../../src/tonProof.js';
import { recording, type Event } from './recording.js';
import type { Replay } from './replay.js';

/** `db` with everything it is sent recorded. `fails` says which steps the database refuses. */
export function recorded(db: Database, fails: () => boolean): Database {
  const refuse = () => { if (fails()) throw Object.assign(Error('canceling statement due to statement timeout'), { code: '57014' }); };
  const statement = async (sql: Sql, text: string, values: unknown[] = []) => {
    const event: Event = { sql: text, values }; recording.events?.push(event);
    try { refuse(); const result = await sql.query(text, values); event.ok = { rows: result.rows }; return result; } catch (error) { event.error = error; throw error; }
  };
  const transaction = async <T>(fn: (sql: Sql) => Promise<T>): Promise<T> => {
    const { events } = recording; events?.push({ ctl: 'begin' });
    try {
      return await db.transaction(async sql => {
        const result = await fn({ query: (text, values) => statement(sql, text, values) as never });
        const event: Event = { ctl: 'commit' }; events?.push(event); try { refuse(); } catch (error) { event.error = error; throw error; } return result;
      });
    } catch (error) { events?.push({ ctl: 'rollback' }); throw error; }
  };
  return { transaction, query: (text, values) => transaction(sql => sql.query(text, values)) as never, close: () => db.close() };
}

type Wire = null | boolean | number | string | { [key: string]: unknown };
const plain = (value: object) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
/** An error as programs see it: the model keeps its class, codes and message. */
const failure = (error: unknown) => error instanceof Error ? Object.fromEntries([['name', error.constructor.name], ...['statusCode', 'code', 'message'].filter(key => key in error).map(key => [key, (error as never)[key]])]) : error;
/** The question of the model that this test does not know how to answer, as opposed to a library function that throws. */
class Unknown extends Error {}

export class Trace {
  private readonly held: unknown[] = [];
  constructor(private readonly lean: Replay, private readonly config: Config) {}
  private wire(value: unknown): Wire {
    if (value === undefined) return { u: 1 }; if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : { n: String(value) };
    if (typeof value === 'number') { if (Number.isNaN(value)) return { nan: 1 }; if (!Number.isInteger(value)) throw new Unknown(`No number ${value} in the model`); return value; }
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? { nan: 1 } : { t: value.getTime() * 1000 };
    if (Array.isArray(value)) return { l: value.map(item => this.wire(item)) }; if (value instanceof Error) return this.wire(failure(value));
    if (typeof value === 'function') throw new Unknown('A function in the model');
    const fields = (all: [string, unknown][]) => all.map(([key, item]) => [key, this.wire(item)]);
    if (plain(value as object)) return { o: fields(Object.entries(value as object)) };
    const b = this.held.push(value) - 1; if (Buffer.isBuffer(value)) return { b, size: value.length };
    return { b, o: fields(Object.entries(value as object).filter(([, item]) => ['number', 'bigint', 'string', 'boolean'].includes(typeof item) && !Number.isNaN(item) && (typeof item !== 'number' || Number.isInteger(item)))) };
  }
  private real(value: Wire): unknown {
    if (value === null || typeof value !== 'object') return value;
    if ('l' in value) return (value.l as Wire[]).map(item => this.real(item)); if ('o' in value) return Object.fromEntries((value.o as [string, Wire][]).map(([key, item]) => [key, this.real(item)]));
    return 'b' in value ? this.held[Number(value.b)] : 't' in value ? new Date(Number(value.t) / 1000) : 'n' in value ? BigInt(String(value.n)) : 'nan' in value ? NaN : undefined;
  }
  /** What a library function gives. The model writes an empty object as an empty list. */
  private library(name: string, value: unknown): unknown {
    if (name === 'length') return (value as string).length; const args = value as [never, never, never], [first, second, third] = args;
    const pattern = /^\/(.*)\/ test$/s.exec(name); if (pattern) return new RegExp(pattern[1]!).test(first);
    if (name.startsWith('.')) return (first as Record<string, (...rest: unknown[]) => unknown>)[name.slice(1)]!(...args.slice(1));
    const known: Record<string, () => unknown> = {
      'cat': () => `${first}${second}`, '|': () => BigInt(first) | BigInt(second), '&': () => BigInt(first) & BigInt(second), 'typeof': () => typeof first, 'Boolean': () => Boolean(first), 'Number': () => Number(first), 'BigInt': () => BigInt(first),
      'JSON.stringify': () => JSON.stringify(Array.isArray(first) && !(first as []).length ? {} : first), 'JSON.parse': () => JSON.parse(first), 'Object.keys': () => Object.keys(first), 'new Date': () => new Date(first), 'Date.parse': () => Date.parse(first),
      'Number.isFinite': () => Number.isFinite(first), 'Number.isSafeInteger': () => Number.isSafeInteger(first), 'Buffer.from': () => Buffer.from(first, second), 'Buffer.alloc': () => Buffer.alloc(first), 'Buffer.byteLength': () => Buffer.byteLength(first, second),
      'instanceof ApiError': () => (first as { name: string }).name === 'ApiError', isAbsolute: () => isAbsolute(first), record: () => first && typeof first === 'object' ? first : {}, hash: () => hash(first), constantEquals: () => constantEquals(first, second), iso: () => iso(first), decrypt: () => decrypt(first, second),
      extractPublicKey: () => extractPublicKey(first), signVerify: () => signVerify(first, second, third), proofDigest: () => proofDigest(first, second), 'Address.parse': () => Address.parse(first), 'Cell.fromBase64': () => Cell.fromBase64(first),
      loadStateInit: () => loadStateInit(first), contractAddress: () => contractAddress(first, second), governanceBinding: () => governanceBinding(first, second),
    };
    const found = known[name]; if (!found) throw new Unknown(`No library function ${name}`); return found();
  }
  /** Runs `name` on the recorded answers; gives the statements it sent. `store` is a database that has nothing but `row`. */
  async follow(name: string, env: Record<string, unknown>, events: Event[], clock: number, outcome: { ok?: unknown; error?: unknown }): Promise<{ statements: number[]; message: string | null }> {
    const { found } = this.lean.service.statements, notices = new Map<unknown, unknown>(); this.held.length = 0;
    // `notification` is private to store.ts, so the method that uses it gives what it makes of a row.
    for (const event of events) if ('sql' in event) for (const row of (event.ok as { rows: { category?: unknown }[] } | undefined)?.rows ?? []) if (row.category) notices.set(JSON.stringify(row), await new Store({ query: async () => ({ rows: [row] }) } as never, this.config).notification('', '', 'testnet'));
    const thrown = new Map<number, unknown>();
    for (;;) {
      let at = 0, faults = 0, broken = false; const statements: number[] = [], where = () => `${name}, step ${at} of ${JSON.stringify(events.map(event => 'sql' in event ? event.sql.slice(0, 60) : 'ctl' in event ? event.ctl : event.call))}`;
      const next = (): Event => { const event = events[at++]; if (!event) expect.fail(`${where()}: the program goes on`); return event!; }, got = (event: Event) => 'error' in event ? { error: this.wire(event.error) } : { ok: this.wire(event.ok) };
      const attempt = (run: () => unknown) => { try { return { ok: this.wire(run()) }; } catch (error) { if (error instanceof Unknown) throw error; return { error: this.wire(error) }; } };
      const act = (question: { sql?: number; ps?: Wire[]; ctl?: string; call?: string; a?: Wire }): object => {
        if (question.call === 'fault') { const error = thrown.get(faults++); return error === undefined ? { ok: null } : { error: this.wire(error) }; }
        if (question.ctl) { const event = next(); expect(event, where()).toMatchObject({ ctl: question.ctl }); return got(event); }
        if (question.sql !== undefined) {
          const event = next() as Event & { sql: string; values: unknown[] }; expect(found[question.sql]?.sql, where()).toBe(event.sql); expect(question.ps!.map(value => this.real(value)), where()).toEqual(event.values.map(value => typeof value === 'bigint' ? Number(value) : value));
          statements.push(question.sql); return got(event);
        }
        const args = this.real(question.a!) as [never, never, never, never];
        switch (question.call) {
          case 'Date.now': return { ok: clock };
          case 'parse': return attempt(() => args[0] && typeof args[0] === 'object' ? alertAssetSchema.parse(args[0]) : args[0]);
          case 'validateApplicationServerKey': return attempt(() => validateApplicationServerKey(args[0]));
          case 'priceRule': return attempt(() => priceRule(...args));
          case 'map': return attempt(() => (args[0] as (Parameters<typeof priceRule>[0] & { monitoring: null; category_enabled: boolean })[]).map(row => priceRule(row, row.monitoring, row.category_enabled, args[1])));
          case 'TextDecoder.decode': return attempt(() => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(args[0]));
          case 'bytes.fill': return { ok: null };
          // Without the function the program gets nothing, as `?.` does.
          case 'expected.resolvePublicKey': if (!events.length) return { ok: { u: 1 } };
          default: {
            const event = next() as Event & { call: string; args: unknown[] }; expect(question.call, where()).toBe(event.call);
            // The buffer is another one here: it gets the bytes that were read.
            if (event.call === 'fs.readSync') { const [fd, bytes, offset, length, position] = args as unknown as [number, Buffer, number, number, number], [of, read, ...rest] = event.args as [number, Buffer, ...number[]]; expect([fd, offset, length, position]).toEqual([of, ...rest]); read.copy(bytes, offset); }
            else expect(args, where()).toEqual(event.args);
            return got(event);
          }
        }
      };
      let line = await this.lean.ask({ run: name, env: this.wire(env) }) as { fn?: string; a?: Wire; done?: Wire; thrown?: Wire; stopped?: true };
      while (!('done' in line || 'thrown' in line || 'stopped' in line)) {
        let answer: unknown;
        // An expression that throws does so at the place the model asked about just before: the run starts again, and throws there.
        if (broken) answer = line.fn ? { u: 1 } : { error: null };
        else if (line.fn) {
          const args = this.real(line.a!) as unknown[];
          try { answer = this.wire(line.fn === 'notification' ? notices.get(JSON.stringify(args[0])) ?? (() => { throw new Unknown('A row that was not read'); })() : this.library(line.fn, args)); }
          catch (error) { if (error instanceof Unknown) throw error; thrown.set(faults - 1, error); broken = true; answer = { u: 1 }; }
        } else answer = act(line);
        line = await this.lean.ask(answer as object) as typeof line;
      }
      if (broken) continue;
      expect(at, `${where()}: the program stops early`).toBe(events.length);
      if ('error' in outcome) expect(this.real(line.thrown ?? { u: 1 }), where()).toEqual(failure(outcome.error)); else expect(line, where()).toHaveProperty('done');
      if (!('error' in outcome)) expect(this.real(line.done!), where()).toEqual(outcome.ok);
      return { statements, message: 'error' in outcome ? (failure(outcome.error) as { message: string }).message : null };
    }
  }
}
