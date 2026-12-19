import assert from 'node:assert/strict';
import { beginCell, Cell } from '@ton/core';
import { originalBocCells } from '../data/shardBoc';

const shared = beginCell().storeUint(77, 19).endCell();
const envelope = (n: number, width: number, child = shared) => {
  const account = beginCell().storeUint(n, width).storeRef(child).endCell();
  return beginCell().storeUint(n, 256).storeUint(n+1, 64).storeRef(account).endCell();
};
for (const width of [5, 8, 13, 24, 256]) {
  const first = originalBocCells(envelope(7, width).toBoc())[0], bytes = envelope(15, width).toBoc();
  const second = originalBocCells(bytes)[0];
  assert.equal(second.refs[0].refs[0], first.refs[0].refs[0], 'unchanged DAG shared');
  assert(second.toBoc().equals(Cell.fromBoc(bytes)[0].toBoc()));
  const changed = envelope(9, width, beginCell().storeUint(78,19).endCell()).toBoc();
  assert(originalBocCells(changed)[0].toBoc().equals(changed));
  const badCrc = Buffer.from(changed); badCrc[badCrc.length-1] ^= 1;
  assert.throws(() => originalBocCells(badCrc));
  for (const opts of [{ idx: true, crc32: true }, { idx: false, crc32: false }]) {
    const variant = envelope(8, width).toBoc(opts);
    assert(originalBocCells(variant)[0].equals(Cell.fromBoc(variant)[0]));
  }
}
console.log('Changed envelope bits, shared code/data, padding, distinct DAG, index/CRC variants and invalid CRC matched the TON decoder.');
