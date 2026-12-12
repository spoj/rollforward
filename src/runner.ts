import { RpcClient, type JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenRun, PORT, sandboxArgs, unlistenRun } from './sandbox.ts';
import { bundle } from './ca.ts';
import type { Config } from './routing.ts';
import { model, provider } from './connections/openrouter.ts';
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

// Pi's settings and model overrides for a run: bash runs through bin/rf-bash (RF_BASH_TIMEOUT),
// cacheWarming stays on during active turns/tools only ('streaming'), and OpenRouter Anthropic
// models get their 5m promptCache TTL so Pi's built-in CacheWarmer fires before 300s expiry.
export const SHELL_PATH = '/app/bin/rf-bash';
export const CACHE_EXT_PATH = '/app/src/pi-cache-ext.js';
export type CacheWarmingMode = 'off' | 'streaming' | 'idle';
export function resolveCacheWarming(raw = process.env.RF_CACHE_WARMING): CacheWarmingMode {
  const v = raw?.trim();
  return v === 'off' || v === 'streaming' || v === 'idle' ? v : 'streaming';
}
export const piSettings = { steeringMode: 'all', shellPath: SHELL_PATH, cacheWarming: 'streaming' } as const;
export function runPiSettings(raw = process.env.RF_CACHE_WARMING) {
  return { ...piSettings, cacheWarming: resolveCacheWarming(raw) };
}
export function piModels(activeProvider = provider, activeModel = model) {
  const modelOverrides: Record<string, { promptCache: { short: number } }> = {};
  for (const [id, spec] of Object.entries(OPENROUTER_MODELS)) {
    if ((spec as { api?: string }).api === 'anthropic-messages') modelOverrides[id] = { promptCache: { short: 300 } };
  }
  if (activeProvider === 'openrouter' && activeModel.startsWith('anthropic/')) {
    modelOverrides[activeModel] = { promptCache: { short: 300 } };
  }
  return { providers: { openrouter: { modelOverrides } } };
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
function writeIfChanged(path: string, data: Buffer | string) {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  try { if (readFileSync(path).equals(buf)) return; } catch {}
  writeFileSync(path, buf);
}

export async function pi(o: { config?: Config; token: string; id: string; n: number; view: View; skills: { id: string; dir: string }[] }): Promise<RpcClient> {
  const run = join(scratch, 'runs', o.token), home = join(run, 'home'), agentDir = join(home, '.pi', 'agent'), tmp = join(run, 'tmp');
  const { instance, dir, pylib } = o.view, working = join(dir, 'working'), session = join(dir, 'session');
  const socketDir = join(run, 'socket');
  for (const d of [agentDir, tmp, pylib, working, session, socketDir]) mkdirSync(d, { recursive: true });
  writeIfChanged(join(dir, 'names.tsv'), Object.entries(o.view.names).map(([at, id]) => `${id}\t${at}\n`).join(''));
  await once(listenRun(join(socketDir, 'rf.sock'), o.token), 'listening');
  const local = `http://127.0.0.1:${PORT}`, proxy = `http://rf:${o.token}@127.0.0.1:${PORT}`;
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(runPiSettings()));
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify(piModels(o.config?.provider, o.config?.model)));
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
      RF_URL: local, RF_TOKEN: o.token, RF_BROWSERS: `${local}/browsers/${o.token}`, RF_INSTANCE: o.id, RF_WORKING: `${instance}/working`, RF_SKILLS: '/skills', ...(process.env.RF_TODAY && { RF_TODAY: process.env.RF_TODAY }), ...(process.env.RF_BASH_TIMEOUT && { RF_BASH_TIMEOUT: process.env.RF_BASH_TIMEOUT }),
      HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1',
      // Stand-ins for the keys of the server's own connections, which its proxy puts in: Pi's own calls to OpenRouter take this one.
      OPENROUTER_API_KEY: 'rf', ...(process.env.EXA_API_KEY && { EXA_API_KEY: 'rf' }),
      ...Object.fromEntries(['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE'].map(k => [k, '/home/agent/ca.pem'])), ...o.view.env,
    },
  });
  writeFileSync(join(run, 'bwrap.args'), `${args.join('\0')}\0`);
  return new RpcClient({
    cliPath, cwd: dir, provider: o.config?.provider ?? provider, model: o.config?.model ?? model,
    env: { PATH: [join(app, 'bin', 'sandbox'), process.env.PATH].join(delimiter), RF_SANDBOX_ARGS: join(run, 'bwrap.args'), RF_SANDBOX_SCOPE: process.env.RF_SANDBOX_SCOPE ?? SCOPE, RF_RUN_TASKS: TASKS, RF_RUN_FILE_BYTES: String(FILE_GB * 2 ** 30) },
    args: ['--no-extensions', '--extension', CACHE_EXT_PATH, '--no-skills', '--no-mcp', '--no-prompt-templates', ...o.skills.flatMap(s => ['--skill', `/skills/${s.id}`]),
      '--tools', 'read,bash,edit,write', '--system-prompt', '/app/prompt.md',
      '--thinking', o.config?.thinking ?? process.env.RF_THINKING ?? 'high',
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
    const p = openSync(at, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY), self = `/proc/self/fd/${p}`;
    try {
      const st = fstatSync(p);
      if (!st.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
      if ((st.mode & 0o700) !== 0o700) chmodSync(self, (st.mode | 0o700) & 0o7777);
      return openSync(self, constants.O_RDONLY | constants.O_DIRECTORY);
    } finally { closeSync(p); }
  };
  const wipeUnasked = (at: Buffer) => {
    for (let tries = 0; ; tries++) {
      try {
        wipe(at);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const retryable = code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EISDIR' || code === 'ENOTDIR'
          || (err instanceof Error && /a folder moved during deletion/.test(err.message));
        if (!retryable || tries >= 5) throw err;
      }
      if (!lstatSync(at, { throwIfNoEntry: false })) return;
      if (tries >= 5) throw new Error('a folder moved during deletion');
    }
  };
  let dfd = openDir(Buffer.from(dir)), rel = Buffer.alloc(0);
  try {
    const top = readdirSync(`/proc/self/fd/${dfd}`, { withFileTypes: true, encoding: 'buffer' }).filter(e => {
      const name = e.name as unknown as Buffer;
      if (!UNASKED.test(name.toString('latin1'))) return true;
      wipeUnasked(Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]));
      return false;
    });
    const stack = [{ name: Buffer.alloc(0), entries: top, stat: fstatSync(dfd) }];
    while (stack.length) {
      const e = stack.at(-1)!.entries.pop();
      if (e && ++walked > PYLIB_ENTRIES) break;
      if (e) {
        const name = e.name as unknown as Buffer, path = Buffer.concat([Buffer.from(`/proc/self/fd/${dfd}/`), name]);
        const at = rel.length ? Buffer.concat([rel, slash, name]) : name;
        if (e.isDirectory()) {
          let sub: number;
          try { sub = openDir(path); } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') continue;
            throw err;
          }
          try {
            stack.push({ name, entries: readdirSync(`/proc/self/fd/${sub}`, { withFileTypes: true, encoding: 'buffer' }), stat: fstatSync(sub) });
          } catch (err) {
            closeSync(sub);
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR') continue;
            throw err;
          }
          closeSync(dfd);
          dfd = sub;
          rel = at;
        } else {
          let st;
          try { st = lstatSync(path); } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw err;
          }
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
  writeIfChanged(join(instance, 'pylib.tsv'), list);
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
