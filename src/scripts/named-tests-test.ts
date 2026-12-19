/**
 * Every test file has something that runs it, so none can rot unseen. A test file (src/scripts/*-test.* and src/**\/*.test.*)
 * passes when an npm script names it, when it is loaded by a module graph that starts at a test file an npm script names
 * (the importing test runs its checks), or when a CI workflow runs it directly and CI_DIRECT below says so. Every source
 * file an npm script names must exist, and every CI_DIRECT entry must be run by its workflow and named by no npm script.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(__dirname, '../..');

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
  const text = readFileSync(join(ROOT, path), 'utf8'), found: string[] = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = join(ROOT, dirname(path), match[1]);
    const candidates = [base, base.replace(/\.js$/, '.ts'), ...['.ts', '.cjs', '.mjs', '.js', '/index.ts'].map(ext => base + ext)];
    const file = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
    if (file) found.push(relative(ROOT, file).split(sep).join('/'));
  }
  return found;
}

function main() {
  const scripts: Record<string, string> = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  const named = new Set(Object.values(scripts).flatMap(command => [...command.matchAll(/(?:^|[\s'"=])(src\/[\w./-]+\.(?:ts|cjs|mjs|js))\b/g)].map(m => m[1])));
  const missing = [...named].filter(path => !existsSync(join(ROOT, path)));
  assert.deepEqual(missing, [], 'package.json scripts name files that do not exist');

  const tests = sources().filter(isTest);
  const reached = new Set<string>(), queue = tests.filter(path => named.has(path));
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    if (reached.has(path)) continue;
    reached.add(path);
    queue.push(...imports(path).filter(next => !reached.has(next)));
  }

  for (const [path, workflow] of Object.entries(CI_DIRECT)) {
    assert(existsSync(join(ROOT, path)), `CI_DIRECT names ${path}, which does not exist`);
    assert(readFileSync(join(ROOT, workflow), 'utf8').includes(path), `CI_DIRECT says ${workflow} runs ${path}, but it does not name it`);
    assert(!named.has(path), `${path} is named by an npm script; remove it from CI_DIRECT`);
  }

  const orphans = tests.filter(path => !reached.has(path) && !Object.hasOwn(CI_DIRECT, path)).sort();
  assert.deepEqual(orphans, [], 'Nothing runs these test files. Name each in the npm script that covers its code (npm test must reach it), '
    + 'import it from a test that does, or, if a CI workflow runs it directly, list it in CI_DIRECT in src/scripts/named-tests-test.ts.');
  console.log(`${tests.length} test files: ${tests.filter(path => named.has(path)).length} named by npm scripts, `
    + `${[...reached].filter(path => !named.has(path) && isTest(path)).length} run by the tests that import them, ${Object.keys(CI_DIRECT).length} run directly by CI; `
    + `${named.size} files named by npm scripts all exist.`);
}

main();
