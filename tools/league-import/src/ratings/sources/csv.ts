// tools/league-import/src/ratings/sources/csv.ts
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface CsvIdentity {
  path: string;
  expectedSha256: string;
  computedSha256: string;
  byteLength: number;
  /** The header line exactly as it appeared, so future drift is diagnosable from the manifest alone. */
  header: string;
  rowCount: number;
}

export interface CsvFile {
  rows: ReadonlyMap<string, string>[];
  identity: CsvIdentity;
}

/**
 * Split one CSV line, honouring double-quoted fields and doubled escaped quotes.
 * Throws if a quote is left unterminated (fail closed: that input would otherwise
 * pass the field-count gate with a mangled value).
 *
 * Quoted fields containing embedded newlines are NOT supported: callers split on
 * line breaks first. That is acceptable here because the input is a checksum-pinned
 * known artifact, and a row split by an embedded newline fails the field-count check.
 */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  if (quoted) throw new Error(`CSV line has an unterminated quote: ${line}`);
  out.push(cur);
  return out;
}

/**
 * Read a CSV under three gates, applied strictly in this order:
 * 1. checksum (before any parsing), 2. header, 3. rows.
 * Any failure throws; no partial result is ever returned.
 */
export async function readCsv(opts: {
  path: string;
  expectedSha256: string;
  expectedHeader: readonly string[];
}): Promise<CsvFile> {
  const bytes = await readFile(opts.path);
  const computedSha256 = createHash('sha256').update(bytes).digest('hex');
  if (computedSha256 !== opts.expectedSha256.toLowerCase()) {
    throw new Error(`CSV checksum mismatch for ${opts.path}: expected ${opts.expectedSha256}, computed ${computedSha256}`);
  }

  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const headerLine = lines[0];
  if (headerLine === undefined) throw new Error(`CSV is empty: ${opts.path}`);

  const cols = splitCsvLine(headerLine).map((c) => c.trim());
  const missing = opts.expectedHeader.filter((c) => !cols.includes(c));
  if (missing.length) throw new Error(`CSV header is missing required columns: ${missing.join(', ')}`);
  for (let i = 0; i < opts.expectedHeader.length; i++) {
    if (cols[i] !== opts.expectedHeader[i]) {
      throw new Error(`CSV header order mismatch at column ${i + 1}: expected ${opts.expectedHeader[i]}, found ${cols[i]}`);
    }
  }

  const rows: ReadonlyMap<string, string>[] = [];
  for (let n = 1; n < lines.length; n++) {
    const fields = splitCsvLine(lines[n]!);
    if (fields.length !== cols.length) {
      throw new Error(`CSV row ${n + 1} has wrong field count: expected ${cols.length}, found ${fields.length}`);
    }
    rows.push(new Map(cols.map((c, i) => [c, fields[i]!.trim()])));
  }

  return {
    rows,
    identity: { path: opts.path, expectedSha256: opts.expectedSha256, computedSha256, byteLength: bytes.byteLength, header: headerLine, rowCount: rows.length },
  };
}
