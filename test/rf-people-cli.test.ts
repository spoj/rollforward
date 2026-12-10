import { after, before, test } from 'node:test';
import { migrateFixtureMessages } from './owner-fixture.ts';
import type { Tree } from '../src/system.ts';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { idp } from './idp.ts';

const execFileP = promisify(execFile);
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const rfScript = join(app, 'src', 'rf-people.ts');
const tmp = mkdtempSync(join(tmpdir(), 'rf-people-cli-')), root = join(tmp, 'data');

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>(ok => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(ok => s.close(() => ok()));
  return port;
}

type Actor = { cookie: string; home: string; token: string };
let entra: Awaited<ReturnType<typeof idp>>, srv: ChildProcess, orMock: ReturnType<typeof createHttpServer>, base = '';
let admin: Actor, carol: Actor, bob: Actor;

function seedInst(id: string, series: string, label: string, runner: string, extraLog: object[] = []) {
  const dir = join(root, 'instances', id);
  mkdirSync(join(dir, 'upload'), { recursive: true });
  mkdirSync(join(dir, 'working'), { recursive: true });
  writeFileSync(join(dir, 'instance.json'), JSON.stringify({ label, series }));
  writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [{ id: 'u1', name: 'wrong', kind: 'input', file: 'upload/wrong.csv' }] }));
  writeFileSync(join(dir, 'upload', 'wrong.csv'), 'a,b\n1,2\n');
  writeFileSync(join(dir, 'working', 'good.csv'), 'x,y\n9,9\n');
  const log = [{ by: runner, op: 'create', logins: [] }, ...extraLog].map((e, k) =>
    JSON.stringify({ seq: k + 1, at: `2026-11-15T08:${String(k).padStart(2, '0')}:00.000Z`, ...e }) + '\n'
  ).join('');
  writeFileSync(join(dir, 'log.jsonl'), log);
}

async function runRf(home: string, args: string[], extraEnv: Record<string, string> = {}, nodeFlags: string[] = [], stdin?: string) {
  if (stdin !== undefined) {
    return new Promise<{ code: number; stdout: string; stderr: string }>(done => {
      const p = spawn(process.execPath, ['--preserve-symlinks', ...nodeFlags, rfScript, ...args], {
        env: { ...process.env, HOME: home, NODE_OPTIONS: '--preserve-symlinks', ...extraEnv },
      });
      let stdout = '', stderr = '';
      p.stdout.on('data', d => stdout += d);
      p.stderr.on('data', d => stderr += d);
      p.on('close', code => done({ code: code ?? 1, stdout, stderr }));
      p.stdin.end(stdin);
    });
  }
  try {
    const { stdout, stderr } = await execFileP(process.execPath, ['--preserve-symlinks', ...nodeFlags, rfScript, ...args], {
      env: { ...process.env, HOME: home, NODE_OPTIONS: '--preserve-symlinks', ...extraEnv },
      timeout: 8000,
    });
    return { code: 0, stdout, stderr };
  } catch (e: any) {
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

before(async () => {
  cpSync(join(app, 'test', 'fixture'), root, { recursive: true });

  const manifest = join(root, '.rf', 'tree.json'), envelope = JSON.parse(readFileSync(manifest, 'utf8'));
  const tree: Tree = envelope.tree;
  tree.workspaces['1b3031035ff6'].owners = ['carol@demo.test'];
  tree.workspaces['1b3031035ff6'].members = ['bob@demo.test'];
  tree.workspaces['wsbeta000001'] = { name: 'beta-ws', owners: ['admin@demo.test'], members: [] };
  tree.workspaces['wsseeddup001'] = { name: 'seeded-dup', owners: ['carol@demo.test', 'bob@demo.test'], members: ['bob@demo.test'] };
  tree.series['serbank00001'] = { name: 'Bank pack', workspace: '1b3031035ff6' };
  tree.series['serbeta00001'] = { name: 'Beta series', workspace: 'wsbeta000001' };
  writeFileSync(manifest, JSON.stringify(envelope));
  mkdirSync(join(root, 'series', 'serbank00001'), { recursive: true });
  mkdirSync(join(root, 'series', 'serbeta00001'), { recursive: true });
  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify(Object.fromEntries(['admin', 'carol', 'bob'].map(name => [`${name}@demo.test`, { role: name === 'admin' ? 'admin' : 'user', name, created: '2026-11-15T08:00:00.000Z' }]))));

  for (const [id, series] of Object.entries(tree.series)) {
    const owner = series.workspace === 'wsbeta000001' ? 'admin@demo.test' : 'carol@demo.test', at = '2026-11-15T08:00:00.000Z';
    mkdirSync(join(root, 'series', id), { recursive: true });
    writeFileSync(join(root, 'series', id, 'series.json'), JSON.stringify({ version: 1, owner, epoch: 1, since: at, consent: { by: owner, at, workspace: series.workspace, logins: [], autonomous: false } }));
  }

  seedInst('instjan00001', 'serbank00001', 'January', 'carol@demo.test', [
    { by: 'server', op: 'run', run: 1, runner: 'carol@demo.test', consent: 1, upto: 1, key: 'shared' },
    { by: 'server', op: 'done', run: 1, aborted: false, seen: 1, cost: 0.42, estimated: false },
  ]);
  seedInst('instfeb00001', 'serbank00001', 'February', 'bob@demo.test', [
    { by: 'server', op: 'run', run: 1, runner: 'bob@demo.test', consent: 1, upto: 1, key: 'shared' },
    { by: 'server', op: 'done', run: 1, aborted: true, seen: 0, cost: 0.10, estimated: false, error: 'a restart cut the run' },
    { by: 'server', op: 'run', run: 2, runner: 'bob@demo.test', consent: 1, upto: 1, key: 'shared' },
    { by: 'server', op: 'done', run: 2, aborted: false, seen: 1, cost: 0.20, estimated: true },
  ]);
  seedInst('instdel00001', 'serbank00001', 'ToDelete', 'carol@demo.test');
  seedInst('instdis00001', 'serbank00001', 'DismissLive', 'carol@demo.test', [
    { by: 'agent', op: 'comment', thread: 'c2', text: 'Live dismiss question?', ask: 'question', run: 1, authorityOwner: 'carol@demo.test', authorityEpoch: 1 },
  ]);
  seedInst('instbet00001', 'serbeta00001', '2026-11', 'admin@demo.test', [
    { by: 'server', op: 'run', run: 1, runner: 'admin@demo.test', consent: 1, upto: 1, key: 'shared' },
    { by: 'server', op: 'done', run: 1, aborted: false, seen: 1, cost: 1.25, estimated: false },
  ]);
  const bet2Dir = join(root, 'instances', 'instbet00002');
  mkdirSync(join(bet2Dir, 'upload'), { recursive: true });
  mkdirSync(join(bet2Dir, 'working'), { recursive: true });
  writeFileSync(join(bet2Dir, 'instance.json'), JSON.stringify({ label: '2026-12', series: 'serbeta00001' }));
  writeFileSync(join(bet2Dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(bet2Dir, 'log.jsonl'), [
    { seq: 1, at: '2026-11-16T08:00:00.000Z', by: 'admin@demo.test', op: 'create', logins: [] },
    { seq: 2, at: '2026-11-16T08:01:00.000Z', by: 'server', op: 'run', run: 1, runner: 'admin@demo.test', consent: 1, upto: 1, key: 'shared' },
    { seq: 3, at: '2026-11-16T08:02:00.000Z', by: 'server', op: 'done', run: 1, aborted: false, seen: 1, cost: 0.50, estimated: false },
  ].map(e => JSON.stringify(e) + '\n').join(''));

  writeFileSync(join(root, '.rf', 'costs.jsonl'), [
    { at: '2026-11-15T08:01:00.000Z', inst: 'instjan00001', run: 1, service: 'openrouter', cost: 0.42 },
    { at: '2026-11-15T08:01:00.000Z', inst: 'instfeb00001', run: 1, service: 'openrouter', cost: 0.10 },
    { at: '2026-11-15T08:02:00.000Z', inst: 'instfeb00001', run: 2, service: 'openrouter', cost: 0.20, estimated: true },
    { at: '2026-11-15T08:01:00.000Z', inst: 'instbet00001', run: 1, service: 'openrouter', cost: 1.25 },
    { at: '2026-11-15T08:02:00.000Z', by: 'server', kind: 'website-check', site: 'erp', person: 'admin@demo.test', service: 'openrouter', cost: 0.09 },
    { at: '2026-11-16T08:01:00.000Z', inst: 'instbet00002', run: 1, service: 'openrouter', cost: 0.50 },
  ].map(x => JSON.stringify(x) + '\n').join(''));

  migrateFixtureMessages(root);

  orMock = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      data: { usage: 10, usage_daily: 2.56, limit: 200, limit_remaining: 190, limit_reset: 'monthly' },
    }));
  });
  await new Promise<void>(ok => orMock.listen(0, '127.0.0.1', ok));
  const orUrl = `http://127.0.0.1:${(orMock.address() as { port: number }).port}`;

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const srvEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TZ: 'UTC',
    HOME: join(tmp, 'srv-home'),
    RF_SCRATCH: join(tmp, 'scratch'),
    RF_MIN_FREE_GB: '0',
    RF_ADMINS: 'admin@demo.test',
    OPENROUTER_API_KEY: 'sk-or-test-key',
    ...entra.env(base),
  };
  mkdirSync(srvEnv.HOME!, { recursive: true });
  delete srvEnv.RF_BROWSER_URL;

  const upstream = `import { upstreams } from ${JSON.stringify(pathToFileURL(join(app, 'src', 'connections.ts')).href)}; upstreams['openrouter.ai'] = ${JSON.stringify(orUrl)};`;
  srv = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(upstream)}`, join(app, 'src', 'server.ts'), root, String(port)], {
    env: srvEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    srv.stdout!.on('data', d => { if (String(d).includes('rollforward on')) resolve(); });
    srv.stderr!.on('data', d => process.stderr.write(d));
    srv.once('exit', code => reject(new Error(`server exited ${code}`)));
  });

  const signIn = async (email: string): Promise<Actor> => {
    const res = await entra.signIn(base, email);
    const cookie = res.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const tokRes = await fetch(`${base}/tokens`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'test', days: 7 }) });
    const { token } = await tokRes.json() as { token: string };
    const home = join(tmp, `home-${email.split('@')[0]}`);
    mkdirSync(join(home, '.config'), { recursive: true });
    writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: base, token }));
    return { cookie, home, token };
  };
  [admin, carol, bob] = await Promise.all(['admin@demo.test', 'carol@demo.test', 'bob@demo.test'].map(signIn));
});

after(async () => {
  srv?.kill('SIGTERM');
  if (srv) await once(srv, 'exit');
  orMock?.close();
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('R4-PEOPLE-01: find(path) rejects excess file segments and trims trailing slashes', async () => {
  const delPrompt = await runRf(carol.home, ['delete', 'larkfield/Bank pack/January/upload/wrong.csv']);
  assert.equal(delPrompt.code, 1);
  assert.doesNotMatch(delPrompt.stderr, /Confirm with --yes/);

  const delYes = await runRf(carol.home, ['delete', 'larkfield/Bank pack/January/upload/wrong.csv', '--yes']);
  assert.equal(delYes.code, 1);
  const janShow = await runRf(carol.home, ['show', 'larkfield/Bank pack/January/', '--json']);
  assert.equal(janShow.code, 0);
  assert.equal(JSON.parse(janShow.stdout).status, 'open');
  assert.equal(JSON.parse(janShow.stdout).owner, 'carol@demo.test');
  assert.equal('runner' in JSON.parse(janShow.stdout), false);
  const febShow = await runRf(carol.home, ['show', 'larkfield/Bank pack/February', '--json']);
  assert.equal(febShow.code, 0);
  assert.equal(JSON.parse(febShow.stdout).owner, 'carol@demo.test', 'a different historical executor is not a second current owner');
  assert.equal(existsSync(join(root, 'series', 'serbank00001', 'content', 'January', 'working', 'good.csv')), true);

  const renExtra = await runRf(carol.home, ['rename', 'larkfield/Bank pack/February/upload/wrong.csv', 'wrong2.csv']);
  assert.equal(renExtra.code, 1);
  const ls = await runRf(carol.home, ['ls']);
  assert.match(ls.stdout, /larkfield\/Bank pack\/February/);
  assert.doesNotMatch(ls.stdout, /wrong2\.csv/);

  const archSlash = await runRf(carol.home, ['archive', 'larkfield/Bank pack/']);
  assert.equal(archSlash.code, 0);
  const unarchSlash = await runRf(carol.home, ['archive', 'larkfield/Bank pack/', '--undo']);
  assert.equal(unarchSlash.code, 0);

  const delOk = await runRf(carol.home, ['delete', 'larkfield/Bank pack/ToDelete', '--yes']);
  assert.equal(delOk.code, 0);
  const delShow = await runRf(carol.home, ['show', 'larkfield/Bank pack/ToDelete', '--json']);
  assert.equal(JSON.parse(delShow.stdout).status, 'deleted');
});

test('R4-PEOPLE-03: rf costs [PATH] --daily scopes days, runs and totals to PATH and omits unrelated global items', async () => {
  const unscoped = await runRf(admin.home, ['costs', '--daily'], { TZ: 'UTC' });
  assert.equal(unscoped.code, 0);
  assert.match(unscoped.stdout, /OpenRouter key/);
  assert.match(unscoped.stdout, /beta-ws/);
  assert.match(unscoped.stdout, /website-check/);

  const scopedText = await runRf(admin.home, ['costs', 'larkfield/', '--daily'], { TZ: 'UTC' });
  assert.equal(scopedText.code, 0);
  assert.doesNotMatch(scopedText.stdout, /OpenRouter key|beta-ws|website-check|2026-11-16/);
  assert.match(scopedText.stdout, /^2026-11-15  ~\$0\.72 \(est\.\)  2 runs$/m);
  assert.match(scopedText.stdout, /workspace\s+~\$0\.72 \(est\.\)\s+2 runs\s+larkfield/);

  const scopedJson = JSON.parse((await runRf(admin.home, ['costs', 'larkfield', '--since', '2026-11-15', '--daily', '--json'], { TZ: 'UTC' })).stdout);
  assert.equal(scopedJson.key, undefined);
  assert.equal(scopedJson.days.length, 1);
  assert.equal(scopedJson.days[0].day, '2026-11-15');
  assert.equal(scopedJson.days[0].cost, 0.72);
  assert.equal(scopedJson.days[0].runs_count, 2);
  assert.equal(scopedJson.days[0].estimated, true);
  assert.equal(scopedJson.days[0].server, undefined);
  assert.deepEqual(scopedJson.days[0].by_workspace, { larkfield: { runs: 2, cost: 0.72, estimated: true } });
  assert.deepEqual(scopedJson.days[0].by_person, {
    'carol@demo.test': { runs: 1, cost: 0.42 },
    'bob@demo.test': { runs: 1, cost: 0.3, estimated: true },
  });

  const janJson = JSON.parse((await runRf(admin.home, ['costs', 'larkfield/Bank pack/January', '--daily', '--json'], { TZ: 'UTC' })).stdout);
  assert.equal(janJson.days.length, 1);
  assert.equal(janJson.days[0].cost, 0.42);
  assert.equal(janJson.days[0].runs_count, 1);
  assert.equal(janJson.days[0].estimated, undefined);

  const srvOnly = JSON.parse((await runRf(admin.home, ['costs', 'server', '--daily', '--json'], { TZ: 'UTC' })).stdout);
  assert.equal(srvOnly.key, undefined);
  assert.equal(srvOnly.days.length, 1);
  assert.equal(srvOnly.days[0].cost, 0.09);
  assert.equal(srvOnly.days[0].runs_count, 0);
  assert.equal(srvOnly.days[0].runs.length, 0);
  assert.equal(srvOnly.days[0].server.cost, 0.09);
});

test('R4-PEOPLE-05: rf pull on Windows/macOS skips all files under case-colliding directory prefixes instead of merging them', async () => {
  const sr = await fetch(`${base}/api/series`, {
    method: 'POST', headers: { cookie: carol.cookie }, body: JSON.stringify({ workspace: '1b3031035ff6', name: 'PullCases' }),
  });
  const { id: sid } = await sr.json() as { id: string };
  const mk = async (label: string, file: string) => {
    const r = await fetch(`${base}/api/series/${sid}`, {
      method: 'POST', headers: { cookie: carol.cookie }, body: JSON.stringify({ label, quiet: true }),
    });
    const { id } = await r.json() as { id: string };
    const up = await fetch(`${base}/api/instances/${id}/upload?pane=in&quiet=1&name=${file}`, {
      method: 'POST', headers: { cookie: carol.cookie }, body: file,
    });
    assert.equal(up.status, 200);
  };
  await mk('2026-aug', 'lower.csv');
  await mk('2026-Aug', 'upper.csv');

  for (const platform of ['win32', 'darwin']) {
    const dest = join(tmp, `pull-${platform}`);
    const flag = ['--import', `data:text/javascript,Object.defineProperty(process, 'platform', { value: '${platform}' })`];
    const pulled = await runRf(carol.home, ['pull', 'larkfield/PullCases/', dest], {}, flag);
    assert.equal(pulled.code, 0);
    assert.match(pulled.stderr, /skipped larkfield\/PullCases\/2026-Aug\/upload\/upper\.csv: this disk takes it for larkfield\/PullCases\/2026-aug, which differs only in case/);
    assert.equal(existsSync(join(dest, '2026-aug', 'upload', 'lower.csv')), true);
    assert.equal(existsSync(join(dest, '2026-Aug', 'upload', 'upper.csv')), false);
    assert.equal(existsSync(join(dest, '2026-aug', 'upload', 'upper.csv')), false);

    writeFileSync(join(dest, '2026-aug', 'upload', 'upper.csv'), 'stale');
    const cleaned = await runRf(carol.home, ['pull', 'larkfield/PullCases/', dest, '--delete'], {}, flag);
    assert.equal(cleaned.code, 0);
    assert.equal(existsSync(join(dest, '2026-aug', 'upload', 'upper.csv')), false);
    assert.equal(existsSync(join(dest, '2026-aug', 'upload', 'lower.csv')), true);
  }

  const linuxDest = join(tmp, 'pull-linux-control');
  const linuxFlag = ['--import', "data:text/javascript,Object.defineProperty(process, 'platform', { value: 'linux' })"];
  const linuxPulled = await runRf(carol.home, ['pull', 'larkfield/PullCases/', linuxDest], {}, linuxFlag);
  assert.equal(linuxPulled.code, 0);
  assert.equal(existsSync(join(linuxDest, '2026-aug', 'upload', 'lower.csv')), true);
  assert.equal(existsSync(join(linuxDest, '2026-Aug', 'upload', 'upper.csv')), true);
});

test('R4-PEOPLE-06: rf readers WORKSPACE remove OTHER resolves unseen linked reader workspaces', async () => {
  assert.equal((await runRf(admin.home, ['readers', 'larkfield', 'add', 'beta-ws'])).code, 0);
  const listed = await runRf(carol.home, ['readers', 'larkfield']);
  assert.equal(listed.stdout.trim(), 'beta-ws reads larkfield');

  const addUnseen = await runRf(carol.home, ['readers', 'larkfield', 'add', 'beta-ws']);
  assert.equal(addUnseen.code, 1);
  assert.match(addUnseen.stderr, /no workspace beta-ws/);

  const removed = await runRf(carol.home, ['readers', 'larkfield', 'remove', 'beta-ws']);
  assert.equal(removed.code, 0);
  assert.equal(removed.stdout.trim(), "beta-ws's agents no longer read larkfield");
  assert.equal((await runRf(carol.home, ['readers', 'larkfield'])).stdout.trim(), 'larkfield reads no other workspace, and none reads it');

  assert.equal((await runRf(admin.home, ['readers', 'beta-ws', 'add', 'larkfield'])).code, 0);
  const reverseRemoved = await runRf(carol.home, ['readers', 'beta-ws', 'remove', 'larkfield']);
  assert.equal(reverseRemoved.code, 0);
  assert.equal(reverseRemoved.stdout.trim(), "larkfield's agents no longer read beta-ws");
});

test('R4-PEOPLE-08 + R4-DATA-14: workspace people normalizes owner/member overlap and CLI people --set demotes pre-existing overlapped owners', async () => {
  const putWs = (id: string, body: object, cookie = admin.cookie) =>
    fetch(`${base}/api/workspaces/${id}`, { method: 'PUT', headers: { cookie }, body: JSON.stringify(body) });
  const getPeople = async (id: string) =>
    (await (await fetch(`${base}/api/workspaces/${id}/people`, { headers: { cookie: admin.cookie } })).json()) as { who: string; as: string }[];

  // 1. Pre-existing overlapped data on disk (wsseeddup001 has owners:[carol,bob], members:[bob])
  assert.equal((await putWs('wsseeddup001', { agents: 'bob can manage before demotion' }, bob.cookie)).status, 200);
  const demote = await runRf(admin.home, ['people', 'seeded-dup', '--set', '-'], {}, [], 'owner carol@demo.test\nmember bob@demo.test\n');
  assert.equal(demote.code, 0);
  assert.match(demote.stdout, /bob@demo\.test: owner -> member\nsaved/);
  assert.equal((await putWs('wsseeddup001', { agents: 'bob refused after demotion' }, bob.cookie)).status, 403);
  assert.deepEqual((await getPeople('wsseeddup001')).map(p => [p.who, p.as]), [
    ['carol@demo.test', 'owner'],
    ['bob@demo.test', 'member'],
  ]);

  // 2. Server PUT deduplicates owners and excludes owners from members (including partial PUTs)
  const wRes = await fetch(`${base}/api/workspaces`, { method: 'POST', headers: { cookie: admin.cookie }, body: JSON.stringify({ name: 'norm-people' }) });
  const { id: wid } = await wRes.json() as { id: string };
  assert.equal((await putWs(wid, { owners: ['carol@demo.test'], members: ['bob@demo.test'] })).status, 200);
  assert.equal((await putWs(wid, { owners: ['carol@demo.test', 'bob@demo.test', 'bob@demo.test'] })).status, 200);
  assert.deepEqual((await getPeople(wid)).map(p => [p.who, p.as]), [
    ['carol@demo.test', 'owner'],
    ['bob@demo.test', 'owner'],
  ]);
  assert.equal((await putWs(wid, {
    owners: ['carol@demo.test', 'bob@demo.test'],
    members: ['bob@demo.test', 'dana@demo.test', 'dana@demo.test'],
  })).status, 200);
  assert.deepEqual((await getPeople(wid)).map(p => [p.who, p.as]), [
    ['carol@demo.test', 'owner'],
    ['bob@demo.test', 'owner'],
    ['dana@demo.test', 'member'],
  ]);

  // 3. CLI --set with overlapping input uses effective owner precedence without claiming a false demotion, and subsequent demotion works
  const overlapIn = await runRf(admin.home, ['people', 'norm-people', '--set', '-'], {}, [], 'owner carol@demo.test\nowner bob@demo.test\nmember bob@demo.test\n');
  assert.equal(overlapIn.code, 0);
  assert.doesNotMatch(overlapIn.stdout, /owner -> member/);
  const demoteNorm = await runRf(admin.home, ['people', 'norm-people', '--set', '-'], {}, [], 'owner carol@demo.test\nmember bob@demo.test\n');
  assert.equal(demoteNorm.code, 0);
  assert.match(demoteNorm.stdout, /bob@demo\.test: owner -> member\nsaved/);
});

test('R4-PEOPLE-07: rf comment --wait exits on terminal states and steered/stopped failures while preserving cut and recoverable-hold waits', async () => {
  let scenario = '', polls = 0;
  const waitSrv = createHttpServer((req, res) => {
    const send = (val: unknown, code = 200, hdrs: Record<string, string> = {}) =>
      res.writeHead(code, { 'content-type': 'application/json', ...hdrs }).end(JSON.stringify(val));
    if (req.url === '/api') return send([{ id: 'w', name: 'ws', series: [{ id: 's', name: 'ser', instances: [{ id: 'i', label: 'lbl' }] }] }]);
    if (req.method === 'POST' && req.url === '/api/messages') return send('ok', 200, { 'X-RF-Comment-Seq': '2' });
    if (req.url === '/api/instances/i') {
      polls++;
      const baseLog: any[] = [{ seq: 1, op: 'create' }, { seq: 2, op: 'comment', by: 'alice@demo.test', text: 'Run please' }];
      if (scenario === 'closed' && polls > 1) return send({ doc: { status: 'closed' }, log: [...baseLog, { seq: 3, op: 'close' }], owner: { by: 'alice@demo.test' }, starts: true });
      if (scenario === 'abandoned' && polls > 1) return send({ doc: { status: 'abandoned' }, log: [...baseLog, { seq: 3, op: 'abandon' }], owner: { by: 'alice@demo.test' }, starts: true });
      if (scenario === 'deleted' && polls > 1) return send({ doc: { status: 'deleted' }, log: [{ seq: 1, op: 'delete' }], owner: { by: 'alice@demo.test' }, starts: false });
      if (scenario === 'steer-fail' && polls > 1) return send({
        doc: { status: 'open' },
        log: [{ seq: 1, op: 'run', run: 1, upto: 1 }, baseLog[1], { seq: 3, op: 'done', run: 1, seen: 1, aborted: false, error: 'credits' }],
        owner: { by: 'alice@demo.test' }, starts: true,
      });
      if (scenario === 'stopped' && polls > 1) return send({
        doc: { status: 'open' },
        log: [{ seq: 1, op: 'run', run: 1, upto: 1 }, baseLog[1], { seq: 3, op: 'done', run: 1, seen: 1, aborted: true }],
        owner: { by: 'alice@demo.test' }, starts: true,
      });
      if (scenario === 'init-fail' && polls > 1) return send({
        doc: { status: 'open' },
        log: [...baseLog, { seq: 3, op: 'run', run: 1, upto: 2 }, { seq: 4, op: 'done', run: 1, seen: 1, aborted: false, error: 'credits' }],
        owner: { by: 'alice@demo.test' }, starts: true,
      });
      if (scenario === 'cut-then-done') {
        if (polls === 2) return send({
          doc: { status: 'open' },
          log: [...baseLog, { seq: 3, op: 'run', run: 1, upto: 2 }, { seq: 4, op: 'done', run: 1, seen: 1, aborted: true, error: 'its series moved' }, { seq: 5, op: 'wake', cause: 4 }],
          owner: { by: 'alice@demo.test' }, starts: true,
        });
        if (polls >= 3) return send({
          doc: { status: 'open' },
          log: [...baseLog, { seq: 3, op: 'run', run: 1, upto: 2 }, { seq: 4, op: 'done', run: 1, seen: 1, aborted: true, error: 'its series moved' }, { seq: 5, op: 'wake', cause: 4 },
            { seq: 6, op: 'run', run: 2, upto: 5 }, { seq: 7, op: 'comment', by: 'agent', thread: 'c2', text: 'Finished after cut' }, { seq: 8, op: 'done', run: 2, seen: 5, aborted: false }],
          owner: { by: 'alice@demo.test' }, starts: true,
        });
      }
      if (scenario === 'hold-then-done') {
        if (polls <= 4) return send({
          doc: { status: 'open' }, held: ['entra'],
          log: [...baseLog, { seq: 3, op: 'expired', login: 'entra' }],
          owner: { by: 'alice@demo.test' }, starts: true,
        });
        return send({
          doc: { status: 'open' }, held: [],
          log: [...baseLog, { seq: 3, op: 'expired', login: 'entra' }, { seq: 4, op: 'run', run: 1, upto: 3 },
            { seq: 5, op: 'comment', by: 'agent', thread: 'c2', text: 'Resumed after login' }, { seq: 6, op: 'done', run: 1, seen: 3, aborted: false }],
          owner: { by: 'alice@demo.test' }, starts: true,
        });
      }
      return send({ doc: { status: 'open' }, log: baseLog, owner: { by: 'alice@demo.test' }, starts: true });
    }
    send('ok');
  });
  await new Promise<void>(ok => waitSrv.listen(0, '127.0.0.1', ok));
  const waitHome = join(tmp, 'home-wait');
  mkdirSync(join(waitHome, '.config'), { recursive: true });
  writeFileSync(join(waitHome, '.config', 'rollforward.json'), JSON.stringify({
    url: `http://127.0.0.1:${(waitSrv.address() as { port: number }).port}`, token: 'tok',
  }));
  const fastPoll = ['--import', 'data:text/javascript,const _st=global.setTimeout;global.setTimeout=(f,n,...a)=>_st(f,n===5000?15:n,...a);'];

  const runWait = async (sc: string) => {
    scenario = sc; polls = 0;
    try {
      const { stdout, stderr } = await execFileP(process.execPath, ['--preserve-symlinks', ...fastPoll, rfScript, 'comment', 'ws/ser/lbl', 'Run please', '--wait'], {
        env: { ...process.env, HOME: waitHome, NODE_OPTIONS: '--preserve-symlinks' },
        timeout: 400,
      });
      return { code: 0, stdout, stderr, timedOut: false };
    } catch (e: any) {
      return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '', timedOut: !!e.killed };
    }
  };

  try {
    const closedRes = await runWait('closed');
    assert.equal(closedRes.timedOut, false);
    assert.equal(closedRes.stdout, 'The instance was closed.\n');

    const abandonedRes = await runWait('abandoned');
    assert.equal(abandonedRes.timedOut, false);
    assert.equal(abandonedRes.stdout, 'The instance was abandoned.\n');

    const deletedRes = await runWait('deleted');
    assert.equal(deletedRes.timedOut, false);
    assert.equal(deletedRes.stdout, 'The instance was deleted.\n');

    const steerFail = await runWait('steer-fail');
    assert.equal(steerFail.timedOut, false);
    assert.equal(steerFail.stdout, 'The run failed: credits\n');

    const stoppedRes = await runWait('stopped');
    assert.equal(stoppedRes.timedOut, false);
    assert.equal(stoppedRes.stdout, 'The run was stopped.\n');

    const initFail = await runWait('init-fail');
    assert.equal(initFail.timedOut, false);
    assert.equal(initFail.stdout, 'The run failed: credits\n');

    const cutDone = await runWait('cut-then-done');
    assert.equal(cutDone.timedOut, false);
    assert.match(cutDone.stdout, /Says in c2:\nFinished after cut/);

    const holdDone = await runWait('hold-then-done');
    assert.equal(holdDone.timedOut, false);
    assert.match(holdDone.stdout, /Says in c2:\nResumed after login/);
  } finally {
    waitSrv.close();
  }
});

test('removed rf message verbs give one replacement line without signing in', async () => {
  const offline = join(tmp, 'not-signed-in');
  for (const [verb, replacement] of [
    ['note', /rf comment SERIES.*rf comment --mine/],
    ['say', /rf comment TARGET TEXT/],
    ['ask', /rf comment TARGET --ask TEXT/],
    ['propose', /rf comment TARGET --propose TEXT/],
    ['withdraw', /rf settle TARGET#cN withdrawn TEXT/],
  ] as const) {
    const r = await runRf(offline, [verb, '--missing-value']);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr.trim().split('\n').length, 1);
    assert.match(r.stderr, replacement);
  }
  const help = await runRf(offline, ['help', 'settle']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /WORKSPACE\/SERIES\/INSTANCE#cN/);
  assert.match(help.stdout, /series notes nN are a chronological log/i);
});

test('rf comment and settle use the message API, with local IDs qualified by target', async t => {
  const w = { id: 'w', name: 'ws', grants: [], series: [
    { id: 's', name: 'ser', requests: [], instances: [{ id: 'i', label: 'p', refused: [] }] },
    { id: 'task', name: 'task', single: true, requests: [], instances: [] },
  ] };
  const person = 'carol@demo.test', by = 'bob@demo.test', at = '2026-11-15T08:00:00.000Z';
  const legacy = { seq: 3, at, by: person, op: 'note', text: 'Keep an audit copy', settled: { op: 'aside', by: 'agent', text: 'Not needed' } };
  const own = { id: 'c7', seq: 7, at, by: person, path: 'ws/ser/p', anchor: 'item:balance', request: true, text: 'Ask before filing' };
  const notice = [
    { id: 'n3', path: 'ws/ser', kind: 'settled', by: 'agent', at, text: 'Not needed' },
    { id: 'c4', path: 'ws/ser/p', kind: 'open', by, at, text: 'Check the rate' },
  ];
  let mineStatus = 200, hasNotices = true, starts = true;
  let standing: string | undefined;
  const requests: string[] = [], posted: unknown[] = [];
  const stub = createHttpServer(async (req, res) => {
    const send = (value: unknown, status = 200, headers = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== 'Bearer test') return send('sign in', 401);
    if (req.method === 'POST' && req.url === '/api/messages') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      posted.push(body);
      if (body.id) return send('ok');
      return body.series ? send({ id: 'n8' }) : send('ok', 200, { 'X-RF-Comment-Seq': '7' });
    }
    if (req.url === '/api') return send([w]);
    if (req.url === '/me') return send({ email: person });
    if (req.url === '/api/series/s/notes') return send([legacy, { ...legacy, seq: 4, by }]);
    if (req.url === '/api/messages?mine=1') return send(mineStatus === 200 ? [own] : 'unavailable', mineStatus);
    if (req.url === '/api/indexes') return send([]);
    if (req.url === '/api/status') return send({
      ownership: [], requests: [], proposals: [], expired: [], running: [], queued: [], failed: [],
      asks: [{ who: person, path: 'ws/ser/p', since: at, note: true, text: 'Legacy note' },
        ...(hasNotices ? [{ who: person, path: 'ws/ser/p', since: at, note: true, text: 'This mirrors c4', legacyNotice: true }] : [])],
      ...(hasNotices ? { noteNotices: notice } : {}),
    });
    if (req.url === '/api/instances/i') return send({
      doc: { status: 'open' }, log: [{ seq: 7, op: 'comment' }], owner: { by: person }, starts,
      ...(standing && { standing: { 7: standing } }),
    });
    return send('unexpected request', 404);
  });
  await new Promise<void>(ok => stub.listen(0, '127.0.0.1', ok));
  t.after(() => { stub.close(); });
  const home = join(tmp, 'home-messages');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({
    url: `http://127.0.0.1:${(stub.address() as { port: number }).port}`, token: 'test',
  }));
  const cli = (...args: string[]) => runRf(home, args);
  const ok = async (...args: string[]) => {
    const r = await cli(...args);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const instance = 'ws/ser/p', series = 'ws/ser';
  assert.match(await ok('comment', series, '--request', 'Put this in a proposal'), /noted n8 on ws\/ser/);
  assert.match(await ok('comment', instance, '--on', 'balance@Sheet!C22', '--propose', '--for', 'c3', '--to', by, 'File it'), /commented, seq 7/);
  await ok('comment', instance, '--in', 'c2', '--ask', 'Which balance?');
  starts = false;
  standing = 'answer';
  assert.match(await ok('comment', instance, '--in', 'c2', '--wake', 'Use the net balance'), /commented, seq 7/);
  standing = undefined;
  assert.match(await ok('comment', instance, '--wait', 'A note, even on the old read shape'), /no run starts/);

  assert.match(await ok('settle', `${instance}#c7`, 'aside', 'No change'), /ws\/ser\/p#c7 set aside/);
  await ok('settle', `${instance}#c2`, 'withdrawn', 'Already answered');
  assert.deepEqual(posted, [
    { series: 's', text: 'Put this in a proposal', request: true },
    { instance: 'i', quiet: true, item: 'balance', ref: 'Sheet!C22', ask: 'proposal', to: by, for: 'c3', text: 'File it' },
    { instance: 'i', quiet: true, thread: 'c2', ask: 'question', text: 'Which balance?' },
    { instance: 'i', quiet: false, thread: 'c2', text: 'Use the net balance' },
    { instance: 'i', quiet: false, text: 'A note, even on the old read shape' },
    { instance: 'i', id: 'c7', how: 'aside', text: 'No change' },
    { instance: 'i', id: 'c2', how: 'withdrawn', text: 'Already answered' },
  ]);

  const calls = requests.length;
  for (const args of [
    ['settle', 'c7', 'taken', 'No target'],
    ['settle', `${series}#n3`, 'taken', 'Cannot settle series notes'],
    ['settle', `${series}#n3`, 'done', 'Unknown settlement'],
    ['comment', instance, '--propose', '--for', 'n3', 'Cannot link series note'],
    ['comment', instance, '--for', 'c3', 'No proposal'],
    ['comment', instance, '--on', 'balance', '--in', 'c2', 'Two anchors'],
    ['comment', instance, '--ask', '--propose', 'Two kinds'],
    ['comment', instance, '--in', '--ask', 'Missing thread'],
  ]) assert.equal((await cli(...args)).code, 1);
  assert.equal(requests.length, calls);

  const seriesNotesOut = await ok('comment', series);
  assert.match(seriesNotesOut, /^n3  \S+ \S+  carol@demo\.test\n  Keep an audit copy/m);
  assert.doesNotMatch(seriesNotesOut, /set aside/);
  assert.deepEqual(JSON.parse(await ok('comment', series, '--json'))[0], legacy);
  assert.match(await ok('comment', '--mine'), /ws\/ser\/p#c7 .*open \[request\]/);
  assert.deepEqual(JSON.parse(await ok('comment', '--mine', '--json')), [own]);
  mineStatus = 404;
  assert.deepEqual(JSON.parse(await ok('comment', '--mine', '--json')), [{ ...legacy, id: 'n3', path: 'ws/ser' }]);
  mineStatus = 403;
  const refused = requests.length;
  assert.match((await cli('comment', '--mine')).stderr, /403/);
  assert.deepEqual(requests.slice(refused), ['GET /api/messages?mine=1']);

  assert.match(await ok('waiting'), /note settled +ws\/ser#n3 by agent/);
  const waiting = await ok('waiting');
  assert.match(waiting, /note open +ws\/ser\/p#c4 by bob/);
  assert.doesNotMatch(waiting, /This mirrors c4/);
  assert.deepEqual(JSON.parse(await ok('waiting', '--json')).filter(n => ['open', 'settled'].includes(n.kind)), notice);
  const status = await ok('status');
  assert.match(status, /Note notices \(FYI\)[\s\S]+ws\/ser\/p#c4/);
  assert.doesNotMatch(status, /This mirrors c4/);
  assert.deepEqual(JSON.parse(await ok('status', '--json')).noteNotices, notice);
  hasNotices = false;
  assert.match(await ok('waiting'), /note .*Legacy note/);
  assert.match(await ok('status'), /Waiting on 1 person[\s\S]+Legacy note/);
});

test('series notes are chronological, emit no Waiting notices, cannot be settled, and non-owners cannot post new instance comments', async () => {
  const series = 'larkfield/Bank pack', instance = `${series}/January`;
  const ok = async (actor: Actor, ...args: string[]) => {
    const r = await runRf(actor.home, args);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const note = await ok(bob, 'comment', series, 'Keep a ledger copy');
  assert.match(note, /noted n\d+/);
  const n = note.match(/\bn\d+\b/)![0];
  const denied = await runRf(bob.home, ['comment', instance, '--on', 'u1', 'Check the source']);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /403 only the series owner/);
  assert.ok(JSON.parse(await ok(bob, 'comment', series, '--json')).some(r => r.id === n));
  const waiting = JSON.parse(await ok(carol, 'waiting', '--json'));
  assert.equal(waiting.some(r => r.id === n && r.path === series), false, 'series notes emit no Waiting on you notices');
  const refusedSettle = await runRf(carol.home, ['settle', `${series}#${n}`, 'aside', 'Already filed']);
  assert.equal(refusedSettle.code, 1);
  assert.match(refusedSettle.stderr, /series notes.*chronological log/i);
  const own = JSON.parse(await ok(bob, 'comment', '--mine', '--json'));
  assert.equal(own.find(r => r.id === n && r.path === series)?.settled, undefined);
  const notices = JSON.parse(await ok(bob, 'status', '--json')).noteNotices;
  assert.equal(notices.some(r => r.id === n && r.path === series), false);
});

test('A-R4-PEOPLE-07: rf new task rejects deterministic invalid or colliding labels before creating Untitled tasks', async () => {
  const wRes = await fetch(`${base}/api/workspaces`, { method: 'POST', headers: { cookie: admin.cookie }, body: JSON.stringify({ name: 'task-labels' }) });
  const { id: wid } = await wRes.json() as { id: string };
  await fetch(`${base}/api/workspaces/${wid}`, { method: 'PUT', headers: { cookie: admin.cookie }, body: JSON.stringify({ owners: ['carol@demo.test'] }) });
  await fetch(`${base}/api/series`, { method: 'POST', headers: { cookie: carol.cookie }, body: JSON.stringify({ workspace: wid, name: 'Bank_pack' }) });

  for (const [label, pattern] of [
    ['.hidden', /can't start with a dot/],
    ['AGENTS.md', /AGENTS\.md is the name/],
    ['', /a name is needed/],
    ['x'.repeat(201), /200 bytes at most/],
    ['Bank/pack', /Bank_pack exists/],
  ] as const) {
    const r = await runRf(carol.home, ['new', 'task', 'task-labels', label]);
    assert.equal(r.code, 1, `expected failure for label ${JSON.stringify(label)}`);
    assert.match(r.stderr, pattern);
  }

  const lsAfterBad = await runRf(carol.home, ['ls']);
  assert.doesNotMatch(lsAfterBad.stdout, /task-labels\/Untitled/);

  const good = await runRf(carol.home, ['new', 'task', 'task-labels', 'Q4 Audit', '--comment', 'Review Q4']);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /made task-labels\/Q4 Audit\/Q4 Audit/);
  assert.match((await runRf(carol.home, ['log', 'task-labels/Q4 Audit/Q4 Audit'])).stdout, /comment .*Review Q4/);

  const explicitUntitled = await runRf(carol.home, ['new', 'task', 'task-labels', 'Untitled']);
  assert.equal(explicitUntitled.code, 0);
  assert.match(explicitUntitled.stdout, /made task-labels\/Untitled\/Untitled/);

  // Concurrent Untitled creation between initial GET /api and POST /api/series must still fail 409, not silently succeed as Untitled 2
  let getCount = 0;
  const raceHome = join(tmp, 'home-race');
  mkdirSync(join(raceHome, '.config'), { recursive: true });
  const raceSrv = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/api') {
      getCount++;
      res.end(JSON.stringify([{
        id: 'w1', name: 'W', owners: ['carol@demo.test'], members: [], readers: [], reads: [],
        series: getCount === 1 ? [] : [
          { id: 's1', name: 'Untitled', single: true, instances: [{ id: 'i1', label: 'Untitled' }] },
          { id: 's2', name: 'Untitled 2', single: true, instances: [{ id: 'i2', label: 'Untitled 2' }] },
        ],
      }]));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/series') {
      res.end(JSON.stringify({ id: 's2', instance: 'i2' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/instances/i2/rename?as=Untitled') {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: 'Untitled exists' }));
      return;
    }
    res.statusCode = 500;
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${req.url}` }));
  });
  await new Promise<void>(ok => raceSrv.listen(0, '127.0.0.1', ok));
  try {
    const racePort = (raceSrv.address() as { port: number }).port;
    writeFileSync(join(raceHome, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${racePort}`, token: 't' }));
    const raced = await runRf(raceHome, ['new', 'task', 'W', 'Untitled']);
    assert.equal(raced.code, 1);
    assert.match(raced.stderr, /Untitled exists/);
  } finally {
    raceSrv.close();
  }

  const badComment = await runRf(carol.home, ['new', 'task', 'task-labels', '--comment', '']);
  assert.equal(badComment.code, 1);
  const lsAfterCommentErr = await runRf(carol.home, ['ls']);
  assert.match(lsAfterCommentErr.stdout, /task-labels\/Untitled 2\/Untitled 2/);
});

test('rf can rejects empty deltas without clearing grants', async () => {
  const can = (...args: string[]) => runRf(admin.home, ['can', 'wake-check', ...args]);
  assert.equal((await can('carol@demo.test')).code, 0);
  const before = ['carol@demo.test'];

  for (const delta of ['--add', '--remove']) {
    const cli = await can(delta, '');
    assert.equal(cli.code, 2, `${delta} with an empty list must fail`);
    assert.deepEqual(JSON.parse((await can('--json')).stdout)['wake-check'], before);

    const server = await fetch(`${base}/capabilities`, {
      method: 'PUT', headers: { cookie: admin.cookie }, body: JSON.stringify({ cap: 'wake-check', [delta.slice(2)]: [] }),
    });
    assert.equal(server.status, 400, `empty ${delta} must fail at the server`);
    assert.deepEqual(JSON.parse((await can('--json')).stdout)['wake-check'], before);
  }

  assert.equal((await can('')).code, 0, 'legacy explicit empty replacement remains valid');
  assert.deepEqual(JSON.parse((await can('--json')).stdout)['wake-check'], []);
  assert.equal((await can('--clear')).code, 0);
  assert.deepEqual(JSON.parse((await can('--json')).stdout)['wake-check'], []);
});

test('rf can adds and removes grants without replacing other grantees', async () => {
  const can = (...args: string[]) => runRf(admin.home, ['can', 'wake-check', ...args]);
  assert.equal((await can('carol@demo.test')).code, 0);
  const additions = await Promise.all([can('--add', 'BOB@demo.test'), can('--add', 'admin@demo.test')]);
  assert.deepEqual(additions.map(r => r.code), [0, 0]);
  const get = async () => JSON.parse((await can('--json')).stdout)['wake-check'].sort();
  assert.deepEqual(await get(), ['admin@demo.test', 'bob@demo.test', 'carol@demo.test']);
  assert.equal((await can('--remove', 'CAROL@demo.test')).code, 0);
  assert.deepEqual(await get(), ['admin@demo.test', 'bob@demo.test']);
  assert.equal((await can('--remove', 'bob@demo.test', '--add', 'carol@demo.test')).code, 2);
  assert.deepEqual(await get(), ['admin@demo.test', 'bob@demo.test']);
  assert.equal((await can('--clear')).code, 0);
});

test('rf waiting shows owner outcomes and dismiss-settled; rf disallow, rf packs and rf site hosts call expected endpoints', async t => {
  const calls: { method: string; url: string; body: any }[] = [];
  const t2 = '2026-11-27T10:05:00.000Z', t3 = '2026-11-27T10:10:00.000Z';
  let disallowRules: string[] = [];
  const srv = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    calls.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') return void res.end(JSON.stringify({ email: 'admin@demo.test', role: 'admin', can: [] }));
    if (req.url === '/api/status') return void res.end(JSON.stringify({
      ownership: [], asks: [], expired: [], noteNotices: [], refused: [],
    }));
    if (req.url === '/api') return void res.end(JSON.stringify([{
      id: 'w1', name: 'WS', archived: false, manage: true, grants: [],
      series: [{
        id: 's1', name: 'Ser', archived: false, requests: [],
        instances: [
          { id: 'i1', label: 'Jan', owner: 'admin@demo.test', recentOutcomes: 2, active: t3 },
          { id: 'i2', label: 'Feb', owner: 'bob@demo.test', recentOutcomes: 1, active: t2 },
        ],
      }],
    }]));
    if (req.method === 'POST' && req.url === '/api/messages') return void res.end(JSON.stringify({ dismissed: 3 }));
    if (req.method === 'POST' && req.url === '/websites/portal/hosts') return void res.end('ok');
    if (req.method === 'DELETE' && req.url === '/websites/portal/hosts/b.test') return void res.end('ok');
    if (req.method === 'PATCH' && req.url === '/websites/portal') return void res.end('ok');
    if (req.method === 'PUT' && req.url === '/host-packs/erp-sso') return void res.end(JSON.stringify({ hosts: ['sso.example.com'], description: 'ERP SSO' }));
    if (req.method === 'GET' && req.url === '/host-packs') return void res.end(JSON.stringify({ 'erp-sso': { hosts: ['sso.example.com'], description: 'ERP SSO' } }));
    if (req.url === '/disallow' && req.method === 'GET') return void res.end(JSON.stringify(disallowRules));
    if (req.url === '/disallow' && req.method === 'PATCH') {
      const patch = JSON.parse(raw);
      if (Array.isArray(patch.remove)) disallowRules = disallowRules.filter(r => !patch.remove.includes(r));
      if (Array.isArray(patch.add)) for (const r of patch.add) if (!disallowRules.includes(r)) disallowRules.push(r);
      return void res.end(JSON.stringify(disallowRules));
    }
    if (req.url === '/disallow' && req.method === 'PUT') {
      disallowRules = JSON.parse(raw).rules;
      return void res.end(JSON.stringify(disallowRules));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const home = join(tmp, 'home-waiting-cli');
  mkdirSync(join(home, '.config'), { recursive: true });
  const port = (srv.address() as { port: number }).port;
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok' }));

  const w = await runRf(home, ['waiting', '--json']);
  assert.equal(w.code, 0, w.stderr);
  const rows = JSON.parse(w.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'outcome');
  assert.equal(rows[0].path, 'WS/Ser/Jan', 'only the owner’s recent outcomes appear in rf waiting');
  assert.equal(rows[0].count, 2);

  const allow = await runRf(home, ['site', 'hosts', 'add', 'portal', 'b.test', '--readonly']);
  assert.equal(allow.code, 0, allow.stderr);
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/websites/portal/hosts', body: { host: 'b.test', readOnly: true } });

  const rmHost = await runRf(home, ['site', 'hosts', 'remove', 'portal', 'b.test']);
  assert.equal(rmHost.code, 0, rmHost.stderr);
  assert.deepEqual(calls.at(-1), { method: 'DELETE', url: '/websites/portal/hosts/b.test', body: undefined });

  const arch = await runRf(home, ['site', 'archive', 'portal']);
  assert.equal(arch.code, 0, arch.stderr);
  assert.deepEqual(calls.at(-1), { method: 'PATCH', url: '/websites/portal', body: { status: 'archived' } });

  const packSet = await runRf(home, ['packs', 'set', 'erp-sso', 'sso.example.com', '--description', 'ERP SSO']);
  assert.equal(packSet.code, 0, packSet.stderr);
  assert.deepEqual(calls.at(-1), { method: 'PUT', url: '/host-packs/erp-sso', body: { hosts: ['sso.example.com'], description: 'ERP SSO' } });

  const packList = await runRf(home, ['packs']);
  assert.equal(packList.code, 0, packList.stderr);
  assert.match(packList.stdout, /erp-sso.*ERP SSO/);

  const disAdd = await runRf(home, ['disallow', 'add', '*.dropbox.com', '!ok.dropbox.com']);
  assert.equal(disAdd.code, 0, disAdd.stderr);
  assert.deepEqual(disallowRules, ['*.dropbox.com', '!ok.dropbox.com']);
  const disRm = await runRf(home, ['disallow', 'remove', '!ok.dropbox.com']);
  assert.equal(disRm.code, 0, disRm.stderr);
  assert.deepEqual(disallowRules, ['*.dropbox.com']);

  const dis = await runRf(home, ['waiting', '--dismiss-settled']);
  assert.equal(dis.code, 0, dis.stderr);
  assert.match(dis.stdout, /dismissed 3 settled note notices/);
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/messages', body: { dismissAll: 'settled' } });
});

test('rf pull FILE/ DIR --delete rejects trailing slash on a file and deletes nothing in DIR', async () => {
  const dest = join(tmp, 'pull-file-slash');
  mkdirSync(join(dest, 'subdir'), { recursive: true });
  writeFileSync(join(dest, 'keep.txt'), 'keep me');
  writeFileSync(join(dest, 'subdir', 'nested.txt'), 'nested keep');

  const bad = await runRf(carol.home, ['pull', 'larkfield/Bank pack/January/upload/wrong.csv/', dest, '--delete']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /PATH names a file: drop the trailing \//);
  assert.equal(readFileSync(join(dest, 'keep.txt'), 'utf8'), 'keep me');
  assert.equal(readFileSync(join(dest, 'subdir', 'nested.txt'), 'utf8'), 'nested keep');
  assert.equal(existsSync(join(dest, 'wrong.csv')), false);

  const ok = await runRf(carol.home, ['pull', 'larkfield/Bank pack/January/upload/wrong.csv', dest, '--delete']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(readFileSync(join(dest, 'wrong.csv'), 'utf8'), 'a,b\n1,2\n');
  assert.equal(readFileSync(join(dest, 'keep.txt'), 'utf8'), 'keep me');
  assert.equal(readFileSync(join(dest, 'subdir', 'nested.txt'), 'utf8'), 'nested keep');
});

test('rf show, rf comment --wait, and rf approve surface execpolicy scopes and require --yes when scoped', async t => {
  const scope = { action: 'graph:sendMail', domains: ['partner.test'], workspace: 'w1', maxUses: 1 };
  const posted: unknown[] = [];
  let waitPoll = 0, instGets = 0;
  const at = '2026-11-15T08:00:00.000Z';
  const baseLog = () => [
    { seq: 1, at, by: 'carol@demo.test', op: 'create' },
    { seq: 2, at, by: 'carol@demo.test', op: 'comment', thread: 'c2', text: 'Proceed' },
    { seq: 3, at, by: 'agent', op: 'comment', thread: 'c3', ask: 'proposal', text: 'Send quarterly update', execpolicy: scope },
    { seq: 4, at, by: 'agent', op: 'comment', thread: 'c4', ask: 'proposal', text: 'Send plain notice' },
  ];
  const srv = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') return void res.end(JSON.stringify({ email: 'carol@demo.test', role: 'user', can: [] }));
    if (req.url === '/api') return void res.end(JSON.stringify([{
      id: 'w1', name: 'ws', archived: false, series: [{
        id: 's1', name: 'ser', archived: false, owner: 'carol@demo.test', requests: [], wakes: [],
        instances: [{ id: 'inst1', label: 'p', status: 'open', owner: 'carol@demo.test', asks: [], wakes: [] }],
      }],
    }]));
    if (req.method === 'POST' && req.url === '/api/messages') {
      const body = JSON.parse(raw);
      posted.push(body);
      if (body.id) return void res.end('ok');
      waitPoll = 0;
      res.writeHead(200, { 'content-type': 'application/json', 'X-RF-Comment-Seq': '2' });
      return void res.end(JSON.stringify('ok'));
    }
    if (req.url === '/files/inst1/log.jsonl') {
      res.setHeader('content-type', 'text/plain');
      return void res.end(baseLog().map(e => JSON.stringify(e)).join('\n') + '\n');
    }
    if (req.url === '/api/instances/inst1') {
      instGets++;
      waitPoll++;
      const log: any[] = baseLog();
      if (waitPoll >= 2) log.push({ seq: 5, at, by: 'server', op: 'done', run: 1, seen: 2, aborted: false });
      return void res.end(JSON.stringify({
        doc: { status: 'open', items: [] },
        owner: { by: 'carol@demo.test', consent: true },
        starts: true,
        run: null,
        queued: false,
        waiting: [{ who: 'carol@demo.test', seq: 3 }, { who: 'carol@demo.test', seq: 4 }],
        log,
      }));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  const home = join(tmp, 'home-execpolicy');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({
    url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok',
  }));

  const showJson = await runRf(home, ['show', 'ws/ser/p', '--json']);
  assert.equal(showJson.code, 0, showJson.stderr);
  const waitingJson = JSON.parse(showJson.stdout).waiting;
  assert.deepEqual(waitingJson.find((w: any) => w.comment === 'c3')?.execpolicy, scope);
  assert.equal(waitingJson.find((w: any) => w.comment === 'c4')?.execpolicy, undefined);

  const showText = await runRf(home, ['show', 'ws/ser/p']);
  assert.equal(showText.code, 0, showText.stderr);
  assert.match(showText.stdout, new RegExp(`c3  proposal for carol@demo\\.test: Send quarterly update\\n  scope ${JSON.stringify(scope).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const fastPoll = ['--import', 'data:text/javascript,const _st=global.setTimeout;global.setTimeout=(f,n,...a)=>_st(f,n===5000?15:n,...a);'];
  const waited = await runRf(home, ['comment', 'ws/ser/p', 'Proceed', '--wait'], {}, fastPoll);
  assert.equal(waited.code, 0, waited.stderr);
  assert.match(waited.stdout, /Proposes in c3:\nSend quarterly update\nscope \{"action":"graph:sendMail"/);
  posted.length = 0;
  instGets = 0;

  const refused = await runRf(home, ['approve', 'ws/ser/p', 'c3'], {}, [], '');
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /c3 asks to approve this execution-policy scope:\n\{\n "action": "graph:sendMail"/);
  assert.match(refused.stderr, /c3 carries an execution-policy scope: confirm with --yes/);
  assert.equal(posted.length, 0, 'non-interactive approve without --yes must not post');

  const approvedScoped = await runRf(home, ['approve', 'ws/ser/p', 'c3', 'Looks good', '--yes'], {}, [], '');
  assert.equal(approvedScoped.code, 0, approvedScoped.stderr);
  assert.match(approvedScoped.stdout, /c3 asks to approve this execution-policy scope:/);
  assert.match(approvedScoped.stdout, /approved c3/);
  assert.deepEqual(posted.at(-1), { instance: 'inst1', id: 'c3', how: 'approve', text: 'Looks good', quiet: true });

  const approvedPlain = await runRf(home, ['approve', 'ws/ser/p', 'c4'], {}, [], '');
  assert.equal(approvedPlain.code, 0, approvedPlain.stderr);
  assert.equal(approvedPlain.stdout.trim(), 'approved c4');
  assert.deepEqual(posted.at(-1), { instance: 'inst1', id: 'c4', how: 'approve', quiet: true });
  assert.equal(instGets, 0, 'rf approve reads /files/.../log.jsonl without triggering GET /api/instances/:id');
});

test('non-JSON terminal views strip ANSI CSI/OSC and C0/C1 control chars while --json preserves raw text', async t => {
  const dirty = (tag: string) => `\r\x1b[2K${tag} start\x1b]52;c;YWJj\x07 middle\x1b]52;c;eHl6\x1b\\\x9b31m end`;
  const clean = (tag: string) => `${tag} start middle31m end`;
  const at = '2026-11-15T08:00:00.000Z';
  let waitPoll = 0;
  const srv = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') return void res.end(JSON.stringify({ email: 'carol@demo.test', role: 'user', can: [] }));
    if (req.url === '/api') return void res.end(JSON.stringify([{
      id: 'w1', name: 'ws', archived: false, manage: false, grants: [],
      series: [{
        id: 's1', name: 'ser', archived: false, owner: 'carol@demo.test',
        requests: [{ id: 'r1', from: 'bob@demo.test', at, label: 'lbl', who: 'carol@demo.test', text: dirty('req') }],
        wakes: [{ id: 'k1', at, from: 'agent', text: dirty('wake') }],
        instances: [{ id: 'inst1', label: 'lbl', status: 'open', owner: 'carol@demo.test', asks: [], wakes: [] }],
      }],
    }]));
    if (req.url === '/api/indexes') return void res.end(JSON.stringify([]));
    if (req.url === '/api/status') return void res.end(JSON.stringify({
      ownership: [],
      asks: [{ who: 'carol@demo.test', path: 'ws/ser/lbl', since: at, text: dirty('ask') }],
      noteNotices: [{ id: 'c2', path: 'ws/ser/lbl', kind: 'open', by: 'bob@demo.test', at, text: dirty('notice') }],
      requests: [{ id: 'r1', from: 'bob@demo.test', at, path: 'ws/ser', label: 'lbl', who: 'carol@demo.test', text: dirty('req') }],
      proposals: [],
      expired: [],
      running: [],
      queued: [],
      failed: [{ path: 'ws/ser/lbl', run: 1, at, error: dirty('fail') }],
    }));
    if (req.url === '/api/series/s1/notes') return void res.end(JSON.stringify([
      { seq: 1, at, by: 'bob@demo.test', text: dirty('note') },
    ]));
    if (req.url?.startsWith('/api/activity')) return void res.end(JSON.stringify([
      { path: 'ws/ser/lbl', entries: [{ at, by: 'agent', op: 'comment', text: dirty('act') }] },
    ]));
    if (req.method === 'POST' && req.url === '/api/messages') {
      waitPoll = 0;
      res.writeHead(200, { 'content-type': 'application/json', 'X-RF-Comment-Seq': '1' });
      return void res.end(JSON.stringify('ok'));
    }
    if (req.url === '/api/instances/inst1') {
      waitPoll++;
      const log: any[] = [
        { seq: 1, at, by: 'carol@demo.test', op: 'comment', thread: 'c1', text: 'go' },
        { seq: 2, at, by: 'agent', op: 'comment', thread: 'c1', ask: 'question', text: dirty('agent') },
      ];
      if (waitPoll >= 2) log.push({ seq: 3, at, by: 'server', op: 'done', run: 1, seen: 1, aborted: false, error: dirty('err') });
      return void res.end(JSON.stringify({
        doc: { status: 'open', items: [{ id: 'o1', kind: 'output', name: 'out', file: 'working/out.csv', headline: dirty('head') }] },
        owner: { by: 'carol@demo.test', consent: true },
        starts: true,
        run: null,
        queued: false,
        waiting: [{ who: 'carol@demo.test', seq: 2 }],
        log,
      }));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  const home = join(tmp, 'home-sanitize');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({
    url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok',
  }));

  const assertClean = (out: string, expected: string) => {
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(out), false, `unexpected control char in: ${JSON.stringify(out)}`);
    assert.ok(out.includes(expected), `expected ${JSON.stringify(expected)} in ${JSON.stringify(out)}`);
  };

  for (const [cmdArgs, expected, jsonCheck] of [
    [['waiting'], clean('ask'), (j: any) => j.find((r: any) => r.kind === 'ask').text === dirty('ask')],
    [['show', 'ws/ser/lbl'], clean('agent'), (j: any) => j.waiting[0].text === dirty('agent')],
    [['log', 'ws/ser/lbl'], clean('agent'), (j: any) => j.text === dirty('agent')],
    [['comment', 'ws/ser'], clean('note'), (j: any) => j[0].text === dirty('note')],
    [['wakes'], clean('wake'), (j: any) => j[0].wakes[0].text === dirty('wake')],
    [['status'], clean('ask'), (j: any) => j.asks[0].text === dirty('ask')],
    [['activity'], clean('act'), (j: any) => j[0].entries[0].text === dirty('act')],
  ] as const) {
    const txt = await runRf(home, cmdArgs);
    assert.equal(txt.code, 0, txt.stderr);
    assertClean(txt.stdout, expected);

    const js = await runRf(home, [...cmdArgs, '--json']);
    assert.equal(js.code, 0, js.stderr);
    const parsed = cmdArgs[0] === 'log' ? JSON.parse(js.stdout.trim().split('\n')[1]) : JSON.parse(js.stdout);
    assert.equal(jsonCheck(parsed), true, `raw JSON check failed for ${cmdArgs.join(' ')}`);
  }

  const fastPoll = ['--import', 'data:text/javascript,const _st=global.setTimeout;global.setTimeout=(f,n,...a)=>_st(f,n===5000?15:n,...a);'];
  const waited = await runRf(home, ['comment', 'ws/ser/lbl', 'go', '--wait'], {}, fastPoll);
  assert.equal(waited.code, 0, waited.stderr);
  assertClean(waited.stdout, clean('agent'));
  assertClean(waited.stdout, clean('err'));
});

test('people CLI hardening: --az --resource, --flag=value, login URL/stdin, and offline vs configured help errors', async t => {
  const seenAuth: string[] = [];
  const seenBrand: unknown[] = [];
  let status401 = false;
  const srv = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') {
      seenAuth.push(req.headers.authorization ?? '');
      if (status401) { res.statusCode = 401; return void res.end('unauthorized'); }
      return void res.end(JSON.stringify({ email: 'carol@demo.test', role: 'admin', can: [] }));
    }
    if (req.method === 'PUT' && req.url === '/brand') {
      seenBrand.push(JSON.parse(raw));
      return void res.end('ok');
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const port = (srv.address() as { port: number }).port;

  // 1. rf login without URL and non-loopback http:// rejection
  const offlineHome = join(tmp, 'home-hardening');
  mkdirSync(offlineHome, { recursive: true });
  const noUrl = await runRf(offlineHome, ['login']);
  assert.equal(noUrl.code, 1);
  assert.match(noUrl.stderr, /use rf login URL/);

  const badHttp = await runRf(offlineHome, ['login', 'http://example.com', 'tok']);
  assert.equal(badHttp.code, 1);
  assert.match(badHttp.stderr, /https:\/\/ off loopback/);

  // 2. --az --resource accepts api://<app> and bare client-id GUIDs, and rejects arbitrary URLs
  const mockAz = join(tmp, 'mock-az-hardening.sh');
  writeFileSync(mockAz, '#!/usr/bin/env bash\necho "az-tok"\n');
  chmodSync(mockAz, 0o755);
  for (const goodRes of ['api://rf-test-app', '11111111-2222-3333-4444-555555555555']) {
    const r = await runRf(offlineHome, ['login', `http://127.0.0.1:${port}`, '--az', `--resource=${goodRes}`], { RF_AZ_BIN: mockAz });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /signed in as carol@demo\.test \(az\)/);
  }
  for (const badRes of ['https://graph.microsoft.com', 'https://management.azure.com/', 'api://', '-bad']) {
    const r = await runRf(offlineHome, ['login', `http://127.0.0.1:${port}`, '--az', `--resource=${badRes}`], { RF_AZ_BIN: mockAz });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /invalid --resource for --az/);
  }

  // 3. --flag=value splits on first = and rejects inline values on boolean flags
  for (const badBool of [['ls', '--json=true'], ['ls', '--mine=1'], ['approve', 'w/s/i', 'c1', '--yes=true'], ['login', `http://127.0.0.1:${port}`, '--az=1']]) {
    const r = await runRf(carol.home, badBool);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /takes no value/);
  }

  // 4. rf login - reads token from stdin and accepts loopback http://localhost, http://127.0.0.1, http://[::1]
  const emptyStdin = await runRf(offlineHome, ['login', `http://127.0.0.1:${port}`, '-'], {}, [], '   \n');
  assert.equal(emptyStdin.code, 1);
  assert.match(emptyStdin.stderr, /empty token on stdin/);

  const stdinLogin = await runRf(offlineHome, ['login', `http://127.0.0.1:${port}`, '-'], {}, [], 'stdin-tok-123\n');
  assert.equal(stdinLogin.code, 0, stdinLogin.stderr);
  assert.equal(seenAuth.at(-1), 'Bearer stdin-tok-123');
  assert.deepEqual(JSON.parse(readFileSync(join(offlineHome, '.config', 'rollforward.json'), 'utf8')), {
    url: `http://127.0.0.1:${port}`, token: 'stdin-tok-123',
  });

  const localhostLogin = await runRf(offlineHome, ['login', `http://localhost:${port}`, 'tok-local']);
  assert.equal(localhostLogin.code, 0, localhostLogin.stderr);

  const v6Srv = createHttpServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ email: 'carol@demo.test' })));
  const v6Up = await new Promise<boolean>(ok => {
    v6Srv.once('error', () => ok(false));
    v6Srv.listen(0, '::1', () => ok(true));
  });
  if (v6Up) {
    t.after(() => v6Srv.close());
    const v6Port = (v6Srv.address() as { port: number }).port;
    const v6Login = await runRf(offlineHome, ['login', `http://[::1]:${v6Port}`, 'tok-v6']);
    assert.equal(v6Login.code, 0, v6Login.stderr);
  } else {
    const v6Blocked = await runRf(offlineHome, ['login', 'http://[::1]:1', 'tok-v6']);
    assert.equal(v6Blocked.code, 1);
    assert.doesNotMatch(v6Blocked.stderr, /https:\/\/ off loopback/);
  }

  // Re-point offlineHome back to IPv4 stub and verify --flag=value splits on first =
  writeFileSync(join(offlineHome, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok' }));
  const brandEq = await runRf(offlineHome, ['brand', '--text=a=b=c']);
  assert.equal(brandEq.code, 0, brandEq.stderr);
  assert.deepEqual(seenBrand.at(-1), { text: 'a=b=c' });

  // 5. Offline help works without a config; configured rf / rf help / unknown command propagates /me 401
  const notSignedInHome = join(tmp, 'home-not-signed-in');
  mkdirSync(notSignedInHome, { recursive: true });
  const offlineBare = await runRf(notSignedInHome, []);
  assert.equal(offlineBare.code, 0, offlineBare.stderr);
  assert.match(offlineBare.stdout, /rf login URL/);

  const offlineHelp = await runRf(notSignedInHome, ['help']);
  assert.equal(offlineHelp.code, 0, offlineHelp.stderr);
  assert.match(offlineHelp.stdout, /rollforward runs a team's recurring work/);

  const offlineHelpCmd = await runRf(notSignedInHome, ['help', 'show']);
  assert.equal(offlineHelpCmd.code, 0, offlineHelpCmd.stderr);
  assert.match(offlineHelpCmd.stdout, /rf show PATH/);

  status401 = true;
  for (const args of [[], ['help'], ['help', 'show'], ['nosuchcommand']]) {
    const r = await runRf(offlineHome, args);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /GET \/me: 401/);
  }
});

test('rf site set --url sends same-host URL update and rf logins shows honest keepalive status', async t => {
  const patches: { url: string; body: any }[] = [];
  let can: string[] = ['keepalive'];
  let grants: any[] = [];
  const srv = createHttpServer(async (req, res) => {
    const body = await new Promise<string>(ok => {
      let s = '';
      req.on('data', d => { s += d; });
      req.on('end', () => ok(s));
    });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') return void res.end(JSON.stringify({ email: 'alice@demo.test', name: 'Alice', role: 'user', can, brand: {} }));
    if (req.url === '/grants') return void res.end(JSON.stringify(grants));
    if (req.url === '/logins') return void res.end(JSON.stringify([{
      id: 'web:portal', kind: 'website', name: 'portal', since: '2026-12-01T00:00:00Z',
      keepalive: '2099-01-01T00:00:00Z', offers: [{ id: 'web:portal', name: 'portal' }], missing: [],
    }]));
    if (req.method === 'PATCH' && req.url === '/websites/portal') {
      patches.push({ url: req.url, body: JSON.parse(body) });
      return void res.end('"ok"');
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const home = join(tmp, 'home-site-url-cli');
  mkdirSync(join(home, '.config'), { recursive: true });
  const port = (srv.address() as { port: number }).port;
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok' }));

  const s = await runRf(home, ['site', 'set', 'portal', '--url', 'https://portal.test/jde/E1Menu.maf']);
  assert.equal(s.code, 0, s.stderr);
  assert.deepEqual(patches, [{ url: '/websites/portal', body: { url: 'https://portal.test/jde/E1Menu.maf' } }]);

  // keepalive cap present, NO approved grant -> paused
  const lPaused = await runRf(home, ['logins']);
  assert.equal(lPaused.code, 0, lPaused.stderr);
  assert.match(lPaused.stdout, /keepalive paused until workspace access is approved/);
  assert.doesNotMatch(lPaused.stdout, /kept alive until/);

  // grant for someone else doesn't unlock keepalive for me
  grants = [{ id: 'g0', person: 'bob@demo.test', site: 'portal', state: 'approved' }];
  const lOther = await runRf(home, ['logins']);
  assert.match(lOther.stdout, /keepalive paused until workspace access is approved/);

  // approved grant for me -> active keepalive shown
  grants = [{ id: 'g1', person: 'alice@demo.test', site: 'portal', state: 'approved' }];
  const lActive = await runRf(home, ['logins']);
  assert.match(lActive.stdout, /kept alive until/);

  // no keepalive cap even with approved grant -> paused (requires keepalive access)
  can = [];
  const lNoCap = await runRf(home, ['logins']);
  assert.match(lNoCap.stdout, /keepalive paused \(requires keepalive access\)/);
});

test('rf logins uses server-provided keepaliveState without calling /grants or /me (S4-05)', async t => {
  let grantHits = 0;
  let state: 'active' | 'no-grant' | 'no-capability' = 'active';
  const srv = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/grants' || req.url === '/me') {
      grantHits++;
      res.statusCode = 503;
      return void res.end('verification only');
    }
    if (req.url === '/logins') {
      return void res.end(JSON.stringify([{
        id: 'web:portal', kind: 'website', name: 'portal', since: '2026-12-01T00:00:00Z',
        keepalive: '2099-01-01T00:00:00Z', keepaliveState: state, offers: [{ id: 'web:portal', name: 'portal' }], missing: [],
      }]));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const home = join(tmp, 'home-logins-nographs');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok' }));

  const r1 = await runRf(home, ['logins']);
  assert.equal(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, /kept alive until/);
  state = 'no-grant';
  const r2 = await runRf(home, ['logins']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /keepalive paused until workspace access is approved/);
  state = 'no-capability';
  const r3 = await runRf(home, ['logins']);
  assert.equal(r3.code, 0, r3.stderr);
  assert.match(r3.stdout, /keepalive paused \(requires keepalive access\)/);
  assert.equal(grantHits, 0, 'rf logins must not hit /grants or /me when keepaliveState is supplied');
});

test('rf logins omits kept alive note for expired logins even when keepalive deadline is in the future (R2-S3-P2)', async t => {
  const srv = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/logins') {
      return void res.end(JSON.stringify([{
        id: 'web:portal', kind: 'website', name: 'portal', since: '2026-12-01T00:00:00Z',
        expired: true, keepalive: '2099-01-01T00:00:00Z', keepaliveState: 'active',
        offers: [{ id: 'web:portal', name: 'portal' }], missing: [],
      }]));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const home = join(tmp, 'home-logins-expired');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok' }));
  const r = await runRf(home, ['logins']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /expired:/);
  assert.doesNotMatch(r.stdout, /kept alive until/);
});

test('rf pull skips instance-root session/browser (preserving working/browser and session-named series), rf cat streams, rf log --follow handles /delta + 405 + reset + corrected, and rf activity formats dismiss', async t => {
  const fileQueries: string[] = [];
  let deltaMode: 'delta' | 'reset' | '405' = 'delta';
  let deltaHits = 0, fullGets = 0;
  const at = '2026-12-10T08:00:00.000Z';
  const srv = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url!, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/me') return void res.end(JSON.stringify({ email: 'carol@demo.test', role: 'user', can: [] }));
    if (u.pathname === '/api') return void res.end(JSON.stringify([{
      id: 'w1', name: 'ws', archived: false, series: [{
        id: 's1', name: 'session', archived: false, owner: 'carol@demo.test', requests: [], wakes: [],
        instances: [{ id: 'inst1', label: 'p', status: 'open', owner: 'carol@demo.test', asks: [], wakes: [] }],
      }],
    }]));
    if (u.pathname === '/api/activity') {
      return void res.end(JSON.stringify([{
        path: 'ws/session/p',
        entries: [{ at, by: 'carol@demo.test', op: 'dismiss', on: 4, text: 'stale ask' }],
      }]));
    }
    if (u.pathname === '/api/files') {
      fileQueries.push(u.search);
      const ex = new Set(u.searchParams.getAll('exclude'));
      const reqPath = u.searchParams.get('path') ?? '';
      const all = [
        { path: 'ws/session/p/log.jsonl', size: 12, mtime: at, url: '/files/inst1/log.jsonl' },
        { path: 'ws/session/p/working/browser/report.txt', size: 11, mtime: at, url: '/files/inst1/working/browser/report.txt' },
        { path: 'ws/session/p/session/run1.jsonl', size: 10, mtime: at, url: '/files/inst1/session/run1.jsonl' },
        { path: 'ws/session/p/browser/shot1.jpg', size: 8, mtime: at, url: '/files/inst1/browser/shot1.jpg' },
      ];
      return void res.end(JSON.stringify(all.filter(f => {
        if (reqPath && f.path !== reqPath && !f.path.startsWith(reqPath + '/')) return false;
        const top = f.path.split('/')[3];
        const targetTop = reqPath.split('/')[3] ?? '';
        return !(ex.has(top) && top !== targetTop);
      })));
    }
    if (u.pathname.startsWith('/files/inst1/')) {
      res.setHeader('content-type', 'application/octet-stream');
      return void res.end(
        u.pathname.endsWith('log.jsonl') ? 'hello-stream'
        : u.pathname.endsWith('report.txt') ? 'nested-keep'
        : u.pathname.endsWith('run1.jsonl') ? 'session-ok'
        : 'shot-bytes',
      );
    }
    if (u.pathname === '/api/instances/inst1') {
      fullGets++;
      const log: any[] = [{ seq: 1, at, by: 'carol@demo.test', op: 'create' }];
      if (fullGets >= 2) {
        log.push(
          { seq: 1, at, by: 'carol@demo.test', op: 'corrected', inst: 'other', text: 'sibling outcome' },
          { seq: 2, at, by: 'carol@demo.test', op: 'comment', text: 'fallback after reset or 405' },
        );
      }
      return void res.end(JSON.stringify({ doc: { rev: 1, status: 'open', items: [] }, log }));
    }
    if (u.pathname === '/api/instances/inst1/delta') {
      deltaHits++;
      if (deltaMode === '405') { res.statusCode = 405; return void res.end('POST only'); }
      if (deltaMode === 'reset') return void res.end(JSON.stringify({ reset: true }));
      return void res.end(JSON.stringify({
        reset: false,
        afterCount: Number(u.searchParams.get('afterCount')),
        entries: deltaHits === 1 ? [{ seq: 2, at, by: 'carol@demo.test', op: 'comment', text: 'streamed via delta' }] : [],
      }));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const home = join(tmp, 'home-stage2e');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok' }));

  // 1. rf activity formats op: dismiss cleanly
  const act = await runRf(home, ['activity']);
  assert.equal(act.code, 0, act.stderr);
  assert.match(act.stdout, /carol@demo\.test  dismisses c4: stale ask/);

  // 2. rf cat streams remote file via f.url
  const catRes = await runRf(home, ['cat', 'ws/session/p/working/browser/report.txt']);
  assert.equal(catRes.code, 0, catRes.stderr);
  assert.equal(catRes.stdout, 'nested-keep');

  // 3. rf pull skips ONLY instance-root session/ and browser/ (preserving session-named series & working/browser/*),
  //    --delete preserves previously pulled local session/, direct PATH/session targeting pulls session/, and --all pulls everything.
  const dest1 = join(tmp, 'pull-default'), dest2 = join(tmp, 'pull-all'), dest3 = join(tmp, 'pull-direct-session');
  const p1 = await runRf(home, ['pull', 'ws/session/p/', dest1]);
  assert.equal(p1.code, 0, p1.stderr);
  assert.equal(readFileSync(join(dest1, 'log.jsonl'), 'utf8'), 'hello-stream');
  assert.equal(readFileSync(join(dest1, 'working', 'browser', 'report.txt'), 'utf8'), 'nested-keep');
  assert.equal(existsSync(join(dest1, 'session')), false);
  assert.equal(existsSync(join(dest1, 'browser')), false);
  assert.match(fileQueries.at(-1)!, /exclude=session/);
  assert.match(fileQueries.at(-1)!, /exclude=browser/);

  // Pull --all into dest1, then pull again with --delete (without --all): local session/ and browser/ are preserved!
  const pAll = await runRf(home, ['pull', 'ws/session/p/', dest1, '--all']);
  assert.equal(pAll.code, 0, pAll.stderr);
  assert.equal(readFileSync(join(dest1, 'session', 'run1.jsonl'), 'utf8'), 'session-ok');
  assert.equal(readFileSync(join(dest1, 'browser', 'shot1.jpg'), 'utf8'), 'shot-bytes');
  const pDel = await runRf(home, ['pull', 'ws/session/p/', dest1, '--delete']);
  assert.equal(pDel.code, 0, pDel.stderr);
  assert.equal(existsSync(join(dest1, 'session', 'run1.jsonl')), true, '--delete preserves default-excluded local session/');
  assert.equal(existsSync(join(dest1, 'browser', 'shot1.jpg')), true, '--delete preserves default-excluded local browser/');

  // Direct targeting of PATH/session pulls session/ even without --all
  const pDirect = await runRf(home, ['pull', 'ws/session/p/session/', dest3]);
  assert.equal(pDirect.code, 0, pDirect.stderr);
  assert.equal(readFileSync(join(dest3, 'run1.jsonl'), 'utf8'), 'session-ok');

  // Pulling parent '/' preserves series named 'session' and working/browser/* while omitting instance-root session/ & browser/
  const pRoot = await runRf(home, ['pull', '/', dest2]);
  assert.equal(pRoot.code, 0, pRoot.stderr);
  assert.equal(readFileSync(join(dest2, 'ws', 'session', 'p', 'working', 'browser', 'report.txt'), 'utf8'), 'nested-keep');
  assert.equal(existsSync(join(dest2, 'ws', 'session', 'p', 'session')), false);

  // 4. rf log --follow polls /delta, AND gracefully falls back on HTTP 405 without crashing (and handles corrected seq)
  const followUntil = async (want: string, extraArgs: string[] = []) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'rf-people.ts'), 'log', 'ws/session/p', '--follow', ...extraArgs], {
      env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') },
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => { child.kill(); fail(new Error(`timed out waiting for ${want}: out=${out} err=${err}`)); }, 8000);
      child.on('exit', code => { if (!out.includes(want)) { clearTimeout(timer); fail(new Error(`exited ${code}: out=${out} err=${err}`)); } });
      child.stdout.on('data', () => { if (out.includes(want)) { clearTimeout(timer); child.kill(); ok(); } });
    });
    return out;
  };
  await followUntil('streamed via delta');
  assert.ok(deltaHits >= 1);

  deltaMode = '405';
  fullGets = 0;
  const out405 = await followUntil('fallback after reset or 405');
  assert.match(out405, /sibling outcome/, 'corrected entry with low sibling seq still printed on fallback');
});

test('rf dismiss posts quiet how:dismiss to /api/messages, prints confirmation or --json, rejects unknown/wake/wait/invalid flags, handles --, and works end-to-end against live server', async t => {
  const posted: unknown[] = [];
  let plain200 = false;
  const srvMock = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url!, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/me') return void res.end(JSON.stringify({ email: 'carol@demo.test', role: 'user', can: [] }));
    if (u.pathname === '/api') return void res.end(JSON.stringify([{
      id: 'w1', name: 'ws', archived: false, series: [{
        id: 's1', name: 'ser', archived: false, owner: 'carol@demo.test', requests: [], wakes: [],
        instances: [{ id: 'inst1', label: 'p', status: 'open', owner: 'carol@demo.test', asks: [], wakes: [] }],
      }],
    }]));
    if (req.method === 'POST' && u.pathname === '/api/messages') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      posted.push(body);
      if (plain200) { res.setHeader('content-type', 'text/plain'); return void res.end('ok'); }
      return void res.end(JSON.stringify({ ok: true, id: body.id, seq: 9 }));
    }
    res.statusCode = 404; res.end('not found');
  });
  await new Promise<void>(ok => srvMock.listen(0, '127.0.0.1', ok));
  t.after(() => { srvMock.closeAllConnections?.(); srvMock.close(); });
  const home = join(tmp, 'home-dismiss-cli');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(srvMock.address() as { port: number }).port}`, token: 'tok' }));

  const ok1 = await runRf(home, ['dismiss', 'ws/ser/p', 'c4', 'No longer needed']);
  assert.equal(ok1.code, 0, ok1.stderr);
  assert.equal(ok1.stdout.trim(), 'dismissed c4');
  assert.deepEqual(posted[0], { instance: 'inst1', id: 'c4', how: 'dismiss', text: 'No longer needed' });

  // POSIX -- allows dash-prefixed TEXT, and plain-text 200 succeeds without --json.
  plain200 = true;
  const okDash = await runRf(home, ['dismiss', 'ws/ser/p', 'c6', '--', '-- duplicate']);
  assert.equal(okDash.code, 0, okDash.stderr);
  assert.equal(okDash.stdout.trim(), 'dismissed c6');
  assert.deepEqual(posted[1], { instance: 'inst1', id: 'c6', how: 'dismiss', text: '-- duplicate' });
  plain200 = false;

  const okJson = await runRf(home, ['dismiss', 'ws/ser/p', 'c5', '--json']);
  assert.equal(okJson.code, 0, okJson.stderr);
  assert.deepEqual(JSON.parse(okJson.stdout), { ok: true, id: 'c5', seq: 9 });
  assert.deepEqual(posted[2], { instance: 'inst1', id: 'c5', how: 'dismiss' });

  // Reject --wake, --wait, unknown/dry-run flags (NEVER silently executing!), and invalid comment ids.
  const countBeforeBad = posted.length;
  for (const badArgs of [
    ['dismiss', 'ws/ser/p', 'c4', '--wake'],
    ['dismiss', 'ws/ser/p', 'c4', '--wait'],
    ['dismiss', 'ws/ser/p', 'c4', '--dry-run'],
    ['dismiss', 'ws/ser/p', 'c4', '-n'],
    ['dismiss', 'ws/ser/p', 'c4', '--yes'],
    ['dismiss', 'ws/ser/p', 'c4', '--quiet', 'false'],
    ['dismiss', 'ws/ser/p', 'c4', '--text', 'hi'],
    ['dismiss', 'ws/ser/p', 'n4'],
    ['dismiss', 'ws/ser/p', 'c0'],
    ['dismiss', 'ws/ser/p', '5'],
  ]) {
    const r = await runRf(home, badArgs);
    assert.notEqual(r.code, 0, `expected failure for ${badArgs.join(' ')}`);
  }
  assert.equal(posted.length, countBeforeBad, 'rejected flags/ids must never send POST /api/messages');

  const help = await runRf(home, ['help', 'dismiss']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /rf dismiss PATH cN \[TEXT\] \[--json\]/);

  // Live HTTP integration against real src/server.ts (larkfield/Bank pack/DismissLive):
  const livePath = 'larkfield/Bank pack/DismissLive';
  const waitBefore = await runRf(carol.home, ['waiting']);
  assert.equal(waitBefore.code, 0, waitBefore.stderr);
  assert.match(waitBefore.stdout, /DismissLive/);
  const showBefore = await runRf(carol.home, ['show', livePath]);
  assert.equal(showBefore.code, 0, showBefore.stderr);
  assert.match(showBefore.stdout, /c2.*Live dismiss question\?/);

  // Non-owner bob gets 403
  const bobFail = await runRf(bob.home, ['dismiss', livePath, 'c2']);
  assert.equal(bobFail.code, 1);
  assert.match(bobFail.stderr, /only the series owner/i);

  // Owner carol dismisses cleanly
  const carolOk = await runRf(carol.home, ['dismiss', livePath, 'c2', 'Handled offline']);
  assert.equal(carolOk.code, 0, carolOk.stderr);
  assert.equal(carolOk.stdout.trim(), 'dismissed c2');

  // Cleared from rf waiting & rf show, recorded in rf activity, and duplicate fails 409
  const waitAfter = await runRf(carol.home, ['waiting']);
  assert.equal(waitAfter.stdout.includes('DismissLive'), false);
  const showAfter = await runRf(carol.home, ['show', livePath]);
  assert.equal(showAfter.stdout.includes('Live dismiss question?'), false);
  const actAfter = await runRf(carol.home, ['activity', livePath]);
  assert.match(actAfter.stdout, /carol@demo\.test  dismisses c2: Handled offline/);
  const dupFail = await runRf(carol.home, ['dismiss', livePath, 'c2']);
  assert.equal(dupFail.code, 1);
  assert.match(dupFail.stderr, /dismissed already/i);
});






