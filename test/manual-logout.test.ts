import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idp } from './idp.ts';

test('RF matches logout to the verified session, not just one cookie field', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-manual-logout-'));
  const entra = await idp();
  const server = createServer((req, res) => {
    void authenticate(req, res, new URL(req.url!, base));
  });
  t.after(() => { server.close(); server.closeAllConnections(); entra.close(); rmSync(root, { recursive: true, force: true }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  Object.assign(process.env, entra.env(base));
  const { authenticate, checkConfig, closeOnLogout } = await import('../src/auth.ts');
  const { initSystem } = await import('../src/system.ts');
  initSystem(root);
  checkConfig();
  const enter = async () => (await entra.signIn(base, 'owner@demo.test')).headers.getSetCookie()
    .find(c => c.startsWith('rf_session='))!.split(';')[0];
  const first = await enter(), second = await enter();
  assert.notEqual(first, second);
  const drive = (cookie: string) => {
    const socket = new PassThrough();
    closeOnLogout({ headers: { cookie } } as IncomingMessage, socket);
    return socket;
  };
  const a = drive(first), b = drive('another=tab; ' + first), other = drive(second);
  assert.ok(!a.destroyed && !b.destroyed && !other.destroyed);
  const signOut = async (cookie: string) => {
    const r = await fetch(base + '/auth/logout', { method: 'POST', headers: { cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie')!, /rf_session=;.*Max-Age=0/);
    await r.text();
  };
  await signOut('');
  assert.ok(!a.destroyed && !b.destroyed && !other.destroyed);
  const [account, , signature] = first.split('.');
  await signOut(`${account}.not-an-expiry.${signature}`);
  assert.ok(!a.destroyed && !b.destroyed && !other.destroyed, 'an invalid session does not match the verified one');
  await signOut(first + '; separate=value');
  assert.ok(a.destroyed && b.destroyed && !other.destroyed);
  await signOut(second);
  assert.ok(other.destroyed);
});
