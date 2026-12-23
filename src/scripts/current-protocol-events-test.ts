import assert from 'node:assert/strict';
import { Address, beginCell, Cell } from '@ton/core';
import { decodeCurrentProtocolBody, type CurrentProtocolRole } from '../ledger/currentProtocolEvents';
import { encodeSwapEvent } from '../ledger/currentDlmmState';

const owner = Address.parse(`0:${'1'.repeat(64)}`), amount = (1n << 100n) + 19n;
type Vector = [CurrentProtocolRole, 'external-log' | 'successful-call' | 'proposal-action', string, Cell, Record<string, unknown>, { sender?: string }?];
// A guardian pause (GHLT): Governance accepts it only from its guardian, with one to four EMERGENCY pausing actions.
const guardian = Address.parse(`0:${'2'.repeat(64)}`), pool = Address.parse(`0:${'3'.repeat(64)}`), gate = Address.parse(`0:${'4'.repeat(64)}`);
const wdon = () => beginCell().storeUint(0x57444f4e, 32).endCell();
const ppsu = (paused: boolean, at = pool) => beginCell().storeUint(0x50505355, 32).storeAddress(at).storeBit(paused).endCell();
const t3gv = (sub: number, mask: number) => beginCell().storeUint(0x54334756, 32).storeUint(0, 64).storeUint(sub, 8).storeUint(mask, 3).endCell();
const action = (target: Address, value: bigint, body: Cell) => beginCell().storeAddress(target).storeCoins(value).storeRef(body).endCell();
const list = (actions: Cell[]) => { const b = beginCell().storeUint(actions.length, 3); actions.forEach(a => b.storeRef(a)); return b.endCell(); };
const ghlt = (actions: Cell[], queryId = 9n) => beginCell().storeUint(0x47484c54, 32).storeUint(queryId, 64).storeRef(list(actions)).endCell();
const pauses = [action(gate, 5_000_000n, wdon()), action(gate, 7n, ppsu(true)), action(gate, amount, t3gv(2, 5))];
const ggrd = (next: Address | null) => beginCell().storeUint(0x47475244, 32).storeAddress(next).endCell();
const sender = { sender: guardian.toRawString() };
const vectors: Vector[] = [
  ['DlmmPool', 'external-log', 'pool-swap', encodeSwapEvent({ queryId: 9n, origin: owner, inSide: 1, status: 0, reason: 0,
    amountIn: amount, amountOut: amount-1n, grossFeeT3: 20n, protocolFeeT3: 10n, activeBin: -3, binsLoaded: 1 }),
    { queryId: '9', origin: owner.toRawString(), amountInRaw: String(amount), activeBin: -3 }],
  ['Governance', 'external-log', 'governance-handoff', beginCell().storeUint(0x47484556,32).storeUint(1,256)
    .storeUint(2,16).storeAddress(owner).storeUint(amount,120).storeUint(amount-1n,120).storeBit(true).endCell(), { supplyBaseRaw: String(amount-1n), gated: true }],
  ['Governance', 'external-log', 'governance-proposal', beginCell().storeUint(0x47504556,32).storeUint(1,8)
    .storeUint(0xfffffffe,32).storeUint(2,2).storeAddress(owner).storeUint(123,32).storeUint(1,256).endCell(), { id: 0xfffffffe, class: 2 }],
  ['Governance', 'external-log', 'governance-vote', beginCell().storeUint(0x47564556,32).storeUint(9,32)
    .storeAddress(owner).storeUint(1,2).storeCoins(amount).storeUint(amount*3n,122).endCell(), { quorumPrincipalRaw: String(amount), voteWeightRaw: String(amount*3n) }],
  ['Governance', 'external-log', 'governance-lock', beginCell().storeUint(0x474c4556,32).storeUint(1,8)
    .storeAddress(owner).storeCoins(amount).storeUint(123,32).storeUint(456,32).endCell(), { amountRaw: String(amount), commitUntil: 123 }],
  ['GenesisDistributor', 'external-log', 'genesis-dispatch', beginCell().storeUint(0x474e4556,32)
    .storeAddress(owner).storeAddress(owner).storeAddress(owner).storeUint(amount,120).endCell(), { totalRaw: String(amount) }],
  ['MerkleClaim', 'external-log', 'merkle-claim', beginCell().storeUint(0x4d434556,32).storeUint(1,8)
    .storeUint(9,32).storeAddress(owner).storeUint(amount,120).endCell(), { index: 9, amountRaw: String(amount) }],
  ['Remint', 'external-log', 'remint-accounting', beginCell().storeUint(0x524d4556,32).storeUint(1,8)
    .storeUint(9,32).storeCoins(amount).storeUint(200,16).endCell(), { day: 9, rateBps: 200 }],
  ['Treasury', 'external-log', 'treasury-dispatch', beginCell().storeUint(0x54504556,32).storeUint(1,8)
    .storeUint(2,8).storeCoins(amount).storeAddress(owner).endCell(), { slot: 2, amountRaw: String(amount) }],
  ['SwapCoordinator', 'external-log', 'route-continuation', beginCell().storeUint(0x52544533,32).storeUint(9,64)
    .storeUint(1,8).storeUint(2,8).storeCoins(amount).storeAddress(null).storeAddress(owner).endCell(), { queryId: '9', pool: null, amountRaw: String(amount) }],
  ['BuybackExecutor', 'external-log', 'buyback-dispatch', beginCell().storeUint(0x42424556,32).storeUint(9,64)
    .storeCoins(amount).storeCoins(amount-1n).storeUint(amount,128).endCell(), { dispatchLt: '9', minOutRaw: String(amount-1n), referencePriceE9: String(amount) }],
  ['Treasury', 'external-log', 'owed-accounting', beginCell().storeUint(0x4a4f5743,32).storeUint(7,64).storeUint(1,8)
    .storeAddress(owner).storeCoins(amount).storeUint(9,64).storeUint(4,8).endCell(), { id: '7', slot: 1, owner: owner.toRawString(), amountRaw: String(amount), queryId: '9', reason: 4 }],
  ['GasVault', 'successful-call', 'gas-tick-call', beginCell().storeUint(0x4756544b,32).storeUint(9,64).storeUint(7,32).endCell(), { queryId: '9', jobId: 7 }],
  ['FeeRouter', 'successful-call', 'fee-flush-call', beginCell().storeUint(0x4652464c,32).storeUint(9,64).endCell(), { queryId: '9' }],
  ['ReferralRegistry', 'successful-call', 'referral-link', beginCell().storeUint(0x52524c4b,32).storeUint(9,64).storeAddress(owner).endCell(), { sponsor: owner.toRawString() }],
  ['Governance', 'successful-call', 'guardian-pause', ghlt(pauses), { guardian: guardian.toRawString(), queryId: '9', actionCount: 3,
    actionsHash: list(pauses).hash().toString('hex'),
    action0Target: gate.toRawString(), action0ValueRaw: '5000000', action0Kind: 'withdrawals-only', action0Pool: null, action0FreezeMask: null,
    action1Kind: 'pool-pause', action1Pool: pool.toRawString(), action1ValueRaw: '7',
    action2Kind: 't3-freeze', action2FreezeMask: 5, action2ValueRaw: String(amount), action2Pool: null }, sender],
  ['Governance', 'proposal-action', 'governance-guardian', ggrd(guardian), { guardian: guardian.toRawString() }],
  ['Governance', 'proposal-action', 'governance-guardian', ggrd(null), { guardian: null }],
];
for (const [role, source, name, body, expected, context] of vectors) {
  const decoded = decodeCurrentProtocolBody(role, body, source, context);
  assert.equal(decoded?.name, name);
  for (const [field,value] of Object.entries(expected)) assert.equal(decoded?.fields[field], value, `${name}.${field}`);
  for (const other of (['external-log', 'successful-call', 'proposal-action'] as const).filter(x => x !== source))
    assert.equal(decodeCurrentProtocolBody(role, body, other, context), null, `${name} read as ${other}`);
  assert.equal(decodeCurrentProtocolBody('USDT', body, source, context), null);
  assert.equal(decodeCurrentProtocolBody(role, beginCell().storeSlice(body.beginParse()).storeBit(false).endCell(), source, context), null);
  assert.equal(decodeCurrentProtocolBody(role, beginCell().storeSlice(body.beginParse()).storeRef(Cell.EMPTY).endCell(), source, context), null);
  const truncated = beginCell().storeBits(body.bits.substring(0, body.bits.length-1)).endCell();
  assert.equal(decodeCurrentProtocolBody(role, truncated, source, context), null);
}
assert.equal(decodeCurrentProtocolBody('Governance', Cell.EMPTY, 'external-log'), null);
// A guardian pause is only what Governance accepts from its guardian: the sender is named, every action is one of the
// three pausing bodies bit for bit, with a basechain target and a shortest-form value, one to four of them.
const refusedPauses: [string, Cell, { sender?: string }][] = [
  ['no sender', ghlt(pauses), {}],
  ['an unpause', ghlt([action(gate, 7n, ppsu(false))]), sender],
  ['WDOF', ghlt([action(gate, 7n, beginCell().storeUint(0x57444f46, 32).endCell())]), sender],
  ['a lift of a freeze', ghlt([action(gate, 7n, t3gv(3, 5))]), sender],
  ['an empty freeze', ghlt([action(gate, 7n, t3gv(2, 0))]), sender],
  ['a pool pause with a trailing bit', ghlt([action(gate, 7n, beginCell().storeSlice(ppsu(true).beginParse()).storeBit(false).endCell())]), sender],
  ['a masterchain pool', ghlt([action(gate, 7n, ppsu(true, new Address(-1, pool.hash)))]), sender],
  ['a masterchain target', ghlt([action(new Address(-1, gate.hash), 7n, wdon())]), sender],
  ['a value not in shortest form', ghlt([beginCell().storeAddress(gate).storeUint(2, 4).storeUint(7, 16).storeRef(wdon()).endCell()]), sender],
  ['an empty list', beginCell().storeUint(0x47484c54, 32).storeUint(9, 64).storeRef(beginCell().storeUint(0, 3).endCell()).endCell(), sender],
  ['a list count that is not its references', beginCell().storeUint(0x47484c54, 32).storeUint(9, 64)
    .storeRef(beginCell().storeUint(2, 3).storeRef(pauses[0]).endCell()).endCell(), sender],
];
for (const [why, body, context] of refusedPauses) assert.equal(decodeCurrentProtocolBody('Governance', body, 'successful-call', context), null, `guardian pause: ${why}`);
assert.equal(decodeCurrentProtocolBody('Treasury', ghlt(pauses), 'successful-call', sender), null, 'GHLT only into Governance');
// GGRD names addr_none or a basechain wallet and nothing more.
for (const [why, body] of [['a masterchain guardian', ggrd(new Address(-1, guardian.hash))], ['addr_extern', beginCell().storeUint(0x47475244, 32).storeUint(1, 2).endCell()],
  ['no guardian field', beginCell().storeUint(0x47475244, 32).endCell()]] as const)
  assert.equal(decodeCurrentProtocolBody('Governance', body, 'proposal-action'), null, `guardian change: ${why}`);
assert.equal(decodeCurrentProtocolBody('Treasury', ggrd(guardian), 'proposal-action'), null, 'GGRD is only a Governance self-action');
console.log(`Current protocol wire: ${vectors.length} exact layouts, atomic amounts, wrong-role/source/trailing/truncation, ${refusedPauses.length} guardian pause and 4 guardian change refusals passed.`);
