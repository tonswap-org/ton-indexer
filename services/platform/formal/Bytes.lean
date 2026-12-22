import Source
/-! Bytes: the message a wallet signs to log in, the key inside a wallet's data cell, and a stored push subscription. -/
set_option linter.unusedSimpArgs false
set_option linter.unusedVariables false
namespace Platform
open Source
abbrev Bytes := List UInt8

/-! ### Numbers of a fixed width -/
/-- The `k` lowest bytes of `n`, the lowest first. -/
def le : Nat → Nat → Bytes
  | 0, _ => []
  | k + 1, n => UInt8.ofNat n :: le k (n / 256)
def be (k n : Nat) : Bytes := (le k n).reverse
@[simp] theorem le_length (k n : Nat) : (le k n).length = k := by induction k generalizing n <;> simp_all [le]
@[simp] theorem be_length (k n : Nat) : (be k n).length = k := by simp [be]
theorem le_inj {k m n : Nat} (hm : m < 256 ^ k) (hn : n < 256 ^ k) (h : le k m = le k n) : m = n := by
  induction k generalizing m n with
  | zero => simp at hm hn; omega
  | succ k ih =>
    simp only [le, List.cons.injEq] at h
    have h1 : m % 256 = n % 256 := by have := congrArg UInt8.toNat h.1; simpa using this
    have h2 := ih (by rw [Nat.pow_succ] at hm; omega) (by rw [Nat.pow_succ] at hn; omega) h.2
    omega
theorem be_inj {k m n : Nat} (hm : m < 256 ^ k) (hn : n < 256 ^ k) (h : be k m = be k n) : m = n := le_inj hm hn (List.reverse_inj.mp h)
/-- `writeInt32BE`: two's complement. -/
def int32 (z : Int) : Nat := (z % 2 ^ 32).toNat

/-! ### The message a wallet signs -/
/-- What one login is about. Text is its UTF-8 bytes. -/
structure Login where
  workchain : Int
  hash : Bytes
  length : Nat
  domain : Bytes
  timestamp : Nat
  payload : Bytes
  deriving DecidableEq
/-- The ranges the source writes: a 32-byte address hash, the true length of the domain, numbers that fit. -/
structure Login.Fit (m : Login) : Prop where
  workchain : -(2 ^ 31) ≤ m.workchain ∧ m.workchain < 2 ^ 31
  hash : m.hash.length = 32
  length : m.length = m.domain.length
  domain : m.domain.length < 2 ^ 32
  timestamp : m.timestamp < 2 ^ 64
def Piece.bytes (m : Login) (inner : Bytes) : Piece → Bytes
  | .text s => s.toUTF8.toList
  | .raw l => l
  | .workchain => be 4 (int32 m.workchain)
  | .hash => m.hash
  | .length => le 4 m.length
  | .domain => m.domain
  | .timestamp => le 8 m.timestamp
  | .payload => m.payload
  | .inner => inner
def message (m : Login) : Bytes := proofMessage.flatMap (Piece.bytes m [])
def outer (m : Login) (inner : Bytes) : Bytes := proofOuter.flatMap (Piece.bytes m inner)
/-- What `proofDigest` returns. -/
def digest (sha : Bytes → Bytes) (m : Login) : Bytes := sha (outer m (sha (message m)))

/-- Different logins are different messages: no two of address, domain, time and challenge share one. -/
theorem message_injective {a b : Login} (ha : a.Fit) (hb : b.Fit) (h : message a = message b) : a = b := by
  simp only [message, proofMessage, List.flatMap_cons, List.flatMap_nil, List.append_nil, Piece.bytes] at h
  replace h := List.append_cancel_left h
  obtain ⟨h1, h⟩ := List.append_inj h (by simp)
  obtain ⟨h2, h⟩ := List.append_inj h (by rw [ha.hash, hb.hash])
  obtain ⟨h3, h⟩ := List.append_inj h (by simp)
  have h3 := le_inj (by have := ha.length; have := ha.domain; omega) (by have := hb.length; have := hb.domain; omega) h3
  obtain ⟨h4, h⟩ := List.append_inj h (by rw [← ha.length, ← hb.length, h3])
  obtain ⟨h5, h6⟩ := List.append_inj h (by simp)
  have h5 := le_inj (by have := ha.timestamp; omega) (by have := hb.timestamp; omega) h5
  have h1 := be_inj (by unfold int32; omega) (by unfold int32; omega) h1
  have h1 : a.workchain = b.workchain := by have := ha.workchain; have := hb.workchain; unfold int32 at h1; omega
  cases a; cases b; simp_all

/-- SHA-256 gives different results for the different texts of `S`. -/
def CollisionFree (sha : Bytes → Bytes) (S : Bytes → Prop) : Prop := ∀ x y, S x → S y → sha x = sha y → x = y
/-- The texts that hashing the login `m` feeds to SHA-256. -/
def Hashed (sha : Bytes → Bytes) (m : Login) (x : Bytes) : Prop := x = message m ∨ x = outer m (sha (message m))
theorem digest_injective {sha : Bytes → Bytes} {a b : Login} (ha : a.Fit) (hb : b.Fit) (hs : CollisionFree sha fun x => Hashed sha a x ∨ Hashed sha b x) (h : digest sha a = digest sha b) : a = b := by
  have h1 := hs _ _ (.inl (.inr rfl)) (.inr (.inr rfl)) h
  simp only [outer, proofOuter, List.flatMap_cons, List.flatMap_nil, List.append_nil, Piece.bytes] at h1
  exact message_injective ha hb (hs _ _ (.inl (.inl rfl)) (.inr (.inl rfl)) (List.append_cancel_left (List.append_cancel_left h1)))
/-- A signature that verifies for a login was made for exactly that login: the same address, domain, time and challenge.
`asked k m` says that the holder of key `k` signed the login `m`; that verified signatures come from there is the
unforgeability of Ed25519. -/
theorem signature_for_one_login {sha : Bytes → Bytes} {verify : Bytes → Bytes → Bytes → Prop} {asked : Bytes → Login → Prop}
    (unforgeable : ∀ d s k, verify d s k → ∃ m, asked k m ∧ m.Fit ∧ d = digest sha m)
    (collisionFree : ∀ k m m', asked k m → m.Fit → m'.Fit → CollisionFree sha fun x => Hashed sha m' x ∨ Hashed sha m x)
    {m : Login} {s k : Bytes} (hm : m.Fit) (h : verify (digest sha m) s k) : asked k m := by
  obtain ⟨m', h1, h2, h3⟩ := unforgeable _ _ _ h
  exact digest_injective hm h2 (collisionFree k m' m h1 h2 hm) h3 ▸ h1

/-! ### The key in a wallet's data cell -/
/-- The bits of a data cell with the key `key` and `other i` in its `i`-th other field. -/
def cellBits (key : List Bool) (other : Nat → List Bool) : Nat → List (Option Nat) → List Bool
  | _, [] => []
  | i, none :: r => key ++ cellBits key other (i + 1) r
  | i, some _ :: r => other i ++ cellBits key other (i + 1) r
/-- For each wallet from V1 to V5R1, what `extractPublicKey` reads after its skip is the key, whatever the other fields are. -/
theorem key_found : ∀ w ∈ wallets, ∀ (key : List Bool) (other : Nat → List Bool), key.length = 256 → (∀ i n, w.2.2[i]? = some (some n) → (other i).length = n) →
    ((cellBits key other 0 w.2.2).drop w.2.1).take 256 = key := by
  intro w hw key other hk ho
  simp only [wallets, List.mem_cons, List.not_mem_nil, or_false] at hw
  rcases hw with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    (have h0 := ho 0; have h1 := ho 1; have h2 := ho 2; simp at h0 h1 h2; simp [cellBits, h0, h1, h2, List.drop_append, List.take_append, hk, List.drop_eq_nil_of_le, List.take_of_length_le])

/-! ### Stored push subscriptions -/
/-- AES-256-GCM under one key: `seal` gives the tag and the ciphertext, `open` checks the tag. -/
structure Gcm where
  sealed : Bytes → Bytes → Bytes × Bytes
  opened : Bytes → Bytes → Bytes → Option Bytes
/-- A 16-byte tag, and what was sealed opens again. -/
structure Gcm.Correct (g : Gcm) : Prop where
  tag : ∀ n m, (g.sealed n m).1.length = 16
  opens : ∀ n m, g.opened n (g.sealed n m).1 (g.sealed n m).2 = some m
/-- `encrypt` of crypto.ts before base64, with the nonce it drew. -/
def encrypted (g : Gcm) (nonce text : Bytes) : Bytes := nonce ++ (g.sealed nonce text).1 ++ (g.sealed nonce text).2
/-- `decrypt` of crypto.ts after base64: `setAuthTag` refuses a tag that is not `authTagLength` long. -/
def decrypted (g : Gcm) (stored : Bytes) : Option Bytes :=
  let tag := (stored.drop cipher.tagFrom).take (cipher.tagTo - cipher.tagFrom)
  if tag.length = cipher.tag then g.opened (stored.take cipher.cut) tag (stored.drop cipher.body) else none
theorem decrypt_encrypt {g : Gcm} (hg : g.Correct) {nonce : Bytes} (hn : nonce.length = cipher.nonce) (text : Bytes) : decrypted g (encrypted g nonce text) = some text := by
  have ht := hg.tag nonce text
  simp only [cipher] at hn
  simp [decrypted, encrypted, cipher, List.drop_append, List.take_append, hn, ht, List.drop_eq_nil_of_le, List.take_of_length_le, hg.opens]
/-- Only what `encrypt` wrote decrypts, and to what it was given. `wrote n m` says that `encrypt` sealed `m` with nonce `n`;
that no other nonce, ciphertext and full tag pass the check is the authenticity of AES-GCM. So a stored value that was
changed or cut in any way, and is not itself one of the values written, is refused. -/
theorem decrypt_only_written {g : Gcm} {wrote : Bytes → Bytes → Prop}
    (authentic : ∀ n t c m, t.length = 16 → g.opened n t c = some m → wrote n m ∧ (t, c) = g.sealed n m)
    {stored text : Bytes} (h : decrypted g stored = some text) : ∃ nonce, wrote nonce text ∧ stored = encrypted g nonce text := by
  unfold decrypted at h; dsimp only at h
  split at h
  next ht =>
    simp only [cipher] at ht h
    obtain ⟨h1, h2⟩ := authentic _ _ _ _ ht h
    refine ⟨_, h1, ?_⟩
    simp only [encrypted, ← h2]
    have : List.drop 28 stored = List.drop 16 (List.drop 12 stored) := by rw [List.drop_drop]
    rw [this, List.append_assoc, List.take_append_drop, List.take_append_drop]
  next => cases h
/-- With fewer bytes than a nonce and a full tag nothing is accepted, whatever AES-GCM does. -/
theorem short_refused (g : Gcm) {stored : Bytes} (h : stored.length < 28) : decrypted g stored = none := by
  unfold decrypted; dsimp only; rw [ite_eq_right]; simp only [cipher, List.length_take, List.length_drop]; omega
end Platform
