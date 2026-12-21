import { z } from 'zod';
import { normalizeAddress } from './store.js';

const address = z.string().max(100).refine(value => {
  try { return normalizeAddress(value) === value; } catch { return false; }
});
const uint = z.string().max(120).regex(/^(0|[1-9]\d*)$/);
const int = z.string().max(120).regex(/^(0|-?[1-9]\d*)$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const amounts = { beforeRaw: uint, afterRaw: uint, deltaRaw: int };
const shares = z.object({ binId: z.number().int().min(-200000).max(200000), ...amounts }).strict();
const common = {
  owner: address, queryId: uint, requestBodyHash: hash,
  dispatch: z.object({ lt: uint, hash }).strict(),
  evidenceHashes: z.array(hash).max(1000), aggregateOwed: z.boolean(),
};
const cash = z.object({
  direction: z.enum(['in', 'out']), amountRaw: uint, ownerTransaction: hash,
  debitTransaction: hash, creditTransaction: hash, wallet: address, otherOwner: address,
}).strict();
const outcome = z.enum(['unresolved', 'accepted', 'delivered', 'refunded']);
const routeHop = z.object({
  pool: address, side: z.union([z.literal(0), z.literal(1)]), poolTransactionHash: hash, status: z.enum(['executed', 'refunded', 'owed']),
  reason: z.number().int().min(0).max(255), amountInRaw: uint, amountOutRaw: uint, grossFeeT3Raw: uint, protocolFeeT3Raw: uint,
}).strict();
const routeFields = {
  coordinator: address, pool2: address, outputRoot: address, minIntermediateRaw: uint, minOutRaw: uint,
  hops: z.array(routeHop).max(2),
};
const coordinatorRefusal = z.object({
  reason: z.union([z.literal(1), z.literal(4), z.literal(5), z.literal(6), z.literal(11)]),
  plain: z.boolean(), amountRaw: uint, coordinatorTransactionHash: hash,
}).strict();
const route = z.discriminatedUnion('stage', [
  z.object({ ...routeFields, stage: z.literal('coordinator-refunded'), coordinatorRefusal }).strict(),
  z.object({ ...routeFields, stage: z.enum(['pending', 'delivered', 'first-refunded', 'second-refunded']),
    coordinatorRefusal: z.never().optional() }).strict(),
]);
export const currentDlmmSchema = z.object({
  ...common, kind: z.enum(['add', 'farm-create', 'farm-action', 'remove', 'swap', 'order']), outcome,
  pool: address, t3Root: address, side: z.union([z.literal(0), z.literal(1)]), paidInRaw: uint,
  paidOutT3Raw: uint, paidOutXRaw: uint, pendingOutT3Raw: uint, pendingOutXRaw: uint,
  grossFeeT3Raw: uint, protocolFeeT3Raw: uint, lpFeeT3Raw: uint, farmId: uint.nullable(),
  shares: z.array(shares).max(1000),
  cash: z.array(cash.extend({ root: address, originTransaction: hash }).strict()).max(1000),
  order: z.object({ address, nonce: uint, fundedInRaw: uint, consumedInRaw: uint, receivedOutRaw: uint,
    refundedInRaw: uint, executedSlices: z.number().int().nonnegative(), closeReason: z.number().int().nonnegative() }).strict().optional(),
  route: route.optional(),
}).strict();
const position = z.object({
  generation: uint, sizeRaw: int, marginRaw: uint, entryNotionalRaw: uint, lastFundingIndexRaw: int,
  reservedRaw: uint, pendingFundingRaw: uint, collectedLossRaw: uint, remainingEntitlementRaw: uint,
  leverageBps: z.union([z.literal(10000), z.literal(20000), z.literal(30000), z.literal(50000), z.literal(100000)]),
}).strict().nullable();
export const currentPerpsSchema = z.object({
  ...common, kind: z.enum(['open', 'increase', 'close', 'addMargin', 'removeMargin', 'funding']),
  outcome: z.enum(['unresolved', 'accepted', 'confirmed', 'refunded', 'rejected']),
  engine: address, riskVault: address, marketId: z.number().int().min(1).max(4294967294), generation: uint.nullable(),
  positionBefore: position, positionAfter: position, depositRaw: uint, feeRaw: uint, fundFeeRaw: uint, orderRefundRaw: uint.nullable(),
  fill: z.object({ fillAt: z.number().int().min(1), servedAt: uint, priceRaw: uint, retried: z.boolean() }).strict().nullable(), fundingAccruedRaw: int,
  fundingCollectedRaw: uint, fundingCancelledRaw: uint, unpaidLossRaw: uint, realizedLossRaw: uint,
  fillPriceRaw: uint, entryNotionalDeltaRaw: int, lpPayoutRaw: uint, localPayoutRaw: uint,
  paidInRaw: uint, paidOutRaw: uint, pendingOutRaw: uint,
  cash: z.array(cash.extend({ aggregateOwed: z.boolean() }).strict()).max(1000), issue: z.string().max(2048).optional(),
}).strict();
export const currentOptionsSchema = z.object({
  ...common, kind: z.enum(['buy', 'fund', 'withdraw', 'payout']),
  outcome: z.enum(['unresolved', 'rejected', 'accepted', 'delivered', 'refunded']),
  factory: address, vault: address, seriesId: uint, positionId: uint.nullable(),
  amountRequestedRaw: uint, premiumNetRaw: uint, protocolFeeRaw: uint, writerBackingRaw: uint,
  writerPremiumRaw: uint, rightAcquiredRaw: uint, rightRetiredRaw: uint,
  paidInRaw: uint, paidOutRaw: uint, pendingOutRaw: uint, cash: z.array(cash).max(1000),
}).strict();
const tokenAmounts = z.record(address, uint).refine(values => Object.keys(values).length <= 32);
export const currentLaunchpadSchema = z.object({
  ...common, kind: z.enum(['vest-supply', 'contribute', 'supply', 'claim', 'finalize', 'cancel',
    'lp-seed', 'lp-seed-automatic', 'lp-release', 'vest-claim', 'vest-return', 'vest-sync', 'holder-claim']),
  outcome: z.enum(['unresolved', 'accepted', 'delivered', 'refunded', 'owed', 'superseded', 'bounced']),
  factory: address, child: address, creator: address.nullable(), nonce: uint.nullable(),
  model: z.number().int().min(0).max(2).nullable(), role: z.number().int().min(0).max(2).nullable(),
  projectRoot: address.nullable(), contributionRaw: uint, allocationAcquiredRaw: uint,
  allocationRetiredRaw: uint, contributionRetiredRaw: uint, inventorySuppliedRaw: uint,
  feeAllocatedRaw: uint, lpFundingAllocatedRaw: uint, creatorProceedsAllocatedRaw: uint,
  recoveredAccountingRaw: uint, owedRetiredRaw: uint, recoveryBeneficiary: address.nullable(), owedCreditedRaw: uint,
  owedCredits: z.array(z.object({ holder: address, root: address, beneficiary: address, amountRaw: uint, creditTransaction: hash }).strict()).max(1000),
  lpShares: z.array(shares.extend({ owner: address, pool: address }).strict()).max(1000),
  lpSeed: z.object({ beneficiary: address, unlockAt: z.number().int().nonnegative(), side: z.union([z.literal(0), z.literal(1)]),
    amountRaw: uint, reserveBeforeRaw: uint, reserveAfterDispatchRaw: uint }).strict().optional(),
  paidIn: tokenAmounts, paidOut: tokenAmounts, pendingOut: tokenAmounts,
  cash: z.array(z.object({ root: address, from: address, to: address, amountRaw: uint,
    debitTransaction: hash, creditTransaction: hash, sourceWallet: address, targetWallet: address }).strict()).max(1000),
  issues: z.array(z.string().max(2048)).max(100),
}).strict();
/** The hub's identity of a T3 operation: a deposit's slot (0..2) and vault transaction key, or slot 3 and the hub's
 * burn transaction of a redemption, with the owner's original request. */
export const currentT3IdentitySchema = z.object({
  slot: z.number().int().min(0).max(3), key: uint,
  request: z.object({ sourceWallet: address.nullable(), bodyHash: hash.nullable(), owner: address,
    queryId: uint, amountRaw: uint, intentHash: hash.nullable() }).strict(),
}).strict();
/** A burn the owner cancelled: its T3WalletRecord restored the amount to the wallet. */
export const currentT3RecoverySchema = z.object({
  wallet: address, record: address, id: uint, originLt: uint,
  status: z.literal('cancelled'), restoredRaw: uint, requestBodyHash: hash.nullable(), recoveryBodyHash: hash,
}).strict();
