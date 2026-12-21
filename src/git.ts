import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { lstat, open as openAsync, opendir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { dataRootLockStdio } from './data-root-lock.ts';
import { instanceDirOf, syncInstanceLog } from './store.ts';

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
async function gitWrite(dir: string, ...args: string[]) {
  const p = spawn('git', args, { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe', ...dataRootLockStdio()] });
  let err = '';
  p.stderr.on('data', chunk => { if (err.length < 65536) err += chunk; });
  const [code, signal] = await once(p, 'close');
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed (${signal ?? code}): ${err.trim()}`);
}
const queue = new Map<string, Promise<unknown>>();
const repackState = new Map<string, { commits: number; baselinePacks: number }>();
let inFlight = 0, repacksPaused = false;
const GIT_ATTRIBUTES = 'log.jsonl delta\nscreen.json delta\n';
const PRUNE_INTERVAL_MS = 7 * 86400e3;

const repackPackThreshold = () => {
  const n = Number(process.env.RF_GIT_REPACK_PACKS);
  return Number.isInteger(n) && n > 0 ? n : 24;
};
const repackCommitThreshold = () => {
  const n = Number(process.env.RF_GIT_REPACK_COMMITS);
  return Number.isInteger(n) && n > 0 ? n : 50;
};

function ensureGitMeta(dir: string) {
  const info = join(dir, '.git', 'info'), attr = join(info, 'attributes');
  try {
    if (existsSync(attr) && readFileSync(attr, 'utf8') === GIT_ATTRIBUTES) return;
    mkdirSync(info, { recursive: true });
    writeFileSync(attr, GIT_ATTRIBUTES);
  } catch (e) { console.error(`failed to update ${attr}`, e); }
}

function packCount(dir: string): number {
  const packDir = join(dir, '.git', 'objects', 'pack');
  try { return readdirSync(packDir).filter(f => /^pack-[0-9a-f]+\.pack$/.test(f)).length; } catch { return 0; }
}

async function maybeRepack(id: string, dir: string) {
  if (repacksPaused || gone.has(id)) return;
  const st = repackState.get(id) ?? { commits: 0, baselinePacks: packCount(dir) };
  st.commits++;
  repackState.set(id, st);
  const packLimit = repackPackThreshold();
  if (st.commits < repackCommitThreshold() && packCount(dir) < Math.max(packLimit, st.baselinePacks + packLimit)) return;
  try {
    await gitWrite(dir, '-c', 'pack.windowMemory=256m', '-c', 'pack.packSizeLimit=512m', '-c', 'pack.threads=1', 'repack', '-d', '--geometric=2', '--quiet');
    const stamp = join(dir, '.git', 'rf-pruned');
    let pruneDue = true;
    try { pruneDue = Date.now() - statSync(stamp).mtimeMs >= PRUNE_INTERVAL_MS; } catch {}
    if (pruneDue && !repacksPaused && !gone.has(id)) {
      await gitWrite(dir, 'prune', '--expire=2.days.ago');
      writeFileSync(stamp, `${new Date().toISOString()}\n`);
    }
  } catch (e) {
    console.error(`git geometric repack failed in ${dir}`, e);
  } finally {
    st.commits = 0;
    st.baselinePacks = packCount(dir);
  }
}

export function cleanupStaleGitFiles(dir: string) {
  for (const f of ['index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock', 'packed-refs.new', 'gc.pid', 'refs/heads/main.lock', 'refs/rf/staged.lock', 'refs/rf/staged']) {
    rmSync(join(dir, '.git', f), { force: true });
  }
  const packDir = join(dir, '.git', 'objects', 'pack');
  try {
    for (const f of readdirSync(packDir)) {
      if (/^(?:tmp_(?:pack|idx|obj|rev|bitmap|mtimes)_|\.tmp-\d+-pack-)/.test(f)) rmSync(join(packDir, f), { force: true });
    }
  } catch {}
}

export const gitIdle = () => inFlight === 0;
export function pauseRepacks(on: boolean) { repacksPaused = on; }
export async function drainGit(timeoutMs = 10_000): Promise<void> {
  repacksPaused = true;
  const pending = [...queue.values()];
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>(ok => { timer = setTimeout(ok, timeoutMs); timer.unref(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveDir(id: string): string {
  const dir = instanceDirOf(id);
  if (dir) return dir;
  if (isAbsolute(id)) return id;
  throw new Error(`no directory for instance ${id}`);
}

// Ordinary Close consolidates the history so far and drops what a failed commit left behind. Outcomes can still add commits.
export function pack(id: string) {
  if (gone.has(id)) return Promise.reject(new Error('the instance was deleted, with its history'));
  inFlight++;
  const next = (queue.get(id) ?? Promise.resolve()).then(() => {
    const dir = resolveDir(id);
    return gitWrite(dir, 'gc', '-q', '--prune=now').then(() => {
      repackState.set(id, { commits: 0, baselinePacks: packCount(dir) });
    });
  });
  const tracked = next.catch(() => {}).finally(() => { inFlight--; });
  queue.set(id, tracked);
  return next;
}

// `after`, such as a run's sandbox stopping, comes first: the commit, and those queued after it, wait for it.
// When `guard` is supplied, the commit is built on a private staging ref and published to refs/heads/main
// synchronously only if `guard.allow()` passes, immediately followed by `guard.onPublished?.(hash)`.
export type CommitGuard = { allow: () => void; onPublished?: (hash: string) => void; deferCompaction?: boolean };
export function commit(id: string, who: Who, message: string, after?: Promise<unknown>, guard?: CommitGuard): Promise<string> {
  if (gone.has(id)) return Promise.reject(new Error('the instance was deleted, with its history'));
  let committedDir = '';
  inFlight++;
  const next = (queue.get(id) ?? Promise.resolve()).then(() => after).then(() => {
    syncInstanceLog(id);
    committedDir = resolveDir(id);
    return snapshot(committedDir, who, message, guard);
  });
  const tail = next.then(() => { if (committedDir && !guard?.deferCompaction && !gone.has(id)) return maybeRepack(id, committedDir); }, () => {});
  const tracked = tail.catch(() => {}).finally(() => { inFlight--; });
  queue.set(id, tracked);
  return next;
}

// Once the folder's commits queued so far are done.
export const committed = (id: string) => queue.get(id);

// A deleted instance's folder takes no more commits or packing; its history can go once those already queued have finished.
const gone = new Set<string>();
export function forget(id: string): Promise<unknown> {
  gone.add(id);
  repackState.delete(id);
  return queue.get(id) ?? Promise.resolve();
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

async function resolveMain(dir: string): Promise<string> {
  return (await git(dir, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main')).trim();
}

async function syncGitPath(path: string) {
  try {
    const fd = await openAsync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await fd.sync(); } finally { await fd.close(); }
  } catch (e) {
    throw new Error(`could not sync ${path}: ${(e as Error).message}`, { cause: e });
  }
}

// Fast-import may reuse old loose or packed objects, even on the first Close after enabling the pilot.
// Flush them in place, including older commit history. Stream each directory with at most one sync
// pending per Close; no content is read or rewritten, and the instance's queue holds off Git writers.
async function syncObjectStore(dir: string) {
  const entries = await opendir(dir);
  for await (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await syncObjectStore(path);
    else if (entry.isFile()) await syncGitPath(path);
    else throw new Error(`unexpected entry in instance Git object store: ${path}`);
  }
  await syncGitPath(dir);
}

async function optionalStat(path: string) {
  try { return await lstat(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}

async function snapshot(dir: string, who: Who, message: string, guard?: CommitGuard): Promise<string> {
  const repo = join(dir, '.git');
  if (guard?.deferCompaction) {
    // Don't promise durability for dependencies outside the instance's object store.
    const meta = await optionalStat(repo);
    if (['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'].some(name => env[name])
      || (meta && (!meta.isDirectory() || !(await optionalStat(join(repo, 'objects')))?.isDirectory()
        || await optionalStat(join(repo, 'commondir')) || await optionalStat(join(repo, 'objects/info/alternates')))))
      throw new Error('deferred Close requires a self-contained instance Git object store');
  }
  // Keep the deferred history's packs even if small. Git itself checks the writes that create it.
  const sync = guard?.deferCompaction ? ['-c', 'core.fsync=committed,pack-metadata,reference', '-c', 'core.fsyncMethod=fsync', '-c', 'fastimport.unpackLimit=0'] : [];
  if (!existsSync(repo)) {
    await gitWrite(dir, ...sync, 'init', '-q', '-b', 'main');
    await gitWrite(dir, ...sync, 'config', 'core.bigFileThreshold', '64m');
    await gitWrite(dir, ...sync, 'config', 'gc.auto', '0');
  }
  ensureGitMeta(dir);
  const parent = await resolveMain(dir);
  const cache = join(dir, '.git', 'rf-seen.json'), now: Seen = new Map();
  let cached: unknown;
  if (parent && existsSync(cache)) {
    const raw = readFileSync(cache, 'latin1');
    try { cached = JSON.parse(raw); } catch {}
  }
  const seen: Seen = new Map(cached && typeof cached === 'object' && !Array.isArray(cached)
    ? Object.entries(cached).filter((e): e is [string, [string, string]] => Array.isArray(e[1]) && e[1].length === 2 && typeof e[1][0] === 'string' && typeof e[1][1] === 'string') : []);
  const targetRef = guard ? 'refs/rf/staged' : 'refs/heads/main';
  // If cleanup of a refused commit failed, its sibling won't fast-forward
  // the staging ref. Only this queue writes it. Never force an update to main.
  if (guard) await gitWrite(dir, 'update-ref', '--no-deref', '-d', targetRef);
  const p = spawn('git', [...sync, 'fast-import', '--quiet', '--done'], { cwd: dir, env, stdio: ['pipe', 'ignore', 'pipe', ...dataRootLockStdio()] });
  let err = '';
  p.stderr.on('data', c => (err += c));
  const exit = once(p, 'close');
  const fed = await pipeline(stream(dir, who, message, parent, seen, now, targetRef), p.stdin).then(() => undefined, (e: NodeJS.ErrnoException) => e);
  const [code, signal] = await exit;
  // A pipe broken or closed early means git stopped reading, and says why.
  if (fed && !['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(fed.code!)) throw fed;
  // A signal gives a null code. The ref might still exist from an older snapshot.
  if (code !== 0) throw new Error(`git fast-import failed (${signal ?? code}): ${err.trim()}`);
  const hash = await git(dir, 'rev-parse', targetRef);
  if (guard) {
    try {
      if (guard.deferCompaction) await syncObjectStore(join(repo, 'objects'));
      guard.allow();
      const args = parent ? ['update-ref', 'refs/heads/main', hash, parent] : ['update-ref', 'refs/heads/main', hash];
      // A deferred outcome replaces an already durable main. Sync the new ref before Git renames it over the old one.
      execFileSync('git', [...sync, ...args], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe', ...dataRootLockStdio()] });
      guard.onPublished?.(hash);
    } finally {
      try { execFileSync('git', ['update-ref', '-d', 'refs/rf/staged'], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe', ...dataRootLockStdio()] }); } catch {}
    }
  }
  try {
    writeFileSync(`${cache}.tmp`, JSON.stringify(Object.fromEntries(now)), 'latin1');
    renameSync(`${cache}.tmp`, cache);
  } catch (e) {
    rmSync(`${cache}.tmp`, { force: true });
    console.error(`failed to update ${cache}`, e);
  }
  // An index of the commit, so a run's git diff and git status show what changed since.
  try { await gitWrite(dir, 'read-tree', hash); } catch (e) { console.error(`git read-tree failed in ${dir}`, e); }
  if (guard?.deferCompaction) {
    // Persist the published ref and its directory entries before returning (and for Close, before the terminal event).
    for (const rel of ['.git/HEAD', '.git/config', '.git/refs/heads/main', '.git/refs/heads', '.git/refs', '.git', '.'])
      await syncGitPath(join(dir, rel));
  }
  return hash;
}
