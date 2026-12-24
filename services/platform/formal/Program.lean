/-! Values, expressions and programs, as scripts/formal writes them from the TypeScript source, and what running one
means: a tree of the actions it takes, each followed by whatever answer comes back. -/
namespace Platform

/-- A JavaScript value or a column of a row. A list is a chain of entries with an empty key. -/
inductive V
  | undef | null | nan | bool (b : Bool) | num (n : Int) | str (s : String) | time (t : Int)
  | nil | cons (key : String) (head rest : V)
  deriving DecidableEq, Repr, Inhabited

namespace V
def get : V → String → V
  | cons k v r, f => if k = f then v else r.get f
  | _, _ => undef
def put : V → String → V → V
  | cons k v r, f, x => if k = f then cons k x r else cons k v (r.put f x)
  | _, f, x => cons f x nil
def push : V → V → V
  | cons k v r, x => cons k v (r.push x)
  | _, x => cons "" x nil
def nth : V → Nat → V
  | cons _ v _, 0 => v
  | cons _ _ r, n + 1 => r.nth n
  | _, _ => undef
def index : V → V → V
  | v, num n => v.nth n.toNat
  | v, str s => v.get s
  | _, _ => undef
def len : V → Nat
  | cons _ _ r => r.len + 1
  | _ => 0
def merge : V → V → V
  | a, cons k v r => (a.put k v).merge r
  | a, _ => a
def map (g : V → V) : V → V
  | cons k v r => cons k (g v) (r.map g)
  | _ => nil
def truthy : V → Bool
  | undef | null | nan | bool false => false
  | num n => n != 0
  | str s => s != ""
  | _ => true
def ofList : List V → V
  | [] => nil
  | v :: vs => cons "" v (ofList vs)
def toList : V → List V
  | cons _ v r => v :: r.toList
  | _ => []

@[simp] theorem get_put (o : V) (f g : String) (x : V) : (o.put f x).get g = if f = g then x else o.get g := by
  induction o with
  | cons k v r _ ih => by_cases h : k = f <;> by_cases h' : k = g <;> by_cases h'' : f = g <;> simp_all [put, get]
  | _ => simp [put, get]
@[simp] theorem index_num (v : V) (n : Int) : v.index (num n) = v.nth n.toNat := rfl
@[simp] theorem index_str (v : V) (s : String) : v.index (str s) = v.get s := rfl
@[simp] theorem get_nil (f : String) : nil.get f = undef := rfl
@[simp] theorem get_undef (f : String) : undef.get f = undef := rfl
@[simp] theorem get_null (f : String) : null.get f = undef := rfl
@[simp] theorem toList_ofList (l : List V) : (ofList l).toList = l := by induction l <;> simp_all [ofList, toList]
@[simp] theorem len_ofList (l : List V) : (ofList l).len = l.length := by induction l <;> simp_all [ofList, len]
@[simp] theorem nth_ofList (l : List V) (n : Nat) : (ofList l).nth n = l.getD n undef := by
  induction l generalizing n with
  | nil => rfl
  | cons v vs ih => cases n <;> simp_all [ofList, nth]
end V

/-- What the library functions compute. Every theorem is for all of them unless it names an assumption. -/
abbrev Lib := String → V → V

/-- Text of a statement's columns and conditions. A condition has the three values of SQL. -/
inductive Q
  | col (alias name : String) | row (alias : String) | par (index : Nat) (type : String) | lit (v : V)
  | eq (a b : Q) | lt (a b : Q) | and (a b : Q) | or (a b : Q) | not (a : Q) | isNull (a : Q) | ite (c a b : Q)
  | fn (f : String) (args : Q) | agg (f : String) (a : Q) | nil | cons (a b : Q)
  deriving DecidableEq, Repr, Inhabited
structure Join where
  left : Bool
  tbl : String
  alias : String
  on : Q
  deriving DecidableEq, Repr
structure Sel where
  tbl : String
  alias : String
  joins : List Join
  cond : Q
  cols : List (String × Q)
  agg : Bool
  order : List (Q × Bool)
  limit : Option Q
  lock : Bool
  skip : Bool
  deriving DecidableEq, Repr
structure Ins where
  tbl : String
  row : List (String × Q)
  /-- The unique keys whose conflict is handled. -/
  keys : List (List String)
  sets : Option (List (String × Q))
  ret : List (String × Q)
  locks : List Q
  deriving DecidableEq, Repr
structure Upd where
  tbl : String
  sets : List (String × Q)
  cond : Q
  ret : List (String × Q)
  deriving DecidableEq, Repr
structure Del where
  tbl : String
  cond : Q
  deriving DecidableEq, Repr
inductive Stmt
  | sel (s : Sel) | ins (s : Ins) | upd (s : Upd) | del (s : Del)
  /-- No table: outputs and transaction-scoped advisory locks. -/
  | bare (cols : List (String × Q)) (locks : List Q)
  deriving DecidableEq, Repr

inductive E
  | v (x : String) | lit (v : V) | fld (e : E) (f : String) | at (e i : E) | not (a : E) | and (a b : E) | or (a b : E)
  | nullish (a b : E) | cond (c a b : E) | eq (a b : E) | lt (a b : E) | add (a b : E) | sub (a b : E) | mul (a b : E)
  | cat (a b : E) | push (l e : E) | put (o : E) (f : String) (e : E) | merge (a b : E) | map (e : E) (x : String) (b : E)
  | fn (f : String) (args : E)
  deriving DecidableEq, Repr, Inhabited
/-- A block. Each constructor carries the statements after it; `nil` falls through to what follows the block. -/
inductive S
  | nil | let_ (x : String) (e : E) (rest : S) | ext (x f : String) (args : E) (rest : S)
  | sql (x : String) (tx : Bool) (s : Stmt) (args : List E) (rest : S) | call (x : String) (body rest : S)
  | txn (x : String) (body rest : S) | ite (c : E) (yes no rest : S) | each (x : String) (list : E) (body rest : S)
  | loop (c : E) (body rest : S) | brk | ret (e : E) | throw (e : E) | attempt (body : S) (x : String) (handler rest : S)
  | fin (body final rest : S)
  deriving DecidableEq, Repr, Inhabited

structure Table where
  name : String
  cols : List (String × String)
  keys : List (List String)
  /-- ON DELETE CASCADE: a table, the column here that refers to it, and the column there. A row deleted there takes
  the rows here that refer to it with it. -/
  follows : List (String × String × String)
/-- A statement with the file and method that send it. -/
structure Sent where
  file : String
  method : String
  stmt : Stmt
inductive Auth | none | read | write deriving DecidableEq, Repr
structure Route where
  method : String
  path : String
  auth : Auth
  /-- Whether the handler names the store, the database or a session. If not, `body` is empty. -/
  database : Bool
  body : S

/-- A part of the message a wallet signs. -/
inductive Piece | text (s : String) | raw (l : List UInt8) | workchain | hash | length | domain | timestamp | payload | inner
  deriving DecidableEq, Repr
/-- Where `encrypt` puts and `decrypt` finds the parts of a stored value, in bytes. -/
structure Layout where
  nonce : Nat
  cut : Nat
  tag : Nat
  tagFrom : Nat
  tagTo : Nat
  body : Nat
  deriving DecidableEq, Repr

abbrev Env := String → V
def Env.set (ρ : Env) (x : String) (v : V) : Env := fun y => if x = y then v else ρ y
@[simp] theorem Env.set_same (ρ : Env) (x : String) (v : V) : ρ.set x v x = v := by simp [Env.set]
theorem Env.set_other (ρ : Env) (x y : String) (v : V) (h : x ≠ y) : ρ.set x v y = ρ y := by simp [Env.set, h]

section eval
variable (Φ : Lib)
def pack2 (a b : V) : V := .cons "" a (.cons "" b .nil)
/-- A list, object or date is equal only to itself, so `===` between two of them is left open. -/
def strictEq : V → V → V
  | .nan, _ | _, .nan => .bool false
  | a@(.time _), b | a@.nil, b | a@(.cons ..), b => if a = b then Φ "===" (pack2 a b) else .bool false
  | a, b => .bool (a = b)
def less : V → V → V
  | .num a, .num b => .bool (a < b)
  | .str a, .str b => .bool (a < b)
  | .undef, _ | _, .undef | .nan, _ | _, .nan => .bool false
  | a, b => Φ "<" (pack2 a b)
def V.field (v : V) (f : String) : V := if f = "length" then match v with | .str _ => Φ "length" v | _ => .num v.len else v.get f

def E.eval (ρ : Env) : E → V
  | .v x => ρ x
  | .lit c => c
  | .fld e f => V.field Φ (e.eval ρ) f
  | .at e i => (e.eval ρ).index (i.eval ρ)
  | .not a => .bool (!(a.eval ρ).truthy)
  | .and a b => if (a.eval ρ).truthy then b.eval ρ else a.eval ρ
  | .or a b => if (a.eval ρ).truthy then a.eval ρ else b.eval ρ
  | .nullish a b => match a.eval ρ with | .undef | .null => b.eval ρ | x => x
  | .cond c a b => if (c.eval ρ).truthy then a.eval ρ else b.eval ρ
  | .eq a b => strictEq Φ (a.eval ρ) (b.eval ρ)
  | .lt a b => less Φ (a.eval ρ) (b.eval ρ)
  | .add a b => match a.eval ρ, b.eval ρ with | .num x, .num y => .num (x + y) | .str x, .str y => .str (x ++ y) | x, y => Φ "+" (pack2 x y)
  | .sub a b => match a.eval ρ, b.eval ρ with | .num x, .num y => .num (x - y) | x, y => Φ "-" (pack2 x y)
  | .mul a b => match a.eval ρ, b.eval ρ with | .num x, .num y => .num (x * y) | x, y => Φ "*" (pack2 x y)
  | .cat a b => match a.eval ρ, b.eval ρ with | .str x, .str y => .str (x ++ y) | x, y => Φ "cat" (pack2 x y)
  | .push l e => (l.eval ρ).push (e.eval ρ)
  | .put o f e => (o.eval ρ).put f (e.eval ρ)
  | .merge a b => (a.eval ρ).merge (b.eval ρ)
  | .map e x b => (e.eval ρ).map fun item => b.eval (ρ.set x item)
  | .fn f a => Φ f (a.eval ρ)
end eval

inductive Ctl | begin | commit | rollback deriving DecidableEq, Repr
inductive Act
  | ext (f : String) (args : V)
  /-- One statement inside the open transaction. -/
  | sql (s : Stmt) (args : List V)
  | ctl (c : Ctl)
  deriving DecidableEq, Repr
abbrev Answer := Except V V
/-- What a program does next, for every answer it can get. `stop` never continues, as a killed process. -/
inductive Proc
  | stop
  | done (r : Answer)
  | act (a : Act) (k : Answer → Proc)

/-- Where a block goes when it falls through, breaks, returns or throws. -/
structure K where
  next : Env → Proc
  brk : Env → Proc
  ret : Env → V → Proc
  thr : Env → V → Proc

/-- Evaluating an expression may throw at any point (a field of `undefined`), whatever the values are. Inlined, a run of the
program in test/formal evaluates it only after the answer, as JavaScript does. -/
@[macro_inline] def may (ρ : Env) (k : K) (p : Proc) : Proc := .act (.ext "fault" .nil) fun | .ok _ => p | .error e => k.thr ρ e
/-- `Database.transaction` of db.ts around `body`, whose ways out are `out`. -/
def transaction (thr : V → Proc) (body : (done : V → (V → Proc) → Proc) → (fail : V → Proc) → Proc) : Proc :=
  .act (.ctl .begin) fun
    | .error e => .act (.ctl .rollback) fun _ => thr e
    | .ok _ => body
      (fun v next => .act (.ctl .commit) fun | .ok _ => next v | .error e => .act (.ctl .rollback) fun _ => thr e)
      (fun e => .act (.ctl .rollback) fun _ => thr e)
def runEach (f : Env → V → K → Proc) (k : K) : V → Env → Proc
  | .cons _ v r, ρ => f ρ v { k with next := fun ρ => runEach f k r ρ, brk := k.next }
  | _, ρ => k.next ρ
def runLoop (c : Env → Bool) (f : Env → K → Proc) (k : K) : Nat → Env → Proc
  | 0, _ => .stop
  | n + 1, ρ => if c ρ then f ρ { k with next := runLoop c f k n, brk := k.next } else k.next ρ

/-- Running a block. `N` bounds the rounds of each `while` loop; the theorems hold for every bound. -/
def S.run (Φ : Lib) (N : Nat) : S → Env → K → Proc
  | .nil, ρ, k => k.next ρ
  | .let_ x e r, ρ, k => may ρ k (r.run Φ N (ρ.set x (e.eval Φ ρ)) k)
  | .ext x f a r, ρ, k => may ρ k (.act (.ext f (a.eval Φ ρ)) fun | .ok v => r.run Φ N (ρ.set x v) k | .error e => k.thr ρ e)
  | .sql x true s as r, ρ, k => may ρ k (.act (.sql s (as.map (·.eval Φ ρ))) fun | .ok v => r.run Φ N (ρ.set x v) k | .error e => k.thr ρ e)
  -- A statement sent to the pool is a transaction of its own.
  | .sql x false s as r, ρ, k => may ρ k (transaction (k.thr ρ) fun done fail =>
      .act (.sql s (as.map (·.eval Φ ρ))) fun | .ok v => done v fun v => r.run Φ N (ρ.set x v) k | .error e => fail e)
  | .call x b r, ρ, k => b.run Φ N ρ { k with next := fun ρ => r.run Φ N (ρ.set x .undef) k, ret := fun ρ v => r.run Φ N (ρ.set x v) k }
  | .txn x b r, ρ, k => transaction (k.thr ρ) fun done fail => b.run Φ N ρ
      { brk := fun _ => .stop, next := fun ρ => done .undef fun v => r.run Φ N (ρ.set x v) k, ret := fun ρ v => done v fun v => r.run Φ N (ρ.set x v) k, thr := fun _ e => fail e }
  | .ite c a b r, ρ, k => may ρ k (if (c.eval Φ ρ).truthy then a.run Φ N ρ { k with next := fun ρ => r.run Φ N ρ k } else b.run Φ N ρ { k with next := fun ρ => r.run Φ N ρ k })
  | .each x e b r, ρ, k => may ρ k (runEach (fun ρ v k => b.run Φ N (ρ.set x v) k) { k with next := fun ρ => r.run Φ N ρ k } (e.eval Φ ρ) ρ)
  | .loop c b r, ρ, k => runLoop (fun ρ => (c.eval Φ ρ).truthy) (fun ρ k => b.run Φ N ρ k) { k with next := fun ρ => r.run Φ N ρ k } N ρ
  | .brk, ρ, k => k.brk ρ
  | .ret e, ρ, k => may ρ k (k.ret ρ (e.eval Φ ρ))
  | .throw e, ρ, k => may ρ k (k.thr ρ (e.eval Φ ρ))
  | .attempt b x h r, ρ, k => b.run Φ N ρ { k with next := fun ρ => r.run Φ N ρ k, thr := fun ρ e => h.run Φ N (ρ.set x e) { k with next := fun ρ => r.run Φ N ρ k } }
  | .fin b f r, ρ, k => b.run Φ N ρ
      { next := fun ρ => f.run Φ N ρ { k with next := fun ρ => r.run Φ N ρ k }, brk := fun ρ => f.run Φ N ρ { k with next := k.brk }
        ret := fun ρ v => f.run Φ N ρ { k with next := fun ρ => k.ret ρ v }, thr := fun ρ e => f.run Φ N ρ { k with next := fun ρ => k.thr ρ e } }

/-- A whole function: its result is the answer of the program. -/
def S.main (Φ : Lib) (N : Nat) (s : S) (ρ : Env) : Proc :=
  s.run Φ N ρ { next := fun _ => .done (.ok .undef), brk := fun _ => .done (.ok .undef), ret := fun _ v => .done (.ok v), thr := fun _ e => .done (.error e) }

/-- The actions of one finished run, with the answers it got, and its result. -/
inductive Runs : Proc → List (Act × Answer) → Answer → Prop
  | done (r : Answer) : Runs (.done r) [] r
  | act (a : Act) (k : Answer → Proc) (r : Answer) (l : List (Act × Answer)) (o : Answer) : Runs (k r) l o → Runs (.act a k) ((a, r) :: l) o

/-- A protocol: which actions are allowed in which state, and the state after each answer. -/
structure Machine where
  Q : Type
  ok : Q → Act → Prop
  next : Q → Act → Answer → Q
def Follows (M : Machine) : M.Q → Proc → Prop
  | _, .stop | _, .done _ => True
  | q, .act a k => M.ok q a ∧ ∀ r, Follows M (M.next q a r) (k r)

/-- The statements a block can send, with their parameters. -/
def S.sqls : S → List (Stmt × List E)
  | .nil | .brk | .ret _ | .throw _ => []
  | .let_ _ _ r | .ext _ _ _ r => r.sqls
  | .sql _ _ s a r => (s, a) :: r.sqls
  | .call _ b r | .txn _ b r | .each _ _ b r | .loop _ b r => b.sqls ++ r.sqls
  | .ite _ a b r | .attempt a _ b r | .fin a b r => a.sqls ++ b.sqls ++ r.sqls
/-- The outside effects a block can have. -/
def S.effects : S → List String
  | .nil | .brk | .ret _ | .throw _ => []
  | .ext _ f _ r => f :: r.effects
  | .let_ _ _ r | .sql _ _ _ _ r => r.effects
  | .call _ b r | .txn _ b r | .each _ _ b r | .loop _ b r => b.effects ++ r.effects
  | .ite _ a b r | .attempt a _ b r | .fin a b r => a.effects ++ b.effects ++ r.effects
/-- The variables a block assigns. -/
def S.binds : S → List String
  | .nil | .brk | .ret _ | .throw _ => []
  | .let_ x _ r | .ext x _ _ r | .sql x _ _ _ r => x :: r.binds
  | .call x b r | .txn x b r | .each x _ b r => x :: (b.binds ++ r.binds)
  | .loop _ b r => b.binds ++ r.binds
  | .ite _ a b r | .fin a b r => a.binds ++ b.binds ++ r.binds
  | .attempt a x b r => x :: (a.binds ++ b.binds ++ r.binds)
/-- Whether anything runs after an error inside the block. -/
def S.catches : S → Bool
  | .nil | .brk | .ret _ | .throw _ => false
  | .let_ _ _ r | .ext _ _ _ r | .sql _ _ _ _ r => r.catches
  | .call _ b r | .txn _ b r | .each _ _ b r | .loop _ b r => b.catches || r.catches
  | .ite _ a b r => a.catches || b.catches || r.catches
  | .attempt .. | .fin .. => true

/-- Whether the block opens no transaction and sends nothing to the pool. -/
def S.flat : S → Bool
  | .nil | .brk | .ret _ | .throw _ => true
  | .let_ _ _ r | .ext _ _ _ r | .sql _ true _ _ r => r.flat
  | .sql _ false _ _ _ | .txn .. => false
  | .call _ b r | .each _ _ b r | .loop _ b r => b.flat && r.flat
  | .ite _ a b r | .attempt a _ b r | .fin a b r => a.flat && b.flat && r.flat

/-- What a block has to satisfy to keep to a protocol: `A` are the states outside a transaction, `B` those inside, `E`
those after a failed statement. The variable `y` holds `v` throughout. -/
structure Fits (M : Machine) (Φ : Lib) (A B E : M.Q → Prop) (y : String) (v : V) (s : S) : Prop where
  effect : ∀ f, f = "fault" ∨ f ∈ s.effects → ∀ a q, B q → M.ok q (.ext f a) ∧ ∀ r, B (M.next q (.ext f a) r) ∧ (A q → A (M.next q (.ext f a) r))
  sql : ∀ p ∈ s.sqls, ∀ ρ : Env, ρ y = v → ∀ q, B q → M.ok q (.sql p.1 (p.2.map (·.eval Φ ρ))) ∧
    (∀ r, B (M.next q (.sql p.1 (p.2.map (·.eval Φ ρ))) (.ok r)) ∧ (A q → A (M.next q (.sql p.1 (p.2.map (·.eval Φ ρ))) (.ok r)))) ∧ ∀ e, E (M.next q (.sql p.1 (p.2.map (·.eval Φ ρ))) (.error e)) ∧ (A q → A (M.next q (.sql p.1 (p.2.map (·.eval Φ ρ))) (.error e)))
  var : y ∉ s.binds
  caught : s.catches = true → ∀ q, E q → B q
  sub : ∀ q, A q → B q
/-- What the ends of a transaction do to the states. -/
structure Outside (M : Machine) (A B E : M.Q → Prop) : Prop where
  begin : ∀ q, B q → M.ok q (.ctl .begin) ∧ ∀ r, B (M.next q (.ctl .begin) r)
  commit : ∀ q, B q → M.ok q (.ctl .commit) ∧ ∀ r, A (M.next q (.ctl .commit) r)
  rollback : ∀ q, B q ∨ E q → M.ok q (.ctl .rollback) ∧ ∀ r, A (M.next q (.ctl .rollback) r)
/-- The four ways out of a block, from the states `X`. -/
structure Exits (M : Machine) (X E : M.Q → Prop) (y : String) (v : V) (k : K) : Prop where
  next : ∀ ρ q, ρ y = v → X q → Follows M q (k.next ρ)
  brk : ∀ ρ q, ρ y = v → X q → Follows M q (k.brk ρ)
  ret : ∀ ρ a q, ρ y = v → X q → Follows M q (k.ret ρ a)
  thr : ∀ ρ e q, ρ y = v → X q ∨ E q → Follows M q (k.thr ρ e)

theorem Fits.mono {M Φ A B E y v s t} (h : Fits M Φ A B E y v s) (h1 : ∀ f ∈ t.effects, f ∈ s.effects) (h2 : ∀ p ∈ t.sqls, p ∈ s.sqls) (h3 : ∀ x ∈ t.binds, x ∈ s.binds)
    (h4 : t.catches = true → s.catches = true) : Fits M Φ A B E y v t :=
  ⟨fun f hf => h.effect f (hf.imp id (h1 f)), fun p hp => h.sql p (h2 p hp), fun hy => h.var (h3 y hy), fun hc => h.caught (h4 hc), h.sub⟩
macro "fits" h:term : tactic => `(tactic| exact Fits.mono $h (by intro f hf; simp [S.effects, hf]) (by intro p hp; simp [S.sqls, hp]) (by intro x hx; simp [S.binds, hx]) (by intro hc; simp [S.catches, hc]))

theorem follows_run {M : Machine} {Φ : Lib} {A B E : M.Q → Prop} {y : String} {v : V} (N : Nat) (s : S) (hs : Fits M Φ A B E y v s) (ho : s.flat = false → Outside M A B E)
    {X F : M.Q → Prop} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) (ρ : Env) (k : K) (hy : ρ y = v) (hk : Exits M X F y v k) (q : M.Q) (hq : X q) : Follows M q (s.run Φ N ρ k) := by
  have hsub := hs.sub
  have hXB : ∀ {X F}, (X = A ∧ F = A) ∨ (X = B ∧ F = E) → ∀ q, X q → B q := by
    intro X F h q hq; rcases h with ⟨h, _⟩ | ⟨h, _⟩
    · exact hsub q (h ▸ hq)
    · exact h ▸ hq
  have hAX : ∀ {X F}, (X = A ∧ F = A) ∨ (X = B ∧ F = E) → ∀ q, A q → X q := by
    intro X F h q hq; rcases h with ⟨h, _⟩ | ⟨h, _⟩
    · exact h ▸ hq
    · exact h ▸ hsub q hq
  have hef := hs.effect "fault" (.inl rfl)
  have hext : ∀ {X F}, (X = A ∧ F = A) ∨ (X = B ∧ F = E) → ∀ f a, (∀ q, B q → M.ok q (.ext f a) ∧ ∀ r, B (M.next q (.ext f a) r) ∧ (A q → A (M.next q (.ext f a) r))) →
      ∀ q, X q → M.ok q (.ext f a) ∧ ∀ r, X (M.next q (.ext f a) r) := by
    intro X F hX f a hf q h
    have h' := hf q (hXB hX q h)
    refine ⟨h'.1, fun r => ?_⟩
    rcases hX with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩
    · exact (h'.2 r).2 h
    · exact (h'.2 r).1
  have hmay : ∀ {X F}, (X = A ∧ F = A) ∨ (X = B ∧ F = E) → ∀ (ρ : Env) (k : K) (p : Proc), ρ y = v → Exits M X F y v k → (∀ q, X q → Follows M q p) → ∀ q, X q → Follows M q (may ρ k p) := by
    intro X F hX ρ k p hy hk hp q hq
    have := hext hX "fault" .nil (hef .nil) q hq
    refine ⟨this.1, fun r => ?_⟩
    cases r with
    | ok _ => exact hp _ (this.2 _)
    | error e => exact hk.thr _ _ _ hy (.inl (this.2 _))
  have hrb : Outside M A B E → ∀ (thr : V → Proc), (∀ e q, A q → Follows M q (thr e)) → ∀ e q, B q ∨ E q → Follows M q (.act (.ctl .rollback) fun _ => thr e) :=
    fun ho thr ht e q hq => ⟨(ho.rollback q hq).1, fun r => ht e _ ((ho.rollback q hq).2 r)⟩
  have htx : Outside M A B E → ∀ (thr : V → Proc) (body : (V → (V → Proc) → Proc) → (V → Proc) → Proc), (∀ e q, A q → Follows M q (thr e)) →
      (∀ (done : V → (V → Proc) → Proc) (fail : V → Proc), (∀ a next, (∀ a q, A q → Follows M q (next a)) → ∀ q, B q → Follows M q (done a next)) → (∀ e q, B q ∨ E q → Follows M q (fail e)) →
        ∀ q, B q → Follows M q (body done fail)) → ∀ q, B q → Follows M q (transaction thr body) := by
    intro ho thr body ht hb q hq
    refine ⟨(ho.begin q hq).1, fun r => ?_⟩
    have h1 := (ho.begin q hq).2 r
    cases r with
    | error e => exact hrb ho thr ht e _ (.inl h1)
    | ok _ =>
      show Follows M _ (body _ _)
      refine hb _ _ ?_ (hrb ho thr ht) _ h1
      intro a next hn q hq
      refine ⟨(ho.commit q hq).1, fun r => ?_⟩
      have h2 := (ho.commit q hq).2 r
      cases r with
      | ok _ => exact hn _ _ h2
      | error e => exact hrb ho thr ht e _ (.inl (hsub _ h2))
  have set_y : ∀ {x : String} {ρ : Env} {a : V}, x ≠ y → ρ y = v → (ρ.set x a) y = v := fun hx h => by rw [Env.set_other _ _ _ _ hx]; exact h
  clear hef
  induction s generalizing X F ρ k q with
  | nil => exact hk.next _ _ hy hq
  | brk => exact hk.brk _ _ hy hq
  | ret e => exact hmay hX _ _ _ hy hk (fun q hq => hk.ret _ _ _ hy hq) q hq
  | throw e => exact hmay hX _ _ _ hy hk (fun q hq => hk.thr _ _ _ hy (.inl hq)) q hq
  | let_ x e r ih =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    exact hmay hX _ _ _ hy hk (fun q hq => ih (by fits hs) (fun h => ho (by simpa [S.flat] using h)) hX _ _ (set_y hx hy) hk q hq) q hq
  | ext x f a r ih =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    refine hmay hX _ _ _ hy hk (fun q hq => ?_) q hq
    have h1 := hext hX f (a.eval Φ ρ) (hs.effect f (.inr (by simp [S.effects])) _) q hq
    refine ⟨h1.1, fun o => ?_⟩
    cases o with
    | error e => exact hk.thr _ _ _ hy (.inl (h1.2 _))
    | ok a => exact ih (by fits hs) (fun h => ho (by simpa [S.flat] using h)) hX _ _ (set_y hx hy) hk _ (h1.2 _)
  | sql x tx t as r ih =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    have hsq := hs.sql (t, as) (by simp [S.sqls]) ρ hy
    cases tx with
    | true =>
      have ih := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ih (X := X) (F := F) (by fits hs) (fun h => ho (by simpa [S.flat] using h)) hX ρ
      refine hmay hX _ _ _ hy hk ?_ q hq
      intro q hq
      refine ⟨(hsq q (hXB hX q hq)).1, fun o => ?_⟩
      have h1 := (hsq q (hXB hX q hq)).2
      cases o with
      | error e =>
        refine hk.thr _ _ _ hy (.inr ?_)
        rcases hX with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩
        · exact (h1.2 e).2 hq
        · exact (h1.2 e).1
      | ok a =>
        refine ih hX _ _ (set_y hx hy) hk _ ?_
        rcases hX with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩
        · exact (h1.1 a).2 hq
        · exact (h1.1 a).1
    | false =>
      have ho := ho rfl
      have ih := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ih (X := X) (F := F) (by fits hs) (fun _ => ho) hX ρ
      refine hmay hX _ _ _ hy hk ?_ q hq
      intro q hq
      refine htx ho _ _ (fun e q hq => hk.thr _ _ _ hy (.inl (hAX hX q hq))) ?_ q (hXB hX q hq)
      intro done fail hd hf q hq
      refine ⟨(hsq q hq).1, fun o => ?_⟩
      cases o with
      | error e => exact hf _ _ (.inr ((hsq q hq).2.2 e).1)
      | ok a => exact hd _ _ (fun a q hq => ih hX _ _ (set_y hx hy) hk q (hAX hX q hq)) _ ((hsq q hq).2.1 a).1
  | call x b r ihb ihr =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    show Follows M q (b.run Φ N ρ _)
    refine ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy ?_ q hq
    exact ⟨fun ρ q hy hq => ihr hX _ _ (set_y hx hy) hk q hq, hk.brk, fun ρ a q hy hq => ihr hX _ _ (set_y hx hy) hk q hq, hk.thr⟩
  | txn x b r ihb ihr =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    have ho := ho rfl
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun _ => ho) hX ρ
    refine htx ho _ _ (fun e q hq => hk.thr _ _ _ hy (.inl (hAX hX q hq))) ?_ q (hXB hX q hq)
    intro done fail hd hf q hq
    refine ihb (by fits hs) (fun _ => ho) (.inr ⟨rfl, rfl⟩) _ _ hy ?_ q hq
    exact ⟨fun ρ q hy hq => hd _ _ (fun a q hq => ihr hX _ _ (set_y hx hy) hk q (hAX hX q hq)) q hq, fun _ _ _ _ => trivial,
       fun ρ a q hy hq => hd _ _ (fun a q hq => ihr hX _ _ (set_y hx hy) hk q (hAX hX q hq)) q hq, fun ρ e q hy hq => hf e q hq⟩
  | ite c a b r iha ihb ihr =>
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    have hk' : Exits M X F y v { k with next := fun ρ => r.run Φ N ρ k } := ⟨fun ρ q hy hq => ihr hX _ _ hy hk q hq, hk.brk, hk.ret, hk.thr⟩
    refine hmay hX _ _ _ hy hk (fun q hq => ?_) q hq
    split
    · exact iha (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy hk' q hq
    · exact ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy hk' q hq
  | each x e b r ihb ihr =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    refine hmay hX _ _ _ hy hk (fun q hq => ?_) q hq
    generalize e.eval Φ ρ = l
    induction l generalizing ρ q with
    | cons key a rest _ ihl =>
      show Follows M q (b.run Φ N _ _)
      refine ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ (set_y hx hy) ?_ q hq
      exact ⟨fun ρ q hy hq => ihl ρ hy q hq, fun ρ q hy hq => ihr hX _ _ hy hk q hq, hk.ret, hk.thr⟩
    | _ => exact ihr hX _ _ hy hk q hq
  | loop c b r ihb ihr =>
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    suffices ∀ n ρ q, ρ y = v → X q → Follows M q (runLoop (fun ρ => (c.eval Φ ρ).truthy) (fun ρ k => b.run Φ N ρ k) { k with next := fun ρ => r.run Φ N ρ k } n ρ) from this N ρ q hy hq
    intro n
    induction n with
    | zero => intros; trivial
    | succ n ihn =>
      intro ρ q hy hq; simp only [runLoop]; split
      · show Follows M q (b.run Φ N ρ _)
        refine ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy ?_ q hq
        exact ⟨ihn, fun ρ q hy hq => ihr hX _ _ hy hk q hq, hk.ret, hk.thr⟩
      · exact ihr hX _ _ hy hk q hq
  | attempt b x h r ihb ihh ihr =>
    have hx : x ≠ y := fun h => hs.var (by simp [S.binds, h])
    have hE := hs.caught rfl
    have hFX : ∀ q, X q ∨ F q → X q := by
      rintro q (h | h)
      · exact h
      · rcases hX with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩
        · exact h
        · exact hE q h
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    have hk' : Exits M X F y v { k with next := fun ρ => r.run Φ N ρ k } := ⟨fun ρ q hy hq => ihr hX _ _ hy hk q hq, hk.brk, hk.ret, hk.thr⟩
    have hh : ∀ ρ q, ρ y = v → X q → Follows M q (h.run Φ N ρ { k with next := fun ρ => r.run Φ N ρ k }) :=
      fun ρ q hy hq => ihh (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy hk' q hq
    show Follows M q (b.run Φ N ρ _)
    refine ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy ?_ q hq
    exact ⟨hk'.next, hk.brk, hk.ret, fun ρ e q hy hq => hh (ρ.set x e) q (set_y hx hy) (hFX q hq)⟩
  | fin b f r ihb ihf ihr =>
    have hE := hs.caught rfl
    have hFX : ∀ q, X q ∨ F q → X q := by
      rintro q (h | h)
      · exact h
      · rcases hX with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩
        · exact h
        · exact hE q h
    have ihr := fun {X F} (hX : (X = A ∧ F = A) ∨ (X = B ∧ F = E)) ρ => ihr (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ
    have ihf := fun ρ k hy hk => ihf (X := X) (F := F) (by fits hs) (fun h => ho (by simp [S.flat, h])) hX ρ k hy hk
    show Follows M q (b.run Φ N ρ _)
    refine ihb (by fits hs) (fun h => ho (by simp [S.flat, h])) hX _ _ hy ?_ q hq
    constructor
    · intro ρ q hy hq; refine ihf _ _ hy ?_ q hq; exact ⟨fun ρ q hy hq => ihr hX _ _ hy hk q hq, hk.brk, hk.ret, hk.thr⟩
    · intro ρ q hy hq; refine ihf _ _ hy ?_ q hq; exact ⟨hk.brk, hk.brk, hk.ret, hk.thr⟩
    · intro ρ a q hy hq; refine ihf _ _ hy ?_ q hq; exact ⟨fun ρ q hy hq => hk.ret _ _ _ hy hq, hk.brk, hk.ret, hk.thr⟩
    · intro ρ e q hy hq; refine ihf _ _ hy ?_ q (hFX q hq); exact ⟨fun ρ q hy hq => hk.thr _ _ _ hy (.inl hq), hk.brk, hk.ret, hk.thr⟩

end Platform
