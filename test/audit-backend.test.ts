import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTHORITY_FORMAT } from '../src/authority-format.ts';
import { createInstance, instance, instances, openStore } from '../src/store.ts';
import { initSystem, readJson, rfDir, saveTree, writeJson } from '../src/system.ts';
import { upsertUser } from '../src/auth.ts';
import { logins, saveLogin } from '../src/logins.ts';
import { setConnection } from '../src/connections.ts';
import { extractHostHeaderHostname, extractHostHeaderHostnames, isSelfRollForwardHost } from '../src/websites.ts';
import { idp } from './idp.ts';
import { ownSeries, writeFixtureTree } from './owner-fixture.ts';

const app = join(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>(ok => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(ok => s.close(() => ok()));
  return port;
}

const b64u = (v: string | Buffer) => (typeof v === 'string' ? Buffer.from(v) : v).toString('base64url');
function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']) {
  const head = b64u(JSON.stringify(header));
  const body = b64u(JSON.stringify(payload));
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey);
  return `${head}.${body}.${b64u(sig)}`;
}

// ---------------------------------------------------------------------------
// 1. Unit tests for Findings 9, 11, 12 (self-URL guard), 13 (service login name)
// ---------------------------------------------------------------------------
test('Findings 9, 11, 12, 13: DST post-gap slots, parseDays extra hyphens, self-URL alias/wildcard guard, and live service login name', async () => {
  const { nextOccurrence, parseDays } = await import('../src/waker.ts');

  // Finding 11: parseDays() must reject extra hyphen-separated segments
  assert.deepEqual(parseDays('mon-fri'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  assert.deepEqual(parseDays('fri-mon'), ['mon', 'fri', 'sat', 'sun']);
  assert.throws(() => parseDays('mon-wed-fri'), (e: any) => e?.status === 400);
  assert.throws(() => parseDays('mon-tue-bogus'), (e: any) => e?.status === 400);
  assert.throws(() => parseDays('mon--fri'), (e: any) => e?.status === 400);

  // Finding 9: nextOccurrence() evaluates ALL slots on DST spring-forward day (2026-03-08 America/New_York)
  // 02:30 is in the 02:00->03:00 gap and maps to 03:30 EDT (07:30Z), whereas 03:00 maps to 03:00 EDT (07:00Z).
  const nyDays = { days: ['sun', 'mon'], times: ['02:30', '03:00'], tz: 'America/New_York' };
  const firstWeekly = nextOccurrence(new Date('2026-03-08T00:00:00.000Z'), nyDays)!;
  assert.equal(firstWeekly.toISOString(), '2026-03-08T07:00:00.000Z', 'weekly picks 03:00 EDT (07:00Z) before shifted 02:30->03:30 EDT (07:30Z)');
  const secondWeekly = nextOccurrence(firstWeekly, nyDays)!;
  assert.equal(secondWeekly.toISOString(), '2026-03-08T07:30:00.000Z', 'weekly then picks shifted 02:30->03:30 EDT (07:30Z)');
  const thirdWeekly = nextOccurrence(secondWeekly, nyDays)!;
  assert.equal(thirdWeekly.toISOString(), '2026-03-09T06:30:00.000Z', 'weekly advances to Mon 02:30 EDT (06:30Z)');

  const nyMonthly = { monthly: { kind: 'day' as const, day: 8 }, times: ['02:30', '03:00'], tz: 'America/New_York' };
  const firstMonthly = nextOccurrence(new Date('2026-03-08T00:00:00.000Z'), nyMonthly)!;
  assert.equal(firstMonthly.toISOString(), '2026-03-08T07:00:00.000Z', 'monthly picks 03:00 EDT (07:00Z) before shifted 02:30->03:30 EDT (07:30Z)');
  const secondMonthly = nextOccurrence(firstMonthly, nyMonthly)!;
  assert.equal(secondMonthly.toISOString(), '2026-03-08T07:30:00.000Z', 'monthly then picks shifted 02:30->03:30 EDT (07:30Z)');

  // Finding 12: isSelfRollForwardHost() checks every array element, comma-separated entry, and wildcard coverage
  assert.deepEqual(extractHostHeaderHostnames(['edge.corp:443, alias-a.corp', 'alias-b.corp:8443']), ['edge.corp', 'alias-a.corp', 'alias-b.corp']);
  assert.equal(extractHostHeaderHostname('edge.corp:443, alias-a.corp'), 'edge.corp');
  assert.equal(isSelfRollForwardHost('alias-a.corp', { forwardedHost: 'edge.corp, alias-a.corp:443' }), true);
  assert.equal(isSelfRollForwardHost('alias-b.corp', { forwardedHost: ['edge.corp', 'alias-b.corp:8443'] }), true);
  assert.equal(isSelfRollForwardHost('req-2.corp', { requestHost: ['req-1.corp:8780', 'req-2.corp'] }), true);
  assert.equal(isSelfRollForwardHost('*.alias.corp', { forwardedHost: 'edge.corp, rf.alias.corp:443' }), true, 'wildcard covering own host must be blocked');
  assert.equal(isSelfRollForwardHost('*.example.com', { publicUrl: 'https://rf.example.com' }), true, 'wildcard covering publicUrl host must be blocked');
  assert.equal(isSelfRollForwardHost('alias.corp', { forwardedHost: 'rf.alias.corp' }), false, 'apex does not cover subdomain own host');
  assert.equal(isSelfRollForwardHost('other.example.com', { publicUrl: 'https://rf.example.com', requestHost: 'edge.example.com' }), false);

  // Finding 13: logins() keeps service login name fresh after label edits and clears
  const tmp = mkdtempSync(join(tmpdir(), 'rf-audit-logins-'));
  try {
    initSystem(tmp);
    openStore(tmp);
    const email = 'alice@demo.test';
    upsertUser(email, { name: 'Alice', role: 'user' });
    await setConnection('erp', { type: 'service', url: 'http://127.0.0.1:9001', paths: 'AP/', label: 'ERP v1' }, email);
    saveLogin(email, { id: 'erp', kind: 'service', name: 'ERP v1', since: '2026-12-01T00:00:00Z', offers: [{ id: 'erp:AP/', name: 'AP/' }] });
    assert.equal(logins(email).find(l => l.id === 'erp')?.name, 'ERP v1');

    await setConnection('erp', { type: 'service', url: 'http://127.0.0.1:9001', paths: 'AP/,GL/', label: 'ERP Finance v2' }, email);
    const renamed = logins(email).find(l => l.id === 'erp')!;
    assert.equal(renamed.name, 'ERP Finance v2', 'service login name updates live when label changes');
    assert.equal(renamed.offers.length, 1, 'a path the admin adds waits for its person to connect it');

    await setConnection('erp', { type: 'service', url: 'http://127.0.0.1:9001', paths: 'AP/', label: '' }, email);
    assert.equal(logins(email).find(l => l.id === 'erp')?.name, 'Service erp', 'clearing label restores default Service <name>');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Waker tests for Findings 3 (deadlineTarget preservation) & 5 (onInstanceClosed sibling drop)
// ---------------------------------------------------------------------------
test('Findings 3 & 5: fire() keeps recurring series wake when deadlineTarget closes/deletes; onInstanceClosed drops unapproved sibling wakes', async () => {
  const prevMinFree = process.env.RF_MIN_FREE_GB;
  const prevTick = process.env.RF_WAKE_TICK_MS;
  process.env.RF_MIN_FREE_GB = '0';
  process.env.RF_WAKE_TICK_MS = '600000';
  const entra = await idp();
  const prevEnv = { ...process.env };
  Object.assign(process.env, entra.env('http://127.0.0.1:1'));

  const tmp = mkdtempSync(join(tmpdir(), 'rf-audit-waker-'));
  try {
    const { active, byToken, fire, onInstanceClosed, setWake, stop, view, wakes } = await import('../src/waker.ts');
    const { authority } = await import('../src/logins.ts');
    const { keepSignIn } = await import('../src/entra.ts');

    const alice = 'alice@demo.test';
    initSystem(tmp);
    openStore(tmp);
    saveTree({
      workspaces: { w: { name: 'Ops', owners: [alice], members: [] } },
      series: {
        sDl: { name: 'Deadline Series', workspace: 'w' },
        sSib: { name: 'Sibling Series', workspace: 'w' },
      },
    });
    writeJson('users.json', { [alice]: { name: 'Alice', role: 'user' } });
    writeJson('capabilities.json', { publish: [], create: [], keepalive: [], 'wake-check': [alice] });
    keepSignIn(alice, entra.refresh(alice));
    for (const sid of ['sDl', 'sSib']) {
      mkdirSync(join(tmp, 'series', sid), { recursive: true });
      ownSeries(sid, alice, [], true);
    }

    // --- Finding 3A: recurring series wake whose deadlineTarget instance CLOSES ---
    const closedInst = createInstance('sDl', '2026-11', alice);
    await closedInst.close({ email: alice, name: 'Alice' });
    const futureAt = '2030-01-06T02:00:00.000Z';
    const pastDeadline = '2026-01-01T00:00:00.000Z';
    const raw1 = readJson<any>('wakes.json', { version: 2, pending: {}, fired: {}, requests: {} });
    raw1.pending.dlClosed = {
      target: 'sDl',
      at: futureAt,
      from: alice,
      request: false,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      times: ['10:00'],
      tz: 'Asia/Hong_Kong',
      check: 'working/chk.py',
      deadline: pastDeadline,
      deadlineTarget: closedInst.id,
      skipCount: 3,
      skipSince: '2025-12-31T00:00:00.000Z',
      lastSkipAt: '2025-12-31T12:00:00.000Z',
      lastSkipMessage: 'waiting',
    };
    // --- Finding 3B: recurring series wake whose deadlineTarget instance is DELETED (hole) ---
    const deletedInst = createInstance('sDl', '2026-10', alice);
    deletedInst.markDeleted(alice, {});
    deletedInst.clear();
    assert.equal(deletedInst.hole, true);
    raw1.pending.dlDeleted = {
      target: 'sDl',
      at: futureAt,
      from: alice,
      request: false,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      times: ['10:00'],
      tz: 'Asia/Hong_Kong',
      check: 'working/chk.py',
      deadline: pastDeadline,
      deadlineTarget: deletedInst.id,
      skipCount: 2,
      skipSince: '2025-12-31T00:00:00.000Z',
      lastSkipAt: '2025-12-31T12:00:00.000Z',
      lastSkipMessage: 'waiting',
    };
    writeJson('wakes.json', raw1);

    fire();
    const afterDl = wakes().pending;
    for (const wid of ['dlClosed', 'dlDeleted']) {
      assert.ok(afterDl[wid], `recurring series wake ${wid} must survive closed/deleted deadlineTarget`);
      assert.equal(afterDl[wid].target, 'sDl');
      assert.equal(afterDl[wid].at, futureAt, 'already-advanced recurring schedule time stays intact');
      assert.equal(afterDl[wid].deadlineTarget, undefined, 'stale deadlineTarget is cleared');
      assert.equal(afterDl[wid].skipCount, undefined, 'skip metadata is cleared');
      assert.equal(afterDl[wid].skipSince, undefined);
    }

    // --- Finding 5 (part 2): onInstanceClosed() deletes unapproved sibling-authored recurring wakes ---
    const instA = createInstance('sSib', 'Period-A', alice);
    const instB = createInstance('sSib', 'Period-B', alice);
    const leaseA = authority(instA);
    const fakeActiveA = { inst: instA, n: 1, runner: leaseA.owner, authority: leaseA, token: 'tok-sib-a', workspace: leaseA.workspace, view: view(instA) } as any;
    active.set(instA.id, fakeActiveA);
    byToken.set('tok-sib-a', fakeActiveA);
    // Agent on instA schedules recurring wake targeting sibling instB
    const sibWake = setWake(instB.id, {
      at: '2030-01-07T02:00:00.000Z',
      from: 'Ops/Sibling Series/Period-A',
      inst: instA.id,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      text: 'Unapproved sibling wake',
    });
    active.delete(instA.id);
    byToken.delete('tok-sib-a');

    // Agent on instB schedules recurring wake targeting its own instB
    const leaseB = authority(instB);
    const fakeActiveB = { inst: instB, n: 1, runner: leaseB.owner, authority: leaseB, token: 'tok-sib-b', workspace: leaseB.workspace, view: view(instB) } as any;
    active.set(instB.id, fakeActiveB);
    byToken.set('tok-sib-b', fakeActiveB);
    const ownWake = setWake(instB.id, {
      at: '2030-01-07T03:00:00.000Z',
      from: 'Ops/Sibling Series/Period-B',
      inst: instB.id,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      text: 'Own-instance agent wake',
    });
    active.delete(instB.id);
    byToken.delete('tok-sib-b');

    // Human owner recurring wake on instB
    const humanWake = setWake(instB.id, {
      at: '2030-01-07T04:00:00.000Z',
      from: alice,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      text: 'Human owner wake',
    });

    await instB.close({ email: alice, name: 'Alice' });
    onInstanceClosed(instB.id);
    const afterClose = wakes().pending;
    assert.equal(afterClose[sibWake.id], undefined, 'unapproved sibling-authored recurring wake must be deleted on close, never promoted to rollover');
    assert.equal(afterClose[ownWake.id]?.rollover, true, 'own-instance agent recurring wake keeps rollover');
    assert.equal(afterClose[humanWake.id]?.rollover, true, 'human recurring wake keeps rollover');

    // Defense-in-depth: even if a sibling wake with rollover=true were on disk, fire() must refuse rollover
    const raw2 = readJson<any>('wakes.json', { version: 2, pending: {}, fired: {}, requests: {} });
    raw2.pending.forgedSibRoll = {
      target: instB.id,
      at: '2026-01-05T02:00:00.000Z',
      from: 'Ops/Sibling Series/Period-A',
      inst: instA.id,
      request: false,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      rollover: true,
      text: 'Forged sibling rollover',
    };
    writeJson('wakes.json', raw2);
    const openBefore = instances('sSib').filter(i => !i.hole && i.doc.status === 'open').length;
    fire();
    assert.equal(wakes().pending.forgedSibRoll, undefined, 'forged sibling rollover wake deleted on fire');
    assert.equal(instances('sSib').filter(i => !i.hole && i.doc.status === 'open').length, openBefore, 'forged sibling rollover spawned no instance');

    stop();
  } finally {
    entra.close();
    if (prevMinFree === undefined) delete process.env.RF_MIN_FREE_GB; else process.env.RF_MIN_FREE_GB = prevMinFree;
    if (prevTick === undefined) delete process.env.RF_WAKE_TICK_MS; else process.env.RF_WAKE_TICK_MS = prevTick;
    for (const k of ['RF_OIDC_ISSUER', 'RF_OIDC_CLIENT_ID', 'RF_OIDC_CLIENT_SECRET', 'RF_PUBLIC_URL']) {
      if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k];
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Browser test for Finding 8: judgeBrowserSession merges http_end liveAtEnd & skips live:true
// ---------------------------------------------------------------------------
test('Finding 8: judgeBrowserSession skips both start-record live:true and http_end liveAtEnd:true writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-audit-browser-'));
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { initSystem, rfDir, saveTree, writeJson } from './src/system.ts';
      import { createInstance, openStore } from './src/store.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { judgeBrowserSession, readBrowserAudit } from './src/browsers.ts';
      import { setExecPolicyDecider } from './src/connections.ts';

      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      writeJson('users.json', { [alice]: { name: 'Alice', role: 'admin' } });
      saveTree({ workspaces: { w: { name: 'W', owners: [alice], members: [] } }, series: { s: { name: 'S', workspace: 'w' } } });
      mkdirSync(join(root, 'series', 's'), { recursive: true });
      ownSeries('s', alice, [], true);
      const inst = createInstance('s', 'LiveEnd', alice);

      const base = {
        descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' },
        t: '2026-12-09T06:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
        method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
        reqType: 'application/json', bodyShape: { action: 'string' },
        prefixBytes: 32, bodyComplete: true, decodeComplete: true,
        completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
        actions: [{ family: 'rest', op: 'POST', resource: '/api/write', coverage: 'complete' }],
        status: 200, dispatch: 'dispatched',
      };
      const rows = [
        // 1. Start-record live: true -> MUST skip
        { ...base, n: 1, seq: 1, path: '/api/start-live', url: 'https://erp.example.com/api/start-live', live: true },
        // 2. Start record WITHOUT liveAtEnd, followed by separate http_end with liveAtEnd: true -> MUST skip
        { ...base, n: 2, seq: 2, path: '/api/end-live', url: 'https://erp.example.com/api/end-live' },
        { n: 3, rec: 'http_end', ref: 2, t: '2026-12-09T06:00:02Z', status: 200, liveAtEnd: true, ms: 55 },
        // 3. Genuine agent write with normal http_end -> MUST judge
        { ...base, n: 4, seq: 3, path: '/api/agent-only', url: 'https://erp.example.com/api/agent-only' },
        { n: 5, rec: 'http_end', ref: 4, t: '2026-12-09T06:00:03Z', status: 201, incomplete: false, ms: 40 },
      ];
      const rel = 'browser/run 1 sess-live.jsonl';
      mkdirSync(join(inst.dir, 'browser'), { recursive: true });
      const buf = Buffer.from(rows.map(r => JSON.stringify(r)).join('\\n') + '\\n');
      writeFileSync(join(inst.dir, rel), buf);
      const sha = createHash('sha256').update(buf).digest('hex');
      const manifest = {
        version: 2, sessionId: 'sess-live', inst: inst.id, run: 1, site: 'erp', email: alice,
        startedAt: '2026-12-09T06:00:00Z', closedAt: '2026-12-09T06:00:05Z',
        file: rel, shots: [], artifacts: { [rel]: sha },
      };
      const mDir = join(rfDir(), 'browser-manifests', inst.id);
      mkdirSync(mDir, { recursive: true });
      writeFileSync(join(mDir, 'sess-live.json'), JSON.stringify(manifest));

      const judged = [];
      setExecPolicyDecider(async input => {
        for (const w of input.window?.writes ?? []) judged.push(w.path);
        return { action: 'allow', reason: 'ok', cost: 0.001 };
      });
      await judgeBrowserSession(inst, manifest);
      const audit = readBrowserAudit(inst, 'sess-live');
      assert.deepEqual(judged, ['/api/agent-only'], 'only non-live agent write reaches Stage-2');
      assert.equal(audit.policy?.totalWrites, 1);
      assert.deepEqual(Object.keys(audit.policy?.decisions ?? {}), ['4']);
      setExecPolicyDecider(undefined);
    `], { cwd: app, encoding: 'utf8', timeout: 20_000 });
    assert.equal(typeof out, 'string');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Real HTTP Server tests for Findings 1, 4, 5 (part 1), 6 (promote atomicity + recheckRequest), 10, 12 (HTTP), 14
// ---------------------------------------------------------------------------
test('Findings 1, 4, 5, 6, 10, 12, 14: HTTP API wake PATCH authz, rollover guard, owner takeover, promotion atomicity, label stepping, self-URL alias guard, and PUT 400 usage', { timeout: 60_000 }, async () => {
  const apiTmp = mkdtempSync(join(tmpdir(), 'rf-audit-http-'));
  const dataRoot = join(apiTmp, 'data');
  const admin = 'admin@demo.test', owner = 'owner@demo.test', collab = 'collab@demo.test';
  mkdirSync(join(dataRoot, '.rf'), { recursive: true });
  writeFileSync(join(dataRoot, '.rf', 'tree.json'), JSON.stringify({
    ...AUTHORITY_FORMAT,
    tree: {
      workspaces: { ws: { name: 'Ops', owners: [admin], members: [owner, collab] } },
      series: {},
    },
  }));
  writeFileSync(join(dataRoot, '.rf', 'users.json'), JSON.stringify({
    [admin]: { name: 'Admin', role: 'admin' },
    [owner]: { name: 'Owner', role: 'user' },
    [collab]: { name: 'Collab', role: 'user' },
  }));
  writeFileSync(join(dataRoot, '.rf', 'capabilities.json'), JSON.stringify({
    publish: [], create: [], keepalive: [], 'wake-check': [owner, admin],
  }));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const httpEntra = await idp();
  const env = {
    ...process.env, ...httpEntra.env(base), RF_ADMINS: admin,
    RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '600000', RF_SCRATCH: join(apiTmp, 'scratch'),
  };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  let proc: ChildProcess | undefined;
  try {
    proc = spawn(process.execPath, ['src/server.ts', dataRoot, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr!.on('data', d => { errBuf += d; });
    await new Promise<void>((resolve, reject) => {
      proc!.stdout!.on('data', d => String(d).includes('rollforward on') && resolve());
      proc!.once('exit', code => reject(new Error(`server exited ${code}: ${errBuf}`)));
    });
    const cookies: Record<string, string> = {};
    for (const who of [admin, owner, collab]) {
      const loginRes = await httpEntra.signIn(base, who);
      cookies[who] = loginRes.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    }
    const call = (method: string, path: string, body?: unknown, who = owner, extraHeaders: Record<string, string> = {}) =>
      fetch(base + path, {
        method,
        headers: { cookie: cookies[who], ...(body !== undefined && { 'content-type': 'application/json' }), ...extraHeaders },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    const wakesFile = join(dataRoot, '.rf', 'wakes.json');
    const readWakes = () => JSON.parse(readFileSync(wakesFile, 'utf8'));
    const writeWakes = (w: any) => writeFileSync(wakesFile, JSON.stringify(w));

    const { id: sid } = await (await call('POST', '/api/series', { workspace: 'ws', name: 'AuditSeries', logins: [], autonomous: true })).json();
    const { id: inst1 } = await (await call('POST', `/api/series/${sid}`, { label: '2026-11', quiet: true })).json();
    const { id: inst2 } = await (await call('POST', `/api/series/${sid}`, { label: '2026-12', quiet: true })).json();

    // --- Finding 1: PATCH /api/wakes/:id non-owner manager/admin privilege escalation ---
    const ownerWake = await (await call('PUT', `/api/wakes/${sid}`, {
      at: '2030-01-07T02:00:00.000Z',
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      times: ['10:00'],
      tz: 'Asia/Hong_Kong',
      check: 'working/chk.py',
      text: 'Owner schedule',
    })).json();
    assert.ok(ownerWake.id);

    // Non-owner workspace manager/admin CANNOT rewrite text, strip check, set at:'now', retarget, combine paused+text, or send {}
    for (const badBody of [
      { text: 'Hijacked' },
      { check: null },
      { at: 'now' },
      { target: inst1 },
      { paused: true, text: 'Sneaky' },
      {},
    ]) {
      assert.equal((await call('PATCH', `/api/wakes/${ownerWake.id}`, badBody, admin)).status, 403, `manager must not PATCH ${JSON.stringify(badBody)} on owner wake`);
    }
    // Non-owner manager CAN pause-only ({ paused: true })
    assert.equal((await call('PATCH', `/api/wakes/${ownerWake.id}`, { paused: true }, admin)).status, 200);
    assert.equal(readWakes().pending[ownerWake.id].paused, true);
    // Non-owner manager CANNOT resume ({ paused: false })
    assert.equal((await call('PATCH', `/api/wakes/${ownerWake.id}`, { paused: false }, admin)).status, 403);
    // Collaborator cannot even pause
    assert.equal((await call('PATCH', `/api/wakes/${ownerWake.id}`, { paused: true }, collab)).status, 403);
    // Series owner CAN resume
    assert.equal((await call('PATCH', `/api/wakes/${ownerWake.id}`, { paused: false }, owner)).status, 200);
    // Owner CANNOT set at:'now' on a one-off wake that still has check (would become immediate + check!)
    const oneOffChecked = await (await call('PUT', `/api/wakes/${sid}`, {
      at: '2030-01-08T02:00:00.000Z',
      check: 'working/chk.py',
      text: 'One-off checked',
    })).json();
    assert.equal((await call('PATCH', `/api/wakes/${oneOffChecked.id}`, { at: 'now' }, owner)).status, 403);
    // Clearing check alongside at:'now' succeeds
    assert.equal((await call('PATCH', `/api/wakes/${oneOffChecked.id}`, { at: 'now', check: null }, owner)).status, 200);
    assert.equal(readWakes().pending[oneOffChecked.id].immediate, true);

    // Immediate wake rules on PATCH
    const immWake = await (await call('PUT', `/api/wakes/${inst1}`, { at: 'now', text: 'Run immediately' })).json();
    assert.equal(immWake.immediate, true);
    // Owner cannot attach check to an immediate wake without moving `at`
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { check: 'working/c.py' }, owner)).status, 403);
    // Manager can pause immediate wake (preserves immediate:true), cannot resume or rewrite
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { paused: true }, admin)).status, 200);
    assert.equal(readWakes().pending[immWake.id].immediate, true);
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { paused: false }, admin)).status, 403);
    // Owner pure resume on one-off immediate wake preserves immediate:true
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { paused: false }, owner)).status, 200);
    assert.equal(readWakes().pending[immWake.id].immediate, true);
    // Owner changing `at` to a past ISO timestamp (not 'now') clears `immediate`
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { at: '2026-01-01T00:00:00.000Z' }, owner)).status, 200);
    assert.equal(readWakes().pending[immWake.id].immediate, undefined);
    // Owner setting `at: 'now'` recomputes `immediate: true`, and rejects `at: 'now'` + `check`
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { at: 'now', check: 'working/c.py' }, owner)).status, 403);
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { at: 'now' }, owner)).status, 200);
    assert.equal(readWakes().pending[immWake.id].immediate, true);
    // Changing recurrence clears immediate
    assert.equal((await call('PATCH', `/api/wakes/${immWake.id}`, { days: ['mon', 'fri'] }, owner)).status, 200);
    assert.equal(readWakes().pending[immWake.id].immediate, undefined);

    // Request wake (request: true) created by collaborator
    const reqWake = await (await call('PUT', `/api/wakes/${sid}`, { at: '2030-01-07T02:00:00.000Z', text: 'Collab req' }, collab)).json();
    assert.equal(reqWake.request, true);
    // Neither owner nor admin may edit or resume collaborator's request wake — pauseOnly only!
    for (const actor of [owner, admin]) {
      assert.equal((await call('PATCH', `/api/wakes/${reqWake.id}`, { text: 'Edited' }, actor)).status, 403);
      assert.equal((await call('PATCH', `/api/wakes/${reqWake.id}`, { paused: true }, actor)).status, 200);
      assert.equal((await call('PATCH', `/api/wakes/${reqWake.id}`, { paused: false }, actor)).status, 403);
    }
    // Requester CAN edit & resume their own request wake, and `at: 'now'` never grants immediate or clears request
    const reqEdit = await call('PATCH', `/api/wakes/${reqWake.id}`, { paused: false, at: 'now', text: 'Updated req' }, collab);
    assert.equal(reqEdit.status, 200, await reqEdit.clone().text());
    const reqUpdated = await reqEdit.json();
    assert.equal(reqUpdated.request, true);
    assert.equal(reqUpdated.immediate, undefined);
    assert.equal(reqUpdated.text, 'Updated req');
    assert.equal((await call('PATCH', `/api/wakes/${reqWake.id}`, { check: 'working/c.py' }, collab)).status, 403);

    // --- Finding 4: PATCH rejects converting closed-instance rollover wake to one-off ---
    const rollWake = await (await call('PUT', `/api/wakes/${inst1}`, {
      days: ['mon', 'tue', 'wed', 'thu', 'fri'], times: ['10:00'], tz: 'UTC', text: 'Rollover',
    })).json();
    assert.equal((await call('POST', `/api/instances/${inst1}/close`, { quiet: true })).status, 200);
    assert.equal(readWakes().pending[rollWake.id].rollover, true);
    const badOneOff = await call('PATCH', `/api/wakes/${rollWake.id}`, { days: null });
    assert.equal(badOneOff.status, 409);
    assert.match(await badOneOff.text(), /target the series or an open instance, or keep it recurring to roll over/);
    // Keeping recurrence works
    assert.equal((await call('PATCH', `/api/wakes/${rollWake.id}`, { text: 'Still rolling' })).status, 200);
    assert.equal(readWakes().pending[rollWake.id].rollover, true);
    // Retargeting to open inst2 while removing recurrence works
    assert.equal((await call('PATCH', `/api/wakes/${rollWake.id}`, { days: null, target: inst2 })).status, 200);
    assert.equal(readWakes().pending[rollWake.id].target, inst2);
    assert.equal(readWakes().pending[rollWake.id].rollover, undefined);

    // --- Finding 5 (part 1): Owner PATCH editing/retargeting agent-created wake clears inst & sourceRun ---
    {
      const w = readWakes();
      w.pending.agentW1 = {
        target: inst2,
        at: '2030-02-01T02:00:00.000Z',
        from: 'Ops/AuditSeries/2026-12',
        inst: inst2,
        sourceRun: 3,
        request: false,
        text: 'Agent scheduled',
      };
      writeWakes(w);
    }
    // pauseOnly by owner keeps inst/sourceRun untouched
    assert.equal((await call('PATCH', '/api/wakes/agentW1', { paused: true }, owner)).status, 200);
    assert.equal(readWakes().pending.agentW1.inst, inst2);
    assert.equal(readWakes().pending.agentW1.sourceRun, 3);
    // Non-pauseOnly edit/retarget by owner clears inst & sourceRun and stamps from = owner
    const takeRes = await call('PATCH', '/api/wakes/agentW1', { paused: false, target: sid, text: 'Owner adopted' }, owner);
    assert.equal(takeRes.status, 200, await takeRes.clone().text());
    const taken = await takeRes.json();
    assert.equal(taken.from, owner);
    assert.equal(taken.inst, undefined);
    assert.equal(taken.sourceRun, undefined);
    assert.equal(readWakes().pending.agentW1.inst, undefined);
    assert.equal(readWakes().pending.agentW1.sourceRun, undefined);

    // --- Finding 6: Promotion atomicity on PUT & PATCH, plus recheckRequest(req) ---
    const { id: taskPutId, instance: taskPutInst } = await (await call('POST', '/api/series', { workspace: 'ws', single: true, logins: [], autonomous: true })).json();
    // Fill 20 wakes on taskPutId via wakes.json so setWake fails with 409 MAX_WAKES
    {
      const w = readWakes();
      for (let i = 0; i < 20; i++) {
        w.pending[`fill_put_${i}`] = { target: taskPutId, at: `2031-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, from: owner, request: false };
      }
      writeWakes(w);
    }
    const failPutPromote = await call('PUT', `/api/wakes/${taskPutId}`, { at: '2032-01-01T00:00:00.000Z', promote: true });
    assert.equal(failPutPromote.status, 409);
    assert.equal(JSON.parse(readFileSync(join(dataRoot, '.rf', 'tree.json'), 'utf8')).tree.series[taskPutId].single, true, 'failed PUT must NOT promote task');

    // Also test PATCH promotion atomicity when target already has 20 wakes
    const instWake = await (await call('PUT', `/api/wakes/${taskPutInst}`, { at: '2032-01-02T00:00:00.000Z' })).json();
    const failPatchPromote = await call('PATCH', `/api/wakes/${instWake.id}`, { target: taskPutId, promote: true });
    assert.equal(failPatchPromote.status, 409);
    assert.equal(JSON.parse(readFileSync(join(dataRoot, '.rf', 'tree.json'), 'utf8')).tree.series[taskPutId].single, true, 'failed PATCH must NOT promote task');

    // Also test PUT with at:'now' + check + promote:true (rejected inside setWake with 403 -> must NOT promote)
    const { id: taskCheckId } = await (await call('POST', '/api/series', { workspace: 'ws', single: true, logins: [], autonomous: true })).json();
    const failCheckPromote = await call('PUT', `/api/wakes/${taskCheckId}`, { at: 'now', check: 'working/c.py', promote: true });
    assert.equal(failCheckPromote.status, 403);
    assert.equal(JSON.parse(readFileSync(join(dataRoot, '.rf', 'tree.json'), 'utf8')).tree.series[taskCheckId].single, true, 'failed setWake check must NOT promote task');

    // Delayed request on PATCH/DELETE /api/wakes after token revocation must return 401 and mutate nothing (recheckRequest)
    const { token: ownerTok } = await (await call('POST', '/tokens', { name: 'revoke-test', days: 1 }, owner)).json();
    const tokId = (await (await call('GET', '/tokens', undefined, owner)).json()).at(-1).id;
    const delayedReq = httpRequest(`${base}/api/wakes/${ownerWake.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${ownerTok}`, 'content-type': 'application/json' },
      agent: false,
    });
    const delayedStatus = new Promise<number>((ok, fail) => {
      delayedReq.on('error', fail);
      delayedReq.on('response', async res => { for await (const _ of res) {} ok(res.statusCode!); });
    });
    const delayedPayload = JSON.stringify({ text: 'Must not land' });
    delayedReq.write(delayedPayload.slice(0, 2));
    await new Promise(ok => setTimeout(ok, 80));
    assert.equal((await call('DELETE', `/tokens/${tokId}`, undefined, owner)).status, 200);
    delayedReq.end(delayedPayload.slice(2));
    assert.equal(await delayedStatus, 401, 'revoked token mid-body rejected by recheckRequest');
    assert.equal(readWakes().pending[ownerWake.id].text, 'Owner schedule');

    // --- Finding 10: PATCH steps dated weekly labels on days/tz/unpause and re-validates explicit label ---
    // Legacy labelled weekly wake (same-day convention: Mon 2026-01-05)
    {
      const w = readWakes();
      w.pending.legSame = {
        target: sid,
        at: '2026-01-05T08:00:00.000Z',
        from: owner,
        request: false,
        days: ['mon', 'wed', 'fri'],
        tz: 'UTC',
        label: 'BB 2026-01-05',
      };
      // Legacy labelled weekly wake (prev-fire-day convention: Fri 2026-01-02 for Mon 2026-01-05, paused)
      w.pending.legPrev = {
        target: sid,
        at: '2026-01-05T08:00:00.000Z',
        from: owner,
        request: false,
        days: ['mon', 'wed', 'fri'],
        tz: 'UTC',
        label: 'BB 2026-01-02',
        paused: true,
      };
      writeWakes(w);
    }
    // Editing days steps same-day label to match new `at`
    const legDaysRes = await call('PATCH', '/api/wakes/legSame', { days: ['tue', 'thu'] }, owner);
    assert.equal(legDaysRes.status, 200, await legDaysRes.clone().text());
    const legDays = await legDaysRes.json();
    assert.equal(legDays.label, `BB ${legDays.at.slice(0, 10)}`, 'same-day weekly label stepped to match new days occurrence');

    // Editing tz steps same-day label to match new `at` in target tz
    const legTzRes = await call('PATCH', '/api/wakes/legSame', { tz: 'Asia/Hong_Kong' }, owner);
    assert.equal(legTzRes.status, 200, await legTzRes.clone().text());
    const legTz = await legTzRes.json();
    const expectedHktYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(legTz.at));
    assert.equal(legTz.label, `BB ${expectedHktYmd}`, 'same-day weekly label stepped on tz change');

    // Unpausing + editing days simultaneously steps previous-fire-day label from existing.at to final nextAt
    const legResumeRes = await call('PATCH', '/api/wakes/legPrev', { paused: false, days: ['tue', 'thu'] }, owner);
    assert.equal(legResumeRes.status, 200, await legResumeRes.clone().text());
    const legResume = await legResumeRes.json();
    assert.notEqual(legResume.label, 'BB 2026-01-02', 'previous-fire-day label stepped on { paused: false, days }');
    // Verify the resulting (days, at, label, tz) passes weekly() validation!
    const { weekly } = await import('../src/waker.ts');
    assert.doesNotThrow(() => weekly(legResume.days, new Date(legResume.at), legResume.label, legResume.tz));

    // Explicit invalid label on non-times weekly wake is rejected with 400 (with or without days)
    assert.equal((await call('PATCH', '/api/wakes/legSame', { label: 'BB 2099-01-01' }, owner)).status, 400);
    assert.equal((await call('PATCH', '/api/wakes/legSame', { label: 'BB 2099-01-01', days: ['mon', 'fri'] }, owner)).status, 400);

    // --- Finding 12 (HTTP endpoints): self-URL alias & wildcard guard on POST/PATCH /websites, POST /websites/:slug/hosts, PUT /host-packs/:name ---
    const fwdHeader = { 'x-forwarded-host': 'edge.proxy.test, rf-alias.example.com:443' };
    // Create a clean catalog website first
    const addOk = await call('POST', '/websites', { name: 'portal', url: 'https://portal.example.org/' }, admin);
    assert.equal(addOk.status, 200, await addOk.clone().text());
    // POST /websites rejects alias host in hosts / readOnlyHosts / wildcard
    assert.equal((await call('POST', '/websites', { name: 'bad-1', url: 'https://app.example.org/', hosts: ['rf-alias.example.com'] }, admin, fwdHeader)).status, 400);
    assert.equal((await call('POST', '/websites', { name: 'bad-2', url: 'https://app.example.org/', readOnlyHosts: ['*.example.com'] }, admin, fwdHeader)).status, 400);
    // PATCH /websites/:slug rejects alias host or covering wildcard in hosts / readOnlyHosts
    assert.equal((await call('PATCH', '/websites/portal', { hosts: ['rf-alias.example.com'] }, admin, fwdHeader)).status, 400);
    assert.equal((await call('PATCH', '/websites/portal', { readOnlyHosts: ['*.example.com'] }, admin, fwdHeader)).status, 400);
    // POST /websites/:slug/hosts rejects alias host or covering wildcard
    assert.equal((await call('POST', '/websites/portal/hosts', { host: 'rf-alias.example.com' }, admin, fwdHeader)).status, 400);
    assert.equal((await call('POST', '/websites/portal/hosts', { host: '*.example.com' }, admin, fwdHeader)).status, 400);
    // PUT /host-packs/:name rejects alias host or covering wildcard
    assert.equal((await call('PUT', '/host-packs/bad-pack', { hosts: ['rf-alias.example.com'] }, admin, fwdHeader)).status, 400);
    assert.equal((await call('PUT', '/host-packs/bad-pack', { hosts: ['*.example.com'] }, admin, fwdHeader)).status, 400);

    // --- Finding 14: PUT /api/wakes 400 error usage text mentions monthly, times, tz, next, PATCH ---
    for (const badWake of [{ days: 'mon-fri' }, { at: 'not-a-valid-date' }]) {
      const r = await call('PUT', `/api/wakes/${sid}`, badWake, owner);
      assert.equal(r.status, 400);
      const msg = await r.text();
      for (const word of ['monthly', 'times', 'tz', 'next', 'PATCH']) {
        assert.ok(msg.includes(word), `PUT 400 usage text must mention "${word}", got: ${msg}`);
      }
    }
  } finally {
    proc?.kill('SIGTERM');
    if (proc && proc.exitCode === null) await once(proc, 'exit');
    httpEntra.close();
    rmSync(apiTmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Finding 6 (Entra JWT group intersection on PATCH wake-check)
// ---------------------------------------------------------------------------
test('Finding 6: PATCH /api/wakes/:id intersects owner groups with Entra Bearer JWT groups for wake-check', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-audit-jwt-'));
  mkdirSync(join(root, '.rf'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  let issuer = '';
  const oidcServer = createHttpServer((req, res) => {
    const u = new URL(req.url!, issuer);
    if (u.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, jwks_uri: `${issuer}/jwks` }));
    }
    if (u.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ keys: [jwk] }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => oidcServer.listen(0, '127.0.0.1', ok));
  issuer = `http://127.0.0.1:${(oidcServer.address() as { port: number }).port}`;

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const carol = 'carol@demo.test';
  const nowIso = new Date().toISOString();
  writeFixtureTree(root, {
    workspaces: { w1: { name: 'Team', owners: [], members: [carol] } },
    series: { s_wc: { name: 'Checked', workspace: 'w1' } },
  });
  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify({
    [carol]: { role: 'user', name: 'Carol', oid: 't1/oid-carol', groups: ['g-wc'], epoch: 1 },
  }));
  writeFileSync(join(root, '.rf', 'capabilities.json'), JSON.stringify({ 'wake-check': ['g-wc'] }));
  mkdirSync(join(root, 'series', 's_wc'), { recursive: true });
  writeFileSync(join(root, 'series', 's_wc', 'series.json'), JSON.stringify({
    version: 1, owner: carol, epoch: 1, since: nowIso,
    consent: { by: carol, at: nowIso, workspace: 'w1', logins: [], autonomous: true },
  }));
  writeFileSync(join(root, 'series', 's_wc', 'messages.jsonl'), '');
  writeFileSync(join(root, '.rf', 'wakes.json'), JSON.stringify({
    version: 2,
    pending: { w1: { target: 's_wc', at: '2030-01-07T02:00:00.000Z', from: carol, request: false } },
    fired: {},
    requests: {},
  }));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RF_OIDC_ISSUER: issuer, RF_OIDC_CLIENT_ID: 'rf-test-app', RF_OIDC_CLIENT_SECRET: 'shh',
    RF_PUBLIC_URL: base, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '600000',
    RF_SCRATCH: join(root, 'scratch'),
  };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  let proc: ChildProcess | undefined;
  try {
    proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr!.on('data', d => { errBuf += d; });
    await new Promise<void>((resolve, reject) => {
      proc!.stdout!.on('data', d => String(d).includes('rollforward on') && resolve());
      proc!.once('exit', code => reject(new Error(`server exited ${code}: ${errBuf}`)));
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const jwtNoGroup = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'k1' },
      { iss: issuer, aud: 'api://rf-test-app', exp: nowSec + 3600, iat: nowSec, scp: 'access_as_user', preferred_username: carol, tid: 't1', oid: 'oid-carol' },
      privateKey,
    );
    const jwtWithGroup = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'k1' },
      { iss: issuer, aud: 'api://rf-test-app', exp: nowSec + 3600, iat: nowSec, scp: 'access_as_user', preferred_username: carol, tid: 't1', oid: 'oid-carol', groups: ['g-wc'] },
      privateKey,
    );
    const rDenied = await fetch(`${base}/api/wakes/w1`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${jwtNoGroup}`, 'content-type': 'application/json' },
      body: JSON.stringify({ check: 'working/chk.py' }),
    });
    assert.equal(rDenied.status, 403, 'JWT omitting g-wc must NOT add wake-check via PATCH');

    const rAllowed = await fetch(`${base}/api/wakes/w1`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${jwtWithGroup}`, 'content-type': 'application/json' },
      body: JSON.stringify({ check: 'working/chk.py' }),
    });
    assert.equal(rAllowed.status, 200, 'JWT including g-wc succeeds on PATCH wake-check');
  } finally {
    proc?.kill('SIGTERM');
    if (proc && proc.exitCode === null) await once(proc, 'exit');
    oidcServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. In-process server tests for Finding 2 (run PATCH isolation & provenance),
//    Finding 6 (disabled-owner null-guard), and Finding 7 (remove awaits waitForMount)
// ---------------------------------------------------------------------------
test('Findings 2, 6 (disabled-owner null-guard), 7 (remove awaits waitForMount): run PATCH authz/provenance and sibling deletion mount barrier', { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-audit-inproc-'));
  try {
    const out = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
      import { request as httpRequest } from 'node:http';
      import { createServer } from 'node:net';
      import { join } from 'node:path';
      import { mock } from 'node:test';
      import { idp } from './test/idp.ts';
      import { checkAuthorityFormat } from './src/authority-format.ts';
      import { saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, seriesDir } from './src/store.ts';
      import { saveSeriesSettings, seriesSettings } from './src/series.ts';

      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      checkAuthorityFormat(root);
      const probe = createServer();
      await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
      const port = probe.address().port, base = 'http://127.0.0.1:' + port;
      await new Promise(ok => probe.close(ok));
      const entra = await idp();
      Object.assign(process.env, entra.env(base), { RF_ADMINS: alice, RF_MIN_FREE_GB: '0', RF_SCRATCH: join(root, 'scratch'), OPENROUTER_API_KEY: 'k', RF_WAKE_TICK_MS: '600000' });
      delete process.env.RF_BROWSER_URL; delete process.env.RF_TUNNEL_URL;

      const mountEntered = Promise.withResolvers();
      const releaseMount = Promise.withResolvers();
      const releaseTurn = Promise.withResolvers();
      const runner = await import('./src/runner.ts');
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async () => {
            mountEntered.resolve();
            await releaseMount.promise;
            return {
              turn: async () => ({ settled: releaseTurn.promise.then(() => ({ aborted: false })) }),
              steer: async () => {},
              interrupt: async () => {},
              stop: async () => {},
            };
          },
        },
      });
      const entraMod = await import('./src/entra.ts');
      mock.module('./src/entra.ts', { namedExports: { ...entraMod, confirm: async () => {} } });

      process.argv = [process.execPath, 'src/server.ts', root, String(port)];
      const ready = Promise.withResolvers();
      mock.method(console, 'log', line => { if (String(line).includes('rollforward on')) ready.resolve(); });
      await import('./src/server.ts');
      await ready.promise;

      const { upsertUser } = await import('./src/auth.ts');
      const { active, byToken, isMounting, kick, remove, view, wakes } = await import('./src/waker.ts');
      const { authority } = await import('./src/logins.ts');
      const { listenRun, unlistenRun } = await import('./src/sandbox.ts');

      saveTree({
        workspaces: { w: { name: 'Ops', owners: [alice], members: [] } },
        series: {
          sRun: { name: 'RunSeries', workspace: 'w' },
          sMnt: { name: 'MountSeries', workspace: 'w' },
        },
      });
      upsertUser(alice, { name: 'Alice', role: 'admin' });
      writeJson('capabilities.json', { publish: [], create: [], keepalive: [], 'wake-check': [alice] });
      for (const sid of ['sRun', 'sMnt']) {
        mkdirSync(join(root, 'series', sid), { recursive: true });
        ownSeries(sid, alice, [], true);
      }

      // ---- Finding 2: Run PATCH isolation, retargeting, authority & provenance ----
      const instA = createInstance('sRun', 'Inst-A', alice);
      const instB = createInstance('sRun', 'Inst-B', alice);
      const lease = authority(instA);
      const tok = 'run-tok-audit-1';
      const runObj = {
        inst: instA, n: 5, runner: lease.owner, authority: lease, token: tok,
        workspace: lease.workspace, view: view(instA), done: false,
        sent: 0, noted: 0, seen: 0, delivered: 0, texts: new Map(), cost: 0, estimated: false,
        hosts: new Map(), links: new Map(), process: '',
      };
      active.set(instA.id, runObj);
      byToken.set(tok, runObj);
      const sock = join(root, 'run.sock');
      listenRun(sock, tok);

      const agentCall = (method, path, body) => new Promise((ok, fail) => {
        const req = httpRequest({
          socketPath: sock, method, path,
          headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
        }, res => {
          let data = '';
          res.on('data', c => { data += c; });
          res.on('end', () => ok({ status: res.statusCode, text: data, json: () => JSON.parse(data) }));
        });
        req.on('error', fail);
        if (body !== undefined) req.write(JSON.stringify(body));
        req.end();
      });

      // Seed 3 wakes: human-authored, sibling-authored, own-authored (with forged immediate:true & old from/sourceRun)
      writeJson('wakes.json', {
        version: 2,
        pending: {
          wHuman: { target: instA.id, at: '2030-01-01T00:00:00.000Z', from: alice, request: false },
          wSibling: { target: 'sRun', at: '2030-01-01T00:00:00.000Z', from: 'Ops/RunSeries/Inst-B', inst: instB.id, sourceRun: 1, request: false },
          wOwn: { target: instA.id, at: '2026-01-01T00:00:00.000Z', from: 'Ops/RunSeries/OldName', inst: instA.id, sourceRun: 1, immediate: true, request: false },
        },
        fired: {},
        requests: {},
      });

      // 1. Run cannot PATCH human-authored wake (403)
      assert.equal((await agentCall('PATCH', '/api/wakes/wHuman', { text: 'hijack' })).status, 403);
      // 2. Run cannot PATCH sibling-authored wake (403)
      assert.equal((await agentCall('PATCH', '/api/wakes/wSibling', { text: 'hijack' })).status, 403);
      // 3. Run cannot retarget its own wake to sibling instB (403)
      assert.equal((await agentCall('PATCH', '/api/wakes/wOwn', { target: instB.id })).status, 403);

      // 4. Run CAN PATCH its own wake (including retargeting to series sRun and at:'now'):
      //    must stamp fresh from/inst/sourceRun and NEVER preserve or set immediate!
      const okOwn = await agentCall('PATCH', '/api/wakes/wOwn', { target: 'sRun', at: 'now', text: 'Run updated' });
      assert.equal(okOwn.status, 200, okOwn.text);
      const updatedOwn = okOwn.json();
      assert.equal(updatedOwn.target, 'sRun');
      assert.equal(updatedOwn.from, 'Ops/RunSeries/Inst-A');
      assert.equal(updatedOwn.inst, instA.id);
      assert.equal(updatedOwn.sourceRun, 5);
      assert.equal(updatedOwn.immediate, undefined, 'run PATCH must never preserve or set immediate');

      // 5. Run can retarget back to its own instance instA
      assert.equal((await agentCall('PATCH', '/api/wakes/wOwn', { target: instA.id })).status, 200);

      // 6. Stale authority (!sameAuthority via epoch mismatch) blocks run PATCH with 403
      runObj.authority = { ...lease, epoch: lease.epoch - 1 };
      assert.equal((await agentCall('PATCH', '/api/wakes/wOwn', { text: 'stale' })).status, 403, 'stale epoch must reject run PATCH');
      // Non-autonomous authority blocks run PATCH with 403
      runObj.authority = { ...lease, autonomous: false };
      assert.equal((await agentCall('PATCH', '/api/wakes/wOwn', { text: 'no-auto' })).status, 403, 'non-autonomous run must reject run PATCH');
      runObj.authority = lease;

      // ---- Finding 6: Disabled owner null-guard in PATCH wake-check (must return 403, never 500 TypeError) ----
      active.delete(instA.id); // keep token live in byToken to exercise server PATCH check directly before cut
      upsertUser(alice, { disabled: true });
      const disRes = await agentCall('PATCH', '/api/wakes/wOwn', { check: 'working/c.py' });
      assert.equal(disRes.status, 403, 'disabled owner must return 403 (not 500 null deref)');
      upsertUser(alice, { disabled: false });

      unlistenRun(tok);
      byToken.delete(tok);

      // ---- Finding 7: remove() awaits waitForMount(inst.seriesId) before inst.clear() ----
      // Disabling alice cleared series consent; re-grant autonomous consent on sMnt before kicking.
      ownSeries('sMnt', alice, [], true);
      const mntRunner = createInstance('sMnt', 'Runner', alice);
      const mntSibling = createInstance('sMnt', 'Sibling', alice);
      const siblingDir = mntSibling.dir;
      assert.equal(existsSync(siblingDir), true);
      mntRunner.append(alice, 'comment', { thread: 'c2', text: 'start mounting' });
      kick(mntRunner);

      await mountEntered.promise;
      assert.equal(isMounting('sMnt'), true);

      let removeDone = false;
      const removePromise = remove(mntSibling, alice, () => ({})).then(r => { removeDone = true; return r; });
      await new Promise(ok => setTimeout(ok, 120));
      assert.equal(removeDone, false, 'remove() waits for waitForMount(seriesId) before clearing sibling');
      assert.equal(existsSync(siblingDir), true, 'sibling directory stays intact during pre-spawn mount setup');

      releaseMount.resolve();
      await removePromise;
      assert.equal(removeDone, true);
      assert.equal(mntSibling.hole, true);
      assert.equal(existsSync(siblingDir), false, 'sibling directory is cleared once mount finishes');

      releaseTurn.resolve();
      entra.close();
      process.exit(0);
    `], { cwd: app, encoding: 'utf8', timeout: 25_000 });
    assert.equal(typeof out, 'string');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
