#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GENERATOR_SCRIPT="$SCRIPT_DIR/generate-deployment-evidence-template.sh"
AUDIT_SCRIPT="$SCRIPT_DIR/audit-deployment-evidence.sh"
DEFAULT_MANIFEST="$SCRIPT_DIR/production-deployment-evidence.json"

fail() {
  echo "[deployment-evidence-template-test][error] $*" >&2
  exit 1
}

expect_failure() {
  local name="$1"
  local expected="$2"
  shift 2
  local output

  set +e
  output="$("$@" 2>&1)"
  local status=$?
  set -e

  if [[ "$status" -eq 0 ]]; then
    echo "$output" >&2
    fail "$name unexpectedly passed"
  fi

  if [[ "$output" != *"$expected"* ]]; then
    echo "$output" >&2
    fail "$name did not report expected text: $expected"
  fi
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

stdout_template="$tmp_dir/stdout-template.json"
output_template="$tmp_dir/output-template.json"
separator_template="$tmp_dir/separator-template.json"

bash "$GENERATOR_SCRIPT" --evidence "$DEFAULT_MANIFEST" >"$stdout_template"
bash "$GENERATOR_SCRIPT" --evidence "$DEFAULT_MANIFEST" --output "$output_template" >"$tmp_dir/output-stdout.json"
cmp "$output_template" "$tmp_dir/output-stdout.json" >/dev/null || fail "template output file must match stdout"
cmp "$stdout_template" "$output_template" >/dev/null || fail "template generation must be deterministic"

bash "$GENERATOR_SCRIPT" -- --evidence "$DEFAULT_MANIFEST" --output "$separator_template" >"$tmp_dir/separator-stdout.json"
cmp "$output_template" "$separator_template" >/dev/null || fail "template generation must accept a standalone argument separator"
cmp "$separator_template" "$tmp_dir/separator-stdout.json" >/dev/null || fail "separator template output file must match stdout"

node - "$output_template" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
const errors = [];

function check(condition, message) {
  if (!condition) errors.push(message);
}

function secretLikeKeyReason(value, currentPath = '$') {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const reason = secretLikeKeyReason(value[index], `${currentPath}[${index}]`);
      if (reason) return reason;
    }
    return null;
  }

  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (
      normalized.includes('privatekey') ||
      normalized.includes('mnemonic') ||
      normalized.includes('seed') ||
      normalized.includes('secret') ||
      normalized.includes('password') ||
      normalized.includes('authorization') ||
      normalized.includes('credential') ||
      normalized.includes('clientdatajson')
    ) {
      return `${currentPath}.${key}`;
    }

    const reason = secretLikeKeyReason(child, `${currentPath}.${key}`);
    if (reason) return reason;
  }

  return null;
}

check(manifest.schemaVersion === 1, 'schemaVersion must be 1');
check(manifest.status === 'ready', 'template must show the operator target status');
check(manifest.releaseEnabled === true, 'template must show the operator target releaseEnabled value');
check(Array.isArray(manifest.blockers) && manifest.blockers.length === 0, 'template blockers must be empty');
check(Array.isArray(manifest.deploymentEvidence) && manifest.deploymentEvidence.length === 1, 'template must contain one deployment evidence record');
check(secretLikeKeyReason(manifest) === null, 'template must not contain secret-like keys');

const evidence = manifest.deploymentEvidence[0] || {};
const expectedServiceInfo = {
  schemaVersion: 1,
  serviceId: 'ti.soramitsu.io',
  ecosystem: 'ton',
  chainId: 'ton:mainnet',
  network: 'mainnet',
  publicBaseUrl: 'https://ti.soramitsu.io',
  readOnly: true,
  endpoints: {
    openapi: '/api/indexer/v1/openapi.json',
  },
};
const expectedHealthInfo = {
  serviceId: 'ti.soramitsu.io',
  ecosystem: 'ton',
  chainId: 'ton:mainnet',
  network: 'mainnet',
  lastMasterSeqno: 'TODO_LAST_MASTER_SEQNO',
};
check(evidence.commit === 'TODO_40_HEX_GIT_COMMIT', 'commit placeholder mismatch');
check(evidence.imageDigest === 'sha256:TODO_64_HEX_IMAGE_DIGEST', 'image digest placeholder mismatch');
check(evidence.deploymentId === 'TODO_PRODUCTION_DEPLOYMENT_ID', 'deployment id placeholder mismatch');
check(evidence.baseUrl === manifest.baseUrl, 'baseUrl must be copied from manifest');
check(evidence.smokeCommand === manifest.smokeCommand, 'smokeCommand must be copied from manifest');
check(evidence.deployedAt === 'TODO_UTC_DEPLOYED_AT_SECONDS', 'deployedAt placeholder mismatch');
check(evidence.smokePassedAt === 'TODO_UTC_SMOKE_TIMESTAMP_SECONDS', 'smoke timestamp placeholder mismatch');
check(JSON.stringify(evidence.serviceInfo) === JSON.stringify(expectedServiceInfo), 'serviceInfo contract mismatch');
check(JSON.stringify(evidence.healthInfo) === JSON.stringify(expectedHealthInfo), 'healthInfo contract mismatch');
check(evidence.operator === 'TODO_RELEASE_OPERATOR', 'operator placeholder mismatch');

for (const field of manifest.requiredEvidenceFields || []) {
  check(Object.prototype.hasOwnProperty.call(evidence, field), `${field} missing from template evidence`);
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
NODE

expect_failure \
  "template cannot pass ready audit with TODO placeholders" \
  "commit must be a 40-character git commit" \
  bash "$AUDIT_SCRIPT" --evidence "$output_template" --require-ready

expect_failure "unknown generator argument" "Unknown argument" bash "$GENERATOR_SCRIPT" --nope
expect_failure "missing output argument" "--output requires a path" bash "$GENERATOR_SCRIPT" --output
expect_failure "missing manifest" "production deployment evidence manifest missing" bash "$GENERATOR_SCRIPT" --evidence "$tmp_dir/missing.json"

bad_json="$tmp_dir/bad-json.json"
printf '{' >"$bad_json"
expect_failure "invalid manifest JSON" "must be valid JSON" bash "$GENERATOR_SCRIPT" --evidence "$bad_json"

cross_service_swap="$tmp_dir/si-manifest-substitution.json"
cp "$DEFAULT_MANIFEST" "$cross_service_swap"
node - "$cross_service_swap" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
Object.assign(manifest, {
  scope: 'solswap-indexer-production-deployment-readiness',
  serviceId: 'si.soramitsu.io',
  baseUrl: 'https://si.soramitsu.io',
  blockers: [
    'production-deployment-evidence-missing',
    'live-production-smoke-failing',
    'production-routing-mismatch',
  ],
  smokeCommand: 'SOLSWAP_INDEXER_BASE_URL=https://si.soramitsu.io npm run smoke:production',
  dockerBuildCommand: 'docker build -t solswap-indexer:release .',
  readyVerificationCommands: [
    'npm run test:deployment-evidence-template',
    'npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json',
    'npm run test:deployment-evidence-audit',
    'npm run audit:deployment-evidence -- --require-ready',
    'docker build -t solswap-indexer:release .',
    'SOLSWAP_INDEXER_BASE_URL=https://si.soramitsu.io npm run smoke:production',
  ],
});
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure \
  "cross-service SI manifest substitution" \
  "serviceId must be ti.soramitsu.io" \
  bash "$GENERATOR_SCRIPT" --evidence "$cross_service_swap"

bad_scope="$tmp_dir/bad-scope.json"
cp "$DEFAULT_MANIFEST" "$bad_scope"
node - "$bad_scope" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.scope = 'wrong-production-deployment-readiness';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong evidence scope" "scope must be" bash "$GENERATOR_SCRIPT" --evidence "$bad_scope"

unsupported_blocker="$tmp_dir/unsupported-blocker.json"
cp "$DEFAULT_MANIFEST" "$unsupported_blocker"
node - "$unsupported_blocker" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.blockers.push('manual-approval-pending');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported deployment evidence blocker" "unsupported deployment evidence blocker in manifest: manual-approval-pending" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_blocker"

duplicate_blocker="$tmp_dir/duplicate-blocker.json"
cp "$DEFAULT_MANIFEST" "$duplicate_blocker"
node - "$duplicate_blocker" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.blockers.push('live-production-smoke-failing');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence blocker" "duplicate deployment evidence blocker in manifest" bash "$GENERATOR_SCRIPT" --evidence "$duplicate_blocker"

duplicate_verification_command="$tmp_dir/duplicate-verification-command.json"
cp "$DEFAULT_MANIFEST" "$duplicate_verification_command"
node - "$duplicate_verification_command" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.readyVerificationCommands.push('npm run test:deployment-evidence-audit');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence verification command" "duplicate deployment evidence verification command in manifest" bash "$GENERATOR_SCRIPT" --evidence "$duplicate_verification_command"

missing_required_field="$tmp_dir/missing-required-field.json"
cp "$DEFAULT_MANIFEST" "$missing_required_field"
node - "$missing_required_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields = manifest.requiredEvidenceFields.filter((field) => field !== 'imageDigest');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing image digest field" "requiredEvidenceFields missing imageDigest" bash "$GENERATOR_SCRIPT" --evidence "$missing_required_field"

missing_service_info_field="$tmp_dir/missing-service-info-field.json"
cp "$DEFAULT_MANIFEST" "$missing_service_info_field"
node - "$missing_service_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields = manifest.requiredEvidenceFields.filter((field) => field !== 'serviceInfo');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing service info field" "requiredEvidenceFields missing serviceInfo" bash "$GENERATOR_SCRIPT" --evidence "$missing_service_info_field"

missing_health_info_field="$tmp_dir/missing-health-info-field.json"
cp "$DEFAULT_MANIFEST" "$missing_health_info_field"
node - "$missing_health_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields = manifest.requiredEvidenceFields.filter((field) => field !== 'healthInfo');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing health info field" "requiredEvidenceFields missing healthInfo" bash "$GENERATOR_SCRIPT" --evidence "$missing_health_info_field"

duplicate_required_field="$tmp_dir/duplicate-required-field.json"
cp "$DEFAULT_MANIFEST" "$duplicate_required_field"
node - "$duplicate_required_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields.push('imageDigest');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence required field" "duplicate deployment evidence required field in manifest" bash "$GENERATOR_SCRIPT" --evidence "$duplicate_required_field"

unsupported_field="$tmp_dir/unsupported-field.json"
cp "$DEFAULT_MANIFEST" "$unsupported_field"
node - "$unsupported_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields.push('region');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported evidence field" "unsupported deployment evidence field in manifest: region" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_field"

unsupported_top_level="$tmp_dir/unsupported-top-level.json"
cp "$DEFAULT_MANIFEST" "$unsupported_top_level"
node - "$unsupported_top_level" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.region = 'eu-central-1';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported top-level deployment evidence field" "deployment evidence.region is not supported in public deployment evidence manifest" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_top_level"

unsupported_record_field="$tmp_dir/unsupported-record-field.json"
cp "$DEFAULT_MANIFEST" "$unsupported_record_field"
node - "$unsupported_record_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence = [{ region: 'eu-central-1' }];
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported deployment evidence record field" "deploymentEvidence[0].region is not supported in public deployment evidence manifest" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_record_field"

unsupported_service_info_field="$tmp_dir/unsupported-service-info-field.json"
cp "$DEFAULT_MANIFEST" "$unsupported_service_info_field"
node - "$unsupported_service_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence = [{
  serviceInfo: {
    serviceId: 'ti.soramitsu.io',
    ecosystem: 'ton',
    chainId: 'ton:mainnet',
    network: 'mainnet',
    publicBaseUrl: 'https://ti.soramitsu.io',
    readOnly: true,
    endpoints: {
      openapi: '/api/indexer/v1/openapi.json'
    },
    adminUrl: 'https://internal.example'
  }
}];
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported service info template evidence field" "deploymentEvidence[0].serviceInfo.adminUrl is not supported in public deployment evidence manifest" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_service_info_field"

unsupported_health_info_field="$tmp_dir/unsupported-health-info-field.json"
cp "$DEFAULT_MANIFEST" "$unsupported_health_info_field"
node - "$unsupported_health_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence = [{
  healthInfo: {
    serviceId: 'ti.soramitsu.io',
    ecosystem: 'ton',
    chainId: 'ton:mainnet',
    network: 'mainnet',
    lastMasterSeqno: 123456,
    adminUrl: 'https://internal.example'
  }
}];
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported health info template evidence field" "deploymentEvidence[0].healthInfo.adminUrl is not supported in public deployment evidence manifest" bash "$GENERATOR_SCRIPT" --evidence "$unsupported_health_info_field"

prefilled_deployment="$tmp_dir/prefilled-deployment.json"
cp "$DEFAULT_MANIFEST" "$prefilled_deployment"
node - "$prefilled_deployment" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence = [{
  commit: 'a'.repeat(40),
  imageDigest: `sha256:${'b'.repeat(64)}`,
  deploymentId: 'deploy-1',
  baseUrl: manifest.baseUrl,
  smokeCommand: manifest.smokeCommand,
  deployedAt: '2026-06-26T00:00:00Z',
  smokePassedAt: '2026-06-26T00:00:00Z',
  operator: 'release'
}];
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "prefilled deployment evidence" "committed deployment evidence manifest must not prefill deploymentEvidence" bash "$GENERATOR_SCRIPT" --evidence "$prefilled_deployment"

private_input="$tmp_dir/private-input.json"
marker="ti-ghp_$(printf '%024d' 123)"
sed "s/production-deployment-evidence-missing/$marker/" "$DEFAULT_MANIFEST" > "$private_input"
if result="$(bash "$GENERATOR_SCRIPT" --evidence "$private_input" 2>&1)"; then
  fail "sensitive blocker unexpectedly accepted"
fi
[[ "$result" == *"must not contain secret-like token"* && "$result" != *"$marker"* ]] || fail "sensitive blocker diagnostic"

secret_manifest="$tmp_dir/secret-manifest.json"
cp "$DEFAULT_MANIFEST" "$secret_manifest"
node - "$secret_manifest" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.authorization = 'Bearer do-not-commit';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "secret-like manifest key" "must not be read from public deployment evidence manifest" bash "$GENERATOR_SCRIPT" --evidence "$secret_manifest"

missing_template_command="$tmp_dir/missing-template-command.json"
cp "$DEFAULT_MANIFEST" "$missing_template_command"
node - "$missing_template_command" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.readyVerificationCommands = manifest.readyVerificationCommands.filter((command) => !command.includes('generate:deployment-evidence-template'));
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing template generator command" "readyVerificationCommands missing npm run generate:deployment-evidence-template" bash "$GENERATOR_SCRIPT" --evidence "$missing_template_command"

echo "[deployment-evidence-template-test] all assertions passed"
