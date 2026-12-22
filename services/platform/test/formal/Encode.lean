import Lean
import Bytes
/-! Runs the byte layouts of formal/Bytes.lean for test/formal/bytes.test.ts: one question a line, as JSON, bytes in hex. -/
open Lean (Json)
open Platform

def digit (n : Nat) : Char := if n < 10 then Char.ofNat (48 + n) else Char.ofNat (87 + n)
def hex (l : Bytes) : String := String.ofList (l.flatMap fun b => [digit (b.toNat / 16), digit (b.toNat % 16)])
def value (c : Char) : Nat := if c.toNat < 58 then c.toNat - 48 else c.toNat - 87
def unhex : List Char → Bytes
  | a :: b :: r => UInt8.ofNat (value a * 16 + value b) :: unhex r
  | _ => []
def str (j : Json) (f : String) : String := (j.getObjValAs? String f).toOption.getD ""
def num (j : Json) (f : String) : Int := (j.getObjValAs? Int f).toOption.getD 0
def bytes (j : Json) (f : String) : Bytes := unhex (str j f).toList
def bits (s : String) : List Bool := s.toList.map (· == '1')

/-- Shows what `decrypted` gives to AES-GCM: the nonce, the tag and the ciphertext. -/
def parts : Gcm := ⟨fun _ _ => ([], []), fun n t c => some (n ++ t ++ c ++ be 4 n.length ++ be 4 t.length)⟩
def answer (j : Json) : Json := match str j "op" with
  | "message" => .str (hex (message ⟨num j "workchain", bytes j "hash", (num j "length").toNat, (str j "domain").toUTF8.toList, (num j "timestamp").toNat, (str j "payload").toUTF8.toList⟩))
  | "outer" => .str (hex (outer ⟨0, [], 0, [], 0, []⟩ (bytes j "inner")))
  | "sealed" => .str (hex (encrypted ⟨fun _ _ => (bytes j "tag", bytes j "body"), fun _ _ _ => none⟩ (bytes j "nonce") []))
  | "opened" => match decrypted parts (bytes j "stored") with | some l => .str (hex l) | none => .null
  | "key" => match Source.wallets.find? (·.1 == str j "wallet") with
    | some (_, skip, _) => .str (String.ofList (((bits (str j "bits")).drop skip |>.take 256).map fun b => if b then '1' else '0'))
    | none => .null
  | "wallets" => .arr (Source.wallets.map fun w => .str w.1).toArray
  | op => .mkObj [("error", .str op)]
partial def loop (input output : IO.FS.Stream) : IO Unit := do
  let line ← input.getLine
  if line.isEmpty then return
  output.putStrLn (match Json.parse line with | .ok j => answer j | .error e => .mkObj [("error", .str e)]).compress
  output.flush
  loop input output
def main : IO Unit := do loop (← IO.getStdin) (← IO.getStdout)
