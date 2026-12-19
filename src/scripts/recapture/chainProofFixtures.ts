/** Capture real `liteServer.getBlockProof` answers for chain-proof-test.ts. Read-only: it only asks public lite
 * servers for proofs. Every answer is verified before it is kept.
 *
 *   tsx src/scripts/recapture/chainProofFixtures.ts <mainnet|testnet> <absolute global-config.json> <state directory>
 *
 * The first run walks the key blocks from the network's published init block to the present (some hundred
 * answers) and saves the newest one in the state directory; later runs start there. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Functions, type liteServer_getBlockProof } from 'ton-lite-client/dist/schema';
import type { TLFunction } from 'ton-tl';
import { AbortableLitePeer, BoundedLiteEngine } from '../../data/boundedLiteEngine';
import { decodeBlockProof, verifyBlockProof, type ProvenBlock } from '../../data/chainProof';
import { ChainTrust, loadChainTrust } from '../../data/chainTrust';
import { sameProofBlock, type ProofBlockId } from '../../data/liteProof';
import { loadLiteserverPool } from '../../data/liteserverPool';

const [, , network, pool, stateDirectory] = process.argv;
if ((network !== 'mainnet' && network !== 'testnet') || !pool || !stateDirectory) throw new Error('usage: chainProofFixtures.ts <mainnet|testnet> <global-config.json> <state directory>');

const BLOCK_PROOF: TLFunction<liteServer_getBlockProof, Buffer> = {
  encodeRequest: Functions.liteServer_getBlockProof.encodeRequest, decodeResponse: decoder => Buffer.from(decoder.readObject()),
};
const plain = (id: ProofBlockId) => ({ seqno: id.seqno, rootHash: id.rootHash.toString('hex'), fileHash: id.fileHash.toString('hex') });
type Case = { known: ReturnType<typeof plain>; target?: ReturnType<typeof plain>; answer: string };

async function main() {
  // The published anchor only: the saved state below is this script's own verified walk from it.
  const options = loadChainTrust(network as 'mainnet' | 'testnet', undefined, stateDirectory);
  mkdirSync(stateDirectory, { recursive: true });
  const trust = new ChainTrust(network as 'mainnet' | 'testnet', options);
  const engine = new BoundedLiteEngine(loadLiteserverPool(pool).map(peer => new AbortableLitePeer(`tcp://${peer.host}:${peer.port}`, peer.publicKey)));
  // `keyFloor`: for a proof asked from a block that is not a key block, the key block before it (see `verifyBlockProof`).
  const ask = async (known: ProofBlockId, target?: ProofBlockId, keyFloor?: number) => {
    for (let failures = 0; ; failures++) {
      try {
        return await engine.query(BLOCK_PROOF, { kind: 'liteServer.getBlockProof', mode: target ? 1 : 2,
          knownBlock: { kind: 'tonNode.blockIdExt', ...known }, targetBlock: target ? { kind: 'tonNode.blockIdExt', ...target } : null },
        { timeout: 20_000, bulk: true, validate: answer => { verifyBlockProof(known, decodeBlockProof(answer as Buffer), undefined, keyFloor); } });
      } catch (error) {
        // Public peers connect slowly and drop requests; the proof itself is verified above.
        console.log('retrying', known.seqno, target?.seqno ?? 'last', String((error as { attempts?: { cause?: unknown }[] }).attempts?.at(-1)?.cause ?? error).slice(0, 200));
        if (failures >= 20) throw error;
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
    }
  };
  const cases: Record<string, Case> = {};
  const keep = (name: string, known: ProofBlockId, target: ProofBlockId | undefined, answer: Buffer, keyFloor?: number) => {
    cases[name] = { known: plain(known), ...(target ? { target: plain(target) } : {}), answer: answer.toString('base64') };
    return verifyBlockProof(known, decodeBlockProof(answer), undefined, keyFloor);
  };
  try {
    // From the published init block: what the server sends first (16 links, not complete), and the first link alone.
    const first = await ask(options.anchor), firstSteps = decodeBlockProof(first).steps;
    if (first.length < 200_000) keep('init-many', options.anchor, undefined, first);
    keep('init-step', options.anchor, firstSteps[0].to, await ask(options.anchor, firstSteps[0].to));
    // Walk to the newest key block.
    // The one server asked is taken at its word for where the chain ends: the fixtures are checked when they are used.
    for (let answers = 0, walked = false; !walked; answers++) {
      const known = trust.keyBlock(), chain = trust.verify(known, await ask(known));
      walked = chain.complete;
      if (!chain.complete && trust.keyBlock().seqno <= known.seqno) throw new Error('Block proof made no progress.');
      if (answers % 20 === 0) console.log('walking', trust.keyBlock().seqno);
    }
    // Two blocks the servers name as their last, a few blocks apart, proven from the same key block. (A proof asked
    // without a target is not used for heads: public mainnet servers were seen to repeat an old one for minutes.)
    const last = async (): Promise<ProofBlockId> => {
      for (let failures = 0; ; failures++) {
        try {
          const info = await engine.query(Functions.liteServer_getMasterchainInfoExt, { kind: 'liteServer.getMasterchainInfoExt', mode: 0 }, {});
          return { workchain: -1, shard: '-9223372036854775808', seqno: info.last.seqno, rootHash: info.last.rootHash, fileHash: info.last.fileHash };
        } catch (error) {
          if (failures >= 20) throw error;
          await new Promise(resolve => setTimeout(resolve, 1_000));
        }
      }
    };
    let key: ProofBlockId, a: ProvenBlock, b: ProvenBlock;
    for (;;) {
      key = trust.keyBlock();
      const claimedA = await last(), first = await ask(key, claimedA);
      await new Promise(resolve => setTimeout(resolve, 3_000));
      const claimedB = await last(), second = await ask(key, claimedB);
      const one = trust.verify(key, first, claimedA).block, two = trust.verify(key, second, claimedB).block;
      if (!sameProofBlock(trust.keyBlock(), key) || !one || !two || one.id.seqno >= two.id.seqno || one.keyBlock || two.keyBlock) {
        console.log('heads not usable', key.seqno, trust.keyBlock().seqno, one?.id.seqno, two?.id.seqno);
        continue;
      }
      a = keep('head-a', key, claimedA, first).block!; b = keep('head-b', key, claimedB, second).block!;
      console.log('heads', a.id.seqno, b.id.seqno, 'from key block', key.seqno);
      break;
    }
    // From an ordinary block back to its key block, and from it to a later block through that key block.
    const back = keep('back', a.id, key, await ask(a.id, key));
    if (!back.block?.keyBlock) throw new Error('The back link did not reach the key block.');
    keep('back-forward', a.id, b.id, await ask(a.id, b.id, a.prevKeyBlockSeqno), a.prevKeyBlockSeqno);
    const directory = join(__dirname, '../fixtures/chain-proof');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${network}.json.gz`), gzipSync(JSON.stringify({ network, capturedAt: new Date().toISOString(),
      anchor: plain(options.anchor), keyBlock: plain(key), cases })));
    for (const [name, value] of Object.entries(cases)) console.log(name, Buffer.from(value.answer, 'base64').length, 'bytes',
      decodeBlockProof(Buffer.from(value.answer, 'base64')).steps.map(step => step.kind === 'forward' ? step.signatures.kind : 'back').join(','));
  } finally { engine.close(); }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
