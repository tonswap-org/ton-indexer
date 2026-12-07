import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { loadConfig } from '../config';
import { renderProxyTemplate, PROXY_TEMPLATE_VARIABLES } from '../config/proxyTemplate';
import { parseRuntimeReleaseManifest } from '../config/runtimeManifest';
import { buildRuntimeManifestBundle } from '../config/releaseManifest';
import { registerRoutes } from '../api/routes';
import { buildOpenApi } from '../api/openapi';
import type { IndexerService } from '../indexerService';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';

// Mainnet (global id -239) has no default for a value that differs between networks. Every value below is a shape:
// reserved `.invalid` hosts and documentation addresses, never a deployment value.
const root = resolve(__dirname, '../..');
const key = Buffer.alloc(32, 7).toString('base64');
const mainnetEnv: Record<string, string> = {
  TON_NETWORK: 'mainnet', INDEXER_MODE: 'production',
  LITESERVER_POOL_MAINNET: `192.0.2.10:30310:${key}`,
  CORS_ALLOW_ORIGINS: 'https://app.mainnet.invalid',
  INDEXER_DATABASE_URL: 'postgresql://indexer@db.mainnet.invalid/tonswap',
};
const touched = ['TON_NETWORK', 'INDEXER_MODE', 'LITESERVER_POOL_MAINNET', 'LITESERVER_POOL_TESTNET', 'LITESERVER_POOL_LOCALNET',
  'CORS_ENABLED', 'CORS_ALLOW_ORIGIN', 'CORS_ALLOW_ORIGINS', 'INDEXER_DATABASE_URL', 'INDEXER_DATABASE_URL_FILE', 'RATE_LIMIT_ENABLED', 'PORT'];
const saved = Object.fromEntries(touched.map(name => [name, process.env[name]]));
const withEnv = <T>(env: Record<string, string | undefined>, run: () => T): T => {
  for (const name of touched) delete process.env[name];
  for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  try { return run(); } finally {
    for (const name of touched) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  }
};
const refuses = (env: Record<string, string | undefined>, sentence: RegExp, label: string) =>
  withEnv(env, () => assert.throws(loadConfig, sentence, label));

function configRefusals() {
  const loaded = withEnv(mainnetEnv, loadConfig);
  assert.equal(loaded.network, 'mainnet'); assert.equal(loaded.mode, 'production');
  assert.equal(loaded.liteserverPool, mainnetEnv.LITESERVER_POOL_MAINNET);
  assert.deepEqual(loaded.corsAllowOrigins, ['https://app.mainnet.invalid']);
  assert.equal(loaded.corsAllowOrigin, '', 'mainnet never falls back to a wildcard or single configured origin');
  assert.equal(loaded.databaseUrl, mainnetEnv.INDEXER_DATABASE_URL);

  const mode = /^Error: INDEXER_MODE must be set to production when TON_NETWORK=mainnet\.$/;
  refuses({ ...mainnetEnv, INDEXER_MODE: undefined }, mode, 'mode unset');
  refuses({ ...mainnetEnv, INDEXER_MODE: 'dev' }, mode, 'mode dev');

  const pool = /^Error: LITESERVER_POOL_MAINNET must name the reviewed mainnet lite-server pool/;
  refuses({ ...mainnetEnv, LITESERVER_POOL_MAINNET: undefined }, pool, 'pool unset');
  refuses({ ...mainnetEnv, LITESERVER_POOL_MAINNET: '' }, pool, 'pool empty');
  refuses({ ...mainnetEnv, LITESERVER_POOL_MAINNET: undefined, LITESERVER_POOL_TESTNET: mainnetEnv.LITESERVER_POOL_MAINNET }, pool,
    'the testnet pool is never used for mainnet');
  refuses({ ...mainnetEnv, LITESERVER_POOL_TESTNET: mainnetEnv.LITESERVER_POOL_MAINNET },
    /^Error: LITESERVER_POOL_MAINNET must not be the testnet pool: it equals LITESERVER_POOL_TESTNET\.$/, 'pool equals testnet');

  const origins = /^Error: CORS_ALLOW_ORIGINS must list the exact https origins of the mainnet web app when TON_NETWORK=mainnet/;
  refuses({ ...mainnetEnv, CORS_ALLOW_ORIGINS: undefined }, origins, 'origins unset');
  refuses({ ...mainnetEnv, CORS_ALLOW_ORIGINS: ' , ' }, origins, 'origins blank');
  for (const [entry, problem] of [
    ['*', /must be an https origin/],
    ['http://app.mainnet.invalid', /must be an https origin/],
    ['https://app.mainnet.invalid/', /must be a bare origin/],
    ['https://app.mainnet.invalid/swap', /must be a bare origin/],
    ['https://test.tonswap.org', /must not name a local, test or testnet host \(test\.tonswap\.org\)/],
    ['https://testnet.app.invalid', /must not name a local, test or testnet host/],
    ['https://localhost:5173', /must not name a local, test or testnet host \(localhost\)/],
    ['https://127.0.0.1', /must not name a local, test or testnet host/],
    ['https://[::1]:8443', /must not name a local, test or testnet host/],
  ] as const) {
    const sentence = new RegExp(`^Error: CORS_ALLOW_ORIGINS entry ${JSON.stringify(entry).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} ${problem.source}.* when TON_NETWORK=mainnet\\.$`);
    refuses({ ...mainnetEnv, CORS_ALLOW_ORIGINS: `https://app.mainnet.invalid,${entry}` }, sentence, `origin ${entry}`);
  }
  for (const single of ['*', 'reflect', 'https://app.mainnet.invalid'])
    refuses({ ...mainnetEnv, CORS_ALLOW_ORIGIN: single },
      /^Error: CORS_ALLOW_ORIGIN must not be set when TON_NETWORK=mainnet; list the exact browser origins in CORS_ALLOW_ORIGINS\.$/, `single ${single}`);
  const proxyOnly = withEnv({ ...mainnetEnv, CORS_ALLOW_ORIGINS: undefined, CORS_ENABLED: 'false' }, loadConfig);
  assert.equal(proxyOnly.corsEnabled, false, 'an explicit CORS_ENABLED=false leaves CORS to the proxy alone');
  assert.equal(proxyOnly.corsAllowOrigin, '');

  const database = /^Error: INDEXER_DATABASE_URL \(or INDEXER_DATABASE_URL_FILE\) must name the mainnet ledger database when TON_NETWORK=mainnet\.$/;
  refuses({ ...mainnetEnv, INDEXER_DATABASE_URL: undefined }, database, 'database unset');

  // Testnet keeps its development defaults exactly.
  const testnet = withEnv({}, loadConfig);
  assert.equal(testnet.network, 'testnet'); assert.equal(testnet.mode, 'dev'); assert.equal(testnet.corsEnabled, true);
  assert.equal(testnet.corsAllowOrigin, '*'); assert.deepEqual(testnet.corsAllowOrigins, []);
  assert.equal(testnet.liteserverPool, undefined); assert.equal(testnet.databaseUrl, undefined);
  const testnetWithPool = withEnv({ TON_NETWORK: 'testnet', LITESERVER_POOL_TESTNET: mainnetEnv.LITESERVER_POOL_MAINNET, CORS_ALLOW_ORIGIN: 'reflect' }, loadConfig);
  assert.equal(testnetWithPool.liteserverPool, mainnetEnv.LITESERVER_POOL_MAINNET); assert.equal(testnetWithPool.corsAllowOrigin, 'reflect');
}

function manifestRefusals() {
  const services = { indexer: 'https://indexer.mainnet.invalid/api/indexer', tonRpc: 'https://rpc.mainnet.invalid/jsonRPC',
    platform: 'https://indexer.mainnet.invalid/api/platform' };
  const base = runtimeManifestFixture();
  const { TestnetFaucet: _faucet, ...contracts } = base.contracts;
  const mainnet = (overrides: Record<string, unknown> = {}) => runtimeManifestFixture({ network: 'ton:mainnet', globalId: -239,
    releaseId: `mainnet-unit-${'b'.repeat(12)}`, services, contracts, ...overrides });
  assert.equal(parseRuntimeReleaseManifest(mainnet(), 'mainnet').network, 'ton:mainnet');
  assert.throws(() => parseRuntimeReleaseManifest(mainnet({ contracts: base.contracts }), 'mainnet'),
    /^Error: Release manifest for ton:mainnet must not name a TestnetFaucet contract\.$/);
  // Plain http on a public host is already invalid on every network; on mainnet loopback http and test hosts are too.
  assert.throws(() => parseRuntimeReleaseManifest(mainnet({ services: { ...services, indexer: 'http://indexer.mainnet.invalid/api/indexer' } }), 'mainnet'),
    /^Error: Release manifest is invalid: services/);
  for (const [name, value] of [['indexer', 'http://127.0.0.1:8081/api/indexer'],
    ['tonRpc', 'https://testnet.toncenter.com/api/v2/jsonRPC'], ['platform', 'https://test.tonswap.org/api/platform'],
    ['platform', 'http://localhost:8090']] as const)
    assert.throws(() => parseRuntimeReleaseManifest(mainnet({ services: { ...services, [name]: value } }), 'mainnet'),
      new RegExp(`^Error: Release manifest services\\.${name} must be an https URL on a public host for ton:mainnet`), `${name} ${value}`);
  assert.throws(() => parseRuntimeReleaseManifest(mainnet(), 'testnet'),
    /^Error: Release manifest network mismatch: TON_NETWORK=testnet but the manifest names ton:mainnet$/);
  // Testnet manifests keep their faucet and their testnet origin.
  assert.equal(parseRuntimeReleaseManifest(base, 'testnet').contracts.TestnetFaucet?.address, base.contracts.TestnetFaucet?.address);
}

const faucetRoutes = ['/api/indexer/v1/faucet/operation-evidence', '/api/indexer/v1/faucet/recovery-evidence', '/api/indexer/v1/t3/faucet-proof-session'];
async function faucetRoutesAbsentOnMainnet() {
  const unavailable = async () => { throw Error('faucet evidence must not be read'); };
  for (const network of ['testnet', 'mainnet'] as const) {
    const manifest = network === 'mainnet'
      ? runtimeManifestFixture({ network: 'ton:mainnet', globalId: -239, releaseId: `mainnet-unit-${'b'.repeat(12)}`,
        services: { indexer: 'https://indexer.mainnet.invalid/api/indexer', tonRpc: 'https://rpc.mainnet.invalid/jsonRPC',
          platform: 'https://indexer.mainnet.invalid/api/platform' } })
      : runtimeManifestFixture();
    const bundle = buildRuntimeManifestBundle(manifest), app = Fastify();
    registerRoutes(app, { network }, {} as IndexerService, undefined, undefined, undefined, undefined, bundle.contracts, bundle.metadata,
      { source: {} as any, orders: { page: unavailable, faucetOperationEvidence: unavailable, faucetRecoveryEvidence: unavailable, faucetProofSession: unavailable } as any });
    try {
      const unknown = await app.inject({ method: 'POST', url: '/api/indexer/v1/faucet/no-such-route', payload: {} });
      assert.equal(unknown.statusCode, 404);
      const endpoints = (await app.inject('/api/indexer/v1/service-info')).json().endpoints;
      const paths = (await app.inject('/api/indexer/v1/openapi.json')).json().paths;
      const direct = (buildOpenApi({ network } as any, bundle.metadata) as any).paths;
      for (const url of faucetRoutes) {
        const response = await app.inject({ method: 'POST', url, payload: {} });
        if (network === 'mainnet') {
          assert.equal(response.statusCode, 404, `${url} must not exist on mainnet`);
          assert.deepEqual(response.json(), unknown.json(), `${url} answers exactly like an unknown route on mainnet`);
          assert.equal(app.hasRoute({ method: 'POST', url }), false);
          assert.equal(paths[url], undefined, `${url} is absent from the mainnet OpenAPI document`);
          assert.equal(direct[url], undefined);
        } else {
          assert.notEqual(response.statusCode, 404, `${url} stays on testnet`);
          assert(paths[url] && direct[url], `${url} stays documented on testnet`);
        }
      }
      for (const name of ['faucetOperationEvidence', 'faucetRecoveryEvidence', 'faucetProofSession'])
        assert.equal(name in endpoints, network !== 'mainnet', `service-info ${name} on ${network}`);
    } finally { await app.close(); }
  }
}

function proxyTemplate() {
  const template = readFileSync(join(root, 'config/nginx-indexer.conf'), 'utf8');
  assert.doesNotMatch(template, /tonswap\.org|https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i, 'the template names no deployment origin');
  assert.deepEqual([...new Set([...template.matchAll(/\{\{([A-Z_]+)\}\}/g)].map(match => match[1]))].sort(), [...PROXY_TEMPLATE_VARIABLES].sort());
  const values = { PUBLIC_MOUNT: '/api/indexer', LISTEN: '127.0.0.1:8443', BACKEND: '127.0.0.1:8787', ERROR_ROOT: '/srv/tonswap/proxy-error',
    ALLOW_ORIGIN: 'https://app.mainnet.invalid' };
  const rendered = renderProxyTemplate(template, values, 'mainnet');
  assert.doesNotMatch(rendered, /\{\{/);
  assert.match(rendered, /"https:\/\/app\.mainnet\.invalid" "https:\/\/app\.mainnet\.invalid";/);
  assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: undefined as unknown as string }, 'mainnet'),
    /^Error: ALLOW_ORIGIN must be set to the exact https browser origin of the web app before the proxy template is rendered\.$/);
  for (const origin of ['*', 'http://app.mainnet.invalid', 'https://app.mainnet.invalid/', 'https://app.mainnet.invalid" "x'])
    assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: origin }, 'testnet'), /^Error: ALLOW_ORIGIN /, origin);
  for (const origin of ['https://test.tonswap.org', 'https://localhost:5173'])
    assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: origin }, 'mainnet'),
      /^Error: ALLOW_ORIGIN must not name a local, test or testnet host .* for mainnet\.$/, origin);
  assert.match(renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: 'https://test.tonswap.org' }, 'testnet'), /"https:\/\/test\.tonswap\.org"/);
  for (const [name, value] of [['PUBLIC_MOUNT', '/api/indexer/'], ['LISTEN', '8443'], ['BACKEND', '10.0.0.5:8787'], ['ERROR_ROOT', 'relative/dir']] as const)
    assert.throws(() => renderProxyTemplate(template, { ...values, [name]: value }, 'mainnet'), new RegExp(`^Error: ${name} `), `${name} ${value}`);
}

async function main() {
  configRefusals();
  manifestRefusals();
  await faucetRoutesAbsentOnMainnet();
  proxyTemplate();
  console.log('Mainnet production configuration: explicit mode, lite-server pool, exact https origins and database; mainnet manifest services and faucet refused; faucet routes absent on mainnet; proxy origin rendered from configuration.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
