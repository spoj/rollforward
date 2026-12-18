import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, rfDir, saveTree, writeJson } from '../src/system.ts';
import { upsertUser, type Me } from '../src/auth.ts';
import { createInstance, openStore } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { startMessageStore } from '../src/message-store.ts';
import { applyWebsiteMigration, planWebsiteMigration } from '../scripts/migrate-websites.ts';

type SessionPost = { site: Record<string, any>; state?: any; internalHosts?: string[]; ttl_s?: number };
const posts: SessionPost[] = [], deletes: string[] = [];
let serial = 0;
let backState: { cookies: any[]; origins: any[] } = { cookies: [], origins: [] };
let closeLog: any[] = [];

const browserService = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://browser');
  const raw = req.method === 'POST' || req.method === 'PUT' ? Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() : '';
  const body = raw ? JSON.parse(raw) : undefined;
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'POST' && u.pathname === '/v4/sessions') {
    const id = `cat${++serial}`;
    posts.push(body);
    return void res.writeHead(201).end(JSON.stringify({ id }));
  }
  if (req.method === 'POST' && u.pathname.endsWith('/seal')) {
    return void res.end(JSON.stringify({ sealed: true, state: backState, logCursor: 0, cdpCursor: 0, shotCursor: 0, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 } }));
  }
  if (req.method === 'DELETE' && u.pathname.startsWith('/sessions/')) {
    deletes.push(u.pathname);
    return void res.end(JSON.stringify(u.searchParams.get('sealed') === '1' ? { deleted: true } : { state: backState, log: closeLog }));
  }
  if (u.pathname.endsWith('/log')) {
    if (u.searchParams.has('after')) return void res.end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
    return void res.end(JSON.stringify(closeLog));
  }
  if (u.pathname.endsWith('/cdp-log') || u.pathname.endsWith('/shots')) {
    return void res.end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
  }
  res.end('{}');
});
await new Promise<void>(ok => browserService.listen(0, '127.0.0.1', ok));
const browserUrl = `http://127.0.0.1:${(browserService.address() as { port: number }).port}`;
Object.assign(process.env, { RF_BROWSER_URL: browserUrl, RF_BROWSER_KEY: 'key', RF_PUBLIC_URL: 'https://rf.company.test' });

const {
  Browsers, addCatalogHost, addCatalogSite, catalogView, endSignIn, finishProbe, getCatalogSite, hostPacksView,
  isProbe, isSignIn, probeCapabilities, removeCatalogHost, removeHostPack, setCatalogSite, setHostPack, sitesForPerson, startProbe, startSignIn,
} = await import('../src/browsers.ts');
await probeCapabilities();
const { setDisallowed } = await import('../src/connections.ts');
const { ask, grants, visible } = await import('../src/grants.ts');
const { checkTicks, logins, personDir, saveLogin, seal, secret } = await import('../src/logins.ts');

const adminEmail = 'admin@company.test', aliceEmail = 'alice@company.test';
const admin: Me = { email: adminEmail, name: 'Admin', role: 'admin', groups: [] };
const alice: Me = { email: aliceEmail, name: 'Alice', role: 'user', groups: [] };

let root = '';
beforeEach(t => {
  root = mkdtempSync(join(tmpdir(), 'rf-catalog-'));
  initSystem(root);
  openStore(root);
  writeJson('connections.json', {});
  writeJson('internal.json', {});
  writeJson('disallow.json', []);
  upsertUser(adminEmail, { name: 'Admin', role: 'admin' });
  upsertUser(aliceEmail, { name: 'Alice', role: 'user' });
  saveTree({ workspaces: { w: { name: 'Finance', owners: [aliceEmail], members: [] } }, series: { s: { name: 'Ledger', workspace: 'w' } } });
  posts.length = 0;
  deletes.length = 0;
  backState = { cookies: [{ domain: 'e1.example.com', name: 'sid', value: 'v1' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://e1.example.com/', status: 200, live: true }];
  t.after(() => rmSync(root, { recursive: true, force: true }));
});
after(async () => { await new Promise<void>(ok => browserService.close(() => ok())); });

function runningInst(label: string, siteList: string[]) {
  startMessageStore(join(root, 'series', 's'));
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: '2026-01-01T00:00:00Z', owner: aliceEmail, consent: { by: aliceEmail, at: '2026-01-01T00:00:00Z', workspace: 'w', logins: siteList, autonomous: false } });
  const inst = createInstance('s', label, aliceEmail);
  inst.append('server', 'run', { run: 1, runner: aliceEmail, initiator: aliceEmail, authority: { version: 1, owner: aliceEmail, workspace: 'w', epoch: 1, logins: siteList, autonomous: false } });
  return inst;
}

test('admin-owned catalog CRUD, Host Packs expansion, and readOnlyHosts are enforced with non-admin 403', async () => {
  await assert.rejects(addCatalogSite(alice, 'e1', { url: 'https://e1.example.com/' }), { status: 403 });
  await addCatalogSite(admin, 'e1', {
    url: 'https://e1.example.com/jde/E1Menu.maf',
    description: 'JD Edwards ERP',
    packs: ['entra-sso'],
    hosts: ['api.e1.example.com'],
    readOnlyHosts: ['docs.e1.example.com'],
  });
  await assert.rejects(addCatalogSite(admin, 'e1', { url: 'https://e1.example.com/' }), { status: 409 });
  await assert.rejects(setCatalogSite(alice, 'e1', { description: 'hacked' }), { status: 403 });
  await assert.rejects(addCatalogHost(alice, 'e1', 'other.example.com'), { status: 403 });
  await assert.rejects(removeCatalogHost(alice, 'e1', 'api.e1.example.com'), { status: 403 });

  const view = catalogView(alice);
  assert.ok(view.sites.e1);
  assert.ok((view.sites.e1.effectiveHosts as string[]).includes('login.microsoftonline.com'), 'entra-sso pack expanded');
  assert.ok((view.sites.e1.effectiveHosts as string[]).includes('api.e1.example.com'));
  assert.ok((view.sites.e1.effectiveHosts as string[]).includes('docs.e1.example.com'));

  // Host packs cannot be deleted while referenced, and reject internal/disallowed hosts
  assert.throws(() => removeHostPack(admin, 'entra-sso'), { status: 409 });
  await assert.rejects(setHostPack(alice, 'custom', { hosts: ['cdn.example.com'] }), { status: 403 });
  await setHostPack(admin, 'custom', { description: 'Custom CDN', hosts: ['cdn.custom.test', 'img.custom.test'] });
  assert.deepEqual(hostPacksView().custom.hosts, ['cdn.custom.test', 'img.custom.test']);
  removeHostPack(admin, 'custom');
  assert.equal(hostPacksView().custom, undefined);
});

test('credential routes are not catalog entry points or exported worker references', async () => {
  const { message } = await import('../src/waker.ts');
  const { proposeWebsiteRequest, serveBrowsers } = await import('../src/browsers.ts');
  const { seedCatalogSites } = await import('./catalog-fixture.ts');
  const pin = '832417', risky = `https://e1.example.com/otp/${pin}`;
  const safe = 'https://e1.example.com/reports/832418';
  // A normal sign-in page is still a valid setting; a one-time sign-in URL is not.
  await addCatalogSite(admin, 'login', { url: 'https://e1.example.com/login' });
  await addCatalogSite(admin, 'report', { url: safe });
  const refusal = (err: Error & { status?: number }) => err.status === 400 && !err.message.includes(pin);
  await assert.rejects(addCatalogSite(admin, 'once', { url: risky }), refusal);
  await assert.rejects(setCatalogSite(admin, 'report', { url: `https://e1.example.com/%6ftp%2f${pin}` }), refusal);
  await assert.rejects(setCatalogSite(admin, 'report', { keepalive: `/#/otp/${pin}` }), refusal);
  assert.doesNotMatch(readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8'), new RegExp(pin));

  seedCatalogSites({ once: { url: risky, keepalive: `/#/otp/${pin}` }, report: { url: safe } });
  await assert.rejects(proposeWebsiteRequest(alice, { url: 'https://e1.example.com/other' }),
    (err: Error & { status?: number; existing?: unknown }) => err.status === 409 && !(`${err.message}${JSON.stringify(err.existing)}`).includes(pin));
  const ids = ['web:once', 'web:report'];
  for (const id of ids) saveLogin(aliceEmail, { id, kind: 'website', name: id, site: id.slice(4), since: '2026', offers: [{ id, name: id }] });
  writeJson('grants.json', Object.fromEntries(ids.map(id => [id, { state: 'approved', workspace: 'w', person: aliceEmail, site: id.slice(4), catalogSite: id.slice(4) }])));
  const inst = runningInst('Browse', ids), b = new Browsers(inst, 1);
  const opening = message(inst, 1, [], true);
  assert.ok(opening.includes('web:once') && opening.includes(safe));
  assert.ok(!opening.includes(pin));
  let list = '';
  const res = { writeHead() { return this; }, end(text: string) { list = text; } };
  await serveBrowsers(b, '', [], { method: 'GET' } as never, res as never);
  assert.ok(list.includes('once') && list.includes(safe));
  assert.ok(!list.includes(pin));
  await setCatalogSite(admin, 'once', { description: 'Existing setting still manageable' });
  assert.equal(getCatalogSite('once')?.url, risky, 'configuration is not rewritten on read or unrelated edit');
  assert.doesNotMatch(readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8'), new RegExp(pin));
  await b.end();
});

test('multi-account login.site indirection, archiving reversibility, and pack tightening close live run browsers', async () => {
  await setHostPack(admin, 'erp-cdn', { hosts: ['cdn1.erp.test', 'cdn2.erp.test'] });
  await addCatalogSite(admin, 'e1', { url: 'https://e1.example.com/', packs: ['erp-cdn'], hosts: ['sso.e1.example.com'] });

  // Single-account login web:e1
  const s1 = await startSignIn(aliceEmail, 'e1', '');
  await endSignIn(aliceEmail, s1, true);

  // Second account on same catalog site: web:e1-hk -> site: 'e1'
  await assert.rejects(startSignIn(aliceEmail, 'e1', '', alice, undefined, { handle: 'print' }), { status: 400 });
  backState = { cookies: [{ domain: 'e1.example.com', name: 'sid', value: 'hk-cookie' }], origins: [] };
  const s2 = await startSignIn(aliceEmail, 'e1', '', alice, undefined, { handle: 'e1-hk' });
  assert.equal(posts.at(-1)!.site.siteName, 'e1', 'rollforward-browser sees canonical catalog siteName');
  await endSignIn(aliceEmail, s2, true);

  const ls = logins(aliceEmail);
  assert.equal(ls.find(l => l.id === 'web:e1')?.site, 'e1');
  assert.equal(ls.find(l => l.id === 'web:e1-hk')?.site, 'e1');
  assert.ok(sitesForPerson(aliceEmail, alice)['e1-hk'], 'sitesForPerson includes multi-account handle');

  // Re-sign-in by custom handle resolves catalog site 'e1'
  const s2Again = await startSignIn(aliceEmail, 'e1-hk', '');
  assert.equal(posts.at(-1)!.site.siteName, 'e1');
  await endSignIn(aliceEmail, s2Again, true);

  // Grants stay (workspace, handle, person) independently
  const g1 = await ask(alice, 'e1', 'w', 'Main entity');
  const g2 = await ask(alice, 'e1-hk', 'w', 'HK entity');
  assert.equal(g1.state, 'approved');
  assert.equal(g2.state, 'approved');
  assert.equal(visible(alice).find(g => g.id === g2.id)?.catalogSite, 'e1');

  // Run browser on e1-hk opens with canonical siteName 'e1' and expanded pack hosts
  const inst = runningInst('inst-multi', ['web:e1-hk']);
  const br = new Browsers(inst, 1);
  await br.browser('e1-hk');
  const runPost = posts.at(-1)!;
  assert.equal(runPost.site.siteName, 'e1');
  assert.ok(runPost.site.hosts.includes('cdn1.erp.test'));
  assert.ok(runPost.site.hosts.includes('cdn2.erp.test'));

  // Tightening host pack immediately closes open run browser via policyRevision
  await setHostPack(admin, 'erp-cdn', { hosts: ['cdn1.erp.test'] });
  await br.closeUnlent();
  assert.equal(br.bySite.size, 0, 'pack tightening closed open run browser');

  // Re-open, then archive catalog site: closes browser & sign-ins, blocks new asks/ticks, preserves grants & series consent!
  await br.browser('e1-hk');
  const openSignIn = await startSignIn(aliceEmail, 'e1-hk', '');
  assert.equal(isSignIn(aliceEmail, openSignIn), true);

  await setCatalogSite(admin, 'e1', { status: 'archived' });
  await br.closeUnlent();
  assert.equal(br.bySite.size, 0, 'archiving closed open run browser');
  assert.equal(isSignIn(aliceEmail, openSignIn), false, 'archiving closed open sign-in');
  assert.throws(() => checkTicks(aliceEmail, ['web:e1-hk'], 'w'), { status: 400 });
  await assert.rejects(startSignIn(aliceEmail, 'e1-hk', ''), { status: 409 });
  assert.equal(grants()[g2.id].state, 'approved', 'archiving preserves grant');
  assert.deepEqual(seriesSettings(join(root, 'series', 's')).consent?.logins, ['web:e1-hk'], 'archiving preserves series consent');

  // Unarchiving restores everything immediately!
  await setCatalogSite(admin, 'e1', { status: 'active' });
  assert.deepEqual(checkTicks(aliceEmail, ['web:e1-hk'], 'w'), ['web:e1-hk']);
  const inst2 = runningInst('inst-restored', ['web:e1-hk']);
  const br2 = new Browsers(inst2, 1);
  await br2.browser('e1-hk');
  assert.equal(br2.bySite.size, 1);
  await br2.close();
});

test('admin probe runs under full ceiling, discards all cookies, and suggests matching Host Packs', async () => {
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/' });
  setDisallowed(['blocked.bad.test']);
  await assert.rejects(startProbe(alice, 'portal'), { status: 403 });

  const started = await startProbe(admin, 'portal');
  assert.equal(isProbe(adminEmail, started.id), true);
  assert.equal(posts.at(-1)!.site.open, true);
  assert.deepEqual(posts.at(-1)!.site.disallow, ['blocked.bad.test']);
  assert.equal(posts.at(-1)!.site.httpsOnlyExternal, true);

  closeLog = [
    { method: 'GET', url: 'https://portal.example.com/', status: 200, dest: 'document', live: true },
    { method: 'GET', url: 'https://login.microsoftonline.com/oauth2', status: 200, dest: 'document', live: true },
    { method: 'GET', url: 'https://aadcdn.msftauth.net/app.js', status: 200, dest: 'script', live: true },
    { method: 'GET', url: 'https://cdn.portal-assets.test/main.css', status: 200, dest: 'style', live: true },
    { method: 'GET', url: 'https://blocked.bad.test/x', status: 403, blocked: 'disallowed by policy', live: true },
  ];
  backState = { cookies: [{ domain: 'portal.example.com', name: 'secret', value: 'must-not-save' }], origins: [] };

  const result = await finishProbe(admin, started.id, true) as any;
  assert.equal(isProbe(adminEmail, started.id), false);
  assert.deepEqual(logins(adminEmail), [], 'probe NEVER saves personal logins or cookies');
  assert.equal(existsSync(join(personDir(adminEmail), 'web:portal.sealed')), false);
  assert.deepEqual(result.suggestedPacks, ['entra-sso']);
  assert.deepEqual(result.newHosts, ['cdn.portal-assets.test']);
  assert.equal(result.hosts.find((h: any) => h.host === 'blocked.bad.test')?.disallowed, true);
});

test('offline migrate-websites script deduplicates origins, resolves collisions, drops header typos, stamps login.site, and keeps legacy files for rollback', () => {
  const migRoot = mkdtempSync(join(tmpdir(), 'rf-mig-'));
  try {
    const rf = join(migRoot, '.rf');
    mkdirSync(join(rf, 'people'), { recursive: true });
    mkdirSync(join(migRoot, 'series', 's1'), { recursive: true });
    writeFileSync(join(rf, 'users.json'), JSON.stringify({
      'alice@co.test': { role: 'user' },
      'bob@co.test': { role: 'user' },
    }));
    writeFileSync(join(rf, 'grants.json'), JSON.stringify({
      g1: { workspace: 'ws1', person: 'alice@co.test', site: 'd365', reason: 'test', at: '2026-01-01T00:00:00Z', state: 'approved' },
    }));
    initSystem(migRoot);
    saveTree({ workspaces: { ws1: { name: 'WS1', owners: ['alice@co.test'], members: [] } }, series: { s1: { name: 'S1', workspace: 'ws1' } } });
    const aliceDir = personDir('alice@co.test');
    const bobDir = personDir('bob@co.test');
    mkdirSync(aliceDir, { recursive: true });
    mkdirSync(bobDir, { recursive: true });

    writeFileSync(join(aliceDir, 'websites.json'), JSON.stringify({
      d365: { url: 'https://fcsg.operations.dynamics.com/', hosts: ['login.microsoftonline.com', 'aadcdn.msftauth.net', 'api.fcsg.test'], writeback: true, added: '2026-01-01T00:00:00Z' },
      walmart: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'x-bot-token', writeback: true, added: '2026-01-02T00:00:00Z' },
      walmart1: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'x-bot-token', writeback: true, added: '2026-01-02T01:00:00Z' },
      walmart2: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'Homepage', writeback: true, added: '2026-01-03T00:00:00Z' },
    }));
    writeFileSync(join(bobDir, 'websites.json'), JSON.stringify({
      d365: { url: 'https://cobalt.operations.dynamics.com/', hosts: [], writeback: true, added: '2026-01-04T00:00:00Z' },
    }));

    saveLogin('alice@co.test', { id: 'web:d365', kind: 'website', name: 'd365', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:d365', name: 'd365' }] }, '{"cookies":[]}');
    saveLogin('alice@co.test', { id: 'web:walmart1', kind: 'website', name: 'walmart1', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:walmart1', name: 'walmart1' }] }, '{"cookies":[]}');
    saveLogin('alice@co.test', { id: 'web:walmart2', kind: 'website', name: 'walmart2', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:walmart2', name: 'walmart2' }] }, '{"cookies":[]}');
    saveLogin('bob@co.test', { id: 'web:d365', kind: 'website', name: 'd365', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:d365', name: 'd365' }] }, '{"cookies":[]}');
    writeFileSync(join(migRoot, 'series', 's1', 'series.json'), JSON.stringify({ version: 1, epoch: 1, since: '2026-01-01T00:00:00Z', owner: 'alice@co.test', consent: { by: 'alice@co.test', at: '2026-01-01T00:00:00Z', workspace: 'ws1', logins: ['web:d365'], autonomous: false } }));

    const plan = planWebsiteMigration(migRoot);
    assert.equal(plan.errors.length, 0);
    assert.equal(plan.collisions.length, 1);
    assert.equal(plan.multiAccountUsers.length, 1);
    assert.ok(plan.catalogSites['d365-fcsg']);
    assert.ok(plan.catalogSites['d365-cobalt']);
    // Partial pack match (2 of 9 hosts) is suggested, NOT silently widened (S3-11)
    assert.deepEqual(plan.catalogSites['d365-fcsg'].packs ?? [], []);
    assert.deepEqual(plan.catalogSites['d365-fcsg'].hosts, ['aadcdn.msftauth.net', 'api.fcsg.test', 'login.microsoftonline.com']);
    assert.ok(plan.suggestedPacks.some((s: any) => s.catalogId === 'd365-fcsg' && s.pack === 'entra-sso'));
    assert.equal(plan.catalogSites.walmart.header, 'x-bot-token');
    assert.equal(plan.catalogSites.walmart2.header, undefined, 'headerless typo record split from x-bot-token site (S3-10)');
    assert.equal(plan.flaggedHeaders.find(h => h.header === 'Homepage')?.kept, false);

    // Dry run wrote nothing
    assert.equal(existsSync(join(rf, 'websites.json')), false);

    applyWebsiteMigration(plan);
    assert.equal(existsSync(join(rf, 'websites.json')), true);
    assert.equal(existsSync(join(aliceDir, 'websites.json')), true, 'legacy websites.json preserved untouched for rollback');
    assert.equal(logins('alice@co.test').find(l => l.id === 'web:d365')?.site, 'd365-fcsg');
    assert.equal(logins('alice@co.test').find(l => l.id === 'web:walmart1')?.site, 'walmart');
    assert.equal(logins('alice@co.test').find(l => l.id === 'web:walmart2')?.site, 'walmart2');
    assert.equal(logins('bob@co.test').find(l => l.id === 'web:d365')?.site, 'd365-cobalt');
    assert.equal(secret('alice@co.test', 'web:d365'), '{"cookies":[]}', 'sealed state readable without re-sealing');
    // Idempotent retry succeeds cleanly (S3-09), while a divergent existing catalog refuses without --force
    applyWebsiteMigration(plan);
    const existing = JSON.parse(readFileSync(join(rf, 'websites.json'), 'utf8'));
    existing.sites.extra = { url: 'https://other.example.test/', hosts: [], packs: [], readOnlyHosts: [], writeback: true, status: 'active', added: '2026-01-01T00:00:00Z', generation: 0 };
    writeFileSync(join(rf, 'websites.json'), JSON.stringify(existing));
    assert.throws(() => applyWebsiteMigration(plan), /diverges|already exists/i);
  } finally {
    rmSync(migRoot, { recursive: true, force: true });
    initSystem(root);
  }
});

test('multi-account header clear removes .header.sealed for aliased handles, IDN/trailing-dot hosts canonicalize, and endSignIns closes open probes', async () => {
  const { catalogSitesView, endSignIns, isProbe } = await import('../src/browsers.ts');
  const { seal } = await import('../src/logins.ts');
  await addCatalogSite(admin, 'e1', { url: 'https://e1.example.com/', header: 'x-bot-token' });
  // Trailing dot and IDN host canonicalize cleanly on addCatalogHost and removeCatalogHost
  await addCatalogHost(admin, 'e1', 'bücher.example.com.');
  assert.deepEqual(catalogSitesView().e1.hosts, ['xn--bcher-kva.example.com']);
  await removeCatalogHost(admin, 'e1', 'BÜCHER.EXAMPLE.COM.');
  assert.deepEqual(catalogSitesView().e1.hosts, []);

  // Multi-account handle web:e1-hk -> site:'e1' loses its .header.sealed when admin clears/changes header
  const sid = await startSignIn(aliceEmail, 'e1', 'hk-token', alice, undefined, { handle: 'e1-hk' });
  await endSignIn(aliceEmail, sid, true);
  assert.equal(existsSync(join(personDir(aliceEmail), 'web:e1-hk.header.sealed')), true);
  seal(aliceEmail, 'web:e1-hk.header', 'legacy-plain');
  await setCatalogSite(admin, 'e1', { header: 'x-new-bot' });
  assert.equal(existsSync(join(personDir(aliceEmail), 'web:e1-hk.header.sealed')), false, 'aliased handle header.sealed wiped on header change');

  // Open admin probe closes on endSignIns(admin.email) (disable/signout/remove)
  const started = await startProbe(admin, 'e1');
  assert.equal(isProbe(admin.email, started.id), true);
  await endSignIns(admin.email);
  assert.equal(isProbe(admin.email, started.id), false, 'endSignIns cancels admin probes');
});
