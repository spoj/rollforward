import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstance, openStore } from '../src/store.ts';
import { startMessageStore } from '../src/message-store.ts';

import { authority } from '../src/logins.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
const running = (label: string, logins: string[], n = 1, by = 'alice@demo.test') => {
  const seriesId = `s-${label}`;
  saveTree({ ...tree(), series: { ...tree().series, [seriesId]: { name: 'Portal pull', workspace: 'w' } } });
  const dir = join(tmp, 'series', seriesId);
  startMessageStore(dir);
  const inst = createInstance(seriesId, label, by);
  // Browser grant checks are tested independently of the consent-change observer.
  writeFileSync(join(dir, 'series.json'), JSON.stringify({ version: 1, owner: by, epoch: 1, since: '', consent: { by, at: '', workspace: 'w', logins, autonomous: false } }));
  inst.append('server', 'run', { run: n, runner: by, initiator: by, authority: authority(inst) });
  return inst;
};
import { changes, initSystem, rfDir, saveTree, tree, writeJson } from '../src/system.ts';

// A run's browsers, from a stand-in browser service whose page changes only when the test says, and which keeps the states and
// headers it was given and the sessions it closed, lists those in `listed`, and answers a browser's state as `back` says and its
// tab as `shown` does, and its request log as `requested`.
const state = (value: string, domain = '.example.com') => ({ cookies: [{ name: 'sid', value, domain, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] });
let page = Buffer.from('page 1'), back: unknown = { cookies: [], origins: [] }, listed: string[] = [], shown = { url: '', password: false }, pageHandler: (() => { url?: string; password?: boolean; _status?: number; error?: string }) | undefined;
const plain = [{ method: 'GET', url: 'https://crm.example.com/', status: 200 }];
let requested: object[] = plain, closeGate: Promise<void> | undefined;
const states: unknown[] = [], headers: unknown[] = [], deleted: string[] = [], starts: string[] = [], publics: boolean[] = [];
const opened: { site: { hosts: string[]; start_url?: string; public?: boolean; open?: boolean; except?: string[] }; ttl_s: number; state?: unknown; audit?: boolean }[] = [];
let blocked: Record<string, boolean> = {};
const toldHosts: { path: string; hosts: string[] }[] = [];
let nextId = 'b9', refuseClose = false, dropClose = false, hangClose = false, oversizeClose = false, oversizeStatus = 200, openGate: Promise<void> | undefined, auditShots: { seq: number; at: string; url: string; jpeg: string }[] | null = null, auditFail = false;
const service = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://browser.test'), path = u.pathname;
  if (req.method === 'GET' && path === '/capabilities') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'PUT') {
    toldHosts.push({ path: req.url!, ...JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString()) });
    return res.end('{}');
  }
  if (req.method === 'DELETE') {
    if (path === '/sessions/malformed-state') return res.end('{"state":{"cookies":[{"name":"session","value":"private-cookie-never-logged"}]');
    if (hangClose) return;
    if (oversizeClose) {
      res.writeHead(oversizeStatus);
      const chunk = Buffer.alloc(1 << 20, 0x61);
      for (let i = 0; i < 66 && !res.destroyed; i++) if (!res.write(chunk)) await new Promise<void>(ok => res.once('drain', ok) && res.once('close', ok));
      return res.end();
    }
    if (dropClose) {
      res.writeHead(500, { 'content-length': 100 });
      res.write('{"error":');
      return setTimeout(() => res.destroy(), 10);
    }
    if (refuseClose) return res.writeHead(404).end('{"error":"session gone"}');
    deleted.push(path.split('/')[2]);
    await closeGate;
    return res.writeHead(200).end(u.searchParams.get('sealed') === '1'
      ? JSON.stringify({ deleted: true })
      : JSON.stringify({ state: back, log: requested }));
  }
  if (req.method === 'POST' && path.endsWith('/reload')) return res.writeHead(200).end('{}');
  if (req.method === 'POST' && path.endsWith('/seal')) {
    if (path === '/sessions/malformed-state/seal') return res.end('{"state":{"cookies":[{"name":"session","value":"private-cookie-never-logged"}]');
    if (refuseClose) return res.writeHead(404).end('{"error":"session gone"}');
    return res.writeHead(200).end(JSON.stringify({
      sealed: true,
      state: oversizeClose ? null : back,
      logCursor: requested.length,
      cdpCursor: 0,
      shotCursor: auditShots?.at(-1)?.seq ?? 0,
      gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
    }));
  }
  if (req.method === 'POST') {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString()), { state, site } = body;
    opened.push(body);
    states.push(state);
    headers.push(site.headers);
    starts.push(`${site.start_url} ${site.hosts.join(',')}`);
    publics.push(!!site.public);
    if (state?.cookies?.[0]?.value === 'refused') return res.writeHead(500).end('{"error":"refused"}');
    await openGate;
    return res.writeHead(201).end(JSON.stringify({
      id: nextId,
      seal: `/sessions/${nextId}/seal`,
      logV2: `/sessions/${nextId}/log`,
      cdpLog: `/sessions/${nextId}/cdp-log`,
      ...(body.audit && auditShots !== null && { shots: `/sessions/${nextId}/shots` }),
    }));
  }
  if (path.startsWith('/sessions/') && path.endsWith('/shots')) {
    if (auditFail) return res.writeHead(500).end('{"error":"boom"}');
    const after = Number(u.searchParams.get('after') ?? '0');
    const items = (auditShots ?? []).filter(s => s.seq > after);
    return res.writeHead(200).end(JSON.stringify({
      oldestSeq: auditShots?.[0]?.seq ?? 0,
      nextSeq: items.at(-1)?.seq ?? after,
      hasMore: false,
      dropped: 0,
      items,
    }));
  }
  if (path === '/blocked') {
    const hosts = u.searchParams.getAll('host');
    return res.writeHead(200).end(JSON.stringify(Object.fromEntries(hosts.map(h => [h, blocked[h] ?? false]))));
  }
  if (path === '/sessions') return res.writeHead(200).end(JSON.stringify(listed.map(id => ({ id }))));
  if (path === '/sessions/b9/page') {
    const out = pageHandler ? pageHandler() : shown;
    if ('_status' in out && out._status) return res.writeHead(out._status).end(JSON.stringify({ error: out.error ?? 'error' }));
    return res.writeHead(200).end(JSON.stringify(out));
  }
  if (path.startsWith('/sessions/') && path.endsWith('/log')) {
    if (u.searchParams.has('after')) {
      const after = Number(u.searchParams.get('after') ?? '0');
      const entries = requested.map((e, i) => ({ n: i + 1, ...e })).filter(e => e.n > after);
      return res.writeHead(200).end(JSON.stringify({
        oldestCursor: requested.length ? 1 : 0,
        nextCursor: requested.length,
        hasMore: false,
        dropped: 0,
        entries,
      }));
    }
    return res.writeHead(200).end('[{"live":true}]');
  }
  if (path.startsWith('/sessions/b9/files/')) return res.writeHead(200).end(`file at ${req.url}`);
  res.writeHead(path === '/sessions/b1/screenshot' ? 200 : 404).end(page);
}).on('upgrade', (req, socket) => socket.end(`HTTP/1.1 101 Switching Protocols\r\n\r\nservice got ${req.url}`));
await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
Object.assign(process.env, { RF_BROWSER_URL: `http://127.0.0.1:${(service.address() as { port: number }).port}`, RF_BROWSER_IDLE_MS: '300', RF_BROWSER_CLOSE_MS: '500' });
const { Browsers, cancelUnpermittedKeepAlives, catalogSitesView, endSignIn, isSignIn, keepAlive, probeCapabilities, reap, setCatalogSite, startSignIn } = await import('../src/browsers.ts');
await probeCapabilities();
const { seedCatalogSites } = await import('./catalog-fixture.ts');
const { upstreams } = await import('../src/connections.ts');
const { ask, decide, grants, lapse, revoke } = await import('../src/grants.ts');
// The server's model checks no website here.
delete process.env.OPENROUTER_API_KEY;
const { asPerson } = await import('../src/auth.ts');
const { serveAgent } = await import('../src/agent-api.ts');
const { logins, personDir, saveLogin, secret, signOut } = await import('../src/logins.ts');
// Deployment websites in .rf/websites.json.
const sites = (all: Record<string, any>) => {
  seedCatalogSites(all);
};
const tmp = mkdtempSync(join(tmpdir(), 'rf-shots-'));
initSystem(tmp);
openStore(tmp);
saveTree({ workspaces: { w: { name: 'Acme', owners: ['alice@demo.test'], members: [] } }, series: { s: { name: 'Portal pull', workspace: 'w' } } });
saveSeriesSettings(join(tmp, 'series', 's'), { version: 1, epoch: 0, since: '' });
writeJson('users.json', { 'alice@demo.test': { role: 'admin' } });
writeJson('capabilities.json', { });
// Everyone the tests run as has an approved grant to each website they use, in Acme (grants.ts), but where a test says otherwise.
const everyone = Object.fromEntries(['alice@demo.test', 'bob@demo.test', 'carol@demo.test'].flatMap(p => ['crm', 'ledger', 'rl', 'pa', 'erp'].map(s => [`${p} ${s}`, { workspace: 'w', person: p, site: s, reason: 'tests', at: '', state: 'approved' }])));
writeJson('grants.json', everyone);

after(async () => {
  service.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("after each tool call, offline print browsers are shot unless their page looks the same, kept read-only and logged", async () => {
  const inst = running('2026-11', [], 2), browsers = new Browsers(inst, 2);
  browsers.bySite.set('print', { id: 'b1', rec: { inst: inst.id, run: 2, site: 'print', email: '', since: '', writeback: false, file: 'browser/run 2 print.jsonl', generation: 0, openIndex: 1, auditV2: true, phase: 'open' }, hasShots: false, conns: 0, internal: [], allowed: [], shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 } });
  await browsers.shoot();
  await browsers.shoot();
  page = Buffer.from('page 2');
  await browsers.shoot();
  const shots = inst.log.filter(e => e.op === 'shot');
  assert.deepEqual(shots.map(e => [e.by, e.run, e.site, e.file]), [['server', 2, 'print', 'browser/run 2 print 1.png'], ['server', 2, 'print', 'browser/run 2 print 2.png']]);
  assert.equal(readFileSync(join(inst.dir, 'browser/run 2 print 2.png'), 'utf8'), 'page 2');
  assert.equal(statSync(join(inst.dir, 'browser/run 2 print 1.png')).mode & 0o222, 0, 'the agent reads it but cannot change it');

  for (let i = 3; i <= 125; i++) {
    page = Buffer.from(`page ${i}`);
    await browsers.shoot({ printOnly: true });
  }
  assert.equal(browsers.shots, 120, 'print shots cap at MAX_SHOTS (120)');
  assert.equal(inst.log.filter(e => e.op === 'shot').length, 120);
});

test("the agent says a website signed it out: its runner's login is marked expired and its browser closes, keeping its request log", async () => {
  const alice = 'alice@demo.test', erp = { id: 'web:erp', kind: 'website' as const, name: 'ERP', since: '', offers: [{ id: 'web:erp', name: 'ERP' }] };
  sites({ erp: { url: 'https://erp.example.com', hosts: [], writeback: true } });
  saveLogin(alice, erp, '{}');
  const inst = running('2026-12', ['web:erp']), browsers = new Browsers(inst, 1);
  browsers.bySite.set('erp', { id: 'b1', rec: { inst: inst.id, run: 1, site: 'erp', email: alice, since: '', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, openIndex: 1, auditV2: true, phase: 'open' }, hasShots: false, conns: 0, internal: [], allowed: [], shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 } });
  assert.equal(await browsers.expire('erp'), `recorded: erp signed ${alice} out; they sign in to it again on the Logins page; once they do, the owner comments or wakes the instance to resume`);
  assert.equal(logins(alice).find(l => l.id === 'web:erp')!.expired, true);
  assert.deepEqual(inst.log.filter(e => e.op === 'expired').map(e => [e.by, e.run, e.login, e.name, e.runner]), [['server', 1, 'web:erp', 'erp', alice]], 'logged, so the instance carries on once they sign in again');
  assert.equal(browsers.bySite.size, 0);
  assert.deepEqual(inst.log.filter(e => e.op === 'browser').map(e => [e.site, e.requests]), [['erp', 1]]);
  await assert.rejects(browsers.browser('erp'), (e: { status: number; login: string }) => e.status === 409 && e.login === 'web:erp', 'no browser opens in it until they sign in again');
});

test('an answer of the browser service that is no JSON, as a proxy in front of it may give, fails that call alone', async () => {
  const inst = running('2027-01', [], 3), browsers = new Browsers(inst, 3);
  browsers.bySite.set('print', { id: 'gone', rec: { inst: inst.id, run: 3, site: 'print', email: '', since: '', writeback: false, file: 'browser/run 3 print.jsonl', generation: 0, openIndex: 1, auditV2: true, phase: 'open' }, hasShots: false, conns: 0, internal: [], allowed: [], shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 } });
  await assert.rejects(browsers.shoot(), (e: { status: number; message: string }) => e.status === 502 && e.message.startsWith('browser service: 404 page'));
});

test('a dropped error response fails closing a browser and releases its login for the next run', async t => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin('alice@demo.test', { id: 'web:crm', kind: 'website', name: 'CRM', since: '', offers: [{ id: 'web:crm', name: 'CRM' }] }, '{}');
  const first = new Browsers(running('dropped-close', ['web:crm']), 1);
  await first.browser('crm');
  dropClose = true;
  t.after(() => { dropClose = false; });
  const result = await Promise.race([
    first.close().then(() => 'closed', (e: { status: number }) => e.status),
    new Promise(ok => setTimeout(() => ok('still waiting'), 500)),
  ]);
  assert.equal(result, 502);
  dropClose = false;
  const next = new Browsers(running('after-dropped-close', ['web:crm']), 1);
  await next.browser('crm');
  await next.close();
});

test("a run's open browser and connections close as soon as its login is no longer lent", async () => {
  for (const stop of ['untick', 'remove', 'signout', 'revoke']) {
    sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
    writeJson('grants.json', everyone);
    saveLogin('alice@demo.test', { id: 'web:crm', kind: 'website', name: 'CRM', since: '', offers: [{ id: 'web:crm', name: 'CRM' }] }, '{}');
    const inst = running(`unlent-${stop}`, ['web:crm']), browsers = new Browsers(inst, 1), conn = new PassThrough();
    await browsers.browser('crm');
    browsers.connected('crm', conn);
    if (stop === 'untick') saveSeriesSettings(inst.series(), { ...seriesSettings(inst.series()), epoch: 2, consent: { by: 'alice@demo.test', at: '', workspace: 'w', logins: [], autonomous: false } });
    if (stop === 'remove') await setCatalogSite(asPerson('alice@demo.test')!, 'crm', { status: 'archived' });
    if (stop === 'signout') signOut('alice@demo.test', 'web:crm');
    if (stop === 'revoke') revoke(asPerson('alice@demo.test')!, 'alice@demo.test crm');
    try {
      await browsers.closeUnlent();
      assert.equal(browsers.bySite.size, 0, stop);
      assert.equal(conn.destroyed, true, stop);
    } finally {
      conn.destroy();
      await browsers.close();
    }
  }
  writeJson('grants.json', everyone);
});

test("closing a run's browser hands its login back refreshed, unless its person signed in to it anew since it opened", async () => {
  const alice = 'alice@demo.test', crm = (since: string) => ({ id: 'web:crm', kind: 'website' as const, name: 'CRM', since, offers: [{ id: 'web:crm', name: 'CRM' }] });
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, crm('t1'), JSON.stringify(state('old')));
  const browsers = new Browsers(running('2027-02', ['web:crm']), 1);
  await browsers.browser('crm');
  await browsers.close();
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), { cookies: [], origins: [] }, 'refreshed from the browser');
  await browsers.browser('crm');
  saveLogin(alice, crm('t2'), JSON.stringify(state('fresh')));
  await browsers.close();
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('fresh'), 'the sign-in since the browser opened stays');
});

const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));
const alice = 'alice@demo.test', website = (id: string, name: string) => ({ id: `web:${id}`, kind: 'website' as const, name, since: 't1', offers: [{ id: `web:${id}`, name }] });

test('starting a sign-in ends the one before, even if the service has ended it, and ending forgets one whose browser is gone', async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  const old = await startSignIn(alice, 'crm', '');
  try {
    nextId = 'b10';
    const fresh = await startSignIn(alice, 'crm', '');
    assert.equal(isSignIn(alice, old), false);
    assert.equal(isSignIn(alice, fresh), true);
    refuseClose = true;
    await assert.rejects(endSignIn(alice, fresh, false), /session gone/);
    assert.equal(isSignIn(alice, fresh), false);
    const abandoned = await startSignIn(alice, 'crm', '');
    nextId = 'b11';
    const replacement = await startSignIn(alice, 'crm', '');
    assert.equal(isSignIn(alice, abandoned), false);
    assert.equal(isSignIn(alice, replacement), true);
    refuseClose = false;
    await endSignIn(alice, replacement, false);
  } finally {
    refuseClose = false;
    nextId = 'b9';
  }
});

test('a sign-in past its local deadline returns 410 on Save without replacing the saved login', async t => {
  const before = process.env.RF_SIGNIN_S;
  process.env.RF_SIGNIN_S = '3';
  t.after(() => { if (before === undefined) delete process.env.RF_SIGNIN_S; else process.env.RF_SIGNIN_S = before; });
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('before expiry')));
  const now = Date.now(), id = await startSignIn(alice, 'crm', '');
  assert.equal(opened.at(-1)!.ttl_s, 3, 'RF_SIGNIN_S configures the browser service deadline too');
  const clock = t.mock.method(Date, 'now', () => now + 4000);
  await assert.rejects(endSignIn(alice, id, true), (e: { status: number; message: string }) => e.status === 410 && /expired/i.test(e.message));
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('before expiry'));
  assert.equal(isSignIn(alice, id), false);
  clock.mock.restore();
});

test('a sign-in is short and open, with protected hosts excepted and only approved exact internal hosts, while run browsers remain allowlisted', async t => {
  const { setLetIn } = await import('../src/connections.ts');
  const oldPublic = process.env.RF_PUBLIC_URL;
  process.env.RF_PUBLIC_URL = 'https://rollforward.example.net';
  writeJson('connections.json', { graph: { type: 'graph' } });
  setLetIn(['10.7.8.9'], alice, true);
  t.after(() => {
    if (oldPublic === undefined) delete process.env.RF_PUBLIC_URL; else process.env.RF_PUBLIC_URL = oldPublic;
    writeJson('connections.json', {});
    setLetIn(['10.7.8.9'], alice, false);
  });
  sites({ crm: { url: 'https://crm.example.com/login', hosts: ['*.example.com', 'sso.other.test', '10.7.8.9', '10.7.8.10'], writeback: false } });
  const id = await startSignIn(alice, 'crm', '');
  try {
    const { site, ttl_s, state: saved } = opened.at(-1)!;
    assert.equal(site.open, true);
    assert.equal(ttl_s, Number(process.env.RF_SIGNIN_S ?? 600));
    assert.equal(saved, undefined, 'sign-in does not open with the previous login');
    assert.deepEqual(site.hosts, ['10.7.8.9'], 'only approved exact internal hosts need an exception in an open sign-in');
    assert.ok(!site.hosts.includes('10.7.8.10'));
    assert.ok(!site.hosts.some(h => h.startsWith('*.')), 'internal reach is never granted by a wildcard');
    assert.ok(site.except!.includes('rollforward.example.net'));
    assert.ok(site.except!.includes('127.0.0.1'));
    assert.ok(site.except!.includes('graph.microsoft.com'));
  } finally {
    await endSignIn(alice, id, false);
  }
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('run')));
  const browsers = new Browsers(running('closed-run-hosts', ['web:crm']), 1);
  try {
    await browsers.browser('crm');
    assert.ok(!opened.at(-1)!.site.open, 'open sign-in is not an open run browser');
  } finally {
    await browsers.end();
  }
});

test("a website's header goes, with its person's value, to their sign-in's browser alone: sealed as they save the login, used again when they sign in again with none, replaced by a new one, and gone as they sign out", async t => {
  sites({ rl: { url: 'https://rl.example.com/login', hosts: [], writeback: true, header: 'x-bot-token' } });
  back = state('signed-in', 'rl.example.com');
  requested = [{ method: 'GET', url: 'https://rl.example.com/login', status: 200, live: true }];
  t.after(() => { back = { cookies: [], origins: [] }; requested = plain; });
  headers.length = 0;
  await assert.rejects(startSignIn(alice, 'rl', ''), /rl needs your x-bot-token to sign in/);
  await assert.rejects(startSignIn(alice, 'rl', 'jwt\r\nx: 1'), /x-bot-token: letters, digits and punctuation/);
  await endSignIn(alice, await startSignIn(alice, 'rl', 'jwt-1\n'), false);
  await assert.rejects(startSignIn(alice, 'rl', ''), /needs your x-bot-token/, 'kept only with a saved login');
  await endSignIn(alice, await startSignIn(alice, 'rl', 'jwt-1'), true);
  await endSignIn(alice, await startSignIn(alice, 'rl', ''), false);
  const browsers = new Browsers(running('2027-12', ['web:rl']), 1);
  await browsers.browser('rl');
  await browsers.close();
  assert.deepEqual(headers, [{ 'x-bot-token': 'jwt-1' }, { 'x-bot-token': 'jwt-1' }, { 'x-bot-token': 'jwt-1' }, undefined], "the sign-ins', never the run's browser");
  await endSignIn(alice, await startSignIn(alice, 'rl', 'jwt-2'), true);
  assert.deepEqual(JSON.parse(secret(alice, 'web:rl.header')), { header: 'x-bot-token', value: 'jwt-2' });
  signOut(alice, 'web:rl');
  assert.ok(!existsSync(join(personDir(alice), 'web:rl.header.sealed')));
});

test('saving trims cookies and origins strictly to the website address and its allowed hosts', async t => {
  t.after(() => {
    requested = plain;
    back = { cookies: [], origins: [] };
  });
  sites({ crm: { url: 'https://crm.example.com/private-login?token=secret', hosts: ['cdn.crm.example.com'], writeback: false } });
  requested = [
    { method: 'GET', url: 'https://crm.example.com/private-start?code=secret', status: 200, live: true },
    { method: 'GET', url: 'https://cdn.crm.example.com/private.js?key=secret', status: 200 },
  ];
  const hosts = ['crm.example.com', 'cdn.crm.example.com', 'sso.idp.test', 'tracker.third.test', '10.77.88.99'];
  back = { cookies: hosts.map(h => state('secret-cookie', h).cookies[0]), origins: hosts.map(h => ({ origin: `https://${h}`, localStorage: [{ name: 'token', value: 'secret-storage' }] })) };
  await endSignIn(alice, await startSignIn(alice, 'crm', ''), true);
  const kept = JSON.parse(secret(alice, 'web:crm'));
  assert.deepEqual(kept.cookies.map((c: { domain: string }) => c.domain), ['crm.example.com', 'cdn.crm.example.com']);
  assert.deepEqual(kept.origins.map((o: { origin: string }) => o.origin), ['https://crm.example.com', 'https://cdn.crm.example.com']);
});

test("a sign-in that ends, saved or not, leaves a line in the server's output of what its browser did, its addresses as their hosts alone", async t => {
  sites({ pa: { url: 'https://pa.example.com/', hosts: ['sso.example.com'], writeback: true } });
  const said = t.mock.method(console, 'log', () => {});
  requested = [
    { method: 'GET', url: 'https://pa.example.com/?code=secret', status: 302 },
    { method: 'GET', url: 'https://sso.example.com/login?token=secret', status: 200 },
    { method: 'POST', url: 'https://sso.example.com/login', status: 401 },
    { method: 'GET', url: 'https://cdn.example.com/app.js', status: 403, blocked: 'host not on the list' },
    { method: 'GET', url: 'https://cdn.example.com/app.css', status: 403, blocked: 'host not on the list' },
    { method: 'GET', url: 'https://pa.example.com/home?code=secret', status: 502, error: 'socket hang up' },
    { method: 'GET', url: 'https://sso.example.com/magic/secret;jsessionid=secret', status: 404 },
  ];
  await endSignIn(alice, await startSignIn(alice, 'pa', ''), false);
  requested = [{ method: 'GET', url: 'https://pa.example.com/', status: 200, live: true }];
  back = state('signed-in', 'pa.example.com');
  t.after(() => { back = { cookies: [], origins: [] }; requested = plain; });
  await endSignIn(alice, await startSignIn(alice, 'pa', ''), true);
  const lines = said.mock.calls.map(c => String(c.arguments[0]));
  assert.equal(lines[0], `sign-in ended ${JSON.stringify({
    id: 'b9', site: 'pa', catalogSite: 'pa', email: alice, saved: false, seconds: 0, requests: { 'pa.example.com': { 302: 1, 502: 1 }, 'sso.example.com': { 200: 1, 401: 1, 404: 1 }, 'cdn.example.com': { 403: 2 } },
    blocked: { count: 2, hosts: ['cdn.example.com'] }, failed: ['POST sso.example.com 401', 'GET pa.example.com 502 socket hang up', 'GET sso.example.com 404'],
  })}`);
  assert.match(lines[1], /^sign-in ended \{"id":"b9","site":"pa","catalogSite":"pa","email":"alice@demo.test","saved":true,/);
  assert.equal(lines.length, 2);
});

test("a person has one browser at a time on a website that writes its state back: another run waits, logged, and opens from the state handed back; elsewhere runs open at once from the saved login, which stays", async () => {
  sites({
    crm: { url: 'https://crm.example.com', hosts: [], writeback: true },
    ledger: { url: 'https://ledger.example.com', hosts: [], writeback: false },
  });
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('seed')));
  saveLogin(alice, website('ledger', 'Ledger'), JSON.stringify(state('seed')));
  const one = new Browsers(running('2027-03', ['web:crm', 'web:ledger']), 1), two = new Browsers(running('2027-04', ['web:crm', 'web:ledger']), 1);
  states.length = 0;
  back = state('handed back');
  await one.browser('crm');
  let opened = false;
  const waiting = two.browser('crm').then(() => (opened = true));
  await sleep(50);
  assert.equal(opened, false, 'the second run waits');
  assert.deepEqual(two.inst.log.filter(e => e.action === 'wait').map(e => [e.site, e.login, e.held]), [['crm', alice, 'Portal pull/2027-03']]);
  await one.close();
  await waiting;
  assert.deepEqual(states, [state('seed'), state('handed back')], 'and opens from the state the first handed back');
  await two.close();

  states.length = 0;
  back = state('never kept');
  await Promise.all([one.browser('ledger'), two.browser('ledger')]);
  await Promise.all([one.close(), two.close()]);
  assert.deepEqual(states, [state('seed'), state('seed')]);
  assert.deepEqual(JSON.parse(secret(alice, 'web:ledger')), state('seed'), 'nothing comes back');
});

test("a close the browser service never answers fails after RF_BROWSER_CLOSE_MS and releases its person's browser for the next run; one a restart left holds it until then, without holding up the start", async t => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, website('crm', 'CRM'), '{}');
  const first = new Browsers(running('hung-close', ['web:crm']), 1), next = new Browsers(running('after-hung-close', ['web:crm']), 1);
  await first.browser('crm');
  hangClose = true;
  t.after(() => { hangClose = false; });
  t.mock.method(console, 'error', () => {});
  const waiting = next.browser('crm');
  await assert.rejects(first.close(), (e: { status: number; message: string }) => e.status === 502 && /nothing in 0.5 s/.test(e.message));
  await waiting;
  hangClose = false;
  await next.close();
  writeJson('browsers.json', { [nextId]: { inst: first.inst.id, run: 1, site: 'crm', email: alice, since: 't1', writeback: true, file: 'browser/run 1 crm.jsonl', auditV2: true, phase: 'open' } });
  listed = [nextId];
  hangClose = true;
  const { closed } = await reap();
  const after = new Browsers(running('after-hung-reap', ['web:crm']), 1), opening = after.browser('crm');
  await sleep(50);
  assert.equal(after.inst.log.find(e => e.action === 'wait')?.held, 'restart', 'waits for the leftover');
  await closed;
  hangClose = false;
  await opening;
  await after.close();
  listed = [];
});

test('a sealed state that cannot be read does not hold the person\'s browser', async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, website('crm', 'CRM'), 'not JSON');
  const first = new Browsers(running('unreadable-state', ['web:crm']), 1);
  await assert.rejects(first.browser('crm'), SyntaxError);
  saveLogin(alice, website('crm', 'CRM'), '{}');
  const next = new Browsers(running('after-unreadable-state', ['web:crm']), 1);
  try {
    assert.equal(await Promise.race([next.browser('crm'), sleep(500).then(() => 'still held')]), 'b9');
  } finally {
    await next.end();
  }
});

test('a browser that finishes opening after its run ends or its grant is revoked closes at once', async t => {
  t.after(() => {
    writeJson('grants.json', everyone);
    sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
    saveLogin(alice, website('crm', 'CRM'), '{}');
  });
  for (const stop of ['end', 'revoke']) for (const writeback of [false, true]) {
    sites({ crm: { url: 'https://crm.example.com/', hosts: [], writeback } });
    writeJson('grants.json', everyone);
    saveLogin(alice, website('crm', 'CRM'), '{}');
    let release!: () => void;
    openGate = new Promise<void>(ok => { release = ok; });
    const browsers = new Browsers(running(`opening-${stop}-${writeback}`, ['web:crm']), 1), before = states.length;
    const first = browsers.browser('crm'), second = browsers.browser('crm');
    const outcomes = Promise.allSettled([first, second]);
    try {
      while (states.length === before) await sleep(5);
      const ending = stop === 'end' ? browsers.end() : undefined;
      if (stop === 'revoke') revoke(asPerson(alice)!, 'alice@demo.test crm');
      const closed = deleted.length;
      release();
      await ending;
      const results = await outcomes;
      assert.equal(deleted.length, closed + 1);
      assert.equal(browsers.bySite.size, 0);
      for (const r of results) assert.ok(r.status === 'rejected' || r.value === undefined);
    } finally {
      release();
      openGate = undefined;
      await outcomes;
      await browsers.close();
    }
  }
  writeJson('grants.json', everyone);
});

test("a browser that writes its state back is released once no connection has been open for a while, handing its login back, and a waiting connection that goes away stops waiting", async () => {
  const one = new Browsers(running('2027-05', ['web:crm']), 1), two = new Browsers(running('2027-06', ['web:crm']), 1);
  back = state('after a while');
  await one.browser('crm');
  const conn = new PassThrough();
  one.connected('crm', conn);
  const gone = new PassThrough(), waiting = two.browser('crm', gone);
  gone.destroy();
  assert.equal(await waiting, undefined);
  await sleep(500);
  assert.equal(one.bySite.size, 1, 'held while a connection is open');
  conn.destroy();
  await sleep(500);
  assert.equal(one.bySite.size, 0);
  assert.deepEqual(one.inst.log.filter(e => e.op === 'browser').map(e => e.file), ['browser/run 1 crm.jsonl']);
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('after a while'));
  nextId = 'b10';
  try {
    await one.browser('crm');
    await one.close();
  } finally {
    nextId = 'b9';
  }
  assert.deepEqual(one.inst.log.filter(e => e.op === 'browser').map(e => e.file), ['browser/run 1 crm.jsonl', 'browser/run 1 crm 2.jsonl'], 'a browser opened again keeps its own log');
  assert.equal(two.bySite.size, 0, 'nothing opened for the connection that went');
});

test("$RF_BROWSERS/NAME is the run's browser there: its CDP discovery, its websocket, opening the browser at the first connection, and its machine's files, each fetch logged", async () => {
  const inst = running('2027-07', ['web:crm'], 0), api = await serveAgent(inst), base = `${api.url}/browsers/${api.token}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/crm/json/version/`)).json(), { webSocketDebuggerUrl: `${base.replace('http', 'ws')}/crm` });
    assert.match(await (await fetch(`${base}/erp/json/version`)).text(), /web:erp is outside this run's selected series credentials/);
    const help = await (await fetch(base)).text();
    assert.match(help, /^Each website ticked for this run is a browser signed in as your runner[^]*\nTicked for this run:\n  crm  https:\/\/crm\.example\.com\n$/, '$RF_BROWSERS itself says what is there, and how it is used');
    assert.match(help, /"host not on the list".*only an admin may update the website's hosts or deployment disallow list/);
    assert.equal((await fetch(`${base}/crm/downloads/tmp/x.csv`)).status, 409, 'no browser before a connection');
    const raw = connect(Number(new URL(api.url).port), '127.0.0.1');
    raw.end(`GET /browsers/${api.token}/crm HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`);
    assert.match(Buffer.concat(await Array.fromAsync(raw)).toString(), /service got \/sessions\/b9\/cdp$/);
    const got = await fetch(`${base}/crm/downloads/tmp/playwright-artifacts-x/1a2b`);
    assert.equal(await got.text(), 'file at /sessions/b9/files/tmp/playwright-artifacts-x/1a2b');
    assert.match(await (await fetch(`${base}/crm/downloads/tmp%5C..%5C..%5Csessions`)).text(), /a path without \. or \.\. in it/);
    assert.deepEqual(inst.log.filter(e => e.op === 'call').map(e => [e.by, e.run, e.name, e.method, e.path, e.status, e.bytes]), [
      ['agent', 0, 'crm', 'GET', '/downloads', 409, 0], ['agent', 0, 'crm', 'GET', '/downloads', 200, 58], ['agent', 0, 'crm', 'GET', '/downloads', 400, 0],
    ]);
  } finally {
    await api.close();
  }
});

test("$RF_BROWSERS/print is the run's own print browser, a name no website takes: no login, website, host or state, opened for a connection and closed with its last, logged as the others are", async () => {
  const { addCatalogSite } = await import('../src/browsers.ts');
  await assert.rejects(addCatalogSite(asPerson(alice)!, 'print', { url: 'https://print.example.com' }), /not print, the runs' own print browser/);
  const inst = running('print', [], 0), api = await serveAgent(inst), base = `${api.url}/browsers/${api.token}`, opened = starts.length;
  assert.deepEqual(await (await fetch(`${base}/print/json/version`)).json(), { webSocketDebuggerUrl: `${base.replace('http', 'ws')}/print` });
  const raw = connect(Number(new URL(api.url).port), '127.0.0.1');
  raw.end(`GET /browsers/${api.token}/print HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`);
  assert.match(Buffer.concat(await Array.fromAsync(raw)).toString(), /service got \/sessions\/b9\/cdp$/);
  assert.deepEqual([starts.slice(opened), states.at(-1)], [['undefined '], undefined]);
  for (let i = 0; i < 100 && !inst.log.some(e => e.op === 'browser'); i++) await new Promise(ok => setTimeout(ok, 20));
  assert.deepEqual(inst.log.filter(e => e.op === 'browser').map(e => [e.by, e.site, e.login, e.file]), [['server', 'print', undefined, 'browser/run 0 print.jsonl']]);
  await api.close();
});

test("a browser refused for its runner's expired login is logged as expired, so the instance carries on once they sign in again", async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, { ...website('crm', 'CRM'), expired: true }, '{}');
  const inst = running('2027-08', ['web:crm']), browsers = new Browsers(inst, 1);
  await assert.rejects(browsers.browser('crm'), (e: { status: number; login: string }) => e.status === 409 && e.login === 'web:crm');
  assert.deepEqual(inst.log.filter(e => e.op === 'expired').map(e => [e.login, e.name, e.runner]), [['web:crm', 'crm', alice]]);
  saveLogin(alice, website('crm', 'CRM'), '{}');
});

test("a run that ended while its connection waited for its person's browser opens none, and holds nothing, once the browser is released", async () => {
  const one = new Browsers(running('2027-09', ['web:crm']), 1), two = new Browsers(running('2027-10', ['web:crm']), 1);
  states.length = 0;
  await one.browser('crm');
  const waiting = two.browser('crm', new PassThrough());
  await sleep(50);
  await two.end();
  await one.close();
  assert.equal(await waiting, undefined);
  assert.equal(states.length, 1, 'no browser opened for the run that ended');
  const three = new Browsers(running('2027-11', ['web:crm']), 1);
  assert.equal(await Promise.race([three.browser('crm'), sleep(200).then(() => 'still held')]), 'b9', "the person's browser there is free");
  await three.close();
});

test("a person granted keepalive who keeps their login to a website alive, as they saved it, has its keepalive page, or else its address, loaded in its browser every so often, whatever the hour, until the time they set, its state the login again, until a sign-in shows, which marks the login expired", async () => {
  const bob = 'bob@demo.test', carol = 'carol@demo.test', until = new Date(2026, 10, 9).toISOString(), at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m);
  writeJson('users.json', { [alice]: { role: 'admin' }, [bob]: { role: 'user' }, [carol]: { role: 'user' } });
  writeJson('capabilities.json', { keepalive: [carol] });
  sites({ pa: { url: 'https://pa.example.com/app/Account/Login', hosts: ['sso.example.com'], writeback: true, keepalive: '/app/', every: 8 } });
  saveLogin(alice, { ...website('pa', 'Portal'), keepalive: until }, JSON.stringify(state('signed in')));
  saveLogin(bob, { ...website('pa', 'Portal'), keepalive: until }, JSON.stringify(state('bob, not granted keepalive')));
  saveLogin(carol, website('pa', 'Portal'), JSON.stringify(state('carol, not keeping it alive')));
  const turns = () => starts.filter(s => s.startsWith('https://pa.example.com/app/ ')).length;
  [starts.length, states.length, back, shown] = [0, 0, state('kept alive'), { url: 'https://pa.example.com/app/Home', password: false }];
  await keepAlive(at(7, 3));
  assert.deepEqual([starts, states], [['https://pa.example.com/app/ pa.example.com,sso.example.com'], [state('signed in')]], "the site's allowed hosts (including SSO), in alice's browser alone, on a Saturday at 3:00");
  assert.deepEqual(JSON.parse(secret(alice, 'web:pa')), state('kept alive'));
  await keepAlive(at(7, 3, 7));
  assert.equal(turns(), 1, 'every 8 minutes, as the website says');
  writeJson('capabilities.json', { keepalive: [carol, bob] });
  await keepAlive(at(7, 3, 8));
  assert.deepEqual(states.slice(1), [state('kept alive'), state('bob, not granted keepalive')], 'bob too, once granted keepalive');
  const run = new Browsers(running('k2', ['web:pa']), 1);
  await run.browser('pa');
  await keepAlive(at(7, 3, 16));
  assert.equal(turns(), 4, "bob's alone: a run holds alice's browser there");
  await run.close();
  [shown, back] = [{ url: 'https://pa.example.com/app/Account/Login', password: true }, state('signed out')];
  await keepAlive(at(7, 3, 24));
  assert.equal(turns(), 6);
  assert.equal(logins(alice).find(l => l.id === 'web:pa')!.expired, true, 'a sign-in page: the login expired');
  assert.deepEqual(JSON.parse(secret(alice, 'web:pa')), state('kept alive'), 'and its state stays');
  saveLogin(bob, { ...website('pa', 'Portal'), keepalive: until }, JSON.stringify(state('bob')));
  await keepAlive(at(9, 0));
  assert.equal(turns(), 6, 'nothing for an expired login, nor once the time its person set has come');
  sites({ crm: { url: 'https://crm.example.com/#/home', hosts: ['cdn.example.com'], writeback: false } });
  saveLogin(bob, { ...website('crm', 'CRM'), keepalive: new Date(2026, 10, 12).toISOString() }, JSON.stringify(state('crm')));
  [starts.length, shown] = [0, { url: 'https://crm.example.com/#/home', password: false }];
  for (const m of [0, 9, 10]) await keepAlive(at(10, 12, m));
  assert.deepEqual(starts, ['https://crm.example.com/#/home crm.example.com,cdn.example.com', 'https://crm.example.com/#/home crm.example.com,cdn.example.com'], 'its address and allowed hosts, every 10 minutes, where the website gives no page or how often');
});

test('keepAlive preserves site hosts/packs for silent SSO redirects, settles back to target origin, and still expires stuck/password/unallowed redirects', async () => {
  const prevSettle = process.env.RF_KEEPALIVE_SETTLE_MS, prevPoll = process.env.RF_KEEPALIVE_POLL_MS;
  process.env.RF_KEEPALIVE_SETTLE_MS = '300';
  process.env.RF_KEEPALIVE_POLL_MS = '25';
  const origPage = shown;
  const origHandler = pageHandler;
  try {
    const uOk = 'sso-ok@demo.test', uStuck = 'sso-stuck@demo.test', uPass = 'sso-pass@demo.test', uOther = 'sso-other@demo.test';
    const until = new Date(2026, 11, 20).toISOString();
    writeJson('users.json', { [alice]: { role: 'admin' }, [uOk]: { role: 'user' }, [uStuck]: { role: 'user' }, [uPass]: { role: 'user' }, [uOther]: { role: 'user' } });
    writeJson('capabilities.json', { keepalive: [uOk, uStuck, uPass, uOther] });
    writeJson('grants.json', {
      ...everyone,
      ...Object.fromEntries([uOk, uStuck, uPass, uOther].map(p => [`${p} ssoapp`, { workspace: 'w', person: p, site: 'ssoapp', reason: 'tests', at: '', state: 'approved' }])),
    });
    sites({ ssoapp: { url: 'https://app.example.com/home', hosts: ['login.microsoftonline.com'], writeback: true, keepalive: '/home', every: 10 } });
    for (const u of [uOk, uStuck, uPass, uOther]) {
      saveLogin(u, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state(`init-${u}`)));
    }
    const baseT = new Date(2026, 11, 10, 12, 0);

    // 1. Silent SSO bounce: 2 polls on login.microsoftonline.com (password:false), then settles back on app.example.com/home -> healthy & refreshed!
    let polls = 0;
    [starts.length, back] = [0, state('sso-refreshed')];
    shown = { url: 'https://app.example.com/home', password: false };
    pageHandler = () => {
      polls++;
      return polls <= 2
        ? { url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize', password: false }
        : { url: 'https://app.example.com/home', password: false };
    };
    saveLogin(uStuck, { ...website('ssoapp', 'SSO App') }, JSON.stringify(state('pause')));
    saveLogin(uPass, { ...website('ssoapp', 'SSO App') }, JSON.stringify(state('pause')));
    saveLogin(uOther, { ...website('ssoapp', 'SSO App') }, JSON.stringify(state('pause')));
    await keepAlive(baseT);
    assert.equal(polls, 3, 'polled until silent SSO redirect settled back to target origin');
    assert.deepEqual(starts, ['https://app.example.com/home app.example.com,login.microsoftonline.com']);
    assert.equal(logins(uOk).find(l => l.id === 'web:ssoapp')!.expired, undefined, 'settled silent SSO keeps login healthy');
    assert.deepEqual(JSON.parse(secret(uOk, 'web:ssoapp')), state('sso-refreshed'));

    // 2. Stuck on allowed SSO host past settle deadline (e.g., interactive account picker without password box yet) -> expires & keeps old state
    saveLogin(uStuck, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-stuck')));
    polls = 0;
    back = state('signed-out');
    pageHandler = () => {
      polls++;
      return { url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?prompt=select_account', password: false };
    };
    await keepAlive(new Date(baseT.getTime() + 60_000));
    assert.ok(polls >= 2, `waited across settle polls (saw ${polls})`);
    assert.equal(logins(uStuck).find(l => l.id === 'web:ssoapp')!.expired, true, 'stuck SSO page expires login');
    assert.deepEqual(JSON.parse(secret(uStuck, 'web:ssoapp')), state('prior-stuck'), 'expired login preserves prior state');

    // 3. Password prompt on SSO host -> breaks immediately on first poll and expires login
    saveLogin(uPass, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-pass')));
    polls = 0;
    pageHandler = () => {
      polls++;
      return { url: 'https://login.microsoftonline.com/tenant/login', password: true };
    };
    await keepAlive(new Date(baseT.getTime() + 120_000));
    assert.equal(polls, 1, 'password prompt breaks immediately without waiting for settle deadline');
    assert.equal(logins(uPass).find(l => l.id === 'web:ssoapp')!.expired, true);

    // 4. Redirect to unallowed external host -> breaks immediately on first poll without waiting for settle deadline
    saveLogin(uOther, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-other')));
    polls = 0;
    pageHandler = () => {
      polls++;
      return { url: 'https://unlisted.example.org/login', password: false };
    };
    await keepAlive(new Date(baseT.getTime() + 180_000));
    assert.equal(polls, 1, 'unallowed host breaks immediately without polling');
    assert.equal(logins(uOther).find(l => l.id === 'web:ssoapp')!.expired, true);

    // 5. Transient Playwright navigation error ("Execution context was destroyed, most likely because of a navigation") during silent SSO -> retries and settles cleanly!
    const { setDisallowed } = await import('../src/connections.ts');
    saveLogin(uOk, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-nav')));
    polls = 0;
    back = state('nav-refreshed');
    pageHandler = () => {
      polls++;
      if (polls === 1) return { url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize', password: false };
      if (polls === 2) return { _status: 500, error: 'page.isVisible: Execution context was destroyed, most likely because of a navigation' };
      return { url: 'https://app.example.com/home', password: false };
    };
    await keepAlive(new Date(baseT.getTime() + 20 * 60_000));
    assert.equal(polls, 3, 'retried transient Playwright navigation 500 and settled back onto app origin');
    assert.equal(logins(uOk).find(l => l.id === 'web:ssoapp')!.expired, undefined);
    assert.deepEqual(JSON.parse(secret(uOk, 'web:ssoapp')), state('nav-refreshed'));

    // 6. Mid-turn secondary-host disallow + cancelUnpermittedKeepAlives() immediately aborts settle without expiring!
    process.env.RF_KEEPALIVE_SETTLE_MS = '10000';
    process.env.RF_KEEPALIVE_POLL_MS = '2000';
    saveLogin(uOk, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-cancel')));
    polls = 0;
    deleted.length = 0;
    const cancelAt = Date.now();
    pageHandler = () => {
      polls++;
      if (polls === 1) {
        setTimeout(() => {
          setDisallowed(['login.microsoftonline.com']);
          void cancelUnpermittedKeepAlives();
        }, 30);
      }
      return { url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize', password: false };
    };
    try {
      await keepAlive(new Date(baseT.getTime() + 40 * 60_000));
    } finally {
      setDisallowed([]);
    }
    assert.ok(Date.now() - cancelAt < 1500, 'mid-turn secondary-host disallow woke and closed keepalive immediately');
    assert.ok(deleted.includes('b9'), 'session closed immediately on policyStale cancellation');
    assert.equal(logins(uOk).find(l => l.id === 'web:ssoapp')!.expired, undefined, 'mid-turn policy revocation must not mark login expired');
    assert.deepEqual(JSON.parse(secret(uOk, 'web:ssoapp')), state('prior-cancel'));

    // 7. Temporary secondary-host disallow blocking silent SSO document nav -> schedules retry, never marks healthy login expired!
    process.env.RF_KEEPALIVE_SETTLE_MS = '300';
    process.env.RF_KEEPALIVE_POLL_MS = '25';
    saveLogin(uOk, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify({
      cookies: [
        { name: 'sid', value: 'app-ok', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
        { name: 'sso', value: 'sso-ok', domain: 'login.microsoftonline.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
      ],
      origins: [],
    }));
    const prevReq = requested;
    setDisallowed(['login.microsoftonline.com']);
    requested = [{ method: 'GET', url: 'https://login.microsoftonline.com/tenant/oauth2/authorize?state=<str>', dest: 'document', status: 403, blocked: 'disallowed by policy', dispatch: 'not_dispatched' }];
    pageHandler = () => ({ url: 'https://login.microsoftonline.com/tenant/oauth2/authorize?state=secret', password: false });
    try {
      await keepAlive(new Date(baseT.getTime() + 60 * 60_000));
    } finally {
      requested = prevReq;
      setDisallowed([]);
    }
    assert.equal(logins(uOk).find(l => l.id === 'web:ssoapp')!.expired, undefined, 'temporary secondary-host proxy block must not permanently expire login');

    // 8. Empty RF_KEEPALIVE_SETTLE_MS="" falls back to default (not 0ms), and blob:/ftp:/empty URLs are rejected cleanly without TypeError!
    process.env.RF_KEEPALIVE_SETTLE_MS = '';
    process.env.RF_KEEPALIVE_POLL_MS = '20';
    saveLogin(uOk, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state('prior-empty-env')));
    polls = 0;
    back = state('empty-env-ok');
    pageHandler = () => {
      polls++;
      return polls === 1
        ? { url: 'https://login.microsoftonline.com/tenant/oauth2', password: false }
        : { url: 'https://app.example.com/home', password: false };
    };
    await keepAlive(new Date(baseT.getTime() + 80 * 60_000));
    assert.equal(polls, 2, 'empty RF_KEEPALIVE_SETTLE_MS="" must not collapse settle window to 0ms');
    assert.equal(logins(uOk).find(l => l.id === 'web:ssoapp')!.expired, undefined);

    process.env.RF_KEEPALIVE_SETTLE_MS = '300';
    saveLogin(uOk, { ...website('ssoapp', 'SSO App') }, JSON.stringify(state('pause-uok')));
    for (const [idx, badUrl] of ['blob:https://app.example.com/fake-uuid', 'ftp://login.microsoftonline.com/file', ''].entries()) {
      saveLogin(uOther, { ...website('ssoapp', 'SSO App'), keepalive: until }, JSON.stringify(state(`prior-bad-${idx}`)));
      polls = 0;
      pageHandler = () => { polls++; return { url: badUrl, password: false }; };
      await keepAlive(new Date(baseT.getTime() + (100 + idx * 20) * 60_000));
      assert.equal(polls, 1, `non-http/empty URL ${JSON.stringify(badUrl)} breaks immediately`);
      assert.equal(logins(uOther).find(l => l.id === 'web:ssoapp')!.expired, true, `${JSON.stringify(badUrl)} is not treated as a healthy settled page`);
    }
  } finally {
    writeJson('grants.json', everyone);
    pageHandler = origHandler;
    shown = origPage;
    if (prevSettle === undefined) delete process.env.RF_KEEPALIVE_SETTLE_MS; else process.env.RF_KEEPALIVE_SETTLE_MS = prevSettle;
    if (prevPoll === undefined) delete process.env.RF_KEEPALIVE_POLL_MS; else process.env.RF_KEEPALIVE_POLL_MS = prevPoll;
  }
});

test("a keepalive page on a host the website reaches, such as its identity provider's sign-in address with a hint that skips its choice of sign-in, starts a turn whose browser reaches the website too, and the turn ends well only back on the website's own address", async () => {
  const prevSettle = process.env.RF_KEEPALIVE_SETTLE_MS, prevPoll = process.env.RF_KEEPALIVE_POLL_MS;
  process.env.RF_KEEPALIVE_SETTLE_MS = '300';
  process.env.RF_KEEPALIVE_POLL_MS = '25';
  const origPage = shown, origHandler = pageHandler;
  const u = 'idp-hint@demo.test', until = new Date(2026, 11, 20).toISOString(), t = new Date(2026, 11, 12, 9, 0);
  const signIn = 'https://auth.example.com/realms/r/protocol/openid-connect/auth?client_id=app&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&response_type=code&scope=openid&code_challenge_method=S256&code_challenge=rfkeepaliverfkeepaliverfkeepaliverfkeepalive&kc_idp_hint=saml';
  let polls = 0;
  const turn = async (pages: { url: string; password: boolean }[], minute: number, prior: string) => {
    saveLogin(u, { ...website('idpapp', 'IdP App'), keepalive: until }, JSON.stringify(state(prior)));
    [polls, starts.length] = [0, 0];
    pageHandler = () => pages[Math.min(polls++, pages.length - 1)];
    await keepAlive(new Date(t.getTime() + minute * 60_000));
    return logins(u).find(l => l.id === 'web:idpapp')!;
  };
  try {
    writeJson('users.json', { [alice]: { role: 'admin' }, [u]: { role: 'user' } });
    writeJson('capabilities.json', { keepalive: [u] });
    writeJson('grants.json', { ...everyone, [`${u} idpapp`]: { workspace: 'w', person: u, site: 'idpapp', reason: 'tests', at: '', state: 'approved' } });
    sites({ idpapp: { url: 'https://app.example.com/home', hosts: ['auth.example.com', 'login.microsoftonline.com'], writeback: true, keepalive: signIn, every: 10 } });
    back = state('signed in again');
    let login = await turn([
      { url: 'https://auth.example.com/realms/r/broker/saml/login', password: false },
      { url: 'https://login.microsoftonline.com/tenant/saml2', password: false },
      { url: 'https://app.example.com/callback?code=x', password: false },
    ], 0, 'before');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].split(' ')[0], signIn, 'the turn starts at the sign-in address');
    assert.deepEqual(starts[0].split(' ')[1].split(',').sort(), ['app.example.com', 'auth.example.com', 'login.microsoftonline.com'], 'and its browser reaches the website too');
    assert.equal(polls, 3, "it waits past the identity provider's pages until it is back on the website");
    assert.equal(login.expired, undefined);
    assert.deepEqual(JSON.parse(secret(u, 'web:idpapp')), state('signed in again'));
    login = await turn([{ url: 'https://auth.example.com/realms/r/login-actions/authenticate', password: false }], 20, 'stuck');
    assert.equal(login.expired, true, "a page left on the identity provider's host, asking no password, is not the website: the login expired");
    assert.deepEqual(JSON.parse(secret(u, 'web:idpapp')), state('stuck'), 'and its state stays');
    login = await turn([{ url: 'https://login.microsoftonline.com/tenant/saml2', password: true }], 40, 'asked');
    assert.deepEqual([polls, login.expired], [1, true], 'a password asked for at the identity provider: the login expired at once');
  } finally {
    writeJson('grants.json', everyone);
    pageHandler = origHandler;
    shown = origPage;
    if (prevSettle === undefined) delete process.env.RF_KEEPALIVE_SETTLE_MS; else process.env.RF_KEEPALIVE_SETTLE_MS = prevSettle;
    if (prevPoll === undefined) delete process.env.RF_KEEPALIVE_POLL_MS; else process.env.RF_KEEPALIVE_POLL_MS = prevPoll;
  }
});

test("a keepalive turn whose page is on a host the deployment no longer lets the website reach is skipped, said without its query, and one whose page changes meanwhile stops, the login as it was", async () => {
  const prevSettle = process.env.RF_KEEPALIVE_SETTLE_MS, prevPoll = process.env.RF_KEEPALIVE_POLL_MS;
  process.env.RF_KEEPALIVE_SETTLE_MS = '300';
  process.env.RF_KEEPALIVE_POLL_MS = '25';
  const origPage = shown, origHandler = pageHandler, origError = console.error;
  const { setDisallowed } = await import('../src/connections.ts');
  const u = 'idp-skip@demo.test', until = new Date(2026, 11, 20).toISOString(), t = new Date(2026, 11, 13, 9, 0);
  const signIn = 'https://auth.example.com/realms/r/protocol/openid-connect/auth?client_id=app&kc_idp_hint=saml';
  const site = { url: 'https://app.example.com/home', hosts: ['auth.example.com', 'login.microsoftonline.com'], writeback: true, keepalive: signIn, every: 10 };
  const said: string[] = [], login = () => logins(u).find(l => l.id === 'web:idpskip')!;
  try {
    writeJson('users.json', { [alice]: { role: 'admin' }, [u]: { role: 'user' } });
    writeJson('capabilities.json', { keepalive: [u] });
    writeJson('grants.json', { ...everyone, [`${u} idpskip`]: { workspace: 'w', person: u, site: 'idpskip', reason: 'tests', at: '', state: 'approved' } });
    sites({ idpskip: site });
    saveLogin(u, { ...website('idpskip', 'IdP Skip'), keepalive: until }, JSON.stringify(state('prior')));
    starts.length = 0;
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(' ')); };
    setDisallowed(['auth.example.com']);
    try {
      await keepAlive(t);
    } finally {
      setDisallowed([]);
      console.error = origError;
    }
    assert.deepEqual([starts.length, login().expired], [0, undefined], 'no browser, and the login as it was');
    const skip = said.find(s => s.includes(`${u}'s login to idpskip alive: skipped`));
    assert.ok(skip, said.join('\n'));
    assert.ok(skip.includes('https://auth.example.com/realms/r/protocol/openid-connect/auth') && !skip.includes('kc_idp_hint'), skip);
    let polls = 0;
    back = state('from the old page');
    pageHandler = () => {
      if (polls++ === 0) sites({ idpskip: { ...site, keepalive: '/home' } });
      return polls === 1 ? { url: 'https://login.microsoftonline.com/tenant/saml2', password: false } : { url: 'https://app.example.com/home', password: false };
    };
    await keepAlive(new Date(t.getTime() + 20 * 60_000));
    assert.equal(login().expired, undefined);
    assert.deepEqual(JSON.parse(secret(u, 'web:idpskip')), state('prior'), 'a turn whose page is no longer the keepalive page saves nothing');
  } finally {
    console.error = origError;
    writeJson('grants.json', everyone);
    pageHandler = origHandler;
    shown = origPage;
    if (prevSettle === undefined) delete process.env.RF_KEEPALIVE_SETTLE_MS; else process.env.RF_KEEPALIVE_SETTLE_MS = prevSettle;
    if (prevPoll === undefined) delete process.env.RF_KEEPALIVE_POLL_MS; else process.env.RF_KEEPALIVE_POLL_MS = prevPoll;
  }
});

test("saving a sign-in keeps its login alive until a time within the next 7 days, if given, and a sign-in without one no longer", async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  const id = await startSignIn(alice, 'crm', ''), week = Date.now() + 7 * 86_400_000;
  for (const t of [new Date(Date.now() - 60_000).toISOString(), new Date(week + 60_000).toISOString(), 'Friday', null])
    await assert.rejects(endSignIn(alice, id, true, t), /keepalive: a time within the next 7 days, until which your login is kept alive/, String(t));
  await endSignIn(alice, id, true, new Date(week - 60_000).toISOString());
  assert.equal(logins(alice).find(l => l.id === 'web:crm')!.keepalive, new Date(week - 60_000).toISOString());
  await endSignIn(alice, await startSignIn(alice, 'crm', ''), true);
  assert.equal(logins(alice).find(l => l.id === 'web:crm')!.keepalive, undefined);
});

test("a sign-in whose website an admin archived meanwhile closes and saves nothing", async t => {
  signOut(alice, 'web:crm');
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  const id = await startSignIn(alice, 'crm', '');
  t.after(async () => { if (isSignIn(alice, id)) await endSignIn(alice, id, false); });
  await setCatalogSite(asPerson(alice)!, 'crm', { status: 'archived' });
  assert.equal(isSignIn(alice, id), false);
  await assert.rejects(endSignIn(alice, id, true), (e: { status: number; message: string }) => e.status === 404 && /no such sign-in/.test(e.message));
  assert.ok(!logins(alice).some(l => l.id === 'web:crm'));
});

test("a person's keepalive turn that fails leaves the others' to go on, and a person disabled has none", async () => {
  const carol = 'carol@demo.test', until = new Date(2026, 10, 12).toISOString();
  sites({ pa: { url: 'https://pa.example.com/app/Account/Login', hosts: ['sso.example.com'], writeback: true, keepalive: '/app/', every: 8 } });
  writeJson('users.json', { [carol]: { role: 'user' }, [alice]: { role: 'admin' } });
  writeJson('capabilities.json', { keepalive: [carol] });
  saveLogin(carol, { ...website('pa', 'Portal'), keepalive: until }, JSON.stringify(state('refused')));
  saveLogin(alice, { ...website('pa', 'Portal'), keepalive: until }, JSON.stringify(state('signed in again')));
  [states.length, back, shown] = [0, state('kept alive again'), { url: 'https://pa.example.com/app/Home', password: false }];
  await keepAlive(new Date(2026, 10, 10, 9));
  assert.deepEqual(states, [state('refused'), state('signed in again')], "carol's first, refused");
  assert.deepEqual(JSON.parse(secret(alice, 'web:pa')), state('kept alive again'));
  writeJson('users.json', { [carol]: { role: 'user', disabled: true }, [alice]: { role: 'admin' } });
  states.length = 0;
  await keepAlive(new Date(2026, 10, 10, 9, 10));
  assert.deepEqual(states, [state('kept alive again')], 'nor for carol, disabled');
  writeJson('users.json', { [alice]: { role: 'admin' } });
});

test("a run gets its browser on a website only where its runner's grant to it in the instance's workspace is approved, else goes on without it, logged once; a login is kept alive only while a grant of its person's is approved, and revoked, signed out", async () => {
  const bob = 'bob@demo.test', until = new Date(2026, 10, 9).toISOString();
  writeJson('users.json', { [alice]: { role: 'admin', name: 'Alice Ng' }, [bob]: { role: 'user' } });
  saveTree({ ...tree(), workspaces: { w: { ...tree().workspaces.w, members: [bob] } } });
  sites({ bank: { url: 'https://bank.example.com', hosts: [], writeback: false, keepalive: '/home', every: 10, profile: { what: 'A bank', category: 'bank', risk: 'low', flags: [] } } });
  writeJson('capabilities.json', { keepalive: [bob] });
  writeJson('grants.json', {});
  saveLogin(alice, { ...website('bank', 'Bank'), keepalive: until }, JSON.stringify(state('alice')));
  saveLogin(bob, { ...website('bank', 'Bank'), keepalive: until }, JSON.stringify(state('bob')));
  const his = running('b2', ['web:bank'], 1, bob);
  const first = new Browsers(his, 1);
  for (const _ of [1, 2]) await assert.rejects(first.browser('bank'), { message: "bob@demo.test has no approved grant to use bank in Acme, so this run goes on without it: they ask for one on the Logins page, under bank, choosing Acme, and it then waits on Acme's owners, Alice Ng, to approve it" });
  assert.deepEqual(his.log.filter(e => e.action === 'refused').map(e => e.run), [1], 'logged once a run');
  const { id } = await ask(asPerson(bob)!, 'bank', 'w', 'daily balances');
  const pending = running('b2-pending', ['web:bank'], 2, bob);
  await assert.rejects(new Browsers(pending, 2).browser('bank'), { message: `bob@demo.test has no approved grant to use bank in Acme, so this run goes on without it: they asked for one on ${grants()[id].at.slice(0, 10)}, which waits on Acme's owners, Alice Ng, to approve it` }, 'asked is not approved');
  decide(asPerson(alice)!, id, true, '');
  const approvedInst = running('b2-approved', ['web:bank'], 3, bob);
  approvedInst.append('server', 'run', { run: 4, runner: bob, initiator: bob, authority: authority(approvedInst) });
  const run = new Browsers(approvedInst, 3), heard: string[] = [], hear = (x: string) => heard.push(x);
  changes.on('change', hear);
  assert.equal(await run.browser('bank'), 'b9');
  changes.off('change', hear);
  assert.deepEqual([heard, [...run.watchable()]], [[approvedInst.id], [['bank', 'b9']]], "its instance's page hears it opened, for whoever sees the instance to watch");
  await run.close();
  [states.length, shown] = [0, { url: 'https://bank.example.com/home', password: false }];
  await keepAlive(new Date(2026, 10, 2, 9));
  assert.deepEqual(states, [state('bob')], 'kept alive for bob, whose grant is approved, not for alice, who has none');
  revoke(asPerson(alice)!, id);
  assert.ok(!logins(bob).some(l => l.id === 'web:bank'), 'revoked, with nothing left pending or approved, bob is signed out of it');
  await assert.rejects(new Browsers(approvedInst, 4).browser('bank'), /series authority has ended/);
  signOut(alice, 'web:bank');
  writeJson('users.json', { [alice]: { role: 'admin' } });
  writeJson('grants.json', everyone);
});

test('a request lapses a week after it was asked, and a login no approved grant uses is signed out a week after its sign-in', async () => {
  const bob = 'bob@demo.test', week = 7 * 86_400_000, since = new Date().toISOString();
  writeJson('users.json', { [alice]: { role: 'admin' }, [bob]: { role: 'user' } });
  sites({ bank: { url: 'https://bank.example.com', hosts: [] }, crm: { url: 'https://crm.example.com', hosts: [] } });
  writeJson('grants.json', {});
  saveLogin(bob, { ...website('bank', 'Bank'), since }, '{}');
  saveLogin(bob, { ...website('crm', 'CRM'), since }, '{}');
  const { id: asked } = await ask(asPerson(bob)!, 'bank', 'w', 'balances'), { id: used } = await ask(asPerson(bob)!, 'crm', 'w', 'invoices');
  decide(asPerson(alice)!, used, true, '');
  lapse(Date.now() + week - 60_000);
  const theirs = () => logins(bob).map(l => l.id).filter(id => ['web:bank', 'web:crm'].includes(id));
  assert.deepEqual([grants()[asked].state, theirs()], ['pending', ['web:bank', 'web:crm']], 'not yet a week');
  lapse(Date.now() + week + 60_000);
  assert.deepEqual([grants()[asked].state, grants()[used].state, theirs()], ['lapsed', 'approved', ['web:crm']], 'the request lapsed, and the login it waited on went with it; the approved one stays');
  const { by, op, grants: lapsed } = JSON.parse(readFileSync(join(rfDir(), 'log.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.deepEqual([by, op, lapsed], ['server', 'lapse', [asked]], "an act of the server's, in the system's log");
  signOut(bob, 'web:crm');
  writeJson('users.json', { [alice]: { role: 'admin' } });
  writeJson('grants.json', everyone);
});

test('the server takes requests once the browser service lists the browsers a restart left, while they close, even if a close never answers, and 10 s after a list that never comes', async t => {
  let list!: () => void, sawList!: () => void, sawClose!: () => void;
  const listing = new Promise<void>(ok => { list = ok; }), listed = new Promise<void>(ok => { sawList = ok; }), closing = new Promise<void>(ok => { sawClose = ok; });
  const start = async (service: RequestListener) => {
    const reaper = createServer(service), probe = createServer();
    await new Promise<void>(ok => reaper.listen(0, '127.0.0.1', ok));
    await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
    const port = (probe.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
    await new Promise<void>(ok => probe.close(() => ok()));
    const proc = spawn(process.execPath, [join(import.meta.dirname, '../src/server.ts'), join(tmp, `startup-${port}`), String(port)], {
      env: { ...process.env, RF_BROWSER_CLOSE_MS: undefined, RF_BROWSER_URL: `http://127.0.0.1:${(reaper.address() as { port: number }).port}`, RF_PUBLIC_URL: base, RF_OIDC_ISSUER: 'https://login.test', RF_OIDC_CLIENT_ID: 'client' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const ready = new Promise<void>((ok, fail) => {
      proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
      proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
    });
    t.after(async () => {
      proc.kill();
      await once(proc, 'exit');
      reaper.closeAllConnections();
      reaper.close();
    });
    return { base, ready };
  };
  const { base, ready } = await start(async (req, res) => {
    if (req.url === '/capabilities') return res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
    if (req.method !== 'GET') return sawClose();
    sawList();
    await listing;
    res.end('[{"id":"leftover"}]');
  });
  await listed;
  await assert.rejects(fetch(base), /fetch failed/);
  list();
  await closing;
  await ready;
  assert.equal((await fetch(base)).status, 200, 'takes requests while the close hangs');
  const silent = await start(() => {}), since = Date.now();
  await silent.ready;
  assert.ok(Date.now() - since < 15_000);
  assert.equal((await fetch(silent.base)).status, 200);
});

test("as the server starts, the browsers a restart left open on the service close: a run's keeps its request log and hands its login back, as its run would have, and a sign-in's just goes", async t => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('before')));
  const inst = running('2027-12b', ['web:crm'], 4), cut = new Browsers(inst, 4);
  await cut.browser('crm');
  clearTimeout(cut.bySite.get('crm')!.idle);
  // One whose instance is gone closes all the same, and the rest after it.
  writeJson('browsers.json', { ...JSON.parse(readFileSync(join(tmp, '.rf', 'browsers.json'), 'utf8')), lost: { inst: 'gone', run: 1, site: 'crm', email: alice, since: '', writeback: false, file: 'browser/run 1 crm.jsonl', auditV2: true } });
  [listed, back] = [['lost', 'b9', 'signin'], state('as it was cut')];
  deleted.length = 0;
  t.mock.method(console, 'error', () => {});
  await (await reap()).closed;
  assert.deepEqual(deleted.sort(), ['b9', 'lost', 'signin']);
  assert.deepEqual(inst.log.filter(e => e.op === 'browser').map(e => [e.run, e.site, e.requests, e.writes, e.file]), [[4, 'crm', 1, 0, 'browser/run 4 crm.jsonl']]);
  assert.equal(readFileSync(join(inst.dir, 'browser/run 4 crm.jsonl'), 'utf8'), `${JSON.stringify({ n: 1, ...plain[0] })}\n`);
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('as it was cut'));
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, '.rf', 'browsers.json'), 'utf8')), {}, 'nothing left to reap');
});

test('only admins allow hosts, even within the existing domain or before any grant is approved', async t => {
  const { addCatalogHost } = await import('../src/browsers.ts');
  t.after(() => writeJson('grants.json', everyone));
  sites({ crm: { url: 'https://crm.example.com/', hosts: [], writeback: false } });
  await assert.rejects(addCatalogHost({ email: alice, name: 'Alice', role: 'user', groups: [] }, 'crm', 'upload.example.com'), (e: { status: number }) => e.status === 403);
  assert.deepEqual(catalogSitesView().crm.hosts, []);
  await addCatalogHost(asPerson(alice)!, 'crm', 'upload.example.com');
  assert.deepEqual(catalogSitesView().crm.hosts, ['upload.example.com']);
  writeJson('grants.json', {});
  await assert.rejects(addCatalogHost({ email: alice, name: 'Alice', role: 'user', groups: [] }, 'crm', 'no-grant.example.com'), (e: { status: number }) => e.status === 403, 'not even before any workspace has approved the login');
});

test('removing a host closes open sign-ins for that website', async () => {
  const { removeCatalogHost } = await import('../src/browsers.ts');
  sites({ crm: { url: 'https://crm.example.com/', hosts: ['cdn.example.com'], writeback: false } });
  const id = await startSignIn(alice, 'crm', '');
  await removeCatalogHost(asPerson(alice)!, 'crm', 'cdn.example.com');
  assert.equal(isSignIn(alice, id), false, 'open sign-in is closed when a website host is removed');
});

test('two hosts allowed at once both stay on the website', async () => {
  const { addCatalogHost } = await import('../src/browsers.ts');
  sites({ crm: { url: 'https://crm.example.com/', hosts: [], writeback: false } });
  await Promise.all(['one.example.com', 'two.example.com'].map(h => addCatalogHost(asPerson(alice)!, 'crm', h)));
  assert.deepEqual([...catalogSitesView().crm.hosts].sort(), ['one.example.com', 'two.example.com']);
});

test("an admin's internal exception is exact and shared: anyone signs in there, but still only admins allow another host", async () => {
  const { addCatalogHost, addCatalogSite } = await import('../src/browsers.ts'), { letIn } = await import('../src/connections.ts');
  const alice = 'alice@demo.test', bob = 'bob@demo.test', carol = 'carol@demo.test', admin = { email: alice, name: 'Alice', role: 'admin', groups: [] } as never, user = (email: string) => ({ email, name: email, role: 'user', groups: [] }) as never;
  sites({});
  await addCatalogSite(admin, 'intra', { url: 'https://10.1.2.3/' });
  await assert.rejects(startSignIn(bob, 'intra', ''), /^Error: 10\.1\.2\.3 is at an internal address: a website reaches one only where an admin lets it$/);
  await assert.rejects(addCatalogHost(user(bob), 'intra', '10.9.8.7'), (e: { status: number }) => e.status === 403);
  await assert.rejects(setCatalogSite(user(bob), 'intra', { internal: 'true' }), /admins manage deployment websites/);

  // The admin lets the website reach internal addresses: everyone signs in there.
  await setCatalogSite(admin, 'intra', { internal: 'true' });
  assert.deepEqual(Object.keys(letIn()), ['10.1.2.3']);
  for (const p of [bob, carol]) {
    await endSignIn(p, await startSignIn(p, 'intra', ''), false);
    assert.equal(opened.at(-1)!.site.open, true);
    assert.ok(opened.at(-1)!.site.hosts.includes('10.1.2.3'), `${p}'s sign-in reaches the approved exact internal host`);
    assert.ok(!opened.at(-1)!.site.hosts.includes('10.9.8.7'), 'not an unapproved internal host');
    assert.ok(!('internal' in catalogSitesView().intra), 'nothing set on the website itself');
  }

  await addCatalogHost(admin, 'intra', '10.9.8.7', undefined, { confirmInternal: true });
  await assert.rejects(addCatalogHost(user(bob), 'intra', '10.9.8.7'), (e: { status: number }) => e.status === 403, 'shared internal reach is not permission for a person to allow hosts');
  assert.deepEqual(catalogSitesView().intra.hosts, ['10.9.8.7']);
  const acts = readFileSync(join(tmp, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a.op === 'internal');
  assert.deepEqual(acts.map(a => [a.by, a.site, a.hosts, a.let]), [[alice, 'intra', ['10.1.2.3'], true], [alice, 'intra', ['10.9.8.7'], true]]);

  // An admin lets it no more: no one's website reaches those hosts until one lets them again.
  await setCatalogSite(admin, 'intra', { internal: 'false' });
  assert.deepEqual(Object.keys(letIn()), []);
  for (const p of [alice, bob, carol]) await assert.rejects(startSignIn(p, 'intra', ''), /is at an internal address/);
  sites({});
});

test('old website internal flags do not let browsers reach hosts absent from the shared record', async () => {
  sites({ crm: { url: 'https://crm.example.com/', hosts: ['10.1.2.3'], writeback: false, internal: true } });
  saveLogin(alice, website('crm', 'CRM'), '{}');
  const browsers = new Browsers(running('internal-removed', ['web:crm']), 1);
  try {
    await browsers.browser('crm');
    assert.equal(publics.at(-1), true);
  } finally {
    await browsers.close();
  }
});

test('setCatalogSite clears a website sign-in header and its sealed token when header is empty string', async () => {
  const { personDir, seal } = await import('../src/logins.ts');
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true, header: 'x-bot-token' } });
  seal(alice, 'web:crm.header', 'secret-token');
  assert.equal(existsSync(join(personDir(alice), 'web:crm.header.sealed')), true);
  await setCatalogSite(asPerson(alice)!, 'crm', { header: '' });
  assert.equal(catalogSitesView().crm.header, undefined);
  assert.equal(existsSync(join(personDir(alice), 'web:crm.header.sealed')), false);
});

test('closeUnlent closes an idle browser on login expiry or grant revocation without logging expired or refused until the run asks again', async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: false } });
  writeJson('grants.json', everyone);
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('s1')));
  const inst = running('2028-03', ['web:crm'], 1);
  const run = new Browsers(inst, 1);
  await run.browser('crm');
  saveLogin(alice, { ...website('crm', 'CRM'), expired: true }, JSON.stringify(state('s1')));
  await run.closeUnlent();
  assert.equal(run.bySite.size, 0);
  assert.equal(inst.log.some(e => e.op === 'expired' || e.action === 'refused'), false);
  await assert.rejects(() => run.browser('crm'), /expired/);
  assert.equal(inst.log.some(e => e.op === 'expired'), true);
});

test('keepAlive preserves existing sealed login state when browser close returns null state', async () => {
  const until = new Date(2026, 11, 20).toISOString();
  sites({ crm: { url: 'https://crm.example.com/home', hosts: [], writeback: true, keepalive: '/home', every: 10 } });
  writeJson('grants.json', everyone);
  saveLogin(alice, { ...website('crm', 'CRM'), keepalive: until }, JSON.stringify(state('good-session')));
  const wasBack = back;
  [back, shown] = [null as any, { url: 'https://crm.example.com/home', password: false }];
  try {
    await keepAlive(new Date(2026, 11, 10, 9, 0));
  } finally {
    back = wasBack;
  }
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('good-session'));
});

test('run writeback trims cookies and origins to allowed hosts and rejects oversized browser-service responses cleanly', async () => {
  const { createServer } = await import('node:http');
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
  writeJson('grants.json', everyone);
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('initial')));
  const wasBack = back;
  back = {
    cookies: [
      ...state('refreshed').cookies,
      { name: 'poison', value: 'x', domain: 'evil.test', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
      { name: 'super', value: 'y', domain: '.com', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
    ],
    origins: [
      { origin: 'https://crm.example.com', localStorage: [{ name: 'ok', value: '1' }] },
      { origin: 'https://evil.test', localStorage: [{ name: 'bad', value: '2' }] },
    ],
  };
  try {
    const inst = running('2028-04', ['web:crm'], 1);
    const run = new Browsers(inst, 1);
    await run.browser('crm');
    await run.close();
  } finally {
    back = wasBack;
  }
  const saved = JSON.parse(secret(alice, 'web:crm'));
  assert.deepEqual(saved.cookies.map((c: any) => [c.domain, c.value]), [['.example.com', 'refreshed']]);
  assert.deepEqual(saved.origins.map((o: any) => o.origin), ['https://crm.example.com']);

  oversizeClose = true;
  try {
    const run2 = new Browsers(running('2028-05', ['web:crm'], 1), 1);
    await run2.browser('crm');
    await assert.rejects(() => run2.close(), { status: 502 });
  } finally {
    oversizeClose = false;
  }
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')).cookies.map((c: any) => c.value), ['refreshed']);
});

test('ending a person\'s sign-ins invalidates an opening browser and a save already closing its browser', { timeout: 5000 }, async () => {
  const { endSignIns } = await import('../src/browsers.ts');
  for (const mode of ['saving', 'opening']) {
    sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: true } });
    saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('initial')));
    const id = mode === 'saving' ? await startSignIn(alice, 'crm', '') : undefined;
    let release!: () => void;
    const gate = new Promise<void>(ok => { release = ok; });
    if (mode === 'opening') openGate = gate;
    else closeGate = gate;
    const before = mode === 'opening' ? states.length : deleted.length;
    const outcome = Promise.allSettled([mode === 'opening' ? startSignIn(alice, 'crm', '') : endSignIn(alice, id!, true)]);
    try {
      while ((mode === 'opening' ? states.length : deleted.length) === before) await sleep(5);
      await endSignIns(alice);
      release();
      const [result] = await outcome;
      assert.equal(result.status, 'rejected', mode);
      if (result.status === 'rejected') assert.equal(result.reason.status, mode === 'saving' ? 410 : 409);
      assert.equal(isSignIn(alice, 'b9'), false);
      assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), state('initial'));
    } finally {
      release();
      openGate = closeGate = undefined;
      await outcome;
      await endSignIns(alice);
    }
  }
});

test('saved browser state excludes disallowed exact hosts while preserving wildcard subdomains and their parent-domain cookies', async () => {
  const { setDisallowed } = await import('../src/connections.ts');
  const wasBack = back, wasRequested = requested;
  const domains = ['crm.example.com', 'denied.external.test', 'sub.assets.example.net', '.assets.example.net', '.example.net', 'assets.example.net'];
  back = { cookies: domains.map(d => state(d, d).cookies[0]), origins: domains.filter(d => !d.startsWith('.')).map(d => ({ origin: `https://${d}`, localStorage: [] })) };
  requested = domains.filter(d => !d.startsWith('.')).map(d => ({ method: 'GET', url: `https://${d}/`, status: 200, live: true }));
  try {
    for (const mode of ['writeback', 'sign-in']) {
      setDisallowed([]);
      sites({ crm: { url: 'https://crm.example.com', hosts: ['denied.external.test', '*.assets.example.net'], writeback: true } });
      writeJson('grants.json', everyone);
      saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('initial')));
      const run = new Browsers(running(`trim-disallowed-${mode}`, ['web:crm']), 1);
      const id = mode === 'writeback' ? await run.browser('crm') : await startSignIn(alice, 'crm', '');
      setDisallowed(['denied.external.test']);
      if (mode === 'writeback') await run.close();
      else await endSignIn(alice, id!, true);
      const saved = JSON.parse(secret(alice, 'web:crm'));
      assert.deepEqual(saved.cookies.map((c: { domain: string }) => c.domain), ['crm.example.com', 'sub.assets.example.net', '.assets.example.net', '.example.net'], mode);
      assert.deepEqual(saved.origins.map((o: { origin: string }) => o.origin), ['https://crm.example.com', 'https://sub.assets.example.net'], mode);
    }
  } finally {
    setDisallowed([]);
    back = wasBack;
    requested = wasRequested;
  }
});

test('malformed browser-service JSON does not expose saved cookies in its error', async () => {
  const { browserJson } = await import('../src/browsers.ts');
  await assert.rejects(browserJson('DELETE', '/sessions/malformed-state'), { status: 502, message: 'browser service: invalid JSON' });
});

test('browser-service error responses obey the same 64 MB bound as successful responses', async () => {
  const { browserJson } = await import('../src/browsers.ts');
  oversizeClose = true;
  oversizeStatus = 503;
  try {
    await assert.rejects(browserJson('DELETE', '/sessions/oversized-error'), { status: 502, message: 'browser service: response exceeded 64 MB' });
  } finally {
    oversizeClose = false;
    oversizeStatus = 200;
  }
});

test('revoking a shared internal exception closes open sign-ins for that starting host', async () => {
  const { revokeInternalHosts } = await import('../src/browsers.ts'), { setLetIn } = await import('../src/connections.ts');
  sites({ intra: { url: 'https://10.42.43.44/', hosts: [], writeback: false } });
  setLetIn(['10.42.43.44'], alice, true);
  const id = await startSignIn(alice, 'intra', '');
  assert.deepEqual(opened.at(-1)!.site.hosts, ['10.42.43.44']);
  setLetIn(['10.42.43.44'], alice, false);
  await revokeInternalHosts(['10.42.43.44']);
  assert.equal(isSignIn(alice, id), false, 'matching sign-in is closed on internal host revocation');
});

test('removing an internal host drops it from website hosts and closes open run browsers', async () => {
  const { addCatalogHost, revokeInternalHosts } = await import('../src/browsers.ts'), { setLetIn } = await import('../src/connections.ts');
  const admin = asPerson(alice)!;
  sites({ intra: { url: 'https://10.1.2.3/', hosts: [], writeback: false } });
  await setCatalogSite(admin, 'intra', { internal: true });
  await addCatalogHost(admin, 'intra', '10.9.8.7', undefined, { confirmInternal: true });
  writeJson('grants.json', { ...everyone, gi: { person: alice, site: 'intra', workspace: 'w', reason: '', at: '', state: 'approved' } });
  saveLogin(alice, website('intra', 'Intra'), JSON.stringify(state('intra-cookie')));

  const inst = running('2028-06', ['web:intra'], 1);
  const run = new Browsers(inst, 1);
  await run.browser('intra');
  assert.deepEqual(opened.at(-1)!.site.hosts.sort(), ['10.1.2.3', '10.9.8.7']);
  assert.equal(publics.at(-1), false);

  setLetIn(['10.9.8.7'], alice, false);
  await revokeInternalHosts(['10.9.8.7']);
  await run.closeUnlent();
  assert.equal(run.bySite.size, 0, 'open browser closed when an allowed internal host was revoked');
  assert.deepEqual(catalogSitesView().intra.hosts, []);

  await setCatalogSite(admin, 'intra', { internal: false });
  await run.closeUnlent();
  await run.browser('intra');
  assert.deepEqual(opened.at(-1)!.site.hosts, ['10.1.2.3']);
  assert.equal(publics.at(-1), true);
  await run.close();
});

test('real runs opt into audit shots, drain JPEGs incrementally and before close, and never block close on /shots errors', async () => {
  sites({ crm: { url: 'https://crm.example.com', hosts: [], writeback: false } });
  writeJson('grants.json', { ...everyone, gcrm: { person: alice, site: 'crm', workspace: 'w', reason: '', at: '', state: 'approved' } });
  saveLogin(alice, website('crm', 'CRM'), JSON.stringify(state('crm-cookie')));
  const jpg1 = Buffer.from([0xff, 0xd8, 0x01]).toString('base64'), jpg2 = Buffer.from([0xff, 0xd8, 0x02]).toString('base64');
  auditShots = [{ seq: 1, at: '2026-11-27T00:00:00Z', url: 'https://crm.example.com/a', jpeg: jpg1 }];
  nextId = 'ba1';
  try {
    // run === 0 (try) and print do NOT request audit
    const tryInst = running('2028-07-try', ['web:crm'], 0), tryB = new Browsers(tryInst, 0);
    await tryB.browser('crm');
    assert.equal(opened.at(-1)!.audit, undefined, 'try run does not enable audit');
    await tryB.close();

    // Real run (run > 0) requests audit: true and drains JPEGs incrementally via shoot() without delaying close()
    const inst = running('2028-07-audit', ['web:crm'], 2), run = new Browsers(inst, 2);
    await run.browser('crm');
    assert.equal(opened.at(-1)!.audit, true);
    await run.shoot();
    await run.shoot(); // no duplicate
    auditShots.push({ seq: 2, at: '2026-11-27T00:00:05Z', url: 'https://crm.example.com/b', jpeg: jpg2 });
    await run.shoot();
    await run.close();
    const shots = inst.log.filter(e => e.op === 'shot');
    assert.deepEqual(shots.map(e => [e.run, e.site, e.file]), [[2, 'crm', 'browser/run 2 crm s1.jpg'], [2, 'crm', 'browser/run 2 crm s2.jpg']]);
    assert.deepEqual(readFileSync(join(inst.dir, 'browser/run 2 crm s2.jpg')), Buffer.from(jpg2, 'base64'));
    assert.equal(statSync(join(inst.dir, 'browser/run 2 crm s1.jpg')).mode & 0o222, 0);

    // Website browsers skip legacy /screenshot when the service does not expose attested /shots
    auditShots = null;
    nextId = 'b1';
    const instD = running('2028-07-legacy', ['web:crm'], 4), runD = new Browsers(instD, 4);
    await runD.browser('crm');
    await runD.shoot();
    assert.equal(instD.log.filter(e => e.op === 'shot').length, 0, 'website skips unattested legacy /screenshot');
    await runD.close();

    // /shots error never blocks close()
    auditShots = [];
    auditFail = true;
    nextId = 'ba2';
    const inst2 = running('2028-07-err', ['web:crm'], 3), run2 = new Browsers(inst2, 3);
    await run2.browser('crm');
    await run2.close();
    assert.ok(deleted.includes('ba2'), 'DELETE still ran despite /shots failure');
  } finally {
    auditShots = null;
    auditFail = false;
    nextId = 'b9';
  }
});
