tolk 1.5.0

// The historical-evidence rule of a two-step entry (stage-1 specification, section 4). Pure and non-throwing. It lives
// apart from contracts/shared/oracle/verdict.tolk, whose functions the Lean proofs embed.

import "../shared/oracle/evidence"

// An order accepted on evidence served at `servedAt` fills at the short window that ends this many seconds later: the
// 300-second window plus 2 seconds, so that the whole window follows the price the order was accepted on.
const PX_FILL_DELAY = 302;
// An uncovered window is retried once, at the window that follows it.
const PX_FILL_RETRY = 300;
// PEXO completes an accepted order from this many seconds after its fill second.
const PX_FILL_EXPIRY = 600;
// A completion that leaves more than this many seconds after its fill second is a liveness failure of the market. One
// late completion is a single event, such as one lost message of the keeper, and hurts nobody else: the fill's price is
// fixed. Ten minutes are several turns of GasVault's activity, so by then neither it, nor a keeper, nor the owner
// reaches the market. A position nobody liquidates is timed on its own and far tighter (PX_RISK_UNSAFE_WAIT).
const PX_FILL_GRACE = PX_FILL_EXPIRY;
// A pool's ring keeps at least 16,384 seconds. A window that starts earlier than that may be gone, so an order still
// not completed this many seconds after its fill second voids without a query.
const PX_FILL_REACH = 16000;

// Rule H, the fill of a two-step entry: (answers, covered). A reply answers the order only as historical evidence for
// exactly `fillAt`, served at or after that second; it covers the order when its short window was healthy, and then
// `e.short` is the fill's reference price.
fun px_fill_evidence(e: Evidence, fillAt: int): (bool, bool) {
    val answers = (e.flags & ORACLE_FLAG_HISTORICAL) != 0 && e.at == fillAt && e.servedAt >= fillAt;
    return (answers, answers && (e.flags & ORACLE_FLAG_SHORT_OK) != 0);
}
