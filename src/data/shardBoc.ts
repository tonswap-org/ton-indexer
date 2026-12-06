import { BitString, Cell } from '@ton/core';
import { parseBoc } from '@ton/core/dist/boc/cell/serialization';
import { crc32c } from '@ton/core/dist/utils/crc32c';
import { LRUCache } from 'lru-cache';

type Layout = { bytes: Buffer; root: Cell; first: number; second: number; end: number };
const layouts = new LRUCache<number, Layout>({ max: 16, maxSize: 2 * 1024 * 1024, sizeCalculation: value => value.bytes.length });
/** The canonical two-cell ShardAccount envelope often changes while its entire
 * code/data DAG stays byte-identical. Only payload bits of the first two cells
 * may differ. Header, descriptors, padding, ordered reference indexes, and
 * every byte of the remaining graph must match an already decoded original. */
export function originalBocCells(bytes: Buffer): Cell[] {
  const old = layouts.get(bytes.length);
  if (old) {
    const { first, second, end, root } = old, account = root.refs[0];
    const same = (from: number, to: number) => old.bytes.subarray(from, to).equals(bytes.subarray(from, to));
    const paddingBits = (8 - account.bits.length % 8) % 8, paddingMask = (1 << paddingBits) - 1;
    if (same(0, first) && same(first + 40, second) && same(end, bytes.length - 4) &&
        (bytes[end - 1] & paddingMask) === (old.bytes[end - 1] & paddingMask)) {
      if (!crc32c(bytes.subarray(0, -4)).equals(bytes.subarray(-4))) throw Error('Invalid CRC32C');
      const rebuilt = new Cell({ bits: new BitString(bytes, second * 8, account.bits.length), refs: account.refs });
      return [new Cell({ bits: new BitString(bytes, first * 8, 320), refs: [rebuilt] })];
    }
  }
  const result = Cell.fromBoc(bytes), root = result[0], account = root?.refs[0];
  if (result.length !== 1 || !account || root.isExotic || root.bits.length !== 320 || root.refs.length !== 1 || account.isExotic ||
      bytes.length > 1024 * 1024 || bytes.readUInt32BE(0) !== 0xb5ee9c72 || (bytes[4] & 0xf8) !== 0x40) return result;
  const boc = parseBoc(bytes), start = bytes.length - boc.totalCellSize - 4;
  if (boc.size < 1 || boc.size > 4 || boc.roots !== 1 || boc.root[0] !== 0 || boc.absent !== 0 || boc.index ||
      start !== 6 + 4 * boc.size + boc.offBytes || !boc.cellData.equals(bytes.subarray(start, -4))) return result;
  const first = start + 2, second = first + 40 + boc.size + 2, end = second + Math.ceil(account.bits.length / 8);
  if (bytes[start] !== 1 || bytes[start + 1] !== 80 || bytes.readUIntBE(first + 40, boc.size) !== 1 ||
      bytes[second - 2] !== account.refs.length || bytes[second - 1] !== Math.floor(account.bits.length / 8) + Math.ceil(account.bits.length / 8)) return result;
  layouts.set(bytes.length, { bytes, root, first, second, end });
  return result;
}
