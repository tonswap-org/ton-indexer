import Account
import Checks
/-! Sessions: each one was made by a transaction that used up one unexpired, unused challenge, issued for the same wallet,
network and site, after `verifyTonProof` had accepted a proof for it; and no challenge is used twice. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform.Sessions
open Devices (SES At at_uniq avoids not_mem_of_avoids eqPar arg count count_rows all_contains)

def CH := "platform_challenges"
def chFixed : List String := ["payload_hash", "wallet_address", "network", "domain", "expires_at"]
def sesFixed : List String := ["id", "token_hash", "wallet_address", "network"]

/-! ### The statements that matter, and all others -/
/-- It adds no session, and changes neither what a challenge or session is about nor whether a challenge was used. -/
def plain (s : Stmt) : Bool :=
  (match s with | .ins i => i.tbl != SES | _ => true) && (s.table != some CH || avoids ("used_at" :: chFixed) s.sets) && (s.table != some SES || avoids sesFixed s.sets)
/-- SELECT of the challenge with payload hash `$1`, with its domain. -/
def looks : Stmt → Bool
  | .sel s => !s.lock && !s.agg && s.joins == [] && s.tbl == CH && s.cond.conjs.contains (eqPar s.alias "payload_hash" "text" 0) && only "domain" (.col s.alias "domain") s.cols
  | _ => false
/-- UPDATE that uses up the unused, unexpired challenge `$1` of wallet `$2` on network `$3`. -/
def uses : Stmt → Bool
  | .upd s => s.tbl == CH && avoids chFixed s.sets && only "used_at" (.fn "now" .nil) s.sets &&
      [eqPar "" "payload_hash" "text" 0, eqPar "" "wallet_address" "text" 1, eqPar "" "network" "text" 2, .isNull (.col "" "used_at"), .lt (.fn "now" .nil) (.col "" "expires_at")].all s.cond.conjs.contains
  | _ => false
/-- INSERT of a session of wallet `$3` on network `$4`. -/
def creates : Stmt → Bool
  | .ins s => s.tbl == SES && s.keys == [] && s.sets == none && only "wallet_address" (.par 2 "text") s.row && only "network" (.par 3 "text") s.row
  | _ => false

structure St where
  /-- The challenges the task has read, as the payload hash it asked for and the domain it got. -/
  seen : List (V × V)
  /-- The arguments of its calls of `verifyTonProof` that returned. -/
  proofs : List V
  /-- The transaction has done nothing yet. -/
  fresh : Bool
  /-- The parameters of the UPDATE of this transaction that used a challenge. -/
  used : Option (List V)
  /-- It has added a session. -/
  spent : Bool
def St.out (q : St) : St := { q with fresh := false, used := none, spent := false }
/-- The input and the expectation given to `verifyTonProof`. -/
def input (a : V) : V := a.nth 0
def expected (a : V) : V := a.nth 1
/-- A proof was accepted for just this challenge, wallet and site. -/
def Genuine (Φ : Lib) (q : St) (ps : List V) : Prop := ∃ a ∈ q.proofs, arg ps 0 = Φ "hash" (args [(expected a).get "payload"]) ∧
  arg ps 1 = Φ "normalizeAddress" (args [(input a).get "address"]) ∧ (arg ps 0, (expected a).col "domain") ∈ q.seen
def domainOf (Φ : Lib) (v : V) : V := ((v.get "rows").nth 0).col "domain"
def found (v : V) : Bool := ((v.get "rows").nth 0).truthy
def machine (Φ : Lib) (sch : List Table) : Machine where
  Q := St
  ok q a := match a with
    | .sql s ps => s.keepsKeys sch = true ∧ (plain s = true ∨ uses s = true ∧ q.fresh = true ∨
        creates s = true ∧ q.spent = false ∧ ∃ us, q.used = some us ∧ arg us 1 = arg ps 2 ∧ arg us 2 = arg ps 3 ∧ Genuine Φ q us)
    | _ => True
  next q a r := match a, r with
    | .ext f a, .ok _ => if f = "verifyTonProof" then { q with proofs := a :: q.proofs } else q
    | .ext _ _, .error _ => q
    | .ctl .begin, .ok _ => { q.out with fresh := true }
    | .ctl .begin, .error _ => q
    | .ctl _, _ => q.out
    | .sql _ _, .error _ => q.out
    | .sql s ps, .ok v =>
      if plain s then { q with fresh := false, seen := if looks s && found v then (arg ps 0, domainOf Φ v) :: q.seen else q.seen }
      else if uses s then { q with fresh := false, used := if (count Φ v).truthy then some ps else none }
      else { q with fresh := false, spent := true }

/-! ### The facts -/
def Agree (l : List String) (a b : V) : Prop := ∀ f ∈ l, a.col f = b.col f
/-- `t` has used up challenge row `j`, which was unused before. -/
def Takes (t : Nat) (T : Tabs) (j : Nat) : Prop := ∃ b c, (T CH)[j]? = some b ∧ b.own = some t ∧ b.com = some c ∧ c.col "used_at" = .null ∧ ∀ c', b.cur = some c' → c'.col "used_at" ≠ .null
/-- Row `i` was added to the sessions by `t`. -/
def Adds (t : Nat) (T : Tabs) (i : Nat) (b : Slot) : Prop := (T SES)[i]? = some b ∧ b.own = some t ∧ b.com = none
/-- The challenge this transaction used, by the parameters of its UPDATE. -/
def Used (Φ : Lib) (d : Db) (t : Nat) (us : List V) : Prop := ∃ j b c, Takes t d.tabs j ∧ At d CH j b ∧ b.com = some c ∧ c.col "payload_hash" = asText Φ (arg us 0) ∧ c.col "payload_hash" ≠ .null ∧
  c.col "wallet_address" = asText Φ (arg us 1) ∧ c.col "network" = asText Φ (arg us 2) ∧ sqlLt Φ (.time (d.start t)) (c.col "expires_at") = .bool true
structure Tx (Φ : Lib) (q : St) (d : Db) (t : Nat) : Prop where
  fresh : q.fresh = true → ∀ n i a, At d n i a → a.own ≠ some t
  none : q.spent = false → ∀ i b, ¬ Adds t d.tabs i b
  used : ∀ us, q.used = some us → Used Φ d t us
  spent : q.spent = true → ∃ us, q.used = some us ∧ Genuine Φ q us ∧ ∃ i b, Adds t d.tabs i b ∧ b.init.col "wallet_address" = asText Φ (arg us 1) ∧ b.init.col "network" = asText Φ (arg us 2) ∧
    ∀ i' b', Adds t d.tabs i' b' → i' = i
/-- A challenge was issued with this hash and domain. -/
def Known (Φ : Lib) (d : Db) (h dom : V) : Prop := ∃ j b, At d CH j b ∧ b.init.col "payload_hash" = asText Φ h ∧ b.init.col "payload_hash" ≠ .null ∧ b.init.col "domain" = dom
structure J (Φ : Lib) (i : Nat) (q : St) (c : Conn) (d : Db) : Prop where
  seen : ∀ p ∈ q.seen, Known Φ d p.1 p.2
  proofs : ∀ a ∈ q.proofs, ∃ r, .call i "verifyTonProof" a (.ok r) ∈ d.log
  /-- What the running statement sees: rows that are still there, with what they are about. -/
  snap : ∀ old, c.snap = some old → ∀ (j : Nat) (b : Slot), (old CH)[j]? = some b → (∃ b', At d CH j b' ∧ b'.init = b.init) ∧ ∀ r, b.com = some r ∨ b.cur = some r → Agree chFixed r b.init
  tx : ∀ t, c.tx = some t → Tx Φ q d t
/-- How task `k` came to add session `b` in transaction `t`, just before its commit. -/
structure Exchange (Φ : Lib) (d : Db) (k t : Nat) (T : Tabs) (i : Nat) (b : Slot) : Prop where
  only : ∀ i' b', Adds t T i' b' → i' = i
  challenge : ∃ j x c a r, Takes t T j ∧ (T CH)[j]? = some x ∧ x.com = some c ∧ sqlLt Φ (.time (d.start t)) (c.col "expires_at") = .bool true ∧
    c.col "wallet_address" = b.init.col "wallet_address" ∧ c.col "network" = b.init.col "network" ∧
    .call k "verifyTonProof" a (.ok r) ∈ d.log ∧ c.col "payload_hash" = asText Φ (Φ "hash" (args [(expected a).get "payload"])) ∧ c.col "domain" = (expected a).col "domain" ∧
    c.col "wallet_address" = asText Φ (Φ "normalizeAddress" (args [(input a).get "address"]))
structure G (Φ : Lib) (d : Db) : Prop where
  challenge : ∀ j b r, At d CH j b → b.com = some r ∨ b.cur = some r → Agree chFixed r b.init
  session : ∀ i b r, At d SES i b → b.com = some r ∨ b.cur = some r → Agree sesFixed r b.init
  hashes : ∀ i j a b, At d CH i a → At d CH j b → a.init.col "payload_hash" = b.init.col "payload_hash" → i = j
  over : ∀ k t T, .commit k t T ∈ d.log → ∀ j, Takes t T j → (∃ b, At d CH j b) ∧ ∀ b c, At d CH j b → b.com = some c ∨ b.cur = some c → c.col "used_at" ≠ .null
  once : ∀ k t T k' t' T', .commit k t T ∈ d.log → .commit k' t' T' ∈ d.log → ∀ j, Takes t T j → Takes t' T' j → t = t'
  made : ∀ i b r, At d SES i b → b.com = some r → ∃ k t T b', .commit k t T ∈ d.log ∧ Adds t T i b' ∧ b'.init = b.init
  log : ∀ k t T, .commit k t T ∈ d.log → ∀ i b, Adds t T i b → Exchange Φ d k t T i b
/-- No two challenges get the same payload hash: the payload is 256 random bits, and SHA-256 does not collide on them. -/
def NewChallenge (Φ : Lib) (T : Tabs) (s : Stmt) (ps : List V) : Prop := ∀ c r, s.table = some CH → s.adds Φ c ps r → ∀ (j : Nat) (b : Slot), (T CH)[j]? = some b → b.init.col "payload_hash" ≠ r.col "payload_hash"

/-! ### What stays when the database moves on -/
structure Later (d d' : Db) : Prop where
  row : ∀ n i b, At d n i b → ∃ b', At d' n i b' ∧ b'.init = b.init
  log : ∀ e ∈ d.log, e ∈ d'.log
theorem Known.later {Φ d d' h x} (l : Later d d') (k : Known Φ d h x) : Known Φ d' h x := by
  obtain ⟨j, b, h1, h2⟩ := k; obtain ⟨b', h3, h4⟩ := l.row _ _ _ h1; exact ⟨j, b', h3, h4 ▸ h2⟩
/-- What another transaction, `u`, sees unchanged. -/
structure Still (d d' : Db) (u : Nat) : Prop where
  after : ∀ n i a, At d n i a → a.own = some u → At d' n i a
  before : ∀ n i a, At d' n i a → a.own = some u → At d n i a
  start : d'.start u = d.start u
theorem Takes.still {d d' u j} (h : Still d d' u) (ht : Takes u d.tabs j) : Takes u d'.tabs j := by obtain ⟨b, c, h1, h2, h3⟩ := ht; exact ⟨b, c, h.after _ _ _ h1 h2, h2, h3⟩
theorem Tx.still {Φ q d d' u} (h : Still d d' u) (ht : Tx Φ q d u) : Tx Φ q d' u := by
  have ha : ∀ {i b}, Adds u d'.tabs i b → Adds u d.tabs i b := fun h1 => ⟨h.before _ _ _ h1.1 h1.2.1, h1.2⟩
  have ha' : ∀ {i b}, Adds u d.tabs i b → Adds u d'.tabs i b := fun h1 => ⟨h.after _ _ _ h1.1 h1.2.1, h1.2⟩
  refine ⟨fun hf n i a h1 h2 => ht.fresh hf n i a (h.before _ _ _ h1 h2) h2, fun hs i b h1 => ht.none hs i b (ha h1), fun us hu => ?_, fun hs => ?_⟩
  · obtain ⟨j, b, c, h1, h2, h3⟩ := ht.used us hu
    have ho : b.own = some u := by obtain ⟨b', _, h4, h5, _⟩ := h1; cases at_uniq h2 h4; exact h5
    exact ⟨j, b, c, h1.still h, h.after _ _ _ h2 ho, by rw [h.start]; exact h3⟩
  · obtain ⟨us, h1, h2, i, b, h3, h4, h5, h6⟩ := ht.spent hs
    exact ⟨us, h1, h2, i, b, ha' h3, h4, h5, fun i' b' h => h6 i' b' (ha h)⟩
theorem J.still {Φ i q c d d'} (l : Later d d') (h : ∀ u, c.tx = some u → Still d d' u) (hj : J Φ i q c d) : J Φ i q c d' :=
  ⟨fun p hp => (hj.seen p hp).later l, fun a ha => (hj.proofs a ha).imp fun _ => l.log _,
    fun old ho j b hb => ⟨by obtain ⟨b', h1, h2⟩ := (hj.snap old ho j b hb).1; obtain ⟨b'', h3, h4⟩ := l.row _ _ _ h1; exact ⟨b'', h3, h4.trans h2⟩, (hj.snap old ho j b hb).2⟩, fun t ht => (hj.tx t ht).still (h t ht)⟩
theorem Exchange.later {Φ d d' k t T i b} (h : Exchange Φ d k t T i b) (hl : ∀ e ∈ d.log, e ∈ d'.log) (hs : d'.start t = d.start t) : Exchange Φ d' k t T i b := by
  obtain ⟨h1, j, x, c, a, r, h2, h3, h4, h5, h6, h7, h8, h9⟩ := h
  exact ⟨h1, j, x, c, a, r, h2, h3, h4, hs ▸ h5, h6, h7, hl _ h8, h9⟩
/-- The lasting facts carry over to a database with the same rows and commits. -/
theorem G.same {Φ d d'} (h : G Φ d) (ht : d'.tabs = d.tabs) (hl : ∀ e ∈ d.log, e ∈ d'.log) (hc : ∀ k t T, .commit k t T ∈ d'.log → .commit k t T ∈ d.log) (hs : ∀ k t T, .commit k t T ∈ d.log → d'.start t = d.start t) : G Φ d' := by
  have e : ∀ {n i a}, At d' n i a → At d n i a := fun h => by simp only [At, ht] at *; exact h
  exact ⟨fun j b r h1 => h.challenge j b r (e h1), fun j b r h1 => h.session j b r (e h1), fun i j a b h1 h2 => h.hashes i j a b (e h1) (e h2), fun k t T h1 j h2 => ⟨(h.over k t T (hc _ _ _ h1) j h2).1.imp fun _ h3 => by simp only [At, ht] at *; exact h3, fun b c h3 => (h.over k t T (hc _ _ _ h1) j h2).2 b c (e h3)⟩,
    fun k t T k' t' T' h1 h2 => h.once k t T k' t' T' (hc _ _ _ h1) (hc _ _ _ h2),
    fun i b r h1 h2 => by obtain ⟨k, t, T, b', h3, h4⟩ := h.made i b r (e h1) h2; exact ⟨k, t, T, b', hl _ h3, h4⟩,
    fun k t T h1 i b h2 => (h.log k t T (hc _ _ _ h1) i b h2).later hl (hs k t T (hc _ _ _ h1))⟩

/-! ### One statement -/
section
variable {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old : Tabs} {ps : List V} {s : Stmt} {rows : List V} {d : Db} {T : Tabs} {locks : List V}

theorem effect_later (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) : Later d (d.effect T locks t) := by
  refine ⟨fun n i b hb => ?_, fun e he => he⟩
  obtain ⟨b', h1, h2⟩ := (exec_moves h n).2.old i b hb
  exact ⟨b', h1, by rcases h2 with rfl | ⟨_, _, _, _, h2⟩ <;> simp_all⟩
theorem effect_still (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {u : Nat} (hu : u ≠ t) : Still d (d.effect T locks t) u :=
  ⟨fun n i a => held_after h hu, fun n i a => held_before h hu, rfl⟩
/-- A version after the statement comes from the version before, or is a new row. -/
theorem versions (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {n : String} {i : Nat} {b : Slot} {r : V} (hb : (T n)[i]? = some b) (hr : b.com = some r ∨ b.cur = some r) :
    (∃ a r₀, At d n i a ∧ a.init = b.init ∧ (a.com = some r₀ ∨ a.cur = some r₀) ∧ (r = r₀ ∨ s.table = some n ∧ s.change Φ c ps r₀ (some r))) ∨ (d.tabs n)[i]? = none ∧ r = b.init ∧ s.table = some n ∧ s.adds Φ c ps r := by
  by_cases hn : s.table = some n
  rotate_left; · rw [(exec_moves h n).1 hn] at hb; exact .inl ⟨b, r, hb, rfl, hr, .inl rfl⟩
  cases ha : (d.tabs n)[i]? with
  | some a =>
    obtain ⟨b', hb', h1⟩ := (exec_moves h n).2.old i a ha
    rw [hb] at hb'; cases hb'
    refine .inl ⟨a, ?_⟩
    rcases h1 with rfl | ⟨_, ⟨r₀, h2, h3⟩, _, h4, h5⟩
    · exact ⟨r, ha, rfl, hr, .inl rfl⟩
    · rcases hr with hr | hr
      · exact ⟨r, ha, h5.symm, .inl (h4 ▸ hr), .inl rfl⟩
      · exact ⟨r₀, ha, h5.symm, .inr h2, .inr ⟨hn, hr ▸ h3⟩⟩
  | none =>
    obtain ⟨h1, _, h2, h3⟩ := (exec_moves h n).2.new i b hb ha
    rcases hr with hr | hr
    · rw [h1] at hr; cases hr
    · rw [h2] at hr; cases hr; exact .inr ⟨rfl, rfl, hn, h3⟩
theorem agree_exec {l : List String} {n : String} (hs : s.table = some n → avoids l s.sets = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows))
    (ha : ∀ i b r, At d n i b → b.com = some r ∨ b.cur = some r → Agree l r b.init) : ∀ (i : Nat) (b : Slot) (r : V), (T n)[i]? = some b → b.com = some r ∨ b.cur = some r → Agree l r b.init := by
  intro i b r hb hr
  rcases versions h hb hr with ⟨a, r₀, h1, h2, h3, h4⟩ | ⟨_, rfl, _⟩
  · have := h2 ▸ ha i a r₀ h1 h3
    rcases h4 with rfl | ⟨h4, h5⟩
    · exact this
    · exact fun f hf => (change_col h5 f (not_mem_of_avoids (hs h4) hf)).trans (this f hf)
  · exact fun _ _ => rfl
/-- A statement adds at most one row, at the end. -/
theorem new_last (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {n : String} {i : Nat} {b : Slot} (hb : (T n)[i]? = some b) (hn : (d.tabs n)[i]? = none) : i = (d.tabs n).length := by
  suffices (T n).length ≤ (d.tabs n).length + 1 by
    have h1 := (List.getElem?_eq_some_iff.mp hb).1; have h2 := List.getElem?_eq_none_iff.mp hn; omega
  have ht : ∀ (p f) (a b : List Slot), (touch t p f a b).length = b.length := by
    intro p f a b; induction b generalizing a with
    | nil => cases a <;> simp [touch]
    | cons x xs ih => cases a <;> simp [touch, ih]
  have hw : ∀ (m : String) (l : List Slot), l.length ≤ (d.tabs m).length + 1 → ((d.tabs.with m l) n).length ≤ (d.tabs n).length + 1 := by
    intro m l hl; simp only [Tabs.with]; split
    · next h => subst h; exact hl
    · omega
  cases s with
  | bare => simp only [Stmt.exec, Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; omega
  | sel s =>
    simp only [Stmt.exec] at h; split at h
    · split at h; · cases h
      split at h; · cases h
      simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact hw _ _ (by rw [ht]; omega)
    · simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; omega
  | upd s =>
    simp only [Stmt.exec] at h; split at h; · cases h
    simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact hw _ _ (by rw [ht]; omega)
  | del s =>
    simp only [Stmt.exec] at h; split at h; · cases h
    simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact hw _ _ (by rw [ht]; omega)
  | ins s =>
    refine (ins_cases h).elim (fun h => by rw [h.1]; omega) (fun h => ?_)
    simp only [Ins.write] at h; split at h; · cases h
    split at h
    · split at h
      · simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; omega
      · simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact hw _ _ (by simp)
    · split at h; · cases h
      simp only [Option.some.injEq, Prod.mk.injEq] at h; rw [← h.1]; exact hw _ _ (by simp)
/-- The sessions a transaction has added, before and after its statement. -/
theorem adds_before (hd : ∀ n, Settled (d.tabs n)) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {i : Nat} {b : Slot} (hb : Adds t T i b) :
    (∃ a, Adds t d.tabs i a ∧ a.init = b.init) ∨ i = (d.tabs SES).length ∧ s.table = some SES ∧ s.adds Φ c ps b.init := by
  obtain ⟨h1, h2, h3⟩ := hb
  rcases own_after h h1 h2 with h4 | ⟨a, r, h4, _, h5, h6, h7, _⟩ | ⟨h4, h5, _, _, h6⟩
  · exact .inl ⟨b, ⟨h4, h2, h3⟩, rfl⟩
  · refine .inl ⟨a, ⟨h4, ?_, h7.symm.trans h3⟩, ?_⟩
    · rcases free_cases (hd SES) h4 h5 with ⟨_, h8⟩ | h8
      · rw [h7, h8, h6] at h3; cases h3
      · exact h8
    · obtain ⟨b', h8, h9⟩ := (exec_moves h SES).2.old i a h4; rw [h1] at h8; cases h8
      rcases h9 with rfl | ⟨_, _, _, _, h9⟩
      · rfl
      · exact h9.symm
  · exact .inr ⟨new_last h h1 h4, h5, h6⟩
theorem adds_after (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {i : Nat} {a : Slot} (ha : Adds t d.tabs i a) : ∃ b, Adds t T i b ∧ b.init = a.init := by
  obtain ⟨h1, h2, h3⟩ := ha
  obtain ⟨b, h4, h5⟩ := (exec_moves h SES).2.old i a h1
  rcases h5 with rfl | ⟨_, _, h5, h6, h7⟩
  · exact ⟨_, ⟨h4, h2, h3⟩, rfl⟩
  · exact ⟨b, ⟨h4, h5, h6.trans h3⟩, h7⟩
/-- A challenge the transaction has used stays used. -/
theorem used_after (hs : s.table = some CH → avoids ["used_at"] s.sets = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {us : List V} (hu : Used Φ d t us) : Used Φ (d.effect T locks t) t us := by
  obtain ⟨j, b, x, ⟨b', x', h1, h2, h3, h4, h5⟩, h6, h7, h8⟩ := hu
  cases at_uniq h6 h1; rw [h7] at h3; cases h3
  by_cases ht : s.table = some CH
  rotate_left
  · have := (exec_moves h CH).1 ht
    have h9 : (T CH)[j]? = some b := by rw [this]; exact h6
    exact ⟨j, b, x, ⟨b, x, h9, h2, h7, h4, h5⟩, h9, h7, h8⟩
  obtain ⟨b', h9, h10⟩ := (exec_moves h CH).2.old j b h6
  rcases h10 with rfl | ⟨_, ⟨r, h10, h11⟩, h12, h13, _⟩
  · exact ⟨j, _, x, ⟨_, x, h9, h2, h7, h4, h5⟩, h9, h7, h8⟩
  · refine ⟨j, b', x, ⟨b', x, h9, h12, h13.trans h7, h4, fun c' hc => ?_⟩, h9, h13.trans h7, h8⟩
    rw [hc] at h11
    rw [change_col h11 "used_at" (not_mem_of_avoids (hs ht) (by simp))]; exact h5 r h10
/-- The UPDATE that uses a challenge, when it finds one. -/
theorem uses_effect (hd : ∀ n, Settled (d.tabs n)) (hs : uses s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hf : ∀ n i a, At d n i a → a.own ≠ some t) (hc : c.now = d.start t) (hr : rows ≠ []) :
    Used Φ (d.effect T locks t) t ps := by
  cases s with
  | upd s =>
    simp only [uses, Bool.and_eq_true, beq_iff_eq] at hs
    obtain ⟨⟨⟨h1, _⟩, h2⟩, h3⟩ := hs
    have hx := h
    simp only [Stmt.exec] at h; split at h; · cases h
    next hw =>
    simp only [Option.some.injEq, Prod.mk.injEq] at h
    obtain ⟨x, hx'⟩ := List.exists_mem_of_ne_nil _ hr
    rw [← h.2] at hx'
    obtain ⟨r, hr, _⟩ := List.mem_map.mp hx'
    obtain ⟨j, o, a, h4, h5, h6, h7⟩ := reachedRows_mem hr
    simp only [reached, Bool.and_eq_true] at h6
    obtain ⟨_, h8, h9⟩ := opt_any.mp h6.2
    rw [h7] at h8; cases h8
    have hfree := waits_get (by simpa using hw) j o a h4 h5 h6.1
    have hcom : a.com = some r := by
      rcases free_cases (hd s.tbl) h5 hfree with ⟨_, he⟩ | ho
      · rw [he, h7]
      · exact absurd ho (hf _ j a h5)
    have hb : (T s.tbl)[j]? = some { a with cur := some (assign Φ c ps (scope0.with "" r) s.sets r), own := some t } := by
      rw [← h.1, Tabs.with_same, touch_get, h5, h4]; simp [reached, h6.1, h7, h9]
    rw [h1] at hb
    have hq := holds_conjs.mp h9
    have e1 := holds_par.mp (hq _ (all_contains h3 (q := eqPar "" "payload_hash" "text" 0) (by simp)))
    have e2 := holds_par.mp (hq _ (all_contains h3 (q := eqPar "" "wallet_address" "text" 1) (by simp)))
    have e3 := holds_par.mp (hq _ (all_contains h3 (q := eqPar "" "network" "text" 2) (by simp)))
    have e4 := holds_isNull.mp (hq _ (all_contains h3 (q := .isNull (.col "" "used_at")) (by simp)))
    have e5 := holds_lt (hq _ (all_contains h3 (q := .lt (.fn "now" .nil) (.col "" "expires_at")) (by simp)))
    simp only [Scope.with, ite_true, Q.eval, call] at e1 e2 e3 e4 e5
    refine ⟨j, _, r, ⟨_, r, hb, rfl, hcom, e4, fun c' hc' => ?_⟩, hb, hcom, as_text e1.1, e1.2, as_text e2.1, as_text e3.1, hc ▸ e5⟩
    cases hc'; rw [assign_only h2]; simp [Q.eval, call, nn]
  | _ => cases hs
/-- What the lookup of a challenge returns belongs to a challenge that the statement saw. -/
theorem looks_effect (hs : looks s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) (hr : found (rowsAnswer rows) = true) :
    ∃ (j : Nat) (b : Slot) (r : V), (old CH)[j]? = some b ∧ (b.com = some r ∨ b.cur = some r) ∧ r.col "payload_hash" = asText Φ (arg ps 0) ∧ r.col "payload_hash" ≠ .null ∧ domainOf Φ (rowsAnswer rows) = r.col "domain" := by
  cases s with
  | sel s =>
    simp only [looks, Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hs
    obtain ⟨⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩, h6⟩ := hs
    simp only [Stmt.exec, h1, Bool.false_eq_true, ite_false, Option.some.injEq, Prod.mk.injEq] at h
    have hrow : (rowsAnswer rows).get "rows" = V.ofList rows := by simp [rowsAnswer]
    simp only [found, domainOf, hrow, V.nth_ofList] at hr ⊢
    cases rows with
    | nil => simp [V.truthy] at hr
    | cons x xs =>
      have hx : x ∈ answer Φ c ps s (fun t_1 => visible t (old t_1)) (visible t (old s.tbl)) := by rw [h.2]; simp
      obtain ⟨r, h7, h8, rfl⟩ := mem_answer h3 h2 hx
      rw [h4] at h7
      obtain ⟨b, h9, h10⟩ := List.mem_filterMap.mp h7
      obtain ⟨j, h11⟩ := List.mem_iff_getElem?.mp h9
      have e := holds_par.mp (holds_conjs.mp h8 (eqPar s.alias "payload_hash" "text" 0) (by simpa using h5))
      simp only [Scope.with, ite_true] at e
      refine ⟨j, b, r, h11, ?_, as_text e.1, e.2, ?_⟩
      · simp only [Slot.view] at h10; split at h10
        · exact .inr h10
        · exact .inl h10
      · simp only [List.getD_cons_zero]; rw [outputs_only h6]; simp [Q.eval, Scope.with]
  | _ => cases hs
/-- The INSERT adds one session, for the wallet and network of its parameters. -/
theorem creates_effect (hs : creates s = true) (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) :
    ∃ b, Adds t T (d.tabs SES).length b ∧ b.init.col "wallet_address" = asText Φ (arg ps 2) ∧ b.init.col "network" = asText Φ (arg ps 3) := by
  cases s with
  | ins s =>
    simp only [creates, Bool.and_eq_true, beq_iff_eq] at hs
    obtain ⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩ := hs
    have hk : s.skips Φ c ps (d.tabs SES) = false := by
      simp only [Ins.skips, h2, List.any_nil, Bool.and_eq_false_iff, List.any_eq_false]; exact .inr fun x _ => by cases x.cur <;> simp
    simp only [Stmt.exec, h2, hk, Bool.false_eq_true, ite_false, Ins.write, h1, List.any_nil] at h
    split at h; · cases h
    have : ((d.tabs SES).any fun x => x.cur.any fun _ => false) = false := by
      rw [List.any_eq_false]; intro x _; cases x.cur <;> simp
    simp only [this, Bool.false_eq_true, ite_false] at h
    split at h; · cases h
    simp only [Option.some.injEq, Prod.mk.injEq] at h
    refine ⟨⟨outputs Φ c ps noGroup scope0 s.row, none, some (outputs Φ c ps noGroup scope0 s.row), some t⟩, ⟨?_, rfl, rfl⟩, ?_, ?_⟩
    · rw [← h.1, Tabs.with_same]; simp
    · exact outputs_only h4
    · exact outputs_only h5
  | _ => cases hs
end

/-! ### The ends of a transaction -/
theorem commit_later (d : Db) (i t : Nat) : Later d (d.commit i t) := by
  refine ⟨fun n j b hb => ⟨_, by simp only [At, Db.commit, commit_get, show (d.tabs n)[j]? = some b from hb, Option.map_some]; rfl, by split <;> rfl⟩, fun e he => List.mem_cons_of_mem _ he⟩
theorem rollback_later (d : Db) (t : Nat) : Later d (d.rollback t) := by
  refine ⟨fun n j b hb => ⟨_, by simp only [At, Db.rollback, rollback_get, show (d.tabs n)[j]? = some b from hb, Option.map_some]; rfl, by split <;> rfl⟩, fun e he => he⟩
theorem commit_still {d : Db} {i t u : Nat} (hu : u ≠ t) : Still d (d.commit i t) u := by
  refine ⟨fun n j a ha ho => ?_, fun n j a ha ho => ?_, rfl⟩
  · simp only [At, Db.commit, commit_get, show (d.tabs n)[j]? = some a from ha, Option.map_some, ho, Option.some.injEq, hu, ite_false]
  · simp only [At, Db.commit, commit_get] at ha
    obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp ha
    split at ho <;> simp_all [At]
theorem rollback_still {d : Db} {t u : Nat} (hu : u ≠ t) : Still d (d.rollback t) u := by
  refine ⟨fun n j a ha ho => ?_, fun n j a ha ho => ?_, rfl⟩
  · simp only [At, Db.rollback, rollback_get, show (d.tabs n)[j]? = some a from ha, Option.map_some, ho, Option.some.injEq, hu, ite_false]
  · simp only [At, Db.rollback, rollback_get] at ha
    obtain ⟨b, hb, rfl⟩ := Option.map_eq_some_iff.mp ha
    split at ho <;> simp_all [At]
/-- A row after the end of a transaction is the row before, with versions it already had. -/
theorem commit_row {d : Db} {i t : Nat} {n : String} {j : Nat} {b : Slot} (h : At (d.commit i t) n j b) : ∃ a, At d n j a ∧ a.init = b.init ∧ (∀ r, b.com = some r ∨ b.cur = some r → a.com = some r ∨ a.cur = some r) ∧ (a.own ≠ some t → b = a) ∧ (a.own = some t → b.com = a.cur) := by
  simp only [At, Db.commit, commit_get] at h
  obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
  refine ⟨a, ha, by split <;> rfl, ?_, fun h => by simp [h], fun h => by simp [h]⟩
  split
  · exact fun r h => .inr (h.elim id id)
  · exact fun r h => h
theorem rollback_row {d : Db} {t : Nat} {n : String} {j : Nat} {b : Slot} (h : At (d.rollback t) n j b) : ∃ a, At d n j a ∧ a.init = b.init ∧ (∀ r, b.com = some r ∨ b.cur = some r → a.com = some r ∨ a.cur = some r) ∧ b.com = a.com := by
  simp only [At, Db.rollback, rollback_get] at h
  obtain ⟨a, ha, rfl⟩ := Option.map_eq_some_iff.mp h
  refine ⟨a, ha, by split <;> rfl, ?_, by split <;> rfl⟩
  split
  · exact fun r h => .inl (h.elim id id)
  · exact fun r h => h

theorem arrow_mem {k t T} {l : List Event} (h : .commit k t T ∈ l) : t ∈ commits l := mem_commits h
/-- The exchange that a transaction with a session makes good at its commit. -/
theorem exchange {Φ : Lib} {i t : Nat} {q : St} {c : Conn} {d : Db} (hg : G Φ d) (hj : J Φ i q c d) (hc : c.tx = some t) {k : Nat} {b : Slot} (ha : Adds t d.tabs k b) : Exchange Φ d i t d.tabs k b := by
  have ht := hj.tx t hc
  cases hs : q.spent with
  | false => exact absurd ha (ht.none hs k b)
  | true =>
    obtain ⟨us, h1, ⟨a, h2, h3, h4, h5⟩, k', b', h6, h7, h8, h9⟩ := ht.spent hs
    cases h9 k b ha
    cases at_uniq (d := d) ha.1 h6.1
    obtain ⟨j, x, r, h10, h11, h12, h13, h14, h15, h16, h17⟩ := ht.used us h1
    obtain ⟨o, h18⟩ := hj.proofs a h2
    obtain ⟨j', x', h19, h20, _, h21⟩ := hj.seen _ h5
    have hr := hg.challenge j x r h11 (.inl h12)
    have : j = j' := hg.hashes j j' x x' h11 h19 (by rw [← hr "payload_hash" (by simp [chFixed]), h13]; exact h20.symm)
    subst this; cases at_uniq h11 h19
    exact ⟨h9, j, x, r, a, o, h10, h11, h12, h17, h15.trans h7.symm, h16.trans h8.symm, h18, h3 ▸ h13, (hr "domain" (by simp [chFixed])).trans h21, h4 ▸ h15⟩

theorem ok_cases {Φ : Lib} {sch : List Table} {q : St} {s : Stmt} {ps : List V} (h : (machine Φ sch).ok q (.sql s ps)) :
    (s.table = some CH → avoids chFixed s.sets = true) ∧ (s.table = some SES → avoids sesFixed s.sets = true) := by
  have sub : ∀ {l : List (String × Q)}, avoids ("used_at" :: chFixed) l = true → avoids chFixed l = true := by
    intro l h; simp only [avoids, List.all_eq_true, List.contains_cons, Bool.not_or, Bool.and_eq_true] at h ⊢; exact fun p hp => (h p hp).2
  obtain ⟨_, h | ⟨h, _⟩ | ⟨h, _⟩⟩ := h
  · simp only [plain, Bool.and_eq_true] at h
    obtain ⟨⟨_, h1⟩, h2⟩ := h
    exact ⟨fun h => sub (by simpa [h] using h1), fun h => by simpa [h] using h2⟩
  · cases s with
    | upd s =>
      simp only [uses, Bool.and_eq_true, beq_iff_eq] at h
      exact ⟨fun _ => h.1.1.2, fun h' => by simp [Stmt.table, h.1.1.1, CH, SES] at h'⟩
    | _ => cases h
  · cases s with
    | ins s =>
      simp only [creates, Bool.and_eq_true, beq_iff_eq] at h
      exact ⟨fun h' => by simp [Stmt.table, h.1.1.1.1, CH, SES] at h', fun _ => by simp [Stmt.sets, h.1.1.2, avoids]⟩
    | _ => cases h
/-- A used challenge stays used, in every version. -/
theorem over_exec {Φ : Lib} {sch : List Table} {c : Ctx} {t : Nat} {old : Tabs} {ps : List V} {s : Stmt} {rows : List V} {d : Db} {T : Tabs} (hs : s.table = some CH → avoids ["used_at"] s.sets = true ∨ uses s = true)
    (h : s.exec Φ sch c t old d.tabs ps = some (T, rows)) {j : Nat} {a : Slot} (ha : At d CH j a) (hu : ∀ r, a.com = some r ∨ a.cur = some r → r.col "used_at" ≠ .null) {b : Slot} {r : V} (hb : (T CH)[j]? = some b) (hr : b.com = some r ∨ b.cur = some r) : r.col "used_at" ≠ .null := by
  rcases versions h hb hr with ⟨a', r₀, h1, _, h3, h4⟩ | ⟨h1, _⟩
  · cases at_uniq ha h1
    rcases h4 with rfl | ⟨h4, h5⟩
    · exact hu _ h3
    · rcases hs h4 with h6 | h6
      · rw [change_col h5 "used_at" (not_mem_of_avoids h6 (by simp))]; exact hu _ h3
      · cases s with
        | upd s =>
          simp only [uses, Bool.and_eq_true] at h6
          rw [Option.some.inj h5.2, assign_only h6.1.2]; simp [Q.eval, call, nn]
        | _ => cases h6
  · rw [ha] at h1; cases h1

/-! ### The protocol -/
theorem Tx.out {Φ : Lib} {q : St} {d : Db} {t : Nat} (h : ∀ n i a, At d n i a → a.own ≠ some t) {f : Bool} : Tx Φ { q.out with fresh := f } d t :=
  ⟨fun _ => h, fun _ i b hb => h _ i b hb.1 hb.2.1, fun us h => by simp [St.out] at h, fun h => by simp [St.out] at h⟩
/-- A task without a transaction keeps what it knows. -/
theorem J.outside {Φ : Lib} {i : Nat} {q : St} {c c' : Conn} {d d' : Db} (h : J Φ i q c d) (l : Later d d') (hc : c'.tx = none) (hs : c'.snap = none ∨ c'.snap = c.snap) (q' : St) (hq : q'.seen = q.seen) (hq' : q'.proofs = q.proofs) : J Φ i q' c' d' := by
  refine ⟨fun p hp => (h.seen p (hq ▸ hp)).later l, fun a ha => (h.proofs a (hq' ▸ ha)).imp fun _ => l.log _, fun old ho j b hb => ?_, fun t ht => by simp [hc] at ht⟩
  rcases hs with hs | hs
  · simp [hs] at ho
  · obtain ⟨⟨b', h1, h2⟩, h3⟩ := h.snap old (hs ▸ ho) j b hb
    obtain ⟨b'', h4, h5⟩ := l.row _ _ _ h1
    exact ⟨⟨b'', h4, h5.trans h2⟩, h3⟩
def protocol (Φ : Lib) (sch : List Table) : Protocol Φ sch (NewChallenge Φ) where
  M := machine Φ sch
  idle := ⟨[], [], false, none, false⟩
  G := G Φ
  J := J Φ
  zero _ := by constructor <;> simp [At, World.empty]
  arrive _ _ _ := ⟨by simp, by simp, by simp [Conn.idle], by simp [Conn.idle]⟩
  keeps _ _ _ h := h.1
  call w i q c f a r hb hg hr hj _ := by
    have l : Later w.db (w.db.called i f a r) := ⟨fun n j b h => ⟨b, h, rfl⟩, fun e he => List.mem_cons_of_mem _ he⟩
    have st : ∀ u, Still w.db (w.db.called i f a r) u := fun u => ⟨fun _ _ _ h _ => h, fun _ _ _ h _ => h, rfl⟩
    refine ⟨hg.same rfl l.log (fun k t T h => by simpa [Db.called] using h) fun _ _ _ _ => rfl, ?_, fun j q' c' _ h => h.still l fun u _ => st u⟩
    have h := hj.still l fun u _ => st u
    cases r with
    | error e => exact h
    | ok v =>
      by_cases hf : f = "verifyTonProof"
      · subst hf
        refine ⟨h.seen, fun x hx => ?_, h.snap, fun t ht => ?_⟩
        · rcases List.mem_cons.mp hx with rfl | hx
          · exact ⟨v, List.mem_cons_self ..⟩
          · exact h.proofs x hx
        · have := h.tx t ht
          refine ⟨this.fresh, this.none, this.used, fun hs => ?_⟩
          obtain ⟨us, h1, ⟨x, h2, h3⟩, h4⟩ := this.spent hs
          exact ⟨us, h1, ⟨x, List.mem_cons_of_mem _ h2, h3⟩, h4⟩
      · simp only [machine, hf, ite_false]; exact h
  begin w i q c hb hg hr hc hj hok := by
    have l : Later w.db (w.db.begun w.fresh w.clock) := ⟨fun n j b h => ⟨b, h, rfl⟩, fun e he => he⟩
    have hold : ∀ t, t ≠ w.fresh → (w.db.begun w.fresh w.clock).start t = w.db.start t := fun t h => by simp [Db.begun, h]
    refine ⟨hg.same rfl l.log (fun _ _ _ h => h) fun k t T h => hold t fun e => ?_, ?_, fun j q' c' _ hr' h => h.still l fun u hu => ⟨fun _ _ _ h _ => h, fun _ _ _ h _ => h, hold u fun e => ?_⟩⟩
    · exact absurd (hb.past t (arrow_mem h)).1 (e ▸ Nat.lt_irrefl _)
    · refine ⟨fun p hp => (hj.seen p hp).later l, fun a ha => hj.proofs a ha, by simp, fun t ht => ?_⟩
      cases ht
      exact Tx.out (d := w.db.begun w.fresh w.clock) (f := true) fun n j a ha ho => absurd (hb.old _ (hb.owner n j a _ ha ho)) (Nat.lt_irrefl _)
    · exact absurd (hb.old u ⟨j, c', hr', hu⟩) (e ▸ Nat.lt_irrefl _)
  noBegin _ _ _ _ _ hj _ := hj
  send w i q t l s ps hb hg hr hj hok := by
    refine ⟨hj.seen, hj.proofs, fun old ho j b h => ?_, hj.tx⟩
    cases ho; exact ⟨⟨b, h, rfl⟩, fun r => hg.challenge j b r h⟩
  effect w i q t l old s ps T rows u hb hg hr hj hok hx _ hnew := by
    intro d
    have lat : Later w.db d := effect_later hx
    have hcols := ok_cases hok
    have htx := hj.tx t rfl
    refine ⟨⟨agree_exec hcols.1 hx hg.challenge, agree_exec hcols.2 hx hg.session, ?_, ?_, hg.once, ?_, fun k t' T' h1 i b h2 => (hg.log k t' T' h1 i b h2).later (fun _ h => h) rfl⟩, ?_, fun j q' c' hij hr' hc' h => h.still lat fun u hu => effect_still hx fun h => hc' (h ▸ hu)⟩
    · intro a b x y ha hb' he
      have ini : ∀ {a x}, At d CH a x → (∃ x', At w.db CH a x' ∧ x'.init = x.init) ∨ (w.db.tabs CH)[a]? = none ∧ s.table = some CH ∧ s.adds Φ ⟨w.db.start t, w.clock, u⟩ ps x.init := by
        intro a x ha
        cases h : (w.db.tabs CH)[a]? with
        | some x' =>
          refine .inl ⟨x', h, ?_⟩
          obtain ⟨y, h1, h2⟩ := (exec_moves hx CH).2.old a x' h
          cases at_uniq (d := d) ha h1; rcases h2 with rfl | ⟨_, _, _, _, h2⟩
          · rfl
          · exact h2.symm
        | none =>
          refine .inr ⟨rfl, ?_, ((exec_moves hx CH).2.new a x ha h).2.2.2⟩
          apply Classical.byContradiction; intro hn; simp only [At, d, Db.effect, (exec_moves hx CH).1 hn, h] at ha; cases ha
      rcases ini ha with ⟨x', h1, h2⟩ | ⟨h1, h2, h3⟩ <;> rcases ini hb' with ⟨y', h4, h5⟩ | ⟨h4, h5, h6⟩
      · exact hg.hashes a b x' y' h1 h4 (by rw [h2, h5]; exact he)
      · exact absurd (h2 ▸ he) (hnew _ _ h5 h6 a x' h1)
      · exact absurd (h5 ▸ he.symm) (hnew _ _ h2 h3 b y' h4)
      · exact (new_last hx ha h1).trans (new_last hx hb' h4).symm
    · intro k t' T' h1 j h2
      obtain ⟨⟨a, ha⟩, ho⟩ := hg.over k t' T' h1 j h2
      refine ⟨(lat.row _ _ _ ha).imp fun _ h => h.1, fun b r h3 h4 => ?_⟩
      refine over_exec (fun h => ?_) hx ha (fun r => ho a r ha) h3 h4
      rcases hok.2 with h5 | ⟨h5, _⟩ | ⟨h5, _⟩
      · simp only [plain, Bool.and_eq_true] at h5
        have := h5.1.2; simp only [h, bne_self_eq_false, Bool.false_or, avoids, List.all_eq_true, List.contains_cons, Bool.not_or, Bool.and_eq_true] at this
        exact .inl (by simp only [avoids, List.all_eq_true, List.contains_cons, List.contains_nil, Bool.or_false]; exact fun p hp => (this p hp).1)
      · exact .inr h5
      · exact absurd h (by cases s <;> simp_all [creates, Stmt.table, CH, SES])
    · intro i b r h1 h2
      obtain ⟨a, h3, h4⟩ := com_before hx h1 h2
      obtain ⟨k, t', T', b', h5, h6, h7⟩ := hg.made i a r h3 h4
      obtain ⟨b'', h8, h9⟩ := lat.row _ _ _ h3; cases at_uniq (d := d) h1 h8
      exact ⟨k, t', T', b', h5, h6, h7.trans h9.symm⟩
    · -- What the task knows after its statement.
      have old_seen : ∀ p ∈ q.seen, Known Φ d p.1 p.2 := fun p hp => (hj.seen p hp).later lat
      have no_adds : s.table ≠ some SES ∨ (∀ i, s ≠ .ins i) → q.spent = false → ∀ i b, ¬ Adds t T i b := by
        intro hs hq i b hb'
        rcases adds_before hb.settled hx hb' with ⟨a, h1, _⟩ | ⟨_, h1, h2⟩
        · exact htx.none hq i a h1
        · rcases hs with hs | hs
          · exact hs h1
          · cases s <;> first | exact h2.elim | exact hs _ rfl
      by_cases hp : plain s = true
      · have hn : (machine Φ sch).next q (.sql s ps) (.ok (rowsAnswer rows)) = ({ q with fresh := false, seen := if looks s && found (rowsAnswer rows) then (arg ps 0, domainOf Φ (rowsAnswer rows)) :: q.seen else q.seen } : St) := by
          simp only [machine, hp, ite_true]
        rw [hn]
        have hp' := hp
        simp only [plain, Bool.and_eq_true] at hp'
        obtain ⟨⟨h1, h2⟩, h3⟩ := hp'
        have hins : s.table ≠ some SES ∨ ∀ i, s ≠ .ins i := by
          cases s with
          | ins s => left; intro h; simp only [Stmt.table, Option.some.injEq] at h; simp [h] at h1
          | _ => right; intro i h; cases h
        have hav : s.table = some CH → avoids ["used_at"] s.sets = true := fun h => by
          have := h2; simp only [h, bne_self_eq_false, Bool.false_or, avoids, List.all_eq_true, List.contains_cons, Bool.not_or, Bool.and_eq_true] at this
          simp only [avoids, List.all_eq_true, List.contains_cons, List.contains_nil, Bool.or_false]; exact fun p hp => (this p hp).1
        have sub : ∀ p ∈ q.seen, p ∈ (if looks s && found (rowsAnswer rows) then (arg ps 0, domainOf Φ (rowsAnswer rows)) :: q.seen else q.seen) := by
          intro p hp; split
          · exact List.mem_cons_of_mem _ hp
          · exact hp
        refine ⟨fun p hp => ?_, hj.proofs, by simp, fun t' ht' => ?_⟩
        · dsimp only at hp; split at hp
          · next hl =>
            simp only [Bool.and_eq_true] at hl
            rcases List.mem_cons.mp hp with rfl | hp
            · obtain ⟨j, b, r, h4, h5, h6, h7, h8⟩ := looks_effect (d := w.db) hl.1 hx hl.2
              obtain ⟨⟨b', h9, h10⟩, h11⟩ := hj.snap old rfl j b h4
              have h11 := h11 r h5
              refine Known.later lat ⟨j, b', h9, ?_, ?_, ?_⟩ <;> rw [h10]
              · rw [← h11 "payload_hash" (by simp [chFixed]), h6]
              · rw [← h11 "payload_hash" (by simp [chFixed])]; exact h7
              · rw [← h11 "domain" (by simp [chFixed]), h8]
            · exact old_seen p hp
          · exact old_seen p hp
        · cases ht'
          refine ⟨fun h => (by simp at h), fun hq => no_adds hins hq, fun us hu => used_after hav hx (htx.used us hu), fun hq => ?_⟩
          obtain ⟨us, h4, ⟨a, h5, h6, h7, h8⟩, k, b, h9, h10, h11, h12⟩ := htx.spent hq
          obtain ⟨b', h13, h14⟩ := adds_after hx h9
          refine ⟨us, h4, ⟨a, h5, h6, h7, sub _ h8⟩, k, b', h13, h14 ▸ h10, h14 ▸ h11, fun k' b'' h15 => ?_⟩
          rcases adds_before hb.settled hx h15 with ⟨a', h16, _⟩ | ⟨_, h16, h17⟩
          · exact h12 k' a' h16
          · rcases hins with hs | hs
            · exact absurd h16 hs
            · cases s <;> first | exact h17.elim | exact absurd rfl (hs _)
      · rcases hok.2.resolve_left hp with ⟨hu, hf⟩ | ⟨hc, hq, us, h1, h2, h3, h4⟩
        · -- It uses a challenge, as its first statement.
          have hn : (machine Φ sch).next q (.sql s ps) (.ok (rowsAnswer rows)) = ({ q with fresh := false, used := if (count Φ (rowsAnswer rows)).truthy then some ps else none } : St) := by
            simp only [machine, hp, hu, ite_true, ite_false, Bool.false_eq_true]
          rw [hn]
          have hfresh := htx.fresh hf
          have hspent : q.spent = false := by
            cases h : q.spent with
            | false => rfl
            | true => obtain ⟨_, _, _, k, b, h5, _⟩ := htx.spent h; exact absurd h5.2.1 (hfresh _ _ _ h5.1)
          refine ⟨old_seen, hj.proofs, by simp, fun t' ht' => ?_⟩
          cases ht'
          have hins : ∀ i, s ≠ .ins i := by rintro i rfl; cases hu
          refine ⟨fun h => (by simp at h), fun hq => no_adds (.inr hins) hq, fun us h => ?_, fun h => absurd (hspent.symm.trans h) (by simp)⟩
          dsimp only at h; split at h
          · next hr' => cases h; exact uses_effect hb.settled hu hx hfresh rfl (count_rows Φ rows hr')
          · cases h
        · -- It adds the session.
          have hu : uses s = false := by cases s <;> simp_all [creates, uses]
          have hn : (machine Φ sch).next q (.sql s ps) (.ok (rowsAnswer rows)) = ({ q with fresh := false, spent := true } : St) := by
            simp only [machine, hp, hu, ite_false, Bool.false_eq_true]
          rw [hn]
          have htab : s.table = some SES := by cases s <;> simp_all [creates, Stmt.table]
          refine ⟨old_seen, hj.proofs, by simp, fun t' ht' => ?_⟩
          cases ht'
          refine ⟨fun h => (by simp at h), fun h => (by simp at h), fun us' h => used_after (fun h' => by rw [htab] at h'; simp [SES, CH] at h') hx (htx.used us' h), fun _ => ?_⟩
          obtain ⟨b, h5, h6, h7⟩ := creates_effect hc hx
          refine ⟨us, h1, h4, _, b, h5, h2 ▸ h6, h3 ▸ h7, fun k b' h8 => ?_⟩
          rcases adds_before hb.settled hx h8 with ⟨a, h9, _⟩ | ⟨h9, _⟩
          · exact absurd h9 (htx.none hq k a)
          · exact h9
  commit w i q t c r hb hg hr hc hj hok := by
    have lat := commit_later w.db i t
    have hlog : ∀ {k t' T}, Event.commit k t' T ∈ (w.db.commit i t).log → k = i ∧ t' = t ∧ T = w.db.tabs ∨ .commit k t' T ∈ w.db.log := by
      intro k t' T h; rcases List.mem_cons.mp h with h | h
      · cases h; exact .inl ⟨rfl, rfl, rfl⟩
      · exact .inr h
    -- A challenge that an earlier transaction used was not unused here.
    have clash : ∀ {k t' T' j}, .commit k t' T' ∈ w.db.log → Takes t' T' j → ¬ Takes t w.db.tabs j := by
      rintro k t' T' j h1 h2 ⟨b, x, h3, _, h4, h5, _⟩; exact (hg.over k t' T' h1 j h2).2 b x h3 (.inl h4) h5
    refine ⟨⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩, hj.outside lat rfl (.inl rfl) _ (by cases r <;> rfl) (by cases r <;> rfl), fun j q' c' hij hr' hc' h => h.still lat fun u hu => commit_still fun h => hc' (h ▸ hu)⟩
    · intro j b x h1 h2; obtain ⟨a, h3, h4, h5, _⟩ := commit_row h1; exact h4 ▸ hg.challenge j a x h3 (h5 x h2)
    · intro j b x h1 h2; obtain ⟨a, h3, h4, h5, _⟩ := commit_row h1; exact h4 ▸ hg.session j a x h3 (h5 x h2)
    · intro j k a b h1 h2 h3
      obtain ⟨a', h4, h5, _⟩ := commit_row h1; obtain ⟨b', h6, h7, _⟩ := commit_row h2
      exact hg.hashes j k a' b' h4 h6 (by rw [h5, h7]; exact h3)
    · intro k t' T h1 j h2
      rcases hlog h1 with ⟨rfl, rfl, rfl⟩ | h1
      · obtain ⟨b, x, h3, h4, h5, h6, h7⟩ := h2
        refine ⟨(lat.row _ _ _ h3).imp fun _ h => h.1, fun b' y h8 h9 => ?_⟩
        simp only [At, Db.commit, commit_get, show (w.db.tabs CH)[j]? = some b from h3, Option.map_some, h4, ite_true, Option.some.injEq] at h8
        subst h8; exact h7 y (h9.elim id id)
      · obtain ⟨⟨a, h3⟩, h4⟩ := hg.over k t' T h1 j h2
        refine ⟨(lat.row _ _ _ h3).imp fun _ h => h.1, fun b y h5 h6 => ?_⟩
        obtain ⟨a', h7, _, h8, _⟩ := commit_row h5; exact h4 a' y h7 (h8 y h6)
    · intro k t₁ T₁ k' t₂ T₂ h1 h2 j h3 h4
      rcases hlog h1 with ⟨rfl, rfl, rfl⟩ | h5 <;> rcases hlog h2 with ⟨rfl, rfl, rfl⟩ | h6
      · rfl
      · exact absurd h3 (clash h6 h4)
      · exact absurd h4 (clash h5 h3)
      · exact hg.once _ _ _ _ _ _ h5 h6 j h3 h4
    · intro k b x h1 h2
      obtain ⟨a, h3, h4, h5, h6, h7⟩ := commit_row h1
      by_cases ho : a.own = some t
      · cases h8 : a.com with
        | none => exact ⟨i, t, w.db.tabs, a, List.mem_cons_self .., ⟨h3, ho, h8⟩, h4⟩
        | some y => obtain ⟨k', t', T', b', h9, h10, h11⟩ := hg.made k a y h3 h8; exact ⟨k', t', T', b', List.mem_cons_of_mem _ h9, h10, h11.trans h4⟩
      · cases h6 ho; obtain ⟨k', t', T', b', h9, h10, h11⟩ := hg.made k _ x h3 h2; exact ⟨k', t', T', b', List.mem_cons_of_mem _ h9, h10, h11⟩
    · intro k t' T h1 j b h2
      rcases hlog h1 with ⟨rfl, rfl, rfl⟩ | h1
      · exact (exchange hg hj hc h2).later lat.log rfl
      · exact (hg.log k t' T h1 j b h2).later lat.log rfl
  undo w i t c hb hg hr hc := by
    have lat := rollback_later w.db t
    refine ⟨⟨?_, ?_, ?_, ?_, hg.once, ?_, fun k t' T h1 j b h2 => (hg.log k t' T h1 j b h2).later lat.log rfl⟩, fun j q' c' hij hr' hc' h => h.still lat fun u hu => rollback_still fun h => hc' (h ▸ hu)⟩
    · intro j b x h1 h2; obtain ⟨a, h3, h4, h5, _⟩ := rollback_row h1; exact h4 ▸ hg.challenge j a x h3 (h5 x h2)
    · intro j b x h1 h2; obtain ⟨a, h3, h4, h5, _⟩ := rollback_row h1; exact h4 ▸ hg.session j a x h3 (h5 x h2)
    · intro j k a b h1 h2 h3
      obtain ⟨a', h4, h5, _⟩ := rollback_row h1; obtain ⟨b', h6, h7, _⟩ := rollback_row h2
      exact hg.hashes j k a' b' h4 h6 (by rw [h5, h7]; exact h3)
    · intro k t' T h1 j h2
      obtain ⟨⟨a, h3⟩, h4⟩ := hg.over k t' T h1 j h2
      refine ⟨(lat.row _ _ _ h3).imp fun _ h => h.1, fun b y h5 h6 => ?_⟩
      obtain ⟨a', h7, _, h8, _⟩ := rollback_row h5; exact h4 a' y h7 (h8 y h6)
    · intro k b x h1 h2
      obtain ⟨a, h3, h4, _, h5⟩ := rollback_row h1
      obtain ⟨k', t', T', b', h9, h10, h11⟩ := hg.made k a x h3 (h5 ▸ h2)
      exact ⟨k', t', T', b', h9, h10, h11.trans h4⟩
  failed w i q t c s ps e hb hr hc hj _ := hj.outside (rollback_later _ _) rfl (.inl rfl) _ rfl rfl
  lose w i q t c hb hr hc hj := hj.outside (rollback_later _ _) rfl (.inl rfl) _ rfl rfl
  rollback w i q t c r hb hr hc hj _ := hj.outside (rollback_later _ _) rfl (.inl rfl) _ (by cases r <;> rfl) (by cases r <;> rfl)
  refused i q c d s ps e hc hj _ := hj.outside ⟨fun n j b h => ⟨b, h, rfl⟩, fun _ h => h⟩ hc (.inr rfl) _ rfl rfl
  noCommit i q c d r hc _ hj _ := hj.outside ⟨fun n j b h => ⟨b, h, rfl⟩, fun _ h => h⟩ hc (.inr rfl) _ (by cases r <;> rfl) (by cases r <;> rfl)
  noRollback i q c d r hc hj _ := hj.outside ⟨fun n j b h => ⟨b, h, rfl⟩, fun _ h => h⟩ hc (.inr rfl) _ (by cases r <;> rfl) (by cases r <;> rfl)

/-! ### Every program keeps to it -/
open Source
def calm (s : Stmt) : Bool := plain s && s.keepsKeys schema
abbrev F (Φ : Lib) (q : St) (p : Proc) : Prop := Follows (machine Φ schema) q p
/-- The way out of a block is fine in every state. -/
def Free (Φ : Lib) (k : K) : Prop := ∀ y v, Exits (machine Φ schema) (fun _ => True) (fun _ => True) y v k
/-- An error in the block is fine in every state. -/
def Safe (Φ : Lib) (k : K) : Prop := ∀ q ρ e, F Φ q (k.thr ρ e)
theorem free_ends (Φ : Lib) : Free Φ ends := fun _ _ => ends_exits
section
variable {Φ : Lib} {N : Nat} {q : St} {ρ : Env} {k : K} {r : S}
theorem Free.safe (h : Free Φ k) : Safe Φ k := fun q ρ e => (h "" _).thr ρ e q rfl (.inl trivial)
theorem Free.ret (h : Free Φ k) (q ρ v) : F Φ q (k.ret ρ v) := (h "" _).ret ρ v q rfl trivial
theorem Free.next (h : Free Φ k) (q ρ) : F Φ q (k.next ρ) := (h "" _).next ρ q rfl trivial
theorem plain_run (h : r.sqls.all (fun p => calm p.1) = true) (hy : "" ∉ r.binds) (hk : Free Φ k) : F Φ q (r.run Φ N ρ k) := by
  refine follows_run (M := machine Φ schema) (A := fun _ => True) (B := fun _ => True) (E := fun _ => True) N r ?_ (fun _ => ?_) (.inl ⟨rfl, rfl⟩) ρ k rfl (hk "" _) q trivial
  · refine ⟨fun f _ a q _ => ⟨trivial, fun _ => ⟨trivial, id⟩⟩, fun p hp ρ' _ q _ => ⟨?_, fun _ => ⟨trivial, id⟩, fun _ => ⟨trivial, id⟩⟩, hy, fun _ _ => id, fun _ => id⟩
    have := List.all_eq_true.mp h p hp
    simp only [calm, Bool.and_eq_true] at this
    exact ⟨this.2, .inl this.1⟩
  · exact ⟨fun _ _ => ⟨trivial, fun _ => trivial⟩, fun _ _ => ⟨trivial, fun _ => trivial⟩, fun _ _ => ⟨trivial, fun _ => trivial⟩⟩
theorem step_may (hk : Safe Φ k) {p : Proc} (h : F Φ q p) : F Φ q (may ρ k p) := ⟨trivial, fun o => by cases o with | error e => exact hk _ _ _ | ok _ => exact h⟩
theorem step_let {x e} (hk : Safe Φ k) (h : F Φ q (r.run Φ N (ρ.set x (e.eval Φ ρ)) k)) : F Φ q ((S.let_ x e r).run Φ N ρ k) := step_may hk h
theorem step_ext {x f a} (hf : f ≠ "verifyTonProof") (hk : Safe Φ k) (h : ∀ v, F Φ q (r.run Φ N (ρ.set x v) k)) : F Φ q ((S.ext x f a r).run Φ N ρ k) := by
  refine step_may hk ⟨trivial, fun o => ?_⟩
  cases o with
  | error e => exact hk _ _ _
  | ok v => show F Φ (if f = "verifyTonProof" then _ else q) _; rw [ite_eq_right hf]; exact h v
theorem step_proof {x a} (hk : Safe Φ k) (h : ∀ v, F Φ { q with proofs := a.eval Φ ρ :: q.proofs } (r.run Φ N (ρ.set x v) k)) : F Φ q ((S.ext x "verifyTonProof" a r).run Φ N ρ k) := by
  refine step_may hk ⟨trivial, fun o => ?_⟩
  cases o with
  | error e => exact hk _ _ _
  | ok v => exact h v
/-- `if (c) throw e;` -/
theorem step_guard {c e} (hk : Safe Φ k) (h : (c.eval Φ ρ).truthy = false → F Φ q (r.run Φ N ρ k)) : F Φ q ((S.ite c (.throw e) .nil r).run Φ N ρ k) := by
  refine step_may hk ?_; split
  · exact ⟨trivial, fun o => by cases o <;> exact hk _ _ _⟩
  · next hc => exact h (by simpa using hc)
theorem step_ret {e} (hk : Safe Φ k) (h : F Φ q (k.ret ρ (e.eval Φ ρ))) : F Φ q ((S.ret e).run Φ N ρ k) := step_may hk h
theorem step_sql {x s as} (hk : Safe Φ k) (hs : (machine Φ schema).ok q (.sql s (as.map (·.eval Φ ρ)))) (h : ∀ v, F Φ ((machine Φ schema).next q (.sql s (as.map (·.eval Φ ρ))) (.ok v)) (r.run Φ N (ρ.set x v) k)) :
    F Φ q ((S.sql x true s as r).run Φ N ρ k) := by
  refine step_may hk ⟨hs, fun o => ?_⟩
  cases o with
  | error e => exact hk _ _ _
  | ok v => exact h v
/-- A plain query of its own: the task remembers what it learned of a challenge. -/
theorem step_query {x s as} (hk : Safe Φ k) (hs : calm s = true) (h : ∀ q' v, q'.proofs = q.proofs → (looks s = true → found v = true → (arg (as.map (·.eval Φ ρ)) 0, domainOf Φ v) ∈ q'.seen) → F Φ q' (r.run Φ N (ρ.set x v) k)) :
    F Φ q ((S.sql x false s as r).run Φ N ρ k) := by
  simp only [calm, Bool.and_eq_true] at hs
  refine step_may hk ⟨trivial, fun o => ?_⟩
  have rb : ∀ q e, F Φ q (.act (.ctl .rollback) fun _ => k.thr ρ e) := fun q e => ⟨trivial, fun _ => hk _ _ _⟩
  cases o with
  | error e => exact rb _ e
  | ok _ =>
    refine ⟨⟨hs.2, .inl hs.1⟩, fun o => ?_⟩
    cases o with
    | error e => exact rb _ e
    | ok v =>
      refine ⟨trivial, fun o => ?_⟩
      cases o with
      | error e => exact rb _ e
      | ok _ =>
        refine h _ v (by simp only [machine, hs.1, ite_true]; rfl) fun h1 h2 => ?_
        simp only [machine, hs.1, ite_true, h1, h2, Bool.and_self]
        exact List.mem_cons_self ..
theorem step_txn {x b} (hk : Safe Φ k) (hr : ∀ q ρ, F Φ q (r.run Φ N ρ k)) (h : ∀ k', Free Φ k' → F Φ { q.out with fresh := true } (b.run Φ N ρ k')) : F Φ q ((S.txn x b r).run Φ N ρ k) := by
  have rb : ∀ q ρ e, F Φ q (.act (.ctl .rollback) fun _ => k.thr ρ e) := fun q ρ e => ⟨trivial, fun _ => hk _ _ _⟩
  refine ⟨trivial, fun o => ?_⟩
  cases o with
  | error e => exact rb _ _ e
  | ok _ =>
    refine h _ fun y v => ⟨fun ρ q _ _ => ⟨trivial, fun o => ?_⟩, fun _ _ _ _ => trivial, fun ρ a q _ _ => ⟨trivial, fun o => ?_⟩, fun ρ e q _ _ => rb _ _ e⟩ <;>
      (cases o with
        | error e => exact rb _ _ e
        | ok _ => exact hr _ _)

theorem step_plain {x b} (hb : b.sqls.all (fun p => calm p.1) = true) (hy : "" ∉ b.binds) (hk : Free Φ k) (hr : ∀ q ρ, F Φ q (r.run Φ N ρ k)) : F Φ q ((S.call x b r).run Φ N ρ k) := by
  show F Φ q (b.run Φ N ρ _)
  exact plain_run hb hy fun y v => ⟨fun _ _ _ _ => hr _ _, (hk y v).brk, fun _ _ _ _ _ => hr _ _, (hk y v).thr⟩

theorem next_uses {s ps v} (hp : plain s = false) (hu : uses s = true) (hc : (count Φ v).truthy = true) : (machine Φ schema).next q (.sql s ps) (.ok v) = ({ q with fresh := false, used := some ps } : St) := by
  simp only [machine, hp, hu, hc, ite_true, Bool.false_eq_true, ite_false]

/-- Signing in: read the challenge, check the proof for it, then use it up and add the session in one transaction. -/
theorem verify_follows : F Φ q («POST /v1/auth/verify».run Φ N ρ ends) := by
  have hf := free_ends Φ
  have safe : ∀ (n b : Env → Proc) (r : Env → V → Proc), Safe Φ { next := n, brk := b, ret := r, thr := ends.thr } := fun _ _ _ _ _ _ => trivial
  have hk := hf.safe
  refine step_plain (by decide +kernel) (by decide +kernel) hf fun q ρ => ?_
  refine step_ext (by decide) hk fun body => step_let hk (step_guard hk fun _ => step_let hk ?_)
  refine step_query (safe _ _ _) (by decide +kernel) fun q₁ v hproofs hseen => step_ret (safe _ _ _) ?_
  refine step_guard hk fun hc => step_ext (by decide) hk fun now => step_proof hk fun accepted => ?_
  refine step_txn (safe _ _ _) (fun q ρ => step_ret (safe _ _ _) ?_) fun k' hk' => ?_
  · exact plain_run (by decide +kernel) (by decide +kernel) hf
  refine step_sql hk'.safe ⟨by decide +kernel, .inr (.inl ⟨by decide +kernel, rfl⟩)⟩ fun v₂ => step_guard hk'.safe fun hn => ?_
  refine step_ext (by decide) hk'.safe fun id => step_ext (by decide) hk'.safe fun now₂ => step_ext (by decide) hk'.safe fun csrf => step_ext (by decide) hk'.safe fun token => ?_
  refine step_sql hk'.safe ⟨by decide +kernel, .inr (.inr ⟨by decide +kernel, ?_⟩)⟩ fun _ => plain_run (by decide +kernel) (by decide +kernel) hk'
  have hcount : (count Φ v₂).truthy = true := by simpa [truth_not, E.eval, truth_bool, Env.set, count] using hn
  rw [next_uses (by decide +kernel) (by decide +kernel) hcount]
  refine ⟨rfl, _, rfl, ?_, ?_, _, List.mem_cons_self .., ?_, ?_, ?_⟩
  · simp [arg, E.eval, Env.set]
  · simp [arg, E.eval, Env.set]
  · simp [arg, E.eval, Env.set, expected, V.push, V.nth, V.field, args]
  · simp [arg, E.eval, Env.set, input, V.push, V.nth, V.field, args]
  · have hrow : found v = true ∧ (match (v.get "rows").nth 0 with | .undef => V.null | .null => V.null | x => x) = (v.get "rows").nth 0 := by
      simp only [truth_not, truth_or, truth_bool, Bool.or_eq_false_iff, Bool.not_eq_false'] at hc
      have h1 := hc.1
      simp [E.eval, Env.set, V.field] at h1
      split at h1
      · cases h1
      · cases h1
      · exact ⟨h1, by split <;> simp_all⟩
    have h1 := hseen (by decide +kernel) hrow.1
    simp [arg, E.eval, Env.set, V.field, domainOf] at h1
    simp [arg, E.eval, Env.set, V.field, expected, V.push, V.nth, St.out, V.col]
    have h2 := hrow.2
    generalize (v.get "rows").nth 0 = row at h1 h2 ⊢
    cases row <;> first | (simp at h2; done) | simpa [V.col, V.push] using h1
end
theorem all_follow (Φ : Lib) (p : Proc) (h : Start Φ p) : F Φ ⟨[], [], false, none, false⟩ p := by
  cases h with
  | other p h =>
    refine sends_follows (B := fun _ => True) (fun q a r _ ha => ⟨?_, trivial⟩) h _ trivial
    cases a with
    | sql s ps =>
      have h1 : others.all calm = true := by decide +kernel
      have h1 := List.all_eq_true.mp h1 s (ha s ps rfl)
      simp only [calm, Bool.and_eq_true] at h1; exact ⟨h1.2, .inl h1.1⟩
    | _ => trivial
  | request r N ρ hr hd =>
    refine follows_route N r (A := fun _ => True) (B := fun _ => True) (E := fun _ => True) ⟨fun _ _ => ⟨trivial, fun _ => trivial⟩, fun _ _ => ⟨trivial, fun _ => trivial⟩, fun _ _ => ⟨trivial, fun _ => trivial⟩⟩ _ trivial ρ (fun _ => ?_) fun ρ q _ => ?_
    · refine ⟨fun f _ a q _ => ⟨trivial, fun _ => ⟨trivial, id⟩⟩, fun p hp ρ' _ q _ => ⟨?_, fun _ => ⟨trivial, id⟩, fun _ => ⟨trivial, id⟩⟩, by decide +kernel, fun _ _ => id, fun _ => id⟩
      have h1 : authenticated.sqls.all (fun p => calm p.1) = true := by decide +kernel
      have h1 := List.all_eq_true.mp h1 p hp
      simp only [calm, Bool.and_eq_true] at h1; exact ⟨h1.2, .inl h1.1⟩
    · have h1 : ∀ r ∈ routes, r.database = true → (r.body.sqls.all (fun p => calm p.1) = true ∧ "" ∉ r.body.binds) ∨ r.body = «POST /v1/auth/verify» := by decide +kernel
      rcases h1 r hr hd with h | h
      · exact plain_run h.1 h.2 (free_ends Φ)
      · rw [h]; exact verify_follows
end Platform.Sessions
namespace Platform
open Source Sessions

/-- A state the service can reach when no two challenges get the same payload hash. -/
def ReachedNew (Φ : Lib) (w : World) : Prop := Reach Φ schema (Start Φ) (NewChallenge Φ) w
theorem ReachedNew.reached {Φ w} (h : ReachedNew Φ w) : Reached Φ w := by
  induction h with
  | zero c => exact .zero c
  | step w w' _ hs ih =>
    refine .step w w' ih ?_
    cases hs with
    | tick n => exact .tick n
    | arrive i p h1 h2 => exact .arrive i p h1 h2
    | call i c f a k r h1 => exact .call i c f a k r h1
    | begin i c k h1 h2 => exact .begin i c k h1 h2
    | noBegin i c k e h1 => exact .noBegin i c k e h1
    | send i t l s ps k h1 => exact .send i t l s ps k h1
    | effect i t l s ps k old T rows u h1 h2 h3 _ => exact .effect i t l s ps k old T rows u h1 h2 h3 trivial
    | failed i t c s ps k e h1 h2 => exact .failed i t c s ps k e h1 h2
    | refused i c s ps k e h1 h2 => exact .refused i c s ps k e h1 h2
    | lose i t p h1 h2 => exact .lose i t p h1 h2
    | commit i t c k r h1 h2 => exact .commit i t c k r h1 h2
    | noCommit i c k r h1 h2 h3 => exact .noCommit i c k r h1 h2 h3
    | rollback i t c k r h1 h2 => exact .rollback i t c k r h1 h2
    | noRollback i c k r h1 h2 => exact .noRollback i c k r h1 h2
theorem sessions_hold {Φ : Lib} {w : World} (h : ReachedNew Φ w) : Base schema w ∧ Sessions.G Φ w.db :=
  have := (Sessions.protocol Φ schema).holds (Sessions.all_follow Φ) h
  ⟨this.1, this.2.1⟩
/-- How a session came to be: the transaction `t` of task `k`, with the tables as it left them, added it and used up
challenge `j`, which until then was unused and had not expired. -/
structure SignedIn (Φ : Lib) (w : World) (i : Nat) (session : V) (t : Nat) (T : Tabs) (j : Nat) : Prop where
  took : Takes t T j
  added : ∃ b, Adds t T i b
  proof : ∃ k x challenge a r, .commit k t T ∈ w.db.log ∧ (T "platform_challenges")[j]? = some x ∧ x.com = some challenge ∧ challenge.col "used_at" = .null ∧
    sqlLt Φ (.time (w.db.start t)) (challenge.col "expires_at") = .bool true ∧ challenge.col "wallet_address" = session.col "wallet_address" ∧ challenge.col "network" = session.col "network" ∧
    .call k "verifyTonProof" a (.ok r) ∈ w.db.log ∧ challenge.col "payload_hash" = asText Φ (Φ "hash" (args [(expected a).get "payload"])) ∧ challenge.col "domain" = (expected a).col "domain" ∧
    session.col "wallet_address" = asText Φ (Φ "normalizeAddress" (args [(input a).get "address"]))
/-- Every session in the database was made that way: `verifyTonProof` had accepted a proof for the challenge, for its site
and for the session's wallet, before the challenge was used up and the session added in one transaction. -/
theorem session_from_login {Φ : Lib} {w : World} (h : ReachedNew Φ w) {i : Nat} {b : Slot} {session : V} (hb : (w.db.tabs "platform_sessions")[i]? = some b) (hs : b.com = some session) :
    ∃ t T j, SignedIn Φ w i session t T j := by
  obtain ⟨_, hg⟩ := sessions_hold h
  obtain ⟨k, t, T, b', h1, h2, h3⟩ := hg.made i b session hb hs
  obtain ⟨_, j, x, c, a, r, h4, h5, h6, h7, h8, h9, h10, h11, h12, h13⟩ := hg.log k t T h1 i b' h2
  have ha := hg.session i b session hb (.inl hs)
  have e1 := ha "wallet_address" (by simp [sesFixed]); have e2 := ha "network" (by simp [sesFixed])
  rw [← h3] at e1 e2
  refine ⟨t, T, j, h4, ⟨b', h2⟩, k, x, c, a, r, h1, h5, h6, ?_, h7, h8.trans e1.symm, h9.trans e2.symm, h10, h11, h12, e1.trans (h8.symm.trans h13)⟩
  obtain ⟨x', c', h14, _, h15, h16, _⟩ := h4
  cases Option.some.inj (h5.symm.trans h14); cases Option.some.inj (h6.symm.trans h15); exact h16
/-- No challenge makes two sessions, whatever else happens at the same time. -/
theorem challenge_used_once {Φ : Lib} {w : World} (h : ReachedNew Φ w) {i i' j t t' : Nat} {T T' : Tabs} {s s' : V} (h1 : SignedIn Φ w i s t T j) (h2 : SignedIn Φ w i' s' t' T' j) : i = i' := by
  obtain ⟨hb, hg⟩ := sessions_hold h
  obtain ⟨k, _, _, _, _, h3, _⟩ := h1.proof; obtain ⟨k', _, _, _, _, h4, _⟩ := h2.proof
  have := hg.once k t T k' t' T' h3 h4 j h1.took h2.took
  subst this
  have : T = T' := by
    have hn := hb.once
    clear h1 h2 hg hb h
    generalize w.db.log = l at h3 h4 hn
    induction l with
    | nil => cases h3
    | cons e l ih =>
      cases e with
      | call => exact ih (by simpa using h3) (by simpa using h4) hn
      | commit a u U =>
        simp only [commits, List.nodup_cons] at hn
        rcases List.mem_cons.mp h3 with h5 | h5 <;> rcases List.mem_cons.mp h4 with h6 | h6
        · cases h5; cases h6; rfl
        · cases h5; exact absurd (mem_commits h6) hn.1
        · cases h6; exact absurd (mem_commits h5) hn.1
        · exact ih h5 h6 hn.2
  subst this
  obtain ⟨b, h5⟩ := h1.added; obtain ⟨b', h6⟩ := h2.added
  exact ((hg.log k t T h3 i b h5).only i' b' h6).symm
/-- The verify route asks `verifyTonProof` about the domain of the challenge, and only when that is the host of the page the
request comes from, one of the configured ones; the time it gives is the clock's. -/
theorem site_of_the_request {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {a : V} (h : Sees (· = .ext "verifyTonProof" a) (fun _ => False) («POST /v1/auth/verify».main Φ N ρ) l) :
    let origin := header (ρ "request") "origin"
    (expected a).get "domain" = (Φ "new URL" (args [origin])).get "host" ∧ (Φ ".includes" (args [(ρ "config").get "appOrigins", origin])).truthy = true ∧
    ∃ now, (.ext "Date.now" .nil, .ok now) ∈ l ∧ (expected a).get "nowSeconds" = Φ "Math.floor" (args [Φ "/" (args [now, .num 1000])]) := by
  have h := before_act (by simp) (by simp) h
  read [«POST /v1/auth/verify», S.keeps, S.binds] at h
  obtain ⟨⟨_, h1⟩, body, _, _, v, _, ⟨_, h2⟩, now, h3, rfl⟩ := h
  exact ⟨by simp only [expected, V.push, V.nth, V.get_put, String.reduceEq, ite_true, ite_false]; exact truth_eq _ _ h2, h1, now, h3, by simp [expected, V.push, V.nth, args]⟩
end Platform
