import assert from 'node:assert/strict';
import { currentDlmmProjectionFixture } from './currentDlmmProjectionFixture';
import type { CurrentDlmmEconomics } from '../../ledger/currentDlmmEconomics';
import { currentDlmmBindingFromManifest, type CurrentDlmmProofBinding, type CurrentT3TransactionEvidence } from '../../ledger/currentDlmmPhysical';

/** A route binds both pools and the coordinator's T3 wallet, as the ledger graph does. */
export function currentDlmmRouteBinding(c: any): CurrentDlmmProofBinding {
  const r = c.request, w = c.binding.wallets, release = c.binding.identity.release;
  const pool = (address: string) => currentDlmmBindingFromManifest(release).pools.find(p => p.pool === address)!;
  return { release, routeWallet: w.coordinatorT3, pools: [
    { ...pool(r.pool), wallets: [w.pay, w.refundT3, w.pool1Pay, w.pool1T3] },
    { ...pool(r.pool2), wallets: [w.refundT3, w.receive, w.pool2T3, w.pool2Receive] }] };
}
/** The archive adapter registers the first pool's wallets; a route needs every bound pool's. */
export function currentDlmmLedgerInput(binding: CurrentDlmmProofBinding, owner: string, transactions: CurrentT3TransactionEvidence[]) {
  const input = currentDlmmProjectionFixture({ binding, request: { owner }, transactions });
  for (const p of binding.pools) for (const w of p.wallets) {
    const token = w.root === p.t3.root ? p.t3 : p.x;
    input.wallets.set(w.address, { kind: 'jetton', id: `localnet:jetton:${w.root}`, master: w.root, owner: w.owner, wallet: w.address, decimals: token.decimals, symbol: token.symbol });
    if (w.owner === owner && input.chains.has(w.address)) input.chains.get(w.address)!.role = 'owned_jetton_wallet';
  }
  return input;
}
/** A consumer tells the two credited tokens apart only by the published t3Root:
 * owner credits of that root are paidOutT3Raw, every other credit is
 * paidOutXRaw, and the debits are paidInRaw. */
export function assertCurrentDlmmBuckets(label: string, e: CurrentDlmmEconomics) {
  const sum = (legs: CurrentDlmmEconomics['cash']) => legs.reduce((n, l) => n + BigInt(l.amountRaw), 0n).toString();
  const credits = e.cash.filter(l => l.direction === 'in');
  assert.equal(typeof e.t3Root, 'string', `${label}: the record names its T3 root`);
  assert.equal(sum(credits.filter(l => l.root === e.t3Root)), e.paidOutT3Raw, `${label}: credits of t3Root sum to paidOutT3Raw`);
  assert.equal(sum(credits.filter(l => l.root !== e.t3Root)), e.paidOutXRaw, `${label}: other credits sum to paidOutXRaw`);
  assert.equal(sum(e.cash.filter(l => l.direction === 'out')), e.paidInRaw, `${label}: debits sum to paidInRaw`);
}
