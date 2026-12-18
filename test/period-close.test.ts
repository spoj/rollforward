import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTHORITY_FORMAT } from '../src/authority-format.ts';
import { replaceReadOnly } from '../src/store.ts';
import { idp } from './idp.ts';

test('period-close is explicit and owner-only; new closes end instance schedules across restart without settling old rollovers', { timeout: 30_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-period-close-')), root = join(tmp, 'data'), state = join(root, '.rf');
  const admin = 'admin@demo.test', owner = 'owner@demo.test';
  const entra = await idp();
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
  await new Promise<void>(ok => probe.close(() => ok()));
  const env = { ...process.env, ...entra.env(base), RF_ADMINS: admin, RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '100', RF_SCRATCH: join(tmp, 'scratch'), HOME: join(tmp, 'home') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  mkdirSync(env.HOME);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'tree.json'), JSON.stringify({ ...AUTHORITY_FORMAT, tree: {
    workspaces: { ws: { name: 'Ops', owners: [admin], members: [owner] } }, series: {},
  } }));
  writeFileSync(join(state, 'users.json'), JSON.stringify({ [admin]: { role: 'admin' }, [owner]: { role: 'user' } }));
  let proc: ChildProcess | undefined;
  const start = async () => {
    const child = proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr!.on('data', b => { err += b; });
    await new Promise<void>((ok, fail) => {
      child.once('exit', code => fail(new Error(`server exited ${code}: ${err}`)));
      child.stdout!.on('data', b => { if (String(b).includes('rollforward on')) ok(); });
    });
  };
  const kill = async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const ended = once(proc, 'exit');
      proc.kill('SIGKILL');
      await ended;
    }
  };
  const cookies: Record<string, string> = {};
  const call = (method: string, path: string, body?: unknown, who = owner) => fetch(base + path, {
    method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const json = async (r: Promise<Response>) => {
    const res = await r;
    assert.ok(res.ok, `${res.status} ${await res.clone().text()}`);
    return res.json();
  };
  const instancePath = (id: string) => `/api/instances/${id}`;
  const closePath = (id: string) => `${instancePath(id)}/close`;
  const wakePath = (id: string) => `/api/wakes/${id}`;
  const newSeries = (name: string, who: string) => json(call('POST', '/api/series', { workspace: 'ws', name, logins: [], autonomous: false }, who));
  const newPeriod = (sid: string, label: string, who = owner) => json(call('POST', `/api/series/${sid}`, { label, quiet: true }, who));
  const schedule = (target: string, config: object = {}, who = owner) => json(call('PUT', wakePath(target), {
    at: '+3d', ...('days' in config && { times: ['10:00'], tz: 'UTC' }), ...config,
  }, who));
  const wakesFile = join(state, 'wakes.json'), stored = () => JSON.parse(readFileSync(wakesFile, 'utf8'));
  const grant = (how: 'add' | 'remove') => json(call('PUT', '/capabilities', { cap: 'period-close', [how]: [owner] }, admin));
  try {
    await start();
    for (const who of [admin, owner]) {
      const login = await entra.signIn(base, who);
      cookies[who] = login.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
      assert.ok(!(await json(call('GET', '/me', undefined, who))).can.includes('period-close'));
    }
    const { id: adminSid } = await newSeries('Admin series', admin), { id: adminPeriod } = await newPeriod(adminSid, 'Jan', admin);
    const { id: sid } = await newSeries('Owner series', owner), { id: old } = await newPeriod(sid, 'Jan');
    const { id: current } = await newPeriod(sid, 'Feb'), { id: sibling } = await newPeriod(sid, 'Mar');
    const legacy = await schedule(old, { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], times: null, text: 'Legacy recurrence' });
    const adminWake = await schedule(adminPeriod, { days: ['mon'], paused: true }, admin);
    assert.equal((await call('POST', closePath(old))).status, 200);
    assert.equal(stored().pending[legacy.id].rollover, true, 'ordinary owners keep the old rule before the grant');
    assert.equal((await call('POST', closePath(adminPeriod), undefined, admin)).status, 200);
    assert.equal(stored().pending[adminWake.id].rollover, true, 'being admin does not opt the admin owner in');
    // Fire the old recurrence without autonomous consent, so it creates a real pending request to start a new period.
    await json(call('PATCH', wakePath(legacy.id), { at: new Date(Date.now() - 1000).toISOString() }));
    for (let tries = 0; !Object.keys(stored().requests).length && tries < 80; tries++) await new Promise(ok => setTimeout(ok, 50));
    const oldRequest = Object.entries<{ series: string }>(stored().requests).find(([, r]) => r.series === sid);
    assert.ok(oldRequest, 'the old rollover request is pending');
    await json(call('PATCH', wakePath(legacy.id), { paused: true }));

    const one = await schedule(current, { text: 'One-time check' });
    const weekly = await schedule(current, { days: ['mon'], text: 'Weekly intake' });
    const paused = await schedule(current, { monthly: { kind: 'last' }, paused: true, text: 'Monthly intake' });
    const seriesWake = await schedule(sid, { days: ['tue'], text: 'Series schedule' });
    const siblingWake = await schedule(sibling, { days: ['tue'], text: 'Sibling schedule' });
    const legacyPreview = await json(call('GET', closePath(current)));
    assert.equal(legacyPreview.endSchedules, false);
    assert.equal((await call('GET', closePath(current), undefined, admin)).status, 403);
    assert.deepEqual((await grant('add'))['period-close'], [owner]);
    assert.ok((await json(call('GET', '/me'))).can.includes('period-close'));
    assert.equal((await call('POST', closePath(current), { scheduleRevision: legacyPreview.scheduleRevision })).status, 409, 'confirmation may not change after opt-in');
    assert.equal((await call('POST', closePath(current), { scheduleRevision: 'spoofed' }, admin)).status, 403, 'grant does not alter close authority');
    const plan = await json(call('GET', closePath(current)));
    assert.equal(plan.endSchedules, true);
    assert.deepEqual(new Set(plan.schedules.map(k => k.id)), new Set([one.id, weekly.id, paused.id]));
    assert.equal(plan.schedules.find(k => k.id === paused.id).paused, true);
    const later = await schedule(current, { days: ['wed'], text: 'Added after confirmation' });
    assert.equal((await call('POST', closePath(current), { scheduleRevision: plan.scheduleRevision })).status, 409);
    assert.equal((await json(call('GET', `${instancePath(current)}?peek=1`))).doc.status, 'open');
    const fresh = await json(call('GET', closePath(current)));
    const before = stored(), screen = join(root, 'series', sid, 'content', 'Feb', 'screen.json'), beforeScreen = readFileSync(screen);
    const ended = new Set([one.id, weekly.id, paused.id, later.id]);
    const expected = Object.fromEntries(Object.entries(before.pending).filter(([id]) => !ended.has(id)));
    assert.deepEqual(new Set(Object.keys(expected)), new Set([legacy.id, adminWake.id, seriesWake.id, siblingWake.id]));
    assert.equal((await call('POST', closePath(current), { scheduleRevision: fresh.scheduleRevision })).status, 200);
    assert.deepEqual(stored().pending, expected);
    assert.deepEqual(stored().requests, before.requests);

    // Reproduce the disk state after the terminal log entry but before updating either the screen or wakes.
    // Grant removal won't resurrect anything. An already-closed period's legacy rollover is untouched.
    await grant('remove');
    await kill();
    writeFileSync(wakesFile, JSON.stringify(before));
    replaceReadOnly(screen, beforeScreen);
    await start();
    assert.equal((await json(call('GET', `${instancePath(current)}?peek=1`))).doc.status, 'closed');
    assert.deepEqual(stored().pending, expected);
    assert.deepEqual(stored().requests, before.requests);
    assert.equal((await call('DELETE', `/api/requests/${oldRequest[0]}`)).status, 200, 'the old request is still dismissible');
    assert.equal((await json(call('PATCH', wakePath(legacy.id), { target: sid }))).rollover, undefined, 'the legacy schedule can still be retargeted');
  } finally {
    await kill();
    entra.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
