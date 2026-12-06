import type { CurrentDlmmMarketProjection, CurrentDlmmMarketObservation, CurrentDlmmMarketCandidate } from './currentDlmmMarketTypes';
import { validateCurrentDlmmMarketProjection, validateCurrentDlmmMarketObservation, validateCurrentDlmmMarketCandidate } from './currentDlmmMarketProjection';
import { verifyCurrentT3Transaction } from './currentDlmmPhysical';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Network } from '../models';
import type { LedgerEvidenceRef } from './types';
import { releaseLedgerLock, type LedgerSqlPool } from './store';
import type { MarketDependency, MarketCandidate } from './marketTypes';

export class MarketCursorError extends Error {}
export class MarketPublicationConflict extends Error {}
export type MarketGeneration = { generation: string; fingerprint: string; publishedAt: string };
export type MarketQuery = { from?: number; to?: number; limit?: number; cursor?: string; generation?: string };
export type StoredMarketProjection = CurrentDlmmMarketProjection;
type CoverageMetadata<P extends StoredMarketProjection> = P extends StoredMarketProjection ? Omit<P, 'observations' | 'candidates'> & { candidateCounts: Record<MarketCandidate['status'], number>; totalObservations: number } : never;
export type MarketCoverage<P extends StoredMarketProjection = StoredMarketProjection> = MarketGeneration & CoverageMetadata<P>;
export type MarketPage<P extends StoredMarketProjection = StoredMarketProjection> = { network: Network; pool: string; observations: P['observations']; nextCursor: string | null; coverage: MarketCoverage<P> | null };
export type MarketCandidatePage<P extends StoredMarketProjection = StoredMarketProjection> = { network: Network; pool: string; candidates: P['candidates']; nextCursor: string | null; coverage: MarketCoverage<P> | null };
type Cursor = { schema: 'dlmm-market-cursor-v1'; kind: 'observations' | 'candidates'; network: Network; pool: string; generation: string; from: number | null; to: number | null; utime: number; id: string };
const RAW = /^(?:0|-1):[a-f0-9]{64}$/;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const COINS_MAX = (1n << 120n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;
function invalid(label: string): never { throw new Error(`Invalid market projection: ${label}`); }
function object(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== keys.sort().join(',')) invalid(label);
}
function array(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value) || Array.from({ length: value.length }, (_, i) => i).some(i => !Object.hasOwn(value, i))) invalid(label);
}
function strings(value: unknown, label: string) {
  array(value, label);
  if (value.some(v => typeof v !== 'string' || !v.length || v.length > 512) || new Set(value).size !== value.length) invalid(label);
}
function address(value: unknown, label: string): asserts value is string { if (typeof value !== 'string' || !RAW.test(value)) invalid(label); }
function hash(value: unknown, label: string): asserts value is string { if (typeof value !== 'string' || !HASH.test(value)) invalid(label); }
function id(value: unknown, label: string): asserts value is string { if (typeof value !== 'string' || !value || value.length > 512 || /[\s\x00-\x1f]/.test(value)) invalid(label); }
function time(value: unknown, label: string): asserts value is number { if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 253402300799) invalid(label); }
function atomic(value: unknown, label: string, positive = false, max = COINS_MAX): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 37) invalid(label);
  const n = BigInt(value); if (n > max || (positive && n === 0n)) invalid(label); return n;
}
function iso(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid(label);
}
function ref(value: LedgerEvidenceRef, label: string) {
  object(value, ['account', 'lt', 'hash', 'utime'], label); address(value.account, label); hash(value.hash, label); atomic(value.lt, label, true, UINT64_MAX); time(value.utime, label);
}
function stable(value: unknown): unknown {
  if(Array.isArray(value)) return value.map(stable);
  if(value && typeof value==='object') return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)]));
  return value;
}
function dependencyCoverage(values: MarketDependency[], pool: string, historyComplete: boolean) {
  array(values,'dependencies'); const dependencies=new Map<string,MarketDependency>();
  for(const dep of values) {
    object(dep,['account','generation','historyComplete','headLt','headHash','checkedThrough'],'dependency'); address(dep.account,'dependency account');
    if(typeof dep.generation!=='string' || !UUID.test(dep.generation) || typeof dep.historyComplete!=='boolean') invalid('dependency generation');
    atomic(dep.headLt,'dependency LT',false,UINT64_MAX); hash(dep.headHash,'dependency head'); if(dep.headLt==='0' && dep.headHash!=='0'.repeat(64)) invalid('empty dependency head'); iso(dep.checkedThrough,'dependency checked through');
    if(dependencies.has(dep.account)) invalid('duplicate dependency'); dependencies.set(dep.account,dep);
  }
  if(!dependencies.has(pool) || historyComplete && values.some(dep=>!dep.historyComplete)) invalid('dependency coverage');
  return dependencies;
}
/** Validate canonical physical evidence; this does not replace the on-chain projector. */
export function validateMarketProjection(value: StoredMarketProjection): void {
  if (value?.schema !== 'dlmm-market-ledger-v2') invalid('schema');
  strings(value.issues,'issues'); dependencyCoverage(value.dependencies,value.binding.pool,value.historyComplete);
  array(value.observations,'observations'); array(value.candidates,'candidates');
  for(const candidate of value.candidates) { ref(candidate.acceptance,'candidate acceptance'); strings(candidate.issues,'candidate issues'); }
  validateCurrentDlmmMarketProjection(value);
}
function canonicalProjection<P extends StoredMarketProjection>(input: P): P {
  const value=structuredClone(input); validateMarketProjection(value);
  value.dependencies.sort((a,b)=>a.account.localeCompare(b.account)); value.observations.sort((a,b)=>a.id.localeCompare(b.id)); value.candidates.sort((a,b)=>a.id.localeCompare(b.id)); value.issues.sort();
  for(const c of value.candidates) c.issues.sort();
  return stable(value) as P;
}
export function marketProjectionFingerprint(projection: StoredMarketProjection): string { return createHash('sha256').update(JSON.stringify(canonicalProjection(projection))).digest('hex'); }
function queryContext(network: Network,pool: string,query: MarketQuery) {
  if(!['mainnet','testnet','localnet'].includes(network) || !RAW.test(pool)) throw new MarketCursorError('Invalid market identity');
  for(const n of [query.from,query.to]) if(n!==undefined && (!Number.isSafeInteger(n) || n<0 || n>253402300799)) throw new MarketCursorError('Invalid market time range');
  if(query.from!==undefined && query.to!==undefined && query.from>=query.to) throw new MarketCursorError('Invalid market time range');
  if(query.limit!==undefined && (!Number.isInteger(query.limit) || query.limit<1 || query.limit>500)) throw new MarketCursorError('Invalid market page limit');
  if(query.generation!==undefined && !UUID.test(query.generation)) throw new MarketCursorError('Invalid market generation');
}
function parseCursor(encoded: string): Cursor {
  try {
    if(typeof encoded!=='string' || encoded.length>4096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw Error();
    const bytes=Buffer.from(encoded,'base64url'); if(bytes.toString('base64url')!==encoded) throw Error(); const c=JSON.parse(bytes.toString('utf8')) as Cursor;
    object(c,['schema','kind','network','pool','generation','from','to','utime','id'],'cursor');
    if(c.schema!=='dlmm-market-cursor-v1' || !['observations','candidates'].includes(c.kind) || !UUID.test(c.generation)) throw Error(); queryContext(c.network,c.pool,{from:c.from??undefined,to:c.to??undefined});
    if(c.from!==null && typeof c.from!=='number' || c.to!==null && typeof c.to!=='number') throw Error(); time(c.utime,'cursor time'); id(c.id,'cursor ID'); return c;
  } catch { throw new MarketCursorError('Invalid market cursor'); }
}

export class PostgresMarketStore<P extends StoredMarketProjection = StoredMarketProjection> {
  constructor(readonly pool: LedgerSqlPool, readonly schema: P['schema']) {
    if(schema!=='dlmm-market-ledger-v2') invalid('admitted schema');
  }
  private requireSchema(schema: unknown) { if(schema!==this.schema) invalid('stored/publication schema differs from admitted schema'); }
  async initialize() {
    const client=await this.pool.connect();
    try { await client.query("SELECT pg_advisory_lock(hashtextextended('tonswap:ledger:schema',0))"); await client.query(readFileSync(resolve(__dirname,'../../sql/ledger.sql'),'utf8')); }
    finally { await releaseLedgerLock(client, 'tonswap:ledger:schema'); }
  }
  async current(network: Network,pool: string): Promise<MarketGeneration|null> {
    queryContext(network,pool,{});
    const row=(await this.pool.query(`SELECT g.generation,g.fingerprint,g.published_at,g.metadata->>'schema' AS schema FROM market_heads h JOIN market_generations g ON g.generation=h.current_generation AND g.network=h.network AND g.pool=h.pool WHERE h.network=$1 AND h.pool=$2`,[network,pool])).rows[0];
    if(row) this.requireSchema(row.schema);
    return row ? {generation:row.generation,fingerprint:row.fingerprint,publishedAt:new Date(row.published_at).toISOString()} : null;
  }
  async publish(input: P,expectedCurrentGeneration: string|null): Promise<MarketGeneration & {reused:boolean}> {
    this.requireSchema(input?.schema);
    const projection=canonicalProjection(input), fingerprint=marketProjectionFingerprint(projection),{network,pool}=projection.binding;
    if(expectedCurrentGeneration!==null && !UUID.test(expectedCurrentGeneration)) throw new MarketPublicationConflict('Invalid expected market generation');
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO market_heads(network,pool) VALUES($1,$2) ON CONFLICT DO NOTHING',[network,pool]);
      const head=(await client.query('SELECT current_generation FROM market_heads WHERE network=$1 AND pool=$2 FOR UPDATE',[network,pool])).rows[0];
      if(head.current_generation!==null) {
        const priorHead=(await client.query("SELECT metadata->>'schema' AS schema FROM market_generations WHERE generation=$1 AND network=$2 AND pool=$3",[head.current_generation,network,pool])).rows[0];
        this.requireSchema(priorHead?.schema);
      }
      const prior=(await client.query("SELECT generation,fingerprint,published_at,metadata->>'schema' AS schema FROM market_generations WHERE network=$1 AND pool=$2 AND fingerprint=$3",[network,pool,fingerprint])).rows[0];
      if(prior) { this.requireSchema(prior.schema); await client.query('COMMIT'); return {generation:prior.generation,fingerprint:prior.fingerprint,publishedAt:new Date(prior.published_at).toISOString(),reused:true}; }
      if(head.current_generation!==expectedCurrentGeneration) throw new MarketPublicationConflict('Market generation changed during projection');
      const generation=randomUUID();
      const {observations,candidates,...rest}=projection;
      const metadata={...rest,totalObservations:observations.length,candidateCounts:{settled:0,refunded:0,unresolved:0}};
      for(const c of candidates) metadata.candidateCounts[c.status]++;
      const row=(await client.query(`INSERT INTO market_generations(generation,network,pool,fingerprint,metadata) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING published_at`,[generation,network,pool,fingerprint,JSON.stringify(metadata)])).rows[0];
      for(const c of projection.candidates) await client.query(`INSERT INTO market_candidates(generation,candidate_id,execution_utime,candidate) VALUES($1,$2,$3,$4::jsonb)`,[generation,c.id,c.acceptance.utime,JSON.stringify(c)]);
      for(const o of projection.observations) await client.query(`INSERT INTO market_observations(generation,observation_id,execution_utime,observation) VALUES($1,$2,$3,$4::jsonb)`,[generation,o.id,o.executionUtime,JSON.stringify(o)]);
      await client.query('UPDATE market_heads SET current_generation=$3 WHERE network=$1 AND pool=$2',[network,pool,generation]); await client.query('COMMIT');
      return {generation,fingerprint,publishedAt:new Date(row.published_at).toISOString(),reused:false};
    } catch(error) { await client.query('ROLLBACK'); throw error; } finally { client.release?.(); }
  }
  async page(network:Network,pool:string,query:MarketQuery={}):Promise<MarketPage<P>> {
    const page=await this.records('observations',network,pool,query);
    return {network,pool,observations:page.items as P['observations'],nextCursor:page.nextCursor,coverage:page.coverage};
  }
  async candidatesPage(network:Network,pool:string,query:MarketQuery={}):Promise<MarketCandidatePage<P>> {
    const page=await this.records('candidates',network,pool,query);
    return {network,pool,candidates:page.items as P['candidates'],nextCursor:page.nextCursor,coverage:page.coverage};
  }
  private async records(kind:Cursor['kind'],network:Network,pool:string,query:MarketQuery):Promise<{items:(CurrentDlmmMarketObservation|CurrentDlmmMarketCandidate)[];nextCursor:string|null;coverage:MarketCoverage<P>|null}> {
    queryContext(network,pool,query); const cursor=query.cursor!==undefined?parseCursor(query.cursor):null; const from=query.from??null,to=query.to??null;
    if(cursor && (cursor.kind!==kind || cursor.network!==network || cursor.pool!==pool || cursor.from!==from || cursor.to!==to || query.generation!==undefined && query.generation!==cursor.generation)) throw new MarketCursorError('Market cursor query mismatch');
    const generation=cursor?.generation??query.generation??(await this.current(network,pool))?.generation;
    if(!generation) return {items:[],nextCursor:null,coverage:null};
    const row=(await this.pool.query('SELECT metadata,fingerprint,published_at FROM market_generations WHERE generation=$1 AND network=$2 AND pool=$3',[generation,network,pool])).rows[0];
    if(!row) throw new MarketCursorError('Market generation not found');
    this.requireSchema(row.metadata?.schema);
    object(row.metadata,['schema','binding','dependencies','issues','historyComplete','totalObservations','candidateCounts'],'stored metadata');
    const metadata=row.metadata as CoverageMetadata<StoredMarketProjection>;
    if(metadata.binding.network!==network || metadata.binding.pool!==pool || metadata.schema!=='dlmm-market-ledger-v2' || typeof metadata.historyComplete!=='boolean' || !HASH.test(row.fingerprint)) invalid('stored metadata');
    strings(metadata.issues,'stored issues'); const dependencies=dependencyCoverage(metadata.dependencies,pool,metadata.historyComplete);
    // Reuse canonical admission for coverage even when this page contains no rows.
    const {candidateCounts: _counts,totalObservations: _total,...projectionMetadata}=metadata;
    validateMarketProjection({...projectionMetadata,observations:[],candidates:[]} as StoredMarketProjection);
    object(metadata.candidateCounts,['settled','refunded','unresolved'],'stored counts');
    if([metadata.totalObservations,...Object.values(metadata.candidateCounts)].some(v=>!Number.isSafeInteger(v)||v<0) || metadata.candidateCounts.settled!==metadata.totalObservations || metadata.historyComplete && metadata.candidateCounts.unresolved!==0) invalid('stored counts');
    const table=kind==='observations'?'market_observations':'market_candidates';
    const identity=kind==='observations'?'observation_id':'candidate_id';
    const item=kind==='observations'?'observation':'candidate';
    if(cursor) {
      const anchor=(await this.pool.query(`SELECT 1 FROM ${table} WHERE generation=$1 AND ${identity}=$2 AND execution_utime=$3 AND ($4::bigint IS NULL OR execution_utime >= $4) AND ($5::bigint IS NULL OR execution_utime < $5)`,[generation,cursor.id,cursor.utime,from,to])).rows[0];
      if(!anchor) throw new MarketCursorError('Market cursor position not found');
    }
    const limit=query.limit??100;
    const records=(await this.pool.query(`SELECT ${item} AS item FROM ${table} WHERE generation=$1 AND ($2::bigint IS NULL OR execution_utime >= $2) AND ($3::bigint IS NULL OR execution_utime < $3) AND ($4::bigint IS NULL OR (execution_utime,${identity})<($4::bigint,$5::text)) ORDER BY execution_utime DESC,${identity} DESC LIMIT $6`,[generation,from,to,cursor?.utime??null,cursor?.id??null,limit+1])).rows;
    const items=records.slice(0,limit).map(r=>r.item as CurrentDlmmMarketObservation|CurrentDlmmMarketCandidate);
    // Reading a page never upgrades malformed stored evidence into an observation.
    for(const item of items) {
      if(kind==='observations') validateCurrentDlmmMarketObservation(item as CurrentDlmmMarketObservation,metadata.binding);
      else {
        const candidate=item as CurrentDlmmMarketCandidate; ref(candidate.acceptance,'stored candidate'); strings(candidate.issues,'stored candidate issues');
        validateCurrentDlmmMarketCandidate(candidate,metadata.binding);
      }
      // Stored proof is reverified independently and cannot outrun its immutable source coverage.
      const refs=[item.acceptance,...(item.proof?.transactions??[]).map(original=>{const t=verifyCurrentT3Transaction(original);return {account:t.account,lt:String(t.tx.lt),hash:t.hash,utime:t.tx.now};})];
      for(const r of refs) { const dep=dependencies.get(r.account); if(!dep || BigInt(r.lt)>BigInt(dep.headLt) || r.lt===dep.headLt && r.hash!==dep.headHash || r.utime*1000>Date.parse(dep.checkedThrough)) invalid('stored evidence outside dependency coverage'); }
    }
    const last=items.at(-1),utime=last && ('executionUtime' in last?last.executionUtime:last.acceptance.utime);
    const nextCursor=records.length>limit && last ? Buffer.from(JSON.stringify({schema:'dlmm-market-cursor-v1',kind,network,pool,generation,from,to,utime:utime!,id:last.id} satisfies Cursor)).toString('base64url') : null;
    return {items,nextCursor,coverage:{...metadata,generation,fingerprint:row.fingerprint,publishedAt:new Date(row.published_at).toISOString()} as unknown as MarketCoverage<P>};
  }
}
