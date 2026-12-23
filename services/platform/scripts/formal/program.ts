/** Reads functions of the service from its TypeScript source and writes them as programs of formal/Program.lean.
 * Calls to the service's own methods are followed; every library call must be named below as a function of its
 * arguments or as an outside effect. Anything else is refused, so a statement the model has no meaning for stops the gate. */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type * as TypeScript from 'typescript';
import { parseStatement, text, Unmodelled, type Schema, type Statement } from './sql.js';

// The service's own TypeScript 7 has no compiler API; the repository's TypeScript 6 has.
export const ts = createRequire(new URL('../../../../package.json', import.meta.url))('typescript') as typeof TypeScript;
type Node = TypeScript.Node;
type FunctionNode = TypeScript.ArrowFunction | TypeScript.MethodDeclaration | TypeScript.FunctionDeclaration | TypeScript.FunctionExpression;

export type E = { k: 'v'; x: string } | { k: 'lit'; lean: string; value: undefined | null | boolean | number | string }
  | { k: 'nil' } | { k: 'fld'; e: E; f: string } | { k: 'put'; o: E; f: string; e: E } | { k: 'fn'; f: string; a: E }
  | { k: 'op'; op: 'at' | 'not' | 'and' | 'or' | 'nullish' | 'cond' | 'eq' | 'lt' | 'add' | 'sub' | 'mul' | 'cat' | 'push' | 'merge' | 'append'; of: E[] }
  | { k: 'map'; e: E; x: string; b: E };
export type S = { k: 'let'; x: string; e: E } | { k: 'ext'; x: string; f: string; a: E } | { k: 'sql'; x: string; tx: boolean; q: string; a: E[] }
  | { k: 'call' | 'txn'; x: string; b: S[] } | { k: 'ite'; c: E; a: S[]; b: S[] } | { k: 'each'; x: string; e: E; b: S[] } | { k: 'loop'; c: E; b: S[] }
  | { k: 'brk' } | { k: 'ret' | 'throw'; e: E } | { k: 'attempt'; b: S[]; x: string; h: S[] } | { k: 'fin'; b: S[]; f: S[] };
/** What a name stands for while a function is read. */
type Val = { t: 'e'; e: E } | { t: 'obj'; fields: Map<string, Val>; } | { t: 'list'; items: Val[] } | { t: 'sql'; tx: boolean }
  | { t: 'self'; of: string } | { t: 'fun'; node: FunctionNode; scope: Scope; self: string | null };
type Scope = { names: Map<string, Val>; up: Scope | null; lazy?: Map<string, TypeScript.Expression> };

export const lit = (value: undefined | null | boolean | number | string): E => ({ k: 'lit', value, lean: value === undefined ? '.undef' : value === null ? '.null'
  : typeof value === 'boolean' ? `(.bool ${value})` : typeof value === 'number' ? `(.num ${value < 0 ? `(${value})` : value})` : `(.str ${text(value)})` });
export const variable = (x: string): E => ({ k: 'v', x });
const op = (name: Extract<E, { k: 'op' }>['op'], ...of: E[]): E => ({ k: 'op', op: name, of });
const listOf = (items: E[]): E => items.reduce<E>((all, item) => op('push', all, item), { k: 'nil' });
const fn = (f: string, ...of: E[]): E => ({ k: 'fn', f, a: listOf(of) });
const falsy = (e: E): boolean | null => e.k === 'lit' ? !e.value : e.k === 'put' || e.k === 'nil' ? false : null;
function field(e: E, f: string): E {
  if (e.k === 'put') return e.f === f ? e.e : field(e.o, f);
  if (e.k === 'nil') return lit(undefined);
  return { k: 'fld', e, f };
}

/** Library and helper calls whose result is a function of their arguments. */
const PURE = new Set(['hash', 'iso', 'Boolean', 'Number', 'String', 'BigInt', 'decrypt', 'normalizeAddress', 'normalizeNetwork', 'governanceBinding', 'constantEquals',
  'notification', 'record', 'numeric', 'proofDigest', 'signVerify', 'contractAddress', 'loadStateInit', 'extractPublicKey', 'isAbsolute', 'JSON.stringify', 'JSON.parse',
  'Date.parse', 'Number.isFinite', 'Number.isSafeInteger', 'Math.floor', 'Buffer.from', 'Buffer.byteLength', 'Buffer.alloc', 'Object.keys', 'Address.parse', 'Cell.fromBase64',
  'dex.configured', 'new Date', 'new URL', 'new Error', 'new ApiError', 'normalizeAddress']);
const PURE_METHODS = new Set(['toISOString', 'includes', 'sort', 'join', 'toString', 'slice', 'at', 'equals', 'toRawString', 'beginParse', 'subarray', 'isFile']);
/** Calls with an outcome of their own at every execution: randomness, clocks, the network, files, validation that may refuse. */
const EFFECTS = new Set(['token', 'randomUUID', 'Date.now', 'encrypt', 'validateSubscription', 'requireApplicationServerKey', 'validateApplicationServerKey', 'assessPriceObservation',
  'alertObservations.prices', 'push.send', 'this.push.send', 'reply.setCookie', 'reply.clearCookie', 'verifyTonProof', 'process.getuid', 'expected.resolvePublicKey', 'alertAssetSchema.parse',
  'fs.openSync', 'fs.fstatSync', 'fs.lstatSync', 'fs.readSync', 'fs.closeSync', 'bytes.fill', 'priceRule']);
const NAMES_OF_DATA = new Set(['request', 'reply', 'config', 'push', 'dex', 'fs', 'process']);

export interface Source { file: string; node: TypeScript.SourceFile }
export function readSource(path: string): Source {
  return { file: basename(path), node: ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS) };
}
const where = (node: Node) => { const file = node.getSourceFile(), at = file.getLineAndCharacterOfPosition(node.getStart()); return `${basename(file.fileName)}:${at.line + 1}`; };
export const refuse = (node: Node, message: string): never => { throw new Unmodelled(`${where(node)}: ${message}: ${node.getText().replace(/\s+/g, ' ').slice(0, 120)}`); };

/** The method or function a node is in. */
export const enclosing = (node: Node): string => { for (let at: Node | undefined = node; at; at = at.parent) if (ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) return at.name?.getText() ?? ''; return ''; };

/** The statements met so far, each a definition of its own in the generated file, named after the method that sends it. */
export class Statements {
  readonly found: { name: string; where: string; sql: string; parsed: Statement }[] = [];
  constructor(readonly schema: Schema) {}
  add(sql: string, node: Node): { name: string; parsed: Statement } {
    const known = this.found.find(item => item.sql === sql); if (known) return known;
    let parsed: Statement; try { parsed = parseStatement(sql, this.schema); } catch (error) { return refuse(node, error instanceof Error ? error.message : String(error)); }
    const from = `sql_${enclosing(node) || basename(node.getSourceFile().fileName, '.ts')}_`, item = { name: `${from}${this.found.filter(item => item.name.startsWith(from)).length + 1}`, where: where(node), sql, parsed }; this.found.push(item); return item;
  }
}

/** Refuses a callback that reaches the database, itself or through a function in `scope`: its calls would be missing from the program. */
const apart = (node: Node, scope: Scope | null, seen = new Set<Node>()): void => {
  if (seen.has(node)) return; seen.add(node);
  if (ts.isIdentifier(node)) {
    if (['store', 'db', 'sql', 'query', 'transaction', 'authenticated'].includes(node.text)) refuse(node, 'A callback that reaches the database');
    for (let at = scope; at; at = at.up) { const known = at.names.get(node.text); if (known?.t === 'sql' || known?.t === 'self') refuse(node, 'A callback that reaches the database'); if (known?.t === 'fun') apart(known.node, known.scope, seen); if (known) break; }
  }
  ts.forEachChild(node, child => apart(child, scope, seen));
};

class Undecided extends Error { constructor(readonly key: string, readonly condition: E) { super('undecided'); } }

export class Reader {
  private readonly used = new Map<string, number>();
  private out: S[] = [];
  /** The store methods this program calls, for the coverage check. */
  readonly methods = new Set<string>();
  authenticated: 'read' | 'write' | null = null;
  constructor(readonly statements: Statements, private readonly classes: Map<string, TypeScript.ClassDeclaration>, private readonly modules: Map<string, Source>) {}

  private name(base: string): string { const seen = this.used.get(base) ?? 0; this.used.set(base, seen + 1); return seen ? `${base}_${seen + 1}` : base; }
  private inside<T>(work: () => T): { value: T; out: S[] } { const saved = this.out; this.out = []; try { const value = work(); return { value, out: this.out }; } finally { this.out = saved; } }
  private bind(x: string, e: E): E { this.out.push({ k: 'let', x, e }); return variable(x); }

  toE(value: Val, node: Node): E {
    if (value.t === 'e') return value.e;
    if (value.t === 'list') return listOf(value.items.map(item => this.toE(item, node)));
    if (value.t === 'obj') return [...value.fields].reduce<E>((o, [f, item]) => ({ k: 'put', o, f, e: this.toE(item, node) }), { k: 'nil' });
    return refuse(node, 'A database handle or function used as data');
  }
  private look(scope: Scope | null, name: string): Val | null {
    for (let at = scope; at; at = at.up) {
      const known = at.names.get(name); if (known) return known;
      const lazy = at.lazy?.get(name);
      // A constant of an enclosing function, read where it is first used. It must be a plain expression.
      if (lazy) { const { value, out } = this.inside(() => this.val(lazy, at, null)); if (out.length) refuse(lazy, 'An enclosing constant with an effect'); at.names.set(name, value); return value; }
    }
    return null;
  }
  /** A module-level constant with a literal value, in this file or where it is imported from. */
  private constant(node: Node, name: string): Val | null {
    const file = node.getSourceFile();
    for (const statement of file.statements) {
      if (ts.isVariableStatement(statement)) for (const item of statement.declarationList.declarations)
        if (ts.isIdentifier(item.name) && item.name.text === name && item.initializer) {
          let value = item.initializer; while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
          if (ts.isCallExpression(value) && value.expression.getText() === 'Object.freeze') value = value.arguments[0]!;
          if (ts.isArrowFunction(value)) return { t: 'fun', node: value, scope: { names: new Map(), up: null }, self: null };
          const { value: found, out } = this.inside(() => this.val(value, { names: new Map(), up: null }, null)); if (out.length) return refuse(node, 'A module constant with an effect');
          return found;
        }
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith('.')) {
        const named = statement.importClause?.namedBindings;
        if (named && ts.isNamedImports(named) && named.elements.some(element => element.name.text === name)) {
          const path = join(dirname(file.fileName), statement.moduleSpecifier.text.replace(/\.js$/, '.ts')), source = this.modules.get(path) ?? readSource(path);
          this.modules.set(path, source); return this.constant(source.node.statements[0]!, name);
        }
      }
    }
    return null;
  }

  private e(node: TypeScript.Expression, scope: Scope, self: string | null): E { return this.toE(this.val(node, scope, self), node); }
  /** Evaluates `work` only when `condition` holds, as `&&`, `||`, `??` and `?:` do. */
  private choice(node: Node, condition: E, yes: () => E, no: () => E, plain: (a: E, b: E) => E): E {
    const known = falsy(condition); if (known !== null) return known ? no() : yes();
    const a = this.inside(yes), b = this.inside(no);
    if (!a.out.length && !b.out.length) return plain(a.value, b.value);
    const x = this.name('t');
    this.out.push({ k: 'ite', c: condition, a: [...a.out, { k: 'let', x, e: a.value }], b: [...b.out, { k: 'let', x, e: b.value }] });
    return variable(x);
  }

  private val(node: TypeScript.Expression, scope: Scope, self: string | null): Val {
    const of = (e: E): Val => ({ t: 'e', e }), sub = (child: TypeScript.Expression) => this.e(child, scope, self);
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)) return this.val(node.expression, scope, self);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return of(lit(node.text));
    if (ts.isNumericLiteral(node)) return of(lit(Number(node.text.replaceAll('_', ''))));
    if (ts.isBigIntLiteral(node)) return of(lit(Number(BigInt(node.text.replace(/n$/, '')))));
    if (node.kind === ts.SyntaxKind.TrueKeyword) return of(lit(true));
    if (node.kind === ts.SyntaxKind.FalseKeyword) return of(lit(false));
    if (node.kind === ts.SyntaxKind.NullKeyword) return of(lit(null));
    if (node.kind === ts.SyntaxKind.ThisKeyword) return self ? { t: 'self', of: self } : refuse(node, 'this outside a class');
    if (ts.isIdentifier(node)) {
      if (node.text === 'undefined') return of(lit(undefined));
      return this.look(scope, node.text) ?? this.constant(node, node.text) ?? refuse(node, 'Unknown name');
    }
    if (ts.isTemplateExpression(node)) return of(node.templateSpans.reduce<E>((all, span) => {
      const with_ = op('cat', all, sub(span.expression)); return span.literal.text ? op('cat', with_, lit(span.literal.text)) : with_;
    }, lit(node.head.text)));
    if (ts.isArrayLiteralExpression(node)) {
      const items: Val[] = [];
      for (const element of node.elements) {
        if (!ts.isSpreadElement(element)) { items.push(this.val(element, scope, self)); continue; }
        const spread = this.val(element.expression, scope, self); if (spread.t !== 'list') return refuse(element, 'Spread of an unknown list'); items.push(...spread.items);
      }
      return { t: 'list', items };
    }
    if (ts.isObjectLiteralExpression(node)) {
      let value: Val = { t: 'obj', fields: new Map() };
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.val(property.expression, scope, self);
          value = value.t === 'obj' && spread.t === 'obj' ? { t: 'obj', fields: new Map([...value.fields, ...spread.fields]) } : of(op('merge', this.toE(value, node), this.toE(spread, node)));
          continue;
        }
        const f = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : refuse(property, 'Unmodelled property');
        const item = ts.isPropertyAssignment(property) ? this.val(property.initializer, scope, self)
          : ts.isShorthandPropertyAssignment(property) ? this.look(scope, f) ?? this.constant(property, f) ?? refuse(property, 'Unknown name') : refuse(property, 'Unmodelled property');
        if (value.t === 'obj') { value.fields.delete(f); value.fields.set(f, item); } else value = of({ k: 'put', o: this.toE(value, node), f, e: this.toE(item, property) });
      }
      return value;
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return { t: 'fun', node, scope, self };
    if (ts.isPropertyAccessExpression(node)) {
      const base = this.val(node.expression, scope, self), f = node.name.text;
      if (base.t === 'self') {
        if (f === 'db' && base.of === 'Store') return { t: 'sql', tx: false };
        if (f === 'store' && base.of === 'Worker') return { t: 'self', of: 'Store' };
        if (f === 'config' || f === 'push') return of(variable(f));
        return refuse(node, `Unmodelled member of ${base.of}`);
      }
      if (base.t === 'obj') return base.fields.get(f) ?? of(lit(undefined));
      if (base.t === 'list' && f === 'length') return of(lit(base.items.length));
      return of(field(this.toE(base, node), f));
    }
    if (ts.isElementAccessExpression(node)) {
      const base = this.val(node.expression, scope, self), index = sub(node.argumentExpression);
      if (index.k === 'lit' && typeof index.value === 'string') return base.t === 'obj' ? base.fields.get(index.value) ?? of(lit(undefined)) : of(field(this.toE(base, node), index.value));
      if (index.k === 'lit' && typeof index.value === 'number' && base.t === 'list') return base.items[index.value] ?? of(lit(undefined));
      return of(op('at', this.toE(base, node), index));
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const inner = this.val(node.operand, scope, self);
      if (node.operator === ts.SyntaxKind.ExclamationToken) { if (inner.t === 'sql' || inner.t === 'self' || inner.t === 'fun') return of(lit(false)); const e = this.toE(inner, node), known = falsy(e); return of(known === null ? op('not', e) : lit(known)); }
      if (node.operator === ts.SyntaxKind.MinusToken) return of(op('sub', lit(0), this.toE(inner, node)));
      return refuse(node, 'Unmodelled operator');
    }
    if (ts.isTypeOfExpression(node)) return of(fn('typeof', sub(node.expression)));
    if (ts.isConditionalExpression(node)) {
      const condition = this.val(node.condition, scope, self);
      if (condition.t !== 'e') return this.val(condition.t === 'obj' || condition.t === 'list' || condition.t === 'sql' || condition.t === 'self' || condition.t === 'fun' ? node.whenTrue : node.whenFalse, scope, self);
      const known = falsy(condition.e); if (known !== null) return this.val(known ? node.whenFalse : node.whenTrue, scope, self);
      return of(this.choice(node, condition.e, () => sub(node.whenTrue), () => sub(node.whenFalse), (a, b) => op('cond', condition.e, a, b)));
    }
    if (ts.isBinaryExpression(node)) return of(this.binary(node, scope, self));
    if (ts.isRegularExpressionLiteral(node)) return refuse(node, 'A regular expression used as data');
    if (ts.isNewExpression(node)) {
      const name = `new ${node.expression.getText()}`; if (!PURE.has(name)) return refuse(node, 'Unmodelled constructor');
      const given = (node.arguments ?? []).map(sub);
      if (name === 'new ApiError') return of([['name', lit('ApiError')], ['statusCode', given[0]!], ['code', given[1]!], ['message', given[2]!]].reduce<E>((o, [f, e]) => ({ k: 'put', o, f: f as string, e: e as E }), { k: 'nil' }));
      if (name === 'new Error') return of({ k: 'put', o: { k: 'put', o: { k: 'nil' }, f: 'name', e: lit('Error') }, f: 'message', e: given[0] ?? lit('') });
      return of(fn(name, ...given));
    }
    if (ts.isCallExpression(node)) return this.callee(node, scope, self);
    return refuse(node, 'Unmodelled expression');
  }

  private binary(node: TypeScript.BinaryExpression, scope: Scope, self: string | null): E {
    const K = ts.SyntaxKind, kind = node.operatorToken.kind, left = () => this.e(node.left, scope, self), right = () => this.e(node.right, scope, self);
    if (kind === K.AmpersandAmpersandToken) { const a = left(); return this.choice(node, a, right, () => a, (yes) => op('and', a, yes)); }
    if (kind === K.BarBarToken) { const a = left(); return this.choice(node, a, () => a, right, (_yes, no) => op('or', a, no)); }
    if (kind === K.QuestionQuestionToken) {
      const a = left(); if (a.k === 'lit') return a.value === undefined || a.value === null ? right() : a;
      if (a.k === 'put' || a.k === 'nil') return a;
      const missing = op('or', op('eq', a, lit(undefined)), op('eq', a, lit(null))), b = this.inside(right);
      if (!b.out.length) return op('nullish', a, b.value);
      const x = this.name('t'); this.out.push({ k: 'ite', c: missing, a: [...b.out, { k: 'let', x, e: b.value }], b: [{ k: 'let', x, e: a }] }); return variable(x);
    }
    if (kind === K.EqualsToken || kind === K.PlusEqualsToken) {
      if (!ts.isIdentifier(node.left)) return refuse(node, 'Unmodelled assignment');
      const target = this.look(scope, node.left.text); if (target?.t !== 'e' || target.e.k !== 'v') return refuse(node, 'Assignment to something other than a let variable');
      const value = right(); return this.bind(target.e.x, kind === K.EqualsToken ? value : op('add', target.e, value));
    }
    if (kind === K.InstanceOfKeyword) return fn(`instanceof ${node.right.getText()}`, left());
    const a = left(), b = right();
    switch (kind) {
      case K.EqualsEqualsEqualsToken: return op('eq', a, b);
      case K.ExclamationEqualsEqualsToken: return op('not', op('eq', a, b));
      case K.LessThanToken: return op('lt', a, b);
      case K.GreaterThanToken: return op('lt', b, a);
      case K.LessThanEqualsToken: return op('or', op('lt', a, b), op('eq', a, b));
      case K.GreaterThanEqualsToken: return op('or', op('lt', b, a), op('eq', a, b));
      case K.PlusToken: return op('add', a, b);
      case K.MinusToken: return op('sub', a, b);
      case K.AsteriskToken: return op('mul', a, b);
      case K.SlashToken: return fn('/', a, b);
      case K.AmpersandToken: return fn('&', a, b);
      case K.BarToken: return fn('|', a, b);
      default: return refuse(node, 'Unmodelled operator');
    }
  }

  private effect(f: string, ...of: E[]): Val { const x = this.name('r'); this.out.push({ k: 'ext', x, f, a: listOf(of) }); return { t: 'e', e: variable(x) }; }
  /** An argument of a library call: a function argument may not reach the database. */
  private given(node: TypeScript.Expression, scope: Scope, self: string | null): E {
    const value = this.val(node, scope, self), closed = (item: Val): E => {
      if (item.t === 'fun') { apart(item.node, item.scope); return lit('<function>'); }
      if (item.t === 'obj') return [...item.fields].reduce<E>((o, [f, entry]) => ({ k: 'put', o, f, e: closed(entry) }), { k: 'nil' });
      if (item.t === 'list') return listOf(item.items.map(closed));
      return this.toE(item, node);
    };
    return closed(value);
  }

  private callee(node: TypeScript.CallExpression, scope: Scope, self: string | null): Val {
    const target = node.expression, args = [...node.arguments], name = target.getText().replace(/\s+/g, '').replaceAll('?.', '.').replaceAll('!', '');
    const pure = (f: string, ...before: E[]): Val => ({ t: 'e', e: fn(f, ...before, ...args.map(arg => this.given(arg, scope, self))) });
    if (ts.isIdentifier(target)) {
      if (target.text === 'authenticated') return this.authenticate(node, scope, self);
      const local = this.look(scope, target.text);
      if (local?.t === 'fun') return this.follow(local.node, args, scope, self, local.scope, local.self, target.text);
      if (PURE.has(name)) return pure(name);
      if (EFFECTS.has(name)) return this.effect(name, ...args.map(arg => this.given(arg, scope, self)));
      const constant = this.constant(target, target.text);
      if (constant?.t === 'fun') return this.follow(constant.node, args, scope, self, constant.scope, null, target.text);
      return refuse(node, 'Unmodelled call');
    }
    if (!ts.isPropertyAccessExpression(target)) return refuse(node, 'Unmodelled call');
    const method = target.name.text;
    if (method === 'parse' && /^(z\.|uuidParams|preferencesSchema|proofSchema|subscriptionSchema|walletSchema|alertAssetSchema)/.test(name)) return this.effect('parse', ...args.map(arg => this.given(arg, scope, self)));
    // A schema is only ever given to parse(), which returns an input value or throws.
    if (/^z\./.test(name)) { apart(node, scope); return { t: 'e', e: lit('<schema>') }; }
    if (method === 'test' && ts.isRegularExpressionLiteral(target.expression)) return pure(`${target.expression.text} test`);
    if (method === 'decode' && ts.isNewExpression(target.expression)) return this.effect(target.expression.expression.getText() + '.decode', ...args.map(arg => this.given(arg, scope, self)));
    if (/^reply\.code\(\d+\)\.send$/.test(name)) return this.effect('reply.send', ...args.map(arg => this.given(arg, scope, self)));
    if (EFFECTS.has(name)) return this.effect(name, ...args.map(arg => this.given(arg, scope, self)));
    if (PURE.has(name)) return pure(name);
    const base = this.val(target.expression, scope, self);
    if (base.t === 'self') {
      const found = this.classes.get(base.of)?.members.find((member): member is TypeScript.MethodDeclaration => ts.isMethodDeclaration(member) && member.name.getText() === method && Boolean(member.body));
      if (!found) return refuse(node, `Unknown method of ${base.of}`);
      if (base.of === 'Store') this.methods.add(method);
      return this.follow(found, args, scope, self, { names: new Map(), up: null }, base.of, method);
    }
    if (base.t === 'sql') {
      if (!base.tx && this.inTransaction) return refuse(node, 'A pool statement inside a transaction');
      if (method === 'query') return this.query(node, base.tx, scope, self);
      if (method === 'transaction' && !base.tx) return this.transaction(args[0]!, scope, self);
      return refuse(node, 'Unmodelled database call');
    }
    if (method === 'every' && base.t === 'list' && args[0] && ts.isArrowFunction(args[0]))
      return { t: 'e', e: base.items.map(item => { const { value, out } = this.inside(() => this.e((args[0] as TypeScript.ArrowFunction).body as TypeScript.Expression, this.parameters(args[0] as FunctionNode, [item], scope), self)); if (out.length) refuse(node, 'An effect in every()'); return value; }).reduce((a, b) => op('and', a, b)) };
    const receiver = this.toE(base, node);
    if (method === 'map') {
      const lambda = args[0]!;
      if (ts.isIdentifier(lambda) && PURE.has(lambda.text)) { const x = this.name('item'); return { t: 'e', e: { k: 'map', e: receiver, x, b: fn(lambda.text, variable(x)) } }; }
      if (!ts.isArrowFunction(lambda) || ts.isBlock(lambda.body)) return refuse(node, 'Unmodelled map');
      const x = this.name(lambda.parameters[0]!.name.getText()), inner = this.parameters(lambda, [{ t: 'e', e: variable(x) }], scope);
      const { value, out } = this.inside(() => this.e(lambda.body as TypeScript.Expression, inner, self));
      if (!out.length) return { t: 'e', e: { k: 'map', e: receiver, x, b: value } };
      // Each element is turned into an answer by effects of its own; what they are given is the list and the settings.
      if (out.some(item => item.k !== 'ext')) return refuse(node, 'A map that reaches the database');
      return this.effect('map', receiver, variable('config'));
    }
    if (PURE_METHODS.has(method) || method === 'some') return pure(`.${method}`, receiver);
    return refuse(node, 'Unmodelled call');
  }

  private parameters(node: FunctionNode, given: Val[], up: Scope): Scope {
    const scope: Scope = { names: new Map(), up };
    node.parameters.forEach((parameter, index) => {
      if (parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return refuse(parameter, 'Unmodelled parameter');
      const value = given[index];
      if (value) scope.names.set(parameter.name.text, value);
      else scope.names.set(parameter.name.text, parameter.initializer ? this.val(parameter.initializer, scope, 'Store') : { t: 'e', e: lit(undefined) });
    });
    return scope;
  }
  /** Reads a call of the service's own code as if its body stood here, its parameters replaced by the arguments. */
  private follow(node: FunctionNode, args: TypeScript.Expression[], scope: Scope, self: string | null, up: Scope, inner: string | null, label: string): Val {
    const simple = (e: E): boolean => e.k === 'v' || e.k === 'lit' || e.k === 'fld' && simple(e.e) || e.k === 'nil' || e.k === 'put' && simple(e.o) && simple(e.e);
    const given = args.map((arg, index) => {
      const value = this.val(arg, scope, self); if (value.t !== 'e' || simple(value.e)) return value;
      return { t: 'e' as const, e: this.bind(this.name(node.parameters[index]?.name.getText() ?? label), value.e) };
    });
    if (this.depth > 12) return refuse(node, 'Recursive call'); this.depth++;
    try {
      const names = this.parameters(node, given, up);
      if (!ts.isBlock(node.body!)) return this.val(node.body as TypeScript.Expression, names, inner);
      const { out } = this.inside(() => this.block((node.body as TypeScript.Block).statements, names, inner)), x = this.name(label);
      this.out.push({ k: 'call', x, b: out }); return { t: 'e', e: variable(x) };
    } finally { this.depth--; }
  }
  private depth = 0;
  private inTransaction = false;
  private transaction(argument: TypeScript.Expression, scope: Scope, self: string | null): Val {
    const body = this.val(argument, scope, self); if (body.t !== 'fun') return refuse(argument, 'Unmodelled transaction');
    const names = this.parameters(body.node, [{ t: 'sql', tx: true }], body.scope), x = this.name('committed');
    this.inTransaction = true;
    const { out } = this.inside(() => { if (ts.isBlock(body.node.body!)) this.block(body.node.body.statements, names, body.self); else this.out.push({ k: 'ret', e: this.e(body.node.body as TypeScript.Expression, names, body.self) }); });
    this.inTransaction = false; this.out.push({ k: 'txn', x, b: out }); return { t: 'e', e: variable(x) };
  }

  /** The text of a statement under `known` answers to the conditions inside its template. */
  private sqlText(node: TypeScript.Expression, scope: Scope, self: string | null, known: Map<string, boolean>): string {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => this.sqlText(span.expression, scope, self, known) + span.literal.text).join('');
    if (ts.isConditionalExpression(node)) return this.sqlText(this.decide(node.condition, scope, self, known) ? node.whenTrue : node.whenFalse, scope, self, known);
    if (ts.isIdentifier(node)) {
      for (let at: Scope | null = scope; at; at = at.up) { const text_ = at.lazy?.get(node.text); if (text_) return this.sqlText(text_, at, self, known); }
      const value = this.look(scope, node.text); if (value?.t === 'e' && value.e.k === 'lit' && typeof value.e.value === 'string') return value.e.value;
    }
    return refuse(node, 'SQL text built from something other than constants');
  }
  private decide(node: TypeScript.Expression, scope: Scope, self: string | null, known: Map<string, boolean>): boolean {
    const value = this.val(node, scope, self); if (value.t !== 'e') return true;
    const fixed = falsy(value.e); if (fixed !== null) return !fixed;
    const key = showE(value.e), answer = known.get(key); if (answer === undefined) throw new Undecided(key, value.e); return answer;
  }
  private sqlArguments(node: TypeScript.Expression, scope: Scope, self: string | null, known: Map<string, boolean>): E[] {
    if (ts.isConditionalExpression(node)) return this.sqlArguments(this.decide(node.condition, scope, self, known) ? node.whenTrue : node.whenFalse, scope, self, known);
    const value = this.val(node, scope, self); if (value.t !== 'list') return refuse(node, 'Unmodelled statement parameters');
    return value.items.map(item => this.toE(item, node));
  }
  private query(node: TypeScript.CallExpression, tx: boolean, scope: Scope, self: string | null): Val {
    const x = this.name('q'), variants = (known: Map<string, boolean>): S[] => {
      try {
        const { value, out } = this.inside((): S => {
          const args = node.arguments[1] ? this.sqlArguments(node.arguments[1], scope, self, known) : [], { name, parsed } = this.statements.add(this.sqlText(node.arguments[0]!, scope, self, known), node);
          // Without RETURNING there are no rows, where the model has an empty one for each row it wrote.
          let user: Node = node.parent; while (ts.isAwaitExpression(user) || ts.isParenthesizedExpression(user)) user = user.parent;
          if (!parsed.rows && !ts.isExpressionStatement(user)) refuse(node, 'The answer of a statement that gives no rows is used');
          if (parsed.parameters !== args.length) refuse(node, `The statement has ${parsed.parameters} parameters and is given ${args.length}`);
          return { k: 'sql', x, tx, q: name, a: args };
        });
        return [...out, value];
      } catch (error) {
        if (!(error instanceof Undecided)) throw error;
        return [{ k: 'ite', c: error.condition, a: variants(new Map([...known, [error.key, true]])), b: variants(new Map([...known, [error.key, false]])) }];
      }
    };
    this.out.push(...variants(new Map())); return { t: 'e', e: variable(x) };
  }

  /** `authenticated(request, write)` must be the first thing a handler does; the program after it starts from `session`. */
  private authenticate(node: TypeScript.CallExpression, scope: Scope, self: string | null): Val {
    const [request, write] = node.arguments;
    if (this.out.length || this.authenticated || this.depth || request?.getText() !== 'request' || (write && write.kind !== ts.SyntaxKind.TrueKeyword)) return refuse(node, 'authenticated must be the first call of a handler');
    this.authenticated = write ? 'write' : 'read'; this.used.set('session', 1); void scope; void self; return { t: 'e', e: variable('session') };
  }

  block(statements: readonly TypeScript.Statement[], up: Scope, self: string | null): void {
    const scope: Scope = { names: new Map(), up, lazy: new Map() };
    for (const statement of statements) this.statement(statement, scope, self);
  }
  private branch(node: TypeScript.Statement, scope: Scope, self: string | null): S[] { return this.inside(() => this.block(ts.isBlock(node) ? node.statements : [node], scope, self)).out; }
  private statement(node: TypeScript.Statement, scope: Scope, self: string | null): void {
    if (ts.isVariableStatement(node)) { const constant = Boolean(node.declarationList.flags & ts.NodeFlags.Const); for (const item of node.declarationList.declarations) this.declare(item, constant, scope, self); return; }
    if (ts.isExpressionStatement(node)) { this.val(node.expression, scope, self); return; }
    if (ts.isReturnStatement(node)) { const e = node.expression ? this.e(node.expression, scope, self) : lit(undefined); this.out.push({ k: 'ret', e }); return; }
    if (ts.isThrowStatement(node)) { this.out.push({ k: 'throw', e: this.e(node.expression, scope, self) }); return; }
    if (ts.isIfStatement(node)) {
      const condition = this.val(node.expression, scope, self), e = condition.t === 'e' ? condition.e : lit(true), known = falsy(e);
      if (known !== null) { const taken = known ? node.elseStatement : node.thenStatement; if (taken) this.out.push(...this.branch(taken, scope, self)); return; }
      this.out.push({ k: 'ite', c: e, a: this.branch(node.thenStatement, scope, self), b: node.elseStatement ? this.branch(node.elseStatement, scope, self) : [] }); return;
    }
    if (ts.isForOfStatement(node)) {
      const list = this.e(node.expression, scope, self), declaration = ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations[0]! : refuse(node, 'Unmodelled loop');
      if (!ts.isIdentifier(declaration.name)) return refuse(node, 'Unmodelled loop variable');
      const x = this.name(declaration.name.text), inner: Scope = { names: new Map([[declaration.name.text, { t: 'e', e: variable(x) }]]), up: scope };
      this.out.push({ k: 'each', x, e: list, b: this.branch(node.statement, inner, self) }); return;
    }
    if (ts.isWhileStatement(node)) { const c = this.inside(() => this.e(node.expression, scope, self)); if (c.out.length) refuse(node, 'An effect in a loop condition'); this.out.push({ k: 'loop', c: c.value, b: this.branch(node.statement, scope, self) }); return; }
    if (ts.isBreakStatement(node) && !node.label) { this.out.push({ k: 'brk' }); return; }
    if (ts.isTryStatement(node)) {
      let body = this.branch(node.tryBlock, scope, self);
      if (node.catchClause) {
        const declared = node.catchClause.variableDeclaration, x = this.name('error'), inner: Scope = { names: new Map(), up: scope };
        if (declared) inner.names.set(declared.name.getText(), { t: 'e', e: variable(x) });
        body = [{ k: 'attempt', b: body, x, h: this.branch(node.catchClause.block, inner, self) }];
      }
      if (node.finallyBlock) this.out.push({ k: 'fin', b: body, f: this.branch(node.finallyBlock, scope, self) }); else this.out.push(...body);
      return;
    }
    if (ts.isBlock(node)) { this.block(node.statements, scope, self); return; }
    refuse(node, 'Unmodelled statement');
  }
  private declare(node: TypeScript.VariableDeclaration, constant: boolean, scope: Scope, self: string | null): void {
    if (ts.isObjectBindingPattern(node.name)) {
      const value = this.val(node.initializer!, scope, self), whole: Val = value.t === 'e' && value.e.k !== 'v' ? { t: 'e', e: this.bind(this.name('o'), value.e) } : value, taken: string[] = [];
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name) || element.initializer) return refuse(element, 'Unmodelled pattern');
        const f = element.propertyName?.getText() ?? element.name.text, x = this.name(element.name.text);
        if (element.dotDotDotToken) this.bind(x, fn('without', this.toE(whole, node), ...taken.map(lit)));
        else { taken.push(f); this.bind(x, whole.t === 'obj' ? this.toE(whole.fields.get(f) ?? { t: 'e', e: lit(undefined) }, node) : field(this.toE(whole, node), f)); }
        scope.names.set(element.name.text, { t: 'e', e: variable(x) });
      }
      return;
    }
    if (!ts.isIdentifier(node.name)) return refuse(node, 'Unmodelled pattern');
    const name = node.name.text;
    // Text a statement is composed of keeps its conditions, so that each variant of the statement is read.
    if (constant && node.initializer && ts.isConditionalExpression(node.initializer) && [node.initializer.whenTrue, node.initializer.whenFalse].every(arm => ts.isStringLiteral(arm))) scope.lazy!.set(name, node.initializer);
    const value: Val = node.initializer ? this.val(node.initializer, scope, self) : { t: 'e', e: lit(undefined) };
    if (value.t !== 'e') { if (!constant) refuse(node, 'A let variable holding a function or literal'); scope.names.set(name, value); return; }
    if (constant && (value.e.k === 'lit' || value.e.k === 'v')) { scope.names.set(name, value); return; }
    const x = this.name(name); this.bind(x, value.e); scope.names.set(name, { t: 'e', e: variable(x) });
  }

  /** Reads `node` as a program whose parameters `free` stay variables. */
  program(node: FunctionNode, self: string | null, free: Record<string, Val>, up: Scope): S[] {
    for (const name of [...Object.keys(free), ...NAMES_OF_DATA]) this.used.set(name, 1);
    const scope: Scope = { names: new Map(Object.entries(free)), up };
    return this.inside(() => { if (ts.isBlock(node.body!)) this.block(node.body.statements, scope, self); else this.out.push({ k: 'ret', e: this.e(node.body as TypeScript.Expression, scope, self) }); }).out;
  }
}
export const data = (names: string[]): Record<string, Val> => Object.fromEntries(names.map(name => [name, { t: 'e', e: variable(name) }]));
export type { Scope, Val, FunctionNode };

export function showE(e: E): string {
  switch (e.k) {
    case 'v': return `(.v ${text(e.x)})`;
    case 'lit': return `(.lit ${e.lean})`;
    case 'nil': return '(.lit .nil)';
    case 'fld': return `(.fld ${showE(e.e)} ${text(e.f)})`;
    case 'put': return `(.put ${showE(e.o)} ${text(e.f)} ${showE(e.e)})`;
    case 'fn': return `(.fn ${text(e.f)} ${showE(e.a)})`;
    case 'map': return `(.map ${showE(e.e)} ${text(e.x)} ${showE(e.b)})`;
    case 'op': return `(.${e.op} ${e.of.map(showE).join(' ')})`;
  }
}
export function showS(items: S[], indent = 1): string {
  const pad = '\n' + ' '.repeat(indent), block = (inner: S[]) => showS(inner, indent + 2);
  return items.reduceRight((rest, item) => {
    switch (item.k) {
      case 'let': return `${pad}(.let_ ${text(item.x)} ${showE(item.e)}${rest})`;
      case 'ext': return `${pad}(.ext ${text(item.x)} ${text(item.f)} ${showE(item.a)}${rest})`;
      case 'sql': return `${pad}(.sql ${text(item.x)} ${item.tx} ${item.q} [${item.a.map(showE).join(', ')}]${rest})`;
      case 'call': case 'txn': return `${pad}(.${item.k} ${text(item.x)}${block(item.b)}${rest})`;
      case 'ite': return `${pad}(.ite ${showE(item.c)}${block(item.a)}${block(item.b)}${rest})`;
      case 'each': return `${pad}(.each ${text(item.x)} ${showE(item.e)}${block(item.b)}${rest})`;
      case 'loop': return `${pad}(.loop ${showE(item.c)}${block(item.b)}${rest})`;
      case 'attempt': return `${pad}(.attempt${block(item.b)} ${text(item.x)}${block(item.h)}${rest})`;
      case 'fin': return `${pad}(.fin${block(item.b)}${block(item.f)}${rest})`;
      case 'brk': return `${pad}.brk`;
      case 'ret': return `${pad}(.ret ${showE(item.e)})`;
      case 'throw': return `${pad}(.throw ${showE(item.e)})`;
    }
  }, `${pad}.nil`);
}
