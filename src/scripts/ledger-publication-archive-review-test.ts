import assert from 'node:assert/strict';
import { LedgerGraphBuilder } from '../ledger/graph';
import { archiveBindingKey, decidePublication, parseArchiveBindingKey, recheckPublishedArchiveBindings, type PublicationInputs } from '../ledger/publication';
import type { PostgresLedgerStore } from '../ledger/store';
import type { WalletIdentityStore } from '../ledger/identities';
import { fakeChainSource } from './support/fakeChainSource';
import { fixtureHead } from './support/chainFixture';

// Independent reviewer: a decoder catches archive read errors as unavailable
// proof. The input publication rule must still retain its prior authority.
async function main() {
  const owner = `0:${'01'.repeat(32)}`, account = `0:${'02'.repeat(32)}`, hash = Buffer.alloc(32, 3).toString('base64');
  const snapshot = { account, lt: '10', hash, seqno: 80, state: { balance: '0', accountState: 'active' as const, lastTxLt: '10', lastTxHash: hash } };
  let cached: unknown = snapshot;
  let fail = false;
  const store = { rawHistory: async () => [], pool: { query: async (sql: string) => {
    if (sql.includes('SELECT snapshot FROM ledger_account_states')) {
      if (fail) throw Error('temporary database read failure');
      return { rows: [{ snapshot: cached }] };
    }
    return { rows: [{ source_complete: true, head_lt: '10', head_hash: hash }] };
  } } } as unknown as PostgresLedgerStore;
  const identities = {} as WalletIdentityStore;
  const build = (source = fakeChainSource()) => new LedgerGraphBuilder('testnet', source, store, [], undefined, identities,
    async () => { throw Error('unexpected dependency'); }).build(owner, 'owner-generation', { boundary: fixtureHead(100) });
  const first = await build();
  assert.deepEqual(await first.stateAt(account, '10', hash), snapshot);
  const previous: PublicationInputs = { accounts: [{ account: owner, headLt: '10', headHash: hash }], bindings: structuredClone(first.bindings) };
  fail = true;
  const next = await build();
  await next.stateAt(account, '10', hash).catch(() => null); // existing product decoders do this
  assert.equal(decidePublication(previous, { accounts: previous.accounts, bindings: next.bindings }).publish, false,
    'a previously resolved immutable archive cannot disappear from a newly published projection on a caught DB read failure');
  fail = false;
  assert.deepEqual(await next.stateAt(account, '10', hash), snapshot);
  assert.equal(decidePublication(previous, { accounts: previous.accounts, bindings: next.bindings }).publish, false,
    'a later successful reread cannot erase an earlier caught proof failure in the same projection');
  const recovered = await build();
  assert.deepEqual(await recovered.stateAt(account, '10', hash), snapshot);
  assert.equal(decidePublication(previous, { accounts: previous.accounts, bindings: recovered.bindings }).publish, true,
    'a fresh cycle can publish after all historical inputs recover');
  const zero = Buffer.alloc(32).toString('base64'), cursor = { lt: '10', hash };
  const legacyKey = archiveBindingKey(owner, '0', zero), firstKey = archiveBindingKey(owner, '0', zero, cursor);
  assert.deepEqual(parseArchiveBindingKey(legacyKey), { account: owner, lt: '0', hash: zero });
  assert.deepEqual(parseArchiveBindingKey(firstKey), { account: owner, lt: '0', hash: zero, successor: cursor });
  const laterKey = archiveBindingKey(owner, '0', zero, { ...cursor, lt: '30' });
  const differentHash = Buffer.alloc(32, 9).toString('base64');
  assert.equal(new Set([legacyKey, firstKey, laterKey, archiveBindingKey(owner, '0', zero, { ...cursor, hash: differentHash })]).size, 4);
  const missing = await build();
  missing.chains.get(owner)!.transactions.push({ ...cursor, hash: differentHash, prevTransactionLt: '0', prevTransactionHash: zero,
    utime: 1, success: true, outMessages: [] });
  missing.bindings[laterKey] = true;
  await recheckPublishedArchiveBindings({ [firstKey]: true }, missing);
  assert.equal(missing.bindings[firstKey], false, 'A transaction with the same LT and another hash cannot restore the published predecessor');
  assert.equal(decidePublication({ ...previous, bindings: { [firstKey]: true } }, { ...previous, bindings: missing.bindings }).publish, false);
  const absent = { balance: '0', accountState: 'uninitialized' as const, provenAbsent: true as const, codeBoc: null, dataBoc: null };
  const empty = { accountState: 'uninitialized' as const, balance: '0', lastTxLt: '0', lastTxHash: zero };
  const historical = fakeChainSource({
    getAccountState: async () => absent,
    getMasterchainSeqnoAtTime: async () => snapshot.seqno,
    getAccountStateAtSeqno: async (_account, seqno) => ({
      ...(seqno < snapshot.seqno ? empty : seqno === snapshot.seqno ? snapshot.state : absent), sourceMasterchain: fixtureHead(seqno),
    }),
  });
  const deleted = await build(historical);
  assert.equal((await historical.getAccountState(account)).provenAbsent, true);
  assert.deepEqual(await deleted.stateAt(account, cursor.lt, cursor.hash), snapshot, 'the immutable deployed snapshot remains readable after deletion');
  cached = undefined;
  const original = { ...cursor, prevTransactionLt: '0', prevTransactionHash: zero, success: true, utime: snapshot.seqno, outMessages: [] };
  assert.equal((await deleted.stateAt(account, '0', zero, original))?.seqno, snapshot.seqno - 1,
    'the stored transaction identifies its historical predecessor even when the account is absent at the captured head');
  const observed: number[] = [];
  const past = fakeChainSource({ getAccountStateAtSeqno: async (_account, seqno) => {
    observed.push(seqno);
    const state = seqno < 80 ? { lastTxLt: '1', lastTxHash: Buffer.alloc(32, 1).toString('base64') } : snapshot.state;
    return { balance: '0', ...state, sourceMasterchain: fixtureHead(seqno) };
  } });
  const atHead = fixtureHead(100);
  for (const invalid of [
    { ...snapshot, seqno: 101 },
    { ...snapshot, state: { ...snapshot.state, lastTxHash: Buffer.alloc(32, 7).toString('base64') } },
    { ...snapshot, state: { ...snapshot.state, sourceMasterchain: fixtureHead(81) } },
    { ...snapshot, seqno: 100, state: { ...snapshot.state, sourceMasterchain: { ...atHead, rootHashHex: 'c'.repeat(64) } } },
  ]) {
    cached = invalid;
    observed.length = 0;
    const graph = await build(past), state = await graph.stateAt(account, '10', hash);
    assert.equal(state?.seqno, 80);
    assert.equal(state?.state.sourceMasterchain?.seqno, 80);
    assert(observed.length && Math.max(...observed) <= atHead.seqno, 'a mismatched cache row is re-read within the captured head');
  }
  console.log('PASS archive publication recovery, successor-bound predecessor checks and historical reads after deletion');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
