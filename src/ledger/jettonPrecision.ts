import { createHash } from 'node:crypto';
import { Cell, Dictionary } from '@ton/core';
import type { AccountStateResponse } from '../data/dataSource';

export type HistoricalRootArchive = {
  kind: 'masterchain-execution-bracket';
  provider: 'configured-ton-data-source';
  observedAt: string;
  executionSeqno: number;
  before: { seqno: number; state: AccountStateResponse };
  after: { seqno: number; state: AccountStateResponse };
};
export type HistoricalPrecisionContent = {
  layout: 'onchain' | 'semichain' | 'offchain' | 'invalid';
  contentBoc: string; contentHash: string;
  decimalsText: string | null; decimalsFieldBoc: string | null;
  uri: string | null; uriFieldBoc: string | null;
};

const end = (s: ReturnType<Cell['beginParse']>) => { if(s.remainingBits || s.remainingRefs) throw Error('root_storage_trailing_data'); };
const cellValue = { serialize:(value:Cell,builder:ReturnType<typeof import('@ton/core')['beginCell']>)=>{builder.storeRef(value);}, parse:(s:ReturnType<Cell['beginParse']>)=>{const value=s.loadRef();end(s);return value;} };

const key=(name:string)=>createHash('sha256').update(name).digest();
const MAX_METADATA_BYTES=65536;
function snake(cell:Cell,prefixed:boolean):Buffer {
  const parts:Buffer[]=[];let n=0,current:Cell|undefined=cell;
  while(current) {
    const s=current.beginParse(); if(prefixed){if(s.loadUint(8)!==0)throw Error('metadata_snake_prefix_invalid');prefixed=false;}
    if(s.remainingBits%8 || s.remainingRefs>1)throw Error('metadata_snake_invalid');
    n+=s.remainingBits/8;if(n>MAX_METADATA_BYTES)throw Error('metadata_value_oversized');parts.push(s.loadBuffer(s.remainingBits/8));current=s.remainingRefs?s.loadRef():undefined;end(s);
  }
  return Buffer.concat(parts);
}
function dataBytes(cell:Cell):Buffer {
  const s=cell.beginParse(),tag=s.preloadUint(8);
  if(tag===0)return snake(cell,true);
  if(tag!==1)throw Error('metadata_value_format_unknown');
  s.loadUint(8);const chunks=s.loadDict(Dictionary.Keys.Uint(32),cellValue);end(s);
  const parts:Buffer[]=[];let total=0;const keys=[...chunks.keys()].sort((a,b)=>a-b);
  if(!keys.length)throw Error('metadata_chunks_empty');
  for(let i=0;i<keys.length;i++){if(keys[i]!==i)throw Error('metadata_chunks_incomplete');const part=snake(chunks.get(i)!,false);total+=part.length;if(total>MAX_METADATA_BYTES)throw Error('metadata_value_oversized');parts.push(part);}
  return Buffer.concat(parts);
}
function text(bytes:Buffer){return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
/** TEP64 ContentData prefixes are mandatory. No display-parser fallback. */
export function readHistoricalPrecisionContent(content:Cell) {
  const result:HistoricalPrecisionContent={layout:'invalid',contentBoc:content.toBoc().toString('base64'),contentHash:content.hash().toString('hex'),decimalsText:null,decimalsFieldBoc:null,uri:null,uriFieldBoc:null};
  try {
    const s=content.beginParse();if(s.remainingBits<8)throw Error('metadata_content_missing');const tag=s.loadUint(8);
    if(tag===1){result.layout='offchain';const uri=text(snake(content,false).subarray(1));if(!uri || !/^[\x20-\x7e]+$/.test(uri))throw Error('metadata_uri_invalid');result.uri=uri;return {content:result,decimals:null,method:null,issue:'metadata_remote_precision_unverified'} as const;}
    if(tag!==0)throw Error('metadata_content_format_unknown');
    const dict=s.loadDict(Dictionary.Keys.Buffer(32),cellValue);end(s);
    const decimals=dict.get(key('decimals')),uri=dict.get(key('uri'));result.layout=uri?'semichain':'onchain';
    if(uri){result.uriFieldBoc=uri.toBoc().toString('base64');try{const value=text(dataBytes(uri));if(value && /^[\x20-\x7e]+$/.test(value))result.uri=value;}catch{/* Retain URI bytes without fetching; explicit on-chain precision has precedence. */}}
    if(decimals){result.decimalsFieldBoc=decimals.toBoc().toString('base64');const value=text(dataBytes(decimals));result.decimalsText=value;
      if(!/^[0-9]{1,3}$/.test(value) || Number(value)>255)throw Error('metadata_decimals_invalid');
      return {content:result,decimals:Number(value),method:'onchain-explicit',issue:null} as const;
    }
    if(uri)return {content:result,decimals:null,method:null,issue:'metadata_remote_precision_unverified'} as const;
    // A valid fully on-chain dictionary proves omission; a missing or malformed
    // content cell does not. This distinction is mandated by TEP64.
    return {content:result,decimals:9,method:'tep64-default',issue:null} as const;
  } catch(error) {return {content:result,decimals:null,method:null,issue:error instanceof Error?error.message:'metadata_unverified'} as const;}
}
