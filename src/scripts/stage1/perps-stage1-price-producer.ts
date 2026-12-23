/* Produces the platform's real-pool price captures (services/platform/test/fixtures/dex-pool-stage1.json).
 *
 * A DLMM pool of the contracts checkout, created by its own factory in the checkout's @ton/sandbox emulator and left
 * for 7,200 s so its three windows are covered. The pool account, the two token roots and the pool's own getter
 * answers (get_pool_info, oracle_evidence(0)) are original; block identities are the sandbox's.
 *
 *   TONSWAP_TOLK_DIR=/path/to/tonswap_tolk tsx src/scripts/stage1/perps-stage1-price-producer.ts [output.json]
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TOLK = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../../tonswap_tolk'));
const tolk = (path: string) => require(join(TOLK, path));
const core = tolk('node_modules/@ton/core'), raw = (a: any): string => a.toRawString();
const { createPerpsWorld } = tolk('tests/fixtures/perpsFresh');

async function capture(fee: 'default' | 'x6') {
  const w = await createPerpsWorld(fee, false, true), pool = w.realPool.address;
  w.chain.now += 7200;
  const item = (v: any): unknown => v.type === 'int' ? ['num', v.value.toString()] : [v.type, { bytes: v.cell.toBoc().toString('base64') }];
  const getter = async (method: string, args: any[] = []) => { const r = await w.chain.runGetMethod(pool, method, args); return { method, exitCode: r.exitCode, stack: r.stack.map(item) }; };
  const shard = async (address: any) => (await w.chain.getContract(address)).account;
  const state = (await shard(pool)).account.storage.state;
  if (state.type !== 'active') throw Error('The pool is not active');
  const rootAccounts = await Promise.all([w.hub.address, w.x.address].map(async address => ({ address: raw(address),
    shardAccountBoc: core.beginCell().store(core.storeShardAccount(await shard(address))).endCell().toBoc().toString('base64') })));
  return { name: fee, head: { seqno: 151, utime: w.chain.now, rootHashHex: '01'.repeat(28) + '00000097' }, pool: raw(pool),
    poolAccount: { state: 'active', balance: (await shard(pool)).account.storage.balance.coins.toString(), codeBoc: state.state.code.toBoc().toString('base64'), dataBoc: state.state.data.toBoc().toString('base64') },
    getters: [await getter('get_pool_info'), await getter('oracle_evidence', [{ type: 'int', value: 0n }])], rootAccounts };
}
async function main() {
  const out = resolve(process.argv[2] ?? join(__dirname, '../../../services/platform/test/fixtures/dex-pool-stage1.json'));
  const contractsCommit = execFileSync('git', ['-C', TOLK, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const cases = [await capture('default'), await capture('x6')];
  writeFileSync(out, JSON.stringify({ schema: 'tonswap-dex-pool-stage1-v1', contractsCommit,
    scope: 'Original pool, token-root and getter cells from the contracts checkout\'s @ton/sandbox emulator at the named commit. Block identities are the sandbox\'s and are test-only.', cases }, null, 1) + '\n');
  console.log(`${out}: ${cases.length} pools at contracts ${contractsCommit}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
