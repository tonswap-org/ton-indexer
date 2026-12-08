import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createRefreshDependency } from '../ledger/chainSync';
import { LedgerGraphBuilder } from '../ledger/graph';
import type { WalletIdentityStore } from '../ledger/identities';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { createLogger } from '../utils/logger';
import { loadOpcodes } from '../utils/opcodes';
import { fixtureHead } from './support/chainFixture';
import { fakeChainSource } from './support/fakeChainSource';

async function main() {
  const address = (n: number) => '0:' + n.toString(16).padStart(64, '0');
  const owner = address(1);
  const roots = [10, 11, 12, 13].map(address);
  const wallets = [20, 21, 22, 23].map(address);
  const cycle = { boundary: fixtureHead(100) };

  // The pool is healthy and all five lock keys are distinct. Every account has
  // an already-complete empty physical history at the requested boundary.
  const query: LedgerSqlPool['query'] = async (sql, params) => {
    if (sql.includes('current_schema()')) return { rows: [{ schema: 'public' }] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
    if (sql.includes('FROM ledger_accounts a LEFT JOIN')) return { rows: [{ account: params![1] }] };
    if (sql.includes('FROM ledger_runs WHERE network=')) {
      return { rows: [{ generation: params![1], source_complete: true, head_lt: null, head_hash: null }] };
    }
    if (sql.includes('FROM ledger_runs WHERE generation=')) return { rows: [{ source_complete: true }] };
    if (sql.includes('FROM ledger_membership m JOIN ledger_transactions')) return { rows: [] };
    throw new Error('Unexpected SQL: ' + sql);
  };
  const store = new PostgresLedgerStore({ query, connect: async () => ({ query }), end: async () => {} });
  let activeReads = 0;
  let peak = 0;
  const source = fakeChainSource({ getAccountState: async (account, options) => {
    assert(wallets.includes(account));
    assert.deepEqual(options?.at, cycle.boundary);
    peak = Math.max(peak, ++activeReads);
    // Yield one event-loop turn per independent, successful chain read.
    await setImmediate();
    activeReads--;
    return { accountState: 'uninitialized', balance: '0' };
  } });
  const identities = { reader: { wallet: async (root: string) => ({
    status: 'not_deployed', root, wallet: wallets[roots.indexOf(root)], balanceRaw: '0',
  }) } } as unknown as WalletIdentityStore;
  const refresh = createRefreshDependency({ network: 'testnet', store, source, opcodes: loadOpcodes(),
    maxPagesPerAccount: 20, resolveIdentity: async () => null, logger: createLogger('silent') });
  const builder = new LedgerGraphBuilder('testnet', source, store, identities, refresh, { jettonRoots: roots });
  assert(await store.withAccountLock('testnet', owner, async () => {
    const graph = await builder.build(owner, owner, cycle);
    for (const wallet of wallets) assert.equal(graph.chains.get(wallet)?.atBoundary, true);
  }));
  assert.equal(peak, 4, 'independent wallet head reads must overlap inside a locked owner graph');
  console.log('Four independent wallet heads overlap during a locked owner graph refresh.');
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
