import assert from 'node:assert/strict';
import { Cell } from '@ton/core';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { decodeBlockProof, isProvenBlock, verifyBlockProof, type BlockLink, type BlockProofAnswer } from '../data/chainProof';
import { ChainTrust, loadChainTrust, SupersededKeyBlockError } from '../data/chainTrust';
import { sameProofBlock, type ProofBlockId } from '../data/liteProof';
import { PUBLIC_RPC_ZERO_STATES } from '../api/rpcNetwork';
import { proofBlock } from './support/fakeLiteEngine';
import { encodeBlockProof, signedChain, testValidator, TEST_CHAIN, type SignedBlock, type SignedChain } from './support/signedChain';

/** Real `liteServer.getBlockProof` answers of public lite servers (recapture/chainProofFixtures.ts). `anchor` is
 * the network's published init block; `keyBlock` was reached from it by verified proofs at capture time. */
type Plain = { seqno: number; rootHash: string; fileHash: string };
type Fixture = { network: 'mainnet' | 'testnet'; capturedAt: string; anchor: Plain; keyBlock: Plain;
  cases: Record<string, { known: Plain; target?: Plain; answer: string }> };
const fixture = (network: string) => JSON.parse(gunzipSync(readFileSync(join(__dirname, 'fixtures/chain-proof', `${network}.json.gz`))).toString()) as Fixture;
const block = (plain: Plain): ProofBlockId => ({ workchain: -1, shard: '-9223372036854775808', seqno: plain.seqno,
  rootHash: Buffer.from(plain.rootHash, 'hex'), fileHash: Buffer.from(plain.fileHash, 'hex') });
const copy = (answer: BlockProofAnswer): BlockProofAnswer => decodeBlockProof(encodeBlockProof(answer));
const forward = (link: BlockLink) => { assert.equal(link.kind, 'forward'); return link as BlockLink & { kind: 'forward' }; };
/** `change` forges one thing in a copy of a real answer; the verifier must refuse it for that reason. */
const refused = (trusted: ProofBlockId, answer: BlockProofAnswer, reason: RegExp, change: (answer: BlockProofAnswer) => void) => {
  const forged = copy(answer); change(forged);
  assert.throws(() => verifyBlockProof(trusted, forged), reason);
};
const flip = (bytes: Buffer, index = 0) => { bytes[index] ^= 1; };

function realChain(network: 'mainnet' | 'testnet', firstKind: 'ordinary' | 'simplex') {
  const data = fixture(network), anchor = block(data.anchor), key = block(data.keyBlock);
  const bytes = (name: string) => Buffer.from(data.cases[name].answer, 'base64');
  const answer = (name: string) => decodeBlockProof(bytes(name));
  assert.equal(data.network, network);
  // The anchor is the one this service is configured with, not one the fixture chose.
  assert.ok(sameProofBlock(anchor, loadChainTrust(network, undefined).anchor));
  // The test encoder writes the server's bytes exactly, so forged answers below differ only where they say.
  for (const name of Object.keys(data.cases)) assert.ok(encodeBlockProof(answer(name)).equals(bytes(name)), `${network} ${name} round trip`);

  // The published init block to the next key block: validators of the init block sign it.
  const step = answer('init-step'), stepProof = verifyBlockProof(anchor, step);
  assert.equal(step.steps.length, 1); assert.equal(forward(step.steps[0]).signatures.kind, firstKind);
  assert.ok(stepProof.complete && stepProof.block && stepProof.block === stepProof.keyBlock && isProvenBlock(stepProof.block));
  assert.ok(stepProof.block.keyBlock && sameProofBlock(stepProof.block.id, block(data.cases['init-step'].target!)));
  assert.equal(stepProof.block.prevKeyBlockSeqno, anchor.seqno);

  // The newest key block to the server's last block, twice.
  const a = answer('head-a'), b = answer('head-b'), headA = verifyBlockProof(key, a), headB = verifyBlockProof(key, b);
  const captured = Math.floor(Date.parse(data.capturedAt) / 1_000);
  for (const head of [headA, headB]) {
    assert.ok(head.complete && head.block && !head.keyBlock && isProvenBlock(head.block) && Object.isFrozen(head.block));
    assert.equal(head.block.prevKeyBlockSeqno, key.seqno); assert.equal(head.block.keyBlock, false);
    assert.ok(Math.abs(head.block.utime - captured) < 120, 'the proven head was current when captured');
  }
  assert.ok(headA.block!.id.seqno < headB.block!.id.seqno && headA.block!.utime <= headB.block!.utime);
  assert.equal(forward(a.steps[0]).signatures.kind, 'simplex');

  // Backwards from a proven block to its key block through that block's state, and on to a later block.
  const back = answer('back'), backProof = verifyBlockProof(headA.block!.id, back);
  assert.deepEqual(back.steps.map(link => link.kind), ['back']);
  assert.ok(backProof.block?.keyBlock && backProof.block === backProof.keyBlock && sameProofBlock(backProof.block.id, key));
  // The forward link leaves the key block before block A, whose validators signed block A itself: that key block,
  // which block A's proven header names, is the floor. Without it a forward link below the trusted block is
  // refused, and so is one below any later floor.
  const mixed = answer('back-forward');
  assert.deepEqual(mixed.steps.map(link => link.kind), ['back', 'forward']);
  assert.equal(headA.block!.prevKeyBlockSeqno, key.seqno); assert.equal(mixed.steps[1].from.seqno, key.seqno);
  assert.throws(() => verifyBlockProof(headA.block!.id, mixed), /older than the newest trusted key block/);
  assert.throws(() => verifyBlockProof(headA.block!.id, mixed, undefined, key.seqno + 1), /older than the newest trusted key block/);
  const mixedProof = verifyBlockProof(headA.block!.id, mixed, undefined, headA.block!.prevKeyBlockSeqno);
  assert.ok(mixedProof.block && sameProofBlock(mixedProof.block.id, headB.block!.id) && mixedProof.block.utime === headB.block!.utime);
  assert.ok(mixedProof.keyBlock && sameProofBlock(mixedProof.keyBlock.id, key));

  // Signatures: each one valid, from the proven validators, counted once, more than two thirds by weight.
  for (const [trusted, real] of [[anchor, step], [key, a]] as const) {
    const kind = forward(real.steps[0]).signatures.kind;
    refused(trusted, real, /Invalid block signature/, forged => flip(forward(forged.steps[0]).signatures.signatures[0].signature, 17));
    refused(trusted, real, /Invalid block signature/, forged => { forward(forged.steps[0]).signatures.signatures[0].signature = Buffer.alloc(64); });
    refused(trusted, real, /unknown validator/, forged => flip(forward(forged.steps[0]).signatures.signatures[0].nodeIdShort));
    refused(trusted, real, /Repeated block signature/, forged => { const rows = forward(forged.steps[0]).signatures.signatures; rows[rows.length - 1] = rows[0]; });
    refused(trusted, real, /too little weight|Invalid number/, forged => { forward(forged.steps[0]).signatures.signatures.length = 0; });
    refused(trusted, real, /too little weight/, forged => { forward(forged.steps[0]).signatures.signatures.length = 1; });
    // Signatures removed one at a time: accepted while the rest outweigh two thirds, refused from then on for weight alone.
    const total = forward(real.steps[0]).signatures.signatures.length;
    let accepted = 0;
    for (let kept = total; kept >= 1; kept--) {
      const partial = copy(real); forward(partial.steps[0]).signatures.signatures.length = kept;
      try { verifyBlockProof(trusted, partial); assert.equal(accepted, total - kept, 'acceptance is monotonic in the signatures present'); accepted++; }
      catch (error) { assert.match((error as Error).message, /too little weight/); }
    }
    assert.ok(accepted >= 1 && accepted < total, `${network} ${kind}: some but not all subsets carry enough weight`);
    // The validator-set hash and catchain sequence number the signatures state must be the proven set's.
    refused(trusted, real, /are not those of block/, forged => { forward(forged.steps[0]).signatures.validatorSetHash ^= 1; });
    refused(trusted, real, /are not those of block/, forged => { forward(forged.steps[0]).signatures.catchainSeqno += 1; });
    // The signed block id includes the file hash.
    refused(trusted, real, kind === 'ordinary' ? /Invalid block signature/ : /candidate of another block/, forged => {
      const link = forged.steps[0]; link.to = { ...link.to, fileHash: Buffer.from(link.to.fileHash) }; flip(link.to.fileHash); forged.to = link.to;
    });
  }
  // A candidate signed for one block does not vouch for another block of the same validators.
  refused(key, a, /candidate of another block/, forged => { forward(forged.steps[0]).signatures = forward(b.steps[0]).signatures; });
  const simplex = forward(a.steps[0]).signatures;
  assert.equal(simplex.kind, 'simplex');
  refused(key, a, /Invalid block signature/, forged => { const set = forward(forged.steps[0]).signatures; if (set.kind === 'simplex') set.slot += 1; });
  refused(key, a, /Invalid block signature/, forged => { const set = forward(forged.steps[0]).signatures; if (set.kind === 'simplex') flip(set.sessionId); });
  refused(key, a, /Invalid block signature|consensus candidate|Truncated|Trailing/, forged => { const set = forward(forged.steps[0]).signatures; if (set.kind === 'simplex') flip(set.candidate, set.candidate.length - 1); });

  // The wrong validator set: the init block's validators cannot vouch for today's block.
  refused(anchor, a, /are not those of block/, forged => {
    const link = forward(forged.steps[0]); link.from = anchor; link.proof = step.steps[0].proof; forged.from = anchor;
  });
  // Nor does a forward link lead to an older block.
  refused(key, step, /wrong direction/, forged => {
    const link = forward(forged.steps[0]); link.from = key; link.proof = a.steps[0].proof; forged.from = key;
  });
  // A source proof that is not of the trusted block, and one that is not of a key block.
  refused(key, a, /Proof is not of block/, forged => { forged.steps[0].proof = step.steps[0].proof; });
  refused(headA.block!.id, a, /must leave a key block/, forged => {
    const link = forged.steps[0]; link.from = headA.block!.id; link.proof = a.steps[0].destProof; forged.from = link.from;
    link.to = b.to; link.destProof = b.steps[0].destProof; forward(link).signatures = forward(b.steps[0]).signatures; forged.to = b.to;
  });

  // A proof of another block than the one claimed.
  refused(key, a, /does not end at its declared block/, forged => { forged.to = b.to; });
  refused(key, a, /Proof is not of block/, forged => { forged.steps[0].to = b.to; forged.to = b.to; });
  refused(key, a, /Proof is not of block/, forged => { forged.steps[0].destProof = b.steps[0].destProof; });
  refused(key, a, /Block header is not that of masterchain block|Proof is not of block/, forged => { const to = { ...forged.steps[0].to, seqno: forged.steps[0].to.seqno + 1 }; forged.steps[0].to = to; forged.to = to; });
  refused(headB.block!.id, a, /does not start at the trusted block/, () => {});
  refused(key, a, /links do not join/, forged => { forged.from = key; forged.steps[0].from = anchor; });
  refused(key, a, /misstates its key block/, forged => { forged.steps[0].toKeyBlock = true; });
  refused(anchor, step, /misstates its key block/, forged => { forged.steps[0].toKeyBlock = false; });
  assert.throws(() => verifyBlockProof({ ...key, workchain: 0 }, a), /masterchain/);

  // A broken Merkle link backwards: another destination, another state, another source header.
  refused(headA.block!.id, back, /is not an ancestor/, forged => { const to = { ...forged.steps[0].to, rootHash: anchor.rootHash }; forged.steps[0].to = to; forged.to = to; });
  refused(headA.block!.id, back, /is not an ancestor/, forged => { const to = { ...forged.steps[0].to, fileHash: anchor.fileHash }; forged.steps[0].to = to; forged.to = to; });
  refused(headA.block!.id, back, /is not an ancestor|pruned|Proof is not of block|Block header/, forged => { const to = { ...forged.steps[0].to, seqno: forged.steps[0].to.seqno - 1 }; forged.steps[0].to = to; forged.to = to; });
  refused(headA.block!.id, back, /Proof is not of block/, forged => { forged.steps[0].proof = b.steps[0].destProof; });
  refused(headB.block!.id, back, /Proof is not of block/, forged => { forged.from = headB.block!.id; forged.steps[0].from = headB.block!.id; });
  refused(headB.block!.id, back, /State is not committed/, forged => {
    // The state of block A under the header of block B.
    forged.from = headB.block!.id; forged.steps[0].from = headB.block!.id; forged.steps[0].proof = b.steps[0].destProof;
  });
  refused(headA.block!.id, back, /Proof is not of block/, forged => { forged.steps[0].destProof = a.steps[0].destProof; });
  // Any single flipped bit in a proof's cells changes a hash on the path to the trusted root (or breaks the encoding).
  for (const field of ['proof', 'destProof', 'stateProof'] as const) {
    const forged = copy(back), bytes = (forged.steps[0] as BlockLink & { kind: 'back' })[field];
    flip(bytes, bytes.length - 40);
    assert.throws(() => verifyBlockProof(headA.block!.id, forged), `${network} back link ${field}`);
  }
  for (const field of ['proof', 'destProof'] as const) {
    const forged = copy(a), bytes = forged.steps[0][field];
    flip(bytes, bytes.length - 40);
    assert.throws(() => verifyBlockProof(key, forged), `${network} forward link ${field}`);
  }
  const refusedMixed = (reason: RegExp, change: (answer: BlockProofAnswer) => void) => {
    const forged = copy(mixed); change(forged);
    assert.throws(() => verifyBlockProof(headA.block!.id, forged, undefined, headA.block!.prevKeyBlockSeqno), reason);
  };
  refusedMixed(/links do not join/, forged => { forged.steps.shift(); });
  refusedMixed(/does not end at its declared block/, forged => { forged.steps.pop(); });
  refusedMixed(/Invalid block signature/, forged => flip(forward(forged.steps[1]).signatures.signatures[0].signature, 17));
  assert.throws(() => verifyBlockProof(key, a, undefined, -1), /Invalid key block floor/);

  // The server's bytes are read strictly.
  const raw = bytes('head-a');
  assert.throws(() => decodeBlockProof(Buffer.concat([raw, Buffer.alloc(4)])), /Trailing bytes/);
  assert.throws(() => decodeBlockProof(raw.subarray(0, raw.length - 4)), /Truncated/);
  assert.throws(() => decodeBlockProof(Buffer.concat([Buffer.alloc(4), raw.subarray(4)])), /Not a block proof answer/);
  const unknownLink = Buffer.from(raw); unknownLink.writeUInt32LE(0x12345678, 4 + 4 + 80 + 80 + 4);
  assert.throws(() => decodeBlockProof(unknownLink), /Unknown link/);
  const badBool = Buffer.from(raw); badBool.writeUInt32LE(1, 4);
  assert.throws(() => decodeBlockProof(badBool), /Invalid boolean/);
  const manyLinks = Buffer.from(raw); manyLinks.writeUInt32LE(0x7fffffff, 4 + 4 + 80 + 80);
  assert.throws(() => decodeBlockProof(manyLinks), /Truncated/);
  return { data, anchor, key, answer, bytes, headA: headA.block!, headB: headB.block! };
}

function manyLinks() {
  // What a server sends first from the published init block: 16 links, each to the next key block, not complete.
  const { anchor, answer, bytes } = realChain('testnet', 'simplex');
  const many = answer('init-many'), proof = verifyBlockProof(anchor, many);
  assert.equal(many.steps.length, 16); assert.equal(many.complete, false); assert.equal(proof.complete, false);
  assert.ok(many.steps.every(link => link.kind === 'forward' && link.toKeyBlock));
  assert.ok(proof.keyBlock && proof.keyBlock === proof.block && sameProofBlock(proof.keyBlock.id, many.to));
  for (let index = 1; index < many.steps.length; index++) {
    refused(anchor, many, index < many.steps.length - 1 ? /links do not join/ : /does not end at its declared block/, forged => { forged.steps.splice(index, 1); });
    refused(anchor, many, /Invalid block signature/, forged => flip(forward(forged.steps[index]).signatures.signatures[0].signature));
  }
  refused(anchor, many, /does not end at its declared block/, forged => { forged.steps.pop(); });
  // Trust follows the proofs forward and is kept across restarts, for this network and anchor only.
  mkdirSync(resolve('.local'), { recursive: true });
  const directory = mkdtempSync(join(resolve('.local'), 'chain-trust-'));
  try {
    const options = loadChainTrust('testnet', undefined, directory);
    assert.equal(options.statePath, join(directory, 'chain-trust.testnet.json'));
    const trust = new ChainTrust('testnet', options);
    assert.ok(sameProofBlock(trust.keyBlock(), anchor) && !trust.provenKeyBlock());
    const forged = copy(many); flip(forward(forged.steps[15]).signatures.signatures[0].signature);
    assert.throws(() => trust.verify(anchor, encodeBlockProof(forged)), /Invalid block signature/);
    assert.ok(sameProofBlock(trust.keyBlock(), anchor), 'a refused proof moves nothing, not even by its valid links');
    assert.equal(trust.verify(anchor, bytes('init-many')).complete, false);
    assert.ok(sameProofBlock(trust.keyBlock(), many.to) && trust.provenKeyBlock()?.id === trust.keyBlock());
    // A proof asked from a key block that has since been replaced is refused, and moves nothing.
    assert.throws(() => trust.verify(anchor, bytes('init-step')), SupersededKeyBlockError);
    assert.ok(sameProofBlock(trust.keyBlock(), many.to));
    const restarted = new ChainTrust('testnet', options);
    assert.ok(sameProofBlock(restarted.keyBlock(), many.to) && !restarted.provenKeyBlock());
    assert.ok(sameProofBlock(new ChainTrust('mainnet', options).keyBlock(), anchor), 'another network ignores the saved state');
    const moved = { ...options, anchor: many.steps[0].to };
    assert.ok(sameProofBlock(new ChainTrust('testnet', moved).keyBlock(), many.steps[0].to), 'another anchor ignores the saved state');
    writeFileSync(options.statePath!, '{"network":"testnet"');
    assert.ok(sameProofBlock(new ChainTrust('testnet', options).keyBlock(), anchor), 'unreadable saved state falls back to the anchor');
    // A second thread of the service adopts what the first one proved.
    const first = new ChainTrust('testnet', options), second = new ChainTrust('testnet', options);
    first.verify(anchor, bytes('init-step'));
    second.adoptSaved();
    assert.ok(sameProofBlock(second.keyBlock(), many.steps[0].to) && !second.provenKeyBlock());
    // From there, one link at a time, as a caught-up service follows new key blocks.
    for (let index = 1; index < many.steps.length; index++) {
      const from = many.steps[index].from, to = many.steps[index].to;
      assert.throws(() => second.verify(from, encodeBlockProof({ complete: true, from, to, steps: [many.steps[index]] }), many.steps[0].to), /not of the block asked for/);
      const chain = second.verify(from, encodeBlockProof({ complete: true, from, to, steps: [many.steps[index]] }), to);
      assert.ok(chain.complete && chain.block === chain.keyBlock && sameProofBlock(second.keyBlock(), to) && second.provenKeyBlock() === chain.keyBlock);
      assert.throws(() => second.verify(from, encodeBlockProof({ complete: true, from, to, steps: [many.steps[index]] }), to), SupersededKeyBlockError);
    }
    first.adoptSaved();
    assert.ok(sameProofBlock(first.keyBlock(), many.to));
    let reported = 0;
    const unwritable = new ChainTrust('testnet', { anchor, statePath: join(options.statePath!, 'not-a-directory', 'state.json') }, () => { reported++; });
    unwritable.verify(anchor, bytes('init-many'));
    assert.ok(reported >= 1 && sameProofBlock(unwritable.keyBlock(), many.to), 'a failed save is reported and does not undo the proof');
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function anchors() {
  mkdirSync(resolve('.local'), { recursive: true });
  const directory = mkdtempSync(join(resolve('.local'), 'chain-anchor-'));
  try {
    const published = loadChainTrust('testnet', undefined).anchor;
    const write = (name: string, validator: unknown) => { const path = join(directory, name); writeFileSync(path, JSON.stringify({ liteservers: [], validator })); return path; };
    const zero = { ...PUBLIC_RPC_ZERO_STATES.testnet, shard: -9223372036854775808, seqno: 0 };
    const init = (seqno: number) => ({ workchain: -1, shard: -9223372036854775808, seqno, root_hash: Buffer.alloc(32, 3).toString('base64'), file_hash: Buffer.alloc(32, 4).toString('base64') });
    assert.equal(loadChainTrust('testnet', 'host:1:key').anchor.seqno, published.seqno, 'an inline peer list carries no anchor');
    assert.equal(loadChainTrust('testnet', undefined).statePath, undefined);
    // A newer init block in the reviewed global config is used; an older one is not.
    const newer = loadChainTrust('testnet', write('newer.json', { zero_state: zero, init_block: init(published.seqno + 5) })).anchor;
    assert.equal(newer.seqno, published.seqno + 5); assert.ok(newer.rootHash.equals(Buffer.alloc(32, 3)) && newer.fileHash.equals(Buffer.alloc(32, 4)));
    assert.ok(sameProofBlock(loadChainTrust('testnet', write('older.json', { zero_state: zero, init_block: init(published.seqno - 5) })).anchor, published));
    assert.ok(sameProofBlock(loadChainTrust('testnet', write('none.json', { zero_state: zero })).anchor, published));
    // A config of another network, a shard block, a malformed hash.
    assert.throws(() => loadChainTrust('mainnet', write('other.json', { zero_state: zero, init_block: init(published.seqno + 5) })), /zero state differs/);
    assert.throws(() => loadChainTrust('testnet', write('nozero.json', { init_block: init(published.seqno + 5) })), /zero state differs/);
    assert.throws(() => loadChainTrust('testnet', write('shard.json', { zero_state: zero, init_block: { ...init(published.seqno + 5), workchain: 0 } })), /masterchain/);
    assert.throws(() => loadChainTrust('testnet', write('hash.json', { zero_state: zero, init_block: { ...init(published.seqno + 5), root_hash: 'AAAA' } })), /32 canonical bytes/);
    assert.throws(() => loadChainTrust('testnet', join(directory, 'absent.json')), /cannot read/);
    // A local network has no published anchor: it must be configured.
    assert.throws(() => loadChainTrust('localnet', undefined), /local network needs/);
    assert.throws(() => loadChainTrust('localnet', 'host:1:key'), /local network needs/);
    assert.equal(loadChainTrust('localnet', write('local.json', { zero_state: zero, init_block: init(9) })).anchor.seqno, 9);
    assert.equal(loadChainTrust('localnet', write('local-zero.json', { zero_state: zero })).anchor.seqno, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function syntheticChain() {
  const now = 1_800_000_000;
  const accepts = (chain: ReturnType<typeof signedChain>, answer: BlockProofAnswer) => verifyBlockProof(chain.keyBlock.id, copy(answer));
  const answerFor = (chain: ReturnType<typeof signedChain>, link: BlockLink): BlockProofAnswer => ({ complete: true, from: chain.keyBlock.id, to: link.to, steps: [link] });
  /** A block of `chain` at `seqno`. */
  const blockOf = (chain: ReturnType<typeof signedChain>, seqno: number) => {
    const cell = proofBlock(seqno, now, -1).cell, info = chain.info(seqno, now, false, chain.keyBlock.id.seqno).endCell();
    const built = new Cell({ bits: cell.bits, refs: [info, ...cell.refs.slice(1)] });
    return { cell: built, id: { kind: 'tonNode.blockIdExt' as const, workchain: -1, shard: '-9223372036854775808', seqno, rootHash: built.hash(), fileHash: Buffer.alloc(32, seqno & 255) } };
  };
  // The weight rule is strict: more than two thirds, by weight, of the masterchain validators.
  const four = TEST_CHAIN, head = blockOf(four, 100);
  assert.equal(accepts(four, answerFor(four, four.link(head))).block?.utime, now);
  assert.ok(accepts(four, answerFor(four, four.link(head, four.members.slice(0, 3)))).block, 'three of four equal validators: 9 > 8');
  assert.throws(() => accepts(four, answerFor(four, four.link(head, four.members.slice(0, 2)))), /too little weight/);
  const three = signedChain({ validators: ['a', 'b', 'c'].map(name => testValidator(name)) }), threeHead = blockOf(three, 100);
  assert.ok(accepts(three, answerFor(three, three.link(threeHead))).block);
  assert.throws(() => accepts(three, answerFor(three, three.link(threeHead, three.members.slice(0, 2)))), /too little weight/, 'exactly two thirds is not enough');
  const weighted = signedChain({ validators: [testValidator('a', 5n), testValidator('b'), testValidator('c'), testValidator('d')] }), weightedHead = blockOf(weighted, 100);
  assert.ok(accepts(weighted, answerFor(weighted, weighted.link(weightedHead, weighted.members.slice(0, 2)))).block, 'weight 6 of 8');
  assert.throws(() => accepts(weighted, answerFor(weighted, weighted.link(weightedHead, weighted.members.slice(0, 1)))), /too little weight/, 'weight 5 of 8');
  assert.throws(() => accepts(weighted, answerFor(weighted, weighted.link(weightedHead, weighted.members.slice(1)))), /too little weight/, 'three validators, weight 3 of 8');
  // Only the first `main` validators of the set sign masterchain blocks.
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(name => testValidator(name));
  const main = signedChain({ validators: six, main: 4 }), mainHead = blockOf(main, 100);
  assert.equal(main.validatorListHash, four.validatorListHash, 'the list hash covers the masterchain validators only');
  assert.ok(accepts(main, answerFor(main, main.link(mainHead, six.slice(0, 3)))).block);
  assert.throws(() => accepts(main, answerFor(main, main.link(mainHead, [...six.slice(0, 3), six[4]]))), /unknown validator/);
  assert.throws(() => accepts(main, answerFor(main, main.link(mainHead, six.slice(2)))), /unknown validator/);
  // Shuffled masterchain validators (parameter 28) give another list order, hence another hash, per catchain sequence number.
  const shuffled = signedChain({ validators: six, shuffle: true }), shuffledHead = blockOf(shuffled, 100);
  assert.notDeepEqual(shuffled.members.map(member => member.key.toString('hex')), six.map(member => member.key.toString('hex')));
  assert.ok(accepts(shuffled, answerFor(shuffled, shuffled.link(shuffledHead))).block);
  const unshuffled = signedChain({ validators: six });
  assert.notEqual(shuffled.validatorListHash, unshuffled.validatorListHash);
  assert.throws(() => accepts(shuffled, answerFor(shuffled, { ...shuffled.link(shuffledHead), destProof: unshuffled.link(blockOf(unshuffled, 100)).destProof,
    to: blockOf(unshuffled, 100).id })), /are not those of block|Proof is not of block/);
  // An attacker's own validators: under the real key block they are unknown, and their key block is not the trusted one.
  const attacker = signedChain({ validators: ['w', 'x', 'y', 'z'].map(name => testValidator(name)) });
  assert.throws(() => accepts(four, answerFor(four, four.link(head, attacker.members))), /unknown validator/);
  assert.throws(() => verifyBlockProof(four.keyBlock.id, answerFor(four, { ...attacker.link(blockOf(attacker, 100)), from: four.keyBlock.id })), /Proof is not of block/);
  assert.throws(() => verifyBlockProof(four.keyBlock.id, answerFor(attacker, attacker.link(blockOf(attacker, 100)))), /does not start at the trusted block/);
  // The far-future block of the stall: any header an attacker likes, no validator behind it.
  const future = blockOf(four, 4_000_000_000);
  assert.throws(() => accepts(four, answerFor(four, { ...four.link(future, []) })), /Invalid number of block signatures/);
  assert.throws(() => accepts(four, answerFor(four, four.link(future, attacker.members))), /unknown validator/);
  const stolen = four.link(head);
  assert.throws(() => accepts(four, answerFor(four, { ...four.link(future, []), signatures: stolen.signatures })), /Invalid block signature/, 'signatures of block 100 under block 4000000000');
  // Both ways of signing.
  assert.ok(accepts(four, answerFor(four, four.link(head, undefined, 'simplex'))).block);
  assert.throws(() => accepts(four, answerFor(four, { ...four.link(head), signatures: four.signatures(blockOf(four, 101), undefined, 'simplex') })), /candidate of another block/);
  assert.throws(() => accepts(four, answerFor(four, four.link(head, four.members.slice(0, 2), 'simplex'))), /too little weight/);
  // Direction and shape.
  const later = signedChain({ keySeqno: 500 });
  assert.throws(() => accepts(later, answerFor(later, later.link(blockOf(later, 100)))), /wrong direction/);
  assert.throws(() => accepts(later, answerFor(later, later.link({ cell: later.keyBlock.cell, id: later.keyBlock.id }))), /wrong direction/);
  // From the zero state, whose configuration names the first validators (synthetic only: no public server holds one).
  const genesis = signedChain({ zeroState: true }), first = blockOf({ ...genesis, keyBlock: { ...genesis.keyBlock } }, 1);
  assert.equal(genesis.keyBlock.id.seqno, 0);
  assert.ok(accepts(genesis, answerFor(genesis, genesis.link(first))).block);
  assert.throws(() => accepts(genesis, answerFor(genesis, genesis.link(first, genesis.members.slice(0, 2)))), /too little weight/);
  assert.throws(() => verifyBlockProof(genesis.keyBlock.id, answerFor(genesis, { ...genesis.link(first), proof: four.link(head).proof })), /Proof is not of the zero state/);
  // Only the verifier makes a proven block.
  const proven = accepts(four, answerFor(four, four.link(head))).block!;
  assert.ok(isProvenBlock(proven));
  assert.equal(isProvenBlock({ ...proven }), false); assert.equal(isProvenBlock(null), false);
  assert.equal(isProvenBlock({ id: future.id, utime: now, keyBlock: false, prevKeyBlockSeqno: 1 }), false);
}

/** Trust must never move to a validator set older than the newest one proven. Validators of an old key block
 * have their stake back and nothing to lose: their keys sign whatever their holder likes. Every link below is
 * valid on its own (the back links are real, the signatures are those validators' own), which was enough before. */
function noOlderValidators() {
  const now = 1_800_000_000, farFuture = 4_000_000_000;
  const retired = ['w', 'x', 'y', 'z'].map(name => testValidator(name));
  const blockOf = (chain: SignedChain, seqno: number, keyBlock = false): SignedBlock => {
    const cell = new Cell({ bits: proofBlock(1, now, -1).cell.bits, refs: [chain.info(seqno, now, keyBlock, chain.keyBlock.id.seqno).endCell(), Cell.EMPTY, Cell.EMPTY, Cell.EMPTY] });
    return { cell, id: { kind: 'tonNode.blockIdExt', workchain: -1, shard: '-9223372036854775808', seqno, rootHash: cell.hash(), fileHash: Buffer.alloc(32, 7) } };
  };
  const refusedOlder = (trusted: SignedChain, steps: BlockLink[]) => {
    const answer: BlockProofAnswer = { complete: true, from: trusted.keyBlock.id, to: steps.at(-1)!.to, steps };
    assert.throws(() => verifyBlockProof(trusted.keyBlock.id, copy(answer), answer.to), /older than the newest trusted key block/);
    return answer;
  };

  // An old key block (10) of retired validators; the trusted key block (500) really lists it as an ancestor.
  const old = signedChain({ keySeqno: 10, validators: retired });
  const trusted = signedChain({ keySeqno: 500, utime: now, ancestors: [{ id: old.keyBlock.id, keyBlock: true }] });
  const backToOld = trusted.back(old.keyBlock, true);
  const real = verifyBlockProof(trusted.keyBlock.id, { complete: true, from: trusted.keyBlock.id, to: old.keyBlock.id, steps: [backToOld] });
  assert.ok(real.block?.keyBlock && sameProofBlock(real.block.id, old.keyBlock.id), 'the back link itself is real');
  // A block far ahead that only the retired validators signed; it even calls itself a key block.
  const forged = blockOf(old, farFuture, true);
  const forwardFromOld = { ...old.link(forged), toKeyBlock: true };
  assert.ok(verifyBlockProof(old.keyBlock.id, { complete: true, from: old.keyBlock.id, to: forged.id, steps: [forwardFromOld] }).block,
    'and the forward link is well signed by the retired validators');
  const downgrade = refusedOlder(trusted, [backToOld, forwardFromOld]);
  // Nor is the forged key block kept as the trusted one, in memory or across a restart.
  mkdirSync(resolve('.local'), { recursive: true });
  const directory = mkdtempSync(join(resolve('.local'), 'chain-downgrade-'));
  try {
    const options = { anchor: trusted.keyBlock.id, statePath: join(directory, 'chain-trust.testnet.json') };
    const trust = new ChainTrust('testnet', options);
    assert.throws(() => trust.verify(trusted.keyBlock.id, encodeBlockProof(downgrade), forged.id), /older than the newest trusted key block/);
    assert.throws(() => trust.verify(trusted.keyBlock.id, encodeBlockProof(downgrade)), /older than the newest trusted key block/);
    assert.ok(sameProofBlock(trust.keyBlock(), trusted.keyBlock.id) && !trust.provenKeyBlock());
    assert.ok(sameProofBlock(new ChainTrust('testnet', options).keyBlock(), trusted.keyBlock.id), 'nothing was saved');
  } finally { rmSync(directory, { recursive: true, force: true }); }

  // The same through the zero state, whose validators retired first of all.
  const genesis = signedChain({ zeroState: true, validators: retired });
  const afterGenesis = signedChain({ keySeqno: 500, utime: now, ancestors: [{ id: genesis.keyBlock.id, keyBlock: false }] });
  const backToGenesis = afterGenesis.back(genesis.keyBlock, false);
  assert.equal(verifyBlockProof(afterGenesis.keyBlock.id, { complete: true, from: afterGenesis.keyBlock.id, to: genesis.keyBlock.id, steps: [backToGenesis] }).block, undefined);
  const fromGenesis = blockOf(genesis, farFuture);
  refusedOlder(afterGenesis, [backToGenesis, genesis.link(fromGenesis)]);

  // The floor rises with every key block proven. First to the next key block, whose validators are new...
  const first = signedChain({ keySeqno: 100 });
  const next = signedChain({ keySeqno: 500, utime: now, validators: ['e', 'f', 'g', 'h'].map(name => testValidator(name)), parent: first,
    ancestors: [{ id: first.keyBlock.id, keyBlock: true }] });
  const toNext = { ...first.link(next.keyBlock), toKeyBlock: true };
  const head = blockOf(next, 600);
  const onward = verifyBlockProof(first.keyBlock.id, { complete: true, from: first.keyBlock.id, to: head.id, steps: [toNext, next.link(head)] }, head.id);
  assert.ok(onward.block && sameProofBlock(onward.block.id, head.id) && onward.keyBlock && sameProofBlock(onward.keyBlock.id, next.keyBlock.id));
  // ...then back to the key block the proof started from, and forward on the validators it has just seen replaced.
  const stale = blockOf(first, 700);
  assert.ok(verifyBlockProof(first.keyBlock.id, { complete: true, from: first.keyBlock.id, to: stale.id, steps: [first.link(stale)] }).block,
    'the old validators alone do sign it');
  refusedOlder(first, [toNext, next.back(first.keyBlock, true), first.link(stale)]);
  // A proof asked from the replaced key block is refused before any of its links is read.
  const trust = new ChainTrust('testnet', { anchor: first.keyBlock.id });
  trust.verify(first.keyBlock.id, encodeBlockProof({ complete: true, from: first.keyBlock.id, to: next.keyBlock.id, steps: [toNext] }), next.keyBlock.id);
  assert.ok(sameProofBlock(trust.keyBlock(), next.keyBlock.id));
  assert.throws(() => trust.verify(first.keyBlock.id, encodeBlockProof({ complete: true, from: first.keyBlock.id, to: stale.id, steps: [first.link(stale)] }), stale.id), SupersededKeyBlockError);
  assert.ok(trust.verify(next.keyBlock.id, encodeBlockProof({ complete: true, from: next.keyBlock.id, to: head.id, steps: [next.link(head)] }), head.id).block);
  assert.ok(sameProofBlock(trust.keyBlock(), next.keyBlock.id));
}

realChain('mainnet', 'ordinary');
manyLinks();
noOlderValidators();
anchors();
syntheticChain();
console.log('chain-proof-test passed');
