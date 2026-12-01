import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { connect as tcpConnect, createServer as createTcpServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInstance, instance, openStore } from '../src/store.ts';
import { startMessageStore } from '../src/message-store.ts';
import { initSystem, readJson, rfDir, saveTree, tree, writeJson } from '../src/system.ts';
import { authority, logins, personDir, saveLogin, secret } from '../src/logins.ts';
import { committed } from '../src/git.ts';

const TEST_OPTS = { timeout: 20_000 };
const ALICE = 'alice@demo.test';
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

const cookieState = (value: string) => ({
  cookies: [{ name: 'sid', value, domain: 'erp.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [],
});

let seq = 0;
type MockSession = {
  sealed: boolean;
  state: unknown;
  http: any[];
  cdp: any[];
  shots: any[];
};
const remoteSessions = new Map<string, MockSession>();
let sealFailStatus = 0;
let deleteFailStatus = 0;
let capFailStatus = 0;
let sealAbortMidBodyOnce = false;
const deleteFailIds = new Set<string>();
const ttlSealedIds = new Set<string>();
let defaultShotCount = 1;
let sealDroppedShots = 0;
let defaultBackState: unknown = cookieState('refreshed');
const sealGates = new Map<string, PromiseWithResolvers<void>>();
const sealSeen = new Map<string, PromiseWithResolvers<void>>();
const sealOrder: string[] = [];
let activeSeals = 0;
let maxConcurrentSeals = 0;
let pageGate: PromiseWithResolvers<void> | undefined;
let pageSeen: PromiseWithResolvers<void> | undefined;
let sessionsListGate: PromiseWithResolvers<void> | undefined;
let sessionsListSeen: PromiseWithResolvers<void> | undefined;
let createGate: PromiseWithResolvers<void> | undefined;
let createSeen: PromiseWithResolvers<string> | undefined;
let openCount = 0;
let pageVisits = 0;
let shotGetCount = 0;
let upgradeMode: '101-close' | '404-split' = '101-close';

const mockService = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://127.0.0.1');
  if (req.method === 'GET' && u.pathname === '/capabilities') {
    if (capFailStatus) return void res.writeHead(capFailStatus).end('{"error":"capabilities unavailable"}');
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.3.4', auditV2: 2, seal: true, activity: true }));
  }
  if (req.method === 'GET' && u.pathname === '/sessions') {
    sessionsListSeen?.resolve();
    await sessionsListGate?.promise;
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...remoteSessions.keys()].map(id => ({ id }))));
  }
  if (req.method === 'POST' && u.pathname === '/sessions') {
    openCount++;
    const raw = Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString();
    const body = JSON.parse(raw);
    const id = `seam${++seq}`;
    const shots = Array.from({ length: defaultShotCount }, (_, i) => ({
      seq: i + 1,
      at: '2026-11-30T10:00:01Z',
      url: 'https://erp.example.com/app',
      trigger: 'nav',
      httpCursor: 1,
      cdpCursor: 0,
      jpeg: Buffer.from(`jpg-${i + 1}`).toString('base64'),
    }));
    remoteSessions.set(id, {
      sealed: false,
      state: defaultBackState,
      http: [{
        n: 1, descV: 1, redactV: 1, extractorV: 1, surface: 'browser', target: { site: 'erp' }, seq: 1,
        t: '2026-11-30T10:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
        path: '/app', url: 'https://erp.example.com/app', method: 'GET', effectiveMethod: 'GET',
        methodSource: 'wire', isWrite: false, prefixBytes: 0, bodyComplete: true, decodeComplete: true,
        completeness: { transport: 'not-read', decode: 'none', extract: 'none' }, actions: [],
        status: 200, dispatch: 'dispatched',
      }],
      cdp: [],
      shots,
    });
    createSeen?.resolve(id);
    await createGate?.promise;
    return void res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      id,
      cdp: `/sessions/${id}/cdp`,
      view: `/sessions/${id}/view`,
      ...(body.audit && { shots: `/sessions/${id}/shots` }),
      seal: `/sessions/${id}/seal`,
      logV2: `/sessions/${id}/log`,
      cdpLog: `/sessions/${id}/cdp-log`,
      activity: `/sessions/${id}/view/activity`,
    }));
  }
  const m = /^\/sessions\/([^/]+)(.*)$/.exec(u.pathname);
  if (!m) return void res.writeHead(404).end('{"error":"not found"}');
  const [, id, rest] = m;
  const sess = remoteSessions.get(id);
  if (!sess) return void res.writeHead(404).end('{"error":"no such session"}');

  if (rest === '/seal' && req.method === 'POST') {
    sealOrder.push(id);
    activeSeals++;
    maxConcurrentSeals = Math.max(maxConcurrentSeals, activeSeals);
    try {
      sealSeen.get(id)?.resolve();
      await sealGates.get(id)?.promise;
      if (sealAbortMidBodyOnce) {
        sealAbortMidBodyOnce = false;
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
        res.write('{"sealed":true,"part');
        setTimeout(() => res.socket?.destroy(), 5);
        return;
      }
      if (sealFailStatus) return void res.writeHead(sealFailStatus).end('{"error":"seal unavailable"}');
      sess.sealed = true;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        sealed: true,
        state: sess.state,
        logCursor: sess.http.at(-1)?.n ?? 0,
        cdpCursor: sess.cdp.at(-1)?.n ?? 0,
        shotCursor: sess.shots.at(-1)?.seq ?? 0,
        gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: sealDroppedShots, refusedFull: 0 },
      }));
    } finally {
      activeSeals--;
    }
  }
  if (rest === '/log' && req.method === 'GET') {
    const afterCursor = Number(u.searchParams.get('after') ?? '0');
    const entries = sess.http.filter(e => e.n > afterCursor);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      oldestCursor: sess.http[0]?.n ?? 0,
      nextCursor: sess.http.at(-1)?.n ?? afterCursor,
      hasMore: false,
      dropped: 0,
      entries,
    }));
  }
  if (rest === '/cdp-log' && req.method === 'GET') {
    const afterCursor = Number(u.searchParams.get('after') ?? '0');
    const entries = sess.cdp.filter(e => e.n > afterCursor);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      oldestCursor: sess.cdp[0]?.n ?? 0,
      nextCursor: sess.cdp.at(-1)?.n ?? afterCursor,
      hasMore: false,
      dropped: 0,
      entries,
    }));
  }
  if (rest === '/shots' && req.method === 'GET') {
    shotGetCount++;
    const afterCursor = Number(u.searchParams.get('after') ?? '0');
    const allAfter = sess.shots.filter(s => s.seq > afterCursor);
    const page = allAfter.slice(0, 50);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      items: page,
      nextSeq: page.at(-1)?.seq ?? afterCursor,
      hasMore: allAfter.length > page.length,
    }));
  }
  if (rest === '/page' && req.method === 'GET') {
    pageVisits++;
    pageSeen?.resolve();
    await pageGate?.promise;
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: 'https://erp.example.com/app', password: false }));
  }
  if (rest === '' && req.method === 'DELETE') {
    if (deleteFailStatus || deleteFailIds.has(id)) return void res.writeHead(deleteFailStatus || 503).end('{"error":"delete unavailable"}');
    remoteSessions.delete(id);
    ttlSealedIds.delete(id);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(
      u.searchParams.get('sealed') === '1' ? JSON.stringify({ deleted: true }) : JSON.stringify({ state: sess.state, log: sess.http }),
    );
  }
  if (rest.startsWith('/files/') && ttlSealedIds.has(id)) {
    return void res.writeHead(410).end('{"error":"session sealed"}');
  }
  res.writeHead(404).end('{"error":"not found"}');
}).on('upgrade', (req, socket) => {
  const m = /^\/sessions\/([^/]+)\/cdp/.exec(req.url ?? '');
  if (m && ttlSealedIds.has(m[1])) {
    socket.end('HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\n\r\nsealed');
    return;
  }
  if (upgradeMode === '404-split') {
    socket.write('HTTP/1.1 ');
    setTimeout(() => socket.end('404 Not Found\r\ncontent-type: text/plain\r\n\r\ngone'), 5);
    return;
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n');
  setTimeout(() => socket.end(Buffer.from([0x81, 0x02, 0x6f, 0x6b])), 10);
});

await new Promise<void>(ok => mockService.listen(0, '127.0.0.1', ok));
const servicePort = (mockService.address() as { port: number }).port;

Object.assign(process.env, {
  RF_BROWSER_URL: `http://127.0.0.1:${servicePort}`,
  RF_BROWSER_KEY: 'seam-test-key',
  RF_BROWSER_IDLE_MS: '2000',
  RF_BROWSER_CLOSE_MS: '2000',
  RF_BROWSER_FINALIZE_ATTEMPTS: '2',
  RF_BROWSER_FINALIZE_BACKOFF_MS: '5',
  RF_MAX_RUNS: '0',
});

const { BrowserIncompatibleError, Browsers, keepAlive, passUpgrade, purgeBrowserManifests, readBrowserAudit, readBrowserAuditShot, reap, releaseReapHolds, upgradeBrowser } = await import('../src/browsers.ts');
const { recover } = await import('../src/waker.ts');

let root = '';
let instSeq = 0;
let kaClock = new Date(2028, 1, 1, 9, 0).getTime();

function setupSite(extra: Record<string, unknown> = {}) {
  mkdirSync(personDir(ALICE), { recursive: true });
  writeFileSync(join(personDir(ALICE), 'websites.json'), JSON.stringify({
    erp: {
      url: 'https://erp.example.com/',
      hosts: [],
      writeback: true,
      added: '2026-11-30T00:00:00Z',
      profile: { what: 'ERP', category: 'company', risk: 'low', flags: [] },
      checks: { 'erp.example.com': { verdict: 'pass', why: 'ok' } },
      ...extra,
    },
  }));
}

function setupLogin(cookieVal = 'initial', keepalive?: string) {
  saveLogin(ALICE, {
    id: 'web:erp',
    kind: 'website',
    name: 'erp',
    since: '2026-11-30T00:00:00Z',
    offers: [{ id: 'web:erp', name: 'erp' }],
    ...(keepalive ? { keepalive } : {}),
  }, JSON.stringify(cookieState(cookieVal)));
}

function makeRunningInstance(label: string) {
  const sid = `s-${++instSeq}-${label}`;
  saveTree({ ...tree(), series: { ...tree().series, [sid]: { name: 'Seam', workspace: 'w' } } });
  const sdir = join(root, 'series', sid);
  startMessageStore(sdir);
  const inst = createInstance(sid, label, ALICE);
  writeFileSync(join(sdir, 'series.json'), JSON.stringify({
    version: 1,
    owner: ALICE,
    epoch: 1,
    since: '2026-11-30T00:00:00Z',
    consent: { by: ALICE, at: '2026-11-30T00:00:00Z', workspace: 'w', logins: ['web:erp'], autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE, authority: authority(inst) });
  return inst;
}

beforeEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), 'rf-browsers-seam-'));
  initSystem(root);
  openStore(root);
  saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [] } }, series: {} });
  writeJson('users.json', { [ALICE]: { role: 'admin' } });
  writeJson('capabilities.json', { keepalive: [ALICE] });
  writeJson('grants.json', {
    g1: { workspace: 'w', person: ALICE, site: 'erp', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
  });
  remoteSessions.clear();
  sealFailStatus = 0;
  deleteFailStatus = 0;
  capFailStatus = 0;
  sealAbortMidBodyOnce = false;
  deleteFailIds.clear();
  ttlSealedIds.clear();
  releaseReapHolds();
  defaultShotCount = 1;
  sealDroppedShots = 0;
  defaultBackState = cookieState('refreshed');
  sealGates.clear();
  sealSeen.clear();
  sealOrder.length = 0;
  activeSeals = 0;
  maxConcurrentSeals = 0;
  pageGate = undefined;
  pageSeen = undefined;
  sessionsListGate = undefined;
  sessionsListSeen = undefined;
  createGate = undefined;
  createSeen = undefined;
  openCount = 0;
  pageVisits = 0;
  shotGetCount = 0;
  upgradeMode = '101-close';
  setupSite();
  setupLogin('initial');
});

after(() => {
  mockService.closeAllConnections();
  mockService.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

test('B-12: passUpgrade destroys half-open downstream socket on clean upstream close (both with and without onGone)', TEST_OPTS, async () => {
  for (const mode of ['no-onGone', 'onGone-101', 'onGone-404-split'] as const) {
    upgradeMode = mode === 'onGone-404-split' ? '404-split' : '101-close';
    let onGoneCalled = false;
    const proxyClosed = Promise.withResolvers<void>();
    const proxy = createTcpServer(sock => {
      sock.on('close', () => proxyClosed.resolve());
      const req = { headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' } } as IncomingMessage;
      passUpgrade(req, sock, Buffer.alloc(0), '/sessions/fake/cdp', mode === 'no-onGone' ? undefined : () => { onGoneCalled = true; });
    });
    await new Promise<void>(ok => proxy.listen(0, '127.0.0.1', ok));
    try {
      // Half-open TCP client that intentionally never sends FIN back to proxy.
      const cli = tcpConnect({ port: (proxy.address() as { port: number }).port, host: '127.0.0.1', allowHalfOpen: true });
      const chunks: Buffer[] = [];
      const cliEnd = Promise.withResolvers<void>();
      cli.on('data', c => chunks.push(Buffer.from(c)));
      cli.on('end', () => cliEnd.resolve());

      await waitWithTimeout(cliEnd.promise, 3_000, `${mode} client FIN`);
      await waitWithTimeout(proxyClosed.promise, 3_000, `${mode} proxy downstream socket close`);
      const received = Buffer.concat(chunks);
      if (mode === 'onGone-404-split') {
        assert.match(received.toString('utf8'), /^HTTP\/1\.1 404 Not Found\r\n[\s\S]*gone$/);
        assert.equal(onGoneCalled, true);
      } else {
        assert.ok(received.toString('latin1').startsWith('HTTP/1.1 101 Switching Protocols\r\n'));
        assert.deepEqual(received.subarray(received.indexOf('\r\n\r\n') + 4), Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
        assert.equal(onGoneCalled, false);
      }
      cli.destroy();
    } finally {
      proxy.close();
    }
  }
});

test('B-21: reap() does not clobber held for duplicate writeback keys, serializes them, and never deadlocks waiters', TEST_OPTS, async () => {
  // Case 1: published entry + open entry sharing same writeback key
  const inst1 = makeRunningInstance('b21-pub');
  const inst2 = makeRunningInstance('b21-open');
  remoteSessions.set('s-pub', { sealed: true, state: null, http: [], cdp: [], shots: [] });
  remoteSessions.set('s-open', { sealed: false, state: cookieState('from-open-reap'), http: [], cdp: [], shots: [] });
  writeJson('browsers.json', {
    's-pub': { inst: inst1.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'published', sealCursors: { log: 0, cdp: 0, shot: 0 } },
    's-open': { inst: inst2.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
  });

  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  sealGates.set('s-open', gate);
  sealSeen.set('s-open', seen);

  const reaped = await reap();
  await waitWithTimeout(seen.promise, 3_000, 's-open seal reached');
  // s-pub finishes DELETE without touching held lock owned by s-open.
  for (let i = 0; i < 40 && remoteSessions.has('s-pub'); i++) await sleep(10);
  assert.equal(remoteSessions.has('s-pub'), false, 'published entry reclaimed immediately');

  // Run 3 and Run 4 arrive while s-open is still finalizing: Run 3 MUST still wait on s-open!
  const run3 = new Browsers(makeRunningInstance('b21-run3'), 1);
  const run4 = new Browsers(makeRunningInstance('b21-run4'), 1);
  let run3Opened = false;
  const p3 = run3.browser('erp').then(id => { run3Opened = true; return id; });
  await sleep(40);
  assert.equal(run3Opened, false, 'Run 3 must remain blocked until s-open completes writeback');

  gate.resolve();
  await waitWithTimeout(reaped.closed, 3_000, 'reap closed');
  const id3 = await waitWithTimeout(p3, 3_000, 'Run 3 acquired lock after s-open');
  assert.ok(id3);
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('from-open-reap'));

  const p4 = run4.browser('erp');
  await sleep(20);
  defaultBackState = cookieState('from-run3');
  await run3.end();
  const id4 = await waitWithTimeout(p4, 3_000, 'Run 4 woke without deadlock');
  assert.ok(id4);
  await run4.end();

  // Case 2: two open writeback entries for same key must serialize (maxConcurrentSeals === 1)
  sealOrder.length = 0;
  maxConcurrentSeals = 0;
  const instA = makeRunningInstance('b21-a');
  const instB = makeRunningInstance('b21-b');
  remoteSessions.set('s-a', { sealed: false, state: cookieState('state-a'), http: [], cdp: [], shots: [] });
  remoteSessions.set('s-b', { sealed: false, state: cookieState('state-b'), http: [], cdp: [], shots: [] });
  writeJson('browsers.json', {
    's-a': { inst: instA.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
    's-b': { inst: instB.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
  });
  const gateA = Promise.withResolvers<void>();
  const seenA = Promise.withResolvers<void>();
  sealGates.set('s-a', gateA);
  sealSeen.set('s-a', seenA);
  const reaped2 = await reap();
  await waitWithTimeout(seenA.promise, 3_000, 's-a seal started');
  await sleep(30);
  assert.deepEqual(sealOrder, ['s-a'], 's-b must wait until s-a finishes for same writeback key');
  gateA.resolve();
  await waitWithTimeout(reaped2.closed, 3_000, 'second reap closed');
  assert.deepEqual(sealOrder, ['s-a', 's-b']);
  assert.equal(maxConcurrentSeals, 1);
});

test('B-22: keepAlive prevents overlapping runs for same non-writeback key and does not stamp lastTurn when held', TEST_OPTS, async () => {
  const future = new Date(kaClock + 86_400_000).toISOString();

  // Part 1: non-writeback site with every: 1 taking >1m across overlapping keepAlive() calls
  setupSite({ writeback: false, keepalive: '/app', every: 1 });
  setupLogin('ka-seed', future);
  pageGate = Promise.withResolvers<void>();
  pageSeen = Promise.withResolvers<void>();

  kaClock += 20 * 60_000;
  const first = keepAlive(new Date(kaClock));
  await waitWithTimeout(pageSeen.promise, 3_000, 'first keepAlive reached /page');
  assert.equal(openCount, 1);

  // Overlapping tick > every minutes later must skip because key is still in flight.
  await keepAlive(new Date(kaClock + 2 * 60_000));
  assert.equal(openCount, 1, 'overlapping keepAlive must not open second concurrent session for same key');
  pageGate.resolve();
  await waitWithTimeout(first, 3_000, 'first keepAlive completed');
  pageGate = undefined;
  pageSeen = undefined;

  // Part 2: momentarily held writeback site must NOT be skipped for a full `every` interval
  setupSite({ writeback: true, keepalive: '/app', every: 10 });
  setupLogin('ka-wb', future);
  const run = new Browsers(makeRunningInstance('b22-held'), 1);
  await run.browser('erp');
  const conn = new PassThrough();
  assert.equal(run.connected('erp', run.bySite.get('erp')!.id, conn), true);

  kaClock += 20 * 60_000;
  const visitsBefore = pageVisits;
  await keepAlive(new Date(kaClock));
  assert.equal(pageVisits, visitsBefore, 'skipped while active run holds site');

  conn.destroy();
  await run.end();

  // Only 1 minute later (< every=10): keepAlive must run immediately since lastTurn was not stamped while held.
  await keepAlive(new Date(kaClock + 60_000));
  assert.equal(pageVisits, visitsBefore + 1, 'keepAlive runs immediately once active run releases lock');
});

test('B-23: Browsers.connected checks session id and upgradeBrowser retries instead of throwing 500 TypeError', TEST_OPTS, async () => {
  const run = new Browsers(makeRunningInstance('b23'), 1);
  const id1 = await run.browser('erp');
  assert.ok(id1);
  assert.equal(run.connected('erp', 'wrong-session-id', new PassThrough()), false);
  assert.equal(run.bySite.get('erp')?.conns, 0);
  assert.equal(run.connected('missing-site', id1, new PassThrough()), false);

  // Simulate race: first b.browser() resolves to id1 after id1 was evicted from bySite.
  const origBrowser = run.browser.bind(run);
  let calls = 0;
  run.browser = (async (site: string, conn?: any) => {
    calls++;
    if (calls === 1) {
      await run.close(site);
      return id1;
    }
    return origBrowser(site, conn);
  }) as typeof run.browser;

  const sock = new PassThrough();
  const chunks: Buffer[] = [];
  const ended = Promise.withResolvers<void>();
  sock.on('data', c => chunks.push(Buffer.from(c)));
  sock.on('end', () => ended.resolve());

  const req = { headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' } } as IncomingMessage;
  await waitWithTimeout(upgradeBrowser(run, 'erp', req, sock, Buffer.alloc(0)), 3_000, 'upgradeBrowser retry');
  await waitWithTimeout(ended.promise, 3_000, 'upgraded response');

  assert.equal(calls, 2, 'upgradeBrowser retried b.browser() after connected() returned false');
  assert.match(Buffer.concat(chunks).toString('latin1'), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  const id2 = run.bySite.get('erp')?.id;
  assert.ok(id2 && id2 !== id1);
  await run.end();
});

test('B-24: finalizeV2Session retains journal on unsealed DELETE failure and salvages state when unsealed DELETE succeeds', TEST_OPTS, async () => {
  // Part 1: seal fails (503) AND DELETE fails (503) -> must retain phase: 'open' + spool and throw so reap() retries /seal and salvages state+log
  setupLogin('before-outage-recovery');
  defaultBackState = cookieState('recovered-after-outage');
  const inst1 = makeRunningInstance('b24-fail');
  const b1 = new Browsers(inst1, 1);
  const id1 = await b1.browser('erp');
  assert.ok(id1);
  sealFailStatus = 503;
  deleteFailStatus = 503;
  await assert.rejects(() => b1.close('erp'), /delete unavailable/);
  const jAfterFail = readJson<Record<string, any>>('browsers.json', {});
  assert.equal(jAfterFail[id1]?.phase, 'open', 'journal retained as open so reap() retries /seal and recovers state/log');
  assert.equal(remoteSessions.has(id1), true, 'remote session still present until retry');

  sealFailStatus = 0;
  deleteFailStatus = 0;
  const r = await reap();
  await waitWithTimeout(r.closed, 3_000, 'reap retry /seal+DELETE');
  assert.equal(remoteSessions.has(id1), false, 'reap() reclaimed orphaned remote session');
  assert.equal(readJson<Record<string, any>>('browsers.json', {})[id1], undefined, 'journal cleaned up after DELETE ack');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('recovered-after-outage'), 'reap() retry salvaged refreshed state after outage');

  // Part 2: seal fails (503) but unsealed DELETE succeeds returning { state, log } -> must salvage state!
  setupLogin('before-unsealed-salvage');
  defaultBackState = cookieState('salvaged-from-delete');
  const inst2 = makeRunningInstance('b24-salvage');
  const b2 = new Browsers(inst2, 1);
  const id2 = await b2.browser('erp');
  assert.ok(id2);
  sealFailStatus = 503;
  deleteFailStatus = 0;
  await b2.close('erp');
  sealFailStatus = 0;
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('salvaged-from-delete'), 'unsealed DELETE state salvaged for writeback');
  assert.equal(readJson<Record<string, any>>('browsers.json', {})[id2], undefined);
});

test('B-40: sessions exceeding MAX_SHOTS (120) advance recoveredShot via shotSpool.state.cursor without false drain_incomplete', TEST_OPTS, async () => {
  defaultShotCount = 125;
  const inst = makeRunningInstance('b40-shots');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);
  await b.close('erp');

  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.manifest.shots.length, 120);
  assert.equal(audit.manifest.gaps.droppedShots, 5);
  assert.equal(audit.manifest.finalCursors.shot, 125);
  assert.equal(audit.manifest.gaps.ackGap, undefined, 'must not stamp drain_incomplete when shots were capped at MAX_SHOTS');
});

test('S1: multi-poll shoot() persists shotState across polls, enforces MAX_SHOTS (120), and keeps early shots in manifest', TEST_OPTS, async () => {
  defaultShotCount = 70;
  const inst = makeRunningInstance('s1-multi-poll-shots');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  // Poll 1: drains seq 1..70
  await b.shoot();
  const spoolPath = join(rfDir(), 'browser-spool', id, 'shots.json');
  const spool1 = JSON.parse(readFileSync(spoolPath, 'utf8'));
  assert.equal(spool1.published.length, 70);

  // Poll 2: 55 more shots (seq 71..125) arrive; total must cap at 120 and keep 1..70 in spool
  const sess = remoteSessions.get(id)!;
  for (let s = 71; s <= 125; s++) {
    sess.shots.push({
      seq: s,
      at: '2026-11-30T10:00:02Z',
      url: 'https://erp.example.com/app',
      trigger: 'nav',
      httpCursor: 1,
      cdpCursor: 0,
      jpeg: Buffer.from(`jpg-${s}`).toString('base64'),
    });
  }
  await b.shoot();
  const spool2 = JSON.parse(readFileSync(spoolPath, 'utf8'));
  assert.equal(spool2.published.length, 120, 'shots.json must accumulate across polls up to MAX_SHOTS');

  await b.close('erp');

  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.manifest.shots.length, 120);
  assert.equal(audit.manifest.gaps.droppedShots, 5);
  assert.equal(audit.manifest.finalCursors.shot, 125);
  const browserEntry = inst.log.find(e => e.op === 'browser' && !e.action && e.sessionId === id);
  assert.equal(browserEntry?.shots, 120, 'log.jsonl op:browser shots must match manifest and disk');
  assert.equal(inst.log.filter(e => e.op === 'shot' && e.sessionId === id).length, 120);
  assert.equal(readdirSync(join(inst.dir, 'browser')).filter(f => f.endsWith('.jpg')).length, 120);
  assert.deepEqual(readBrowserAuditShot(inst, id, 1), Buffer.from('jpg-1'), 'early poll shot must remain readable from audit manifest');
});

test('S2: manifest droppedShots equals captured shotCursor minus published count (no browser ring double-counting)', TEST_OPTS, async () => {
  // Case 1: 125 captured, browser ring evicted 65, server kept 120 -> exactly 5 dropped (not 65 + 5 = 70)
  defaultShotCount = 125;
  sealDroppedShots = 65;
  const inst1 = makeRunningInstance('s2-cap-ring');
  const b1 = new Browsers(inst1, 1);
  const id1 = await b1.browser('erp');
  assert.ok(id1);
  await b1.close('erp');
  const audit1 = readBrowserAudit(inst1, id1);
  assert.equal(audit1.manifest.shots.length, 120);
  assert.equal(audit1.manifest.gaps.droppedShots, 5);

  // Case 2: 70 captured, all 70 drained before ring evicted 10 -> 0 dropped
  defaultShotCount = 70;
  sealDroppedShots = 10;
  const inst2 = makeRunningInstance('s2-all-drained');
  const b2 = new Browsers(inst2, 1);
  const id2 = await b2.browser('erp');
  assert.ok(id2);
  await b2.shoot();
  await b2.close('erp');
  const audit2 = readBrowserAudit(inst2, id2);
  assert.equal(audit2.manifest.shots.length, 70);
  assert.equal(audit2.manifest.gaps.droppedShots, 0);

  // Case 3: 10 captured, seq 1..3 evicted before first poll (only seq 4..10 delivered) -> 3 dropped
  defaultShotCount = 10;
  sealDroppedShots = 3;
  const inst3 = makeRunningInstance('s2-ring-gap');
  const b3 = new Browsers(inst3, 1);
  const id3 = await b3.browser('erp');
  assert.ok(id3);
  remoteSessions.get(id3)!.shots.splice(0, 3);
  await b3.close('erp');
  const audit3 = readBrowserAudit(inst3, id3);
  assert.equal(audit3.manifest.shots.length, 7);
  assert.equal(audit3.manifest.finalCursors.shot, 10);
  assert.equal(audit3.manifest.gaps.droppedShots, 3);
});

test('S3: stops fetching /shots once capped at MAX_SHOTS (120) or closed and fast-forwards cursor at seal', TEST_OPTS, async () => {
  defaultShotCount = 120;
  const inst = makeRunningInstance('s3-stop-after-cap');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  // Drain the first 120 shots (50 + 50 + 20 = 3 pages)
  await b.shoot();
  const getsAtCap = shotGetCount;
  assert.equal(getsAtCap, 3);

  // Add 100 more shots (seq 121..220); further polls and close() must make 0 /shots GETs
  const sess = remoteSessions.get(id)!;
  for (let s = 121; s <= 220; s++) {
    sess.shots.push({
      seq: s,
      at: '2026-11-30T10:00:05Z',
      url: 'https://erp.example.com/app',
      trigger: 'nav',
      httpCursor: 1,
      cdpCursor: 0,
      jpeg: Buffer.from(`jpg-${s}`).toString('base64'),
    });
  }
  await b.shoot();
  await b.shoot();
  await b.close('erp');

  assert.equal(shotGetCount, getsAtCap, 'must not fetch /shots after reaching MAX_SHOTS');
  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.manifest.shots.length, 120);
  assert.equal(audit.manifest.finalCursors.shot, 220);
  assert.equal(audit.manifest.gaps.droppedShots, 100);
  assert.equal(audit.manifest.gaps.ackGap, undefined, 'fast-forwarded seal cursor must not trigger drain_incomplete');

  // Also verify closed instance skips /shots GETs completely
  shotGetCount = 0;
  defaultShotCount = 5;
  const closedInst = makeRunningInstance('s3-closed-skip');
  const bClosed = new Browsers(closedInst, 1);
  const idClosed = await bClosed.browser('erp');
  assert.ok(idClosed);
  closedInst.append(ALICE, 'close', { accepted: [], commit: 'deadbeef' });
  await bClosed.shoot();
  await bClosed.close('erp');
  assert.equal(shotGetCount, 0, 'closed instance must not fetch /shots');

  // Open legacy copy (pre-duplicate close entry in log) must still drain shots and publish its audit manifest
  shotGetCount = 0;
  defaultShotCount = 3;
  const copiedInst = makeRunningInstance('s3-copied-open');
  copiedInst.append(ALICE, 'close', { accepted: [], commit: 'oldclose' });
  copiedInst.append(ALICE, 'duplicate', { from: 'prior-closed-inst' });
  // Re-open through store so copiedSeq picks up the duplicate boundary
  openStore(root);
  const reopened = instance(copiedInst.id);
  const bCopied = new Browsers(reopened, 1);
  const idCopied = await bCopied.browser('erp');
  assert.ok(idCopied);
  await bCopied.shoot();
  await bCopied.close('erp');
  const auditCopied = readBrowserAudit(reopened, idCopied);
  assert.equal(auditCopied.manifest.shots.length, 3, 'open copy after duplicate boundary must publish shots');
});

test('B-46: recover(reap().closed) waits for browser reap before committing restart-cut run artifacts', TEST_OPTS, async () => {
  const inst = makeRunningInstance('b46-commit');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);
  b.cut();

  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  sealGates.set(id, gate);
  sealSeen.set(id, seen);

  const r = await reap();
  await waitWithTimeout(seen.promise, 3_000, 'reap seal reached');
  recover(r.closed);

  // While reap is still blocked, the recovery commit must wait rather than commit prematurely without browser files.
  await sleep(60);
  assert.equal(existsSync(join(inst.dir, 'browser/run 1 erp.jsonl')), false);

  gate.resolve();
  await waitWithTimeout(r.closed, 3_000, 'reap finished');
  await waitWithTimeout(committed(inst.id) ?? Promise.resolve(), 5_000, 'recovery commit finished');

  const committedFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: inst.dir, encoding: 'utf8' }).trim().split('\n');
  assert.ok(committedFiles.includes('browser/run 1 erp.jsonl'), `recovery commit includes browser log: ${committedFiles.join(', ')}`);
  assert.ok(committedFiles.some(f => f.startsWith('browser/') && f.endsWith('.jpg')), `recovery commit includes recovered shot: ${committedFiles.join(', ')}`);
});

test('B-32: server.ts retries transient startup reap() failures with backoff and reconciles journal once service recovers', TEST_OPTS, async t => {
  // Prepare a data root with a restart-cut instance + journaled session
  const srvRoot = mkdtempSync(join(tmpdir(), 'rf-b32-'));
  t.after(() => rmSync(srvRoot, { recursive: true, force: true }));
  initSystem(srvRoot);
  openStore(srvRoot);
  saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' } } });
  writeJson('users.json', { [ALICE]: { role: 'admin' } });
  writeJson('capabilities.json', { keepalive: [ALICE] });
  writeJson('grants.json', {
    g1: { workspace: 'w', person: ALICE, site: 'erp', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
  });
  mkdirSync(personDir(ALICE), { recursive: true });
  writeFileSync(join(personDir(ALICE), 'websites.json'), JSON.stringify({
    erp: { url: 'https://erp.example.com/', hosts: [], writeback: true, added: '2026-11-30T00:00:00Z', checks: { 'erp.example.com': { verdict: 'pass', why: 'ok' } } },
  }));
  saveLogin(ALICE, { id: 'web:erp', kind: 'website', name: 'erp', since: '2026-11-30T00:00:00Z', offers: [{ id: 'web:erp', name: 'erp' }] }, JSON.stringify(cookieState('pre-restart')));
  const sdir = join(srvRoot, 'series', 's1');
  startMessageStore(sdir);
  const inst = createInstance('s1', 'b32-inst', ALICE);
  writeFileSync(join(sdir, 'series.json'), JSON.stringify({
    version: 1, owner: ALICE, epoch: 1, since: '2026-11-30T00:00:00Z',
    consent: { by: ALICE, at: '2026-11-30T00:00:00Z', workspace: 'w', logins: ['web:erp'], autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE, authority: authority(inst) });
  writeJson('browsers.json', {
    'leftover-b32': {
      inst: inst.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z',
      writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open',
    },
  });
  // Restore current test process store pointer to `root`
  initSystem(root);
  openStore(root);

  let capAttempts = 0;
  let deletedLeftover = false;
  const flakyService = createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (u.pathname === '/capabilities') {
      capAttempts++;
      if (capAttempts <= 2) return void res.writeHead(503).end('{"error":"starting up"}');
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.3.4', auditV2: 2, seal: true, activity: true }));
    }
    if (u.pathname === '/sessions' && req.method === 'GET') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deletedLeftover ? [] : [{ id: 'leftover-b32' }]));
    }
    if (u.pathname === '/sessions/leftover-b32/seal' && req.method === 'POST') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        sealed: true, state: cookieState('recovered-after-retry'), logCursor: 0, cdpCursor: 0, shotCursor: 0,
        gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
      }));
    }
    if (u.pathname === '/sessions/leftover-b32' && req.method === 'DELETE') {
      deletedLeftover = true;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>(ok => flakyService.listen(0, '127.0.0.1', ok));
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const srvPort = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));

  const proc = spawn(process.execPath, [join(import.meta.dirname, '../src/server.ts'), srvRoot, String(srvPort)], {
    env: {
      ...process.env,
      RF_BROWSER_URL: `http://127.0.0.1:${(flakyService.address() as { port: number }).port}`,
      RF_BROWSER_KEY: 'b32-key',
      RF_PUBLIC_URL: `http://127.0.0.1:${srvPort}`,
      RF_OIDC_ISSUER: 'https://login.test',
      RF_OIDC_CLIENT_ID: 'client',
      RF_REAP_RETRY_MS: '60',
      RF_REAP_RETRY_MAX_MS: '240',
      RF_MAX_RUNS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await once(proc, 'exit');
    }
    flakyService.closeAllConnections();
    flakyService.close();
  });

  const ready = new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.on('exit', code => fail(new Error(`server exited early with ${code}`)));
  });
  await waitWithTimeout(ready, 5_000, 'server listening despite initial 503');
  assert.equal(capAttempts >= 1, true);

  // Wait for bounded exponential backoff retry to succeed and clean up browsers.json.
  for (let i = 0; i < 60; i++) {
    const j = JSON.parse(readFileSync(join(srvRoot, '.rf', 'browsers.json'), 'utf8'));
    if (deletedLeftover && Object.keys(j).length === 0) break;
    await sleep(50);
  }
  assert.equal(capAttempts >= 3, true, `expected >= 3 capability attempts (got ${capAttempts})`);
  assert.equal(deletedLeftover, true, 'leftover remote session reaped after transient outage recovered');
  assert.deepEqual(JSON.parse(readFileSync(join(srvRoot, '.rf', 'browsers.json'), 'utf8')), {}, 'journal cleared after retry');
  assert.equal(existsSync(join(inst.dir, 'browser/run 1 erp.jsonl')), true, 'browser audit log exported on retry');

  // Also verify reap({ skipLive: true }) leaves live sessions opened by this process untouched.
  const liveRun = new Browsers(makeRunningInstance('b32-live'), 1);
  const liveId = await liveRun.browser('erp');
  assert.ok(liveId);
  remoteSessions.set('orphan-other', { sealed: false, state: null, http: [], cdp: [], shots: [] });
  const rSkip = await reap({ skipLive: true });
  await waitWithTimeout(rSkip.closed, 3_000, 'reap skipLive');
  assert.equal(remoteSessions.has(liveId), true, 'live session untouched by skipLive reap');
  assert.equal(remoteSessions.has('orphan-other'), false, 'orphan session still reaped by skipLive reap');
  await liveRun.end();
});

test('A2-03: evictGone on TTL-sealed session (404 on /cdp) salvages login state, audit tail, and reclaims sealed slot', TEST_OPTS, async () => {
  setupLogin('before-ttl-seal');
  defaultBackState = cookieState('salvaged-after-ttl-seal');
  const inst = makeRunningInstance('a203-ttl');
  const run = new Browsers(inst, 1);
  const id1 = await run.browser('erp');
  assert.ok(id1);
  const sess = remoteSessions.get(id1)!;
  sess.http.push({
    n: 2, descV: 1, redactV: 1, extractorV: 1, surface: 'browser', target: { site: 'erp' }, seq: 2,
    t: '2026-11-30T10:00:05Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
    path: '/api/post', url: 'https://erp.example.com/api/post', method: 'POST', effectiveMethod: 'POST',
    methodSource: 'wire', isWrite: true, prefixBytes: 32, bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' }, actions: [],
    status: 200, dispatch: 'dispatched',
  });
  // Session hit TTL on remote: /cdp returns 404 (and /files returns 410), yet /seal + /log + DELETE?sealed=1 still succeed!
  ttlSealedIds.add(id1);

  const sock = new PassThrough();
  const chunks: Buffer[] = [];
  const ended = Promise.withResolvers<void>();
  sock.on('data', c => chunks.push(Buffer.from(c)));
  sock.on('end', () => ended.resolve());
  const req = { headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' } } as IncomingMessage;
  await waitWithTimeout(upgradeBrowser(run, 'erp', req, sock, Buffer.alloc(0)), 3_000, 'upgrade hitting TTL-sealed 404');
  await waitWithTimeout(ended.promise, 3_000, '404 forwarded');
  assert.match(Buffer.concat(chunks).toString('latin1'), /^HTTP\/1\.1 404 Not Found/);

  // Wait for evictGone's normal finalization to reclaim the remote sealed slot
  for (let i = 0; i < 60 && remoteSessions.has(id1); i++) await sleep(10);
  assert.equal(remoteSessions.has(id1), false, 'TTL-sealed remote slot reclaimed via DELETE?sealed=1');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('salvaged-after-ttl-seal'), 'login state salvaged from TTL-sealed session');

  const audit = readBrowserAudit(inst, id1);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.manifest.gaps.remoteGone, undefined, 'not marked remoteGone when /seal succeeded');
  assert.equal(audit.http.length, 2, 'full audit tail drained before eviction cleanup');

  await run.end();
});

test('A2-04: reap() reserves writeback keys synchronously before network await and pins across 502 retry; BrowserIncompatibleError releases hold', TEST_OPTS, async () => {
  setupLogin('pre-restart');
  const inst = makeRunningInstance('a204-old');
  remoteSessions.set('a204-sess', { sealed: false, state: cookieState('recovered-from-old-session'), http: [], cdp: [], shots: [] });
  writeJson('browsers.json', {
    'a204-sess': {
      inst: inst.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z',
      writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open',
    },
  });

  // Initial reap() fails transiently with 502 on /capabilities -> hold MUST remain pinned!
  capFailStatus = 502;
  await assert.rejects(() => reap(), /capabilities unavailable/);

  // A new run tries to open `erp` while retry has not yet run: it MUST wait on the startup reap hold!
  const newRun = new Browsers(makeRunningInstance('a204-new'), 1);
  let newRunOpened = false;
  defaultBackState = cookieState('refreshed-by-new-run');
  const openPromise = newRun.browser('erp').then(id => { newRunOpened = true; return id; });
  await sleep(50);
  assert.equal(newRunOpened, false, 'new run must wait while startup reap hold is pinned across 502 retry');

  // Service recovers and scheduled retry runs reap({ skipLive: true }) -> finalizes old session first, then releases hold!
  capFailStatus = 0;
  const retry = await reap({ skipLive: true });
  await waitWithTimeout(retry.closed, 3_000, 'reap retry completed');

  const newId = await waitWithTimeout(openPromise, 3_000, 'new run acquired lock after reap retry');
  assert.ok(newId);
  // Old session wrote back first, and new run now writes back its fresher login without rollback!
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('recovered-from-old-session'));
  await newRun.end();
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('refreshed-by-new-run'));

  // BrowserIncompatibleError (404 on /capabilities) MUST NOT leak the reserved hold!
  const instIncompat = makeRunningInstance('a204-incompat');
  writeJson('browsers.json', {
    'a204-incompat-sess': {
      inst: instIncompat.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z',
      writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open',
    },
  });
  capFailStatus = 404;
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError);
  capFailStatus = 0;
  writeJson('browsers.json', {});
  const afterIncompat = new Browsers(makeRunningInstance('a204-after'), 1);
  const idAfter = await waitWithTimeout(afterIncompat.browser('erp'), 3_000, 'no leaked hold after BrowserIncompatibleError');
  assert.ok(idAfter);
  await afterIncompat.end();
});

test('A2-11: mid-body stream abort in call() becomes retryable HttpError(502) so finalizeV2Session retries cleanly', TEST_OPTS, async () => {
  setupLogin('before-midbody');
  defaultBackState = cookieState('after-midbody-retry');
  const inst = makeRunningInstance('a211-midbody');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  sealAbortMidBodyOnce = true;
  await b.close('erp');

  assert.equal(remoteSessions.has(id), false, 'reclaimed after retry');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('after-midbody-retry'), 'state salvaged on retry');
  assert.equal(readBrowserAudit(inst, id).integrity.ok, true);
});

test('A2-12: unsealed DELETE fallback after /seal failure salvages BOTH state and HTTP log before publishing manifest', TEST_OPTS, async () => {
  setupLogin('before-a212');
  defaultBackState = cookieState('salvaged-a212-state');
  const inst = makeRunningInstance('a212-unsealed-log');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);
  const sess = remoteSessions.get(id)!;
  sess.http.push({
    n: 2, descV: 1, redactV: 1, extractorV: 1, surface: 'browser', target: { site: 'erp' }, seq: 2,
    t: '2026-11-30T10:00:02Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
    path: '/api/submit', url: 'https://erp.example.com/api/submit', method: 'POST', effectiveMethod: 'POST',
    methodSource: 'wire', isWrite: true, prefixBytes: 40, bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' }, actions: [],
    status: 200, dispatch: 'dispatched',
  });
  // Pre-seed cursor 1 in local spool to also verify cursor deduping when merging DELETE's log
  mkdirSync(join(rfDir(), 'browser-spool', id), { recursive: true });
  writeFileSync(join(rfDir(), 'browser-spool', id, 'http.jsonl'), JSON.stringify(sess.http[0]) + '\n');

  sealFailStatus = 503;
  deleteFailStatus = 0;
  await b.close('erp');
  sealFailStatus = 0;

  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), cookieState('salvaged-a212-state'));
  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true, 'manifest SHA-256 matches salvaged http.jsonl');
  assert.equal(audit.manifest.gaps.ackGap, 'seal_failed', 'explicit gap retained for unavailable CDP/shots');
  assert.equal(audit.manifest.finalCursors.log, 2);
  assert.equal(audit.http.length, 2, 'salvaged HTTP write merged without duplicating cursor 1');
  const logEntry = inst.log.find(e => e.op === 'browser' && e.sessionId === id);
  assert.equal(logEntry?.requests, 2);
  assert.equal(logEntry?.writes, 1);
});

test('A2-15: Browsers.close() waits for all sibling site finalizations via allSettled before rethrowing first rejection', TEST_OPTS, async () => {
  // Configure two sites (erp + crm) for the same run
  writeFileSync(join(personDir(ALICE), 'websites.json'), JSON.stringify({
    erp: { url: 'https://erp.example.com/', hosts: [], writeback: true, added: '2026-11-30T00:00:00Z', profile: { what: 'ERP', category: 'company', risk: 'low', flags: [] }, checks: { 'erp.example.com': { verdict: 'pass', why: 'ok' } } },
    crm: { url: 'https://crm.example.com/', hosts: [], writeback: true, added: '2026-11-30T00:00:00Z', profile: { what: 'CRM', category: 'company', risk: 'low', flags: [] }, checks: { 'crm.example.com': { verdict: 'pass', why: 'ok' } } },
  }));
  writeJson('grants.json', {
    g1: { workspace: 'w', person: ALICE, site: 'erp', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
    g2: { workspace: 'w', person: ALICE, site: 'crm', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
  });
  saveLogin(ALICE, { id: 'web:crm', kind: 'website', name: 'crm', since: '2026-11-30T00:00:00Z', offers: [{ id: 'web:crm', name: 'crm' }] }, JSON.stringify(cookieState('crm-init')));
  const sid = `s-${++instSeq}-a215`;
  saveTree({ ...tree(), series: { ...tree().series, [sid]: { name: 'Seam', workspace: 'w' } } });
  const sdir = join(root, 'series', sid);
  startMessageStore(sdir);
  const inst = createInstance(sid, 'a215', ALICE);
  writeFileSync(join(sdir, 'series.json'), JSON.stringify({
    version: 1, owner: ALICE, epoch: 1, since: '2026-11-30T00:00:00Z',
    consent: { by: ALICE, at: '2026-11-30T00:00:00Z', workspace: 'w', logins: ['web:erp', 'web:crm'], autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE, authority: authority(inst) });

  const b = new Browsers(inst, 1);
  const erpId = (await b.browser('erp'))!;
  const crmId = (await b.browser('crm'))!;

  // erp fails DELETE immediately, while crm's seal is gated
  deleteFailIds.add(erpId);
  const crmGate = Promise.withResolvers<void>();
  const crmSeen = Promise.withResolvers<void>();
  sealGates.set(crmId, crmGate);
  sealSeen.set(crmId, crmSeen);

  let endSettled = false;
  const endPromise = b.end().catch(e => { endSettled = true; return e; });
  await waitWithTimeout(crmSeen.promise, 3_000, 'crm seal started');
  await sleep(50);
  assert.equal(endSettled, false, 'end() must wait for sibling crm finalization even after erp failed');

  crmGate.resolve();
  const err = await waitWithTimeout(endPromise, 3_000, 'end() rejected after sibling finished');
  assert.match(String(err), /delete unavailable/);
  assert.equal(existsSync(join(inst.dir, 'browser/run 1 crm.jsonl')), true, 'sibling crm audit file exported BEFORE end() returned');
  assert.equal(readBrowserAudit(inst, crmId).integrity.ok, true);
  deleteFailIds.delete(erpId);
  await (await reap()).closed;
});

test('A2-17: passUpgrade strips IPv6 brackets when dialing socket while keeping bracketed Host header', TEST_OPTS, async t => {
  const seenHeaders: { host?: string; path?: string } = {};
  const ipv6Srv = createServer().on('upgrade', (req, socket) => {
    seenHeaders.host = req.headers.host;
    seenHeaders.path = req.url;
    socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n');
  });
  let port = 0;
  try {
    await new Promise<void>((ok, fail) => {
      ipv6Srv.once('error', fail);
      ipv6Srv.listen(0, '::1', () => ok());
    });
    port = (ipv6Srv.address() as { port: number }).port;
  } catch (e: any) {
    if (e?.code === 'EADDRNOTAVAIL' || e?.code === 'EAFNOSUPPORT') { t.skip('IPv6 loopback unavailable'); return; }
    throw e;
  }
  t.after(() => { ipv6Srv.closeAllConnections(); ipv6Srv.close(); });

  const script = `
    import { PassThrough } from 'node:stream';
    const { passUpgrade } = await import(${JSON.stringify(join(import.meta.dirname, '../src/browsers.ts'))});
    const sock = new PassThrough();
    const chunks = [];
    sock.on('data', c => chunks.push(Buffer.from(c)));
    sock.on('close', () => {
      process.stdout.write('UPGRADE_OK ' + Buffer.concat(chunks).toString('latin1').split('\\r\\n')[0] + '\\n');
      process.exit(0);
    });
    passUpgrade({ headers: { upgrade: 'websocket', connection: 'Upgrade' } }, sock, Buffer.alloc(0), '/sessions/v6/cdp');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, RF_BROWSER_URL: `http://[::1]:${port}`, RF_BROWSER_KEY: 'v6-key' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout!.on('data', d => { out += String(d); });
  child.stderr!.on('data', d => { err += String(d); });
  const [code] = await waitWithTimeout(once(child, 'exit'), 5_000, 'ipv6 passUpgrade child');
  assert.equal(code, 0, out + err);
  assert.match(out, /UPGRADE_OK HTTP\/1\.1 101 Switching Protocols/);
  assert.equal(seenHeaders.host, `[::1]:${port}`, 'HTTP Host header preserved IPv6 brackets');
  assert.equal(seenHeaders.path, '/sessions/v6/cdp');
});

test('A2-18: keepAlive checks live current clock so slow earlier work past deadline prevents opening or saving', TEST_OPTS, async () => {
  // Use fresh site names so lastTurn from B-22 (2028 clock) does not collide
  writeFileSync(join(personDir(ALICE), 'websites.json'), JSON.stringify({
    slow1: { url: 'https://erp.example.com/', hosts: [], writeback: false, keepalive: '/app', every: 1, added: '2026-11-30T00:00:00Z', checks: { 'erp.example.com': { verdict: 'pass', why: 'ok' } } },
    late2: { url: 'https://erp.example.com/', hosts: [], writeback: false, keepalive: '/app', every: 1, added: '2026-11-30T00:00:00Z', checks: { 'erp.example.com': { verdict: 'pass', why: 'ok' } } },
  }));
  writeJson('grants.json', {
    g1: { workspace: 'w', person: ALICE, site: 'slow1', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
    g2: { workspace: 'w', person: ALICE, site: 'late2', reason: 'test', at: '2026-11-30T00:00:00Z', state: 'approved' },
  });
  const deadline = new Date(Date.now() + 40).toISOString();
  saveLogin(ALICE, { id: 'web:slow1', kind: 'website', name: 'slow1', since: '2026-11-30T00:00:00Z', offers: [{ id: 'web:slow1', name: 'slow1' }], keepalive: deadline }, JSON.stringify(cookieState('slow1-orig')));
  saveLogin(ALICE, { id: 'web:late2', kind: 'website', name: 'late2', since: '2026-11-30T00:00:00Z', offers: [{ id: 'web:late2', name: 'late2' }], keepalive: deadline }, JSON.stringify(cookieState('late2-orig')));
  defaultBackState = cookieState('should-not-overwrite-past-deadline');

  pageGate = Promise.withResolvers<void>();
  pageSeen = Promise.withResolvers<void>();
  const kaPromise = keepAlive();
  await waitWithTimeout(pageSeen.promise, 3_000, 'slow1 reached /page');
  // Delay past the keepalive deadline while slow1 is in flight
  await sleep(80);
  pageGate.resolve();
  await waitWithTimeout(kaPromise, 3_000, 'keepAlive finished');
  pageGate = undefined;
  pageSeen = undefined;

  assert.equal(openCount, 1, 'late2 must NOT be opened once real clock passed its deadline');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:slow1')), cookieState('slow1-orig'), 'slow1 must NOT be saved once real clock passed its deadline');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:late2')), cookieState('late2-orig'), 'late2 login untouched');
});

test('T2-2: Browsers.lent() catches site replacement under the same name (added or url change with identical login.since and generation)', TEST_OPTS, async () => {
  for (const patch of [{ added: '2026-12-01T00:00:00Z' }, { url: 'https://erp-other.example.com/' }]) {
    setupSite();
    setupLogin('initial');
    const inst = makeRunningInstance('t22-lent-replace');
    const run = new Browsers(inst, 1);
    const id = await run.browser('erp');
    assert.ok(id);
    assert.equal((await run.lent('erp')).had?.id, id);

    // Replace site entry under the same name while keeping generation, login.since, and series authority intact.
    setupSite(patch);
    await assert.rejects(run.lent('erp'), (e: any) => e.status === 409 && /superseded/.test(e.message));
    await run.end();
  }
});

test('R2-12: deleting an instance while finalizeV2Session is awaiting /seal never writes audit files into the tombstone or breaks readOnly openStore', TEST_OPTS, async () => {
  const inst = makeRunningInstance('r212-del-race');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  sealGates.set(id, gate);
  sealSeen.set(id, seen);

  const endP = b.end();
  await waitWithTimeout(seen.promise, 3_000, 'seal reached');

  // Delete the instance while /seal is in flight (mirroring waker.ts:remove()).
  inst.markDeleted(ALICE, {});
  inst.clear();
  purgeBrowserManifests(inst.id);
  assert.equal(inst.hole, true);

  gate.resolve();
  await waitWithTimeout(endP, 3_000, 'end completed after deletion');

  assert.equal(existsSync(join(rfDir(), 'browser-manifests', inst.id)), false, 'no browser manifest recreated for deleted instance');
  assert.equal(existsSync(join(inst.dir, 'browser')), false, 'no browser/ artifacts written into deleted tombstone');
  assert.equal(remoteSessions.has(id), false, 'remote browser session still reclaimed');
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0, 'journal entry forgotten');
  assert.doesNotThrow(() => openStore(root, undefined, true), 'readOnly openStore must succeed on clean tombstone');
});

test('R5-2: deleting an instance purges local browser audit spools even when remote DELETE fails, while retaining journal for reap()', TEST_OPTS, async () => {
  const inst = makeRunningInstance('r52-spool-purge');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  // Trigger a drain so .rf/browser-spool/<id>/ holds drained audit entries on disk.
  await b.shoot();
  const spoolDir = join(rfDir(), 'browser-spool', id);
  assert.equal(existsSync(spoolDir), true, 'spool directory populated before deletion');

  // Simulate remote DELETE returning 500 during instance deletion.
  deleteFailIds.add(id);
  inst.doc.status = 'deleted';
  await b.end().catch(() => {});
  inst.markDeleted(ALICE, {});
  inst.clear();
  purgeBrowserManifests(inst.id);

  assert.equal(existsSync(spoolDir), false, 'deleted instance local spool must be purged even when remote DELETE failed');
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', inst.id)), false, 'deleted instance manifest dir purged');
  assert.ok(readJson<Record<string, unknown>>('browsers.json', {})[id], 'journal entry retained to retry remote DELETE');

  // Once remote browser recovers, reap() reclaims remote slot and forgets journal cleanly.
  deleteFailIds.delete(id);
  await (await reap()).closed;
  assert.equal(remoteSessions.has(id), false, 'remote browser session reclaimed on reap');
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0, 'journal forgotten after reap');
});

test('R6-3: writable openStore crash recovery purges local browser audit spools for tombstones before any browser probe', TEST_OPTS, async () => {
  const inst = makeRunningInstance('r63-crash-spool');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  await b.shoot();
  const spoolDir = join(rfDir(), 'browser-spool', id);
  assert.equal(existsSync(spoolDir), true, 'spool populated before crash');

  // Simulate process crash right after inst.markDeleted() wrote the tombstone (before inst.clear() / purgeBrowserManifests()).
  inst.markDeleted(ALICE, {});

  // Read-only openStore must NOT mutate disk.
  assert.throws(() => openStore(root, undefined, true), /needs repair/);
  assert.equal(existsSync(spoolDir), true, 'readOnly openStore must not remove spools');

  // Writable startup openStore (even with RF_BROWSER_URL unset / no probe) must purge tombstoned spools while keeping browsers.json for reap().
  const prevUrl = process.env.RF_BROWSER_URL;
  delete process.env.RF_BROWSER_URL;
  try {
    openStore(root);
  } finally {
    if (prevUrl !== undefined) process.env.RF_BROWSER_URL = prevUrl;
  }

  assert.equal(existsSync(spoolDir), false, 'writable openStore must purge tombstoned instance local spool on crash recovery');
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', inst.id)), false, 'manifest dir purged on crash recovery');
  assert.ok(readJson<Record<string, unknown>>('browsers.json', {})[id], 'journal entry retained for remote DELETE retry');

  // Cleanup remote session, journal, and in-memory test Browsers lease so later tests start clean.
  await (await reap()).closed;
  await b.end();
  assert.equal(remoteSessions.has(id), false);
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0);
});

test('R6-4: tombstoned instance with failing remote DELETE never acquires or holds shared writeback lease in reap()', TEST_OPTS, async () => {
  const inst1 = makeRunningInstance('r64-deleted-wb');
  const b1 = new Browsers(inst1, 1);
  const id1 = await b1.browser('erp');
  assert.ok(id1);

  // Delete inst1 while remote DELETE fails (500): journal entry stays open-phase for retry, writeback lease from b1 is released when b1 ends.
  deleteFailIds.add(id1);
  inst1.doc.status = 'deleted';
  await b1.end().catch(() => {});
  inst1.markDeleted(ALICE, {});
  inst1.clear();
  purgeBrowserManifests(inst1.id);

  // reap() retries remote DELETE (which still fails with 500) and retains the journal entry,
  // but MUST NOT acquire or hold the shared writeback lease for the deleted instance!
  const r1 = await reap();
  await r1.closed;
  assert.equal(r1.failed(), true, 'reap reports remote DELETE failure');
  assert.ok(readJson<Record<string, unknown>>('browsers.json', {})[id1], 'journal retained for future remote DELETE retry');

  // Another live instance opening the same writeback website must proceed immediately (not block on a dead lease!).
  const inst2 = makeRunningInstance('r64-live-wb');
  const b2 = new Browsers(inst2, 1);
  const id2 = await waitWithTimeout(b2.browser('erp'), 1_000, 'live run must not wait on tombstoned writeback lease');
  assert.ok(id2 && id2 !== id1);
  await b2.end();

  // Once remote DELETE recovers, reap() reclaims id1 and forgets its journal entry.
  deleteFailIds.delete(id1);
  const r2 = await reap();
  await r2.closed;
  assert.equal(r2.failed(), false);
  assert.equal(remoteSessions.has(id1), false);
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0);
});

test('R7-4 & R7-5: writable openStore sweeps orphan spools, preserves live spools, and propagates spool purge failures loudly', TEST_OPTS, async () => {
  const { chmodSync } = await import('node:fs');
  const liveInst = makeRunningInstance('r74-live');
  const bLive = new Browsers(liveInst, 1);
  const liveId = await bLive.browser('erp');
  assert.ok(liveId);
  await bLive.shoot();
  const liveSpool = join(rfDir(), 'browser-spool', liveId);
  assert.equal(existsSync(liveSpool), true);

  // Create an unowned orphan spool (e.g. crash after journal drop) with RF_BROWSER_URL unset
  const orphanId = 'orphan_spool_r74';
  const orphanSpool = join(rfDir(), 'browser-spool', orphanId);
  mkdirSync(orphanSpool, { recursive: true });
  writeFileSync(join(orphanSpool, 'http.jsonl'), '{"n":1}\n');

  const prevUrl = process.env.RF_BROWSER_URL;
  delete process.env.RF_BROWSER_URL;
  try {
    openStore(root);
    assert.equal(existsSync(orphanSpool), false, 'unowned orphan spool must be swept at writable startup even without RF_BROWSER_URL');
    assert.equal(existsSync(liveSpool), true, 'live journaled spool must be preserved for reap()');

    // Non-root error propagation test: non-writable populated orphan spool must fail writable openStore with openId
    if (process.getuid?.() !== 0) {
      const stuckId = 'stuck_spool_r75';
      const stuckSpool = join(rfDir(), 'browser-spool', stuckId);
      mkdirSync(stuckSpool, { recursive: true });
      writeFileSync(join(stuckSpool, 'http.jsonl'), '{"n":1}\n');
      chmodSync(stuckSpool, 0o500);
      try {
        assert.throws(() => openStore(root), new RegExp(stuckId), 'failed spool cleanup must abort writable startup naming openId');
      } finally {
        chmodSync(stuckSpool, 0o700);
        rmSync(stuckSpool, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevUrl !== undefined) process.env.RF_BROWSER_URL = prevUrl;
  }

  await bLive.end();
});

test('R7-6: missing instance in reap() retries failed remote DELETE (never silently forgets) while keeping writeback unlocked', TEST_OPTS, async () => {
  const inst = makeRunningInstance('r76-missing');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);
  await b.shoot();
  const spoolDir = join(rfDir(), 'browser-spool', id);
  assert.equal(existsSync(spoolDir), true);

  // Release in-memory Browsers lease and remove the instance from store so reap() sees !inst (404)
  deleteFailIds.add(id);
  await b.end().catch(() => {});
  const curJ = readJson<Record<string, any>>('browsers.json', {});
  curJ[id] = { ...curJ[id], inst: 'nonexistent-inst-r76' };
  writeJson('browsers.json', curJ);

  const r1 = await reap();
  await r1.closed;
  assert.equal(r1.failed(), true, 'reap() must report failure when missing-instance remote DELETE returns 503');
  assert.equal(existsSync(spoolDir), false, 'missing-instance local spool still purged');
  assert.ok(readJson<Record<string, unknown>>('browsers.json', {})[id], 'journal entry retained for retry');

  // Another run must not be blocked by a writeback lease for the missing instance
  const liveInst = makeRunningInstance('r76-live');
  const b2 = new Browsers(liveInst, 1);
  const id2 = await waitWithTimeout(b2.browser('erp'), 1_000, 'missing instance must not hold writeback lease');
  assert.ok(id2 && id2 !== id);
  await b2.end();

  // Recovery: once remote DELETE succeeds, reap() forgets the journal entry
  deleteFailIds.delete(id);
  const r2 = await reap();
  await r2.closed;
  assert.equal(r2.failed(), false);
  assert.equal(remoteSessions.has(id), false);
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0);
});

test('R7-7: deleting or crash-recovering a tombstone purges legacy .rf-backups browser-manifests copies for that instance only', TEST_OPTS, async () => {
  const instA = makeRunningInstance('r77-del');
  const instB = makeRunningInstance('r77-keep');
  const snapDir = join(root, '.rf-backups', '2026-11-30T00-00-00-000Z', 'browser-manifests');
  mkdirSync(join(snapDir, instA.id), { recursive: true });
  mkdirSync(join(snapDir, instB.id), { recursive: true });
  writeFileSync(join(snapDir, instA.id, 's1.json'), '{"inst":"a"}');
  writeFileSync(join(snapDir, instB.id, 's2.json'), '{"inst":"b"}');

  // Crash recovery (markDeleted -> openStore) purges instA from retained .rf-backups while preserving instB
  instA.markDeleted(ALICE, {});
  openStore(root);
  assert.equal(existsSync(join(snapDir, instA.id)), false, 'openStore recovery must purge tombstoned manifest from .rf-backups');
  assert.equal(existsSync(join(snapDir, instB.id, 's2.json')), true, 'live instance backup manifest untouched');

  // Direct purgeBrowserManifests also removes retained .rf-backups copy
  mkdirSync(join(snapDir, instA.id), { recursive: true });
  writeFileSync(join(snapDir, instA.id, 's1.json'), '{"inst":"a"}');
  purgeBrowserManifests(instA.id);
  assert.equal(existsSync(join(snapDir, instA.id)), false, 'purgeBrowserManifests must purge retained .rf-backups copy');
  assert.equal(existsSync(join(snapDir, instB.id, 's2.json')), true);
});

test('R8-C: invalid browsers.json aborts startup without erasing live spools, and flat legacy manifests for tombstones are purged (never migrated back)', TEST_OPTS, async () => {
  const { migrateBrowserManifests } = await import('../src/browsers.ts');
  const liveInst = makeRunningInstance('r8c-live');
  const delInst = makeRunningInstance('r8c-del');

  // 1. Live spool must survive when browsers.json contains invalid JSON shape, partial/malformed entries, or whitespace inst;
  //    AND validation runs BEFORE both readOnly return and beforeRepair() backup callback!
  const liveSpool = join(rfDir(), 'browser-spool', 'live_sess_r8c');
  mkdirSync(liveSpool, { recursive: true });
  writeFileSync(join(liveSpool, 'http.jsonl'), '{"n":1}\n');
  for (const badJournal of [
    '[]',
    'null',
    '{not-json',
    '{"bad":123}',
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id } }),
    JSON.stringify({ live_sess_r8c: { inst: '   ', run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/a.jsonl', auditV2: true } }),
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/a.jsonl', phase: 'open' } }),
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'audit.jsonl', auditV2: true, phase: 'open' } }),
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/../escape.jsonl', auditV2: true, phase: 'open' } }),
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/sub/a.jsonl', auditV2: true, phase: 'open' } }),
    JSON.stringify({ live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/a.jsonl', cdpFile: 'bad.jsonl', auditV2: true, phase: 'open' } }),
  ]) {
    writeFileSync(join(rfDir(), 'browsers.json'), badJournal);
    let backupRan = false;
    assert.throws(() => openStore(root, undefined, true), /invalid browser journal/, `readOnly verify must catch invalid journal ${badJournal}`);
    assert.throws(() => openStore(root, () => { backupRan = true; }), /invalid browser journal/, `invalid journal ${badJournal} must abort startup`);
    assert.equal(backupRan, false, `beforeRepair backup must not rotate on invalid journal ${badJournal}`);
    assert.equal(existsSync(join(liveSpool, 'http.jsonl')), true, `live spool must stay intact for ${badJournal}`);
  }
  writeJson('browsers.json', { live_sess_r8c: { inst: liveInst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/run 1 erp.jsonl', auditV2: true, phase: 'open' } });

  // 2. Legacy flat manifests in live .rf/browser-manifests AND retained .rf-backups are purged for tombstones, never migrated back
  const liveManifests = join(rfDir(), 'browser-manifests');
  const snapManifests = join(root, '.rf-backups', '2026-11-30T00-00-00-000Z', 'browser-manifests');
  mkdirSync(liveManifests, { recursive: true });
  mkdirSync(snapManifests, { recursive: true });
  writeFileSync(join(liveManifests, 'flat-del.json'), JSON.stringify({ inst: delInst.id, sessionId: 'flat-del' }));
  writeFileSync(join(liveManifests, 'flat-live.json'), JSON.stringify({ inst: liveInst.id, sessionId: 'flat-live' }));
  writeFileSync(join(snapManifests, 'flat-del.json'), JSON.stringify({ inst: delInst.id, sessionId: 'flat-del' }));
  writeFileSync(join(snapManifests, 'flat-live.json'), JSON.stringify({ inst: liveInst.id, sessionId: 'flat-live' }));

  delInst.markDeleted(ALICE, {});
  openStore(root);
  assert.equal(existsSync(join(liveManifests, 'flat-del.json')), false, 'openStore purges flat live manifest for tombstone');
  assert.equal(existsSync(join(snapManifests, 'flat-del.json')), false, 'openStore purges flat backup manifest for tombstone');
  assert.equal(existsSync(join(liveManifests, 'flat-live.json')), true, 'live flat manifest kept');
  assert.equal(existsSync(join(snapManifests, 'flat-live.json')), true, 'live backup flat manifest kept');

  // Even if a flat manifest for a tombstoned/missing instance appears before migrateBrowserManifests(), it is deleted instead of migrated back
  writeFileSync(join(liveManifests, 'flat-del2.json'), JSON.stringify({ inst: delInst.id, sessionId: 'flat-del2' }));
  writeFileSync(join(liveManifests, 'flat-missing.json'), JSON.stringify({ inst: 'missing-inst-r8c', sessionId: 'flat-missing' }));
  migrateBrowserManifests();
  assert.equal(existsSync(join(liveManifests, 'flat-del2.json')), false);
  assert.equal(existsSync(join(liveManifests, delInst.id)), false, 'migrateBrowserManifests must not recreate tombstoned manifest dir');
  assert.equal(existsSync(join(liveManifests, 'flat-missing.json')), false);
  assert.equal(existsSync(join(liveManifests, liveInst.id, 'flat-live.json')), true, 'live flat manifest still migrated cleanly');

  // R9-3: Unremovable matching flat manifest in a non-writable snapshot dir must propagate error (never silently succeed)
  if (process.getuid?.() !== 0) {
    const { chmodSync } = await import('node:fs');
    const stuckSnap = join(root, '.rf-backups', '2026-11-29T00-00-00-000Z', 'browser-manifests');
    mkdirSync(stuckSnap, { recursive: true });
    const stuckFile = join(stuckSnap, 'stuck-flat.json');
    writeFileSync(stuckFile, JSON.stringify({ inst: delInst.id, sessionId: 'stuck-flat' }));
    chmodSync(stuckSnap, 0o500);
    try {
      assert.throws(() => purgeBrowserManifests(delInst.id), /stuck-flat\.json/, 'purgeBrowserManifests must propagate unlink failure');
      assert.throws(() => openStore(root), /stuck-flat\.json/, 'openStore recovery must propagate unlink failure');
    } finally {
      chmodSync(stuckSnap, 0o700);
      rmSync(stuckFile, { force: true });
    }
  }

  writeJson('browsers.json', {});
  rmSync(liveSpool, { recursive: true, force: true });
});

test('R8-D: failed live close pins writeback lease for reap recovery (released on delete) and legacy pre-v2 DELETE retries on 503', TEST_OPTS, async () => {
  // 1. Failed live close (seal 503 + DELETE 503) transfers writeback lease to 'restart' so a second run cannot race and get rolled back
  setupLogin('initial-r8d');
  defaultBackState = cookieState('recovered-r8d');
  const inst1 = makeRunningInstance('r8d-fail');
  const b1 = new Browsers(inst1, 1);
  const id1 = await b1.browser('erp');
  assert.ok(id1);
  sealFailStatus = 503;
  deleteFailStatus = 503;
  await assert.rejects(() => b1.close('erp'), /delete unavailable/);

  const inst2 = makeRunningInstance('r8d-waiter');
  const b2 = new Browsers(inst2, 1);
  let b2Opened = false;
  const b2P = b2.browser('erp').then(id => { b2Opened = true; return id; });
  await new Promise(ok => setTimeout(ok, 40));
  assert.equal(b2Opened, false, 'second run must wait while failed close retains writeback hold');

  // Once browser service recovers, reap({ skipLive: true }) salvages inst1 writeback and releases the lease for inst2!
  sealFailStatus = 0;
  deleteFailStatus = 0;
  const rRec = await reap({ skipLive: true });
  await rRec.closed;
  assert.equal(rRec.failed(), false);
  const id2 = await waitWithTimeout(b2P, 1_000, 'second run unblocked after reap recovery');
  assert.ok(id2 && id2 !== id1);
  assert.equal(JSON.parse(secret(ALICE, 'web:erp')).cookies[0].value, 'recovered-r8d');
  await b2.end();

  // 2. Deleting an instance while a failed-close writeback hold is pinned releases the lease immediately via purgeBrowserManifests
  const inst3 = makeRunningInstance('r8d-del-pin');
  const b3 = new Browsers(inst3, 1);
  const id3 = await b3.browser('erp');
  assert.ok(id3);
  sealFailStatus = 503;
  deleteFailStatus = 503;
  await assert.rejects(() => b3.close('erp'), /delete unavailable/);
  inst3.markDeleted(ALICE, {});
  inst3.clear();
  purgeBrowserManifests(inst3.id);

  sealFailStatus = 0;
  deleteFailStatus = 0;
  const inst4 = makeRunningInstance('r8d-after-del');
  const b4 = new Browsers(inst4, 1);
  const id4 = await waitWithTimeout(b4.browser('erp'), 1_000, 'deleting pinned instance must immediately release writeback hold');
  assert.ok(id4 && id4 !== id3);
  await b4.end();
  await (await reap()).closed;

  // 3. Legacy pre-v2 journal entry with remote DELETE 503 reports failure and retains journal entry until retry succeeds
  const legId = 'legacy-r8d';
  remoteSessions.set(legId, { sealed: false, state: null, http: [], cdp: [], shots: [] });
  writeJson('browsers.json', {
    [legId]: { inst: 'gone', run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/run 1 erp.jsonl' },
  });
  deleteFailIds.add(legId);
  const rLeg1 = await reap();
  await rLeg1.closed;
  assert.equal(rLeg1.failed(), true, 'legacy remote DELETE 503 must report reap failure');
  assert.ok(readJson<Record<string, unknown>>('browsers.json', {})[legId], 'legacy journal retained on 503');

  deleteFailIds.delete(legId);
  const rLeg2 = await reap();
  await rLeg2.closed;
  assert.equal(rLeg2.failed(), false);
  assert.equal(remoteSessions.has(legId), false);
  assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0);
});

test('R9-1: startBrowserReap serializes retries, handles trigger during active retry and post-publish 503, and never overwrites a just-published audit', TEST_OPTS, async () => {
  const { startBrowserReap } = await import('../src/browsers.ts');
  const prevRetry = process.env.RF_REAP_RETRY_MS;
  process.env.RF_REAP_RETRY_MS = '20';
  let reapHandle: { closed?: Promise<unknown>; stop(): void } | undefined;
  try {
    // Part A: Live session closes & publishes cleanly while reap({ skipLive: true }) is awaiting GET /sessions -> manifest & http.jsonl MUST stay intact!
    const instA = makeRunningInstance('r91-publish-race');
    const bA = new Browsers(instA, 1);
    const idA = await bA.browser('erp');
    assert.ok(idA);
    sessionsListSeen = Promise.withResolvers<void>();
    sessionsListGate = Promise.withResolvers<void>();
    const reapRaceP = reap({ skipLive: true });
    await waitWithTimeout(sessionsListSeen.promise, 2_000, 'GET /sessions reached');

    // Close & publish bA cleanly while GET /sessions is paused
    await bA.end();
    const manifestPathA = join(rfDir(), 'browser-manifests', instA.id, `${idA}.json`);
    const logPathA = join(instA.dir, 'browser', 'run 1 erp.jsonl');
    const manifestBefore = readFileSync(manifestPathA, 'utf8');
    const logBefore = readFileSync(logPathA, 'utf8');
    assert.ok(logBefore.includes('/app'), 'published log has original request entry');

    sessionsListGate.resolve();
    sessionsListGate = undefined;
    sessionsListSeen = undefined;
    const rRace = await reapRaceP;
    await rRace.closed;
    assert.equal(readFileSync(manifestPathA, 'utf8'), manifestBefore, 'reap must not overwrite just-published manifest');
    assert.equal(readFileSync(logPathA, 'utf8'), logBefore, 'reap must not overwrite just-published log bytes');

    // Part B: Failed live close DURING an active startBrowserReap retry MUST rerun automatically and unblock a waiting run (no permanent deadlock!)
    const instSeed = makeRunningInstance('r91-seed');
    remoteSessions.set('seed-r91', { sealed: false, state: null, http: [], cdp: [], shots: [] });
    writeJson('browsers.json', {
      'seed-r91': { inst: instSeed.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false, file: 'browser/run 1 erp.jsonl', auditV2: true, phase: 'open' },
    });
    const seedSeen = Promise.withResolvers<void>();
    const seedGate = Promise.withResolvers<void>();
    sealSeen.set('seed-r91', seedSeen);
    sealGates.set('seed-r91', seedGate);

    reapHandle = await startBrowserReap();
    await waitWithTimeout(seedSeen.promise, 2_000, 'initial reap finalizing seed-r91');

    // While initial reap is active on seed-r91, open live b1, fail its close (503 seal + DELETE), and queue waiting b2!
    const inst1 = makeRunningInstance('r91-live-fail');
    const b1 = new Browsers(inst1, 1);
    const id1 = await b1.browser('erp');
    assert.ok(id1);
    sealFailStatus = 503;
    deleteFailStatus = 503;
    await assert.rejects(() => b1.close('erp'), /delete unavailable/);

    const inst2 = makeRunningInstance('r91-waiter');
    const b2 = new Browsers(inst2, 1);
    const b2P = b2.browser('erp');

    // Let seed-r91 finish cleanly AND restore service; startBrowserReap MUST automatically rerun for id1 and unblock b2!
    sealFailStatus = 0;
    deleteFailStatus = 0;
    seedGate.resolve();
    const id2 = await waitWithTimeout(b2P, 3_000, 'rerun scheduler must recover id1 and unblock b2 automatically');
    assert.ok(id2 && id2 !== id1);
    assert.equal(remoteSessions.has(id1), false, 'id1 reclaimed automatically');

    // Part C: Post-publish 503 on DELETE ?sealed=1 (phase: published, no writeback hold) MUST still schedule automatic recovery!
    deleteFailIds.add(id2);
    await assert.rejects(() => b2.end(), /delete unavailable/);
    assert.equal(readJson<Record<string, any>>('browsers.json', {})[id2]?.phase, 'published');
    deleteFailIds.delete(id2);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && readJson<Record<string, unknown>>('browsers.json', {})[id2]) {
      await new Promise(ok => setTimeout(ok, 25));
    }
    assert.equal(readJson<Record<string, unknown>>('browsers.json', {})[id2], undefined, 'published session reclaimed automatically by scheduler');
    assert.equal(remoteSessions.has(id2), false);
  } finally {
    reapHandle?.stop();
    if (prevRetry !== undefined) process.env.RF_REAP_RETRY_MS = prevRetry;
    else delete process.env.RF_REAP_RETRY_MS;
  }
});

test('R10-3/R10-4: reap defers unknown remote orphans during in-flight POST /sessions and recover() waits across reap retries without deadlocking delete', TEST_OPTS, async () => {
  const { startBrowserReap } = await import('../src/browsers.ts');
  const { recover, remove } = await import('../src/waker.ts');
  const prevRetry = process.env.RF_REAP_RETRY_MS;
  process.env.RF_REAP_RETRY_MS = '25';
  let reapHandle: { closed?: Promise<unknown>; stop(): void } | undefined;
  try {
    // Part A (R10-3): POST /sessions creates a remote session before its HTTP response arrives while reap({ skipLive: true }) runs
    remoteSessions.set('orphan-r103', { sealed: false, state: null, http: [], cdp: [], shots: [] });
    createSeen = Promise.withResolvers<string>();
    createGate = Promise.withResolvers<void>();
    const instA = makeRunningInstance('r103-create');
    const bA = new Browsers(instA, 1);
    const openP = bA.browser('erp');
    const openingId = await waitWithTimeout(createSeen.promise, 2_000, 'POST /sessions created remote session');

    const rOverlap = await reap({ skipLive: true });
    await waitWithTimeout(rOverlap.closed, 2_000, 'overlapping reap');
    assert.equal(rOverlap.failed(), true, 'reap reports deferredConcurrent when overlapping POST /sessions');
    assert.equal(remoteSessions.has(openingId), true, 'opening session must NOT be deleted as an orphan');
    assert.equal(remoteSessions.has('orphan-r103'), true, 'unknown remote orphan deferred safely until creates settle');

    createGate.resolve();
    createGate = undefined;
    createSeen = undefined;
    const liveId = await waitWithTimeout(openP, 2_000, 'bA.browser resolved');
    assert.equal(liveId, openingId);
    assert.equal(remoteSessions.has(liveId), true, 'live session intact after create completes');

    const rAfter = await reap({ skipLive: true });
    await waitWithTimeout(rAfter.closed, 2_000, 'post-create reap');
    assert.equal(rAfter.failed(), false);
    assert.equal(remoteSessions.has(liveId), true, 'live session still untouched');
    assert.equal(remoteSessions.has('orphan-r103'), false, 'true orphan reaped once in-flight create settled');
    await bA.end();

    // Part B (R10-4 / R11): during a 503 browser outage, recover() commits the interrupted run snapshot IMMEDIATELY
    // (never blocking committed(inst.id) / retireSeries / closeUnlent or losing the snapshot on a second restart),
    // and commits the browser audit asynchronously once startBrowserReap retries publish it; unrelated instances
    // also never wait on another instance's stalled pass-1 reap!
    const instWait = makeRunningInstance('r104-wait');
    writeFileSync(join(instWait.dir, 'working-file.txt'), 'run1-work');
    const instPlain = makeRunningInstance('r104-plain');
    const instDel = makeRunningInstance('r104-del');
    remoteSessions.set('r104-sess-wait', {
      sealed: false,
      state: cookieState('r104-salvaged'),
      http: [{
        n: 1, descV: 1, redactV: 1, extractorV: 1, surface: 'browser', target: { site: 'erp' }, seq: 1,
        t: '2026-11-30T10:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
        path: '/r104', url: 'https://erp.example.com/r104', method: 'GET', effectiveMethod: 'GET',
        methodSource: 'wire', isWrite: false, prefixBytes: 0, bodyComplete: true, decodeComplete: true,
        completeness: { transport: 'not-read', decode: 'none', extract: 'none' }, actions: [],
        status: 200, dispatch: 'dispatched',
      }],
      cdp: [],
      shots: [],
    });
    remoteSessions.set('r104-sess-del', { sealed: false, state: null, http: [], cdp: [], shots: [] });
    writeJson('browsers.json', {
      'r104-sess-wait': { inst: instWait.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: true, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
      'r104-sess-del': { inst: instDel.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: false, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
    });

    capFailStatus = 503;
    reapHandle = await startBrowserReap();
    assert.equal(reapHandle.closed, undefined, 'initial probe failed 503 so reap retries in background');
    recover(reapHandle.closed);

    // BOTH instPlain AND instWait commit immediately during 503 outage (committed() NEVER hangs on browser outage!)
    await waitWithTimeout(committed(instPlain.id) ?? Promise.resolve(), 3_000, 'unrelated instance committed immediately');
    await waitWithTimeout(committed(instWait.id) ?? Promise.resolve(), 3_000, 'instWait run snapshot committed immediately during 503');
    const preTree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: instWait.dir, encoding: 'utf8' });
    assert.ok(preTree.split('\n').includes('working-file.txt'), 'interrupted run snapshot persisted immediately before browser recovery');
    // Deleting an instance with a pending browser audit must NOT deadlock
    await waitWithTimeout(remove(instDel, ALICE, () => ({})), 3_000, 'deleting pending-audit instance must not deadlock');
    assert.equal(existsSync(join(instWait.dir, 'browser', 'run 1 erp.jsonl')), false);

    // Simulate a SECOND restart while browser service is still 503 (done already written, audit still pending)
    reapHandle.stop();
    reapHandle = await startBrowserReap();
    recover(reapHandle);

    // Service recovers -> retry publishes browser audit -> non-blocking follow-up commit captures browser/run 1 erp.jsonl!
    capFailStatus = 0;
    const deadline = Date.now() + 4_000;
    let treeFiles = '';
    while (Date.now() < deadline) {
      if (existsSync(join(instWait.dir, 'browser', 'run 1 erp.jsonl'))) {
        await committed(instWait.id);
        treeFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: instWait.dir, encoding: 'utf8' });
        if (treeFiles.split('\n').includes('browser/run 1 erp.jsonl')) break;
      }
      await sleep(25);
    }
    assert.ok(treeFiles.split('\n').includes('browser/run 1 erp.jsonl'), `follow-up commit must include browser audit file even after second restart, got: ${treeFiles}`);
    reapHandle.stop();
    reapHandle = undefined;

    // Part B2 (R12): Second restart where remote session is GONE -> startBrowserReap() publishes & clears browsers.json
    // BEFORE recover(reapHandle) even runs -> pre-reap pending snapshot still ensures browser/run 1 erp.jsonl is committed!
    const instGone = makeRunningInstance('r12-gone-second-restart');
    instGone.append('server', 'done', { run: 1, aborted: true, seen: 0, cost: 0, estimated: false, error: 'restart' });
    mkdirSync(join(rfDir(), 'browser-spool', 'r12-sess-gone'), { recursive: true });
    writeFileSync(join(rfDir(), 'browser-spool', 'r12-sess-gone', 'http.jsonl'), JSON.stringify({
      n: 1, descV: 1, redactV: 1, extractorV: 1, surface: 'browser', target: { site: 'erp' }, seq: 1,
      t: '2026-11-30T10:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/r12-gone', url: 'https://erp.example.com/r12-gone', method: 'GET', effectiveMethod: 'GET',
      methodSource: 'wire', isWrite: false, prefixBytes: 0, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'not-read', decode: 'none', extract: 'none' }, actions: [],
      status: 200, dispatch: 'dispatched',
    }) + '\n');
    writeJson('browsers.json', {
      'r12-sess-gone': { inst: instGone.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: false, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
    });
    reapHandle = await startBrowserReap();
    await waitWithTimeout(reapHandle.closed ?? Promise.resolve(), 2_000, 'reap published gone session before recover()');
    assert.equal(Object.keys(readJson<Record<string, unknown>>('browsers.json', {})).length, 0, 'browsers.json already cleared before recover() runs');
    recover(reapHandle);
    await sleep(20);
    await waitWithTimeout(committed(instGone.id) ?? Promise.resolve(), 3_000, 'gone-session audit committed after recover(reapHandle)');
    const goneTree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: instGone.dir, encoding: 'utf8' });
    assert.ok(goneTree.split('\n').includes('browser/run 1 erp.jsonl'), `pre-recover publish must still be committed, got: ${goneTree}`);
    reapHandle.stop();
    reapHandle = undefined;

    // Part C (R11/R12): When pass-1 reap() is running and stalled on instSlow's /seal, BOTH unrelated instFast AND
    // peer audited instPeer (whose own /seal succeeds) commit IMMEDIATELY without waiting on instSlow!
    const instSlow = makeRunningInstance('r11-slow');
    const instPeer = makeRunningInstance('r12-peer');
    const instFast = makeRunningInstance('r11-fast');
    writeFileSync(join(instFast.dir, 'fast.txt'), 'done');
    remoteSessions.set('r11-sess-slow', { sealed: false, state: null, http: [], cdp: [], shots: [] });
    remoteSessions.set('r12-sess-peer', { sealed: false, state: null, http: [], cdp: [], shots: [] });
    writeJson('browsers.json', {
      'r11-sess-slow': { inst: instSlow.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: false, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
      'r12-sess-peer': { inst: instPeer.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z', writeback: false, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open' },
    });
    const slowSeen = Promise.withResolvers<void>();
    const slowGate = Promise.withResolvers<void>();
    sealSeen.set('r11-sess-slow', slowSeen);
    sealGates.set('r11-sess-slow', slowGate);
    reapHandle = await startBrowserReap();
    await waitWithTimeout(slowSeen.promise, 2_000, 'pass-1 reap stalled on instSlow /seal');
    recover(reapHandle);
    // instFast has no pending browser audit -> MUST commit while instSlow's seal is still blocked!
    await waitWithTimeout(committed(instFast.id) ?? Promise.resolve(), 2_000, 'unrelated instFast commits without waiting on instSlow pass-1 reap');
    const fastTree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: instFast.dir, encoding: 'utf8' });
    assert.ok(fastTree.split('\n').includes('fast.txt'));
    // instPeer's own audit finishes -> MUST commit with browser/run 1 erp.jsonl while instSlow's seal is STILL blocked!
    await waitWithTimeout(committed(instPeer.id) ?? Promise.resolve(), 2_000, 'peer instPeer commits once its own audit finishes');
    const peerTree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: instPeer.dir, encoding: 'utf8' });
    assert.ok(peerTree.split('\n').includes('browser/run 1 erp.jsonl'), `peer commit includes its audit, got: ${peerTree}`);
    slowGate.resolve();
    await waitWithTimeout(reapHandle.closed ?? Promise.resolve(), 2_000, 'instSlow pass-1 reap finished');
    await waitWithTimeout(committed(instSlow.id) ?? Promise.resolve(), 2_000, 'instSlow committed with audit');
  } finally {
    createGate?.resolve();
    createGate = undefined;
    createSeen = undefined;
    capFailStatus = 0;
    reapHandle?.stop();
    if (prevRetry !== undefined) process.env.RF_REAP_RETRY_MS = prevRetry;
    else delete process.env.RF_REAP_RETRY_MS;
  }
});

test('R13: POST /close returns 409 immediately without setting inst.closing when startup /seal is stalled on that recovered instance', TEST_OPTS, async t => {
  const { newToken } = await import('../src/auth.ts');
  const srvRoot = mkdtempSync(join(tmpdir(), 'rf-r13-'));
  t.after(() => rmSync(srvRoot, { recursive: true, force: true }));
  initSystem(srvRoot);
  openStore(srvRoot);
  saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' } } });
  writeJson('users.json', { [ALICE]: { role: 'admin', name: 'Alice' } });
  const tok = newToken(ALICE, 'r13', 1);
  const sdir = join(srvRoot, 'series', 's1');
  startMessageStore(sdir);
  const inst = createInstance('s1', 'r13-inst', ALICE);
  writeFileSync(join(sdir, 'series.json'), JSON.stringify({
    version: 1, owner: ALICE, epoch: 1, since: '2026-11-30T00:00:00Z',
    consent: { by: ALICE, at: '2026-11-30T00:00:00Z', workspace: 'w', logins: [], autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE, authority: authority(inst) });
  writeJson('browsers.json', {
    'stalled-r13': {
      inst: inst.id, run: 1, site: 'erp', email: ALICE, since: '2026-11-30T00:00:00Z',
      writeback: false, file: 'browser/run 1 erp.jsonl', generation: 0, auditV2: true, phase: 'open',
    },
  });
  initSystem(root);
  openStore(root);

  const sealSeenP = Promise.withResolvers<void>();
  const sealGateP = Promise.withResolvers<void>();
  let deleted = false;
  const stalledService = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (u.pathname === '/capabilities') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.3.5', auditV2: 2, seal: true, activity: true }));
    if (u.pathname === '/sessions' && req.method === 'GET') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deleted ? [] : [{ id: 'stalled-r13' }]));
    if (u.pathname === '/sessions/stalled-r13/seal' && req.method === 'POST') {
      sealSeenP.resolve();
      await sealGateP.promise;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        sealed: true, state: null, logCursor: 0, cdpCursor: 0, shotCursor: 0,
        gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
      }));
    }
    if (u.pathname === '/sessions/stalled-r13' && req.method === 'DELETE') {
      deleted = true;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>(ok => stalledService.listen(0, '127.0.0.1', ok));
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const srvPort = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));

  const proc = spawn(process.execPath, [join(import.meta.dirname, '../src/server.ts'), srvRoot, String(srvPort)], {
    env: {
      ...process.env,
      RF_BROWSER_URL: `http://127.0.0.1:${(stalledService.address() as { port: number }).port}`,
      RF_BROWSER_KEY: 'r13-key',
      RF_PUBLIC_URL: `http://127.0.0.1:${srvPort}`,
      RF_OIDC_ISSUER: 'https://login.test',
      RF_OIDC_CLIENT_ID: 'client',
      RF_MAX_RUNS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    sealGateP.resolve();
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await once(proc, 'exit');
    }
    stalledService.closeAllConnections();
    stalledService.close();
  });

  const ready = new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.on('exit', code => fail(new Error(`server exited early with ${code}`)));
  });
  await waitWithTimeout(Promise.all([ready, sealSeenP.promise]), 5_000, 'server listening with stalled /seal');

  const baseUrl = `http://127.0.0.1:${srvPort}`;
  const headers = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // While /seal is stalled on this recovered instance, POST /close MUST return 409 immediately (never hang or lock inst.closing)
  const rClose = await waitWithTimeout(fetch(`${baseUrl}/api/instances/${inst.id}/close`, { method: 'POST', headers, body: '{}' }), 2_000, 'POST /close returns 409 immediately');
  assert.equal(rClose.status, 409);
  assert.match(await rClose.text(), /browser audit is still finishing/);

  // And edits/comments on the instance stay unblocked (proving inst.closing was NOT set or held)!
  const rComment = await waitWithTimeout(fetch(`${baseUrl}/api/instances/${inst.id}/comment`, { method: 'POST', headers, body: JSON.stringify({ text: 'still editable', quiet: true }) }), 2_000, 'POST /comment succeeds while /seal stalled');
  assert.equal(rComment.status, 200, await rComment.text());

  // Release /seal -> audit publishes -> POST /close now succeeds with 200!
  sealGateP.resolve();
  for (let i = 0; i < 60 && !deleted; i++) await sleep(25);
  assert.equal(deleted, true, 'stalled session finalized once /seal released');
  const rCloseOk = await waitWithTimeout(fetch(`${baseUrl}/api/instances/${inst.id}/close`, { method: 'POST', headers, body: '{}' }), 3_000, 'POST /close succeeds after audit published');
  assert.equal(rCloseOk.status, 200, await rCloseOk.text());
});
