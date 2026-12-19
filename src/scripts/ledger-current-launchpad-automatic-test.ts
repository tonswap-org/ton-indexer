import assert from 'node:assert/strict';
import { launchpadChild } from '../ledger/currentLaunchpadProof';
import { decodeCurrentLaunchpadOperations } from '../ledger/currentLaunchpad';
import { LP_SEED_REPLY, readSeedPreview } from '../ledger/currentLaunchpadSeed';
import { decodeLaunchLp } from '../ledger/currentLaunchpadState';
import { automaticSeedFixture } from './support/currentLaunchpadAutomaticFixture';

const { a, ev, txs, b } = automaticSeedFixture();
const ops=decodeCurrentLaunchpadOperations(a.beneficiary,b,ev).map(r=>r.economics).filter(row=>row.kind==='lp-seed-automatic');
console.log('Observed canonical automatic operations',ops.map(o=>[o.outcome,o.lpSeed?.side,o.issues,o.lpShares.length]));
assert.equal(ops.length,2);assert(ops.every(o=>o.outcome==='delivered'&&o.lpShares.length===1&&o.lpShares[0].owner===a.lp&&o.lpSeed?.beneficiary===a.beneficiary&&o.lpSeed.unlockAt>0));
assert.deepEqual(ops.map(o=>o.lpSeed!.side).sort(),[0,1]);
assert.equal(ops.flatMap(o=>o.lpShares).reduce((sum,p)=>sum+BigInt(p.deltaRaw),0n),182849633203225304148214748720n);
assert(ops.every(o=>Object.keys(o.paidIn).length===0&&Object.keys(o.paidOut).length===0&&o.cash.every(c=>c.from===a.lp&&c.to===a.pool)));
const withoutAck=ev.filter((_,i)=>{const msg=txs[i].tx.inMessage;return !(txs[i].account===a.lp&&msg&&msg.body.bits.length>=32&&msg.body.beginParse().preloadUint(32)===0x4c514f33);});
const partial=decodeCurrentLaunchpadOperations(a.beneficiary,b,withoutAck).map(r=>r.economics).filter(row=>row.kind==='lp-seed-automatic');
assert.equal(partial.length,2);assert(partial.every(o=>o.outcome!=='delivered'));
const unrelated=decodeCurrentLaunchpadOperations(a.treasury,b,ev).filter(o=>o.economics.kind==='lp-seed-automatic');assert.equal(unrelated.length,0);

const refused=txs.filter(t=>{
  const m=t.tx.inMessage;return t.account===a.lp&&t.succeeded&&m&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===LP_SEED_REPLY&&!readSeedPreview(m.body,LP_SEED_REPLY).allowed;
});
assert.equal(refused.length,1);
const at=refused[0];
assert.equal(decodeLaunchLp(launchpadChild(at,b)).automation!.fund,decodeLaunchLp(launchpadChild(at,b,true)).automation!.fund);
assert(!at.tx.outMessages.values().some(m=>m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===0x0f8a7ea5));
const lostRelay=ev.filter((_,i)=>txs[i].account!==a.relay);
const unlinked=decodeCurrentLaunchpadOperations(a.beneficiary,b,lostRelay).map(r=>r.economics).filter(row=>row.kind==='lp-seed-automatic');
assert.equal(unlinked.length,2);assert(unlinked.every(row=>row.outcome==='unresolved'&&row.lpShares.length===0));
const withdrawal=txs.find(t=>{const m=t.tx.inMessage;return t.account===a.lp&&t.succeeded&&m&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===0x4c56524c;});
assert(withdrawal?.tx.inMessage?.info.type==='internal');
const sponsor=withdrawal.tx.inMessage.info.src.toRawString();assert.notEqual(sponsor,a.beneficiary);
const releaseOp=decodeCurrentLaunchpadOperations(sponsor,b,ev).map(r=>r.economics).find(row=>row.kind==='lp-release'&&row.outcome==='delivered');
assert(releaseOp);assert(releaseOp.lpShares.every(s=>s.owner===a.lp&&s.afterRaw==='0'));
assert(releaseOp.cash.length>0&&releaseOp.cash.every(c=>c.to===a.beneficiary));assert.deepEqual(releaseOp.paidOut,{});
console.log('Authenticated two ordinary seed receipts, a refused preview, both missing-acknowledgement cases and fixed-beneficiary withdrawal.');
