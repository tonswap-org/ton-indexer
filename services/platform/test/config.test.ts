import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createECDH } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { mainnetHostCases } from '../../../src/scripts/mainnet-host-cases.js';
import { PushSender } from '../src/push.js';
import { encrypt, decrypt } from '../src/crypto.js';
import { currentNativeDexManifest, signDexManifest } from './dexFixtures.js';
import { workTimeout } from '../vitest.config.js';
const environment = { DATABASE_URL: 'postgres://localhost/tonswap', DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
  APP_ORIGIN: 'https://app.example.test', PLATFORM_URL: 'https://app.example.test/platform' };
describe('secure service configuration', () => {
  it.each(['GOVERNANCE_CONTRACT_TESTNET', 'GOVERNANCE_CONTRACT_MAINNET'])('rejects removed unpinned Governance configuration %s', name => {
    expect(() => loadConfig({ ...environment, [name]: `0:${'7'.repeat(64)}` })).toThrow('Governance identity comes only from INDEXER_RELEASE_MANIFEST');
  });
  it('checks prices every 15 seconds by default within the current oracle freshness window', () => {
    expect(loadConfig(environment).priceSeconds).toBe(15);
    expect(loadConfig({ ...environment, PRICE_SECONDS: '15' }).priceSeconds).toBe(15);
    expect(loadConfig({ ...environment, PRICE_SECONDS: '3600' }).priceSeconds).toBe(3600);
    for (const value of ['14', '15.5', '3601'])
      expect(() => loadConfig({ ...environment, PRICE_SECONDS: value })).toThrow();
  });
  it('keeps secure cookies and proxy trust explicit by default', () => {
    expect(loadConfig(environment)).toMatchObject({ cookieSecure: true, cookieSameSite: 'lax', trustLoopbackProxy: false });
    expect(loadConfig({ ...environment, TRUST_LOOPBACK_PROXY: '1', COOKIE_SAME_SITE: 'none' })).toMatchObject({ cookieSecure: true, trustLoopbackProxy: true });
  });
  it('cannot disable secure cookies for a public app or API host', () => {
    expect(() => loadConfig({ ...environment, ALLOW_INSECURE_LOCAL: '1' })).toThrow('limited to localhost');
    const local = { ...environment, APP_ORIGIN: 'http://localhost:3000', PLATFORM_URL: 'http://127.0.0.1:8787', ALLOW_INSECURE_LOCAL: '1' };
    expect(loadConfig(local).cookieSecure).toBe(false);
    expect(() => loadConfig({ ...local, COOKIE_SAME_SITE: 'none' })).toThrow('requires secure HTTPS');
  });
  const keyPair = (scalar: number) => {
    const privateKey = Buffer.alloc(32); privateKey[31] = scalar;
    const pair = createECDH('prime256v1'); pair.setPrivateKey(privateKey);
    return { VAPID_PUBLIC_KEY: pair.getPublicKey().toString('base64url'), VAPID_PRIVATE_KEY: privateKey.toString('base64url'),
      VAPID_SUBJECT: 'mailto:notifications@example.test' };
  };
  const vapid = keyPair(1);
  const error = 'must form one valid canonical P-256 signing key pair';
  it.each(['api', 'worker', 'all'])('admits a valid VAPID pair or explicitly unavailable push in %s mode', mode => {
    expect(new PushSender(loadConfig({ ...environment, PLATFORM_MODE: mode })).available).toBe(false);
    const config = loadConfig({ ...environment, ...vapid, PLATFORM_MODE: mode });
    expect(new PushSender(config).available).toBe(true);
    expect(config.vapidPublicKey).toBe(vapid.VAPID_PUBLIC_KEY);
    expect(config.vapidPrivateKey).toBe(vapid.VAPID_PRIVATE_KEY);
  });
  it.each(['api', 'worker', 'all'])('rejects individually valid keys from different pairs before %s startup', mode => {
    expect(() => loadConfig({ ...environment, ...vapid, PLATFORM_MODE: mode,
      VAPID_PRIVATE_KEY: keyPair(2).VAPID_PRIVATE_KEY })).toThrow(error);
  });
  it.each([
    ['non-base64 input', 'invalid'], ['zero scalar', Buffer.alloc(32).toString('base64url')],
    ['out-of-range scalar', Buffer.alloc(32, 255).toString('base64url')],
    ['short scalar', Buffer.alloc(31, 1).toString('base64url')], ['oversized scalar', Buffer.alloc(33, 1).toString('base64url')],
    ['padded encoding', vapid.VAPID_PRIVATE_KEY + '='], ['noncanonical trailing bits', vapid.VAPID_PRIVATE_KEY.slice(0, -1) + 'F'],
  ])('rejects unusable VAPID private key: %s', (_label, value) => {
    expect(() => loadConfig({ ...environment, ...vapid, VAPID_PRIVATE_KEY: value })).toThrow(error);
  });
  it('rejects an off-curve public point even if its byte length and prefix look valid', () => {
    const invalid = Buffer.alloc(65); invalid[0] = 4;
    expect(() => loadConfig({ ...environment, ...vapid, VAPID_PUBLIC_KEY: invalid.toString('base64url') })).toThrow(error);
  });
  it('reports only configuration names when the pair does not match', () => {
    const other = keyPair(2).VAPID_PRIVATE_KEY;
    try { loadConfig({ ...environment, ...vapid, VAPID_PRIVATE_KEY: other }); expect.fail('invalid pair was accepted'); }
    catch (failure) {
      expect((failure as Error).message).toContain(error);
      expect((failure as Error).message).not.toContain(other);
      expect((failure as Error).message).not.toContain(vapid.VAPID_PUBLIC_KEY);
    }
  });
});

describe('explicit platform secret sources preserve existing consumer behavior', () => {
  const base = fileURLToPath(new URL('../../../.local/secret-source-test-fixtures/', import.meta.url));
  let root: string, sequence: number;
  beforeAll(() => fs.mkdirSync(base, { recursive: true, mode: 0o700 }));
  beforeEach(() => { root = fs.mkdtempSync(join(base, 'config-')); sequence = 0; });
  const file = (value: string) => {
    const path = join(root, `secret-${sequence++}`); fs.writeFileSync(path, value, { flag: 'wx', mode: 0o600 }); return path;
  };
  const names = ['DATABASE_URL', 'DATA_ENCRYPTION_KEY', 'INDEXER_API_KEY', 'TON_RPC_API_KEY',
    'COINGECKO_API_KEY', 'VAPID_PRIVATE_KEY'] as const;
  it('loads each explicit file exactly, retains the VAPID pair and decrypts ciphertext written with the original key', () => {
    const pair = createECDH('prime256v1'); pair.setPrivateKey(Buffer.alloc(32, 0x11));
    const original: NodeJS.ProcessEnv = { ...environment, DATABASE_URL: ' postgres://public-dummy@localhost/fixture\n',
      DATA_ENCRYPTION_KEY: Buffer.alloc(32, 0x42).toString('base64'), INDEXER_API_KEY: ' public-indexer\n',
      TON_RPC_API_KEY: 'public-rpc ', COINGECKO_API_KEY: 'public-archive\r\n',
      VAPID_PRIVATE_KEY: pair.getPrivateKey().toString('base64url'), VAPID_PUBLIC_KEY: pair.getPublicKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:public-fixture@example.test' };
    const oldConfig = loadConfig(original), row = { endpoint: 'https://push.example.test/public-fixture', value: 'public fixture\nsecond line' };
    const ciphertext = encrypt(row, oldConfig.encryptionKey);
    const selected: NodeJS.ProcessEnv = { ...original };
    for (const name of names) { selected[`${name}_FILE`] = file(original[name]!); delete selected[name]; }
    Object.freeze(selected);
    const loaded = loadConfig(selected);
    expect(loaded.databaseUrl).toBe(original.DATABASE_URL);
    expect(loaded.indexerApiKey).toBe(original.INDEXER_API_KEY); expect(loaded.tonRpcApiKey).toBe(original.TON_RPC_API_KEY);
    expect(loaded.coingeckoKey).toBe(original.COINGECKO_API_KEY); expect(loaded.vapidPrivateKey).toBe(original.VAPID_PRIVATE_KEY);
    expect(loaded.vapidPublicKey).toBe(original.VAPID_PUBLIC_KEY); expect(new PushSender(loaded).available).toBe(true);
    expect(loaded.encryptionKey.equals(oldConfig.encryptionKey)).toBe(true); expect(decrypt(ciphertext, loaded.encryptionKey)).toEqual(row);
    for (const name of names) expect(selected[name]).toBeUndefined();
  });
  it.each(names)('rejects %s source conflicts including defined-empty inline values', name => {
    for (const inline of ['', 'public-inline']) {
      const env: NodeJS.ProcessEnv = { ...environment, [name]: inline, [`${name}_FILE`]: file('public-file') };
      expect(() => loadConfig(env)).toThrow(`Configure only one of ${name}`);
    }
  });
  it.each(['INDEXER_API_KEY', 'TON_RPC_API_KEY', 'COINGECKO_API_KEY', 'VAPID_PRIVATE_KEY'] as const)(
    'rejects an explicitly missing or empty %s source instead of treating it as optional absence', name => {
      expect(() => loadConfig({ ...environment, [`${name}_FILE`]: join(root, 'absent') })).toThrow(`${name}_FILE`);
      expect(() => loadConfig({ ...environment, [`${name}_FILE`]: file('') })).toThrow(`${name}_FILE`);
      expect(() => loadConfig({ ...environment, [name]: '' })).toThrow(name);
    });
  it('retains ordinary optional absence and requires both core secrets', () => {
    expect(loadConfig(environment)).toMatchObject({ indexerApiKey: undefined, tonRpcApiKey: undefined, coingeckoKey: undefined, vapidPrivateKey: undefined });
    for (const name of ['DATABASE_URL', 'DATA_ENCRYPTION_KEY']) {
      const env: NodeJS.ProcessEnv = { ...environment }; delete env[name];
      expect(() => loadConfig(env)).toThrow(name);
    }
  });
  it('keeps encryption decoding behavior while retaining strict VAPID encoding and pair validation', () => {
    const encryption = file(`\n${environment.DATA_ENCRYPTION_KEY}\n`);
    expect(loadConfig({ ...environment, DATA_ENCRYPTION_KEY: undefined, DATA_ENCRYPTION_KEY_FILE: encryption }).encryptionKey).toEqual(Buffer.alloc(32));
    expect(() => loadConfig({ ...environment, DATA_ENCRYPTION_KEY: undefined, DATA_ENCRYPTION_KEY_FILE: file('public-not-a-key') })).toThrow('DATA_ENCRYPTION_KEY must be');
    const pair = createECDH('prime256v1'); pair.setPrivateKey(Buffer.alloc(32, 0x11));
    const vapid = { VAPID_PUBLIC_KEY: pair.getPublicKey().toString('base64url'), VAPID_SUBJECT: 'mailto:public-fixture@example.test' };
    expect(() => loadConfig({ ...environment, ...vapid, VAPID_PRIVATE_KEY_FILE: file(pair.getPrivateKey().toString('base64url') + '\n') })).toThrow('must form one valid canonical');
    const other = createECDH('prime256v1'); other.setPrivateKey(Buffer.alloc(32, 0x22));
    expect(() => loadConfig({ ...environment, ...vapid, VAPID_PRIVATE_KEY_FILE: file(other.getPrivateKey().toString('base64url')) })).toThrow('must form one valid canonical');
  });
});

describe('mainnet has no development or testnet default', () => {
  // Shapes only: documentation hosts, never deployment values.
  const base = fileURLToPath(new URL('../../../.local/secret-source-test-fixtures/', import.meta.url));
  const services = { indexer: 'https://indexer.mainnet.example/api/indexer', tonRpc: 'https://rpc.mainnet.example/jsonRPC',
    platform: 'https://app.mainnet.example/api/platform' };
  let manifestPath: string, testnetManifestPath: string;
  beforeAll(() => {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const directory = fs.mkdtempSync(join(base, 'mainnet-'));
    const native = currentNativeDexManifest();
    const mainnet = signDexManifest({ ...native, network: 'ton:mainnet', globalId: -239,
      releaseId: `mainnet-schema-${native.source.build.slice(0, 12)}`, services });
    manifestPath = join(directory, 'mainnet-release.json'); fs.writeFileSync(manifestPath, JSON.stringify(mainnet));
    testnetManifestPath = join(directory, 'testnet-release.json'); fs.writeFileSync(testnetManifestPath, JSON.stringify(native));
  });
  const mainnet = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { DATABASE_URL: 'postgres://localhost/tonswap', DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      NETWORKS: 'mainnet', APP_ORIGIN: 'https://app.mainnet.example', PLATFORM_URL: services.platform,
      INDEXER_URL_MAINNET: `${services.indexer}/v1`, TON_RPC_URL_MAINNET: services.tonRpc, INDEXER_RELEASE_MANIFEST: manifestPath, ...overrides };
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    return env;
  };
  it('starts with explicit public mainnet values and the mainnet release', () => {
    const loaded = loadConfig(mainnet());
    expect(loaded).toMatchObject({ networks: ['mainnet'], appOrigins: ['https://app.mainnet.example'], platformUrl: services.platform,
      indexerUrls: { mainnet: `${services.indexer}/v1` }, tonRpcUrls: { mainnet: services.tonRpc }, cookieSecure: true });
    expect(loaded.dexRelease).toMatchObject({ network: 'mainnet', indexerUrl: `${services.indexer}/v1` });
  });
  it.each(mainnetHostCases.refuse)('refuses mainnet host %s', host => {
    expect(() => loadConfig(mainnet({ APP_ORIGIN: `https://${host}` }))).toThrow(/APP_ORIGIN entry/);
  });
  it.each(mainnetHostCases.accept)('accepts mainnet host %s', host => {
    expect(loadConfig(mainnet({ APP_ORIGIN: `https://${host}` })).appOrigins).toEqual([new URL(`https://${host}`).origin]);
  });
  it('refuses a reserved mainnet indexer host even when the manifest matches', () => {
    const source = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const indexer = 'https://indexer.invalid/api/indexer';
    const path = join(dirname(manifestPath), 'reserved-indexer.json');
    fs.writeFileSync(path, JSON.stringify(signDexManifest({ ...source, services: { ...services, indexer } })));
    expect(() => loadConfig(mainnet({ INDEXER_RELEASE_MANIFEST: path, INDEXER_URL_MAINNET: indexer + '/v1' })))
      .toThrow('DEX manifest services.indexer must name a public mainnet host (indexer.invalid)');
  });
  it('connects to a database on another host only over verified TLS', () => {
    const remote = 'postgres://platform@db.mainnet.example/tonswap', refusal = 'DATABASE_TLS=off, or a database URL whose sslmode is not verify-full, is refused when NETWORKS includes mainnet and the database is on another host: use DATABASE_TLS=verify (the default there).';
    expect(new URL(loadConfig(mainnet({ DATABASE_URL: remote })).databaseUrl).searchParams.get('sslmode')).toBe('verify-full');
    expect(() => loadConfig(mainnet({ DATABASE_URL: remote, DATABASE_TLS: 'off' }))).toThrow(refusal);
    for (const sslmode of ['disable', 'prefer', 'require', 'verify-ca']) expect(() => loadConfig(mainnet({ DATABASE_URL: `${remote}?sslmode=${sslmode}` }))).toThrow(refusal);
    expect(() => loadConfig(mainnet({ DATABASE_URL: `${remote}?ssl=true` }))).toThrow(refusal);
    expect(loadConfig(mainnet({ DATABASE_URL: `${remote}?sslmode=verify-full` })).databaseUrl).toBe(`${remote}?sslmode=verify-full`);
    // A database on this host never crosses a network; testnet keeps the operator's switch.
    expect(loadConfig(mainnet({ DATABASE_URL: 'postgres://localhost/tonswap', DATABASE_TLS: 'off' })).databaseUrl).toBe('postgres://localhost/tonswap');
    expect(loadConfig({ ...environment, DATABASE_URL: remote, DATABASE_TLS: 'off' }).databaseUrl).toBe(remote);
  });
  it('listens on loopback unless the operator supplies a host', () => {
    for (const env of [environment, mainnet()]) {
      expect(loadConfig(env).host).toBe('127.0.0.1');
      expect(loadConfig({ ...env, HOST: '' }).host).toBe('127.0.0.1');
      expect(loadConfig({ ...env, HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
    }
  });
  it.each([
    ['APP_ORIGIN', { APP_ORIGIN: undefined }, 'APP_ORIGIN must list the exact https origins of the mainnet web app when NETWORKS includes mainnet.'],
    ['APP_ORIGIN testnet host', { APP_ORIGIN: 'https://test.tonswap.org' }, 'APP_ORIGIN entry https://test.tonswap.org must name a public mainnet host (test.tonswap.org) when NETWORKS includes mainnet.'],
    ['APP_ORIGIN loopback', { APP_ORIGIN: 'https://localhost:3000' }, 'APP_ORIGIN entry https://localhost:3000 must name a public mainnet host (localhost)'],
    ['PLATFORM_URL', { PLATFORM_URL: undefined }, 'PLATFORM_URL must be the public https URL of the mainnet platform, including its proxy mount, when NETWORKS includes mainnet.'],
    ['PLATFORM_URL testnet host', { PLATFORM_URL: 'https://test.tonswap.org/api/platform' }, 'PLATFORM_URL must name a public mainnet host (test.tonswap.org) when NETWORKS includes mainnet.'],
    ['ALLOW_INSECURE_LOCAL', { ALLOW_INSECURE_LOCAL: '1' }, 'ALLOW_INSECURE_LOCAL must not be set when NETWORKS includes mainnet.'],
    ['INDEXER_RELEASE_MANIFEST', { INDEXER_RELEASE_MANIFEST: undefined }, 'INDEXER_RELEASE_MANIFEST must name the mainnet release manifest when NETWORKS includes mainnet.'],
    ['testnet release', { NETWORKS: 'testnet,mainnet', INDEXER_URL_MAINNET: undefined, INDEXER_URL_TESTNET: 'https://indexer.example.test/api/indexer/v1', INDEXER_RELEASE_MANIFEST: undefined },
      'INDEXER_RELEASE_MANIFEST must name the mainnet release manifest when NETWORKS includes mainnet.'],
    ['INDEXER_URL_MAINNET', { INDEXER_URL_MAINNET: undefined }, 'INDEXER_URL_MAINNET must be the mainnet release indexer (https://indexer.mainnet.example/api/indexer/v1) when NETWORKS includes mainnet.'],
    ['TON_RPC_URL_MAINNET', { TON_RPC_URL_MAINNET: undefined }, 'TON_RPC_URL_MAINNET must be the https JSON-RPC endpoint of TON mainnet when NETWORKS includes mainnet.'],
    ['TON_RPC_URL_MAINNET testnet host', { TON_RPC_URL_MAINNET: 'https://testnet.toncenter.com/api/v2/jsonRPC' }, 'TON_RPC_URL_MAINNET must name a public mainnet host (testnet.toncenter.com) when NETWORKS includes mainnet.'],
  ])('refuses a missing or development value: %s', (_label, overrides, sentence) => {
    expect(() => loadConfig(mainnet(overrides))).toThrow(sentence);
  });
  it.each([
    ['APP_ORIGIN', 'https://localhost.', 'localhost'], ['APP_ORIGIN', 'https://10.0.0.1', '10.0.0.1'],
    ['APP_ORIGIN', 'https://192.168.1.10', '192.168.1.10'], ['APP_ORIGIN', 'https://[fd00::1]', 'fd00::1'],
    ['APP_ORIGIN', 'https://[::ffff:127.0.0.1]', '::ffff:7f00:1'], ['PLATFORM_URL', 'https://172.16.4.2/api/platform', '172.16.4.2'],
    ['PLATFORM_URL', 'https://app.localhost./api/platform', 'app.localhost'], ['TON_RPC_URL_MAINNET', 'https://169.254.1.1/jsonRPC', '169.254.1.1'],
    ['TON_RPC_URL_MAINNET', 'https://[fe80::1]/jsonRPC', 'fe80::1'],
  ])('refuses a private address or a fully qualified loopback name in %s: %s', (name, value, host) => {
    expect(() => loadConfig(mainnet({ [name]: value }))).toThrow(`must name a public mainnet host (${host}) when NETWORKS includes mainnet.`);
  });
  it.each([
    'https://mainnet.example', 'https://api.mainnet.example', 'https://attestation.mainnet.example', 'https://latest.mainnet.example',
    'https://contest.mainnet.example', 'https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.gateway.mainnet.example',
    'https://xn--80ak6aa92e.mainnet.example', 'https://App.Mainnet.Example:443', 'https://app.mainnet.example:8443', 'https://203.0.113.7',
  ])('admits a public web app origin a deployment can use: %s', origin => {
    expect(loadConfig(mainnet({ APP_ORIGIN: `https://app.mainnet.example,${origin}` })).appOrigins).toEqual(['https://app.mainnet.example', new URL(origin).origin]);
  });
  it.each([
    ['PLATFORM_URL', 'not a url', 'PLATFORM_URL must be the public https URL of the mainnet platform, including its proxy mount, when NETWORKS includes mainnet.'],
    ['PLATFORM_URL', 'http://app.mainnet.example/api/platform', 'PLATFORM_URL must be the public https URL of the mainnet platform, including its proxy mount, when NETWORKS includes mainnet.'],
    ['TON_RPC_URL_MAINNET', 'rpc.mainnet.example/jsonRPC', 'TON_RPC_URL_MAINNET must be the https JSON-RPC endpoint of TON mainnet when NETWORKS includes mainnet.'],
    ['NETWORKS', 'testnet, mainnet', 'NETWORKS must list mainnet, testnet or both, separated by commas without spaces (got "testnet, mainnet").'],
    ['NETWORKS', 'Mainnet', 'NETWORKS must list mainnet, testnet or both, separated by commas without spaces (got "Mainnet").'],
  ])('names the setting when %s is malformed: %s', (name, value, sentence) => {
    expect(() => loadConfig(mainnet({ [name]: value }))).toThrow(sentence);
  });
  it('prints a start-up refusal as one sentence and exits 1, without a stack trace', () => {
    const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    // Starting the service under tsx until it refuses its configuration takes 0.93-1.03 s of CPU (measured 2026-12-20).
    const started = spawnSync(process.execPath, ['--import', 'tsx', main], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: workTimeout(1_200),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...mainnet({ APP_ORIGIN: undefined }) } as NodeJS.ProcessEnv });
    expect(started.stderr).toBe('platform configuration refused: APP_ORIGIN must list the exact https origins of the mainnet web app when NETWORKS includes mainnet.\n');
    expect(started.status).toBe(1);
  }, workTimeout(1_300)); // the start-up above and this test's own checks; spawnSync holds the test's clock until it returns
  it('refuses a testnet release manifest for mainnet and keeps testnet defaults unchanged', () => {
    expect(() => loadConfig(mainnet({ INDEXER_RELEASE_MANIFEST: testnetManifestPath, INDEXER_URL_MAINNET: undefined })))
      .toThrow('INDEXER_RELEASE_MANIFEST must name the mainnet release manifest when NETWORKS includes mainnet.');
    expect(loadConfig({ DATABASE_URL: 'postgres://localhost/tonswap', DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      APP_ORIGIN: 'http://localhost:3000', PLATFORM_URL: 'http://localhost:8787', ALLOW_INSECURE_LOCAL: '1' })).toMatchObject({ networks: ['testnet'], cookieSecure: false });
  });
});

describe('deployment mount', () => {
  it('serves the platform at the mount the README and the release manifests name', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const proxy = fs.readFileSync(join(root, 'deploy/nginx.conf'), 'utf8'), readme = fs.readFileSync(join(root, 'README.md'), 'utf8');
    const locations = [...proxy.matchAll(/^\s*location\s+(\S+)\s*\{/gm)].map(match => match[1]);
    expect(locations).toEqual(['/api/platform/']);
    expect(readme).toContain('`location /api/platform/`');
  });
});
