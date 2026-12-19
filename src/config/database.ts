import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { readSecretText } from './secrets';

/** Read credentials at runtime; public manifests should only contain the file path. */
export function readDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const selected = readSecretText(env, 'INDEXER_DATABASE_URL');
  const value = selected?.trim();
  if (selected !== undefined && !value) throw new Error('The INDEXER_DATABASE_URL secret is empty.');
  if (value) {
    try { const url = new URL(value); if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(); }
    catch { throw new Error('The indexer database secret must be a PostgreSQL connection URL.'); }
  }
  return value;
}

const URL_TLS_PARAMETERS = ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat'];
/** A database on this host: a loopback address, or a Unix socket directory. */
const onThisHost = (url: URL) => {
  const host = url.searchParams.get('host') ?? decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
  return host === '' || host.startsWith('/') || host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
};

/** Whether a connection URL reaches a database on another host without TLS that verifies the server and its name. */
export function databaseUnverifiedAcrossNetwork(connection: string): boolean {
  const url = new URL(connection);
  return !onThisHost(url) && url.searchParams.get('sslmode') !== 'verify-full';
}

/** The database URL every pool connects with, carrying the TLS decision.
 * INDEXER_DATABASE_TLS=verify encrypts the connection and verifies the server certificate and its
 * host name, against INDEXER_DATABASE_CA_FILE when given and the system authorities otherwise;
 * off connects in clear. Unset, it is verify for a database on another host and off for one on this
 * host, so credentials and ledger data never cross a network in clear by omission. A URL that already
 * carries its own TLS parameters keeps them and cannot be combined with these settings. */
export function readDatabaseConnection(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = readDatabaseUrl(env);
  const mode = env.INDEXER_DATABASE_TLS, ca = env.INDEXER_DATABASE_CA_FILE;
  if (mode !== undefined && mode !== 'off' && mode !== 'verify') throw new Error('INDEXER_DATABASE_TLS must be off or verify.');
  if (ca !== undefined && !ca) throw new Error('INDEXER_DATABASE_CA_FILE must name a certificate file.');
  if (!value) {
    if (mode !== undefined || ca !== undefined) throw new Error('INDEXER_DATABASE_TLS and INDEXER_DATABASE_CA_FILE require INDEXER_DATABASE_URL.');
    return value;
  }
  const url = new URL(value);
  if (URL_TLS_PARAMETERS.some(name => url.searchParams.has(name))) {
    if (mode !== undefined || ca !== undefined)
      throw new Error('INDEXER_DATABASE_TLS and INDEXER_DATABASE_CA_FILE cannot be combined with TLS parameters in the database URL.');
    return value;
  }
  if ((mode ?? (onThisHost(url) ? 'off' : 'verify')) === 'off') {
    if (ca !== undefined) throw new Error('INDEXER_DATABASE_CA_FILE requires INDEXER_DATABASE_TLS=verify.');
    return value;
  }
  url.searchParams.set('sslmode', 'verify-full');
  if (ca !== undefined) {
    if (!existsSync(ca)) throw new Error('INDEXER_DATABASE_CA_FILE could not be read.');
    url.searchParams.set('sslrootcert', resolve(ca));
  }
  return url.toString();
}
