import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { idp } from './idp.ts';
import { migrateFixtureMessages, writeLegacyFixtureTree } from './owner-fixture.ts';

// Every open page asks for /api again as each run goes, and hears every change on its event stream, so neither reads .rf/tree.json
// or .rf/users.json for each instance, series or stream: on a thousand instances and ninety open pages, that kept the server's one
// thread busy all the time.
const SERIES = 20, EACH = 10, STREAMS = 30, admin = 'admin@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-reads-')), root = join(tmp, 'data'), counted = join(tmp, 'reads.json');
let proc: ChildProcess, base = '', cookie = '', entra: Awaited<ReturnType<typeof idp>>;

const count = (): Record<string, number> => existsSync(counted) ? JSON.parse(readFileSync(counted, 'utf8')) : {};
// The server's reads of tree.json, users.json and the series' series.json while `act` goes, as test/reads.ts counts them.
async function reads(act: () => Promise<void>) {
  const was = count();
  await act();
  const now = count(), grew = (name: string) => (now[name] ?? 0) - (was[name] ?? 0);
  return { tree: grew('tree.json'), users: grew('users.json'), series: grew('series.json'), wakes: grew('wakes.json'), logs: grew('messages.jsonl') + grew('events.jsonl') + grew('notes/log.jsonl') };
}

before(async () => {
  mkdirSync(join(root, '.rf'), { recursive: true });
  const at = new Date().toISOString(), series: Record<string, { name: string; workspace: string }> = {};
  for (let s = 0; s < SERIES; s++) {
    series[`s${s}`] = { name: `Series ${s}`, workspace: 'w' };
    const book = join(root, 'series', `s${s}`);
    mkdirSync(join(book, 'notes'), { recursive: true });
    writeFileSync(join(book, 'series.json'), JSON.stringify({ version: 1, owner: admin, epoch: 1, since: at }));
    writeFileSync(join(book, 'notes/log.jsonl'), JSON.stringify({ seq: 1, at, by: 'bob@demo.test', op: 'note', text: 'Seasonal FYI' }) + '\n');
    for (let n = 0; n < EACH; n++) {
      const dir = join(root, 'instances', `s${s}i${n}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'instance.json'), JSON.stringify({ label: `2026-${n + 1}`, series: `s${s}` }));
      writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
      writeFileSync(join(dir, 'log.jsonl'), [
        { seq: 1, at, by: admin, op: 'create', logins: [] },
        { seq: 2, at, by: 'bob@demo.test', thread: 'c2', op: 'comment', note: true, text: 'Period FYI' },
        ...Array.from({ length: s === 1 && n === 0 ? 4000 : 0 }, (_, k) =>
          ({ seq: k + 3, at, by: 'agent', op: 'call', method: 'GET', url: 'https://example.test/mail/收件箱/' + k, status: 200 })),
      ].map(e => JSON.stringify(e) + '\n').join(''));
    }
  }
  writeLegacyFixtureTree(root, { workspaces: { w: { name: 'Books', owners: [], members: [] } }, series });
  writeFileSync(join(root, '.rf', 'wakes.json'), JSON.stringify({ pending: {}, fired: {}, requests: {} }));
  migrateFixtureMessages(root);
  entra = await idp();
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, ...entra.env(base), HOME: tmp, RF_SCRATCH: join(tmp, 'scratch'), RF_ADMINS: admin, RF_TEST_READS: counted };
  delete env.OPENROUTER_API_KEY;
  delete env.RF_BROWSER_URL;
  proc = spawn(process.execPath, ['--import', pathToFileURL(join(import.meta.dirname, 'reads.ts')).href, join(import.meta.dirname, '..', 'src', 'server.ts'), root, String(port)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.once('exit', code => fail(new Error(`server exited with ${code}`)));
  });
  cookie = (await entra.signIn(base, admin)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  // A sign-in's checks of every series go on after it answers: the counting starts once they're done.
  for (let was = '', now = ''; (now = JSON.stringify(count())) !== was; was = now) await new Promise(r => setTimeout(r, 250));
});

after(async () => {
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('a listing reads tree.json and users.json fewer times than it has series, however many instances they hold', async () => {
  const n = await reads(async () => {
    const [w] = await (await fetch(`${base}/api`, { headers: { cookie } })).json();
    assert.equal(w.series.flatMap((s: { instances: unknown[] }) => s.instances).length, SERIES * EACH);
  });
  assert.ok(n.tree < SERIES && n.users < SERIES, `GET /api read tree.json ${n.tree} times and users.json ${n.users} times, for ${SERIES} series of ${EACH} instances`);
});

test("a listing reads each series' settings once, however many instances it holds", async () => {
  const n = await reads(async () => assert.equal((await fetch(`${base}/api`, { headers: { cookie } })).status, 200));
  assert.ok(n.series <= SERIES, `GET /api read series.json ${n.series} times, for ${SERIES} series of ${EACH} instances`);
  assert.equal(n.logs, 0, 'the listing reuses the loaded logs');
});

// A long-running instance took seconds to open: the browser transferred the entire 40 MB log uncompressed.
test('a large instance travels compressed to its page, without losing audit entries or rereading the log', async () => {
  const path = '/api/instances/s1i0', page = { cookie, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty', 'accept-encoding': 'gzip, deflate, br' };
  // fetch transparently decompresses. Measure what actually went over the wire.
  const read = async (headers: Record<string, string>, url = path + '?peek=1') => {
    const [res] = await once(get(base + url, { headers }), 'response');
    const chunks: Buffer[] = [];
    for await (const part of res) chunks.push(part);
    return { status: res.statusCode, encoding: res.headers['content-encoding'], headers: res.headers, body: Buffer.concat(chunks) };
  };
  const n = await reads(async () => {
    const plain = await read({ cookie, 'accept-encoding': 'gzip' });
    assert.equal(plain.status, 200);
    assert.equal(plain.encoding, undefined);
    const detail = JSON.parse(plain.body.toString());
    assert.equal(detail.log.length, 4002);
    assert.match(detail.log.at(-1).url, /收件箱\/3999$/);
    const packed = await read(page);
    assert.equal(packed.encoding, 'gzip');
    assert.ok(packed.body.length < plain.body.length / 4);
    assert.ok(gunzipSync(packed.body).equals(plain.body));
    for (const r of [plain, packed]) {
      assert.match(r.headers['cache-control'], /no-store/);
      assert.match(r.headers.vary, /Accept-Encoding/i);
    }
    for (const headers of [
      { ...page, 'accept-encoding': 'br, gzip;q=0' },
      { ...page, 'sec-fetch-site': 'cross-site' },
      { ...page, 'sec-fetch-dest': 'iframe' },
    ]) assert.equal((await read(headers)).encoding, undefined);
    assert.equal((await read(page, '/api/instances/s0i1?peek=1')).encoding, undefined);
    assert.equal((await read(page, path + '/delta?afterCount=0&docRev=1&peek=1')).encoding, undefined);
    const denied = await read({ ...page, cookie: '' });
    assert.equal(denied.status, 401);
    assert.equal(denied.encoding, undefined);
  });
  assert.equal(n.logs, 0);
});

test('a change reads tree.json once for all the event streams open, not for each', async () => {
  const open = new AbortController();
  try {
    await Promise.all(Array.from({ length: STREAMS }, () => fetch(`${base}/api/events`, { headers: { cookie }, signal: open.signal })));
    // Viewing an instance first marks it seen, a change every stream hears.
    const n = await reads(async () => assert.equal((await fetch(`${base}/api/instances/s0i0`, { headers: { cookie } })).status, 200));
    assert.ok(n.tree < STREAMS, `a change heard by ${STREAMS} event streams read tree.json ${n.tree} times`);
    assert.equal(n.logs, 0, 'detail and SSE reuse the loaded logs');
  } finally {
    open.abort();
  }
});

test('status with many expired logins reads tree.json, users.json, and each series.json in O(series), not O(expired * open)', async () => {
  const usersPath = join(root, '.rf', 'users.json');
  const allUsers = JSON.parse(readFileSync(usersPath, 'utf8'));
  const at = new Date().toISOString();
  const expiredPeople = 15;
  for (let u = 0; u < expiredPeople; u++) {
    const email = `exp${u}@demo.test`;
    allUsers[email] = { name: `Expired ${u}`, role: 'user', groups: [], first_login: at, last_login: at };
    const pdir = join(root, '.rf', 'people', createHash('sha256').update(email).digest('hex').slice(0, 16));
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, 'logins.json'), JSON.stringify([
      { id: 'entra', kind: 'microsoft', name: 'Microsoft 365', since: at, offers: [], expired: true },
      { id: 'web:erp', kind: 'web', name: 'ERP', since: at, offers: [], expired: true },
    ]));
  }
  const adminDir = join(root, '.rf', 'people', createHash('sha256').update(admin).digest('hex').slice(0, 16));
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, 'logins.json'), JSON.stringify([
    { id: 'entra', kind: 'microsoft', name: 'Microsoft 365', since: at, offers: [], expired: true },
  ]));
  writeFileSync(usersPath, JSON.stringify(allUsers));
  const n = await reads(async () => {
    const r = await fetch(`${base}/api/status`, { headers: { cookie } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.expired.length, expiredPeople * 2 + 1);
  });
  assert.ok(n.tree < SERIES, `GET /api/status read tree.json ${n.tree} times for ${SERIES} series and ${expiredPeople * 2} expired logins`);
  assert.ok(n.users < SERIES, `GET /api/status read users.json ${n.users} times for ${SERIES} series and ${expiredPeople * 2} expired logins`);
  assert.ok(n.series <= SERIES, `GET /api/status read series.json ${n.series} times for ${SERIES} series and ${expiredPeople * 2} expired logins`);
  assert.equal(n.logs, 0, 'status reuses the loaded logs');
});

test("listings, status and every event stream's rows read wakes.json once per write of it, not per instance, stream or request", async () => {
  const open = new AbortController(), got: string[][] = [];
  try {
    for (let k = 0; k < STREAMS; k++) {
      const r = await fetch(`${base}/api/events?v=2`, { headers: { cookie }, signal: open.signal }), reader = r.body!.getReader(), mine: string[] = [];
      got.push(mine);
      (async () => { for (let c; !(c = await reader.read()).done;) mine.push(new TextDecoder().decode(c.value)); })().catch(() => {});
    }
    await fetch(`${base}/api`, { headers: { cookie } });
    const n = await reads(async () => {
      for (const path of ['/api', '/api/status', '/api', '/api/status']) assert.equal((await fetch(`${base}${path}`, { headers: { cookie } })).status, 200);
      assert.equal((await fetch(`${base}/api/messages`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ instance: 's1i1', text: 'A change every stream hears', quiet: true }) })).status, 200);
      for (let waited = 0; !got.every(m => m.join('').includes('"id":"s1i1"')); waited += 50) {
        assert.ok(waited < 10_000, 'every stream heard the change');
        await new Promise(r => setTimeout(r, 50));
      }
    });
    assert.equal(n.wakes, 0, `read wakes.json ${n.wakes} times`);
  } finally {
    open.abort();
  }
});
