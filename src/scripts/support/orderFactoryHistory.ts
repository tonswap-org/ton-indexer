import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beginCell, Cell, Dictionary, loadShardAccount, loadTransaction, storeAccount, storeTransaction, type Message } from '@ton/core';
import { orderHash, type OrderRelease } from '../../orders/discovery';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../../orders/evidence';
import type { PhysicalEvidenceStore } from '../../runtime/physicalEvidence';

type Stored = { lt: string; hash: string; evidence: OrderTransactionEvidence; seqno: number };
const hex = (cell: Cell) => cell.hash().toString('hex');

/** The last expired-order native capture: its release, its Spot order factory and every original transaction in
 * logical-time order. The factory's history there is complete from its first transaction. */
export function orderFactoryCapture() {
  const pooled = JSON.parse(gunzipSync(readFileSync(join(__dirname, '../fixtures/current-order-expired-native/originals.json.gz'))).toString());
  const expand = (v: any): any => Array.isArray(v) ? v.map(expand) : !v || typeof v !== 'object' ? v
    : Object.keys(v).length === 1 && Number.isInteger(v.originalString) ? pooled.strings[v.originalString] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
  const capture = expand(pooled.cases.at(-1).original), manifest = capture.manifest;
  const release: OrderRelease = { releaseId: manifest.releaseId, manifestHash: orderHash(manifest), network: 'ton:localnet', factory: capture.original.factory,
    factoryCodeHash: manifest.contracts.SpotOrderFactory.codeHash, orderCodeHash: manifest.templates.SpotOrder };
  const rows = (capture.completeTransactions as OrderTransactionEvidence[]).slice()
    .sort((a, b) => verifyOrderTransaction(a).tx.lt < verifyOrderTransaction(b).tx.lt ? -1 : 1);
  return { capture, release, factory: release.factory, rows };
}

/** The factory's original rows, then `count` synthetic factory rows after the last of them. Each synthetic row links to
 * the previous one, commits its own before and after account cells, keeps the factory's data and has an empty-bodied
 * incoming message, so every per-row check of the order factory replay runs on it and it creates no order. Synthetic
 * rows are not consensus and qualify nothing; they only time and stress the replay. */
export function factoryGenerator() {
  const f = orderFactoryCapture(), original = f.rows.filter(row => row.account === f.factory);
  assert.equal(verifyOrderTransaction(original[0]).tx.prevTransactionLt, 0n, 'the factory history starts at its first transaction');
  original.slice(1).forEach((row, i) => assert(Cell.fromBase64(original[i].afterShardAccountBoc).equals(Cell.fromBase64(row.beforeShardAccountBoc)), 'linked factory history'));
  const template = loadTransaction(Cell.fromBase64(original.at(-1)!.transactionBoc).beginParse());
  assert(template.inMessage);
  let previousBoc = original.at(-1)!.afterShardAccountBoc, previous = loadShardAccount(Cell.fromBase64(previousBoc).beginParse());
  let previousAccount = Cell.fromBase64(previousBoc).refs[0], lt = template.lt, hash = previous.lastTransactionHash, now = template.now;
  const inMessage = { ...template.inMessage, body: Cell.EMPTY };
  function* generated(count: number) { for (let i = 0; i < count; i++) {
    // About one factory transaction a second, a few million logical-time units apart.
    lt += 3_000_000n + BigInt(i % 7919); now += 1;
    const account = { ...previous.account!, storage: { ...previous.account!.storage, lastTransLt: lt + 1n } };
    const accountCell = beginCell().storeBit(true).store(storeAccount(account)).endCell();
    const tx = beginCell().store(storeTransaction({ ...template, lt, prevTransactionLt: previous.lastTransactionLt, prevTransactionHash: hash, now, inMessage,
      outMessagesCount: 0, outMessages: Dictionary.empty<number, Message>(), stateUpdate: { oldHash: previousAccount.hash(), newHash: accountCell.hash() } })).endCell();
    const shard = { account, lastTransactionLt: lt, lastTransactionHash: BigInt('0x' + hex(tx)) };
    const after = beginCell().storeRef(accountCell).storeUint(shard.lastTransactionHash, 256).storeUint(lt, 64).endCell().toBoc().toString('base64');
    const evidence = { account: f.factory, transactionBoc: tx.toBoc().toString('base64'), beforeShardAccountBoc: previousBoc, afterShardAccountBoc: after };
    previousBoc = after; previous = shard; previousAccount = accountCell; hash = shard.lastTransactionHash;
    yield { evidence, lt: String(lt), hash: hex(tx), now };
  } }
  return { f, original, generated, time: () => now };
}
export function factoryHistory(count: number) {
  const g = factoryGenerator(), rows = [...g.original, ...Array.from(g.generated(count), row => row.evidence)];
  return { f: g.f, rows, utime: g.time() };
}

/** Retained rows of one account in logical-time order, answered like the database answers them. */
export function memoryStore(rows: OrderTransactionEvidence[]) {
  const list: Stored[] = rows.map((evidence, index) => {
    const tx = loadTransaction(Cell.fromBase64(evidence.transactionBoc).beginParse());
    return { lt: tx.lt.toString(), hash: hex(Cell.fromBase64(evidence.transactionBoc)), evidence, seqno: Math.floor(index / 4) + 1 };
  });
  const position = new Map(list.map((row, index) => [`${row.lt}:${row.hash}`, index]));
  const copy = (row: Stored) => ({ lt: row.lt, hash: row.hash, evidence: { ...row.evidence }, seqno: row.seqno });
  // First index whose lt is above `lt`.
  const above = (lt: bigint) => { let low = 0, high = list.length; while (low < high) { const mid = (low + high) >> 1; if (BigInt(list[mid].lt) <= lt) low = mid + 1; else high = mid; } return low; };
  const stats = { reads: 0 };
  const store: PhysicalEvidenceStore = {
    async evidenceBoundary(_account, lt, hash) { stats.reads++; const i = position.get(`${lt}:${hash}`); return i === undefined ? null : copy(list[i]); },
    async evidenceChain(_account, lt, limit) { stats.reads++; const end = above(BigInt(lt)); return list.slice(Math.max(0, end - limit), end).reverse().map(copy); },
    async evidenceAfter(_account, lt, limit) { stats.reads++; const start = above(BigInt(lt)); return list.slice(start, start + limit).map(copy); },
    async retain() {},
  };
  return { store, list, stats };
}
