# TI Production Deployment

This service is the TON indexer backing `https://ti.soramitsu.io`.

## Required Public Contract

- `GET /api/indexer/v1/health` must return a healthy TON indexer response.
- `GET /api/indexer/v1/service-info` must identify `ti.soramitsu.io`, `ton`,
  and `ton:mainnet`.
- `GET /api/indexer/v1/openapi.json` must expose the TONSWAP Indexer API contract.
- Wallet read endpoints must stay publicly reachable:
  - `/api/indexer/v1/accounts/{addr}/balance`
  - `/api/indexer/v1/accounts/{addr}/balances`
  - `/api/indexer/v1/accounts/{addr}/assets`
  - `/api/indexer/v1/accounts/{addr}/txs`
  - `/api/indexer/v1/accounts/{addr}/state`
  - `/api/indexer/v1/runGetMethod`
  - `/api/indexer/v1/runGetMethods`
- Public write RPC must stay disabled unless an explicit release decision enables it.

## Wallet Profile

`INDEXER_PROFILE=wallet` serves only what a wallet needs: service identity,
balances with every jetton, account state, history, and get methods. It uses no
TONSWAP contract, so the mainnet gate below does not apply to it. Every other
route answers 404 `not_available`. It keeps accounts in memory, reads them when
they are asked for, and needs no database or chain sync.

A lite server cannot list the jettons of an account, or find the transactions
from before the chain removed an unused account. For these two questions the
service asks an account index (Toncenter v3 by default). The index only points
at contracts and transactions. Amounts, owners, jettons, decimals and
transactions are read from the chain, and each jetton contract must confirm the
jetton wallet. An answer that cannot be completed fails, so the wallet uses its
other provider instead of showing a missing or zero amount.

| Setting | Default | Meaning |
| --- | --- | --- |
| `INDEXER_PROFILE` | `full` | `wallet` or `full` |
| `ACCOUNT_INDEX_URL` | Toncenter v3 for the network | https base URL of the index |
| `ACCOUNT_INDEX_API_KEY` | none | Sent as `x-api-key`; without one Toncenter allows about one request a second |
| `ACCOUNT_INDEX_CACHE_MS` | `60000` | How long an account's list of jetton wallets is reused |
| `ACCOUNT_MAX_AGE_MS` | `5000` (`15000` in `full`) | How long an account read is reused |
| `WALLET_LEGACY_CLIENTS` | `false` | See below |

`service-info` lists `account-jettons` (`jettons_complete` says whether the list
is whole) and `account-history` (actions name the real parties, jetton,
decimals, comment and fee). Wallets released before these names ask for
`account-transactions` instead. They read only the older fields, so on mainnet
they would lose jetton prices and show jetton amounts without decimals. The
profile leaves that name out, and those wallets stay with their other provider.
Set `WALLET_LEGACY_CLIENTS=true` only to accept that.

## Mainnet Gate

This gate applies to `INDEXER_PROFILE=full`.

`TON_NETWORK=mainnet` in `INDEXER_MODE=production` is intentionally blocked until
`registry/mainnet.json` contains real deployed TON contract addresses.

The startup guard rejects:

- Missing required registry keys.
- Values beginning with `REPLACE_WITH_MAINNET_`.
- Values that do not look like TON base64 or raw addresses.

Do not replace placeholders with guessed addresses. Mainnet values must come from
the contract deployment owner and be reviewed before release.

## Recommended Environment

```sh
INDEXER_MODE=production
TON_NETWORK=mainnet
TON_DATASOURCE=lite
LITESERVER_POOL_MAINNET=https://ton.org/global.config.json
HOST=0.0.0.0
PORT=8787
TRUST_PROXY=false
TRUSTED_PROXY_CIDRS=10.0.0.0/24
CORS_ENABLED=true
CORS_ALLOW_ORIGIN=*
RATE_LIMIT_ENABLED=true
RATE_LIMIT_MAX_KEYS=20000
RATE_LIMIT_GLOBAL_WINDOW_MS=60000
RATE_LIMIT_GLOBAL_MAX=50000
RESPONSE_CACHE_ENABLED=true
INDEXER_ENABLE_WRITE_RPC=false
LOG_LEVEL=info
```

Set `SNAPSHOT_PATH` and keep `SNAPSHOT_AUTOSAVE_ENABLED=true` when the deployment
needs warm restart behavior.

Production rate limiting is mandatory. `INDEXER_MODE=production` rejects every
false form of `RATE_LIMIT_ENABLED` before the server listens; the container
contract and deployment environment must keep it explicitly `true`.

## Container Contract

Build the production image from this repo root:

```sh
docker build -t ti-indexer:release .
```

The production Compose contract requires an immutable image reference, reviewed
lite-server URL, and the exact non-overlapping CIDRs of the local TLS proxy. It
publishes only to host loopback and applies a read-only filesystem, dropped
capabilities, `no-new-privileges`, PID limits, and a no-exec temporary filesystem:

```sh
export TON_INDEXER_PROFILE=wallet
export TON_INDEXER_IMAGE_REPOSITORY=registry.example/ton-indexer
export TON_INDEXER_IMAGE_DIGEST=<reviewed-64-hex-digest>
export TON_LITESERVER_POOL_MAINNET=https://ton.org/global.config.json
export TON_TRUSTED_PROXY_CIDRS=172.20.0.0/24
docker compose -f docker-compose.production.yml config
docker compose -f docker-compose.production.yml up -d
```

For an equivalent one-container run, keep the port loopback-only and preserve
the same runtime restrictions:

```sh
docker run --rm --read-only --init --user node --cap-drop ALL \
  --security-opt no-new-privileges=true --pids-limit 128 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  -p 127.0.0.1:8787:8787 \
  -e INDEXER_MODE=production \
  -e INDEXER_PROFILE=wallet \
  -e TON_NETWORK=mainnet \
  -e TON_DATASOURCE=lite \
  -e LITESERVER_POOL_MAINNET=https://ton.org/global.config.json \
  -e TRUST_PROXY=false \
  -e TRUSTED_PROXY_CIDRS=172.20.0.0/24 \
  -e INDEXER_ENABLE_WRITE_RPC=false \
  ti-indexer:release
```

Never set `TRUST_PROXY=true` in production: blanket proxy trust lets a remote
client choose the rate-limit identity through forwarding headers. The checked-in
`Dockerfile` defaults to fail-safe proxy trust. Without `INDEXER_PROFILE=wallet`
it is expected to fail startup while `registry/mainnet.json` still contains
placeholders; that failure is the release guard, not a container failure.

To run beside another service on the same host, set `TON_INDEXER_PORT` to a free
loopback port and give Compose its own project name with `-p`.

## Preflight

Run before promoting a `master` build:

```sh
npm ci
npm test
npm run build
INDEXER_MODE=production TON_NETWORK=mainnet npm test
```

The final command does not start the server; it ensures the mainnet registry
guard remains part of the test suite. Actual startup of the full profile with
`TON_NETWORK=mainnet` will fail until `registry/mainnet.json` is populated.

## Smoke Checks

After deployment routing is updated:

```sh
TON_INDEXER_BASE_URL=https://ti.soramitsu.io npm run smoke:production
curl -fsS https://ti.soramitsu.io/api/indexer/v1/health
curl -fsS https://ti.soramitsu.io/api/indexer/v1/service-info
curl -fsS https://ti.soramitsu.io/api/indexer/v1/openapi.json
```

`/api/indexer/v1/contracts` belongs to the full profile; the wallet profile
answers 404 `not_available` there.

The smoke command validates service identity, OpenAPI shape, required wallet
routes, and a positive, fresh masterchain checkpoint (`indexerLagSec <= 300` by
default). It refuses redirects, accepts only an exact JSON media type (including
registered `+json` subtypes), applies a 10-second total request deadline, and
caps each decoded response at 1 MiB. Verify service info reports
`serviceId = ti.soramitsu.io`, OpenAPI title is `TONSWAP Indexer API`, and write
RPC remains disabled unless the release explicitly requires otherwise.

`HEALTH_CACHE_TTL_MS` is capped at five seconds so a previously healthy lag
value cannot mask a stalled follower. Block timestamps more than 30 seconds in
the future surface as negative lag and fail the production smoke instead of
being clamped to a healthy zero.

Deployment evidence is tracked in
`scripts/production-deployment-evidence.json`. Keep it blocked until the Docker
image digest, deployment ID, current release commit, exact smoke command,
operator, and UTC smoke timestamp are recorded together with the production
`/api/indexer/v1/service-info` identity payload observed by the smoke check, and
`npm run audit:deployment-evidence -- --require-ready` passes. The ready audit
compares the evidence commit with the local checkout `HEAD`; set
`DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT` only when release tooling is validating a
specific tagged commit.
Generate a fill-in-ready evidence template before recording the live result:

```sh
npm run test:deployment-evidence-template
npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json
```

The ready deployment-evidence audit also inspects `registry/mainnet.json`.
Readiness is rejected while required mainnet keys are missing, values still use
`REPLACE_WITH_MAINNET_` placeholders, values are malformed TON addresses, or
the manifest still carries the stale `mainnet-registry-placeholders-remain`
blocker after the registry is fixed.
