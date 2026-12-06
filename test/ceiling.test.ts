import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { initSystem, rfDir, saveTree, tree, writeJson } from '../src/system.ts';
import { upsertUser, type Me } from '../src/auth.ts';
import { createInstance, openStore } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { startMessageStore } from '../src/message-store.ts';
import { coversHostPattern, isDisallowedHost, normalizeHostname, parseHostPattern } from '../src/shared/hosts.ts';

type SessionPost = { site: Record<string, any>; state?: any; headers?: Record<string, string>; ttl_s?: number };
const posts: SessionPost[] = [], deletes: string[] = [];
let serial = 0;
let backState: { cookies: any[]; origins: any[] } = { cookies: [], origins: [] };
let logHost = 'portal.example.com';

const browserService = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://browser');
  const raw = req.method === 'POST' || req.method === 'PUT' ? Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() : '';
  const body = raw ? JSON.parse(raw) : undefined;
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'POST' && u.pathname === '/v4/sessions') {
    const id = `c${++serial}`;
    posts.push(body);
    logHost = URL.parse(body.site?.start_url ?? '')?.hostname ?? 'portal.example.com';
    return void res.writeHead(201).end(JSON.stringify({ id }));
  }
  if (req.method === 'POST' && u.pathname.endsWith('/seal')) {
    return void res.end(JSON.stringify({ sealed: true, state: backState, logCursor: 0, cdpCursor: 0, shotCursor: 0, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 } }));
  }
  if (req.method === 'DELETE' && u.pathname.startsWith('/sessions/')) {
    deletes.push(u.pathname);
    return void res.end(JSON.stringify(u.searchParams.get('sealed') === '1' ? { deleted: true } : {
      state: backState,
      log: [
        { method: 'GET', url: `https://${logHost}/`, status: 200, live: true },
        { method: 'GET', url: `https://cdn.${logHost}/app.js`, status: 200 },
      ],
    }));
  }
  if (u.pathname.endsWith('/log')) {
    if (u.searchParams.has('after')) return void res.end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
    return void res.end(JSON.stringify([{ method: 'GET', url: `https://${logHost}/`, status: 200, live: true }]));
  }
  if (u.pathname.endsWith('/cdp-log')) return void res.end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
  if (u.pathname.endsWith('/shots')) return void res.end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
  if (u.pathname.endsWith('/page') || u.pathname.endsWith('/info')) return void res.end(JSON.stringify({ url: `https://${logHost}/app`, password: false }));
  res.end('{}');
});
await new Promise<void>(ok => browserService.listen(0, '127.0.0.1', ok));
const browserUrl = `http://127.0.0.1:${(browserService.address() as { port: number }).port}`;
Object.assign(process.env, { RF_BROWSER_URL: browserUrl, RF_BROWSER_KEY: 'key', RF_PUBLIC_URL: 'https://rf.company.test' });

const { Browsers, addCatalogHost, addCatalogSite, endAllSignIns, endSignIn, isSignIn, keepAlive, probeCapabilities, setCatalogSite, startSignIn } = await import('../src/browsers.ts');
await probeCapabilities();
const { addInternalHost, disallowed, isHostDisallowed, letIn, setDisallowed } = await import('../src/connections.ts');
const { ask, decide, grants, visible } = await import('../src/grants.ts');
const { logins, personDir, saveLogin, seal, secret } = await import('../src/logins.ts');

const alice = 'alice@company.test', adminEmail = 'admin@company.test';
const admin: Me = { email: adminEmail, name: 'Admin', role: 'admin', groups: [] };
const user: Me = { email: alice, name: 'Alice', role: 'user', groups: [] };

let root = '';
beforeEach(t => {
  root = mkdtempSync(join(tmpdir(), 'rf-ceiling-'));
  initSystem(root);
  openStore(root);
  writeJson('connections.json', { graph: { type: 'graph' } });
  writeJson('internal.json', {});
  writeJson('disallow.json', []);
  writeJson('capabilities.json', { keepalive: [alice] });
  upsertUser(adminEmail, { name: 'Admin', role: 'admin' });
  upsertUser(alice, { name: 'Alice', role: 'user' });
  saveTree({ workspaces: { w: { name: 'Finance', owners: [alice], members: [] } }, series: { s: { name: 'Ledger', workspace: 'w' } } });
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: '2026-01-01T00:00:00Z', owner: alice, consent: { by: alice, at: '2026-01-01T00:00:00Z', workspace: 'w', logins: ['web:portal'], autonomous: false } });
  posts.length = 0;
  deletes.length = 0;
  backState = { cookies: [], origins: [] };
  t.after(() => rmSync(root, { recursive: true, force: true }));
});
after(async () => { await new Promise<void>(ok => browserService.close(() => ok())); });

function runningInst(label: string, siteList = ['web:portal']) {
  startMessageStore(join(root, 'series', 's'));
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: '2026-01-01T00:00:00Z', owner: alice, consent: { by: alice, at: '2026-01-01T00:00:00Z', workspace: 'w', logins: siteList, autonomous: false } });
  const inst = createInstance('s', label, alice);
  inst.append('server', 'run', { run: 1, runner: alice, initiator: alice, authority: { version: 1, owner: alice, workspace: 'w', epoch: 1, logins: siteList, autonomous: false } });
  return inst;
}

test('shared hosts matcher enforces longest-suffix specificity, deny-on-tie, IDN normalization, and dot normalization', () => {
  assert.equal(normalizeHostname('Portal.Example.COM.'), 'portal.example.com');
  assert.equal(normalizeHostname('bad..example.com'), null);
  assert.equal(normalizeHostname('bücher.example.com'), 'xn--bcher-kva.example.com');
  assert.equal(normalizeHostname('bücher.example.com', { asciiOnly: true }), null);
  assert.equal(parseHostPattern('!*.sharepoint.com', { allowNegated: true, allowIp: false, requireDot: true })?.canonical, '!*.sharepoint.com');
  assert.equal(parseHostPattern('!10.0.0.1', { allowNegated: true, allowIp: false, requireDot: true }), null);
  assert.equal(coversHostPattern('*.example.com', 'sub.example.com'), true);
  assert.equal(coversHostPattern('*.example.com', 'example.com'), false);

  const rules = ['*.sharepoint.com', '!lfshare-my.sharepoint.com', '*.bank.test', '!safe.bank.test', 'safe.bank.test'];
  assert.equal(isDisallowedHost(rules, 'personal-my.sharepoint.com'), true);
  assert.equal(isDisallowedHost(rules, 'lfshare-my.sharepoint.com.'), false, 'more-specific ! exception allows');
  assert.equal(isDisallowedHost(rules, 'sub.lfshare-my.sharepoint.com'), true, 'exact ! does not allow subdomains');
  assert.equal(isDisallowedHost(rules, 'safe.bank.test'), true, 'deny wins on tie');
  assert.equal(isDisallowedHost(rules, 'bad..example.com'), true, 'malformed hostname fails closed');
});

test('setDisallowed validates, deduplicates, suppresses no-op writes, and rejects PSL wildcards and non-ASCII rules', () => {
  assert.deepEqual(disallowed(), []);
  assert.deepEqual(setDisallowed(['*.SharePoint.com.', '!lfshare-my.sharepoint.com', '*.sharepoint.com']), { rules: ['*.sharepoint.com', '!lfshare-my.sharepoint.com'], changed: true });
  assert.equal(isHostDisallowed('evil-my.sharepoint.com'), true);
  assert.equal(isHostDisallowed('lfshare-my.sharepoint.com'), false);
  const rawBefore = readFileSync(join(rfDir(), 'disallow.json'), 'utf8');
  assert.deepEqual(setDisallowed(['*.sharepoint.com', '!lfshare-my.sharepoint.com']), { rules: ['*.sharepoint.com', '!lfshare-my.sharepoint.com'], changed: false });
  assert.equal(readFileSync(join(rfDir(), 'disallow.json'), 'utf8'), rawBefore);

  assert.throws(() => setDisallowed(['*.co.uk']), { status: 400 });
  assert.throws(() => setDisallowed(['*.com']), { status: 400 });
  assert.throws(() => setDisallowed(['bücher.example.com']), { status: 400 });
  assert.throws(() => setDisallowed(['10.0.0.1']), { status: 400 });
  assert.throws(() => setDisallowed(['localhost']), { status: 400 });
});

test('addInternalHost enforces exact hostnames only and blocks rollforward and connection hosts', async () => {
  assert.equal(await addInternalHost('E1.Corp.Local.', adminEmail), 'e1.corp.local');
  assert.ok(letIn()['e1.corp.local']);
  await assert.rejects(addInternalHost('*.corp.local', adminEmail), { status: 400 });
  await assert.rejects(addInternalHost('rf.company.test', adminEmail), { status: 400 });
  await assert.rejects(addInternalHost('graph.microsoft.com', adminEmail), { status: 400 });
});

test('disallow ceiling blocks onboarding, sign-in, grants, keepalive, and live run browsers reversibly without revoking grants or series consent', async () => {
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/' });
  await addCatalogHost(admin, 'portal', 'cdn.portal.example.com');
  backState = {
    cookies: [
      { domain: 'portal.example.com', name: 'sid', value: 'ok' },
      { domain: 'cdn.portal.example.com', name: 'cdn', value: 'keep-until-disallowed' },
    ],
    origins: [
      { origin: 'https://portal.example.com', localStorage: [{ name: 'k', value: 'v' }] },
      { origin: 'https://cdn.portal.example.com', localStorage: [{ name: 'k', value: 'v' }] },
    ],
  };
  const signInId = await startSignIn(alice, 'portal', '');
  const signInPost = posts.at(-1)!;
  assert.equal(signInPost.site.siteName, 'portal');
  assert.equal(signInPost.site.httpsOnlyExternal, true);
  assert.ok(signInPost.site.hardExcept.includes('rf.company.test'));
  assert.ok(signInPost.site.hardExcept.includes('graph.microsoft.com'));
  assert.equal(signInPost.site.disallow, undefined);
  await endSignIn(alice, signInId, true);

  const g = await ask(user, 'portal', 'w', 'weekly ledger');
  assert.equal(g.state, 'approved');

  // Open a live run browser and a live re-sign-in browser
  const inst = runningInst('inst-1');
  const browsers = new Browsers(inst, 1);
  const conn = new PassThrough();
  await browsers.browser('portal');
  browsers.connected('portal', conn);
  const runPost = posts.at(-1)!;
  assert.equal(runPost.site.siteName, 'portal');
  assert.equal(runPost.site.httpsOnlyExternal, true);
  assert.ok(runPost.site.hardExcept.includes('rf.company.test'));

  const liveSignIn = await startSignIn(alice, 'portal', '');
  assert.equal(isSignIn(alice, liveSignIn), true);

  // Admin tightens disallow ceiling: blocks portal.example.com
  setDisallowed(['portal.example.com']);
  await endAllSignIns();
  await browsers.closeUnlent();

  assert.equal(isSignIn(alice, liveSignIn), false, 'open sign-in closed immediately on disallow tightening');
  assert.equal(browsers.bySite.size, 0, 'open run browser closed immediately via policyRev change');
  assert.equal(conn.destroyed, true, 'CDP connection destroyed');
  // Reversibility: grant, login, and series consent remain intact!
  assert.equal(grants()[g.id].state, 'approved', 'grant is NOT deleted by disallow');
  assert.equal(visible(user).find(x => x.id === g.id)?.disallowed, true, 'grant visibly marked disallowed');
  assert.ok(logins(alice).some(l => l.id === 'web:portal'), 'login is NOT signed out by disallow');
  assert.deepEqual(seriesSettings(join(root, 'series', 's')).consent?.logins, ['web:portal'], 'series consent is NOT stripped');
  assert.deepEqual(
    JSON.parse(secret(alice, 'web:portal')).cookies.map((c: any) => c.domain).sort(),
    ['cdn.portal.example.com', 'portal.example.com'],
    'closing a live browser due to disallow never overwrites sealed cookies with empty state (reversibility)',
  );

  // Blocked operations while disallowed
  await assert.rejects(addCatalogSite(admin, 'blocked', { url: 'https://portal.example.com/' }), { status: 403 });
  await assert.rejects(startSignIn(alice, 'portal', ''), { status: 403 });
  await assert.rejects(ask(user, 'portal', 'w', 'again'), { status: 403 });
  await assert.rejects(browsers.browser('portal'), /blocked by deployment policy/i);

  // Keepalive skips disallowed sites cleanly without touching browser service
  const postsBeforeKeepalive = posts.length;
  saveLogin(alice, { id: 'web:portal', kind: 'website', name: 'portal', since: logins(alice).find(l => l.id === 'web:portal')!.since, keepalive: new Date(Date.now() + 86_400_000).toISOString(), offers: [{ id: 'web:portal', name: 'portal' }] });
  await keepAlive(new Date(Date.now() + 3600_000));
  assert.equal(posts.length, postsBeforeKeepalive, 'keepAlive skips disallowed website');

  // Admin clears disallow: keepAlive runs, preserves secondary allowed-host cookies, and trims unlisted cookies on writeback!
  setDisallowed([]);
  backState = {
    cookies: [
      { domain: 'portal.example.com', name: 'sid', value: 'kept-a' },
      { domain: 'cdn.portal.example.com', name: 'cdn', value: 'kept-b' },
      { domain: 'evil.unlisted.test', name: 'bad', value: 'dropped' },
      { domain: '.com', name: 'super', value: 'dropped' },
    ],
    origins: [
      { origin: 'https://portal.example.com', localStorage: [{ name: 'k', value: 'v' }] },
      { origin: 'https://cdn.portal.example.com', localStorage: [{ name: 'k', value: 'v' }] },
    ],
  };
  await keepAlive(new Date(Date.now() + 3600_000));
  const kaPost = posts.at(-1)!;
  assert.deepEqual(kaPost.state.cookies.map((c: any) => c.domain).sort(), ['cdn.portal.example.com', 'portal.example.com'], 'keepAlive preserves secondary allowed-host cookies when opening');
  assert.deepEqual(JSON.parse(secret(alice, 'web:portal')).cookies.map((c: any) => c.domain).sort(), ['cdn.portal.example.com', 'portal.example.com'], 'keepAlive trims unlisted and supercookie domains on writeback');

  // Admin disallows cdn.portal.example.com instead:
  // portal works again immediately, AND cookies/origins for cdn.portal.example.com are re-trimmed on load!
  setDisallowed(['cdn.portal.example.com']);
  const inst2 = runningInst('inst-2');
  const browsers2 = new Browsers(inst2, 1);
  await browsers2.browser('portal');
  const reloadedPost = posts.at(-1)!;
  assert.deepEqual(reloadedPost.site.disallow, ['cdn.portal.example.com']);
  assert.deepEqual(reloadedPost.state.cookies.map((c: any) => c.domain), ['portal.example.com'], 'disallowed host cookie trimmed on load');
  assert.deepEqual(reloadedPost.state.origins.map((o: any) => o.origin), ['https://portal.example.com'], 'disallowed host origin trimmed on load');
  await browsers2.close();
});

test('changing sign-in header name never reuses a sealed value from the previous header, while legacy plain-string seals still read', async () => {
  await addCatalogSite(admin, 'hdrsite', { url: 'https://hdr.example.com/', header: 'x-old-token' });
  backState = { cookies: [{ domain: 'hdr.example.com', name: 'sid', value: 'ok' }], origins: [] };
  // Legacy plain-string seal (v0.14.0 format) still works when header matches
  saveLogin(alice, { id: 'web:hdrsite', kind: 'website', name: 'hdrsite', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:hdrsite', name: 'hdrsite' }] }, '{}');
  seal(alice, 'web:hdrsite.header', 'legacy-plain-secret');
  const s1 = await startSignIn(alice, 'hdrsite', '');
  assert.deepEqual(posts.at(-1)!.site.headers, { 'x-old-token': 'legacy-plain-secret' });
  await endSignIn(alice, s1, true);
  // Now stored as JSON { header, value }
  assert.deepEqual(JSON.parse(secret(alice, 'web:hdrsite.header')), { header: 'x-old-token', value: 'legacy-plain-secret' });

  // Changing header name via setCatalogSite prevents reusing the previous header's sealed value
  await setCatalogSite(admin, 'hdrsite', { header: 'x-new-token' });
  await assert.rejects(startSignIn(alice, 'hdrsite', ''), /needs your x-new-token/);
});

test('sign-in save rejects public-suffix supercookies (.com, .co.uk, .github.io) even when a subdomain was contacted', async () => {
  await addCatalogSite(admin, 'psl', { url: 'https://app.tenant.github.io/' });
  backState = {
    cookies: [
      { domain: 'app.tenant.github.io', name: 'ok1', value: '1' },
      { domain: '.tenant.github.io', name: 'ok2', value: '2' },
      { domain: '.github.io', name: 'super-priv', value: '3' },
      { domain: '.io', name: 'super-tld', value: '4' },
    ],
    origins: [],
  };
  const sid = await startSignIn(alice, 'psl', '');
  await endSignIn(alice, sid, true);
  assert.deepEqual(
    JSON.parse(secret(alice, 'web:psl')).cookies.map((c: any) => c.domain).sort(),
    ['.tenant.github.io', 'app.tenant.github.io'],
    'public-suffix supercookies stripped on sign-in save',
  );
});
