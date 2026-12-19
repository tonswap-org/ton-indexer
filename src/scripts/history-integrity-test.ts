import { fixtureChainSource, fixtureHead, type FixtureChainSource, type ChainFixtureOptions } from './support/chainFixture';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { BoundedLiteQueryError, LiteServerAnswerError } from '../data/boundedLiteEngine';
import { currentPoolFactoryFixture } from './support/currentPoolFactoryFixture';
import { testCurrentPoolTracker } from './current-pool-tracker-test';
import { loadConfig } from '../config';
import { ChainReadError, type ChainHead, type RawTransaction } from '../data/dataSource';
import { IndexerService } from '../indexerService';
import { PoolTracker } from '../poolTracker';
import { MemoryStore } from '../store/memoryStore';
import { createLogger } from '../utils/logger';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { BackfillWorker } from '../workers/backfillWorker';
import { BlockFollower, UNAVAILABLE_HISTORY_RETRY_MS } from '../workers/blockFollower';

const address = `0:${'1'.repeat(64)}`;
const hash = (lt: number) =>
  Buffer.from(BigInt(lt).toString(16).padStart(64, '0'), 'hex').toString('base64');

const linkedTx = (lt: number): RawTransaction => ({
  lt: String(lt),
  hash: hash(lt),
  prevTransactionLt: String(lt - 1),
  prevTransactionHash: hash(lt - 1),
  utime: lt,
  success: true,
  status: 'success',
  outMessages: [],
});

const linkedRange = (newest: number, oldest: number) =>
  Array.from({ length: newest - oldest + 1 }, (_, index) => linkedTx(newest - index));

const forkHash = (fork: string, lt: number) => {
  if (lt === 0) return hash(0);
  const value = Buffer.alloc(32);
  value.write(fork.slice(0, 8), 0, 'utf8');
  value.writeBigUInt64BE(BigInt(lt), 24);
  return value.toString('base64');
};

const forkTx = (fork: string, lt: number): RawTransaction => ({
  ...linkedTx(lt),
  hash: forkHash(fork, lt),
  prevTransactionHash: forkHash(fork, lt - 1),
});

const forkRange = (fork: string, newest: number, oldest: number) =>
  Array.from(
    { length: newest - oldest + 1 },
    (_, index) => forkTx(fork, newest - index)
  );

const makeSource = (overrides: ChainFixtureOptions = {}): FixtureChainSource => (fixtureChainSource({
  network: 'testnet',
  async head() {
    return { seqno: 1 };
  },
  async getAccountState() {
    return { balance: '1', lastTxLt: '7', lastTxHash: hash(7) };
  },
  async getTransactions() {
    return [];
  },
  async runGetMethod() {
    return null;
  },
  async walletBalance() {
    return null;
  },
  async jettonMetadata() {
    return null;
  },
  async close() {
    return;
  },
  ...overrides,
}));

const config = {
  ...loadConfig(),
  pageSize: 10,
  backfillPageBatch: 5,
  backfillMaxPagesPerAddress: 20,
  maxPagesPerAddress: 20,
  globalMaxPages: 100,
};
const opcodes = loadOpcodes();

const makeWorker = (store: MemoryStore, source: FixtureChainSource) =>
  new BackfillWorker(config, store, source, opcodes, createLogger('fatal'));

const waitForWorkerTurn = () => new Promise<void>(resolve => setImmediate(resolve));

const testBackfillResumesInterruptedAddress = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const source = makeSource({
    async getTransactions() {
      if (++reads === 1) await delayed;
      return linkedRange(3, 1);
    },
    async getAccountState() { return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) }; },
  });
  const worker = new BackfillWorker({ ...config, watchlistRefreshMs: 60_000 }, store, source, opcodes, createLogger('fatal'));
  worker.start();
  try {
    worker.enqueue(address);
    await (worker as any).tick();
    await waitForWorkerTurn();
    assert.equal(reads, 1);
    worker.stop();
    worker.start();
    release();
    await waitForWorkerTurn();
    assert.deepEqual(store.get(address)?.txs.map(tx => tx.lt), ['3'], 'a cancelled read cannot add older rows');
    assert.deepEqual(worker.getStats(), { pending: 1, inflight: 0, dropped: 0 });
    await (worker as any).tick();
    await waitForWorkerTurn();
    assert.equal(reads, 2);
    assert.equal(store.get(address)?.stats.historyComplete, true);
    assert.deepEqual(worker.getStats(), { pending: 0, inflight: 0, dropped: 0 });
  } finally { release(); worker.stop(); }
};

const testBackfillResumesShortPagesAcrossTicks = async () => {
  const bounded = { ...config, pageSize: 3, backfillMaxPagesPerAddress: 2 };
  const store = new MemoryStore(bounded);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(5), opcodes)]);
  const cursors: string[] = [];
  const source = makeSource({
    async getTransactions(_address, _limit, lt) { cursors.push(lt!); return [linkedTx(Number(lt))]; },
    async getAccountState() { return { balance: '1', lastTxLt: '5', lastTxHash: hash(5) }; },
  });
  const worker = new BackfillWorker(bounded, store, source, opcodes, createLogger('fatal'));
  worker.enqueue(address);
  await (worker as any).tick();
  await waitForWorkerTurn();
  assert.deepEqual(cursors, ['5', '4', '3']);
  assert.deepEqual(worker.getStats(), { pending: 1, inflight: 0, dropped: 0 }, 'a productive partial scan continues on the next tick');
  await (worker as any).tick();
  await waitForWorkerTurn();
  assert.deepEqual(cursors, ['5', '4', '3', '3', '2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
  assert.deepEqual(worker.getStats(), { pending: 0, inflight: 0, dropped: 0 });
};

const testBackfillRetriesFinalPageAtCapacity = async () => {
  const capped = { ...config, pageSize: 3, backfillMaxPagesPerAddress: 1 };
  const store = new MemoryStore(capped);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  let stateReads = 0;
  const source = makeSource({
    async getTransactions(_address, limit, lt) { return linkedRange(Number(lt), 1).slice(0, limit); },
    async getAccountState() {
      if (++stateReads === 1) throw new ChainReadError('upstream_timeout');
      return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) };
    },
  });
  const worker = new BackfillWorker(capped, store, source, opcodes, createLogger('fatal'));
  await assert.rejects((worker as any).processAddress(address), ChainReadError);
  await (worker as any).processAddress(address);
  assert.equal(stateReads, 2, 'the failed head check can be retried at the retention limit');
  assert.equal(store.get(address)?.stats.historyComplete, true);
  assert.deepEqual(store.get(address)?.txs.map(tx => tx.lt), ['3', '2', '1']);
};

const testFollowerRestartsAtInterruptedHead = async () => {
  const store = new MemoryStore(config);
  store.touch(address);
  let listener: ((head: ChainHead) => void) | undefined;
  const head = fixtureHead(12);
  const heads = {
    current: () => head,
    subscribe(fn: (value: ChainHead) => void) { listener = fn; fn(head); return () => { listener = undefined; }; },
  };
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const source = makeSource({
    async getTransactions() {
      if (++reads === 1) { await delayed; return linkedRange(7, 1); }
      return linkedRange(8, 1);
    },
    async getAccountState() {
      const lt = reads === 0 ? 7 : 8;
      return { balance: '1', lastTxLt: String(lt), lastTxHash: hash(lt) };
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const follower = new BlockFollower(config, store, source, opcodes, createLogger('fatal'), service, undefined, heads);
  follower.start();
  try {
    await waitForWorkerTurn();
    assert.equal(reads, 1);
    const expired = listener!;
    follower.stop();
    follower.start();
    release();
    await waitForWorkerTurn();
    assert.equal(reads, 2, 'restart finishes the interrupted head even when the feed has not advanced');
    assert.equal(store.get(address)?.txs[0]?.lt, '8');
    expired(fixtureHead(20));
    await waitForWorkerTurn();
    assert.equal(store.get(address)?.stats.lastUpdateSeqno, 12, 'a stopped subscription cannot enqueue a newer head');
    assert.equal(store.get(address)?.stats.historyComplete, true);
  } finally { release(); follower.stop(); }
};

const testInvalidOldestPredecessorCannotEnterHistory = async () => {
  for (const [prevTransactionLt, prevTransactionHash] of [
    ['5', hash(5)], ['4', hash(4)], ['0', hash(3)], ['3', hash(0)],
  ]) {
    const store = new MemoryStore(config);
    const page = [...linkedRange(7, 5), { ...linkedTx(4), prevTransactionLt, prevTransactionHash }];
    const source = makeSource({ async getTransactions() { return page; } });
    const service = new IndexerService(config, store, source, opcodes, []);
    const result = await service.getTransactions(address, 1);
    assert.equal(result.total_txs, 0, 'an impossible predecessor invalidates even the last row of a partial page');
    assert.equal(result.history_complete, false);
  }
};

const testMovingHeadDuringInitialHistory = async (keepsMoving: boolean) => {
  const cursors: string[] = [];
  const queued: string[] = [];
  let stateReads = 0;
  const source = makeSource({
    async getAccountState() {
      const lt = 7 + (keepsMoving ? stateReads : Math.min(stateReads, 1));
      stateReads++;
      return { balance: '1', lastTxLt: String(lt), lastTxHash: hash(lt) };
    },
    async getTransactions(_address, _limit, lt) {
      cursors.push(String(lt));
      return linkedRange(Number(lt), 1);
    },
  });
  const store = new MemoryStore(config);
  const service = new IndexerService(config, store, source, opcodes, []);
  service.setBackfillEnqueue(account => queued.push(account));
  await service.ensureInitialTransactions(address);
  assert.deepEqual(cursors, ['7', '8']);
  assert.equal(stateReads, 3);
  const entry = store.get(address);
  assert.deepEqual(entry?.txs.map(tx => tx.lt), keepsMoving ? [] : linkedRange(8, 1).map(tx => tx.lt));
  assert.equal(entry?.stats.historyComplete, !keepsMoving);
  assert.deepEqual(queued, keepsMoving ? [address] : []);
};

const testEmptyHeadDuringHistoryReplacement = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  store.setBalance(address, { address, balance: '1', lastTxLt: '7', lastTxHash: hash(7), updatedAt: 1 });
  let reads = 0;
  const source = makeSource({
    async getAccountState() {
      return ++reads === 1
        ? { balance: '1', lastTxLt: '7', lastTxHash: hash(7) }
        : { balance: '0', accountState: 'uninitialized', lastTxLt: '0', lastTxHash: hash(0) };
    },
    async getTransactions() { return linkedRange(7, 1); },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const queued: string[] = [];
  service.setBackfillEnqueue(account => queued.push(account));
  const page = await service.getTransactions(address, 1);
  assert.deepEqual(page.txs, []);
  assert.equal(page.history_complete, true);
  assert.deepEqual(queued, []);
};

const testHistoryFitsGlobalBudget = async () => {
  const capped = { ...config, pageSize: 2, globalMaxPages: 1 };
  const limits: number[] = [];
  const source = makeSource({
    async getTransactions(_address, limit, lt) {
      limits.push(limit);
      return linkedRange(Number(lt), 1).slice(0, limit);
    },
  });
  const store = new MemoryStore(capped);
  const service = new IndexerService(capped, store, source, opcodes, []);
  const queued: string[] = [];
  service.setBackfillEnqueue(account => queued.push(account));
  const page = await service.getTransactions(address, 1);
  assert.deepEqual(page.txs.map((tx: { lt: string }) => tx.lt), ['7', '6']);
  assert.equal(page.history_complete, false);
  assert.equal(store.getTotalTxs(), 2);
  assert.deepEqual(limits, [2]);
  assert.deepEqual(queued, []);

  const worker = new BackfillWorker(capped, store, source, opcodes, createLogger('fatal'));
  await (worker as any).processAddress(address);
  assert.deepEqual(limits, [2], 'backfill stops at the global retention limit');

  const watched = new MemoryStore(capped);
  watched.addTransactions(address, [classifyTransaction(address, linkedTx(1), opcodes)]);
  const follower = new BlockFollower(capped, watched, source, opcodes, createLogger('fatal'),
    new IndexerService(capped, watched, source, opcodes, []));
  await (follower as any).refreshAddress(address, 2);
  assert.deepEqual(limits, [2, 2], 'the follower requests only the rows it can retain');
  assert.deepEqual(watched.get(address)?.txs.map(tx => tx.lt), ['7', '6']);
  assert.equal(watched.get(address)?.stats.historyComplete, false);
};

const testHistorySurvivesEvictionAtReadCompletion = async () => {
  const capped = { ...config, pageSize: 1, globalMaxPages: 1 };
  const store = new MemoryStore(capped);
  const busy = `0:${'2'.repeat(64)}`;
  store.addTransactions(busy, [classifyTransaction(busy, linkedTx(1), opcodes)]);
  const source = makeSource({
    async getAccountState() { return { balance: '1', lastTxLt: '1', lastTxHash: hash(1) }; },
    async getTransactions() { return [linkedTx(1)]; },
  });
  const service = new IndexerService(capped, store, source, opcodes, []);
  await store.withAddressLock(busy, async () => {
    const page = await service.getTransactions(address, 1);
    assert.deepEqual(page.txs.map((tx: { lt: string }) => tx.lt), ['1']);
    const cursorPage = await service.getTransactionsByCursor(address, '1', hash(1));
    assert.deepEqual(cursorPage.txs.map((tx: { lt: string }) => tx.lt), ['1']);
    const candles = await service.getMarketCandles('example', address, {});
    assert.equal(candles.history_complete, true);
    assert.equal(store.get(address), undefined);
    assert.equal(store.getTotalTxs(), 1);
  });
};

const testOneTransactionSourcePages = async () => {
  const singleConfig = { ...config, pageSize: 1, backfillPageBatch: 1 };
  const cursors: string[] = [];
  const source = makeSource({
    async getAccountState() { return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) }; },
    async getTransactions(_address, limit, lt, hashValue) {
      assert.equal(limit, 1);
      assert.equal(hashValue, hash(Number(lt)));
      cursors.push(String(lt));
      return [linkedTx(Number(lt))];
    },
  });
  const store = new MemoryStore(singleConfig);
  const service = new IndexerService(singleConfig, store, source, opcodes, []);
  await service.ensureInitialTransactions(address);
  assert.equal(store.get(address)?.stats.historyComplete, false);
  const worker = new BackfillWorker(singleConfig, store, source, opcodes, createLogger('fatal'));
  await (worker as any).processAddress(address);
  assert.deepEqual(store.get(address)?.txs.map(tx => tx.lt), ['3', '2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
  assert.deepEqual(cursors, ['3', '3', '2', '1']);

  const watched = new MemoryStore(singleConfig);
  watched.addTransactions(address, [classifyTransaction(address, linkedTx(1), opcodes)]);
  const follower = new BlockFollower(singleConfig, watched, source, opcodes, createLogger('fatal'),
    new IndexerService(singleConfig, watched, source, opcodes, []));
  cursors.length = 0;
  await (follower as any).refreshAddress(address, 2);
  assert.deepEqual(watched.get(address)?.txs.map(tx => tx.lt), ['3', '2', '1']);
  assert.equal(watched.get(address)?.stats.historyComplete, true);
  assert.deepEqual(cursors, ['3', '2', '1']);

  const disconnected = makeSource({
    async getTransactions(_address, _limit, lt) {
      return [lt === '3' ? linkedTx(3) : forkTx('other', 2)];
    },
  });
  const partial = new MemoryStore(singleConfig);
  partial.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  const partialWorker = new BackfillWorker(singleConfig, partial, disconnected, opcodes, createLogger('fatal'));
  await (partialWorker as any).processAddress(address);
  assert.deepEqual(partial.get(address)?.txs.map(tx => tx.lt), ['3']);
  assert.equal(partial.get(address)?.stats.historyComplete, false);
};

const testExplicitZeroPointerHasEmptyHistory = async () => {
  const store = new MemoryStore(config);
  const queued: string[] = [];
  const reads: string[] = [];
  const source = makeSource({
    async getAccountState() {
      return { accountState: 'uninitialized', balance: '0', lastTxLt: '0', lastTxHash: hash(0) };
    },
    async getTransactions(_address, _limit, lt) { reads.push(String(lt)); return []; },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  service.setBackfillEnqueue(account => queued.push(account));
  const page = await service.getTransactions(address, 1);
  assert.equal(page.history_complete, true);
  assert.deepEqual(page.txs, []);
  const cursorPage = await service.getTransactionsByCursor(address, '1', hash(1));
  assert.equal(cursorPage.history_complete, true);
  assert.equal(cursorPage.total_pages, 0);
  assert.deepEqual(queued, []);
  await service.refreshAccountState(address);
  assert.equal(store.get(address)?.stats.historyComplete, true);
  const follower = new BlockFollower(config, store, source, opcodes, createLogger('fatal'), service);
  await (follower as any).refreshAddress(address, 2);
  assert.deepEqual(reads, []);
  store.importSnapshot(store.exportSnapshot());
  assert.equal(store.get(address)?.stats.historyComplete, true);
  assert.equal(store.get(address)?.balance?.lastTxLt, '0');

  const incomplete = makeSource({
    async getAccountState() {
      return { accountState: 'uninitialized', balance: '0', lastTxLt: '0', lastTxHash: hash(3) };
    },
  });
  const invalidService = new IndexerService(config, store, incomplete, opcodes, []);
  await invalidService.refreshAccountState(address);
  assert.equal(store.get(address)?.stats.historyComplete, false);
  await assert.rejects(invalidService.getTransactions(address, 1), ChainReadError);
};

const testEmptyInitialPageCanResumeFromStoredHead = async () => {
  let reads = 0;
  const store = new MemoryStore(config);
  const source = makeSource({
    async getTransactions(_address, _limit, lt, hashValue) {
      reads += 1;
      if (reads === 1) {
        assert.equal(lt, '7');
        assert.equal(hashValue, hash(7));
        return [];
      }
      assert.equal(lt, '7');
      assert.equal(hashValue, hash(7));
      return linkedRange(7, 1);
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  service.setBackfillEnqueue(() => undefined);

  await service.ensureInitialTransactions(address);
  assert.equal(store.get(address)?.txs.length, 0);
  assert.equal(store.get(address)?.stats.historyComplete, false);

  await (makeWorker(store, source) as any).processAddress(address);
  const entry = store.get(address);
  assert.equal(reads, 2);
  assert.equal(entry?.txs.length, 7);
  assert.equal(entry?.txs[0]?.prevTransactionLt, '6');
  assert.equal(entry?.stats.historyComplete, true);
};

const testBackfillPersistsTheStateUsedForCertification = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  const source = makeSource({
    async getTransactions() {
      return linkedRange(3, 1);
    },
    async getAccountState() {
      return {
        balance: '123',
        lastTxLt: '3',
        lastTxHash: hash(3),
        accountState: 'active',
        codeBoc: 'code',
        dataBoc: 'data',
      };
    },
  });

  await (makeWorker(store, source) as any).processAddress(address);

  const entry = store.get(address);
  assert.equal(entry?.stats.historyComplete, true);
  assert.equal(entry?.balance?.balance, '123');
  assert.equal(entry?.balance?.lastTxLt, '3');
  assert.equal(entry?.balance?.lastTxHash, hash(3));
  assert.equal(entry?.balance?.codeBoc, 'code');
};

const testBackfillClearsContractCellsWhenAnAccountFreezes = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  store.setBalance(address, {
    address, balance: '123', lastTxLt: '3', lastTxHash: hash(3), accountState: 'active',
    codeBoc: 'old code', dataBoc: 'old data', updatedAt: Date.now(),
  });
  const source = makeSource({
    async getTransactions() { return linkedRange(3, 1); },
    async getAccountState() {
      return { balance: '100', lastTxLt: '4', lastTxHash: hash(4), accountState: 'frozen', codeBoc: null, dataBoc: null };
    },
  });
  await (makeWorker(store, source) as any).processAddress(address);
  const saved = store.exportSnapshot().entries[0];
  assert.equal(saved.stats.historyComplete, false);
  assert.equal(saved.balance?.accountState, 'frozen');
  assert.equal(saved.balance?.codeBoc, null);
  assert.equal(saved.balance?.dataBoc, null);
};

const testBackfillTruncatesOversizedResponsesAtConfiguredCapacity = async () => {
  const cappedConfig = {
    ...config,
    pageSize: 2,
    backfillPageBatch: 5,
    backfillMaxPagesPerAddress: 1,
    maxPagesPerAddress: 10,
  };
  const store = new MemoryStore(cappedConfig);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(10), opcodes)]);
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '10',
    lastTxHash: hash(10),
    updatedAt: Date.now(),
  });
  let requestedLimit = 0;
  let accountReads = 0;
  const source = makeSource({
    async getTransactions(_address, limit) {
      requestedLimit = limit;
      return linkedRange(10, 1);
    },
    async getAccountState() {
      accountReads += 1;
      return { balance: '1', lastTxLt: '10', lastTxHash: hash(10) };
    },
  });
  const worker = new BackfillWorker(
    cappedConfig,
    store,
    source,
    opcodes,
    createLogger('fatal')
  );

  await (worker as any).processAddress(address);

  assert.equal(requestedLimit, 2);
  assert.deepEqual(store.get(address)?.txs.map((transaction) => transaction.lt), ['10', '9']);
  assert.equal(store.get(address)?.stats.historyComplete, false);
  assert.equal(accountReads, 0);
};

const testUnlinkedInclusivePageIsRejected = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(3), opcodes)]);
  const brokenHead = { ...linkedTx(3), prevTransactionHash: hash(99) };
  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) };
    },
    async getTransactions() {
      return [brokenHead, linkedTx(1)];
    },
  });

  await (makeWorker(store, source) as any).processAddress(address);
  const entry = store.get(address);
  assert.deepEqual(entry?.txs.map((tx) => tx.lt), ['3']);
  assert.equal(entry?.stats.historyComplete, false);
};

const testPreexistingGapCannotBeCertifiedComplete = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(
    address,
    [linkedTx(100), linkedTx(98)].map((tx) => classifyTransaction(address, tx, opcodes))
  );
  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: '100', lastTxHash: hash(100) };
    },
    async getTransactions(_address, _limit, lt) {
      assert.equal(lt, '98');
      return linkedRange(98, 1);
    },
  });

  await (makeWorker(store, source) as any).processAddress(address);
  const entry = store.get(address);
  assert.equal(entry?.txs.some((tx) => tx.lt === '99'), false);
  assert.equal(entry?.stats.historyComplete, false);
};

const testStaleAccountReadCannotOverwriteNewerStoredHead = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(2), opcodes)]);
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '2',
    lastTxHash: hash(2),
    updatedAt: Date.now(),
  });

  let releaseState!: () => void;
  let stateReadStarted!: () => void;
  const stateRead = new Promise<void>((resolve) => {
    stateReadStarted = resolve;
  });
  const stateRelease = new Promise<void>((resolve) => {
    releaseState = resolve;
  });
  const source = makeSource({
    async getTransactions() {
      return linkedRange(2, 1);
    },
    async getAccountState() {
      stateReadStarted();
      await stateRelease;
      return { balance: '1', lastTxLt: '2', lastTxHash: hash(2) };
    },
  });

  const pending = (makeWorker(store, source) as any).processAddress(address);
  await stateRead;
  store.setBalance(address, {
    address,
    balance: '2',
    lastTxLt: '3',
    lastTxHash: hash(3),
    updatedAt: Date.now(),
  });
  releaseState();
  await pending;

  assert.equal(store.get(address)?.balance?.lastTxLt, '3');
  assert.equal(store.get(address)?.stats.historyComplete, false);
};

const testConcurrentInitialReadsAreCoalesced = async () => {
  const store = new MemoryStore(config);
  let transactionReads = 0;
  let signalReadStarted!: () => void;
  let releaseRead!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve;
  });
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const source = makeSource({
    async getTransactions() {
      transactionReads += 1;
      signalReadStarted();
      await readGate;
      return linkedRange(3, 1);
    },
    async getAccountState() {
      return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) };
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);

  const first = service.ensureInitialTransactions(address);
  await readStarted;
  const second = service.ensureInitialTransactions(address);
  releaseRead();
  await Promise.all([first, second]);

  assert.equal(transactionReads, 1);
  assert.deepEqual(store.get(address)?.txs.map((tx) => tx.lt), ['3', '2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testConcurrentStateRefreshesCommitInInvocationOrder = async () => {
  const store = new MemoryStore(config);
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  let signalFirstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    signalFirstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const source = makeSource({
    async getAccountState() {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (calls === 1) {
        signalFirstStarted();
        await firstGate;
        active -= 1;
        return { balance: '2', lastTxLt: '2', lastTxHash: hash(2) };
      }
      active -= 1;
      return { balance: '3', lastTxLt: '3', lastTxHash: hash(3) };
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);

  const first = service.refreshAccountState(address);
  await firstStarted;
  const second = service.refreshAccountState(address);
  assert.equal(calls, 1);
  releaseFirst();
  await Promise.all([first, second]);

  assert.equal(calls, 2);
  assert.equal(maxActive, 1);
  assert.equal(store.get(address)?.balance?.lastTxLt, '3');
};

const testReorgReplacesOrphanedHistory = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(
    address,
    forkRange('old', 3, 1).map((tx) => classifyTransaction(address, tx, opcodes))
  );
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '3',
    lastTxHash: forkHash('old', 3),
    updatedAt: Date.now(),
  });
  store.markHistoryComplete(address);

  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: '3', lastTxHash: forkHash('new', 3) };
    },
    async getTransactions() {
      return forkRange('new', 3, 1);
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const follower = new BlockFollower(
    config,
    store,
    source,
    opcodes,
    createLogger('fatal'),
    service
  );

  await (follower as any).refreshAddress(address, 9);

  assert.deepEqual(
    store.get(address)?.txs.map((tx) => tx.hash),
    [forkHash('new', 3), forkHash('new', 2), forkHash('new', 1)]
  );
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testCachedForkContradictedByBalanceIsRefetched = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(
    address,
    forkRange('stale', 3, 1).map((tx) => classifyTransaction(address, tx, opcodes))
  );
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '3',
    lastTxHash: forkHash('current', 3),
    updatedAt: Date.now(),
  });
  const source = makeSource({
    async getTransactions() {
      return forkRange('current', 3, 1);
    },
    async getAccountState() {
      return { balance: '1', lastTxLt: '3', lastTxHash: forkHash('current', 3) };
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);

  await service.ensureInitialTransactions(address);

  assert.deepEqual(
    store.get(address)?.txs.map((tx) => tx.hash),
    [forkHash('current', 3), forkHash('current', 2), forkHash('current', 1)]
  );
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testFailedReplacementReadPreservesContradictedRetainedHistory = async () => {
  const store = new MemoryStore(config);
  const retained = forkRange('stale', 3, 1).map((tx) =>
    classifyTransaction(address, tx, opcodes)
  );
  store.addTransactions(address, retained);
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '3',
    lastTxHash: forkHash('current', 3),
    updatedAt: Date.now(),
  });
  store.markHistoryComplete(address);
  const source = makeSource({
    async getTransactions() {
      throw new Error('transient replacement history read failure');
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);

  await assert.rejects(
    service.ensureInitialTransactions(address),
    /transient replacement history read failure/
  );

  assert.deepEqual(
    store.get(address)?.txs.map((tx) => `${tx.lt}:${tx.hash}`),
    retained.map((tx) => `${tx.lt}:${tx.hash}`)
  );
  assert.equal(store.get(address)?.stats.historyComplete, false);
};

const testPartiallyFilledFinalPageCanStillBackfill = async (singleRow: boolean) => {
  const cappedConfig = {
    ...config,
    pageSize: 2,
    backfillPageBatch: 1,
    backfillMaxPagesPerAddress: 1,
    maxPagesPerAddress: 1,
  };
  const store = new MemoryStore(cappedConfig);
  store.addTransactions(address, [classifyTransaction(address, linkedTx(2), opcodes)]);
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '2',
    lastTxHash: hash(2),
    updatedAt: Date.now(),
  });
  let reads = 0;
  const source = makeSource({
    async getTransactions(_address, _limit, lt) {
      reads += 1;
      return singleRow ? [linkedTx(Number(lt))] : linkedRange(2, 1);
    },
    async getAccountState() {
      return { balance: '1', lastTxLt: '2', lastTxHash: hash(2) };
    },
  });
  const worker = new BackfillWorker(
    cappedConfig,
    store,
    source,
    opcodes,
    createLogger('fatal')
  );

  await (worker as any).processAddress(address);

  assert.equal(reads, singleRow ? 2 : 1);
  assert.deepEqual(store.get(address)?.txs.map((tx) => tx.lt), ['2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testFollowerPromotesFullyProvenConservativeHistory = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(
    address,
    linkedRange(2, 1).map((tx) => classifyTransaction(address, tx, opcodes))
  );
  store.markHistoryIncomplete(address);
  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: '3', lastTxHash: hash(3) };
    },
    async getTransactions() {
      return linkedRange(3, 2);
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const follower = new BlockFollower(
    config,
    store,
    source,
    opcodes,
    createLogger('fatal'),
    service
  );

  await (follower as any).refreshAddress(address, 10);

  assert.deepEqual(store.get(address)?.txs.map((tx) => tx.lt), ['3', '2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testFollowerRefreshAndCatchUpAreAtomicAgainstQueuedInitialRead = async () => {
  const store = new MemoryStore(config);
  store.addTransactions(
    address,
    linkedRange(3, 1).map((tx) => classifyTransaction(address, tx, opcodes))
  );
  store.setBalance(address, {
    address,
    balance: '1',
    lastTxLt: '3',
    lastTxHash: hash(3),
    updatedAt: Date.now(),
  });
  store.markHistoryComplete(address);

  let signalStateReadStarted!: () => void;
  let releaseStateRead!: () => void;
  const stateReadStarted = new Promise<void>((resolve) => {
    signalStateReadStarted = resolve;
  });
  const stateReadGate = new Promise<void>((resolve) => {
    releaseStateRead = resolve;
  });
  let uncursoredReads = 0;
  const cursors: string[] = [];
  const source = makeSource({
    async getAccountState() {
      signalStateReadStarted();
      await stateReadGate;
      return { balance: '1', lastTxLt: '4', lastTxHash: hash(4) };
    },
    async getTransactions(_address, _limit, lt, hashValue) {
      if (lt === undefined) {
        uncursoredReads += 1;
        throw new ChainReadError('upstream_timeout');
      }
      cursors.push(lt);
      assert.equal(lt, '4');
      assert.equal(hashValue, hash(4));
      return linkedRange(4, 3);
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const follower = new BlockFollower(
    config,
    store,
    source,
    opcodes,
    createLogger('fatal'),
    service
  );

  const followerRefresh = (follower as any).refreshAddress(address, 12);
  await stateReadStarted;
  const queuedInitialRead = service.ensureInitialTransactions(address);
  releaseStateRead();
  await Promise.all([followerRefresh, queuedInitialRead]);

  assert.equal(uncursoredReads, 0);
  assert.deepEqual(cursors, ['4']);
  assert.deepEqual(store.get(address)?.txs.map((tx) => tx.lt), ['4', '3', '2', '1']);
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testFollowerCountsActualProgressAcrossShortPages = async () => {
  const shortPageConfig = {
    ...config,
    pageSize: 10,
    backfillPageBatch: 5,
    backfillMaxPagesPerAddress: 10,
    maxPagesPerAddress: 20,
  };
  const store = new MemoryStore(shortPageConfig);
  const first = {
    ...linkedTx(100),
    prevTransactionLt: '0',
    prevTransactionHash: hash(0),
  };
  store.addTransactions(address, [classifyTransaction(address, first, opcodes)]);
  store.markHistoryComplete(address);
  const cursors: string[] = [];
  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: '158', lastTxHash: hash(158) };
    },
    async getTransactions(_address, _limit, lt) {
      cursors.push(lt ?? '');
      if (lt === '158') return linkedRange(158, 141);
      if (lt === '141') return linkedRange(141, 124);
      if (lt === '124') return linkedRange(124, 107);
      if (lt === '107') return linkedRange(107, 100);
      return [];
    },
  });
  const service = new IndexerService(shortPageConfig, store, source, opcodes, []);
  const follower = new BlockFollower(
    shortPageConfig,
    store,
    source,
    opcodes,
    createLogger('fatal'),
    service
  );

  await (follower as any).refreshAddress(address, 11);

  assert.deepEqual(cursors, ['158', '141', '124', '107']);
  assert.equal(store.get(address)?.txs.length, 59);
  assert.equal(store.get(address)?.stats.historyComplete, true);
};

const testFollowerSkipsEvictedAddresses = async () => {
  const bounded = { ...config, maxAddresses: 11 };
  const store = new MemoryStore(bounded);
  const addresses = Array.from({ length: 12 }, (_, i) => `0:${(i + 1).toString(16).padStart(64, '0')}`);
  const newcomer = addresses[11];
  for (const account of addresses.slice(0, 11)) store.touch(account);
  const reads: string[] = [];
  const source = makeSource({
    async getAccountState(account) {
      reads.push(account);
      // The first ten addresses are locked by this batch. The oldest is still waiting for its turn.
      if (reads.length === 1) store.touch(newcomer);
      return { balance: '0', accountState: 'uninitialized' };
    },
  });
  const service = new IndexerService(bounded, store, source, opcodes, []);
  const follower = new BlockFollower(bounded, store, source, opcodes, createLogger('fatal'), service);
  await (follower as any).poll(fixtureHead(12));
  assert.equal(reads.includes(addresses[0]), false);
  assert.equal(store.get(addresses[0]), undefined);
  assert.ok(store.get(newcomer));
};

const testSnapshotGenerationInvalidatesCapturedFollowerBatches = async () => {
  const followerConfig = {
    ...config,
    maxAddresses: 20,
    idleTtlMs: 60_000,
  };
  const store = new MemoryStore(followerConfig);
  const oldAddresses = Array.from(
    { length: 11 },
    (_, index) => `0:${(index + 1).toString(16).padStart(64, '0')}`
  );
  for (const oldAddress of oldAddresses) store.touch(oldAddress);
  const replacementAddress = `0:${'f'.repeat(64)}`;
  const source = makeSource({
    async head() {
      return { seqno: 12 };
    },
    async getAccountState() {
      return { balance: '0' };
    },
  });
  const service = new IndexerService(followerConfig, store, source, opcodes, []);
  const follower = new BlockFollower(
    followerConfig,
    store,
    source,
    opcodes,
    createLogger('fatal'),
    service
  );
  const originalRefreshAddress = (follower as any).refreshAddress.bind(follower);
  let refreshCalls = 0;
  (follower as any).refreshAddress = async (
    capturedAddress: string,
    seqno: number,
    workflowGeneration: number
  ) => {
    refreshCalls += 1;
    if (refreshCalls === 11) {
      store.importSnapshot({
        version: 1,
        createdAt: Date.now(),
        entries: [{
          address: replacementAddress,
          txs: [],
          stats: {
            txCount: 0,
            historyComplete: false,
            totalPagesMin: 0,
            lastRequestAt: Date.now(),
          },
          balance: {
            address: replacementAddress,
            balance: '0',
            updatedAt: Date.now(),
          },
        }],
      });
    }
    return originalRefreshAddress(capturedAddress, seqno, workflowGeneration);
  };

  await (follower as any).poll(fixtureHead(12));

  assert.equal(refreshCalls, 11);
  assert.deepEqual(store.listWatchlist().map((entry) => entry.address), [replacementAddress]);
};

/** A dormant account's latest transaction can sit in blocks no non-archival liteserver keeps. That answer
 * cannot change until the account transacts, so the follower must not re-ask it on every poll. */
const testFollowerLeavesUnavailableHistoryUntilTheAccountChanges = async () => {
  const store = new MemoryStore(config);
  store.touch(address);
  let headLt = 7;
  let reads = 0;
  let transport = false;
  const allPeers = (cause: unknown) => new ChainReadError('upstream_unavailable', {
    cause: new BoundedLiteQueryError([{ endpointIndex: 0, cause }, { endpointIndex: 1, cause }]),
  });
  const source = makeSource({
    async getAccountState() {
      return { balance: '1', lastTxLt: String(headLt), lastTxHash: hash(headLt) };
    },
    async getTransactions() {
      reads += 1;
      throw allPeers(transport ? new Error('connection reset') : new LiteServerAnswerError(651, 'cannot find block: lt not in db'));
    },
  });
  const service = new IndexerService(config, store, source, opcodes, []);
  const follower = new BlockFollower(config, store, source, opcodes, createLogger('fatal'), service);

  await (follower as any).refreshAddress(address, 1);
  assert.equal(reads, 1);
  assert.equal(store.get(address)?.stats.historyComplete, false);
  await (follower as any).refreshAddress(address, 2);
  assert.equal(reads, 1, 'history every liteserver answered it no longer holds is not asked again on the next poll');
  assert.equal(store.get(address)?.stats.lastUpdateSeqno, 2, 'the account is still followed');
  assert.equal(store.get(address)?.stats.historyComplete, false);

  headLt = 9;
  await (follower as any).refreshAddress(address, 3);
  assert.equal(reads, 2, 'a new account head asks again at once');

  const now = Date.now();
  const clock = mock.method(Date, 'now', () => now + UNAVAILABLE_HISTORY_RETRY_MS + 1);
  try {
    await (follower as any).refreshAddress(address, 4);
    assert.equal(reads, 3, 'after the retry window the same head is asked again');
  } finally { clock.mock.restore(); }

  transport = true;
  headLt = 11;
  await assert.rejects((follower as any).refreshAddress(address, 5), ChainReadError, 'a transport failure still fails the refresh');
  await assert.rejects((follower as any).refreshAddress(address, 6), ChainReadError, 'and is asked again on the next poll');
  assert.equal(reads, 5);
};

const testRejectedInitialForkDoesNotMutatePoolTracker = async () => {
  const { capture, raw } = currentPoolFactoryFixture().cases[0]!;
  const factory = capture.factory;
  const positiveControl = new PoolTracker({ DlmmPoolFactory: factory });
  positiveControl.observeTransactions([raw]);
  assert.equal(positiveControl.getPoolCount(), 1, 'Rejected branch contains a genuinely discoverable accepted callback');
  const tracker = new PoolTracker({ DlmmPoolFactory: factory });
  const store = new MemoryStore(config), queued: string[] = [];
  const source = makeSource({
    async getTransactions() { return [raw]; },
    async getAccountState() { return { balance: '1', lastTxLt: raw.lt, lastTxHash: forkHash('current', 3) }; },
  });
  const service = new IndexerService(config, store, source, opcodes, [], undefined, tracker);
  service.setBackfillEnqueue((queuedAddress) => queued.push(queuedAddress));
  await service.ensureInitialTransactions(factory);
  assert.equal(tracker.getPoolCount(), 0);
  assert.equal(store.get(factory)?.txs.length, 0);
  assert.deepEqual(queued, [factory]);
};

const run = async () => {
  await testBackfillResumesShortPagesAcrossTicks();
  await testBackfillRetriesFinalPageAtCapacity();
  await testBackfillResumesInterruptedAddress();
  await testFollowerRestartsAtInterruptedHead();
  await testInvalidOldestPredecessorCannotEnterHistory();
  await testMovingHeadDuringInitialHistory(false);
  await testMovingHeadDuringInitialHistory(true);
  await testEmptyHeadDuringHistoryReplacement();
  await testHistoryFitsGlobalBudget();
  await testHistorySurvivesEvictionAtReadCompletion();
  await testOneTransactionSourcePages();
  await testExplicitZeroPointerHasEmptyHistory();
  await testEmptyInitialPageCanResumeFromStoredHead();
  await testBackfillPersistsTheStateUsedForCertification();
  await testBackfillClearsContractCellsWhenAnAccountFreezes();
  await testBackfillTruncatesOversizedResponsesAtConfiguredCapacity();
  await testUnlinkedInclusivePageIsRejected();
  await testPreexistingGapCannotBeCertifiedComplete();
  await testStaleAccountReadCannotOverwriteNewerStoredHead();
  await testConcurrentInitialReadsAreCoalesced();
  await testConcurrentStateRefreshesCommitInInvocationOrder();
  await testReorgReplacesOrphanedHistory();
  await testCachedForkContradictedByBalanceIsRefetched();
  await testFailedReplacementReadPreservesContradictedRetainedHistory();
  await testPartiallyFilledFinalPageCanStillBackfill(false);
  await testPartiallyFilledFinalPageCanStillBackfill(true);
  await testFollowerPromotesFullyProvenConservativeHistory();
  await testFollowerRefreshAndCatchUpAreAtomicAgainstQueuedInitialRead();
  await testFollowerCountsActualProgressAcrossShortPages();
  await testSnapshotGenerationInvalidatesCapturedFollowerBatches();
  await testFollowerSkipsEvictedAddresses();
  await testRejectedInitialForkDoesNotMutatePoolTracker();
  await testFollowerLeavesUnavailableHistoryUntilTheAccountChanges();
  testCurrentPoolTracker();
  process.stdout.write('history integrity ok\n');
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
