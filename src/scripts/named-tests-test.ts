/**
 * Every test file is run by CI, so none can rot unseen. A test file (src/scripts/*-test.* and src/**\/*.test.*) passes
 * when a script a CI job runs (CI_SCRIPTS: npm test in verify, with pretest; npm run test:contracts in the trusted
 * contracts-validator job, which has the pinned contracts built; and every script they start with `npm run`) names it,
 * or when a test such a script runs loads it and so runs its checks: the file runs on load, or the importer calls the
 * function the file runs when started directly. Two kinds are exempt and say so below: files a CI workflow runs directly
 * (CI_DIRECT), and files named only by `:capture` scripts, which take a re-capture run's own capture directories as
 * arguments (the repository keeps only the packed corpora, which other tests read). Every source file an npm script
 * names must exist, every CI_SCRIPTS entry must be what its job runs in the indexer checkout, every npm test script a
 * job runs there must be a CI_SCRIPTS entry, and every CI_DIRECT entry must be run by its workflow and named by no npm
 * script.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(__dirname, '../..');

/** The npm scripts .github/workflows/ci.yml runs in the indexer checkout, and the job that runs each. verify has no
 * contracts checkout; a test that needs the contracts built goes in test:contracts, which runs where they are. */
const CI_SCRIPTS: Record<string, string> = {
  test: 'verify',
  'test:contracts': 'contracts-validator',
};
const WORKFLOW = '.github/workflows/ci.yml';

/** Test files a CI workflow runs directly instead of through npm: path relative to the checkout, and the workflow. */
const CI_DIRECT: Record<string, string> = {
  // The verify job runs it after installing nginx: proxy-config-test must refuse to run without nginx, so the rendered
  // proxy checks that follow cannot pass by skipping validation.
  'src/scripts/proxy-config-prerequisite-test.ts': '.github/workflows/ci.yml',
  // The verify job runs it before npm test: it checks the workflow itself (the verify job holds no secrets, the
  // contracts validator's key check, and the required contracts-readiness gate).
  'src/scripts/ledger-readiness-ci-test.ts': '.github/workflows/ci.yml',
};

const SOURCE = /\.(?:ts|cjs|mjs|js)$/;
const isTest = (path: string) => /^src\/scripts\/[^/]+-test\.(?:ts|cjs|mjs|js)$/.test(path) || /^src\/.+\.test\.(?:ts|cjs|mjs|js)$/.test(path);
const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** Source files under src, as checkout-relative paths; retained fixture trees are data, not modules. */
function sources(dir = join(ROOT, 'src')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'fixtures' || entry.name === 'node_modules' ? [] : sources(path);
    return SOURCE.test(entry.name) ? [relative(ROOT, path).split(sep).join('/')] : [];
  });
}

/** The relative modules a source file imports, requires or dynamically imports, resolved to existing files. */
function imports(path: string): string[] {
  const found: string[] = [];
  for (const match of text(path).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = join(ROOT, dirname(path), match[1]);
    const candidates = [base, base.replace(/\.js$/, '.ts'), ...['.ts', '.cjs', '.mjs', '.js', '/index.ts'].map(ext => base + ext)];
    const file = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
    if (file) found.push(relative(ROOT, file).split(sep).join('/'));
  }
  return found;
}

/** Whether loading `test` from `importer` runs its checks: it has no `require.main` guard, or the importer calls the
 * exported function the guard runs. */
function runsWhenImported(test: string, importer: string): boolean {
  const source = text(test);
  if (!/require\.main\s*===\s*module/.test(source)) return true;
  const entry = /require\.main\s*===\s*module\s*\)\s*\{?\s*(?:void\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(source)?.[1];
  return entry !== undefined && new RegExp(`\\bexport\\s+(?:async\\s+)?(?:function|const)\\s+${entry}\\b`).test(source)
    && new RegExp(`\\b${entry}\\s*\\(`).test(text(importer));
}

function main() {
  const scripts: Record<string, string> = JSON.parse(text('package.json')).scripts;
  const names = (command: string) => [...command.matchAll(/(?:^|[\s'"=])(src\/[\w./-]+\.(?:ts|cjs|mjs|js))\b/g)].map(m => m[1]);
  const missing = Object.values(scripts).flatMap(names).filter(path => !existsSync(join(ROOT, path)));
  assert.deepEqual([...new Set(missing)], [], 'package.json scripts name files that do not exist');

  // Which npm test scripts each job of ci.yml runs in the indexer checkout; services/platform has its own package.
  const jobs = text(WORKFLOW).split('\njobs:\n')[1].split(/^  ([\w-]+):\n/m);
  const runs = new Map<string, string>();
  for (let index = 1; index < jobs.length; index += 2) {
    if (/^ {4}defaults:\n {6}run:\n {8}working-directory: services\/platform\n/m.test(jobs[index + 1])) continue;
    for (const [, script] of jobs[index + 1].matchAll(/^\s*(?:run: )?npm (?:run )?(test(?::[\w:-]+)?)(?:\s|$)/gm)) {
      assert(!runs.has(script), `${WORKFLOW} runs npm ${script} in two jobs`);
      runs.set(script, jobs[index]);
    }
  }
  assert.deepEqual(Object.fromEntries([...runs].sort()), Object.fromEntries(Object.entries(CI_SCRIPTS).sort()),
    `CI_SCRIPTS in src/scripts/named-tests-test.ts must name each npm test script ${WORKFLOW} runs in the indexer checkout, by job`);

  /** The scripts `npm run <root>` runs (its pre script, itself and every script they start), the source files they
   * name, and every module those files load; a test file counts only where it runs its checks. */
  const reach = (root: string) => {
    const testScripts = new Set<string>();
    for (const queue = [`pre${root}`, root]; queue.length;) {
      const name = queue.shift()!;
      if (testScripts.has(name) || scripts[name] === undefined) continue;
      testScripts.add(name);
      queue.push(...[...scripts[name].matchAll(/\bnpm run ([\w:-]+)/g)].map(m => m[1]));
    }
    const started = new Set([...testScripts].flatMap(name => names(scripts[name])));
    const ran = new Set<string>(), queue = [...started];
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      if (ran.has(path)) continue;
      ran.add(path);
      for (const next of imports(path)) if (!ran.has(next) && (!isTest(next) || runsWhenImported(next, path))) queue.push(next);
    }
    return { started, ran };
  };
  const byJob = Object.fromEntries(Object.entries(CI_SCRIPTS).map(([root, job]) => [job, reach(root)]));
  const ran = new Set(Object.values(byJob).flatMap(job => [...job.ran]));

  for (const [path, workflow] of Object.entries(CI_DIRECT)) {
    assert(existsSync(join(ROOT, path)), `CI_DIRECT names ${path}, which does not exist`);
    assert(text(workflow).includes(path), `CI_DIRECT says ${workflow} runs ${path}, but it does not name it`);
    assert(!Object.values(scripts).some(command => names(command).includes(path)), `${path} is named by an npm script; remove it from CI_DIRECT`);
  }
  const capture = new Set(Object.entries(scripts).filter(([name]) => name.endsWith(':capture')).flatMap(([, command]) => names(command)));

  const tests = sources().filter(isTest);
  const orphans = tests.filter(path => !ran.has(path) && !Object.hasOwn(CI_DIRECT, path) && !capture.has(path)).sort()
    .map(path => {
      const by = Object.entries(scripts).filter(([, command]) => names(command).includes(path)).map(([name]) => name);
      return by.length ? `${path} (named only by ${by.join(', ')}, which no CI job runs)` : `${path} (named by no npm script)`;
    });
  assert.deepEqual(orphans, [], 'CI runs none of these test files. Name each in a script npm test runs (the one that covers its code), '
    + 'in test:contracts if it needs the contracts checkout built, run it from a test that does, or, if a CI workflow runs it '
    + 'directly, list it in CI_DIRECT in src/scripts/named-tests-test.ts.');
  const jobCounts = Object.entries(byJob).map(([job, { ran: reached }]) => `${job} ${tests.filter(path => reached.has(path)).length}`);
  const captureOnly = tests.filter(path => !ran.has(path) && capture.has(path)).length;
  console.log(`${tests.length} test files: CI scripts run ${tests.filter(path => ran.has(path)).length} (by job: ${jobCounts.join(', ')}); `
    + `CI runs ${Object.keys(CI_DIRECT).length} directly; ${captureOnly} replay a re-capture run's captures (:capture scripts).`);
}

main();
