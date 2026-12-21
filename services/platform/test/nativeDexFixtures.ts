import { Cell, loadShardAccount } from '@ton/core';
import { readFileSync } from 'node:fs';
import { currentNativeDexManifest, signDexManifest } from './dexFixtures.js';
import { parseDexReleaseManifest } from '../src/dexPrices.js';

type PoolCapture = { name: string; head: { seqno: number; utime: number; rootHashHex: string }; pool: string;
  poolAccount: { state: string; balance: string; codeBoc: string; dataBoc: string }; getters: { method: string; exitCode: number; stack: any[] }[];
  rootAccounts: { address: string; shardAccountBoc: string }[] };
/** Original pool, token-root and getter cells of the frozen stage-1 contracts (dex-pool-stage1.json, written by the
 * indexer's src/scripts/stage1/perps-stage1-price-producer.ts); the HTTP envelope and release identity are synthetic. */
export function* nativeDexFixtures() {
  const captured = JSON.parse(readFileSync(new URL('./fixtures/dex-pool-stage1.json', import.meta.url), 'utf8')) as { scope: string; contractsCommit: string; cases: PoolCapture[] };
  for (const capture of captured.cases) {
    const file = capture.name, state = capture.getters[0]!.stack;
    const slice = Cell.fromBase64(state[0][1].bytes).beginParse();
    const xMaster = slice.loadAddress().toRawString(), binSpacing = slice.loadUint(16), feePips = slice.loadUint(32), xDecimals = slice.loadUint(8);
    const walletGasX = slice.loadUint(32), walletGramX = slice.loadCoins().toString(), budget = slice.loadRef().beginParse(); slice.endParse();
    const walletBudgetX = { senderGas: budget.loadUint(32), walletBounceGas: budget.loadUint(32), burnWalletGas: budget.loadUint(32), smallPayloadCells: budget.loadUint(16),
      largeWalletGas: budget.loadUint(32), largeSenderGas: budget.loadUint(32), rentSeconds: budget.loadUint(32), rentBits: budget.loadUint(32), rentCells: budget.loadUint(16),
      initBits: budget.loadUint(32), initCells: budget.loadUint(16), initCopies: budget.loadUint(8), transferBits: budget.loadUint(16), transferCells: budget.loadUint(8),
      transferCopies: budget.loadUint(8), creditProtection: budget.loadBit() }; budget.endParse();
    const peer = (index: number) => Cell.fromBase64(state[index][1].bytes).beginParse().loadAddress().toRawString();
    const account = (address: string) => {
      const row = capture.rootAccounts.find(row => row.address === address);
      if (!row) throw new Error('Native original root account missing');
      const decoded = loadShardAccount(Cell.fromBase64(row.shardAccountBoc).beginParse()).account!;
      if (decoded.storage.state.type !== 'active' || !decoded.storage.state.state.code || !decoded.storage.state.state.data) throw new Error('Native root is not active');
      return { kind:'account', address, account_state:'active', balance_raw:decoded.storage.balance.coins.toString(),
        // The indexer's code: 'hash' answer: the representation hash of the proven code root.
        code_hash:decoded.storage.state.state.code.hash().toString('hex'), data_boc:decoded.storage.state.state.data.toBoc().toString('base64') };
    };
    const pool = capture.pool, t3Root = peer(4), t3 = account(t3Root), x = account(xMaster);
    const manifest = currentNativeDexManifest();
    // The captured sandbox pool has no Treasury seed lock. Its synthetic release
    // uses the ordinary KUSD market profile, whose flags match the original getter.
    const symbol = 'KUSD';
    for (const [role,address] of [['T3Hub',t3Root],[symbol,xMaster],['DlmmPoolFactory',peer(1)],['FeeRouter',peer(2)],['Treasury',peer(3)]]) manifest.contracts[role!].address=address;
    manifest.contracts.T3Hub.codeHash=t3.code_hash;
    // The manifest text is from an earlier contracts build: the pool template is the captured pool's own code.
    manifest.templates.DlmmPool=Cell.fromBase64(capture.poolAccount.codeBoc).hash().toString('hex');
    manifest.contracts[symbol].codeHash=x.code_hash;
    manifest.tokens=[{symbol:'T3',root:t3Root,decimals:9,masterCodeHash:manifest.contracts.T3Hub.codeHash,walletCodeHash:manifest.templates.T3Wallet},
      {symbol,root:xMaster,decimals:xDecimals,masterCodeHash:manifest.contracts[symbol].codeHash,walletCodeHash:manifest.templates.JettonV21Wallet}];
    manifest.spotMarkets=[{symbol,pool,binSpacing,feePips,xDecimals,walletGasX,walletGramX,walletBudgetX}]; manifest.perpsMarkets=[];manifest.options=[];
    const signed=signDexManifest(manifest), release=parseDexReleaseManifest(signed), original=capture.poolAccount, head=capture.head;
    const response={network:'testnet',release:{releaseId:release.releaseId,manifestHash:release.manifestHash},
      readContext:{source:'lite',queriedAt:head.utime*1000+1000,head:{...head,workchain:-1,shard:'-9223372036854775808',fileHashHex:'2'.repeat(64)}},
      // Synthetic envelope: the sandbox pool shares the head's time, as the indexer's shard anchor would report it.
      results:[t3,x,{kind:'account',address:pool,account_state:original.state,balance_raw:original.balance,code_hash:Cell.fromBase64(original.codeBoc).hash().toString('hex'),data_boc:original.dataBoc,
        shard_block:{workchain:0,shard:'-9223372036854775808',seqno:head.seqno,rootHashHex:'3'.repeat(64),fileHashHex:'4'.repeat(64)},shard_utime:head.utime},
        ...capture.getters.map(result=>({kind:'getter',address:pool,exit_code:result.exitCode,stack:result.stack,gas_used:null}))]};
    yield { file, manifest:signed, release, response, now:head.utime*1000+1000, assetId:xMaster,
      provenance:{scope:captured.scope,contractsCommit:captured.contractsCommit,originalPoolSnapshot:capture,rootAccounts:capture.rootAccounts} };
  }
}
