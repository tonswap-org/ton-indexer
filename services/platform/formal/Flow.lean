/-
Where the secrets of the service can go.

`flows` is read from the source by scripts/formal/flow.ts: every variable, property, function result and error of the
service is a node, and an edge says that the value of one may enter the other. A call that leaves the service's code and a
condition it decides on are observed nodes. A run gives every node a value at every moment: the new value of a node may be
any function of the nodes that flow into it, of what was observed, and of what comes from outside. So the theorem does not
trust any reading of a statement beyond "these are the values it can depend on".
-/
import Graph

/-- Whether `mask` holds every node of a packed list, 16 bits each. -/
def within (mask : Nat) : Nat → Nat → Bool
  | 0, rest => rest == 0
  | fuel + 1, rest => rest == 0 || (mask.testBit (rest % 65536) && within mask fuel (rest / 65536))

/-- What must be true of the sets of a secret: its sources hold it, a node that holds it passes it only to nodes that hold
it or are released, and no node that holds it is observed. -/
def Secret.closed (s : Secret) : Bool :=
  (s.sources &&& s.holds == s.sources) && (s.holds &&& observed == 0) &&
    flows.all fun part => part.all fun p => !s.holds.testBit (p % 65536) || within (s.holds ||| s.released) 600 (p / 65536)

theorem secrets_closed : secrets.all Secret.closed = true := by decide +kernel

/-- The value of node `n` may enter node `m`. -/
def Enters (n m : Nat) : Prop := m ≠ 0 ∧ ∃ part ∈ flows, ∃ p ∈ part, p % 65536 = n ∧ ∃ k, p / 65536 / 65536 ^ k % 65536 = m

theorem within_holds {mask : Nat} : ∀ {fuel rest : Nat}, within mask fuel rest = true → ∀ {k m : Nat}, m ≠ 0 → rest / 65536 ^ k % 65536 = m → mask.testBit m = true
  | 0, rest, h, k, m, hm, he => by simp only [within, beq_iff_eq] at h; subst h; simp at he; exact absurd he.symm hm
  | fuel + 1, rest, h, k, m, hm, he => by
    simp only [within, Bool.or_eq_true, beq_iff_eq, Bool.and_eq_true] at h
    refine Or.elim h (fun h => ?_) (fun h => ?_)
    · subst h; simp at he; exact absurd he.symm hm
    · cases k with
      | zero => simp at he; exact he ▸ h.1
      | succ k => exact within_holds h.2 (k := k) hm (by rw [Nat.div_div_eq_div_mul, ← Nat.pow_succ']; exact he)

open Classical in
/-- What the service does, as far as the graph tells: the next value of a node from what flows into it and its own value, from what was
observed (which calls were answered with what, and which way each condition went) and from what comes from outside. -/
structure Behaviour (V : Type) where
  next : (time node : Nat) → (input : V) → (flowed : Nat → Option V) → (observed : Nat → Option V) → V

open Classical in
/-- `value` is a run of the service with these inputs. -/
def Behaviour.Run {V : Type} (b : Behaviour V) (input value : Nat → Nat → V) : Prop :=
  ∀ t n, value (t + 1) n = b.next t n (input t n) (fun m => if m = n ∨ Enters m n then some (value t m) else none)
    (fun m => if observed.testBit m then some (value t m) else none)

/-- **A secret stays where it is allowed.** Take any two runs of the service that differ only in the secret, in its first
value and whenever it comes in again, and in which the released observations have the same outcome. Then every node outside
the secret's own set has the same value in both at every moment. -/
theorem secret_stays {V : Type} (b : Behaviour V) {s : Secret} (hs : s ∈ secrets) {input input' value value' : Nat → Nat → V}
    (run : b.Run input value) (run' : b.Run input' value')
    (start : ∀ n, s.sources.testBit n = false → value 0 n = value' 0 n) (inputs : ∀ t n, s.sources.testBit n = false → input t n = input' t n)
    (released : ∀ t n, s.released.testBit n = true → value t n = value' t n) :
    ∀ t n, s.holds.testBit n = false → value t n = value' t n := by
  have closed := List.all_eq_true.mp secrets_closed s hs
  simp only [Secret.closed, Bool.and_eq_true, beq_iff_eq, List.all_eq_true, Bool.or_eq_true, Bool.not_eq_true'] at closed
  obtain ⟨⟨sources, unseen⟩, edges⟩ := closed
  have clean : ∀ n, s.holds.testBit n = false → s.sources.testBit n = false := fun n h => by rw [← sources, Nat.testBit_and, h, Bool.and_false]
  have hidden : ∀ n, observed.testBit n = true → s.holds.testBit n = false := fun n h => by
    have := congrArg (·.testBit n) unseen; simpa [Nat.testBit_and, h] using this
  intro t; induction t with
  | zero => exact fun n h => start n (clean n h)
  | succ t ih =>
    intro n h
    by_cases free : s.released.testBit n = true
    · exact released _ n free
    rw [run t n, run' t n, inputs t n (clean n h)]
    congr 1
    · funext m; split
      · rename_i enters
        by_cases hm : s.holds.testBit m = true
        · refine Or.elim enters (fun same => absurd (same ▸ hm) (by simp [h])) (fun enters => ?_)
          obtain ⟨hn, part, hpart, p, hp, rfl, k, hk⟩ := enters
          refine Or.elim (edges part hpart p hp) (fun e => absurd hm (by simp [e])) (fun e => ?_)
          have := within_holds e hn hk; simp only [Nat.testBit_or, Bool.or_eq_true] at this
          exact absurd this (by simp [h, free])
        · rw [ih m (by simpa using hm)]
      · rfl
    · funext m; split
      · rename_i seen; rw [ih m (hidden m seen)]
      · rfl

/-- **Nothing else is told.** Under the same assumptions, every call that leaves the service's code gets the same arguments and
every condition goes the same way in both runs: whoever sees all of them, the answers, log lines, statements and requests, learns
nothing of the secret but the outcome of the released observations. -/
theorem nothing_else_told {V : Type} (b : Behaviour V) {s : Secret} (hs : s ∈ secrets) {input input' value value' : Nat → Nat → V}
    (run : b.Run input value) (run' : b.Run input' value')
    (start : ∀ n, s.sources.testBit n = false → value 0 n = value' 0 n) (inputs : ∀ t n, s.sources.testBit n = false → input t n = input' t n)
    (released : ∀ t n, s.released.testBit n = true → value t n = value' t n) (t n : Nat) (seen : observed.testBit n = true) : value t n = value' t n := by
  have closed := List.all_eq_true.mp secrets_closed s hs
  simp only [Secret.closed, Bool.and_eq_true, beq_iff_eq] at closed
  have := congrArg (·.testBit n) closed.1.2
  exact secret_stays b hs run run' start inputs released t n (by simpa [Nat.testBit_and, seen] using this)
