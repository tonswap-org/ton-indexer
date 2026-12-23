"""Runs one native capture producer and retains what it ran.

    python3 producer-runner.py <spec.json>

The spec names every path, so one runner serves every corpus and any checkout:

    {"web": "<tonswap_web checkout>", "contracts": "<tonswap_tolk checkout>", "out": "<new run directory>",
     "run": "<re-capture run directory>",     # the <run> root; `out` and every input lie under it
     "indexer": "<ton-indexer checkout>",     # optional; default: the web checkout's sibling ton-indexer
     "repo": "web" | "contracts",            # where the suite runs
     "tests": ["tests/wire/x.test.ts", ...],  # suite files, relative to that repository
     "command": [...],                        # optional explicit argv (contracts producers); default: vitest run <tests>
     "seeds": ["web:tests/setup/release.ts", "contracts:tests/helpers/x.ts", ...],   # extra closure roots
     "env": {"TONSWAP_X_OUTPUT": "captures", ...},  # each value is a path under <out> (a directory, or a file the suite writes)
     "inputs": {"TONSWAP_X_INPUT": "<file>"},  # optional; files an earlier step produced, locked like sources
     "outputs": ["captures", ...],            # directories whose files the receipt lists (default: the env values)
     "patches": [{"repo": "contracts", "file": "...", "find": "...", "replace": "..."}],  # optional producer variant
     "timeoutScale": 12,                      # optional, 1..100: TONSWAP_CAPTURE_TIMEOUT_SCALE for the suite's own time
                                              # limits (web captureTimeLimit, contracts captureTimeoutEnvironment.cjs);
                                              # recorded in the receipt when above 1
     "lockSchema": "...", "receiptSchema": "...", "log": "native.log"}

Every path the runner records (lock, receipt, log) names a file relative to a named root, never the absolute path of
this machine: <web>, <contracts> and <indexer> (the checkouts the suite ran in; a patched variant's private copies) and
<run> (the re-capture run directory). The suite's output is logged with the same substitution (and the home directory as
~), and the suite gets TONSWAP_RECAPTURE_RUN=<run> so the files it records name the same roots.

Steps, as in the producers that made the committed corpora:
1. Walks the relative import closure of the suite (TypeScript/JavaScript/Vue, both repositories), adds both
   package locks, the pinned native transaction worker (its build manifest and transport source; the executable by
   identity only: path, size and digest, its bytes being the contracts checkout's), the contracts build's manifest and every
   target's artifact (<contracts>/build, which is also TONSWAP_CONTRACT_BUILD_DIR), the vendored jetton sources, the opcode
   registries and every compiler input of the build (virtual inputs rendered by the build's own knownSources).
2. Copies each file (but the worker executable) to <out>/source/{web,contracts,indexer}/<path> and each virtual input
   to <out>/virtual/<input>, and writes <out>/source-lock.json with the sha256 of each.
3. Runs the suite with only the spec's TONSWAP_* variables (and TONSWAP_CAPTURE_TIMEOUT_SCALE when the spec scales the
   suite's time limits), logs to <out>/<log>.
4. Re-hashes every locked file and writes <out>/completion.json: command, times, exit code, changed sources,
   every output (path, bytes, sha256) and the log digest. Exits non-zero if the suite failed or a source changed.
Installed npm dependency bytes are not reconstructed from the locks; the receipt says so.
"""
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

NODE = Path(shutil.which('node') or '/opt/homebrew/opt/node@22/bin/node')
IMPORT = re.compile(r"""(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)['"](\.[^'"]+)['"]""")
SUFFIXES = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.vue']


def sha(path_or_bytes):
    data = path_or_bytes if isinstance(path_or_bytes, bytes) else Path(path_or_bytes).read_bytes()
    return hashlib.sha256(data).hexdigest()


def build_files(build):
    """The build's own files: its manifest and one artifact a target. Other tools leave their output in the same
    directory (a proof coverage cache of tens of megabytes), which no suite reads and no record may carry."""
    files = [build / 'manifest.json', *(build / f'{target}.boc' for target in json.loads((build / 'manifest.json').read_text())['targets'])]
    missing = [p.name for p in files if not p.is_file()]
    assert not missing, f'the contracts build lacks {missing}'
    return files


def named_roots(run, checkouts):
    """The roots a recorded path is named under, deepest first: a patched variant's private checkouts lie in the run."""
    return sorted([('run', run), *checkouts.items()], key=lambda item: len(str(item[1])), reverse=True)


def named(path, roots):
    """`<root>/relative/path` for a path under one of `roots` (named_roots)."""
    path = Path(path)
    for name, root in roots:
        if path == root or path.is_relative_to(root):
            relative = path.relative_to(root).as_posix()
            return f'<{name}>' if relative == '.' else f'<{name}>/{relative}'
    raise AssertionError(f'{path} lies under no named root')


def named_text(text, roots, home):
    """A line of the suite's output with every root directory named and the home directory as ~."""
    for name, root in roots:
        text = text.replace(str(root), f'<{name}>')
    return text.replace(str(home), '~')


def main():
    spec = json.loads(Path(sys.argv[1]).read_text())
    web, contracts = Path(spec['web']).resolve(), Path(spec['contracts']).resolve()
    # Some web suites import the sibling indexer (../ton-indexer) to collect evidence the way the service does.
    indexer = Path(spec.get('indexer') or web.parent / 'ton-indexer').resolve()
    out, run = Path(spec['out']).resolve(), Path(spec['run']).resolve()
    assert out.is_relative_to(run), 'the producer directory lies in the run directory'
    out.mkdir(parents=True, mode=0o700)
    patches = []
    if spec.get('patches'):
        # A producer variant runs in a private copy of both checkouts (installed modules linked, not copied), so the
        # declared edits never touch a shared checkout. Each edit replaces exactly one occurrence and is recorded.
        isolated = out / 'isolated'
        for name, source in [('tonswap_web', web), ('tonswap_tolk', contracts)]:
            shutil.copytree(source, isolated / name, symlinks=True, ignore=shutil.ignore_patterns('node_modules', '.git', '.local'))
            (isolated / name / 'node_modules').symlink_to(source / 'node_modules')
        if indexer.is_dir():
            (isolated / 'ton-indexer').symlink_to(indexer)
        web, contracts = isolated / 'tonswap_web', isolated / 'tonswap_tolk'
        for patch in spec['patches']:
            target = {'web': web, 'contracts': contracts}[patch['repo']] / patch['file']
            before = target.read_text()
            assert before.count(patch['find']) == 1, f"patch target must occur once: {patch['file']}"
            target.write_text(before.replace(patch['find'], patch['replace']))
            patches.append({**patch, 'beforeSha256': sha(before.encode()), 'afterSha256': sha(target)})
    build = contracts / 'build'
    repo = web if spec.get('repo', 'web') == 'web' else contracts
    roots = {'web': web, 'contracts': contracts, 'indexer': indexer}
    recorded = named_roots(run, roots)

    seen, queue = set(), [repo / t for t in spec['tests']]
    queue += [roots[s.split(':', 1)[0]] / s.split(':', 1)[1] for s in spec.get('seeds', [])]
    if repo == web:
        queue += [web / 'vitest.config.ts', web / 'tests/setup/release.ts']
    while queue:
        p = queue.pop().resolve()
        if p in seen or 'node_modules' in p.parts or not p.is_file():
            continue
        seen.add(p)
        if p.suffix not in ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.vue']:
            continue
        for rel in IMPORT.findall(p.read_text(errors='replace')):
            candidate = p.parent / rel
            for possible in [candidate, *[Path(str(candidate) + s) for s in SUFFIXES], candidate / 'index.ts']:
                if possible.is_file():
                    queue.append(possible)
                    break
    for root in (web, contracts):
        seen.update([root / 'package.json', root / 'package-lock.json'])
    if any(p.is_relative_to(indexer) for p in seen):
        seen.update([indexer / 'package.json', indexer / 'package-lock.json'])
    worker = contracts / 'tests/fixtures/native/transaction-worker-build.json'
    seen.add(worker)
    worker_manifest = json.loads(worker.read_text())
    worker_binary = (worker.parent / worker_manifest['binary']['path']).resolve()
    seen.update([worker_binary, worker.parent / worker_manifest['source']['path']])
    seen.update(build_files(build))
    seen.update(p for p in (contracts / 'contracts/vendor').rglob('*') if p.is_file() and not p.name.startswith('.'))
    seen.update(p for p in [contracts / 'config/opcodes.json', contracts / 'config/opcodes.retired.json',
                            contracts / 'contracts/targets.ts', contracts / 'scripts/build/compiler.json'] if p.is_file())

    # Every exact compiler input of the build, physical or rendered in memory (opcode includes, wallet geometry).
    virtual = json.loads(subprocess.check_output(
        [str(NODE), '-r', 'ts-node/register/transpile-only', '-e',
         "const fs=require('fs'),b=require('./scripts/build/build');process.stdout.write(JSON.stringify("
         "b.knownSources(JSON.parse(fs.readFileSync('build/manifest.json','utf8')),require('path').resolve('build'))));"],
        cwd=contracts, text=True))
    built = json.loads((build / 'manifest.json').read_text())
    compiler_inputs = {}
    for target, meta in built['targets'].items():
        for name, expected in meta['inputs'].items():
            data = virtual[name].encode() if name in virtual else (contracts / name).read_bytes()
            assert sha(data) == expected, (target, name)
            compiler_inputs[name] = {'sha256': expected, 'virtual': name in virtual}
            if name not in virtual:
                seen.add(contracts / name)
    virtual_files = []
    for name, meta in sorted(compiler_inputs.items()):
        if not meta['virtual']:
            continue
        target = out / 'virtual' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(virtual[name])
        virtual_files.append({'input': name, 'snapshot': str(target.relative_to(out)), 'sha256': sha(target)})

    files, physical = [], {}
    for p in sorted(seen):
        if not p.is_file():
            continue
        physical[named(p, recorded)] = p
        if p == worker_binary:
            # The pinned executable is the contracts checkout's own file: the lock names it by size and digest only.
            files.append({'path': named(p, recorded), 'bytes': p.stat().st_size, 'sha256': sha(p)})
            continue
        name = next(n for n, root in roots.items() if p.is_relative_to(root))
        relative = Path(name) / p.relative_to(roots[name])
        target = out / 'source' / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(p, target)
        files.append({'path': named(p, recorded), 'snapshot': str(target.relative_to(out)), 'bytes': p.stat().st_size, 'sha256': sha(p)})
    # Inputs written by an earlier step (for example an indexer collector's output) are part of what the suite ran.
    for name, value in sorted(spec.get('inputs', {}).items()):
        p = Path(value).resolve()
        assert name.startswith('TONSWAP_') and p.is_file(), name
        target = out / 'source' / 'inputs' / name / p.name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(p, target)
        physical[named(p, recorded)] = p
        files.append({'path': named(p, recorded), 'snapshot': str(target.relative_to(out)), 'bytes': p.stat().st_size, 'sha256': sha(p)})
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()
    lock = {'schema': spec['lockSchema'], 'startedAt': started,
            'scope': 'Relative import closure, package locks, the contracts build and its exact compiler inputs, and the pinned '
                     'native worker. Installed npm dependency bytes are not reconstructed from package locks. Native sandbox evidence, not '
                     'deployment qualification.',
            'files': files, 'compilerInputs': compiler_inputs, 'virtualFiles': virtual_files, 'patches': patches}
    (out / 'source-lock.json').write_text(json.dumps(lock, indent=2) + '\n')

    env = {k: v for k, v in os.environ.items() if not k.startswith('TONSWAP_') and k not in ('NODE_OPTIONS', 'TS_NODE_PROJECT')}
    env['PATH'] = f'{NODE.parent}:{env["PATH"]}'
    env['TONSWAP_CONTRACT_BUILD_DIR'] = str(build)
    env['TONSWAP_REQUIRE_WIRE_CONFORMANCE'] = '1'
    env['TONSWAP_RECAPTURE_RUN'] = str(run)
    for name, folder in spec.get('env', {}).items():
        assert name.startswith('TONSWAP_') and not Path(folder).is_absolute() and '..' not in Path(folder).parts
        env[name] = str(out / folder)
        (out / folder).parent.mkdir(parents=True, exist_ok=True)  # a value may name a file the suite writes
    for name, value in spec.get('inputs', {}).items():
        env[name] = str(Path(value).resolve())
    scale = spec.get('timeoutScale', 1)
    assert isinstance(scale, int) and not isinstance(scale, bool) and 1 <= scale <= 100, 'timeoutScale is an integer from 1 to 100'
    if scale > 1:
        env['TONSWAP_CAPTURE_TIMEOUT_SCALE'] = str(scale)
    command = spec.get('command') or [str(NODE), './node_modules/vitest/vitest.mjs', '--configLoader', 'runner', 'run', *spec['tests'],
                                      '--maxWorkers=1', '--no-file-parallelism', '--testTimeout=3600000', '--hookTimeout=3600000']
    # The executable may live under the home directory (a version manager's node): recorded as ~.
    recorded_command = [named_text(arg, recorded, Path.home()) for arg in command]
    print(json.dumps({'startedAt': started, 'command': recorded_command, 'cwd': named(repo, recorded), 'sourceLockSha256': sha(out / 'source-lock.json'),
                      'files': len(files)}), flush=True)
    log_name = spec.get('log', 'native.log')
    # The suite's own output names its checkout (the vitest banner, stack traces): logged under the root names.
    with (out / log_name).open('xb') as log:
        suite = subprocess.Popen(command, cwd=repo, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        for line in suite.stdout:
            log.write(named_text(line.decode('utf-8', 'surrogateescape'), recorded, Path.home()).encode('utf-8', 'surrogateescape'))
        result = subprocess.CompletedProcess(command, suite.wait())
    changed = [f['path'] for f in files if not physical[f['path']].is_file() or sha(physical[f['path']]) != f['sha256']]
    folders = spec.get('outputs') or sorted(set(spec.get('env', {}).values()))
    outputs = [{'path': str(p.relative_to(out)), 'bytes': p.stat().st_size, 'sha256': sha(p)}
               for folder in folders if (out / folder).is_dir() for p in sorted((out / folder).rglob('*')) if p.is_file()]
    receipt = {'schema': spec['receiptSchema'], 'command': recorded_command, 'cwd': named(repo, recorded), 'startedAt': started,
               'completedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'exitCode': result.returncode,
               'sourceLockSha256': sha(out / 'source-lock.json'), 'changedSources': changed, 'outputs': outputs,
               'logSha256': sha(out / log_name), 'patches': patches}
    if scale > 1:
        receipt['timeoutScale'] = scale
    (out / 'completion.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({k: v for k, v in receipt.items() if k != 'outputs'} | {'outputs': len(outputs)}, indent=2))
    sys.exit(result.returncode or bool(changed))


if __name__ == '__main__':
    main()
