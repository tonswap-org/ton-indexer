import Lean
import World
import Numbered
/-! Runs the statements of the generated file in the model, for test/formal/replay.ts: one case a line, as JSON. The library
functions, which the proofs leave open, are here what PostgreSQL has under these names. -/
open Lean (Json)
open Platform

def pad (n : Nat) (s : String) : String := "".pushn '0' (n - s.length) ++ s
/-- Year, month and day of a day number since 1970, and the parts of a moment in microseconds. -/
def civil (day : Int) : Int × Int × Int :=
  let z := day + 719468
  let era := z.fdiv 146097
  let doe := z - era * 146097
  let yoe := (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
  let doy := doe - (365 * yoe + yoe / 4 - yoe / 100)
  let mp := (5 * doy + 2) / 153
  let m := if mp < 10 then mp + 3 else mp - 9
  (yoe + era * 400 + (if m ≤ 2 then 1 else 0), m, doy - (153 * mp + 2) / 5 + 1)
def clockText (t : Int) (between : String) : String × String :=
  let day := t.fdiv 86400000000
  let rest := t - day * 86400000000
  let (y, m, d) := civil day
  let two := fun (n : Int) => pad 2 (toString n)
  (s!"{pad 4 (toString y)}-{two m}-{two d}{between}{two (rest / 3600000000)}:{two (rest / 60000000 % 60)}:{two (rest / 1000000 % 60)}", pad 6 (toString (rest % 1000000)))
/-- A moment as text, with the digits of its fraction that are not trailing zeros. -/
def timeText (t : Int) (between zone : String) : String :=
  let (head, micros) := clockText t between
  let digits := String.ofList (micros.toList.reverse.dropWhile (· == '0')).reverse
  head ++ (if digits.isEmpty then "" else "." ++ digits) ++ zone
def rowJson : V → V
  | .cons k (.time t) r => .cons k (.str (timeText t "T" "+00:00")) (rowJson r)
  | .cons k v r => .cons k v (rowJson r)
  | v => v

def library : Lib := fun f a => match f, a.toList with
  | "::text", [.time t] => .str (timeText t " " "+00")
  | "::text", [.num n] => .str (toString n)
  | "::boolean", [.str "true"] => .bool true
  | "::boolean", [.str "false"] => .bool false
  | "->>", [o, .str k] => match o.get k with | .str s => .str s | .bool b => .str (toString b) | .num n => .str (toString n) | .undef | .null => .null | _ => .str "?->>"
  | "to_jsonb", [r] => if r = .null then .null else rowJson r
  | "-", [.time a, .time b] => .num (a - b)
  | "epoch", [.num n] => .num n
  | "floor", [.num n] => .str (toString (n.fdiv 1000000))
  | "date_trunc", [.str "second", .time t] => .time (t.fdiv 1000000 * 1000000)
  | "at time zone UTC", [v] => v
  | "to_char", [.time t, .str "YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\""] => let (head, micros) := clockText t "T"; .str (head ++ "." ++ micros ++ "Z")
  | "hashtextextended", [a, b] => .cons "key" a (.cons "seed" b .nil)
  | f, l => if l.contains .null then .null else if "::".isPrefixOf f && l.length == 1 then l.headD .null else .str s!"?{f}"

/-- A value and its JSON: `{"t"}` is a moment, `{"o"}` an object, `{"l"}` a list and `{"u"}` undefined. -/
partial def read (j : Json) : V := match j with
  | .null => .null
  | .bool b => .bool b
  | .str s => .str s
  | .num n => .num n.mantissa
  | .arr _ => .str "?array"
  | .obj _ =>
    if let .ok (.num t) := j.getObjVal? "t" then .time t.mantissa
    else if let .ok (.arr l) := j.getObjVal? "o" then l.foldr (fun p r => match p with | .arr #[.str k, v] => .cons k (read v) r | _ => .str "?entry") .nil
    else if let .ok (.arr l) := j.getObjVal? "l" then V.ofList (l.toList.map read)
    else .undef
partial def entries : V → List (String × V)
  | .cons k v r => (k, v) :: entries r
  | _ => []
partial def write : V → Json
  | .undef => .mkObj [("u", (1 : Int))]
  | .null | .nan => .null
  | .bool b => .bool b
  | .num n => .num ⟨n, 0⟩
  | .str s => .str s
  | .time t => .mkObj [("t", .num ⟨t, 0⟩)]
  | .nil => .mkObj [("l", .arr #[])]
  | v => let l := entries v; if l.all (·.1.isEmpty) then .mkObj [("l", .arr (l.map (write ·.2)).toArray)] else .mkObj [("o", .arr (l.map fun p => .arr #[.str p.1, write p.2]).toArray)]

def field (j : Json) (f : String) : Json := (j.getObjVal? f).toOption.getD .null
def items (j : Json) : List Json := (j.getArr?.toOption.getD #[]).toList
def int (j : Json) : Int := match j with | .num n => n.mantissa | _ => 0
/-- The tables of a case, every row committed. -/
def tables (j : Json) : Tabs :=
  let all := Source.schema.map fun t => (t.name, (items (field j t.name)).map fun r => let v := read r; (⟨v, some v, some v, none⟩ : Slot))
  fun n => (all.lookup n).getD []
/-- What a transaction sends. -/
structure Asked where
  stmt : Stmt
  ps : List V
  ctx : Ctx
/-- A statement with its parameters and moments; `rows` lists the rows for which the open question is true. -/
def sent (j : Json) : Asked :=
  let rows := (items (field j "unknown")).map read
  ⟨Numbered.statements.getD (int (field j "n")).toNat (.bare [] []), (items (field j "ps")).map read, ⟨int (field j "now"), int (field j "clock"), fun r => rows.any fun k => r.col "id" = k⟩⟩
def Asked.run (s : Asked) (me : Nat) (old now : Tabs) : Option (Tabs × List V) := s.stmt.exec library Source.schema s.ctx me old now s.ps
def Asked.locks (s : Asked) : List V := s.stmt.locks library s.ctx s.ps
def side (T : Tabs) (view : Slot → Option V) : Json := .mkObj (Source.schema.map fun t => (t.name, .arr (((T t.name).filterMap view).map write).toArray))

/-- One statement alone, or two transactions: the first sends its statement, then the second does. `early` is what the second
does while the first is still open, `late` what it does after the first has ended; either is null when it cannot. -/
def answer (j : Json) : Json :=
  let T := tables (field j "tables")
  let s := sent (field j "first")
  let result := fun (rows : List V) (d : Db) => Json.mkObj [("rows", .arr (rows.map write).toArray), ("tables", side d.tabs (·.com))]
  match s.run 1 T T with
  | none => .null
  | some (T1, rows) =>
    let d : Db := (⟨T, fun _ => none, fun _ => 0, []⟩ : Db).effect T1 (s.locks) 1
    match j.getObjVal? "second" with
    | .error _ => result rows (d.commit 1 1)
    | .ok other =>
      let u := sent other
      let finish := fun (d : Db) => if field j "end" == .str "commit" then d.commit 1 1 else d.rollback 1
      let act := fun (now : Db) (after : Db → Db) =>
        if u.locks.all fun k => now.adv k = none || now.adv k = some 2 then
          match u.run 2 d.tabs now.tabs with
          | some (T2, rows) => result rows (after ((now.effect T2 u.locks 2).commit 2 2))
          | none => .null
        else .null
      .mkObj [("early", act d finish), ("late", act (finish d) id)]

partial def loop (input output : IO.FS.Stream) : IO Unit := do
  let line ← input.getLine
  if line.isEmpty then return
  match Json.parse line with
  | .ok j => output.putStrLn (answer j).compress
  | .error e => output.putStrLn (Json.mkObj [("error", .str e)]).compress
  output.flush
  loop input output
def main : IO Unit := do loop (← IO.getStdin) (← IO.getStdout)
