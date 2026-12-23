-- Durable chain evidence. Ledger runs preserve cursor snapshots independently
-- of the bounded, disposable account-history cache.
CREATE TABLE IF NOT EXISTS ledger_accounts (
  network text NOT NULL CHECK (network IN ('mainnet', 'testnet', 'localnet')),
  account text NOT NULL,
  current_generation uuid,
  latest_generation uuid,
  syncing boolean NOT NULL DEFAULT false,
  error_code text,
  synced_at timestamptz,
  checked_at timestamptz,
  attempted_at timestamptz,
  PRIMARY KEY (network, account)
);
CREATE TABLE IF NOT EXISTS ledger_runs (
  generation uuid PRIMARY KEY,
  network text NOT NULL,
  account text NOT NULL,
  head_lt numeric(20,0),
  head_hash text,
  complete boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  head_observed_at timestamptz NOT NULL DEFAULT now(),
  verified_through timestamptz,
  next_lt numeric(20,0),
  next_hash text,
  source_complete boolean NOT NULL DEFAULT false,
  projected boolean NOT NULL DEFAULT false,
  discovery_revision numeric(30,0),
  -- When the run stopped being one its account still uses; NULL while in use.
  -- A superseded run is deleted after a retention window.
  superseded_at timestamptz,
  FOREIGN KEY (network, account) REFERENCES ledger_accounts(network, account)
);
CREATE INDEX IF NOT EXISTS ledger_runs_account ON ledger_runs(network, account, head_lt DESC);
CREATE INDEX IF NOT EXISTS ledger_runs_superseded ON ledger_runs(network, superseded_at) WHERE superseded_at IS NOT NULL;
-- One row per transaction of an account chain, whichever runs read it. A run
-- holds no copy: its transactions are the stored ones of its account in the
-- range (next_lt, head_lt], or everything up to head_lt once source_complete.
-- Rows enter only as hash-linked segments below a head read at a pinned
-- boundary, so that range is exactly the chain.
CREATE TABLE IF NOT EXISTS ledger_transactions (
  network text NOT NULL,
  account text NOT NULL,
  lt numeric(20,0) NOT NULL CHECK (lt > 0),
  hash text NOT NULL,
  utime bigint NOT NULL CHECK (utime >= 0),
  event_id text NOT NULL UNIQUE,
  event jsonb NOT NULL,
  raw jsonb NOT NULL,
  PRIMARY KEY (network, account, lt, hash)
);
CREATE INDEX IF NOT EXISTS ledger_transactions_date ON ledger_transactions(network, account, utime);
-- Finds the transaction that received one message without reading the chain.
CREATE INDEX IF NOT EXISTS ledger_transactions_received ON ledger_transactions(network, account, ((raw->'inMessage'->>'createdLt')));
-- Immutable owner projections may group physical transactions from several
-- controlled jetton wallets. Their raw account chains remain separate above.
-- Only a projected run has rows here.
CREATE TABLE IF NOT EXISTS ledger_projection_events (
  generation uuid NOT NULL REFERENCES ledger_runs(generation),
  event_id text NOT NULL,
  network text NOT NULL,
  account text NOT NULL,
  lt numeric(20,0) NOT NULL,
  hash text NOT NULL,
  utime bigint NOT NULL,
  event jsonb NOT NULL,
  PRIMARY KEY(generation,event_id)
);
CREATE INDEX IF NOT EXISTS ledger_projection_page ON ledger_projection_events(generation,lt DESC,hash DESC);
CREATE INDEX IF NOT EXISTS ledger_projection_time ON ledger_projection_events(generation,utime);
CREATE TABLE IF NOT EXISTS ledger_projection_coverage (
  generation uuid PRIMARY KEY REFERENCES ledger_runs(generation),
  projection_scope jsonb NOT NULL,
  fingerprint text NOT NULL,
  related_accounts jsonb NOT NULL,
  issues jsonb NOT NULL,
  boundary_seqno bigint,
  boundary_utime bigint,
  -- Time extent and distinct issues of the generation's events, recorded when it
  -- is projected so that serving a page does not scan every event.
  oldest_utime bigint,
  newest_utime bigint,
  event_issues jsonb NOT NULL DEFAULT '[]',
  CHECK ((boundary_seqno IS NULL) = (boundary_utime IS NULL))
);
-- Owner-specific publication order is allocated under one transactional row
-- lock. It never relies on a global sequence whose commits can arrive out of order.
CREATE TABLE IF NOT EXISTS ledger_discovery_heads (
  network text NOT NULL,
  account text NOT NULL,
  revision numeric(30,0) NOT NULL DEFAULT 0 CHECK(revision >= 0),
  generation uuid NOT NULL REFERENCES ledger_runs(generation),
  PRIMARY KEY(network,account),
  FOREIGN KEY(network,account) REFERENCES ledger_accounts(network,account)
);
CREATE TABLE IF NOT EXISTS ledger_discovery_events (
  network text NOT NULL,
  account text NOT NULL,
  revision numeric(30,0) NOT NULL CHECK(revision > 0),
  -- The run that first published this revision. It may since have been deleted.
  generation uuid NOT NULL,
  event_id text NOT NULL,
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
  discovered_at timestamptz NOT NULL,
  evidence_utime bigint NOT NULL CHECK(evidence_utime >= 0),
  event jsonb NOT NULL,
  PRIMARY KEY(network,account,revision),
  FOREIGN KEY(network,account) REFERENCES ledger_discovery_heads(network,account)
);
CREATE INDEX IF NOT EXISTS ledger_discovery_latest ON ledger_discovery_events(network,account,event_id,revision DESC);
CREATE TABLE IF NOT EXISTS ledger_account_states (
  network text NOT NULL,
  account text NOT NULL,
  lt numeric(20,0) NOT NULL,
  hash text NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY(network,account,lt,hash)
);

-- Only explicitly requested owner accounts are scheduled for graph projection.
-- A row is a live request, not a registry: it lapses a fixed time after
-- requested_at and is then deleted, so the table holds concurrent watches only.
CREATE TABLE IF NOT EXISTS ledger_watch_accounts (
  network text NOT NULL,
  account text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(network,account),
  FOREIGN KEY(network,account) REFERENCES ledger_accounts(network,account)
);
CREATE INDEX IF NOT EXISTS ledger_watch_accounts_requested ON ledger_watch_accounts(network,requested_at);
-- Who asked for each live watch. A client holds a bounded share of the watches
-- (the service's own requests use the empty client and are exempt); a watch whose
-- last client gave it up goes, and every client row goes with its watch.
CREATE TABLE IF NOT EXISTS ledger_watch_clients (
  network text NOT NULL,
  client text NOT NULL,
  account text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(network,client,account),
  FOREIGN KEY(network,account) REFERENCES ledger_watch_accounts(network,account) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ledger_watch_clients_account ON ledger_watch_clients(network,account);

-- Mutable owner rechecks are separate from immutable published coverage.
CREATE TABLE IF NOT EXISTS ledger_owner_checks (
  network text NOT NULL,
  account text NOT NULL,
  checked_at timestamptz NOT NULL,
  boundary_seqno bigint NOT NULL,
  boundary_utime bigint NOT NULL,
  head_vector jsonb NOT NULL,
  pending_accounts jsonb NOT NULL DEFAULT '[]',
  bindings jsonb NOT NULL DEFAULT '{}',
  unresolved boolean NOT NULL DEFAULT false,
  error_code text,
  PRIMARY KEY (network, account),
  FOREIGN KEY (network, account) REFERENCES ledger_accounts(network, account)
);
CREATE TABLE IF NOT EXISTS ledger_wallet_identities (
  network text NOT NULL,
  wallet text NOT NULL,
  owner text NOT NULL,
  master text NOT NULL,
  code_hash text NOT NULL,
  verified_seqno bigint NOT NULL,
  PRIMARY KEY (network, wallet)
);

-- Market evidence is separate from account/owner projections and from display
-- candles. A pool's trades are proved incrementally: cursor_lt is the pool
-- logical time through which every pool transaction has been examined, so no
-- pass depends on how long the pool has existed. A candidate row version lives
-- for the revisions [since,until); a generation names one revision. Readers that
-- pin a generation keep a stable set, and generations share rows instead of
-- copying them. Superseded generations and the row versions only they could see
-- are deleted after a retention window.
CREATE TABLE IF NOT EXISTS market_heads (
  network text NOT NULL CHECK (network IN ('mainnet','testnet','localnet')),
  pool text NOT NULL,
  current_generation uuid,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  cursor_lt numeric(20,0) NOT NULL DEFAULT 0 CHECK (cursor_lt >= 0),
  digest text NOT NULL DEFAULT repeat('0',64) CHECK (digest ~ '^[a-f0-9]{64}$'),
  settled bigint NOT NULL DEFAULT 0 CHECK (settled >= 0),
  refunded bigint NOT NULL DEFAULT 0 CHECK (refunded >= 0),
  unresolved bigint NOT NULL DEFAULT 0 CHECK (unresolved >= 0),
  imprecise bigint NOT NULL DEFAULT 0 CHECK (imprecise >= 0),
  PRIMARY KEY(network,pool)
);
CREATE TABLE IF NOT EXISTS market_generations (
  generation uuid PRIMARY KEY,
  network text NOT NULL,
  pool text NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 0),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  metadata jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  -- When the pool's head moved on to another generation; NULL while current.
  superseded_at timestamptz,
  UNIQUE(network,pool,fingerprint),
  FOREIGN KEY(network,pool) REFERENCES market_heads(network,pool)
);
CREATE INDEX IF NOT EXISTS market_generations_superseded ON market_generations(network,pool,superseded_at) WHERE superseded_at IS NOT NULL;
-- One row per version of a pool acceptance. A settled candidate carries its
-- observation; dependencies are the chain heads that cover its proof. pending
-- marks a version that a later pass must try again.
CREATE TABLE IF NOT EXISTS market_candidates (
  network text NOT NULL,
  pool text NOT NULL,
  candidate_id text NOT NULL,
  since bigint NOT NULL CHECK (since > 0),
  until bigint CHECK (until > since),
  execution_utime bigint NOT NULL CHECK (execution_utime >= 0),
  status text NOT NULL CHECK (status IN ('settled','refunded','unresolved')),
  pending boolean NOT NULL,
  candidate jsonb NOT NULL,
  observation jsonb,
  dependencies jsonb NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(network,pool,candidate_id,since),
  CHECK ((status = 'settled') = (observation IS NOT NULL)),
  FOREIGN KEY(network,pool) REFERENCES market_heads(network,pool)
);
CREATE INDEX IF NOT EXISTS market_candidates_page ON market_candidates(network,pool,execution_utime DESC,candidate_id DESC);
CREATE INDEX IF NOT EXISTS market_observations_page ON market_candidates(network,pool,execution_utime DESC,candidate_id DESC) WHERE observation IS NOT NULL;
CREATE INDEX IF NOT EXISTS market_candidates_pending ON market_candidates(network,pool,checked_at,candidate_id) WHERE pending AND until IS NULL;
CREATE INDEX IF NOT EXISTS market_candidates_superseded ON market_candidates(network,pool,until) WHERE until IS NOT NULL;
-- Raw archival root state at a masterchain boundary, separate from mutable
-- display metadata and from transaction-state caches. Parsed precision is always
-- requalified against the current explicit root-code binding before publication.
CREATE TABLE IF NOT EXISTS market_root_archive_states (
  network text NOT NULL CHECK (network IN ('mainnet','testnet','localnet')),
  root text NOT NULL,
  seqno bigint NOT NULL CHECK (seqno >= 0),
  snapshot jsonb NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY(network,root,seqno)
);
CREATE INDEX IF NOT EXISTS market_root_archive_states_observed ON market_root_archive_states(network,observed_at);

-- Scoped perps proofs are independent of all-history cursors. A completed row is
-- immutable; its physical chains share one masterchain boundary. Only this
-- current first-release schema is supported.
CREATE TABLE IF NOT EXISTS ledger_perps_ranges (
  generation uuid PRIMARY KEY,
  generation_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  network text NOT NULL CHECK (network IN ('mainnet','testnet','localnet')),
  account text NOT NULL,
  from_utime bigint NOT NULL CHECK (from_utime >= 0),
  to_utime bigint NOT NULL CHECK (to_utime > from_utime),
  binding text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','running','complete','failed')),
  backoff_seconds integer NOT NULL DEFAULT 5 CHECK (backoff_seconds BETWEEN 5 AND 300),
  retry_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  attempted_at timestamptz,
  published_at timestamptz,
  snapshot jsonb,
  error_code text,
  CHECK ((status = 'complete' AND snapshot IS NOT NULL AND published_at IS NOT NULL) OR
         (status <> 'complete' AND snapshot IS NULL AND published_at IS NULL))
);
CREATE INDEX IF NOT EXISTS ledger_perps_ranges_lookup
  ON ledger_perps_ranges(network,account,from_utime,to_utime,binding,generation_order DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_perps_ranges_active
  ON ledger_perps_ranges(network,account,from_utime,to_utime,binding)
  WHERE status IN ('pending','running');
CREATE INDEX IF NOT EXISTS ledger_perps_ranges_pending
  ON ledger_perps_ranges(network,created_at,generation_order) WHERE status IN ('pending','running');

-- Current products share immutable authenticated transaction boundaries. Order
-- publications retain exact heads. Release identity is never inferred from names.
CREATE TABLE IF NOT EXISTS current_transaction_evidence (
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  account text NOT NULL CHECK (account ~ '^0:[0-9a-f]{64}$'),
  lt numeric(20,0) NOT NULL CHECK (lt > 0),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  evidence jsonb NOT NULL,
  containing_seqno bigint NOT NULL CHECK (containing_seqno >= 0),
  PRIMARY KEY (manifest_hash, account, lt, hash)
);
-- Verified decoder facts retain their original immutable transaction authority.
-- Scope includes release, exact contract identity and decoder format/version.
-- There is no partial/current answer, mutable cursor or background job here.
CREATE TABLE IF NOT EXISTS current_order_snapshots (
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL CHECK (snapshot_id ~ '^[0-9a-f]{64}$'),
  masterchain_seqno bigint NOT NULL CHECK (masterchain_seqno >= 0),
  block_root_hash text NOT NULL CHECK (block_root_hash ~ '^[0-9a-f]{64}$'),
  unix_time bigint NOT NULL CHECK (unix_time >= 0),
  snapshot jsonb NOT NULL,
  PRIMARY KEY (manifest_hash, snapshot_id)
);
CREATE TABLE IF NOT EXISTS current_order_publication (
  manifest_hash text PRIMARY KEY CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL,
  FOREIGN KEY (manifest_hash, snapshot_id) REFERENCES current_order_snapshots(manifest_hash, snapshot_id)
);

-- A replay refers to one release's retained evidence. Replacing or removing
-- ANY original row invalidates all derived scopes of that account, including
-- ones resumed in another process: the account's revision moves on and its
-- heads are deactivated in the same statement, so garbage collection never
-- has to look for them. Ordinary immutable inserts leave existing prefixes
-- valid. Epochs allow invalidation without deleting a lifetime tree.
CREATE TABLE IF NOT EXISTS current_replay_sources (
  manifest_hash text NOT NULL,
  account text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(manifest_hash,account)
);
CREATE OR REPLACE FUNCTION invalidate_account_replay() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE change_revision text; deactivate text;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    EXECUTE format('UPDATE %I.current_replay_sources SET revision=gen_random_uuid()',TG_TABLE_SCHEMA);
    EXECUTE format('UPDATE %I.current_account_replays SET active=false WHERE active',TG_TABLE_SCHEMA);
  ELSE
    change_revision := format('INSERT INTO %I.current_replay_sources(manifest_hash,account) VALUES ($1,$2)
      ON CONFLICT(manifest_hash,account) DO UPDATE SET revision=gen_random_uuid()',TG_TABLE_SCHEMA);
    deactivate := format('UPDATE %I.current_account_replays SET active=false WHERE manifest_hash=$1 AND account=$2 AND active',TG_TABLE_SCHEMA);
    EXECUTE change_revision USING OLD.manifest_hash, OLD.account;
    EXECUTE deactivate USING OLD.manifest_hash, OLD.account;
    IF TG_OP = 'UPDATE' AND (OLD.manifest_hash,OLD.account) IS DISTINCT FROM (NEW.manifest_hash,NEW.account) THEN
      EXECUTE change_revision USING NEW.manifest_hash, NEW.account;
      EXECUTE deactivate USING NEW.manifest_hash, NEW.account;
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER invalidate_replays_on_replacement AFTER UPDATE OR DELETE ON current_transaction_evidence
  FOR EACH ROW EXECUTE FUNCTION invalidate_account_replay();
CREATE OR REPLACE TRIGGER invalidate_replays_on_truncate AFTER TRUNCATE ON current_transaction_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_account_replay();

CREATE TABLE IF NOT EXISTS current_account_replays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest_hash text NOT NULL,
  account text NOT NULL,
  scope text NOT NULL,
  decoder_version text NOT NULL,
  source_revision uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  -- Refreshed at most hourly by a transaction that selects the head. A head of
  -- another decoder is collected only after a day unused (rollback window).
  used_at timestamptz NOT NULL DEFAULT now(),
  last_lt numeric(20,0),
  last_hash text,
  last_seqno bigint,
  CHECK ((last_lt IS NULL AND last_hash IS NULL AND last_seqno IS NULL) OR
         (last_lt IS NOT NULL AND last_hash IS NOT NULL AND last_seqno IS NOT NULL AND last_seqno >= 0)),
  FOREIGN KEY(manifest_hash,account,last_lt,last_hash)
    REFERENCES current_transaction_evidence(manifest_hash,account,lt,hash) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS current_account_replays_active
  ON current_account_replays(manifest_hash,account,scope,decoder_version,source_revision) WHERE active;
-- Garbage collection reads only what it can take: inactive heads, and active
-- heads of other replay code. Never a scan of every head.
CREATE INDEX IF NOT EXISTS current_account_replays_inactive
  ON current_account_replays(manifest_hash) WHERE NOT active;
CREATE INDEX IF NOT EXISTS current_account_replays_decoder
  ON current_account_replays(manifest_hash,decoder_version,used_at) WHERE active;
-- The invalidation trigger and the cascades from a replaced original find an
-- account's heads, active or not, by index.
CREATE INDEX IF NOT EXISTS current_account_replays_account
  ON current_account_replays(manifest_hash,account,last_lt,last_hash);
CREATE TABLE IF NOT EXISTS current_account_replay_entries (
  replay_id uuid NOT NULL REFERENCES current_account_replays(id) ON DELETE CASCADE,
  key text COLLATE "C" NOT NULL,
  value bytea NOT NULL,
  PRIMARY KEY(replay_id,key)
);

-- Two-step Perps orders and engine events. One background reader follows the
-- engine's own transactions in order (src/runtime/perpsTracker.ts). The cursor
-- names the last transaction applied; every transaction after from_utime up to
-- it has been applied, none skipped. While it catches up, tip is the
-- transaction it reads towards and frontier the oldest row fetched on the way
-- back from tip (null once that walk has met the cursor).
CREATE TABLE IF NOT EXISTS current_perps_cursor (
  manifest_hash text PRIMARY KEY CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  engine text NOT NULL CHECK (engine ~ '^0:[0-9a-f]{64}$'),
  from_utime bigint NOT NULL CHECK (from_utime >= 0),
  last_lt numeric(20,0) NOT NULL CHECK (last_lt > 0),
  last_hash text NOT NULL CHECK (last_hash ~ '^[0-9a-f]{64}$'),
  read_utime bigint NOT NULL CHECK (read_utime >= 0),
  read_seqno bigint NOT NULL CHECK (read_seqno >= 0),
  tip_lt numeric(20,0) CHECK (tip_lt > 0),
  tip_hash text CHECK (tip_hash ~ '^[0-9a-f]{64}$'),
  frontier_lt numeric(20,0) CHECK (frontier_lt > 0),
  frontier_hash text CHECK (frontier_hash ~ '^[0-9a-f]{64}$'),
  CHECK ((tip_lt IS NULL) = (tip_hash IS NULL) AND (frontier_lt IS NULL) = (frontier_hash IS NULL)
         AND (frontier_lt IS NULL OR tip_lt IS NOT NULL))
);
-- One row per order, by the engine's nonce. ended_at is 0 while the engine
-- holds the order, else the chain time of the transaction that removed it.
CREATE TABLE IF NOT EXISTS current_perps_orders (
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  nonce numeric(20,0) NOT NULL CHECK (nonce >= 0),
  owner text NOT NULL CHECK (owner ~ '^0:[0-9a-f]{64}$'),
  ended_at bigint NOT NULL CHECK (ended_at >= 0),
  detail jsonb NOT NULL,
  PRIMARY KEY (manifest_hash, nonce)
);
CREATE INDEX IF NOT EXISTS current_perps_orders_owner
  ON current_perps_orders(manifest_hash, owner, nonce DESC);
CREATE INDEX IF NOT EXISTS current_perps_orders_open
  ON current_perps_orders(manifest_hash) WHERE ended_at = 0;
CREATE INDEX IF NOT EXISTS current_perps_orders_ended
  ON current_perps_orders(manifest_hash, ended_at) WHERE ended_at > 0;
-- Engine events that are not one owner's trade, and events that did not
-- decode, by transaction and position in it.
CREATE TABLE IF NOT EXISTS current_perps_events (
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  lt numeric(20,0) NOT NULL CHECK (lt > 0),
  position integer NOT NULL CHECK (position >= 0),
  unix_time bigint NOT NULL CHECK (unix_time >= 0),
  -- The event's kind by its feed name, and the account it names (none for an
  -- event that did not decode): what a reader filters by.
  type text NOT NULL CHECK (type IN ('liquidation','windDown','fundDeposit','controller','listed','reclaimed','undecoded')),
  owner text CHECK (owner ~ '^0:[0-9a-f]{64}$'),
  detail jsonb NOT NULL,
  PRIMARY KEY (manifest_hash, lt, position)
);
CREATE INDEX IF NOT EXISTS current_perps_events_time
  ON current_perps_events(manifest_hash, unix_time);
CREATE INDEX IF NOT EXISTS current_perps_events_owner
  ON current_perps_events(manifest_hash, owner, lt DESC, position DESC);
CREATE INDEX IF NOT EXISTS current_perps_events_type
  ON current_perps_events(manifest_hash, type, lt DESC, position DESC);
