import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, type Browser } from 'playwright';

const web = new URL('../web/', import.meta.url);
const server = createServer((req, res) => {
  const path = req.url === '/' ? 'index.html' : req.url === '/css/theme.css' ? 'css/theme-default.css' : req.url!.slice(1);
  res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(readFileSync(new URL(path, web)));
});
let browser: Browser, origin: string;
before(async () => {
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  await new Promise<void>(ok => server.close(() => ok()));
});

const person = 'bob@demo.test';
const grant = {
  id: 'g1', workspace: 'w1', workspaceName: 'Finance', person, personName: 'Bob', site: 'portal', url: 'https://portal.test/start',
  state: 'pending', reason: 'Fetch the weekly ledger', profile: { what: 'The company ledger.', category: 'company', risk: 'low', flags: [] },
  description: "Runs in Finance can use Bob's login to portal and do whatever Bob can there, including submitting and approving. The reason is not an enforced limit.",
  flags: [], adminOnly: false, adminWhy: '', use: null,
};

async function open(role: string, grants: object[] = []) {
  const page = await browser.newPage(), requests: { path: string; method: string; body: unknown }[] = [];
  const workspace = { id: 'w1', name: 'Finance', manage: true, owners: [person], members: [], archived: false, mine: true,
    series: [] as object[], grants: grants.filter(g => ['pending', 'approved'].includes((g as { state: string }).state)), reads: [], readers: [], moved: [], agents: '' };
  const responses: Record<string, unknown> = {
    '/me': { email: person, name: 'Bob', role, can: ['keepalive'], browsers: true, brand: {}, names: { [person]: 'Bob' } },
    '/api': [workspace], '/api/status': { refused: [] }, '/connections': [], '/grants': grants,
    '/logins': [{ id: 'web:portal', kind: 'website', name: 'portal', since: '2026-11-01T00:00:00Z', expired: false, offers: [], missing: [] }],
    '/logins/sites': { portal: { url: 'https://portal.test/start', hosts: ['cdn.portal.test'], checks: { 'cdn.portal.test': { verdict: 'pass', why: 'Its CDN.' } } } },
  };
  await page.route('**/*', async r => {
    const url = new URL(r.request().url()), path = url.pathname;
    if (url.origin !== origin) return r.abort();
    requests.push({ path: path + url.search, method: r.request().method(), body: r.request().postData() && r.request().postDataJSON() });
    if (path === '/api/events') return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (path.startsWith('/signins/')) return r.fulfill({ contentType: 'text/html', body: 'sign-in browser' });
    if (path === '/logins/web/portal' && r.request().method() === 'POST') return r.fulfill({ json: { id: 's1', expires: new Date(Date.now() + 600_000).toISOString() } });
    if (path.startsWith('/logins/web/portal/hosts')) return r.fulfill({ body: 'ok' });
    if (path in responses) return r.fulfill({ json: responses[path] });
    return r.continue();
  });
  await page.goto(origin + '/#/w1');
  await page.waitForSelector('#sidefoot [data-act=logins]');
  return { page, requests, workspace, responses };
}

async function openWebsiteTicks(conversation = false) {
  const rows = ['pending', 'denied', 'revoked', 'lapsed', 'approved', 'expired'].map(site => ({ ...grant, id: site, site,
    state: site === 'expired' ? 'approved' : site, at: new Date().toISOString(), profile: { error: 'Check unavailable' } }));
  rows.push({ ...rows[0], id: 'someone-else', site: 'missing', state: 'approved', person: 'alice@demo.test' });
  const state = await open('user', rows), { page, workspace, responses } = state;
  const sites = ['missing', 'pending', 'denied', 'revoked', 'lapsed', 'approved', 'expired'];
  const logins = sites.map(site => ({ id: `web:${site}`, name: site, kind: 'website', since: new Date().toISOString(), expired: site === 'expired', missing: [], offers: [{ id: `web:${site}`, name: site }] }));
  logins.push({ id: 'm365', name: 'Microsoft 365', kind: 'm365', since: '', expired: false, missing: [], offers: [{ id: 'm365:mail', name: 'Mail' }, { id: 'm365:files', name: 'Files' }] },
    { id: 'drop', name: 'Service', kind: 'service', since: '', expired: false, missing: [], offers: [{ id: 'drop:AP/', name: 'AP/' }] });
  responses['/logins'] = logins;
  responses['/logins/sites'] = Object.fromEntries(sites.map(site => [site, { url: `https://${site}.test/`, hosts: [], profile: { error: 'Check unavailable' } }]));
  const series = { id: 's1', name: 'Ledger', instances: [] as object[], wakes: [], requests: [], owner: person, epoch: 1, since: '2026-11-15T10:00:00Z', consent: { by: person, at: '2026-11-15T10:00:00Z', workspace: 'w1', logins: [] as string[], autonomous: false }, archived: false };
  workspace.series.push(series);
  responses['/api'] = [{ ...workspace, id: 'w2', name: 'Other workspace', series: [], grants: [{ ...grant, site: 'missing', workspace: 'w2', state: 'approved' }] }, workspace];
  responses['/api/series/s1'] = {};
  responses['/api/series/s1/credentials'] = 'ok';
  responses['/api/series'] = { instance: 's1' };
  if (conversation) {
    series.instances.push({ id: 'i1', label: 'First prompt', status: 'open', asks: [], refused: [], owner: person, wakes: [] });
    responses['/api/instances/i1'] = { doc: { status: 'open', items: [] },
      log: [{ seq: 1, at: new Date().toISOString(), by: person, op: 'create' }],
      owner: { by: person, epoch: 1, since: series.since, consent: series.consent, logins: [], ticked: [] },
      waiting: [], standing: {}, starts: true, sums: {}, run: null, queued: false, previous: null };
  }
  await page.evaluate(async conversation => { await refresh(); location.hash = conversation ? '#/i1' : '#/s1'; }, conversation);
  await page.waitForFunction(conversation => cur?.s?.id === 's1' && (!conversation || cur.i?.id === 'i1'), conversation);
  if (conversation) {
    await page.evaluate(() => { ui.open = true; renderLog(); });
    await page.waitForSelector('#newcomment');
  }
  return { ...state, series, sites };
}

test('only the current owner sees controls for a request-linked proposal, including after a refresh with an open draft', async () => {
  const { page, series, responses, requests } = await openWebsiteTicks(true);
  try {
    const at = series.since, detail = responses['/api/instances/i1'] as {
      log: object[]; owner: { by: string }; waiting: { who: string; seq: number }[]; decidableProposals?: number[];
    };
    detail.log.push(
      { seq: 2, at, by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', noteFor: 'n1', text: 'Do what the note requests.' },
      { seq: 3, at, by: 'agent', op: 'comment', thread: 'c3', ask: 'proposal', to: person, text: 'Addressed ordinary proposal.' },
      { seq: 4, at, by: 'agent', op: 'comment', thread: 'c4', ask: 'proposal', text: 'Unaddressed proposal.' },
    );
    detail.waiting = [{ who: person, seq: 2 }];
    detail.decidableProposals = [2, 3, 4];
    responses['/api/messages'] = 'ok';
    await page.evaluate(() => refresh());
    const controls = '#conv .post[data-seq="2"] > .pa', draft = '#conv .post[data-seq="2"] > .reply[data-mode=reject] textarea';
    assert.equal(await page.locator('#needs [data-mode=approve]').isVisible(), true);
    await page.click(controls + ' [data-mode=reject]');
    await page.fill(draft, 'A rejection draft');

    detail.owner.by = series.owner = 'alice@demo.test';
    detail.waiting[0].who = series.owner;
    detail.decidableProposals = [3];
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#needs [data-mode=approve]').count(), 0);
    assert.equal(await page.inputValue(draft), 'A rejection draft', 'active draft holds conversation still');
    await page.fill(draft, '');
    await page.evaluate(() => refresh());
    assert.equal(await page.locator(controls + ' [data-mode=approve]').isVisible(), false);
    assert.equal(await page.locator(draft).isVisible(), false);
    assert.equal(await page.locator('#conv .post[data-seq="3"] > .pa [data-mode=approve]').isVisible(), true, 'named ordinary proposals stay decidable by addressee');
    assert.equal(await page.locator('#conv .post[data-seq="4"] > .pa [data-mode=approve]').isVisible(), false, 'unaddressed proposals are owner-only');

    detail.owner.by = series.owner = detail.waiting[0].who = person;
    detail.decidableProposals = [2, 3, 4];
    await page.evaluate(() => refresh());
    await page.click(controls + ' [data-mode=approve]');
    await page.click('#conv .post[data-seq="2"] [data-act=approve]');
    await page.waitForFunction(() => !document.querySelector('#conv .post[data-seq="2"] [data-act=approve][aria-busy]'));
    assert.deepEqual(requests.filter(r => r.method === 'POST'), [
      { path: '/api/messages', method: 'POST', body: { instance: 'i1', id: 'c2', how: 'approve', text: '' } },
    ]);
  } finally {
    await page.close();
  }
});

test('saving a website sign-in keeps its expanded setup row', async () => {
  const { page } = await open('user');
  try {
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.click('[data-act=signin-save]');
    await page.waitForSelector('#pv .lline');
    assert.equal(await page.locator('details[data-shown="web:portal"]').count(), 1);
    assert.equal(await page.locator('details[data-shown="web:portal"]').getAttribute('open'), '');
    assert.equal(await page.locator('details[data-shown="web:portal"] [data-act=web-signin]').isVisible(), true);
  } finally { await page.close(); }
});

test('collapsed website rows warn about legacy grant concerns despite a low-risk current profile', async () => {
  const warning = 'Can approve payments', { page } = await open('user', [{ ...grant, flags: [warning], adminOnly: true,
    adminWhy: 'The old check rates portal high risk: an admin decides', check: { risk: 'high', flags: [warning], summary: 'An earlier check.', hosts: [] } }]);
  try {
    await page.route('**/logins/sites', r => r.fulfill({ json: { portal: { url: grant.url, hosts: [], profile: grant.profile } } }));
    await page.click('#sidefoot [data-act=logins]');
    const row = page.locator('details[data-shown="web:portal"]');
    assert.match(await row.locator('> summary').innerText(), /warning/);
    await row.locator('> summary').click();
    assert.match(await row.innerText(), /Can approve payments/);
    assert.match(await row.innerText(), /Only an admin can approve/);
  } finally { await page.close(); }
});

test('one website check error is shared by its workspace grants without hiding other warnings', async () => {
  const error = 'The website classifier timed out', why = `the website profile could not be checked: ${error}`;
  const { page } = await open('user', [{ ...grant, id: 'approved-error', state: 'approved', profile: { error }, flags: [why], adminOnly: true },
    { ...grant, id: 'pending-error', profile: { error }, flags: [why, 'Can approve payments'], adminOnly: true, adminWhy: `${why}: an admin decides` }]);
  try {
    await page.route('**/logins/sites', r => r.fulfill({ json: { portal: { url: grant.url, hosts: [], profile: { error } } } }));
    await page.click('#sidefoot [data-act=logins]');
    const row = page.locator('details[data-shown="web:portal"]');
    await row.locator('> summary').click();
    assert.doesNotMatch(await row.innerText(), new RegExp(error));
    assert.match(await row.innerText(), /Automatic safety check unavailable — an admin can still approve workspace access/);
    assert.match(await row.innerText(), /Can approve payments/);
    assert.match(await row.innerText(), /Waiting on an admin|Only an admin can approve/);
  } finally { await page.close(); }
});

test('a sign-in counts down from the server expiry, never asks to allow hosts, and expires without saving', async () => {
  const { page, requests } = await open('user');
  try {
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.route('**/logins/web/portal', r => r.fulfill({ json: { id: 's1', expires: new Date(now + 600_000).toISOString() } }));
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    assert.equal(await page.locator('[data-act=host-remove]').count(), 1);
    assert.equal(await page.locator('[data-act=allow-host]').count(), 0);
    await page.click('[data-act=web-signin]');
    assert.equal(await page.textContent('#signin-clock'), '10:00');
    await page.check('#keep');
    await page.clock.fastForward(1000);
    assert.equal(await page.textContent('#signin-clock'), '9:59');
    assert.equal(await page.isChecked('#keep'), true, 'a tick of the clock does not rebuild the browser or its form');
    assert.equal(await page.locator('#pv iframe').count(), 1);
    assert.equal(await page.locator('#refused, [data-act=allow-host]').count(), 0);
    await page.clock.fastForward(599_000);
    await page.waitForSelector('#pv [role=status]');
    assert.equal(await page.textContent('#pv [role=status]'), 'Sign-in expired. Close this and sign in again.');
    assert.equal(await page.locator('#pv iframe, #keep').count(), 0);
    assert.equal(await page.isDisabled('[data-act=signin-save]'), true);
    assert.equal(requests.some(r => r.path.includes('/refused')), false);
    assert.equal(requests.some(r => r.path === '/signins/s1' && r.method === 'POST'), false);
    await page.click('#pv [data-act=unpv]');
    await page.waitForSelector('#pv:not([open])', { state: 'attached' });
  } finally {
    await page.close();
  }
});

test('saving a live sign-in preserves the keepalive choice', async () => {
  const { page, requests } = await open('user');
  try {
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.check('#keep');
    await page.click('[data-act=signin-save]');
    await page.waitForSelector('#pv .lline');
    const saved = requests.find(r => r.path === '/signins/s1' && r.method === 'POST')!.body as { keepalive: string };
    const delta = Date.parse(saved.keepalive) - Date.now() - 7 * 86_400_000;
    assert.ok(delta <= 0 && delta > -240_000, `keepalive clamped within 4m of 7d: ${delta}`);
  } finally {
    await page.close();
  }
});

for (const attempt of ['Cancel', 'Escape', 'backdrop', 'navigation', 'duplicate Save', 'overlapping Logins', 'overlapping Tokens']) test(`a slow website Save blocks ${attempt} until the saved login is shown`, async () => {
  const { page } = await open('user'), gate = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>();
  let saves = 0, cancels = 0, saved = false;
  page.setDefaultTimeout(3000);
  try {
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.route('**/logins', r => r.fulfill({ json: saved ? [{ id: 'web:portal', kind: 'website', name: 'portal', since: new Date(now).toISOString(), offers: [], missing: [] }] : [] }));
    await page.route('**/signins/s1', async r => {
      if (r.request().method() === 'DELETE') {
        cancels++;
        return r.fulfill({ status: 404, body: 'no such sign-in' });
      }
      saves++;
      seen.resolve();
      await gate.promise;
      saved = true;
      await r.fulfill({ json: {} });
    });
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    const oldLogins = Promise.withResolvers<void>(), oldSeen = Promise.withResolvers<void>();
    if (attempt.startsWith('overlapping')) {
      await page.route(attempt === 'overlapping Logins' ? '**/connections' : '**/tokens', async r => {
        oldSeen.resolve();
        await oldLogins.promise;
        await r.fulfill({ json: [] });
      }, { times: 1 });
      await page.evaluate(attempt => { window.oldLogins = attempt === 'overlapping Logins' ? openLogins() : openTokens(); }, attempt);
      await oldSeen.promise;
    }
    await page.click('[data-act=signin-save]');
    await seen.promise;
    if (attempt.startsWith('overlapping')) {
      oldLogins.resolve();
      await page.evaluate(() => window.oldLogins);
    }
    if (attempt === 'Cancel') await page.locator('[data-act=unpv]').dispatchEvent('click');
    if (attempt === 'Escape') await page.keyboard.press('Escape');
    if (attempt === 'backdrop') await page.mouse.click(5, 5);
    if (attempt === 'navigation') {
      await page.evaluate(() => { location.hash = '#/'; });
      await page.waitForFunction(() => location.hash === '#/');
    }
    if (attempt === 'duplicate Save') {
      await page.evaluate(() => renderPv());
      await page.locator('[data-act=signin-save]').dispatchEvent('click');
    }
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    assert.equal(cancels, 0, 'Save has consumed the sign-in; closing must not DELETE it');
    assert.equal(saves, 1, 'a redraw must not allow a duplicate POST');
    assert.equal(await page.locator('#pv[open]').count(), 1);
    assert.equal(await page.isDisabled('[data-act=signin-save]'), true);
    assert.equal(await page.isDisabled('[data-act=unpv]'), true);
    assert.equal(await page.textContent('[data-act=signin-save]'), 'Saving…');
    assert.equal(await page.textContent('#pv [role=status]'), 'Saving login…');
    await page.clock.fastForward(601_000);
    await page.evaluate(() => renderPv());
    assert.equal(await page.textContent('#pv [role=status]'), 'Saving login…', 'expiry must not relabel an active Save');
    gate.resolve();
    await page.waitForSelector('#pv .lline');
    assert.equal(await page.textContent('#pv .pvh b'), 'Logins');
    assert.match(await page.innerText('#pv'), /1 of 1 signed in/);
    assert.equal(await page.locator('[data-act=signout-login][data-id="web:portal"]').count(), 1);
    assert.deepEqual([saves, cancels], [1, 0]);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#pv:not([open])', { state: 'attached' });
    assert.equal(cancels, 0, 'a late close must not cancel the saved sign-in');
  } finally {
    gate.resolve();
    await page.close();
  }
});

for (const fails of [false, true]) test(`a saved login stays usable while background checking ${fails ? 'fails' : 'succeeds'}`, async () => {
  const { page, requests } = await open('user');
  let assessment: object = { checking: true };
  try {
    await page.route('**/logins/sites', r => r.fulfill({ json: { portal: { url: 'https://portal.test/start', hosts: [], ...assessment } } }));
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.click('[data-act=signin-save]');
    await page.waitForSelector('#pv .lline');
    await page.getByText('Login saved', { exact: true }).waitFor();
    await page.getByText('Checking website…', { exact: true }).waitFor();
    assert.match(await page.innerText('#pv'), /1 of 1 signed in/);
    assert.equal(await page.locator('[data-act=signin-save]').count(), 0);
    assert.equal(await page.isDisabled('[data-act=unpv]'), false);
    assessment = { checking: false, profile: fails ? { error: 'OpenRouter answered 500' } : grant.profile };
    await page.evaluate(() => refresh());
    assert.equal(await page.getByText('Checking website…', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Automatic safety check unavailable — an admin can still approve workspace access').count(), fails ? 1 : 0);
    assert.equal(await page.locator('[data-act=signout-login][data-id="web:portal"]').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#pv:not([open])', { state: 'attached' });
    assert.equal(requests.filter(r => r.path === '/signins/s1' && r.method === 'DELETE').length, 0);
  } finally {
    await page.close();
  }
});

test('assessment refreshes preserve Logins drafts and cannot restore an older Checking response', async () => {
  const { page } = await open('user'), gate = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>();
  const portal = { url: 'https://portal.test/start', hosts: [], header: 'x-bot-token' };
  try {
    await page.route('**/logins/sites', r => r.fulfill({ json: { portal: { ...portal, checking: true } } }));
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.fill('#hdr-portal', 'fake-token-draft');
    await page.click('details[data-shown="site-add"] > summary');
    await page.fill('#site-name', 'draft-site');
    await page.fill('input[placeholder="What runs there use it for"]', 'draft-reason');
    let reads = 0;
    await page.route('**/logins/sites', async r => {
      if (++reads === 1) {
        seen.resolve();
        await gate.promise;
        return r.fulfill({ json: { portal: { ...portal, checking: true } } });
      }
      return r.fulfill({ json: { portal: { ...portal, checking: false, profile: grant.profile } } });
    });
    await page.evaluate(() => { window.oldRefresh = refresh(); });
    await seen.promise;
    await page.evaluate(() => refresh());
    gate.resolve();
    await page.evaluate(() => window.oldRefresh);
    assert.equal(await page.getByText('Checking website…', { exact: true }).count(), 0);
    assert.equal(await page.inputValue('#hdr-portal'), 'fake-token-draft');
    assert.equal(await page.inputValue('#site-name'), 'draft-site');
    assert.equal(await page.inputValue('input[placeholder="What runs there use it for"]'), 'draft-reason');
  } finally {
    gate.resolve();
    await page.close();
  }
});

test('a saved login with a failed model profile shows a website-check warning, not an authentication failure', async () => {
  const { page } = await open('user');
  try {
    await page.route('**/logins/sites', r => r.fulfill({ json: { portal: { url: 'https://portal.test/start', hosts: [], profile: { error: 'OpenRouter answered 500' } } } }));
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.click('[data-act=signin-save]');
    await page.waitForSelector('#pv .lline');
    assert.match(await page.innerText('#pv'), /1 of 1 signed in/);
    assert.equal(await page.locator('[data-act=signout-login][data-id="web:portal"]').count(), 1);
    await page.getByText('Automatic safety check unavailable — an admin can still approve workspace access').waitFor({ timeout: 1000 });
    assert.equal(await page.getByText('OpenRouter answered 500', { exact: true }).isVisible(), false, 'raw error stays in collapsed detail');
  } finally {
    await page.close();
  }
});

test('a rejected website Save reports the error and restores Save and Cancel', async () => {
  const { page } = await open('user'), gate = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>(), bodies: unknown[] = [];
  try {
    await page.route('**/signins/s1', async r => {
      if (r.request().method() === 'DELETE') return r.fulfill({ json: {} });
      bodies.push(r.request().postDataJSON());
      seen.resolve();
      await gate.promise;
      await r.fulfill(bodies.length === 1 ? { status: 409, body: 'Sign in to the website first, then click Save login.' } : { json: {} });
    });
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.waitForSelector('#pv iframe');
    await page.evaluate(() => { document.querySelector('#pv iframe')!.dataset.liveToken = 'kept'; });
    await page.check('#keep');
    const until = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
    await page.fill('#keep-until', until);
    await page.click('[data-act=signin-save]');
    await seen.promise;
    assert.equal(await page.isDisabled('[data-act=unpv]'), true);
    gate.resolve();
    await page.locator('#pvn', { hasText: 'Sign in to the website first, then click Save login.' }).waitFor();
    assert.equal(await page.evaluate(() => document.querySelector('#pv iframe')?.dataset.liveToken), 'kept', 'inline error keeps live iframe mounted');
    assert.equal(await page.isDisabled('[data-act=signin-save]'), false);
    assert.equal(await page.isDisabled('[data-act=unpv]'), false);
    assert.equal(await page.textContent('[data-act=signin-save]'), 'Save login');
    assert.equal(await page.isChecked('#keep'), true);
    assert.equal(await page.inputValue('#keep-until'), until);
    await page.click('[data-act=signin-save]');
    await page.waitForSelector('#pv .lline');
    assert.deepEqual(bodies, [{ keepalive: new Date(until).toISOString() }, { keepalive: new Date(until).toISOString() }]);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#pv:not([open])', { state: 'attached' });
  } finally {
    gate.resolve();
    await page.close();
  }
});

test('Save stays protected while its successful POST waits for Logins to load', async () => {
  const { page, requests } = await open('user'), gate = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>();
  try {
    await page.clock.install();
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.route('**/connections', async r => {
      seen.resolve();
      await gate.promise;
      await r.fulfill({ json: [] });
    });
    await page.click('[data-act=signin-save]');
    await seen.promise;
    await page.keyboard.press('Escape');
    await page.locator('[data-act=unpv]').dispatchEvent('click');
    await page.evaluate(() => { location.hash = '#/'; });
    await page.clock.fastForward(601_000);
    await page.evaluate(() => renderPv());
    assert.equal(await page.locator('#pv[open]').count(), 1);
    assert.equal(await page.isDisabled('[data-act=unpv]'), true);
    assert.equal(await page.textContent('#pv [role=status]'), 'Saving login…');
    assert.equal(requests.filter(r => r.path === '/signins/s1' && r.method === 'DELETE').length, 0);
    gate.resolve();
    await page.waitForSelector('#pv .lline');
    assert.equal(await page.textContent('#pv .pvh b'), 'Logins');
  } finally {
    gate.resolve();
    await page.close();
  }
});

test('a Logins refresh error after Save does not offer to save or cancel a consumed sign-in', async () => {
  const { page } = await open('user');
  let cancels = 0;
  try {
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('[data-act=web-signin]');
    await page.route('**/signins/s1', r => {
      if (r.request().method() === 'DELETE') cancels++;
      return r.fulfill({ json: {} });
    });
    await page.route('**/logins', r => r.fulfill({ status: 502, body: 'Cannot load Logins' }));
    await page.click('[data-act=signin-save]');
    await page.getByText('Cannot load Logins', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-act=signin-save]').count(), 0);
    assert.equal(await page.textContent('#pv [role=status]'), 'Login saved. Close this and open Logins again.');
    assert.equal(await page.textContent('#pv [data-act=unpv]'), 'Close');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#pv:not([open])', { state: 'attached' });
    assert.equal(cancels, 0);
  } finally {
    await page.close();
  }
});

test('grant cards disclose scope, profile, flags, admin decisions, usage and legacy checks in each settings view', async () => {
  const grants = [grant,
    { ...grant, id: 'general', profile: { ...grant.profile, category: 'general' }, adminOnly: true, adminWhy: 'This is a general-purpose website: an admin decides', flags: ['Files may be shared outside the company'] },
    { ...grant, id: 'high', profile: { ...grant.profile, risk: 'high' }, adminOnly: true, adminWhy: 'The website is high risk: an admin decides', flags: ['Can approve payments'] },
    { ...grant, id: 'approved', state: 'approved', by: person, decided: '2026-11-02T10:00:00Z', use: { runs: 7, wrote: 2, last: '2026-11-03T10:00:00Z' } },
    { id: 'legacy', workspace: 'w1', person, site: 'portal', url: 'https://portal.test/start', state: 'pending', reason: 'An older request',
      check: { summary: 'An earlier ledger check.', risk: 'medium', flags: ['Earlier concern'], hosts: ['sso.portal.test'] } },
  ];
  const { page } = await open('user', grants);
  try {
    await page.click('[data-act=waiting]');
    const card = page.locator('[data-grant=g1]');
    assert.match(await card.innerText(), /Bob asks for runs in Finance to use their portal login to portal\.test/);
    assert.match(await card.innerText(), /Company system/);
    assert.doesNotMatch(await card.innerText(), /low risk/);
    assert.match(await card.innerText(), /The company ledger\./);
    assert.match(await card.innerText(), /including submitting and approving/);
    assert.match(await card.innerText(), /Reason: Fetch the weekly ledger/);
    assert.equal(await card.locator('[data-act=grant-approve], [data-act=grant-deny]').count(), 2);
    for (const id of ['general', 'high']) {
      const gated = page.locator(`[data-grant=${id}]`);
      assert.equal(await gated.locator('[data-act=grant-approve]').count(), 0);
      assert.equal(await gated.locator('[data-act=grant-deny]').count(), 1);
      assert.match(await gated.innerText(), /Only an admin can approve/);
      assert.match(await gated.innerText(), /Flags:/);
      assert.match(await gated.innerText(), id === 'general' ? /general-purpose website/ : /website is high risk/);
    }
    assert.match(await page.locator('[data-grant=legacy]').innerText(), /medium risk[\s\S]*An earlier ledger check\.[\s\S]*Earlier concern[\s\S]*sso\.portal\.test/);
    assert.equal(await page.locator('[data-grant=approved]').count(), 0);
    await page.click('#pv [data-act=unpv]');
    await page.click('.row.ws [data-act=workspace-settings]');
    const used = page.locator('[data-grant=approved]');
    await used.locator('summary').click();
    await page.locator('[data-grant=legacy] > summary').click();
    assert.match(await used.innerText(), /Opened in 7 runs · 2 runs wrote · last used/);
    assert.equal(await used.locator('[data-act=grant-revoke]').count(), 1);
    assert.doesNotMatch(await page.locator('[data-grant=legacy]').innerText(), /undefined|NaN|Opened in/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('#pv .pvb').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.click('#pv [data-act=unpv]');
    await page.click('#bar [data-act=menu]');
    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    assert.match(await page.locator('[data-grant=approved]').innerText(), /Finance · Approved · 7 runs/);
    assert.equal(await page.locator('[data-act=allow-host]').count(), 0);
  } finally {
    await page.close();
  }
});

test('only admins see the server-filtered high and internal host decisions in Waiting', async () => {
  for (const role of ['user', 'admin']) {
    const { page, requests, responses } = await open(role, [{ ...grant, adminOnly: true, adminWhy: 'A general-purpose website', profile: { ...grant.profile, category: 'general' } }]);
    try {
      await page.evaluate(() => {
        tree[0].series = [{ id: 's1', name: 'Ledger', single: false, archived: false, requests: [], instances: [{ id: 'i1', label: 'November', asks: [] }] }];
        refused = [
          { run: 1, login: 'bob@demo.test', site: 'portal', host: 'files.other.test', count: 1, inst: 'i1', why: 'High risk: can share files.' },
          { run: 1, login: 'bob@demo.test', site: 'portal', host: 'internal.test', count: 1, inst: 'i1', why: 'An internal address.' },
        ];
      });
      responses['/api/status'] = { refused: [] };
      await page.click('[data-act=waiting]');
      assert.equal(await page.locator('[data-act=allow-host]').count(), role === 'admin' ? 2 : 0);
      assert.equal(await page.locator('[data-act=refuse-host]').count(), role === 'admin' ? 2 : 0);
      assert.equal(await page.locator('[data-act=grant-approve]').count(), role === 'admin' ? 1 : 0);
      if (role === 'admin') {
        assert.match(await page.textContent('#pv') ?? '', /High risk: can share files\.[\s\S]*An internal address\./);
        await page.click('[data-act=allow-host][data-host="files.other.test"]');
        await page.waitForSelector('[data-act=allow-host]', { state: 'detached' });
        assert.deepEqual(requests.find(r => r.path.startsWith('/logins/web/portal/hosts?')), {
          path: '/logins/web/portal/hosts?person=bob%40demo.test', method: 'POST', body: { host: 'files.other.test', allowInternal: false },
        });
      } else assert.doesNotMatch(await page.textContent('#pv') ?? '', /was refused|files\.other\.test|internal\.test/);
    } finally {
      await page.close();
    }
  }
});

test('website ticks require this person’s approved workspace grant, never a successful profile, and omit stale ticks from explicit task consent', async () => {
  const { page, requests, sites } = await openWebsiteTicks();
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.evaluate(sites => { pv.settings.on = sites.map(s => `web:${s}`); renderPv(); }, sites);
    assert.equal(await page.isChecked('#autonomous'), false);
    for (const site of sites) {
      const tick = page.locator(`#pv input.tick[value="web:${site}"]`);
      assert.equal(await tick.isDisabled(), site !== 'approved', site);
      assert.equal(await tick.isChecked(), site === 'approved', 'stale selection: ' + site);
      if (site !== 'approved') assert.match(await tick.locator('xpath=../..').innerText(), new RegExp(site === 'expired' ? 'expired' : 'grant ' + (site === 'pending' ? 'pending' : 'required')));
    }
    assert.equal(await page.locator('#pv [data-act=grant-ask], #pv input[placeholder*="use it for"]').count(), 0);
    assert.match(await page.locator('#pv .tickrow:has(input[value="web:pending"]) .about').textContent(), /You asked .+; it waits on Finance's owners, you/);
    await page.click('#pv .tgroup > summary .sub');
    await page.check('#pv input.tick[value="m365:mail"]');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.evaluate(() => { document.querySelector('#pv input.tick[value="web:revoked"]').checked = true; });
    await page.click('#pv [data-act=start-go]');
    await page.waitForFunction(() => !pv);
    assert.deepEqual(requests.find(r => r.path === '/api/series' && r.method === 'POST')!.body,
      { workspace: 'w1', single: true, logins: ['m365:mail', 'drop:AP/', 'web:approved'], autonomous: false });
  } finally { await page.close(); }
});

test('website info works by hover, focus and tap, linking to the existing site/workspace form and returning to a task consent draft', async () => {
  const { page, requests, responses } = await openWebsiteTicks();
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    const row = page.locator('#pv .tickrow:has(input[value="web:missing"])'), info = row.locator('[data-act=info]'), about = row.locator('.about');
    await page.mouse.move(0, 0);
    assert.equal(await about.isVisible(), false);
    await info.hover();
    assert.equal(await about.isVisible(), true);
    await page.mouse.move(0, 0);
    await info.focus();
    assert.equal(await about.isVisible(), true);
    assert.equal(await info.getAttribute('aria-describedby'), await about.getAttribute('id'));
    assert.match(await about.innerText(), /need an approved grant/);
    assert.match(await about.innerText(), /Approval: Finance's owners, you/);
    await page.keyboard.press('Escape');
    assert.equal(await about.isVisible(), false);
    assert.equal(await page.locator('#pv').isVisible(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    await info.click();
    assert.equal(await about.isVisible(), true);
    await row.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    const form = page.locator('#pv .row2:has([data-act=grant-ask][data-id=missing])');
    assert.equal(await form.locator('select').inputValue(), 'w1', 'target workspace is not the first workspace');
    assert.equal(await page.locator('#pv details[data-shown="web:approved"]').getAttribute('open'), null, 'other native details stay collapsed');
    assert.equal(requests.filter(r => r.path === '/grants' && r.method === 'POST').length, 0);
    assert.equal(new URL(page.url()).hash, '#/s1');
    await page.screenshot({ path: '/tmp/rf-setup-website-form-phone.png' });
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#autonomous'), true, 'autonomous consent draft survives setup');
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    await page.setViewportSize({ width: 1100, height: 850 });
    await page.screenshot({ path: '/tmp/rf-setup-website-ticks.png' });
    const expired = page.locator('#pv .tickrow:has(input[value="web:expired"])');
    await expired.locator('[data-act=info]').click();
    await expired.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 'again', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/again', r => {
      (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
      return r.fulfill({ body: 'ok' });
    });
    await page.click('#pv details[data-shown="web:expired"] [data-act=web-signin]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await expired.locator('input').isEnabled(), true, 'a renewed login is usable on return to the draft');
    assert.equal(await page.isChecked('#autonomous'), true, 'autonomous consent draft survives setup');
    await info.click();
    await row.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    await page.evaluate(() => { location.hash = '#/w2'; });
    await page.waitForFunction(() => cur.w.id === 'w2' && pv === null);
    assert.equal(await page.locator('#pv').isVisible(), false, 'navigation discards the old context rather than restoring its draft');
  } finally { await page.close(); }
});

test('canceling a draft while website setup loads cannot restore or overwrite its dialog', async () => {
  const { page, responses } = await openWebsiteTicks();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.route('**/logins/sites', async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: responses['/logins/sites'] });
    });
    const opening = page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    await started.promise;
    await page.evaluate(() => closePv(true));
    release.resolve();
    await opening;
    assert.equal(await page.locator('#pv').isVisible(), false);
    assert.equal(await page.evaluate(() => pv), null);
  } finally { release.resolve(); await page.close(); }
});

test('series credential drafts use the series workspace and filter disabled values from explicit whole-series consent', async () => {
  const { page, requests, series } = await openWebsiteTicks();
  try {
    await page.evaluate(() => openSeriesSettings());
    assert.match(await page.textContent('#pv') ?? '', /Every instance may use the selected credentials/);
    assert.equal(await page.isChecked('#autonomous'), false);
    assert.equal(await page.isDisabled('#pv input.tick[value="web:missing"]'), true, 'approval in another workspace is not enough');
    assert.equal(await page.isEnabled('#pv input.tick[value="web:approved"]'), true, 'profile failure is not grant failure');
    await page.check('#pv input.tick[value="web:approved"]');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.check('#autonomous');
    const missing = page.locator('#pv .tickrow:has(input[value="web:missing"])');
    await missing.locator('[data-act=info]').click();
    await missing.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="web:approved"]'), true, 'credential consent draft survives setup too');
    assert.equal(await page.isChecked('#autonomous'), true);
    await page.evaluate(() => { document.querySelector('#pv input.tick[value="web:denied"]').checked = true; });
    await page.click('#pv [data-act=series-credentials]');
    await page.waitForSelector('#pv .saved:text-is("Saved")');
    assert.deepEqual(requests.find(r => r.path === '/api/series/s1/credentials' && r.method === 'PUT')!.body,
      { logins: ['drop:AP/', 'web:approved'], autonomous: true, expectedEpoch: 1 });
    Object.assign(series, { consent: { ...series.consent, logins: ['web:missing', 'web:pending', 'web:denied', 'web:revoked', 'web:approved', 'web:expired'], autonomous: true } });
    await page.evaluate(async () => { await refresh(); await openSeriesSettings(); });
    for (const site of ['missing', 'pending', 'denied', 'revoked']) {
      assert.equal(await page.isDisabled(`#pv input.tick[value="web:${site}"]`), true);
      assert.equal(await page.isChecked(`#pv input.tick[value="web:${site}"]`), false);
    }
    assert.equal(await page.isDisabled('#pv input.tick[value="web:expired"]'), false, 'already-ticked approved+expired site is preserved in Series credentials');
    assert.equal(await page.isChecked('#pv input.tick[value="web:expired"]'), true);
    await page.click('#pv .tgroup > summary .sub');
    await page.check('#pv input.tick[value="m365:mail"]');
    await page.click('#pv [data-act=series-credentials]');
    await page.waitForSelector('#pv .saved:text-is("Saved")');
    const saves = requests.filter(r => r.path === '/api/series/s1/credentials' && r.method === 'PUT');
    assert.deepEqual(saves.at(-1)!.body, { logins: ['m365:mail', 'web:approved', 'web:expired'], autonomous: true, expectedEpoch: 1 });
    Object.assign(series, { consent: { ...series.consent, logins: ['m365:mail', 'web:approved'], autonomous: true } });
    await page.evaluate(async () => { await refresh(); await openSeriesSettings(); });
    await missing.locator('[data-act=info]').click();
    await missing.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), true, 'saved selections are not reset on return from setup');
  } finally { await page.close(); }
});

test('recurring series settings retain series name, wake and archive controls', async () => {
  const { page } = await openWebsiteTicks();
  try {
    await page.evaluate(() => openSeriesSettings());
    assert.equal(await page.locator('#pv #sname').count(), 1);
    assert.equal(await page.locator('#pv .wlabel').count(), 1);
    assert.equal(await page.locator('#pv [data-act=wake-save]').count(), 1);
    assert.equal(await page.locator('#pv [data-act=archive-series]').count(), 1);
    assert.equal(await page.locator('#pv [data-act=series-credentials]').count(), 1);
  } finally { await page.close(); }
});

test('a new task ignores remembered ticks and explicitly consents to an empty selection with autonomous off', async () => {
  const { page, requests, sites } = await openWebsiteTicks();
  try {
    await page.evaluate(sites => { localStorage.ticks = JSON.stringify([...sites.map(s => `web:${s}`), 'm365:mail', 'drop:AP/']); }, sites);
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    assert.equal(await page.locator('#pv input.tick:checked').count(), 0);
    assert.equal(await page.isChecked('#autonomous'), false);
    assert.equal(requests.some(r => r.path === '/api/series' && r.method === 'POST'), false, 'creation waits for explicit consent');
    await page.click('#pv [data-act=start-go]');
    assert.deepEqual(requests.find(r => r.path === '/api/series' && r.method === 'POST')!.body,
      { workspace: 'w1', single: true, logins: [], autonomous: false });
  } finally { await page.close(); }
});

for (const backToLogins of [false, true]) for (const dismiss of ['Close', 'Escape', 'backdrop']) test(`website setup retains its draft and workspace through Tokens${backToLogins ? ' and Logins' : ''}, then ${dismiss}`, async () => {
  const { page, responses } = await openWebsiteTicks();
  responses['/tokens'] = [];
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.check('#pv input.tick[value="web:approved"]');
    const row = page.locator('#pv .tickrow:has(input[value="web:missing"])');
    await row.locator('[data-act=info]').click();
    await row.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    await page.click('#pv .pvtabs [data-act=tokens]');
    await page.waitForSelector('#tname');
    if (backToLogins) {
      await page.click('#pv .pvtabs [data-act=logins]');
      await page.waitForSelector('#pv .lline');
      assert.equal(await page.locator('#pv details[data-shown="web:missing"][open]').count(), 1);
      assert.equal(await page.locator('#pv .row2:has([data-act=grant-ask][data-id=missing]) select').inputValue(), 'w1');
    }
    if (dismiss === 'Close') await page.click('#pv [data-act=unpv]');
    if (dismiss === 'Escape') await page.keyboard.press('Escape');
    if (dismiss === 'backdrop') await page.mouse.click(5, 5);
    await page.waitForFunction(() => pv?.settings?.kind !== 'tokens' && pv?.settings?.kind !== 'logins');
    assert.equal(await page.locator('#pv').isVisible(), true, 'closing account settings must return to the draft');
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="web:approved"]'), true);
  } finally { await page.close(); }
});

test('website setup keeps context and fresh logins through token changes, key Save and website Save', async () => {
  const { page, responses, requests } = await openWebsiteTicks();
  let tokens: object[] = [];
  try {
    await page.route('**/tokens', r => {
      if (r.request().method() === 'POST') {
        tokens = [{ id: 't1', name: 'Local fixture', created: new Date().toISOString(), expires: new Date(Date.now() + 86_400_000).toISOString() }];
        return r.fulfill({ json: { token: 'fixture-token' } });
      }
      return r.fulfill({ json: tokens });
    });
    await page.route('**/tokens/t1', r => { tokens = []; return r.fulfill({ body: 'ok' }); });
    await page.route('**/logins/openrouter', r => r.fulfill({ body: 'ok' }));
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 'renew', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/renew', r => {
      requests.push({ path: '/signins/renew', method: r.request().method(), body: r.request().postData() && r.request().postDataJSON() });
      (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
      return r.fulfill({ body: 'ok' });
    });
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    const row = page.locator('#pv .tickrow:has(input[value="web:expired"])');
    await row.locator('[data-act=info]').click();
    await row.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    await page.click('#pv .pvtabs [data-act=tokens]');
    await page.fill('#tname', 'Local fixture');
    await page.click('#pv [data-act=new-token]');
    await page.waitForSelector('#pv [data-act=revoke-token]');
    await page.click('#pv [data-act=revoke-token]');
    await page.waitForSelector('#pv [data-act=revoke-token]', { state: 'detached' });
    await page.click('#pv .pvtabs [data-act=logins]');
    await page.waitForSelector('#pv .lline');
    assert.equal(await page.locator('#pv details[data-shown="web:expired"][open]').count(), 1);
    await page.click('#pv [data-act=logins-show][data-id=key]');
    await page.fill('#orkey', 'local-fixture-only');
    await page.click('#pv [data-act=orkey-save]');
    await page.waitForFunction(() => document.querySelector('#pv .saved').textContent === 'Saved');
    await page.click('#pv details[data-shown="web:expired"] [data-act=web-signin]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    await page.click('#pv .pvtabs [data-act=tokens]');
    await page.waitForSelector('#tname');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    assert.equal(await row.locator('input').isEnabled(), true, 'fresh saved logins survive closing from Tokens');
    assert.equal(requests.filter(r => r.path === '/signins/renew' && r.method === 'POST').length, 1);
    assert.equal(requests.filter(r => r.path === '/signins/renew' && r.method === 'DELETE').length, 0);
  } finally { await page.close(); }
});

test('an account load from the conversation cannot follow navigation when both dialogs are null', async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.route('**/logins/sites', async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: responses['/logins/sites'] });
    }, { times: 1 });
    const opening = page.evaluate(() => openLogins());
    await started.promise;
    await page.evaluate(() => { location.hash = '#/w2'; });
    await page.waitForFunction(() => cur.w.id === 'w2' && pv === null);
    release.resolve();
    await opening;
    assert.equal(await page.locator('#pv').isVisible(), false, 'the old workspace must not open over the new one');
    assert.equal(await page.evaluate(() => pv), null);
  } finally { release.resolve(); await page.close(); }
});

test('an older website setup load cannot overwrite an edited draft after a faster setup returns the same object', async () => {
  const { page, responses } = await openWebsiteTicks();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.locator('#pv .tickrow:has(input[value="web:missing"]) [data-act=info]').click();
    await page.route('**/logins/sites', async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: responses['/logins/sites'] });
    }, { times: 1 });
    await page.evaluate(() => { window.setupDraft = pv; });
    const opening = page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    await started.promise;
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#pv').isVisible(), true, 'Escape dismisses only the popover');
    await page.locator('#pv .tickrow:has(input[value="web:denied"]) [data-act=info]').click();
    await page.locator('#pv [data-act=website-setup][data-id=denied]').click();
    await page.waitForSelector('#pv details[data-shown="web:denied"][open]');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.evaluate(() => pv === window.setupDraft), true);
    await page.uncheck('#autonomous');
    await page.uncheck('#pv input.tick[value="drop:AP/"]');
    release.resolve();
    await opening;
    assert.equal(await page.locator('#pv .pvh b').textContent(), 'New task: series credentials');
    assert.equal(await page.isChecked('#autonomous'), false);
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), false);
  } finally { release.resolve(); await page.close(); }
});

test('an account load from the conversation survives a same-navigation refresh', async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.fill('#newcomment', 'Keep this prompt');
    await page.route('**/logins/sites', async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: responses['/logins/sites'] });
    }, { times: 1 });
    const opening = page.evaluate(() => openLogins());
    await started.promise;
    await page.evaluate(() => refresh());
    release.resolve();
    await opening;
    assert.equal(await page.textContent('#pv .pvh b'), 'Logins');
    assert.equal(await page.locator('#pv .lline').count() > 0, true);
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.inputValue('#newcomment'), 'Keep this prompt');
  } finally { release.resolve(); await page.close(); }
});

for (const closeEarly of [false, true]) test(`renewing a series-ceiling login stays fresh after an older refresh, closing ${closeEarly ? 'before' : 'after'} it lands`, async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const saved = Promise.withResolvers<void>(), saveRelease = Promise.withResolvers<void>();
  const refreshing = Promise.withResolvers<void>(), refreshRelease = Promise.withResolvers<void>();
  try {
    await page.fill('#newcomment', 'Renew then pull the ledger');
    await page.locator('#newfiles').setInputFiles({ name: 'ledger.txt', mimeType: 'text/plain', buffer: Buffer.from('ledger') });
    await page.evaluate(() => { window.promptNode = document.querySelector('#newcomment'); window.filesNode = document.querySelector('#newfiles'); window.promptDraft = draft; });
    await page.evaluate(() => openSeriesSettings());
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    const row = page.locator('#pv .tickrow:has(input[value="web:expired"])');
    await row.locator('[data-act=info]').click();
    await row.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 'renew', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/renew', async r => {
      saved.resolve();
      await saveRelease.promise;
      (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
      await r.fulfill({ body: 'ok' });
    });
    await page.route('**/api/instances/i1', async r => {
      refreshing.resolve();
      await refreshRelease.promise;
      await r.fulfill({ json: responses['/api/instances/i1'] });
    }, { times: 1 });
    await page.click('#pv details[data-shown="web:expired"] [data-act=web-signin]');
    await page.click('#pv [data-act=signin-save]');
    await saved.promise;
    await page.evaluate(() => { window.renewalRefresh = refresh(); });
    await refreshing.promise;
    saveRelease.resolve();
    await page.waitForSelector('#pv details[data-shown="web:expired"][open]');
    if (closeEarly) await page.click('#pv [data-act=unpv]');
    assert.equal(await page.evaluate(() => pv.settings.logins.find(l => l.id === 'web:expired').expired), false, 'fresh login data must not wait for fetchInstance/SSE');
    assert.equal(await page.evaluate(() => (pv.back?.on ?? pv.on).includes('web:expired')), false, 'renewing does not grant a new selection');
    assert.equal(await page.evaluate(() => myLogins.find(l => l.id === 'web:expired').expired), false);
    assert.equal(await page.evaluate(() => expired.some(l => l.id === 'web:expired')), false);
    assert.equal(await page.inputValue('#newcomment'), 'Renew then pull the ledger');
    assert.deepEqual(await page.locator('#newfiles').evaluate(el => [...el.files].map(f => f.name)), ['ledger.txt']);
    assert.equal(await page.evaluate(() => window.promptNode === document.querySelector('#newcomment') && window.filesNode === document.querySelector('#newfiles') && window.promptDraft === draft), true);
    refreshRelease.resolve();
    await page.evaluate(() => window.renewalRefresh);
    assert.equal(await page.evaluate(() => pv.settings.logins.find(l => l.id === 'web:expired').expired), false);
    assert.equal(await page.evaluate(() => myLogins.find(l => l.id === 'web:expired').expired), false);
    assert.equal(await page.evaluate(() => expired.some(l => l.id === 'web:expired')), false);
    assert.equal(await page.evaluate(() => window.promptNode === document.querySelector('#newcomment') && window.filesNode === document.querySelector('#newfiles') && window.promptDraft === draft), true);
    if (!closeEarly) {
      assert.equal(await page.evaluate(() => pv.settings.logins.find(l => l.id === 'web:expired').expired), false);
      await page.click('#pv [data-act=unpv]');
    }
    assert.equal(await row.locator('input').isEnabled(), true);
    assert.equal(await row.locator('input').isChecked(), false);
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
  } finally { saveRelease.resolve(); refreshRelease.resolve(); await page.close(); }
});

for (const seriesConsent of [false, true]) test(`removing a website during setup loading leaves the ${seriesConsent ? 'series consent' : 'task consent'} in place without an error`, async () => {
  const { page, responses } = await openWebsiteTicks(seriesConsent);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    if (seriesConsent) {
      await page.fill('#newcomment', 'Keep this first prompt');
      await page.evaluate(() => openSeriesSettings());
      await page.check('#autonomous');
      await page.check('#pv input.tick[value="drop:AP/"]');
    } else {
      await page.evaluate(() => onAct('new-task', document.createElement('button')));
      await page.check('#autonomous');
      await page.check('#pv input.tick[value="drop:AP/"]');
    }
    await page.evaluate(() => { window.beforeSetup = pv; });
    await page.route('**/logins/sites', async route => {
      started.resolve();
      await release.promise;
      const sites = { ...responses['/logins/sites'] as object };
      delete sites.missing;
      await route.fulfill({ json: sites });
    }, { times: 1 });
    const opening = page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    await started.promise;
    release.resolve();
    await opening;
    assert.equal(await page.evaluate(() => pv === window.beforeSetup), true, 'a removed target must not open a stale account dialog');
    assert.equal(await page.locator('#pv .lline').count(), 0);
    if (seriesConsent) {
      assert.equal(await page.locator('#pv [data-act=series-credentials]').count(), 1);
      assert.equal(await page.isChecked('#autonomous'), true);
      assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
      assert.equal(await page.inputValue('#newcomment'), 'Keep this first prompt');
    } else {
      assert.equal(await page.isChecked('#autonomous'), true);
      assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    }
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('#toasts .toast').count(), 0);
  } finally { release.resolve(); await page.close(); }
});

for (const overlap of ['none', 'Logins', 'Tokens']) test(`post-Save Logins remains current despite ${overlap} overlap`, async () => {
  const { page, responses } = await openWebsiteTicks();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    responses['/tokens'] = [];
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=expired]')));
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 'renew', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/renew', r => {
      (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
      return r.fulfill({ body: 'ok' });
    });
    await page.click('#pv details[data-shown="web:expired"] [data-act=web-signin]');
    await page.route('**/connections', async r => {
      started.resolve();
      await release.promise;
      await r.fulfill({ json: [] });
    }, { times: 1 });
    await page.click('#pv [data-act=signin-save]');
    await started.promise;
    const before = await page.evaluate(() => accountOpens);
    await page.evaluate(() => {
      window.blockedReads = [];
      const request = window.fetch;
      window.fetch = (...args) => { window.blockedReads.push(args[0]); return request(...args); };
    });
    await page.evaluate(async overlap => {
      if (overlap === 'Logins') await openLogins();
      if (overlap === 'Tokens') await openTokens();
    }, overlap);
    assert.equal(await page.isDisabled('#pv [data-act=unpv]'), true);
    assert.deepEqual(await page.evaluate(() => window.blockedReads), [], 'blocked opens cannot issue reads');
    release.resolve();
    await page.waitForFunction(() => !pv?.saving);
    assert.equal(await page.textContent('#pv .pvh b'), 'Logins');
    assert.equal(await page.evaluate(() => accountOpens), before, 'blocked opens cannot obsolete the active Save');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isEnabled('#pv input.tick[value="web:expired"]'), true);
  } finally { release.resolve(); await page.close(); }
});

for (const action of ['new-token', 'revoke-token', 'orkey-save', 'service-connect', 'offer-add', 'unoffer', 'site-remove', 'signout-login']) for (const leave of ['Close', 'navigation', 'pending tab']) test(`${action} completion cannot undo ${leave}`, async () => {
  const { page, responses } = await openWebsiteTicks();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const tabStarted = Promise.withResolvers<void>(), tabRelease = Promise.withResolvers<void>();
  const tokens = action.endsWith('token');
  try {
    responses['/tokens'] = [{ id: 'old', name: 'Laptop', created: new Date().toISOString(), expires: '2099-01-01' }];
    responses['/connections'] = [{ name: 'incoming', type: 'service', login: { id: 'incoming', name: 'Incoming' } },
      { name: 'graph', type: 'graph', login: { id: 'm365', name: 'Microsoft 365', scope: ['Mail.Read'] } }];
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    if (tokens) {
      await page.click('#pv [data-act=tokens]');
      await page.waitForSelector('#tname');
    }
    if (action === 'new-token') await page.fill('#tname', 'New laptop');
    if (action === 'orkey-save') {
      await page.click('#pv [data-act=logins-show][data-id=key]');
      await page.fill('#orkey', 'fake-key');
    }
    if (action === 'offer-add' || action === 'unoffer') await page.click('#pv [data-act=logins-show][data-id=m365]');
    if (action === 'offer-add') await page.fill('#offer-add-m365', 'https://files.test/ledger');
    const path = {
      'new-token': '/tokens', 'revoke-token': '/tokens/old', 'orkey-save': '/logins/openrouter', 'service-connect': '/logins/incoming/connect',
      'offer-add': '/logins/m365/offers', unoffer: '/logins/m365/offers/m365%3Amail', 'site-remove': '/logins/sites/approved', 'signout-login': '/logins/web%3Aapproved',
    }[action];
    if (action === 'site-remove' && leave === 'Close') await page.route('**/logins', async r => {
      started.resolve();
      await release.promise;
      await r.fulfill({ json: responses['/logins'] });
    }, { times: 1 });
    await page.route(`**${path}`, async r => {
      if (action === 'site-remove' && leave === 'Close') return r.fulfill({ body: 'ok' });
      started.resolve();
      await release.promise;
      if (action === 'new-token') await r.fulfill({ json: { token: 'fake-token' } });
      else await r.fulfill({ body: 'ok' });
    }, { times: 1 });
    await page.evaluate(action => {
      const id = { 'offer-add': 'm365', unoffer: 'm365:mail', 'site-remove': 'approved', 'signout-login': 'web:approved' }[action];
      window.mutation = onAct(action, document.querySelector(`#pv [data-act="${action}"]${id ? `[data-id="${id}"]` : ''}`));
    }, action);
    if (action === 'site-remove') await page.click('#ask button[value=ok]');
    await started.promise;
    if (leave === 'Close') {
      await page.click('#pv [data-act=unpv]');
      assert.equal(await page.textContent('#pv .pvh b'), 'New task: series credentials');
      await page.uncheck('#autonomous');
      await page.uncheck('#pv input.tick[value="drop:AP/"]');
    }
    if (leave === 'navigation') {
      await page.evaluate(() => { location.hash = '#/w2'; });
      await page.waitForFunction(() => cur.w.id === 'w2' && pv === null);
    }
    if (leave === 'pending tab') {
      await page.route(tokens ? '**/connections' : '**/tokens', async r => {
        tabStarted.resolve();
        await tabRelease.promise;
        await r.fulfill({ json: [] });
      }, { times: 1 });
      await page.evaluate(tokens => { window.newTab = tokens ? openLogins() : openTokens(); }, tokens);
      await tabStarted.promise;
    }
    release.resolve();
    await page.evaluate(() => window.mutation);
    if (leave === 'Close') {
      assert.equal(await page.textContent('#pv .pvh b'), 'New task: series credentials');
      assert.equal(await page.isChecked('#autonomous'), false);
      assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), false);
      assert.equal(await page.textContent('#pv .saved'), '');
    }
    if (leave === 'navigation') assert.equal(await page.evaluate(() => pv), null);
    if (leave === 'pending tab') {
      assert.equal(await page.textContent('#pv .pvh b'), tokens ? 'Tokens' : 'Logins', 'the mutation must not start a competing open');
      tabRelease.resolve();
      await page.evaluate(() => window.newTab);
      assert.equal(await page.textContent('#pv .pvh b'), tokens ? 'Logins' : 'Tokens');
      assert.equal(await page.evaluate(() => pv.back?.settings.kind), 'start');
      await page.click('#pv [data-act=unpv]');
      assert.equal(await page.isChecked('#autonomous'), true);
      assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    }
  } finally { release.resolve(); tabRelease.resolve(); await page.close(); }
});

for (const signout of [false, true]) for (const vpn of [false, true]) test(`fresh setup logins survive ${vpn ? 'VPN' : 'website'} Sign in and Cancel${signout ? ' after sign-out' : ''}`, async () => {
  const { page, responses } = await openWebsiteTicks();
  try {
    if (vpn) {
      (responses['/me'] as { can: string[] }).can.push('vpn');
      responses['/vpns'] = [{ name: 'office', gateway: 'vpn.test', connected: false }];
      await page.evaluate(() => refresh());
    }
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="web:approved"]');
    (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
    await page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    if (signout) {
      await page.route('**/logins/web%3Aapproved', r => {
        responses['/logins'] = (responses['/logins'] as { id: string }[]).filter(l => l.id !== 'web:approved');
        return r.fulfill({ body: 'ok' });
      });
      await page.evaluate(() => onAct('signout-login', document.querySelector('#pv [data-act=signout-login][data-id="web:approved"]')));
    }
    await page.route(vpn ? '**/vpns/office/signins' : '**/logins/web/missing', r => r.fulfill({ json: { id: 'cancel', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.click(vpn ? '#pv [data-act=vpn-signin][data-id=office]' : '#pv details[data-shown="web:missing"] [data-act=web-signin]');
    await page.waitForSelector('#pv [data-act=signin-save]');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isEnabled('#pv input.tick[value="web:expired"]'), true);
    assert.equal(await page.locator('#pv input.tick[value="web:approved"]').count(), signout ? 0 : 1);
    if (!signout) assert.equal(await page.isChecked('#pv input.tick[value="web:approved"]'), true);
  } finally { await page.close(); }
});

for (const action of ['offer-add', 'unoffer', 'site-remove', 'signout-login']) test(`${action} applies its login reread globally and to series consent`, async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const refreshing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    responses['/connections'] = [{ name: 'graph', type: 'graph', login: { id: 'm365', name: 'Microsoft 365', scope: ['Mail.Read'] } }];
    await page.fill('#newcomment', 'Keep the global prompt');
    await page.evaluate(() => { window.promptNode = document.querySelector('#newcomment'); });
    await page.evaluate(() => openSeriesSettings());
    await page.check('#autonomous');
    await page.check('#pv input.tick[value="drop:AP/"]');
    await page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    await page.click('#pv [data-act=logins-show][data-id=m365]');
    if (action === 'offer-add') await page.fill('#offer-add-m365', 'https://files.test/ledger');
    const path = action === 'offer-add' ? '/logins/m365/offers' : action === 'unoffer' ? '/logins/m365/offers/m365%3Amail' : action === 'site-remove' ? '/logins/sites/approved' : '/logins/web%3Aapproved';
    if (action === 'signout-login') await page.route('**/api/instances/i1', async r => {
      refreshing.resolve();
      await release.promise;
      await r.fulfill({ json: responses['/api/instances/i1'] });
    }, { times: 1 });
    await page.route(`**${path}`, r => {
      responses['/logins'] = (responses['/logins'] as { id: string; expired: boolean }[])
        .filter(l => l.id !== 'web:approved').map(l => l.id === 'web:expired' ? { ...l, expired: false } : l);
      if (action === 'site-remove') delete (responses['/logins/sites'] as Record<string, unknown>).approved;
      return r.fulfill({ body: 'ok' });
    });
    await page.evaluate(action => {
      const id = action === 'offer-add' ? 'm365' : action === 'unoffer' ? 'm365:mail' : action === 'site-remove' ? 'approved' : 'web:approved';
      window.mutation = onAct(action, document.querySelector(`#pv [data-act="${action}"][data-id="${id}"]`));
    }, action);
    if (action === 'site-remove') await page.click('#ask button[value=ok]');
    if (action === 'signout-login') await refreshing.promise;
    else await page.evaluate(() => window.mutation);
    assert.equal(await page.evaluate(() => myLogins.find(l => l.id === 'web:expired').expired), false);
    assert.equal(await page.evaluate(() => expired.some(l => l.id === 'web:expired')), false);
    assert.equal(await page.evaluate(() => pv.back.settings.logins.find(l => l.id === 'web:expired').expired), false);
    assert.equal(await page.evaluate(() => pv.back.settings.logins.some(l => l.id === 'web:approved')), false);
    release.resolve();
    await page.evaluate(() => window.mutation);
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.isEnabled('#pv input.tick[value="web:expired"]'), true);
    assert.equal(await page.locator('#pv input.tick[value="web:approved"]').count(), 0);
    assert.equal(await page.isChecked('#pv input.tick[value="drop:AP/"]'), true);
    assert.equal(await page.inputValue('#newcomment'), 'Keep the global prompt');
    assert.equal(await page.evaluate(() => window.promptNode === document.querySelector('#newcomment')), true);
  } finally { release.resolve(); await page.close(); }
});

test('a key Save finishing its refresh cannot label the restored credential draft Saved', async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const refreshing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    await page.check('#autonomous');
    await page.evaluate(() => onAct('website-setup', document.querySelector('#pv [data-act=website-setup][data-id=missing]')));
    await page.route('**/logins/openrouter', r => r.fulfill({ body: 'ok' }));
    await page.route('**/api/instances/i1', async r => {
      refreshing.resolve();
      await release.promise;
      await r.fulfill({ json: responses['/api/instances/i1'] });
    }, { times: 1 });
    await page.evaluate(() => { window.keySave = saveKey(); });
    await refreshing.promise;
    await page.click('#pv [data-act=unpv]');
    release.resolve();
    await page.evaluate(() => window.keySave);
    assert.equal(await page.isChecked('#autonomous'), true);
    assert.equal(await page.textContent('#pv .saved'), '');
  } finally { release.resolve(); await page.close(); }
});

test('a canceled newer login read does not prevent an earlier valid refresh from applying', async () => {
  const { page, responses } = await openWebsiteTicks(true);
  const refreshing = Promise.withResolvers<void>(), refreshRelease = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>(), openRelease = Promise.withResolvers<void>();
  try {
    (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
    await page.route('**/api/instances/i1', async r => {
      refreshing.resolve();
      await refreshRelease.promise;
      await r.fulfill({ json: responses['/api/instances/i1'] });
    }, { times: 1 });
    await page.evaluate(() => { window.oldRefresh = refresh(); });
    await refreshing.promise;
    (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = true;
    await page.route('**/connections', async r => {
      opening.resolve();
      await openRelease.promise;
      await r.fulfill({ json: [] });
    }, { times: 1 });
    await page.evaluate(() => { window.canceledOpen = openLogins(); });
    await opening.promise;
    await page.evaluate(() => closePv());
    refreshRelease.resolve();
    await page.evaluate(() => window.oldRefresh);
    assert.equal(await page.evaluate(() => myLogins.find(l => l.id === 'web:expired').expired), false);
    openRelease.resolve();
    await page.evaluate(() => window.canceledOpen);
    assert.equal(await page.evaluate(() => pv), null);
    assert.equal(await page.evaluate(() => myLogins.find(l => l.id === 'web:expired').expired), false);
  } finally { refreshRelease.resolve(); openRelease.resolve(); await page.close(); }
});

for (const close of ['start-go', 'comment-cell']) test(`${close} cancels a null-origin account load`, async () => {
  const { page, responses } = await openWebsiteTicks(close === 'comment-cell');
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    await page.route('**/logins/sites', async r => {
      started.resolve();
      await release.promise;
      await r.fulfill({ json: responses['/logins/sites'] });
    }, { times: 1 });
    await page.evaluate(() => { window.oldAccount = openLogins(); });
    await started.promise;
    if (close === 'start-go') {
      await page.evaluate(() => onAct('new-task', document.createElement('button')));
      await page.click('#pv [data-act=start-go]');
      await page.waitForFunction(() => pv === null);
    } else {
      await page.evaluate(() => {
        pv = { title: 'Ledger', path: 'working/ledger.xlsx', item: 'sheet', sheets: [{ name: 'Ledger', rows: [['Value']], truncated: false }], sheet: 0 };
        renderPv();
      });
      await page.click('#pv td[data-ref="Ledger!A1"]');
      await page.click('#pvn [data-act=comment-cell]');
    }
    release.resolve();
    await page.evaluate(() => window.oldAccount);
    assert.equal(await page.evaluate(() => pv), null);
  } finally { release.resolve(); await page.close(); }
});

test('a request from Waiting is owner-only and starts without changing target series credentials from another workspace', async () => {
  const { page, requests, series, responses } = await openWebsiteTicks();
  try {
    series.requests.push({ id: 'r1', label: 'Next period', who: person, from: 'alice@demo.test' });
    responses['/api/requests/r1'] = {};
    await page.evaluate(() => { location.hash = '#/w2'; });
    await page.waitForFunction(() => cur.w.id === 'w2');
    await page.evaluate(() => onAct('waiting', document.createElement('button')));
    await page.waitForSelector('#pv [data-act=req-start]');
    await page.click('#pv [data-act=req-start]');
    assert.deepEqual(requests.find(r => r.path === '/api/requests/r1' && r.method === 'POST')!.body, {});
    assert.equal(await page.locator('#pv input.tick').count(), 0, 'request Start never selects credentials');
    series.owner = 'alice@demo.test';
    await page.evaluate(async () => { await refresh(); await onAct('waiting', document.createElement('button')); });
    assert.equal(await page.locator('[data-act=req-start]').count(), 0, 'workspace manager cannot start another owner’s request');
  } finally { await page.close(); }
});

test('non-owner sees view-only strip and text-only Reply solely on qualified answerableAsks questions, while owner quiet checkbox stages comments and uploads', async () => {
  const { page, series, responses, requests } = await openWebsiteTicks(true);
  try {
    const at = series.since, detail = responses['/api/instances/i1'] as {
      log: object[]; owner: { by: string }; waiting: { who: string; seq: number }[];
      starts?: boolean; answerableAsks?: number[];
    };
    detail.starts = true;
    detail.log.push(
      { seq: 2, at, by: 'agent', op: 'comment', thread: 'c2', ask: 'question', to: person, text: 'Can you confirm the accrual?' },
      { seq: 3, at, by: 'agent', op: 'comment', thread: 'c3', ask: 'question', text: 'Owner-only question?' },
    );
    detail.waiting = [{ who: person, seq: 2 }, { who: 'alice@demo.test', seq: 3 }];
    responses['/api/instances/i1/comment'] = 'ok';
    responses['/api/messages'] = 'ok';

    // Owner sees #comment-quiet when data.starts is true and sends quiet: true on BOTH top-level comments and inline replies.
    await page.evaluate(() => refresh());
    await page.waitForSelector('#comment-quiet');
    await page.check('#comment-quiet');
    await page.fill('#newcomment', 'Staged owner note');
    await page.click('.compose [data-act=comment]');
    await page.waitForFunction(() => (document.querySelector('#newcomment') as HTMLTextAreaElement)?.value === '');
    const ownerPost = requests.find(r => r.path === '/api/messages' && r.method === 'POST');
    assert.deepEqual(ownerPost?.body, { instance: 'i1', text: 'Staged owner note', files: [], quiet: true });
    await page.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    await page.fill('#conv .post[data-seq="2"] > .reply textarea', 'Staged owner reply');
    await page.click('#conv .post[data-seq="2"] [data-act=reply-post]');
    await page.waitForFunction(() => !document.querySelector('#conv .post[data-seq="2"] [data-act=reply-post][aria-busy]'));
    assert.ok(requests.some(r => r.path === '/api/messages' && r.method === 'POST' && JSON.stringify(r.body) === JSON.stringify({ instance: 'i1', thread: 'c2', text: 'Staged owner reply', files: [], quiet: true })), 'owner inline reply respects checked Stage without starting a run');

    // Switch to non-owner: view-only compose, read-only reactions, no Add files, and text-only Reply solely on seq 2.
    detail.owner.by = series.owner = 'alice@demo.test';
    detail.answerableAsks = [2];
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#newcomment').count(), 0);
    assert.equal(await page.locator('#conv .compose.view-only [data-act=notes]').isVisible(), true);
    assert.equal(await page.locator('#panes [data-act=add]').count(), 0);
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa button[data-act=react]').count(), 0);
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa span.react').count(), 2);
    assert.equal(await page.locator('#conv .post[data-seq="3"] > .pa [data-act=reply]').count(), 0, 'unaddressed question has no Reply for non-owner');
    await page.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .reply input[type=file]').count(), 0, 'non-owner reply box is text-only');
    await page.fill('#conv .post[data-seq="2"] > .reply textarea', 'Confirmed at 120k');
    await page.click('#conv .post[data-seq="2"] [data-act=reply-post]');
    await page.waitForFunction(() => !document.querySelector('#conv .post[data-seq="2"] [data-act=reply-post][aria-busy]'));
    assert.ok(requests.some(r => r.path === '/api/messages' && r.method === 'POST' && JSON.stringify(r.body) === JSON.stringify({ instance: 'i1', thread: 'c2', text: 'Confirmed at 120k', files: [] })), 'text-only non-owner reply posts cleanly without file input');

    // Withdrawing seq 2 removes Reply controls once not drafting (while drafting holds the conversation still).
    await page.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    await page.fill('#conv .post[data-seq="2"] > .reply textarea', 'Draft before withdraw');
    detail.answerableAsks = [];
    detail.waiting = detail.waiting.filter(w => w.seq !== 2);
    detail.log.push({ seq: 4, at, by: 'agent', op: 'withdraw', thread: 'c2', on: 2, text: 'No longer needed' });
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .reply textarea').inputValue(), 'Draft before withdraw', 'active draft holds conversation still');
    await page.fill('#conv .post[data-seq="2"] > .reply textarea', '');
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .reply').count(), 0, 'withdrawn ask removes obsolete reply box once not drafting');
    assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa [data-act=reply]').count(), 0);
  } finally { await page.close(); }
});

test('Sign in again preserves return context from #needs (with honest autonomous copy) and Waiting on you, and admin Allow confirms global internal hosts', async () => {
  const { page, series, responses, requests } = await openWebsiteTicks(true);
  try {
    const at = series.since;
    responses['/api/instances/i1/trace'] = [];
    const detail = responses['/api/instances/i1'] as {
      log: object[]; owner: { by: string; consent: { autonomous: boolean } }; held?: string[];
    };
    detail.owner.consent = { autonomous: false };
    detail.log.push(
      { seq: 2, at, by: 'server', op: 'run', run: 1, runner: person, authority: { version: 1, owner: person, epoch: 1, workspace: 'w1', logins: ['web:expired'], autonomous: false } },
      { seq: 3, at, by: 'server', op: 'expired', run: 1, login: 'web:expired', name: 'expired', runner: person },
    );
    detail.held = ['web:expired'];
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 's-ret', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/s-ret', r => {
      if (r.request().method() === 'POST') {
        (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = false;
        detail.held = [];
      }
      return r.fulfill({ json: {} });
    });

    await page.evaluate(() => refresh());
    await page.waitForSelector('#needs:not([hidden])');
    assert.match(await page.innerText('#needs'), /sign in again, then comment or wake this instance to resume/);
    await page.click('#lh button:has-text("Audit")');
    await page.waitForSelector('#audit .e');
    assert.match(await page.innerText('#audit'), /Needs you to sign in to expired again; then the owner comments or wakes the instance to resume/);

    await page.click('#needs [data-act=web-signin][data-id=expired]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForFunction(() => pv === null);
    await page.getByText('Login saved — comment or wake the instance to resume').waitFor();

    // Flip expired back on, test autonomous=true + Waiting on you return context
    (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = true;
    detail.owner.consent = { autonomous: true };
    (detail.log[1] as { authority: { autonomous: boolean } }).authority.autonomous = true;
    detail.held = ['web:expired'];
    await page.evaluate(() => refresh());
    assert.match(await page.innerText('#needs'), /this instance resumes automatically once you save a new one/);
    await page.click('#needs [data-act=web-signin][data-id=expired]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForFunction(() => pv === null);
    await page.getByText('Login saved — instance resumes automatically').waitFor();

    // Waiting on you return context + global internal host Allow confirmation
    (responses['/logins'] as { id: string; expired: boolean }[]).find(l => l.id === 'web:expired')!.expired = true;
    (responses['/me'] as { role: string }).role = 'admin';
    responses['/api/status'] = {
      refused: [{ run: 1, login: 'bob@demo.test', site: 'portal', host: 'intra.corp.local', verdict: 'internal', count: 1, inst: 'i1', why: 'It is at an internal address.' }],
    };
    await page.route('**/logins/web/portal/hosts?*', r => {
      responses['/api/status'] = { refused: [] };
      return r.fulfill({ body: 'ok' });
    });
    await page.evaluate(() => refresh());
    await page.click('[data-act=waiting]');
    await page.click('#pv [data-act=web-signin][data-id=expired]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForFunction(() => pv?.settings?.kind === 'waiting');
    assert.equal(await page.textContent('#pv .pvh b'), 'Waiting on you');

    await page.click('[data-act=allow-host][data-host="intra.corp.local"]');
    assert.match(await page.locator('#ask').innerText(), /Allow internal host intra\.corp\.local\?[\s\S]*all users' websites[\s\S]*\.rf\/internal\.json/);
    const allowReq = page.waitForRequest(r => r.url().includes('/logins/web/portal/hosts?person=bob%40demo.test') && r.method() === 'POST');
    await page.click('#ask button:text-is("Allow for all users")');
    assert.deepEqual((await allowReq).postDataJSON(), { host: 'intra.corp.local', allowInternal: true });

    // Waiting high-verdict host whose DNS changed to internal: 409 opens global confirmation dialog, then retries with allowInternal:true
    responses['/api/status'] = {
      refused: [{ run: 1, login: 'bob@demo.test', site: 'portal', host: 'rebound.corp.local', verdict: 'high', count: 1, inst: 'i1', why: 'High risk.' }],
    };
    const reboundPayloads: any[] = [];
    await page.unroute('**/logins/web/portal/hosts?*');
    await page.route('**/logins/web/portal/hosts?*', r => {
      const body = r.request().postDataJSON();
      reboundPayloads.push(body);
      if (!body.allowInternal) {
        return r.fulfill({ status: 409, body: 'rebound.corp.local resolves to an internal address; confirm global internal access to allow it for all users' });
      }
      responses['/api/status'] = { refused: [] };
      return r.fulfill({ body: 'ok' });
    });
    await page.evaluate(() => refresh().then(() => renderPv()));
    await page.click('[data-act=allow-host][data-host="rebound.corp.local"]');
    await page.locator('#ask[open]').getByText('rebound.corp.local', { exact: false }).first().waitFor();
    assert.match(await page.locator('#ask').innerText(), /Allow internal host rebound\.corp\.local\?[\s\S]*all users' websites/);
    await page.click('#ask button:text-is("Allow for all users")');
    await page.waitForFunction(() => refused.length === 0);
    assert.deepEqual(reboundPayloads, [
      { host: 'rebound.corp.local', allowInternal: false },
      { host: 'rebound.corp.local', allowInternal: true },
    ]);
  } finally { await page.close(); }
});

test('website Settings inline edit, Allowed hosts disclosure with Block host and non-pass checks, and ticksHtml inline setup links', async () => {
  const { page, responses } = await openWebsiteTicks();
  try {
    responses['/logins/sites'] = {
      portal: {
        url: 'https://portal.test/login',
        hosts: ['cdn.portal.test'],
        keepalive: '/app',
        every: 15,
        checks: {
          'cdn.portal.test': { verdict: 'pass', why: 'Its CDN.' },
          'tracker.bad.test': { verdict: 'refused', why: 'Advertising tracker.' },
          'share.risk.test': { verdict: 'high', why: 'Public file host.' },
          '10.2.3.4': { verdict: 'internal', why: 'Internal subnet.' },
        },
        profile: { what: 'Portal.', category: 'company', risk: 'low', flags: [] },
      },
    };
    await page.route('**/logins/sites/portal', async r => {
      const body = r.request().postDataJSON() as { url?: string };
      if (body.url?.includes('logout')) return r.fulfill({ status: 400, body: 'url: this looks like a sign-out link' });
      (responses['/logins/sites'] as any).portal.url = body.url;
      return r.fulfill({ json: 'ok' });
    });

    await page.click('#sidefoot [data-act=logins]');
    await page.click('details[data-shown="web:portal"] > summary');
    await page.click('details[data-shown="site-hosts:portal"] > summary');
    const hostsText = await page.locator('details[data-shown="site-hosts:portal"]').innerText();
    assert.match(hostsText, /Allowed hosts \(1\)/);
    assert.match(hostsText, /Reaches cdn\.portal\.test: Its CDN\./);
    assert.equal(await page.locator('details[data-shown="site-hosts:portal"] [data-act=host-remove]').innerText(), 'Block host');
    assert.match(hostsText, /Blocked: tracker\.bad\.test — Advertising tracker\./);
    assert.match(hostsText, /High-risk: share\.risk\.test — Public file host\./);
    assert.match(hostsText, /Internal: 10\.2\.3\.4 — Internal subnet\./);

    await page.click('details[data-shown="site-settings:portal"] > summary');
    await page.fill('#site-url-portal', 'https://portal.test/logout');
    await page.click('[data-act=site-save][data-id=portal]');
    await page.locator('#site-err-portal', { hasText: 'sign-out link' }).waitFor();

    await page.fill('#site-url-portal', 'https://portal.test/jde/E1Menu.maf');
    await page.click('[data-act=site-save][data-id=portal]');
    await page.waitForSelector('#pv .saved:text-is("Saved")');
    assert.match(await page.locator('details[data-shown="web:portal"]').innerText(), /https:\/\/portal\.test\/jde\/E1Menu\.maf/);
    await page.click('#pv [data-act=unpv]');

    await page.evaluate(() => onAct('new-task', document.createElement('button')));
    const missingRow = page.locator('#pv .tickrow:has(input[value="web:missing"])');
    assert.equal(await missingRow.locator('[data-act=website-setup]').innerText(), 'Set up →');
    assert.equal(await page.locator('#pv a[data-act=logins]').innerText(), 'Manage logins & websites →');
  } finally { await page.close(); }
});

test('Series Settings preserves expired m365 and databricks credentials across Save, Set up ->, and inline Sign in again while New task unticks them', async () => {
  const { page, requests, responses, series } = await openWebsiteTicks();
  try {
    const logins = responses['/logins'] as Array<{ id: string; name: string; kind: string; since: string; expired: boolean; missing: string[]; offers: { id: string; name: string }[] }>;
    const m365 = logins.find(l => l.id === 'm365')!;
    m365.expired = true;
    logins.push({
      id: 'adb',
      name: 'Databricks adb',
      kind: 'databricks',
      since: '',
      expired: true,
      missing: [],
      offers: [{ id: 'adb:adb-1.azuredatabricks.net/wh1', name: 'Warehouse Finance' }],
    });

    // 1. New task (preserveExpired = false) keeps expired m365 and databricks unticked even when passed in initial selection
    await page.evaluate(() => openStart('New task: series credentials', 'Start', () => {}, '', ['m365:mail', 'm365:files', 'adb:adb-1.azuredatabricks.net/wh1', 'web:expired']));
    assert.equal(await page.isChecked('#pv details.tgroup .tickall'), false);
    assert.equal(await page.locator('#pv details.tgroup').getAttribute('open'), null);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), false);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:files"]'), false);
    assert.equal(await page.isChecked('#pv input.tick[value="adb:adb-1.azuredatabricks.net/wh1"]'), false);
    await page.click('#pv [data-act=unpv]');

    // 2. Series Settings with partial expired m365 + expired databricks + expired approved website
    Object.assign(series, {
      consent: {
        ...series.consent,
        logins: ['m365:mail', 'adb:adb-1.azuredatabricks.net/wh1', 'web:expired'],
        autonomous: true,
      },
    });
    await page.evaluate(async () => { await refresh(); await openSeriesSettings(); });
    assert.notEqual(await page.locator('#pv details.tgroup').getAttribute('open'), null, 'partial expired m365 expands .tgroup');
    assert.equal(await page.isChecked('#pv details.tgroup .tickall'), false);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:files"]'), false);
    assert.equal(await page.isChecked('#pv input.tick[value="adb:adb-1.azuredatabricks.net/wh1"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="web:expired"]'), true);

    // Clicking Set up -> preserves expired m365 and databricks across setup and return
    const missing = page.locator('#pv .tickrow:has(input[value="web:missing"])');
    await missing.locator('[data-act=info]').click();
    await missing.locator('[data-act=website-setup]').click();
    await page.waitForSelector('#pv details[data-shown="web:missing"][open]');
    await page.click('#pv [data-act=unpv]');
    assert.notEqual(await page.locator('#pv details.tgroup').getAttribute('open'), null);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="adb:adb-1.azuredatabricks.net/wh1"]'), true);

    // Clicking inline Sign in again (data-return="series") preserves expired m365 and databricks across renewal and return
    await page.route('**/logins/web/expired', r => r.fulfill({ json: { id: 'reauth-series', expires: new Date(Date.now() + 600_000).toISOString() } }));
    await page.route('**/signins/reauth-series', r => {
      if (r.request().method() === 'POST') logins.find(l => l.id === 'web:expired')!.expired = false;
      return r.fulfill({ json: {} });
    });
    await page.click('#pv .tickrow:has(input[value="web:expired"]) [data-act=web-signin]');
    await page.click('#pv [data-act=signin-save]');
    await page.waitForFunction(() => pv?.settings?.kind === 'series');
    assert.notEqual(await page.locator('#pv details.tgroup').getAttribute('open'), null);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="adb:adb-1.azuredatabricks.net/wh1"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="web:expired"]'), true);

    // Save series credentials submits all preserved expired m365 and databricks offers
    await page.click('#pv [data-act=series-credentials]');
    await page.waitForSelector('#pv .saved:text-is("Saved")');
    const saves = requests.filter(r => r.path === '/api/series/s1/credentials' && r.method === 'PUT');
    assert.deepEqual(saves.at(-1)!.body, {
      logins: ['m365:mail', 'adb:adb-1.azuredatabricks.net/wh1', 'web:expired'],
      autonomous: true,
      expectedEpoch: 1,
    });

    // 3. Series Settings with ALL expired m365 offers ticked keeps .tickall checked and submits all m365 offers
    Object.assign(series, {
      consent: {
        ...series.consent,
        logins: ['m365:mail', 'm365:files', 'adb:adb-1.azuredatabricks.net/wh1'],
        autonomous: false,
      },
    });
    await page.evaluate(async () => { await refresh(); await openSeriesSettings(); });
    assert.equal(await page.isChecked('#pv details.tgroup .tickall'), true, 'full expired m365 selection checks .tickall');
    assert.equal(await page.isChecked('#pv input.tick[value="m365:mail"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="m365:files"]'), true);
    assert.equal(await page.isChecked('#pv input.tick[value="adb:adb-1.azuredatabricks.net/wh1"]'), true);
    await page.click('#pv [data-act=series-credentials]');
    await page.waitForSelector('#pv .saved:text-is("Saved")');
    const fullSaves = requests.filter(r => r.path === '/api/series/s1/credentials' && r.method === 'PUT');
    assert.deepEqual(fullSaves.at(-1)!.body, {
      logins: ['m365:mail', 'm365:files', 'adb:adb-1.azuredatabricks.net/wh1'],
      autonomous: false,
      expectedEpoch: 1,
    });
  } finally { await page.close(); }
});
