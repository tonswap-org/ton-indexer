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

let db: Database; let store: Store;
beforeEach(async () => { db = await database(); });
afterEach(async () => { await db.close(); });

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
async function until(done: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
}

describe('notification worker capacity', () => {
  it('carries as many wallets as its concurrency and job time allow, not four jobs a second', async () => {
    // 120 wallets were the ceiling: four leased jobs, then a one-second sleep, with polls due every 30 seconds.
    const wallets = 240; await due(wallets);
    const polled: string[] = []; let active = 0, most = 0;
    const subject = worker(4, async job => {
      most = Math.max(most, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--; if (job.kind === 'poll_wallet') polled.push(String(job.payload.walletAddress));
      return 30;
    });
    const started = Date.now(), running = subject.run();
    await until(() => polled.length === wallets, 25_000);
    const elapsed = Date.now() - started;
    subject.stop(); await running;
    expect(polled.length).toBe(wallets);
    expect(new Set(polled).size).toBe(wallets);
    expect(most).toBe(4);
    // Four jobs a second would need a minute for these. The whole round must fit well inside one 30-second poll interval.
    expect(elapsed).toBeLessThan(25_000);
    const rows = await db.query<{ state: string; count: string }>(`SELECT state,count(*) FROM platform_jobs WHERE kind='poll_wallet' GROUP BY state`);
    expect(rows.rows).toEqual([{ state: 'ready', count: expect.anything() }]);
  }, 40_000);

  it('runs overdue jobs in due order and skips none when more is due than it can carry', async () => {
    await due(12);
    const polled: string[] = [];
    const subject = worker(1, async job => { if (job.kind === 'poll_wallet') polled.push(String(job.payload.walletAddress)); return 3600; });
    const running = subject.run();
    await until(() => polled.length === 12, 15_000);
    subject.stop(); await running;
    expect(polled).toEqual(Array.from({ length: 12 }, (_, index) => wallet(index)));
  }, 30_000);

  it('waits between leases only when nothing is due, and stops without waiting out the pause', async () => {
    const subject = worker(4, async () => 3600);
    const lease = vi.spyOn(Store.prototype, 'lease');
    try {
      const running = subject.run();
      // Initialization schedules the retention and price scans; after them nothing is due.
      await new Promise(resolve => setTimeout(resolve, IDLE_POLL_MS * 2.5));
      const calls = lease.mock.calls.length;
      expect(calls).toBeGreaterThanOrEqual(2); expect(calls).toBeLessThanOrEqual(5);
      const stopping = Date.now(); subject.stop(); await running;
      expect(Date.now() - stopping).toBeLessThan(IDLE_POLL_MS / 2);
    } finally { lease.mockRestore(); }
  }, 20_000);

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
      await due(1);
      const lag = (await injectRelease(app, { url: '/v1/health' })).json().workerLagSeconds;
      expect(lag).toBeGreaterThanOrEqual(3590); expect(lag).toBeLessThanOrEqual(3610);
    } finally { await app.close(); }
  });
});
