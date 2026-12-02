import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idp } from './idp.ts';

const tmp = mkdtempSync(join(tmpdir(), 'rf-server-')), root = join(tmp, 'data');
const admin = 'admin@demo.test', bob = 'bob@demo.test';
const group = '00000000-0000-0000-0000-000000000001';
const log = join(root, '.rf', 'log.jsonl');
let entra: Awaited<ReturnType<typeof idp>>, proc: ChildProcess, base: string, cookie: string, errors = '';
const call = (method: string, path: string, body?: object, session = cookie) => fetch(base + path, { method, headers: { cookie: session }, body: JSON.stringify(body) });
const json = async (method: string, path: string, body?: object) => {
  const res = await call(method, path, body);
  const text = await res.text();
  assert.equal(res.status, 200, `${method} ${path}: ${text}`);
  return res.headers.get('content-type') === 'application/json' ? JSON.parse(text) : text;
};

before(async () => {
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const env = { ...process.env, ...entra.env(base), HOME: tmp, RF_ADMINS: admin, RF_AUTO_PROVISION: '1', RF_HOST: '127.0.0.1', RF_MAX_RUNS: '0', RF_SCRATCH: join(tmp, 'scratch') };
  for (const k of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[k];
  proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr!.on('data', d => { errors += d; });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.once('exit', code => fail(new Error(`server exited ${code}: ${errors}`)));
  });
  cookie = (await entra.signIn(base, admin)).headers.getSetCookie()[0].split(';')[0];
});

after(async () => {
  if (proc?.exitCode === null && proc.signalCode === null) { proc.kill(); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('the system audit bounds large POST bodies and keeps small bodies unchanged', async () => {
  await json('POST', '/api/workspaces', { name: 'Small', nested: { text: 'é', secret: 'not logged' } });
  await json('POST', '/api/workspaces', { name: 'Large', extra: 'é'.repeat(5_000_000) });
  const lines = () => readFileSync(log, 'utf8').split('\n').slice(0, -1);
  for (let i = 0; lines().length < 2 && i < 50; i++) await new Promise(ok => setTimeout(ok, 10));
  assert.equal(lines().length, 2, errors);
  const [small, large] = lines();
  assert.match(small, /"body":\{"name":"Small","nested":\{"text":"é"\}\}/);
  assert.ok(Buffer.byteLength(large) < 4500, 'the large POST must leave a bounded audit line');
  assert.deepEqual(JSON.parse(large).body, { name: 'Large', extra: { truncated: 10_000_002 } }, 'small fields kept, large ones as their size');
  assert.equal(JSON.parse(large).seq, JSON.parse(small).seq + 1);
});

test('personal tokens cap names at 80 characters and counts at 50 per person', async () => {
  assert.equal((await call('POST', '/tokens', { name: 'a'.repeat(81), days: 1 })).status, 400);
  for (let i = 0; i < 50; i++) await json('POST', '/tokens', { name: 'a'.repeat(80), days: 1 });
  assert.equal((await call('POST', '/tokens', { name: 'another', days: 1 })).status, 409);
  assert.equal((await json('GET', '/tokens')).length, 50);
  const other = (await entra.signIn(base, bob)).headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call('POST', '/tokens', { name: 'first', days: 1 }, other)).status, 200);
});

test('workspace lists and group labels are capped, and unused labels are removed', async () => {
  const { id: first } = await json('POST', '/api/workspaces', { name: 'First' });
  const { id: second } = await json('POST', '/api/workspaces', { name: 'Second' });
  const one = `/api/workspaces/${first}`, two = `/api/workspaces/${second}`;
  for (const role of ['owners', 'members']) {
    const list = Array.from({ length: 501 }, (_, i) => `${role}-${i}@demo.test`);
    assert.equal((await call('PUT', one, { [role]: list })).status, 400);
    assert.equal((await call('PUT', one, { [role]: list.slice(0, 500) })).status, 200);
  }
  assert.equal((await call('PUT', one, { members: [group], groups: { [group]: 'g'.repeat(121) } })).status, 400);
  await json('PUT', one, { members: [group], groups: { [group]: 'g'.repeat(120) } });
  await json('PUT', two, { members: [group] });
  await json('PUT', one, { remove: group });
  const groups = () => JSON.parse(readFileSync(join(root, '.rf', 'tree.json'), 'utf8')).tree.groups;
  assert.equal(groups()[group], 'g'.repeat(120));
  await json('PUT', two, { remove: group });
  assert.equal(groups()?.[group], undefined);

  const proposal = `/api/proposals/${second}`;
  await json('PUT', proposal, { kind: 'merge', to: first });
  assert.equal((await call('POST', proposal, { owners: [admin], members: [] })).status, 400, 'a merge cannot exceed the destination’s owner limit');
  assert.ok((await json('GET', '/api')).some(w => w.id === second));
});

test('sign-in ignores next paths that contain control or non-Latin-1 characters', async () => {
  for (const path of ['/a\nb', '/a\tb', '/a\x7fb', '/a\x85b', '/漢', '//x', '//[', '/café']) {
    const res = await entra.signIn(base, admin, '/auth/login?next=' + encodeURIComponent(path));
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get('location'), path === '/café' ? path : '/', path);
  }
});

test('removing a user removes only their capability entries', async () => {
  await json('PUT', '/users', { roles: { [bob]: 'user' } });
  await json('PUT', '/capabilities', { cap: 'publish', people: [bob, group] });
  await json('PUT', '/capabilities', { cap: 'create', people: [bob, admin] });
  await json('DELETE', `/users/${bob}`);
  const caps = JSON.parse(readFileSync(join(root, '.rf', 'capabilities.json'), 'utf8'));
  assert.deepEqual(caps.publish, [group]);
  assert.deepEqual(caps.create, [admin]);
});

test('unknown series actions cannot create an instance or edit the series', async () => {
  const { id: workspace } = await json('POST', '/api/workspaces', { name: 'Routes' });
  const { id } = await json('POST', '/api/series', { name: 'Original', workspace });
  const path = `/api/series/${id}/unknown`;
  assert.equal((await call('POST', path, { label: 'Not created', quiet: true })).status, 404);
  assert.equal((await call('PUT', path, { name: 'Not renamed' })).status, 404);
  const [series] = (await json('GET', '/api')).find(w => w.id === workspace).series;
  assert.equal(series.name, 'Original');
  assert.deepEqual(series.instances, []);
});

test('the CLI try proxy binds to IPv4 loopback', () => {
  assert.match(readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8'), /const proxy = serveSandboxes\([^\n]*\)\.listen\(0, '127\.0\.0\.1'\)/);
});

test('an audit append error is reported without stopping the server', async () => {
  renameSync(log, log + '.saved');
  mkdirSync(log);
  try {
    await json('POST', '/api/workspaces', { name: 'Audit error' });
    await json('GET', '/api');
    for (let i = 0; !errors.includes('EISDIR') && i < 50; i++) await new Promise(ok => setTimeout(ok, 10));
    assert.match(errors, /EISDIR.*log\.jsonl/);
  } finally {
    rmSync(log, { recursive: true });
    renameSync(log + '.saved', log);
  }
});
