import { Address, beginCell, Cell, CellType, crc16, Dictionary, loadShardAccount, parseTuple, type TupleItem } from '@ton/core';
import type { ExecutorGetMethodArgs, ExecutorGetMethodResult } from '@ton/sandbox';
import type { ProvenAccount } from './liteProof';

/** The gas a lite server gives one get-method run (`client_method_gas_limit`, validator/impl/liteserver.hpp). */
export const LITE_GETTER_GAS_LIMIT = 300_000n;
/** The exit code a lite server answers for an account that is absent, uninitialized or frozen (`finish_runSmcMethod`). */
export const INACTIVE_ACCOUNT_EXIT_CODE = -256;
/** Library cells one run may have to be given; TVM itself stops a run at 8 library loads. */
const MAX_LIBRARIES = 8;
/** From global version 15 a lite server gives a get-method only the public libraries, never the account's own
 * (validator/impl/liteserver.cpp, doc/GlobalVersions.md). Older networks are not supported here. */
const PUBLIC_LIBRARIES_ONLY_VERSION = 15;

/** The method id `liteServer.runSmcMethod` is asked for by name (ton-lite-client `runMethod`). */
export const getterMethodId = (method: string): number => crc16(Buffer.from(method)).readUInt16BE(0) | 0x10000;

export type GetterExecutor = { runGetMethod(args: ExecutorGetMethodArgs): Promise<ExecutorGetMethodResult> };
/** Library cells by their representation hash, from anywhere: `runProvenGetter` keeps only cells whose hash is
 * the one asked for, so a library is exactly the content the chain's library reference names. */
export type LibraryLoader = (hashes: readonly Buffer[]) => Promise<readonly Cell[]>;
export type ProvenGetterInput = { address: Address; account: ProvenAccount; config: Cell; method: string; args: readonly TupleItem[] };
export type GetterAnswer = { exitCode: number; stack: TupleItem[] };

export class LocalGetterUnavailableError extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'LocalGetterUnavailableError'; }
}

function globalVersion(config: Cell): number {
  const params = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), config);
  const capabilities = params.get(8)?.beginParse();
  if (!capabilities || capabilities.loadUint(8) !== 0xc4) throw new LocalGetterUnavailableError('Configuration has no global version.');
  return capabilities.loadUint(32);
}

/** No pruned branch anywhere: a run that reached one would fail where the chain's own run does not. */
function assertComplete(root: Cell, what: string) {
  const pending = [root], seen = new Set<Cell>();
  while (pending.length) {
    const cell = pending.pop()!;
    if (seen.has(cell)) continue;
    seen.add(cell);
    if (cell.type === CellType.PrunedBranch || cell.type === CellType.MerkleProof || cell.type === CellType.MerkleUpdate)
      throw new LocalGetterUnavailableError(`${what} is not complete.`);
    pending.push(...cell.refs);
  }
}

/** Whether a get-method of this account runs at all; a lite server answers any other account with
 * `INACTIVE_ACCOUNT_EXIT_CODE` and an empty stack. */
export const isActiveAccount = (account: ProvenAccount): boolean => !!account.shardAccount
  && loadShardAccount(account.shardAccount.beginParse()).account?.storage.state.type === 'active';

/** The configuration as the emulator takes it, serialized once per configuration (one per key-block epoch). */
const serializedConfigs = new WeakMap<Cell, string>();
function serializedConfig(config: Cell): string {
  let serialized = serializedConfigs.get(config);
  if (serialized === undefined) {
    assertComplete(config, 'Configuration');
    serializedConfigs.set(config, serialized = config.toBoc().toString('base64'));
  }
  return serialized;
}

const libraryHash = (cell: Cell): Buffer | null => {
  if (cell.type !== CellType.Library) return null;
  const s = cell.beginParse(true);
  s.loadUint(8);
  return s.loadBuffer(32);
};

/**
 * Run get-method `method` of a proven account as a lite server runs it at the account's block
 * (`liteServer.runSmcMethod`), but here, on proven data only. The VM context the emulator builds equals the lite
 * server's in every field our getters read (now, balance, own address, configuration, code, the configuration
 * tuple derived from them): `now` is the generation time of the shard state that holds the account, the
 * configuration is the one of the masterchain block, and the gas limit is the server's. Fields this emulator
 * cannot be given (block and transaction logical time, due payment, the random seed) are read by no getter of
 * the release; `getter-context-test` holds that against the compiled contracts.
 */
export async function runProvenGetter(executor: GetterExecutor, input: ProvenGetterInput, loadLibraries: LibraryLoader): Promise<GetterAnswer> {
  const { shardAccount, genUtime } = input.account;
  const account = shardAccount ? loadShardAccount(shardAccount.beginParse()).account : null;
  if (!account || account.storage.state.type !== 'active') return { exitCode: INACTIVE_ACCOUNT_EXIT_CODE, stack: [] };
  if (!account.addr.equals(input.address)) throw new LocalGetterUnavailableError('Proven account belongs to another address.');
  const { code, data, libraries } = account.storage.state.state;
  if (!code || !data) throw new LocalGetterUnavailableError('Active account without code or data.');
  if (libraries && libraries.size > 0 && globalVersion(input.config) < PUBLIC_LIBRARIES_ONLY_VERSION)
    throw new LocalGetterUnavailableError('Account libraries before global version 15 are not supported.');
  const config = serializedConfig(input.config);
  const extra = account.storage.balance.other;
  const extraCurrency = extra && extra.size > 0 ? Object.fromEntries(extra.keys().map(id => [id, extra.get(id)!])) : undefined;

  const held = Dictionary.empty(Dictionary.Keys.Buffer(32), Dictionary.Values.Cell());
  const fetch = async (hash: Buffer) => {
    if (held.size >= MAX_LIBRARIES) throw new LocalGetterUnavailableError('Getter needs too many libraries.');
    const found = (await loadLibraries([hash])).find(cell => cell.hash().equals(hash));
    if (!found) throw new LocalGetterUnavailableError(`Library ${hash.toString('hex')} is unavailable.`);
    held.set(hash, found);
  };
  // A code root that is itself a library reference (a jetton wallet of a token that keeps its wallet code in a
  // library) cannot start without the library.
  const codeLibrary = libraryHash(code);
  if (codeLibrary) await fetch(codeLibrary);
  for (;;) {
    let result: ExecutorGetMethodResult;
    try {
      result = await executor.runGetMethod({
        code, data, methodId: getterMethodId(input.method), stack: [...input.args], config,
        verbosity: 'short', libs: held.size ? beginCell().storeDictDirect(held).endCell() : undefined, address: input.address,
        unixTime: genUtime, balance: account.storage.balance.coins, randomSeed: Buffer.alloc(32), gasLimit: LITE_GETTER_GAS_LIMIT,
        debugEnabled: false, extraCurrency,
      });
    } catch (cause) { throw new LocalGetterUnavailableError('Get-method emulation failed.', cause); }
    const output = result.output;
    if (!output.success) throw new LocalGetterUnavailableError(`Get-method emulation refused: ${output.error}`);
    if (output.missing_library) {
      const hash = Buffer.from(output.missing_library, 'hex');
      if (hash.length !== 32 || held.get(hash)) throw new LocalGetterUnavailableError('Get-method emulation reported an unusable library.');
      await fetch(hash);
      continue;
    }
    if (!Number.isSafeInteger(output.vm_exit_code)) throw new LocalGetterUnavailableError('Get-method emulation returned no exit code.');
    return { exitCode: output.vm_exit_code, stack: parseTuple(Cell.fromBase64(output.stack)) };
  }
}
