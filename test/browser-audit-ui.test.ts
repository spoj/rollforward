import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, type Browser } from 'playwright';

const web = new URL('../web/', import.meta.url);
const server = createServer((req, res) => {
  const path = req.url === '/' ? 'index.html' : req.url === '/css/theme.css' ? 'css/theme-default.css' : req.url!.slice(1);
  res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(readFileSync(new URL(path, web)));
});

let browser: Browser, origin: string;
before(async () => {
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  await new Promise<void>(ok => server.close(() => ok()));
});

test('Browser Audit Timeline modal merges shots, HTTP writes, and CDP commands chronologically with All/Writes/Shots/CDP filters and warning pills', async () => {
  const page = await browser.newPage();
  const me = 'alice@demo.test';
  const instId = 'inst1';
  const sessionId = 'sess_v2_abc';
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const filesRequests: string[] = [];

  const auditPayload = {
    manifest: {
      version: 1,
      sessionId,
      openId: sessionId,
      inst: instId,
      run: 1,
      site: 'erp',
      openIndex: 1,
      email: me,
      file: 'browser/run 1 erp.jsonl',
      cdpFile: 'browser/run 1 erp.cdp.jsonl',
      gaps: { remoteGone: true, ackGap: 'remote_gone_before_drain', droppedShots: 2 },
    },
    policy: { mode: 'observe', totalWrites: 2, allow: 0, deny: 1, escalate: 1, flagged: [{ n: 2, op: 'POST', ruleId: 'write_duplicate_json_keys', action: 'deny' }] },
    integrity: { ok: true, checked: 3, tampered: [], missing: [] },
    http: [
      {
        n: 1, t: '2026-11-27T10:00:01Z', method: 'GET', effectiveMethod: 'GET', isWrite: false, status: 200,
        url: 'https://erp.example.com/app/home', actions: [],
        error: 'upstream_reset', incomplete: true,
      },
      {
        n: 2, t: '2026-11-27T10:00:03Z', method: 'POST', effectiveMethod: 'DELETE', isWrite: true, status: 200,
        url: 'https://erp.example.com/jderest/v2/formservice',
        actions: [{ family: 'rest', op: 'rest:POST', resource: '/jderest/v2/formservice', coverage: 'complete' }],
        bodyShape: { formName: 'string', formServiceAction: 'string' },
        dupKeys: true,
        policy: { decisionId: 'd1', mode: 'observe', action: 'deny', ruleId: 'write_duplicate_json_keys' },
      },
      {
        n: 3, t: '2026-11-27T10:00:03.500Z', method: 'POST', effectiveMethod: 'POST', isWrite: true, status: 204,
        url: 'https://erp.example.com/api/telemetry',
        actions: [{ family: 'rest', op: 'rest:POST', resource: '/api/telemetry', coverage: 'complete' }],
        bodyPreview: '{"event":"page_view","form":"P0411_W0411A"}',
        policy: {
          decisionId: 'd2', mode: 'observe', action: 'escalate', ruleId: 'write_escalate',
          stage2: { action: 'allow', reason: 'systemone:allow pAllow=0.940 conf=0.880', model: 'typesafe/jev-1.14', shotSeq: 1 },
        },
      },
    ],
    httpTotal: 3,
    cdp: [
      { n: 1, t: '2026-11-27T10:00:02Z', conn: 1, cdpSession: 'a1', method: 'Runtime.callFunctionOn', bytes: 256, sha256: 'd'.repeat(64) },
    ],
    cdpTotal: 1,
    cdpSummary: { n: 2, rec: '_tap.summary', t: '2026-11-27T10:00:05Z', methodCounts: { 'Runtime.callFunctionOn': 1 }, depthLimited: 0, droppedCdp: 0 },
    offset: 0,
    limit: 500,
    hasMore: false,
    shots: [
      { seq: 1, at: '2026-11-27T10:00:04Z', url: 'https://erp.example.com/form', trigger: 'write', file: 'browser/run 1 erp s1.jpg', integrity: 'ok', imageUrl: `/api/instances/${instId}/browser-audit?session=${sessionId}&shot=1` },
      { seq: 2, at: '2026-11-27T10:00:04.200Z', url: 'https://erp.example.com/tampered', trigger: 'nav', file: 'browser/run 1 erp s2.jpg', integrity: 'tampered' },
    ],
  };

  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    const p = u.pathname;
    if (p === '/api/events') return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (p === '/me') return r.fulfill({ json: { email: me, name: 'Alice', role: 'admin', can: [], browsers: true, brand: {}, names: { [me]: 'Alice' } } });
    if (p === '/connections' || p === '/grants' || p === '/logins') return r.fulfill({ json: [] });
    if (p === '/logins/sites') return r.fulfill({ json: {} });
    if (p === '/api/status') return r.fulfill({ json: { refused: [] } });
    if (p === '/api') {
      return r.fulfill({
        json: [{
          id: 'w1', name: 'Finance', manage: true, owners: [me], members: [], archived: false, mine: true,
          grants: [], reads: [], readers: [], moved: [], agents: '',
          series: [{
            id: 's1', name: 'AP Close', single: false, archived: false, owner: me, ownerName: 'Alice',
            requests: [], wakes: [], notes: 0, noteNotices: [],
            instances: [{ id: instId, label: '2026-11', status: 'open', active: false, asks: [], owner: me, acted: [], cost: 0, outcomes: 0, recentOutcomes: 0, refused: [] }],
          }],
        }],
      });
    }
    if (p === `/api/instances/${instId}`) {
      return r.fulfill({
        json: {
          doc: { rev: 1, status: 'open', items: [] },
          log: [
            { seq: 1, at: '2026-11-27T09:59:00Z', by: me, op: 'create' },
            { seq: 2, at: '2026-11-27T10:00:04Z', by: 'server', op: 'shot', run: 1, site: 'erp', file: 'browser/run 1 erp s1.jpg', sessionId, shotSeq: 1, trigger: 'write' },
            { seq: 3, at: '2026-11-27T10:00:05Z', by: 'server', op: 'browser', run: 1, site: 'erp', login: me, sessionId, requests: 2, writes: 1, blocked: 0, cdp: 1, shots: 1, file: 'browser/run 1 erp.jsonl', cdpFile: 'browser/run 1 erp.cdp.jsonl' },
            {
              seq: 4, at: '2026-11-27T10:00:06Z', by: 'agent', op: 'comment', thread: 'c4', item: null, ref: null,
              ask: 'proposal', run: 1, text: 'Approve sending Q4 pack?',
              execpolicy: { action: 'graph:sendMail', domains: ['partner.test'], workspace: 'w1', maxUses: 1 },
            },
            {
              seq: 5, at: '2026-11-27T10:00:07Z', by: 'agent', op: 'comment', thread: 'c5', item: null, ref: null,
              ask: 'proposal', run: 1, text: 'Approve deleting File A?',
              execpolicy: {
                action: 'graph:file_delete',
                target: '/v1.0/drives/d1/items/01BYE5RZ6QN3K4L8M9N2P5Q7',
                targetDigest: 'a'.repeat(64),
                workspace: 'w1',
                maxUses: 1,
              },
            },
            {
              seq: 6, at: '2026-11-27T10:00:08Z', by: 'agent', op: 'comment', thread: 'c6', item: null, ref: null,
              ask: 'proposal', run: 1, text: 'Approve SQL cleanup?',
              execpolicy: {
                action: 'databricks:sql',
                sql: 'DELETE FROM staging WHERE id = :id',
                parameters: [{ name: 'id', type: 'INT', value: '42' }],
                sqlContextDigest: 'b'.repeat(64),
                warehouseId: 'wh1',
                workspace: 'w1',
                maxUses: 1,
              },
            },
            {
              seq: 7, at: '2026-11-27T10:00:09Z', by: 'agent', op: 'comment', thread: 'c7', item: null, ref: null,
              ask: 'proposal', run: 1, text: 'Approve SharePoint bulk delete?',
              execpolicy: {
                action: 'sharepoint_destructive_write',
                target: '/sites/fin/_api/web/RecycleBin/DeleteByIds',
                ids: ['id-1', 'id-2'],
                targetDigest: 'c'.repeat(64),
                host: 'tenant.sharepoint.com',
                site: 'sp',
                workspace: 'w1',
                maxUses: 1,
              },
            },
            {
              seq: 8, at: '2026-11-27T10:00:10Z', by: 'agent', op: 'call', run: 1, name: 'graph', method: 'PUT',
              path: '/v1.0/drives/d1/items/i1/content', status: 403, bytes: 0, refused: 'blocked by policy: unguarded_overwrite_no_if_match',
              policy: { decisionId: 'dec-inline', mode: 'enforce', action: 'escalate', ruleId: 'unguarded_overwrite_no_if_match', stage2: { action: 'deny', reason: 'Overwrite lacks ETag' } },
            },
            {
              seq: 9, at: '2026-11-27T10:00:11Z', by: 'agent', op: 'call', run: 1, name: 'graph', method: 'POST',
              path: '/v1.0/drives/d1/items/i1/copy', status: 200, bytes: 12,
              policy: { decisionId: 'dec-async', mode: 'shadow', action: 'escalate', ruleId: 'graph_unknown_write' },
            },
            {
              seq: 10, at: '2026-11-27T10:00:12Z', by: 'server', op: 'verdict', run: 1,
              decisionId: 'dec-async', ruleId: 'graph_unknown_write', verdict: { action: 'allow', reason: 'Copy matches monthly close' }, elapsedMs: 120,
            },
            {
              seq: 11, at: '2026-11-27T10:00:13Z', by: 'agent', op: 'call', run: 1, name: 'erp', method: 'POST',
              path: '/AP/telemetry', status: 200, bytes: 12,
              policy: {
                decisionId: 'dec-s2', mode: 'enforce', action: 'escalate', ruleId: 'write_escalate',
                stage2: { action: 'allow', reason: 'systemone:allow pAllow=0.950 conf=0.900', model: 'typesafe/jev-1.14' },
              },
            },
            { seq: 12, at: '2026-11-27T10:00:14Z', by: 'server', op: 'browser', run: 1, site: 'erp', sessionId,
              action: 'manual-uncertain', text: 'Could not confirm manual control. Check current website state before retrying; autosaves may have taken effect.' },
          ],
          standing: {},
          starts: true,
          run: null,
          queued: false,
          owner: { by: me, name: 'Alice', logins: [], ticked: [], epoch: 1, autonomous: false },
          previous: null,
          sums: {},
          waiting: [],
          staleProposals: [],
          noteStates: {},
          noteNotices: [],
          held: [],
        },
      });
    }
    if (p === `/api/instances/${instId}/trace`) {
      return r.fulfill({ json: [] });
    }
    if (p === `/api/instances/${instId}/browser-audit`) {
      if (u.searchParams.get('shot')) return r.fulfill({ contentType: 'image/jpeg', body: tinyJpeg });
      return r.fulfill({ json: auditPayload });
    }
    if (p.startsWith(`/files/${instId}/`)) {
      filesRequests.push(p);
      return r.fulfill({ contentType: 'image/jpeg', body: tinyJpeg });
    }
    return r.continue();
  });

  await page.goto(`${origin}/#/${instId}`);
  const auditBtn = page.locator('#log [data-act="audit"]');
  await auditBtn.waitFor({ state: 'visible' });
  await auditBtn.click();
  const btn = page.locator('button[data-act="browser-audit"]').last();
  await btn.waitFor({ state: 'visible' });
  const auditFeedText = await page.locator('#audit').textContent() ?? '';
  assert.match(auditFeedText, /stage2: deny/);
  assert.match(auditFeedText, /Overwrite lacks ETag/);
  assert.match(auditFeedText, /Could not confirm manual control.*Check current website state.*autosaves/);
  assert.match(auditFeedText, /stage2: allow/);
  assert.match(auditFeedText, /Copy matches monthly close/);
  assert.match(auditFeedText, /systemone:allow pAllow=0\.950 conf=0\.900/);
  assert.equal(await page.locator('#log img[src*="/files/"]').count(), 0, 'v2 shot event in instance feed must NOT load unverified /files/ image');
  await btn.click();

  const dialog = page.locator('#pv');
  await dialog.waitFor({ state: 'visible' });
  await page.locator('.ba-integ.ok').waitFor({ state: 'visible' });
  assert.match(await page.locator('.ba-integ.ok').textContent() ?? '', /Host manifest verified \(3 files\)/);
  assert.match(await page.locator('.ba-meta').textContent() ?? '', /Audit incomplete.*browser session unavailable.*2 screenshots/i);

  // Chronological order: 10:00:01 HTTP GET (merged http_end error) -> 10:00:02 CDP -> 10:00:03 HTTP POST->DELETE -> 10:00:04 Shot 1 -> 10:00:04.2 Shot 2
  const kinds = await page.locator('#ba-list .ba-card').evaluateAll(els => els.map(e => e.getAttribute('data-kind')));
  assert.deepEqual(kinds, ['http', 'cdp', 'http', 'http', 'shot', 'shot']);

  // Verified shot uses verified browser-audit shot URL (never /files/... and never inline base64 dataUrl) and tampered shot renders ZERO <img> with withheld warning
  const imgSrcs = await page.locator('#ba-list .ba-shot img').evaluateAll(els => els.map(e => e.getAttribute('src')));
  assert.equal(imgSrcs.length, 1);
  assert.equal(imgSrcs[0], `/api/instances/${instId}/browser-audit?session=${sessionId}&shot=1`, 'verified shot uses lazy verified shot URL');

  // Clicking verified shot zooms using verified shot URL (ZERO /files/... fetch) and returns to timeline cleanly
  await page.locator('#ba-list .ba-shot img').first().click();
  await page.locator('[data-act="ba-shot-unzoom"]').waitFor({ state: 'visible' });
  const zoomedSrc = await page.locator('#pv .img img').getAttribute('src');
  assert.equal(zoomedSrc, `/api/instances/${instId}/browser-audit?session=${sessionId}&shot=1`, 'enlarged view uses verified shot URL');
  assert.equal(filesRequests.length, 0, 'zero unverified /files/ requests for v2 shots');
  await page.locator('[data-act="ba-shot-unzoom"]').click();
  await page.locator('#ba-list').waitFor({ state: 'visible' });

  // Verify override badge, dupKeys red pill, policy badge, bodyPreview + historical bodyShape, Stage-2 shot pill & reason, current CdpEntry fields, merged http_end error, and withheld tampered shot
  const listText = await page.locator('#ba-list').textContent() ?? '';
  assert.match(listText, /POST → DELETE/);
  assert.match(listText, /dupKeys/);
  assert.match(listText, /write_duplicate_json_keys/);
  assert.match(listText, /Shape:\s*formName:string, formServiceAction:string/, 'historical bodyShape renders when bodyPreview is absent');
  assert.match(listText, /Body:\s*\{"event":"page_view","form":"P0411_W0411A"\}/, 'bodyPreview renders on browser HTTP row');
  assert.match(listText, /Stage 2 \(allow\): systemone:allow pAllow=0\.940 conf=0\.880/, 'stage2 reason renders on browser HTTP row');
  assert.ok(await page.locator('#ba-list .ba-http .ba-pill', { hasText: 'shot #1' }).count() >= 1, 'browser HTTP row shows attached shot #N pill');
  assert.match(listText, /session:a1/);
  assert.match(listText, /bytes=256/);
  assert.match(listText, new RegExp(`sha256=${'d'.repeat(64)}`));
  assert.match(listText, /error:upstream_reset/);
  assert.match(listText, /incomplete/);
  assert.match(listText, /Shot tampered — image withheld/);

  // Filter chips: Writes | Blocked / Errors | Key | Shots | CDP | All
  await page.locator('[data-act="ba-filter"][data-filter="writes"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 2);
  assert.equal(await page.locator('#ba-list .ba-card').first().getAttribute('data-write'), '1');

  await page.locator('[data-act="ba-filter"][data-filter="blocked"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 1, 'late http_end error matches Blocked / Errors');

  await page.locator('[data-act="ba-filter"][data-filter="key"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 6, 'Key shows error GET, non-live eval CDP, writes, and shots');

  await page.locator('[data-act="ba-filter"][data-filter="shots"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 2);
  assert.equal(await page.locator('#ba-list .ba-card').first().getAttribute('data-kind'), 'shot');

  await page.locator('[data-act="ba-filter"][data-filter="cdp"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 1);
  assert.equal(await page.locator('#ba-list .ba-card').first().getAttribute('data-kind'), 'cdp');

  await page.locator('[data-act="ba-filter"][data-filter="all"]').click();
  assert.equal(await page.locator('#ba-list .ba-card').count(), 6);

  // Text filter narrows results live
  await page.locator('#ba-q').fill('P0411_W0411A');
  await page.waitForFunction(() => document.querySelectorAll('#ba-list .ba-card').length === 1);
  assert.equal(await page.locator('#ba-list .ba-card').count(), 1);

  // Close modal, switch back to Conversation tab, and verify historical execpolicy proposals render prose cleanly without legacy .ep-scope cards
  await page.keyboard.press('Escape');
  await page.locator('#log [data-act="audit"]').click();
  await page.locator('#conv .post').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#conv .ep-scope').count(), 0, 'legacy Approval scope card UI is removed');
  const convText = await page.locator('#conv').textContent() ?? '';
  assert.match(convText, /Approve sending Q4 pack\?/);
  assert.match(convText, /Approve deleting File A\?/);

  await page.close();
});

test('Browser Audit Timeline renders all CdpEntry fields and Key filter keeps non-live eval/nav/upload/tap entries while dropping routine CDP noise', async () => {
  const page = await browser.newPage();
  const me = 'alice@demo.test';
  const instId = 'inst-cdp';
  const sessionId = 'sess_cdp_v3';

  const auditPayload = {
    manifest: { version: 1, sessionId, openId: sessionId, inst: instId, run: 1, site: 'erp', openIndex: 1, email: me, file: 'browser/run 1 erp.jsonl', cdpFile: 'browser/run 1 erp.cdp.jsonl' },
    integrity: { ok: true, checked: 2, tampered: [], missing: [] },
    http: [],
    httpTotal: 0,
    cdp: [
      { n: 1, t: '2026-11-27T10:00:01Z', conn: 1, cdpSession: 'a1', method: 'Runtime.evaluate', bytes: 0, sha256: 'e'.repeat(64) },
      { n: 2, t: '2026-11-27T10:00:02Z', conn: 1, cdpSession: 'a1', method: 'Runtime.callFunctionOn', bytes: 128, sha256: 'f'.repeat(64) },
      { n: 3, t: '2026-11-27T10:00:03Z', conn: 1, cdpSession: 'a1', method: 'Page.navigate', url: 'https://erp.example.com/invoices?view=1' },
      { n: 4, t: '2026-11-27T10:00:04Z', conn: 1, cdpSession: 'a1', method: 'DOM.setFileInputFiles', files: ['/tmp/invoice.pdf', '/tmp/backup.csv'] },
      { n: 5, t: '2026-11-27T10:00:05Z', conn: 1, cdpSession: 'sid:0123456789abcdef', method: '_tap.oversized', innerMethod: 'Runtime.evaluate', bytes: 70000 },
      { n: 6, t: '2026-11-27T10:00:06Z', conn: 1, method: '_tap.unparsed', bytes: 42 },
      { n: 7, t: '2026-11-27T10:00:07Z', conn: 1, cdpSession: 'beef01', method: 'Target.sendMessageToTarget', depthLimited: true },
      { n: 8, t: '2026-11-27T10:00:08Z', conn: 2, cdpSession: 'drv1', method: 'Input.insertText', live: true },
      { n: 9, t: '2026-11-27T10:00:09Z', conn: 1, cdpSession: 'a1', method: 'Input.dispatchMouseEvent' },
      { n: 10, t: '2026-11-27T10:00:09.5Z', conn: 1, cdpSession: 'a1', method: 'DOM.setAttributeValue', severity: 'high', summary: 'attr=href', count: 3, ambiguous: true },
    ],
    cdpTotal: 10,
    cdpSummary: { n: 10, rec: '_tap.summary', t: '2026-11-27T10:00:10Z', methodCounts: { 'Runtime.evaluate': 1, 'Input.dispatchMouseEvent': 1 }, depthLimited: 1, droppedCdp: 0 },
    offset: 0,
    limit: 500,
    hasMore: false,
    shots: [],
  };

  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    const p = u.pathname;
    if (p === '/api/events') return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (p === '/me') return r.fulfill({ json: { email: me, name: 'Alice', role: 'admin', can: [], browsers: true, brand: {}, names: { [me]: 'Alice' } } });
    if (p === '/connections' || p === '/grants' || p === '/logins') return r.fulfill({ json: [] });
    if (p === '/logins/sites') return r.fulfill({ json: {} });
    if (p === '/api/status') return r.fulfill({ json: { refused: [] } });
    if (p === '/api') {
      return r.fulfill({
        json: [{
          id: 'w1', name: 'Finance', manage: true, owners: [me], members: [], archived: false, mine: true,
          grants: [], reads: [], readers: [], moved: [], agents: '',
          series: [{
            id: 's1', name: 'AP Close', single: false, archived: false, owner: me, ownerName: 'Alice',
            requests: [], wakes: [], notes: 0, noteNotices: [],
            instances: [{ id: instId, label: '2026-11', status: 'open', active: false, asks: [], owner: me, acted: [], cost: 0, outcomes: 0, recentOutcomes: 0, refused: [] }],
          }],
        }],
      });
    }
    if (p === `/api/instances/${instId}`) {
      return r.fulfill({
        json: {
          doc: { rev: 1, status: 'open', items: [] },
          log: [
            { seq: 1, at: '2026-11-27T10:00:10Z', by: 'server', op: 'browser', run: 1, site: 'erp', login: me, sessionId, requests: 0, writes: 0, blocked: 0, file: 'browser/run 1 erp.jsonl', cdpFile: 'browser/run 1 erp.cdp.jsonl' },
          ],
          standing: {},
          starts: true,
          run: null,
          queued: false,
          owner: { by: me, name: 'Alice', logins: [], ticked: [], epoch: 1, autonomous: false },
          previous: null,
          sums: {},
          waiting: [],
          staleProposals: [],
          noteStates: {},
          noteNotices: [],
          held: [],
        },
      });
    }
    if (p === `/api/instances/${instId}/trace`) return r.fulfill({ json: [] });
    if (p === `/api/instances/${instId}/browser-audit`) return r.fulfill({ json: auditPayload });
    return r.continue();
  });

  await page.goto(`${origin}/#/${instId}`);
  await page.locator('#log [data-act="audit"]').click();
  await page.locator('button[data-act="browser-audit"]').last().click();
  await page.locator('#ba-list').waitFor({ state: 'visible' });

  // All shows all 10 CDP entries with top-level CdpEntry and legacy v0.3.7 fields rendered
  assert.equal(await page.locator('#ba-list .ba-card[data-kind="cdp"]').count(), 10);
  const allText = await page.locator('#ba-list').textContent() ?? '';
  assert.match(allText, /bytes=0/);
  assert.match(allText, new RegExp(`sha256=${'e'.repeat(64)}`));
  assert.match(allText, /bytes=128/);
  assert.match(allText, new RegExp(`sha256=${'f'.repeat(64)}`));
  assert.match(allText, /https:\/\/erp\.example\.com\/invoices\?view=1/);
  assert.match(allText, /files=\["\/tmp\/invoice\.pdf","\/tmp\/backup\.csv"\]/);
  assert.match(allText, /inner:Runtime\.evaluate/);
  assert.match(allText, /session:sid:0123456789abcdef/);
  assert.match(allText, /oversized/);
  assert.match(allText, /bytes=70000/);
  assert.match(allText, /unparsed/);
  assert.match(allText, /bytes=42/);
  assert.match(allText, /session:beef01/);
  assert.match(allText, /depth limited/);
  assert.match(allText, /session:drv1/);
  assert.match(allText, /live control/);
  assert.match(allText, /attr=href/);
  assert.match(allText, /×3/);
  assert.match(allText, /ambiguous/);

  // Key filter keeps all 9 key CDP commands (7 non-live + 1 live + 1 legacy high-severity) and excludes routine Input.dispatchMouseEvent
  await page.locator('[data-act="ba-filter"][data-filter="key"]').click();
  assert.equal(await page.locator('#ba-list .ba-card[data-kind="cdp"]').count(), 9);
  const keyMethods = await page.locator('#ba-list .ba-card[data-kind="cdp"] code').allTextContents();
  assert.ok(!keyMethods.includes('Input.dispatchMouseEvent'), 'routine non-live CDP command filtered out by Key');
  for (const m of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.navigate', 'DOM.setFileInputFiles', '_tap.oversized', '_tap.unparsed', 'Target.sendMessageToTarget', 'Input.insertText', 'DOM.setAttributeValue']) {
    assert.ok(keyMethods.some(t => t === m), `Key filter must keep ${m}`);
  }

  // CDP filter shows all 10 again
  await page.locator('[data-act="ba-filter"][data-filter="cdp"]').click();
  assert.equal(await page.locator('#ba-list .ba-card[data-kind="cdp"]').count(), 10);

  await page.close();
});

test('Audit tab orders model calls by startedAt and screenshots by capturedAt, and renders "called <model>" wording', async () => {
  const page = await browser.newPage();
  const me = 'alice@demo.test';
  const instId = 'inst3';
  const sessionId = 'sess_order_1';

  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    const p = u.pathname;
    if (p === '/api/events') return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (p === '/me') return r.fulfill({ json: { email: me, name: 'Alice', role: 'admin', can: [], browsers: true, brand: {}, names: { [me]: 'Alice' } } });
    if (p === '/connections' || p === '/grants' || p === '/logins') return r.fulfill({ json: [] });
    if (p === '/logins/sites') return r.fulfill({ json: {} });
    if (p === '/api/status') return r.fulfill({ json: { refused: [] } });
    if (p === '/api') {
      return r.fulfill({
        json: [{
          id: 'w1', name: 'Finance', manage: true, owners: [me], members: [], archived: false, mine: true,
          grants: [], reads: [], readers: [], moved: [], agents: '',
          series: [{
            id: 's1', name: 'E1 Check', single: false, archived: false, owner: me, ownerName: 'Alice',
            requests: [], wakes: [], notes: 0, noteNotices: [],
            instances: [{ id: instId, label: '2026-12', status: 'open', active: false, asks: [], owner: me, acted: [], cost: 0, outcomes: 0, recentOutcomes: 0, refused: [] }],
          }],
        }],
      });
    }
    if (p === `/api/instances/${instId}`) {
      return r.fulfill({
        json: {
          doc: { rev: 1, status: 'open', items: [] },
          log: [
            { seq: 1, at: '2026-12-11T10:00:00.000Z', by: me, op: 'create' },
            { seq: 2, at: '2026-12-11T10:00:01.000Z', by: 'server', op: 'run', run: 1, runner: me },
            // Model call finished + logged at :05.500Z AFTER Pi stamped the tool call at :05.000Z, but startedAt was :02.000Z.
            { seq: 3, at: '2026-12-11T10:00:05.500Z', startedAt: '2026-12-11T10:00:02.000Z', by: 'agent', op: 'call', run: 1, name: 'openrouter', method: 'POST', path: '/api/v1/messages', status: 200, bytes: 500, model: 'anthropic/claude-opus-5.5', cost: 0.0073 },
            // Shot was captured at :08.000Z during script execution, but drained & appended at :12.000Z AFTER Pi read the screenshot at :10.000Z.
            { seq: 4, at: '2026-12-11T10:00:12.000Z', capturedAt: '2026-12-11T10:00:08.000Z', by: 'server', op: 'shot', run: 1, site: 'e1', file: 'browser/run 1 e1 s1.jpg', sessionId, shotSeq: 1, trigger: 'nav' },
            { seq: 5, at: '2026-12-11T10:00:13.000Z', by: 'server', op: 'browser', run: 1, site: 'e1', login: me, sessionId, requests: 1, writes: 0, blocked: 0, shots: 1, file: 'browser/run 1 e1.jsonl' },
            // Legacy call without startedAt still falls back cleanly to e.at.
            { seq: 6, at: '2026-12-11T10:00:14.000Z', by: 'agent', op: 'call', run: 1, name: 'openrouter', method: 'POST', path: '/api/v1/messages', status: 200, bytes: 400, model: 'anthropic/claude-opus-5.5', cost: 0.005 },
            // Answered pre-flight send (seq 7 matched by call seq 8 sent:7) is suppressed; genuinely unanswered send (seq 9) stays visible.
            { seq: 7, at: '2026-12-11T10:00:14.200Z', by: 'agent', op: 'send', run: 1, name: 'erp', method: 'POST', path: '/AP/answered' },
            { seq: 8, at: '2026-12-11T10:00:14.500Z', startedAt: '2026-12-11T10:00:14.100Z', sent: 7, by: 'agent', op: 'call', run: 1, name: 'erp', method: 'POST', path: '/AP/answered', status: 200, bytes: 12 },
            { seq: 9, at: '2026-12-11T10:00:14.800Z', by: 'agent', op: 'send', run: 1, name: 'erp', method: 'POST', path: '/AP/unanswered' },
          ],
          standing: {},
          starts: true,
          run: null,
          queued: false,
          owner: { by: me, name: 'Alice', logins: [], ticked: [], epoch: 1, autonomous: true },
          previous: null,
          sums: {},
          waiting: [],
          staleProposals: [],
          noteStates: {},
          noteNotices: [],
          held: [],
        },
      });
    }
    if (p === `/api/instances/${instId}/trace`) {
      return r.fulfill({
        json: [
          { kind: 'bash', at: '2026-12-11T10:00:05.000Z', text: 'python3 e1_check.py', result: 'ok', lines: 1 },
          { kind: 'read', at: '2026-12-11T10:00:10.000Z', text: 'e1_check.png', result: 'image', lines: 1 },
          { kind: 'say', at: '2026-12-11T10:00:15.000Z', text: 'E1 looks accessible.' },
        ],
      });
    }
    return r.continue();
  });

  await page.goto(`${origin}/#/${instId}`);
  await page.locator('#log [data-act="audit"]').click();
  await page.locator('#audit .e').first().waitFor({ state: 'visible' });

  const texts = await page.locator('#audit .e').allTextContents();
  const idx = (re: RegExp) => texts.findIndex(t => re.test(t));

  assert.ok(texts.some(t => /Your agent called anthropic\/claude-opus-5\.5/.test(t)), 'model calls render "called" wording');
  assert.equal(texts.some(t => /asked anthropic\/claude-opus-5\.5/.test(t)), false, 'old "asked" wording is removed');

  const iRun = idx(/Run 1 started/);
  const iCall1 = idx(/called anthropic\/claude-opus-5\.5 · \$0\.0073/);
  const iBash = idx(/Ran python3 e1_check\.py/);
  const iShot = idx(/Verified screenshot #1/);
  const iRead = idx(/Read e1_check\.png/);
  const iCall2 = idx(/called anthropic\/claude-opus-5\.5 · \$0\.0050/);
  const iSay = idx(/E1 looks accessible/);

  assert.ok(iRun >= 0 && iCall1 > iRun, 'first model call follows Run 1 started');
  assert.ok(iCall1 < iBash, `model call (${iCall1}) sorts before its tool call (${iBash}) via startedAt`);
  assert.ok(iBash < iShot, `screenshot (${iShot}) sorts after script start (${iBash})`);
  assert.ok(iShot < iRead, `screenshot (${iShot}) sorts before Read (${iRead}) via capturedAt instead of drain at`);
  assert.ok(iRead < iCall2 && iCall2 < iSay, 'legacy call without startedAt still sorts cleanly by at');
  assert.equal(texts.some(t => /\/AP\/answered.*with no answer logged/.test(t)), false, 'answered send row is suppressed when matched by call.sent');
  assert.ok(texts.some(t => /called erp: POST \/AP\/answered/.test(t)), 'completed call for answered send still renders');
  assert.ok(texts.some(t => /\/AP\/unanswered.*with no answer logged/.test(t)), 'genuinely unanswered send still renders "with no answer logged"');

  await page.close();
});
