/** A synthetic holder with committed archive state, linked transaction cells,
 * JARC appends and CLMA consumption. Compare the exact public archive fields
 * including original append transactions after each fresh reader opens. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Address, beginCell, Cell, Dictionary, type Message, type ShardAccount, storeAccount, storeTransaction } from '@ton/core';
import { MessageValue } from '@ton/core/dist/types/Message';
import { orderCell, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { CurrentOwedArchiveTree, currentOwedArchive, type ArchiveState } from '../runtime/launchpadOwedArchiveEvidence';
import { createPhysicalEvidenceReader } from '../runtime/physicalEvidence';
import { createAccountReplayIndex, shareAccountReplays } from '../runtime/accountReplayIndex';
import { MemoryReplayStore } from '../runtime/replayStore';
import { syntheticBlockChain } from './support/syntheticBlockChain';
import { hubGenerator } from './account-replay-scale-bench';

function readState(shard: ShardAccount, empty: ArchiveState, genesis: boolean) {
  if (shard.lastTransactionLt === 0n) { assert(genesis); return empty; }
  const state = shard.account?.storage.state; assert(state?.type === 'active');
  const data = state.state.data!.beginParse();
  const count = data.loadUintBig(65), root = data.loadUintBig(256), total = data.loadCoins();
  const frontier = new Map(data.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256))); data.endParse();
  return { count, root, total, frontier };
}

async function main() {
  // Complete archive response bytes at each cut, in [claimant, other owner] order.
  const answers = [
    ['9014e45fcfee84108c7814cd6eba71f3b1474de892b7fb44464df2195d51b160', '468e27e707711e2927e7473abc288211f203179df96e2c45c9f076f807219de3'],
    ['6188846b2913902a05a1ebe50dc4a4955245fd6260bda91ce256b5af5b6c0cbc', '7a8094ae676b373cdc957b855d0c54d8cd7da6c536e5af0497e0c04720da12d9'],
    ['7ac9d511f35c37f960b0da6b7bfd4e4c829c4e2c62a24e7d07db1f73d097b750', '76b781cdb3ccecb89f10524cb085fbe212fc686bc8ceb7580029eaf8131f180d'],
    ['e93db8026aff1ae672e80209fb7632436a16e243faaabda24ae350042a88bbc6', 'a74c5eb33a4970dc1732821053c811862164fbdd940ac8d02407b1e186f761b6'],
    ['4fe6ba1f943259382f2784e20f2eef4f45e5fab8f955ecba5e0ccf8eb8145ab4', '640317684dc114102b19e6bb92543a19f60696d6bbf88d9bdf9f5a7cb1ed7f2f'],
  ];
  const { f, original } = hubGenerator(), holder = f.hub, who = Address.parse('0:' + 'e1'.repeat(32));
  const other = Address.parse('0:' + '5a'.repeat(32));
  const native = original.map(verifyOrderTransaction).find(t => t.succeeded && t.after.account?.storage.state.type === 'active')!;
  const account = native.after.account!, addr = Address.parse(holder), slot = 0;
  const model = new CurrentOwedArchiveTree(holder, slot);
  const template = native.tx, rows: OrderTransactionEvidence[] = [];
  let beforeBoc = original[0].beforeShardAccountBoc;
  const cuts = [
    { owner: who, append: 2 }, { owner: other, append: 1 }, { owner: who, append: 0, consume: 0n },
    { owner: who, append: 1 }, { owner: who, append: 31 },
  ];
  let comparisons = 0;
  const durable = new MemoryReplayStore();
  for (const [i, cut] of cuts.entries()) {
    const prev = orderShard(beforeBoc, holder).shard, lt = prev.lastTransactionLt + 1_000_000n, now = template.now + i;
    const out = Dictionary.empty(Dictionary.Keys.Uint(15), MessageValue);
    let inMessage: Message | undefined;
    if (cut.consume !== undefined) {
      const id = cut.consume, amount = id + 7n, proof = model.proof(id);
      inMessage = { info: { type: 'internal', bounce: true, bounced: false, ihrDisabled: true, src: who, dest: addr,
        value: { coins: 1n }, ihrFee: 0n, forwardFee: 0n, createdAt: now, createdLt: lt - 1n },
        body: beginCell().storeUint(0x434c4d41,32).storeUint(17,64).storeUint(slot,8).storeUint(id,64).storeAddress(who).storeCoins(amount).storeRef(proof).endCell() };
      model.consume(id, who.toRawString(), amount, proof);
    }
    for (let n = 0; n < cut.append; n++) {
      const id: bigint = model.count, amount = id + 7n;
      model.append(id, cut.owner.toRawString(), amount);
      out.set(n, { info: { type: 'external-out', src: addr, createdAt: now, createdLt: lt + BigInt(n + 1) },
        body: beginCell().storeUint(0x4a415243,32).storeUint(slot,8).storeUint(id,64).storeAddress(cut.owner).storeCoins(amount).endCell() });
    }
    const frontier = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256));
    for (const [k, v] of model.frontier) frontier.set(k, v);
    const data = beginCell().storeUint(model.count,65).storeUint(model.root,256).storeCoins(model.total).storeDict(frontier).endCell();
    const after = beginCell().storeBit(true).store(storeAccount({ ...account, storage: { ...account.storage, lastTransLt: lt + 100n,
      state: { type: 'active', state: { code: Cell.EMPTY, data } } } })).endCell();
    const tx = beginCell().store(storeTransaction({ ...template, lt, prevTransactionLt: prev.lastTransactionLt, prevTransactionHash: prev.lastTransactionHash,
      now, inMessage, outMessagesCount: out.size, outMessages: out, stateUpdate: { oldHash: orderCell(beforeBoc).refs[0].hash(), newHash: after.hash() } })).endCell();
    const afterBoc = beginCell().storeRef(after).storeBuffer(tx.hash()).storeUint(lt,64).endCell().toBoc().toString('base64');
    rows.push({ account: holder, transactionBoc: tx.toBoc().toString('base64'), beforeShardAccountBoc: beforeBoc, afterShardAccountBoc: afterBoc });
    beforeBoc = afterBoc;
    for (const owner of [who, other]) {
      const a = syntheticBlockChain({ rows, warm: true, account: async () => null, getter: async () => { throw Error('unexpected getter'); } });
      shareAccountReplays(a.store, createAccountReplayIndex(durable));
      const reader = createPhysicalEvidenceReader(a.source, a.store, a.head, { newTransactions: 64 });
      const result = await currentOwedArchive({ store: a.store, reader, scope: 'archive',
        holder, slot, owner: owner.toRawString(), current: await reader.current(holder), seqno: a.head.seqno, readState });
      assert(!result.gaps, JSON.stringify(result.gaps)); assert.equal(result.count, model.count);
      // This is the collector's published selection at its 32-record fence.
      const actual = result.candidateCount > 32 ? { code: 'owed_archive_candidate_limit', account: holder }
        : { slot, count: String(result.count), root: result.root.toString(16).padStart(64,'0'), total: String(result.total), records: result.records };
      assert.equal(createHash('sha256').update(JSON.stringify(actual)).digest('hex'), answers[i][owner === who ? 0 : 1]);
      if (i === 0 && owner === who) assert.equal(actual.records?.length, 2);
      if (i === 2 && owner === who) assert.deepEqual(actual.records?.map((r: {id: string}) => r.id), ['1']);
      if (i === 4 && owner === who) assert.equal(actual.code, 'owed_archive_candidate_limit');
      comparisons++;
    }
  }
  console.log(comparisons, 'recorded archive selections matched across append, consumption, another owner, reappend, restart, and the candidate limit.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
