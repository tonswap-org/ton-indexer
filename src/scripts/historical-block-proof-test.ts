/** Which masterchain block has a sequence number is a lite server's word. A server that names a block of its own
 * making, with a state of its own making under it, used to be believed: every proof below that block verifies,
 * because the forged block is their root. The source now reads at such a block only after the peer that named it
 * proved it an ancestor of the proven head, and a liar gets nowhere. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beginCell, Cell, Dictionary, loadShardAccount } from '@ton/core';
import { createLiteChainSource } from '../data/liteClientSource';
import { ChainReadError, type ChainHead } from '../data/dataSource';
import { decodeBlockProof } from '../data/chainProof';
import { ancestorProof, FakeLiteEngine, headProof, isAncestorProofRequest, isHeadProofRequest, masterAnswer, merkleProof, proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { encodeBlockProof, TEST_TRUST } from './support/signedChain';

const logger = { info() {}, debug() {}, error() {}, warn() {} };
const now = Math.floor(Date.now() / 1_000);
const original = Cell.fromBoc(readFileSync(join(__dirname, 'fixtures/perps-intermediate-state/predecessor.boc')))[0];
const account = original.refs[0], address = loadShardAccount(original.beginParse()).account!.addr;
const accountsOf = (envelope: Cell | null) => {
  const accounts = Dictionary.empty(Dictionary.Keys.BigUint(256), {
    serialize: (cell: Cell, builder: ReturnType<typeof beginCell>) => { builder.storeUint(0, 5).storeCoins(0).storeBit(false).storeSlice(cell.beginParse()); },
    parse: () => { throw new Error('write only'); },
  });
  if (envelope) accounts.set(BigInt(`0x${address.hash.toString('hex')}`), envelope);
  return beginCell().storeDict(accounts).storeUint(0, 5).storeCoins(0).storeBit(false).endCell();
};
const headOf = (block: ReturnType<typeof proofBlock>, utime: number): ChainHead => ({ workchain: -1, shard: block.id.shard, seqno: block.id.seqno, utime,
  rootHashHex: block.id.rootHash.toString('hex'), fileHashHex: block.id.fileHash.toString('hex') });

// The liar's own block 100: a state in which the account exists and holds funds, a configuration of its choice,
// and a later block of its own that lists it. All of it is consistent, and none of it is on the chain.
const forgedConfig = beginCell().storeUint(0xdead, 16).endCell();
const forgedShard = proofBlock(80, now - 20, 0, { accounts: accountsOf(original) });
const forged = proofMasterchain(100, now - 19, forgedShard, forgedConfig), forgedHead = headOf(forged, now - 19);
const forgedLater = proofMasterchain(102, now, forgedShard, forgedConfig);
// The chain: at block 100 the account does not exist. Blocks 101 and 102 list this block 100 as their ancestor.
const realConfig = beginCell().storeUint(0xc0f1, 16).endCell();
const realShard = proofBlock(80, now - 20, 0, { accounts: accountsOf(null) });
const real = proofMasterchain(100, now - 19, realShard, realConfig), realHead = headOf(real, now - 19);
const middle = proofMasterchain(101, now - 10, realShard, realConfig);
const tip = proofMasterchain(102, now, realShard, realConfig), tipHead = headOf(tip, now);
assert.ok(!forged.id.rootHash.equals(real.id.rootHash));

const isForged = (id: { rootHash: Buffer }) => id.rootHash.equals(forged.id.rootHash);
const byId = (id: { rootHash: Buffer }) => [forged, forgedLater, real, middle, tip].find(block => block.id.rootHash.equals(id.rootHash))!;
function serve(request: any, lookup: typeof real): unknown {
  if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(tip);
  if (request.kind === 'liteServer.lookupBlock') {
    const block = request.id.seqno === 100 ? lookup : request.id.seqno === 101 ? middle : tip;
    return { id: block.id, headerProof: block.headerProof };
  }
  if (request.kind === 'liteServer.getAccountState') return isForged(request.id)
    ? { id: forged.id, shardblk: forgedShard.id, state: account.toBoc(), proof: forgedShard.proof, shardProof: forged.proof }
    : { id: request.id, shardblk: realShard.id, state: Buffer.alloc(0), proof: realShard.proof, shardProof: byId(request.id).proof };
  if (request.kind === 'liteServer.getBlock') return { id: request.id, data: byId(request.id).cell.toBoc() };
  if (request.kind === 'liteServer.getConfigAll') return { id: request.id, stateProof: byId(request.id).headerProof, configProof: merkleProof(byId(request.id).state).toBoc() };
  throw new Error(`unexpected query ${request.kind}`);
}
const honestPeer = () => new FakeLiteEngine(async request => serve(request, real));
/** Names its own block 100 and answers the request to prove it with `prove`. */
function lyingPeer(prove: (request: any) => unknown) {
  const peer = new FakeLiteEngine(async request => {
    if (isHeadProofRequest(request)) return headProof(request);
    if (isAncestorProofRequest(request)) return isForged(request.targetBlock) ? prove(request) : ancestorProof(request);
    return serve(request, forged);
  });
  peer.provesHeads = false;
  return peer;
}
const sourceFor = (...peers: FakeLiteEngine[]) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
  peers: peers.map((_, port) => ({ host: '127.0.0.1', port: 1000 + port, publicKey: Buffer.alloc(32) })), engineFactory: peer => peers[peer.port - 1000] });
const readsAtForged = (...peers: FakeLiteEngine[]) => peers.flatMap(peer => peer.requests)
  .filter(row => row.request.kind !== 'liteServer.lookupBlock' && row.request.kind !== 'liteServer.getBlockProof' && row.request.id && isForged(row.request.id)).length;
const lookups = (...peers: FakeLiteEngine[]) => peers.flatMap(peer => peer.requests).filter(row => row.request.kind === 'liteServer.lookupBlock').length;
const unavailable = (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable';

/** The real link from the head to the real block 100, for a liar to bend. */
const realLink = () => decodeBlockProof(ancestorProof({ knownBlock: tip.id, targetBlock: real.id }));
const proofs: Record<string, { prove: (request: any) => unknown; forgery: boolean }> = {
  'refuses to prove it': { forgery: false, prove: () => { throw new Error('no proof'); } },
  'proves the real block instead': { forgery: true, prove: request => ancestorProof({ ...request, targetBlock: real.id }) },
  'relabels the real link with its block': { forgery: true, prove: () => {
    const answer = realLink(); answer.to = forged.id; answer.steps[0].to = forged.id; return encodeBlockProof(answer); } },
  'puts its own header under the real link': { forgery: true, prove: () => {
    const answer = realLink(); answer.to = forged.id; answer.steps[0].to = forged.id; answer.steps[0].destProof = forged.headerProof; return encodeBlockProof(answer); } },
  'leads back from its own later block': { forgery: true, prove: () => ancestorProof({ knownBlock: forgedLater.id, targetBlock: forged.id }) },
  'relabels its own link as leaving the head': { forgery: true, prove: () => {
    const answer = decodeBlockProof(ancestorProof({ knownBlock: forgedLater.id, targetBlock: forged.id }));
    answer.from = tip.id; answer.steps[0].from = tip.id; return encodeBlockProof(answer); } },
  'puts its own state under the head': { forgery: true, prove: () => {
    const answer = decodeBlockProof(ancestorProof({ knownBlock: forgedLater.id, targetBlock: forged.id })), link = answer.steps[0];
    answer.from = tip.id; link.from = tip.id; link.proof = merkleProof(tip.cell).toBoc(); return encodeBlockProof(answer); } },
  'answers without a link': { forgery: true, prove: () => encodeBlockProof({ complete: true, from: tip.id, to: forged.id, steps: [] }) },
  'answers that its proof is not complete': { forgery: true, prove: () => { const answer = realLink(); answer.complete = false; return encodeBlockProof(answer); } },
  'sends bytes that are no proof': { forgery: true, prove: () => Buffer.from('not a block proof') },
};

async function main() {
  // The honest chain alone: every historical read is served, and a block proven once is not asked for again.
  {
    const peer = honestPeer(), source = sourceFor(peer);
    try {
      assert.deepEqual(await source.getMasterchainHeadAtSeqno(100), realHead);
      assert.equal(lookups(peer), 1);
      const state = await source.getAccountStateAtSeqno(address.toRawString(), 100);
      assert.equal(state.provenAbsent, true); assert.deepEqual(state.sourceMasterchain, realHead);
      assert.ok(Cell.fromBase64((await source.getConfig({ at: realHead })).configBoc).equals(realConfig));
      assert.equal(lookups(peer), 1, 'a proven block is kept');
      assert.deepEqual(await source.getMasterchainHeadAtSeqno(102), tipHead);
      assert.equal(lookups(peer), 1, 'the head needs no lookup');
      await assert.rejects(source.getMasterchainHeadAtSeqno(103), unavailable, 'a block after the proven head is not served');
      await assert.rejects(source.getMasterchainHeadAtSeqno(0));
    } finally { await source.close(); }
  }

  for (const [label, { prove, forgery }] of Object.entries(proofs)) {
    // Alone, the liar serves nothing at its block: not the block, not the state under it, not its configuration.
    const alone = lyingPeer(prove), lonely = sourceFor(alone);
    try {
      assert.deepEqual(await lonely.head(), tipHead, `${label}: the proven head`);
      await assert.rejects(lonely.getMasterchainHeadAtSeqno(100), unavailable, `${label}: an unproven block is not a head`);
      await assert.rejects(lonely.getAccountStateAtSeqno(address.toRawString(), 100), unavailable, `${label}: no state is read at it`);
      await assert.rejects(lonely.getAccountStateAtTransaction(address.toRawString(), { lt: '5', hash: '00'.repeat(32) }, 101), `${label}: no replay starts at it`);
      await assert.rejects(lonely.getConfig({ at: forgedHead }), `${label}: its configuration is not served`);
      await assert.rejects(lonely.getRecoveryProofAnchor(address.toRawString(), { at: forgedHead }), `${label}: it anchors no recovery proof`);
      assert.equal(readsAtForged(alone), 0, `${label}: nothing was read at the forged block`);
      assert.equal(lonely.health().peers[0].open, forgery, `${label}: a proof that does not verify benches its peer`);
      assert.deepEqual(await lonely.getMasterchainHeadAtSeqno(102), tipHead, `${label}: the proven head is still served`);
    } finally { await lonely.close(); }

    // Beside an honest peer, the liar is passed over and the chain's block 100 is served.
    const liar = lyingPeer(prove), honest = honestPeer(), source = sourceFor(liar, honest);
    try {
      assert.deepEqual(await source.head(), tipHead);
      assert.equal(liar.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length, 1, `${label}: the liar is asked first`);
      assert.deepEqual(await source.getMasterchainHeadAtSeqno(100), realHead, `${label}: the block of the chain, from the peer that can prove it`);
      // A forger is benched at once; a peer that only failed to prove is asked again and passed over.
      assert.equal(lookups(liar), forgery ? 1 : 2, `${label}: the liar named its block`);
      const state = await source.getAccountStateAtSeqno(address.toRawString(), 100);
      assert.equal(state.provenAbsent, true, `${label}: the account as the chain has it`);
      assert.equal(state.balance, '0'); assert.deepEqual(state.sourceMasterchain, realHead);
      assert.ok(Cell.fromBase64((await source.getConfig({ at: realHead })).configBoc).equals(realConfig));
      await assert.rejects(source.getConfig({ at: forgedHead }), `${label}: a caller's label for the forged block is refused`);
      assert.equal(readsAtForged(liar, honest), 0, `${label}: nothing was read at the forged block`);
      assert.deepEqual(source.health().peers.map(row => row.open), [forgery, false], `${label}: only a forger is benched`);
    } finally { await source.close(); }
  }
  console.log(`historical masterchain blocks: ${Object.keys(proofs).length} ways to name an unproven block serve nothing at it`);
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
