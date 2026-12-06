import { orderCreationKey, readOrderInit } from './factoryQueue';
import { Address, beginCell, contractAddress, loadMessage, storeStateInit } from '@ton/core';
import { createHash } from 'node:crypto';
import { activeOrderAccount, digest, orderCell, requireOrder, verifyOrderTransaction, type OrderTransactionEvidence } from './evidence';
import { canonicalOrderTerms, decodeOrderFactoryData, orderInitialData, parseOrderTerms } from './state';

export const orderJson = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(orderJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + orderJson((value as Record<string, unknown>)[k])).join(',') + '}';
  return JSON.stringify(value);
};
export const orderHash = (value: unknown): string => createHash('sha256').update(orderJson(value)).digest('hex');
export type OrderRelease = { releaseId: string; manifestHash: string; network: string; factory: string; factoryCodeHash: string; orderCodeHash: string };
/** Call only after the service's sole current-manifest validator. Independently
 * bind the order subset to the complete canonical manifest; no manual pins. */
export function bindOrderRelease(manifest: { [key: string]: unknown }): OrderRelease {
  const { manifestHash, ...content } = manifest;
  const contracts = manifest.contracts as Record<string, { address: string; codeHash: string }>, templates = manifest.templates as Record<string, string>;
  const factory = contracts?.SpotOrderFactory;
  requireOrder((manifest.schema === 'tonswap-release-v1' || manifest.schema === 'tonswap-release-v2') && typeof manifestHash === 'string' && /^[a-f0-9]{64}$/.test(manifestHash) && orderHash(content) === manifestHash, 'release hash mismatch');
  requireOrder(typeof manifest.releaseId === 'string' && manifest.releaseId.length > 0 && ['ton:localnet', 'ton:testnet', 'ton:mainnet'].includes(String(manifest.network)), 'release identity missing');
  requireOrder(factory && /^0:[a-f0-9]{64}$/.test(factory.address) && /^[a-f0-9]{64}$/.test(factory.codeHash) && /^[a-f0-9]{64}$/.test(templates?.SpotOrder), 'current order release pins missing');
  return Object.freeze({ releaseId: manifest.releaseId, manifestHash, network: String(manifest.network), factory: factory.address, factoryCodeHash: factory.codeHash, orderCodeHash: templates.SpotOrder });
}
export type OrderGap = { code: string; account: string; lt?: string };
/** One order request the factory accepted: the child it addressed, derived from the factory's pinned child code,
 * the requesting owner and the nonce, and the exact initialization it sent there. Nothing here says the child was
 * initialized or is open; only the child's own current state says that. */
export type OrderCreation = {
  address: string; owner: string; nonce: string; termsBoc: string; termsHash: string;
  /** The factory transaction, the masterchain block that holds it, and the hash of the initialization it emitted. */
  factoryLt: string; factoryHash: string; seqno: number; messageHash: string;
};

/** The order creation one factory transaction made, or null when it made none (another operation, or a request the
 * factory refused). Every factory-side fact is checked: both code pins, the owner's original request, the canonical
 * terms, the child address from its StateInit, the queue key and the unique initialization sent to that child. */
export function factoryOrderCreation(release: OrderRelease, factoryEvidence: OrderTransactionEvidence, seqno: number): OrderCreation | null {
  requireOrder(factoryEvidence.account === release.factory, 'wrong factory');
  const f = verifyOrderTransaction(factoryEvidence), incoming = f.tx.inMessage;
  if (!f.succeeded || !incoming || incoming.body.bits.length < 32 || incoming.body.beginParse().preloadUint(32) !== 0x4f435254) return null;
  const before = activeOrderAccount(f.before, release.factoryCodeHash), after = activeOrderAccount(f.after, release.factoryCodeHash);
  const { code: orderCode } = decodeOrderFactoryData(before.data);
  requireOrder(digest(orderCode) === release.orderCodeHash, 'factory child code mismatch');
  requireOrder(incoming.info.type === 'internal' && !incoming.info.bounced && incoming.info.src.workChain === 0, 'owner request missing');
  const request = incoming.body.beginParse(); requireOrder(request.loadUint(32) === 0x4f435254, 'not current OCRT');
  const queryId = request.loadUintBig(64), nonce = request.loadUintBig(64), requestedTerms = request.loadRef(); request.endParse();
  const owner = incoming.info.src, canonicalTerms = canonicalOrderTerms(requestedTerms, owner, f.tx.now);
  const init = { code: orderCode, data: orderInitialData(Address.parse(release.factory), owner, nonce) };
  const address = contractAddress(0, init).toRawString();
  const matches = [...f.outgoing.values()].filter(raw => {
    const m = loadMessage(raw.beginParse());
    return m.info.type === 'internal' && m.info.dest.toRawString() === address && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x4f494e49;
  });
  requireOrder(matches.length === 1, 'unique emitted initialization missing');
  const emitted = matches[0], message = loadMessage(emitted.beginParse());
  requireOrder(message.info.type === 'internal' && message.info.src.toRawString() === release.factory && !message.info.bounced && message.init, 'factory initialization malformed');
  requireOrder(beginCell().store(storeStateInit(message.init)).endCell().equals(beginCell().store(storeStateInit(init)).endCell()), 'child StateInit mismatch');
  const terms = parseOrderTerms(canonicalTerms), automated = terms.executor?.toRawString() === release.factory;
  const key = orderCreationKey(before.data, after.data, automated, terms.startAt, Address.parse(address));
  readOrderInit(message.body.beginParse(), queryId, key, canonicalTerms);
  return { address, owner: owner.toRawString(), nonce: nonce.toString(), termsBoc: canonicalTerms.toBoc().toString('base64'), termsHash: digest(canonicalTerms),
    factoryLt: f.tx.lt.toString(), factoryHash: f.hash, seqno, messageHash: digest(emitted) };
}

export function creationTerms(creation: OrderCreation) {
  const cell = orderCell(creation.termsBoc); requireOrder(digest(cell) === creation.termsHash, 'creation terms changed');
  return parseOrderTerms(cell);
}
