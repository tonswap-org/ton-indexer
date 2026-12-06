/** The holder child's receipt tree from its kept replay, against the original native holder captures: a lost bounce
 * or a failed notification records a receipt (JREC) and the proof session's claim (JRCM) marks it claimed. Every
 * prefix of a holder's history is a head of a synthetic chain; one long-lived replay index carries on from the
 * previous head, so each request replays only the child's new rows, and the record and witness it returns for the
 * operation's source must prove against the child's recovery root at that head. Synthetic heads are not consensus. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beginCell, type Cell } from '@ton/core';
import { activeOrderAccount, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { t3PathRoot } from '../ledger/currentT3Wire';
import { createAccountReplayIndex, shareAccountReplays, accountReplays } from '../runtime/accountReplayIndex';
import { createPhysicalEvidenceReader } from '../runtime/physicalEvidence';
import { HolderReceiptReplay, readHolderReceipt, readHolderRecoveryState } from '../runtime/launchpadHolderRecoveryEvidence';
import { syntheticBlockChain } from './support/syntheticBlockChain';

const root = join(__dirname, 'fixtures/current-launchpad-holder-native'), index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
const fixture = (file: string) => {
  const entry = index.files.find((f: { file: string }) => f.file === file), bytes = readFileSync(join(root, file));
  assert(entry && createHash('sha256').update(bytes).digest('hex') === entry.sha256, `${file} is the indexed fixture`);
  return JSON.parse(gunzipSync(bytes).toString());
};
/** The root a witness gives for an absent key: the empty leaf paired up the path (domain 4 pairs). */
function absentRoot(key: bigint, proof: Cell) {
  let h = beginCell().storeUint(0, 8).endCell().hash(), node = proof;
  for (let i = 0; i < 64; i++) {
    const s = node.beginParse(), other = s.loadBuffer(32), tail = s.loadMaybeRef(); s.endParse();
    h = (key >> BigInt(i) & 1n) === 0n ? beginCell().storeUint(4, 8).storeBuffer(h).storeBuffer(other).endCell().hash() : beginCell().storeUint(4, 8).storeBuffer(other).storeBuffer(h).endCell().hash();
    if (tail) node = tail;
  }
  return BigInt('0x' + h.toString('hex'));
}

async function main() {
  let heads = 0, claimed = 0, faults = 0;
  const holders: Array<{ name: string; holder: string; replayKey: string; make: () => HolderReceiptReplay; rows: OrderTransactionEvidence[] }> = [];
  for (const name of ['lost-bounce-default', 'lost-bounce-x6', 'notification-default', 'notification-x6']) {
    const config = name.split('-').at(-1)!, capture = fixture(`capture/captures/${name}/0-${config}-complete.json.gz`), original = fixture(`capture/captures/${name}/original.json.gz`);
    const proof = fixture(`proof/captures/${name}.json.gz`), holder: string = original.boundaries.holder, key = BigInt(original.boundaries.sourceLt), factory: string = original.request.factory;
    // The capture holds the operation; the proof session continues the same chain with the certificate and the claim.
    const seen = new Set<string>(), rows = ([...capture.completeTransactions, ...proof.transactions] as OrderTransactionEvidence[])
      .map(evidence => ({ evidence, t: verifyOrderTransaction(evidence) })).filter(({ evidence, t }) => !seen.has(`${evidence.account}:${t.hash}`) && !!seen.add(`${evidence.account}:${t.hash}`))
      .sort((a, b) => a.t.tx.lt < b.t.tx.lt ? -1 : a.t.tx.lt > b.t.tx.lt ? 1 : 0);
    const holderRows = rows.filter(row => row.evidence.account === holder), last = orderShard(holderRows.at(-1)!.evidence.afterShardAccountBoc, holder).shard;
    const code = last.account!.storage.state.type === 'active' ? last.account!.storage.state.state.code!.hash().toString('hex') : '';
    assert(holderRows[0].t.tx.prevTransactionLt === 0n, `${name}: the holder's history starts at its first transaction`);
    const replayKey = `holder-receipts|${holder}|${code}|${factory}`, make = () => new HolderReceiptReplay(holder, code, factory), shared = createAccountReplayIndex();
    let seenHolderRows = 0, sawRecord = false, sawClaimed = false;
    for (let k = 1; k <= rows.length; k++) {
      if (rows[k - 1].evidence.account !== holder) continue;
      const chain = syntheticBlockChain({ rows: rows.slice(0, k).map(row => row.evidence), account: async () => null, getter: async () => { throw Error('no getter is read'); } });
      shareAccountReplays(chain.store, shared);
      const reader = createPhysicalEvidenceReader(chain.source, chain.store, chain.head, { newTransactions: 64 }), current = await reader.current(holder);
      const shard = orderShard(current.shardAccountBoc!, holder).shard;
      let receipt: ReturnType<HolderReceiptReplay['receipt']> | undefined;
      const indexed = await accountReplays(chain.store).at(replayKey, holder, make, reader, { seqno: chain.head.seqno, state: current }, replay => { replay.settle(shard); receipt = replay.receipt(key); });
      assert(indexed.replay && receipt, `${name} cut ${k}: ${JSON.stringify(indexed.gaps)}`);
      const newRows = rows.slice(0, k).filter(row => row.evidence.account === holder).length - seenHolderRows; seenHolderRows += newRows;
      assert(chain.stats.archiveReads <= newRows, `${name} cut ${k}: ${chain.stats.archiveReads} archive reads for ${newRows} new holder rows`);
      // The record (or its absence) and its witness prove against the child's recovery root at this head.
      const state = shard.account?.storage.state.type === 'active' ? readHolderRecoveryState(activeOrderAccount(shard, code).data) : null;
      if (!state) { assert.equal(receipt.record, null); continue; }
      if (receipt.record) {
        assert.equal(t3PathRoot(key, receipt.record, receipt.proof), state.root, `${name} cut ${k}: record witness`);
        const r = readHolderReceipt(receipt.record); sawRecord = true; if (r.claimed) sawClaimed = true;
      } else assert.equal(absentRoot(key, receipt.proof), state.root, `${name} cut ${k}: absence witness`);
      heads++;
    }
    assert(sawRecord && sawClaimed, `${name}: the operation's receipt is recorded and then claimed`); claimed++;
    holders.push({ name, holder, replayKey, make, rows: rows.map(row => row.evidence) });
    // A substituted holder row, or one whose block is not the one that holds it, stops a fresh replay with a gap.
    const target = holderRows[Math.floor(holderRows.length / 2)];
    for (const fault of ['foreignRow', 'misanchoredRow'] as const) {
      // A warm store already retains every row, and answers the faulty one.
      const chain = syntheticBlockChain({ rows: rows.map(row => row.evidence), warm: true, account: async () => null, getter: async () => { throw Error('no getter is read'); } });
      shareAccountReplays(chain.store, createAccountReplayIndex());
      const reader = createPhysicalEvidenceReader(chain.source, chain.store, chain.head, { newTransactions: 64 }), current = await reader.current(holder);
      chain.control[fault] = `${holder}:${target.t.tx.lt}:${target.t.hash}`;
      const indexed = await accountReplays(chain.store).at(replayKey, holder, make, reader, { seqno: chain.head.seqno, state: current }, replay => replay.settle(orderShard(current.shardAccountBoc!, holder).shard));
      assert(!indexed.replay && indexed.gaps.length, `${name} ${fault}: no replay`); faults++;
    }
  }
  // Kept replays are bounded: past the count the least recently used one is dropped and its next request starts over;
  // one that alone holds more than the byte bound is dropped and its account answers replay_memory_limit from then on.
  const replayAt = async (index: ReturnType<typeof createAccountReplayIndex>, h: typeof holders[number]) => {
    const chain = syntheticBlockChain({ rows: h.rows, warm: true, account: async () => null, getter: async () => { throw Error('no getter is read'); } });
    shareAccountReplays(chain.store, index);
    const reader = createPhysicalEvidenceReader(chain.source, chain.store, chain.head, { newTransactions: 64 }), current = await reader.current(h.holder);
    // The four captures are separate chains on which one holder address can recur: each gets its own key here.
    const indexed = await accountReplays(chain.store).at(`${h.replayKey}|${h.name}`, h.holder, h.make, reader, { seqno: chain.head.seqno, state: current }, replay => replay.settle(orderShard(current.shardAccountBoc!, h.holder).shard));
    return { indexed, reads: chain.stats.storeReads };
  };
  const counted = createAccountReplayIndex({ replays: 2, bytes: 1 << 30 });
  for (const h of holders) { const { indexed } = await replayAt(counted, h); assert(indexed.replay, `${h.name}: kept ${JSON.stringify(indexed.gaps)}`); }
  assert.equal(counted.usage.replays, 2, 'two replays kept');
  const kept = await replayAt(counted, holders.at(-1)!), restarted = await replayAt(counted, holders[0]);
  assert(kept.indexed.replay && restarted.indexed.replay && restarted.reads > kept.reads, 'a kept replay reads no history again; a dropped one starts over');
  const small = createAccountReplayIndex({ replays: 8, bytes: 1 });
  const refused = await replayAt(small, holders[0]), again = await replayAt(small, holders[0]);
  assert.deepEqual(refused.indexed.gaps, [{ code: 'replay_memory_limit', account: holders[0].holder }]);
  assert.deepEqual(again.indexed.gaps, refused.indexed.gaps); assert.equal(again.reads, 0, 'an oversized replay is not started again');
  assert.equal(small.usage.bytes, 0);
  console.log(`Holder receipt replay: ${claimed} native holders, ${heads} heads matched the child's recovery root with the operation's record or its absence; ${faults} substituted or misplaced holder rows refused.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
