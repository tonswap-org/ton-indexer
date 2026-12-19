import assert from 'node:assert/strict';
import { Address, beginCell, type Cell } from '@ton/core';
import { t3RecordOpening, T3_HUB_RECORD_OPEN } from '../ledger/currentT3Wire';
import { t3RecordOpenings } from '../ledger/t3';
import type { Node } from '../ledger/project';

/** The hub's opening of a deposit's pending credit (contracts t3/hub_record_types.tolk t3_hub_record_open_body): op,
 * slot, key, counted, sentAt, ^credit, 131 bits. A reopening after a certified failure of an earlier send (T3FC kind 2)
 * is the same credit with counted false: the ledger keeps it as evidence and never counts the deposit twice. */
const owner = Address.parse(`0:${'1'.repeat(64)}`);
const credit = (amount: bigint) => beginCell().storeAddress(owner).storeUint(7, 64).storeCoins(amount).storeRef(beginCell().endCell()).endCell();
const open = (slot: number, key: bigint, counted: boolean, sentAt: number, c: Cell) =>
  beginCell().storeUint(T3_HUB_RECORD_OPEN, 32).storeUint(slot, 2).storeUint(key, 64).storeBit(counted).storeUint(sentAt, 32).storeRef(c).endCell();
const node = (lt: number, utime: number, ...bodies: Cell[]): Node => ({ account: `0:${'9'.repeat(64)}`, id: `hub:${lt}`, raw: { lt: String(lt), utime, hash: String(lt).padStart(64, '0'),
  outMessages: bodies.map(body => ({ op: T3_HUB_RECORD_OPEN, body: body.toBoc().toString('base64') })) } as unknown as Node['raw'] });

let checks = 0;
const c = credit(75_000_000_000n), counted = open(0, 42n, true, 1_800_000_000, c), reopened = open(0, 42n, false, 1_800_000_900, c);
assert.deepEqual({ ...t3RecordOpening(counted)!, credit: undefined }, { slot: 0, key: 42n, counted: true, sentAt: 1_800_000_000, credit: undefined });
assert(t3RecordOpening(counted)!.credit.equals(c)); checks++;
assert.equal(t3RecordOpening(reopened)!.counted, false); checks++;
// The 98-bit opening of the earlier release, a trailing bit, a missing or extra reference, another op, slot 3: refused.
const old = beginCell().storeUint(T3_HUB_RECORD_OPEN, 32).storeUint(0, 2).storeUint(42n, 64).storeRef(c).endCell();
for (const [why, body] of [['98-bit opening', old], ['trailing bit', beginCell().storeSlice(counted.beginParse()).storeBit(false).endCell()],
  ['no credit', beginCell().storeBits(counted.bits).endCell()], ['two references', beginCell().storeSlice(counted.beginParse()).storeRef(c).endCell()],
  ['another op', beginCell().storeUint(T3_HUB_RECORD_OPEN + 1, 32).storeBits(counted.beginParse().skip(32).loadBits(99)).storeRef(c).endCell()],
  ['slot 3', open(3, 42n, true, 1, c)]] as const) { assert.equal(t3RecordOpening(body), null, why); checks++; }

// One deposit, one credit: the counting opening registers it, the reopening joins it as evidence only.
const first = node(10, 1_800_000_000, counted), second = node(20, 1_800_000_900, reopened);
for (const order of [[first, second], [second, first]]) {
  const map = t3RecordOpenings(order);
  assert.equal(map.size, 1); const entry = map.get('0:42')!;
  assert.equal(entry.node, first); assert.deepEqual(entry.reopened, [second]); assert(entry.credit.equals(c)); checks++;
}
// A reopening alone never registers the deposit.
assert.equal(t3RecordOpenings([second]).get('0:42')!.node, null); checks++;
// Two openings that both counted, or openings of different credits, leave the deposit out.
assert.equal(t3RecordOpenings([first, node(30, 1_800_000_000, counted)]).size, 0); checks++;
assert.equal(t3RecordOpenings([first, node(30, 1_800_000_900, open(0, 42n, false, 1_800_000_900, credit(1n)))]).size, 0); checks++;
// An opening not dated with its hub transaction's time is not the hub's.
assert.equal(t3RecordOpenings([node(30, 1_800_000_001, counted)]).size, 0); checks++;
// Other slots and keys stay apart.
assert.equal(t3RecordOpenings([first, node(40, 1, open(1, 42n, true, 1, c), open(0, 43n, true, 1, c))]).size, 3); checks++;
// The earlier release's 98-bit opening is no opening at all.
assert.equal(t3RecordOpenings([node(50, 1_800_000_000, old)]).size, 0); checks++;
console.log(`T3 record openings: ${checks} counted, reopened and refused layout checks passed.`);
