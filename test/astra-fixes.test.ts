import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, rfDir, saveTree, writeJson } from '../src/system.ts';
import { upsertUser, type Me } from '../src/auth.ts';
import { createInstance, openStore } from '../src/store.ts';
import { saveSeriesSettings } from '../src/series.ts';
import { startMessageStore } from '../src/message-store.ts';
import { idp } from './idp.ts';
import { chromium } from 'playwright';

type Pause = { seen: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
const pauses = new Map<string, Pause>();
const posts: { path: string; body: any }[] = [];
const deletes: string[] = [];
let serial = 0;
let backState: { cookies: any[]; origins: any[] } = { cookies: [], origins: [] };
let closeLog: any[] = [];
let pageResponse: { url: string; password: boolean } = { url: 'https://portal.example.com/app', password: false };
let capMode: 'v0.4.0' | 'v0.3.8' | 'no-v4' | 'malformed' | '404' | '503' = 'v0.4.0';
let v4Returns404 = false;
let capRequests = 0;

const browserService = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://browser');
  const raw = req.method === 'POST' || req.method === 'PUT' ? Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() : '';
  const body = raw ? JSON.parse(raw) : undefined;
  const p = pauses.get(`${req.method} ${u.pathname}`);
  if (p) {
    pauses.delete(`${req.method} ${u.pathname}`);
    p.seen.resolve();
    await p.release.promise;
  }
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    capRequests++;
    if (capMode === '404') return void res.writeHead(404).end('{"error":"not found"}');
    if (capMode === '503') return void res.writeHead(503).end('{"error":"starting"}');
    if (capMode === 'malformed') return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: 'yes', sessionsV4: true }));
    if (capMode === 'v0.3.8') return void res.end(JSON.stringify({ version: '0.3.8', auditV2: 2, seal: true, activity: true }));
    if (capMode === 'no-v4') return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true }));
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'GET' && u.pathname === '/sessions') {
    return void res.end('[]');
  }
  if (req.method === 'POST' && u.pathname === '/v4/sessions') {
    if (v4Returns404) return void res.writeHead(404).end('{"error":"no such route"}');
    const id = `af${++serial}`;
    posts.push({ path: u.pathname, body });
    return void res.writeHead(201).end(JSON.stringify({ id, seal: `/sessions/${id}/seal`, logV2: `/sessions/${id}/log`, cdpLog: `/sessions/${id}/cdp-log` }));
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
  if (u.pathname.endsWith('/page')) {
    return void res.end(JSON.stringify(pageResponse));
  }
  res.writeHead(404).end('{"error":"not found"}');
});

const tunnelService = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && req.url === '/tunnels') return void res.end('[]');
  res.end('{}');
});

await Promise.all([
  new Promise<void>(ok => browserService.listen(0, '127.0.0.1', ok)),
  new Promise<void>(ok => tunnelService.listen(0, '127.0.0.1', ok)),
]);
const browserUrl = `http://127.0.0.1:${(browserService.address() as { port: number }).port}`;
const tunnelUrl = `http://127.0.0.1:${(tunnelService.address() as { port: number }).port}`;
Object.assign(process.env, {
  RF_BROWSER_URL: browserUrl,
  RF_BROWSER_KEY: 'key',
  RF_TUNNEL_URL: tunnelUrl,
  RF_TUNNEL_KEY: 'tkey',
  RF_TUNNEL_PROXY: 'http://127.0.0.1:8799',
  RF_PUBLIC_URL: 'https://rf.company.test',
});

const {
  BrowserIncompatibleError, Browsers, addCatalogHost, addCatalogSite, catalogSitesView, endSignIn, finishProbe,
  isBrowserCeilingVerified, isProbe, isSignIn, keepAlive, probeCapabilities, removeHostPack,
  resetBrowserCeilingVerification, setCatalogSite, setHostPack, signInGenerationCount, sitesForPerson, startProbe, startSignIn,
} = await import('../src/browsers.ts');
const { patchDisallowed, removeConnection, setConnection, setDisallowed } = await import('../src/connections.ts');
const { approved, ask, decide, grants, revoke, visible } = await import('../src/grants.ts');
const { checkTicks, logins, personDir, saveLogin, seal, secret, signOut } = await import('../src/logins.ts');
const { addVpn, endAllVpnSignIns, isVpnSignIn, startVpnSignIn } = await import('../src/vpns.ts');

const adminEmail = 'admin@company.test', aliceEmail = 'alice@company.test', ownerEmail = 'owner@company.test';
const admin: Me = { email: adminEmail, name: 'Admin', role: 'admin', groups: [] };
const alice: Me = { email: aliceEmail, name: 'Alice', role: 'user', groups: [] };
const owner: Me = { email: ownerEmail, name: 'Owner', role: 'user', groups: [] };

let root = '';
let kaTime = Date.now() + 3600_000;
beforeEach(async t => {
  root = mkdtempSync(join(tmpdir(), 'rf-astra-'));
  initSystem(root);
  openStore(root);
  writeJson('connections.json', {});
  writeJson('internal.json', {});
  writeJson('disallow.json', []);
  writeJson('vpns.json', {});
  writeJson('capabilities.json', { keepalive: [aliceEmail], vpn: [adminEmail, aliceEmail] });
  upsertUser(adminEmail, { name: 'Admin', role: 'admin' });
  upsertUser(aliceEmail, { name: 'Alice', role: 'user' });
  upsertUser(ownerEmail, { name: 'Owner', role: 'user' });
  saveTree({ workspaces: { w: { name: 'Finance', owners: [ownerEmail], members: [aliceEmail] } }, series: { s: { name: 'Ledger', workspace: 'w' } } });
  posts.length = 0;
  deletes.length = 0;
  pauses.clear();
  capMode = 'v0.4.0';
  v4Returns404 = false;
  capRequests = 0;
  delete process.env.RF_CAP_PROBE_COOLDOWN_MS;
  resetBrowserCeilingVerification();
  await probeCapabilities();
  backState = { cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'v1' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://portal.example.com/', status: 200, live: true }];
  pageResponse = { url: 'https://portal.example.com/app', password: false };
  kaTime += 24 * 3600_000;
  t.after(() => {
    for (const p of pauses.values()) p.release.resolve();
    pauses.clear();
    rmSync(root, { recursive: true, force: true });
  });
});

after(async () => {
  await new Promise<void>(ok => browserService.close(() => ok()));
  await new Promise<void>(ok => tunnelService.close(() => ok()));
});

function runningInst(label: string, siteList: string[]) {
  startMessageStore(join(root, 'series', 's'));
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: '2026-01-01T00:00:00Z', owner: aliceEmail, consent: { by: aliceEmail, at: '2026-01-01T00:00:00Z', workspace: 'w', logins: siteList, autonomous: false } });
  const inst = createInstance('s', label, aliceEmail);
  inst.append('server', 'run', { run: 1, runner: aliceEmail, initiator: aliceEmail, authority: { version: 1, owner: aliceEmail, workspace: 'w', epoch: 1, logins: siteList, autonomous: false } });
  return inst;
}

test('S3-12: cli/package.json version is bumped to >= 0.25.0', () => {
  const pkg = JSON.parse(readFileSync(new URL('../cli/package.json', import.meta.url), 'utf8'));
  const [maj, min, pat] = String(pkg.version).split('.').map(Number);
  assert.ok(maj > 0 || min > 25 || (min === 25 && pat >= 0), `expected >= 0.25.0, got ${pkg.version}`);
});

test('S2-01/S3-03: workspace grants bind to catalogSite and cannot be hijacked by handle reuse after sign-out', async () => {
  await addCatalogSite(admin, 'site-a', { url: 'https://a.example.com/' });
  await addCatalogSite(admin, 'site-b', { url: 'https://b.example.com/' });

  // Alice signs in to site-a using custom handle acct-x and gets workspace owner approval.
  backState = { cookies: [{ domain: 'a.example.com', name: 'sid', value: 'a1' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://a.example.com/', status: 200, live: true }];
  const sA = await startSignIn(aliceEmail, 'site-a', '', alice, undefined, { handle: 'acct-x' });
  await endSignIn(aliceEmail, sA, true);
  const gA = await ask(alice, 'acct-x', 'w', 'Site A work');
  assert.equal(gA.state, 'pending');
  assert.equal(grants()[gA.id].catalogSite, 'site-a');
  decide(owner, gA.id, true, 'approved for A');
  assert.equal(grants()[gA.id].state, 'approved');
  assert.equal(grants()[gA.id].catalogSite, 'site-a');

  // Alice signs out of acct-x, then rebinds acct-x to site-b.
  signOut(aliceEmail, 'web:acct-x');
  backState = { cookies: [{ domain: 'b.example.com', name: 'sid', value: 'b1' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://b.example.com/', status: 200, live: true }];
  const sB = await startSignIn(aliceEmail, 'site-b', '', alice, undefined, { handle: 'acct-x' });
  await endSignIn(aliceEmail, sB, true);
  const loginB = logins(aliceEmail).find(l => l.id === 'web:acct-x')!;
  assert.equal(loginB.site, 'site-b');

  // Old site-a grant MUST NOT authorize site-b in checkTicks, approved, Browsers.browser, or keepAlive!
  assert.equal(approved('acct-x', aliceEmail, 'w', loginB), false);
  assert.throws(() => checkTicks(aliceEmail, ['web:acct-x'], 'w'), { status: 400 });
  const inst = runningInst('hijack', ['web:acct-x']);
  const br = new Browsers(inst, 1);
  await assert.rejects(br.browser('acct-x'), { status: 403 });

  // Grant history still displays catalogSite = 'site-a', NOT 'site-b'.
  const shown = visible(owner).find(g => g.id === gA.id)!;
  assert.equal(shown.catalogSite, 'site-a');
  assert.equal(shown.url, 'https://a.example.com/');

  // Keepalive skips acct-x because grant doesn't match site-b.
  const postsBefore = posts.length;
  saveLogin(aliceEmail, { ...loginB, keepalive: new Date(kaTime + 86_400_000).toISOString() });
  await keepAlive(new Date(kaTime));
  assert.equal(posts.length, postsBefore);

  // Legacy grant without catalogSite matches only if login.site is absent OR equals handle.
  writeJson('grants.json', {
    ...grants(),
    leg1: { workspace: 'w', person: aliceEmail, site: 'acct-leg', reason: 'legacy', at: '', state: 'approved' },
  });
  saveLogin(aliceEmail, { id: 'web:acct-leg', kind: 'website', name: 'acct-leg', site: 'site-b', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:acct-leg', name: 'acct-leg' }] }, JSON.stringify(backState));
  assert.throws(() => checkTicks(aliceEmail, ['web:acct-leg'], 'w'), { status: 400 }, 'legacy grant rejects login rebound to different site');
  await addCatalogSite(admin, 'acct-leg', { url: 'https://leg.example.com/' });
  saveLogin(aliceEmail, { id: 'web:acct-leg', kind: 'website', name: 'acct-leg', site: 'acct-leg', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:acct-leg', name: 'acct-leg' }] }, JSON.stringify(backState));
  assert.deepEqual(checkTicks(aliceEmail, ['web:acct-leg'], 'w'), ['web:acct-leg']);
});

test('S3-07: createOnly add-account rejects existing handles with 409 at both startSignIn and endSignIn', async () => {
  await addCatalogSite(admin, 'e1', { url: 'https://e1.example.com/' });
  backState = { cookies: [{ domain: 'e1.example.com', name: 'sid', value: 'orig' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://e1.example.com/', status: 200, live: true }];
  const s1 = await startSignIn(aliceEmail, 'e1', '');
  await endSignIn(aliceEmail, s1, true);

  // Attempting createOnly with the occupied canonical handle throws 409 immediately.
  await assert.rejects(
    startSignIn(aliceEmail, 'e1', '', alice, undefined, { handle: 'e1', createOnly: true }),
    { status: 409 },
  );

  // Normal "Sign in again" (createOnly omitted) still works on existing handle.
  const sAgain = await startSignIn(aliceEmail, 'e1', '');
  await endSignIn(aliceEmail, sAgain, true);

  // Race: handle is free at startSignIn(createOnly: true), then created concurrently before endSignIn saves -> 409!
  const sRace = await startSignIn(aliceEmail, 'e1', '', alice, undefined, { handle: 'e1-race', createOnly: true });
  saveLogin(aliceEmail, { id: 'web:e1-race', kind: 'website', name: 'e1-race', site: 'e1', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:e1-race', name: 'e1-race' }] }, JSON.stringify({ cookies: [{ domain: 'e1.example.com', name: 'sid', value: 'winner' }], origins: [] }));
  await assert.rejects(endSignIn(aliceEmail, sRace, true), { status: 409 });
  assert.equal(JSON.parse(secret(aliceEmail, 'web:e1-race')).cookies[0].value, 'winner', 'existing login preserved on createOnly conflict');

  // Verify web/index.html sends createOnly: true for Add another account.
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /isAcct && \{ createOnly: true \}/);
});

test('S2-07 & S1-11: temporary secondary-host disallow preserves withheld state on writeback and avoids false keepalive expiry', async () => {
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/', hosts: ['sso.example.com'] });
  const initialSealed = {
    cookies: [
      { domain: 'portal.example.com', name: 'sid', value: 'p1', path: '/' },
      { domain: 'sso.example.com', name: 'sso', value: 'sso-secret', path: '/' },
    ],
    origins: [
      { origin: 'https://portal.example.com', localStorage: [{ name: 'k', value: 'p1' }] },
      { origin: 'https://sso.example.com', localStorage: [{ name: 'k', value: 'sso-ls' }] },
    ],
  };
  saveLogin(aliceEmail, {
    id: 'web:portal', kind: 'website', name: 'portal', site: 'portal',
    since: '2026-01-01T00:00:00Z', keepalive: new Date(kaTime + 86_400_000).toISOString(),
    offers: [{ id: 'web:portal', name: 'portal' }],
  }, JSON.stringify(initialSealed));
  writeJson('grants.json', { g1: { workspace: 'w', person: aliceEmail, site: 'portal', catalogSite: 'portal', reason: 'r', at: '', state: 'approved' } });

  // Temporarily disallow secondary host sso.example.com.
  setDisallowed(['sso.example.com']);

  // Run browser opens without sso state, refreshes portal to p2, closes -> sso cookie & origin MUST survive!
  backState = {
    cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'p2', path: '/' }],
    origins: [{ origin: 'https://portal.example.com', localStorage: [{ name: 'k', value: 'p2' }] }],
  };
  const inst = runningInst('merge-run', ['web:portal']);
  const br = new Browsers(inst, 1);
  await br.browser('portal');
  assert.deepEqual(posts.at(-1)!.body.state.cookies.map((c: any) => c.domain), ['portal.example.com']);
  await br.close();
  const afterRun = JSON.parse(secret(aliceEmail, 'web:portal'));
  assert.deepEqual(afterRun.cookies.map((c: any) => `${c.domain}=${c.value}`).sort(), ['portal.example.com=p2', 'sso.example.com=sso-secret']);
  assert.deepEqual(afterRun.origins.map((o: any) => o.origin).sort(), ['https://portal.example.com', 'https://sso.example.com']);

  // Keepalive runs while sso is disallowed, refreshes portal to p3 -> sso MUST survive!
  backState = {
    cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'p3', path: '/' }],
    origins: [{ origin: 'https://portal.example.com', localStorage: [{ name: 'k', value: 'p3' }] }],
  };
  await keepAlive(new Date(kaTime));
  const afterKa = JSON.parse(secret(aliceEmail, 'web:portal'));
  assert.deepEqual(afterKa.cookies.map((c: any) => `${c.domain}=${c.value}`).sort(), ['portal.example.com=p3', 'sso.example.com=sso-secret']);

  // Removing disallow restores BOTH portal (p3) and sso into next run browser!
  setDisallowed([]);
  const inst2 = runningInst('merge-restored', ['web:portal']);
  const br2 = new Browsers(inst2, 1);
  await br2.browser('portal');
  assert.deepEqual(posts.at(-1)!.body.state.cookies.map((c: any) => `${c.domain}=${c.value}`).sort(), ['portal.example.com=p3', 'sso.example.com=sso-secret']);
  await br2.close();

  // S1-11 + S2-07 empty filtered state: login has ONLY sso cookie; disallow sso -> keepalive skips without expiring, run close preserves seal!
  saveLogin(aliceEmail, {
    id: 'web:portal', kind: 'website', name: 'portal', site: 'portal',
    since: '2026-01-02T00:00:00Z', keepalive: new Date(kaTime + 2 * 86_400_000).toISOString(),
    offers: [{ id: 'web:portal', name: 'portal' }],
  }, JSON.stringify({ cookies: [{ domain: 'sso.example.com', name: 'only', value: 'keep-me', path: '/' }], origins: [] }));
  setDisallowed(['sso.example.com']);
  const postsBeforeSkip = posts.length;
  await keepAlive(new Date(kaTime + 3600_000));
  assert.equal(posts.length, postsBeforeSkip, 'keepAlive skips cleanly when disallow filters all usable state');
  assert.equal(Boolean(logins(aliceEmail).find(l => l.id === 'web:portal')?.expired), false, 'login not falsely marked expired');

  backState = { cookies: [], origins: [] };
  const inst3 = runningInst('empty-raw-preserve', ['web:portal']);
  const br3 = new Browsers(inst3, 1);
  await br3.browser('portal');
  await br3.close();
  assert.deepEqual(JSON.parse(secret(aliceEmail, 'web:portal')).cookies.map((c: any) => c.value), ['keep-me'], 'empty raw snapshot never overwrites non-empty seal');

  // S1-11 ceilingRev race during keepalive: policy changes mid-turn -> never persist expired: true!
  setDisallowed([]);
  saveLogin(aliceEmail, {
    id: 'web:portal', kind: 'website', name: 'portal', site: 'portal',
    since: '2026-01-03T00:00:00Z', keepalive: new Date(kaTime + 3 * 86_400_000).toISOString(),
    offers: [{ id: 'web:portal', name: 'portal' }],
  }, JSON.stringify({ cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'ok', path: '/' }], origins: [] }));
  pageResponse = { url: 'https://portal.example.com/login', password: true };
  const pageGate: Pause = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const nextId = `af${serial + 1}`;
  pauses.set(`GET /sessions/${nextId}/page`, pageGate);
  const kaP = keepAlive(new Date(kaTime + 7200_000));
  await pageGate.seen.promise;
  setDisallowed(['other.blocked.test']);
  pageGate.release.resolve();
  await kaP;
  assert.equal(Boolean(logins(aliceEmail).find(l => l.id === 'web:portal')?.expired), false, 'ceilingRev change mid-keepalive must not persist expired');
});

test('S2-08: changing site B header never deletes another site A sealed header with colliding handle', async () => {
  await addCatalogSite(admin, 'alpha', { url: 'https://alpha.example.com/', header: 'x-alpha' });
  backState = { cookies: [{ domain: 'alpha.example.com', name: 'sid', value: '1' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://alpha.example.com/', status: 200, live: true }];
  const s1 = await startSignIn(aliceEmail, 'alpha', 'alpha-secret', alice, undefined, { handle: 'beta' });
  await endSignIn(aliceEmail, s1, true);
  const hdrPath = join(personDir(aliceEmail), 'web:beta.header.sealed');
  assert.equal(existsSync(hdrPath), true);

  await addCatalogSite(admin, 'beta', { url: 'https://beta.example.com/', header: 'x-beta-1' });
  await setCatalogSite(admin, 'beta', { header: 'x-beta-2' });
  assert.equal(existsSync(hdrPath), true, 'changing site beta header MUST NOT delete Alice header sealed for site alpha');

  await setCatalogSite(admin, 'alpha', { header: 'x-alpha-2' });
  assert.equal(existsSync(hdrPath), false, 'changing site alpha header deletes Alice header sealed for site alpha');
});

test('S2-09: legacy plaintext header seal is reused only when legacyHeader matches expected header', async () => {
  await addCatalogSite(admin, 'rl', { url: 'https://rl.example.com/', header: 'x-bot-token' });
  backState = { cookies: [{ domain: 'rl.example.com', name: 'sid', value: 'ok' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://rl.example.com/', status: 200, live: true }];
  saveLogin(aliceEmail, {
    id: 'web:rl', kind: 'website', name: 'rl', site: 'rl', legacyHeader: 'Homepage',
    since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:rl', name: 'rl' }],
  }, JSON.stringify(backState));
  seal(aliceEmail, 'web:rl.header', 'wrong-header-secret');

  await assert.rejects(startSignIn(aliceEmail, 'rl', ''), /needs your x-bot-token/);
  assert.equal(secret(aliceEmail, 'web:rl.header'), 'wrong-header-secret', 'mismatched legacy seal preserved on disk');

  // Matching legacyHeader (case-insensitive) allows reuse and clears legacyHeader on save
  saveLogin(aliceEmail, {
    id: 'web:rl', kind: 'website', name: 'rl', site: 'rl', legacyHeader: 'X-Bot-Token',
    since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:rl', name: 'rl' }],
  });
  const sid = await startSignIn(aliceEmail, 'rl', '');
  assert.deepEqual(posts.at(-1)!.body.site.headers, { 'x-bot-token': 'wrong-header-secret' });
  await endSignIn(aliceEmail, sid, true);
  assert.equal(logins(aliceEmail).find(l => l.id === 'web:rl')?.legacyHeader, undefined);
  assert.deepEqual(JSON.parse(secret(aliceEmail, 'web:rl.header')), { header: 'x-bot-token', value: 'wrong-header-secret' });
});

test('S1-01/S2-02 & R2-05/06/07: session opens require ceiling+sessionsV4, clear on malformed, and auto-recover after rollback 404', async () => {
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/' });
  addVpn(admin, 'corp', { type: 'fortinet', gateway: 'vpn.example.com:443' });

  // Unreachable / starting browser service -> 503 without calling /v4/sessions, rate-limited during cooldown
  resetBrowserCeilingVerification();
  capMode = '503';
  capRequests = 0;
  assert.equal(isBrowserCeilingVerified(), false);
  const before = posts.length;
  await assert.rejects(startSignIn(aliceEmail, 'portal', ''), { status: 503 });
  await assert.rejects(startProbe(admin, 'portal'), { status: 503 });
  await assert.rejects(startVpnSignIn(alice, 'corp'), { status: 503 });
  assert.equal(posts.length, before, 'no /v4/sessions posted while unverified');
  assert.equal(capRequests, 1, 'cooldown rate-limits repeated capability probes after failure');

  // v0.3.8 & Round-1 no-sessionsV4 capability probes fail and keep session creation blocked
  capMode = 'v0.3.8';
  await assert.rejects(probeCapabilities(), BrowserIncompatibleError);
  assert.equal(isBrowserCeilingVerified(), false);
  capMode = 'no-v4';
  await assert.rejects(probeCapabilities(), BrowserIncompatibleError);
  assert.equal(isBrowserCeilingVerified(), false);
  await assert.rejects(startSignIn(aliceEmail, 'portal', ''), { status: 503 });

  // Malformed /capabilities after good verification MUST clear verified flag
  capMode = 'v0.4.0';
  await probeCapabilities();
  assert.equal(isBrowserCeilingVerified(), true);
  capMode = 'malformed';
  await assert.rejects(probeCapabilities(), { status: 502 });
  assert.equal(isBrowserCeilingVerified(), false, 'malformed /capabilities clears browserCeilingVerified');

  // Verified on v0.4.0, then rolled back to v0.3.8 (404 on POST /v4/sessions) -> 503 and resets verified flag;
  // restoring v0.4.0 automatically probes /capabilities after cooldown and succeeds!
  capMode = 'v0.4.0';
  await probeCapabilities();
  assert.equal(isBrowserCeilingVerified(), true);
  v4Returns404 = true;
  await assert.rejects(startSignIn(aliceEmail, 'portal', ''), { status: 503 });
  assert.equal(isBrowserCeilingVerified(), false);

  v4Returns404 = false;
  process.env.RF_CAP_PROBE_COOLDOWN_MS = '0';
  const recoveredId = await startSignIn(aliceEmail, 'portal', '');
  assert.equal(isBrowserCeilingVerified(), true, 'auto-probe recovered verification after v0.4.0 restored');
  await endSignIn(aliceEmail, recoveredId, false);
  delete process.env.RF_CAP_PROBE_COOLDOWN_MS;
});

test('S1-04/S2-03/S3-06 & S1-06/S2-05: disallow invalidates pending probes and VPN sign-ins; probe route race rejected', async () => {
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/' });
  addVpn(admin, 'corp', { type: 'fortinet', gateway: 'vpn.example.com:443' });

  // In-flight probe paused on POST /v4/sessions -> secondary-host disallow changes ceilingRev -> remote session deleted & 409!
  const probeGate: Pause = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  pauses.set('POST /v4/sessions', probeGate);
  const probeP = assert.rejects(startProbe(admin, 'portal'), { status: 409 });
  await probeGate.seen.promise;
  setDisallowed(['secondary.blocked.test']);
  probeGate.release.resolve();
  await probeP;
  assert.ok(deletes.some(d => d.startsWith('/sessions/af')), 'obsolete-ceiling probe remote session deleted');

  // In-flight VPN sign-in paused on POST /v4/sessions -> disallow changes ceilingRev -> deleted & 409!
  const vpnGate: Pause = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  pauses.set('POST /v4/sessions', vpnGate);
  const vpnP = assert.rejects(startVpnSignIn(alice, 'corp'), { status: 409 });
  await vpnGate.seen.promise;
  setDisallowed(['secondary2.blocked.test']);
  vpnGate.release.resolve();
  await vpnP;

  // Registered VPN sign-in invalidated by endAllVpnSignIns()
  const vpnId = await startVpnSignIn(alice, 'corp');
  assert.equal(isVpnSignIn(aliceEmail, vpnId), true);
  await endAllVpnSignIns();
  assert.equal(isVpnSignIn(aliceEmail, vpnId), false);
  assert.ok(deletes.includes(`/sessions/${vpnId}`));

  // S1-06 / S2-05: Site switches from direct to VPN during startProbe -> rejected 409 BEFORE POST /v4/sessions!
  const postsBefore = posts.length;
  await assert.rejects(
    startProbe(admin, 'portal', '', () => {
      // Simulate site switching to VPN mid-probe
      const all = { ...catalogSitesView() };
      all.portal = { ...all.portal, via: 'corp', generation: (all.portal.generation ?? 0) + 1 };
      writeJson('websites.json', { version: 1, sites: all });
    }),
    { status: 409 },
  );
  assert.equal(posts.length, postsBefore, 'probe never posts direct session after site switches to VPN');
});

test('S2-06: trimBrowserState drops denied-wildcard domain cookies and enforces private-PSL guard unconditionally', async () => {
  await addCatalogSite(admin, 'sso-site', { url: 'https://portal.example.com/', hosts: ['*.sso.example.com', 'github.io'], writeback: false });
  const sealed = {
    cookies: [
      { domain: 'portal.example.com', name: 'sid', value: 'ok', path: '/' },
      { domain: '.sso.example.com', name: 'sso', value: 'wild', path: '/' },
      { domain: '.github.io', name: 'psl', value: 'super', path: '/' },
      { domain: 'github.io', name: 'hostonly', value: 'exact', path: '/' },
    ],
    origins: [],
  };
  saveLogin(aliceEmail, { id: 'web:sso-site', kind: 'website', name: 'sso-site', site: 'sso-site', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:sso-site', name: 'sso-site' }] }, JSON.stringify(sealed));
  writeJson('grants.json', { g1: { workspace: 'w', person: aliceEmail, site: 'sso-site', catalogSite: 'sso-site', reason: 'r', at: '', state: 'approved' } });

  // Disallow *.sso.example.com (no ! exception): .sso.example.com AND .github.io MUST be dropped!
  setDisallowed(['*.sso.example.com']);
  const inst1 = runningInst('wild-drop', ['web:sso-site']);
  const br1 = new Browsers(inst1, 1);
  try {
    await br1.browser('sso-site');
    assert.deepEqual(posts.at(-1)!.body.state.cookies.map((c: any) => c.domain).sort(), ['github.io', 'portal.example.com']);
  } finally {
    await br1.close();
  }

  // Add !login.sso.example.com exception: permitted destination exists -> .sso.example.com IS kept (still dropping .github.io)!
  setDisallowed(['*.sso.example.com', '!login.sso.example.com']);
  const inst2 = runningInst('wild-allow', ['web:sso-site']);
  const br2 = new Browsers(inst2, 1);
  try {
    await br2.browser('sso-site');
    assert.deepEqual(posts.at(-1)!.body.state.cookies.map((c: any) => c.domain).sort(), ['.sso.example.com', 'github.io', 'portal.example.com']);
  } finally {
    await br2.close();
  }

  // Deny-on-tie for login.sso.example.com -> .sso.example.com MUST be dropped again!
  setDisallowed(['*.sso.example.com', '!login.sso.example.com', 'login.sso.example.com']);
  const inst3 = runningInst('wild-tie', ['web:sso-site']);
  const br3 = new Browsers(inst3, 1);
  try {
    await br3.browser('sso-site');
    assert.deepEqual(posts.at(-1)!.body.state.cookies.map((c: any) => c.domain).sort(), ['github.io', 'portal.example.com']);
  } finally {
    await br3.close();
  }
});

test('S2-10, S2-11, S2-12, S2-13, S2-15, S1-14, S3-14, S3-16: catalog lifecycle, keepalive prompt revoke, probe packs/blocked, name caps, generation cleanup', async () => {
  // S1-14: 120-char slug & VPN name cap
  const ok120 = 'a'.repeat(120);
  const bad121 = 'a'.repeat(121);
  await assert.rejects(addCatalogSite(admin, bad121, { url: 'https://cap.example.com/' }), { status: 400 });
  await addCatalogSite(admin, ok120, { url: 'https://cap.example.com/' });
  assert.throws(() => addVpn(admin, bad121, { type: 'fortinet', gateway: 'vpn.example.com:443' }), { status: 400 });
  addVpn(admin, ok120, { type: 'fortinet', gateway: 'vpn.example.com:443' });

  // S2-13: No-op setCatalogSite and duplicate addCatalogHost suppress writes to websites.json
  await addCatalogSite(admin, 'portal', { url: 'https://portal.example.com/', hosts: ['cdn.portal.example.com'] });
  const rawBefore = readFileSync(join(rfDir(), 'websites.json'), 'utf8');
  await setCatalogSite(admin, 'portal', { url: 'https://portal.example.com/', hosts: ['cdn.portal.example.com'] });
  assert.equal(readFileSync(join(rfDir(), 'websites.json'), 'utf8'), rawBefore, 'no-op setCatalogSite does not rewrite websites.json');
  await addCatalogHost(admin, 'portal', 'cdn.portal.example.com');
  assert.equal(readFileSync(join(rfDir(), 'websites.json'), 'utf8'), rawBefore, 'duplicate addCatalogHost does not rewrite websites.json');

  // S2-13: Unrelated pack shrink and referenced pack description edit leave unrelated sign-ins and run browsers untouched
  await setHostPack(admin, 'pack-a', { description: 'A1', hosts: ['a1.example.com', 'a2.example.com'] });
  await setHostPack(admin, 'pack-b', { description: 'B1', hosts: ['b1.example.com', 'b2.example.com'] });
  await setCatalogSite(admin, 'portal', { packs: ['pack-a'] });
  saveLogin(aliceEmail, { id: 'web:portal', kind: 'website', name: 'portal', site: 'portal', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:portal', name: 'portal' }] }, JSON.stringify({ cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'orig' }], origins: [] }));
  writeJson('grants.json', { g1: { workspace: 'w', person: aliceEmail, site: 'portal', catalogSite: 'portal', reason: 'r', at: '', state: 'approved' } });
  const inst = runningInst('pack-scope', ['web:portal']);
  const br = new Browsers(inst, 1);
  await br.browser('portal');
  const openSignIn = await startSignIn(aliceEmail, 'portal', '');

  let mutatedB = 0;
  await setHostPack(admin, 'pack-b', { hosts: ['b1.example.com'] }, () => { mutatedB++; });
  await br.closeUnlent();
  assert.equal(mutatedB, 0, 'shrinking unused pack does not trigger onMutated');
  assert.equal(isSignIn(aliceEmail, openSignIn), true, 'shrinking unused pack preserves unrelated sign-in');
  assert.equal(br.bySite.size, 1, 'shrinking unused pack preserves unrelated run browser');

  await setHostPack(admin, 'pack-a', { description: 'A2 updated desc', hosts: ['a1.example.com', 'a2.example.com'] });
  await br.closeUnlent();
  assert.equal(br.bySite.size, 1, 'editing referenced pack description does not close run browser');
  await endSignIn(aliceEmail, openSignIn, false);

  // S2-10: Disabling writeback bumps generation, triggers onMutated, and prevents open browser from overwriting login
  let wbMutated = 0;
  backState = { cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'should-not-write' }], origins: [] };
  await setCatalogSite(admin, 'portal', { writeback: false }, undefined, () => { wbMutated++; });
  assert.equal(wbMutated, 1, 'writeback=false triggers onMutated');
  await br.close();
  assert.equal(JSON.parse(secret(aliceEmail, 'web:portal')).cookies[0].value, 'orig', 'writeback=false suppressed stale browser writeback');
  await setCatalogSite(admin, 'portal', { writeback: true });

  // S2-12: Concurrent pack removal during addCatalogSite rejects instead of committing deleted pack
  await setHostPack(admin, 'ephemeral', { hosts: ['e.example.com'] });
  await assert.rejects(
    addCatalogSite(admin, 'with-ephemeral', { url: 'https://eph.example.com/', packs: ['ephemeral'] }, () => {
      removeHostPack(admin, 'ephemeral');
    }),
    { status: 400 },
  );

  // S2-12: Concurrent readOnlyHosts edit does not clobber concurrently added writable host
  await setCatalogSite(admin, 'portal', { readOnlyHosts: ['ro.example.com'] }, () => {
    const all = { ...catalogSitesView() };
    all.portal = { ...all.portal, hosts: [...all.portal.hosts, 'concurrent.example.com'] };
    writeJson('websites.json', { version: 1, sites: all });
  });
  assert.ok(catalogSitesView().portal.hosts.includes('concurrent.example.com'), 'untouched hosts preserved across readOnlyHosts edit');
  assert.deepEqual(catalogSitesView().portal.readOnlyHosts, ['ro.example.com']);

  // S3-14: checkTicks allows retaining unchanged archived/disallowed tick, rejects newly adding one
  await setCatalogSite(admin, 'portal', { status: 'archived' });
  assert.deepEqual(checkTicks(aliceEmail, ['web:portal'], 'w', ['web:portal']), ['web:portal']);
  assert.throws(() => checkTicks(aliceEmail, ['web:portal'], 'w', []), { status: 400 });
  await setCatalogSite(admin, 'portal', { status: 'active' });
  setDisallowed(['portal.example.com']);
  assert.deepEqual(checkTicks(aliceEmail, ['web:portal'], 'w', ['web:portal']), ['web:portal']);
  assert.throws(() => checkTicks(aliceEmail, ['web:portal'], 'w', []), { status: 403 });
  setDisallowed([]);

  // S3-16: finishProbe returns mergedPacks including existing packs and excludes threat-blocked hosts from newHosts
  await setCatalogSite(admin, 'portal', { packs: ['google-fonts'] });
  const pr = await startProbe(admin, 'portal');
  closeLog = [
    { method: 'GET', url: 'https://portal.example.com/', status: 200, live: true },
    { method: 'GET', url: 'https://login.microsoftonline.com/oauth2', status: 200, live: true },
    { method: 'GET', url: 'https://aadcdn.msftauth.net/app.js', status: 200, live: true },
    { method: 'GET', url: 'https://malware.bad.test/x.js', status: 403, blocked: 'blocked by threat list', live: true },
    { method: 'GET', url: 'https://static.portal.test/a.css', status: 200, live: true },
  ];
  const prRes = await finishProbe(admin, pr.id, true) as any;
  assert.deepEqual(prRes.existingPacks, ['google-fonts']);
  assert.deepEqual(prRes.suggestedPacks, ['entra-sso']);
  assert.deepEqual(prRes.mergedPacks, ['google-fonts', 'entra-sso']);
  assert.deepEqual(prRes.newHosts, ['static.portal.test'], 'threat-blocked host excluded from allow recommendations');
  assert.equal(prRes.hosts.find((h: any) => h.host === 'malware.bad.test')?.blocked, true, 'threat-blocked host retained in diagnostics');

  // S2-11: Revoking grant closes in-flight keepalive IMMEDIATELY before /page returns!
  saveLogin(aliceEmail, {
    id: 'web:portal', kind: 'website', name: 'portal', site: 'portal',
    since: '2026-01-05T00:00:00Z', keepalive: new Date(kaTime + 86_400_000).toISOString(),
    offers: [{ id: 'web:portal', name: 'portal' }],
  }, JSON.stringify({ cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'ok', path: '/' }], origins: [] }));
  const kaId = `af${serial + 1}`;
  const kaGate: Pause = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  pauses.set(`GET /sessions/${kaId}/page`, kaGate);
  const kaRun = keepAlive(new Date(kaTime + 10_800_000));
  await kaGate.seen.promise;
  deletes.length = 0;
  revoke(owner, 'g1');
  // Wait briefly for prompt DELETE while /page is STILL paused!
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && !deletes.includes(`/sessions/${kaId}`)) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(deletes.includes(`/sessions/${kaId}`), true, 'revocation closed in-flight keepalive BEFORE /page returned');
  kaGate.release.resolve();
  await kaRun;

  // S2-15: Discarded account labels do not leak entries in signInGenerations
  for (let i = 0; i < 20; i++) {
    const sid = await startSignIn(aliceEmail, 'portal', '', alice, undefined, { handle: `temp-acct-${i}` });
    await endSignIn(aliceEmail, sid, false);
  }
  assert.equal(signInGenerationCount(), 0, 'all settled signInGenerations entries cleaned up');
});

test('S1-13/S3-13: patchDisallowed normalizes add/remove deltas, enforces 2000 rule cap, and reports changed accurately', () => {
  assert.deepEqual(patchDisallowed({ add: ['A.Example.COM.', 'b.example.com'] }), { rules: ['a.example.com', 'b.example.com'], changed: true });
  assert.deepEqual(patchDisallowed({ add: ['a.example.com'] }), { rules: ['a.example.com', 'b.example.com'], changed: false });
  assert.deepEqual(patchDisallowed({ remove: ['A.EXAMPLE.COM.'] }), { rules: ['b.example.com'], changed: true });
  assert.deepEqual(patchDisallowed({ remove: ['missing.example.com'] }), { rules: ['b.example.com'], changed: false });
  const tooMany = Array.from({ length: 2001 }, (_, i) => `h${i}.example.com`);
  assert.throws(() => setDisallowed(tooMany), { status: 400 });
  assert.throws(() => patchDisallowed({ add: tooMany }), { status: 400 });
});

test('HTTP server: PATCH /disallow delta + no-op preserves sign-ins, connector expansion invalidates sign-ins, DELETE /hosts 403 skips closeUnlent, and Series Settings retains restricted tick', async t => {
  const srvRoot = mkdtempSync(join(tmpdir(), 'rf-astra-http-'));
  const entra = await idp();
  const srvPosts: any[] = [];
  const srvDeletes: string[] = [];
  let srvSerial = 0;
  const mockBrowser = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://browser');
    const raw = req.method === 'POST' ? Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() : '';
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && u.pathname === '/capabilities') return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
    if (req.method === 'GET' && u.pathname === '/sessions') return void res.end('[]');
    if (req.method === 'POST' && u.pathname === '/v4/sessions') {
      const id = `hs${++srvSerial}`;
      srvPosts.push({ id, body: JSON.parse(raw) });
      return void res.writeHead(201).end(JSON.stringify({ id }));
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/sessions/')) {
      srvDeletes.push(u.pathname.split('/')[2]);
      return void res.end(JSON.stringify({ state: { cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'ok' }], origins: [] }, log: [{ method: 'GET', url: 'https://portal.example.com/', status: 200, live: true }] }));
    }
    if (u.pathname.endsWith('/log')) return void res.end(JSON.stringify([{ method: 'GET', url: 'https://portal.example.com/', status: 200, live: true }]));
    res.end('{}');
  });
  await new Promise<void>(ok => mockBrowser.listen(0, '127.0.0.1', ok));
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const srvPort = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  const base = `http://127.0.0.1:${srvPort}`;

  const proc = spawn(process.execPath, [join(import.meta.dirname, '../src/server.ts'), srvRoot, String(srvPort)], {
    env: {
      ...process.env,
      ...entra.env(base),
      RF_ADMINS: 'admin@demo.test',
      RF_BROWSER_URL: `http://127.0.0.1:${(mockBrowser.address() as { port: number }).port}`,
      RF_BROWSER_KEY: 'bkey',
      RF_TUNNEL_URL: tunnelUrl,
      RF_TUNNEL_KEY: 'tkey',
      RF_TUNNEL_PROXY: 'http://127.0.0.1:8799',
      RF_MAX_RUNS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (proc.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
    mockBrowser.closeAllConnections(); mockBrowser.close();
    entra.close();
    rmSync(srvRoot, { recursive: true, force: true });
  });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.on('exit', c => fail(new Error(`server exited ${c}`)));
  });

  const signInAs = async (email: string) => {
    const r = await entra.signIn(base, email);
    return r.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  };
  const adminCookie = await signInAs('admin@demo.test');
  const bobCookie = await signInAs('bob@demo.test');
  const call = (method: string, path: string, body?: unknown, cookie = adminCookie) =>
    fetch(base + path, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

  // Setup website, VPN, and open website sign-in + VPN sign-in
  assert.equal((await call('PUT', '/capabilities', { cap: 'vpn', people: ['admin@demo.test'] })).status, 200);
  assert.equal((await call('POST', '/vpns', { name: 'corp', type: 'fortinet', gateway: 'vpn.example.com:443' })).status, 200);
  assert.equal((await call('POST', '/websites', { name: 'portal', url: 'https://portal.example.com/' })).status, 200);
  const webSi = await (await call('POST', '/logins/web/portal', {})).json();
  const vpnSi = await (await call('POST', '/vpns/corp/signins', {})).json();

  // No-op PATCH /disallow and PUT /disallow MUST NOT cancel open sign-ins!
  assert.equal((await call('PUT', '/disallow', { rules: [] })).status, 200);
  assert.equal((await call('PATCH', '/disallow', { remove: ['absent.example.com'] })).status, 200);
  assert.equal(srvDeletes.includes(webSi.id), false, 'no-op disallow leaves website sign-in open');
  assert.equal(srvDeletes.includes(vpnSi.id), false, 'no-op disallow leaves VPN sign-in open');

  // Real PATCH /disallow adds rule and closes BOTH website sign-in and VPN sign-in!
  const p1 = await call('PATCH', '/disallow', { add: ['Evil.Example.COM.'] });
  assert.equal(p1.status, 200);
  assert.deepEqual(await p1.json(), ['evil.example.com']);
  assert.equal(srvDeletes.includes(webSi.id), true, 'real disallow closes website sign-in');
  assert.equal(srvDeletes.includes(vpnSi.id), true, 'real disallow closes VPN sign-in');

  // Concurrent PATCH /disallow additions preserve BOTH rules!
  const [pa, pb] = await Promise.all([
    call('PATCH', '/disallow', { add: ['one.example.com'] }),
    call('PATCH', '/disallow', { add: ['two.example.com'] }),
  ]);
  assert.equal(pa.status, 200);
  assert.equal(pb.status, 200);
  const afterBoth: string[] = await (await call('GET', '/disallow')).json();
  assert.deepEqual(afterBoth.sort(), ['evil.example.com', 'one.example.com', 'two.example.com']);

  // S1-05/S2-04: Adding a Databricks connector expands except() with *.azuredatabricks.net and invalidates open sign-in + VPN sign-in!
  const webSi2 = await (await call('POST', '/logins/web/portal', {})).json();
  const vpnSi2 = await (await call('POST', '/vpns/corp/signins', {})).json();
  assert.equal((await call('PUT', '/connections/adb', { type: 'databricks' })).status, 200);
  assert.equal(srvDeletes.includes(webSi2.id), true, 'adding connector closes open website sign-in');
  assert.equal(srvDeletes.includes(vpnSi2.id), true, 'adding connector closes open VPN sign-in');

  // S2-14/S3-15: Non-admin DELETE /websites/portal/hosts/x returns 403 without running closeUnlent() tree/series scans!
  const cacheBefore = await (await call('GET', '/cache')).json();
  assert.equal((await call('DELETE', '/websites/portal/hosts/other.example.com', undefined, bobCookie)).status, 403);
  const cacheAfter = await (await call('GET', '/cache')).json();
  assert.equal(cacheAfter.parses, cacheBefore.parses, 'rejected DELETE /hosts 403 must not parse tree.json via closeUnlent()');

  // S3-14 + S3-07 over HTTP: sign in, save, create workspace+series with web:portal, archive portal, toggle autonomous!
  const webSi3 = await (await call('POST', '/logins/web/portal', {})).json();
  assert.equal((await call('POST', `/signins/${webSi3.id}`, {})).status, 200);
  assert.equal((await call('POST', '/logins/web/portal', { handle: 'portal', createOnly: true })).status, 409, 'HTTP createOnly rejects occupied handle with 409');
  const ws = await (await call('POST', '/api/workspaces', { name: 'WS' })).json();
  assert.equal((await call('POST', '/grants', { site: 'portal', workspace: ws.id, reason: 'ops' })).status, 200);
  const ser = await (await call('POST', '/api/series', { workspace: ws.id, name: 'Ser', logins: ['web:portal'], autonomous: true })).json();
  assert.equal((await call('PATCH', '/websites/portal', { status: 'archived' })).status, 200);
  const credsBefore = await (await call('GET', `/api/series/${ser.id}/credentials`)).json();
  // Unrelated change (turning off autonomous) while retaining unchanged archived web:portal succeeds!
  const saveRes = await call('PUT', `/api/series/${ser.id}/credentials`, { logins: ['web:portal'], autonomous: false, expectedEpoch: credsBefore.epoch });
  assert.equal(saveRes.status, 200, 'Series Settings saves unrelated change while retaining archived credential');
});

test('S3-16 & S3-18: rf site probe prints merged packs on Enter and calls DELETE /probes/:id on EOF cancel', async t => {
  const cliCalls: { method: string; url: string }[] = [];
  const srv = createServer(async (req: IncomingMessage, res) => {
    cliCalls.push({ method: req.method!, url: req.url! });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/websites/portal/probe') {
      return void res.end(JSON.stringify({ id: 'prb1', expires: new Date(Date.now() + 60_000).toISOString(), view: '/probes/prb1/view?drive' }));
    }
    if (req.method === 'POST' && req.url === '/probes/prb1/finish') {
      return void res.end(JSON.stringify({
        site: 'portal', startHost: 'portal.example.com',
        hosts: [{ host: 'login.microsoftonline.com', count: 1, statuses: [200], dests: ['document'], blocked: false, alreadyAllowed: false, disallowed: false, internal: false, inInternalAllowlist: false }],
        existingPacks: ['google-fonts'], suggestedPacks: ['entra-sso'], mergedPacks: ['google-fonts', 'entra-sso'],
        packHits: { 'entra-sso': ['login.microsoftonline.com'] }, newHosts: [],
      }));
    }
    if (req.method === 'DELETE' && req.url === '/probes/prb1') {
      return void res.end(JSON.stringify({ site: 'portal', cancelled: true }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  const home = mkdtempSync(join(tmpdir(), 'rf-probe-cli-'));
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, token: 'tok' }));
  t.after(() => { srv.closeAllConnections(); srv.close(); rmSync(home, { recursive: true, force: true }); });

  const runProbe = (stdinPayload: string | null) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../src/rf-people.ts'), 'site', 'probe', 'portal'], {
      env: { ...process.env, HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout!.on('data', d => { stdout += d; });
    child.stderr!.on('data', d => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
    if (stdinPayload !== null) child.stdin!.write(stdinPayload);
    child.stdin!.end();
  });

  // 1. Enter prints merged packs (preserving existing google-fonts pack!)
  const okRes = await runProbe('\n');
  assert.equal(okRes.code, 0, okRes.stderr);
  assert.match(okRes.stdout, /rf site set portal --packs google-fonts,entra-sso/);

  // 2. Immediate EOF cancels remote probe via DELETE /probes/prb1 without calling /finish
  cliCalls.length = 0;
  const eofRes = await runProbe(null);
  assert.equal(eofRes.code, 130, eofRes.stderr);
  assert.deepEqual(cliCalls, [
    { method: 'POST', url: '/websites/portal/probe' },
    { method: 'DELETE', url: '/probes/prb1' },
  ]);
});

test('S3-14 & S3-07 Web UI: Series Settings badges and retains existing archived/disallowed ticks while blocking new ones, and Add another account sends createOnly: true', async t => {
  const web = new URL('../web/', import.meta.url);
  const srv = createServer((req, res) => {
    const path = req.url === '/' ? 'index.html' : req.url === '/css/theme.css' ? 'css/theme-default.css' : req.url!.slice(1);
    res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/html');
    res.end(readFileSync(new URL(path, web)));
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    srv.closeAllConnections();
    srv.close();
  });

  const page = await browser.newPage();
  const capturedPosts: { path: string; body: any }[] = [];
  const person = 'alice@demo.test';
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    const p = u.pathname;
    const json = (d: unknown) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
    if (p === '/' || p.startsWith('/css/')) return r.continue();
    if (p === '/api/events') return r.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ready\n\n' });
    if (p === '/me') return json({ email: person, name: 'Alice', role: 'user', groups: [], names: { [person]: 'Alice' }, browsers: true, brand: { text: null, logo: false }, can: [] });
    if (p === '/api/status') return json({ ownership: [], asks: [], expired: [], noteNotices: [], refused: [] });
    if (p === '/api/messages') return json([]);
    if (p === '/api') return json([{
      id: 'w1', name: 'WS', archived: false, manage: true, mine: true, owners: [person], members: [],
      reads: [], readers: [], moved: [], agents: '',
      grants: [
        { id: 'g1', workspace: 'w1', person, site: 'arch-kept', catalogSite: 'arch-kept', state: 'approved', archived: true, at: '2026-01-01T00:00:00Z' },
        { id: 'g2', workspace: 'w1', person, site: 'dis-new', catalogSite: 'dis-new', state: 'approved', disallowed: true, at: '2026-01-01T00:00:00Z' },
      ],
      series: [{
        id: 's1', name: 'Ser', single: true, archived: false, owner: person, epoch: 1, since: '2026-01-01T00:00:00Z', fired: null, notes: 0,
        consent: { by: person, at: '2026-01-01T00:00:00Z', workspace: 'w1', logins: ['web:arch-kept'], autonomous: true },
        requests: [], wakes: [],
        instances: [{ id: 'i1', label: 'Jan', status: 'open', running: false, owner: person, asks: [], wakes: [], refused: [], unread: false, active: '2026-01-01T00:00:00Z' }],
      }],
    }]);
    if (p === '/api/instances/i1') return json({
      doc: { rev: 1, status: 'open', items: [] }, log: [], standing: {}, waiting: [],
      owner: { by: person, logins: ['web:arch-kept'], ticked: ['web:arch-kept'], epoch: 1, workspace: 'w1', consent: { by: person, at: '2026-01-01T00:00:00Z', workspace: 'w1', logins: ['web:arch-kept'], autonomous: true } },
      starts: true, run: null, queued: null, held: [], sums: {},
    });
    if (p === '/api/series/s1/credentials' && r.request().method() === 'GET') return json({
      owner: person, epoch: 1, consent: { by: person, at: '2026-01-01T00:00:00Z', workspace: 'w1', logins: ['web:arch-kept'], autonomous: true },
      schedules: [], scheduleRevision: '0',
    });
    if (p === '/api/series/s1/credentials' && r.request().method() === 'PUT') {
      capturedPosts.push({ path: p, body: JSON.parse(r.request().postData() ?? '{}') });
      return json({ ok: true, epoch: 2, schedules: [], scheduleRevision: '0' });
    }
    if (p === '/logins') return json([
      { id: 'web:arch-kept', kind: 'website', name: 'arch-kept', site: 'arch-kept', since: '2026-01-01T00:00:00Z', missing: [], offers: [{ id: 'web:arch-kept', name: 'arch-kept' }] },
      { id: 'web:dis-new', kind: 'website', name: 'dis-new', site: 'dis-new', since: '2026-01-01T00:00:00Z', missing: [], offers: [{ id: 'web:dis-new', name: 'dis-new' }] },
      { id: 'web:portal', kind: 'website', name: 'portal', site: 'portal', since: '2026-01-01T00:00:00Z', missing: [], offers: [{ id: 'web:portal', name: 'portal' }] },
    ]);
    if (p === '/logins/sites') return json({
      portal: { url: 'https://portal.example.com/', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'portal' },
    });
    if (p === '/connections') return json([]);
    if (p === '/grants') return json([]);
    if (p === '/logins/web/portal' && r.request().method() === 'POST') {
      capturedPosts.push({ path: p, body: JSON.parse(r.request().postData() ?? '{}') });
      return r.fulfill({ status: 409, contentType: 'text/plain', body: 'already exists' });
    }
    return json({});
  });

  await page.goto(`${origin}/#/i1`);
  await page.click('[data-act="settings"]');
  await page.waitForSelector('input.tick[value="web:arch-kept"]');

  // Existing archived tick is badged 'archived', checked, and ENABLED so saving unrelated change retains it.
  const archBox = page.locator('input.tick[value="web:arch-kept"]');
  assert.equal(await archBox.isChecked(), true);
  assert.equal(await archBox.isDisabled(), false);
  const disBox = page.locator('input.tick[value="web:dis-new"]');
  assert.equal(await disBox.isChecked(), false);
  assert.equal(await disBox.isDisabled(), true, 'unselected disallowed credential is disabled');
  const settingsText = await page.locator('#pv').innerText();
  assert.match(settingsText, /archived/i);
  assert.match(settingsText, /disallowed/i);

  // Uncheck autonomous and save -> retains web:arch-kept!
  await page.uncheck('#autonomous');
  await page.click('[data-act="series-credentials"]');
  await page.waitForTimeout(100);
  const credPut = capturedPosts.find(c => c.path === '/api/series/s1/credentials');
  assert.deepEqual(credPut?.body.logins, ['web:arch-kept']);
  assert.equal(credPut?.body.autonomous, false);

  // Open Logins page -> Add another account sends createOnly: true
  await page.click('#pv [data-act="logins"]');
  await page.waitForSelector('details[data-shown="web:portal"] > summary');
  await page.click('details[data-shown="web:portal"] > summary');
  await page.click('details[data-shown="site-acct:portal"] > summary');
  await page.fill('#acct-portal', 'portal');
  await page.click('details[data-shown="site-acct:portal"] button[data-act="web-signin"]');
  await page.waitForTimeout(100);
  const addPost = capturedPosts.find(c => c.path === '/logins/web/portal');
  assert.equal(addPost?.body.handle, 'portal');
  assert.equal(addPost?.body.createOnly, true);
});

test('R2 fixes: colliding-handle restore + sitesForPerson non-shadowing, unused() site-B preservation, legacyHeader="" fail-closed, partitioned/hardExcept writeback, expired-cookie skip, disallow set-equality, service hostname validation', async () => {
  // 1. S3 R2-02: sitesForPerson does NOT hide canonical catalog site when aliased login shares its handle,
  //    and startSignIn allows restoring a colliding handle backed by a matching live grant after sign-out!
  await addCatalogSite(admin, 'pmx', { url: 'https://pmx.example.com/' });
  await addCatalogSite(admin, 'pmx-alt', { url: 'https://pmx-alt.example.com/' });
  saveLogin(aliceEmail, {
    id: 'web:pmx', kind: 'website', name: 'pmx', site: 'pmx-alt',
    since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:pmx', name: 'pmx' }],
  }, JSON.stringify({ cookies: [{ domain: 'pmx-alt.example.com', name: 'sid', value: 'v1' }], origins: [] }));
  const pmxGrant = await ask(alice, 'pmx', 'w', 'Migrated PMX alt series');
  decide(owner, pmxGrant.id, true, 'ok');
  assert.equal(grants()[pmxGrant.id].catalogSite, 'pmx-alt');

  const personSites = sitesForPerson(aliceEmail, alice);
  assert.equal(personSites.pmx?.catalogSite, 'pmx', 'canonical catalog site pmx is NOT hidden');
  assert.equal(personSites.pmx?.url, 'https://pmx.example.com/');
  assert.equal(personSites['pmx-alt:pmx']?.catalogSite, 'pmx-alt', 'aliased login web:pmx is exposed separately');
  assert.equal(personSites['pmx-alt:pmx']?.handle, 'pmx');

  // After sign-out, Alice CAN restore handle 'pmx' on 'pmx-alt' because her live grant pins catalogSite === 'pmx-alt'!
  signOut(aliceEmail, 'web:pmx');
  backState = { cookies: [{ domain: 'pmx-alt.example.com', name: 'sid', value: 'restored' }], origins: [] };
  closeLog = [{ method: 'GET', url: 'https://pmx-alt.example.com/', status: 200, live: true }];
  const restoredId = await startSignIn(aliceEmail, 'pmx-alt', '', alice, undefined, { handle: 'pmx' });
  await endSignIn(aliceEmail, restoredId, true);
  assert.equal(logins(aliceEmail).find(l => l.id === 'web:pmx')?.site, 'pmx-alt');

  // Meanwhile, a user WITHOUT a live grant for ('pmx', 'pmx-alt') is still rejected with 409!
  await assert.rejects(
    startSignIn(ownerEmail, 'pmx-alt', '', owner, undefined, { handle: 'pmx' }),
    { status: 409 },
  );

  // 2. S2 P1#2 / S3 R2-03: Revoking Site A's grant MUST NOT delete Site B's replacement login!
  await addCatalogSite(admin, 'site-a', { url: 'https://a.example.com/' });
  await addCatalogSite(admin, 'site-b', { url: 'https://b.example.com/' });
  saveLogin(aliceEmail, {
    id: 'web:rebound', kind: 'website', name: 'rebound', site: 'site-a',
    since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:rebound', name: 'rebound' }],
  }, JSON.stringify({ cookies: [{ domain: 'a.example.com', name: 'sid', value: 'a' }], origins: [] }));
  const gA = await ask(alice, 'rebound', 'w', 'Site A');
  decide(owner, gA.id, true, 'ok');
  signOut(aliceEmail, 'web:rebound');
  saveLogin(aliceEmail, {
    id: 'web:rebound', kind: 'website', name: 'rebound', site: 'site-b',
    since: '2026-01-02T00:00:00Z', offers: [{ id: 'web:rebound', name: 'rebound' }],
  }, JSON.stringify({ cookies: [{ domain: 'b.example.com', name: 'sid', value: 'b' }], origins: [] }));
  // Site B has NO grant yet; revoking Site A's old grant must leave Site B's login intact!
  revoke(owner, gA.id);
  assert.equal(logins(aliceEmail).find(l => l.id === 'web:rebound')?.site, 'site-b', 'revoking Site A grant must NOT delete Site B login');

  // 3. S2 P1#8 / S3 R2-12: legacyHeader: '' fails closed even for JSON-shaped legacy plaintext!
  await addCatalogSite(admin, 'hdrsite', { url: 'https://hdr.example.com/', header: 'x-bot-token' });
  saveLogin(aliceEmail, {
    id: 'web:hdrsite', kind: 'website', name: 'hdrsite', site: 'hdrsite', legacyHeader: '',
    since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:hdrsite', name: 'hdrsite' }],
  }, JSON.stringify({ cookies: [{ domain: 'hdr.example.com', name: 'sid', value: '1' }], origins: [] }));
  seal(aliceEmail, 'web:hdrsite.header', JSON.stringify({ header: 'x-bot-token', value: 'smuggled' }));
  await assert.rejects(startSignIn(aliceEmail, 'hdrsite', ''), /needs your x-bot-token/, 'legacyHeader="" must fail closed even on JSON-shaped legacy seal');

  // 4. S2 P1#5/6/7 & S1 R2-09/16: Partitioned cookies & hardExcept-withheld state preserved; expired cookie skipped; empty fresh keepalive marks expired!
  await addCatalogSite(admin, 'part', { url: 'https://portal.example.com/', hosts: ['sso.example.com', 'svc.rf.internal'] });
  await setConnection('svc', { type: 'service', url: 'http://127.0.0.1:9999', paths: 'api/' }, adminEmail);
  const nowSec = Math.floor(kaTime / 1000);
  const partSeal = {
    cookies: [
      { domain: 'portal.example.com', name: 'sid', value: 'p1', path: '/', expires: nowSec + 7200 },
      { domain: 'sso.example.com', name: 'tok', value: 'part-1', path: '/', partitionKey: { topLevelSite: 'https://a.example.com', hasCrossSiteAncestor: false } },
      { domain: 'sso.example.com', name: 'tok', value: 'part-2', path: '/', partitionKey: { topLevelSite: 'https://b.example.com', hasCrossSiteAncestor: true } },
      { domain: 'svc.rf.internal', name: 'svc', value: 'keep-svc', path: '/' },
    ],
    origins: [],
  };
  saveLogin(aliceEmail, {
    id: 'web:part', kind: 'website', name: 'part', site: 'part',
    since: '2026-01-01T00:00:00Z', keepalive: new Date(kaTime + 86_400_000).toISOString(),
    offers: [{ id: 'web:part', name: 'part' }],
  }, JSON.stringify(partSeal));
  writeJson('grants.json', { ...grants(), gPart: { workspace: 'w', person: aliceEmail, site: 'part', catalogSite: 'part', reason: 'r', at: '', state: 'approved' } });

  // Disallow sso while svc.rf.internal is hardExcept -> BOTH partitioned sso cookies AND svc.rf.internal survive writeback!
  setDisallowed(['sso.example.com']);
  backState = { cookies: [{ domain: 'portal.example.com', name: 'sid', value: 'p2', path: '/', expires: nowSec + 7200 }], origins: [] };
  const instPart = runningInst('part-run', ['web:part']);
  const brPart = new Browsers(instPart, 1);
  await brPart.browser('part');
  await brPart.close();
  const afterPart = JSON.parse(secret(aliceEmail, 'web:part'));
  assert.deepEqual(
    afterPart.cookies.map((c: any) => `${c.domain}:${c.value}`).sort(),
    ['portal.example.com:p2', 'sso.example.com:part-1', 'sso.example.com:part-2', 'svc.rf.internal:keep-svc'],
    'both distinct partitioned cookies AND hardExcept-withheld cookie survive writeback',
  );

  // S2 P1#7: Keepalive receives portal cookie while sso is withheld; portal returns empty state -> MUST mark expired (not masked by withheld sso)!
  backState = { cookies: [], origins: [] };
  pageResponse = { url: 'https://portal.example.com/app', password: false };
  await keepAlive(new Date(kaTime));
  assert.equal(logins(aliceEmail).find(l => l.id === 'web:part')?.expired, true, 'empty fresh browser state marks login expired despite withheld cookies');

  // S1 R2-09: Expired start-host cookie + live withheld secondary cookie -> keepalive SKIPS without expiring!
  saveLogin(aliceEmail, {
    id: 'web:part', kind: 'website', name: 'part', site: 'part',
    since: '2026-01-02T00:00:00Z', keepalive: new Date(kaTime + 2 * 86_400_000).toISOString(),
    offers: [{ id: 'web:part', name: 'part' }],
  }, JSON.stringify({
    cookies: [
      { domain: 'portal.example.com', name: 'old', value: 'dead', path: '/', expires: nowSec - 10 },
      { domain: 'sso.example.com', name: 'live', value: 'alive', path: '/', expires: nowSec + 7200 },
    ],
    origins: [],
  }));
  const postsBeforeExpSkip = posts.length;
  await keepAlive(new Date(kaTime + 3600_000));
  assert.equal(posts.length, postsBeforeExpSkip, 'keepAlive skips when only remaining unwithheld cookie is expired');
  assert.equal(Boolean(logins(aliceEmail).find(l => l.id === 'web:part')?.expired), false, 'login not falsely marked expired on expired-cookie skip');
  removeConnection('svc');
  setDisallowed([]);

  // 5. S1 R2-12/13/14 & S2 P1#11 & S3 R2-18: Order-insensitive disallow no-op & raw array cap
  assert.deepEqual(setDisallowed(['a.example.com', 'b.example.com']), { rules: ['a.example.com', 'b.example.com'], changed: true });
  assert.deepEqual(setDisallowed(['b.example.com', 'a.example.com']), { rules: ['a.example.com', 'b.example.com'], changed: false });
  assert.deepEqual(patchDisallowed({ remove: ['a.example.com'], add: ['a.example.com'] }), { rules: ['a.example.com', 'b.example.com'], changed: false });
  const dupOverflow = Array.from({ length: 2001 }, () => 'a.example.com');
  assert.throws(() => setDisallowed(dupOverflow), { status: 400 }, 'PUT bounds raw array before deduplication');
  assert.throws(() => patchDisallowed({ add: dupOverflow }), { status: 400 }, 'PATCH bounds raw add array before deduplication');
  assert.throws(() => setDisallowed(['!portal.example.test\t']), { status: 400 }, 'forbidden whitespace rejected before normalization');
  setDisallowed([]);

  // 6. S1 R2-04: Derived service connector hostname validated before saving (rejects trailing dash like reports-)
  await assert.rejects(
    setConnection('reports-', { type: 'service', url: 'http://127.0.0.1:9999', paths: 'api/' }, adminEmail),
    { status: 400 },
    'service connector name forming invalid DNS label reports-.rf.internal is rejected',
  );
});
