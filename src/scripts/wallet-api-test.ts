// What Fearless wallets rely on when this service answers for TON mainnet (INDEXER_PROFILE=wallet).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { Address, beginCell, Dictionary, TupleItem } from '@ton/core';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import { RawMessage, RawTransaction, TonDataSource } from '../data/dataSource';
import { LiteClientDataSource } from '../data/liteClientSource';
import { AccountIndex, IndexedJettonWallet, ToncenterIndex } from '../data/accountIndex';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { parseJettonMetadata } from '../utils/jettonMetadata';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { BackfillWorker } from '../workers/backfillWorker';
import { BlockFollower } from '../workers/blockFollower';

const raw = (digit: string) => `0:${digit.repeat(64)}`;
const friendly = (address: string, bounceable = true) => Address.parse(address).toString({ urlSafe: true, bounceable });
const owner = raw('1');
const friend = raw('2');
const usdt = raw('3');
const usdtWallet = raw('4');
const other = raw('5');
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const opcodes = loadOpcodes();

const int = (value: bigint): TupleItem => ({ type: 'int', value });
const slice = (address: string): TupleItem => ({ type: 'slice', cell: beginCell().storeAddress(Address.parse(address)).endCell() });
const noIndex: AccountIndex = { listWallets: async () => [], listTransactions: async () => [] };
const text = (value: string) => beginCell().storeUint(0, 32).storeStringTail(value).endCell();
const base64 = (cell: { toBoc(): Buffer }) => cell.toBoc().toString('base64');
const transferOrder = (amount: bigint, to: string, comment: string) =>
  beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).storeCoins(amount).storeAddress(Address.parse(to))
    .storeAddress(Address.parse(owner)).storeMaybeRef(null).storeCoins(1n).storeBit(true).storeRef(text(comment)).endCell();
const notice = (amount: bigint, from: string, comment: string) =>
  beginCell().storeUint(0x7362d09c, 32).storeUint(7, 64).storeCoins(amount).storeAddress(Address.parse(from))
    .storeBit(false).storeUint(0, 32).storeStringTail(comment).endCell();
const signedOrder: RawMessage = { destination: friendly(owner), op: 1, body: base64(text('signed')) };
const tx = (lt: number, fields: Partial<RawTransaction> = {}): RawTransaction => ({
  lt: String(lt), hash: `hash${lt}`, utime: lt, success: true, status: 'success', outMessages: [], prevLt: String(lt - 1), ...fields,
});

type Wallet = { owner: string; master: string; balance: bigint };

/** A chain with jetton wallets, and the jetton contracts that say which wallet is whose. */
function world(options: { index?: AccountIndex; env?: Partial<ReturnType<typeof loadConfig>> } = {}) {
  const wallets = new Map<string, Wallet>([[usdtWallet, { owner, master: usdt, balance: 5_000_000n }]]);
  const genuine = new Map<string, string>([[`${usdt}|${owner}`, usdtWallet]]);
  const reads: string[] = [];
  const source: TonDataSource = {
    network: 'mainnet',
    getMasterchainInfo: async () => ({ seqno: 1, timestamp: 1_000 }),
    getAccountState: async () => ({ balance: '12', lastTxLt: '3', lastTxHash: 'hash3', accountState: 'active' }),
    getTransactions: async () => [],
    async runGetMethod(target, method, args = []) {
      reads.push(`${method} ${target}`);
      const wallet = wallets.get(target);
      if (method === 'get_wallet_data') {
        return wallet ? { exitCode: 0, stack: [int(wallet.balance), slice(wallet.owner), slice(wallet.master)] } : { exitCode: 11, stack: [] };
      }
      if (method === 'get_wallet_address' && args[0]?.type === 'slice') {
        const asked = args[0].cell.beginParse().loadAddress().toRawString();
        return { exitCode: 0, stack: [slice(genuine.get(`${target}|${asked}`) ?? raw('9'))] };
      }
      return { exitCode: 11, stack: [] };
    },
    getJettonBalance: async () => null,
    getJettonMetadata: async () => null,
    close: async () => {},
  };
  const config = { ...loadConfig(), profile: 'wallet' as const, network: 'mainnet' as const, pageSize: 2, backfillPageBatch: 2,
    balanceCacheTtlMs: 0, txCacheTtlMs: 0, ...options.env };
  const store = new MemoryStore(config);
  const index = options.index ?? { ...noIndex, listWallets: async () => [entry()] };
  const service = new IndexerService(config, store, source, opcodes, [], undefined, undefined, index);
  const follower = new BlockFollower(config, store, source, opcodes, quiet, service);
  service.setCatchUpHistory((address) => follower.refreshAddress(address));
  return { config, store, source, service, wallets, genuine, reads };
}
const entry = (fields: Partial<IndexedJettonWallet> = {}): IndexedJettonWallet => ({
  wallet: usdtWallet, master: usdt, lastTxLt: '10', symbol: 'USDT', name: 'Tether USD', decimals: 6, ...fields,
});

test('payments out name everyone who was paid, how much, and the comment', () => {
  const { actions, ui } = classifyTransaction(friendly(owner, false), tx(3, {
    inMessage: signedOrder,
    fee: '4200',
    outMessages: [
      { source: friendly(owner), destination: friendly(friend), value: '700', op: 0, body: base64(text('rent')) },
      { source: friendly(owner), destination: friendly(other), value: '30' },
    ],
  }), opcodes);
  assert.deepEqual(actions, [
    { kind: 'transfer', asset: { kind: 'ton' }, amount: '700', from: friendly(owner), to: friendly(friend), source: 'out', comment: 'rent' },
    { kind: 'transfer', asset: { kind: 'ton' }, amount: '30', from: friendly(owner), to: friendly(other), source: 'out' },
  ]);
  assert.equal(ui.fee, '4200');
  assert.deepEqual(ui.detail, { kind: 'transfer', asset: 'ton', amount: '700' });
});

test('an incoming payment is marked as incoming whichever form the address has', () => {
  for (const address of [owner, friendly(owner), friendly(owner, false)]) {
    const { actions } = classifyTransaction(address, tx(3, {
      inMessage: { source: friendly(friend), destination: friendly(owner), value: '9' },
    }), opcodes);
    assert.deepEqual(actions, [{ kind: 'transfer', asset: { kind: 'ton' }, amount: '9', from: friendly(friend), to: friendly(owner), source: 'in' }]);
  }
});

test('jetton payments name the jetton, its decimals, the other party and the comment', async () => {
  const { service, source } = world();
  source.getTransactions = async () => [
    tx(3, { inMessage: { source: friendly(usdtWallet), destination: friendly(owner), value: '1', op: 0x7362d09c, body: base64(notice(25n, friend, 'thanks')) } }),
    tx(2, { prevLt: '0', inMessage: signedOrder, outMessages: [
      { source: friendly(owner), destination: friendly(usdtWallet), value: '50', op: 0x0f8a7ea5, body: base64(transferOrder(40n, friend, 'lunch')) },
    ] }),
  ];
  source.getJettonMetadata = async () => ({ decimals: 6 }); // as USDT does; its names come from the index
  const { txs } = await service.getTransactions(owner, 1);
  const asset = { kind: 'jetton', master: friendly(usdt), wallet: friendly(usdtWallet), symbol: 'USDT', name: 'Tether USD', decimals: 6 };
  assert.deepEqual(txs.map((item: any) => item.actions), [
    [{ kind: 'transfer', asset, amount: '25', from: friendly(friend), to: friendly(owner), source: 'in', comment: 'thanks' }],
    [{ kind: 'transfer', asset, amount: '40', from: friendly(owner), to: friendly(friend), source: 'out', comment: 'lunch' }],
  ]);
  assert.deepEqual(txs[0].detail, { kind: 'transfer', asset: friendly(usdt), amount: '25' });
});

test('a message that only pretends a jetton arrived is not shown as one', async () => {
  const { service, source, wallets } = world();
  const fake = raw('6');
  wallets.set(fake, { owner, master: usdt, balance: 1_000_000_000_000n });
  source.getTransactions = async () => [
    tx(3, { prevLt: '0', inMessage: { source: friendly(fake), destination: friendly(owner), value: '1', op: 0x7362d09c, body: base64(notice(1_000_000n, friend, 'you won')) } }),
  ];
  const { txs } = await service.getTransactions(owner, 1);
  assert.equal(txs[0].kind, 'contract_call');
  assert.deepEqual(txs[0].actions, [{ kind: 'contract_call', contract: friendly(fake) }]);
  assert.deepEqual(txs[0].detail, { kind: 'unknown' });
});

test('history that cannot be read is an error, never an empty history', async () => {
  const { service, source } = world();
  source.getTransactions = async () => { throw new Error('lite servers offline'); };
  await assert.rejects(service.getTransactions(owner, 1), /offline/);
  await assert.rejects(service.getTransactionsByCursor(owner, '3', 'hash3'), /offline/);
  source.getTransactions = async () => [tx(3, { prevLt: '0', inMessage: signedOrder })];
  assert.equal((await service.getTransactions(owner, 1)).history_complete, true);
  assert.deepEqual((await world().service.getTransactions(friend, 1)).txs, [], 'an account without transactions has an empty history');
});

test('a short answer from a lite server is not the end of the history', async () => {
  const { service, source } = world();
  const all = [7, 6, 5, 4, 3, 2, 1].map((lt) => tx(lt));
  source.getAccountState = async () => ({ balance: '1', lastTxLt: '7', lastTxHash: 'hash7' });
  source.getTransactions = async (_address, _limit, lt) => all.slice(lt ? all.findIndex((item) => item.lt === lt) : 0).slice(0, 2);
  const lts = async (page: number) => (await service.getTransactions(owner, page)).txs.map((item: any) => item.lt);
  assert.deepEqual(await lts(1), ['7', '6']);
  assert.equal((await service.getTransactions(owner, 1)).history_complete, false);
  assert.deepEqual(await lts(3), ['3', '2'], 'an older page is loaded before it is answered');
  assert.deepEqual(await lts(4), ['1']);
  assert.equal((await service.getTransactions(owner, 4)).history_complete, true);
});

test('an account that the chain removed and that is used again keeps its earlier history', async () => {
  // Used, removed, used, removed and used again.
  const all = [tx(9), tx(8, { prevLt: '0' }), tx(4, { prevLt: '0' }), tx(3), tx(2, { prevLt: '0' })];
  const index: AccountIndex = { ...noIndex, listTransactions: async (_account, limit, before) => {
    return all.filter((item) => !before || Number(item.lt) < Number(before)).slice(0, limit);
  } };
  const chain = (linked: RawTransaction[]): TonDataSource['getTransactions'] => async (_address, _limit, lt) => {
    const from = lt ? linked.findIndex((item) => item.lt === lt) : 0;
    return linked.slice(from, linked.findIndex((item, i) => i >= from && item.prevLt === '0') + 1);
  };
  const { service, source } = world({ index });
  source.getTransactions = chain(all);
  const page = async (number: number) => (await service.getTransactions(owner, number)).txs.map((item: any) => item.lt);
  assert.deepEqual(await page(1), ['9', '8']);
  assert.equal((await service.getTransactions(owner, 1)).history_complete, false);
  assert.deepEqual([await page(2), await page(3)], [['4', '3'], ['2']]);
  assert.equal((await service.getTransactions(owner, 1)).history_complete, true);
  const removed = world({ index });
  removed.source.getTransactions = async (address, limit, lt) => (lt ? chain(all)(address, limit, lt) : []);
  assert.deepEqual((await removed.service.getTransactions(owner, 1)).txs.map((item: any) => item.lt), ['9', '8']);
  const offline = world({ index: { ...noIndex, listTransactions: async () => { throw new Error('account index offline'); } } });
  await assert.rejects(offline.service.getTransactions(owner, 1), /index offline/);
});

test('an older page that no lite server keeps is an error', async () => {
  const { service, source } = world();
  source.getTransactions = async (_address, _limit, lt) => {
    if (lt) throw new Error('older blocks are not stored');
    return [tx(9), tx(8)];
  };
  assert.equal((await service.getTransactions(owner, 1)).txs.length, 2);
  await assert.rejects(service.getTransactions(owner, 2), /not stored/);
});

test('the lite client asks on from the last transaction until it has enough', async () => {
  const { Dictionary, storeTransaction } = await import('@ton/core');
  const encode = (lt: bigint) => beginCell().store(storeTransaction({
    address: 1n, lt, prevTransactionHash: lt - 1n, prevTransactionLt: lt - 1n, now: Number(lt), outMessagesCount: 0,
    oldStatus: 'active', endStatus: 'active', inMessage: null, outMessages: Dictionary.empty(Dictionary.Keys.Uint(15), undefined as any),
    totalFees: { coins: 77n }, stateUpdate: { oldHash: Buffer.alloc(32), newHash: Buffer.alloc(32) },
    description: { type: 'storage', storagePhase: { storageFeesCollected: 0n, storageFeesDue: null, statusChange: 'unchanged' } },
  } as any)).endCell().toBoc();
  const asked: Array<[string, number]> = [];
  const client = { getAccountTransactions: async (_who: Address, lt: string, _hash: Buffer, limit: number) => {
    asked.push([lt, limit]);
    return { transactions: encode(BigInt(lt)) };
  } };
  const source: LiteClientDataSource = new (LiteClientDataSource as any)('mainnet', client);
  const rows = await source.getTransactions(owner, 40, '3', Buffer.alloc(32).toString('base64'));
  assert.deepEqual(asked, [['3', 16], ['2', 16], ['1', 16]]);
  assert.deepEqual(rows.map((row) => [row.lt, row.prevLt, row.fee]), [['3', '2', '77'], ['2', '1', '77'], ['1', '0', '77']]);
});

test('the background reader keeps a history open while older transactions exist', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { config, store, source } = world();
  store.addTransactions(owner, [classifyTransaction(owner, tx(9), opcodes)]);
  source.getTransactions = async () => [tx(9)];
  const worker = new BackfillWorker(config, store, source, opcodes, quiet);
  t.after(() => worker.stop());
  worker.enqueue(owner);
  worker.start();
  t.mock.timers.tick(config.watchlistRefreshMs);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.get(owner)!.stats.historyComplete, false);
});

test('new transactions are in the history as soon as the account has them', async () => {
  const { service, source } = world({ env: { accountMaxAgeMs: 1 } });
  let newest = 3;
  source.getAccountState = async () => ({ balance: '1', lastTxLt: String(newest), lastTxHash: `hash${newest}` });
  source.getTransactions = async () => Array.from({ length: newest }, (_, i) => tx(newest - i)).slice(0, 4);
  await service.getTransactions(owner, 1);
  newest = 4;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual((await service.getTransactions(owner, 1)).txs.map((item: any) => item.lt), ['4', '3']);
});

test('jettons come from the chain, are checked with the jetton contract, and an emptied one reads zero', async () => {
  const fake = raw('6');
  const gone = raw('7');
  const empty = raw('8');
  const notcoin = raw('a');
  const { service, wallets, genuine } = world({ index: { ...noIndex, listWallets: async () => [
    entry(),
    entry({ wallet: fake }), // says it holds USDT, but USDT names another wallet
    entry({ wallet: gone }), // no such contract
    entry({ wallet: empty, master: notcoin, symbol: 'NOT', name: 'Notcoin', decimals: 9 }),
  ] } });
  wallets.set(fake, { owner, master: usdt, balance: 999n });
  wallets.set(empty, { owner, master: notcoin, balance: 0n });
  genuine.set(`${notcoin}|${owner}`, empty);
  const balance = await service.getBalance(owner);
  assert.deepEqual(balance.jettons, [
    { master: friendly(usdt), wallet: friendly(usdtWallet), balance: '5000000', symbol: 'USDT', name: 'Tether USD', decimals: 6 },
    { master: friendly(notcoin), wallet: friendly(empty), balance: '0', symbol: 'NOT', name: 'Notcoin', decimals: 9 },
  ]);
  assert.equal(balance.jettons_complete, true);
  assert.equal((await service.getBalances(owner)).jettons_complete, true);
});

test('a jetton that cannot be read fails the answer instead of vanishing from it', async () => {
  const { service, source } = world();
  source.runGetMethod = async () => null;
  await assert.rejects(service.getBalance(owner), /could not be read/);
  const offline = world({ index: { ...noIndex, listWallets: async () => { throw new Error('account index offline'); } } });
  await assert.rejects(offline.service.getBalances(owner), /index offline/);
});

test('what a jetton contract states about itself is read without its format byte', () => {
  const value = (content: string, marked: boolean) => (marked ? beginCell().storeUint(0, 8) : beginCell()).storeStringTail(content).endCell();
  for (const marked of [true, false]) {
    const facts = Dictionary.empty(Dictionary.Keys.Buffer(32), Dictionary.Values.Cell());
    for (const [name, content] of Object.entries({ symbol: 'USDT', decimals: '6' })) {
      facts.set(createHash('sha256').update(name).digest(), value(content, marked));
    }
    assert.deepEqual(parseJettonMetadata(beginCell().storeUint(0, 8).storeDict(facts).endCell()), { symbol: 'USDT', decimals: 6 });
  }
});

test('a jetton without known decimals is not guessed at', async () => {
  const { service } = world({ index: { ...noIndex, listWallets: async () => [entry({ decimals: undefined })] } });
  const { jettons, jettons_complete } = await service.getBalance(owner);
  assert.deepEqual([jettons[0].balance, jettons[0].decimals, jettons_complete], ['5000000', undefined, true]);
  const balances = await service.getBalances(owner);
  assert.deepEqual(balances.assets.map((asset) => asset.kind), ['native']);
  assert.equal(balances.jettons_complete, false);
  const emptied = world({ index: { ...noIndex, listWallets: async () => [entry({ decimals: undefined })] } });
  emptied.wallets.get(usdtWallet)!.balance = 0n;
  assert.equal((await emptied.service.getBalances(owner)).jettons_complete, true, 'none of an unknown jetton is still none');
});

test('an unchanged jetton wallet is not read again, a changed one is', async () => {
  let lastTxLt = '10';
  const { service, wallets, reads } = world({
    index: { ...noIndex, listWallets: async () => [entry({ lastTxLt })] },
    env: { accountMaxAgeMs: 1, accountIndexCacheMs: 1 },
  });
  const amount = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return (await service.getBalance(owner)).jettons[0].balance;
  };
  assert.equal(await amount(), '5000000');
  await amount();
  assert.equal(reads.filter((read) => read.startsWith('get_wallet_data')).length, 1);
  wallets.get(usdtWallet)!.balance = 1n;
  lastTxLt = '11';
  assert.equal(await amount(), '1');
  assert.equal(reads.filter((read) => read.startsWith('get_wallet_address')).length, 1);
});

test('an old amount is read again, and an unreadable account is an error', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { service, source, config } = world();
  assert.equal((await service.getBalance(owner)).updated_at, 1_000);
  source.getAccountState = async () => ({ balance: '13', lastTxLt: '3', lastTxHash: 'hash3', accountState: 'active' });
  t.mock.timers.tick(config.accountMaxAgeMs - 1);
  const recent = await service.getBalance(owner);
  assert.deepEqual([recent.ton.balance, recent.updated_at], ['12', 1_000], 'a recent read is reused and says when it was made');
  t.mock.timers.tick(1);
  assert.equal((await service.getBalance(owner)).ton.balance, '13');
  source.getAccountState = async () => { throw new Error('lite servers offline'); };
  t.mock.timers.tick(config.accountMaxAgeMs);
  await assert.rejects(service.getBalance(owner), /offline/);
  await assert.rejects(service.getState(owner), /offline/);
  await assert.rejects(service.getNativeState(owner), /offline/);
});

test('a wallet sequence number is never served from an old answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let seqno = 4n;
  const { service, source, config } = world();
  source.runGetMethod = async () => ({ exitCode: 0, stack: [int(seqno)] });
  assert.deepEqual((await service.runGetMethod(owner, 'seqno')).stack, [['num', '4']]);
  seqno = 5n;
  t.mock.timers.tick(config.stateCacheTtlMs + 1);
  await new Promise((resolve) => setTimeout(resolve, config.stateCacheTtlMs + 100));
  assert.deepEqual((await service.runGetMethod(owner, 'seqno')).stack, [['num', '5']]);
});

test('the time given for an account is the time of the chain, not of its last transaction', async () => {
  const { service, config } = world();
  service.setMasterchainInfo(1, 5_000);
  const app = Fastify();
  registerRoutes(app, config, service);
  const response = await app.inject({ method: 'POST', url: '/jsonRPC', payload: { method: 'getAddressInformation', params: { address: owner } } });
  assert.equal(response.json().result.sync_utime, 5_000);
  await app.close();
});

test('the wallet profile offers the wallet API and nothing of the exchange', async () => {
  const { service, config } = world();
  for (const walletLegacyClients of [false, true]) {
    const app = Fastify();
    registerRoutes(app, { ...config, walletLegacyClients }, service);
    const { capabilities, readOnly, chainId } = (await app.inject('/api/indexer/v1/service-info')).json();
    assert.equal(chainId, 'ton:mainnet');
    assert.equal(readOnly, true);
    assert.ok(['account-balance', 'account-balances', 'account-state', 'run-get-method', 'account-jettons', 'account-history']
      .every((name) => capabilities.includes(name)));
    // Released wallets ask for this one; without it they stay with tonapi.io.
    assert.equal(capabilities.includes('account-transactions'), walletLegacyClients);
    for (const path of [`accounts/${owner}/balance`, `accounts/${owner}/balances`, `accounts/${owner}/state`, `accounts/${owner}/txs?page=1`, 'health', 'openapi.json']) {
      assert.equal((await app.inject(`/api/indexer/v1/${path}`)).statusCode, 200, path);
    }
    for (const path of ['contracts', `perps/${owner}/snapshot`, `accounts/${owner}/swaps`, 'debug', 'stream', 'snapshot/save']) {
      const response = await app.inject(`/api/indexer/v1/${path}`);
      assert.deepEqual([response.statusCode, response.json().code], [404, 'not_available'], path);
    }
    await app.close();
  }
});

test('the index answer is read whole, for the right owner, or not at all', async () => {
  const row = (fields = {}) => ({ address: usdtWallet.toUpperCase(), owner: owner.toUpperCase(), jetton: usdt, last_transaction_lt: '10', ...fields });
  const metadata = { [usdt.toUpperCase()]: { is_indexed: true, token_info: [{ type: 'jetton_masters', symbol: 'USDT', name: 'Tether USD', extra: { decimals: '6' } }] } };
  const requests: Array<{ url: URL; headers: Record<string, string> }> = [];
  const index = (answers: Array<{ status?: number; body?: unknown }>, key?: string) =>
    new ToncenterIndex('https://index.example/api/v3', key, async (url, init) => {
      requests.push({ url: new URL(url), headers: init!.headers as Record<string, string> });
      const { status = 200, body } = answers.shift()!;
      return new Response(JSON.stringify(body ?? {}), { status });
    }, 0);
  assert.deepEqual(await index([{ status: 429 }, { body: { jetton_wallets: [row()], metadata } }], 'key').listWallets(friendly(owner)), [entry()]);
  assert.equal(requests[0].url.searchParams.get('owner_address'), owner);
  assert.equal(requests[0].url.searchParams.get('exclude_zero_balance'), 'false');
  assert.equal(requests[0].headers['x-api-key'], 'key');
  const full = Array.from({ length: 1_000 }, () => row());
  assert.equal((await index([{ body: { jetton_wallets: full } }, { body: { jetton_wallets: [row()] } }]).listWallets(owner)).length, 1_001);
  assert.equal(requests.at(-1)!.url.searchParams.get('offset'), '1000');
  assert.equal((await index([{ body: { jetton_wallets: [row()], metadata: { [usdt]: { is_indexed: false } } } }]).listWallets(owner))[0].decimals, undefined);
  for (const answers of [
    [{ status: 500 }],
    [{ status: 429 }, { status: 429 }, { status: 429 }],
    [{ body: {} }],
    [{ body: { jetton_wallets: [row({ owner: friend })] } }],
    [{ body: { jetton_wallets: [row({ last_transaction_lt: undefined })] } }],
    [1, 2, 3].map(() => ({ body: { jetton_wallets: full } })),
  ]) await assert.rejects(index(answers).listWallets(owner));
});

test('the index points at earlier transactions of the right account only', async () => {
  const hash = Buffer.alloc(32, 7).toString('base64');
  const urls: URL[] = [];
  const ask = (transactions: unknown, before?: string) => new ToncenterIndex('https://index.example/api/v3', undefined, async (url) => {
    urls.push(new URL(url));
    return new Response(JSON.stringify({ transactions }));
  }).listTransactions(owner, 2, before);
  assert.deepEqual(await ask([{ account: owner.toUpperCase(), lt: '4', hash }, { account: owner, lt: '3', hash }], '9'), [{ lt: '4', hash }, { lt: '3', hash }]);
  assert.deepEqual(['account', 'end_lt', 'sort', 'limit'].map((name) => urls[0].searchParams.get(name)), [owner, '8', 'desc', '2']);
  assert.deepEqual(await ask([]), []);
  await assert.rejects(ask([{ account: owner, lt: '3', hash }, { account: owner, lt: '4', hash }]), /out of order/);
  for (const row of [{ account: friend, lt: '4', hash }, { account: owner, lt: '9', hash }, { account: owner, lt: '4', hash: 'x' }, {}]) {
    await assert.rejects(ask([row], '9'));
  }
  await assert.rejects(ask(undefined));
});

test('settings are checked at start', () => {
  const load = (values: Record<string, string>) => {
    const before = { ...process.env };
    Object.assign(process.env, values);
    try {
      return loadConfig();
    } finally {
      for (const name of Object.keys(values)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  };
  assert.equal(load({ INDEXER_PROFILE: 'full' }).accountIndexUrl, undefined);
  assert.equal(load({ INDEXER_PROFILE: 'wallet', TON_NETWORK: 'mainnet' }).accountIndexUrl, 'https://toncenter.com/api/v3');
  assert.equal(load({ INDEXER_PROFILE: 'wallet', TON_NETWORK: 'testnet' }).accountIndexUrl, 'https://testnet.toncenter.com/api/v3');
  assert.throws(() => load({ INDEXER_PROFILE: 'wallets' }), /INDEXER_PROFILE/);
  for (const url of ['http://index.example', 'https://user:pass@index.example', 'https://index.example/?key=1']) {
    assert.throws(() => load({ ACCOUNT_INDEX_URL: url }), /ACCOUNT_INDEX_URL/);
  }
});

test('only the wallet profile starts on mainnet without the TONSWAP contracts', () => {
  const start = (profile: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, '..', 'index.ts')], {
      encoding: 'utf8',
      timeout: 30_000,
      // A list file that does not exist stops the start right after the contract check, without any network use.
      env: { ...process.env, INDEXER_PROFILE: profile, INDEXER_MODE: 'production', TON_NETWORK: 'mainnet', TON_DATASOURCE: 'lite',
        LITESERVER_POOL_MAINNET: 'no-such-file.json', PORT: '18799', TRUST_PROXY: 'false' },
    });
  assert.match(start('full').stderr, /Mainnet registry validation failed/);
  const wallet = start('wallet');
  assert.doesNotMatch(wallet.stderr, /registry/i);
  assert.match(wallet.stderr, /no-such-file\.json/);
});
