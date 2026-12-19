import { Address, beginCell, Cell, contractAddress } from '@ton/core';

// A single anchored browser batch reads four shared accounts/getters and up to two calls per debt.
export const DEBT_PAGE_SIZE = 14n;

/** Locate the release-pinned debt code in the authenticated holder's compiled code. */
export function debtAccountCode(holderCode: Cell, expectedHash: string): Cell {
  const cells = [holderCode];
  const seen = new Set<string>();
  while (cells.length) {
    const cell = cells.pop()!;
    const hash = cell.hash().toString('hex');
    if (seen.has(hash)) continue;
    seen.add(hash);
    if (!cell.isExotic && hash === expectedHash) return cell;
    if (!cell.isExotic) cells.push(...cell.refs);
  }
  throw Error('The holder does not embed the released debt account code');
}

export function debtAccountAddress(holder: Address, id: bigint, code: Cell): Address {
  const data = beginCell().storeAddress(holder).storeUint(id, 64).storeUint(0, 2)
    .storeMaybeRef(null).storeAddress(null).storeCoins(0n).storeMaybeRef(null).endCell();
  return contractAddress(0, { code, data });
}

/** Decode OwedAccount and OwedDebt from the active account at the independently derived address. */
export function readDebtAccount(data: Cell, holder: Address, id: bigint) {
  if (data.isExotic) throw Error('Exotic debt account data');
  const s = data.beginParse();
  if (!s.loadAddress().equals(holder) || s.loadUintBig(64) !== id) throw Error('Debt account identity differs');
  const phase = s.loadUint(2), debtCell = s.loadMaybeRef(), claimer = s.loadMaybeAddress();
  const kept = s.loadCoins(), repair = s.loadMaybeRef();
  s.endParse();
  let snapshot: { nonce: bigint; head: bigint } | null = null;
  if (repair) {
    if (repair.isExotic || (phase !== 0 && phase !== 2)) throw Error('Invalid debt repair state');
    const cursor = repair.beginParse();
    snapshot = { nonce: cursor.loadUintBig(64), head: cursor.loadUintBig(256) };
    cursor.endParse();
  }
  if ((phase === 1 || phase === 2) !== Boolean(debtCell) || (phase === 2) !== Boolean(claimer)
      || (phase !== 2 && kept !== 0n)) throw Error('Invalid debt account phase');
  if (!debtCell) return { phase, debt: null, repair: snapshot };
  if (debtCell.isExotic) throw Error('Exotic debt');
  const d = debtCell.beginParse();
  const slot = d.loadUint(8), owner = d.loadAddress(), amount = d.loadCoins();
  const queryId = d.loadUintBig(64), forward = d.loadCoins(), payload = d.loadRef();
  d.endParse();
  if (owner.workChain !== 0 || !amount) throw Error('Invalid debt owner or amount');
  return { phase, debt: { slot, owner, amount, queryId, forward, payload, cell: debtCell }, repair: snapshot };
}
