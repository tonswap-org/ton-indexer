/** The open-order list from the kept factory replay, against the original expired-order sandbox cases: one child
 * created, repaired and recreated, delayed and rejected initializations, funding and refunds. Every prefix of a case's
 * complete history is a head of a synthetic chain; the list at that head must equal the open orders decoded directly
 * from the child's own rows up to it, while one long-lived replay carries on from the previous head, so each
 * collection reads only the factory's new rows. Synthetic heads are not consensus. */
import assert from 'node:assert/strict';
import { loadMessage } from '@ton/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { ChainSource } from '../data/dataSource';
import { factoryOrderCreation, orderHash, type OrderCreation, type OrderRelease } from '../orders/discovery';
import { activeOrderAccount, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { decodeOrderState } from '../orders/state';
import { collectCurrentOrders, OPEN_ORDER_CREATIONS, OrderFactoryReplay } from '../runtime/orderChain';
import { ReplayPage, replayId, replayJson } from '../runtime/replayPage';
import { MemoryReplayStore } from '../runtime/replayStore';
import { createAccountReplayIndex, shareAccountReplays } from '../runtime/accountReplayIndex';
import { syntheticBlockChain } from './support/syntheticBlockChain';

const bytes = readFileSync(join(__dirname, 'fixtures/current-order-expired-native/originals.json.gz'));
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'a38d36e1277d25eac4f45e6972263260ba3f950bcd884740eef13914fcaa8eef');
const pooled = JSON.parse(gunzipSync(bytes).toString());
function expand(v: any): any {
  if (Array.isArray(v)) return v.map(expand);
  if (!v || typeof v !== 'object') return v;
  if (Object.keys(v).length === 1 && Number.isInteger(v.originalString)) return pooled.strings[v.originalString];
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
}
/** Every child of `factory` up to the cut, decoded directly from its last row: ended when its state is closed, open
 * while initialized and not closed. Children are the accounts that hold the pinned order code. */
function children(rows: OrderTransactionEvidence[], factory: string, codeHash: string) {
  const last = new Map<string, OrderTransactionEvidence>();
  for (const row of rows) last.set(row.account, row);
  const open = new Map<string, ReturnType<typeof decodeOrderState>>(), ended = new Set<string>();
  for (const [account, row] of last) {
    const shard = orderShard(row.afterShardAccountBoc, account).shard, active = shard.account?.storage.state.type === 'active' ? shard.account.storage.state.state : null;
    if (!active?.code || active.code.hash().toString('hex') !== codeHash) continue;
    const state = decodeOrderState(activeOrderAccount(shard, codeHash).data);
    if (state.factory.toRawString() !== factory) continue;
    if (state.state === 3) ended.add(account); else if (state.state !== 0) open.set(account, state);
  }
  return { open, ended };
}
const sorted = (values: Iterable<string>) => [...values].sort();

/** Synthetic storage cardinality. Native rows below independently qualify the
 * producer and child decoder. More duplicates than a store page can return
 * must still take two single-row seeks for an open child. */
async function duplicateCreationPages() {
  const db = new MemoryReplayStore(), address = '0:' + '3'.repeat(64), owner = '0:' + '4'.repeat(64);
  const a = 'a'.repeat(64), b = 'b'.repeat(64), position = replayId(1);
  const pending = { address, owner, nonce: '8', mixedIdentity: false, position, after: replayId(0), last: replayId(5000) };
  const all = new Map([['pending/' + position, replayJson(pending)], ['child/' + address, Buffer.from(position)]]);
  for (let i = 1; i <= 5010; i++) {
    const termsHash = i === 1 || i === 4999 ? a : b;
    const creation: OrderCreation = { address, owner, nonce: '8', factoryLt: String(i), factoryHash: a, messageHash: b,
      seqno: i, termsHash, termsBoc: 'synthetic' };
    const id = replayId(i);
    all.set('creation/' + address + '/' + id, replayJson(creation));
    all.set('terms/' + address + '/' + termsHash + '/' + id, Buffer.alloc(0));
  }
  await db.transaction('orders', address, 'test', tx => tx.write(all));
  await db.transaction('orders', address, 'test', async tx => {
    const sizes: number[] = [], page = new ReplayPage({ ...tx, scan: (prefix, after, limit) => {
      sizes.push(limit); return tx.scan(prefix, after, limit);
    } });
    const match = async (child: typeof pending, terms: string) => (await OrderFactoryReplay.candidates(page, child, terms)).map(c => c.factoryLt);
    assert.deepEqual(await match(pending, b), ['1', '2']);
    await OrderFactoryReplay.forget(page, pending, replayId(2500)); await page.flush();
    const remaining = JSON.parse(page.get('pending/' + position)!.toString());
    assert.equal(remaining.position, position);
    assert.deepEqual(await match(remaining, a), ['2501', '4999']);
    assert.deepEqual(sizes, [1, 1, 1, 1]);
    // 5000 creations of one order (only its owner can make them, at fee cost each): the item lists the earliest
    // OPEN_ORDER_CREATIONS, says the list is cut, and the cycle reads one page of OPEN_ORDER_CREATIONS + 1 rows.
    sizes.length = 0;
    const references = await OrderFactoryReplay.creationReferences(page, remaining, { factoryLt: '1', factoryHash: a });
    assert.equal(references.creations.length, OPEN_ORDER_CREATIONS, 'the published list is bounded');
    assert.equal(references.creationsComplete, false);
    assert.deepEqual(references.creations[0], { factoryLt: '1', factoryHash: a }, 'the original creation comes first');
    assert.deepEqual(references.creations.at(-1), { factoryLt: String(OPEN_ORDER_CREATIONS), factoryHash: a });
    assert.deepEqual(sizes, [OPEN_ORDER_CREATIONS + 1], 'one bounded read');
    // The creation the child's state is explained by (here the unretired 4999 with terms a) is always listed.
    sizes.length = 0;
    const live = await OrderFactoryReplay.creationReferences(page, remaining, { factoryLt: '4999', factoryHash: a });
    assert.equal(live.creations.length, OPEN_ORDER_CREATIONS); assert.equal(live.creationsComplete, false);
    assert.deepEqual(live.creations.slice(0, -1), references.creations.slice(0, -1), 'with the earliest before it');
    assert.deepEqual(live.creations.at(-1), { factoryLt: '4999', factoryHash: a });
    assert.deepEqual(sizes, [OPEN_ORDER_CREATIONS + 1]);
    await assert.rejects(OrderFactoryReplay.creationReferences(page, { ...remaining, last: replayId(3) }, { factoryLt: '4999', factoryHash: a }),
      /identity mismatch/, 'a complete list without the explaining creation is refused');
    assert.deepEqual((await OrderFactoryReplay.creations(page, pending, replayId(4997), 32)).map(c => c.factoryLt), ['4998', '4999', '5000']);
    await OrderFactoryReplay.forget(page, remaining, replayId(5000)); await page.flush();
    assert.equal(page.get('pending/' + position), null);
    assert.deepEqual(await match(pending, b), ['1', '2'], 'a selected immutable range survives retirement and later appends');
  });
}

async function main() {
  await duplicateCreationPages();
  let collections = 0, opened = 0, checked = 0;
  // The cases grow one factory's history: the last one holds every earlier case's order (original, delayed, repaired,
  // rejected and recovered creations), each a head at every one of its rows.
  const cases = pooled.cases.map((selected: any) => expand(selected.original));
  for (const c of [cases.at(-1)]) {
    const p = c.original, manifest = c.manifest;
    const release: OrderRelease = { releaseId: manifest.releaseId, manifestHash: orderHash(manifest), network: 'ton:localnet', factory: p.factory,
      factoryCodeHash: manifest.contracts.SpotOrderFactory.codeHash, orderCodeHash: manifest.templates.SpotOrder };
    const rows = (c.completeTransactions as OrderTransactionEvidence[]).map(row => ({ row, lt: verifyOrderTransaction(row).tx.lt }))
      .sort((a, b) => a.lt < b.lt ? -1 : a.lt > b.lt ? 1 : 0).map(({ row }) => row);
    const factoryIndex = rows.findIndex(row => row.account === p.factory);
    assert(factoryIndex >= 0 && verifyOrderTransaction(rows[factoryIndex]).tx.prevTransactionLt === 0n, 'the case holds the factory from its first transaction');
    const all = children(rows, p.factory, release.orderCodeHash), accounts = new Set([p.factory, ...all.open.keys(), ...all.ended]);
    assert(all.open.size === 0 && cases.every((other: any) => other.original.factory === p.factory && all.ended.has(other.original.order)), 'every case\'s order is here and ends closed');
    // One long-lived index across heads, as one server keeps it across collections.
    const index = createAccountReplayIndex();
    let factorySeen = 0, endedSeen = new Set<string>(), sawOpen = false;
    const cuts = rows.map((row, i) => i + 1).filter(k => k > factoryIndex && accounts.has(rows[k - 1].account));
    for (const k of cuts) {
      const prefix = rows.slice(0, k), chain = syntheticBlockChain({ rows: prefix, account: async () => null,
        getter: async () => { throw Error('no getter is read'); } });
      shareAccountReplays(chain.store, index);
      let currentReads = 0;
      const source: ChainSource = { ...chain.source, getAccountState: async (address, read) => { currentReads++; return chain.source.getAccountState(address, read); } };
      const snapshot = await collectCurrentOrders(source, release, chain.store, { now: () => chain.head.utime * 1000 });
      collections++;
      if (process.env.ORDER_LIST_TRACE) console.log(`case ${checked} cut ${k} reads ${currentReads} archive ${chain.stats.archiveReads} orders ${snapshot.orders.length} gaps ${snapshot.coverage.gaps.length}`);
      const factoryRows = prefix.filter(row => row.account === p.factory), expected = children(prefix, p.factory, release.orderCodeHash);
      const created = (history: OrderTransactionEvidence[]) => new Set(history.flatMap(row =>
        [...verifyOrderTransaction(row).outgoing.values()].flatMap(cell => {
          const m = loadMessage(cell.beginParse());
          return m.info.type === 'internal' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x4f494e49 ? [m.info.dest.toRawString()] : [];
        })));
      assert.deepEqual(snapshot.coverage.gaps, [], `case ${checked} cut ${k}: complete`); assert.equal(snapshot.coverage.complete, true);
      assert.equal(snapshot.coverage.fromLt, verifyOrderTransaction(rows[factoryIndex]).tx.lt.toString(), 'coverage starts at the factory\'s first transaction');
      assert.deepEqual(snapshot.orders.map(o => o.address), sorted(expected.open.keys()), `case ${checked} cut ${k}: the list holds exactly the open children`);
      for (const item of snapshot.orders) {
        const state = expected.open.get(item.address)!; opened++; if (item.address === p.order) sawOpen = true;
        assert.equal(item.owner, state.owner.toRawString()); assert.equal(item.nonce, state.nonce.toString()); assert.equal(item.termsHash, state.termsHash);
        assert.equal(item.stage, state.state === 1 ? 'ACTIVE' : 'EXECUTING');
        assert(BigInt(item.creationLt) >= BigInt(snapshot.coverage.fromLt!) && BigInt(item.creationLt) <= BigInt(snapshot.coverage.toLt));
        const original = factoryRows.flatMap(row => {
          const creation = factoryOrderCreation(release, row, 0);
          return creation?.address === item.address ? [{ factoryLt: creation.factoryLt, factoryHash: creation.factoryHash }] : [];
        });
        assert.deepEqual(item.creations, original.slice(0, OPEN_ORDER_CREATIONS),
          'the public history lists the earliest original creations through the publication head');
        assert.equal(item.creationsComplete, original.length <= OPEN_ORDER_CREATIONS);
      }
      // The kept replay walks back only to its last factory row: the new factory rows are the only archive reads,
      // besides the lookup of where a pending creation's initialization went (the factory row and the child's row).
      assert(chain.stats.archiveReads <= factoryRows.length - factorySeen + 2, `case ${checked} cut ${k}: ${chain.stats.archiveReads} archive reads for ${factoryRows.length - factorySeen} new factory rows`);
      // A new initialization can recreate a child at an address whose earlier order ended.
      const newChildren = created(factoryRows.slice(factorySeen));
      assert(currentReads <= 1 + [...created(factoryRows)].filter(a => !endedSeen.has(a) || newChildren.has(a)).length, `case ${checked} cut ${k}: ${currentReads} current reads`);
      factorySeen = factoryRows.length; endedSeen = expected.ended;
    }
    assert(sawOpen, 'the case\'s own order is listed while open');
    // Every child has ended and left the replay: the next collection reads the factory alone.
    const chain = syntheticBlockChain({ rows, account: async () => null, getter: async () => { throw Error('no getter is read'); } });
    shareAccountReplays(chain.store, index);
    const reads: string[] = [];
    const source: ChainSource = { ...chain.source, getAccountState: async (address, read) => { reads.push(address); return chain.source.getAccountState(address, read); } };
    const last = await collectCurrentOrders(source, release, chain.store, { now: () => chain.head.utime * 1000 });
    assert.deepEqual(last.orders, []); assert.deepEqual(reads, [p.factory], 'an ended order is not read again');

    // Refusals: a child read that fails or answers another account's state is a gap, never an omission or an order.
    const open = cuts.find(k => children(rows.slice(0, k), p.factory, release.orderCodeHash).open.has(p.order))!;
    const others = sorted([...children(rows.slice(0, open), p.factory, release.orderCodeHash).open.keys()].filter(a => a !== p.order));
    for (const fault of ['unavailable', 'substituted'] as const) {
      const faulty = syntheticBlockChain({ rows: rows.slice(0, open), account: async () => null, getter: async () => { throw Error('no getter is read'); } });
      shareAccountReplays(faulty.store, createAccountReplayIndex());
      const lying: ChainSource = { ...faulty.source, getAccountState: async (address, read) => {
        if (address !== p.order) return faulty.source.getAccountState(address, read);
        if (fault === 'unavailable') throw Error('lite server timeout');
        const other = await faulty.source.getAccountState(p.factory, read);
        return other;
      } };
      const s = await collectCurrentOrders(lying, release, faulty.store, { now: () => faulty.head.utime * 1000 });
      assert.equal(s.coverage.complete, false, fault); assert.deepEqual(s.orders.map(o => o.address), others, fault);
      assert.deepEqual(s.coverage.gaps, [{ code: 'current_order_unavailable', account: p.order }], fault);
    }
    // A release whose factory pins another child code is refused outright.
    const pinned = syntheticBlockChain({ rows, account: async () => null, getter: async () => { throw Error('no getter is read'); } });
    await assert.rejects(collectCurrentOrders(pinned.source, { ...release, orderCodeHash: '0'.repeat(64) }, pinned.store, { now: () => pinned.head.utime * 1000 }), /child code/);
    // A factory history that does not reach its first transaction is incomplete, not an empty list.
    const cut = syntheticBlockChain({ rows: rows.filter((row, i) => !(row.account === p.factory && i === factoryIndex)), account: async () => null,
      getter: async () => { throw Error('no getter is read'); } });
    shareAccountReplays(cut.store, createAccountReplayIndex());
    const missing = await collectCurrentOrders(cut.source, release, cut.store, { now: () => cut.head.utime * 1000 });
    assert.equal(missing.coverage.complete, false); assert(missing.coverage.gaps.some(gap => gap.code === 'factory_history_incomplete'));
    checked += all.ended.size;
  }
  console.log(`Open-order list: ${checked} original orders of ${cases.length} cases, ${collections} heads (${opened} listed open orders) matched the children's own states, each collection reading only the factory's new rows and the children not yet ended.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
