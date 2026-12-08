import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { loadConfig } from '../config';
import { LEDGER_ISSUE_CODES } from '../ledger/types';
import { buildOpenApi } from '../api/openapi';
import { runtimeMetadataFixture } from './fixtures/runtimeManifest';

const config = loadConfig();
const spec = buildOpenApi(config, runtimeMetadataFixture(config.network));
test('public route schema binds coordinator refusal to its stage', async () => {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const route = spec.components.schemas.LedgerEvent.properties.settlement.properties.currentDlmm.properties.route;
  app.post('/', { schema: { body: route } }, (_, reply) => reply.code(204).send());
  const address = '0:' + 'a'.repeat(64);
  const common = { coordinator: address, pool2: address, outputRoot: address, minIntermediateRaw: '0', minOutRaw: '1', hops: [] };
  const refusal = { reason: 4, plain: false, amountRaw: '10', coordinatorTransactionHash: 'b'.repeat(64) };
  try {
    for (const stage of ['pending', 'delivered', 'first-refunded', 'second-refunded', 'coordinator-refunded']) {
      for (const present of [true, false]) {
        const payload = { ...common, stage, ...(present ? { coordinatorRefusal: refusal } : {}) };
        const res = await app.inject({ method: 'POST', url: '/', payload });
        assert.equal(res.statusCode, present === (stage === 'coordinator-refunded') ? 204 : 400, stage + '/' + present);
      }
    }
  } finally { await app.close(); }
});
assert.equal(spec.openapi, '3.1.0');
const assertNoLegacyNullableKeyword = (value: unknown, path = '$'): void => {
  if (!value || typeof value !== 'object') return;
  if ('nullable' in value) {
    assert.fail(`OpenAPI 3.1 schema uses legacy nullable keyword at ${path}`);
  }
  for (const [key, child] of Object.entries(value)) {
    assertNoLegacyNullableKeyword(child, `${path}.${key}`);
  }
};
assertNoLegacyNullableKeyword(spec);
assert.ok(spec.paths['/api/indexer/v1/health']);
assert.ok(spec.paths['/api/indexer/v1/contracts']);
assert.ok(spec.paths['/api/indexer/v1/service-info']);
assert.ok(spec.paths['/api/indexer/v1/accounts/{addr}/txs']);
assert.ok(spec.paths['/api/indexer/v1/accounts/{addr}/ledger']);
assert.ok(spec.paths['/api/indexer/v1/ledger/readiness'].get.responses[503]);
assert.deepEqual(spec.components.schemas.LedgerReadiness.properties.build.required, ['sha256', 'sqlSha256']);
assert.ok(spec.components.schemas.LedgerEvent.properties.movements);
assert.ok(spec.paths['/api/indexer/v1/accounts/{addr}/txs'].get.responses[503]);
assert.ok(spec.paths['/api/indexer/v1/markets/{market}/candles']);
assert.ok(spec.paths['/api/indexer/v1/governance/{governance}/snapshot']);
assert.ok(spec.paths['/api/indexer/v1/openapi.json']);
assert.equal('security' in spec.paths['/api/indexer/v1/runGetMethod'].post, false);
assert.deepEqual(spec.paths['/api/indexer/v1/metrics'].get.security, [{ AdminToken: [] }, { AdminBearer: [] }]);
assert.ok(spec.components?.securitySchemes?.AdminToken);
assert.ok(spec.components?.securitySchemes?.AdminBearer);
assert.deepEqual(spec.paths['/api/indexer/v1/snapshot/save'].post.security, [
  { AdminToken: [] },
  { AdminBearer: [] },
]);
assert.ok(spec.paths['/api/indexer/v1/snapshot/save'].post.responses[401]);
assert.deepEqual(spec.paths['/api/indexer/v1/debug'].get.security, [{ AdminToken: [] }, { AdminBearer: [] }]);
assert.ok(spec.paths['/api/indexer/v1/debug'].get.responses[401]);
const txEntry =
  spec.components?.schemas?.TxEntry?.properties?.detail?.properties ??
  ({} as Record<string, unknown>);
assert.ok('executionType' in txEntry);
assert.equal('twapSlice' in txEntry, false);
assert.equal('twapTotal' in txEntry, false);
assert.ok('queryId' in txEntry);
assert.ok('querySequence' in txEntry);
assert.ok('queryNonce' in txEntry);
assert.ok(spec.components?.schemas?.MarketCandle);
assert.ok(spec.components?.schemas?.MarketCandlesResponse);
const assetBalanceSchema = spec.components.schemas.AssetBalanceResponse;
assert.equal(assetBalanceSchema.oneOf.length, 3);
assert.deepEqual(assetBalanceSchema.oneOf[0].properties.decimals, { const: 9 });
assert.deepEqual(assetBalanceSchema.oneOf[2].properties.balance_raw, { type: 'null' });
assert.deepEqual(spec.components.schemas.BalancesResponse.required,
  ['address', 'network', 'head_seqno', 'head_utime', 'complete', 'assets']);
assert(spec.components.schemas.FreshReadResponse.properties.readContext.properties.head.required.includes('utime'));
assert(spec.components.schemas.StateResponse.required.includes('shard_utime'));
assert(!spec.components.schemas.TonBlockId.required.includes('utime'));
assert.deepEqual(spec.components.schemas.HealthStatus.properties.disk.enum, ['ok','low','critical']);
assert.equal(spec.components.schemas.ErrorResponse.additionalProperties, false);
for (const route of Object.values(spec.paths) as any[]) for (const operation of Object.values(route) as any[]) {
  if (!operation.responses) continue;
  for (const status of [429,503,504]) assert(operation.responses[status].headers['Retry-After']);
}
for (const retired of ['/accounts/{addr}/balance','/accounts/{addr}/assets','/accounts/{addr}/swaps', '/stream',
  '/jettons/{jetton}/transfer/{owner}/payload','/perps/{engine}/snapshot','/options/{factory}/snapshot','/defi/snapshot','/runGetMethods',
  '/cover/{manager}/snapshot','/vol-index/{volIndex}/snapshot','/pools/{pool}/farms']) {
  assert.equal(`/api/indexer/v1${retired}` in spec.paths, false, retired);
}
for (const retired of ['VolIndexConfigResponse', 'VolIndexStateResponse', 'VolIndexRouteResponse',
  'VolIndexSnapshotResponse', 'FarmSnapshotRecordResponse', 'FarmSnapshotResponse', 'CoverStateResponse',
  'CoverPolicyResponse', 'CoverSnapshotResponse']) {
  assert.equal(retired in spec.components.schemas, false, retired);
}
for (const retired of ['clmmFactory', 'clmmPoolHashHigh', 'clmmPoolHashLow', 'marketKind', 'kindConfig']) {
  assert.equal(JSON.stringify(spec).includes(retired), false, `${retired} must remain outside the first-release OpenAPI surface`);
}
const serviceInfoProps =
  spec.components?.schemas?.ServiceInfoResponse?.properties ??
  ({} as Record<string, { enum?: string[] }>);
assert.equal(serviceInfoProps.serviceId?.enum?.[0], 'test.tonswap.org/api/indexer');
assert.equal(serviceInfoProps.ecosystem?.enum?.[0], 'ton');
const healthProps =
  spec.components?.schemas?.HealthStatus?.properties ??
  ({} as Record<string, { enum?: string[] }>);
assert.equal(healthProps.serviceId?.enum?.[0], 'test.tonswap.org/api/indexer');
assert.equal(healthProps.ecosystem?.enum?.[0], 'ton');

// The published issue enum is exactly what the ledger source can emit: every string literal given to an `issue` or
// `issues` property, added or pushed to an `issues` collection, or listed in an issue type; a template literal must
// resolve to enum members. Coverage issues also carry the stored failure code of an owner sync or of a perps range:
// SyncFailure messages, the literals of the failureCode/ledgerFailureCode fallbacks, of `known` code lists, of
// `code`/`errorCode` variables and of store.failed() calls, the publication decision `reason`s, every perps_range_*
// literal (ledgerFailureCode stores any thrown perps_range_* message) and every SQL `error_code='...'`. A helper that
// takes an `issue` parameter contributes the literals its callers pass there. Market pages publish their own
// market_* and metadata_* codes.
{
  const CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/, root = join(__dirname, '../ledger'), codes = new Set<string>(), patterns: RegExp[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) { if (CODE.test(node.text)) codes.add(node.text); }
    else if (ts.isTemplateExpression(node)) patterns.push(new RegExp('^' + [node.head.text, ...node.templateSpans.map(span => '[a-z0-9_]+' + span.literal.text)].join('') + '$'));
    ts.forEachChild(node, collect);
  };
  const named = (node: ts.Node, source: ts.SourceFile) => (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name ? node.name.getText(source) : '';
  // A perps range page()/admit() error answers the HTTP request and is never stored as a coverage issue.
  const answersRequest = (node: ts.Node, source: ts.SourceFile) => {
    for (let at = node.parent; at; at = at.parent) if (ts.isMethodDeclaration(at)) return ['page', 'admit'].includes(at.name.getText(source));
    return false;
  };
  for (const file of readdirSync(root).filter(name => name.endsWith('.ts')).map(name => join(root, name))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    const issueParameter = new Map<string, number>();
    const helpers = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        const index = node.initializer.parameters.findIndex(p => p.name.getText(source) === 'issue');
        if (index >= 0) issueParameter.set(node.name.getText(source), index);
      }
      ts.forEachChild(node, helpers);
    };
    helpers(source);
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && ['issue', 'issues'].includes(node.name.getText(source))) collect(node.initializer);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['add', 'push'].includes(node.expression.name.text)
        && /(^|\.)issues$/.test(node.expression.expression.getText(source))) node.arguments.forEach(collect);
      if (ts.isTypeAliasDeclaration(node) && /Issue$/.test(node.name.text)) collect(node.type);
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === 'SyncFailure') node.arguments?.forEach(collect);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'failed') node.arguments.forEach(collect);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && issueParameter.has(node.expression.text)) {
        const argument = node.arguments[issueParameter.get(node.expression.text)!]; if (argument) collect(argument);
      }
      const name = named(node, source);
      if (/^(ledger)?failureCode$/i.test(name) || ['known', 'code', 'errorCode'].includes(name)) collect(node);
      if (ts.isPropertySignature(node) && node.name.getText(source) === 'reason' && node.type) collect(node.type);
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === 'Error' && !answersRequest(node, source))
        for (const argument of node.arguments ?? []) if (ts.isStringLiteral(argument) && /^perps_range_[a-z_]+$/.test(argument.text)) codes.add(argument.text);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'query'
        && node.arguments.length > 1 && /error_code=\$/.test(node.arguments[0].getText(source)) && ts.isArrayLiteralExpression(node.arguments[1])) node.arguments[1].elements.forEach(collect);
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
        for (const match of node.text.matchAll(/error_code='([a-z_]+)'/g)) codes.add(match[1]);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const ledger = [...codes].filter(code => !code.startsWith('market_') && !code.startsWith('metadata_')).sort(), published = new Set<string>(LEDGER_ISSUE_CODES);
  assert.deepEqual(ledger.filter(code => !published.has(code)), [], 'every emitted ledger issue code is published');
  assert(patterns.length > 0 && patterns.every(pattern => LEDGER_ISSUE_CODES.some(code => pattern.test(code))), 'every templated issue code is published');
  assert.deepEqual(LEDGER_ISSUE_CODES.filter(code => !codes.has(code) && !patterns.some(pattern => pattern.test(code))), [], 'every published code is emitted');
  assert.equal(new Set(LEDGER_ISSUE_CODES).size, LEDGER_ISSUE_CODES.length);
  const event = spec.components.schemas.LedgerEvent.properties;
  assert.deepEqual(event.issues.items.enum, [...LEDGER_ISSUE_CODES]);
  assert(event.protocolObservations, 'LedgerEvent publishes protocolObservations');
  assert.deepEqual(spec.components.schemas.LedgerMovement.properties.purpose.enum.filter((p: string) => p.startsWith('launchpad_')).sort(), ['launchpad_participation', 'launchpad_refund']);
  for (const retired of ['perps_balance', 'perps_funding', 'perps_account_delta', 'balanceType'])
    assert.equal(JSON.stringify(spec.components.schemas.LedgerMovement).includes(retired) || JSON.stringify(spec.components.schemas.LedgerAsset).includes(retired), false, retired);
}
console.log('openapi ok');

assert.equal(spec.components.schemas.GovernanceSnapshotResponse.properties.schema.const, 'tonswap-governance-snapshot-v1');
assert(!('passed' in spec.components.schemas.GovernanceProposalResponse.properties));
assert.equal(spec.components.schemas.GovernanceSnapshotResponse.properties.page.properties.historyComplete.const, false);
