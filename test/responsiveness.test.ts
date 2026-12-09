import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { idp } from './idp.ts';
import { initSystem, verifyViews, viewStats, writeJson } from '../src/system.ts';
import { forgetLogins, logins, saveLogin, signOut } from '../src/logins.ts';

const admin = 'admin@demo.test', bob = 'bob@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-resp-'));
const root = join(tmp, 'data');

let proc: ChildProcess, base: string, entra: Awaited<ReturnType<typeof idp>>, browser: Browser;
const cookies: Record<string, string> = {};

const call = (method: string, path: string, body?: unknown, who = admin) =>
  fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });

const json = async (method: string, path: string, body?: unknown, who = admin) => {
  const r = await call(method, path, body, who);
  assert.equal(r.status, 200, `${method} ${path}: ${r.status} ${await r.clone().text()}`);
  return r.json();
};

const listen = async (who: string) => {
  const r = await fetch(`${base}/api/events?v=2`, { headers: { cookie: cookies[who] } });
  const reader = r.body!.getReader();
  const chunks: string[] = [];
  (async () => { for (let c; !(c = await reader.read()).done;) chunks.push(new TextDecoder().decode(c.value)); })().catch(() => {});
  const messages = () => chunks.join('').split('\n\n').filter(m => m.startsWith('data: ')).map(m => JSON.parse(m.slice(6)));
  return { messages, stop: () => reader.cancel() };
};

const until = async (what: string, ok: () => boolean, timeoutMs = 10_000) => {
  for (let waited = 0; !ok(); waited += 50) {
    if (waited > timeoutMs) throw new Error(`never saw ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
};

let wsId = '', serId = '', inst1 = '', inst2 = '', inst3 = '';

before(async () => {
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const env = { ...process.env, ...entra.env(base), RF_ADMINS: admin, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_SCRATCH: join(tmp, 'scratch') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  proc.stderr!.on('data', d => { errors += d; });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.once('exit', code => fail(new Error(`server exited ${code}: ${errors}`)));
  });
  for (const who of [admin, bob]) {
    cookies[who] = (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  }
  const ws = await json('POST', '/api/workspaces', { name: 'RespWS' });
  wsId = ws.id;
  assert.equal((await call('PUT', `/api/workspaces/${wsId}`, { owners: [admin], members: [bob] })).status, 200);
  const ser = await json('POST', '/api/series', { workspace: wsId, name: 'Monthly', logins: [], autonomous: false });
  serId = ser.id;
  inst1 = (await json('POST', `/api/series/${serId}`, { label: '2026-01', quiet: true })).id;
  inst2 = (await json('POST', `/api/series/${serId}`, { label: '2026-02', quiet: true })).id;
  inst3 = (await json('POST', `/api/series/${serId}`, { label: '2026-03', quiet: true })).id;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('logins() fileView cache hits on repeated reads and invalidates immediately on saveLogin, signOut, and forgetLogins', () => {
  const unitRoot = mkdtempSync(join(tmpdir(), 'rf-logins-cache-'));
  try {
    initSystem(unitRoot);
    const email = 'cache-test@demo.test';
    assert.deepEqual(logins(email), []);
    const hitsBefore = viewStats().find(s => s.name === 'people/*/logins.json')?.hits ?? 0;
    assert.deepEqual(logins(email), []);
    const hitsAfter = viewStats().find(s => s.name === 'people/*/logins.json')?.hits ?? 0;
    assert.ok(hitsAfter > hitsBefore, 'repeated logins() reads hit fileView cache');

    const now = new Date().toISOString();
    saveLogin(email, { id: 'web:portal', kind: 'website', name: 'portal', since: now, offers: [{ id: 'web:portal', name: 'portal' }] });
    assert.deepEqual(logins(email).map(l => l.id), ['web:portal'], 'saveLogin invalidates logins() cache immediately');

    writeJson('connections.json', { svc: { type: 'service', url: 'https://svc.example.com', paths: ['/read/'] } });
    saveLogin(email, { id: 'svc', kind: 'service', name: 'Service svc', since: now, offers: [] });
    const withSvc = logins(email).find(l => l.id === 'svc');
    assert.ok(withSvc && withSvc.offers.length === 1, 'service login derives offers from cached connections() view');

    writeJson('connections.json', { svc: { type: 'service', url: 'https://svc.example.com', paths: ['/read/', '/write/'] } });
    const updatedSvc = logins(email).find(l => l.id === 'svc');
    assert.equal(updatedSvc?.offers.length, 2, 'connections() view update reflects immediately in logins()');

    signOut(email, 'web:portal');
    assert.deepEqual(logins(email).map(l => l.id), ['svc'], 'signOut invalidates logins() cache immediately');

    forgetLogins(email);
    assert.deepEqual(logins(email), [], 'forgetLogins invalidates logins() cache immediately');
    assert.deepEqual(verifyViews(), [], 'verifyViews agrees with disk after all login cache operations');
  } finally {
    rmSync(unitRoot, { recursive: true, force: true });
  }
});

test('preview.py parses cached workbook values without double-parsing and still surfaces uncached formulas', async () => {
  // Build a minimal valid OOXML .xlsx with both a cached formula (B1: <f>A1+A2</f><v>30</v>) and an uncached formula (A3: <f>SUM(A1:A2)</f>), plus a second sheet.
  const xlsxB64 = execFileSync('python3', ['-c', `
import base64, io, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml', '''<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>''')
    z.writestr('_rels/.rels', '''<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>''')
    z.writestr('xl/workbook.xml', '''<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Data" sheetId="1" r:id="rId1"/>
    <sheet name="Summary" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>''')
    z.writestr('xl/_rels/workbook.xml.rels', '''<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>''')
    z.writestr('xl/styles.xml', '''<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>''')
    z.writestr('xl/worksheets/sheet1.xml', '''<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>A1+A2</f><v>30</v></c></row>
    <row r="2"><c r="A2"><v>20</v></c></row>
    <row r="3"><c r="A3"><f>SUM(A1:A2)</f></c></row>
  </sheetData>
</worksheet>''')
    z.writestr('xl/worksheets/sheet2.xml', '''<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Done</t></is></c></row>
  </sheetData>
</worksheet>''')
print(base64.b64encode(buf.getvalue()).decode())
`], { encoding: 'utf8' }).trim();
  const xlsx = Buffer.from(xlsxB64, 'base64');
  const up = await fetch(`${base}/api/instances/${inst1}/upload?pane=in&name=book.xlsx&quiet=1`, {
    method: 'POST',
    headers: { cookie: cookies[admin] },
    body: xlsx,
  });
  assert.equal(up.status, 200, await up.text());
  const pv0 = await json('GET', `/preview/${inst1}/upload/book.xlsx`);
  const pv1 = await json('GET', `/preview/${inst1}/upload/book.xlsx?sheet=1`);
  assert.deepEqual(pv0.sheets[0].rows, [[10, 30], [20], [{ f: '=SUM(A1:A2)' }]]);
  assert.deepEqual(pv1.rows, [['Done']]);
});

test('HTTP JSON is compact, GET /api/instances/:id includes summary, seen SSE tags seen:true unless superseded by real change, and /cache/verify passes', async () => {
  // Compact JSON check (no pretty-printed newline indentation)
  const rawApi = await (await call('GET', '/api')).text();
  assert.ok(!rawApi.includes('\n '), 'GET /api uses compact JSON without indentation');
  assert.ok(Array.isArray(JSON.parse(rawApi)));

  const rawInst = await (await call('GET', `/api/instances/${inst1}`)).text();
  assert.ok(!rawInst.includes('\n '), 'GET /api/instances/:id uses compact JSON');
  const parsedInst = JSON.parse(rawInst);
  const directSummary = await json('GET', `/api/instances/${inst1}/summary`);
  assert.deepEqual(parsedInst.summary, directSummary, 'GET /api/instances/:id embeds exact summary');

  // Verify see() emits seen: true in /api/events?v=2
  const bobStream = await listen(bob);
  try {
    // Admin comments so inst2 has unread news for bob
    assert.equal((await call('POST', '/api/messages', { instance: inst2, text: 'Hello Bob', quiet: true }, admin)).status, 200);
    await until('real comment event for bob', () => bobStream.messages().some(m => m.id === inst2 && !m.seen));
    const beforeCount = bobStream.messages().length;

    // Bob opens inst2 -> triggers see(bob, inst2, seq) -> SSE event tagged seen: true
    assert.equal((await call('GET', `/api/instances/${inst2}`, undefined, bob)).status, 200);
    await until('seen:true event for bob', () => bobStream.messages().slice(beforeCount).some(m => m.id === inst2 && m.seen === true));
    const seenEvt = bobStream.messages().slice(beforeCount).find(m => m.id === inst2 && m.seen === true);
    assert.equal(seenEvt.summary.unread, false, 'seen:true carries updated unread:false summary');

    // Now test coalescing: bob opens inst3 (queues seen:true), then admin immediately comments on inst3 (real change overrides seenOnly!)
    assert.equal((await call('POST', '/api/messages', { instance: inst3, text: 'First msg', quiet: true }, admin)).status, 200);
    await until('first msg on inst3', () => bobStream.messages().some(m => m.id === inst3 && !m.seen));
    const beforeCoalesce = bobStream.messages().length;
    assert.equal((await call('GET', `/api/instances/${inst3}`, undefined, bob)).status, 200);
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await call('POST', '/api/messages', { instance: inst3, text: 'Second msg right after see', quiet: true }, admin)).status, 200);
    await until('coalesced real event on inst3', () => bobStream.messages().slice(beforeCoalesce).some(m => m.id === inst3));
    const coalesced = bobStream.messages().slice(beforeCoalesce).find(m => m.id === inst3);
    assert.equal(coalesced.seen, undefined, 'real change arriving during seen debounce clears seen:true flag');
  } finally {
    await bobStream.stop();
  }

  // Verify all views and indexes agree with disk
  const verified = await json('POST', '/cache/verify', {});
  assert.deepEqual(verified, { agrees: true, differs: [] });
});

test('browser responsiveness: 1-RT switching, instant highlight & AbortController, seen SSE no-refetch, single-instance actions, instant Audit/sheet/layout loading, and debounced filter', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const [name, val] = cookies[admin].split('=');
  await context.addCookies([{ name, value: val, url: base }]);

  // Create a comment from bob on inst2? Wait: admin owns inst2; have bob sign in? Instead mark inst2 unread locally after boot to verify instant clear, or have admin open inst1 first.
  const reqs: { method: string; path: string; aborted?: boolean }[] = [];
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.origin === base) reqs.push({ method: r.method(), path: u.pathname + u.search });
  });
  page.on('requestfailed', r => {
    const u = new URL(r.url());
    if (u.origin === base) reqs.push({ method: r.method(), path: u.pathname + u.search, aborted: true });
  });

  try {
    await page.goto(`${base}/#/${inst1}`);
    await page.waitForSelector('#bar h1 .t:text-is("2026-01")');
    await page.waitForSelector(`#tree a.row.inst[href="#/${inst1}"].on`);

    // Verify waitingCounts() parity with waiting()
    const parity = await page.evaluate(() => {
      // @ts-expect-error page globals
      const a = waitingCounts();
      // @ts-expect-error page globals
      const b = waiting();
      return { a, b: { count: b.count, actionable: b.actionable, fyi: b.fyi } };
    });
    assert.deepEqual(parity.a, parity.b, 'waitingCounts() matches waiting() numbers exactly');

    // 1. Switching instances triggers ONLY GET /api/instances/:id, immediately highlights .on, clears unread dot, and shows #bar.loading
    await page.evaluate(id => {
      // @ts-expect-error page globals
      const i = tree.flatMap((w: any) => w.series.flatMap((s: any) => s.instances)).find((x: any) => x.id === id);
      i.unread = true;
      // @ts-expect-error page globals
      renderSide();
    }, inst2);
    assert.equal(await page.locator(`#tree a.row.inst[href="#/${inst2}"] .dot.u`).count(), 1);

    const inst2Started = Promise.withResolvers<void>();
    const inst2Release = Promise.withResolvers<void>();
    await page.route(`**/api/instances/${inst2}`, async r => {
      inst2Started.resolve();
      await inst2Release.promise;
      await r.continue();
    });

    reqs.length = 0;
    await page.click(`#tree a.row.inst[href="#/${inst2}"]`);
    await inst2Started.promise;

    // Immediately BEFORE fetch resolves:
    assert.equal(await page.locator(`#tree a.row.inst[href="#/${inst2}"].on`).count(), 1, 'target row gets .on immediately');
    assert.equal(await page.locator(`#tree a.row.inst[href="#/${inst1}"].on`).count(), 0, 'previous row loses .on immediately');
    assert.equal(await page.locator(`#tree a.row.inst[href="#/${inst2}"] .dot.u`).count(), 0, 'unread dot cleared locally immediately');
    assert.equal(await page.locator('#bar.loading').count(), 1, '#bar shows loading indicator immediately');
    assert.equal(await page.locator('#bar .nav-spin').count(), 1, '#bar shows spinner while navigating');

    inst2Release.resolve();
    await page.waitForSelector('#bar h1 .t:text-is("2026-02")');
    await page.unroute(`**/api/instances/${inst2}`);
    assert.equal(await page.locator('#bar.loading').count(), 0, '#bar clears loading indicator on land');

    const switchPaths = reqs.filter(r => !r.aborted).map(r => `${r.method} ${r.path}`);
    assert.deepEqual(switchPaths, [`GET /api/instances/${inst2}`], 'instance switch triggers ONLY GET /api/instances/:id (zero /api, /me, /logins)');

    // 2. Rapid click AbortController: clicking inst1 (stalled) then inst3 aborts inst1 cleanly without error toasts
    const inst1Started = Promise.withResolvers<void>();
    const inst1Hold = Promise.withResolvers<void>();
    await page.route(`**/api/instances/${inst1}`, async r => {
      inst1Started.resolve();
      await inst1Hold.promise;
      try { await r.continue(); } catch {}
    });

    reqs.length = 0;
    await page.click(`#tree a.row.inst[href="#/${inst1}"]`);
    await inst1Started.promise;
    await page.click(`#tree a.row.inst[href="#/${inst3}"]`);
    await page.waitForSelector('#bar h1 .t:text-is("2026-03")');
    inst1Hold.resolve();
    await page.unroute(`**/api/instances/${inst1}`);
    await page.waitForTimeout(150);

    assert.equal(await page.evaluate(() => (eval('cur') as any).i.id), inst3, 'rapid switch lands on latest click inst3');
    assert.ok(reqs.some(r => r.path === `/api/instances/${inst1}` && r.aborted), 'stale navigation fetch is aborted via AbortController');
    assert.deepEqual(await page.locator('#toasts .toast').allTextContents(), [], 'AbortError produces zero error toasts');

    // 3. seen: true SSE message does NOT trigger redundant GET /api/instances/:id refetch
    reqs.length = 0;
    await page.evaluate(id => {
      // @ts-expect-error page globals
      const row = { ...cur.i, unread: false };
      // @ts-expect-error page globals
      hear(JSON.stringify({ id, summary: row, seen: true }));
    }, inst3);
    await page.waitForTimeout(1300);
    assert.equal(reqs.filter(r => r.path === `/api/instances/${inst3}`).length, 0, 'seen:true SSE does NOT refetch open instance');

    // 4. Single-instance actions (comment + optimistic react) trigger zero /api, /me, /logins
    if (!await page.locator('#log.open').count()) await page.click('#bar [data-act=panel]');
    await page.waitForSelector('#newcomment');
    await page.fill('#newcomment', 'Fast single-instance comment');

    reqs.length = 0;
    await page.click('#log [data-act=comment]');
    await page.locator('#conv .post', { hasText: 'Fast single-instance comment' }).waitFor();
    const commentPaths = reqs.map(r => `${r.method} ${r.path}`);
    assert.ok(commentPaths.includes('POST /api/messages'), 'posted comment');
    assert.ok(commentPaths.includes(`GET /api/instances/${inst3}`), 'refreshed current instance');
    assert.equal(reqs.some(r => ['/api', '/me', '/logins'].includes(r.path)), false, 'comment does NOT trigger full /api + /me + /logins refresh');

    // Optimistic react toggle: flips .on + count BEFORE POST /react resolves!
    const reactStarted = Promise.withResolvers<void>();
    const reactRelease = Promise.withResolvers<void>();
    await page.route(`**/api/instances/${inst3}/react`, async r => {
      reactStarted.resolve();
      await reactRelease.promise;
      await r.continue();
    });
    reqs.length = 0;
    await page.click('#bar .reacts [data-act=react][data-up=true]');
    await reactStarted.promise;
    assert.equal(await page.locator('#bar .reacts .react.on[data-up=true]').innerText(), '👍 1', 'react toggles .on and count optimistically before network');
    reactRelease.resolve();
    await page.waitForFunction(() => !document.querySelector('#bar .reacts [aria-busy]'));
    await page.unroute(`**/api/instances/${inst3}/react`);
    assert.equal(reqs.some(r => ['/api', '/me', '/logins'].includes(r.path)), false, 'react does NOT trigger full /api + /me + /logins refresh');

    // 5. Audit tab flips immediately and renders Loading… before /trace resolves
    const traceStarted = Promise.withResolvers<void>();
    const traceRelease = Promise.withResolvers<void>();
    await page.route(`**/api/instances/${inst3}/trace`, async r => {
      traceStarted.resolve();
      await traceRelease.promise;
      await r.continue();
    });
    await page.click('#log .seg [data-act=audit]');
    await traceStarted.promise;
    assert.equal(await page.textContent('#log .seg .sel'), 'Audit', 'Audit tab flips active immediately');
    assert.equal(await page.locator('#conv').isVisible(), false, 'Conversation hides immediately');
    assert.match(await page.textContent('#audit') ?? '', /Loading…/, 'Audit renders Loading… before /trace resolves');
    traceRelease.resolve();
    await page.waitForSelector('#audit .e');
    await page.unroute(`**/api/instances/${inst3}/trace`);
    await page.click('#log .seg [data-act=audit]');

    // 6. Excel sheet tab flips immediately with Loading… before ?sheet=1 resolves
    const sheet1Started = Promise.withResolvers<void>();
    const sheet1Release = Promise.withResolvers<void>();
    await page.route('**/preview/**', async r => {
      const q = new URL(r.request().url()).searchParams;
      if (q.get('sheet') === '1') {
        sheet1Started.resolve();
        await sheet1Release.promise;
        return r.fulfill({ json: { name: 'Summary', truncated: false, rows: [['Ready']] } });
      }
      if (q.get('layout') === '1') {
        sheet1Started.resolve();
        await sheet1Release.promise;
        return r.fulfill({ json: { pdf: { pages: 1, shown: { 1: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' } } } });
      }
      if (r.request().url().endsWith('report.docx')) {
        return r.fulfill({ json: { doc: [{ h: 1, text: 'Doc Title' }] } });
      }
      return r.fulfill({ json: { sheets: [{ name: 'Data', at: 0, rows: [['A']] }, { name: 'Summary', at: 1 }] } });
    });

    await page.evaluate(() => {
      // @ts-expect-error page globals
      preview('working/book.xlsx');
    });
    await page.waitForSelector('#pv table.sh td:text-is("A")');
    await page.click('#pv .tabs [data-act=sheet][data-k="1"]');
    await sheet1Started.promise;
    assert.equal(await page.locator('#pv .tabs .btn.sel').innerText(), 'Summary', 'sheet tab flips active immediately');
    assert.match(await page.locator('#pv .pvb').innerText(), /Loading…/, 'sheet body shows Loading… before fetch resolves');
    sheet1Release.resolve();
    await page.waitForSelector('#pv table.sh td:text-is("Ready")');
    await page.keyboard.press('Escape');

    // Exact layout shows Rendering layout… + Loading… before ?layout=1 resolves
    await page.unroute('**/preview/**');
    const layoutStarted = Promise.withResolvers<void>();
    const layoutRelease = Promise.withResolvers<void>();
    await page.route('**/preview/**', async r => {
      const q = new URL(r.request().url()).searchParams;
      if (q.get('layout') === '1') {
        layoutStarted.resolve();
        await layoutRelease.promise;
        return r.fulfill({ json: { pdf: { pages: 1, shown: { 1: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' } } } });
      }
      return r.fulfill({ json: { doc: [{ h: 1, text: 'Doc Title' }] } });
    });
    await page.evaluate(() => {
      // @ts-expect-error page globals
      preview('working/report.docx');
    });
    await page.waitForSelector('#pv .doc h1:text-is("Doc Title")');
    await page.click('#pv [data-act=layout]');
    await layoutStarted.promise;
    assert.equal(await page.locator('#pv [data-act=layout]').innerText(), 'Rendering layout…');
    assert.equal(await page.locator('#pv [data-act=layout]').isDisabled(), true);
    assert.match(await page.locator('#pv .pvb').innerText(), /Loading…/);
    layoutRelease.resolve();
    await page.waitForSelector('#pv .pages img[data-page="1"][src]');
    await page.unroute('**/preview/**');
    await page.keyboard.press('Escape');

    // 7. Debounced #find coalesces rapid typing and flushes immediately on clear ('')
    await page.evaluate(() => {
      const g = globalThis as any;
      g.__sideCalls = 0;
      // @ts-expect-error page globals
      const orig = renderSide;
      // @ts-expect-error page globals
      renderSide = (...a: unknown[]) => { g.__sideCalls++; return orig(...a); };
    });
    await page.locator('#find').focus();
    await page.keyboard.type('2026-02', { delay: 10 });
    await page.waitForFunction(() => [...document.querySelectorAll('#tree a.row.inst .l')].map(e => e.textContent).join(',') === '2026-02');
    const callsAfterType = await page.evaluate(() => (globalThis as any).__sideCalls);
    assert.ok(callsAfterType <= 2, `debounced #find coalesced 7 keystrokes into ${callsAfterType} renderSide() calls`);
    // Clearing to '' flushes synchronously!
    await page.fill('#find', '');
    assert.equal(await page.locator('#tree a.row.inst').count(), 3, 'clearing #find flushes synchronously');
  } finally {
    await context.close();
  }
});
