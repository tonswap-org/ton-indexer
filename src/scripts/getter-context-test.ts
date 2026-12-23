import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Cell } from '@ton/core';
import { runtime } from '@ton/tasm';
import { getterMethodId } from '../data/localGetter';

/**
 * `runProvenGetter` gives a get-method the lite server's context in the fields the emulator can be given: the time,
 * the balance, the own address, the configuration (and the tuple derived from it) and the code. It cannot give the
 * block and transaction logical time, the random seed, the due payment or the previous blocks, and it does not hold
 * the lite server's gas ceiling against ACCEPT or SETGASLIMIT. This test decompiles every compiled contract of the
 * release (TONSWAP_TOLK_DIR, default ../tonswap_tolk, built) and walks each get-method's reachable code: its body,
 * every nested continuation and every method it calls, transitively. It fails if any get-method reaches an
 * instruction that reads a field outside that set, changes its gas, or runs code the walk cannot see.
 * CI runs it in the contracts-validator job (npm run test:contracts), which builds the pinned contracts.
 */
const SUPPORTED = new Set(['now', 'balance', 'myself', 'config', 'unpacked_config', 'code']);
const FIELD: Record<string, string> = {
  NOW: 'now', BLOCKLT: 'block_lt', LTIME: 'trans_lt', RANDSEED: 'rand_seed', RAND: 'rand_seed', RANDU256: 'rand_seed', SETRAND: 'rand_seed',
  ADDRAND: 'rand_seed', BALANCE: 'balance', MYADDR: 'myself', CONFIGROOT: 'config', CONFIGDICT: 'config', CONFIGPARAM: 'config',
  CONFIGOPTPARAM: 'config', MYCODE: 'code', INCOMINGVALUE: 'in_msg_value', STORAGEFEES: 'storage_fees', PREVBLOCKSINFOTUPLE: 'prev_blocks',
  PREVMCBLOCKS: 'prev_blocks', PREVKEYBLOCK: 'prev_blocks', PREVMCBLOCKS_100: 'prev_blocks', UNPACKEDCONFIGTUPLE: 'unpacked_config',
  GLOBALID: 'unpacked_config', GETGASFEE: 'unpacked_config', GETSTORAGEFEE: 'unpacked_config', GETFORWARDFEE: 'unpacked_config',
  GETORIGINALFWDFEE: 'unpacked_config', GETGASFEESIMPLE: 'unpacked_config', GETFORWARDFEESIMPLE: 'unpacked_config', DUEPAYMENT: 'due_payment',
  GETPRECOMPILEDGAS: 'precompiled_gas', INMSGPARAMS: 'in_msg_params', INMSGPARAM: 'in_msg_params',
  ACCEPT: 'gas', SETGASLIMIT: 'gas', BUYGAS: 'gas', COMMIT: 'commit',
  // Code the walk cannot follow: made from data, run in a child VM, or kept in a library cell.
  BLESS: 'dynamic_code', BLESSARGS: 'dynamic_code', BLESSVARARGS: 'dynamic_code', RUNVM: 'dynamic_code', RUNVMX: 'dynamic_code',
  PSEUDO_EXOTIC: 'dynamic_code',
};
/** SmartContractInfo, by index (crypto/smc-envelope/SmartContract.cpp `prepare_vm_c7`). */
const PARAM = ['magic', 'actions', 'msgs_sent', 'now', 'block_lt', 'trans_lt', 'rand_seed', 'balance', 'myself', 'config', 'code',
  'in_msg_value', 'storage_fees', 'prev_blocks', 'unpacked_config', 'due_payment', 'precompiled_gas', 'in_msg_params'];

type Node = { $?: string; [key: string]: unknown };
function fieldOf(node: Node): string | null {
  const op = node.$!;
  if (FIELD[op]) return FIELD[op];
  if (op.startsWith('INMSG_')) return 'in_msg_params';
  if (op === 'GETPARAM' || op === 'GETPARAMLONG') return PARAM[node.arg0 as number] ?? `param${node.arg0}`;
  if (op === 'PUSHCTR' || op === 'PUSHCTRX' || op === 'POPCTR' || op === 'POPCTRX' || op === 'SETCONTCTR' || op === 'SAVECTR')
    return op.endsWith('X') || node.arg0 === 7 ? 'raw_c7' : null;
  return null;
}

/** The fields read by each method of `code`, through its own code and the methods it calls. */
function methodFields(code: Cell): Map<number, Set<string>> {
  const top = runtime.decompileCell(code) as unknown as Node[];
  const dictionary = top.find(instruction => instruction.$ === 'DICTPUSHCONST') as { arg1: { methods: Array<{ id: number; instructions: unknown }> } } | undefined;
  assert(dictionary, 'a compiled contract dispatches through a method dictionary');
  const methods = new Map(dictionary.arg1.methods.map(method => [method.id, method.instructions]));
  const own = new Map<number, { fields: Set<string>; calls: Set<number> }>();
  for (const [id, body] of methods) {
    const fields = new Set<string>(), calls = new Set<number>();
    const visit = (node: unknown) => {
      if (!node || typeof node !== 'object' || node instanceof Cell) return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      const record = node as Node;
      if (record.$ === 'DecompiledDict') return;
      if (typeof record.$ === 'string' && record.$ !== 'Instructions' && record.$ !== 'DecompiledMethod') {
        const field = fieldOf(record);
        if (field) fields.add(field);
        if (/^(CALLDICT|CALLDICT_LONG|JMPDICT|PREPAREDICT)$/.test(record.$)) calls.add(record.arg0 as number);
      }
      for (const [key, value] of Object.entries(record)) if (key !== '$') visit(value);
    };
    visit(body);
    own.set(id, { fields, calls });
  }
  const reached = new Map<number, Set<string>>();
  for (const id of methods.keys()) {
    const fields = new Set<string>(), seen = new Set<number>(), pending = [id];
    while (pending.length) {
      const next = pending.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const entry = own.get(next);
      if (!entry) { fields.add('dynamic_code'); continue; }
      entry.fields.forEach(field => fields.add(field));
      pending.push(...entry.calls);
    }
    reached.set(id, fields);
  }
  return reached;
}

function getterNames(directory: string): Map<number, string> {
  const names = new Map<number, string>();
  const walk = (path: string) => {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) walk(child);
      else if (child.endsWith('.tolk'))
        for (const match of readFileSync(child, 'utf8').matchAll(/^\s*get\s+(?:fun\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*\(/gm)) names.set(getterMethodId(match[1]), match[1]);
    }
  };
  walk(directory);
  return names;
}

function main() {
  const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));
  const manifestPath = join(tolk, 'build/manifest.json');
  assert(existsSync(manifestPath), `a built contracts checkout at ${tolk} (TONSWAP_TOLK_DIR)`);
  const targets = Object.keys((JSON.parse(readFileSync(manifestPath, 'utf8')) as { targets: Record<string, unknown> }).targets);
  const names = getterNames(join(tolk, 'contracts'));
  const refused: string[] = [];
  let getters = 0;
  const receivers = new Map<string, Set<string>>();
  for (const target of targets) {
    const fields = methodFields(Cell.fromBoc(readFileSync(join(tolk, 'build', `${target}.boc`)))[0]);
    receivers.set(target, fields.get(0) ?? new Set());
    for (const [id, read] of fields) {
      if (id < 0x10000) continue;
      getters++;
      const outside = [...read].filter(field => !SUPPORTED.has(field));
      if (outside.length) refused.push(`${target}.${names.get(id) ?? `method ${id}`}: ${outside.sort().join(', ')}`);
    }
  }
  // The walk is not blind: it sees, in the message handlers, the fields no get-method may read.
  assert(receivers.get('T3Hub')?.has('trans_lt'), 'T3Hub reads the transaction logical time when it takes a message');
  assert(receivers.get('PerpsEngine')?.has('rand_seed'), 'PerpsEngine reads the random seed when it takes a message');
  assert(receivers.get('T3RecoveryProof')?.has('prev_blocks'), 'T3RecoveryProof reads the previous blocks when it takes a message');
  assert(getters > 100, `the release's get-methods were found (${getters})`);
  assert.deepEqual(refused, [], 'every get-method reads only context the local executor gives as a lite server does');
  console.log(`getter context ok: ${getters} get-methods of ${targets.length} contracts read only ${[...SUPPORTED].join(', ')}`);
}
main();
