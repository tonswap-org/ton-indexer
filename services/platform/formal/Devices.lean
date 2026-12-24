import Shape
/-! Push devices and sessions: after a logout commits, no active device refers to that session, whatever runs at the same
time, and every registration names a live session of the same wallet. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform.Devices

def DEV := "platform_subscriptions"
def SES := "platform_sessions"
def live (r s : V) : Prop := r.col "active" = .bool true ∧ r.col "session_id" = s

/-! ### The four statements that matter, and all others -/
def avoids (names : List String) (l : List (String × Q)) : Bool := l.all fun p => !names.contains p.1
/-- It adds only sessions that are not revoked, adds no device, revokes no session, and changes a device only to retire it. -/
def plain (s : Stmt) : Bool :=
  (match s with | .ins i => i.tbl != DEV && (i.tbl != SES || only "revoked_at" (.lit .null) i.row) | _ => true) &&
  (s.table != some SES || avoids ["id", "revoked_at"] s.sets) &&
  (s.table != some DEV || avoids ["session_id", "wallet_address", "network"] s.sets && s.sets.all fun p => p.1 != "active" || p.2 == .lit (.bool false))
def eqPar (a col ty : String) (i : Nat) : Q := .eq (.col a col) (.par i ty)
/-- SELECT ... FOR UPDATE of the live session `$1` of wallet `$2` on network `$3`. -/
def locks : Stmt → Bool
  | .sel s => s.lock && !s.agg && s.joins == [] && s.tbl == SES &&
      [eqPar s.alias "id" "uuid" 0, eqPar s.alias "wallet_address" "text" 1, eqPar s.alias "network" "text" 2, .isNull (.col s.alias "revoked_at")].all s.cond.conjs.contains
  | _ => false
/-- UPDATE that revokes session `$1`. -/
def revokes : Stmt → Bool
  | .upd s => s.tbl == SES && s.cond.conjs.contains (eqPar "" "id" "uuid" 0) && avoids ["id"] s.sets
  | _ => false
/-- UPDATE that retires every active device of session `$1`. -/
def retires : Stmt → Bool
  | .upd s => s.tbl == DEV && s.cond.conjs.all [eqPar "" "session_id" "uuid" 0, .col "" "active"].contains && only "active" (.lit (.bool false)) s.sets
  | _ => false
/-- INSERT of a device of session `$4`, wallet `$2`, network `$3`, or the move of its endpoint to them. -/
def registers : Stmt → Bool
  | .ins s => s.tbl == DEV && [("session_id", "uuid", 3), ("wallet_address", "text", 1), ("network", "text", 2)].all fun (col, ty, i) =>
      only col (.par i ty) s.row && only col (.col "excluded" col) (s.sets.getD [])
  | _ => false

inductive St
  /-- No transaction, or one that has neither registered a device nor revoked a session. -/
  | idle
  /-- A transaction that has done nothing yet. -/
  | fresh
  /-- It holds the lock of the live session `x` of wallet `w` on network `n`. -/
  | held (x w n : V)
  | revoked (x : V)
  /-- It has also retired the devices of `x`. -/
  | retired (x : V)
def arg (ps : List V) (i : Nat) : V := ps.getD i .undef
/-- `answer.rows.length`, as the source asks for it. -/
def count (Φ : Lib) (v : V) : V := V.field Φ (V.field Φ v "rows") "length"
def machine (Φ : Lib) (sch : List Table) : Machine where
  Q := St
  ok q a := match a with
    | .ext _ _ => True
    | .ctl .begin => True
    | .ctl .commit => ∀ x, q ≠ .revoked x
    | .ctl .rollback => True
    | .sql s ps => s.keepsKeys sch = true ∧ (plain s = true ∨ match q with
        | .fresh => revokes s = true
        | .revoked x => retires s = true ∧ arg ps 0 = x
        | .held x w n => registers s = true ∧ arg ps 3 = x ∧ arg ps 1 = w ∧ arg ps 2 = n
        | _ => False)
  next q a r := match a, r with
    | .ext _ _, _ => q
    | .ctl .begin, .ok _ => .fresh
    | .ctl .begin, .error _ => q
    | .ctl _, _ => .idle
    | .sql _ _, .error _ => .idle
    | .sql s ps, .ok v => match q with
      | .fresh => if locks s then (if (count Φ v).truthy then .held (arg ps 0) (arg ps 1) (arg ps 2) else .idle) else if plain s then .idle else .revoked (arg ps 0)
      | .revoked x => if retires s = true ∧ arg ps 0 = x then .retired x else .revoked x
      | q => q

/-! ### The facts -/
abbrev At (d : Db) (n : String) (i : Nat) (a : Slot) : Prop := (d.tabs n)[i]? = some a
theorem at_uniq {d n i a b} (h : At d n i a) (h' : At d n i b) : a = b := Option.some.inj (h.symm.trans h')
/-- What `t` did to sessions and devices. `X` are the sessions it may have revoked, `Y` the registrations it may have made. -/
structure Own (d : Db) (t : Nat) (X : V → Prop) (Y : V → V → Prop) : Prop where
  ses : ∀ i a r', At d SES i a → a.own = some t → a.cur = some r' → r'.col "revoked_at" = .null ∨
    ∃ r, a.com = some r ∧ r'.col "id" = r.col "id" ∧ (r'.col "revoked_at" = r.col "revoked_at" ∨ X (r.col "id"))
  dev : ∀ i a r' s, At d DEV i a → a.own = some t → a.cur = some r' → live r' s → (∃ r, a.com = some r ∧ live r s) ∨ Y r' s
/-- `t` holds the live session `x` of wallet `w` on network `n`. -/
def Lock (d : Db) (t : Nat) (x w n : V) : Prop := x ≠ .null ∧ ∃ i a r, At d SES i a ∧ a.own = some t ∧ a.com = some r ∧
  r.col "id" = x ∧ r.col "revoked_at" = .null ∧ r.col "wallet_address" = w ∧ r.col "network" = n
/-- `t` is revoking session `x`. -/
def Rev (d : Db) (t : Nat) (x : V) : Prop := x ≠ .null ∧ ∃ i a r r', At d SES i a ∧ a.own = some t ∧ a.com = some r ∧ a.cur = some r' ∧ r.col "id" = x ∧ r'.col "revoked_at" ≠ r.col "revoked_at"
def Holds (d : Db) (t : Nat) (x : V) : Prop := x ≠ .null ∧ ∃ i a r, At d SES i a ∧ a.own = some t ∧ a.com = some r ∧ r.col "id" = x
/-- This device was active on `x`, and `t` has retired it or moved it away. -/
def Done (t : Nat) (x : V) (a : Slot) : Prop := a.own = some t ∧ ∀ r', a.cur = some r' → ¬ live r' x
def id_ (Φ : Lib) (x : V) := cast Φ "uuid" x
def none1 : V → Prop := fun _ => False
def none2 : V → V → Prop := fun _ _ => False
def Mine (Φ : Lib) (x w n : V) : V → V → Prop := fun r s => s = id_ Φ x ∧ r.col "wallet_address" = cast Φ "text" w ∧ r.col "network" = cast Φ "text" n
def This (Φ : Lib) (x : V) : V → Prop := fun s => s = id_ Φ x ∧ id_ Φ x ≠ .null
def J (Φ : Lib) (_ : Nat) (q : St) (c : Conn) (d : Db) : Prop := ∀ t, c.tx = some t → match q with
  | .idle => Own d t none1 none2
  | .fresh => ∀ n i a, At d n i a → a.own ≠ some t
  | .held x w n => Own d t none1 (Mine Φ x w n) ∧ Lock d t (id_ Φ x) (cast Φ "text" w) (cast Φ "text" n)
  | .revoked x => Own d t (This Φ x) none2 ∧ ∀ old, c.snap = some old → Rev d t (id_ Φ x) → ∀ i a r, At d DEV i a → a.com = some r → live r (id_ Φ x) →
      Done t (id_ Φ x) a ∨ ∃ o r₀, (old DEV)[i]? = some o ∧ o.view t = some r₀ ∧ live r₀ (id_ Φ x)
  | .retired x => Own d t (This Φ x) none2 ∧ (Rev d t (id_ Φ x) → ∀ i a r, At d DEV i a → a.com = some r → live r (id_ Φ x) → Done t (id_ Φ x) a)

/-- No committed active device refers to a committed revoked session. -/
def Clean (d : Db) : Prop := ∀ i j a b r s, At d DEV i a → At d SES j b → a.com = some r → b.com = some s → live r (s.col "id") → s.col "revoked_at" = .null
/-- An activation in progress holds its session. -/
def Fenced (d : Db) (t : Nat) : Prop := ∀ i a r' x, At d DEV i a → a.own = some t → a.cur = some r' → live r' x → (∃ r, a.com = some r ∧ live r x) ∨ Holds d t x
/-- In a transaction about to commit with these tables, a device newly active on a session names a live session of its own wallet. -/
def Registered (t : Nat) (T : Tabs) : Prop := ∀ (i : Nat) (a : Slot) (r' x : V), (T DEV)[i]? = some a → a.own = some t → a.cur = some r' → live r' x → (∃ r, a.com = some r ∧ live r x) ∨
  ∃ (j : Nat) (b : Slot) (s : V), (T SES)[j]? = some b ∧ b.own = some t ∧ b.com = some s ∧ s.col "id" = x ∧ s.col "revoked_at" = .null ∧
    s.col "wallet_address" = r'.col "wallet_address" ∧ s.col "network" = r'.col "network"
structure G (d : Db) : Prop where
  clean : Clean d
  fenced : ∀ t, Fenced d t
  log : ∀ i t T, .commit i t T ∈ d.log → Registered t T

/-! ### Steps of the transaction itself -/
section
variable {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old : Tabs} {ps : List V} {s : Stmt} {rows : List V} {d : Db} {T : Tabs} {locks : List V}

theorem not_mem_of_avoids {names : List String} {l : List (String × Q)} (h : avoids names l = true) {f : String} (hf : f ∈ names) : ∀ p ∈ l, p.1 ≠ f := by
  intro p hp he
  simp only [avoids, List.all_eq_true] at h
  have := h p hp; simp [he, hf] at this
theorem own_plain (hd : ∀ n, Settled (d.tabs n)) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hp : plain s = true) {X Y}
    (hY : ∀ r r' x, r'.col "wallet_address" = r.col "wallet_address" → r'.col "network" = r.col "network" → Y r x → Y r' x) (ho : Own d t X Y) :
    Own (d.effect T locks t) t X Y := by
  simp only [plain, Bool.and_eq_true] at hp
  obtain ⟨⟨h1, h2⟩, h3⟩ := hp
  constructor
  · intro i b r' hb hbo hbc
    rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, hf, hac, hcom, hch⟩ | ⟨_, htab, _, hnew, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
    · exact ho.ses i b r' ha hbo hbc
    · rw [hbc] at hch
      have h2 : avoids ["id", "revoked_at"] s.sets = true := by simpa [htab] using h2
      have e1 := change_col hch "id" (not_mem_of_avoids h2 (by simp))
      have e2 := change_col hch "revoked_at" (not_mem_of_avoids h2 (by simp))
      rcases free_cases (hd SES) ha hf with ⟨_, hs⟩ | hown
      · exact .inr ⟨r, by rw [hcom, hs, hac], e1, .inl e2⟩
      · rcases ho.ses i a r ha hown hac with h | ⟨q, h4, h5, h6⟩
        · exact .inl (e2.trans h)
        · exact .inr ⟨q, hcom.trans h4, e1.trans h5, h6.imp e2.trans id⟩
    · cases s with
      | ins s =>
        simp only [Stmt.table, Option.some.injEq] at htab
        rw [hnew] at hbc; cases hbc
        have h1 : only "revoked_at" (.lit .null) s.row = true := by
          simp only [htab, bne_self_eq_false, Bool.false_or, Bool.and_eq_true] at h1; exact h1.2
        left; rw [show b.init = _ from hadd, outputs_only h1]; rfl
      | _ => exact hadd.elim
    · rw [hnone] at hbc; cases hbc
  · intro i b r' x hb hbo hbc hl
    rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, hf, hac, hcom, hch⟩ | ⟨_, htab, _, hnew, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
    · exact ho.dev i b r' x ha hbo hbc hl
    · rw [hbc] at hch
      simp only [htab, bne_self_eq_false, Bool.false_or, Bool.and_eq_true] at h3
      have e1 := change_col hch "session_id" (not_mem_of_avoids h3.1 (by simp))
      have e2 := change_col hch "wallet_address" (not_mem_of_avoids h3.1 (by simp))
      have e3 := change_col hch "network" (not_mem_of_avoids h3.1 (by simp))
      have hlr : live r x := by
        refine ⟨?_, e1 ▸ hl.2⟩
        rcases change_or hch "active" with e | ⟨p, hp, hpf, sc, _, e⟩
        · exact e ▸ hl.1
        · have := List.all_eq_true.mp h3.2 p hp
          simp only [hpf, bne_self_eq_false, Bool.false_or, beq_iff_eq] at this
          rw [this] at e; have := hl.1; rw [e] at this; cases this
      rcases free_cases (hd DEV) ha hf with ⟨_, hs⟩ | hown
      · exact .inl ⟨r, by rw [hcom, hs, hac], hlr⟩
      · rcases ho.dev i a r x ha hown hac hlr with ⟨q, h4, h5⟩ | h
        · exact .inl ⟨q, hcom.trans h4, h5⟩
        · exact .inr (hY r r' x e2 e3 h)
    · cases s with
      | ins s =>
        simp only [Stmt.table, Option.some.injEq] at htab
        simp [htab] at h1
      | _ => exact hadd.elim
    · rw [hnone] at hbc; cases hbc
/-- The transaction keeps the locks it has. -/
theorem lock_keeps (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {n : String} {i : Nat} {a : Slot} (ha : At d n i a) (ho : a.own = some t) :
    ∃ b, (T n)[i]? = some b ∧ b.own = some t ∧ b.com = a.com := by
  obtain ⟨b, hb, h1⟩ := (exec_moves h n).2.old i a ha
  rcases h1 with rfl | ⟨_, _, h1, h2, _⟩
  · exact ⟨_, hb, ho, rfl⟩
  · exact ⟨b, hb, h1, h2⟩
theorem rev_plain (hd : ∀ n, Settled (d.tabs n)) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hp : s.table = some SES → avoids ["revoked_at"] s.sets = true) {x : V}
    (hr : Rev (d.effect T locks t) t x) : Rev d t x := by
  obtain ⟨hx, i, b, r, r', hb, hbo, hcom, hcur, hid, hne⟩ := hr
  rcases own_after h hb hbo with ha | ⟨a, q, ha, htab, hf, hac, hcom', hch⟩ | ⟨_, _, hn, _⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
  · exact ⟨hx, i, b, r, r', ha, hbo, hcom, hcur, hid, hne⟩
  · rw [hcur] at hch
    have e := change_col hch "revoked_at" (not_mem_of_avoids (hp htab) (by simp))
    rcases free_cases (hd SES) ha hf with ⟨_, hs⟩ | hown
    · rw [← hcom', hcom, hac] at hs; cases hs; exact absurd e hne
    · exact ⟨hx, i, a, r, q, ha, hown, hcom' ▸ hcom, hac, hid, fun h => hne (e.trans h)⟩
  · rw [hn] at hcom; cases hcom
  · rw [hnone] at hcur; cases hcur
end

/-! ### Steps of other transactions -/
/-- What a step of another transaction leaves alone, for one that holds rows. -/
structure Apart (d d' : Db) (u : Nat) : Prop where
  after : ∀ n i a, At d n i a → a.own = some u → At d' n i a
  before : ∀ n i a, At d' n i a → a.own = some u → At d n i a
  dev : ∀ i b r x, At d' DEV i b → b.com = some r → live r x → (∃ a r₀, At d DEV i a ∧ a.com = some r₀ ∧ live r₀ x) ∨ ∃ t, t ≠ u ∧ Holds d t x
theorem Apart.same {d d' : Db} (h : d'.tabs = d.tabs) (u : Nat) : Apart d d' u := by
  refine ⟨fun n i a ha _ => by simp only [At, h] at *; exact ha, fun n i a ha _ => by simp only [At, h] at *; exact ha, fun i b r x hb hc hl => .inl ⟨b, r, by simp only [At, h] at *; exact hb, hc, hl⟩⟩
theorem Own.apart {d d' : Db} {u : Nat} {X Y} (h : Apart d d' u) (ho : Own d u X Y) : Own d' u X Y :=
  ⟨fun i a r' ha h1 => ho.ses i a r' (h.before _ i a ha h1) h1, fun i a r' x ha h1 => ho.dev i a r' x (h.before _ i a ha h1) h1⟩
theorem Rev.apart {d d' : Db} {u : Nat} {x} (h : Apart d d' u) (hr : Rev d' u x) : Rev d u x := by
  obtain ⟨hx, i, a, r, r', ha, ho, hh⟩ := hr; exact ⟨hx, i, a, r, r', h.before _ i a ha ho, ho, hh⟩
theorem Rev.holds {d : Db} {u : Nat} {x} (hr : Rev d u x) : Holds d u x := by
  obtain ⟨hx, i, a, r, r', ha, ho, hc, _, hi, _⟩ := hr; exact ⟨hx, i, a, r, ha, ho, hc, hi⟩
theorem holds_one {sch} {w : World} (hb : Base sch w) (hk : ["id"] ∈ keysOf sch SES) {t u : Nat} {x : V} (h1 : Holds w.db t x) (h2 : Holds w.db u x) : t = u := by
  obtain ⟨hx, i, a, r, ha, hao, hac, hai⟩ := h1
  obtain ⟨_, j, b, s, hb', hbo, hbc, hbi⟩ := h2
  have := com_unique (hb.unique SES _ hk) ha hb' hac hbc (sameKey_one (hai.trans hbi.symm) (hai ▸ hx))
  subst this; cases at_uniq ha hb'; exact Option.some.inj (hao.symm.trans hbo)
theorem J.apart {Φ : Lib} {sch} {w : World} (hb : Base sch w) (hk : ["id"] ∈ keysOf sch SES) {d' : Db} {i : Nat} {q : St} {c : Conn}
    (h : ∀ u, c.tx = some u → Apart w.db d' u) (hj : J Φ i q c w.db) : J Φ i q c d' := by
  intro u hu
  have h := h u hu
  have hj := hj u hu
  have clash : ∀ x, Rev d' u x → ∀ t, t ≠ u → ¬ Holds w.db t x := fun x hr t ht hh => ht (holds_one hb hk hh (Rev.holds (hr.apart h)))
  cases q with
  | idle => exact Own.apart h hj
  | fresh => intro n i a ha ho; exact hj n i a (h.before n i a ha ho) ho
  | held x w n =>
    obtain ⟨h1, hx, i, a, r, ha, ho, hr⟩ := hj
    exact ⟨h1.apart h, hx, i, a, r, h.after _ i a ha ho, ho, hr⟩
  | revoked x =>
    refine ⟨hj.1.apart h, fun old hs hr i b r hb' hc hl => ?_⟩
    rcases h.dev i b r _ hb' hc hl with ⟨a, r₀, ha, hac, hal⟩ | ⟨t, ht, hh⟩
    · rcases hj.2 old hs (hr.apart h) i a r₀ ha hac hal with ⟨h1, h2⟩ | h1
      · have := h.after _ i a ha h1; cases at_uniq hb' this; exact .inl ⟨h1, h2⟩
      · exact .inr h1
    · exact absurd hh (clash _ hr t ht)
  | retired x =>
    refine ⟨hj.1.apart h, fun hr i b r hb' hc hl => ?_⟩
    rcases h.dev i b r _ hb' hc hl with ⟨a, r₀, ha, hac, hal⟩ | ⟨t, ht, hh⟩
    · obtain ⟨h1, h2⟩ := hj.2 (hr.apart h) i a r₀ ha hac hal
      have := h.after _ i a ha h1; cases at_uniq hb' this; exact ⟨h1, h2⟩
    · exact absurd hh (clash _ hr t ht)
/-- Every state of a task keeps its activations fenced. -/
theorem J.fenced {Φ : Lib} {i q c d t} (h : J Φ i q c d) (ht : c.tx = some t) : Fenced d t := by
  intro j a r' x ha ho hc hl
  have h := h t ht
  cases q with
  | idle => exact (h.dev j a r' x ha ho hc hl).imp id False.elim
  | fresh => exact absurd ho (h _ j a ha)
  | held y w n =>
    refine (h.1.dev j a r' x ha ho hc hl).imp id fun hy => ?_
    obtain ⟨hx, i, b, r, hb, hbo, hbc, hbi, _⟩ := h.2
    rw [show x = _ from hy.1]; exact ⟨hx, i, b, r, hb, hbo, hbc, hbi⟩
  | revoked y => exact (h.1.dev j a r' x ha ho hc hl).imp id False.elim
  | retired y => exact (h.1.dev j a r' x ha ho hc hl).imp id False.elim
theorem effect_apart {Φ : Lib} {sch c t old ps s rows T locks u} {d : Db} (h : Stmt.exec Φ sch c t old d.tabs ps s = some (T, rows)) (hu : u ≠ t) : Apart d (d.effect T locks t) u :=
  ⟨fun n i a => held_after h hu, fun n i a => held_before h hu, fun i b r x hb hc hl => .inl (by obtain ⟨a, h1, h2⟩ := com_before h hb hc; exact ⟨a, r, h1, h2, hl⟩)⟩
theorem commit_apart {d : Db} {i t u : Nat} (hf : Fenced d t) (hu : u ≠ t) : Apart d (d.commit i t) u := by
  refine ⟨fun n i a ha ho => ?_, fun n i a ha ho => ?_, fun i b r x hb hc hl => ?_⟩
  · simp only [At, Db.commit, commit_get, ha, Option.map_some]; rw [ite_eq_right (by simp [ho, hu])]
  · simp only [At, Db.commit, commit_get] at ha
    obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp ha
    split at ho <;> simp_all [At]
  · simp only [At, Db.commit, commit_get] at hb
    obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp hb
    by_cases h1 : a.own = some t
    · simp only [h1, ite_true] at hc
      rcases hf i a r x ha h1 hc hl with ⟨r₀, h2, h3⟩ | h2
      · exact .inl ⟨a, r₀, ha, h2, h3⟩
      · exact .inr ⟨t, Ne.symm hu, h2⟩
    · simp only [h1, ite_false] at hc; exact .inl ⟨a, r, ha, hc, hl⟩
theorem rollback_apart {d : Db} {t u : Nat} (hu : u ≠ t) : Apart d (d.rollback t) u := by
  refine ⟨fun n i a ha ho => ?_, fun n i a ha ho => ?_, fun i b r x hb hc hl => ?_⟩
  · simp only [At, Db.rollback, rollback_get, ha, Option.map_some]; rw [ite_eq_right (by simp [ho, hu])]
  · simp only [At, Db.rollback, rollback_get] at ha
    obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp ha
    split at ho <;> simp_all [At]
  · simp only [At, Db.rollback, rollback_get] at hb
    obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp hb
    exact .inl ⟨a, r, ha, by split at hc <;> exact hc, hl⟩


/-! ### The four statements -/
theorem all_contains {l m : List Q} (h : l.all m.contains = true) {q : Q} (hq : q ∈ l) : q ∈ m := by
  simpa using List.all_eq_true.mp h q hq
section
variable {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old : Tabs} {ps : List V} {s : Stmt} {rows : List V} {d : Db} {T : Tabs} {adv : List V}

theorem lock_effect (hd : ∀ n, Settled (d.tabs n)) (hs : locks s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hf : ∀ n i a, At d n i a → a.own ≠ some t) (hr : rows ≠ []) :
    Lock (d.effect T adv t) t (id_ Φ (arg ps 0)) (cast Φ "text" (arg ps 1)) (cast Φ "text" (arg ps 2)) := by
  cases s with
  | sel s =>
    simp only [locks, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hs
    obtain ⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩ := hs
    obtain ⟨x, hx⟩ := List.exists_mem_of_ne_nil _ hr
    obtain ⟨i, a, b, r, ha, hfr, hac, hb, hbo, hbc, hbr, hc, _⟩ := lock_rows h h1 h3 h2 hx
    have hc := holds_conjs.mp hc
    have e1 := holds_par.mp (hc _ (all_contains h5 (q := eqPar s.alias "id" "uuid" 0) (by simp)))
    have e2 := holds_par.mp (hc _ (all_contains h5 (q := eqPar s.alias "wallet_address" "text" 1) (by simp)))
    have e3 := holds_par.mp (hc _ (all_contains h5 (q := eqPar s.alias "network" "text" 2) (by simp)))
    have e4 := holds_isNull.mp (hc _ (all_contains h5 (q := .isNull (.col s.alias "revoked_at")) (by simp)))
    simp only [Scope.with, ite_true, Q.eval] at e1 e2 e3 e4
    rw [h4] at ha hb
    refine ⟨fun h => e1.2 (e1.1.trans h), i, b, r, hb, hbo, ?_, e1.1, e4, e2.1, e3.1⟩
    rcases free_cases (hd SES) ha hfr with ⟨_, he⟩ | ho
    · rw [hbc, he, hac]
    · exact absurd ho (hf SES i a ha)
  | _ => simp [locks] at hs
theorem locks_plain (hs : locks s = true) : s.sets = [] ∧ ∀ i, s ≠ .ins i := by
  cases s <;> simp_all [locks, Stmt.sets]
theorem revoke_own (hd : ∀ n, Settled (d.tabs n)) (hs : revokes s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hf : ∀ n i a, At d n i a → a.own ≠ some t) :
    Own (d.effect T adv t) t (This Φ (arg ps 0)) none2 := by
  cases s with
  | upd s =>
    simp only [revokes, Bool.and_eq_true, beq_iff_eq] at hs
    obtain ⟨⟨h1, h2⟩, h3⟩ := hs
    constructor
    · intro i b r' hb hbo hbc
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, hfr, hac, hcom, hch⟩ | ⟨_, _, _, _, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact absurd hbo (hf SES i b ha)
      · rw [hbc] at hch
        have e1 := change_col hch "id" (not_mem_of_avoids (names := ["id"]) (l := s.sets) h3 (by simp))
        have e2 := holds_par.mp (holds_conjs.mp hch.1 (eqPar "" "id" "uuid" 0) (by simpa using h2))
        simp only [Scope.with, ite_true] at e2
        rcases free_cases (hd SES) ha hfr with ⟨_, he⟩ | ho
        · exact .inr ⟨r, by rw [hcom, he, hac], e1, .inr ⟨e2.1, fun h => e2.2 (e2.1.trans h)⟩⟩
        · exact absurd ho (hf SES i a ha)
      · exact hadd.elim
      · rw [hnone] at hbc; cases hbc
    · intro i b r' x hb hbo hbc hl
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, _⟩ | ⟨_, _, _, _, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact absurd hbo (hf DEV i b ha)
      · simp [Stmt.table, h1, SES, DEV] at htab
      · exact hadd.elim
      · rw [hnone] at hbc; cases hbc
  | _ => simp [revokes] at hs
theorem retire_own (hs : retires s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {X} (ho : Own d t X none2) : Own (d.effect T adv t) t X none2 := by
  cases s with
  | upd s =>
    simp only [retires, Bool.and_eq_true, beq_iff_eq] at hs
    obtain ⟨⟨h1, h2⟩, h3⟩ := hs
    constructor
    · intro i b r' hb hbo hbc
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, _⟩ | ⟨_, _, _, _, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact ho.ses i b r' ha hbo hbc
      · simp [Stmt.table, h1, SES, DEV] at htab
      · exact hadd.elim
      · rw [hnone] at hbc; cases hbc
    · intro i b r' x hb hbo hbc hl
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, hfr, hac, hcom, hch⟩ | ⟨_, _, _, _, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact ho.dev i b r' x ha hbo hbc hl
      · rw [hbc] at hch
        have := hl.1; rw [Option.some.inj hch.2, assign_only h3] at this; cases this
      · exact hadd.elim
      · rw [hnone] at hbc; cases hbc
  | _ => simp [retires] at hs
theorem retire_done (hd : ∀ n, Settled (d.tabs n)) (hs : retires s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows))
    (hp : Rev d t (id_ Φ (arg ps 0)) → ∀ i a r, At d DEV i a → a.com = some r → live r (id_ Φ (arg ps 0)) →
      Done t (id_ Φ (arg ps 0)) a ∨ ∃ o r₀, (old DEV)[i]? = some o ∧ o.view t = some r₀ ∧ live r₀ (id_ Φ (arg ps 0)))
    (hr : Rev (d.effect T adv t) t (id_ Φ (arg ps 0))) : ∀ i a r, At (d.effect T adv t) DEV i a → a.com = some r → live r (id_ Φ (arg ps 0)) → Done t (id_ Φ (arg ps 0)) a := by
  cases s with
  | upd s =>
    have hs' := hs
    simp only [retires, Bool.and_eq_true, beq_iff_eq] at hs
    obtain ⟨⟨h1, h2⟩, h3⟩ := hs
    have hr : Rev d t (id_ Φ (arg ps 0)) := rev_plain hd h (by simp [Stmt.table, h1, SES, DEV]) hr
    have match_ : ∀ r, live r (id_ Φ (arg ps 0)) → s.cond.holds Φ c ps (scope0.with "" r) = true := by
      intro r hl
      refine holds_conjs.mpr fun q hq => ?_
      have := all_contains h2 hq
      simp only [List.mem_cons, List.not_mem_nil, or_false] at this
      rcases this with rfl | rfl
      · exact holds_par.mpr ⟨by simp only [Scope.with, ite_true]; exact hl.2, by simp only [Scope.with, ite_true]; rw [hl.2]; exact hr.1⟩
      · exact holds_iff.mpr (by simpa [Q.eval, Scope.with] using hl.1)
    intro i b r hb hbc hl
    obtain ⟨a, ha, hac⟩ := com_before h hb hbc
    have dead : ∀ x, ¬ live (assign Φ c ps (scope0.with "" x) s.sets x) (id_ Φ (arg ps 0)) := by
      intro x hx; have := hx.1; rw [assign_only h3] at this; cases this
    have keep : Done t (id_ Φ (arg ps 0)) a → Done t (id_ Φ (arg ps 0)) b := by
      rintro ⟨h4, h5⟩
      obtain ⟨b', hb', hbo, _⟩ := lock_keeps h ha h4
      cases at_uniq (d := d.effect T adv t) hb hb'
      refine ⟨hbo, fun r' hr' => ?_⟩
      rcases own_after h hb hbo with ha' | ⟨a', q, ha', _, _, _, _, hch⟩ | ⟨hn, _⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · cases at_uniq ha ha'; exact h5 r' hr'
      · rw [hr'] at hch; rw [Option.some.inj hch.2]; exact dead q
      · exact absurd (ha.symm.trans hn) (by simp)
      · rw [hnone] at hr'; cases hr'
    rcases hp hr i a r ha hac hl with h4 | ⟨o, r₀, ho, hv, hl₀⟩
    · exact keep h4
    · by_cases hdone : Done t (id_ Φ (arg ps 0)) a
      · exact keep hdone
      obtain ⟨hf, hx⟩ := upd_reaches h (by rw [h1]; exact ho) (by rw [h1]; exact ha) hv (match_ r₀ hl₀)
      cases hac' : a.cur with
      | none =>
        rcases free_cases (hd DEV) ha hf with ⟨_, he⟩ | ho'
        · rw [hac, hac'] at he; cases he
        · exact absurd ⟨ho', by simp [hac']⟩ hdone
      | some x =>
        cases hcx : s.cond.holds Φ c ps (scope0.with "" x) with
        | true =>
          have := (hx x hac').1 hcx; rw [h1] at this
          cases at_uniq (d := d.effect T adv t) hb this
          exact ⟨rfl, fun r' hr' => by cases hr'; exact dead x⟩
        | false =>
          have hnl : ¬ live x (id_ Φ (arg ps 0)) := fun hl => by rw [match_ x hl] at hcx; cases hcx
          rcases free_cases (hd DEV) ha hf with ⟨_, he⟩ | ho'
          · rw [hac, hac'] at he; cases he; exact absurd hl hnl
          · exact absurd ⟨ho', fun r' hr' => by rw [hac'] at hr'; cases hr'; exact hnl⟩ hdone
  | _ => simp [retires] at hs
theorem register_own (hs : registers s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (ho : Own d t none1 (Mine Φ (arg ps 3) (arg ps 1) (arg ps 2))) (hx : id_ Φ (arg ps 3) ≠ .undef)
    (hw : cast Φ "text" (arg ps 1) ≠ .undef) (hn : cast Φ "text" (arg ps 2) ≠ .undef) : Own (d.effect T adv t) t none1 (Mine Φ (arg ps 3) (arg ps 1) (arg ps 2)) := by
  have nn_eq : ∀ v : V, v ≠ .undef → nn v = v := by intro v hv; cases v <;> simp_all [nn]
  cases s with
  | ins s =>
    simp only [registers, Bool.and_eq_true, beq_iff_eq, List.all_cons, List.all_nil, Bool.and_true] at hs
    obtain ⟨h1, ⟨a1, a2⟩, ⟨b1, b2⟩, c1, c2⟩ := hs
    have row : ∀ g sc, (outputs Φ c ps g sc s.row).col "session_id" = id_ Φ (arg ps 3) ∧ (outputs Φ c ps g sc s.row).col "wallet_address" = cast Φ "text" (arg ps 1) ∧
        (outputs Φ c ps g sc s.row).col "network" = cast Φ "text" (arg ps 2) := by
      intro g sc; exact ⟨by rw [outputs_only a1]; exact nn_eq _ hx, by rw [outputs_only b1]; exact nn_eq _ hw, by rw [outputs_only c1]; exact nn_eq _ hn⟩
    constructor
    · intro i b r' hb hbo hbc
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, _⟩ | ⟨_, htab, _⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact ho.ses i b r' ha hbo hbc
      · simp [Stmt.table, h1, SES, DEV] at htab
      · simp [Stmt.table, h1, SES, DEV] at htab
      · rw [hnone] at hbc; cases hbc
    · intro i b r' x hb hbo hbc hl
      rcases own_after h hb hbo with ha | ⟨a, r, ha, htab, hfr, hac, hcom, hch⟩ | ⟨_, _, _, hnew, hadd⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
      · exact ho.dev i b r' x ha hbo hbc hl
      · rw [hbc] at hch
        obtain ⟨_, sets, hsets, he⟩ := hch
        simp only [hsets, Option.getD_some] at a2 b2 c2
        obtain ⟨r1, r2, r3⟩ := row noGroup scope0
        right
        rw [Option.some.inj he] at hl ⊢
        refine ⟨?_, ?_, ?_⟩
        · rw [← hl.2, assign_only a2]; simpa [Q.eval, Scope.with] using r1
        · rw [assign_only b2]; simpa [Q.eval, Scope.with] using r2
        · rw [assign_only c2]; simpa [Q.eval, Scope.with] using r3
      · rw [hnew] at hbc; cases hbc
        rw [show b.init = _ from hadd] at hl ⊢
        obtain ⟨r1, r2, r3⟩ := row noGroup scope0
        exact .inr ⟨by rw [← hl.2, r1], r2, r3⟩
      · rw [hnone] at hbc; cases hbc
  | _ => simp [registers] at hs
end


theorem Own.weaken {d t X Y Y'} (h : Own d t X Y) (hY : ∀ r x, Y r x → Y' r x) : Own d t X Y' := ⟨h.ses, fun i a r' x h1 h2 h3 h4 => (h.dev i a r' x h1 h2 h3 h4).imp id (hY _ _)⟩
theorem own_none {d : Db} {t X Y} (h : ∀ n i a, At d n i a → a.own ≠ some t) : Own d t X Y := ⟨fun i a _ ha ho => absurd ho (h _ i a ha), fun i a _ _ ha ho => absurd ho (h _ i a ha)⟩
theorem mine_congr {Φ x w n} (r r' y : V) (h1 : r'.col "wallet_address" = r.col "wallet_address") (h2 : r'.col "network" = r.col "network") (h : Mine Φ x w n r y) : Mine Φ x w n r' y :=
  ⟨h.1, h1.trans h.2.1, h2.trans h.2.2⟩
theorem done_plain {Φ : Lib} {sch c t old ps s rows T adv} {d : Db} (h : Stmt.exec Φ sch c t old d.tabs ps s = some (T, rows)) (hp : plain s = true) {x : V} {i : Nat} {a b : Slot}
    (ha : At d DEV i a) (hb : At (d.effect T adv t) DEV i b) (hdone : Done t x a) : Done t x b := by
  obtain ⟨h1, h2⟩ := hdone
  obtain ⟨b', hb', hbo, _⟩ := lock_keeps h ha h1
  cases at_uniq (d := d.effect T adv t) hb hb'
  refine ⟨hbo, fun r' hr' hl => ?_⟩
  rcases own_after h hb hbo with ha' | ⟨a', q, ha', htab, _, hac, _, hch⟩ | ⟨hn, _⟩ | ⟨_, _, _, _, _, _, hnone, _⟩
  · cases at_uniq ha ha'; exact h2 r' hr' hl
  · cases at_uniq ha ha'
    rw [hr'] at hch
    simp only [plain, Bool.and_eq_true] at hp
    have h3 := hp.2
    simp only [htab, bne_self_eq_false, Bool.false_or, Bool.and_eq_true] at h3
    refine h2 q hac ⟨?_, change_col hch "session_id" (not_mem_of_avoids h3.1 (by simp)) ▸ hl.2⟩
    rcases change_or hch "active" with e | ⟨p, hp, hpf, sc, _, e⟩
    · exact e ▸ hl.1
    · have := List.all_eq_true.mp h3.2 p hp
      simp only [hpf, bne_self_eq_false, Bool.false_or, beq_iff_eq] at this
      rw [this] at e; have := hl.1; rw [e] at this; cases this
  · exact absurd (ha.symm.trans hn) (by simp)
  · rw [hnone] at hr'; cases hr'
theorem lock_effect_keeps {Φ : Lib} {sch c t old ps s rows T adv} {d : Db} {x w n} (h : Stmt.exec Φ sch c t old d.tabs ps s = some (T, rows)) (hl : Lock d t x w n) : Lock (d.effect T adv t) t x w n := by
  obtain ⟨hx, i, a, r, ha, ho, hc, hr⟩ := hl
  obtain ⟨b, hb, hbo, hbc⟩ := lock_keeps h ha ho
  exact ⟨hx, i, b, r, hb, hbo, hbc.trans hc, hr⟩
theorem plain_rev {s : Stmt} (h : plain s = true) : s.table = some SES → avoids ["revoked_at"] s.sets = true := by
  intro ht
  simp only [plain, Bool.and_eq_true] at h
  have := h.1.2; simp only [ht, bne_self_eq_false, Bool.false_or] at this
  simp only [avoids, List.all_eq_true] at this ⊢
  intro p hp; have := this p hp; simp_all
theorem fenced_apart {d d' : Db} {u : Nat} (h : Apart d d' u) (hf : Fenced d u) : Fenced d' u := by
  intro i a r' x ha ho hc hl
  refine (hf i a r' x (h.before _ i a ha ho) ho hc hl).imp id fun hh => ?_
  obtain ⟨hx, j, b, r, hb, hbo, hr⟩ := hh
  exact ⟨hx, j, b, r, h.after _ j b hb hbo, hbo, hr⟩
theorem count_rows (Φ : Lib) (rows : List V) : (count Φ (rowsAnswer rows)).truthy = true → rows ≠ [] := by
  intro h hn; subst hn; simp [count, rowsAnswer, V.field, V.ofList, V.len, V.truthy] at h

/-- The protocol of every task of the service, as far as sessions and devices go. -/
def protocol (Φ : Lib) (sch : List Table) (hk : ["id"] ∈ keysOf sch SES) : Protocol Φ sch (fun _ _ _ => True) where
  M := machine Φ sch
  idle := .idle
  G := G
  J := J Φ
  zero _ := ⟨fun i j a b r s h => by simp [At, World.empty] at h, fun t i a r' x h => by simp [At, World.empty] at h, fun i t T h => by simp [World.empty] at h⟩
  arrive _ _ _ := fun t h => by simp [Conn.idle] at h
  keeps _ _ _ h := h.1
  call w i q c f a r hb hg _ hj _ := ⟨⟨hg.clean, hg.fenced, fun i t T h => by
      simp only [Db.called, List.mem_cons] at h; rcases h with h | h
      · cases h
      · exact hg.log i t T h⟩, J.apart hb hk (fun u _ => .same (by rfl) u) hj, fun _ _ _ _ h => h.apart hb hk fun u _ => .same (by rfl) u⟩
  begin w i q c hb hg hr hc hj hok := by
    refine ⟨⟨hg.clean, hg.fenced, hg.log⟩, ?_, fun _ _ _ _ _ h => h.apart hb hk fun u _ => .same (by rfl) u⟩
    intro t ht n i a ha ho
    cases ht
    exact absurd (hb.old _ (hb.owner n i a _ ha ho)) (Nat.lt_irrefl _)
  noBegin _ _ _ _ _ hj _ := hj
  send w i q t l s ps hb hg hr hj hok := by
    intro u hu; have := hj u hu
    cases q with
    | revoked x =>
      refine ⟨this.1, fun old ho hr i a r ha hac hl => ?_⟩
      cases ho; cases hu
      by_cases ho : a.own = some t
      · by_cases hcur : ∃ r', a.cur = some r' ∧ live r' (id_ Φ x)
        · obtain ⟨r', h1, h2⟩ := hcur; exact .inr ⟨a, r', ha, by simp [Slot.view, ho, h1], h2⟩
        · exact .inl ⟨ho, fun r' h1 h2 => hcur ⟨r', h1, h2⟩⟩
      · exact .inr ⟨a, r, ha, by simp [Slot.view, ho, hac], hl⟩
    | _ => exact this
  effect w i q t l old s ps T rows u hb hg hr hj hok hx _ _ := by
    intro d
    have hjt := hj t rfl
    have key : J Φ i ((machine Φ sch).next q (.sql s ps) (.ok (rowsAnswer rows))) ⟨some t, none, l⟩ d := by
      intro t' ht'; cases ht'
      by_cases hret : ∃ x, q = .revoked x ∧ retires s = true ∧ arg ps 0 = x
      · obtain ⟨x, rfl, h1, rfl⟩ := hret
        simp only [machine, h1, and_self, ite_true]
        exact ⟨retire_own h1 hx hjt.1, retire_done hb.settled h1 hx (hjt.2 old rfl)⟩
      by_cases hp : plain s = true
      · cases q with
        | idle => exact own_plain hb.settled hx hp (fun _ _ _ _ _ h => h) hjt
        | fresh =>
          have o1 : Own d t none1 none2 := own_plain hb.settled hx hp (fun _ _ _ _ _ h => h) (own_none hjt)
          simp only [machine, hp, ite_true]
          by_cases hs : locks s = true
          · simp only [hs, ite_true]
            by_cases hn : (count Φ (rowsAnswer rows)).truthy = true
            · simp only [hn, ite_true]
              exact ⟨o1.weaken fun _ _ h => h.elim, lock_effect hb.settled hs hx hjt (count_rows Φ rows hn)⟩
            · simp only [hn, ite_false]; exact o1
          · simp only [hs, ite_false]; exact o1
        | held x y z => exact ⟨own_plain hb.settled hx hp mine_congr hjt.1, lock_effect_keeps hx hjt.2⟩
        | revoked x =>
          have hn : ¬ (retires s = true ∧ arg ps 0 = x) := fun h => hret ⟨x, rfl, h⟩
          simp only [machine, hn, ite_false]
          exact ⟨own_plain hb.settled hx hp (fun _ _ _ _ _ h => h) hjt.1, fun _ h => by cases h⟩
        | retired x =>
          refine ⟨own_plain hb.settled hx hp (fun _ _ _ _ _ h => h) hjt.1, fun hr i b r hb' hc hl => ?_⟩
          obtain ⟨a, ha, hac⟩ := com_before hx hb' hc
          exact done_plain hx hp ha hb' (hjt.2 (rev_plain hb.settled hx (plain_rev hp) hr) i a r ha hac hl)
      · have hok := hok.2.resolve_left hp
        cases q with
        | idle => exact hok.elim
        | fresh =>
          have hs : locks s = false := by cases s <;> simp_all [locks, revokes]
          simp only [machine, hs, hp, ite_false, Bool.false_eq_true]
          exact ⟨revoke_own hb.settled hok hx hjt, fun _ h => by cases h⟩
        | held x y z =>
          obtain ⟨h1, rfl, rfl, rfl⟩ := hok
          have hl := hjt.2
          obtain ⟨_, _, _, r, _, _, _, e1, _, e2, e3⟩ := hl
          exact ⟨register_own h1 hx hjt.1 (e1 ▸ col_ne_undef r _) (e2 ▸ col_ne_undef r _) (e3 ▸ col_ne_undef r _), lock_effect_keeps hx hjt.2⟩
        | revoked x => exact absurd ⟨x, rfl, hok⟩ hret
        | retired x => exact hok.elim
    refine ⟨⟨?_, ?_, hg.log⟩, key, fun j q' c' hij hr' hc' h => h.apart hb hk fun u hu => effect_apart hx (fun h => hc' (h ▸ hu))⟩
    · intro i j a b r s ha hb' hac hbc hl
      obtain ⟨a', ha', hac'⟩ := com_before hx ha hac
      obtain ⟨b', hb'', hbc'⟩ := com_before hx hb' hbc
      exact hg.clean i j a' b' r s ha' hb'' hac' hbc' hl
    · intro t'
      by_cases ht : t' = t
      · subst ht; exact key.fenced rfl
      · exact fenced_apart (effect_apart hx ht) (hg.fenced t')
  commit w i q t c r hb hg hr hc hj hok := by
    have hf := hj.fenced hc
    have hjt := hj t hc
    have apart : ∀ u, u ≠ t → Apart w.db (w.db.commit i t) u := fun u hu => commit_apart hf hu
    refine ⟨⟨?_, ?_, ?_⟩, fun t h => by simp [Conn.idle] at h, fun j q' c' hij hr' hc' h => h.apart hb hk fun u hu => apart u (fun h => hc' (h ▸ hu))⟩
    · intro i j a' b' r s ha' hb' hac hbc hl
      simp only [At, Db.commit, commit_get] at ha' hb'
      obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp ha'
      obtain ⟨b, hb'', rfl⟩ := Option.map_eq_some_iff.mp hb'
      -- The session row this transaction leaves, against the committed one.
      have ses : ∀ X, Own w.db t X none2 ∨ (∃ Y, Own w.db t none1 Y) → b.own = some t → b.cur = some s → s.col "revoked_at" = .null ∨
          ∃ s₀, b.com = some s₀ ∧ s.col "id" = s₀.col "id" ∧ (s.col "revoked_at" = s₀.col "revoked_at" ∨ X (s₀.col "id")) := by
        intro X h ho hc
        rcases h with h | ⟨Y, h⟩
        · exact h.ses j b s hb'' ho hc
        · refine (h.ses j b s hb'' ho hc).imp id ?_
          rintro ⟨s₀, h1, h2, h3⟩; exact ⟨s₀, h1, h2, h3.imp id False.elim⟩
      by_cases ho1 : a.own = some t <;> by_cases ho2 : b.own = some t <;> simp only [ho1, ho2, ite_true, ite_false] at hac hbc
      · -- Both rows are this transaction's.
        cases q with
        | fresh => exact absurd ho1 (hjt _ i a ha)
        | revoked x => exact absurd rfl (hok x)
        | idle =>
          rcases hjt.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3 | h3⟩
          · exact h
          · rcases hjt.dev i a r _ ha ho1 hac hl with ⟨r₀, h4, h5⟩ | h
            · rw [h3]; exact hg.clean i j a b r₀ s₀ ha hb'' h4 h1 (h2 ▸ h5)
            · exact h.elim
          · exact h3.elim
        | held x y z =>
          rcases hjt.1.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3 | h3⟩
          · exact h
          · rw [h3]
            rcases hjt.1.dev i a r _ ha ho1 hac hl with ⟨r₀, h4, h5⟩ | h
            · exact hg.clean i j a b r₀ s₀ ha hb'' h4 h1 (h2 ▸ h5)
            · obtain ⟨hx, k, e, s₁, he, _, hec, hei, her, _⟩ := hjt.2
              have := com_unique (hb.unique SES _ hk) he hb'' hec h1 (sameKey_one (by rw [hei, ← h2]; exact h.1.symm) (hei ▸ hx))
              subst this; cases at_uniq he hb''; rw [hec] at h1; cases h1; exact her
          · exact h3.elim
        | retired x =>
          rcases hjt.1.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3⟩
          · exact h
          · rcases hjt.1.dev i a r _ ha ho1 hac hl with ⟨r₀, h4, h5⟩ | h
            · rw [h2] at h5
              have h6 := hg.clean i j a b r₀ s₀ ha hb'' h4 h1 h5
              by_cases h7 : s.col "revoked_at" = s₀.col "revoked_at"
              · exact h7.trans h6
              · obtain ⟨h8, h9⟩ := h3.resolve_left h7
                have hrev : Rev w.db t (id_ Φ x) := ⟨h9, j, b, s₀, s, hb'', ho2, h1, hbc, h8, h7⟩
                exact absurd ((h2.trans h8) ▸ hl : live r (id_ Φ x)) ((hjt.2 hrev i a r₀ ha h4 (h8 ▸ h5)).2 r hac)
            · exact h.elim
      · -- The device is, the session is not.
        rcases hf i a r _ ha ho1 hac hl with ⟨r₀, h4, h5⟩ | ⟨hx, k, e, s₁, he, heo, hec, hei⟩
        · exact hg.clean i j a b r₀ s ha hb'' h4 hbc h5
        · have := com_unique (hb.unique SES _ hk) he hb'' hec hbc (sameKey_one hei (hei ▸ hx))
          subst this; cases at_uniq he hb''; exact absurd heo ho2
      · -- The session is, the device is not.
        cases q with
        | fresh => exact absurd ho2 (hjt _ j b hb'')
        | revoked x => exact absurd rfl (hok x)
        | idle =>
          rcases hjt.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3 | h3⟩
          · exact h
          · rw [h3]; exact hg.clean i j a b r s₀ ha hb'' hac h1 (h2 ▸ hl)
          · exact h3.elim
        | held x y z =>
          rcases hjt.1.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3 | h3⟩
          · exact h
          · rw [h3]; exact hg.clean i j a b r s₀ ha hb'' hac h1 (h2 ▸ hl)
          · exact h3.elim
        | retired x =>
          rcases hjt.1.ses j b s hb'' ho2 hbc with h | ⟨s₀, h1, h2, h3⟩
          · exact h
          · rw [h2] at hl
            have h6 := hg.clean i j a b r s₀ ha hb'' hac h1 hl
            by_cases h7 : s.col "revoked_at" = s₀.col "revoked_at"
            · exact h7.trans h6
            · obtain ⟨h8, h9⟩ := h3.resolve_left h7
              have hrev : Rev w.db t (id_ Φ x) := ⟨h9, j, b, s₀, s, hb'', ho2, h1, hbc, h8, h7⟩
              exact absurd (hjt.2 hrev i a r ha hac (h8 ▸ hl)).1 ho1
      · exact hg.clean i j a b r s ha hb'' hac hbc hl
    · intro u
      by_cases hu : u = t
      · subst hu
        intro i a r' x ha ho
        simp only [At, Db.commit, commit_get] at ha
        obtain ⟨b, hb', rfl⟩ := Option.map_eq_some_iff.mp ha
        split at ho <;> simp_all
      · exact fenced_apart (apart u hu) (hg.fenced u)
    · intro i' t' T hl
      simp only [Db.commit, List.mem_cons, Event.commit.injEq] at hl
      rcases hl with ⟨rfl, rfl, rfl⟩ | hl
      · intro k a r' x ha ho hcur hlive
        cases q with
        | fresh => exact absurd ho (hjt _ k a ha)
        | revoked x => exact absurd rfl (hok x)
        | idle => exact (hjt.dev k a r' x ha ho hcur hlive).imp id False.elim
        | retired y => exact (hjt.1.dev k a r' x ha ho hcur hlive).imp id False.elim
        | held y w' n =>
          refine (hjt.1.dev k a r' x ha ho hcur hlive).imp id fun h => ?_
          obtain ⟨hx, j, b, s, h1, h2, h3, h4, h5, h6, h7⟩ := hjt.2
          exact ⟨j, b, s, h1, h2, h3, h4.trans h.1.symm, h5, h6.trans h.2.1.symm, h7.trans h.2.2.symm⟩
      · exact hg.log i' t' T hl
  undo w i t c hb hg hr hc := by
    have apart : ∀ u, u ≠ t → Apart w.db (w.db.rollback t) u := fun u hu => rollback_apart hu
    refine ⟨⟨?_, ?_, hg.log⟩, fun j q' c' hij hr' hc' h => h.apart hb hk fun u hu => apart u (fun h => hc' (h ▸ hu))⟩
    · intro i j a' b' r s ha' hb' hac hbc hl
      simp only [At, Db.rollback, rollback_get] at ha' hb'
      obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp ha'
      obtain ⟨b, hb'', rfl⟩ := Option.map_eq_some_iff.mp hb'
      exact hg.clean i j a b r s ha hb'' (by split at hac <;> exact hac) (by split at hbc <;> exact hbc) hl
    · intro u
      by_cases hu : u = t
      · subst hu
        intro i a r' x ha ho
        simp only [At, Db.rollback, rollback_get] at ha
        obtain ⟨b, hb', rfl⟩ := Option.map_eq_some_iff.mp ha
        split at ho <;> simp_all
      · exact fenced_apart (apart u hu) (hg.fenced u)
  failed _ _ _ _ _ _ _ _ _ _ _ _ _ := fun t h => by cases h
  lose _ _ _ _ _ _ _ _ _ := fun t h => by cases h
  rollback _ _ _ _ _ _ _ _ _ _ _ := fun t h => by cases h
  refused _ _ _ _ _ _ _ hc _ _ := fun t h => by simp [hc] at h
  noCommit _ _ _ _ _ hc _ _ _ := fun t h => by simp [hc] at h
  noRollback _ _ _ _ _ hc _ _ := fun t h => by simp [hc] at h

end Platform.Devices
