# Localnet release indexer

Localnet uses the same manifest contract and local liteserver source as testnet. Supply an absolute reviewed local global-config file or inline peer list; no public endpoint discovery or HTTP chain fallback exists.

```bash
TON_NETWORK=localnet \
LITESERVER_POOL_LOCALNET=/absolute/path/to/reviewed-global.config.json \
INDEXER_RELEASE_MANIFEST=/absolute/path/to/localnet.manifest.json \
INDEXER_ENABLE_WRITE_RPC=false \
npm run dev:localnet
```

The current `tonswap-release-v2` manifest authenticates network/globalId, release ID, exact singleton addresses/code hashes, templates, tokens, markets and `services.indexer`. The canonical manifest hash binds all these inputs. Service identity and public mount come only from that manifest. The manifest may be a retained local file, HTTPS URL or loopback HTTP URL; the pool itself must remain local configuration. A five-second manifest poll retires the old worker before starting changed bindings in a fresh process, with separate database/snapshot state.

The listener starts before chain, database and native authentication. Health must expose real component state and readiness must authenticate the compiled catalog and exact release. Missing peers, anchors or storage never produce successful empty evidence. A source-mode dev worker cannot claim authenticated compiled-ledger readiness. For a compiled durable worker, build first and use a fresh canonical database through exactly one of INDEXER_DATABASE_URL or INDEXER_DATABASE_URL_FILE. The `/ledger/readiness` qualification endpoint is restricted to the exact native testnet (globalId -3) or mainnet (globalId -239) manifest of the configured network; localnet must not claim that qualification.

The public mount, network, release ID/hash, contracts and fresh-read context must match the manifest. Balance rows include GRAM and every manifest token with explicit status/precision; ledger incompleteness remains pending. Candle output requires actual successful token movements and exact market metadata, never minimum-output estimates.

After startup, use the local listener to check health, release identity and one
account history page. Set `LOCAL_INDEXER` to the loopback URL including
`/api/indexer/v1`, `MANIFEST_PATH` to the local release manifest, and
`OWNER_ADDRESS` to an account on that chain. The example requires Bash, curl
and jq. A healthy worker can serve an empty page for an account with no history.
起動後はローカルの待受アドレスで、稼働状態、リリースの識別情報、
アカウントの履歴1ページを確認してください。`LOCAL_INDEXER` には
`/api/indexer/v1` まで含めたループバック URL、`MANIFEST_PATH` にはローカルの
リリースマニフェスト、`OWNER_ADDRESS` には確認するローカルネットのアカウントを
指定します。次の例では Bash、curl、jq を使用します。

```bash
set -eo pipefail
manifest_hash=$(jq -er '.manifestHash' "${MANIFEST_PATH:?}")
release_id=$(jq -er '.releaseId' "$MANIFEST_PATH")
base=${LOCAL_INDEXER:?}
get_local() { curl -fsS -H "x-tonswap-release: $manifest_hash" "$base$1"; }

get_local /health | jq -e '.network == "localnet" and (.chain.peersReady | type == "number" and . > 0)'
for route in /contracts /service-info; do
  get_local "$route" | jq -e --arg id "$release_id" --arg hash "$manifest_hash" \
    '.network == "localnet" and .release.releaseId == $id and .release.manifestHash == $hash'
done
get_local "/accounts/${OWNER_ADDRESS:?}/txs?page=1" | \
  jq -e '.network == "localnet" and .page == 1 and (.txs | type == "array")'
```

Localnet returns HTTP 503 for native `/ledger/readiness`. Use the release-bound
`npm run smoke:production` gate on native testnet or mainnet.
ローカルネットではネイティブの `/ledger/readiness` は HTTP 503 を返します。
リリースに対する `npm run smoke:production` の検証はネイティブのテストネットまたは
メインネットで実行してください。

Current Perps uses pinned `readFresh` intake/funding getters and manifest-bound PxStorage. Localnet remains distinct from public-consensus and deployed-release qualification. Gate-only native database tests use INDEXER_TEST_DATABASE_URL and an isolated loopback PostgreSQL server; they do not mutate the localnet application database.
