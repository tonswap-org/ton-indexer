import Source
import Devices
/-! The programs of the service: every route of server.ts behind `authenticated`, and anything else that sends only the
statements of the other methods, such as a worker. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source

/-- A route as it runs: `authenticated(request, write)` first, unless it is public, then its body. -/
def Route.main (r : Route) : S := match r.auth with
  | .none => r.body
  | .read => .let_ "write" (.lit (.bool false)) (.call "session" authenticated r.body)
  | .write => .let_ "write" (.lit (.bool true)) (.call "session" authenticated r.body)
/-- Methods whose statements are read as part of the routes that call them. The gate checks that nothing else does. -/
def sessionMethods : List String := ["createSession", "logout", "saveSubscription"]
def others : List Stmt := (statements.filter fun p => !sessionMethods.contains p.method).map (·.stmt)
/-- A program that sends nothing but these statements, in any order, with any parameters, in any transactions. -/
def Sends (l : List Stmt) (p : Proc) : Prop := Follows ⟨Unit, fun _ a => match a with | .sql s _ => s ∈ l | _ => True, fun _ _ _ => ()⟩ () p
/-- What may start at any moment: a request to any route that reaches the database, with any contents and settings, or any
program of the other statements. -/
inductive Start (Φ : Lib) : Proc → Prop
  | request (r : Route) (N : Nat) (ρ : Env) : r ∈ routes → r.database = true → Start Φ (r.main.main Φ N ρ)
  | other (p : Proc) : Sends others p → Start Φ p

theorem sends_follows {l : List Stmt} {M : Machine} {B : M.Q → Prop} (h1 : ∀ q a r, B q → (∀ s ps, a = .sql s ps → s ∈ l) → M.ok q a ∧ B (M.next q a r))
    {p : Proc} (h : Sends l p) (q : M.Q) (hq : B q) : Follows M q p := by
  induction p generalizing q with
  | stop => trivial
  | done => trivial
  | act a k ih =>
    obtain ⟨h2, h3⟩ := h
    have ha : ∀ s ps, a = .sql s ps → s ∈ l := by rintro s ps rfl; exact h2
    exact ⟨(h1 q a (.ok .undef) hq ha).1, fun r => ih r (h3 r) _ (h1 q a r hq ha).2⟩

/-- Every way out of a whole request is its end. -/
def ends : K := { next := fun _ => .done (.ok .undef), brk := fun _ => .done (.ok .undef), ret := fun _ v => .done (.ok v), thr := fun _ e => .done (.error e) }
theorem ends_exits {M X E y v} : Exits M X E y v ends := ⟨fun _ _ _ _ => trivial, fun _ _ _ _ => trivial, fun _ _ _ _ _ => trivial, fun _ _ _ _ _ => trivial⟩
/-- A protected route: the check of the session, then the body with its result. -/
theorem follows_route {M : Machine} {Φ : Lib} {A B E : M.Q → Prop} (N : Nat) (r : Route) (ho : Outside M A B E) (q : M.Q) (hq : A q) (ρ : Env)
    (ha : r.auth ≠ .none → Fits M Φ A B E "" (ρ "") authenticated)
    (hb : ∀ ρ q, A q → Follows M q (r.body.run Φ N ρ ends)) : Follows M q (r.main.main Φ N ρ) := by
  cases h : r.auth with
  | none => simp only [Route.main, h]; exact hb ρ q hq
  | _ =>
    have ha := ha (by simp [h])
    simp only [Route.main, h]
    have h1 : ∀ ρ', ρ' "" = ρ "" → ∀ q, A q → Follows M q ((S.call "session" authenticated r.body).run Φ N ρ' ends) := by
      intro ρ' hy q hq
      show Follows M q (authenticated.run Φ N ρ' _)
      refine follows_run N authenticated ha (fun _ => ho) (.inl ⟨rfl, rfl⟩) ρ' _ hy ?_ q hq
      exact ⟨fun ρ q _ hq => hb _ q hq, fun _ _ _ _ => trivial, fun ρ a q _ hq => hb _ q hq, fun _ _ _ _ _ => trivial⟩
    have he := ha.effect "fault" (.inl rfl) .nil q (ha.sub q hq)
    refine ⟨he.1, fun o => ?_⟩
    cases o with
    | error e => trivial
    | ok _ => exact h1 _ (by simp [Env.set]) _ ((he.2 _).2 hq)

/-! ### Every program keeps to the device protocol -/
namespace Devices
def calm (s : Stmt) : Bool := plain s && s.keepsKeys schema
/-- The states of a transaction that only sends plain statements. -/
def early : St → Prop := fun q => q = .idle ∨ q = .fresh
theorem next_plain {Φ : Lib} {sch s ps r} {q : St} (h : plain s = true) (hs : locks s = false) (hq : early q) : (machine Φ sch).next q (.sql s ps) r = .idle := by
  cases r <;> rcases hq with rfl | rfl <;> simp [machine, h, hs]
theorem outside {Φ : Lib} {E} (hE : ∀ q, E q → True) : Outside (machine Φ schema) (· = .idle) early E := by
  refine ⟨fun q hq => ⟨trivial, fun r => ?_⟩, fun q hq => ⟨?_, fun r => ?_⟩, fun q hq => ⟨trivial, fun r => ?_⟩⟩
  · cases r
    · exact hq
    · exact .inr rfl
  · rintro x rfl; rcases hq with h | h <;> cases h
  · cases r <;> rfl
  · cases r <;> rfl
theorem fits {Φ : Lib} {s : S} {y v} (h : s.sqls.all (fun p => calm p.1 && !locks p.1) = true) (hy : y ∉ s.binds) : Fits (machine Φ schema) Φ (· = .idle) early (· = .idle) y v s := by
  refine ⟨fun f _ a q hq => ⟨trivial, fun r => ⟨hq, id⟩⟩, fun p hp ρ _ q hq => ?_, hy, fun _ q h => .inl h, fun q h => .inl h⟩
  have h1 := List.all_eq_true.mp h p hp
  simp only [Bool.and_eq_true, Bool.not_eq_true', calm] at h1
  refine ⟨⟨h1.1.2, .inl h1.1.1⟩, fun r => ?_, fun e => ?_⟩ <;> rw [next_plain h1.1.1 h1.2 hq]
  · exact ⟨.inl rfl, fun _ => rfl⟩
  · exact ⟨rfl, fun _ => rfl⟩
/-- Leaving: a route that only sends plain statements. -/
theorem body_plain {Φ : Lib} {N : Nat} {s : S} (h : s.sqls.all (fun p => calm p.1 && !locks p.1) = true) (hy : "" ∉ s.binds) (ρ : Env) (q : St) (hq : q = .idle) :
    Follows (machine Φ schema) q (s.run Φ N ρ ends) :=
  follows_run N s (fits h hy) (fun _ => outside fun _ _ => trivial) (.inl ⟨rfl, rfl⟩) ρ ends rfl ends_exits q hq

/-- `logout`: one transaction that revokes the session `e` and then retires its devices. -/
theorem logout_follows {Φ : Lib} {N : Nat} {x q₁ q₂ : String} {s₁ s₂ : Stmt} {e : E} {r : S} {ρ : Env} {k : K}
    (h1 : revokes s₁ = true) (h1' : plain s₁ = false) (h1k : s₁.keepsKeys schema = true) (h2 : retires s₂ = true) (h2k : s₂.keepsKeys schema = true)
    (he : ∀ ρ v, e.eval Φ (Env.set ρ q₁ v) = e.eval Φ ρ)
    (hr : ∀ ρ, Follows (machine Φ schema) .idle (r.run Φ N ρ k)) (ht : ∀ ρ v, Follows (machine Φ schema) .idle (k.thr ρ v)) :
    Follows (machine Φ schema) .idle ((S.txn x (.sql q₁ true s₁ [e] (.sql q₂ true s₂ [e] .nil)) r).run Φ N ρ k) := by
  have rb : ∀ q v, Follows (machine Φ schema) q (.act (.ctl .rollback) fun _ => k.thr ρ v) := fun q v => ⟨trivial, fun o => by cases o <;> exact ht ρ v⟩
  refine ⟨trivial, fun o => ?_⟩
  cases o with
  | error v => exact rb _ v
  | ok _ =>
    refine ⟨trivial, fun o => ?_⟩
    cases o with
    | error v => exact rb _ v
    | ok _ =>
      refine ⟨⟨h1k, .inr h1⟩, fun o => ?_⟩
      cases o with
      | error v => exact rb _ v
      | ok a =>
        have hs : locks s₁ = false := by cases s₁ <;> simp_all [locks, revokes]
        have : (machine Φ schema).next .fresh (.sql s₁ ([e].map (·.eval Φ ρ))) (.ok a) = .revoked (e.eval Φ ρ) := by simp [machine, hs, h1', arg]
        show Follows (machine Φ schema) ((machine Φ schema).next .fresh _ _) _
        rw [this]
        refine ⟨trivial, fun o => ?_⟩
        cases o with
        | error v => exact rb _ v
        | ok _ =>
          refine ⟨⟨h2k, .inr ⟨h2, by simp [arg, he]⟩⟩, fun o => ?_⟩
          cases o with
          | error v => exact rb _ v
          | ok b =>
            have : (machine Φ schema).next (.revoked (e.eval Φ ρ)) (.sql s₂ ([e].map (·.eval Φ (ρ.set q₁ a)))) (.ok b) = .retired (e.eval Φ ρ) := by simp [machine, h2, arg, he]
            show Follows (machine Φ schema) ((machine Φ schema).next (.revoked (e.eval Φ ρ)) (.sql s₂ ([e].map (·.eval Φ (ρ.set q₁ a)))) (.ok b)) _
            rw [this]
            refine ⟨fun x h => (by cases h), fun o => ?_⟩
            cases o with
            | error v => exact rb _ v
            | ok _ => exact hr _

/-- A registration: the lock of the live session first, a stop when it finds none, then plain statements and the insert
for that session, wallet and network. -/
theorem register_follows {Φ : Lib} {N : Nat} {x q₁ y : String} {s₁ : Stmt} {e₀ e₁ e₂ err : E} {tail r : S} {ρ : Env} {k : K}
    (h1 : locks s₁ = true) (h1p : calm s₁ = true) (hq : q₁ ≠ y) (he : ∀ e ∈ [e₀, e₁, e₂], ∀ ρ ρ' : Env, ρ y = ρ' y → e.eval Φ ρ = e.eval Φ ρ')
    (hflat : tail.flat = true) (hcatch : tail.catches = false) (hvar : y ∉ tail.binds)
    (htail : ∀ p ∈ tail.sqls, p.1.keepsKeys schema = true ∧ (plain p.1 = true ∨ registers p.1 = true ∧ p.2[3]? = some e₀ ∧ p.2[1]? = some e₁ ∧ p.2[2]? = some e₂))
    (hr : ∀ ρ, Follows (machine Φ schema) .idle (r.run Φ N ρ k)) (ht : ∀ ρ v, Follows (machine Φ schema) .idle (k.thr ρ v)) :
    Follows (machine Φ schema) .idle ((S.txn x (.sql q₁ true s₁ [e₀, e₁, e₂] (.ite (.not (.fld (.fld (.v q₁) "rows") "length")) (.throw err) .nil tail)) r).run Φ N ρ k) := by
  have rb : ∀ q v, Follows (machine Φ schema) q (.act (.ctl .rollback) fun _ => k.thr ρ v) := fun q v => ⟨trivial, fun o => by cases o <;> exact ht ρ v⟩
  have cm : ∀ q, (∀ x, q ≠ .revoked x) → ∀ ρ' : Env, Follows (machine Φ schema) q (.act (.ctl .commit) fun | .ok _ => r.run Φ N ρ' k | .error e => .act (.ctl .rollback) fun _ => k.thr ρ e) := by
    intro q hq ρ'
    refine ⟨hq, fun o => ?_⟩
    cases o with
    | error v => exact rb _ v
    | ok _ => exact hr _
  refine ⟨trivial, fun o => ?_⟩
  cases o with
  | error v => exact rb _ v
  | ok _ =>
    refine ⟨trivial, fun o => ?_⟩
    cases o with
    | error v => exact rb _ v
    | ok _ =>
      simp only [calm, Bool.and_eq_true] at h1p
      refine ⟨⟨h1p.2, .inl h1p.1⟩, fun o => ?_⟩
      cases o with
      | error v => exact rb _ v
      | ok a =>
        have hn : (machine Φ schema).next .fresh (.sql s₁ ([e₀, e₁, e₂].map (·.eval Φ ρ))) (.ok a) = if (count Φ a).truthy then .held (e₀.eval Φ ρ) (e₁.eval Φ ρ) (e₂.eval Φ ρ) else .idle := by simp [machine, h1, arg]
        show Follows (machine Φ schema) ((machine Φ schema).next .fresh _ _) _
        rw [hn]
        refine ⟨trivial, fun o => ?_⟩
        cases o with
        | error v => exact rb _ v
        | ok _ =>
          have hc : (E.not (.fld (.fld (.v q₁) "rows") "length")).eval Φ (ρ.set q₁ a) = .bool (!(count Φ a).truthy) := by simp [E.eval, count]
          show Follows (machine Φ schema) (if (count Φ a).truthy then (St.held (e₀.eval Φ ρ) (e₁.eval Φ ρ) (e₂.eval Φ ρ) : St) else St.idle : St)
            (if ((E.not (.fld (.fld (.v q₁) "rows") "length")).eval Φ (ρ.set q₁ a)).truthy = true then (S.throw err).run Φ N (ρ.set q₁ a) _ else S.nil.run Φ N (ρ.set q₁ a) _)
          rw [hc]
          cases hl : (count Φ a).truthy with
          | false => exact ⟨trivial, fun o => by cases o <;> exact rb _ _⟩
          | true =>
            simp only [ite_true, Bool.not_true, V.truthy, Bool.false_eq_true, ite_false]
            show Follows (machine Φ schema) _ (tail.run Φ N (ρ.set q₁ a) _)
            have hy : (ρ.set q₁ a) y = ρ y := Env.set_other _ _ _ _ hq
            refine follows_run (M := machine Φ schema) (A := fun _ => False) (B := fun q => q = St.held (e₀.eval Φ ρ) (e₁.eval Φ ρ) (e₂.eval Φ ρ)) (E := fun q => q = St.idle) (y := y) (v := ρ y) N tail ?_ (by simp [hflat]) (.inr ⟨rfl, rfl⟩) _ _ hy ?_ _ rfl
            · refine ⟨fun f _ b q hq => ⟨trivial, fun r => ⟨hq, False.elim⟩⟩, fun p hp ρ' hy' q hq => ?_, hvar, fun h => by simp [hcatch] at h, fun _ => False.elim⟩
              subst hq
              obtain ⟨h2, h3⟩ := htail p hp
              refine ⟨⟨h2, h3.imp id fun h => ⟨h.1, ?_, ?_, ?_⟩⟩, fun _ => ⟨rfl, False.elim⟩, fun _ => ⟨rfl, False.elim⟩⟩
              · simp [arg, h.2.1, he e₀ (by simp) ρ' ρ hy']
              · simp [arg, h.2.2.1, he e₁ (by simp) ρ' ρ hy']
              · simp [arg, h.2.2.2, he e₂ (by simp) ρ' ρ hy']
            · exact ⟨fun ρ' q _ hq => cm q (by rintro x rfl; cases hq) _, fun _ _ _ _ => trivial, fun ρ' b q _ hq => cm q (by rintro x rfl; cases hq) _, fun ρ' e q _ _ => rb q e⟩

/-- A block that keeps to the protocol between transactions, whatever surrounds it. -/
def Open (Φ : Lib) (k : K) : Prop := ∀ v, Exits (machine Φ schema) (· = .idle) (· = .idle) "" v k
def Good (Φ : Lib) (N : Nat) (s : S) : Prop := ∀ ρ k, Open Φ k → Follows (machine Φ schema) .idle (s.run Φ N ρ k)
theorem Open.next {Φ k} (h : Open Φ k) (ρ) : Follows (machine Φ schema) .idle (k.next ρ) := (h _).next ρ _ rfl rfl
theorem Open.ret {Φ k} (h : Open Φ k) (ρ v) : Follows (machine Φ schema) .idle (k.ret ρ v) := (h _).ret ρ v _ rfl rfl
theorem Open.thr {Φ k} (h : Open Φ k) (ρ e) : Follows (machine Φ schema) .idle (k.thr ρ e) := (h _).thr ρ e _ rfl (.inl rfl)
theorem Good.plain {Φ N} {s : S} (h : s.sqls.all (fun p => calm p.1 && !locks p.1) = true) (hy : "" ∉ s.binds) : Good Φ N s :=
  fun ρ k hk => follows_run N s (fits h hy) (fun _ => outside fun _ _ => trivial) (.inl ⟨rfl, rfl⟩) ρ k rfl (hk _) .idle rfl
theorem good_may {Φ : Lib} {ρ : Env} {k : K} {p : Proc} (hk : Open Φ k) (h : Follows (machine Φ schema) .idle p) : Follows (machine Φ schema) .idle (may ρ k p) :=
  ⟨trivial, fun o => by cases o with | error e => exact hk.thr _ _ | ok _ => exact h⟩
theorem Good.let_ {Φ N x e r} (h : Good Φ N r) : Good Φ N (.let_ x e r) := fun ρ k hk => good_may hk (h _ k hk)
theorem Good.ext {Φ N x f a r} (h : Good Φ N r) : Good Φ N (.ext x f a r) := fun ρ k hk =>
  good_may hk ⟨trivial, fun o => by cases o with | error e => exact hk.thr _ _ | ok v => exact h _ k hk⟩
theorem Good.ite {Φ N c a b r} (ha : Good Φ N a) (hb : Good Φ N b) (h : Good Φ N r) : Good Φ N (.ite c a b r) := fun ρ k hk => by
  have hk' : Open Φ { k with next := fun ρ => r.run Φ N ρ k } := fun v => ⟨fun ρ' q _ hq => hq ▸ h ρ' k hk, (hk v).brk, (hk v).ret, (hk v).thr⟩
  refine good_may hk ?_
  split
  · exact ha ρ _ hk'
  · exact hb ρ _ hk'
theorem Good.call {Φ N x b r} (hb : Good Φ N b) (h : Good Φ N r) : Good Φ N (.call x b r) := fun ρ k hk =>
  hb ρ _ fun v => ⟨fun ρ' q _ hq => hq ▸ h _ k hk, (hk v).brk, fun ρ' v q _ hq => hq ▸ h _ k hk, (hk v).thr⟩

/-- Every request and every other program keeps to the protocol. -/
theorem all_follow (Φ : Lib) (p : Proc) (h : Start Φ p) : Follows (machine Φ schema) .idle p := by
  cases h with
  | other p h =>
    refine sends_follows (B := early) (fun q a r hq ha => ?_) h _ (.inl rfl)
    have out := outside (Φ := Φ) (E := (· = .idle)) fun _ _ => trivial
    cases a with
    | ext f a => exact ⟨trivial, hq⟩
    | ctl c => cases c with
      | begin => exact ⟨(out.begin q hq).1, (out.begin q hq).2 r⟩
      | commit => exact ⟨(out.commit q hq).1, .inl ((out.commit q hq).2 r)⟩
      | rollback => exact ⟨(out.rollback q (.inl hq)).1, .inl ((out.rollback q (.inl hq)).2 r)⟩
    | sql s ps =>
      have h1 : others.all (fun s => calm s && !locks s) = true := by decide +kernel
      have h1 := List.all_eq_true.mp h1 s (ha s ps rfl)
      simp only [Bool.and_eq_true, Bool.not_eq_true', calm] at h1
      exact ⟨⟨h1.1.2, .inl h1.1.1⟩, .inl (next_plain h1.1.1 h1.2 hq)⟩
  | request r N ρ hr hd =>
    have ha : r.auth ≠ .none → Fits (machine Φ schema) Φ (· = .idle) early (· = .idle) "" (ρ "") authenticated := fun _ => fits (by decide +kernel) (by decide +kernel)
    refine follows_route N r (outside fun _ _ => trivial) .idle rfl ρ ha fun ρ q hq => ?_
    -- Every route sends plain statements only, but for two.
    have h1 : ∀ r ∈ routes, r.database = true → (r.body.sqls.all (fun p => calm p.1 && !locks p.1) = true ∧ "" ∉ r.body.binds) ∨
        r.body = «POST /v1/auth/logout» ∨ r.body = «POST /v1/push/subscriptions» := by decide +kernel
    have hlogout : Good Φ N «POST /v1/auth/logout» := by
      refine .call (fun ρ k hk => logout_follows (by decide +kernel) (by decide +kernel) (by decide +kernel) (by decide +kernel) (by decide +kernel) ?_ (fun ρ => hk.next ρ) fun ρ v => hk.thr ρ v)
        (.plain (by decide +kernel) (by decide +kernel))
      intro ρ v; simp [E.eval, Env.set]
    have hregister : Good Φ N «POST /v1/push/subscriptions» := by
      refine .ite (.plain (by decide +kernel) (by decide +kernel)) (.plain (by decide +kernel) (by decide +kernel)) (.ext (.let_ (.let_ (.ext (.ext (.call (fun ρ k hk => ?_)
        (.plain (by decide +kernel) (by decide +kernel))))))))
      refine register_follows (y := "session") (by decide +kernel) (by decide +kernel) (by decide +kernel) ?_ (by decide +kernel) (by decide +kernel) (by decide +kernel) ?_
        (fun ρ => Good.plain (by decide +kernel) (by decide +kernel) ρ k hk) fun ρ v => hk.thr ρ v
      · intro e he ρ ρ' h; simp at he; rcases he with rfl | rfl | rfl <;> simp [E.eval, h]
      · decide +kernel
    rcases h1 r hr hd with h | h | h
    · exact hq ▸ Good.plain h.1 h.2 ρ _ fun _ => ends_exits
    · exact hq ▸ h ▸ hlogout ρ _ fun _ => ends_exits
    · exact hq ▸ h ▸ hregister ρ _ fun _ => ends_exits

end Devices

/-- A state the service can reach: any number of requests to any routes and of other programs, interleaved at every
statement, with statements that fail, connections that break and COMMIT answers that get lost. -/
def Reached (Φ : Lib) (w : World) : Prop := Reach Φ schema (Start Φ) (fun _ _ _ => True) w
theorem devices_hold {Φ : Lib} {w : World} (h : Reached Φ w) : Base schema w ∧ Devices.G w.db :=
  have := (Devices.protocol Φ schema (by decide +kernel)).holds (Devices.all_follow Φ) h
  ⟨this.1, this.2.1⟩

/-- After a logout has committed, no active device refers to its session, in every state that can follow. -/
theorem no_device_of_a_revoked_session {Φ : Lib} {w : World} (h : Reached Φ w) {i j : Nat} {a b : Slot} {device session : V}
    (hd : (w.db.tabs "platform_subscriptions")[i]? = some a) (hs : (w.db.tabs "platform_sessions")[j]? = some b) (hd' : a.com = some device) (hs' : b.com = some session)
    (hr : session.col "revoked_at" ≠ .null) (hi : device.col "session_id" = session.col "id") : device.col "active" ≠ .bool true :=
  fun ha => hr ((devices_hold h).2.clean i j a b device session hd hs hd' hs' ⟨ha, hi⟩)
/-- A transaction that made a device active on a session held the lock of that session at its commit, and the session was
not revoked and belonged to the wallet and network of the device. -/
theorem registered_to_its_wallet {Φ : Lib} {w : World} (h : Reached Φ w) {i t : Nat} {T : Tabs} (hl : .commit i t T ∈ w.db.log) : Devices.Registered t T :=
  (devices_hold h).2.log i t T hl
/-- One endpoint is one row, so an active device belongs to exactly one wallet. -/
theorem one_wallet_per_endpoint {Φ : Lib} {w : World} (h : Reached Φ w) {i j : Nat} {a b : Slot} {x y : V}
    (ha : (w.db.tabs "platform_subscriptions")[i]? = some a) (hb : (w.db.tabs "platform_subscriptions")[j]? = some b) (hx : a.com = some x) (hy : b.com = some y)
    (he : x.col "endpoint_hash" = y.col "endpoint_hash") (hn : x.col "endpoint_hash" ≠ .null) : x = y := by
  have := com_unique ((devices_hold h).1.unique "platform_subscriptions" ["endpoint_hash"] (by decide +kernel)) ha hb hx hy (sameKey_one he hn)
  subst this; rw [ha] at hb; cases hb; rw [hx] at hy; exact Option.some.inj hy
end Platform
