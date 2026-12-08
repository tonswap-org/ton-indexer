# Rollback checklist

Record the affected network and manifest hash, build, failing request, chain
boundary, component health and incident owner. Preserve the release journals,
database and snapshots.

1. If readiness, balance, history or settlement checks fail, take the affected
   release out of public service. On the first mainnet launch there is no
   previously accepted mainnet release to restore. Keep the service unavailable
   while the incident owner prepares and qualifies the correction.
2. On a network with a previously accepted release, verify that its manifest
   still matches the deployed contracts. Restore its compiled indexer with its
   own database and snapshots, its matching platform service and web build.
   A web or service rollback cannot reverse a chain transaction.
3. Before restoring traffic, verify the proxy configuration, the indexer and
   platform release headers, ledger readiness, CORS, balances, representative
   transaction evidence and web readback against that release.
4. Keep the failed release and its operational data for diagnosis. Run the
   relevant tests, native gates and release smoke checks before a new cutover.
