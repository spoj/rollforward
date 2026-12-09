import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { id as imageId } from '../src/agent.ts';
import { idp } from './idp.ts';
import { writeFixtureTree } from './owner-fixture.ts';

// scripts/update.ts end-to-end against a real git remote, checkout and server: pre-staging before draining, waiting for going runs
// up to RF_DRAIN_MIN, Urgent: tags skipping the drain, older servers without /drained or SIGUSR2, older updaters without drain, and
// a server restarting mid-drain.
type Release = { tag_name: string; draft?: boolean; prerelease?: boolean; body?: string; html_url: string };
type Script = { bash: (() => string | Promise<string>)[]; report: string };

const app = join(import.meta.dirname, '..'), tmp = mkdtempSync(join(tmpdir(), 'rf-update-'));
const remote = join(tmp, 'remote.git'), work = join(tmp, 'work'), oldApp = join(tmp, 'old'), root = join(tmp, 'data'), home = join(tmp, 'home');
const ADMIN = 'admin@demo.test';
const releases: Release[] = [], scripts: Script[] = [], byPrompt = new Map<string, Script>();
const exits: { code: number | null; signal: NodeJS.Signals | null }[] = [];
let drainedProbes = 0, hangingProbes = 0, pidProbes = 0, failPidAt = 0, failStarts = 0, zeroPid = false;
let startup: (() => Promise<void>) | undefined;
let entra: Awaited<ReturnType<typeof idp>>, hub: ReturnType<typeof createServer>, proc: ChildProcess | null = null;
let base = '', hubBase = '', cookie = '', serveDir = work;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@demo.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@demo.test' } }).trim();
const text = (c: unknown): string => typeof c === 'string' ? c : (c as { text?: string; content?: unknown }[]).map(b => b.text ?? (b.content === undefined ? '' : text(b.content))).join('');
const isResult = (m: { content: unknown }) => Array.isArray(m.content) && m.content.some((b: { type: string }) => b.type === 'tool_result');

async function model(req: IncomingMessage, res: ServerResponse) {
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
  const msgs: { role: string; content: unknown }[] = body.messages, at = msgs.findLastIndex(m => m.role === 'user' && !isResult(m));
  const key = text(msgs[at].content);
  if (!byPrompt.has(key)) byPrompt.set(key, scripts.shift() ?? { bash: [], report: 'Done.' });
  const s = byPrompt.get(key)!, results = msgs.slice(at + 1).filter(isResult).flatMap(m => (m.content as { type: string }[]).filter(b => b.type === 'tool_result'));
  const step = s.bash[results.length], bash = body.tools.find((t: { name: string }) => /bash/i.test(t.name)).name;
  const block = step === undefined ? { type: 'text', text: s.report } : { type: 'tool_use', id: `toolu_${Date.now()}`, name: bash, input: { command: await step() } };
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
  send('content_block_delta', { index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 10, cost: 0.01 } });
  send('message_stop', {});
  res.end();
}

async function startServer(dir = serveDir, env: NodeJS.ProcessEnv = {}) {
  serveDir = dir;
  const upstream = `import { upstreams } from ${JSON.stringify(pathToFileURL(join(dir, 'src', 'connections.ts')).href)}; upstreams['openrouter.ai'] = ${JSON.stringify(hubBase)};`;
  const child = spawn(process.execPath, ['--preserve-symlinks', '--import', `data:text/javascript,${encodeURIComponent(upstream)}`, join(dir, 'src', 'server.ts'), root, new URL(base).port], {
    env: { ...process.env, HOME: home, RF_SCRATCH: join(tmp, 'scratch'), OPENROUTER_API_KEY: 'stand-in-key', RF_WAKE_TICK_MS: '300', ...entra.env(base), RF_ADMINS: ADMIN, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  proc = child;
  child.once('exit', (code, signal) => {
    exits.push({ code, signal });
    if (proc === child) proc = null;
  });
  await new Promise((ok, fail) => {
    child.stdout!.on('data', d => String(d).includes('rollforward on') && ok(null));
    child.once('exit', (code, signal) => fail(new Error(`server exited (${code ?? signal})`)));
  });
}

async function stopServer() {
  const child = proc;
  if (!child) return;
  child.kill('SIGTERM');
  await once(child, 'exit');
}

const call = (method: string, path: string, body?: unknown) => fetch(base + path, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
function logPathOf(id: string): string {
  const seriesRoot = join(root, 'series');
  if (existsSync(seriesRoot)) {
    for (const sid of readdirSync(seriesRoot)) {
      const meta = join(seriesRoot, sid, 'events', id, 'meta.json');
      if (existsSync(meta)) {
        const { label } = JSON.parse(readFileSync(meta, 'utf8'));
        return join(seriesRoot, sid, 'content', label, 'log.jsonl');
      }
    }
  }
  return join(root, 'instances', id, 'log.jsonl');
}
const entries = (id: string) => readFileSync(logPathOf(id), 'utf8').trim().split('\n').map(l => JSON.parse(l));
async function until(what: string, ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}
async function doneRuns(id: string, n: number) {
  await until(`run ${n} of ${id}`, () => entries(id).filter(e => e.op === 'done').length >= n);
  return entries(id);
}

// Publishes a release tag on `remote` without disturbing `work`'s current HEAD, and registers it on the stand-in GitHub API.
const stage = join(tmp, 'stage');
function publish(tag: string, o: { body?: string; prerelease?: boolean; extraAgentFile?: string } = {}) {
  for (const p of ['agent', 'bin', 'prompts', 'src', 'scripts', 'web', 'prompt.md', 'package.json', 'package-lock.json', '.gitignore'])
    cpSync(join(app, p), join(stage, p), { recursive: true });
  rmSync(join(stage, 'agent', 'extra'), { force: true });
  if (o.extraAgentFile) writeFileSync(join(stage, 'agent', 'extra'), o.extraAgentFile);
  writeFileSync(join(stage, 'RELEASE'), `${tag}\n`);
  git(stage, 'add', '-A');
  git(stage, 'commit', '-q', '-m', tag);
  git(stage, 'tag', '-a', tag, '-m', o.body ?? tag);
  git(stage, 'push', '-q', 'origin', `refs/tags/${tag}`);
  releases.push({ tag_name: tag, body: o.body ?? tag, prerelease: o.prerelease ?? false, html_url: `${hubBase}/release/${tag}` });
}

function spawnUpdater(dir = work, env: NodeJS.ProcessEnv = {}) {
  const hook = `const f = globalThis.fetch; let probes = 0; globalThis.fetch = (u, i) => { const s = String(u); return s.startsWith('https://api.github.com/') || s.startsWith('https://github.com/') ? f(s.replace(/^https:\\/\\/(api\\.)?github\\.com/, ${JSON.stringify(hubBase)}), i) : s.endsWith('/drained') ? (f(${JSON.stringify(`${hubBase}/probe`)}).catch(() => {}), f(process.env.RF_TEST_HANG_DRAIN && ++probes > 1 ? ${JSON.stringify(`${hubBase}/hang`)} : u, i)) : f(u, i); };`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(dir, 'scripts', 'update.ts'), `${base}/`], {
    cwd: dir,
    env: { ...process.env, HOME: home, PATH: `${join(tmp, 'bin')}:${process.env.PATH}`, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', d => { out += d; });
  child.stderr!.on('data', d => { out += d; });
  return { child, done: once(child, 'exit').then(([code]) => ({ code, out })) };
}

before(async () => {
  mkdirSync(join(root, '.rf'), { recursive: true });
  writeFixtureTree(root, { workspaces: {}, series: {} });
  mkdirSync(home, { recursive: true });
  entra = await idp();
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(probe.address() as { port: number }).port}`;
  await new Promise(ok => probe.close(ok));

  hub = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://hub');
    if (req.method === 'POST' && url.pathname.endsWith('/messages')) return model(req, res);
    if (url.pathname === '/probe') { drainedProbes++; return void res.end('ok'); }
    if (url.pathname === '/hang') { hangingProbes++; return; }
    if (url.pathname === '/capabilities') return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
    if (url.pathname === '/sessions') { await startup?.(); return void res.end('[]'); }
    if (url.pathname === '/ctl/pid') {
      if (++pidProbes === failPidAt) return void res.writeHead(500).end('cannot read MainPID');
      return void res.end(String(zeroPid ? 0 : proc?.pid ?? 0));
    }
    if (url.pathname === '/ctl/stop') { await stopServer(); return void res.end('ok'); }
    if (url.pathname === '/ctl/start') {
      if (failStarts > 0) { failStarts--; return void res.writeHead(500).end('cannot start target'); }
      serveDir = work; await startServer(work); return void res.end('ok');
    }
    if (url.pathname === '/ctl/restart') { await stopServer(); serveDir = work; await startServer(work); return void res.end('ok'); }
    if (url.pathname === '/repos/spoj/rollforward/releases') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(releases));
    if (url.pathname.startsWith('/repos/spoj/rollforward/commits/'))
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ check_runs: [{ status: 'completed', conclusion: 'success' }] }));
    res.writeHead(404).end('not found');
  });
  await new Promise<void>(ok => hub.listen(0, '127.0.0.1', ok));
  hubBase = `http://127.0.0.1:${(hub.address() as { port: number }).port}`;

  // Stand-in systemctl for scripts/update.ts: reports MainPID and stops/starts the server in `work`.
  mkdirSync(join(tmp, 'bin'));
  const ctl = join(tmp, 'bin', 'systemctl');
  writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *MainPID*) curl -fsS ${hubBase}/ctl/pid;;
  *"stop rollforward") curl -fsS -X POST ${hubBase}/ctl/stop >/dev/null;;
  *"start rollforward") curl -fsS -X POST ${hubBase}/ctl/start >/dev/null;;
  *"restart rollforward") curl -fsS -X POST ${hubBase}/ctl/restart >/dev/null;;
  *) exit 1;;
esac
`);
  chmodSync(ctl, 0o755);

  // Both synthetic releases use the current authority format; only drain support differs.
  // Build remote with v0.5.0: an older server and updater that know neither /drained nor SIGUSR2.
  git(tmp, 'init', '--bare', '-q', remote);
  git(tmp, 'clone', '-q', remote, stage);
  for (const p of ['agent', 'bin', 'prompts', 'src', 'scripts', 'web', 'prompt.md', 'package.json', 'package-lock.json', '.gitignore'])
    cpSync(join(app, p), join(stage, p), { recursive: true });
  const srv = readFileSync(join(stage, 'src', 'server.ts'), 'utf8');
  const olderServer = srv
    .replace("    if (req.method === 'GET' && url.pathname === '/drained') return void res.writeHead(drained() ? 200 : 503).end();\n", '')
    .replace(/^process\.on\('SIGUSR2',[^\n]*\);\n/m, '')
    .replace(', draining: updating()', '');
  assert.notEqual(olderServer, srv);
  assert.ok(!olderServer.includes("url.pathname === '/drained'") && !olderServer.includes("process.on('SIGUSR2'"));
  writeFileSync(join(stage, 'src', 'server.ts'), olderServer);

  const upd = readFileSync(join(stage, 'scripts', 'update.ts'), 'utf8');
  const olderUpdater = upd.replace(/const urgent = [\s\S]*?else await drain\(\);\n/, '');
  assert.notEqual(olderUpdater, upd);
  writeFileSync(join(stage, 'scripts', 'update.ts'), olderUpdater);

  git(stage, 'add', '-A');
  git(stage, 'commit', '-q', '-m', 'v0.5.0');
  git(stage, 'tag', '-a', 'v0.5.0', '-m', 'v0.5.0');
  git(stage, 'push', '-q', 'origin', 'HEAD', 'refs/tags/v0.5.0');
  releases.push({ tag_name: 'v0.5.0', body: 'v0.5.0', html_url: `${hubBase}/release/v0.5.0` });

  // Keep a standalone copy of v0.5.0 too, and clone `work` checked out on v0.5.0 as a host's checkout is.
  git(tmp, 'clone', '-q', remote, oldApp);
  git(oldApp, 'checkout', '-q', '--detach', 'v0.5.0');
  git(tmp, 'clone', '-q', remote, work);
  git(work, 'checkout', '-q', '--detach', 'v0.5.0');
  for (const d of [oldApp, work]) {
    symlinkSync(join(app, 'node_modules'), join(d, 'node_modules'));
    mkdirSync(join(d, '.agent'), { recursive: true });
    symlinkSync(join(app, '.agent', imageId), join(d, '.agent', imageId));
  }

  await startServer(work);
  cookie = (await entra.signIn(base, ADMIN)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
});

after(async () => {
  await stopServer();
  await new Promise(ok => hub.close(ok));
  entra.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function makeSeries(ws: string, name: string, hold = false) {
  let reached = false, go!: () => void;
  const gate = new Promise<void>(ok => (go = ok));
  scripts.push({ bash: hold ? [async () => { reached = true; await gate; return 'echo ok'; }] : [], report: 'Done.' });
  const { id: series } = await (await call('POST', '/api/series', { workspace: ws, name, logins: [], autonomous: true })).json();
  const { id } = await (await call('POST', `/api/series/${series}`, { label: '2026-11' })).json();
  if (hold) await until(`${name} mid-turn`, () => reached);
  else await doneRuns(id, 1);
  return { id: id as string, go };
}

test('an older checkout updates to the new server without draining, and an older updater stops the new server cleanly too', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'Updates' })).json();
  assert.equal((await fetch(`${base}/drained`)).status, 401, 'v0.5.0 knows no /drained');
  const busy = await makeSeries(ws, 'FromOld', true);
  scripts.push({ bash: [], report: 'Woken on v0.5.1.' });
  publish('v0.5.1');
  // `work` is at v0.5.0, so `work/scripts/update.ts` is the older updater.
  const first = await spawnUpdater(work).done;
  busy.go();
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /v0\.5\.0 -> v0\.5\.1[\s\S]*on v0\.5\.1/);
  assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.1');
  assert.equal((await fetch(`${base}/drained`)).status, 503, 'the new server answers /drained');
  assert.deepEqual((await doneRuns(busy.id, 2)).filter(e => e.op === 'done').map(e => e.aborted), [true, false]);

  // Now the new server (v0.5.1) is running; run the older updater against it (as when an older script drives a stop/start).
  publish('v0.5.2');
  git(oldApp, 'checkout', '-q', '--detach', 'v0.5.0');
  const probesBefore = drainedProbes;
  const second = await spawnUpdater(oldApp).done;
  assert.equal(second.code, 0, second.out);
  assert.equal(drainedProbes, probesBefore, 'the older updater never called /drained');
  git(work, 'fetch', '-q', '--tags', 'origin');
  git(work, 'checkout', '-q', '--detach', 'v0.5.2');
  await stopServer();
  await startServer(work);
});

test('the new updater against an older server that knows no drain does not send SIGUSR2, which would kill it, and stops it cleanly', async () => {
  // Run the older v0.5.0 server while `work` has the new updater at v0.5.2.
  await stopServer();
  git(oldApp, 'checkout', '-q', '--detach', 'v0.5.0');
  await startServer(oldApp);
  assert.equal((await fetch(`${base}/drained`)).status, 401);
  exits.length = 0;
  publish('v0.5.3');
  const res = await spawnUpdater(work).done;
  assert.equal(res.code, 0, res.out);
  assert.equal(exits[0]?.signal === 'SIGUSR2', false, 'never killed with SIGUSR2');
  assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.3');
  assert.equal((await fetch(`${base}/drained`)).status, 503);
});

test('a pre-stage failure before the stop never signals a drain, leaving the server running and undrained', async () => {
  publish('v0.5.4', { extraAgentFile: 'unpublished-image\n' });
  const probesBefore = drainedProbes;
  const res = await spawnUpdater(work).done;
  assert.notEqual(res.code, 0);
  assert.equal(drainedProbes, probesBefore, 'failed before drain() was reached');
  assert.equal((await (await call('GET', '/me')).json()).draining, null);
  assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.3');
  releases.pop();
});

test('update.ts drains going runs so they finish un-cut before the stop, and cuts what still runs past RF_DRAIN_MIN', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'Drained' })).json();
  const going = await makeSeries(ws, 'Finishes', true), waited = await makeSeries(ws, 'Waits');
  publish('v0.5.5');
  const u1 = spawnUpdater(work);
  await until('server draining', async () => (await (await call('GET', '/me')).json()).draining === 1);
  assert.equal((await call('POST', `/api/instances/${waited.id}/comment`, { text: 'After.' })).status, 200);
  await new Promise(r => setTimeout(r, 2000));
  assert.equal(entries(waited.id).filter(e => e.op === 'run').length, 1, 'held back during drain');
  going.go();
  scripts.push({ bash: [], report: 'Started after restart.' });
  const r1 = await u1.done;
  assert.equal(r1.code, 0, r1.out);
  assert.doesNotMatch(r1.out, /the runs still going are cut/);
  assert.deepEqual(entries(going.id).filter(e => e.op === 'done').map(e => e.aborted), [false], 'finished cleanly before stop');
  await doneRuns(waited.id, 2);

  // Now a run that never ends before RF_DRAIN_MIN: cut at the limit, while queued runs still wait until after the restart.
  const stuck = await makeSeries(ws, 'NeverEnds', true);
  publish('v0.5.6');
  const u2 = spawnUpdater(work, { RF_DRAIN_MIN: '0.04' });
  await until('server draining again', async () => (await (await call('GET', '/me')).json()).draining === 1);
  assert.equal((await call('POST', `/api/instances/${waited.id}/comment`, { text: 'Third.' })).status, 200);
  scripts.push({ bash: [], report: 'Stuck carried on.' }, { bash: [], report: 'Waited third.' });
  const r2 = await u2.done;
  stuck.go();
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /the runs still going are cut/);
  assert.equal(entries(waited.id).filter(e => e.op === 'done' && e.aborted).length, 0, 'queued run did not start right before stop');
  assert.deepEqual((await doneRuns(stuck.id, 2)).filter(e => e.op === 'done').map(e => e.error), ['a restart cut the run', undefined]);
  await doneRuns(waited.id, 3);
});

test('a release on the way with an Urgent: line skips the drain, and a server restart mid-drain lets the update finish', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'UrgentAndRestart' })).json();
  const urgentRun = await makeSeries(ws, 'Urgent', true);
  // v0.5.7 carries Urgent: in its notes, and v0.5.8 follows it without: moving v0.5.6 -> v0.5.8 crosses v0.5.7 so skips the drain.
  publish('v0.5.7', { body: 'Plug leak\r\n\r\nUrgent: cut going runs at once\r\n' });
  publish('v0.5.8', { body: 'Follow-up note' });
  scripts.push({ bash: [], report: 'Carried on after urgent.' });
  const probesBefore = drainedProbes, t0 = Date.now();
  const r1 = await spawnUpdater(work).done; // default RF_DRAIN_MIN is 15 minutes
  urgentRun.go();
  assert.equal(r1.code, 0, r1.out);
  assert.ok(Date.now() - t0 < 30_000, 'did not wait RF_DRAIN_MIN');
  assert.match(r1.out, /v0\.5\.7 is urgent: the runs going are cut/);
  assert.equal(drainedProbes, probesBefore, 'skipped drain() altogether');
  assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.8');
  await doneRuns(urgentRun.id, 2);

  // Mid-drain server restart: MainPID changes while update.ts polls /drained, so drain() returns and move() completes.
  const mid = await makeSeries(ws, 'MidRestart', true);
  publish('v0.5.9');
  scripts.push({ bash: [], report: 'After mid-drain restart.' }, { bash: [], report: 'After update.' });
  const u2 = spawnUpdater(work);
  await until('draining before mid-drain restart', async () => (await (await call('GET', '/me')).json()).draining === 1);
  await fetch(`${hubBase}/ctl/restart`, { method: 'POST' });
  mid.go();
  const r2 = await u2.done;
  assert.equal(r2.code, 0, r2.out);
  assert.doesNotMatch(r2.out, /the runs still going are cut/);
  assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.9');
});

test('RF_DRAIN_MIN=0 updates without probing or signalling a drain', async () => {
  publish('v0.5.10');
  const before = drainedProbes;
  const result = await spawnUpdater(work, { RF_DRAIN_MIN: '0' }).done;
  assert.equal(result.code, 0, result.out);
  assert.equal(drainedProbes, before);
});

test('a drain probe that never answers cannot keep the updater waiting past RF_DRAIN_MIN', async () => {
  publish('v0.5.11');
  const updater = spawnUpdater(work, { RF_DRAIN_MIN: '0.005', RF_TEST_HANG_DRAIN: '1' });
  let timer: NodeJS.Timeout;
  try {
    await until('a hanging drain probe after signalling', () => hangingProbes > 0);
    const result = await Promise.race([
      updater.done,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('drain probe outlived the update deadline')), 5000); }),
    ]);
    assert.equal(result.code, 0, result.out);
    assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), 'v0.5.11');
  } finally {
    clearTimeout(timer!);
    if (updater.child.exitCode === null) { updater.child.kill('SIGKILL'); await updater.done; }
    await stopServer();
    await startServer(work);
  }
});

test('a MainPID read failing after repeated drain signals leaves only a bounded lease and loses no waiting act', async () => {
  scripts.length = 0;
  await stopServer();
  await startServer(work, { RF_DRAIN_MIN: '0.05' });
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'FailedPoll' })).json();
  const busy = await makeSeries(ws, 'Held', true), waited = await makeSeries(ws, 'Waited');
  publish('v0.5.12');
  pidProbes = 0;
  failPidAt = 5;
  try {
    const updater = spawnUpdater(work, { RF_DRAIN_MIN: '0.2' });
    await until('draining before failed poll', async () => (await (await call('GET', '/me')).json()).draining === 1);
    await call('POST', `/api/instances/${waited.id}/comment`, { text: 'Queued before the updater failed.' });
    const result = await updater.done;
    assert.equal(result.code, 1, result.out);
    assert.equal((await (await call('GET', '/me')).json()).draining, 1, 'the last signal still holds its server-side lease');
    assert.equal(entries(waited.id).filter(e => e.op === 'run').length, 1, 'the act waited while the last signal held the lease');
    await until('drain lapsing after updater exit', async () => (await (await call('GET', '/me')).json()).draining === null);
    await doneRuns(waited.id, 2);
  } finally {
    failPidAt = 0;
    busy.go();
    await doneRuns(busy.id, 1);
    await stopServer();
    await startServer(work);
  }
});

test('a failed target start rolls back, ending the old process drain and recovering its queued acts', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'RollbackDrain' })).json();
  const busy = await makeSeries(ws, 'Held', true), waited = await makeSeries(ws, 'Waited');
  const current = git(work, 'describe', '--tags', '--exact-match', 'HEAD');
  publish('v0.5.13');
  failStarts = 1;
  const updater = spawnUpdater(work);
  try {
    await until('draining before failed start', async () => (await (await call('GET', '/me')).json()).draining === 1);
    await call('POST', `/api/instances/${waited.id}/comment`, { text: 'After rollback.' });
    busy.go();
    const result = await updater.done;
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, new RegExp(`back on ${current}`));
    assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), current);
    assert.equal((await (await call('GET', '/me')).json()).draining, null);
    await doneRuns(waited.id, 2);
  } finally { failStarts = 0; busy.go(); }
});

test('MainPID=0 skips all drain probes and signals', async () => {
  publish('v0.5.14');
  zeroPid = true;
  const before = drainedProbes;
  try {
    const result = await spawnUpdater(work).done;
    assert.equal(result.code, 0, result.out);
    assert.equal(drainedProbes, before);
  } finally { zeroPid = false; }
});

test('SIGUSR2 during startup, before recover, is handled and can lapse before the server listens', async () => {
  await stopServer();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  startup = () => { entered.resolve(); return release.promise; };
  const starting = startServer(work, { RF_BROWSER_URL: hubBase, RF_DRAIN_MIN: '0.001' });
  try {
    await entered.promise;
    assert.equal(proc!.kill('SIGUSR2'), true);
    await new Promise(ok => setTimeout(ok, 200));
    assert.equal(proc!.exitCode, null, 'SIGUSR2 before recover did not kill Node');
    release.resolve();
    await starting;
    assert.equal((await (await call('GET', '/me')).json()).draining, null);
    const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'AfterEarlyDrain' })).json();
    await makeSeries(ws, 'Working');
  } finally {
    release.resolve();
    await starting;
    startup = undefined;
    await stopServer();
    await startServer(work);
  }
});

for (const tag of ['v0.5.1', 'v0.6.0', 'v1.0.0']) for (const mode of ['slow', 'hanging', 'rejected', 'instant', 'healthy']) test(`${tag} post-start health window bounds ${mode} probes`, () => {
  const healthHome = mkdtempSync(join(tmp, 'health-'));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    let elapsed = 0, probes = 0, aborted = 0;
    const commands = [], starts = [], mode = ${JSON.stringify(mode)};
    const exists = fs.existsSync, readdir = fs.readdirSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async ms => { elapsed += ms; };
    Date.now = () => 1800000000000 + elapsed;
    const timeout = AbortSignal.timeout.bind(AbortSignal), budgets = new WeakMap();
    AbortSignal.timeout = ms => {
      const signal = timeout(1);
      budgets.set(signal, ms);
      return signal;
    };
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/releases')) return Response.json([{ tag_name: ${JSON.stringify(tag)}, body: 'Urgent: test', html_url: 'mock' }]);
      if (String(url).includes('/check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (String(url) !== 'http://health.test/') throw Error('unexpected network target: ' + url);
      probes++;
      starts.push(elapsed);
      if (mode === 'healthy') return new Response('ok');
      const signal = options?.signal, remaining = budgets.get(signal) ?? Infinity, duration = mode === 'slow' ? 6100 : 6000;
      if (mode === 'hanging' || (mode !== 'instant' && remaining < duration)) {
        return new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(Error('health probe never cancelled')), 10_000);
          const cancel = () => {
            clearTimeout(keepAlive);
            elapsed += remaining;
            aborted++;
            reject(signal.reason);
          };
          if (signal?.aborted) cancel();
          else signal?.addEventListener('abort', cancel, { once: true });
        });
      }
      if (mode !== 'instant') elapsed += duration;
      if (mode === 'rejected') throw TypeError('connection reset');
      return new Response('', { status: 503 });
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('HEALTH_RESULT ' + JSON.stringify({ elapsed, probes, aborted, starts, commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: healthHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, mode === 'healthy' ? 0 : 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout.match(/HEALTH_RESULT (.*)/)![1]);
  assert.equal(report.elapsed, mode === 'healthy' ? 2000 : 300_000, result.stdout);
  assert.ok(report.starts.every((at: number) => at < 300_000), 'no health request starts at or after the deadline');
  if (mode === 'healthy') {
    assert.equal(report.probes, 1);
    assert.equal(existsSync(join(healthHome, '.local', 'state', 'rollforward-update.json')), false);
  } else {
    assert.ok(result.stdout.includes(`back on v0.5.0; ${tag} won't be tried again`), result.stdout);
    assert.deepEqual(JSON.parse(readFileSync(join(healthHome, '.local', 'state', 'rollforward-update.json'), 'utf8')).bad, [tag]);
    assert.deepEqual(report.commands.filter((c: string[]) => c[0] === 'git' && c[1] === 'checkout').map((c: string[]) => c.at(-1)), [tag, 'v0.5.0']);
  }
  if (mode === 'hanging') assert.equal(report.aborted, 1);
});

for (const tag of ['v0.6.0', 'v0.7.0', 'v1.0.0']) test(`a Manual ${tag} prerelease stops automatic updates`, async () => {
  const current = git(work, 'describe', '--tags', '--exact-match', 'HEAD'), pid = proc!.pid, probes = drainedProbes;
  publish(tag, { body: 'Manual: convert data first', prerelease: true });
  try {
    const result = await spawnUpdater(work).done;
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /needs a person first:/);
    assert.equal(git(work, 'describe', '--tags', '--exact-match', 'HEAD'), current);
    assert.equal(proc!.pid, pid, 'neither stop nor target/rollback start ran');
    assert.equal(drainedProbes, probes);
  } finally { releases.pop(); }
});

test('fractional millisecond drain budgets still use valid HTTP timeout delays', async () => {
  publish('v0.5.15');
  git(work, 'fetch', '-q', '--tags', 'origin');
  git(work, 'checkout', '-q', '--detach', 'v0.5.15');
  publish('v0.5.16');
  const result = await spawnUpdater(work, { RF_DRAIN_MIN: '0.000123' }).done;
  assert.equal(result.code, 0, result.out);
});

for (const withLinkHeader of [true, false]) test(`B-31: paginates /releases past 100 newer releases (${withLinkHeader ? 'Link header' : 'full page fallback'}) and stops before a Manual prerelease on page 2`, () => {
  const pageHome = mkdtempSync(join(tmp, 'b31-page-'));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [], pagesRequested = [];
    const exists = fs.existsSync, readdir = fs.readdirSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async () => {};
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      tag_name: 'v0.6.' + (100 - i),
      body: 'Urgent: newer release',
      prerelease: false,
      html_url: 'mock://v0.6.' + (100 - i),
    }));
    const page2 = [
      { tag_name: 'v0.6.0', body: 'Manual: migration required', prerelease: true, html_url: 'mock://v0.6.0' },
      { tag_name: 'v0.5.9', body: 'Urgent: last safe release before barrier', prerelease: false, html_url: 'mock://v0.5.9' },
      { tag_name: 'v0.5.0', body: 'current', prerelease: false, html_url: 'mock://v0.5.0' },
    ];
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) {
        const page = Number(new URL(s).searchParams.get('page') ?? '1');
        pagesRequested.push(page);
        if (page === 1) {
          const headers = ${withLinkHeader ? `{ link: '<https://api.github.com/repos/spoj/rollforward/releases?per_page=100&page=2>; rel="next"' }` : `{}`};
          return Response.json(page1, { headers });
        }
        if (page === 2) return Response.json(page2);
        return Response.json([]);
      }
      if (s.includes('/check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (s === 'http://health.test/') return new Response('ok');
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('B31_RESULT ' + JSON.stringify({ pagesRequested, commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: pageHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /v0\.6\.0 needs a person first: mock:\/\/v0\.6\.0/);
  const report = JSON.parse(result.stdout.match(/B31_RESULT (.*)/)![1]);
  assert.deepEqual(report.pagesRequested, [1, 2]);
  assert.deepEqual(report.commands.filter((c: string[]) => c[0] === 'git' && c[1] === 'checkout').map((c: string[]) => c.at(-1)), ['v0.5.9']);
});

test('B-31: refuses to auto-update if /releases pagination fails before reaching current', () => {
  const failHome = mkdtempSync(join(tmp, 'b31-fail-'));
  const hook = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [];
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'describe') return 'v0.5.0';
      throw Error('unexpected command: ' + cmd + ' ' + args.join(' '));
    };
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      tag_name: 'v0.6.' + (100 - i),
      body: 'Urgent: newer release',
      prerelease: false,
      html_url: 'mock://v0.6.' + (100 - i),
    }));
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) {
        const page = Number(new URL(s).searchParams.get('page') ?? '1');
        if (page === 1) {
          return Response.json(page1, {
            headers: { link: '<https://api.github.com/repos/spoj/rollforward/releases?per_page=100&page=2>; rel="next"' },
          });
        }
        return new Response('rate limited', { status: 500 });
      }
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('B31_FAIL ' + JSON.stringify({ commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: failHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, 'must fail closed on page 2 error');
  assert.match(result.stderr, /GitHub answered 500 for \/releases\?per_page=100&page=2/);
  const report = JSON.parse(result.stdout.match(/B31_FAIL (.*)/)![1]);
  assert.deepEqual(report.commands.filter((c: string[]) => c[0] === 'systemctl' || (c[0] === 'git' && c[1] === 'checkout')), []);
});

test('B-48: updater exits cleanly when lock is held and recovers after holder crash without wedging', async () => {
  const lockHome = mkdtempSync(join(tmp, 'b48-lock-'));
  const stateDir = join(lockHome, '.local', 'state');
  const lockPath = join(stateDir, 'rollforward-update.lock');
  mkdirSync(stateDir, { recursive: true });

  // Hold the exclusive flock in an independent Node process (mirroring scripts/update.ts) and signal once acquired.
  const holderScript = `
    import { openSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const fd = openSync(${JSON.stringify(lockPath)}, 'a', 0o600);
    const r = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (r.status !== 0) process.exit(2);
    process.stdout.write('LOCKED\\n');
    setInterval(() => {}, 10_000);
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((ok, fail) => {
      holder.stdout!.on('data', d => String(d).includes('LOCKED') && ok());
      holder.once('exit', code => fail(new Error(`lock holder exited early (${code})`)));
    });

    const hook = `
      import cp from 'node:child_process';
      import fs from 'node:fs';
      import timers from 'node:timers/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const commands = [];
      const exists = fs.existsSync, readdir = fs.readdirSync;
      fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
      fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
      cp.execFileSync = (cmd, args) => {
        commands.push([cmd, ...args]);
        if (cmd === 'systemctl') return '';
        if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
        if (args[0] === 'describe') return 'v0.5.0';
        if (args[0] === 'ls-tree') return 'agent/Containerfile';
        if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
        if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
        throw Error('unexpected git command: ' + args);
      };
      timers.setTimeout = async () => {};
      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.includes('/releases')) return Response.json([{ tag_name: 'v0.5.1', body: 'Urgent: ok', html_url: 'mock' }]);
        if (s.includes('/check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
        if (s === 'http://health.test/') return new Response('ok');
        throw Error('unexpected fetch: ' + s);
      };
      syncBuiltinESMExports();
      process.on('exit', () => console.log('B48_RESULT ' + JSON.stringify({ commands })));
    `;

    // While holder is alive, updater must exit 0 immediately without running git/systemctl/fetch.
    const blocked = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
      cwd: app, env: { ...process.env, HOME: lockHome }, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(blocked.error);
    assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
    assert.match(blocked.stdout, /another update is already running/);
    assert.deepEqual(JSON.parse(blocked.stdout.match(/B48_RESULT (.*)/)![1]).commands, []);

    // Crash the holder with SIGKILL (lockfile remains on disk): next updater must NOT wedge.
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    assert.equal(existsSync(lockPath), true, 'lockfile still exists after crash');

    const recovered = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
      cwd: app, env: { ...process.env, HOME: lockHome }, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(recovered.error);
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.match(recovered.stdout, /on v0\.5\.1/);
    const report = JSON.parse(recovered.stdout.match(/B48_RESULT (.*)/)![1]);
    assert.deepEqual(report.commands.filter((c: string[]) => c[0] === 'git' && c[1] === 'checkout').map((c: string[]) => c.at(-1)), ['v0.5.1']);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) { holder.kill('SIGKILL'); await once(holder, 'exit'); }
  }
});

test('A2-16: bad-release bookkeeping write failure (ENOSPC) still rolls back and restarts service', () => {
  const diskFullHome = mkdtempSync(join(tmp, 'a216-enospc-'));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [];
    const exists = fs.existsSync, writeFile = fs.writeFileSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.writeFileSync = (p, ...args) => {
      if (String(p).endsWith('rollforward-update.json')) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return writeFile(p, ...args);
    };
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (args[0] === 'checkout' && args.at(-1) === 'v0.5.1') throw Error('ENOSPC during checkout');
      if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async () => {};
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) return Response.json([{ tag_name: 'v0.5.1', body: 'Urgent: ok', html_url: 'mock' }]);
      if (s.includes('/check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('A216_RESULT ' + JSON.stringify({ commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: diskFullHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, 'update exits non-zero after failed target + rollback');
  assert.match(result.stdout, /recording bad release v0\.5\.1 failed: ENOSPC/);
  assert.match(result.stdout, /back on v0\.5\.0/);
  const report = JSON.parse(result.stdout.match(/A216_RESULT (.*)/)![1]);
  assert.deepEqual(
    report.commands.filter((c: string[]) => c[0] === 'git' && c[1] === 'checkout').map((c: string[]) => c.at(-1)),
    ['v0.5.1', 'v0.5.0'],
    'rolled back checkout to v0.5.0 despite bookkeeping write failure',
  );
  assert.ok(
    report.commands.some((c: string[]) => c[0] === 'systemctl' && c.includes('start') && c.includes('rollforward')),
    'restarted rollforward service during rollback',
  );
});

test('T2-3: pre-deploy systemctl stop failure does not blacklist target or run rollback checkout', () => {
  const stopFailHome = mkdtempSync(join(tmp, 't23-stop-fail-'));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [];
    const exists = fs.existsSync, readdir = fs.readdirSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl' && args.includes('stop')) throw Error('transient dbus timeout');
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (['diff', 'fetch'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async () => {};
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) return Response.json([{ tag_name: 'v0.5.1', body: 'Urgent: ok', html_url: 'mock' }]);
      if (s.includes('/check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('T23_RESULT ' + JSON.stringify({ commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: stopFailHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, 'update exits non-zero when systemctl stop fails');
  assert.match(result.stdout, /v0\.5\.1 failed: transient dbus timeout/);
  assert.equal(existsSync(join(stopFailHome, '.local', 'state', 'rollforward-update.json')), false, 'must NOT blacklist untried target on pre-deploy stop failure');
  const report = JSON.parse(result.stdout.match(/T23_RESULT (.*)/)![1]);
  assert.deepEqual(
    report.commands.filter((c: string[]) => c[0] === 'git' && c[1] === 'checkout'),
    [],
    'must not touch git checkout when stop fails',
  );
  assert.ok(
    report.commands.some((c: string[]) => c[0] === 'systemctl' && c.includes('restart') && c.includes('rollforward')),
    'restarts rollforward so service is not left drained',
  );
});

test('update deploys a release whose tag check-suite passed even if an unrelated branch-push check on the same SHA failed', () => {
  const suiteHome = mkdtempSync(join(tmp, 't24-suite-dedup-'));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [];
    const exists = fs.existsSync, readdir = fs.readdirSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async () => {};
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) return Response.json([{ tag_name: 'v0.5.1', body: 'Urgent: ok', html_url: 'mock' }]);
      if (s.includes('/check-runs')) return Response.json({
        check_runs: [
          { id: 101, name: 'test', status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:28:22Z', check_suite: { id: 10 } },
          { id: 102, name: 'release', status: 'completed', conclusion: 'skipped', started_at: '2026-12-09T07:39:19Z', check_suite: { id: 10 } },
          { id: 201, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:28:32Z', check_suite: { id: 20 } },
          { id: 202, name: 'release', status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:38:20Z', check_suite: { id: 20 } },
          { id: 203, name: 'rf', status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:38:21Z', check_suite: { id: 20 } },
        ],
      });
      if (s === 'http://health.test/') return new Response('ok');
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('T24_RESULT ' + JSON.stringify({ commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: suiteHome }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout.match(/T24_RESULT (.*)/)![1]);
  assert.ok(report.commands.some((c: string[]) => c[0] === 'git' && c[1] === 'checkout' && c.includes('v0.5.1')), 'checks out v0.5.1 when release suite passed');
});

function runCheckRunsFixture(prefix: string, checkRuns: unknown[]) {
  const homeDir = mkdtempSync(join(tmp, prefix));
  const hook = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const commands = [];
    const exists = fs.existsSync, readdir = fs.readdirSync;
    fs.existsSync = p => String(p).includes('/.agent/') || exists(p);
    fs.readdirSync = (p, ...args) => String(p) === ${JSON.stringify(join(app, '.agent'))} ? [] : readdir(p, ...args);
    cp.execFileSync = (cmd, args) => {
      commands.push([cmd, ...args]);
      if (cmd === 'systemctl') return '';
      if (cmd !== 'git') throw Error('unexpected command: ' + cmd);
      if (args[0] === 'describe') return 'v0.5.0';
      if (args[0] === 'ls-tree') return 'agent/Containerfile';
      if (args[0] === 'show') return fs.readFileSync(${JSON.stringify(join(app, 'agent', 'Containerfile'))});
      if (['diff', 'fetch', 'checkout'].includes(args[0])) return '';
      throw Error('unexpected git command: ' + args);
    };
    timers.setTimeout = async () => {};
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases')) return Response.json([{ tag_name: 'v0.5.1', body: 'Urgent: ok', html_url: 'mock' }]);
      if (s.includes('/check-runs')) return Response.json({ check_runs: ${JSON.stringify(checkRuns)} });
      if (s === 'http://health.test/') return new Response('ok');
      throw Error('unexpected fetch: ' + s);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.log('CHK_RESULT ' + JSON.stringify({ commands })));
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, join(app, 'scripts', 'update.ts'), 'http://health.test/'], {
    cwd: app, env: { ...process.env, HOME: homeDir }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout.match(/CHK_RESULT (.*)/)![1]);
  const deployed = report.commands.some((c: string[]) => c[0] === 'git' && c[1] === 'checkout' && c.includes('v0.5.1'));
  return { ...result, deployed };
}

test('relevantChecks: queued check run (started_at: null) beats earlier completed/skipped run and blocks deploy', () => {
  const olderDone = { id: 101, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'skipped', started_at: '2026-12-09T07:00:00Z', check_suite: { id: 20 } };
  const newerQueued = { id: 205, name: 'test', app: { id: 15368 }, status: 'queued', conclusion: null, started_at: null, check_suite: { id: 20 } };
  const releaseOk = { id: 202, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:10:00Z', check_suite: { id: 20 } };

  for (const order of [[olderDone, newerQueued, releaseOk], [newerQueued, olderDone, releaseOk]]) {
    const r = runCheckRunsFixture('chk-queued-id-', order);
    assert.equal(r.deployed, false, 'queued re-run with higher numeric id must block deploy');
    assert.match(r.stdout, /v0\.5\.1 waits for its checks to pass/);
  }

  // Fallback without numeric ids: queued (started_at: null, status !== 'completed') must still not lose to completed.
  const noIdDone = { name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:00:00Z', check_suite: { id: 20 } };
  const noIdQueued = { name: 'test', app: { id: 15368 }, status: 'queued', conclusion: null, started_at: null, check_suite: { id: 20 } };
  for (const order of [[noIdDone, noIdQueued, releaseOk], [noIdQueued, noIdDone, releaseOk]]) {
    const r = runCheckRunsFixture('chk-queued-noid-', order);
    assert.equal(r.deployed, false, 'queued check run without id must still block deploy');
    assert.match(r.stdout, /v0\.5\.1 waits for its checks to pass/);
  }
});

test('relevantChecks: newer failing or in-progress release suite beats older passing release suite and blocks deploy', () => {
  const oldPass = [
    { id: 101, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:00:00Z', check_suite: { id: 20 } },
    { id: 102, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:05:00Z', check_suite: { id: 20 } },
  ];
  const newerFailed = runCheckRunsFixture('chk-newer-fail-', [
    ...oldPass,
    { id: 201, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T08:00:00Z', check_suite: { id: 30 } },
    { id: 202, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T08:05:00Z', check_suite: { id: 30 } },
  ]);
  assert.equal(newerFailed.deployed, false, 'newer failing release suite must not be shadowed by older passing suite');
  assert.match(newerFailed.stdout, /v0\.5\.1 waits for its checks to pass/);

  const newerInProgress = runCheckRunsFixture('chk-newer-inprog-', [
    ...oldPass,
    { id: 201, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T08:00:00Z', check_suite: { id: 30 } },
    { id: 202, name: 'release', app: { id: 15368 }, status: 'in_progress', conclusion: null, started_at: '2026-12-09T08:05:00Z', check_suite: { id: 30 } },
  ]);
  assert.equal(newerInProgress.deployed, false, 'newer in-progress release suite must not be shadowed by older passing suite');
  assert.match(newerInProgress.stdout, /v0\.5\.1 waits for its checks to pass/);
});

test('relevantChecks: within-suite failed-then-passed job re-run deduplicates to latest and allows deploy', () => {
  const failedTest = { id: 201, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:20:00Z', check_suite: { id: 20 } };
  const passedTest = { id: 204, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:30:00Z', check_suite: { id: 20 } };
  const passedRelease = { id: 202, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:35:00Z', check_suite: { id: 20 } };

  for (const order of [[failedTest, passedTest, passedRelease], [passedTest, failedTest, passedRelease]]) {
    const r = runCheckRunsFixture('chk-rerun-dedup-', order);
    assert.equal(r.deployed, true, 'within-suite passed re-run should allow deploy regardless of array order');
  }
});

test('relevantChecks: failing check from a different GitHub App is retained and blocks deploy', () => {
  const releaseSuitePass = [
    { id: 101, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:00:00Z', check_suite: { id: 10 } },
    { id: 102, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'skipped', started_at: '2026-12-09T07:01:00Z', check_suite: { id: 10 } },
    { id: 201, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:10:00Z', check_suite: { id: 20 } },
    { id: 202, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:15:00Z', check_suite: { id: 20 } },
  ];
  const otherAppFail = runCheckRunsFixture('chk-other-app-fail-', [
    ...releaseSuitePass,
    { id: 301, name: 'security-scan', app: { id: 99999 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:12:00Z', check_suite: { id: 15 } },
  ]);
  assert.equal(otherAppFail.deployed, false, 'failing check from a different GitHub App must not be dropped');
  assert.match(otherAppFail.stdout, /v0\.5\.1 waits for its checks to pass/);

  const otherAppPass = runCheckRunsFixture('chk-other-app-pass-', [
    ...releaseSuitePass,
    { id: 301, name: 'security-scan', app: { id: 99999 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:12:00Z', check_suite: { id: 15 } },
  ]);
  assert.equal(otherAppPass.deployed, true, 'when other GitHub App passes and latest release suite passes, deploy succeeds');
});

test('relevantChecks: non-numeric check_suite.id never produces NaN and fails closed on failing checks', () => {
  const badSuiteReleaseAndFail = runCheckRunsFixture('chk-nan-release-', [
    { id: 101, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:00:00Z', check_suite: { id: 'not-a-number' } },
    { id: 102, name: 'test', app: { id: 15368 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:01:00Z', check_suite: { id: 'not-a-number' } },
  ]);
  assert.equal(badSuiteReleaseAndFail.deployed, false);
  assert.match(badSuiteReleaseAndFail.stdout, /v0\.5\.1 waits for its checks to pass/);

  const validReleasePlusBadSuiteFail = runCheckRunsFixture('chk-nan-retained-', [
    { id: 201, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:10:00Z', check_suite: { id: 20 } },
    { id: 202, name: 'external', app: { id: 15368 }, status: 'completed', conclusion: 'failure', started_at: '2026-12-09T07:11:00Z', check_suite: { id: 'abc' } },
  ]);
  assert.equal(validReleasePlusBadSuiteFail.deployed, false, 'failing check with non-numeric check_suite.id must be retained');

  const validReleasePlusBadSuitePass = runCheckRunsFixture('chk-nan-pass-', [
    { id: 201, name: 'release', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:10:00Z', check_suite: { id: 20 } },
    { id: 202, name: 'external', app: { id: 15368 }, status: 'completed', conclusion: 'success', started_at: '2026-12-09T07:11:00Z', check_suite: { id: '' } },
  ]);
  assert.equal(validReleasePlusBadSuitePass.deployed, true, 'passing check with empty/non-numeric check_suite.id allows deploy');
});
