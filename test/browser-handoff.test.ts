import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInstance, openStore } from '../src/store.ts';
import { startMessageStore } from '../src/message-store.ts';
import { initSystem, readJson, saveTree, tree, writeJson } from '../src/system.ts';
import { authority, logins, personDir, saveLogin, secret } from '../src/logins.ts';
import { seedCatalogSites } from './catalog-fixture.ts';

const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));
async function waitWithTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

const TEST_OPTS = { timeout: 15_000 };
const alice = 'alice@demo.test';
const cookieState = (value: string) => ({
  cookies: [{ name: 'sid', value, domain: 'crm.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [],
});

let seq = 0;
let backState: unknown = cookieState('initial');
let openGate: PromiseWithResolvers<void> | undefined;
let closeGate: PromiseWithResolvers<void> | undefined;
let openSeen: PromiseWithResolvers<void> | undefined;
let closeSeen: PromiseWithResolvers<void> | undefined;
const openSessions = new Set<string>();
const openedStates: unknown[] = [];
const closedIds: string[] = [];
const pagesVisited: string[] = [];

const service = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://browser.test');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (req.method === 'GET' && u.pathname === '/sessions') {
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...openSessions].map(id => ({ id }))));
  }
  if (req.method === 'POST' && (u.pathname === '/v4/sessions' || u.pathname === '/sessions')) {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
    openedStates.push(body.state);
    openSeen?.resolve();
    await openGate?.promise;
    const id = `s${++seq}`;
    openSessions.add(id);
    return void res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id, seal: `/sessions/${id}/seal`, logV2: `/sessions/${id}/log`, cdpLog: `/sessions/${id}/cdp-log` }));
  }
  if (req.method === 'POST' && u.pathname.endsWith('/seal')) {
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sealed: true, state: backState, logCursor: 0, cdpCursor: 0, shotCursor: 0, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 } }));
  }
  if (req.method === 'DELETE' && u.pathname.startsWith('/sessions/')) {
    const id = u.pathname.split('/')[2];
    openSessions.delete(id);
    closedIds.push(id);
    closeSeen?.resolve();
    await closeGate?.promise;
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(
      u.searchParams.get('sealed') === '1' ? JSON.stringify({ deleted: true }) : JSON.stringify({ state: backState, log: [] }),
    );
  }
  if (req.method === 'GET' && u.pathname.endsWith('/page')) {
    const id = u.pathname.split('/')[2];
    pagesVisited.push(id);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: 'https://crm.example.com/app', password: false }));
  }
  res.writeHead(404).end('{}');
}).on('upgrade', (req, socket) => {
  const m = /^\/sessions\/([^/]+)\/cdp$/.exec(new URL(req.url!, 'http://browser.test').pathname);
  if (m && !openSessions.has(m[1])) {
    // Split the status line across two writes to exercise incremental peeking in passUpgrade.
    socket.write('HTTP/1.1 ');
    setTimeout(() => socket.end('404 Not Found\r\ncontent-type: application/json\r\n\r\n{"error":"no such session"}'), 5);
    return;
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n');
  socket.end(Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
});

await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
const IDLE_MS = 2000;
const FAST_BOUND_MS = IDLE_MS / 2;
Object.assign(process.env, {
  RF_BROWSER_URL: `http://127.0.0.1:${(service.address() as { port: number }).port}`,
  RF_BROWSER_KEY: 'handoff-test',
  RF_BROWSER_IDLE_MS: String(IDLE_MS),
});

const { Browsers, keepAlive, probeCapabilities, reap, removeCatalogHost, upgradeBrowser } = await import('../src/browsers.ts');
await probeCapabilities();

let root = '';
let runCounter = 0;
let keepAliveClock = new Date(2027, 5, 1, 9, 0).getTime();
const activeRuns: InstanceType<typeof Browsers>[] = [];
const extraReleases: (() => void)[] = [];

function track<T extends InstanceType<typeof Browsers>>(b: T): T {
  activeRuns.push(b);
  return b;
}

function running(label: string, loginIds = ['web:crm']) {
  const seriesId = `s-${++runCounter}-${label}`;
  saveTree({ ...tree(), series: { ...tree().series, [seriesId]: { name: 'Handoff', workspace: 'w' } } });
  const dir = join(root, 'series', seriesId);
  startMessageStore(dir);
  const inst = createInstance(seriesId, label, alice);
  writeFileSync(join(dir, 'series.json'), JSON.stringify({
    version: 1,
    owner: alice,
    epoch: 1,
    since: '',
    consent: { by: alice, at: '', workspace: 'w', logins: loginIds, autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: alice, initiator: alice, authority: authority(inst) });
  return inst;
}

function setWebsite(extra: Record<string, unknown> = {}) {
  seedCatalogSites({
    crm: { url: 'https://crm.example.com/app', hosts: [], writeback: true, added: '2026-01-01T00:00:00.000Z', ...extra },
  });
}

function setLogin(value: string, keepalive?: string) {
  saveLogin(
    alice,
    { id: 'web:crm', kind: 'website', name: 'CRM', since: '2027-01-01T00:00:00.000Z', offers: [{ id: 'web:crm', name: 'CRM' }], ...(keepalive && { keepalive }) },
    JSON.stringify(cookieState(value)),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rf-browser-handoff-'));
  initSystem(root);
  openStore(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: {} });
  writeJson('users.json', { [alice]: { role: 'admin' } });
  writeJson('capabilities.json', { keepalive: [alice] });
  writeJson('grants.json', { g1: { workspace: 'w', person: alice, site: 'crm', reason: 'test', at: '', state: 'approved' } });
  setWebsite();
  setLogin('seed');
  seq = 0;
  backState = cookieState('from-a');
  openGate = undefined;
  closeGate = undefined;
  openSeen = undefined;
  closeSeen = undefined;
  openSessions.clear();
  openedStates.length = 0;
  closedIds.length = 0;
  pagesVisited.length = 0;
});

function releaseGates() {
  openGate?.resolve();
  closeGate?.resolve();
  for (const fn of extraReleases.splice(0)) fn();
  openGate = undefined;
  closeGate = undefined;
  openSeen = undefined;
  closeSeen = undefined;
}

afterEach(async () => {
  releaseGates();
  const runs = activeRuns.splice(0);
  await Promise.all(runs.map(r => r.end().catch(() => {})));
  await Promise.all(runs.map(r => r.close().catch(() => {})));
  rmSync(root, { recursive: true, force: true });
});

after(() => new Promise<void>(ok => service.close(() => ok())));

test('idle writeback browser hands off immediately when another run arrives', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('run-a'), 1));
  const runB = track(new Browsers(running('run-b'), 1));

  const idA = await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);
  connA.destroy();
  await sleep(30);
  assert.equal(runA.bySite.size, 1, 'Run A stays warm while no one waits');

  const t0 = Date.now();
  const idB = await runB.browser('crm');
  const elapsed = Date.now() - t0;

  assert.ok(idA && idB && idA !== idB);
  assert.ok(elapsed < FAST_BOUND_MS, `expected immediate handoff, took ${elapsed}ms (IDLE_MS=${IDLE_MS})`);
  assert.equal(runA.bySite.size, 0, 'Run A closed and released');
  assert.deepEqual(openedStates, [cookieState('seed'), cookieState('from-a')], 'Run B opens from Run A writeback');
  assert.deepEqual(closedIds, [idA]);
});

test('active writeback browser is not cut when Run B arrives, but hands off immediately once Run A disconnects', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('active-a'), 1));
  const runB = track(new Browsers(running('waiting-b'), 1));

  const idA = await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);

  let bOpened = false;
  const connB = new PassThrough();
  const waitingB = runB.browser('crm', connB).then(id => { bOpened = true; return id; });

  await sleep(150);
  assert.equal(bOpened, false, 'Run B waits while Run A has an open connection');
  assert.equal(runA.bySite.size, 1, 'Run A is not interrupted while active');
  assert.equal(closedIds.length, 0);

  const t0 = Date.now();
  connA.destroy();
  const idB = await waitWithTimeout(waitingB, 5_000, 'Run B handoff');
  const elapsed = Date.now() - t0;

  assert.ok(idA && idB && idA !== idB);
  assert.ok(elapsed < FAST_BOUND_MS, `expected immediate handoff after disconnect, took ${elapsed}ms`);
  assert.equal(runA.bySite.size, 0);
  assert.deepEqual(openedStates, [cookieState('seed'), cookieState('from-a')]);
});

test('zero waiters preserves the full IDLE_MS warm cache', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('warm-a'), 1));

  await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);
  closeSeen = Promise.withResolvers<void>();
  const t0 = Date.now();
  connA.destroy();

  await sleep(300);
  assert.equal(runA.bySite.size, 1, 'browser remains warm well past immediate-handoff latency');
  assert.equal(closedIds.length, 0);

  await waitWithTimeout(closeSeen.promise, IDLE_MS + 3_000, 'idle close');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= IDLE_MS - 150, `expected browser to wait IDLE_MS (${IDLE_MS}ms), closed in ${elapsed}ms`);
  await sleep(30);
  assert.equal(runA.bySite.size, 0, 'browser closes after IDLE_MS elapses');
  assert.equal(closedIds.length, 1);
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), cookieState('from-a'));
});

test('waiter disconnecting while holder is active decrements waiters so holder keeps its IDLE_MS warm cache', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('keep-warm-a'), 1));
  const runB = track(new Browsers(running('cancel-b'), 1));

  await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);

  const connB = new PassThrough();
  const waitingB = runB.browser('crm', connB);
  await sleep(30);
  connB.destroy();
  assert.equal(await waitWithTimeout(waitingB, 5_000, 'cancelled waiter'), undefined, 'cancelled waiter returns undefined');

  connA.destroy();
  await sleep(350);
  assert.equal(runA.bySite.size, 1, 'Run A keeps its IDLE_MS warm cache after waiter cancelled');
  assert.equal(closedIds.length, 0);
});

test('repeated abandoned waits keep the holder warm and still allow immediate handoff afterwards', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('listeners-a'), 1));
  const runB = track(new Browsers(running('listeners-b'), 1));

  await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);

  for (let i = 0; i < 10; i++) {
    const connB = new PassThrough();
    const p = runB.browser('crm', connB);
    await sleep(5);
    connB.destroy();
    assert.equal(await waitWithTimeout(p, 5_000, `abandoned wait ${i}`), undefined);
  }
  assert.equal(runA.bySite.size, 1, 'holder remains connected and alive');
  connA.destroy();
  await sleep(300);
  assert.equal(runA.bySite.size, 1, 'holder keeps its warm cache when all waiters cancelled');
});

test('ending a waiting run wakes its wait immediately, responds 409 on open upgrade socket, and lets active holder stay warm', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('warm-after-end-a'), 1));
  const runB = track(new Browsers(running('ended-waiter-b'), 1));

  await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);

  const sockB = new PassThrough();
  const chunks: Buffer[] = [];
  sockB.on('data', c => chunks.push(c));
  const req = { headers: { host: '127.0.0.1' } } as IncomingMessage;
  let upgradeDone = false;
  const upgradingB = upgradeBrowser(runB, 'crm', req, sockB, Buffer.alloc(0)).then(() => { upgradeDone = true; });

  await sleep(40);
  assert.equal(upgradeDone, false, 'Run B upgrade is waiting on Run A');

  const t0 = Date.now();
  await runB.end();
  await waitWithTimeout(upgradingB, 5_000, 'upgradeBrowser wake on end()');
  assert.ok(Date.now() - t0 < FAST_BOUND_MS, 'ended waiting run woke immediately');
  assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 409 Conflict\r\n[^]*\r\n\r\nrun stopped\n$/);

  connA.destroy();
  await sleep(350);
  assert.equal(runA.bySite.size, 1, 'Run A stayed warm because ended Run B decremented waiters');
  assert.equal(closedIds.length, 0);
});

test('cut() suppresses idle closes and waiter nudges so browser stays open for reap()', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('cut-a'), 1));
  const runB = track(new Browsers(running('cut-waiter-b'), 1));
  const runC = track(new Browsers(running('cut-waiter-c'), 1));

  await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);

  const connB = new PassThrough();
  const waitingB = runB.browser('crm', connB);
  await sleep(30);

  runA.cut();
  await sleep(150);
  assert.equal(closedIds.length, 0, 'cut() must not fire a zero-delay DELETE while shutting down');
  assert.equal(runA.bySite.size, 1, 'browser remains recorded for reap()');

  const connC = new PassThrough();
  const waitingC = runC.browser('crm', connC);
  await sleep(100);
  assert.equal(closedIds.length, 0, 'nudge() after cut() must not trigger DELETE');

  connB.destroy();
  connC.destroy();
  assert.equal(await waitWithTimeout(waitingB, 5_000, 'waitingB cancel'), undefined);
  assert.equal(await waitWithTimeout(waitingC, 5_000, 'waitingC cancel'), undefined);
});

test('cut() during opening journals the session without sending DELETE until reap() recovers it', TEST_OPTS, async () => {
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();

  const runA = track(new Browsers(running('cut-opening-a'), 1));
  const pA = runA.browser('crm');
  await waitWithTimeout(openSeen.promise, 5_000, 'POST /sessions');

  // Cut the run BEFORE POST /sessions resolves.
  runA.cut();
  const gate = openGate;
  openGate = undefined;
  gate.resolve();

  assert.equal(await waitWithTimeout(pA, 5_000, 'cut opening continuation'), undefined);
  await sleep(80);
  assert.equal(closedIds.length, 0, 'cut() during opening must not send DELETE before reap()');
  const journaled = Object.keys(readJson<Record<string, unknown>>('browsers.json', {}));
  assert.equal(journaled.length, 1, 'opened session was still journaled for reap()');

  // Startup reap() closes the journaled session and writes back its state.
  backState = cookieState('reaped-after-cut');
  const { closed } = await reap();
  await waitWithTimeout(closed, 5_000, 'reap() close');
  assert.deepEqual(closedIds, journaled, 'reap() closed the journaled session');
  assert.deepEqual(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})), []);
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), cookieState('reaped-after-cut'));
  // Remove already-reaped session from runA.bySite so afterEach does not send a second DELETE.
  runA.bySite.clear();
});

test('concurrent waiters nudging an idle holder trigger only one close and serialize cleanly', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('multi-a'), 1));
  const runB = track(new Browsers(running('multi-b'), 1));
  const runC = track(new Browsers(running('multi-c'), 1));

  const idA = await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);
  connA.destroy();
  await sleep(20);

  closeGate = Promise.withResolvers<void>();
  closeSeen = Promise.withResolvers<void>();

  const pB = runB.browser('crm', new PassThrough());
  const pC = runC.browser('crm', new PassThrough());
  await waitWithTimeout(closeSeen.promise, 5_000, 'Run A DELETE');
  await sleep(30);
  assert.deepEqual(closedIds, [idA], 'only one DELETE sent for Run A despite concurrent nudges');

  const gate = closeGate;
  closeGate = undefined;
  gate.resolve();

  const first = await waitWithTimeout(Promise.race([
    pB.then(id => ({ winner: 'B' as const, id, run: runB, other: pC, otherRun: runC })),
    pC.then(id => ({ winner: 'C' as const, id, run: runC, other: pB, otherRun: runB })),
  ]), 5_000, 'first waiter open');
  assert.ok(first.id);
  const connFirst = new PassThrough();
  first.run.connected('crm', connFirst);
  backState = cookieState('from-first');
  const t0 = Date.now();
  connFirst.destroy();
  const secondId = await waitWithTimeout(first.other, 5_000, 'second waiter handoff');
  const elapsed = Date.now() - t0;

  assert.ok(secondId && secondId !== first.id);
  assert.ok(elapsed < FAST_BOUND_MS, `second waiter received immediate handoff in ${elapsed}ms`);
  assert.deepEqual(openedStates, [cookieState('seed'), cookieState('from-a'), cookieState('from-first')]);
});

test('waiter arriving while holder is still opening does not cut holder before connect, then gets immediate handoff', TEST_OPTS, async () => {
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();

  const runA = track(new Browsers(running('opening-a'), 1));
  const runB = track(new Browsers(running('opening-b'), 1));

  const pA = runA.browser('crm');
  await waitWithTimeout(openSeen.promise, 5_000, 'Run A POST');

  let bOpened = false;
  const pB = runB.browser('crm').then(id => { bOpened = true; return id; });
  await sleep(30);

  const gate = openGate;
  openGate = undefined;
  gate.resolve();

  const idA = await waitWithTimeout(pA, 5_000, 'Run A open');
  assert.ok(idA);
  const connA = new PassThrough();
  runA.connected('crm', connA);
  await sleep(100);
  assert.equal(bOpened, false, 'Run A is not cut while opening or connected');
  assert.equal(runA.bySite.size, 1);

  const t0 = Date.now();
  connA.destroy();
  const idB = await waitWithTimeout(pB, 5_000, 'Run B handoff');
  const elapsed = Date.now() - t0;
  assert.ok(idB && idB !== idA);
  assert.ok(elapsed < FAST_BOUND_MS, `immediate handoff once opening holder finishes, took ${elapsed}ms`);
});

test('opening continuation completing while a driver is attached does not evict the live driver even if original upgrade was abandoned', TEST_OPTS, async () => {
  const runA = track(new Browsers(running('driver-a'), 1));
  const runB = track(new Browsers(running('driver-waiter-b'), 1));
  const lentGate = Promise.withResolvers<void>();
  const lentGateSeen = Promise.withResolvers<void>();
  extraReleases.push(() => lentGate.resolve());

  const origLent = runA.lent.bind(runA);
  let lentCalls = 0;
  runA.lent = async (site: string, quiet?: boolean) => {
    if (++lentCalls === 2) {
      lentGateSeen.resolve();
      await lentGate.promise;
    }
    return origLent(site, quiet);
  };

  const sockA = new PassThrough();
  const req = { headers: { host: '127.0.0.1' } } as IncomingMessage;
  const upgrading = upgradeBrowser(runA, 'crm', req, sockA, Buffer.alloc(0));
  await waitWithTimeout(lentGateSeen.promise, 5_000, 'post-open lent() gate');

  const driverConn = new PassThrough();
  runA.drive('crm', alice, driverConn);
  sockA.destroy();
  let bOpened = false;
  const pB = runB.browser('crm').then(id => { bOpened = true; return id; });
  await sleep(30);

  lentGate.resolve();
  await waitWithTimeout(upgrading, 5_000, 'upgradeBrowser finish');
  await sleep(150);
  assert.equal(runA.bySite.size, 1, 'live driver must not be evicted by opening continuation or abandoned upgrade');
  assert.equal(closedIds.length, 0);
  assert.equal(bOpened, false, 'Run B still waits while driver is connected');

  const t0 = Date.now();
  driverConn.destroy();
  const idB = await waitWithTimeout(pB, 5_000, 'Run B handoff after driver disconnect');
  assert.ok(idB);
  assert.ok(Date.now() - t0 < FAST_BOUND_MS, 'immediate handoff once driver disconnects');
});

test('upgradeBrowser socket destroyed during open hands off immediately to waiting run', TEST_OPTS, async () => {
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();

  const runA = track(new Browsers(running('abandoned-a'), 1));
  const runB = track(new Browsers(running('abandoned-b'), 1));

  const sockA = new PassThrough();
  const req = { headers: { host: '127.0.0.1' } } as IncomingMessage;
  const upgrading = upgradeBrowser(runA, 'crm', req, sockA, Buffer.alloc(0));
  await waitWithTimeout(openSeen.promise, 5_000, 'POST /sessions');

  sockA.destroy();
  const pB = runB.browser('crm');
  await sleep(20);

  const t0 = Date.now();
  const gate = openGate;
  openGate = undefined;
  gate.resolve();
  await waitWithTimeout(upgrading, 5_000, 'abandoned upgrade');

  const idB = await waitWithTimeout(pB, 5_000, 'Run B handoff');
  const elapsed = Date.now() - t0;
  assert.ok(idB);
  assert.ok(elapsed < FAST_BOUND_MS, `abandoned open handed off in ${elapsed}ms`);
  assert.equal(runA.bySite.size, 0);
});

test('abandoned print browser upgrade closes immediately without leaking a session', TEST_OPTS, async () => {
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();
  closeSeen = Promise.withResolvers<void>();

  const runA = track(new Browsers(running('abandoned-print', []), 1));

  const sock = new PassThrough();
  const req = { headers: { host: '127.0.0.1' } } as IncomingMessage;
  const upgrading = upgradeBrowser(runA, 'print', req, sock, Buffer.alloc(0));
  await waitWithTimeout(openSeen.promise, 5_000, 'print POST /sessions');

  sock.destroy();
  const t0 = Date.now();
  const gate = openGate;
  openGate = undefined;
  gate.resolve();
  await waitWithTimeout(upgrading, 5_000, 'abandoned print upgrade');
  await waitWithTimeout(closeSeen.promise, 5_000, 'abandoned print DELETE');

  assert.ok(Date.now() - t0 < FAST_BOUND_MS, 'abandoned print browser closed immediately');
  assert.equal(closedIds.length, 1);
  await sleep(20);
  assert.equal(runA.bySite.size, 0);
});

test('writeback: false runs open concurrently without waiting, nudging, or writing state back', TEST_OPTS, async () => {
  setWebsite({ writeback: false });
  const runA = track(new Browsers(running('nowb-a'), 1));
  const runB = track(new Browsers(running('nowb-b'), 1));

  const idA = await runA.browser('crm');
  const connA = new PassThrough();
  runA.connected('crm', connA);
  connA.destroy();
  await sleep(20);

  const t0 = Date.now();
  const idB = await runB.browser('crm');
  assert.ok(idA && idB && idA !== idB);
  assert.ok(Date.now() - t0 < FAST_BOUND_MS);
  assert.equal(runA.bySite.size, 1, 'Run B did not nudge writeback:false Run A');
  assert.equal(closedIds.length, 0);

  backState = cookieState('never-written');
  await Promise.all([runA.close(), runB.close()]);
  assert.deepEqual(openedStates, [cookieState('seed'), cookieState('seed')]);
  assert.deepEqual(JSON.parse(secret(alice, 'web:crm')), cookieState('seed'));
});

test('keepAlive nudges an idle run browser and skips this turn without blocking, then refreshes on next sweep', TEST_OPTS, async () => {
  const future = new Date(keepAliveClock + 86_400_000).toISOString();
  setWebsite({ keepalive: '/app', every: 5 });

  setLogin('no-ka');
  const runIdleNoKa = track(new Browsers(running('ka-no'), 1));
  await runIdleNoKa.browser('crm');
  const c0 = new PassThrough();
  runIdleNoKa.connected('crm', c0);
  c0.destroy();
  await sleep(20);
  keepAliveClock += 10 * 60_000;
  await keepAlive(new Date(keepAliveClock));
  assert.equal(runIdleNoKa.bySite.size, 1, 'keepAlive does not nudge warm browser when login has no keepalive');
  assert.equal(pagesVisited.length, 0);
  await runIdleNoKa.close();

  setLogin('active-ka', future);
  const runActive = track(new Browsers(running('ka-active'), 1));
  await runActive.browser('crm');
  const c1 = new PassThrough();
  runActive.connected('crm', c1);
  keepAliveClock += 10 * 60_000;
  const tActive = Date.now();
  await keepAlive(new Date(keepAliveClock));
  assert.ok(Date.now() - tActive < FAST_BOUND_MS, 'keepAlive does not block on an active run');
  assert.equal(runActive.bySite.size, 1, 'active run is not interrupted by keepAlive');
  assert.equal(pagesVisited.length, 0);

  backState = cookieState('from-active-run');
  c1.destroy();
  await sleep(20);
  assert.equal(runActive.bySite.size, 1);

  // Even when the nudged run's close is slow, keepAlive returns immediately (no serial sweep stall!)
  closeGate = Promise.withResolvers<void>();
  closeSeen = Promise.withResolvers<void>();
  openedStates.length = 0;
  keepAliveClock += 10 * 60_000;
  const tNudge = Date.now();
  await keepAlive(new Date(keepAliveClock));
  assert.ok(Date.now() - tNudge < FAST_BOUND_MS, 'keepAlive nudged and skipped without waiting for slow close');
  await waitWithTimeout(closeSeen.promise, 5_000, 'nudged run DELETE');
  assert.equal(pagesVisited.length, 0, 'skipped turn does not open keepalive yet');

  // Once the nudged run finishes closing, the next keepAlive sweep runs immediately (lastTurn was reset!) even at the same timestamp
  const gate = closeGate;
  closeGate = undefined;
  gate.resolve();
  await sleep(30);
  assert.equal(runActive.bySite.size, 0, 'idle run finished closing');

  await keepAlive(new Date(keepAliveClock));
  assert.equal(pagesVisited.length, 1, 'next keepAlive sweep runs immediately because lastTurn was reset');
  assert.deepEqual(openedStates, [cookieState('from-active-run')], 'keepAlive opened from the idle run writeback state');
  assert.equal(logins(alice).find(l => l.id === 'web:crm')?.expired, undefined);
});

test('removeCatalogHost invalidates open run browsers and destroys active CDP connections via closeUnlent', TEST_OPTS, async () => {
  setWebsite({ hosts: ['extra.crm.example.com'] });
  const run = track(new Browsers(running('remove-host'), 1));
  const id = await run.browser('crm');
  assert.ok(id);
  const conn = new PassThrough();
  run.connected('crm', conn);

  await removeCatalogHost({ email: alice, name: 'Alice', role: 'admin', groups: [] }, 'crm', 'extra.crm.example.com');
  await run.closeUnlent();

  assert.equal(conn.destroyed, true, 'active CDP connection is cut when an allowed host is removed');
  assert.equal(run.bySite.size, 0, 'open run browser session is closed when allowed hosts shrink');
  assert.ok(closedIds.includes(id), 'browser service session was closed');
});

test('cut() followed by end() while writeback openSession is in flight closes session and releases lock', TEST_OPTS, async () => {
  // Case 1: cut() then end() BEFORE POST /sessions resolves.
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();
  const runA = track(new Browsers(running('cut-end-mid-open-a'), 1));
  const pA = runA.browser('crm');
  await waitWithTimeout(openSeen.promise, 5_000, 'POST /sessions (case 1)');

  runA.cut();
  const endingA = runA.end();
  const gate1 = openGate;
  openGate = undefined;
  gate1.resolve();

  assert.equal(await waitWithTimeout(pA, 5_000, 'pA settle'), undefined);
  await waitWithTimeout(endingA, 5_000, 'runA.end() settle');
  assert.equal(runA.bySite.size, 0, 'dead mid-open entry removed from bySite');
  assert.equal(closedIds.length, 1, 'remote session was closed after cut()+end()');
  assert.equal(openSessions.size, 0, 'no leaked remote container');
  assert.deepEqual(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})), [], 'journal cleaned up');

  // Lock in `held` must be released immediately so another run can open right away.
  const runB = track(new Browsers(running('cut-end-mid-open-b'), 1));
  const t0 = Date.now();
  const idB = await waitWithTimeout(runB.browser('crm'), FAST_BOUND_MS, 'runB acquires released writeback lock');
  assert.ok(idB);
  assert.ok(Date.now() - t0 < FAST_BOUND_MS);
  await runB.end();

  // Case 2: cut() -> POST /sessions resolves during drainCalls -> end() called afterwards.
  closedIds.length = 0;
  openGate = Promise.withResolvers<void>();
  openSeen = Promise.withResolvers<void>();
  const runC = track(new Browsers(running('cut-resolve-end-c'), 1));
  const pC = runC.browser('crm');
  await waitWithTimeout(openSeen.promise, 5_000, 'POST /sessions (case 2)');

  runC.cut();
  const gate2 = openGate;
  openGate = undefined;
  gate2.resolve();
  assert.equal(await waitWithTimeout(pC, 5_000, 'pC settle after cut'), undefined);
  assert.equal(closedIds.length, 0, 'cut() alone still defers close for reap()');

  await waitWithTimeout(runC.end(), 5_000, 'runC.end() closes cut-deferred session');
  assert.equal(runC.bySite.size, 0);
  assert.equal(closedIds.length, 1, 'end() closed the session that resolved after cut()');
  assert.equal(openSessions.size, 0);

  const runD = track(new Browsers(running('cut-resolve-end-d'), 1));
  const idD = await waitWithTimeout(runD.browser('crm'), FAST_BOUND_MS, 'runD acquires released writeback lock');
  assert.ok(idD);
  await runD.end();
});

test('upgradeBrowser hitting upstream 404 evicts dead session so subsequent upgrade opens a fresh browser and preserves 101 frames', TEST_OPTS, async () => {
  const run = track(new Browsers(running('upgrade-404-evict'), 1));
  const id1 = await run.browser('crm');
  assert.ok(id1);
  assert.equal(run.bySite.get('crm')?.id, id1);

  // Simulate remote browser service restart / session expiry.
  openSessions.delete(id1);

  const readAll = (stream: PassThrough) => new Promise<Buffer>(ok => {
    const chunks: Buffer[] = [];
    stream.on('data', c => chunks.push(Buffer.from(c)));
    stream.on('end', () => ok(Buffer.concat(chunks)));
  });

  const req = { headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' } } as IncomingMessage;
  const sock1 = new PassThrough();
  const resp1P = readAll(sock1);
  await waitWithTimeout(upgradeBrowser(run, 'crm', req, sock1, Buffer.alloc(0)), 5_000, 'first upgradeBrowser');
  const resp1 = (await waitWithTimeout(resp1P, 5_000, '404 response body')).toString('utf8');
  assert.match(resp1, /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.match(resp1, /no such session/);
  assert.equal(run.bySite.size, 0, 'upstream 404 evicted dead entry from bySite');

  // Immediately reconnect on the same run: must open a fresh session and preserve trailing WS bytes intact.
  const sock2 = new PassThrough();
  const resp2P = readAll(sock2);
  await waitWithTimeout(upgradeBrowser(run, 'crm', req, sock2, Buffer.alloc(0)), 5_000, 'second upgradeBrowser');
  const resp2 = await waitWithTimeout(resp2P, 5_000, '101 response + trailing frame');
  const headEnd = resp2.indexOf('\r\n\r\n');
  assert.ok(headEnd > 0);
  assert.match(resp2.subarray(0, headEnd).toString('latin1'), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.deepEqual(resp2.subarray(headEnd + 4), Buffer.from([0x81, 0x02, 0x6f, 0x6b]), 'coalesced binary WS frame preserved byte-for-byte');

  const id2 = run.bySite.get('crm')?.id;
  assert.ok(id2 && id2 !== id1, `opened fresh session (${id2}) after evicting dead session (${id1})`);
  assert.equal(openSessions.has(id2), true);
  assert.equal(readJson<Record<string, unknown>>('browsers.json', {})[id1], undefined, 'evicted session journal cleared');
});
