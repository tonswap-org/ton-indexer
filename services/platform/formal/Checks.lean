import Bytes
import Returns
/-! What the two gatekeepers guarantee when they return: the check of a wallet's login proof, and the reader of secret files. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source

/-- Arguments of a call. -/
def args (l : List V) : V := l.foldl .push .nil
/-! ### The login proof -/
/-- `verifyTonProof` returns only after every check: the domain with its length, the challenge, the time, the address that
the StateInit gives, the key (from the wallet's data cell, or from its get method when the code is not a known wallet), the
key the request names, and the signature over `proofDigest` of exactly this address and proof. -/
theorem proof_checks {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {v : V} (h : Runs (verifyTonProof.main Φ N ρ) l (.ok v)) :
    let input := ρ "input"; let proof := input.get "proof"; let expected := ρ "expected"
    let address := Φ "Address.parse" (args [input.get "address"])
    let state := Φ "loadStateInit" (args [Φ ".beginParse" (args [Φ "Cell.fromBase64" (args [input.get "walletStateInit"])])])
    let signature := Φ "Buffer.from" (args [proof.get "signature", .str "base64"])
    (proof.get "domain").get "value" = expected.get "domain" ∧ (proof.get "domain").get "lengthBytes" = Φ "Buffer.byteLength" (args [expected.get "domain", .str "utf8"]) ∧
    proof.get "payload" = expected.get "payload" ∧
    (Φ "Number.isSafeInteger" (args [proof.get "timestamp"])).truthy = true ∧ (∀ now time, expected.get "nowSeconds" = .num now → proof.get "timestamp" = .num time → -30 ≤ now - time ∧ now - time ≤ 300) ∧
    (Φ ".equals" (args [Φ "contractAddress" (args [address.get "workChain", state]), address])).truthy = true ∧
    ∃ key, (key = Φ "extractPublicKey" (args [state]) ∨ (Φ "extractPublicKey" (args [state]) = .undef ∨ Φ "extractPublicKey" (args [state]) = .null) ∧ (.ext "expected.resolvePublicKey" (args [Φ ".toRawString" (args [address])]), .ok key) ∈ l) ∧
      key.truthy = true ∧ (Φ ".equals" (args [key, Φ "Buffer.from" (args [input.get "publicKey", .str "hex"])])).truthy = true ∧
      (Φ "signVerify" (args [Φ "proofDigest" (args [address, proof]), signature, key])).truthy = true ∧ v.get "address" = Φ ".toRawString" (args [address]) := by
  have h := returns h
  read [verifyTonProof, S.keeps, S.binds] at h
  obtain ⟨⟨h1, h2⟩, h3, ⟨⟨h4, h5⟩, h6⟩, h7, h⟩ := h
  refine ⟨truth_eq _ _ h1, truth_eq _ _ h2, truth_eq _ _ h3, h4, ?_, h7, ?_⟩
  · intro now time e1 e2
    rw [e1, e2] at h5 h6; simp [less, truth_bool] at h5 h6; omega
  · rcases h with ⟨h8, key, hk, ⟨⟨⟨h9, _⟩, _⟩, h10⟩, _, ⟨_, h11⟩, rfl⟩ | ⟨_, ⟨⟨⟨h9, _⟩, _⟩, h10⟩, _, ⟨_, h11⟩, rfl⟩
    · exact ⟨key, .inr ⟨h8.imp (truth_eq _ _) (truth_eq _ _), hk⟩, h9, h10, h11, by simp; rfl⟩
    · exact ⟨_, .inl rfl, h9, h10, h11, by simp; rfl⟩

def raw (b : Bytes) : V := .ofList (b.map fun x => .num x.toNat)
def utf8 (s : String) : Bytes := s.toUTF8.toList
/-- The login that an address and a proof describe. -/
structure Describes (address proof : V) (m : Login) : Prop where
  workchain : address.get "workChain" = .num m.workchain
  hash : address.get "hash" = raw m.hash
  length : (proof.get "domain").get "lengthBytes" = .num m.length
  domain : ∃ s, (proof.get "domain").get "value" = .str s ∧ m.domain = utf8 s
  timestamp : proof.get "timestamp" = .num m.timestamp
  payload : ∃ s, proof.get "payload" = .str s ∧ m.payload = utf8 s
/-- What the libraries do that the check calls. `proofDigest` is `digest` over the layout read from its source; the rest is
Node and @ton/core. -/
structure Bytewise (Φ : Lib) (sha : Bytes → Bytes) : Prop where
  digest : ∀ a p m, Describes a p m → m.Fit → Φ "proofDigest" (args [a, p]) = raw (digest sha m)
  length : ∀ s, Φ "Buffer.byteLength" (args [.str s, .str "utf8"]) = .num (utf8 s).length
  safe : ∀ v, (Φ "Number.isSafeInteger" (args [v])).truthy = true → ∃ n, v = .num n ∧ n < 2 ^ 53
  address : ∀ t, ∃ w h, (Φ "Address.parse" t).get "workChain" = .num w ∧ (Φ "Address.parse" t).get "hash" = raw h ∧ -(2 ^ 31) ≤ w ∧ w < 2 ^ 31 ∧ h.length = 32
/-- An accepted login was signed by the holder of the wallet's key for this very site, challenge and address, and lately.
`asked k m`: the holder of key `k` signed the login `m` (`unforgeable` is the unforgeability of Ed25519). A signature given
to another site, for another wallet or for another challenge is therefore never accepted here. -/
theorem login_is_genuine {Φ : Lib} {sha : Bytes → Bytes} {asked : V → Login → Prop} (hΦ : Bytewise Φ sha)
    (unforgeable : ∀ d s k, (Φ "signVerify" (args [raw d, s, k])).truthy = true → ∃ m, asked k m ∧ m.Fit ∧ d = digest sha m)
    (collisionFree : ∀ k m m', asked k m → m.Fit → m'.Fit → CollisionFree sha fun x => Hashed sha m' x ∨ Hashed sha m x)
    {N : Nat} {ρ : Env} {l : List (Act × Answer)} {v : V} (h : Runs (verifyTonProof.main Φ N ρ) l (.ok v))
    {domain payload : String} {now : Int} (hd : (ρ "expected").get "domain" = .str domain) (hp : (ρ "expected").get "payload" = .str payload) (ht : (ρ "expected").get "nowSeconds" = .num now) (hnow : 300 ≤ now) (hlen : (utf8 domain).length < 2 ^ 32) :
    let address := Φ "Address.parse" (args [(ρ "input").get "address"])
    let state := Φ "loadStateInit" (args [Φ ".beginParse" (args [Φ "Cell.fromBase64" (args [(ρ "input").get "walletStateInit"])])])
    ∃ key m, asked key m ∧ m.domain = utf8 domain ∧ m.payload = utf8 payload ∧ now - 300 ≤ m.timestamp ∧ m.timestamp ≤ now + 30 ∧
      address.get "workChain" = .num m.workchain ∧ address.get "hash" = raw m.hash ∧ v.get "address" = Φ ".toRawString" (args [address]) ∧
      (Φ ".equals" (args [Φ "contractAddress" (args [address.get "workChain", state]), address])).truthy = true ∧
      (key = Φ "extractPublicKey" (args [state]) ∨ (.ext "expected.resolvePublicKey" (args [Φ ".toRawString" (args [address])]), .ok key) ∈ l) := by
  intro address state
  obtain ⟨h1, h2, h3, h4, h5, h6, key, hk, _, _, hs, hv⟩ := proof_checks h
  obtain ⟨n, hn, hmax⟩ := hΦ.safe _ h4
  obtain ⟨w, a, hw, ha, hw1, hw2, ha1⟩ := hΦ.address (args [(ρ "input").get "address"])
  have hwindow := h5 _ _ ht hn
  let m : Login := { workchain := w, hash := a, length := (utf8 domain).length, domain := utf8 domain, timestamp := n.toNat, payload := utf8 payload }
  have hfit : m.Fit := ⟨⟨hw1, hw2⟩, ha1, rfl, hlen, by simp only [m]; omega⟩
  have hm : Describes address ((ρ "input").get "proof") m := ⟨hw, ha, by rw [h2, hd, hΦ.length], ⟨domain, h1.trans hd, rfl⟩, by rw [hn]; simp only [m]; congr 1; omega, ⟨payload, h3.trans hp, rfl⟩⟩
  rw [hΦ.digest _ _ m hm hfit] at hs
  obtain ⟨m', h7, h8, h9⟩ := unforgeable _ _ _ hs
  have := digest_injective hfit h8 (collisionFree key m' m h7 h8 hfit) h9
  subst this
  exact ⟨key, m, h7, rfl, rfl, by simp only [m]; omega, by simp only [m]; omega, hw, ha, hv, h6, hk.imp id (·.2)⟩

/-! ### Secret files -/
theorem file_checks {Φ : Lib} {N : Nat} {ρ : Env} {l : List (Act × Answer)} {v : V} (h : Runs (readSecretFile.main Φ N ρ) l (.ok v)) :
    let C := (ρ "fs").get "constants"; let big := V.nil.put "bigint" (.bool true)
    ∃ fd before uid after named, (Φ "isAbsolute" (args [ρ "path"])).truthy = true ∧
      (.ext "fs.openSync" (args [ρ "path", Φ "|" (args [Φ "|" (args [C.get "O_RDONLY", C.get "O_NOFOLLOW"]), C.get "O_NONBLOCK"])]), .ok fd) ∈ l ∧
      (.ext "fs.fstatSync" (args [fd, big]), .ok before) ∈ l ∧ (.ext "process.getuid" .nil, .ok uid) ∈ l ∧
      (.ext "fs.fstatSync" (args [fd, big]), .ok after) ∈ l ∧ (.ext "fs.lstatSync" (args [ρ "path", big]), .ok named) ∈ l ∧
      (Φ ".isFile" (args [before])).truthy = true ∧ (Φ ".isFile" (args [named])).truthy = true ∧ uid ≠ .undef ∧ before.get "uid" = Φ "BigInt" (args [uid]) ∧ before.get "nlink" = .num 1 ∧
      Φ "&" (args [before.get "mode", .num 0o077]) = .num 0 ∧ (∀ n, before.get "size" = .num n → 1 ≤ n) ∧
      (∀ f ∈ ["dev", "ino", "uid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"], before.get f = after.get f ∧ before.get f = named.get f) ∧
      ∃ bytes length, length = Φ "Number" (args [before.get "size"]) ∧ (.ext "TextDecoder.decode" (args [Φ ".subarray" (args [bytes, .num 0, length])]), .ok v) ∈ l ∧
        (Φ ".includes" (args [v, .str "\x00"])).truthy = false := by
  have h := returns h
  read [readSecretFile, S.keeps, S.binds] at h
  obtain ⟨⟨h1, _⟩, fd, hfd, before, hb, uid, hu, ⟨⟨⟨⟨⟨⟨h2, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩, _⟩, ρ', hρ, after, ha, named, hn, ⟨⟨h8, h9⟩, hi⟩, text, ht, h10, _, h⟩ := h
  have e1 : ρ' "fd" = fd := by rw [hρ _ (by simp) (by simp)]; simp
  have e2 : ρ' "path" = ρ "path" := by rw [hρ _ (by simp) (by simp)]; simp
  have e3 : ρ' "r_2" = before := by rw [hρ _ (by simp) (by simp)]; simp
  rw [e1] at ha; rw [e2] at hn; rw [e3] at h8 hi
  have hv : v = text := by rcases h with ⟨_, _, h⟩ | ⟨_, h⟩ <;> exact h
  subst hv
  refine ⟨fd, before, uid, after, named, h1, hfd, hb, hu, ha, hn, h2, h9, ?_, truth_eq _ _ h4, truth_eq _ _ h5, truth_eq _ _ h6, ?_, ?_, _, _, truth_eq _ _ h8, ht, h10⟩
  · rintro rfl; simp [strictEq, truth_bool] at h3
  · intro n e; rw [e] at h7; simp [less, truth_bool] at h7; omega
  · obtain ⟨⟨⟨⟨⟨⟨⟨⟨a1, b1⟩, a2, b2⟩, a3, b3⟩, a4, b4⟩, a5, b5⟩, a6, b6⟩, a7, b7⟩, a8, b8⟩ := hi
    intro f hf; simp only [List.mem_cons, List.not_mem_nil, or_false] at hf
    rcases hf with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;> exact ⟨truth_eq _ _ ‹_›, truth_eq _ _ ‹_›⟩
end Platform
