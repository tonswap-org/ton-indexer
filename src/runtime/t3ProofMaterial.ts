import { Address, Cell, CellType, loadShardAccount, loadTransaction, type Transaction } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { validateRecoveryProofAnchor, validateRecoveryProofHistory } from '../data/t3ProofBundle';
import { assertFreshHeadTime } from '../data/freshHead';
import { findTransactionState } from '../ledger/archive';
import { ProductEvidenceError } from './productEvidence';

/** The T3 recovery proof session (contracts/t3/recovery_proof.tolk) trusts a masterchain block only while the
 * running transaction's previous-blocks info lists it: one of the last 16 masterchain blocks, or one of the last 16
 * whose seqno is a multiple of 100 (about 1,600 blocks). The producer anchors at the newest such multiple, so one
 * material file serves a whole session, and proves an older anchor through a newer multiple when fewer than
 * `margin` blocks of direct trust remain. */
export const T3_PROOF_MATERIAL_TRUST = { recent: 16, hundredth: 100, hundredths: 16, margin: 600 } as const;
export const T3_PROOF_MATERIAL_LIMITS = { accounts: 2, states: 1, bytes: 8 * 1024 * 1024 } as const;

export class T3ProofMaterialError extends ProductEvidenceError {
  constructor(status: 400 | 409 | 422 | 503, code: 'bad_request' | 'release_mismatch' | 'evidence_too_large' | 'upstream_unavailable', message: string) {
    super(status, code); this.message = message; this.name = 'T3ProofMaterialError';
  }
}
const refuse = (message: string): never => { throw new T3ProofMaterialError(400, 'bad_request', message); };
const unavailable = (message: string): never => { throw new T3ProofMaterialError(503, 'upstream_unavailable', message); };
const raw = (v: unknown): v is string => typeof v === 'string' && /^0:[0-9a-f]{64}$/.test(v);
const exact = (v: unknown, keys: string[]): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).sort().join() === [...keys].sort().join();

export type T3ProofMaterialRequest = {
  hub: string; anchor: ChainHead | null;
  accounts: { account: string; lt: string; hash: string; states: boolean }[];
};
/** One entry per account a planner case walks, each named by the transaction the session proves there; `states`
 * asks for the account's full state before and after that transaction (a source debit or reserve receipt). */
export function readT3ProofMaterialRequest(value: unknown, manifest: RuntimeReleaseManifest): T3ProofMaterialRequest {
  if (!exact(value, ['hub', 'anchor', 'accounts'])) refuse('The request has exactly hub, anchor and accounts.');
  const v = value as Record<string, any>, hub = manifest.contracts.T3Hub?.address;
  if (!raw(v.hub)) refuse('hub is a raw basechain address (0:<64 hex>).');
  if (!hub || !Address.parse(v.hub).equals(Address.parse(hub))) throw new T3ProofMaterialError(409, 'release_mismatch', 'This indexer serves another release\'s T3 hub.');
  const anchor = v.anchor as ChainHead | null;
  if (anchor !== null && !(exact(anchor, ['seqno', 'workchain', 'shard', 'rootHashHex', 'fileHashHex', 'utime'])
    && anchor.workchain === -1 && anchor.shard === '-9223372036854775808'
    && Number.isSafeInteger(anchor.seqno) && anchor.seqno > 0 && anchor.seqno <= 0xffffffff
    && Number.isSafeInteger(anchor.utime) && anchor.utime > 0 && anchor.utime <= 0xffffffff
    && /^[0-9a-f]{64}$/.test(anchor.rootHashHex) && /^[0-9a-f]{64}$/.test(anchor.fileHashHex))) refuse('anchor is not a masterchain block id with its time.');
  if (!Array.isArray(v.accounts) || v.accounts.length < 1 || v.accounts.length > T3_PROOF_MATERIAL_LIMITS.accounts)
    refuse(`accounts lists 1 to ${T3_PROOF_MATERIAL_LIMITS.accounts} accounts.`);
  const accounts = (v.accounts as unknown[]).map(entry => {
    if (!exact(entry, ['account', 'lt', 'hash', 'states'])) refuse('Each account has exactly account, lt, hash and states.');
    const e = entry as Record<string, any>;
    if (!raw(e.account)) refuse('Each account is a raw basechain address (0:<64 hex>).');
    if (typeof e.lt !== 'string' || !/^[1-9][0-9]{0,19}$/.test(e.lt) || BigInt(e.lt) >= 2n ** 64n) refuse('lt is a positive 64-bit decimal.');
    if (typeof e.hash !== 'string' || !/^[0-9a-f]{64}$/.test(e.hash)) refuse('hash is 64 lowercase hex digits.');
    if (typeof e.states !== 'boolean') refuse('states is a boolean.');
    return { account: e.account as string, lt: e.lt as string, hash: e.hash as string, states: e.states as boolean };
  });
  if (new Set(accounts.map(a => a.account)).size !== accounts.length) refuse('Each account appears once.');
  if (accounts.filter(a => a.states).length > T3_PROOF_MATERIAL_LIMITS.states) refuse(`At most ${T3_PROOF_MATERIAL_LIMITS.states} account carries states.`);
  return { hub: Address.parse(hub!).toRawString(), anchor: anchor && { ...anchor }, accounts };
}

export type T3ProofMaterialEvidence = {
  schema: 'tonswap-t3-proof-material-v1'; releaseId: string; manifestHash: string; asOf: ChainHead; anchor: ChainHead;
  accounts: { account: string; bundle: string; history: { seqno: number; proof: string } | null; states: { before: string; after: string } | null }[];
};

/** Blocks the session will still trust `anchor` directly, seen from `current`. */
export function directTrustLeft(anchor: number, current: number): number {
  const { recent, hundredth, hundredths } = T3_PROOF_MATERIAL_TRUST;
  return Math.max(anchor + recent - current, anchor % hundredth === 0 ? anchor + hundredth * hundredths - current : 0);
}
/** The newest masterchain seqno at or below `seqno` that the session trusts for about 1,600 blocks. */
export const lastHundredth = (seqno: number) => seqno - seqno % T3_PROOF_MATERIAL_TRUST.hundredth;

/** Release accounts a T3 recovery walks: the hub, T3 wallets and records, and the release's token wallets (reserve
 * wallets). A record whose opening failed may be uninitialized; its transaction then carries the hub's message. */
function releaseAccount(manifest: RuntimeReleaseManifest, hub: string, account: string, shardAccount: Cell, tx: Transaction): boolean {
  if (account === hub) return true;
  const info = tx.inMessage?.info;
  if (info?.type === 'internal' && info.src.toRawString() === hub) return true;
  const state = loadShardAccount(shardAccount.beginParse()).account?.storage.state;
  if (state?.type !== 'active' || !state.state.code) return false;
  const code = state.state.code;
  const codeHash = code.type === CellType.Library ? code.beginParse(true).skip(8).loadBuffer(32).toString('hex') : code.hash().toString('hex');
  return [manifest.templates.T3Wallet, manifest.templates.T3WalletRecord, manifest.templates.T3HubRecord, ...manifest.tokens.map(t => t.walletCodeHash)].includes(codeHash);
}

/** Proof material for `npm run t3:recover` (tonswap_tolk deploy/t3Recovery.ts, T3ProofMaterialJson): per account,
 * the level-0 envelope of the lite server's masterchain/shard proofs at one anchor, a historical proof of that
 * anchor when its direct trust runs short, and the full Account before and after a source transaction, replayed
 * from the archive and bound to the transaction's state update. The session verifies every cell again on chain. */
export async function collectT3ProofMaterial(manifest: RuntimeReleaseManifest, source: ChainSource, p: T3ProofMaterialRequest,
  signal?: AbortSignal): Promise<T3ProofMaterialEvidence> {
  if (!source.getRecoveryProofAnchor || !source.getRecoveryProofHistory) unavailable('This chain source has no recovery proofs.');
  const current = await source.head({ signal }); assertFreshHeadTime(current.utime);
  const transactions = new Map<string, { cell: Cell; tx: Transaction }>();
  for (const e of p.accounts) {
    const hash = Buffer.from(e.hash, 'hex');
    const page = await source.getTransactions(e.account, 1, e.lt, hash.toString('base64'), { signal });
    const cell = page.length === 1 && page[0].rawBoc ? Cell.fromBase64(page[0].rawBoc) : null;
    if (!cell || !cell.hash().equals(hash)) unavailable(`Transaction ${e.lt}:${e.hash} of ${e.account} is unavailable.`);
    const tx = loadTransaction(cell!.beginParse());
    if (tx.lt.toString() !== e.lt || tx.address !== BigInt('0x' + e.account.slice(2))) unavailable(`Transaction ${e.lt}:${e.hash} is not ${e.account}'s.`);
    transactions.set(e.account, { cell: cell!, tx });
  }
  const sameHead = (a: ChainHead, b: ChainHead) => a.seqno === b.seqno && a.workchain === b.workchain && a.shard === b.shard
    && a.rootHashHex === b.rootHashHex && a.fileHashHex === b.fileHashHex && a.utime === b.utime;
  const anchored = async (at: ChainHead) => Promise.all(p.accounts.map(async e => {
    const a = await source.getRecoveryProofAnchor!(e.account, { at, signal }), v = validateRecoveryProofAnchor(a);
    if (a.account !== e.account || !sameHead(a.head, at)) unavailable(`The proof of ${e.account} is not at the requested anchor.`);
    return { e, a, v, covers: v.lt >= BigInt(e.lt) };
  }));
  let anchor: ChainHead, proofs: Awaited<ReturnType<typeof anchored>>;
  if (p.anchor) {
    anchor = p.anchor;
    if (anchor.seqno > current.seqno || anchor.utime > current.utime || (anchor.seqno === current.seqno && anchor.rootHashHex !== current.rootHashHex))
      refuse('The anchor is not on the current masterchain.');
    proofs = await anchored(anchor);
    for (const x of proofs) if (!x.covers) refuse(`At the anchor ${x.e.account} has not run transaction ${x.e.lt} yet.`);
  } else {
    // A transaction newer than the last multiple of 100 anchors at the current head; ask again with that anchor
    // after the next multiple of 100 to get its historical proof.
    const hundredth = lastHundredth(current.seqno);
    anchor = hundredth > 0 && hundredth < current.seqno ? await source.getMasterchainHeadAtSeqno(hundredth, { signal }) : current;
    if (anchor.seqno !== (hundredth > 0 ? hundredth : current.seqno) || anchor.workchain !== -1) unavailable('The anchor block is unavailable.');
    proofs = await anchored(anchor);
    if (proofs.some(x => !x.covers) && anchor.seqno !== current.seqno) proofs = await anchored(anchor = current);
    for (const x of proofs) if (!x.covers) unavailable(`${x.e.account} has not run transaction ${x.e.lt} at the current head.`);
  }
  for (const x of proofs) {
    if (!releaseAccount(manifest, p.hub, x.e.account, Cell.fromBase64(x.a.shardAccountBoc), transactions.get(x.e.account)!.tx))
      refuse(`${x.e.account} is not a T3 account of this release.`);
  }
  // The newest block that proves the anchor and that the session trusts longest.
  let history: { seqno: number; proof: string } | null = null;
  if (directTrustLeft(anchor.seqno, current.seqno) < T3_PROOF_MATERIAL_TRUST.margin) {
    const hundredth = lastHundredth(current.seqno);
    const head = hundredth > anchor.seqno ? (hundredth === current.seqno ? current : await source.getMasterchainHeadAtSeqno(hundredth, { signal }))
      : current.seqno - anchor.seqno > 8 ? current : null;
    if (head) {
      const h = await source.getRecoveryProofHistory!(anchor, { at: head, signal });
      if (!sameHead(h.anchor, anchor) || !sameHead(h.head, head)) unavailable('The historical proof is not for the requested blocks.');
      history = { seqno: anchor.seqno, proof: validateRecoveryProofHistory(h).toBoc().toString('base64') };
    }
  }
  const accounts: T3ProofMaterialEvidence['accounts'] = [];
  for (const x of proofs) {
    let states: { before: string; after: string } | null = null;
    if (x.e.states) {
      const { cell, tx } = transactions.get(x.e.account)!, cursor = { lt: x.e.lt, hash: cell.hash().toString('base64') };
      const located = await findTransactionState(source, x.e.account, cursor, current.seqno, { signal, transactionTime: tx.now });
      if (!located) unavailable(`The archive has no state of ${x.e.account} at transaction ${x.e.lt}.`);
      const state = located!.state.replayBoundary ? located!.state : await source.getAccountStateAtTransaction(x.e.account, cursor, located!.seqno, { signal });
      const boundary = state.replayBoundary;
      if (!boundary || !Cell.fromBase64(boundary.transactionBoc).equals(cell)) unavailable(`The archive replay of ${x.e.account} is not at transaction ${x.e.lt}.`);
      const before = Cell.fromBase64(boundary!.beforeShardAccountBoc).refs[0], after = Cell.fromBase64(boundary!.afterShardAccountBoc).refs[0];
      if (!before?.hash(0).equals(tx.stateUpdate.oldHash) || !after?.hash(0).equals(tx.stateUpdate.newHash))
        unavailable(`The replayed states of ${x.e.account} do not match transaction ${x.e.lt}.`);
      states = { before: before.toBoc().toString('base64'), after: after.toBoc().toString('base64') };
    }
    accounts.push({ account: x.e.account, bundle: x.v.bundle.toBoc().toString('base64'), history, states });
  }
  signal?.throwIfAborted(); assertFreshHeadTime(current.utime);
  const result: T3ProofMaterialEvidence = { schema: 'tonswap-t3-proof-material-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: current, anchor, accounts };
  if (Buffer.byteLength(JSON.stringify(result)) > T3_PROOF_MATERIAL_LIMITS.bytes) throw new ProductEvidenceError(422, 'evidence_too_large');
  return result;
}
