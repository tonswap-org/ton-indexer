import { Cell, type Message } from '@ton/core';
import { decodeLaunchVesting, LAUNCH_OP } from './currentLaunchpadState';
import { either, launchpadChild, linked, maybe, need, physicalTransfer, raw, receives, tokenTransfer,
  type CurrentLaunchpadBinding, type CurrentLaunchpadTransaction as Tx, type LaunchpadToken } from './currentLaunchpadProof';

function intake(tx: Tx, binding: CurrentLaunchpadBinding) {
  const before = decodeLaunchVesting(launchpadChild(tx, binding)), after = decodeLaunchVesting(launchpadChild(tx, binding, true));
  const m = tx.tx.inMessage, owner = raw(before.identity.creator), wallet = raw(before.slots.get(0)?.wallet);
  need(tx.succeeded && m?.info.type === 'internal' && !m.info.bounced && raw(m.info.src) === owner && wallet);
  const body = m.body.beginParse(); need(body.loadUint(32) === LAUNCH_OP.VEST_SYNC); body.loadUintBig(64);
  const amount = body.loadCoins(); body.endParse();
  const attempt = after.sweeps;
  need(attempt?.pending && attempt.seq === (before.sweeps?.seq ?? 0n) + 1n && attempt.limit === amount && attempt.credits === 0n
    && attempt.base === before.deposited - before.claimed - before.returned && before.deposited === after.deposited
    && before.claimed === after.claimed && before.returned === after.returned);
  const commands = tx.tx.outMessages.values().filter(m => m.info.type === 'internal');
  need(commands.length === 1);
  const probe = commands[0]; need(probe.info.type === 'internal' && !probe.info.bounced && raw(probe.info.dest) === wallet);
  const request = tokenTransfer(probe.body);
  need(request.queryId === attempt.seq && request.amount === attempt.amount && request.owner === tx.account
    && request.response === owner && !request.custom && request.forward > 0n && request.payload.equals(Cell.EMPTY));
  return { before, attempt, probe, wallet };
}

/** Match the original transfer body and send identity carried by a rich wallet bounce. */
export function originalLaunchpadBounce(tx: Tx, command: Message) {
  const m = tx.tx.inMessage;
  if (!tx.succeeded || command.info.type !== 'internal' || m?.info.type !== 'internal' || !m.info.bounced
    || !m.info.src.equals(command.info.dest) || !m.info.dest.equals(command.info.src) || m.body.isExotic) return false;
  const s = m.body.beginParse();
  if (s.loadUint(32) !== 0xfffffffe || !s.loadRef().equals(command.body)) return false;
  const info = s.loadRef().beginParse();
  info.loadCoins(); if (info.loadBit()) info.loadRef();
  const lt = info.loadUintBig(64), time = info.loadUint(32); info.endParse();
  s.loadUint(8); s.loadInt(32); if (s.loadBit()) { s.loadUint(32); s.loadUint(32); } s.endParse();
  return lt === command.info.createdLt && time === command.info.createdAt;
}

export function verifyVestingCount(first: Tx, binding: CurrentLaunchpadBinding, token: LaunchpadToken, txs: Tx[]) {
  const { attempt, probe, wallet } = intake(first, binding);
  const vault = first.account;
  const terminal = (outcome: 'delivered' | 'superseded' | 'bounced' | 'accepted', counted = 0n, evidence: string[] = []) =>
    ({ outcome, counted, evidence });
  // Replacement is independent of the obsolete wallet's response and may even
  // arrive before it. Only the next successful intake of this pending sequence qualifies.
  for (const tx of txs) {
    const body = tx.tx.inMessage?.body;
    if (tx.account !== vault || tx.tx.lt <= first.tx.lt || !body || body.isExotic || body.bits.length < 32
      || body.beginParse().preloadUint(32) !== LAUNCH_OP.VEST_SYNC) continue;
    const next = maybe(() => intake(tx, binding));
    if (next?.before.sweeps?.pending && next.before.sweeps.seq === attempt.seq && next.before.sweeps.amount === attempt.amount)
      return terminal('superseded', 0n, [tx.hash]);
  }
  const source = txs.find(tx => tx.account === wallet && receives(first, probe, tx));
  if (!source) return terminal('accepted');
  const cash = physicalTransfer(source, token, vault, binding, txs);
  const credit = cash && txs.find(tx => tx.hash === cash.creditTransaction);
  for (const tx of txs) {
    if (tx.account !== vault || !tx.succeeded) continue;
    const bounced = linked(source, tx) && maybe(() => originalLaunchpadBounce(tx, probe)) === true;
    if (!bounced) {
      if (!credit || !linked(credit, tx) || cash?.targetWallet !== wallet) continue;
      const m = tx.tx.inMessage;
      if (m?.info.type !== 'internal' || m.info.bounced || raw(m.info.src) !== wallet) continue;
      const n = m.body.beginParse();
      if (n.remainingBits < 32 || n.loadUint(32) !== 0x7362d09c) continue;
      need(n.loadUintBig(64) === attempt.seq && n.loadCoins() === attempt.amount && raw(n.loadAddress()) === vault && either(n).equals(Cell.EMPTY));
    }
    const a = decodeLaunchVesting(launchpadChild(tx, binding)), z = decodeLaunchVesting(launchpadChild(tx, binding, true));
    const p = a.sweeps, cleared = z.sweeps;
    // An obsolete reply is inert, even when its replacement boundary is unavailable.
    if (!p?.pending || p.seq !== attempt.seq) continue;
    need(p.amount === attempt.amount && p.base === attempt.base && p.limit === attempt.limit && cleared && !cleared.pending
      && cleared.seq === p.seq && cleared.allowance === (bounced ? p.limit : 0n) && z.claimed === a.claimed && z.returned === a.returned);
    const counted = bounced ? 0n : p.limit - p.credits;
    need(z.deposited - a.deposited === counted);
    return terminal(bounced ? 'bounced' : 'delivered', counted);
  }
  return terminal('accepted');
}
