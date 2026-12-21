import { Address } from "@ton/core";
import { AsyncLocalStorage } from 'node:async_hooks';
import { decodeBindings } from './publication';
import { discoveryPage, publishDiscoveries } from './discovery';
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Network } from "../models";
import type { RawTransaction } from "../data/dataSource";
import { canonicalLedgerAddress, canonicalLedgerHash } from "./normalize";
import type {
  LedgerEvent,
  LedgerProjection,
  LedgerProjectionScope,
  LedgerPage,
  LedgerQuery,
  LedgerRelatedAccount,
  LedgerDiscoveryQuery,
} from "./types";

export interface LedgerSqlClient {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
  release?(destroy?: boolean): void;
}
export interface LedgerSqlPool extends LedgerSqlClient {
  connect(): Promise<LedgerSqlClient>;
  end(): Promise<void>;
}
/** Instrument only the current owner cycle; concurrent cycles remain separate. */
export const ledgerCycleIo = new AsyncLocalStorage<{ sourceMs: number; databaseMs: number }>();
const timedPools = new WeakMap<LedgerSqlPool, LedgerSqlPool>();
// A session advisory lock and the SQL it authorizes must live on the same
// PostgreSQL backend. A disconnected session cannot commit a subsequent write.
const accountLocks = new AsyncLocalStorage<AccountLockScope>();
class AccountLockBackend {
  private readonly keys = new Set<string>();
  private tail = Promise.resolve();
  discarded = false;
  constructor(readonly schema: string, private readonly owner: LedgerSqlClient) {}

  // Each borrower gets a whole SQL turn, including COMMIT or ROLLBACK.
  async connect(): Promise<LedgerSqlClient> {
    const previous = this.tail;
    let done!: () => void;
    this.tail = new Promise<void>(resolve => { done = resolve; });
    await previous;
    if (this.discarded) {
      done();
      return markDatabaseFailure(new Error('Ledger lock session is unavailable'));
    }
    let released = false;
    return {
      query: async (sql, params) => {
        if (released) return markDatabaseFailure(new Error('Ledger lock session is unavailable'));
        return this.owner.query(sql, params);
      },
      release: destroy => {
        if (destroy) this.discarded = true;
        released = true;
        done();
      },
    };
  }

  async tryLock(key: string) {
    const client = await this.connect();
    try {
      // PostgreSQL session locks are reentrant. Siblings sharing this backend
      // must compete for the key on the same SQL turn as the acquisition.
      if (this.keys.has(key)) return false;
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
      if (rows[0]?.locked !== true) return false;
      this.keys.add(key);
      return true;
    } catch (error) {
      // The server may have taken the lock before its reply was lost.
      try { await unlock(client, key); } catch { this.discarded = true; }
      throw error;
    } finally { client.release!(); }
  }

  async unlock(key: string) {
    const client = await this.connect();
    try {
      await unlock(client, key);
      this.keys.delete(key);
    } catch (error) {
      this.discarded = true;
      throw error;
    } finally { client.release!(); }
  }
}

class AccountLockScope {
  private accepting = true;
  private readonly children = new Set<Promise<boolean>>();
  constructor(readonly pool: LedgerSqlPool, readonly backend: AccountLockBackend, readonly parent?: AccountLockScope) {}

  async connect() {
    if (!this.accepting) return markDatabaseFailure(new Error('Ledger lock session is unavailable'));
    return this.backend.connect();
  }
  async query(sql: string, params?: any[]) {
    const client = await this.connect();
    try { return await client.query(sql, params); } finally { client.release!(); }
  }

  async child(work: () => Promise<boolean>) {
    if (!this.accepting) return markDatabaseFailure(new Error('Ledger lock session is unavailable'));
    const pending = work();
    this.children.add(pending);
    try { return await pending; } finally { this.children.delete(pending); }
  }

  async close() {
    this.accepting = false;
    // Promise.all may reject early while a sibling is still in a chain read.
    // Finish those scopes before unlocking this account or returning its backend.
    await Promise.allSettled(this.children);
  }
}
function activeAccountLock(pool: LedgerSqlPool) {
  const identity = timedPools.get(pool) ?? pool;
  for (let lock = accountLocks.getStore(); lock; lock = lock.parent) {
    if (lock.pool === identity) return lock;
  }
}
// Keep pg's original error and fields, including uncoded pool timeouts.
const databaseFailures = new WeakSet<object>();
function markDatabaseFailure(error: unknown): never {
  if (error !== null && typeof error === 'object') databaseFailures.add(error);
  throw error;
}
function timedPool(pool: LedgerSqlPool): LedgerSqlPool {
  const existing = timedPools.get(pool); if (existing) return existing;
  const query = (client: LedgerSqlClient) => async (sql: string, params?: any[]) => {
    const context = ledgerCycleIo.getStore(), started = performance.now();
    try { return await client.query(sql, params); }
    catch (error) { markDatabaseFailure(error); }
    finally { if (context) context.databaseMs += performance.now() - started; }
  };
  const directQuery = query(pool);
  const result: LedgerSqlPool = { query: (sql, params) => activeAccountLock(result)?.query(sql, params) ?? directQuery(sql, params),
    end: () => pool.end(), connect: async () => {
    const lock = activeAccountLock(result);
    if (lock) return lock.connect();
    const client = await pool.connect().catch(markDatabaseFailure);
    return { query: query(client), release: destroy => client.release?.(destroy) };
  } };
  timedPools.set(pool, result); timedPools.set(result, result); return result;
}

/** The ledger database itself failed: a PostgreSQL error carries a five-character SQLSTATE. A Node system error (a
 * socket or file failure, normally the chain source's) carries an errno name, and some have the same shape (EPIPE,
 * EPERM, EBADF, E2BIG); every errno name begins with E and no SQLSTATE class does (PostgreSQL errcodes: 00-58, F0,
 * HV, P0, XX). */
export function isLedgerStorageError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (databaseFailures.has(error) ||
    ('code' in error && /^[0-9A-DF-Z][0-9A-Z]{4}$/.test(String(error.code))));
}

/** Runs `work` on one pooled connection and always gives the connection back. `cleanup` runs after `work` (the
 * ROLLBACK of a failed transaction, an advisory unlock). When it fails, the session's state is unknown (a transaction
 * left open, a lock still held), so the connection is destroyed instead of reused. The first failure is the one
 * thrown: a lost connection's failing cleanup never replaces the error that ended the work. */
async function onLedgerConnection<T>(pool: LedgerSqlPool, work: (client: LedgerSqlClient) => Promise<T>,
  cleanup: (client: LedgerSqlClient, failed: boolean) => Promise<void | 'discard'>): Promise<T> {
  // Market publication shares the ledger's physical worker pool, including
  // when its store was constructed with the underlying pool directly.
  const client = await (timedPools.get(pool) ?? pool).connect();
  let outcome: { failed: false; value: T } | { failed: true; error: unknown };
  try { outcome = { failed: false, value: await work(client) }; }
  catch (error) { outcome = { failed: true, error }; }
  let destroy = false;
  try { destroy = await cleanup(client, outcome.failed) === 'discard'; }
  catch (error) { destroy = true; if (!outcome.failed) outcome = { failed: true, error }; }
  finally { client.release?.(destroy); }
  // Narrowed by the property, not by the boolean tag: the web's paired type check compiles this file without strict
  // null checks, where a boolean literal does not discriminate the union.
  if (!('value' in outcome)) throw outcome.error;
  return outcome.value;
}

/** One transaction on its own connection: COMMIT after `work`, ROLLBACK after any failure (of BEGIN, `work` or
 * COMMIT), with `onLedgerConnection`'s guarantees. Every transaction of the ledger, order and replay stores runs here. */
export function ledgerTransaction<T>(pool: LedgerSqlPool, work: (client: LedgerSqlClient) => Promise<T>,
  begin: 'BEGIN' | 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' = 'BEGIN'): Promise<T> {
  return onLedgerConnection(pool, async client => {
    await client.query(begin);
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  }, async (client, failed) => { if (failed) await client.query('ROLLBACK'); });
}

async function unlock(client: LedgerSqlClient, key: string) {
  const { rows } = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
  if (rows[0]?.pg_advisory_unlock !== true) markDatabaseFailure(new Error('Ledger advisory unlock was not confirmed'));
}

export function withLedgerSchemaLock<T>(pool: LedgerSqlPool, work: (client: LedgerSqlClient) => Promise<T>) {
  return onLedgerConnection(pool, async client => {
    await client.query("SELECT pg_advisory_lock(hashtextextended('tonswap:ledger:schema',0))");
    return work(client);
  }, client => unlock(client, 'tonswap:ledger:schema'));
}

type Cursor = {
  generation: string;
  network: Network;
  account: string;
  lt: string;
  hash: string;
  eventId?: string;
  from: number | null;
  to: number | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validProjectionScope(
  value: unknown,
  owner?: string,
): value is LedgerProjectionScope {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const scope = value as LedgerProjectionScope;
    if (Object.keys(scope).sort().join(",") !== "kind,owner,physicalAccounts" ||
      scope.kind !== "owner" || typeof scope.owner !== "string" ||
      canonicalLedgerAddress(scope.owner) !== scope.owner ||
      (owner !== undefined && scope.owner !== owner) ||
      !Array.isArray(scope.physicalAccounts) || !scope.physicalAccounts.length) return false;
    return scope.physicalAccounts.includes(scope.owner) && scope.physicalAccounts.every((account, index) =>
      typeof account === "string" && canonicalLedgerAddress(account) === account &&
      (index === 0 || scope.physicalAccounts[index - 1] < account));
  } catch { return false; }
}

function assertProjection(projection: LedgerProjection, network?: Network, owner?: string) {
  if (!projection || typeof projection !== "object" || Array.isArray(projection) ||
    Object.keys(projection).sort().join(",") !== "events,projectionScope" ||
    !Array.isArray(projection.events) || !validProjectionScope(projection.projectionScope, owner))
    throw new Error("Invalid ledger projection scope");
  if (projection.events.some(event => !event || event.account !== projection.projectionScope.owner ||
    !["mainnet", "testnet", "localnet"].includes(event.network) ||
    (network !== undefined && event.network !== network)))
    throw new Error("Ledger projection event owner or network mismatch");
}

export function projectionFingerprint(
  projection: LedgerProjection,
  related: LedgerRelatedAccount[],
  issues: string[],
) {
  assertProjection(projection);
  const stable = (value: any): any =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, stable(value[key])]),
          )
        : value;
  // A successful identical getter recheck advances checkedAt without copying the
  // full ledger merely because its observation timestamp changed.
  const fingerprintEvents = structuredClone(projection.events);
  for (const event of fingerprintEvents) {
    for (const movement of event.movements)
      if (movement.evidence.getter) movement.evidence.getter.observedAt = "";
  }
  const snapshot = {
    decoder: "exact-ledger-v21",
    projectionScope: projection.projectionScope,
    events: [...fingerprintEvents].sort((a, b) => a.id.localeCompare(b.id)),
    related: related
      .map(({ account, role, historyComplete }) => ({ account, role, historyComplete }))
      .sort((a, b) => a.account.localeCompare(b.account)),
    issues: issues.filter(issue => issue !== "related_account_refresh_pending").sort(),
  };
  return createHash("sha256")
    .update(JSON.stringify(stable(snapshot)))
    .digest("hex");
}

export type OwnerCheckRecord = {
  checkedAt: string;
  boundary: { seqno: number; utime: number };
  headVector: Array<{ account: string; headLt: string | null; headHash: string | null }>;
  pendingAccounts: string[];
  bindings: Record<string, boolean>;
  unresolved: boolean;
  errorCode: string | null;
};

export class LedgerCursorError extends Error {}

/** A watch asks for background refresh of one owner. It stays live this long
 * after the latest request for that owner; capacity, sweeps and retries all
 * follow this one window. */
/** The release namespace holds tables this build did not create. Terminal: the operator sets the schema aside or
 * drops it (docs/ops/ROLLOUT.md); a reconnect cannot repair it. */
export const LEDGER_SCHEMA_MISMATCH = 'Durable ledger catalog differs from the canonical SQL schema';
export const LEDGER_SCHEMA_ACTION = 'This release has no schema migration. Stop the indexer, set this schema aside (ALTER SCHEMA ... RENAME TO ...) '
  + 'or drop it, and start again: the ledger is read again from the chain. See docs/ops/ROLLOUT.md.';
/** undefined_column, undefined_table, datatype_mismatch, check_violation. */
const EARLIER_SCHEMA_CODES = new Set(['42703', '42P01', '42804', '23514']);
export const LEDGER_WATCH_TTL_SECONDS = 15 * 60;
/** A superseded run stays this long, so a reader paging through it keeps its pinned pages. */
export const LEDGER_RUN_RETENTION_SECONDS = 60 * 60;
const RUN_PRUNE_BATCH = 50;
const WATCH_EXPIRY_BATCH = 1000;
const WATCH_LIVE = 'requested_at >= now() - make_interval(secs => $3)';
// The outer predicate repeats the selection so a watch renewed after the batch
// was chosen is re-checked under its row lock and kept.
const EXPIRE_WATCHES = `DELETE FROM ledger_watch_accounts WHERE network=$1 AND requested_at < now() - make_interval(secs => $2)
  AND account IN (SELECT account FROM ledger_watch_accounts WHERE network=$1 AND requested_at < now() - make_interval(secs => $2)
    ORDER BY requested_at LIMIT $3)`;

export class PostgresLedgerStore {
  readonly pool: LedgerSqlPool;
  constructor(pool: LedgerSqlPool) { this.pool = timedPool(pool); }

  /** Brief admission transaction: contention waits, capacity alone returns false.
   * Capacity counts live watches only, so it bounds concurrent work and never
   * fills up for good. A watch that lapsed is admitted again like a new one.
   * A client (other than the service's own, the empty client) holds at most
   * `perClient` live watches: beyond it the client gives up the watches it asked
   * for longest ago, and a watch no other client still asks for goes with them.
   * It never takes a place from another client. */
  async admitWatch(network: Network, account: string, maximum: number, client = '', perClient = Number.MAX_SAFE_INTEGER) {
    return ledgerTransaction(this.pool, async client_ => {
      const schema = (await client_.query('SELECT current_schema() AS schema')).rows[0]?.schema;
      if (typeof schema !== 'string' || !schema) throw new Error('ledger_schema_unavailable');
      await client_.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`ledger:${schema}:${network}:watch-admission`]);
      await client_.query(EXPIRE_WATCHES, [network, LEDGER_WATCH_TTL_SECONDS, WATCH_EXPIRY_BATCH]);
      if (client !== '') {
        const own = (await client_.query(`SELECT c.account FROM ledger_watch_clients c JOIN ledger_watch_accounts w ON w.network=c.network AND w.account=c.account
          WHERE c.network=$1 AND c.client=$2 AND c.account<>$3 AND w.requested_at >= now() - make_interval(secs => $4)
          ORDER BY c.requested_at, c.account`, [network, client, account, LEDGER_WATCH_TTL_SECONDS])).rows.map(row => row.account as string);
        const released = own.slice(0, Math.max(0, own.length - perClient + 1));
        if (released.length) {
          await client_.query('DELETE FROM ledger_watch_clients WHERE network=$1 AND client=$2 AND account=ANY($3::text[])', [network, client, released]);
          await client_.query(`DELETE FROM ledger_watch_accounts w WHERE w.network=$1 AND w.account=ANY($2::text[])
            AND NOT EXISTS (SELECT 1 FROM ledger_watch_clients c WHERE c.network=w.network AND c.account=w.account)`, [network, released]);
        }
      }
      const live = (await client_.query(`SELECT 1 FROM ledger_watch_accounts WHERE network=$1 AND account=$2 AND ${WATCH_LIVE}`,
        [network, account, LEDGER_WATCH_TTL_SECONDS])).rows.length > 0;
      if (!live) {
        const count = Number((await client_.query(`SELECT count(*)::text AS count FROM ledger_watch_accounts WHERE network=$1 AND ${WATCH_LIVE.replace('$3', '$2')}`,
          [network, LEDGER_WATCH_TTL_SECONDS])).rows[0].count);
        if (count >= maximum) return false;
        await client_.query('INSERT INTO ledger_accounts(network,account) VALUES($1,$2) ON CONFLICT DO NOTHING', [network, account]);
      }
      await client_.query(`INSERT INTO ledger_watch_accounts(network,account,requested_at) VALUES($1,$2,clock_timestamp())
        ON CONFLICT(network,account) DO UPDATE SET requested_at=EXCLUDED.requested_at`, [network, account]);
      await client_.query(`INSERT INTO ledger_watch_clients(network,client,account,requested_at) VALUES($1,$2,$3,clock_timestamp())
        ON CONFLICT(network,client,account) DO UPDATE SET requested_at=EXCLUDED.requested_at`, [network, client, account]);
      return true;
    });
  }

  /** Owners with a live watch, most recently requested first. */
  async activeWatches(network: Network) {
    return (await this.pool.query(`SELECT account FROM ledger_watch_accounts WHERE network=$1 AND ${WATCH_LIVE.replace('$3', '$2')}
      ORDER BY requested_at DESC,account`, [network, LEDGER_WATCH_TTL_SECONDS])).rows.map(row => row.account as string);
  }

  /** Whether background work for this owner is still wanted. */
  async watchLive(network: Network, account: string) {
    return (await this.pool.query(`SELECT 1 FROM ledger_watch_accounts WHERE network=$1 AND account=$2 AND ${WATCH_LIVE}`,
      [network, account, LEDGER_WATCH_TTL_SECONDS])).rows.length > 0;
  }

  /** Remove one bounded batch of lapsed watches; returns how many went. Only the
   * request for background work is removed: stored chains, published pages and
   * cursors are untouched, and a concurrent request that renews the watch wins
   * because the row is re-checked when it is deleted. */
  async expireWatches(network: Network, limit = WATCH_EXPIRY_BATCH) {
    return (await this.pool.query(`${EXPIRE_WATCHES} RETURNING 1`, [network, LEDGER_WATCH_TTL_SECONDS, limit])).rows.length;
  }

  async firstPublicationLatencies(generation: string) {
    return (await this.pool.query(`SELECT EXTRACT(EPOCH FROM (d.discovered_at-to_timestamp((d.event->>'utime')::double precision)))*1000 AS latency
      FROM ledger_discovery_events d WHERE d.generation=$1 AND NOT EXISTS (
        SELECT 1 FROM ledger_discovery_events older WHERE older.network=d.network AND older.account=d.account
          AND older.event_id=d.event_id AND older.revision<d.revision)`, [generation])).rows.map(row => Number(row.latency));
  }

  async initialize() {
    await withLedgerSchemaLock(this.pool, async client => {
      try {
        // One multi-statement query is one transaction: a refusal leaves an earlier build's tables as they were.
        await client.query(
          readFileSync(resolve(__dirname, "../../sql/ledger.sql"), "utf8"),
        );
        // This first-release schema must already be canonical; never infer old scope.
        await client.query("SELECT projection_scope,boundary_seqno,boundary_utime,oldest_utime,newest_utime,event_issues FROM ledger_projection_coverage LIMIT 0");
        await client.query("SELECT requested_at FROM ledger_watch_accounts LIMIT 0");
        await client.query("SELECT client,requested_at FROM ledger_watch_clients LIMIT 0");
        await client.query("SELECT network,account,checked_at,boundary_seqno,boundary_utime,head_vector,pending_accounts,bindings,unresolved,error_code FROM ledger_owner_checks LIMIT 0");
        await client.query("SELECT network,wallet,owner,master,code_hash,verified_seqno FROM ledger_wallet_identities LIMIT 0");
        await client.query("SELECT discovery_revision,superseded_at FROM ledger_runs LIMIT 0");
        await client.query("SELECT generation_order,backoff_seconds,retry_after FROM ledger_perps_ranges LIMIT 0");
        await client.query("SELECT engine,from_utime,last_lt,last_hash,read_utime,read_seqno,tip_lt,tip_hash,frontier_lt,frontier_hash FROM current_perps_cursor LIMIT 0");
        await client.query("SELECT nonce,owner,ended_at,detail FROM current_perps_orders LIMIT 0");
        await client.query("SELECT lt,position,unix_time,type,owner,detail FROM current_perps_events LIMIT 0");
      } catch (error) {
        // A column, table or type the canonical SQL expects is missing or different, or a constraint it adds
        // does not hold for stored rows: an earlier build made these tables, and there is no migration.
        if (EARLIER_SCHEMA_CODES.has(String((error as { code?: unknown })?.code)))
          throw new Error(LEDGER_SCHEMA_MISMATCH, { cause: error });
        throw error;
      }
    });
  }

  async withAccountLock(
    network: Network,
    account: string,
    work: () => Promise<void>,
  ): Promise<boolean> {
    const refresh = async (backend: AccountLockBackend) => {
      const key = `ledger:${backend.schema}:${network}:${account}`;
      if (!await backend.tryLock(key)) return false;
      const scope = new AccountLockScope(this.pool, backend, accountLocks.getStore());
      let failed = false;
      try {
        await accountLocks.run(scope, work);
        return true;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await scope.close();
        // Queue the unlock behind all SQL already admitted by this scope.
        try { await backend.unlock(key); } catch (error) { if (!failed) throw error; }
      }
    };

    const parent = activeAccountLock(this.pool);
    if (parent) return parent.child(() => refresh(parent.backend));

    let backend: AccountLockBackend | undefined;
    return onLedgerConnection(this.pool, async client => {
      // Resolve on the lock's own connection: search_path is session state.
      const schema = (await client.query("SELECT current_schema() AS schema")).rows[0]?.schema;
      if (typeof schema !== "string" || !schema) throw new Error("ledger_schema_unavailable");
      backend = new AccountLockBackend(schema, client);
      return refresh(backend);
    }, async () => { if (!backend || backend.discarded) return 'discard'; });
  }

  async account(network: Network, account: string) {
    return (
      (
        await this.pool.query(
          `SELECT a.*, r.head_lt::text, r.head_hash, r.complete
      FROM ledger_accounts a LEFT JOIN ledger_runs r ON r.generation=a.current_generation
      WHERE a.network=$1 AND a.account=$2`,
          [network, account],
        )
      ).rows[0] ?? null
    );
  }

  /** Physical history and published owner projection have distinct authority.
   * A dependency can reuse any genesis-linked physical run, including completed
   * unpublished owner backfill, without replacing the owner's current page. */
  async physicalAccount(network: Network, account: string) {
    const state = await this.account(network, account);
    if (!state) return null;
    const run = (await this.pool.query(`SELECT generation,head_lt::text,head_hash,source_complete
      FROM ledger_runs WHERE network=$1 AND account=$2 AND source_complete=true
      ORDER BY ledger_runs.head_lt DESC NULLS LAST,created_at DESC,generation DESC LIMIT 1`, [network, account])).rows[0];
    return { ...state, current_generation: run?.generation ?? null, head_lt: run?.head_lt ?? null,
      head_hash: run?.head_hash ?? null, complete: run?.source_complete === true };
  }

  async ownerCheck(network: Network, account: string): Promise<OwnerCheckRecord | null> {
    const row = (await this.pool.query(
      "SELECT * FROM ledger_owner_checks WHERE network=$1 AND account=$2", [network, account],
    )).rows[0];
    return row ? {
      checkedAt: new Date(row.checked_at).toISOString(),
      boundary: { seqno: Number(row.boundary_seqno), utime: Number(row.boundary_utime) },
      headVector: row.head_vector, pendingAccounts: row.pending_accounts,
      bindings: row.bindings, unresolved: row.unresolved, errorCode: row.error_code,
    } : null;
  }

  async saveOwnerCheck(network: Network, account: string, record: OwnerCheckRecord, client: LedgerSqlClient = this.pool): Promise<void> {
    await client.query(`INSERT INTO ledger_owner_checks
      (network,account,checked_at,boundary_seqno,boundary_utime,head_vector,pending_accounts,bindings,unresolved,error_code)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10)
      ON CONFLICT(network,account) DO UPDATE SET checked_at=EXCLUDED.checked_at,
      boundary_seqno=EXCLUDED.boundary_seqno,boundary_utime=EXCLUDED.boundary_utime,
      head_vector=EXCLUDED.head_vector,pending_accounts=EXCLUDED.pending_accounts,
      bindings=EXCLUDED.bindings,unresolved=EXCLUDED.unresolved,error_code=EXCLUDED.error_code`,
      [network, account, record.checkedAt, record.boundary.seqno, record.boundary.utime,
        JSON.stringify(record.headVector), JSON.stringify(record.pendingAccounts),
        JSON.stringify(record.bindings), record.unresolved, record.errorCode]);
  }

  async begin(
    network: Network,
    account: string,
    generation: string,
    head?: { lt: string; hash: string },
    observedAt = new Date().toISOString(),
  ) {
    await ledgerTransaction(this.pool, async client => {
      await client.query(
        `INSERT INTO ledger_accounts(network, account, syncing,attempted_at) VALUES($1,$2,true,now())
        ON CONFLICT(network,account) DO UPDATE SET attempted_at=now(),syncing=true,error_code=NULL`,
        [network, account],
      );
      await client.query(
        "INSERT INTO ledger_runs(generation,network,account,head_lt,head_hash,head_observed_at,next_lt,next_hash) VALUES($1,$2,$3,$4,$5,$6,$4,$5)",
        [
          generation,
          network,
          account,
          head?.lt ?? null,
          head?.hash ?? null,
          observedAt,
        ],
      );
      await client.query(
        "UPDATE ledger_accounts SET latest_generation=$3 WHERE network=$1 AND account=$2",
        [network, account, generation],
      );
    });
  }

  async append(
    generation: string,
    events: LedgerEvent[],
    raws: RawTransaction[],
  ) {
    if (events.length !== raws.length)
      throw new Error("Ledger evidence count mismatch");
    await ledgerTransaction(this.pool, async client => {
      const run = await this.assertWritable(client, generation);
      // A generation represents one physical account chain. Owner projections
      // may group related chains later; raw membership must never mix them.
      for (let i = 0; i < events.length; i++) {
        const event = events[i], raw = raws[i];
        if (event.network !== run.network || event.account !== run.account)
          throw new Error("Ledger evidence account or network does not match generation scope");
        const hash = canonicalLedgerHash(raw.hash);
        const id = createHash("sha256").update(`${event.network}:${event.account}:${raw.lt}:${hash}`).digest("hex");
        if (event.lt !== raw.lt || event.hash !== hash || event.txId !== `${raw.lt}:${hash}` ||
          event.id !== id || event.utime !== raw.utime || event.status !== raw.status ||
          (raw.status !== "success" && raw.status !== "failed") || raw.success !== (raw.status === "success"))
          throw new Error("Ledger event does not match its original physical transaction");
      }
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        await client.query(
          `INSERT INTO ledger_transactions(network,account,lt,hash,utime,event_id,event,raw)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)
          ON CONFLICT(network,account,lt,hash) DO NOTHING`,
          [
            e.network,
            e.account,
            e.lt,
            e.hash,
            e.utime,
            e.id,
            JSON.stringify(e),
            JSON.stringify(raws[i]),
          ],
        );
      }
    });
  }

  /** True when (lt, hash) is a stored transaction of a chain that `sourceGeneration`
   * already holds whole from genesis, for the same account as `generation`. The
   * new run then needs to read nothing below it, and nothing is copied: a run's
   * transactions are the stored ones of its account inside its range. Callers
   * hold the account lock and mark the run source-complete. */
  async reachesStoredHistory(generation: string, sourceGeneration: string, lt: string, hash: string): Promise<boolean> {
    const target = await this.assertWritable(this.pool, generation);
    return (await this.pool.query(`SELECT 1 FROM ledger_runs r JOIN ledger_transactions t ON t.network=r.network AND t.account=r.account
      WHERE r.generation=$1 AND r.source_complete=true AND r.network=$4 AND r.account=$5 AND t.lt=$2 AND t.hash=$3 AND t.lt<=r.head_lt`,
      [sourceGeneration, lt, hash, target.network, target.account])).rows.length > 0;
  }
  /** The chain is held whole from genesis to the run's head, as unpublished physical history. */
  async sourceComplete(generation: string) {
    await ledgerTransaction(this.pool, async client => {
      const run = (await client.query('UPDATE ledger_runs SET source_complete=true,next_lt=NULL,next_hash=NULL,superseded_at=NULL WHERE generation=$1 RETURNING network,account', [generation])).rows[0];
      if (run) await this.supersede(client, run.network, run.account);
    });
  }
  /** Mark the runs of one account that nothing uses any more: all but its
   * published run, its latest run and its newest whole chain. A run that another
   * transaction is writing is left for the next call, never waited for: two
   * publications for one account each hold their own run and must not wait on
   * the other's. */
  private async supersede(client: LedgerSqlClient, network: Network, account: string) {
    await client.query(`UPDATE ledger_runs SET superseded_at=clock_timestamp() WHERE generation IN (
      SELECT r.generation FROM ledger_runs r WHERE r.network=$1 AND r.account=$2 AND r.superseded_at IS NULL
      AND r.generation NOT IN (SELECT g FROM (
        SELECT current_generation AS g FROM ledger_accounts WHERE network=$1 AND account=$2
        UNION ALL SELECT latest_generation FROM ledger_accounts WHERE network=$1 AND account=$2
        UNION ALL (SELECT generation FROM ledger_runs WHERE network=$1 AND account=$2 AND source_complete=true
          ORDER BY head_lt DESC NULLS LAST,created_at DESC,generation DESC LIMIT 1)) kept WHERE g IS NOT NULL)
      FOR UPDATE OF r SKIP LOCKED)`, [network, account]);
  }
  /** Delete up to `limit` runs superseded longer ago than the retention window,
   * with their projected events and coverage. Stored transactions are shared by
   * all runs of an account and stay. Returns the number of runs deleted. */
  async pruneRuns(network: Network, limit = RUN_PRUNE_BATCH): Promise<number> {
    return ledgerTransaction(this.pool, async client => {
      const runs = (await client.query(`SELECT r.generation FROM ledger_runs r WHERE r.network=$1 AND r.superseded_at < now() - make_interval(secs => $2)
        AND NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.network=r.network AND a.account=r.account AND (a.current_generation=r.generation OR a.latest_generation=r.generation))
        AND NOT EXISTS (SELECT 1 FROM ledger_discovery_heads h WHERE h.generation=r.generation)
        ORDER BY r.superseded_at LIMIT $3 FOR UPDATE OF r SKIP LOCKED`, [network, LEDGER_RUN_RETENTION_SECONDS, limit])).rows.map(row => row.generation);
      if (!runs.length) return 0;
      await client.query('DELETE FROM ledger_projection_events WHERE generation = ANY($1::uuid[])', [runs]);
      await client.query('DELETE FROM ledger_projection_coverage WHERE generation = ANY($1::uuid[])', [runs]);
      await client.query('DELETE FROM ledger_runs WHERE generation = ANY($1::uuid[])', [runs]);
      return runs.length;
    });
  }

  /** Stored transactions of one account in (afterLt, throughLt], oldest first.
   * The caller bounds the range by a complete run's head, below which the
   * stored chain is whole. */
  async transactionsAfter(network: Network, account: string, afterLt: string, throughLt: string, limit: number): Promise<RawTransaction[]> {
    return (await this.pool.query(`SELECT raw FROM ledger_transactions WHERE network=$1 AND account=$2 AND lt>$3 AND lt<=$4 ORDER BY lt ASC LIMIT $5`,
      [network, account, afterLt, throughLt, limit])).rows.map(row => row.raw as RawTransaction);
  }
  async transactionAt(network: Network, account: string, lt: string, hash: string): Promise<RawTransaction | null> {
    return (await this.pool.query(`SELECT raw FROM ledger_transactions WHERE network=$1 AND account=$2 AND lt=$3 AND hash=$4`,
      [network, account, lt, canonicalLedgerHash(hash)])).rows[0]?.raw ?? null;
  }
  /** The stored transaction of `account` that can have created a message with
   * this logical time: its latest one before it. The caller checks the message. */
  async messageSender(network: Network, account: string, createdLt: string): Promise<RawTransaction | null> {
    return (await this.pool.query(`SELECT raw FROM ledger_transactions WHERE network=$1 AND account=$2 AND lt<$3 ORDER BY lt DESC LIMIT 1`,
      [network, account, createdLt])).rows[0]?.raw ?? null;
  }
  /** The stored transaction of `account` whose inbound message `sender` created at this logical time, when exactly
   * one does. Logical time is unique per sender only, so another sender's message with the same created_lt is not it. */
  async messageReceiver(network: Network, account: string, sender: string, createdLt: string): Promise<RawTransaction | null> {
    const from = Address.parse(sender), forms = [...new Set([from.toRawString(), ...[true, false].flatMap(bounceable =>
      [true, false].map(testOnly => from.toString({ bounceable, testOnly })))])];
    const rows = (await this.pool.query(`SELECT raw FROM ledger_transactions WHERE network=$1 AND account=$2 AND (raw->'inMessage'->>'createdLt')=$3
      AND (raw->'inMessage'->>'source')=ANY($4::text[]) LIMIT 2`, [network, account, createdLt, forms])).rows
      .filter(row => { try { return Address.parse(row.raw.inMessage.source).equals(from); } catch { return false; } });
    return rows.length === 1 ? rows[0].raw : null;
  }

  async rawHistory(
    generation: string,
  ): Promise<Array<{ account: string; raw: RawTransaction }>> {
    return (
      await this.pool.query(
        `SELECT t.account,t.raw FROM ledger_runs r JOIN ledger_transactions t ON t.network=r.network AND t.account=r.account
          AND t.lt<=r.head_lt AND (r.source_complete OR t.lt>r.next_lt) WHERE r.generation=$1 ORDER BY t.lt ASC,t.hash ASC`,
        [generation],
      )
    ).rows;
  }

  async project(
    generation: string,
    projection: LedgerProjection,
    related: LedgerRelatedAccount[],
    issues: string[],
    boundary?: { seqno: number; utime: number },
  ) {
    await ledgerTransaction(this.pool, async client => {
      const run = await this.assertWritable(client, generation);
      assertProjection(projection, run.network, run.account);
      await client.query(
        "UPDATE ledger_runs SET projected=true WHERE generation=$1",
        [generation],
      );
      await client.query(
        "DELETE FROM ledger_projection_events WHERE generation=$1",
        [generation],
      );
      // What every unbounded page of this generation reports about its events.
      let oldest: number | null = null, newest: number | null = null;
      const eventIssues = new Set<string>();
      for (const e of projection.events) {
        if (oldest === null || e.utime < oldest) oldest = e.utime;
        if (newest === null || e.utime > newest) newest = e.utime;
        for (const issue of e.issues ?? []) eventIssues.add(issue);
      }
      const summary = [oldest, newest, JSON.stringify([...eventIssues].sort())];
      for (const e of projection.events)
        await client.query(
          `INSERT INTO ledger_projection_events(generation,event_id,network,account,lt,hash,utime,event) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          [
            generation,
            e.id,
            e.network,
            e.account,
            e.lt,
            e.hash,
            e.utime,
            JSON.stringify(e),
          ],
        );
      await client.query(
        `INSERT INTO ledger_projection_coverage(generation,projection_scope,related_accounts,issues,fingerprint,boundary_seqno,boundary_utime,oldest_utime,newest_utime,event_issues) VALUES($1,$2::jsonb,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT(generation) DO UPDATE SET projection_scope=EXCLUDED.projection_scope,related_accounts=EXCLUDED.related_accounts,issues=EXCLUDED.issues,fingerprint=EXCLUDED.fingerprint,boundary_seqno=EXCLUDED.boundary_seqno,boundary_utime=EXCLUDED.boundary_utime,oldest_utime=EXCLUDED.oldest_utime,newest_utime=EXCLUDED.newest_utime,event_issues=EXCLUDED.event_issues`,
        [
          generation,
          JSON.stringify(projection.projectionScope),
          JSON.stringify(related),
          JSON.stringify(issues),
          projectionFingerprint(projection, related, issues),
          boundary?.seqno ?? null, boundary?.utime ?? null,
          ...summary,
        ],
      );
    });
  }

  private async assertWritable(client: LedgerSqlClient, generation: string) {
    const run = (
      await client.query(
        "SELECT complete,projected,network,account FROM ledger_runs WHERE generation=$1 FOR UPDATE",
        [generation],
      )
    ).rows[0];
    if (!run || run.complete)
      throw new Error("Ledger snapshot is not writable");
    return run;
  }

  async complete(
    network: Network,
    account: string,
    generation: string,
    checkedAt: string | null = null,
    ownerCheck?: OwnerCheckRecord,
  ) {
    await ledgerTransaction(this.pool, async client => {
      const run = await this.assertWritable(client, generation);
      if (run.network !== network || run.account !== account)
        throw new Error("Ledger publication owner or network mismatch");
      const current = (await client.query(`SELECT r.projected FROM ledger_accounts a
        LEFT JOIN ledger_runs r ON r.generation=a.current_generation
        WHERE a.network=$1 AND a.account=$2 FOR UPDATE OF a`, [network, account])).rows[0];
      await client.query(
        "UPDATE ledger_runs SET complete=true,source_complete=true,next_lt=NULL,next_hash=NULL,superseded_at=NULL,published_at=clock_timestamp(),verified_through=COALESCE($2::timestamptz,head_observed_at) WHERE generation=$1",
        [generation, checkedAt],
      );
      await publishDiscoveries(client, network, account, generation);
      if (run.projected || !current?.projected) {
        await client.query(
          `UPDATE ledger_accounts SET current_generation=$3,latest_generation=$3,syncing=false,error_code=NULL,synced_at=now(),checked_at=(SELECT verified_through FROM ledger_runs WHERE generation=$3)
          WHERE network=$1 AND account=$2`, [network, account, generation]);
      } else {
        // A physical refresh of another watched owner must never erase that
        // owner's publication, discovery head, checkpoint or observation times.
        await client.query('UPDATE ledger_accounts SET latest_generation=$3,syncing=false WHERE network=$1 AND account=$2',
          [network, account, generation]);
      }
      if (ownerCheck) {
        if (decodeBindings(ownerCheck.bindings)?.published?.generation !== generation)
          throw new Error('Ledger publication checkpoint generation mismatch');
        await this.saveOwnerCheck(network, account, ownerCheck, client);
      }
      await this.supersede(client, network, account);
    });
  }

  async failed(network: Network, account: string, code: string) {
    await this.pool.query(
      "UPDATE ledger_accounts SET syncing=false,error_code=$3 WHERE network=$1 AND account=$2",
      [network, account, code],
    );
  }

  async discoveries(network: Network, account: string, query: LedgerDiscoveryQuery) {
    return discoveryPage(this.pool, network, account, query,
      async generation => (await this.page(network, account, { generation, limit: 1 }, !query.cursor)).coverage);
  }

  async page(
    network: Network,
    account: string,
    query: LedgerQuery = {},
    mergeCurrentCheck = false,
  ): Promise<LedgerPage> {
    const state = await this.account(network, account);
    const from = query.fromUtime ?? null;
    const to = query.toUtime ?? null;
    let cursor: Cursor | null = null;
    if (query.cursor) {
      try {
        if (query.cursor.length > 2048) throw new Error("long");
        cursor = JSON.parse(
          Buffer.from(query.cursor, "base64url").toString("utf8"),
        );
        if (
          !cursor ||
          !UUID.test(cursor.generation) ||
          cursor.network !== network ||
          cursor.account !== account ||
          cursor.from !== from ||
          cursor.to !== to ||
          !/^[1-9]\d{0,19}$/.test(cursor.lt) ||
          typeof cursor.hash !== "string" ||
          cursor.hash.length > 64 ||
          (cursor.eventId !== undefined && (typeof cursor.eventId !== "string" || cursor.eventId.length > 256))
        )
          throw new Error("shape");
      } catch {
        throw new LedgerCursorError(
          "Invalid ledger cursor or changed date bounds",
        );
      }
    }
    const generation =
      cursor?.generation ??
      query.generation ??
      state?.current_generation ??
      state?.latest_generation;
    if (!generation)
      return {
        network,
        account,
        events: [],
        nextCursor: null,
        coverage: {
          generation: null,
          projectionScope: null,
          publishedAt: null,
          headObservedAt: null,
          checkedAt: null, boundary: null, refreshPending: [],
          snapshotComplete: false,
          historyComplete: false,
          decodingComplete: false,
          syncing: state?.syncing ?? false,
          oldestUtime: null,
          newestUtime: null,
          syncedAt: null,
          issues: ["history_not_indexed"],
        },
      };
    const run = (
      await this.pool.query(
        "SELECT complete,projected,published_at,head_observed_at,verified_through FROM ledger_runs WHERE generation=$1 AND network=$2 AND account=$3",
        [generation, network, account],
      )
    ).rows[0];
    if (!run) throw new LedgerCursorError("Ledger cursor snapshot not found");
    if (!run.complete || !run.projected)
      return {
        network,
        account,
        events: [],
        nextCursor: null,
        coverage: {
          generation,
          projectionScope: null,
          publishedAt: null,
          headObservedAt: run.head_observed_at
            ? new Date(run.head_observed_at).toISOString()
            : null,
          checkedAt: null, boundary: null, refreshPending: [],
          snapshotComplete: false,
          historyComplete: false,
          decodingComplete: false,
          syncing: state?.syncing ?? false,
          oldestUtime: null,
          newestUtime: null,
          syncedAt: null,
          issues: [
            run.complete ? "owner_projection_pending" : "history_incomplete",
            ...(state?.error_code ? [String(state.error_code)] : []),
          ],
        },
      };
    const projection = (
      await this.pool.query(
        "SELECT projection_scope,related_accounts,issues,fingerprint,boundary_seqno,boundary_utime,oldest_utime::text AS oldest,newest_utime::text AS newest,event_issues FROM ledger_projection_coverage WHERE generation=$1",
        [generation],
      )
    ).rows[0];
    // A superseded run can be pruned (with its coverage and events, in one transaction) between these separate
    // statements. Each answer is confirmed against the run afterwards, so a pruned run is never read as an
    // empty or partial page.
    const pruned = async () => !(await this.pool.query("SELECT 1 FROM ledger_runs WHERE generation=$1 AND network=$2 AND account=$3",
      [generation, network, account])).rows.length;
    if (!projection && await pruned()) throw new LedgerCursorError("Ledger cursor snapshot not found");
    if (!projection || !validProjectionScope(projection.projection_scope, account) ||
      !Array.isArray(projection.related_accounts) || !Array.isArray(projection.issues) || !Array.isArray(projection.event_issues) ||
      projection.issues.some((issue: unknown) => typeof issue !== "string") ||
      typeof projection.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(projection.fingerprint))
      return {
        network, account, events: [], nextCursor: null,
        coverage: {
          generation, projectionScope: null, publishedAt: null,
          headObservedAt: run.head_observed_at ? new Date(run.head_observed_at).toISOString() : null,
          checkedAt: null, boundary: null, refreshPending: [], snapshotComplete: false, historyComplete: false, decodingComplete: false,
          syncing: state?.syncing ?? false, oldestUtime: null, newestUtime: null, syncedAt: null,
          issues: ["owner_projection_metadata_invalid"],
        },
      };
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    const params = [generation, network, account, from, to];
    const where = `t.generation=$1 AND t.network=$2 AND t.account=$3 AND ($4::bigint IS NULL OR t.utime >= $4) AND ($5::bigint IS NULL OR t.utime < $5)`;
    const join = "FROM ledger_projection_events t";
    const rows = (
      await this.pool.query(
        `SELECT t.event ${join} WHERE ${where}
      AND ($6::numeric IS NULL OR (t.lt,t.hash,t.event_id)<($6::numeric,$7::text,$8::text)) ORDER BY t.lt DESC,t.hash DESC,t.event_id DESC LIMIT $9`,
        [...params, cursor?.lt ?? null, cursor?.hash ?? null, cursor?.eventId ?? "", limit + 1],
      )
    ).rows;
    const events = rows.slice(0, limit).map((row) => row.event as LedgerEvent);
    // A page without date bounds reports the extent and issues recorded when the
    // generation was projected. Only a date-bounded page reads them from its range.
    const bounded = from !== null || to !== null;
    const extent: { oldest: string | null; newest: string | null } = bounded ? (
      await this.pool.query(
        `SELECT min(t.utime)::text AS oldest,max(t.utime)::text AS newest ${join} WHERE ${where}`,
        params,
      )
    ).rows[0] : projection;
    const issueRows: Array<{ issue: unknown }> = bounded ? (
      await this.pool.query(
        `SELECT DISTINCT jsonb_array_elements_text(t.event->'issues') AS issue ${join} WHERE ${where}`,
        params,
      )
    ).rows : projection.event_issues.map((issue: unknown) => ({ issue }));
    if (await pruned()) throw new LedgerCursorError("Ledger cursor snapshot not found");
    const related = projection?.related_accounts as
      LedgerRelatedAccount[] | undefined;
    const graphComplete =
      !related?.some((item) => !item.historyComplete) &&
      !(projection?.issues ?? []).some((issue: string) =>
        [
          "configured_wallet_discovery_unresolved",
          "related_account_limit_reached",
          "related_account_history_incomplete",
        ].includes(issue),
      );
    const issues = [
      ...issueRows.map((row) => String(row.issue)),
      ...(projection?.issues ?? []),
    ];
    if (related?.some((item) => !item.historyComplete))
      issues.push("related_account_history_incomplete");

    const latestCheck = !cursor && (!query.generation || mergeCurrentCheck) && state?.current_generation === generation
      ? await this.ownerCheck(network, account) : null;
    // Publication can race this read. A newer check must never be merged into
    // the older generation selected above; its checkpoint names its authority.
    const check = decodeBindings(latestCheck?.bindings)?.published?.generation === generation ? latestCheck : null;
    const refreshPending = [...new Set(check ? check.pendingAccounts
      : (related ?? []).filter(row => row.atBoundary === false).map(row => row.account))].sort();
    if (!refreshPending.length && (check ? check.unresolved || check.errorCode : issues.includes("related_account_refresh_pending")))
      refreshPending.push(account);
    if (check && !refreshPending.length) {
      for (let index = issues.length - 1; index >= 0; index--) if (issues[index] === "related_account_refresh_pending") issues.splice(index, 1);
    }
    if (refreshPending.length) issues.push("related_account_refresh_pending");
    // The ledger shown is the last published one; the latest check names why it did not update it.
    if (check?.errorCode && !issues.includes(check.errorCode)) issues.push(check.errorCode);
    const last = events[events.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              generation,
              network,
              account,
              lt: last.lt,
              hash: last.hash,
              eventId: last.id,
              from,
              to,
            } satisfies Cursor),
          ).toString("base64url")
        : null;
    return {
      network,
      account,
      events,
      nextCursor,
      coverage: {
        generation,
        projectionScope: projection.projection_scope,
        publishedAt: run.published_at
          ? new Date(run.published_at).toISOString()
          : null,
        headObservedAt: new Date(run.head_observed_at).toISOString(),
        checkedAt: check?.checkedAt ?? new Date(run.verified_through ?? run.head_observed_at).toISOString(),
        boundary: check?.boundary ?? (projection.boundary_seqno === null ? null : {
          seqno: Number(projection.boundary_seqno), utime: Number(projection.boundary_utime),
        }),
        refreshPending,
        snapshotComplete: run.complete,
        historyComplete: run.complete && graphComplete,
        ...(related
          ? {
              relatedAccounts: related,
              discoveryScope: "configured_roots_and_observed_wallets" as const,
            }
          : {}),
        decodingComplete: run.complete && issues.length === 0,
        syncing: state?.syncing ?? false,
        oldestUtime: extent.oldest === null ? null : Number(extent.oldest),
        newestUtime: extent.newest === null ? null : Number(extent.newest),
        syncedAt: run.published_at
          ? new Date(run.published_at).toISOString()
          : null,
        issues: [...new Set(issues)].sort(),
      },
    };
  }
}
