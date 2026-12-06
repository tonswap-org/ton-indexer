import assert from 'node:assert/strict';
import { Address } from '@ton/core';
import { canonicalLedgerHash } from '../../ledger/normalize';
import { t3Burn, t3Delivery } from '../../ledger/currentT3Wire';
import { INTERNAL, tokenWire } from '../../ledger/wire';
import type { ProjectionInput } from '../../ledger/project';
import type { LedgerEvent } from '../../ledger/types';

/** A consumer identifies one physical token movement by its single transaction
 * at the token wallet and, for a debit, by the outgoing message that carried it
 * (web services/tax/sourceMovement.ts). Every movement names each transaction
 * once. A token debit's message index must select, decoded from the original
 * body, the internal transfer of exactly the debited amount, or for T3 the
 * original (attempt 0) wallet transfer or burn. Not for current DLMM cash legs,
 * which name only their debit and credit transactions. */
export function assertPhysicalMovementEvidence(label: string, input: ProjectionInput, events: readonly LedgerEvent[]) {
    const t3Roots = new Map([...input.t3Hubs?.values() ?? []].map(hub => [hub.root, hub]));
    const identities = new Set<string>();
    let movements = 0, t3Debits = 0;
    for (const event of events)
        for (const m of event.movements) {
            const where = `${label}: ${event.kind} ${m.id}`, refs = m.evidence.transactions ?? [];
            movements++;
            assert.equal(new Set(refs.map(r => `${r.account}:${r.lt}`)).size, refs.length, `${where}: a movement names each physical transaction once`);
            if (m.asset.kind !== 'jetton')
                continue;
            const local = refs.filter(r => r.account === m.asset.wallet);
            assert.equal(local.length, 1, `${where}: exactly one transaction at the token wallet`);
            if (m.direction === 'in') {
                const identity = JSON.stringify([local[0].account, local[0].lt, m.asset.id, 'credit']);
                assert(!identities.has(identity), `${where}: one wallet transaction credits an asset once`);
                identities.add(identity);
                continue;
            }
            const index = m.evidence.messageIndex;
            assert(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0, `${where}: a token debit names its outgoing message index`);
            const identity = JSON.stringify([local[0].account, local[0].lt, m.asset.id, 'debit', index]);
            assert(!identities.has(identity), `${where}: one outgoing message is debited once`);
            identities.add(identity);
            const raw = input.chains.get(local[0].account)?.transactions.find(t => t.lt === local[0].lt && canonicalLedgerHash(t.hash) === canonicalLedgerHash(local[0].hash));
            assert(raw, `${where}: the debiting wallet transaction is projected history`);
            const message = raw.outMessages[index], hub = t3Roots.get(m.asset.master!);
            if (!hub) {
                const wire = tokenWire(message);
                assert(wire?.op === INTERNAL, `${where}: outgoing message ${index} is a token internal transfer`);
                assert.equal(wire.amountRaw, m.amountRaw, `${where}: the message carries the debited amount`);
                assert.equal(wire.owner, m.source, `${where}: from the debited owner`);
                continue;
            }
            const attempt = t3Delivery(message) ?? t3Burn(message);
            assert(attempt, `${where}: outgoing message ${index} is a T3 wallet transfer or burn`);
            assert.equal(String(attempt.amount), m.amountRaw, `${where}: the message carries the debited amount`);
            assert.equal(attempt.attempt, 0n, `${where}: the original attempt, not a retry`);
            assert.equal(attempt.originLt, BigInt(raw.lt), `${where}: dispatched by this transaction`);
            assert.equal(attempt.owner, m.source, `${where}: from the debited owner`);
            assert.equal(attempt.burn, m.evidence.kind === 't3_burn', `${where}: burn and transfer keep their own kind`);
            assert.equal(t3Burn(message) !== null, attempt.burn, `${where}: a burn travels to the hub as a burn`);
            const destination = Address.parse(message.destination!).toRawString();
            assert.equal(destination === hub.address, attempt.burn, `${where}: only a burn is addressed to the hub`);
            assert.equal(m.destination, attempt.burn ? hub.address : attempt.recipient, `${where}: recorded destination`);
            t3Debits++;
        }
    return { movements, t3Debits };
}
