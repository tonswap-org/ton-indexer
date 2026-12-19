import { describe, expect, it } from 'vitest';
import { currentDlmmSchema } from '../src/currentLedgerSchemas.js';

const route = currentDlmmSchema.shape.route.unwrap();
const address = '0:' + '1'.repeat(64);
const common = { coordinator: address, pool2: address, outputRoot: address, minIntermediateRaw: '1', minOutRaw: '1', hops: [] };
const coordinatorRefusal = { reason: 1, plain: true, amountRaw: '7', coordinatorTransactionHash: 'a'.repeat(64) };

describe('current DLMM route evidence', () => {
  it('requires the refusal record at the coordinator refund stage', () => {
    const refunded = { ...common, stage: 'coordinator-refunded' };
    expect(route.safeParse({ ...refunded, coordinatorRefusal }).success).toBe(true);
    expect(route.safeParse(refunded).success).toBe(false);
  });
  it.each(['pending', 'delivered', 'first-refunded', 'second-refunded'])('rejects a coordinator refusal at stage %s', stage => {
    expect(route.safeParse({ ...common, stage }).success).toBe(true);
    expect(route.safeParse({ ...common, stage, coordinatorRefusal }).success).toBe(false);
  });
});
