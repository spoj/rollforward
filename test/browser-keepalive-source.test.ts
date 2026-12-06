import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { logins, personDir, saveLogin, secret } from '../src/logins.ts';

const email = 'alice@synthetic.test', me = { email, name: 'Alice', role: 'user' as const, groups: [] };
const admin = { email: 'admin@synthetic.test', name: 'Admin', role: 'admin' as const, groups: [] };
let gate: { path: string; seen: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined, password = false;
const outbound: string[] = [], sessions = new Map<string, string>();
const service = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/capabilities') {
    res.setHeader('content-type', 'application/json');
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  const path = `${req.method} ${req.url}`;
  outbound.push(path);
  const raw = Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString(), body = raw ? JSON.parse(raw) : undefined;
  if (gate?.path === path) { gate.seen.resolve(); await gate.release.promise; }
  res.setHeader('content-type', 'application/json');
  if (req.method === 'POST') {
    const id = new URL(body.site.start_url).hostname.split('.')[0];
    sessions.set(id, body.site.start_url);
    return void res.end(JSON.stringify({ id }));
  }
  const id = req.url!.split('/')[2];
  if (req.method === 'DELETE') return void res.end(JSON.stringify({ state: { cookies: [{ domain: new URL(sessions.get(id)!).hostname, value: 'refreshed' }], origins: [] }, log: [] }));
  res.end(JSON.stringify({ url: sessions.get(id), password }));
});
await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
Object.assign(process.env, { RF_BROWSER_URL: base, RF_BROWSER_KEY: 'fake-browser', RF_TUNNEL_URL: base });
const { addCatalogSite, catalogSitesView, endSignIn, keepAlive, probeCapabilities, setCatalogSite, startSignIn } = await import('../src/browsers.ts');
await probeCapabilities();
const { revoke } = await import('../src/grants.ts');
after(() => new Promise<void>(ok => service.close(() => ok())));
beforeEach(t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-keepalive-source-'));
  initSystem(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [email], members: [] }, other: { name: 'Other', owners: [email], members: [] } }, series: {} });
  writeJson('users.json', { [email]: { role: 'user' }, [admin.email]: { role: 'admin' } });
  writeJson('capabilities.json', { keepalive: [email], vpn: [email, admin.email] });
  writeJson('vpns.json', { corp: { type: 'fortinet', gateway: 'vpn.synthetic.test:443' } });
  writeJson('connections.json', {});
  outbound.length = 0;
  sessions.clear();
  password = false;
  gate = undefined;
  t.after(() => { gate?.release.resolve(); rmSync(root, { recursive: true, force: true }); });
});
let turn = Date.now();
// Queued, portal's turn waits behind eight others at first.review.test, as many as keepalive turns at once, all held at that page.
async function setup(queued = false) {
  const sites = queued ? [...Array.from({ length: 8 }, (_, i) => `first-${i}`), 'portal'] : ['portal'];
  for (const site of sites) {
    const host = `${site.replace(/-\d+$/, '')}.review.test`;
    await addCatalogSite(admin, site, { url: site === 'portal' ? `https://${host}/` : `https://${host}/${site}/` });
    saveLogin(email, { id: `web:${site}`, kind: 'website', name: site, since: `original-${site}`, keepalive: new Date(Date.now() + 7 * 86_400_000).toISOString(), offers: [{ id: `web:${site}`, name: site }] }, JSON.stringify({ cookies: [{ domain: host, value: 'original' }], origins: [] }));
  }
  writeJson('grants.json', Object.fromEntries(sites.flatMap(site => [
    [site, { workspace: 'w', person: email, site, at: '', reason: 'work', state: 'approved' }],
    [`pending-${site}`, { workspace: 'other', person: email, site, at: '', reason: 'work', state: 'pending' }],
  ])));
  turn += 11 * 60_000;
}
const invalidations = ['route', 'route ABA', 'grant', 'capability', 'disabled', 'replacement'] as const;
for (const phase of ['before turn', 'POST /v4/sessions', 'GET /sessions/portal/page', 'DELETE /sessions/portal']) {
  for (const kind of invalidations) test(`${kind} ${phase} prevents stale keepalive traffic and writeback`, { timeout: 5000 }, async t => {
    await setup(phase === 'before turn');
    gate = { path: phase === 'before turn' ? 'GET /sessions/first/page' : phase, seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const keeping = keepAlive(new Date(turn));
    t.after(async () => { gate?.release.resolve(); await keeping; });
    await gate.seen.promise;
    if (phase === 'before turn') while (outbound.filter(p => p === gate!.path).length < 8) await new Promise(ok => setTimeout(ok, 5));
    switch (kind) {
      case 'route': await setCatalogSite(admin, 'portal', { via: 'corp' }); break;
      case 'route ABA':
        await setCatalogSite(admin, 'portal', { via: 'corp' });
        await setCatalogSite(admin, 'portal', { via: '' });
        break;
      case 'grant': revoke(me, 'portal'); break;
      case 'capability': writeJson('capabilities.json', { vpn: [email, admin.email] }); break;
      case 'disabled': writeJson('users.json', { [email]: { role: 'user', disabled: true }, [admin.email]: { role: 'admin' } }); break;
      case 'replacement': await setCatalogSite(admin, 'portal', { status: 'archived' }); break;
    }
    const file = join(personDir(email), 'web:portal.sealed'), sealed = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    const before = logins(email).find(l => l.id === 'web:portal'), sites = catalogSitesView(), sent = outbound.filter(p => !p.startsWith('DELETE'));
    gate.release.resolve();
    await keeping;
    assert.deepEqual(outbound.filter(p => !p.startsWith('DELETE')), sent, 'only cleanup DELETE may follow invalidation');
    assert.deepEqual(logins(email).find(l => l.id === 'web:portal'), before, 'no stale expiry or login metadata');
    assert.deepEqual(catalogSitesView(), sites);
    assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : undefined, sealed, 'sealed state unchanged');
    if (phase === 'before turn') assert.equal(sessions.has('portal'), false);
    else assert.equal(outbound.includes('DELETE /sessions/portal'), true, 'opened browser always closes');
  });
}
for (const expired of [false, true]) test(`valid keepalive ${expired ? 'marks a sign-in page expired' : 'refreshes sealed state'}`, async () => {
  await setup();
  password = expired;
  const file = join(personDir(email), 'web:portal.sealed'), before = readFileSync(file, 'utf8');
  await keepAlive(new Date(turn));
  assert.deepEqual(outbound, ['POST /v4/sessions', 'GET /sessions/portal/page', 'DELETE /sessions/portal']);
  assert.equal(!!logins(email)[0].expired, expired);
  assert.equal(JSON.parse(secret(email, 'web:portal')).cookies[0].value, expired ? 'original' : 'refreshed');
  if (expired) assert.equal(readFileSync(file, 'utf8'), before);
  else assert.notEqual(readFileSync(file, 'utf8'), before);
});

for (const kind of ['concurrent sign-in', 'same-url replacement'] as const) {
  test(`T2-2: keepAlive aborts mid-turn on ${kind} (generation bump)`, { timeout: 5000 }, async t => {
    await setup();
    gate = { path: 'GET /sessions/portal/page', seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const keeping = keepAlive(new Date(turn));
    t.after(async () => { gate?.release.resolve(); await keeping; });
    await gate.seen.promise;
    let signInId: string | undefined;
    if (kind === 'concurrent sign-in') {
      signInId = await startSignIn(email, 'portal', '');
    } else {
      await setCatalogSite(admin, 'portal', { status: 'archived' });
      await setCatalogSite(admin, 'portal', { status: 'active' });
    }
    const file = join(personDir(email), 'web:portal.sealed'), before = readFileSync(file, 'utf8');
    gate.release.resolve();
    await keeping;
    if (signInId) await endSignIn(email, signInId, false).catch(() => {});
    assert.equal(readFileSync(file, 'utf8'), before, 'stale keepalive must not overwrite sealed state after generation bump');
    assert.equal(JSON.parse(secret(email, 'web:portal')).cookies[0].value, 'original');
    assert.equal(Boolean(logins(email).find(l => l.id === 'web:portal')?.expired), false);
  });
}
