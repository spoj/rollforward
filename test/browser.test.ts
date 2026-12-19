import { after, before, describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { Browsers, files, probeCapabilities, readBrowserAudit } from '../src/browsers.ts';
import { authority, secret } from '../src/logins.ts';
import { serveSandboxes } from '../src/sandbox.ts';
import { instance, openStore } from '../src/store.ts';
import { initSystem } from '../src/system.ts';
import { filesOf, standIns } from './push.ts';
import { idp } from './idp.ts';

// Website logins and a run's browser, through the browser service (RF_BROWSER_URL and RF_BROWSER_KEY, else skipped), on a
// self-signed HTTPS portal (test service: NODE_TLS_REJECT_UNAUTHORIZED=0) behind a sign-in that, as Retail Link's, needs a token its page never sends: a person signs in in the live view
// the server passes through, and a run's browser starts from that login, counts its writes, takes and gives files, and hands the
// login back refreshed.
const app = join(import.meta.dirname, '..'), ADMIN = 'admin@demo.test', BOB = 'bob@demo.test', TICK = 'web:portal';
const tmp = mkdtempSync(join(tmpdir(), 'rf-browser-')), root = join(tmp, 'data');
after(() => rmSync(tmp, { recursive: true, force: true }));
const seen: string[] = [];
let portal: Server, origin = '', proc: ChildProcess, base = '', admin = '', bob = '', visits = 0, uploaded = 0, entra: Awaited<ReturnType<typeof idp>>;

const call = (method: string, path: string, body?: unknown, cookie = admin) => fetch(base + path, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
async function ok(method: string, path: string, body?: unknown) {
  const res = await call(method, path, body);
  if (res.status !== 200) assert.fail(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res;
}
const login = async (email: string) => (await entra.signIn(base, email)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
const text = async (req: IncomingMessage) => Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString();
const view = (id: string) => `${base.replace('http', 'ws')}/signins/${id}/view/drive`;
const openSignIn = async (): Promise<{ id: string; expires: string }> => (await ok('POST', '/logins/web/portal', { header: 'jwt-1' })).json();
async function finishSignIn(id: string) {
  const person = await chromium.connectOverCDP(view(id), { headers: { cookie: admin, origin: base } });
  try {
    const page = person.contexts()[0].pages()[0];
    await page.fill('input[name=user]', 'alice');
    await page.fill('input[name=pass]', 'pw');
    await page.click('button');
    await page.waitForURL('**/invoices');
  } finally { await person.close(); }
  await ok('POST', `/signins/${id}`);
}

function standIn(): Server {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=portal', '-days', '1', '-keyout', join(tmp, 'portal.key'), '-out', join(tmp, 'portal.pem')], { stdio: 'ignore' });
  return createSecureServer({ key: readFileSync(join(tmp, 'portal.key')), cert: readFileSync(join(tmp, 'portal.pem')) }, async (req, res) => {
    const u = new URL(req.url!, 'http://x'), signedIn = /\bsid=s1\b/.test(req.headers.cookie ?? '');
    const page = (title: string, body = '') => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>${title}</title><h1>${title}</h1>${body}`);
    seen.push(`${req.method} ${u.pathname}${req.headers['x-bot-token'] ? ` with ${req.headers['x-bot-token']}` : ''}`);
    if (u.pathname === '/login' && req.method === 'POST') {
      const f = new URLSearchParams(await text(req));
      if (f.get('user') !== 'alice' || f.get('pass') !== 'pw' || req.headers['x-bot-token'] !== 'jwt-1') return page('Wrong');
      return void res.writeHead(302, { location: '/invoices', 'set-cookie': 'sid=s1; Path=/; Max-Age=86400' }).end();
    }
    if (!signedIn) return page('Sign in', '<form method="post" action="/login"><input name="user"><input name="pass" type="password"><button>Sign in</button></form>');
    if (u.pathname === '/invoices') {
      res.setHeader('set-cookie', `visits=${++visits}; Path=/; Max-Age=86400`);
      return page('Invoices', '<a href="/export.csv">Export</a>');
    }
    if (u.pathname === '/upload' && req.method === 'POST') {
      uploaded = 0;
      for await (const c of req) uploaded += (c as Buffer).length;
      return page(`Got ${uploaded}`);
    }
    if (u.pathname === '/upload') return page('Upload', '<form method="post" enctype="multipart/form-data" action="/upload"><input type="file" name="f"><button>Send</button></form>');
    if (u.pathname === '/export.csv') return void res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="invoices.csv"' }).end('no,amount\n1,10\n');
    page(`${req.method} ${u.pathname}`);
  });
}

test("a path in a session's browser stays inside that session, never reaching the service's other calls", () => {
  for (const path of ['../../../sessions', 'downloads\\..\\..\\s2\\files\\pay.csv', './x']) assert.throws(() => files('s1', path), /a path without \. or \.\. in it/);
  assert.equal(files('s1', 'downloads/%2e%2e/out.txt'), '/sessions/s1/files/downloads/%252e%252e/out.txt');
});

describe('website logins', { skip: !process.env.RF_BROWSER_URL && 'needs the browser service: RF_BROWSER_URL and RF_BROWSER_KEY' }, () => {
  before(async () => {
    portal = standIn();
    // At this machine's address on its network, an intranet's to the browser service, as no website reaches a loopback address.
    const here = Object.values(networkInterfaces()).flat().find(a => a!.family === 'IPv4' && !a!.internal)!.address;
    await new Promise<void>(ok => portal.listen(0, here, ok));
    origin = `https://${here}:${(portal.address() as { port: number }).port}`;
    const probe = createServer();
    await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(probe.address() as { port: number }).port}`;
    await new Promise(ok => probe.close(ok));
    mkdirSync(join(tmp, 'home'));
    entra = await idp();
    proc = spawn(process.execPath, [join(app, 'src', 'server.ts'), root, new URL(base).port], {
      env: { ...process.env, HOME: join(tmp, 'home'), RF_SCRATCH: join(tmp, 'scratch'), ...entra.env(base), RF_ADMINS: ADMIN, OPENROUTER_API_KEY: '', EXA_API_KEY: '' }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((ok, fail) => {
      proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok(null));
      proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
    });
    [admin, bob] = [await login(ADMIN), await login(BOB)];
    assert.equal((await call('POST', '/skills/portal/versions', { files: filesOf(join(standIns, 'portal')) })).status, 200);
    assert.equal((await call('POST', '/websites', { name: 'portal', url: `${origin}/login`, header: 'x-bot-token' })).status, 200);
    assert.equal((await call('PATCH', '/websites/portal', { internal: true })).status, 200);
  });

  after(async () => {
    if (proc?.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
    }
    portal?.close();
    entra?.close();
  });

  test("a person signs in in the live view on the Logins page, and their login is that browser's state", async () => {
    assert.equal((await (await call('GET', '/logins/sites')).json()).portal.url, `${origin}/login`, 'Logins lists deployment websites');
    assert.equal((await (await call('GET', '/logins/sites', undefined, bob)).json()).portal.url, `${origin}/login`, 'deployment websites are visible to every signed-in user');
    const at = Date.now(), { id, expires } = await openSignIn();
    assert.ok(Date.parse(expires) >= at + 590_000 && Date.parse(expires) <= Date.now() + 600_000, 'the server gives the short sign-in deadline');
    assert.equal((await call('GET', '/logins/web/portal/refused')).status, 404);
    assert.match(await (await call('GET', `/signins/${id}/view`)).text(), /Take control/);
    assert.equal((await call('GET', `/signins/${id}/view`, undefined, bob)).status, 404, "nobody else's sign-in");
    await assert.rejects(chromium.connectOverCDP(view(id), { headers: { cookie: bob, origin: base } }), /404/);
    assert.equal(await (await call('POST', `/signins/${id}`)).text(), 'Sign in to the website first, then click Save login.', 'nothing to save before the person signs in');
    await finishSignIn(id);
    const logins = await (await call('GET', '/logins')).json();
    assert.deepEqual(logins.map((l: { id: string; kind: string; offers: { id: string }[] }) => [l.id, l.kind, l.offers.map(o => o.id)]), [['web:portal', 'website', ['web:portal']]]);
    assert.equal((await call('POST', `/signins/${id}`)).status, 404, 'a sign-in ends once');
    assert.ok(seen.includes('POST /login with jwt-1'), "the token went with the sign-in, which the page's own requests lack");
  });

  describe('run browsers', () => {
    let series: string, untickedId: string, invoicesId: string, uploadId: string, relay: Server, relayUrl: string;
    const runs = new Map<string, Browsers>();
    const credentials = (logins: string[], cookie = admin) => call('PUT', `/api/series/${series}/credentials`, { logins, autonomous: false }, cookie);
    const savedVisits = () => JSON.parse(secret(ADMIN, TICK)).cookies.find((c: { name: string }) => c.name === 'visits').value;

    before(async () => {
      await finishSignIn((await openSignIn()).id);
      const { id: workspace } = await (await ok('POST', '/api/workspaces', { name: 'Portal work' })).json();
      await ok('PUT', `/api/workspaces/${workspace}`, { add: BOB, as: 'member' });
      const grant = await (await ok('POST', '/grants', { workspace, site: 'portal', reason: 'Pull invoices.' })).json();
      assert.ok(grant.id);
      assert.equal(grant.state, 'approved', 'a workspace owner asking for their own grant is approved at once');
      ({ id: series } = await (await ok('POST', '/api/series', { workspace, name: 'Invoices', logins: [], autonomous: false })).json());
      const period = async (label: string): Promise<string> => (await (await ok('POST', `/api/series/${series}`, { label, quiet: true })).json()).id;
      [untickedId, invoicesId, uploadId] = [await period('No tick'), await period('Invoices'), await period('Upload')];

      initSystem(root);
      openStore(root);
      assert.equal((await probeCapabilities()).sessionsV4, true, 'use the real v4 browser service');
      const unexpected = () => assert.fail('this fixture uses only the run browser relay');
      relay = serveSandboxes({
        agent: unexpected,
        run(token) {
          const b = runs.get(token);
          return b && { browsers: () => b, intercepts: unexpected, egress: unexpected, call: unexpected };
        },
      });
      await new Promise<void>(ok => relay.listen(0, '127.0.0.1', ok));
      relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
    });

    after(() => relay?.close());

    function startRun(t: TestContext, id: string) {
      // Use the real instance log and capture its current series authority as a run would, without a model.
      const inst = instance(id), lease = authority(inst), token = randomUUID();
      inst.append('server', 'run', { run: 1, runner: lease.owner, initiator: lease.owner, authority: lease });
      const browsers = new Browsers(inst, 1);
      runs.set(token, browsers);
      t.after(async () => { runs.delete(token); await browsers.end(); });
      return { inst, browsers, at: `${relayUrl}/browsers/${token}/portal` };
    }

    test("a run uses its captured tick to open and reuse the owner's browser, serve downloads, audit writes and refresh the login", async t => {
      const unticked = startRun(t, untickedId);
      await assert.rejects(chromium.connectOverCDP(unticked.at), /403/);
      const member = await credentials([TICK], bob);
      assert.equal(member.status, 403);
      assert.match(await member.text(), /only the series owner selects credentials/);
      assert.equal((await credentials([TICK])).status, 200);
      await assert.rejects(chromium.connectOverCDP(unticked.at), /403/, 'a new tick does not expand an existing run');

      const from = seen.length, originalVisits = savedVisits(), { at, inst, browsers } = startRun(t, invoicesId);
      const wrong = `${relayUrl}/browsers/another-run/portal`;
      await assert.rejects(chromium.connectOverCDP(wrong), /404/);
      await assert.rejects(chromium.connectOverCDP(wrong.replace('http', 'ws')), /404/);
      const first = await chromium.connectOverCDP(at);
      const initial = first.contexts()[0].pages()[0];
      await initial.goto(`${origin}/invoices`);
      assert.equal(await initial.textContent('h1'), 'Invoices', "signed in as the series owner");
      await first.close();
      const browser = await chromium.connectOverCDP(at), page = browser.contexts()[0].pages()[0];
      assert.equal(page.url(), `${origin}/invoices`, 'one browser per site and run, for each connection in turn');
      assert.equal(await page.evaluate(() => fetch('/save', { method: 'POST' }).then(r => r.status)), 200, "a write isn't stopped, but counted");
      const [download] = await Promise.all([page.waitForEvent('download'), page.click('a')]);
      const csv = await fetch(`${at}/downloads${await download.path()}`);
      assert.equal(csv.status, 200);
      assert.equal(await csv.text(), 'no,amount\n1,10\n');
      await browser.close();
      await browsers.end();

      assert.ok(seen.includes('POST /save'));
      assert.ok(!seen.slice(from).some(s => s.includes(' with ')), "a run's browser never has the token");
      assert.deepEqual(inst.log.filter(e => e.op === 'call').map(e => [e.name, e.status, e.bytes]), [['portal', 200, 15]], 'the fetch is logged');
      const entry = inst.log.findLast(e => e.op === 'browser' && !e.action);
      assert.ok(entry && typeof entry.sessionId === 'string');
      assert.deepEqual([entry.run, entry.site, entry.login, entry.writes, entry.file], [1, 'portal', ADMIN, 1, 'browser/run 1 portal.jsonl']);
      const audit = readBrowserAudit(inst, entry.sessionId);
      assert.equal(audit.integrity.ok, true, 'the sealed audit verifies');
      assert.equal(audit.httpTotal, entry.requests);
      assert.ok(audit.cdpTotal > 0, 'the CDP audit was saved');
      assert.ok(audit.http.some(r => r.method === 'POST' && r.url === `${origin}/save` && r.status === 200), 'the write is in the HTTP audit');
      assert.notEqual(savedVisits(), originalVisits);
      assert.equal(savedVisits(), String(visits), 'the login came back refreshed');
    });

    test("a page in a run's browser accepts a local file below Playwright's remote limit; withdrawing its tick ends the run's authority", async t => {
      assert.equal((await credentials([TICK])).status, 200);
      const { at, inst, browsers } = startRun(t, uploadId);
      const browser = await chromium.connectOverCDP(at), page = browser.contexts()[0].pages()[0];
      const file = (mb: number) => (writeFileSync(join(tmp, `${mb}.bin`), Buffer.alloc(mb * 2 ** 20, 7)), join(tmp, `${mb}.bin`));
      await page.goto(`${origin}/upload`);
      await page.setInputFiles('input[type=file]', file(49), { timeout: 300_000 });
      await page.click('button');
      await page.waitForSelector('h1:text-matches("Got")');
      assert.ok(uploaded > 49 * 2 ** 20, `the page sent the file whole, in ${uploaded} bytes`);
      await page.goto(`${origin}/upload`);
      await assert.rejects(page.setInputFiles('input[type=file]', file(50)), /Cannot transfer files larger than 50Mb/);

      await page.goto(`${origin}/invoices`);
      const [download] = await Promise.all([page.waitForEvent('download'), page.click('a')]);
      const path = `${at}/downloads${await download.path()}`, originalVisits = savedVisits();
      const refreshed = (await page.context().cookies(origin)).find(c => c.name === 'visits');
      assert.equal(refreshed?.value, String(visits));
      assert.notEqual(refreshed?.value, originalVisits);
      assert.equal((await credentials([])).status, 200);
      // Keep the fixture's relay mapping to exercise the request's own check even with a stale token.
      const refused = await fetch(path);
      assert.equal(refused.status, 403, 'download rechecks authority even in an open run browser');
      assert.match(await refused.text(), /run 1's series authority has ended/);
      assert.deepEqual(inst.log.filter(e => e.op === 'call').map(e => [e.name, e.status, e.bytes]), [['portal', 403, 0]], 'the refusal is logged');
      await assert.rejects(chromium.connectOverCDP(at), /403/, 'discovery rechecks authority too');
      await assert.rejects(chromium.connectOverCDP(at.replace('http', 'ws')), /403/, 'so does a direct CDP upgrade');
      assert.equal((await credentials([TICK])).status, 200);
      await assert.rejects(chromium.connectOverCDP(at), /403/, 'reselecting a tick cannot revive a retired lease');
      await browser.close();
      await browsers.end();
      assert.equal(savedVisits(), originalVisits, 'the browser that lost authority cannot update the saved login');
    });
  });
});
