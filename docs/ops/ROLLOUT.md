# Rolling out an indexer release

This is the operator's procedure for putting a new indexer build into service beside the platform and
the web app, and for taking it out again. It complements the [release checklist](../release-checklist.md)
(what must be true before and after) and the [rollback checklist](../rollback-checklist.md) (what to record).

The times below were measured on 2026-12-19 against a private PostgreSQL 16 with the live testnet manifest
`7edc9b35…`, the deployed build `be137640` (rebuilt bit for bit: build `9e5e7bea…`, SQL `dca38949…`) and
the fixed build. The machine was 310 ms from the testnet lite servers; a host closer to them is faster.

## What a release owns

Everything durable is keyed by the release manifest hash `H`:

| State | Where | Shared between releases? |
| --- | --- | --- |
| Ledger schema | `tonswap_` + first 55 hex digits of `H`, in the database named by `INDEXER_DATABASE_URL(_FILE)` | no |
| Address snapshot | `${SNAPSHOT_PATH}.${H}.json` | no |
| Chain trust | `chain-trust.<network>.json` in the directory of `SNAPSHOT_PATH` | yes, safely (atomic replace; a process adopts a newer key block written by another) |

There is no schema migration. A build refuses a ledger schema that its own `sql/ledger.sql` did not create
and leaves it unchanged. A new manifest therefore starts with an empty schema and reads the ledger again
from the chain; the previous release's schema and snapshot are not touched.

## Order

The code enforces this order:

1. **Indexer.** Start the new build with the new manifest and wait for readiness (below).
2. **Public indexer route.** Point the manifest's `services.indexer` URL (for testnet
   `https://test.tonswap.org/api/indexer`) at the new indexer. Check through the public URL that responses
   carry `x-tonswap-release: <H>`.
3. **Platform.** It refuses to start unless `INDEXER_URL_<NETWORK>` equals the manifest's `services.indexer`.
   Its worker sends `x-tonswap-release` and refuses any indexer answer that does not carry the same value
   back (`indexer_release_mismatch`), so started before step 2 its jobs fail.
4. **Web.** The platform API answers `409 release_mismatch` to a web build of another release.

The platform's `migrations/001_init.sql` is unchanged since `be137640`; the previous and the new platform
can use the same platform database.

On the testnet release host, `ops/testnet/qualified_indexer.py` (run through `ops/testnet/transition.sh`)
does step 1 and its rollback: `stage` installs the candidate revision with the new manifest, `switch` starts
its reader, then moves the ledger from the previous primary to the new one and checks both through their own
release headers, and `rollback` restarts the previous release on its untouched schema and snapshot. It
refuses a switch between builds of the same manifest (below). See `ops/testnet/README.md`.

## Starting the new indexer

Same environment as the previous release except `INDEXER_RELEASE_MANIFEST` and the build directory. Keep
`SNAPSHOT_PATH` in the same directory, so that the chain trust state is shared, and keep the same
`LITESERVER_POOL_<NETWORK>` file: the trust anchor is the newer of the published `init_block` and the pool
file's `validator.init_block`, and saved trust state only counts for the same anchor.

```sh
cd /opt/tonswap-indexer/releases/<commit>
NODE_ENV=production INDEXER_MODE=production TON_NETWORK=testnet HOST=127.0.0.1 PORT=<port> \
  RATE_LIMIT_ENABLED=true LITESERVER_POOL_TESTNET=<global config file> \
  INDEXER_RELEASE_MANIFEST=<new manifest> SNAPSHOT_PATH=<state dir>/indexer-snapshot \
  INDEXER_DATABASE_URL_FILE=<secret file> CORS_ALLOW_ORIGINS=https://test.tonswap.org \
  node dist/index.js
```

Under systemd, give the unit `TimeoutStopSec=35` or more (the default 90 s is fine): a ready build takes
about 15 s to stop.

### Expected log lines (JSON, field `msg`)

| Line | When |
| --- | --- |
| `server started` `{address, network}` | 0.2–0.4 s: the listener is open before anything else |
| `snapshot loaded` | a snapshot of this release was read |
| `snapshot ignored` `{path, reason}` | a file at this release's path is not a complete version 2 snapshot (`not-version-2`: written by an earlier build; `incomplete`: cut short). It is replaced at the next autosave (30 s) |
| `chain trust catching up` `{keyBlock, answers}` | every 50 lite-server answers while the key-block chain is proved |
| `chain trust caught up` `{from, keyBlock, answers, ms}` | the chain is proved to the newest key block; heads follow within seconds |
| `durable ledger unavailable` (warn) | the ledger cannot start yet; retried after 2 s, 4 s, 8 s … at most 60 s apart (so readiness can follow the walk by up to a minute). During the walk the error is `Chain read deadline exceeded` |
| `ledger refresh worker ready` `{build, manifestHash}` | the ledger worker runs this build |
| `durable ledger ready` | the ledger serves |
| `ledger schema was not created by this build` (error) `{schema, action}` | the schema for `H` was made by another build; nothing will retry it. See "Same manifest" below |

### Readiness

```sh
H=<manifest hash>
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/api/indexer/v1/health
curl -s -H "x-tonswap-release: $H" http://127.0.0.1:<port>/api/indexer/v1/ledger/readiness
```

- `/health` is 200 only when lite-server peers are ready **and** a chain head is proven; until then it is
  503 with the same body (`chain.headSeqno` null). `ledger` in the body is `connecting`, `unavailable` or
  `ready`.
- `/ledger/readiness` is 200 with `release`, `build.sha256` (= `dist/build-id.json` `sha256`),
  `build.sqlSha256` (= sha256 of `sql/ledger.sql`) and `database.schema` once the ledger serves; 503
  `ledger_not_ready` before. Compare all four with the release evidence.
- A request with another release's `x-tonswap-release` gets 409.
- Then run `npm run smoke:production` with the pins from the release checklist.

While the indexer is not ready: ledger pages answer 503 `ledger_unavailable`, `readFresh` 504
`upstream_timeout` after about 5 s, other chain reads 503 or 504.

### Timings

| Phase | Measured |
| --- | --- |
| First start, no chain trust state (testnet, from `init_block` 58834988) | walk 312 s (658 answers); first head 314 s; `durable ledger ready` 355 s; readiness 200 at 357 s |
| Killed (`kill -9`) 150 s into the walk, restarted | progress is saved per key block; the restart finished the walk in 132 s, readiness 200 at 162 s |
| Restart with trust state, existing schema | head 3–5 s, readiness 200 at 7–10 s |
| New manifest, empty new schema, trust state present | health 200 at 4 s, readiness 200 at 10 s |
| Stop (`SIGTERM`) | 15.1–15.2 s when ready (bounded refresh stop); 0.1–0.2 s when not yet ready |
| Previous build `be137640` on its own schema | readiness 200 at 8–9 s (it has no key-block walk) |

### Avoiding the first-start walk during the switch

`be137640` has no chain trust state, so the first start of a later build walks the key-block chain (about
five minutes above). Do it before the switch, not during it: run the new build once on a spare loopback
port with the same `LITESERVER_POOL_<NETWORK>`, the same `SNAPSHOT_PATH` directory and the new manifest,
wait until `/health` answers 200, and stop it. With a new manifest this run may be the new release itself,
beside the previous one: their schemas and snapshots are separate. A primary must have `SNAPSHOT_PATH` in a
directory it can write; a unit without it keeps no trust state and walks again on every restart. The testnet
reader is stateless by design (no snapshot path, which its verifier refuses, and nothing writable), so it walks
on every start; `qualified_indexer switch` starts it while the previous release still serves. Without the run
above, the new primary's first start walks once more while the ledger answers 503. A newer reviewed
`init_block` in the pool file shortens every walk.

## Rollback

Keep the previous release startable until the new one is accepted (release checklist, "After Release"):
its build directory, manifest, units, schema and snapshot file. Do not drop anything before acceptance.

### New manifest (the normal case)

Nothing of the previous release was changed. To go back:

1. Stop the new indexer and start the previous one (its build, its manifest, the same database secret).
   Measured: readiness 200 at 9 s.
2. Point the public indexer route back, then the previous platform, then the previous web build (the same
   order as the rollout; during the change the web shows "Reload TONSwap").

After acceptance, remove the previous release's state:

```sh
psql "$URL" -c 'DROP SCHEMA tonswap_<first 55 hex digits of the previous H> CASCADE'   # 64 ms for 23 MB
rm <state dir>/indexer-snapshot.<previous H>.json
```

### Same manifest (an indexer-only rollout)

The new build refuses the schema the previous build made (`ledger schema was not created by this build`,
readiness 503) and leaves it unchanged; the previous build restarts on it. Set the old state aside first:

```sh
systemctl stop <previous unit>                                   # ~15 s
S=tonswap_${H:0:55}
psql "$URL" -c "ALTER SCHEMA $S RENAME TO ${S:0:50}_prev"         # identifiers are at most 63 bytes
mv <state dir>/indexer-snapshot.$H.json <state dir>/indexer-snapshot.$H.json.prev
systemctl start <new unit>
```

Rollback swaps them back (measured 0.09 s for the two renames) and restores the snapshot:

```sh
systemctl stop <new unit>
psql "$URL" -c "BEGIN; ALTER SCHEMA $S RENAME TO ${S:0:50}_new; ALTER SCHEMA ${S:0:50}_prev RENAME TO $S; COMMIT"
mv <state dir>/indexer-snapshot.$H.json.prev <state dir>/indexer-snapshot.$H.json
systemctl start <previous unit>
```

After acceptance drop `${S:0:50}_prev`. `npm run bootstrap:ledger` (or `node dist/scripts/bootstrap-ledger.js`
in a deployed build) with the same environment checks a schema without starting the service and prints
the reason it refuses one.

## Database TLS

`INDEXER_DATABASE_TLS` is `verify` or `off`. Unset, it is `verify` (`sslmode=verify-full`: encrypted, with
the server certificate and host name checked) for a database on another host, and `off` for `localhost`,
`127.x`, `::1` or a Unix socket (`?host=/path`). `INDEXER_DATABASE_CA_FILE` names the authority to check
against; without it the system authorities are used. A URL that carries its own `ssl*` parameters cannot
be combined with these settings (refused at startup). The platform has the same rule with `DATABASE_TLS`
and `DATABASE_CA_FILE`.

The testnet ledger database is reached over a Unix socket, so TLS stays off there and nothing changes.

For a remote database:

- Server: `ssl = on`, a certificate whose subject alternative names contain the host name in the URL, and
  `hostssl` rules with `hostnossl all all all reject` in `pg_hba.conf`.
- Indexer: the URL with that host name, `INDEXER_DATABASE_CA_FILE=<ca.crt>` unless a system authority signed
  the certificate.

What a mistake looks like (`durable ledger unavailable`, retried; readiness 503; `/health` unaffected):

| Mistake | `error.message` |
| --- | --- |
| Server without TLS | `The server does not support SSL connections` |
| Certificate from another authority, or a private authority without `INDEXER_DATABASE_CA_FILE` | `unable to verify the first certificate` |
| Host name not in the certificate | `Hostname/IP does not match certificate's altnames: …` |
| `INDEXER_DATABASE_TLS=off`, or a loopback URL by default, against a TLS-only server | `pg_hba.conf rejects connection for host "…", user "…", database "…", no encryption` |

For a TLS-only server reached through a loopback address, set `INDEXER_DATABASE_TLS=verify` and a
certificate that names that address. The messages name hosts, users and databases, never the URL or a
password.
