import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { initSystem, rfDir, saveTree, verifyViews, writeJson } from '../src/system.ts';
import { upsertUser, type Me } from '../src/auth.ts';
import { openStore } from '../src/store.ts';
import { addInternalHost, setDisallowed } from '../src/connections.ts';
import {
  addCatalogSite,
  catalogSitesView,
  declineWebsiteRequest,
  endorseWebsiteRequest,
  getCatalogSite,
  proposeWebsiteRequest,
  visibleWebsiteRequests,
  WebsiteRequestConflictError,
  websiteRequestsView,
  withdrawWebsiteRequest,
} from '../src/browsers.ts';
import { migrateFixtureMessages, writeLegacyFixtureTree } from './owner-fixture.ts';

const adminEmail = 'admin@company.test';
const aliceEmail = 'alice@company.test';
const bobEmail = 'bob@company.test';
const disabledEmail = 'disabled@company.test';
const admin: Me = { email: adminEmail, name: 'Admin', role: 'admin', groups: [] };
const alice: Me = { email: aliceEmail, name: 'Alice', role: 'user', groups: [] };
const bob: Me = { email: bobEmail, name: 'Bob', role: 'user', groups: [] };
const disabledUser: Me = { email: disabledEmail, name: 'Disabled', role: 'user', groups: [] };

const prevPublicUrl = process.env.RF_PUBLIC_URL;
process.env.RF_PUBLIC_URL = 'https://rf.company.test';
after(() => {
  if (prevPublicUrl === undefined) delete process.env.RF_PUBLIC_URL;
  else process.env.RF_PUBLIC_URL = prevPublicUrl;
});

let root = '';
beforeEach(t => {
  root = mkdtempSync(join(tmpdir(), 'rf-web-ux-'));
  initSystem(root);
  openStore(root);
  writeJson('connections.json', { graph: { type: 'graph' } });
  writeJson('internal.json', {});
  writeJson('disallow.json', []);
  writeJson('capabilities.json', {});
  upsertUser(adminEmail, { name: 'Admin', role: 'admin' });
  upsertUser(aliceEmail, { name: 'Alice', role: 'user' });
  upsertUser(bobEmail, { name: 'Bob', role: 'user' });
  upsertUser(disabledEmail, { name: 'Disabled', role: 'user', disabled: true });
  saveTree({ workspaces: { w: { name: 'Finance', owners: [aliceEmail], members: [bobEmail] } }, series: {} });
  t.after(() => rmSync(root, { recursive: true, force: true }));
});

test('proposeWebsiteRequest validates URLs, ceiling, internal hosts, slugs, dedup, and per-user pending cap', async () => {
  // Valid proposal with explicit slug
  const req1 = await proposeWebsiteRequest(alice, {
    url: 'https://billing.example.com/app/',
    slug: 'billing-app',
    description: 'Download monthly invoices',
  });
  assert.equal(req1.by, aliceEmail);
  assert.equal(req1.slug, 'billing-app');
  assert.equal(req1.url, 'https://billing.example.com/app/');
  assert.equal(req1.description, 'Download monthly invoices');
  assert.equal(req1.state, 'pending');

  // Auto-derived slug strips www. and never derives "print"
  const reqAuto = await proposeWebsiteRequest(alice, { url: 'https://www.expenses.example.com/' });
  assert.equal(reqAuto.slug, 'expenses');
  const reqPrintHost = await proposeWebsiteRequest(alice, { url: 'https://print.example.com/' });
  assert.notEqual(reqPrintHost.slug, 'print');
  assert.match(reqPrintHost.slug, /^[a-z0-9][a-z0-9-]*$/);

  // Rejects disabled user
  await assert.rejects(
    proposeWebsiteRequest(disabledUser, { url: 'https://other.example.com/' }),
    { status: 403 },
  );

  // Rejects http://, malformed URLs, trailing dot, credentials, tokens, path traversal, logout URLs
  for (const badUrl of [
    'http://portal.example.com/',
    'not-a-url',
    'https://portal.example.com./',
    'https://user:pass@portal.example.com/',
    'https://portal.example.com/?access_token=secret123',
    'https://portal.example.com/#token=secret123',
    'https://portal.example.com/a/../b',
    'https://portal.example.com/logout',
    'https://portal.example.com/signout',
  ]) {
    await assert.rejects(
      proposeWebsiteRequest(alice, { url: badUrl }),
      { status: 400 },
      `must reject unsafe URL: ${badUrl}`,
    );
  }

  // Rejects invalid slugs
  for (const badSlug of ['UPPER', '-leading', 'has space', 'print', 'a'.repeat(121)]) {
    await assert.rejects(
      proposeWebsiteRequest(alice, { url: 'https://valid.example.com/', slug: badSlug }),
      { status: 400 },
      `must reject invalid slug: ${badSlug}`,
    );
  }

  // Rejects RollForward's own host via RF_PUBLIC_URL, request Host header, and X-Forwarded-Host header
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://rf.company.test/' }),
    (err: any) => err?.status === 400 && /RollForward's own host/i.test(err?.message ?? ''),
  );
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://orbit.neotangent.com/app/' }, undefined, { requestHost: 'orbit.neotangent.com:443' }),
    (err: any) => err?.status === 400 && /orbit\.neotangent\.com is RollForward's own host/i.test(err?.message ?? ''),
  );
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://orbit.neotangent.com/' }, undefined, { forwardedHost: 'orbit.neotangent.com, proxy.internal' }),
    (err: any) => err?.status === 400 && /orbit\.neotangent\.com is RollForward's own host/i.test(err?.message ?? ''),
  );
  await assert.rejects(
    addCatalogSite(admin, 'self-site', { url: 'https://orbit.neotangent.com/' }, undefined, { requestHost: 'orbit.neotangent.com' }),
    (err: any) => err?.status === 400 && /RollForward's own host/i.test(err?.message ?? ''),
  );
  await assert.rejects(proposeWebsiteRequest(alice, { url: 'https://graph.microsoft.com/' }), { status: 400 });

  // Rejects internal IPs/hosts unless admin-permitted via letIn()
  for (const internalUrl of ['https://127.0.0.1/', 'https://10.0.0.5/', 'https://169.254.169.254/latest/']) {
    await assert.rejects(
      proposeWebsiteRequest(alice, { url: internalUrl }),
      { status: 400 },
      `must reject unpermitted internal URL: ${internalUrl}`,
    );
  }
  await addInternalHost('10.0.0.5', adminEmail);
  const allowedInternal = await proposeWebsiteRequest(alice, { url: 'https://10.0.0.5/', slug: 'intra-erp' });
  assert.equal(allowedInternal.slug, 'intra-erp');

  // Rejects domains blocked by disallowedView() ceiling immediately with 403
  setDisallowed(['*.blocked.test', 'denied.example.com']);
  await assert.rejects(proposeWebsiteRequest(alice, { url: 'https://app.blocked.test/' }), { status: 403 });
  await assert.rejects(proposeWebsiteRequest(alice, { url: 'https://denied.example.com/' }), { status: 403 });
  setDisallowed([]);

  // Dedup identical pending request for same user (URL or slug)
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://billing.example.com/app', slug: 'billing-other' }),
    { status: 409 },
    'normalized trailing slash matches identical pending request',
  );
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://distinct.example.com/', slug: 'billing-app' }),
    { status: 409 },
    'duplicate pending slug rejected for same user',
  );

  // Same-origin front-door dedup against active catalog
  await addCatalogSite(admin, 'erp', { url: 'https://erp.example.com/portal/', description: 'Main ERP' });
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://erp.example.com/portal', slug: 'my-erp' }),
    (err: unknown) => {
      assert.ok(err instanceof WebsiteRequestConflictError);
      assert.equal(err.status, 409);
      assert.equal(err.exactMatch, true);
      assert.match(err.message, /\berp\b/);
      assert.deepEqual(err.existing, [{ slug: 'erp', url: 'https://erp.example.com/portal/', description: 'Main ERP' }]);
      return true;
    },
  );
  // Exact (origin, pathname) STILL rejected even if allowSameOrigin: true
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://erp.example.com/portal/', slug: 'my-erp', allowSameOrigin: true }),
    { status: 409 },
  );
  // Different pathname on same origin returns structured 409 unless allowSameOrigin: true
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://erp.example.com/login2.jsf', slug: 'erp-nosso' }),
    (err: unknown) => {
      assert.ok(err instanceof WebsiteRequestConflictError);
      assert.equal(err.status, 409);
      assert.equal(err.exactMatch, false);
      assert.deepEqual(err.existing, [{ slug: 'erp', url: 'https://erp.example.com/portal/', description: 'Main ERP' }]);
      return true;
    },
  );
  // Distinct pathname with allowSameOrigin: true still rejects colliding catalog slug
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://erp.example.com/login2.jsf', slug: 'erp', allowSameOrigin: true }),
    { status: 409 },
  );
  // Distinct pathname with allowSameOrigin: true and distinct slug succeeds
  const reqAlt = await proposeWebsiteRequest(alice, {
    url: 'https://erp.example.com/login2.jsf',
    slug: 'erp-nosso',
    description: 'Non-SSO ERP entry',
    allowSameOrigin: true,
  });
  assert.equal(reqAlt.slug, 'erp-nosso');

  // Cap open pending requests per user at 10 (Alice currently has 5)
  for (let i = 1; i <= 5; i++) {
    await proposeWebsiteRequest(alice, { url: `https://cap${i}.example.com/`, slug: `cap-${i}` });
  }
  await assert.rejects(
    proposeWebsiteRequest(alice, { url: 'https://cap-over.example.com/', slug: 'cap-over' }),
    { status: 429 },
  );

  // Bob's cap is independent and Bob's visibility never leaks Alice's requests
  const bobReq = await proposeWebsiteRequest(bob, { url: 'https://bob-app.example.com/', slug: 'bob-app' });
  assert.deepEqual(visibleWebsiteRequests(bob).map(r => r.id), [bobReq.id]);
  assert.ok(!visibleWebsiteRequests(alice).some(r => r.id === bobReq.id));
  assert.ok(visibleWebsiteRequests(admin).some(r => r.id === bobReq.id));
  assert.ok(visibleWebsiteRequests(admin).some(r => r.id === req1.id));
  assert.deepEqual(verifyViews(), []);
});

test('endorseWebsiteRequest, declineWebsiteRequest, and withdrawWebsiteRequest enforce authz, ceiling, atomicity, and view-cache integrity', async () => {
  const rAlice = await proposeWebsiteRequest(alice, {
    url: 'https://vendor.example.com/start',
    slug: 'vendor-raw',
    description: 'Vendor portal',
  });
  const rBob = await proposeWebsiteRequest(bob, {
    url: 'https://bobsite.example.com/',
    slug: 'bob-site',
    description: 'Bob tool',
  });

  // Non-admin 403 on endorse/decline, 404 on withdrawing another user's request
  await assert.rejects(endorseWebsiteRequest(alice, rAlice.id, {}), { status: 403 });
  assert.throws(() => declineWebsiteRequest(alice, rAlice.id, 'no'), { status: 403 });
  assert.throws(() => withdrawWebsiteRequest(bob, rAlice.id), { status: 404 });

  // Endorse rejects unsafe overrides without mutating catalog or request state
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { url: 'http://vendor.example.com/' }), { status: 400 });
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { url: 'https://vendor.example.com/logout' }), { status: 400 });
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { url: 'https://u:p@vendor.example.com/' }), { status: 400 });
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { url: 'https://127.0.0.1/' }), { status: 400 });
  setDisallowed(['vendor.example.com']);
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, {}), { status: 403 });
  setDisallowed([]);
  assert.equal(websiteRequestsView()[rAlice.id]?.state, 'pending');
  assert.equal(getCatalogSite('vendor-raw'), undefined);

  // Endorsing with a slug that already exists in catalog fails closed without corrupting either store
  await addCatalogSite(admin, 'taken-slug', { url: 'https://taken.example.com/' });
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { name: 'taken-slug' }), { status: 409 });
  assert.equal(websiteRequestsView()[rAlice.id]?.state, 'pending');
  assert.equal(getCatalogSite('taken-slug')?.url, 'https://taken.example.com/');

  // Successful admin endorse with slug rename, pack selection, writeback false, description edit
  const endorsed = await endorseWebsiteRequest(admin, rAlice.id, {
    name: 'vendor',
    description: 'Approved vendor portal',
    packs: ['entra-sso'],
    hosts: ['cdn.vendor.example.com'],
    writeback: false,
  });
  assert.equal(endorsed.site, 'vendor');
  assert.equal(endorsed.request.state, 'endorsed');
  assert.equal(endorsed.request.catalogSite, 'vendor');
  assert.equal(endorsed.request.decided_by, adminEmail);
  assert.ok(endorsed.request.decided_at);
  const site = getCatalogSite('vendor');
  assert.ok(site);
  assert.equal(site.status, 'active');
  assert.equal(site.url, 'https://vendor.example.com/start');
  assert.equal(site.description, 'Approved vendor portal');
  assert.deepEqual(site.packs, ['entra-sso']);
  assert.deepEqual(site.hosts, ['cdn.vendor.example.com']);
  assert.equal(site.writeback, false);

  // Double-endorse and decline-after-endorse fail closed cleanly
  await assert.rejects(endorseWebsiteRequest(admin, rAlice.id, { name: 'vendor-2' }), { status: 409 });
  assert.equal(getCatalogSite('vendor-2'), undefined);
  assert.throws(() => declineWebsiteRequest(admin, rAlice.id, 'late'), { status: 409 });

  // Admin cannot dismiss Alice's decided notice; Alice sees it within 14d (and not after 15d)
  assert.throws(() => withdrawWebsiteRequest(admin, rAlice.id), { status: 403 });
  assert.equal(visibleWebsiteRequests(alice).find(r => r.id === rAlice.id)?.state, 'endorsed');
  assert.equal(visibleWebsiteRequests(bob).find(r => r.id === rAlice.id), undefined, 'Bob never sees Alice endorsed request');
  assert.equal(visibleWebsiteRequests(admin).find(r => r.id === rAlice.id), undefined, 'admin only sees own recent decided requests');
  const fifteenDaysLater = Date.now() + 15 * 86_400_000;
  assert.equal(visibleWebsiteRequests(alice, fifteenDaysLater).find(r => r.id === rAlice.id), undefined);

  // Admin declines Bob's request with note -> Bob sees declined, then dismisses it
  const declined = declineWebsiteRequest(admin, rBob.id, 'Use existing ERP instead');
  assert.equal(declined.state, 'declined');
  assert.equal(declined.note, 'Use existing ERP instead');
  assert.equal(visibleWebsiteRequests(bob).find(r => r.id === rBob.id)?.note, 'Use existing ERP instead');
  await assert.rejects(endorseWebsiteRequest(admin, rBob.id, {}), { status: 409 });
  withdrawWebsiteRequest(bob, rBob.id);
  assert.equal(websiteRequestsView()[rBob.id], undefined);

  // Requester withdraws own pending request
  const rWith = await proposeWebsiteRequest(alice, { url: 'https://temp.example.com/', slug: 'temp-site' });
  withdrawWebsiteRequest(alice, rWith.id);
  assert.equal(websiteRequestsView()[rWith.id], undefined);
  assert.deepEqual(catalogSitesView()['temp-site'], undefined);
  assert.deepEqual(verifyViews(), []);
});

test('HTTP server routes, authz, privacy isolation, /cache/verify, and rf CLI website request workflow', { timeout: 30000 }, async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-web-srv-'));
  const dataRoot = join(tmp, 'data');
  const cliHome = join(tmp, 'home');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const rf = (name: string) => join(dataRoot, '.rf', name);
  for (const dir of [rf(''), join(dataRoot, 'agents'), join(cliHome, '.config')]) mkdirSync(dir, { recursive: true });
  const at = '2026-01-01T00:00:00.000Z';
  writeLegacyFixtureTree(dataRoot, { workspaces: { w: { name: 'Ops', owners: [aliceEmail], members: [bobEmail] } }, series: {} });
  writeFileSync(rf('connections.json'), JSON.stringify({}));
  writeFileSync(rf('users.json'), JSON.stringify({
    [adminEmail]: { name: 'Admin', role: 'admin', created: at, epoch: 1 },
    [aliceEmail]: { name: 'Alice', role: 'user', created: at, epoch: 1 },
    [bobEmail]: { name: 'Bob', role: 'user', created: at, epoch: 1 },
    [disabledEmail]: { name: 'Disabled', role: 'user', disabled: true, created: at, epoch: 1 },
  }));
  const tokAdmin = 'rft_admin_token_test';
  const tokAlice = 'rft_alice_token_test';
  const tokBob = 'rft_bob_token_test';
  const tokDisabled = 'rft_disabled_token_test';
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  writeFileSync(rf('tokens.json'), JSON.stringify({
    [sha(tokAdmin)]: { id: 't1', email: adminEmail, name: 'admin', created: at, expires: '2099-01-01T00:00:00Z', epoch: 1 },
    [sha(tokAlice)]: { id: 't2', email: aliceEmail, name: 'alice', created: at, expires: '2099-01-01T00:00:00Z', epoch: 1 },
    [sha(tokBob)]: { id: 't3', email: bobEmail, name: 'bob', created: at, expires: '2099-01-01T00:00:00Z', epoch: 1 },
    [sha(tokDisabled)]: { id: 't4', email: disabledEmail, name: 'disabled', created: at, expires: '2099-01-01T00:00:00Z', epoch: 1 },
  }));
  migrateFixtureMessages(dataRoot);

  const trap = createServer((_req, res) => { res.writeHead(404).end('{}'); });
  await new Promise<void>(ok => trap.listen(0, '127.0.0.1', ok));
  t.after(() => trap.close());
  const trapUrl = `http://127.0.0.1:${(trap.address() as { port: number }).port}`;

  const app = spawn(process.execPath, ['src/server.ts', dataRoot, '0'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOME: tmp,
      RF_SCRATCH: join(tmp, 'scratch'),
      RF_HOST: '127.0.0.1',
      RF_OIDC_ISSUER: trapUrl,
      RF_OIDC_CLIENT_ID: 'local',
      RF_PUBLIC_URL: 'http://127.0.0.1:0',
      RF_MIN_FREE_GB: '0',
      RF_SANDBOX_SCOPE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (app.exitCode === null) { app.kill('SIGTERM'); await once(app, 'exit'); } });
  let info = '', errors = '';
  app.stderr.on('data', b => { errors += b; });
  const base = await new Promise<string>((done, fail) => {
    app.once('exit', n => fail(new Error(`server exited ${n}: ${errors}`)));
    app.stdout.on('data', b => {
      info += b;
      const m = /^rollforward on (http:\/\/127\.0\.0\.1:\d+),/m.exec(info);
      if (m) done(m[1]);
    });
  });

  const req = (path: string, tok?: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method,
    headers: {
      ...(tok ? { authorization: `Bearer ${tok}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const verifyCache = async () => {
    const r = await req('/cache/verify', tokAdmin, 'POST');
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.deepEqual(data, { agrees: true, differs: [] });
  };

  // Unauthenticated (401) and disabled user (401)
  assert.equal((await req('/website-requests')).status, 401);
  assert.equal((await req('/website-requests', undefined, 'POST', { url: 'https://a.example.com/' })).status, 401);
  assert.equal((await req('/website-requests', tokDisabled)).status, 401);

  // Alice proposes a website
  const r1Res = await req('/website-requests', tokAlice, 'POST', {
    url: 'https://claims.example.com/start',
    slug: 'claims',
    description: 'Insurance claims portal',
  });
  assert.equal(r1Res.status, 200);
  const r1 = await r1Res.json();
  assert.equal(r1.slug, 'claims');
  assert.equal(r1.state, 'pending');
  await verifyCache();

  // Privacy isolation: Bob sees zero of Alice's requests via /me or /website-requests
  const bobMe = await (await req('/me', tokBob)).json();
  assert.deepEqual(bobMe.websiteRequests, []);
  assert.deepEqual(await (await req('/website-requests', tokBob)).json(), []);
  assert.equal((await req(`/website-requests/${r1.id}`, tokBob, 'DELETE')).status, 404);
  assert.equal((await req(`/website-requests/${r1.id}/endorse`, tokBob, 'POST', {})).status, 403);
  assert.equal((await req(`/website-requests/${r1.id}/decline`, tokBob, 'POST', { note: 'nope' })).status, 403);

  // Admin sees Alice's pending request in GET /me and GET /website-requests
  const adminMe = await (await req('/me', tokAdmin)).json();
  assert.equal(adminMe.websiteRequests.length, 1);
  assert.equal(adminMe.websiteRequests[0].id, r1.id);
  assert.ok(adminMe.hostPacks.includes('entra-sso'));

  // Admin endorses with pack selection and canonical slug override
  const endRes = await req(`/website-requests/${r1.id}/endorse`, tokAdmin, 'POST', {
    name: 'claims-prod',
    packs: ['entra-sso'],
    description: 'Production claims portal',
  });
  assert.equal(endRes.status, 200);
  const endData = await endRes.json();
  assert.equal(endData.site, 'claims-prod');
  assert.equal(endData.request.state, 'endorsed');
  await verifyCache();

  // Alice sees endorsed request in /me and active site in /logins/sites
  const aliceMe = await (await req('/me', tokAlice)).json();
  assert.equal(aliceMe.websiteRequests.find((x: any) => x.id === r1.id)?.catalogSite, 'claims-prod');
  const aliceSites = await (await req('/logins/sites', tokAlice)).json();
  assert.equal(aliceSites['claims-prod']?.url, 'https://claims.example.com/start');

  // Same-origin dedup over HTTP: exact path 409, distinct path 409 structured, allowSameOrigin 200
  const dupExact = await req('/website-requests', tokBob, 'POST', { url: 'https://claims.example.com/start/' });
  assert.equal(dupExact.status, 409);
  const dupExactBody = await dupExact.json();
  assert.equal(dupExactBody.exactMatch, true);
  assert.equal(dupExactBody.existing[0].slug, 'claims-prod');

  const dupOrigin = await req('/website-requests', tokBob, 'POST', { url: 'https://claims.example.com/alt-login' });
  assert.equal(dupOrigin.status, 409);
  const dupOriginBody = await dupOrigin.json();
  assert.equal(dupOriginBody.exactMatch, false);
  assert.equal(dupOriginBody.existing[0].slug, 'claims-prod');

  const allowAlt = await req('/website-requests', tokBob, 'POST', {
    url: 'https://claims.example.com/alt-login',
    slug: 'claims-alt',
    allowSameOrigin: true,
    description: 'Non-SSO alternate app',
  });
  assert.equal(allowAlt.status, 200);
  const rAlt = await allowAlt.json();

  // Admin declines rAlt -> Bob sees declined -> Bob dismisses
  const decRes = await req(`/website-requests/${rAlt.id}/decline`, tokAdmin, 'POST', { note: 'Use claims-prod' });
  assert.equal(decRes.status, 200);
  await verifyCache();
  assert.equal((await (await req('/me', tokBob)).json()).websiteRequests[0]?.note, 'Use claims-prod');
  assert.equal((await req(`/website-requests/${rAlt.id}`, tokBob, 'DELETE')).status, 200);
  await verifyCache();

  // CLI smoke test using built cli/rf.mjs
  const runCli = (tok: string, cliArgs: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
    writeFileSync(join(cliHome, '.config', 'rollforward.json'), JSON.stringify({ url: base, token: tok }));
    const child = spawn(process.execPath, [join(import.meta.dirname, '../cli/rf.mjs'), ...cliArgs], {
      env: { ...process.env, HOME: cliHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });

  const cliReq = await runCli(tokAlice, ['site', 'request', 'https://cli-portal.example.com/', '--name', 'cli-portal', '--description', 'CLI proposed', '--json']);
  assert.equal(cliReq.code, 0, cliReq.stderr);
  const cliCreated = JSON.parse(cliReq.stdout);
  assert.equal(cliCreated.slug, 'cli-portal');

  const cliList = await runCli(tokAdmin, ['site', 'requests']);
  assert.equal(cliList.code, 0, cliList.stderr);
  assert.match(cliList.stdout, /cli-portal/);

  const cliEndorse = await runCli(tokAdmin, ['site', 'endorse', cliCreated.id, '--packs', 'entra-sso']);
  assert.equal(cliEndorse.code, 0, cliEndorse.stderr);
  assert.match(cliEndorse.stdout, /endorsed .* as cli-portal/);
  await verifyCache();

  const cliReq2 = await runCli(tokBob, ['site', 'request', 'https://decline-cli.example.com/', '--json']);
  assert.equal(cliReq2.code, 0, cliReq2.stderr);
  const cliCreated2 = JSON.parse(cliReq2.stdout);
  const cliDecline = await runCli(tokAdmin, ['site', 'decline', cliCreated2.id, 'Not needed']);
  assert.equal(cliDecline.code, 0, cliDecline.stderr);
  assert.match(cliDecline.stdout, /Not needed/);
  await verifyCache();
});

test('Web UI: 3-layer Websites partition, live filter focus, propose modal dedup, admin endorsement, aliased website-setup, refresh() patch, and XSS escaping', { timeout: 30000 }, async t => {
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

  const xss = '<img src=x onerror="window.__xss=1">';
  const userEmail = 'alice@demo.test';
  const state: {
    role: 'user' | 'admin';
    sites: Record<string, any>;
    logins: any[];
    grants: any[];
    websiteRequests: any[];
    posts: { method: string; path: string; body: any }[];
  } = {
    role: 'user',
    sites: {
      'e1:e1-prod': { url: 'https://e1.example.com/', description: 'ERP Prod', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'e1', handle: 'e1-prod' },
      e1: { url: 'https://e1.example.com/', description: 'Canonical ERP', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'e1' },
      d365: { url: 'https://d365.example.com/', description: 'Dynamics 365', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'd365' },
      billing: { url: 'https://billing.example.com/portal', description: `Invoice hub ${xss}`, hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'billing' },
      shipping: { url: 'https://ship.example.com/', description: 'Carrier tracking', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'shipping' },
      endorsedapp: { url: 'https://endorsed.example.com/', description: 'Freshly endorsed', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'endorsedapp' },
    },
    logins: [
      { id: 'web:e1-prod', kind: 'website', name: 'e1-prod', site: 'e1', since: '2026-01-01T00:00:00Z', missing: [], offers: [{ id: 'web:e1-prod', name: 'e1-prod' }] },
      { id: 'web:d365', kind: 'website', name: 'd365', site: 'd365', since: '2026-01-01T00:00:00Z', missing: [], offers: [{ id: 'web:d365', name: 'd365' }] },
    ],
    grants: [],
    websiteRequests: [
      { id: 'req-pend', by: userEmail, at: '2026-01-02T00:00:00Z', slug: 'pending-site', url: 'https://pend.example.com/', description: `Pending ${xss}`, state: 'pending' },
      { id: 'req-dec', by: userEmail, at: '2026-01-01T00:00:00Z', slug: 'declined-site', url: 'https://dec.example.com/', description: 'Old', state: 'declined', note: `No ${xss}`, decided_by: 'admin@demo.test', decided_at: '2026-01-02T00:00:00Z' },
      { id: 'req-end', by: userEmail, at: '2026-01-01T00:00:00Z', slug: 'endorsedapp', url: 'https://endorsed.example.com/', description: 'Freshly endorsed', state: 'endorsed', catalogSite: 'endorsedapp', decided_by: 'admin@demo.test', decided_at: '2026-01-02T00:00:00Z' },
    ],
    posts: [],
  };

  const page = await browser.newPage();
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    const p = u.pathname;
    const json = (d: unknown, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(d) });
    if (p === '/' || p.startsWith('/css/')) return r.continue();
    if (p === '/api/events') return r.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ready\n\n' });
    if (p === '/me') return json({
      email: userEmail, name: `Alice ${xss}`, role: state.role, groups: [],
      names: { [userEmail]: `Alice ${xss}`, 'bob@demo.test': `Bob ${xss}` },
      browsers: true, brand: { text: null, logo: false }, can: [],
      websiteRequests: state.websiteRequests,
      hostPacks: ['entra-sso', 'office-cdn', 'google-fonts', 'oracle-sso'],
    });
    if (p === '/api') return json([{
      id: 'w1', name: 'Finance', archived: false, manage: true, mine: true, owners: [userEmail], members: [],
      reads: [], readers: [], moved: [], agents: '', grants: state.grants,
      series: [{
        id: 's1', name: 'Monthly', single: true, archived: false, owner: userEmail, epoch: 1, since: '2026-01-01T00:00:00Z', fired: null, notes: 0,
        consent: { by: userEmail, at: '2026-01-01T00:00:00Z', workspace: 'w1', logins: [], autonomous: false },
        requests: [], wakes: [],
        instances: [{ id: 'i1', label: 'Jan', status: 'open', running: false, owner: userEmail, asks: [], wakes: [], refused: [], unread: false, active: '2026-01-01T00:00:00Z' }],
      }],
    }]);
    if (p === '/api/instances/i1') return json({
      doc: { rev: 1, status: 'open', items: [] }, log: [], standing: {}, waiting: [],
      owner: { by: userEmail, logins: [], ticked: [], epoch: 1, workspace: 'w1', consent: { by: userEmail, at: '2026-01-01T00:00:00Z', workspace: 'w1', logins: [], autonomous: false } },
      starts: true, run: null, queued: null, held: [], sums: {},
    });
    if (p === '/logins') return json(state.logins);
    if (p === '/logins/sites') return json(state.sites);
    if (p === '/connections') return json([]);
    if (p === '/grants') return json(state.grants);
    if (p.startsWith('/website-requests')) {
      const body = r.request().postData() ? JSON.parse(r.request().postData()!) : undefined;
      state.posts.push({ method: r.request().method(), path: p, body });
      if (r.request().method() === 'POST' && p === '/website-requests') {
        const created = { id: 'req-new', by: userEmail, at: '2026-01-03T00:00:00Z', slug: body.slug || 'new-site', url: body.url, description: body.description ?? '', state: 'pending' };
        state.websiteRequests = [created, ...state.websiteRequests];
        return json(created);
      }
      if (r.request().method() === 'DELETE') {
        const id = p.split('/')[2];
        state.websiteRequests = state.websiteRequests.filter(x => x.id !== id);
        return json({ id });
      }
      if (r.request().method() === 'POST' && p.endsWith('/endorse')) {
        const id = p.split('/')[2];
        state.websiteRequests = state.websiteRequests.map(x => x.id === id ? { ...x, state: 'endorsed', catalogSite: body.name || x.slug } : x);
        return json({ site: body.name || 'endorsed', request: state.websiteRequests.find(x => x.id === id) });
      }
      if (r.request().method() === 'POST' && p.endsWith('/decline')) {
        const id = p.split('/')[2];
        state.websiteRequests = state.websiteRequests.map(x => x.id === id ? { ...x, state: 'declined', note: body.note ?? '' } : x);
        return json(state.websiteRequests.find(x => x.id === id));
      }
    }
    return json({});
  });

  await page.goto(`${origin}/#/i1`);
  await page.waitForSelector('#sidefoot [data-act=logins]');

  // Non-admin does NOT see Waiting on you for pending website requests
  assert.equal(await page.locator('#tree [data-act=waiting]').count(), 0);

  // Open Logins -> check Layer 1 (Your websites) vs Layer 2 (Sign in to another website...)
  await page.click('#sidefoot [data-act=logins]');
  await page.waitForSelector('#web-mine-list');
  const mineKeys = await page.locator('#web-mine-list > details.website').evaluateAll(els => els.map(e => e.getAttribute('data-shown')));
  assert.deepEqual(mineKeys, ['web:e1:e1-prod', 'web:d365', 'web:endorsedapp'], 'aliased handle, signed-in site, and endorsed site appear in Your websites');
  const moreDetails = page.locator('details.website-more');
  assert.equal(await moreDetails.getAttribute('open'), null, 'picker stays collapsed when Your websites is non-empty');
  assert.match(await moreDetails.locator('> summary').innerText(), /Sign in to another website… 3 in this deployment/);

  // Pending & declined requests render in #web-requests with escaped text
  const reqText = await page.locator('#web-requests').innerText();
  assert.match(reqText, /pending-site.*Pending admin endorsement/);
  assert.match(reqText, /declined-site.*Declined/);
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'zero XSS in Logins');

  // Open Layer 2 picker -> type in #web-filter without dropping focus or caret
  await moreDetails.locator('> summary').click();
  const filterInput = page.locator('#web-filter');
  await filterInput.focus();
  await page.keyboard.type('carrier');
  await page.waitForFunction(() => document.querySelectorAll('#web-avail-list > details.website').length === 1);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'web-filter', 'filter input keeps focus while typing');
  const matchedKeys = await page.locator('#web-avail-list > details.website').evaluateAll(els => els.map(e => e.getAttribute('data-shown')));
  assert.deepEqual(matchedKeys, ['web:shipping'], 'filters by description');

  // Zero-match filter shows empty state and upgrades Propose a website... to .primary
  await filterInput.fill(`nomatch ${xss}`);
  await page.waitForSelector('#web-avail-list [data-web-empty]');
  assert.equal(await page.locator('#web-avail-list [data-web-empty]').count(), 1);
  assert.equal(await page.locator('#pv [data-act=web-propose].primary').count(), 1);
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'zero XSS in empty filter state');

  // Live refresh() patch preserves drafts & #web-filter focus while updating #web-requests and #web-mine-list!
  await page.locator('#web-mine-list details[data-shown="web:d365"] > summary').click();
  await page.fill('#web-mine-list details[data-shown="web:d365"] input[placeholder="What runs there use it for"]', 'kept-draft-reason');
  await filterInput.focus();
  state.sites['new-endorsed'] = { url: 'https://new-end.example.com/', description: 'Live endorsed', hosts: [], effectiveHosts: [], writeback: true, status: 'active', catalogSite: 'new-endorsed' };
  state.websiteRequests = state.websiteRequests.map(r => r.id === 'req-pend' ? { ...r, state: 'endorsed', catalogSite: 'new-endorsed' } : r);
  await page.evaluate(() => refresh());
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'web-filter', 'refresh() preserves #web-filter focus');
  assert.equal(await page.locator('#web-mine-list details[data-shown="web:d365"] input[placeholder="What runs there use it for"]').inputValue(), 'kept-draft-reason', 'refresh() preserves open draft');
  assert.equal(await page.locator('#web-mine-list details[data-shown="web:new-endorsed"]').count(), 1, 'refresh() inserts newly endorsed site into Your websites');
  assert.doesNotMatch(await page.locator('#web-requests').innerText(), /pending-site/, 'refresh() removes endorsed item from pending list');

  // Layer 3 Propose modal: client-side same-origin dedup (exact path -> Open button, no checkbox; distinct path -> checkbox!)
  await page.click('#pv [data-act=web-propose]');
  await page.waitForSelector('#prop-url');
  await page.fill('#prop-url', 'https://billing.example.com/portal');
  await page.waitForSelector('#prop-match [data-prop-open]');
  assert.match(await page.locator('#prop-match').innerText(), /Already in this deployment as billing/);
  assert.equal(await page.locator('#prop-allow-same-origin').count(), 0, 'exact path match hides allowSameOrigin checkbox');

  await page.fill('#prop-url', 'https://billing.example.com/login2.jsf');
  assert.equal(await page.locator('#prop-allow-same-origin').count(), 1, 'distinct pathname shows allowSameOrigin checkbox');
  await page.check('#prop-allow-same-origin');
  await page.fill('#prop-slug', 'billing-nosso');
  await page.fill('#prop-desc', 'Alternate non-SSO login');
  await page.click('#ask button[value=ok]');
  await page.waitForSelector('#ask:not([open])', { state: 'attached' });
  const propPost = state.posts.find(x => x.path === '/website-requests' && x.method === 'POST');
  assert.deepEqual(propPost?.body, {
    url: 'https://billing.example.com/login2.jsf',
    slug: 'billing-nosso',
    description: 'Alternate non-SSO login',
    allowSameOrigin: true,
  });

  // Clicking "Open billing" inside Propose modal closes #ask and opens web:billing in Logins
  await page.click('#pv [data-act=web-propose]');
  await page.fill('#prop-url', 'https://billing.example.com/portal');
  await page.click('#prop-match [data-prop-open="billing"]');
  await page.waitForSelector('#pv details[data-shown="web:billing"][open]');
  await page.click('#pv [data-act=unpv]');

  // website-setup deep link resolves aliased handle "e1-prod" -> opens web:e1:e1-prod!
  await page.click('[data-act=settings]');
  await page.waitForSelector('#pv [data-act=website-setup][data-id="e1-prod"]');
  await page.click('#pv [data-act=website-setup][data-id="e1-prod"]');
  await page.waitForSelector('#pv details[data-shown="web:e1:e1-prod"][open]');
  await page.click('#pv [data-act=unpv]');
  await page.click('#pv [data-act=unpv]');

  // Admin Waiting on you shows pending website requests counted in actionable, with Endorse... and Decline modals
  state.role = 'admin';
  state.websiteRequests = [
    { id: 'adm-r1', by: 'bob@demo.test', at: '2026-01-03T00:00:00Z', slug: 'new-erp', url: 'https://newerp.example.com/', description: `ERP ${xss}`, state: 'pending' },
    { id: 'adm-r2', by: 'bob@demo.test', at: '2026-01-03T00:00:00Z', slug: 'bad-erp', url: 'https://baderp.example.com/', description: 'Duplicate', state: 'pending' },
  ];
  await page.evaluate(() => refresh());
  await page.waitForSelector('#tree [data-act=waiting]');
  assert.match(await page.locator('#tree [data-act=waiting]').innerText(), /Waiting on you\s+2/);
  await page.click('#tree [data-act=waiting]');
  await page.waitForSelector('#pv [data-act=webreq-endorse][data-id="adm-r1"]');
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'zero XSS in admin Waiting on you');

  // Admin Endorse modal with editable fields and host pack checkboxes
  await page.click('#pv [data-act=webreq-endorse][data-id="adm-r1"]');
  await page.waitForSelector('#end-name');
  assert.equal(await page.locator('#ask input.end-pack').count(), 4);
  await page.fill('#end-name', 'erp-final');
  await page.uncheck('#end-writeback');
  await page.check('#ask input.end-pack[value="entra-sso"]');
  await page.click('#ask button[value=ok]');
  await page.waitForSelector('#ask:not([open])', { state: 'attached' });
  const endPost = state.posts.find(x => x.path === '/website-requests/adm-r1/endorse');
  assert.deepEqual(endPost?.body, {
    name: 'erp-final',
    url: 'https://newerp.example.com/',
    description: `ERP ${xss}`,
    writeback: false,
    packs: ['entra-sso'],
  });

  // Admin Decline modal
  await page.click('#pv [data-act=webreq-decline][data-id="adm-r2"]');
  await page.waitForSelector('#dec-note');
  await page.fill('#dec-note', 'Already in catalog');
  await page.click('#ask button[value=ok]');
  await page.waitForSelector('#ask:not([open])', { state: 'attached' });
  const decPost = state.posts.find(x => x.path === '/website-requests/adm-r2/decline');
  assert.deepEqual(decPost?.body, { note: 'Already in catalog' });
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'zero XSS after all modals');
});
