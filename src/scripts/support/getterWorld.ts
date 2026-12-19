import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Address, beginCell, Builder, Cell, Dictionary, storeShardAccount, type DictionaryValue, type TupleItem } from '@ton/core';
import { createShardAccount } from '@ton/sandbox';
import type { ChainHead } from '../../data/dataSource';
import { masterAnswer, merkleProof, proofBlock, proofMasterchain } from './fakeLiteEngine';

/** A real network configuration (the perps intermediate-state capture's), so get-methods run as on a network. */
export const GETTER_CONFIG = Cell.fromBoc(readFileSync(join(__dirname, '../fixtures/perps-intermediate-state/config.boc')))[0];

function pushInt(b: Builder, value: bigint) {
  if (value >= -5n && value <= 10n) b.storeUint(0x70 | Number(value & 0xfn), 8);
  else if (value >= -128n && value <= 127n) b.storeUint(0x80, 8).storeInt(value, 8);
  else if (value >= -32768n && value <= 32767n) b.storeUint(0x81, 8).storeInt(value, 16);
  else {
    // PUSHINT (long): 0x82, a 5-bit length l, then the value in 8l+19 bits.
    let l = 0;
    while (l < 31 && (value >= 1n << BigInt(8 * l + 18) || value < -(1n << BigInt(8 * l + 18)))) l++;
    b.storeUint(0x82, 8).storeUint(l, 5).storeInt(value, 8 * l + 19);
  }
}

/** Code of a get-method that drops its method id and leaves `items` (integers, cells, slices, nulls). Given an
 * `exitCode` it throws that instead, with the last item as the exception argument: the one value a thrown get-method's
 * answer carries. The synthetic contract the fake chain's getters run. */
export function constantGetterCode(items: readonly TupleItem[], exitCode?: number): Cell {
  const b = beginCell().storeUint(0x30, 8); // DROP
  const refs: Cell[] = [];
  for (const item of items) {
    if (item.type === 'int') pushInt(b, item.value);
    else if (item.type === 'null') b.storeUint(0x6d, 8); // PUSHNULL
    else if (item.type === 'cell') { b.storeUint(0x88, 8); refs.push(item.cell); } // PUSHREF
    else if (item.type === 'slice') { b.storeUint(0x89, 8); refs.push(item.cell); } // PUSHREFSLICE
    else throw new Error(`constantGetterCode does not push ${item.type}`);
  }
  if (refs.length > 4) throw new Error('constantGetterCode pushes at most four cells');
  if (exitCode !== undefined) { pushInt(b, BigInt(exitCode)); b.storeUint(items.length ? 0xf2f1 : 0xf2f0, 16); } // THROWARGANY, THROWANY
  for (const ref of refs) b.storeRef(ref);
  return b.endCell();
}

const accountValue: DictionaryValue<Cell> = {
  // ShardAccounts leaf: DepthBalanceInfo (split depth 0, balance zero) and then the ShardAccount itself.
  serialize: (cell, builder) => { builder.storeUint(0, 5).storeCoins(0).storeBit(false).storeSlice(cell.beginParse()); },
  parse: slice => slice.asCell(),
};

export type WorldAccount = { address: Address; code: Cell; data?: Cell; balance?: bigint };
export type GetterWorld = ReturnType<typeof getterWorld>;

/** One synthetic masterchain block of the fake chain (`proofMasterchain`) whose basechain shard holds `accounts`,
 * active with the given code, and whose state holds `config`. `answer` is an honest lite server of it: account
 * states with their proofs, the block and the configuration with its proof; anything else is left to the caller. */
export function getterWorld(input: { accounts: readonly WorldAccount[]; seqno?: number; utime?: number; shardSeqno?: number; shardUtime?: number; config?: Cell }) {
  const utime = input.utime ?? 1_700_000_100;
  const dictionary = Dictionary.empty(Dictionary.Keys.BigUint(256), accountValue);
  const raw = new Map<string, Cell>();
  for (const account of input.accounts) {
    const envelope = beginCell().store(storeShardAccount(createShardAccount({ address: account.address, code: account.code,
      data: account.data ?? Cell.EMPTY, balance: account.balance ?? 1_000_000_000n }))).endCell();
    dictionary.set(BigInt(`0x${account.address.hash.toString('hex')}`), envelope);
    raw.set(account.address.toRawString(), envelope.refs[0]);
  }
  const accounts = beginCell().storeDict(dictionary).storeUint(0, 5).storeCoins(0).storeBit(false).endCell();
  const shard = proofBlock(input.shardSeqno ?? 80, input.shardUtime ?? utime - 1, 0, { accounts });
  const master = proofMasterchain(input.seqno ?? 100, utime, shard, input.config ?? GETTER_CONFIG);
  const head: ChainHead = { workchain: -1, shard: master.id.shard, seqno: master.id.seqno, utime,
    rootHashHex: master.id.rootHash.toString('hex'), fileHashHex: master.id.fileHash.toString('hex') };
  const sameBlock = (id: { rootHash: Buffer }) => Buffer.isBuffer(id?.rootHash) && id.rootHash.equals(master.id.rootHash);
  return { shard, master, head,
    /** The honest answer to `request` if it is one this block answers, else undefined. */
    answer(request: any): unknown {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(master);
      if (request.kind === 'liteServer.getAccountState' && sameBlock(request.id)) {
        const address = new Address(request.account.workchain, request.account.id);
        return { id: master.id, shardblk: shard.id, state: raw.get(address.toRawString())?.toBoc() ?? Buffer.alloc(0),
          proof: shard.proof, shardProof: master.proof };
      }
      if (request.kind === 'liteServer.getBlock' && sameBlock(request.id)) return { id: master.id, data: master.cell.toBoc() };
      if (request.kind === 'liteServer.getConfigAll' && sameBlock(request.id))
        return { id: master.id, stateProof: master.headerProof, configProof: merkleProof(master.state).toBoc() };
      return undefined;
    } };
}
