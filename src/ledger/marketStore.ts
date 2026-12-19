import type { CurrentDlmmMarketProjection, CurrentDlmmMarketObservation, CurrentDlmmMarketCandidate } from './currentDlmmMarketTypes';
import { validateCurrentDlmmMarketProjection, validateCurrentDlmmMarketObservation, validateCurrentDlmmMarketCandidate } from './currentDlmmMarketProjection';
import { verifyCurrentT3Transaction } from './currentDlmmPhysical';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Network } from '../models';
import type { LedgerEvidenceRef } from './types';
import { ledgerTransaction, withLedgerSchemaLock, type LedgerSqlPool } from './store';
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
// Only hash a private, validated snapshot. Each public entry point prepares
// that snapshot once, before any asynchronous database work.
function hashCanonicalProjection(value: StoredMarketProjection): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function marketProjectionFingerprint(projection: StoredMarketProjection): string {
  return hashCanonicalProjection(canonicalProjection(projection));
}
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

/** Superseded generations stay readable this long, so a reader paging through one keeps its pinned set. */
export const MARKET_GENERATION_RETENTION_SECONDS = 60 * 60;
/** Cached root states are only needed while their trade is being proved. */
export const MARKET_ROOT_STATE_RETENTION_SECONDS = 24 * 60 * 60;
const PRUNE_BATCH = 500;
export type MarketProgress = { generation: string | null; cursorLt: string; pending: LedgerEvidenceRef[] };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const imprecise = (o: CurrentDlmmMarketObservation | null) => !!o && (o.assetPrecision.input.status !== 'resolved' || o.assetPrecision.output.status !== 'resolved');
const PRECISION_ISSUE = 'market_historical_precision_unavailable';

/** One pool's market evidence, advanced one pass at a time.
 *
 * A pass publishes only the candidates it examined. Each is stored once and
 * versioned by revision; everything else carries over untouched, so the cost of
 * a pass and of a generation does not depend on how many trades the pool has
 * had. A generation names one revision of the candidate set plus the coverage
 * facts of that moment. */
export class PostgresMarketStore<P extends StoredMarketProjection = StoredMarketProjection> {
  constructor(readonly pool: LedgerSqlPool, readonly schema: P['schema']) {
    if(schema!=='dlmm-market-ledger-v2') invalid('admitted schema');
  }
  private requireSchema(schema: unknown) { if(schema!==this.schema) invalid('stored/publication schema differs from admitted schema'); }
  async initialize() {
    await withLedgerSchemaLock(this.pool, client => client.query(readFileSync(resolve(__dirname,'../../sql/ledger.sql'),'utf8')));
  }
  async current(network: Network,pool: string): Promise<MarketGeneration|null> {
    queryContext(network,pool,{});
    const row=(await this.pool.query(`SELECT g.generation,g.fingerprint,g.published_at,g.metadata->>'schema' AS schema FROM market_heads h JOIN market_generations g ON g.generation=h.current_generation AND g.network=h.network AND g.pool=h.pool WHERE h.network=$1 AND h.pool=$2`,[network,pool])).rows[0];
    if(row) this.requireSchema(row.schema);
    return row ? {generation:row.generation,fingerprint:row.fingerprint,publishedAt:new Date(row.published_at).toISOString()} : null;
  }
  /** Where the next pass starts: the pool logical time already examined, and up
   * to `retries` candidates still to be proved, least recently tried first. */
  async progress(network: Network,pool: string,retries: number): Promise<MarketProgress> {
    queryContext(network,pool,{});
    const head=(await this.pool.query('SELECT current_generation,cursor_lt::text FROM market_heads WHERE network=$1 AND pool=$2',[network,pool])).rows[0];
    if(!head) return {generation:null,cursorLt:'0',pending:[]};
    const pending=(await this.pool.query(`SELECT candidate->'acceptance' AS acceptance FROM market_candidates WHERE network=$1 AND pool=$2 AND pending AND until IS NULL ORDER BY checked_at,candidate_id LIMIT $3`,[network,pool,retries])).rows.map(row=>row.acceptance as LedgerEvidenceRef);
    return {generation:head.current_generation,cursorLt:head.cursor_lt,pending};
  }
  /** Publish one pass. `input` holds the candidates this pass examined, with the
   * dependencies that cover them; `cursorLt` is the pool logical time the pass
   * examined through. Candidates that did not change, and a pass that changes
   * nothing, write no rows and make no generation. */
  async publish(input: P,expectedCurrentGeneration: string|null,progress: {cursorLt?: string}={}): Promise<MarketGeneration & {reused:boolean}> {
    this.requireSchema(input?.schema);
    const projection=canonicalProjection(input),{network,pool}=projection.binding;
    if(expectedCurrentGeneration!==null && !UUID.test(expectedCurrentGeneration)) throw new MarketPublicationConflict('Invalid expected market generation');
    const cursorLt=progress.cursorLt??'0'; atomic(cursorLt,'market cursor',false,UINT64_MAX);
    const dependencies=new Map(projection.dependencies.map(d=>[d.account,d])),observations=new Map(projection.observations.map(o=>[o.id,o]));
    return ledgerTransaction(this.pool, async client => {
      await client.query('INSERT INTO market_heads(network,pool) VALUES($1,$2) ON CONFLICT DO NOTHING',[network,pool]);
      const head=(await client.query('SELECT current_generation,revision::text,digest,settled::text,refunded::text,unresolved::text,imprecise::text FROM market_heads WHERE network=$1 AND pool=$2 FOR UPDATE',[network,pool])).rows[0];
      const prior=head.current_generation===null?null:(await client.query('SELECT generation,fingerprint,published_at,metadata FROM market_generations WHERE generation=$1 AND network=$2 AND pool=$3',[head.current_generation,network,pool])).rows[0];
      if(head.current_generation!==null) this.requireSchema(prior?.metadata?.schema);
      // Stored trades are covered by the pool head of their generation, so that head only moves forward.
      const known=(prior?.metadata?.dependencies as MarketDependency[]|undefined)?.find(dep=>dep.account===pool);
      if(known && BigInt(dependencies.get(pool)!.headLt)<BigInt(known.headLt)) throw new MarketPublicationConflict('Market pool head moved back');
      const counts={settled:Number(head.settled),refunded:Number(head.refunded),unresolved:Number(head.unresolved)}; let uncertain=Number(head.imprecise);
      const changes:Array<{candidate:CurrentDlmmMarketCandidate;observation:CurrentDlmmMarketObservation|null;content:string;since:string|null}>=[];
      for(const candidate of projection.candidates) {
        const observation=observations.get(candidate.id)??null,content=JSON.stringify({candidate,observation});
        const live=(await client.query('SELECT since::text,status,candidate,observation FROM market_candidates WHERE network=$1 AND pool=$2 AND candidate_id=$3 AND until IS NULL',[network,pool,candidate.id])).rows[0];
        // A proved outcome is final. A later pass that cannot prove it again (an
        // archive outage, say) leaves it as it is; so does a pass that proves the same.
        if(live && (candidate.status==='unresolved' && live.status!=='unresolved' || JSON.stringify(stable({candidate:live.candidate,observation:live.observation}))===content)) {
          await client.query('UPDATE market_candidates SET checked_at=clock_timestamp() WHERE network=$1 AND pool=$2 AND candidate_id=$3 AND since=$4',[network,pool,candidate.id,live.since]); continue;
        }
        if(live) { counts[live.status as MarketCandidate['status']]--; if(imprecise(live.observation)) uncertain--; }
        counts[candidate.status]++; if(imprecise(observation)) uncertain++;
        changes.push({candidate,observation,content,since:live?.since??null});
      }
      // Precision is a property of the stored observations, not of this pass alone.
      const issues=[...new Set([...projection.issues.filter(issue=>issue!==PRECISION_ISSUE),...(uncertain>0?[PRECISION_ISSUE]:[])])].sort();
      const metadata={schema:projection.schema,binding:projection.binding,dependencies:[dependencies.get(pool)!],issues,
        historyComplete:projection.historyComplete&&counts.unresolved===0&&uncertain===0,totalObservations:counts.settled,candidateCounts:counts};
      const comparable=(value:{dependencies:unknown})=>{const {dependencies:_volatile,...rest}=value;return JSON.stringify(stable(rest));};
      if(prior && !changes.length && comparable(prior.metadata)===comparable(metadata)) {
        // Same evidence: only the pool head it is known through moves forward.
        await client.query(`UPDATE market_generations SET metadata=jsonb_set(metadata,'{dependencies}',$2::jsonb) WHERE generation=$1`,[prior.generation,JSON.stringify(metadata.dependencies)]);
        await client.query('UPDATE market_heads SET cursor_lt=GREATEST(cursor_lt,$3) WHERE network=$1 AND pool=$2',[network,pool,cursorLt]);
        return {generation:prior.generation,fingerprint:prior.fingerprint,publishedAt:new Date(prior.published_at).toISOString(),reused:true};
      }
      if(head.current_generation!==expectedCurrentGeneration) throw new MarketPublicationConflict('Market generation changed during projection');
      const revision=BigInt(head.revision)+(changes.length?1n:0n);
      const digest=changes.length?sha(`${head.digest}\n${changes.map(change=>`${change.candidate.id}:${sha(change.content)}`).sort().join('\n')}`):head.digest as string;
      for(const {candidate,observation,since} of changes) {
        if(since!==null) await client.query('UPDATE market_candidates SET until=$5 WHERE network=$1 AND pool=$2 AND candidate_id=$3 AND since=$4',[network,pool,candidate.id,since,String(revision)]);
        const accounts=new Set((candidate.proof?.transactions??[]).map(original=>verifyCurrentT3Transaction(original).account)); accounts.delete(pool);
        if([...accounts].some(account=>!dependencies.has(account))) invalid('dependency coverage');
        await client.query(`INSERT INTO market_candidates(network,pool,candidate_id,since,execution_utime,status,pending,candidate,observation,dependencies) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb)`,
          [network,pool,candidate.id,String(revision),candidate.acceptance.utime,candidate.status,candidate.status==='unresolved'||imprecise(observation),JSON.stringify(candidate),observation?JSON.stringify(observation):null,JSON.stringify([...accounts].sort().map(account=>dependencies.get(account)!))]);
      }
      const fingerprint=sha(JSON.stringify(stable({...metadata,dependencies:undefined,digest})));
      // Coverage that returns to an earlier state over the same rows is that earlier generation.
      let row=(await client.query('SELECT generation,published_at FROM market_generations WHERE network=$1 AND pool=$2 AND fingerprint=$3',[network,pool,fingerprint])).rows[0];
      if(row) await client.query(`UPDATE market_generations SET metadata=jsonb_set(metadata,'{dependencies}',$2::jsonb),superseded_at=NULL WHERE generation=$1`,[row.generation,JSON.stringify(metadata.dependencies)]);
      else row=(await client.query(`INSERT INTO market_generations(generation,network,pool,revision,fingerprint,metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING generation,published_at`,[randomUUID(),network,pool,String(revision),fingerprint,JSON.stringify(metadata)])).rows[0];
      await client.query('UPDATE market_heads SET current_generation=$3,revision=$4,digest=$5,settled=$6,refunded=$7,unresolved=$8,imprecise=$9,cursor_lt=GREATEST(cursor_lt,$10) WHERE network=$1 AND pool=$2',
        [network,pool,row.generation,String(revision),digest,counts.settled,counts.refunded,counts.unresolved,uncertain,cursorLt]);
      if(prior && prior.generation!==row.generation) await client.query('UPDATE market_generations SET superseded_at=clock_timestamp() WHERE generation=$1',[prior.generation]);
      await this.prune(client,network,pool);
      return {generation:row.generation,fingerprint,publishedAt:new Date(row.published_at).toISOString(),reused:false};
    });
  }
  /** Delete, in bounded batches, generations past retention, the row versions no
   * remaining generation can see, and root states cached for finished proofs. */
  private async prune(client: {query: LedgerSqlPool['query']},network: Network,pool: string) {
    await client.query(`DELETE FROM market_generations WHERE generation IN (SELECT generation FROM market_generations WHERE network=$1 AND pool=$2
      AND superseded_at < now() - make_interval(secs => $3) ORDER BY superseded_at LIMIT $4)`,[network,pool,MARKET_GENERATION_RETENTION_SECONDS,PRUNE_BATCH]);
    await client.query(`DELETE FROM market_candidates WHERE network=$1 AND pool=$2 AND (candidate_id,since) IN (SELECT candidate_id,since FROM market_candidates WHERE network=$1 AND pool=$2
      AND until IS NOT NULL AND until <= (SELECT min(revision) FROM market_generations WHERE network=$1 AND pool=$2) ORDER BY until LIMIT $3)`,[network,pool,PRUNE_BATCH]);
    await client.query(`DELETE FROM market_root_archive_states WHERE network=$1 AND (root,seqno) IN (SELECT root,seqno FROM market_root_archive_states WHERE network=$1
      AND observed_at < now() - make_interval(secs => $2) ORDER BY observed_at LIMIT $3)`,[network,MARKET_ROOT_STATE_RETENTION_SECONDS,PRUNE_BATCH]);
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
    const row=(await this.pool.query('SELECT metadata,fingerprint,published_at,revision::text FROM market_generations WHERE generation=$1 AND network=$2 AND pool=$3',[generation,network,pool])).rows[0];
    if(!row) throw new MarketCursorError('Market generation not found');
    this.requireSchema(row.metadata?.schema);
    object(row.metadata,['schema','binding','dependencies','issues','historyComplete','totalObservations','candidateCounts'],'stored metadata');
    const metadata=row.metadata as CoverageMetadata<StoredMarketProjection>;
    if(metadata.binding.network!==network || metadata.binding.pool!==pool || metadata.schema!=='dlmm-market-ledger-v2' || typeof metadata.historyComplete!=='boolean' || !HASH.test(row.fingerprint)) invalid('stored metadata');
    strings(metadata.issues,'stored issues'); dependencyCoverage(metadata.dependencies,pool,metadata.historyComplete);
    // Reuse canonical admission for coverage even when this page contains no rows.
    const {candidateCounts: _counts,totalObservations: _total,...projectionMetadata}=metadata;
    validateMarketProjection({...projectionMetadata,observations:[],candidates:[]} as StoredMarketProjection);
    object(metadata.candidateCounts,['settled','refunded','unresolved'],'stored counts');
    if([metadata.totalObservations,...Object.values(metadata.candidateCounts)].some(v=>!Number.isSafeInteger(v)||v<0) || metadata.candidateCounts.settled!==metadata.totalObservations || metadata.historyComplete && metadata.candidateCounts.unresolved!==0) invalid('stored counts');
    const item=kind==='observations'?'observation':'candidate';
    // The rows of this generation: the versions alive at its revision.
    const scope=`network=$1 AND pool=$2 AND since<=$3 AND (until IS NULL OR until>$3)${kind==='observations'?' AND observation IS NOT NULL':''}`,scoped=[network,pool,row.revision];
    if(cursor) {
      const anchor=(await this.pool.query(`SELECT 1 FROM market_candidates WHERE ${scope} AND candidate_id=$4 AND execution_utime=$5 AND ($6::bigint IS NULL OR execution_utime >= $6) AND ($7::bigint IS NULL OR execution_utime < $7)`,[...scoped,cursor.id,cursor.utime,from,to])).rows[0];
      if(!anchor) throw new MarketCursorError('Market cursor position not found');
    }
    const limit=query.limit??100;
    const records=(await this.pool.query(`SELECT ${item} AS item,dependencies FROM market_candidates WHERE ${scope} AND ($4::bigint IS NULL OR execution_utime >= $4) AND ($5::bigint IS NULL OR execution_utime < $5) AND ($6::bigint IS NULL OR (execution_utime,candidate_id)<($6::bigint,$7::text)) ORDER BY execution_utime DESC,candidate_id DESC LIMIT $8`,[...scoped,from,to,cursor?.utime??null,cursor?.id??null,limit+1])).rows;
    // A superseded generation can be pruned, with the rows only it still saw, between these statements: the page
    // stands only if its generation survived the read.
    if(!(await this.pool.query('SELECT 1 FROM market_generations WHERE generation=$1 AND network=$2 AND pool=$3',[generation,network,pool])).rows.length) throw new MarketCursorError('Market generation not found');
    const items=records.slice(0,limit).map(r=>r.item as CurrentDlmmMarketObservation|CurrentDlmmMarketCandidate);
    // Coverage names the pool and every chain this page's proofs rest on, each at
    // the newest head recorded for it.
    const covering=new Map<string,MarketDependency>(metadata.dependencies.map(dep=>[dep.account,dep]));
    for(const record of records.slice(0,limit)) { array(record.dependencies,'stored dependencies'); for(const dep of record.dependencies as MarketDependency[]) { const known=covering.get(dep?.account); if(!known || dep.account!==pool && BigInt(dep.headLt)>BigInt(known.headLt)) covering.set(dep.account,dep); } }
    const dependencies=dependencyCoverage([...covering.values()].sort((a,b)=>a.account.localeCompare(b.account)),pool,metadata.historyComplete);
    // Reading a page never upgrades malformed stored evidence into an observation.
    for(const item of items) {
      if(kind==='observations') validateCurrentDlmmMarketObservation(item as CurrentDlmmMarketObservation,metadata.binding);
      else {
        const candidate=item as CurrentDlmmMarketCandidate; ref(candidate.acceptance,'stored candidate'); strings(candidate.issues,'stored candidate issues');
        validateCurrentDlmmMarketCandidate(candidate,metadata.binding);
      }
      // Stored proof is reverified independently and cannot outrun its recorded source coverage.
      const refs=[item.acceptance,...(item.proof?.transactions??[]).map(original=>{const t=verifyCurrentT3Transaction(original);return {account:t.account,lt:String(t.tx.lt),hash:t.hash,utime:t.tx.now};})];
      for(const r of refs) { const dep=dependencies.get(r.account); if(!dep || BigInt(r.lt)>BigInt(dep.headLt) || r.lt===dep.headLt && r.hash!==dep.headHash || r.utime*1000>Date.parse(dep.checkedThrough)) invalid('stored evidence outside dependency coverage'); }
    }
    const last=items.at(-1),utime=last && ('executionUtime' in last?last.executionUtime:last.acceptance.utime);
    const nextCursor=records.length>limit && last ? Buffer.from(JSON.stringify({schema:'dlmm-market-cursor-v1',kind,network,pool,generation,from,to,utime:utime!,id:last.id} satisfies Cursor)).toString('base64url') : null;
    return {items,nextCursor,coverage:{...metadata,dependencies:[...dependencies.values()],generation,fingerprint:row.fingerprint,publishedAt:new Date(row.published_at).toISOString()} as unknown as MarketCoverage<P>};
  }
}
