import { z } from 'zod';
import { createECDH } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { validateApplicationServerKey } from './push.js';
import type { Network } from './types.js';
import { valuationPathsSchema, type ValuationPath } from './valuations.js';
import { loadDexReleaseManifest, type DexReleaseBinding } from './dexPrices.js';
import { readDatabaseUrl, readSecretText } from './secrets.js';

export interface Config {
  host: string; port: number; mode: 'api' | 'worker' | 'all'; databaseUrl: string;
  appOrigins: string[]; platformUrl: string; cookieSecure: boolean; cookieSameSite: 'lax' | 'none';
  encryptionKey: Buffer; networks: Network[]; sessionHours: number;
  indexerUrls: Partial<Record<Network, string>>; indexerApiKey?: string;
  dexRelease?: DexReleaseBinding;
  tonRpcUrls: Partial<Record<Network, string>>; tonRpcApiKey?: string;
  coingeckoKey?: string; coingeckoTier: 'demo' | 'pro';
  vapidPublicKey?: string; vapidPrivateKey?: string; vapidSubject?: string;
  pollSeconds: number; priceSeconds: number; workerConcurrency: number;
  retentionDays: number; allowInsecureLocal: boolean;
  assetValuationPaths: ValuationPath[];
  trustLoopbackProxy: boolean;
  instanceId?: string;
}
function url(value: string, allowLocal: boolean): string {
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.hash) throw new Error('Service URLs cannot contain credentials or fragments.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowLocal && parsed.protocol === 'http:' && local)) {
    throw new Error('Use HTTPS for public service URLs. HTTP is limited to explicit localhost development.');
  }
  return parsed.toString().replace(/\/$/, '');
}
/** Unspecified, loopback, private, shared, link-local and unique-local ranges (IPv4-mapped literals match the IPv4 ones). */
const NON_PUBLIC_ADDRESSES = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const)
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6');
// Retired endpoints refused by the contracts release planner.
const RETIRED_HOSTS = new Set(['208.83.1.62', '207.254.29.218']);

/** Match the host policy in the contracts release planner (deploy/mainnetReady.ts). */
function mainnetHostProblem(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const address = host.startsWith('[') ? host.slice(1, -1) : host;
  const family = isIP(address);
  const labels = host.split('.');
  const local = family ? NON_PUBLIC_ADDRESSES.check(address, family === 4 ? 'ipv4' : 'ipv6')
    : labels.length < 2 || labels.includes('') || /(?:^|\.)(?:localhost|localdomain|local|invalid|internal|home\.arpa)$/.test(host);
  if (local || RETIRED_HOSTS.has(host) || labels.some(label => label === 'test' || label === 'testnet'))
    return `must name a public mainnet host (${address})`;
  return undefined;
}
/** TON mainnet starts only with explicit public values. Each refusal names the setting to supply. */
function assertMainnetEnvironment(env: NodeJS.ProcessEnv) {
  const when = 'when NETWORKS includes mainnet';
  if (env.ALLOW_INSECURE_LOCAL !== undefined) throw new Error(`ALLOW_INSECURE_LOCAL must not be set ${when}.`);
  if (!env.APP_ORIGIN?.trim()) throw new Error(`APP_ORIGIN must list the exact https origins of the mainnet web app ${when}.`);
  for (const origin of env.APP_ORIGIN.split(',').map(value => value.trim())) {
    let parsed: URL | undefined; try { parsed = new URL(origin); } catch { parsed = undefined; }
    if (!parsed || parsed.protocol !== 'https:') throw new Error(`APP_ORIGIN entry ${origin} must be an https origin ${when}.`);
    const problem = mainnetHostProblem(parsed.hostname);
    if (problem) throw new Error(`APP_ORIGIN entry ${origin} ${problem} ${when}.`);
  }
  // A missing, malformed or plain-http value names the setting with the same sentence.
  const publicUrl = (name: string, value: string | undefined, requirement: string) => {
    let parsed: URL | undefined; try { parsed = value?.trim() ? new URL(value) : undefined; } catch { parsed = undefined; }
    if (!parsed || parsed.protocol !== 'https:') throw new Error(`${name} must be ${requirement} ${when}.`);
    const problem = mainnetHostProblem(parsed.hostname);
    if (problem) throw new Error(`${name} ${problem} ${when}.`);
  };
  publicUrl('PLATFORM_URL', env.PLATFORM_URL, 'the public https URL of the mainnet platform, including its proxy mount,');
  publicUrl('TON_RPC_URL_MAINNET', env.TON_RPC_URL_MAINNET, 'the https JSON-RPC endpoint of TON mainnet');
  if (!env.INDEXER_RELEASE_MANIFEST) throw new Error(`INDEXER_RELEASE_MANIFEST must name the mainnet release manifest ${when}.`);
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env.GOVERNANCE_CONTRACT_TESTNET || env.GOVERNANCE_CONTRACT_MAINNET)
    throw new Error('Governance identity comes only from INDEXER_RELEASE_MANIFEST; remove GOVERNANCE_CONTRACT_* inputs.');
  const databaseUrl = readDatabaseUrl(env);
  const encryptionText = readSecretText(env, 'DATA_ENCRYPTION_KEY', true);
  const indexerApiKey = readSecretText(env, 'INDEXER_API_KEY');
  const tonRpcApiKey = readSecretText(env, 'TON_RPC_API_KEY');
  const coingeckoKey = readSecretText(env, 'COINGECKO_API_KEY');
  const vapidPrivateKey = readSecretText(env, 'VAPID_PRIVATE_KEY');
  const networkNames = (env.NETWORKS ?? 'testnet').split(',');
  for (const name of networkNames) if (name !== 'mainnet' && name !== 'testnet')
    throw new Error(`NETWORKS must list mainnet, testnet or both, separated by commas without spaces (got ${JSON.stringify(env.NETWORKS)}).`);
  const servesMainnet = networkNames.includes('mainnet');
  if (servesMainnet) assertMainnetEnvironment(env);
  const allowInsecureLocal = env.ALLOW_INSECURE_LOCAL === '1';
  const appOrigins = (env.APP_ORIGIN ?? 'http://localhost:3000').split(',').map(s => {
    const parsed = new URL(url(s.trim(), allowInsecureLocal));
    if (parsed.pathname !== '/' || parsed.search) throw new Error('APP_ORIGIN must contain origins, not paths.');
    return parsed.origin;
  });
  const encryptionKey = Buffer.from(encryptionText, 'base64');
  if (encryptionKey.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
  const networks = z.array(z.enum(['mainnet', 'testnet'])).min(1).parse((env.NETWORKS ?? 'testnet').split(','));
  const map = (key: string): Partial<Record<Network, string>> => Object.fromEntries(networks.flatMap(network => {
    const value = env[`${key}_${network.toUpperCase()}`];
    return value ? [[network, url(value, allowInsecureLocal)]] : [];
  }));
  const cookieSameSite = z.enum(['lax', 'none']).parse(env.COOKIE_SAME_SITE ?? 'lax');
  if (cookieSameSite === 'none' && allowInsecureLocal) throw new Error('SameSite=None requires secure HTTPS cookies.');
  if (allowInsecureLocal && [...appOrigins, env.PLATFORM_URL ?? 'http://localhost:8787'].some(value =>
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname))) {
    throw new Error('Insecure development cookies are limited to localhost app and platform URLs.');
  }
  const integer = (name: string, fallback: number, min: number, max: number) =>
    z.coerce.number().int().min(min).max(max).parse(env[name] ?? fallback);
  const config: Config = {
    host: env.HOST || '127.0.0.1', port: integer('PORT', 8787, 1, 65535),
    mode: z.enum(['api', 'worker', 'all']).parse(env.PLATFORM_MODE ?? 'all'),
    databaseUrl, appOrigins,
    platformUrl: url(env.PLATFORM_URL ?? 'http://localhost:8787', allowInsecureLocal),
    cookieSecure: !allowInsecureLocal, cookieSameSite, encryptionKey, networks,
    sessionHours: integer('SESSION_HOURS', 24 * 7, 1, 24 * 30),
    indexerUrls: map('INDEXER_URL'), indexerApiKey,
    tonRpcUrls: map('TON_RPC_URL'), tonRpcApiKey,
    coingeckoKey, coingeckoTier: z.enum(['demo', 'pro']).parse(env.COINGECKO_TIER ?? 'demo'),
    vapidPublicKey: env.VAPID_PUBLIC_KEY, vapidPrivateKey, vapidSubject: env.VAPID_SUBJECT,
    pollSeconds: integer('POLL_SECONDS', 30, 10, 3600),
    priceSeconds: integer('PRICE_SECONDS', 15, 15, 3600),
    workerConcurrency: integer('WORKER_CONCURRENCY', 4, 1, 16),
    retentionDays: integer('RETENTION_DAYS', 90, 7, 730), allowInsecureLocal,
    assetValuationPaths: valuationPathsSchema.parse(JSON.parse(env.ASSET_VALUATION_PATHS_JSON ?? '[]')),
    trustLoopbackProxy: env.TRUST_LOOPBACK_PROXY === '1',
    instanceId: env.PLATFORM_INSTANCE_ID ? z.string().uuid().parse(env.PLATFORM_INSTANCE_ID) : undefined,
  };
  if (env.INDEXER_RELEASE_MANIFEST) {
    config.dexRelease = loadDexReleaseManifest(env.INDEXER_RELEASE_MANIFEST);
    const release = config.dexRelease;
    // The manifest still identifies the API when DEX reads are deliberately disabled.
    // A supplied read endpoint must always belong to that exact release.
    const suppliedIndexers = (['mainnet', 'testnet'] as const).flatMap(network => {
      const value = env[`INDEXER_URL_${network.toUpperCase()}`];
      return value ? [{ network, endpoint: url(value, allowInsecureLocal) }] : [];
    });
    if (servesMainnet && release.network !== 'mainnet')
      throw new Error('INDEXER_RELEASE_MANIFEST must name the mainnet release manifest when NETWORKS includes mainnet.');
    if (servesMainnet && config.indexerUrls.mainnet !== release.indexerUrl)
      throw new Error(`INDEXER_URL_MAINNET must be the mainnet release indexer (${release.indexerUrl}) when NETWORKS includes mainnet.`);
    if (servesMainnet) {
      const problem = mainnetHostProblem(new URL(release.indexerUrl).hostname);
      if (problem) throw new Error(`INDEXER_URL_MAINNET ${problem} when NETWORKS includes mainnet.`);
    }
    if (!networks.includes(release.network) || suppliedIndexers.some(({ network, endpoint }) =>
      network !== release.network || endpoint !== release.indexerUrl)) {
      throw new Error('INDEXER_RELEASE_MANIFEST must match the configured network and INDEXER_URL release endpoint.');
    }
  }
  const pushKeys = [config.vapidPublicKey, config.vapidPrivateKey, config.vapidSubject].filter(Boolean);
  if (pushKeys.length && pushKeys.length !== 3) throw new Error('Configure all three VAPID values, or omit them all.');
  if (config.vapidPublicKey) validateApplicationServerKey(config.vapidPublicKey);
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    // A public-key shape check alone can advertise unusable push enrollment.
    // Verify the configured signing pair before API or worker startup, without
    // including either supplied key in diagnostics or contacting a provider.
    try {
      const privateKey = Buffer.from(config.vapidPrivateKey, 'base64url');
      if (!/^[A-Za-z0-9_-]{43}$/.test(config.vapidPrivateKey) || privateKey.length !== 32 ||
        privateKey.toString('base64url') !== config.vapidPrivateKey) throw new Error();
      const pair = createECDH('prime256v1');
      pair.setPrivateKey(privateKey);
      if (pair.getPublicKey().toString('base64url') !== config.vapidPublicKey) throw new Error();
    } catch {
      throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must form one valid canonical P-256 signing key pair.');
    }
  }
  if (config.vapidSubject && !/^(mailto:|https:\/\/)/.test(config.vapidSubject)) throw new Error('Invalid VAPID_SUBJECT.');
  return config;
}
