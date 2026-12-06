import type { RawTransaction } from '../data/dataSource';
import type { LedgerStateSnapshot } from './archive';
import type { LedgerEvidenceRef } from './types';

export type MarketNode = {
  account: string; raw: RawTransaction;
  before?: LedgerStateSnapshot | null; after?: LedgerStateSnapshot | null;
};
export type MarketDependency = {
  account: string; generation: string; historyComplete: boolean;
  headLt: string; headHash: string; checkedThrough: string;
};
export type MarketCandidate = {
  id: string; acceptance: LedgerEvidenceRef;
  status: 'settled' | 'refunded' | 'unresolved'; issues: string[];
  observationId: string | null;
};
