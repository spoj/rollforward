import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { refused } from './git.ts';
import { checkBundlePath, swapSymlink, writePushedMarker } from './skills.ts';
import { HttpError } from './store.ts';

// Series scripts: versioned script bundles owned by a series, stored completely outside series/<sid>/
// at DATA/series-scripts/<sid>/versions/<n>/ with .pushed.json ({ version, by, at, base, from? })
// and an atomic symlink DATA/series-scripts/<sid>/live -> versions/<n>.

export const MAX_SERIES_SCRIPT_BYTES = 5 * 1024 * 1024;
export const MAX_SERIES_SCRIPT_FILES = 200;

export const seriesScriptsEnabled = () => process.env.RF_SERIES_SCRIPTS === '1';

export type SeriesScriptMeta = {
  version: number;
  by: string;
  at: string;
  base: number;
  from?: number;
};

export type SeriesScriptVersion = SeriesScriptMeta & {
  files: Record<string, string>;
};

const SERIES_ID = /^[\w-]+$/;
const VERSION_DIR = /^[1-9]\d*$/;
const LIVE_TARGET = /^versions\/([1-9]\d*)$/;

let root = '';

export function openSeriesScripts(dataRoot: string) {
  // Do not mkdir here so --verify-only and deployments without scripts never mutate disk on open.
  root = join(dataRoot, 'series-scripts');
}

function checkSeriesId(sid: string) {
  if (!SERIES_ID.test(sid)) throw new HttpError(400, `invalid series id ${sid}`);
}

function parseMeta(raw: string): SeriesScriptMeta | undefined {
  const p = JSON.parse(raw);
  if (
    p && typeof p === 'object' && !Array.isArray(p)
    && typeof p.version === 'number' && Number.isSafeInteger(p.version) && p.version >= 1
    && typeof p.by === 'string'
    && typeof p.at === 'string'
    && typeof p.base === 'number' && Number.isSafeInteger(p.base) && p.base >= 0
    && (p.from === undefined || (typeof p.from === 'number' && Number.isSafeInteger(p.from) && p.from >= 1))
  ) {
    return { version: p.version, by: p.by, at: p.at, base: p.base, ...(p.from !== undefined && { from: p.from }) };
  }
  return undefined;
}

function checkedVersionDir(sid: string, ver: string, missingAsNotFound = false): string {
  const seriesRoot = join(root, sid);
  const sSt = lstatSync(seriesRoot, { throwIfNoEntry: false });
  if (!sSt) {
    if (missingAsNotFound) throw new HttpError(404, `series ${sid} has no scripts version ${ver}`);
    throw new Error(`missing series scripts dir for ${sid}`);
  }
  if (!sSt.isDirectory()) throw new Error(`corrupt series scripts dir for ${sid}`);
  const versionsDir = join(seriesRoot, 'versions');
  const vSt = lstatSync(versionsDir, { throwIfNoEntry: false });
  if (!vSt) {
    if (missingAsNotFound) throw new HttpError(404, `series ${sid} has no scripts version ${ver}`);
    throw new Error(`missing series scripts versions dir for ${sid}`);
  }
  if (!vSt.isDirectory()) throw new Error(`corrupt series scripts versions dir for ${sid}`);
  const target = join(versionsDir, ver);
  const tSt = lstatSync(target, { throwIfNoEntry: false });
  if (!tSt) {
    if (missingAsNotFound) throw new HttpError(404, `series ${sid} has no scripts version ${ver}`);
    throw new Error(`missing series scripts version ${ver} for ${sid}`);
  }
  if (!tSt.isDirectory()) throw new Error(`corrupt series scripts version ${ver} for ${sid}`);
  const realVersions = realpathSync(versionsDir);
  const realTarget = realpathSync(target);
  if (realTarget !== join(realVersions, ver)) {
    throw new Error(`series scripts version ${ver} escapes versions dir for ${sid}`);
  }
  return realTarget;
}

function liveTargetVersion(sid: string): string | undefined {
  if (!root) return undefined;
  const link = join(root, sid, 'live');
  const st = lstatSync(link, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isSymbolicLink()) throw new Error(`corrupt series scripts live pointer for ${sid}`);
  const m = LIVE_TARGET.exec(readlinkSync(link));
  if (!m) throw new Error(`corrupt series scripts live target for ${sid}`);
  return m[1];
}

function readVersionMeta(sid: string, ver: string): SeriesScriptMeta | undefined {
  const dir = join(root, sid, 'versions', ver);
  const dSt = lstatSync(dir, { throwIfNoEntry: false });
  if (!dSt) return undefined;
  if (!dSt.isDirectory()) {
    if (liveTargetVersion(sid) === ver) throw new Error(`corrupt series scripts version ${ver} for ${sid}`);
    return undefined;
  }
  const f = join(dir, '.pushed.json');
  const fSt = lstatSync(f, { throwIfNoEntry: false });
  if (!fSt || !fSt.isFile()) return undefined;
  try {
    const parsed = parseMeta(readFileSync(f, 'utf8'));
    return parsed?.version === Number(ver) ? parsed : undefined;
  } catch (e) {
    if (e instanceof SyntaxError) {
      if (liveTargetVersion(sid) === ver) throw e;
      return undefined;
    }
    throw e;
  }
}

function liveResolved(sid: string): { meta: SeriesScriptMeta; dir: string } | undefined {
  const ver = liveTargetVersion(sid);
  if (!ver) return undefined;
  const dir = checkedVersionDir(sid, ver, false);
  const f = join(dir, '.pushed.json');
  const fSt = lstatSync(f, { throwIfNoEntry: false });
  if (!fSt || !fSt.isFile()) throw new Error(`missing .pushed.json for live series scripts ${sid} version ${ver}`);
  const meta = parseMeta(readFileSync(f, 'utf8'));
  if (!meta || meta.version !== Number(ver)) throw new SyntaxError(`corrupt ${f}`);
  return { meta, dir };
}

function liveMeta(sid: string): SeriesScriptMeta | undefined {
  return liveResolved(sid)?.meta;
}

function checkBase(base: unknown): number {
  if (typeof base !== 'number' || !Number.isSafeInteger(base) || base < 0) {
    throw new HttpError(400, 'base must be a non-negative integer (0 for the first push, or the current live version)');
  }
  return base;
}

function decodeBase64(rel: string, data: unknown): Buffer {
  if (typeof data !== 'string') throw new HttpError(400, `invalid base64 for ${rel}`);
  if (data === '') return Buffer.alloc(0);
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new HttpError(400, `invalid base64 for ${rel}`);
  }
  const buf = Buffer.from(data, 'base64');
  if (buf.toString('base64') !== data) {
    throw new HttpError(400, `invalid base64 for ${rel}`);
  }
  return buf;
}

function validateAndDecodeFiles(files: unknown): [string, Buffer][] {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new HttpError(400, 'files must be an object mapping relative paths to base64 contents');
  }
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length === 0) throw new HttpError(400, 'at least one file is required');
  if (entries.length > MAX_SERIES_SCRIPT_FILES) {
    throw new HttpError(400, `too many files: ${entries.length} exceeds limit of ${MAX_SERIES_SCRIPT_FILES}`);
  }
  const dirs = new Set<string>();
  const decoded: [string, Buffer][] = [];
  let totalBytes = 0;
  for (const [rel, raw] of entries) {
    checkBundlePath(rel);
    let parent = posix.dirname(rel);
    while (parent && parent !== '.') {
      dirs.add(parent);
      parent = posix.dirname(parent);
    }
    const buf = decodeBase64(rel, raw);
    totalBytes += buf.length;
    if (totalBytes > MAX_SERIES_SCRIPT_BYTES) {
      throw new HttpError(400, `scripts exceed ${MAX_SERIES_SCRIPT_BYTES / (1024 * 1024)} MiB limit`);
    }
    decoded.push([rel, buf]);
  }
  for (const [rel] of decoded) {
    if (dirs.has(rel)) throw new HttpError(400, `bad path ${rel}: conflicts with directory`);
  }
  return decoded;
}

function assertBaseMatches(sid: string, base: number): SeriesScriptMeta | undefined {
  const current = liveMeta(sid);
  const currentVersion = current?.version ?? 0;
  if (currentVersion !== base) {
    const detail = current
      ? `current live version is ${current.version} (pushed by ${current.by} at ${current.at}), not ${base}`
      : `no version has been pushed yet (current live version is 0), not ${base}`;
    throw new HttpError(409, `conflict: ${detail}`);
  }
  return current;
}

function writeVersion(sid: string, decoded: [string, Buffer][], by: string, base: number, from?: number): SeriesScriptMeta {
  if (!root) throw new Error('series scripts store not opened');
  const current = assertBaseMatches(sid, base);
  const seriesRoot = join(root, sid);
  const versionsDir = join(seriesRoot, 'versions');
  const existing = existsSync(versionsDir)
    ? readdirSync(versionsDir).filter(name => VERSION_DIR.test(name)).map(Number).filter(Number.isSafeInteger)
    : [];
  const next = Math.max(current?.version ?? 0, ...existing) + 1;
  mkdirSync(versionsDir, { recursive: true });
  const stage = join(versionsDir, `${next}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const finalDir = join(versionsDir, String(next));
  const meta: SeriesScriptMeta = { version: next, by, at: new Date().toISOString(), base, ...(from !== undefined && { from }) };
  let promoted = false;
  try {
    mkdirSync(stage, { recursive: true });
    for (const [rel, buf] of decoded) {
      const target = join(stage, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
    }
    writePushedMarker(stage, meta);
    renameSync(stage, finalDir);
    promoted = true;
    swapSymlink(join(seriesRoot, 'live'), posix.join('versions', String(next)));
    return meta;
  } catch (e) {
    rmSync(promoted ? finalDir : stage, { recursive: true, force: true });
    throw e;
  }
}

export function liveSeriesScripts(sid: string): { version: number; dir: string } | undefined {
  checkSeriesId(sid);
  if (!root) return undefined;
  const live = liveResolved(sid);
  return live ? { version: live.meta.version, dir: live.dir } : undefined;
}

export function liveSeriesScriptsDir(sid: string): string | undefined {
  return liveSeriesScripts(sid)?.dir;
}

export function seriesScriptVersions(sid: string): SeriesScriptMeta[] {
  checkSeriesId(sid);
  if (!root) return [];
  const live = liveTargetVersion(sid);
  const versionsDir = join(root, sid, 'versions');
  const vSt = lstatSync(versionsDir, { throwIfNoEntry: false });
  if (!vSt) {
    if (live) throw new Error(`missing series scripts versions dir for ${sid}`);
    return [];
  }
  if (!vSt.isDirectory()) throw new Error(`corrupt series scripts versions dir for ${sid}`);
  const out: SeriesScriptMeta[] = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    const name = entry.name;
    if (!VERSION_DIR.test(name)) continue;
    if (!entry.isDirectory()) {
      if (name === live) throw new Error(`corrupt series scripts version ${name} for ${sid}`);
      continue;
    }
    const f = join(versionsDir, name, '.pushed.json');
    const fSt = lstatSync(f, { throwIfNoEntry: false });
    if (!fSt || !fSt.isFile()) {
      if (name === live) throw new Error(`missing .pushed.json for live series scripts ${sid} version ${name}`);
      continue;
    }
    const raw = readFileSync(f, 'utf8');
    try {
      const meta = parseMeta(raw);
      if (meta && meta.version === Number(name)) out.push(meta);
      else if (name === live) throw new SyntaxError(`corrupt ${f}`);
    } catch (e) {
      if (name === live || !(e instanceof SyntaxError)) throw e;
    }
  }
  return out.sort((a, b) => a.version - b.version);
}

export function seriesScriptVersionFiles(sid: string, n: number): Record<string, string> {
  checkSeriesId(sid);
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) {
    throw new HttpError(400, `invalid version ${n}`);
  }
  if (!root) throw new HttpError(404, `series ${sid} has no scripts version ${n}`);
  const ver = String(n);
  const dir = checkedVersionDir(sid, ver, true);
  if (!readVersionMeta(sid, ver)) {
    throw new HttpError(404, `series ${sid} has no scripts version ${n}`);
  }
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(d => d.isFile())
    .map(d => [relative(dir, join(d.parentPath, d.name)).split(sep).join('/'), d] as const)
    .filter(([rel]) => rel !== '.pushed.json' && rel !== '.pushed.json.tmp' && !rel.split('/').some(seg => refused(seg, false)))
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries.map(([rel, d]) => [rel, readFileSync(join(d.parentPath, d.name)).toString('base64')]));
}

export function seriesScriptVersion(sid: string, version: number | 'live'): SeriesScriptVersion {
  checkSeriesId(sid);
  if (!root) throw new HttpError(404, `series ${sid} has no scripts`);
  if (version === 'live') {
    const meta = liveMeta(sid);
    if (!meta) throw new HttpError(404, `series ${sid} has no live scripts version`);
    return { ...meta, files: seriesScriptVersionFiles(sid, meta.version) };
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new HttpError(400, `invalid version ${version}`);
  }
  const meta = readVersionMeta(sid, String(version));
  if (!meta) throw new HttpError(404, `series ${sid} has no scripts version ${version}`);
  return { ...meta, files: seriesScriptVersionFiles(sid, version) };
}

export function pushSeriesScripts(sid: string, files: Record<string, string>, by: string, base: number): SeriesScriptMeta {
  checkSeriesId(sid);
  const b = checkBase(base);
  const decoded = validateAndDecodeFiles(files);
  return writeVersion(sid, decoded, by, b);
}

export function rollbackSeriesScripts(sid: string, from: number, by: string, base: number): SeriesScriptMeta {
  checkSeriesId(sid);
  const b = checkBase(base);
  if (typeof from !== 'number' || !Number.isSafeInteger(from) || from < 1) {
    throw new HttpError(400, 'from must be a positive integer version');
  }
  assertBaseMatches(sid, b);
  const files = seriesScriptVersionFiles(sid, from);
  const decoded = validateAndDecodeFiles(files);
  return writeVersion(sid, decoded, by, b, from);
}
