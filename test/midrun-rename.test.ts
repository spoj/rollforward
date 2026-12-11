import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { idp } from './idp.ts';
import { writeFixtureTree } from './owner-fixture.ts';

type Script = { bash: (string | (() => string | Promise<string>))[]; report: string; prompt?: string; saw: string[] };
const scripts: Script[] = [], byPrompt = new Map<string, Script>();
const app = join(import.meta.dirname, '..'), tmp = mkdtempSync(join(tmpdir(), 'rf-midrun-rename-')), root = join(tmp, 'data');
const ADMIN = 'admin@demo.test', BOB = 'bob@demo.test';

function instDir(id: string): string {
  for (const sid of readdirSync(join(root, 'series'))) {
    const metaPath = join(root, 'series', sid, 'events', id, 'meta.json');
    if (!existsSync(metaPath)) continue;
    const delDir = join(root, 'series', sid, 'deleted', id);
    if (existsSync(delDir)) return delDir;
    const { label } = JSON.parse(readFileSync(metaPath, 'utf8'));
    return join(root, 'series', sid, 'content', label);
  }
  throw new Error(`no instance ${id}`);
}

const text = (c: unknown): string => typeof c === 'string' ? c : (c as { type: string; text?: string; content?: unknown }[]).map(b => b.text ?? (b.content === undefined ? '' : text(b.content))).join('');
const isResult = (m: { role: string; content: unknown }) => Array.isArray(m.content) && m.content.some((b: { type: string }) => b.type === 'tool_result');

async function answer(req: IncomingMessage, res: ServerResponse) {
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
  const msgs: { role: string; content: unknown }[] = body.messages;
  // Record tool results for every user-prompt segment (including one immediately followed by a steer message).
  const promptIdxs = msgs.flatMap((m, i) => (m.role === 'user' && !isResult(m) ? [i] : []));
  for (let p = 0; p < promptIdxs.length; p++) {
    const start = promptIdxs[p], end = promptIdxs[p + 1] ?? msgs.length;
    const k = text(msgs[start].content);
    if (!byPrompt.has(k)) {
      const next = scripts.shift();
      assert.ok(next, `unexpected prompt with no script queued: ${k}`);
      byPrompt.set(k, Object.assign(next, { prompt: k }));
    }
    const segResults = msgs.slice(start + 1, end).filter(isResult).flatMap(m => (m.content as { type: string; content: unknown }[]).filter(b => b.type === 'tool_result'));
    byPrompt.get(k)!.saw = segResults.map(r => text(r.content));
  }
  const at = promptIdxs.at(-1)!, key = text(msgs[at].content);
  const s = byPrompt.get(key)!, results = s.saw;
  const step = s.bash[results.length], bash = body.tools.find((t: { name: string }) => /bash/i.test(t.name)).name;
  const block = step === undefined ? { type: 'text', text: s.report } : { type: 'tool_use', id: `toolu_${Date.now()}_${results.length}`, name: bash, input: { command: typeof step === 'string' ? step : await step() } };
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

let model: ReturnType<typeof createServer>, proc: ChildProcess, base = '', admin = '', bob = '';
const entra = await idp();
const call = (method: string, path: string, body?: unknown, cookie = admin) =>
  fetch(base + path, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const login = async (email: string) => (await entra.signIn(base, email)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];

async function runs(id: string, n: number) {
  let log: { op: string; [k: string]: unknown }[] = [];
  for (let i = 0; i < 300 && log.filter(e => e.op === 'done').length < n; i++) {
    await new Promise(ok => setTimeout(ok, 200));
    ({ log } = await (await call('GET', `/api/instances/${id}`)).json());
  }
  assert.ok(log.filter(e => e.op === 'done').length >= n, `run ${n} never finished: ${JSON.stringify(log)}`);
  return log;
}

const until = async (what: string, done: () => boolean | Promise<boolean>) => {
  for (let i = 0; !await done(); i++) {
    assert.ok(i < 300, `${what} never happened`);
    await new Promise(ok => setTimeout(ok, 200));
  }
};

before(async () => {
  model = createServer((req, res) => (req.method === 'POST' && /\/messages$/.test(new URL(req.url!, 'http://x').pathname) ? answer(req, res) : res.writeHead(404).end('{}')));
  await new Promise<void>(ok => model.listen(0, '127.0.0.1', ok));
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(probe.address() as { port: number }).port}`;
  await new Promise(ok => probe.close(ok));
  mkdirSync(join(tmp, 'home'));
  mkdirSync(join(root, '.rf'), { recursive: true });
  writeFixtureTree(root, { workspaces: {}, series: {} });
  const upstream = `import { upstreams } from ${JSON.stringify(pathToFileURL(join(app, 'src', 'connections.ts')).href)}; upstreams['openrouter.ai'] = 'http://127.0.0.1:${(model.address() as { port: number }).port}';`;
  proc = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(upstream)}`, join(app, 'src', 'server.ts'), root, new URL(base).port], {
    env: {
      ...process.env, HOME: join(tmp, 'home'), RF_SCRATCH: join(tmp, 'scratch'), OPENROUTER_API_KEY: 'stand-in-key',
      RF_WAKE_TICK_MS: '300', RF_MIN_FREE_GB: '0', ...entra.env(base), RF_ADMINS: ADMIN,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok(null));
    proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
  });
  [admin, bob] = [await login(ADMIN), await login(BOB)];
});

after(async () => {
  if (proc.exitCode === null) {
    proc.kill();
    await once(proc, 'exit');
  }
  model.close();
  entra.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('real bwrap sandbox: agent invokes rf rename mid-run, keeps writing working/ and commenting, commits cleanly, and next run uses new label', async () => {
  scripts.length = 0;
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'MidRun' })).json();
  const { id: series } = await (await call('POST', '/api/series', { workspace: ws, name: 'Daily', logins: [], autonomous: true })).json();
  // Create and close a prior period so we also verify sibling traversal (rg ..) before and after rename.
  const { id: prev } = await (await call('POST', `/api/series/${series}`, { label: '2026-12-09', quiet: true })).json();
  writeFileSync(join(instDir(prev), 'working', 'process.md'), '- Prior needle rule.\n');
  assert.equal((await call('POST', `/api/instances/${prev}/close`, { quiet: true })).status, 200);

  const run1: Script = {
    bash: [
      'printf "before\\n" > working/before.txt && pwd && rg -n needle ..',
      'rf rename "2026-12-10" 2>&1',
      'pwd; cat instance.json; printf "after\\n" > working/after.txt; printf "env\\n" > "$RF_WORKING/via-env.txt"; printf -- "- Added after rename.\\n" > working/process.md; rg -n needle ..; rf comment . "Done after rename." 2>&1',
    ],
    report: 'Renamed and finished.',
    saw: [],
  };
  const run2: Script = {
    bash: ['pwd; cat working/before.txt; cat working/after.txt; cat working/via-env.txt; cat names.tsv'],
    report: 'Verified on next run.',
    saw: [],
  };
  scripts.push(run1, run2);

  const { id } = await (await call('POST', `/api/series/${series}`, { label: 'Draft-1210' })).json();
  const log = await runs(id, 1);

  // Agent saw consistent sandbox path before and after rename, updated instance.json, and sibling rg still worked.
  assert.match(run1.saw[0], /\/work\/MidRun\/Daily\/Draft-1210/);
  assert.match(run1.saw[0], /2026-12-09\/working\/process\.md:1:- Prior needle rule\./);
  assert.equal(run1.saw[1].trim(), 'renamed to 2026-12-10');
  assert.match(run1.saw[2], /^\/work\/MidRun\/Daily\/Draft-1210\n/);
  assert.match(run1.saw[2], /"label":"2026-12-10"/);
  assert.match(run1.saw[2], /2026-12-09\/working\/process\.md:1:- Prior needle rule\./);
  assert.match(run1.saw[2], /said c\d+\s*$/);

  // Host directory moved from Draft-1210 to 2026-12-10; instance.json and log record agent rename with run number.
  assert.equal(existsSync(join(root, 'series', series, 'content', 'Draft-1210')), false, 'old host folder gone');
  const dir = instDir(id);
  assert.equal(dir, join(root, 'series', series, 'content', '2026-12-10'));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'instance.json'), 'utf8')), { id, label: '2026-12-10', series });
  const renEntry = log.find(e => e.op === 'rename');
  assert.ok(renEntry, 'rename entry recorded in log');
  assert.equal(renEntry.by, 'agent');
  assert.equal(renEntry.from, 'Draft-1210');
  assert.equal(renEntry.run, 1);
  assert.equal(log.filter(e => e.op === 'done').length, 1, 'agent own rename did not self-steer or trigger extra run');

  // Final git commit in the renamed folder holds files written both before and after rename plus session transcript.
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const headSubject = () => { try { return execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  await until("run 1's commit", () => headSubject() === 'Run 1\n');
  assert.equal(git('show', 'HEAD:working/before.txt'), 'before\n');
  assert.equal(git('show', 'HEAD:working/after.txt'), 'after\n');
  assert.equal(git('show', 'HEAD:working/via-env.txt'), 'env\n');
  assert.equal(git('show', 'HEAD:working/process.md'), '- Added after rename.\n');
  assert.equal(JSON.parse(git('show', 'HEAD:instance.json')).label, '2026-12-10');
  assert.ok(readdirSync(join(dir, 'session')).some(f => f.endsWith('.jsonl')), 'Pi session transcript persisted under renamed folder');

  // Next run starts under the new label path.
  assert.equal((await call('POST', `/api/instances/${id}/comment`, { text: 'Check next run.' })).status, 200);
  await runs(id, 2);
  assert.match(run2.prompt!, /^Instance 2026-12-10, run 2\./);
  assert.match(run2.saw[0], /^\/work\/MidRun\/Daily\/2026-12-10\nbefore\nafter\nenv\n/);
  assert.ok(run2.saw[0].includes(`${id}\t/work/MidRun/Daily/2026-12-10`));
});

test('user mid-run rename succeeds, steers active run cleanly, commits to new folder, and idle rename does not start a run', async () => {
  scripts.length = 0;
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'UserMidRun' })).json();
  const { id: series } = await (await call('POST', '/api/series', { workspace: ws, name: 'Weekly', logins: [], autonomous: true })).json();
  let instId = '';
  const renameMidRun = async () => {
    const r = await call('POST', `/api/instances/${instId}/rename?as=${encodeURIComponent('2026-12-11')}`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, label: '2026-12-11' });
    return 'printf "step1\\n" > working/step1.txt; pwd';
  };
  const run1: Script = { bash: [renameMidRun], report: 'Before steer.', saw: [] };
  const steered: Script = {
    bash: ['printf "post-steer\\n" > working/post-steer.txt && rf comment . "Noted rename." 2>&1'],
    report: 'Handled user rename.',
    saw: [],
  };
  scripts.push(run1, steered);

  ({ id: instId } = await (await call('POST', `/api/series/${series}`, { label: 'Temp-Week' })).json());
  const log = await runs(instId, 1);

  assert.equal(run1.saw[0].trim(), '/work/UserMidRun/Weekly/Temp-Week');
  assert.match(steered.prompt!, /^Instance 2026-12-11, run 1\..*"by":"admin@demo\.test","op":"rename","from":"Temp-Week"/s);
  assert.match(steered.saw[0], /^said c\d+\s*$/);
  const renEntry = log.find(e => e.op === 'rename');
  assert.equal(renEntry?.by, ADMIN);
  assert.equal(renEntry?.from, 'Temp-Week');

  const dir = instDir(instId);
  assert.equal(dir, join(root, 'series', series, 'content', '2026-12-11'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const headSubject = () => { try { return execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  await until("user mid-run commit", () => headSubject() === 'Run 1\n');
  assert.equal(git('show', 'HEAD:working/step1.txt'), 'step1\n');
  assert.equal(git('show', 'HEAD:working/post-steer.txt'), 'post-steer\n');

  // Idle rename succeeds and does NOT start a spurious run.
  const idleRen = await call('POST', `/api/instances/${instId}/rename?as=${encodeURIComponent('2026-12-11 Final')}`);
  assert.equal(idleRen.status, 200);
  assert.deepEqual(await idleRen.json(), { ok: true, label: '2026-12-11 Final' });
  await new Promise(ok => setTimeout(ok, 2200));
  const afterIdle = await (await call('GET', `/api/instances/${instId}`)).json();
  assert.equal(afterIdle.run, null);
  assert.equal(afterIdle.queued, false);
  assert.equal(afterIdle.log.filter((e: { op: string }) => e.op === 'run').length, 1, 'idle rename must not start a run');
});

test('single-instance task mid-run rf rename updates both instance label and series name, and later root comment preserves it', async () => {
  scripts.length = 0;
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'Tasks' })).json();
  const { id: sid, instance: instId } = await (await call('POST', '/api/series', { workspace: ws, single: true, logins: [], autonomous: true })).json();

  const run1: Script = {
    bash: [
      'rf rename "1209 SCS1" 2>&1',
      'printf "task output\\n" > working/summary.txt && rf comment . "Renamed task." 2>&1',
    ],
    report: 'Task named and done.',
    saw: [],
  };
  const run2: Script = { bash: ['pwd'], report: 'Still 1209 SCS1.', saw: [] };
  scripts.push(run1, run2);

  // Upload kicks off Run 1 while task is still Untitled.
  const up = await fetch(`${base}/api/instances/${instId}/upload?name=input.txt&pane=in`, { method: 'POST', headers: { cookie: admin }, body: 'data' });
  assert.equal(up.status, 200);
  await runs(instId, 1);

  assert.equal(run1.saw[0].trim(), 'renamed to 1209 SCS1');
  assert.match(run1.saw[1], /^said c\d+\s*$/);
  const tree = await (await call('GET', '/api')).json();
  const s = tree.find((w: { id: string }) => w.id === ws).series.find((x: { id: string }) => x.id === sid);
  assert.equal(s.name, '1209 SCS1', 'single-task series name updated');
  assert.equal(s.instances[0].label, '1209 SCS1');
  const dir = instDir(instId);
  assert.equal(dir, join(root, 'series', sid, 'content', '1209 SCS1'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const headSubject = () => { try { return execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  await until('task commit', () => headSubject() === 'Run 1\n');
  assert.equal(git('show', 'HEAD:working/summary.txt'), 'task output\n');

  // Owner's first root comment after agent rename must NOT clobber the name the agent set.
  assert.equal((await call('POST', `/api/instances/${instId}/comment`, { text: 'Please double check row 5' })).status, 200);
  await runs(instId, 2);
  assert.equal(run2.saw[0].trim(), '/work/Tasks/1209 SCS1/1209 SCS1');
});

test('security and edge cases: agent cannot rename another instance (403), closed instance (409), duplicate label (409), and former label is freed mid-run', async () => {
  scripts.length = 0;
  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'Sec' })).json();
  const { id: otherWs } = await (await call('POST', '/api/workspaces', { name: 'OtherSec' })).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, { members: [BOB] })).status, 200);
  const { id: series } = await (await call('POST', '/api/series', { workspace: ws, name: 'S', logins: [], autonomous: true })).json();
  const { id: otherSeries } = await (await call('POST', '/api/series', { workspace: otherWs, name: 'O', logins: [], autonomous: true })).json();

  const { id: closedInst } = await (await call('POST', `/api/series/${series}`, { label: 'Closed-1', quiet: true })).json();
  assert.equal((await call('POST', `/api/instances/${closedInst}/close`, { quiet: true })).status, 200);
  const { id: siblingOpen } = await (await call('POST', `/api/series/${series}`, { label: 'Sibling-Open', quiet: true })).json();
  const { id: otherWsInst } = await (await call('POST', `/api/series/${otherSeries}`, { label: 'Remote-1', quiet: true })).json();

  const run1: Script = {
    bash: [
      // Try renaming sibling open instance -> 403
      `curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $RF_TOKEN" "$RF_URL/api/instances/${siblingOpen}/rename?as=Hijacked"`,
      // Try renaming closed sibling instance -> 403
      `curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $RF_TOKEN" "$RF_URL/api/instances/${closedInst}/rename?as=Hijacked2"`,
      // Try renaming instance in another workspace -> 403
      `curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $RF_TOKEN" "$RF_URL/api/instances/${otherWsInst}/rename?as=Hijacked3"`,
      // Duplicate label collision -> 409
      'rf rename "Sibling-Open" 2>&1; echo "exit=$?"',
      // Valid rename away and back -> former label is free mid-run!
      'rf rename "Mid-A" 2>&1 && rf rename "Active-1" 2>&1 && rf rename "Mid-B" 2>&1',
    ],
    report: 'Checked guards.',
    saw: [],
  };
  scripts.push(run1);

  const { id: activeInst } = await (await call('POST', `/api/series/${series}`, { label: 'Active-1' })).json();
  await runs(activeInst, 1);

  assert.equal(run1.saw[0].trim(), '403', 'agent cannot rename sibling open instance');
  assert.equal(run1.saw[1].trim(), '403', 'agent cannot rename sibling closed instance');
  assert.equal(run1.saw[2].trim(), '403', 'agent cannot rename other-workspace instance');
  assert.match(run1.saw[3], /Sibling-Open exists[\s\S]*exit=1/);
  assert.equal(run1.saw[4].trim(), 'renamed to Mid-A\nrenamed to Active-1\nrenamed to Mid-B');

  // Owner cannot rename closed instance (409), non-steerer Bob cannot rename open instance (403).
  assert.equal((await call('POST', `/api/instances/${closedInst}/rename?as=Closed-New`)).status, 409);
  assert.equal((await call('POST', `/api/instances/${activeInst}/rename?as=Bob-Renamed`, undefined, bob)).status, 403);
  assert.equal(existsSync(join(root, 'series', series, 'content', 'Mid-B')), true);
});

test('mounting guard: isMounting is true only during pre-spawn mount setup, blocks racing rename until mount settles, and clears once Pi is ready', () => {
  const guardRoot = mkdtempSync(join(tmpdir(), 'rf-mount-guard-'));
  try {
    const out = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mkdirSync } from 'node:fs';
      import { createServer } from 'node:net';
      import { mock } from 'node:test';
      import { idp } from './test/idp.ts';
      import { checkAuthorityFormat } from './src/authority-format.ts';
      import { saveTree } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance } from './src/store.ts';

      const root = ${JSON.stringify(guardRoot)}, alice = 'alice@demo.test';
      checkAuthorityFormat(root);
      const probe = createServer();
      await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
      const port = probe.address().port, base = 'http://127.0.0.1:' + port;
      await new Promise(ok => probe.close(ok));
      const entra = await idp();
      Object.assign(process.env, entra.env(base), { RF_ADMINS: alice, RF_MIN_FREE_GB: '0', RF_SCRATCH: root + '/scratch', OPENROUTER_API_KEY: 'k' });
      delete process.env.RF_BROWSER_URL; delete process.env.RF_TUNNEL_URL;

      const mountEntered = Promise.withResolvers();
      const releaseMount = Promise.withResolvers();
      const releaseTurn = Promise.withResolvers();
      const runner = await import('./src/runner.ts');
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async () => {
            mountEntered.resolve();
            await releaseMount.promise;
            return {
              turn: async () => ({ settled: releaseTurn.promise.then(() => ({ aborted: false })) }),
              steer: async () => {},
              interrupt: async () => {},
              stop: async () => {},
            };
          },
        },
      });
      const entraMod = await import('./src/entra.ts');
      mock.module('./src/entra.ts', { namedExports: { ...entraMod, confirm: async () => {} } });

      process.argv = [process.execPath, 'src/server.ts', root, String(port)];
      const ready = Promise.withResolvers();
      mock.method(console, 'log', line => { if (String(line).includes('rollforward on')) ready.resolve(); });
      await import('./src/server.ts');
      await ready.promise;

      const { isMounting, kick, active } = await import('./src/waker.ts');
      const cookie = (await entra.signIn(base, alice)).headers.getSetCookie().find(c => c.startsWith('rf_session=')).split(';')[0];

      saveTree({ workspaces: { w: { name: 'W', owners: [alice], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' } } });
      mkdirSync(root + '/series/s1', { recursive: true });
      ownSeries('s1', alice, [], true);
      const inst = createInstance('s1', 'Before-Mount', alice);
      inst.append(alice, 'comment', { thread: 'c2', text: 'start' });
      kick(inst);

      await mountEntered.promise;
      assert.equal(isMounting('s1'), true, 'isMounting is true while startRun is in pre-spawn mount setup');

      // Launch rename while actively mounting: it must wait for mount completion rather than racing renameSync.
      let renameDone = false;
      const renameReq = fetch(base + '/api/instances/' + inst.id + '/rename?as=After-Mount', { method: 'POST', headers: { cookie } })
        .then(async r => { renameDone = true; return { status: r.status, body: await r.json() }; });
      await new Promise(ok => setTimeout(ok, 150));
      assert.equal(renameDone, false, 'rename waits while isMounting is true');
      assert.equal(inst.label, 'Before-Mount', 'folder not renamed during mount setup');

      // Release startRun -> mount finishes -> isMounting becomes false while run stays active -> rename completes cleanly!
      releaseMount.resolve();
      const res = await renameReq;
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, label: 'After-Mount' });
      assert.equal(isMounting('s1'), false, 'isMounting is false once run is active');
      assert.ok(active.has(inst.id), 'run is still active when rename succeeded');
      assert.equal(inst.label, 'After-Mount');

      releaseTurn.resolve();
      entra.close();
      process.exit(0);
    `], { cwd: app, encoding: 'utf8', timeout: 20_000 });
    assert.equal(typeof out, 'string');
  } finally {
    rmSync(guardRoot, { recursive: true, force: true });
  }
});
