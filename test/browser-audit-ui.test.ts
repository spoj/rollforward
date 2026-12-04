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
      policySummary: { mode: 'observe', totalWrites: 1, allow: 0, deny: 0, escalate: 0, requireApproval: 1, flagged: [{ n: 2, op: 'formservice:W', ruleId: 'e1_ais_write', action: 'requireApproval' }] },
    },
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
        actions: [{ family: 'e1-ais', op: 'formservice:W', resource: 'P0411_W0411A', coverage: 'complete' }],
        bodyShape: { formName: 'string', formServiceAction: 'string' },
        dupKeys: true,
        policy: { decisionId: 'd1', mode: 'observe', action: 'requireApproval', ruleId: 'e1_ais_write', policyVersion: 'v1' },
      },
      {
        n: 3, t: '2026-11-27T10:00:03.500Z', method: 'POST', effectiveMethod: 'POST', isWrite: true, status: 204,
        url: 'https://erp.example.com/api/telemetry',
        actions: [{ family: 'rest', op: 'POST', resource: '/api/telemetry', coverage: 'complete' }],
        policy: {
          decisionId: 'd2', mode: 'observe', action: 'escalate', ruleId: 'write_escalate',
          stage2: { action: 'allow', reason: 'fastpath:allow eff=6.0', model: 'typesafe/jev-1.14', cached: true, dedupOf: 'd0' },
        },
      },
    ],
    httpTotal: 3,
    cdp: [
      { n: 1, t: '2026-11-27T10:00:02Z', conn: 1, method: 'Runtime.callFunctionOn', severity: 'high', summary: { exprLen: 256 } },
    ],
    cdpTotal: 1,
    cdpSummary: { n: 2, rec: '_tap.summary', t: '2026-11-27T10:00:05Z', methodCounts: { 'Runtime.callFunctionOn': 1 } },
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
                decisionId: 'dec-cached', mode: 'enforce', action: 'escalate', ruleId: 'write_escalate',
                stage2: { action: 'allow', reason: 'fastpath:allow eff=7.0', model: 'typesafe/jev-1.14', cached: true, dedupOf: 'dec-prev' },
              },
            },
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
  assert.match(auditFeedText, /stage2: allow/);
  assert.match(auditFeedText, /Copy matches monthly close/);
  assert.match(auditFeedText, /fastpath:allow eff=7\.0/);
  assert.ok(await page.locator('#audit .ba-pill', { hasText: 'cached' }).count() >= 1, 'instance call row shows cached pill');
  assert.equal(await page.locator('#log img[src*="/files/"]').count(), 0, 'v2 shot event in instance feed must NOT load unverified /files/ image');
  await btn.click();

  const dialog = page.locator('#pv');
  await dialog.waitFor({ state: 'visible' });
  await page.locator('.ba-integ.ok').waitFor({ state: 'visible' });
  assert.match(await page.locator('.ba-integ.ok').textContent() ?? '', /Host manifest verified \(3 files\)/);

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

  // Verify override badge, dupKeys red pill, policy badge, high-severity CDP pill, merged http_end error, and withheld tampered shot
  const listText = await page.locator('#ba-list').textContent() ?? '';
  assert.match(listText, /POST → DELETE/);
  assert.match(listText, /formservice:W/);
  assert.match(listText, /dupKeys/);
  assert.match(listText, /e1_ais_write/);
  assert.ok(await page.locator('#ba-list .ba-pill', { hasText: 'cached' }).count() >= 1, 'browser audit row shows cached pill');
  assert.match(listText, /high severity/);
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
  assert.equal(await page.locator('#ba-list .ba-card').count(), 6, 'Key shows error GET, high-sev CDP, writes, and shots');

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
  assert.equal(await page.locator('#ba-list .ba-card').count(), 1);

  // Close modal, switch back to Conversation tab, and verify verbatim HTML-escaped execpolicy scopes render on proposal cards!
  await page.keyboard.press('Escape');
  await page.locator('#log [data-act="audit"]').click();
  await page.locator('.ep-scope').first().waitFor({ state: 'visible' });
  const allScopesText = (await page.locator('.ep-scope').allTextContents()).join('\n');
  assert.match(allScopesText, /Approval scope/);
  assert.match(allScopesText, /graph:sendMail/);
  assert.match(allScopesText, /partner\.test/);
  assert.match(allScopesText, /Mail approval binds recipient domains and use count only/);
  assert.match(allScopesText, /\/v1\.0\/drives\/d1\/items\/01BYE5RZ6QN3K4L8M9N2P5Q7/, 'verbatim unredacted target rendered on card');
  assert.match(allScopesText, /DELETE FROM staging WHERE id = :id/, 'verbatim SQL rendered on card');
  assert.match(allScopesText, /"value":"42"/, 'verbatim SQL parameters rendered on card');
  assert.match(allScopesText, /IDs:\s*\["id-1","id-2"\]/, 'unambiguous JSON DeleteByIds IDs rendered on card');
  assert.match(allScopesText, /Max uses:\s*1/);

  await page.close();
});
