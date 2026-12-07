import type { Config } from '../src/config.js';
import { release } from './dexAlertFixtures.js';
import { pushConfig } from './helpers.js';

/** Wallet discovery reads from the release-bound indexer, like DEX and governance reads. */
export const walletRelease = release;
export const walletConfig = (overrides: Partial<Config> = {}): Config => pushConfig({ dexRelease: walletRelease, ...overrides });

/** A stand-in indexer that requires the release request header and answers with its release identity. */
export function released(fetcher: typeof fetch, manifestHash = walletRelease.manifestHash): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const requested = new Headers(init?.headers).get('x-tonswap-release');
    if (requested !== walletRelease.manifestHash) throw Error(`wallet discovery sent release ${requested}`);
    const response = await fetcher(input, init);
    response.headers.set('x-tonswap-release', manifestHash);
    return response;
  }) as typeof fetch;
}
