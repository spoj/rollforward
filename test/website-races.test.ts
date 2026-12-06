import { after, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, writeJson } from '../src/system.ts';
import type { Me } from '../src/auth.ts';

type Pause = { seen: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
const pauses = new Map<string, Pause>(), pendingPauses = new Set<Pause>(), sessions = new Map<string, string>(), hostPuts: { path: string; hosts: string[] }[] = [], sessionPosts: { hosts: string[]; start_url: string }[] = [], sessionDeletes: string[] = [], failPutPaths = new Set<string>();
const email = 'alice@company.test', url = 'https://vendor.review.test/';
let serial = 0, extraHosts: string[] = [], activeHostPuts = 0, maxHostPuts = 0;
const service = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://service');
  const raw = req.method === 'POST' || req.method === 'PUT' ? Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() : '';
  const body = raw ? JSON.parse(raw) : undefined;
  const isHostPut = req.method === 'PUT' && u.pathname.endsWith('/hosts');
  if (isHostPut) maxHostPuts = Math.max(maxHostPuts, ++activeHostPuts);
  const pending = pauses.get(`${req.method} ${u.pathname}`);
  if (pending) {
    pauses.delete(`${req.method} ${u.pathname}`);
    pending.seen.resolve();
    await pending.release.promise;
  }
  if (isHostPut) {
    hostPuts.push({ path: u.pathname, hosts: body.hosts });
    activeHostPuts--;
    if (failPutPaths.has(u.pathname)) return void res.writeHead(500).end('transient host update error');
  }
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'POST' && u.pathname === '/v4/sessions') {
    const id = `b${++serial}`;
    sessionPosts.push({ hosts: body.site.hosts, start_url: body.site.start_url });
    sessions.set(id, new URL(body.site.start_url).hostname);
    return void res.writeHead(201).end(JSON.stringify({ id }));
  }
  const id = u.pathname.split('/')[2], host = sessions.get(id)!;
  const log = [{ method: 'GET', url: `https://${host}/private?code=not-evidence`, status: 200, live: true }, ...extraHosts.map(h => ({ method: 'GET', url: `https://${h}/`, status: 200 }))];
  if (req.method === 'DELETE') {
    if (u.pathname.startsWith('/sessions/')) sessionDeletes.push(u.pathname);
    return void res.end(JSON.stringify({ state: { cookies: [{ name: 'sid', domain: host, value: id }], origins: [] }, log }));
  }
  if (u.pathname.endsWith('/log')) return void res.end(JSON.stringify(log));
  res.end('{}');
});
await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
Object.assign(process.env, { RF_BROWSER_URL: base, RF_BROWSER_KEY: 'browser-key', RF_PUBLIC_URL: 'https://rf.company.test' });
const { addCatalogHost, addCatalogSite, catalogSitesView, endSignIn, probeCapabilities, removeCatalogHost, revokeInternalHosts, setCatalogSite, startSignIn } = await import('../src/browsers.ts');
await probeCapabilities();
const admin: Me = { email: 'admin@company.test', name: 'Admin', role: 'admin', groups: [] };
const owner: Me = { email, name: 'Alice', role: 'user', groups: [] };
const { letIn, setLetIn } = await import('../src/connections.ts');
const { logins, personDir, saveLogin, seal, secret } = await import('../src/logins.ts');
after(async () => { await new Promise<void>(ok => service.close(() => ok())); });
beforeEach(t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-website-races-'));
  initSystem(root);
  writeJson('connections.json', {});
  writeJson('internal.json', {});
  extraHosts = [];
  delete process.env.RF_SIGNIN_S;
  t.after(async () => {
    for (const p of pendingPauses) p.release.resolve();
    pendingPauses.clear();
    rmSync(root, { recursive: true, force: true });
  });
});
function pause(t: TestContext, path: string) {
  const pending = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  pauses.set(path, pending);
  pendingPauses.add(pending);
  t.after(() => pending.release.resolve());
  return pending;
}
const portal = () => addCatalogSite(admin, 'portal', { url, header: 'x-bot-token' });
function oldLogin() {
  saveLogin(email, { id: 'web:portal', kind: 'website', name: 'portal', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:portal', name: 'portal' }] }, JSON.stringify({ cookies: [{ domain: 'vendor.review.test', value: 'original' }], origins: [] }));
  seal(email, 'web:portal.header', 'original-token');
}

for (const saving of [false, true]) test(`clearing a header prevents an open sign-in from restoring its token${saving ? ' during Save' : ''}`, async t => {
  await portal();
  oldLogin();
  const id = await startSignIn(email, 'portal', '');
  const pending = saving ? pause(t, `DELETE /sessions/${id}`) : undefined;
  const saved = pending ? assert.rejects(endSignIn(email, id, true), { status: 410 }) : undefined;
  if (pending) await pending.seen.promise;
  await setCatalogSite(admin, 'portal', { header: '' });
  assert.equal(existsSync(join(personDir(email), 'web:portal.header.sealed')), false);
  pending?.release.resolve();
  if (saved) await saved;
  else await assert.rejects(endSignIn(email, id, true), { status: 404 });
  assert.equal(existsSync(join(personDir(email), 'web:portal.header.sealed')), false);
  assert.equal(JSON.parse(secret(email, 'web:portal')).cookies[0].value, 'original');
});

test('canceling while the live log is pending prevents the same sign-in from saving', { timeout: 5000 }, async t => {
  await portal();
  const id = await startSignIn(email, 'portal', 'canceled-token'), pending = pause(t, `GET /sessions/${id}/log`);
  const saving = assert.rejects(endSignIn(email, id, true), { status: 410 });
  await pending.seen.promise;
  await endSignIn(email, id, false);
  pending.release.resolve();
  await saving;
  assert.deepEqual(logins(email), []);
  assert.equal(existsSync(join(personDir(email), 'web:portal.header.sealed')), false);
});

test('a newer sign-in cancels a pending live-log save without invalidating itself', { timeout: 5000 }, async t => {
  await portal();
  const first = await startSignIn(email, 'portal', 'first-token'), pending = pause(t, `GET /sessions/${first}/log`);
  const saving = assert.rejects(endSignIn(email, first, true), { status: 410 });
  await pending.seen.promise;
  const second = await startSignIn(email, 'portal', 'second-token');
  await endSignIn(email, second, true);
  pending.release.resolve();
  await saving;
  assert.equal(JSON.parse(secret(email, 'web:portal')).cookies[0].value, second);
  assert.deepEqual(JSON.parse(secret(email, 'web:portal.header')), { header: 'x-bot-token', value: 'second-token' });
});

test('an older browser opening cannot become current after a newer sign-in saves', { timeout: 5000 }, async t => {
  await portal();
  const pending = pause(t, 'POST /v4/sessions');
  const opening = assert.rejects(startSignIn(email, 'portal', 'first-token'), { status: 409 });
  await pending.seen.promise;
  const second = await startSignIn(email, 'portal', 'second-token');
  await endSignIn(email, second, true);
  pending.release.resolve();
  await opening;
  assert.equal(JSON.parse(secret(email, 'web:portal')).cookies[0].value, second);
  assert.deepEqual(JSON.parse(secret(email, 'web:portal.header')), { header: 'x-bot-token', value: 'second-token' });
});

test('archiving or replacing a website during close prevents its old sign-in from saving', { timeout: 5000 }, async t => {
  await portal();
  const id = await startSignIn(email, 'portal', 'old-token'), pending = pause(t, `DELETE /sessions/${id}`);
  const saving = assert.rejects(endSignIn(email, id, true), { status: 410 });
  await pending.seen.promise;
  await setCatalogSite(admin, 'portal', { status: 'archived' });
  await setCatalogSite(admin, 'portal', { status: 'active' });
  const replacement = catalogSitesView().portal;
  pending.release.resolve();
  await saving;
  assert.deepEqual(catalogSitesView().portal, replacement);
  assert.deepEqual(logins(email), []);
  assert.equal(existsSync(join(personDir(email), 'web:portal.header.sealed')), false);
});

test('concurrent route change or website replacement rejects pending internal and allow updates', async t => {
  const prevTunnel = process.env.RF_TUNNEL_URL;
  process.env.RF_TUNNEL_URL = base;
  t.after(() => { if (prevTunnel === undefined) delete process.env.RF_TUNNEL_URL; else process.env.RF_TUNNEL_URL = prevTunnel; });
  writeJson('vpns.json', { corp: { type: 'fortinet', gateway: 'vpn.company.test:443' } });
  writeJson('capabilities.json', { vpn: [email, admin.email] });
  await addCatalogSite(admin, 'intra', { url: 'https://10.9.8.7/' });
  // Route switches to VPN during setCatalogSite internal approval: must fail 409 and never enroll 10.9.8.7 in global internal.json
  const reroutes: Promise<void>[] = [];
  await assert.rejects(setCatalogSite(admin, 'intra', { internal: true }, () => {
    reroutes.push(setCatalogSite(admin, 'intra', { via: 'corp' }));
  }), { status: 409 });
  await Promise.all(reroutes);
  assert.equal(Boolean(letIn()['10.9.8.7']), false, 'switched-to-VPN website must not enroll its host in global internal.json');

  const replaceSite = (newUrl: string) => {
    const all = { ...catalogSitesView() };
    all.portal = { ...all.portal, url: newUrl, hosts: [], added: new Date(Date.now() + 1000).toISOString(), generation: (all.portal.generation ?? 0) + 1 };
    writeJson('websites.json', { version: 1, sites: all });
  };
  // Website replaced during addCatalogHost: replacement must not inherit decisions meant for the original
  await portal();
  await assert.rejects(addCatalogHost(admin, 'portal', 'files.example.net', () => replaceSite('https://other.review.test/')), { status: 409 });
  assert.deepEqual(catalogSitesView().portal.hosts, []);

  // Internal revocation during in-flight startSignIn POST /sessions closes the session and rejects sign-in
  await addCatalogSite(admin, 'intrasign', { url: 'https://10.9.8.13/' });
  setLetIn(['10.9.8.13'], admin.email, true);
  const opening = pause(t, 'POST /v4/sessions');
  const starting = assert.rejects(startSignIn(email, 'intrasign', ''), { status: 409 });
  await opening.seen.promise;
  setLetIn(['10.9.8.13'], admin.email, false);
  await revokeInternalHosts(['10.9.8.13']);
  opening.release.resolve();
  await starting;

  // Concurrent addCatalogSite for the same name must not let the second overwrite the first
  const [r1, r2] = await Promise.allSettled([addCatalogSite(admin, 'dup', { url: 'https://first.review.test/' }), addCatalogSite(admin, 'dup', { url: 'https://second.review.test/' })]);
  assert.deepEqual([r1.status, r2.status].sort(), ['fulfilled', 'rejected']);
  assert.equal((r1.status === 'rejected' ? r1.reason : (r2 as PromiseRejectedResult).reason).status, 409);
  assert.equal(catalogSitesView().dup.url, 'https://first.review.test/');

  // Revoking an internal host closes matching live sign-ins and drops the host from catalog websites while leaving unrelated sign-ins open
  await addCatalogSite(admin, 'intralive', { url: 'https://10.9.8.17/' });
  setLetIn(['10.9.8.17'], admin.email, true);
  const liveId = await startSignIn(email, 'intralive', '');
  hostPuts.length = 0;
  sessionDeletes.length = 0;
  await addCatalogHost(admin, 'intralive', '10.9.8.18', undefined, { confirmInternal: true });
  assert.equal(hostPuts.filter(p => p.path === `/sessions/${liveId}/hosts`).length, 0, 'addCatalogHost does not push hosts to open sign-in sessions');
  const corruptDir = personDir('corrupt@company.test');
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'websites.json'), '{not-json');
  setLetIn(['10.9.8.18'], admin.email, false);
  await revokeInternalHosts(['10.9.8.18']);
  assert.equal(sessionDeletes.includes(`/sessions/${liveId}`), true, 'revoking an internal host closes the matching sign-in');
  assert.deepEqual(catalogSitesView().intralive.hosts, [], 'revoked internal host is stripped from catalog site');

  // Removing a website host closes its sign-in and omits it from a subsequent startSignIn POST /sessions
  await addCatalogSite(admin, 'intrapre', { url: 'https://10.9.8.19/' });
  setLetIn(['10.9.8.19', '10.9.8.20'], admin.email, true);
  await addCatalogHost(admin, 'intrapre', '10.9.8.20');
  const prevId = await startSignIn(email, 'intrapre', '');
  sessionPosts.length = 0;
  const closingPrev = pause(t, `DELETE /sessions/${prevId}`);
  const reopening = assert.rejects(startSignIn(email, 'intrapre', ''), { status: 409 });
  await closingPrev.seen.promise;
  let removedMutated = 0;
  await removeCatalogHost(admin, 'intrapre', '10.9.8.20', () => { removedMutated++; });
  assert.equal(removedMutated, 1, 'valid removeCatalogHost reports mutation for cleanup');
  closingPrev.release.resolve();
  await reopening;
  assert.equal(sessionPosts.length, 0, 'host removal mid-reopen supersedes the in-flight startSignIn without posting stale hosts');
  const reopenedId = await startSignIn(email, 'intrapre', '');
  assert.equal(sessionPosts.length, 1);
  assert.deepEqual(sessionPosts[0], { hosts: ['10.9.8.19'], start_url: 'https://10.9.8.19/' }, 'next startSignIn reads fresh hosts without the removed host');
  await endSignIn(email, reopenedId, false);

  // Rejected setCatalogSite / removeCatalogHost do not trigger cleanup callback, while persisted internal revocation still does
  let mutatedCount = 0;
  await assert.rejects(setCatalogSite(owner, 'intrapre', { internal: false }, undefined, () => { mutatedCount++; }), { status: 403 });
  await assert.rejects(removeCatalogHost(admin, 'intrapre', 'absent.example.test', () => { mutatedCount++; }), { status: 404 });
  assert.equal(mutatedCount, 0, 'rejected mutations must not trigger server-wide closeUnlent');
  await setCatalogSite(admin, 'intrapre', { internal: false }, undefined, () => { mutatedCount++; });
  assert.equal(mutatedCount, 1, 'persisted internal revocation triggers cleanup even when legacy per-person websites.json is corrupt');
  rmSync(corruptDir, { recursive: true, force: true });

  // Revoking one internal host only closes sign-ins that hold that host, never touching unrelated live sign-ins
  await addCatalogSite(admin, 'sitea', { url: 'https://10.9.8.23/' });
  await addCatalogSite(admin, 'siteb', { url: 'https://10.9.8.24/' });
  setLetIn(['10.9.8.23', '10.9.8.24'], admin.email, true);
  const idA = await startSignIn(email, 'sitea', '');
  const idB = await startSignIn(email, 'siteb', '');
  sessionDeletes.length = 0;
  setLetIn(['10.9.8.23'], admin.email, false);
  await revokeInternalHosts(['10.9.8.23']);
  assert.equal(sessionDeletes.includes(`/sessions/${idA}`), true, 'affected sign-in is closed on internal host revocation');
  assert.equal(sessionDeletes.includes(`/sessions/${idB}`), false, 'unrelated sign-in is not deleted during another host revocation');
  await endSignIn(email, idB, false);
});
