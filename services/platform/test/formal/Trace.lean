import Lean
import Numbered
/-! Runs the programs that scripts/formal reads from the source, one action at a time, for test/formal/programs.test.ts. Every
action, every library call and every place where an expression may throw is a question to the test, a line of JSON, and the
next line is the answer. An object of the library is `{b: number}` on the wire: the test keeps it. -/
open Lean (Json)
open Platform

/-- An object of the library: its number, then the fields a program reads, or as many entries as a buffer has bytes. -/
def object (id : Int) (fields : V) (size : Nat) : V := .cons "#" (.num id) ((List.range (size - 1)).foldl (fun r _ => .cons "" .null r) fields)
partial def read (j : Json) : V := match j with
  | .null => .null
  | .bool b => .bool b
  | .str s => .str s
  | .num n => .num n.mantissa
  | .arr _ => .undef
  | .obj _ =>
    let int (f : String) := (j.getObjValAs? Int f).toOption
    let fields := match j.getObjVal? "o" with | .ok (.arr l) => l.foldr (fun p r => match p with | .arr #[.str k, v] => .cons k (read v) r | _ => r) .nil | _ => .nil
    if let some t := int "t" then .time t
    else if let some id := int "b" then object id fields ((int "size").getD 0).toNat
    else if let .ok (.str n) := j.getObjVal? "n" then .num (n.toInt?.getD 0)
    else if let .ok (.arr l) := j.getObjVal? "l" then V.ofList (l.toList.map read)
    else if (j.getObjVal? "o").isOk then fields
    else if (j.getObjVal? "nan").isOk then .nan
    else .undef
partial def entries : V → List (String × V)
  | .cons k v r => (k, v) :: entries r
  | _ => []
partial def write : V → Json
  | .undef => .mkObj [("u", (1 : Int))]
  | .nan => .mkObj [("nan", (1 : Int))]
  | .null => .null
  | .bool b => .bool b
  | .num n => if n.natAbs < 9007199254740992 then .num ⟨n, 0⟩ else .mkObj [("n", .str (toString n))]
  | .str s => .str s
  | .time t => .mkObj [("t", .num ⟨t, 0⟩)]
  | .nil => .mkObj [("l", .arr #[])]
  | .cons "#" (.num id) _ => .mkObj [("b", .num ⟨id, 0⟩)]
  | v => let l := entries v; if l.all (·.1.isEmpty) then .mkObj [("l", .arr (l.map (write ·.2)).toArray)] else .mkObj [("o", .arr (l.map fun p => .arr #[.str p.1, write p.2]).toArray)]

def exchange (j : Json) : IO Json := do
  let output ← IO.getStdout
  output.putStrLn j.compress; output.flush
  return (Json.parse (← (← IO.getStdin).getLine)).toOption.getD .null
unsafe def askNow (f : String) (a : V) : V := unsafeBaseIO do
  match ← (exchange (.mkObj [("fn", .str f), ("a", write a)])).toBaseIO with | .ok j => return read j | .error _ => return .undef
/-- The library, answered by the test with the real functions. -/
@[implemented_by askNow] opaque ask (f : String) (a : V) : V

def answered (j : Json) : Answer := match j.getObjVal? "error" with | .ok e => .error (read e) | .error _ => .ok (read ((j.getObjVal? "ok").toOption.getD .null))
def Ctl.name : Ctl → String | .begin => "begin" | .commit => "commit" | .rollback => "rollback"
partial def follow : Proc → IO Json
  | .stop => return .mkObj [("stopped", .bool true)]
  | .done (.ok v) => return .mkObj [("done", write v)]
  | .done (.error e) => return .mkObj [("thrown", write e)]
  | .act a k => do
    let question := match a with
      | .ext f a => Json.mkObj [("call", .str f), ("a", write a)]
      | .sql s ps => .mkObj [("sql", .num ⟨(Numbered.statements.toList.idxOf? s).getD 9999, 0⟩), ("ps", .arr (ps.map write).toArray)]
      | .ctl c => .mkObj [("ctl", .str (Ctl.name c))]
    follow (k (answered (← exchange question)))
partial def loop : IO Unit := do
  let line ← (← IO.getStdin).getLine
  if line.isEmpty then return
  let j := (Json.parse line).toOption.getD .null
  let env := entries (read ((j.getObjVal? "env").toOption.getD .null))
  let some s := Numbered.programs.lookup ((j.getObjValAs? String "run").toOption.getD "") | throw (.userError "No such program")
  let output ← IO.getStdout
  output.putStrLn (← follow (s.main ask 1000 fun x => (env.lookup x).getD .undef)).compress; output.flush
  loop
def main : IO Unit := loop
