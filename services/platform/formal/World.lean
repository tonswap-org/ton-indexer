import Sql
/-! The whole service: any number of tasks over one database, interleaved at every statement, and the induction that
turns a protocol each task keeps to into a fact about every reachable state. -/
set_option linter.unusedSimpArgs false
namespace Platform

@[simp] theorem Tabs.with_same (T : Tabs) (n : String) (l : List Slot) : T.with n l n = l := by simp [Tabs.with]
theorem Tabs.with_other (T : Tabs) (n m : String) (l : List Slot) (h : n ≠ m) : T.with n l m = T m := by simp [Tabs.with, h]

def commitTab (t : Nat) (l : List Slot) : List Slot := l.map fun s => if s.own = some t then { s with com := s.cur, own := none } else s
def rollbackTab (t : Nat) (l : List Slot) : List Slot := l.map fun s => if s.own = some t then { s with cur := s.com, own := none } else s

/-- A committed transaction with the tables as they were just before, or an outside call with its answer. -/
inductive Event
  | commit (task tx : Nat) (tabs : Tabs)
  | call (task : Nat) (f : String) (args : V) (r : Answer)
structure Db where
  tabs : Tabs
  /-- The transaction that holds each advisory lock. -/
  adv : V → Option Nat
  /-- When each transaction began. -/
  start : Nat → Int
  /-- What has happened, newest first. Only the theorems read it. -/
  log : List Event
/-- The connection of a task: its open transaction and the snapshot of the statement it has sent. `lost` says that the
connection broke while a transaction was open. -/
structure Conn where
  tx : Option Nat
  snap : Option Tabs
  lost : Bool
structure Task where
  proc : Proc
  conn : Conn
structure World where
  db : Db
  clock : Int
  /-- The next transaction number. -/
  fresh : Nat
  tasks : Nat → Option Task

def release (adv : V → Option Nat) (t : Nat) : V → Option Nat := fun k => if adv k = some t then none else adv k
def Db.commit (d : Db) (i t : Nat) : Db :=
  { d with tabs := fun n => commitTab t (d.tabs n), adv := release d.adv t, log := .commit i t d.tabs :: d.log }
def Db.rollback (d : Db) (t : Nat) : Db := { d with tabs := fun n => rollbackTab t (d.tabs n), adv := release d.adv t }
def Db.called (d : Db) (i : Nat) (f : String) (a : V) (r : Answer) : Db := { d with log := .call i f a r :: d.log }
def Db.begun (d : Db) (t : Nat) (now : Int) : Db := { d with start := fun x => if x = t then now else d.start x }
def Db.effect (d : Db) (T : Tabs) (locks : List V) (t : Nat) : Db := { d with tabs := T, adv := fun x => if x ∈ locks then some t else d.adv x }
def World.put (w : World) (i : Nat) (p : Task) (d : Db := w.db) : World := { w with db := d, tasks := fun j => if i = j then some p else w.tasks j }
def rowsAnswer (rows : List V) : V := V.nil.put "rows" (V.ofList rows)
def Conn.idle : Conn := ⟨none, none, false⟩

/-- One step. A statement takes its snapshot when it begins and has its effect later, when no other transaction holds a
row it wants. `Start` says which programs may arrive; `New` is an assumption about the rows a statement inserts. -/
inductive Step (Φ : Lib) (sch : List Table) (Start : Proc → Prop) (New : Tabs → Stmt → List V → Prop) (w : World) : World → Prop
  | tick (n : Nat) : Step Φ sch Start New w { w with clock := w.clock + n }
  | arrive (i : Nat) (p : Proc) : w.tasks i = none → Start p → Step Φ sch Start New w (w.put i ⟨p, .idle⟩)
  | call (i : Nat) (c : Conn) (f : String) (a : V) (k : Answer → Proc) (r : Answer) : w.tasks i = some ⟨.act (.ext f a) k, c⟩ →
      Step Φ sch Start New w (w.put i ⟨k r, c⟩ (w.db.called i f a r))
  | begin (i : Nat) (c : Conn) (k : Answer → Proc) : w.tasks i = some ⟨.act (.ctl .begin) k, c⟩ → c.tx = none →
      Step Φ sch Start New w { w.put i ⟨k (.ok .undef), some w.fresh, none, false⟩ (w.db.begun w.fresh w.clock) with fresh := w.fresh + 1 }
  | noBegin (i : Nat) (c : Conn) (k : Answer → Proc) (e : V) : w.tasks i = some ⟨.act (.ctl .begin) k, c⟩ →
      Step Φ sch Start New w (w.put i ⟨k (.error e), c⟩)
  | send (i t : Nat) (l : Bool) (s : Stmt) (ps : List V) (k : Answer → Proc) : w.tasks i = some ⟨.act (.sql s ps) k, some t, none, l⟩ →
      Step Φ sch Start New w (w.put i ⟨.act (.sql s ps) k, some t, some w.db.tabs, l⟩)
  | effect (i t : Nat) (l : Bool) (s : Stmt) (ps : List V) (k : Answer → Proc) (old T : Tabs) (rows : List V) (u : V → Bool) :
      w.tasks i = some ⟨.act (.sql s ps) k, some t, some old, l⟩ →
      s.exec Φ sch ⟨w.db.start t, w.clock, u⟩ t old w.db.tabs ps = some (T, rows) →
      (∀ x ∈ s.locks Φ ⟨w.db.start t, w.clock, u⟩ ps, w.db.adv x = none ∨ w.db.adv x = some t) → New w.db.tabs s ps →
      Step Φ sch Start New w (w.put i ⟨k (.ok (rowsAnswer rows)), some t, none, l⟩ (w.db.effect T (s.locks Φ ⟨w.db.start t, w.clock, u⟩ ps) t))
  /-- A statement may fail at any time. PostgreSQL then ends the transaction. -/
  | failed (i t : Nat) (c : Conn) (s : Stmt) (ps : List V) (k : Answer → Proc) (e : V) : w.tasks i = some ⟨.act (.sql s ps) k, c⟩ → c.tx = some t →
      Step Φ sch Start New w (w.put i ⟨k (.error e), none, none, c.lost⟩ (w.db.rollback t))
  | refused (i : Nat) (c : Conn) (s : Stmt) (ps : List V) (k : Answer → Proc) (e : V) : w.tasks i = some ⟨.act (.sql s ps) k, c⟩ → c.tx = none →
      Step Φ sch Start New w (w.put i ⟨k (.error e), c⟩)
  /-- The connection, or the whole process, may be lost at any time. -/
  | lose (i t : Nat) (p : Task) : w.tasks i = some p → p.conn.tx = some t →
      Step Φ sch Start New w (w.put i ⟨p.proc, none, none, true⟩ (w.db.rollback t))
  /-- The answer to COMMIT may be lost although it took effect. -/
  | commit (i t : Nat) (c : Conn) (k : Answer → Proc) (r : Answer) : w.tasks i = some ⟨.act (.ctl .commit) k, c⟩ → c.tx = some t →
      Step Φ sch Start New w (w.put i ⟨k r, .idle⟩ (w.db.commit i t))
  /-- COMMIT of a transaction that a failed statement ended is answered without an error; on a lost connection it is not. -/
  | noCommit (i : Nat) (c : Conn) (k : Answer → Proc) (r : Answer) : w.tasks i = some ⟨.act (.ctl .commit) k, c⟩ → c.tx = none →
      (c.lost = true → ∃ e, r = .error e) → Step Φ sch Start New w (w.put i ⟨k r, c⟩)
  | rollback (i t : Nat) (c : Conn) (k : Answer → Proc) (r : Answer) : w.tasks i = some ⟨.act (.ctl .rollback) k, c⟩ → c.tx = some t →
      Step Φ sch Start New w (w.put i ⟨k r, .idle⟩ (w.db.rollback t))
  | noRollback (i : Nat) (c : Conn) (k : Answer → Proc) (r : Answer) : w.tasks i = some ⟨.act (.ctl .rollback) k, c⟩ → c.tx = none →
      Step Φ sch Start New w (w.put i ⟨k r, c⟩)
def World.empty (clock : Int) : World := ⟨⟨fun _ => [], fun _ => none, fun _ => 0, []⟩, clock, 0, fun _ => none⟩
inductive Reach (Φ : Lib) (sch : List Table) (Start : Proc → Prop) (New : Tabs → Stmt → List V → Prop) : World → Prop
  | zero (clock : Int) : Reach Φ sch Start New (.empty clock)
  | step (w w' : World) : Reach Φ sch Start New w → Step Φ sch Start New w w' → Reach Φ sch Start New w'

/-! ### What a statement can change -/
section
variable (Φ : Lib) (c : Ctx) (ps : List V)
/-- The one table a statement writes or locks, but for the rows that are deleted with a row of it. -/
def Stmt.table : Stmt → Option String
  | .sel s => if s.lock then some s.tbl else none
  | .ins s => some s.tbl
  | .upd s => some s.tbl
  | .del s => some s.tbl
  | .bare .. => none
/-- What it makes of a row it reaches. -/
def Stmt.change : Stmt → V → Option V → Prop
  | .sel s, r, r' => s.cond.holds Φ c ps (scope0.with s.alias r) = true ∧ r' = some r
  | .upd s, r, r' => s.cond.holds Φ c ps (scope0.with "" r) = true ∧ r' = some (assign Φ c ps (scope0.with "" r) s.sets r)
  | .del s, r, r' => s.cond.holds Φ c ps (scope0.with "" r) = true ∧ r' = none
  | .ins s, r, r' => (∃ k ∈ s.keys, sameKey k (outputs Φ c ps noGroup scope0 s.row) r = true) ∧
      ∃ sets, s.sets = some sets ∧ r' = some (assign Φ c ps ((scope0.with "" r).with "excluded" (outputs Φ c ps noGroup scope0 s.row)) sets r)
  | .bare .., _, _ => False
/-- A row of table `n` that refers to a row of another table that the statement deletes. -/
def Stmt.drags (sch : List Table) (n : String) : Stmt → V → Prop
  | .del s, r => s.tbl ≠ n ∧ ∃ x, s.cond.holds Φ c ps (scope0.with "" x) = true ∧ ∃ l ∈ links sch n s.tbl, r.col l.1 = x.col l.2
  | _, _ => False
/-- What it makes of a row of table `n`: the change of a row it reaches, or the end of one that refers to a deleted row. -/
def Stmt.moves (sch : List Table) (n : String) (s : Stmt) (r : V) (r' : Option V) : Prop :=
  s.table = some n ∧ s.change Φ c ps r r' ∨ s.drags Φ c ps sch n r ∧ r' = none
/-- The row it adds. -/
def Stmt.adds : Stmt → V → Prop
  | .ins s, r => r = outputs Φ c ps noGroup scope0 s.row
  | _, _ => False
end

theorem opt_any {α : Type} {o : Option α} {p : α → Bool} : o.any p = true ↔ ∃ x, o = some x ∧ p x = true := by cases o <;> simp

/-- What transaction `t` did to a table: rows it could reach became its own, new rows are its own. -/
structure Moves (t : Nat) (R : V → Option V → Prop) (N : V → Prop) (l l' : List Slot) : Prop where
  old : ∀ (i : Nat) (s : Slot), l[i]? = some s → ∃ s' : Slot, l'[i]? = some s' ∧
    (s' = s ∨ (s.free t = true ∧ (∃ r, s.cur = some r ∧ R r s'.cur) ∧ s'.own = some t ∧ s'.com = s.com ∧ s'.init = s.init))
  new : ∀ (i : Nat) (s' : Slot), l'[i]? = some s' → l[i]? = none → s'.com = none ∧ s'.own = some t ∧ s'.cur = some s'.init ∧ N s'.init

theorem Moves.same (t : Nat) (R N) (l : List Slot) : Moves t R N l l := ⟨fun _ s h => ⟨s, h, .inl rfl⟩, fun _ _ h h' => by simp [h] at h'⟩

theorem touch_get (t : Nat) (p f) (old now : List Slot) (i : Nat) :
    (touch t p f old now)[i]? = now[i]?.map fun s => match old[i]? with
      | some o => if reached t p o s then { s with cur := s.cur.bind f, own := some t } else s
      | none => s := by
  induction now generalizing old i with
  | nil => cases old <;> simp [touch]
  | cons s ss ih => cases old with
    | nil => simp [touch]
    | cons o os => cases i <;> simp [touch, ih]
theorem waits_get {t : Nat} {p : V → Bool} {old now : List Slot} (h : waits t p old now = false) (i : Nat) (o s : Slot)
    (ho : old[i]? = some o) (hs : now[i]? = some s) (hp : (o.view t).any p = true) : s.free t = true := by
  induction now generalizing old i with
  | nil => simp at hs
  | cons a as ih => cases old with
    | nil => simp at ho
    | cons b bs =>
      simp only [waits, Bool.or_eq_false_iff] at h
      cases i with
      | zero => simp at ho hs; subst ho hs; simp_all
      | succ i => exact ih h.2 i (by simpa using ho) (by simpa using hs)
theorem touch_moves {t : Nat} {p : V → Bool} {f : V → Option V} {R N} {old now : List Slot}
    (hf : ∀ (i : Nat) (o s : Slot), old[i]? = some o → now[i]? = some s → reached t p o s = true → s.free t = true)
    (hR : ∀ r, p r = true → R r (f r)) : Moves t R N now (touch t p f old now) := by
  constructor
  · intro i s hs
    rw [touch_get, hs]
    cases ho : old[i]? with
    | none => exact ⟨s, by simp, .inl rfl⟩
    | some o =>
      by_cases hr : reached t p o s = true
      · refine ⟨{ s with cur := s.cur.bind f, own := some t }, by simp [hr], .inr ⟨hf i o s ho hs hr, ?_, rfl, rfl, rfl⟩⟩
        simp only [reached, Bool.and_eq_true] at hr
        obtain ⟨r, h1, h2⟩ := opt_any.mp hr.2
        exact ⟨r, h1, by simpa [h1] using hR r h2⟩
      · exact ⟨s, by simp [hr], .inl rfl⟩
  · intro i s' h h'
    simp [touch_get, h'] at h

theorem reachedRows_holds {t : Nat} {p : V → Bool} {old now : List Slot} {r : V} (h : r ∈ reachedRows t p old now) : p r = true := by
  induction old generalizing now with
  | nil => cases now <;> simp [reachedRows] at h
  | cons o os ih => cases now with
    | nil => simp [reachedRows] at h
    | cons a as =>
      simp only [reachedRows, List.mem_append] at h
      rcases h with h | h
      · split at h
        · next hr =>
          simp only [reached, Bool.and_eq_true] at hr
          rw [show a.cur = some r by simpa using h] at hr; exact hr.2
        · cases h
      · exact ih h
/-- Rows refer to another table only as the schema says. -/
theorem links_table {sch : List Table} {n tbl : String} {gone : List V} {r : V} (h : refers (links sch n tbl) gone r = true) : ∃ m ∈ sch, m.name = n := by
  cases hf : sch.find? (·.name = n) with
  | some m => exact ⟨m, List.mem_of_find?_eq_some hf, by simpa using List.find?_some hf⟩
  | none => simp [refers, links, hf] at h
theorem drop_moves {t : Nat} {q : V → Bool} {R N} {l : List Slot} (hf : ∀ x ∈ l, x.cur.any q = true → x.free t = true) (hR : ∀ r, q r = true → R r none) :
    Moves t R N l (drop t q l) := by
  constructor
  · intro i x hx
    by_cases hr : x.cur.any q = true
    · obtain ⟨r, h1, h2⟩ := opt_any.mp hr
      exact ⟨{ x with cur := none, own := some t }, by simp [drop, List.getElem?_map, hx, hr], .inr ⟨hf x (List.mem_of_getElem? hx) hr, ⟨r, h1, hR r h2⟩, rfl, rfl, rfl⟩⟩
    · exact ⟨x, by simp [drop, List.getElem?_map, hx, hr], .inl rfl⟩
  · intro i x hx hx'
    simp [drop, hx'] at hx

theorem sameKey_symm (k : List String) (a b : V) : sameKey k a b = sameKey k b a := by
  have : ∀ l : List String, (l.all fun k => (a.col k ≠ .null && a.col k = b.col k : Bool)) = l.all fun k => (b.col k ≠ .null && b.col k = a.col k : Bool) := by
    intro l; induction l with
    | nil => rfl
    | cons x xs ih => simp only [List.all_cons, ih]; congr 1; by_cases h : a.col x = b.col x <;> simp [h, eq_comm]
  exact this k

/-- An insert ends early without a change, or writes. -/
theorem ins_cases {Φ : Lib} {sch c t old now ps T rows} {s : Ins} (h : Stmt.exec Φ sch c t old now ps (.ins s) = some (T, rows)) :
    (T = now ∧ rows = []) ∨ s.write Φ sch c t now ps = some (T, rows) := by
  simp only [Stmt.exec] at h; split at h
  · simp only [Option.some.injEq, Prod.mk.injEq] at h; exact .inl ⟨h.1.symm, h.2.symm⟩
  · exact .inr h
theorem exec_moves {Φ : Lib} {sch c t old now ps s T rows} (h : Stmt.exec Φ sch c t old now ps s = some (T, rows)) (n : String) :
    (s.table ≠ some n → (∀ r, ¬ s.drags Φ c ps sch n r) → T n = now n) ∧ Moves t (s.moves Φ c ps sch n) (s.adds Φ c ps) (now n) (T n) := by
  cases s with
  | bare cols locks => simp only [Stmt.exec, Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact ⟨fun _ _ => rfl, .same ..⟩
  | sel s =>
    simp only [Stmt.exec] at h
    split at h
    next hl =>
      split at h; · cases h
      next hw =>
      split at h; · cases h
      next hw' =>
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rw [← h.1]
      refine ⟨fun hn _ => by simp [Stmt.table, hl] at hn; rw [Tabs.with_other]; simpa using hn, ?_⟩
      by_cases hn : s.tbl = n
      · subst hn
        simp only [Tabs.with_same]
        refine touch_moves (fun i o x ho hx hr => ?_) fun r hr => ?_
        · cases hs : s.skip with
          | false =>
            simp only [hs, Bool.not_false, Bool.true_and, Bool.not_eq_true] at hw
            simp only [reached, Bool.and_eq_true] at hr
            exact waits_get hw i o x ho hx (by simpa [hs] using hr.1)
          | true =>
            simp only [hs, Bool.true_and, Bool.not_eq_true, List.any_eq_false] at hw'
            have := hw' (o, x) (List.mem_iff_getElem?.mpr ⟨i, by simp [List.getElem?_zip_eq_some, ho, hx]⟩)
            simp only [hs] at hr
            cases hf : x.free t <;> simp_all
        · simp only [Bool.and_eq_true] at hr
          exact .inl ⟨by simp [Stmt.table, hl], hr.1, rfl⟩
      · rw [Tabs.with_other _ _ _ _ hn]; exact .same ..
    next => simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact ⟨fun _ _ => rfl, .same ..⟩
  | upd s =>
    simp only [Stmt.exec] at h
    split at h; · cases h
    next hw =>
    simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]
    refine ⟨fun hn _ => by simp [Stmt.table] at hn; rw [Tabs.with_other]; simpa using hn, ?_⟩
    by_cases hn : s.tbl = n
    · subst hn; simp only [Tabs.with_same]
      exact touch_moves (fun i o x ho hx hr => waits_get (by simpa using hw) i o x ho hx (by simp only [reached, Bool.and_eq_true] at hr; exact hr.1)) fun r hr => .inl ⟨rfl, hr, rfl⟩
    · rw [Tabs.with_other _ _ _ _ hn]; exact .same ..
  | del s =>
    simp only [Stmt.exec] at h
    split at h; · cases h
    next hw =>
    simp only [Bool.or_eq_true, not_or, Bool.not_eq_true, List.any_eq_false, Bool.and_eq_true, decide_eq_true_eq, not_and] at hw
    simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]
    by_cases hn : s.tbl = n
    · subst hn; simp only [ite_true]
      refine ⟨fun hn => absurd rfl hn, ?_⟩
      exact touch_moves (fun i o x ho hx hr => waits_get hw.1 i o x ho hx (by simp only [reached, Bool.and_eq_true] at hr; exact hr.1)) fun r hr => .inl ⟨rfl, hr, rfl⟩
    · simp only [hn, ite_false]
      -- A row that refers to a deleted one is dragged along, and is free.
      have hq : ∀ r, refers (links sch n s.tbl) (reachedRows t (fun r => s.cond.holds Φ c ps (scope0.with "" r)) (old s.tbl) (now s.tbl)) r = true →
          (Stmt.del s).drags Φ c ps sch n r := by
        intro r hr
        simp only [refers, List.any_eq_true, Bool.and_eq_true, decide_eq_true_eq] at hr
        obtain ⟨x, hx, l, hl, _, he⟩ := hr
        exact ⟨hn, x, reachedRows_holds hx, l, hl, he⟩
      refine ⟨fun _ hd => ?_, drop_moves (fun x hx hr => ?_) fun r hr => .inr ⟨hq r hr, rfl⟩⟩
      · refine List.map_id'' (fun x => ?_) _
        split
        · next hr => obtain ⟨r, _, hr⟩ := opt_any.mp hr; exact absurd (hq r hr) (hd r)
        · rfl
      · obtain ⟨r, _, h1⟩ := opt_any.mp hr
        obtain ⟨m, hm, hmn⟩ := links_table h1
        have := hw.2 m hm (by rw [hmn]; exact fun h => hn h.symm)
        rw [hmn] at this
        simp only [held, List.any_eq_false, Bool.and_eq_true, Bool.not_eq_true', Bool.or_eq_true, not_and, not_or] at this
        cases hf : x.free t with
        | true => rfl
        | false => exact absurd hr (this x hx hf).2
  | ins s =>
    refine (ins_cases h).elim (fun h => by rw [h.1]; exact ⟨fun _ _ => rfl, .same ..⟩) (fun h => ?_)
    simp only [Ins.write] at h
    split at h; · cases h
    next hb =>
    simp only [Bool.not_eq_true, List.any_eq_false, Bool.and_eq_true, not_and, Bool.not_eq_true', busy] at hb
    split at h
    next hc =>
      split at h
      next => simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact ⟨fun _ _ => rfl, .same ..⟩
      next sets hsets =>
        simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]
        refine ⟨fun hn _ => by simp [Stmt.table] at hn; rw [Tabs.with_other]; simpa using hn, ?_⟩
        by_cases hn : s.tbl = n
        · subst hn; simp only [Tabs.with_same]
          constructor
          · intro i x hx
            by_cases hp : x.cur.any (fun y => s.keys.any fun k => sameKey k (outputs Φ c ps noGroup scope0 s.row) y) = true
            · refine ⟨{ x with cur := x.cur.map fun y => assign Φ c ps ((scope0.with "" y).with "excluded" (outputs Φ c ps noGroup scope0 s.row)) sets y, own := some t },
                by simp [List.getElem?_map, hx, hp], .inr ⟨?_, ?_, rfl, rfl, rfl⟩⟩
              · obtain ⟨r, hr, hk⟩ := opt_any.mp hp
                obtain ⟨k, hk, hs⟩ := List.any_eq_true.mp hk
                cases hf : x.free t with
                | true => rfl
                | false =>
                  have := hb x (List.mem_of_getElem? hx) hf k (by simp [hk])
                  simp [hr, hs] at this
              · obtain ⟨r, hr, hk⟩ := opt_any.mp hp
                obtain ⟨k, hk, hs⟩ := List.any_eq_true.mp hk
                exact ⟨r, hr, .inl ⟨rfl, ⟨k, hk, hs⟩, sets, hsets, by simp [hr]⟩⟩
            · exact ⟨x, by simp [List.getElem?_map, hx, hp], .inl rfl⟩
          · intro i x hx hx'
            simp [hx'] at hx
        · rw [Tabs.with_other _ _ _ _ hn]; exact .same ..
    next hc =>
      split at h; · cases h
      next hd =>
      simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]
      refine ⟨fun hn _ => by simp [Stmt.table] at hn; rw [Tabs.with_other]; simpa using hn, ?_⟩
      by_cases hn : s.tbl = n
      · subst hn; simp only [Tabs.with_same]
        constructor
        · intro i x hx
          exact ⟨x, by rw [List.getElem?_append_left (List.getElem?_eq_some_iff.mp hx).1]; exact hx, .inl rfl⟩
        · intro i x hx hx'
          rw [List.getElem?_append_right (by simpa using hx')] at hx
          rw [List.getElem?_singleton] at hx; split at hx
          · cases hx; exact ⟨rfl, rfl, rfl, rfl⟩
          · cases hx
      · rw [Tabs.with_other _ _ _ _ hn]; exact .same ..


/-- A new row shares no unique key with another row, and none that another transaction may still commit or roll back. -/
theorem exec_new {Φ : Lib} {sch c t old now ps s T rows} (h : Stmt.exec Φ sch c t old now ps s = some (T, rows)) (n : String)
    (i : Nat) (x : Slot) (hx : (T n)[i]? = some x) (hi : (now n)[i]? = none) (key : List String) (hk : key ∈ keysOf sch n) (y : Slot) (hy : y ∈ now n) :
    (∀ r, y.cur = some r → sameKey key x.init r = false) ∧ (y.free t = false → ∀ r, y.com = some r → sameKey key x.init r = false) := by
  have hm := (exec_moves h n).2.new i x hx hi
  cases s with
  | ins s =>
    by_cases hn : s.tbl = n
    · subst hn
      have hxr : x.init = outputs Φ c ps noGroup scope0 s.row := hm.2.2.2
      rw [hxr]
      refine (ins_cases h).elim (fun h => by rw [h.1, hi] at hx; cases hx) (fun h => ?_)
      simp only [Ins.write] at h
      split at h; · cases h
      next hb =>
      simp only [Bool.not_eq_true, List.any_eq_false, Bool.and_eq_true, not_and, Bool.not_eq_true', busy] at hb
      split at h
      next =>
        split at h <;> (simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1] at hx)
        · simp [hi] at hx
        · simp [hi] at hx
      next =>
        split at h; · cases h
        next hd =>
        simp only [Bool.not_eq_true, Bool.or_eq_false_iff, List.any_eq_false, Bool.and_eq_true, not_and, Bool.not_eq_true', busy] at hd; obtain ⟨hb, hd⟩ := hd
        constructor
        · intro r hr
          have := hd y hy
          simp only [hr, Option.any_some, Bool.not_eq_true, List.any_eq_false] at this
          simpa using this key (by simp [hk])
        · intro hf r hr
          have := hb y hy hf key (by simp [hk])
          simp [hr] at this; exact this.1
    · exact absurd (by rw [(exec_moves h n).1 (by simpa [Stmt.table] using hn) fun _ h => h] at hx; exact hx) (by simp [hi])
  | _ => exact hm.2.2.2.elim

/-! ### Unique keys -/
def same (key : List String) (a b : Option V) : Prop := ∃ x y, a = some x ∧ b = some y ∧ sameKey key x y = true
/-- No two rows share a key, in the committed state or in the newest one, and a key given up inside a transaction is
taken again only inside it. -/
def Unique (key : List String) (l : List Slot) : Prop :=
  ∀ (i j : Nat) (a b : Slot), i ≠ j → l[i]? = some a → l[j]? = some b →
    ¬ same key a.com b.com ∧ ¬ same key a.cur b.cur ∧ (same key a.com b.cur → a.own = b.own ∧ a.own ≠ none)
/-- Rows that no transaction holds have one version. -/
def Settled (l : List Slot) : Prop := ∀ (i : Nat) (a : Slot), l[i]? = some a → a.own = none → a.com = a.cur

theorem same_symm {key a b} (h : same key a b) : same key b a := by
  obtain ⟨x, y, h1, h2, h3⟩ := h; exact ⟨y, x, h2, h1, sameKey_symm key x y ▸ h3⟩
def Stmt.sets : Stmt → List (String × Q)
  | .upd s => s.sets
  | .ins s => s.sets.getD []
  | _ => []
/-- The statement never assigns a column of a unique key. -/
def Stmt.keepsKeys (sch : List Table) (s : Stmt) : Bool :=
  match s.table with | some n => (keysOf sch n).all fun key => key.all fun c => s.sets.all fun p => p.1 ≠ c | none => true

theorem col_put (o : V) (f g : String) (x : V) (h : f ≠ g) : (o.put f x).col g = o.col g := by simp [V.col, h]
theorem assign_col (Φ : Lib) (c ps sc) (sets : List (String × Q)) (r : V) (f : String) (h : ∀ p ∈ sets, p.1 ≠ f) :
    (assign Φ c ps sc sets r).col f = r.col f := by
  suffices ∀ o : V, (sets.foldl (fun o p => o.put p.1 (p.2.eval Φ c ps noGroup sc)) o).col f = o.col f from this r
  induction sets with
  | nil => intro o; rfl
  | cons p ps ih =>
    intro o; simp only [List.foldl_cons]
    rw [ih (fun q hq => h q (by simp [hq])), col_put _ _ _ _ (h p (by simp))]
/-- A column the statement does not assign keeps its value. -/
theorem change_col {Φ : Lib} {c ps} {s : Stmt} {r r' : V} (h : s.change Φ c ps r (some r')) (f : String) (hf : ∀ p ∈ s.sets, p.1 ≠ f) : r'.col f = r.col f := by
  cases s with
  | sel s => rw [Option.some.inj h.2]
  | upd s => rw [Option.some.inj h.2]; exact assign_col _ _ _ _ _ _ _ hf
  | del s => cases h.2
  | ins s =>
    obtain ⟨_, sets, h1, h2⟩ := h
    rw [Option.some.inj h2]; exact assign_col _ _ _ _ _ _ _ (by simpa [Stmt.sets, h1] using hf)
  | bare => exact h.elim
theorem sameKey_congr {key : List String} {a a' b : V} (h : ∀ c ∈ key, a'.col c = a.col c) : sameKey key a' b = sameKey key a b := by
  unfold sameKey; induction key with
  | nil => rfl
  | cons k ks ih => simp only [List.all_cons]; rw [ih fun c hc => h c (by simp [hc]), h k (by simp)]

theorem exec_unique {Φ : Lib} {sch c t old now ps s T rows} (h : Stmt.exec Φ sch c t old now ps s = some (T, rows)) (n : String)
    (hs : s.keepsKeys sch = true) (key : List String) (hk : key ∈ keysOf sch n) (hu : Unique key (now n)) (hd : Settled (now n)) : Unique key (T n) := by
  obtain ⟨hsame, hm⟩ := exec_moves h n
  have hcol : s.table = some n → ∀ c ∈ key, ∀ p ∈ s.sets, p.1 ≠ c := by
    intro hn; simp only [Stmt.keepsKeys, hn, List.all_eq_true] at hs
    intro c hc p hp; simpa using hs key hk c hc p hp
  -- The newest version of a row that was there has the key it had.
  have hcur : ∀ (i : Nat) (a a' : Slot), (now n)[i]? = some a → (T n)[i]? = some a' → ∀ y, a'.cur = some y → ∃ x, a.cur = some x ∧ ∀ c ∈ key, y.col c = x.col c := by
    intro i a a' ha ha' y hy
    obtain ⟨b, hb, h1⟩ := hm.old i a ha
    rw [ha'] at hb; cases hb
    rcases h1 with rfl | ⟨_, ⟨r, h2, h3⟩, _⟩
    · exact ⟨y, hy, fun _ _ => rfl⟩
    · rw [hy] at h3
      rcases h3 with ⟨hn, h3⟩ | ⟨_, h3⟩
      · exact ⟨r, h2, fun c hc => change_col h3 c (hcol hn c hc)⟩
      · cases h3
  intro i j a' b' hij ha' hb'
  cases ha : (now n)[i]? with
  | some a =>
    cases hb : (now n)[j]? with
    | some b =>
      obtain ⟨u1, u2, u3⟩ := hu i j a b hij ha hb
      obtain ⟨_, u2', u3'⟩ := hu j i b a (Ne.symm hij) hb ha
      obtain ⟨a₁, e1, ma⟩ := hm.old i a ha; rw [ha'] at e1; cases e1
      obtain ⟨b₁, e2, mb⟩ := hm.old j b hb; rw [hb'] at e2; cases e2
      have hca : a'.com = a.com := by rcases ma with rfl | m <;> simp_all
      have hcb : b'.com = b.com := by rcases mb with rfl | m <;> simp_all
      have hcurs : same key a.com b'.cur → same key a.com b.cur := by
        rintro ⟨x, y, h1, h2, h3⟩
        obtain ⟨z, h4, h5⟩ := hcur j b b' hb hb' y h2
        exact ⟨x, z, h1, h4, by rw [sameKey_symm, ← sameKey_congr h5, sameKey_symm]; exact h3⟩
      refine ⟨by rw [hca, hcb]; exact u1, ?_, ?_⟩
      · rintro ⟨x, y, h1, h2, h3⟩
        obtain ⟨z, h4, h5⟩ := hcur i a a' ha ha' x h1
        obtain ⟨w, h6, h7⟩ := hcur j b b' hb hb' y h2
        exact u2 ⟨z, w, h4, h6, by rw [← sameKey_congr h5, sameKey_symm, ← sameKey_congr h7, sameKey_symm]; exact h3⟩
      · intro hsm; rw [hca] at hsm
        obtain ⟨o1, o2⟩ := u3 (hcurs hsm)
        have free : ∀ (x : Slot), x.free t = true → x.own ≠ none → x.own = some t := by
          intro x h1 h2; simp only [Slot.free, Bool.or_eq_true, decide_eq_true_eq] at h1; exact h1.resolve_left h2
        rcases ma with rfl | ⟨fa, _, oa, _⟩ <;> rcases mb with rfl | ⟨fb, _, ob, _⟩
        · exact ⟨o1, o2⟩
        · exact ⟨by rw [ob, o1]; exact free _ fb (o1 ▸ o2), o2⟩
        · exact ⟨by rw [oa, ← o1]; exact (free _ fa o2).symm, by simp [oa]⟩
        · exact ⟨by rw [oa, ob], by simp [oa]⟩
    | none =>
      obtain ⟨n1, n2, n3, _⟩ := hm.new j b' hb' hb
      obtain ⟨k1, k2⟩ := exec_new h n j b' hb' hb key hk a (List.mem_of_getElem? ha)
      obtain ⟨a₁, e1, ma⟩ := hm.old i a ha; rw [ha'] at e1; cases e1
      have hca : a'.com = a.com := by rcases ma with rfl | m <;> simp_all
      have hnocur : ¬ same key a.cur b'.cur := by
        rintro ⟨x, y, h1, h2, h3⟩; rw [n3] at h2; cases h2
        have := k1 x h1; rw [sameKey_symm] at this; simp [this] at h3
      refine ⟨by rintro ⟨x, y, h1, h2, h3⟩; simp [n1] at h2, ?_, ?_⟩
      · rintro ⟨x, y, h1, h2, h3⟩
        obtain ⟨z, h4, h5⟩ := hcur i a a' ha ha' x h1
        exact hnocur ⟨z, y, h4, h2, by rw [← sameKey_congr h5]; exact h3⟩
      · intro hsm; rw [hca] at hsm
        have hf : a.own = some t := by
          cases hf : a.free t with
          | false =>
            obtain ⟨x, y, h1, h2, h3⟩ := hsm; rw [n3] at h2; cases h2
            have := k2 hf x h1; rw [sameKey_symm] at this; simp [this] at h3
          | true =>
            simp only [Slot.free, Bool.or_eq_true, decide_eq_true_eq] at hf
            rcases hf with hf | hf
            · exact absurd (hd i a ha hf ▸ hsm) hnocur
            · exact hf
        rcases ma with rfl | ⟨_, _, oa, _⟩ <;> simp_all
  | none =>
    obtain ⟨n1, n2, n3, _⟩ := hm.new i a' ha' ha
    cases hb : (now n)[j]? with
    | some b =>
      obtain ⟨k1, k2⟩ := exec_new h n i a' ha' ha key hk b (List.mem_of_getElem? hb)
      refine ⟨by rintro ⟨x, y, h1, h2, h3⟩; simp [n1] at h1, ?_, by rintro ⟨x, y, h1, h2, h3⟩; simp [n1] at h1⟩
      rintro ⟨x, y, h1, h2, h3⟩; rw [n3] at h1; cases h1
      obtain ⟨z, h4, h5⟩ := hcur j b b' hb hb' y h2
      have := k1 z h4; rw [sameKey_symm, ← sameKey_congr h5, sameKey_symm] at this; simp [this] at h3
    | none =>
      -- A statement adds at most one row.
      exfalso
      cases s with
      | ins s =>
        have hn : s.tbl = n := by
          apply Classical.byContradiction; intro hn
          rw [hsame (by simpa [Stmt.table] using hn) fun _ h => h, ha] at ha'; cases ha'
        subst hn
        have h1 := List.getElem?_eq_none_iff.mp ha
        have h2 := List.getElem?_eq_none_iff.mp hb
        have h3 := (List.getElem?_eq_some_iff.mp ha').1
        have h4 := (List.getElem?_eq_some_iff.mp hb').1
        have : (T s.tbl).length ≤ (now s.tbl).length + 1 := by
          refine (ins_cases h).elim (fun h => by rw [h.1]; omega) (fun h => ?_)
          simp only [Ins.write] at h
          split at h; · cases h
          split at h
          · split at h <;> (simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; simp)
          · split at h; · cases h
            simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; simp
        omega
      | _ => exact (hm.new i a' ha' ha).2.2.2.elim

theorem commit_get (t : Nat) (l : List Slot) (i : Nat) :
    (commitTab t l)[i]? = l[i]?.map fun s => if s.own = some t then { s with com := s.cur, own := none } else s := by simp [commitTab]
theorem rollback_get (t : Nat) (l : List Slot) (i : Nat) :
    (rollbackTab t l)[i]? = l[i]?.map fun s => if s.own = some t then { s with cur := s.com, own := none } else s := by simp [rollbackTab]

theorem commit_unique {key t l} (h : Unique key l) : Unique key (commitTab t l) := by
  intro i j a' b' hij ha' hb'
  rw [commit_get] at ha' hb'
  obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp ha'
  obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp hb'
  obtain ⟨u1, u2, u3⟩ := h i j a b hij ha hb
  obtain ⟨_, _, u3'⟩ := h j i b a (Ne.symm hij) hb ha
  have u4 : same key a.cur b.com → b.own = a.own ∧ b.own ≠ none := fun h => u3' (same_symm h)
  by_cases h1 : a.own = some t <;> by_cases h2 : b.own = some t <;> simp only [h1, h2, ite_true, ite_false]
  all_goals first
    | exact ⟨u2, u2, fun h => absurd h u2⟩
    | exact ⟨fun h => h2 ((u4 h).1.trans h1), u2, fun h => absurd h u2⟩
    | exact ⟨fun h => h1 ((u3 h).1.trans h2), u2, fun h => absurd ((u3 h).1.trans h2) h1⟩
    | exact ⟨u1, u2, u3⟩
theorem rollback_unique {key t l} (h : Unique key l) : Unique key (rollbackTab t l) := by
  intro i j a' b' hij ha' hb'
  rw [rollback_get] at ha' hb'
  obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp ha'
  obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp hb'
  obtain ⟨u1, u2, u3⟩ := h i j a b hij ha hb
  obtain ⟨_, _, u3'⟩ := h j i b a (Ne.symm hij) hb ha
  have u4 : same key a.cur b.com → b.own = a.own ∧ b.own ≠ none := fun h => u3' (same_symm h)
  by_cases h1 : a.own = some t <;> by_cases h2 : b.own = some t <;> simp only [h1, h2, ite_true, ite_false]
  all_goals first
    | exact ⟨u1, u1, fun h => absurd h u1⟩
    | exact ⟨u1, fun h => h2 ((u3 h).1.symm.trans h1), fun h => absurd ((u3 h).1.symm.trans h1) h2⟩
    | exact ⟨u1, fun h => h1 ((u4 h).1.symm.trans h2), fun h => absurd h u1⟩
    | exact ⟨u1, u2, u3⟩


/-! ### Facts of every reachable state, whatever the programs are -/
def World.runs (w : World) (i : Nat) (c : Conn) : Prop := ∃ p, w.tasks i = some ⟨p, c⟩
def World.open (w : World) (t : Nat) : Prop := ∃ i c, w.runs i c ∧ c.tx = some t
def commits : List Event → List Nat
  | [] => []
  | .commit _ t _ :: l => t :: commits l
  | .call .. :: l => commits l
theorem mem_commits {i t T} {l : List Event} (h : .commit i t T ∈ l) : t ∈ commits l := by
  induction l with
  | nil => cases h
  | cons e l ih => cases h with
    | head => simp [commits]
    | tail _ h => cases e <;> simp [commits, ih h]
structure Base (sch : List Table) (w : World) : Prop where
  settled : ∀ n, Settled (w.db.tabs n)
  unique : ∀ n, ∀ key ∈ keysOf sch n, Unique key (w.db.tabs n)
  owner : ∀ (n : String) (i : Nat) (s : Slot) (t : Nat), (w.db.tabs n)[i]? = some s → s.own = some t → w.open t
  lock : ∀ k t, w.db.adv k = some t → w.open t
  one : ∀ i j c d t, w.runs i c → w.runs j d → c.tx = some t → d.tx = some t → i = j
  old : ∀ t, w.open t → t < w.fresh
  past : ∀ t ∈ commits w.db.log, t < w.fresh ∧ ¬ w.open t
  once : (commits w.db.log).Nodup
  quiet : ∀ i c, w.runs i c → c.tx = none → c.snap = none

theorem runs_put {w : World} {i j : Nat} {p : Task} {d : Db} {c : Conn} : (w.put i p d).runs j c ↔ (i = j ∧ p.conn = c) ∨ (i ≠ j ∧ w.runs j c) := by
  unfold World.runs World.put
  by_cases h : i = j
  · subst h; simp only [ite_true, Option.some.injEq, true_and, ne_eq, not_true_eq_false, false_and, or_false]
    constructor
    · rintro ⟨q, rfl⟩; rfl
    · intro h; exact ⟨p.proc, by cases p; simp_all⟩
  · simp [h]
/-- A step that leaves the open transactions as they are. -/
theorem open_same {w : World} {i : Nat} {p : Task} {d : Db} {c : Conn} (hr : w.runs i c) (hc : p.conn.tx = c.tx) (t : Nat) :
    (w.put i p d).open t ↔ w.open t := by
  obtain ⟨q, hq⟩ := hr
  have uniq : ∀ c', w.runs i c' → c' = c := by rintro c' ⟨q', h⟩; rw [hq] at h; cases h; rfl
  constructor
  · rintro ⟨j, c', h, ht⟩
    rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
    · exact ⟨i, c, ⟨q, hq⟩, hc ▸ ht⟩
    · exact ⟨j, c', h, ht⟩
  · rintro ⟨j, c', h, ht⟩
    by_cases hj : i = j
    · subst hj; rw [uniq c' h] at ht; exact ⟨i, p.conn, runs_put.mpr (.inl ⟨rfl, rfl⟩), hc ▸ ht⟩
    · exact ⟨j, c', runs_put.mpr (.inr ⟨hj, h⟩), ht⟩
theorem open_closed {w : World} {sch} (hb : Base sch w) {i t : Nat} {p : Task} {d : Db} {c : Conn} (hr : w.runs i c) (hc : c.tx = some t) (hp : p.conn.tx = none)
    (x : Nat) : (w.put i p d).open x ↔ w.open x ∧ x ≠ t := by
  constructor
  · rintro ⟨j, c', h, ht⟩
    rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨hj, h⟩
    · simp [hp] at ht
    · exact ⟨⟨j, c', h, ht⟩, fun hx => hj (hb.one i j c c' t hr h hc (hx ▸ ht))⟩
  · rintro ⟨⟨j, c', h, ht⟩, hx⟩
    by_cases hj : i = j
    · subst hj; obtain ⟨q, hq⟩ := hr; obtain ⟨q', hq'⟩ := h; rw [hq] at hq'; cases hq'; exact absurd (Option.some.inj (ht.symm.trans hc)) hx
    · exact ⟨j, c', runs_put.mpr (.inr ⟨hj, h⟩), ht⟩
theorem Base.same {sch} {w : World} (hb : Base sch w) {i : Nat} {p : Task} {c : Conn} (hr : w.runs i c) (hc : p.conn.tx = c.tx)
    (hq : p.conn.tx = none → p.conn.snap = none) {d : Db} (ht : d.tabs = w.db.tabs) (ha : d.adv = w.db.adv) (hl : commits d.log = commits w.db.log) : Base sch (w.put i p d) := by
  have ho := open_same (d := d) hr hc
  obtain ⟨q, hq'⟩ := hr
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro n; show Settled (d.tabs n); rw [ht]; exact hb.settled n
  · intro n; show ∀ key ∈ _, Unique key (d.tabs n); rw [ht]; exact hb.unique n
  · intro n j s t; show (d.tabs n)[j]? = _ → _; rw [ht, ho]; exact hb.owner n j s t
  · intro k t; show d.adv k = _ → _; rw [ha, ho]; exact hb.lock k t
  · intro a b ca cb t h1 h2 h3 h4
    rcases runs_put.mp h1 with ⟨rfl, rfl⟩ | ⟨h1', h1⟩ <;> rcases runs_put.mp h2 with ⟨rfl, rfl⟩ | ⟨h2', h2⟩
    · rfl
    · exact hb.one _ _ c cb t ⟨q, hq'⟩ h2 (hc ▸ h3) h4
    · exact hb.one _ _ ca c t h1 ⟨q, hq'⟩ h3 (hc ▸ h4)
    · exact hb.one _ _ ca cb t h1 h2 h3 h4
  · intro t h; exact hb.old t ((ho t).mp h)
  · show ∀ t ∈ commits d.log, _; rw [hl]; intro t h; rw [ho]; exact hb.past t h
  · show (commits d.log).Nodup; rw [hl]; exact hb.once
  · intro j c' h hn
    rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
    · exact hq hn
    · exact hb.quiet j c' h hn

theorem settled_exec {Φ : Lib} {sch c t old now ps s T rows} (h : Stmt.exec Φ sch c t old now ps s = some (T, rows)) (n : String) (hd : Settled (now n)) : Settled (T n) := by
  have hm := (exec_moves h n).2
  intro i a' ha' ho
  cases ha : (now n)[i]? with
  | some a =>
    obtain ⟨b, hb, h1⟩ := hm.old i a ha; rw [ha'] at hb; cases hb
    rcases h1 with rfl | ⟨_, _, h1, _⟩
    · exact hd i a' ha ho
    · simp [ho] at h1
  | none => have := (hm.new i a' ha' ha).2.1; simp [ho] at this
theorem own_exec {Φ : Lib} {sch c t old now ps s T rows} (h : Stmt.exec Φ sch c t old now ps s = some (T, rows)) (n : String) (i : Nat) (a : Slot)
    (ha : (T n)[i]? = some a) (x : Nat) (hx : a.own = some x) : x = t ∨ ∃ b, (now n)[i]? = some b ∧ b.own = some x := by
  have hm := (exec_moves h n).2
  cases hb : (now n)[i]? with
  | some b =>
    obtain ⟨c, hc, h1⟩ := hm.old i b hb; rw [ha] at hc; cases hc
    rcases h1 with rfl | ⟨_, _, h1, _⟩
    · exact .inr ⟨_, rfl, hx⟩
    · rw [hx] at h1; exact .inl (Option.some.inj h1)
  | none => have := (hm.new i a ha hb).2.1; rw [hx] at this; exact .inl (Option.some.inj this)
theorem Base.exec {Φ : Lib} {sch} {w : World} (hb : Base sch w) {i t : Nat} {c : Conn} (hr : w.runs i c) (hc : c.tx = some t) {k : Proc} {old T : Tabs} {rows s ps x locks}
    (h : Stmt.exec Φ sch x t old w.db.tabs ps s = some (T, rows)) (hs : s.keepsKeys sch = true) :
    Base sch (w.put i ⟨k, some t, none, c.lost⟩ (w.db.effect T locks t)) := by
  have hr' := hr
  obtain ⟨q, hq⟩ := hr
  have h0 : Base sch (w.put i ⟨k, some t, none, c.lost⟩ w.db) := hb.same ⟨q, hq⟩ hc.symm (by simp) rfl rfl rfl
  have ht : w.open t := ⟨i, c, hr', hc⟩
  have ho := open_same (p := ⟨k, some t, none, c.lost⟩) (d := w.db.effect T locks t) hr' hc.symm
  refine ⟨?_, ?_, ?_, ?_, h0.one, h0.old, h0.past, h0.once, h0.quiet⟩
  · intro n; exact settled_exec h n (hb.settled n)
  · intro n key hk; exact exec_unique h n hs key hk (hb.unique n key hk) (hb.settled n)
  · intro n j a y ha hy; rw [ho]
    rcases own_exec h n j a ha y hy with rfl | ⟨b, h1, h2⟩
    · exact ht
    · exact hb.owner n j b y h1 h2
  · intro key y hy; rw [ho]
    simp only [World.put, Db.effect] at hy; split at hy
    · cases hy; exact ht
    · exact hb.lock key y hy
theorem Base.closed {sch} {w : World} (hb : Base sch w) {i t : Nat} {c : Conn} (hr : w.runs i c) (hc : c.tx = some t) {p : Task} (hp : p.conn.tx = none) (hq : p.conn.snap = none)
    {d : Db} (ha : d.adv = release w.db.adv t) (ho : ∀ (n : String) (j : Nat) (s : Slot) (x : Nat), (d.tabs n)[j]? = some s → s.own = some x → x ≠ t ∧ ∃ s', (w.db.tabs n)[j]? = some s' ∧ s'.own = some x)
    (hs : ∀ n, Settled (d.tabs n)) (hu : ∀ n, ∀ key ∈ keysOf sch n, Unique key (d.tabs n)) (hl : commits d.log = commits w.db.log ∨ commits d.log = t :: commits w.db.log) :
    Base sch (w.put i p d) := by
  have hop := open_closed (d := d) hb hr hc hp
  have hop' : w.open t := ⟨i, c, hr, hc⟩
  refine ⟨hs, hu, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro n j s x h1 h2; obtain ⟨h3, s', h4, h5⟩ := ho n j s x h1 h2; exact (hop x).mpr ⟨hb.owner n j s' x h4 h5, h3⟩
  · intro k x h; show _; simp only [World.put, ha, release] at h; split at h
    · cases h
    · next hk => exact (hop x).mpr ⟨hb.lock k x h, fun hx => hk (hx ▸ h)⟩
  · intro a b ca cb x h1 h2 h3 h4
    rcases runs_put.mp h1 with ⟨rfl, rfl⟩ | ⟨h1', h1⟩
    · simp [hp] at h3
    · rcases runs_put.mp h2 with ⟨rfl, rfl⟩ | ⟨h2', h2⟩
      · simp [hp] at h4
      · exact hb.one _ _ ca cb x h1 h2 h3 h4
  · intro x h; exact hb.old x ((hop x).mp h).1
  · intro x h
    rcases hl with hl | hl <;> (simp only [World.put] at h; rw [hl] at h)
    · exact ⟨(hb.past x h).1, fun h' => (hb.past x h).2 ((hop x).mp h').1⟩
    · rcases List.mem_cons.mp h with rfl | h
      · exact ⟨hb.old _ hop', fun h' => ((hop _).mp h').2 rfl⟩
      · exact ⟨(hb.past x h).1, fun h' => (hb.past x h).2 ((hop x).mp h').1⟩
  · rcases hl with hl | hl <;> (show (commits d.log).Nodup; rw [hl])
    · exact hb.once
    · exact List.nodup_cons.mpr ⟨fun h => (hb.past t h).2 hop', hb.once⟩
  · intro j c' h hn
    rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
    · exact hq
    · exact hb.quiet j c' h hn
theorem Base.commit {sch} {w : World} (hb : Base sch w) {i t : Nat} {c : Conn} (hr : w.runs i c) (hc : c.tx = some t) {p : Task} (hp : p.conn = .idle) : Base sch (w.put i p (w.db.commit i t)) := by
  refine hb.closed hr hc (by simp [hp, Conn.idle]) (by simp [hp, Conn.idle]) rfl ?_ ?_ (fun n key hk => commit_unique (hb.unique n key hk)) (.inr rfl)
  · intro n j s x h hx
    simp only [Db.commit, commit_get] at h; obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
    split at hx
    · cases hx
    · next h1 => exact ⟨fun h => h1 (h ▸ hx), a, ha, hx⟩
  · intro n j s h hx
    simp only [Db.commit, commit_get] at h; obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
    by_cases h1 : a.own = some t
    · simp [h1]
    · simp only [h1, ite_false] at hx ⊢; exact hb.settled n j a ha hx
theorem Base.rollback {sch} {w : World} (hb : Base sch w) {i t : Nat} {c : Conn} (hr : w.runs i c) (hc : c.tx = some t) {p : Task} (hp : p.conn.tx = none) (hq : p.conn.snap = none) :
    Base sch (w.put i p (w.db.rollback t)) := by
  refine hb.closed hr hc hp hq rfl ?_ ?_ (fun n key hk => rollback_unique (hb.unique n key hk)) (.inl rfl)
  · intro n j s x h hx
    simp only [Db.rollback, rollback_get] at h; obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
    split at hx
    · cases hx
    · next h1 => exact ⟨fun h => h1 (h ▸ hx), a, ha, hx⟩
  · intro n j s h hx
    simp only [Db.rollback, rollback_get] at h; obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
    by_cases h1 : a.own = some t
    · simp [h1]
    · simp only [h1, ite_false] at hx ⊢; exact hb.settled n j a ha hx

/-- A protocol with the fact `G` it keeps about the database and the fact `J` that holds of each task in each state.
The fields are what has to be shown: for the task that moves, and for every other task. -/
structure Protocol (Φ : Lib) (sch : List Table) (New : Tabs → Stmt → List V → Prop) where
  M : Machine
  idle : M.Q
  G : Db → Prop
  J : Nat → M.Q → Conn → Db → Prop
  zero : ∀ clock, G (World.empty clock).db
  arrive : ∀ i d, G d → J i idle .idle d
  keeps : ∀ q s ps, M.ok q (.sql s ps) → s.keepsKeys sch = true
  call : ∀ w i q c f a r, Base sch w → G w.db → w.runs i c → J i q c w.db → M.ok q (.ext f a) →
    G (w.db.called i f a r) ∧ J i (M.next q (.ext f a) r) c (w.db.called i f a r) ∧ ∀ j q' c', i ≠ j → J j q' c' w.db → J j q' c' (w.db.called i f a r)
  begin : ∀ w i q c, Base sch w → G w.db → w.runs i c → c.tx = none → J i q c w.db → M.ok q (.ctl .begin) →
    G (w.db.begun w.fresh w.clock) ∧ J i (M.next q (.ctl .begin) (.ok .undef)) ⟨some w.fresh, none, false⟩ (w.db.begun w.fresh w.clock) ∧
    ∀ j q' c', i ≠ j → w.runs j c' → J j q' c' w.db → J j q' c' (w.db.begun w.fresh w.clock)
  noBegin : ∀ i q c d e, J i q c d → M.ok q (.ctl .begin) → J i (M.next q (.ctl .begin) (.error e)) c d
  send : ∀ w i q t l s ps, Base sch w → G w.db → w.runs i ⟨some t, none, l⟩ → J i q ⟨some t, none, l⟩ w.db → M.ok q (.sql s ps) → J i q ⟨some t, some w.db.tabs, l⟩ w.db
  effect : ∀ w i q t l old s ps T rows u, Base sch w → G w.db → w.runs i ⟨some t, some old, l⟩ → J i q ⟨some t, some old, l⟩ w.db → M.ok q (.sql s ps) →
    s.exec Φ sch ⟨w.db.start t, w.clock, u⟩ t old w.db.tabs ps = some (T, rows) →
    (∀ x ∈ s.locks Φ ⟨w.db.start t, w.clock, u⟩ ps, w.db.adv x = none ∨ w.db.adv x = some t) → New w.db.tabs s ps →
    let d := w.db.effect T (s.locks Φ ⟨w.db.start t, w.clock, u⟩ ps) t
    G d ∧ J i (M.next q (.sql s ps) (.ok (rowsAnswer rows))) ⟨some t, none, l⟩ d ∧ ∀ j q' c', i ≠ j → w.runs j c' → c'.tx ≠ some t → J j q' c' w.db → J j q' c' d
  commit : ∀ w i q t c r, Base sch w → G w.db → w.runs i c → c.tx = some t → J i q c w.db → M.ok q (.ctl .commit) →
    G (w.db.commit i t) ∧ J i (M.next q (.ctl .commit) r) .idle (w.db.commit i t) ∧ ∀ j q' c', i ≠ j → w.runs j c' → c'.tx ≠ some t → J j q' c' w.db → J j q' c' (w.db.commit i t)
  undo : ∀ w i t c, Base sch w → G w.db → w.runs i c → c.tx = some t →
    G (w.db.rollback t) ∧ ∀ j q' c', i ≠ j → w.runs j c' → c'.tx ≠ some t → J j q' c' w.db → J j q' c' (w.db.rollback t)
  /-- The task whose transaction ended without effect: by an error, a lost connection or ROLLBACK. -/
  failed : ∀ w i q t c s ps e, Base sch w → w.runs i c → c.tx = some t → J i q c w.db → M.ok q (.sql s ps) → J i (M.next q (.sql s ps) (.error e)) ⟨none, none, c.lost⟩ (w.db.rollback t)
  lose : ∀ w i q t c, Base sch w → w.runs i c → c.tx = some t → J i q c w.db → J i q ⟨none, none, true⟩ (w.db.rollback t)
  rollback : ∀ w i q t c r, Base sch w → w.runs i c → c.tx = some t → J i q c w.db → M.ok q (.ctl .rollback) → J i (M.next q (.ctl .rollback) r) .idle (w.db.rollback t)
  refused : ∀ i q c d s ps e, c.tx = none → J i q c d → M.ok q (.sql s ps) → J i (M.next q (.sql s ps) (.error e)) c d
  noCommit : ∀ i q c d r, c.tx = none → (c.lost = true → ∃ e, r = .error e) → J i q c d → M.ok q (.ctl .commit) → J i (M.next q (.ctl .commit) r) c d
  noRollback : ∀ i q c d r, c.tx = none → J i q c d → M.ok q (.ctl .rollback) → J i (M.next q (.ctl .rollback) r) c d

theorem Protocol.holds {Φ sch New} (P : Protocol Φ sch New) {Start : Proc → Prop} (hs : ∀ p, Start p → Follows P.M P.idle p) {w : World} (h : Reach Φ sch Start New w) :
    Base sch w ∧ P.G w.db ∧ ∀ i p, w.tasks i = some p → ∃ q, Follows P.M q p.proc ∧ P.J i q p.conn w.db := by
  induction h with
  | zero clock =>
    refine ⟨⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩, P.zero clock, ?_⟩ <;> simp [World.empty, Settled, Unique, World.open, World.runs, commits]
  | step w w' _ hst ih =>
    obtain ⟨hb, hg, hj⟩ := ih
    -- The other tasks keep their programs and connections.
    have rest : ∀ (i : Nat) (p : Task) (d : Db), (∃ q, Follows P.M q p.proc ∧ P.J i q p.conn d) → (∀ j q' c', i ≠ j → w.runs j c' → P.J j q' c' w.db → P.J j q' c' d) →
        ∀ j p', (w.put i p d).tasks j = some p' → ∃ q, Follows P.M q p'.proc ∧ P.J j q p'.conn d := by
      intro i p d h1 h2 j p' hp'
      simp only [World.put] at hp'; split at hp'
      · next hij => subst hij; cases hp'; exact h1
      · next hij => obtain ⟨q, hq, hJ⟩ := hj j p' hp'; exact ⟨q, hq, h2 j q p'.conn hij ⟨p'.proc, hp'⟩ hJ⟩
    have other : ∀ {i t c}, w.runs i c → c.tx = some t → ∀ j c', i ≠ j → w.runs j c' → c'.tx ≠ some t :=
      fun hr hc j c' hij hr' hc' => hij (hb.one _ j _ c' _ hr hr' hc hc')
    cases hst with
    | tick n => exact ⟨⟨hb.settled, hb.unique, hb.owner, hb.lock, hb.one, hb.old, hb.past, hb.once, hb.quiet⟩, hg, hj⟩
    | arrive i p hi hp =>
      have hn : ∀ c, ¬ w.runs i c := by rintro c ⟨q, hq⟩; simp [hi] at hq
      have ho : ∀ t, (w.put i ⟨p, .idle⟩).open t ↔ w.open t := by
        intro t; constructor
        · rintro ⟨j, c, h, ht⟩
          rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
          · cases ht
          · exact ⟨j, c, h, ht⟩
        · rintro ⟨j, c, h, ht⟩; exact ⟨j, c, runs_put.mpr (.inr ⟨fun hij => hn c (hij ▸ h), h⟩), ht⟩
      refine ⟨⟨hb.settled, hb.unique, fun n j s t h1 h2 => (ho t).mpr (hb.owner n j s t h1 h2), fun k t h1 => (ho t).mpr (hb.lock k t h1), ?_, fun t h1 => hb.old t ((ho t).mp h1),
        fun t h1 => ⟨(hb.past t h1).1, fun h2 => (hb.past t h1).2 ((ho t).mp h2)⟩, hb.once, ?_⟩, hg, rest _ _ _ ⟨P.idle, hs p hp, P.arrive i _ hg⟩ fun _ _ _ _ _ h => h⟩
      · intro a b ca cb t h1 h2 h3 h4
        rcases runs_put.mp h1 with ⟨rfl, rfl⟩ | ⟨_, h1⟩
        · cases h3
        · rcases runs_put.mp h2 with ⟨rfl, rfl⟩ | ⟨_, h2⟩
          · cases h4
          · exact hb.one a b ca cb t h1 h2 h3 h4
      · intro j c h hc
        rcases runs_put.mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
        · rfl
        · exact hb.quiet j c h hc
    | call i c f a k r hi =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      obtain ⟨h1, h2, h3⟩ := P.call w i q c f a r hb hg ⟨_, hi⟩ hJ hq.1
      exact ⟨hb.same (c := c) ⟨_, hi⟩ rfl (hb.quiet i c ⟨_, hi⟩) rfl rfl rfl, h1, rest _ _ _ ⟨_, hq.2 r, h2⟩ fun j q' c' hij _ h => h3 j q' c' hij h⟩
    | begin i c k hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      obtain ⟨h1, h2, h3⟩ := P.begin w i q c hb hg ⟨_, hi⟩ hc hJ hq.1
      have hr : w.runs i c := ⟨_, hi⟩
      have hnf : ¬ w.open w.fresh := fun h => Nat.lt_irrefl _ (hb.old _ h)
      have ho : ∀ t, World.open { w.put i ⟨k (.ok .undef), some w.fresh, none, false⟩ (w.db.begun w.fresh w.clock) with fresh := w.fresh + 1 } t ↔ w.open t ∨ t = w.fresh := by
        intro t; constructor
        · rintro ⟨j, c', h, ht⟩
          rcases (runs_put (d := w.db.begun w.fresh w.clock)).mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
          · exact .inr (Option.some.inj ht).symm
          · exact .inl ⟨j, c', h, ht⟩
        · rintro (⟨j, c', h, ht⟩ | rfl)
          · have hij : i ≠ j := by rintro rfl; obtain ⟨_, h⟩ := h; rw [hi] at h; cases h; simp [hc] at ht
            exact ⟨j, c', (runs_put (d := w.db.begun w.fresh w.clock)).mpr (.inr ⟨hij, h⟩), ht⟩
          · exact ⟨i, _, (runs_put (d := w.db.begun w.fresh w.clock)).mpr (.inl ⟨rfl, rfl⟩), rfl⟩
      refine ⟨⟨hb.settled, hb.unique, fun n j s t a b => (ho t).mpr (.inl (hb.owner n j s t a b)), fun k t a => (ho t).mpr (.inl (hb.lock k t a)), ?_, ?_, ?_, hb.once, ?_⟩, h1,
        rest i ⟨k (.ok .undef), some w.fresh, none, false⟩ _ ⟨_, hq.2 _, h2⟩ h3⟩
      · intro a b ca cb t h1 h2 h3 h4
        rcases (runs_put (d := w.db.begun w.fresh w.clock)).mp h1 with ⟨rfl, rfl⟩ | ⟨h1', h1⟩ <;> rcases (runs_put (d := w.db.begun w.fresh w.clock)).mp h2 with ⟨rfl, rfl⟩ | ⟨h2', h2⟩
        · rfl
        · cases h3; exact absurd ⟨b, cb, h2, h4⟩ hnf
        · cases h4; exact absurd ⟨a, ca, h1, h3⟩ hnf
        · exact hb.one a b ca cb t h1 h2 h3 h4
      · intro t h; rcases (ho t).mp h with h | rfl
        · exact Nat.lt_succ_of_lt (hb.old t h)
        · exact Nat.lt_succ_self _
      · intro t h; refine ⟨Nat.lt_succ_of_lt (hb.past t h).1, fun h' => ?_⟩
        rcases (ho t).mp h' with h' | rfl
        · exact (hb.past t h).2 h'
        · exact Nat.lt_irrefl _ (hb.past _ h).1
      · intro j c' h hn
        rcases (runs_put (d := w.db.begun w.fresh w.clock)).mp h with ⟨rfl, rfl⟩ | ⟨_, h⟩
        · rfl
        · exact hb.quiet j c' h hn
    | noBegin i c k e hi =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      exact ⟨hb.same (c := c) ⟨_, hi⟩ rfl (hb.quiet i c ⟨_, hi⟩) rfl rfl rfl, hg, rest _ _ _ ⟨_, hq.2 _, P.noBegin i q c _ e hJ hq.1⟩ fun _ _ _ _ _ h => h⟩
    | send i t l s ps k hi =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      exact ⟨hb.same (c := ⟨some t, none, l⟩) ⟨_, hi⟩ rfl (by simp) rfl rfl rfl, hg, rest _ _ _ ⟨q, hq, P.send w i q t l s ps hb hg ⟨_, hi⟩ hJ hq.1⟩ fun _ _ _ _ _ h => h⟩
    | effect i t l s ps k old T rows u hi hx hlk hn =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      have hr : w.runs i ⟨some t, some old, l⟩ := ⟨_, hi⟩
      obtain ⟨h1, h2, h3⟩ := P.effect w i q t l old s ps T rows u hb hg hr hJ hq.1 hx hlk hn
      exact ⟨hb.exec hr rfl hx (P.keeps q s ps hq.1), h1, rest _ _ _ ⟨_, hq.2 _, h2⟩ fun j q' c' hij hr' h => h3 j q' c' hij hr' (other hr rfl j c' hij hr') h⟩
    | failed i t c s ps k e hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      have hr : w.runs i c := ⟨_, hi⟩
      obtain ⟨h1, h3⟩ := P.undo w i t c hb hg hr hc
      exact ⟨hb.rollback hr hc rfl rfl, h1, rest _ _ _ ⟨_, hq.2 _, P.failed w i q t c s ps e hb hr hc hJ hq.1⟩ fun j q' c' hij hr' h => h3 j q' c' hij hr' (other hr hc j c' hij hr') h⟩
    | refused i c s ps k e hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      exact ⟨hb.same (c := c) ⟨_, hi⟩ rfl (hb.quiet i c ⟨_, hi⟩) rfl rfl rfl, hg, rest _ _ _ ⟨_, hq.2 _, P.refused i q c _ s ps e hc hJ hq.1⟩ fun _ _ _ _ _ h => h⟩
    | lose i t p hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      have hr : w.runs i p.conn := ⟨p.proc, hi⟩
      obtain ⟨h1, h3⟩ := P.undo w i t p.conn hb hg hr hc
      exact ⟨hb.rollback hr hc rfl rfl, h1, rest _ _ _ ⟨q, hq, P.lose w i q t p.conn hb hr hc hJ⟩ fun j q' c' hij hr' h => h3 j q' c' hij hr' (other hr hc j c' hij hr') h⟩
    | commit i t c k r hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      have hr : w.runs i c := ⟨_, hi⟩
      obtain ⟨h1, h2, h3⟩ := P.commit w i q t c r hb hg hr hc hJ hq.1
      exact ⟨hb.commit hr hc rfl, h1, rest _ _ _ ⟨_, hq.2 _, h2⟩ fun j q' c' hij hr' h => h3 j q' c' hij hr' (other hr hc j c' hij hr') h⟩
    | noCommit i c k r hi hc hl =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      exact ⟨hb.same (c := c) ⟨_, hi⟩ rfl (hb.quiet i c ⟨_, hi⟩) rfl rfl rfl, hg, rest _ _ _ ⟨_, hq.2 _, P.noCommit i q c _ r hc hl hJ hq.1⟩ fun _ _ _ _ _ h => h⟩
    | rollback i t c k r hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      have hr : w.runs i c := ⟨_, hi⟩
      obtain ⟨h1, h3⟩ := P.undo w i t c hb hg hr hc
      exact ⟨hb.rollback hr hc rfl rfl, h1, rest _ _ _ ⟨_, hq.2 _, P.rollback w i q t c r hb hr hc hJ hq.1⟩ fun j q' c' hij hr' h => h3 j q' c' hij hr' (other hr hc j c' hij hr') h⟩
    | noRollback i c k r hi hc =>
      obtain ⟨q, hq, hJ⟩ := hj i _ hi
      exact ⟨hb.same (c := c) ⟨_, hi⟩ rfl (hb.quiet i c ⟨_, hi⟩) rfl rfl rfl, hg, rest _ _ _ ⟨_, hq.2 _, P.noRollback i q c _ r hc hJ hq.1⟩ fun _ _ _ _ _ h => h⟩

end Platform
