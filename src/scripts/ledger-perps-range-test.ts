import { fixtureChainSource } from './support/chainFixture';
import { Address, beginCell } from '@ton/core';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { LEDGER_SCHEMA_MISMATCH, PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import assert from 'node:assert/strict';
import { findTransactionState } from '../ledger/archive';
import { capturePerpsRangeChain, ledgerFailureCode } from '../ledger/perpsRange';
import type {RawTransaction} from '../data/dataSource';
const hash = (n: number) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').toString('base64');
const tx = (n: number, utime: number): RawTransaction => ({ lt: String(n), hash: hash(n), prevTransactionLt: String(n - 1),
  prevTransactionHash: hash(n - 1), utime, success: true, outMessages: [] });
const bounds = { fromUtime: 100, toUtime: 200 }, head = { balance: '0', accountState: 'active' as const, lastTxLt: '5', lastTxHash: hash(5) };
const budget = () => ({ pages: 10, deadline: Date.now() + 5000 });
async function main() {
  // Current native peer/wallet qualification lives in ledger-current-perps-range-test.
  const data = [tx(5, 220), tx(4, 199), tx(3, 100), tx(2, 99), tx(1, 50)];
  let calls = 0;
  const source = fixtureChainSource({ getTransactions: async (_a: string, _limit: number, lt: string) => { calls++; return data.filter(t => BigInt(t.lt) <= BigInt(lt)).slice(0, 2); } });
  const result = await capturePerpsRangeChain(source, 'account', head, bounds, budget());
  assert.deepEqual(result.transactions.map(t => t.lt), ['4', '3']);
  assert.deepEqual(result.headTransactions.map(t => t.lt), ['5', '4', '3', '2']);
  assert.equal(result.boundary?.lt, '2');
  assert.equal(calls, 2, 'stops at lower witness without unrelated old tail');
  const bad = (mutate: (values: RawTransaction[]) => RawTransaction[]) => (fixtureChainSource({ getTransactions: async () => mutate(data.slice(0, 2)) }));
  await assert.rejects(() => capturePerpsRangeChain(bad(v => [{...v[0], hash: hash(8)}, v[1]]), 'account', head, bounds, budget()), /chain_unverified/);
  await assert.rejects(() => capturePerpsRangeChain(bad(v => [{...v[0], prevTransactionHash: hash(8)}, v[1]]), 'account', head, bounds, budget()), /chain_unverified/);
  await assert.rejects(() => capturePerpsRangeChain(bad(v => [v[0], {...v[1], utime: 221}]), 'account', head, bounds, budget()), /time_unverified/);
  await assert.rejects(() => capturePerpsRangeChain(source, 'account', head, bounds, { ...budget(), pages: 1 }), /capacity_exceeded/);
  for (const page of [[tx(1, 150)], [tx(2, 99)]]) {
    const allowance = budget(), first = page[0];
    const lateSource = fixtureChainSource({ getTransactions: async () => {
      allowance.deadline = Date.now() - 1;
      return page;
    } });
    await assert.rejects(capturePerpsRangeChain(lateSource, 'account', { ...head, lastTxLt: first.lt, lastTxHash: first.hash }, bounds, allowance),
      /perps_range_capacity_exceeded/, 'a terminal history page received after the budget expires cannot complete coverage');
  }
  await assert.rejects(() => capturePerpsRangeChain(fixtureChainSource({getTransactions: async () => []}), 'account', head, bounds, budget()), /chain_unverified/);
  assert.deepEqual(await capturePerpsRangeChain(source, 'account', {balance: '0', accountState: 'uninitialized'}, bounds, budget()), {transactions: [], headTransactions: [], boundary: null});
  await assert.rejects(() => capturePerpsRangeChain(source, 'account', {balance: '0', accountState: 'uninitialized'}, bounds, {pages: 10, deadline: Date.now() - 1}), /capacity_exceeded/, 'Empty custody peers cannot bypass the shared work deadline');
  const beforeHeadChecks = calls;
  for (const [lastTxLt, lastTxHash] of [['0', hash(1)], ['1', hash(0)], ['0', 'invalid']]) {
    await assert.rejects(capturePerpsRangeChain(source, 'account',
      { balance: '0', accountState: 'uninitialized', lastTxLt, lastTxHash }, bounds, budget()), /perps_range_head_unavailable/);
  }
  for (const lastTxHash of [hash(0), hash(0).replace(/=+$/, ''), '0'.repeat(64)]) {
    assert.deepEqual(await capturePerpsRangeChain(source, 'account',
      { balance: '0', accountState: 'uninitialized', lastTxLt: '0', lastTxHash }, bounds, budget()),
      { transactions: [], headTransactions: [], boundary: null });
  }
  assert.equal(calls, beforeHeadChecks);
  assert.equal(ledgerFailureCode({code: '22P05'}), 'ledger_storage_unavailable');
  // A socket or file failure carries an errno name; EPIPE, EPERM, EBADF and E2BIG have the SQLSTATE shape but are not the database's.
  for (const code of ['EPIPE', 'EPERM', 'EBADF', 'E2BIG'])
    assert.equal(ledgerFailureCode(Object.assign(Error(`write ${code}`), {code, errno: -32, syscall: 'write'})), 'history_source_unavailable', code);
  for (const code of ['40001', '57P01', 'XX000', 'HV00R']) assert.equal(ledgerFailureCode({code}), 'ledger_storage_unavailable', code);
  assert.equal(ledgerFailureCode(Error('provider unavailable')), 'history_source_unavailable');
  assert.equal(ledgerFailureCode(Error('perps_range_chain_unverified')), 'perps_range_chain_unverified');
  const probes: number[] = [];
  let wrongReplay = false;
  const archival = fixtureChainSource({ head: async () => ({seqno: 1000}),
    getAccountStateAtSeqno: async (_a: string, seq: number) => {
      probes.push(seq);
      if (seq < 800) throw Error('unrelated ancient archive unavailable');
      return {balance: '0', lastTxLt: seq < 900 ? '40' : '60', lastTxHash: hash(seq < 900 ? 40 : 60)};
    }, getAccountStateAtTransaction: async (_a: string, cursor: any, seq: number) => {
      assert.equal(seq, 900); assert.equal(cursor.lt, '50');
      return {balance: '0', lastTxLt: '50', lastTxHash: hash(wrongReplay ? 51 : 50)};
    } });
  assert.equal((await findTransactionState(archival, 'account', {lt: '50', hash: hash(50)}))?.seqno, 900);
  assert(probes.every(seq => seq >= 800), 'recent exact replay does not depend on ancient archives');
  probes.length = 0;
  assert.equal((await findTransactionState({...archival, head: async () => { throw Error('must retain captured head'); }}, 'account', {lt: '50', hash: hash(50)}, 910))?.seqno, 900);
  assert(probes.every(seq => seq <= 910), 'replay stays within the immutable captured head');
  for (const hint of [898, 900, 902]) {
    probes.length = 0;
    const located = await findTransactionState({ ...archival, getMasterchainSeqnoAtTime: async time => {
      assert.equal(time, 12345); return hint;
    } }, 'account', { lt: '50', hash: hash(50) }, 1000, { transactionTime: 12345 });
    assert.equal(located?.seqno, 900);
    assert.ok(probes.length <= 5 && probes.every(seq => seq >= 896 && seq <= 902), 'nearby hints bound archival reads');
  }
  const misleadingHint = { ...archival, getMasterchainSeqnoAtTime: async () => 9999 };
  probes.length = 0;
  assert.equal((await findTransactionState(misleadingHint, 'account', { lt: '50', hash: hash(50) }, 910,
    { transactionTime: 12345 }))?.seqno, 900);
  assert.ok(probes.every(seq => seq <= 910));
  wrongReplay = true;
  assert.equal(await findTransactionState({ ...archival, getMasterchainSeqnoAtTime: async () => 900 }, 'account',
    { lt: '50', hash: hash(50) }, 910, { transactionTime: 12345 }), null, 'a correct hint cannot authenticate an incorrect transaction hash');
  assert.equal(await findTransactionState(archival, 'account', {lt: '50', hash: hash(50)}), null, 'incorrect replay hash is never interpolated');
  assert.equal(await findTransactionState({...archival, getAccountStateAtTransaction: async () => { throw Error('archive unavailable'); }}, 'account', {lt: '50', hash: hash(50)}), null);
  const firstBlock = fixtureChainSource({
    getAccountStateAtSeqno: async (_account, seqno) => {
      if (seqno < 1) throw Error('block zero is not an archival block');
      return { balance: '1', lastTxLt: '5', lastTxHash: hash(5) };
    },
  });
  assert.equal((await findTransactionState(firstBlock, 'early', { lt: '5', hash: hash(5) }, 3))?.seqno, 1);
  const unknownPrevious = fixtureChainSource({ getAccountStateAtSeqno: async (_account, seqno) =>
    seqno === 1 ? { balance: '1', accountState: 'active' } : { balance: '1', lastTxLt: '5', lastTxHash: hash(5) } });
  assert.equal(await findTransactionState(unknownPrevious, 'unknown', { lt: '5', hash: hash(5) }, 2), null,
    'an active predecessor missing its transaction pointer cannot locate a transaction in the following block');
  const absentPrevious = (proven: boolean) => fixtureChainSource({ getAccountStateAtSeqno: async (_account, seqno) =>
    seqno === 1 ? { balance: '0', accountState: 'uninitialized', ...(proven ? { provenAbsent: true as const } : {}) }
      : { balance: '1', lastTxLt: '5', lastTxHash: hash(5) } });
  assert.equal(await findTransactionState(absentPrevious(false), 'unknown', { lt: '5', hash: hash(5) }, 2), null);
  assert.equal((await findTransactionState(absentPrevious(true), 'absent', { lt: '5', hash: hash(5) }, 2))?.seqno, 2,
    'the authenticated absence of a dictionary entry establishes a transaction-free predecessor');
  const contradictory = fixtureChainSource({ getAccountStateAtSeqno: async (_account, seqno) => seqno === 1
    ? { balance: '1', accountState: 'uninitialized', provenAbsent: true }
    : { balance: '1', lastTxLt: '5', lastTxHash: hash(5) } });
  assert.equal(await findTransactionState(contradictory, 'absent', { lt: '5', hash: hash(5) }, 2), null,
    'a positive balance contradicts dictionary absence and cannot date the following transaction');
  const skippedProbe = fixtureChainSource({ getAccountStateAtSeqno: async (_account, seqno) => seqno === 4
    ? { balance: '0', accountState: 'active' }
    : { balance: '1', lastTxLt: seqno < 7 ? '4' : '5', lastTxHash: hash(seqno < 7 ? 4 : 5) } });
  assert.equal((await findTransactionState(skippedProbe, 'retained', { lt: '5', hash: hash(5) }, 12))?.seqno, 7,
    'an unreadable exploratory probe cannot hide an independently verified pair of adjacent blocks');
  const nearRetentionEdge = (firstAvailable: number) => fixtureChainSource({
    getAccountStateAtSeqno: async (_account, seqno) => {
      if (seqno < firstAvailable) throw Error('pruned history');
      const lt = seqno < 900 ? 49 : 50;
      return { balance: '1', lastTxLt: String(lt), lastTxHash: hash(lt) };
    },
  });
  assert.equal((await findTransactionState(nearRetentionEdge(890), 'retained', { lt: '50', hash: hash(50) }, 1000))?.seqno, 900,
    'a pruned exploratory probe cannot hide the retained before and after blocks');
  assert.equal(await findTransactionState(nearRetentionEdge(910), 'pruned', { lt: '50', hash: hash(50) }, 1000), null,
    'a later readable copy of the state cannot identify a pruned containing block');
  const beforeActivation = (firstAvailable: number) => fixtureChainSource({
    getAccountStateAtSeqno: async (_account, seqno) => {
      if (seqno < firstAvailable) throw Error('pruned history');
      return seqno < 900
        ? { balance: '0', accountState: 'uninitialized', lastTxLt: '0', lastTxHash: hash(0) }
        : { balance: '1', accountState: 'active', lastTxLt: '50', lastTxHash: hash(50) };
    },
  });
  assert.equal((await findTransactionState(beforeActivation(890), 'retained', { lt: '0', hash: hash(0) }, 1000))?.seqno, 899,
    'an explicit pre-activation state can be proven from the retained archive');
  assert.equal(await findTransactionState(beforeActivation(900), 'pruned', { lt: '0', hash: hash(0) }, 1000), null,
    'pruned pre-activation history does not prove an empty account');
  const prunedTimeHint = { ...nearRetentionEdge(890), getMasterchainSeqnoAtTime: async () => 880 };
  assert.equal((await findTransactionState(prunedTimeHint, 'retained', { lt: '50', hash: hash(50) }, 1000,
    { transactionTime: 12345 }))?.seqno, 900, 'a pruned timestamp hint falls back to the captured head');
  const cancel = new AbortController();
  const interrupted = { ...archival, async getAccountStateAtTransaction() {
    cancel.abort(); return { balance: '1', lastTxLt: '50', lastTxHash: hash(50) };
  } };
  assert.equal(await findTransactionState(interrupted, 'cancelled', { lt: '50', hash: hash(50) }, 910,
    { signal: cancel.signal }), null, 'a replay that returns after cancellation cannot publish a boundary');
  const db = new PGlite();
  const pool: LedgerSqlPool = { query: async (q, p) => !p && q.includes(';') ? { rows: (await db.exec(q)).at(-1)?.rows ?? [] } : db.query(q, p),
    connect: async () => pool, end: () => db.close() };
  try {
    const schema = readFileSync('sql/ledger.sql', 'utf8');
    await db.exec(schema);
    await db.query("INSERT INTO ledger_accounts(network,account,error_code) VALUES('testnet','retained','history_source_unavailable')");
    await db.query("INSERT INTO ledger_runs(generation,network,account,head_lt,next_lt) VALUES('11111111-1111-4111-8111-111111111111','testnet','retained',96066824000008,52040825000001)");
    const before = (await db.query('SELECT * FROM ledger_runs')).rows;
    const store = new PostgresLedgerStore(pool);
    await store.initialize();
    await store.initialize();
    assert.deepEqual((await db.query('SELECT * FROM ledger_runs')).rows, before, 'repeat canonical startup preserves existing cursor evidence');
    assert.equal(((await db.query('SELECT error_code FROM ledger_accounts')).rows[0] as any).error_code, 'history_source_unavailable');
    await db.exec(schema);
    assert.deepEqual((await db.query('SELECT * FROM ledger_runs')).rows, before, 'canonical schema initialization is idempotent');
    await db.query('SELECT generation,generation_order,status,snapshot,backoff_seconds,retry_after FROM ledger_perps_ranges LIMIT 0');
    await db.query('ALTER TABLE ledger_perps_ranges DROP COLUMN retry_after');
    await assert.rejects(store.initialize(), (error: Error) => error.message === LEDGER_SCHEMA_MISMATCH
      && /retry_after/.test(String((error.cause as Error | undefined)?.message)), 'an obsolete range schema fails instead of defaulting missing retry metadata');
  } finally { await db.close(); }
  console.log('Perps interval head, boundary, chain, capacity and storage failure regressions passed.');
}
void main().catch(e => { console.error(e); process.exitCode = 1; });
