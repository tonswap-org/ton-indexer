import { ChainReadError, type ChainHead } from './dataSource';
import { isProvenBlock, type ProvenBlock } from './chainProof';
import { freshMasterchainBlock, FreshReadUnavailableError } from './freshRead';
import { assertFreshHeadTime } from './freshHead';

/** The only accepted process head. It moves only onto a block proven from the trusted key block
 * (`verifyBlockProof`): a lite server's unproven word about the head never reaches it, so no peer can raise the
 * floor to a block that does not exist and make every honest head look lagging. Absence and lag never lower a
 * published block.
 * Wall-clock age is not head validity: a testnet stall or host clock skew keeps
 * serving explicit-block reads. Only unpinned current reads require assertCurrent. */
export class HeadTracker {
  private value: ChainHead | null = null;
  private observedAt = 0;
  /** Local time of the observation that produced each accepted head object. */
  private readonly observations = new WeakMap<ChainHead, number>();
  constructor(private readonly onHead?: (head: ChainHead) => void) {}
  current(): ChainHead | null { return this.value; }
  /** The one-second reuse window; it measures observation age, not block age. */
  fresh(): ChainHead | null { return this.value && Date.now() - this.observedAt < 1_000 ? this.value : null; }
  accept(block: ProvenBlock): ChainHead {
    try {
      if (!isProvenBlock(block)) throw new Error('Unproven masterchain head');
      if (!Number.isSafeInteger(block.utime) || block.utime <= 0) throw new Error('Invalid masterchain block time');
      const next = { ...freshMasterchainBlock(block.id), utime: block.utime };
      const current = this.value;
      if (current && (next.seqno < current.seqno || (next.seqno === current.seqno
        && (next.rootHashHex !== current.rootHashHex || next.fileHashHex !== current.fileHashHex || next.utime !== current.utime))
        || next.utime < current.utime)) throw new Error('Lagging or conflicting masterchain head');
      const accepted = Object.freeze(next);
      this.value = accepted;
      this.observedAt = Date.now();
      this.observations.set(accepted, this.observedAt);
      if (!current || next.seqno !== current.seqno) {
        try { this.onHead?.(accepted); } catch { /* Telemetry cannot fail an accepted head. */ }
      }
      return accepted;
    } catch (cause) { throw new ChainReadError('upstream_unavailable', { cause }); }
  }
  /** Current-read freshness: the proven block was at most 30 s old when observed and still is now. */
  assertCurrent(head: ChainHead, wallTimeMs = Date.now()): void {
    const observedAt = this.observations.get(head);
    if (observedAt === undefined) throw new FreshReadUnavailableError(new Error('Current reads require a head observed by this source.'));
    assertFreshHeadTime(head.utime, observedAt);
    assertFreshHeadTime(head.utime, wallTimeMs);
  }
  isCurrent(head: ChainHead): boolean {
    try { this.assertCurrent(head); return true; } catch { return false; }
  }
}
