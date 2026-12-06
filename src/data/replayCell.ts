import { Cell } from '@ton/core';
import { LRUCache } from 'lru-cache';

// Preserve Cell.fromBase64's exact parsing semantics. Code and data often recur
// byte for byte in thousands of distinct original ShardAccount envelopes.
const parsed = new LRUCache<string, Cell>({ max: 128, maxSize: 4 * 1024 * 1024, sizeCalculation: (_, boc) => Math.max(1, boc.length) });
export function replayCell(boc: string) {
  const hit = parsed.get(boc);
  if (hit) return hit;
  const cell = Cell.fromBase64(boc);
  parsed.set(boc, cell);
  return cell;
}

const encodings = new WeakMap<Cell, string>();
export function replayCellBoc(cell?: Cell | null) {
  if (!cell) return null;
  let boc = encodings.get(cell);
  if (!boc) {
    boc = cell.toBoc().toString('base64');
    encodings.set(cell, boc);
    // This exact string was produced by serializing this immutable graph.
    parsed.set(boc, cell);
  }
  return boc;
}
