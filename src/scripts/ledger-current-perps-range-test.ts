import assert from 'node:assert/strict';
import { perpsStage1Adapter, perpsStage1Fixture } from './support/perpsStage1Fixture';
import { currentPerpsProjectionFixture } from './support/currentPerpsFixture';
import { collectCurrentPerpsRange } from '../ledger/currentPerpsRange';
import { capturePerpsRangeChain, PerpsRangeService } from '../ledger/perpsRange';
import { PGlite } from '@electric-sql/pglite';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { boundaryState } from '../runtime/physicalEvidence';
import { canonicalLedgerHash } from '../ledger/normalize';
import type { ChainSource } from '../data/dataSource';
async function main(){
 let checks=0;
 // Stage-1 sandbox captures (support/perpsStage1Fixture.ts): an open completed by a third party, an order voided with
 // its charge, and a pending increase a liquidation sweep left owed. Recapture at the contract freeze.
 for(const[name,label,status]of[['lifecycle','open','confirmed'],['void','open','confirmed'],['sweep','increase','incomplete']] as const){
  const s=perpsStage1Fixture().cases.find(c=>c.name===name)!,file=`${name}/${label}`,c={request:s.request(label),transactions:s.rows};
  const binding=s.binding,input=currentPerpsProjectionFixture({...c,binding}),adapter=perpsStage1Adapter(s);
  const source:ChainSource={...adapter.source,
   getAccountState:async(account,options)=>{if(account===adapter.control.missingAccount)throw Error('fixture account unavailable');return adapter.source.getAccountState(account,options);},
   getTransactions:async(account,limit,lt,hash)=>{const rows=[...(input.chains.get(account)?.transactions??[])].reverse(),index=rows.findIndex(row=>row.lt===lt&&canonicalLedgerHash(row.hash)===canonicalLedgerHash(hash!));assert(index>=0,'native inclusive transaction cursor');return rows.slice(index,index+limit);},
  };
  // This is explicitly a sandbox publication clock, one second after the
  // original native execution. The original transaction clocks stay unchanged.
  adapter.head.utime++;const bounds={fromUtime:Math.floor(c.request.createdAt/1000)-1,toUtime:adapter.head.utime};
  const collect=()=>{const budget={pages:128,deadline:Date.now()+120000};return collectCurrentPerpsRange({network:'localnet',owner:c.request.owner,generation:'native-test',source,head:adapter.head,binding,bounds,opcodes:input.opcodes,stateAt:input.stateAt,capture:(a,s,b)=>capturePerpsRangeChain(source,a,s,b,budget)});};
  const result=await collect(),event=result.projection.events.find(e=>e.settlement?.currentPerps?.dispatch.hash===c.request.dispatch.hash);
  assert(event,`${file}: bounded current Perps request`);assert.equal(event.settlement!.status,status,`${file}: ${event.issues}`);assert(result.chains.every(c=>!c.historyComplete&&c.verifiedRange?.fromUtime===bounds.fromUtime));assert.deepEqual(result.oraclePools,[...binding.perps.markets.values()].map(a=>a.toRawString()));assert(result.protocolPeers.includes(c.request.riskVault));checks++;
  if(file==='lifecycle/open'){
   const db = new PGlite();
   const pool: LedgerSqlPool = { query: async (sql, params) => !params && sql.includes(';')
     ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params), connect: async () => pool, end: () => db.close() };
   let archiveReads = 0;
   const pinnedSource = { ...source, getAccountStateAtSeqno: async (_account: string, seqno: number) => {
     archiveReads++; assert(seqno <= adapter.head.seqno); throw Error('old archive unavailable');
   } };
   const store = new PostgresLedgerStore(pool), service = new PerpsRangeService('localnet', store, pinnedSource,
     input.opcodes, { currentPerpsBinding: binding });
   try {
    await service.stop(); await store.initialize();
    for(const tx of c.transactions) for(const boc of [tx.beforeShardAccountBoc, tx.afterShardAccountBoc]){
     const snapshot = boundaryState(tx.account, boc, 1);
     await pool.query('INSERT INTO ledger_account_states(network,account,lt,hash,snapshot) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING',
       ['localnet',tx.account,snapshot.state.lastTxLt,snapshot.state.lastTxHash,JSON.stringify(snapshot)]);
    }
    const readRange = async (fromUtime: number) => {
     const query = { ...bounds, fromUtime, scope: 'perps' as const };
     const requested = await service.page(c.request.owner, query);
     await service.collect(requested.coverage.generation!);
     return service.page(c.request.owner, query);
    };
    const inRange = await readRange(bounds.fromUtime);
    assert(inRange.events.some(e => e.settlement?.status === 'confirmed'));
    assert.equal(archiveReads, 0, 'valid cached boundaries avoid replay');
    await pool.query("UPDATE ledger_account_states SET snapshot=jsonb_set(snapshot,'{seqno}',to_jsonb($1::int))", [adapter.head.seqno+1]);
    const earlier = await readRange(bounds.fromUtime-1);
    assert(!earlier.events.some(e => e.settlement?.status === 'confirmed'), 'a range cannot confirm using future archive snapshots');
    assert(archiveReads > 0, 'the range retries the configured archive within its pinned head');
   } finally { await service.stop(); await pool.end(); }
  }
  adapter.control.missingAccount=c.request.riskVault;await assert.rejects(collect());checks++;
  console.log('Current Perps range',file,event.settlement!.status);
 }
 assert.equal(checks,6);console.log('Current Perps bounded range (stage 1 sandbox captures): original identity, two-step fill, physical payout, cached boundaries and unavailable-account checks passed.');
}
void main().catch(e=>{console.error(e);process.exitCode=1;});
