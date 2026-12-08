# TONSWAP Indexer Roadmap

## Durable-ledger deployment readiness — 2026-10-06

`GET /api/indexer/v1/ledger/readiness` is a read-only deployment gate for native
testnet (globalId -3) and mainnet (globalId -239). HTTP 200 uses `tonswap-native-ledger-readiness-v1` with exact manifest
service/release identity, the pinned compiled JS/SQL hashes, the full durable
database release identity and canonical ISO `checkedAt`. The actual configured
PostgreSQL namespace must match the generated canonical SQL catalog in one
repeatable-read snapshot. Missing storage, identity/schema drift or changed
compiled files returns HTTP 503. Requests do not initialize storage, enroll
accounts or collect history, and responses cannot be cached. The native release
producer separately qualifies the installed compiled store on its owned native
PostgreSQL runtime before its guard admits this build and endpoint.
ネイティブ台帳の準備状態はテストネット（globalId -3）とメインネット（globalId -239）で確認できます。

## Current design

The current service has one reviewed manifest and one locally configured liteserver pool. All mainnet, testnet and localnet peers are supplied through an absolute local global-config path or explicit inline peer list. Testnet is the default network. There is no HTTP provider, remote peer discovery, static address registry or opcode file loading. Native release metadata and deployment/code bindings come only from the manifest; opcodes are bundled.

Current reads pin one monotonic network-authenticated head. Account responses include real shard-block anchors and creation times. The source shares only active identical queries and bounds cancellation, retries and hedges. Current balances contain GRAM plus all manifest tokens with exact atomic values and explicit ok/not_deployed/unavailable states. No failed token read becomes zero. A single HeadFeed drives shared SSE refreshes. Completed getter/balance caches are absent; snapshot reuse is explicit, bounded and keeps its original asOfSeqno. Time-dependent Governance reads require a fresh snapshot.
時刻に依存するガバナンスの読み取りでは、毎回新しいスナップショットを取得します。

The public surfaces are the current OpenAPI contract: balances, paginated activity, current account state, pinned readFresh, runGetMethod, selected product snapshots, candles, contracts/service identity, health and the two local-source JSON-RPC mounts. Durable owner ledger, discovery and historical market routes provide separately qualified evidence. Removed balance/asset aliases, payload construction, swap-list, Options/Perps/DeFi snapshot and multi-getter batch routes have no compatibility aliases. Activity hints never certify settlement.

REST failures are flat `{error,code}` with honest status and no-store; 429/503/504 include Retry-After. Route deadlines propagate aborts: getter/balance/JSON-RPC 5s, snapshot 10s and fresh batch 18s. The limiter authenticates the edge key plus visitor IP, otherwise uses the raw socket; forwarded-for headers have no authority. The reviewed nginx template preserves application errors and SSE, blocks operational routes and supplies only the static unavailable-backend 503. Enabled BOC sends use one attempt on the same chain source.

## Persistence and publication

Bounded in-memory activity maps and optional manifest-scoped snapshots support UI history and diagnostics. They do not supply settlement proof or durable exports. PostgreSQL retains original physical transaction chains, archives, qualified wallet identities, owner checks and immutable published projections. First-release deployments start from a fresh canonical schema; no old-schema fallback, inferred projection scope or automatic migration exists.

Each physical account gets its own page allowance and cross-process lock. Exact linked history reaches genesis independently of the observation boundary. Owner cycles acquire one head and refresh every relevant physical account at that boundary. The owner check stores server checkedAt, the chain boundary, head vector, pending accounts and current/published bindings. Every previous graph account must be present with equal-or-later LT (exact hash at equal LT), and every prior resolved binding must stay resolved before publication. A failed refresh preserves the prior generation. An eligible unchanged-head check writes only its mutable check, without history/project work.

The exact-ledger-v21 fingerprint includes economic events, represented physical scope, related account address/role/history completeness and stable issues. Related generation IDs, observed heads, timestamps and mutable refresh diagnostics are excluded. Current uncursored pages merge the latest completed check only for their matching publication; continuation cursors retain immutable snapshots. Positive evidence needs exact covered transactions. Absence-based conclusions additionally require current-boundary coverage, never just stored historyComplete. Confirmed regression counts are alarms and do not substitute for the input rule.

Ordinary ledger pagination uses immutable generation-bound cursors, exact network/owner/date bounds and limits 1–500. Activity history uses page numbers (default 10) with bounded retained pages. Market ledgers and perps ranges retain their own proof scope; a complete requested perps interval never claims all-history completeness. Raw evidence and previously published generations have no automatic deletion policy.

## Scheduling and operations

The priority scheduler has 2–8 workers (default 3), reserves a foreground slot and coalesces running requests into one follow-up. Retry backoff is 2–60s. A 30s sweep revisits watches requested within 15min or unresolved; startup physically prewarms current manifest singletons and spot pools. Each account retains its own history-page allowance. Worker SQL capacity is workers × 5 + 4, separately from 10 read connections. Perps collection/sweeps are isolated from read/admission work and retain their bounded queue, persisted 5–300s backoff, cross-process locks and 15-minute active-generation expiry.

Configuration validates before listen; the listener opens before chain/database/native initialization. Health reports actual component state; compiled ledger readiness authenticates the exact build, release, canonical schema and read permissions. Connection failures retry without resetting data; catalog/identity conflicts remain unavailable. Disk monitoring starts unknown/critical and skips snapshot writes unless ok. Snapshot serialization and logging are bounded asynchronous work. Runtime metrics expose chain and event-loop health, phase/I/O timings, scheduler depth/age, pool wait, database size and first-publication latency.

Current validation is Node 22, offline package-owned scripts/typechecks, whole-suite gates and isolated native PostgreSQL 16 tests under INDEXER_TEST_DATABASE_URL. test:ledger runs with only PATH and LANG. The native readiness body, build hash inputs, SQL identities and exported store surfaces remain a cross-repository contract.

Start the qualified indexer and verify its manifest, release header and ledger readiness before switching the web origin. Verify web and platform readback for the same release. Follow the rollback checklist if any component fails acceptance. Operational latency, peer reliability, disk capacity and live qualification require release-session evidence.

## Retained product qualification

The following requirements define exact current contract evidence independently of the read/API refactor.

## Current T3 referral identity

The first-release T3 ledger requires the mandatory invitation reference in MINT,
REDM and collateral-deposit notes, the inline inviter in the burn application,
and the current Hub referral state reference. Old wire/storage layouts remain
unsupported. Historical redemption proof and owner continuation must retain the
original inviter. Qualified mint/redemption settlement exposes that original
`referrer` (nullable); it never infers a sponsor from current registry state.

Run `npx tsx src/scripts/ledger-current-t3-test.ts`,
`npm run test:current-t3-evidence`, `npx tsc --noEmit` and
`npx tsx src/scripts/openapi-test.ts`. Captured discovery bytes are immutable.

The Hub referral-state decoder also requires the inline completed-user-mint
dictionary and validates every archived key, finalized journal, and receipt
identity. `npm run recapture -- <contracts> <web>` records the current T3
producer outputs and their source bindings.

### Native message bodies and fees (2026-09-18)

The ledger reads every message body as its business body, and token receipts are
TEP-74 transfer notifications and internal transfers. Exact messages, original
BOCs, qualified historical code/state and physical wallet balance transitions
remain mandatory for product settlement.
Current TVM12+ `extra_flags` is metadata even where an SDK/provider calls its
serialized field `ihrFee`/`ihr_fee`. It must never be added to native expenses.
The native terminal tests cover this boundary. Full current
Perps/RiskVault journal decoder integration and new deployment qualification
remain open until their exact sources and original state captures close.

### Current Governance snapshot

The current `/api/indexer/v1/governance/{governance}/snapshot` endpoint is bound to the manifest Governance singleton and code. One fresh head authenticates original active account storage and `get_params` for all three classes. The decoder reads current locks and proposals; it rejects the retired Voting layout. Pages scan at most 64 uint32 IDs against the authenticated monotonic counter. Absent allocated IDs are pruned with unknown removal reason, while IDs at or above the counter were never allocated. The endpoint cannot establish historical completeness or target execution.

Proposal close, delay and expiry follow the current class parameters and chain time, including the strict `now > expiresAt` expiry cutoff. A closed proposal may still need a permissionless advance; queued status is never payment or target execution. Missing original state, mismatched code/head or a failed getter makes the whole page unavailable. Completed snapshots are not reused. The API shape and original native default/x6 qualification are documented in README and OpenAPI.

### Current two-pool Spot evidence

`POST /api/indexer/v1/spot/operation-evidence` also accepts `kind: route` for
manifest-installed A→T3→B routes. The exact reviewed transfer body and resolved
source-wallet first-hop LT/hash select a bounded original causal graph. Both
pools, the coordinator and all token wallets retain current manifest/same-head
identity binding. The route response uses `tonswap-spot-route-evidence-v1` and
returns original owner dispatch, transaction and account-state cells; it does not
classify settlement. Consumers independently verify both reserve boundaries,
physical input and final output/refund credits. Intermediate T3 returned to the
owner is a refund, not successful delivery of B. Missing evidence and exhausted
work/size bounds remain explicitly incomplete.

Current T3 paired-mint and reserve-swap consumers use the same bounded operation-evidence transport. Pairs carry both immutable deposits and source first hops; the UI separately reviews bind, seal, accept, unlink and refund actions. Reserve swaps preserve exact output/minimum and use physical reserve credits. Partial wallet requests retain funded claims and require authenticated closure for unsent legs. Current hub membership, original owner dispatch and physical output remain independent checks.
