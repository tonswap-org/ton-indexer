import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Address, Cell, Dictionary, beginCell, external, internal, loadShardAccount, loadTransaction, storeMessage, type Message } from '@ton/core';
import { Executor, TreasuryContract } from '@ton/sandbox';
import { createLiteChainSource } from '../data/liteClientSource';
import type { AccountStateResponse } from '../data/dataSource';
import { FakeLiteEngine, masterAnswer, proofBlock, proofMasterchain, merkleProof, transactionAccountBlocks } from './support/fakeLiteEngine';
import { TEST_TRUST } from './support/signedChain';
import { replayHistoricalAccount } from '../data/historicalReplay';
import { readLedgerTransactionState, type LedgerStateSnapshot } from '../ledger/archive';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import { verifyOrderTransaction } from '../orders/evidence';

// Synthetic native-TVM replay regression, not captured chain/deployment evidence.
const config = Cell.fromBoc(readFileSync(join(__dirname, 'fixtures/perps-intermediate-state/config.boc')))[0];
const empty = beginCell().storeRef(beginCell().storeBit(false).endCell()).storeUint(0, 256).storeUint(0, 64).endCell();
const treasury = TreasuryContract.create(0, 1789n), address = treasury.address;
const seed = Buffer.alloc(32, 19), now = 1_800_000_000;
const sender = Address.parse(`0:${'4'.repeat(64)}`);
const blockFor = (tx: Cell) => {
  const master = beginCell().storeUint(0, 64).storeUint(1, 32).storeBuffer(Buffer.alloc(32, 1)).storeBuffer(Buffer.alloc(32, 2)).endCell();
  const info = beginCell().storeUint(0x9bc7a987, 32).storeUint(0, 32).storeBit(true).storeRef(master).endCell();
  const extra = beginCell().storeUint(0x4a33f6fd, 32).storeRef(Cell.EMPTY).storeRef(Cell.EMPTY).storeRef(transactionAccountBlocks(tx)).storeBuffer(seed).endCell();
  return beginCell().storeUint(0x11ef55aa, 32).storeInt(-3, 32).storeRef(info).storeRef(Cell.EMPTY).storeRef(Cell.EMPTY).storeRef(extra).endCell();
};
let checks = 0;
async function main() {
  const executor = await Executor.create();
  async function execute(before: Cell, lt: bigint, deploy: boolean, incoming?: Message) {
    const message: Message = incoming ?? { info: { type: 'internal', ihrDisabled: true, bounce: false, bounced: false,
      src: sender, dest: address, value: { coins: 2_000_000_000n }, ihrFee: 0n, forwardFee: 0n, createdLt: lt - 1n, createdAt: now },
      ...(deploy ? { init: treasury.init } : {}), body: Cell.EMPTY };
    const original = await executor.runTransaction({ config: config.toBoc().toString('base64'), libs: null, verbosity: 'short',
      shardAccount: before.toBoc().toString('base64'), message: beginCell().store(storeMessage(message)).endCell(), now, lt,
      randomSeed: seed, ignoreChksig: false, debugEnabled: false });
    if (!original.result.success) throw Error(original.result.error);
    const tx = Cell.fromBase64(original.result.transaction), after = Cell.fromBase64(original.result.shardAccount);
    const step = { transaction: tx, block: blockFor(tx), config };
    const input = { address, cursor: { lt: loadTransaction(tx.beginParse()).lt.toString(), hash: tx.hash().toString('hex') }, predecessor: before, steps: [step] };
    const replay = await replayHistoricalAccount(input, executor);
    assert.ok(Cell.fromBase64(replay.shardAccountBoc!).equals(after));
    assert.ok(Cell.fromBase64(replay.replayBoundary!.beforeShardAccountBoc).equals(before));
    assert.ok(Cell.fromBase64(replay.replayBoundary!.transactionBoc).equals(tx));
    assert.equal(replay.replayBoundary!.afterShardAccountBoc, replay.shardAccountBoc);
    return { after, replay, input };
  }
  const direct = await execute(empty, 1_000_000n, true);
  assert.equal(direct.replay.accountState, 'active'); checks++; console.log('PASS absent account deploy reproduces exact native transaction and retained boundary');
  const dispatch = external({ to: address, body: treasury.createTransfer({
    messages: [internal({ to: sender, value: 1_000_000n })],
  }) });
  const sent = await execute(direct.after, 4_000_000n, false, dispatch);
  const credited = await execute(sent.after, 5_000_000n, false);
  const linked = await replayHistoricalAccount({ ...credited.input, predecessor: direct.after,
    steps: [...sent.input.steps, ...credited.input.steps] }, executor);
  assert.equal(linked.shardAccountBoc, credited.replay.shardAccountBoc);
  assert.equal(linked.replayBoundary!.beforeShardAccountBoc, sent.replay.shardAccountBoc);
  checks++; console.log('PASS wallet external dispatch preceding an internal credit reproduces both original transaction commitments');
  const funded = await execute(empty, 2_000_000n, false);
  assert.equal(funded.replay.accountState, 'uninitialized');
  const initialized = await execute(funded.after, 3_000_000n, true);
  assert.equal(initialized.replay.accountState, 'active'); checks++; console.log('PASS existing uninitialized predecessor deploy preserves original funding pointer and exact boundary');
  const forged = beginCell().storeRef(empty.refs[0]).storeUint(1, 256).storeUint(1, 64).endCell();
  await assert.rejects(replayHistoricalAccount({ ...direct.input, predecessor: forged }, executor), /binding mismatch/);
  const malformed = beginCell().storeRef(beginCell().storeBit(false).storeBit(false).endCell()).storeUint(0, 256).storeUint(0, 64).endCell();
  await assert.rejects(replayHistoricalAccount({ ...direct.input, predecessor: malformed }, executor), /binding mismatch/);
  assert.equal(loadShardAccount(empty.beginParse()).account, undefined); checks++; console.log('PASS absent genesis cannot hide a nonzero predecessor or malformed Account-none root');
  async function sourceBoundary(example: Awaited<ReturnType<typeof execute>>, before: Cell | null) {
    const accounts = (envelope: Cell | null) => {
      const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), {
        serialize: (cell: Cell, builder: import('@ton/core').Builder) => { builder.storeUint(0, 5).storeCoins(0).storeBit(false).storeSlice(cell.beginParse()); },
        parse: (slice: import('@ton/core').Slice) => slice.asCell(),
      });
      if (envelope) dict.set(BigInt(`0x${address.hash.toString('hex')}`), envelope);
      return beginCell().storeDict(dict).storeUint(0, 5).storeCoins(0).storeBit(false).endCell();
    };
    const beforeShard = proofBlock(70, now - 1, 0, { accounts: accounts(before) });
    const beforeMaster = proofMasterchain(100, now - 1, beforeShard, config);
    const tx = example.input.steps[0].transaction;
    const afterShard = proofBlock(71, now, 0, { accounts: accounts(example.after), masterRef: beforeMaster.id,
      transaction: tx, randomSeed: seed });
    const afterMaster = proofMasterchain(101, now, afterShard, config);
    let mode = '';
    const engine = new FakeLiteEngine(async request => {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(afterMaster);
      if (request.kind === 'liteServer.lookupBlock') {
        const master = request.id.seqno === 100 ? beforeMaster : afterMaster;
        return { id: master.id, headerProof: master.headerProof };
      }
      if (request.kind === 'liteServer.getAccountState') {
        const previous = request.id.seqno === 100;
        const shard = previous ? beforeShard : afterShard, master = previous ? beforeMaster : afterMaster;
        return { id: master.id, shardblk: shard.id, proof: shard.proof, shardProof: master.proof,
          state: previous ? before?.refs[0].toBoc() ?? Buffer.alloc(0) : example.after.refs[0].toBoc() };
      }
      if (request.kind === 'liteServer.getTransactions') return { ids: [mode === 'unbound-block' ? beforeShard.id : afterShard.id], transactions: tx.toBoc() };
      if (request.kind === 'liteServer.getBlock') {
        const block = request.id.workchain === -1 ? beforeMaster : afterShard;
        return { id: block.id, data: block.cell.toBoc() };
      }
      if (request.kind === 'liteServer.getConfigAll') return { id: beforeMaster.id, stateProof: beforeMaster.headerProof,
        configProof: merkleProof(beforeMaster.state).toBoc() };
      throw Error(`unexpected source replay query ${request.kind}`);
    });
    const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger: { info() {}, warn() {}, debug() {}, error() {} },
      peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }], engineFactory: () => engine });
    try {
      const replay = await source.getAccountStateAtTransaction(address.toRawString(), example.input.cursor, 101);
      assert.ok(Cell.fromBase64(replay.shardAccountBoc!).equals(example.after));
      assert.ok(Cell.fromBase64(replay.replayBoundary!.beforeShardAccountBoc).equals(before ?? empty));
      assert.equal(replay.anchor!.shardBlock.rootHashHex, afterShard.id.rootHash.toString('hex'));
      assert.equal(replay.anchor!.genUtime, now);
      const containingContext = { workchain: -1, shard: afterMaster.id.shard, seqno: 101,
        rootHashHex: afterMaster.id.rootHash.toString('hex'), fileHashHex: afterMaster.id.fileHash.toString('hex'), utime: now };
      assert.deepEqual(replay.sourceMasterchain, containingContext, 'Replay retains authenticated containing masterchain identity');
      const historical = await source.getAccountStateAtSeqno(address.toRawString(), 101);
      assert.deepEqual(historical.sourceMasterchain, containingContext, 'Historical account read retains the requested masterchain identity');
      assert.equal(historical.anchor!.shardBlock.seqno, 71, 'Masterchain context is not a shard sequence alias');
      if (!before) {
        const previous = await source.getAccountStateAtSeqno(address.toRawString(), 100);
        const raw = decodeOriginalTransaction(tx, address), zero = { lt: '0', hash: '0'.repeat(64) };
        const lookup = (older: AccountStateResponse, head = containingContext, successor = raw, storedZero?: LedgerStateSnapshot,
          replayOnly = false) => readLedgerTransactionState({
          async query(sql, params) {
            if (replayOnly && sql.startsWith('SELECT') && params?.[2] === raw.lt) return { rows: [{ snapshot: { seqno: 101, state: replay } }] };
            if (sql.startsWith('SELECT') && params?.[2] === '0' && storedZero) return { rows: [{ snapshot: storedZero }] };
            assert(!(sql.startsWith('INSERT') && params?.[2] === '0'), 'Account lifetimes must not share a persisted zero cursor');
            return { rows: [] };
          },
        }, {
          head: source.head.bind(source), getMasterchainSeqnoAtTime: async () => 101,
          getAccountStateAtTransaction: async () => { throw Error('fixture replay unavailable'); },
          async getAccountStateAtSeqno(_account, seqno) {
            if (seqno === 100 && !replayOnly) return older;
            if (seqno === 101) return historical;
            if (seqno > 101) return { ...previous, sourceMasterchain: { ...head, seqno } };
            throw Error('fixture block unavailable');
          },
        }, 'testnet', address.toRawString(), zero, head, { successor });
        const predecessor = await lookup(previous);
        assert.equal(previous.provenAbsent, true);
        assert.equal(previous.shardAccountBoc, undefined);
        assert.equal(predecessor?.seqno, 100, 'Ledger must recover the proven predecessor of the first transaction');
        assert.deepEqual(predecessor.state.anchor, previous.anchor);
        assert.deepEqual(predecessor.state.sourceMasterchain, previous.sourceMasterchain);
        assert.equal(predecessor.state.lastTxLt, '0');
        assert.equal(predecessor.state.lastTxHash, Buffer.alloc(32).toString('base64'));
        assert.deepEqual(predecessor.followingMasterchain, containingContext);
        assert.ok(Cell.fromBase64(predecessor.state.shardAccountBoc!).equals(empty));
        const checked = verifyOrderTransaction({ account: address.toRawString(), transactionBoc: tx.toBoc().toString('base64'),
          beforeShardAccountBoc: predecessor.state.shardAccountBoc!, afterShardAccountBoc: historical.shardAccountBoc! });
        assert.equal(checked.hash, tx.hash().toString('hex'));
        const anchor = previous.anchor!, master = previous.sourceMasterchain!;
        assert.equal(await lookup(previous, master, raw, predecessor), null, 'The first transaction is beyond this captured head');
        assert.equal(await lookup(previous, { ...containingContext, fileHashHex: '9'.repeat(64) }, raw, predecessor), null,
          'Cached absence must stay bound to its witnessed successor');
        assert.deepEqual(await lookup(previous, { ...containingContext, seqno: 300 }, raw, { ...predecessor, seqno: 210 }), predecessor,
          'After deletion the original transaction identifies its own lifetime');
        assert.equal(await lookup(previous, containingContext, { ...raw, hash: '7'.repeat(64) }), null);
        const replayed = await lookup(previous, containingContext, raw, undefined, true);
        assert.equal(replayed?.seqno, 101);
        assert.equal(replayed.state.shardAccountBoc, replay.replayBoundary!.beforeShardAccountBoc);
        const otherShard = address.hash[0] < 128 ? '-4611686018427387904' : '4611686018427387904';
        const invalid: Partial<AccountStateResponse>[] = [
          { provenAbsent: undefined }, { balance: '1' }, { accountState: 'frozen' }, { codeBoc: 'unexpected' }, { dataBoc: 'unexpected' },
          { shardAccountBoc: empty.toBoc().toString('base64') }, { lastTxLt: '0' }, { lastTxLt: '0', lastTxHash: '0'.repeat(64) },
          { anchor: undefined }, { sourceMasterchain: undefined }, { sourceMasterchain: { ...master, seqno: 99 } },
          { anchor: { ...anchor, genUtime: now + 1 } }, { anchor: { ...anchor, shardBlock: { ...anchor.shardBlock, shard: otherShard } } },
        ];
        for (const override of invalid) assert.equal(await lookup({ ...previous, ...override }), null, Object.keys(override).join(','));
        checks++; console.log('PASS ledger verifies the original first transaction from adjacent proof-bound archive states');
      }
      mode = 'unbound-block';
      await assert.rejects(source.getAccountStateAtTransaction(address.toRawString(), example.input.cursor, 101));
    } finally { await source.close(); }
  }
  await sourceBoundary(direct, null);
  await sourceBoundary(initialized, funded.after);
  checks++; console.log('PASS actual ChainSource returns final-block genesis boundaries only through complete synthetic MC/shard/config/account proof chain');
  console.log(`Historical genesis checks passed: ${checks}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
