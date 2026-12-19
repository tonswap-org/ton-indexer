import { Cell, beginCell } from '@ton/core';
import { decodeOrderState } from '../orders/state';
import { t3Attempt } from './currentT3Wire';
import { findRecordPayment } from './currentRecoveryPayments';
import { currentT3ActiveState, decodeSpotTokenTransfer, verifySpotMessageLink, verifySpotWalletDelta, type CurrentDlmmWallet, type CurrentT3Transaction as Tx, type SpotProofBinding } from './currentDlmmPhysical';

const one = <T>(items: T[]) => items.length === 1 ? items[0] : null;
const maybe = <T>(f: () => T) => { try { return f(); } catch { return null; } };
function need(value: unknown, detail: string): asserts value { if (!value) throw Error(`Current Order recovery: ${detail}`); }
function input(t: Tx, sender?: string) {
  const m = t.tx.inMessage;
  need(m?.info.type === 'internal' && !m.info.bounced && (!sender || m.info.src.toRawString() === sender), 'original input');
  return m;
}
function delivery(t: Tx, destination: string) {
  return one(t.tx.outMessages.values().flatMap(m => {
    const a = maybe(() => {
      need(m.info.type === 'internal' && !m.info.bounced && m.info.src.toRawString() === t.account && m.info.dest.toRawString() === destination, 'delivery address');
      const s = m.body.beginParse(); need(s.loadUint(32) === 0x5433444c, 'delivery opcode');
      const a = t3Attempt(s.loadRef()); s.endParse(); return { attempt: a, body: m.body };
    }); return a ? [a] : [];
  }));
}
/** Recover only the exact original debit. Neither a failed membership witness,
 * nor an accepted owner command, nor a retry dispatch is a physical credit. */
export function recoverCurrentOrderInput(source: Tx, request: ReturnType<typeof decodeSpotTokenTransfer>, from: CurrentDlmmWallet,
  to: CurrentDlmmWallet, b: SpotProofBinding, txs: Tx[], identity: { order: string; owner: string; factory: string; nonce: string; terms: Cell }) {
  if (from.root !== b.identity.t3.root) return null;
  const originalDestination = request.owner === b.identity.pool ? b.wallets.poolPay : to;
  const initial = delivery(source, originalDestination.address); need(initial, 'original delivery');
  const a0 = initial.attempt, payload = a0.forwardPayload.beginParse(), referenced = payload.loadBit(), content = referenced ? payload.loadRef() : beginCell().storeSlice(payload).endCell(); if (referenced) payload.endParse();
  need(a0.originLt === source.tx.lt && a0.attempt === 0n && !a0.burn && a0.owner === from.owner && a0.recipient === request.owner
    && a0.amount === request.amount && a0.queryId === request.query && a0.response === request.response && a0.forwardValue === request.forwardValue
    && !a0.customPayload && !request.custom && content.equals(request.payload), 'original transfer terms');
  verifySpotWalletDelta(source, from, -request.amount, b);
  const closed = (t: Tx, after: boolean) => {
    const s = decodeOrderState(currentT3ActiveState(after ? t.after : t.before, b.identity.release.templates.SpotOrder).data);
    need(s.state === 3 && s.owner.toRawString() === identity.owner && s.factory.toRawString() === identity.factory && String(s.nonce) === identity.nonce && s.termsCell?.equals(identity.terms), 'exact closed order');
  };
  // The failed attempt's T3WalletRecord, retried by the closed order (the transfer's owner, the only party that may
  // redirect it) to the order's owner on the owner's withdrawal (WithdrawJetton naming the record and the terms).
  const recordHash = b.identity.release.templates.T3WalletRecord; need(recordHash, 'T3 wallet record pin');
  const used = new Set<string>();
  const credit = findRecordPayment(source, initial.body.refs[0], recordHash, txs, (t, owner, amount) => {
    need(owner === (amount === 0n ? from.owner : to.owner) && t.account === (amount === 0n ? from.address : to.address), 'recovery wallet identity');
    verifySpotWalletDelta(t as Tx, amount === 0n ? from : to, amount, b);
  }, used, identity.owner);
  if (!credit) return null;
  const retry = one(txs.filter(t => used.has(t.hash) && t.account !== from.address && t.account !== to.address)); need(retry, 'record retry');
  const terms = a0.cell.refs[0];
  const authority = one(txs.filter(t => t.account === identity.order && t.succeeded && verifySpotMessageLink(t, retry) && maybe(() => {
    closed(t, false); closed(t, true);
    const q = input(t, identity.owner).body.beginParse(); need(q.loadUint(32) === 0x4f574452, 'owner WithdrawJetton'); q.loadUintBig(64);
    need(q.loadAddress().toRawString() === retry.account && q.loadCoins() === 0n, 'owner names the record'); const recovery = q.loadMaybeRef(); q.endParse();
    need(recovery?.equals(terms), 'exact failed terms'); return true;
  }) === true)); need(authority, 'closed owner authority');
  const dispatch = one(txs.filter(t => t.account === identity.owner && t.succeeded && verifySpotMessageLink(t, authority))); need(dispatch, 'original owner dispatch');
  return { credit, evidenceHashes: [source.hash, dispatch.hash, authority.hash, ...txs.filter(t => used.has(t.hash)).map(t => t.hash)] };
}
