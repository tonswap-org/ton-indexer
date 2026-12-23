/*
 * Re-captures every native corpus the indexer, platform and web readers are tested against, from one contracts checkout:
 *
 *   npm run recapture -- <tonswap_tolk checkout> <tonswap_web checkout> [<new run directory>]
 *
 * 1. Capture build: current-capture-build-producer.ts builds every target in the contracts checkout and retains the
 *    build; it replaces fixtures/current-capture-build, and the manifest digest is re-pinned in every loader. With
 *    RECAPTURE_BUILD_HASH set, the run stops before anything is recorded unless the build's buildHash equals it (a
 *    different hash is a contract change nobody named). It also stops unless the captures would record the toolchain the
 *    capture verifier pins (Node, Tolk, @ton/sandbox: recapture/toolchain.ts), which packing requires.
 * 2. Producers: every web and contracts capture suite runs once against that build through producer-runner.py (or the
 *    contracts' own `npm run capture`, in two chains: the protocol producers and `orders`; governance, `hub`, `t3Recovery`,
 *    `t3SelfSend` and `routeRefund`), with the indexer collectors the holder, pool, Launchpad wallet-claim, Launchpad archive, TWAP,
 *    T3 wallet-claim, owed wallet-claim, spot and faucet corpora need in between; a suite that fails runs again from a clean directory.
 *    contract-layouts-native-test.ts --refresh (after packing, step 4) rewrites the storage cells the contracts' own code writes. The contracts
 *    checkout must contain the `t3Recovery` producer (tests/system/T3RecoveryCapture.spec.ts), the `t3SelfSend`
 *    producer (tests/system/T3SelfSendCapture.spec.ts) and the `routeRefund` producer (tests/dex/RouteRefundCapture.spec.ts).
 * 3. Localnet manifest: the release producer's in-process sandbox release (the owed suite's deployment-default/manifest.json)
 *    becomes fixtures/runtimeManifest.ts nativeLocalnetManifestText and the web's tests/fixtures/release-manifest.localnet.json
 *    as soon as that producer finishes, before any other web producer or collector of step 2 runs (the web worlds bind
 *    its code hashes; the collectors build their manifests on it).
 * 4. Packers rewrite each committed corpus from its run and re-pin the loaders (digests, test and case counts); packWeb.ts
 *    then rewrites the web's own native fixtures (tests/fixtures) from the same run and re-pins the web loaders.
 * 5. The consuming tests run (indexer, platform and web); the summary is <run>/tests.txt and the exit code is non-zero if
 *    any failed. Both checkouts are left with uncommitted changes to commit.
 *
 * Environment: RECAPTURE_JOBS (parallel producers, default 3), RECAPTURE_WRAP (a command prefix for every heavy step,
 * for example a load limiter), RECAPTURE_ATTEMPTS (runs of a failing suite, default 2), RECAPTURE_TIMEOUT_SCALE (default
 * 1; an integer up to 100 that multiplies every capture suite's own time limits, so a run finishes on a loaded machine:
 * contracts captures get `--timeout-scale=<N>`, recorded as their log's first line; producer-runner suites get
 * TONSWAP_CAPTURE_TIMEOUT_SCALE, recorded as `timeoutScale` in their completion receipt; both checkouts must support it),
 * RECAPTURE_CONTRACTS_MAX_LOAD (start
 * a contracts capture only below this one- and five-minute load average), RECAPTURE_RESUME=1 (continue an
 * interrupted run in its directory: producers, captures and collector exports that finished there are kept; the
 * commits and capture build must be unchanged), RECAPTURE_ONLY_TESTS=1 (skip 1-4 and only run the consuming tests),
 * RECAPTURE_RECOLLECT=1 (in a finished run directory: keep every producer's and contracts capture's recording as it is,
 * make every indexer collector export and getter probe again with this indexer checkout, then 3-5; for a change in the
 * indexer's collectors. The contracts commit and capture build must be the run's; the web checkout may have moved, and
 * the packed fixtures keep naming the web commit the producers ran from. A collector export a producer read
 * (holder-proof reads the holder collector's, faucet-proof the faucet direct-recovery collector's) stays as recorded; the export this checkout makes is written beside it as
 * <name>.recollected.json and the log says whether it differs, in which case that family needs a new run),
 * RECAPTURE_RERECORD=<producer>[,<producer>...] (a re-collection in which the named web producers record again from the
 * web checkout as it is now: for a change in those producers. run.json keeps the commit the other producers ran from and
 * names the commit of each re-recorded one under `rerecorded`; the packed fixtures name, per producer, the commit it
 * ran from. A re-recorded producer that reads a collector export reads the one this checkout makes),
 * RECAPTURE_SKIP_TESTS=1 (stop after 4; run the suites yourself).
 * The web checkout must be a sibling of this indexer checkout (web suites import ../ton-indexer and ../tonswap_tolk).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { packArchiveCorpus } from './packArchive';
import { packOptions, packPerps, packWalletTransfer } from './packCaptureProducer';
import { packCurrentT3 } from './packCurrentT3';
import { packMarketOriginals, packOrderBounceOriginals, packOrderOriginals, packPoolHistoryOriginals, packPoolOperations, packPoolRecoveryOriginals, packSpotOriginals } from './packDlmm';
import { packLaunchpadHolder, packLaunchpadLp, packLaunchpadNative, packLaunchpadRecovery } from './packLaunchpad';
import { packOrderExpired } from './packOrderExpired';
import { packOrderRecovery } from './packOrderRecovery';
import { packPoolFactory } from './packPoolFactory';
import { packGovernance, packProtocol, packRouteRefund } from './packProtocol';
import { twapFamilies, packWeb } from './packWeb';
import { FAUCET_COLLECTORS, FAUCET_WORLDS } from './packWebFaucet';
import { spotPhysical } from './packWebNative';
import { SCRIPTS, repin, repinArchiveLoader, repinCount, repinDigest, repinLiteral, repinTests } from './pins';
import { sha256 } from './pool';
import { assertCaptureToolchain, captureToolchain } from './toolchain';
import { RECAPTURE_RUN_ENV } from '../support/recordedPath';

const INDEXER = resolve(SCRIPTS, '../..'), FIXTURES = join(SCRIPTS, 'fixtures'), RUNNER = join(__dirname, 'producer-runner.py');
const [contractsArg, webArg, runArg] = process.argv.slice(2);
assert(contractsArg && webArg, 'usage: npm run recapture -- <tonswap_tolk checkout> <tonswap_web checkout> [<new run directory>]');
const contracts = realpathSync(contractsArg), web = realpathSync(webArg);
assert.equal(realpathSync(join(web, '..', 'ton-indexer')), realpathSync(INDEXER), 'the web checkout must sit next to this indexer checkout');
assert.equal(realpathSync(join(web, '..', 'tonswap_tolk')), contracts, 'the contracts checkout must sit next to the web checkout');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = resolve(runArg ?? join(INDEXER, '.local/recapture', stamp));
// Every record a step writes names its files under <run> (this directory) and the checkouts (support/recordedPath.ts).
process.env[RECAPTURE_RUN_ENV] = root;
const jobs = Number(process.env.RECAPTURE_JOBS ?? 3), wrap = (process.env.RECAPTURE_WRAP ?? '').split(' ').filter(Boolean);
const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
// Vitest changes its output when it detects a coding agent (its minimal reporter drops the summary the web producers'
// logs keep and the loaders match); the web and indexer steps run with the environment of a person's shell instead, and
// without colour codes, so the retained logs read the same whoever ran the re-capture. The contracts' own capture
// (`npm run capture`) keeps its PASS lines in an agent shell and runs with the caller's environment as it is
// (AGENT_ENV), so its receipts are produced the way a run from any shell produces them.
const AGENT_NAMES = ['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE', 'REPL_ID', 'GEMINI_CLI', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'OPENCODE', 'AUGMENT_AGENT',
  'GOOSE_PROVIDER', 'JUNIE_DATA', 'JUNIE_SHIM_PATH', 'COPILOT_AGENT', 'COPILOT_CLI', 'CURSOR_AGENT'];
const AGENT_ENV = Object.fromEntries(AGENT_NAMES.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
for (const name of [...AGENT_NAMES, 'FORCE_COLOR']) delete env[name];
env.NO_COLOR = '1';
const say = (line: string) => { console.log(`[recapture ${new Date().toISOString().slice(11, 19)}] ${line}`); };

/** Runs one command (wrapped), output to a log file; resolves with the exit code. */
function run(command: string[], cwd: string, log: string, extra: Record<string, string> = {}) {
  mkdirSync(dirname(log), { recursive: true });
  return new Promise<number>(done => {
    const out = require('node:fs').openSync(log, 'w'), argv = [...wrap, ...command];
    const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...env, ...extra }, stdio: ['ignore', out, out] });
    child.on('close', code => { require('node:fs').closeSync(out); done(code ?? 1); });
  });
}
async function must(name: string, command: string[], cwd: string, log: string, extra: Record<string, string> = {}) {
  const t = Date.now(), code = await run(command, cwd, log, extra);
  say(`${code === 0 ? 'ok  ' : 'FAIL'} ${name} (${Math.round((Date.now() - t) / 1000)} s, ${log})`);
  if (code !== 0) throw Error(`${name} failed with exit ${code}; see ${log}`);
}
const tsx = (script: string, ...args: string[]) => [join(INDEXER, 'node_modules/.bin/tsx'), join(SCRIPTS, script), ...args];

type Spec = { tests: string[]; env?: Record<string, string>; outputs?: string[]; inputs?: Record<string, string>; repo?: 'web' | 'contracts';
  command?: string[]; seeds?: string[]; patches?: unknown[]; lockSchema: string; receiptSchema: string; log: string };
/**
 * Every web vitest start. Vitest's default config loader writes and removes node_modules/.vite-temp/*.mjs on each start,
 * and a capture snapshots the web's node_modules, so parallel consumers would change a producer's inputs under it; the
 * runner loader writes nothing.
 */
const WEB_VITEST = ['node_modules/vitest/vitest.mjs', '--configLoader', 'runner'];
const vitest = (tests: string[], ...filter: string[]) => ['node', '--no-turbo-fast-api-calls', ...WEB_VITEST, 'run', ...tests,
  ...filter, '--maxWorkers=1', '--no-file-parallelism', '--testTimeout=3600000', '--hookTimeout=3600000'];
const runs = (name: string) => join(root, 'runs', name);

/** Every web/contracts producer suite, with the environment variable its capture hook reads. */
const SPECS: Record<string, Spec> = {
  spot: { tests: ['tests/wire/parity.spot.test.ts'], env: { TONSWAP_SPOT_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'current-spot-source-lock-v1', receiptSchema: 'current-spot-native-run-v1', log: 'native.log' },
  // The browser's signed-V5 direct swap: a V5R1 wallet signs the app-prepared T3 to USDT request in the release pool world,
  // and the testnet-named release it binds (the web's e2e spot-signed-v5 fixtures, packWebSpotSignedV5).
  'spot-signed-v5': { tests: ['tests/wire/currentSpotSignedV5.native.test.ts'], env: { TONSWAP_SPOT_SIGNED_V5_OUTPUT: 'captures' },
    lockSchema: 'current-spot-signed-v5-source-lock-v1', receiptSchema: 'current-spot-signed-v5-native-run-v1', log: 'native.log' },
  liquidity: { tests: ['tests/wire/parity.liquidity.test.ts'], env: { TONSWAP_POOL_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'current-pool-source-lock-v1', receiptSchema: 'current-pool-native-run-v1', log: 'native.log' },
  order: { tests: ['tests/wire/currentOrderLedger.native.test.ts'], env: { TONSWAP_ORDER_LEDGER_OUTPUT: 'captures' }, lockSchema: 'order-ledger-source-lock-v1', receiptSchema: 'order-ledger-native-run-v1', log: 'native.log' },
  // The market corpus prices T3 with the decimals a real deployment writes on chain (deploy/contracts.ts); the
  // contracts' T3 harness keeps off-chain metadata, so this producer variant swaps in on-chain metadata.
  market: { tests: ['tests/wire/currentOrderLedger.native.test.ts', 'tests/wire/parity.spot.test.ts'],
    env: { TONSWAP_ORDER_LEDGER_OUTPUT: 'captures', TONSWAP_SPOT_EVIDENCE_OUTPUT: 'captures' },
    patches: [
      { repo: 'contracts', file: 'simulations/t3/harness.ts', find: "import { discoverWalletsBody } from '../../wrappers/jettonSlots';\n",
        replace: "import { discoverWalletsBody } from '../../wrappers/jettonSlots';\nimport { jettonOnchainMetadata } from '../../wrappers/Jetton';\n" },
      { repo: 'contracts', file: 'simulations/t3/harness.ts', find: "metadata: beginCell().storeUint(1, 8).storeStringTail('https://example.invalid/t3').endCell(),",
        replace: "metadata: jettonOnchainMetadata({ name: 'TONSwap T3', symbol: 'T3', decimals: '9' })," }],
    lockSchema: 'current-market-source-lock-v1', receiptSchema: 'current-market-native-run-v1', log: 'native.log' },
  'order-delayed-init': { tests: ['tests/wire/currentOrderDelayedInit.native.test.ts'], env: { TONSWAP_ORDER_DELAYED_INIT_OUTPUT: 'captures' }, lockSchema: 'current-order-delayed-init-source-lock-v1', receiptSchema: 'current-order-delayed-init-native-run-v1', log: 'native.log' },
  'order-expired': { tests: ['tests/wire/currentOrderExpiredRecovery.native.test.ts'], env: { TONSWAP_ORDER_EXPIRED_RECOVERY_OUTPUT: 'captures' }, lockSchema: 'order-expired-recovery-source-lock-v1', receiptSchema: 'order-expired-recovery-native-run-v1', log: 'native.log' },
  'order-recovery': { tests: ['tests/wire/currentOrderLedgerRecovery.native.test.ts'], env: { TONSWAP_ORDER_LEDGER_RECOVERY_OUTPUT: 'captures' }, lockSchema: 'order-ledger-source-lock-v1', receiptSchema: 'order-ledger-native-run-v1', log: 'native.log' },
  // The web's TWAP settlement corpora (tests/fixtures/fresh-order/{physical,permissionless,recovery-gaps,record-refund-recovery-native,
  // record-firstleg-recovery-native,record-pool-claim-native,record-pool-deferred-native}.json).
  'order-physical': { tests: ['tests/wire/nativeTwapPhysical.native.test.ts'], env: { TONSWAP_ORDER_PHYSICAL_OUTPUT: 'captures' }, lockSchema: 'order-physical-source-lock-v1', receiptSchema: 'order-physical-native-run-v1', log: 'native.log' },
  launchpad: { tests: ['tests/wire/currentLaunchpad.test.ts', 'tests/wire/launchpadRecovery.wire.test.ts'],
    env: { TONSWAP_LAUNCHPAD_CAPTURE_DIR: 'captures', TONSWAP_LAUNCHPAD_COMPLETE_DIR: 'complete', TONSWAP_LAUNCHPAD_RECOVERY_COMPLETE_DIR: 'refund' },
    lockSchema: 'launchpad-ledger-source-lock-v1', receiptSchema: 'launchpad-ledger-native-run-v1', log: 'producer.log' },
  'create-recovery': { tests: ['tests/wire/launchpadCreateRecovery.native.test.ts'], env: { TONSWAP_LAUNCHPAD_CREATE_RECOVERY_CAPTURE_DIR: 'captures' }, lockSchema: 'launchpad-ledger-source-lock-v1', receiptSchema: 'launchpad-ledger-native-run-v1', log: 'producer.log' },
  'launchpad-wallet': { tests: ['tests/wire/launchpadWalletRecovery.wire.test.ts'], env: { TONSWAP_LAUNCHPAD_WALLET_CAPTURE_DIR: 'captures' }, lockSchema: 'launchpad-ledger-source-lock-v1', receiptSchema: 'launchpad-ledger-native-run-v1', log: 'producer.log' },
  'holder-capture': { tests: ['tests/wire/launchpadHolderCapture.wire.test.ts'], env: { TONSWAP_LAUNCHPAD_HOLDER_CAPTURE_DIR: 'captures' }, lockSchema: 'launchpad-ledger-source-lock-v1', receiptSchema: 'launchpad-ledger-native-run-v1', log: 'producer.log' },
  'holder-proof': { tests: ['tests/wire/launchpadHolderProof.native.test.ts'], env: { TONSWAP_HOLDER_PROOF_OUTPUT: 'captures' },
    inputs: { TONSWAP_LAUNCHPAD_HOLDER_COLLECTOR: join(root, 'collectors/holder-collector.json') }, lockSchema: 'launchpad-ledger-source-lock-v1', receiptSchema: 'launchpad-ledger-native-run-v1', log: 'producer.log' },
  // The web's faucet corpora (tests/fixtures/fresh-faucet): the claim, certified-recovery and direct-recovery worlds and the
  // certified world's recovery quotes; then the staged T3 proof over the direct world's unrecorded failures, which reads
  // that capture and the recovery collector's export over it (like holder-proof, after the faucet collectors).
  faucet: { tests: ['tests/wire/currentFaucet.native.test.ts'], env: { TONSWAP_FAUCET_CAPTURE_DIR: 'captures' }, lockSchema: 'current-faucet-source-lock-v1', receiptSchema: 'current-faucet-native-run-v1', log: 'native.log' },
  'faucet-proof': { tests: ['tests/wire/parity.t3-proof-session.test.ts'], env: { TONSWAP_T3_PROOF_OUTPUT: 'captures' },
    inputs: { TONSWAP_FAUCET_DIRECT_CAPTURE: join(runs('faucet'), 'captures/direct-recovery.json'), TONSWAP_FAUCET_DIRECT_COLLECTOR: join(root, `collectors/${FAUCET_COLLECTORS['direct-recovery']}.json`) },
    lockSchema: 'current-faucet-source-lock-v1', receiptSchema: 'current-faucet-native-run-v1', log: 'native.log' },
  // The localnet release: the owed suite's default deployment alone (its deployment-default/manifest.json). It runs
  // first, and every other web producer starts once localnet-manifest has installed this release in the web checkout.
  release: { tests: ['tests/wire/currentOwedRecovery.native.test.ts'], command: vitest(['tests/wire/currentOwedRecovery.native.test.ts'], '-t', 'deployment layouts .default.'),
    env: { TONSWAP_OWED_CAPTURE_DIR: 'captures' }, lockSchema: 'current-owed-source-lock-v1', receiptSchema: 'current-owed-native-run-v1', log: 'native.log' },
  owed: { tests: ['tests/wire/currentOwedRecovery.native.test.ts'], env: { TONSWAP_OWED_CAPTURE_DIR: 'captures' }, lockSchema: 'current-owed-source-lock-v1', receiptSchema: 'current-owed-native-run-v1', log: 'native.log' },
  route: { tests: ['tests/wire/currentSpotRoute.native.test.ts'], env: { TONSWAP_ROUTE_NATIVE_OUTPUT: 'captures' }, lockSchema: 'current-route-source-lock-v1', receiptSchema: 'current-route-native-run-v1', log: 'native.log' },
  // The basket's record-account flows: a two-reserve pair through its credit records, a direct swap, a single-reserve
  // mint, single and proportional redemptions, and pair and swap refunds of open credits.
  't3-basket': { tests: ['tests/wire/currentT3BasketBatch.native.test.ts'], env: { TONSWAP_T3_BASKET_OUTPUT: 'captures' },
    lockSchema: 'current-t3-basket-source-lock-v1', receiptSchema: 'current-t3-basket-native-run-v1', log: 'native.log' },
  // The web's record-account burn recovery captures (tests/fixtures/t3-burn-record: failed and restored, at both fee profiles).
  't3-burn-record': { tests: ['tests/wire/t3BurnRecord.native.test.ts'], env: { TONSWAP_T3_BURN_RECORD_OUTPUT: 'captures' },
    lockSchema: 't3-burn-record-source-lock-v1', receiptSchema: 't3-burn-record-native-run-v1', log: 'native.log' },
  options: { tests: ['tests/wire/parity.options.test.ts', 'tests/wire/parity.options-writer.test.ts'], env: { TONSWAP_OPTIONS_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'current-options-source-lock-v1', receiptSchema: 'current-options-native-run-v1', log: 'producer.log' },
  perps: { tests: ['tests/wire/perps.native.test.ts'], env: { TONSWAP_PERPS_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'current-perps-source-lock-v1', receiptSchema: 'current-perps-native-run-v1', log: 'producer.log' },
  wallet: { tests: ['tests/wire/parity.wallet.test.ts'], env: { TONSWAP_WALLET_TRANSFER_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'wallet-transfer-source-lock-v1', receiptSchema: 'wallet-transfer-native-run-v1', log: 'native.log' },
  'pool-factory': { tests: ['tests/wire/parity.liquidity.test.ts'], command: vitest(['tests/wire/parity.liquidity.test.ts'], '-t', 'outside'),
    env: { TONSWAP_POOL_EVIDENCE_OUTPUT: 'captures' }, lockSchema: 'pool-factory-source-lock-v1', receiptSchema: 'pool-factory-native-run-v1', log: 'producer.log' },
  'lp-automatic': { repo: 'contracts', tests: ['tests/launchpad/LaunchpadSettlementActivity.spec.ts'], seeds: ['contracts:jest.config.cjs'],
    command: ['node', 'node_modules/jest/bin/jest.js', '--config', 'jest.config.cjs', '--runInBand', '--runTestsByPath', 'tests/launchpad/LaunchpadSettlementActivity.spec.ts'],
    env: { TONSWAP_LP_INDEX_CAPTURE: 'captures/ordinary.json.gz' }, outputs: ['captures'], lockSchema: 'launchpad-lp-source-lock-v1', receiptSchema: 'launchpad-lp-native-run-v1', log: 'native.log' },
};
/** The contracts' own capture producers (`npm run capture -- <producer> <dir>`), kept in current-protocol / current-governance. */
const PROTOCOL = ['claims', 'remint', 'route', 'gasVault', 'owed'], GOVERNANCE = 'governance';
/** The contracts' T3 capture producers, kept in current-t3: the release smoke's T3Hub boundaries (`hub`, also reduced
 * into the web's fresh-t3/captured-hub.json), the T3 recovery flows and the owner's sends to itself. */
const T3 = ['hub', 't3Recovery', 't3SelfSend'];
/** The contracts' coordinator-level route refund producer (SwapCoordinator refusing a route's second hop on deadline,
 * value and address), kept in current-route-refund. */
const ROUTE_REFUND = 'routeRefund';
/** The contracts' release user smoke order producer (a SpotOrderFactory creation and its child's initialization), read by
 * the indexer spot collector's order-create case (the web's fresh-spot/collector.json). */
const ORDERS = 'orders';

const ATTEMPTS = Math.max(1, Number(process.env.RECAPTURE_ATTEMPTS ?? 2)), RESUME = process.env.RECAPTURE_RESUME === '1';
const RERECORD = new Set((process.env.RECAPTURE_RERECORD ?? '').split(',').filter(Boolean));
for (const name of RERECORD) assert(name in SPECS && SPECS[name].repo !== 'contracts', `RECAPTURE_RERECORD names web producers (${Object.keys(SPECS).filter(n => SPECS[n].repo !== 'contracts').join(', ')}), not ${name}`);
const RECOLLECT = process.env.RECAPTURE_RECOLLECT === '1' || RERECORD.size > 0;
assert(!(RESUME && RECOLLECT), 'RECAPTURE_RESUME excludes RECAPTURE_RECOLLECT and RECAPTURE_RERECORD');
/** RECAPTURE_TIMEOUT_SCALE: every capture suite's own time limits are multiplied by it, and each producer records it. */
const TIMEOUT_SCALE = Number(process.env.RECAPTURE_TIMEOUT_SCALE ?? 1);
assert(/^[1-9][0-9]*$/.test(String(process.env.RECAPTURE_TIMEOUT_SCALE ?? 1)) && TIMEOUT_SCALE <= 100, 'RECAPTURE_TIMEOUT_SCALE is an integer from 1 to 100');
const SCALE = TIMEOUT_SCALE === 1 ? [] : [`--timeout-scale=${TIMEOUT_SCALE}`];
/** A contracts suite run through producer-runner (lp-automatic) scales its Jest limits in the capture timeout environment. */
const TIMEOUT_ENVIRONMENT = 'tests/helpers/captureTimeoutEnvironment.cjs';
function scaled(spec: Spec): Spec & { timeoutScale?: number } {
  if (TIMEOUT_SCALE === 1) return spec;
  if (spec.repo !== 'contracts') return { ...spec, timeoutScale: TIMEOUT_SCALE };
  assert(spec.command, 'a contracts producer names its Jest command');
  return { ...spec, timeoutScale: TIMEOUT_SCALE, command: [...spec.command, '--testEnvironment', join(contracts, TIMEOUT_ENVIRONMENT)],
    seeds: [...(spec.seeds ?? []), `contracts:${TIMEOUT_ENVIRONMENT}`] };
}
/** With RECAPTURE_RESUME=1, a step whose receipt shows it finished in this run directory is kept; with RECAPTURE_RECOLLECT=1
 * every capture step must have finished. */
const finished = (receipt: string, name: string) => {
  const done = existsSync(receipt) && JSON.parse(readFileSync(receipt, 'utf8')).exitCode === 0;
  assert(done || !RECOLLECT, `RECAPTURE_RECOLLECT keeps the run's captures, and ${name} has no finished receipt (${receipt})`);
  return (RESUME || RECOLLECT) && done;
};
/**
 * A suite that fails (for example a per-test time limit hit under machine load) runs again from a clean directory, up to
 * RECAPTURE_ATTEMPTS times in all. The failed attempt's own logs are kept under logs/.
 */
async function attempts(name: string, out: string, logs: string[], attempt: (log: string) => Promise<void>) {
  for (let k = 1; ; k++) {
    try { return await attempt(join(root, 'logs', k === 1 ? `${name}.log` : `${name}.attempt-${k}.log`)); }
    catch (error) {
      for (const log of logs) if (existsSync(log)) renameSync(log, join(root, 'logs', `${name}.attempt-${k}.failed.${basename(log)}`));
      if (k >= ATTEMPTS) throw error;
      say(`${name}: ${String(error).split('\n')[0]}; running it again from a clean directory (attempt ${k + 1} of ${ATTEMPTS})`);
      rmSync(out, { recursive: true, force: true });
    }
  }
}
async function producer(name: string) {
  const spec = SPECS[name], file = join(root, 'specs', `${name}.json`);
  if (RECOLLECT && !RERECORD.has(name)) for (const [input, path] of Object.entries(spec.inputs ?? {})) {
    // The suite ran over the collector export snapshotted in its run (producer-runner.py); a re-made export must be the same.
    const ran = join(runs(name), 'source', 'inputs', input, basename(path));
    assert.equal(sha256(readFileSync(path)), sha256(readFileSync(ran)), `producer ${name} read ${input} (${ran}); the collector now writes another export, so it needs a new run`);
  }
  if (!RERECORD.has(name) && finished(join(runs(name), 'completion.json'), `producer ${name}`)) return say(`kept producer ${name}`);
  rmSync(runs(name), { recursive: true, force: true });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ web, contracts, indexer: INDEXER, run: root, out: runs(name), ...scaled(spec) }, null, 2) + '\n');
  await attempts(`${name}.runner`, runs(name), [join(runs(name), spec.log)], log => must(`producer ${name}`, ['python3', RUNNER, file], INDEXER, log));
}
/**
 * The contracts' Jest suites have a fixed 300 s per-test limit; RECAPTURE_TIMEOUT_SCALE multiplies it (and every
 * other Jest test and hook limit) inside the capture. With RECAPTURE_CONTRACTS_MAX_LOAD set, each attempt
 * starts only once both the machine's one-minute and five-minute load averages are below it (checked every 30 s): a
 * one-minute dip inside a busy stretch is not a quiet machine, and an attempt started there times out.
 */
async function quietEnough(name: string) {
  const limit = Number(process.env.RECAPTURE_CONTRACTS_MAX_LOAD ?? Infinity), start = Date.now();
  const busy = () => Math.max(...require('node:os').loadavg().slice(0, 2));
  for (let said = 0; busy() >= limit; await new Promise(r => setTimeout(r, 30_000)))
    if (Date.now() - start >= said * 600_000) { say(`${name}: load ${busy().toFixed(0)} >= ${limit}; waiting`); said++; }
}
async function contractsCapture(name: string) {
  mkdirSync(join(root, 'contracts'), { recursive: true });
  const out = join(root, 'contracts', name);
  if (finished(join(out, 'producer-receipt.json'), `contracts capture ${name}`)) return say(`kept contracts capture ${name}`);
  rmSync(out, { recursive: true, force: true }); rmSync(`${out}.log`, { force: true });
  await attempts(`contracts-${name}`, out, [`${out}.log`], async log => {
    await quietEnough(`contracts capture ${name}`);
    await must(`contracts capture ${name}`, ['npm', 'run', 'capture', '--', name, out, ...SCALE], contracts, log, AGENT_ENV);
  });
}
/** Collector exports a kept producer suite read (SPECS inputs); a re-recorded producer reads the export made now. */
const producerInputs = () => new Set(Object.entries(SPECS).filter(([name]) => !RERECORD.has(name)).flatMap(([, spec]) => Object.values(spec.inputs ?? {})));
/** An indexer collector export; with RECAPTURE_RESUME=1 an export already written in this run directory is kept. */
async function collector(name: string, output: string, command: string[], extra: Record<string, string> = {}) {
  if (RESUME && existsSync(output)) return say(`kept ${name}`);
  if (RECOLLECT && producerInputs().has(output)) {
    // A kept producer ran over the recorded export, so that export stays; the one this checkout makes is written beside it.
    const again = output.replace(/\.json$/, '.recollected.json');
    rmSync(again, { force: true });
    await must(name, command.map(arg => arg === output ? again : arg), INDEXER, join(root, 'logs', `${basename(again, '.json')}.log`), extra);
    return say(sha256(readFileSync(again)) === sha256(readFileSync(output))
      ? `${name}: the export made again is the recorded one`
      : `${name}: a kept producer read the recorded export and this checkout makes another (${again}); the recorded one stays, so its family needs a new run`);
  }
  rmSync(output, { force: true });
  await must(name, command, INDEXER, join(root, 'logs', `${basename(output, '.json')}.log`), extra);
}
/** The governance getter probe runs inside the contracts checkout (it imports the contracts' sandbox helpers). */
async function governanceProbe() {
  const probe = join(root, 'probe'), source = readFileSync(join(__dirname, 'governance-getters-probe.ts.txt'));
  const binding = JSON.parse(readFileSync(join(root, 'contracts', GOVERNANCE, 'build-binding.json'), 'utf8'));
  const local = join(contracts, '.local/recapture'), script = join(local, 'native-getters.ts');
  rmSync(probe, { recursive: true, force: true }); mkdirSync(local, { recursive: true }); mkdirSync(probe, { recursive: true }); writeFileSync(script, source);
  try {
    await must('governance getter probe', ['npx', 'ts-node', '--transpile-only', script], contracts, join(probe, 'native-getters.log'), {
      TONSWAP_GOVERNANCE_PROBE_CAPTURES: join(root, 'contracts', GOVERNANCE), TONSWAP_GOVERNANCE_CODE_HASH: binding.targets.Governance.codeHash,
      TONSWAP_GOVERNANCE_PROBE_OUTPUT: join(probe, 'native-getters.json') });
  } finally { rmSync(local, { recursive: true, force: true }); }
  writeFileSync(join(probe, 'native-getters.ts.txt'), source);
  // The retained log is the probe's own line, without the wrapper's banner.
  const log = readFileSync(join(probe, 'native-getters.log'), 'utf8').split('\n').filter(line => line.startsWith('Native getter probe passed')).join('\n') + '\n';
  writeFileSync(join(probe, 'native-getters.log'), log);
}

/**
 * The browser's degraded Swap, Get T3 and Earn reads (the web's e2e chain-degraded fixture): native getters over the latest
 * Governance and T3Hub accounts of the contracts governance and hub captures and the direct-spot physical capture's pool,
 * run inside the contracts checkout like the governance probe (chain-degraded-getters-probe.ts.txt).
 */
async function chainDegradedProbe() {
  // Its own directory: the governance probe replaces <run>/probe whenever it runs.
  const dir = join(root, 'chain-degraded'), output = join(dir, 'chain-degraded.json');
  if (RESUME && existsSync(output)) return say('kept chain-degraded getter probe');
  const source = readFileSync(join(__dirname, 'chain-degraded-getters-probe.ts.txt'));
  const target = (producer: string, name: string) => JSON.parse(readFileSync(join(root, 'contracts', producer, 'build-binding.json'), 'utf8')).targets[name].codeHash;
  const local = join(contracts, '.local/recapture-chain-degraded'), script = join(local, 'chain-degraded-getters.ts');
  mkdirSync(dir, { recursive: true }); rmSync(output, { force: true }); mkdirSync(local, { recursive: true }); writeFileSync(script, source);
  try {
    await must('chain-degraded getter probe', ['npx', 'ts-node', '--transpile-only', script], contracts, join(dir, 'chain-degraded.log'), {
      TONSWAP_CHAIN_DEGRADED_GOVERNANCE: join(root, 'contracts', GOVERNANCE, 'case-01.json'), TONSWAP_GOVERNANCE_CODE_HASH: target(GOVERNANCE, 'Governance'),
      TONSWAP_CHAIN_DEGRADED_HUB: join(root, 'contracts', 'hub', 'case-01.json'), TONSWAP_T3HUB_CODE_HASH: target('hub', 'T3Hub'),
      TONSWAP_CHAIN_DEGRADED_PHYSICAL: join(root, 'web', 'fresh-spot-physical.json'), TONSWAP_CHAIN_DEGRADED_OUTPUT: output });
  } finally { rmSync(local, { recursive: true, force: true }); }
  writeFileSync(join(dir, 'chain-degraded-getters.ts.txt'), source);
}

/** A small promise pool: `jobs` producers at a time, each started once its dependencies resolved. */
async function pool(tasks: Record<string, { after?: string[]; work: () => Promise<void> }>) {
  const done = new Map<string, Promise<void>>(), slots: Promise<void>[] = [];
  let free = jobs; const waiting: (() => void)[] = [];
  const acquire = () => free > 0 ? (free--, Promise.resolve()) : new Promise<void>(r => waiting.push(r));
  const release = () => { const next = waiting.shift(); if (next) next(); else free++; };
  const start = (name: string): Promise<void> => {
    if (!done.has(name)) done.set(name, (async () => {
      await Promise.all((tasks[name].after ?? []).map(start)); await acquire();
      try { await tasks[name].work(); } finally { release(); }
    })());
    return done.get(name)!;
  };
  for (const name of Object.keys(tasks)) slots.push(start(name));
  const results = await Promise.allSettled(slots), failed = results.flatMap((r, i) => r.status === 'rejected' ? [`${Object.keys(tasks)[i]}: ${r.reason}`] : []);
  if (failed.length) throw Error(`producers failed:\n${failed.join('\n')}`);
}

const MANIFEST_LOADERS = () => {
  const files: string[] = [], walk = (dir: string, rel: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !['fixtures', 'node_modules', 'recapture'].includes(e.name)) walk(join(dir, e.name), `${rel}${e.name}/`);
      else if (e.isFile() && e.name.endsWith('.ts')) files.push(`${rel}${e.name}`);
    }
  };
  walk(SCRIPTS, ''); walk(join(INDEXER, 'services/platform/test'), '../../services/platform/test/');
  return files;
};

async function captureBuild() {
  const out = join(root, 'capture-build'), fixture = join(FIXTURES, 'current-capture-build');
  rmSync(out, { recursive: true, force: true });
  await must('capture build', tsx('current-capture-build-producer.ts', contracts, out), INDEXER, join(root, 'logs', 'capture-build.log'));
  const before = sha256(readFileSync(join(fixture, 'manifest.json'))), after = sha256(readFileSync(join(out, 'manifest.json')));
  const { buildHash, tolkVersion } = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')), expected = process.env.RECAPTURE_BUILD_HASH;
  if (expected !== undefined) assert.equal(buildHash, expected, `the capture build's buildHash ${buildHash} is not RECAPTURE_BUILD_HASH; nothing was recorded`);
  // Every capture records this toolchain, and packing refuses another than the verifier's pin: stop now, not after them.
  assertCaptureToolchain(captureToolchain(contracts, tolkVersion));
  say(`capture build buildHash ${buildHash}${expected === undefined ? ' (RECAPTURE_BUILD_HASH unset: not asserted)' : ' = RECAPTURE_BUILD_HASH'}`);
  rmSync(fixture, { recursive: true }); cpSync(out, fixture, { recursive: true });
  const changed = before === after ? [] : repinLiteral(MANIFEST_LOADERS(), before, after);
  say(`capture build ${after} (was ${before}); manifest pin moved in ${changed.length} files`);
  return after;
}

/**
 * The release producer's sandbox release becomes the indexer's exact native localnet manifest fixture and the web's
 * (tests/fixtures/release-manifest.localnet.json, which the web worlds bind; the pack step writes it again with its
 * testnet-named browser copy).
 */
function localnetManifest() {
  const bytes = readFileSync(join(runs('release'), 'captures/deployment-default/manifest.json'), 'utf8'), manifest = JSON.parse(bytes);
  writeFileSync(join(web, 'tests/fixtures/release-manifest.localnet.json'), bytes);
  const file = 'fixtures/runtimeManifest.ts';
  repin(file, /export const nativeLocalnetManifestText = ".*";\n/, () => `export const nativeLocalnetManifestText = ${JSON.stringify(bytes)};\n`);
  repin('release-manifest-test.ts', /assert\.equal\(native\.manifestHash, '[0-9a-f]{64}'\);/, `assert.equal(native.manifestHash, '${manifest.manifestHash}');`);
  // The platform's startup configuration test names the exact producer bytes by digest.
  repin('../../services/platform/test/dexPrices.test.ts', /(update\(nativeLocalnetManifestText\)\.digest\('hex'\)\)\.toBe\(')[0-9a-f]{64}('\))/,
    (_all, head, tail) => `${head}${sha256(bytes)}${tail}`);
  say(`localnet manifest ${manifest.releaseId} (${manifest.schema}), manifestHash ${manifest.manifestHash}`);
}

/**
 * current-launchpad-review: the Launchpad review continuations (support/recordLaunchpadReviewCases.cjs) continue the
 * launchpad worlds just packed (current-launchpad-native) in the contracts checkout's native sandbox. Recorded after every
 * pack, since the corpus names the packed index by digest; its loader pins the corpus, the contracts commit and the worker.
 */
async function launchpadReview() {
  const out = join(root, 'launchpad-review'), file = join(FIXTURES, 'current-launchpad-review', 'launchpad-review-originals.json.gz');
  rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
  await must('launchpad review continuations', ['node', '--require', 'tsx/cjs', join(SCRIPTS, 'support/recordLaunchpadReviewCases.cjs'), out], INDEXER,
    join(root, 'logs', 'launchpad-review.log'), { TONSWAP_TOLK_DIR: contracts });
  mkdirSync(dirname(file), { recursive: true }); cpSync(join(out, 'launchpad-review-originals.json.gz'), file);
  const corpus = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')), loader = 'ledger-launchpad-review-originals-test.cjs';
  repin(loader, /assert\.equal\(sha\(bytes\), '[0-9a-f]{64}'\);/, `assert.equal(sha(bytes), '${sha256(readFileSync(file))}');`);
  repin(loader, /assert\.equal\(corpus\.contractsCommit, '[0-9a-f]{40}'\);/, `assert.equal(corpus.contractsCommit, '${corpus.contractsCommit}');`);
  repin(loader, /assert\.equal\(corpus\.workerSha256, '[0-9a-f]{64}'\);/, `assert.equal(corpus.workerSha256, '${corpus.workerSha256}');`);
  // Each fee profile's blockchain configuration (the contracts' releaseTestConfig) moves with the network version it models.
  const configs: Record<string, string> = {};
  for (const c of corpus.cases as { profile: string; configHash: string }[]) {
    assert(!configs[c.profile] || configs[c.profile] === c.configHash, `launchpad review cases of ${c.profile} disagree on the configuration`);
    configs[c.profile] = c.configHash;
  }
  assert(configs.default && configs.x6, 'launchpad review cases name both fee profiles');
  repin(loader, /const configs = \{ default: '[0-9a-f]{64}',\n    x6: '[0-9a-f]{64}' \};/,
    `const configs = { default: '${configs.default}',\n    x6: '${configs.x6}' };`);
  say(`launchpad review continuations: ${corpus.cases.length} cases on contracts ${corpus.contractsCommit.slice(0, 8)}`);
}

/**
 * The account-replay expectations (account-replay-expectations.ts) and the route race's three answers: the digest of each
 * full collector response over the corpora just packed, recorded on the memory store. The native and embedded stores
 * must answer the same bytes (test:account-replay-differential under ACCOUNT_REPLAY_STORE). <run>/account-replay keeps
 * every response, to compare field by field with the previous run's.
 */
async function accountReplay() {
  const dir = join(root, 'account-replay'), loader = 'account-replay-expectations.ts', race = 'account-replay-route-race-test.ts';
  rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, 'differential'), { recursive: true }); mkdirSync(join(dir, 'route-race'), { recursive: true });
  await must('account replay responses', tsx('account-replay-differential-test.ts'), INDEXER, join(root, 'logs', 'account-replay.log'),
    { ACCOUNT_REPLAY_RECORD: join(dir, 'differential.json'), ACCOUNT_REPLAY_DUMP: join(dir, 'differential') });
  const before = readFileSync(join(SCRIPTS, loader), 'utf8'), recorded: Record<string, string> = JSON.parse(readFileSync(join(dir, 'differential.json'), 'utf8'));
  for (const name of Object.keys(recorded)) assert(!name.includes("'") && !name.includes('\\'), name);
  repin(loader, /= \{\n[\s\S]*?\n\};/, `= {\n${Object.entries(recorded).map(([name, hash]) => `  '${name}': '${hash}',`).join('\n')}\n};`);
  const moved = Object.entries(recorded).filter(([name, hash]) => !before.includes(`'${name}': '${hash}'`)).length;
  await must('account replay route race', tsx(race), INDEXER, join(root, 'logs', 'account-replay-route-race.log'),
    { ACCOUNT_REPLAY_RECORD: join(dir, 'route-race.json'), ACCOUNT_REPLAY_DUMP: join(dir, 'route-race') });
  const pins = JSON.parse(readFileSync(join(dir, 'route-race.json'), 'utf8'));
  for (const kind of ['early', 'last', 'behind']) repin(race, new RegExp(`${kind}: '[0-9a-f]{64}'`), `${kind}: '${pins[kind]}'`);
  say(`account replay: ${Object.keys(recorded).length} responses recorded (${moved} moved); route race answers re-pinned`);
}

/**
 * The native terminal pair: the indexer's fixtures/native-terminal-failed-bounce.json (a creator wallet's FactoryNewSale
 * the SaleFactory rejects and bounces, and the wallet's receipt, from the create-recovery producer's sale capture) and
 * the web's tests/fixtures/nativeTerminalLedger.json: the same transactions with the indexer's own projections of them,
 * as test:ledger:native-terminal exports them over the fixture just written.
 */
async function nativeTerminal() {
  const fixture = join(FIXTURES, 'native-terminal-failed-bounce.json'), dir = join(root, 'native-terminal');
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  await must('native terminal fixture', ['node', join(SCRIPTS, 'support/recordNativeTerminal.cjs'), root, contracts,
    join(FIXTURES, 'current-capture-build/manifest.json'), fixture], INDEXER, join(root, 'logs', 'native-terminal-record.log'));
  await must('native terminal projections', tsx('ledger-native-terminal-test.ts'), INDEXER, join(root, 'logs', 'native-terminal.log'),
    { NATIVE_TERMINAL_EXPORT_DIR: dir });
  const bytes = readFileSync(fixture), source = JSON.parse(bytes.toString('utf8'));
  const records = JSON.parse(readFileSync(join(dir, 'native-terminal-ledger.json'), 'utf8'));
  assert.equal(records.fixtureSha256, sha256(bytes));
  const failed = source.boundaries.find((row: { account: string }) => row.account === source.accounts.contract);
  writeFileSync(join(web, 'tests/fixtures/nativeTerminalLedger.json'), JSON.stringify({
    schema: 'native-terminal-ledger-v2',
    network: source.network,
    scope: 'Original Sandbox BOCs of the current contracts build (a rejected FactoryNewSale bounced to its sender), projected by the indexer of this checkout pair: account-local, and an expressly constructed sender-controls-contract grouping. No individual tax ownership, new TVM execution or mainnet qualification.',
    contracts: source.contracts,
    indexerFixture: { path: 'ton-indexer/src/scripts/fixtures/native-terminal-failed-bounce.json', sha256: sha256(bytes) },
    accounts: source.accounts,
    transactions: source.transactions,
    boundary: { before: failed.before, after: failed.after },
    accountLocalProjection: records.failedAccountProjection,
    mixedSuccessAnchor: records.mixedSuccessAnchor,
    mixedFailureAnchor: records.mixedFailureAnchor,
    mixedBalance: records.mixedBalance,
  }, null, 2) + '\n');
  say(`native terminal: ${source.accounts.contract} bounced to ${source.accounts.sender} on contracts ${source.contracts.commit.slice(0, 8)}`);
}

/** `producerCommit` names the web commit a producer ran from (run.json). */
function pack(manifestSha256: string, contractsCommit: string, producerCommit: (name: string) => string) {
  const f = (name: string) => join(FIXTURES, name), shaOf = (file: string) => sha256(readFileSync(file));
  const results: Record<string, unknown> = {};
  // DLMM
  const dlmm = f('current-dlmm-native');
  packSpotOriginals(runs('spot'), join(dlmm, 'spot-originals.json.gz'));
  packOrderOriginals(runs('order'), join(dlmm, 'order-originals.json.gz'));
  packOrderBounceOriginals(runs('order'), join(dlmm, 'order-bounce-originals.json.gz'));
  packMarketOriginals(runs('market'), runs('market'), join(dlmm, 'market-originals.json.gz'));
  packPoolRecoveryOriginals(runs('liquidity'), join(dlmm, 'pool-recovery-originals.json.gz'));
  packPoolHistoryOriginals(runs('liquidity'), join(dlmm, 'pool-history-originals.json.gz'));
  const poolOps = packPoolOperations([join(root, 'collectors/pool-collector.json')], join(dlmm, 'pool-operations.json.gz'));
  repin('ledger-current-dlmm-test.ts', /fixtures\/current-dlmm-native\/pool-operations\.json\.gz'\)\)\)\.digest\('hex'\),'[0-9a-f]{64}'/,
    `fixtures/current-dlmm-native/pool-operations.json.gz'))).digest('hex'),'${poolOps}'`);
  results.dlmm = { poolOperations: poolOps };
  // Archive-style corpora
  for (const [name, loader, receiptSchema] of [['owed', 'support/currentOwedFixture.ts', 'current-owed-native-run-v1'], ['route', 'support/currentRouteFixture.ts', 'current-route-native-run-v1'],
    ['t3-basket', 'support/currentT3BasketFixture.ts', 'current-t3-basket-native-run-v1'], ['order-delayed-init', 'support/currentOrderDelayedInitFixture.ts', 'current-order-delayed-init-native-run-v1']]) {
    const p = packArchiveCorpus(runs(name), f(`current-${name}`), name, receiptSchema);
    repinArchiveLoader(loader, { sourceSha256: p.sourceSha256, originalsSha256: p.originalsSha256, tests: p.tests!, cases: p.cases,
      ...(readFileSync(join(SCRIPTS, loader), 'utf8').match(/receipt\.outputs\.length, \d+\)/) ? { outputs: readRunOutputs(runs(name)) } : {}) });
    results[name] = p;
  }
  results['order-expired'] = packOrderExpired(runs('order-expired'), f('current-order-expired-native'), producerCommit('order-expired'));
  results['order-recovery'] = packOrderRecovery(runs('order-recovery'), f('current-order-recovery-native'), manifestSha256, producerCommit('order-recovery'));
  // Launchpad
  const launchpadIndex = shaOf(join(f('current-launchpad-native'), 'index.json'));
  const targets = Object.keys(JSON.parse(readFileSync(join(f('current-capture-build'), 'manifest.json'), 'utf8')).targets).sort();
  const launchpad = packLaunchpadNative(runs('launchpad'), f('current-launchpad-native'), { manifestSha256, targets });
  repinDigest(['support/currentLaunchpadCaptures.ts'], launchpadIndex, launchpad.indexSha256);
  repinCount('support/currentLaunchpadCaptures.ts', 'JSON.parse(inventory.toString()).files.length,', launchpad.lockFiles);
  repinCount('support/currentLaunchpadCaptures.ts', 'index.files.length,', launchpad.files);
  repinCount('support/currentLaunchpadCaptures.ts', 'receipt.outputs.length,', launchpad.files);
  repinTests('support/currentLaunchpadCaptures.ts', launchpad.tests);
  results.launchpad = launchpad;
  results['launchpad-recovery'] = packLaunchpadRecovery(runs('holder-proof'), f('current-launchpad-native'));
  results.holder = packLaunchpadHolder(runs('holder-capture'), join(root, 'collectors/holder-collector.json'), runs('holder-proof'), f('current-launchpad-holder-native'));
  results.lp = packLaunchpadLp(runs('lp-automatic'), f('current-launchpad-lp-v2'), { contractsCommit, manifest: JSON.parse(readFileSync(join(f('current-capture-build'), 'manifest.json'), 'utf8')) });
  // Options and Perps (capture-producer receipts)
  const optionsIndex = shaOf(join(f('current-options-native'), 'index.json')), options = packOptions(runs('options'), f('current-options-native'), manifestSha256);
  const optionsLoaders = ['ledger-current-options-test.ts', '../../services/platform/test/currentLedgerNative.test.ts'];
  repinDigest(optionsLoaders, optionsIndex, options.indexSha256);
  repinCount('ledger-current-options-test.ts', 'receipt.tests,', options.tests); repinCount('ledger-current-options-test.ts', 'receipt.captureCount,', options.captures);
  for (const loader of optionsLoaders) repinTests(loader, options.tests);
  results.options = options;
  const perpsIndex = shaOf(join(f('current-perps-native'), 'index.json')), perps = packPerps(runs('perps'), f('current-perps-native'), manifestSha256);
  repinDigest(['support/currentPerpsCaptures.ts'], perpsIndex, perps.indexSha256);
  for (const label of ['receipt.captureCount,', 'index.files.length,', 'pooled.cases.length,']) repinCount('support/currentPerpsCaptures.ts', label, perps.captures);
  repinCount('support/currentPerpsCaptures.ts', 'receipt.tests,', perps.tests); repinTests('support/currentPerpsCaptures.ts', perps.tests);
  results.perps = perps;
  results.wallet = packWalletTransfer(runs('wallet'), f('current-wallet-transfer'));
  results['pool-factory'] = packPoolFactory(runs('pool-factory'), f('current-pool-factory/v3'), manifestSha256);
  results.protocol = packProtocol(join(root, 'contracts'), f('current-protocol'), f('current-capture-build'), manifestSha256, PROTOCOL);
  results.governance = packGovernance(join(root, 'contracts'), join(root, 'probe'), f('current-governance'), f('current-capture-build'), manifestSha256);
  results['current-t3'] = packCurrentT3(join(root, 'contracts'), f('current-t3'), f('current-capture-build'), manifestSha256);
  results['route-refund'] = packRouteRefund(join(root, 'contracts'), f('current-route-refund'), f('current-capture-build'), manifestSha256);
  writeFileSync(join(root, 'packed.json'), JSON.stringify(results, null, 2) + '\n');
}
function readRunOutputs(run: string) { return JSON.parse(readFileSync(join(run, 'completion.json'), 'utf8')).outputs.length; }

/** Every test that reads a regenerated corpus, the capture build or the localnet manifest fixture. */
const CONSUMERS = [
  'release-manifest-test.ts', 'current-release-contract-test.ts', 'current-capture-build-test.ts', 'runtime-manifest-test.ts', 'runtime-t3-binding-test.ts',
  'ledger-current-dlmm-swap-test.ts', 'ledger-current-dlmm-market-test.ts', 'current-market-store-test.ts', 'current-market-service-test.ts',
  'ledger-current-dlmm-test.ts', 'ledger-current-dlmm-projection-test.ts', 'ledger-current-dlmm-history-test.ts', 'ledger-current-dlmm-buckets-test.ts', 'ledger-current-dlmm-order-test.ts', 'ledger-current-dlmm-order-projection-test.ts',
  'ledger-current-dlmm-order-discovery-test.ts', 'ledger-current-dlmm-order-absence-test.ts', 'ledger-current-dlmm-order-recovery-test.ts',
  'ledger-current-dlmm-order-recovery-discovery-test.ts', 'ledger-current-dlmm-order-delayed-init-test.ts', 'current-order-expired-evidence-test.ts', 'current-order-list-test.ts',
  'current-spot-route-evidence-test.ts', 'current-t3-basket-evidence-test.ts', 'current-t3-pair-record-evidence-test.ts', 'current-t3-record-refund-evidence-test.ts',
  'current-t3-operation-request-test.ts',
  'ledger-current-launchpad-test.ts', 'ledger-current-launchpad-discovery-test.ts', 'ledger-current-launchpad-holder-test.ts',
  'ledger-current-launchpad-recovery-test.ts', 'ledger-current-launchpad-liquidity-test.ts',
  'ledger-current-launchpad-automatic-test.ts', 'current-launchpad-token-evidence-test.ts',
  'current-owed-evidence-test.ts', 'current-owed-state-test.ts', 'current-owed-native-evidence-test.ts',
  'current-t3-wallet-frozen-history-test.ts', 'physical-evidence-chain-test.ts', 'ledger-current-t3-test.ts', 'ledger-flag-rule-test.ts',
  'current-ledger-bootstrap-test.ts', 'current-t3-config-binding-test.ts', 'ledger-graph-load-test.ts', 'ledger-dependency-refresh-test.ts',
  // ledger-dependency-refresh-test's cycle harness (current-t3) also drives these two.
  'ledger-boundary-test.ts', 'ledger-platform-contract-test.ts',
  'current-options-operation-evidence-test.ts', 'ledger-current-options-test.ts', 'ledger-current-perps-test.ts', 'ledger-current-perps-range-test.ts',
  'current-perps-native-evidence-test.ts', 'current-wallet-transfer-evidence-test.ts', 'current-pool-tracker-test.ts', 'history-integrity-test.ts',
  'current-protocol-events-test.ts', 'current-protocol-native-test.ts', 'governance-pagination-test.ts', 'contract-layouts-native-test.ts',
  'current-route-refund-capture-test.ts', 'ledger-launchpad-review-originals-test.cjs', 'launchpad-recapture-review-test.cjs',
  // The guards over every rewritten file: no machine directory in a record, and only the contracts' pinned worker named.
  'committed-paths-test.ts', 'corpus-worker-test.ts',
];
/** Consumers that replay the run's own raw captures (the packed corpus keeps them compressed) take their directory. */
const CONSUMER_ARGS: Record<string, () => string[]> = {
  'current-options-operation-evidence-test.ts': () => [join(runs('options'), 'captures')],
  'current-perps-native-evidence-test.ts': () => [join(runs('perps'), 'captures')],
};
const PLATFORM = ['test/currentLedgerNative.test.ts', 'test/dexPrices.native.test.ts', 'test/dexPrices.test.ts'];
/** Every web unit test that reads a web corpus this run rewrites. */
const WEB = ['currentOrderExpiredRecovery', 'currentOrderHistory', 'currentT3BasketEvidence', 'currentT3BasketPreparation', 'currentT3BasketStore',
  'currentT3CaptureAuthorization', 'freshT3Contracts', 'jettonWalletState', 'launchpadWalletClaims', 'launchpadWalletRecoveryPlan', 'nativeTwapCollector',
  'evidenceReview2.clock', 'nativeTwapPhysicalEvidence', 'nativeTwapPhysicalReads', 'nativeTwapRecoveryClaimReads', 'nativeTwapRecoveryClaims', 'poolWalletClaims',
  'poolWalletRecoveryActions', 'poolWalletRecoveryPlan', 'releaseT3RedemptionAuthorization', 't3Redemption', 't3RedemptionSettlement', 't3RedemptionStore',
  'uiT3RedemptionOutcome', 'launchpadCreationState', 'launchpadContractLayouts', 'launchpadHolderRecovery',
  'launchpadHolderProofSession', 'launchpadHolderProofStore', 'faucetEvidence', 'faucetStore', 'testnetFaucet', 'testnetFaucetEvidence', 'uiTestnetFaucet',
  'evidenceTooLargeFaucet', 'evidenceReview2.expansion', 'faucetRecovery', 'faucetRecoveryStore', 'faucetProofOutcome', 'faucetProofStore', 't3ProofSession',
  'launchpadHolderProofOutcome', 'fullStackCurrentReleaseChainState', 'committedPaths', 'committedWorker'].map(name => `tests/${name}.test.ts`);

async function consumers() {
  const lines: string[] = [];
  const one = async (name: string, command: string[], cwd: string) => {
    const log = join(root, 'tests', `${basename(name)}.log`), code = await run(command, cwd, log);
    lines.push(`${code === 0 ? 'PASS' : `FAIL(${code})`} ${name}`); say(`${code === 0 ? 'PASS' : 'FAIL'} ${name}`);
  };
  const queue = [...CONSUMERS.filter(t => existsSync(join(SCRIPTS, t))).map(t => () => one(t, tsx(t, ...(CONSUMER_ARGS[t]?.() ?? [])), INDEXER)),
    ...PLATFORM.map(t => () => one(`platform/${t}`, [join(INDEXER, 'services/platform/node_modules/.bin/vitest'), 'run', t], join(INDEXER, 'services/platform'))),
    ...WEB.map(t => () => one(`web/${t}`, ['node', ...WEB_VITEST, 'run', t, '--maxWorkers=1'], web))];
  await Promise.all(Array.from({ length: jobs }, async () => { for (let next = queue.shift(); next; next = queue.shift()) await next(); }));
  lines.sort((a, b) => a.split(' ')[1].localeCompare(b.split(' ')[1]));
  writeFileSync(join(root, 'tests.txt'), lines.join('\n') + '\n');
  return lines.filter(line => !line.startsWith('PASS'));
}

async function main() {
  assert(!existsSync(root) || RESUME || RECOLLECT || process.env.RECAPTURE_ONLY_TESTS,
    `${root} already exists; every re-capture gets a new run directory (RECAPTURE_RESUME=1 continues an interrupted one)`);
  assert(!RECOLLECT || existsSync(join(root, 'run.json')), `RECAPTURE_RECOLLECT works in an existing run directory; ${root} has no run.json`);
  mkdirSync(join(root, 'collectors'), { recursive: true });
  say(`run ${root}; contracts ${contracts}; web ${web}; node ${process.version}${RECOLLECT ? '; collectors made again over the kept captures' : ''}`);
  if (!process.env.RECAPTURE_ONLY_TESTS) {
    // The commits are read before any producer runs; a resumed run must use the same checkouts and capture build.
    const git = (dir: string) => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    type Run = { contracts: string; web: string; manifestSha256: string; rerecorded?: Record<string, string> };
    const runFile = join(root, 'run.json'), current: Run = { contracts: git(contracts), web: git(web), manifestSha256: await captureBuild() };
    // A re-collection keeps the web commit the producers ran from; only the collectors (this indexer checkout) are new.
    // A re-recorded producer runs from the web checkout as it is now, which run.json names beside the others' commit.
    const recorded: Run | null = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : null;
    const rerecorded = { ...recorded?.rerecorded, ...Object.fromEntries([...RERECORD].map(name => [name, current.web])) };
    const run: Run = RECOLLECT ? { ...current, web: recorded!.web, ...(Object.keys(rerecorded).length ? { rerecorded } : {}) } : current;
    if (recorded) assert.deepEqual({ ...recorded, rerecorded: run.rerecorded }, { ...run, rerecorded: run.rerecorded },
      `a ${RECOLLECT ? 're-collected' : 'resumed'} run uses the same commits and capture build`);
    writeFileSync(runFile, JSON.stringify(run, null, 2) + '\n');
    const manifestSha256 = run.manifestSha256, producerCommit = (name: string) => run.rerecorded?.[name] ?? run.web;
    await pool({
      // The contracts captures are long single-threaded Jest suites: two chains, each holding one slot for its captures
      // in turn, listed first so they take their slots before the web producers (slots go to tasks in this order).
      'contracts-protocol': { work: async () => { for (const n of [...PROTOCOL, ORDERS]) await contractsCapture(n); } },
      'contracts-governance-t3': { work: async () => { for (const n of [GOVERNANCE, ...T3, ROUTE_REFUND]) await contractsCapture(n); } },
      // The web worlds require the build's code to be the release the web's localnet manifest names, so every web
      // producer but release (which makes that release) starts once localnet-manifest has installed it.
      ...Object.fromEntries(Object.keys(SPECS).filter(n => !['holder-proof', 'faucet-proof'].includes(n)).map(n => [n,
        { ...(n === 'release' || SPECS[n].repo === 'contracts' ? {} : { after: ['localnet-manifest'] }), work: () => producer(n) }])),
      // Every indexer collector builds its manifests on the localnet manifest text (fixtures/runtimeManifest.ts
      // runtimeManifestFixture), so the release producer's sandbox release replaces that text before any collector runs.
      'localnet-manifest': { after: ['release'], work: async () => localnetManifest() },
      'pool-collector': { after: ['localnet-manifest', 'liquidity'], work: () => collector('pool operation collector', join(root, 'collectors/pool-collector.json'),
        tsx('current-pool-operation-evidence-test.ts', join(runs('liquidity'), 'captures'), join(root, 'collectors/pool-collector.json'), '^(add|farm|remove|public-outside)-')) },
      'holder-collector': { after: ['localnet-manifest', 'holder-capture'], work: () => collector('holder recovery collector', join(root, 'collectors/holder-collector.json'),
        tsx('current-launchpad-holder-native-test.ts', join(runs('holder-capture'), 'captures'), join(root, 'collectors/holder-collector.json'))) },
      'holder-proof': { after: ['holder-collector'], work: () => producer('holder-proof') },
      // The same holder collector over the Launchpad producer's finalized sales, where no holder is owed anything (the
      // web's fresh-launchpad/holder-empty-collector).
      'holder-empty-collector': { after: ['localnet-manifest', 'launchpad'], work: () => collector('holder empty collector', join(root, 'collectors/holder-empty-collector.json'),
        tsx('current-launchpad-holder-native-test.ts', join(runs('launchpad'), 'complete'), join(root, 'collectors/holder-empty-collector.json'), join(runs('launchpad'), 'captures'))) },
      // The faucet collectors over the faucet producer's worlds (the web's fresh-faucet collector exports), then the faucet
      // proof stage over the direct world and its recovery export.
      'faucet-collectors': { after: ['localnet-manifest', 'faucet'], work: async () => {
        const captures = join(runs('faucet'), 'captures'), c = (name: string) => join(root, 'collectors', `${name}.json`);
        for (const world of FAUCET_WORLDS) await collector(`faucet ${world} collector`, c(FAUCET_COLLECTORS[world]),
          tsx(world === 'claim' ? 'current-faucet-operation-evidence-test.ts' : 'current-faucet-recovery-evidence-test.ts', join(captures, `${world}.json`), c(FAUCET_COLLECTORS[world])));
        await collector('faucet proof session collector', c(FAUCET_COLLECTORS['proof-session']),
          tsx('t3-proof-session-capture-test.ts', join(captures, 'direct-recovery.json'), c(FAUCET_COLLECTORS['proof-session'])));
      } },
      'faucet-proof': { after: ['faucet-collectors'], work: () => producer('faucet-proof') },
      // Settlement and wallet-claim evidence the indexer collects over each TWAP family (the web's collector fixtures).
      'twap-collectors': { after: ['localnet-manifest', 'order-physical', 'order-recovery'], work: async () => {
        const captures = join(runs('order-physical'), 'captures'), c = (name: string) => join(root, 'collectors', 'twap', `${name}.json`), build = { TONSWAP_CONTRACT_BUILD_DIR: join(contracts, 'build') };
        mkdirSync(join(root, 'collectors', 'twap'), { recursive: true });
        const families = twapFamilies(), records = c('record-recovery-claims-collector');
        await collector('TWAP record wallet-claim collector', records,
          tsx('current-order-wallet-claim-evidence-test.ts', '--records', join(runs('order-recovery'), 'captures'), records), build);
        // A failed-delivery family's settlement is collectable only once the frozen recipient is restored: its recovered cases.
        const selected = (family: string) => family.endsWith('recovery-native') ? [JSON.parse(readFileSync(join(captures, `${family}.json`), 'utf8')).cases
          .flatMap((x: { scenario: string }, i: number) => x.scenario.endsWith('-recovered') ? [i] : []).join(',')] : [];
        for (const [family, out] of Object.entries(families.settlement))
          await collector(`TWAP settlement collector ${family}`, c(out), tsx('current-order-settlement-evidence-test.ts', join(captures, `${family}.json`), c(out), ...selected(family)), build);
        for (const [family, out] of Object.entries(families.claims))
          await collector(`TWAP wallet-claim collector ${family}`, c(out), tsx('current-order-wallet-claim-evidence-test.ts', join(captures, `${family}.json`), c(out)), build);
      } },
      // The web's Launchpad operation corpus pools two indexer collector exports: the operations over the Launchpad
      // captures and the failed-transfer recoveries over the production-wallet captures.
      'launchpad-collectors': { after: ['localnet-manifest', 'launchpad', 'launchpad-wallet'], work: async () => {
        const complete = join(runs('launchpad'), 'complete'), requests = join(runs('launchpad'), 'captures'), c = (name: string) => join(root, 'collectors', name);
        await collector('launchpad operation collector', c('launchpad-operations.json'), tsx('current-launchpad-native-evidence-test.ts', complete, requests, c('launchpad-operations.json')));
        await collector('launchpad wallet recovery collector', c('launchpad-wallet-recovery.json'),
          tsx('current-launchpad-wallet-recovery-capture-test.ts', join(runs('launchpad-wallet'), 'captures'), c('launchpad-wallet-recovery.json')));
      } },
      // The web's T3 basket answers: the T3 operation collector's response to each basket capture's original request.
      't3-basket-collector': { after: ['localnet-manifest', 't3-basket'], work: () => collector('T3 basket collector', join(root, 'collectors', 't3-basket.json'),
        tsx('current-t3-basket-evidence-test.ts', join(runs('t3-basket'), 'captures'), join(root, 'collectors', 't3-basket.json'))) },
      // The web's wallet-transfer corpus is the indexer wallet-transfer collector's export over the wallet producer's captures.
      'wallet-transfer-collector': { after: ['localnet-manifest', 'wallet'], work: () => collector('wallet-transfer collector', join(root, 'collectors', 'wallet-transfer.json'),
        tsx('current-wallet-transfer-evidence-test.ts', join(runs('wallet'), 'captures'), join(root, 'collectors', 'wallet-transfer.json'))) },
      // The web's Options backend evidence: the operation collector over every Options capture.
      'options-collector': { after: ['localnet-manifest', 'options'], work: () => collector('options operation collector',
        join(root, 'collectors', 'options-operations.json'),
        tsx('current-options-operation-evidence-test.ts', join(runs('options'), 'captures'), join(root, 'collectors', 'options-operations.json'))) },
      'governance-probe': { after: ['contracts-governance-t3'], work: governanceProbe },
      // The direct-spot physical capture from the web spot producer's captures (the web's fresh-spot/physical.json), and the
      // indexer spot collector over it and the contracts orders capture (the web's fresh-spot/collector.json).
      'spot-collector': { after: ['localnet-manifest', 'spot', 'contracts-protocol'], work: async () => {
        const physical = join(root, 'web', 'fresh-spot-physical.json'), output = join(root, 'collectors', 'spot-collector.json');
        mkdirSync(join(root, 'web'), { recursive: true }); mkdirSync(join(root, 'collectors'), { recursive: true });
        if (!(RESUME && existsSync(output))) writeFileSync(physical, JSON.stringify(spotPhysical(runs('spot'), FIXTURES), null, 2) + '\n');
        await collector('spot collector', output, tsx('current-spot-operation-evidence-test.ts', physical, join(root, 'contracts', ORDERS), output));
      } },
      'chain-degraded-probe': { after: ['spot-collector', 'contracts-governance-t3'], work: chainDegradedProbe },
    });
    pack(manifestSha256, run.contracts, producerCommit);
    await launchpadReview();
    await accountReplay();
    await nativeTerminal();
    // Storage cells the contracts' own code writes (contract-layouts-native.json.gz), from the checkout the capture build
    // just built. After packing: its check also decodes the packed current-launchpad-lp-v2 states
    // (support/currentReleaseLayoutCases.ts), which must be this run's when a contract layout changed.
    await must('contract layouts', tsx('contract-layouts-native-test.ts', '--refresh'), INDEXER, join(root, 'logs', 'contract-layouts.log'), { TONSWAP_TOLK_DIR: contracts });
    // The classifier candidate's flows come from four corpora just packed (spot originals, pool operations, the default
    // wallet transfer, the T3 basket) and the contracts checkout's wallet code (classifier-test.ts --refresh).
    await must('classifier candidate', tsx('classifier-test.ts', '--refresh'), INDEXER, join(root, 'logs', 'classifier.log'), { TONSWAP_TOLK_DIR: contracts });
    // The indexer's own copy of the deferred pool debt capture (order-deferred-debt-evidence-test.ts).
    await must('deferred pool debt', tsx('order-deferred-debt-evidence-test.ts', '--refresh', join(runs('order-physical'), 'captures', 'record-pool-deferred-native.json')),
      INDEXER, join(root, 'logs', 'order-deferred-debt.log'));
    const webPacked = await packWeb({ web, producerCommit, runs, root, fixtures: FIXTURES, manifest: JSON.parse(readFileSync(join(FIXTURES, 'current-capture-build/manifest.json'), 'utf8')) });
    writeFileSync(join(root, 'packed-web.json'), JSON.stringify(webPacked, null, 2) + '\n');
    say('packed every corpus; loaders re-pinned');
  }
  if (process.env.RECAPTURE_SKIP_TESTS === '1') return say('consuming tests not run (RECAPTURE_SKIP_TESTS=1)');
  const failed = await consumers();
  say(failed.length ? `${failed.length} consuming test(s) failed:\n${failed.join('\n')}` : 'every consuming test passed');
  process.exitCode = failed.length ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
