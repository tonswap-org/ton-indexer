import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { verifyLaunchpadTransaction, currentLaunchpadBindingFromManifest } from '../../ledger/currentLaunchpadProof';
import { readCurrentDlmmPool } from '../../ledger/currentDlmmState';
import type { RuntimeReleaseManifest } from '../../config/runtimeManifest';
import type { OrderTransactionEvidence } from '../../orders/evidence';

export function automaticSeedFixture() {
  const original=brotliDecompressSync(readFileSync(join(__dirname,'../fixtures/current-launchpad-lp-v2/ordinary.json.br')));
  assert.equal(createHash('sha256').update(original).digest('hex'),'715aa635015cbdc6d860a781376d722f76736045a08c1bbe62c26ceab2dd9a29');
  const snapshot=JSON.parse(original.toString()) as {schema:string;accounts:Record<string,string>;records:OrderTransactionEvidence[]};
  assert.equal(snapshot.schema,'tonswap.native-lp-seed.v1');
  const a=snapshot.accounts,ev=snapshot.records,txs=ev.map(verifyLaunchpadTransaction);
  const state=(address:string)=>{
   for(const tx of txs)if(tx.account===address&&tx.after.account?.storage.state.type==='active'){const s=tx.after.account.storage.state.state;return{code:s.code!,data:s.data!};}
   throw Error('Missing original account '+address);
  };
  const code=(address:string)=>state(address).code.hash().toString('hex');
  const pins=JSON.parse(readFileSync(join(__dirname,'../fixtures/current-launchpad-lp-v2/build.json'),'utf8')) as {buildHash:string;templates:Record<string,string>};
  assert(pins.templates.JettonOwedAccount,'the release pool keeps its debts in JettonOwedAccount accounts');
  const pool=readCurrentDlmmPool(state(a.pool).data,a.pool,true);
  const release={schema:'tonswap-release-v2',contracts:Object.fromEntries(Object.entries({SaleFactory:a.saleFactory,T3Hub:a.t3,Governance:a.governance,FeeRouter:a.relay,GasVault:a.vault,Treasury:a.treasury,DlmmPoolFactory:pool.factory}).map(([role,address])=>[role,{address,codeHash:code(address)}])),
   templates:pins.templates,tokens:[{symbol:'T3',root:a.t3,decimals:9,masterCodeHash:code(a.t3),walletCodeHash:pins.templates.T3Wallet},{symbol:'project',root:a.project,decimals:9,masterCodeHash:code(a.project),walletCodeHash:pins.templates.JettonV21Wallet}],spotMarkets:[]} as unknown as RuntimeReleaseManifest;
  const b=currentLaunchpadBindingFromManifest(release);
  return { a, ev, txs, b };
}
