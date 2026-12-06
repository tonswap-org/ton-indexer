import { beginCell, Cell } from '@ton/core';
import { orderCell, type OrderTransactionEvidence } from '../orders/evidence';

/** One original transaction: its account and the leaf indices of the transaction cell and of the
 * ShardAccount cells before and after it. */
export type PackedTransaction = { account: string; transaction: number; before: number; after: number };
/** Original transactions carried as one BOC. Every distinct transaction or ShardAccount cell is a leaf of
 * a balanced container tree, so cells shared between rows (consecutive states of an account, contract
 * code) travel once. The receiver rebuilds the exact tree from the leaves it reads. */
export type PackedTransactions = { cells: string; transactions: PackedTransaction[] };

const FANOUT = 4;

/** Containers of up to four refs and no data, grouped level by level until one container remains. */
export function evidenceContainer(leaves: readonly Cell[]): Cell {
  let level = [...leaves];
  do {
    const next: Cell[] = [];
    for (let index = 0; index < level.length || index === 0 && next.length === 0; index += FANOUT) {
      const builder = beginCell(); for (const cell of level.slice(index, index + FANOUT)) builder.storeRef(cell); next.push(builder.endCell());
    }
    level = next;
  } while (level.length > 1);
  return level[0];
}

export function packEvidenceCells(rows: readonly OrderTransactionEvidence[]): PackedTransactions {
  const leaves: Cell[] = [], index = new Map<string, number>();
  const leaf = (boc: string) => {
    const cell = orderCell(boc), id = cell.hash().toString('hex');
    let position = index.get(id);
    if (position === undefined) { position = leaves.length; leaves.push(cell); index.set(id, position); }
    return position;
  };
  const transactions = rows.map(row => ({ account: row.account, transaction: leaf(row.transactionBoc),
    before: leaf(row.beforeShardAccountBoc), after: leaf(row.afterShardAccountBoc) }));
  return { cells: evidenceContainer(leaves).toBoc({ idx: false, crc32: false }).toString('base64'), transactions };
}

/** The leaves of a packed BOC, refused unless the container is exactly the one their order rebuilds and
 * every leaf is used. */
export function unpackEvidenceCells(value: PackedTransactions): OrderTransactionEvidence[] {
  const bytes = Buffer.from(value.cells, 'base64'), roots = Cell.fromBoc(bytes);
  if (roots.length !== 1 || bytes.toString('base64') !== value.cells) throw Error('Packed evidence must be one canonical BOC');
  const count = value.transactions.reduce((max, row) => Math.max(max, row.transaction + 1, row.before + 1, row.after + 1), 0);
  const widths = [count]; do widths.push(Math.max(1, Math.ceil(widths.at(-1)! / FANOUT))); while (widths.at(-1)! > 1);
  let level = [roots[0]];
  for (let depth = widths.length - 2; depth >= 0; depth--) {
    level = level.flatMap(cell => { if (cell.isExotic || cell.bits.length) throw Error('Packed evidence container'); return cell.refs; });
    if (level.length !== widths[depth]) throw Error('Packed evidence leaf count');
  }
  if (!evidenceContainer(level).equals(roots[0])) throw Error('Packed evidence layout');
  const used = new Set<number>(), boc = new Map<number, string>();
  const read = (position: number) => {
    if (!Number.isSafeInteger(position) || position < 0 || position >= level.length) throw Error('Packed evidence index');
    used.add(position); let text = boc.get(position);
    if (text === undefined) { text = level[position].toBoc({ idx: false, crc32: false }).toString('base64'); boc.set(position, text); }
    return text;
  };
  const rows = value.transactions.map(row => ({ account: row.account, transactionBoc: read(row.transaction),
    beforeShardAccountBoc: read(row.before), afterShardAccountBoc: read(row.after) }));
  if (used.size !== level.length) throw Error('Packed evidence holds an unused cell');
  return rows;
}
