import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { idp } from './idp.ts';

const owner = 'owner@demo.test', viewer = 'viewer@demo.test';
const root = mkdtempSync(join(tmpdir(), 'rf-live-view-'));
let base: string, cookie: string, views: Record<'signIn' | 'probe' | 'vpn' | 'v4' | 'v5', string>, v5: string;
const cleanup: (() => void | Promise<void>)[] = [() => rmSync(root, { recursive: true, force: true })];
after(async () => {
  for (const close of cleanup.reverse()) await close();
});

before(async () => {
  let serial = 0;
  const sessions = new Set<string>();
  const service = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://browser.test');
    const [, , id, part, action] = url.pathname.split('/');
    const send = (data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/capabilities') return send({ version: 'test', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true, guardV1: true });
    if (url.pathname === '/sessions' || url.pathname === '/tunnels') return send([]);
    if (url.pathname === '/blocked') return send(Object.fromEntries(url.searchParams.getAll('host').map(h => [h, false])));
    if (req.method === 'POST' && /^\/v[45]\/sessions$/.test(url.pathname)) {
      const payload = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
      const id = `b${++serial}`;
      sessions.add(id);
      return send({ id, ...(payload.guard && { guard: payload.guard }) }, 201);
    }
    if (!sessions.has(id)) return send({}, 404);
    if (part === 'view') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Test live view</title>');
    if (part === 'guard' && action === 'start') return send({ started: true });
    if (part === 'guard' && req.method === 'GET') {
      // A long poll that stays pending until RF cancels it.
      return;
    }
    if (part === 'seal') return send({ sealed: true, state: null, logCursor: 0, cdpCursor: 0, shotCursor: 0 });
    if (req.method === 'DELETE') { sessions.delete(id); return send({ deleted: true }); }
    send({}, 404);
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  cleanup.push(() => { service.close(); service.closeAllConnections(); });
  const local = 'http://127.0.0.1:' + (service.address() as { port: number }).port;
  const entra = await idp();
  cleanup.push(entra.close);
  const rf = fork(join(import.meta.dirname, 'fixture/live-view-server.ts'), [join(root, 'data'), '0'], {
    env: {
      HOME: root, PATH: process.env.PATH, ...entra.env('http://127.0.0.1:0'),
      RF_ADMINS: owner, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_SCRATCH: join(root, 'scratch'),
      RF_BROWSER_URL: local, RF_BROWSER_KEY: 'browser-test', RF_BROWSER_GUARD: '{"protected":{"mode":"observe"}}',
      RF_TUNNEL_URL: local, RF_TUNNEL_KEY: 'tunnel-test', RF_TUNNEL_PROXY: local,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [rf.stdout, rf.stderr]) stream!.on('data', chunk => output += chunk);
  cleanup.push(async () => {
    rf.kill('SIGKILL');
    if (rf.exitCode === null && rf.signalCode === null) await once(rf, 'exit');
  });
  const exit = once(rf, 'exit').then(([code]) => { throw new Error(`RF exited ${code}: ${output}`); });
  const message = async () => (await Promise.race([once(rf, 'message'), exit]))[0];
  ({ base } = await message());
  const login = await entra.signIn(base, owner);
  assert.equal(login.status, 302);
  cookie = login.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  const next = message();
  rf.send(cookie);
  ({ views, v5 } = await next);
}, { timeout: 8_000 });

async function checkHtml(path: string, framing: 'self' | 'none', session?: string) {
  const r = await fetch(base + path, { headers: session ? { cookie: session } : undefined });
  const html = await r.text();
  assert.equal(r.status, 200, `${path}: ${html.slice(0, 150)}`);
  assert.match(r.headers.get('content-type') ?? '', /^text\/html\b/, path);
  assert.equal(r.headers.get('content-security-policy'), `frame-ancestors '${framing}'`, path);
  assert.equal(r.headers.get('x-frame-options'), framing === 'self' ? 'SAMEORIGIN' : 'DENY', path);
  if (framing === 'self') assert.match(html, /Test live view/, path);
  return r;
}

test('RF app, CLI and sign-in shell refuse framing', { timeout: 6_000 }, async () => {
  await Promise.all([checkHtml('/', 'none', cookie), checkHtml('/cli', 'none', cookie), checkHtml('/', 'none')]);
});

test('RF live HTML allows only RF-origin framing', { timeout: 6_000 }, async () => {
  await Promise.all([
    checkHtml(views.signIn + '?drive', 'self', cookie), checkHtml(views.probe + '?drive', 'self', cookie),
    checkHtml(views.vpn + '?drive', 'self', cookie), checkHtml(views.v4 + '?watch', 'self', cookie),
    checkHtml(views.v4 + '?drive', 'self', cookie),
    ...[`?sid=${v5}`, `?watch&sid=${v5}`, `?drive&manual=1&sid=${v5}`].map(async query => {
      const r = await checkHtml(views.v5 + query, 'self', cookie);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }),
  ]);
});
