import { isAbsolute } from 'node:path';
import type { Network } from './index';
import { mainnetHostProblem } from './mainnetValues';

/** Every variable of `config/nginx-indexer.conf`; each comes from the deployment's configuration. */
export const PROXY_TEMPLATE_VARIABLES = ['PUBLIC_MOUNT', 'LISTEN', 'BACKEND', 'ERROR_ROOT', 'ALLOW_ORIGIN'] as const;
export type ProxyTemplateValues = Record<typeof PROXY_TEMPLATE_VARIABLES[number], string>;

const LOOPBACK_BACKEND = /^(?:127\.0\.0\.1|\[::1\]|localhost):(?:[1-9]\d{0,4})$/;

/** Render the proxy template. Missing, malformed or (for mainnet) local and test values refuse with the variable's name. */
export function renderProxyTemplate(template: string, values: ProxyTemplateValues, network: Network): string {
  const origin = values.ALLOW_ORIGIN;
  if (!origin) throw Error('ALLOW_ORIGIN must be set to the exact https browser origin of the web app before the proxy template is rendered.');
  let url: URL | undefined;
  try { url = new URL(origin); } catch { url = undefined; }
  if (!url || url.protocol !== 'https:' || url.origin !== origin)
    throw Error(`ALLOW_ORIGIN must be one exact https origin without path or trailing slash (got ${JSON.stringify(origin)}).`);
  const hostProblem = network === 'mainnet' ? mainnetHostProblem(url.hostname) : undefined;
  if (hostProblem) throw Error(`ALLOW_ORIGIN ${hostProblem} for mainnet.`);
  if (!/^\/[a-z0-9][a-z0-9/_-]*[a-z0-9]$/.test(values.PUBLIC_MOUNT ?? '') || values.PUBLIC_MOUNT.includes('//'))
    throw Error('PUBLIC_MOUNT must be the manifest mount path without a trailing slash, such as /api/indexer.');
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):[1-9]\d{0,4}$/i.test(values.LISTEN ?? ''))
    throw Error('LISTEN must be host:port.');
  if (!LOOPBACK_BACKEND.test(values.BACKEND ?? '')) throw Error('BACKEND must be the loopback host:port of the indexer.');
  if (!values.ERROR_ROOT || !isAbsolute(values.ERROR_ROOT) || /["\s]/.test(values.ERROR_ROOT))
    throw Error('ERROR_ROOT must be an absolute directory path without quotes or spaces.');
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_match, name: string) => {
    if (!(PROXY_TEMPLATE_VARIABLES as readonly string[]).includes(name)) throw Error(`The proxy template names an unknown variable ${name}.`);
    return values[name as keyof ProxyTemplateValues];
  });
}
