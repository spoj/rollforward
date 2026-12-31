import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { redactEvidenceTarget } from './evidence-redaction.ts';
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { BlockList } from 'node:net';
import { dirname, join } from 'node:path';
import { AUTHORITY_FORMAT, authorityTree } from './authority-format.ts';
import type { Policy, Weights } from './routing.ts';

// The data root's .rf/ holds what only the server uses: the people who can sign in, the sessions' key, and tree.json, the
// workspaces and series by id.

// A workspace's people are each an email or an Entra group's id. Owners manage who is in it; owners and members see and work in all
// of it. A workspace with neither is the admins'. Its proposal, a manager's, merges it into another workspace, or moves one of its
// series there, once a manager of that one accepts (server.ts); moved lists the series it moved out, which its people see go.
// A merge's `had` is the series the workspace had as it was proposed. Its readers are the workspaces whose agents its managers let
// read it.
export type Proposal = { kind: 'merge' | 'move'; to: string; series?: string; had?: string[]; by: string; at: string };
export type Workspace = { name: string; owners: string[]; members: string[]; viewers?: string[]; archived?: boolean; proposal?: Proposal; moved?: { name: string; to: string; at: string }[]; readers?: string[] };
// A task is a series marked single, holding one instance, named by its label until it is made a series.
export type Series = { name: string; workspace: string; archived?: boolean; single?: boolean; weights?: Weights };
// groups labels Entra groups by id, as people see them.
export type Tree = { workspaces: Record<string, Workspace>; series: Record<string, Series>; groups?: Record<string, string>; routing?: Pick<Policy, 'configs' | 'default'> };

let dir = '';

// What changed, for the page's event stream: an instance's id, or "tree" for anything in .rf/ such as names, wakes or logins.
export const changes = new EventEmitter().setMaxListeners(0);

export function initSystem(root: string, readOnly = false) {
  dir = join(root, '.rf');
  acts = undefined;
  views.clear();
  if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// Its objects have no prototype, so a key a request names, such as __proto__ or constructor, finds nothing that isn't there.
let parses = 0;
// Whole-file parses of .rf/ so far, which rf cache check counts across what it measures.
export const parseCount = () => parses;
export function readJson<T>(name: string, fallback: T): T {
  parses++;
  const p = join(dir, name);
  return JSON.parse(existsSync(p) ? readFileSync(p, 'utf8') : JSON.stringify(fallback), (_, v) => v?.constructor === Object ? Object.setPrototypeOf(v, null) : v);
}

// Writes a file whole, by renaming a temporary file into place, so a write cut short leaves the old one.
export function replaceFile(path: string, data: string | Buffer, durable = false) {
  if (durable) rmSync(path + '.tmp', { force: true });
  writeFileSync(path + '.tmp', data, { mode: 0o600, ...(durable && { flag: 'wx', flush: true }) });
  renameSync(path + '.tmp', path);
  if (durable) {
    const fd = openSync(dirname(path), 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

export function writeJson(name: string, data: unknown, actor?: string) {
  replaceFile(join(dir, name), JSON.stringify(data, null, 1));
  touchView(join(dir, name));
  changes.emit('change', 'tree', actor);
}

// ---- Read-only views of .rf/ files, for what only reads them: each file parsed once per write rather than once per call, as
// the sidebar reads the tree and the people per series and per instance (AGENTS.md). A view is frozen, so no reader changes it for
// the next; what changes a file reads it afresh with readJson and writes it with writeJson, which moves its generation on. Its
// stamp, the file's inode, size and change time, catches a write that didn't go through writeJson, as replaceFile's rename makes
// a new inode and a write in place a new size or time.
type View = { gen: number; stamp: string; value: unknown; read: () => unknown; label: string };
type ViewStat = { name: string; files: number; hits: number; misses: number; buildMs: number; builtAt: string; reason: string };
const generations = new Map<string, number>(), views = new Map<string, View>(), viewStat = new Map<string, ViewStat>();
const stampOf = (path: string) => {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : 'none';
};
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
// What a file at `path` holds, as `read` makes it, frozen, made again only once the file changes. `label` groups files read alike,
// such as every series' series.json, in rf cache.
export function fileView<T>(path: string, read: () => T, label = path): T {
  if (bypass) return deepFreeze(read());
  const gen = generations.get(path) ?? 0, stamp = stampOf(path), was = views.get(path);
  const s = viewStat.get(label) ?? { name: label, files: 0, hits: 0, misses: 0, buildMs: 0, builtAt: '', reason: '' };
  viewStat.set(label, s);
  if (was && was.gen === gen && was.stamp === stamp) { s.hits++; return was.value as T; }
  const start = performance.now(), value = deepFreeze(read());
  if (!was) s.files++;
  views.set(path, { gen, stamp, value, read, label });
  Object.assign(s, { misses: s.misses + 1, buildMs: performance.now() - start, builtAt: new Date().toISOString(),
    reason: !was ? 'first read' : was.gen !== gen ? 'written' : 'changed on disk' });
  return value;
}
// A file of .rf/ as a view; `build` derives what the view holds from the parsed file, such as indexes of it, once per parse.
export function readView<T>(name: string, fallback: unknown, build: (parsed: any) => T = (parsed: T) => parsed): T {
  return fileView(join(dir, name), () => build(readJson(name, fallback)), name);
}
// A write to a file a view reads, other than writeJson's, moves its generation on.
export const touchView = (path: string) => void generations.set(path, (generations.get(path) ?? 0) + 1);
// rf cache check's fresh answer: within , every view, memo and index is made afresh and kept nowhere, so what the caches answer
// can be set beside it. Synchronous, so no other request runs meanwhile and sees caches turned off.
let bypass = false;
export const bypassing = () => bypass;
export function withoutCaches<T>(f: () => T): T {
  const was = bypass;
  bypass = true;
  try { return f(); } finally { bypass = was; }
}
export const viewStats = (): ViewStat[] => [...viewStat.values()].map(s => ({ ...s }));
// A memo keyed on what it's made from rather than on a file, such as a series' conversation, counted with the views for rf cache.
// Not frozen, unlike a view: what it holds may share objects with what it's made from, such as a message book's entries, which their
// own code goes on changing; its readers only read it.
export function memo<T>(label: string, entries: Map<string, { key: string; value: T }>, id: string, key: string, make: () => T): T {
  if (bypass) return make();
  const s = viewStat.get(label) ?? { name: label, files: 0, hits: 0, misses: 0, buildMs: 0, builtAt: '', reason: '' }, was = entries.get(id);
  viewStat.set(label, s);
  if (was?.key === key) { s.hits++; return was.value; }
  const start = performance.now(), value = make();
  if (!was) s.files++;
  entries.set(id, { key, value });
  Object.assign(s, { misses: s.misses + 1, buildMs: performance.now() - start, builtAt: new Date().toISOString(), reason: was ? 'its sources changed' : 'first read' });
  return value;
}
// Each view against its file as it is now, for rf cache verify: the files whose view differs from a fresh read of them.
export function verifyViews(): string[] {
  return [...views].filter(([path, v]) => v.stamp === stampOf(path) && v.gen === (generations.get(path) ?? 0)
    && JSON.stringify(v.value) !== JSON.stringify(v.read())).map(([path, v]) => `${v.label === path ? path : `${v.label} (${path})`}: the view differs from the file`);
}

// An append a write error cut short, as on a full disk, is taken back. A last line a kill or a power cut left unended is dropped
// as a log is next read, and the server says so.
export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const all = readFileSync(path), end = all.lastIndexOf(10) + 1;
  if (end < all.length) {
    console.error(`${path}: dropped a torn last line, ${all.length - end} bytes: ${all.subarray(end, end + 200).toString()}`);
    truncateSync(path, end);
  }
  return all.subarray(0, end).toString().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// Drop an incomplete trailing line without loading the whole file into memory.
export function dropTornLine(path: string) {
  if (!existsSync(path)) return;
  const fd = openSync(path, 'r');
  let size = 0, end = 0;
  try {
    size = fstatSync(fd).size;
    if (!size) return;
    const chunk = Buffer.alloc(64 * 1024);
    for (let pos = size; pos > 0;) {
      const len = Math.min(chunk.length, pos);
      pos -= len;
      const n = readSync(fd, chunk, 0, len, pos);
      const idx = chunk.subarray(0, n).lastIndexOf(10);
      if (idx !== -1) { end = pos + idx + 1; break; }
    }
  } finally { closeSync(fd); }
  if (end < size) {
    console.error(`${path}: dropped a torn last line, ${size - end} bytes`);
    truncateSync(path, end);
  }
}

export function appendLine(path: string, line: string, mode?: number, durable = false) {
  const fd = openSync(path, 'a', mode), size = fstatSync(fd).size;
  try {
    appendFileSync(fd, line + '\n');
    if (durable) fsyncSync(fd);
  } catch (e) {
    ftruncateSync(fd, size);
    throw e;
  } finally {
    closeSync(fd);
  }
}

export const rfDir = () => dir;

// The system's log, .rf/log.jsonl: what people did beyond an instance, one act a line, by seq, each by who did it; an instance's acts
// are in its own log. A secret, or a file's content, is never written: such a field goes, however deep.
const UNLOGGED = ['key', 'header', 'token', 'secret', 'password', 'data', 'files'];
let acts: number | undefined;
export function act(by: string, fields: Record<string, unknown>) {
  const p = join(dir, 'log.jsonl');
  if (acts === undefined) {
    let count = 0;
    if (existsSync(p)) {
      const fd = openSync(p, 'r'), chunk = Buffer.alloc(64 * 1024);
      let offset = 0, end = 0, nonempty = false;
      try {
        for (let n; (n = readSync(fd, chunk)) > 0; offset += n) {
          for (let i = 0; i < n; i++) {
            if (chunk[i] === 10) {
              if (nonempty) count++;
              nonempty = false;
              end = offset + i + 1;
            } else nonempty = true;
          }
        }
      } finally { closeSync(fd); }
      if (end < offset) {
        console.error(`${p}: dropped a torn last line, ${offset - end} bytes`);
        truncateSync(p, end);
      }
    }
    acts = count;
  }
  // A body over 4 KB keeps its small fields, a larger one as its size.
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? '');
  if (size(fields.body) > 4096) {
    const body = fields.body, bytes = size(body), small = body && typeof body === 'object' && !Array.isArray(body)
      ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, size(v) > 256 ? { truncated: size(v) } : v])) : undefined;
    fields = { ...fields, body: small && size(small) <= 4096 ? small : { truncated: bytes } };
  }
  appendLine(
    p,
    JSON.stringify({ ...fields, seq: acts + 1, at: new Date().toISOString(), by }, (k, v) =>
      UNLOGGED.includes(k) ? undefined : ((k === 'url' || k === 'keepalive') && typeof v === 'string' ? redactEvidenceTarget(v) : v)),
    0o600,
  );
  acts++;
}

// What each person has seen of each instance, the last seq of its log they viewed, and since when, before which nothing is new to
// them: .rf/seen/EMAIL.json. outcomes: the last outcome of each they dismissed from Waiting on you, which viewing doesn't do.
type Seen = { since: string; at: Record<string, number>; outcomes?: Record<string, number> };
const seenBy = new Map<string, Seen>();
export function seen(email: string): Seen {
  if (!seenBy.has(email)) seenBy.set(email, readJson(`seen/${email}.json`, { since: new Date().toISOString(), at: {} }));
  return seenBy.get(email)!;
}

// Acknowledging work also refreshes Waiting in the person's other browsers: theirs alone, as 'seen', since no one else's page
// shows what this person has seen (server.ts events()).
export function see(email: string, id: string, seq: number) {
  const s = seen(email);
  if (s.at[id] === seq) return;
  s.at[id] = seq;
  mkdirSync(join(dir, 'seen'), { recursive: true });
  replaceFile(join(dir, 'seen', `${email}.json`), JSON.stringify(s));
  changes.emit('seen', email, id);
}

// Takes an instance's outcomes, up to seq, off a person's own Waiting on you. The outcomes stay on the instance, whose log is frozen.
export function dismissOutcomes(email: string, id: string, seq: number) {
  const s = seen(email);
  if (seq <= (s.outcomes?.[id] ?? 0)) return;
  (s.outcomes ??= {})[id] = seq;
  mkdirSync(join(dir, 'seen'), { recursive: true });
  replaceFile(join(dir, 'seen', `${email}.json`), JSON.stringify(s));
  changes.emit('seen', email, id);
}

export function seeMany(email: string, entries: Iterable<[string, number]>): number {
  const s = seen(email);
  let changed = 0;
  for (const [id, seq] of entries) {
    if (seq > (s.at[id] ?? 0)) {
      s.at[id] = seq;
      changed++;
    }
  }
  if (!changed) return 0;
  mkdirSync(join(dir, 'seen'), { recursive: true });
  replaceFile(join(dir, 'seen', `${email}.json`), JSON.stringify(s));
  changes.emit('seen', email, 'tree');
  return changed;
}

// A 32-byte key. Where systemd runs the server, it's the credential of that name (LoadCredentialEncrypted=, sealed to the machine's
// TPM), so a copy of the data holds only ciphertext; elsewhere, as in the container image, it's made once and kept in .rf/.
export function key(name: string): Buffer {
  const p = process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, name) : join(dir, name);
  if (!process.env.CREDENTIALS_DIRECTORY && !existsSync(p)) {
    try { writeFileSync(p, randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  return Buffer.from(fileView(p, () => readFileSync(p).toString('base64'), name), 'base64');
}

export const everyone = (w: Workspace) => [...w.owners, ...w.members, ...(w.viewers ?? [])];

// Owners, members and viewers see a workspace and everything in it, by their email or an Entra group they're in; admins see every
// one. Owners and members work in it; its viewers change nothing in it. Someone in it twice, as by a group, has the stronger role. A
// workspace with no one in it is the admins'. Owners and admins manage who is in it.
type Who = { email: string; role: string; groups: string[] };
export const isIn = (who: Who, people: string[]) => people.some(p => p === who.email || who.groups.includes(p));
// A list of people as workspaces, websites and capabilities take them: emails and Entra group ids.
export const isPeople = (list: unknown): list is string[] => Array.isArray(list)
  && list.every(p => typeof p === 'string' && /^[^@\s]+@[^@\s]+$|^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p));
export const canSee = (who: Who, w: Workspace) => who.role === 'admin' || isIn(who, everyone(w));
export const canWork = (who: Who, w: Workspace) => who.role === 'admin' || isIn(who, w.owners) || isIn(who, w.members);
export const canManage = (who: Who, w: Workspace) => who.role === 'admin' || isIn(who, w.owners);

export function tree(): Tree {
  return authorityTree(readJson('tree.json', { ...AUTHORITY_FORMAT, tree: { workspaces: {}, series: {} } }));
}
// The tree for what only reads it (readView): frozen, parsed once per write. tree() stays for what changes it.
export const treeView = (): Tree => readView('tree.json', { ...AUTHORITY_FORMAT, tree: { workspaces: {}, series: {} } }, authorityTree);

export function saveTree(t: Tree, actor?: string) {
  if (t.groups && Object.keys(t.groups).length) {
    const unused = new Set(Object.keys(t.groups));
    for (const w of Object.values(t.workspaces)) {
      for (const p of everyone(w)) unused.delete(p);
      if (!unused.size) break;
    }
    for (const g of unused) delete t.groups[g];
  }
  writeJson('tree.json', { ...AUTHORITY_FORMAT, tree: t }, actor);
}

export function forgetPerson(email: string) {
  const t = tree();
  for (const w of Object.values(t.workspaces)) {
    w.owners = w.owners.filter(p => p !== email);
    w.members = w.members.filter(p => p !== email);
    if (w.viewers) w.viewers = w.viewers.filter(p => p !== email);
  }
  saveTree(t);
}

// The addresses no run's own request, nor a person's own website, reaches: private, loopback, link-local and Azure's WireServer.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
export const isPrivate = (a: { address: string; family: number }) => {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a.address)?.[1];
  return v4 ? PRIVATE.check(v4, 'ipv4') : PRIVATE.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4');
};
