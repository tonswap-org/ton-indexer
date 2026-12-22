import { createServer, type AddressInfo, type Server } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { postgres } from '../src/db.js';

/** The driver holds the whole connection URL, and startSchema prints what it says; so no text of it may tell the password.
 * scripts/formal/flow.ts releases these errors on the strength of this test. */
describe('errors of the PostgreSQL driver', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });
  const packet = (kind: string, body: Buffer) => { const head = Buffer.alloc(5); head.write(kind); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); };
  /** A server that asks for the password with `asks` and refuses it, or closes the connection when `asks` is null. */
  async function refusing(asks: Buffer | null): Promise<number> {
    const server = createServer(socket => {
      let asked = false; socket.on('error', () => {});
      socket.on('data', data => {
        if (data.length === 8 && data.readInt32BE(4) === 80877103) return void socket.write('N');
        if (!asks) return void socket.destroy();
        if (!asked) { asked = true; return void socket.write(packet('R', asks)); }
        socket.end(packet('E', Buffer.from('SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed for user "platform"\0\0')));
      });
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return (server.address() as AddressInfo).port;
  }
  const int = (value: number) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
  const plain = int(3), md5 = Buffer.concat([int(5), Buffer.from([1, 2, 3, 4])]), scram = Buffer.concat([int(10), Buffer.from('SCRAM-SHA-256\0\0')]);
  const PASSWORD = 'pw-7f3a91c2';
  async function failure(url: string): Promise<unknown> {
    let database: ReturnType<typeof postgres> | undefined;
    try { database = postgres(url); await database.query('SELECT 1'); } catch (error) { return error; } finally { await database?.close().catch(() => {}); }
    return expect.fail('The connection must fail');
  }
  it.each<[string, (port: (asks: Buffer | null) => Promise<number>) => Promise<string>]>([
    ['a refused password, sent in clear', async port => `127.0.0.1:${await port(plain)}/platform`],
    ['a refused password, sent as MD5', async port => `127.0.0.1:${await port(md5)}/platform`],
    ['a refused SCRAM exchange', async port => `127.0.0.1:${await port(scram)}/platform`],
    ['a closed connection', async port => `127.0.0.1:${await port(null)}/platform`],
    ['nobody listening', async () => '127.0.0.1:1/platform'],
    ['an unknown host', async () => 'nowhere.invalid:5432/platform'],
    ['no TLS on the server', async port => `127.0.0.1:${await port(plain)}/platform?sslmode=verify-full`],
    ['a missing certificate file', async () => '127.0.0.1:1/platform?sslmode=verify-full&sslrootcert=/nowhere/ca.pem'],
  ])('do not tell the password after %s', async (_name, target) => {
    const address = await target(refusing);
    for (const password of [PASSWORD, `${PASSWORD}%`, `${PASSWORD}%2Fx`]) {
      const error = await failure(`postgres://platform:${password}@${address}`);
      // As a message is printed, and as Node.js prints an uncaught error with every property of it.
      expect(`${error instanceof Error ? error.message : String(error)}\n${inspect(error, { depth: null, showHidden: true })}`).not.toContain(PASSWORD);
    }
  }, 20_000);
});
