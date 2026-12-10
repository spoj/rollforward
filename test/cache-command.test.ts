import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idp } from './idp.ts';

// rf cache (server.ts /cache): admins see what the server keeps in memory, check what someone's sidebar costs, cached against
// afresh, without seeing what it shows, and verify the caches against their sources.
const admin = 'admin@demo.test', bob = 'bob@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-cache-cmd-')), root = join(tmp, 'data');
let proc: ChildProcess, base: string, entra: Awaited<ReturnType<typeof idp>>;
const cookies: Record<string, string> = {};
const call = (method: string, path: string, body?: unknown, who = admin) =>
  fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });
const json = async (method: string, path: string, body?: unknown, who = admin) => {
  const r = await call(method, path, body, who);
  assert.equal(r.status, 200, `${method} ${path}: ${r.status} ${await r.clone().text()}`);
  return r.json();
};
let space = '';

before(async () => {
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const env = { ...process.env, ...entra.env(base), RF_ADMINS: admin, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_SCRATCH: join(tmp, 'scratch') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  proc.stderr!.on('data', d => { errors += d; });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.once('exit', code => fail(new Error(`server exited ${code}: ${errors}`)));
  });
  for (const who of [admin, bob]) cookies[who] = (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  await json('POST', '/api/workspaces', { name: 'Larkfield secret plans' });
  space = (await json('GET', '/api')).find((w: { name: string }) => w.name === 'Larkfield secret plans').id;
  assert.equal((await call('PUT', `/api/workspaces/${space}`, { members: [bob] })).status, 200);
  for (let i = 0; i < 3; i++) await json('POST', '/api/series', { workspace: space, single: true, logins: [], autonomous: false });
});

after(async () => {
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('only admins see or check the caches', async () => {
  for (const [method, path, body] of [['GET', '/cache'], ['POST', '/cache/check', { email: admin }], ['POST', '/cache/verify', {}]] as const)
    assert.equal((await call(method, path, body, bob)).status, 403, `${method} ${path}`);
  const r = await json('GET', '/cache');
  assert.ok(r.indexes.series >= 1 && r.indexes.instances >= 3, JSON.stringify(r.indexes));
  assert.ok(r.views.some((v: { name: string }) => v.name === 'tree.json'), 'the tree is a view');
  assert.ok(r.memory.rss > 0);
});

test("a check computes someone's sidebar as they see it, cached and afresh, and says what it costs, never what it shows", async () => {
  const r = await json('POST', '/cache/check', { email: bob, threshold: 5000 });
  assert.deepEqual([r.as, r.role, r.sees.workspaces, r.sees.series, r.sees.instances], [bob, 'user', 1, 3, 3]);
  const api = r.endpoints.find((e: { path: string }) => e.path === '/api');
  assert.equal(api.agrees, true, `cached and afresh differ at ${api.differsAt}`);
  assert.equal(api.slow, false);
  assert.ok(api.freshParses >= api.parses, 'afresh parses at least as much as from the caches');
  assert.ok(r.endpoints.some((e: { path: string }) => e.path === '/api/status'));
  assert.ok(!JSON.stringify(r).includes('Larkfield'), "no name of what bob sees reaches the admin");
  assert.equal((await call('POST', '/cache/check', { email: 'nobody@demo.test' })).status, 404);
  assert.equal((await call('POST', '/cache/check', { email: bob, threshold: -1 })).status, 400);
  const log = readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(log.some(e => e.op === 'cache check' && e.by === admin && e.as === bob), 'the system log says who checked whom');
});

test('the caches keep agreeing with what they are made from as things change', async () => {
  await json('POST', '/api/series', { workspace: space, single: true, logins: [], autonomous: false });
  assert.equal((await call('PUT', `/api/workspaces/${space}`, { name: 'Renamed' })).status, 200);
  const r = await json('POST', '/cache/check', { email: bob });
  assert.equal(r.sees.series, 4, 'the new task shows at once');
  assert.equal(r.endpoints[0].agrees, true, `differs at ${r.endpoints[0].differsAt}`);
  const v = await json('POST', '/cache/verify', {});
  assert.deepEqual(v, { agrees: true, differs: [] });
});

test('/api/status excludes asks and failures from archived series and workspaces', async () => {
  const created = await json('POST', '/api/series', { workspace: space, name: 'ArchStatus', logins: [], autonomous: false });
  const inst = await json('POST', `/api/series/${created.id}`, { label: '2026-12' });
  assert.equal((await call('POST', `/api/instances/${inst.id}/comment`, { text: 'Need help', quiet: true })).status, 200);
  assert.equal((await call('PUT', `/api/series/${created.id}`, { archived: true })).status, 200);
  const st = await json('GET', '/api/status');
  assert.equal(st.asks.some((a: { path: string }) => a.path.includes('ArchStatus')), false);
  assert.equal(st.failed.some((f: { path: string }) => f.path.includes('ArchStatus')), false);
  assert.equal(st.queued.some((q: { path: string }) => q.path.includes('ArchStatus')), false);
  const r = await json('POST', '/cache/check', { email: bob });
  assert.equal(r.endpoints[0].agrees, true, `differs at ${r.endpoints[0].differsAt}`);
});

test('quiet dismiss keeps /cache/check (activeAt, unread, enriched asks) and /cache/verify in agreement', async () => {
  const { initSystem, saveTree, writeJson } = await import('../src/system.ts');
  const { createInstance, openStore } = await import('../src/store.ts');
  const { ownSeries } = await import('./owner-fixture.ts');
  const subTmp = mkdtempSync(join(tmpdir(), 'rf-cache-dismiss-')), subRoot = join(subTmp, 'data');
  const subProbe = createServer();
  await new Promise<void>(ok => subProbe.listen(0, '127.0.0.1', ok));
  const subPort = (subProbe.address() as { port: number }).port;
  await new Promise<void>(ok => subProbe.close(() => ok()));
  const subBase = `http://127.0.0.1:${subPort}`;
  const subEntra = await idp();
  let subProc: ChildProcess | undefined;
  try {
    initSystem(subRoot);
    openStore(subRoot);
    saveTree({ workspaces: { w: { name: 'CacheWs', owners: [admin], members: [bob] } }, series: { s: { name: 'DismissCache', workspace: 'w' } } });
    writeJson('users.json', { [admin]: { role: 'admin', name: 'Admin' }, [bob]: { role: 'user', name: 'Bob' } });
    ownSeries('s', admin, [], false);
    const inst = createInstance('s', '2026-12', admin);
    const q = inst.append('agent', 'comment', { thread: 'c2', text: 'Question line 1\nLine 2', ask: 'question', run: 1, authorityOwner: admin, authorityEpoch: 1 });
    inst.append('agent', 'comment', { thread: 'c3', text: 'Proposal line 1', ask: 'proposal', run: 1, authorityOwner: admin, authorityEpoch: 1 });
    inst.syncLog();

    const env = { ...process.env, ...subEntra.env(subBase), RF_ADMINS: admin, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_SCRATCH: join(subTmp, 'scratch') };
    for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
    subProc = spawn(process.execPath, ['src/server.ts', subRoot, String(subPort)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((ok, fail) => {
      subProc!.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
      subProc!.once('exit', code => fail(new Error(`sub-server exited ${code}`)));
    });
    const ck = async (who: string) => (await subEntra.signIn(subBase, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const [ac, bc] = [await ck(admin), await ck(bob)];
    const req = (m: string, p: string, b?: unknown, c = ac) => fetch(subBase + p, { method: m, headers: { cookie: c }, ...(b !== undefined && { body: JSON.stringify(b) }) });

    // Bob views the instance to set his seen watermark before dismiss.
    assert.equal((await req('GET', `/api/instances/${inst.id}`, undefined, bc)).status, 200);
    const rowBefore = (await (await req('GET', '/api', undefined, ac)).json())[0].series[0].instances[0];
    assert.equal(rowBefore.asks.length, 2);
    assert.equal(rowBefore.asks[0].excerpt, 'Question line 1');

    // Warm vs fresh /cache/check agreement BEFORE dismiss (with non-empty enriched asks).
    for (const who of [admin, bob]) {
      const r = await (await req('POST', '/cache/check', { email: who })).json();
      assert.equal(r.endpoints[0].agrees, true, `before dismiss (${who}) differs at ${r.endpoints[0].differsAt}`);
    }

    // Quietly dismiss q via HTTP API.
    const dRes = await req('POST', '/api/messages', { instance: inst.id, id: `c${q.seq}`, how: 'dismiss' });
    assert.equal(dRes.status, 200);

    // Active timestamp did not advance, Bob stayed unread=false, and cached vs fresh agree 100%!
    const rowAfterAdmin = (await (await req('GET', '/api', undefined, ac)).json())[0].series[0].instances[0];
    const rowAfterBob = (await (await req('GET', '/api', undefined, bc)).json())[0].series[0].instances[0];
    assert.equal(rowAfterAdmin.active, rowBefore.active);
    assert.equal(rowAfterAdmin.asks.length, 1);
    assert.equal(rowAfterBob.unread, false);
    for (const who of [admin, bob]) {
      const r = await (await req('POST', '/cache/check', { email: who })).json();
      assert.equal(r.endpoints[0].agrees, true, `after dismiss (${who}) differs at ${r.endpoints[0].differsAt}`);
    }
    const v = await (await req('POST', '/cache/verify', {})).json();
    assert.deepEqual(v, { agrees: true, differs: [] });
  } finally {
    if (subProc?.exitCode === null) { subProc.kill('SIGTERM'); await once(subProc, 'exit'); }
    subEntra.close();
    rmSync(subTmp, { recursive: true, force: true });
  }
});
