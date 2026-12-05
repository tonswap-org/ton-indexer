import { Address, Cell, contractAddress } from "@ton/core";
import type { RawMessage } from "../data/dataSource";
import { businessBodyCell } from "./wire";
import { buildTonswapJettonWalletInitialData } from "../data/jettonAbi";
export function perpsWalletAddress(code: Cell, root: string, owner: string) {
  const data = buildTonswapJettonWalletInitialData(Address.parse(owner), Address.parse(root));
  return contractAddress(0, { code, data }).toRawString();
}
export function perpsControl(m: RawMessage | undefined, op: number) {
  try {
    const c = businessBodyCell(m);
    if (!c) return null;
    const s = c.beginParse();
    if (s.loadUint(32) !== op) return null;
    const queryId = s.loadUintBig(64).toString(),
      amountRaw = s.loadCoins().toString(),
      destination = s.loadAddress().toRawString();
    if (s.remainingBits || s.remainingRefs) return null;
    return { queryId, amountRaw, destination };
  } catch {
    return null;
  }
}
