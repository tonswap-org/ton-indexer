import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postgres, type Database } from '../src/db.js';
import { Providers } from '../src/providers.js';
import { PushSender } from '../src/push.js';
import { Store } from '../src/store.js';
import { IDLE_POLL_MS, Worker } from '../src/worker.js';
import type { Job } from '../src/types.js';
import { createReleaseTestServer, injectRelease, apiConfig } from './releaseRequests.js';
import { config, database } from './helpers.js';
import { workTimeout } from '../vitest.config.js';

let db: Database; let store: Store;
beforeEach(async () => { db = await database(); });
afterEach(async () => { vi.restoreAllMocks(); await db.close(); });

const wallet = (index: number) => `0:${index.toString(16).padStart(64, '0')}`;
/** `count` wallet polls, each due `index` milliseconds apart so their due order is their index order. */
async function due(count: number) {
  for (let index = 0; index < count; index++)
    await db.query(`INSERT INTO platform_jobs(id,kind,dedupe_key,payload,available_at) VALUES($1,'poll_wallet',$2,$3,now()-interval '1 hour'+($4::int * interval '1 millisecond'))`,
      [randomUUID(), `wallet:testnet:${wallet(index)}`, JSON.stringify({ walletAddress: wallet(index), network: 'testnet' }), index]);
}
function worker(concurrency: number, handle: (job: Job) => Promise<number | undefined>) {
  const cfg = config({ workerConcurrency: concurrency }); store = new Store(db, cfg);
  const subject = new Worker(cfg, store, new Providers(db, cfg), new PushSender(cfg));
  vi.spyOn(subject, 'handle').mockImplementation(handle);
  return subject;
}
/** Records the worker's pauses, its waits of IDLE_POLL_MS between leases, and calls `onPause` with each one's
 * number once the worker is waiting in it. The verdicts below count pauses and leases instead of measuring elapsed
 * time, so they hold however slowly a loaded host runs the database. */
const hostSetTimeout = globalThis.setTimeout;
function pauses(onPause: (begun: number) => void = () => {}) {
  const started: { fired: boolean }[] = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== IDLE_POLL_MS) return hostSetTimeout(callback, ms, ...args);
    const pause = { fired: false }; started.push(pause);
    const timer = hostSetTimeout(() => { pause.fired = true; callback(...args); }, ms);
    const begun = started.length; queueMicrotask(() => onPause(begun));
    return timer;
  }) as typeof setTimeout);
  return { started, restore: () => spy.mockRestore() };
}
/** Counts steps, and resolves `all` at the `count`th. */
function counter(count: number) {
  let seen = 0, resolve!: () => void;
  const all = new Promise<void>(done => { resolve = done; });
  return { all, step() { if (++seen === count) resolve(); return seen; } };
}

describe('notification worker capacity', () => {
  it('carries as many wallets as its concurrency and job time allow, not four jobs a second', async () => {
    // 120 wallets were the ceiling: four leased jobs, then a one-second sleep, with polls due every 30 seconds.
    const wallets = 240; await due(wallets);
    const polled: string[] = []; let active = 0, most = 0, pausedBeforeLast = -1;
    const pause = pauses(), leased = counter(wallets), finished = counter(wallets);
    const subject = worker(4, async job => {
      if (job.kind === 'poll_wallet' && leased.step() === wallets) pausedBeforeLast = pause.started.length;
      most = Math.max(most, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--; if (job.kind === 'poll_wallet') { polled.push(String(job.payload.walletAddress)); finished.step(); }
      // Next due an hour on, not in the 30 s of a poll interval: on a host slow enough to take 30 s over this
      // round, the first wallets came due again and were counted twice.
      return 3600;
    });
    try {
      const running = subject.run();
      await finished.all;
      subject.stop(); await running;
    } finally { pause.restore(); }
    expect(polled.length).toBe(wallets);
    expect(new Set(polled).size).toBe(wallets);
    expect(most).toBe(4);
    // Four jobs and then a one-second pause would need a minute for these. The worker took the next due job the
    // moment a place was free: it did not pause once before the last wallet's poll began.
    expect(pausedBeforeLast).toBe(0);
    const rows = await db.query<{ state: string; count: string }>(`SELECT state,count(*) FROM platform_jobs WHERE kind='poll_wallet' GROUP BY state`);
    expect(rows.rows).toEqual([{ state: 'ready', count: expect.anything() }]);
    // 240 wallets' leases, jobs and reschedules: about 1.7 s of CPU.
  }, workTimeout(2_500));

  it('leases again at once when its jobs end during a slow lease, as on a loaded database', async () => {
    // The lease answers only after every job that was running when it was asked has ended, so places come free while
    // it runs. The worker waited a whole pause then, although the lease had filled every place it asked for.
    const wallets = 24; await due(wallets);
    let begun = 0, ended = 0, pausedBeforeLast = -1;
    const waiting: (() => void)[] = [], finish = Store.prototype.finish, lease = Store.prototype.lease;
    vi.spyOn(Store.prototype, 'finish').mockImplementation(async function (this: Store, ...args: Parameters<Store['finish']>) {
      await finish.apply(this, args); ended++; for (const wake of waiting.splice(0)) wake();
    });
    vi.spyOn(Store.prototype, 'lease').mockImplementation(async function (this: Store, ...args: Parameters<Store['lease']>) {
      const before = begun, jobs = await lease.apply(this, args);
      while (ended < before) await new Promise<void>(wake => waiting.push(wake));
      // The ended jobs leave the worker's places in the promise callbacks that follow their finish.
      await new Promise(resolve => setImmediate(resolve));
      return jobs;
    });
    const pause = pauses(), polled = counter(wallets);
    const subject = worker(4, async job => {
      begun++;
      if (job.kind === 'poll_wallet' && polled.step() === wallets) pausedBeforeLast = pause.started.length;
      await new Promise(resolve => setTimeout(resolve, 5));
      return 3600;
    });
    const running = subject.run();
    await polled.all;
    subject.stop(); await running;
    expect(pausedBeforeLast).toBe(0);
  });

  it('runs overdue jobs in due order and skips none when more is due than it can carry', async () => {
    await due(12);
    const polled: string[] = [], finished = counter(12);
    const subject = worker(1, async job => { if (job.kind === 'poll_wallet') { polled.push(String(job.payload.walletAddress)); finished.step(); } return 3600; });
    const running = subject.run();
    await finished.all;
    subject.stop(); await running;
    expect(polled).toEqual(Array.from({ length: 12 }, (_, index) => wallet(index)));
  });

  it('waits between leases only when nothing is due, and stops without waiting out the pause', async () => {
    const subject = worker(4, async () => 3600);
    const events: string[] = [], original = Store.prototype.lease;
    const leases = vi.spyOn(Store.prototype, 'lease').mockImplementation(async function (this: Store, ...args: Parameters<Store['lease']>) {
      const jobs = await original.apply(this, args);
      events.push(`lease ${jobs.length}`);
      return jobs;
    });
    // The worker is stopped while it waits in its third pause.
    const pause = pauses(begun => { events.push('pause'); if (begun === 3) subject.stop(); });
    try { await subject.run(); } finally { leases.mockRestore(); pause.restore(); }
    // Initialization schedules the retention and price scans; after them nothing is due. Each lease found fewer
    // jobs than the four places and was followed by one pause before the next lease (test one shows that a full
    // lease is not).
    expect(events.map(event => event.startsWith('lease') ? 'lease' : event)).toEqual(['lease', 'pause', 'lease', 'pause', 'lease', 'pause']);
    expect(events.filter(event => event.startsWith('lease')).every(event => Number(event.slice(6)) < 4)).toBe(true);
    // The first two pauses ran their course; stopped during the third, the worker ended without waiting it out.
    expect(pause.started.map(row => row.fired)).toEqual([true, true, false]);
  });

  it('gives every job a connection of its own beside the API', () => {
    const sizes: number[] = [];
    vi.spyOn(pg, 'Pool').mockImplementation(class { constructor(options: pg.PoolConfig) { sizes.push(options.max!); return new EventEmitter(); } } as unknown as typeof pg.Pool);
    try { postgres('postgresql://scripted'); postgres('postgresql://scripted', 16); postgres('postgresql://scripted', 0); }
    finally { vi.restoreAllMocks(); }
    expect(sizes).toEqual([12, 24, 8]);
  });

  it('reports in health how long the oldest due job has waited', async () => {
    const app = await createReleaseTestServer(apiConfig(), db, { logger: false });
    try {
      expect((await injectRelease(app, { url: '/v1/health' })).json()).toMatchObject({ status: 'ok', workerLagSeconds: 0 });
      const before = Date.now();
      await due(1);
      const lag = (await injectRelease(app, { url: '/v1/health' })).json().workerLagSeconds;
      // Due an hour before it was written; the host's speed adds only the time between that write and the reply.
      expect(lag).toBeGreaterThanOrEqual(3599); expect(lag).toBeLessThanOrEqual(3601 + (Date.now() - before) / 1_000);
    } finally { await app.close(); }
  });
});
