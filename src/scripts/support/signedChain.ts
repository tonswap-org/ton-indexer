/** A synthetic masterchain that a lite client can verify: a key block whose configuration names test validators,
 * full block headers, and block proofs signed with those validators' real Ed25519 keys. It is written from the
 * chain's layouts, not from the verifier (`data/chainProof.ts`), so each checks the other. Nothing here is
 * consensus of any network. */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { beginCell, Builder, Cell, CellType, crc32c, Dictionary, storeShardIdent } from '@ton/core';
import type { BlockLink, BlockProofAnswer, BlockSignatureSet } from '../../data/chainProof';
import type { ChainTrustOptions } from '../../data/chainTrust';
import type { ProofBlockId } from '../../data/liteProof';

const MASTER_SHARD = '-9223372036854775808';
const sha256 = (...parts: Buffer[]) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest();
const tlId = (id: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(id); return bytes; };

export type TestValidator = { key: Buffer; weight: bigint; adnl: Buffer; nodeIdShort: Buffer; privateKey: KeyObject };
export function testValidator(name: string, weight = 1n): TestValidator {
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), sha256(Buffer.from(`test validator ${name}`))]), format: 'der', type: 'pkcs8' });
  const key = Buffer.from(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32));
  return { key, weight, adnl: sha256(Buffer.from(`test validator address ${name}`)), nodeIdShort: sha256(tlId(0x4813b4c6), key), privateKey };
}

/** validators_ext#12 (parameter 34). */
function validatorSetParam(validators: readonly TestValidator[], main: number): Cell {
  // validator_addr#73 public_key:SigPubKey weight:uint64 adnl_addr:bits256, held in the dictionary itself.
  const list = Dictionary.empty<number, TestValidator>(Dictionary.Keys.Uint(16), {
    serialize: (validator, builder) => { builder.storeUint(0x73, 8).storeUint(0x8e81278a, 32).storeBuffer(validator.key).storeUint(validator.weight, 64).storeBuffer(validator.adnl); },
    parse: () => { throw new Error('write only'); },
  });
  validators.forEach((validator, index) => list.set(index, validator));
  return beginCell().storeUint(0x12, 8).storeUint(0, 32).storeUint(0xffffffff, 32).storeUint(validators.length, 16).storeUint(main, 16)
    .storeUint(validators.reduce((sum, validator) => sum + validator.weight, 0n), 64).storeDict(list).endCell();
}
/** catchain_config_new#c2 (parameter 28) with or without shuffled masterchain validators. */
const catchainParam = (shuffle: boolean) => beginCell().storeUint(0xc2, 8).storeUint(0, 7).storeBit(shuffle)
  .storeUint(250, 32).storeUint(250, 32).storeUint(1000, 32).storeUint(7, 32).endCell();

const merkleProof = (root: Cell) => beginCell().storeUint(CellType.MerkleProof, 8).storeBuffer(root.hash(0)).storeUint(root.depth(0), 16).storeRef(root).endCell({ exotic: true });
const blockId = (cell: Cell, seqno: number): ProofBlockId & { kind: 'tonNode.blockIdExt' } => ({ kind: 'tonNode.blockIdExt', workchain: -1, shard: MASTER_SHARD, seqno,
  rootHash: cell.hash(), fileHash: sha256(cell.toBoc()) });
const emptyCurrencies = (builder: Builder) => builder.storeCoins(0).storeBit(false);

export type SignedBlock = { cell: Cell; id: ProofBlockId & { kind: 'tonNode.blockIdExt' } };
export type SignedChain = ReturnType<typeof signedChain>;
/** `parent`: the chain before this key block. Its validators sign the key block, so the header is theirs, as on a
 * real chain. `ancestors`: earlier masterchain blocks this key block's state lists (prev_blocks), each a key block
 * or not; with them the block commits to that state and `back` links lead to them. */
export type SignedChainOptions = { validators?: TestValidator[]; main?: number; shuffle?: boolean; catchainSeqno?: number; keySeqno?: number; zeroState?: boolean;
  utime?: number; parent?: { info: (seqno: number, utime: number, keyBlock: boolean, prevKeyBlockSeqno: number) => Builder; keyBlock: SignedBlock };
  ancestors?: Array<{ id: ProofBlockId; keyBlock: boolean }> };

/** One validator set and the block that states it: a key block, or the zero state. */
export function signedChain(options: SignedChainOptions = {}) {
  const validators = options.validators ?? ['a', 'b', 'c', 'd'].map(name => testValidator(name));
  const main = options.main ?? validators.length, shuffle = options.shuffle ?? false, catchainSeqno = options.catchainSeqno ?? 7;
  const config = Dictionary.empty(Dictionary.Keys.Uint(32), Dictionary.Values.Cell())
    .set(28, catchainParam(shuffle)).set(34, validatorSetParam(validators, main));
  const configRoot = beginCell().storeDictDirect(config).endCell();
  // The masterchain validators in consensus order (`Config::do_compute_validator_set`).
  const order = validators.slice(0, main).map((_, index) => index);
  if (shuffle) {
    const descr = Buffer.alloc(48);
    descr.writeBigUInt64BE(1n << 63n, 32); descr.writeInt32BE(-1, 40); descr.writeUInt32BE(catchainSeqno, 44);
    let hash = Buffer.alloc(0), position = 8;
    for (let index = 0; index < main; index++) {
      if (position === 8) {
        hash = createHash('sha512').update(descr).digest(); position = 0;
        for (let byte = 31; byte >= 0 && (descr[byte] = (descr[byte] + 1) & 255) === 0; byte--);
      }
      const other = Number((BigInt(index + 1) * hash.readBigUInt64BE(8 * position++)) >> 64n);
      order[index] = order[other]; order[other] = index;
    }
  }
  const members = order.map(index => validators[index]);
  const listBytes = Buffer.concat([(() => { const head = Buffer.alloc(12); head.writeInt32LE(-1877581587, 0); head.writeUInt32LE(catchainSeqno, 4); head.writeUInt32LE(members.length, 8); return head; })(),
    ...members.map(member => { const weight = Buffer.alloc(8); weight.writeBigUInt64LE(member.weight); return Buffer.concat([member.key, weight, member.adnl]); })]);
  const validatorListHash = crc32c(listBytes).readUInt32LE();

  /** block_info#9bc7a987 of a masterchain block signed for by this validator set. */
  const info = (seqno: number, utime: number, keyBlock: boolean, prevKeyBlockSeqno: number) => beginCell().storeUint(0x9bc7a987, 32).storeUint(0, 32)
    .storeUint(keyBlock ? 2 : 0, 8).storeUint(0, 8).storeUint(seqno, 32).storeUint(0, 32)
    .store(storeShardIdent({ workchainId: -1, shardPrefixBits: 0, shardPrefix: 0n })).storeUint(utime, 32)
    .storeUint(0, 64).storeUint(0, 64).storeUint(validatorListHash, 32).storeUint(catchainSeqno, 32).storeUint(0, 32).storeUint(prevKeyBlockSeqno, 32)
    .storeRef(beginCell().storeUint(0, 64).storeUint(seqno - 1, 32).storeUint(0, 256).storeUint(0, 256).endCell());

  const utime = options.utime ?? 1_700_000_000;
  let source: SignedBlock, sourceProof: Cell, state: Cell | undefined;
  if (options.zeroState) {
    // shard_state#9023afe2 with seq_no 0 and a masterchain extra that carries the configuration.
    const extra = beginCell().storeUint(0xcc26, 16).storeBit(false).storeUint(0, 256).storeRef(configRoot).storeRef(Cell.EMPTY).store(emptyCurrencies).endCell();
    const cell = beginCell().storeUint(0x9023afe2, 32).storeInt(-3, 32).store(storeShardIdent({ workchainId: -1, shardPrefixBits: 0, shardPrefix: 0n }))
      .storeUint(0, 32).storeUint(0, 32).storeUint(utime, 32).storeUint(0, 64).storeUint(0, 32)
      .storeRef(Cell.EMPTY).storeBit(false).storeRef(Cell.EMPTY).storeRef(Cell.EMPTY).storeBit(true).storeRef(extra).endCell();
    source = { cell, id: blockId(cell, 0) }; sourceProof = merkleProof(cell);
  } else {
    const seqno = options.keySeqno ?? 1;
    // masterchain_block_extra#cca5 key_block:1, no shards, empty fees, then the configuration.
    const master = beginCell().storeUint(0xcca5, 16).storeBit(true).storeBit(false).storeBit(false).store(emptyCurrencies).store(emptyCurrencies)
      .storeRef(Cell.EMPTY).storeUint(0, 256).storeRef(configRoot).endCell();
    const extra = beginCell().storeUint(0x4a33f6fd, 32).storeRef(Cell.EMPTY).storeRef(Cell.EMPTY).storeRef(Cell.EMPTY).storeUint(0, 512).storeBit(true).storeRef(master).endCell();
    let update = Cell.EMPTY;
    if (options.ancestors) {
      // OldMcBlocksInfo: KeyMaxLt (key:Bool max_end_lt:uint64), then KeyExtBlkRef (key:Bool end_lt seq_no root_hash file_hash).
      const previous = Dictionary.empty<number, { id: ProofBlockId; keyBlock: boolean }>(Dictionary.Keys.Uint(32), {
        serialize: (block, builder) => { builder.storeBit(block.keyBlock).storeUint(0, 64).storeBit(block.keyBlock).storeUint(0, 64)
          .storeUint(block.id.seqno, 32).storeBuffer(block.id.rootHash).storeBuffer(block.id.fileHash); },
        parse: () => { throw new Error('write only'); },
      });
      for (const block of options.ancestors) previous.set(block.id.seqno, block);
      // McStateExtra: no shards, the configuration, then flags, validator_info and prev_blocks.
      const stateInfo = beginCell().storeUint(0, 16).storeUint(0, 32).storeUint(0, 32).storeBit(false).storeDict(previous).storeBit(false).storeBit(false).endCell();
      const stateExtra = beginCell().storeUint(0xcc26, 16).storeBit(false).storeUint(0, 256).storeRef(configRoot).storeRef(stateInfo).store(emptyCurrencies).endCell();
      state = beginCell().storeUint(0x9023afe2, 32).storeInt(-3, 32).store(storeShardIdent({ workchainId: -1, shardPrefixBits: 0, shardPrefix: 0n }))
        .storeUint(seqno, 32).storeUint(0, 32).storeUint(utime, 32).storeUint(0, 64).storeUint(0, 32)
        .storeRef(Cell.EMPTY).storeBit(false).storeRef(beginCell().storeBit(false).storeUint(0, 5).store(emptyCurrencies).endCell())
        .storeRef(Cell.EMPTY).storeMaybeRef(stateExtra).endCell();
      update = beginCell().storeUint(CellType.MerkleUpdate, 8).storeBuffer(state.hash(0)).storeBuffer(state.hash(0))
        .storeUint(state.depth(0), 16).storeUint(state.depth(0), 16).storeRef(state).storeRef(state).endCell({ exotic: true });
    }
    const header = options.parent ? options.parent.info(seqno, utime, true, options.parent.keyBlock.id.seqno) : info(seqno, utime, true, 0);
    const cell = beginCell().storeUint(0x11ef55aa, 32).storeInt(-3, 32).storeRef(header).storeRef(Cell.EMPTY).storeRef(update).storeRef(extra).endCell();
    source = { cell, id: blockId(cell, seqno) }; sourceProof = merkleProof(cell);
  }

  /** The signature set validators `signers` produce for `block`. */
  const signatures = (block: SignedBlock, signers: readonly TestValidator[] = members, kind: 'ordinary' | 'simplex' = 'ordinary'): BlockSignatureSet => {
    if (kind === 'ordinary') {
      const message = Buffer.concat([tlId(0xc50b6e70), block.id.rootHash, block.id.fileHash]);
      return { kind, validatorSetHash: validatorListHash, catchainSeqno, signatures: signers.map(signer => ({ nodeIdShort: signer.nodeIdShort, signature: sign(null, message, signer.privateKey) })) };
    }
    // consensus.candidateHashDataOrdinary block collated_file_hash parent:consensus.candidateWithoutParents
    const shard = Buffer.alloc(8); shard.writeBigInt64LE(BigInt(block.id.shard));
    const candidate = Buffer.concat([tlId(0xe8f9bcdc), tlId(block.id.workchain >>> 0), shard, tlId(block.id.seqno), block.id.rootHash, block.id.fileHash, Buffer.alloc(32, 9), tlId(0x22cbcca9)]);
    const sessionId = Buffer.alloc(32, 5), slot = block.id.seqno;
    const vote = Buffer.concat([tlId(0x40a7e105), tlId(0xb691cd3f), tlId(slot), sha256(candidate)]);
    const message = Buffer.concat([tlId(0xa8e33df8), sessionId, Buffer.from([vote.length]), vote, Buffer.alloc(3)]);
    return { kind, validatorSetHash: validatorListHash, catchainSeqno, sessionId, slot, candidate,
      signatures: signers.map(signer => ({ nodeIdShort: signer.nodeIdShort, signature: sign(null, message, signer.privateKey) })) };
  };
  /** The forward link from this chain's key block (or zero state) to `block`. */
  const link = (block: SignedBlock, signers?: readonly TestValidator[], kind?: 'ordinary' | 'simplex'): BlockLink & { kind: 'forward' } => ({ kind: 'forward', toKeyBlock: false, from: source.id, to: block.id,
    destProof: merkleProof(block.cell).toBoc(), proof: sourceProof.toBoc(), signatures: signatures(block, signers, kind) });
  /** The back link from this chain's key block to `to`, one of its `ancestors` (the zero state has no header to prove). */
  const back = (to: { id: ProofBlockId; cell?: Cell }, toKeyBlock: boolean): BlockLink & { kind: 'back' } => {
    if (!state) throw new Error('This key block lists no ancestors.');
    return { kind: 'back', toKeyBlock, from: source.id, to: to.id, destProof: to.id.seqno && to.cell ? merkleProof(to.cell).toBoc() : Buffer.alloc(0),
      proof: sourceProof.toBoc(), stateProof: merkleProof(state).toBoc() };
  };
  /** One complete `liteServer.getBlockProof` answer from the key block to `block`, as the server's bytes. */
  const proof = (block: SignedBlock, signers?: readonly TestValidator[]): Buffer =>
    encodeBlockProof({ complete: true, from: source.id, to: block.id, steps: [link(block, signers)] });
  const trust: ChainTrustOptions = { anchor: source.id };
  return { validators, members, validatorListHash, catchainSeqno, keyBlock: source, trust, info, signatures, link, back, proof };
}

class TlWriter {
  private readonly parts: Buffer[] = [];
  uint32(value: number) { this.parts.push(tlId(value >>> 0)); return this; }
  raw(value: Buffer) { this.parts.push(value); return this; }
  bool(value: boolean) { return this.uint32(value ? 0x997275b5 : 0xbc799737); }
  bytes(value: Buffer) {
    const header = value.length < 254 ? Buffer.from([value.length]) : Buffer.from([254, value.length & 255, (value.length >> 8) & 255, (value.length >> 16) & 255]);
    return this.raw(header).raw(value).raw(Buffer.alloc((4 - (header.length + value.length) % 4) % 4));
  }
  blockId(id: ProofBlockId) {
    const shard = Buffer.alloc(8); shard.writeBigInt64LE(BigInt(id.shard));
    return this.uint32(id.workchain).raw(shard).uint32(id.seqno).raw(id.rootHash).raw(id.fileHash);
  }
  end() { return Buffer.concat(this.parts); }
}

/** `liteServer.partialBlockProof` in the server's serialization (lite_api.tl). */
export function encodeBlockProof(answer: BlockProofAnswer): Buffer {
  const writer = new TlWriter().uint32(0x8ed0d2c1).bool(answer.complete).blockId(answer.from).blockId(answer.to).uint32(answer.steps.length);
  for (const step of answer.steps) {
    writer.uint32(step.kind === 'back' ? 0xef7e1bef : 0x520fce1c).bool(step.toKeyBlock).blockId(step.from).blockId(step.to).bytes(step.destProof).bytes(step.proof);
    if (step.kind === 'back') { writer.bytes(step.stateProof); continue; }
    const set = step.signatures;
    const signatures = () => { writer.uint32(set.signatures.length); for (const row of set.signatures) writer.raw(row.nodeIdShort).bytes(row.signature); };
    if (set.kind === 'ordinary') { writer.uint32(0xf644a6e6).uint32(set.validatorSetHash).uint32(set.catchainSeqno); signatures(); }
    else { writer.uint32(0xac249800).uint32(set.catchainSeqno).uint32(set.validatorSetHash); signatures(); writer.raw(set.sessionId).uint32(set.slot).bytes(set.candidate); }
  }
  return writer.end();
}

/** The zero state of the synthetic chain. Its validators retired long ago; a test may sign with their keys. */
export const TEST_GENESIS = signedChain({ zeroState: true, validators: ['w', 'x', 'y', 'z'].map(name => testValidator(name)) });
/** The chain the synthetic lite-server tests run on: `proofBlock` (fakeLiteEngine.ts) makes its masterchain blocks
 * and `headProof` there proves them. A source that reads it is configured with `TEST_TRUST`. */
export const TEST_CHAIN = signedChain({ ancestors: [{ id: TEST_GENESIS.keyBlock.id, keyBlock: false }] });
export const TEST_TRUST = TEST_CHAIN.trust;
