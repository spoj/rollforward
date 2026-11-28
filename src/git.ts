import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, createReadStream, existsSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open as openAsync, readFile as readFileAsync, rename as renameAsync } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { syncInstanceLog } from './store.ts';

// Each run's end, each sign-off, each Close, each rf commit and each upload or comment that starts no run commits the whole instance
// folder to its own repository, .git in the folder, which only the server writes and runs read. The server reads every file itself
// and streams them to git fast-import, so nothing a run leaves in the folder, such as a .gitignore, a repository of its own or a file
// swapped for a link, changes what a commit holds: every regular file, whatever its size or type, and links as links. Only what git
// can't hold is left out: a name it refuses, such as a .git, and what is neither a file nor a link, such as a FIFO. One instance's
// commits go one at a time. A commit is refused where the files it would read have over HOLES bytes of holes, which sparse files
// read as zeros but don't hold, so a run can't have one read terabytes it never wrote.
export type Who = { name: string; email: string };
export const AGENT: Who = { name: 'rollforward agent', email: 'agent@rollforward' };
const HOLES = 4n << 30n;

// The server's git, with none of the settings of whoever runs it.
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = async (dir: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd: dir, env })).stdout.trim();
const queue = new Map<string, Promise<unknown>>();

// A closed instance's history no longer grows, so its objects go into one pack instead of a file each, and what a failed commit
// left behind goes.
export function pack(dir: string) {
  if (gone.has(dir)) return Promise.reject(new Error('the instance was deleted, with its history'));
  const next = (queue.get(dir) ?? Promise.resolve()).then(() => git(dir, 'gc', '-q', '--prune=now'));
  queue.set(dir, next.catch(() => {}));
  return next;
}

// `after`, such as a run's sandbox stopping, comes first: the commit, and those queued after it, wait for it.
// When `guard` is supplied, the commit is built on a private staging ref and published to refs/heads/main
// synchronously only if `guard.allow()` passes, immediately followed by `guard.onPublished?.(hash)`.
export type CommitGuard = { beforeStage?: () => void; allow: () => void; onPublished?: (hash: string) => void; keepWal?: boolean };
export function commit(dir: string, who: Who, message: string, after?: Promise<unknown>, guard?: CommitGuard): Promise<string> {
  if (gone.has(dir)) return Promise.reject(new Error('the instance was deleted, with its history'));
  const next = (queue.get(dir) ?? Promise.resolve()).then(() => after).then(() => {
    syncInstanceLog(dir);
    return snapshot(dir, who, message, guard);
  });
  queue.set(dir, next.catch(() => {}));
  return next;
}

// Once the folder's commits queued so far are done.
export const committed = (dir: string) => queue.get(dir);

// A deleted instance's folder takes no more commits or packing; its history can go once those already queued have finished.
const gone = new Set<string>();
export function forget(dir: string): Promise<unknown> {
  gone.add(dir);
  return queue.get(dir) ?? Promise.resolve();
}

// The names git refuses, as its verify_path() does with core.protectNTFS, its default: .git in any case, or its short name git~1,
// with trailing dots or spaces or an NTFS stream, also after any backslash but a leading one; and a link named .gitmodules, or a
// short name of it.
const DOTGIT = /^(\.git|git~1)[. ]*([:\\]|$)/i;
const MODULES = /^(\.gitmodules|gitmod~[1-4]|gi7eba~[1-9]|gi7eb~[1-9]\d|gi7e~[1-9]\d{2}|gi7~[1-9]\d{3}|gi~[1-9]\d{4}|g~[1-9]\d{5}|~[1-9]\d{6})[. ]*(:|$)/i;
export const refused = (name: string, link: boolean) => [name, ...Array.from(name.slice(1).matchAll(/\\/g), m => name.slice(m.index + 2))]
  .some(t => DOTGIT.test(t) || (link && MODULES.test(t)));

const ident = (w: Who) => `${w.name.replace(/[<>\n]/g, '')} <${w.email.replace(/[<>\n]/g, '')}>`;
// A path as fast-import reads one: as it is, or in C-style quotes when it holds a newline or starts with a quote.
const quote = (b: Buffer) => (!b.includes(10) && b[0] !== 34 ? b
  : Buffer.concat([Buffer.from('"'), Buffer.from([...b].flatMap(c => (c === 10 ? [92, 110] : c === 34 || c === 92 ? [92, c] : [c]))), Buffer.from('"')]));
const SLASH = Buffer.from('/');
// What can't be read fails the commit, by its path in the folder.
const read = <T>(path: Buffer, f: () => T): T => {
  try { return f(); } catch (e) { throw new Error(`${path} can't be read: ${(e as NodeJS.ErrnoException).code}`); }
};
// A file or folder as it was listed, never a link. One a run made unreadable, as it may what it wrote, is the server's own, so is
// made readable first, u+r, or u+rx for a folder: through a descriptor of that very one, Linux's O_PATH, so a link swapped in
// meanwhile passes nothing on.
const O_PATH = 0o10000000;
const open = (path: Buffer, at: Buffer, flags: number, need: number) => read(path, () => {
  const p = openSync(at, O_PATH | constants.O_NOFOLLOW), self = `/proc/self/fd/${p}`;
  try {
    const { mode } = fstatSync(p);
    if ((mode & need) !== need) chmodSync(self, (mode | need) & 0o7777);
    return openSync(self, flags);
  } finally { closeSync(p); }
});

// What the last commit read of each file, by its path: its inode, size, modification and change times and mode, and its blob. A file
// whose are the same is that blob, unread, as git's index does it: a run can set a file's modification time, never its change time.
// One changed in the second before it was read isn't kept, as the clock may not have moved for a change after.
type Seen = Map<string, [string, string]>;

// The folder's files and links as fast-import's file commands. Each name is reached through its folder's open descriptor, and
// opened without following a link, so a folder swapped for a link meanwhile leads nowhere outside. Names are bytes, as git keeps
// them, which needn't be UTF-8.
async function* files(dir: string, seen: Seen, now: Seen, holes: { left: bigint }): AsyncGenerator<Buffer> {
  let dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const stack = [{
      rel: Buffer.alloc(0),
      entries: readdirSync(`/proc/self/fd/${dfd}`, { withFileTypes: true, encoding: 'buffer' }).reverse(),
      stat: fstatSync(dfd),
      inModules: false,
    }];
    while (stack.length) {
      const frame = stack.at(-1)!, d = frame.entries.pop();
      if (!d) {
        if (stack.length === 1) break;
        const child = stack.pop()!, parent = read(child.rel, () => openSync(`/proc/self/fd/${dfd}/..`, constants.O_RDONLY | constants.O_DIRECTORY));
        try {
          const st = fstatSync(parent), expected = stack.at(-1)!.stat;
          if (st.dev !== expected.dev || st.ino !== expected.ino) throw new Error('a folder moved as it was committed');
        } catch (e) { closeSync(parent); throw e; }
        closeSync(dfd);
        dfd = parent;
        continue;
      }
      const name = d.name as unknown as Buffer, path = frame.rel.length ? Buffer.concat([frame.rel, SLASH, name]) : name, raw = name.toString('latin1');
      if (refused(raw, d.isSymbolicLink()) || (frame.inModules && d.isSymbolicLink())) continue;
      const at = Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]);
      if (d.isDirectory()) {
        const sub = open(path, at, constants.O_RDONLY | constants.O_DIRECTORY, 0o500);
        let entries, stat;
        try {
          entries = read(path, () => readdirSync(`/proc/self/fd/${sub}`, { withFileTypes: true, encoding: 'buffer' })).reverse();
          stat = fstatSync(sub);
        } catch (e) { closeSync(sub); throw e; }
        stack.push({ rel: path, entries, stat, inModules: frame.inModules || refused(raw, true) });
        closeSync(dfd);
        dfd = sub;
      } else if (d.isSymbolicLink()) {
        const to = read(path, () => readlinkSync(at, { encoding: 'buffer' }));
        yield Buffer.concat([Buffer.from('M 120000 inline '), quote(path), Buffer.from(`\ndata ${to.length}\n`), to, Buffer.from('\n')]);
      } else if (d.isFile()) {
        const fd = open(path, at, constants.O_RDONLY | constants.O_NONBLOCK, 0o400), st = fstatSync(fd, { bigint: true });
        const mode = st.mode & 0o111n ? '100755' : '100644', key = path.toString('latin1'), stat = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs} ${mode}`;
        const was = seen.get(key), size = Number(st.size), fresh = st.ctimeNs > BigInt(Date.now() - 1000) * 1_000_000n;
        if (!st.isFile() || !size || was?.[0] === stat) closeSync(fd);
        if (!st.isFile()) throw new Error(`${path} changed as it was committed`);
        if (was?.[0] === stat) {
          now.set(key, was);
          yield Buffer.concat([Buffer.from(`M ${mode} ${was[1]} `), quote(path), Buffer.from('\n')]);
          continue;
        }
        if ((holes.left -= st.size > st.blocks * 512n ? st.size - st.blocks * 512n : 0n) < 0n) {
          if (size) closeSync(fd);
          throw new Error(`${path} has holes, as a sparse file does, and the folder's files have over ${HOLES >> 30n} GB of them in all, which a commit would read in full: remove it`);
        }
        let owned = size > 0;
        try {
          yield Buffer.concat([Buffer.from(`M ${mode} inline `), quote(path), Buffer.from(`\ndata ${size}\n`)]);
          const blob = createHash('sha1').update(`blob ${size}\0`);
          let sent = 0;
          if (size) {
            owned = false;
            for await (const c of createReadStream('', { fd, end: size - 1 })) { sent += c.length; blob.update(c); yield c; }
          }
          if (sent !== size) throw new Error(`${path} changed as it was committed`);
          if (!fresh) now.set(key, [stat, blob.digest('hex')]);
          yield Buffer.from('\n');
        } finally { if (owned) closeSync(fd); }
      }
    }
  } finally { closeSync(dfd); }
}

async function* stream(dir: string, who: Who, message: string, parent: string, seen: Seen, now: Seen, ref = 'refs/heads/main') {
  const at = Math.floor(Date.now() / 1000), text = Buffer.from(`${message.trim()}\n`);
  yield Buffer.from(`commit ${ref}\nauthor ${ident(who)} ${at} +0000\ncommitter rollforward <server@rollforward> ${at} +0000\ndata ${text.length}\n`);
  yield text;
  yield Buffer.from(`${parent ? `from ${parent}\n` : ''}deleteall\n`);
  yield* files(dir, seen, now, { left: HOLES });
  yield Buffer.from('done\n');
}

const PENDING_PUB = 'rf-pending-pub.json';
const ZERO_OID = '0'.repeat(40);
const taintedWal = new Set<string>();

function fsyncDir(path: string, strict = true) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(fd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (!strict || code === 'EINVAL' || code === 'ENOTSUP' || code === 'EROFS') return;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function resolveMainSync(dir: string): string {
  try {
    lstatSync(join(dir, '.git'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
  return execFileSync('git', ['for-each-ref', '--format=%(objectname)', 'refs/heads/main'], { cwd: dir, env, encoding: 'utf8' }).trim();
}

async function resolveMain(dir: string): Promise<string> {
  return (await git(dir, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main')).trim();
}

type ChildResult = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
function waitChild(child: ReturnType<typeof spawn>): Promise<ChildResult> {
  return new Promise(resolve => {
    let error: Error | undefined, settled = false;
    const done = (res: ChildResult) => { if (!settled) { settled = true; resolve(res); } };
    child.once('error', e => { error ??= e; done({ code: null, signal: null, error }); });
    child.once('close', (code, signal) => done({ code, signal, error }));
  });
}

function waitDrain(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      stream.off('drain', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('drain', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

function writePendingPub(dir: string, parent: string, hash: string) {
  const gitDir = join(dir, '.git'), file = join(gitDir, PENDING_PUB), tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ parent, hash }), 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  fsyncDir(gitDir);
}

export function rollbackRef(dir: string, parent: string, hash: string) {
  const args = ['-c', 'core.fsync=all', 'update-ref', ...(parent ? ['refs/heads/main', parent, hash] : ['-d', 'refs/heads/main', hash])];
  execFileSync('git', args, { cwd: dir, env });
  fsyncDir(join(dir, '.git', 'refs', 'heads'));
  if (parent) {
    try { execFileSync('git', ['read-tree', parent], { cwd: dir, env }); } catch {}
  } else {
    rmSync(join(dir, '.git', 'index'), { force: true });
  }
}

export function clearPendingPub(dir: string) {
  const gitDir = join(dir, '.git');
  try {
    rmSync(join(gitDir, PENDING_PUB), { force: true });
    fsyncDir(gitDir, true);
    taintedWal.delete(dir);
  } catch (e) {
    taintedWal.add(dir);
    throw e;
  }
}

export async function refreshIndex(dir: string, hash: string) {
  try { await git(dir, 'read-tree', hash); } catch {}
}

export function reconcilePendingCommit(dir: string, hasCommit: (hash: string) => boolean) {
  const gitDir = join(dir, '.git'), file = join(gitDir, PENDING_PUB);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      fsyncDir(gitDir, false);
      return;
    }
    throw new Error(`failed to read pending publication journal ${file}: ${(e as Error).message}`);
  }
  let pending: { parent?: string; hash?: string } | undefined;
  try {
    pending = JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid pending publication journal ${file}: ${(e as Error).message}`);
  }
  if (!pending?.hash || typeof pending.hash !== 'string') {
    throw new Error(`malformed pending publication journal ${file}`);
  }
  const head = resolveMainSync(dir), expectedParent = pending.parent ?? '';
  if (!hasCommit(pending.hash)) {
    if (head === pending.hash) rollbackRef(dir, expectedParent, pending.hash);
    else if (head !== expectedParent) throw new Error(`pending publication mismatch in ${dir}: unrecorded commit ${pending.hash} was superseded by ${head || 'unborn'}`);
  } else {
    let hasObj = false;
    try {
      execFileSync('git', ['cat-file', '-e', `${pending.hash}^{commit}`], { cwd: dir, env, stdio: 'ignore' });
      hasObj = true;
    } catch {}
    if (!hasObj) throw new Error(`pending publication mismatch in ${dir}: decision recorded commit ${pending.hash} but object is missing`);
    if (head !== pending.hash) {
      if (head === expectedParent) {
        execFileSync('git', ['-c', 'core.fsync=all', 'update-ref', 'refs/heads/main', pending.hash, expectedParent || ZERO_OID], { cwd: dir, env });
        fsyncDir(join(gitDir, 'refs', 'heads'));
      } else {
        throw new Error(`pending publication mismatch in ${dir}: decision recorded commit ${pending.hash} but main is ${head || 'unborn'}`);
      }
    }
    try { execFileSync('git', ['read-tree', pending.hash], { cwd: dir, env }); } catch {}
  }
  rmSync(file, { force: true });
  fsyncDir(gitDir, true);
  taintedWal.delete(dir);
}

async function loadSeen(cache: string): Promise<Seen> {
  if (!existsSync(cache)) return new Map();
  const raw = await readFileAsync(cache, 'latin1');
  const seen: Seen = new Map();
  if (raw.startsWith('{\n')) {
    const lines = raw.split('\n');
    let end = lines.length - 1;
    while (end >= 0 && !lines[end]) end--;
    if (lines[end] !== '}') return new Map();
    for (let i = 1; i < end; i++) {
      if ((i & 1023) === 0) await yieldLoop();
      const line = lines[i];
      if (!line) continue;
      const clean = line.endsWith(',') ? line.slice(0, -1) : line;
      try {
        const parsed = JSON.parse(`{${clean}}`) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') {
            seen.set(k, [v[0], v[1]]);
          }
        }
      } catch {
        return new Map();
      }
    }
    return seen;
  }
  // Skip oversized legacy single-line JSON caches once rather than stalling the event loop; the next commit writes the chunked format.
  if (raw.length > 262_144) return new Map();
  let cached: unknown;
  try { cached = JSON.parse(raw); } catch { return new Map(); }
  if (!cached || typeof cached !== 'object' || Array.isArray(cached)) return seen;
  let n = 0;
  for (const [k, v] of Object.entries(cached)) {
    if ((++n & 1023) === 0) await yieldLoop();
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') {
      seen.set(k, [v[0], v[1]]);
    }
  }
  return seen;
}

async function saveSeen(cache: string, now: Seen, syncSmall = false) {
  const tmp = `${cache}.tmp`;
  if (syncSmall && now.size <= 2048) {
    const lines: string[] = [];
    for (const [k, v] of now) lines.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
    const body = lines.length ? `{\n${lines.join(',\n')}\n}\n` : '{\n}\n';
    try {
      writeFileSync(tmp, body, 'latin1');
      renameSync(tmp, cache);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return;
  }
  let fh: Awaited<ReturnType<typeof openAsync>> | undefined;
  try {
    fh = await openAsync(tmp, 'w', 0o644);
    await fh.write('{\n', null, 'latin1');
    let buf: string[] = [], first = true, n = 0;
    const flush = async () => {
      if (!buf.length) return;
      await fh!.write(buf.join(''), null, 'latin1');
      buf = [];
      await yieldLoop();
    };
    for (const [k, v] of now) {
      buf.push(`${first ? '' : ',\n'}${JSON.stringify(k)}:${JSON.stringify(v)}`);
      first = false;
      if ((++n & 1023) === 0) await flush();
    }
    buf.push(first ? '}\n' : '\n}\n');
    await fh.write(buf.join(''), null, 'latin1');
    await fh.close();
    fh = undefined;
    await renameAsync(tmp, cache);
  } catch (e) {
    if (fh) try { await fh.close(); } catch {}
    rmSync(tmp, { force: true });
    throw e;
  }
}

async function stageTree(dir: string, seen: Seen, now: Seen): Promise<string> {
  const holes = { left: HOLES };
  const tmp = mkdtempSync(join(tmpdir(), 'rf-git-'));
  const marksFile = join(tmp, 'marks'), indexFile = join(tmp, 'index');
  const entries: { mode: string; path: Buffer; sha?: string; mark?: number; cacheKey?: string; cacheStat?: string }[] = [];
  let nextMark = 1;
  let p: ReturnType<typeof spawn> | undefined, err = '', exit: Promise<ChildResult> | undefined, stdinErr: NodeJS.ErrnoException | undefined;
  let importerDone = false;
  try {
    const ensureImporter = () => {
      if (p) return p;
      p = spawn('git', ['-c', 'core.fsync=all', 'fast-import', '--quiet', '--done', `--export-marks=${marksFile}`], { cwd: dir, env, stdio: ['pipe', 'ignore', 'pipe'] });
      p.stderr!.on('data', c => (err += c));
      p.stdin!.on('error', (e: NodeJS.ErrnoException) => { stdinErr ??= e; });
      exit = waitChild(p);
      return p;
    };
    const writeChunk = async (chunk: Buffer) => {
      const imp = ensureImporter();
      if (stdinErr || imp.stdin!.destroyed) return;
      if (!imp.stdin!.write(chunk)) await waitDrain(imp.stdin!);
    };
    let dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    let ops = 0;
    try {
      const stack = [{
        rel: Buffer.alloc(0),
        entries: readdirSync(`/proc/self/fd/${dfd}`, { withFileTypes: true, encoding: 'buffer' }).reverse(),
        stat: fstatSync(dfd),
        inModules: false,
      }];
      while (stack.length) {
        if (++ops >= 128) { ops = 0; await yieldLoop(); }
        const frame = stack.at(-1)!, d = frame.entries.pop();
        if (!d) {
          if (stack.length === 1) break;
          const child = stack.pop()!, parent = read(child.rel, () => openSync(`/proc/self/fd/${dfd}/..`, constants.O_RDONLY | constants.O_DIRECTORY));
          try {
            const st = fstatSync(parent), expected = stack.at(-1)!.stat;
            if (st.dev !== expected.dev || st.ino !== expected.ino) throw new Error('a folder moved as it was committed');
          } catch (e) { closeSync(parent); throw e; }
          closeSync(dfd);
          dfd = parent;
          continue;
        }
        const name = d.name as unknown as Buffer, path = frame.rel.length ? Buffer.concat([frame.rel, SLASH, name]) : name, raw = name.toString('latin1');
        if (refused(raw, d.isSymbolicLink()) || (frame.inModules && d.isSymbolicLink())) continue;
        const at = Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]);
        if (d.isDirectory()) {
          const sub = open(path, at, constants.O_RDONLY | constants.O_DIRECTORY, 0o500);
          let subEntries, stat;
          try {
            subEntries = read(path, () => readdirSync(`/proc/self/fd/${sub}`, { withFileTypes: true, encoding: 'buffer' })).reverse();
            stat = fstatSync(sub);
          } catch (e) { closeSync(sub); throw e; }
          stack.push({ rel: path, entries: subEntries, stat, inModules: frame.inModules || refused(raw, true) });
          closeSync(dfd);
          dfd = sub;
        } else if (d.isSymbolicLink()) {
          const to = read(path, () => readlinkSync(at, { encoding: 'buffer' }));
          const mark = nextMark++;
          await writeChunk(Buffer.concat([Buffer.from(`blob\nmark :${mark}\ndata ${to.length}\n`), to, Buffer.from('\n')]));
          entries.push({ mode: '120000', path, mark });
        } else if (d.isFile()) {
          const fd = open(path, at, constants.O_RDONLY | constants.O_NONBLOCK, 0o400), st = fstatSync(fd, { bigint: true });
          const mode = st.mode & 0o111n ? '100755' : '100644', key = path.toString('latin1'), stat = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs} ${mode}`;
          const was = seen.get(key), size = Number(st.size), fresh = st.ctimeNs > BigInt(Date.now() - 1000) * 1_000_000n;
          if (!st.isFile() || !size || was?.[0] === stat) closeSync(fd);
          if (!st.isFile()) throw new Error(`${path} changed as it was committed`);
          if (was?.[0] === stat) {
            now.set(key, was);
            entries.push({ mode, path, sha: was[1] });
            continue;
          }
          if ((holes.left -= st.size > st.blocks * 512n ? st.size - st.blocks * 512n : 0n) < 0n) {
            if (size) closeSync(fd);
            throw new Error(`${path} has holes, as a sparse file does, and the folder's files have over ${HOLES >> 30n} GB of them in all, which a commit would read in full: remove it`);
          }
          const mark = nextMark++;
          let owned = size > 0;
          try {
            await writeChunk(Buffer.from(`blob\nmark :${mark}\ndata ${size}\n`));
            let sent = 0;
            if (size) {
              owned = false;
              for await (const c of createReadStream('', { fd, end: size - 1 })) { sent += c.length; await writeChunk(c); }
            }
            if (sent !== size) throw new Error(`${path} changed as it was committed`);
            await writeChunk(Buffer.from('\n'));
            entries.push({ mode, path, mark, ...(!fresh && { cacheKey: key, cacheStat: stat }) });
          } finally { if (owned) closeSync(fd); }
        }
      }
    } finally { closeSync(dfd); }
    const marks = new Map<number, string>();
    if (p) {
      await writeChunk(Buffer.from('done\n'));
      p.stdin!.end();
      const impRes = await exit!;
      importerDone = true;
      if (impRes.error) throw impRes.error;
      if (stdinErr && !['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(stdinErr.code!)) throw stdinErr;
      if (impRes.code !== 0 || impRes.signal) throw new Error(`git fast-import failed: ${err.trim() || impRes.signal || impRes.code}`);
      const marksLines = (await readFileAsync(marksFile, 'utf8')).split('\n');
      for (let i = 0; i < marksLines.length; i++) {
        if ((i & 1023) === 0 && i > 0) await yieldLoop();
        const m = marksLines[i].match(/^:(\d+)\s+([0-9a-f]{40})$/);
        if (m) marks.set(Number(m[1]), m[2]);
      }
    }
    const idxEnv = { ...env, GIT_INDEX_FILE: indexFile };
    if (entries.length) {
      const idxProc = spawn('git', ['update-index', '-z', '--index-info'], { cwd: dir, env: idxEnv, stdio: ['pipe', 'ignore', 'pipe'] });
      let idxErr = '', idxStdinErr: NodeJS.ErrnoException | undefined;
      idxProc.stderr!.on('data', c => (idxErr += c));
      idxProc.stdin!.on('error', (e: NodeJS.ErrnoException) => { idxStdinErr ??= e; });
      const idxExit = waitChild(idxProc);
      let idxOps = 0;
      try {
        for (const e of entries) {
          if (++idxOps >= 256) { idxOps = 0; await yieldLoop(); }
          const sha = e.sha ?? marks.get(e.mark!);
          if (!sha) throw new Error('missing blob sha for staged tree entry');
          if (e.cacheKey && e.cacheStat) now.set(e.cacheKey, [e.cacheStat, sha]);
          const rec = Buffer.concat([Buffer.from(`${e.mode} ${sha}\t`), e.path, Buffer.from('\0')]);
          if (!idxStdinErr && !idxProc.stdin!.destroyed && !idxProc.stdin!.write(rec)) await waitDrain(idxProc.stdin!);
        }
        idxProc.stdin!.end();
      } catch (e) {
        idxProc.stdin!.destroy();
        if (idxProc.exitCode === null && idxProc.signalCode === null) idxProc.kill();
        await idxExit;
        throw e;
      }
      const idxRes = await idxExit;
      if (idxRes.error) throw idxRes.error;
      if (idxStdinErr && !['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(idxStdinErr.code!)) throw idxStdinErr;
      if (idxRes.code !== 0 || idxRes.signal) throw new Error(`git update-index failed: ${idxErr.trim() || idxRes.signal || idxRes.code}`);
    }
    return (await promisify(execFile)('git', ['-c', 'core.fsync=all', 'write-tree'], { cwd: dir, env: idxEnv })).stdout.trim();
  } finally {
    if (p && !importerDone) {
      p.stdin!.destroy();
      if (p.exitCode === null && p.signalCode === null) p.kill();
      await exit;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function snapshot(dir: string, who: Who, message: string, guard?: CommitGuard): Promise<string> {
  if (taintedWal.has(dir)) throw new Error(`unresolved pending publication journal cleanup in ${dir}; refusing further commits until reconciled`);
  let hasGit = false;
  try {
    lstatSync(join(dir, '.git'));
    hasGit = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (!hasGit) {
    await git(dir, 'init', '-q', '-b', 'main');
    await git(dir, 'config', 'core.bigFileThreshold', '64m');
    await git(dir, 'config', 'gc.auto', '0');
  } else {
    try {
      lstatSync(join(dir, '.git', PENDING_PUB));
      throw new Error(`unresolved pending publication journal in ${dir}; refusing further commits until reconciled`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  const parent = await resolveMain(dir);
  const cache = join(dir, '.git', 'rf-seen.json'), now: Seen = new Map();
  const seen: Seen = parent ? await loadSeen(cache) : new Map();
  if (guard) {
    guard.beforeStage?.();
    // Build only blobs and an unsigned tree object asynchronously (no commit object, no ref in .git/refs/) before authorization.
    const treeHash = await stageTree(dir, seen, now);
    // Synchronous critical section: authorize, mint durable commit object, journal intent, advance refs/heads/main, and record authoritative log entry.
    guard.allow();
    const authorEmail = who.email.replace(/[<>\n]/g, ''), authorName = who.name.replace(/[<>\n]/g, '').trim() || authorEmail;
    const at = `${Math.floor(Date.now() / 1000)} +0000`;
    const commitEnv = {
      ...env,
      GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_NAME: 'rollforward', GIT_COMMITTER_EMAIL: 'server@rollforward', GIT_COMMITTER_DATE: at,
    };
    const useWal = Boolean(guard.onPublished || guard.keepWal);
    const hash = execFileSync('git', ['-c', 'core.fsync=all', 'commit-tree', treeHash, ...(parent ? ['-p', parent] : [])], { cwd: dir, env: commitEnv, input: `${message.trim()}\n`, encoding: 'utf8' }).trim();
    if (useWal) writePendingPub(dir, parent, hash);
    const updateArgs = ['-c', 'core.fsync=all', 'update-ref', 'refs/heads/main', hash, parent || ZERO_OID];
    try {
      execFileSync('git', updateArgs, { cwd: dir, env });
      fsyncDir(join(dir, '.git', 'refs', 'heads'));
    } catch (e) {
      if (useWal) {
        try {
          const curHead = resolveMainSync(dir);
          if (curHead === parent) clearPendingPub(dir);
          else if (curHead === hash) {
            rollbackRef(dir, parent, hash);
            clearPendingPub(dir);
          }
        } catch (rbErr) {
          console.error(`failed to reconcile ${dir} after update-ref error; WAL retained for recovery`, rbErr);
        }
      }
      throw e;
    }
    if (guard.onPublished) {
      try {
        guard.onPublished(hash);
      } catch (e) {
        try {
          rollbackRef(dir, parent, hash);
          clearPendingPub(dir);
        } catch (rbErr) {
          console.error(`failed to roll back ${dir} after publication error; WAL retained for recovery`, rbErr);
        }
        throw e;
      }
      if (!guard.keepWal) {
        try { clearPendingPub(dir); }
        catch (err) { console.error(`failed to remove publication WAL for ${dir}; startup will reconcile`, err); }
      }
    }
    // Commit and authoritative log entry are now durable: cache refresh and index sync are best-effort.
    try { await saveSeen(cache, now, false); } catch {}
    if (!guard.keepWal) try { await git(dir, 'read-tree', hash); } catch {}
    return hash;
  }
  const p = spawn('git', ['fast-import', '--quiet', '--done'], { cwd: dir, env, stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', c => (err += c));
  const exit = waitChild(p);
  const fed = await pipeline(stream(dir, who, message, parent, seen, now), p.stdin).then(() => undefined, (e: NodeJS.ErrnoException) => e);
  const res = await exit;
  if (res.error) throw res.error;
  // A pipe broken or closed early means git stopped reading, and says why.
  if (fed && !['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(fed.code!)) throw fed;
  if (res.code !== 0 || res.signal) throw new Error(`git fast-import failed: ${err.trim() || res.signal || res.code}`);
  const hash = await git(dir, 'rev-parse', 'refs/heads/main');
  await saveSeen(cache, now, true);
  // An index of the commit, so a run's git diff and git status show what changed since.
  await git(dir, 'read-tree', hash);
  return hash;
}
