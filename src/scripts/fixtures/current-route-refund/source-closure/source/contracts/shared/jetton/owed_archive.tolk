tolk 1.5.0

import "@stdlib/exotic-cells"
import "../utils/error_codes"

// A mutable sparse tree: consumed leaves remain consumed across future appends.
// A full uint64 index space fails closed; it never wraps or recycles a claim ID.
const OWED_ARCHIVE_LIMIT = 18446744073709551616
const OWED_ARCHIVE_MAX_COINS = (1 << 120) - 1
// Start with the empty leaf (tag 0), then hash two equal children (tag 3) 64 times.
const OWED_ARCHIVE_EMPTY_ROOT = 0x28c18d0efa62d074f4ab1c6a3cc0e2347c93bff95e4fb6afdbc92a11dbab86fa

struct OwedArchive {
    count: uint65
    root: uint256
    total: coins
    frontier: map<uint8, uint256>
}
fun owed_archive_empty_hash(): int { return beginCell().storeUint(0, 8).hash(); }
fun owed_archive_pair(tag: builder, left: int, right: int): int {
    return tag.storeUint(left, 256).storeUint(right, 256).hash();
}
fun owed_archive_leaf(slot: uint8, id: uint64, owner: address, amount: coins): int {
    return beginCell().storeUint(1, 8).storeAddress(contract.getAddress()).storeUint(slot, 8)
        .storeUint(id, 64).storeAddress(owner).storeUint(amount, 120).hash();
}
fun owed_archive_consumed(slot: uint8, id: uint64): int {
    return beginCell().storeUint(2, 8).storeAddress(contract.getAddress()).storeUint(slot, 8).storeUint(id, 64).hash();
}
fun owed_archive_bit_length(value: int): int asm "UBITSIZE"

fun OwedArchive.append(mutate self, slot: uint8, owner: address, amount: coins): uint64 {
    assert (self.count < OWED_ARCHIVE_LIMIT && amount > 0 && self.total <= OWED_ARCHIVE_MAX_COINS - amount) throw ERR_OWED_ARCHIVE_PROOF;
    val id = self.count as uint64;
    val pairTag = beginCell().storeUint(3, 8);
    var node = owed_archive_leaf(slot, id, owner, amount);
    var zero = owed_archive_empty_hash();
    // Adding one flips the trailing ones and the first zero above them.
    val carry = owed_archive_bit_length(id ^ (id + 1)) - 1;
    var level = 0;
    repeat (carry) {
        node = owed_archive_pair(pairTag, self.frontier.mustGet(level as uint8), node);
        zero = owed_archive_pair(pairTag, zero, zero);
        level += 1;
    }
    var index = id >> carry;
    // At a power of two the carry merged every occupied subtree. A full tree needs no frontier.
    if (index == 0) { self.frontier = []; }
    if (carry < 64) { self.frontier.set(carry as uint8, node as uint256); }
    repeat (owed_archive_bit_length(index)) {
        node = (index & 1) == 0 ? owed_archive_pair(pairTag, node, zero)
            : owed_archive_pair(pairTag, self.frontier.mustGet(level as uint8), node);
        zero = owed_archive_pair(pairTag, zero, zero);
        index >>= 1;
        level += 1;
    }
    repeat (64 - level) {
        node = owed_archive_pair(pairTag, node, zero);
        zero = owed_archive_pair(pairTag, zero, zero);
    }
    self.root = node as uint256; self.count += 1; self.total += amount; return id;
}
fun owed_archive_proof_step(proof: cell, last: bool): (int, cell?) {
    var (s, exotic) = proof.beginParseSpecial();
    assert (!exotic && s.remainingBitsCount() == 257) throw ERR_OWED_ARCHIVE_PROOF;
    val sibling = s.loadUint(256); val tail = s.loadMaybeRef(); s.assertEnd();
    assert ((tail == null) == last) throw ERR_OWED_ARCHIVE_PROOF;
    return (sibling, tail);
}
fun OwedArchive.consume(mutate self, slot: uint8, id: uint64, owner: address, amount: coins, proof: cell) {
    assert (id < self.count && amount > 0 && amount <= self.total) throw ERR_OWED_ARCHIVE_PROOF;
    val pairTag = beginCell().storeUint(3, 8);
    var old = owed_archive_leaf(slot, id, owner, amount); var next = owed_archive_consumed(slot, id);
    // The highest differing bit selects the occupied subtree containing id.
    val frontierLevel = owed_archive_bit_length(id ^ self.count) - 1;
    var changed = 0;
    var cursor = id; var step = proof; var level = 0;
    repeat (64) {
        if (level == frontierLevel) { changed = next; }
        val (sibling, tail) = owed_archive_proof_step(step, level == 63);
        if ((cursor & 1) == 0) {
            old = owed_archive_pair(pairTag, old, sibling);
            next = owed_archive_pair(pairTag, next, sibling);
        } else {
            old = owed_archive_pair(pairTag, sibling, old);
            next = owed_archive_pair(pairTag, sibling, next);
        }
        if (tail != null) { step = tail!; }
        cursor >>= 1; level += 1;
    }
    assert (old == self.root) throw ERR_OWED_ARCHIVE_PROOF;
    if (frontierLevel < 64) { self.frontier.set(frontierLevel as uint8, changed as uint256); }
    self.root = next as uint256; self.total -= amount;
}
