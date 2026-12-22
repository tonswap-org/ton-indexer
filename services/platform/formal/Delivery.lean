import Account
import Checks
/-! Push delivery and registration: what has been checked when a notification leaves, and when a device changes wallet. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source Devices

/-- SELECT ... FOR UPDATE of the active device `$1` of wallet `$2` on network `$3` with service key `$4` and stored
registration `$5`. -/
def checksDevice : Stmt → Bool
  | .sel s => s.lock && !s.agg && s.joins == [] && s.tbl == "platform_subscriptions" &&
      [eqPar s.alias "id" "uuid" 0, eqPar s.alias "wallet_address" "text" 1, eqPar s.alias "network" "text" 2, eqPar s.alias "application_server_key" "text" 3, eqPar s.alias "encrypted_subscription" "text" 4, .col s.alias "active"].all s.cond.conjs.contains
  | _ => false
/-- When that statement returns a row, the device is registered at that moment to this wallet, with this registration, and
the transaction holds it: nobody can retire it or move it to another wallet before the transaction ends. -/
theorem device_is_registered {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old now T : Tabs} {s : Stmt} {ps rows : List V} (hs : checksDevice s = true) (h : s.exec Φ sch c t old now ps = some (T, rows)) (hr : rows ≠ []) :
    ∃ (i : Nat) (b : Slot) (r : V), (T "platform_subscriptions")[i]? = some b ∧ b.own = some t ∧ b.cur = some r ∧ r.col "active" = .bool true ∧ r.col "id" = cast Φ "uuid" (arg ps 0) ∧
      r.col "wallet_address" = asText Φ (arg ps 1) ∧ r.col "network" = asText Φ (arg ps 2) ∧ r.col "application_server_key" = asText Φ (arg ps 3) ∧ r.col "encrypted_subscription" = asText Φ (arg ps 4) := by
  cases s with
  | sel s =>
    simp only [checksDevice, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hs
    obtain ⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩ := hs
    obtain ⟨x, hx⟩ := List.exists_mem_of_ne_nil _ hr
    obtain ⟨i, a, b, r, _, _, _, hb, hbo, _, hbr, hc, _⟩ := lock_rows h h1 h3 h2 hx
    have hc := holds_conjs.mp hc
    have col : ∀ f ty i, [eqPar s.alias f ty i].all s.cond.conjs.contains = true → r.col f = cast Φ ty (arg ps i) := fun f ty i h => by
      have := (holds_par.mp (hc _ (all_contains h (q := eqPar s.alias f ty i) (by simp)))).1; simpa [Scope.with, arg] using this
    simp only [List.all_cons, List.all_nil, Bool.and_true, Bool.and_eq_true] at h5
    obtain ⟨c1, c2, c3, c4, c5, c6⟩ := h5
    have active := holds_iff.mp (hc _ (by simpa using c6))
    simp only [Q.eval, Scope.with, ite_true] at active
    rw [h4] at hb
    exact ⟨i, b, r, hb, hbo, hbr, active, col _ _ _ (by simpa using c1), as_text (col _ _ _ (by simpa using c2)), as_text (col _ _ _ (by simpa using c3)), as_text (col _ _ _ (by simpa using c4)), as_text (col _ _ _ (by simpa using c5))⟩
  | _ => cases hs
theorem str_eq {Φ : Lib} {a b : String} : strictEq Φ (.str a) (.str b) = .bool (a = b) := by simp [strictEq]
theorem truthy_bool {b : Bool} : (V.bool b).truthy = b := by cases b <;> rfl
theorem null_field {f : String} : (V.null.get f).truthy = false := rfl
/-- SELECT by the id `$1`, wallet `$2` and network `$3`. -/
def ofWallet (tbl : String) : Stmt → Bool
  | .sel s => !s.lock && s.tbl == tbl && !s.agg && s.joins == [] && [eqPar s.alias "id" "uuid" 0, eqPar s.alias "wallet_address" "text" 1, eqPar s.alias "network" "text" 2].all s.cond.conjs.contains
  | _ => false
/-- What that statement returns is made from a row of this wallet and network. -/
theorem loaded_by_wallet {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old now T : Tabs} {s : Stmt} {ps rows : List V} {x : V} {tbl : String} (hs : ofWallet tbl s = true) (h : s.exec Φ sch c t old now ps = some (T, rows)) (hx : x ∈ rows) :
    ∃ r cols, r ∈ visible t (old tbl) ∧ r.col "id" = cast Φ "uuid" (arg ps 0) ∧ r.col "wallet_address" = asText Φ (arg ps 1) ∧ r.col "network" = asText Φ (arg ps 2) ∧ ∃ a, x = outputs Φ c ps noGroup (scope0.with a r) cols := by
  cases s with
  | sel s =>
    simp only [ofWallet, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hs
    obtain ⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩ := hs
    simp only [Stmt.exec, h1, Bool.false_eq_true, ite_false, Option.some.injEq, Prod.mk.injEq] at h
    rw [← h.2] at hx
    obtain ⟨r, hr, hc, he⟩ := mem_answer h4 h3 hx
    have hc := holds_conjs.mp hc
    have col : ∀ f ty i, [eqPar s.alias f ty i].all s.cond.conjs.contains = true → r.col f = cast Φ ty (arg ps i) := fun f ty i h => by
      have := (holds_par.mp (hc _ (all_contains h (q := eqPar s.alias f ty i) (by simp)))).1; simpa [Scope.with, arg] using this
    simp only [List.all_cons, List.all_nil, Bool.and_true, Bool.and_eq_true] at h5
    obtain ⟨c1, c2, c3⟩ := h5
    rw [h2] at hr
    exact ⟨r, _, hr, col _ _ _ (by simpa using c1), as_text (col _ _ _ (by simpa using c2)), as_text (col _ _ _ (by simpa using c3)), _, he⟩
  | _ => cases hs
/-- Follows every way to the end of what is known. -/
syntax "descend " ident " => " term : tactic
macro_rules | `(tactic| descend $h => $t) => `(tactic| first | exact $t | (refine Or.elim $h (fun $h => ?_) (fun $h => ?_) <;> descend $h => $t) | (obtain ⟨_, $h:ident⟩ := $h; descend $h => $t))

/-- Before the worker sends anything to a browser: the device was loaded by the wallet and network of the job, the
notification by the wallet and network of that device, and then the check of the registration found the device still
active for that wallet with the very registration that is used, in a transaction of its own that has been committed. -/
theorem sent_after_check {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {a : V} (h : Sees (· = .ext "this.push.send" a) (fun _ => False) (deliver.main Φ N ρ) l) :
    ∃ (device wallet network note v v' v'' origin : V) (s₁ s₂ s₃ : Stmt), ofWallet "platform_subscriptions" s₁ = true ∧ (.sql s₁ [device, wallet, network], .ok v) ∈ l ∧
      let row := (v.get "rows").nth 0; let item := (v'.get "rows").nth 0
      row.truthy = true ∧ (row.get "active").truthy = true ∧
      ofWallet "platform_notifications" s₂ = true ∧ (.sql s₂ [note, row.get "wallet_address", row.get "network"], .ok v') ∈ l ∧ item.truthy = true ∧
      checksDevice s₃ = true ∧ (.sql s₃ [row.get "id", row.get "wallet_address", row.get "network", row.get "application_server_key", row.get "encrypted_subscription"], .ok v'') ∈ l ∧ (count Φ v'').truthy = true ∧
      a = args [(((((((V.nil.merge (Φ "decrypt" (args [row.get "encrypted_subscription", (ρ "config").get "encryptionKey"]))).put "id" (row.get "id")).put "walletAddress" (row.get "wallet_address")).put "network" (row.get "network")).put
        "active" (row.get "active")).put "applicationServerKey" (row.get "application_server_key")).put "registrationIdentity" (row.get "encrypted_subscription")), Φ "notification" (args [item]), origin] := by
  have h := before_call (by decide) h
  simp [deliver, S.slice, S.has, S.effects, S.dead, S.falls, S.stop] at h
  read [S.keeps, S.binds, nowhere] at h
  obtain ⟨device, _, note, _, key, _, wallet, _, network, _, _, v, hv, h1, h⟩ := h
  cases hr : ((v.get "rows").nth 0).truthy with
  | false => simp only [hr, Bool.false_eq_true, ite_false, null_field] at h1
  | true =>
    simp only [hr, eq_self, ite_true, V.get_put, String.reduceEq, ite_false] at h1 h
    obtain ⟨_, v', hn, h2, _, _, h⟩ := h
    cases hi : ((v'.get "rows").nth 0).truthy with
    | false => simp only [hi, Bool.false_eq_true, ite_false] at h2; exact absurd h2 (by simp [V.truthy])
    | true =>
      simp only [str_eq, truthy_bool, hi, eq_self, ite_true, String.reduceEq, decide_true, decide_false, Bool.false_eq_true, Bool.true_eq_false, false_and, true_and, or_false, false_or] at h
      obtain ⟨v'', hc, hk, e⟩ : ∃ v'', (Act.sql sql_deliveryRegistration_1 [((v.get "rows").nth 0).get "id", ((v.get "rows").nth 0).get "wallet_address", ((v.get "rows").nth 0).get "network", ((v.get "rows").nth 0).get "application_server_key",
          ((v.get "rows").nth 0).get "encrypted_subscription"], Except.ok v'') ∈ l ∧ (count Φ v'').truthy = true ∧ _ = a := by descend h => h
      exact ⟨device, wallet, network, note, v, v', v'', _, _, _, _, by decide +kernel, hv, hr, h1, by decide +kernel, hn, hi, by decide +kernel, hc, hk, e.symm⟩

/-- SELECT ... FOR UPDATE of the device with the endpoint hash `$1`, whoever has it. -/
def locksEndpoint : Stmt → Bool
  | .sel s => s.lock && !s.agg && s.joins == [] && s.tbl == "platform_subscriptions" && s.cond == eqPar s.alias "endpoint_hash" "text" 0
  | _ => false
/-- A device is registered to the wallet, network and session of the request. If its endpoint is known already, whatever
wallet has it, the request must bring the same two secret keys and service key as before. Nothing of the registration is
stored but the hash of its endpoint, its encryption, its name and the service key. -/
theorem takeover_needs_keys {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {s : Stmt} {ps : List V} (hs : registers s = true) (h : Sees (· = .sql s ps) (fun _ => False) («POST /v1/push/subscriptions».main Φ N ρ) l) :
    ∃ (body v e id : V) (s₁ : Stmt), (.ext "parse" (args [(ρ "request").get "body"]), .ok body) ∈ l ∧
      let input := Φ "without" (args [body, .str "replacesSubscriptionId"]); let session := ρ "session"; let row := (v.get "rows").nth 0; let old := Φ "decrypt" (args [row.get "encrypted_subscription", (ρ "config").get "encryptionKey"])
      locksEndpoint s₁ = true ∧ (.sql s₁ [Φ "hash" (args [input.get "endpoint"])], .ok v) ∈ l ∧
      (row.truthy = true → (strictEq Φ ((old.get "keys").get "auth") ((input.get "keys").get "auth")).truthy = true ∧ (strictEq Φ ((old.get "keys").get "p256dh") ((input.get "keys").get "p256dh")).truthy = true ∧
        (strictEq Φ (old.get "applicationServerKey") (input.get "applicationServerKey")).truthy = true) ∧
      (.ext "encrypt" (args [input, (ρ "config").get "encryptionKey"]), .ok e) ∈ l ∧
      ∃ name, ps = [id, session.get "walletAddress", session.get "network", session.get "id", Φ "hash" (args [input.get "endpoint"]), e, name, input.get "applicationServerKey"] := by
  have h := before_act (by simp) (by simp) h
  read [«POST /v1/push/subscriptions», S.keeps, S.binds] at h
  have no : ∀ {t : Stmt}, registers t = false → t ≠ s := fun h e => by rw [e, hs] at h; cases h
  simp only [no (t := sql_saveSubscription_1) (by decide +kernel), no (t := sql_saveSubscription_2) (by decide +kernel), no (t := sql_saveSubscription_3) (by decide +kernel), no (t := sql_saveSubscription_4) (by decide +kernel), no (t := sql_saveSubscription_5) (by decide +kernel), no (t := sql_saveSubscription_6) (by decide +kernel), false_and, false_or] at h
  obtain ⟨_, body, hp, _, _, _, _, _, _, _, v, hv, h⟩ := h
  obtain ⟨hk, id, name, e, he, _, hps⟩ : (((v.get "rows").nth 0).truthy = true → _ ∧ _ ∧ _) ∧ ∃ id name e, (Act.ext "encrypt" _, Except.ok e) ∈ l ∧ sql_saveSubscription_7 = s ∧ [id, _, _, _, _, e, name, _] = ps := by
    rcases h with ⟨_, ⟨⟨h1, h2⟩, h3⟩, h⟩ | ⟨h0, h⟩
    · refine ⟨fun _ => ⟨h1, h2, h3⟩, ?_⟩
      descend h => ⟨_, _, _, h⟩
    · refine ⟨fun hn => absurd (h0.symm.trans hn) (by simp), ?_⟩
      descend h => ⟨_, _, _, h⟩
  exact ⟨body, v, e, id, _, hp, by decide +kernel, hv, hk, he, name, hps.symm⟩
end Platform
