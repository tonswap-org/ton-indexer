/** Where the secrets of the service can go. Every value of src/*.ts becomes a node (a variable, a property name, the
 * result of a function, what is thrown) and every way one value can depend on another an edge, whatever the order of
 * execution. A call that leaves the service's own code and a condition are nodes that can be observed. Each secret has a
 * list of the observations it may reach: another one stops the gate, and so does an entry that is no longer true.
 * Not counted: that a library call failed at all, and the class of an error; what the error says is.
 * Objects are read by the names of their properties, one node for each name in the whole service; a property that a
 * conversion drops from the type of an object goes to the object's own node, so nothing leaves the types unseen. */
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type * as TypeScript from 'typescript';
import { refuse, ts } from './program.js';
import { text, Unmodelled } from './sql.js';

type Node = TypeScript.Node; type Type = TypeScript.Type; type Expression = TypeScript.Expression;
type FunctionNode = TypeScript.FunctionLikeDeclaration;
const K = ts.SyntaxKind;

/** Library calls whose result is all they do: what they are given goes to the result (and into `this` for the second list). */
const PLAIN = /^(Array|ReadonlyArray|String|Number|Boolean|BigInt|Object|Math|JSON|Map|Set|Date|URL|URLSearchParams|Buffer|Uint8Array|Promise|Decimal|TextDecoder|RegExp|Symbol|Intl|AbortSignal|Error|encodeURIComponent|decodeURIComponent|parseInt|path|isAbsolute|isIP|Zod\w*|z|Cell|Slice|Address|Builder|Database\.transaction|WeakMap|pg\.Pool)(\.|$)/;
const MUTATING = /\.(push|unshift|splice|set|add|append|fill|assign|copy|store\w+)$/;
/** Library calls whose errors say nothing of what they were given. (That of `new URL` keeps it out of its message.) */
const QUIET = /^(Array|ReadonlyArray|String|Number|Boolean|Object|Math|Map|Set|Date|URL|URLSearchParams|Buffer|Uint8Array|Promise|TextDecoder|RegExp|Symbol|Error|JSON\.stringify|encodeURIComponent|decodeURIComponent|isAbsolute|isIP|WeakMap|Hash|createHash|createCipheriv|createDecipheriv|CipherGCM|DecipherGCM|timingSafeEqual|FastifyReply|pg\.Pool)(\.|$)/;
/** Functions of http.ts that give back what they are given, or `{}` or a number in its place: read where they are used. */
const VIEWS = new Set(['record', 'numeric']), CODES = new Set(['code', 'statusCode', 'upstreamStatus']);
/** Library types that hold values of other types, and the ones that only rename or restrict a type. */
const HOLDERS = /^(Array|ReadonlyArray|Promise|PromiseLike|Map|ReadonlyMap|Set|ReadonlySet|WeakMap|Iterable|IterableIterator|MapIterator|ArrayIterator|SetIterator)$/, ALIASES = /^(Record|Partial|Readonly|Pick|Omit|Awaited|Required)$/;
/** What a request carries besides its parsed fields. */
const REQUEST = ['p:FastifyRequest.cookies', 'p:IncomingHttpHeaders.cookie', 'p:x-csrf-token'];

/** A secret: where it comes from, and the only observations it may reach. */
export interface Secret { name: string; from: string[]; may: string[] }
/** What is read of an error that may repeat what a failed call was given: a status for the answer, a code for the job. */
const STATUS = 'server.ts createServer: record(error).statusCode', JOB = ['worker.ts work: record(error).statusCode', 'worker.ts work: record(error).code'];
/** The request to a provider, sent by the shared helper or by one of the two fetchers that add the release to it. */
const REQUESTED = ['http.ts fetchJson: fetcher', 'worker.ts releaseFetcher: Worker.fetcher', 'worker.ts pollGovernance: Worker.fetcher', 'worker.ts releaseFetcher: if init',
  'worker.ts pollWallet: record(error).upstreamStatus', STATUS, ...JOB];
const SENT = ['push.ts send: webpush.sendNotification', 'worker.ts deliver: record(error).statusCode', 'worker.ts deliver: record(error).code', ...JOB];
const HOST = ["url.searchParams.get('host')", "host === ''", "host.startsWith('/')", "host === 'localhost'", "host === '::1'", 'isIP(host) === 4'].map(item => `secrets.ts onThisHost: if ${item}`);
const SETTINGS: Secret[] = [
  { name: 'the encryption key', from: ['p:Config.encryptionKey', 'config.ts:encryptionText', 'config.ts:encryptionKey'], may: ['config.ts loadConfig: if encryptionKey.length !== 32', 'crypto.ts encrypt: createCipheriv', 'crypto.ts decrypt: createDecipheriv'] },
  { name: 'the indexer key', from: ['p:Config.indexerApiKey', 'config.ts:indexerApiKey'], may: ['dexPrices.ts readMarkets: if this.config.indexerApiKey', 'worker.ts headers: if this.config.indexerApiKey', ...REQUESTED] },
  { name: 'the TON RPC key', from: ['p:Config.tonRpcApiKey', 'config.ts:tonRpcApiKey'], may: ['server.ts resolvePublicKey: if config.tonRpcApiKey', ...REQUESTED] },
  { name: 'the CoinGecko key', from: ['p:Config.coingeckoKey', 'config.ts:coingeckoKey'], may: ['providers.ts historicalAnchor: if this.config.coingeckoKey', 'providers.ts prices: if this.config.coingeckoKey', ...REQUESTED] },
  { name: 'the VAPID private key', from: ['p:Config.vapidPrivateKey', 'config.ts:vapidPrivateKey'], may: ['config.ts loadConfig: if config.vapidPrivateKey', 'config.ts loadConfig: if pushKeys.length', 'config.ts loadConfig: if pushKeys.length !== 3',
    'config.ts loadConfig: if /^[A-Za-z0-9_-]{43}$/.test(config.vapidPrivateKey)', 'config.ts loadConfig: if privateKey.length !== 32', "config.ts loadConfig: if privateKey.toString('base64url') !== config.vapidPrivateKey",
    'config.ts loadConfig: ECDH.setPrivateKey', 'push.ts available: if this.config.vapidPrivateKey', 'push.ts available: if Boolean(this.config.vapidPublicKey && this.config.vapidPrivateKey && this.config.vapidSubject)', ...SENT] },
  // The driver holds the URL, so its errors may tell the host and the user; test/driverErrors.test.ts shows that they never tell the password.
  { name: 'the database URL', from: ['p:Config.databaseUrl', 'config.ts:databaseUrl', 'migrate.ts:databaseUrl'], may: [...HOST, 'secrets.ts readDatabaseConnection: if onThisHost(url)', "secrets.ts databaseUnverifiedAcrossNetwork: if url.searchParams.get('sslmode') !== 'verify-full'",
    'secrets.ts databaseUnverifiedAcrossNetwork: if onThisHost(url)', 'secrets.ts databaseUnverifiedAcrossNetwork: if !onThisHost(url)', 'db.ts postgres: Pool.on', 'db.ts postgres: PoolClient.on', 'db.ts postgres: PoolClient.off', 'db.ts query: Pool.query',
    'db.ts transaction: Pool.connect', 'db.ts close: Pool.end', 'db.ts recordDisconnect: if disconnected.has(this)', 'db.ts transaction: if disconnected.has(client)', 'db.ts transaction: PoolClient.release', 'db.ts query: if loss',
    'main.ts startSchema: writeSync', 'main.ts module: uncaught error', 'main.ts module: uncaught error of a callback', 'migrate.ts module: uncaught error', 'worker.ts deliver: record(error).statusCode', 'worker.ts deliver: record(error).code', STATUS, ...JOB] },
];
export const SECRETS: Secret[] = [
  { name: 'a session token', from: ['p:token', 'p:FastifyRequest.cookies', 'p:IncomingHttpHeaders.cookie'], may: ['server.ts POST /v1/auth/verify: FastifyReply.setCookie', 'server.ts authenticated: if value', 'crypto.ts hash: Hash.update'] },
  { name: 'the payload of a challenge', from: ['p:payload', 'store.ts:createChallenge.payload', 'store.ts:challenge.payload', 'store.ts:createSession.payload'], may: ['crypto.ts hash: Hash.update', 'tonProof.ts sha256: Hash.update',
    'server.ts createServer: app.POST /v1/auth/challenge', 'tonProof.ts verifyTonProof: if input.proof.payload !== expected.payload', 'tonProof.ts verifyTonProof: expected.resolvePublicKey'] },
  // Kept in clear on purpose: it is given back to the page of the session it belongs to, and useless without the cookie.
  { name: 'a CSRF token', from: ['p:Session.csrfToken', 'p:csrfToken', 'p:row.csrf_token', 'p:x-csrf-token'], may: ['store.ts createSession: Sql.query $5', 'db.ts query: Pool.query', 'db.ts query: PoolClient.query', 'server.ts createServer: app.POST /v1/auth/verify',
    'server.ts createServer: app.GET /v1/auth/session', "server.ts authenticated: if typeof csrf !== 'string'", 'crypto.ts constantEquals: if left.length === right.length', 'crypto.ts constantEquals: timingSafeEqual', STATUS] },
  { name: 'a push registration', from: ['p:SubscriptionInput.endpoint', 'p:SubscriptionInput.keys', 'p:endpoint', 'p:p256dh', 'p:auth', 'failure of crypto.ts:decrypt'], may: ['crypto.ts hash: Hash.update', 'crypto.ts encrypt: CipherGCM.update', STATUS, ...SENT,
    'store.ts saveSubscription: if previous.keys.auth !== input.keys.auth', 'store.ts saveSubscription: if previous.keys.p256dh !== input.keys.p256dh',
    ...['/^[A-Za-z0-9_-]+={0,2}$/.test(valueKey)', "Buffer.from(valueKey, 'base64url').length !== length", "Buffer.from(value.keys.p256dh, 'base64url')[0] !== 4"].map(item => `push.ts validateSubscription: if ${item}`),
    ...["endpoint.hostname === 'fcm.googleapis.com'", "endpoint.hostname === 'updates.push.services.mozilla.com'", "endpoint.hostname === 'web.push.apple.com'", 'allowed', "endpoint.protocol !== 'https:'", 'endpoint.port', 'endpoint.username',
      'endpoint.password', 'endpoint.hash', 'value.length > 4096'].map(item => `push.ts validatePushEndpoint: if ${item}`),
    // Another `endpoint`: the URL of an indexer, compared with that of the release.
    'config.ts loadConfig: if endpoint !== release.indexerUrl', 'config.ts loadConfig: if suppliedIndexers.some(({ network, endpoint }) => network !== release.network || endpoint !== release.indexerUrl)'] },
  ...SETTINGS,
  { name: 'any secret setting', from: ['secrets.ts:bytes', 'secrets.ts:value', 'secrets.ts:inline'], may: [...SETTINGS.flatMap(item => item.may), 'secrets.ts readFile: fs.readSync', 'secrets.ts readFile: if bytes', 'secrets.ts readFile: if length < bytes.length',
    "secrets.ts readFile: if value.includes('\\0')", 'secrets.ts readSecretText: if inline !== undefined', "secrets.ts readSecretText: if typeof inline !== 'string'", 'secrets.ts readSecretText: if inline === undefined', 'secrets.ts readSecretText: if value.length',
    "secrets.ts readSecretText: if value.includes('\\0')", "secrets.ts readSecretText: if Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES", "secrets.ts readDatabaseConnection: if ['postgres:', 'postgresql:'].includes(url.protocol)",
    'secrets.ts readDatabaseConnection: if URL_TLS_PARAMETERS.some(name => url.searchParams.has(name))'] },
];

export class Flow {
  readonly ids = new Map<string, number>(); readonly edges = new Map<string, Set<string>>();
  readonly seen = new Map<string, string>();
  private readonly checker: TypeScript.TypeChecker; private readonly files: TypeScript.SourceFile[];
  private readonly done = new Set<Node>(); private readonly known = new Map<Type, Set<string>>();
  /** Each variable with the function it is in. */
  private readonly within = new Map<string, string>();
  /** Where an error goes that is thrown here. */
  private fails = '';
  constructor(root: string) {
    const names = readdirSync(join(root, 'src')).filter(file => file.endsWith('.ts')).sort().map(file => join(root, 'src', file));
    const program = ts.createProgram(names, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      strict: true, esModuleInterop: true, skipLibCheck: true, noUncheckedIndexedAccess: true, noEmit: true, types: ['node'], typeRoots: [join(root, 'node_modules/@types')] });
    const wrong = ts.getPreEmitDiagnostics(program)[0]; if (wrong) throw new Unmodelled(`${wrong.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(wrong.messageText, ' ')}`);
    this.checker = program.getTypeChecker(); const own = new Set(names); this.files = program.getSourceFiles().filter(file => own.has(file.fileName));
    if (this.files.length !== names.length) throw new Unmodelled('A source file was not read');
    for (const name of REQUEST) this.node(name);
    for (const file of this.files) { this.fails = this.node(`t:${basename(file.fileName)}`); this.statements(file.statements); this.observe('end', file, 'uncaught error', [this.fails]); }
    this.observe('end', this.files.find(file => basename(file.fileName) === 'main.ts')!, 'uncaught error of a callback', ['t:outside']);
    // A function kept in one place may be the one kept in another: what is sent through the second reaches the first.
    for (let more = true; more;) { more = false; for (const [from, out] of [...this.edges]) if (/^[vpr]:/.test(from)) for (const to of [...out]) if (/^[vpr]:/.test(to)) for (const [a, b] of [[`a:${to}`, `a:${from}`], [`e:${from}`, `e:${to}`]] as const)
      if (this.ids.has(a) && !this.edges.get(a)?.has(b)) { this.edge([a], b); more = true; } }
  }

  // Nodes and edges.
  private node(name: string): string { if (!this.ids.has(name)) this.ids.set(name, this.ids.size); return name; }
  private edge(from: Iterable<string>, to: string): void { this.node(to); for (const name of from) { this.node(name); let out = this.edges.get(name); if (!out) this.edges.set(name, out = new Set()); if (name !== to) out.add(to); } }
  private at(node: Node): string { const file = node.getSourceFile(), at = file.getLineAndCharacterOfPosition(node.getStart()); return `${at.line + 1}:${at.character + 1}`; }
  private mine(node: Node): boolean { return this.files.includes(node.getSourceFile()); }
  private place(node: Node): string {
    for (let at: Node | undefined = node.parent; at; at = at.parent) {
      if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at) || ts.isGetAccessor(at)) && at.name) return at.name.getText();
      if (ts.isConstructorDeclaration(at)) return `new ${at.parent.name?.getText()}`;
      if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
        const up = at.parent; if (ts.isVariableDeclaration(up)) return up.name.getText(); if (ts.isPropertyAssignment(up)) return up.name.getText();
        if (ts.isCallExpression(up) && /^app\.(get|post|put|patch|delete)$/.test(up.expression.getText())) return `${up.expression.getText().slice(4).toUpperCase()} ${(up.arguments[0] as TypeScript.StringLiteral).text}`;
      }
    }
    return 'module';
  }
  /** A node that can be observed. */
  private observe(kind: string, node: Node, name: string, from: Iterable<string>): string {
    const id = `${kind}:${basename(node.getSourceFile().fileName)}:${this.at(node)}:${name}`;
    this.seen.set(id, `${basename(node.getSourceFile().fileName)} ${this.place(node)}: ${kind === 'if' ? 'if ' : ''}${name}`); this.edge(from, id); return id;
  }

  // Types.
  private type(node: Node): Type { return this.checker.getTypeAtLocation(node); }
  private loose(type: Type): boolean { return Boolean(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)); }
  /** The names of the properties that hold what an object of this type holds. */
  contents(type: Type): Set<string> {
    const known = this.known.get(type); if (known) return known;
    const all = new Set<string>(); this.known.set(type, all);
    const take = (part: Type) => { for (const name of this.contents(part)) all.add(name); };
    if (type.isUnionOrIntersection()) type.types.forEach(take);
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return all;
    const symbol = type.aliasSymbol ?? type.symbol, name = symbol?.name ?? '';
    if (/^(FastifyRequest|IncomingMessage|IncomingHttpHeaders)$/.test(name)) { for (const item of REQUEST) all.add(item); return all; }
    if (name === 'ProcessEnv') { all.add('p:env'); return all; }
    if (HOLDERS.test(type.symbol?.name ?? '') || this.checker.isTupleType(type)) { this.checker.getTypeArguments(type as TypeScript.TypeReference).forEach(take); return all; }
    if (symbol?.declarations?.length && !symbol.name.startsWith('__') && !ALIASES.test(name) && symbol.declarations.every(item => !this.mine(item))) return all;
    for (const item of [type.getStringIndexType(), type.getNumberIndexType()]) if (item) take(item);
    for (const item of type.getProperties()) {
      all.add(this.property(item, item.name)); const at = item.valueDeclaration ?? item.declarations?.[0] ?? symbol?.declarations?.[0]; if (!at) continue;
      if (item.flags & ts.SymbolFlags.Method && at && this.mine(at) && ts.isMethodDeclaration(at)) continue;
      const held = this.checker.getTypeOfSymbolAtLocation(item, at); if (held.symbol?.name.startsWith('Zod')) { all.delete(this.property(item, item.name)); continue; } take(held); for (const signature of held.getCallSignatures()) take(signature.getReturnType());
    }
    return all;
  }
  /** The node of a property: its name, with the class or the interface that declares it if one does. */
  private property(symbol: TypeScript.Symbol | undefined, name: string): string {
    const at = symbol?.declarations?.[0]; if (at && (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at)) && this.mine(at)) return this.given(at, name);
    const owner = at && (ts.isParameter(at) ? at.parent.parent : at.parent); if (at && this.mine(at) && this.column(at)) return `p:row.${name}`;
    return `p:${owner && (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) && owner.name ? `${owner.name.text}.` : ''}${name}`;
  }
  /** Whether a property belongs to the type of the rows that a query gives. */
  private column(at: Node): boolean { const row = at.parent, call = row && ts.isTypeLiteralNode(row) ? row.parent : undefined; return Boolean(call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'query'); }
  /** The node of a property of an object literal: that of the type the object is written for. */
  private given(at: TypeScript.PropertyAssignment | TypeScript.ShorthandPropertyAssignment, name: string): string {
    const wanted = this.checker.getContextualType(at.parent), field = wanted && this.checker.getPropertyOfType(this.checker.getNonNullableType(wanted), name), place = field?.declarations?.[0];
    if (!field || !place || ts.isPropertyAssignment(place) || ts.isShorthandPropertyAssignment(place)) return `p:${name}`;
    const node = this.property(field, name); return node === `p:${name}` || this.mine(place) ? node : `${node}@${basename(at.getSourceFile().fileName)}:${this.at(at)}`;
  }
  /** What a value of the first type holds that the second type does not name. A property that both name goes from one to the other. */
  private lost(from: Type, to?: Type): string[] {
    const kept = to && !this.loose(to) ? this.contents(to) : new Set<string>(), base = (id: string) => id.replace(/@[\w.]+:\d+:\d+$/, '').replace(/^p:(\w+\.)?/, '');
    return [...this.contents(from)].filter(name => { if (kept.has(name)) return false; const same = [...kept].filter(other => base(other) === base(name)); for (const other of same) this.edge([name], other); return !same.length; });
  }
  private deep(node: Expression): string[] { if (ts.isSpreadElement(node)) return this.deep(node.expression); return [...this.value(node), ...this.contents(this.type(node))]; }

  // Functions.
  private function(node: FunctionNode): string {
    const id = this.node(`r:${basename(node.getSourceFile().fileName)}:${node.name?.getText() ?? 'function'}@${this.at(node)}`);
    if (this.done.has(node) || !node.body) return id; this.done.add(node);
    const result = this.checker.getSignatureFromDeclaration(node)?.getReturnType();
    const outer = this.current, fails = this.fails; this.current = { id, result }; this.fails = this.node(`t:${id}`);
    for (const parameter of node.parameters) {
      if (parameter.initializer) this.bind(parameter.name, [...this.value(parameter.initializer), ...this.lost(this.type(parameter.initializer), this.type(parameter))]);
      if (ts.isParameterPropertyDeclaration(parameter, node)) this.edge([this.variable(parameter)], this.property(this.checker.getPropertyOfType(this.type(node.parent), parameter.name.getText()), parameter.name.getText()));
    }
    if (ts.isBlock(node.body)) this.statements(node.body.statements); else this.give(node.body);
    this.current = outer; this.fails = fails; return id;
  }
  private current: { id: string; result?: Type } | null = null;
  private give(node: Expression): void {
    if (!this.current) return refuse(node, 'A result outside a function');
    const fn = this.own(node); if (fn) this.edge(this.handed(fn, this.current.id, []), this.current.id);
    const promised = this.current.result && (this.checker.getAwaitedType(this.current.result) ?? this.current.result), type = this.type(node);
    this.edge([...this.value(node), ...this.lost(this.checker.getAwaitedType(type) ?? type, promised)], this.current.id);
  }
  /** The function an expression names or is, when it is one of the service's own. */
  private own(node: Expression): FunctionNode | null {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return null;
    for (const item of this.symbol(node)?.declarations ?? []) {
      if (!this.mine(item)) continue;
      if ((ts.isFunctionDeclaration(item) || ts.isMethodDeclaration(item)) && item.body) return item;
      if (ts.isVariableDeclaration(item) && item.initializer && (ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) return item.initializer;
    }
    return null;
  }
  private symbol(node: Node): TypeScript.Symbol | undefined { const symbol = this.checker.getSymbolAtLocation(node); return symbol && symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol; }
  /** A function kept in a variable, a property or a result, `slot`: a call through it sends its arguments to `a:slot`, and gets its errors from `e:slot`. */
  private handed(node: FunctionNode, slot: string, errors: string[]): string[] { return this.called(node, [this.node(`a:${slot}`)], errors, `e:${slot}`); }
  /** A function that someone else calls with `args`, and gets its result or its error. */
  private called(node: FunctionNode, args: Iterable<string>, errors: string[], to: string, given: Type[] = []): string[] {
    for (const parameter of node.parameters) {
      const type = this.type(parameter); this.bind(parameter.name, [...args, ...given.flatMap(item => this.lost(item, type))]);
      if (errors.length && (this.loose(type) || this.checker.typeToString(type).split(/\W+/).some(name => name.endsWith('Error')))) this.bind(parameter.name, errors);
    }
    const id = this.function(node), result = this.checker.getSignatureFromDeclaration(node)?.getReturnType();
    this.edge([`t:${id}`], to); return [id, ...(result ? this.contents(result) : [])];
  }

  // Variables.
  private variable(node: TypeScript.ParameterDeclaration | TypeScript.VariableDeclaration | TypeScript.BindingElement): string { const file = basename(node.getSourceFile().fileName), id = `v:${file}:${node.name.getText().slice(0, 40)}@${this.at(node)}`; this.within.set(id, `${file}:${this.place(node)}.${node.name.getText()}`); return this.node(id); }
  private bind(name: TypeScript.BindingName, from: Iterable<string>): void {
    const own = [...from];
    if (ts.isIdentifier(name)) return this.edge(own, this.variable(name.parent as TypeScript.VariableDeclaration));
    for (const item of name.elements) {
      if (ts.isOmittedExpression(item)) continue;
      const key = item.propertyName ?? item.name, field = ts.isObjectBindingPattern(name) && !item.dotDotDotToken ? ts.isIdentifier(key) || ts.isStringLiteral(key) ? [this.property(this.checker.getPropertyOfType(this.type(name), key.text), key.text)] : refuse(item, 'A computed property') : [];
      this.bind(item.name, [...own, ...field, ...(item.initializer ? this.value(item.initializer) : [])]);
    }
  }
  private assign(target: Expression, from: Iterable<string>): void {
    if (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target) || ts.isAsExpression(target)) return this.assign(target.expression, from);
    if (ts.isIdentifier(target)) { for (const id of this.value(target)) this.edge(from, id); return; }
    if (ts.isPropertyAccessExpression(target)) return this.edge(from, this.property(this.symbol(target.name), target.name.text));
    if (ts.isElementAccessExpression(target)) {
      if (ts.isStringLiteral(target.argumentExpression)) return this.edge(from, `p:${target.argumentExpression.text}`);
      for (const name of this.contents(this.type(target.expression))) this.edge(from, name); return this.assign(target.expression, [...from, ...this.value(target.argumentExpression)]);
    }
    if (target.kind === K.ThisKeyword) return;
    if (ts.isArrayLiteralExpression(target)) { for (const item of target.elements) this.assign(item, from); return; }
    refuse(target, 'Unmodelled assignment');
  }

  // Expressions: the nodes the value itself depends on.
  private value(node: Expression): Set<string> {
    const all = new Set<string>(), take = (from: Iterable<string>) => { for (const name of from) all.add(name); };
    if (ts.isSpreadElement(node)) return this.value(node.expression);
    if (ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent) ? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node);
      const real = symbol && symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol;
      for (const item of real?.declarations ?? []) if (this.mine(item) && (ts.isVariableDeclaration(item) || ts.isParameter(item) || ts.isBindingElement(item))) take([this.variable(item)]);
    } else if (ts.isPropertyAccessExpression(node)) {
      const owner = this.checker.getNonNullableType(this.type(node.expression)), service = owner.symbol?.declarations?.some(item => ts.isClassDeclaration(item) && this.mine(item)), base = this.value(node.expression);
      if (node.questionDotToken) this.when(node.expression);
      // An error may repeat what the failed call was given; its code and status are counted as one observation.
      if (CODES.has(node.name.text) && ts.isCallExpression(node.expression) && node.expression.expression.getText() === 'record') return new Set([this.observe('of', node, node.getText(), base)]);
      if (owner.symbol?.name === 'ZodError') take(['z:errors']); else if (!service) take(base); take([this.property(this.symbol(node.name), node.name.text)]);
      if (node.name.text === 'body' && /^Fastify/.test(owner.symbol?.name ?? '') && !(ts.isCallExpression(node.parent) && node.parent.expression.getText().endsWith('.parse'))) refuse(node, 'A request body that is not parsed at once');
    } else if (ts.isElementAccessExpression(node)) {
      take(this.value(node.expression)); take(this.value(node.argumentExpression)); if (node.questionDotToken) this.when(node.expression);
      if (ts.isStringLiteral(node.argumentExpression)) take([`p:${node.argumentExpression.text}`]); else if (!ts.isNumericLiteral(node.argumentExpression)) take(this.contents(this.type(node.expression)));
    } else if (ts.isObjectLiteralExpression(node)) {
      const wanted = this.checker.getContextualType(node);
      for (const item of node.properties) {
        if (ts.isSpreadAssignment(item)) { take(this.value(item.expression)); continue; }
        if (ts.isMethodDeclaration(item) || ts.isGetAccessor(item)) { const slot = `p:${item.name.getText()}`; this.edge(this.handed(item, slot, ['t:outside']), slot); continue; }
        if (!ts.isPropertyAssignment(item) && !ts.isShorthandPropertyAssignment(item)) { refuse(item, 'Unmodelled property'); continue; }
        const value = ts.isPropertyAssignment(item) ? item.initializer : item.name, name = item.name;
        const field = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null, place = field && wanted && this.checker.getPropertyOfType(this.checker.getNonNullableType(wanted), field), type = place ? this.checker.getTypeOfSymbolAtLocation(place, item) : undefined;
        const slot = field === null || ts.isNumericLiteral(name) ? null : this.given(item, field), fn = this.own(value), from = [...this.value(value), ...(type && !this.loose(type) ? this.lost(this.type(value), type) : []), ...(fn ? slot ? this.handed(fn, slot, ['t:outside']) : refuse(item, 'A function under a computed name') : [])];
        if (field) { this.edge(from, slot ?? `p:${field}`); } else if (ts.isComputedPropertyName(name)) { take(from); take(this.value(name.expression)); take(this.contents(this.type(value))); } else refuse(item, 'Unmodelled property');
      }
    } else if (ts.isArrayLiteralExpression(node)) { for (const item of node.elements) { take(this.value(ts.isSpreadElement(item) ? item.expression : item)); const fn = this.own(item); if (fn) refuse(item, 'A function in a list'); } }
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) take(this.call(node));
    else if (ts.isConditionalExpression(node)) { this.when(node.condition); take(this.value(node.whenTrue)); take(this.value(node.whenFalse)); }
    else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op >= K.FirstAssignment && op <= K.LastAssignment) {
        const from = [...this.value(node.right), ...this.lost(this.type(node.right), this.type(node.left)), ...(op === K.EqualsToken ? [] : this.value(node.left))];
        if (op !== K.EqualsToken && [K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken, K.QuestionQuestionEqualsToken].includes(op)) this.when(node.left);
        this.assign(node.left, from); take(from);
      } else if (op === K.InstanceOfKeyword) return all; // The class of an error is not counted as part of it.
      else if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken, K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken, K.InKeyword].includes(op))
        take([this.observe('if', node, node.getText().replace(/\s+/g, ' '), [...this.value(node.left), ...this.value(node.right)])]);
      else { if ([K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken].includes(op)) this.when(node.left); take(this.value(node.left)); take(this.value(node.right)); }
    } else if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) take(this.deep(span.expression));
    else if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) { take(this.value(node.expression)); if (node.type.getText() !== 'const') take(this.lost(this.type(node.expression), this.type(node))); }
    else if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node) || ts.isDeleteExpression(node)) take(this.value(node.expression));
    else if (ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken) take([this.observe('if', node, node.getText().replace(/\s+/g, ' '), this.value(node.operand))]);
    else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) { take(this.value(node.operand)); if (node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken) this.assign(node.operand, []); }
    else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) this.function(node);
    else if (!(ts.isMetaProperty(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) || ts.isRegularExpressionLiteral(node) || [K.TrueKeyword, K.FalseKeyword, K.NullKeyword, K.ThisKeyword].includes(node.kind))) refuse(node, 'Unmodelled expression');
    return all;
  }
  /** A decision: each comparison in it can be observed. */
  private when(node: Expression): void {
    if (ts.isParenthesizedExpression(node)) return this.when(node.expression);
    if (ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken) return this.when(node.operand);
    if (ts.isBinaryExpression(node) && [K.BarBarToken, K.AmpersandAmpersandToken].includes(node.operatorToken.kind)) { this.when(node.left); return this.when(node.right); }
    if (ts.isBinaryExpression(node)) { this.value(node); return; }
    this.observe('if', node, node.getText().replace(/\s+/g, ' '), this.value(node));
  }
  /** The name of a library function: what it is a member of, and its name there. */
  private title(node: TypeScript.CallExpression | TypeScript.NewExpression): string {
    const callee = node.expression, route = node.arguments?.[0]; if (ts.isNewExpression(node)) return callee.getText();
    if (/^app\.(get|post|put|patch|delete)$/.test(callee.getText()) && route && ts.isStringLiteral(route)) return `app.${callee.getText().slice(4).toUpperCase()} ${route.text}`;
    if (!ts.isPropertyAccessExpression(callee)) return callee.getText();
    const base = callee.expression, type = this.checker.getApparentType(this.checker.getNonNullableType(this.type(base)));
    const symbol = this.symbol(base), value = symbol?.declarations?.some(item => !this.mine(item)) && ts.isIdentifier(base) ? base.text : null;
    const name = this.checker.isArrayLikeType(type) ? 'Array' : type.isUnion() && type.types.every(item => this.checker.isArrayLikeType(item)) ? 'Array' : type.symbol?.name ?? '';
    return `${value ?? (name && !name.startsWith('__') ? name : base.getText())}.${callee.name.text}`;
  }
  private call(node: TypeScript.CallExpression | TypeScript.NewExpression): string[] {
    const callee = node.expression, args = [...node.arguments ?? []], base = ts.isPropertyAccessExpression(callee) ? callee.expression : null;
    if (callee.kind === K.ImportKeyword || callee.getText() === 'eval' || callee.getText() === 'Function') return refuse(node, 'Code from outside the source');
    if (callee.kind === K.SuperKeyword) { for (const item of args) this.edge(this.deep(item), 'p:Error.message'); return []; }
    const of = base ? this.value(base) : new Set<string>(), signature = this.checker.getResolvedSignature(node); if (ts.isCallExpression(node) && node.questionDotToken) this.when(callee);
    if (base && ts.isPropertyAccessExpression(callee) && callee.questionDotToken) this.when(base);
    const declared = signature?.declaration, symbol = ts.isNewExpression(node) ? undefined : this.symbol(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
    let target: FunctionNode | null = declared && this.mine(declared) && 'body' in declared && declared.body ? declared as FunctionNode : null;
    if (!target && declared && this.mine(declared)) target = symbol?.declarations?.find((item): item is TypeScript.FunctionDeclaration => ts.isFunctionLike(item) && 'body' in item && Boolean(item.body)) ?? null;
    if (ts.isNewExpression(node) && !target) {
      const made = this.symbol(callee)?.declarations?.find((item): item is TypeScript.ClassDeclaration => ts.isClassDeclaration(item) && this.mine(item));
      if (made) { target = made.members.find((item): item is TypeScript.ConstructorDeclaration => ts.isConstructorDeclaration(item) && Boolean(item.body)) ?? null; if (!target) { for (const item of args) this.edge(this.deep(item), 'p:Error.message'); return []; } }
    }
    const same = target !== null && ts.isIdentifier(callee) && VIEWS.has(callee.text); if (same) this.function(target!);
    if (target && !same) {
      args.forEach((item, i) => {
        const parameter = target.parameters[Math.min(i, target.parameters.length - 1)]; if (!parameter) return refuse(item, 'An argument without a parameter');
        const type = this.type(parameter), fn = this.own(ts.isSpreadElement(item) ? item.expression : item);
        this.bind(parameter.name, [...this.value(ts.isSpreadElement(item) ? item.expression : item), ...this.lost(this.type(item), type), ...(fn ? this.handed(fn, this.variable(parameter as TypeScript.ParameterDeclaration), []) : [])]);
      });
      this.edge([`t:${this.function(target)}`], this.fails);
      return ts.isNewExpression(node) ? [] : [this.function(target)];
    }
    const title = this.title(node), plain = PLAIN.test(title) || same, given = args.map(item => ts.isSpreadElement(item) ? item.expression : item), types = [...given, ...(base ? [base] : [])].map(item => this.type(item));
    const own = [...of, ...given.flatMap(item => [...this.value(item)])], held = [...own, ...types.flatMap(type => [...this.contents(type)])];
    const app = title.startsWith('app.'), errors = app ? title === 'app.setErrorHandler' ? ['t:app'] : [] : /^Promise\.(catch|then)$/.test(title) ? [this.fails] : plain ? [] : ['t:outside'];
    const results = given.flatMap(item => { const fn = this.own(item); return fn ? this.called(fn, own, errors, plain ? this.fails : app ? 't:app' : 't:outside', types.filter(type => !type.getCallSignatures().length)) : []; });
    // A function reached through a value of the service: a parameter or a property.
    const kept = ts.isNewExpression(node) || same ? undefined : this.symbol(ts.isPropertyAccessExpression(callee) ? callee.name : callee)?.declarations?.[0], through = kept && this.mine(kept) ? kept : undefined;
    if (through) {
      const slot = ts.isParameter(through) || ts.isVariableDeclaration(through) || ts.isBindingElement(through) ? this.variable(through) : ts.isPropertyAccessExpression(callee) ? this.property(this.symbol(callee.name), callee.name.text) : refuse(callee, 'A function from an unknown place');
      this.edge(given.flatMap(item => this.deep(item)), `a:${slot}`); this.edge([this.node(`e:${slot}`)], this.fails);
    }
    if (!QUIET.test(title)) this.edge([...of, ...(/^Pool(Client)?\.query$/.test(title) ? [] : given.flatMap(item => this.deep(item)))], this.fails); // What a query is given counts where the service sends it.
    if (/^(z|Zod\w*)\./.test(title)) this.edge(given.flatMap(item => this.deep(item)), 'z:errors');
    if (plain) {
      const result = this.type(node), out = [...own, ...types.flatMap(type => type.getCallSignatures().length ? [] : this.lost(type, result)), ...results.filter(name => !name.startsWith('p:') || !this.contents(result).has(name))];
      if (base && MUTATING.test(title)) { const from = given.flatMap(item => this.deep(item)); for (const id of of) this.edge(from, id); }
      return title === 'Boolean' ? [this.observe('if', node, node.getText().replace(/\s+/g, ' '), out)] : out;
    }
    const values = ts.isCallExpression(node) && title.endsWith('.query') && given[1] && ts.isArrayLiteralExpression(given[1]) ? given[1].elements : null, nodes: string[] = [];
    if (values) values.forEach((item, i) => nodes.push(this.observe('call', item, `${title} $${i + 1}`, this.deep(item))));
    nodes.push(this.observe('call', node, title, values ? [...of, ...this.value(given[0]!)] : [...held, ...results])); return through ? [...nodes, ...this.value(callee)] : nodes;
  }

  // Statements.
  private statements(list: Iterable<TypeScript.Statement>): void { for (const item of list) this.statement(item); }
  private declare(list: TypeScript.VariableDeclarationList): void { for (const item of list.declarations) if (item.initializer) this.bind(item.name, [...this.value(item.initializer), ...this.lost(this.type(item.initializer), this.type(item.name))]); }
  private statement(node: TypeScript.Statement): void {
    if (ts.isExpressionStatement(node)) this.value(node.expression);
    else if (ts.isVariableStatement(node)) this.declare(node.declarationList);
    else if (ts.isReturnStatement(node)) { if (node.expression) this.give(node.expression); }
    else if (ts.isIfStatement(node)) { this.when(node.expression); this.statement(node.thenStatement); if (node.elseStatement) this.statement(node.elseStatement); }
    else if (ts.isBlock(node)) this.statements(node.statements);
    else if (ts.isThrowStatement(node)) this.edge(this.deep(node.expression), this.fails);
    else if (ts.isTryStatement(node)) {
      const fails = this.fails; if (node.catchClause) this.fails = this.node(`t:${basename(node.getSourceFile().fileName)}:${this.at(node)}`); const here = this.fails;
      this.statements(node.tryBlock.statements); this.fails = fails; if (node.catchClause?.variableDeclaration) this.bind(node.catchClause.variableDeclaration.name, [here]);
      if (node.catchClause) this.statements(node.catchClause.block.statements); if (node.finallyBlock) this.statements(node.finallyBlock.statements);
    } else if (ts.isForOfStatement(node)) {
      if (!ts.isVariableDeclarationList(node.initializer)) return refuse(node, 'Unmodelled loop');
      this.observe('if', node.expression, `for ${node.expression.getText().replace(/\s+/g, ' ')}`, this.value(node.expression));
      for (const item of node.initializer.declarations) this.bind(item.name, this.value(node.expression)); this.statement(node.statement);
    } else if (ts.isForStatement(node)) {
      if (node.initializer) if (ts.isVariableDeclarationList(node.initializer)) this.declare(node.initializer); else this.value(node.initializer);
      if (node.condition) this.when(node.condition); if (node.incrementor) this.value(node.incrementor); this.statement(node.statement);
    } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) { this.when(node.expression); this.statement(node.statement); }
    else if (ts.isFunctionDeclaration(node)) this.function(node);
    else if (ts.isClassDeclaration(node)) {
      for (const item of node.members) {
        if (ts.isPropertyDeclaration(item)) { if (item.initializer) { const fn = this.own(item.initializer); this.edge([...this.value(item.initializer), ...this.lost(this.type(item.initializer), this.type(item)), ...(fn ? this.handed(fn, this.property(this.symbol(item.name), item.name.getText()), ['t:outside']) : [])], this.property(this.symbol(item.name), item.name.getText())); } }
        else if (ts.isGetAccessor(item)) this.edge([this.function(item)], this.property(this.symbol(item.name), item.name.getText()));
        else if (ts.isMethodDeclaration(item) || ts.isConstructorDeclaration(item)) this.function(item);
        else refuse(item, 'Unmodelled member');
      }
    } else if (ts.isExportAssignment(node) || ts.isSwitchStatement(node) || ts.isLabeledStatement(node) || ts.isForInStatement(node)) refuse(node, 'Unmodelled statement');
    else if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEmptyStatement(node) || ts.isBreakStatement(node) || ts.isContinueStatement(node))) refuse(node, 'Unmodelled statement');
  }

  /** The nodes a secret starts from: a property `p:name`, a variable or function result `file:name`, a variable of one function `file:function.name`, or what a function throws. */
  sources(from: string[]): string[] {
    return from.flatMap(name => {
      const found = [...this.ids.keys()].filter(id => name.startsWith('p:') ? id === name || id.startsWith(`${name}@`) : name.startsWith('failure of ') ? id.startsWith(`t:r:${name.slice(11)}@`) : /^[vr]:/.test(id) && (id.slice(2).replace(/@[\d:]+$/, '') === name || this.within.get(id) === name));
      return found.length ? found : (() => { throw new Unmodelled(`${name} is no longer in the source`); })();
    });
  }
  /** Every node a secret reaches when it stops at the observations it may reach. */
  reach(secret: Secret): { nodes: Map<string, string | null>; stops: Set<string>; leak: string | null } {
    const may = new Set(secret.may), nodes = new Map<string, string | null>(), stops = new Set<string>(), queue: string[] = this.sources(secret.from); let leak: string | null = null;
    for (const id of queue) nodes.set(id, null);
    for (let at; (at = queue.shift()) !== undefined;) for (const next of this.edges.get(at) ?? []) {
      const label = this.seen.get(next);
      if (label !== undefined && may.has(label)) { stops.add(next); continue; }
      if (nodes.has(next)) continue; nodes.set(next, at); queue.push(next); if (label !== undefined) leak ??= next;
    }
    return { nodes, stops, leak };
  }

  /** The graph as Lean data, with the nodes each secret reaches as the certificate that formal/Flow.lean checks. */
  lean(secrets = SECRETS): string {
    const number = new Map([...this.ids.keys()].map((id, i) => [id, i + 1])), at = (id: string) => number.get(id)!, mask = (ids: Iterable<string>) => { let bits = 0n; for (const id of ids) bits |= 1n << BigInt(at(id)); return `0x${bits.toString(16)}`; };
    if (number.size >= 1 << 16) throw new Unmodelled('The graph has more nodes than its encoding');
    // One number for a node and the nodes its value may enter, 16 bits each, the node itself lowest.
    const packed = [...this.edges].filter(([, out]) => out.size).map(([from, out]) => `0x${[...[...out].map(at).reverse(), at(from)].map(id => id.toString(16).padStart(4, '0')).join('')}`), parts: string[][] = [];
    while (packed.length) parts.push(packed.splice(0, 400));
    const held = secrets.map(secret => {
      const { nodes, stops, leak } = this.reach(secret);
      if (leak) { const path: string[] = []; for (let step: string | null | undefined = leak; step; step = nodes.get(step)) path.push(step); throw new Unmodelled(`${secret.name} reaches ${this.seen.get(leak)} (${path.reverse().join(' -> ')})`); }
      const met = new Set([...stops].map(id => this.seen.get(id))); for (const label of secret.may) if (!met.has(label)) throw new Unmodelled(`${secret.name} no longer reaches ${label}: remove it from the list`);
      return `\n  { name := ${text(secret.name)}, sources := ${mask(this.sources(secret.from))}, holds := ${mask(nodes.keys())}, released := ${mask(stops)} }`;
    });
    return `/-- A secret, as sets of nodes, one bit each: where it comes from, the nodes that may hold something of it, and the only observations it reaches. -/
structure Secret where
  name : String
  sources : Nat
  holds : Nat
  released : Nat
${parts.map((part, i) => `private def flows${i} : List Nat := [${part.join(', ')}]`).join('\n')}
/-- Every way a value of the service can depend on another: for each of the ${number.size} nodes, the nodes its value may enter. -/
def flows : List (List Nat) := [${parts.map((_, i) => `flows${i}`).join(', ')}]
/-- The calls that leave the service's code and the conditions it decides on, one bit each. -/
def observed : Nat := ${mask(this.seen.keys())}
/-- Every secret of the service. -/
def secrets : List Secret := [${held.join(',')}]
`;
  }
}
