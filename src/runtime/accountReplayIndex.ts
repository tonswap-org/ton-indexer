import type { AccountStateResponse, RawTransaction } from '../data/dataSource';
import type { LedgerStateSnapshot } from '../ledger/archive';
import { canonicalLedgerHash } from '../ledger/normalize';
import type { ProjectionInput } from '../ledger/project';
import { orderCell, verifiedOrderTransaction } from '../orders/evidence';
import { boundaryHash, boundaryState, boundaryTransaction, type createPhysicalEvidenceReader, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { ReplayPage, readReplayJson, replayJson, type ReplayPoint } from './replayPage';
import { MemoryReplayStore, type ReplayStore, type ReplayTransaction } from './replayStore';

type Reader = ReturnType<typeof createPhysicalEvidenceReader>;
export interface AccountReplay {
  readonly last: ReplayPoint | null;
  open(page: ReplayPage, checkpoint?: Buffer): Promise<void>;
  checkpoint(): Buffer;
  extend(transactions: readonly RawTransaction[], stateAt: ProjectionInput['stateAt'], headSeqno: number, signal?: AbortSignal): Promise<void>;
}
/** Original rows one backward history page reads, which is also the forward page applied in one store transaction. */
export const ACCOUNT_REPLAY_LIMITS = Object.freeze({ walk: 32 });
export type AccountReplayLimits = { walk: number };
export const ACCOUNT_REPLAY_VERSION = 'authenticated-account-replay-v1';
export type AccountReplayIndex = ReturnType<typeof createAccountReplayIndex>;
type Tip = { lt: string; hash: string; shard: string };
type Walk = { tip: Tip; beforeBoc?: string; beforeSeqno?: number; ready?: boolean; retiring?: boolean };
const segmentKey = (tip: Tip, from: ReplayPoint | null) => ['segment', tip.hash, from?.hash ?? 'genesis'].join('/');
const hexHash = (value: string) => Buffer.from(canonicalLedgerHash(value), 'base64').toString('hex');
const same = (a: ReplayPoint | null, b: ReplayPoint | null) => a?.lt === b?.lt && a?.hash === b?.hash;
const shardHash = (boc: string) => orderCell(boc).hash().toString('hex');
const gap = (code: string, account: string) => ({ gaps: [{ code, account }] });
type Result<T> = { replay: T; gaps?: undefined } | { replay?: undefined; gaps: PhysicalGap[] };

function states(account: string, rows: PhysicalBoundary[], previousSeqno: number) {
  const found = new Map<string, LedgerStateSnapshot>();
  for (const [i, row] of rows.entries()) {
    const before = boundaryState(account, row.evidence.beforeShardAccountBoc, i === 0 && previousSeqno >= 0 ? previousSeqno : row.seqno);
    const after = boundaryState(account, row.evidence.afterShardAccountBoc, row.seqno);
    for (const state of [before, after]) {
      const id = state.state.lastTxLt + ':' + hexHash(state.state.lastTxHash!), existing = found.get(id);
      if (existing && existing.state.shardAccountBoc !== state.state.shardAccountBoc &&
          shardHash(existing.state.shardAccountBoc!) !== shardHash(state.state.shardAccountBoc!)) throw Error('account_boundary_mismatch');
      if (!existing || state.seqno < existing.seqno) found.set(id, state);
    }
  }
  return async (at: string, lt: string, hash: string) => at === account ? found.get(lt + ':' + hexHash(hash)) ?? null : null;
}

/** Store transactions serialize pages across processes. No database connection is
 * held while original rows are fetched. An interrupted backwards walk or forward
 * page resumes from durable progress. Selection runs against one committed tip. */
export function createAccountReplayIndex(store: ReplayStore = new MemoryReplayStore(), limits: AccountReplayLimits = ACCOUNT_REPLAY_LIMITS) {
  if (!Number.isSafeInteger(limits.walk) || limits.walk < 1 || limits.walk > ACCOUNT_REPLAY_LIMITS.walk) throw Error('Invalid replay page size');
  return {
    // Continuations use immutable append-only entries capped by the selected LT.
    // Generation changes invalidate them even if the replacement has the same cursor.
    readView<T>(key: string, account: string, generation: string, read: (page: ReplayPage) => Promise<T>) {
      return store.transaction(key, account, ACCOUNT_REPLAY_VERSION, async tx => {
        if (generation !== tx.generation) throw Error('replay_generation_changed');
        return read(new ReplayPage(tx));
      });
    },
    async editAt(key: string, account: string, point: ReplayPoint, revision: string | undefined, edit: (page: ReplayPage) => Promise<void>, generation?: string) {
      await store.transaction(key, account, ACCOUNT_REPLAY_VERSION, async tx => {
        if (!same(tx.cursor, point) || revision !== tx.sourceRevision || generation !== undefined && tx.generation !== generation) return;
        const page = new ReplayPage(tx); await edit(page); await page.flush();
      });
    },
    async at<R extends AccountReplay, T>(key: string, account: string, make: () => R, reader: Reader, current: LedgerStateSnapshot,
      select: (replay: R) => T | Promise<T>, signal?: AbortSignal): Promise<Result<T extends void ? true : T>> {
      const run = <V>(fn: (tx: ReplayTransaction) => Promise<V>) => store.transaction(key, account, ACCOUNT_REPLAY_VERSION, fn);
      let available: PhysicalBoundary[] = [], initialRevision: string | undefined;
      let resetGeneration: string | undefined;
      let resetPoint: ReplayPoint | null | undefined;
      let repairTarget: Tip | undefined;
      let observedWalk: Buffer | undefined;
      try {
        const at: Tip = { lt: current.state.lastTxLt!, hash: hexHash(current.state.lastTxHash!), shard: shardHash(current.state.shardAccountBoc!) };
        repairTarget = at;
        for (;;) {
          signal?.throwIfAborted();
          const snapshot = await run(async tx => {
            const cursor = tx.cursor, revision = tx.sourceRevision;
            if (initialRevision === undefined) { initialRevision = revision; reader.clearPrefetch(); }
            if (revision !== initialRevision) throw Error('replay_source_changed');
            resetPoint = cursor; resetGeneration = tx.generation;
            if (cursor && (cursor.seqno > current.seqno || BigInt(cursor.lt) > BigInt(at.lt))) return { answer: gap('replay_ahead_of_head', account) };
            const entries = await tx.get(same(cursor, at) ? ['walk', 'checkpoint', 'shard', 'reseed'] : cursor ? ['walk'] : ['walk', 'reseed']);
            observedWalk = entries.get('walk');
            if (cursor?.lt === at.lt && cursor.hash !== at.hash) throw Error('account_history_fork');
            if (same(cursor, at)) {
              if (entries.get('shard')?.toString() !== at.shard || !entries.has('checkpoint')) throw Error('account_boundary_mismatch');
              const page = new ReplayPage(tx), replay = make();
              await replay.open(page, entries.get('checkpoint'));
              if (!same(replay.last, cursor)) throw Error('replay_cursor_mismatch');
              const value = await select(replay);
              signal?.throwIfAborted();
              const pending = entries.get('reseed');
              if (pending) {
                const target = readReplayJson<Tip>(pending);
                if (BigInt(at.lt) > BigInt(target.lt) || same(at, target) && at.shard === target.shard)
                  await tx.write(new Map([['reseed', null]]));
              }
              return { answer: { replay: (value ?? true) as T extends void ? true : T } };
            }
            if (entries.get('reseed')?.toString() === 'blocked') return { answer: gap('replay_reseed_blocked', account) };
            const progress = observedWalk;
            const walk = progress && readReplayJson<Walk>(progress);
            // Finish an older authenticated work target before extending to a newer one.
            // Otherwise a busy account can change tip on every poll and starve bootstrap.
            const resume = walk && (same(walk.tip, at) && walk.tip.shard === at.shard || BigInt(walk.tip.lt) < BigInt(at.lt));
            if (walk && (!resume || walk.retiring)) {
              // A superseded target may have many staged pages. Persist retirement
              // with each bounded deletion so a racing worker cannot resume half a walk.
              const rows = await tx.scan('segment/' + walk.tip.hash + '/', null, ACCOUNT_REPLAY_LIMITS.walk);
              const changes = new Map<string, Buffer | null>(rows.map(row => [row.key, null]));
              changes.set('walk', rows.length === ACCOUNT_REPLAY_LIMITS.walk ? replayJson({ tip: walk.tip, retiring: true }) : null);
              await tx.write(changes);
              return { retiring: true };
            }
            const segment = resume && walk.ready ? (await tx.get([segmentKey(walk.tip, cursor)])).get(segmentKey(walk.tip, cursor)) : null;
            return { cursor, revision, generation: tx.generation, walk: resume ? walk : undefined, segment, progress };
          });
          if (snapshot.answer) return snapshot.answer;
          if (snapshot.retiring) { available = []; continue; }
          const { cursor, revision, walk } = snapshot;
          const tip = walk?.tip ?? at;
          const unchanged = async (tx: ReplayTransaction) => {
            if (tx.sourceRevision !== revision || !same(tx.cursor, cursor) || tx.generation !== snapshot.generation) return false;
            const prior = (await tx.get(['walk'])).get('walk');
            return prior ? !!snapshot.progress?.equals(prior) : !snapshot.progress;
          };
          if (!walk?.ready) {
            const from = walk?.beforeBoc ? { shardAccountBoc: walk.beforeBoc } as AccountStateResponse : current.state;
            const page = await reader.history(account, from, limits.walk, cursor ?
              row => verifiedOrderTransaction(row.evidence).tx.prevTransactionLt <= BigInt(cursor.lt) : undefined, walk?.beforeSeqno);
            const gaps = page.gaps.filter(g => g.code !== 'archive_history_limit');
            if (page.complete && page.rows.length) {
              const first = verifiedOrderTransaction(page.rows.at(-1)!.evidence).tx;
              if (first.prevTransactionLt !== BigInt(cursor?.lt ?? '0') || boundaryHash(first.prevTransactionHash) !== (cursor?.hash ?? '0'.repeat(64)))
                throw Error('account_history_fork');
            }
            if (!page.rows.length) {
              if (!gaps.length) throw Error('empty_account_history');
              return { gaps: [...gaps, { code: 'replay_history_incomplete', account }] };
            }
            const oldest = page.rows.at(-1)!, predecessor = verifiedOrderTransaction(oldest.evidence).tx;
            const start = predecessor.prevTransactionLt === 0n ? null : { lt: String(predecessor.prevTransactionLt), hash: boundaryHash(predecessor.prevTransactionHash) };
            const points = page.rows.map(row => {
              const checked = verifiedOrderTransaction(row.evidence); return { lt: String(checked.tx.lt), hash: checked.hash };
            }).reverse();
            const next: Walk = page.complete ? { tip, ready: true } : { tip, beforeBoc: oldest.evidence.beforeShardAccountBoc, beforeSeqno: oldest.seqno };
            const installed = await run(async tx => {
              if (!await unchanged(tx)) return false;
              await tx.write(new Map([['walk', replayJson(next)], [segmentKey(tip, start), replayJson(points)]])); return true;
            });
            if (!installed) { available = []; continue; }
            if (gaps.length) return { gaps: [...gaps, { code: 'replay_history_incomplete', account }] };
            if (page.complete && !walk?.beforeBoc) available = page.rows.reverse();
            continue;
          }
          if (!snapshot.segment) throw Error('replay_segment_missing');
          const points = readReplayJson<ReplayPoint[]>(snapshot.segment);
          const matches = (row: PhysicalBoundary, i: number) => {
            const checked = verifiedOrderTransaction(row.evidence);
            return String(checked.tx.lt) === points[i].lt && checked.hash === points[i].hash;
          };
          let rows = available.length === points.length && available.every(matches) ? available
            : await reader.retainedAfter(account, cursor?.lt ?? '0', cursor?.hash ?? '0'.repeat(64), points.length);
          available = [];
          // A range can contain another retained fork. Follow only the exact
          // original cursors authenticated by the backward walk.
          if (rows.length !== points.length || !rows.every(matches)) {
            rows = [];
            for (const point of points) rows.push(await reader.exact(account, point.lt, point.hash));
          }
          await run(async tx => {
            if (!await unchanged(tx)) { available = []; return; }
            const meta = await tx.get(['checkpoint', 'shard']);
            if (cursor && (!meta.has('checkpoint') || meta.get('shard')?.toString() !== shardHash(rows[0].evidence.beforeShardAccountBoc)))
              throw Error('account_boundary_mismatch');
            const replay = make(), page = new ReplayPage(tx);
            await replay.open(page, meta.get('checkpoint'));
            if (!same(replay.last, cursor)) throw Error('replay_cursor_mismatch');
            await replay.extend(rows.map(boundaryTransaction), states(account, rows, cursor?.seqno ?? -1), current.seqno, signal);
            const last = rows.at(-1)!, shard = shardHash(last.evidence.afterShardAccountBoc);
            if (!replay.last || same(replay.last, tip) && shard !== tip.shard) throw Error('account_boundary_mismatch');
            page.put('checkpoint', replay.checkpoint()); page.put('shard', Buffer.from(shard));
            page.put(segmentKey(tip, cursor), null);
            if (same(replay.last, tip)) page.put('walk', null);
            await page.flush();
            signal?.throwIfAborted();
            await tx.advance({ ...replay.last, seqno: last.seqno });
          });
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (repairTarget && error instanceof Error && ['account_history_fork', 'account_boundary_mismatch', 'replay_cursor_mismatch', 'replay_segment_missing'].includes(error.message)) {
          const target = repairTarget;
          const reason = await run(async tx => {
            if (tx.generation !== resetGeneration || resetPoint === undefined || !same(tx.cursor, resetPoint) || tx.sourceRevision !== initialRevision)
              return 'replay_history_unavailable';
            const state = await tx.get(['reseed', 'walk']), walk = state.get('walk');
            if (walk ? !observedWalk?.equals(walk) : observedWalk !== undefined) return 'replay_history_unavailable';
            // Allow another repair only after a successful selection through the
            // failed target. Concurrent polls at an older tip cannot rearm it.
            const alreadyRetried = state.has('reseed');
            await tx.reset();
            await tx.write(new Map([['reseed', alreadyRetried ? Buffer.from('blocked') : replayJson(target)]]));
            return alreadyRetried ? 'replay_reseed_blocked' : 'replay_reseed_pending';
          });
          return gap(reason, account);
        }
        return gap('replay_history_unavailable', account);
      }
    },
  };
}

const indexes = new WeakMap<PhysicalEvidenceStore, AccountReplayIndex>();
export function accountReplays(store: PhysicalEvidenceStore): AccountReplayIndex {
  let index = indexes.get(store);
  if (!index) { index = createAccountReplayIndex(store.replayStore); indexes.set(store, index); }
  return index;
}
export function shareAccountReplays(store: PhysicalEvidenceStore, index: AccountReplayIndex) { indexes.set(store, index); }
