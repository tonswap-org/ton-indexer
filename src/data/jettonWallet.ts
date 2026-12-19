import { Address, Cell, CellType, beginCell } from '@ton/core';
import type { JettonMetadata } from '../models';
import { parseJettonMetadata } from '../utils/jettonMetadata';
import { ChainReadError, type AccountStateResponse, type ChainSource, type ReadOptions } from './dataSource';
import { assertAccountTransactionPointer } from './accountState';
import { cellFromAccountCodeBoc, isSuccessfulGetterResult,
  parseCanonicalJettonRootData, parseCanonicalJettonWalletAddress, parseCanonicalJettonWalletData } from './jettonAbi';

export type JettonWalletRead =
  | { status: 'ok'; root: string; wallet: string; balanceRaw: string; lastTxLt: string; lastTxHash: string }
  | { status: 'not_deployed'; root: string; wallet: string; balanceRaw: '0' }
  | { status: 'unavailable'; root: string; wallet: string | null; reason: 'timeout' | 'upstream' | 'code_mismatch' | 'root_unqualified' };
export type JettonTokenPin = { master: string; masterCodeHash: string; walletCodeHash: string };
type Qualification = { code: Cell };
type Resolved = { root: string; owner: Address; wallet: string; qualified: Qualification };
const unavailable = (root: string, wallet: string | null, reason: Extract<JettonWalletRead, { status: 'unavailable' }>['reason']): JettonWalletRead =>
  ({ status: 'unavailable', root, wallet, reason });
const reason = (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_timeout' ? 'timeout' as const : 'upstream' as const;
// Native library-reference code has its own exact manifest hash. Pruned and
// Merkle cells cannot serve as executable code identities.
const executable = (cell: Cell) => cell.type === CellType.Ordinary || cell.type === CellType.Library;

/** Every qualification, wallet address and balance is read at the same current
 * head. No completed root/getter observation is reused under a later boundary. */
export function createJettonWalletReader({ source, tokens }: {
  source: ChainSource; tokens: readonly JettonTokenPin[];
}) {
  const pins = new Map(tokens.map(token => [Address.parse(token.master).toRawString(), Object.freeze({ ...token })]));
  if (pins.size !== tokens.length || tokens.some(token => ![token.masterCodeHash, token.walletCodeHash].every(hash => /^[0-9a-f]{64}$/.test(hash))))
    throw Error('Current token code pins are invalid');
  async function qualify(root: string, options: ReadOptions) {
    const pin = pins.get(root);
    if (!pin) return null;
    const [state, result] = await Promise.all([
      source.getAccountState(root, options), source.runGetMethod(root, 'get_jetton_data', [], options),
    ]);
    const code = cellFromAccountCodeBoc(state.codeBoc);
    const data = isSuccessfulGetterResult(result) ? parseCanonicalJettonRootData(result.stack) : null;
    if (state.accountState !== 'active' || !code || !executable(code) || code.hash().toString('hex') !== pin.masterCodeHash
      || !data || !executable(data.walletCode) || data.walletCode.hash().toString('hex') !== pin.walletCodeHash) return null;
    return data;
  }
  async function resolve(rootInput: string, owner: Address, options: ReadOptions): Promise<Resolved | JettonWalletRead> {
    let root = rootInput;
    try {
      root = Address.parse(root).toRawString();
      if (!pins.has(root)) return unavailable(root, null, 'root_unqualified');
      // The wallet address is read at the same head while the root qualifies, one round trip instead of
      // two. It is used only once the root qualified; otherwise its answer or failure is dropped.
      const walletAddress = source.runGetMethod(root, 'get_wallet_address', [{ type: 'slice', cell: beginCell().storeAddress(owner).endCell() }], options);
      walletAddress.catch(() => {});
      const data = await qualify(root, options);
      if (!data) return unavailable(root, null, 'root_unqualified');
      const result = await walletAddress;
      const address = isSuccessfulGetterResult(result) ? parseCanonicalJettonWalletAddress(result.stack) : null;
      if (!address) return unavailable(root, null, 'root_unqualified');
      return { root, owner, wallet: address.toRawString(), qualified: { code: data.walletCode } };
    } catch (error) { return unavailable(root, null, reason(error)); }
  }
  async function decode(resolved: Resolved, state: AccountStateResponse, options: ReadOptions): Promise<JettonWalletRead> {
    const { root, owner, wallet, qualified } = resolved;
    try {
      if (state.accountState === 'uninitialized') return { status: 'not_deployed', root, wallet, balanceRaw: '0' };
      const code = cellFromAccountCodeBoc(state.codeBoc);
      if (state.accountState !== 'active' || !code || !code.hash().equals(qualified.code.hash()))
        return unavailable(root, wallet, 'code_mismatch');
      const result = await source.runGetMethod(wallet, 'get_wallet_data', [], options);
      const data = isSuccessfulGetterResult(result) ? parseCanonicalJettonWalletData(result.stack, { owner, root: Address.parse(root), walletCode: qualified.code }) : null;
      if (!data) return unavailable(root, wallet, 'upstream');
      const balance = data.balance;
      assertAccountTransactionPointer(state.lastTxLt, state.lastTxHash);
      if (!state.lastTxLt || state.lastTxLt === '0' || !state.lastTxHash) return unavailable(root, wallet, 'upstream');
      return { status: 'ok', root, wallet, balanceRaw: balance.toString(), lastTxLt: state.lastTxLt, lastTxHash: state.lastTxHash };
    } catch (error) { return unavailable(root, wallet, reason(error)); }
  }
  return {
    /** Canonical identity only. A frozen/absent current recipient wallet must
     * not prevent collecting its original transfer failure or recovery. */
    async identity(root: string, owner: string, options: ReadOptions = {}) {
      const pinned = { ...options, at: options.at ?? await source.head(options) };
      const result = await resolve(root, Address.parse(owner), pinned);
      if ('status' in result) throw new ChainReadError('upstream_unavailable');
      return { root: result.root, wallet: result.wallet, walletCode: result.qualified.code };
    },
    async wallet(root: string, owner: string, options: ReadOptions = {}): Promise<JettonWalletRead> {
      let resolved: Resolved | JettonWalletRead;
      try {
        const pinned = { ...options, at: options.at ?? await source.head(options) };
        resolved = await resolve(root, Address.parse(owner), pinned);
        if ('status' in resolved) return resolved;
        try { return await decode(resolved, await source.getAccountState(resolved.wallet, pinned), pinned); }
        catch (error) { return unavailable(resolved.root, resolved.wallet, reason(error)); }
      } catch (error) { return unavailable(root, null, reason(error)); }
    },
    async wallets(rootInputs: string[], ownerInput: string, options: ReadOptions = {}) {
      const head = options.at ?? await source.head(options), pinned = { ...options, at: head };
      const owner = Address.parse(ownerInput);
      // Each token runs its own chain at the same head (qualification with wallet address, then the wallet
      // account, then its getter) beside the owner account: three round trips however many tokens there
      // are. A failed wallet read stays that token's unavailable row and never becomes 0; a failed owner
      // read fails the whole answer.
      const rows = Promise.all(rootInputs.map(async root => {
        const resolved = await resolve(root, owner, pinned);
        if ('status' in resolved) return resolved;
        let state: AccountStateResponse;
        try { state = await source.getAccountState(resolved.wallet, pinned); }
        catch (error) { return unavailable(resolved.root, resolved.wallet, reason(error)); }
        return decode(resolved, state, pinned);
      }));
      const [ownerState, results] = await Promise.all([source.getAccountState(owner.toRawString(), pinned), rows]);
      return { head, owner: ownerState, rows: results };
    },
    async metadata(root: string, options: ReadOptions = {}): Promise<JettonMetadata | null> {
      try {
        const pinned = { ...options, at: options.at ?? await source.head(options) };
        const data = await qualify(Address.parse(root).toRawString(), pinned);
        return data ? parseJettonMetadata(data.content) : null;
      } catch { return null; }
    },
  };
}
