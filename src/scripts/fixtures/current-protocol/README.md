# Current lifecycle producer corpus

These are unchanged outputs of the contracts' own capture runner
(`npm run capture -- <producer> <dir>`, tests/helpers/captureRun.ts) on the current
capture build, with their original logs, completion receipts, build bindings,
compiler BOCs and compiled cell serializations. `packages.json` pins each original
receipt and binding; each receipt records the producer toolchain (Node, Tolk,
sandbox) and each binding the build hash. The shared build manifest and physical
Tolk/import/vendor inputs are retained in `source-closure`; generated virtual
imports are reconstructed and checked by `current-capture-build.ts`.
`npm run recapture` (src/scripts/recapture) re-produces this corpus together with
every other native corpus from one contracts checkout.

| Producer | Contracts suite | Current decoder exercised |
| --- | --- | --- |
| claims | tests/system/ReleaseGovernance.spec.ts | Merkle claim facts |
| remint | tests/system/ReleaseUserSmoke.spec.ts | Remint accounting logs |
| route | tests/dex/FreshT3Route.spec.ts | Pool SWE3 and coordinator RTE3 logs |
| gasVault | tests/system/ReleaseUserSmoke.spec.ts | Successful GVTK and FRFL calls |
| owed | tests/system/ReleaseUserSmoke.spec.ts | Pool JOWC (OwedCredited) logs |

Governance GHEV/GPEV/GVEV/GLEV originals are shared from the separate
`current-governance` corpus. Other exact current library/supply layouts have
bounded wire vectors in `current-protocol-events-test.ts`; those vectors are not
native execution evidence. Existing current DLMM, T3, Options, Perps and Launchpad
corpora separately prove their implemented physical/economic operations.

Each row retains the original transaction and original before/after ShardAccount.
The producer filters on opcode, so these files do not contain complete histories
or every intermediate token-wallet transaction. The route producer uses its own
explicit injected native test world; it is not the production-Hub financial route
corpus. SWE3/RTE3 alone never establish final wallet credit. Existing exact current
SWP3/SWR3/RCT3 parsers remain in `currentDlmmState.ts`.

The test transport/head/coverage adapters are synthetic and marked as such. They
exercise role/code/original-cell authentication, failure and missing-evidence
refusals, owner causality, unrelated-history budget isolation and unchanged cash
projection. This corpus does not qualify public consensus, a deployed release,
complete event coverage or target execution. No historical TypeScript producer
source lock or compiler-binary lock is invented by the capture verifier.

Run `npm run test:ledger:protocol` from the indexer root. The re-capture's run
directory keeps the producer directories this corpus was copied from.

The same gate additionally consumes `current-route`'s full production-Hub
originals. All nine default/stress/x6 success and refund cases join SWE3/RTE3
through original wallet-message ancestry to one owner dispatch. Missing owner
or coordinator originals refuse the corresponding downstream observations.
This separate corpus supplies the complete causal route that the filtered
`route` producer above cannot supply; lifecycle observations still create no cash.
