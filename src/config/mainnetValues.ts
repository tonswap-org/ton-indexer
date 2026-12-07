import { isIP } from 'node:net';

/**
 * Values that differ between networks have no default on TON mainnet (global id -239). These rules refuse the
 * development and testnet shapes of such values; they never supply one. The host rule is the contracts release
 * tool's (`deploy/mainnetReady.ts`): no loopback or local name and no `test`/`testnet` label.
 */
export function mainnetHostProblem(hostname: string): string | undefined {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::' || host === '::1'
    || (isIP(host) === 4 && host.startsWith('127.'));
  if (loopback || host.split('.').some(label => /^test(net)?$/.test(label))) return `must not name a local, test or testnet host (${host})`;
  return undefined;
}

/** Problem with a browser origin served on mainnet, or undefined: https, bare origin, public non-test host. */
export function mainnetOriginProblem(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return 'must be an https origin'; }
  if (url.protocol !== 'https:') return 'must be an https origin';
  if (url.origin !== value) return 'must be a bare origin without path, query or trailing slash';
  return mainnetHostProblem(url.hostname);
}

/** Problem with a public service URL named by a mainnet release, or undefined. */
export function mainnetServiceUrlProblem(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return 'is not a URL'; }
  if (url.protocol !== 'https:' || url.username || url.password) return 'is not https or carries credentials';
  return mainnetHostProblem(url.hostname);
}
