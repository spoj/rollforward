import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTHORITY_FORMAT } from '../src/authority-format.ts';
import { messagesFile, readMessages, storedMessage } from '../src/message-store.ts';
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
  const env: NodeJS.ProcessEnv = { ...process.env, ...entra.env(base), RF_ADMINS: admin, RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '100', RF_SCRATCH: join(tmp, 'scratch'), HOME: join(tmp, 'home') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL', 'RF_PERIOD_CLOSE_SERIES']) delete env[key];
  mkdirSync(env.HOME!);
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
  const confirmedPath = (id: string) => `${instancePath(id)}/close-confirmed`;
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
    const { id: unlisted } = await newSeries('Other series', admin), { id: unlistedPeriod } = await newPeriod(unlisted, 'Jan', admin);
    const { id: sid } = await newSeries('Owner series', owner), { id: old } = await newPeriod(sid, 'Jan');
    const { id: current } = await newPeriod(sid, 'Feb'), { id: sibling } = await newPeriod(sid, 'Mar');
    const legacy = await schedule(old, { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], times: null, text: 'Legacy recurrence' });
    const adminWake = await schedule(adminPeriod, { days: ['mon'], paused: true }, admin);
    const unlistedWake = await schedule(unlistedPeriod, { days: ['mon'], paused: true }, admin);
    assert.equal((await call('POST', closePath(old))).status, 200);
    const { id: defaultPeriod } = await newPeriod(sid, 'Default');
    const defaultWake = await schedule(defaultPeriod, { days: ['mon'], paused: true });
    const defaultOne = await schedule(defaultPeriod);
    const defaultRequest = await schedule(defaultPeriod, { days: ['tue'], paused: true, text: 'Future rollover request' }, admin);
    const defaultPreview = await json(call('GET', closePath(defaultPeriod)));
    const futureRollover = defaultPreview.schedules.find(k => k.id === defaultRequest.id);
    assert.deepEqual([futureRollover.requestOnly, futureRollover.from, futureRollover.rollsOver], [true, admin, true]);
    assert.deepEqual(defaultPreview.requests, [], 'a future wake is not already waiting for approval');
    assert.equal(stored().pending[legacy.id].rollover, true, 'ordinary owners keep the old rule before the grant');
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
    const future = await schedule(current, { days: ['fri'], paused: true, text: 'Future pilot request' }, admin);
    const beforeLegacy = await json(call('GET', closePath(current)));
    assert.equal(beforeLegacy.schedules.find(k => k.id === one.id).requestOnly, undefined);
    // An old wake without the request flag also cannot run automatically. Change only that flag.
    await kill();
    const oldFormat = stored();
    delete oldFormat.pending[one.id].request;
    writeFileSync(wakesFile, JSON.stringify(oldFormat));
    await start();
    const legacyPreview = await json(call('GET', closePath(current)));
    const legacyRequest = legacyPreview.schedules.find(k => k.id === one.id);
    assert.deepEqual([legacyRequest.requestOnly, legacyRequest.from, legacyRequest.rollsOver], [true, owner, false]);
    assert.equal((await call('POST', confirmedPath(current), { scheduleRevision: beforeLegacy.scheduleRevision })).status, 409, 'a change in request-only status invalidates the preview');
    assert.equal(legacyPreview.endSchedules, false);
    assert.equal((await call('POST', closePath(current), { scheduleRevision: legacyPreview.scheduleRevision })).status, 400, 'the old route rejects confirmations even with the pilot off');
    assert.equal((await call('POST', confirmedPath(current))).status, 400, 'the confirmed route always requires a revision');
    assert.equal((await call('GET', confirmedPath(current))).status, 405);
    const nonOwnerPreview = await call('GET', closePath(current), undefined, admin);
    assert.equal(nonOwnerPreview.status, 403);
    assert.doesNotMatch(await nonOwnerPreview.text(), /Future pilot request/);
    assert.deepEqual((await grant('add'))['period-close'], [owner]);
    assert.ok((await json(call('GET', '/me'))).can.includes('period-close'));
    assert.equal((await json(call('GET', closePath(current)))).endSchedules, false, 'grant without allowlist keeps the default');

    const beforeDefault = stored();
    assert.equal((await call('POST', closePath(defaultPeriod))).status, 200);
    await kill();
    writeFileSync(wakesFile, JSON.stringify(beforeDefault));
    env.RF_PERIOD_CLOSE_SERIES = ` ${sid}, ${adminSid} `;
    await start();
    assert.equal(stored().pending[defaultWake.id].rollover, true, 'interrupted default Close still rolls over after the owner enters the pilot');
    assert.equal(stored().pending[defaultWake.id].paused, true);
    assert.equal(stored().pending[defaultRequest.id].rollover, true, 'default Close still rolls a request-only recurrence over');
    assert.equal(stored().pending[defaultRequest.id].request, true, 'rollover does not grant automatic run authority');
    assert.equal(stored().pending[defaultOne.id], undefined);
    assert.equal((await json(call('GET', closePath(adminPeriod), undefined, admin))).endSchedules, false, 'the allowlist does not implicitly grant an admin the pilot');
    assert.equal((await call('POST', closePath(adminPeriod), undefined, admin)).status, 200);
    assert.equal(stored().pending[adminWake.id].rollover, true);
    const transfer = (series: string, to: string) => call('PUT', `/api/series/${series}/owner`, { owner: to }, admin);
    assert.equal((await transfer(unlisted, owner)).status, 200);
    assert.equal((await json(call('GET', closePath(unlistedPeriod)))).endSchedules, false, 'transfer to a pilot owner keeps an unlisted series out');
    assert.equal((await call('POST', closePath(unlistedPeriod))).status, 200);
    assert.equal(stored().pending[unlistedWake.id].rollover, true);

    assert.equal((await call('POST', confirmedPath(current), { scheduleRevision: legacyPreview.scheduleRevision })).status, 409, 'confirmation may not change after opt-in');
    assert.equal((await call('POST', confirmedPath(current), { scheduleRevision: legacyPreview.scheduleRevision }, admin)).status, 403, 'grant does not alter close authority');
    const plan = await json(call('GET', closePath(current)));
    assert.equal(plan.endSchedules, true);
    assert.deepEqual(new Set(plan.schedules.map(k => k.id)), new Set([one.id, weekly.id, paused.id, future.id]));
    const futureEnd = plan.schedules.find(k => k.id === future.id);
    assert.deepEqual([futureEnd.requestOnly, futureEnd.from, futureEnd.rollsOver], [true, admin, false]);
    assert.equal(plan.schedules.find(k => k.id === paused.id).paused, true);
    assert.equal((await call('POST', closePath(current))).status, 409, 'an old client cannot end a pilot schedule with no preview');
    assert.equal((await call('POST', closePath(current), { scheduleRevision: plan.scheduleRevision })).status, 400, 'the old route cannot apply even the current confirmation');
    for (const revision of [null, '', true, 'wrong']) {
      assert.equal((await call('POST', confirmedPath(current), { scheduleRevision: revision })).status, 400);
    }
    assert.equal((await call('POST', confirmedPath(current), { scheduleRevision: '0'.repeat(64) })).status, 409);
    assert.equal((await call('POST', `${instancePath(current)}/rename?as=Apr`, undefined, admin)).status, 200);
    const { id: replacement } = await newPeriod(sid, 'Feb');
    const closeWith = (p: { scheduleRevision: string }) => call('POST', confirmedPath(current), { scheduleRevision: p.scheduleRevision });
    const currentPlan = () => json(call('GET', closePath(current)));
    const detail = (id: string) => json(call('GET', `${instancePath(id)}?peek=1`));
    assert.equal((await closeWith(plan)).status, 409, 'a confirmation for Feb cannot close the renamed Apr');
    assert.equal((await detail(replacement)).doc.status, 'open');
    const beforeTransfer = await currentPlan();
    const book = join(root, 'series', sid);
    const appendAsk = (seq: number, epoch: number, text: string) => {
      const id = (readMessages(book).at(-1)?.id ?? 0) + 1;
      appendFileSync(messagesFile(book), JSON.stringify(storedMessage(id, { instance: current }, {
        seq, at: new Date().toISOString(), by: 'agent', op: 'comment', thread: `c${seq}`, ask: 'proposal', text,
        authorityOwner: owner, authorityEpoch: epoch,
      })) + '\n');
    };
    const staleSeq = (await detail(current)).log.at(-1).seq + 1;
    await kill();
    appendAsk(staleSeq, beforeTransfer.identity.epoch, 'Proposal before transfer');
    await start();
    const withOldAsk = await currentPlan();
    assert.deepEqual(withOldAsk.asks.map(a => a.id), [`c${staleSeq}`]);
    assert.equal((await transfer(sid, admin)).status, 200);
    assert.equal((await closeWith(withOldAsk)).status, 403);
    assert.equal((await transfer(sid, owner)).status, 200);
    assert.deepEqual((await currentPlan()).asks, [], 'a retired proposal is not accepted at Close');
    assert.equal((await closeWith(beforeTransfer)).status, 409, 'old confirmation cannot survive an owner round trip even when effects match');

    const beforeRequest = await currentPlan();
    const requestWake = await schedule(current, { at: 'now', text: 'A pending instance request' }, admin);
    const requestOnly = await schedule(replacement, { at: 'now', text: 'Only a request' }, admin);
    for (let tries = 0; !(stored().requests[requestWake.id] && stored().requests[requestOnly.id]) && tries < 80; tries++) await new Promise(ok => setTimeout(ok, 50));
    const replacementPlan = await json(call('GET', closePath(replacement)));
    assert.deepEqual(replacementPlan.requests.map(r => r.id), [requestOnly.id]);
    assert.deepEqual(replacementPlan.schedules, []);
    assert.equal((await call('POST', closePath(replacement))).status, 409, 'a request alone still needs a pilot confirmation');
    assert.equal((await call('DELETE', `/api/requests/${requestOnly.id}`)).status, 200);
    assert.equal(stored().requests[requestWake.id]?.target, current);
    assert.equal((await closeWith(beforeRequest)).status, 409, 'a new request not shown at confirmation changes the plan');
    const beforeAsk = await currentPlan(), freshSeq = (await detail(current)).log.at(-1).seq + 1;
    await kill();
    appendAsk(freshSeq, beforeAsk.identity.epoch, 'Proposal in the current epoch');
    await start();
    assert.equal((await closeWith(beforeAsk)).status, 409, 'a new outstanding ask changes the plan');
    const beforeEdit = await currentPlan();
    assert.deepEqual(beforeEdit.requests.map(r => r.id), [requestWake.id]);
    assert.deepEqual(beforeEdit.asks, [{ id: `c${freshSeq}`, text: 'Proposal in the current epoch' }]);
    const later = await schedule(current, { days: ['wed'], text: 'Added after confirmation' });
    assert.equal((await closeWith(beforeEdit)).status, 409);
    assert.equal((await detail(current)).doc.status, 'open');
    const fresh = await currentPlan();
    const before = stored(), screen = join(root, 'series', sid, 'content', 'Apr', 'screen.json'), beforeScreen = readFileSync(screen);
    const ended = new Set([one.id, weekly.id, paused.id, future.id, later.id]);
    const expected = Object.fromEntries(Object.entries(before.pending).filter(([id]) => !ended.has(id)));
    assert.deepEqual(new Set(Object.keys(expected)), new Set([legacy.id, adminWake.id, defaultWake.id, defaultRequest.id, unlistedWake.id, seriesWake.id, siblingWake.id]));
    assert.equal((await closeWith(fresh)).status, 200);
    assert.deepEqual(stored().pending, expected);
    assert.deepEqual(Object.keys(stored().requests), [oldRequest[0]]);
    const terminal = (await detail(current)).log.find(e => e.op === 'close');
    assert.deepEqual(terminal.accepted, [`c${freshSeq}`]);
    assert.deepEqual(terminal.rolloverWakes, []);

    // Replay a durable pilot Close without either screen or scheduler cleanup. A malformed list disables the whole pilot.
    await kill();
    writeFileSync(wakesFile, JSON.stringify(before));
    replaceReadOnly(screen, beforeScreen);
    env.RF_PERIOD_CLOSE_SERIES = `${sid},*`;
    await start();
    assert.equal((await json(call('GET', closePath(replacement)))).endSchedules, false);
    assert.equal((await detail(current)).doc.status, 'closed');
    assert.deepEqual(stored().pending, expected);
    assert.deepEqual(Object.keys(stored().requests), [oldRequest[0]]);
    assert.equal((await call('DELETE', `/api/requests/${oldRequest[0]}`)).status, 200, 'the old request is still dismissible');
    assert.equal((await json(call('PATCH', wakePath(legacy.id), { target: sid }))).rollover, undefined, 'the legacy schedule can still be retargeted');
  } finally {
    await kill();
    entra.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
