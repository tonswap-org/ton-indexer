import { Address, Cell } from "@ton/core";

export const CURRENT_JETTON_WALLET_STORAGE_MAGIC = 0x4a545731; // JTW1

export type CurrentJettonWalletStorage = {
  protectedT3Epoch: number;
  protectedRiskVaultEpoch: number;
  protectedPoolEpoch: number;
  protectedPoolRouter: Address | null;
  protectedPoolQuarantine: bigint;
  protectedApplicationKind: number;
  protectedApplicationEpoch: number;
  protectedApplicationQuarantine: bigint;
  owner: Address;
  root: Address;
  feeDelegate: Address | null;
  balance: bigint;
  lockedFees: bigint;
  borrowedFees: bigint;
  lastBounceOpcode: number;
  lastBounceQueryId: bigint;
  lastBounceAmount: bigint;
  burnJournal: Cell;
  mintJournal: Cell;
  mintReceipts: Cell | null;
  referralNotifications: Cell | null;
};

const end = (slice: ReturnType<Cell["beginParse"]>, label: string) => {
  if (slice.remainingBits || slice.remainingRefs) throw Error(`Trailing ${label}`);
};

const addressFromFixedParts = (workchain: number, hash: bigint) =>
  new Address(workchain, Buffer.from(hash.toString(16).padStart(64, "0"), "hex"));

const loadCanonicalCoins = (slice: ReturnType<Cell["beginParse"]>, label: string) => {
  const byteLength = slice.loadUint(4);
  if (!byteLength) return 0n;
  const amount = slice.loadUintBig(byteLength * 8);
  if (amount < (1n << BigInt((byteLength - 1) * 8))) throw Error(`Noncanonical ${label}`);
  return amount;
};

const requireApplicationPolicy = (kind: number, epoch: number, quarantine: bigint, balance: bigint,
  t3Epoch: number, riskEpoch: number, poolEpoch: number) => {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff ||
      ![0, 1, 2].includes(kind) || (epoch === 0) !== (kind === 0) ||
      (epoch === 0 && quarantine !== 0n) || quarantine < 0n || quarantine > balance ||
      (epoch !== 0 && (t3Epoch !== 0 || riskEpoch !== 0 || poolEpoch !== 0))) {
    throw Error('Invalid or mixed JTW1 protected application policy');
  }
};

export function readCurrentJettonWalletStorage(data: Cell): CurrentJettonWalletStorage {
  const outer = data.beginParse();
  if (outer.remainingBits !== 96 || outer.remainingRefs !== 4 ||
      outer.loadUint(32) !== CURRENT_JETTON_WALLET_STORAGE_MAGIC) {
    throw Error("Current JTW1 wallet storage required");
  }
  const protectedT3Epoch = outer.loadUint(32);
  const protectedRiskVaultEpoch = outer.loadUint(32);
  const identity = outer.loadRef().beginParse();
  const accounting = outer.loadRef().beginParse();
  const journals = outer.loadRef().beginParse();
  const poolPolicy = outer.loadRef().beginParse();
  end(outer, "JTW1 root");
  const owner = addressFromFixedParts(identity.loadInt(8), identity.loadUintBig(256));
  const root = addressFromFixedParts(identity.loadInt(8), identity.loadUintBig(256));
  const hasFeeDelegate = identity.loadBoolean();
  const feeDelegateWorkchain = identity.loadInt(8), feeDelegateHash = identity.loadUintBig(256);
  if (!hasFeeDelegate && (feeDelegateWorkchain !== 0 || feeDelegateHash !== 0n)) {
    throw Error("Absent JTW1 fee delegate must use zero fixed fields");
  }
  const feeDelegate = hasFeeDelegate ? addressFromFixedParts(feeDelegateWorkchain, feeDelegateHash) : null;
  end(identity, "JTW1 identity");
  const balance = loadCanonicalCoins(accounting, "JTW1 balance"),
    lockedFees = loadCanonicalCoins(accounting, "JTW1 locked fees"),
    borrowedFees = loadCanonicalCoins(accounting, "JTW1 borrowed fees");
  const lastBounceOpcode = accounting.loadUint(32), lastBounceQueryId = accounting.loadUintBig(64),
    lastBounceAmount = loadCanonicalCoins(accounting, "JTW1 bounce amount");
  end(accounting, "JTW1 accounting");
  const burnJournal = journals.loadRef(), mintJournal = journals.loadRef();
  const mintReceipts = journals.loadMaybeRef(), referralNotifications = journals.loadMaybeRef();
  end(journals, "JTW1 journals");
  const protectedPoolEpoch = poolPolicy.loadUint(32),
    protectedPoolRouter = poolPolicy.loadMaybeAddress(),
    protectedPoolQuarantine = loadCanonicalCoins(poolPolicy, 'protected Pool quarantine');
  const protectedApplicationKind = poolPolicy.loadUint(8),
    protectedApplicationEpoch = poolPolicy.loadUint(32),
    protectedApplicationQuarantine = loadCanonicalCoins(poolPolicy, 'protected application quarantine');
  end(poolPolicy, 'JTW1 protected wallet policy');
  if ((protectedPoolEpoch === 0 && (protectedPoolRouter !== null || protectedPoolQuarantine !== 0n)) ||
      protectedPoolQuarantine > balance) throw Error('Invalid protected Pool wallet quarantine');
  requireApplicationPolicy(protectedApplicationKind, protectedApplicationEpoch, protectedApplicationQuarantine,
    balance, protectedT3Epoch, protectedRiskVaultEpoch, protectedPoolEpoch);
  return { protectedT3Epoch, protectedRiskVaultEpoch, protectedPoolEpoch, protectedPoolRouter,
    protectedPoolQuarantine, protectedApplicationKind, protectedApplicationEpoch, protectedApplicationQuarantine,
    owner, root, feeDelegate, balance, lockedFees, borrowedFees, lastBounceOpcode,
    lastBounceQueryId, lastBounceAmount, burnJournal, mintJournal, mintReceipts, referralNotifications };
}
