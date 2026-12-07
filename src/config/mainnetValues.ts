import { BlockList, isIP } from 'node:net';

/**
 * Addresses no public mainnet origin or service is served from: unspecified, loopback, private, shared (CGNAT),
 * link-local and unique-local ranges. IPv4-mapped IPv6 literals are checked against the IPv4 ranges.
 */
const NON_PUBLIC_ADDRESSES = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const)
  NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6');

/**
 * Values that differ between networks have no default on TON mainnet (global id -239). These rules refuse the
 * development and testnet shapes of such values; they never supply one. The host rule is the contracts release
 * tool's (`deploy/mainnetReady.ts`): no loopback or local name and no `test`/`testnet` label; it also refuses a
 * private or link-local address literal and reads a fully qualified name (trailing dot) as the name itself.
 */
export function mainnetHostProblem(hostname: string): string | undefined {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const family = isIP(host);
  const local = host === 'localhost' || host.endsWith('.localhost')
    || (family !== 0 && NON_PUBLIC_ADDRESSES.check(host, family === 4 ? 'ipv4' : 'ipv6'));
  if (local || host.split('.').some(label => /^test(net)?$/.test(label))) return `must not name a local, test or testnet host (${host})`;
  return undefined;
}

/** Problem with a browser origin served on mainnet, or undefined: https, bare origin, public non-test host. */
export function mainnetOriginProblem(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return 'must be an https origin'; }
  if (url.protocol !== 'https:') return 'must be an https origin';
  // Browsers send the origin lower-case and without the default port; any other spelling never matches.
  if (url.origin !== value) return `must be a bare origin as browsers send it (${url.origin}), without path, query or trailing slash`;
  return mainnetHostProblem(url.hostname);
}

/** Problem with a public service URL named by a mainnet release, or undefined. */
export function mainnetServiceUrlProblem(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return 'is not a URL'; }
  if (url.protocol !== 'https:' || url.username || url.password) return 'is not https or carries credentials';
  return mainnetHostProblem(url.hostname);
}
