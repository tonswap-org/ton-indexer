import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Blockchain } from '@ton/sandbox';
import { LiteServerAnswerError } from '../data/boundedLiteEngine';
import { ChainReadError, TransactionNotHeldError } from '../data/dataSource';
import { createLiteChainSource } from '../data/liteClientSource';
import { FakeLiteEngine } from './support/fakeLiteEngine';
import { TEST_TRUST } from './support/signedChain';

async function main() {
  const chain = await Blockchain.create();
  const owner = await chain.treasury('local-census-capacity');
  const [tx] = await chain.getTransactions(owner.address, { limit: 1 });
  const original = tx.raw.hash(), missing = Buffer.from(original);
  missing[0] ^= 1;
  const address = owner.address.toRawString();
  const run = async (withOtherReads: boolean) => {
    let release!: () => void;
    const busy = new Promise<void>(resolve => { release = resolve; });
    let prunedProbes = 0, mismatches = 0, census: Record<string, unknown> | undefined;
    const prunedPeer = 35;
    const peers = Array.from({ length: prunedPeer + 1 }, (_, index) => {
      const peer = new FakeLiteEngine(async request => {
        assert.equal(request.kind, 'liteServer.getTransactions');
        if (index === prunedPeer) {
          if (request.hash.equals(original)) {
            await busy;
            return { ids: [{ workchain: 0 }], transactions: tx.raw.toBoc() };
          }
          prunedProbes++;
          throw new LiteServerAnswerError(-400, 'lt not in db');
        }
        assert(index < 3);
        // The first three mismatches trigger the census. Release the unrelated
        // reads the next event-loop turn, once its probes have been submitted.
        if (++mismatches === 4) setImmediate(release);
        throw new LiteServerAnswerError(-400, 'transaction hash mismatch');
      });
      peer.ready = index === prunedPeer;
      return peer;
    });
    const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST,
      peers: peers.map((_, i) => ({ host: '127.0.0.1', port: i + 1, publicKey: Buffer.alloc(32, i + 1) })),
      engineFactory: peer => peers[peer.port - 1],
      logger: { info(msg, fields) { if (msg === 'exact transaction census') census = fields; }, warn() {}, error() {}, debug() {} },
    });
    const background = withOtherReads ? Array.from({ length: 4 }, () =>
      source.getTransactions(address, 1, String(tx.lt), original.toString('base64'))) : [];
    try {
      await nextTurn();
      assert.equal(peers[prunedPeer].active, background.length);
      for (const peer of peers.slice(0, 3)) { peer.ready = true; peer.emit('ready'); }
      const error = await source.getTransactions(address, 1, String(tx.lt), missing.toString('base64'), { definiteAbsence: true })
        .then(() => assert.fail('the retained transaction has a different hash'), error => error);
      const outcome = error instanceof TransactionNotHeldError ? 'transaction_not_held'
        : error instanceof ChainReadError ? error.code : String(error);
      console.log({ background: background.length, outcome, prunedProbes, unreachable: census?.unreachable });
      assert.equal(outcome, 'upstream_unavailable', 'local admission cannot turn an inconclusive census into definitive transaction absence');
    } finally {
      release();
      try { await Promise.all(background); } finally { await source.close(); }
    }
  };
  await run(false);
  await run(true);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
