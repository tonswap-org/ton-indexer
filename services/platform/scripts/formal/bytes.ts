/** Byte layouts the source writes and reads: the message a wallet signs, the key inside a wallet's first data cell as
 * @ton/ton builds it, and a stored push subscription. Each is matched exactly; anything else is refused. */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type * as TypeScript from 'typescript';
import { readSource, refuse, ts, type Source } from './program.js';
import { text } from './sql.js';

type Node = TypeScript.Node;
const words = (node: Node) => node.getText().replace(/\s+/g, ' ');
const calls = (node: Node, name: string): node is TypeScript.CallExpression => ts.isCallExpression(node) && node.expression.getText() === name;
const natural = (node: Node | undefined): number => node && ts.isNumericLiteral(node) ? Number(node.text) : refuse(node!, 'Not a number');

/** What each part of the signed message holds, by the exact expression and way of writing it. */
const PIECES: Record<string, string> = {
  'writeInt32BE(4): address.workChain': '.workchain', 'address.hash': '.hash', 'writeUInt32LE(4): proof.domain.lengthBytes': '.length',
  "Buffer.from(proof.domain.value, 'utf8')": '.domain', 'writeBigUInt64LE(8): BigInt(proof.timestamp)': '.timestamp', "Buffer.from(proof.payload, 'utf8')": '.payload', 'sha256(message)': '.inner',
};
export function proofLayout({ node }: Source): string {
  const digest = node.statements.find((item): item is TypeScript.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === 'proofDigest') ?? refuse(node, 'proofDigest is missing');
  const sha = node.statements.find(item => ts.isVariableStatement(item) && item.declarationList.declarations[0]!.name.getText() === 'sha256');
  if (!sha || words(sha) !== "const sha256 = (value: Buffer) => createHash('sha256').update(value).digest();") refuse(sha ?? node, 'Unmodelled sha256');
  if (digest.parameters.map(words).join() !== "address: Address,proof: TonProofInput['proof']") refuse(digest, 'Unmodelled parameters');
  const sizes = new Map<string, number>(), written = new Map<string, string>(); let message: string[] | null = null;
  const pieces = (list: Node): string[] => ts.isArrayLiteralExpression(list) ? list.elements.map(item => {
    const known = PIECES[ts.isIdentifier(item) ? written.get(item.text) ?? '' : words(item)]; if (known) return known;
    if (calls(item, 'Buffer.from') && item.arguments.length === 1 && ts.isStringLiteral(item.arguments[0]!)) return `(.text ${text(item.arguments[0].text)})`;
    if (calls(item, 'Buffer.from') && item.arguments.length === 1 && ts.isArrayLiteralExpression(item.arguments[0]!)) return `(.raw [${item.arguments[0].elements.map(natural).join(', ')}])`;
    return refuse(item, 'Unmodelled part of the proof message');
  }) : refuse(list, 'Unmodelled proof message');
  for (const statement of digest.body!.statements) {
    if (ts.isVariableStatement(statement)) {
      const [item] = statement.declarationList.declarations, name = item!.name.getText(), value = item!.initializer!;
      if (calls(value, 'Buffer.alloc') && value.arguments.length === 1) { sizes.set(name, natural(value.arguments[0])); continue; }
      if (name === 'message' && calls(value, 'Buffer.concat')) { message = pieces(value.arguments[0]!); continue; }
    }
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && ts.isPropertyAccessExpression(statement.expression.expression) && statement.expression.arguments.length === 1) {
      const { expression: { expression: target, name: method }, arguments: [value] } = statement.expression as TypeScript.CallExpression & { expression: TypeScript.PropertyAccessExpression }, size = sizes.get(target.getText());
      if (size !== undefined && !written.has(target.getText())) { written.set(target.getText(), `${method.text}(${size}): ${words(value!)}`); continue; }
    }
    if (ts.isReturnStatement(statement) && message && statement.expression && calls(statement.expression, 'sha256') && calls(statement.expression.arguments[0]!, 'Buffer.concat'))
      return `/-- tonProof.ts proofDigest: SHA-256 of \`proofOuter\`, in which \`.inner\` is SHA-256 of \`proofMessage\`. -/
def proofMessage : List Piece := [${message.join(', ')}]
def proofOuter : List Piece := [${pieces((statement.expression.arguments[0] as TypeScript.CallExpression).arguments[0]!).join(', ')}]`;
    refuse(statement, 'Unmodelled statement in proofDigest');
  }
  return refuse(digest, 'proofDigest returns nothing');
}

/** The parts of the data cell of a new wallet: bits before and after the key, which is `none`. */
function dataCell(library: string, contract: string): string[] {
  let path = join(library, 'wallets', `${contract}.js`);
  const forwarded = /__exportStar\(require\("(\.\/[\w/]+)"\), exports\)/.exec(readSource(path).node.text); if (forwarded) path = join(dirname(path), `${forwarded[1]!}.js`);
  const { node } = readSource(path), found: string[][] = [];
  const visit = (child: Node): void => {
    if (ts.isVariableDeclaration(child) && child.name.getText() === 'data' && child.initializer) {
      const parts: string[] = []; let at: TypeScript.Expression = child.initializer, open = true;
      while (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression)) {
        const { name: { text: method }, expression } = at.expression, args = at.arguments;
        if (method === 'storeUint') parts.unshift(`some ${natural(args[1])}`);
        else if (method === 'storeBit') parts.unshift('some 1');
        else if (method === 'storeBuffer' && /^(?:this\.)?publicKey$/.test(args[0]!.getText()) && (args.length === 1 || natural(args[1]) === 32)) parts.unshift('none');
        // A wallet identifier of version 5 is one storeInt(..., 32).
        else if (method === 'store' && /storeWalletIdV5R1\)\(this\.walletId\)$/.test(args[0]!.getText())) parts.unshift('some 32');
        else if (method !== 'endCell') refuse(at, 'Unmodelled wallet data');
        if (method === 'endCell') open = false;
        at = expression;
      }
      if (open || words(at) !== '(0, core_1.beginCell)()') refuse(child, 'Unmodelled wallet data'); found.push(parts);
    }
    ts.forEachChild(child, visit);
  };
  visit(node); return found.length === 1 ? found[0]! : refuse(node, `${contract} has ${found.length} data cells`);
}
export function walletLayouts({ node }: Source, root: string): string {
  const library = dirname(createRequire(join(root, 'package.json')).resolve('@ton/ton'));
  const constant = (name: string) => node.statements.flatMap(item => ts.isVariableStatement(item) ? [...item.declarationList.declarations] : []).find(item => item.name.getText() === name)?.initializer ?? refuse(node, `${name} is missing`);
  const skipped = (loader: string): number => {
    const match = /^\(slice: Slice\) => \{ slice\.skip\((\d+)\); return slice\.loadBuffer\(32\); \}$/.exec(words(constant(loader))); return match ? Number(match[1]) : refuse(constant(loader), 'Unmodelled key reader');
  };
  const list = constant('wallets'), all: [string, number][] = [];
  if (!ts.isArrayLiteralExpression(list)) return refuse(list, 'Unmodelled list of wallets');
  for (const item of list.elements) {
    const many = /^\.\.\.\[([\w, ]+)\] \.?map\(contract => \(\{ code: contract\.create\(zero\)\.init\.code, load: (\w+) \}\)\)$/.exec(words(item).replace('].map', '] .map')), one = /^\{ code: (\w+)\.create\(zero\)\.init\.code, load: (\w+) \}$/.exec(words(item));
    if (!many && !one) return refuse(item, 'Unmodelled wallet');
    for (const contract of (many ?? one)![1]!.split(', ')) all.push([contract, skipped((many ?? one)![2]!)]);
  }
  const extract = node.statements.find((item): item is TypeScript.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === 'extractPublicKey');
  if (!extract || words(extract.body!) !== "{ if (!state.code || !state.data) return null; const wallet = wallets.find(wallet => wallet.code.equals(state.code!)); try { return wallet?.load(state.data.beginParse()) ?? null; } catch { return null; } }") refuse(extract ?? node, 'Unmodelled extractPublicKey');
  return `/-- tonProof.ts wallets: the bits \`extractPublicKey\` skips before it reads 256, and the data cell @ton/ton gives a new wallet of that code. -/
def wallets : List (String × Nat × List (Option Nat)) := [${all.map(([contract, skip]) => `\n  (${text(contract)}, ${skip}, [${dataCell(library, contract).join(', ')}])`).join(',')}]`;
}

const ENCRYPT = /^export function encrypt\(value: unknown, key: Buffer\): string \{ const nonce = randomBytes\((\d+)\); const cipher = createCipheriv\('aes-256-gcm', key, nonce\); const body = Buffer\.concat\(\[cipher\.update\(JSON\.stringify\(value\)\), cipher\.final\(\)\]\); return Buffer\.concat\(\[nonce, cipher\.getAuthTag\(\), body\]\)\.toString\('base64'\); \}$/;
const DECRYPT = /^export function decrypt<T>\(value: string, key: Buffer\): T \{ const packed = Buffer\.from\(value, 'base64'\); const cipher = createDecipheriv\('aes-256-gcm', key, packed\.subarray\(0, (\d+)\), \{ authTagLength: (\d+) \}\); cipher\.setAuthTag\(packed\.subarray\((\d+), (\d+)\)\); return JSON\.parse\(Buffer\.concat\(\[cipher\.update\(packed\.subarray\((\d+)\)\), cipher\.final\(\)\]\)\.toString\(\)\) as T; \}$/;
export function cipherLayout({ node }: Source): string {
  const read = (name: string, shape: RegExp): string[] => {
    const found = node.statements.find((item): item is TypeScript.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
    return shape.exec((found?.getText() ?? '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' '))?.slice(1) ?? refuse(found ?? node, `Unmodelled ${name}`);
  };
  const [nonce] = read('encrypt', ENCRYPT), [cut, tag, from, to, body] = read('decrypt', DECRYPT);
  if (words(node.statements.find(item => ts.isVariableStatement(item) && item.declarationList.declarations[0]!.name.getText() === 'hash') ?? node) !== "export const hash = (value: string) => createHash('sha256').update(value).digest('hex');") refuse(node, 'Unmodelled hash');
  if (words(node.statements.find(item => ts.isVariableStatement(item) && item.declarationList.declarations[0]!.name.getText() === 'token') ?? node) !== "export const token = () => randomBytes(32).toString('base64url');") refuse(node, 'Unmodelled token');
  return `/-- crypto.ts: \`encrypt\` writes nonce, tag and body; \`decrypt\` cuts them out again and asks for a tag of exactly \`tag\` bytes. -/
def cipher : Layout := { nonce := ${nonce}, cut := ${cut}, tag := ${tag}, tagFrom := ${from}, tagTo := ${to}, body := ${body} }`;
}
