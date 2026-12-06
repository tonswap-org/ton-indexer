import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import type { LedgerSqlPool } from '../../ledger/store';
import { verifiedOrderTransaction, type OrderTransactionEvidence } from '../../orders/evidence';
import { createAccountReplayIndex, shareAccountReplays, type AccountReplayLimits } from '../../runtime/accountReplayIndex';
import type { PhysicalEvidenceStore } from '../../runtime/physicalEvidence';
import { PostgresReplayStore } from '../../runtime/pgReplayStore';
import { embeddedReplayPool } from './embeddedReplayPool';

const ledgerSql = () => readFileSync(resolve(__dirname, '../../../sql/ledger.sql'), 'utf8');
export type ReplayDatabase = { pool: LedgerSqlPool; kind: 'native' | 'embedded'; close(): Promise<void> };

/** A schema of its own on the loopback PostgreSQL named by INDEXER_TEST_DATABASE_URL,
 * bootstrapped from the canonical SQL and dropped on close. */
export async function nativeReplayDatabase(url = process.env.INDEXER_TEST_DATABASE_URL, size = 8): Promise<ReplayDatabase> {
  if (!url) throw Error('Set INDEXER_TEST_DATABASE_URL to an isolated loopback PostgreSQL instance');
  const conn = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(conn.hostname)) throw Error('Expected isolated loopback PostgreSQL');
  const schema = 'replay_' + randomUUID().replaceAll('-', ''), admin = new Pool({ connectionString: url, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  conn.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: conn.toString(), max: size });
  await pool.query(ledgerSql());
  return { pool: pool as unknown as LedgerSqlPool, kind: 'native', async close() {
    try { await pool.end(); } finally { try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); } }
  } };
}

/** In-memory PGlite: one SQL session, so transactions take turns. */
export async function embeddedReplayDatabase(): Promise<ReplayDatabase> {
  const db = new PGlite();
  await db.exec(ledgerSql());
  const pool = embeddedReplayPool(db);
  return { pool, kind: 'embedded', close: () => pool.end() };
}

export const replayNamespace = () => randomBytes(32).toString('hex');

/** The adapter's physical evidence, with every row it serves also retained in the
 * release table under `manifestHash`, as the deployed store retains every row it
 * serves. Its replays use the PostgreSQL store, so each cursor needs that exact
 * retained original (LT, hash and containing block) exactly as in service. */
export function retainedInPostgres(store: PhysicalEvidenceStore, pool: LedgerSqlPool, manifestHash: string,
  limits?: AccountReplayLimits): PhysicalEvidenceStore & { replayStore: PostgresReplayStore } {
  const put = async (evidence: OrderTransactionEvidence, seqno: number) => {
    const checked = verifiedOrderTransaction(evidence);
    await pool.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,evidence,containing_seqno)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [manifestHash, evidence.account, checked.tx.lt.toString(), checked.hash, evidence, seqno]);
  };
  const rows = async <T extends { evidence: OrderTransactionEvidence; seqno: number }>(found: T[]) => {
    for (const row of found) await put(row.evidence, row.seqno);
    return found;
  };
  const replayStore = new PostgresReplayStore(pool, manifestHash);
  const mirrored: PhysicalEvidenceStore & { replayStore: PostgresReplayStore } = {
    evidenceBoundary: async (account, lt, hash) => {
      const found = await store.evidenceBoundary(account, lt, hash);
      if (found) await put(found.evidence, found.seqno);
      return found;
    },
    retain: async (evidence, seqno) => { await store.retain(evidence, seqno); await put(evidence, seqno); },
    ...(store.evidenceChain ? { evidenceChain: async (...args: Parameters<NonNullable<PhysicalEvidenceStore['evidenceChain']>>) => rows(await store.evidenceChain!(...args)) } : {}),
    ...(store.evidenceAfter ? { evidenceAfter: async (...args: Parameters<NonNullable<PhysicalEvidenceStore['evidenceAfter']>>) => rows(await store.evidenceAfter!(...args)) } : {}),
    replayStore,
  };
  if (limits) shareAccountReplays(mirrored, createAccountReplayIndex(replayStore, limits));
  return mirrored;
}

/** Rotate the account's source revision the way an operator replacing an original does. */
export async function replaceOriginal(pool: LedgerSqlPool, manifestHash: string, account: string) {
  const changed = await pool.query(`UPDATE current_transaction_evidence SET evidence=evidence WHERE ctid=(SELECT ctid FROM current_transaction_evidence
    WHERE manifest_hash=$1 AND account=$2 ORDER BY lt LIMIT 1) RETURNING lt`, [manifestHash, account]);
  if (changed.rows.length !== 1) throw Error('No retained original to replace');
}

/** ACCOUNT_REPLAY_STORE=native|embedded selects a PostgreSQL replay store for a
 * test written against the in-process store; absent or `memory` keeps that one. */
export async function replayBackendFromEnv() {
  const mode = process.env.ACCOUNT_REPLAY_STORE ?? 'memory';
  if (mode === 'memory') return undefined;
  if (mode !== 'native' && mode !== 'embedded') throw Error('Unknown replay store mode');
  const database = mode === 'native' ? await nativeReplayDatabase() : await embeddedReplayDatabase();
  const namespaces = new WeakMap<object, string>();
  return {
    mode, database,
    /** A durable store in a namespace of its own. */
    store() { const ns = replayNamespace(), store = new PostgresReplayStore(database.pool, ns); namespaces.set(store, ns); return store; },
    /** Another view (a fault-injecting wrapper) of the same namespace. */
    alias<T extends object>(view: T, of: object) { namespaces.set(view, namespaces.get(of)!); return view; },
    physical(db: object, store: PhysicalEvidenceStore) {
      const ns = namespaces.get(db); if (!ns) throw Error('Unknown replay store');
      const mirrored = retainedInPostgres(store, database.pool, ns);
      delete (mirrored as Partial<typeof mirrored>).replayStore;
      return mirrored as PhysicalEvidenceStore;
    },
    replace(db: object, account: string) { return replaceOriginal(database.pool, namespaces.get(db)!, account); },
    close: () => database.close(),
  };
}
