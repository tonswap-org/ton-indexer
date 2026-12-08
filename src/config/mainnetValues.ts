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

// Retired endpoints refused by the contracts release planner.
const RETIRED_HOSTS = new Set(['208.83.1.62', '207.254.29.218']);

/** Match the host policy in the contracts release planner (deploy/mainnetReady.ts). */
export function mainnetHostProblem(hostname: string): string | undefined {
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
