import Program
/-! What the statements of the service do, under READ COMMITTED: conditions with three truth values, row versions,
row locks, unique keys and upserts. -/
namespace Platform

/-- `now` is the start of the transaction, `clock` the moment the statement runs, `unknown` the answer of a question
about other tables that the model leaves open, for each row it is asked about. -/
structure Ctx where
  now : Int
  clock : Int
  unknown : V → Bool

section
variable (Φ : Lib)
def V.col (r : V) (f : String) : V := match r.get f with | .undef => .null | v => v
/-- A parameter as its column type. Text stays text; null and undefined are null. -/
def cast (type : String) : V → V
  | .undef | .null => .null
  | .str s => if type = "text" then .str s else Φ ("::" ++ type) (.cons "" (.str s) .nil)
  | v => Φ ("::" ++ type) (.cons "" v .nil)
def sqlEq (a b : V) : V := if a = .null ∨ b = .null then .null else .bool (a = b)
def sqlLt : V → V → V
  | .null, _ | _, .null => .null
  | .num a, .num b => .bool (a < b)
  | .time a, .time b => .bool (a < b)
  | .str a, .str b => .bool (a < b)
  | a, b => Φ "sql<" (pack2 a b)
def sqlAnd : V → V → V
  | .bool true, .bool true => .bool true
  | .bool false, _ | _, .bool false => .bool false
  | _, _ => .null
def sqlOr : V → V → V
  | .bool false, .bool false => .bool false
  | .bool true, _ | _, .bool true => .bool true
  | _, _ => .null
def sqlNot : V → V
  | .bool b => .bool (!b)
  | _ => .null
/-- The first value that is not null; the largest and the smallest of two. -/
def coalesce : V → V
  | .cons _ .null r => coalesce r
  | .cons _ v _ => v
  | _ => .null
def pick (less : Bool) : V → V
  | .cons _ a (.cons _ b .nil) => if a = .null then b else if b = .null then a else if sqlLt Φ a b = .bool less then a else b
  | v => Φ "greatest" v
def call (c : Ctx) (row : V) (f : String) (args : V) : V :=
  if f = "now" then .time c.now else if f = "clock_timestamp" then .time c.clock else if f = "unknown" then .bool (c.unknown row)
  else if f = "coalesce" then coalesce args else if f = "greatest" then pick Φ false args else if f = "least" then pick Φ true args
  else match f, args with
    | "+", .cons _ (.time a) (.cons _ (.num b) .nil) => .time (a + b)
    | "-", .cons _ (.time a) (.cons _ (.num b) .nil) => .time (a - b)
    | "+", .cons _ (.num a) (.cons _ (.num b) .nil) => .num (a + b)
    | "*", .cons _ (.num a) (.cons _ (.num b) .nil) => .num (a * b)
    | f, args => Φ f args

abbrev Scope := String → V
def Scope.with (sc : Scope) (a : String) (r : V) : Scope := fun x => if a = x then r else sc x
def scope0 : Scope := fun _ => .null
def Q.eval (c : Ctx) (ps : List V) (group : String → Q → V) (sc : Scope) : Q → V
  | .col a n => (sc a).col n
  | .row a => sc a
  | .par i ty => cast Φ ty (ps.getD i .undef)
  | .lit x => x
  | .eq a b => sqlEq (a.eval c ps group sc) (b.eval c ps group sc)
  | .lt a b => sqlLt Φ (a.eval c ps group sc) (b.eval c ps group sc)
  | .and a b => sqlAnd (a.eval c ps group sc) (b.eval c ps group sc)
  | .or a b => sqlOr (a.eval c ps group sc) (b.eval c ps group sc)
  | .not a => sqlNot (a.eval c ps group sc)
  | .isNull a => .bool (a.eval c ps group sc = .null)
  | .ite p a b => if p.eval c ps group sc = .bool true then a.eval c ps group sc else b.eval c ps group sc
  | .fn f a => call Φ c (sc "") f (a.eval c ps group sc)
  | .agg f a => group f a
  | .nil => .nil
  | .cons a b => .cons "" (a.eval c ps group sc) (b.eval c ps group sc)
def noGroup : String → Q → V := fun _ _ => .null
def Q.holds (c : Ctx) (ps : List V) (sc : Scope) (q : Q) : Bool := q.eval Φ c ps noGroup sc = .bool true
/-- An object with the given columns. -/
def record (cols : List (String × V)) : V := cols.foldl (fun o p => o.put p.1 p.2) .nil
def outputs (c : Ctx) (ps : List V) (group : String → Q → V) (sc : Scope) (cols : List (String × Q)) : V :=
  record (cols.map fun p => (p.1, p.2.eval Φ c ps group sc))
/-- UPDATE ... SET: every new value is computed from the old row. -/
def assign (c : Ctx) (ps : List V) (sc : Scope) (sets : List (String × Q)) (r : V) : V :=
  sets.foldl (fun o p => o.put p.1 (p.2.eval Φ c ps noGroup sc)) r

/-- A row with its committed and its newest version, and the transaction that holds it. A row never leaves the list:
a deleted one has no version. `init` is its first version. -/
structure Slot where
  init : V
  com : Option V
  cur : Option V
  own : Option Nat
def Slot.view (me : Nat) (s : Slot) : Option V := if s.own = some me then s.cur else s.com
def Slot.free (me : Nat) (s : Slot) : Bool := s.own = none || s.own = some me
abbrev Tabs := String → List Slot
def Tabs.with (T : Tabs) (n : String) (l : List Slot) : Tabs := fun x => if n = x then l else T x
def visible (me : Nat) (l : List Slot) : List V := l.filterMap (·.view me)

/-- A row is reached when the statement's snapshot `o` shows it matching and, once its lock is free, the newest
version `s` still matches. -/
def reached (me : Nat) (p : V → Bool) (o s : Slot) : Bool := (o.view me).any p && s.cur.any p
/-- Another transaction holds a row the snapshot shows matching: the statement waits. -/
def waits (me : Nat) (p : V → Bool) : List Slot → List Slot → Bool
  | o :: os, s :: ss => ((o.view me).any p && !s.free me) || waits me p os ss
  | _, _ => false
def touch (me : Nat) (p : V → Bool) (f : V → Option V) : List Slot → List Slot → List Slot
  | o :: os, s :: ss => (if reached me p o s then { s with cur := s.cur.bind f, own := some me } else s) :: touch me p f os ss
  | _, ss => ss
def reachedRows (me : Nat) (p : V → Bool) : List Slot → List Slot → List V
  | o :: os, s :: ss => (if reached me p o s then s.cur.toList else []) ++ reachedRows me p os ss
  | _, _ => []

/-- The columns of table `n` whose rows are deleted with a row of `tbl`, each with the column of `tbl` it refers to. -/
def links (sch : List Table) (n tbl : String) : List (String × String) :=
  (((sch.find? (·.name = n)).map (·.follows)).getD []).filterMap fun f => if f.1 = tbl then some f.2 else none
/-- The row refers to one of the rows that are `gone`. -/
def refers (ls : List (String × String)) (gone : List V) (r : V) : Bool :=
  gone.any fun x => ls.any fun l => r.col l.1 ≠ .null && r.col l.1 = x.col l.2
/-- Another transaction holds a row that matches in its committed or its newest version. -/
def held (me : Nat) (q : V → Bool) (l : List Slot) : Bool := l.any fun x => !x.free me && (x.com.any q || x.cur.any q)
def drop (me : Nat) (q : V → Bool) (l : List Slot) : List Slot :=
  l.map fun x => if x.cur.any q then { x with cur := none, own := some me } else x

def joined (tabs : String → List V) (test : Scope → Q → Bool) : List Join → List Scope → List Scope
  | [], ss => ss
  | j :: js, ss => joined tabs test js (ss.flatMap fun sc =>
      let hits := ((tabs j.tbl).map (sc.with j.alias)).filter (test · j.on)
      if j.left && hits.isEmpty then [sc.with j.alias .null] else hits)
def before : V → V → Bool
  | .num a, .num b => a < b
  | .time a, .time b => a < b
  | .str a, .str b => a < b
  | _, _ => false
def inOrder : List (V × Bool) → List (V × Bool) → Bool
  | (a, d) :: as, (b, _) :: bs => if a = b then inOrder as bs else (before a b) != d
  | _, _ => true
def aggregate (c : Ctx) (ps : List V) (rows : List Scope) (f : String) (a : Q) : V :=
  let vs := (rows.map fun sc => a.eval Φ c ps noGroup sc).filter (· ≠ .null)
  if f = "count" then .str (toString vs.length)
  else if f = "min" then vs.foldl (fun m x => if m = .null || before x m then x else m) .null
  else Φ f (V.ofList vs)
/-- The rows of a SELECT, given the rows of its first table. -/
def answer (c : Ctx) (ps : List V) (s : Sel) (tabs : String → List V) (base : List V) : List V :=
  let rows := (joined tabs (fun sc q => q.holds Φ c ps sc) s.joins (base.map (scope0.with s.alias))).filter (fun sc => s.cond.holds Φ c ps sc)
  if s.agg then [outputs Φ c ps (aggregate Φ c ps rows) scope0 s.cols]
  else
    let keyed := rows.map fun sc => (s.order.map fun o => (o.1.eval Φ c ps noGroup sc, o.2), sc)
    let sorted := if s.order = [] then keyed else keyed.mergeSort fun a b => inOrder a.1 b.1
    let cut := match s.limit.map (·.eval Φ c ps noGroup scope0) with | some (.num n) => sorted.take n.toNat | _ => sorted
    cut.map fun p => outputs Φ c ps noGroup p.2 s.cols

def sameKey (key : List String) (a b : V) : Bool := key.all fun k => a.col k ≠ .null && a.col k = b.col k
def keysOf (sch : List Table) (tbl : String) : List (List String) := ((sch.find? (·.name = tbl)).map (·.keys)).getD []

/-- DO NOTHING gives up at once on a row that another transaction only locks: it does not wait for the lock. -/
def Ins.skips (c : Ctx) (ps : List V) (s : Ins) (l : List Slot) : Bool :=
  s.sets.isNone && l.any fun x => x.com = x.cur && x.cur.any fun x => s.keys.any fun k => sameKey k (outputs Φ c ps noGroup scope0 s.row) x
/-- Another transaction holds a row that has, or will have, one of these keys of `r`. -/
def busy (me : Nat) (keys : List (List String)) (r : V) (l : List Slot) : Bool :=
  l.any fun x => !x.free me && keys.any fun k => x.com.any (sameKey k r) || x.cur.any (sameKey k r)
/-- A conflict on a handled key is settled first; the other unique keys matter only for a row that is really added. -/
def Ins.write (sch : List Table) (c : Ctx) (me : Nat) (now : Tabs) (ps : List V) (s : Ins) : Option (Tabs × List V) :=
  let r := outputs Φ c ps noGroup scope0 s.row
  let keys := s.keys ++ keysOf sch s.tbl
  let l := now s.tbl
  if busy me s.keys r l then none
  else
    let p := fun x => s.keys.any fun k => sameKey k r x
    if l.any (fun x => x.cur.any p) then
      match s.sets with
      | none => some (now, [])
      | some sets =>
        let f := fun x => assign Φ c ps ((scope0.with "" x).with "excluded" r) sets x
        some (now.with s.tbl (l.map fun x => if x.cur.any p then { x with cur := x.cur.map f, own := some me } else x),
          (l.filterMap fun x => if x.cur.any p then x.cur.map f else none).map fun x => outputs Φ c ps noGroup (scope0.with "" x) s.ret)
    else if busy me keys r l || l.any (fun x => x.cur.any fun x => keys.any fun k => sameKey k r x) then none
    else some (now.with s.tbl (l ++ [{ init := r, com := none, cur := some r, own := some me }]), [outputs Φ c ps noGroup (scope0.with "" r) s.ret])
/-- The effect of a statement and its rows, or nothing while it has to wait and when it violates a unique key.
`old` is what the tables held when the statement began and `now` what they hold at the moment it takes effect. -/
def Stmt.exec (sch : List Table) (c : Ctx) (me : Nat) (old now : Tabs) (ps : List V) : Stmt → Option (Tabs × List V)
  | .bare cols _ => some (now, [outputs Φ c ps noGroup scope0 cols])
  | .sel s =>
    if s.lock then
      let p := fun r => s.cond.holds Φ c ps (scope0.with s.alias r) && (!s.skip || c.unknown r)
      if !s.skip && waits me p (old s.tbl) (now s.tbl) then none
      else if s.skip && ((old s.tbl).zip (now s.tbl)).any (fun x => reached me p x.1 x.2 && !x.2.free me) then none
      else some (now.with s.tbl (touch me p some (old s.tbl) (now s.tbl)), answer Φ c ps { s with limit := none } (fun _ => []) (reachedRows me p (old s.tbl) (now s.tbl)))
    else some (now, answer Φ c ps s (fun t => visible me (old t)) (visible me (old s.tbl)))
  | .upd s =>
    let p := fun r => s.cond.holds Φ c ps (scope0.with "" r)
    let f := fun r => assign Φ c ps (scope0.with "" r) s.sets r
    if waits me p (old s.tbl) (now s.tbl) then none
    else some (now.with s.tbl (touch me p (fun r => some (f r)) (old s.tbl) (now s.tbl)),
      (reachedRows me p (old s.tbl) (now s.tbl)).map fun r => outputs Φ c ps noGroup (scope0.with "" (f r)) s.ret)
  | .del s =>
    let p := fun r => s.cond.holds Φ c ps (scope0.with "" r)
    -- The rows that refer to a deleted one go with it, and the statement waits for those as well.
    let q := fun n => refers (links sch n s.tbl) (reachedRows me p (old s.tbl) (now s.tbl))
    if waits me p (old s.tbl) (now s.tbl) || sch.any (fun t => t.name ≠ s.tbl && held me (q t.name) (now t.name)) then none
    else some (fun n => if s.tbl = n then touch me p (fun _ => none) (old n) (now n) else drop me (q n) (now n), [])
  | .ins s => if s.skips Φ c ps (now s.tbl) then some (now, []) else s.write Φ sch c me now ps
/-- The advisory locks a statement takes. They are held to the end of the transaction. -/
def Stmt.locks (c : Ctx) (ps : List V) : Stmt → List V
  | .bare _ l => l.map (·.eval Φ c ps noGroup scope0)
  | .ins s => s.locks.map (·.eval Φ c ps noGroup scope0)
  | _ => []
end

end Platform
