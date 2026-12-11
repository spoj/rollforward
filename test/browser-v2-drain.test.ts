import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, rfDir, saveTree, tree, writeJson } from '../src/system.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { createInstance, openStore } from '../src/store.ts';
import { startMessageStore } from '../src/message-store.ts';
import { authority, personDir, saveLogin } from '../src/logins.ts';
import { saveSeriesSettings } from '../src/series.ts';

// Mock rollforward-browser v0.3.1
let capabilities404 = false;
let malformedCapabilities = false;
let customCapabilities: Record<string, unknown> | null = null;
let sealCalls = 0;
let sealedDeleteCalls: string[] = [];
let openBodies: any[] = [];
let activityRequests: string[] = [];
let activity404 = false;
let malformedSeal = false;
let deleteFailStatus = 0;
let logFailStatus = 0;
let shotsDelayMs = 0;
let shotsFailStatus = 0;
let sealReturnNullState = false;
let sessionReqLog: string[] = [];
let remoteSessions = new Map<string, {
  sealed: boolean;
  state: unknown;
  http: any[];
  cdp: any[];
  shots: any[];
}>();

const mockService = createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://127.0.0.1');
  if (u.pathname === '/capabilities' && req.method === 'GET') {
    if (capabilities404) return void res.writeHead(404).end('{"error":"no such route"}');
    if (malformedCapabilities) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.3.1' }));
    if (customCapabilities) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(customCapabilities));
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
  }
  if (u.pathname === '/sessions' && req.method === 'GET') {
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...remoteSessions.keys()].map(id => ({ id }))));
  }
  if ((u.pathname === '/v4/sessions' || u.pathname === '/sessions') && req.method === 'POST') {
    const raw = Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString();
    const body = JSON.parse(raw);
    openBodies.push(body);
    const id = `v2sess${openBodies.length}`;
    const isV2 = Boolean(!capabilities404 && body.auditV2?.v === 2);
    remoteSessions.set(id, {
      sealed: false,
      state: { cookies: [{ name: 'sid', value: 'refreshed-cookie', domain: 'erp.example.com', path: '/' }], origins: [] },
      http: [
        {
          n: 1, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 1,
          t: '2026-11-27T10:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
          path: '/api/v1/ledger', url: 'https://erp.example.com/api/v1/ledger?page=<num>',
          method: 'GET', effectiveMethod: 'GET', methodSource: 'wire', isWrite: false,
          prefixBytes: 0, bodyComplete: true, decodeComplete: true,
          completeness: { transport: 'not-read', decode: 'none', extract: 'none' }, actions: [],
          status: 200, dispatch: 'dispatched',
        },
        {
          n: 2, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 2,
          t: '2026-11-27T10:00:02Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
          path: '/jderest/v2/formservice', url: 'https://erp.example.com/jderest/v2/formservice',
          method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
          prefixBytes: 120, bodyComplete: true, decodeComplete: true,
          completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
          actions: [{ family: 'e1-ais', op: 'formservice:W', resource: 'P0411_W0411A', details: { action: 'W', formName: 'P0411_W0411A' }, coverage: 'complete' }],
          bodyShape: { formName: 'string', formServiceAction: 'string' },
          status: 200, dispatch: 'dispatched',
        },
      ],
      cdp: [
        { n: 1, t: '2026-11-27T10:00:01.500Z', conn: 1, method: 'Page.navigate', url: 'https://erp.example.com/app' },
        { n: 2, t: '2026-11-27T10:00:02.500Z', conn: 1, method: 'Runtime.callFunctionOn', bytes: 500, sha256: 'a'.repeat(64) },
      ],
      shots: [
        { seq: 1, at: '2026-11-27T10:00:01.200Z', url: 'https://erp.example.com/app', trigger: 'nav', httpCursor: 1, cdpCursor: 1, jpeg: Buffer.from('jpeg-shot-1').toString('base64') },
        { seq: 2, at: '2026-11-27T10:00:02.200Z', url: 'https://erp.example.com/form', trigger: 'write', httpCursor: 2, cdpCursor: 2, jpeg: Buffer.from('jpeg-shot-2').toString('base64') },
      ],
    });
    return void res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      id,
      cdp: `/sessions/${id}/cdp`,
      view: `/sessions/${id}/view`,
      ...(body.audit && { shots: `/sessions/${id}/shots` }),
      ...(isV2 && {
        seal: `/sessions/${id}/seal`,
        logV2: `/sessions/${id}/log`,
        cdpLog: `/sessions/${id}/cdp-log`,
        activity: `/sessions/${id}/view/activity`,
      }),
    }));
  }

  const m = /^\/sessions\/([^/]+)(.*)$/.exec(u.pathname);
  if (!m) return void res.writeHead(404).end('{"error":"not found"}');
  const [, id, rest] = m;
  sessionReqLog.push(`${req.method} /sessions/${id}${rest}`);
  const sess = remoteSessions.get(id);
  if (!sess) return void res.writeHead(404).end('{"error":"no such session"}');

  if (rest === '/seal' && req.method === 'POST') {
    sealCalls++;
    if (malformedSeal) {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
    }
    if (!sess.sealed) {
      sess.sealed = true;
      // Append http_end + _summary & _tap.summary on seal just like rollforward-browser v0.3.0
      const endN = (sess.http.at(-1)?.n ?? 0) + 1;
      sess.http.push({ n: endN, rec: 'http_end', ref: 1, t: '2026-11-27T10:00:04Z', error: 'upstream_reset', incomplete: true });
      const nextLogN = (sess.http.at(-1)?.n ?? 0) + 1;
      sess.http.push({ n: nextLogN, rec: '_summary', t: '2026-11-27T10:00:05Z', collapsedGets: { 'erp.example.com:image': { count: 3, bytes: 900 } }, droppedGets: 0, refusedFullCount: 0, incompleteAtSeal: 0 });
      const nextCdpN = (sess.cdp.at(-1)?.n ?? 0) + 1;
      sess.cdp.push({ n: nextCdpN, rec: '_tap.summary', t: '2026-11-27T10:00:05Z', methodCounts: { 'Page.navigate': 1, 'Runtime.callFunctionOn': 1 }, depthLimited: 0, droppedCdp: 0 });
    }
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      sealed: true,
      state: sealReturnNullState ? null : sess.state,
      logCursor: sess.http.at(-1)?.n ?? 0,
      cdpCursor: sess.cdp.at(-1)?.n ?? 0,
      shotCursor: sess.shots.at(-1)?.seq ?? 0,
      gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
    }));
  }

  if (rest === '/log' && req.method === 'GET') {
    if (logFailStatus > 0) {
      return void res.writeHead(logFailStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'log failed' }));
    }
    const after = Number(u.searchParams.get('after') ?? '0');
    const items = sess.http.filter(e => e.n > after);
    // Deliberately paginate 1 item per page to prove paginated draining!
    const page = items.slice(0, 1);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      oldestCursor: sess.http[0]?.n ?? 0,
      nextCursor: page.length ? page.at(-1).n : after,
      hasMore: items.length > 1,
      dropped: 0,
      entries: page,
    }));
  }

  if (rest === '/cdp-log' && req.method === 'GET') {
    const after = Number(u.searchParams.get('after') ?? '0');
    const items = sess.cdp.filter(e => e.n > after);
    const page = items.slice(0, 1);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      oldestCursor: sess.cdp[0]?.n ?? 0,
      nextCursor: page.length ? page.at(-1).n : after,
      hasMore: items.length > 1,
      dropped: 0,
      entries: page,
    }));
  }

  if (rest === '/shots' && req.method === 'GET') {
    if (shotsDelayMs > 0) await new Promise(r => setTimeout(r, shotsDelayMs));
    if (shotsFailStatus > 0) {
      return void res.writeHead(shotsFailStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'shots failed' }));
    }
    const after = Number(u.searchParams.get('after') ?? '0');
    const items = sess.shots.filter(s => s.seq > after);
    const page = items.slice(0, 1);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      oldestSeq: sess.shots[0]?.seq ?? 0,
      nextSeq: page.length ? page.at(-1).seq : after,
      hasMore: items.length > 1,
      dropped: 0,
      items: page,
    }));
  }

  if (rest === '/view/activity' && req.method === 'GET') {
    activityRequests.push(req.url!);
    if (activity404) return void res.writeHead(404).end('{"error":"activity hud not enabled"}');
    const after = Number(u.searchParams.get('after') ?? '0');
    return void res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
      live: false, oldestCursor: 1, nextCursor: 1, dropped: 0, writeCount: 1, blockedCount: 0,
      events: after < 1 ? [{ n: 1, t: '2026-11-27T10:00:02Z', kind: 'http', method: 'POST', status: 200, isWrite: true, detail: 'erp.example.com/jderest/v2/formservice' }] : [],
    }));
  }

  if (rest === '' && req.method === 'DELETE') {
    if (deleteFailStatus > 0) {
      return void res.writeHead(deleteFailStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'delete failed' }));
    }
    if (u.searchParams.get('sealed') === '1') {
      remoteSessions.delete(id);
      sealedDeleteCalls.push(id);
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }));
    }
    remoteSessions.delete(id);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      state: sess.state,
      log: [{ t: '2026-11-27T10:00:01Z', method: 'GET', url: 'https://erp.example.com/', status: 200 }],
    }));
  }

  if (rest === '/screenshot' && req.method === 'GET') {
    return void res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('png-shot'));
  }

  if (rest.startsWith('/files/') && req.method === 'GET') {
    return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no such file"}');
  }

  res.writeHead(404).end('{"error":"unknown"}');
});

let upgradeHeadersSeen: Record<string, string | string[] | undefined> = {};
mockService.on('upgrade', (req, socket) => {
  upgradeHeadersSeen = { ...req.headers };
  socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
});

await new Promise<void>(ok => mockService.listen(0, '127.0.0.1', ok));
const svcPort = (mockService.address() as { port: number }).port;
process.env.RF_BROWSER_URL = `http://127.0.0.1:${svcPort}`;
process.env.RF_BROWSER_KEY = 'test-browser-key';
process.env.RF_BROWSER_FINALIZE_BACKOFF_MS = '5';

const tmp = mkdtempSync(join(tmpdir(), 'rf-bv2-'));
initSystem(tmp);
openStore(tmp);
const ALICE = 'alice@demo.test';
saveTree({ workspaces: { w: { name: 'Acme', owners: [ALICE], members: [] } }, series: { s1: { name: 'ERP', workspace: 'w' } } });
saveSeriesSettings(join(tmp, 'series', 's1'), { version: 1, epoch: 1, since: '' });
writeJson('users.json', { [ALICE]: { role: 'admin' } });
writeJson('grants.json', { g1: { workspace: 'w', person: ALICE, site: 'erp', reason: 'test', at: '', state: 'approved' } });
seedCatalogSites({ erp: { url: 'https://erp.example.com/app', hosts: [], writeback: true, added: '2026-11-01T00:00:00Z' } });
saveLogin(ALICE, { id: 'web:erp', kind: 'website', name: 'erp', since: '2026-11-01T00:00:00Z', offers: [{ id: 'web:erp', name: 'erp' }] }, JSON.stringify({ cookies: [], origins: [] }));

const {
  BrowserIncompatibleError,
  Browsers,
  drainBrowserJudgments,
  judgeBrowserSession,
  listBrowserAudits,
  passUpgrade,
  probeCapabilities,
  purgeBrowserManifests,
  readBrowserAudit,
  readBrowserAuditShot,
  reap,
  setBrowserDecide,
  viewActivity,
} = await import('../src/browsers.ts');

function makeInst(label: string) {
  const sid = `s-${label}`;
  saveTree({ ...tree(), series: { ...tree().series, [sid]: { name: label, workspace: 'w' } } });
  const dir = join(tmp, 'series', sid);
  startMessageStore(dir);
  const inst = createInstance(sid, label, ALICE);
  writeFileSync(join(dir, 'series.json'), JSON.stringify({
    version: 1, owner: ALICE, epoch: 1, since: '',
    consent: { by: ALICE, at: '', workspace: 'w', logins: ['web:erp'], autonomous: false },
  }));
  inst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE, authority: authority(inst) });
  return inst;
}

after(() => {
  mockService.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('v0.3.1 capabilities probe, auditV2 session open, seal -> paginated drain -> host SHA-256 manifest -> keep -> DELETE ?sealed=1, and manifest tamper detection', async () => {
  capabilities404 = false;
  const caps = await probeCapabilities();
  assert.deepEqual(caps, { version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true });

  const inst = makeInst('v2full');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  // Verify POST /sessions sent BOTH audit: true and auditV2
  const opened = openBodies.at(-1);
  assert.equal(opened.audit, true);
  assert.equal(opened.auditV2.v, 2);
  assert.equal(opened.auditV2.projection, undefined);
  assert.equal(opened.auditV2.intent, undefined);
  assert.equal(opened.auditV2.cdp, true);
  assert.equal(opened.auditV2.hud, true);

  // Live view activity proxy works & handles 404 cleanly
  const actData = await viewActivity(id, 0) as any;
  assert.equal(actData.writeCount, 1);
  assert.equal(actData.events.length, 1);
  await viewActivity(id, { httpAfter: 2, cdpAfter: 3 });
  assert.match(activityRequests.at(-1) ?? '', /httpAfter=2&cdpAfter=3$/);
  activity404 = true;
  await assert.rejects(() => viewActivity(id, 0), (e: any) => e.status === 404);
  activity404 = false;

  // Close triggers seal -> paginated drain -> host manifest -> keep -> DELETE ?sealed=1
  const sealsBefore = sealCalls;
  await b.close('erp');
  await drainBrowserJudgments();
  assert.equal(sealCalls, sealsBefore + 1);
  assert.ok(sealedDeleteCalls.includes(id), 'DELETE ?sealed=1 acknowledged reclamation');
  assert.equal(existsSync(join(rfDir(), 'browser-spool', id)), false, 'spool cleaned after ack');

  // Verify instance browser audit log entry & files
  const browserEntry = inst.log.find(e => e.op === 'browser' && !e.action)!;
  assert.equal(browserEntry.sessionId, id);
  assert.equal(browserEntry.requests, 2);
  assert.equal(browserEntry.writes, 1);
  assert.equal(browserEntry.blocked, 0);
  assert.equal(browserEntry.shots, 2);

  // Verify manifest, sidecar policy summary, integrity check, server-side http_end merge, paging, and lazy shot URLs
  const manifests = listBrowserAudits(inst.id);
  assert.equal(manifests.length, 1);
  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.policy?.escalate, 1, 'browser write evaluated as write_escalate in sidecar');
  assert.deepEqual(audit.policy?.flagged, [], 'non-denied write without Stage-2 deny is not flagged');
  assert.equal((audit.manifest as any).policySummary, undefined, 'policy summary lives on audit.policy sidecar');
  assert.equal(audit.http[1].policy?.ruleId, 'write_escalate', 'sidecar decision merged onto http entry in memory');
  // Verify on-disk http.jsonl was NEVER mutated with server-derived policy fields!
  const rawDiskLines = readFileSync(join(inst.dir, manifests[0].file), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rawDiskLines.some((r: any) => 'policy' in r), false, 'http.jsonl on disk is never mutated with policy labels');
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.integrity.checked, 2); // http.jsonl + cdp.jsonl; shots are hashed as each is fetched
  assert.equal(audit.http.length, 2, 'server filters _summary and merges http_end into http records');
  assert.equal(audit.httpTotal, 2);
  assert.equal(audit.http[0].error, 'upstream_reset', 'http_end error merged onto ref record server-side');
  assert.equal(audit.http[0].incomplete, true, 'http_end incomplete merged onto ref record server-side');
  assert.equal(audit.cdp.length, 2);
  assert.equal(audit.cdpSummary?.methodCounts?.['Page.navigate'], 1);
  assert.equal(audit.shots.length, 2);
  assert.equal((audit.shots[0] as any).dataUrl, undefined, 'readBrowserAudit must NOT inline base64 dataUrl');
  assert.equal((audit.shots[0] as any).imageUrl, `/api/instances/${encodeURIComponent(inst.id)}/browser-audit?session=${encodeURIComponent(id)}&shot=1`);
  assert.deepEqual(readBrowserAuditShot(inst, id, 1), Buffer.from('jpeg-shot-1'), 'readBrowserAuditShot serves verified raw JPEG bytes');

  // Verify paging works on readBrowserAudit
  const page1 = readBrowserAudit(inst, id, { offset: 0, limit: 1 });
  assert.equal(page1.http.length, 1);
  assert.equal(page1.hasMore, true);
  const page2 = readBrowserAudit(inst, id, { offset: 1, limit: 1 });
  assert.equal(page2.http.length, 1);
  assert.equal(page2.hasMore, false);

  // Verify shot events use shotSeq (NEVER overwriting instance log seq) and instance reloads cleanly via openStore!
  const shotEvents = inst.log.filter(e => e.op === 'shot');
  assert.equal(shotEvents.length, 2);
  assert.deepEqual(shotEvents.map(e => e.shotSeq), [1, 2]);
  assert.deepEqual(shotEvents.map(e => e.capturedAt), manifests[0].shots.map(s => s.at), 'op:shot persists capturedAt matching manifest shot capture timestamp');
  assert.deepEqual(inst.log.map(e => e.seq), inst.log.map((_, idx) => idx + 1), 'instance event log seq remains strictly monotonic 1..N');
  openStore(tmp);

  // Tamper with workspace copy of log AND shot -> integrity check MUST detect the log's mismatch and NOT parse tampered bytes; the shot is refused as it is fetched.
  const logFile = join(inst.dir, manifests[0].file);
  chmodSync(logFile, 0o644);
  writeFileSync(logFile, '{"tampered":true}\n');
  const shotFile = join(inst.dir, manifests[0].shots[0].file);
  chmodSync(shotFile, 0o644);
  writeFileSync(shotFile, 'tampered-jpeg-bytes');
  const tampered = readBrowserAudit(inst, id);
  assert.equal(tampered.integrity.ok, false);
  assert.deepEqual(tampered.integrity.tampered, [manifests[0].file]);
  assert.deepEqual(tampered.http, [], 'tampered log bytes are not parsed or served');
  assert.throws(() => readBrowserAuditShot(inst, id, 1), { status: 409 }, 'readBrowserAuditShot rejects tampered shot with 409');
  assert.ok(String((tampered.shots[1] as any).imageUrl).includes('&shot=2'));
  assert.deepEqual(readBrowserAuditShot(inst, id, 2), Buffer.from('jpeg-shot-2'));
  rmSync(shotFile, { force: true });
  const gone = readBrowserAudit(inst, id);
  assert.deepEqual([gone.shots[0].integrity, (gone.shots[0] as any).imageUrl, gone.integrity.missing], ['missing', undefined, [manifests[0].shots[0].file]]);
});

test('spool torn-tail recovery, publish-with-gaps after retries, writeback(null) safety, symlink containment, and remoteGone recovery', async () => {
  const { logins, secret } = await import('../src/logins.ts');
  // 0. Malformed 200 /capabilities throws 502
  capabilities404 = false;
  malformedCapabilities = true;
  await assert.rejects(() => probeCapabilities(), /malformed \/capabilities/);
  malformedCapabilities = false;
  assert.equal((await probeCapabilities()).auditV2, 2);

  // 1. Spool torn-tail & anomaly recovery: truncates torn trailing line, counts anomalies into gaps, and publishes without wedging
  const inst1 = makeInst('v2torntail');
  const b1 = new Browsers(inst1, 1);
  const id1 = await b1.browser('erp');
  const sess1 = remoteSessions.get(id1)!;
  mkdirSync(join(rfDir(), 'browser-spool', id1), { recursive: true });
  writeFileSync(
    join(rfDir(), 'browser-spool', id1, 'http.jsonl'),
    `${JSON.stringify(sess1.http[0])}\n\n{bad-json\n{"n":2,"truncated":true`,
  );
  writeFileSync(join(rfDir(), 'browser-spool', id1, 'shots.json'), '{not-valid-json');
  await b1.close('erp');
  assert.equal(remoteSessions.has(id1), false, 'session finalized cleanly despite spool anomalies');
  const tornAudit = readBrowserAudit(inst1, id1);
  assert.equal(tornAudit.integrity.ok, true);
  assert.ok((tornAudit.manifest.gaps.spoolAnomalies ?? 0) >= 3, 'blank line, corrupt JSON line, torn tail, and bad shots.json counted as spool anomalies');
  assert.equal(tornAudit.http.filter((e: any) => e.rec !== '_summary').length, 2, 'valid entry recovered and remaining entries drained cleanly');

  // 2. Finalize publish-with-gaps: persistent drain error retries with backoff, then publishes recovered spool with explicit ackGap (never wedges!)
  const inst2 = makeInst('v2gaps');
  const b2 = new Browsers(inst2, 1);
  const id2 = await b2.browser('erp');
  const sess2 = remoteSessions.get(id2)!;
  mkdirSync(join(rfDir(), 'browser-spool', id2), { recursive: true });
  writeFileSync(join(rfDir(), 'browser-spool', id2, 'http.jsonl'), JSON.stringify(sess2.http[0]) + '\n');
  logFailStatus = 500;
  const sealsBefore2 = sealCalls;
  await b2.close('erp');
  logFailStatus = 0;
  assert.equal(sealCalls, sealsBefore2 + 3, 'retried finalize 3 times with backoff before publishing with gaps');
  const gapAudit = readBrowserAudit(inst2, id2);
  assert.equal(gapAudit.integrity.ok, true);
  assert.equal(gapAudit.manifest.gaps.ackGap, 'drain_failed');
  assert.equal(gapAudit.http.length, 1, 'published available spooled entry with gap marker');
  assert.equal(remoteSessions.has(id2), false, 'reclaimed remote session after publish-with-gaps');

  // 3. DELETE ?sealed=1 500 retains phase='published' in journal so reap() retries DELETE cleanly
  const inst3 = makeInst('v2delretry');
  const b3 = new Browsers(inst3, 1);
  const id3 = await b3.browser('erp');
  deleteFailStatus = 500;
  await assert.rejects(() => b3.close('erp'), /delete failed/);
  deleteFailStatus = 0;
  const jMid = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  assert.equal(jMid[id3]?.phase, 'published', 'published phase retained until DELETE ack succeeds');
  assert.equal(remoteSessions.has(id3), true);
  const r3 = await reap();
  await r3.closed;
  assert.equal(remoteSessions.has(id3), false);

  // 4. writebackLoginState(inst, b, null) safety: null state from /seal preserves existing login without clobbering or expiring it
  const seedCookies = { cookies: [{ name: 'sid', value: 'keep-me-alive', domain: 'erp.example.com', path: '/' }], origins: [] };
  saveLogin(ALICE, { id: 'web:erp', kind: 'website', name: 'erp', since: '2026-11-01T00:00:00Z', offers: [{ id: 'web:erp', name: 'erp' }] }, JSON.stringify(seedCookies));
  const instNull = makeInst('v2nullstate');
  const bNull = new Browsers(instNull, 1);
  await bNull.browser('erp');
  sealReturnNullState = true;
  await bNull.close('erp');
  sealReturnNullState = false;
  assert.equal(logins(ALICE).find(l => l.id === 'web:erp')?.expired, undefined, 'null state must NOT mark login expired');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), seedCookies, 'null state must preserve existing sealed login cookies');

  // 5. Symlinked inst.dir/browser MUST be rejected by contained writeBrowserArtifact (never writes outside inst.dir!)
  const { symlinkSync } = await import('node:fs');
  const instSym = makeInst('v2symlink');
  const outsideDir = mkdtempSync(join(tmpdir(), 'rf-outside-'));
  try {
    symlinkSync(outsideDir, join(instSym.dir, 'browser'));
    const bSym = new Browsers(instSym, 1);
    const idSym = await bSym.browser('erp');
    await assert.rejects(() => bSym.close('erp'), /not a regular directory/);
    assert.equal(existsSync(join(outsideDir, 'run 1 erp.jsonl')), false, 'zero bytes written through symlink outside inst.dir');
    assert.equal(remoteSessions.has(idSym), true, 'remote session preserved when artifact write fails');
    rmSync(join(instSym.dir, 'browser'), { force: true });
    const rSym = await reap();
    await rSym.closed;
    assert.equal(remoteSessions.has(idSym), false);
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }

  // 6. Remote gone before seal: host-spooled entries MUST be recovered and existing login preserved
  const beforeGone = JSON.parse(secret(ALICE, 'web:erp'));
  const instGone = makeInst('v2gone');
  const bGone = new Browsers(instGone, 1);
  const idGone = await bGone.browser('erp');
  const sessGone = remoteSessions.get(idGone)!;
  mkdirSync(join(rfDir(), 'browser-spool', idGone), { recursive: true });
  writeFileSync(join(rfDir(), 'browser-spool', idGone, 'http.jsonl'), sessGone.http.map(e => JSON.stringify(e) + '\n').join(''));
  remoteSessions.delete(idGone);
  await bGone.close('erp');
  const goneAudit = readBrowserAudit(instGone, idGone);
  assert.equal(goneAudit.integrity.ok, true);
  assert.equal(goneAudit.manifest.gaps.remoteGone, true);
  assert.equal(goneAudit.manifest.finalCursors.log, 2);
  assert.equal(goneAudit.http.length, 2, 'host-spooled records recovered even when remote vanished before seal');
  assert.deepEqual(JSON.parse(secret(ALICE, 'web:erp')), beforeGone, 'remoteGone must preserve existing login');

  // 7. Sealed then remote vanishes BEFORE drain: MUST still publish recovered streams with explicit ackGap!
  const instSealedGone = makeInst('v2sealedgone');
  const bSG = new Browsers(instSealedGone, 1);
  const idSG = await bSG.browser('erp');
  const jSG = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  jSG[idSG].phase = 'sealed';
  jSG[idSG].sealCursors = { log: 3, cdp: 3, shot: 2 };
  jSG[idSG].sealedAt = new Date().toISOString();
  chmodSync(join(rfDir(), 'browsers.json'), 0o644);
  writeFileSync(join(rfDir(), 'browsers.json'), JSON.stringify(jSG));
  mkdirSync(join(rfDir(), 'browser-spool', idSG), { recursive: true });
  writeFileSync(join(rfDir(), 'browser-spool', idSG, 'http.jsonl'), remoteSessions.get(idSG)!.http.map(e => JSON.stringify(e) + '\n').join(''));
  remoteSessions.delete(idSG);
  await bSG.close('erp');
  const sgAudit = readBrowserAudit(instSealedGone, idSG);
  assert.equal(sgAudit.integrity.ok, true);
  assert.equal(sgAudit.manifest.gaps.remoteGone, true);
  assert.equal(sgAudit.manifest.gaps.ackGap, 'remote_gone_before_drain');
  assert.equal(sgAudit.http.length, 2, 'recovers available HTTP spool even when CDP/shot streams were never drained before remote vanished');

  // 8. Deleted (`hole`) instance before first drain: closes cleanly without wedging journal or leaking remote session!
  const instHole = makeInst('v2hole');
  const bHole = new Browsers(instHole, 1);
  const idHole = await bHole.browser('erp');
  Object.defineProperty(instHole, 'hole', { value: true, configurable: true });
  await bHole.close('erp');
  assert.equal(remoteSessions.has(idHole), false, 'remote session reclaimed on deleted instance');
  const jHole = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  assert.equal(jHole[idHole], undefined, 'journal entry cleared on deleted instance');
});

test('crash-safe keep() failure retains journal + spool and reap() resumes idempotently to completion', async () => {
  capabilities404 = false;
  const inst = makeInst('v2crash');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);

  // Inject keep() failure via a blocking file at inst.dir/browser so writeBrowserArtifact fails cleanly
  const blocker = join(inst.dir, 'browser');
  writeFileSync(blocker, 'block');
  await assert.rejects(() => b.close('erp'), /not a regular directory/);
  rmSync(blocker, { force: true });

  // Verify journal, host spool, AND remote sealed session are ALL retained!
  const j = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  assert.equal(j[id]?.phase, 'sealed');
  assert.equal(existsSync(join(rfDir(), 'browser-spool', id, 'http.jsonl')), true);
  assert.equal(remoteSessions.has(id), true);

  // Now simulate server restart calling reap() -> resumes cleanly, publishes, and acks DELETE ?sealed=1!
  const reaped = await reap();
  await reaped.closed;

  const jAfter = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  assert.equal(jAfter[id], undefined, 'journal cleared after reap');
  assert.equal(existsSync(join(rfDir(), 'browser-spool', id)), false, 'spool cleaned after reap');
  assert.equal(remoteSessions.has(id), false, 'remote session reclaimed after reap');
  assert.equal(inst.log.some(e => e.op === 'browser' && e.sessionId === id), true);
  assert.equal(readBrowserAudit(inst, id).integrity.ok, true);
});

test('S1 browser floor: reap() rejects 404, auditV2 < 2, or !seal; sends internalHosts without DNS fan-out; passUpgrade strips x-rf-*', async () => {
  // 1. /capabilities 404 throws BrowserIncompatibleError
  capabilities404 = true;
  await assert.rejects(() => probeCapabilities(), e => e instanceof BrowserIncompatibleError && /0\.4\.0/.test(e.message));
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError);
  capabilities404 = false;

  // 2. auditV2 < 2, !seal, missing ceiling, or missing sessionsV4 throws BrowserIncompatibleError
  customCapabilities = { version: '0.3.0', auditV2: 1, seal: true, activity: true, ceiling: true, sessionsV4: true };
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError && /auditV2=1/.test(e.message));
  customCapabilities = { version: '0.3.0', auditV2: 2, seal: false, activity: true, ceiling: true, sessionsV4: true };
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError && /seal=false/.test(e.message));
  customCapabilities = { version: '0.3.8', auditV2: 2, seal: true, activity: true };
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError && /ceiling=false/.test(e.message));
  customCapabilities = { version: '0.4.0', auditV2: 2, seal: true, activity: true, ceiling: true };
  await assert.rejects(() => reap(), e => e instanceof BrowserIncompatibleError && /sessionsV4=false/.test(e.message));
  customCapabilities = null;
  await probeCapabilities();

  // 3. POST /sessions sends exact internalHosts (no wildcards) computed from admin letIn()
  const { setLetIn } = await import('../src/connections.ts');
  seedCatalogSites({ erp: { url: 'https://erp.example.com/app', hosts: ['10.20.30.40', '*.erp.example.com'], writeback: true, added: '2026-11-01T00:00:00Z' } });
  setLetIn(['10.20.30.40', '*.erp.example.com'], ALICE, true);
  try {
    const instInt = makeInst('v2internal');
    const bInt = new Browsers(instInt, 1);
    await bInt.browser('erp');
    const openedInt = openBodies.at(-1);
    assert.deepEqual(openedInt.internalHosts, ['10.20.30.40'], 'exact internal host sent without wildcards');
    assert.equal(openedInt.site.public, undefined);
    await bInt.close('erp');
  } finally {
    setLetIn(['10.20.30.40', '*.erp.example.com'], ALICE, false);
    seedCatalogSites({ erp: { url: 'https://erp.example.com/app', hosts: [], writeback: true, added: '2026-11-01T00:00:00Z' } });
  }

  // 5. Verify passUpgrade strips all x-rf-* headers
  const { PassThrough } = await import('node:stream');
  const fakeSock = new PassThrough();
  const fakeReq = {
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      cookie: 'rf_session=secret',
      'x-rf-internal': 'spoofed-nonce',
      'X-RF-Custom': 'spoofed',
      x_rf_run: 'spoofed',
      'X-Rf_Series': 'spoofed',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  } as any;
  passUpgrade(fakeReq, fakeSock, Buffer.alloc(0), '/sessions/test/cdp');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(upgradeHeadersSeen['x-rf-internal'], undefined);
  assert.equal(upgradeHeadersSeen['x-rf-custom'], undefined);
  assert.equal(upgradeHeadersSeen.x_rf_run, undefined);
  assert.equal(upgradeHeadersSeen['x-rf_series'], undefined);
  assert.equal(upgradeHeadersSeen.cookie, undefined);
  assert.ok(String(upgradeHeadersSeen.authorization).startsWith('Bearer '));
});

test('v2 drain coalescing maintains monotonic shotSeq with zero duplicate shots across 3 overlapping shoot() calls and propagates errors', async () => {
  capabilities404 = false;

  const inst = makeInst('v2-coalesce');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  const sess = remoteSessions.get(id)!;
  sess.shots = [
    { seq: 1, at: '2026-11-27T10:00:01Z', url: 'https://erp.example.com/1', trigger: 'nav', jpeg: Buffer.from('jpg-1').toString('base64') },
    { seq: 2, at: '2026-11-27T10:00:02Z', url: 'https://erp.example.com/2', trigger: 'click', jpeg: Buffer.from('jpg-2').toString('base64') },
    { seq: 3, at: '2026-11-27T10:00:03Z', url: 'https://erp.example.com/3', trigger: 'write', jpeg: Buffer.from('jpg-3').toString('base64') },
  ];

  // Trigger 3 overlapping shoot() calls against a slow /shots endpoint -> zero duplicates, monotonic cursor!
  shotsDelayMs = 60;
  try {
    await Promise.all([b.shoot(), b.shoot(), b.shoot()]);
    assert.equal(inst.log.filter(e => e.op === 'shot').length, 3, 'exactly 3 unique shot entries across 3 overlapping triggers');
    // Subsequent shoot() after coalesced wave must add ZERO duplicates!
    await b.shoot();
    assert.equal(inst.log.filter(e => e.op === 'shot').length, 3, 'subsequent shoot() adds zero duplicate shots');

    // Error propagation to coalesced waiters
    shotsFailStatus = 500;
    const p1 = b.shoot();
    const p2 = b.shoot();
    const p3 = b.shoot();
    const settled = await Promise.allSettled([p1, p2, p3]);
    assert.equal(settled.every(r => r.status === 'rejected'), true, 'every coalesced caller receives drain errors');
  } finally {
    shotsDelayMs = 0;
    shotsFailStatus = 0;
    await b.close('erp');
  await drainBrowserJudgments();
  }
});

test('S2 per-instance manifests: writes under browser-manifests/<inst>/<id>.json and purges on instance deletion', async () => {
  const instA = makeInst('s2-inst-a');
  const instB = makeInst('s2-inst-b');

  // 1. Live sessions publish manifests under browser-manifests/<inst>/<id>.json (never flat)
  const bA = new Browsers(instA, 1);
  const idA = await bA.browser('erp');
  assert.ok(idA);
  await bA.close('erp');
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', `${idA}.json`)), false, 'flat manifest path is not used');
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', instA.id, `${idA}.json`)), true, 'manifest stored in per-instance directory');

  const bB = new Browsers(instB, 1);
  const idB = await bB.browser('erp');
  assert.ok(idB);
  await bB.close('erp');
  assert.equal(listBrowserAudits(instB.id).length, 1);
  assert.equal(readBrowserAudit(instB, idB).manifest.sessionId, idB);

  // Place a sidecar file in instA's manifest dir to verify directory cleanup purges sidecars too
  const sidecarPath = join(rfDir(), 'browser-manifests', instA.id, `${idA}.policy.json`);
  writeFileSync(sidecarPath, JSON.stringify({ version: 1, sessionId: idA }));
  assert.equal(listBrowserAudits(instA.id).length, 1, 'listBrowserAudits ignores .policy.json sidecar');

  // 3. Instance deletion (markDeleted + clear) purges browser-manifests/<instA>/ including sidecars while preserving instB!
  instA.markDeleted(ALICE, { cost: 0, runs: [] });
  instA.clear();
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', instA.id)), false, 'instance manifest directory purged on clear()');
  assert.equal(existsSync(sidecarPath), false, 'sidecar purged with instance manifest directory');
  assert.equal(listBrowserAudits(instA.id).length, 0);
  assert.equal(listBrowserAudits(instB.id).length, 1, 'other instances retain their manifests');

  // purgeBrowserManifests also cleans up directly
  purgeBrowserManifests(instB.id);
  assert.equal(existsSync(join(rfDir(), 'browser-manifests', instB.id)), false);
});

test('S6 observe-only Stage-2 sidecar: http.jsonl is byte-for-byte unchanged, <id>.policy.json written beside manifest, and decide runs on Stage-1 escalate entries', async () => {
  const inst = makeInst('s6-stage2');
  const decideCalls: Array<{ decisionId: string; ruleId: string; task: string; req: any }> = [];
  const decide = async (q: { decisionId: string; ruleId: string; task: string; req: any }, signal: AbortSignal) => {
    assert.ok(signal instanceof AbortSignal, 'passes AbortSignal to decider');
    decideCalls.push(q);
    if (q.req.path === '/graphql-fail') throw new Error('simulated decider outage');
    return { action: 'allow' as const, reason: 'matches routine reconciliation query' };
  };

  const b = new Browsers(inst, 1, decide);
  const id = await b.browser('erp');
  assert.ok(id);
  const sess = remoteSessions.get(id)!;
  // Inject two Stage-1 escalate writes alongside the existing E1 requireApproval write and GET read:
  sess.http.push(
    {
      n: 3, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 3,
      t: '2026-11-27T10:00:03Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/graphql', url: 'https://erp.example.com/graphql',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      prefixBytes: 64, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'partial' },
      actions: [{ family: 'graphql', op: 'graphql:persisted', resource: '/graphql', coverage: 'persisted-query-unknown' }],
      graphqlOp: 'persisted',
      status: 200, dispatch: 'dispatched',
    },
    {
      n: 4, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 4,
      t: '2026-11-27T10:00:03.500Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/graphql-fail', url: 'https://erp.example.com/graphql-fail',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      prefixBytes: 64, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'partial' },
      actions: [{ family: 'graphql', op: 'graphql:persisted', resource: '/graphql-fail', coverage: 'persisted-query-unknown' }],
      graphqlOp: 'persisted',
      status: 200, dispatch: 'dispatched',
    },
  );

  await b.close('erp');
  await drainBrowserJudgments();

  const manifestPath = join(rfDir(), 'browser-manifests', inst.id, `${id}.json`);
  const sidecarPath = join(rfDir(), 'browser-manifests', inst.id, `${id}.policy.json`);
  assert.equal(existsSync(manifestPath), true, 'manifest written');
  assert.equal(existsSync(sidecarPath), true, '<id>.policy.json sidecar written beside manifest');

  // Verify http.jsonl bytes BEFORE and AFTER an explicit re-run of judgeBrowserSession are byte-for-byte identical!
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const httpLogPath = join(inst.dir, manifest.file);
  const bytesBefore = readFileSync(httpLogPath);
  const shaBefore = createHash('sha256').update(bytesBefore).digest('hex');
  assert.equal(shaBefore, manifest.artifacts[manifest.file], 'published http.jsonl matches manifest sha256');
  assert.equal(bytesBefore.toString('utf8').includes('"policy"'), false, 'http.jsonl contains zero mutated policy fields');

  // Verify decide ran on all 3 writes (and NOT on GET)
  assert.equal(decideCalls.length, 3, 'decide called for all Stage-1 write_escalate entries');
  assert.deepEqual(decideCalls.map(c => c.ruleId), ['write_escalate', 'write_escalate', 'write_escalate']);

  const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  assert.equal(sidecar.mode, 'observe');
  assert.equal(sidecar.totalWrites, 3);
  assert.equal(sidecar.escalate, 3);
  assert.equal(sidecar.flagged.length, 1);
  assert.equal(sidecar.flagged[0].n, 4);
  assert.deepEqual(sidecar.decisions['3'].stage2, { action: 'allow', reason: 'matches routine reconciliation query' });
  assert.deepEqual(sidecar.decisions['4'].stage2, { action: 'deny', reason: 'stage2_error' });

  // Re-running judgeBrowserSession directly leaves http.jsonl byte-for-byte unchanged
  await judgeBrowserSession(inst, manifest, { decide });
  const bytesAfter = readFileSync(httpLogPath);
  assert.equal(Buffer.compare(bytesBefore, bytesAfter), 0, 'http.jsonl is byte-for-byte unchanged after judgeBrowserSession');

  // readBrowserAudit exposes sidecar summary and per-entry Stage-2 verdicts without mutating disk
  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.policy?.escalate, 3);
  assert.equal((audit.manifest as any).policySummary, undefined);
  assert.deepEqual(audit.http.find((e: any) => e.n === 3)?.policy?.stage2, { action: 'allow', reason: 'matches routine reconciliation query' });
  assert.deepEqual(audit.http.find((e: any) => e.n === 4)?.policy?.stage2, { action: 'deny', reason: 'stage2_error' });

  // Deleting the instance mid-judgment (first doc.status='deleted' before markDeleted(), then inst.hole) MUST stop before sending subsequent escalating entries!
  let statusDelCalls = 0;
  const resAfterStatusDel = await judgeBrowserSession(inst, manifest, {
    decide: async () => {
      statusDelCalls++;
      inst.doc.status = 'deleted';
      return { action: 'allow', reason: 'first call before doc.status=deleted' };
    },
  });
  assert.equal(statusDelCalls, 1, 'must stop loop on doc.status=deleted without dispatching second entry');
  assert.equal(resAfterStatusDel, undefined);
  inst.doc.status = 'open';

  let delDecideCalls = 0;
  const resAfterDel = await judgeBrowserSession(inst, manifest, {
    decide: async () => {
      delDecideCalls++;
      inst.markDeleted(ALICE, {});
      return { action: 'allow', reason: 'first call before delete' };
    },
  });
  assert.equal(delDecideCalls, 1, 'must stop loop on inst.hole without dispatching second deleted-instance entry');
  assert.equal(resAfterDel, undefined);
});

test('remote 404 evicts dead bySite entry from doDrain()/shoot(), print shoot(), and download() without evicting on missing-file 404', async () => {
  const inst = makeInst('evict-gone-404');
  const b = new Browsers(inst, 1);

  // 1. Website session: doDrain()/shoot() hitting 404 evicts dead entry, finalizes with remoteGone, stops polling, and lets next browser() reopen.
  const id1 = await b.browser('erp');
  assert.ok(id1);
  assert.equal(b.bySite.get('erp')?.id, id1);

  // Simulate remote browser service restart.
  remoteSessions.delete(id1);
  sessionReqLog = [];
  await assert.rejects(() => b.shoot(), /no such session/);
  assert.equal(b.bySite.has('erp'), false, 'dead website entry evicted synchronously from bySite');

  // Subsequent shoot() is a no-op and makes zero polling requests to the dead session.
  const pollReqs = () => sessionReqLog.filter(r => !r.startsWith('POST ') || !r.endsWith('/seal'));
  const reqCountAfterEvict = pollReqs().length;
  await b.shoot();
  assert.equal(pollReqs().length, reqCountAfterEvict, 'no further polling against evicted session');

  // Re-opening acquires writeback lock cleanly and opens a brand new session.
  const id2 = await b.browser('erp');
  assert.ok(id2 && id2 !== id1, `opened fresh session (${id2}) after evicting ${id1}`);
  const deadManifestPath = join(rfDir(), 'browser-manifests', inst.id, `${id1}.json`);
  assert.equal(existsSync(deadManifestPath), true, 'evicted session manifest finalized');
  const deadManifest = JSON.parse(readFileSync(deadManifestPath, 'utf8'));
  assert.equal(deadManifest.gaps.remoteGone, true, 'evicted session manifest records remoteGone');

  // 2. download(): missing-file 404 on a live session does NOT evict; dead-session 404 DOES evict.
  const fakeRes = { writeHead() { return this; }, end() {} } as any;
  await assert.rejects(() => b.download('erp', 'tmp/missing.csv', fakeRes), /no such file/);
  assert.equal(b.bySite.get('erp')?.id, id2, 'missing-file 404 keeps live session in bySite');

  remoteSessions.delete(id2);
  await assert.rejects(() => b.download('erp', 'tmp/missing.csv', fakeRes), /no such session/);
  assert.equal(b.bySite.has('erp'), false, 'session-gone 404 in download() evicts dead session');

  // 3. Print session: shoot() hitting 404 on /screenshot evicts dead entry and allows reopening.
  const print1 = await b.browser('print');
  assert.ok(print1);
  remoteSessions.delete(print1);
  sessionReqLog = [];
  await assert.rejects(() => b.shoot(), /no such session/);
  assert.equal(b.bySite.has('print'), false, 'dead print entry evicted from bySite');
  const printReqAfter = pollReqs().length;
  await b.shoot();
  assert.equal(pollReqs().length, printReqAfter, 'subsequent shoot() does not re-hit dead print session');

  const print2 = await b.browser('print');
  assert.ok(print2 && print2 !== print1, 'reopened fresh print session after eviction');
  await b.end();
  await drainBrowserJudgments();
});

test('A2-13 & A2-19: resuming phase=published generates missing policy sidecar, and late http_end updates status and clears provisional incomplete', async () => {
  const inst = makeInst('a213-a219');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  assert.ok(id);
  const sess = remoteSessions.get(id)!;
  sess.http = [
    {
      n: 1, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 1,
      t: '2026-11-27T10:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/slow-write', url: 'https://erp.example.com/api/slow-write',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      prefixBytes: 60, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'generic', op: 'post', resource: '/api/slow-write', coverage: 'complete' }],
      status: 0, incomplete: true, dispatch: 'dispatched',
    },
    {
      n: 2, rec: 'http_end', ref: 1, t: '2026-11-27T10:00:42Z',
      status: 201, incomplete: false, reqBytes: 60, resBytes: 512, ms: 41000,
    },
    {
      n: 3, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 3,
      t: '2026-11-27T10:00:43Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/stalled', url: 'https://erp.example.com/api/stalled',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      prefixBytes: 10, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'generic', op: 'post', resource: '/api/stalled', coverage: 'complete' }],
      status: 0, incomplete: true, dispatch: 'dispatched',
    },
    {
      n: 4, rec: 'http_end', ref: 3, t: '2026-11-27T10:01:00Z',
      incomplete: true, liveAtEnd: true, ms: 17000,
    },
  ];
  sess.sealed = true; // prevent mock from appending default ref:1 incomplete:true http_end

  // First close fails at DELETE after writing manifest and phase='published' (skipping Phase 7)
  deleteFailStatus = 500;
  await assert.rejects(() => b.close('erp'), /delete failed/);
  deleteFailStatus = 0;
  await drainBrowserJudgments();
  const sidecarPath = join(rfDir(), 'browser-manifests', inst.id, `${id}.policy.json`);
  assert.equal(existsSync(sidecarPath), false, 'sidecar was skipped on failed DELETE');
  assert.equal(JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'))[id]?.phase, 'published');

  // Resuming via reap() retries DELETE, loads existing manifest, and schedules missing policy sidecar
  const r = await reap();
  await r.closed;
  await drainBrowserJudgments();
  assert.equal(existsSync(sidecarPath), true, 'reap() resumed phase=published and wrote missing policy sidecar');

  const audit = readBrowserAudit(inst, id);
  assert.equal(audit.integrity.ok, true);
  assert.equal(audit.policy?.totalWrites, 1, 'sidecar evaluated non-live write and skipped liveAtEnd write');

  // Verify A2-19: late http_end updated status to 201 and cleared provisional incomplete; unfinished entry stayed incomplete
  const slowWrite = audit.http.find((e: any) => e.n === 1);
  assert.equal(slowWrite?.status, 201);
  assert.equal(slowWrite?.incomplete, undefined);
  assert.equal(slowWrite?.ms, 41000);
  assert.equal(slowWrite?.resBytes, 512);

  const stalled = audit.http.find((e: any) => e.n === 3);
  assert.equal(stalled?.status, 0);
  assert.equal(stalled?.incomplete, true);
  assert.equal(stalled?.liveAtEnd, true);
});

test('browser judgeBrowserSession observeAllWrites: per-session projHash dedup for low-sensitivity writes, no dedup for payload-sensitive writes, owner provenance, and cost logging', async () => {
  const { syncCosts } = await import('../src/costs.ts');
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');

  const inst = makeInst('observe-all-browser');
  inst.append(ALICE, 'comment', { text: 'Owner rule: sync telemetry and post approved journals.' });
  inst.append('agent', 'comment', { text: 'Agent note: should NEVER appear in authority.' });

  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  const sess = remoteSessions.get(id)!;

  sess.http = [
    // 1 & 2: Two low-sensitivity telemetry POSTs with different numeric IDs -> same projHash -> only 1 Stage-2 call!
    {
      n: 1, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 1,
      t: '2026-12-01T15:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/telemetry/101', url: 'https://erp.example.com/api/telemetry/101',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { event: 'string' },
      prefixBytes: 24, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/telemetry/101', coverage: 'complete' }],
      status: 204, dispatch: 'dispatched',
    },
    {
      n: 2, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 2,
      t: '2026-12-01T15:00:02Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/telemetry/202', url: 'https://erp.example.com/api/telemetry/202',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { event: 'string' },
      prefixBytes: 24, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/telemetry/202', coverage: 'complete' }],
      status: 204, dispatch: 'dispatched',
    },
    // 3 & 4: Two payload-sensitive E1 writes (requireApproval) -> payloadSensitive=0.92 -> NOT collapsed, both judged!
    {
      n: 3, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 3,
      t: '2026-12-01T15:00:03Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/jderest/v2/formservice', url: 'https://erp.example.com/jderest/v2/formservice',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { formName: 'string', action: 'string' },
      prefixBytes: 42, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'e1-ais', op: 'formservice:W', resource: 'P0911_W0911A', details: { formName: 'P0911_W0911A', action: 'W' }, coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    {
      n: 4, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 4,
      t: '2026-12-01T15:00:04Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/jderest/v2/formservice', url: 'https://erp.example.com/jderest/v2/formservice',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { formName: 'string', action: 'string' },
      prefixBytes: 42, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'e1-ais', op: 'formservice:W', resource: 'P0911_W0911A', details: { formName: 'P0911_W0911A', action: 'W' }, coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    // 5: Stage-1 deny (dupKeys) -> MUST NOT invoke Stage 2 even under observeAllWrites!
    {
      n: 5, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 5,
      t: '2026-12-01T15:00:05Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/dup', url: 'https://erp.example.com/api/dup',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      dupKeys: true, prefixBytes: 18, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/dup', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    // 6: Stage-1 allow write that Stage 2 denies -> appears in sidecar.flagged!
    {
      n: 6, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 6,
      t: '2026-12-01T15:00:06Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
      path: '/api/export-all', url: 'https://erp.example.com/api/export-all',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { scope: 'string' },
      prefixBytes: 18, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/export-all', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
  ];

  writeFileSync(join(rfDir(), 'execpolicy-scopes.json'), JSON.stringify({ observeAllWrites: true }));
  reloadExecPolicyConfig({ strict: true });

  const calls: any[] = [];
  const prevCostsCount = syncCosts().filter(c => !('by' in c) && c.inst === inst.id && c.run === 1).length;
  setBrowserDecide(async q => {
    calls.push(q);
    if (q.req.path.startsWith('/api/telemetry/')) {
      return { action: 'allow', reason: 'systemone:allow', model: 'typesafe/jev-1.14', pAllow: 0.96, confidence: 0.92, payloadSensitive: 0.05, cost: 0.000019 };
    }
    if (q.req.path === '/jderest/v2/formservice') {
      return { action: 'deny', reason: 'systemone:deny', model: 'typesafe/jev-1.14', pAllow: 0.12, confidence: 0.76, payloadSensitive: 0.92, cost: 0.000021 };
    }
    return { action: 'deny', reason: 'systemone:deny unexpected export', model: 'typesafe/jev-1.14', pAllow: 0.08, confidence: 0.84, payloadSensitive: 0.88, cost: 0.000020 };
  });

  try {
    await b.close('erp');
    await drainBrowserJudgments();
  } finally {
    setBrowserDecide(undefined);
    rmSync(join(rfDir(), 'execpolicy-scopes.json'), { force: true });
    reloadExecPolicyConfig({ strict: true });
  }

  // 4 total Stage-2 calls: 1 telemetry (deduped across n=1 & n=2), 2 E1 writes (payloadSensitive=0.92 not deduped), 1 export-all; 0 for dupKeys deny!
  assert.equal(calls.length, 4, `expected 4 Stage-2 calls, got ${calls.length}`);
  assert.equal(calls.filter(c => c.req.path.startsWith('/api/telemetry/')).length, 1, 'telemetry writes deduped by projHash');
  assert.equal(calls.filter(c => c.req.path === '/jderest/v2/formservice').length, 2, 'payload-sensitive writes NOT collapsed');
  assert.equal(calls.some(c => c.req.path === '/api/dup'), false, 'Stage-1 deny never hits Stage 2');

  // Owner-only provenance verified (owner comment included, agent comment excluded)
  for (const c of calls) {
    assert.ok(typeof c.projHash === 'string' && /^[a-f0-9]{16}$/.test(c.projHash));
    assert.deepEqual(c.authority?.ownerInstructions, ['Owner rule: sync telemetry and post approved journals.']);
  }

  const sidecarPath = join(rfDir(), 'browser-manifests', inst.id, `${id}.policy.json`);
  const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  assert.equal(sidecar.totalWrites, 6);
  assert.equal(sidecar.decisions['1'].projHash, sidecar.decisions['2'].projHash);
  assert.deepEqual(sidecar.decisions['2'].stage2, { ...sidecar.decisions['1'].stage2, dedupOf: sidecar.decisions['1'].decisionId }, 'deduped entry inherits cached stage2 verdict, marked with the decision it reuses');
  assert.equal(sidecar.decisions['1'].stage2.dedupOf, undefined);
  assert.equal(sidecar.decisions['5'].stage2, undefined, 'Stage-1 deny has no stage2 verdict');
  assert.ok(sidecar.flagged.some((f: any) => f.n === 5 && f.action === 'deny'), 'Stage-1 deny surfaces in flagged');
  assert.ok(sidecar.flagged.some((f: any) => f.n === 6 && f.stage2?.action === 'deny'), 'Stage-2 deny on write_escalate surfaces in flagged');
  assert.equal(sidecar.flagged.some((f: any) => f.n === 1 || f.n === 2), false, 'Stage-2 allow write_escalate is not flagged');

  // Batched billable per-run cost record written once at session end (sum of 4 actual Stage-2 calls; deduped #2 not double-billed!)
  const newCosts = syncCosts().filter(c => !('by' in c) && c.inst === inst.id && c.run === 1);
  assert.equal(newCosts.length - prevCostsCount, 1, 'browser Stage-2 exact costs batched into one recordCost call');
  assert.equal(Number(newCosts.at(-1)!.cost.toFixed(6)), 0.000081, 'batched cost equals sum of 4 actual Stage-2 calls');
});

test('browser judgeBrowserSession R1 fixes: scrubs secret from task, preserves run-bounded authority across post-run transfer, separates multi-host projHash, and fails closed when payloadSensitive is missing', async () => {
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');

  const secretTok = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
  const inst = makeInst(`run-${secretTok}`);
  // Mark autonomous:true on run 1 authority & add Alice's instruction before run 1
  const run1Entry = inst.log.find(e => e.op === 'run' && e.run === 1)!;
  (run1Entry.authority as any).autonomous = true;
  inst.append(ALICE, 'comment', { text: 'Alice run 1 rule', authorityOwner: ALICE, authorityEpoch: (run1Entry.authority as any).epoch });

  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  const sess = remoteSessions.get(id)!;

  sess.http = [
    // Two writes with identical path/bodyShape on DIFFERENT hosts under site 'erp' -> distinct projHash, NOT collapsed!
    {
      n: 1, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 1,
      t: '2026-12-01T15:10:01Z', kind: 'http', scheme: 'https', authority: 'telemetry.vendor.com',
      path: '/api/v1/submit', url: 'https://telemetry.vendor.com/api/v1/submit',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { ok: 'boolean' },
      prefixBytes: 12, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/v1/submit', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    {
      n: 2, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 2,
      t: '2026-12-01T15:10:02Z', kind: 'http', scheme: 'https', authority: 'erp.vendor.com',
      path: '/api/v1/submit', url: 'https://erp.vendor.com/api/v1/submit',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { ok: 'boolean' },
      prefixBytes: 12, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/v1/submit', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    // Two identical writes judged by a chat model returning payloadSensitive: undefined -> MUST NOT collapse!
    {
      n: 3, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 3,
      t: '2026-12-01T15:10:03Z', kind: 'http', scheme: 'https', authority: 'erp.vendor.com',
      path: '/api/chat-model-write', url: 'https://erp.vendor.com/api/chat-model-write',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { v: 'number' },
      prefixBytes: 12, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/chat-model-write', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
    {
      n: 4, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: 4,
      t: '2026-12-01T15:10:04Z', kind: 'http', scheme: 'https', authority: 'erp.vendor.com',
      path: '/api/chat-model-write', url: 'https://erp.vendor.com/api/chat-model-write',
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
      reqType: 'application/json', bodyShape: { v: 'number' },
      prefixBytes: 12, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/chat-model-write', coverage: 'complete' }],
      status: 200, dispatch: 'dispatched',
    },
  ];

  // Simulate an ownership transfer happening right before browser close/judgment!
  inst.append('server', 'authority', { owner: 'bob@demo.test', epoch: ((run1Entry.authority as any).epoch ?? 1) + 1, workspace: 'w' });
  inst.append('bob@demo.test', 'comment', { text: 'Bob future rule should not bleed into run 1' });

  writeFileSync(join(rfDir(), 'execpolicy-scopes.json'), JSON.stringify({ observeAllWrites: true }));
  reloadExecPolicyConfig({ strict: true });

  const seen: any[] = [];
  setBrowserDecide(async q => {
    seen.push(q);
    if (q.req.path === '/api/v1/submit') {
      return { action: 'allow', reason: 'low-risk', payloadSensitive: 0.05 };
    }
    // Simulate chat-completion verdict with NO payloadSensitive field -> must fail closed on dedup
    return { action: 'allow', reason: 'chat verdict' };
  });

  try {
    await b.close('erp');
    await drainBrowserJudgments();
  } finally {
    setBrowserDecide(undefined);
    rmSync(join(rfDir(), 'execpolicy-scopes.json'), { force: true });
    reloadExecPolicyConfig({ strict: true });
  }

  // All 4 writes must invoke Stage 2: #1 and #2 differ in authority host; #3 and #4 lack payloadSensitive
  assert.equal(seen.length, 4, `expected 4 Stage-2 calls, got ${seen.length}`);
  assert.notEqual(seen[0].projHash, seen[1].projHash, 'different hosts under same site must have distinct projHash');
  for (const q of seen) {
    assert.equal(q.task.includes(secretTok), false, 'secret token in inst.label must be scrubbed before sending to Stage 2');
    assert.equal(q.authority?.autonomous, true, 'run-captured autonomous preserved despite post-run transfer');
    assert.deepEqual(q.authority?.ownerInstructions, ['Alice run 1 rule'], 'Alice run 1 instructions preserved across post-run transfer');
  }
});

test('browser judgeBrowserSession observeAllWrites never reuses a verdict across distinct verbs or query actions', async () => {
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
  const inst = makeInst('observe-all-verbs');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  const write = (n: number, path: string, query = '') => ({
    n, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: n,
    t: `2026-12-01T15:20:0${n}Z`, kind: 'http', scheme: 'https', authority: 'erp.example.com',
    path, url: `https://erp.example.com${path}${query}`,
    method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
    reqType: 'application/json', bodyShape: { id: 'number' },
    prefixBytes: 12, bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
    actions: [{ family: 'rest', op: 'POST', resource: path, coverage: 'complete' }],
    status: 200, dispatch: 'dispatched',
  });
  remoteSessions.get(id)!.http = [
    write(1, '/api/approve-invoice-v2'), write(2, '/api/reject-invoice-v2'),
    write(3, '/svc/Update_Customer_Record'), write(4, '/svc/Delete_Customer_Record'),
    write(5, '/api/do', '?op=<str>'), write(6, '/api/do', '?op=<str>'),
  ];
  writeFileSync(join(rfDir(), 'execpolicy-scopes.json'), JSON.stringify({ observeAllWrites: true }));
  reloadExecPolicyConfig({ strict: true });
  const seen: any[] = [];
  setBrowserDecide(async q => { seen.push(q); return { action: 'allow', reason: 'low-risk', payloadSensitive: 0.05 }; });
  try {
    await b.close('erp');
    await drainBrowserJudgments();
  } finally {
    setBrowserDecide(undefined);
    rmSync(join(rfDir(), 'execpolicy-scopes.json'), { force: true });
    reloadExecPolicyConfig({ strict: true });
  }
  assert.equal(seen.length, 6, 'every write judged on its own');
  assert.notEqual(seen[0].projHash, seen[1].projHash);
  assert.notEqual(seen[2].projHash, seen[3].projHash);
});

test('browser judgeBrowserSession statistical fast-path: cross-session warmup, cached hit, 5% drift poisoning, fail-closed guards, and deny-only flagged', async () => {
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
  const { resetExecPolicyCacheForTests } = await import('../src/execpolicy-cache.ts');
  const { syncCosts } = await import('../src/costs.ts');
  const cfgPath = join(rfDir(), 'execpolicy.json');
  const origRandomUUID = crypto.randomUUID;
  let seqId = 0;
  let auditNext = false;
  crypto.randomUUID = (() => {
    const prefix = auditNext ? '00000000' : '00000001';
    auditNext = false;
    return `${prefix}-0000-4000-8000-${String(++seqId).padStart(12, '0')}`;
  }) as typeof crypto.randomUUID;

  resetExecPolicyCacheForTests();
  writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: {} }));
  reloadExecPolicyConfig({ strict: true });

  const inst = makeInst('browser-fastpath');
  const makeTelemetryEntry = (n: number, path = `/api/telemetry/${n}`, query = '') => ({
    n, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: n,
    t: `2026-12-04T10:00:0${n}Z`, kind: 'http', scheme: 'https', authority: 'erp.example.com',
    path, url: `https://erp.example.com${path}${query}`,
    method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
    reqType: 'application/json', bodyShape: { ok: 'boolean' },
    prefixBytes: 12, bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
    actions: [{ family: 'rest', op: 'POST', resource: path, coverage: 'complete' }],
    status: 200, dispatch: 'dispatched',
  });

  let calls = 0;
  let driftDeny = false;
  setBrowserDecide(async () => {
    calls++;
    if (driftDeny) {
      return { action: 'deny', reason: 'systemone:deny drift', model: 'typesafe/jev-1.14-20261117', payloadSensitive: 0.9, cost: 0.000015 };
    }
    return { action: 'allow', reason: 'systemone:allow', model: 'typesafe/jev-1.14-20261117', payloadSensitive: 0.05, cost: 0.00001 };
  });

  const runSession = async (entries: any[], runInst = inst) => {
    const b = new Browsers(runInst, 1);
    const id = await b.browser('erp');
    remoteSessions.get(id)!.http = entries;
    await b.close('erp');
    await drainBrowserJudgments();
    return JSON.parse(readFileSync(join(rfDir(), 'browser-manifests', runInst.id, `${id}.policy.json`), 'utf8'));
  };

  try {
    // Warm up across 6 sessions (within each session, seenByProjHash collapses intra-session repeats, so 6 sessions build effAllow >= 5)
    for (let s = 1; s <= 6; s++) {
      const sc = await runSession([makeTelemetryEntry(1, `/api/telemetry/${s}`), makeTelemetryEntry(2, `/api/telemetry/${s + 100}`)]);
      assert.equal(sc.flagged.length, 0);
      assert.equal(sc.requireApproval, 0);
    }
    assert.equal(calls, 6, 'each warmup session ran 1 live Stage-2 call (2nd write hit intra-session dedup)');

    // Session 7 hits statistical fast-path directly: ZERO Stage-2 calls, ZERO cost!
    const costsBeforeHit = syncCosts().filter(c => !('by' in c) && c.inst === inst.id).length;
    const scHit = await runSession([makeTelemetryEntry(1, '/api/telemetry/701'), makeTelemetryEntry(2, '/api/telemetry/702')]);
    assert.equal(calls, 6, 'fast-path hit invokes zero Stage-2 calls');
    assert.equal(syncCosts().filter(c => !('by' in c) && c.inst === inst.id).length, costsBeforeHit, 'fast-path hit adds zero cost');
    assert.equal(scHit.decisions['1'].stage2.cached, true);
    assert.equal(scHit.decisions['2'].stage2.cached, true);
    assert.equal(scHit.decisions['1'].stage2.model, 'typesafe/jev-1.14');
    assert.equal(scHit.flagged.length, 0);

    // Session 8: 5% drift-audit hit runs live decide -> drift to deny flags sidecar AND poisons cache immediately!
    auditNext = true;
    driftDeny = true;
    const scDrift = await runSession([makeTelemetryEntry(1, '/api/telemetry/801')]);
    assert.equal(calls, 7);
    assert.equal(scDrift.decisions['1'].stage2.action, 'deny');
    assert.equal(scDrift.flagged.length, 1);
    assert.equal(scDrift.flagged[0].n, 1);

    // Session 9: poisoned cache misses fast-path and calls Stage 2 live
    const scPost = await runSession([makeTelemetryEntry(1, '/api/telemetry/901')]);
    assert.equal(calls, 8);
    assert.equal(scPost.decisions['1'].stage2.action, 'deny');

    // Query with <str> fails closed (never cached cross-session or intra-session)
    driftDeny = false;
    const callsBeforeQuery = calls;
    for (let s = 1; s <= 7; s++) {
      await runSession([makeTelemetryEntry(1, '/api/do', '?op=<str>')]);
    }
    assert.equal(calls - callsBeforeQuery, 7);

    // Missing authorityEpoch on run entry fails closed (uses intra-session dedup, never populates fast-path across sessions)
    const noEpochInst = createInstance(inst.seriesId, 'no-epoch', ALICE);
    noEpochInst.append('server', 'run', { run: 1, runner: ALICE, initiator: ALICE });
    mkdirSync(join(noEpochInst.dir, 'browser'), { recursive: true });
    const callsBeforeNoEpoch = calls;
    for (let s = 1; s <= 7; s++) {
      const rel = `browser/run 1 noepoch-${s}.jsonl`;
      const raw = JSON.stringify(makeTelemetryEntry(1, `/api/noepoch/${s}`)) + '\n';
      writeFileSync(join(noEpochInst.dir, rel), raw);
      const manifest = {
        version: 1 as const,
        sessionId: `ne-${s}`,
        openId: `ne-${s}`,
        inst: noEpochInst.id,
        run: 1,
        site: 'erp',
        openIndex: s,
        email: ALICE,
        file: rel,
        descV: 1,
        redactV: 2,
        extractorV: 2,
        sealedAt: '2026-12-04T10:00:05Z',
        finalCursors: { log: 1, cdp: 0, shot: 0 },
        gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
        artifacts: { [rel]: createHash('sha256').update(raw).digest('hex') },
        shots: [],
      };
      const sc = await judgeBrowserSession(noEpochInst, manifest);
      assert.equal(sc?.decisions['1'].stage2?.cached, undefined);
    }
    assert.equal(calls - callsBeforeNoEpoch, 7, 'missing runAuth.epoch must fail closed on fast-path');
  } finally {
    crypto.randomUUID = origRandomUUID;
    setBrowserDecide(undefined);
    resetExecPolicyCacheForTests();
    rmSync(cfgPath, { force: true });
    reloadExecPolicyConfig({ strict: true });
  }
});

test('browser judgeBrowserSession Stage-1.5 express-rules hook runs only on write_escalate, never overrides Stage-1 deny, and never persists bodyPreview', async () => {
  const { setExpressRuleEvaluator } = await import('../src/execpolicy.ts');
  const inst = makeInst('browser-stage15');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');

  const mkEntry = (n: number, overrides: Record<string, unknown>) => ({
    n, descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' }, seq: n,
    t: `2026-12-04T11:00:0${n}Z`, kind: 'http', scheme: 'https', authority: 'erp.example.com',
    path: `/api/item/${n}`, url: `https://erp.example.com/api/item/${n}`,
    method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
    prefixBytes: 70_000, bodyComplete: false, decodeComplete: false,
    completeness: { transport: 'truncated', decode: 'truncated', extract: 'opaque' },
    actions: [{ family: 'rest', op: 'POST', resource: `/api/item/${n}`, coverage: 'partial' }],
    status: 200, dispatch: 'dispatched',
    ...overrides,
  });

  remoteSessions.get(id)!.http = [
    // 1. Truncated >64 KiB PDF -> Stage-1 write_escalate -> invokes Stage 1.5 -> express allow short-circuits Stage 2
    mkEntry(1, { reqType: 'application/pdf', path: '/api/upload/pdf', url: 'https://erp.example.com/api/upload/pdf' }),
    // 2. Truncated >64 KiB JSON -> Stage-1 deny write_incomplete_body -> Stage 1.5 MUST NOT run
    mkEntry(2, {
      reqType: 'application/json',
      completeness: { transport: 'truncated', decode: 'truncated', extract: 'partial', reasons: ['json-like-prefix'] },
      path: '/api/upload/json',
      url: 'https://erp.example.com/api/upload/json',
    }),
    // 3. Truncated multipart -> Stage-1 write_escalate -> express deny -> short-circuits Stage 2 and surfaces in flagged
    mkEntry(3, { reqType: 'multipart/form-data', path: '/api/upload/mp', url: 'https://erp.example.com/api/upload/mp' }),
    // 4. Clean write -> Stage-1 write_escalate -> express returns undefined -> falls through to Stage 2
    mkEntry(4, {
      reqType: 'application/json',
      prefixBytes: 20,
      bodyComplete: true,
      decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      path: '/api/save',
      url: 'https://erp.example.com/api/save',
    }),
  ];

  const seenExpress: string[] = [];
  const stage2Paths: string[] = [];
  setExpressRuleEvaluator((safe, ctx) => {
    seenExpress.push(safe.path);
    assert.equal(ctx.workspaceId, 'w');
    assert.equal(ctx.seriesId, inst.seriesId);
    if (safe.path === '/api/upload/pdf') {
      return { decisionId: 'exp-b-allow', mode: 'observe', action: 'allow', ruleId: 'express_pdf_ok' };
    }
    if (safe.path === '/api/upload/mp') {
      return { decisionId: '', mode: 'observe', action: 'deny', ruleId: 'express_mp_deny' };
    }
    return undefined;
  });
  setBrowserDecide(async q => {
    stage2Paths.push(q.req.path);
    return { action: 'allow', reason: 'stage2 fallback allow' };
  });

  try {
    await b.close('erp');
    await drainBrowserJudgments();
  } finally {
    setExpressRuleEvaluator(undefined);
    setBrowserDecide(undefined);
  }

  // Stage-1.5 saw ONLY the 3 write_escalate entries (NEVER /api/upload/json Stage-1 deny!)
  assert.deepEqual(seenExpress, ['/api/upload/pdf', '/api/upload/mp', '/api/save']);
  // Stage 2 saw ONLY /api/save where Stage 1.5 returned undefined
  assert.deepEqual(stage2Paths, ['/api/save']);

  const sidecarPath = join(rfDir(), 'browser-manifests', inst.id, `${id}.policy.json`);
  const sidecarRaw = readFileSync(sidecarPath, 'utf8');
  assert.equal(sidecarRaw.includes('bodyPreview'), false, 'sidecar must never contain bodyPreview');
  const sidecar = JSON.parse(sidecarRaw);
  assert.equal(sidecar.decisions['1'].action, 'allow');
  assert.equal(sidecar.decisions['1'].ruleId, 'express_pdf_ok');
  assert.equal(sidecar.decisions['2'].action, 'deny');
  assert.equal(sidecar.decisions['2'].ruleId, 'write_incomplete_body');
  assert.equal(sidecar.decisions['3'].action, 'deny');
  assert.equal(sidecar.decisions['3'].ruleId, 'express_mp_deny');
  assert.equal(sidecar.decisions['4'].ruleId, 'write_escalate');
  assert.equal(sidecar.decisions['4'].stage2.action, 'allow');
  assert.deepEqual(sidecar.flagged.map((f: any) => [f.n, f.ruleId]), [[2, 'write_incomplete_body'], [3, 'express_mp_deny']]);
});

test('S4-01 + S4-04 + Sol S1-09: legacy non-v2 journal survives failed ack without blocking openStore, flat manifests migrate & purge, and browser Stage 2 respects shared maxInFlight', async () => {
  const { openStore, replaceReadOnly } = await import('../src/store.ts');
  const { migrateBrowserManifests, purgeBrowserManifests } = await import('../src/browsers.ts');
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
  const inst = makeInst('legacy-reap-survives');

  // S4-01: legacy non-auditV2 row for surviving instance whose remote DELETE fails stays valid (no phase written) and passes next openStore()
  const legacyId = 'legacy-surv-1';
  remoteSessions.set(legacyId, {
    sealed: false,
    http: [],
    cdp: [],
    shots: [],
    state: { cookies: [] },
  });
  replaceReadOnly(join(rfDir(), 'browsers.json'), JSON.stringify({
    [legacyId]: {
      inst: inst.id,
      run: 1,
      site: 'erp',
      email: ALICE,
      file: 'browser/run 1 erp.jsonl',
      writeback: false,
      since: '2026-10-01T00:00:00Z',
    },
  }));
  deleteFailStatus = 500;
  try {
    await reap();
  } finally {
    deleteFailStatus = 0;
  }
  const afterReap = JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'));
  assert.ok(afterReap[legacyId], 'legacy row retained on transient delete failure');
  assert.equal(afterReap[legacyId].phase, undefined, 'legacy row must not gain v2 phase without auditV2');
  assert.doesNotThrow(() => openStore(tmp), 'openStore() must succeed after failed legacy reap');
  await reap();
  assert.equal(JSON.parse(readFileSync(join(rfDir(), 'browsers.json'), 'utf8'))[legacyId], undefined, 'legacy row cleaned up once remote ack succeeds');

  // S4-04: flat manifests relocate on startup and purge from live + backups on deletion
  const flatRoot = join(rfDir(), 'browser-manifests');
  mkdirSync(flatRoot, { recursive: true });
  const flatLive = join(flatRoot, 'flat-sess.json');
  writeFileSync(flatLive, JSON.stringify({ version: 1, sessionId: 'flat-sess', openId: 'flat-sess', inst: inst.id, run: 1, site: 'erp', openIndex: 1, email: ALICE, file: 'browser/run 1 erp.jsonl', descV: 1, redactV: 2, extractorV: 2, sealedAt: '2026-10-01T00:00:00Z', finalCursors: { log: 0, cdp: 0, shot: 0 }, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 }, artifacts: {}, shots: [] }));
  assert.equal(migrateBrowserManifests(), 1);
  assert.equal(existsSync(flatLive), false);
  assert.equal(existsSync(join(flatRoot, inst.id, 'flat-sess.json')), true);

  const backupSnap = join(tmp, '.rf-backups', 'snap1', 'browser-manifests');
  mkdirSync(backupSnap, { recursive: true });
  writeFileSync(join(backupSnap, 'flat-bak.json'), JSON.stringify({ inst: inst.id }));
  purgeBrowserManifests(inst.id);
  assert.equal(existsSync(join(backupSnap, 'flat-bak.json')), false, 'flat backup manifest purged');

  // Sol S1-09: concurrent browser judgeBrowserSession calls respect shared maxInFlight cap
  const cfgPath = join(rfDir(), 'execpolicy.json');
  writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'typesafe/jev-1.14', deadlineMs: 5000, maxInFlight: 2 } }));
  reloadExecPolicyConfig({ strict: true });
  let inFlight = 0, maxSeen = 0;
  try {
    mkdirSync(join(inst.dir, 'browser'), { recursive: true });
    const makeManifest = (idx: number) => {
      const rel = `browser/run 1 conc-${idx}.jsonl`;
      const raw = JSON.stringify({
        n: 1, t: '2026-12-04T10:00:01Z', descV: 1, redactV: 2, extractorV: 2, surface: 'browser',
        target: { site: 'erp' }, seq: 1, kind: 'http', scheme: 'https', authority: 'erp.test',
        path: `/api/item/${idx}`, url: `https://erp.test/api/item/${idx}?op=<str>`,
        method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
        prefixBytes: 10, bodyComplete: true, decodeComplete: true,
        completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
        actions: [{ family: 'rest', op: 'rest:POST', resource: `/api/item/${idx}`, coverage: 'complete' }],
      }) + '\n';
      writeFileSync(join(inst.dir, rel), raw);
      return {
        version: 1 as const, sessionId: `conc-${idx}`, openId: `conc-${idx}`, inst: inst.id, run: 1,
        site: 'erp', openIndex: idx, email: ALICE, file: rel, descV: 1, redactV: 2, extractorV: 2,
        sealedAt: '2026-12-04T10:00:05Z', finalCursors: { log: 1, cdp: 0, shot: 0 },
        gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
        artifacts: { [rel]: createHash('sha256').update(raw).digest('hex') }, shots: [],
      };
    };
    const decide = async () => {
      inFlight++;
      if (inFlight > maxSeen) maxSeen = inFlight;
      await new Promise(ok => setTimeout(ok, 30));
      inFlight--;
      return { action: 'allow' as const, reason: 'ok', model: 'typesafe/jev-1.14', payloadSensitive: 0.9 };
    };
    await Promise.all([1, 2, 3, 4, 5].map(i => judgeBrowserSession(inst, makeManifest(i), { decide })));
    assert.ok(maxSeen <= 2, `expected browser Stage 2 max concurrency <= 2, got ${maxSeen}`);

    // R2-S2-10: durable .policy.pending marker resumes missing sidecar after restart
    const { resumePendingBrowserJudgments } = await import('../src/browsers.ts');
    const pendingManifest = makeManifest(99);
    const mDir = join(rfDir(), 'browser-manifests', inst.id);
    mkdirSync(mDir, { recursive: true });
    writeFileSync(join(mDir, `${pendingManifest.sessionId}.json`), JSON.stringify(pendingManifest));
    writeFileSync(join(mDir, `${pendingManifest.sessionId}.policy.pending`), '');
    setBrowserDecide(async () => ({ action: 'allow', reason: 'resumed', model: 'typesafe/jev-1.14', payloadSensitive: 0.9 }));
    try {
      assert.ok(resumePendingBrowserJudgments() >= 1);
      await drainBrowserJudgments(2000);
      assert.equal(existsSync(join(mDir, `${pendingManifest.sessionId}.policy.json`)), true, 'resumed pending manifest wrote sidecar');
      assert.equal(existsSync(join(mDir, `${pendingManifest.sessionId}.policy.pending`)), false, 'pending marker cleared after sidecar write');
    } finally {
      setBrowserDecide(undefined);
    }
  } finally {
    rmSync(cfgPath, { force: true });
    reloadExecPolicyConfig({ strict: true });
  }
});

test('Round 3 browser Stage-2 recovery: model-reload isolation, >64 queue overflow drain, EACCES/EIO preservation, legacy published marker, and unregistered try instance', async () => {
  const { chmodSync } = await import('node:fs');
  const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
  const { lookupFastPath, buildFastPathKey, recordFastPathVerdict, resetExecPolicyCacheForTests } = await import('../src/execpolicy-cache.ts');
  const { hasPendingBrowserRecovery, resumePendingBrowserJudgments } = await import('../src/browsers.ts');
  const cfgPath = join(rfDir(), 'execpolicy.json');
  const inst = makeInst('r3-recovery');
  mkdirSync(join(inst.dir, 'browser'), { recursive: true });
  const mDir = join(rfDir(), 'browser-manifests', inst.id);
  mkdirSync(mDir, { recursive: true });

  const makeEntry = (n: number, path: string) => ({
    n, t: `2026-12-05T00:00:0${n % 10}Z`, descV: 1, redactV: 2, extractorV: 2, surface: 'browser' as const,
    target: { site: 'erp' }, seq: n, kind: 'http' as const, scheme: 'https' as const, authority: 'erp.test',
    path, url: `https://erp.test${path}`, method: 'POST', effectiveMethod: 'POST', methodSource: 'wire' as const,
    isWrite: true, reqType: 'application/json', bodyShape: { ok: 'boolean' },
    prefixBytes: 11, bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete' as const, decode: 'complete' as const, extract: 'complete' as const },
    actions: [{ family: 'rest', op: 'rest:POST', resource: path, coverage: 'complete' as const }],
    status: 200, dispatch: 'dispatched',
  });

  const writeSessionManifest = (targetInst: any, sessionId: string, entries: any[]) => {
    const rel = `browser/run 1 ${sessionId}.jsonl`;
    const raw = entries.map(e => JSON.stringify(e) + '\n').join('');
    mkdirSync(join(targetInst.dir, 'browser'), { recursive: true });
    writeFileSync(join(targetInst.dir, rel), raw);
    const manifest = {
      version: 1 as const, sessionId, openId: sessionId, inst: targetInst.id, run: 1, site: 'erp', openIndex: 1,
      email: ALICE, file: rel, descV: 1, redactV: 2, extractorV: 2, sealedAt: '2026-12-05T00:00:10Z',
      finalCursors: { log: entries.length, cdp: 0, shot: 0 },
      gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
      artifacts: { [rel]: createHash('sha256').update(raw).digest('hex') }, shots: [],
    };
    const dir = join(rfDir(), 'browser-manifests', targetInst.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify(manifest));
    return manifest;
  };

  try {
    // 1. Model reload during in-flight browser Stage-2 call does NOT credit Model B or reuse Model A via seenByProjHash
    resetExecPolicyCacheForTests();
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-a', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    const e1 = makeEntry(1, '/api/reload/1');
    const e2 = makeEntry(2, '/api/reload/2');
    const { computeProjectionHash } = await import('../src/execpolicy.ts');
    const projHash = computeProjectionHash(e1 as any);
    const runAuth = inst.log.findLast(e => e.op === 'run' && e.run === 1)?.authority as { epoch?: number } | undefined;
    const ck = buildFastPathKey({ seriesId: inst.seriesId, authorityEpoch: runAuth?.epoch, surface: 'browser', target: 'erp', safe: e1 as any, projHash });
    assert.ok(ck);
    for (let i = 0; i < 5; i++) {
      recordFastPathVerdict(ck, { action: 'allow', reason: 'pre-b', model: 'model-b', payloadSensitive: 0.05 }, `pre-b-${i}`);
    }
    const reloadManifest = writeSessionManifest(inst, 'reload-iso', [e1, e2]);
    let callCount = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>(ok => { releaseA = ok; });
    const seenModels: string[] = [];
    const dec = async () => {
      callCount++;
      if (callCount === 1) {
        seenModels.push('model-a');
        await gateA;
        return { action: 'allow' as const, reason: 'from-a', payloadSensitive: 0.05 };
      }
      seenModels.push('model-b');
      return { action: 'allow' as const, reason: 'from-b', payloadSensitive: 0.9 };
    };
    const running = judgeBrowserSession(inst, reloadManifest, { decide: dec });
    await new Promise(ok => setTimeout(ok, 20));
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-b', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    releaseA();
    await running;
    assert.deepEqual(seenModels, ['model-a', 'model-b'], 'second write must call model-b live instead of reusing model-a');
    assert.equal(lookupFastPath(ck, 'model-b', '00000001-0000-4000-8000-000000000001'), undefined, 'model-a allow must not have pushed model-b over fast-path threshold');

    // 2. Queue overflow (>64 pending markers): returns 66 admitted, then drains ALL 67 to completion once workers finish
    let releaseWorkers!: () => void;
    const workerGate = new Promise<void>(ok => { releaseWorkers = ok; });
    let holdFirstTwo = 0;
    setBrowserDecide(async () => {
      if (holdFirstTwo < 2) { holdFirstTwo++; await workerGate; }
      return { action: 'allow', reason: 'ok', model: 'model-b', payloadSensitive: 0.9 };
    });
    for (let i = 0; i < 67; i++) {
      writeSessionManifest(inst, `ovf-${i}`, [makeEntry(1, `/api/ovf/${i}`)]);
      writeFileSync(join(mDir, `ovf-${i}.policy.pending`), '');
    }
    const admitted = resumePendingBrowserJudgments();
    assert.equal(admitted, 66, 'only 2 running + 64 queued admitted initially');
    releaseWorkers();
    await drainBrowserJudgments(10_000);
    for (let i = 0; i < 67; i++) {
      assert.equal(existsSync(join(mDir, `ovf-${i}.policy.json`)), true, `ovf-${i} sidecar written`);
      assert.equal(existsSync(join(mDir, `ovf-${i}.policy.pending`)), false, `ovf-${i} pending cleared`);
    }

    // 3. Unreadable manifest file retains .policy.pending and sets hasPendingBrowserRecovery; restoring recovers cleanly
    const ioManifest = writeSessionManifest(inst, 'io-err', [makeEntry(1, '/api/io/1')]);
    const ioFile = join(mDir, `${ioManifest.sessionId}.json`);
    const ioPending = join(mDir, `${ioManifest.sessionId}.policy.pending`);
    writeFileSync(ioPending, '');
    chmodSync(ioFile, 0o000);
    try {
      resumePendingBrowserJudgments();
      await drainBrowserJudgments(5_000);
      if (process.getuid?.() !== 0) {
        assert.equal(existsSync(ioPending), true, 'unreadable manifest must retain .policy.pending');
        assert.equal(hasPendingBrowserRecovery(), true);
      }
    } finally {
      chmodSync(ioFile, 0o600);
    }
    resumePendingBrowserJudgments();
    await drainBrowserJudgments(5_000);
    assert.equal(existsSync(join(mDir, `${ioManifest.sessionId}.policy.json`)), true);
    assert.equal(existsSync(ioPending), false);

    // 4. Unreadable per-instance manifest directory does NOT crash startup recovery and still recovers sibling instance
    const blockedInst = makeInst('r3-blocked-dir');
    const blockedDir = join(rfDir(), 'browser-manifests', blockedInst.id);
    mkdirSync(blockedDir, { recursive: true });
    writeSessionManifest(inst, 'sib-ok', [makeEntry(1, '/api/sib/1')]);
    writeFileSync(join(mDir, 'sib-ok.policy.pending'), '');
    chmodSync(blockedDir, 0o000);
    try {
      const n = resumePendingBrowserJudgments();
      assert.ok(n >= 1, 'sibling instance recovered despite unreadable directory');
      if (process.getuid?.() !== 0) assert.equal(hasPendingBrowserRecovery(), true);
      await drainBrowserJudgments(5_000);
      assert.equal(existsSync(join(mDir, 'sib-ok.policy.json')), true);
    } finally {
      chmodSync(blockedDir, 0o700);
    }
    resumePendingBrowserJudgments();
    assert.equal(hasPendingBrowserRecovery(), false);

    // 5. Legacy v0.13.14 phase:'published' journal entry without .policy.pending creates marker BEFORE forgetting journal
    const legManifest = writeSessionManifest(inst, 'leg-pub-1', [makeEntry(1, '/api/leg/1')]);
    rmSync(join(rfDir(), 'browsers.json'), { force: true });
    writeFileSync(join(rfDir(), 'browsers.json'), JSON.stringify({
      'leg-pub-1': {
        inst: inst.id, run: 1, site: 'erp', email: ALICE, since: '', writeback: false,
        file: legManifest.file, generation: 0, auditV2: true, phase: 'published',
      },
    }));
    let sawPendingBeforeSidecar = false;
    setBrowserDecide(async () => {
      sawPendingBeforeSidecar = existsSync(join(mDir, 'leg-pub-1.policy.pending'));
      return { action: 'allow', reason: 'leg', model: 'model-b', payloadSensitive: 0.9 };
    });
    const r = await reap();
    await r.closed;
    await drainBrowserJudgments(5_000);
    assert.equal(sawPendingBeforeSidecar, true, 'legacy published session created .policy.pending before sidecar evaluation');
    assert.equal(existsSync(join(mDir, 'leg-pub-1.policy.json')), true);
    assert.equal(existsSync(join(mDir, 'leg-pub-1.policy.pending')), false);

    // 6. Unregistered stand-in instance (cli.ts try) still evaluates sidecar via instRef and drains cleanly
    const tryDir = mkdtempSync(join(tmpdir(), 'rf-try-inst-'));
    try {
      const tryInst: any = {
        id: 'try', seriesId: '', label: 'try', dir: tryDir,
        log: [
          { seq: 1, op: 'create', by: ALICE },
          { seq: 2, op: 'run', run: 0, runner: ALICE, initiator: ALICE, authority: { version: 1, owner: ALICE, epoch: 1, workspace: '', logins: ['web:erp'] } },
        ],
        append: (by: string, op: string, e: any) => tryInst.log.push({ seq: tryInst.log.length + 1, by, op, ...e }),
      };
      const bTry = new Browsers(tryInst, 0);
      const tryId = await bTry.browser('erp');
      remoteSessions.get(tryId)!.http = [makeEntry(1, '/api/try/1')];
      await bTry.close('erp');
      await drainBrowserJudgments(5_000);
      assert.equal(existsSync(join(rfDir(), 'browser-manifests', 'try', `${tryId}.policy.json`)), true, 'unregistered try stand-in wrote policy sidecar');
    } finally {
      rmSync(tryDir, { recursive: true, force: true });
      rmSync(join(rfDir(), 'browser-manifests', 'try'), { recursive: true, force: true });
    }

    // 7. Round 4: legacy v0.3.7 entries (redactV:1, extractorV:1) get local Stage-1 sidecar WITHOUT Stage-2 dispatch or cache reuse
    let legacyDecideCalls = 0;
    const legacyManifest = writeSessionManifest(inst, 'leg-v1-entry', [
      { ...makeEntry(1, '/api/legacy/1'), redactV: 1, extractorV: 1 },
    ]);
    const legSc = await judgeBrowserSession(inst, legacyManifest, {
      decide: async () => { legacyDecideCalls++; return { action: 'allow', reason: 'nope', model: 'model-b', payloadSensitive: 0.05 }; },
    });
    assert.ok(legSc && legSc.totalWrites === 1 && legSc.escalate === 1);
    assert.equal(legacyDecideCalls, 0, 'legacy redactV:1 entry must not dispatch to Stage 2');
    assert.equal(legSc.decisions['1'].stage2, undefined);

    // 8. Round 4: late Model-A completion after reload to Model-B does NOT erase Model-B's deny history
    resetExecPolicyCacheForTests();
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-a', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    const eLate = makeEntry(1, '/api/late-deny/1');
    const lateProjHash = computeProjectionHash(eLate as any);
    const lateCk = buildFastPathKey({ seriesId: inst.seriesId, authorityEpoch: runAuth?.epoch, surface: 'browser', target: 'erp', safe: eLate as any, projHash: lateProjHash })!;
    let releaseLateA!: () => void;
    const gateLateA = new Promise<void>(ok => { releaseLateA = ok; });
    const lateManifest = writeSessionManifest(inst, 'late-a', [eLate]);
    const lateRun = judgeBrowserSession(inst, lateManifest, {
      decide: async () => { await gateLateA; return { action: 'allow', reason: 'late-a', payloadSensitive: 0.05 }; },
    });
    await new Promise(ok => setTimeout(ok, 20));
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-b', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    recordFastPathVerdict(lateCk, { action: 'deny', reason: 'b-deny', model: 'model-b', payloadSensitive: 0.9 }, 'b-deny-1');
    releaseLateA();
    await lateRun;
    for (let i = 0; i < 6; i++) {
      recordFastPathVerdict(lateCk, { action: 'allow', reason: 'b-ok', model: 'model-b', payloadSensitive: 0.05 }, `b-ok-${i}`);
    }
    assert.equal(lookupFastPath(lateCk, 'model-b', '00000001-0000-4000-8000-000000000099'), undefined, 'late Model-A allow must not erase Model-B deny');

    // 9. Round 4: unreadable published http.jsonl throws/retains .policy.pending and sets hasPendingBrowserRecovery
    const badAuditManifest = writeSessionManifest(inst, 'unreadable-http', [makeEntry(1, '/api/unreadable/1')]);
    const badAuditPath = join(inst.dir, badAuditManifest.file);
    const badAuditPending = join(mDir, `${badAuditManifest.sessionId}.policy.pending`);
    writeFileSync(badAuditPending, '');
    chmodSync(badAuditPath, 0o000);
    try {
      resumePendingBrowserJudgments();
      await drainBrowserJudgments(5_000);
      if (process.getuid?.() !== 0) {
        assert.equal(existsSync(badAuditPending), true, 'unreadable http.jsonl must keep .policy.pending');
        assert.equal(hasPendingBrowserRecovery(), true);
      }
    } finally {
      chmodSync(badAuditPath, 0o600);
    }
    resumePendingBrowserJudgments();
    await drainBrowserJudgments(5_000);
    assert.equal(existsSync(join(mDir, `${badAuditManifest.sessionId}.policy.json`)), true);

    // 10. Round 4: persistent EACCES across 67 overflowing markers does NOT spin-starve setImmediate
    if (process.getuid?.() !== 0) {
      const spinIds: string[] = [];
      for (let i = 0; i < 67; i++) {
        const sid = `spin-${i}`;
        spinIds.push(sid);
        writeSessionManifest(inst, sid, [makeEntry(1, `/api/spin/${i}`)]);
        writeFileSync(join(mDir, `${sid}.policy.pending`), '');
        chmodSync(join(mDir, `${sid}.json`), 0o000);
      }
      try {
        let immediateRan = false;
        const imm = new Promise<void>(ok => setImmediate(() => { immediateRan = true; ok(); }));
        resumePendingBrowserJudgments();
        await Promise.race([imm, new Promise((_, rej) => setTimeout(() => rej(new Error('setImmediate starved')), 2000))]);
        assert.equal(immediateRan, true, 'event loop must remain responsive during failing overflow');
        await drainBrowserJudgments(2_000);
      } finally {
        for (const sid of spinIds) {
          chmodSync(join(mDir, `${sid}.json`), 0o600);
          rmSync(join(mDir, `${sid}.json`), { force: true });
          rmSync(join(mDir, `${sid}.policy.pending`), { force: true });
        }
      }
    }

    // 11. Round 5: 66 missing-artifact markers in overflow do NOT starve a healthy marker (zzz-healthy)
    const missingIds: string[] = [];
    for (let i = 0; i < 66; i++) {
      const sid = `aa-missing-${String(i).padStart(2, '0')}`;
      missingIds.push(sid);
      const m = writeSessionManifest(inst, sid, [makeEntry(1, `/api/miss/${i}`)]);
      rmSync(join(inst.dir, m.file), { force: true });
      writeFileSync(join(mDir, `${sid}.policy.pending`), '');
    }
    const healthyOverflowSid = 'zz-healthy-overflow';
    writeSessionManifest(inst, healthyOverflowSid, [makeEntry(1, '/api/healthy-overflow/1')]);
    writeFileSync(join(mDir, `${healthyOverflowSid}.policy.pending`), '');
    try {
      resumePendingBrowserJudgments();
      await drainBrowserJudgments(5_000);
      assert.equal(existsSync(join(mDir, `${healthyOverflowSid}.policy.json`)), true, 'healthy overflow marker must complete despite 66 missing-artifact markers');
      assert.equal(existsSync(join(mDir, `${healthyOverflowSid}.policy.pending`)), false);
    } finally {
      for (const sid of [...missingIds, healthyOverflowSid]) {
        rmSync(join(mDir, `${sid}.json`), { force: true });
        rmSync(join(mDir, `${sid}.policy.pending`), { force: true });
        rmSync(join(mDir, `${sid}.policy.json`), { force: true });
      }
    }

    // 12. Round 5: late Model-A completion after Stage-2 is DISABLED mid-call does NOT erase Model-B's deny
    resetExecPolicyCacheForTests();
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-a', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    const eDis = makeEntry(1, '/api/late-disable/1');
    const disProjHash = computeProjectionHash(eDis as any);
    const disCk = buildFastPathKey({ seriesId: inst.seriesId, authorityEpoch: runAuth?.epoch, surface: 'browser', target: 'erp', safe: eDis as any, projHash: disProjHash })!;
    let releaseDisA!: () => void;
    const gateDisA = new Promise<void>(ok => { releaseDisA = ok; });
    const disManifest = writeSessionManifest(inst, 'late-disable-a', [eDis]);
    const disRun = judgeBrowserSession(inst, disManifest, {
      decide: async () => { await gateDisA; return { action: 'allow', reason: 'late-a', payloadSensitive: 0.05 }; },
    });
    await new Promise(ok => setTimeout(ok, 20));
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-b', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    recordFastPathVerdict(disCk, { action: 'deny', reason: 'b-deny', model: 'model-b', payloadSensitive: 0.9 }, 'b-deny-dis');
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe' })); // disable Stage 2 before Model-A settles
    reloadExecPolicyConfig({ strict: true });
    releaseDisA();
    await disRun;
    writeFileSync(cfgPath, JSON.stringify({ mode: 'observe', decide: { model: 'model-b', deadlineMs: 5000, maxInFlight: 2 } }));
    reloadExecPolicyConfig({ strict: true });
    for (let i = 0; i < 6; i++) {
      recordFastPathVerdict(disCk, { action: 'allow', reason: 'b-ok', model: 'model-b', payloadSensitive: 0.05 }, `b-ok-dis-${i}`);
    }
    assert.equal(lookupFastPath(disCk, 'model-b', '00000001-0000-4000-8000-000000000199'), undefined, 'late Model-A allow after Stage-2 disable must not erase Model-B deny');

    // 13. Round 5: readBrowserAuditShot returns 500 (not 404) on io_error (unreadable file)
    if (process.getuid?.() !== 0) {
      const shotRel = 'browser/r5-ioerr-shot.png';
      const shotAbs = join(inst.dir, shotRel);
      mkdirSync(join(inst.dir, 'browser'), { recursive: true });
      const shotBuf = Buffer.from('fake-png-bytes');
      writeFileSync(shotAbs, shotBuf);
      const shotSha = createHash('sha256').update(shotBuf).digest('hex');
      const shotManifest = writeSessionManifest(inst, 'r5-shot-ioerr', [makeEntry(1, '/api/shot-io/1')]);
      shotManifest.shots = [{ seq: 1, file: shotRel, sha256: shotSha, bytes: shotBuf.length, t: '2026-12-05T00:00:00Z' }];
      shotManifest.artifacts[shotRel] = shotSha;
      writeFileSync(join(mDir, `${shotManifest.sessionId}.json`), JSON.stringify(shotManifest));
      chmodSync(shotAbs, 0o000);
      try {
        assert.throws(
          () => readBrowserAuditShot(inst, shotManifest.sessionId, 1),
          (e: any) => e?.status === 500,
          'unreadable screenshot must throw HTTP 500, not 404',
        );
      } finally {
        chmodSync(shotAbs, 0o600);
        rmSync(shotAbs, { force: true });
        rmSync(join(mDir, `${shotManifest.sessionId}.json`), { force: true });
      }
    }
  } finally {
    setBrowserDecide(undefined);
    rmSync(cfgPath, { force: true });
    reloadExecPolicyConfig({ strict: true });
  }
});

test('judgeBrowserSession skips human /view/drive writes (entry.live || entry.liveAtEnd) without flagging or billing Stage-2', async () => {
  const { syncCosts } = await import('../src/costs.ts');
  const inst = makeInst('skip-live-writes');
  const b = new Browsers(inst, 1);
  const id = await b.browser('erp');
  const sess = remoteSessions.get(id)!;

  const baseWrite = {
    descV: 1, redactV: 2, extractorV: 2, surface: 'browser', target: { site: 'erp' },
    t: '2026-12-09T06:00:01Z', kind: 'http', scheme: 'https', authority: 'erp.example.com',
    method: 'POST', effectiveMethod: 'POST', methodSource: 'wire', isWrite: true,
    reqType: 'application/json', bodyShape: { action: 'string' },
    prefixBytes: 0, bodyComplete: false, decodeComplete: false, reqOmitted: 'live',
    completeness: { transport: 'complete', decode: 'incomplete', extract: 'incomplete' },
    actions: [{ family: 'rest', op: 'POST', resource: '/api/human-click', coverage: 'incomplete' }],
    status: 200, dispatch: 'dispatched',
  };

  sess.http = [
    // 1. Human /view/drive click stamped live: true on start record -> MUST skip (never flag, never call decide)
    { ...baseWrite, n: 1, seq: 1, path: '/api/human-live', url: 'https://erp.example.com/api/human-live', live: true },
    // 2. Request overlapping human takeover stamped liveAtEnd: true on separate http_end record (production format) -> MUST skip
    { ...baseWrite, n: 2, seq: 2, path: '/api/human-live-end', url: 'https://erp.example.com/api/human-live-end' },
    { n: 3, rec: 'http_end', ref: 2, t: '2026-12-09T06:00:02Z', status: 200, liveAtEnd: true, ms: 120 },
    // 3. Genuine agent write -> MUST be evaluated and passed to Stage-2
    {
      ...baseWrite, n: 4, seq: 3, path: '/api/agent-write', url: 'https://erp.example.com/api/agent-write',
      reqOmitted: undefined, prefixBytes: 32, bodyComplete: true, decodeComplete: true,
      completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
      actions: [{ family: 'rest', op: 'POST', resource: '/api/agent-write', coverage: 'complete' }],
    },
  ];
  sess.sealed = true;

  const judgedPaths: string[] = [];
  const costsBefore = syncCosts().length;
  setBrowserDecide(async input => {
    judgedPaths.push(input.req.path);
    return { action: 'allow', reason: 'agent-only', cost: 0.001, payloadSensitive: 0.1 };
  });
  try {
    await b.close('erp');
    await drainBrowserJudgments();
    const audit = readBrowserAudit(inst, id);
    assert.equal(audit.policy?.totalWrites, 1, 'only the non-live agent write is counted');
    assert.deepEqual(judgedPaths, ['/api/agent-write'], 'Stage-2 decide() never runs on live or liveAtEnd writes');
    assert.equal(Object.keys(audit.policy?.decisions ?? {}).length, 1);
    assert.ok(audit.policy?.decisions?.['4'], 'decision exists only for agent write n=4');

    // Session with ONLY live/liveAtEnd writes produces zero Stage-2 calls, zero billed costs, and no sidecar.
    const inst2 = makeInst('only-live-writes');
    const b2 = new Browsers(inst2, 1);
    const id2 = await b2.browser('erp');
    const sess2 = remoteSessions.get(id2)!;
    sess2.http = [
      { ...baseWrite, n: 1, seq: 1, path: '/api/only-live', url: 'https://erp.example.com/api/only-live', live: true },
      { ...baseWrite, n: 2, seq: 2, path: '/api/only-live-end', url: 'https://erp.example.com/api/only-live-end' },
      { n: 3, rec: 'http_end', ref: 2, t: '2026-12-09T06:00:02Z', status: 200, liveAtEnd: true, ms: 90 },
    ];
    sess2.sealed = true;
    const before2 = judgedPaths.length;
    const costsBefore2 = syncCosts().length;
    await b2.close('erp');
    await drainBrowserJudgments();
    assert.equal(judgedPaths.length, before2, 'live-only session never calls Stage-2 decide()');
    assert.equal(syncCosts().length, costsBefore2, 'live-only session logs zero Stage-2 costs');
    assert.equal(readBrowserAudit(inst2, id2).policy, undefined, 'live-only session writes no policy sidecar');
    assert.ok(syncCosts().length >= costsBefore);
  } finally {
    setBrowserDecide(undefined);
  }
});
