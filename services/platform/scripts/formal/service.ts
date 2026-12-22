/** Everything the proofs are about, read from the service's source: the schema, every statement, every route, and the
 * programs of sign-in, devices, delivery and secret files. The result is one Lean file. */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type * as TypeScript from 'typescript';
import { data, readSource, Reader, refuse, showS, Statements, ts, type FunctionNode, type S, type Scope, type Source } from './program.js';
import { cipherLayout, proofLayout, walletLayouts } from './bytes.js';
import { parseSchema, schemaLean, text } from './sql.js';

type Node = TypeScript.Node;
const each = (node: Node, visit: (node: Node) => void): void => { visit(node); ts.forEachChild(node, child => each(child, visit)); };
/** The only files whose SQL is not a statement of the service's data: the connection itself and the schema check. */
const SCHEMA_FILES = new Set(['db.ts', 'migrate.ts', 'schemaShape.ts']);
/** `transaction` of db.ts, which `Platform.transaction` in formal/Program.lean describes. */
const TRANSACTION = `const client = await pool.connect(); const sql: Sql = { async query<T>(text: string, values?: unknown[]) { const loss = disconnected.get(client); if (loss) throw loss;
  const result = await client.query(text, values); return { rows: result.rows as T[], rowCount: result.rowCount }; } }; let discard = false;
  try { await sql.query('BEGIN'); const result = await fn(sql); await sql.query('COMMIT'); return result; }
  catch (error) { if (!disconnected.has(client)) { try { await client.query('ROLLBACK'); } catch { discard = true; } } throw error; }
  finally { client.release(discard || disconnected.has(client)); }`;
/** Store methods that sign a wallet in, end a session or register a device. The system proofs read their programs. */
const SESSION_METHODS = ['createSession', 'logout', 'saveSubscription'];

export interface Route { method: string; path: string; auth: 'none' | 'read' | 'write'; database: boolean; body: S[] }
export interface Service { lean: string; routes: Route[]; statements: Statements }

/** Every text a query call can send, taking each condition inside the template both ways. */
function texts(node: TypeScript.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)];
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((all, span) => all.flatMap(head => texts(span.expression).map(value => head + value + span.literal.text)), [node.head.text]);
  if (ts.isIdentifier(node)) {
    for (let at: Node | undefined = node.parent; at; at = at.parent) if (ts.isBlock(at)) for (const statement of at.statements) if (ts.isVariableStatement(statement))
      for (const item of statement.declarationList.declarations) if (item.name.getText() === node.text && item.initializer && statement.declarationList.flags & ts.NodeFlags.Const) return texts(item.initializer);
  }
  return refuse(node, 'SQL text built from something other than constants');
}
const enclosing = (node: Node): string => { for (let at: Node | undefined = node; at; at = at.parent) if (ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) return at.name?.getText() ?? ''; return ''; };

export function readService(root: string): Service {
  const files = readdirSync(join(root, 'src')).filter(file => file.endsWith('.ts')).sort();
  const sources = new Map<string, Source>(files.map(file => [join(root, 'src', file), readSource(join(root, 'src', file))]));
  const source = (file: string) => sources.get(join(root, 'src', file)) ?? (() => { throw Error(`src/${file} is missing`); })();
  const schema = parseSchema(readFileSync(join(root, 'migrations/001_init.sql'), 'utf8')), statements = new Statements(schema);
  const classes = new Map<string, TypeScript.ClassDeclaration>();
  for (const file of ['store.ts', 'worker.ts']) for (const node of source(file).node.statements) if (ts.isClassDeclaration(node) && node.name) classes.set(node.name.text, node);
  const reader = () => new Reader(statements, classes, sources), empty: Scope = { names: new Map(), up: null };
  const method = (of: string, name: string): FunctionNode => {
    const found = classes.get(of)?.members.find((member): member is TypeScript.MethodDeclaration => ts.isMethodDeclaration(member) && member.name.getText() === name && Boolean(member.body));
    return found ?? (() => { throw Error(`${of}.${name} is missing`); })();
  };
  const free = (node: FunctionNode) => node.parameters.map(parameter => parameter.name.getText());

  let transactions = 0;
  each(source('db.ts').node, node => {
    if (!ts.isMethodDeclaration(node) || node.name.getText() !== 'transaction') return;
    transactions++; const words = (value: string) => value.replace(/\s+/g, ' ').trim();
    if (words(node.body!.statements.map(statement => statement.getText()).join(' ')) !== words(TRANSACTION)) refuse(node, 'transaction() is not the one the model describes');
  });
  if (transactions !== 1) throw Error('db.ts must have one transaction()');

  // Every statement in the source, wherever it is sent from.
  const sent: { name: string; file: string; from: string }[] = [];
  for (const [path, { node }] of sources) if (!SCHEMA_FILES.has(basename(path))) each(node, child => {
    if (!ts.isCallExpression(child) || !ts.isPropertyAccessExpression(child.expression) || child.expression.name.text !== 'query') return;
    for (const sql of texts(child.arguments[0]!)) { const item = { name: statements.add(sql, child).name, file: basename(path), from: enclosing(child) }; if (!sent.some(known => known.name === item.name && known.file === item.file && known.from === item.from)) sent.push(item); }
  });
  // The session methods are the browser API's alone; the worker never calls them.
  for (const [path, { node }] of sources) each(node, child => {
    if (ts.isPropertyAccessExpression(child) && SESSION_METHODS.includes(child.name.text) && basename(path) !== 'server.ts') refuse(child, 'A session method used outside the API');
  });

  // Routes.
  const server = source('server.ts').node.statements.find((node): node is TypeScript.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createServer') ?? (() => { throw Error('createServer is missing'); })();
  // What the API builds: the store, and services that may use the database but never the store's data.
  for (const [path, { node }] of sources) each(node, child => { if (ts.isNewExpression(child) && child.expression.getText() === 'Store' && !['server.ts', 'main.ts'].includes(basename(path))) refuse(child, 'Another store'); });
  each(source('server.ts').node, node => { if (ts.isImportDeclaration(node) && node.moduleSpecifier.getText().includes('worker')) refuse(node, 'The API reaches the worker'); });
  const lazy = new Map<string, TypeScript.Expression>(), scope: Scope = { names: new Map(Object.entries({ ...data(['config']) })), up: null, lazy };
  scope.names.set('db', { t: 'sql', tx: false }); scope.names.set('store', { t: 'self', of: 'Store' });
  for (const name of ['push', 'dex', 'alertObservations']) scope.names.set(name, data([name])[name]!);
  const closures = new Map<string, TypeScript.Expression>(), found: { method: string; path: string; handler: TypeScript.ArrowFunction }[] = [], seen = new Set<Node>();
  for (const statement of server.body!.statements) {
    if (ts.isVariableStatement(statement)) { for (const item of statement.declarationList.declarations) if (item.initializer) {
      const name = item.name.getText(); if (name === 'app') { seen.add(item.name); continue; }
      if (name !== 'store') each(item.initializer, child => { if (ts.isIdentifier(child) && child.text === 'store' && !ts.isArrowFunction(item.initializer!)) refuse(child, 'A constant built from the store'); });
      if (ts.isArrowFunction(item.initializer)) { closures.set(name, item.initializer); scope.names.set(name, { t: 'fun', node: item.initializer, scope, self: null }); } else if (!scope.names.has(name)) lazy.set(name, item.initializer);
    } continue; }
    if (ts.isReturnStatement(statement) && statement.expression?.getText() === 'app') { seen.add(statement.expression); continue; }
    const call = ts.isExpressionStatement(statement) ? ts.isAwaitExpression(statement.expression) ? statement.expression.expression : statement.expression : null;
    if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.expression.expression.getText() !== 'app') return refuse(statement, 'Unmodelled statement in createServer');
    seen.add(call.expression.expression); const kind = call.expression.name.text;
    if (['addHook', 'setErrorHandler', 'setNotFoundHandler'].includes(kind)) { each(call, child => { if (ts.isIdentifier(child) && ['store', 'db'].includes(child.text)) refuse(child, 'A hook that reaches the database'); }); continue; }
    if (kind === 'register' && ['cookie', 'cors', 'rateLimit'].includes(call.arguments[0]?.getText() ?? '')) continue;
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(kind)) return refuse(statement, 'Unmodelled way to add a route');
    const path = call.arguments[0]!, handler = call.arguments.at(-1)!;
    if (!ts.isStringLiteral(path) || !ts.isArrowFunction(handler) || call.arguments.length > 3) return refuse(statement, 'Unmodelled route');
    if (call.arguments.length === 3 && !/^\{ config: \{ rateLimit: \{ max: \d+, timeWindow: '[\w ]+' \} \} \}$/.test(call.arguments[1]!.getText())) return refuse(call.arguments[1]!, 'Unmodelled route options');
    found.push({ method: kind.toUpperCase(), path: path.text, handler });
  }
  each(server, node => { if (ts.isIdentifier(node) && node.text === 'app' && !seen.has(node)) refuse(node, 'Unmodelled use of the server'); });
  for (const { node } of sources.values()) each(node, child => { if (ts.isIdentifier(child) && child.text === 'Fastify' && !ts.isImportClause(child.parent) && !(ts.isCallExpression(child.parent) && ts.isVariableDeclaration(child.parent.parent) && child.parent.parent.parent.parent.parent === server.body)) refuse(child, 'Another server'); });
  /** Whether a handler, or a function of createServer it calls, names the store, the database or a session. */
  const reaches = (node: Node, visited = new Set<string>()): boolean => {
    let hit = false;
    each(node, child => {
      if (!ts.isIdentifier(child) || (ts.isPropertyAccessExpression(child.parent) && child.parent.name === child)) return;
      if (['store', 'db', 'authenticated'].includes(child.text)) hit = true;
      const closure = closures.get(child.text); if (closure && !visited.has(child.text)) { visited.add(child.text); hit ||= reaches(closure, visited); }
    });
    return hit;
  };
  const routes = found.map(({ method, path, handler }): Route => {
    if (!reaches(handler)) return { method, path, auth: 'none', database: false, body: [] };
    const read = reader(), names = handler.parameters.map(parameter => parameter.name.getText()), given = data(names.map(name => name.replace(/^_/, '')));
    const body = read.program(handler, null, Object.fromEntries(names.map(name => [name, given[name.replace(/^_/, '')]!])), scope);
    return { method, path, auth: read.authenticated ?? 'none', database: true, body };
  });

  const programs: [string, string, S[]][] = [];
  const add = (name: string, note: string, body: S[]) => programs.push([name, note, body]);
  add('authenticated', 'server.ts authenticated(request, write)', reader().program(closures.get('authenticated') as FunctionNode, null, data(['request', 'write']), scope));
  add('deliver', 'worker.ts Worker.deliver(job)', reader().program(method('Worker', 'deliver'), 'Worker', data(['job']), empty));
  const named = (file: string, name: string) => source(file).node.statements.find((node): node is TypeScript.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name) ?? (() => { throw Error(`${file} ${name} is missing`); })();
  add('verifyTonProof', 'tonProof.ts verifyTonProof(input, expected)', reader().program(named('tonProof.ts', 'verifyTonProof'), null, data(['input', 'expected']), empty));
  add('readSecretFile', 'secrets.ts readFile(name, path)', reader().program(named('secrets.ts', 'readFile'), null, data(['name', 'path', 'fs', 'process']), empty));
  const methods = ['createChallenge', 'challenge', 'createSession', 'session', 'logout', 'preferences', 'setPreferences', 'listSubscriptions', 'saveSubscription', 'retireSubscription',
    'subscription', 'rules', 'saveRule', 'deleteRule', 'inbox', 'markRead', 'notification'];
  for (const name of methods) { const node = method('Store', name), own = free(node).filter(parameter => parameter !== 'sql'); add(name, `store.ts Store.${name}(${own.join(', ')})`, reader().program(node, 'Store', { ...data(own), sql: { t: 'sql', tx: false } }, empty)); }

  const lean = `/- Written by scripts/formal from src/*.ts and migrations/001_init.sql. Not kept in the repository. -/
import Program
set_option maxRecDepth 8000
namespace Platform.Source

def schema : List Table := ${schemaLean(schema)}
${statements.found.map(({ name, where, sql, parsed }) => `
/-- ${where}: \`${sql.replace(/\s+/g, ' ').replaceAll('-/', '- /')}\` -/
def ${name} : Stmt := ${parsed.lean}`).join('\n')}

/-- Every statement of the service with the file and method that send it. -/
def statements : List Sent := [${sent.map(({ name, file, from }) => `⟨${text(file)}, ${text(from)}, ${name}⟩`).join(', ')}]
${programs.map(([name, note, body]) => `\n/-- ${note} -/\ndef ${name} : S :=${showS(body, 2)}`).join('\n')}
${routes.map(route => route.database ? `\ndef «${route.method} ${route.path}» : S :=${showS(route.body, 2)}` : '').filter(Boolean).join('\n')}

def routes : List Route := [${routes.map(route => `\n  { method := ${text(route.method)}, path := ${text(route.path)}, auth := .${route.auth}, database := ${route.database}, body := ${route.database ? `«${route.method} ${route.path}»` : '.nil'} }`).join(',')}]

${proofLayout(source('tonProof.ts'))}
${walletLayouts(source('tonProof.ts'), root)}
${cipherLayout(source('crypto.ts'))}

end Platform.Source
`;
  return { lean, routes, statements };
}
