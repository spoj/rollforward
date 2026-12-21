import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, extname, join, posix, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { appendLine, bypassing, changes, replaceFile, tree, treeView } from './system.ts';
import { authorityTree, checkSeriesAuthority } from './authority-format.ts';
import { appendMessage, deletedEntry, eventsFile, eventsMetaFile, installMessageBooks, instanceAnchor, instanceMessage, instanceProjection, jsonLines, messagesAt, notesDir, projectInstance, Projection, purgeMessages, unpurged, readBook, readEntries, readMessages, safeEntryJson, setMessageStoreReadOnly, startMessageStore, type Book, type TornTails } from './message-store.ts';
import { commit, committed, pack, type Who } from './git.ts';
import { seriesSettings } from './series.ts';
import { answered, logIndex } from './messages.ts';

// Paths in the screen are /-separated on every system.
const normalize = posix.normalize;

// Writes a read-only file whole, by renaming a temporary file into place, the one a write cut short left removed first. Windows
// refuses to rename over a read-only file, so there the old one is made writable first.
export function replaceReadOnly(path: string, data: string | Buffer) {
  rmSync(path + '.tmp', { force: true });
  writeFileSync(path + '.tmp', data, { mode: 0o444 });
  if (process.platform === 'win32' && existsSync(path)) chmodSync(path, 0o644);
  renameSync(path + '.tmp', path);
}

// Opens `rel` under `base` where a run may have put anything: only a regular file reached without a link, else undefined. A `rel`
// that isn't normal or climbs with .. names nothing. The real path of what was opened is checked, so a folder swapped for a link
// meanwhile is refused too; and what a run made unreadable, or changed as it was opened, is none either.
export function openFileDetailed(base: string, rel: string): { fd?: number; retryableError?: NodeJS.ErrnoException } {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || normalize(rel) !== rel || rel.split('/').includes('..')) return {};
  const path = join(base, rel);
  let fd: number | undefined;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return {};
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile() && readlinkSync(`/proc/self/fd/${fd}`) === join(realpathSync(base), rel)) {
      const out = fd;
      fd = undefined;
      return { fd: out };
    }
    return {};
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'EACCES' || err.code === 'EIO' || err.code === 'EMFILE' || err.code === 'ENFILE') return { retryableError: err };
    if (!['ELOOP', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR'].includes(err.code!)) throw e;
    return {};
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function openFile(base: string, rel: string): number | undefined {
  const res = openFileDetailed(base, rel);
  if (res.retryableError && res.retryableError.code !== 'EACCES') throw res.retryableError;
  return res.fd;
}

export function readFile(base: string, rel: string): string | undefined {
  const fd = openFile(base, rel);
  if (fd === undefined) return undefined;
  try { return readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
}

// What a deleted instance keeps of its folder.
const HOLE = ['instance.json', 'screen.json', 'log.jsonl'];

// Removes what a run may have left anything in, by its name's bytes, as a name needn't be UTF-8, and never through a link: a folder
// it made unreadable or unwritable is the server's own, so is opened up first.
const O_PATH = 0o10000000;
export function wipe(path: Buffer) {
  let p: number;
  try { p = openSync(path, O_PATH | constants.O_NOFOLLOW); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  let dfd = -1;
  try {
    const st = fstatSync(p), self = `/proc/self/fd/${p}`;
    if (st.isDirectory()) {
      if ((st.mode & 0o700) !== 0o700) chmodSync(self, (st.mode | 0o700) & 0o7777);
      dfd = openSync(self, constants.O_RDONLY | constants.O_DIRECTORY);
    }
  } finally { closeSync(p); }
  if (dfd < 0) return unlinkSync(path);
  try {
    const stack = [{ name: Buffer.alloc(0), names: readdirSync(`/proc/self/fd/${dfd}`, { encoding: 'buffer' }), stat: fstatSync(dfd) }];
    while (stack.length) {
      const frame = stack.at(-1)!, name = frame.names.pop();
      if (name) {
        const at = Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]);
        const p = openSync(at, O_PATH | constants.O_NOFOLLOW);
        let sub = -1;
        try {
          const st = fstatSync(p), self = `/proc/self/fd/${p}`;
          if (st.isDirectory()) {
            if ((st.mode & 0o700) !== 0o700) chmodSync(self, (st.mode | 0o700) & 0o7777);
            sub = openSync(self, constants.O_RDONLY | constants.O_DIRECTORY);
          }
        } finally { closeSync(p); }
        if (sub < 0) { unlinkSync(at); continue; }
        try {
          stack.push({ name, names: readdirSync(`/proc/self/fd/${sub}`, { encoding: 'buffer' }), stat: fstatSync(sub) });
        } catch (e) { closeSync(sub); throw e; }
        closeSync(dfd);
        dfd = sub;
      } else {
        if (stack.length === 1) break;
        const child = stack.pop()!, parent = openSync(`/proc/self/fd/${dfd}/..`, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
          const st = fstatSync(parent), expected = stack.at(-1)!.stat;
          if (st.dev !== expected.dev || st.ino !== expected.ino) throw new Error('a folder moved during deletion');
        } catch (e) { closeSync(parent); throw e; }
        closeSync(dfd);
        dfd = parent;
        rmdirSync(Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), child.name]));
      }
    }
  } finally { closeSync(dfd); }
  rmdirSync(path);
}

// wipe() of a large folder holds the server for as long as its disk takes, so this renames it at once into `trash`, a folder of
// the server's own on the same disk, which frees its path, and a worker wipes it from there. A restart cut a wipe short of what is
// left in the trash: emptyTrash() goes on with it.
let wiper: Worker | undefined;
function toWiper(path: string) {
  if (!wiper) {
    const w = new Worker(`
      const { parentPort } = require('node:worker_threads');
      import(${JSON.stringify(import.meta.url)}).then(({ wipe }) => parentPort.on('message', p => {
        try { wipe(Buffer.from(p)); } catch (e) { console.error('could not empty ' + p + ' from the trash', e); }
      }));
    `, { eval: true });
    w.on('error', e => {
      console.error('the trash worker failed', e);
      if (wiper === w) wiper = undefined;
    });
    w.on('exit', () => {
      if (wiper === w) wiper = undefined;
    });
    w.unref();
    wiper = w;
  }
  wiper.postMessage(path);
}
export function wipeAsync(path: Buffer, trash: string) {
  let p: number;
  try { p = openSync(path, O_PATH | constants.O_NOFOLLOW); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  // A folder moves to another only where the server may write it.
  try {
    const st = fstatSync(p);
    if (st.isDirectory() && (st.mode & 0o700) !== 0o700) chmodSync(`/proc/self/fd/${p}`, (st.mode | 0o700) & 0o7777);
  } finally { closeSync(p); }
  mkdirSync(trash, { recursive: true, mode: 0o700 });
  const to = join(trash, randomUUID());
  try {
    renameSync(path, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EXDEV') return wipe(path);
    throw e;
  }
  toWiper(to);
}
export function emptyTrash(trash: string) {
  for (const name of existsSync(trash) ? readdirSync(trash) : []) toWiper(join(trash, name));
}

export type Item = { id: string; name: string; kind: 'input' | 'step' | 'output'; file: string | null; from?: string[]; headline?: string; source?: string; destination?: string };
export type Doc = { rev: number; status: 'open' | 'closed' | 'deleted'; items: Item[] };
export type Entry = { seq: number; at: string; by: string; op: string; [k: string]: unknown };
export type CloseEffects = { accepted: string[]; rolloverWakes: string[] };
export type Outcome = { seq: number; at: string; by: string; run?: number; text: string; item?: string; ref?: string; see?: { inst: string; label: string; thread?: string } };

export class HttpError extends Error {
  status: number;
  upstreamStatus?: number;
  constructor(status: number, message: string, upstreamStatus?: number) {
    super(message);
    this.status = status;
    if (upstreamStatus !== undefined) this.upstreamStatus = upstreamStatus;
  }
}

// The instance index comes from series/<sid>/events/<id>/meta.json. Open and closed instances live under
// series/<sid>/content/<label>/; deleted tombstones live under series/<sid>/deleted/<id>/.
export type Meta = { label: string; series: string };
type EventMeta = { label: string; was?: string };

let root = '';
let index = new Map<string, Meta>();
const trash = () => join(root, '.trash');
const cache = new Map<string, Instance>();

function readMetadata<T>(path: string): T | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile()) throw new Error(`${path}: not a regular metadata file`);
  const text = readFileSync(path, 'utf8');
  try { return JSON.parse(text); } catch { throw new Error(`${path}: invalid metadata JSON`); }
}

function startupDirectory(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  if (!st.isDirectory()) throw new Error(`${path}: not a directory`);
  return readdirSync(path, { withFileTypes: true });
}

function isValidFolderLabel(s: unknown): s is string {
  if (typeof s !== 'string' || !s) return false;
  try { return folderName(s) === s; } catch { return false; }
}

function readEventMeta(path: string, allowAnyLabel = false): EventMeta {
  const m = readMetadata<Record<string, unknown>>(path);
  const validLabel = allowAnyLabel
    ? (v: unknown): v is string => typeof v === 'string' && v.length > 0
    : isValidFolderLabel;
  if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some(k => k !== 'label' && k !== 'was')
    || !validLabel(m.label) || (m.was !== undefined && (!isValidFolderLabel(m.was) || m.was === m.label)))
    throw new Error(`${path}: invalid instance event metadata`);
  return m as EventMeta;
}

function readScreen(dir: string): Doc {
  const path = join(dir, 'screen.json'), doc = readMetadata<Doc & { status: Doc['status'] | 'abandoned' }>(path);
  if (doc === undefined) return { rev: 0, status: 'open', items: [] };
  if (!doc || !Number.isSafeInteger(doc.rev) || doc.rev < 0 || !['open', 'closed', 'abandoned', 'deleted'].includes(doc.status) || !Array.isArray(doc.items))
    throw new Error(`${path}: invalid screen metadata`);
  // Map legacy 'abandoned' to 'closed' on read without rewriting screen.json.
  return doc.status === 'abandoned' ? { ...doc, status: 'closed' } : doc as Doc;
}

const initialScreen = JSON.stringify({ rev: 1, status: 'open', items: [] }, null, 1);
const createFolders = ['upload', 'working'];

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export const repeatNames = { head: 'repeats.json', history: 'repeat-history', attempts: 'repeat-attempts' } as const;
function taskRepeatFiles(dir: string) {
  return [repeatNames.head, `${repeatNames.head}.tmp`, repeatNames.history, repeatNames.attempts]
    .map(name => join(dir, name)).filter(path => lstatSync(path, { throwIfNoEntry: false }));
}

export function ensureSeriesContent(seriesId: string) {
  const content = join(seriesDir(seriesId), 'content');
  const check = join(content, '.check');
  const working = join(check, 'working');
  mkdirSync(content, { recursive: true });
  if (!existsSync(working)) {
    mkdirSync(check, { recursive: true });
    mkdirSync(working, { mode: 0o555 });
    chmodSync(working, 0o555);
  }
}

export function openStore(dataRoot: string, beforeRepair?: () => void, readOnly = false) {
  const manifest = readMetadata<unknown>(join(dataRoot, '.rf', 'tree.json'));
  const authority = manifest === undefined ? undefined : authorityTree(manifest), series = authority?.series ?? {};
  if (authority) checkSeriesAuthority(dataRoot, authority);
  if (lstatSync(join(dataRoot, 'instances'), { throwIfNoEntry: false }))
    throw new Error('legacy instances/ directory found: convert a stopped copy with scripts/migrate-storage-v2.ts');
  const seriesRoot = join(dataRoot, 'series');
  const metas = new Map<string, Meta>(), liveDirs = new Map<string, string>();
  const emptyEventDirs: string[] = [], tails: TornTails = new Map();
  const unpublishedMetaDirs: { evDir: string; files: string[] }[] = [];
  const orphanCandidates: { id: string; sid: string; label: string; source: string; metaPath: string; evDir: string }[] = [];
  const pendingRenames: { id: string; sid: string; from: string; to: string; metaPath: string; label: string }[] = [];
  const pendingMetaCleanups: { id: string; sid: string; metaPath: string; label: string }[] = [];
  const deletedCandidates: { id: string; sid: string; label: string; events: Entry[] }[] = [];
  const eventsByInst = new Map<string, Entry[]>();
  const claimedContent = new Map<string, Set<string>>();
  const claimedDeleted = new Map<string, Set<string>>();
  const claim = (map: Map<string, Set<string>>, sid: string, name: string, where: string) => {
    let set = map.get(sid);
    if (!set) map.set(sid, set = new Set());
    if (set.has(name)) throw new Error(`${where}: duplicate instance label ${name} in series ${sid}`);
    set.add(name);
  };

  const loaded = new Map<string, Book>(), ids = new Set(Object.keys(series));
  for (const d of startupDirectory(seriesRoot)) {
    const dir = join(seriesRoot, d.name);
    if (!d.isDirectory() || !/^[\w-]+$/.test(d.name)) throw new Error(`${dir}: invalid series directory`);
    if (!ids.has(d.name) && readdirSync(dir, { withFileTypes: true }).some(e => !(e.name === '.pylib' && e.isDirectory()))) ids.add(d.name);
  }

  for (const sid of ids) {
    const dir = join(seriesRoot, sid), contentDir = join(dir, 'content');
    const b = readBook(dir, readMessages(dir, tails));
    for (const d of startupDirectory(join(dir, 'events'))) {
      const evDir = join(dir, 'events', d.name);
      if (!d.isDirectory() || !/^[\w-]+$/.test(d.name)) throw new Error(`${evDir}: invalid event directory`);
      const files = startupDirectory(evDir);
      const allowed = new Set(['events.jsonl', 'events.jsonl.tmp', 'meta.json', 'meta.json.tmp']);
      if (files.some(f => !f.isFile() || !allowed.has(f.name))) throw new Error(`${evDir}: unexpected file in events directory`);
      const hasEvents = files.some(f => f.name === 'events.jsonl');
      const hasMeta = files.some(f => f.name === 'meta.json');
      if (!hasEvents && !hasMeta) {
        if (!files.length) emptyEventDirs.push(evDir);
        continue;
      }
      if (!hasEvents && hasMeta) {
        const meta = readEventMeta(eventsMetaFile(dir, d.name));
        if (lstatSync(join(contentDir, meta.label), { throwIfNoEntry: false }))
          throw new Error(`${evDir}: missing events.jsonl for existing content/${meta.label}`);
        unpublishedMetaDirs.push({ evDir, files: files.map(f => join(evDir, f.name)) });
        continue;
      }
      if (hasEvents && !hasMeta) throw new Error(`${evDir}: missing meta.json`);
      const metaPath = eventsMetaFile(dir, d.name), source = eventsFile(dir, d.name);
      const events = readEntries(source, tails);
      const deleted = events[0]?.op === 'delete';
      const meta = readEventMeta(metaPath, deleted);
      if (metas.has(d.name) || deletedCandidates.some(x => x.id === d.name))
        throw new Error(`${evDir}: duplicate instance id ${d.name}`);
      if (deleted) {
        deletedCandidates.push({ id: d.name, sid, label: meta.label, events });
        eventsByInst.set(d.name, events);
        continue;
      }
      if (meta.was !== undefined) {
        const newPath = join(contentDir, meta.label), oldPath = join(contentDir, meta.was);
        const hasNew = lstatSync(newPath, { throwIfNoEntry: false });
        const hasOld = lstatSync(oldPath, { throwIfNoEntry: false });
        if (hasNew && hasOld) throw new Error(`${metaPath}: both content/${meta.was} and content/${meta.label} exist`);
        if (!hasNew && hasOld) {
          if (!hasOld.isDirectory()) throw new Error(`${oldPath}: not a directory`);
          claim(claimedContent, sid, meta.was, metaPath);
          claim(claimedContent, sid, meta.label, metaPath);
          pendingRenames.push({ id: d.name, sid, from: oldPath, to: newPath, metaPath, label: meta.label });
          metas.set(d.name, { series: sid, label: meta.label });
          liveDirs.set(d.name, oldPath);
          eventsByInst.set(d.name, events);
        } else if (hasNew && !hasOld) {
          if (!hasNew.isDirectory()) throw new Error(`${newPath}: not a directory`);
          claim(claimedContent, sid, meta.label, metaPath);
          pendingMetaCleanups.push({ id: d.name, sid, metaPath, label: meta.label });
          metas.set(d.name, { series: sid, label: meta.label });
          liveDirs.set(d.name, newPath);
          eventsByInst.set(d.name, events);
        } else {
          throw new Error(`${metaPath}: neither content/${meta.was} nor content/${meta.label} exists`);
        }
        continue;
      }
      const instPath = join(contentDir, meta.label), st = lstatSync(instPath, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        if (!lstatSync(join(instPath, 'instance.json'), { throwIfNoEntry: false })?.isFile())
          throw new Error(`${instPath}: missing instance.json in content folder`);
        claim(claimedContent, sid, meta.label, metaPath);
        metas.set(d.name, { series: sid, label: meta.label });
        liveDirs.set(d.name, instPath);
        eventsByInst.set(d.name, events);
      } else if (!st) {
        orphanCandidates.push({ id: d.name, sid, label: meta.label, source, metaPath, evDir });
      } else {
        throw new Error(`${instPath}: not a directory`);
      }
    }
    loaded.set(dir, b);
  }

  for (const { id, sid, label } of deletedCandidates) {
    metas.set(id, { series: sid, label });
    claim(claimedDeleted, sid, id, join(seriesRoot, sid, 'deleted', id));
    const delDir = join(seriesRoot, sid, 'deleted', id);
    const oldContentDir = join(seriesRoot, sid, 'content', label);
    const delSt = lstatSync(delDir, { throwIfNoEntry: false });
    if (delSt?.isDirectory()) {
      liveDirs.set(id, delDir);
    } else if (delSt) {
      throw new Error(`${delDir}: not a directory`);
    } else if (isValidFolderLabel(label) && !claimedContent.get(sid)?.has(label) && lstatSync(oldContentDir, { throwIfNoEntry: false })?.isDirectory()) {
      claim(claimedContent, sid, label, oldContentDir);
      liveDirs.set(id, oldContentDir);
    } else {
      liveDirs.set(id, delDir);
    }
  }

  for (const sid of ids) {
    const dir = join(seriesRoot, sid), b = loaded.get(dir)!;
    for (const m of b.messages) {
      if (m.anchor.instance && metas.get(m.anchor.instance)?.series !== sid)
        throw new Error(`${dir}: message ${m.id} anchors to an unknown instance`);
      if (m.entry.op === 'request' && typeof m.entry.source === 'string' && !metas.has(m.entry.source))
        throw new Error(`${dir}: request ${m.id} names an unknown source instance`);
    }
    for (const d of startupDirectory(join(dir, 'content'))) {
      if (d.name === '.notes' || d.name === '.check') {
        if (!d.isDirectory()) throw new Error(`${join(dir, 'content', d.name)}: not a directory`);
        continue;
      }
      if (!d.isDirectory() || !claimedContent.get(sid)?.has(d.name))
        throw new Error(`${join(dir, 'content', d.name)}: unindexed entry in content directory`);
    }
    for (const d of startupDirectory(join(dir, 'deleted'))) {
      if (!d.isDirectory() || !claimedDeleted.get(sid)?.has(d.name))
        throw new Error(`${join(dir, 'deleted', d.name)}: unindexed entry in deleted directory`);
    }
  }

  // Publication moves this exact scratch folder away. A lone create row without that evidence is not safe to drop.
  const scratch = join(dataRoot, '.tmp');
  for (const { id, sid, label, source } of orphanCandidates) {
    const invalid = new Error(`${source}: no matching content folder or unpublished create`), stage = join(scratch, id);
    if (!/^[a-f0-9]{12}$/.test(id) || lstatSync(join(seriesRoot, sid, 'content', label), { throwIfNoEntry: false })) throw invalid;
    if (!lstatSync(scratch, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(stage, { throwIfNoEntry: false })?.isDirectory()) throw invalid;
    const names = new Set(readdirSync(stage));
    if (!['instance.json', 'screen.json', ...createFolders].every(name => names.delete(name)) || names.size > 1) throw invalid;
    const [projection] = names;
    if (projection !== undefined && projection !== 'log.jsonl' && projection !== 'log.jsonl.tmp') throw invalid;
    for (const name of createFolders) {
      const path = join(stage, name);
      if (!lstatSync(path).isDirectory() || readdirSync(path).length) throw invalid;
    }
    const m = readMetadata<Meta & { id?: string }>(join(stage, 'instance.json')), screen = join(stage, 'screen.json');
    const keys = m ? Object.keys(m) : [];
    if (m?.series !== sid || m.label !== label || (m.id !== undefined && m.id !== id)
      || keys.some(k => !['id', 'series', 'label'].includes(k))) throw invalid;
    if (!lstatSync(screen).isFile() || readFileSync(screen, 'utf8') !== initialScreen) throw invalid;
    // Even a torn second row could be history; don't pass the tail repair map.
    const events = readEntries(source), [e] = events;
    if (events.length !== 1 || e.seq !== 1 || e.op !== 'create' || Object.keys(e).length !== 4) throw invalid;
    if (projection) {
      const path = join(stage, projection);
      if (!lstatSync(path).isFile()) throw invalid;
      const bytes = readFileSync(path), initialLog = Buffer.from(jsonLines(events));
      if (!(projection.endsWith('.tmp') ? initialLog.subarray(0, bytes.length) : initialLog).equals(bytes)) throw invalid;
    }
  }

  const replayed = new Map<string, { doc: Doc; log: Entry[]; dir: string }>(), redacted = new Map<string, Entry>();
  for (const [id, m] of metas) {
    const dir = join(seriesRoot, m.series), path = eventsFile(dir, id), events = eventsByInst.get(id)!;
    const log = projectInstance(path, events, loaded.get(dir)!.byInstance.get(id) ?? []);
    if (log[0].op === 'delete' && log[0] !== events[0]) redacted.set(path, log[0]);
    const instDir = liveDirs.get(id)!;
    replayed.set(id, { doc: existsSync(instDir) ? readScreen(instDir) : { rev: 0, status: 'open', items: [] }, log, dir: instDir });
  }

  const validatedJournal = validateBrowserJournal(dataRoot);

  if (readOnly) {
    const repairs: string[] = [];
    for (const [path, { dropped }] of tails) repairs.push(`${path}: torn last line (${dropped} bytes)`);
    for (const path of redacted.keys()) repairs.push(`${path}: deleted tombstone needs redaction`);
    for (const r of pendingRenames) repairs.push(`${r.metaPath}: interrupted rename from ${r.from} to ${r.to}`);
    for (const c of pendingMetaCleanups) repairs.push(`${c.metaPath}: stale rename marker`);
    for (const d of emptyEventDirs) repairs.push(`${d}: empty event directory`);
    for (const u of unpublishedMetaDirs) repairs.push(`${u.evDir}: unpublished create metadata`);
    for (const o of orphanCandidates) repairs.push(`${o.source}: unpublished create event`);
    for (const [id, { doc, log, dir: instDir }] of replayed) {
      const m = metas.get(id)!, sdir = join(seriesRoot, m.series);
      if (log[0]?.op === 'delete') {
        const expectedDel = join(sdir, 'deleted', id);
        if (instDir !== expectedDel) repairs.push(`${instDir}: deleted instance not yet moved to ${expectedDel}`);
        else if (!existsSync(expectedDel)) repairs.push(`${expectedDel}: missing deleted tombstone folder`);
        else {
          const names = readdirSync(expectedDel);
          if (names.some(n => !HOLE.includes(n))) repairs.push(`${expectedDel}: deleted folder contains extra files`);
          if (doc.status !== 'deleted' || doc.items.length) repairs.push(`${expectedDel}/screen.json: deleted status mismatch`);
          if (new Projection(() => join(expectedDel, 'log.jsonl'), log).needsSync()) repairs.push(`${expectedDel}/log.jsonl: projection out of sync`);
        }
        const task = Object.hasOwn(series, m.series) && !!series[m.series].single;
        for (const path of unpurged(loaded, sdir, id, m.label, task)) repairs.push(`${path}: messages of deleted instance ${id} not purged`);
        if (task) {
          if (existsSync(join(sdir, '.pylib'))) repairs.push(`${join(sdir, '.pylib')}: deleted task .pylib not cleared`);
          if (existsSync(notesDir(sdir))) repairs.push(`${notesDir(sdir)}: deleted task notes not cleared`);
          for (const path of taskRepeatFiles(sdir)) repairs.push(`${path}: deleted task repeat data not cleared`);
        }
      } else {
        // Non-deleted instances tolerate both 'open' and 'closed' on disk (reader floor for future close-less cutover).
        if (doc.status === 'deleted') repairs.push(`${instDir}/screen.json: non-deleted instance has deleted status`);
        if (new Projection(() => join(instDir, 'log.jsonl'), log).needsSync()) repairs.push(`${instDir}/log.jsonl: projection out of sync`);
      }
    }
    for (const sid of ids) {
      const sdir = join(seriesRoot, sid);
      if (existsSync(sdir)) {
        const checkWorking = join(sdir, 'content', '.check', 'working');
        if (!lstatSync(checkWorking, { throwIfNoEntry: false })?.isDirectory()) {
          repairs.push(`${checkWorking}: missing .check/working directory`);
        }
      }
    }
    for (const b of loaded.values()) {
      if (b.notes.needsSync()) repairs.push(`${b.notes.path}: notes projection out of sync`);
    }
    if (repairs.length) throw new Error(`read-only verification failed; data store needs repair:\n- ${repairs.join('\n- ')}`);
    setMessageStoreReadOnly(true);
    root = dataRoot;
    index = metas;
    bySeries = undefined;
    seriesIndex();
    cache.clear();
    installMessageBooks(loaded);
    for (const [id, state] of replayed) {
      const inst = new Instance(id, state.dir, state);
      inst.markLogClean();
      cache.set(id, inst);
    }
    for (const b of loaded.values()) b.notes.markClean();
    return;
  }

  // A bad stream anywhere must not change even a recoverable stream elsewhere.
  setMessageStoreReadOnly(false);
  beforeRepair?.();
  for (const dir of [seriesRoot, join(dataRoot, 'agents')]) mkdirSync(dir, { recursive: true });
  for (const [path, { end, dropped }] of tails) {
    truncateSync(path, end);
    console.error(`${path}: dropped a torn last line, ${dropped} bytes`);
  }
  for (const [path, tombstone] of redacted) replaceFile(path, jsonLines([tombstone]), true);
  // A task's instance is renamed only with its series, which leaves its instance.json as it was.
  const relabel = (r: { id: string; sid: string; label: string }, dir: string) => {
    if (!(Object.hasOwn(series, r.sid) && series[r.sid].single)) replaceReadOnly(join(dir, 'instance.json'), JSON.stringify({ id: r.id, label: r.label, series: r.sid }));
  };
  for (const r of pendingRenames) {
    renameSync(r.from, r.to);
    syncDirectory(dirname(r.to));
    replaceFile(r.metaPath, JSON.stringify({ label: r.label }), true);
    relabel(r, r.to);
    replayed.get(r.id)!.dir = r.to;
    console.error(`${r.metaPath}: finished interrupted rename to ${r.label}`);
  }
  for (const c of pendingMetaCleanups) {
    replaceFile(c.metaPath, JSON.stringify({ label: c.label }), true);
    relabel(c, liveDirs.get(c.id)!);
  }
  // The server can clear .tmp only once removal is durable, even after an interrupted repair.
  for (const dir of emptyEventDirs) {
    syncDirectory(dir);
    rmdirSync(dir);
    syncDirectory(dirname(dir));
  }
  for (const u of unpublishedMetaDirs) {
    for (const f of u.files) unlinkSync(f);
    syncDirectory(u.evDir);
    rmdirSync(u.evDir);
    syncDirectory(dirname(u.evDir));
    console.error(`${u.evDir}: removed unpublished create metadata`);
  }
  for (const { source, metaPath, evDir } of orphanCandidates) {
    unlinkSync(source);
    unlinkSync(metaPath);
    syncDirectory(evDir);
    rmdirSync(evDir);
    syncDirectory(dirname(evDir));
    console.error(`${source}: removed an unpublished create event`);
  }
  root = dataRoot;
  index = metas;
    bySeries = undefined;
    seriesIndex();
  cache.clear();
  installMessageBooks(loaded);
  emptyTrash(trash());
  for (const sid of ids) if (existsSync(join(seriesRoot, sid))) ensureSeriesContent(sid);
  for (const [id, state] of replayed) cache.set(id, new Instance(id, state.dir, state));
  const backupsRoot = join(root, '.rf-backups');
  const backupDirs = existsSync(backupsRoot) ? readdirSync(backupsRoot).map(snap => join(backupsRoot, snap)) : [];
  const deletedIds = new Set<string>();
  for (const inst of cache.values()) {
    if (inst.hole) {
      deletedIds.add(inst.id);
      inst.clear(Object.hasOwn(series, inst.seriesId) && !!series[inst.seriesId].single, backupDirs);
    } else {
      inst.syncLog();
      if (readScreen(inst.dir).status !== inst.doc.status) inst.save();
    }
  }
  purgeFlatManifestsForInsts(join(root, '.rf', 'browser-manifests'), deletedIds, { deferReadError: true });
  for (const snap of backupDirs) purgeFlatManifestsForInsts(join(snap, 'browser-manifests'), deletedIds);
  // Reconcile tombstoned/missing instances and unowned orphan spools against the pre-validated browser journal once per writable startup:
  // purge local audit spools before any remote browser probe (even when RF_BROWSER_URL is unset), propagate cleanup errors loudly,
  // and leave .rf/browsers.json entries intact so reap() can still retry remote DELETE.
  const spoolRootDir = join(root, '.rf', 'browser-spool');
  const liveJournalIds = new Set<string>();
  const purgeSpoolIds = new Set<string>();
  for (const [openId, instId] of validatedJournal) {
    const inst = cache.get(instId);
    if (inst && !inst.hole) liveJournalIds.add(openId);
    else purgeSpoolIds.add(openId);
  }
  if (existsSync(spoolRootDir)) {
    for (const name of readdirSync(spoolRootDir)) {
      if (SAFE_SPOOL_ID_RE.test(name) && !liveJournalIds.has(name)) purgeSpoolIds.add(name);
    }
  }
  for (const openId of purgeSpoolIds) {
    try {
      rmSync(join(spoolRootDir, openId), { recursive: true, force: true });
    } catch (e) {
      throw new Error(`failed to purge browser spool ${openId}: ${(e as Error).message}`, { cause: e });
    }
  }
  for (const b of loaded.values()) b.notes.sync();
}

const SAFE_SPOOL_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function isValidBrowserArtifactRel(rel: unknown): boolean {
  if (typeof rel !== 'string' || !rel.startsWith('browser/')) return false;
  const name = rel.slice('browser/'.length);
  return Boolean(name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !/[\x00-\x1f\x7f]/.test(name));
}

function validateBrowserJournal(dataRoot: string): Map<string, string> {
  const browsersJournalPath = join(dataRoot, '.rf', 'browsers.json');
  const out = new Map<string, string>();
  if (!existsSync(browsersJournalPath)) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(browsersJournalPath, 'utf8'));
  } catch (e) {
    throw new Error(`${browsersJournalPath}: invalid browser journal; refusing to sweep browser spools: ${(e as Error).message}`, { cause: e });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${browsersJournalPath}: invalid browser journal (expected JSON object); refusing to sweep browser spools`);
  }
  for (const [openId, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!SAFE_SPOOL_ID_RE.test(openId)) {
      throw new Error(`${browsersJournalPath}: invalid browser journal session id ${JSON.stringify(openId)}; refusing to sweep browser spools`);
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error(`${browsersJournalPath}: invalid browser journal entry ${openId}; refusing to sweep browser spools`);
    }
    const e = rawEntry as Record<string, unknown>;
    const validInst = typeof e.inst === 'string' && SAFE_SPOOL_ID_RE.test(e.inst);
    const validRun = typeof e.run === 'number' && Number.isInteger(e.run) && e.run >= 0;
    const validSite = typeof e.site === 'string' && e.site.length > 0;
    const validEmail = typeof e.email === 'string';
    const validSince = typeof e.since === 'string';
    const validWriteback = typeof e.writeback === 'boolean';
    const validFile = isValidBrowserArtifactRel(e.file);
    const validCdpFile = e.cdpFile === undefined || isValidBrowserArtifactRel(e.cdpFile);
    const validGen = e.generation === undefined || (typeof e.generation === 'number' && Number.isInteger(e.generation) && e.generation >= 0);
    const validAuditV2 = e.auditV2 === undefined || typeof e.auditV2 === 'boolean';
    const validPhase = e.auditV2 === true
      ? (e.phase === undefined || e.phase === 'open' || e.phase === 'sealed' || e.phase === 'published')
      : (e.phase === undefined && e.cdpFile === undefined && e.sealCursors === undefined);
    if (!validInst || !validRun || !validSite || !validEmail || !validSince || !validWriteback || !validFile || !validCdpFile || !validGen || !validAuditV2 || !validPhase) {
      throw new Error(`${browsersJournalPath}: invalid browser journal entry ${openId}; refusing to sweep browser spools`);
    }
    out.set(openId, e.inst as string);
  }
  return out;
}

function purgeFlatManifestsForInsts(manifestsDir: string, deletedIds: ReadonlySet<string>, opts?: { deferReadError?: boolean }) {
  if (!deletedIds.size) return;
  let entries;
  try {
    entries = readdirSync(manifestsDir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    if (opts?.deferReadError && (code === 'EACCES' || code === 'EIO' || code === 'EPERM')) {
      console.error(`deferring flat manifest tombstone scan in ${manifestsDir}:`, e);
      return;
    }
    throw e;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const p = join(manifestsDir, entry.name);
    const raw = readFileSync(p, 'utf8');
    let m: { inst?: unknown } | undefined;
    try { m = JSON.parse(raw) as { inst?: unknown }; } catch { continue; }
    if (typeof m?.inst === 'string' && deletedIds.has(m.inst)) {
      try { rmSync(p, { force: true }); }
      catch (e) { throw new Error(`failed to purge browser manifest ${p}: ${(e as Error).message}`, { cause: e }); }
    }
  }
}

export const newId = () => randomBytes(6).toString('hex');
export const seriesDir = (id: string) => join(root, 'series', id);
export const instanceDirOf = (id: string) => cache.get(id)?.dir;
// AGENTS.md files: agents/company.md, the admins', and agents/<workspace id>.md, each workspace's owners'.
export const agentsFile = (id = 'company') => join(root, 'agents', `${id}.md`);

export const findInstance = (id: string): Instance | undefined => cache.get(id);

export function instance(id: string): Instance {
  const inst = cache.get(id);
  if (!inst) throw new HttpError(404, `no instance ${id}`);
  return inst;
}

export function syncInstanceLog(id: string) {
  cache.get(id)?.syncLog();
}

const byLabel = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label, 'en', { numeric: true });

// Each series' instances by label, frozen, kept with the index as instances are made and renamed (setMeta), so what lists a
// series reads its own, never every instance on the server: the sidebar lists hundreds of series per request. Rebuilt from the
// index only when the index is replaced, as the store opens; `scanned` counts the instances such rebuilds read.
type Label = Readonly<{ id: string; label: string }>;
let bySeries: Map<string, Label[]> | undefined;
const indexStats = { builds: 0, scanned: 0, updates: 0, builtAt: '', buildMs: 0 };
function seriesIndex(): Map<string, Label[]> {
  if (bySeries) return bySeries;
  const start = performance.now(), by = new Map<string, Label[]>();
  for (const [id, m] of index) {
    const l = Object.freeze({ id, label: m.label }), ls = by.get(m.series);
    if (ls) ls.push(l); else by.set(m.series, [l]);
  }
  for (const ls of by.values()) ls.sort(byLabel);
  Object.assign(indexStats, { builds: indexStats.builds + 1, scanned: indexStats.scanned + index.size, builtAt: new Date().toISOString(), buildMs: performance.now() - start });
  return bySeries = by;
}
function setMeta(id: string, meta: Meta) {
  const was = index.get(id);
  index.set(id, meta);
  if (!bySeries) return;
  if (was) bySeries.set(was.series, (bySeries.get(was.series) ?? []).filter(l => l.id !== id));
  bySeries.set(meta.series, [...(bySeries.get(meta.series) ?? []), Object.freeze({ id, label: meta.label })].sort(byLabel));
  indexStats.updates++;
}
export const seriesIndexStats = () => ({ ...indexStats, series: bySeries?.size ?? 0, instances: index.size });
// The index against a fresh scan of it, for rf cache verify: each series whose listing differs.
export function verifyIndexes(): string[] {
  const live = seriesIndex(), fresh = new Map<string, string[]>();
  for (const [id, m] of index) fresh.set(m.series, [...(fresh.get(m.series) ?? []), `${id}:${m.label}`]);
  const ids = new Set([...live.keys(), ...fresh.keys()]), key = (ls: Label[]) => ls.map(l => `${l.id}:${l.label}`).sort().join(',');
  return [...ids].filter(sid => key(live.get(sid) ?? []) !== (fresh.get(sid) ?? []).sort().join(',')
    || (live.get(sid) ?? []).some((l, i, all) => i > 0 && byLabel(all[i - 1], l) > 0)).map(sid => `series ${sid}: its instances differ from the index`);
}

// A series' instances, by label, from the index.
export function labels(seriesId: string): Label[] {
  if (bypassing()) return [...index].filter(([, m]) => m.series === seriesId).map(([id, m]) => ({ id, label: m.label })).sort(byLabel);
  return [...(seriesIndex().get(seriesId) ?? [])];
}

export function instances(seriesId: string): Instance[] {
  return labels(seriesId).map(l => instance(l.id));
}

// Each series' instances as `instances` gives them, for what lists many series at once.
export function instancesBySeries(): (seriesId: string) => Instance[] {
  if (bypassing()) return seriesId => labels(seriesId).map(l => instance(l.id));
  const by = seriesIndex();
  return seriesId => (by.get(seriesId) ?? []).map(l => instance(l.id));
}

// The closed instances of its series before it, by label: the examples it rolls forward from.
// Legacy abandoned instances are excluded from roll-forward examples.
export const closedBefore = (inst: Instance, periods = instances(inst.seriesId)) => periods.filter(i => i.doc.status === 'closed' && !i.isLegacyAbandoned() && i.label.localeCompare(inst.label, 'en', { numeric: true }) < 0);

// A workspace's, a series' or an instance's name is a folder's in a run's view, which holds 255 bytes: one over 200 is refused, leaving
// room for a number freeName() adds.
export function folderName(s: string): string {
  const name = safeName(s);
  if (Buffer.byteLength(name) > 200) throw new HttpError(400, `a name is 200 bytes at most, about 66 Chinese characters, not ${Buffer.byteLength(name)}`);
  return name;
}

// A name is a folder's in a run's view, a line of names.tsv: no slash, control character or line break, which a reader such as
// Python's splitlines() would split it at; and not AGENTS.md, where the instructions the view binds go.
export function safeName(s: string): string {
  const name = s.replace(/[/\\\x00-\x1f\x7f\x85\u2028\u2029]/g, '_');
  if (!name) throw new HttpError(400, 'a name is needed');
  if (name.startsWith('.')) throw new HttpError(400, `a name can't start with a dot: ${s}`);
  if (name === 'AGENTS.md') throw new HttpError(400, "AGENTS.md is the name of the agents' instructions: choose another");
  return name;
}

// Keeps a person's file in folder/ under dir, read-only, under its own name made unique, its stem cut short where the name would
// pass the 255 bytes a file's name holds; answers its path there.
export function keep(dir: string, folder: string, name: string, tmp: string): string {
  const clean = safeName(name), raw = extname(clean), ext = Buffer.byteLength(raw) <= 20 && raw.length < clean.length ? raw : '', stem = clean.slice(0, clean.length - ext.length);
  const fit = (suffix: string) => {
    let s = '';
    for (const c of stem) if (Buffer.byteLength(s + c + suffix + ext) <= 255) s += c; else break;
    return `${folder}/${s}${suffix}${ext}`;
  };
  mkdirSync(join(dir, folder), { recursive: true });
  let file = fit('');
  for (let n = 2; file === 'upload/attachments' || existsSync(join(dir, file)); n++) file = fit(`_${n}`);
  renameSync(tmp, join(dir, file));
  chmodSync(join(dir, file), 0o444);
  return file;
}

function freeLabel(seriesId: string, label: string): string {
  const name = folderName(label);
  if (instances(seriesId).some(i => !i.hole && i.label === name)) throw new HttpError(409, `${name} exists`);
  return name;
}

// A free instance label in a series: base, else base 2, 3 and on, bounded to 200 UTF-8 bytes.
export function nextFreeLabel(seriesId: string, base = 'Untitled'): string {
  const clean = folderName(base), taken = new Set(instances(seriesId).filter(i => !i.hole).map(i => i.label));
  const contentDir = join(seriesDir(seriesId), 'content');
  const fit = (suffix: string) => {
    let s = '';
    for (const c of clean) if (Buffer.byteLength(s + c + suffix) <= 200) s += c; else break;
    return s + suffix;
  };
  let n = fit('');
  for (let k = 2; taken.has(n) || Boolean(lstatSync(join(contentDir, n), { throwIfNoEntry: false })); k++) n = fit(` ${k}`);
  return n;
}

// A new instance starts empty. Its creator is recorded separately from its series owner.
export function createInstance(seriesId: string, label: string, by: string): Instance {
  const name = freeLabel(seriesId, label), id = newId(), stage = join(root, '.tmp', id);
  const book = seriesDir(seriesId), contentDir = join(book, 'content'), dir = join(contentDir, name);
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new HttpError(409, `${name} exists`);
  const meta = { label: name, series: seriesId }, fileMeta = { id, label: name, series: seriesId };
  const source = eventsFile(book, id), metaPath = eventsMetaFile(book, id), events = dirname(dirname(source)), scratch = dirname(stage);
  if (!existsSync(book)) startMessageStore(book);
  ensureSeriesContent(seriesId);
  messagesAt(book);
  mkdirSync(scratch, { recursive: true });
  mkdirSync(stage);
  const create = jsonLines([{ seq: 1, at: new Date().toISOString(), by, op: 'create' }]);
  try {
    for (const folder of createFolders) mkdirSync(join(stage, folder));
    writeFileSync(join(stage, 'instance.json'), JSON.stringify(fileMeta), { mode: 0o444, flush: true });
    writeFileSync(join(stage, 'screen.json'), initialScreen, { mode: 0o444, flush: true });
    writeFileSync(join(stage, 'log.jsonl'), create, { mode: 0o600, flush: true });
    mkdirSync(events, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(source), { mode: 0o700 });
    // Make the scratch proof and all parent links durable before publishing canonical metadata and events.
    for (const path of [stage, scratch, events, contentDir, book, dirname(book), realpathSync(root)]) syncDirectory(path);
  } catch (e) {
    wipe(Buffer.from(stage));
    throw e;
  }
  // Once meta.json / events.jsonl can have been published, leave its staging proof on failure.
  replaceFile(metaPath, JSON.stringify({ label: name }), true);
  replaceFile(source, create, true);
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new HttpError(409, `${name} exists`);
  renameSync(stage, dir);
  syncDirectory(contentDir);
  syncDirectory(scratch);
  setMeta(id, meta);
  const inst = new Instance(id, dir);
  inst.syncLog();
  cache.set(id, inst);
  changes.emit('change', 'tree');
  changes.emit('change', id);
  return inst;
}

export async function renameInstance(inst: Instance, label: string, opts?: { internal?: boolean; guard?: () => string | void; onRenamed?: (next: string) => void }) {
  if (inst.hole) throw new HttpError(409, `${inst.label} was deleted`);
  if (!opts?.internal && (inst.doc.status !== 'open' || inst.closing))
    throw new HttpError(409, `${inst.label} is ${inst.closing ? 'closing' : inst.doc.status}: only open instances can be renamed`);
  let prior;
  do {
    prior = committed(inst.id);
    await prior;
  } while (committed(inst.id) !== prior);
  const guardedLabel = opts?.guard?.();
  if (inst.hole) throw new HttpError(409, `${inst.label} was deleted`);
  if (!opts?.internal && (inst.doc.status !== 'open' || inst.closing))
    throw new HttpError(409, `${inst.label} is ${inst.closing ? 'closing' : inst.doc.status}: only open instances can be renamed`);
  const old = inst.label;
  const next = freeLabel(inst.seriesId, guardedLabel ?? label);
  const contentDir = join(inst.series(), 'content'), oldDir = inst.dir, newDir = join(contentDir, next);
  if (lstatSync(newDir, { throwIfNoEntry: false })) throw new HttpError(409, `${next} exists`);
  const metaPath = eventsMetaFile(inst.series(), inst.id);
  replaceFile(metaPath, JSON.stringify({ label: next, was: old }), true);
  try {
    renameSync(oldDir, newDir);
  } catch (e) {
    if (!lstatSync(newDir, { throwIfNoEntry: false }) && lstatSync(oldDir, { throwIfNoEntry: false })) {
      replaceFile(metaPath, JSON.stringify({ label: old }), true);
    }
    throw e;
  }
  syncDirectory(contentDir);
  replaceFile(metaPath, JSON.stringify({ label: next }), true);
  inst.dir = newDir;
  setMeta(inst.id, { series: inst.seriesId, label: next });
  if (!opts?.internal) replaceReadOnly(join(newDir, 'instance.json'), JSON.stringify({ id: inst.id, label: next, series: inst.seriesId }));
  opts?.onRenamed?.(next);
  changes.emit('change', 'tree');
  changes.emit('change', inst.id);
}

export const NEWS_OPS = new Set(['done', 'comment', 'signoff', 'reject', 'withdraw', 'upload', 'takeover', 'assign', 'authority', 'close', 'abandon', 'delete', 'move']);
const ASK_OPS = new Set(['comment', 'signoff', 'reject', 'withdraw', 'resolve', 'close', 'abandon', 'dismiss', 'done', 'run', 'authority', 'duplicate', 'create', 'upload', 'attach', 'react', 'rename', 'interrupt', 'promote', 'delete']);
const CONV_OPS = new Set(['comment', 'signoff', 'reject', 'withdraw', 'resolve', 'close', 'abandon', 'dismiss', 'run', 'authority', 'duplicate', 'delete']);
const OUTCOME_OPS = new Set(['outcome', 'correction', 'abandon', 'duplicate', 'delete']);

export class Instance {
  dir: string;
  id: string;
  doc: Doc;
  private projection: Projection;
  get log(): Entry[] { return this.projection.entries; }
  // What `copied` answers, kept as the log changes rather than found on each read: the sidebar and the page read it for each entry
  // of a log thousands long.
  private copiedSeq: number;
  closing = false;
  // Semantic revision counters and incremental summaries updated in O(1) per appended entry so proxy call/send/shot entries do not
  // invalidate sidebar, waiting or conversation caches.
  private statsLog: readonly Entry[] | null = null;
  private statsLen = 0;
  private _askRev = 0;
  private _convRev = 0;
  private _outcomeRev = 0;
  private _cost = 0;
  private _estimated = false;
  private _acted = new Set<string>();
  private _news: Entry[] = [];
  private _activeEntry: Entry | undefined;
  private _terminalEvent: Entry | undefined;

  constructor(id: string, dir: string, state?: { doc: Doc; log: Entry[] }) {
    this.id = id;
    this.dir = dir;
    this.doc = state?.doc ?? readScreen(dir);
    this.projection = instanceProjection(this.series(), this.id, () => join(this.dir, 'log.jsonl'), state?.log);
    this.copiedSeq = this.log.findLast(e => e.op === 'duplicate')?.seq ?? 0;
    this.syncStats();
    if (this.hole) this.doc = { rev: this.doc.rev, status: 'deleted', items: [] };
    else if (this._terminalEvent) this.doc = { ...this.doc, status: 'closed' };
  }

  private applyStat(e: Entry) {
    if (ASK_OPS.has(e.op)) this._askRev++;
    if (CONV_OPS.has(e.op)) this._convRev++;
    if (OUTCOME_OPS.has(e.op)) this._outcomeRev++;
    if (e.op === 'duplicate') {
      this._cost = 0;
      this._estimated = false;
      this._terminalEvent = undefined;
    } else if (e.op === 'close' || e.op === 'abandon') {
      this._terminalEvent = e;
    } else if (e.op === 'done' || e.op === 'delete') {
      this._cost += (e.cost as number | undefined) ?? 0;
      if (e.estimated === true) this._estimated = true;
    }
    if (e.by !== 'server' && e.by !== 'agent') this._acted.add(e.by);
    if (NEWS_OPS.has(e.op)) this._news.push(e);
    if (e.op !== 'dismiss') this._activeEntry = e;
  }

  private syncStats() {
    const log = this.log;
    if (this.statsLog !== log || this.statsLen > log.length) {
      this.statsLog = log;
      this.statsLen = 0;
      this._cost = 0;
      this._estimated = false;
      this._acted.clear();
      this._news.length = 0;
      this._activeEntry = undefined;
      this._terminalEvent = undefined;
      this._askRev++;
      this._convRev++;
      this._outcomeRev++;
    }
    while (this.statsLen < log.length) this.applyStat(log[this.statsLen++]);
  }

  get askRev(): number { this.syncStats(); return this._askRev; }
  get convRev(): number { this.syncStats(); return this._convRev; }
  get outcomeRev(): number { this.syncStats(); return this._outcomeRev; }
  get totalCost(): number { this.syncStats(); return +this._cost.toFixed(6); }
  get costEstimated(): boolean { this.syncStats(); return this._estimated; }
  get actedPeople(): ReadonlySet<string> { this.syncStats(); return this._acted; }
  get newsEntries(): readonly Entry[] { this.syncStats(); return this._news; }
  get activeAt(): string { this.syncStats(); return (this._activeEntry ?? this.log.at(-1))?.at || ''; }

  syncLog() { this.projection.sync(); }
  markLogClean() { this.projection.markClean(); }

  // Deleted: its log is its delete entry alone.
  get hole(): boolean {
    return this.log[0]?.op === 'delete';
  }

  get terminalEvent(): Entry | undefined { this.syncStats(); return this._terminalEvent; }

  isLegacyAbandoned(): boolean { return this.terminalEvent?.op === 'abandon'; }

  // Post-close free-text outcome annotations since the latest duplication, projecting legacy correction and abandon ops on read.
  outcomes(): Outcome[] {
    if (this.hole) return [];
    const out: Outcome[] = [];
    for (const e of this.log) {
      if (e.seq <= this.copiedSeq) continue;
      if (e.op === 'outcome') {
        out.push({
          seq: e.seq, at: e.at, by: e.by,
          ...(typeof e.run === 'number' && { run: e.run }),
          text: String(e.text ?? ''),
          ...(typeof e.item === 'string' && { item: e.item }),
          ...(typeof e.ref === 'string' && { ref: e.ref }),
          ...(e.see && typeof e.see === 'object' ? { see: e.see as { inst: string; label: string; thread?: string } } : {}),
        });
      } else if (e.op === 'correction') {
        const raw = String(e.text ?? '');
        const text = typeof e.kind === 'string' && e.kind ? `${e.kind}: ${raw}` : raw;
        out.push({
          seq: e.seq, at: e.at, by: e.by,
          ...(typeof e.run === 'number' && { run: e.run }),
          text,
          ...(typeof e.item === 'string' && { item: e.item }),
          ...(typeof e.ref === 'string' && { ref: e.ref }),
          ...(e.see && typeof e.see === 'object' ? { see: e.see as { inst: string; label: string; thread?: string } } : {}),
        });
      } else if (e.op === 'abandon') {
        out.push({ seq: e.seq, at: e.at, by: e.by, text: 'abandoned' });
      }
    }
    return out;
  }

  append(by: string, op: string, fields: Record<string, unknown> = {}, opts?: { sync?: boolean }): Entry {
    const { seq: _seq, at: _at, by: _by, op: _op, ...safeFields } = fields;
    // Nothing more is said of a deleted instance, such as by a run its deletion cut, as it ends.
    if (this.hole) return { seq: 0, at: new Date().toISOString(), by, op, ...safeFields };
    const s = ['upload', 'comment', 'signoff', 'reject', 'dismiss'].includes(op) && by.includes('@') ? seriesSettings(this.series()) : undefined;
    const e = { seq: this.log.length + 1, at: new Date().toISOString(), by, op, ...safeFields, ...(s && { authorityOwner: s.owner ?? null, ...(s.consent && s.consent.by === s.owner && s.consent.workspace === treeView().series[this.seriesId].workspace && { authorityEpoch: s.epoch }) }) };
    if (instanceMessage(e)) {
      const m = appendMessage(this.series(), instanceAnchor(this.id, e, this.log), e).entry;
      this.syncStats();
      return m;
    }
    appendLine(eventsFile(this.series(), this.id), safeEntryJson(e), 0o600, op === 'close' || Boolean(opts?.sync));
    if (e.op === 'duplicate') this.copiedSeq = e.seq;
    this.projection.update(e);
    this.syncStats();
    changes.emit('change', this.id);
    return e;
  }

  save() {
    const rev = this.doc.rev + 1;
    replaceReadOnly(join(this.dir, 'screen.json'), JSON.stringify({ ...this.doc, rev }, null, 1));
    this.doc.rev = rev;
    changes.emit('change', this.id);
  }

  // Keeps a person's file under folder/ of upload/, read-only, under its own name made unique; answers its path in the instance.
  keep(name: string, tmp: string, folder = 'upload'): string {
    if (this.doc.status !== 'open' || this.closing) throw new HttpError(409, 'the instance was closed during the upload');
    return keep(this.dir, folder, name, tmp);
  }

  upload(by: string, name: string, tmp: string, sha256: string, pane: 'in' | 'out', onto: string | null, quiet: boolean): Entry {
    const file = this.keep(name, tmp), clean = safeName(name), raw = extname(clean), stem = clean.slice(0, clean.length - (Buffer.byteLength(raw) <= 20 && raw.length < clean.length ? raw.length : 0));
    const up = this.append(by, 'upload', { file, pane, onto, sha256, ...(quiet && { quiet: true }) });
    let id = `u${up.seq}`;
    for (let n = 2; this.doc.items.some(i => i.id === id); n++) id = `u${up.seq}_${n}`;
    this.doc.items.push({ id, name: stem, kind: pane === 'in' ? 'input' : 'output', file });
    this.append('server', 'point', { item: id, file, cause: up.seq });
    this.save();
    return up;
  }

  // Its threads' ids. A comment starts a thread, on an item (at a ref) or on the instance, its id c and its seq, and later comments
  // reply under one of its comments, their parent.
  threads(): string[] {
    return [...new Set(this.log.filter(e => e.op === 'comment').map(e => e.thread as string))];
  }

  // The agent's asks still waiting on people: those no one answered.
  asking(owner?: string): Entry[] {
    const from = this.copied;
    const log = this.log;
    return (logIndex(log).byOp.get('comment') ?? []).filter(e => e.seq > from && e.by === 'agent' && e.ask && !answered(log, e, log.length, owner));
  }

  // Closing freezes the instance (open -> closed), approving nothing: the asks still waiting are accepted as the agent said it did
  // them. It commits the folder in the caller's name. Status stays 'open' while `closing` holds the write lock, and flips to
  // 'closed' only once the durable close event lands.
  async close(
    by: Who,
    opts: boolean | { quiet?: boolean; skipFileCheck?: boolean; deferCompaction?: boolean; allow?: () => CloseEffects | void } = false,
  ) {
    const quiet = typeof opts === 'boolean' ? opts : !!opts.quiet;
    const skipFileCheck = typeof opts !== 'boolean' && opts.skipFileCheck;
    const deferCompaction = typeof opts !== 'boolean' && opts.deferCompaction;
    const allow = typeof opts === 'boolean' ? undefined : opts.allow;
    this.closing = true;
    try {
      await committed(this.id);
      if (this.hole) throw new HttpError(409, `${this.label} was deleted during the close`);
      allow?.();
      if (!skipFileCheck) {
        for (const i of this.doc.items) if (i.file !== null) {
          const fd = openFile(this.dir, i.file);
          if (fd === undefined) throw new HttpError(409, `${i.id}: no file ${i.file}`);
          closeSync(fd);
        }
      }
      const hash = await commit(this.id, by, `Close ${this.label}`, undefined, {
        allow: () => {
          if (this.hole) throw new HttpError(409, `${this.label} was deleted during the close`);
          allow?.();
        },
        deferCompaction,
      });
      if (!deferCompaction) await pack(this.id);
      if (this.hole) throw new HttpError(409, `${this.label} was deleted during the close`);
      const effects = allow?.();
      const accepted = effects?.accepted ?? this.asking(by.email).map(e => `c${e.seq}`);
      // Persist the terminal audit event durably before screen.json or schedule cleanup: once logged, the close is final.
      this.append(by.email, 'close', {
        ...(accepted.length && { accepted }), ...(effects && { rolloverWakes: effects.rolloverWakes }), commit: hash,
        ...(deferCompaction && { deferCompaction }), ...(quiet && { quiet: true }),
      });
      this.doc.status = 'closed';
      this.save();
    } finally {
      this.closing = false;
    }
  }

  // The tombstone precedes waiting for runs and commits: a restart finishes clearing the folder.
  markDeleted(by: string, fields: Record<string, unknown>): Entry {
    const e = deletedEntry({ ...fields, seq: this.log.length + 1, at: new Date().toISOString(), by, op: 'delete' });
    replaceFile(eventsFile(this.series(), this.id), jsonLines([e]), true);
    this.copiedSeq = 0;
    this.doc = { rev: this.doc.rev, status: 'deleted', items: [] };
    this.projection.update([e]);
    this.syncStats();
    purgeMessages(this.series(), this.id, this.label, !!tree().series[this.seriesId]?.single);
    return e;
  }

  clear(task = !!tree().series[this.seriesId]?.single, backupDirs?: string[]) {
    purgeMessages(this.series(), this.id, this.label, task);
    const delRoot = join(this.series(), 'deleted'), delDir = join(delRoot, this.id);
    if (this.dir !== delDir) {
      mkdirSync(delRoot, { recursive: true });
      const hasOld = !!lstatSync(this.dir, { throwIfNoEntry: false });
      const hasDel = !!lstatSync(delDir, { throwIfNoEntry: false });
      if (hasOld && !hasDel) {
        const oldParent = dirname(this.dir);
        renameSync(this.dir, delDir);
        syncDirectory(oldParent);
        syncDirectory(delRoot);
      } else if (hasOld && hasDel) {
        wipeAsync(Buffer.from(this.dir), trash());
      } else if (!hasDel) {
        mkdirSync(delDir, { recursive: true });
      }
      this.dir = delDir;
    } else if (!existsSync(delDir)) {
      mkdirSync(delDir, { recursive: true });
    }
    this.syncLog();
    if (!lstatSync(join(this.dir, 'instance.json'), { throwIfNoEntry: false })?.isFile()) {
      replaceReadOnly(join(this.dir, 'instance.json'), JSON.stringify({ id: this.id, label: this.label, series: this.seriesId }));
    }
    const was = readScreen(this.dir);
    if (was.status !== 'deleted' || was.items.length || !lstatSync(join(this.dir, 'screen.json'), { throwIfNoEntry: false })?.isFile()) {
      this.doc = { rev: this.doc.rev, status: 'deleted', items: [] };
      this.save();
    }
    for (const name of readdirSync(this.dir, { encoding: 'buffer' })) if (!HOLE.includes(name.toString('latin1'))) wipeAsync(Buffer.concat([Buffer.from(this.dir + sep), name]), trash());
    if (task) {
      const dir = this.series(), repeatFiles = taskRepeatFiles(dir);
      // Move whole histories off the task without walking them on the event loop. Sync the removals
      // before reporting success; the durable tombstone makes startup retry an interrupted cleanup.
      for (const path of repeatFiles) wipeAsync(Buffer.from(path), trash());
      if (repeatFiles.length) syncDirectory(dir);
      wipeAsync(Buffer.from(join(dir, '.pylib')), trash());
      wipeAsync(Buffer.from(notesDir(dir)), trash());
    }
    if (/^[a-zA-Z0-9_-]{1,80}$/.test(this.id)) {
      const liveManifests = join(root, '.rf', 'browser-manifests');
      rmSync(join(liveManifests, this.id), { recursive: true, force: true });
      const snaps = backupDirs ?? (existsSync(join(root, '.rf-backups')) ? readdirSync(join(root, '.rf-backups')).map(s => join(root, '.rf-backups', s)) : []);
      for (const snap of snaps) rmSync(join(snap, 'browser-manifests', this.id), { recursive: true, force: true });
      if (backupDirs === undefined) {
        const one = new Set([this.id]);
        purgeFlatManifestsForInsts(liveManifests, one);
        for (const snap of snaps) purgeFlatManifestsForInsts(join(snap, 'browser-manifests'), one);
      }
    }
  }

  put(text: string, run: number) {
    let doc: Doc;
    try { doc = JSON.parse(text); } catch (e) { throw new HttpError(400, `not JSON: ${(e as Error).message}`); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new HttpError(400, 'screen must be an object');
    if (doc.rev == null) throw new HttpError(400, 'missing rev: take it from rf show and merge');
    if (doc.rev !== this.doc.rev) throw new HttpError(409, `stale rev ${doc.rev}: each put and upload moves the screen on: run rf show and merge`);
    if (doc.status !== undefined && doc.status !== this.doc.status && !(this.doc.status === 'open' && ['closed', 'abandoned'].includes(doc.status as string))) throw new HttpError(400, 'status is set by the server; leave it out or as it is');
    if (!Array.isArray(doc.items)) throw new HttpError(400, 'items must be an array');
    const MAX_SCREEN_ITEMS = 2000, MAX_SCREEN_EDGES = 20_000;
    if (doc.items.length > MAX_SCREEN_ITEMS) throw new HttpError(400, `too many items on screen (${doc.items.length} > ${MAX_SCREEN_ITEMS})`);
    const errors: string[] = [], ids = new Set<string>();
    const old = new Map(this.doc.items.map(i => [i.id, i]));
    for (const i of doc.items) {
      if (!i || typeof i !== 'object' || Array.isArray(i)) { errors.push('each item must be an object'); continue; }
      if (typeof i.id !== 'string' || !i.id || ids.has(i.id)) errors.push(`item id missing or repeated: ${JSON.stringify(i.id)}`);
      ids.add(i.id);
      if (typeof i.name !== 'string' || !i.name) errors.push(`${i.id}: name missing`);
      if (!['input', 'step', 'output'].includes(i.kind)) errors.push(`${i.id}: kind must be "input", "step" or "output"`);
      for (const k of ['headline', 'source', 'destination', 'from'] as const) if ((i as Record<string, unknown>)[k] === null) delete i[k];
      if (i.from !== undefined && !Array.isArray(i.from)) errors.push(`${i.id}: from must be a list of item ids`);
      for (const k of ['headline', 'source', 'destination'] as const) if (i[k] !== undefined && typeof i[k] !== 'string') errors.push(`${i.id}: ${k} must be a string`);
      if (i.file !== null) {
        const ok = typeof i.file === 'string' && normalize(i.file) === i.file && /^(upload|working)\/./.test(i.file) && !i.file.split('/').includes('..');
        if (!ok) errors.push(`${i.id}: file must be null or a path under upload/ or working/, relative to the instance folder`);
        else {
          const fd = openFile(this.dir, i.file);
          if (fd === undefined) errors.push(`${i.id}: no file ${i.file} (links are not followed)`);
          else closeSync(fd);
        }
      }
    }
    const from = new Map<string, string[]>();
    let totalEdges = 0;
    for (const i of doc.items) {
      if (!i || typeof i !== 'object' || Array.isArray(i)) continue;
      const fs = Array.isArray(i.from) ? i.from : [];
      totalEdges += fs.length;
      from.set(i.id, fs);
    }
    if (totalEdges > MAX_SCREEN_EDGES) throw new HttpError(400, `too many item dependencies (${totalEdges} > ${MAX_SCREEN_EDGES})`);
    for (const [id, fs] of from) for (const f of fs) if (!from.has(f)) errors.push(`${id}: from names no item ${JSON.stringify(f)}`);
    if (errors.length) throw new HttpError(400, errors.join('\n'));
    const indeg = new Map<string, number>(), rev = new Map<string, string[]>();
    for (const id of from.keys()) { indeg.set(id, 0); rev.set(id, []); }
    for (const [id, fs] of from) {
      const uniq = new Set(fs);
      indeg.set(id, uniq.size);
      for (const dep of uniq) rev.get(dep)!.push(id);
    }
    const queue: string[] = [];
    for (const [id, d] of indeg) if (d === 0) queue.push(id);
    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi];
      indeg.delete(cur);
      for (const dependent of rev.get(cur)!) {
        const next = indeg.get(dependent)! - 1;
        indeg.set(dependent, next);
        if (next === 0) queue.push(dependent);
      }
    }
    if (indeg.size) throw new HttpError(400, `from goes round in a circle among ${[...indeg.keys()].join(', ')}`);

    for (const i of doc.items) {
      const o = old.get(i.id);
      if (i.file !== (o?.file ?? null) && i.file !== null) {
        this.append('agent', 'point', { run, item: i.id, file: i.file, was: o?.file ?? null });
      } else if (i.file === null && o?.file) this.append('agent', 'point', { run, item: i.id, file: null, was: o.file });
      if (!o || o.name !== i.name || o.kind !== i.kind || JSON.stringify(o.from) !== JSON.stringify(i.from) || o.headline !== i.headline || o.source !== i.source || o.destination !== i.destination)
        this.append('agent', 'item', { run, item: i.id, name: i.name, kind: i.kind, from: i.from, headline: i.headline, source: i.source, destination: i.destination });
    }
    for (const o of this.doc.items) if (!ids.has(o.id)) this.append('agent', 'remove', { run, item: o.id, name: o.name, kind: o.kind, ...(o.file !== null && { file: o.file }) });
    this.doc = { rev: this.doc.rev, status: this.doc.status, items: doc.items };
    this.save();
    return this.doc.rev;
  }

  // A copy, which earlier versions made, starts its own history at its latest duplicate entry: what came before is the copied
  // instance's, settled, pending nothing.
  get copied(): number {
    return this.copiedSeq;
  }

  get meta(): Meta {
    return index.get(this.id)!;
  }

  get label(): string {
    return this.meta.label;
  }

  get seriesId(): string {
    return this.meta.series;
  }

  series(): string {
    return seriesDir(this.seriesId);
  }
}

export function logHeadSeq(log: readonly Entry[]): number {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if ((e.op !== 'corrected' && e.op !== 'said') || e.seq === i + 1) return e.seq;
  }
  return log.length;
}
