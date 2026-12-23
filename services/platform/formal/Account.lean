import Service
import Returns
/-! What a protected route knows about its caller, and that every route which reaches user data is protected. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source

/-- SELECT ... FROM platform_sessions of the row with token hash `$1`, not revoked and not expired. -/
def findsSession : Stmt → Bool
  | .sel s => s.tbl == "platform_sessions" && !s.lock && !s.agg && s.joins == [] &&
      [.eq (.col s.alias "token_hash") (.par 0 "text"), .isNull (.col s.alias "revoked_at"), .lt (.fn "now" .nil) (.col s.alias "expires_at")].all s.cond.conjs.contains &&
      ["id", "wallet_address", "network"].all fun f => only f (.col s.alias f) s.cols
  | _ => false
/-- The value of the session cookie of a request, and one of its headers. -/
def cookie (request config : V) : V := (request.get "cookies").get (if ((config.get "cookieSecure").truthy) = true then "__Host-tonswap_session" else "tonswap_session_dev")
def header (request : V) (name : String) : V := (request.get "headers").get name

/-- `authenticated` returns only the session that the database gave for the hash of the cookie, for the wallet and network
that the request names; for a write it also requires an allowed origin and the session's CSRF token. -/
theorem authenticated_returns {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {v : V} (h : Runs (authenticated.main Φ N ρ) l (.ok v)) :
    ∃ s a, findsSession s = true ∧ (.sql s [Φ "hash" (V.nil.push (cookie (ρ "request") (ρ "config")))], .ok a) ∈ l ∧
      let row := (a.get "rows").nth 0
      row.truthy = true ∧ v.get "id" = row.get "id" ∧ v.get "walletAddress" = row.get "wallet_address" ∧ v.get "network" = row.get "network" ∧
      ((ρ "write").truthy = true ∨ (header (ρ "request") "x-wallet-address").truthy = true ∨ (header (ρ "request") "x-wallet-network").truthy = true →
        header (ρ "request") "x-wallet-address" = v.get "walletAddress" ∧ header (ρ "request") "x-wallet-network" = v.get "network") ∧
      ((ρ "write").truthy = true → (header (ρ "request") "origin").truthy = true ∧ (Φ ".includes" ((V.nil.push ((ρ "config").get "appOrigins")).push (header (ρ "request") "origin"))).truthy = true ∧
        (Φ "constantEquals" ((V.nil.push (header (ρ "request") "x-csrf-token")).push (row.get "csrf_token"))).truthy = true) := by
  have h := returns h
  read [authenticated] at h
  have hc : ((ρ "request").get "cookies").index (if ((ρ "config").get "cookieSecure").truthy = true then V.str "__Host-tonswap_session" else V.str "tonswap_session_dev") = cookie (ρ "request") (ρ "config") := by
    unfold cookie; split <;> rfl
  rw [hc] at h
  have ho : (ρ "write").truthy = true → (header (ρ "request") "origin").truthy = true ∧ (Φ ".includes" ((V.nil.push ((ρ "config").get "appOrigins")).push (header (ρ "request") "origin"))).truthy = true := by
    intro hw; rcases h with ⟨_, h, _⟩ | ⟨h, _⟩
    · exact h
    · rw [hw] at h; cases h
  replace h := h.elim (fun h => h.2.2) (fun h => h.2)
  rcases h with ⟨_, a, ha, hr, hh, hx, hv⟩ | ⟨_, h, _⟩
  · cases hrow : ((a.get "rows").nth 0).truthy with
    | false => simp only [hrow, Bool.false_eq_true, ite_false] at hr; cases hr
    | true =>
      simp only [hrow, ite_true] at hr hh hx hv
      simp only [V.get_put, String.reduceEq, ite_true, ite_false] at hh hx
      have e1 : v.get "id" = ((a.get "rows").nth 0).get "id" := by simp [hv]
      have e2 : v.get "walletAddress" = ((a.get "rows").nth 0).get "wallet_address" := by simp [hv]
      have e3 : v.get "network" = ((a.get "rows").nth 0).get "network" := by simp [hv]
      refine ⟨sql_session_1, a, by decide +kernel, ha, hrow, e1, e2, e3, fun h => ?_, fun hw => ⟨(ho hw).1, (ho hw).2, (hx hw).2⟩⟩
      have := hh (or_assoc.mpr h)
      exact ⟨(truth_eq _ _ this.1).trans e2.symm, (truth_eq _ _ this.2).trans e3.symm⟩
  · cases h

/-- What the database answers to that lookup: only sessions with exactly that token hash which are not revoked and have
not expired when the statement's transaction began. `T` is the database as the statement sees it. -/
theorem session_lookup {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old now T : Tabs} {s : Stmt} {ps rows : List V} {x : V} (hs : findsSession s = true)
    (h : s.exec Φ sch c t old now ps = some (T, rows)) (hx : x ∈ rows) :
    ∃ r ∈ visible t (old "platform_sessions"), r.col "token_hash" = cast Φ "text" (ps.getD 0 .undef) ∧ r.col "token_hash" ≠ .null ∧ r.col "revoked_at" = .null ∧
      sqlLt Φ (.time c.now) (r.col "expires_at") = .bool true ∧ x.col "id" = r.col "id" ∧ x.col "wallet_address" = r.col "wallet_address" ∧ x.col "network" = r.col "network" := by
  cases s with
  | sel s =>
    simp only [findsSession, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true', List.all_cons, List.all_nil, Bool.and_true, List.contains_iff_mem] at hs
    obtain ⟨⟨⟨⟨⟨ht, hl⟩, ha⟩, hj⟩, h1, h2, h3⟩, h4, h5, h6⟩ := hs
    simp only [Stmt.exec, hl, Bool.false_eq_true, ite_false, Option.some.injEq, Prod.mk.injEq] at h
    obtain ⟨_, rfl⟩ := h
    obtain ⟨r, hr, hc, rfl⟩ := mem_answer hj ha hx
    rw [ht] at hr
    rw [holds_conjs] at hc
    have c1 := holds_par.mp (hc _ h1)
    have c2 := holds_isNull.mp (hc _ h2)
    have c3 := holds_lt (hc _ h3)
    simp only [Scope.with, ite_true, Q.eval, call] at c1 c2 c3
    refine ⟨r, hr, c1.1, c1.2, c2, c3, ?_, ?_, ?_⟩ <;> rw [outputs_only ‹_›] <;> simp [Q.eval, Scope.with]
  | _ => cases hs

/-! ### The routes -/
/-- The paths that reach the database without a session: the health of the service, and signing in. -/
def signIn : List (String × String) := [("GET", "/v1/health"), ("POST", "/v1/auth/challenge"), ("POST", "/v1/auth/verify")]
/-- Every other route that reaches the store, the database or a session begins with `authenticated`; one that is not a GET
asks for `write`, so it needs the origin, the wallet of the request and the CSRF token; no route replaces its session. -/
theorem routes_protected : ∀ r ∈ routes, r.database = true → (r.method, r.path) ∉ signIn →
    r.auth ≠ .none ∧ (r.method ≠ "GET" → r.auth = .write) ∧ "session" ∉ r.body.binds := by decide +kernel
/-- Everything under these paths is such a route, but for the public key that browsers subscribe with. -/
theorem personal_routes : ∀ r ∈ routes, ("/v1/notifications".isPrefixOf r.path || "/v1/push".isPrefixOf r.path || r.path == "/v1/auth/session" || r.path == "/v1/auth/logout") = true →
    r.path = "/v1/push/config" ∧ r.database = false ∨ r.database = true ∧ (r.method, r.path) ∉ signIn := by decide +kernel
/-- The tables whose rows name a wallet, as the schema has them, and the state kept for one of their rows. -/
def walletTables : List String := (schema.filter fun t => t.cols.any (·.1 == "wallet_address")).map (·.name)
def Stmt.tables : Stmt → List String
  | .sel s => s.tbl :: s.joins.map (·.tbl)
  | s => s.table.toList
def userTables : List String := "platform_price_rule_monitoring" :: walletTables
/-- A route that does not reach the store can only send statements of other files, and none of those touches such a table;
nor does the health route. -/
theorem other_files : ∀ s ∈ statements, s.file = "store.ts" ∨ s.file = "worker.ts" ∨ ∀ n ∈ s.stmt.tables, n ∉ userTables := by decide +kernel
theorem health_route : ∀ r ∈ routes, r.path = "/v1/health" → ∀ p ∈ r.body.sqls, ∀ n ∈ Stmt.tables p.1, n ∉ userTables := by decide +kernel
end Platform
