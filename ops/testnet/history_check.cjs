'use strict';
// Read-only Perps history check against one release's public indexer. Deliberately
// do not retry requests here. Each failed page must be visible in the result,
// including a slow HTTP 200.
// Usage: node history_check.cjs SITE.json RELEASE-MANIFEST.json [1-100] [--fresh]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: pause } = require('node:timers/promises');
const { Cell, loadTransaction } = require('@ton/core');

let manifest, manifestHash, network, address, endpoint;
/** Bind the check to one of the site's releases (the previous one or the candidate): its manifest, public indexer
 * and PerpsEngine. */
function configure(site, release) {
  assert.equal(site.schema, 'tonswap-ops-site-v2');
  assert.equal(release.globalId, { testnet: -3, mainnet: -239 }[site.network]);
  const engine = { [site.previous.manifestHash]: site.perpsEngine, [site.release.manifestHash]: site.release.perpsEngine }[release.manifestHash];
  assert(engine, 'the manifest is neither the previous release nor the candidate');
  assert.equal(release.services.indexer, site.public.baseUrl);
  assert.equal(release.contracts.PerpsEngine.address, engine);
  manifest = release;
  manifestHash = release.manifestHash;
  network = site.network;
  address = release.contracts.PerpsEngine.address;
  endpoint = manifest.services.indexer + '/v1/accounts/' + encodeURIComponent(address) + '/original-transactions';
}

function validate(rows, cursor, limit) {
  assert(Array.isArray(rows) && rows.length >= 1 && rows.length <= limit, 'unexpected page size');
  let previousTime = Infinity, first;
  for (const row of rows) {
    const cell = Cell.fromBase64(row.data);
    const tx = loadTransaction(cell.beginParse());
    const id = { lt: String(tx.lt), hash: cell.hash().toString('base64') };
    assert.equal(tx.address, BigInt('0x' + address.split(':')[1]));
    assert.equal(row.transaction_id.lt, id.lt);
    assert.equal(row.transaction_id.hash, id.hash);
    if (first || cursor) assert.deepEqual(id, cursor);
    first ??= id;
    assert(tx.now <= previousTime);
    previousTime = tx.now;
    if (tx.prevTransactionLt === 0n) {
      assert.equal(tx.prevTransactionHash, 0n);
      cursor = null;
    } else {
      assert(tx.prevTransactionLt < tx.lt);
      cursor = { lt: String(tx.prevTransactionLt),
        hash: Buffer.from(tx.prevTransactionHash.toString(16).padStart(64,'0'), 'hex').toString('base64') };
    }
  }
  assert(rows.length === limit || !cursor, 'short page ending before genesis');
  return { first, throughGenesis: !cursor };
}

async function sample(cursor) {
  const limit = cursor ? 32 : 1;
  const params = new URLSearchParams({ limit, ...cursor });
  const row = { at: new Date().toISOString(), limit, valid: false };
  const start = performance.now();
  try {
    const r = await fetch(endpoint + '?' + params, {
      headers: { 'x-tonswap-release': manifestHash }, cache: 'no-store', signal: AbortSignal.timeout(15000),
      redirect: 'error', credentials: 'omit'
    });
    row.status = r.status;
    assert.equal(r.headers.get('x-tonswap-release'), manifestHash);
    assert.equal(r.status, 200);
    const data = await r.json();
    row.ms = Math.round(performance.now() - start);
    Object.assign(row, validate(data, cursor, limit), { rows: data.length, valid: true });
  } catch (error) {
    row.ms ??= Math.round(performance.now() - start);
    row.error = String(error.message).slice(0,180);
  }
  return row;
}

// Statistics gets its cursor from a pinned PerpsEngine observation. Measure
// both calls without reusing a previous cursor after a failed fresh read.
async function pair() {
  const at = new Date().toISOString(), start = performance.now();
  let status;
  try {
    const r = await fetch(manifest.services.indexer + '/v1/readFresh', {
      method: 'POST', headers: { 'x-tonswap-release': manifestHash, 'content-type': 'application/json' },
      body: JSON.stringify({ calls: [{ kind: 'account', address }] }),
      cache: 'no-store', signal: AbortSignal.timeout(20000), redirect: 'error', credentials: 'omit'
    });
    status = r.status;
    assert.equal(status, 200);
    assert.equal(r.headers.get('x-tonswap-release'), manifestHash);
    const fresh = await r.json();
    const freshMs = Math.round(performance.now() - start);
    assert.equal(fresh.release.manifestHash, manifestHash);
    assert.equal(fresh.network, network);
    assert.equal(fresh.readContext.source, 'lite');
    const { head } = fresh.readContext;
    assert.equal(head.workchain, -1);
    assert(Number.isSafeInteger(head.seqno) && head.seqno > 0);
    const age = Date.parse(at) / 1000 - head.utime;
    assert(age <= 30 && head.utime <= Date.now() / 1000 + 5, 'fresh observation outside clock bounds');
    assert.equal(fresh.results.length, 1);
    const [account] = fresh.results;
    assert.equal(account.address, address);
    assert.equal(account.kind, 'account');
    assert.equal(account.account_state, 'active');
    assert.equal(Cell.fromBase64(account.code_boc).hash().toString('hex'), manifest.contracts.PerpsEngine.codeHash);
    assert.match(account.last_tx_lt, /^[1-9][0-9]*$/);
    assert.equal(Buffer.from(account.last_tx_hash, 'base64').length, 32);
    const page = await sample({ lt: account.last_tx_lt, hash: account.last_tx_hash });
    return { ...page, freshMs, block: head.seqno, totalMs: Math.round(performance.now() - start) };
  } catch (error) {
    return { at, status, valid: false, freshMs: Math.round(performance.now() - start),
      error: String(error.message).slice(0,180) };
  }
}

async function main([site, release, ...args]) {
  const n = Number(args[0] ?? 1);
  const fresh = args[1] === '--fresh';
  assert(site && release && args.length <= (fresh ? 2 : 1) && Number.isInteger(n) && n >= 1 && n <= 100,
    'Usage: node history_check.cjs SITE.json RELEASE-MANIFEST.json [1-100] [--fresh]');
  configure(JSON.parse(fs.readFileSync(site, 'utf8')), JSON.parse(fs.readFileSync(release, 'utf8')));
  const head = fresh ? undefined : await sample();
  const checks = [];
  if (fresh || head.valid) {
    for (let i = 0; i < n; i++) {
      if (i) await pause(2500);
      checks.push(fresh ? await pair() : await sample(head.first));
    }
  }
  const failures = checks.filter(row => !row.valid).length;
  const late = checks.filter(row => row.valid && row.ms >= 12000).length;
  const ok = (fresh || head.valid) && checks.length === n && !failures && !late;
  console.log(JSON.stringify({ manifestHash, address, head, checks, failures, late, ok }, null, 2));
  if (!ok) process.exitCode = 1;
}

module.exports = { configure, validate };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
