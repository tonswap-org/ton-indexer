import { basename } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

it('starts PostgreSQL 16 and its tools in the C locale even with empty inherited locale settings', async () => {
  vi.stubEnv('LANG', '');
  vi.stubEnv('LC_ALL', '');
  const calls: [string, NodeJS.ProcessEnv | undefined][] = [];
  const server = { exitCode: null as number | null };
  const exec = async (path: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    const name = basename(path);
    if (path === process.execPath) return { stdout: '', stderr: '' }; // Vitest child
    calls.push([name, options?.env]);
    if (name === 'pg_ctl') server.exitCode = 0;
    return { stdout: args[0] === '--version' ? 'postgres (PostgreSQL) 16.4' : '', stderr: '' };
  };
  vi.doMock('node:child_process', () => ({
    execFile: Object.assign(vi.fn(), { [promisify.custom]: exec }),
    spawn: (path: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push([basename(path), options.env]);
      return server;
    },
  }));
  vi.doMock('node:net', () => ({ default: { createServer: () => ({
    once() {}, listen(_port: number, _host: string, done: () => void) { done(); },
    address: () => ({ port: 10234 }), close(done: () => void) { done(); },
  }) } }));
  try {
    await import('../scripts/test-native-postgres.mjs');
    expect(calls.map(([name]) => name)).toEqual(['postgres', 'initdb', 'postgres', 'pg_isready', 'createdb', 'pg_ctl']);
    for (const [name, env] of calls) expect(env, name).toMatchObject({ LANG: 'C', LC_ALL: 'C' });
    expect(process.env.LANG).toBe('');
    expect(process.env.LC_ALL).toBe('');
  } finally {
    vi.doUnmock('node:child_process'); vi.doUnmock('node:net');
  }
});
