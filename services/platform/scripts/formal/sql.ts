/** A strict parser for the PostgreSQL the platform service uses. It turns the migration into a table description and
 * each statement into a term of formal/Sql.lean, and refuses everything it has no meaning for. */

export class Unmodelled extends Error {}
const refuse = (message: string): never => { throw new Unmodelled(message); };
/** A Lean string literal. */
export const text = (value: string): string => `"${value.replace(/["\\]|[^\x20-\x7e]/g, char => char === '"' || char === '\\' ? `\\${char}` : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
const list = (items: string[]) => `[${items.join(', ')}]`;
const pair = (name: string, value: string) => `(${text(name)}, ${value})`;

type Token = { kind: 'word' | 'string' | 'number' | 'parameter' | 'symbol' | 'end'; value: string };
function tokens(sql: string): Token[] {
  const found: Token[] = [], pattern = /\s+|([A-Za-z_][A-Za-z0-9_]*)|"([^"]+)"|'((?:[^']|'')*)'|(\d+)|\$(\d+)|(->>|->|::|<>|<=|>=|[(),.*=<>+\-~;])/gy;
  while (pattern.lastIndex < sql.length) {
    const at = pattern.lastIndex, match = pattern.exec(sql);
    if (!match) return refuse(`Unknown SQL text at ${JSON.stringify(sql.slice(at, at + 30))}`);
    if (match[1] !== undefined) found.push({ kind: 'word', value: match[1].toLowerCase() });
    else if (match[2] !== undefined) found.push({ kind: 'word', value: match[2] });
    else if (match[3] !== undefined) found.push({ kind: 'string', value: match[3].replaceAll("''", "'") });
    else if (match[4] !== undefined) found.push({ kind: 'number', value: match[4] });
    else if (match[5] !== undefined) found.push({ kind: 'parameter', value: match[5] });
    else if (match[6] !== undefined) found.push({ kind: 'symbol', value: match[6] });
  }
  return [...found, { kind: 'end', value: '' }];
}

type X = { k: 'col'; alias: string; name: string } | { k: 'row'; alias: string } | { k: 'par'; index: number }
  | { k: 'lit'; lean: string } | { k: 'node'; op: string; of: X[] } | { k: 'fn'; name: string; of: X[] } | { k: 'agg'; name: string; of: X };
type Typed = { x: X; type: string | null };
type Column = { name: string; type: string; fallback: X | null };
export interface Table { name: string; columns: Column[]; keys: string[][]; follows: [table: string, column: string, key: string][] }
export type Schema = Map<string, Table>;
/** `qualified` rows are found only by their name: the table's own name and EXCLUDED in ON CONFLICT DO UPDATE. */
type Scope = { alias: string; table: Table; qualified?: string }[];

const TYPES = ['text', 'uuid', 'timestamptz', 'jsonb', 'boolean', 'numeric', 'integer', 'int', 'bigint'];
const TYPE_NAMES: Record<string, string> = { int: 'integer', bigint: 'integer' };
const INTERVALS: Record<string, number> = { microsecond: 1, second: 1_000_000, minute: 60_000_000, day: 86_400_000_000 };
/** Functions with the type of their result; `null` takes the type of the first argument. */
const FUNCTIONS: Record<string, string | null> = { now: 'timestamptz', clock_timestamp: 'timestamptz', date_trunc: 'timestamptz',
  coalesce: null, greatest: null, least: null, hashtextextended: 'integer', to_char: 'text', to_jsonb: 'jsonb', floor: 'numeric' };
const AGGREGATES: Record<string, string | null> = { count: 'bigint', min: null };

class Parser {
  private position = 0;
  private readonly all: Token[];
  readonly parameters = new Map<number, string>();
  readonly tables = new Set<string>();
  readonly locks: X[] = [];
  aggregate = false;
  constructor(sql: string, readonly schema: Schema) { this.all = tokens(sql); }
  peek(offset = 0): Token { return this.all[Math.min(this.position + offset, this.all.length - 1)]!; }
  is(...values: string[]): boolean {
    return values.every((value, offset) => { const token = this.peek(offset); return token.kind !== 'string' && token.kind !== 'parameter' && token.value === value; });
  }
  take(...values: string[]): boolean { if (!this.is(...values)) return false; this.position += values.length; return true; }
  need(...values: string[]): void { if (!this.take(...values)) refuse(`Expected ${values.join(' ')} but found ${JSON.stringify(this.peek().value)}`); }
  word(): string { const token = this.peek(); if (token.kind !== 'word') refuse(`Expected a name but found ${JSON.stringify(token.value)}`); this.position++; return token.value; }
  kind(kind: Token['kind']): string { const token = this.peek(); if (token.kind !== kind) refuse(`Expected a ${kind} but found ${JSON.stringify(token.value)}`); this.position++; return token.value; }
  end(): void { if (this.peek().kind !== 'end') refuse(`Unmodelled SQL after the statement: ${JSON.stringify(this.peek().value)}`); }
  table(): Table { const name = this.word(), table = this.schema.get(name) ?? refuse(`Unknown table ${name}`); this.tables.add(name); return table; }
  names(): string[] { this.need('('); const names = [this.word()]; while (this.take(',')) names.push(this.word()); this.need(')'); return names; }

  /** Gives an untyped parameter the type PostgreSQL infers from its context. */
  private settle(value: Typed, type: string | null): Typed {
    if (value.type !== null || value.x.k !== 'par') return value;
    if (type === null) return refuse(`The type of parameter $${value.x.index} is not determined here`);
    const known = this.parameters.get(value.x.index);
    if (known !== undefined && known !== type) refuse(`Parameter $${value.x.index} is used as ${known} and as ${type}`);
    this.parameters.set(value.x.index, type);
    return { x: value.x, type };
  }
  private join(a: Typed, b: Typed): [Typed, Typed] { return [this.settle(a, b.type), this.settle(b, a.type)]; }
  as(value: Typed, type: string): X {
    const settled = this.settle(value, type);
    // A quoted literal takes the column's type.
    if (settled.type === 'literal' && type !== 'text') return { k: 'fn', name: `::${type}`, of: [settled.x] };
    return settled.x;
  }

  expression(scope: Scope): Typed {
    let left = this.conjunction(scope);
    while (this.take('or')) left = { x: { k: 'node', op: 'or', of: [left.x, this.conjunction(scope).x] }, type: 'boolean' };
    return left;
  }
  private conjunction(scope: Scope): Typed {
    let left = this.negation(scope);
    while (this.take('and')) left = { x: { k: 'node', op: 'and', of: [left.x, this.negation(scope).x] }, type: 'boolean' };
    return left;
  }
  private negation(scope: Scope): Typed {
    return this.take('not') ? { x: { k: 'node', op: 'not', of: [this.negation(scope).x] }, type: 'boolean' } : this.comparison(scope);
  }
  private comparison(scope: Scope): Typed {
    if (this.is('(')) {
      const start = this.position, left = this.tuple(scope);
      if (left && this.take('<')) {
        const right = this.tuple(scope); if (!right || right.length !== 2 || left.length !== 2) return refuse('Unmodelled row comparison');
        const [a, x] = this.join(left[0]!, right[0]!), [b, y] = this.join(left[1]!, right[1]!), node = (op: string, ...of: X[]): X => ({ k: 'node', op, of });
        return { x: node('or', node('lt', a.x, x.x), node('and', node('eq', a.x, x.x), node('lt', b.x, y.x))), type: 'boolean' };
      }
      this.position = start;
    }
    const left = this.additive(scope);
    const node = (op: string, ...of: X[]): Typed => ({ x: { k: 'node', op, of }, type: 'boolean' });
    if (this.take('is', 'null')) return node('isNull', left.x);
    if (this.take('is', 'not', 'null')) return node('not', node('isNull', left.x).x);
    if (this.is('not', 'in') || this.is('in')) {
      const negated = this.take('not'); this.need('in'); this.need('(');
      let member: Typed;
      if (this.is('select')) {
        // Whether another table holds the value: arbitrary at every execution (formal/Sql.lean, `unknown`).
        this.need('select'); const column = this.word(); this.need('from'); const table = this.table(); this.need('where');
        this.column([{ alias: '', table }], '', column); this.expression([{ alias: '', table }]);
        member = { x: { k: 'fn', name: 'unknown', of: [] }, type: 'boolean' };
      } else {
        const equal = () => { const [a, b] = this.join(left, this.additive(scope)); return node('eq', a.x, this.as(b, a.type!)).x; };
        let any = equal(); while (this.take(',')) any = node('or', any, equal()).x;
        member = { x: any, type: 'boolean' };
      }
      this.need(')'); return negated ? node('not', member.x) : member;
    }
    for (const operator of ['=', '<>', '<=', '>=', '<', '>']) if (this.take(operator)) {
      const [a, b] = this.join(left, this.additive(scope));
      const x = a.type === 'literal' && b.type ? this.as(a, b.type) : a.x, y = b.type === 'literal' && a.type ? this.as(b, a.type) : b.x;
      if (operator === '=') return node('eq', x, y);
      if (operator === '<>') return node('not', node('eq', x, y).x);
      if (operator === '<') return node('lt', x, y);
      if (operator === '>') return node('lt', y, x);
      return operator === '<=' ? node('not', node('lt', y, x).x) : node('not', node('lt', x, y).x);
    }
    return left;
  }
  private tuple(scope: Scope): Typed[] | null {
    this.need('('); if (this.is('select')) return null;
    const items = [this.additive(scope)]; while (this.take(',')) items.push(this.additive(scope));
    if (items.length < 2 || !this.is(')')) return null;
    this.need(')'); return items;
  }
  private additive(scope: Scope): Typed {
    let left = this.product(scope);
    while (this.is('+') || this.is('-')) {
      const name = this.take('+') ? '+' : (this.need('-'), '-'), right = this.product(scope);
      if (left.type === null || right.type === null) return refuse('Untyped arithmetic');
      left = { x: { k: 'fn', name, of: [left.x, right.x] }, type: left.type };
    }
    return left;
  }
  private product(scope: Scope): Typed {
    let left = this.json(scope);
    while (this.take('*')) { const right = this.json(scope); left = { x: { k: 'fn', name: '*', of: [left.x, right.x] }, type: right.type }; }
    return left;
  }
  private json(scope: Scope): Typed {
    let left = this.postfix(scope);
    while (this.is('->>') || this.is('->')) {
      const name = this.take('->>') ? '->>' : (this.need('->'), '->');
      left = { x: { k: 'fn', name, of: [left.x, { k: 'lit', lean: `(.str ${text(this.kind('string'))})` }] }, type: name === '->>' ? 'text' : 'jsonb' };
    }
    return left;
  }
  private postfix(scope: Scope): Typed {
    let value = this.primary(scope);
    for (;;) {
      if (this.take('::')) {
        const type = this.type(); value = value.x.k === 'par' ? this.settle(value, type) : { x: { k: 'fn', name: `::${type}`, of: [value.x] }, type };
      } else if (this.take('at', 'time', 'zone')) value = { x: { k: 'fn', name: `at time zone ${this.kind('string')}`, of: [value.x] }, type: 'timestamptz' };
      else return value;
    }
  }
  type(): string { const type = this.word(); if (!TYPES.includes(type)) refuse(`Unknown type ${type}`); return TYPE_NAMES[type] ?? type; }
  column(scope: Scope, alias: string | null, name: string): Typed {
    const found = scope.filter(item => (alias === null ? item.qualified === undefined : (item.qualified ?? item.alias) === alias) && item.table.columns.some(column => column.name === name));
    const first = found[0]; if (!first) return refuse(`Unknown column ${alias ?? ''}.${name}`);
    if (found.length > 1) refuse(`Ambiguous column ${name}`);
    return { x: { k: 'col', alias: first.alias, name }, type: first.table.columns.find(column => column.name === name)!.type };
  }
  private primary(scope: Scope): Typed {
    const token = this.peek();
    if (token.kind === 'parameter') { this.position++; const index = Number(token.value); return { x: { k: 'par', index }, type: this.parameters.get(index) ?? null }; }
    if (token.kind === 'string') { this.position++; return { x: { k: 'lit', lean: `(.str ${text(token.value)})` }, type: 'literal' }; }
    if (token.kind === 'number') { this.position++; return { x: { k: 'lit', lean: `(.num ${token.value})` }, type: 'integer' }; }
    if (this.take('(')) { const inner = this.expression(scope); this.need(')'); return inner; }
    if (this.take('null')) return { x: { k: 'lit', lean: '.null' }, type: 'null' };
    if (this.is('true') || this.is('false')) return { x: { k: 'lit', lean: `(.bool ${this.word()})` }, type: 'boolean' };
    if (this.take('interval')) {
      const match = /^(\d+) (microsecond|second|minute|day)s?$/.exec(this.kind('string')) ?? refuse('Unknown interval');
      return { x: { k: 'lit', lean: `(.num ${Number(match[1]) * INTERVALS[match[2]!]!})` }, type: 'interval' };
    }
    if (this.take('case')) {
      this.need('when'); const condition = this.expression(scope); this.need('then'); const yes = this.additive(scope); this.need('else'); const no = this.additive(scope); this.need('end');
      const [a, b] = this.join(yes, no);
      return { x: { k: 'node', op: 'ite', of: [condition.x, a.x, b.x] }, type: a.type };
    }
    if (this.take('extract', '(', 'epoch', 'from')) { const value = this.additive(scope); this.need(')'); return { x: { k: 'fn', name: 'epoch', of: [value.x] }, type: 'numeric' }; }
    const name = this.word();
    if (this.take('.')) return this.column(scope, name, this.word());
    if (this.take('(')) {
      if (name in AGGREGATES) {
        this.aggregate = true;
        const of: Typed = this.take('*') ? { x: { k: 'lit', lean: '(.num 1)' }, type: 'integer' } : this.additive(scope);
        this.need(')'); return { x: { k: 'agg', name, of: of.x }, type: AGGREGATES[name] ?? of.type };
      }
      if (!(name in FUNCTIONS)) return refuse(`Unknown SQL function ${name}`);
      const given: Typed[] = [];
      if (!this.take(')')) { do given.push(name === 'to_jsonb' ? this.wholeRow(scope) : this.additive(scope)); while (this.take(',')); this.need(')'); }
      const type = FUNCTIONS[name] ?? given.find(item => item.type)?.type ?? null;
      return { x: { k: 'fn', name, of: given.map(item => this.settle(item, name === 'hashtextextended' ? 'text' : type).x) }, type };
    }
    return this.column(scope, null, name);
  }
  private wholeRow(scope: Scope): Typed {
    const alias = this.word(); if (!scope.some(item => item.alias === alias)) refuse(`Unknown row ${alias}`);
    return { x: { k: 'row', alias }, type: 'record' };
  }
  /** The output columns of SELECT or RETURNING. */
  outputs(scope: Scope): [string, X][] {
    const found: [string, X][] = [];
    do {
      if (this.take('*')) { for (const { alias, table } of scope) found.push(...table.columns.map(({ name }): [string, X] => [name, { k: 'col', alias, name }])); continue; }
      if (this.peek(1).value === '.' && this.peek(2).value === '*') {
        const alias = this.word(); this.need('.', '*'); const item = scope.find(entry => entry.alias === alias) ?? refuse(`Unknown row ${alias}`);
        found.push(...item.table.columns.map(({ name }): [string, X] => [name, { k: 'col', alias, name }])); continue;
      }
      const value = this.expression(scope), inner = value.x;
      const name = this.take('as') ? this.word() : inner.k === 'col' ? inner.name : inner.k === 'agg' || inner.k === 'fn' ? inner.name : '?column?';
      found.push([name, value.x]);
    } while (this.take(','));
    return found;
  }
  sets(scope: Scope, table: Table): [string, X][] {
    const found: [string, X][] = [];
    do { const name = this.word(), column = table.columns.find(item => item.name === name) ?? refuse(`Unknown column ${name}`); this.need('=');
      found.push([name, this.as(this.expression(scope), column.type)]); } while (this.take(','));
    return found;
  }

  show(x: X): string {
    if (x.k === 'col') return `(.col ${text(x.alias)} ${text(x.name)})`;
    if (x.k === 'row') return `(.row ${text(x.alias)})`;
    if (x.k === 'par') return `(.par ${x.index - 1} ${text(this.parameters.get(x.index) ?? refuse(`Untyped parameter $${x.index}`))})`;
    if (x.k === 'lit') return `(.lit ${x.lean})`;
    if (x.k === 'agg') return `(.agg ${text(x.name)} ${this.show(x.of)})`;
    if (x.k === 'node') return `(.${x.op} ${x.of.map(item => this.show(item)).join(' ')})`;
    return `(.fn ${text(x.name)} ${x.of.reduceRight((rest, item) => `(.cons ${this.show(item)} ${rest})`, '.nil')})`;
  }
}

/** `rows` says whether it gives any. */
export interface Statement { lean: string; rows: boolean; parameters: number; tables: string[]; kind: 'select' | 'none' | 'insert' | 'update' | 'delete' }
const TRUE = '(.lit (.bool true))';

function insert(parser: Parser): string {
  const table = parser.table(), names = parser.names(), values = new Map<string, X>();
  const column = (name: string) => table.columns.find(item => item.name === name) ?? refuse(`Unknown column ${name}`);
  let end = ')';
  if (parser.take('select')) end = 'from'; else { parser.need('values'); parser.need('('); }
  names.forEach((name, index) => { if (index) parser.need(','); values.set(name, parser.as(parser.expression([]), column(name).type)); });
  parser.need(end);
  // `SELECT ... FROM x` where x is the one-row lock query of the WITH clause.
  if (end === 'from' && !(parser.locks.length && parser.word() === 'job_identity')) refuse('Unmodelled INSERT ... SELECT');
  let keys: string[][] = [], sets: [string, X][] | null = null;
  if (parser.take('on', 'conflict')) {
    keys = table.keys;
    if (parser.is('(')) {
      const target = parser.names(); keys = [target];
      if (!table.keys.some(key => [...key].sort().join() === [...target].sort().join())) refuse(`No unique key (${target.join()}) on ${table.name}`);
    }
    parser.need('do');
    if (!parser.take('nothing')) {
      parser.need('update', 'set');
      sets = parser.sets([{ alias: '', table }, { alias: '', table, qualified: table.name }, { alias: 'excluded', table, qualified: 'excluded' }], table);
    }
  }
  const returning = parser.take('returning') ? parser.outputs([{ alias: '', table }]) : [];
  const show = (x: X) => parser.show(x), row = table.columns.map(({ name, fallback }) => pair(name, show(values.get(name) ?? fallback ?? { k: 'lit', lean: '.null' })));
  return `.ins { tbl := ${text(table.name)}, row := ${list(row)}, keys := ${list(keys.map(key => list(key.map(text))))}, sets := ${
    sets ? `some ${list(sets.map(([name, x]) => pair(name, show(x))))}` : 'none'}, ret := ${list(returning.map(([name, x]) => pair(name, show(x))))}, locks := ${list(parser.locks.map(show))} }`;
}
function select(parser: Parser): { lean: string; kind: Statement['kind'] } {
  // The output columns may use aliases bound by FROM, so read FROM first.
  const start = parser['position']; let depth = 0;
  while (parser.peek().kind !== 'end' && !(depth === 0 && parser.is('from'))) { if (parser.is('(')) depth++; if (parser.is(')')) depth--; parser['position']++; }
  if (parser.peek().kind === 'end') {
    parser['position'] = start;
    if (parser.take('pg_advisory_xact_lock')) {
      parser.need('('); const lock = parser.expression([]); parser.need(')'); parser.locks.push(lock.x); parser.end();
      return { kind: 'none', lean: `.bare [("pg_advisory_xact_lock", .lit (.str ""))] ${list(parser.locks.map(x => parser.show(x)))}` };
    }
    const outputs = parser.outputs([]); parser.end();
    return { kind: 'none', lean: `.bare ${list(outputs.map(([name, x]) => pair(name, parser.show(x))))} []` };
  }
  parser.need('from');
  const base = parser.table(), scope: Scope = [], joins: { left: boolean; table: Table; alias: string; on: X }[] = [];
  const RESERVED = ['where', 'join', 'left', 'order', 'for', 'limit', 'using', 'on'];
  const alias = () => parser.peek().kind === 'word' && !RESERVED.includes(parser.peek().value) ? parser.word() : '';
  scope.push({ alias: alias(), table: base });
  while (parser.is('join') || parser.is('left')) {
    const left = parser.take('left'); parser.need('join');
    const table = parser.table(), name = alias() || refuse('A joined table needs an alias'), previous = scope[0]!;
    let on: X;
    if (parser.take('using')) {
      const names = parser.names(); scope.push({ alias: name, table });
      on = names.map((column): X => ({ k: 'node', op: 'eq', of: [parser.column([scope.at(-1)!], name, column).x, parser.column([previous], previous.alias, column).x] }))
        .reduceRight((rest, item): X => ({ k: 'node', op: 'and', of: [item, rest] }));
    } else { parser.need('on'); scope.push({ alias: name, table }); on = parser.expression(scope).x; }
    joins.push({ left, table, alias: name, on });
  }
  const condition = parser.take('where') ? parser.expression(scope).x : null, order: [X, boolean][] = [];
  if (parser.take('order', 'by')) do { const x = parser.expression(scope).x; order.push([x, parser.take('desc')]); } while (parser.take(','));
  let limit: X | null = null, lock = false, skip = false;
  for (;;) {
    if (!lock && parser.take('for', 'update')) { lock = true; skip = parser.take('skip', 'locked'); }
    else if (!limit && parser.take('limit')) limit = parser.as(parser.expression([]), 'integer');
    else break;
  }
  if (lock && joins.length) refuse('FOR UPDATE on a join');
  if (lock && limit && !skip) refuse('FOR UPDATE with LIMIT locks fewer rows than the model');
  parser.end();
  const finish = parser['position']; parser['position'] = start; parser.aggregate = false;
  const outputs = parser.outputs(scope); parser.need('from'); parser['position'] = finish;
  const show = (x: X) => parser.show(x);
  return { kind: 'select', lean: `.sel { tbl := ${text(base.name)}, alias := ${text(scope[0]!.alias)}, joins := ${list(joins.map(item =>
    `{ left := ${item.left}, tbl := ${text(item.table.name)}, alias := ${text(item.alias)}, on := ${show(item.on)} }`))}, cond := ${condition ? show(condition) : TRUE}, cols := ${
    list(outputs.map(([name, x]) => pair(name, show(x))))}, agg := ${parser.aggregate}, order := ${list(order.map(([x, descending]) => `(${show(x)}, ${descending})`))}, limit := ${
    limit ? `some ${show(limit)}` : 'none'}, lock := ${lock}, skip := ${skip} }` };
}
export function parseStatement(sql: string, schema: Schema): Statement {
  const parser = new Parser(sql, schema), done = (kind: Statement['kind'], lean: string): Statement => {
    parser.end(); const indexes = [...parser.parameters.keys()].sort((a, b) => a - b);
    if (indexes.some((index, at) => index !== at + 1)) refuse('Parameters must be $1 to $n without gaps');
    return { lean, kind, rows: kind !== 'delete' && !lean.includes('ret := []'), parameters: indexes.length, tables: [...parser.tables] };
  };
  if (parser.take('select')) { const { lean, kind } = select(parser); return done(kind, lean); }
  if (parser.take('with')) {
    parser.need('job_identity', 'as', 'materialized', '(', 'select', 'pg_advisory_xact_lock', '(');
    parser.locks.push(parser.expression([]).x); parser.need(')', ')', 'insert', 'into');
    return done('insert', insert(parser));
  }
  if (parser.take('insert', 'into')) return done('insert', insert(parser));
  const row = (table: Table): Scope => [{ alias: '', table }];
  if (parser.take('update')) {
    const table = parser.table(); parser.need('set'); const sets = parser.sets(row(table), table);
    const condition = parser.take('where') ? parser.expression(row(table)).x : null, returning = parser.take('returning') ? parser.outputs(row(table)) : [];
    parser.end(); const show = (x: X) => parser.show(x);
    return done('update', `.upd { tbl := ${text(table.name)}, sets := ${list(sets.map(([name, x]) => pair(name, show(x))))}, cond := ${condition ? show(condition) : TRUE}, ret := ${list(returning.map(([name, x]) => pair(name, show(x))))} }`);
  }
  if (parser.take('delete', 'from')) {
    const table = parser.table(), condition = parser.take('where') ? parser.expression(row(table)).x : null;
    parser.end(); return done('delete', `.del { tbl := ${text(table.name)}, cond := ${condition ? parser.show(condition) : TRUE} }`);
  }
  return refuse(`Unmodelled statement ${sql.slice(0, 60)}`);
}

/** Tables, column types, defaults and unique keys of the migration. Triggers and functions may only guard the
 * immutable public archives. */
export function parseSchema(sql: string): Schema {
  const schema: Schema = new Map();
  const body = sql.replace(/CREATE OR REPLACE FUNCTION (\w+)\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$[\s\S]*?\$\$;/g, (_all, name: string) => {
    if (!/^platform_preserve_historical_\w+_revision$/.test(name)) refuse(`Unmodelled database function ${name}`); return '';
  });
  for (const part of body.split(';').map(value => value.trim()).filter(Boolean)) {
    if (/^CREATE OR REPLACE TRIGGER \w+ BEFORE (UPDATE OR DELETE|TRUNCATE) ON platform_historical_\w+\s+FOR EACH (ROW|STATEMENT) EXECUTE FUNCTION platform_preserve_historical_\w+_revision\(\)$/.test(part)) continue;
    if (/^CREATE INDEX IF NOT EXISTS /.test(part)) continue;
    const head = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(part) ?? refuse(`Unmodelled schema statement ${part.slice(0, 80)}`);
    const table: Table = { name: head[1]!, columns: [], keys: [], follows: [] }, inside = part.slice(head[0].length, -1);
    if (!part.endsWith(')') || schema.has(table.name)) refuse(`Unmodelled table ${table.name}`);
    const items: string[] = []; let depth = 0, quoted = false, item = '';
    for (const char of inside) {
      if (char === "'") quoted = !quoted;
      if (!quoted && char === '(') depth++; if (!quoted && char === ')') depth--;
      if (!quoted && depth === 0 && char === ',') { items.push(item); item = ''; } else item += char;
    }
    for (const raw of [...items, item]) {
      const parser = new Parser(raw.replace(/CHECK\s*\((?:[^()']|'[^']*'|\((?:[^()']|'[^']*'|\((?:[^()']|'[^']*'|\([^()]*\))*\))*\))*\)/gi, ' '), schema);
      if (parser.peek().kind === 'end') continue;
      if (parser.take('primary', 'key') || parser.take('unique')) { table.keys.push(parser.names()); parser.end(); continue; }
      const name = parser.word(), type = parser.type(); let fallback: X | null = null;
      while (parser.peek().kind !== 'end') {
        if (parser.take('primary', 'key') || parser.take('unique')) table.keys.push([name]);
        else if (parser.take('not', 'null')) continue;
        else if (parser.take('default')) fallback = parser.as(parser.expression([]), type);
        else if (parser.take('references')) {
          const to = parser.table(), key = parser.names(); if (!parser.take('on')) continue; parser.need('delete', 'cascade');
          // The model deletes the rows that follow a deleted one, and not what would follow those in turn.
          if (key.length !== 1 || to.follows.length || to.name === table.name) refuse(`Unmodelled cascade ${raw.trim()}`);
          table.follows.push([to.name, name, key[0]!]);
        }
        else refuse(`Unmodelled column definition ${raw.trim()}`);
      }
      table.columns.push({ name, type, fallback });
    }
    if (table.keys.flat().some(name => !table.columns.some(column => column.name === name))) refuse(`Unknown key column in ${table.name}`);
    schema.set(table.name, table);
  }
  return schema;
}
export const schemaLean = (schema: Schema): string => list([...schema.values()].map(table =>
  `\n  { name := ${text(table.name)}, cols := ${list(table.columns.map(column => pair(column.name, text(column.type))))}, keys := ${list(table.keys.map(key => list(key.map(text))))}, follows := ${list(table.follows.map(([to, column, key]) => `(${text(to)}, ${text(column)}, ${text(key)})`))} }`));
