import { beginCell, Cell } from '@ton/core';

/** Many original cells in one bag: a 4-ary tree over the roots, so that a cell shared by many of them (contract code,
 * an unchanged account) is stored once. The roots themselves are unchanged and read back by position. */
export function packStage1Cells(bocs: readonly string[]): string {
  let level = bocs.map(boc => Cell.fromBase64(boc));
  if (!level.length) throw Error('No cells to pack');
  let depth = 0;
  while (level.length > 1 || depth === 0) {
    const next: Cell[] = [];
    for (let i = 0; i < level.length; i += 4) { const b = beginCell(); for (const cell of level.slice(i, i + 4)) b.storeRef(cell); next.push(b.endCell()); }
    level = next; depth++;
  }
  return beginCell().storeUint(depth, 8).storeUint(bocs.length, 32).storeRef(level[0]).endCell().toBoc().toString('base64');
}
export function unpackStage1Cells(packed: string): Cell[] {
  const head = Cell.fromBase64(packed).beginParse(), depth = head.loadUint(8), count = head.loadUint(32);
  let level = [head.loadRef()];
  for (let d = 0; d < depth; d++) level = level.flatMap(cell => cell.refs);
  if (level.length !== count) throw Error('Packed stage-1 cells are inconsistent');
  return level;
}
