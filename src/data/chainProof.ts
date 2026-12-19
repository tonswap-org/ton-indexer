import { createHash, createPublicKey, verify as verifyEd25519, type KeyObject } from 'node:crypto';
import { Cell, CellType, crc32c, loadShardIdent, type Slice } from '@ton/core';
import { boundState, proofRoots, provenDictionaryValue, sameProofBlock, type ProofBlockId } from './liteProof';

/**
 * Masterchain block proofs. A lite server's word about the chain is not evidence; a `liteServer.getBlockProof`
 * answer is: a chain of links from a block this process already trusts to the block the server claims.
 *
 * The rules are those of the reference node (ton-blockchain/ton, `BlockProofChain::validate` and
 * `BlockProofLink::validate` in crypto/block/check-proof.cpp, `BlockSignatureSet` in crypto/block/signature-set.cpp,
 * `Config::do_compute_validator_set` and `compute_validator_set_hash` in crypto/block/):
 *
 * - A forward link leaves a key block (or the zero state). Its source proof carries that block's configuration; the
 *   masterchain validators are the first `main` entries of the current validator set (parameter 34), in the order
 *   parameter 28 prescribes for the destination's catchain sequence number. The hash of that list must equal the
 *   one stated in the destination block's header, and validators holding more than two thirds of the list's total
 *   weight must have signed the destination block id. Every supplied signature must be valid, from a listed
 *   validator, and not repeated.
 * - A backward link leaves any masterchain block. The destination must be the entry for its sequence number in
 *   the previous-blocks dictionary of the source block's state, and that state must be the one the source block's
 *   header commits to.
 * - Links join end to end from the trusted block to the declared destination.
 * - No forward link leaves a key block older than the newest one trusted or proven. Each link holding on its own
 *   is not enough: a server could lead back to any old key block and forward again on its long-retired validators.
 *
 * Nothing here is trusted beyond the starting block: every other byte comes from the server and is checked
 * against a hash or a signature. What a proof cannot show is that the destination is the newest block, or that
 * validators who signed long ago still deserve trust; the starting block must therefore be recent enough that
 * more than two thirds of its validators' weight is still honest.
 */

const MASTER_SHARD = '-9223372036854775808';
/** The reference lite server stops a chain at 16 links; anything far beyond that is not its answer. */
const MAX_LINKS = 64;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

export type BlockSignature = { nodeIdShort: Buffer; signature: Buffer };
/** `ordinary`: catchain consensus, validators sign the block id. `simplex`: validators sign a finalize vote for a
 * candidate that names the block id. */
export type BlockSignatureSet = { validatorSetHash: number; catchainSeqno: number; signatures: BlockSignature[] }
  & ({ kind: 'ordinary' } | { kind: 'simplex'; sessionId: Buffer; slot: number; candidate: Buffer });
export type BlockLink = { toKeyBlock: boolean; from: ProofBlockId; to: ProofBlockId; destProof: Buffer; proof: Buffer }
  & ({ kind: 'forward'; signatures: BlockSignatureSet } | { kind: 'back'; stateProof: Buffer });
export type BlockProofAnswer = { complete: boolean; from: ProofBlockId; to: ProofBlockId; steps: BlockLink[] };

class TlReader {
  private offset = 0;
  constructor(private readonly source: Buffer) {}
  private take(length: number): Buffer {
    if (this.offset + length > this.source.length) throw new Error('Truncated block proof answer.');
    return this.source.subarray(this.offset, this.offset += length);
  }
  uint32(): number { return this.take(4).readUInt32LE(); }
  int32(): number { return this.take(4).readInt32LE(); }
  int64(): bigint { return this.take(8).readBigInt64LE(); }
  bits256(): Buffer { return Buffer.from(this.take(32)); }
  bool(): boolean {
    const id = this.uint32();
    if (id !== 0x997275b5 && id !== 0xbc799737) throw new Error('Invalid boolean in block proof answer.');
    return id === 0x997275b5;
  }
  bytes(): Buffer {
    let length = this.take(1)[0], header = 1;
    if (length === 255) throw new Error('Unsupported byte string in block proof answer.');
    if (length === 254) { length = this.take(3).readUIntLE(0, 3); header = 4; }
    const data = Buffer.from(this.take(length));
    this.take((4 - (header + length) % 4) % 4);
    return data;
  }
  /** `least` is the smallest encoding of one element, so a count the answer cannot hold fails before any work. */
  count(least: number): number {
    const count = this.uint32();
    if (count * least > this.source.length - this.offset) throw new Error('Truncated block proof answer.');
    return count;
  }
  blockId(): ProofBlockId {
    return { workchain: this.int32(), shard: this.int64().toString(), seqno: this.uint32(), rootHash: this.bits256(), fileHash: this.bits256() };
  }
  end(): void { if (this.offset !== this.source.length) throw new Error('Trailing bytes in block proof answer.'); }
}

function signatureSet(reader: TlReader): BlockSignatureSet {
  const signatures = () => Array.from({ length: reader.count(36) }, () => ({ nodeIdShort: reader.bits256(), signature: reader.bytes() }));
  const id = reader.uint32();
  // liteServer.signatureSet.ordinary#f644a6e6 validator_set_hash:int catchain_seqno:int signatures:(vector liteServer.signature)
  if (id === 0xf644a6e6) return { kind: 'ordinary', validatorSetHash: reader.uint32(), catchainSeqno: reader.uint32(), signatures: signatures() };
  // liteServer.signatureSet.simplex cc_seqno:int validator_set_hash:int signatures:(vector liteServer.signature)
  //   session_id:int256 slot:int candidate:bytes
  if (id === 0xac249800) {
    const catchainSeqno = reader.uint32(), validatorSetHash = reader.uint32();
    return { kind: 'simplex', catchainSeqno, validatorSetHash, signatures: signatures(), sessionId: reader.bits256(), slot: reader.uint32(), candidate: reader.bytes() };
  }
  throw new Error('Unknown signature set in block proof answer.');
}

/** One `liteServer.partialBlockProof` answer, decoded strictly: unknown constructors, truncation and trailing bytes fail. */
export function decodeBlockProof(answer: Buffer): BlockProofAnswer {
  if (answer.length > MAX_ANSWER_BYTES) throw new Error('Block proof answer is too large.');
  const reader = new TlReader(answer);
  if (reader.uint32() !== 0x8ed0d2c1) throw new Error('Not a block proof answer.');
  const complete = reader.bool(), from = reader.blockId(), to = reader.blockId();
  const count = reader.count(4);
  if (count > MAX_LINKS) throw new Error('Block proof answer has too many links.');
  const steps: BlockLink[] = [];
  for (let index = 0; index < count; index++) {
    const id = reader.uint32();
    if (id !== 0xef7e1bef && id !== 0x520fce1c) throw new Error('Unknown link in block proof answer.');
    const head = { toKeyBlock: reader.bool(), from: reader.blockId(), to: reader.blockId(), destProof: reader.bytes(), proof: reader.bytes() };
    steps.push(id === 0xef7e1bef ? { kind: 'back', ...head, stateProof: reader.bytes() } : { kind: 'forward', ...head, signatures: signatureSet(reader) });
  }
  reader.end();
  return { complete, from, to, steps };
}

const isMasterchain = (id: ProofBlockId) => id.workchain === -1 && id.shard === MASTER_SHARD
  && Number.isSafeInteger(id.seqno) && id.seqno >= 0 && id.seqno <= 0xffffffff && id.rootHash.length === 32 && id.fileHash.length === 32;
const label = (id: ProofBlockId) => `(${id.workchain},${id.seqno}):${id.rootHash.toString('hex')}`;

type Header = { keyBlock: boolean; utime: number; validatorListHash: number; catchainSeqno: number; prevKeyBlockSeqno: number };

/** The header of masterchain block `id` from a Merkle proof of that block (`check_block_header` plus the fields
 * the links need). The root hash binds every bit read here to the block id. */
function masterchainHeader(block: Cell, id: ProofBlockId): Header {
  if (block.type !== CellType.Ordinary || !block.hash(0).equals(id.rootHash)) throw new Error(`Proof is not of block ${label(id)}.`);
  const root = block.beginParse();
  if (root.loadUint(32) !== 0x11ef55aa) throw new Error('Invalid block.');
  root.loadInt(32);
  const info = root.loadRef().beginParse();
  root.loadRef(); root.loadRef(); root.loadRef(); root.endParse();
  if (info.loadUint(32) !== 0x9bc7a987 || info.loadUint(32) !== 0) throw new Error('Invalid block info.');
  const notMaster = info.loadBit(), afterMerge = info.loadBit();
  info.skip(4);
  const keyBlock = info.loadBit(), vertSeqnoIncr = info.loadBit();
  const flags = info.loadUint(8), seqno = info.loadUint(32), vertSeqno = info.loadUint(32);
  const shard = loadShardIdent(info);
  const utime = info.loadUint(32);
  info.skip(64 + 64);
  const validatorListHash = info.loadUint(32), catchainSeqno = info.loadUint(32);
  info.loadUint(32);
  const prevKeyBlockSeqno = info.loadUint(32);
  if (flags > 1 || seqno < 1 || vertSeqno < Number(vertSeqnoIncr)) throw new Error('Invalid block info.');
  if (flags & 1) { if (info.loadUint(8) !== 0xc4) throw new Error('Invalid block software version.'); info.skip(32 + 64); }
  // A masterchain block has no master reference and one predecessor.
  if (notMaster || afterMerge || shard.workchainId !== -1 || shard.shardPrefixBits !== 0 || shard.shardPrefix !== 0n || seqno !== id.seqno)
    throw new Error(`Block header is not that of masterchain block ${id.seqno}.`);
  info.loadRef();
  if (vertSeqnoIncr) info.loadRef();
  info.endParse();
  return { keyBlock, utime, validatorListHash, catchainSeqno, prevKeyBlockSeqno };
}

/** The configuration dictionary a key block carries (`Config::extract_from_key_block`). */
function keyBlockConfig(block: Cell): Cell {
  const extra = block.refs[3].beginParse();
  if (extra.loadUint(32) !== 0x4a33f6fd) throw new Error('Invalid block extra.');
  extra.loadRef(); extra.loadRef(); extra.loadRef(); extra.skip(512);
  if (!extra.loadBit()) throw new Error('Block has no masterchain extra.');
  const master = extra.loadRef().beginParse();
  extra.endParse();
  if (master.loadUint(16) !== 0xcca5) throw new Error('Invalid masterchain block extra.');
  if (!master.loadBit()) throw new Error('A forward link must leave a key block.');
  if (master.loadBit()) master.loadRef();
  // shard_fees: the dictionary root, then its augmentation (two currency collections).
  if (master.loadBit()) master.loadRef();
  for (let collection = 0; collection < 2; collection++) { master.loadCoins(); if (master.loadBit()) master.loadRef(); }
  master.loadRef();
  master.skip(256);
  const config = master.loadRef();
  master.endParse();
  return config;
}

/** The configuration dictionary of the zero state (`Config::extract_from_state`). */
function zeroStateConfig(state: Cell): Cell {
  const root = state.beginParse();
  if (root.loadUint(32) !== 0x9023afe2 || root.loadInt(32) === 0) throw new Error('Invalid zero state.');
  const shard = loadShardIdent(root);
  if (shard.workchainId !== -1 || shard.shardPrefixBits !== 0 || shard.shardPrefix !== 0n || root.loadUint(32) !== 0) throw new Error('Not a masterchain zero state.');
  root.skip(32 + 32 + 64 + 32);
  root.loadRef(); root.loadBit(); root.loadRef(); root.loadRef();
  if (!root.loadBit()) throw new Error('Zero state has no masterchain extra.');
  const extra = root.loadRef().beginParse();
  root.endParse();
  if (extra.loadUint(16) !== 0xcc26) throw new Error('Invalid masterchain state extra.');
  if (extra.loadBit()) extra.loadRef();
  extra.skip(256);
  return extra.loadRef();
}

/** Every entry of a dictionary, in key order. A pruned branch is an error: the set could not be checked. */
function dictionaryEntries(root: Cell, width: number): Array<[bigint, Slice]> {
  const entries: Array<[bigint, Slice]> = [];
  const visit = (cell: Cell, prefix: bigint, remaining: number) => {
    const slice = cell.beginParse();
    let length = 0, bits = 0n;
    const sizeBits = Math.ceil(Math.log2(remaining + 1));
    if (!slice.loadBit()) {
      while (slice.loadBit()) { if (++length > remaining) throw new Error('Invalid dictionary label.'); }
      bits = length ? slice.loadUintBig(length) : 0n;
    } else if (!slice.loadBit()) {
      length = sizeBits ? slice.loadUint(sizeBits) : 0;
      if (length > remaining) throw new Error('Invalid dictionary label.');
      bits = length ? slice.loadUintBig(length) : 0n;
    } else {
      const bit = slice.loadBit();
      length = sizeBits ? slice.loadUint(sizeBits) : 0;
      if (length > remaining) throw new Error('Invalid dictionary label.');
      bits = bit ? (1n << BigInt(length)) - 1n : 0n;
    }
    prefix = (prefix << BigInt(length)) | bits; remaining -= length;
    if (!remaining) { entries.push([prefix, slice]); return; }
    const left = slice.loadRef(), right = slice.loadRef();
    slice.endParse();
    visit(left, prefix << 1n, remaining - 1); visit(right, (prefix << 1n) | 1n, remaining - 1);
  };
  visit(root, 0n, width);
  return entries;
}

type Validator = { key: Buffer; weight: bigint; adnl: Buffer };
/** The validators of masterchain blocks of one catchain sequence number, ready for checking signatures. */
type Signers = { hash: number; total: bigint; byId: Map<string, { key: KeyObject; weight: bigint }> };

/** The current validator set, parameter 34 (`Config::unpack_validator_set`): all of it, in index order. */
function validatorSet(param: Cell): { main: number; list: Validator[] } {
  const slice = param.beginParse();
  const tag = slice.loadUint(8);
  if (tag !== 0x11 && tag !== 0x12) throw new Error('Invalid validator set.');
  slice.skip(32 + 32);
  const total = slice.loadUint(16), main = slice.loadUint(16);
  if (main > total || main < 1) throw new Error('Invalid validator set.');
  let declared = 0n, root: Cell;
  if (tag === 0x12) {
    declared = slice.loadUintBig(64);
    if (!declared || !slice.loadBit()) throw new Error('Validator set has no weight.');
    root = slice.loadRef();
    slice.endParse();
  } else root = slice.asCell();
  const entries = dictionaryEntries(root, 16);
  if (entries.length !== total) throw new Error('Validator set indices must be 0..total-1.');
  let sum = 0n;
  const list = entries.map(([index, entry], position) => {
    if (index !== BigInt(position)) throw new Error('Validator set indices must be 0..total-1.');
    const kind = entry.loadUint(8);
    if ((kind !== 0x53 && kind !== 0x73) || entry.loadUint(32) !== 0x8e81278a) throw new Error('Invalid validator description.');
    const key = entry.loadBuffer(32), weight = entry.loadUintBig(64);
    const adnl = kind === 0x73 ? entry.loadBuffer(32) : Buffer.alloc(32);
    entry.endParse();
    if (!weight) throw new Error('Validator has zero weight.');
    sum += weight;
    return { key, weight, adnl };
  });
  if (sum >> 64n || (declared && declared !== sum)) throw new Error('Validator set declares an incorrect total weight.');
  return { main, list };
}

/** Whether parameter 28 asks for shuffled masterchain validators. As in the reference, a parameter that is
 * absent or in neither known layout means the default (no shuffle); a pruned one is an error. */
function shuffleMasterchainValidators(config: Cell): boolean {
  const value = provenDictionaryValue(config, 28n, 32);
  if (!value) return false;
  const param = value.loadRef().beginParse();
  return param.remainingBits === 8 + 8 + 4 * 32 && param.remainingRefs === 0 && param.loadUint(8) === 0xc2 && param.loadUint(7) === 0 && param.loadBit();
}

/** The validators of masterchain blocks with catchain sequence number `catchainSeqno`
 * (`Config::do_compute_validator_set` for the masterchain). */
function masterchainValidators(set: { main: number; list: Validator[] }, shuffle: boolean, catchainSeqno: number): Validator[] {
  const count = Math.min(set.main, set.list.length);
  if (!shuffle) return set.list.slice(0, count);
  // validator_set_descr: a zero 256-bit seed, then shard, workchain and catchain sequence number, all big-endian.
  const descr = Buffer.alloc(48);
  descr.writeBigUInt64BE(1n << 63n, 32); descr.writeInt32BE(-1, 40); descr.writeUInt32BE(catchainSeqno, 44);
  let hash = Buffer.alloc(0), position = 8;
  const next = (): bigint => {
    if (position === 8) {
      hash = createHash('sha512').update(descr).digest(); position = 0;
      for (let byte = 31; byte >= 0 && (descr[byte] = (descr[byte] + 1) & 255) === 0; byte--);
    }
    return hash.readBigUInt64BE(8 * position++);
  };
  const order = new Array<number>(count);
  for (let index = 0; index < count; index++) {
    const other = Number((BigInt(index + 1) * next()) >> 64n);
    order[index] = order[other]; order[other] = index;
  }
  return order.map(index => set.list[index]);
}

/** `compute_validator_set_hash`: CRC-32C of the list as the validators' consensus session serializes it. */
function validatorSetHash(catchainSeqno: number, validators: readonly Validator[]): number {
  const bytes = Buffer.alloc(12 + validators.length * 72);
  bytes.writeInt32LE(-1877581587, 0); bytes.writeUInt32LE(catchainSeqno, 4); bytes.writeUInt32LE(validators.length, 8);
  validators.forEach((validator, index) => {
    validator.key.copy(bytes, 12 + index * 72);
    bytes.writeBigUInt64LE(validator.weight, 44 + index * 72);
    validator.adnl.copy(bytes, 52 + index * 72);
  });
  return crc32c(bytes).readUInt32LE();
}

const tlId = (id: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(id); return bytes; };
const sha256 = (...parts: Buffer[]) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest();

/** The bytes validators sign for block `id` (`BlockSignatureSet::to_sign`). */
function signedMessage(set: BlockSignatureSet, id: ProofBlockId): Buffer {
  // ton.blockId root_cell_hash:int256 file_hash:int256
  if (set.kind === 'ordinary') return Buffer.concat([tlId(0xc50b6e70), id.rootHash, id.fileHash]);
  // The candidate is a boxed consensus.CandidateHashData of fixed-size fields, so these exact bytes are its
  // only serialization and their hash is the candidate hash:
  //   consensus.candidateHashDataOrdinary block:tonNode.blockIdExt collated_file_hash:int256 parent:consensus.CandidateParent
  //   consensus.candidateHashDataEmpty block:tonNode.blockIdExt parent:consensus.candidateId
  // with consensus.candidateParent id:consensus.CandidateId | consensus.candidateWithoutParents
  // and consensus.candidateId slot:int hash:int256.
  const reader = new TlReader(set.candidate);
  const kind = reader.uint32();
  if (kind !== 0xe8f9bcdc && kind !== 0x72b4d933) throw new Error('Unknown consensus candidate.');
  const block = reader.blockId();
  if (kind === 0xe8f9bcdc) {
    reader.bits256();
    const parent = reader.uint32();
    if (parent === 0x1a4b9af1) { if (reader.uint32() !== 0xb691cd3f) throw new Error('Invalid consensus candidate parent.'); reader.int32(); reader.bits256(); }
    else if (parent !== 0x22cbcca9) throw new Error('Invalid consensus candidate parent.');
  } else { reader.int32(); reader.bits256(); }
  reader.end();
  if (!sameProofBlock(block, id)) throw new Error('Signatures are for a candidate of another block.');
  // consensus.simplex.finalizeVote id:consensus.CandidateId, inside consensus.dataToSign session_id:int256 data:bytes.
  // The vote is 44 bytes: a one-byte length before it and three bytes of padding after.
  const vote = Buffer.concat([tlId(0x40a7e105), tlId(0xb691cd3f), tlId(set.slot), sha256(set.candidate)]);
  return Buffer.concat([tlId(0xa8e33df8), set.sessionId, Buffer.from([vote.length]), vote, Buffer.alloc(3)]);
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function signers(validators: readonly Validator[], catchainSeqno: number): Signers {
  // pub.ed25519 key:int256, hashed: the short id signatures name their validator by.
  const byId = new Map(validators.map(validator => [sha256(tlId(0x4813b4c6), validator.key).toString('hex'),
    { key: createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, validator.key]), format: 'der', type: 'spki' }), weight: validator.weight }]));
  if (byId.size !== validators.length) throw new Error('Validator set repeats a key.');
  return { hash: validatorSetHash(catchainSeqno, validators), total: validators.reduce((sum, validator) => sum + validator.weight, 0n), byId };
}

/** `BlockSignatureSet::check_signatures`: every signature valid, known and distinct, and more than two thirds of
 * the validators' total weight signing. */
function checkSignatures(validators: Signers, set: BlockSignatureSet, id: ProofBlockId): void {
  if (!set.signatures.length || set.signatures.length > validators.byId.size) throw new Error('Invalid number of block signatures.');
  const message = signedMessage(set, id), seen = new Set<string>();
  let signed = 0n;
  for (const { nodeIdShort, signature } of set.signatures) {
    const node = nodeIdShort.toString('hex'), validator = validators.byId.get(node);
    if (!validator) throw new Error('Block signature from an unknown validator.');
    if (seen.has(node)) throw new Error('Repeated block signature.');
    seen.add(node);
    if (signature.length !== 64 || !verifyEd25519(null, message, validator.key, signature)) throw new Error('Invalid block signature.');
    signed += validator.weight;
  }
  if (signed * 3n <= validators.total * 2n) throw new Error('Block signatures carry too little weight.');
}

/** The block a forward link leaves, read once: every head between two key blocks is proven from the same
 * key block, and the server sends the same proof of it each time. Its bytes and the block id they were checked
 * against are the key, so nothing unchecked is ever reused. */
let lastSource: { digest: Buffer; from: ProofBlockId; config: Cell; signers: Map<number, Signers> } | undefined;

function forwardSource(link: BlockLink & { kind: 'forward' }): NonNullable<typeof lastSource> {
  const digest = sha256(link.proof);
  if (lastSource?.digest.equals(digest) && sameProofBlock(lastSource.from, link.from)) return lastSource;
  const [source] = proofRoots(link.proof, 1);
  let config: Cell;
  if (link.from.seqno) {
    if (!masterchainHeader(source, link.from).keyBlock) throw new Error('A forward link must leave a key block.');
    config = keyBlockConfig(source);
  } else {
    if (source.type !== CellType.Ordinary || !source.hash(0).equals(link.from.rootHash)) throw new Error('Proof is not of the zero state.');
    config = zeroStateConfig(source);
  }
  return lastSource = { digest, from: link.from, config, signers: new Map() };
}

function forwardLink(link: BlockLink & { kind: 'forward' }): Header {
  const source = forwardSource(link), [destination] = proofRoots(link.destProof, 1);
  const header = masterchainHeader(destination, link.to);
  let validators = source.signers.get(header.catchainSeqno);
  if (!validators) {
    const current = provenDictionaryValue(source.config, 34n, 32);
    if (!current) throw new Error('Key block has no current validator set.');
    validators = signers(masterchainValidators(validatorSet(current.loadRef()), shuffleMasterchainValidators(source.config), header.catchainSeqno), header.catchainSeqno);
    // Catchain sequence numbers of one key block's validators are few; a forged header cannot grow this without bound.
    if (source.signers.size < 8) source.signers.set(header.catchainSeqno, validators);
  }
  if (link.signatures.catchainSeqno !== header.catchainSeqno || validators.hash !== header.validatorListHash || validators.hash !== link.signatures.validatorSetHash)
    throw new Error(`Validators of key block ${link.from.seqno} are not those of block ${link.to.seqno}.`);
  checkSignatures(validators, link.signatures, link.to);
  return header;
}

function backLink(link: BlockLink & { kind: 'back' }): Header | undefined {
  const [source] = proofRoots(link.proof, 1), [state] = proofRoots(link.stateProof, 1);
  masterchainHeader(source, link.from);
  // The state is the one the source block commits to, and is that block's state.
  const { extras } = boundState(source, state, link.from);
  if (!extras) throw new Error('Source state has no masterchain extra.');
  const extra = extras.beginParse();
  if (extra.loadUint(16) !== 0xcc26) throw new Error('Invalid masterchain state extra.');
  if (extra.loadBit()) extra.loadRef();
  extra.skip(256); extra.loadRef();
  // flags, validator_info, then prev_blocks: every earlier masterchain block by sequence number.
  const info = extra.loadRef().beginParse();
  if (info.loadUint(16) > 1) throw new Error('Invalid masterchain state extra.');
  info.skip(32 + 32 + 1);
  const entry = info.loadBit() ? provenDictionaryValue(info.loadRef(), BigInt(link.to.seqno), 32) : null;
  if (!entry) throw new Error(`Block ${link.to.seqno} is not an ancestor of block ${link.from.seqno}.`);
  // KeyMaxLt augmentation, then key:Bool and ExtBlkRef end_lt seq_no root_hash file_hash.
  entry.skip(1 + 64 + 1 + 64);
  if (entry.loadUint(32) !== link.to.seqno || !entry.loadBuffer(32).equals(link.to.rootHash) || !entry.loadBuffer(32).equals(link.to.fileHash))
    throw new Error(`Block ${label(link.to)} is not an ancestor of block ${link.from.seqno}.`);
  entry.endParse();
  if (!link.to.seqno) return undefined;
  const [destination] = proofRoots(link.destProof, 1);
  return masterchainHeader(destination, link.to);
}

const proven = new WeakSet<object>();
/** A masterchain block proven from a trusted block. Only `verifyBlockProof` makes one. */
export type ProvenBlock = Readonly<{ id: ProofBlockId; utime: number; keyBlock: boolean; prevKeyBlockSeqno: number }>;
export const isProvenBlock = (value: unknown): value is ProvenBlock => typeof value === 'object' && value !== null && proven.has(value);

export type ProvenChain = {
  /** The last block the links reach: the answer's destination. Absent only when the answer has no links. */
  block?: ProvenBlock;
  /** The newest key block the links pass through or end at, if any. */
  keyBlock?: ProvenBlock;
  /** False when the server stopped early: ask again from `keyBlock`. */
  complete: boolean;
};

/** Verify one answer to `liteServer.getBlockProof` whose known block was `trusted`. Throws unless every link
 * holds and the links join `trusted` to the answer's destination. With `target` (the block asked for), a
 * complete answer must end at exactly that block: a valid proof of some other block is not an answer.
 *
 * `keyFloor` is the sequence number of the newest key block the caller trusts. A real key block's validators
 * speak for the chain only until the next key block: afterwards their stake is returned and their keys are worth
 * nothing, so whoever holds them can sign any block. A back link from the trusted block to an older key block is
 * real, and a forward link from there is signed by exactly such validators. So a forward link may leave only a
 * key block at or above the floor, and the floor rises to every key block the links prove: trust never moves to
 * a validator set older than the newest one proven. The default is `trusted` itself, which is right when it is
 * that newest key block; a caller that starts at a later block which is not a key block names the key block
 * before it (`prevKeyBlockSeqno` of the proven block), whose validators signed it. */
export function verifyBlockProof(trusted: ProofBlockId, answer: BlockProofAnswer, target?: ProofBlockId, keyFloor = trusted.seqno): ProvenChain {
  if (!isMasterchain(trusted) || !isMasterchain(answer.from) || !isMasterchain(answer.to)) throw new Error('Block proofs join masterchain blocks.');
  if (!Number.isSafeInteger(keyFloor) || keyFloor < 0) throw new Error('Invalid key block floor.');
  if (!sameProofBlock(answer.from, trusted)) throw new Error('Block proof does not start at the trusted block.');
  if (target && answer.complete && !sameProofBlock(answer.to, target)) throw new Error('Block proof is not of the block asked for.');
  let current = answer.from, block: ProvenBlock | undefined, keyBlock: ProvenBlock | undefined;
  for (const link of answer.steps) {
    if (!isMasterchain(link.from) || !isMasterchain(link.to)) throw new Error('Block proofs join masterchain blocks.');
    if (!sameProofBlock(link.from, current)) throw new Error('Block proof links do not join.');
    if (link.from.seqno === link.to.seqno || (link.kind === 'forward') !== (link.from.seqno < link.to.seqno)) throw new Error('Block proof link has the wrong direction.');
    if (link.kind === 'forward' && link.from.seqno < keyFloor) throw new Error(`A forward link leaves block ${link.from.seqno}, older than the newest trusted key block ${keyFloor}.`);
    const header = link.kind === 'forward' ? forwardLink(link) : backLink(link);
    if (header && header.keyBlock !== link.toKeyBlock) throw new Error('Block proof link misstates its key block.');
    block = undefined;
    if (header) {
      block = Object.freeze({ id: link.to, utime: header.utime, keyBlock: header.keyBlock, prevKeyBlockSeqno: header.prevKeyBlockSeqno });
      proven.add(block);
      if (header.keyBlock) {
        if (!keyBlock || keyBlock.id.seqno < link.to.seqno) keyBlock = block;
        keyFloor = Math.max(keyFloor, link.to.seqno);
      }
    }
    current = link.to;
  }
  if (!sameProofBlock(current, answer.to)) throw new Error('Block proof does not end at its declared block.');
  return { block, keyBlock, complete: answer.complete };
}

/** `ancestor` as the block of its sequence number in the chain of `descendant`, a block proven here. A lite
 * server's word for which block has a sequence number (`liteServer.lookupBlock`) is only a claim; this is its
 * proof, and what an honest server sends for an older block: one link backwards, through the previous-blocks
 * dictionary of the state `descendant` commits to. Nothing in it is signed and nothing needs to be: every byte
 * hangs from the root hash of `descendant`. Returns the proven block with the link, whose proofs a caller may
 * pass on. */
export function verifyAncestor(descendant: ProvenBlock, answer: BlockProofAnswer, ancestor: ProofBlockId): { block: ProvenBlock; link: BlockLink & { kind: 'back' } } {
  if (!isProvenBlock(descendant)) throw new Error('An ancestor is proven from a proven block.');
  const [link] = answer.steps;
  if (!answer.complete || answer.steps.length !== 1 || link.kind !== 'back') throw new Error('An ancestor is proven by one link backwards.');
  const { block } = verifyBlockProof(descendant.id, answer, ancestor);
  // The zero state has no header and is no block.
  if (!block || !sameProofBlock(block.id, ancestor)) throw new Error('Block proof is not of the block asked for.');
  return { block, link };
}
