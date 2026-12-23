/** Account transaction kinds for what the candidate contracts write. The vendor jetton v2.1 wallet, the stablecoin
 * wallet and the T3 wallet take a TEP-74 transfer (custom_payload Maybe ^Cell, forward_payload Either Cell ^Cell)
 * and send a TEP-74 notification with no forward TON amount; a pool takes an SWP3 swap or a LiqAdd deposit as that
 * forward payload, and a LiqRemove withdrawal as a plain message.
 *
 * Every transaction is an original. Recorded candidate captures: spot swaps, pool deposits and a withdrawal, wallet
 * transfers with and without a comment, a T3 reserve swap and a paired mint. Sandbox runs of the T3 wallet and vendor
 * v2.1 wallet code on bodies from the contracts' wrappers (jettonTransferBody, t3WalletTransferBody, encodeSwap,
 * liqAddBody) cover what no capture holds: a v2.1 swap, the web's query id, a custom payload and an inline forward
 * payload. They are retained in fixtures/classifier-candidate.json.gz, so the ordinary gate needs no sibling.
 *   tsx src/scripts/classifier-test.ts            classify the retained transactions
 *   tsx src/scripts/classifier-test.ts --verify   rebuild them and require equal bytes
 *   tsx src/scripts/classifier-test.ts --refresh  rewrite the fixture
 * --verify and --refresh read the captures under CLASSIFIER_CORPORA_DIR (default: this repo's fixtures) and the
 * contracts checkout under TONSWAP_TOLK_DIR (default: ../tonswap_tolk, built and clean).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Address, beginCell, Cell, loadShardAccount, loadTransaction, type Transaction } from '@ton/core';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import type { RawTransaction } from '../data/dataSource';
import type { IndexedTx, TxAction, TxKind } from '../models';
import { decodeNativeLiqAdd, decodeNativeLiqRemove, decodeSwap } from '../ledger/currentDlmmState';
import { loadOpcodes, OPCODES } from '../utils/opcodes';
import { classifyTransaction, decodeJettonNotification, decodeJettonTransfer } from '../utils/txClassifier';

type FixtureTx = { account: string; boc: string };
/** A recorded flow keeps what its capture's request names: the owner, the request body, amount, destination and bin. */
type Recorded = { owner: string; bodyHash?: string; amountRaw?: string; destination?: string; binId?: number };
type Flow = { name: string; source: string; walletCode: string | null; recorded?: Recorded; txs: FixtureTx[] };
type Fixture = { schema: 'tonswap-classifier-candidate-v1'; contractsCommit: string; corpora: Record<string, string>; flows: Flow[] };

const fixturePath = join(__dirname, 'fixtures/classifier-candidate.json.gz');
const corporaDir = resolve(process.env.CLASSIFIER_CORPORA_DIR ?? join(__dirname, 'fixtures'));
const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));

const TRANSFER = OPCODES.JETTON_TRANSFER, NOTIFY = OPCODES.JETTON_TRANSFER_NOTIFICATION;
const T3_WALLET_DELIVERY = 0x5433444c, INTERNAL_TRANSFER = 0x178d4519;
const T3_SWAP = 0x54335357, T3_PAIR = 0x5433504d, TEXT_COMMENT = 0;
/** Wallet code hashes of the candidate build, as the capture build records them (current-capture-build/manifest.json). */
const build = JSON.parse(readFileSync(join(__dirname, 'fixtures/current-capture-build/manifest.json'), 'utf8'));
const WALLET = {
  t3: build.targets.T3Wallet.codeHash as string, // contracts/t3/wallet.tolk
  v21: build.targets.JettonV21Wallet.codeHash as string, // contracts/vendor/jetton-v2.1/JettonWallet.tolk
  stablecoin: build.vendor['stablecoin/JettonWallet.code.boc'].cellHash as string, // contracts/vendor/stablecoin
};
type Wallet = keyof typeof WALLET;

// Recorded flows: a capture case and the owner whose request starts the route.
const RECORDED: { name: string; file: string; case: string; route: 'jetton' | 'remove' }[] = [
  { name: 't3-swap', file: 'current-dlmm-native/spot-originals.json.gz', case: 'spot-0-success-default.json', route: 'jetton' },
  { name: 'stablecoin-swap', file: 'current-dlmm-native/spot-originals.json.gz', case: 'spot-1-success-default.json', route: 'jetton' },
  { name: 't3-deposit', file: 'current-dlmm-native/pool-operations.json.gz', case: 'add-0-default.json', route: 'jetton' },
  { name: 'stablecoin-deposit', file: 'current-dlmm-native/pool-operations.json.gz', case: 'add-1-default.json', route: 'jetton' },
  { name: 'v21-deposit', file: 'current-dlmm-native/pool-operations.json.gz', case: 'public-outside-add-1-default.json', route: 'jetton' },
  { name: 'withdrawal', file: 'current-dlmm-native/pool-operations.json.gz', case: 'remove-default.json', route: 'remove' },
  ...(['t3-transfer', 't3-transfer-comment', 'v21-transfer', 'v21-transfer-comment', 'stablecoin-transfer', 'stablecoin-transfer-comment']
    .map((name, i) => ({ name, file: 'current-wallet-transfer/wallet-transfer-default.json.br', case: String(i), route: 'jetton' as const }))),
  { name: 'stablecoin-reserve-swap', file: 'current-t3-basket/originals.json.gz', case: 'direct-swap-default.json', route: 'jetton' },
  { name: 'stablecoin-paired-mint', file: 'current-t3-basket/originals.json.gz', case: 'record-pair-default.json', route: 'jetton' },
];

// The web's swap query id (tonswap_web services/spotSwapSubmission.ts encodeSwapExecutionQueryId).
const webSwapQueryId = (mode: bigint, pay: bigint, receive: bigint, sequence: bigint, nonce: bigint) =>
  (0xd2n << 56n) | (mode << 54n) | (pay << 38n) | (receive << 32n) | (sequence << 8n) | nonce;
const SANDBOX = {
  now: 1_800_000_000,
  v21SwapQuery: webSwapQueryId(0n, 6n, 2n, 0x123456n, 0x9an), // Market, TS for T3
  t3SwapQuery: webSwapQueryId(2n, 2n, 3n, 0x654321n, 0x07n), // TWAP, T3 for USDT
  swapAmount: 5_000_000_000n, swapForward: 70_000_000n, swapMinOut: 4_900_000n,
  depositAmount: 3_000_000_000n, depositForward: 90_000_000n, depositBin: -3, depositMinShares: 12_345n,
};

const raw = (a: Address) => a.toRawString();
const friendly = (a: string) => Address.parse(a).toString({ urlSafe: true, bounceable: true });
const bocOf = (c: Cell) => c.toBoc().toString('base64');
const opOf = (c: Cell) => { const s = c.beginParse(); return s.remainingBits >= 32 ? s.preloadUint(32) : -1; };

type Row = { account: string; tx: Transaction; cell: Cell; before?: string };
const rowOf = (account: string, boc: string, before?: string): Row => {
  const cell = Cell.fromBase64(boc);
  return { account, tx: loadTransaction(cell.beginParse()), cell, before };
};

/**
 * From the owner's transaction, follow the one message of each hop's operations to the transaction it started. The
 * owner's transaction may carry other requests (a paired mint sends both legs at once): its hop is the request body.
 */
function follow(rows: Row[], start: Row, hops: number[][], bodyHash?: string): Row[] {
  const route = [start];
  for (const [i, ops] of hops.entries()) {
    const at = route[route.length - 1];
    const sent = [...at.tx.outMessages.values()].filter(m => m.info.type === 'internal' && ops.includes(opOf(m.body))
      && (i > 0 || !bodyHash || m.body.hash().toString('hex') === bodyHash));
    // A transfer without forward TON sends no notification.
    if (sent.length === 0 && i === hops.length - 1) break;
    assert.equal(sent.length, 1, `one hop message from ${at.account}`);
    const info = sent[0].info;
    if (info.type !== 'internal') throw Error('internal hop');
    const next = rows.filter(r => r.tx.inMessage?.info.type === 'internal' && r.tx.inMessage.info.createdLt === info.createdLt &&
      r.tx.inMessage.info.src.equals(info.src) && r.tx.inMessage.info.dest.equals(info.dest));
    assert.equal(next.length, 1, `one transaction takes the hop to ${info.dest}`);
    route.push(next[0]);
  }
  return route;
}

const JETTON_HOPS = [[TRANSFER], [T3_WALLET_DELIVERY, INTERNAL_TRANSFER], [NOTIFY]];
const codeHashBefore = (row: Row) => {
  const state = loadShardAccount(Cell.fromBase64(row.before!).beginParse()).account?.storage.state;
  if (state?.type !== 'active' || !state.state.code) throw Error(`${row.account} has no code before the transfer`);
  return state.state.code.hash().toString('hex');
};

const expand = (data: any) => {
  const strings: string[] = data.strings ?? [];
  const walk = (v: any): any => !v || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(walk)
    : Object.keys(v).length === 1 && 'originalString' in v ? strings[v.originalString] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  return walk;
};

/** Recorded routes from the capture corpora. */
function recordedFlows(corpora: Record<string, string>): Flow[] {
  const loaded = new Map<string, any>();
  const load = (file: string) => {
    if (!loaded.has(file)) {
      const bytes = readFileSync(join(corporaDir, file));
      corpora[file] = createHash('sha256').update(bytes).digest('hex');
      loaded.set(file, JSON.parse((file.endsWith('.br') ? brotliDecompressSync : gunzipSync)(bytes).toString()));
    }
    return loaded.get(file);
  };
  return RECORDED.map(spec => {
    const data = load(spec.file);
    let owner: string, rowsIn: any[], bodyHash: string | undefined, recorded: Recorded;
    if (spec.file.startsWith('current-wallet-transfer/')) {
      const capture = data.captures[Number(spec.case)];
      owner = capture.record.draft.owner; rowsIn = capture.response.transactions;
      recorded = { owner, amountRaw: capture.record.draft.amountRaw };
    } else {
      const ex = expand(data), c = data.cases.map(ex).find((entry: any) => entry.file === spec.case);
      assert(c, `${spec.file} has ${spec.case}`);
      const body = c.original ?? c, request = body.request;
      owner = request.owner; bodyHash = request.bodyHash;
      recorded = { owner, bodyHash, amountRaw: request.amountRaw, destination: request.pool ?? request.hub,
        ...(typeof request.binId === 'number' ? { binId: request.binId } : {}) };
      rowsIn = [...(body.transactions ?? body.response?.transactions ?? []), ...(body.completeTransactions ?? [])];
    }
    const seen = new Set<string>();
    const rows = rowsIn.map(r => rowOf(r.account, r.transactionBoc, r.beforeShardAccountBoc))
      .filter(r => { const h = r.cell.hash().toString('hex'); if (seen.has(h)) return false; seen.add(h); return true; });
    const first: number[] = spec.route === 'remove' ? [OPCODES.LIQ_REMOVE] : [TRANSFER];
    const starts = rows.filter(r => r.account === owner && r.tx.inMessage?.info.type === 'external-in' &&
      [...r.tx.outMessages.values()].some(m => first.includes(opOf(m.body)) && (!bodyHash || m.body.hash().toString('hex') === bodyHash)));
    assert.equal(starts.length, 1, `${spec.name}: one owner request`);
    const route = follow(rows, starts[0], spec.route === 'remove' ? [[OPCODES.LIQ_REMOVE]] : JETTON_HOPS, bodyHash);
    return { name: spec.name, source: `${spec.file}#${spec.case}`, walletCode: spec.route === 'remove' ? null : codeHashBefore(route[1]), recorded,
      txs: route.map(r => ({ account: r.account, boc: bocOf(r.cell) })) };
  });
}

/** The T3 wallet and vendor v2.1 wallet code run in @ton/sandbox on wrapper-built requests. */
async function sandboxFlows(): Promise<Flow[]> {
  const need = createRequire(join(tolk, 'package.json'));
  const core = need('@ton/core'), { Blockchain } = need('@ton/sandbox');
  const { deployJettonV21 } = need('./tests/fixtures/jettonV21'), { deployFreshT3 } = need('./tests/fixtures/freshT3');
  const { jettonTransferBody } = need('./wrappers/Jetton'), { t3WalletTransferBody } = need('./wrappers/T3Wallet');
  const { encodeSwap } = need('./wrappers/utils/swapPayload'), { liqAddBody } = need('./wrappers/DlmmPool');
  const chain = await Blockchain.create(); chain.now = SANDBOX.now;
  const admin = await chain.treasury('classifier-admin'), owner = await chain.treasury('classifier-owner');
  const pool = await chain.treasury('classifier-pool');
  const v21 = await deployJettonV21(chain, admin);
  await v21.mint(admin.getSender(), owner.address, 1_000_000_000_000n);
  const t3 = await deployFreshT3(chain, admin);
  await t3.minter.sendMint(admin.getSender(), core.toNano('2'), { recipient: owner.address, amount: 1_000_000_000_000n, tonAmount: core.toNano('1') });
  const t3Wallet = await t3.minter.getWalletAddress(owner.address), v21Wallet = v21.wallet(owner.address).address;
  const swap = encodeSwap({ minOut: SANDBOX.swapMinOut, deadline: SANDBOX.now + 600, recipient: owner.address, refundTo: owner.address,
    notifyOrigin: false, fwdGram: 0n, refundFwdGram: 0n, fwdPayload: null });
  const deposit = liqAddBody({ owner: owner.address, notify: true, rows: [{ binId: SANDBOX.depositBin, amount: SANDBOX.depositAmount, minShares: SANDBOX.depositMinShares }] });
  // A custom payload a wallet carries without acting on it; and the deposit inline after a left Either bit.
  const custom = core.beginCell().storeUint(0xc0ffee, 24).endCell();
  const inline = core.beginCell().storeBit(false).storeSlice(deposit.beginParse()).endCell();
  const run = async (name: string, wallet: any, walletCode: Cell, body: Cell): Promise<Flow> => {
    const result = await owner.send({ to: wallet, value: core.toNano('1'), body });
    const rows = result.transactions.map((tx: any) => rowOf(`0:${tx.address.toString(16).padStart(64, '0')}`, bocOf(tx.raw)));
    const start = rows.filter((r: Row) => r.account === raw(owner.address) && r.tx.inMessage?.info.type === 'external-in');
    assert.equal(start.length, 1, `${name}: one owner request`);
    return { name, source: 'sandbox', walletCode: walletCode.hash().toString('hex'),
      txs: follow(rows, start[0], JETTON_HOPS).map(r => ({ account: r.account, boc: bocOf(r.cell) })) };
  };
  return [
    await run('v21-swap', v21Wallet, v21.walletCode, jettonTransferBody({ queryId: SANDBOX.v21SwapQuery, amount: SANDBOX.swapAmount,
      destination: pool.address, responseDestination: owner.address, forwardTonAmount: SANDBOX.swapForward, forwardPayload: swap })),
    await run('v21-deposit-inline', v21Wallet, v21.walletCode, t3WalletTransferBody({ queryId: 41n, amount: SANDBOX.depositAmount,
      destination: pool.address, response: owner.address, customPayload: custom, forwardValue: SANDBOX.depositForward, forwardPayload: inline })),
    await run('t3-swap-twap', t3Wallet, t3.walletCode, t3WalletTransferBody({ queryId: SANDBOX.t3SwapQuery, amount: SANDBOX.swapAmount,
      destination: pool.address, response: owner.address, forwardValue: SANDBOX.swapForward,
      forwardPayload: core.beginCell().storeBit(true).storeRef(swap).endCell() })),
    await run('t3-deposit-inline', t3Wallet, t3.walletCode, t3WalletTransferBody({ queryId: 42n, amount: SANDBOX.depositAmount,
      destination: pool.address, response: owner.address, customPayload: custom, forwardValue: SANDBOX.depositForward, forwardPayload: inline })),
  ];
}

async function produce(): Promise<Fixture> {
  const commit = execFileSync('git', ['-C', tolk, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['-C', tolk, 'status', '--porcelain', '--', 'contracts', 'wrappers', 'tests/fixtures'], { encoding: 'utf8' }).trim();
  assert.equal(dirty, '', 'The contracts checkout must be clean');
  const corpora: Record<string, string> = {};
  const flows = [...recordedFlows(corpora), ...await sandboxFlows()];
  return { schema: 'tonswap-classifier-candidate-v1', contractsCommit: commit, corpora, flows };
}

/* ------------------------------------------------------------------------------------------------ */

type Expect = {
  kind: TxKind; wallet: Wallet | null; amount?: string; forwardTonAmount?: string;
  /** null: an empty forward payload. */
  forwardOp?: number | null; inline?: boolean; custom?: boolean;
  pool?: string; binId?: number;
  hint?: { payToken: string; receiveToken: string; executionType: string; querySequence: number; queryNonce: number };
};
// Recorded flows take the owner, amount, destination and bin from their capture's request, and their forward TON (a
// fee quote of the build) only has to fund the notification; the wallet transfers forward nothing, or 1 nanoton with a
// comment.
const transfer = (wallet: Wallet, comment: boolean): Expect =>
  ({ kind: 'transfer', wallet, forwardTonAmount: comment ? '1' : '0', forwardOp: comment ? TEXT_COMMENT : null, inline: !comment });
const EXPECT: Record<string, Expect> = {
  't3-swap': { kind: 'swap', wallet: 't3', forwardOp: OPCODES.SWAP },
  'stablecoin-swap': { kind: 'swap', wallet: 'stablecoin', forwardOp: OPCODES.SWAP },
  't3-deposit': { kind: 'lp_deposit', wallet: 't3', forwardOp: OPCODES.LIQ_ADD },
  'stablecoin-deposit': { kind: 'lp_deposit', wallet: 'stablecoin', forwardOp: OPCODES.LIQ_ADD },
  'v21-deposit': { kind: 'lp_deposit', wallet: 'v21', forwardOp: OPCODES.LIQ_ADD },
  'withdrawal': { kind: 'lp_withdraw', wallet: null },
  't3-transfer': transfer('t3', false), 't3-transfer-comment': transfer('t3', true),
  'v21-transfer': transfer('v21', false), 'v21-transfer-comment': transfer('v21', true),
  'stablecoin-transfer': transfer('stablecoin', false), 'stablecoin-transfer-comment': transfer('stablecoin', true),
  // T3 hub operations are not DEX swaps or deposits: they stay token transfers.
  'stablecoin-reserve-swap': { kind: 'transfer', wallet: 'stablecoin', forwardOp: T3_SWAP },
  'stablecoin-paired-mint': { kind: 'transfer', wallet: 'stablecoin', forwardOp: T3_PAIR },
  'v21-swap': { kind: 'swap', wallet: 'v21', amount: String(SANDBOX.swapAmount), forwardTonAmount: String(SANDBOX.swapForward), forwardOp: OPCODES.SWAP,
    hint: { payToken: 'TS', receiveToken: 'T3', executionType: 'market', querySequence: 0x123456, queryNonce: 0x9a } },
  'v21-deposit-inline': { kind: 'lp_deposit', wallet: 'v21', amount: String(SANDBOX.depositAmount), forwardTonAmount: String(SANDBOX.depositForward),
    forwardOp: OPCODES.LIQ_ADD, inline: true, custom: true, binId: SANDBOX.depositBin },
  't3-swap-twap': { kind: 'swap', wallet: 't3', amount: String(SANDBOX.swapAmount), forwardTonAmount: String(SANDBOX.swapForward), forwardOp: OPCODES.SWAP,
    hint: { payToken: 'T3', receiveToken: 'USDT', executionType: 'twap', querySequence: 0x654321, queryNonce: 0x07 } },
  't3-deposit-inline': { kind: 'lp_deposit', wallet: 't3', amount: String(SANDBOX.depositAmount), forwardTonAmount: String(SANDBOX.depositForward),
    forwardOp: OPCODES.LIQ_ADD, inline: true, custom: true, binId: SANDBOX.depositBin },
};

const opcodes = loadOpcodes();
type Classified = { account: string; raw: RawTransaction; indexed: IndexedTx };
const classify = (tx: FixtureTx): Classified => {
  const rawTx = decodeOriginalTransaction(Cell.fromBase64(tx.boc), Address.parse(tx.account));
  return { account: tx.account, raw: rawTx, indexed: classifyTransaction(tx.account, rawTx, opcodes) };
};
const only = <T>(xs: T[], what: string): T => { assert.equal(xs.length, 1, what); return xs[0]; };
const action = <K extends TxAction['kind']>(c: Classified, kind: K) =>
  only(c.indexed.actions.filter((a): a is Extract<TxAction, { kind: K }> => a.kind === kind), `one ${kind} action`);

function checkJettonRoute(flow: Flow, route: Classified[], e: Expect) {
  const [owner, ownerWallet, peerWallet, recipient] = route;
  const at = (role: string) => `${flow.name} ${role}`;
  const r = flow.recorded, amount = r?.amountRaw ?? e.amount, destination = r?.destination ?? e.pool, binId = r?.binId ?? e.binId;
  const requestMessage = only(owner.raw.outMessages.filter(m => m.op === TRANSFER && (!r?.bodyHash || Cell.fromBase64(m.body!).hash().toString('hex') === r.bodyHash)),
    at('request'));
  const request = decodeJettonTransfer(requestMessage.body);
  assert(request, at('request decodes as TEP-74'));
  const fields = (d: ReturnType<typeof decodeJettonTransfer>) => d && { ...d, customPayload: d.customPayload?.hash().toString('hex'),
    forwardPayload: d.forwardPayload?.hash().toString('hex') };
  assert.deepEqual(fields(decodeJettonTransfer(ownerWallet.raw.inMessage?.body)), fields(request), at('wallet received the request'));
  assert.equal(request.amount, amount, at('amount'));
  if (e.forwardTonAmount !== undefined) assert.equal(request.forwardTonAmount, e.forwardTonAmount, at('forward TON amount'));
  else assert(BigInt(request.forwardTonAmount) > 0n, at('forward TON funds the notification'));
  assert.equal(request.forwardOp, e.forwardOp ?? undefined, at('forward op'));
  if (e.forwardOp === null) assert.equal(request.forwardPayload.bits.length + request.forwardPayload.refs.length, 0, at('empty forward payload'));
  assert.equal(request.customPayload !== undefined, e.custom ?? false, at('custom payload'));
  assert.equal(Cell.fromBase64(requestMessage.body!).refs.some(ref => ref.equals(request.forwardPayload)), !e.inline, at('forward payload placement'));
  if (destination) assert.equal(Address.parse(request.destination).toRawString(), destination, at('destination'));
  // The wallet's own hop: the T3 wallet delivers a WalletAttempt, the others send TEP-74 internal_transfer.
  only(ownerWallet.raw.outMessages.filter(m => m.op === (e.wallet === 't3' ? T3_WALLET_DELIVERY : INTERNAL_TRANSFER)), at('wallet hop'));
  const notices = peerWallet.raw.outMessages.filter(m => m.op === NOTIFY);
  if (BigInt(request.forwardTonAmount) === 0n) {
    assert.equal(notices.length, 0, at('no notification without forward TON'));
    assert.equal(recipient, undefined);
  } else {
    only(notices, at('one notification'));
    const notice = decodeJettonNotification(recipient.raw.inMessage?.body);
    assert(notice, at('notification decodes as TEP-74'));
    assert.equal(notice.queryId, request.queryId, at('notification query id'));
    assert.equal(notice.amount, request.amount, at('notification amount'));
    assert.equal(notice.sender, friendly(owner.account), at('notification sender'));
    assert.equal(notice.forwardOp, request.forwardOp, at('notification forward op'));
    assert(notice.forwardPayload.equals(request.forwardPayload), at('notification forward payload'));
    // The notification has no forward TON field: the transfer's forward TON amount arrives as its value.
    assert.equal(recipient.raw.inMessage?.value, request.forwardTonAmount, at('notification value'));
    assert.equal(friendly(recipient.account), request.destination, at('notification reaches the destination'));
  }
  // The peer wallet's transaction carries a token message only when it notifies; a bare credit is a contract call.
  const kinds = [e.kind, e.kind, notices.length ? e.kind : 'contract_call', e.kind];
  for (const [i, c] of route.entries()) assert.equal(c.indexed.kind, kinds[i], at(`${['owner', 'owner wallet', 'peer wallet', 'recipient'][i]} kind`));

  if (e.kind === 'swap') {
    const swap = decodeSwap(request.forwardPayload);
    assert(swap, at('SWP3 decodes'));
    const sent = action(owner, 'swap');
    assert.equal(sent.pool, request.destination, at('swap pool'));
    assert.equal(sent.amountIn, request.amount, at('swap amount'));
    assert.equal(sent.minOut, swap.minOut.toString(), at('swap minimum'));
    assert.equal(sent.queryId, request.queryId.toString(), at('swap query id'));
    const detail = owner.indexed.ui.detail;
    assert.equal(detail.kind, 'swap');
    if (detail.kind !== 'swap') return;
    assert.equal(detail.payAmount, request.amount);
    assert.equal(detail.minimumReceiveAmount, swap.minOut.toString());
    assert.equal(detail.receiveAmount, undefined, at('a request is not a receipt'));
    assert.deepEqual({ payToken: detail.payToken, receiveToken: detail.receiveToken, executionType: detail.executionType,
      querySequence: detail.querySequence, queryNonce: detail.queryNonce }, e.hint ?? {
      payToken: undefined, receiveToken: undefined, executionType: undefined, querySequence: undefined, queryNonce: undefined }, at('query id hint'));
    const received = action(recipient, 'swap');
    assert.equal(received.pool, friendly(recipient.account), at('pool side'));
    assert.equal(received.sender, friendly(owner.account), at('pool side sender'));
    assert.equal(received.amountIn, request.amount);
    assert.equal(received.minOut, swap.minOut.toString());
    assert.equal(received.amountOut, undefined, at('an emitted payout is not recipient credit'));
  } else if (e.kind === 'lp_deposit') {
    const add = decodeNativeLiqAdd(request.forwardPayload);
    assert.equal(add.owner, owner.account, at('LiqAdd owner'));
    if (binId !== undefined) assert.equal(add.binId, binId, at('LiqAdd bin'));
    for (const [c, pool] of [[owner, request.destination], [recipient, friendly(recipient.account)]] as const) {
      const lp = action(c, 'lp_deposit');
      assert.deepEqual({ pool: lp.pool, amountA: lp.amountA, amountB: lp.amountB, binId: lp.binId, minLpOut: lp.minLpOut, owner: lp.owner },
        { pool, amountA: request.amount, amountB: undefined, binId: add.binId, minLpOut: add.minShares.toString(), owner: friendly(owner.account) },
        at('deposit action'));
    }
    assert.deepEqual(owner.indexed.ui.detail, { kind: 'lp', amountA: request.amount, amountB: undefined });
  } else {
    // One transfer action per transfer the owner signed (a paired mint signs both legs); a batch names no one amount.
    const signed = owner.raw.outMessages.filter(m => m.op === TRANSFER).length;
    const sent = owner.indexed.actions.filter((a): a is Extract<TxAction, { kind: 'transfer' }> => a.kind === 'transfer');
    assert.equal(sent.length, signed, at('a transfer action per signed transfer'));
    only(sent.filter(a => a.amount === request.amount && a.to === request.destination && a.source === 'out'), at('transfer action'));
    assert.deepEqual(owner.indexed.ui.detail, { kind: 'transfer', asset: 'jetton', amount: signed === 1 ? request.amount : undefined });
    if (recipient) {
      const got = only(recipient.indexed.actions.filter(a => a.kind === 'transfer' && a.source === 'in'), at('one received transfer'));
      assert(got.kind === 'transfer');
      assert.deepEqual({ amount: got.amount, from: got.from }, { amount: request.amount, from: friendly(owner.account) }, at('received transfer'));
    }
  }
}

function checkWithdrawal(flow: Flow, route: Classified[]) {
  const [owner, pool] = route, destination = flow.recorded!.destination!;
  const body = only(owner.raw.outMessages.filter(m => m.op === OPCODES.LIQ_REMOVE), 'one LiqRemove').body!;
  const removal = decodeNativeLiqRemove(Cell.fromBase64(body));
  assert.equal(removal.rows.length, 1);
  assert.equal(pool.account, destination);
  for (const c of route) {
    assert.equal(c.indexed.kind, 'lp_withdraw', `${flow.name} ${c.account} kind`);
    assert.deepEqual(action(c, 'lp_withdraw'), { kind: 'lp_withdraw', pool: friendly(destination), lpBurned: removal.rows[0].shares.toString(), binId: removal.rows[0].binId });
    assert.deepEqual(c.indexed.ui.detail, { kind: 'lp' });
  }
}

/** The deleted pre-TEP-74 layout (custom payload as a bare reference, then the forward payload as a bare
 * reference) and a right Either branch with data after its reference are not decoded: no candidate wallet accepts
 * them, and the classifier has no fallback that would name a swap from them. */
function checkRejectedLayouts(swapFlow: Flow) {
  const owner = classify(swapFlow.txs[0]);
  const requestMessage = only(owner.raw.outMessages.filter(m => m.op === TRANSFER), 'request');
  const request = decodeJettonTransfer(requestMessage.body)!;
  const header = () => beginCell().storeUint(TRANSFER, 32).storeUint(request.queryId, 64).storeCoins(BigInt(request.amount))
    .storeAddress(Address.parse(request.destination)).storeAddress(request.responseDestination ? Address.parse(request.responseDestination) : null);
  const legacy = header().storeRef(beginCell().endCell()).storeCoins(BigInt(request.forwardTonAmount)).storeRef(request.forwardPayload).endCell();
  const trailing = header().storeMaybeRef(null).storeCoins(BigInt(request.forwardTonAmount)).storeBit(true).storeRef(request.forwardPayload).storeBit(false).endCell();
  for (const [name, body] of [['legacy layout', legacy], ['data after the forward reference', trailing]] as const) {
    assert.equal(decodeJettonTransfer(bocOf(body)), null, `${name} is not a TEP-74 transfer`);
    const tx: RawTransaction = { ...owner.raw, outMessages: [{ ...requestMessage, body: bocOf(body) }] };
    const indexed = classifyTransaction(owner.account, tx, opcodes);
    assert.equal(indexed.kind, 'transfer', `${name} stays an undecoded token transfer`);
    assert.deepEqual(indexed.actions, [], `${name} has no decoded amount`);
  }
}

async function main() {
  const mode = process.argv[2];
  assert(mode === undefined || mode === '--verify' || mode === '--refresh', `Unknown mode ${mode}`);
  if (mode === '--refresh') writeFileSync(fixturePath, gzipSync(JSON.stringify(await produce())));
  const fixture: Fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString());
  // The checkout may be a later commit than the one the fixture names (CI checks out the pinned TONSWAP_TOLK_REV):
  // what must agree is every transaction it produces, not the commit's name.
  if (mode === '--verify') {
    const produced = await produce();
    assert.deepEqual({ ...produced, contractsCommit: fixture.contractsCommit }, fixture,
      `retained transactions differ from the captures and contracts checkout ${produced.contractsCommit}`);
  }
  assert.equal(fixture.schema, 'tonswap-classifier-candidate-v1');

  assert.deepEqual([...opcodes.jettonTransfer], [TRANSFER]);
  assert.deepEqual([...opcodes.jettonNotify], [NOTIFY]);
  assert.deepEqual([...opcodes.swap], [OPCODES.SWAP]);
  assert.deepEqual([...opcodes.lpDeposit], [OPCODES.LIQ_ADD, OPCODES.LIQ_SEED_ADD]);
  assert.deepEqual([...opcodes.lpWithdraw], [OPCODES.LIQ_REMOVE]);
  const separate = loadOpcodes();
  separate.swap.add(0xdeadbeef);
  assert.equal(loadOpcodes().swap.has(0xdeadbeef), false, 'Each decoder receives its own opcode sets');

  assert.deepEqual(fixture.flows.map(f => f.name).sort(), Object.keys(EXPECT).sort(), 'every flow has expectations');
  const kinds = new Map<string, Set<Wallet>>();
  for (const flow of fixture.flows) {
    const e = EXPECT[flow.name];
    assert.equal(flow.walletCode, e.wallet ? WALLET[e.wallet] : null, `${flow.name} wallet code`);
    const route = flow.txs.map(classify);
    assert.equal(flow.source === 'sandbox', !flow.recorded, `${flow.name} records its capture's request`);
    assert.equal(route[0].account, flow.recorded?.owner ?? route[0].account, `${flow.name} starts at the owner`);
    if (e.kind === 'lp_withdraw') checkWithdrawal(flow, route);
    else checkJettonRoute(flow, route, e);
    if (e.wallet && (e.kind === 'swap' || e.kind === 'lp_deposit')) {
      const seen = kinds.get(e.kind) ?? new Set<Wallet>();
      kinds.set(e.kind, seen.add(e.wallet));
    }
  }
  for (const kind of ['swap', 'lp_deposit']) assert.deepEqual([...kinds.get(kind)!].sort(), ['stablecoin', 't3', 'v21'], `${kind} for every wallet`);
  checkRejectedLayouts(fixture.flows.find(f => f.name === 't3-swap')!);
  console.log(`classifier ok (${fixture.flows.length} flows, contracts ${fixture.contractsCommit.slice(0, 8)})`);
}

main().catch(error => { console.error(error); process.exit(1); });
