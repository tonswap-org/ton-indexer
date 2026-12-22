import Program
/-! What must have happened when a program returns, or comes to a certain action. `S.out` reads it off a block as one
proposition; `out_of_sees` says that every run agrees with it. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform

/-- A run that has seen the answers `l`, and is about to do an action of `H` or returns a value of `D`. -/
inductive Sees (H : Act → Prop) (D : V → Prop) : Proc → List (Act × Answer) → Prop
  | hit (a : Act) (k : Answer → Proc) : H a → Sees H D (.act a k) []
  | done (v : V) : D v → Sees H D (.done (.ok v)) []
  | act (a : Act) (k : Answer → Proc) (r : Answer) (l : List (Act × Answer)) : Sees H D (k r) l → Sees H D (.act a k) ((a, r) :: l)

/-- The ways out of a block, as in `K`. -/
structure Out where
  next : Env → Prop
  brk : Env → Prop
  ret : Env → V → Prop
  thr : Env → V → Prop
def S.keeps (s : S) (ρ ρ' : Env) : Prop := ∀ x, x ∉ s.binds → ρ' x = ρ x

section
variable (Φ : Lib) (M : Act → Answer → Prop) (H : Act → Prop)
/-- `M` holds of every action and its answer so far. After a loop only the variables it does not assign are known. -/
def S.out : S → Env → Out → Prop
  | .nil, ρ, k => k.next ρ
  | .brk, ρ, k => k.brk ρ
  | .ret e, ρ, k => (∃ e, k.thr ρ e) ∨ k.ret ρ (e.eval Φ ρ)
  | .throw e, ρ, k => (∃ e, k.thr ρ e) ∨ k.thr ρ (e.eval Φ ρ)
  | .let_ x e r, ρ, k => (∃ e, k.thr ρ e) ∨ r.out (ρ.set x (e.eval Φ ρ)) k
  | .ext x f a r, ρ, k => (∃ e, k.thr ρ e) ∨ H (.ext f (a.eval Φ ρ)) ∨ ∃ v, M (.ext f (a.eval Φ ρ)) (.ok v) ∧ r.out (ρ.set x v) k
  | .sql x _ s as r, ρ, k => (∃ e, k.thr ρ e) ∨ H (.sql s (as.map (·.eval Φ ρ))) ∨ ∃ v, M (.sql s (as.map (·.eval Φ ρ))) (.ok v) ∧ r.out (ρ.set x v) k
  | .call x b r, ρ, k => b.out ρ { k with next := fun ρ => r.out (ρ.set x .undef) k, ret := fun ρ v => r.out (ρ.set x v) k }
  | .txn x b r, ρ, k => (∃ e, k.thr ρ e) ∨ b.out ρ { next := fun ρ => r.out (ρ.set x .undef) k, brk := fun _ => False, ret := fun ρ v => r.out (ρ.set x v) k, thr := fun _ e => k.thr ρ e }
  | .ite c a b r, ρ, k => (∃ e, k.thr ρ e) ∨ ((c.eval Φ ρ).truthy = true ∧ a.out ρ { k with next := fun ρ => r.out ρ k }) ∨ ((c.eval Φ ρ).truthy = false ∧ b.out ρ { k with next := fun ρ => r.out ρ k })
  | .each x _ b r, ρ, k => (∃ e, k.thr ρ e) ∨ (∃ ρ' : Env, (∀ y, y ≠ x → y ∉ b.binds → ρ' y = ρ y) ∧ r.out ρ' k) ∨
      ∃ (ρ' : Env) (v : V), (∀ y, y ≠ x → y ∉ b.binds → ρ' y = ρ y) ∧ b.out (ρ'.set x v) { k with next := fun _ => False, brk := fun _ => False }
  | .loop _ b r, ρ, k => (∃ ρ', b.keeps ρ ρ' ∧ r.out ρ' k) ∨ ∃ ρ', b.keeps ρ ρ' ∧ b.out ρ' { k with next := fun _ => False, brk := fun _ => False }
  | .attempt b x h r, ρ, k => b.out ρ { k with next := fun ρ => r.out ρ k, thr := fun ρ e => h.out (ρ.set x e) { k with next := fun ρ => r.out ρ k } }
  | .fin b f r, ρ, k => b.out ρ { next := fun ρ => f.out ρ { k with next := fun ρ => r.out ρ k }, brk := fun ρ => f.out ρ { k with next := k.brk }
                                  ret := fun ρ v => f.out ρ { k with next := fun ρ => k.ret ρ v }, thr := fun ρ e => f.out ρ { k with next := fun ρ => k.thr ρ e } }
end

/-- An exit that keeps to the variables a block leaves alone. -/
structure Out.le (s : S) (ρ : Env) (j k : Out) : Prop where
  next : ∀ ρ', s.keeps ρ ρ' → j.next ρ' → k.next ρ'
  brk : ∀ ρ', s.keeps ρ ρ' → j.brk ρ' → k.brk ρ'
  ret : ∀ ρ' v, s.keeps ρ ρ' → j.ret ρ' v → k.ret ρ' v
  thr : ∀ ρ' e, s.keeps ρ ρ' → j.thr ρ' e → k.thr ρ' e
theorem S.keeps_refl {s : S} {ρ : Env} : s.keeps ρ ρ := fun _ _ => rfl
theorem S.keeps.set {u : S} {ρ₁ ρ₂ : Env} {x : String} {v : V} (h : u.keeps ρ₁ ρ₂) (hx : x ∈ u.binds) : u.keeps ρ₁ (ρ₂.set x v) := by
  intro y hy; rw [Env.set_other _ _ _ _ (fun h : x = y => hy (by rw [← h]; exact hx))]; exact h y hy
theorem Out.le.sub {s t : S} {ρ ρ₁ : Env} {j k : Out} (h : Out.le s ρ j k) (h1 : s.keeps ρ ρ₁) (h2 : ∀ x ∈ t.binds, x ∈ s.binds) : Out.le t ρ₁ j k :=
  have h3 : ∀ {ρ'}, t.keeps ρ₁ ρ' → s.keeps ρ ρ' := fun hk x hx => (hk x fun h => hx (h2 x h)).trans (h1 x hx)
  ⟨fun ρ' hk => h.next ρ' (h3 hk), fun ρ' hk => h.brk ρ' (h3 hk), fun ρ' v hk => h.ret ρ' v (h3 hk), fun ρ' v hk => h.thr ρ' v (h3 hk)⟩
theorem Out.le.fault {s : S} {ρ : Env} {j k : Out} (h : Out.le s ρ j k) : (∃ e, j.thr ρ e) → ∃ e, k.thr ρ e := fun ⟨e, he⟩ => ⟨e, h.thr _ _ S.keeps_refl he⟩
macro "bound" : tactic => `(tactic| (intro x hx; simp only [S.binds, List.mem_cons, List.mem_append] at hx ⊢; simp only [hx, true_or, or_true]))
macro "here" : tactic => `(tactic| simp [S.binds])

theorem S.out_mono {Φ M H} (s : S) {ρ : Env} {j k : Out} (h : Out.le s ρ j k) (ho : s.out Φ M H ρ j) : s.out Φ M H ρ k := by
  induction s generalizing ρ j k with
  | nil => simp only [S.out] at ho ⊢; exact h.next _ S.keeps_refl ho
  | brk => simp only [S.out] at ho ⊢; exact h.brk _ S.keeps_refl ho
  | ret e => simp only [S.out] at ho ⊢; exact ho.imp h.fault (h.ret _ _ S.keeps_refl)
  | throw e => simp only [S.out] at ho ⊢; exact ho.imp h.fault (h.thr _ _ S.keeps_refl)
  | let_ x e r ih => simp only [S.out] at ho ⊢; exact ho.imp h.fault (ih (h.sub (S.keeps_refl.set (by here)) (by bound)))
  | ext x f a r ih => simp only [S.out] at ho ⊢; exact ho.imp h.fault (Or.imp id fun ⟨v, h1, h2⟩ => ⟨v, h1, ih (h.sub (S.keeps_refl.set (by here)) (by bound)) h2⟩)
  | sql x tx t as r ih => simp only [S.out] at ho ⊢; exact ho.imp h.fault (Or.imp id fun ⟨v, h1, h2⟩ => ⟨v, h1, ih (h.sub (S.keeps_refl.set (by here)) (by bound)) h2⟩)
  | call x b r ihb ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ'}, b.keeps ρ ρ' → (S.call x b r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    refine ihb ?_ ho; constructor <;> dsimp only
    · intro ρ' hk; exact ihr (h.sub ((hb hk).set (by here)) (by bound))
    · intro ρ' hk; exact h.brk ρ' (hb hk)
    · intro ρ' v hk; exact ihr (h.sub ((hb hk).set (by here)) (by bound))
    · intro ρ' v hk; exact h.thr ρ' v (hb hk)
  | txn x b r ihb ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ'}, b.keeps ρ ρ' → (S.txn x b r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    refine ho.imp h.fault (ihb ?_); constructor <;> dsimp only
    · intro ρ' hk; exact ihr (h.sub ((hb hk).set (by here)) (by bound))
    · intro ρ' hk; exact id
    · intro ρ' v hk; exact ihr (h.sub ((hb hk).set (by here)) (by bound))
    · intro ρ' e hk; exact h.thr _ _ S.keeps_refl
  | ite c a b r iha ihb ihr =>
    simp only [S.out] at ho ⊢
    have ha : ∀ {ρ'}, a.keeps ρ ρ' → (S.ite c a b r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    have hb : ∀ {ρ'}, b.keeps ρ ρ' → (S.ite c a b r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    refine ho.imp h.fault (Or.imp (And.imp id (iha ?_)) (And.imp id (ihb ?_))) <;> constructor <;> dsimp only
    · intro ρ' hk; exact ihr (h.sub (ha hk) (by bound))
    · intro ρ' hk; exact h.brk ρ' (ha hk)
    · intro ρ' v hk; exact h.ret ρ' v (ha hk)
    · intro ρ' v hk; exact h.thr ρ' v (ha hk)
    · intro ρ' hk; exact ihr (h.sub (hb hk) (by bound))
    · intro ρ' hk; exact h.brk ρ' (hb hk)
    · intro ρ' v hk; exact h.ret ρ' v (hb hk)
    · intro ρ' v hk; exact h.thr ρ' v (hb hk)
  | each x e b r ihb ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ' : Env}, (∀ y, y ≠ x → y ∉ b.binds → ρ' y = ρ y) → (S.each x e b r).keeps ρ ρ' := fun hk y hy => hk y (fun h => hy (by simp [S.binds, h])) fun h => hy (by simp [S.binds, h])
    refine ho.imp h.fault (Or.imp (fun ⟨ρ', h1, h2⟩ => ⟨ρ', h1, ihr (h.sub (hb h1) (by bound)) h2⟩) fun ⟨ρ', v, h1, h2⟩ => ⟨ρ', v, h1, ?_⟩)
    have h3 := h.sub (t := b) ((hb h1).set (x := x) (v := v) (by here)) (by bound)
    refine ihb ?_ h2; constructor <;> dsimp only
    · intro _ _; exact id
    · intro _ _; exact id
    · exact h3.ret
    · exact h3.thr
  | loop c b r ihb ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ' : Env}, b.keeps ρ ρ' → (S.loop c b r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    refine Or.imp (fun ⟨ρ', h1, h2⟩ => ⟨ρ', h1, ihr (h.sub (hb h1) (by bound)) h2⟩) (fun ⟨ρ', h1, h2⟩ => ⟨ρ', h1, ?_⟩) ho
    have h3 := h.sub (t := b) (hb h1) (by bound)
    refine ihb ?_ h2; constructor <;> dsimp only
    · intro _ _; exact id
    · intro _ _; exact id
    · exact h3.ret
    · exact h3.thr
  | attempt b x t r ihb ihh ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ' : Env}, b.keeps ρ ρ' → (S.attempt b x t r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    refine ihb ?_ ho; constructor <;> dsimp only
    · intro ρ' hk; exact ihr (h.sub (hb hk) (by bound))
    · intro ρ' hk; exact h.brk ρ' (hb hk)
    · intro ρ' v hk; exact h.ret ρ' v (hb hk)
    intro ρ' v hk
    have h3 := h.sub (t := t) ((hb hk).set (x := x) (v := v) (by here)) (by bound)
    have h4 : ∀ {ρ''}, t.keeps (ρ'.set x v) ρ'' → (S.attempt b x t r).keeps ρ ρ'' := fun hk' y hy => (hk' y fun h => hy (by simp [S.binds, h])).trans ((hb hk).set (by here) y hy)
    refine ihh ?_; constructor <;> dsimp only
    · intro ρ'' hk'; exact ihr (h.sub (h4 hk') (by bound))
    · exact h3.brk
    · exact h3.ret
    · exact h3.thr
  | fin b f r ihb ihf ihr =>
    simp only [S.out] at ho ⊢
    have hb : ∀ {ρ' : Env}, b.keeps ρ ρ' → (S.fin b f r).keeps ρ ρ' := fun hk y hy => hk y fun h => hy (by simp [S.binds, h])
    have hf : ∀ {ρ' ρ''}, b.keeps ρ ρ' → f.keeps ρ' ρ'' → (S.fin b f r).keeps ρ ρ'' := fun hk hk' y hy => (hk' y fun h => hy (by simp [S.binds, h])).trans (hb hk y hy)
    refine ihb ?_ ho; constructor <;> dsimp only
    · intro ρ' hk; have h3 := h.sub (t := f) (hb hk) (by bound)
      refine ihf ?_; constructor <;> dsimp only
      · intro ρ'' hk'; exact ihr (h.sub (hf hk hk') (by bound))
      · exact h3.brk
      · exact h3.ret
      · exact h3.thr
    · intro ρ' hk; have h3 := h.sub (t := f) (hb hk) (by bound)
      refine ihf ?_; constructor <;> dsimp only
      · exact h3.brk
      · exact h3.brk
      · exact h3.ret
      · exact h3.thr
    · intro ρ' v hk; have h3 := h.sub (t := f) (hb hk) (by bound)
      refine ihf ?_; constructor <;> dsimp only
      · intro ρ'' hk'; exact h.ret _ _ (hf hk hk')
      · exact h3.brk
      · exact h3.ret
      · exact h3.thr
    · intro ρ' v hk; have h3 := h.sub (t := f) (hb hk) (by bound)
      refine ihf ?_; constructor <;> dsimp only
      · intro ρ'' hk'; exact h.thr _ _ (hf hk hk')
      · exact h3.brk
      · exact h3.ret
      · exact h3.thr

/-! ### Every run agrees -/
section
variable {Φ : Lib} {N : Nat} {H : Act → Prop} {D : V → Prop} {M : Act → Answer → Prop}
/-- From here the run ends in `D` or `H`, and `M` holds of everything it has seen. -/
def Sees.from (H : Act → Prop) (D : V → Prop) (M : Act → Answer → Prop) (p : Proc) : Prop := ∃ l, (∀ a r, (a, r) ∈ l → M a r) ∧ Sees H D p l
def K.out (H : Act → Prop) (D : V → Prop) (M : Act → Answer → Prop) (k : K) : Out where
  next ρ := Sees.from H D M (k.next ρ)
  brk ρ := Sees.from H D M (k.brk ρ)
  ret ρ v := Sees.from H D M (k.ret ρ v)
  thr ρ e := Sees.from H D M (k.thr ρ e)
theorem from_act {a : Act} {k : Answer → Proc} (h : Sees.from H D M (.act a k)) : H a ∨ ∃ r, M a r ∧ Sees.from H D M (k r) := by
  obtain ⟨l, hl, h⟩ := h
  cases h with
  | hit _ _ h => exact .inl h
  | act _ _ r l h => exact .inr ⟨r, hl _ _ (by simp), l, fun a r h => hl a r (by simp [h]), h⟩
theorem not_from_stop : ¬ Sees.from H D M .stop := by rintro ⟨l, _, h⟩; cases h
theorem from_may (hH : ¬ H (.ext "fault" .nil)) {ρ : Env} {k : K} {p : Proc} (h : Sees.from H D M (may ρ k p)) : (∃ e, (k.out H D M).thr ρ e) ∨ Sees.from H D M p := by
  rcases from_act h with h | ⟨r, _, h⟩
  · exact absurd h hH
  · cases r with
    | error e => exact .inl ⟨e, h⟩
    | ok _ => exact .inr h
theorem from_rollback (hR : ∀ c, ¬ H (.ctl c)) {thr : V → Proc} {e : V} (h : Sees.from H D M (.act (.ctl .rollback) fun _ => thr e)) : Sees.from H D M (thr e) := by
  rcases from_act h with h | ⟨r, _, h⟩
  · exact absurd h (hR _)
  · exact h
theorem from_transaction (hR : ∀ c, ¬ H (.ctl c)) {thr : V → Proc} {body : (V → (V → Proc) → Proc) → (V → Proc) → Proc} (h : Sees.from H D M (transaction thr body)) :
    (∃ e, Sees.from H D M (thr e)) ∨ ∃ done fail, (∀ v next, Sees.from H D M (done v next) → (∃ e, Sees.from H D M (thr e)) ∨ Sees.from H D M (next v)) ∧ (∀ e, Sees.from H D M (fail e) → Sees.from H D M (thr e)) ∧
      Sees.from H D M (body done fail) := by
  rcases from_act h with h | ⟨r, _, h⟩
  · exact absurd h (hR _)
  · cases r with
    | error e => exact .inl ⟨e, from_rollback hR h⟩
    | ok _ =>
      refine .inr ⟨_, _, fun v next h => ?_, fun e h => from_rollback hR h, h⟩
      rcases from_act h with h | ⟨r, _, h⟩
      · exact absurd h (hR _)
      · cases r with
        | error e => exact .inl ⟨e, from_rollback hR h⟩
        | ok _ => exact .inr h

/-- A block that falls through or breaks does so with its other variables unchanged. -/
theorem out_cases {b : S} {ρ : Env} {j : Out} (h : b.out Φ M H ρ j) :
    (∃ ρ', b.keeps ρ ρ' ∧ j.next ρ') ∨ (∃ ρ', b.keeps ρ ρ' ∧ j.brk ρ') ∨ b.out Φ M H ρ { j with next := fun _ => False, brk := fun _ => False } := by
  by_cases h1 : ∃ ρ', b.keeps ρ ρ' ∧ j.next ρ'
  · exact .inl h1
  by_cases h2 : ∃ ρ', b.keeps ρ ρ' ∧ j.brk ρ'
  · exact .inr (.inl h2)
  refine .inr (.inr (b.out_mono ?_ h)); constructor <;> dsimp only
  · exact fun ρ' hk hj => h1 ⟨ρ', hk, hj⟩
  · exact fun ρ' hk hj => h2 ⟨ρ', hk, hj⟩
  · exact fun _ _ _ => id
  · exact fun _ _ _ => id

theorem out_of_sees (hH : ¬ H (.ext "fault" .nil)) (hR : ∀ c, ¬ H (.ctl c)) (s : S) (ρ : Env) (k : K) (h : Sees.from H D M (s.run Φ N ρ k)) : s.out Φ M H ρ (k.out H D M) := by
  induction s generalizing ρ k with
  | nil => exact h
  | brk => exact h
  | ret e => exact from_may hH h
  | throw e => exact from_may hH h
  | let_ x e r ih => exact (from_may hH h).imp id (ih _ _)
  | ext x f a r ih =>
    simp only [S.out]
    rcases from_may hH h with h | h
    · exact .inl h
    · rcases from_act h with h | ⟨o, h1, h2⟩
      · exact .inr (.inl h)
      · cases o with
        | error e => exact .inl ⟨e, h2⟩
        | ok v => exact .inr (.inr ⟨v, h1, ih _ _ h2⟩)
  | sql x tx t as r ih =>
    simp only [S.out]
    cases tx with
    | true =>
      rcases from_may hH h with h | h
      · exact .inl h
      · rcases from_act h with h | ⟨o, h1, h2⟩
        · exact .inr (.inl h)
        · cases o with
          | error e => exact .inl ⟨e, h2⟩
          | ok v => exact .inr (.inr ⟨v, h1, ih _ _ h2⟩)
    | false =>
      rcases from_may hH h with h | h
      · exact .inl h
      · rcases from_transaction hR h with h | ⟨done, fail, hd, hf, h⟩
        · exact .inl h
        · rcases from_act h with h | ⟨o, h1, h2⟩
          · exact .inr (.inl h)
          · cases o with
            | error e => exact .inl ⟨e, hf _ h2⟩
            | ok v => exact (hd _ _ h2).imp id fun h2 => .inr ⟨v, h1, ih _ _ h2⟩
  | call x b r ihb ihr =>
    simp only [S.out]
    refine S.out_mono b ?_ (ihb _ _ h); constructor <;> dsimp only [K.out]
    · intro ρ' _; exact ihr _ _
    · intro ρ' _; exact id
    · intro ρ' v _; exact ihr _ _
    · intro ρ' v _; exact id
  | txn x b r ihb ihr =>
    simp only [S.out]
    rcases from_transaction hR h with h | ⟨done, fail, hd, hf, h⟩
    · exact .inl h
    · by_cases hc : ∃ e, Sees.from H D M (k.thr ρ e)
      · exact .inl hc
      · refine .inr (S.out_mono b ?_ (ihb _ _ h)); constructor <;> dsimp only [K.out]
        · intro ρ' _ h; exact ihr _ _ ((hd _ _ h).resolve_left hc)
        · intro ρ' _ h; exact not_from_stop h
        · intro ρ' v _ h; exact ihr _ _ ((hd _ _ h).resolve_left hc)
        · intro ρ' v _ h; exact hf _ h
  | ite c a b r iha ihb ihr =>
    simp only [S.out]
    refine (from_may hH h).imp id fun h => ?_
    cases hc : (c.eval Φ ρ).truthy with
    | true =>
      simp only [hc, ite_true] at h
      refine .inl ⟨rfl, S.out_mono a ?_ (iha _ _ h)⟩; constructor <;> dsimp only [K.out]
      · intro ρ' _; exact ihr _ _
      · intro ρ' _; exact id
      · intro ρ' v _; exact id
      · intro ρ' v _; exact id
    | false =>
      simp only [hc, Bool.false_eq_true, ite_false] at h
      refine .inr ⟨rfl, S.out_mono b ?_ (ihb _ _ h)⟩; constructor <;> dsimp only [K.out]
      · intro ρ' _; exact ihr _ _
      · intro ρ' _; exact id
      · intro ρ' v _; exact id
      · intro ρ' v _; exact id
  | attempt b x t r ihb ihh ihr =>
    simp only [S.out]
    refine S.out_mono b ?_ (ihb _ _ h); constructor <;> dsimp only [K.out]
    · intro ρ' _; exact ihr _ _
    · intro ρ' _; exact id
    · intro ρ' v _; exact id
    · intro ρ' v _ h
      refine S.out_mono t ?_ (ihh _ _ h); constructor <;> dsimp only [K.out]
      · intro ρ' _; exact ihr _ _
      · intro ρ' _; exact id
      · intro ρ' v _; exact id
      · intro ρ' v _; exact id
  | fin b f r ihb ihf ihr =>
    simp only [S.out]
    refine S.out_mono b ?_ (ihb _ _ h); constructor <;> dsimp only [K.out]
    · intro ρ' _ h
      refine S.out_mono f ?_ (ihf _ _ h); constructor <;> dsimp only [K.out]
      · intro ρ' _; exact ihr _ _
      · intro ρ' _; exact id
      · intro ρ' v _; exact id
      · intro ρ' v _; exact id
    · intro ρ' _ h; exact ihf _ _ h
    · intro ρ' v _ h; exact ihf _ _ h
    · intro ρ' v _ h; exact ihf _ _ h
  | each x e b r ihb ihr =>
    simp only [S.out]
    refine (from_may hH h).imp id fun h => ?_
    replace h : ∃ ρ₀ l, (∀ y, y ≠ x → y ∉ b.binds → ρ₀ y = ρ y) ∧ Sees.from H D M (runEach (fun ρ v k => b.run Φ N (ρ.set x v) k) { k with next := fun ρ => r.run Φ N ρ k } l ρ₀) := ⟨ρ, _, fun _ _ _ => rfl, h⟩
    obtain ⟨ρ₀, l, ha, h⟩ := h
    induction l generalizing ρ₀ with
    | cons key v rest _ ihl =>
      have keep : ∀ {ρ'}, b.keeps (ρ₀.set x v) ρ' → ∀ y, y ≠ x → y ∉ b.binds → ρ' y = ρ y := fun hk y h1 h2 => (hk y h2).trans ((Env.set_other _ _ _ _ (Ne.symm h1)).trans (ha y h1 h2))
      rcases out_cases (ihb _ _ h) with ⟨ρ', hk, h⟩ | ⟨ρ', hk, h⟩ | h
      · exact ihl ρ' (keep hk) h
      · exact .inl ⟨ρ', keep hk, ihr _ _ h⟩
      · exact .inr ⟨ρ₀, v, ha, h⟩
    | _ => exact .inl ⟨ρ₀, ha, ihr _ _ h⟩
  | loop c b r ihb ihr =>
    simp only [S.out]
    replace h : ∃ ρ₀ n, b.keeps ρ ρ₀ ∧ Sees.from H D M (runLoop (fun ρ => (c.eval Φ ρ).truthy) (fun ρ k => b.run Φ N ρ k) { k with next := fun ρ => r.run Φ N ρ k } n ρ₀) := ⟨ρ, N, S.keeps_refl, h⟩
    obtain ⟨ρ₀, n, ha, h⟩ := h
    induction n generalizing ρ₀ with
    | zero => exact absurd h not_from_stop
    | succ n ihn =>
      have keep : ∀ {ρ'}, b.keeps ρ₀ ρ' → b.keeps ρ ρ' := fun hk y hy => (hk y hy).trans (ha y hy)
      simp only [runLoop] at h; split at h
      · rcases out_cases (ihb _ _ h) with ⟨ρ', hk, h⟩ | ⟨ρ', hk, h⟩ | h
        · exact ihn ρ' (keep hk) h
        · exact .inl ⟨ρ', keep hk, ihr _ _ h⟩
        · exact .inr ⟨ρ₀, ha, h⟩
      · exact .inl ⟨ρ₀, ha, ihr _ _ h⟩
end

/-! ### Conditions as they are read -/
section
variable {Φ : Lib} {ρ : Env}
theorem truth_bool (b : Bool) : (V.bool b).truthy = b := by cases b <;> rfl
theorem truth_not (a : E) : (E.eval Φ ρ (.not a)).truthy = !(a.eval Φ ρ).truthy := truth_bool _
theorem truth_and (a b : E) : (E.eval Φ ρ (.and a b)).truthy = ((a.eval Φ ρ).truthy && (b.eval Φ ρ).truthy) := by
  simp only [E.eval]; cases h : (a.eval Φ ρ).truthy <;> simp [h]
theorem truth_or (a b : E) : (E.eval Φ ρ (.or a b)).truthy = ((a.eval Φ ρ).truthy || (b.eval Φ ρ).truthy) := by
  simp only [E.eval]; cases h : (a.eval Φ ρ).truthy <;> simp [h]
theorem truth_eq (a b : V) (h : (strictEq Φ a b).truthy = true) : a = b := by
  unfold strictEq at h; split at h
  · simp [V.truthy] at h
  · simp [V.truthy] at h
  · split at h
    · assumption
    · simp [V.truthy] at h
  · split at h
    · assumption
    · simp [V.truthy] at h
  · split at h
    · assumption
    · simp [V.truthy] at h
  · simpa [truth_bool] using h
end
/-- Reads a block's outcome: `simp` with the meaning of every construct, conditions before values. -/
macro "read" "[" d:Lean.Parser.Tactic.simpLemma,* "]" "at" h:ident : tactic =>
  `(tactic| simp [$d,*, S.out, ↓truth_not, ↓truth_and, ↓truth_or, truth_bool, E.eval, Env.set, V.field] at $h:ident)

/-- What must hold when a function returns `v` after the actions and answers `l`. -/
theorem returns {Φ : Lib} {N : Nat} {s : S} {ρ : Env} {l : List (Act × Answer)} {v : V} (h : Runs (s.main Φ N ρ) l (.ok v)) :
    s.out Φ (fun a r => (a, r) ∈ l) (fun _ => False) ρ ⟨fun _ => v = .undef, fun _ => v = .undef, fun _ x => v = x, fun _ _ => False⟩ := by
  have hs : ∀ {p l o}, Runs p l o → o = .ok v → Sees (fun _ => False) (fun x => x = v) p l := by
    intro p l o h; induction h with
    | done r => rintro rfl; exact .done v rfl
    | act a k r l o _ ih => exact fun ho => .act a k r l (ih ho)
  refine S.out_mono s ?_ (out_of_sees (N := N) id (fun _ => id) s ρ _ ⟨l, fun _ _ h => h, hs h rfl⟩)
  constructor <;> dsimp only [K.out]
  · rintro ρ' _ ⟨l, _, h⟩; cases h with | done _ h => exact h.symm
  · rintro ρ' _ ⟨l, _, h⟩; cases h with | done _ h => exact h.symm
  · rintro ρ' x _ ⟨l, _, h⟩; cases h with | done _ h => exact h.symm
  · rintro ρ' x _ ⟨l, _, h⟩; cases h
/-- What must hold when a program is about to do an action of `H`, after the actions and answers `l`. -/
theorem before_act {Φ : Lib} {N : Nat} {s : S} {ρ : Env} {l : List (Act × Answer)} {H : Act → Prop} (hH : ¬ H (.ext "fault" .nil)) (hR : ∀ c, ¬ H (.ctl c)) (h : Sees H (fun _ => False) (s.main Φ N ρ) l) :
    s.out Φ (fun a r => (a, r) ∈ l) H ρ ⟨fun _ => False, fun _ => False, fun _ _ => False, fun _ _ => False⟩ := by
  refine S.out_mono s ?_ (out_of_sees (N := N) hH hR s ρ _ ⟨l, fun _ _ h => h, h⟩)
  constructor <;> dsimp only [K.out]
  · rintro ρ' _ ⟨l, _, h⟩; cases h with | done _ h => exact h
  · rintro ρ' _ ⟨l, _, h⟩; cases h with | done _ h => exact h
  · rintro ρ' x _ ⟨l, _, h⟩; cases h with | done _ h => exact h
  · rintro ρ' x _ ⟨l, _, h⟩; cases h

/-! ### Only what leads to one kind of effect -/
/-- Whether the block may fall through. -/
def S.falls : S → Bool
  | .nil => true
  | .brk | .ret _ | .throw _ => false
  | .let_ _ _ r | .ext _ _ _ r | .sql _ _ _ _ r | .call _ _ r | .txn _ _ r | .each _ _ _ r | .loop _ _ r | .fin _ _ r => r.falls
  | .ite _ a b r | .attempt a _ b r => (a.falls || b.falls) && r.falls
def S.has (f : String) (s : S) : Bool := s.effects.contains f
def S.stop : S := .ret (.lit .undef)
/-- A block that neither has the effect nor lets anything after it run. -/
def S.dead (f : String) (s : S) : S := if s.has f || s.falls then s else .stop
/-- The block without the parts from which the effect `f` cannot follow, when nothing follows the block itself. -/
def S.slice (f : String) (s : S) : S := if s.has f then
    match s with
    | .let_ x e r => .let_ x e (r.slice f)
    | .ext x g a r => .ext x g a (r.slice f)
    | .sql x tx t as r => .sql x tx t as (r.slice f)
    | .call x b r => .call x b (r.slice f)
    | .ite c a b r => if r.has f then .ite c (a.dead f) (b.dead f) (r.slice f) else .ite c (a.slice f) (b.slice f) .stop
    | .attempt b x h r => if h.has f || r.has f then .attempt b x h r else b.slice f
    | s => s
  else .stop
section
variable {Φ : Lib} {f : String} {M : Act → Answer → Prop} {H : Act → Prop}
def nowhere : Out := ⟨fun _ => False, fun _ => False, fun _ _ => False, fun _ _ => False⟩
/-- A block without the effect does nothing here but go on to one of its ways out. -/
theorem out_quiet (hH : ∀ a, H a → ∃ v, a = .ext f v) (s : S) {ρ : Env} {k : Out} (hs : s.has f = false) (h : s.out Φ M H ρ k) :
    (s.falls = true ∧ ∃ ρ', k.next ρ') ∨ (∃ ρ', k.brk ρ') ∨ (∃ ρ' v, k.ret ρ' v) ∨ ∃ ρ' v, k.thr ρ' v := by
  have app : ∀ {a b : List String}, (a ++ b).contains f = false → a.contains f = false ∧ b.contains f = false := by
    intro a b h; simpa [not_or] using h
  induction s generalizing ρ k with
  | nil => exact .inl ⟨rfl, _, h⟩
  | brk => exact .inr (.inl ⟨_, h⟩)
  | ret e => exact .inr (.inr (h.elim (fun h => .inr ⟨_, h⟩) fun h => .inl ⟨_, _, h⟩))
  | throw e => exact .inr (.inr (.inr (h.elim (fun h => ⟨_, h⟩) fun h => ⟨_, _, h⟩)))
  | let_ x e r ih => exact h.elim (fun h => .inr (.inr (.inr ⟨_, h⟩))) (ih hs)
  | ext x g a r ih =>
    have hs : f ≠ g ∧ r.has f = false := by simpa only [S.has, S.effects, List.contains_cons, Bool.or_eq_false_iff, beq_eq_false_iff_ne] using hs
    rcases h with h | h | ⟨v, _, h⟩
    · exact .inr (.inr (.inr ⟨_, h⟩))
    · obtain ⟨v, h⟩ := hH _ h; cases h; exact absurd rfl hs.1
    · exact ih hs.2 h
  | sql x tx t as r ih =>
    rcases h with h | h | ⟨v, _, h⟩
    · exact .inr (.inr (.inr ⟨_, h⟩))
    · obtain ⟨v, h⟩ := hH _ h; cases h
    · exact ih hs h
  | call x b r ihb ihr =>
    obtain ⟨h1, h2⟩ := app hs
    rcases ihb h1 h with ⟨_, ρ', h⟩ | h | ⟨ρ', v, h⟩ | h
    · exact ihr h2 h
    · exact .inr (.inl h)
    · exact ihr h2 h
    · exact .inr (.inr (.inr h))
  | txn x b r ihb ihr =>
    obtain ⟨h1, h2⟩ := app hs
    rcases h with h | h
    · exact .inr (.inr (.inr ⟨_, h⟩))
    rcases ihb h1 h with ⟨_, ρ', h⟩ | ⟨_, h⟩ | ⟨ρ', v, h⟩ | ⟨_, h⟩
    · exact ihr h2 h
    · exact h.elim
    · exact ihr h2 h
    · exact .inr (.inr (.inr ⟨_, h⟩))
  | ite c a b r iha ihb ihr =>
    obtain ⟨h0, h2⟩ := app hs
    obtain ⟨h0, h1⟩ := app h0
    rcases h with h | ⟨_, h⟩ | ⟨_, h⟩
    · exact .inr (.inr (.inr ⟨_, h⟩))
    · rcases iha h0 h with ⟨h3, ρ', h⟩ | h | h | h
      · exact (ihr h2 h).imp (fun h => ⟨by simp [S.falls, h3, h.1], h.2⟩) id
      · exact .inr (.inl h)
      · exact .inr (.inr (.inl h))
      · exact .inr (.inr (.inr h))
    · rcases ihb h1 h with ⟨h3, ρ', h⟩ | h | h | h
      · exact (ihr h2 h).imp (fun h => ⟨by simp [S.falls, h3, h.1], h.2⟩) id
      · exact .inr (.inl h)
      · exact .inr (.inr (.inl h))
      · exact .inr (.inr (.inr h))
  | each x e b r ihb ihr =>
    obtain ⟨h1, h2⟩ := app hs
    rcases h with h | ⟨_, _, h⟩ | ⟨_, _, _, h⟩
    · exact .inr (.inr (.inr ⟨_, h⟩))
    · exact ihr h2 h
    · rcases ihb h1 h with ⟨_, _, h⟩ | ⟨_, h⟩ | h
      · exact h.elim
      · exact h.elim
      · exact .inr (.inr h)
  | loop c b r ihb ihr =>
    obtain ⟨h1, h2⟩ := app hs
    rcases h with ⟨_, _, h⟩ | ⟨_, _, h⟩
    · exact ihr h2 h
    · rcases ihb h1 h with ⟨_, _, h⟩ | ⟨_, h⟩ | h
      · exact h.elim
      · exact h.elim
      · exact .inr (.inr h)
  | attempt a x b r iha ihb ihr =>
    obtain ⟨h0, h2⟩ := app hs
    obtain ⟨h0, h1⟩ := app h0
    rcases iha h0 h with ⟨h3, ρ', h⟩ | h | h | ⟨ρ', e, h⟩
    · exact (ihr h2 h).imp (fun h => ⟨by simp [S.falls, h3, h.1], h.2⟩) id
    · exact .inr (.inl h)
    · exact .inr (.inr (.inl h))
    · rcases ihb h1 h with ⟨h3, ρ', h⟩ | h | h | h
      · exact (ihr h2 h).imp (fun h => ⟨by simp [S.falls, h3, h.1], h.2⟩) id
      · exact .inr (.inl h)
      · exact .inr (.inr (.inl h))
      · exact .inr (.inr (.inr h))
  | fin a b r iha ihb ihr =>
    obtain ⟨h0, h2⟩ := app hs
    obtain ⟨h0, h1⟩ := app h0
    rcases iha h0 h with ⟨_, ρ', h⟩ | ⟨ρ', h⟩ | ⟨ρ', v, h⟩ | ⟨ρ', v, h⟩ <;> rcases ihb h1 h with ⟨_, ρ', h⟩ | h | h | h
    · exact ihr h2 h
    · exact .inr (.inl h)
    · exact .inr (.inr (.inl h))
    · exact .inr (.inr (.inr h))
    · exact .inr (.inl ⟨_, h⟩)
    · exact .inr (.inl h)
    · exact .inr (.inr (.inl h))
    · exact .inr (.inr (.inr h))
    · exact .inr (.inr (.inl ⟨_, _, h⟩))
    · exact .inr (.inl h)
    · exact .inr (.inr (.inl h))
    · exact .inr (.inr (.inr h))
    · exact .inr (.inr (.inr ⟨_, _, h⟩))
    · exact .inr (.inl h)
    · exact .inr (.inr (.inl h))
    · exact .inr (.inr (.inr h))
theorem quiet_nowhere (hH : ∀ a, H a → ∃ v, a = .ext f v) {s : S} {ρ : Env} (hs : s.has f = false) : ¬ s.out Φ M H ρ nowhere := by
  intro h; rcases out_quiet hH s hs h with ⟨_, _, h⟩ | ⟨_, h⟩ | ⟨_, _, h⟩ | ⟨_, _, h⟩ <;> exact h
theorem out_dead (hH : ∀ a, H a → ∃ v, a = .ext f v) {s : S} {ρ : Env} {next : Env → Prop} (h : s.out Φ M H ρ { nowhere with next := next }) : (s.dead f).out Φ M H ρ { nowhere with next := next } := by
  unfold S.dead; split
  · exact h
  · next hs =>
    simp only [Bool.or_eq_true, not_or, Bool.not_eq_true] at hs
    rcases out_quiet hH s hs.1 h with ⟨h, _⟩ | ⟨_, h⟩ | ⟨_, _, h⟩ | ⟨_, _, h⟩
    · rw [hs.2] at h; cases h
    all_goals exact h.elim
/-- Whatever leads to the effect in a whole program leads to it in its slice. -/
theorem out_slice (hH : ∀ a, H a → ∃ v, a = .ext f v) (s : S) {ρ : Env} (h : s.out Φ M H ρ nowhere) : (s.slice f).out Φ M H ρ nowhere := by
  cases hs : s.has f with
  | false => exact absurd h (quiet_nowhere hH hs)
  | true =>
  -- After the last such effect nothing that follows matters.
  have rest : ∀ {r : S}, r.has f = false → (fun ρ => r.out Φ M H ρ nowhere) = fun _ => False := fun hr => funext fun ρ => propext ⟨quiet_nowhere hH hr, False.elim⟩
  induction s generalizing ρ with
  | let_ x e r ih =>
    unfold S.slice; simp only [hs, ite_true]
    exact h.imp id fun h => ih h hs
  | ext x g a r ih =>
    unfold S.slice; simp only [hs, ite_true]
    refine h.imp id (Or.imp id fun ⟨v, h1, h2⟩ => ⟨v, h1, ?_⟩)
    cases hr : r.has f with
    | false => exact absurd h2 (quiet_nowhere hH hr)
    | true => exact ih h2 hr
  | sql x tx t as r ih =>
    unfold S.slice; simp only [hs, ite_true]
    exact h.imp id (Or.imp id fun ⟨v, h1, h2⟩ => ⟨v, h1, ih h2 hs⟩)
  | call x b r ihb ihr =>
    unfold S.slice; simp only [hs, ite_true]
    refine S.out_mono b ?_ h
    constructor <;> dsimp only
    · intro ρ' _ h
      cases hr : r.has f with
      | false => exact absurd h (quiet_nowhere hH hr)
      | true => exact ihr h hr
    · exact fun _ _ => id
    · intro ρ' v _ h
      cases hr : r.has f with
      | false => exact absurd h (quiet_nowhere hH hr)
      | true => exact ihr h hr
    · exact fun _ _ _ => id
  | ite c a b r iha ihb ihr =>
    unfold S.slice; simp only [hs, ite_true]
    cases hr : r.has f with
    | true =>
      simp only [ite_true]
      have step : ∀ (s : S) ρ, s.out Φ M H ρ { nowhere with next := fun ρ => r.out Φ M H ρ nowhere } → (s.dead f).out Φ M H ρ { nowhere with next := fun ρ => (r.slice f).out Φ M H ρ nowhere } := fun s ρ h =>
        out_dead hH (S.out_mono (j := { nowhere with next := fun ρ => r.out Φ M H ρ nowhere }) s ⟨fun ρ' _ h => ihr h hr, fun _ _ => id, fun _ _ _ => id, fun _ _ _ => id⟩ h)
      exact h.imp id (Or.imp (And.imp id (step a _)) (And.imp id (step b _)))
    | false =>
      simp only [Bool.false_eq_true, ite_false]
      have step : ∀ (s : S), (∀ {ρ}, s.out Φ M H ρ nowhere → s.has f = true → (s.slice f).out Φ M H ρ nowhere) → ∀ ρ, s.out Φ M H ρ { nowhere with next := fun ρ => r.out Φ M H ρ nowhere } → (s.slice f).out Φ M H ρ { nowhere with next := fun ρ => S.stop.out Φ M H ρ nowhere } := by
        intro s ih ρ h
        rw [rest hr] at h
        cases hs : s.has f with
        | false => exact absurd h (quiet_nowhere hH hs)
        | true => exact S.out_mono (j := nowhere) _ ⟨fun _ _ h => False.elim h, fun _ _ => id, fun _ _ _ => id, fun _ _ _ => id⟩ (ih h hs)
      exact h.imp id (Or.imp (And.imp id (step a iha _)) (And.imp id (step b ihb _)))
  | attempt b x t r ihb ihh ihr =>
    unfold S.slice; simp only [hs, ite_true]
    split
    · exact h
    · next hn =>
      simp only [Bool.or_eq_true, not_or, Bool.not_eq_true] at hn
      have e : S.out Φ M H (.attempt b x t r) ρ nowhere = b.out Φ M H ρ nowhere := by
        show S.out Φ M H b ρ { nowhere with next := fun ρ => r.out Φ M H ρ nowhere, thr := fun ρ e => t.out Φ M H (ρ.set x e) { nowhere with next := fun ρ => r.out Φ M H ρ nowhere } } = _
        rw [rest hn.2]
        have : (fun ρ e => t.out Φ M H (Env.set ρ x e) { nowhere with next := fun _ => False }) = fun _ _ => False :=
          funext fun ρ => funext fun e => propext ⟨quiet_nowhere hH hn.1, False.elim⟩
        rw [this]; rfl
      rw [e] at h
      refine ihb h ?_
      cases hb : b.has f with
      | true => rfl
      | false => exact absurd h (quiet_nowhere hH hb)
  | _ => unfold S.slice; simp only [hs, ite_true]; exact h
end
/-- `before_act` for a call of `f`, on the slice of the program. -/
theorem before_call {Φ : Lib} {N : Nat} {f : String} {s : S} {ρ : Env} {l : List (Act × Answer)} {a : V} (hf : f ≠ "fault") (h : Sees (· = .ext f a) (fun _ => False) (s.main Φ N ρ) l) :
    (s.slice f).out Φ (fun a r => (a, r) ∈ l) (· = .ext f a) ρ nowhere :=
  out_slice (by rintro _ rfl; exact ⟨a, rfl⟩) s (before_act (fun h => hf (by cases h; rfl)) (by simp) h)
end Platform
