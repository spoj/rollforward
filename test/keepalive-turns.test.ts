import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedCatalogSites } from './catalog-fixture.ts';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { logins, personDir, saveLogin } from '../src/logins.ts';

// Keepalive turns against a stand-in browser service whose page takes `pageMs` to answer, fails for the hosts in `failing` as a page
// that never finished loading does, and shows `shown` where set; it counts the browsers open at once.
let pageMs = 0, open = 0, most = 0, n = 0, shown: { url: string; password: boolean } | undefined;
let closeStateOverride: unknown = undefined, closeLogOverride: unknown[] = [];
const failing = new Set<string>(), sessions = new Map<string, string>(), turns: string[] = [];
const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));
const service = createServer(async (req, res) => {
  const raw = Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString(), body = raw ? JSON.parse(raw) : undefined;
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && req.url === '/capabilities') {
    return void res.end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'POST') {
    const id = `s${++n}`;
    sessions.set(id, body.site.start_url);
    turns.push(body.state.cookies[0].value);
    most = Math.max(most, ++open);
    return void res.end(JSON.stringify({ id }));
  }
  const id = req.url!.split('/')[2], url = sessions.get(id)!;
  if (req.method === 'DELETE') {
    open--;
    const st = closeStateOverride !== undefined ? closeStateOverride : { cookies: [{ domain: new URL(url).hostname, value: 'refreshed' }], origins: [] };
    return void res.end(JSON.stringify({ state: st, log: closeLogOverride }));
  }
  await sleep(pageMs);
  if (failing.has(new URL(url).hostname)) return void res.writeHead(500).end(JSON.stringify({ error: 'page.waitForLoadState: Timeout 30000ms exceeded.' }));
  res.end(JSON.stringify(shown ?? { url, password: false }));
});
await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
Object.assign(process.env, { RF_BROWSER_URL: `http://127.0.0.1:${(service.address() as { port: number }).port}`, RF_BROWSER_KEY: 'fake-browser' });
const { keepAlive, probeCapabilities } = await import('../src/browsers.ts');
await probeCapabilities();
after(() => new Promise<void>(ok => service.close(() => ok())));

let root = '';
beforeEach(t => {
  root = mkdtempSync(join(tmpdir(), 'rf-keepalive-turns-'));
  initSystem(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [], members: [] } }, series: {} });
  [pageMs, open, most, shown] = [0, 0, 0, undefined];
  closeStateOverride = undefined;
  closeLogOverride = [];
  failing.clear();
  turns.length = 0;
  t.after(() => rmSync(root, { recursive: true, force: true }));
});

// People each keeping their login to the website `e1` at `url` alive for a week from `at`, granted keepalive and approved to use it.
function keeping(people: string[], at: number, url = 'https://e1.synthetic.test/jde/E1Menu.maf') {
  writeJson('users.json', Object.fromEntries(people.map(p => [p, { role: 'user' }])));
  writeJson('capabilities.json', { keepalive: people });
  writeJson('grants.json', Object.fromEntries(people.map(p => [p, { workspace: 'w', person: p, site: 'e1', at: '', reason: 'work', state: 'approved' }])));
  seedCatalogSites({ e1: { url, hosts: [], writeback: true, added: '' } });
  for (const p of people) {
    saveLogin(p, { id: 'web:e1', kind: 'website', name: 'e1', since: new Date(at).toISOString(), keepalive: new Date(at + 7 * 86_400_000).toISOString(), offers: [{ id: 'web:e1', name: 'e1' }] }, JSON.stringify({ cookies: [{ domain: 'e1.synthetic.test', value: p }], origins: [] }));
  }
}
const people = (tag: string, count: number) => Array.from({ length: count }, (_, i) => `${tag}${i}@synthetic.test`);

test('keepalive turns run side by side, at most 8 at once, so a slow website does not stretch a round past its sessions', async () => {
  const at = Date.now(), all = people('side', 10);
  keeping(all, at);
  pageMs = 150;
  const started = Date.now();
  await keepAlive(new Date(at));
  assert.deepEqual(turns.toSorted(), all.toSorted(), 'everyone kept alive in the one sweep');
  assert.equal(most, 8, 'eight browsers at once, no more');
  assert.ok(Date.now() - started < 10 * pageMs, `side by side, not one after another (${Date.now() - started} ms)`);
});

test('a keepalive turn that fails is tried again 2 minutes later, not a whole round later, and one that succeeds waits its every', async () => {
  const at = Date.now() + 86_400_000, [p] = people('retry', 1), min = 60_000;
  keeping([p], at);
  failing.add('e1.synthetic.test');
  await keepAlive(new Date(at));
  assert.equal(turns.length, 1);
  await keepAlive(new Date(at + 1 * min));
  assert.equal(turns.length, 1, 'not again at once');
  failing.clear();
  await keepAlive(new Date(at + 2 * min));
  assert.equal(turns.length, 2, 'again 2 minutes after it failed');
  await keepAlive(new Date(at + 4 * min));
  assert.equal(turns.length, 2, 'kept alive, it waits 10 minutes');
  await keepAlive(new Date(at + 12 * min));
  assert.equal(turns.length, 3);
});

test('a keepalive turn that finds the login signed out says so in the server output, without the page address beyond its path', async t => {
  const at = Date.now() + 2 * 86_400_000, [p] = people('expired', 1), said: string[] = [];
  keeping([p], at);
  t.mock.method(console, 'log', (...x: unknown[]) => { said.push(x.join(' ')); });
  t.mock.method(console, 'error', (...x: unknown[]) => { said.push(x.join(' ')); });
  shown = { url: 'https://e1.synthetic.test/jde/E1Menu.maf?jdeLoginAction=LOGOUT&RID=c22583454cc1f0c6', password: true };
  await keepAlive(new Date(at));
  assert.equal(logins(p).find(l => l.id === 'web:e1')!.expired, true);
  const line = said.find(s => s.includes(`${p}'s login to e1`));
  assert.ok(line, `logged: ${JSON.stringify(said)}`);
  assert.match(line, /expired/);
  assert.match(line, /https:\/\/e1\.synthetic\.test\/jde\/E1Menu\.maf/);
  assert.doesNotMatch(line, /RID|c22583454cc1f0c6/);
});

test('keepAlive treats null snapshot on healthy page as retryable, catches intermediate logout redirect, and redacts matrix jsessionid in expiry logs (R2-S3-03/06/07)', async t => {
  const at = Date.now() + 2 * 86_400_000, [p1, p2, p3] = people('r2', 3), said: string[] = [];
  t.mock.method(console, 'log', (...x: unknown[]) => { said.push(x.join(' ')); });
  t.mock.method(console, 'error', (...x: unknown[]) => { said.push(x.join(' ')); });

  // 1. Healthy page + state:null (snapshot timeout) must NOT expire login
  keeping([p1], at);
  closeStateOverride = null;
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(p1).find(l => l.id === 'web:e1')!.expired, undefined, 'null snapshot on healthy page must not expire login');

  // 2. Intermediate /logout redirect in close log expires login even if final page looks benign
  keeping([p2], at);
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'lang', value: 'en' }], origins: [] };
  closeLogOverride = [
    { method: 'GET', url: 'https://e1.synthetic.test/logout', status: 302, dest: 'document' },
    { method: 'GET', url: 'https://e1.synthetic.test/welcome', status: 200, dest: 'document' },
  ];
  shown = { url: 'https://e1.synthetic.test/welcome', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(p2).find(l => l.id === 'web:e1')!.expired, true, 'intermediate logout navigation must expire login');

  // 3. Matrix ;jsessionid= and ASP.NET cookieless /(S(...))/ in redirect pathname are redacted in server expiry log
  keeping([p3], at);
  closeLogOverride = [];
  shown = { url: 'https://e1.synthetic.test/login;jsessionid=MATRIX_SESS_999', password: true };
  await keepAlive(new Date(at));
  assert.equal(logins(p3).find(l => l.id === 'web:e1')!.expired, true);
  const line = said.find(s => s.includes(`${p3}'s login to e1`));
  assert.ok(line);
  assert.doesNotMatch(line, /MATRIX_SESS_999/);
  assert.match(line, / at \[REDACTED\]$/, 'suppress the whole authentication URL');
});

test('Round 3 keepAlive hardening: state:null schedules 2m failure retry, logout=<bool> never falsely expires, logoutNav:true expires, and cookieless session path is redacted', async t => {
  const min = 60_000;
  const at = Date.now() + 2 * 86_400_000;
  const [pRetry, pSafeBool, pLogoutNav, pCookieless] = people('r3', 4);
  const said: string[] = [];
  t.mock.method(console, 'log', (...x: unknown[]) => { said.push(x.join(' ')); });
  t.mock.method(console, 'error', (...x: unknown[]) => { said.push(x.join(' ')); });

  // 1. Healthy page + state:null preserves login AND retries at +2m instead of waiting 10m
  keeping([pRetry], at);
  turns.length = 0;
  closeStateOverride = null;
  closeLogOverride = [];
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at));
  assert.equal(turns.length, 1);
  assert.equal(logins(pRetry).find(l => l.id === 'web:e1')!.expired, undefined);
  await keepAlive(new Date(at + 1 * min));
  assert.equal(turns.length, 1, 'not retried before 2m');
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'sid', value: 'fresh' }], origins: [] };
  await keepAlive(new Date(at + 2 * min));
  assert.equal(turns.length, 2, 'retried after 2m failure retry window');
  assert.equal(logins(pRetry).find(l => l.id === 'web:e1')!.expired, undefined);

  // 2. Redacted query logout=<bool> in closeLog does NOT falsely expire login
  keeping([pSafeBool], at);
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'sid', value: 'ok' }], origins: [] };
  closeLogOverride = [{ method: 'GET', url: 'https://e1.synthetic.test/home?logout=<bool>', status: 200, dest: 'document' }];
  shown = { url: 'https://e1.synthetic.test/home?logout=false', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(pSafeBool).find(l => l.id === 'web:e1')!.expired, undefined, 'logout=<bool> must not trigger false expiry');

  // 3. Intermediate query-based logout navigation flagged logoutNav:true DOES expire login even when URL is templated
  keeping([pLogoutNav], at);
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'lang', value: 'en' }], origins: [] };
  closeLogOverride = [
    { method: 'GET', url: 'https://e1.synthetic.test/jde/E1Menu.maf?jdeowpAction=<str>', status: 302, dest: 'document', logoutNav: true },
    { method: 'GET', url: 'https://e1.synthetic.test/jde/home', status: 200, dest: 'document' },
  ];
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(pLogoutNav).find(l => l.id === 'web:e1')!.expired, true, 'logoutNav:true must expire login');

  // 4. ASP.NET cookieless session ID (single and compound) in pathname is redacted in expiry log
  keeping([pCookieless], at);
  closeLogOverride = [];
  shown = { url: 'https://e1.synthetic.test/(X(1)S(lit3py55t21z5v55vlm25s55))/login.aspx', password: true };
  await keepAlive(new Date(at));
  assert.equal(logins(pCookieless).find(l => l.id === 'web:e1')!.expired, true);
  const cookielessLine = said.find(s => s.includes(`${pCookieless}'s login to e1`));
  assert.ok(cookielessLine);
  assert.doesNotMatch(cookielessLine, /lit3py55t21z5v55vlm25s55/);
  assert.match(cookielessLine, / at \[REDACTED\]$/, 'suppress the whole authentication URL');

  // 5. Blocked/not_dispatched logout entry does NOT expire a healthy login
  const [pBlocked] = people('r4blk', 1);
  keeping([pBlocked], at);
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'sid', value: 'ok' }], origins: [] };
  closeLogOverride = [
    { method: 'GET', url: 'https://other.test/logout', status: 403, dest: 'document', blocked: 'host not on the list', dispatch: 'not_dispatched', logoutNav: true },
  ];
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(pBlocked).find(l => l.id === 'web:e1')!.expired, undefined, 'blocked/not_dispatched logout must not expire healthy login');

  // 6. Round 5: v2 missing-dest non-navigation logout (no logoutNav), dispatch:'unknown', and proxy-blocked final logout page all preserve healthy login
  const [pCors, pUnknown, pBlockedFinal] = people('r5ka', 3);
  keeping([pCors, pUnknown, pBlockedFinal], at);
  closeStateOverride = { cookies: [{ domain: 'e1.synthetic.test', name: 'sid', value: 'ok' }], origins: [] };

  closeLogOverride = [{ method: 'GET', url: 'https://e1.synthetic.test/logout', status: 200, extractorV: 2 }];
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at));
  assert.equal(logins(pCors).find(l => l.id === 'web:e1')!.expired, undefined, 'v2 entry without logoutNav must not expire via missing-dest fallback');

  // Re-arm pUnknown & pBlockedFinal at future time so each gets its own closeLogOverride
  const at2 = '2027-01-01T00:20:00Z';
  closeLogOverride = [{ method: 'GET', url: 'https://e1.synthetic.test/logout', status: 0, dest: 'document', dispatch: 'unknown', logoutNav: true }];
  shown = { url: 'https://e1.synthetic.test/jde/home', password: false };
  await keepAlive(new Date(at2));
  assert.equal(logins(pUnknown).find(l => l.id === 'web:e1')!.expired, undefined, 'dispatch:unknown must not expire healthy login');

  const at3 = '2027-01-01T00:40:00Z';
  closeLogOverride = [{ method: 'GET', url: 'https://e1.synthetic.test/logout', status: 403, dest: 'document', blocked: 'blocked by policy', dispatch: 'not_dispatched' }];
  shown = { url: 'https://e1.synthetic.test/logout', password: false };
  await keepAlive(new Date(at3));
  assert.equal(logins(pBlockedFinal).find(l => l.id === 'web:e1')!.expired, undefined, 'proxy-blocked same-origin final logout page must not expire healthy login');
});
