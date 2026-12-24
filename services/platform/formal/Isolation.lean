import Account
/-! A protected route reads and writes only rows of the wallet and network of its session. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source

/-! ### What a statement has to look like, given the expressions of its parameters -/
/-- The condition requires `column = $i`, and parameter `i` is `e`. -/
def pins (al col : String) (e : E) (a : List E) (q : Q) : Bool := q.conjs.any fun
  | .eq (.col x f) (.par i ty) => x == al && f == col && ty == "text" && a[i]? == some e
  | _ => false
/-- The inserted row gets parameter `e` in this column. -/
def writes (col : String) (e : E) (a : List E) (row : List (String × Q)) : Bool := (List.range a.length).any fun i => a[i]? == some e && only col (.par i "text") row
def joins (al : String) (j : Join) (f g : String) : Bool := j.on.conjs.contains (.eq (.col al f) (.col j.alias g)) || j.on.conjs.contains (.eq (.col j.alias g) (.col al f))
/-- A joined table: one whose rows must be of the same wallet, or the state of the rule it is joined to. -/
def joinOwn (s : Sel) (j : Join) : Bool := j.alias != s.alias &&
  (walletTables.contains j.tbl && joins s.alias j "wallet_address" "wallet_address" && joins s.alias j "network" "network" ||
   j.tbl == "platform_price_rule_monitoring" && s.tbl == "platform_price_rules" && joins s.alias j "id" "rule_id" ||
   !userTables.contains j.tbl)
/-- The statement is limited to the rows of wallet `ew` on network `en`, or touches no table of users. -/
def own (ew en : E) (s : Stmt) (a : List E) : Bool := match s with
  | .sel s => walletTables.contains s.tbl && pins s.alias "wallet_address" ew a s.cond && pins s.alias "network" en a s.cond && s.joins.all (joinOwn s) ||
      !userTables.contains s.tbl && s.joins.all fun j => j.alias != s.alias && !userTables.contains j.tbl
  | .upd s => walletTables.contains s.tbl && pins "" "wallet_address" ew a s.cond && pins "" "network" en a s.cond && avoids ["wallet_address", "network"] s.sets
  | .del s => walletTables.contains s.tbl && pins "" "wallet_address" ew a s.cond && pins "" "network" en a s.cond
  | .ins s => walletTables.contains s.tbl && writes "wallet_address" ew a s.row && writes "network" en a s.row &&
        s.keys.all (fun k => k.contains "wallet_address" && k.contains "network") && avoids ["wallet_address", "network"] (s.sets.getD []) ||
      !userTables.contains s.tbl
  | .bare .. => true
where avoids := Devices.avoids

/-! ### What that means -/
/-- A row of wallet `w` on network `n`. -/
def Mine (w n : V) (r : V) : Prop := r.col "wallet_address" = w ∧ r.col "network" = n
instance (w n r) : Decidable (Mine w n r) := inferInstanceAs (Decidable (_ ∧ _))
/-- The part of a database that belongs to one wallet: its rows, the state of its price rules, and what belongs to nobody. -/
def part (w n : V) (T : String → List V) (tbl : String) : List V :=
  if walletTables.contains tbl then (T tbl).filter (Mine w n)
  else if tbl = "platform_price_rule_monitoring" then (T tbl).filter fun m => ((T "platform_price_rules").filter (Mine w n)).any fun r => r.col "id" = m.col "rule_id"
  else T tbl
section
variable {Φ : Lib} {c : Ctx} {ps : List V}

theorem pins_spec {ρ : Env} {al col : String} {e : E} {a : List E} {q : Q} {sc : Scope} (h : pins al col e a q = true) (hq : q.holds Φ c (a.map (·.eval Φ ρ)) sc = true) :
    (sc al).col col = asText Φ (e.eval Φ ρ) := by
  simp only [pins, List.any_eq_true] at h
  obtain ⟨x, hx, h⟩ := h
  split at h
  · simp only [Bool.and_eq_true, beq_iff_eq] at h
    obtain ⟨⟨⟨rfl, rfl⟩, rfl⟩, h⟩ := h
    have := (holds_par.mp (holds_conjs.mp hq _ hx)).1
    rw [asText, ← nn_col, this]; simp [List.getD, h]
  · cases h
theorem writes_spec {ρ : Env} {col : String} {e : E} {a : List E} {row : List (String × Q)} {g sc} (h : writes col e a row = true) :
    (outputs Φ c (a.map (·.eval Φ ρ)) g sc row).col col = asText Φ (e.eval Φ ρ) := by
  simp only [writes, List.any_eq_true, Bool.and_eq_true, beq_iff_eq] at h
  obtain ⟨i, _, h, ho⟩ := h
  rw [outputs_only ho, asText, Q.eval]; simp [List.getD, h]
theorem joins_spec {al : String} {j : Join} {f g : String} {sc : Scope} (h : joins al j f g = true) (hq : j.on.holds Φ c ps sc = true) : (sc al).col f = (sc j.alias).col g := by
  simp only [joins, Bool.or_eq_true, List.contains_iff_mem] at h
  rcases h with h | h
  · exact (holds_eq.mp (holds_conjs.mp hq _ h)).1
  · exact (holds_eq.mp (holds_conjs.mp hq _ h)).1.symm

/-! Joins keep the row of the first table, so a condition on that row can be applied first. -/
def hits (T : String → List V) (test : Scope → Q → Bool) (j : Join) (sc : Scope) : List Scope :=
  let hits := ((T j.tbl).map (sc.with j.alias)).filter (test · j.on)
  if j.left && hits.isEmpty then [sc.with j.alias .null] else hits
theorem joined_cons (T test) (j : Join) (js : List Join) (ss : List Scope) : joined T test (j :: js) ss = joined T test js (ss.flatMap (hits T test j)) := rfl
theorem hits_with {T test} {j : Join} {sc x : Scope} (h : x ∈ hits T test j sc) : ∃ r, x = sc.with j.alias r := by
  simp only [hits] at h; split at h
  · exact ⟨_, by simpa using h⟩
  · obtain ⟨r, _, h⟩ := List.mem_map.mp (List.mem_filter.mp h).1; exact ⟨r, h.symm⟩
theorem joined_filter {T test} {al : String} (P : V → Bool) {js : List Join} (hj : ∀ j ∈ js, j.alias ≠ al) (ss : List Scope) :
    (joined T test js ss).filter (fun sc => P (sc al)) = joined T test js (ss.filter fun sc => P (sc al)) := by
  induction js generalizing ss with
  | nil => rfl
  | cons j js ih =>
    rw [joined_cons, joined_cons, ih fun j hj' => hj j (by simp [hj'])]
    congr 1
    induction ss with
    | nil => rfl
    | cons sc ss ihs =>
      have same : ∀ x ∈ hits T test j sc, P (x al) = P (sc al) := by
        intro x hx; obtain ⟨r, rfl⟩ := hits_with hx; rw [Scope.with, ite_eq_right (hj j (by simp))]
      simp only [List.flatMap_cons, List.filter_append, ihs, List.filter_cons]
      cases h : P (sc al) with
      | true => rw [List.filter_eq_self.mpr fun x hx => (same x hx).trans h]; simp
      | false => rw [List.filter_eq_nil_iff.mpr fun x hx => by simp [same x hx, h]]; simp
theorem joined_same {T T' : String → List V} {test} {al : String} {Q' : V → Prop} {js : List Join} (hj : ∀ j ∈ js, j.alias ≠ al)
    (hh : ∀ j ∈ js, ∀ sc : Scope, Q' (sc al) → hits T test j sc = hits T' test j sc) (ss : List Scope) (hs : ∀ sc ∈ ss, Q' (sc al)) : joined T test js ss = joined T' test js ss := by
  induction js generalizing ss with
  | nil => rfl
  | cons j js ih =>
    have e : ss.flatMap (hits T test j) = ss.flatMap (hits T' test j) := by
      simp only [List.flatMap]; congr 1; exact List.map_congr_left fun sc hsc => hh j (by simp) sc (hs sc hsc)
    rw [joined_cons, joined_cons, e]
    refine ih (fun j hj' => hj j (by simp [hj'])) (fun j hj' => hh j (by simp [hj'])) _ fun x hx => ?_
    obtain ⟨sc, hsc, hx⟩ := List.mem_flatMap.mp hx
    obtain ⟨r, rfl⟩ := hits_with hx
    rw [Scope.with, ite_eq_right (hj j (by simp))]; exact hs sc hsc
theorem hits_part {T : String → List V} {test} {j : Join} {sc : Scope} {R : V → Bool} (h : ∀ r ∈ T j.tbl, test (sc.with j.alias r) j.on = true → R r = true) {T' : String → List V} (h' : T' j.tbl = (T j.tbl).filter R) :
    hits T test j sc = hits T' test j sc := by
  have : ((T j.tbl).map (sc.with j.alias)).filter (test · j.on) = ((T' j.tbl).map (sc.with j.alias)).filter (test · j.on) := by
    rw [h', List.filter_map, List.filter_map, List.filter_filter]
    congr 1; exact List.filter_congr fun r hr => by
      cases ht : test (sc.with j.alias r) j.on <;> simp_all [Function.comp]
  simp only [hits, this]

/-- What a read of the route gives is the same whatever rows other wallets have. -/
theorem own_read {ew en : E} {ρ : Env} {s : Sel} {a : List E} (h : own ew en (.sel s) a = true) (T : String → List V) :
    let P := part (asText Φ (ew.eval Φ ρ)) (asText Φ (en.eval Φ ρ)) T
    answer Φ c (a.map (·.eval Φ ρ)) s T (T s.tbl) = answer Φ c (a.map (·.eval Φ ρ)) s P (P s.tbl) := by
  intro P
  suffices hr : (joined T (fun sc q => q.holds Φ c (a.map (·.eval Φ ρ)) sc) s.joins ((T s.tbl).map (scope0.with s.alias))).filter (fun sc => s.cond.holds Φ c (a.map (·.eval Φ ρ)) sc) =
      (joined P (fun sc q => q.holds Φ c (a.map (·.eval Φ ρ)) sc) s.joins ((P s.tbl).map (scope0.with s.alias))).filter (fun sc => s.cond.holds Φ c (a.map (·.eval Φ ρ)) sc) by
    simp only [answer, hr]
  have apart : ∀ n, userTables.contains n = false → P n = T n := by
    intro n hn
    simp only [userTables, List.contains_cons, Bool.or_eq_false_iff] at hn
    simp only [P, part, hn.2, Bool.false_eq_true, ite_false]
    rw [ite_eq_right (by simpa using hn.1)]
  have same : ∀ (j : Join) sc, userTables.contains j.tbl = false → hits T (fun sc q => q.holds Φ c (a.map (·.eval Φ ρ)) sc) j sc = hits P (fun sc q => q.holds Φ c (a.map (·.eval Φ ρ)) sc) j sc :=
    fun j sc hj => by simp only [hits, apart _ hj]
  simp only [own, Bool.or_eq_true, Bool.and_eq_true, List.all_eq_true, Bool.not_eq_true', bne_iff_ne] at h
  rcases h with ⟨⟨⟨ht, hw⟩, hn⟩, hj⟩ | ⟨ht, hj⟩
  · have hal : ∀ j ∈ s.joins, j.alias ≠ s.alias := fun j h => by
      have := hj j h; simp only [joinOwn, Bool.and_eq_true, bne_iff_ne] at this; exact this.1
    let R : V → Bool := fun r => Mine (asText Φ (ew.eval Φ ρ)) (asText Φ (en.eval Φ ρ)) r
    have hP : ∀ {n}, walletTables.contains n = true → P n = (T n).filter R := fun h => by simp only [P, part, h, ite_true]; rfl
    have first : ∀ l : List Scope, l.filter (fun sc => s.cond.holds Φ c (a.map (·.eval Φ ρ)) sc) = (l.filter fun sc => R (sc s.alias)).filter (fun sc => s.cond.holds Φ c (a.map (·.eval Φ ρ)) sc) := by
      intro l; rw [List.filter_filter]
      refine List.filter_congr fun sc _ => ?_
      cases hc : s.cond.holds Φ c (a.map (·.eval Φ ρ)) sc with
      | false => simp
      | true => simp only [Bool.true_and]; exact (decide_eq_true ⟨pins_spec hw hc, pins_spec hn hc⟩).symm
    have base : ((T s.tbl).map (scope0.with s.alias)).filter (fun sc => R (sc s.alias)) = (P s.tbl).map (scope0.with s.alias) := by
      rw [List.filter_map, hP ht]; congr 1; exact List.filter_congr fun r _ => by simp [Function.comp, Scope.with]
    rw [first, joined_filter R hal, base]
    congr 1
    refine joined_same (Q' := fun r => r ∈ P s.tbl) hal (fun j hjm sc hsc => ?_) _ (by
      intro sc hsc; obtain ⟨r, hr, rfl⟩ := List.mem_map.mp hsc; simpa [Scope.with] using hr)
    have hjo := hj j hjm
    rw [hP ht] at hsc
    have hmine := of_decide_eq_true (List.mem_filter.mp hsc).2
    have hkeep : ∀ r, (sc.with j.alias r) s.alias = sc s.alias := fun r => by rw [Scope.with, ite_eq_right (hal j hjm)]
    have hnew : ∀ r, (sc.with j.alias r) j.alias = r := fun r => by simp [Scope.with]
    simp only [joinOwn, Bool.and_eq_true, Bool.or_eq_true, Bool.not_eq_true', beq_iff_eq] at hjo
    rcases hjo.2 with (⟨⟨h1, h2⟩, h3⟩ | ⟨⟨h1, h2⟩, h3⟩) | h1
    · refine hits_part (R := R) (fun r _ hq => ?_) (hP h1)
      have e1 := joins_spec h2 hq; have e2 := joins_spec h3 hq
      rw [hkeep, hnew] at e1 e2
      exact decide_eq_true ⟨e1.symm.trans hmine.1, e2.symm.trans hmine.2⟩
    · have hm : P j.tbl = (T j.tbl).filter fun m => ((T "platform_price_rules").filter R).any fun r => r.col "id" = m.col "rule_id" := by
        have : walletTables.contains j.tbl = false := by rw [h1]; decide +kernel
        simp only [P, part, this, Bool.false_eq_true, ite_false]; rw [ite_eq_left h1]
      refine hits_part (fun r _ hq => ?_) hm
      have e1 := joins_spec h3 hq
      rw [hkeep, hnew] at e1
      rw [h2] at hsc
      exact List.any_eq_true.mpr ⟨_, hsc, decide_eq_true e1⟩
    · exact same j sc h1
  · rw [apart _ ht]; congr 1
    exact joined_same (al := s.alias) (Q' := fun _ => True) (fun j h => (hj j h).1) (fun j h sc _ => same j sc (hj j h).2) _ fun _ _ => trivial
/-- The row refers to a row of wallet `w` on network `n`, with which the database deletes it. -/
def OfMine (sch : List Table) (tbl : String) (w n r : V) : Prop :=
  ∃ own ∈ walletTables, ∃ x, Mine w n x ∧ ∃ l ∈ links sch tbl own, r.col l.1 = x.col l.2
/-- Rows a statement of the route holds or changes, before and after, and rows it adds, are of its wallet and network;
any other row it ends is one that goes with a deleted row of that wallet. -/
def Confined (Φ : Lib) (sch : List Table) (w n : V) (t : Nat) (now T : Tabs) : Prop := ∀ tbl, userTables.contains tbl = true →
  Moves t (fun r r' => (Mine w n r ∧ ∀ x, r' = some x → Mine w n x) ∨ OfMine sch tbl w n r ∧ r' = none) (Mine w n) (now tbl) (T tbl)
theorem own_write {ew en : E} {ρ : Env} {s : Stmt} {a : List E} (h : own ew en s a = true) {sch : List Table} {t : Nat} {old now T : Tabs} {rows : List V}
    (hx : s.exec Φ sch c t old now (a.map (·.eval Φ ρ)) = some (T, rows)) : Confined Φ sch (asText Φ (ew.eval Φ ρ)) (asText Φ (en.eval Φ ρ)) t now T := by
  intro tbl hu
  obtain ⟨hsame, hm⟩ := exec_moves hx tbl
  by_cases ht : s.table = some tbl
  rotate_left
  · -- Another table: only rows that go with a deleted row of the wallet.
    refine ⟨fun i b hb => ?_, fun i b hb hn => absurd (adds_table hx hb hn) ht⟩
    obtain ⟨b', hb', h1⟩ := hm.old i b hb
    refine ⟨b', hb', h1.imp id ?_⟩
    rintro ⟨hf, ⟨r, hr, ⟨h2, _⟩ | ⟨hd, hnone⟩⟩, hrest⟩
    · exact absurd h2 ht
    · refine ⟨hf, ⟨r, hr, .inr ⟨?_, hnone⟩⟩, hrest⟩
      cases s with
      | del s =>
        obtain ⟨_, x, hc, l, hl, he⟩ := hd
        simp only [own, Bool.and_eq_true, List.contains_iff_mem] at h
        have e1 := pins_spec h.1.2 hc; have e2 := pins_spec h.2 hc
        simp only [Scope.with, ite_true] at e1 e2
        exact ⟨s.tbl, h.1.1, x, ⟨e1, e2⟩, l, hl, he⟩
      | _ => exact hd.elim
  · have avoid : ∀ {l}, Devices.avoids ["wallet_address", "network"] l = true → ∀ f ∈ ["wallet_address", "network"], ∀ p ∈ l, p.1 ≠ f := fun h f hf => Devices.not_mem_of_avoids h hf
    refine ⟨fun i b hb => ?_, fun i b hb hn => ?_⟩
    · obtain ⟨b', hb', h1⟩ := hm.old i b hb
      refine ⟨b', hb', h1.imp id ?_⟩
      rintro ⟨hf, ⟨r, hr, ⟨_, hch⟩ | hd⟩, hrest⟩
      rotate_left
      · cases s with
        | del s => exact absurd (Option.some.inj ht) hd.1.1
        | _ => exact hd.1.elim
      refine ⟨hf, ⟨r, hr, .inl ?_⟩, hrest⟩
      have after : ∀ {f}, (∀ p ∈ s.sets, p.1 ≠ f) → ∀ x, b'.cur = some x → x.col f = r.col f := fun hf x hx => change_col (hx ▸ hch) _ hf
      cases s with
      | bare => cases ht
      | sel s =>
        simp only [Stmt.table] at ht; split at ht <;> cases ht
        simp only [own, hu, Bool.not_true, Bool.false_and, Bool.or_false, Bool.and_eq_true] at h
        have hc := hch.1
        have e1 := pins_spec h.1.1.2 hc; have e2 := pins_spec h.1.2 hc
        simp only [Scope.with, ite_true] at e1 e2
        exact ⟨⟨e1, e2⟩, fun x hx => by rw [hch.2] at hx; cases hx; exact ⟨e1, e2⟩⟩
      | upd s =>
        cases ht
        simp only [own, Bool.and_eq_true] at h
        have hc := hch.1
        have e1 := pins_spec h.1.1.2 hc; have e2 := pins_spec h.1.2 hc
        simp only [Scope.with, ite_true] at e1 e2
        exact ⟨⟨e1, e2⟩, fun x hx => ⟨(after (avoid h.2 _ (by simp)) x hx).trans e1, (after (avoid h.2 _ (by simp)) x hx).trans e2⟩⟩
      | del s =>
        cases ht
        simp only [own, Bool.and_eq_true] at h
        have hc := hch.1
        have e1 := pins_spec h.1.2 hc; have e2 := pins_spec h.2 hc
        simp only [Scope.with, ite_true] at e1 e2
        exact ⟨⟨e1, e2⟩, fun x hx => by rw [hch.2] at hx; cases hx⟩
      | ins s =>
        cases ht
        simp only [own, hu, Bool.not_true, Bool.or_false, Bool.and_eq_true] at h
        obtain ⟨⟨k, hk, hkey⟩, sets, hs, _⟩ := hch
        have hk' := List.all_eq_true.mp h.1.2 k hk
        simp only [Bool.and_eq_true, List.contains_iff_mem] at hk'
        simp only [sameKey, List.all_eq_true, Bool.and_eq_true, decide_eq_true_eq] at hkey
        have e1 := (hkey _ hk'.1).2.symm.trans (writes_spec h.1.1.1.2); have e2 := (hkey _ hk'.2).2.symm.trans (writes_spec h.1.1.2)
        exact ⟨⟨e1, e2⟩, fun x hx => ⟨(after (avoid h.2 _ (by simp)) x hx).trans e1, (after (avoid h.2 _ (by simp)) x hx).trans e2⟩⟩
    · obtain ⟨h1, h2, h3, h4⟩ := hm.new i b hb hn
      refine ⟨h1, h2, h3, ?_⟩
      cases s with
      | ins s =>
        cases ht
        simp only [own, hu, Bool.not_true, Bool.or_false, Bool.and_eq_true] at h
        rw [show b.init = _ from h4]
        exact ⟨writes_spec h.1.1.1.2, writes_spec h.1.1.2⟩
      | _ => exact h4.elim
/-- What a locking read of the route gives comes from rows of its wallet. -/
theorem own_lock {ew en : E} {ρ : Env} {s : Sel} {a : List E} (h : own ew en (.sel s) a = true) (hu : userTables.contains s.tbl = true) (hl : s.lock = true) (hj : s.joins = []) (ha : s.agg = false)
    {sch : List Table} {t : Nat} {old now T : Tabs} {rows : List V} (hx : (Stmt.sel s).exec Φ sch c t old now (a.map (·.eval Φ ρ)) = some (T, rows)) {x : V} (hr : x ∈ rows) :
    ∃ r, Mine (asText Φ (ew.eval Φ ρ)) (asText Φ (en.eval Φ ρ)) r ∧ x = outputs Φ c (a.map (·.eval Φ ρ)) noGroup (scope0.with s.alias r) s.cols := by
  obtain ⟨_, _, _, r, _, _, _, _, _, _, _, hc, rfl⟩ := lock_rows hx hl hj ha hr
  simp only [own, hu, Bool.not_true, Bool.false_and, Bool.or_false, Bool.and_eq_true] at h
  have e1 := pins_spec h.1.1.2 hc; have e2 := pins_spec h.1.2 hc
  simp only [Scope.with, ite_true] at e1 e2
  exact ⟨r, ⟨e1, e2⟩, rfl⟩
end

/-! ### All routes -/
def sessionW : E := .fld (.v "session") "walletAddress"
def sessionN : E := .fld (.v "session") "network"
/-- The hash of the push endpoint that the request brings. -/
def endpoint : E := .fn "hash" (.push (.lit .nil) (.fld (.v "input") "endpoint"))
/-- The lookup, lock and move of the device with the endpoint of the request. Only its registration does this. -/
def ofEndpoint (s : Stmt) (a : List E) : Bool := match s with
  | .sel s => s.lock && s.tbl == "platform_subscriptions" && s.cond == .eq (.col s.alias "endpoint_hash") (.par 0 "text") && a == [endpoint]
  | .ins i => Devices.registers s && i.keys == [["endpoint_hash"]] && only "endpoint_hash" (.par 4 "text") i.row && a[4]? == some endpoint && a[1]? == some sessionW && a[2]? == some sessionN
  | _ => false
/-- The end of the session itself and of its devices. Only logout does this. -/
def ofSession (s : Stmt) (a : List E) : Bool := (Devices.revokes s || Devices.retires s) && a == [.fld (.v "session") "id"]
/-- Every statement of every protected route is limited to the session's wallet and network, but for the two exceptions. -/
theorem route_statements : ∀ r ∈ routes, r.database = true → (r.method, r.path) ∉ signIn → ∀ p ∈ r.body.sqls,
    own sessionW sessionN p.1 p.2 = true ∨ r.path = "/v1/push/subscriptions" ∧ ofEndpoint p.1 p.2 = true ∨ r.path = "/v1/auth/logout" ∧ ofSession p.1 p.2 = true := by decide +kernel
/-- Signing in is limited to the wallet that signs in. -/
theorem sign_in_statements : ∀ r ∈ routes, (r.method, r.path) ∈ signIn → ∀ p ∈ r.body.sqls, own (.v "address") (.v "network") p.1 p.2 = true := by decide +kernel
/-- All locking reads have the shape `own_lock` asks for. -/
theorem lock_shape : ∀ s ∈ statements, (match s.stmt with | .sel s => !s.lock || s.joins == [] && !s.agg | _ => true) = true := by decide +kernel

/-- Statements of the route, with parameters computed while `session` is `v`. -/
def sender (Φ : Lib) (r : Route) (v : V) : Machine :=
  ⟨Unit, fun _ a => ∀ s ps, a = .sql s ps → ∃ p ∈ r.body.sqls, ∃ ρ : Env, ρ "session" = v ∧ s = p.1 ∧ ps = p.2.map (·.eval Φ ρ), fun _ _ _ => ()⟩
/-- In every run, whatever a protected route sends after `authenticated` returned `v` is one of its statements with
parameters computed while `session` is `v`. -/
theorem route_sends {Φ : Lib} {N : Nat} {r : Route} (hr : r ∈ routes) (hd : r.database = true) (hp : (r.method, r.path) ∉ signIn) (v : V) (ρ : Env) (hv : ρ "session" = v) :
    Follows (sender Φ r v) () (r.body.run Φ N ρ ends) := by
  have hb := (routes_protected r hr hd hp).2.2
  refine follows_run (M := sender Φ r v) (A := fun _ => True) (B := fun _ => True) (E := fun _ => True) N r.body ?_ (fun _ => ?_) (.inl ⟨rfl, rfl⟩) ρ ends hv ends_exits () trivial
  · refine ⟨fun f _ a q _ => ⟨fun s ps h => (by cases h), fun _ => ⟨trivial, fun _ => trivial⟩⟩, fun p hp ρ' h q _ => ⟨?_, fun _ => ⟨trivial, fun _ => trivial⟩, fun _ => ⟨trivial, fun _ => trivial⟩⟩, hb, fun _ _ _ => trivial, fun _ _ => trivial⟩
    intro s ps h'; cases h'; exact ⟨p, hp, ρ', h, rfl, rfl⟩
  · exact ⟨fun _ _ => ⟨fun _ _ h => (by cases h), fun _ => trivial⟩, fun _ _ => ⟨fun _ _ h => (by cases h), fun _ => trivial⟩, fun _ _ => ⟨fun _ _ h => (by cases h), fun _ => trivial⟩⟩
end Platform
