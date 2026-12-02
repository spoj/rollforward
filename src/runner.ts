import { RpcClient, type JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenRun, PORT, sandboxArgs, unlistenRun } from './sandbox.ts';
import { bundle } from './ca.ts';
import { model, provider } from './connections/openrouter.ts';
import { scrubText } from './redact.ts';
import { wipe, wipeAsync } from './store.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
// Inside, the app is at /app, read-only.
const cliPath = `/app/${relative(app, join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), 'cli.js'))}`;
// Where runs get their HOME and /tmp, and the folder of the server's socket for sandboxes.
export const scratch = process.env.RF_SCRATCH ?? join(tmpdir(), 'rollforward');
// The server's user alone reaches its runs, whose folders are named by their tokens.
mkdirSync(scratch, { recursive: true });
chmodSync(scratch, 0o700);
// Where a run's folder goes as it stops, for a worker to remove (store.ts wipeAsync()).
export const scratchTrash = join(scratch, 'trash');
// Each run's own cgroup, where systemd runs the server; the container image sets this empty. MemoryMax=4G with MemorySwapMax=0
// (and no MemoryHigh) fails a runaway child fast with OOM instead of throttling it in reclaim or swap. Its CPU and disk weights
// are a fifth of the default, so under load runs yield to the server and the rest of the host.
export const SCOPE = `systemd-run --user --scope --quiet --collect --slice=rollforward-runs -p MemoryMax=4G -p MemorySwapMax=0 -p CPUQuota=${Number(process.env.RF_RUN_CPUS ?? 2) * 100}% -p CPUWeight=20 -p IOWeight=20 --`;
// A run's processes and threads at most, a fork bomb's end, and its biggest file, which bounds a runaway write and a sparse file.
export const TASKS = process.env.RF_RUN_TASKS ?? '2048', FILE_GB = Number(process.env.RF_RUN_FILE_GB ?? 16);

// A run's Pi: a prompt the agent takes, and steers it may get, until it settles, aborted or not; and its sandbox's bwrap, the
// server's child, from which all the run's processes descend (monitor.ts).
export const OOM_ERROR = "out of memory: a process in the run's cgroup was OOM-killed";
export type TurnEnd = { aborted: boolean; error?: string; oom?: boolean };
export type Run = {
  turn(text: string): Promise<{ settled: Promise<TurnEnd> }>;
  steer(text: string): Promise<unknown>;
  interrupt(): Promise<void>;
  stop(): Promise<void>;
  pid?: number;
};

export type PreScriptOutcome = {
  done: boolean;
  summary?: string;
  exitCode: number | null;
  signal?: string;
  output: string;
  truncated: boolean;
  seconds: number;
  oom?: boolean;
  error?: string;
};

export type PreScriptRun = {
  pid?: number;
  settled: Promise<PreScriptOutcome>;
  stop(): Promise<void>;
};

const PRE_OUTPUT_BYTES = 16 * 1024;
const PRE_PROMPT_CHARS = 8000;
const PRE_DONE_BYTES = 4096;
const PRE_SUMMARY_CHARS = 500;
const OOM_ATTACH_DELAYS_MS = [25, 50, 100, 250, 500, 1000];
const PRE_BRIDGE = `
  socat TCP-LISTEN:${PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/rf/rf.sock >/dev/null 2>&1 &
  bridge=$!
  until (: </dev/tcp/127.0.0.1/${PORT}) 2>/dev/null; do
    kill -0 "$bridge" || exit 1
    sleep .01
  done
  exec "$@"
`;

const liveScopes = new Set<string>();

function isSystemdScope(launcher: string): boolean {
  const parts = launcher.trim().split(/\s+/);
  return (parts[0] === 'systemd-run' || parts[0].endsWith('/systemd-run')) && parts.includes('--scope');
}

function cgroupPath(pid: number | 'self'): string | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find(l => l.startsWith('0::'));
    const path = line?.slice(3).trim();
    return path?.startsWith('/') ? path : undefined;
  } catch { return undefined; }
}

function readOomKill(file: string): { count: number } | { enoent: boolean } {
  try {
    const m = /^oom_kill\s+(\d+)$/m.exec(readFileSync(file, 'utf8'));
    return { count: m ? Number(m[1]) : 0 };
  } catch (e) {
    return { enoent: (e as NodeJS.ErrnoException).code === 'ENOENT' };
  }
}

function createOomMonitor() {
  let watchedScope: string | undefined, eventsFile: string | undefined, watcher: FSWatcher | undefined, sawOom = false;
  const sample = (): boolean => {
    if (!eventsFile) return false;
    const r = readOomKill(eventsFile);
    if ('count' in r) {
      if (r.count > 0) sawOom = true;
      return false;
    }
    return r.enoent;
  };
  const close = () => {
    if (watcher) { watcher.close(); watcher = undefined; }
    if (watchedScope) { liveScopes.delete(watchedScope); watchedScope = undefined; }
  };
  const attach = (pid: number | undefined, scopeCmd: string) => {
    if (!pid || !isSystemdScope(scopeCmd)) return;
    const selfScope = cgroupPath('self'), scope = cgroupPath(pid);
    if (scope && selfScope && scope !== selfScope && scope.endsWith('.scope') && !scope.split('/').includes('..') && !liveScopes.has(scope)) {
      const file = join('/sys/fs/cgroup', scope, 'memory.events');
      try {
        watcher = watch(file, { persistent: false }, () => { sample(); });
        watcher.on('error', () => {});
        watchedScope = scope;
        eventsFile = file;
        liveScopes.add(scope);
        sample();
      } catch {
        close();
      }
    }
  };
  return { attach, sample, close, get armed() { return !!eventsFile; }, get sawOom() { return sawOom; } };
}

function sliceHeadSafe(s: string, maxChars: number): { text: string; truncated: boolean } {
  if (s.length <= maxChars) return { text: s, truncated: false };
  let end = maxChars;
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return { text: s.slice(0, end), truncated: true };
}

function sliceTailSafe(s: string, maxChars: number): { text: string; truncated: boolean } {
  if (s.length <= maxChars) return { text: s, truncated: false };
  let start = s.length - maxChars;
  if (start < s.length) {
    const code = s.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
  }
  return { text: s.slice(start), truncated: true };
}

function sanitizePreText(raw: string, token: string, maxChars: number, mode: 'head' | 'tail' = 'head'): { text: string; truncated: boolean } {
  const withoutToken = token ? raw.split(token).join('[redacted]') : raw;
  const scrubbed = scrubText(withoutToken).text.trim();
  return mode === 'tail' ? sliceTailSafe(scrubbed, maxChars) : sliceHeadSafe(scrubbed, maxChars);
}

function readDoneSignal(donePath: string, token: string): { done: boolean; summary?: string } {
  let fd: number;
  try {
    if (!lstatSync(donePath, { throwIfNoEntry: false })?.isFile()) return { done: false };
    fd = openSync(donePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { done: false };
  }
  try {
    if (!fstatSync(fd).isFile()) return { done: false };
    const buf = Buffer.allocUnsafe(PRE_DONE_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const summary = n > 0 ? sanitizePreText(buf.subarray(0, n).toString('utf8'), token, PRE_SUMMARY_CHARS, 'head').text : '';
    return { done: true, ...(summary && { summary }) };
  } catch {
    return { done: false };
  } finally {
    closeSync(fd);
  }
}

// The run's view of the data, which the server builds: its own instance at instance, such as /work/<workspace>/<series>/<label>,
// its working folder, from the folder dir, its series' .pylib from pylib, in ro, every instance in its reach and the AGENTS.md of
// the company and of each workspace there, each [host path, path inside]; and its environment. Another series' .pylib isn't
// there: what its runs installed is theirs to run, never a run of another series, with its runner's logins. names and series are
// the ids of the folders of the instances and series in reach, by the names the run starts with, which stay its names to the end:
// what it hands the server is read by them, and its instance's names.tsv lists the instances', for whoever reads its files.
export type View = { instance: string; dir: string; pylib: string; ro: [string, string][]; names: Record<string, string>; series: Record<string, string>; env: Record<string, string> };

// Pi for one run, in its sandbox (sandbox.ts): its view read-only but for the instance's working/ and session/ and the series'
// .pylib, the live skills and nothing else of the host's. prompt.md is its system prompt, to which Pi adds the AGENTS.md
// files from / down to the instance. Each run starts a session of its own, its transcript in the instance's session/ beside the
// earlier runs'. Pi starts from a transcript there with its session's id, so the id is one no earlier run, which could write
// there, knew. The skills are the versions live as it starts, read-only at /skills/<id>, so a push applies from the next run.
export async function pi(o: { token: string; id: string; n: number; view: View; skills: { id: string; dir: string }[] }): Promise<RpcClient> {
  const run = join(scratch, 'runs', o.token), home = join(run, 'home'), agentDir = join(home, '.pi', 'agent'), tmp = join(run, 'tmp');
  const { instance, dir, pylib } = o.view, working = join(dir, 'working'), session = join(dir, 'session');
  const socketDir = join(run, 'socket');
  for (const d of [agentDir, tmp, pylib, working, session, socketDir]) mkdirSync(d, { recursive: true });
  // The copy of the skills that earlier versions' runs kept in an open instance goes, with its next commit.
  rmSync(join(dir, 'skills'), { recursive: true, force: true });
  writeFileSync(join(dir, 'names.tsv'), Object.entries(o.view.names).map(([at, id]) => `${id}\t${at}\n`).join(''));
  await once(listenRun(join(socketDir, 'rf.sock'), o.token), 'listening');
  const local = `http://127.0.0.1:${PORT}`, proxy = `http://rf:${o.token}@127.0.0.1:${PORT}`;
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ steeringMode: 'all' }));
  mkdirSync(join(home, '.officecli'));
  writeFileSync(join(home, '.officecli', 'config.json'), JSON.stringify({ autoUpdate: false }));
  // The authorities a run trusts, the system's and ours, whose certificates the proxy shows for connections' hosts.
  writeFileSync(join(home, 'ca.pem'), bundle());
  const args = sandboxArgs({
    cwd: instance, home, tmp, socketDir,
    ro: [
      ...['bin', 'src', 'node_modules', 'package.json', 'prompt.md'].map(f => [join(app, f), `/app/${f}`] as [string, string]),
      ...(process.env.RF_SANDBOX_RO ?? '').split(delimiter).map(p => [p, p] as [string, string]),
    ].filter(([p]) => p && existsSync(p)),
    rw: [[pylib, '/pylib']],
    skills: o.skills.map(s => [s.dir, `/skills/${s.id}`] as [string, string]).filter(([p]) => existsSync(p)),
    work: { ro: o.view.ro.filter(([src]) => existsSync(src)), rw: [[working, `${instance}/working`], [session, `${instance}/session`]] },
    env: {
      // The image's node, its venv's python and pip, and its programs; the host's time zone.
      PATH: ['/app/bin', '/opt/venv/bin', '/usr/local/bin', '/usr/bin'].join(delimiter), LANG: 'C.UTF-8', TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, PYTHONPATH: '/pylib',
      // A plain pip install, the venv's, lands in the series' .pylib mounted at /pylib.
      PIP_TARGET: '/pylib', PI_CODING_AGENT_DIR: '/home/agent/.pi/agent', PI_OFFLINE: '1', PI_TELEMETRY: '0', OFFICECLI_NO_AUTO_RESIDENT: '1',
      // playwright-cli's snapshots and screenshots, out of the instance, whose own folder is read-only.
      PLAYWRIGHT_MCP_OUTPUT_DIR: '/tmp/playwright-cli',
      // git reads the instance's repository from working/, across the mount between them.
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
      RF_URL: local, RF_TOKEN: o.token, RF_BROWSERS: `${local}/browsers/${o.token}`, RF_INSTANCE: o.id, RF_WORKING: `${instance}/working`, RF_SKILLS: '/skills', ...(process.env.RF_TODAY && { RF_TODAY: process.env.RF_TODAY }),
      HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1',
      // Stand-ins for the keys of the server's own connections, which its proxy puts in: Pi's own calls to OpenRouter take this one.
      OPENROUTER_API_KEY: 'rf', ...(process.env.EXA_API_KEY && { EXA_API_KEY: 'rf' }),
      ...Object.fromEntries(['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE'].map(k => [k, '/home/agent/ca.pem'])), ...o.view.env,
    },
  });
  writeFileSync(join(run, 'bwrap.args'), `${args.join('\0')}\0`);
  return new RpcClient({
    cliPath, cwd: dir, provider, model,
    env: { PATH: [join(app, 'bin', 'sandbox'), process.env.PATH].join(delimiter), RF_SANDBOX_ARGS: join(run, 'bwrap.args'), RF_SANDBOX_SCOPE: process.env.RF_SANDBOX_SCOPE ?? SCOPE, RF_RUN_TASKS: TASKS, RF_RUN_FILE_BYTES: String(FILE_GB * 2 ** 30) },
    args: ['--no-extensions', '--no-skills', '--no-mcp', '--no-prompt-templates', ...o.skills.flatMap(s => ['--skill', `/skills/${s.id}`]),
      '--tools', 'read,bash,edit,write', '--system-prompt', '/app/prompt.md',
      '--thinking', process.env.RF_THINKING ?? 'high',
      '--session-dir', `${instance}/session`, '--session-id', `run-${o.n}-${randomBytes(8).toString('hex')}`,
      ...JSON.parse(process.env.RF_PI_ARGS ?? '[]')],
  });
}

// A series' .pylib, which every later run of the series runs, whoever its runner, as a run starts: what Python runs there unasked
// goes, sitecustomize and usercustomize in any form, .pth files, which Python reads only in site-packages, so nothing pip put
// there needs them, and what would shadow the standard library's modules Python imports as it starts, before any script; and
// its listing, each file's path, size and change time, which a run can't set, is the instance's pylib.tsv, which the run's commit
// keeps, and its sha256 the run entry's. Its folders are made the server's to read first, never through a link, and names are
// bytes, as a run may leave them, with \, tab, CR and LF escaped. The listing stops at PYLIB_ENTRIES, with a last line saying so.
const UNASKED = /^((site|user)customize|site|sysconfig|_sitebuiltins|encodings|codecs|io|abc|os|stat|posixpath|genericpath|_collections_abc|linecache|apport_python_hook)(\.|$)|\.pth$/;
const PYLIB_ENTRIES = 100_000;
const escapes: Record<string, string> = { '\\': '\\\\', '\t': '\\t', '\r': '\\r', '\n': '\\n' };
const escaped = (b: Buffer) => (b.some(c => c === 9 || c === 10 || c === 13 || c === 92) ? Buffer.from(b.toString('latin1').replace(/[\\\t\r\n]/g, c => escapes[c]), 'latin1') : b);
export function pylib(dir: string, instance: string): string {
  mkdirSync(dir, { recursive: true });
  const lines: Buffer[] = [], slash = Buffer.from('/'), O_PATH = 0o10000000;
  let walked = 0;
  const openDir = (at: Buffer) => {
    const p = openSync(at, O_PATH | constants.O_NOFOLLOW), self = `/proc/self/fd/${p}`;
    try {
      const st = fstatSync(p);
      if ((st.mode & 0o700) !== 0o700) chmodSync(self, (st.mode | 0o700) & 0o7777);
      return openSync(self, constants.O_RDONLY | constants.O_DIRECTORY);
    } finally { closeSync(p); }
  };
  let dfd = openDir(Buffer.from(dir)), rel = Buffer.alloc(0);
  try {
    const top = readdirSync(`/proc/self/fd/${dfd}`, { withFileTypes: true, encoding: 'buffer' }).filter(e => {
      const name = e.name as unknown as Buffer;
      if (!UNASKED.test(name.toString('latin1'))) return true;
      wipe(Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]));
    });
    const stack = [{ name: Buffer.alloc(0), entries: top, stat: fstatSync(dfd) }];
    while (stack.length) {
      const e = stack.at(-1)!.entries.pop();
      if (e && ++walked > PYLIB_ENTRIES) break;
      if (e) {
        const name = e.name as unknown as Buffer, path = Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]);
        const at = rel.length ? Buffer.concat([rel, slash, name]) : name;
        if (e.isDirectory()) {
          const sub = openDir(path);
          try {
            stack.push({ name, entries: readdirSync(`/proc/self/fd/${sub}`, { withFileTypes: true, encoding: 'buffer' }), stat: fstatSync(sub) });
          } catch (e) { closeSync(sub); throw e; }
          closeSync(dfd);
          dfd = sub;
          rel = at;
        } else {
          const st = lstatSync(path);
          lines.push(Buffer.concat([escaped(at), Buffer.from(`\t${st.size}\t${st.ctime.toISOString()}\n`)]));
        }
      } else {
        if (stack.length === 1) break;
        const child = stack.pop()!, parent = openSync(`/proc/self/fd/${dfd}/..`, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
          const st = fstatSync(parent), expected = stack.at(-1)!.stat;
          if (st.dev !== expected.dev || st.ino !== expected.ino) throw new Error('a folder moved during the Python package listing');
        } catch (e) { closeSync(parent); throw e; }
        closeSync(dfd);
        dfd = parent;
        rel = rel.subarray(0, rel.length === child.name.length ? 0 : rel.length - child.name.length - 1);
      }
    }
  } finally { closeSync(dfd); }
  lines.sort(Buffer.compare);
  if (walked > PYLIB_ENTRIES) lines.push(Buffer.from(`\t\tthe listing stops at ${PYLIB_ENTRIES} entries\n`));
  const list = Buffer.concat(lines);
  writeFileSync(join(instance, 'pylib.tsv'), list);
  return createHash('sha256').update(list).digest('hex');
}

// Pi answers commands only once it has loaded, and RpcClient waits 30 s for an answer. A cold or busy machine, such as one starting
// many runs after a restart, has been seen to take 40 s, so ask for its state again on each timeout before sending the prompt.
async function ready(client: RpcClient, tries = 4): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return void (await client.getState());
    } catch (e) {
      if (i === tries || !(e as Error).message.startsWith('Timeout waiting for response')) throw e;
    }
  }
}

export async function startPreScript(o: Parameters<typeof pi>[0] & { prompt: string }): Promise<PreScriptRun> {
  const startedAt = Date.now();
  const run = join(scratch, 'runs', o.token), pre = join(run, 'pre');
  const home = join(pre, 'home'), tmp = join(pre, 'tmp'), doneDir = join(pre, 'done'), promptFile = join(pre, 'prompt.txt');
  const { instance, dir, pylib: pylibDir } = o.view, working = join(dir, 'working');
  const socketDir = join(run, 'socket');
  const scopeCmd = process.env.RF_SANDBOX_SCOPE ?? SCOPE;
  const oom = createOomMonitor();
  let child: ChildProcess | undefined;
  let listening = false, stopped = false, finished = false;
  let scopeTimer: NodeJS.Timeout | undefined;
  let cleaned: Promise<void> | undefined;

  const cleanup = () => cleaned ??= (async () => {
    clearTimeout(scopeTimer);
    oom.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 1500);
      killer.unref();
      await once(child, 'exit').catch(() => {});
      clearTimeout(killer);
    }
    if (listening) {
      unlistenRun(o.token);
      listening = false;
    }
    wipeAsync(Buffer.from(run), scratchTrash);
  })();

  const stop = async () => {
    stopped = true;
    await cleanup();
  };

  try {
    for (const d of [home, tmp, doneDir, pylibDir, working, socketDir]) mkdirSync(d, { recursive: true });
    rmSync(join(dir, 'skills'), { recursive: true, force: true });
    writeFileSync(join(dir, 'names.tsv'), Object.entries(o.view.names).map(([at, id]) => `${id}\t${at}\n`).join(''));
    mkdirSync(join(home, '.officecli'), { recursive: true });
    writeFileSync(join(home, '.officecli', 'config.json'), JSON.stringify({ autoUpdate: false }));
    writeFileSync(join(home, 'ca.pem'), bundle());
    writeFileSync(promptFile, o.prompt);

    const server = listenRun(join(socketDir, 'rf.sock'), o.token);
    listening = true;
    await once(server, 'listening');

    const local = `http://127.0.0.1:${PORT}`, proxy = `http://rf:${o.token}@127.0.0.1:${PORT}`;
    const mounts = sandboxArgs({
      cwd: instance, home, tmp, socketDir,
      ro: [
        ...['bin', 'src', 'node_modules', 'package.json', 'prompt.md'].map(f => [join(app, f), `/app/${f}`] as [string, string]),
        [promptFile, '/run/rf-prompt.txt'],
        ...(process.env.RF_SANDBOX_RO ?? '').split(delimiter).map(p => [p, p] as [string, string]),
      ].filter(([p]) => p && existsSync(p)),
      rw: [[pylibDir, '/pylib'], [doneDir, '/run/rf-done']],
      skills: o.skills.map(s => [s.dir, `/skills/${s.id}`] as [string, string]).filter(([p]) => existsSync(p)),
      work: { ro: o.view.ro.filter(([src]) => existsSync(src)), rw: [[working, `${instance}/working`]] },
      env: {
        PATH: ['/app/bin', '/opt/venv/bin', '/usr/local/bin', '/usr/bin'].join(delimiter), LANG: 'C.UTF-8', TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, PYTHONPATH: '/pylib',
        PIP_TARGET: '/pylib', PI_OFFLINE: '1', PI_TELEMETRY: '0', OFFICECLI_NO_AUTO_RESIDENT: '1',
        PLAYWRIGHT_MCP_OUTPUT_DIR: '/tmp/playwright-cli',
        GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
        RF_URL: local, RF_TOKEN: o.token, RF_BROWSERS: `${local}/browsers/${o.token}`, RF_INSTANCE: o.id, RF_WORKING: `${instance}/working`, RF_SKILLS: '/skills',
        ...(process.env.RF_TODAY && { RF_TODAY: process.env.RF_TODAY }),
        HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1',
        OPENROUTER_API_KEY: 'rf', ...(process.env.EXA_API_KEY && { EXA_API_KEY: 'rf' }),
        ...Object.fromEntries(['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE'].map(k => [k, '/home/agent/ca.pem'])),
        ...o.view.env,
        RF_RUN: String(o.n),
        RF_PROMPT: '/run/rf-prompt.txt',
        RF_DONE_FILE: '/run/rf-done/done',
      },
    });
    const input = Buffer.from(`${mounts.join('\0')}\0`);
    const scope = scopeCmd.match(/\S+/g) ?? [];
    const [cmd, ...args] = [
      ...scope, 'env', '-i', `PATH=${process.env.PATH ?? '/usr/bin:/bin'}`, 'bwrap', '--args', '3', '--',
      '/usr/bin/prlimit', `--nproc=${TASKS}`, `--fsize=${FILE_GB * 2 ** 30}`,
      '/bin/bash', '-c', PRE_BRIDGE, 'start-script', '/bin/bash', '/scripts/start.sh',
    ];
    child = spawn(cmd, args, {
      env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    // A spawn that fails, as on EMFILE, says so in an 'error' event, without stdio when it ran out of descriptors.
    let spawnErr: string | undefined;
    child.once('error', err => { spawnErr ??= err.message; });
    if (!child.stdout) throw new Error('could not start the pre-run script');
    const scheduleOomAttach = (attempt: number) => {
      if (finished || stopped || oom.armed || !child?.pid || child.exitCode !== null || child.signalCode !== null) return;
      oom.attach(child.pid, scopeCmd);
      if (!oom.armed && attempt < OOM_ATTACH_DELAYS_MS.length) {
        scopeTimer = setTimeout(() => scheduleOomAttach(attempt + 1), OOM_ATTACH_DELAYS_MS[attempt]);
        scopeTimer.unref();
      }
    };
    scheduleOomAttach(0);

    let tail = Buffer.alloc(0), truncated = false;
    const appendTail = (d: Buffer) => {
      if (!d.length) return;
      if (d.length >= PRE_OUTPUT_BYTES) {
        tail = Buffer.from(d.subarray(d.length - PRE_OUTPUT_BYTES));
        truncated = true;
        return;
      }
      const combined = tail.length ? Buffer.concat([tail, d]) : Buffer.from(d);
      if (combined.length > PRE_OUTPUT_BYTES) {
        tail = Buffer.from(combined.subarray(combined.length - PRE_OUTPUT_BYTES));
        truncated = true;
      } else {
        tail = combined;
      }
    };
    child.stdout!.on('data', appendTail);
    child.stderr!.on('data', appendTail);
    child.stdout!.on('error', () => {});
    child.stderr!.on('error', () => {});
    child.stdio[3]!.on('error', err => { spawnErr ??= err.message; }).end(input);

    let exitSampled = false, exitArmed = false, exitEnoent = false;
    child.once('exit', () => {
      clearTimeout(scopeTimer);
      if (exitSampled) return;
      exitSampled = true;
      exitArmed = oom.armed;
      exitEnoent = oom.sample();
      oom.close();
    });

    const settled = new Promise<PreScriptOutcome>(resolve => {
      const finishPre = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(scopeTimer);
        if (!exitSampled) {
          exitSampled = true;
          exitArmed = oom.armed;
          exitEnoent = oom.sample();
          oom.close();
        }
        if (!stopped && exitArmed && exitEnoent && !oom.sawOom) {
          console.warn(`run ${o.n} of ${o.id} pre-run script exited (${signal ?? code}) after its cgroup scope vanished`);
        }
        const hitOom = !stopped && oom.sawOom;
        const doneSig = (!stopped && !hitOom && !spawnErr && code === 0 && !signal)
          ? readDoneSignal(join(doneDir, 'done'), o.token)
          : { done: false };
        let slice = tail;
        if (truncated) {
          let i = 0;
          while (i < slice.length && (slice[i] & 0xc0) === 0x80) i++;
          slice = slice.subarray(i);
        }
        const out = slice.length ? sanitizePreText(slice.toString('utf8'), o.token, PRE_PROMPT_CHARS, 'tail') : { text: '', truncated: false };
        const output = out.text;
        const outputTruncated = truncated || out.truncated;
        const seconds = +((Date.now() - startedAt) / 1000).toFixed(1);
        void cleanup()
          .catch(e => console.error('a pre-run script left its scratch folder', e))
          .finally(() => {
            resolve({
              done: doneSig.done,
              ...(doneSig.summary && { summary: doneSig.summary }),
              exitCode: code,
              ...(signal && { signal }),
              output,
              truncated: outputTruncated,
              seconds,
              ...(hitOom && { oom: true }),
              ...(spawnErr && { error: sanitizePreText(spawnErr, o.token, 240, 'head').text }),
            });
          });
      };
      child!.once('error', err => {
        spawnErr ??= err.message;
        finishPre(null, null);
      });
      child!.once('close', (code, signal) => finishPre(code, signal));
    });

    return { pid: child.pid, settled, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

export async function startRun(o: Parameters<typeof pi>[0] & { onEvent: (e: JsonAgentSessionEvent) => void }): Promise<Run> {
  if (!process.env.OPENROUTER_API_KEY) throw new Error('no model key: the server has no OPENROUTER_API_KEY');
  const run = join(scratch, 'runs', o.token), scopeCmd = process.env.RF_SANDBOX_SCOPE ?? SCOPE;
  let client: RpcClient | undefined;
  let stoppingRun = false, stdoutOverflow = false, stdinFailed = false, exitEnd: TurnEnd | undefined;
  const oom = createOomMonitor();
  // A run may leave folders it can't write in its home, or named in bytes that aren't UTF-8: wipeAsync() removes them all.
  const stop = async () => {
    stoppingRun = true;
    oom.close();
    const child = (client as unknown as { process: ChildProcess | null } | undefined)?.process;
    const exited = !child?.pid || child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit');
    await client?.stop();
    await exited;
    unlistenRun(o.token);
    wipeAsync(Buffer.from(run), scratchTrash);
  };
  try {
    const rpcClient = client = await pi(o);
    let settle = (_: TurnEnd) => {}, settled = Promise.resolve<TurnEnd>({ aborted: false });
    rpcClient.onEvent(e => e.type === 'agent_settled' && settle({ aborted: e.aborted }));
    rpcClient.onEvent(o.onEvent);
    await rpcClient.start();
    const rpc = rpcClient as unknown as { process: ChildProcess; stderr: string; stopReadingStdout?: () => void };
    const child = rpc.process;
    let errForwarded = 0, lineBytes = 0;
    child.stderr!.removeAllListeners('data').on('data', (d: Buffer) => {
      if (errForwarded < 65536) { process.stderr.write(d.subarray(0, 65536 - errForwarded)); errForwarded += d.length; }
      rpc.stderr = (rpc.stderr + d.toString()).slice(-65536);
    });
    child.stdout!.prependListener('data', (d: Buffer) => {
      const nl = d.lastIndexOf(10);
      lineBytes = nl < 0 ? lineBytes + d.length : d.length - nl - 1;
      if (lineBytes > 64 * 2 ** 20) {
        stdoutOverflow = true;
        oom.close();
        rpc.stopReadingStdout?.();
        rpc.stopReadingStdout = undefined;
        child.stdout!.destroy();
        child.kill('SIGKILL');
        exitEnd = { aborted: true, error: 'Pi stdout line exceeded 64 MB' };
        settle(exitEnd);
      }
    });
    // Prepend so exitEnd latches before RpcClient rejects any in-flight prompt or steer promise.
    child.stdin?.prependListener('error', () => { stdinFailed = true; });
    const dead = () => Boolean(exitEnd || stdinFailed || child.stdin?.destroyed || !child.stdin?.writable);
    child.prependOnceListener('exit', (code, signal) => {
      const armed = oom.armed, enoent = oom.sample();
      oom.close();
      if (stdoutOverflow) return;
      if (!stoppingRun && oom.sawOom) {
        exitEnd = { aborted: true, error: OOM_ERROR, oom: true };
      } else {
        if (!stoppingRun && armed && enoent) console.warn(`run ${o.n} of ${o.id} exited (${signal ?? code}) after its cgroup scope vanished`);
        exitEnd = { aborted: true, error: `Pi exited with ${signal ? `signal ${signal}` : `code ${code}`}: ${rpcClient.getStderr()}` };
      }
      settle(exitEnd);
    });
    await ready(rpcClient);
    if (!exitEnd && !stoppingRun) oom.attach(child.pid, scopeCmd);
    return {
      turn: async text => {
        if (exitEnd) return { settled: Promise.resolve(exitEnd) };
        settled = new Promise<TurnEnd>(resolve => { settle = resolve; });
        if (dead()) return { settled };
        try {
          await rpcClient.prompt(text);
        } catch (e) {
          if (dead()) return { settled };
          throw e;
        }
        return { settled };
      },
      steer: text => dead() ? Promise.resolve() : rpcClient.steer(text).catch(e => { if (!dead()) throw e; }),
      // Done once the turn settles: Pi says so before it answers the abort, and the run's end may stop it first.
      interrupt: async () => { void rpcClient.clearQueue().then(() => rpcClient.abort()).catch(() => {}); await settled; },
      stop,
      pid: child.pid,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
