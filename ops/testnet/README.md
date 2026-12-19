# Testnet history and chart readers

These scripts install, switch and route one release-bound testnet indexer on its release host. Every host-, site- and release-specific value (host name, deployment name, revisions, ports, users, paths, units, public URL, PerpsEngine and pool addresses, release and file digests) comes from a site configuration. `site.example.json` shows the shape with placeholders. The real file for a deployment stays with the release operator and is never committed.

The testnet pilot serves one contract manifest and indexer build at a time from two loopback workers. The ledger worker on the primary port keeps the database, snapshots, order collection and historical replay. A second process on the reader port runs the same compiled indexer and the same reviewed providers. It has no database credential, admin token, snapshot path or write RPC. It shares the release checks, rate limits, edge authentication and provider restrictions. Rate counters are local to each process.

## Site configuration

| Key | Meaning |
| --- | --- |
| `host.ssh`, `host.nodename` | SSH destination of the release host and the node name each script requires before acting |
| `deployment`, `revisions` | Directory and unit names `tonswap-<kind>-<deployment>-r<revision>`; `template` is the installed revision the readers were built from, `rollback` the previous binary, `candidate` the new one |
| `ports`, `users`, `paths`, `units`, `firewall` | Loopback ports, service and web users (with uids), host paths, the units that must stay up and unchanged, and the nft tables of the loopback rules |
| `public`, `perpsEngine`, `markets` | Public indexer identity and origin mount; the previous release's PerpsEngine, whose history the reader serves, and its candle markets with their pinned daily candle digests |
| `previous` | The release in service before the switch, which the rollback revision runs and the template revision's units model: `manifestHash`, `releaseId`, indexer `commit`, `build` (`dist/build-id.json` `sha256`) and `sql` (sha256 of `sql/ledger.sql`) |
| `release` | The candidate release: its manifest hash, release id and the sha256 of the exact manifest file (`manifestSha256`), indexer commit and build identities, its PerpsEngine and candle markets (as above); `candidate`, `receipt`, `binding` and `publisher` stay `pending` until both native qualifications pass, and staging refuses them until then |
| `template` | The template revision's indexer commit, build and stage identities, which the candidate's files replace |
| `pins` | Digests of the origin routing in each state, of every host input the scripts read, and of each revision's units |
| `readinessSeconds` | How long a switch waits for a started reader or primary (30 to 3600). An indexer from the fixed release proves the key-block chain from its trust anchor on its first start, about five minutes on testnet; 600 covers that. With trust state present a start takes seconds |

`preflight` and `stage` refuse a candidate primary unit that keeps no chain trust state (an absolute `SNAPSHOT_PATH`; the state file is `chain-trust.<network>.json` beside it), because each of its starts would then prove the key-block chain again while the ledger is down; and units whose `TimeoutStopSec` is under 35 s, the time a ready indexer needs to stop in order. The reader stays stateless (its verifier refuses a snapshot path) and proves the chain on each start, while the previous release still serves.

### Switching release manifests

`qualified_indexer` switches the ledger from the `previous` release to the candidate `release`, and `rollback` switches it back; the two manifest hashes must differ. Each manifest owns a ledger schema (`tonswap_` and the first 55 hex digits of its hash) and a snapshot file (`<SNAPSHOT_PATH>.<hash>.json`), so the candidate starts on an empty schema and reads the ledger again from the chain, and the previous release's schema and snapshot are never touched: a rollback restarts the previous primary on them unchanged, and a later switch finds the candidate's schema as it was left. The script holds no database credential and drops or renames nothing; remove the previous release's schema and snapshot by hand after acceptance (`docs/ops/ROLLOUT.md`).

For the candidate revision `stage` installs the release manifest given to it (checked against `manifestSha256`, and naming the candidate's hash, release id, network and PerpsEngine), units and verifiers rendered from the template revision with every occurrence of the previous manifest hash replaced by the candidate's (`EXPECTED_MANIFEST_HASH`, the disk guard path), and a chart coverage monitor for the candidate's markets. Readiness, reader and backup checks ask each revision with its own `x-tonswap-release` and expect its own release id, build, SQL, schema, PerpsEngine and markets; a process of the other release answers 409, which stops the switch and restores the previous release.

An indexer-only rollout on the same manifest is refused: the new build refuses a schema an earlier build made, so the previous schema must first be renamed aside, which needs the database (`docs/ops/ROLLOUT.md`, "Same manifest").

The switch covers the indexer only. Then, in this order, point the public indexer route at it, start the platform of the new release and deploy its web build (`docs/ops/ROLLOUT.md`, "Order"); a rollback goes back in the same order. After acceptance the candidate becomes the next site file's `previous` release.

Each script takes the site file as its first argument. Never carry a site file to a different release without reviewing the units, provider roster, market evidence, admission rules and routing again.

## Running a script on the host

`transition.sh SITE.json SCRIPT ACTION [binding-base64 MANIFEST.json]` ships the script and the site file (and, for `qualified_indexer stage`, the candidate release manifest) over SSH stdin, checks their digests and the host name on the host, and runs the script as a host-local systemd job, so it finishes even if the connection closes. It prints the job name and follows its output; the last line must be the script's JSON record for that action. If the connection closes, read `/run/<job>/result` on the host and check status before retrying. No credential or secret travels: the ledger binding and the release manifest passed to `qualified_indexer stage` are public, and database credentials are only referenced by systemd credential paths.

## Route ownership

| Request | First destination | Fallback |
| --- | --- | --- |
| GET of the manifest PerpsEngine original transactions | Dedicated reader | The shared worker may handle one extra attempt on a connection error or prompt HTTP 503. |
| POST of `/v1/readFresh` | Dedicated reader | The shared worker can accept a failed connection before the request is sent. A submitted POST is never replayed. |
| GET of the configured candle markets | Dedicated reader when the corresponding coverage flag is present | The shared worker handles cold markets and can handle a connection error. |
| All other requests, including other wallets' history and ledger readiness | Original routing | Unchanged |

Both new and old routes retain the edge and client checks, query bytes, release headers and origin cache policy. There is no HTTP response cache. The second attempt must start within 4.1 seconds. A slow response, 404, 429 or HTTP 504 does not trigger it. The UI's existing request deadlines are unchanged.

The coverage service reads the configured markets on the dedicated worker. Each flag requires the expected release, matching market and precision, complete history and the independently checked daily candles through the configured time. The pinned interval avoids rejecting later legitimate trades. A live response still reports its own coverage and time bounds. Flags are checked every minute when healthy and every five seconds during warmup. A failed check removes the affected flag. Stopping the monitor removes all flags. Its requests keep these histories active even when there are no visitors. A change between checks can still surface an incomplete page. The monitor never serves chart data.

## Check the public API

From the repository root, with Node 22 and the release manifest of the deployment:

```sh
node ops/testnet/history_check.cjs SITE.json RELEASE-MANIFEST.json 20
node ops/testnet/history_check.cjs SITE.json RELEASE-MANIFEST.json 20 --fresh
```

The first command repeats one cursor. The second obtains an independently pinned PerpsEngine observation for each page and checks the current code hash. Both verify the original cells, account, cursor, timestamps and predecessor links. Neither retries an HTTP request. A failed or late page exits nonzero. These checks are read-only and cannot verify keeper outcomes.

The origin timing log (`paths.timingLog`) records final status, upstream statuses and durations without addresses, headers or cursors. A row containing `"503, 200"` is a successful fallback.

## Qualified binary update

The candidate revision runs the release's candidate commit with the existing contract manifest; the rollback revision is the previous commit. The ledger, history reader and market coverage monitor move together. The origin, firewall, primary database schema, platform services, credentials and public web bundle stay in place. The coverage monitor continues to own the same path under `/run` while running. All revisions use the same locks and cannot share the ledger port.

The primary keeps HTTP, scheduling and database reads on the main thread. A worker thread handles account refreshes, market synchronization and projection. It checks the same release, build and database catalog before announcing readiness. Check for `ledger refresh worker ready` and `durable ledger ready` in the primary journal. A restart must recheck these identities. A failed worker makes readiness fail until the worker recovers.

During a rollout, sample the primary health and ledger readiness endpoints while an owner advisory lock is held. Verify that the maximum boundary in `ledger_owner_checks` advances. A short response time alone cannot establish progress. Compare the current and published binding counts, pending counts and issue categories using aggregate, read-only queries.

The release operator first checks both native qualification receipts, the test set and the production file roster. `qualified_indexer` accepts `preflight`, `stage`, `verify`, `switch`, `rollback` and `status`. Only staging takes the base64 of the public ledger binding and the candidate release manifest file. It installs disabled units and verifies the files as the service user. Never supply database credentials to this installer.

`status` shows the active revision, its release, running commit, ledger build, fresh block, history page and market coverage. Run `switch` after verification and `rollback` to restore the rollback revision. The new reader has to return a cursor-matched page and pass every market check before the primary changes. Primary-only endpoints may pause briefly during the single-owner handoff. The primary must return the correct public service, manifest, build, database and a recent timestamp before the new boot settings persist. The switch also checks the fallback on the primary port by reading the engine head and fetching a matching history page from that same port. A cold upstream keeps the transition waiting. A mismatched head ends the switch and restores the previous version. On failure the switch restores the prior workers. Manual rollback restores the original primary before its reader. Recheck the public readiness endpoint, history, charts and publisher activation after a change.

## Reader routing installation and removal

`history_reader` and `market_reader` install the readers for the template revision; `perps_history` changes the origin routing. Each accepts `inspect`. Roll back the binary to the template revision before removing the readers' dependencies or changing the pinned origin routes; `perps_history` refuses a routing change while another revision owns the ledger.

Starting from the shared-worker retry configuration (`perps_history apply`), run in order. The overlay takes effect only after the dedicated worker passes its checks.

1. `history_reader stage`: installs a separate systemd unit, the two loopback firewall rules and the input verifiers. The original release and database stay untouched. Validate the port, manifest, fresh head and full original page.
2. `history_reader enable`, then `perps_history isolate`. The second command verifies a fresh head and matching original transaction as the web user before and after switching.
3. `market_reader stage`. Check every market independently. `perps_history markets` activates the guarded chart routes.
4. Inspect each service and run the public API and browser checks. A failed config switch restores the immediately preceding origin file. Repeating an explicit switch reloads the target config.

To roll back from the full setup, run `perps_history isolate`, `market_reader remove`, `perps_history apply`, then `history_reader remove`. Skip removal of an uninstalled component. This restores the shared retry. To remove that retry as well, run `perps_history revert` last.

## Tests

`npm run test:ops` runs every test here offline: the transition, readiness and rollback rules against fakes, the generated host helpers, and the real nginx retry policy on ephemeral loopback sockets (nginx must be installed; the test fails without it). The tests never contact a host, database or chain and leave running services alone.
