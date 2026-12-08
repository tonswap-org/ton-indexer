import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { currentNativeDexManifest, signDexManifest } from './dexFixtures.js';

describe('mainnet platform startup validates every manifest service host', () => {
  const services = {
    indexer: 'https://indexer.review.example/api/indexer',
    tonRpc: 'https://rpc.review.example/jsonRPC',
    platform: 'https://app.review.example/api/platform',
  };
  let directory: string;
  beforeAll(() => { directory = mkdtempSync(join(tmpdir(), 'tonswap-mainnet-services-')); });
  afterAll(() => { rmSync(directory, { recursive: true, force: true }); });

  function startWithManifest(endpoints: typeof services) {
    const native = currentNativeDexManifest();
    const { TestnetFaucet: _faucet, ...contracts } = native.contracts;
    const manifest = signDexManifest({
      ...native, network: 'ton:mainnet', globalId: -239, contracts,
      releaseId: `mainnet-schema-${native.source.build.slice(0, 12)}`, services: endpoints,
    });
    const path = join(directory, 'manifest.json');
    writeFileSync(path, JSON.stringify(manifest));
    return loadConfig({
      DATABASE_URL: 'postgres://localhost/unused', DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      NETWORKS: 'mainnet', APP_ORIGIN: 'https://app.review.example', PLATFORM_URL: services.platform,
      INDEXER_URL_MAINNET: `${services.indexer}/v1`, TON_RPC_URL_MAINNET: services.tonRpc, INDEXER_RELEASE_MANIFEST: path,
    });
  }

  it('admits a mainnet release with public services', () => {
    expect(startWithManifest(services).dexRelease?.network).toBe('mainnet');
  });

  it.each([
    ['tonRpc', 'https://rpc.internal/jsonRPC'],
    ['platform', 'https://app.local/api/platform'],
  ] as const)('refuses a reserved %s host even when the configured endpoints are public', (service, url) => {
    expect(() => startWithManifest({ ...services, [service]: url })).toThrow();
  });
});
