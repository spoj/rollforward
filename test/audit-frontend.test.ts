import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, type Browser, type Page } from 'playwright';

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
  await browser?.close();
  await new Promise<void>(ok => server.close(() => ok()));
});

const ownerEmail = 'owner@demo.test';
const managerEmail = 'manager@demo.test';
const collabEmail = 'collab@demo.test';
const otherEmail = 'other@demo.test';

const mkInst = (id: string, label: string, overrides: Record<string, unknown> = {}) => ({
  id,
  label,
  status: 'open',
  asks: [],
  refused: [],
  owner: ownerEmail,
  wakes: [],
  unread: false,
  active: '2026-12-09T10:00:00.000Z',
  ...overrides,
});

const mkDetail = (id: string, label: string, overrides: Record<string, unknown> = {}) => ({
  doc: { status: 'open', items: [] },
  log: [{ seq: 1, at: '2026-12-09T10:00:00.000Z', by: ownerEmail, op: 'create' }],
  owner: { by: ownerEmail, epoch: 1, since: '2026-12-01T00:00:00.000Z', consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true }, logins: [], ticked: [] },
  waiting: [],
  standing: {},
  starts: true,
  sums: {},
  run: null,
  queued: false,
  previous: null,
  summary: mkInst(id, label),
  ...overrides,
});

interface HarnessOpts {
  email?: string;
  role?: string;
  workspaces?: Record<string, unknown>[];
  details?: Record<string, Record<string, unknown>>;
  initialHash?: string;
}

async function openApp(opts: HarnessOpts = {}) {
  const email = opts.email ?? ownerEmail;
  const role = opts.role ?? 'user';
  const workspaces = opts.workspaces ?? [
    {
      id: 'w1',
      name: 'Finance',
      manage: email === ownerEmail || email === managerEmail,
      owners: [ownerEmail, managerEmail],
      members: [collabEmail, otherEmail],
      archived: false,
      mine: true,
      grants: [],
      reads: [],
      readers: [],
      moved: [],
      agents: '',
      series: [
        {
          id: 's1',
          name: 'Monthly',
          owner: ownerEmail,
          epoch: 1,
          since: '2026-12-01T00:00:00.000Z',
          consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
          archived: false,
          wakes: [],
          requests: [],
          notes: 0,
          noteNotices: [],
          instances: [mkInst('i1', '2026-01'), mkInst('i2', '2026-02')],
        },
      ],
    },
  ];
  const details: Record<string, Record<string, unknown>> = opts.details ?? {
    i1: mkDetail('i1', '2026-01'),
    i2: mkDetail('i2', '2026-02'),
  };
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  const requests: { method: string; path: string; body: unknown }[] = [];
  const customHandlers: Array<(url: URL, method: string, r: Parameters<Parameters<Page['route']>[1]>[0]) => Promise<boolean> | boolean> = [];

  const responses: Record<string, unknown> = {
    '/me': {
      email,
      name: email.split('@')[0],
      role,
      can: [],
      browsers: false,
      brand: {},
      names: { [ownerEmail]: 'Owner', [managerEmail]: 'Manager', [collabEmail]: 'Collab', [otherEmail]: 'Other' },
    },
    '/api': workspaces,
    '/logins': [],
    '/connections': [],
    '/grants': [],
    '/logins/sites': {},
  };

  await page.route('**/*', async r => {
    const url = new URL(r.request().url());
    if (url.origin !== origin) return r.abort();
    const method = r.request().method();
    const fullPath = url.pathname + url.search;
    let body: unknown = null;
    try { body = r.request().postData() ? r.request().postDataJSON() : null; } catch { body = r.request().postData(); }
    requests.push({ method, path: fullPath, body });

    for (const fn of customHandlers) {
      if (await fn(url, method, r)) return;
    }

    if (url.pathname === '/api/events') {
      return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    }
    if (url.pathname in responses) {
      return r.fulfill({ json: responses[url.pathname] });
    }
    const instMatch = /^\/api\/instances\/([^/]+)$/.exec(url.pathname);
    if (instMatch && details[instMatch[1]]) {
      return r.fulfill({ json: details[instMatch[1]] });
    }
    const sumMatch = /^\/api\/instances\/([^/]+)\/summary$/.exec(url.pathname);
    if (sumMatch && details[sumMatch[1]]) {
      return r.fulfill({ json: details[sumMatch[1]].summary });
    }
    const traceMatch = /^\/api\/instances\/([^/]+)\/trace$/.exec(url.pathname);
    if (traceMatch) {
      return r.fulfill({ json: [] });
    }
    if (url.pathname.startsWith('/api/wakes/')) {
      return r.fulfill({ json: { ok: true } });
    }
    return r.continue();
  });

  await page.goto(`${origin}/${opts.initialHash ?? '#/i1'}`);
  await page.waitForSelector('#bar h1');
  return { page, workspaces, details, responses, requests, customHandlers, pageErrors };
}

test('[P0] patch() waits on in-flight navigateToHash() and never overwrites cur/data with a stale instance', async () => {
  const { page, customHandlers, pageErrors } = await openApp();
  try {
    // Part A: navigateToHash() increments fullRefreshes so patch() awaits latestRefresh before reading cur/shown.
    const i2Started = Promise.withResolvers<void>();
    const i2Release = Promise.withResolvers<void>();
    let holdI2 = true;
    customHandlers.push(async (url, _m, r) => {
      if (holdI2 && url.pathname === '/api/instances/i2') {
        i2Started.resolve();
        await i2Release.promise;
        await r.fulfill({ json: mkDetail('i2', '2026-02') });
        return true;
      }
      return false;
    });

    await page.click('#tree a.row.inst[href="#/i2"]');
    await i2Started.promise;
    assert.equal(await page.evaluate(() => (eval('fullRefreshes') as number)), 1, 'navigateToHash() increments fullRefreshes while in flight');

    // Fire patch(['i1']) while navigateToHash() to i2 is still pending.
    const patchPromise = page.evaluate(() => (eval('patch') as (ids: string[]) => Promise<void>)(['i1']));
    i2Release.resolve();
    holdI2 = false;
    await patchPromise;
    await page.waitForSelector('#bar h1 .t:text-is("2026-02")');

    const afterA = await page.evaluate(() => ({
      curId: (eval('cur') as any)?.i?.id,
      shown: eval('shown'),
      fullRefreshes: eval('fullRefreshes'),
      title: document.querySelector('#bar h1 .t')?.textContent,
    }));
    assert.deepEqual(afterA, { curId: 'i2', shown: '/api/instances/i2', fullRefreshes: 0, title: '2026-02' });

    // Part B: patch(['i2']) starts fetching i2 BEFORE navigateToHash() switches to i1; stale i2 fetch finishes late -> must NOT clobber i1.
    const staleI2Started = Promise.withResolvers<void>();
    const staleI2Release = Promise.withResolvers<void>();
    let holdStaleI2 = true;
    customHandlers.push(async (url, _m, r) => {
      if (holdStaleI2 && url.pathname === '/api/instances/i2') {
        staleI2Started.resolve();
        await staleI2Release.promise;
        await r.fulfill({ json: mkDetail('i2', '2026-02-STALE') });
        return true;
      }
      return false;
    });

    const stalePatch = page.evaluate(() => (eval('patch') as (ids: string[]) => Promise<void>)(['i2']));
    await staleI2Started.promise;
    await page.click('#tree a.row.inst[href="#/i1"]');
    await page.waitForSelector('#bar h1 .t:text-is("2026-01")');
    holdStaleI2 = false;
    staleI2Release.resolve();
    await stalePatch;

    const afterB = await page.evaluate(() => ({
      curId: (eval('cur') as any)?.i?.id,
      shown: eval('shown'),
      title: document.querySelector('#bar h1 .t')?.textContent,
    }));
    assert.deepEqual(afterB, { curId: 'i1', shown: '/api/instances/i1', title: '2026-01' });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P0 UI] Wakes modal splits Edit / Pause / Resume / Delete controls across non-owner manager, owner, and collaborator', async () => {
  const future = '2027-01-15T09:00:00.000Z';
  const mkWakesWs = (email: string, manage: boolean) => [{
    id: 'w1',
    name: 'Finance',
    manage,
    owners: [ownerEmail, managerEmail],
    members: [collabEmail, otherEmail],
    archived: false,
    mine: true,
    grants: [],
    reads: [],
    readers: [],
    moved: [],
    agents: '',
    series: [{
      id: 's1',
      name: 'Monthly',
      owner: ownerEmail,
      epoch: 1,
      since: '2026-12-01T00:00:00.000Z',
      consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
      archived: false,
      requests: [],
      notes: 0,
      noteNotices: [],
      wakes: [
        { id: 'wActive', target: 's1', at: future, from: ownerEmail, days: ['mon'], times: ['09:00'], tz: 'UTC', request: false, paused: false },
        { id: 'wPaused', target: 's1', at: future, from: ownerEmail, days: ['tue'], times: ['09:00'], tz: 'UTC', request: false, paused: true },
        { id: 'wCheck', target: 's1', at: future, from: ownerEmail, days: ['wed'], times: ['09:00'], tz: 'UTC', request: false, paused: false, check: 'working/c.py' },
        { id: 'wOtherReqActive', target: 's1', at: future, from: otherEmail, days: ['thu'], times: ['09:00'], tz: 'UTC', request: true, paused: false },
        { id: 'wOtherReqPaused', target: 's1', at: future, from: otherEmail, days: ['fri'], times: ['09:00'], tz: 'UTC', request: true, paused: true },
        { id: 'wOwnReqPaused', target: 's1', at: future, from: email, days: ['sat'], times: ['09:00'], tz: 'UTC', request: true, paused: true },
      ],
      instances: [mkInst('i1', '2026-01')],
    }],
  }];

  const inspectButtons = async (page: Page) => {
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'i1'));
    await page.waitForSelector('#pv .wake-card');
    return page.evaluate(() => Object.fromEntries(
      [...document.querySelectorAll('#pv .wake-card')].map(card => [
        card.getAttribute('data-id')!,
        [...card.querySelectorAll('.wake-acts button')].map(b => b.textContent!.trim()),
      ]),
    ));
  };

  // 1. Non-owner workspace manager: can ONLY Pause active wakes & Delete; never Edit or Resume owner's wakes (can still edit/resume own request)
  const mgr = await openApp({ email: managerEmail, workspaces: mkWakesWs(managerEmail, true) });
  try {
    const btns = await inspectButtons(mgr.page);
    assert.deepEqual(btns.wActive, ['Pause', 'Delete']);
    assert.deepEqual(btns.wPaused, ['Delete']);
    assert.deepEqual(btns.wCheck, ['Pause', 'Delete']);
    assert.deepEqual(btns.wOtherReqActive, ['Pause', 'Delete']);
    assert.deepEqual(btns.wOtherReqPaused, ['Delete']);
    assert.deepEqual(btns.wOwnReqPaused, ['Edit', 'Resume', 'Delete']);
    assert.deepEqual(mgr.pageErrors, []);
  } finally {
    await mgr.page.close();
  }

  // 2. Series owner: full Edit/Pause/Resume/Delete on own wakes (except Edit hidden on check wake); on others' requests only Pause (when active) + Delete
  const own = await openApp({ email: ownerEmail, workspaces: mkWakesWs(ownerEmail, false) });
  try {
    const btns = await inspectButtons(own.page);
    assert.deepEqual(btns.wActive, ['Edit', 'Pause', 'Delete']);
    assert.deepEqual(btns.wPaused, ['Edit', 'Resume', 'Delete']);
    assert.deepEqual(btns.wCheck, ['Pause', 'Delete']);
    assert.deepEqual(btns.wOtherReqActive, ['Pause', 'Delete']);
    assert.deepEqual(btns.wOtherReqPaused, ['Delete']);
    assert.deepEqual(btns.wOwnReqPaused, ['Edit', 'Resume', 'Delete']);
    assert.deepEqual(own.pageErrors, []);
  } finally {
    await own.page.close();
  }

  // 3. Plain collaborator: no buttons on others' wakes; Edit/Resume/Delete only on own request
  const col = await openApp({ email: collabEmail, workspaces: mkWakesWs(collabEmail, false) });
  try {
    const btns = await inspectButtons(col.page);
    assert.deepEqual(btns.wActive, []);
    assert.deepEqual(btns.wPaused, []);
    assert.deepEqual(btns.wOtherReqActive, []);
    assert.deepEqual(btns.wOtherReqPaused, []);
    assert.deepEqual(btns.wOwnReqPaused, ['Edit', 'Resume', 'Delete']);
    assert.deepEqual(col.pageErrors, []);
  } finally {
    await col.page.close();
  }
});

test('[P1] inline() markdown renderer prevents HTML attribute breakout, mid-tag slicing, nested anchors, and code-block corruption', async () => {
  const details = {
    i1: mkDetail('i1', '2026-01', {
      log: [
        { seq: 1, at: '2026-12-09T10:00:00.000Z', by: ownerEmail, op: 'create' },
        { seq: 2, at: '2026-12-09T10:01:00.000Z', by: 'agent', op: 'comment', thread: 'c2', text: 'First comment with [link](working/x.csv)' },
      ],
    }),
    i2: mkDetail('i2', '2026-02'),
  };
  const { page, pageErrors } = await openApp({ details });
  try {
    const result = await page.evaluate(() => {
      const renderDom = (src: string, seriesNote = false, instArg: string | null = 'i1') => {
        const div = document.createElement('div');
        const ctx = seriesNote ? { w: (eval('cur') as any).w, s: (eval('cur') as any).s, noteSeries: (eval('cur') as any).s, inst: 'i1', seriesNote: true } : undefined;
        div.innerHTML = (eval('md') as any)(src, null, undefined, instArg ?? undefined, ctx);
        return {
          html: div.innerHTML,
          imgs: [...div.querySelectorAll('img')].map(img => ({
            alt: img.alt,
            file: img.getAttribute('data-file'),
            pin: img.getAttribute('data-pin'),
            onerror: img.getAttribute('onerror'),
            attrs: [...img.attributes].map(a => a.name).sort(),
          })),
          links: [...div.querySelectorAll('a')].map(a => ({
            text: a.textContent,
            act: a.getAttribute('data-act'),
            file: a.getAttribute('data-file'),
            pin: a.getAttribute('data-pin'),
            seq: a.getAttribute('data-seq'),
            nestedA: a.querySelectorAll('a').length,
            nestedCode: a.querySelectorAll('code').length,
          })),
          codes: [...div.querySelectorAll('code')].map(c => ({
            text: c.textContent,
            nestedA: c.querySelectorAll('a').length,
            nestedImg: c.querySelectorAll('img').length,
            nestedStrong: c.querySelectorAll('strong').length,
          })),
          strongs: [...div.querySelectorAll('strong')].map(s => s.textContent),
        };
      };

      return {
        imgPathPass2: renderDom('![pic](working/[x](working/a.csv) onerror=alert(1).png)'),
        imgPathPass2File: renderDom('![pic](working/[x](working/a.csv) onerror=alert(1).png)', false, null),
        imgPathPass6: renderDom('![pic](working/[x](#c2) onerror=alert(1).png)'),
        imgPathPass6File: renderDom('![pic](working/[x](#c2) onerror=alert(1).png)', false, null),
        linkPathPass6: renderDom('[report](working/[x](#c2).csv)'),
        linkPathPass6File: renderDom('[report](working/[x](#c2).csv)', false, null),
        codeSpans: renderDom('`[link](working/a.csv)` and `![img](working/a.png)` and `[ref](#c2)` and `**bold**`'),
        slicePass2Name: renderDom('[prefix ![a](working/foo](working/bar.csv).png)'),
        slicePass2Path: renderDom('[foo](working/![alt](working/a.png))'),
        slicePass5Bold: renderDom('**prefix ![a](working/a**b.png) suffix**'),
        slicePass3Tick: renderDom('![x](working/a`b.png) and `code`'),
        seriesNoteNestedA: renderDom('[see `../2026-02/working/a.csv`](working/b.csv)', true),
        validMix: renderDom('**See [the pack](working/pack.csv)**, [`code.csv`](working/code.csv), and [**ref**](#c2).'),
      };
    });

    // Pass 2 & Pass 6 must NOT break out of <img data-pin="..." / data-file="...">
    assert.equal(result.imgPathPass2.imgs.length, 1);
    assert.equal(result.imgPathPass2.links.length, 0);
    assert.equal(result.imgPathPass2.imgs[0].onerror, null);
    assert.equal(result.imgPathPass2.imgs[0].pin, JSON.stringify({ inst: 'i1', path: 'working/[x](working/a.csv) onerror=alert(1).png' }));

    assert.equal(result.imgPathPass2File.imgs.length, 1);
    assert.equal(result.imgPathPass2File.links.length, 0);
    assert.equal(result.imgPathPass2File.imgs[0].onerror, null);
    assert.equal(result.imgPathPass2File.imgs[0].file, 'working/[x](working/a.csv) onerror=alert(1).png');

    assert.equal(result.imgPathPass6.imgs.length, 1);
    assert.equal(result.imgPathPass6.links.length, 0);
    assert.equal(result.imgPathPass6.imgs[0].onerror, null);
    assert.equal(result.imgPathPass6.imgs[0].pin, JSON.stringify({ inst: 'i1', path: 'working/[x](#c2) onerror=alert(1).png' }));

    assert.equal(result.imgPathPass6File.imgs.length, 1);
    assert.equal(result.imgPathPass6File.links.length, 0);
    assert.equal(result.imgPathPass6File.imgs[0].onerror, null);
    assert.equal(result.imgPathPass6File.imgs[0].file, 'working/[x](#c2) onerror=alert(1).png');

    // Pass 6 must NOT break out of <a data-pin="..."> / <a data-file="..."> or create nested <a>
    assert.equal(result.linkPathPass6.links.length, 1);
    assert.equal(result.linkPathPass6.links[0].act, 'preview');
    assert.equal(result.linkPathPass6.links[0].nestedA, 0);
    assert.equal(result.linkPathPass6.links[0].pin, JSON.stringify({ inst: 'i1', path: 'working/[x](#c2).csv' }));

    assert.equal(result.linkPathPass6File.links.length, 1);
    assert.equal(result.linkPathPass6File.links[0].act, 'preview');
    assert.equal(result.linkPathPass6File.links[0].nestedA, 0);
    assert.equal(result.linkPathPass6File.links[0].file, 'working/[x](#c2).csv');

    // Backtick code blocks must stay untouched by Passes 1, 2, 5, 6
    assert.equal(result.codeSpans.codes.length, 4);
    assert.deepEqual(result.codeSpans.codes.map(c => c.text), ['[link](working/a.csv)', '![img](working/a.png)', '[ref](#c2)', '**bold**']);
    assert.equal(result.codeSpans.links.length, 0);
    assert.equal(result.codeSpans.imgs.length, 0);
    assert.equal(result.codeSpans.strongs.length, 0);

    // Mid-tag slicing checks across Passes 2, 3, 5
    assert.equal(result.slicePass2Name.imgs.length, 1);
    assert.equal(result.slicePass2Name.links.length, 0);
    assert.equal(result.slicePass2Path.imgs.length, 1);
    assert.equal(result.slicePass2Path.links.length, 0);
    assert.equal(result.slicePass5Bold.imgs.length, 1);
    assert.equal(result.slicePass5Bold.imgs[0].pin, JSON.stringify({ inst: 'i1', path: 'working/a**b.png' }));
    assert.equal(result.slicePass5Bold.strongs.length, 1);
    assert.equal(result.slicePass3Tick.imgs.length, 1);
    assert.equal(result.slicePass3Tick.imgs[0].pin, JSON.stringify({ inst: 'i1', path: 'working/a`b.png' }));
    assert.deepEqual(result.slicePass3Tick.codes.map(c => c.text), ['code']);

    // Series note link containing backtick path must not nest <a> inside <a>
    assert.equal(result.seriesNoteNestedA.links.length, 1);
    assert.equal(result.seriesNoteNestedA.links[0].nestedA, 0);
    assert.equal(result.seriesNoteNestedA.links[0].nestedCode, 1);

    // Legitimate markdown combinations continue working
    assert.equal(result.validMix.links.length, 3);
    assert.equal(result.validMix.links[0].text, 'the pack');
    assert.equal(result.validMix.links[1].nestedCode, 1);
    assert.equal(result.validMix.links[2].act, 'cref');
    assert.equal(result.validMix.links[2].seq, '2');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P1 UI] Switching a closed-instance rollover wake to Once retargets away from the closed instance and hides its option', async () => {
  const future = '2027-01-15T09:00:00.000Z';
  const workspaces = [{
    id: 'w1',
    name: 'Finance',
    manage: true,
    owners: [ownerEmail],
    members: [collabEmail],
    archived: false,
    mine: true,
    grants: [],
    reads: [],
    readers: [],
    moved: [],
    agents: '',
    series: [{
      id: 's1',
      name: 'Monthly',
      owner: ownerEmail,
      epoch: 1,
      since: '2026-12-01T00:00:00.000Z',
      consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
      archived: false,
      requests: [],
      notes: 0,
      noteNotices: [],
      wakes: [],
      instances: [
        mkInst('iClosed', '2026-01', {
          status: 'closed',
          wakes: [{ id: 'wRoll', target: 'iClosed', at: future, from: ownerEmail, days: ['mon'], times: ['09:00'], tz: 'UTC', rollover: true }],
        }),
        mkInst('iOpen', '2026-02', { status: 'open' }),
      ],
    }],
  }];
  const details = {
    iClosed: mkDetail('iClosed', '2026-01', { doc: { status: 'closed', items: [] } }),
    iOpen: mkDetail('iOpen', '2026-02'),
  };
  const { page, pageErrors } = await openApp({ workspaces, details, initialHash: '#/iOpen' });
  try {
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'iOpen'));
    await page.click('#pv .wake-card[data-id="wRoll"] [data-act="wake-edit"]');
    assert.equal(await page.locator('#pv .wtarget').inputValue(), 'iClosed');
    assert.equal(await page.locator('#pv .wtarget option[value="iClosed"]').count(), 1);

    await page.click('#pv [data-act="wake-mode"][data-mode="once"]');
    assert.equal(await page.locator('#pv .wtarget option[value="iClosed"]').count(), 0, 'closed rollover option omitted in Once mode');
    assert.equal(await page.locator('#pv .wtarget').inputValue(), 's1', 'automatically retargeted to series s1');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }

  // Collaborator on a single task (series target not allowed) retargets to first open instance
  const singleWs = [{
    ...workspaces[0],
    manage: false,
    series: [{
      ...workspaces[0].series[0],
      single: true,
      instances: [
        mkInst('iClosed', '2026-01', {
          status: 'closed',
          wakes: [{ id: 'wRollCollab', target: 'iClosed', at: future, from: collabEmail, request: true, days: ['mon'], times: ['09:00'], tz: 'UTC', rollover: true }],
        }),
        mkInst('iOpen', '2026-02', { status: 'open' }),
      ],
    }],
  }];
  const col = await openApp({ email: collabEmail, workspaces: singleWs, details, initialHash: '#/iOpen' });
  try {
    await col.page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'iOpen'));
    await col.page.click('#pv .wake-card[data-id="wRollCollab"] [data-act="wake-edit"]');
    assert.equal(await col.page.locator('#pv .wtarget').inputValue(), 'iClosed');
    await col.page.click('#pv [data-act="wake-mode"][data-mode="once"]');
    assert.equal(await col.page.locator('#pv .wtarget option[value="iClosed"]').count(), 0);
    assert.equal(await col.page.locator('#pv .wtarget').inputValue(), 'iOpen', 'retargeted to first open instance when series target is disallowed');
    assert.deepEqual(col.pageErrors, []);
  } finally {
    await col.page.close();
  }
});

test('[P1] SSE seen:true updates buffered carriedRows so subsequent patch() does not revert unread to true', async () => {
  const { page, pageErrors } = await openApp();
  try {
    await page.evaluate(() => {
      // Simulate real event for i2 (unread: true) arriving and buffering into carriedRows
      const i2 = (eval('tree') as any)[0].series[0].instances[1];
      (eval('hear') as (raw: string) => void)(JSON.stringify({ id: 'i2', summary: { ...i2, unread: true } }));
      // Before othersDue drains, seen:true arrives for i2 with unread: false
      (eval('hear') as (raw: string) => void)(JSON.stringify({ id: 'i2', summary: { ...i2, unread: false }, seen: true }));
    });

    assert.equal(await page.locator('#tree a.row.inst[href="#/i2"] .dot.u').count(), 0, 'unread dot cleared immediately on seen:true');
    const carriedUnread = await page.evaluate(() => (eval('carriedRows') as Map<string, [number, any]>).get('i2')?.[1]?.unread);
    assert.equal(carriedUnread, false, 'carriedRows entry updated to unread:false');

    // Now run patch(['i2']) as drain() would after OTHERS_EVERY_MS
    await page.evaluate(() => (eval('patch') as (ids: string[]) => Promise<void>)(['i2']));
    assert.equal(await page.locator('#tree a.row.inst[href="#/i2"] .dot.u').count(), 0, 'patch() does not restore stale unread dot');
    assert.equal(await page.evaluate(() => (eval('tree') as any)[0].series[0].instances[1].unread), false);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P1] Wakes modal async handlers guard closed pv and preserve unsaved drafts on pause/delete', async () => {
  const future = '2027-01-15T09:00:00.000Z';
  const workspaces = [{
    id: 'w1',
    name: 'Finance',
    manage: true,
    owners: [ownerEmail],
    members: [],
    archived: false,
    mine: true,
    grants: [],
    reads: [],
    readers: [],
    moved: [],
    agents: '',
    series: [{
      id: 's1',
      name: 'Monthly',
      owner: ownerEmail,
      epoch: 1,
      since: '2026-12-01T00:00:00.000Z',
      consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
      archived: false,
      requests: [],
      notes: 0,
      noteNotices: [],
      wakes: [
        { id: 'w1', target: 's1', at: future, from: ownerEmail, days: ['mon'], times: ['09:00'], tz: 'UTC', paused: false },
        { id: 'w2', target: 's1', at: future, from: ownerEmail, days: ['tue'], times: ['10:00'], tz: 'UTC', paused: false },
      ],
      instances: [mkInst('i1', '2026-01')],
    }],
  }];
  const { page, customHandlers, pageErrors } = await openApp({ workspaces });
  try {
    // 1. Preserve unsaved form text across wake-toggle-pause and wake-delete
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'i1'));
    await page.fill('#pv .wake-form .wtext', 'Unsaved draft message');
    await page.click('#pv .wake-card[data-id="w1"] [data-act="wake-toggle-pause"]');
    await page.waitForFunction(() => !document.querySelector('[data-act="wake-toggle-pause"][aria-busy]'));
    assert.equal(await page.locator('#pv .wake-form .wtext').inputValue(), 'Unsaved draft message', 'draft preserved after wake-toggle-pause');

    await page.click('#pv .wake-card[data-id="w2"] [data-act="wake-delete"]');
    await page.waitForFunction(() => !document.querySelector('[data-act="wake-delete"][aria-busy]'));
    assert.equal(await page.locator('#pv .wake-form .wtext').inputValue(), 'Unsaved draft message', 'draft preserved after deleting another wake');

    // 2. Closing modal while wake-save, wake-toggle-pause, or wake-delete is in flight must NOT throw or reopen #pv
    const holdWakeReq = (methodMatch: string) => {
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let armed = true;
      customHandlers.push(async (url, method, r) => {
        if (armed && method === methodMatch && url.pathname.startsWith('/api/wakes/')) {
          armed = false;
          started.resolve();
          await release.promise;
          await r.fulfill({ json: { ok: true } });
          return true;
        }
        return false;
      });
      return { started, release };
    };

    const saveHold = holdWakeReq('PUT');
    await page.fill('#pv .wake-form .wat', '2027-02-01T09:00');
    await page.click('#pv [data-act="wake-save"]');
    await saveHold.started.promise;
    await page.evaluate(() => (eval('closePv') as (b?: boolean) => void)(true));
    saveHold.release.resolve();
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => eval('pv')), null, 'modal stays closed after in-flight wake-save finishes');

    const pauseHold = holdWakeReq('PATCH');
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'i1'));
    await page.click('#pv .wake-card[data-id="w1"] [data-act="wake-toggle-pause"]');
    await pauseHold.started.promise;
    await page.evaluate(() => (eval('closePv') as (b?: boolean) => void)(true));
    pauseHold.release.resolve();
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => eval('pv')), null, 'modal stays closed after in-flight wake-toggle-pause finishes');

    const delHold = holdWakeReq('DELETE');
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'i1'));
    await page.click('#pv .wake-card[data-id="w1"] [data-act="wake-delete"]');
    await delHold.started.promise;
    await page.evaluate(() => (eval('closePv') as (b?: boolean) => void)(true));
    delHold.release.resolve();
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => eval('pv')), null, 'modal stays closed after in-flight wake-delete finishes');

    // 3. wake-edit-cancel handles missing series gracefully
    await page.evaluate(async () => {
      (eval('openWakesModal') as (s: string, i: string) => void)('s1', 'i1');
      (eval('pv') as any).settings.seriesId = 'missing-series';
      const btn = document.createElement('button');
      await (eval('onAct') as (a: string, el: HTMLElement) => Promise<void>)('wake-edit-cancel', btn);
    });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P1] Wakes modal omits Add form for non-owner on closed ungrouped task and guards empty target in wake-save', async () => {
  const workspaces = [{
    id: 'w1',
    name: 'Finance',
    manage: false,
    owners: [ownerEmail],
    members: [collabEmail],
    archived: false,
    mine: true,
    grants: [],
    reads: [],
    readers: [],
    moved: [],
    agents: '',
    series: [{
      id: 'sTask',
      name: 'One-off Task',
      single: true,
      owner: ownerEmail,
      epoch: 1,
      since: '2026-12-01T00:00:00.000Z',
      consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
      archived: false,
      requests: [],
      notes: 0,
      noteNotices: [],
      wakes: [],
      instances: [mkInst('iTask', 'One-off Task', { status: 'closed' })],
    }],
  }];
  const details = { iTask: mkDetail('iTask', 'One-off Task', { doc: { status: 'closed', items: [] } }) };
  const { page, requests, pageErrors } = await openApp({ email: collabEmail, workspaces, details, initialHash: '#/iTask' });
  try {
    await page.evaluate(() => (eval('openWakesModal') as (s: string, i: string | null) => void)('sTask', null));
    await page.waitForSelector('#pv .wake-banner');
    assert.equal(await page.locator('#pv .wake-form').count(), 0, 'Add schedule form omitted when no valid target exists');
    assert.match(await page.locator('#pv').innerText(), /no open instance/i);
    assert.match(await page.locator('#pv').innerText(), /owner or a workspace manager/i);

    // Direct wake-save guard when d.target is empty -> toasts instead of PUT /api/wakes/
    requests.length = 0;
    await page.evaluate(async () => {
      (eval('pv') as any).wakeDraft.target = '';
      await (eval('onAct') as (a: string, el: HTMLElement) => Promise<void>)('wake-save', document.createElement('button'));
    });
    assert.ok(requests.every(r => !r.path.startsWith('/api/wakes/')), 'no /api/wakes/ request sent when target is empty');
    assert.ok((await page.locator('#toasts .toast').allTextContents()).some(t => /Choose a target/.test(t)));
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P1] syncSidebarHighlight() invalidates drawn cache and navigateToHash() restores sidebar on fetch error', async () => {
  const { page, customHandlers, pageErrors } = await openApp();
  try {
    await page.evaluate(() => {
      (eval('tree') as any)[0].series[0].instances[1].unread = true;
      (eval('renderSide') as () => void)();
    });
    assert.equal(await page.locator('#tree a.row.inst[href="#/i1"].on').count(), 1);
    assert.equal(await page.locator('#tree a.row.inst[href="#/i2"] .dot.u').count(), 1);

    customHandlers.push((url, _m, r) => {
      if (url.pathname === '/api/instances/i2') {
        r.fulfill({ status: 500, body: 'Boom' });
        return true;
      }
      return false;
    });

    await page.click('#tree a.row.inst[href="#/i2"]');
    await page.waitForSelector('#toasts .toast:has-text("Boom")');

    // Sidebar must have restored highlight to i1 and unread dot to i2 (not left stale by drawn cache!)
    assert.equal(await page.locator('#tree a.row.inst[href="#/i1"].on').count(), 1, 'highlight restored to i1');
    assert.equal(await page.locator('#tree a.row.inst[href="#/i2"].on').count(), 0, 'optimistic highlight cleared from failed i2');
    assert.equal(await page.locator('#tree a.row.inst[href="#/i2"] .dot.u').count(), 1, 'unread dot restored on failed i2');
    assert.deepEqual(pageErrors, ['Boom']);
  } finally {
    await page.close();
  }
});

test('[P1] Sidebar row gear/plus action aborts if navigateToHash() is aborted mid-flight', async () => {
  const workspaces = [
    {
      id: 'w1',
      name: 'Alpha',
      manage: true,
      owners: [ownerEmail],
      members: [],
      archived: false,
      mine: true,
      grants: [],
      reads: [],
      readers: [],
      moved: [],
      agents: '',
      series: [{
        id: 's1', name: 'Series One', owner: ownerEmail, epoch: 1, since: '2026-12-01T00:00:00.000Z',
        consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
        archived: false, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [mkInst('i1', '2026-01')],
      }],
    },
    {
      id: 'w2',
      name: 'Beta',
      manage: true,
      owners: [ownerEmail],
      members: [],
      archived: false,
      mine: true,
      grants: [],
      reads: [],
      readers: [],
      moved: [],
      agents: '',
      series: [{
        id: 's2', name: 'Series Two', owner: ownerEmail, epoch: 1, since: '2026-12-01T00:00:00.000Z',
        consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w2', logins: [], autonomous: true },
        archived: false, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [mkInst('i2', '2026-02')],
      }],
    },
  ];
  const { page, customHandlers, pageErrors } = await openApp({ workspaces });
  try {
    // Expand w2 and hover s2 so its gear button becomes visible
    await page.click('#tree .row.ws:has(> a[href="#/w2"]) .chev');
    await page.waitForSelector('#tree .row.ser:has(> a[href="#/s2"])');
    await page.hover('#tree .row.ser:has(> a[href="#/s2"])');
    await page.waitForSelector('#tree [data-act="settings"][data-id="s2"]');

    const i2Started = Promise.withResolvers<void>();
    const i2Release = Promise.withResolvers<void>();
    customHandlers.push(async (url, _m, r) => {
      if (url.pathname === '/api/instances/i2') {
        i2Started.resolve();
        await i2Release.promise;
        try { await r.fulfill({ json: mkDetail('i2', '2026-02') }); } catch {}
        return true;
      }
      return false;
    });

    // Click s2's gear button, then abort by clicking back to i1 while i2 fetch is still pending
    await page.click('#tree [data-act="settings"][data-id="s2"]');
    await i2Started.promise;
    await page.click('#tree a.row.inst[href="#/i1"]');
    i2Release.resolve();
    await page.waitForTimeout(150);

    assert.equal(await page.evaluate(() => eval('pv')), null, 'aborted sidebar gear action must NOT open settings for wrong cur');
    assert.equal(await page.evaluate(() => (eval('cur') as any)?.s?.id), 's1');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P2] Reject busy guard preserves disabled Approve button during active run and disabled pa-btn styling applies', async () => {
  const details = {
    i1: mkDetail('i1', '2026-01', {
      run: { n: 1, browsers: [], yours: [], cost: 0 },
      log: [
        { seq: 1, at: '2026-12-09T10:00:00.000Z', by: ownerEmail, op: 'create' },
        { seq: 2, at: '2026-12-09T10:01:00.000Z', by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', text: 'Send file to bank?' },
      ],
      waiting: [{ who: ownerEmail, seq: 2 }],
      decidableProposals: [2],
    }),
  };
  const { page, customHandlers, pageErrors } = await openApp({ details });
  try {
    await page.evaluate(() => { (eval('ui') as any).open = true; (eval('renderLog') as () => void)(); });
    await page.waitForSelector('#conv .post[data-seq="2"] [data-act="reply"][data-mode="reject"]');

    // Check Approve button is initially disabled during active run
    assert.equal(await page.locator('#conv .post[data-seq="2"] [data-act="approve"]').isDisabled(), true);

    // Verify CSS disabled styling for .post .pa .pa-btn:disabled
    const disabledStyle = await page.evaluate(() => {
      const btn = document.querySelector('#conv .post[data-seq="2"] > .pa .pa-btn.approve') as HTMLButtonElement;
      const wasDisabled = btn.disabled;
      btn.disabled = true;
      const cs = getComputedStyle(btn);
      const out = { opacity: cs.opacity, cursor: cs.cursor };
      btn.disabled = wasDisabled;
      return out;
    });
    assert.equal(disabledStyle.opacity, '0.45');
    assert.equal(disabledStyle.cursor, 'default');

    // Open Reject box and make POST /api/messages fail so finally runs while DOM stays mounted
    customHandlers.push((url, method, r) => {
      if (method === 'POST' && url.pathname === '/api/messages') {
        r.fulfill({ status: 500, body: 'Temporary failure' });
        return true;
      }
      return false;
    });

    await page.click('#conv .post[data-seq="2"] > .pa [data-mode="reject"]');
    await page.click('#conv .post[data-seq="2"] [data-act="reject"]');
    await page.waitForSelector('#toasts .toast:has-text("Temporary failure")');
    await page.waitForFunction(() => !document.querySelector('#conv .post[data-seq="2"] [data-act="reject"][aria-busy]'));

    assert.equal(await page.locator('#conv .post[data-seq="2"] [data-act="approve"]').isDisabled(), true, 'Approve stays disabled after Reject busy guard finishes');
    assert.equal(await page.locator('#conv .post[data-seq="2"] [data-act="reject"]').isDisabled(), false, 'Reject re-enabled after failure');
    assert.deepEqual(pageErrors, ['Temporary failure']);
  } finally {
    await page.close();
  }
});

test('[P2] toggleAudit() rapid toggle ignores stale trace responses and keeps loading state until latest resolves', async () => {
  const { page, customHandlers, pageErrors } = await openApp();
  try {
    await page.evaluate(() => { (eval('ui') as any).open = true; (eval('renderLog') as () => void)(); });
    let traceCalls = 0;
    const req1Started = Promise.withResolvers<void>();
    const req1Release = Promise.withResolvers<void>();
    const req2Started = Promise.withResolvers<void>();
    const req2Release = Promise.withResolvers<void>();

    customHandlers.push(async (url, _m, r) => {
      if (url.pathname === '/api/instances/i1/trace') {
        const idx = ++traceCalls;
        if (idx === 1) {
          req1Started.resolve();
          await req1Release.promise;
          try { await r.fulfill({ json: [{ at: '2026-12-09T10:01:00.000Z', kind: 'say', text: 'STALE_TRACE' }] }); } catch {}
          return true;
        }
        req2Started.resolve();
        await req2Release.promise;
        await r.fulfill({ json: [{ at: '2026-12-09T10:02:00.000Z', kind: 'say', text: 'FRESH_TRACE' }] });
        return true;
      }
      return false;
    });

    // Rapidly toggle: Audit (req1) -> Conversation -> Audit (req2)
    await page.click('#log .seg [data-act="audit"]');
    await req1Started.promise;
    await page.click('#log .seg [data-act="audit"]');
    await page.click('#log .seg [data-act="audit"]');
    await req2Started.promise;

    // Release stale req1 first; Audit must stay on Loading… and ignore STALE_TRACE
    req1Release.resolve();
    await page.waitForTimeout(80);
    assert.match(await page.locator('#audit').innerText(), /Loading…/, 'stale req1 must not clear req2 loading spinner');
    assert.doesNotMatch(await page.locator('#audit').innerText(), /STALE_TRACE/);

    // Release fresh req2 -> FRESH_TRACE renders with zero error toasts
    req2Release.resolve();
    await page.waitForSelector('#audit:has-text("FRESH_TRACE")');
    assert.deepEqual(await page.locator('#toasts .toast').allTextContents(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P2] Failed Excel sheet load renders error instead of infinite Loading… and recovers cleanly on retry', async () => {
  const { page, customHandlers, pageErrors } = await openApp();
  try {
    let sheet1Mode: 'err-msg' | 'err-empty' | 'ok' = 'err-msg';
    customHandlers.push((url, _m, r) => {
      if (url.pathname.startsWith('/preview/')) {
        if (url.searchParams.get('sheet') === '1') {
          if (sheet1Mode === 'err-msg') {
            r.fulfill({ status: 500, body: 'Corrupt sheet XML' });
          } else if (sheet1Mode === 'err-empty') {
            r.fulfill({ status: 500, body: '' });
          } else {
            r.fulfill({ json: { name: 'Summary', truncated: false, rows: [['Recovered']] } });
          }
          return true;
        }
        r.fulfill({ json: { sheets: [{ name: 'Data', at: 0, rows: [['A']] }, { name: 'Summary', at: 1 }] } });
        return true;
      }
      return false;
    });

    await page.evaluate(() => (eval('preview') as (p: string) => Promise<void>)('working/book.xlsx'));
    await page.waitForSelector('#pv table.sh td:text-is("A")');

    // First click fails with server message -> renders error instead of staying stuck on Loading…
    await page.click('#pv .tabs [data-act="sheet"][data-k="1"]');
    await page.waitForSelector('#pv .pvb .empty:has-text("Corrupt sheet XML")');
    assert.doesNotMatch(await page.locator('#pv .pvb').innerText(), /Loading…/);

    // Second click fails with empty body -> renders fallback message instead of Loading…
    sheet1Mode = 'err-empty';
    await page.click('#pv .tabs [data-act="sheet"][data-k="1"]');
    await page.waitForSelector('#pv .pvb .empty:has-text("Failed to load sheet")');
    assert.doesNotMatch(await page.locator('#pv .pvb').innerText(), /Loading…/);

    // Third click succeeds -> clears error and displays rows
    sheet1Mode = 'ok';
    await page.click('#pv .tabs [data-act="sheet"][data-k="1"]');
    await page.waitForSelector('#pv table.sh td:text-is("Recovered")');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('[P2] applySummaryRow() and patch() propagate s.single task rename to s.name', async () => {
  const workspaces = [{
    id: 'w1',
    name: 'Finance',
    manage: true,
    owners: [ownerEmail],
    members: [],
    archived: false,
    mine: true,
    grants: [],
    reads: [],
    readers: [],
    moved: [],
    agents: '',
    series: [{
      id: 'sSingle',
      name: 'Initial Task',
      single: true,
      owner: ownerEmail,
      epoch: 1,
      since: '2026-12-01T00:00:00.000Z',
      consent: { by: ownerEmail, at: '2026-12-01T00:00:00.000Z', workspace: 'w1', logins: [], autonomous: true },
      archived: false,
      requests: [],
      notes: 0,
      noteNotices: [],
      wakes: [],
      instances: [mkInst('iSingle', 'Initial Task')],
    }],
  }];
  const details = { iSingle: mkDetail('iSingle', 'Initial Task') };
  const { page, pageErrors } = await openApp({ workspaces, details, initialHash: '#/iSingle' });
  try {
    // 1. applySummaryRow() updates s.name when s.single task label changes
    const afterSummary = await page.evaluate(() => {
      const s = (eval('tree') as any)[0].series[0], i = s.instances[0];
      (eval('applySummaryRow') as (r: unknown) => boolean)({ ...i, label: 'Renamed via summary' });
      return { sName: s.name, iLabel: i.label };
    });
    assert.deepEqual(afterSummary, { sName: 'Renamed via summary', iLabel: 'Renamed via summary' });

    // 2. patch() updates s.name when s.single task label changes
    details.iSingle.summary = mkInst('iSingle', 'Renamed via patch');
    const afterPatch = await page.evaluate(async () => {
      await (eval('patch') as (ids: string[]) => Promise<void>)(['iSingle']);
      const s = (eval('tree') as any)[0].series[0], i = s.instances[0];
      return { sName: s.name, iLabel: i.label };
    });
    assert.deepEqual(afterPatch, { sName: 'Renamed via patch', iLabel: 'Renamed via patch' });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('infinite-instance frontend: conversation windowing, bySeq with colliding corrected seq, itemHistory off-screen fallback, and Also used cap', async () => {
  const log: Record<string, unknown>[] = [
    { seq: 1, at: '2026-12-01T00:00:00.000Z', by: ownerEmail, op: 'create' },
    // Upload + point + remove for a historical u2 upload item (no item op)
    { seq: 2, at: '2026-12-01T00:01:00.000Z', by: ownerEmail, op: 'upload', file: 'upload/oct_bank.csv', pane: 'in', onto: null, sha256: 'abc' },
    { seq: 3, at: '2026-12-01T00:01:01.000Z', by: 'server', op: 'point', item: 'u2', file: 'upload/oct_bank.csv', cause: 2 },
    { seq: 4, at: '2026-12-01T00:02:00.000Z', by: 'agent', op: 'remove', item: 'u2' },
    // Named agent item + remove with metadata
    { seq: 5, at: '2026-12-01T00:03:00.000Z', by: 'agent', op: 'item', item: 'old-report', name: 'October Report', kind: 'output', file: 'working/oct_report.txt' },
    { seq: 6, at: '2026-12-01T00:04:00.000Z', by: 'agent', op: 'remove', item: 'old-report', name: 'October Report', kind: 'output', file: 'working/oct_report.txt' },
    // Comment on removed upload item u2 (waiting on owner -> pinned even outside 40-item window!)
    { seq: 7, at: '2026-12-01T00:05:00.000Z', by: 'agent', op: 'comment', thread: 'c7', item: 'u2', ask: 'question', text: 'Check October bank upload please' },
    // Colliding corrected entry sharing seq: 7 (must NOT clobber c7 in bySeq!)
    { seq: 7, at: '2026-12-01T00:05:30.000Z', by: ownerEmail, op: 'corrected', inst: 'i2', label: '2026-02', text: 'Outcome on i2' },
    // Comment on removed agent item with 7 cited files for Also used cap
    { seq: 9, at: '2026-12-01T00:06:00.000Z', by: 'agent', op: 'comment', thread: 'c9', item: 'old-report', text: 'Cited files on old report, see c7', files: ['working/a1.txt', 'working/a2.txt', 'working/a3.txt', 'working/a4.txt', 'working/a5.txt', 'working/a6.txt', 'working/a7.txt'] },
  ];
  let seq = 10;
  for (let i = 1; i <= 50; i++) {
    log.push({ seq: seq++, at: `2026-12-02T00:${String(Math.floor(i / 2)).padStart(2, '0')}:${String((i % 2) * 30).padStart(2, '0')}.000Z`, by: ownerEmail, op: 'comment', thread: `c${seq - 1}`, text: `Turn ${i}` });
  }
  const details = {
    i1: mkDetail('i1', '2026-01', {
      doc: { rev: 3, status: 'open', items: [] },
      log,
      waiting: [{ who: ownerEmail, seq: 7 }],
    }),
  };
  const { page, customHandlers, pageErrors } = await openApp({ details });
  try {
    customHandlers.push(async (url, _m, r) => {
      if (url.pathname === '/preview/i1/upload/oct_bank.csv') {
        await r.fulfill({ json: { sheets: [{ name: 'oct_bank', rows: [['date', 'amount'], ['2026-10-01', 100]] }] } });
        return true;
      }
      return false;
    });

    // Conversation windowing: 52 threads total -> 40 latest + 1 pinned waiting thread (c7) visible; Load earlier button shows 11 more.
    const loadBtn = page.locator('#conv button[data-act="conv-more"]');
    await loadBtn.waitFor();
    assert.match(await loadBtn.innerText(), /Load earlier \(11 more\)/);
    // Pinned waiting thread c7 is visible and shows recovered upload stem name + (off screen)!
    const c7On = page.locator('#conv .thread[data-thread="c7"] .on');
    await c7On.waitFor();
    assert.match(await c7On.innerText(), /oct_bank \(off screen\)/);

    // Clicking off-screen opencard opens Preview on its last file instead of dead click!
    await c7On.locator('a[data-act="opencard"]').click();
    await page.waitForSelector('#pv[open] .pvb:has-text("2026-10-01")');
    await page.click('#pv [data-act="unpv"]');

    // Clicking Load earlier reveals remaining 11 threads (including c9 with October Report (off screen) and valid c7 cref!)
    await loadBtn.click();
    assert.equal(await loadBtn.count(), 0);
    const c9 = page.locator('#conv .thread[data-thread="c9"]');
    await c9.waitFor();
    assert.match(await c9.locator('.on').innerText(), /October Report \(off screen\)/);
    // Verify c7 cref resolved via bySeq despite colliding corrected entry with seq 7
    const c7Ref = c9.locator('a.cref[data-seq="7"]');
    assert.equal(await c7Ref.count(), 1);
    assert.match((await c7Ref.getAttribute('title')) ?? '', /Check October bank upload please/);

    // Also used capped at latest 5 + Show all (7)
    const alsoRows = page.locator('#ins .also > div:not(.ah)');
    assert.equal(await alsoRows.count(), 5);
    const alsoBtn = page.locator('#ins .also [data-act="also-all"]');
    assert.equal(await alsoBtn.innerText(), 'Show all (7)');
    await alsoBtn.click();
    assert.equal(await alsoRows.count(), 7);
    assert.equal(await alsoBtn.innerText(), 'Show fewer');

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('UI tightening: compact Output tiles, 3-row preview card replacing Destination with Sent + collapsible Receipt, Made from chips (+N more), JSON table, and no lineage hover shading', async () => {
  const details = {
    i1: mkDetail('i1', '2026-01', {
      doc: {
        rev: 2,
        status: 'open',
        items: [
          { id: 'in1', kind: 'input', name: 'Mails 09-12', file: 'upload/mails.csv' },
          { id: 'in2', kind: 'input', name: 'Log book (live)', file: 'working/logbook.xlsx' },
          { id: 'in3', kind: 'input', name: 'Log book judgments', file: 'working/judgments.md' },
          { id: 'in4', kind: 'input', name: 'FX table December', file: 'working/fx.csv' },
          {
            id: 'out-sent',
            kind: 'output',
            name: 'Log book rows 09-12 → LogBook A301:E332',
            file: 'working/rows_20261209_values.json',
            headline: '32 rows for 09-12',
            destination: 'OneDrive FNA hold payment / Shared / 2026 Hold Request Ticket log book update by AI.xlsx (after sign-off)',
            from: ['in1', 'in2', 'in3', 'in4'],
          },
          {
            id: 'out-pending',
            kind: 'output',
            name: 'Pending summary pack',
            file: 'working/summary_pack.json',
            destination: 'OneDrive Finance / Monthly / Summary.xlsx',
          },
        ],
      },
      log: [
        { seq: 1, at: '2026-12-09T08:00:00.000Z', by: ownerEmail, op: 'create' },
        { seq: 2, at: '2026-12-09T08:55:00.000Z', by: 'agent', op: 'point', item: 'out-sent', file: 'working/rows_20261209_values.json' },
        { seq: 3, at: '2026-12-09T08:56:00.000Z', by: 'agent', op: 'point', item: 'out-pending', file: 'working/summary_pack.json' },
        { seq: 4, at: '2026-12-09T09:41:00.000Z', by: 'agent', op: 'delivered', item: 'out-sent', to: 'OneDrive FNA hold payment / Shared / 2026 Hold Request Ticket log book update by AI.xlsx', receipt: 'item 01ERYYIF567890ABCDEF · eTag "v123"' },
      ],
    }),
  };
  const { page, customHandlers, pageErrors } = await openApp({ details });
  try {
    customHandlers.push(async (url, _m, r) => {
      if (url.pathname === '/files/i1/working/rows_20261209_values.json') {
        await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ values: [['Ticket', 'Amount'], ['T-101', 450]] }) });
        return true;
      }
      return false;
    });

    // 1. Sent Output tile: compact ✓ Sent badge, no raw filename element, no stacked grey .dst line
    const sentTile = page.locator('#outs .tile[data-item="out-sent"]');
    await sentTile.waitFor();
    assert.equal(await sentTile.locator('.file').count(), 0, 'raw filename dropped from tile');
    assert.equal(await sentTile.locator('.dst').count(), 0, 'grey destination not stacked on tile');
    assert.match(await sentTile.locator('.sent').innerText(), /✓ Sent/);
    assert.match((await sentTile.getAttribute('title')) ?? '', /rows_20261209_values\.json/);

    // 2. Unsent Output tile with destination shows Pending
    const pendTile = page.locator('#outs .tile[data-item="out-pending"]');
    assert.equal(await pendTile.locator('.tile-st.pending').innerText(), 'Pending');

    // 3. Normal hover only — hovering out-sent does NOT add .made or .far to its inputs
    await sentTile.hover();
    assert.equal(await page.locator('#panes .made').count(), 0);
    assert.equal(await page.locator('#panes .far').count(), 0);

    // 4. Open preview card: human title in .cf, green delivery replaces Destination, receipt collapsed, Made from chips collapse past 3, JSON 2D array renders as table
    await sentTile.click();
    await page.waitForSelector('#card .cf');
    assert.equal(await page.locator('#card .cf').innerText(), 'Log book rows 09-12 → LogBook A301:E332');
    assert.match(await page.locator('#card .cp').first().innerText(), /rows_20261209_values\.json/);
    assert.doesNotMatch(await page.locator('#card .cp-dest').innerText(), /Destination:/, 'green Sent replaces grey Destination once delivered');
    assert.match(await page.locator('#card .cp-dest .sent').innerText(), /OneDrive FNA hold payment \/ … \/ 2026 Hold Request Ticket log book update by AI\.xlsx/);
    assert.equal(await page.locator('#card details.rcpt').getAttribute('open'), null, 'raw receipt collapsed by default');
    await page.click('#card details.rcpt summary');
    assert.match(await page.locator('#card .rcpt-body').innerText(), /01ERYYIF567890ABCDEF/);

    // Made from chips: 3 visible + "+1 more" button -> clicking expands to all 4
    assert.equal(await page.locator('#card .from-chip').count(), 3);
    assert.equal(await page.locator('#card .from-more').innerText(), '+1 more');
    await page.click('#card .from-more');
    assert.equal(await page.locator('#card .from-chip').count(), 4);

    // JSON values array renders as table inside card preview
    await page.waitForSelector('#card .cpv table.json-tbl td:text-is("T-101")');

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('multi-run lazy Audit (10 runs & >25 runs), Load earlier draft preservation, /delta live merge, >200-deep thread, and op:dismiss rendering', async () => {
  const mkMultiRunLog = (nRuns: number) => {
    const out: Record<string, unknown>[] = [{ seq: 1, at: '2026-12-01T00:00:00.000Z', by: ownerEmail, op: 'create' }];
    let seq = 2;
    // Proposal + dismiss entry to verify reader-floor rendering in Conversation & Audit
    out.push({ seq: seq++, at: '2026-12-01T00:01:00.000Z', by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', text: 'Send draft?' });
    out.push({ seq: seq++, at: '2026-12-01T00:02:00.000Z', by: ownerEmail, op: 'dismiss', thread: 'c2', on: 2, quiet: true, text: 'Not needed' });
    for (let r = 1; r <= nRuns; r++) {
      const mm = String(r % 60).padStart(2, '0');
      out.push({ seq: seq++, at: `2026-12-02T01:${mm}:00.000Z`, by: 'server', op: 'run', run: r, runner: ownerEmail });
      out.push({ seq: seq++, at: `2026-12-02T01:${mm}:10.000Z`, by: 'server', op: 'done', run: r, seen: seq - 2, cost: 0.01, aborted: false });
    }
    return out;
  };
  const log10 = mkMultiRunLog(10);
  const log27 = mkMultiRunLog(27);
  // Add 210 extra comment threads to log27 so c2 is >200 items back (tests >200-deep act === 'thread'!)
  let s27 = log27.length + 1;
  for (let k = 1; k <= 210; k++) {
    log27.push({ seq: s27, at: '2026-12-03T00:00:00.000Z', by: ownerEmail, op: 'comment', thread: `c${s27}`, text: `Filler thread ${k}` });
    s27++;
  }

  const traceHits: string[] = [];
  let deltaHits = 0;
  const details = {
    i1: mkDetail('i1', '2026-01', { delta: true, doc: { rev: 1, status: 'open', items: [] }, log: log10 }),
    i2: mkDetail('i2', '2026-02', { delta: true, doc: { rev: 1, status: 'open', items: [] }, log: log27 }),
  };
  const { page, customHandlers, pageErrors } = await openApp({ details });
  try {
    customHandlers.push(async (url, _m, r) => {
      if (url.pathname.endsWith('/trace')) {
        traceHits.push(url.pathname + url.search);
        const run = url.searchParams.get('run') ?? 'all';
        await r.fulfill({ json: [{ kind: 'say', at: '2026-12-02T01:00:05.000Z', text: `Trace step for run ${run}` }] });
        return true;
      }
      if (url.pathname === '/api/instances/i1/delta') {
        deltaHits++;
        const afterCount = Number(url.searchParams.get('afterCount'));
        const nextSeq = afterCount + 1;
        await r.fulfill({
          json: {
            reset: false,
            afterCount,
            entries: [{ seq: nextSeq, at: '2026-12-04T00:00:00.000Z', by: ownerEmail, op: 'comment', thread: `c${nextSeq}`, text: 'Live delta message' }],
            standingDelta: { [nextSeq]: 'runner' },
            owner: details.i1.owner,
            waiting: [],
            decidableProposals: [],
            answerableAsks: [],
            noteStates: {},
            noteNotices: [],
            held: [],
            starts: true,
            run: null,
            queued: false,
            summary: details.i1.summary,
          },
        });
        return true;
      }
      return false;
    });

    // 1. op:dismiss renders cleanly in Conversation with zero pending spinner
    await page.waitForSelector('#conv .thread[data-thread="c2"]');
    const c2Text = await page.locator('#conv .thread[data-thread="c2"]').innerText();
    assert.match(c2Text, /Dismissed: Not needed/);
    assert.doesNotMatch(c2Text, /picks it up next/, 'dismissed thread never shows pending spinner');

    // 2. Live /delta merge via patch(['i1']) appends new entry without full GET
    await page.evaluate(async () => { await (eval('patch') as (ids: string[]) => Promise<void>)(['i1']); });
    await page.waitForSelector('#conv:has-text("Live delta message")');
    assert.equal(deltaHits, 1);

    // 3. Multi-run Audit on 10 runs: only Run 10 trace fetched up front, ALL 10 runs start expanded, and Run 10 can be collapsed without snapping back open!
    await page.click('#log .seg [data-act="audit"]');
    await page.waitForSelector('#audit .audit-run[data-run="10"]');
    assert.deepEqual(traceHits, ['/api/instances/i1/trace?run=10']);
    assert.equal(await page.locator('#audit .audit-run[aria-expanded="true"]').count(), 10);
    assert.match(await page.locator('#audit').innerText(), /dismissed c2/);
    // Collapse Run 10 -> stays collapsed (9 expanded)
    await page.click('#audit .audit-run[data-run="10"]');
    assert.equal(await page.locator('#audit .audit-run[data-run="10"]').getAttribute('aria-expanded'), 'false');
    // Click Run 2 (expanded, needs trace) -> lazily fetches ?run=2
    await page.click('#audit .audit-run[data-run="2"]');
    await page.waitForSelector('#audit:has-text("Trace step for run 2")');

    // 4. Switch to i2 (27 runs): >25 runs starts with ONLY Run 27 expanded, and collapsing Run 27 leaves 0 expanded (never snaps back open!)
    await page.click('#tree a.row.inst[href="#/i2"]');
    await page.waitForSelector('#audit .audit-run[data-run="27"]');
    assert.equal(await page.locator('#audit .audit-run[aria-expanded="true"]').count(), 1);
    assert.equal(await page.locator('#audit .audit-run[data-run="27"]').getAttribute('aria-expanded'), 'true');
    await page.click('#audit .audit-run[data-run="27"]');
    assert.equal(await page.locator('#audit .audit-run[aria-expanded="true"]').count(), 0, 'collapsing the sole open run stays collapsed');

    // 5. Switch to Conversation on i2: 'Load earlier' preserves active #newcomment draft & quiet checkbox!
    await page.click('#log .seg [data-act="audit"]');
    await page.waitForSelector('#conv button[data-act="conv-more"]');
    await page.fill('#newcomment', 'Unsent draft survives load earlier');
    await page.check('#comment-quiet');
    await page.click('#conv button[data-act="conv-more"]');
    assert.equal(await page.inputValue('#newcomment'), 'Unsent draft survives load earlier');
    assert.equal(await page.isChecked('#comment-quiet'), true);
    await page.fill('#newcomment', '');

    // 6. Opening a >200-deep thread via act === 'thread' sets alone mode with data-thread attribute intact
    await page.evaluate(() => {
      const btn = document.createElement('button');
      btn.dataset.act = 'thread';
      btn.dataset.thread = 'c2';
      document.body.appendChild(btn);
      btn.click();
      btn.remove();
    });
    await page.waitForSelector('#conv .thread[data-thread="c2"]');
    assert.match(await page.locator('#conv .thread[data-thread="c2"]').innerText(), /Dismissed: Not needed/);

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('inline quiet Dismiss in #needs/posts and split Waiting on you (Proposals vs Questions + >7d bulk dismiss)', async () => {
  const tenDaysAgo = new Date(Date.now() - 10 * 86400e3).toISOString();
  const oneHourAgo = new Date(Date.now() - 3600e3).toISOString();
  const messagesPosted: any[] = [];
  const log1: any[] = [
    { seq: 1, at: tenDaysAgo, by: ownerEmail, op: 'create' },
    { seq: 2, at: tenDaysAgo, by: 'agent', op: 'comment', thread: 'c2', ask: 'proposal', text: 'Send old wire?' },
    { seq: 3, at: tenDaysAgo, by: 'agent', op: 'comment', thread: 'c3', ask: 'question', text: 'Old question from 10d ago?' },
    { seq: 4, at: oneHourAgo, by: 'agent', op: 'comment', thread: 'c4', ask: 'question', text: 'Fresh question from 1h ago?' },
    { seq: 5, at: tenDaysAgo, by: 'agent', op: 'comment', thread: 'c5', ask: true, text: 'Legacy ask from 10d ago?' },
  ];
  let curAsks = [
    { who: ownerEmail, kind: 'proposal', seq: 2, at: tenDaysAgo, excerpt: 'Send old wire?' },
    { who: ownerEmail, kind: 'question', seq: 3, at: tenDaysAgo, excerpt: 'Old question from 10d ago?' },
    { who: ownerEmail, kind: 'question', seq: 4, at: oneHourAgo, excerpt: 'Fresh question from 1h ago?' },
    { who: ownerEmail, kind: 'ask', seq: 5, at: tenDaysAgo, excerpt: 'Legacy ask from 10d ago?' },
  ];
  let deltaHits = 0;
  const buildDetail = () => mkDetail('i1', '2026-01', {
    delta: true,
    doc: { rev: 1, status: 'open', items: [] },
    log: [...log1],
    waiting: curAsks.map(a => ({ who: a.who, seq: a.seq })),
    decidableProposals: curAsks.filter(a => a.kind === 'proposal' || a.kind === 'ask').map(a => a.seq),
    dismissibleAsks: curAsks.map(a => a.seq),
    summary: { id: 'i1', label: '2026-01', status: 'open', rev: 1, running: false, queued: false, asks: curAsks, wakes: [], fired: null, owner: ownerEmail, cost: 0, active: oneHourAgo, unread: false, outcomes: 0, deleted: null, recentOutcomes: 0 },
  });
  const treePayload = () => [{
    id: 'w1', name: 'Ops', archived: false, owners: [ownerEmail], members: [], manage: true, mine: true,
    agents: '', proposal: null, moved: [], reads: [], readers: [], grants: [],
    series: [{
      id: 's1', name: 'Recon', archived: false, single: false, owner: ownerEmail, ownerUnavailable: false,
      epoch: 1, since: tenDaysAgo, consent: { by: ownerEmail, workspace: 'w1', logins: [], autonomous: false, at: tenDaysAgo },
      scheduleRevision: '0', wakes: [], fired: null, notes: 0, noteNotices: [], requests: [],
      instances: [buildDetail().summary],
    }, {
      id: 's2', name: 'CollabSeries', archived: false, single: false, owner: 'other@demo.test', ownerUnavailable: false,
      epoch: 1, since: tenDaysAgo, consent: { by: 'other@demo.test', workspace: 'w1', logins: [], autonomous: false, at: tenDaysAgo },
      scheduleRevision: '0', wakes: [], fired: null, notes: 0, noteNotices: [], requests: [],
      instances: [{
        id: 'i2', label: '2026-01', status: 'open', rev: 1, running: false, queued: false,
        asks: [{ who: ownerEmail, kind: 'question', seq: 2, at: tenDaysAgo, excerpt: 'Named collab question' }],
        wakes: [], fired: null, owner: 'other@demo.test', cost: 0, active: tenDaysAgo, unread: false, outcomes: 0, deleted: null, recentOutcomes: 0,
      }],
    }],
  }];

  const { page, customHandlers, pageErrors } = await openApp({ details: { i1: buildDetail() } });
  try {
    customHandlers.push(async (url, method, r) => {
      if (url.pathname === '/api' && method === 'GET') {
        await r.fulfill({ json: treePayload() });
        return true;
      }
      if (url.pathname === '/api/instances/i1' && method === 'GET') {
        await r.fulfill({ json: buildDetail() });
        return true;
      }
      if (url.pathname === '/api/instances/i1/delta' && method === 'GET') {
        deltaHits++;
        const afterCount = Number(url.searchParams.get('afterCount'));
        const det = buildDetail();
        await r.fulfill({
          json: {
            reset: false,
            afterCount,
            entries: det.log.slice(afterCount),
            standingDelta: {},
            wakeCheck: null,
            starts: true,
            run: null,
            queued: false,
            owner: det.owner,
            waiting: det.waiting,
            decidableProposals: det.decidableProposals,
            answerableAsks: [],
            dismissibleAsks: det.dismissibleAsks,
            noteStates: {},
            noteNotices: [],
            held: [],
            summary: det.summary,
          },
        });
        return true;
      }
      if (url.pathname === '/api/messages' && method === 'POST') {
        const body = r.request().postDataJSON();
        messagesPosted.push(body);
        if (body.how === 'dismiss') {
          const seq = Number(String(body.id).slice(1));
          curAsks = curAsks.filter(a => a.seq !== seq);
          log1.push({ seq: log1.length + 1, at: new Date().toISOString(), by: ownerEmail, op: 'dismiss', thread: `c${seq}`, on: seq, quiet: true });
          await r.fulfill({ json: { ok: true, id: body.id, seq: log1.length } });
          return true;
        }
        if (Array.isArray(body.dismissAsks)) {
          const dismissed: any[] = [];
          for (const pair of body.dismissAsks) {
            const seq = Number(String(pair.id).slice(1));
            curAsks = curAsks.filter(a => a.seq !== seq);
            log1.push({ seq: log1.length + 1, at: new Date().toISOString(), by: ownerEmail, op: 'dismiss', thread: `c${seq}`, on: seq, quiet: true });
            dismissed.push({ instance: pair.instance, id: pair.id, seq: log1.length });
          }
          await r.fulfill({ json: { dismissed, skipped: [] } });
          return true;
        }
      }
      return false;
    });

    await page.evaluate(() => (eval('refresh') as () => Promise<void>)());
    // When Conversation drawer is open, #needs deduplicates into a compact jump bar; closing the drawer reveals full inline Dismiss rows.
    await page.waitForSelector('#needs .needs-jump');
    await page.click('#bar [data-act="panel"]');
    await page.waitForSelector('#needs [data-act="ask-dismiss"]');

    // 1. #needs strip (when drawer is closed) and postHtml() both show inline Dismiss buttons for series owner
    assert.equal(await page.locator('#needs [data-act="ask-dismiss"]').count(), 4);
    await page.click('#bar [data-act="panel"]');
    assert.equal(await page.locator('#conv .post[data-seq="4"] .pa [data-act="ask-dismiss"]').count(), 1);

    // FE-2 regression: open an inline reply draft on c3 (10d-old question) BEFORE bulk dismissing >7d questions!
    await page.click('#conv .post[data-seq="3"] .pa [data-act="reply"]');
    await page.fill('#conv .post[data-seq="3"] .reply textarea', 'Draft on old question');

    // 2. Open Waiting on you: Proposals (2, NO bulk dismiss!) vs Questions (3 total: 2 owned + 1 collaborator-named without Dismiss!)
    await page.click('#tree [data-act="waiting"]');
    await page.waitForSelector('#pv .wt-sub-propose');
    assert.match(await page.locator('#pv .wt-sub-propose').innerText(), /Proposals \(2\)/);
    assert.equal(await page.locator('#pv .wt-sub-propose button').count(), 0, 'Proposals NEVER have a bulk dismiss button');
    assert.match(await page.locator('#pv .wt-sub-ask').innerText(), /Questions \(3\)/);
    assert.equal(await page.locator('#pv .wt-proposal[data-seq="2"] a').getAttribute('href'), '#/i1/c2');
    assert.equal(await page.locator('#pv .wt-question[data-seq="3"] a').getAttribute('href'), '#/i1/c3');
    // Only 1 owned old question (>7d) qualifies for bulk dismiss — collaborator's 10d-old question in s2 MUST NOT be included!
    assert.match(await page.locator('#pv [data-act="ask-dismiss-old"]').innerText(), /Dismiss old questions \(>7d\) \(1\)/);
    assert.equal(await page.locator('#pv .wt-question[data-inst="i2"] [data-act="ask-dismiss"]').count(), 0, 'non-owner never sees Dismiss button');

    // 3. Confirmed bulk dismiss old questions (>7d) sends ONLY owned c3 AND clears open draft so #conv redraws with Dismissed!
    await page.click('#pv [data-act="ask-dismiss-old"]');
    await page.waitForSelector('#ask[open]');
    await page.click('#ask button[value="ok"]');
    await page.waitForSelector('#ask', { state: 'hidden' });
    assert.deepEqual(messagesPosted[0], { dismissAsks: [{ instance: 'i1', id: 'c3' }] });
    assert.equal(await page.locator('#pv [data-act="ask-dismiss-old"]').count(), 0);
    assert.equal(await page.locator('#pv .wt-proposal').count(), 2, 'proposals untouched by bulk question dismiss');
    await page.waitForSelector('#conv .thread[data-thread="c3"]:has-text("Dismissed")');

    // 4. Per-item inline Dismiss on Proposal c2 inside Waiting on you posts quiet how:dismiss and merges /delta dismissibleAsks
    await page.click('#pv .wt-proposal[data-seq="2"] [data-act="ask-dismiss"]');
    await page.waitForFunction(() => document.querySelectorAll('#pv .wt-proposal').length === 1);
    assert.deepEqual(messagesPosted[1], { instance: 'i1', id: 'c2', how: 'dismiss' });
    assert.ok(deltaHits >= 1, 'inline dismiss on open instance refreshes via /delta with updated dismissibleAsks');

    // TEST-04: Clicking #/i1/c5 link inside Waiting on you closes #pv, opens #conv, and highlights c5
    await page.click('#pv .wt-proposal[data-seq="5"] a[href="#/i1/c5"]');
    await page.waitForSelector('#pv', { state: 'hidden' });
    await page.waitForSelector('#conv .post[data-seq="5"]');

    // 5. FE-1 regression: inline Dismiss in #conv post clears open reply draft INCLUDING attached file so #conv redraws cleanly!
    await page.click('#conv .post[data-seq="4"] .pa [data-act="reply"]');
    await page.fill('#conv .post[data-seq="4"] .reply textarea', 'Half typed reply');
    await page.locator('#conv .post[data-seq="4"] .reply input[type="file"]').setInputFiles({
      name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('draft attachment'),
    });
    await page.click('#conv .post[data-seq="4"] .pa [data-act="ask-dismiss"]');
    await page.waitForSelector('#conv .thread[data-thread="c4"]:has-text("Dismissed")');
    assert.deepEqual(messagesPosted[2], { instance: 'i1', id: 'c4', how: 'dismiss' });
    assert.doesNotMatch(await page.locator('#conv .thread[data-thread="c4"]').innerText(), /picks it up next/);
    assert.equal(await page.locator('#conv .post[data-seq="4"] .pa [data-act="ask-dismiss"]').count(), 0);

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('Waiting on you dismisses recorded outcomes, up to the latest one shown, for the series owner alone', async () => {
  const at = new Date(Date.now() - 3600e3).toISOString(), posted: any[] = [];
  let left: { recentOutcomes: number; lastOutcome?: number } = { recentOutcomes: 2, lastOutcome: 9 };
  const inst = (id: string, owner: string, extra: object) => ({
    id, label: '2026-01', status: 'closed', rev: 1, running: false, queued: false, asks: [], wakes: [], fired: null,
    owner, cost: 0, active: at, unread: false, outcomes: 2, deleted: null, ...extra,
  });
  const series = (id: string, name: string, owner: string, instances: object[]) => ({
    id, name, archived: false, single: false, owner, ownerUnavailable: false, epoch: 1, since: at,
    consent: { by: owner, workspace: 'w1', logins: [], autonomous: false, at },
    scheduleRevision: '0', wakes: [], fired: null, notes: 0, noteNotices: [], requests: [], instances,
  });
  const { page, customHandlers, pageErrors } = await openApp({ details: { i1: mkDetail('i1', '2026-01', { summary: inst('i1', ownerEmail, left) }) } });
  try {
    customHandlers.push(async (url, method, r) => {
      if (url.pathname === '/api' && method === 'GET') {
        await r.fulfill({ json: [{
          id: 'w1', name: 'Ops', archived: false, owners: [ownerEmail], members: [], manage: true, mine: true,
          agents: '', proposal: null, moved: [], reads: [], readers: [], grants: [],
          series: [
            series('s1', 'Recon', ownerEmail, [inst('i1', ownerEmail, left)]),
            series('s2', 'Theirs', 'other@demo.test', [inst('i2', 'other@demo.test', { recentOutcomes: 1, lastOutcome: 4 })]),
          ],
        }] });
        return true;
      }
      if (url.pathname === '/api/messages' && method === 'POST') {
        posted.push(r.request().postDataJSON());
        left = { recentOutcomes: 0 };
        await r.fulfill({ body: 'dismissed' });
        return true;
      }
      return false;
    });
    await page.evaluate(() => (eval('refresh') as () => Promise<void>)());
    await page.click('#tree [data-act="waiting"]');
    await page.waitForSelector('#pv .wt-outcome');
    assert.equal(await page.locator('#pv .wt-outcome').count(), 1, "another owner's outcomes are not listed");
    assert.match(await page.locator('#pv .wt-outcome').innerText(), /2 outcomes recorded/);
    await page.click('#pv .wt-outcome [data-act="outcome-dismiss"]');
    await page.waitForSelector('#pv .wt-outcome', { state: 'detached' });
    assert.deepEqual(posted, [{ instance: 'i1', dismissOutcomes: 9 }]);
    assert.equal(await page.locator('#tree [data-act="waiting"]').count(), 0, 'nothing waits any more');
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('PROD-BROWSE-POLISH: Audit wraps long tokens, done.seen clears stale spinners, Receipt survives from-all, List fits 1440px, and Logins passwords live in forms', async () => {
  const longToken = 'AQMkADY3OTkBZWMzLTIxZTAtNDBhOC1hZjBkLWM3YzBhMWI3M2Y1NABGAAADKbcJdXD7ZUqyEcGfLvBeGQcAqvBrM'.repeat(3);
  const items = [
    { id: 'in1', kind: 'input', name: 'Source_Alpha_Long_Unbroken_Identifier_20261210', file: 'working/source_alpha_20261210.csv' },
    { id: 'in2', kind: 'input', name: 'Source Beta', file: 'working/source_beta.csv' },
    { id: 'in3', kind: 'input', name: 'Source Gamma', file: 'working/source_gamma.csv' },
    { id: 'in4', kind: 'input', name: 'Source Delta', file: 'working/source_delta.csv' },
    {
      id: 'out1', kind: 'output',
      name: `Approve_Draft_Long_Unbroken_Batch_${'PCHK20261210000049'.repeat(2)}`,
      file: `working/out/approve_draft_${'PCHK20261210000049'.repeat(2)}.xlsx`,
      destination: 'Air8_Platform/Repayment_Batch_Management/Saved_Not_Submitted/Subfolder_Long_Unbroken_Path',
      headline: `Total_repayment_GBP30754_51_${'SG5IT2612030091T'.repeat(3)}`,
      from: ['in1', 'in2', 'in3', 'in4'],
    },
  ];
  const detail = mkDetail('i1', '2026-01', {
    doc: { rev: 7, status: 'open', items },
    log: [
      { seq: 1, at: '2026-12-10T07:00:00Z', by: ownerEmail, op: 'create', logins: [] },
      { seq: 2, at: '2026-12-10T08:00:00Z', by: ownerEmail, op: 'comment', thread: 'c2', item: 'out1', text: 'Already handled in run 1 without in-thread reply' },
      { seq: 3, at: '2026-12-10T08:01:00Z', by: 'server', op: 'run', run: 1, runner: ownerEmail },
      { seq: 4, at: '2026-12-10T08:02:00Z', by: 'agent', op: 'point', item: 'out1', file: items[4].file },
      { seq: 5, at: '2026-12-10T08:03:00Z', by: 'agent', op: 'delivered', item: 'out1', to: 'Air8 platform, Repayment Batch Management', receipt: 'Repayment batch PCHK20261210000049 saved', run: 1 },
      { seq: 6, at: '2026-12-10T08:04:00Z', by: 'server', op: 'done', run: 1, aborted: false, seen: 2, cost: 0.12 },
      { seq: 7, at: '2026-12-10T09:00:00Z', by: ownerEmail, op: 'comment', thread: 'c7', text: 'Fresh comment posted after run 1' },
    ],
    standing: { 2: 'runner', 7: 'runner' },
  });

  const { page, pageErrors, customHandlers } = await openApp({ details: { i1: detail } });
  await page.setViewportSize({ width: 1440, height: 900 });
  customHandlers.push(async (url, _m, r) => {
    if (url.pathname === '/api/instances/i1/trace') {
      await r.fulfill({ json: [{ kind: 'bash', at: '2026-12-10T08:01:10Z', text: `cd working; KID='${longToken}'`, result: `{'id': '${longToken}'}`, lines: 1 }] });
      return true;
    }
    if (url.pathname.startsWith('/preview/')) {
      await r.fulfill({ json: { kind: 'text', text: 'preview body' } });
      return true;
    }
    if (url.pathname === '/api/logins') {
      await r.fulfill({ json: { logins: [], websites: { portal: { url: 'https://portal.example.test', header: 'API-Key', status: 'active' } }, grants: [], websiteRequests: [], tokens: [] } });
      return true;
    }
    return false;
  });

  try {
    await page.waitForSelector('#conv .thread[data-thread="c2"]');

    // 1. Stale thread c2 (seq 2 <= done.seen 2) has NO pending spinner; fresh thread c7 (seq 7 > done.seen 2) STILL has one.
    const c2Text = await page.locator('#conv .thread[data-thread="c2"]').innerText();
    assert.doesNotMatch(c2Text, /picks it up next/, 'processed thread c2 must not spin forever');
    assert.equal(await page.locator('#conv .thread[data-thread="c2"] .spin').count(), 0);
    const c7Text = await page.locator('#conv .thread[data-thread="c7"]').innerText();
    assert.match(c7Text, /picks it up next/, 'unprocessed thread c7 must keep pending indicator');
    assert.equal(await page.locator('#conv .thread[data-thread="c7"] .spin').count(), 1);

    // 2. Delivered tile card: c2 card preview also has NO spinner, and Receipt <details> survives from-all (+1 more / Show fewer)
    await page.click('#outs .tile[data-item="out1"]');
    await page.waitForSelector('#card:not([hidden])');
    assert.equal(await page.locator('#card .nb .spin').count(), 0, 'card thread preview must not show stale spinner');
    assert.equal(await page.locator('#card .from-chip').count(), 3);
    await page.click('#card details.rcpt summary');
    assert.equal(await page.locator('#card details.rcpt').evaluate(el => (el as HTMLDetailsElement).open), true);
    await page.click('#card [data-act="from-all"]');
    assert.equal(await page.locator('#card .from-chip').count(), 4);
    assert.equal(await page.locator('#card details.rcpt').evaluate(el => (el as HTMLDetailsElement).open), true, 'expanding Made from must keep Receipt open');
    await page.click('#card [data-act="from-all"]');
    assert.equal(await page.locator('#card .from-chip').count(), 3);
    assert.equal(await page.locator('#card details.rcpt').evaluate(el => (el as HTMLDetailsElement).open), true, 'collapsing Made from must keep Receipt open');
    // Closing Receipt then toggling from-all keeps it closed
    await page.click('#card details.rcpt summary');
    await page.click('#card [data-act="from-all"]');
    assert.equal(await page.locator('#card details.rcpt').evaluate(el => (el as HTMLDetailsElement).open), false);
    // Closing and reopening card resets Receipt to closed
    await page.click('#card details.rcpt summary');
    await page.click('#card [data-act="uncard"]');
    await page.waitForSelector('#card', { state: 'hidden' });
    await page.click('#outs .tile[data-item="out1"]');
    await page.waitForSelector('#card:not([hidden])');
    assert.equal(await page.locator('#card details.rcpt').evaluate(el => (el as HTMLDetailsElement).open), false, 'reopened card starts with Receipt collapsed');
    await page.click('#card [data-act="uncard"]');

    // 3. Audit pane wraps long unbroken tokens with zero horizontal overflow
    await page.click('#lh [data-act="audit"]');
    await page.waitForSelector('#audit:not([hidden]) .e code');
    const auditOv = await page.locator('#audit').evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(auditOv.sw <= auditOv.cw + 1, `Audit must not overflow horizontally: scrollWidth=${auditOv.sw} clientWidth=${auditOv.cw}`);

    // 4. List view Outputs table fits within #outs at 1440x900 with zero overflow
    await page.click('[data-act="view"][data-id="list"]');
    await page.waitForSelector('#outs .lst-wrap .lst .lrow');
    const listOv = await page.evaluate(() => {
      const outs = document.querySelector('#outs')!;
      const wrap = document.querySelector('#outs .lst-wrap')!;
      return { outsOv: outs.scrollWidth - outs.clientWidth, wrapOv: wrap.scrollWidth - wrap.clientWidth };
    });
    assert.ok(listOv.outsOv <= 1, `List #outs must not overflow horizontally: ov=${listOv.outsOv}`);
    assert.ok(listOv.wrapOv <= 1, `List table must fit inside .lst-wrap at 1440px: ov=${listOv.wrapOv}`);
    await page.click('[data-act="view"][data-id="tiles"]');

    // 5. Logins modal password fields live inside <form> elements
    await page.click('[data-act="logins"]');
    await page.waitForSelector('#pv[open]');
    await page.click('#pv [data-act="logins-show"][data-id="key"]');
    await page.waitForSelector('#pv #orkey');
    const orphanPasswords = await page.evaluate(() =>
      [...document.querySelectorAll('#pv input[type="password"]')].filter(el => !el.closest('form')).map(el => el.id),
    );
    assert.deepEqual(orphanPasswords, [], 'all password fields in Logins modal must be contained in a <form>');

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('Audit shows selected routes and observed effort without accuracy tiers', async () => {
  const log = [
    { seq: 1, at: '2026-12-09T10:00:00.000Z', by: 'server', op: 'run', run: 1, runner: ownerEmail,
      route: { stakes: 'low', config: { model: 'example/a', thinking: 'high' }, weights: { global: .95, x: .05 }, choice: 'x', draw: .98 } },
    { seq: 2, at: '2026-12-09T10:01:00.000Z', by: 'server', op: 'done', run: 1, cost: .2,
      actual: [{ model: 'example/a', responseModel: 'example/<b>v2</b>', providerThinking: 'medium', turns: 2 }] },
    { seq: 3, at: '2026-12-09T10:02:00.000Z', by: 'server', op: 'run', run: 2, runner: ownerEmail,
      route: { config: { model: 'example/b', thinking: 'medium' }, weights: { main: .8, x: .2 }, choice: 'main', draw: .15, drawDay: '2026-12-09' } },
    { seq: 4, at: '2026-12-09T10:03:00.000Z', by: 'server', op: 'done', run: 2, cost: .2 },
  ];
  const { page, pageErrors } = await openApp({ email: collabEmail, details: { i1: mkDetail('i1', '2026-01', { log }) } });
  try {
    await page.click('#lh [data-act="audit"]');
    await page.waitForSelector('#audit :text("Pi reported")', { timeout: 5000 });
    const text = await page.innerText('#audit');
    assert.match(text, /example\/a · high · selected x \(global 95%, x 5%\) · draw 0\.98/);
    assert.match(text, /example\/b · medium · selected main \(main 80%, x 20%\) · draw 0\.15 · instance day 2026-12-09 HKT/);
    assert.equal(text.match(/instance day/g)?.length, 1, 'historical draws have no instance day');
    assert.doesNotMatch(text, /Accuracy priority|Flexible|\blow\b/);
    assert.match(text, /Pi reported example\/<b>v2<\/b> · medium · 2 turns/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test('admins and users see the same sidebar settings without a routing editor', async () => {
  for (const role of ['admin', 'user']) {
    const { page, requests, pageErrors } = await openApp({ role });
    try {
      assert.deepEqual(await page.locator('#sidefoot .setting').evaluateAll(els => els.map(e => e.getAttribute('data-act'))), ['logins']);
      assert.equal(await page.locator('[data-act=models]').count(), 0);
      assert.ok(!requests.some(r => r.path === '/routing'));
      assert.deepEqual(pageErrors, []);
    } finally { await page.close(); }
  }
});

test('series settings have no accuracy priority controls or requests', async () => {
  for (const email of [ownerEmail, collabEmail]) {
    const { page, requests, pageErrors } = await openApp({ email });
    try {
      await page.hover('#tree .row.ser:has(> a[href="#/s1"])');
      await page.click('#tree [data-act="settings"][data-id="s1"]');
      const settings = page.locator('#pv[open]');
      const text = await settings.innerText();
      assert.match(text, /Who starts runs/);
      assert.doesNotMatch(text, /Accuracy priority|Save priority/i);
      assert.equal(await settings.locator('#series-tier, [data-act=save-tier]').count(), 0);
      assert.ok(!requests.some(r => r.path.startsWith('/api/series/s1/stakes')));
      assert.deepEqual(pageErrors, []);
    } finally { await page.close(); }
  }
});

test('a skipped wake shows its own next time, respects pauses and never borrows another schedule', async () => {
  const { page, pageErrors } = await openApp();
  try {
    const stop = { at: '2026-12-09T10:00:00Z', message: 'No <invoices> yet', schedule: 'daily' };
    const earlier = '2099-01-09T10:00:00Z', later = '2099-01-10T10:00:00Z';
    const wake = { id: 'daily', days: ['sat'], at: later, check: 'working/check.py', target: 's1' };
    const show = async (changes: Record<string, unknown>) => page.evaluate(({ stop, earlier, wake, changes }) => {
      const s = (eval('cur') as any).s;
      s.wakes = [{ ...wake, id: 'other', at: earlier }, { ...wake, ...changes }];
      (eval('data') as any).wakeCheck = stop;
      eval('renderBar()');
      const el = document.querySelector('#bar .wake-check')!;
      return { text: el.textContent, time: el.querySelector('span:last-child')?.getAttribute('title') };
    }, { stop, earlier, wake, changes });
    const recurring = await show({});
    assert.match(recurring.text!, /Skipped this run · No <invoices> yet.*Next scheduled wake/);
    assert.ok(recurring.time?.endsWith(later));
    assert.match((await show({ paused: true })).text!, /Schedule paused$/);
    assert.match((await show({ deadline: earlier })).text!, /Deadline/);
    for (const change of [{ id: 'replacement' }, { days: [] }, { check: undefined }])
      assert.doesNotMatch((await show(change)).text!, /Next scheduled wake|Deadline/);
    assert.deepEqual(pageErrors, []);
  } finally { await page.close(); }
});
