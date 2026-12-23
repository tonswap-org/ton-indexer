import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgres, type Database, type Sql } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { Store } from '../src/store.js';
import type { Session } from '../src/types.js';
import { applicationServerKey, database, pushConfig, session } from './helpers.js';

const native = process.env.PLATFORM_TEST_DATABASE_URL;
let db: Database, store: Store, cleanup = async () => {};
beforeAll(async () => {
  if (native) {
    const url = new URL(native);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/tonswap_platform_test_')) throw Error('Only an owned disposable loopback database is allowed.');
    const admin = postgres(native), schema = `devices_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set('options', `-csearch_path=${schema}`);
    db = postgres(url.toString()); await migrate(db);
    cleanup = async () => { await db.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); };
  } else { db = await database(); cleanup = () => db.close(); }
  store = new Store(db, pushConfig());
});
afterAll(async () => { await cleanup(); });

const device = () => ({ applicationServerKey, endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
  keys: { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') } });
const active = async (owner: Session) => (await db.query<{ id: string }>(
  'SELECT id FROM platform_subscriptions WHERE session_id=$1 AND active', [owner.id])).rows;
/** The same store with each transaction held open after its last statement until `release`. */
function held() {
  const finished = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const transaction: Database['transaction'] = fn => db.transaction(async (sql: Sql) => {
    const result = await fn(sql); finished.resolve(); await release.promise; return result;
  });
  return { store: new Store({ ...db, transaction }, pushConfig()), finished: finished.promise, release: release.resolve };
}
/** Resolves once `work` waits for another transaction's lock, or has ended without waiting for one. */
async function waitsForLock(work: Promise<unknown>): Promise<boolean> {
  let ended = false; void work.then(() => { ended = true; }, () => { ended = true; });
  while (!ended) {
    const waiting = await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");
    if (waiting.rows.length) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

describe('devices of a session that ends', () => {
  it('refuses a registration that was authenticated before logout and arrives after it', async () => {
    const owner = await session(store);
    await store.logout(owner);
    await expect(store.saveSubscription(owner, device())).rejects.toMatchObject({ statusCode: 401, code: 'authentication_required' });
    expect(await active(owner)).toEqual([]);
  });
  it('refuses a registration on an expired session', async () => {
    const owner = await session(store);
    await db.query("UPDATE platform_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [owner.id]);
    await expect(store.saveSubscription(owner, device())).rejects.toMatchObject({ code: 'authentication_required' });
    expect(await active(owner)).toEqual([]);
  });
  it('keeps why and when a device was retired before the logout', async () => {
    const owner = await session(store), saved = await store.saveSubscription(owner, device());
    await store.retireSubscription(saved.id, 'provider_expired', owner);
    const retired = async () => (await db.query('SELECT retirement_reason,retired_at FROM platform_subscriptions WHERE id=$1', [saved.id])).rows[0];
    const before = await retired();
    await store.logout(owner);
    expect(before).toMatchObject({ retirement_reason: 'provider_expired' }); expect(await retired()).toEqual(before);
  });
  it.skipIf(!native)('retires a device whose registration has not committed when the logout runs', async () => {
    const owner = await session(store), slow = held();
    const registration = slow.store.saveSubscription(owner, device()); await slow.finished;
    const logout = store.logout(owner), waited = await waitsForLock(logout);
    slow.release(); await registration; await logout;
    expect(await store.session(owner.token)).toBeNull();
    expect(await active(owner)).toEqual([]);
    expect(waited).toBe(true);
  });
  it.skipIf(!native)('refuses a registration that runs while the logout has not committed', async () => {
    const owner = await session(store), slow = held();
    const logout = slow.store.logout(owner); await slow.finished;
    const registration = store.saveSubscription(owner, device()), outcome = registration.then(() => 'registered', error => error.code);
    await waitsForLock(registration);
    slow.release(); await logout;
    expect(await outcome).toBe('authentication_required');
    expect(await active(owner)).toEqual([]);
  });
});
