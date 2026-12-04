import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium } from 'playwright';
import type { Instance } from '../src/store.ts';
import { filesOf, standIns } from './push.ts';
import { idp } from './idp.ts';

// Website logins and a run's browser, through the browser service (RF_BROWSER_URL and RF_BROWSER_KEY, else skipped), on a
// self-signed HTTPS portal (test service: NODE_TLS_REJECT_UNAUTHORIZED=0) behind a sign-in that, as Retail Link's, needs a token its page never sends: a person signs in in the live view
// the server passes through, and a run's browser starts from that login, counts its writes, takes and gives files, and hands the
// login back refreshed.
const app = join(import.meta.dirname, '..'), ADMIN = 'admin@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-browser-')), root = join(tmp, 'data');
after(() => rmSync(tmp, { recursive: true, force: true }));
const seen: string[] = [];
let portal: Server, origin = '', proc: ChildProcess, base = '', admin = '', bob = '', visits = 0, uploaded = 0, entra: Awaited<ReturnType<typeof idp>>;
// A stand-in instance of a series of the portal's, its log kept in `log`, which the first run's test makes.
let stand: (dir: string, ticks: string[], log: Record<string, unknown>[]) => Instance;

const call = (method: string, path: string, body?: unknown, cookie = admin) => fetch(base + path, { method, headers: { cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
const login = async (email: string) => (await entra.signIn(base, email)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
const text = async (req: IncomingMessage) => Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString();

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
    res.setHeader('set-cookie', `visits=${++visits}; Path=/; Max-Age=86400`);
    if (u.pathname === '/invoices') return page('Invoices', '<a href="/export.csv">Export</a>');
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

test("a path in a session's browser stays inside that session, never reaching the service's other calls", async () => {
  const { files } = await import('../src/browsers.ts');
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
    [admin, bob] = [await login(ADMIN), await login('bob@demo.test')];
    assert.equal((await call('POST', '/skills/portal/versions', { files: filesOf(join(standIns, 'portal')) })).status, 200);
    assert.equal((await call('POST', '/logins/sites', { name: 'portal', url: `${origin}/login`, header: 'x-bot-token' })).status, 200);
    assert.equal((await call('PATCH', '/logins/sites/portal', { internal: true })).status, 200);
  });

  after(async () => {
    if (proc.exitCode === null) {
      proc.kill();
      await once(proc, 'exit');
    }
    portal.close();
    entra.close();
  });

  test("a person signs in in the live view on the Logins page, and their login is that browser's state", async () => {
    assert.equal((await (await call('GET', '/logins/sites')).json()).portal.url, `${origin}/login`, 'Logins lists the person\'s websites');
    assert.deepEqual(await (await call('GET', '/logins/sites', undefined, bob)).json(), {}, "not another person's sites");
    const at = Date.now(), { id, expires } = await (await call('POST', '/logins/web/portal', { header: 'jwt-1' })).json(), ws = `${base.replace('http', 'ws')}/signins/${id}/view`;
    assert.ok(Date.parse(expires) >= at + 590_000 && Date.parse(expires) <= Date.now() + 600_000, 'the server gives the short sign-in deadline');
    assert.equal((await call('GET', '/logins/web/portal/refused')).status, 404);
    assert.match(await (await call('GET', `/signins/${id}/view`)).text(), /Take control/);
    assert.equal((await call('GET', `/signins/${id}/view`, undefined, bob)).status, 404, "nobody else's sign-in");
    await assert.rejects(chromium.connectOverCDP(`${ws}/drive`, { headers: { cookie: bob, origin: base } }), /404/);
    assert.equal(await (await call('POST', `/signins/${id}`)).text(), 'Sign in to the website first, then click Save login.', 'nothing to save before the person signs in');
    const person = await chromium.connectOverCDP(`${ws}/drive`, { headers: { cookie: admin, origin: base } });
    const page = person.contexts()[0].pages()[0];
    await page.fill('input[name=user]', 'alice');
    await page.fill('input[name=pass]', 'pw');
    await page.click('button');
    await page.waitForURL('**/invoices');
    await person.close();
    assert.equal((await call('POST', `/signins/${id}`)).status, 200);
    const logins = await (await call('GET', '/logins')).json();
    assert.deepEqual(logins.map((l: { id: string; kind: string; offers: { id: string }[] }) => [l.id, l.kind, l.offers.map(o => o.id)]), [['web:portal', 'website', ['web:portal']]]);
    const { profile, checks } = (await (await call('GET', '/logins/sites')).json()).portal;
    assert.match(profile.error, /OPENROUTER_API_KEY/, 'without a model key the rules still save the login');
    assert.equal(checks[new URL(origin).hostname].verdict, 'pass');
    assert.equal((await call('POST', `/signins/${id}`)).status, 404, 'a sign-in ends once');
    assert.ok(seen.includes('POST /login with jwt-1'), "the token went with the sign-in, which the page's own requests lack");
  });

  test("a run's browser is at $RF_BROWSERS/NAME: opened from its runner's login if ticked at the first connection and kept for the later ones, with its downloads fetched from its machine, its writes counted, and the login handed back refreshed, with its request log", async t => {
    const { initSystem } = await import('../src/system.ts'), { openSkills } = await import('../src/skills.ts');
    const { serveAgent } = await import('../src/agent-api.ts'), { secret } = await import('../src/logins.ts');
    initSystem(root);
    openSkills(root);
    const seriesDir = join(tmp, 'series'), log: Record<string, unknown>[] = [], from = seen.length;
    mkdirSync(seriesDir);
    const { id: workspace } = await (await call('POST', '/api/workspaces', { name: 'Portal work' })).json();
    const { id: seriesId } = await (await call('POST', '/api/series', { workspace, name: 'Invoices' })).json();
    const { id: grant } = await (await call('POST', '/grants', { workspace, site: 'portal', reason: 'Pull invoices.' })).json();
    assert.equal((await call('POST', `/grants/${grant}`, { approve: true })).status, 200);
    stand = (dir, ticks, log) => {
      const events = [{ seq: 1, op: 'create', by: ADMIN, logins: ticks }, { seq: 2, op: 'run', by: 'server', run: 0, runner: ADMIN, consent: 1 }] as Record<string, unknown>[];
      return { id: basename(dir), dir, seriesId, log: events, series: () => seriesDir, append: (by: string, op: string, data: object) => {
        const e = { seq: events.length + 1, at: new Date().toISOString(), by, op, ...data };
        events.push(e);
        log.push(e);
        return e;
      } } as unknown as Instance;
    };
    const unticked = await serveAgent(stand(join(tmp, 'w0'), [], []));
    t.after(() => unticked.close());
    await assert.rejects(chromium.connectOverCDP(`${unticked.url}/browsers/${unticked.token}/portal`), /403/);

    const dir = join(tmp, 'w1'), run = stand(dir, ['web:portal'], log), api = await serveAgent(run), at = `${api.url}/browsers/${api.token}/portal`;
    t.after(() => api.close());
    await assert.rejects(chromium.connectOverCDP(at.replace(api.token, 'another-run')), /401/);
    await assert.rejects(chromium.connectOverCDP(at.replace(api.token, 'another-run').replace('http', 'ws')), /404/);
    const first = await chromium.connectOverCDP(at);
    await first.contexts()[0].pages()[0].goto(`${origin}/invoices`);
    assert.equal(await first.contexts()[0].pages()[0].textContent('h1'), 'Invoices', "signed in, as the runner's login");
    await first.close();
    const browser = await chromium.connectOverCDP(at), page = browser.contexts()[0].pages()[0];
    assert.equal(page.url(), `${origin}/invoices`, 'one browser per site and run, for each connection in turn');
    assert.equal(await page.evaluate(() => fetch('/save', { method: 'POST' }).then(r => r.status)), 200, "a write isn't stopped, but counted");
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('a')]);
    assert.equal(await (await fetch(`${at}/downloads${await download.path()}`)).text(), 'no,amount\n1,10\n');
    run.append(ADMIN, 'logins', { logins: [] });
    assert.match(await (await fetch(`${at}/downloads${await download.path()}`)).text(), /web:portal is not ticked/, 'checked again at every call');
    await assert.rejects(chromium.connectOverCDP(at), /403/, 'and every connection');
    run.append(ADMIN, 'logins', { logins: ['web:portal'] });
    await browser.close();
    await api.browsers().end();

    assert.ok(seen.includes('POST /save'));
    assert.ok(!seen.slice(from).some(s => s.includes(' with ')), "a run's browser never has the token");
    assert.deepEqual(log.filter(e => e.op === 'call').map(e => [e.name, e.status, e.bytes]), [['portal', 200, 15], ['portal', 403, 0]], 'each fetch is logged');
    const entry = log.findLast(e => e.op === 'browser')!;
    assert.deepEqual([entry.run, entry.site, entry.login, entry.writes, entry.file], [0, 'portal', ADMIN, 1, 'browser/run 0 portal.jsonl']);
    const requests = readFileSync(join(dir, 'browser', 'run 0 portal.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(requests.length, entry.requests);
    assert.ok(requests.some(r => r.method === 'POST' && r.url === `${origin}/save` && r.status === 200), 'the write is in the log');
    assert.equal(JSON.parse(secret(ADMIN, 'web:portal')).cookies.find((c: { name: string }) => c.name === 'visits').value, String(visits), 'the login came back refreshed');
  });

  test("a page in a run's browser takes a file the agent's Playwright sets by its path, up to the 50 MB Playwright sends a browser on another machine", async t => {
    const { serveAgent } = await import('../src/agent-api.ts'), api = await serveAgent(stand(join(tmp, 'w2'), ['web:portal'], []));
    t.after(() => api.close());
    const browser = await chromium.connectOverCDP(`${api.url}/browsers/${api.token}/portal`), page = browser.contexts()[0].pages()[0];
    const file = (mb: number) => (writeFileSync(join(tmp, `${mb}.bin`), Buffer.alloc(mb * 2 ** 20, 7)), join(tmp, `${mb}.bin`));
    await page.goto(`${origin}/upload`);
    await page.setInputFiles('input[type=file]', file(49), { timeout: 300_000 });
    await page.click('button');
    await page.waitForSelector('h1:text-matches("Got")');
    assert.ok(uploaded > 49 * 2 ** 20, `the page sent the file whole, in ${uploaded} bytes`);
    await page.goto(`${origin}/upload`);
    await assert.rejects(page.setInputFiles('input[type=file]', file(50)), /Cannot transfer files larger than 50Mb/);
    await browser.close();
  });
});
