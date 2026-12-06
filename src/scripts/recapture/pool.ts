import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** Replaces every string of at least `minLength` characters with `{originalString: index}` into one shared table.
 * The loaders expand exactly this shape; no cell or number is reserialized. */
export function poolStrings<T>(value: T, minLength = 64): { strings: string[]; pooled: any } {
  const strings: string[] = [], index = new Map<string, number>();
  const pool = (v: any): any => {
    if (Array.isArray(v)) return v.map(pool);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pool(x)]));
    if (typeof v === 'string' && v.length >= minLength) {
      let i = index.get(v);
      if (i === undefined) { i = strings.push(v) - 1; index.set(v, i); }
      return { originalString: i };
    }
    return v;
  };
  return { strings, pooled: pool(value) };
}

/** The per-case JSON files a producer wrote, sorted by name, with their original bytes' digest. */
export function readCaptures(dir: string, filter: (file: string) => boolean = () => true) {
  return readdirSync(dir).filter(f => f.endsWith('.json') && filter(f)).sort().map(file => {
    const bytes = readFileSync(join(dir, file));
    return { file, path: join(dir, file), bytes, sha256: sha256(bytes), capture: JSON.parse(bytes.toString('utf8')) };
  });
}

export function writeGzipJson(path: string, value: unknown) {
  const bytes = gzipSync(Buffer.from(JSON.stringify(value)), { level: 9 });
  writeFileSync(path, bytes);
  return sha256(bytes);
}
