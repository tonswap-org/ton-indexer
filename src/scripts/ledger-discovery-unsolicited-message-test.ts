import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { Address, beginCell, type Cell } from '@ton/core';
import type { RawMessage, RawTransaction } from '../data/dataSource';
import { LedgerGraphBuilder } from '../ledger/graph';
import { currentLaunchpadBindingFromManifest, verifyLaunchpadTransaction } from '../ledger/currentLaunchpadProof';
import { LAUNCH_OP } from '../ledger/currentLaunchpadState';
import type { WalletIdentityStore } from '../ledger/identities';
import type { PostgresLedgerStore } from '../ledger/store';
import { INTERNAL, NOTIFY } from '../ledger/wire';
import type { OrderTransactionEvidence } from '../orders/evidence';
import { originalProductCaptureAdapter } from './current-launchpad-native-evidence-test';
import { currentLaunchpadCaptures } from './support/currentLaunchpadCaptures';
import { currentLaunchpadProjectionFixture } from './support/currentLaunchpadFixture';
import { currentOptionsGraphFixture, currentOptionsProjectionFixture } from './support/currentOptionsFixture';

// Anyone can send an account a message of any shape for a few cents. Product
// discovery must treat such a message as nothing: it may not name a series or a
// child, and it may not make the owner's real positions undiscoverable.
const stranger = `0:${'5a'.repeat(32)}`, unknownSeries = 0xfeedfacecafen;
const body = (cell: Cell) => cell.toBoc().toString('base64');
const command = (op: number, ...fields: bigint[]) => { const b = beginCell().storeUint(op, 32); for (const f of fields) b.storeUint(f, 64); return b.endCell(); };
/** One more transaction of `account`, older than every captured one, carrying only the given messages. */
function unsolicited(template: RawTransaction, account: string, index: number, inbound: Cell | null, outbound: Array<{ destination: string; cell: Cell }> = []): RawTransaction {
  const message = (source: string, destination: string, cell: Cell): RawMessage => ({ source, destination, value: '50000000', body: body(cell), op: cell.beginParse().preloadUint(32), bounced: false, createdLt: String(index + 1) });
  return { ...template, lt: String(index + 1), hash: randomBytes(32).toString('base64'),
    ...(inbound ? { inMessage: message(stranger, account, inbound) } : { inMessage: undefined }),
    outMessages: outbound.map(o => message(account, o.destination, o.cell)) };
}
const notification = (forward: Cell) => beginCell().storeUint(NOTIFY, 32).storeUint(1, 64).storeCoins(1n).storeAddress(Address.parse(stranger)).storeBit(true).storeRef(forward).endCell();
const internalTransfer = (forward: Cell) => beginCell().storeUint(INTERNAL, 32).storeUint(1, 64).storeCoins(1n).storeAddress(Address.parse(stranger)).storeAddress(null).storeCoins(0n).storeBit(true).storeRef(forward).endCell();

async function options() {
  const root = join(__dirname, 'fixtures/current-options-native'), index = JSON.parse(readFileSync(join(root, 'index.json')).toString());
  const file = index.files.find((f: { originalFile: string }) => f.originalFile === 'buy-default.json'); assert(file);
  const capture = JSON.parse(brotliDecompressSync(readFileSync(join(root, file.file))).toString());
  for (const k of ['factory', 'vault', 'manager', 'governance', 'feeSink', 'treasury', 't3Root', 'activityRelay']) capture.binding.options[k] = Address.parse(capture.binding.options[k]);
  const owner: string = capture.request.owner, factory: string = capture.request.factory, vault: string = capture.request.vault, key = `current-options:${factory}`;
  const clean = await currentOptionsGraphFixture(currentOptionsProjectionFixture(capture));
  assert.equal(clean.bindings[key], true); assert(!clean.issues.includes('option_current_discovery_unavailable'));
  const children = [...clean.chains.keys()].sort();

  const input = currentOptionsProjectionFixture(capture), chain = input.chains.get(owner)!, template = chain.transactions[0];
  // Every current Options command shape, naming a series the factory never created,
  // sent to the owner directly and as the payload of a transfer notification.
  const shapes = [command(0x4f564259, 7n, unknownSeries, 1n), command(0x4f564644, 7n, unknownSeries), command(0x4f535757, 7n, unknownSeries, 1n),
    command(0x4f464558, 7n, unknownSeries, 1n, 0n), command(0x46455843, unknownSeries, 1n)];
  const junk = [...shapes.map((cell, i) => unsolicited(template, owner, i, cell)), ...shapes.map((cell, i) => unsolicited(template, owner, 10 + i, notification(cell)))];
  chain.transactions = [...junk, ...chain.transactions];
  const spammed = await currentOptionsGraphFixture(input);
  assert(!spammed.issues.includes('option_current_discovery_unavailable'), 'unsolicited messages cannot make Options discovery unavailable');
  assert.equal(spammed.bindings[key], true); assert(spammed.currentOptionsBinding);
  assert.deepEqual([...spammed.chains.keys()].sort(), children, 'unsolicited messages select no dependency');

  // The same commands sent by the owner to an account that is not the pinned
  // factory or vault name nothing either, and a command the owner did send to the
  // vault for a series the factory never created selected nothing on chain.
  const own = currentOptionsProjectionFixture(capture), ownChain = own.chains.get(owner)!;
  ownChain.transactions = [unsolicited(template, owner, 0, null, [...shapes.map(cell => ({ destination: stranger, cell })),
    { destination: vault, cell: command(0x4f535757, 7n, unknownSeries, 1n) }, { destination: factory, cell: command(0x46455843, unknownSeries, 1n) }]), ...ownChain.transactions];
  const misdirected = await currentOptionsGraphFixture(own);
  assert(!misdirected.issues.includes('option_current_discovery_unavailable')); assert.equal(misdirected.bindings[key], true);
  assert.deepEqual([...misdirected.chains.keys()].sort(), children);
  return 3;
}

async function launchpad() {
  let checks = 0;
  for (const { file, capture } of currentLaunchpadCaptures()) {
    if (file !== 'complete/0-default-complete.json') continue;
    const binding = currentLaunchpadBindingFromManifest(capture.release), adapter = originalProductCaptureAdapter(capture), factory = binding.manifest.contracts.SaleFactory!.address;
    const txs = (capture.completeTransactions as OrderTransactionEvidence[]).map(verifyLaunchpadTransaction);
    // A creator that supplied a sale: its real children must stay discoverable.
    const creators = new Set(capture.requests?.map((r: { owner: string }) => r.owner) ?? []);
    const build = async (owner: string, mutate: (chains: ReturnType<typeof currentLaunchpadProjectionFixture>['chains']) => void) => {
      const input = currentLaunchpadProjectionFixture({ binding, request: { owner }, completeTransactions: capture.completeTransactions });
      mutate(input.chains);
      const head = async (account: string) => adapter.source.getAccountState(account, { at: adapter.head });
      const store = { rawHistory: async (account: string) => (input.chains.get(account)?.transactions ?? []).map(raw => ({ raw })),
        pool: { query: async (sql: string, values: string[]) => {
          if (sql.startsWith('SELECT source_complete')) { const state = await head(values[0]); return { rows: [{ source_complete: true, head_lt: state.lastTxLt, head_hash: state.lastTxHash, head_observed_at: new Date(adapter.head.utime * 1000).toISOString() }] }; }
          if (sql.startsWith('SELECT snapshot')) { const snapshot = await input.stateAt(values[1], values[2], values[3]); return { rows: snapshot ? [{ snapshot }] : [] }; }
          throw Error(`Unexpected graph SQL: ${sql}`);
        } } } as unknown as PostgresLedgerStore;
      const identities = { resolve: async (account: string) => input.wallets.get(account) ?? null, known: async () => null,
        reader: { wallet: async () => { throw Error('No configured fixture roots'); } } } as unknown as WalletIdentityStore;
      const graph = new LedgerGraphBuilder('localnet', adapter.source, store, identities, async account => { const state = await head(account);
        return { account, generation: account, head: state.lastTxLt && state.lastTxHash ? { lt: state.lastTxLt, hash: state.lastTxHash } : null, complete: true, atBoundary: true, errorCode: null }; },
        { currentLaunchpadBinding: binding });
      const now = Date.now; Date.now = () => adapter.head.utime * 1000;
      try { return await graph.build(owner, owner, { boundary: adapter.head }); } finally { Date.now = now; }
    };
    const key = `current-launchpad:${factory}`;
    let owner: string | undefined, clean: Awaited<ReturnType<typeof build>> | undefined;
    for (const candidate of new Set([...creators, ...txs.map(t => t.account)]) as Set<string>) {
      const graph = await build(candidate, () => undefined).catch(() => null);
      if (graph?.currentLaunchpadBinding?.discoveredChildren?.length) { owner = candidate; clean = graph; break; }
    }
    assert(owner && clean, 'the capture holds an owner with discovered Launchpad children');
    assert.equal(clean.bindings[key], true);
    const ops = [LAUNCH_OP.CONTRIBUTE, LAUNCH_OP.CLAIM, LAUNCH_OP.FINALIZE, LAUNCH_OP.CANCEL, LAUNCH_OP.CREATED, LAUNCH_OP.VEST_CLAIM, 0x4a52434d];
    const spammed = await build(owner, chains => {
      const chain = chains.get(owner!)!, template = chain.transactions[0];
      chain.transactions = [...ops.map((op, i) => unsolicited(template, owner!, i, command(op, 7n))),
        ...ops.map((op, i) => unsolicited(template, owner!, 10 + i, notification(command(op, 7n)))), ...chain.transactions];
      for (const wallet of chains.values()) if (wallet.role === 'owned_jetton_wallet' && wallet.transactions.length)
        wallet.transactions = [...ops.map((op, i) => unsolicited(wallet.transactions[0], wallet.account, i, internalTransfer(command(op, 7n)))), ...wallet.transactions];
    });
    assert(!spammed.issues.includes('launchpad_current_discovery_unavailable'), 'unsolicited messages cannot make Launchpad discovery unavailable');
    assert.equal(spammed.bindings[key], true);
    assert.deepEqual(spammed.currentLaunchpadBinding?.discoveredChildren?.slice().sort(), clean.currentLaunchpadBinding!.discoveredChildren!.slice().sort());
    assert.deepEqual([...spammed.chains.keys()].sort(), [...clean.chains.keys()].sort(), 'unsolicited messages select no dependency');
    // A command the owner sent to an account that is no child of this factory is not Launchpad.
    const misdirected = await build(owner, chains => { const chain = chains.get(owner!)!;
      chain.transactions = [unsolicited(chain.transactions[0], owner!, 0, null, ops.map(op => ({ destination: owner!, cell: command(op, 7n) }))), ...chain.transactions]; });
    assert(!misdirected.issues.includes('launchpad_current_discovery_unavailable')); assert.equal(misdirected.bindings[key], true);
    checks += 3;
  }
  assert.equal(checks, 3);
  return checks;
}

async function main() {
  // An argument runs one product alone.
  const only = process.argv[2], checks = (only === 'launchpad' ? 0 : await options()) + (only === 'options' ? 0 : await launchpad());
  console.log(`Unsolicited messages: ${checks} checks passed; only the owner's own commands to the release's proven contracts select Options series and Launchpad children.`);
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
