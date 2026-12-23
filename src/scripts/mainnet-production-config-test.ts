import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { loadConfig } from '../config';
import { mainnetHostProblem } from '../config/mainnetValues';
import { mainnetHostCases } from './mainnet-host-cases';
import { renderProxyTemplate, PROXY_TEMPLATE_VARIABLES } from '../config/proxyTemplate';
import { parseRuntimeReleaseManifest } from '../config/runtimeManifest';
import { buildRuntimeManifestBundle } from '../config/releaseManifest';
import { registerRoutes } from '../api/routes';
import { buildOpenApi } from '../api/openapi';
import type { IndexerService } from '../indexerService';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import './startup-manifest-transport-test';

// Mainnet (global id -239) has no default for a value that differs between networks. Every value below is a shape:
// documentation hosts and documentation addresses, never a deployment value.
const root = resolve(__dirname, '../..');
const key = Buffer.alloc(32, 7).toString('base64');
const mainnetEnv: Record<string, string> = {
  TON_NETWORK: 'mainnet', INDEXER_MODE: 'production',
  LITESERVER_POOL_MAINNET: `192.0.2.10:30310:${key}`,
  CORS_ALLOW_ORIGINS: 'https://app.mainnet.example',
  INDEXER_DATABASE_URL: 'postgresql://indexer@db.mainnet.example/tonswap',
  INDEXER_EDGE_KEY: 'synthetic-edge-key-for-the-config-test-only-000',
};
const touched = ['TON_NETWORK', 'INDEXER_MODE', 'LITESERVER_POOL_MAINNET', 'LITESERVER_POOL_TESTNET', 'LITESERVER_POOL_LOCALNET',
  'CORS_ENABLED', 'CORS_ALLOW_ORIGIN', 'CORS_ALLOW_ORIGINS', 'INDEXER_DATABASE_URL', 'INDEXER_DATABASE_URL_FILE', 'INDEXER_DATABASE_TLS', 'INDEXER_DATABASE_CA_FILE', 'RATE_LIMIT_ENABLED', 'PORT',
  'HOST', 'INDEXER_EDGE_KEY', 'INDEXER_EDGE_KEY_FILE'];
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
/** Public origins of the shapes a deployment uses (apex, app/api, words containing "test", IPFS CID label, punycode, port). */
const PUBLIC_ORIGIN_SHAPES = ['https://mainnet.example', 'https://app.mainnet.example', 'https://api.mainnet.example',
  'https://attestation.mainnet.example', 'https://latest.mainnet.example', 'https://contest.mainnet.example', 'https://testing.mainnet.example',
  'https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.gateway.mainnet.example',
  'https://xn--80ak6aa92e.mainnet.example', 'https://app.mainnet.example.', 'https://app.mainnet.example:8443', 'https://203.0.113.7'];

function configRefusals() {
  const loaded = withEnv(mainnetEnv, loadConfig);
  assert.equal(loaded.network, 'mainnet'); assert.equal(loaded.mode, 'production');
  assert.equal(loaded.liteserverPool, mainnetEnv.LITESERVER_POOL_MAINNET);
  assert.deepEqual(loaded.corsAllowOrigins, ['https://app.mainnet.example']);
  assert.equal(loaded.corsAllowOrigin, '', 'mainnet never falls back to a wildcard or single configured origin');
  // The mainnet database is on another host: the connection is encrypted and verified, and nothing weaker starts.
  assert.equal(loaded.databaseUrl, `${mainnetEnv.INDEXER_DATABASE_URL}?sslmode=verify-full`);
  const clear = /^Error: INDEXER_DATABASE_TLS=off, or a database URL whose sslmode is not verify-full, is refused when TON_NETWORK=mainnet and the database is on another host: use INDEXER_DATABASE_TLS=verify \(the default there\)\.$/;
  refuses({ ...mainnetEnv, INDEXER_DATABASE_TLS: 'off' }, clear, 'remote database in clear');
  for (const sslmode of ['disable', 'prefer', 'require', 'verify-ca'])
    refuses({ ...mainnetEnv, INDEXER_DATABASE_URL: `${mainnetEnv.INDEXER_DATABASE_URL}?sslmode=${sslmode}` }, clear, `remote database at sslmode=${sslmode}`);
  refuses({ ...mainnetEnv, INDEXER_DATABASE_URL: `${mainnetEnv.INDEXER_DATABASE_URL}?ssl=true` }, clear, 'remote database with TLS but no verification mode');
  assert.equal(withEnv({ ...mainnetEnv, INDEXER_DATABASE_URL: `${mainnetEnv.INDEXER_DATABASE_URL}?sslmode=verify-full` }, loadConfig).databaseUrl,
    `${mainnetEnv.INDEXER_DATABASE_URL}?sslmode=verify-full`);
  // A database on this host (loopback or a Unix socket) never crosses a network, so it may connect in clear.
  for (const local of ['postgresql://indexer@127.0.0.1/tonswap', 'postgresql://indexer@localhost/tonswap', 'postgresql:///tonswap?host=%2Fvar%2Frun%2Fpostgresql'])
    assert.equal(withEnv({ ...mainnetEnv, INDEXER_DATABASE_URL: local, INDEXER_DATABASE_TLS: 'off' }, loadConfig).databaseUrl, local);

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
    ['http://app.mainnet.example', /must be an https origin/],
    ['https://app.mainnet.example/', /must be a bare origin/],
    ['https://app.mainnet.example/swap', /must be a bare origin/],
    ['https://test.tonswap.org', /must name a public mainnet host \(test\.tonswap\.org\)/],
    ['https://testnet.app.invalid', /must name a public mainnet host/],
    ['https://localhost:5173', /must name a public mainnet host \(localhost\)/],
    ['https://127.0.0.1', /must name a public mainnet host/],
    ['https://[::1]:8443', /must name a public mainnet host/],
    // A fully qualified loopback name, private, shared and link-local literals and IPv4-mapped loopback are local too.
    ['https://localhost.', /must name a public mainnet host \(localhost\)/],
    ['https://app.localhost.', /must name a public mainnet host \(app\.localhost\)/],
    ['https://10.0.0.1', /must name a public mainnet host \(10\.0\.0\.1\)/],
    ['https://192.168.1.10', /must name a public mainnet host \(192\.168\.1\.10\)/],
    ['https://172.16.4.2', /must name a public mainnet host \(172\.16\.4\.2\)/],
    ['https://100.64.0.1', /must name a public mainnet host \(100\.64\.0\.1\)/],
    ['https://169.254.1.1', /must name a public mainnet host \(169\.254\.1\.1\)/],
    ['https://[fd00::1]', /must name a public mainnet host \(fd00::1\)/],
    ['https://[fe80::1]', /must name a public mainnet host \(fe80::1\)/],
    ['https://[::ffff:7f00:1]', /must name a public mainnet host \(::ffff:7f00:1\)/],
    // Browsers send origins lower-case and without the default port, so other spellings would never match.
    ['https://App.mainnet.example', /must be a bare origin as browsers send it \(https:\/\/app\.mainnet\.example\)/],
    ['https://app.mainnet.example:443', /must be a bare origin as browsers send it \(https:\/\/app\.mainnet\.example\)/],
  ] as const) {
    const sentence = new RegExp(`^Error: CORS_ALLOW_ORIGINS entry ${JSON.stringify(entry).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} ${problem.source}.* when TON_NETWORK=mainnet\\.$`);
    refuses({ ...mainnetEnv, CORS_ALLOW_ORIGINS: `https://app.mainnet.example,${entry}` }, sentence, `origin ${entry}`);
  }
  // Shapes a real deployment can use are admitted: the rule reads whole labels, not letters inside a longer word.
  for (const origin of PUBLIC_ORIGIN_SHAPES) {
    const admitted = withEnv({ ...mainnetEnv, CORS_ALLOW_ORIGINS: origin }, loadConfig);
    assert.deepEqual(admitted.corsAllowOrigins, [origin], `origin ${origin} is a public mainnet origin`);
  }
  for (const single of ['*', 'reflect', 'https://app.mainnet.example'])
    refuses({ ...mainnetEnv, CORS_ALLOW_ORIGIN: single },
      /^Error: CORS_ALLOW_ORIGIN must not be set when TON_NETWORK=mainnet; list the exact browser origins in CORS_ALLOW_ORIGINS\.$/, `single ${single}`);
  const proxyOnly = withEnv({ ...mainnetEnv, CORS_ALLOW_ORIGINS: undefined, CORS_ENABLED: 'false' }, loadConfig);
  assert.equal(proxyOnly.corsEnabled, false, 'an explicit CORS_ENABLED=false leaves CORS to the proxy alone');
  assert.equal(proxyOnly.corsAllowOrigin, '');

  const database = /^Error: INDEXER_DATABASE_URL \(or INDEXER_DATABASE_URL_FILE\) must name the mainnet ledger database when TON_NETWORK=mainnet\.$/;
  refuses({ ...mainnetEnv, INDEXER_DATABASE_URL: undefined }, database, 'database unset');

  // Behind the proxy (the indexer on loopback) only the edge key gives each visitor a bucket of its own.
  const edge = /^Error: INDEXER_EDGE_KEY \(or INDEXER_EDGE_KEY_FILE\) must be set when TON_NETWORK=mainnet and the indexer listens on loopback behind the proxy; without it every visitor shares one rate-limit bucket\.$/;
  for (const host of [undefined, '127.0.0.1', '127.0.0.2', 'localhost', '::1', '[::1]'])
    refuses({ ...mainnetEnv, INDEXER_EDGE_KEY: undefined, HOST: host }, edge, `edge key unset on ${host ?? 'the default host'}`);
  assert.equal(withEnv({ ...mainnetEnv, INDEXER_EDGE_KEY: undefined, HOST: '0.0.0.0' }, loadConfig).edgeKey, undefined,
    'an indexer that faces visitors directly keys them by their own socket address');
  assert.equal(withEnv(mainnetEnv, loadConfig).edgeKey, mainnetEnv.INDEXER_EDGE_KEY);

  // Testnet keeps its development defaults exactly.
  const testnet = withEnv({}, loadConfig);
  assert.equal(testnet.network, 'testnet'); assert.equal(testnet.mode, 'dev'); assert.equal(testnet.corsEnabled, true);
  assert.equal(testnet.corsAllowOrigin, '*'); assert.deepEqual(testnet.corsAllowOrigins, []);
  assert.equal(testnet.liteserverPool, undefined); assert.equal(testnet.databaseUrl, undefined);
  const testnetWithPool = withEnv({ TON_NETWORK: 'testnet', LITESERVER_POOL_TESTNET: mainnetEnv.LITESERVER_POOL_MAINNET, CORS_ALLOW_ORIGIN: 'reflect' }, loadConfig);
  assert.equal(testnetWithPool.liteserverPool, mainnetEnv.LITESERVER_POOL_MAINNET); assert.equal(testnetWithPool.corsAllowOrigin, 'reflect');
}

function manifestRefusals() {
  const services = { indexer: 'https://indexer.mainnet.example/api/indexer', tonRpc: 'https://rpc.mainnet.example/jsonRPC',
    platform: 'https://indexer.mainnet.example/api/platform' };
  const base = runtimeManifestFixture();
  const mainnet = (overrides: Record<string, unknown> = {}) => runtimeManifestFixture({ network: 'ton:mainnet', globalId: -239,
    releaseId: `mainnet-unit-${'b'.repeat(12)}`, services, ...overrides });
  assert.equal(parseRuntimeReleaseManifest(mainnet(), 'mainnet').network, 'ton:mainnet');
  assert.throws(() => parseRuntimeReleaseManifest(mainnet({ contracts: { ...mainnet().contracts, TestnetFaucet: base.contracts.TestnetFaucet } }), 'mainnet'),
    /^Error: Release manifest for ton:mainnet must not name a TestnetFaucet contract\.$/);
  assert.throws(() => parseRuntimeReleaseManifest(mainnet({ contracts: { ...mainnet().contracts, WrappedGram: base.contracts.WrappedGram } }), 'mainnet'),
    /contracts\.WrappedGram is not a mainnet role/);
  // Plain http on a public host is already invalid on every network; on mainnet loopback http and test hosts are too.
  assert.throws(() => parseRuntimeReleaseManifest(mainnet({ services: { ...services, indexer: 'http://indexer.mainnet.example/api/indexer' } }), 'mainnet'),
    /^Error: Release manifest is invalid: services/);
  for (const [name, value] of [['indexer', 'http://127.0.0.1:8081/api/indexer'],
    ['tonRpc', 'https://testnet.toncenter.com/api/v2/jsonRPC'], ['platform', 'https://test.tonswap.org/api/platform'],
    ['platform', 'http://localhost:8090'], ['indexer', 'https://10.0.0.5/api/indexer'], ['tonRpc', 'https://localhost./jsonRPC'],
    ['platform', 'https://[fd00::5]/api/platform']] as const)
    assert.throws(() => parseRuntimeReleaseManifest(mainnet({ services: { ...services, [name]: value } }), 'mainnet'),
      new RegExp(`^Error: Release manifest services\\.${name} must be an https URL on a public host for ton:mainnet`), `${name} ${value}`);
  for (const origin of PUBLIC_ORIGIN_SHAPES) {
    const shaped = { indexer: `${origin}/api/indexer`, tonRpc: `${origin}/jsonRPC`, platform: `${origin}/api/platform` };
    assert.equal(parseRuntimeReleaseManifest(mainnet({ services: shaped }), 'mainnet').services.indexer, shaped.indexer, `services on ${origin}`);
  }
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
        services: { indexer: 'https://indexer.mainnet.example/api/indexer', tonRpc: 'https://rpc.mainnet.example/jsonRPC',
          platform: 'https://indexer.mainnet.example/api/platform' } })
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
      // Every other method and sub-path answers like an unknown route too, and the document names no faucet schema.
      if (network === 'mainnet') {
        for (const url of [...faucetRoutes, ...faucetRoutes.map(route => `${route}/x`), '/api/indexer/v1/faucet'])
          for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] as const) {
            const response = await app.inject({ method, url, payload: method === 'PUT' || method === 'PATCH' ? {} : undefined });
            const other = await app.inject({ method, url: '/api/indexer/v1/no-such-route', payload: method === 'PUT' || method === 'PATCH' ? {} : undefined });
            assert.deepEqual([response.statusCode, response.body], [other.statusCode, other.body], `${method} ${url} answers like an unknown route`);
          }
        const document = (await app.inject('/api/indexer/v1/openapi.json')).body;
        assert.doesNotMatch(document, /faucet/i, 'the mainnet OpenAPI document names no faucet route or schema');
      }
    } finally { await app.close(); }
  }
}

function proxyTemplate() {
  const template = readFileSync(join(root, 'config/nginx-indexer.conf'), 'utf8');
  assert.doesNotMatch(template, /tonswap\.org|https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i, 'the template names no deployment origin');
  assert.deepEqual([...new Set([...template.matchAll(/\{\{([A-Z_]+)\}\}/g)].map(match => match[1]))].sort(), [...PROXY_TEMPLATE_VARIABLES].sort());
  const values = { PUBLIC_MOUNT: '/api/indexer', LISTEN: '127.0.0.1:8443', BACKEND: '127.0.0.1:8787', ERROR_ROOT: '/srv/tonswap/proxy-error',
    ALLOW_ORIGIN: 'https://app.mainnet.example' };
  const rendered = renderProxyTemplate(template, values, 'mainnet');
  assert.doesNotMatch(rendered, /\{\{/);
  assert.match(rendered, /"https:\/\/app\.mainnet\.example" "https:\/\/app\.mainnet\.example";/);
  assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: undefined as unknown as string }, 'mainnet'),
    /^Error: ALLOW_ORIGIN must be set to the exact https browser origin of the web app before the proxy template is rendered\.$/);
  for (const origin of ['*', 'http://app.mainnet.example', 'https://app.mainnet.example/', 'https://app.mainnet.example" "x'])
    assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: origin }, 'testnet'), /^Error: ALLOW_ORIGIN /, origin);
  for (const origin of ['https://test.tonswap.org', 'https://localhost:5173', 'https://localhost.', 'https://10.0.0.1', 'https://[fd00::1]'])
    assert.throws(() => renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: origin }, 'mainnet'),
      /^Error: ALLOW_ORIGIN must name a public mainnet host .* for mainnet\.$/, origin);
  for (const origin of PUBLIC_ORIGIN_SHAPES)
    assert.match(renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: origin }, 'mainnet'), new RegExp(`"${origin.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}"`), origin);
  assert.match(renderProxyTemplate(template, { ...values, ALLOW_ORIGIN: 'https://test.tonswap.org' }, 'testnet'), /"https:\/\/test\.tonswap\.org"/);
  for (const [name, value] of [['PUBLIC_MOUNT', '/api/indexer/'], ['LISTEN', '8443'], ['BACKEND', '10.0.0.5:8787'], ['ERROR_ROOT', 'relative/dir']] as const)
    assert.throws(() => renderProxyTemplate(template, { ...values, [name]: value }, 'mainnet'), new RegExp(`^Error: ${name} `), `${name} ${value}`);
}

/** The started process prints the refusal as one sentence on stderr and exits 1: no stack trace for the operator. */
function startRefusalIsOneSentence(testnetManifest: string) {
  const entry = join(root, 'src/index.ts');
  for (const [env, sentence] of [
    [{ TON_NETWORK: 'mainnet' }, 'INDEXER_MODE must be set to production when TON_NETWORK=mainnet.'],
    [{ ...mainnetEnv, INDEXER_RELEASE_MANIFEST: testnetManifest }, `Failed to read release manifest at ${testnetManifest}: Release manifest network mismatch: TON_NETWORK=mainnet but the manifest names ton:testnet`],
    [mainnetEnv, 'INDEXER_RELEASE_MANIFEST is required'],
    [{ ...mainnetEnv, INDEXER_EDGE_KEY: undefined }, 'INDEXER_EDGE_KEY (or INDEXER_EDGE_KEY_FILE) must be set when TON_NETWORK=mainnet and the indexer listens on loopback behind the proxy; without it every visitor shares one rate-limit bucket.'],
  ] as const) {
    const childEnv: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    for (const [name, value] of Object.entries(env)) if (value !== undefined) childEnv[name] = value;
    const started = spawnSync(process.execPath, ['--import', 'tsx', entry], { cwd: root, env: childEnv, encoding: 'utf8', timeout: 120_000 });
    assert.equal(started.status, 1, `the refused start exits 1 (${started.stderr})`);
    assert.equal(started.stderr, `indexer configuration refused: ${sentence}\n`, 'the refusal is one sentence without a stack trace');
    assert.equal(started.stdout, '');
  }
}

async function main() {
  for (const [result, hosts] of Object.entries(mainnetHostCases)) {
    for (const host of hosts) assert.equal(mainnetHostProblem(new URL(`https://${host}`).hostname) === undefined, result === 'accept', host);
  }
  configRefusals();
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'indexer-refused-'));
  try {
    const manifest = join(directory, 'testnet.json');
    writeFileSync(manifest, JSON.stringify(runtimeManifestFixture()));
    startRefusalIsOneSentence(manifest);
  } finally { rmSync(directory, { recursive: true, force: true }); }
  manifestRefusals();
  await faucetRoutesAbsentOnMainnet();
  proxyTemplate();
  console.log('Mainnet production configuration: explicit mode, lite-server pool, exact https origins and database; mainnet manifest services and faucet refused; faucet routes absent on mainnet; proxy origin rendered from configuration.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
