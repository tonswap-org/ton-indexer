import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { TLFunction } from 'ton-tl';
import { BoundedLiteEngine } from '../data/boundedLiteEngine';
import { FakeLiteEngine } from './support/fakeLiteEngine';

async function queuedReadUsesNewlyReadyPeer() {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const busy = new FakeLiteEngine(async () => { await hold; return 1; });
  const joining = new FakeLiteEngine(async () => 2);
  joining.ready = false;
  const engine = new BoundedLiteEngine([busy, joining]);
  const method: TLFunction<{ kind: string }, number> = { encodeRequest() {}, decodeResponse: reader => reader.readInt32() };
  const request = { kind: 'liteServer.getTransactions' };
  const active = Array.from({ length: 4 }, () => engine.query(method, request, { peer: 0 }));
  try {
    await nextTurn();
    assert.equal(busy.active, 4);
    const queued = engine.query(method, request, { timeout: 500 });
    assert.equal(joining.requests.length, 0);
    joining.ready = true;
    joining.emit('ready');
    assert.equal(await queued, 2, 'a waiting read should use the newly ready peer');
    assert.equal(joining.requests.length, 1);
    assert.equal(busy.active, 4, 'serving the queued read does not require a busy slot to finish');
  } finally {
    release();
    await Promise.allSettled(active);
    engine.close();
  }
}

queuedReadUsesNewlyReadyPeer().catch(error => { console.error(error); process.exitCode = 1; });
