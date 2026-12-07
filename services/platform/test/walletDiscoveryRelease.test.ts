import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db.js';
import type { Job, Session } from '../src/types.js';
import { Store } from '../src/store.js';
import { Providers } from '../src/providers.js';
import { PushSender } from '../src/push.js';
import { Worker } from '../src/worker.js';
import type { Config } from '../src/config.js';
import { address, database, session } from './helpers.js';
import { currentSwap } from './fixtures/currentLedger.js';
import { released, walletConfig, walletRelease } from './walletRelease.js';

let db: Database; let store: Store; let current: Session; let job: Job; let since: string;
const checkpoint = `ledger-discovery:testnet:${address}`;
beforeAll(async () => { db = await database(); store = new Store(db, walletConfig()); current = await session(store); });
afterAll(async () => { await db.close(); });
beforeEach(async () => {
  await db.query('DELETE FROM platform_jobs'); await db.query('DELETE FROM platform_notifications'); await db.query('DELETE FROM platform_checkpoints');
  await store.setPreferences(current, { activity: true });
  job = (await store.lease('wallet-release-test', 10)).find(item => item.kind === 'poll_wallet')!;
  const floor = Math.floor(Date.now() / 1000) - 120;
  await db.query('UPDATE platform_preferences SET activity_enabled_at=to_timestamp($1) WHERE wallet_address=$2 AND network=$3', [floor, address, 'testnet']);
  await store.setCheckpoint(checkpoint, { since: (since = new Date(floor * 1000).toISOString()), afterRevision: '0', cursor: null });
});

function page() {
  const utime = Math.floor(Date.now() / 1000) - 10, timestamp = new Date().toISOString(), generation = '24f5b15f-f63f-444e-9652-bc72652ecc6b';
  return { network: 'testnet', account: address, since, throughRevision: '1', nextCursor: null,
    revisions: [{ revision: '1', generation, discoveredAt: timestamp, evidenceUtime: utime, event: currentSwap(address, utime, utime) }],
    coverage: { generation, publishedAt: timestamp, headObservedAt: timestamp, checkedAt: timestamp,
      snapshotComplete: true, historyComplete: true, decodingComplete: true, syncing: false, issues: [] } };
}
const worker = (config: Config, fetcher: typeof fetch) => new Worker(config, store, new Providers(db, config), new PushSender(config), fetcher);
const answer = (headers: Record<string, string> = {}) => vi.fn(async () => new Response(JSON.stringify(page()), { headers }));
async function untouched() {
  expect((await store.inbox(current, 10)).notifications).toHaveLength(0);
  expect(await store.checkpoint(checkpoint)).toMatchObject({ since, afterRevision: '0', cursor: null });
}

describe('wallet discovery runs the release check that DEX and governance reads run', () => {
  it('reads only from the configured release indexer, sends the release header and requires it back', async () => {
    const fetcher = answer();
    await worker(walletConfig(), released(fetcher)).pollWallet(job);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toMatch(new RegExp(`^${walletRelease.indexerUrl}/accounts/`));
    expect(new Headers(((fetcher.mock.calls[0] as unknown[])[1] as RequestInit).headers).get('x-tonswap-release')).toBe(walletRelease.manifestHash);
    expect((await store.inbox(current, 10)).notifications).toHaveLength(1);
  });

  it('refuses without a release binding for the network and its exact indexer, before any read', async () => {
    for (const config of [
      walletConfig({ dexRelease: undefined }),
      walletConfig({ dexRelease: { ...walletRelease, network: 'mainnet' } }),
      walletConfig({ indexerUrls: { testnet: 'https://other-indexer.example.test/api/indexer/v1' } }),
      walletConfig({ indexerUrls: {} }),
    ]) {
      const fetcher = answer({ 'x-tonswap-release': walletRelease.manifestHash });
      await expect(worker(config, fetcher).pollWallet(job)).rejects.toThrow('indexer_release_not_configured');
      expect(fetcher).not.toHaveBeenCalled();
    }
    await untouched();
  });

  it('refuses an answer from another release or without release identity', async () => {
    for (const headers of [{}, { 'x-tonswap-release': 'e'.repeat(64) }]) {
      await expect(worker(walletConfig(), answer(headers)).pollWallet(job)).rejects.toThrow('indexer_release_mismatch');
    }
    const conflict = vi.fn(async () => new Response(JSON.stringify({ code: 'release_mismatch' }), { status: 409, headers: { 'x-tonswap-release': 'e'.repeat(64) } }));
    await expect(worker(walletConfig(), conflict).pollWallet(job)).rejects.toThrow('indexer_release_mismatch');
    await untouched();
  });
});
