import World
/-! Reading facts off a statement: what its conditions imply, what its assignments and new rows hold, and how the rows a
transaction holds move under its own steps and those of others. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform

def Q.conjs : Q → List Q
  | .and a b => a.conjs ++ b.conjs
  | q => [q]
def Stmt.cond : Stmt → Q
  | .sel s => s.cond
  | .upd s => s.cond
  | .del s => s.cond
  | _ => .lit .null
/-- A column always holds a value or null. -/
def nn : V → V
  | .undef => .null
  | v => v
@[simp] theorem nn_col (r : V) (f : String) : nn (r.col f) = r.col f := by
  unfold V.col; cases r.get f <;> rfl
/-- A parameter as a text column holds it. -/
def asText (Φ : Lib) (v : V) : V := nn (cast Φ "text" v)
theorem as_text {Φ : Lib} {r : V} {f : String} {v : V} (h : r.col f = cast Φ "text" v) : r.col f = asText Φ v := by rw [asText, ← h, nn_col]
theorem col_put_same (o : V) (f : String) (x : V) : (o.put f x).col f = nn x := by simp [V.col, nn]; split <;> simp_all
theorem col_ne_undef (r : V) (f : String) : r.col f ≠ .undef := by unfold V.col; split <;> simp_all
theorem cast_ne (Φ : Lib) (ty : String) (v : V) : cast Φ ty .null = .null ∧ cast Φ ty .undef = .null := ⟨rfl, rfl⟩

section
variable {Φ : Lib} {c : Ctx} {ps : List V} {sc : Scope}
theorem holds_iff {q : Q} : q.holds Φ c ps sc = true ↔ q.eval Φ c ps noGroup sc = .bool true := by unfold Q.holds; exact decide_eq_true_iff
theorem holds_and {a b : Q} : (Q.and a b).holds Φ c ps sc = true ↔ a.holds Φ c ps sc = true ∧ b.holds Φ c ps sc = true := by
  simp only [holds_iff, Q.eval]
  generalize a.eval Φ c ps noGroup sc = x
  generalize b.eval Φ c ps noGroup sc = y
  constructor
  · intro h; unfold sqlAnd at h; split at h <;> simp_all
  · rintro ⟨rfl, rfl⟩; rfl
theorem holds_conjs {q : Q} : q.holds Φ c ps sc = true ↔ ∀ a ∈ q.conjs, a.holds Φ c ps sc = true := by
  induction q with
  | and a b iha ihb => rw [holds_and, iha, ihb]; simp only [Q.conjs, List.mem_append]; exact ⟨fun h a ha => ha.elim (h.1 a) (h.2 a), fun h => ⟨fun a ha => h a (.inl ha), fun a ha => h a (.inr ha)⟩⟩
  | _ => simp [Q.conjs]
theorem holds_eq {a b : Q} : (Q.eq a b).holds Φ c ps sc = true ↔ a.eval Φ c ps noGroup sc = b.eval Φ c ps noGroup sc ∧ a.eval Φ c ps noGroup sc ≠ .null := by
  simp only [holds_iff, Q.eval, sqlEq]
  split
  · next h => constructor
              · intro h'; cases h'
              · rintro ⟨h1, h2⟩; rcases h with h | h
                · exact absurd h h2
                · exact absurd (h1.trans h) h2
  · next h => simp only [not_or] at h; simp [h.1]
theorem holds_isNull {a : Q} : (Q.isNull a).holds Φ c ps sc = true ↔ a.eval Φ c ps noGroup sc = .null := by simp [holds_iff, Q.eval]
theorem holds_lt {a b : Q} : (Q.lt a b).holds Φ c ps sc = true → sqlLt Φ (a.eval Φ c ps noGroup sc) (b.eval Φ c ps noGroup sc) = .bool true := fun h => holds_iff.mp h
/-- A condition `column = $i` pins the column. -/
theorem holds_par {al f ty : String} {i : Nat} : (Q.eq (.col al f) (.par i ty)).holds Φ c ps sc = true ↔ (sc al).col f = cast Φ ty (ps.getD i .undef) ∧ (sc al).col f ≠ .null := by
  rw [holds_eq]; rfl
end

theorem foldl_put (l : List (String × V)) (o : V) (f : String) : (l.foldl (fun o p => o.put p.1 p.2) o).col f = o.col f ∨ ∃ p ∈ l, p.1 = f ∧ (l.foldl (fun o p => o.put p.1 p.2) o).col f = nn p.2 := by
  induction l generalizing o with
  | nil => exact .inl rfl
  | cons p ps ih =>
    simp only [List.foldl_cons]
    rcases ih (o.put p.1 p.2) with h | ⟨q, hq, h1, h2⟩
    · by_cases hp : p.1 = f
      · subst hp; exact .inr ⟨p, by simp, rfl, by rw [h, col_put_same]⟩
      · rw [col_put _ _ _ _ hp] at h; exact .inl h
    · exact .inr ⟨q, by simp [hq], h1, h2⟩
/-- Whether a list of assignments gives a column, and always this value. -/
def only (f : String) (q : Q) (l : List (String × Q)) : Bool := l.any (fun p => p.1 = f) && l.all fun p => p.1 ≠ f || p.2 = q
theorem foldl_only {l : List (String × V)} {f : String} {v : V} (h : ∃ p ∈ l, p.1 = f) (h' : ∀ p ∈ l, p.1 = f → p.2 = v) (o : V) :
    (l.foldl (fun o p => o.put p.1 p.2) o).col f = nn v := by
  induction l generalizing o with
  | nil => obtain ⟨p, hp, _⟩ := h; cases hp
  | cons p ps ih =>
    simp only [List.foldl_cons]
    by_cases hps : ∃ p ∈ ps, p.1 = f
    · exact ih hps (fun q hq => h' q (by simp [hq])) _
    · obtain ⟨q, hq, hqf⟩ := h
      rcases List.mem_cons.mp hq with rfl | hq
      · rcases foldl_put ps (o.put q.1 q.2) f with h1 | ⟨r, hr, hrf, _⟩
        · rw [h1, ← hqf, col_put_same, h' q (by simp) hqf]
        · exact absurd ⟨r, hr, hrf⟩ hps
      · exact absurd ⟨q, hq, hqf⟩ hps
section
variable {Φ : Lib} {c : Ctx} {ps : List V} {sc : Scope}
theorem outputs_only {g} {f : String} {q : Q} {l : List (String × Q)} (h : only f q l = true) : (outputs Φ c ps g sc l).col f = nn (q.eval Φ c ps g sc) := by
  simp only [only, Bool.and_eq_true, List.any_eq_true, List.all_eq_true, Bool.or_eq_true, decide_eq_true_eq] at h
  obtain ⟨⟨p, hp, hf⟩, h2⟩ := h
  refine foldl_only (l := l.map fun p => (p.1, p.2.eval Φ c ps g sc)) ⟨(p.1, _), List.mem_map.mpr ⟨p, hp, rfl⟩, hf⟩ ?_ _
  rintro _ hx hxf
  obtain ⟨y, hy, rfl⟩ := List.mem_map.mp hx
  rcases h2 y hy with h | h
  · simp only [ne_eq, decide_not, Bool.not_eq_true', decide_eq_false_iff_not] at h; exact absurd hxf h
  · rw [h]
theorem assign_foldl (sets : List (String × Q)) (r : V) : assign Φ c ps sc sets r = (sets.map fun p => (p.1, p.2.eval Φ c ps noGroup sc)).foldl (fun o p => o.put p.1 p.2) r := by
  simp [assign, List.foldl_map]
theorem assign_only {f : String} {q : Q} {sets : List (String × Q)} {r : V} (h : only f q sets = true) : (assign Φ c ps sc sets r).col f = nn (q.eval Φ c ps noGroup sc) := by
  simp only [only, Bool.and_eq_true, List.any_eq_true, List.all_eq_true, Bool.or_eq_true, decide_eq_true_eq] at h
  obtain ⟨⟨p, hp, hf⟩, h2⟩ := h
  rw [assign_foldl]
  refine foldl_only ⟨(p.1, _), List.mem_map.mpr ⟨p, hp, rfl⟩, hf⟩ ?_ _
  rintro _ hx hxf
  obtain ⟨y, hy, rfl⟩ := List.mem_map.mp hx
  rcases h2 y hy with h | h
  · simp only [ne_eq, decide_not, Bool.not_eq_true', decide_eq_false_iff_not] at h; exact absurd hxf h
  · rw [h]
theorem assign_or (f : String) (sets : List (String × Q)) (r : V) : (assign Φ c ps sc sets r).col f = r.col f ∨ ∃ p ∈ sets, p.1 = f ∧ (assign Φ c ps sc sets r).col f = nn (p.2.eval Φ c ps noGroup sc) := by
  rw [assign_foldl]
  rcases foldl_put (sets.map fun p => (p.1, p.2.eval Φ c ps noGroup sc)) r f with h | ⟨p, hp, h1, h2⟩
  · exact .inl h
  · obtain ⟨q, hq, rfl⟩ := List.mem_map.mp hp; exact .inr ⟨q, hq, h1, h2⟩
end
/-- The scope a changed row is assigned in: `""` is the row itself. -/
theorem change_or {Φ : Lib} {c ps} {s : Stmt} {r r' : V} (h : s.change Φ c ps r (some r')) (f : String) :
    r'.col f = r.col f ∨ ∃ p ∈ s.sets, p.1 = f ∧ ∃ sc : Scope, sc "" = r ∧ r'.col f = nn (p.2.eval Φ c ps noGroup sc) := by
  cases s with
  | sel s => rw [Option.some.inj h.2]; exact .inl rfl
  | upd s =>
    rw [Option.some.inj h.2]
    rcases assign_or (Φ := Φ) (c := c) (ps := ps) (sc := scope0.with "" r) f s.sets r with h | ⟨p, hp, h1, h2⟩
    · exact .inl h
    · exact .inr ⟨p, hp, h1, _, by simp [Scope.with], h2⟩
  | del s => cases h.2
  | ins s =>
    obtain ⟨_, sets, h1, h2⟩ := h
    rw [Option.some.inj h2]
    rcases assign_or (Φ := Φ) (c := c) (ps := ps) (sc := (scope0.with "" r).with "excluded" (outputs Φ c ps noGroup scope0 s.row)) f sets r with h | ⟨p, hp, h3, h4⟩
    · exact .inl h
    · exact .inr ⟨p, by simpa [Stmt.sets, h1] using hp, h3, _, by simp [Scope.with], h4⟩
  | bare => exact h.elim

/-! ### Rows held by a transaction -/
theorem free_iff {t : Nat} {s : Slot} : s.free t = true ↔ s.own = none ∨ s.own = some t := by simp [Slot.free]
section
variable {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old now T : Tabs} {ps : List V} {s : Stmt} {rows : List V}
/-- A row held by another transaction does not move. -/
theorem held_after (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {a : Slot} {u : Nat} (hu : u ≠ t) (ha : (now n)[i]? = some a) (ho : a.own = some u) : (T n)[i]? = some a := by
  obtain ⟨b, hb, h1⟩ := (exec_moves h n).2.old i a ha
  rcases h1 with rfl | ⟨hf, _⟩
  · exact hb
  · rcases free_iff.mp hf with hf | hf <;> simp_all
theorem held_before (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {a : Slot} {u : Nat} (hu : u ≠ t) (ha : (T n)[i]? = some a) (ho : a.own = some u) : (now n)[i]? = some a := by
  cases hb : (now n)[i]? with
  | some b =>
    obtain ⟨b', hb', h1⟩ := (exec_moves h n).2.old i b hb
    rw [ha] at hb'; cases hb'
    rcases h1 with rfl | ⟨_, _, h1, _⟩
    · rfl
    · simp_all
  | none => have := ((exec_moves h n).2.new i a ha hb).2.1; simp_all
theorem com_after (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {a : Slot} (ha : (now n)[i]? = some a) : ∃ b, (T n)[i]? = some b ∧ b.com = a.com := by
  obtain ⟨b, hb, h1⟩ := (exec_moves h n).2.old i a ha
  exact ⟨b, hb, by rcases h1 with rfl | ⟨_, _, _, h1, _⟩ <;> simp_all⟩
theorem com_before (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {b : Slot} {r : V} (hb : (T n)[i]? = some b) (hr : b.com = some r) : ∃ a, (now n)[i]? = some a ∧ a.com = some r := by
  cases ha : (now n)[i]? with
  | some a => obtain ⟨b', hb', h1⟩ := com_after h ha; rw [hb] at hb'; cases hb'; exact ⟨a, rfl, h1 ▸ hr⟩
  | none => have := ((exec_moves h n).2.new i b hb ha).1; simp_all
/-- Only the statement's own table gets a new row. -/
theorem adds_table (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {b : Slot} (hb : (T n)[i]? = some b) (ha : (now n)[i]? = none) : s.table = some n := by
  obtain ⟨hsame, hm⟩ := exec_moves h n
  have hadd := (hm.new i b hb ha).2.2.2
  apply Classical.byContradiction; intro hn
  cases s with
  | ins s => rw [hsame hn fun _ h => h, ha] at hb; cases hb
  | _ => exact hadd.elim
/-- The transaction's own rows after its statement: held before and untouched, reached now, new, or deleted with a row they refer to. -/
theorem own_after (h : s.exec Φ sch c t old now ps = some (T, rows)) {n : String} {i : Nat} {b : Slot} (hb : (T n)[i]? = some b) (ho : b.own = some t) :
    (now n)[i]? = some b ∨ (∃ a r, (now n)[i]? = some a ∧ s.table = some n ∧ a.free t = true ∧ a.cur = some r ∧ b.com = a.com ∧ s.change Φ c ps r b.cur) ∨
    ((now n)[i]? = none ∧ s.table = some n ∧ b.com = none ∧ b.cur = some b.init ∧ s.adds Φ c ps b.init) ∨
    (∃ a r, (now n)[i]? = some a ∧ a.free t = true ∧ a.cur = some r ∧ b.com = a.com ∧ b.cur = none ∧ s.drags Φ c ps sch n r) := by
  obtain ⟨hsame, hm⟩ := exec_moves h n
  cases ha : (now n)[i]? with
  | some a =>
    obtain ⟨b', hb', h1⟩ := hm.old i a ha
    rw [hb] at hb'; cases hb'
    rcases h1 with rfl | ⟨h1, ⟨r, h2, ⟨hn, h3⟩ | ⟨h5, h3⟩⟩, _, h4, _⟩
    · exact .inl rfl
    · exact .inr (.inl ⟨a, r, rfl, hn, h1, h2, h4, h3⟩)
    · exact .inr (.inr (.inr ⟨a, r, rfl, h1, h2, h4, h3, h5⟩))
  | none => obtain ⟨h1, _, h2, h3⟩ := hm.new i b hb ha; exact .inr (.inr (.inl ⟨rfl, adds_table h hb ha, h1, h2, h3⟩))
end
/-- A row free for the transaction has one version, or is already its own. -/
theorem free_cases {l : List Slot} (hd : Settled l) {i : Nat} {a : Slot} (ha : l[i]? = some a) {t : Nat} (hf : a.free t = true) : (a.own = none ∧ a.com = a.cur) ∨ a.own = some t := by
  rcases free_iff.mp hf with h | h
  · exact .inl ⟨h, hd i a ha h⟩
  · exact .inr h
theorem com_unique {key : List String} {l : List Slot} (hu : Unique key l) {i j : Nat} {a b : Slot} {x y : V} (ha : l[i]? = some a) (hb : l[j]? = some b) (hx : a.com = some x) (hy : b.com = some y)
    (hs : sameKey key x y = true) : i = j := by
  apply Classical.byContradiction; intro hij
  exact (hu i j a b hij ha hb).1 ⟨x, y, hx, hy, hs⟩
theorem sameKey_one {k : String} {x y : V} (h : x.col k = y.col k) (hn : x.col k ≠ .null) : sameKey [k] x y = true := by simp [sameKey, h, h ▸ hn]

theorem reachedRows_mem {t : Nat} {p : V → Bool} {old now : List Slot} {r : V} (h : r ∈ reachedRows t p old now) :
    ∃ (i : Nat) (o a : Slot), old[i]? = some o ∧ now[i]? = some a ∧ reached t p o a = true ∧ a.cur = some r := by
  induction old generalizing now with
  | nil => cases now <;> simp [reachedRows] at h
  | cons o os ih => cases now with
    | nil => simp [reachedRows] at h
    | cons a as =>
      simp only [reachedRows, List.mem_append] at h
      rcases h with h | h
      · split at h
        · next hr => exact ⟨0, o, a, rfl, rfl, hr, by simpa using h⟩
        · cases h
      · obtain ⟨i, o', a', h1, h2, h3⟩ := ih h; exact ⟨i + 1, o', a', h1, h2, h3⟩
theorem mem_answer {Φ : Lib} {c ps} {s : Sel} {tabs base x} (hj : s.joins = []) (ha : s.agg = false) (h : x ∈ answer Φ c ps s tabs base) :
    ∃ r ∈ base, s.cond.holds Φ c ps (scope0.with s.alias r) = true ∧ x = outputs Φ c ps noGroup (scope0.with s.alias r) s.cols := by
  simp only [answer, hj, joined, ha, Bool.false_eq_true, ite_false] at h
  obtain ⟨p, hp, rfl⟩ := List.mem_map.mp h
  suffices ∃ r ∈ base, s.cond.holds Φ c ps (scope0.with s.alias r) = true ∧ p.2 = scope0.with s.alias r by
    obtain ⟨r, h1, h2, h3⟩ := this; exact ⟨r, h1, h2, by rw [h3]⟩
  have key : ∀ q ∈ ((base.map (scope0.with s.alias)).filter fun sc => s.cond.holds Φ c ps sc).map (fun sc => (s.order.map fun o => (o.1.eval Φ c ps noGroup sc, o.2), sc)),
      ∃ r ∈ base, s.cond.holds Φ c ps (scope0.with s.alias r) = true ∧ q.2 = scope0.with s.alias r := by
    intro q hq
    obtain ⟨sc, h1, rfl⟩ := List.mem_map.mp hq
    obtain ⟨h1, h2⟩ := List.mem_filter.mp h1
    obtain ⟨r, h3, rfl⟩ := List.mem_map.mp h1
    exact ⟨r, h3, h2, rfl⟩
  apply key
  revert hp
  split <;> split <;> intro hp <;> first
    | exact List.mem_of_mem_take hp
    | exact hp
    | exact List.mem_mergeSort.mp (List.mem_of_mem_take hp)
    | exact List.mem_mergeSort.mp hp
/-- Every row that SELECT ... FOR UPDATE returns is, from then on, held by the transaction in the version returned. -/
theorem lock_rows {Φ : Lib} {sch c t old now ps T rows} {s : Sel} (h : Stmt.exec Φ sch c t old now ps (.sel s) = some (T, rows)) (hl : s.lock = true) (hj : s.joins = []) (ha : s.agg = false)
    {x : V} (hx : x ∈ rows) : ∃ (i : Nat) (a b : Slot) (r : V), (now s.tbl)[i]? = some a ∧ a.free t = true ∧ a.cur = some r ∧ (T s.tbl)[i]? = some b ∧ b.own = some t ∧ b.com = a.com ∧ b.cur = some r ∧
      s.cond.holds Φ c ps (scope0.with s.alias r) = true ∧ x = outputs Φ c ps noGroup (scope0.with s.alias r) s.cols := by
  have hm := (exec_moves h s.tbl).2
  simp only [Stmt.exec, hl, ite_true] at h
  split at h; · cases h
  next hw =>
  split at h; · cases h
  next hw' =>
  simp only [Option.some.injEq, Prod.mk.injEq] at h
  rw [← h.2] at hx
  obtain ⟨r, hr, h1, h2⟩ := mem_answer (s := { s with limit := none }) hj ha hx
  obtain ⟨i, o, a, h3, h4, h5, h6⟩ := reachedRows_mem hr
  have hb : (T s.tbl)[i]? = some { a with cur := a.cur.bind some, own := some t } := by
    rw [← h.1, Tabs.with_same, touch_get, h4, h3]; simp [h5]
  have hf : a.free t = true := by
    cases hs : s.skip with
    | false =>
      simp only [hs, Bool.not_false, Bool.true_and, Bool.not_eq_true] at hw
      simp only [reached, Bool.and_eq_true] at h5
      exact waits_get hw i o a h3 h4 (by simpa [hs] using h5.1)
    | true =>
      simp only [hs, Bool.true_and, Bool.not_eq_true, List.any_eq_false] at hw'
      have := hw' (o, a) (List.mem_iff_getElem?.mpr ⟨i, by simp [List.getElem?_zip_eq_some, h3, h4]⟩)
      simp only [hs] at h5
      cases hf : a.free t <;> simp_all
  exact ⟨i, a, _, r, h4, hf, h6, hb, rfl, rfl, by simp [h6], h1, h2⟩
/-- An UPDATE reaches every row its snapshot shows matching, unless the newest version no longer matches. -/
theorem upd_reaches {Φ : Lib} {sch c t old now ps T rows} {s : Upd} (h : Stmt.exec Φ sch c t old now ps (.upd s) = some (T, rows)) {i : Nat} {o a : Slot} {r : V}
    (ho : (old s.tbl)[i]? = some o) (ha : (now s.tbl)[i]? = some a) (hr : o.view t = some r) (hp : s.cond.holds Φ c ps (scope0.with "" r) = true) :
    a.free t = true ∧ ∀ x, a.cur = some x →
      (s.cond.holds Φ c ps (scope0.with "" x) = true → (T s.tbl)[i]? = some { a with cur := some (assign Φ c ps (scope0.with "" x) s.sets x), own := some t }) ∧
      (s.cond.holds Φ c ps (scope0.with "" x) = false → (T s.tbl)[i]? = some a) := by
  simp only [Stmt.exec] at h
  split at h; · cases h
  next hw =>
  simp only [Option.some.injEq, Prod.mk.injEq] at h
  refine ⟨waits_get (by simpa using hw) i o a ho ha (by simp [hr, hp]), fun x hx => ⟨fun hc => ?_, fun hc => ?_⟩⟩ <;>
    (rw [← h.1, Tabs.with_same, touch_get, ha, ho]; simp [reached, hr, hp, hx, hc])
end Platform
