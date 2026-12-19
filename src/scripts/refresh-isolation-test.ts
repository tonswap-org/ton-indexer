import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setTimeout as pause } from 'node:timers/promises';
import { RefreshClient, type RefreshInputs } from '../runtime/refreshClient';
import { createRuntimeMetrics } from '../runtimeMetrics';
import { createLogger } from '../utils/logger';

// A real worker with deterministic CPU-bound work. Production startup and
// evidence are tested separately. This fixture cannot connect to a ledger.
const fixture = `
  const {parentPort: port, workerData: data} = require('node:worker_threads');
  port.on('message', task => {
    if (task.type==='stop') return port.close();
    if (task.account==='exit') return process.exit(1);
    if (task.account==='wait') return;
    if (task.account==='fail') return port.postMessage({type:'failed',id:task.id});
    if (task.kind==='owner') {
      const until=performance.now()+300;
      while(performance.now()<until) {}
      port.postMessage({type:'done',id:task.id,result:{status:'kept',generation:task.account,retry:true}});
    } else port.postMessage({type:'done',id:task.id});
  });
  port.postMessage({type:'ready',build:data.build,manifestHash:data.manifest.manifestHash});
`;

export async function testRefreshIsolation() {
  const inputs = { manifest: {manifestHash:'a'.repeat(64)}, build:'b'.repeat(64), workers:2 } as RefreshInputs;
  const logger = createLogger('silent'), metrics = createRuntimeMetrics();
  const create = (wrong=false) => new RefreshClient(inputs, metrics, logger, workerData =>
    new Worker(fixture, {eval:true,workerData:wrong ? {...workerData,build:'unrelated'} : workerData}));
  const wrong = create(true);
  await assert.rejects(wrong.start(),/unavailable/);
  assert.equal(wrong.available(),false);
  await wrong.stop();
  const client=create();
  try {
    await assert.rejects(client.owner('before'),/unavailable/);
    await client.start();
    const order:string[]=[];
    const work = client.owner('one').then(result=>{order.push('owner');return result;});
    const second = client.market('pool');
    await pause(30); order.push('http');
    assert.equal((await work).generation,'one');
    await second;
    assert.deepEqual(order,['http','owner']);
    await assert.rejects(client.owner('fail'),/refresh failed/);
    assert(client.available());
    const exits = [client.owner('wait'),client.market('wait'),client.owner('exit')];
    await assert.rejects(client.owner('overflow'),/unavailable/);
    await Promise.all(exits.map(job=>assert.rejects(job,/unavailable/)));
    assert(!client.available());
    for (let i=0;i<100 && !client.available();i++) await pause(50);
    assert(client.available());
    assert.equal((await client.owner('recovered')).generation,'recovered');
  } finally { await client.stop(); }
  await assert.rejects(client.owner('after'),/unavailable/);
  console.log('Refresh isolation passed for build identity, responsiveness, bounded dispatch, exit, recovery and drain.');
}
