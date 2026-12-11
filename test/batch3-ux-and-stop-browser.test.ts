import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const repoRoot = join(import.meta.dirname, '..');

test('Backend Batch 3: POST /runs/:id/:site/close closes only that browser while keeping run alive, enforces authz, and /api/instances exposes run.sent & run.startedAt', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-batch3-be-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { createServer as createHttp } from 'node:http';
      import { createServer as createNet } from 'node:net';
      import { mkdirSync } from 'node:fs';
      import { idp } from './test/idp.ts';

      const root = ${JSON.stringify(root)};
      const alice = 'alice@demo.test', bob = 'bob@demo.test', outsider = 'out@demo.test';
      const entra = await idp();

      // Stand-in browser service tracking opens, seals, and deletes
      const closedSessions = [];
      const browserSrv = createHttp(async (req, res) => {
        const u = new URL(req.url, 'http://browser.test'), path = u.pathname;
        if (req.method === 'GET' && path === '/capabilities') {
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.4.1', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true }));
        }
        if (req.method === 'GET' && path === '/sessions') {
          return res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
        }
        if (req.method === 'POST' && path === '/v4/sessions') {
          return res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
            id: 's-close-1', seal: '/sessions/s-close-1/seal', logV2: '/sessions/s-close-1/log', cdpLog: '/sessions/s-close-1/cdp-log',
          }));
        }
        if (req.method === 'POST' && path.endsWith('/seal')) {
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            sealed: true, state: { cookies: [{ name: 'sid', value: 'fresh', domain: 'e1.example.com', path: '/', expires: -1 }], origins: [] },
            logCursor: 0, cdpCursor: 0, shotCursor: 0, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 },
          }));
        }
        if (req.method === 'GET' && path.endsWith('/log')) {
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ oldestCursor: 0, nextCursor: 0, hasMore: false, dropped: 0, entries: [] }));
        }
        if (req.method === 'DELETE' && path.startsWith('/sessions/')) {
          closedSessions.push(path.split('/')[2]);
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deleted: true }));
        }
        res.writeHead(404).end('{}');
      });
      await new Promise(ok => browserSrv.listen(0, '127.0.0.1', ok));
      const browserUrl = 'http://127.0.0.1:' + browserSrv.address().port;

      const probe = createNet();
      await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
      const port = probe.address().port, base = 'http://127.0.0.1:' + port;
      await new Promise(ok => probe.close(ok));

      Object.assign(process.env, entra.env(base), {
        RF_ADMINS: alice, RF_HOST: '127.0.0.1', RF_MAX_RUNS: '4', RF_MIN_FREE_GB: '0',
        RF_SCRATCH: root + '/scratch', RF_BROWSER_URL: browserUrl,
      });
      for (const name of ['RF_TUNNEL_URL', 'OPENROUTER_API_KEY', 'EXA_API_KEY']) delete process.env[name];

      const runner = await import('./src/runner.ts');
      const authEntra = await import('./src/entra.ts');
      const turned = Promise.withResolvers(), settled = Promise.withResolvers();
      let interrupted = false;
      mock.module('./src/entra.ts', { namedExports: { ...authEntra, confirm: async () => {} } });
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async ({ onEvent }) => ({
            turn: async text => {
              onEvent({ type: 'message_start', message: { role: 'user', content: text } });
              turned.resolve();
              return { settled: settled.promise };
            },
            steer: async () => {},
            interrupt: async () => { interrupted = true; settled.resolve({ aborted: true }); },
            stop: async () => {},
          }),
        },
      });

      const { initSystem, saveTree, writeJson } = await import('./src/system.ts');
      const { openStore, createInstance } = await import('./src/store.ts');
      const { ownSeries } = await import('./test/owner-fixture.ts');
      const { saveLogin } = await import('./src/logins.ts');
      const { seedCatalogSites } = await import('./test/catalog-fixture.ts');
      initSystem(root);
      openStore(root);
      saveTree({
        workspaces: { w: { name: 'Work', owners: [alice], members: [bob] } },
        series: { s1: { name: 'Close', workspace: 'w' } },
      });
      writeJson('users.json', { [alice]: { role: 'admin', name: 'Alice' }, [bob]: { role: 'user', name: 'Bob' }, [outsider]: { role: 'user', name: 'Out' } });
      seedCatalogSites({ e1: { url: 'https://e1.example.com/', hosts: [], writeback: true } });
      saveLogin(alice, { id: 'web:e1', kind: 'website', name: 'E1', site: 'e1', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:e1', name: 'E1' }] },
        JSON.stringify({ cookies: [{ name: 'sid', value: 'old', domain: 'e1.example.com', path: '/' }], origins: [] }));
      writeJson('grants.json', { g1: { workspace: 'w', person: alice, site: 'e1', catalogSite: 'e1', reason: 'test', at: '', state: 'approved' } });
      mkdirSync(root + '/series/s1', { recursive: true });
      ownSeries('s1', alice, ['web:e1'], true);

      process.argv = [process.execPath, 'src/server.ts', root, String(port)];
      const ready = Promise.withResolvers();
      mock.method(console, 'log', line => { if (String(line).startsWith('rollforward on')) ready.resolve(); });
      await import('./src/server.ts');
      await ready.promise;

      const cookieOf = async who => (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session=')).split(';')[0];
      const [cAlice, cBob, cOut] = await Promise.all([cookieOf(alice), cookieOf(bob), cookieOf(outsider)]);

      const { active, kick } = await import('./src/waker.ts');
      const { Browsers } = await import('./src/browsers.ts');
      const inst = createInstance('s1', 'RunTest', alice);
      const c1 = inst.append(alice, 'comment', { thread: 'c2', text: 'Please open e1' });
      kick(inst);
      await turned.promise;

      const run = active.get(inst.id);
      assert.ok(run, 'run is active');
      run.browsers = new Browsers(inst, run.n);
      await run.browsers.browser('e1');

      // 1. /api/instances/:id exposes run.sent, run.startedAt, and browsers=['e1']
      const detail = await (await fetch(base + '/api/instances/' + inst.id, { headers: { cookie: cAlice } })).json();
      assert.equal(detail.run.n, 1);
      assert.equal(detail.run.sent, c1.seq);
      assert.ok(typeof detail.run.startedAt === 'string' && detail.run.startedAt.length > 0);
      assert.deepEqual(detail.run.browsers, ['e1']);

      // 2. Non-owner member (Bob) gets 403 and outsider gets 404 (privacy-preserving mustSee) on POST /runs/:id/e1/close
      assert.equal((await fetch(base + '/runs/' + inst.id + '/e1/close', { method: 'POST', headers: { cookie: cBob } })).status, 403);
      assert.equal((await fetch(base + '/runs/' + inst.id + '/e1/close', { method: 'POST', headers: { cookie: cOut } })).status, 404);
      // Missing browser site gets 404
      assert.equal((await fetch(base + '/runs/' + inst.id + '/missing/close', { method: 'POST', headers: { cookie: cAlice } })).status, 404);

      // 3. Owner (Alice) stops browser -> 200 OK, browser closes & publishes audit attributed to Alice, run stays alive!
      const closeRes = await fetch(base + '/runs/' + inst.id + '/e1/close', { method: 'POST', headers: { cookie: cAlice } });
      assert.equal(closeRes.status, 200);
      assert.deepEqual(closedSessions, ['s-close-1']);
      assert.equal(active.has(inst.id), true, 'agent run continues alive after Stop browser');
      assert.equal(interrupted, false, 'Stop browser never calls run.interrupt()');
      assert.equal(inst.log.some(e => e.op === 'interrupt'), false);
      const browserLog = inst.log.find(e => e.op === 'browser' && !e.action && e.site === 'e1');
      assert.ok(browserLog, 'browser audit entry published on close');
      assert.equal(browserLog.by, alice, 'browser close attributed to stopping user');

      // 4. Subsequent /delta reports browsers=[] while run is still active
      const delta = await (await fetch(base + '/api/instances/' + inst.id + '/delta?afterCount=0&docRev=' + inst.doc.rev, { headers: { cookie: cAlice } })).json();
      assert.equal(delta.run.n, 1);
      assert.equal(delta.run.sent, c1.seq);
      assert.deepEqual(delta.run.browsers, []);

      // 5. Mid-run follow-up comment triggers flush(a), advances a.sent, and emits a changes event so SSE clears stale queued pills
      const { changes } = await import('./src/system.ts');
      const emitted = [];
      const onChange = id => emitted.push(id);
      changes.on('change', onChange);
      const c2 = inst.append(alice, 'comment', { thread: 'c2', text: 'Follow-up mid-run steer' });
      const beforeFlush = emitted.length;
      kick(inst);
      for (let k = 0; k < 50 && run.sent < c2.seq; k++) await new Promise(r => setTimeout(r, 20));
      changes.off('change', onChange);
      assert.equal(run.sent, c2.seq, 'flush(a) advanced a.sent to follow-up comment');
      assert.ok(emitted.slice(beforeFlush).includes(inst.id), 'flush(a) emitted changes event when a.sent advanced');

      settled.resolve({ aborted: false });
      for (let k = 0; k < 50 && active.has(inst.id); k++) await new Promise(r => setTimeout(r, 20));
      browserSrv.close();
      entra.close();
      process.exit(0);
    `], { cwd: repoRoot, timeout: 25_000, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    assert.fail(`${(e as { stdout?: string }).stdout ?? ''}\n${(e as { stderr?: string }).stderr ?? ''}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Frontend Batch 3 UX: live status, stale spinner clear via run.sent, 2-click Interrupt, 1-click Approve + note, stripped Timeline quotes, collapsed silent runs, compact composer, quiet latest-run cue, local-only Pending suppression, direct hash nav sidebar sync, and Reddit-style hover timestamps', async t => {
  const html = readFileSync(join(repoRoot, 'web/index.html'), 'utf8');
  const css = readFileSync(join(repoRoot, 'web/css/layout.css'), 'utf8');
  const theme = readFileSync(join(repoRoot, 'web/css/theme-default.css'), 'utf8');
  const srv = createServer((req, res) => {
    const p = new URL(req.url!, 'http://127.0.0.1').pathname;
    if (p === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    if (p === '/css/layout.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(css);
    if (p === '/css/theme.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(theme);
    if (p === '/api/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':\n\n'); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  const owner = 'matthew@demo.test';
  const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
  const movedAt = '2026-12-10T08:30:00Z';
  const treePayload = [
    {
      id: 'w1', name: 'Treasury', mine: true, manage: true, owners: [owner], members: [], readers: [], grants: [],
      moved: [{ name: 'Old Series', to: 'Archive', at: movedAt }],
      series: [{
        id: 's1', name: 'Cash Sweep', owner, consent: { by: owner, workspace: 'w1', logins: [], autonomous: true },
        wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [{
          id: 'i1', label: '2026-12-11', status: 'open', owner, active: '2026-12-11T09:00:00Z',
          unread: false, running: true, queued: false, asks: [], wakes: [],
        }],
      }],
    },
    {
      id: 'w2', name: 'Accounting', mine: true, manage: true, owners: [owner], members: [], readers: [], grants: [],
      moved: [],
      series: [{
        id: 's2', name: 'Bank Rec', owner, consent: { by: owner, workspace: 'w2', logins: [], autonomous: true },
        wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [{
          id: 'i2', label: 'Dec-2026', status: 'open', owner, active: '2026-12-11T08:00:00Z',
          unread: false, running: false, queued: false, asks: [], wakes: [],
        }],
      }],
    },
  ];

  let activeRun: Record<string, unknown> | null = {
    n: 4, cost: 0.12, startedAt, sent: 11, browsers: ['e1link'], browserIds: { e1link: 'b4' }, yours: ['e1link'],
  };
  let interruptPosts = 0;
  const messagesPosted: Record<string, unknown>[] = [];

  const detailI1 = () => ({
    delta: true,
    doc: {
      rev: 5, status: 'open',
      items: [
        { id: 'out-old', kind: 'output', name: 'Old local summary', file: 'working/old.md', destination: 'stays here' },
        { id: 'out-new', kind: 'output', name: 'Fresh bank file', file: 'working/fresh.xlsx', destination: 'E1Link / Upload' },
      ],
    },
    log: [
      { seq: 1, at: '2026-12-11T07:00:00Z', by: owner, op: 'create' },
      { seq: 2, at: '2026-12-11T07:01:00Z', by: 'server', op: 'run', run: 1, runner: owner },
      { seq: 3, at: '2026-12-11T07:02:00Z', by: 'agent', op: 'point', item: 'out-old', file: 'working/old.md' },
      { seq: 4, at: '2026-12-11T07:03:00Z', by: 'server', op: 'done', run: 1, aborted: false, seen: 1, cost: 0.05 },
      { seq: 5, at: '2026-12-11T07:10:00Z', by: 'server', op: 'run', run: 2, runner: owner },
      { seq: 6, at: '2026-12-11T07:11:00Z', by: 'server', op: 'done', run: 2, aborted: false, seen: 1, cost: 0.04 },
      { seq: 7, at: '2026-12-11T07:20:00Z', by: 'server', op: 'run', run: 3, runner: owner },
      { seq: 8, at: '2026-12-11T07:21:00Z', by: 'server', op: 'done', run: 3, aborted: false, seen: 1, cost: 0.03 },
      { seq: 9, at: '2026-12-11T08:00:00Z', by: 'agent', op: 'comment', thread: 'c9', text: '## Ready: see [proposal_20261211%201600.md](working/proposal_20261211%201600.md) for details' },
      { seq: 10, at: '2026-12-11T08:01:00Z', by: owner, op: 'comment', thread: 'c9', parent: 9, text: 'Looks good, proceed' },
      { seq: 11, at: '2026-12-11T08:02:00Z', by: owner, op: 'comment', thread: 'c11', text: 'Already picked up by run 4' },
      { seq: 12, at: startedAt, by: 'server', op: 'run', run: 4, runner: owner },
      { seq: 13, at: startedAt, by: 'agent', op: 'point', item: 'out-new', file: 'working/fresh.xlsx' },
      { seq: 14, at: startedAt, by: owner, op: 'comment', thread: 'c14', text: 'Sent after run.sent' },
    ],
    standing: { 10: 'runner', 11: 'runner', 14: 'runner' },
    starts: true,
    run: activeRun,
    queued: false,
    owner: { by: owner, epoch: 1, since: '2026-12-01T00:00:00Z', consent: { by: owner, workspace: 'w1', logins: [], autonomous: true }, logins: [], ticked: [] },
    previous: null,
    sums: { 'out-old': 'a', 'out-new': 'b' },
    waiting: [],
    decidableProposals: [],
    answerableAsks: [],
    dismissibleAsks: [],
    noteStates: {},
    noteNotices: [],
    held: [],
    summary: treePayload[0].series[0].instances[0],
  });

  const detailI2 = {
    delta: true,
    doc: { rev: 2, status: 'open', items: [] },
    log: [
      { seq: 1, at: '2026-12-11T07:00:00Z', by: owner, op: 'create' },
      { seq: 2, at: '2026-12-11T08:00:00Z', by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', text: 'Send [batch%201.csv](working/batch%201.csv) to bank?' },
    ],
    standing: {},
    starts: true,
    run: null,
    queued: false,
    owner: { by: owner, epoch: 1, since: '2026-12-01T00:00:00Z', consent: { by: owner, workspace: 'w2', logins: [], autonomous: true }, logins: [], ticked: [] },
    previous: null,
    sums: {},
    waiting: [{ who: owner, seq: 2 }],
    decidableProposals: [2],
    answerableAsks: [],
    dismissibleAsks: [2],
    noteStates: {},
    noteNotices: [],
    held: [],
    summary: treePayload[1].series[0].instances[0],
  };

  await page.route(u => u.pathname !== '/api/events', async r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/me') return r.fulfill({ json: { email: owner, name: 'Matthew Wong', role: 'admin', can: ['create'], names: { [owner]: 'Matthew Wong' }, brand: {}, browsers: true } });
    if (u.pathname === '/api') return r.fulfill({ json: treePayload });
    if (u.pathname === '/logins') return r.fulfill({ json: [] });
    if (u.pathname === '/api/instances/i1') return r.fulfill({ json: detailI1() });
    if (u.pathname === '/api/instances/i1/delta') return r.fulfill({ json: { reset: true } });
    if (u.pathname === '/api/instances/i1/interrupt' && r.request().method() === 'POST') {
      interruptPosts++;
      activeRun = null;
      return r.fulfill({ body: 'ok' });
    }
    if (u.pathname === '/api/instances/i2') return r.fulfill({ json: detailI2 });
    if (u.pathname === '/api/instances/i2/delta') return r.fulfill({ json: { reset: true } });
    if (u.pathname === '/api/messages' && r.request().method() === 'POST') {
      const body = JSON.parse(r.request().postData() || '{}');
      messagesPosted.push(body);
      if (body.how === 'approve') {
        detailI2.log.push({ seq: 3, at: new Date().toISOString(), by: owner, op: 'signoff', on: 2, thread: 'c2', text: body.text || '', commit: 'abcdef1' } as any);
        detailI2.waiting = [];
        detailI2.decidableProposals = [];
      }
      return r.fulfill({ json: { ok: true } });
    }
    return r.continue();
  });

  await page.goto(`${baseUrl}/#/i1`);
  await page.waitForSelector('#conv .thread[data-thread="c11"]');

  // 1. Minimal live status in bar & conversation footer + hover exact timestamp
  const barLive = page.locator('#bar .live-status');
  assert.match(await barLive.innerText(), /Working · 4m · e1link/);
  assert.match((await barLive.getAttribute('title')) ?? '', /Run 4 started/);
  assert.match(await page.locator('#conv .conv-live').innerText(), /Working · 4m · e1link/);

  // 2. Stale "the agent picks it up next" cleared for c11 (seq 11 <= run.sent 11), kept for c14 (seq 14 > 11)
  assert.doesNotMatch(await page.locator('#conv .thread[data-thread="c11"]').innerText(), /picks it up next/);
  assert.match(await page.locator('#conv .thread[data-thread="c14"]').innerText(), /picks it up next/);

  // 3. Consecutive silent runs (Runs 1–3) collapsed into one expandable chip with hover range
  const rg = page.locator('#conv details.run-group[data-key="rg1-3"]');
  assert.equal(await rg.count(), 1);
  assert.match(await rg.locator('> summary').innerText(), /Runs 1–3 · 3 runs · \$0\.12/);
  assert.match((await rg.locator('> summary').getAttribute('title')) ?? '', /Runs 1–3:/);

  // 4. Timeline reply-quote strips raw Markdown heading & [file](working/...) URL
  await page.click('#lh .view-seg button[data-act="conv-view"]');
  const quoteText = await page.locator('#conv .post[data-seq="10"] a.up').innerText();
  assert.doesNotMatch(quoteText, /working\/|##|%20/);
  assert.match(quoteText, /proposal_20261211 1600\.md/);
  await page.click('#lh .view-seg button[data-act="conv-view"]');

  // 5. Outputs clarity: whisper-quiet .latest-run on Run 4 output only, and local-only 'stays here' suppresses Pending
  assert.equal(await page.locator('#outs .tile[data-item="out-new"].latest-run').count(), 1);
  assert.equal(await page.locator('#outs .tile[data-item="out-old"].latest-run').count(), 0);
  assert.equal(await page.locator('#outs .tile[data-item="out-old"] .tile-st.pending').count(), 0, 'stays here suppresses misleading Pending');
  assert.equal(await page.locator('#outs .tile[data-item="out-new"] .tile-st.pending').count(), 1, 'real external destination keeps Pending');

  // 6. Inline 2-click confirm on Interrupt (1st click arms, 2nd click posts)
  await page.click('#bar [data-act="interrupt"]');
  assert.equal(interruptPosts, 0, 'first click only arms inline confirmation');
  assert.equal(await page.locator('#bar [data-act="interrupt"][data-confirm="1"]').innerText(), 'Confirm stop?');
  await page.click('#bar [data-act="interrupt"][data-confirm="1"]');
  await page.waitForFunction(() => !document.querySelector('#bar .live-status'));
  assert.equal(interruptPosts, 1, 'second click executes interrupt');

  // 7. Hover timestamps on sidebar .age and moved rows
  const movedTitle = await page.locator('#tree .row.wake .n').getAttribute('title');
  assert.match(movedTitle ?? '', /2026-12-10T08:30:00Z/);
  const ageTitle = await page.locator('#tree a.row.inst[href="#/i1"] .age').getAttribute('title');
  assert.equal(ageTitle, null); // running spinner on i1; check non-running i2 after hash nav!

  // 8. Direct hash navigation to collapsed workspace w2 expands w2/s2 and highlights i2 immediately!
  await page.evaluate(() => { location.hash = '#/i2'; });
  await page.waitForSelector('#tree a.row.inst.on[href="#/i2"]');
  assert.equal(await page.locator('#tree .row.ws.on a[href="#/w2"]').count(), 1, 'sidebar switched active workspace to w2');
  assert.match((await page.locator('#tree a.row.inst[href="#/i2"] .age').getAttribute('title')) ?? '', /2026-12-11T08:00:00Z/);

  // 9. #needs deduplicated when drawer open, AND 1-click Approve works in one click!
  assert.equal(await page.locator('#needs .needs-jump').count(), 1);
  assert.equal(await page.locator('#needs [data-mode="approve"]').count(), 0);
  await page.click('#conv .post[data-seq="2"] > .pa [data-act="approve"]');
  await page.waitForSelector('#conv .post:has-text("Approved")');
  assert.deepEqual(messagesPosted[0], { instance: 'i2', id: 'c2', how: 'approve', text: '' });

  // 10. Compact composer: attach file updates .attach-cnt and posting shows immediate Queued feedback
  await page.setInputFiles('#newfiles', { name: 'doc.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  assert.equal(await page.locator('.compose .attach-cnt').innerText(), '1 file');
  await page.fill('#newcomment', 'Check this please');
  // Mock attach route for doc.txt
  await page.route('**/api/instances/i2/attach*', r => r.fulfill({ json: { file: 'upload/doc.txt' } }));
  await page.click('.compose [data-act="comment"]');
  await page.waitForSelector('#conv .conv-live:has-text("Queued")');
  assert.equal(await page.locator('#bar .state').innerText(), '⧗ Queued');

  // 11. 420px default drawer width on 1440px viewport
  const logWidth = await page.locator('#log').evaluate(el => Math.round(el.getBoundingClientRect().width));
  assert.equal(logWidth, 420);

  assert.deepEqual(pageErrors, []);
});

test('Frontend Batch 3 Audit regressions: #find preserves active highlight, clear-on keeps drafts/thumbs/height, plainQuote keeps underscores, aborted runs stay ungrouped, scoped confirmInterrupt, justQueued bail clear, non-sticky player, pendingDecisions across SSE, and navigateToHash rollback on 500', async t => {
  const html = readFileSync(join(repoRoot, 'web/index.html'), 'utf8');
  const css = readFileSync(join(repoRoot, 'web/css/layout.css'), 'utf8');
  const theme = readFileSync(join(repoRoot, 'web/css/theme-default.css'), 'utf8');
  let sseRes: import('node:http').ServerResponse | null = null;
  const srv = createServer((req, res) => {
    const p = new URL(req.url!, 'http://127.0.0.1').pathname;
    if (p === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    if (p === '/css/layout.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(css);
    if (p === '/css/theme.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(theme);
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(':\n\n');
      sseRes = res;
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { sseRes?.end(); srv.close(); });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  const owner = 'matthew@demo.test';
  const startedAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const treePayload = [
    {
      id: 'w1', name: 'Workspace A', mine: true, manage: true, archived: false, owners: [owner], members: [], readers: [], grants: [], moved: [],
      series: [{
        id: 's1', name: 'Series Alpha', single: false, owner, archived: false, consent: { by: owner, workspace: 'w1', logins: [], autonomous: true }, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [
          { id: 'i1', label: 'Alpha Active', status: 'open', rev: 1, running: true, queued: false, asks: [], wakes: [], owner, cost: 0.1, created: '2026-12-10T01:00:00Z', active: '2026-12-11T09:00:00Z', unread: false, outcomes: 0, notes: 0 },
          { id: 'i3', label: 'Alpha Idle', status: 'open', rev: 1, running: false, queued: false, asks: [{ who: owner, kind: 'proposal', seq: 2 }], wakes: [], owner, cost: 0.1, created: '2026-12-10T01:00:00Z', active: '2026-12-11T09:00:00Z', unread: false, outcomes: 0, notes: 0 },
        ],
      }],
    },
    {
      id: 'w2', name: 'Workspace Fail', mine: true, manage: true, archived: false, owners: [owner], members: [], readers: [], grants: [], moved: [],
      series: [{
        id: 's2', name: 'Series Fail', single: false, owner, archived: false, consent: { by: owner, workspace: 'w2', logins: [], autonomous: true }, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [
          { id: 'i-closed-err', label: 'Closed Broken', status: 'closed', rev: 1, running: false, queued: false, asks: [], wakes: [], owner, cost: 0, created: '2026-12-10T01:00:00Z', active: '2026-12-11T08:00:00Z', unread: false, outcomes: 0, notes: 0 },
        ],
      }],
    },
  ];
  const detailI1: any = {
    doc: { rev: 1, status: 'open', items: [{ id: 'item-1', kind: 'input', name: 'gross_margin_report.xlsx', file: 'upload/gross_margin_report.xlsx', headline: '' }] },
    log: [
      { seq: 1, at: '2026-12-11T08:00:00Z', by: owner, op: 'create' },
      { seq: 2, at: '2026-12-11T08:01:00Z', by: 'agent', op: 'run', run: 1 },
      { seq: 3, at: '2026-12-11T08:01:10Z', by: 'agent', op: 'done', run: 1, cost: 0.02, ms: 10000, aborted: true },
      { seq: 4, at: '2026-12-11T08:02:00Z', by: 'agent', op: 'run', run: 2 },
      { seq: 5, at: '2026-12-11T08:02:10Z', by: 'agent', op: 'done', run: 2, cost: 0.03, ms: 10000 },
      { seq: 6, at: '2026-12-11T08:03:00Z', by: 'agent', op: 'comment', thread: 'c6', text: 'Updated **gross_margin_report_2026.xlsx** and [final_v2_file.csv](working/final_v2_file.csv)' },
      { seq: 7, at: '2026-12-11T08:04:00Z', by: owner, op: 'comment', thread: 'c6', under: 6, text: 'Looks good' },
      { seq: 8, at: startedAt, by: 'agent', op: 'run', run: 3 },
    ],
    standing: {}, starts: true, queued: false,
    run: { n: 3, cost: 0.05, browsers: ['e1link'], browserIds: { e1link: 'sid-1' }, yours: ['e1link'], sent: 7, startedAt },
    owner: { by: owner, epoch: 1, since: '2026-12-01T00:00:00Z', consent: { by: owner, workspace: 'w1', logins: [], autonomous: true }, logins: [], ticked: [] },
    previous: null, sums: {}, waiting: [], decidableProposals: [], answerableAsks: [], dismissibleAsks: [], noteStates: {}, noteNotices: [], held: [], summary: treePayload[0].series[0].instances[0],
  };
  const detailI3: any = {
    doc: { rev: 1, status: 'open', items: [] },
    log: [
      { seq: 1, at: '2026-12-11T08:00:00Z', by: owner, op: 'create' },
      { seq: 2, at: '2026-12-11T08:05:00Z', by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', text: 'Send report to finance?' },
    ],
    standing: {}, starts: true, queued: false, run: null,
    owner: { by: owner, epoch: 1, since: '2026-12-01T00:00:00Z', consent: { by: owner, workspace: 'w1', logins: [], autonomous: true }, logins: [], ticked: [] },
    previous: null, sums: {}, waiting: [{ who: owner, seq: 2 }], decidableProposals: [2], answerableAsks: [], dismissibleAsks: [2], noteStates: {}, noteNotices: [], held: [], summary: treePayload[0].series[0].instances[1],
  };
  let releaseApprove: (() => void) | null = null;
  let failApprove = false;

  await page.route(u => u.pathname !== '/api/events', async r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/me') return r.fulfill({ json: { email: owner, name: 'Matthew Wong', role: 'admin', can: ['create'], names: { [owner]: 'Matthew Wong' }, brand: {}, browsers: true } });
    if (u.pathname === '/api') return r.fulfill({ json: treePayload });
    if (u.pathname === '/logins') return r.fulfill({ json: [] });
    if (u.pathname === '/api/instances/i1') return r.fulfill({ json: detailI1 });
    if (u.pathname === '/api/instances/i1/summary') return r.fulfill({ json: treePayload[0].series[0].instances[0] });
    if (u.pathname === '/api/instances/i1/delta') return r.fulfill({ json: { reset: true } });
    if (u.pathname === '/api/instances/i3') return r.fulfill({ json: detailI3 });
    if (u.pathname === '/api/instances/i3/summary') return r.fulfill({ json: treePayload[0].series[0].instances[1] });
    if (u.pathname === '/api/instances/i3/delta') return r.fulfill({ json: { reset: true } });
    if (u.pathname === '/api/instances/i-closed-err') return r.fulfill({ status: 500, body: 'boom' });
    if (u.pathname === '/api/instances/i1/trace' || u.pathname === '/api/instances/i3/trace') return r.fulfill({ json: [] });
    if (u.pathname === '/api/messages' && r.request().method() === 'POST') {
      const body = JSON.parse(r.request().postData() || '{}');
      if (body.how === 'approve') {
        await new Promise<void>(ok => { releaseApprove = ok; });
        if (failApprove) return r.fulfill({ status: 500, body: 'approve failed' });
        detailI3.log.push({ seq: 3, at: new Date().toISOString(), by: owner, op: 'signoff', on: 2, thread: 'c2', text: '' });
        detailI3.waiting = [];
        detailI3.decidableProposals = [];
        return r.fulfill({ json: { ok: true } });
      }
      // Comment that lands on server with queued: false (e.g. server bailed / held)
      detailI3.log.push({ seq: detailI3.log.length + 1, at: new Date().toISOString(), by: owner, op: 'comment', thread: `c${detailI3.log.length + 1}`, text: body.text });
      detailI3.queued = false;
      return r.fulfill({ json: { ok: true } });
    }
    if (u.pathname.startsWith('/runs/') && u.pathname.endsWith('/view')) return r.fulfill({ contentType: 'text/html', body: 'ok' });
    if (u.pathname.startsWith('/runs/') && u.pathname.endsWith('/close')) {
      detailI1.run = { ...detailI1.run, browsers: [], yours: [] };
      return r.fulfill({ body: 'ok' });
    }
    return r.continue();
  });

  await page.goto(`${baseUrl}/#/i1`);
  await page.waitForSelector('#tree a.row.inst.on[href="#/i1"]');

  // 1. #find filter preserves .on highlight (never passes InputEvent as target)
  await page.fill('#find', 'Alpha');
  await page.waitForTimeout(180);
  assert.equal(await page.locator('#tree a.row.inst.on[href="#/i1"]').count(), 1, '#find keeps active row highlight');
  await page.fill('#find', '');
  await page.waitForTimeout(180);

  // 2. Aborted run 1 does NOT collapse into a silent run-group with run 2
  assert.equal(await page.locator('#conv details.run-group').count(), 0, 'aborted run never collapses into run-group');
  assert.match(await page.locator('#conv .runl').first().innerText(), /Run 1 · stopped/);

  // 3. plainQuote() preserves snake_case underscores in Timeline reply quotes
  await page.click('#lh .view-seg button[data-act="conv-view"]');
  const tlQuote = await page.locator('#conv .post[data-seq="7"] a.up').innerText();
  assert.match(tlQuote, /gross_margin_report_2026\.xlsx/);
  assert.match(tlQuote, /final_v2_file\.csv/);
  await page.click('#lh .view-seg button[data-act="conv-view"]');

  // 4. clear-on preserves #newcomment draft, auto-grow height, #newfiles .attach-cnt, and Stage checkbox
  await page.click('#ins .tile[data-item="item-1"]');
  await page.click('#card [data-act="comment-on"]');
  await page.waitForSelector('.compose .compose-on');
  await page.fill('#newcomment', 'Line 1\nLine 2\nLine 3\nLine 4');
  await page.setInputFiles('#newfiles', { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
  await page.check('#comment-quiet');
  const hBefore = await page.locator('#newcomment').evaluate(el => el.getBoundingClientRect().height);
  await page.click('.compose [data-act="clear-on"]');
  assert.equal(await page.locator('.compose .compose-on').count(), 0);
  assert.equal(await page.locator('#newcomment').inputValue(), 'Line 1\nLine 2\nLine 3\nLine 4');
  assert.equal(await page.locator('.compose .attach-cnt').innerText(), '1 file');
  assert.equal(await page.locator('#comment-quiet').isChecked(), true);
  const hAfter = await page.locator('#newcomment').evaluate(el => el.getBoundingClientRect().height);
  assert.ok(hAfter >= hBefore - 2 && hAfter > 40, 'clear-on restores auto-grow height');
  // Accessible attach button attributes
  assert.equal(await page.locator('.compose .attach-btn').getAttribute('role'), 'button');
  assert.equal(await page.locator('.compose .attach-btn').getAttribute('tabindex'), '0');
  // Clear draft so SSE redraws aren't held
  await page.fill('#newcomment', '');
  await page.setInputFiles('#newfiles', []);

  // 5. Scoped confirmInterrupt: Confirm stop? renders red (.danger-link) and disarms when run advances to n+1
  await page.click('#bar [data-act="interrupt"]');
  const confirmBtn = page.locator('#bar [data-act="interrupt"][data-confirm="1"]');
  assert.equal(await confirmBtn.innerText(), 'Confirm stop?');
  const confirmColor = await confirmBtn.evaluate(el => getComputedStyle(el).color);
  assert.notEqual(confirmColor, 'rgb(0, 0, 0)', 'Confirm stop? uses themed danger color');
  detailI1.run = { ...detailI1.run, n: 4 };
  sseRes?.write(`data: ${JSON.stringify({ id: 'i1' })}\n\n`);
  await page.waitForSelector('#bar [data-act="interrupt"]:not([data-confirm])');
  assert.equal(await page.locator('#bar [data-act="interrupt"][data-confirm="1"]').count(), 0, 'confirmInterrupt disarmed on run n+1');

  // 6. Non-sticky player: open Watch -> Stop browser -> new browser opens folded (not sticky via localStorage)
  await page.click('#bar [data-act="watch-open"]');
  await page.locator('#player iframe').waitFor();
  await page.click('#player [data-act="stop-browser"]');
  await page.locator('#player').waitFor({ state: 'hidden' });
  detailI1.run = { ...detailI1.run, browsers: ['e1link'], browserIds: { e1link: 'sid-2' }, yours: ['e1link'] };
  sseRes?.write(`data: ${JSON.stringify({ id: 'i1' })}\n\n`);
  await page.locator('#player .plh').waitFor();
  assert.equal(await page.locator('#player iframe').count(), 0, 'new browser starts folded after Stop browser');

  // 7. navigateToHash() rolls back expanded + autoShowClosed on non-404 (500) fetch error
  const expandedBefore = await page.evaluate(() => localStorage.expanded ?? '[]');
  assert.equal(expandedBefore.includes('w2'), false);
  await page.evaluate(() => { location.hash = '#/i-closed-err'; });
  await page.waitForTimeout(250);
  const expandedAfter = await page.evaluate(() => localStorage.expanded ?? '[]');
  assert.equal(expandedAfter.includes('w2'), false, 'w2 expansion rolled back after 500 fetch failure');
  assert.equal(expandedAfter.includes('s2'), false, 's2 expansion rolled back after 500 fetch failure');
  assert.equal(await page.locator('#tree a.row.inst.on[href="#/i1"]').count(), 1, 'active highlight restored to i1');

  // 8. pendingDecisions survives SSE redraw while 1-click Approve is in flight, and restores live state on error
  await page.evaluate(() => { location.hash = '#/i3'; });
  await page.waitForSelector('#conv .post[data-seq="2"] > .pa [data-act="approve"]');
  // Also verify single title attribute on + note button (no duplicate title)
  const noteBtnTitleCount = await page.locator('#conv .post[data-seq="2"] > .pa [data-mode="approve"]').evaluate(el => el.getAttributeNames().filter(a => a === 'title').length);
  assert.equal(noteBtnTitleCount, 1);
  failApprove = true;
  const clickPromise = page.click('#conv .post[data-seq="2"] > .pa [data-act="approve"]');
  await page.waitForFunction(() => Boolean(document.querySelector('#conv .post[data-seq="2"] > .pa [data-act="approve"][disabled]')));
  // Trigger SSE redraw while approve is in flight (server says a run started mid-request)
  detailI3.run = { n: 1, cost: 0.01, browsers: [], yours: [], sent: 2, startedAt };
  sseRes?.write(`data: ${JSON.stringify({ id: 'i3' })}\n\n`);
  await page.waitForSelector('#bar .live-status');
  // Decision buttons must stay disabled even after SSE redraw
  assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa [data-act="approve"]').isDisabled(), true);
  assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa [data-mode="reject"]').isDisabled(), true);
  releaseApprove?.();
  await clickPromise;
  await page.waitForTimeout(150);
  // After failed approve while run is active: Approve stays disabled (run active), Reject re-enables!
  assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa [data-act="approve"]').isDisabled(), true, 'Approve stays disabled while run is active');
  assert.equal(await page.locator('#conv .post[data-seq="2"] > .pa [data-mode="reject"]').isDisabled(), false, 'Reject re-enables after error');

  // 9. ui.justQueued clears immediately if server returns queued: false after comment seq lands
  detailI3.run = null;
  sseRes?.write(`data: ${JSON.stringify({ id: 'i3' })}\n\n`);
  await page.waitForFunction(() => !document.querySelector('#bar .live-status'));
  await page.fill('#newcomment', 'Server bails on queueing this');
  await page.click('.compose [data-act="comment"]');
  await page.waitForSelector('#conv .post:has-text("Server bails on queueing this")');
  assert.doesNotMatch(await page.locator('#bar .state').innerText(), /Queued/, 'justQueued cleared when server settled without queuing');

  assert.deepEqual(pageErrors, ['boom', 'approve failed']);
});
