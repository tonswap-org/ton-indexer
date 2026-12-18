import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { RawTransaction } from '../data/dataSource';
import { ownerTraceNodes, projectOwnerLedger } from '../ledger/project';
import { currentDlmmOrderOriginals, currentDlmmFixtureBinding } from './support/currentDlmmFixture';
import { currentDlmmProjectionFixture } from './support/currentDlmmProjectionFixture';

// A pool, a factory or a token wallet of the release serves every user. An
// owner's projection may read only that owner's traces of such a chain: the
// rest, whoever wrote it and however long it is, is never loaded as evidence.
const stranger = `0:${'5a'.repeat(32)}`;
const hash = (label: string) => createHash('sha256').update(label).digest('base64');
function unrelated(template: RawTransaction, account: string, index: number): RawTransaction {
  const lt = String(BigInt(template.lt) * 1000n + BigInt(index));
  return { ...template, lt, hash: hash(`${account}:${index}`), prevTransactionLt: String(BigInt(lt) - 1n), prevTransactionHash: hash(`${account}:${index - 1}`),
    inMessage: { ...template.inMessage, source: stranger, destination: account, createdLt: String(BigInt(lt) - 1n) }, outMessages: [] };
}

async function main() {
  let checks = 0;
  const c = currentDlmmOrderOriginals()[0], binding = currentDlmmFixtureBinding(c), pool0 = binding.pools[0].pool;
  const sharedAccounts = [pool0, ...binding.pools[0].wallets.filter(w => w.owner === pool0).map(w => w.address)];
  const build = () => currentDlmmProjectionFixture({ binding, request: { owner: c.original.wallet }, transactions: c.completeTransactions });
  const confirmed = (events: Awaited<ReturnType<typeof projectOwnerLedger>>['events']) => events.filter(e => e.settlement?.status === 'confirmed').map(e => e.id).sort();
  const plain = await projectOwnerLedger(build());
  assert(plain.events.some(e => e.settlement?.currentDlmm?.order?.address === c.original.order && e.settlement?.status === 'confirmed'));
  // Naming the shared chains changes nothing for a history that holds only the owner's traces.
  const scoped = await projectOwnerLedger({ ...build(), sharedAccounts });
  assert.deepEqual(scoped.events, plain.events); checks += 2;
  // 2,000 transactions of other users on every shared chain: none is read as
  // evidence (no boundary read, no event, no issue) and the owner's result is unchanged.
  const busy = build(), added = new Set<string>();
  for (const account of sharedAccounts) {
    const chain = busy.chains.get(account)!, extra = Array.from({ length: 2000 }, (_, i) => unrelated(chain.transactions.at(-1)!, account, i + 1));
    for (const raw of extra) added.add(`${account}:${raw.lt}`);
    chain.transactions = [...chain.transactions, ...extra];
  }
  let foreignReads = 0; const stateAt = busy.stateAt;
  busy.stateAt = async (account, lt, h, successor) => { if (added.has(`${account}:${lt}`) || (successor && added.has(`${account}:${successor.lt}`))) foreignReads++; return stateAt(account, lt, h, successor); };
  const result = await projectOwnerLedger({ ...busy, sharedAccounts });
  assert.equal(foreignReads, 0, 'other users\' transactions on a shared chain are never read as this owner\'s evidence');
  assert.deepEqual(confirmed(result.events), confirmed(plain.events)); assert.deepEqual(result.events, plain.events); checks += 3;
  // Trace selection on plain shapes: a trace is kept whole when any of its
  // transactions belongs to a scoped account, and dropped whole otherwise.
  const tx = (account: string, lt: number, from: [string, number] | null, to: Array<[string, number]>) => ({ account, raw: { lt: String(lt), hash: `${account}:${lt}`,
    inMessage: from ? { source: from[0], destination: account, createdLt: String(from[1]) } : undefined,
    outMessages: to.map(([destination, createdLt]) => ({ source: account, destination, createdLt: String(createdLt) })) } as unknown as RawTransaction });
  const [owner, wallet, poolWallet, pool, other] = [1, 2, 3, 4, 5].map(n => `0:${String(n).repeat(64)}`);
  const nodes = [tx(owner, 10, null, [[wallet, 11]]), tx(wallet, 12, [owner, 11], [[poolWallet, 13]]), tx(poolWallet, 14, [wallet, 13], [[pool, 15]]), tx(pool, 16, [poolWallet, 15], [[poolWallet, 17]]),
    tx(poolWallet, 18, [pool, 17], [[wallet, 19]]), tx(wallet, 20, [poolWallet, 19], []),
    // Another user's swap through the same pool, and a keeper call that pays this owner.
    tx(poolWallet, 30, [other, 29], [[pool, 31]]), tx(pool, 32, [poolWallet, 31], []), tx(pool, 40, [other, 39], [[poolWallet, 41]]), tx(poolWallet, 42, [pool, 41], [[wallet, 43]]), tx(wallet, 44, [poolWallet, 43], [])];
  const kept = ownerTraceNodes(nodes, account => account === owner || account === wallet).map(n => `${n.account}:${n.raw.lt}`);
  assert.deepEqual(kept, [owner + ':10', wallet + ':12', poolWallet + ':14', pool + ':16', poolWallet + ':18', wallet + ':20', pool + ':40', poolWallet + ':42', wallet + ':44']);
  // A message whose claimed sender is not the transaction's own account links nothing.
  const forged = [tx(owner, 10, null, [[pool, 11]]), { ...tx(pool, 12, [owner, 11], []), raw: { ...tx(pool, 12, [owner, 11], []).raw, inMessage: { source: owner, destination: other, createdLt: '11' } } as unknown as RawTransaction }];
  assert.deepEqual(ownerTraceNodes(forged, account => account === owner).map(n => n.account), [owner]);

  checks += 2;
  console.log(`Shared history: ${checks} checks passed; an owner's projection reads only its own traces of release contracts.`);
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
