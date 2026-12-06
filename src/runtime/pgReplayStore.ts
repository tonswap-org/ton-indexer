import type { LedgerSqlClient, LedgerSqlPool } from '../ledger/store';
import { runningReplayCode } from './replayCodeIdentity';
import { checkReplayAdvance, checkReplayKey, checkReplayPage, type ReplayCursor, type ReplayStore, type ReplayTransaction } from './replayStore';

/** The schema is selected by the caller's release pool. All keys also bind the
 * full manifest hash. The scope row lock serializes readers and writers across
 * processes for one decoder; callers fetch original history outside this lock. */
export class PostgresReplayStore implements ReplayStore {
  constructor(private pool: LedgerSqlPool, private manifestHash: string) {}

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
      // Bind the generation to the compiled code it is derived with (decoder,
      // bindings and store layout), not to the whole build: other deploys keep it.
      const code = runningReplayCode();
      const params = [this.manifestHash, account, scope, code ? version + '/' + code : version, sourceRevision];
      const select = `SELECT id,last_lt::text AS lt,last_hash AS hash,last_seqno AS seqno FROM current_account_replays
        WHERE manifest_hash=$1 AND account=$2 AND scope=$3 AND decoder_version=$4 AND source_revision=$5 AND active FOR UPDATE`;
      let row = (await client.query(select, params)).rows[0];
      while (!row) {
        await client.query(`INSERT INTO current_account_replays(manifest_hash,account,scope,decoder_version,source_revision)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, params);
        row = (await client.query(select, params)).rows[0];
      }
      let id: string = row.id;
      let cursor: ReplayCursor | null = row.lt === null ? null : { lt: row.lt, hash: row.hash, seqno: Number(row.seqno) };
      const result = await fn({
        get cursor() { return cursor && { ...cursor }; },
        sourceRevision,
        get generation() { return id; },
        get: async keys => {
          const values = new Map<string, Buffer>();
          if (!keys.length) return values;
          keys.forEach(key => checkReplayKey(key));
          const found = await client.query('SELECT key,value FROM current_account_replay_entries WHERE replay_id=$1 AND key=ANY($2::text[])', [id, keys]);
          for (const { key, value } of found.rows) values.set(key, Buffer.from(value));
          return values;
        },
        scan: async (prefix, after, limit) => {
          checkReplayPage(prefix, after, limit);
          // Both range ends constrain the B-tree scan even when the prefix
          // is absent. The DEL sentinel sorts above every permitted key byte.
          const start = after !== null && after >= prefix ? after : prefix;
          const inclusive = start === prefix && (after === null || after < prefix);
          const found = await client.query(`SELECT key,value FROM current_account_replay_entries
            WHERE replay_id=$1 AND key ${inclusive ? '>=' : '>'} $2 AND key < $3 ORDER BY key LIMIT $4`,
            [id, start, prefix + '\x7f', limit]);
          return found.rows.map(({ key, value }) => ({ key: String(key), value: Buffer.from(value) }));
        },
        write: async changes => {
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
        },
        advance: async next => {
          checkReplayAdvance(cursor, next);
          const updated = await client.query(`UPDATE current_account_replays r SET last_lt=$2,last_hash=$3,last_seqno=$4
            FROM current_transaction_evidence e WHERE r.id=$1 AND e.manifest_hash=r.manifest_hash AND e.account=r.account
            AND e.lt=$2 AND e.hash=$3 AND e.containing_seqno=$4 RETURNING r.id`, [id, next.lt, next.hash, next.seqno]);
          if (!updated.rows.length) throw Error('Replay cursor lacks its original retained boundary');
          cursor = { ...next };
        },
        reset: async () => {
          await client.query('UPDATE current_account_replays SET active=false WHERE id=$1', [id]);
          const next = await client.query(`INSERT INTO current_account_replays(manifest_hash,account,scope,decoder_version,source_revision)
            VALUES($1,$2,$3,$4,$5) RETURNING id`, params);
          id = next.rows[0].id; cursor = null;
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release?.(); }
  }
}
