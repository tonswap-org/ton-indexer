/** Checks the proofs in formal/ against the source as it is now: writes the generated file, compiles every file with
 * warnings as errors, and accepts the theorems only if they rest on Lean's three standard axioms. */
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const AXIOMS = ['propext', 'Classical.choice', 'Quot.sound'];
/** Words that would let a proof pass without being one. */
const BANNED = /\b(sorry|admit|axiom|native_decide|unsafe|partial|implemented_by|extern|ofReduceBool|trustCompiler|skipKernelTC|debug\.\w+)\b/;
export class ProofError extends Error {}

function run(args: string[], cwd: string, path: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    // elan reads formal/lean-toolchain, which names the exact version.
    const child = spawn('lean', args, { cwd, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:${join(homedir(), '.elan/bin')}`, LEAN_PATH: path } });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += String(chunk); });
    child.on('error', error => reject(new ProofError(`Lean is not available: ${error.message}. Install elan (https://github.com/leanprover/elan).`)));
    child.on('exit', code => resolve({ code, output }));
  });
}
/** The source without comments and text literals, so that prose may use any word. */
const code = (text: string) => text.replace(/\/-[\s\S]*?-\//g, ' ').replace(/--.*$/gm, ' ').replace(/"(?:\\.|[^"\\])*"/g, '""');

export interface Checked { theorems: string[]; seconds: number }
/** Compiles the generated files, by name, with the files of `root`/formal in `build`. `only` limits it to these files and what they import.
 * `ready` is an earlier build of the same formal files: what rests on no generated file is taken from there. */
export async function check(root: string, generated: Record<string, string>, build: string, only?: string[], ready?: string): Promise<Checked> {
  const started = Date.now(), formal = join(root, 'formal');
  rmSync(build, { recursive: true, force: true }); mkdirSync(build, { recursive: true });
  for (const file of readdirSync(formal)) copyFileSync(join(formal, file), join(build, file));
  for (const [name, text] of Object.entries(generated)) writeFileSync(join(build, `${name}.lean`), text);
  const files = new Map(readdirSync(build).filter(file => file.endsWith('.lean')).map(file => {
    const text = readFileSync(join(build, file), 'utf8'), found = BANNED.exec(code(text)); if (found) throw new ProofError(`${file} uses ${found[0]}`);
    return [file.slice(0, -5), [...text.matchAll(/^import (\w+)$/gm)].map(match => match[1]!)] as const;
  }));
  const wanted = new Set<string>(), want = (name: string): void => { if (wanted.has(name)) return; const needs = files.get(name); if (!needs) return; wanted.add(name); needs.forEach(want); };
  (only ?? [...files.keys()]).forEach(want);
  const rests = (name: string): boolean => name in generated || (files.get(name) ?? []).some(rests);
  const compiled = new Map<string, Promise<void>>();
  const compile = (name: string): Promise<void> => {
    const known = compiled.get(name); if (known) return known;
    const work = Promise.all((files.get(name) ?? []).filter(need => files.has(need)).map(compile)).then(async () => {
      if (ready && !rests(name)) return copyFileSync(join(ready, `${name}.olean`), join(build, `${name}.olean`));
      const { code, output } = await run(['-DwarningAsError=true', '-o', `${name}.olean`, `${name}.lean`], build, build);
      if (code !== 0 || output.trim()) throw new ProofError(`${name}.lean does not hold:\n${output.slice(0, 4000)}`);
    });
    compiled.set(name, work); return work;
  };
  const outcomes = await Promise.allSettled([...wanted].map(compile)), failed = outcomes.find(outcome => outcome.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  // What every theorem rests on, as the kernel sees it.
  const mine = [...wanted];
  writeFileSync(join(build, 'Audit.lean'), `import Lean\n${mine.map(name => `import ${name}`).join('\n')}
open Lean in
#eval show CoreM Unit from do
  let env ← getEnv
  let mine := [${mine.map(name => `\`${name}`).join(', ')}]
  for (name, info) in env.constants.map₁.toList do
    let some index := env.getModuleIdxFor? name | continue
    unless mine.contains env.header.moduleNames[index.toNat]! do continue
    if info matches .axiomInfo _ then IO.println s!"AXIOM {name}"
    unless name.isInternal do
      if info matches .thmInfo _ then
        IO.println s!"THEOREM {name} {(← collectAxioms name).toList}"
`);
  const audit = await run(['Audit.lean'], build, build); if (audit.code !== 0) throw new ProofError(`The axiom check failed:\n${audit.output.slice(0, 4000)}`);
  const theorems: string[] = [];
  for (const line of audit.output.split('\n')) {
    if (line.startsWith('AXIOM ')) throw new ProofError(`${line.slice(6)} is an axiom`);
    const match = /^THEOREM (.+) \[(.*)\]$/.exec(line); if (!match) continue;
    const used = match[2]!.split(', ').filter(Boolean), other = used.filter(name => !AXIOMS.includes(name));
    if (other.length) throw new ProofError(`${match[1]} rests on ${other.join(', ')}`); theorems.push(match[1]!);
  }
  if (!theorems.length) throw new ProofError('No theorem was found');
  return { theorems: theorems.sort(), seconds: (Date.now() - started) / 1000 };
}
