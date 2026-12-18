import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { threadId } from 'node:worker_threads';
import type { Network } from '../models';
import { PUBLIC_RPC_ZERO_STATES } from '../api/rpcNetwork';
import { decodeBlockProof, verifyBlockProof, type ProvenBlock, type ProvenChain } from './chainProof';
import { sameProofBlock, type ProofBlockId } from './liteProof';

const MASTER_SHARD = '-9223372036854775808';

/** Where trust in the chain starts: a masterchain key block taken from configuration, never from a lite server.
 * `statePath`, when given, keeps the newest key block proven from that anchor across restarts. */
export type ChainTrustOptions = { anchor: ProofBlockId; statePath?: string };

// `validator.init_block` of https://ton-blockchain.github.io/global.config.json and
// https://ton-blockchain.github.io/testnet-global.config.json as published on 2026-12-18. Proofs from these old key
// blocks to the present take a few hundred lite-server answers once; a newer init_block in the configured global
// config, or the saved state, shortens that.
const PUBLIC_INIT_BLOCKS = {
  mainnet: { seqno: 46894135, root_hash: 'MEjmmhLPlG68mbTPnKYcP/Sz/MiMQBV2OsASBOzBv58=', file_hash: 'u9rAtFQ+kUFEnOs3w8Y7punMTiyQTXf1bRfkSs8dG+0=' },
  testnet: { seqno: 58834988, root_hash: 'jHEWFMBqUT4CbdFFby8Bo7W0EvWpn/GwUOI+mxAyMdk=', file_hash: 'iYwlpFmaM76gtELoDsOHdGHqrIJLSX67vGcPfQd5Jdc=' },
} as const;

const invalid = (detail: string): never => { throw new Error(`Invalid chain trust anchor: ${detail}`); };
const hash = (value: unknown, encoding: 'base64' | 'hex'): Buffer => {
  const bytes = typeof value === 'string' ? Buffer.from(value, encoding) : Buffer.alloc(0);
  return bytes.length === 32 && bytes.toString(encoding) === value ? bytes : invalid('a block hash must be 32 canonical bytes');
};
const block = (seqno: unknown, rootHash: Buffer, fileHash: Buffer): ProofBlockId =>
  Number.isSafeInteger(seqno) && (seqno as number) >= 0 && (seqno as number) <= 0xffffffff
    ? { workchain: -1, shard: MASTER_SHARD, seqno: seqno as number, rootHash, fileHash } : invalid('invalid block sequence number');

/** The trust anchor for `network`. With a global config file as the lite-server pool, its `validator.init_block`
 * (the file must be of this network: its zero state is checked for the public networks); otherwise the public
 * network's published init block. A local network has no published anchor and needs the file. Of two anchors
 * for a public network the newer one is used: both are trusted, and the newer needs fewer proofs. */
export function loadChainTrust(network: Network, pool: string | undefined, stateDirectory?: string): ChainTrustOptions {
  const published = network === 'localnet' ? undefined : PUBLIC_INIT_BLOCKS[network];
  let anchor = published && block(published.seqno, hash(published.root_hash, 'base64'), hash(published.file_hash, 'base64'));
  const path = pool?.trim();
  if (path && isAbsolute(path)) {
    let validator: { zero_state?: Record<string, unknown>; init_block?: Record<string, unknown> } | undefined;
    try { validator = JSON.parse(readFileSync(path, 'utf8'))?.validator; } catch { invalid('cannot read the local global-config JSON'); }
    if (network !== 'localnet') {
      const zero = PUBLIC_RPC_ZERO_STATES[network];
      if (validator?.zero_state?.workchain !== zero.workchain || validator.zero_state.root_hash !== zero.root_hash || validator.zero_state.file_hash !== zero.file_hash)
        invalid(`the global config is not that of ${network} (zero state differs)`);
    }
    const init = validator?.init_block ?? validator?.zero_state;
    if (init) {
      if (init.workchain !== -1) invalid('the init block must be a masterchain block');
      const configured = block(init.seqno, hash(init.root_hash, 'base64'), hash(init.file_hash, 'base64'));
      if (!anchor || configured.seqno > anchor.seqno) anchor = configured;
    }
  }
  if (!anchor) return invalid('a local network needs a global config file (validator.init_block) as its lite-server pool');
  return { anchor, statePath: stateDirectory ? join(stateDirectory, `chain-trust.${network}.json`) : undefined };
}

type Saved = { network: string; anchor: { seqno: number; rootHash: string; fileHash: string }; keyBlock: { seqno: number; rootHash: string; fileHash: string } };
const plain = (id: ProofBlockId) => ({ seqno: id.seqno, rootHash: id.rootHash.toString('hex'), fileHash: id.fileHash.toString('hex') });

/** A proof was asked from a key block that is no longer the newest trusted one. */
export class SupersededKeyBlockError extends Error {
  constructor(asked: number, newest: number) { super(`Key block ${asked} was replaced by ${newest} while its proof was asked for.`); this.name = 'SupersededKeyBlockError'; }
}

/** The newest masterchain key block this process trusts: the configured anchor, or a key block proven from it.
 * Proofs are asked from it, so they stay one or two links long. It only moves forward, and only on a verified
 * proof whose every signature is of that key block's validators or of a later proven key block's: never of an
 * older set, whose keys may since have leaked. The saved copy is local state of the same standing as the configuration: it is read only for the same
 * network and anchor, and whoever can write it can already reconfigure the service. */
export class ChainTrust {
  private newest: ProofBlockId;
  /** The newest key block as proven in this process (with its header), when it is not the configured or saved one. */
  private newestProven?: ProvenBlock;
  /** True once a proof from the newest key block reached the chain's last block in one answer. */
  current = false;
  constructor(private readonly network: Network, private readonly options: ChainTrustOptions,
    private readonly onSaveFailure?: (error: unknown) => void) {
    this.newest = options.anchor;
    this.adoptSaved();
  }
  /** Take the saved key block when it is newer: this process's own from an earlier run, or one another thread
   * of the service proved meanwhile. */
  adoptSaved(): void {
    if (!this.options.statePath) return;
    try {
      const saved = JSON.parse(readFileSync(this.options.statePath, 'utf8')) as Saved;
      if (saved.network !== this.network || !sameProofBlock(block(saved.anchor.seqno, hash(saved.anchor.rootHash, 'hex'), hash(saved.anchor.fileHash, 'hex')), this.options.anchor)) return;
      const keyBlock = block(saved.keyBlock.seqno, hash(saved.keyBlock.rootHash, 'hex'), hash(saved.keyBlock.fileHash, 'hex'));
      if (keyBlock.seqno > this.newest.seqno) { this.newest = keyBlock; this.newestProven = undefined; }
    } catch { /* No usable saved state: keep what is proven here. */ }
  }
  keyBlock(): ProofBlockId { return this.newest; }
  /** The newest key block as a proven block, for the rare moment it is itself the chain's last block. */
  provenKeyBlock(): ProvenBlock | undefined { return this.newestProven; }
  /** Verify one `liteServer.getBlockProof` answer asked from `known`, for `target` when one was named. `known`
   * must still be the newest trusted key block: its validators are the only ones whose signatures count, and no
   * link of the answer may lead through an older set (`verifyBlockProof`). An answer asked from a key block that
   * was replaced while it was on its way is refused as superseded, which is no fault of its server. */
  verify(known: ProofBlockId, answer: Buffer, target?: ProofBlockId): ProvenChain {
    if (!sameProofBlock(known, this.newest)) throw new SupersededKeyBlockError(known.seqno, this.newest.seqno);
    const chain = verifyBlockProof(known, decodeBlockProof(answer), target);
    if (chain.keyBlock && chain.keyBlock.id.seqno > this.newest.seqno) {
      this.newest = chain.keyBlock.id; this.newestProven = chain.keyBlock;
      this.save();
    }
    return chain;
  }
  private save(): void {
    const path = this.options.statePath;
    if (!path) return;
    try {
      const saved: Saved = { network: this.network, anchor: plain(this.options.anchor), keyBlock: plain(this.newest) };
      // Each writer has its own temporary file; the rename replaces the saved state whole.
      const temporary = `${path}.${process.pid}.${threadId}.tmp`;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temporary, JSON.stringify(saved));
      renameSync(temporary, path);
    } catch (error) { try { this.onSaveFailure?.(error); } catch { /* Reporting cannot fail a verified proof. */ } }
  }
}
