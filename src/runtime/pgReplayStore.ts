import type { LedgerSqlClient, LedgerSqlPool } from '../ledger/store';
import { runningReplayCode } from './replayCodeIdentity';
import { checkReplayAdvance, checkReplayKey, checkReplayPage, type ReplayCursor, type ReplayStore, type ReplayTransaction } from './replayStore';

/** Collection of generations no request selects again: a head unused this long
 * with other replay code is kept for a rollback; entries go in batches of `rows`,
 * at most `statements` per call, so no statement nears the release timeout. */
export const REPLAY_GARBAGE = Object.freeze({ grace: '24 hours', touch: '1 hour', rows: 10_000, statements: 4 });

/** The schema is selected by the caller's release pool. All keys also bind the
 * full manifest hash. The scope row lock serializes readers and writers across
 * processes for one decoder; callers fetch original history outside this lock. */
export class PostgresReplayStore implements ReplayStore {
  constructor(private pool: LedgerSqlPool, private manifestHash: string) {}

  // Bind the generation to the compiled code it is derived with (decoder,
  // bindings and store layout), not to the whole build: other deploys keep it.
  private decoder(version: string) {
    const code = runningReplayCode();
    return code ? version + '/' + code : version;
  }

  /** Deletes a bounded amount of derived state that no transaction can select
   * again: heads replaced by a reset, heads derived from originals since
   * replaced (the invalidation trigger deactivated them with the revision), and
   * heads of other replay code unused for the grace period. A dead head is
   * deactivated first, under its row lock, so no transaction selects it while
   * its entries are deleted; the head row goes last. Every statement reads only
   * through an index of what it can take (see sql/ledger.sql), so a cycle with
   * nothing to collect costs the same at any number of heads. Returns what it
   * removed. */
  async collectGarbage(version: string, limits: { rows: number; statements: number } = REPLAY_GARBAGE) {
    const removed = { deactivated: 0, entries: 0, heads: 0 };
    // SKIP LOCKED leaves a head in use alone; FOR UPDATE rechecks the
    // conditions on its newest version, so a head just used is not taken.
    // Two index ranges instead of decoder_version<>$2, which no index serves.
    const dead = await this.pool.query(`WITH dead AS (SELECT id FROM current_account_replays
        WHERE manifest_hash=$1 AND active AND (decoder_version<$2 OR decoder_version>$2) AND used_at<now()-$3::interval
        LIMIT 1000 FOR UPDATE SKIP LOCKED)
      UPDATE current_account_replays r SET active=false FROM dead WHERE r.id=dead.id RETURNING r.id`,
    [this.manifestHash, this.decoder(version), REPLAY_GARBAGE.grace]);
    removed.deactivated = dead.rows.length;
    let statements = 0;
    while (statements < limits.statements) {
      const head = await this.pool.query('SELECT id FROM current_account_replays WHERE manifest_hash=$1 AND NOT active LIMIT 1', [this.manifestHash]);
      if (!head.rows.length) break;
      const id: string = head.rows[0].id;
      let more = true;
      while (more && statements < limits.statements) {
        const deleted = await this.pool.query(`WITH d AS (DELETE FROM current_account_replay_entries WHERE replay_id=$1 AND key IN
          (SELECT key FROM current_account_replay_entries WHERE replay_id=$1 ORDER BY key LIMIT $2) RETURNING 1) SELECT count(*)::int AS n FROM d`, [id, limits.rows]);
        const n: number = deleted.rows[0].n;
        statements++; removed.entries += n; more = n === limits.rows;
      }
      if (more) break;
      removed.heads += (await this.pool.query('DELETE FROM current_account_replays WHERE id=$1 AND NOT active RETURNING id', [id])).rows.length;
    }
    return removed;
  }

  private async revision(client: LedgerSqlClient, account: string, lock: boolean): Promise<string> {
    const params = [this.manifestHash, account];
    const select = 'SELECT revision FROM current_replay_sources WHERE manifest_hash=$1 AND account=$2' + (lock ? ' FOR SHARE' : '');
    let result = await client.query(select, params);
    if (!result.rows.length) {
      await client.query('INSERT INTO current_replay_sources(manifest_hash,account) VALUES($1,$2) ON CONFLICT DO NOTHING', params);
      result = await client.query(select, params);
    }
    return result.rows[0].revision;
  }

  sourceRevision(account: string) { return this.revision(this.pool, account, false); }

  async transaction<T>(scope: string, account: string, version: string, fn: (tx: ReplayTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Take locks in source-table, source-revision, replay-head order. TRUNCATE
      // must not enter between verifying the revision and updating its FK.
      await client.query('LOCK TABLE current_transaction_evidence IN ACCESS SHARE MODE');
      const sourceRevision = await this.revision(client, account, true);
      const params = [this.manifestHash, account, scope, this.decoder(version), sourceRevision];
      const select = `SELECT id,last_lt::text AS lt,last_hash AS hash,last_seqno AS seqno,used_at<now()-'${REPLAY_GARBAGE.touch}'::interval AS idle
        FROM current_account_replays WHERE manifest_hash=$1 AND account=$2 AND scope=$3 AND decoder_version=$4 AND source_revision=$5 AND active FOR UPDATE`;
      let row = (await client.query(select, params)).rows[0];
      while (!row) {
        await client.query(`INSERT INTO current_account_replays(manifest_hash,account,scope,decoder_version,source_revision)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, params);
        row = (await client.query(select, params)).rows[0];
      }
      if (row.idle) await client.query('UPDATE current_account_replays SET used_at=now() WHERE id=$1', [row.id]);
      let id: string = row.id;
      let cursor: ReplayCursor | null = row.lt === null ? null : { lt: row.lt, hash: row.hash, seqno: Number(row.seqno) };
      // One statement at a time on this client, and none once the callback has settled: pg deprecates overlapping
      // statements on one client (an error in pg 9), and a queued one could follow ROLLBACK or reach a released client.
      let busy = false, closed = false, running: Promise<unknown> = Promise.resolve();
      const one = async <R>(statement: () => Promise<R>): Promise<R> => {
        if (closed) throw Error('Replay transaction has ended');
        if (busy) throw Error('Replay transaction statements must not overlap');
        busy = true;
        const work = statement();
        running = work.then(() => undefined, () => undefined);
        try { return await work; } finally { busy = false; }
      };
      // COMMIT and ROLLBACK are statements on this client too: never sent beside one the callback left running.
      const settle = async () => { closed = true; const unfinished = busy; await running; return unfinished; };
      let result: T;
      try { result = await fn({
        get cursor() { return cursor && { ...cursor }; },
        sourceRevision,
        get generation() { return id; },
        get: keys => one(async () => {
          const values = new Map<string, Buffer>();
          if (!keys.length) return values;
          keys.forEach(key => checkReplayKey(key));
          const found = await client.query('SELECT key,value FROM current_account_replay_entries WHERE replay_id=$1 AND key=ANY($2::text[])', [id, keys]);
          for (const { key, value } of found.rows) values.set(key, Buffer.from(value));
          return values;
        }),
        scan: (prefix, after, limit) => one(async () => {
          checkReplayPage(prefix, after, limit);
          // Both range ends constrain the B-tree scan even when the prefix
          // is absent. The DEL sentinel sorts above every permitted key byte.
          const start = after !== null && after >= prefix ? after : prefix;
          const inclusive = start === prefix && (after === null || after < prefix);
          const found = await client.query(`SELECT key,value FROM current_account_replay_entries
            WHERE replay_id=$1 AND key ${inclusive ? '>=' : '>'} $2 AND key < $3 ORDER BY key LIMIT $4`,
            [id, start, prefix + '\x7f', limit]);
          return found.rows.map(({ key, value }) => ({ key: String(key), value: Buffer.from(value) }));
        }),
        write: changes => one(async () => {
          const removed: string[] = [], keys: string[] = [], bytes: string[] = [];
          for (const [key, value] of changes) {
            checkReplayKey(key);
            if (value === null) removed.push(key);
            else { keys.push(key); bytes.push(value.toString('hex')); }
          }
          if (removed.length) await client.query('DELETE FROM current_account_replay_entries WHERE replay_id=$1 AND key=ANY($2::text[])', [id, removed]);
          if (keys.length) await client.query(`INSERT INTO current_account_replay_entries(replay_id,key,value)
            SELECT $1,k,decode(v,'hex') FROM unnest($2::text[],$3::text[]) AS entries(k,v)
            ON CONFLICT(replay_id,key) DO UPDATE SET value=EXCLUDED.value`, [id, keys, bytes]);
        }),
        advance: next => one(async () => {
          checkReplayAdvance(cursor, next);
          const updated = await client.query(`UPDATE current_account_replays r SET last_lt=$2,last_hash=$3,last_seqno=$4
            FROM current_transaction_evidence e WHERE r.id=$1 AND e.manifest_hash=r.manifest_hash AND e.account=r.account
            AND e.lt=$2 AND e.hash=$3 AND e.containing_seqno=$4 RETURNING r.id`, [id, next.lt, next.hash, next.seqno]);
          if (!updated.rows.length) throw Error('Replay cursor lacks its original retained boundary');
          cursor = { ...next };
        }),
        reset: () => one(async () => {
          await client.query('UPDATE current_account_replays SET active=false WHERE id=$1', [id]);
          const next = await client.query(`INSERT INTO current_account_replays(manifest_hash,account,scope,decoder_version,source_revision)
            VALUES($1,$2,$3,$4,$5) RETURNING id`, params);
          id = next.rows[0].id; cursor = null;
        }),
      }); } catch (error) { await settle(); throw error; }
      // A statement still running when the callback returned was not awaited: its failure would make COMMIT a silent rollback.
      if (await settle()) throw Error('Replay transaction statements must finish before its callback returns');
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release?.(); }
  }
}
