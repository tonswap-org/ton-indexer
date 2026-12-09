import { originalBocCells } from '../data/shardBoc';
import { Address, Cell, Dictionary, loadAccount, loadShardAccount, loadTransaction } from '@ton/core';
import { LRUCache } from 'lru-cache';
import { decodeOriginalTransaction } from '../data/transactionEvidence';

export const digest = (cell: Cell): string => cell.hash().toString('hex');
export function requireOrder(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(`Order evidence: ${message}`);
}
/** Parsed original cells, keyed by the exact canonical BOC text that produced them. Parsing hashes every
 * cell, and one evidence row is read several times per request and again by later requests (a 47 KB
 * account BOC costs ~5 ms each time). A hit returns the immutable cell this exact text parsed to; every
 * caller still checks hashes, links and pins itself. Only accepted BOCs are retained. */
const parsedOrderCells = new LRUCache<string, Cell>({ maxSize: 4 * 1024 * 1024, sizeCalculation: (_cell, boc) => Math.max(1, boc.length) });
export function orderCell(boc: string): Cell {
  requireOrder(typeof boc === 'string' && boc.length <= 16 * 1024 * 1024, 'invalid BOC size');
  const cached = parsedOrderCells.get(boc);
  if (cached) return cached;
  const bytes = Buffer.from(boc, 'base64');
  requireOrder(bytes.toString('base64') === boc, 'noncanonical BOC');
  const cells = originalBocCells(bytes);
  requireOrder(cells.length === 1 && !cells[0].isExotic, 'ordinary single-root BOC required');
  if (boc.length <= 1024 * 1024) parsedOrderCells.set(boc, cells[0]);
  return cells[0];
}
export function orderShard(boc: string, address: string) {
  const cell = orderCell(boc), slice = cell.beginParse(), shard = loadShardAccount(slice);
  slice.endParse();
  requireOrder(cell.refs.length === 1 && !cell.refs[0].isExotic, 'invalid ShardAccount graph');
  const accountSlice = cell.refs[0].beginParse();
  if (accountSlice.loadBit()) loadAccount(accountSlice);
  accountSlice.endParse();
  requireOrder(!shard.account || shard.account.addr.equals(Address.parse(address)), 'account address mismatch');
  return { cell, shard, accountHash: digest(cell.refs[0]) };
}

/** These original cells must come from the authenticated chain/archive adapter.
 * Hash correspondence is checked here; this module does not establish consensus. */
export type OrderTransactionEvidence = {
  account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string;
};
export function verifyOrderTransaction(e: OrderTransactionEvidence) {
  const address = Address.parse(e.account), cell = orderCell(e.transactionBoc);
  requireOrder(address.workChain === 0 && address.toRawString() === e.account, 'canonical basechain account required');
  decodeOriginalTransaction(cell, address);
  const slice = cell.beginParse(), tx = loadTransaction(slice); slice.endParse();
  const before = orderShard(e.beforeShardAccountBoc, e.account), after = orderShard(e.afterShardAccountBoc, e.account);
  requireOrder(before.accountHash === tx.stateUpdate.oldHash.toString('hex') && after.accountHash === tx.stateUpdate.newHash.toString('hex'), 'transaction state commitment mismatch');
  requireOrder(before.shard.lastTransactionLt === tx.prevTransactionLt && before.shard.lastTransactionHash === tx.prevTransactionHash, 'before predecessor mismatch');
  requireOrder(after.shard.lastTransactionLt === tx.lt && after.shard.lastTransactionHash === BigInt('0x' + digest(cell)), 'after transaction identity mismatch');
  const raw = cell.beginParse(); raw.skip(4 + 256 + 64 + 256 + 64 + 32 + 15 + 2 + 2);
  const messages = raw.loadRef().beginParse(), incoming = messages.loadMaybeRef();
  const outgoing = messages.loadDict(Dictionary.Keys.Uint(15), Dictionary.Values.Cell()); messages.endParse();
  requireOrder(outgoing.size === tx.outMessagesCount, 'outgoing message count mismatch');
  const description = tx.description;
  const succeeded = description.type === 'generic' && !description.aborted && !description.destroyed
    && description.computePhase.type === 'vm' && description.computePhase.success
    && [0, 1].includes(description.computePhase.exitCode)
    && !!description.actionPhase && description.actionPhase.valid && description.actionPhase.success
    && description.actionPhase.resultCode === 0;
  return { tx, hash: digest(cell), before: before.shard, after: after.shard, incoming, outgoing, succeeded };
}
export type VerifiedOrderTransaction = ReturnType<typeof verifyOrderTransaction>;
const evidenceFields = (e: OrderTransactionEvidence) => [e.account, e.transactionBoc, e.beforeShardAccountBoc, e.afterShardAccountBoc];
const verifiedEvidence = new WeakMap<OrderTransactionEvidence, { fields: string[]; checked: VerifiedOrderTransaction }>();
/** `verifyOrderTransaction` once per evidence object. A request passes one row through the store, the
 * history walker and its collector; each asks for the same verification of the same unchanged text.
 * A changed field is verified again, and a failure is never remembered. Results are read-only. */
export function verifiedOrderTransaction(e: OrderTransactionEvidence): VerifiedOrderTransaction {
  const fields = evidenceFields(e), memo = verifiedEvidence.get(e);
  if (memo && memo.fields.every((value, index) => value === fields[index])) return memo.checked;
  const checked = verifyOrderTransaction(e);
  verifiedEvidence.set(e, { fields, checked });
  return checked;
}
/** A copy with the same four original fields carries the source object's verification. */
export function adoptVerifiedOrderTransaction(from: OrderTransactionEvidence, to: OrderTransactionEvidence): void {
  const memo = verifiedEvidence.get(from), fields = evidenceFields(to);
  if (memo && memo.fields.every((value, index) => value === fields[index])) verifiedEvidence.set(to, { fields, checked: memo.checked });
}

export function activeOrderAccount(shard: ReturnType<typeof orderShard>['shard'], codeHash: string, splitDepth?: 8) {
  requireOrder(shard.account?.storage.state.type === 'active', 'active account required');
  const state = shard.account.storage.state.state;
  requireOrder(state.code && state.data && digest(state.code) === codeHash, 'current code pin mismatch');
  requireOrder(state.splitDepth === splitDepth && state.special === undefined && (!state.libraries || state.libraries.size === 0), 'unexpected account profile');
  return { code: state.code, data: state.data };
}
