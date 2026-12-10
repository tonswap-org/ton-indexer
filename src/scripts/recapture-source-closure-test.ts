import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCurrentCaptureTargets, currentCaptureSha256, readCurrentCaptureManifest } from './current-capture-build';
import { writeSourceClosure } from './recapture/packProtocol';

// A packed corpus retains the source closure of its producers' bound targets (src/scripts/recapture/packProtocol.ts). The
// verifier compiles the vendored jetton artifacts into every closure as virtual sources, so a closure must hold them even
// when no producer binds them: the governance producer binds Governance alone. Governance embeds the JettonOwedAccount
// code its debt ledger opens accounts with (contracts/generated/owed_account_code.tolk), so that target comes along.
const build = join(__dirname, 'fixtures/current-capture-build');
const manifestSha256 = currentCaptureSha256(readFileSync(join(build, 'manifest.json')));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'recapture-source-closure-')));
try {
  const closure = join(root, 'governance');
  const roles = writeSourceClosure(build, closure, ['Governance']);
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  assertCurrentCaptureTargets(snapshot, ['Governance']);
  assert.deepEqual(roles, ['Governance', 'JettonOwedAccount', 'JettonV21Minter', 'JettonV21Wallet']);
  assert.deepEqual(readdirSync(join(closure, 'artifacts')).sort(), ['Governance.boc', 'JettonOwedAccount.boc', 'JettonV21Minter.boc', 'JettonV21Wallet.boc']);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log('recapture source closure: a Governance-only closure carries its embedded debt account and the vendored jetton artifacts the verifier reads');
