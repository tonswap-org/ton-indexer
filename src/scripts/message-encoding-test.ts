import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary, loadMessage, storeCommonMessageInfo, storeMessage, storeStateInit, storeTransaction,
  type CommonMessageInfoInternal, type Message, type StateInit } from '@ton/core';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';
import { verifySpotMessageLink, type CurrentT3Transaction } from '../ledger/currentDlmmPhysical';
import { linked, receives, type CurrentLaunchpadTransaction } from '../ledger/currentLaunchpadProof';
import { currentPerpsMessageLink } from '../ledger/currentPerpsProof';
import { bodyCell, NOTIFY, tokenWire } from '../ledger/wire';
import { decodeJettonNotification } from '../utils/txClassifier';

// A contract chooses where a message body and a StateInit sit: the Tolk compiler's createMessage
// puts a body inline when it fits (the release T3 wallet's burn: op + one reference, inline), other
// code puts it in a reference, and the action phase moves a part into a reference when the rewritten
// header no longer fits. @ton/core's storeMessage chooses inline whenever it fits, so a message whose
// sender chose a reference does not round-trip through loadMessage/storeMessage. Every reader must
// give the same answer for every legal placement. All cells below are built here; no recording.
const sender = Address.parse(`0:${'1'.repeat(64)}`), receiver = Address.parse(`0:${'2'.repeat(64)}`);
const info = (createdLt: bigint, src = sender, dest = receiver): CommonMessageInfoInternal => ({ type: 'internal', ihrDisabled: true, bounce: true, bounced: false,
  src, dest, value: { coins: 1_000_000_000n }, ihrFee: 0n, forwardFee: 1_000_000n, createdLt, createdAt: 1_800_000_000 });
/** One message with an explicit placement for the StateInit and the body. */
function encode(m: Message, initRef: boolean, bodyRef: boolean): Cell {
  const b = beginCell().store(storeCommonMessageInfo(m.info));
  if (m.init) {
    b.storeBit(true);
    if (initRef) b.storeBit(true).storeRef(beginCell().store(storeStateInit(m.init)).endCell());
    else b.storeBit(false).store(storeStateInit(m.init));
  } else b.storeBit(false);
  if (bodyRef) b.storeBit(true).storeRef(m.body); else b.storeBit(false).storeSlice(m.body.beginParse());
  return b.endCell();
}
const attempt = beginCell().storeUint(7, 64).storeUint(41, 64).storeUint(0, 64).storeRef(beginCell().storeUint(9, 32)).endCell();
// The release T3 wallet's T3_WALLET_BURN body: 32-bit op and the attempt reference.
const burn: Message = { info: info(1001n), init: null, body: beginCell().storeUint(0x5433424e, 32).storeRef(attempt).endCell() };
const init: StateInit = { code: beginCell().storeUint(0xc0de, 16).endCell(), data: beginCell().storeUint(0xda7a, 16).endCell() };
// A child initialization: StateInit (two references) and a body with one reference.
const deploy: Message = { info: info(1002n), init, body: beginCell().storeUint(0x4f494e49, 32).storeUint(5, 64).storeRef(attempt).endCell() };
const placements = (m: Message) => (m.init ? [[false, false], [false, true], [true, false], [true, true]] : [[false, false], [false, true]])
  .map(([initRef, bodyRef]) => ({ name: `${m.init ? `init ${initRef ? 'ref' : 'inline'}, ` : ''}body ${bodyRef ? 'ref' : 'inline'}`, cell: encode(m, initRef, bodyRef) }));
function check(name: string, run: () => void) { run(); console.log('PASS', name); }
// The minimum of a verified transaction the message-link checks read.
const node = (lt: bigint, incoming: Cell | null, outgoing: Cell[]) => {
  const out = Dictionary.empty(Dictionary.Keys.Uint(15), Dictionary.Values.Cell());
  outgoing.forEach((cell, index) => out.set(index, cell));
  return { account: '', hash: lt.toString(16), tx: { lt }, incoming, outgoing: out } as unknown;
};

for (const m of [burn, deploy]) {
  const encodings = placements(m), label = m.init ? 'initialization' : 'T3 burn';
  check(`${label}: every placement is a distinct legal cell, and storeMessage does not reproduce every one`, () => {
    assert.equal(new Set(encodings.map(e => e.cell.hash().toString('hex'))).size, encodings.length);
    const roundTrip = encodings.filter(e => beginCell().store(storeMessage(loadMessage(e.cell.beginParse()))).endCell().equals(e.cell));
    assert.ok(roundTrip.length < encodings.length, 'a reader that compares with a re-serialisation would refuse a valid message');
  });
  check(`${label}: loadMessage gives the same body and StateInit for every placement`, () => {
    for (const e of encodings) {
      const parsed = loadMessage(e.cell.beginParse());
      assert.ok(parsed.body.equals(m.body), e.name);
      assert.equal(!!parsed.init, !!m.init, e.name);
      if (m.init) assert.ok(beginCell().store(storeStateInit(parsed.init!)).endCell().equals(beginCell().store(storeStateInit(m.init)).endCell()), e.name);
    }
  });
  check(`${label}: canonicalPhysicalMessage is one value for every placement and differs for another message`, () => {
    const canonical = encodings.map(e => canonicalPhysicalMessage(e.cell).hash().toString('hex'));
    assert.equal(new Set(canonical).size, 1);
    const other = encode({ ...m, info: info((m.info as CommonMessageInfoInternal).createdLt + 1n) }, false, true);
    assert.notEqual(canonicalPhysicalMessage(other).hash().toString('hex'), canonical[0]);
  });
  for (const e of encodings) {
    check(`${label} (${e.name}): the emitting and the consuming transaction are linked by every link check`, () => {
      // On chain the consumer's in_msg is the very cell the sender's out_msgs holds.
      const a = node(10n, null, [encode({ ...m, info: info(999n) }, false, true), e.cell]), b = node(20n, e.cell, []);
      const unrelated = node(20n, encode({ ...m, info: info(998n) }, false, false), []);
      assert.equal(verifySpotMessageLink(a as CurrentT3Transaction, b as CurrentT3Transaction), true);
      assert.equal(verifySpotMessageLink(a as CurrentT3Transaction, unrelated as CurrentT3Transaction), false);
      assert.equal(currentPerpsMessageLink(a as CurrentT3Transaction, b as CurrentT3Transaction), true);
      assert.equal(currentPerpsMessageLink(a as CurrentT3Transaction, unrelated as CurrentT3Transaction), false);
      assert.equal(linked(a as CurrentLaunchpadTransaction, b as CurrentLaunchpadTransaction), true);
      assert.equal(linked(a as CurrentLaunchpadTransaction, unrelated as CurrentLaunchpadTransaction), false);
      // `receives` selects one parsed outgoing message; the parse of a reference body re-serialises inline.
      assert.equal(receives(a as CurrentLaunchpadTransaction, loadMessage(e.cell.beginParse()), b as CurrentLaunchpadTransaction), true);
      assert.equal(receives(a as CurrentLaunchpadTransaction, loadMessage(e.cell.beginParse()), unrelated as CurrentLaunchpadTransaction), false);
    });
    check(`${label} (${e.name}): an original transaction keeps the exact body of its input and output messages`, () => {
      const outgoing = encode({ info: info(1003n, receiver, sender), init: null, body: m.body }, false, true);
      const messages = beginCell().storeMaybeRef(e.cell)
        .storeDict(Dictionary.empty(Dictionary.Keys.Uint(15), Dictionary.Values.Cell()).set(0, outgoing)).endCell();
      const template = beginCell().store(storeTransaction({ address: BigInt(`0x${receiver.hash.toString('hex')}`), lt: 2000n, prevTransactionHash: 0n,
        prevTransactionLt: 0n, now: 1_800_000_001, outMessagesCount: 1, oldStatus: 'active', endStatus: 'active',
        inMessage: null, outMessages: Dictionary.empty(), totalFees: { coins: 1n }, stateUpdate: { oldHash: Buffer.alloc(32), newHash: Buffer.alloc(32) },
        description: { type: 'storage', storagePhase: { storageFeesCollected: 0n, statusChange: 'unchanged' } } } as never)).endCell();
      // Keep the transaction's own fields; carry the placement under test as the original message cells.
      const transaction = beginCell().storeBits(template.bits).storeRef(messages).storeRef(template.refs[1]).storeRef(template.refs[2]).endCell();
      const raw = decodeOriginalTransaction(transaction, receiver);
      assert.ok(bodyCell(raw.inMessage)!.equals(m.body));
      assert.ok(bodyCell(raw.outMessages[0])!.equals(m.body));
    });
  }
}

check('a T3 transfer notification keeps the original forward payload in either branch and both decoders read it', () => {
  // The T3 wallet copies the original Either tag and payload into its transfer_notification.
  const payload = beginCell().storeUint(0x4f50454e, 32).storeUint(77, 64).endCell();
  for (const right of [false, true]) {
    const either = right ? beginCell().storeBit(true).storeRef(payload) : beginCell().storeBit(false).storeSlice(payload.beginParse());
    const body = beginCell().storeUint(NOTIFY, 32).storeUint(91, 64).storeCoins(5n).storeAddress(sender).storeBuilder(either).endCell();
    const wire = tokenWire({ source: sender.toString(), destination: receiver.toString(), createdLt: '1', body: body.toBoc().toString('base64') });
    assert.ok(wire && wire.forward.equals(payload), `tokenWire ${right ? 'right' : 'left'}`);
    const notice = decodeJettonNotification(body.toBoc().toString('base64'));
    assert.ok(notice && notice.forwardPayload.equals(payload) && notice.forwardOp === 0x4f50454e, `classifier ${right ? 'right' : 'left'}`);
  }
});
