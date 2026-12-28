import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePublicOriginConfig } from '../src/auth.ts';
import { AUTHORITY_FORMAT } from '../src/authority-format.ts';

const repo = join(import.meta.dirname, '..');
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sessionOf = (r: Response) => r.headers.getSetCookie().find(c => c.startsWith('rf_session='))?.split(';')[0];

function makeIdp() {
  const seenRedirects: { auth: string[]; token: string[] } = { auth: [], token: [] };
  let base = '';
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url!, base);
    const send = (d: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(d));
    if (u.pathname === '/.well-known/openid-configuration') {
      return void send({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        end_session_endpoint: `${base}/logout`,
      });
    }
    if (u.pathname === '/authorize') {
      const p = u.searchParams;
      const redirect = p.get('redirect_uri') ?? '';
      seenRedirects.auth.push(redirect);
      const code = b64(JSON.stringify({
        email: p.get('login_hint') ?? 'alice@demo.test',
        nonce: p.get('nonce'),
        challenge: p.get('code_challenge'),
        client: p.get('client_id'),
        redirect,
      }));
      return void res.writeHead(302, { location: `${redirect}?code=${code}&state=${p.get('state')}` }).end();
    }
    let body = '';
    for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const c = JSON.parse(Buffer.from(f.get('code')!, 'base64url').toString());
    const tokenRedirect = f.get('redirect_uri') ?? '';
    seenRedirects.token.push(tokenRedirect);
    const bad = f.get('client_id') !== c.client
      || tokenRedirect !== c.redirect
      || createHash('sha256').update(f.get('code_verifier')!).digest('base64url') !== c.challenge;
    if (bad) return void send({ error: 'invalid_grant', error_description: 'redirect/pkce mismatch' }, 400);
    const claims = {
      iss: base, aud: c.client, exp: Date.now() / 1000 + 300, nonce: c.nonce,
      email: c.email, name: 'Alice', sub: `sub-${c.email}`, tid: 't1', oid: `oid-${c.email}`,
    };
    send({ id_token: `${b64('{"alg":"none"}')}.${b64(JSON.stringify(claims))}.`, refresh_token: 'rt' });
  });
  return {
    seenRedirects,
    async start() {
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      return base;
    },
    close: () => srv.close(),
  };
}

function makeBrowserMock() {
  const sessions = new Set<string>();
  let serial = 0;
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://browser.test');
    const send = (d: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(d));
    if (u.pathname === '/capabilities') return void send({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true });
    if (u.pathname === '/blocked') return void send(Object.fromEntries(u.searchParams.getAll('host').map(h => [h, false])));
    if (u.pathname === '/sessions' && req.method === 'GET') return void send([...sessions].map(id => ({ id })));
    if ((u.pathname === '/v4/sessions' || u.pathname === '/sessions') && req.method === 'POST') {
      const id = `s${++serial}`;
      sessions.add(id);
      return void send({ id, view: `/sessions/${id}/view`, cdp: `/sessions/${id}/cdp`, seal: `/sessions/${id}/seal`, logV2: `/sessions/${id}/log`, cdpLog: `/sessions/${id}/cdp-log` }, 201);
    }
    if (req.method === 'DELETE') {
      sessions.delete(u.pathname.split('/')[2]);
      return void send({ deleted: true });
    }
    send({});
  }).on('upgrade', (req, socket) => {
    const id = req.url!.split('/')[2];
    socket.end(sessions.has(id)
      ? `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nservice got ${req.url}`
      : 'HTTP/1.1 404 Not Found\r\n\r\n');
  });
  return {
    async start() {
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    },
    close: () => srv.close(),
  };
}

async function rawUpgrade(target: URL, path: string, headers: Record<string, string>): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const host = target.hostname.startsWith('[') ? target.hostname.slice(1, -1) : target.hostname;
    const sock = connect({ host, port: Number(target.port) });
    let data = '';
    sock.setTimeout(5_000, () => { sock.destroy(); reject(new Error('upgrade timed out')); });
    sock.on('error', reject);
    sock.on('data', chunk => { data += chunk.toString('latin1'); });
    sock.on('end', () => resolve(data));
    sock.on('close', () => resolve(data));
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${headers.Host ?? target.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      ...Object.entries(headers).filter(([k]) => k !== 'Host').map(([k, v]) => `${k}: ${v}`),
      '', '',
    ];
    sock.write(lines.join('\r\n'));
  });
}

async function spawnServer(root: string, portArg: string, env: Record<string, string | undefined>, extraArgs: string[] = []) {
  const proc = spawn(process.execPath, [join(repo, 'src/server.ts'), root, portArg, ...extraArgs], {
    cwd: repo,
    env: {
      ...process.env,
      RF_BROWSER_URL: undefined,
      RF_TUNNEL_URL: undefined,
      RF_OIDC_REDIRECT_URI: undefined,
      RF_OIDC_CLIENT_SECRET: undefined,
      RF_HOST: undefined,
      RF_MIN_FREE_GB: '0',
      RF_MAX_RUNS: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  proc.stderr.on('data', d => { err += d; });
  const banner = await new Promise<string>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server start timeout:\n${out}\n${err}`)), 10_000);
    proc.stdout.on('data', d => {
      out += d;
      const m = /^rollforward on (http:\/\/[^\s,]+), .*$/m.exec(out);
      if (m) { clearTimeout(t); resolve(m[0]); }
    });
    proc.once('exit', code => { clearTimeout(t); reject(new Error(`server exited ${code}:\n${out}\n${err}`)); });
  });
  const base = /^rollforward on (http:\/\/[^\s,]+),/.exec(banner)![1];
  return {
    base,
    banner,
    stop: async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        await once(proc, 'exit');
      }
    },
  };
}

async function oidcSignIn(base: string, email = 'alice@demo.test') {
  const loginRes = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  assert.equal(loginRes.status, 302);
  const authLoc = new URL(loginRes.headers.get('location')!);
  authLoc.searchParams.set('login_hint', email);
  const pendingCookie = loginRes.headers.getSetCookie()[0].split(';')[0];
  const idpRes = await fetch(authLoc, { redirect: 'manual' });
  assert.equal(idpRes.status, 302);
  const backUrl = idpRes.headers.get('location')!;
  const cbRes = await fetch(backUrl, { redirect: 'manual', headers: { cookie: pendingCookie } });
  return { loginRes, authLoc, backUrl, cbRes, sessionCookie: sessionOf(cbRes)! };
}

test('resolvePublicOriginConfig separates exact OIDC redirect from normalized WS origin and strictly scopes :0 expansion', () => {
  // Pending loopback :0 before bind
  const pending = resolvePublicOriginConfig('http://127.0.0.1:0', undefined, { requestedPort: 0 });
  assert.equal(pending.pendingPort, true);
  assert.equal(pending.redirectPath, '/auth/callback');
  assert.equal(pending.secure, false);

  // Default callback after bind
  const def = resolvePublicOriginConfig('http://127.0.0.1:0', undefined, { requestedPort: 0, boundPort: 41234 });
  assert.deepEqual(def, {
    publicUrl: 'http://127.0.0.1:41234',
    origin: 'http://127.0.0.1:41234',
    redirect: 'http://127.0.0.1:41234/auth/callback',
    redirectPath: '/auth/callback',
    secure: false,
    pendingPort: false,
  });

  // Bare root vs slash root vs sub-path OIDC redirect_uri exact preservation
  const bare = resolvePublicOriginConfig('http://127.0.0.1:0', 'http://127.0.0.1:0', { requestedPort: 0, boundPort: 41234 });
  assert.equal(bare.origin, 'http://127.0.0.1:41234');
  assert.equal(bare.redirect, 'http://127.0.0.1:41234');
  assert.equal(bare.redirectPath, '/');

  const slash = resolvePublicOriginConfig('http://127.0.0.1:0/', 'http://127.0.0.1:0/', { requestedPort: 0, boundPort: 41234 });
  assert.equal(slash.publicUrl, 'http://127.0.0.1:41234');
  assert.equal(slash.origin, 'http://127.0.0.1:41234');
  assert.equal(slash.redirect, 'http://127.0.0.1:41234/');
  assert.equal(slash.redirectPath, '/');

  const sub = resolvePublicOriginConfig('http://localhost:0', 'http://localhost:0/signin/return', { requestedPort: 0, boundPort: 41234 });
  assert.equal(sub.origin, 'http://localhost:41234');
  assert.equal(sub.redirect, 'http://localhost:41234/signin/return');
  assert.equal(sub.redirectPath, '/signin/return');

  const ipv6 = resolvePublicOriginConfig('http://[::1]:0', 'http://[::1]:0/cb', { requestedPort: 0, boundPort: 41234 });
  assert.equal(ipv6.origin, 'http://[::1]:41234');
  assert.equal(ipv6.redirect, 'http://[::1]:41234/cb');
  assert.equal(ipv6.redirectPath, '/cb');

  // Non-:0 reverse-proxy, explicit port, and default port URLs are never rewritten even when requestedPort=0
  const proxy = resolvePublicOriginConfig('https://rf.company.test:443', 'https://rf.company.test:443/signin/return', { requestedPort: 0, boundPort: 41234 });
  assert.equal(proxy.origin, 'https://rf.company.test');
  assert.equal(proxy.redirect, 'https://rf.company.test:443/signin/return');
  assert.equal(proxy.secure, true);
  assert.equal(proxy.pendingPort, false);

  const fixed = resolvePublicOriginConfig('http://127.0.0.1:8780', undefined, { requestedPort: 0, boundPort: 41234 });
  assert.equal(fixed.origin, 'http://127.0.0.1:8780');
  assert.equal(fixed.redirect, 'http://127.0.0.1:8780/auth/callback');

  const defPort = resolvePublicOriginConfig('http://127.0.0.1', 'http://127.0.0.1/auth/callback', { requestedPort: 0, boundPort: 41234 });
  assert.equal(defPort.origin, 'http://127.0.0.1');
  assert.equal(defPort.redirect, 'http://127.0.0.1/auth/callback');

  // Fail-closed rejections
  for (const [pub, red, opts, label] of [
    ['https://127.0.0.1:0', undefined, { requestedPort: 0 }, 'https loopback :0'],
    ['http://example.com:0', undefined, { requestedPort: 0 }, 'non-loopback :0'],
    ['http://0.0.0.0:0', undefined, { requestedPort: 0 }, 'wildcard :0'],
    ['http://127.0.0.2:0', undefined, { requestedPort: 0 }, 'non-127.0.0.1 :0'],
    ['http://user@127.0.0.1:0', undefined, { requestedPort: 0 }, 'userinfo :0'],
    ['http://127.0.0.1:00', undefined, { requestedPort: 0 }, 'non-literal :00'],
    ['http://127.0.0.1:0', undefined, { requestedPort: 8780 }, ':0 with non-zero port'],
    ['http://127.0.0.1:0', undefined, {}, ':0 without requestedPort=0'],
    ['http://127.0.0.1:8780', 'http://127.0.0.1:0/cb', { requestedPort: 8780 }, 'redirect :0 with non-zero port'],
    ['http://127.0.0.1:0', 'https://127.0.0.1:0/cb', { requestedPort: 0 }, 'https redirect :0'],
    ['javascript:alert(1)', undefined, { requestedPort: 0 }, 'non-http scheme'],
    ['http://127.0.0.1:0', undefined, { requestedPort: 0, boundPort: 0 }, 'boundPort=0'],
    ['http://127.0.0.1:0', undefined, { requestedPort: 0, boundPort: 70000 }, 'boundPort>65535'],
  ] as const) {
    assert.throws(() => resolvePublicOriginConfig(pub, red, opts), label);
  }
});

test('function exports fail closed before bind and reflect bindPublicOriginPort even through object spread without mutating env', () => {
  const script = `
    import assert from 'node:assert/strict';
    import * as auth from './src/auth.ts';
    const spread = { ...auth };
    assert.equal(spread.redirectPath(), '/signin/return');
    assert.throws(() => spread.publicOrigin(), /not been bound/);
    spread.bindPublicOriginPort(43210);
    assert.equal(spread.publicOrigin(), 'http://127.0.0.1:43210');
    assert.equal(process.env.RF_PUBLIC_URL, 'http://127.0.0.1:0');
    assert.equal(process.env.RF_OIDC_REDIRECT_URI, 'http://127.0.0.1:0/signin/return');
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo,
    env: { ...process.env, RF_PUBLIC_URL: 'http://127.0.0.1:0', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0/signin/return' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
});

test('PORT=0 end-to-end: slash-root OIDC redirect vs normalized WS origin, bare-root, sub-path, and forged headers', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-origin-e2e-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const idp = makeIdp();
  const idpBase = await idp.start();
  t.after(() => idp.close());
  const browser = makeBrowserMock();
  const browserBase = await browser.start();
  t.after(() => browser.close());

  // 1) Slash-root RF_OIDC_REDIRECT_URI='http://127.0.0.1:0/' with PORT=0 + WS origin admission
  const root1 = join(tmp, 'slash');
  mkdirSync(root1);
  const srv1 = await spawnServer(root1, '0', {
    HOME: tmp, RF_SCRATCH: join(tmp, 'sc1'),
    RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
    RF_PUBLIC_URL: 'http://127.0.0.1:0', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0/',
    RF_ADMINS: 'alice@demo.test', RF_BROWSER_URL: browserBase, RF_BROWSER_KEY: 'k',
  });
  t.after(() => srv1.stop());
  const u1 = new URL(srv1.base);
  assert.ok(Number(u1.port) > 0, `banner must print non-zero bound port: ${srv1.banner}`);

  const s1 = await oidcSignIn(srv1.base, 'alice@demo.test');
  assert.equal(s1.authLoc.searchParams.get('redirect_uri'), `${srv1.base}/`, 'exact trailing slash preserved in OIDC authorize');
  assert.equal(idp.seenRedirects.token.at(-1), `${srv1.base}/`, 'exact trailing slash preserved in OIDC token exchange');
  assert.equal(s1.cbRes.status, 302);
  assert.ok(s1.sessionCookie.startsWith('rf_session='));
  assert.equal(s1.cbRes.headers.getSetCookie().some(c => /;\s*Secure/i.test(c)), false, 'plain http cookie is not Secure');

  const logout = await (await fetch(`${srv1.base}/auth/logout`, { method: 'POST', headers: { cookie: s1.sessionCookie } })).json() as { next: string };
  assert.equal(new URL(logout.next).searchParams.get('post_logout_redirect_uri'), `${srv1.base}/`);
  // Logged-out session cookie must be rejected server-side immediately; re-sign in for WS tests
  const afterLogout = await fetch(`${srv1.base}/websites`, {
    method: 'POST', headers: { cookie: s1.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'portal', url: 'https://portal.example.test' }),
  });
  assert.equal(afterLogout.status, 401, 'logged-out session cookie must be rejected server-side');
  const s1b = await oidcSignIn(srv1.base, 'alice@demo.test');

  // Add a site and open a sign-in session to test real WS upgrade origin enforcement
  const addSiteRes = await fetch(`${srv1.base}/websites`, {
    method: 'POST', headers: { cookie: s1b.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'portal', url: 'https://portal.example.test' }),
  });
  assert.equal(addSiteRes.status, 200, await addSiteRes.text());
  const openRes = await fetch(`${srv1.base}/logins/web/portal`, {
    method: 'POST', headers: { cookie: s1b.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const openText = await openRes.text();
  assert.equal(openRes.status, 200, openText);
  const { id: signInId } = JSON.parse(openText) as { id: string };

  // Normalized origin (NO trailing slash) -> 101 Switching Protocols
  const okWs = await rawUpgrade(u1, `/signins/${signInId}/view/watch`, { Cookie: s1b.sessionCookie, Origin: srv1.base });
  assert.match(okWs, /101 Switching Protocols/);
  // Trailing-slash Origin -> rejected (WS compares normalized origin, not redirect_uri)
  const slashWs = await rawUpgrade(u1, `/signins/${signInId}/view/watch`, { Cookie: s1b.sessionCookie, Origin: `${srv1.base}/` });
  assert.match(slashWs, /404 Not Found/);
  // Unexpanded :0 Origin -> rejected
  const zeroWs = await rawUpgrade(u1, `/signins/${signInId}/view/watch`, { Cookie: s1b.sessionCookie, Origin: 'http://127.0.0.1:0' });
  assert.match(zeroWs, /404 Not Found/);
  // Forged Host & X-Forwarded-Host -> rejected (never inferred from request headers)
  const forgedWs = await rawUpgrade(u1, `/signins/${signInId}/view/watch`, {
    Cookie: s1.sessionCookie, Origin: 'http://evil.test', Host: 'evil.test', 'X-Forwarded-Host': 'evil.test',
  });
  assert.match(forgedWs, /404 Not Found/);
  await srv1.stop();

  // 2) Bare-root RF_OIDC_REDIRECT_URI='http://127.0.0.1:0' (NO trailing slash)
  const root2 = join(tmp, 'bare');
  mkdirSync(root2);
  const srv2 = await spawnServer(root2, '0', {
    HOME: tmp, RF_SCRATCH: join(tmp, 'sc2'),
    RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
    RF_PUBLIC_URL: 'http://127.0.0.1:0', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0',
  });
  t.after(() => srv2.stop());
  const s2 = await oidcSignIn(srv2.base, 'alice@demo.test');
  assert.equal(s2.authLoc.searchParams.get('redirect_uri'), srv2.base, 'bare root omits trailing slash');
  assert.equal(idp.seenRedirects.token.at(-1), srv2.base);
  assert.equal(s2.cbRes.status, 302);
  assert.ok(s2.sessionCookie.startsWith('rf_session='));
  await srv2.stop();

  // 3) Sub-path RF_OIDC_REDIRECT_URI='http://127.0.0.1:0/signin/return'
  const root3 = join(tmp, 'subpath');
  mkdirSync(root3);
  const srv3 = await spawnServer(root3, '0', {
    HOME: tmp, RF_SCRATCH: join(tmp, 'sc3'),
    RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
    RF_PUBLIC_URL: 'http://127.0.0.1:0', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0/signin/return',
  });
  t.after(() => srv3.stop());
  const s3 = await oidcSignIn(srv3.base, 'alice@demo.test');
  assert.equal(s3.authLoc.searchParams.get('redirect_uri'), `${srv3.base}/signin/return`);
  assert.equal(s3.cbRes.status, 302);
  assert.ok(s3.sessionCookie.startsWith('rf_session='));
  await srv3.stop();
});

test('PORT=0 preserves reverse-proxy HTTPS origin, reports actual port in --verify-only, and brackets IPv6', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-origin-proxy-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const idp = makeIdp();
  const idpBase = await idp.start();
  t.after(() => idp.close());

  // Reverse-proxy HTTPS with PORT=0 keeps https://rf.proxy.test untouched and marks cookies Secure
  const rootProxy = join(tmp, 'proxy');
  mkdirSync(rootProxy);
  const srvProxy = await spawnServer(rootProxy, '0', {
    HOME: tmp, RF_SCRATCH: join(tmp, 'sc-proxy'),
    RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
    RF_PUBLIC_URL: 'https://rf.proxy.test',
  });
  t.after(() => srvProxy.stop());
  assert.ok(Number(new URL(srvProxy.base).port) > 0);
  const loginRes = await fetch(`${srvProxy.base}/auth/login`, { redirect: 'manual' });
  assert.equal(loginRes.status, 302);
  assert.equal(new URL(loginRes.headers.get('location')!).searchParams.get('redirect_uri'), 'https://rf.proxy.test/auth/callback');
  assert.equal(loginRes.headers.getSetCookie().some(c => /;\s*Secure/i.test(c)), true, 'HTTPS origin sets Secure cookie');
  await srvProxy.stop();

  // --verify-only with PORT=0 reports actual non-zero port in readiness banner and enforces redirectPath() block
  const rootVerify = join(tmp, 'verify');
  mkdirSync(join(rootVerify, '.rf'), { recursive: true });
  mkdirSync(join(rootVerify, 'agents'), { recursive: true });
  writeFileSync(join(rootVerify, '.rf', 'tree.json'), JSON.stringify({ ...AUTHORITY_FORMAT, tree: { workspaces: {}, series: {} } }));
  writeFileSync(join(rootVerify, '.rf', 'users.json'), JSON.stringify({}));
  writeFileSync(join(rootVerify, '.rf', 'connections.json'), JSON.stringify({}));
  const srvVerify = await spawnServer(rootVerify, '0', {
    HOME: tmp, RF_SCRATCH: join(tmp, 'sc-verify'),
    RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
    RF_PUBLIC_URL: 'http://127.0.0.1:0', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0/signin/return',
  }, ['--verify-only']);
  t.after(() => srvVerify.stop());
  assert.match(srvVerify.banner, /^rollforward on http:\/\/127\.0\.0\.1:[1-9]\d*, .*\(verification only\)$/);
  assert.equal((await fetch(`${srvVerify.base}/signin/return?state=x&code=y`)).status, 503);
  await srvVerify.stop();

  // IPv6 loopback bracketing when ::1 is available
  const ipv6Available = await new Promise<boolean>(resolve => {
    const probe = createNetServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => probe.close(() => resolve(true)));
  });
  if (ipv6Available) {
    const root6 = join(tmp, 'ipv6');
    mkdirSync(root6);
    const srv6 = await spawnServer(root6, '0', {
      HOME: tmp, RF_SCRATCH: join(tmp, 'sc-v6'),
      RF_HOST: '::1',
      RF_OIDC_ISSUER: idpBase, RF_OIDC_CLIENT_ID: 'rf-pub',
      RF_PUBLIC_URL: 'http://[::1]:0',
    });
    t.after(() => srv6.stop());
    assert.match(srv6.banner, /^rollforward on http:\/\/\[::1\]:[1-9]\d*, /);
    const r6 = await fetch(`${srv6.base}/auth/login`, { redirect: 'manual' });
    assert.equal(r6.status, 302);
    assert.equal(new URL(r6.headers.get('location')!).searchParams.get('redirect_uri'), `${srv6.base}/auth/callback`);
    await srv6.stop();
  }
});

test('server.ts strictly validates CLI PORT and fails closed on disallowed :0 configurations', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-origin-fail-'));
  try {
    const root = join(tmp, 'data');
    mkdirSync(root);
    const baseEnv = {
      ...process.env, HOME: tmp, RF_SCRATCH: join(tmp, 'sc'),
      RF_OIDC_ISSUER: 'https://login.microsoftonline.com/t/v2.0', RF_OIDC_CLIENT_ID: 'rf-pub',
      RF_PUBLIC_URL: 'http://127.0.0.1:8780', RF_MIN_FREE_GB: '0',
    };
    for (const badPort of ['', 'abc', '-1', '65536', '80.5', ' 80']) {
      const r = spawnSync(process.execPath, [join(repo, 'src/server.ts'), root, badPort], { env: baseEnv, encoding: 'utf8' });
      assert.notEqual(r.status, 0, `expected failure for PORT=${JSON.stringify(badPort)}`);
      assert.match(r.stderr, /PORT must be an integer 0\.\.65535/);
    }
    const cases: [string, Record<string, string>, RegExp][] = [
      ['8780', { RF_PUBLIC_URL: 'http://127.0.0.1:0' }, /requires PORT=0/],
      ['8780', { RF_PUBLIC_URL: 'http://127.0.0.1:8780', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1:0/auth/callback' }, /requires PORT=0/],
      ['0', { RF_PUBLIC_URL: 'https://127.0.0.1:0' }, /plain http loopback/],
      ['0', { RF_PUBLIC_URL: 'http://example.com:0' }, /plain http loopback/],
      ['0', { RF_PUBLIC_URL: 'http://user@127.0.0.1:0' }, /plain http loopback/],
    ];
    for (const [portArg, overrides, re] of cases) {
      const r = spawnSync(process.execPath, [join(repo, 'src/server.ts'), root, portArg], { env: { ...baseEnv, ...overrides }, encoding: 'utf8' });
      assert.notEqual(r.status, 0, `expected failure for ${portArg} ${JSON.stringify(overrides)}`);
      assert.match(r.stderr, re);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
