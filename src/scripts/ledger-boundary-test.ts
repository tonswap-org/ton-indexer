import assert from 'node:assert/strict';
import { cycleHarness } from './ledger-dependency-refresh-test';
import { fixtureHead } from './support/chainFixture';
async function main() {
  const h = await cycleHarness();
  try {
    const firstResult = await h.service.runOwnerCycle(h.owner); assert.equal(firstResult.status, 'published');
    assert.equal(h.controls.heads, 1, 'owner cycle captures head once');
    assert(h.pins.every(pin => JSON.stringify(pin) === JSON.stringify(fixtureHead(100, h.controls.utime))));
    const first = await h.page(), runs = await h.runs();
    const counters = { pages: h.controls.pages, getters: h.controls.getters, projects: h.controls.projects, builds: h.controls.graphBuilds, batches: h.controls.batches };
    h.controls.seqno++;
    const checked = Date.parse(first.coverage.checkedAt!);
    while (Date.now() <= checked) await new Promise(resolve => setTimeout(resolve, 1));
    const quiet = await h.service.runOwnerCycle(h.owner), page = await h.page();
    assert.equal(quiet.status, 'quiet'); assert.equal(h.controls.heads, 2);
    assert.equal(h.controls.batches, counters.batches + 1);
    assert.equal(h.controls.pages, counters.pages); assert.equal(h.controls.getters, counters.getters);
    assert.equal(h.controls.projects, counters.projects); assert.equal(h.controls.graphBuilds, counters.builds);
    assert.equal(await h.runs(), runs); assert.equal(page.coverage.generation, first.coverage.generation);
    assert(Date.parse(page.coverage.checkedAt!) > checked); assert.equal(page.coverage.boundary?.seqno, 101);
    // A pending dependency cannot be erased by equal heads. Revalidation occurs
    // under the actual owner lock, after an earlier observer might have changed it.
    const lock = h.store.withAccountLock.bind(h.store);
    let injected = false;
    h.store.withAccountLock = (network, account, work) => lock(network, account, async () => {
      if (account === h.owner && !injected) { injected = true; await h.due(); }
      await work();
    });
    await h.service.runOwnerCycle(h.owner);
    assert(h.controls.graphBuilds > counters.builds, 'under-lock revalidation preserves pending retry work');
    const pinned = await h.store.page('localnet', h.owner, { generation: first.coverage.generation! });
    assert.equal(pinned.coverage.checkedAt, first.coverage.checkedAt); assert.equal(pinned.coverage.boundary?.seqno, 100);
    const lastCheck = (await h.store.ownerCheck('localnet', h.owner))!;
    for (const seqno of [97, 98]) {
      h.controls.seqno = seqno;
      h.controls.utime -= 10;
      assert.equal((await h.service.runOwnerCycle(h.owner)).errorCode, 'boundary_behind');
      const stale = await h.page();
      assert.equal(stale.coverage.generation, first.coverage.generation);
      assert.deepEqual(stale.coverage.boundary, lastCheck.boundary, 'a failed check cannot rewind the published coverage boundary');
      // The published ledger stays; the reader is told why the latest check did not update it.
      assert(stale.coverage.issues.includes('related_account_refresh_pending') && stale.coverage.issues.includes('boundary_behind'), stale.coverage.issues.join());
      assert.equal(stale.coverage.issues.filter(issue => issue === 'boundary_behind').length, 1);
    }
    h.controls.seqno = 102;
    h.controls.utime = lastCheck.boundary.utime + 1;
    const fresh = await h.service.runOwnerCycle(h.owner);
    assert.equal(fresh.retry, false);
    assert.equal((await h.page()).coverage.boundary?.seqno, 102);
  } finally { await h.close(); }
  await storageFailure();
  console.log('one pinned boundary, one-batch quiet check, zero projection/generation writes, under-lock retry revalidation and stated check failures passed');
}
/** An owner's own storage failure is stored and shown as ledger_storage_unavailable, not as a failed cycle. */
async function storageFailure() {
  const h = await cycleHarness();
  try {
    const append = h.store.append.bind(h.store); let failures = 0;
    h.store.append = (async (...args: Parameters<typeof append>) => {
      if (!failures++) throw Object.assign(new Error('too many connections'), { code: '53300' });
      return append(...args);
    }) as typeof append;
    assert.equal((await h.service.runOwnerCycle(h.owner)).errorCode, 'ledger_storage_unavailable');
    const page = await h.page();
    assert.equal(page.coverage.publishedAt, null);
    assert.deepEqual(page.coverage.issues, ['history_incomplete', 'ledger_storage_unavailable']);
    assert.equal((await h.service.runOwnerCycle(h.owner)).status, 'published');
    assert(!(await h.page()).coverage.issues.includes('ledger_storage_unavailable'), 'a later published check clears it');
  } finally { await h.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
