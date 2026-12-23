import fs from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

const SECRET_NAMES = ['DATABASE_URL', 'DATA_ENCRYPTION_KEY', 'INDEXER_API_KEY',
  'TON_RPC_API_KEY', 'COINGECKO_API_KEY', 'VAPID_PRIVATE_KEY'] as const;
type SecretName = typeof SECRET_NAMES[number];
const MAX_SECRET_BYTES = 64 * 1024;
const IDENTITY = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const;

function readFile(name: SecretName, path: string): string {
  const failure = () => new Error(`${name}_FILE must select a stable private UTF-8 file of 1..65536 bytes owned by this process user.`);
  if (!isAbsolute(path) || path.includes('\0')) throw failure();
  let fd: number | undefined;
  let bytes: Buffer | undefined;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd, { bigint: true });
    const uid = process.getuid?.();
    if (!before.isFile() || uid === undefined || before.uid !== BigInt(uid) || before.nlink !== 1n ||
      (before.mode & 0o077n) !== 0n || before.size < 1n || before.size > BigInt(MAX_SECRET_BYTES)) throw failure();
    bytes = Buffer.alloc(MAX_SECRET_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(path, { bigint: true });
    if (length !== Number(before.size) || !named.isFile() ||
      !IDENTITY.every(field => before[field] === after[field] && before[field] === named[field])) throw failure();
    // Keep a UTF-8 BOM as data; source selection must not normalize secret bytes.
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    if (value.includes('\0')) throw failure();
    return value;
  } catch {
    throw failure();
  } finally {
    bytes?.fill(0);
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { throw failure(); }
    }
  }
}

export function readSecretText(env: NodeJS.ProcessEnv, name: SecretName, required: true): string;
export function readSecretText(env: NodeJS.ProcessEnv, name: SecretName, required?: false): string | undefined;
export function readSecretText(env: NodeJS.ProcessEnv, name: SecretName, required = false): string | undefined {
  if (!SECRET_NAMES.includes(name)) throw new Error('Unsupported platform secret setting.');
  const inline = env[name], path = env[`${name}_FILE`];
  if ((inline !== undefined && typeof inline !== 'string') || (path !== undefined && typeof path !== 'string')) {
    throw new Error(`${name} and ${name}_FILE must be strings when configured.`);
  }
  if (inline !== undefined && path !== undefined) throw new Error(`Configure only one of ${name} or ${name}_FILE.`);
  if (inline === undefined && path === undefined) {
    if (required) throw new Error(`Configure ${name} or ${name}_FILE.`);
    return undefined;
  }
  const value = path !== undefined ? readFile(name, path) : inline!;
  if (!value.length || value.includes('\0') || Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) {
    throw new Error(`${name} must contain 1..65536 UTF-8 bytes without NUL.`);
  }
  return value;
}

export function readDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return readSecretText(env, 'DATABASE_URL', true);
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

/** The database URL every pool connects with, carrying the TLS decision (the indexer's rule, ton-indexer
 * src/config/database.ts readDatabaseConnection). DATABASE_TLS=verify encrypts the connection and verifies the
 * server certificate and its host name, against DATABASE_CA_FILE when given and the system authorities otherwise;
 * off connects in clear. Unset, it is verify for a database on another host and off for one on this host, so
 * credentials and user data never cross a network in clear by omission. A URL that already carries its own TLS
 * parameters keeps them and cannot be combined with these settings. Refusals never repeat the URL. */
export function readDatabaseConnection(env: NodeJS.ProcessEnv = process.env): string {
  const mode = env.DATABASE_TLS, ca = env.DATABASE_CA_FILE;
  if (mode !== undefined && mode !== 'off' && mode !== 'verify') throw new Error('DATABASE_TLS must be off or verify.');
  if (ca !== undefined && !ca) throw new Error('DATABASE_CA_FILE must name a certificate file.');
  // The string is passed on exactly as configured unless TLS parameters are added to it.
  const value = readDatabaseUrl(env);
  let url: URL;
  try { url = new URL(value.trim()); if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(); }
  catch { throw new Error('DATABASE_URL must be a PostgreSQL connection URL.'); }
  if (URL_TLS_PARAMETERS.some(name => url.searchParams.has(name))) {
    if (mode !== undefined || ca !== undefined) throw new Error('DATABASE_TLS and DATABASE_CA_FILE cannot be combined with TLS parameters in the database URL.');
    return value;
  }
  if ((mode ?? (onThisHost(url) ? 'off' : 'verify')) === 'off') {
    if (ca !== undefined) throw new Error('DATABASE_CA_FILE requires DATABASE_TLS=verify.');
    return value;
  }
  url.searchParams.set('sslmode', 'verify-full');
  if (ca !== undefined) {
    if (!isAbsolute(ca) || !fs.existsSync(ca)) throw new Error('DATABASE_CA_FILE must be an absolute path to a readable certificate file.');
    url.searchParams.set('sslrootcert', ca);
  }
  return url.toString();
}
