/** After a start from an old trusted key block the source walks the chain of key blocks to the present, sixteen
 * links an answer. Whether that walk is over was the answering server's word (`complete`): a server that said so
 * without a link, or one that had stopped at an old block, ended it at the old key block. Every head proof was
 * then asked from there with the two seconds meant for one link, an honest answer of sixteen links missed them,
 * and the honest peer was benched for it. The walk now ends on what is proven: a block whose proven time is
 * recent, or every reachable peer standing at the same place. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Cell } from '@ton/core';
import { createLiteChainSource } from '../data/liteClientSource';
import { FakeLiteEngine, proofBlock } from './support/fakeLiteEngine';
import { encodeBlockProof, signedChain, testValidator, type SignedBlock, type SignedChain } from './support/signedChain';
import type { BlockLink } from '../data/chainProof';
import { ChainReadError, type ChainHead } from '../data/dataSource';

const logger = { info() {}, debug() {}, error() {}, warn() {} };
const now = Math.floor(Date.now() / 1_000);
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
/** One link of a block proof carries a validator set and its signatures: tens of kilobytes on mainnet, and an
 * answer of sixteen took 2 to 30 s to arrive at the developer's machine. Here an honest link costs this much. */
const LINK_MS = 150;

// Twenty key blocks, each signed by the validators of the one before and naming the next set, the oldest three
// weeks old; then the chain's last block, made a moment ago.
const sets = [['a', 'b', 'c', 'd'], ['e', 'f', 'g', 'h']].map(names => names.map(name => testValidator(name)));
const keys: SignedChain[] = [];
for (let index = 0; index < 20; index++) keys.push(signedChain({ keySeqno: 100 + 50 * index, utime: now - 86_400 * (21 - index), validators: sets[index % 2], parent: keys.at(-1) }));
const blockOf = (chain: SignedChain, seqno: number, utime: number): SignedBlock => {
  const cell = new Cell({ bits: proofBlock(1, utime, -1).cell.bits, refs: [chain.info(seqno, utime, false, chain.keyBlock.id.seqno).endCell(), Cell.EMPTY, Cell.EMPTY, Cell.EMPTY] });
  return { cell, id: { kind: 'tonNode.blockIdExt', workchain: -1, shard: '-9223372036854775808', seqno, rootHash: cell.hash(), fileHash: Buffer.alloc(32, 7) } };
};
const last = blockOf(keys.at(-1)!, 2_000, now);
/** Where a server that fell out of sync on the fourth day stopped. */
const STALE_KEY = 3, stale = blockOf(keys[STALE_KEY], 100 + 50 * STALE_KEY + 20, now - 86_400 * 17);
const headOf = (block: SignedBlock, utime: number): ChainHead => ({ workchain: -1, shard: block.id.shard, seqno: block.id.seqno, utime,
  rootHashHex: block.id.rootHash.toString('hex'), fileHashHex: block.id.fileHash.toString('hex') });
const claim = (block: SignedBlock, utime: number) => ({ kind: 'liteServer.masterchainInfoExt', mode: 0, version: 0, capabilities: '0', last: block.id, lastUtime: utime, now,
  stateRootHash: Buffer.alloc(32), init: { kind: 'tonNode.zeroStateIdExt', workchain: -1, rootHash: Buffer.alloc(32, 1), fileHash: Buffer.alloc(32, 2) } });

/** What a server whose chain ends at `tip`, a block after key block `newest`, answers: from the key block it is
 * asked from, along the key blocks, at most sixteen links. */
function proofFrom(request: any, newest: number, tip: SignedBlock): { bytes: Buffer; links: number } {
  let at = keys.findIndex(chain => chain.keyBlock.id.rootHash.equals(request.knownBlock.rootHash));
  if (at < 0 || at > newest) throw new Error('unknown block');
  if (request.targetBlock && !request.targetBlock.rootHash.equals(tip.id.rootHash)) throw new Error('unknown block');
  const steps: BlockLink[] = [];
  let complete = false;
  while (steps.length < 16 && !complete) {
    if (at === newest) { steps.push(keys[at].link(tip)); complete = true; }
    else { steps.push({ ...keys[at].link(keys[at + 1].keyBlock), toKeyBlock: true }); at++; }
  }
  return { bytes: encodeBlockProof({ complete, from: request.knownBlock, to: steps.at(-1)!.to, steps }), links: steps.length };
}
type Peer = FakeLiteEngine & { proofsAsked: number };
const peer = (handler: (request: any) => Promise<unknown>): Peer => {
  const engine = new FakeLiteEngine(async request => { if (request.kind === 'liteServer.getBlockProof') engine.proofsAsked++; return handler(request); }) as Peer;
  engine.provesHeads = false; engine.proofsAsked = 0;
  return engine;
};
/** A server in sync, at the far end of a slow line. */
const honest = () => peer(async request => {
  if (request.kind === 'liteServer.getMasterchainInfoExt') return claim(last, now);
  if (request.kind !== 'liteServer.getBlockProof') throw new Error(`unexpected query ${request.kind}`);
  const { bytes, links } = proofFrom(request, keys.length - 1, last);
  await sleep(LINK_MS * links);
  return bytes;
});
/** A server that stopped long ago and answers truthfully, and at once, for the chain it has. */
const stopped = () => peer(async request => {
  if (request.kind === 'liteServer.getMasterchainInfoExt') return claim(stale, now - 86_400 * 17);
  if (request.kind !== 'liteServer.getBlockProof') throw new Error(`unexpected query ${request.kind}`);
  return proofFrom(request, STALE_KEY, stale).bytes;
});
/** A server that answers every walk with "that is all", without a link, and claims no block of its own. */
const liar = () => peer(async request => {
  if (request.kind === 'liteServer.getBlockProof' && request.mode === 2) return encodeBlockProof({ complete: true, from: request.knownBlock, to: request.knownBlock, steps: [] });
  throw new Error('not served');
});

mkdirSync(resolve('.local'), { recursive: true });
const directory = mkdtempSync(join(resolve('.local'), 'chain-catch-up-'));
let run = 0;
function sourceFor(peers: FakeLiteEngine[]) {
  const statePath = join(directory, `chain-trust.${run++}.json`);
  const source = createLiteChainSource({ network: 'testnet', trust: { anchor: keys[0].keyBlock.id, statePath }, logger,
    peers: peers.map((_, port) => ({ host: '127.0.0.1', port: 1000 + port, publicKey: Buffer.alloc(32, port) })), engineFactory: row => peers[row.port - 1000] });
  /** The newest key block proven and saved. */
  const trusted = (): number => { try { return JSON.parse(readFileSync(statePath, 'utf8')).keyBlock.seqno; } catch { return keys[0].keyBlock.id.seqno; } };
  return { source, trusted };
}
/** Ask for the head as a service does, again after each failure, until it is served or `ms` have passed. */
async function headWithin(source: ReturnType<typeof sourceFor>['source'], ms: number): Promise<ChainHead | undefined> {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    try { return await source.head(); } catch { await sleep(100); }
  }
  return undefined;
}

async function main() {
  const newestKey = keys.at(-1)!.keyBlock.id.seqno, lastHead = headOf(last, now);
  const cases: Record<string, () => FakeLiteEngine[]> = {
    'a peer that ends the walk without a link': () => [liar(), honest()],
    'a peer that stopped at an old block': () => [stopped(), honest()],
    'three such peers before the one in sync': () => [liar(), stopped(), liar(), honest()],
  };
  for (const [label, make] of Object.entries(cases)) {
    const peers = make(), { source, trusted } = sourceFor(peers), inSync = peers.length - 1;
    try {
      const head = await headWithin(source, 12_000);
      assert.deepEqual(head, lastHead, `${label}: the walk goes on to the chain's last block`);
      assert.equal(trusted(), newestKey, `${label}: the newest key block is the trusted one`);
      assert.deepEqual(source.health().peers.map(row => row.open), peers.map(() => false), `${label}: no peer was benched`);
      // Twenty key blocks are two answers, and the head one link more: the peer in sync is asked for nothing else.
      assert.ok((peers[inSync] as Peer).proofsAsked <= 4, `${label}: ${(peers[inSync] as Peer).proofsAsked} proofs asked of the peer in sync`);
      // A current read is served on the same footing.
      assert.deepEqual(await source.head({ current: true }), lastHead, `${label}: the block is current`);
    } finally { await source.close(); }
  }

  // A chain that stands still (a stopped local network, an outage) has no recent block to prove. Its peers all
  // end at the same place, none leads further, and its last block is the head it has: old, and not current.
  for (const count of [1, 2, 5]) {
    const peers = Array.from({ length: count }, stopped), { source, trusted } = sourceFor(peers);
    try {
      assert.deepEqual(await headWithin(source, 5_000), headOf(stale, now - 86_400 * 17), `${count} standing: the old block is the head`);
      assert.equal(trusted(), keys[STALE_KEY].keyBlock.id.seqno);
      await assert.rejects(source.head({ current: true }), `${count} standing: an old block is not current`);
      assert.deepEqual(source.health().peers.map(row => row.open), peers.map(() => false), `${count} standing: no peer was benched`);
    } finally { await source.close(); }
  }

  // A peer that answers a walk with neither its end nor a step further sent no proof at all: it is benched, and
  // the walk goes on with the others.
  {
    const idle = peer(async request => {
      if (request.kind === 'liteServer.getBlockProof') return encodeBlockProof({ complete: false, from: request.knownBlock, to: request.knownBlock, steps: [] });
      throw new Error('not served');
    });
    const peers = [idle, honest()], { source, trusted } = sourceFor(peers);
    try {
      assert.deepEqual(await headWithin(source, 12_000), lastHead);
      assert.equal(trusted(), newestKey);
      assert.deepEqual(source.health().peers.map(row => row.open), [true, false], 'the peer that proved nothing is benched');
    } finally { await source.close(); }
  }
  // The same of a head: a peer that claims a block and answers with neither the block nor a later key block has
  // proven nothing. It used to count as a chain too long for one answer, which costs a peer nothing.
  {
    const empty = peer(async request => {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return claim(last, now);
      if (request.kind !== 'liteServer.getBlockProof') throw new Error('not served');
      return encodeBlockProof({ complete: request.mode === 2, from: request.knownBlock, to: request.knownBlock, steps: [] });
    });
    const peers = [empty, honest()], { source } = sourceFor(peers);
    try {
      assert.deepEqual(await headWithin(source, 12_000), lastHead, 'the block the other peer proves is the head');
      assert.deepEqual(source.health().peers.map(row => row.open), [true, false], 'the peer that proved nothing of its claim is benched');
    } finally { await source.close(); }
  }

  // The chain stands still only when every configured peer says so. A peer that is not connected has said
  // nothing: while it is away, the one connected peer cannot end the walk at the old key block with "that is
  // all" and then have a real but old block of its own served as the head.
  {
    const early = blockOf(keys[0], 120, now - 86_400 * 21 + 60);
    const lone = peer(async request => {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return claim(early, now - 86_400 * 21 + 60);
      if (request.kind !== 'liteServer.getBlockProof') throw new Error('not served');
      if (request.mode === 2) return encodeBlockProof({ complete: true, from: request.knownBlock, to: request.knownBlock, steps: [] });
      return encodeBlockProof({ complete: true, from: request.knownBlock, to: early.id, steps: [keys[0].link(early)] });
    });
    const away = honest(); away.ready = false;
    const peers = [lone, away], { source, trusted } = sourceFor(peers);
    try {
      await assert.rejects(source.head(), (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable',
        'one connected peer does not decide that the chain stands still');
      assert.equal(await headWithin(source, 1_500), undefined, 'and its old block is not served while the other peer is away');
      assert.equal(source.health().head, null);
      assert.equal(lone.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length, 0, 'it was asked for no claim');
      assert.equal(trusted(), keys[0].keyBlock.id.seqno);
      assert.deepEqual(source.health().peers.map(row => row.open), [false, false], 'standing is no fault');
      away.ready = true; away.emit('ready');
      assert.deepEqual(await headWithin(source, 12_000), lastHead, 'the peer that connects leads on to the chain\'s last block');
      assert.equal(trusted(), newestKey);
    } finally { await source.close(); }
  }
  // Nor has a peer that is benched: here for a proof that did not verify.
  {
    const forger = peer(async request => {
      if (request.kind === 'liteServer.getBlockProof') return Buffer.from('not a block proof');
      throw new Error('not served');
    });
    const peers = [forger, stopped()], { source } = sourceFor(peers);
    try {
      assert.equal(await headWithin(source, 1_500), undefined, 'a standing peer beside a benched one decides nothing');
      assert.deepEqual(source.health().peers.map(row => row.open), [true, false]);
      assert.equal(source.health().head, null);
    } finally { await source.close(); }
  }
  console.log('chain catch-up: the walk ends on a proven recent block or on every peer standing, never on a server\'s word');
}
void main().then(() => rmSync(directory, { recursive: true, force: true }), error => { rmSync(directory, { recursive: true, force: true }); console.error(error); process.exitCode = 1; });
