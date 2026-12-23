import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, rfDir } from './system.ts';

export type CostRecord =
  | { at: string; service: 'openrouter' | 'exa'; inst: string; run: number; person: string; cost: number; estimated?: true; own?: true }
  | { at: string; by: 'server'; service: 'openrouter' | 'exa'; kind: 'website-check' | 'try'; site?: string; person: string; cost: number; estimated?: true; own?: true };

let cachedRoot = '', cachedOffset = 0, cachedInode = 0, cachedSize = 0, cached: CostRecord[] = [];

const file = () => join(rfDir(), 'costs.jsonl');

export function recordCost(entry: CostRecord) {
  const root = rfDir();
  if (!root) return;
  const lock = openSync(file() + '.lock', 'a', 0o600);
  try {
    // flock shares this open file description; closing it (including on process death) releases the lock.
    execFileSync('flock', ['-x', '-w', '5', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock], timeout: 6_000 });
    syncCosts();
    if (cachedSize > cachedOffset) truncateSync(file(), cachedOffset);
    const line = JSON.stringify(entry);
    appendLine(file(), line, 0o600);
    syncCosts();
  } finally {
    closeSync(lock);
  }
}

// Incremental tail read: costs.jsonl is append-only (including from `cli.ts try` in another process), so after the first read
// only newly appended bytes are read.
export function syncCosts(): CostRecord[] {
  const root = rfDir();
  if (!root) return [];
  if (root !== cachedRoot) {
    cachedRoot = root;
    cachedOffset = 0;
    cached = [];
  }
  const p = file();
  if (!existsSync(p)) {
    cachedSize = 0;
    cachedOffset = 0;
    cached = [];
    return cached;
  }
  const { size, ino } = statSync(p);
  cachedSize = size;
  if (ino !== cachedInode || size < cachedOffset) {
    cachedOffset = 0;
    cached = [];
  }
  cachedInode = ino;
  if (size === cachedOffset) return cached;
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.alloc(size - cachedOffset);
    const n = readSync(fd, buf, 0, buf.length, cachedOffset);
    const end = buf.subarray(0, n).lastIndexOf(10) + 1;
    if (end > 0) {
      const batch: CostRecord[] = [];
      for (const l of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (!l) continue;
        try {
          batch.push(JSON.parse(l));
        } catch (err) {
          console.error('costs.jsonl: skipping corrupt line:', err instanceof Error ? err.message : String(err));
        }
      }
      if (batch.length) {
        if (!cached.length) cached = batch;
        else for (const r of batch) cached.push(r);
      }
      cachedOffset += end;
    }
  } finally {
    closeSync(fd);
  }
  return cached;
}
