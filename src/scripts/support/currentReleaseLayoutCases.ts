import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { Address, beginCell, Cell, loadShardAccount } from '@ton/core';
import { decodeLaunchChild, decodeLaunchFactory, decodeLaunchLp, decodeLaunchSale } from '../../ledger/currentLaunchpadState';
import { decodeOptionChild, decodeOptionFactory } from '../../ledger/currentOptionsState';
import { readOrderFactory } from '../../orders/factoryQueue';
import { decodeOrderState, matchesOrderFactoryIdentity, orderInitialData } from '../../orders/state';
import { orderCreateSpotOperationRequestFixture } from '../current-spot-operation-request-test';
import type { OrderTransactionEvidence } from '../../orders/evidence';

const packed = (file: string) => JSON.parse(brotliDecompressSync(readFileSync(join(__dirname, '../fixtures', file))).toString());
function lastState(rows: OrderTransactionEvidence[], account: string) {
  const row = rows.filter(r => r.account === account).at(-1);
  assert(row);
  const state = loadShardAccount(Cell.fromBase64(row.afterShardAccountBoc).beginParse()).account?.storage.state;
  assert(state?.type === 'active' && state.state.data);
  return state.state.data;
}
const withoutTail = (cell: Cell, bits: number, refs = 0) => new Cell({
  bits: cell.bits.substring(0, cell.bits.length - bits), refs: cell.refs.slice(0, cell.refs.length - refs),
});
const ref = (cell: Cell, index: number, replacement: Cell) => new Cell({
  bits: cell.bits, refs: cell.refs.map((value, i) => i === index ? replacement : value),
});

/** Remove one field at a time from configured states; retain every unrelated bit and reference. */
export function checkCurrentReleaseLayoutCases() {
  const lpCapture = packed('current-launchpad-lp-v2/ordinary.json.br');
  const lpState = (role: string) => lastState(lpCapture.records, lpCapture.accounts[role]);
  const factory = lpState('saleFactory'), lp = decodeLaunchChild(lpState('lp')), sale = decodeLaunchChild(lpState('sale'));
  assert(decodeLaunchFactory(factory).registry && lp.config && sale.config);
  assert(decodeLaunchLp(lp).automation && typeof decodeLaunchSale(sale).settlementReserve === 'bigint');

  const options = packed('current-options-native/buy-default.json.br');
  const optionsFactory = lastState(options.completeTransactions, options.request.factory);
  const child = lastState(options.completeTransactions, options.request.series);
  const series = decodeOptionFactory(optionsFactory).series.get(BigInt(options.request.seriesId));
  assert(series?.kind === 1);
  const terms = decodeOptionChild(child, series.kind).terms;
  assert(terms?.activityRelay);
  const childWithoutRelay = ref(child, 0, withoutTail(child.refs[0], 267));
  const withdraw = packed('current-options-native/withdraw-default.json.br');
  const outperf = lastState(withdraw.completeTransactions, withdraw.request.series);
  const outperfTerms = decodeOptionChild(outperf, 2).terms;
  assert(outperfTerms?.quotePool && outperfTerms.activityRelay === null);
  const outperfWithRelay = beginCell().storeSlice(outperf.refs[0].beginParse()).storeAddress(terms.activityRelay).endCell();
  assert.throws(() => decodeOptionChild(ref(outperf, 0, outperfWithRelay), 2));
  // This recording holds one series. Its dictionary edge ends with the series value and its position-map tag.
  assert.equal(decodeOptionFactory(optionsFactory).series.size, 1);
  const edge = optionsFactory.refs[2], bits = edge.bits;
  const oldSeries = beginCell().storeBits(bits.substring(0, bits.length - 107)).storeBit(bits.at(bits.length - 1));
  for (const r of edge.refs) oldSeries.storeRef(r);
  const policy = optionsFactory.refs[1], duePresent = policy.bits.at(policy.bits.length - 1);

  const { termsCell, request } = orderCreateSpotOperationRequestFixture();
  const factoryAddress = Address.parse(request.factory), owner = Address.parse(request.owner);
  const initial = orderInitialData(factoryAddress, owner, 0n);
  assert.equal(decodeOrderState(initial).state, 0);
  const body = beginCell().storeUint(1, 2).storeUint(0, 2 + 8 + 32 * 3 + 2 + 4)
    .storeRef(beginCell().storeAddress(null).storeAddress(null).storeAddress(null).endCell()).storeRef(termsCell)
    .storeUint(0, 64).storeUint(0, 4).endCell();
  const order = (b: Cell) => beginCell().storeAddress(factoryAddress).storeAddress(owner).storeUint(0, 64).storeMaybeRef(b).endCell();
  assert.equal(decodeOrderState(order(body)).queuedKey, 0n);
  const factoryPrefix = () => beginCell().storeRef(Cell.EMPTY).storeUint(1, 64).storeUint(0, 16 + 32).storeDict(null);
  const expected = readOrderFactory(factoryPrefix().storeAddress(factoryAddress).endCell());

  const omissions: [string, () => unknown][] = [
    ['sale registry', () => decodeLaunchFactory(withoutTail(factory, 0, 1))],
    ['settlement reserve', () => decodeLaunchSale({ ...sale, config: withoutTail(sale.config!, sale.config!.bits.length - 16) })],
    ['LP automation', () => decodeLaunchLp({ ...lp, config: withoutTail(lp.config!, 0, 1) })],
    ['series settlement fields', () => decodeOptionFactory(ref(optionsFactory, 2, oldSeries.endCell()))],
    ['factory due dictionary', () => decodeOptionFactory(ref(optionsFactory, 1, withoutTail(policy, 1, Number(duePresent))))],
    ['factory relay', () => decodeOptionFactory(ref(optionsFactory, 0, withoutTail(optionsFactory.refs[0], 267)))],
    ['Shout relay', () => decodeOptionChild(childWithoutRelay, series.kind)],
    ['child oracle failures', () => decodeOptionChild(ref(child, 1, withoutTail(child.refs[1], 8)), series.kind)],
    ['order queue key and misses', () => decodeOrderState(order(withoutTail(body, 68)))],
    ['order misses', () => decodeOrderState(order(withoutTail(body, 4)))],
    ['order factory relay', () => readOrderFactory(factoryPrefix().endCell())],
  ];
  const accepted = omissions.filter(([, decode]) => { try { decode(); return true; } catch { return false; } }).map(([name]) => name);
  if (matchesOrderFactoryIdentity(factoryPrefix().storeAddress(owner).endCell(), expected)) accepted.push('different order factory relay');
  assert.deepEqual(accepted, [], 'release layouts accepted malformed state');
}
if (require.main === module) checkCurrentReleaseLayoutCases();
