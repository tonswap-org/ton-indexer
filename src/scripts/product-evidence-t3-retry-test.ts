import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary, storeMessage, storeShardAccount, storeTransaction, type Account, type Message } from '@ton/core';
import { collectProductPhysicalGraph } from '../runtime/productEvidence';
import { canonicalPhysicalMessage, PhysicalLookupGap, type PhysicalBoundary } from '../runtime/physicalEvidence';
import { orderShard, verifyOrderTransaction } from '../orders/evidence';
import { T3_WALLET_DELIVERY, T3_WALLET_DISPATCH } from '../ledger/currentT3Wire';

// A failed T3 delivery is kept in its own T3WalletRecord account, which dispatches it again to the wallet
// (T3_WALLET_DISPATCH) when retried. When the retry is delivered, the destination wallet's credit and the
// transfer_notification it sends to the product (the sale's contribution, the pool's mint) settle the operation, so the
// operation graph follows a retry of its own delivery like the original: only from rows it returns anyway, only in an
// account running the release's T3 wallet code, only for a dispatch from a pinned T3WalletRecord, only for the record of
// a delivery a causal row of that account sent as its original attempt, and only when the retry re-sends the same
// request to the same recipient and destination; every consumer is found at the block that holds its message (never by
// reading a shared account's history). Every cell below is built here; no recording.
function check(name: string, run: () => void | Promise<void>) {
  return Promise.resolve(run()).then(() => console.log('PASS', name));
}
const address = (n: number) => Address.parse(`0:${n.toString(16).padStart(64, '0')}`);
const T3_CODE = beginCell().storeUint(0x7433, 16).endCell(), OTHER_CODE = beginCell().storeUint(0xc0de, 16).endCell();
const RECORD_CODE = beginCell().storeUint(0x7752, 16).endCell(), NOTIFY = 0x7362d09c;
function chainRow(at: Address, code: Cell, lt: bigint, inMessage: Message, outMessages: Message[], ok = true): PhysicalBoundary {
  const account = (lastTransLt: bigint): Account => ({ addr: at, storageStats: { used: { cells: 1n, bits: 1n }, storageExtra: null, lastPaid: 0, duePayment: null },
    storage: { lastTransLt, balance: { coins: 1_000_000_000n }, state: { type: 'active', state: { code, data: beginCell().storeUint(lt, 64).endCell() } } } });
  const shard = (lastTransLt: bigint, lastTransactionLt: bigint, lastTransactionHash: bigint) =>
    beginCell().store(storeShardAccount({ account: account(lastTransLt), lastTransactionLt, lastTransactionHash })).endCell();
  const before = shard(0n, 0n, 0n), afterDraft = shard(lt + 1n, lt, 0n);
  const accountHash = (cell: Cell) => Buffer.from(orderShard(cell.toBoc().toString('base64'), at.toRawString()).accountHash, 'hex');
  const messages = Dictionary.empty(Dictionary.Keys.Uint(15), Dictionary.Values.Cell());
  outMessages.forEach((m, i) => messages.set(i, beginCell().store(storeMessage(m)).endCell()));
  // A failed delivery: the computation throws, no action phase runs and the bounce phase returns the value.
  const description = ok ? { type: 'generic', creditFirst: true, computePhase: { type: 'vm', success: true, messageStateUsed: false, accountActivated: false,
    gasFees: 0n, gasUsed: 0n, gasLimit: 0n, mode: 0, exitCode: 0, vmSteps: 0, vmInitStateHash: 0n, vmFinalStateHash: 0n },
    actionPhase: { success: true, valid: true, noFunds: false, statusChange: 'unchanged', resultCode: 0, totalActions: outMessages.length, specActions: 0,
      skippedActions: 0, messagesCreated: outMessages.length, actionListHash: 0n, totalMessageSize: { cells: 0n, bits: 0n } }, aborted: false, destroyed: false }
    : { type: 'generic', creditFirst: false, computePhase: { type: 'vm', success: false, messageStateUsed: false, accountActivated: false,
      gasFees: 0n, gasUsed: 0n, gasLimit: 0n, mode: 0, exitCode: 709, vmSteps: 0, vmInitStateHash: 0n, vmFinalStateHash: 0n },
    bouncePhase: { type: 'ok', messageSize: { cells: 0n, bits: 0n }, messageFees: 0n, forwardFees: 0n }, aborted: true, destroyed: false };
  const template = beginCell().store(storeTransaction({ address: BigInt(`0x${at.hash.toString('hex')}`), lt, prevTransactionHash: 0n, prevTransactionLt: 0n,
    now: 1_800_000_000, outMessagesCount: outMessages.length, oldStatus: 'active', endStatus: 'active', inMessage, outMessages: Dictionary.empty(),
    totalFees: { coins: 0n }, stateUpdate: { oldHash: accountHash(before), newHash: accountHash(afterDraft) }, description } as never)).endCell();
  // Keep the transaction's fields and carry the outgoing messages as original cells.
  const io = template.refs[0].beginParse(), incoming = io.loadMaybeRef();
  const transaction = beginCell().storeBits(template.bits).storeRef(beginCell().storeMaybeRef(incoming).storeDict(messages))
    .storeRef(template.refs[1]).storeRef(template.refs[2]).endCell();
  const evidence = { account: at.toRawString(), transactionBoc: transaction.toBoc().toString('base64'), beforeShardAccountBoc: before.toBoc().toString('base64'),
    afterShardAccountBoc: shard(lt + 1n, lt, BigInt(`0x${transaction.hash().toString('hex')}`)).toBoc().toString('base64') };
  const checked = verifyOrderTransaction(evidence); assert.equal(checked.tx.lt, lt); assert.equal(checked.succeeded, ok);
  return { seqno: 1, evidence };
}
const internal = (src: Address, dest: Address, createdLt: bigint, body: Cell, bounced = false): Message => ({ info: { type: 'internal', ihrDisabled: true,
  bounce: !bounced, bounced, src, dest, value: { coins: 1_000_000n }, ihrFee: 0n, forwardFee: 0n, createdLt, createdAt: 1_800_000_000 }, init: null, body });
const external = (dest: Address): Message => ({ info: { type: 'external-in', src: null, dest, importFee: 0n }, init: null, body: beginCell().storeUint(2, 32).endCell() });

// owner O dispatches B to its T3 wallet W, which delivers to the destination T3 wallet D; D notifies the product P.
const [O, W, D, P, D2, P2, Q, R, R2] = [0x10, 0x20, 0x30, 0x40, 0x31, 0x41, 0x50, 0x70, 0x71].map(address), RECORDS = [R, R2];
const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).endCell();
const details = beginCell().storeUint(7, 64).storeMaybeRef(null).storeBit(0).storeCoins(1n).storeRef(beginCell().storeUint(0xc0, 8).endCell()).storeMaybeRef(null).endCell();
const attempt = (originLt: bigint, n: bigint, recipient = P) => beginCell().storeUint(1, 64).storeUint(originLt, 64).storeUint(n, 64).storeUint(1_800_000_000, 32)
  .storeRef(beginCell().storeAddress(O).storeAddress(recipient).storeBit(false).storeCoins(1000n).storeRef(details).endCell()).endCell();
const deliver = (originLt: bigint, n: bigint, recipient = P) => beginCell().storeUint(T3_WALLET_DELIVERY, 32).storeRef(attempt(originLt, n, recipient)).endCell();
// The record's dispatch of the attempt the wallet then delivers.
const dispatchOf = (resent: Cell) => beginCell().storeUint(T3_WALLET_DISPATCH, 32).storeRef(resent.refs[0]).endCell();
// The owner's command to the record: the same terms to the same recipient.
const retryOf = (resent: Cell, recipient = P) => beginCell().storeUint(0x54335852, 32).storeRef(resent.refs[0].refs[0]).storeAddress(recipient).endCell();
const bounceOf = (m: Message) => beginCell().storeUint(0xffffffff, 32).storeSlice(m.body.beginParse()).endCell();
const notify = beginCell().storeUint(NOTIFY, 32).storeUint(7, 64).endCell();

type World = { rows: PhysicalBoundary[]; included: Address[]; products?: Address[]; target?: Address };
async function graph(world: World, t3WalletCodeHash: string | null = T3_CODE.hash().toString('hex')) {
  const message = (cell: Cell) => canonicalPhysicalMessage(cell).hash().toString('hex'), tx = (r: PhysicalBoundary) => verifyOrderTransaction(r.evidence);
  const at = (account: string) => world.rows.filter(r => r.evidence.account === account).sort((a, b) => tx(a).tx.lt < tx(b).tx.lt ? 1 : -1);
  const consumers: string[] = [], histories: string[] = [];
  const reader = {
    exact: async (account: string, lt: string) => at(account).find(r => tx(r).tx.lt.toString() === lt)!,
    current: async (account: string) => ({ shardAccountBoc: at(account)[0].evidence.afterShardAccountBoc }),
    history: async (account: string) => { histories.push(account); return { rows: at(account), gaps: [], complete: true }; },
    consumer: async (account: string, raw: Cell, from: PhysicalBoundary) => {
      consumers.push(account);
      const found = at(account).filter(r => tx(r).tx.lt > tx(from).tx.lt && tx(r).incoming && message(tx(r).incoming!) === message(raw));
      if (found.length !== 1) throw new PhysicalLookupGap('related_transaction_unobserved', account); return found[0];
    },
    sender: async (account: string, receiver: PhysicalBoundary) => {
      const wanted = message(tx(receiver).incoming!), found = at(account).find(r => [...tx(r).outgoing.values()].some(cell => message(cell) === wanted));
      if (!found) throw new PhysicalLookupGap('related_transaction_unobserved', account); return found;
    },
  };
  const dispatch = tx(world.rows[0]), target = world.target ?? W;
  const result = await collectProductPhysicalGraph({} as never, {} as never, { utime: Math.floor(Date.now() / 1000) } as never, {
    owner: O.toRawString(), target: target.toRawString(), body, pins: new Map(RECORDS.map(r => [r.toRawString(), RECORD_CODE.hash().toString('hex')])), reader: reader as never, includeAccounts: world.included.map(a => a.toRawString()),
    products: world.products?.map(a => a.toRawString()), dispatch: { lt: dispatch.tx.lt.toString(), hash: dispatch.hash, valueNano: '1000000' }, t3WalletCodeHash: t3WalletCodeHash ?? undefined,
    t3WalletRecordHash: RECORD_CODE.hash().toString('hex') });
  const returned = new Set(result.transactions.map(row => `${row.account}:${verifyOrderTransaction(row).tx.lt}`));
  return { result, has: (account: Address, lt: bigint) => returned.has(`${account.toRawString()}:${lt}`), consumers, histories };
}

// Shared opening: O's dispatch, W's original delivery (attempt 0, origin LT 200) and its outcome at D.
const dispatch = internal(O, W, 101n, body), first = internal(W, D, 201n, deliver(200n, 0n));
const opening = (delivered: boolean) => {
  const rows = [chainRow(O, OTHER_CODE, 100n, external(O), [dispatch]), chainRow(W, T3_CODE, 200n, dispatch, [first])];
  if (delivered) { const n = internal(D, P, 301n, notify); rows.push(chainRow(D, T3_CODE, 300n, first, [n]), chainRow(P, OTHER_CODE, 400n, n, [])); }
  else { const back = internal(D, W, 301n, bounceOf(first), true); rows.push(chainRow(D, T3_CODE, 300n, first, [back], false), chainRow(W, T3_CODE, 400n, back, [])); }
  return rows;
};
// A retry at W (dispatched by its record R, created at LT 500) that re-sends `resent` to `to`, and its outcome there.
const retried = (resent: Cell, to: Address, product: Address, delivered: boolean, code = T3_CODE, from = R) => {
  const command = internal(from, W, 500n, dispatchOf(resent)), again = internal(W, to, 601n, resent);
  const rows = [chainRow(W, code, 600n, command, [again])];
  // The record's own transaction: the owner's retry command, which sends the dispatch.
  if (RECORDS.includes(from)) rows.push(chainRow(from, RECORD_CODE, 499n, internal(O, from, 498n, retryOf(resent)), [command]));
  if (delivered) { const n = internal(to, product, 701n, notify); rows.push(chainRow(to, T3_CODE, 700n, again, [n]), chainRow(product, OTHER_CODE, 800n, n, [])); }
  else { const back = internal(to, W, 701n, bounceOf(again), true); rows.push(chainRow(to, T3_CODE, 700n, again, [back], false), chainRow(W, code, 800n, back, [])); }
  return rows;
};

async function main() {
  await check('the original delivery succeeds: the product transaction is returned and nothing else is read', async () => {
    const g = await graph({ rows: opening(true), included: [W] });
    assert.equal(g.result.coverage.complete, true, JSON.stringify(g.result.coverage)); assert.equal(g.result.transactions.length, 4);
    assert(g.has(D, 300n) && g.has(P, 400n)); assert.deepEqual(g.consumers, [D, P].map(a => a.toRawString())); assert.deepEqual(g.histories, [W.toRawString()]);
  });
  await check('the original bounces and the retry is delivered: the retried credit and the product transaction it notifies are returned', async () => {
    const world = { rows: [...opening(false), ...retried(deliver(200n, 1n), D, P, true)], included: [W] };
    const g = await graph(world);
    assert.equal(g.result.coverage.complete, true, JSON.stringify(g.result.coverage));
    for (const [account, lt] of [[W, 200n], [D, 300n], [W, 400n], [R, 499n], [W, 600n], [D, 700n], [P, 800n]] as const) assert(g.has(account, lt), `${account.toRawString()} ${lt}`);
    assert.equal(g.result.transactions.length, 8);
    // D and P are shared accounts: each row was found at the block holding its message; only the owner's wallet was read back.
    assert.deepEqual(g.histories, [W.toRawString()]); assert.deepEqual(g.consumers.sort(), [D, D, P].map(a => a.toRawString()).sort());
    // Without the release's T3 wallet code (or with another code) the retry is not followed: other collectors keep their graphs.
    for (const hash of [null, OTHER_CODE.hash().toString('hex')]) {
      const plain = await graph(world, hash); assert(plain.has(W, 600n) && !plain.has(D, 700n) && !plain.has(P, 800n)); assert.equal(plain.result.transactions.length, 5);
    }
  });
  await check('the retry also fails: its failed credit and the bounce back are returned, no product transaction', async () => {
    const g = await graph({ rows: [...opening(false), ...retried(deliver(200n, 1n), D, P, false)], included: [W] });
    assert.equal(g.result.coverage.complete, true, JSON.stringify(g.result.coverage));
    assert(g.has(R, 499n) && g.has(W, 600n) && g.has(D, 700n) && g.has(W, 800n)); assert(!g.result.transactions.some(row => row.account === P.toRawString()));
    assert.equal(g.result.transactions.length, 8);
  });
  await check('a retry delivered to another product account than the original named is not this delivery', async () => {
    // The owner redirected the record to Q: its dispatch makes W deliver to Q's wallet D2, which notifies P2.
    const redirected = await graph({ rows: [...opening(false), ...retried(deliver(200n, 1n, Q), D2, P2, true)], included: [W] });
    // The same request (recipient P) sent to another destination, as only a wallet outside the release code could.
    const elsewhere = await graph({ rows: [...opening(false), ...retried(deliver(200n, 1n), D2, P2, true)], included: [W] });
    for (const g of [redirected, elsewhere]) {
      assert.equal(g.result.coverage.complete, true, JSON.stringify(g.result.coverage));
      assert(g.has(W, 600n) && !g.has(R, 499n) && !g.has(D2, 700n) && !g.has(P2, 800n)); assert(!g.consumers.includes(D2.toRawString()));
    }
  });
  await check('a retry of a record this operation did not create, in a wallet outside the release code, or not from a record, is not followed', async () => {
    // W re-sends the record of its delivery at LT 150 (before this dispatch): the account's history, not this operation.
    const other = await graph({ rows: [...opening(false), ...retried(deliver(150n, 1n), D, P, true)], included: [W] });
    assert(other.has(W, 600n) && !other.has(D, 700n) && !other.has(P, 800n));
    // A first attempt re-sent as attempt 0, and a "retry" in an account whose code is not the T3 wallet's.
    const zero = await graph({ rows: [...opening(false), ...retried(deliver(200n, 0n), D, P, true)], included: [W] });
    assert(!zero.has(D, 700n) && !zero.has(P, 800n));
    const foreign = await graph({ rows: [...opening(false), ...retried(deliver(200n, 1n), D, P, true, OTHER_CODE)], included: [W] });
    assert(!foreign.has(D, 700n) && !foreign.has(P, 800n));
    // The same dispatch from an account that is not a pinned T3WalletRecord (here the owner).
    const unpinned = await graph({ rows: [...opening(false), ...retried(deliver(200n, 1n), D, P, true, T3_CODE, O)], included: [W] });
    assert(unpinned.has(W, 600n) && !unpinned.has(D, 700n) && !unpinned.has(P, 800n));
  });
  await check('a retry sent by a product wallet (an LP payout re-sent to the pool) continues from the product sender', async () => {
    // O dispatches B to the product T, whose wallet PW delivers to the pool's wallet D (returned whole); D notifies the pool P.
    const [T, PW] = [0x60, 0x61].map(address), toT = internal(O, T, 101n, body), toWallet = internal(T, PW, 201n, beginCell().storeUint(0x0f8a7ea5, 32).endCell());
    const original = internal(PW, D, 301n, deliver(300n, 0n)), back = internal(D, PW, 401n, bounceOf(original), true);
    const command = internal(R2, PW, 550n, dispatchOf(deliver(300n, 1n))), again = internal(PW, D, 601n, deliver(300n, 1n)), n = internal(D, P, 701n, notify);
    const rows = [chainRow(O, OTHER_CODE, 100n, external(O), [toT]), chainRow(T, OTHER_CODE, 200n, toT, [toWallet]), chainRow(PW, T3_CODE, 300n, toWallet, [original]),
      chainRow(D, T3_CODE, 400n, original, [back], false), chainRow(PW, T3_CODE, 500n, back, []),
      chainRow(R2, RECORD_CODE, 549n, internal(O, R2, 548n, retryOf(deliver(300n, 1n))), [command]), chainRow(PW, T3_CODE, 600n, command, [again]),
      chainRow(D, T3_CODE, 700n, again, [n]), chainRow(P, OTHER_CODE, 800n, n, [])];
    const g = await graph({ rows, included: [D], products: [T, PW], target: T });
    assert.equal(g.result.coverage.complete, true, JSON.stringify(g.result.coverage));
    assert(g.has(R2, 549n) && g.has(PW, 600n) && g.has(D, 700n) && g.has(P, 800n)); assert.equal(g.result.transactions.length, 9); assert.deepEqual(g.histories, [D.toRawString()]);
  });
  console.log('T3 retries: an operation graph follows a retry of its own failed delivery, with the record command that sent it, to the product transaction it notifies, and nothing else.');
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
