import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderProxyTemplate, PROXY_TEMPLATE_VARIABLES, type ProxyTemplateValues } from '../config/proxyTemplate';

/**
 * Print config/nginx-indexer.conf rendered from the deployment's configuration:
 *   npm run render:proxy -- --network mainnet --public-mount /api/indexer --listen <host:port> \
 *     --backend 127.0.0.1:<port> --error-root <absolute dir> --allow-origin https://<web app host>
 * Every value is required; nothing has a default.
 */
function main(argv: string[]) {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index], value = argv[index + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) throw Error(`Expected --flag value pairs, got ${flag ?? 'nothing'}.`);
    args.set(flag.slice(2), value);
  }
  const network = args.get('network');
  if (network !== 'mainnet' && network !== 'testnet' && network !== 'localnet') throw Error('--network must be mainnet, testnet or localnet.');
  const values = Object.fromEntries(PROXY_TEMPLATE_VARIABLES.map(name => [name, args.get(name.toLowerCase().replace(/_/g, '-')) ?? ''])) as ProxyTemplateValues;
  const known = new Set(['network', ...PROXY_TEMPLATE_VARIABLES.map(name => name.toLowerCase().replace(/_/g, '-'))]);
  for (const flag of args.keys()) if (!known.has(flag)) throw Error(`Unknown flag --${flag}.`);
  process.stdout.write(renderProxyTemplate(readFileSync(resolve(__dirname, '../../config/nginx-indexer.conf'), 'utf8'), values, network));
}

try { main(process.argv.slice(2)); } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
