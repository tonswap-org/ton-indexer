/** The largest operation-evidence answer: 8 MiB of JSON, the web's read bound (`INDEXER_RESPONSE_BYTES`). An answer
 * that would exceed it is refused with the typed `evidence_too_large` (HTTP 422), never truncated: a truncated graph
 * has incomplete coverage, which no poll can complete, so the operation would never reach an end state. The rows of
 * an operation's evidence are original transactions and only grow, so the refusal is final for that operation. */
export const EVIDENCE_ANSWER_BYTES = 8 * 1024 * 1024;
export const EVIDENCE_TOO_LARGE_MESSAGE = 'The original evidence of this operation is larger than one answer (8 MiB) and is not returned. Reading evidence changes nothing on chain.';

const rowBytes = new WeakMap<object, number>();
/** The JSON length of one returned row, computed once per row object. */
export function evidenceRowBytes(row: object): number {
  let bytes = rowBytes.get(row);
  if (bytes === undefined) { bytes = Buffer.byteLength(JSON.stringify(row)); rowBytes.set(row, bytes); }
  return bytes;
}
/** The exact JSON length of an answer with a `transactions` array, from its envelope and each row's length: the
 * answer is not serialised to learn its size. */
export function evidenceAnswerBytes(response: { transactions: readonly object[] }): number {
  const { transactions, ...envelope } = response;
  return Buffer.byteLength(JSON.stringify({ ...envelope, transactions: [] }))
    + transactions.reduce((sum, row) => sum + evidenceRowBytes(row), 0) + Math.max(0, transactions.length - 1);
}
