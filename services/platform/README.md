# TONSWAP platform service

Node.js/TypeScript service in `ton-indexer/services/platform` for public price observations and optional wallet notifications. Trading and browser-local tax reports must remain usable when this service is unavailable. This service has no transaction submission, tax-record upload, income-record storage, or client-supplied chain-event endpoint.

## Run and verify

Requires Node 22.12+ and PostgreSQL 16+. Install with `npm ci`, copy `.env.example` to `.env`, supply the encryption key, then:

```sh
npm run verify
node --env-file=.env dist/migrate.js
node --env-file=.env dist/main.js
```

`PLATFORM_MODE=all` runs API and durable workers; `api` and `worker` run separate processes against the same database. Migrations are an explicit deployment step; the migration creates what is missing and can run again. Both the migration and the service refuse a database whose platform tables are not exactly the schema's (a table left by an earlier schema keeps its old columns under `CREATE TABLE IF NOT EXISTS`), naming each table and what differs, and change nothing. The check applies the schema to a scratch schema inside a rolled-back transaction, so the database role needs the right to create a schema. `npm run verify` typechecks, runs tests against PGlite's PostgreSQL engine, and produces `dist/`. Tests mock external services; no paid API keys or real browser subscriptions are required. A real Frankfurter v2 request was also checked during development. No real push delivery or production rollout is implied by the mock tests.

`npm run test:native-ledger` repeats the current native ledger consumption and persistence regressions, and the races between a logout and a device registration, against an owned temporary native PostgreSQL 16 cluster. Set `TONSWAP_POSTGRES_BIN_ROOT` to its binary directory when needed. The script uses a random loopback port and its own disposable test database. Current T3, DLMM, Perps, Options and Launchpad records use explicit bounded schemas and the maintained original native captures; retired product formats are refused. Financial notices require the published physical cash movements and exact transaction references. Claims, accounting allocations and SENT statuses never establish received cash. Pending projections remain unresolved; completed requests retain their notification identity and read state across publications. Run `npm test -- test/currentLedgerNative.test.ts test/ledgerWorker.test.ts test/notificationDiscovery.test.ts` for the embedded-database gate, plus `npm run typecheck`. Synthetic heads and transport namespaces do not qualify public consensus or deployment admission.

The initial migration creates sessions/challenges, preferences, encrypted device subscriptions, rules with durable monitoring observations, inbox events, source checkpoints, quote caches, immutable historical source revisions and leased jobs. Apply the complete current schema before starting the matching API, worker and frontend release. Startup verifies the price-monitoring relation; saved rules cannot fall back to an older response format. Use a dedicated database role. Back up PostgreSQL and `DATA_ENCRYPTION_KEY` separately; changing the encryption key without re-encrypting saved subscriptions makes those devices unusable.

## Static frontend and deployment

The frontend reads the platform URL from the same canonical release manifest as the API, for example `https://test.tonswap.org/api/platform`. The reviewed reverse proxy, `deploy/nginx.conf` (`location /api/platform/`), strips that exact mount and forwards to `127.0.0.1:18787/`; it must preserve request and response `x-tonswap-release` headers and overwrite forwarded client addresses. A release whose manifest names another platform path needs the same change to that `location`; no separate frontend platform URL override establishes identity. Run the API with `HOST=127.0.0.1`, `PORT=18787`, `TRUST_LOOPBACK_PROXY=1`. Only the exact IPv4/IPv6 loopback proxy addresses are trusted; direct untrusted peers cannot choose their forwarded identity. `deploy/tonswap-platform.service` is a systemd template; set its user, Node path, checkout path and protected environment file to actual host values before installation.

Cookies are HttpOnly, Secure, `__Host-` prefixed, path `/`, and SameSite=Lax by default. For a separate HTTPS API origin set `COOKIE_SAME_SITE=none`, `PLATFORM_URL`, and exact `APP_ORIGIN` values; the frontend must send credentials. Third-party-cookie restrictions can still prevent this topology, so the same-origin proxy is preferred. Origins are exact, credentialed CORS is explicit, and every authenticated mutation requires Origin, `X-CSRF-Token`, `X-Wallet-Address` and `X-Wallet-Network`. The wallet headers must equal the cookie session, preventing a delayed request from crossing a wallet/session change.

`ALLOW_INSECURE_LOCAL=1` enables an explicitly named development cookie and HTTP only for localhost URLs. It must not be used for public deployments. Browser push enrollment requires the frontend's stable HTTPS origin and dedicated `/notification-worker.js`. On iOS the app must be launched after Add to Home Screen. Embedded/unsupported browsers retain the inbox path. Successful permission and browser subscription are insufficient: the server registration must complete before the UI shows enabled.

`Dockerfile` supplies an unprivileged runtime. `compose.yaml` provides PostgreSQL, one-shot migration, API and worker for local smoke/staging setup; set `POSTGRES_PASSWORD` and `.env` first. Its Docker bridge API has proxy trust disabled, so requests forwarded through the bridge share that peer's rate budget. Use the native loopback/systemd topology above for production per-client proxy limiting, or explicitly design a separately reviewed trusted-proxy topology. PostgreSQL is not published by the compose stack. No deployment or purchase is performed by these files.

The first-release browser runner also starts this exact production `dist/main.js` in API-only mode against an owned temporary native PostgreSQL 16 cluster. It uses an ephemeral encryption key/database password, the resolved loopback UI origin, the exact explicitly supplied UI manifest snapshot, empty testnet asset mappings, and no VAPID, worker, indexer endpoint or provider credentials. Frankfurter remains a real read-only provider; absent prices return null/unavailable. `PLATFORM_INSTANCE_ID` is an optional UUID exposed by health so the supervisor verifies the exact API instance. This local navigation proof does not establish public provider, governance, ledger-worker or push delivery readiness.

## Configuration

`DATABASE_URL`, `DATA_ENCRYPTION_KEY`, `INDEXER_API_KEY`, `TON_RPC_API_KEY`,
`COINGECKO_API_KEY` and `VAPID_PRIVATE_KEY` each accept exactly one source: their
inline value or the corresponding `NAME_FILE` absolute path. Setting both is an
error, including an empty inline value. A selected empty, missing, unsafe or
unreadable source stops startup; there is no fallback. Leave both settings unset
for an optional credential. Remove empty optional placeholders; when selecting a
file, remove the corresponding inline setting entirely.

Files must be regular, single-link, owned by the service process UID and private
to that owner, with 1..65536 bytes of valid UTF-8 and no NUL. Final-component
symlinks and files whose identity or metadata changes while reading are refused.
The reader preserves spaces, newlines and a UTF-8 BOM. It does not trim database
URLs or keys; existing consumer validation still applies, including the VAPID
pair check. Supply each file with the same text previously configured inline.
Temporary read buffers are wiped best effort; JavaScript strings and active
consumer keys remain in memory. Errors identify only the setting, not its path
or contents.

The migration command reads only `DATABASE_URL`/`DATABASE_URL_FILE` before
creating a database pool. It does not require encryption or VAPID configuration.
For systemd credentials, configure each `NAME_FILE` with an explicit service
credential path (for example a unit's `%d/<name>`); the application does not
discover sources from `CREDENTIALS_DIRECTORY`. Verify that the selected service
UID can read the private file. This interface does not provision credentials or
change a service, key or custody policy. Preserve the existing encryption key
and VAPID private/public pair when changing their source.
The supplied Compose template explicitly sets inline `DATABASE_URL` for its
migration, API and worker; leave `DATABASE_URL_FILE` unset in that template.

Run `npm test -- test/secrets.test.ts test/config.test.ts` and `npm run typecheck`
for this boundary, followed by the ordinary `npm run verify` release gate.

| Setting | Purpose |
| --- | --- |
| `DATABASE_URL` | Dedicated PostgreSQL connection string |
| `DATABASE_TLS`, `DATABASE_CA_FILE` | `verify` or `off`, as the indexer's `INDEXER_DATABASE_TLS`: `verify` encrypts and verifies the server certificate and host name (against the absolute PEM path `DATABASE_CA_FILE` when set, else the system authorities). Unset, it is `verify` for a database on another host and `off` on this host (loopback or a Unix socket). A URL with its own TLS parameters keeps them and cannot be combined with these. The Compose template sets `off` for its private-network database, so it serves testnet only: when `NETWORKS` includes mainnet a database on another host must use verified TLS, and `off` or a URL `sslmode` other than `verify-full` is refused at startup. |
| `DATA_ENCRYPTION_KEY` | Base64 32-byte AES-GCM key; generate with `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"` |
| `APP_ORIGIN` | Comma-separated exact allowed frontend origins |
| `PLATFORM_URL` | Public service URL, including proxy prefix when used |
| `NETWORKS` | `testnet`, `mainnet`, or both; only enable networks with valid deployment identities |
| (mainnet) | With `mainnet` in `NETWORKS` nothing that differs between networks has a default: start-up refuses, naming the setting, unless `APP_ORIGIN` lists https origins and `PLATFORM_URL` and `TON_RPC_URL_MAINNET` are https on public hosts without a `test`/`testnet` label, `ALLOW_INSECURE_LOCAL` is unset, `INDEXER_RELEASE_MANIFEST` names the mainnet release and `INDEXER_URL_MAINNET` is that release's indexer. Wallet discovery, DEX and governance reads all send and require the release's `x-tonswap-release`. |
| `INDEXER_URL_TESTNET`, `INDEXER_URL_MAINNET` | Authoritative indexer base including `/api/indexer/v1` |
| `INDEXER_API_KEY` | Optional server-to-server bearer credential |
| `TON_RPC_URL_TESTNET`, `TON_RPC_URL_MAINNET` | Configured JSON-RPC endpoint for unknown wallet code public-key resolution |
| `TON_RPC_API_KEY` | Optional RPC key; never sent to the browser |
| `INDEXER_RELEASE_MANIFEST` | Absolute path to the exact release manifest; mandatory for API request identity and binds DEX markets, roots, code hashes, precision and indexer URL |
| `COINGECKO_API_KEY`, `COINGECKO_TIER` | Optional explicitly dated historical archives only; never current DEX pricing |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | All three or none; generate keys with `npx web-push generate-vapid-keys --json`; subject is `mailto:` or HTTPS |
| `ASSET_VALUATION_PATHS_JSON` | Optional listed-asset bindings for the explicit historical-anchor endpoint; ignored for current prices |
| `SESSION_HOURS` | 168 default, maximum 720 |
| `POLL_SECONDS`, `PRICE_SECONDS` | Wallet polling 30s default; current DEX price scan 15s default/minimum. Longer explicit intervals let the 30s observation expire between scans. |
| `WORKER_CONCURRENCY` | Jobs a worker runs at once: 4 by default, 1 to 16. A job is leased as soon as a place is free, so one worker carries about `WORKER_CONCURRENCY × POLL_SECONDS ÷ seconds per wallet poll` wallets (about 1,200 at 0.1 s per poll with the defaults). Beyond that, polls run late in due order and none is skipped; `workerLagSeconds` in health shows how late. The PostgreSQL pool holds `8 + WORKER_CONCURRENCY` connections. |
| `RETENTION_DAYS` | Inbox retention 90 days by default |

## Public API

Every data, authentication and mutation request requires
`x-tonswap-release: <manifestHash>` from the installed browser manifest. The API
freezes its identity from the validated `INDEXER_RELEASE_MANIFEST` at startup.
Missing server identity returns `503 release_unavailable`; a missing, malformed
or different request header returns `409 release_mismatch` before body parsing,
session lookup, database access or provider calls. Only exact GET/HEAD
`/v1/health` is exempt; genuine allowed-origin CORS preflights terminate separately.
Responses advertise the configured hash and CORS permits and exposes the header.
The browser checks response identity before interpreting status or body and must
not turn a mismatch into cached price data. Restart with the new validated
manifest when changing releases; never route retired clients to the current API
as a compatibility path.

All amounts/rates are decimal strings; missing observations are null. `status: available` means an observation exists, not that it is fresh. Check `stale`, `observedAt`, `observationDate`, `requestedDate`, source and issues. Identity conversion USD/USD=1 is mathematical identity; no stablecoin or test token is assumed to trade at $1.

| Endpoint | Response |
| --- | --- |
| `GET /v1/health` | DB readiness, worker heartbeat, `workerLagSeconds` (how long the oldest due job has waited), failed delivery count and configured provider capabilities |
| `GET /v1/capabilities` | Enabled networks, categories, rule defaults, indexer/governance availability, `taxDataAccepted:false` |
| `GET /v1/currencies` | `{currencies:[{code,name}],source,stale}` |
| `GET /v1/assets/search?network=testnet&q=USDT` | Release-bound DEX asset catalogue and explicit quote denomination; no external listings |
| `GET /v1/rates?base=USD&symbols=JPY,EUR,BTC,XOR,GRAM&network=testnet&date=YYYY-MM-DD` | `{base,requestedAt,quotes,issues,historicalFx?,historicalPrices?}` |
| `GET /v1/rates/revisions/<sha256>` | Immutable public daily FX revision `{revisionId,evidence}` |
| `GET /v1/ptax?currency=USD&date=YYYY-MM-DD` | Direct Banco Central daily BRL buy/sell quotations, request identity and freshness |
| `GET /v1/ptax/revisions/<sha256>` | Immutable public Banco Central source revision `{revisionId,evidence}` |
| `GET /v1/prices?ids=bitcoin,ethereum&vs=usd&date=YYYY-MM-DD` | `{currency,requestedAt,quotes,issues,historicalPrices?}` |
| `GET /v1/prices/revisions/<sha256>` | Immutable public daily CoinGecko revision `{revisionId,evidence}` |
| `GET /v1/prices?network=testnet&assets=0:<root>` or `/v1/dex-prices` | Exact release-bound T3 pool quotes, observed head, source and evidence |
| `GET /v1/asset-valuations?network=testnet&assets=native,0:<root>` | USD monetary fields remain unavailable; `dex` contains correctly denominated pool quotes |
| `GET /v1/historical-anchor?network=mainnet&asset=native&at=<timestamp>` | `{network,assetId,anchor}` for an explicitly configured listed asset |
| `GET /v1/historical-anchor/revisions/<sha256>` | Immutable public provider revision `{revisionId,evidence}` |

FX quote: `{symbol,rate,observedAt,observationDate,requestedDate,source,providers,providerObservations?,stale,status,precision}`. Source is `identity` for dated same-currency conversion, `frankfurter-v2`, `coingecko`, or `unavailable`. Frankfurter v2's aggregate date and the component observations are distinct: `providerObservations` retains each source key, date, rate and exclusion flag; `providers` contains included keys. Earlier observations are explicitly identified. Current daily FX becomes stale after 96 hours; precise trading/intraday FX is not claimed.

Current token prices come only from the manifest-bound TONSwap DEX. `GET /v1/prices?network=testnet&assets=<canonical roots>` returns `currency:'T3'`, the exact `quoteAssetId`, release identity and per-asset decimal prices with `source:'tonswap-dex'`. One current-head native indexer batch verifies release and pool/root code pins (account calls ask for `code: "hash"`, so the indexer returns each proven code root's hash instead of its BOC; the DEX batch shrinks from about 224 KB to about 35 KB), exact `get_pool_info` identity/wallet profile and `oracle_evidence(0)`. Indicative prices use the median of the covered 5-minute, 30-minute and 2-hour TWAPs, scaled as whole T3 per whole token at 1e9 for every token precision. All four current oracle health/coverage flags must be present; the pinned pool enforces depth health during the covered windows. Evidence retains the original PoolId and 904-bit oracle BOCs (served time, queried time, flags, spot and three window prices, and the two book depths), exact ratio and head time. The oracle's served time must equal the pool account's authenticated shard-block time at that head (`evidence.poolShard`), which can precede the masterchain head by a few seconds because the getter runs on the pool's shard state. The head, the pool shard block and the query must be at most 30 seconds old. This evidence does not establish completed trades or guaranteed execution amounts. No external current-price requests or old external spot-cache fallback exist.

Startup validates the complete current native manifest: `T3Hub`, each token's
`masterCodeHash` and `walletCodeHash`, current spot wallet budgets, vendor assets,
campaign, `supplyBase` and the unique `orderKeeper`. The canonical manifest hash
covers all fields, including instruments the DEX display does not price. Token
roots and code pins must match their declared roles; spot precision and profiles
must agree with the token binding. Obsolete `T3Root`, global wallet templates and
old manifest shapes are rejected. `INDEXER_URL_TESTNET` or `INDEXER_URL_MAINNET`
may be omitted to leave DEX pricing explicitly unavailable without fetching.
Every supplied indexer URL must belong to the manifest network and equal its
canonical HTTPS `/api/indexer/v1` endpoint, even if the other network is disabled. Run
`npm run verify` in this directory after changing these bindings. Native-fixture
startup tests use explicitly synthetic testnet URLs and do not prove a deployed
release or live price readiness.

The manifest selects the available token/T3 pools. Testnet roots do not establish USD value. Monetary USD fields stay null; the `dex` member carries T3 quotes separately. GRAM and other unconnected assets remain unavailable. A T3/T3 identity is not a market observation.

Target alert definitions must include `currency:'T3'`, canonical `quoteAssetId` and `releaseManifestHash` from the DEX catalogue. API admission, database storage, worker evaluation and notification text preserve that binding. Clients must display the denomination and send it explicitly; a previous USD-form request is rejected instead of silently becoming a T3 threshold. No current external listed-asset alerts are supported.

Explicitly dated historical requests retain the original source observations, immutable revisions and decimal precision. They cannot substitute for a current DEX quote. Fiat FX remains a separate Frankfurter source. Current BTC/XOR/GRAM USD conversions are unavailable without DEX evidence establishing that denomination.

## Proofs of data isolation, sessions and secrets

`npm run verify:lean` proves the statements below with Lean 4.36.0 (install [elan](https://github.com/leanprover/elan); `formal/lean-toolchain` names the version; no Lean library is needed). `scripts/formal` reads `src/*.ts` and `migrations/001_init.sql`, writes them as Lean definitions and stops at any statement, SQL form, route or library call it does not model, so the theorems in `formal/` are about the source as it is. The runner accepts no warning and no axiom but Lean's own three. `npm run test:lean` checks the model itself: every SQL statement against PostgreSQL alone, pairs of them in two open transactions (with `PLATFORM_TEST_DATABASE_URL`), whole programs against the running service step by step, and the byte layouts against `node:crypto` and the wallet contracts. It also changes the real source in more than forty ways, each of which the gate must refuse, and in a few harmless ways, which it must accept. CI runs both.

| File | What holds, for every request, answer and interleaving |
| --- | --- |
| `Isolation`, `Account` | Every route that reaches the database begins with `authenticated`, and each that is not a GET asks for the origin, the wallet and network headers and the CSRF token; only health and signing in do not. Every statement such a route can send reads, changes or locks only rows of the session's wallet and network, or shared rows without user data; a price rule that is deleted takes its own monitoring with it, and nothing else. The two exceptions are the logout, which goes by the session's own identifier, and the registration of an endpoint, which is below. Statements on user tables exist only in `store.ts` and `worker.ts`. |
| `Sessions` | A session exists only because one unexpired challenge of the same wallet, network and domain was consumed, and no challenge is consumed twice, whichever requests race. Revoked and expired sessions authenticate nothing. |
| `Checks`, `Bytes` | An accepted wallet proof had the expected domain and challenge, a time within the window, an address derived from its state-init and a 64-byte signature by the wallet's key; the signed message is injective in workchain, address hash, domain, timestamp and payload, so the signature belongs to that login alone. The key is read where V1R1 to V5R1 wallets keep it. `decrypt` gives back what `encrypt` was given and refuses everything else, including shortened values. A secret file is read only if it is regular, has one name, belongs to this user alone and did not change meanwhile. |
| `Service`, `Delivery` | After a logout no active device refers to that session. An endpoint has one device, whose wallet is that of the session it names; taking it over needs the same browser keys. A notification is sent only after a check, in one transaction with the job's lease, that this exact registration is still active and belongs to the notification's wallet and network. |
| `Flow` | The session token, challenge, CSRF token, device keys, encryption key, API keys, VAPID private key and database URL reach only the places listed with each of them in `scripts/formal/flow.ts`. Two runs that differ in one of these values, and in no listed outcome, show the same in every log line, answer, error, stored value and request. A new place, or an entry that nothing uses, stops the gate. |

What the theorems assume, and name as hypotheses: Ed25519 signatures cannot be forged and AES-256-GCM is correct and authentic; SHA-256 has no collision on the messages considered; random challenges do not repeat; the clock is past 1970-01-01 00:05. Trusted without proof: Lean's kernel, `scripts/formal`, PostgreSQL's READ COMMITTED semantics as `formal/Sql.lean` and `formal/World.lean` describe them, and the libraries. The states are those reached from an empty database that only this service writes. Not covered: CHECK constraints, and foreign keys but for `ON DELETE CASCADE`, which the model follows (the database may refuse more than the model), timing, that a library call failed at all and the code or status it failed with, what a provider does with the key it is given, the browser, and anyone who holds the database or the encryption key.

Two limits follow from the design rather than from a gap. The check before a delivery cannot hold off a change that commits while the push provider is already being called, for at most the 10 seconds of that call, and the provider may keep an accepted message for its TTL of an hour. And whoever knows a browser's endpoint learns from `push_key_mismatch` that it is registered with other keys, though not by whom.

Data of a wallet after it signs out: its session is revoked and the devices of that session are retired at once; the devices are deleted 30 days later and the session 30 days after it would have expired; challenges go a day after they expire, finished jobs after 14 days, notifications after `RETENTION_DAYS`. A device registered under an earlier session of the wallet keeps receiving until it is removed or its own session signs out. Preferences, price rules and the wallet's ledger checkpoint have no expiry, and while an alert category stays on the worker keeps following the wallet: turn the categories off and delete the rules to stop that.

## Wallet verification and private API

Request `POST /v1/auth/challenge` with `{address,network}`. The nonce is bound to canonical wallet, network and requesting origin domain, expires in five minutes, and is consumed atomically once.

Challenge issuance is limited to 20 requests per requester IP in five minutes through the server's existing socket or explicitly trusted loopback proxy identity. A public wallet address does not have a shared issuance quota: requests from one IP cannot exhaust another IP's ability to obtain a challenge for the same wallet. New challenges do not revoke earlier unused challenges. This does not change signature verification, expiry, domain/network binding or atomic replay protection. `npm test -- test/challengeAdmission.test.ts` exercises real database issuance, release/origin admission, separate requesters, throttling and proof/replay behavior; `npm run verify` runs the complete platform checks.

Supply the challenge's `payload` to TonConnect's proof request, then post to `/v1/auth/verify`:

```ts
{address, network, publicKey, walletStateInit,
 proof:{timestamp,domain:{lengthBytes,value},signature,payload}}
```

The server derives the address from state-init, matches recognized wallet code before extracting its public key, verifies domain byte length, signed payload, timestamp, key and Ed25519 signature, and uses only configured network RPC for an unfamiliar wallet code. It returns `{walletAddress,network,expiresAt,csrfToken}` plus the secure cookie. `GET /v1/auth/session` restores that response. `POST /v1/auth/logout` revokes that session and its registered devices. Signing/reconnecting is an explicit notification action and must never be required before a trade. Failure must not disconnect an already reconnected trading wallet.

Every authenticated write sends the captured session's CSRF token and canonical wallet/network headers. Do not substitute the currently selected wallet halfway through enrollment. Reads with wallet headers also reject a mismatched cookie. The frontend cancels pending enrollment and ignores stale results when the connected wallet changes.

| Endpoint | Body / response |
| --- | --- |
| `GET/PATCH /v1/notifications/preferences` | PATCH any subset of `{priceAlerts,activity,governance,walletProtocol}` booleans; returns `{preferences}`; defaults all off |
| `GET /v1/notifications/price-rules` | `{rules}` |
| `PUT /v1/notifications/price-rules` | `{asset,currency,quoteAssetId,releaseManifestHash,enabled,targetPrice,direction:'above'|'below'}` → `{rule}`; exact decimal strings, tagged identity below |
| `DELETE /v1/notifications/price-rules/:id` | Wallet/network-scoped deletion |
| `GET /v1/notifications/inbox?limit=30&cursor=...` | `{notifications,nextCursor}`; stable newest-first keyset pagination |
| `POST /v1/notifications/inbox/:id/read` | Wallet/network-scoped read state |
| `GET /v1/push/config` | Public `{available,publicKey}` |
| `GET /v1/push/subscriptions` | `{subscriptions:[{id,deviceName,active,createdAt,lastSentAt,retirementReason,endpointHash,applicationServerKey}]}`; SHA-256 fingerprint matches the current browser endpoint without returning endpoint secrets |
| `POST /v1/push/subscriptions` | `{endpoint,expirationTime?,applicationServerKey,keys:{p256dh,auth},deviceName?,replacesSubscriptionId?}` → `{id,active:true,applicationServerKey}`; replacement retires only a prior device owned by this wallet/network, in the same transaction |
| `DELETE /v1/push/subscriptions/:id` | Retires one device; other devices keep receiving |
| `POST /v1/push/test` | `{subscriptionId}` → `{queued:true,notificationId,delivery:'pending'}`; queued is not delivered |

Current alert identities are `{kind:'ton',network:'testnet'|'mainnet',assetId:'native'|'<raw token root>'}`. Valid address presentations normalize to the canonical root. A rule must match the authenticated wallet network and the manifest's quote asset/release. Only manifest assets with qualified DEX liquidity support targets. Native GRAM remains identifiable but has no configured token/T3 price market.

A price rule is a target: a positive decimal-string T3 price and an above/below direction. The catalogue and saved rules expose `capabilities:{target}`. Enabling a rule requires a fresh, correctly scoped DEX observation. There are no percentage-change rules: the DEX has no qualified 24-hour history, and no percentage is synthesized from mismatched snapshots.

Editing resets the observation baseline while retaining the cooldown. A first valid observation establishes state without flooding an already-crossed alert. A fresh transition from inside/opposite direction triggers once, with a cooldown of `PRICE_ALERT_COOLDOWN_HOURS` (24, `src/alertTerms.ts`; every rule and `/v1/capabilities` report it as `cooldownHours`, and the web's copy imports it). Remaining outside never repeatedly alerts. Moving inside and crossing again re-arms after the cooldown. Stale/missing/out-of-order prices cannot trigger.

The first-release database schema stores canonical asset identity, `currency`, `quote_asset_id` and `release_manifest_hash`. Monitoring sources admit only `tonswap-dex`. Startup rejects a database missing these columns. A deployment must preserve existing data and explicitly qualify schema changes before switching API and worker; rerunning the initialization script does not upgrade an existing database.

Every returned rule includes `monitoring: {state,checkedAt,observedAt,evaluatedAt,validUntil,source,issue}`. States distinguish disabled rules, a disabled price-alert category, a rule waiting for its first check, active monitoring, stale observations and an unavailable feed. `checkedAt` records the worker's latest attempt; `observedAt` is the price provider's observation; `evaluatedAt` records the last observation applied to crossing detection. These timestamps are not interchangeable. Validity expires at the earlier of the 30-second observation limit and the worker-check deadline (three configured scan intervals, at least five minutes). The browser also expires the status without depending on a successful refresh.

Each attempted rule receives a durable outcome, including a missing price, unavailable provider, invalid scope or stale observation. Repeated cached prices update check time without extending market freshness or re-evaluating a crossing. Failures retain the last valid baseline; a definition edit or price-category transition clears it, retains the notification cooldown and requires a new observation. Rule revisions, scan start times and job leases fence delayed responses. Monitoring persistence, baseline updates and inbox creation are atomic. These states describe price checks; browser push remains a separately verified delivery setting.

## Durable delivery and chain evidence

PostgreSQL jobs use `FOR UPDATE SKIP LOCKED`, 90-second leases, 20-second heartbeats and fencing tokens. Crashed leases are recovered. Inbox insertion, deduplication and delivery-job enqueue are atomic. Transient failures use exponential backoff with jitter; push delivery stops after eight attempts and is visible in health. Recurring source jobs retry indefinitely with backoff. Push 404/410 or expired browser subscriptions retire the device. Browser endpoints/keys are encrypted at rest; sessions are stored as hashes. Endpoint hosts are restricted to supported FCM, Mozilla, Apple and Windows browser push services. HTTPS, no credentials/fragments/custom ports, and connection-time public-IP DNS checks block private endpoint/redirect/rebinding access.

Delivery is at least once: a crash after a push provider accepts but before marking a job done can retry. Stable notification IDs become browser tags so retries replace the same visible notification. Push payloads include a declarative Web Push envelope and service-worker-compatible visible fields. Users can disable individual devices, recover expired subscriptions, and keep the inbox if push is unsupported or unavailable.

Enrollment renews expired browser subscriptions and those bound to an old VAPID key after an explicit user gesture. Browser permission and worker activation waits are bounded and abort on wallet changes; a failed server registration remains incomplete and can be retried. Device fingerprints prevent a remembered wallet/device ID from unsubscribing a different current browser endpoint. `provider_expired` devices display Expired; deliberate disable, logout and replacement display Disabled. The browser's operating system may still deliver a push already accepted before a disable request; queued future jobs check the device's current active state and wallet/network binding.

Wallet polling reads only the configured indexer's durable `/accounts/:wallet/ledger/discoveries` feed. Exact per-wallet publication revisions capture later settlement of requests made before enrollment, without repeatedly widening a request-time window. The first scan uses the earliest active category epoch; later scans resume the last consumed revision. A fixed `throughRevision` and immutable coverage generation pin pagination. Complete root coverage requires a dependency-head check within five minutes; continuation pages retain that original verified boundary. Incomplete indexing, malformed evidence and expired/changed cursors preserve the last consumed revision. Notification insertion and checkpoint advancement share a transaction fenced by the live worker lease.

Current product notifications consume only `currentDlmm`, `currentPerps`, `currentOptions`, `currentLaunchpad`, and current T3 receipt/recovery records. The strict schemas preserve atomic economics and reject retired product records. The indexer qualifies original contract state and physical transfers; the platform binds each record to its owner, original dispatch, request hash, published transaction references and cash movements. A successful request, journal status, allocated fee, retired right or minimum output never establishes received cash.

A current operation is announced only when its publication is confirmed, its pending outputs are zero and every stated owner payment matches a physical movement. Current protected T3 transfers bind their owner boundary and independently published debit/credit references; ordinary project-token transfers require both exact physical legs in the movement itself. LP share deltas and option-right changes remain separate accounting facts. Whole owed recovery retains its unresolved original income classification. Current T3 mint, redeem, refund, reserve swap and failed-burn cancellation notices require their original debit or restoration evidence and actual wallet credit; no obsolete root/receiver contract identity is accepted. T3 credit notices currently require the monitored owner to be the recipient; a request paying another recipient remains without an owner cash-success notice.

Current notices use immutable original dispatch/body identities (or the T3 receipt/recovery identity), preserving deduplication and read state across projection generations. Incomplete current operations do not fall through to generic success. Generic physical transfers remain wallet notices. Links use `/wallet?tx=<encoded indexer txId>` with its opaque LT/hash identity. Raw retired producer JSON remains unchanged under `test/fixtures/` only as historical evidence and refusal cases; it no longer supplies positive reader tests. The maintained native captures and their declared source/provenance limits are exercised by `test/currentLedgerNative.test.ts`.

Governance polling derives the Governance singleton and its exact code hash from the validated `INDEXER_RELEASE_MANIFEST`, and is available only with that release's matching configured indexer endpoint. The removed `GOVERNANCE_CONTRACT_*` environment inputs are rejected; there is no independently selected contract or retired Voting response reader. Requests and responses bind `x-tonswap-release`. The consumer admits only `tonswap-governance-snapshot-v1` with the exact release, network, contract, code/data commitments and a fresh masterchain head. Each page uses `start_id` / `max_scan` request fields and the current `page.startId`, `page.nextStartId`, `page.scanned`, `page.complete` and `prunedProposalIds` response fields. Every allocated uint32 ID in the bounded range must occur exactly once as a live proposal or an explicitly pruned ID; dictionary-page completeness never implies complete history.

A full first scan establishes the baseline. Subsequent new proposals and status changes link to `/earn/vote?proposal=<id>` and retain their original source head, account commitments, proposal timing and action BOC/hash. Lower heads/counters, different commitments at the same head, altered proposal identities, malformed action graphs and stale observations do not advance state. Checkpoints belong to the exact release and retain compact proposal identities rather than copying action BOCs into every polling checkpoint. Known proposals pruned from current storage become unknown; pruning does not identify execution, defeat or expiry. Closed voting does not establish approval, and queueing does not prove execution of target actions. Each notice explicitly retains `targetExecution: unverified`. Inbox insertion and checkpoint advancement share one transaction fenced by the live job lease; freshness is checked again after database contention and after the last awaited checkpoint write, rolling back notices and checkpoints if the observation expired.

Run `npm test -- test/governanceWorker.test.ts test/governanceCurrentNative.test.ts test/config.test.ts test/dexPrices.test.ts` from `services/platform`, followed by its complete `npm run verify` gate, after changing this boundary. The native consumer tests use the actual current indexer snapshot reader over unchanged source-qualified default/x6 Governance states, with synthetic HTTP identities/heads and separately acquired leases for later polling cycles. These fixtures do not qualify public consensus, deployment or background browser delivery.

The worker processes public observations only. It does not claim global tax rules, infer final tax bills, upload local cost basis, or reconstruct unresolved protocol settlement. Operational launch still requires real provider credentials, verified deployed identities/paths, VAPID keys and browser/device checks.

SCCP burn/mint evidence produces wallet/protocol notices about the verified TON-local stage only. The principal and local fee evidence remain in the inbox record; the opposite-chain stage stays explicitly unverified. A TON burn is never presented as destination receipt or a completed bridge transfer.

## Primary protocol references

- [Frankfurter v2](https://frankfurter.dev/) — current/historical daily FX and expanded source observations.
- Explicit dated [CoinGecko historical data](https://docs.coingecko.com/reference/coins-id-history).
- [TON proof verification](https://docs.ton.org/applications/ton-connect/how-to/ton-proof).

### VAPID registration binding

API and worker startup verify that the configured canonical P-256 public and
private keys form one signing pair. A malformed scalar or mismatched pair fails
before push is advertised as available or users can register devices. Diagnostics
contain configuration names only. This local check does not prove provider
acceptance, correct contact details, or real browser delivery.

Every subscription and queued delivery carries the exact canonical, unpadded base64url P-256 `applicationServerKey` supplied by the browser’s `PushSubscription.options.applicationServerKey`. Enrollment and test delivery reject a different current service key with HTTP 409 `push_key_changed`; enrollment never assigns today’s key to an unverified browser endpoint. Device reads return the public binding with the endpoint fingerprint, without exposing endpoint URLs or encryption secrets.

The browser shows Enabled only after the browser, saved registration and current configuration keys agree. Refresh performs reads only. Renewal requires an explicit user gesture and may unsubscribe the old browser endpoint, subscribe with the current key, then register that actual binding. A config-read/POST rotation leaves setup incomplete and refreshes delivery settings; inbox and read state remain available.

The worker retires a proven old-key registration as `vapid_key_changed` before provider transport. Other HTTP 403 failures retain normal retries. Before and after sending, the worker verifies its lease and the exact captured registration identity, public key, wallet and network. A late response cannot stamp or retire a replacement registration. The inbox remains authoritative even when push cannot be sent.

This is the canonical first-release schema, including required `platform_subscriptions.application_server_key` and delivery payload key. There is no old-format reader, key inference, migration adapter or legacy signing-key ring. Deployment must initialize/qualify this schema before starting the matching API and workers; an old database is not made compatible by rerunning `CREATE TABLE IF NOT EXISTS`. Stop old-key workers before a coordinated key rotation; enroll affected devices again. This source update does not deploy, reset any live data or prove real OS delivery.

The binding follows [RFC 8292 sections 4.1–4.2](https://www.rfc-editor.org/rfc/rfc8292.html#section-4.2): a restricted subscription must use its registration key, and key replacement requires a new subscription.

### Wallet-event enrollment boundaries

The canonical fresh schema requires separate `activity_enabled_at` and `wallet_protocol_enabled_at` columns. Each false-to-true category transition records a new activation epoch; repeated enables and unrelated preference edits preserve it. Disabling clears that category’s epoch. Enrollment, preference updates and recurring job scheduling commit together, with consistent job-identity-before-preference locking. Advisory transaction locks protect recurring dedupe identities even before a job row exists; workers and enqueue use the same identity lock. No previous-format reader or timestamp inferred from `preferences.updated_at` is supported. This schema change is a coordinated API/worker deployment input, not an instruction to reset an existing database.

A first wallet scan uses the earliest active category epoch even after a delayed worker start. Inbox insertion checks the individual category epoch again, and queued push delivery checks it before transport, so a later category enable cannot admit older events from another category’s polling window. Re-enabling starts a new epoch and re-evaluates candidate revisions against each current category boundary. Activation and indexed transaction timestamps use whole seconds: events in the activation second are eligible; this does not establish millisecond ordering.

Ledger events remain anchored to original requests, while discovery order and notification stage time are explicit independent fields. The indexer atomically records a revision when an owner's published event evidence changes. Initial discovery includes publication at/after enrollment or canonical chain evidence reaching enrollment; every later revision is cursor-addressable even when its request and settlement timestamps are old. The worker uses the latest **required chain transaction for that particular qualified stage**, rejects future/contradictory/unbound time evidence, and retains both `requestOccurredAt` and `stageTransactions` in the inbox evidence alongside discovery revision/generation/publication time. A later publication cannot substitute its time for the original required chain evidence. Publication is never invented as a confirmation timestamp. Existing stable source-event keys preserve deduplication and read state across rebuilt owner projections.

The matching indexer fresh schema/API and platform worker must be released together. No old time-window reader or checkpoint adapter is provided. Missing discovery support fails visibly and retries while ordinary trading remains independent. This implementation neither resets a database nor enrolls devices. Real desktop and installed-iOS background delivery, production HTTPS origin/manifest/worker configuration and provider credentials remain separate release checks.

Focused regressions are `test/notificationDiscovery.test.ts` (actual indexer SQL and route through the notification worker/store), `test/notificationEvidence.test.ts`, `test/notificationEnrollmentBoundary.test.ts`, and `test/currentLedgerNative.test.ts` plus `test/ledgerWorker.test.ts`. Native financial timestamps remain unchanged; persistence tests explicitly choose an enrollment boundary before their original evidence. Separate synthetic current records exercise transport and worker scheduling only.

### Receita ordinary foreign-work conversion tables

Public `GET /v1/receita-work-rates?month=2025-06` returns the selected **receipt-month Compra** rate from Receita's official [2025](https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda/tabelas/conversao/2025) or [2026](https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda/tabelas/conversao/2026) table. `GET /v1/receita-work-rates/revisions/:id` returns its immutable original UTF-8 HTML, hash, source/year/month identity, fetch/expiry times and exact original Compra/Venda cells. The table already applies the previous-month statutory reference: callers select the actual receipt month without another shift. Compra is the selected work-income rate; this endpoint is not a PTAX trade-date, foreign-investment, deduction or arbitrary origin-currency converter.

`available`, `missing` (a blank monthly row) and `unavailable` (no valid source response) are distinct; missing rates remain null. Six-hour cached observations can be marked stale after refresh failure. Existing archived historical bytes remain available and locally replayable after cache expiry. Corrections append immutable revisions in the existing `platform_historical_fx_revisions` archive, using separate Receita source/method/request keys and existing mutation guards; no database migration or compatibility reader is added. Allow outbound HTTPS to `www.gov.br`; redirects are rejected, content is bounded and strictly decoded as UTF-8, and no credential is required. These public routes accept no wallet, taxpayer, journal or imported-record data. The browser worker shares the same pure parser and replays all derived fields and hashes before calculation; archived evidence is never rendered as HTML.

Run `npx vitest run test/receitaWorkRates.test.ts` for original 2025/2026 table, cache, immutable archive and route checks. The tests accept the existing isolated loopback `PLATFORM_TEST_DATABASE_URL` convention. Complete ordinary work-income classification, first legal receipt, any original non-USD authority conversion and report admission belong to the country executor; this rate provider alone does not complete Brazil or worldwide reporting.

### Notification delivery scope and destinations

Each delivery reads its inbox item by the mandatory notification ID, canonical wallet and network of the captured device. A corrupt outbox reference to another wallet or network completes without loading private notification content, contacting the provider, retrying, retiring the valid device or changing either inbox/read state. Existing lease and exact-registration fences still surround provider transport. `test/pushBinding.test.ts` exercises persisted corrupt references through real worker leasing and completion, including the same wallet on another network.

`src/notificationLinks.ts` defines the current app destinations: transactions open `/wallet?tx=<encoded opaque ID>`, price alerts open `/swap`, proposals open `/earn/vote?proposal=<uint64 ID>`, and notification proof/test events open `/settings/notifications`. The navigation contract regression imports the workspace frontend `../../../tonswap_web/routes.mjs` only during tests and fails if that manifest is absent or its destinations differ. Service typecheck/build/runtime remain independent of the frontend checkout. No obsolete route aliases or old inbox rewrites are provided.

Run `npx vitest run test/notificationLinks.test.ts test/pushBinding.test.ts test/governanceWorker.test.ts test/server.test.ts test/worker.test.ts` and `npm run typecheck` after changes to this boundary. The current scoped-delivery tests also support the owned loopback `PLATFORM_TEST_DATABASE_URL` convention. Provider transport remains mocked; these checks do not prove deployment, browser permission, OS background receipt, installed-iOS delivery or worldwide report readiness.
