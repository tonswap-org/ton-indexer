import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary, storeMessage, storeShardAccount, storeTransaction, type Account, type Message } from '@ton/core';
import { collectProductPhysicalGraph, boundProductResponse, ProductEvidenceError, PRODUCT_EVIDENCE_LIMITS } from '../runtime/productEvidence';
import { collectProductExecutionGraph } from '../runtime/productExecutionEvidence';
import { evidenceAnswerBytes, EVIDENCE_ANSWER_BYTES } from '../runtime/evidenceSize';
import { orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { PhysicalLookupGap, type PhysicalBoundary } from '../runtime/physicalEvidence';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import { buildRuntimeManifestBundle } from '../config/releaseManifest';
import type { IndexerService } from '../indexerService';
import { optionsRequestFixture } from './current-product-operation-evidence-test';

// An operation whose original evidence does not fit one answer (8 MiB of JSON, the web's read bound) must reach an end
// state: a typed refusal (HTTP 422, evidence_too_large) that a poll cannot change, never a truncated graph with
// incomplete coverage that the web polls forever. Its size is known from the rows as they are selected, without
// serialising the answer, and collection stops at the bound. Every cell below is built here; no recording.
function check(name: string, run: () => void | Promise<void>) {
  return Promise.resolve(run()).then(() => console.log('PASS', name));
}
const refusal = (error: unknown) => error instanceof ProductEvidenceError && error.status === 422 && error.code === 'evidence_too_large';
const envelope = { schema: 'tonswap-perps-operation-evidence-v1', releaseId: 'r', manifestHash: 'f'.repeat(64),
  asOf: { masterchainSeqno: 1, unixTime: 1_800_000_000, blockRootHash: '1'.repeat(64) }, request: { kind: 'open', owner: `0:${'9'.repeat(64)}`, bodyHash: 'a'.repeat(64) } };
const row = (index: number, bytes: number): OrderTransactionEvidence => ({ account: `0:${index.toString(16).padStart(64, '0')}`,
  transactionBoc: 'b'.repeat(bytes), beforeShardAccountBoc: 'c', afterShardAccountBoc: 'd' });

// A synthetic verified chain: owner O dispatches body B to target T, T sends to U. Each account holds `kib` KiB of
// distinct data cells, so every row carries that state twice (before and after) as base64.
const address = (n: number) => Address.parse(`0:${n.toString(16).padStart(64, '0')}`);
function bulk(kib: number, seed: number): Cell {
  let level: Cell[] = [];
  for (let i = 0; i < Math.ceil(kib * 1024 / 127); i++) level.push(beginCell().storeUint(seed, 32).storeUint(i, 32).storeBuffer(Buffer.alloc(119, (i * 31 + seed) & 255)).endCell());
  while (level.length > 1) {
    const next: Cell[] = [];
    for (let i = 0; i < level.length; i += 4) { const b = beginCell().storeUint(i, 32); for (const ref of level.slice(i, i + 4)) b.storeRef(ref); next.push(b.endCell()); }
    level = next;
  }
  return level[0];
}
// A head that is current whenever the collector checks it: these checks bound answer size, not head freshness, and a
// slow machine must not turn a size check into a stale-head refusal (assertFreshHeadTime allows 30 s).
const currentHead = () => ({ get utime() { return Math.floor(Date.now() / 1000); } });

function chainRow(at: Address, data: Cell, lt: bigint, inMessage: Message, outMessages: Message[]): PhysicalBoundary {
  const account = (lastTransLt: bigint): Account => ({ addr: at, storageStats: { used: { cells: 1n, bits: 1n }, storageExtra: null, lastPaid: 0, duePayment: null },
    storage: { lastTransLt, balance: { coins: 1_000_000_000n }, state: { type: 'active', state: { code: beginCell().storeUint(0xc0de, 16).endCell(), data } } } });
  const shard = (lastTransLt: bigint, lastTransactionLt: bigint, lastTransactionHash: bigint) =>
    beginCell().store(storeShardAccount({ account: account(lastTransLt), lastTransactionLt, lastTransactionHash })).endCell();
  const before = shard(0n, 0n, 0n), afterDraft = shard(lt + 1n, lt, 0n);
  const accountHash = (cell: Cell) => Buffer.from(orderShard(cell.toBoc().toString('base64'), at.toRawString()).accountHash, 'hex');
  const messages = Dictionary.empty(Dictionary.Keys.Uint(15), Dictionary.Values.Cell());
  outMessages.forEach((m, i) => messages.set(i, beginCell().store(storeMessage(m)).endCell()));
  const template = beginCell().store(storeTransaction({ address: BigInt(`0x${at.hash.toString('hex')}`), lt, prevTransactionHash: 0n, prevTransactionLt: 0n,
    now: 1_800_000_000, outMessagesCount: outMessages.length, oldStatus: 'active', endStatus: 'active', inMessage, outMessages: Dictionary.empty(),
    totalFees: { coins: 0n }, stateUpdate: { oldHash: accountHash(before), newHash: accountHash(afterDraft) },
    description: { type: 'generic', creditFirst: true, computePhase: { type: 'vm', success: true, messageStateUsed: false, accountActivated: false,
      gasFees: 0n, gasUsed: 0n, gasLimit: 0n, mode: 0, exitCode: 0, vmSteps: 0, vmInitStateHash: 0n, vmFinalStateHash: 0n },
      actionPhase: { success: true, valid: true, noFunds: false, statusChange: 'unchanged', resultCode: 0, totalActions: outMessages.length, specActions: 0,
        skippedActions: 0, messagesCreated: outMessages.length, actionListHash: 0n, totalMessageSize: { cells: 0n, bits: 0n } }, aborted: false, destroyed: false } } as never)).endCell();
  // Keep the transaction's fields and carry the outgoing messages as original cells.
  const io = template.refs[0].beginParse(), incoming = io.loadMaybeRef();
  const transaction = beginCell().storeBits(template.bits).storeRef(beginCell().storeMaybeRef(incoming).storeDict(messages))
    .storeRef(template.refs[1]).storeRef(template.refs[2]).endCell();
  const evidence = { account: at.toRawString(), transactionBoc: transaction.toBoc().toString('base64'), beforeShardAccountBoc: before.toBoc().toString('base64'),
    afterShardAccountBoc: shard(lt + 1n, lt, BigInt(`0x${transaction.hash().toString('hex')}`)).toBoc().toString('base64') };
  assert.equal(verifyOrderTransaction(evidence).tx.lt, lt);
  return { seqno: 1, evidence };
}
const internal = (src: Address, dest: Address, createdLt: bigint, body: Cell): Message => ({ info: { type: 'internal', ihrDisabled: true, bounce: true,
  bounced: false, src, dest, value: { coins: 1_000_000n }, ihrFee: 0n, forwardFee: 0n, createdLt, createdAt: 1_800_000_000 }, init: null, body });

async function main() {
  await check('the answer length comes from the envelope and each row, and equals the serialised answer', () => {
    for (const rows of [[], [row(1, 10)], [row(1, 10), row(2, 1000), row(3, 0)]]) {
      const response = { ...envelope, coverage: { complete: false, gaps: [{ code: 'x', account: 'y' }] }, transactions: rows };
      assert.equal(evidenceAnswerBytes(response), Buffer.byteLength(JSON.stringify(response)));
    }
  });
  await check('an answer over the bound is a typed refusal, not a truncated graph', () => {
    const fits = { ...envelope, coverage: { complete: true, gaps: [] }, transactions: [row(1, 1000)] };
    assert.equal(boundProductResponse(fits), fits);
    const over = { ...envelope, coverage: { complete: true, gaps: [] }, transactions: [row(1, EVIDENCE_ANSWER_BYTES)] };
    assert.throws(() => boundProductResponse(over), refusal);
    assert.equal(PRODUCT_EVIDENCE_LIMITS.bytes, EVIDENCE_ANSWER_BYTES);
  });
  await check('the bound is decided without serialising the answer', () => {
    const response = { ...envelope, coverage: { complete: true, gaps: [] }, transactions: Array.from({ length: 200 }, (_, i) => row(i + 1, 64 * 1024)) };
    const stringify = JSON.stringify; let large = 0;
    JSON.stringify = ((value: unknown, ...rest: never[]) => { const text = stringify(value, ...rest); if (text.length > 1024 * 1024) large++; return text; }) as typeof JSON.stringify;
    const started = performance.now();
    try { assert.throws(() => boundProductResponse(response), refusal); } finally { JSON.stringify = stringify; }
    console.log(`  200 rows of 64 KiB: ${large} serialisations over 1 MiB, ${(performance.now() - started).toFixed(0)} ms`);
    assert.equal(large, 0);
  });
  const [o, t, u] = [address(0x10), address(0x20), address(0x30)], body = beginCell().storeUint(0x50584f50, 32).storeUint(7, 64).endCell();
  const toTarget = internal(o, t, 101n, body), toNext = internal(t, u, 201n, beginCell().storeUint(1, 32).endCell());
  const external: Message = { info: { type: 'external-in', src: null, dest: o, importFee: 0n }, init: null, body: beginCell().storeUint(2, 32).endCell() };
  const rows = [chainRow(o, bulk(2048, 1), 100n, external, [toTarget]), chainRow(t, bulk(2048, 2), 200n, toTarget, [toNext]), chainRow(u, bulk(2048, 3), 300n, toNext, [])];
  const byAccount = new Map(rows.map(r => [r.evidence.account, r])); let consumers = 0;
  const reader = { exact: async (account: string) => byAccount.get(account)!, consumer: async (account: string) => { consumers++; return byAccount.get(account)!; } };
  const dispatched = verifyOrderTransaction(rows[0].evidence);
  const input = { owner: o.toRawString(), target: t.toRawString(), body, pins: new Map<string, string>(), reader: reader as never,
    dispatch: { lt: '100', hash: dispatched.hash, valueNano: '1000000' } };
  await check('a graph within the work limits but over one answer is collected whole without a bound', async () => {
    const graph = await collectProductPhysicalGraph({} as never, {} as never, currentHead() as never, input);
    assert.equal(graph.coverage.complete, true, JSON.stringify(graph.coverage)); assert.equal(graph.transactions.length, 3); assert.equal(consumers, 2);
    assert(evidenceAnswerBytes({ ...envelope, ...graph }) > EVIDENCE_ANSWER_BYTES);
    assert.throws(() => boundProductResponse({ ...envelope, ...graph }), refusal);
  });
  await check('with the answer bound, collection stops at the row that passes it and reads nothing further', async () => {
    consumers = 0;
    await assert.rejects(collectProductPhysicalGraph({} as never, {} as never, currentHead() as never,
      { ...input, answerBytes: EVIDENCE_ANSWER_BYTES }), refusal);
    assert.equal(consumers, 1, 'the target consumer is read; the next account is not');
  });
  const executionAnswer = async (provesExecution: (evidence: OrderTransactionEvidence[]) => boolean, boundaries = reader) => {
    const graph = await collectProductExecutionGraph({} as never, {} as never, currentHead() as never,
      { ...input, reader: boundaries as never, provesExecution });
    return boundProductResponse({ ...envelope, schema: 'tonswap-perps-execution-evidence-v1', ...graph });
  };
  await check('missing execution evidence returns its coverage gap after the selected rows exceed 8 MiB', async () => {
    const answer = await executionAnswer(() => assert.fail('an incomplete graph cannot prove execution'), {
      ...reader, consumer: async account => {
        if (account === u.toRawString()) throw new PhysicalLookupGap('related_transaction_unobserved', account);
        return reader.consumer(account);
      },
    });
    assert.deepEqual(answer.coverage, { complete: false, gaps: [{ code: 'related_transaction_unobserved', account: u.toRawString(), lt: '201' }] });
    assert.deepEqual(answer.transactions, []);
  });
  await check('a complete oversized graph without a positive execution verdict returns no rows', async () => {
    const answer = await executionAnswer(evidence => {
      assert.equal(evidence.length, 3);
      return false;
    });
    assert.deepEqual(answer.coverage, { complete: false, gaps: [{ code: 'positive_execution_unproven', account: t.toRawString() }] });
    assert.deepEqual(answer.transactions, []);
  });
  await check('an oversized positive execution answer retains the typed size refusal', async () => {
    await assert.rejects(executionAnswer(evidence => {
      assert.equal(evidence.length, 3);
      return true;
    }), refusal);
  });
  await check('the API answers the refusal as 422 evidence_too_large, without a retry hint', async () => {
    const fixture = optionsRequestFixture(), bundle = buildRuntimeManifestBundle(fixture.manifest); let calls = 0;
    const collect = async () => { calls++; throw new ProductEvidenceError(422, 'evidence_too_large'); };
    const app = Fastify();
    registerRoutes(app, { network: 'testnet' }, {} as IndexerService, undefined, undefined, undefined, undefined, bundle.contracts, bundle.metadata,
      { source: {} as never, orders: { page: async () => { throw Error(); }, optionsOperationEvidence: collect as never } });
    try {
      const reply = await app.inject({ method: 'POST', url: '/api/indexer/v1/options/operation-evidence', payload: fixture.request });
      assert.equal(reply.statusCode, 422, reply.body); assert.equal(reply.json().code, 'evidence_too_large');
      assert.equal(reply.headers['retry-after'], undefined); assert.equal(reply.headers['cache-control'], 'no-store'); assert.equal(calls, 1);
    } finally { await app.close(); }
  });
  console.log('Operation evidence size: an answer over 8 MiB is refused with evidence_too_large, its size is known from the rows, and collection stops at the bound.');
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
