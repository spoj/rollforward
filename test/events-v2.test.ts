import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idp } from './idp.ts';

// /api/events?v=2 (server.ts events()): each instance's change comes with its sidebar row as the person sees it, so a page need not
// ask for its summary; the stream the CLI and older pages read, without v=2, names the id alone, as ever.
const admin = 'admin@demo.test', bob = 'bob@demo.test', carol = 'carol@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-events-v2-')), root = join(tmp, 'data');
let proc: ChildProcess, base: string, entra: Awaited<ReturnType<typeof idp>>;
const cookies: Record<string, string> = {};
const call = (method: string, path: string, body?: unknown, who = admin) =>
  fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });
const json = async (method: string, path: string, body?: unknown, who = admin) => {
  const r = await call(method, path, body, who);
  assert.equal(r.status, 200, `${method} ${path}: ${r.status} ${await r.clone().text()}`);
  return r.json();
};
const listen = async (who: string, v2: boolean) => {
  const r = await fetch(`${base}/api/events${v2 ? '?v=2' : ''}`, { headers: { cookie: cookies[who] } }), reader = r.body!.getReader(), got: string[] = [];
  (async () => { for (let c; !(c = await reader.read()).done;) got.push(new TextDecoder().decode(c.value)); })().catch(() => {});
  const data = () => got.join('').split('\n\n').filter(m => m.startsWith('data: ')).map(m => m.slice(6));
  return { data, stop: () => reader.cancel() };
};
const until = async (what: string, ok: () => boolean) => {
  for (let waited = 0; !ok(); waited += 50) {
    if (waited > 10_000) throw new Error(`never saw ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
};
let space = '', inst = '';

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
  for (const who of [admin, bob, carol]) cookies[who] = (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  await json('POST', '/api/workspaces', { name: 'Events' });
  space = (await json('GET', '/api')).find((w: { name: string }) => w.name === 'Events').id;
  assert.equal((await call('PUT', `/api/workspaces/${space}`, { members: [bob] })).status, 200);
  await json('POST', '/api/series', { workspace: space, single: true, logins: [], autonomous: false });
  inst = (await json('GET', '/api')).find((w: { id: string }) => w.id === space).series[0].instances[0].id;
});

after(async () => {
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("with v=2 an instance's change carries its row as each person sees it, which /summary would have said; without, the id alone", async () => {
  const [v1, mine, bobs, carols] = [await listen(admin, false), await listen(admin, true), await listen(bob, true), await listen(carol, true)];
  try {
    assert.equal((await call('POST', `/api/instances/${inst}/react`, { up: true })).status, 200);
    await until('the v2 event', () => mine.data().some(d => d.startsWith('{') && JSON.parse(d).id === inst));
    await until("bob's v2 event", () => bobs.data().some(d => d.startsWith('{') && JSON.parse(d).id === inst));
    await until('the v1 event', () => v1.data().includes(inst));
    assert.ok(!v1.data().some(d => d.startsWith('{')), 'the stream without v=2 is as it was');
    for (const [who, stream] of [[admin, mine], [bob, bobs]] as const) {
      const sent = stream.data().map(d => JSON.parse(d)).findLast(e => e.id === inst);
      assert.deepEqual(sent.summary, await json('GET', `/api/instances/${inst}/summary`, undefined, who), `${who}'s row is the summary they'd ask for`);
    }
    assert.ok(!carols.data().some(d => d.includes(inst)), "carol isn't in the workspace");
    assert.equal((await call('PUT', `/api/workspaces/${space}`, { name: 'Events renamed' })).status, 200);
    await until('the tree event', () => mine.data().some(d => d === '{"id":"tree"}'));
  } finally {
    for (const s of [v1, mine, bobs, carols]) s.stop();
  }
});

test('v2 refreshes the viewer’s groups and drops a queued row after workspace access is lost', async () => {
  const group = '00000000-0000-0000-0000-000000000001';
  entra.who.groups[bob] = [group];
  assert.equal((await entra.signIn(base, bob)).status, 302);
  assert.equal((await call('PUT', `/api/workspaces/${space}`, { members: [group] })).status, 200);
  const stream = await listen(bob, true);
  try {
    assert.equal((await call('POST', `/api/instances/${inst}/react`, { up: false })).status, 200);
    entra.who.groups[bob] = [];
    assert.equal((await entra.signIn(base, bob)).status, 302);
    await until('the tree event', () => stream.data().some(d => d === '{"id":"tree"}'));
    assert.ok(stream.data().every(d => JSON.parse(d).id !== inst));
  } finally {
    await stream.stop();
  }
});

test('both event streams end when the viewer is signed out', async () => {
  const streams = await Promise.all([false, true].map(async v2 => {
    const res = await fetch(`${base}/api/events${v2 ? '?v=2' : ''}`, { headers: { cookie: cookies[bob] }, signal: AbortSignal.timeout(3000) });
    assert.equal(res.status, 200);
    return res;
  }));
  assert.equal((await call('PUT', `/users/${bob}`, { signout: true })).status, 200);
  assert.deepEqual(await Promise.all(streams.map(r => r.text())), ['', '']);
});
