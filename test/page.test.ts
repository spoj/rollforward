import { after, before, test } from 'node:test';
import { fireFixtureRequests, migrateFixtureMessages, readFixtureTree, writeLegacyFixtureTree } from './owner-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { idp } from './idp.ts';
import { writeCatalogFile } from './catalog-fixture.ts';

// The page in a browser, on a copy of the test fixture: menus, names changed in place, settings that save as they change, and the page's
// own dialogs, never the browser's.
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'rf-page-')), root = join(tmp, 'data');
let proc: ChildProcess, browser: Browser, page: Page, entra: Awaited<ReturnType<typeof idp>>;
const native: string[] = [];
const pinnedCsv = 'year,total\n2025,123\n';
const pin = { inst: 'a5c0ff5e1f0d', path: 'working/bank copy.csv', sha256: createHash('sha256').update(pinnedCsv).digest('hex') };

before(async () => {
  cpSync(join(app, 'test', 'fixture'), root, { recursive: true });
  // An open instance of a series of its own, whose agent asks its owner, the admin, to sign off the file it pins.
  const tree = readFixtureTree(root), signed = join(root, 'instances', 'a5c0ff5e1f00');
  tree.workspaces['1b3031035ff6'].members = ['bob@demo.test'];
  tree.series.a5c0ff5e1fee = { name: 'Year-end pack', workspace: '1b3031035ff6' };
  mkdirSync(join(root, 'series', 'a5c0ff5e1fee'));
  mkdirSync(join(signed, 'working'), { recursive: true });
  writeFileSync(join(signed, 'instance.json'), JSON.stringify({ label: '2026-12', series: 'a5c0ff5e1fee' }));
  writeFileSync(join(signed, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(signed, 'working', 'pack.csv'), 'pack\n');
  writeFileSync(join(signed, 'log.jsonl'), [
    { seq: 1, at: '2026-08-01T09:00:00.000Z', by: 'admin@demo.test', op: 'create', from: null, logins: [] },
    { seq: 2, at: '2026-08-01T09:05:00.000Z', by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'The pack is ready to send to the bank.\n\n[The pack](working/pack.csv)', ask: true },
    { seq: 3, at: '2026-08-01T09:10:00.000Z', by: 'server', op: 'run', run: 2, runner: 'admin@demo.test', upto: 1 },
    { seq: 4, at: '2026-08-01T09:12:00.000Z', by: 'server', op: 'done', run: 2, aborted: false, seen: 1, cost: 0 },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  // A closed instance of the same series whose run, asked to, called a connection, added a rule to its process and posted images.
  const called = join(root, 'instances', 'a5c0ff5e1f01');
  mkdirSync(join(called, 'working'), { recursive: true });
  writeFileSync(join(called, 'instance.json'), JSON.stringify({ label: '2026-11', series: 'a5c0ff5e1fee' }));
  writeFileSync(join(called, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
  writeFileSync(join(called, 'working', 'process.md'), 'The year-end pack for the bank.\n- Read the ledger; never write to it.\n');
  writeFileSync(join(called, 'working', 'months.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  writeFileSync(join(called, 'working', 'ledger.csv'), 'month,total\n');
  writeFileSync(join(called, 'log.jsonl'), [
    { seq: 1, at: '2026-08-01T09:00:00.000Z', by: 'admin@demo.test', op: 'create', from: null, logins: ['adb:adb-1.azuredatabricks.net/wh1'] },
    { seq: 2, at: '2026-08-01T09:00:30.000Z', by: 'admin@demo.test', op: 'comment', thread: 'c9', item: null, ref: null, text: 'Read the ledger, and only read it.' },
    { seq: 3, at: '2026-08-01T09:01:00.000Z', by: 'server', op: 'run', run: 1, upto: 2, skills: {} },
    { seq: 4, at: '2026-08-01T09:02:00.000Z', by: 'agent', op: 'call', run: 1, name: 'adb', method: 'POST', path: '/api/2.0/sql/statements', status: 200, bytes: 512 },
    { seq: 5, at: '2026-08-01T09:03:00.000Z', by: 'agent', op: 'call', run: 1, name: 'adb', method: 'POST', path: '/api/2.0/sql/statements', status: 403, bytes: 0, refused: 'adb:adb-1.azuredatabricks.net/wh9 is not ticked for this instance; its runner, admin@demo.test, ticks logins when starting or taking it over' },
    { seq: 6, at: '2026-08-01T09:04:00.000Z', by: 'server', op: 'done', run: 1, aborted: false, seen: 5, cost: 0.01, rules: 1, thread: 'c9' },
    { seq: 7, at: '2026-08-01T09:04:30.000Z', by: 'agent', op: 'comment', thread: 'c10', item: null, ref: null, text: 'The ledger by month.\n\n| ![Ledger](working/months.png) | ![Months](../2026-11/working/months.png) |', files: [{ inst: 'a5c0ff5e1f01', path: 'working/months.png' }, { inst: 'a5c0ff5e1f01', path: 'working/ledger.csv' }] },
    { seq: 8, at: '2026-08-01T09:05:00.000Z', by: 'admin@demo.test', op: 'close' },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  // Another workspace's instance has the same label, but only the admin can read it.
  tree.workspaces.a5c0ff5e1f10 = { name: 'Private archive', owners: ['admin@demo.test'], members: [], archived: true };
  tree.series.a5c0ff5e1f11 = { name: 'Historical pack', workspace: 'a5c0ff5e1f10' };
  const historical = join(root, 'instances', pin.inst);
  mkdirSync(join(historical, 'working'), { recursive: true });
  writeFileSync(join(historical, 'instance.json'), JSON.stringify({ label: '2026-11', series: 'a5c0ff5e1f11' }));
  writeFileSync(join(historical, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
  writeFileSync(join(historical, 'log.jsonl'), JSON.stringify({ seq: 1, at: '2026-08-01T09:00:00.000Z', by: 'admin@demo.test', op: 'create' }) + '\n');
  writeFileSync(join(historical, pin.path), pinnedCsv);
  // An open instance of the same series with two steps, notes in markdown and a tie-out.
  const reviewed = join(root, 'instances', 'a5c0ff5e1f02');
  mkdirSync(join(reviewed, 'working'), { recursive: true });
  writeFileSync(join(reviewed, 'instance.json'), JSON.stringify({ label: '2026-10', series: 'a5c0ff5e1fee' }));
  writeFileSync(join(reviewed, 'working', 'notes.md'), '2 checks pass\n\n- The ledger ties to the pack.\n- **Judgment:** the October accrual is carried at the September rate, as agreed with the controller.\n');
  writeFileSync(join(reviewed, 'working', 'tie.csv'), 'ledger,pack\n');
  writeFileSync(join(reviewed, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [
    { id: 'notes', name: 'Notes', kind: 'step', file: 'working/notes.md' }, { id: 'tie', name: 'Tie-out', kind: 'step', file: 'working/tie.csv' }] }));
  writeFileSync(join(reviewed, 'log.jsonl'), [
    { seq: 1, at: '2026-08-01T09:00:00.000Z', by: 'admin@demo.test', op: 'create', from: null, logins: [] },
    { seq: 2, at: '2026-08-01T09:05:00.000Z', by: 'agent', op: 'comment', thread: 'c2', text: 'Review the October notes.' },
    // A note from the agent of 2026-12, for its captured executor.
    { seq: 3, at: '2026-08-01T09:06:00.000Z', by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null, text: 'The pack went to the bank.', run: 2, runner: 'admin@demo.test', see: { inst: 'a5c0ff5e1f00', label: '2026-12', thread: 'c2' }, note: true },
    { seq: 4, at: '2026-08-01T09:07:00.000Z', by: 'agent', op: 'comment', thread: 'c4', item: 'tie', text: 'The historical pack.',
      files: [pin, { inst: 'gone', path: 'working/deleted.png' }] },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  // A series of its own, quiet since July.
  const sampled = join(root, 'instances', 'a5c0ff5e1f05');
  tree.series.a5c0ff5e1fef = { name: 'Invoice checks', workspace: '1b3031035ff6' };
  mkdirSync(join(root, 'series', 'a5c0ff5e1fef'));
  mkdirSync(join(sampled, 'working'), { recursive: true });
  writeFileSync(join(sampled, 'instance.json'), JSON.stringify({ label: '2026-07', series: 'a5c0ff5e1fef' }));
  writeFileSync(join(sampled, 'working', 'invoices.csv'), 'invoice,customer,amount\nINV-1,Acme,"1,500.00"\nINV-2,Bolt,200.00\nINV-3,Cask,300.00\nINV-4,Dune,(50.00)\nINV-5,Echo,400.00\n');
  writeFileSync(join(sampled, 'working', 'bb.csv'), 'total\n2350\n');
  writeFileSync(join(sampled, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [{ id: 'bb', name: 'Borrowing base', kind: 'output', file: 'working/bb.csv' },
    { id: 'invoices', name: 'Invoices', kind: 'step', file: 'working/invoices.csv' }] }));
  writeFileSync(join(sampled, 'log.jsonl'), JSON.stringify({ seq: 1, at: '2026-07-01T09:00:00.000Z', by: 'admin@demo.test', op: 'create', from: null, logins: [] }) + '\n');
  // A series of its own whose open instance's agent asks a question, proposes to send the pack, citing the closed one's comment, and
  // withdrew a question.
  tree.series.a5c0ff5e1ff0 = { name: 'Bank pack', workspace: '1b3031035ff6' };
  mkdirSync(join(root, 'series', 'a5c0ff5e1ff0'));
  const october = [
    { by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'I will email the pack to the bank.', ask: 'proposal' },
    { by: 'bob@demo.test', op: 'comment', thread: 'c3', item: null, ref: null, text: 'Use the HSBC statement.' },
    { by: 'agent', op: 'delivered', item: 'pack', to: 'bank@demo.test', receipt: 'sent' },
    { by: 'admin@demo.test', op: 'close', accepted: ['c2'] },
  ];
  for (const [id, label, status, items, log] of [
    ['a5c0ff5e1f08', 'December', 'closed', [], [{ by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'Sent the pack on the 3rd.' }, { by: 'admin@demo.test', op: 'close' }]],
    ['a5c0ff5e1f07', 'January', 'open', [{ id: 'notes', name: 'Notes', kind: 'step', file: 'working/notes.md' }], [
      { by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'The pack is built.' },
      { by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null, text: 'Which account does it go to? See c2.', ask: 'question' },
      { by: 'agent', op: 'comment', thread: 'c4', item: 'notes', ref: null, text: 'I will send [the pack](working/pack.csv) to the bank, as [last month](../December#c2).', ask: 'proposal' },
      { by: 'agent', op: 'comment', thread: 'c5', item: null, ref: null, text: 'Is the rate final?', ask: 'question' },
      { by: 'agent', op: 'withdraw', thread: 'c5', on: 5, text: 'The file says so.', see: 2 },
    ]],
    // Closed with an accepted proposal, a note and a delivery, which a copy of it takes as history.
    ['a5c0ff5e1f0b', 'October', 'closed', [{ id: 'pack', name: 'Pack', kind: 'output', file: 'working/pack.csv' }], october],
    // Its copy, as earlier versions made one: its log, then a duplicate entry.
    ['a5c0ff5e1f0c', 'October copy', 'open', [{ id: 'pack', name: 'Pack', kind: 'output', file: 'working/pack.csv' }], [...october, { by: 'admin@demo.test', op: 'duplicate', from: 'October', logins: [] }]],
    ['a5c0ff5e1f09', 'November', 'closed', [], [{ by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'Sent it late.' }, { by: 'admin@demo.test', op: 'close' }]],
    ['a5c0ff5e1f0a', 'February', 'open', [], [
      { by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'I will send [the pack](working/pack.csv) to the bank, as [last month](../December#c2).', ask: 'proposal' },
      { by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null, text: 'Is the rate final?', ask: 'question' },
      { by: 'agent', op: 'comment', thread: 'c3', parent: 3, text: 'Found it in the file: final.' },
      { by: 'agent', op: 'withdraw', thread: 'c3', on: 3, text: 'The file says so.', see: 4 },
      { by: 'agent', op: 'comment', thread: 'c6', item: null, ref: null, text: 'As [my proposal](#c2) says, and as [in November](../November#c2).' },
      { by: 'agent', op: 'comment', thread: 'c7', item: null, ref: null, text: 'Part 零件编号c2, R&c2, doc=c2, Sheet1!c3:c4, why?c2, a;c2 and https://portal/view?doc=c2, but see c2.' },
    ]],
  ] as const) {
    const dir = join(root, 'instances', id);
    mkdirSync(join(dir, 'working'), { recursive: true });
    writeFileSync(join(dir, 'instance.json'), JSON.stringify({ label, series: 'a5c0ff5e1ff0' }));
    writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status, items }));
    writeFileSync(join(dir, 'working', 'pack.csv'), 'pack\n');
    writeFileSync(join(dir, 'working', 'notes.md'), 'As [the summary](#c2) says.\n');
    writeFileSync(join(dir, 'log.jsonl'), [{ by: 'admin@demo.test', op: 'create', from: null, logins: [] }, ...log]
      .map((e, i) => JSON.stringify({ seq: i + 1, at: `2026-07-02T09:0${i}:00.000Z`, ...e }) + '\n').join(''));
  }
  // A step between the fixture's 2026-08-30 input and output.
  const stepped = join(root, 'instances', '3d70f7ca6f20'), doc = JSON.parse(readFileSync(join(stepped, 'screen.json'), 'utf8'));
  writeFileSync(join(stepped, 'working', 'eligible.csv'), 'customer,amount\n');
  doc.items.find((i: { id: string }) => i.id === 'borrowing-base').from = ['eligible', 'inventory'];
  doc.items.push({ id: 'eligible', name: 'Eligible AR', kind: 'step', file: 'working/eligible.csv', from: ['ar-aging'] });
  writeFileSync(join(stepped, 'screen.json'), JSON.stringify(doc));

  // Archived legacy workspace with instance-anchored cN notes for Waiting on you badge + Dismiss all test.
  const noteOwner = 'note-batch-owner@demo.test', noteWriter = 'note-batch-writer@demo.test';
  tree.workspaces.wlegacynotices = { name: 'WaitingLegacyWS', owners: ['admin@demo.test'], members: [noteOwner, noteWriter], archived: true };
  tree.series.slegacya = { name: 'AlphaLegacy', workspace: 'wlegacynotices' };
  tree.series.slegacyb = { name: 'BetaLegacy', workspace: 'wlegacynotices' };
  for (const [id, sid, ownerEmail, writerEmail, notes] of [
    ['ilegacya', 'slegacya', noteOwner, noteWriter, ['Settled note one', 'Settled note two']],
    ['ilegacyb', 'slegacyb', noteWriter, noteOwner, ['Open FYI for writer']],
  ] as const) {
    const dir = join(root, 'instances', id);
    mkdirSync(join(dir, 'working'), { recursive: true });
    writeFileSync(join(dir, 'instance.json'), JSON.stringify({ label: 'Jan', series: sid }));
    writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
    writeFileSync(join(dir, 'log.jsonl'), [
      { seq: 1, at: '2026-07-02T09:00:00.000Z', by: ownerEmail, op: 'create', from: null, logins: [] },
      ...notes.map((text, idx) => ({ seq: idx + 2, at: `2026-07-02T09:0${idx + 1}:00.000Z`, by: writerEmail, op: 'comment', thread: `c${idx + 2}`, item: null, ref: null, text, informs: true })),
    ].map(e => JSON.stringify(e) + '\n').join(''));
  }

  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify({
    'admin@demo.test': { role: 'admin', name: 'Demo Admin', created: '2026-08-01T09:00:00.000Z' },
    'bob@demo.test': { role: 'user', name: 'Bob', created: '2026-08-01T09:00:00.000Z' },
  }));
  for (const [id, series] of Object.entries(tree.series) as [string, { workspace: string }][]) {
    const owner = id === 'd83e3e5c41da' ? 'bob@demo.test' : id === 'slegacya' ? noteOwner : id === 'slegacyb' ? noteWriter : 'admin@demo.test', at = '2026-08-01T09:00:00.000Z';
    mkdirSync(join(root, 'series', id), { recursive: true });
    writeFileSync(join(root, 'series', id, 'series.json'), JSON.stringify({ version: 1, owner, epoch: 1, since: at, consent: { by: owner, at, workspace: series.workspace, logins: [], autonomous: false } }));
  }
  writeLegacyFixtureTree(root, tree);
  migrateFixtureMessages(root);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(tmp, 'home'), RF_SCRATCH: join(tmp, 'scratch') };
  mkdirSync(env.HOME!);
  delete env.OPENROUTER_API_KEY;
  delete env.RF_BROWSER_URL;
  const probe = createServer();
  await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise(ok => probe.close(ok));
  entra = await idp();
  Object.assign(env, entra.env(`http://127.0.0.1:${port}`), { RF_ADMINS: 'admin@demo.test', RF_DRAIN_MIN: '0.05', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '200', RF_PERIOD_CLOSE_SERIES: 'a5c0ff5e1fee' });
  proc = spawn(process.execPath, [join(app, 'src', 'server.ts'), root, String(port)], { env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok(null));
    proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
  });
  browser = await chromium.launch();
  page = await browser.newPage();
  page.on('dialog', d => { native.push(d.message()); d.dismiss(); });
  // So a test that times out in CI shows what the page threw, such as a request the server refused.
  page.on('pageerror', e => console.error('page error:', e.message));
  entra.who.as = 'admin@demo.test';
  await page.goto(`http://127.0.0.1:${port}/auth/login`);
  await page.waitForSelector('#tree .row.ws');
  await page.goto(`http://127.0.0.1:${port}/#/cec3e476c710`);
  await page.waitForSelector('#bar h1 .t:text-is("2026-09-06")');
});

after(async () => {
  await browser.close();
  if (process.platform === 'win32') proc.kill();
  else process.kill(-proc.pid!, 'SIGTERM');
  await once(proc, 'exit');
  entra.close();
});

test("an instance's label changes in place: Enter saves, Escape keeps the old one", async () => {
  await page.click('#bar h1 .t');
  await page.keyboard.type('nope');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#bar h1 .t:text-is("2026-09-06")');
  await page.click('#bar h1 .t');
  await page.keyboard.type('2026-09-06 b');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#bar h1 .t:text-is("2026-09-06 b")');
});

test("a series' gear opens its settings, which save as they change; a click beside the dialog closes it", async () => {
  await page.hover('.row.ser.on');
  await page.click('.row.ser.on [data-act=settings]');
  await page.fill('#sname', 'Weekly BB');
  await page.press('#sname', 'Enter');
  await page.waitForSelector('#pv .saved:text-is("Saved")');
  await page.waitForSelector('.row.ser.on .l:text-is("Weekly BB")');
  await page.fill('#sname', 'Weekly borrowing base');
  await page.press('#sname', 'Enter');
  await page.waitForSelector('#pv .saved:text-is("Saved")');
  await page.waitForSelector('.row.ser.on .l:text-is("Weekly borrowing base")');
  assert.match(await page.textContent('#pv') ?? '', /answers to the agent's named asks start runs under the owner's current consent/);
  assert.equal(await page.locator('#pv [data-act=series-credentials]').count(), 0, 'a manager cannot consent for the owner');
  assert.equal(await page.locator('#pv [data-act=series-owner]').count(), 1);
  await page.mouse.click(5, 5);
  await page.waitForSelector('#pv:not([open])', { state: 'attached' });
});

for (const kind of ['series', 'workspace']) test(`an archived ${kind} is read-only, including its settings, until restored`, async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const target = kind === 'series' ? '/api/series/a5c0ff5e1fee' : '/api/workspaces/1b3031035ff6';
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f00', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.fill('#newcomment', 'A draft before archiving');
    await tab.click('#conv .pa [data-mode=reject]');
    await tab.fill('#conv .reply:not([hidden]) textarea', 'Feedback before archiving');
    const row = kind === 'series' ? '.row.ser.on' : '.row.ws.on';
    await tab.hover(row);
    await tab.click(`${row} [data-act=${kind === 'series' ? 'settings' : 'workspace-settings'}]`);
    await tab.click(`#pv [data-act=archive-${kind}]`);
    const confirmation = await tab.textContent('#ask');
    await tab.click('#ask button:text-is("Cancel")');
    assert.equal((await tab.request.put(new URL(target, tab.url()).href, { data: { archived: true } })).ok(), true);
    await tab.waitForSelector(`${row}.archived`);
    assert.equal(await tab.textContent('#bar .state'), 'Archived · read-only');
    assert.match(confirmation!, /Nothing in it changes or runs until it's restored, and its wakes, weekly ones too, and requests to start an instance are cancelled for good: restoring brings none back\./);
    assert.deepEqual(await tab.locator('#pv .pvb button').allTextContents(), [`Restore ${kind}`], 'settings already open become read-only too');
    assert.equal(await tab.locator('#pv .pvb input:enabled, #pv .pvb textarea:enabled, #pv .pvb select:enabled').count(), 0);
    await tab.click('#pv [data-act=unpv]');
    assert.equal(await tab.locator('#bar [data-act=rename], #bar .creds, #bar .btn, #bar [data-act=wakes], #needs [data-act=reply], #conv textarea, #conv input, #conv [data-act=reply], #conv [data-act=react], #panes [data-act=add]').count(), 0);
    assert.equal(await tab.locator(`${row} [data-act=${kind === 'series' ? 'new-instance' : 'new-task'}]`).count(), 0);
    if (kind === 'workspace') assert.equal(await tab.locator('.row.ws.on + .tree [data-act=new-instance]').count(), 0);
    await tab.locator('#ins').evaluate(el => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['no change'], 'archive.txt'));
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer }));
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
    });
    assert.equal(await tab.locator('.drag').count(), 0);
    assert.equal((await (await tab.request.get(new URL('/api/instances/a5c0ff5e1f00', tab.url()).href)).json()).log.some((e: any) => e.file?.endsWith('archive.txt')), false);
    await tab.click('#conv .pb [data-act=preview]:text-is("The pack")');
    await tab.waitForSelector('#pv .sh');
    assert.equal(await (await tab.request.get(new URL((await tab.getAttribute('#pv .pvh a', 'href'))!, tab.url()).href)).text(), 'pack\n');
    await tab.click('#pv [data-act=unpv]');
    await tab.click('#log [data-act=audit]');
    await tab.waitForSelector('#audit .e');
    await tab.click('#log [data-act=audit]');
    await tab.hover(row);
    await tab.click(`${row} [data-act=${kind === 'series' ? 'settings' : 'workspace-settings'}]`);
    await tab.waitForSelector(`#pv [data-act=archive-${kind}]:text-is("Restore ${kind}")`);
    assert.deepEqual(await tab.locator('#pv .pvb button').allTextContents(), [`Restore ${kind}`]);
    assert.equal(await tab.locator('#pv .pvb input:enabled, #pv .pvb textarea:enabled, #pv .pvb select:enabled').count(), 0);
    await tab.click('#pv [data-act=unpv]');
    if (kind === 'workspace') {
      await tab.hover('.row.ser.on');
      await tab.click('.row.ser.on [data-act=settings]');
      await tab.waitForSelector('#pv [data-act=archive-workspace]:text-is("Restore workspace")');
      assert.deepEqual(await tab.locator('#pv .pvb button').allTextContents(), ['Restore workspace']);
      assert.equal(await tab.locator('#pv .pvb input:enabled, #pv .pvb select:enabled').count(), 0);
      await tab.click('#pv [data-act=unpv]');
    }
    for (const [id, label] of [['a5c0ff5e1f02', '2026-10'], ['a5c0ff5e1f01', '2026-11']]) {
      await tab.evaluate(id => { location.hash = '#/' + id; }, id);
      await tab.waitForSelector(`#bar h1 .t:text-is("${label}")`);
      assert.equal(await tab.textContent('#bar .state'), 'Archived · read-only');
      assert.equal(await tab.locator('#bar .btn, #conv [data-act=outcome]').count(), 0, 'closed instances cannot record outcomes either');
      if (id === 'a5c0ff5e1f02') {
        await tab.click('.tile[data-item=notes]');
        await tab.waitForSelector('#card .say');
        assert.equal(await tab.locator('#card [data-act=comment-on], #card [data-act=add], #card [data-act=outcome]').count(), 0);
        assert.equal(await tab.locator('#card a:text-is("Download")').count(), 1);
        await tab.click('#card [data-act=preview]');
        await tab.click('#pv .pt:text("2 checks pass")');
        assert.equal(await tab.locator('#pvn button').count(), 0, 'previewing a point cannot start a comment');
        await tab.click('#pv [data-act=unpv]');
      }
    }
    await tab.hover(row);
    await tab.click(`${row} [data-act=${kind === 'series' ? 'settings' : 'workspace-settings'}]`);
    await tab.click(`#pv [data-act=archive-${kind}]`);
    await tab.waitForSelector('#bar .state:text-is("Closed · read-only")');
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
    await tab.waitForSelector('#newcomment');
    assert.equal(await tab.inputValue('#newcomment'), 'A draft before archiving');
    assert.equal(await tab.inputValue('#conv .reply:not([hidden]) textarea'), 'Feedback before archiving');
    assert.equal(await tab.locator('#bar .creds, #bar [data-act=close]').count(), 2);
    assert.equal(await tab.locator('#conv .pa [data-act=approve]:text-is("Approve")').count(), 1);
  } finally {
    await tab.request.put(new URL(target, tab.url()).href, { data: { archived: false } });
    await tab.close();
  }
});

test("the workspace's + explicitly selects task consent, then its first prompt names it, newest first under Ungrouped; closing makes it a series if asked", async () => {
  for (const prompt of ['Apple orchard audit for 2026', 'Zebra crossing survey']) {
    await page.hover('.row.ws.on');
    await page.click('.row.ws.on [data-act=new-task]');
    await page.waitForSelector('#pv [data-act=start-go]');
    assert.equal(await page.locator('#pv input.tick:checked').count(), 0);
    assert.equal(await page.isChecked('#autonomous'), true);
    await page.click('#pv [data-act=start-go]');
    await page.waitForSelector('#bar h1 .t:text-is("Untitled")');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'newcomment', 'its conversation waits for the prompt');
    await page.keyboard.type(prompt);
    await page.click('[data-act=comment]');
    await page.waitForSelector(`#bar h1 .t:text-is("${prompt}")`);
  }
  assert.equal(await page.textContent('#bar .crumb'), 'larkfield · Ungrouped · Notes');
  assert.deepEqual(await page.locator('.row.grp ~ a.row.inst .l').allTextContents(), ['Zebra crossing survey', 'Apple orchard audit for 2026']);
  await page.waitForSelector('#bar .state .bad:text("Run 1 failed")');
  await page.click('#bar [data-act=close]');
  await page.fill('#ask input', 'Zebra surveys');
  await page.click('#ask button:text-is("Start series and close")');
  await page.waitForSelector('.row.ser .l:text-is("Zebra surveys")');
  assert.deepEqual(await page.locator('.row.ser .l').allTextContents(), ['Zebra surveys', 'Weekly borrowing base', 'Year-end pack', 'Bank pack', 'Invoice checks'], 'series too come newest activity first');
  assert.deepEqual(await page.locator('.row.grp ~ a.row.inst .l').allTextContents(), ['Apple orchard audit for 2026']);
});

test("only the series owner closes, from the Close dialog, whose buttons for a task weigh the same, the series' name with the one that makes it", async () => {
  await page.click('.row.ser .l:text-is("Weekly borrowing base")');
  await page.waitForSelector('#bar [data-act=series-owner]');
  assert.deepEqual([await page.locator('#bar .btn').allTextContents(), await page.textContent('#bar .state'), await page.locator('#bar .creds').count()], [['No wake', 'Transfer series…'], 'No run yet', 0], 'Bob owns it; a manager may transfer the whole series, not run it');
  await page.click('#bar [data-act=wakes]');
  assert.equal(await page.textContent('#pv .pvh b'), 'Wakes of Weekly borrowing base', 'a collaborator may propose a wake');
  await page.mouse.click(5, 5);
  await page.click('#bar [data-act=series-owner]');
  await page.selectOption('#ownerto', 'admin@demo.test');
  await page.click('#ask button[value=ok]');
  await page.waitForSelector('#bar .creds:text-is("Series credentials: consent needed")');
  assert.equal(await page.textContent('#bar .state'), 'No run yet: select series credentials, then comment or wake it, to start one');
  await page.click('#bar .state [data-act=ticks]');
  await page.waitForSelector('#pv [data-act=series-credentials]');
  await page.click('#pv [data-act=series-credentials]');
  await page.waitForSelector('#pv .saved:text-is("Saved")');
  await page.mouse.click(5, 5);
  await page.click('#bar [data-act=close]');
  await page.waitForSelector('#ask[open]');
  assert.deepEqual(await page.locator('#ask button').allTextContents(), ['Close', 'Cancel']);
  await page.click('#ask button:text-is("Cancel")');
  assert.match(await page.textContent('#bar .state') ?? '', /No run yet/);
  await page.click('#bar [data-act=close]');
  await page.click('#ask button:text-is("Close")');
  await page.waitForSelector('#bar .state:text("Closed · read-only")');
  assert.equal(await page.locator('#bar [data-act=rename]').count(), 0, 'closed instances cannot be renamed via UI');
  await page.click('.row.grp ~ a.row.inst .l:text-is("Apple orchard audit for 2026")');
  await page.click('#bar [data-act=close]');
  await page.waitForSelector('#ask[open]');
  assert.deepEqual(await page.$$eval('#ask .opt', os => os.map(o => [o.querySelector('button')!.className, o.textContent])), [
    ['btn commit', 'Close taskcloses it as a one-off'], ['btn commit', 'Start series and closethis task becomes its first instance, an example for later ones']]);
  assert.equal(await page.locator('#ask .abandon').count(), 0, 'no Abandon instead button');
  assert.equal(await page.locator('#ask .opts input').inputValue(), 'Apple orchard audit for 2026', "the series' name goes with its button");
  await page.click('#ask button:text-is("Cancel")');
  assert.deepEqual(native, [], "the browser's own dialogs never show");
});

test("Back to another instance closes a confirmation dialog without acting on either instance", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f02', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.click('#bar [data-act=close]');
    await tab.waitForSelector('#ask[open]');
    assert.match(await tab.locator('#ask .close-asks').innerText(), /c2 — The pack is ready to send to the bank/);
    await tab.goBack();
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    assert.equal(await tab.locator('#ask').evaluate((e: HTMLDialogElement) => e.open), false);
    for (const id of ['a5c0ff5e1f00', 'a5c0ff5e1f02']) {
      assert.equal((await (await tab.request.get(new URL(`/api/instances/${id}`, tab.url()).href)).json()).doc.status, 'open');
    }
  } finally { await tab.close(); }
});

test("a patch waiting for another instance's summary gives way to navigation", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f00', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    let releaseSummary!: () => void, summaryStarted!: () => void, releaseTree!: () => void, treeStarted!: () => void;
    const summaryHeld = new Promise<void>(ok => { releaseSummary = ok; }), summaryReady = new Promise<void>(ok => { summaryStarted = ok; });
    const treeHeld = new Promise<void>(ok => { releaseTree = ok; }), treeReady = new Promise<void>(ok => { treeStarted = ok; });
    await tab.route('**/api/instances/a5c0ff5e1f02/summary', async r => { summaryStarted(); await summaryHeld; await r.continue(); });
    await tab.evaluate(() => { window.pendingPatch = patch(['a5c0ff5e1f00', 'a5c0ff5e1f02']); });
    await summaryReady;
    await tab.route('**/api/instances/a5c0ff5e1f02', async r => { treeStarted(); await treeHeld; await r.continue(); });
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f02'; });
    await treeReady;
    releaseSummary();
    await tab.evaluate(() => window.pendingPatch);
    releaseTree();
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")', { timeout: 5000 });
    assert.equal(await tab.evaluate(() => cur.i.id), 'a5c0ff5e1f02');
    assert.equal(new URL(tab.url()).hash, '#/a5c0ff5e1f02');
  } finally { await tab.close(); }
});

test("the side panel is the instance's conversation, a run a line among its threads, or its audit, by the switch at its top: the log and the agent's steps, a plain line each", async () => {
  await page.evaluate(() => { location.hash = '#/3d70f7ca6f20'; });
  await page.waitForSelector('#bar h1 .t:text-is("2026-08-30")');
  await page.waitForSelector('#log.open .seg .sel:text-is("Conversation")');
  assert.equal(await page.getAttribute('#bar [data-act=panel]', 'title'), 'Close the conversation', 'one toggle, in the bar, open or closed');
  assert.equal(await page.locator('#log .runl').innerText(), 'Run 1 · done · 4m 0s · $0.21');
  assert.equal(await page.locator('#audit').isVisible(), false);
  await page.click('#log .seg [data-act=audit]');
  await page.waitForSelector('#audit .e');
  assert.deepEqual([await page.textContent('#log .seg .sel'), await page.locator('#conv').isVisible()], ['Audit', false], 'in place of the conversation');
  const rows = await page.locator('#audit .e > div').evaluateAll(es => es.map(e => (e as HTMLElement).innerText.split('\n')[0]));
  assert.deepEqual(rows.slice(0, 4), ['alex opened the instance', 'alex uploaded an input', 'Server showed u2', 'Run 1 started']);
  assert.ok(rows.includes('alex closed the instance'), 'the historical closer is unchanged');
  assert.equal(rows.at(-1), 'alex closed the instance', 'later authority changes leave closed history unchanged');
  assert.equal(rows.some(row => row.includes('Whole-series authority changed')), false);
  assert.ok(rows.includes('Run 1 finished · 4m 0s · $0.21') && rows.includes("alex's agent set up Borrowing base"), 'each entry a line');
  assert.ok(rows.includes("alex's agent said Borrowing base for 08-30: excess 180,542.50, up 6,742.50."), "and the agent's session, whose plain text reaches no one else");
  await page.click('#log .seg [data-act=audit]');
  assert.equal(await page.locator('#audit').isVisible(), false);
  await page.click('#bar [data-act=panel]');
  await page.waitForSelector('#log:not(.open)', { state: 'attached' });
  assert.equal(await page.getAttribute('#bar [data-act=panel]', 'title'), 'Open the conversation');
  await page.click('#bar [data-act=panel]');
  await page.waitForSelector('#log.open .seg .sel:text-is("Conversation")');
});

test("a post's images show side by side, by their paths in the instance; a thread whose entry started a run that added a rule says so, opening the process; the run's calls to a connection are in the audit, a refusal with why", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f01'; });
  const pictured = page.locator('#log .thread[data-thread=c10] .post td img');
  await pictured.first().waitFor();
  assert.deepEqual(await pictured.evaluateAll(is => is.map(i => i.getAttribute('src'))), ['/files/a5c0ff5e1f01/working/months.png', '/files/a5c0ff5e1f01/working/months.png']);
  await pictured.first().click();
  await page.waitForSelector('#pv img');
  await page.keyboard.press('Escape');
  const shown = page.locator('#log .thread[data-thread=c10] .post .f');
  assert.deepEqual(await shown.evaluateAll(fs => fs.map(f => f.querySelector('img')?.getAttribute('src') ?? f.textContent)), ['/files/a5c0ff5e1f01/working/months.png', 'ledger.csv'], 'an image shows in the thread, any other file as its name');
  await shown.locator('img').click();
  await page.waitForSelector('#pv img');
  await page.keyboard.press('Escape');
  const note = page.locator('#log .thread[data-thread=c9] .pnote');
  assert.equal(await note.innerText(), 'Process: +1 rule in run 1');
  await note.locator('a').click();
  await page.waitForSelector('#pv .say:has-text("never write to it")');
  await page.keyboard.press('Escape');
  await page.click('#log [data-act=audit]');
  const calls = page.locator('#audit .e', { hasText: 'called adb' });
  await calls.first().waitFor();
  const [ok, refused] = await calls.locator('> div').allInnerTexts();
  assert.equal(ok, 'Your agent called adb: POST /api/2.0/sql/statements');
  assert.match(refused, /^Your agent called adb: POST \/api\/2\.0\/sql\/statements, refused/);
  assert.equal(await calls.last().locator('.d').innerText(), 'adb:adb-1.azuredatabricks.net/wh9 is not ticked for this instance; its runner, admin@demo.test, ticks logins when starting or taking it over');
  await page.click('#log .seg [data-act=audit]');
});

test('historical attachments use the stored instance and digest for preview and download', async () => {
  const base = new URL(page.url()).origin, show = `${base}/#/a5c0ff5e1f02`;
  const tab = await browser.newPage({ storageState: await page.context().storageState() }), bob = await browser.newPage();
  const source = join(root, 'series', 'a5c0ff5e1f11', 'content', '2026-11', pin.path);
  try {
    await tab.goto(show);
    await tab.click('.tile[data-item=tie]');
    const [preview] = await Promise.all([
      tab.waitForResponse('**/preview/**/bank%20copy.csv*'),
      tab.click('#card .cites a:text-is("bank copy.csv")'),
    ]);
    assert.equal(preview.status(), 200);
    assert.equal(new URL(preview.url()).pathname, `/preview/${pin.inst}/working/bank%20copy.csv`);
    assert.equal(new URL(preview.url()).searchParams.get('sha256'), pin.sha256);
    await tab.waitForSelector('#pv td:text-is("123")');
    const download = new URL((await tab.getAttribute('#pv .pvh a', 'href'))!, base);
    assert.equal(download.searchParams.get('sha256'), pin.sha256);
    assert.equal(await (await tab.request.get(download.href)).text(), pinnedCsv);
    await tab.click('#pv [data-act=unpv]');
    await tab.click('#card [data-act=uncard]');

    entra.who.as = 'bob@demo.test';
    await bob.goto(`${base}/auth/login`);
    await bob.goto(show);
    await bob.click('#conv .f a:text-is("bank copy.csv")');
    await bob.waitForSelector('#pv .empty:text-is("Attachment unavailable")');
    for (const url of [download.href, preview.url()]) assert.equal((await bob.request.get(url)).status(), 404);

    writeFileSync(source, 'year,total\n2025,456\n');
    await tab.click('#ins .also a:text-is("bank copy.csv")');
    await tab.waitForSelector('#pv .empty:text-is("Attachment unavailable")');
    assert.equal((await tab.request.get(download.href)).status(), 404);
    await tab.click('#pv [data-act=unpv]');
    await tab.click('#conv .f a:text-is("deleted.png · unavailable")');
    await tab.waitForSelector('#pv .empty:text-is("Attachment unavailable")');
    await tab.click('#pv [data-act=unpv]');

    rmSync(source);
    await tab.click('#conv .f a:text-is("bank copy.csv")');
    await tab.waitForSelector('#pv .empty:text-is("Attachment unavailable")');
  } finally {
    entra.who.as = 'admin@demo.test';
    writeFileSync(source, pinnedCsv);
    await tab.close();
    await bob.close();
  }
});

test("a row's chevron folds and opens it, selected or not, and selects nothing", async () => {
  const title = await page.textContent('#bar h1');
  await page.click('.row.ws.on .chev');
  assert.equal(await page.locator('.row.ser').count(), 0, 'the selected workspace folds, and stays folded');
  assert.equal(await page.textContent('#bar h1'), title);
  await page.click('.row.ws.on .chev');
  await page.waitForSelector('.row.ser');
});

test("the sidebar's filter keeps, as you type, the rows whose names match and what holds them, opened; its menu chooses which workspaces show, and the order", async () => {
  assert.equal(await page.locator('#tree .row.head').count(), 0, 'no heading over the tree');
  const series = () => page.locator('#tree .row.ser .l').allTextContents(), before = await series();
  await page.fill('#find', 'year');
  await page.waitForFunction(() => [...document.querySelectorAll('#tree .row.ser .l')].map(e => e.textContent).join(',') === 'Year-end pack');
  assert.deepEqual(await series(), ['Year-end pack']);
  await page.fill('#find', '2026-08-23');
  await page.waitForFunction(() => [...document.querySelectorAll('#tree .row.ser .l')].map(e => e.textContent).join(',') === 'Weekly borrowing base');
  assert.deepEqual([await series(), await page.locator('#tree a.row.inst .l').allTextContents()], [['Weekly borrowing base'], ['2026-08-23']], 'a closed instance that matches, in its series, opened');
  await page.fill('#find', 'nothing like this');
  await page.waitForSelector('#tree .empty');
  assert.equal(await page.textContent('#tree .empty'), 'Nothing matches.');
  await page.fill('#find', '');
  assert.deepEqual(await series(), before);
  await page.click('#sorter summary');
  assert.deepEqual(await page.locator('#sortpop .opt:not([data-act=toggle-archived])').allTextContents(), ['My workspaces', 'All workspaces', 'Mine', 'Newest activity', 'Name']);
  await page.click('#sortpop [data-act=order][data-id=name]');
  assert.deepEqual([await series(), await page.locator('#sorter.on').count()], [[...before].sort(), 1], 'by name, the button marked');
  await page.click('#sortpop [data-act=order][data-id=activity]');
  assert.deepEqual([await series(), await page.locator('#sorter.on').count()], [before, 0]);
  await page.mouse.click(5, 5);
  assert.equal(await page.locator('#sorter[open]').count(), 0, 'a click beside the menu closes it');
});

test("Mine is a keyboard-operated Show toggle, off by default, kept per person independently of My workspaces, and marks the filter button", async () => {
  const tab = await browser.newPage({ storageState: { cookies: (await page.context().storageState()).cookies, origins: [] } });
  try {
    await tab.goto(page.url());
    await tab.waitForSelector('#sortpop [data-act=mine-only]', { state: 'attached' });
    const mine = tab.locator('#sortpop [data-act=mine-only]');
    assert.equal(await tab.locator('.find > [data-act=mine-only]').count(), 0, 'no standalone Mine button');
    assert.equal(await mine.getAttribute('aria-pressed'), 'false');
    assert.equal(await tab.locator('#sorter.on').count(), 0);
    assert.equal(await tab.evaluate(() => localStorage.getItem('mine:admin@demo.test')), null);
    await tab.focus('#sorter summary');
    await tab.keyboard.press('Enter');
    for (let n = 0; n < 3; n++) await tab.keyboard.press('Tab');
    assert.equal(await mine.evaluate(el => el === document.activeElement), true, 'Tab reaches Mine in Show');
    assert.deepEqual(await mine.evaluate(el => [getComputedStyle(el).outlineStyle, getComputedStyle(el).outlineWidth]), ['solid', '2px'], 'keyboard focus is visible');
    await tab.keyboard.press('Space');
    assert.equal(await mine.evaluate(el => el === document.activeElement), true, 'Mine keeps focus when redrawn');
    assert.equal(await mine.getAttribute('aria-pressed'), 'true');
    assert.equal(await mine.evaluate(el => el.classList.contains('sel')), true);
    assert.equal(await tab.locator('#sorter.on').count(), 1);
    assert.equal(await tab.evaluate(() => localStorage.getItem('workspaces')), null, 'Mine does not select All workspaces');
    await tab.click('#sortpop [data-act=workspaces][data-id=all]');
    assert.equal(await mine.getAttribute('aria-pressed'), 'true', 'All workspaces does not disable Mine');
    await tab.reload();
    await tab.waitForSelector('#sortpop [data-act=mine-only][aria-pressed=true]', { state: 'attached' });
    assert.equal(await tab.locator('#sorter.on').count(), 1);
    assert.equal(await tab.locator('#sortpop [data-act=workspaces][data-id=all].sel').count(), 1);
    await tab.click('#sorter summary');
    await tab.click('#sortpop [data-act=workspaces][data-id=mine]');
    assert.equal(await mine.getAttribute('aria-pressed'), 'true', 'My workspaces does not disable Mine');
    await tab.keyboard.press('Escape');
    assert.equal(await tab.locator('#sorter[open]').count(), 0);
    await tab.focus('#sorter summary');
    await tab.keyboard.press('Space');
    for (let n = 0; n < 3; n++) await tab.keyboard.press('Tab');
    assert.equal(await mine.evaluate(el => el === document.activeElement), true);
    await tab.keyboard.press('Enter');
    assert.equal(await mine.evaluate(el => el === document.activeElement), true);
    assert.equal(await mine.getAttribute('aria-pressed'), 'false');
    assert.equal(await mine.evaluate(el => el.classList.contains('sel')), false);
    assert.equal(await tab.locator('#sorter.on').count(), 0);
    assert.equal(await tab.evaluate(() => localStorage['mine:admin@demo.test']), '');
    assert.equal(await tab.evaluate(() => localStorage.workspaces), 'mine', 'Mine does not change My workspaces');
    await tab.reload();
    await tab.waitForSelector('#sortpop [data-act=mine-only][aria-pressed=false]', { state: 'attached' });
    assert.equal(await tab.locator('#sorter.on').count(), 0);
  } finally { await tab.close(); }
});

test('keys: c goes to the comment box, Ctrl+Enter sends it, Esc leaves it, and j moves through the sidebar', async () => {
  await page.click('a.row.inst.open >> nth=0');
  await page.waitForSelector('#bar [data-act=close], #bar [data-act=series-owner]');
  await page.keyboard.press('c');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'newcomment');
  await page.keyboard.type('Sent with keys');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(() => $('#log').textContent!.includes('Sent with keys') && !($('#newcomment') as HTMLTextAreaElement).value);
  await page.keyboard.press('Escape');
  await page.keyboard.press('j');
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('#tree')), 'a row has the focus');
});

test("Ctrl+Enter pressed again while a comment is still sending sends it once", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f00', page.url()).href);
    await tab.waitForSelector('#newcomment');
    await tab.route('**/api/messages', async r => { await new Promise(ok => setTimeout(ok, 1500)); await r.continue(); });
    await tab.fill('#newcomment', 'Sent once with keys');
    await tab.press('#newcomment', 'Control+Enter');
    await tab.waitForSelector('#log [data-act=comment][aria-busy]', { state: 'attached' });
    await tab.press('#newcomment', 'Control+Enter');
    await tab.waitForSelector('#log [data-act=comment]:not([aria-busy])', { state: 'attached' });
    await tab.waitForTimeout(1600);
    assert.equal(await tab.evaluate(() => api('/api/instances/a5c0ff5e1f00').then(d => d.log.filter((e: { text?: string }) => e.text === 'Sent once with keys').length)), 1);
  } finally { await tab.close(); }
});

test("Ctrl+Enter and Cmd+Enter send from the reply box being edited, including a reply under a reply", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f00', page.url()).href);
    await tab.waitForSelector('#newcomment');
    let seq = await tab.evaluate(async () => {
      await api(`${instPath()}/comment`, { method: 'POST', body: JSON.stringify({ text: 'A thread for keyboard replies.', quiet: true }) });
      await refresh();
      return String(data.log.at(-1).seq);
    });
    for (const key of ['Control+Enter', 'Meta+Enter']) {
      const post = `#conv .post[data-seq="${seq}"]`, text = `Reply sent with ${key}`;
      await tab.click(`${post} > .pa [data-act=reply]`);
      await tab.fill(`${post} > .reply textarea`, text);
      await tab.press(`${post} > .reply textarea`, key);
      const reply = tab.locator(`${post} > .kids > .post > .pb:text-is("${text}")`);
      await reply.waitFor({ timeout: 5000 });
      assert.equal(await tab.locator(`${post} > .reply`).isHidden(), true);
      seq = (await reply.locator('..').getAttribute('data-seq'))!;
    }
  } finally { await tab.close(); }
});

test("the deployment's brand tops the sidebar and titles the page, its logo the page's icon; unset, the default SVG icon shows", async () => {
  const brand = (data: object) => page.request.put(new URL('/brand', page.url()).href, { data });
  assert.equal(await page.locator('#brand').isVisible(), false);
  await brand({ text: 'Larkfield Finance', logo: { name: 'logo.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' } });
  await page.reload();
  await page.waitForSelector('#brand span:text-is("Larkfield Finance")');
  assert.equal(await page.getAttribute('#brand img', 'src'), '/brand/logo');
  assert.match(await page.title(), / Larkfield Finance$/);
  assert.equal(await page.getAttribute('link[rel=icon]', 'href'), '/brand/logo');
  await brand({ clear: true });
  await page.reload();
  await page.waitForSelector('#tree .row.ws');
  assert.equal(await page.locator('#brand').isVisible(), false);
  assert.match(await page.getAttribute('link[rel=icon]', 'href') ?? '', /^data:image\/svg\+xml,/);
  assert.match(await page.title(), / rollforward$/);
});

test("Show closed lists the closed instances of its own series alone", async () => {
  // Visit closed cec3e476c710 first to expand its series, then open a5c0ff5e1f00 so both series start with Show closed collapsed.
  for (const id of ['cec3e476c710', 'a5c0ff5e1f00']) {
    await page.evaluate(id => { location.hash = `#/${id}`; }, id);
    await page.waitForSelector(`a.row.inst.on[href="#/${id}"]`);
  }
  const listed = () => page.locator('#tree a.row.inst').evaluateAll(as => as.map(a => a.getAttribute('href')).sort()), before = await listed();
  const toggle = (series: string) => page.locator(`#tree [data-act=toggle-closed][data-id=${series}]`);
  await toggle('d83e3e5c41da').click();
  assert.deepEqual((await listed()).filter(h => !before.includes(h)), ['#/3d70f7ca6f20', '#/4647a9f73aac', '#/c0f4e4f28232', '#/cec3e476c710'], "the borrowing base's closed and abandoned instances, not the year-end pack's");
  assert.deepEqual([await toggle('d83e3e5c41da').textContent(), await toggle('a5c0ff5e1fee').textContent()].map(t => t!.split(' ')[0]), ['Hide', 'Show']);
  await toggle('d83e3e5c41da').click();
  assert.deepEqual(await listed(), before);
});

test("the sidebar's and the side panel's inner edges drag their widths, within bounds, kept in this browser; a double-click resets them", async () => {
  const widths = () => page.evaluate(() => [$('#side')!.offsetWidth, ($('#log') as HTMLElement).offsetWidth]);
  const drag = async (pane: string, dx: number) => {
    const b = (await page.locator(`.grip[data-pane=${pane}]`).boundingBox())!, x = b.x + b.width / 2;
    await page.mouse.move(x, 300);
    await page.mouse.down();
    await page.mouse.move(x + dx, 300, { steps: 4 });
    await page.mouse.up();
  };
  await page.waitForSelector('#log.open');
  assert.deepEqual(await widths(), [280, 380]);
  await drag('side', 100);
  await drag('panel', -150);
  assert.deepEqual(await widths(), [380, 530]);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.widths ?? '{}')), { side: 380, panel: 530 });
  await drag('side', 1000);
  await drag('panel', -1000);
  assert.deepEqual(await widths(), [480, 680], 'clamped to upper bounds (480px sidebar, 680px drawer)');
  await page.reload();
  await page.waitForSelector('#log.open');
  assert.deepEqual(await widths(), [480, 680]);
  await drag('side', -1000);
  await drag('panel', 1000);
  assert.deepEqual(await widths(), [220, 320], 'clamped to lower bounds (220px sidebar, 320px drawer)');
  await page.dblclick('.grip[data-pane=side]');
  await page.dblclick('.grip[data-pane=panel]');
  assert.deepEqual(await widths(), [280, 380]);
});

test("the top bar names the app, what the page shows and you, whose menu has your role and Sign out; the sidebar's foot has Settings, the version, and « to fold it to a rail, as this browser keeps it", async () => {
  await page.waitForSelector('#bar h1 .t');
  assert.deepEqual(await page.$$eval('#masthead :is(.app-name b, .pagename, .avatar, .mail)', es => es.map(e => e.textContent)), ['RollForward', 'Instance workspace', 'DA', 'admin@demo.test']);
  await page.click('#user summary');
  assert.deepEqual(await page.$$eval('#user .upop > *', es => es.map(e => (e as HTMLElement).innerText)), ['Demo Admin · admin', 'admin@demo.test', 'Sign out']);
  await page.click('#masthead .app-name');
  assert.equal(await page.getAttribute('#user', 'open'), null, 'a click beside it closes it');
  assert.match(await page.textContent('#sidefoot .release') ?? '', /^rollforward (v\d+\.\d+\.\d+|[0-9a-f]{7,})/);
  const rail = () => page.evaluate(() => [$('#side')!.offsetWidth, ($('#tree') as HTMLElement).offsetParent === null, $('[data-act=fold-side]')!.textContent]);
  await page.click('#sidefoot [data-act=fold-side]');
  assert.deepEqual(await rail(), [44, true, '»']);
  await page.reload();
  await page.waitForSelector('#bar h1 .t');
  assert.deepEqual(await rail(), [44, true, '»'], 'kept in this browser');
  await page.click('#sidefoot [data-act=fold-side]');
  assert.deepEqual(await rail(), [280, false, '«']);
  await page.click('#sidefoot [data-act=logins]');
  await page.waitForSelector('#pv[open] [data-act=logins-show]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#pv:not([open])', { state: 'attached' });
});

test("the sidebar version is plain text for admins and everyone else", async () => {
  for (const role of ['admin', 'user']) {
    await page.evaluate(role => { me.role = role; renderSide(); }, role);
    assert.deepEqual(await page.$$eval('#sidefoot .release', es => es.map(e => [e.tagName, e.getAttribute('data-act')])), [['DIV', null]]);
  }
  await page.evaluate(() => { me.role = 'admin'; renderSide(); });
});

test("what the session names, such as a tool call's name, shows as text in the audit, never as markup", async () => {
  appendFileSync(join(root, 'series', 'd83e3e5c41da', 'content', '2026-08-30', 'session', 'main.jsonl'), JSON.stringify({ type: 'message', id: 'x1', parentId: 'm2', timestamp: '2026-08-30T23:03:00.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: '<img src=x onerror="window.pwned=1">', arguments: {} }] } }) + '\n');
  await page.evaluate(() => { location.hash = '#/3d70f7ca6f20'; });
  await page.waitForSelector('#log.open');
  await page.click('#log [data-act=audit]');
  await page.locator('#audit .e', { hasText: '<img src=x onerror="window.pwned=1">' }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned), undefined);
  await page.click('#log .seg [data-act=audit]');
});

test("an ask from before questions and proposals shows the files it links and the runs since it, and only the series owner or named addressee sees Approve/Reject, which commits the folder, as the thread and the audit say", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  await page.waitForSelector('#log.open');
  await page.locator('#needs', { hasText: 'The pack is ready to send to the bank.' }).waitFor();
  assert.equal(await page.locator('#needs').innerText(), 'Ask\nThe pack is ready to send to the bank.\nView in conversation →');
  // Closing the conversation drawer reveals the full action strip in #needs; reopening deduplicates it again.
  await page.click('#bar [data-act=panel]');
  assert.equal(await page.locator('#needs').innerText(), 'Ask\nThe pack is ready to send to the bank.\nReview proposal\nDismiss');
  await page.click('#bar [data-act=panel]');
  const thread = page.locator('#log .thread', { hasText: 'The pack is ready to send to the bank.' });
  await thread.waitFor();
  assert.equal(await page.textContent('#bar .ptog .badge'), String(await page.locator('#log .post.waits').count()), "the panel's toggle counts what waits there");
  assert.match(await thread.locator('.on').innerText(), /waits on you/);
  assert.deepEqual(await thread.locator('.post .pb a[data-act=preview]').allInnerTexts(), ['The pack'], 'the file it links');
  // The runs since the ask, as its log has them: the fixture's one, and any an earlier test's act woke since, as the waker's tick allows,
  // which may start one as this reads; the page catches up with the log.
  let since = '', runs = 0;
  for (let i = 0; i < 50; i++) {
    runs = (await (await page.request.get(new URL('/api/instances/a5c0ff5e1f00', page.url()).href)).json()).log.filter((e: { op: string; seq: number }) => e.op === 'run' && e.seq > 2).length;
    since = await thread.locator('.post[data-seq="2"] > .tm').innerText();
    if (since.includes(`waits on you · ${runs} run${runs === 1 ? '' : 's'} since`)) break;
    await page.waitForTimeout(200);
  }
  assert.ok(runs >= 1, 'the fixture has a run since the ask');
  assert.match(since, new RegExp(`waits on you · ${runs} runs? since`), 'what it links may have changed since');
  assert.deepEqual(await thread.locator('.post > .pa button').allInnerTexts(), ['Approve', 'Reject\u2026', '+ note', 'Dismiss'], 'an old ask takes a decision too');
  // Uninvited non-owner sees no Approve/Reject buttons, while a named --to addressee does.
  await page.evaluate(() => {
    (window as any).__origOwner = data.owner;
    (window as any).__origDecidable = data.decidableProposals;
    data.owner = { ...data.owner, by: 'bob@demo.test' };
    data.decidableProposals = [];
    render();
  });
  assert.deepEqual(await thread.locator('.post > .pa button').allInnerTexts(), [], 'uninvited non-owner sees no Approve/Reject buttons');
  assert.equal(await thread.locator('.react').count(), 0, 'thumbs up/down reactions are removed from the UI');
  await page.evaluate(() => {
    data.log[1].to = me.email;
    data.decidableProposals = [2];
    threads = threadsOf();
    render();
  });
  assert.deepEqual(await thread.locator('.post > .pa button').allInnerTexts(), ['Approve', 'Reject\u2026', '+ note'], 'named --to addressee sees Approve/Reject');
  await page.evaluate(() => {
    delete data.log[1].to;
    data.decidableProposals = (window as any).__origDecidable;
    delete (window as any).__origDecidable;
    data.owner = (window as any).__origOwner;
    delete (window as any).__origOwner;
    threads = threadsOf();
    render();
  });
  await thread.locator('.pa button[data-mode=approve]').click();
  await thread.locator('.reply:not([hidden]) textarea').fill('Looks right.');
  await thread.locator('[data-act=approve-note]').click();
  const post = page.locator('#log .thread .post .post', { hasText: 'Approved: Looks right.' });
  await post.waitFor();
  assert.match(await post.locator('.tm').innerText(), /commit [0-9a-f]{7}/);
  await page.waitForSelector('#needs', { state: 'hidden' });
  assert.equal(await thread.locator('button', { hasText: 'Approve' }).count(), 0, 'approved by you, it asks you no more');
  assert.equal(await page.locator('#bar .react, #conv .react').count(), 0, 'thumbs up/down reactions are removed from header and comments');
  await page.click('#log [data-act=audit]');
  await page.locator('#audit .e', { hasText: 'You approved c2' }).waitFor();
  await page.click('#log .seg [data-act=audit]');
});

test("a question asks, with Reply alone; a proposal offers only Approve and Reject, with feedback for missing information; a withdrawn ask is a line until opened; cN links a comment, here or in another instance, and each comment's cN copies an address that opens the page at it", async () => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f07'; });
  await page.waitForSelector('#log.open');
  await page.locator('#needs', { hasText: 'Which account' }).waitFor();
  assert.equal(await page.locator('#needs').innerText(), '2 waiting on you\nWhich account does it go to? See c2.\nView in conversation →');
  await page.click('#bar [data-act=panel]');
  assert.equal(await page.locator('#needs').innerText(), 'Question\nWhich account does it go to? See c2.\nReply\nDismiss\nProposal\nI will send the pack to the bank, as last month.\nReview proposal\nDismiss');
  await page.click('#bar [data-act=panel]');
  const question = page.locator('#conv .post[data-seq="3"]'), proposal = page.locator('#conv .post[data-seq="4"]'), label = (post: typeof question) => post.evaluate(e => {
    const s = getComputedStyle(e.querySelector(':scope > b')!, '::after');
    return [s.content, s.color, getComputedStyle(e).backgroundColor];
  });
  const [asks, proposes] = [await label(question), await label(proposal)];
  assert.deepEqual([asks[0], proposes[0]], ['" asks"', '" proposes"']);
  assert.ok(asks[1] !== proposes[1] && asks[2] !== proposes[2], `a proposal looks apart from a question: ${asks} ${proposes}`);
  assert.deepEqual(await question.locator(':scope > .pa button').allInnerTexts(), ['Reply', 'Dismiss'], 'a question is answered, never approved');
  assert.deepEqual(await proposal.locator(':scope > .pa button').allInnerTexts(), ['Approve', 'Reject\u2026', '+ note', 'Dismiss']);
  assert.equal(await proposal.locator(':scope > .reply[data-mode=reply]').count(), 0);
  const open = proposal.locator(':scope > .reply:not([hidden])');
  await page.click('.tile[data-item=notes]');
  const cardThread = page.locator('#card .nb', { hasText: 'I will send' });
  assert.equal(await cardThread.locator('[data-act=thread]').innerText(), 'Open');
  await cardThread.locator('[data-act=thread]').click();
  assert.equal(await open.count(), 0, 'opening a proposal thread opens no decision or reply composer');
  await proposal.locator(':scope > .pa [data-mode=approve]').click();
  assert.deepEqual([await open.count(), await open.locator('.hint').count(), await open.locator('.btn').innerText()], [1, 0, 'Approve']);
  assert.equal(await open.locator('textarea').getAttribute('placeholder'), 'A note, if you like');
  await proposal.locator(':scope > .pa [data-mode=reject]').click();
  assert.deepEqual([await open.count(), await open.locator('.hint').count()], [1, 0], 'one box at a time, without redundant prose');
  assert.equal(await open.locator('textarea').getAttribute('placeholder'), 'What is missing or should change, if you like');
  await open.locator('textarea').fill('The bank account is missing. Include it in a new proposal.');
  await open.locator('[data-act=reject]').click();
  const rejection = proposal.locator('.kids .post', { hasText: 'Rejected: The bank account is missing. Include it in a new proposal.' });
  await rejection.waitFor();
  await page.waitForFunction(() => !document.querySelector('#needs')!.textContent!.includes('Proposal'));
  assert.equal(await proposal.locator(':scope > .pa button', { hasText: 'Approve' }).count(), 0, 'rejected by you, it asks you no more');

  const gone = page.locator('#conv .post[data-seq="5"]');
  assert.deepEqual([await gone.innerText(), await gone.locator('.pb').count()], ['\u25B8withdrawn: The file says so. \u00b7 see c2', 0], 'withdrawn, a line');
  await gone.click({ position: { x: 4, y: 4 } });
  await gone.locator('.pb:text-is("Is the rate final?")').waitFor();
  await gone.locator('.gone').click({ position: { x: 4, y: 4 } });
  await page.waitForSelector('#conv .post.withdrawn.folded[data-seq="5"]');

  const ref = question.locator('.pb a.cref');
  assert.deepEqual([await ref.innerText(), await ref.getAttribute('title')], ['c2', 'Agent: The pack is built.'], 'a bare cN links its comment');
  await ref.click();
  await page.waitForSelector('#conv .post.flash[data-seq="2"]');
  await question.locator(':scope > .tm .cn:text-is("c3")').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), new URL('/#/a5c0ff5e1f07/c3', page.url()).href);
  const seq = await rejection.getAttribute('data-seq');
  await proposal.locator(':scope > .fold').click();
  await page.waitForSelector('#conv .post.folded[data-seq="4"]');
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f08'; });
  await page.waitForSelector('#bar h1 .t:text-is("December")');
  await page.evaluate(seq => { location.hash = `#/a5c0ff5e1f07/c${seq}`; }, seq);
  await page.waitForSelector(`#conv .post.flash[data-seq="${seq}"]`);
  assert.equal(await page.evaluate(() => location.hash), '#/a5c0ff5e1f07', 'opened at it, its thread unfolded');

  await page.click('.tile[data-item=notes]');
  await page.click('#card [data-act=preview]');
  await page.click('#pv a.cref:text-is("the summary")');
  await page.waitForSelector('#pv:not([open])', { state: 'attached' });
  await page.waitForSelector('#conv .post.flash[data-seq="2"]');
  const last = proposal.locator('.pb a.cref', { hasText: 'last month' });
  await last.hover();
  await page.waitForFunction(() => document.querySelector<HTMLElement>('#conv .post[data-seq="4"] .pb a.cref[data-inst="a5c0ff5e1f08"]')?.title === 'Agent: Sent the pack on the 3rd.');
  await last.click();
  await page.waitForSelector('#bar h1 .t:text-is("December")');
  await page.waitForSelector('#conv .post.flash[data-seq="2"]');
});

test("a copy's history is the copied instance's: its asks and notes wait on no one, its proposals take no approval, and its outputs show no sends", async () => {
  const id = 'a5c0ff5e1f0c';
  assert.deepEqual((await (await page.request.get(new URL(`/api/instances/${id}`, page.url()).href)).json()).waiting, []);
  const refused = await page.request.post(new URL(`/api/instances/${id}/signoff`, page.url()).href, { data: { thread: 'c2' } });
  assert.deepEqual([refused.status(), await refused.text()], [409, 'c2 was accepted as done at the close, by admin@demo.test']);
  await page.evaluate(id => { location.hash = `#/${id}`; }, id);
  await page.waitForSelector('#bar h1 .t:text-is("October copy")');
  if (!await page.locator('#log.open').count()) await page.click('#bar [data-act=panel]');
  await page.locator('#conv .post[data-seq="2"]').waitFor();
  await page.click('.tile[data-item=pack]');
  await page.locator('#card .cp').first().waitFor();
  assert.deepEqual(await Promise.all(['#conv .post[data-seq="2"] [data-mode=approve]', '.tile[data-item=pack] .sent', '#card .sent', '#needs .propose'].map(s => page.locator(s).count())), [0, 0, 0, 0]);
  assert.equal((await page.request.post(new URL(`/api/instances/${id}/abandon`, page.url()).href, { data: {} })).status(), 404);
  assert.equal((await page.request.post(new URL(`/api/instances/${id}/close`, page.url()).href, { data: {} })).status(), 200);
});

test("text left in a closed rejection box holds nothing still: once approved, a proposal offers no decision or Reply box", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f0a'; });
  await page.waitForSelector('#bar h1 .t:text-is("February")');
  if (!await page.locator('#log.open').count()) await page.click('#bar [data-act=panel]');
  const post = page.locator('#conv .post[data-seq="2"]');
  await post.locator(':scope > .pa [data-mode=reject]').click();
  await post.locator(':scope > .reply[data-mode=reject] textarea').fill('The bank account is missing.');
  await post.locator(':scope > .pa [data-mode=approve]').click();
  await post.locator('[data-act=approve]').click();
  await post.locator('.kids .post', { hasText: 'Approved' }).waitFor();
  assert.equal(await post.locator(':scope > .pa [data-mode=approve]').count(), 0);
  assert.equal(await post.locator(':scope > .reply').count(), 0);
  assert.equal(await post.locator(':scope > .pa [data-act=reply]:text-is("Reply")').count(), 0);
});

test("a file link's path may hold an &, spaces and one level of parentheses, and an image's spaces and parentheses, as everyday Windows names do", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f07'; });
  await page.waitForSelector('#bar h1 .t:text-is("January")');
  const files = await page.evaluate(() => {
    const d = document.createElement('div');
    d.innerHTML = inline(esc('[the P&L](upload/P&L.csv), [the TB](upload/TB (final).csv) (see note), ![chart](working/AR chart (1).png) and [plain](upload/plain.csv)'));
    return [...d.querySelectorAll('[data-file]')].map(e => [e.tagName, (e as HTMLElement).dataset.file, e.nextSibling?.textContent ?? null]);
  });
  assert.deepEqual(files, [['A', 'upload/P&L.csv', ', '], ['A', 'upload/TB (final).csv', ' (see note), '], ['IMG', 'working/AR chart (1).png', ' and '], ['A', 'upload/plain.csv', null]]);
});

test('comment markdown links decode %20, <angle-bracket>, and leading ./ paths without double-encoding, and reject encoded traversal', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const fetchedPaths: string[] = [];
  try {
    const instId = 'a5c0ff5e1f00';
    const fileBody = '# Booked Proposal\n\nAll lines reconciled cleanly.';
    await tab.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (u.origin !== origin) return route.continue();
      if (u.pathname === `/files/${instId}/working/proposal_20261211%201600_booked.md`) {
        fetchedPaths.push(u.pathname);
        return route.fulfill({ contentType: 'text/markdown; charset=utf-8', body: fileBody });
      }
      if (u.pathname.startsWith(`/files/${instId}/working/proposal_20261211`)) {
        fetchedPaths.push(u.pathname);
        return route.fulfill({ status: 404, body: 'no such file' });
      }
      return route.continue();
    });

    await tab.goto(`${origin}/#/${instId}`);
    await tab.waitForSelector('#conv');

    // Inject an instance label with a space ("20261211 1600") and a comment linking the %20-encoded file
    const parsed = await tab.evaluate(() => {
      cur.i.label = '20261211 1600';
      const comment = [
        '[Booked](working/proposal_20261211%201600_booked.md)',
        '[Angle](<working/proposal (v2) (final).md>)',
        '[DotSlash](./working/proposal_20261211%201600_booked.md)',
        '[Cross](../20261211%201600/working/proposal_20261211%201600_booked.md)',
        '[CrossAngle](<../20261211 1600/working/proposal_20261211 1600_booked.md>)',
        '[Pct](working/100%_final.md)',
        '[Combo](working/100%_final%20v2.md)',
        '![Chart](./working/AR%20chart%20(1).png)',
        '![ChartAngle](<working/AR chart (1) (2).png>)',
        '[Ref1](../20261211%201600#c2)',
        '[Ref2](<../20261211 1600#c2>)',
        '[BadDot](working/%2e%2e/secret.md)',
        '[BadSlash](working/a%2fb.md)',
        '[BadBackslash](working/a%5cb.md)',
        '[BadRawBackslash](working/a\\b.md)',
        '[BadNull](working/a%00b.md)',
        '[BadAngle](<working/../secret.md>)',
        '[BadScheme1](./http://evil.com/a.md)',
        '[BadScheme2](javascript%3aalert(1).png)',
        '[BadMissingInst](../NoSuchInst/working/a.md)',
        '![BadImgDot](working/%2e%2e/secret.png)',
        '![BadImgAngle](<working/../secret.png>)',
        '![BadImgCrossDot](../20261211%201600/working/%2e%2e/browser/shot.png)',
        '![BadImgBrowser](browser/shot.png)',
        '![BadImgMissingInst](../NoSuchInst/working/a.png)',
      ].join('\n');
      const d = document.createElement('div');
      d.innerHTML = md(comment);
      // Also test single-pass decode on Series Notes context (ctx) & ../../ cross-series links: %2520 -> %20 (NOT space!) and %252f -> %2f (allowed literal!)
      const noteDiv = document.createElement('div');
      const ctx = { w: cur.w, s: cur.s, inst: cur.i.id };
      noteDiv.innerHTML = inline(esc('[EncPct](working/100%2520tax.csv) [EncSlash](working/a%252fb.csv)'), '', undefined, ctx);
      // Verify O(N) performance on adversarial unclosed brackets (no catastrophic backtracking):
      const t0 = performance.now();
      inline(esc('['.repeat(12000) + '](<' + 'a'.repeat(12000)));
      const advMs = performance.now() - t0;
      return {
        links: [...d.querySelectorAll('a[data-act=preview]')].map(a => [a.textContent, (a as HTMLElement).dataset.file ?? null, (a as HTMLElement).dataset.pin ? JSON.parse((a as HTMLElement).dataset.pin!) : null]),
        imgs: [...d.querySelectorAll('img[data-act=preview]')].map(i => [i.getAttribute('alt'), i.getAttribute('data-file'), i.getAttribute('src')]),
        crefs: [...d.querySelectorAll('a.cref')].map(a => [a.textContent, (a as HTMLElement).dataset.inst, (a as HTMLElement).dataset.seq]),
        noteLinks: [...noteDiv.querySelectorAll('a[data-act=preview]')].map(a => [a.textContent, JSON.parse((a as HTMLElement).dataset.pin!)]),
        advMs,
        text: d.textContent,
        html: d.innerHTML,
      };
    });

    assert.deepEqual(parsed.links, [
      ['Booked', 'working/proposal_20261211 1600_booked.md', null],
      ['Angle', 'working/proposal (v2) (final).md', null],
      ['DotSlash', 'working/proposal_20261211 1600_booked.md', null],
      ['Cross', null, { inst: instId, path: 'working/proposal_20261211 1600_booked.md' }],
      ['CrossAngle', null, { inst: instId, path: 'working/proposal_20261211 1600_booked.md' }],
      ['Pct', 'working/100%_final.md', null],
      ['Combo', 'working/100%_final v2.md', null],
    ]);
    assert.deepEqual(parsed.imgs, [
      ['Chart', 'working/AR chart (1).png', `/files/${instId}/working/AR%20chart%20(1).png`],
      ['ChartAngle', 'working/AR chart (1) (2).png', `/files/${instId}/working/AR%20chart%20(1)%20(2).png`],
    ]);
    assert.deepEqual(parsed.crefs, [
      ['Ref1', instId, '2'],
      ['Ref2', instId, '2'],
    ]);
    assert.deepEqual(parsed.noteLinks, [
      ['EncPct', { inst: instId, path: 'working/100%20tax.csv' }],
      ['EncSlash', { inst: instId, path: 'working/a%2fb.csv' }],
    ], 'Series Notes links decode percent-encoding only once');
    assert.ok(parsed.advMs < 500, `adversarial input must run in linear time (took ${parsed.advMs.toFixed(1)}ms)`);
    assert.equal(parsed.html.includes('/files/undefined/'), false, 'unmatched ../label must never render /files/undefined/');
    for (const bad of ['BadDot', 'BadSlash', 'BadBackslash', 'BadRawBackslash', 'BadNull', 'BadAngle', 'BadScheme1', 'BadScheme2', 'BadMissingInst', 'BadImgDot', 'BadImgAngle', 'BadImgCrossDot', 'BadImgBrowser', 'BadImgMissingInst']) {
      assert.ok(parsed.text?.includes(`[${bad}]`), `${bad} must stay literal and never link`);
    }

    // Click rendered comment links (%20 + cross-instance %20) and verify preview header + single-encoded fetch + body + provenance gating!
    await tab.evaluate(() => {
      const seq = (data.log.at(-1)?.seq ?? 0) + 1;
      data.log.push({
        seq, at: '2026-12-11T08:00:00Z', by: 'agent', op: 'comment', thread: `c${seq}`, item: null, ref: null,
        text: 'Review [Booked](working/proposal_20261211%201600_booked.md) and [Cross](../20261211%201600/working/proposal_20261211%201600_booked.md).',
      });
      threads = threadsOf();
      ui.open = true;
      ui.audit = false;
      renderLog(true);
    });

    await tab.locator('#conv a[data-act=preview]', { hasText: 'Booked' }).click();
    await tab.locator('#pv .say', { hasText: 'All lines reconciled cleanly.' }).waitFor({ state: 'visible' });
    assert.equal(await tab.locator('#pv .pvh b').innerText(), 'proposal_20261211 1600_booked.md');
    assert.equal(await tab.locator('#pv .pv-prov').count(), 1, 'local working/ file shows provenance in preview');
    await tab.keyboard.press('Escape');

    await tab.locator('#conv a[data-act=preview]', { hasText: 'Cross' }).click();
    await tab.locator('#pv .say', { hasText: 'All lines reconciled cleanly.' }).waitFor({ state: 'visible' });
    assert.equal(await tab.locator('#pv .pvh b').innerText(), 'proposal_20261211 1600_booked.md');
    assert.equal(await tab.locator('#pv .pv-prov').count(), 0, 'cross-instance pinned preview omits current-instance provenance');
    await tab.keyboard.press('Escape');

    // Verify browser/ log preview omits fake "Made by Agent" provenance, and comment-attached Input tile resolves uploader (never "someone")!
    const provChecks = await tab.evaluate(() => {
      const attFile = 'upload/attachments/c5-spec.pdf';
      const seq1 = (data.log.at(-1)?.seq ?? 0) + 1;
      data.log.push(
        { seq: seq1, at: '2026-12-11T08:05:00Z', by: 'alice@demo.test', op: 'comment', thread: `c${seq1}`, item: null, ref: null, text: 'Attached spec', files: [attFile] },
        { seq: seq1 + 1, at: '2026-12-11T08:06:00Z', by: 'agent', op: 'point', item: 'spec-att', file: attFile },
      );
      const attProv = provenance(attFile);
      pv = { path: 'browser/run 1 erp.jsonl', title: 'run 1 erp.jsonl', kind: 'text', text: '{}' };
      renderPv();
      const browserProvCount = document.querySelectorAll('#pv .pv-prov').length;
      pv = { path: attFile, title: 'c5-spec.pdf', kind: 'text', text: 'spec' };
      renderPv();
      const attProvHtml = document.querySelector('#pv .pv-prov')?.textContent ?? '';
      return { attProv, browserProvCount, attProvHtml };
    });
    assert.equal(provChecks.browserProvCount, 0, 'browser/ file preview must NOT render provenance bar');
    assert.equal(provChecks.attProv.person, true);
    assert.equal(provChecks.attProv.by, 'alice@demo.test');
    assert.equal(provChecks.attProv.at, '2026-12-11T08:05:00Z');
    assert.match(provChecks.attProvHtml, /Uploaded by /);
    assert.equal(provChecks.attProvHtml.includes('someone'), false, 'comment-attached Input file must NOT fall back to "someone"');

    assert.deepEqual(fetchedPaths, [
      `/files/${instId}/working/proposal_20261211%201600_booked.md`,
      `/files/${instId}/working/proposal_20261211%201600_booked.md`,
    ], 'both links fetch single-encoded %20 path, never double-encoded %2520');
  } finally {
    await tab.close();
  }
});

test("[text](#cN) to a comment whose first line links a file is a link by that text alone, its title the comment's first words", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f0a'; });
  await page.waitForSelector('#bar h1 .t:text-is("February")');
  const post = page.locator('#conv .post[data-seq="6"] .pb');
  assert.equal(await post.innerText(), 'As my proposal says, and as in November.');
  assert.equal(await post.locator('a.cref').first().getAttribute('title'), 'Agent: I will send [the pack](working/pack.csv) to the bank, as [last month](../Decembe');
});

test("a cN link to a reply under a withdrawn ask opens the ask to show it", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f0a'; });
  await page.waitForSelector('#bar h1 .t:text-is("February")');
  await page.click('#conv .post.withdrawn.folded[data-seq="3"] a.cref');
  await page.waitForSelector('#conv .post.flash[data-seq="4"]');
  await page.locator('#conv .post[data-seq="3"] > .gone').click({ position: { x: 4, y: 4 } });
  await page.waitForSelector('#conv .post.withdrawn.folded[data-seq="3"]');
});

test("hovering a link to a deleted instance's comment says nothing of it, and no error", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f0a'; });
  await page.waitForSelector('#bar h1 .t:text-is("February")');
  await page.evaluate(() => api('/api/instances/a5c0ff5e1f0a/comment', { method: 'POST', body: JSON.stringify({ text: 'Check the comment links.', quiet: true }) }));
  await page.waitForSelector('#conv .post[data-seq="7"]');
  await page.evaluate(() => api('/api/instances/a5c0ff5e1f09/delete', { method: 'POST' }));
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f0a', page.url()).href);
    const link = tab.locator('#conv .post[data-seq="6"] a.cref[data-inst="a5c0ff5e1f09"]');
    const [answer] = await Promise.all([tab.waitForResponse(r => new URL(r.url()).pathname === '/files/a5c0ff5e1f09/log.jsonl'), link.hover()]);
    assert.equal(answer.status(), 404);
    await tab.mouse.move(0, 0);
    await link.hover();
    assert.equal(await link.getAttribute('title'), null);
    assert.deepEqual(await tab.locator('#toasts .toast').allTextContents(), []);
  } finally {
    await tab.close();
  }
});

test("a bare cN after =, &, ;, !, : or ? is no reference, as in an address, a query or a cell's, and links nothing", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f0a'; });
  await page.waitForSelector('#bar h1 .t:text-is("February")');
  const linked = await page.locator('#conv .post[data-seq="7"] .pb').evaluate(p => [...p.childNodes].map(n => n.nodeName === 'A' ? `[${n.textContent}]` : n.textContent).join(''));
  assert.equal(linked, 'Part 零件编号[c2], R&c2, doc=c2, Sheet1!c3:c4, why?c2, a;c2 and https://portal/view?doc=c2, but see [c2].', 'Chinese right before it may be a reference, as 见c3 is');
});

test("people show by name, with their email on hover, and Entra groups by label; adding to a workspace suggests people by name and takes a group's label", async () => {
  const bob = 'bob@demo.test', group = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b', url = (path: string) => new URL(path, page.url()).href;
  const signin = await entra.signIn(new URL(page.url()).origin, bob);
  const bobs = signin.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  await page.reload();
  await page.hover('.row.ws');
  await page.click('.row.ws [data-act=workspace-settings]');
  assert.deepEqual(await page.locator('#known option').evaluateAll(os => os.map(o => (o as HTMLOptionElement).value)), ['Demo Admin <admin@demo.test>', 'Bob <bob@demo.test>']);
  // Bob is a member already: adding him again says so and leaves his role, whatever the role offered.
  await page.fill('#wperson', 'Bob <bob@demo.test>');
  await page.click('[data-act=wadd]');
  await page.waitForSelector('#toasts .toast:has-text("Bob is already a member here")');
  assert.equal(await page.inputValue(`#pv select[data-p="${bob}"]`), 'member');
  await page.waitForSelector(`#pv .ut span[title="${bob}"]:text-is("Bob")`);
  await page.fill('#wperson', `Finance HK <${group}>`);
  await page.click('[data-act=wadd]');
  await page.waitForSelector('#pv .saved:text-is("Saved")');
  await page.waitForSelector(`#pv .ut span[title="${group}"]:text-is("Finance HK")`);
  await page.mouse.click(5, 5);
  assert.equal((await fetch(url('/api/instances/a5c0ff5e1f00/comment'), { method: 'POST', body: JSON.stringify({ text: 'The bank wants it by Friday.' }), headers: { cookie: bobs } })).status, 403);
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  const long = `Wide${'_'.repeat(400)}`;
  assert.equal((await page.request.post(url('/api/instances/a5c0ff5e1f00/comment'), { data: { text: long, quiet: true } })).status(), 200);
  await page.waitForSelector(`#log .pb:text-is("${long}")`);
  assert.equal(await page.locator('#log').evaluate(e => e.scrollWidth <= e.clientWidth), true, 'the panel keeps its width with a long comment');
});

test("a series owner's name without letters shows its first characters in the sidebar", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/3d70f7ca6f20', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-08-30")');
    for (const [name, short] of [['123', '12'], ['🚀🎯', '🚀🎯']]) {
      await tab.evaluate(name => { cur.s.owner = 'bob@demo.test'; for (const i of cur.s.instances) i.owner = cur.s.owner; me.names[cur.s.owner] = name; renderSide(); }, name);
      assert.equal(await tab.textContent('.row.inst.on .who'), short);
      assert.equal(await tab.getAttribute('.row.inst.on .who', 'title'), `${name} owns the series`);
    }
  } finally { await tab.close(); }
});

test("the conversation reads as a chat: oldest first, a run below the comment that started it and each thread anchored at its original post, and the box to comment at the panel's foot; it opens at the latest and keeps there as posts come, unless the reader has scrolled up", async () => {
  const url = (path: string) => new URL(path, page.url()).href;
  const note = async (text: string, thread?: string) => {
    assert.equal((await page.request.post(url('/api/instances/a5c0ff5e1f00/comment'), { data: { text, thread, quiet: true } })).status(), 200);
    await page.locator('#log .thread', { hasText: text }).waitFor();
  };
  const order = () => page.$$eval('#conv > *', es => es.map(e => (e as HTMLElement).dataset.key ?? (e as HTMLElement).dataset.thread ?? e.className));
  const where = () => page.$eval('#log', l => [l.scrollTop + l.clientHeight >= l.scrollHeight - 1 ? 'latest' : l.scrollTop === 0 ? 'top' : 'between',
    Math.round(l.querySelector('.compose')!.getBoundingClientRect().bottom - l.getBoundingClientRect().bottom) + 0]);
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f01'; });
  await page.waitForSelector('#bar h1 .t:text-is("2026-11")');
  await page.waitForSelector('#log .thread[data-thread=c10]');
  assert.deepEqual(await order(), ['c9', 'runl', 'c10', 'compose']);
  assert.deepEqual(await where(), ['latest', 0]);
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  await page.waitForSelector('#bar h1 .t:text-is("2026-12")');
  await page.waitForSelector('#newcomment');
  await note('First, the ledger.');
  const first = await page.locator('#log .thread', { hasText: 'First, the ledger.' }).getAttribute('data-thread');
  await note('Then the bank.');
  assert.deepEqual(await where(), ['latest', 0], 'kept at the latest as posts come');
  const rooted = await order();
  await note('The ledger is in.', first!);
  assert.deepEqual(await order(), rooted, 'a reply stays under its original root without moving the thread');
  await page.evaluate(() => new Promise(ok => { const l = document.querySelector('#log')!; l.addEventListener('scroll', ok, { once: true }); l.scrollTop = 0; }));
  await note('Friday at the latest.');
  assert.deepEqual(await where(), ['top', 0], 'scrolled up, the reader stays where they are, the box still at the foot');
  await page.setViewportSize({ width: 1280, height: 720 });
});

test('thread roots stay in original log order through legacy resolves, parentless replies and decisions', async () => {
  const id = 'a5c0ff5e1f01', path = `/api/instances/${id}`, snapshot = await (await page.request.get(new URL(path, page.url()).href)).json();
  const at = '2026-11-15T10:00:00Z';
  snapshot.waiting = [];
  snapshot.standing = {};
  snapshot.run = null;
  snapshot.queued = false;
  snapshot.log = [
    { seq: 1, at, by: 'admin@demo.test', op: 'create' },
    { seq: 2, at, by: 'admin@demo.test', op: 'comment', thread: 'c2', text: 'hi test if you can access e1' },
    { seq: 3, at, by: 'server', op: 'run', run: 1 },
    ...Array.from({ length: 6 }, (_, i) => ({ seq: i + 4, at, by: 'agent', op: 'call', run: 1, name: 'test', method: 'GET', path: '/', status: 200, bytes: 0 })),
    { seq: 10, at, by: 'agent', op: 'comment', thread: 'c10', text: 'Send the checked report?', ask: 'proposal' },
    { seq: 11, at, by: 'server', op: 'done', run: 1, cost: 0.25 },
  ];
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.route(`**${path}`, route => route.fulfill({ json: snapshot }));
    await tab.goto(new URL(`/#/${id}`, page.url()).href);
    await tab.waitForSelector('#conv .post[data-seq="2"]');
    const order = () => tab.locator('#conv > .thread, #conv > .runl').evaluateAll(es => es.map(e => (e as HTMLElement).dataset.thread ?? 'run1'));
    assert.deepEqual(await order(), ['c2', 'c10', 'run1']);
    for (const event of [
      { seq: 12, at, by: 'agent', op: 'resolve', thread: 'c2' },
      { seq: 13, at, by: 'agent', op: 'comment', thread: 'c2', text: 'The original access check is complete.' },
      { seq: 14, at, by: 'admin@demo.test', op: 'reject', thread: 'c10', on: 10, text: 'Include the account first.' },
    ]) {
      snapshot.log.push(event);
      await tab.evaluate(() => refresh());
      assert.deepEqual(await order(), ['c2', 'c10', 'run1']);
      assert.equal(await tab.locator('#conv > .thread').count(), 2);
      assert.equal(await tab.locator('#conv .post[data-seq="2"] > .pb').innerText(), 'hi test if you can access e1');
    }
    assert.equal(await tab.locator('#conv .thread[data-thread=c2] .post[data-seq="13"] > .pb').innerText(), 'The original access check is complete.');
    assert.equal(await tab.locator('#conv .post[data-seq="13"]').count(), 1);
    assert.equal(await tab.locator('#conv .post[data-seq="14"] > .pb').innerText(), 'Rejected: Include the account first.');
    assert.equal(await tab.locator('#conv .post[data-seq="12"]').count(), 0, 'legacy bookkeeping stays out of the conversation');
  } finally { await tab.close(); }
});

test("a comment's twisty collapses it, with what hangs under it, to its first line, as this browser keeps it until someone adds to it", async () => {
  const url = (path: string) => new URL(path, page.url()).href;
  const note = async (text: string, thread?: string) => {
    assert.equal((await page.request.post(url('/api/instances/a5c0ff5e1f00/comment'), { data: { text, thread, quiet: true } })).status(), 200);
    await page.locator('#log .post', { hasText: text }).last().waitFor();
  };
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  await page.waitForSelector('#bar h1 .t:text-is("2026-12")');
  await note('The rates, line by line.\nAll twelve months.');
  const thread = page.locator('#log .thread', { hasText: 'The rates, line by line.' }), id = await thread.getAttribute('data-thread');
  await note('September is off.', id!);
  await thread.locator('[data-act=fold]').first().click();
  assert.deepEqual(await thread.locator('.post').evaluateAll(ps => ps.map(p => [p.classList.contains('folded'), p.textContent!.includes('The rates, line by line.'), p.textContent!.includes('All twelve months'), p.textContent!.endsWith('\u00b7 1 more')])), [[true, true, false, true]], 'one line, its first, and a count of the rest');
  await page.reload();
  await page.waitForSelector(`#log .thread[data-thread=${id}] .post.folded`);
  await note('And October.', id!);
  assert.equal(await thread.locator('.post.folded').count(), 0, 'a reply opens it again');
  assert.equal(await thread.locator('.post').count(), 3);
});

test("a name two people share shows with their email, a group among a workspace's people is marked as one, and a person's request to start a series names them", async () => {
  const bob = 'bob@demo.test', users = join(root, '.rf', 'users.json'), group = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
  await fireFixtureRequests(root, { r9: { target: 'a5c0ff5e1fee', label: '2027-01', from: bob } });
  await page.reload();
  await page.click('[data-act=waiting]');
  await page.waitForSelector(`#pv .wt span[title="${bob}"]:text-is("Bob")`);
  writeFileSync(users, JSON.stringify({ ...JSON.parse(readFileSync(users, 'utf8')), 'bob2@demo.test': { role: 'user', name: 'Bob' } }));
  await page.reload();
  await page.click('[data-act=waiting]');
  await page.waitForSelector(`#pv .wt span[title="${bob}"]:text-is("Bob <${bob}>")`);
  await page.mouse.click(5, 5);
  await page.hover('.row.ws');
  await page.click('.row.ws [data-act=workspace-settings]');
  await page.waitForSelector(`#pv .ut td:has(span[title="${bob}"]:text-is("Bob <${bob}>"))`);
  assert.equal(await page.locator(`#pv .ut td:has(span[title="${group}"])`).innerText(), 'Finance HK · group');
});

test("a workspace's settings say what its agents read and which workspaces' agents read it, which its owners add among the workspaces they see, and the owners of either take off", async () => {
  await page.evaluate(() => fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Readers' }) }));
  await page.reload();
  const settings = async (name: string) => {
    await page.mouse.click(5, 5);
    await page.hover(`.row.ws:has-text("${name}")`);
    await page.click(`.row.ws:has-text("${name}") [data-act=workspace-settings]`);
  };
  await settings('larkfield');
  await page.locator('#pv .sub', { hasText: "No other workspace's agents read this one." }).waitFor();
  await page.selectOption('#reader', { label: 'Readers' });
  await page.click('[data-act=reader-add]');
  await page.waitForSelector('#pv .lsub span:text-is("Readers")');
  await settings('Readers');
  await page.locator('#pv .sub', { hasText: 'and those of the workspaces below, whose owners let them' }).waitFor();
  await page.click('#pv .lsub:has(span:text-is("larkfield")) [data-act=reader-drop]');
  await page.locator('#pv .sub', { hasText: 'Agents here read every series of this workspace. They write only here' }).waitFor();
  await page.mouse.click(5, 5);
});

test("a workspace's settings: five people shown until Show all, each row's two buttons of one width; Merge or move sets what beside where and names what Propose asks; Close is the primary button; no dialog scrolls sideways, on a phone either", async () => {
  const ws = '1b3031035ff6', put = (body: object) => page.evaluate(([id, b]) => fetch(`/api/workspaces/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.status), [ws, body] as const);
  const before = await page.evaluate(id => tree.find(w => w.id === id), ws);
  const people = ['christopher.wellington-smythe@finance-operations.example.com', 'bob@demo.test', 'sharon.huang@accounts-payable.example.com', 'echo.wong@example.com', 'a.very.long.name.indeed@shared-services.example.org', '0b8e5c8a-6d3e-4c21-9f2a-1d2e3f4a5b6c'];
  assert.equal(await put({ owners: ['admin@demo.test', people[0]], members: people.slice(1), viewers: [] }), 200);
  await page.evaluate(id => { location.hash = `#/${id}`; }, ws);
  await page.waitForSelector(`#tree .row.ws.on`);
  await page.evaluate(async () => { await refresh(); openWorkspaceSettings(); });
  await page.waitForSelector('#pv[open] .ut.people');
  // Wider than its box, whether or not it shows a scrollbar for it.
  const sideways = () => page.evaluate(() => [...document.querySelectorAll('#pv[open], #pv[open] .pvb')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className));
  const rows = () => page.locator('#pv .ut.people tr').evaluateAll(trs => trs.filter(tr => (tr as HTMLElement).offsetParent).map(tr => tr.querySelector('td')!.textContent));
  assert.deepEqual([(await rows()).length, await page.textContent('#pv [data-act=people-all]')], [5, 'Show all7']);
  const widths = await page.locator('#pv .pacts').first().evaluate(p => [...p.querySelectorAll('.btn, select')].map(b => [(b as HTMLElement).offsetWidth, (b as HTMLElement).offsetTop, getComputedStyle(b).textAlign]));
  assert.deepEqual([widths[0][0] === widths[1][0], widths[0][1] === widths[1][1], widths[1][2]], [true, true, 'center'], `the role and Remove: ${JSON.stringify(widths)}`);
  assert.equal(await page.getAttribute('#pv [data-act=wremove]', 'class'), 'btn danger');
  await page.click('#pv [data-act=people-all]');
  assert.deepEqual([(await rows()).length, await page.textContent('#pv [data-act=people-all]')], [7, 'Show fewer7']);
  assert.deepEqual(await sideways(), [], 'workspace settings');
  await page.selectOption('#pv #mvto', { label: 'Readers' });
  assert.deepEqual([await page.textContent('#pv #mvgo'), await page.textContent('#pv #mvsay')], ['Propose merge', 'Merges larkfield into Readers: everyone here joins it.']);
  await page.selectOption('#pv #mvwhat', { label: 'Weekly borrowing base' });
  assert.deepEqual([await page.textContent('#pv #mvgo'), await page.textContent('#pv #mvsay')], ['Propose move', "Moves Weekly borrowing base into Readers; whoever isn't in Readers no longer sees it."]);
  const [what, arrow, into] = await page.locator('#pv .mv > *').evaluateAll(es => es.map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height)));
  assert.ok(Math.abs(what - into) <= 1 && Math.abs(what - arrow) <= 8, `on one line: ${[what, arrow, into]}`);
  assert.equal(await page.getAttribute('#pv [data-act=unpv]', 'class'), 'btn primary');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.deepEqual(await sideways(), [], 'and on a phone');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#pv:not([open])', { state: 'attached' });
  assert.equal(await put({ owners: before.owners, members: before.members, viewers: before.viewers }), 200);
  await page.evaluate(() => refresh());
});

test("adding or removing someone in a workspace's settings changes that one alone, undoing no other owner's change made since the dialog opened", async () => {
  const ws = '1b3031035ff6', put = (body: object) => page.evaluate(([id, b]) => fetch(`/api/workspaces/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.status), [ws, body] as const);
  const people = () => page.evaluate(id => fetch(`/api/workspaces/${id}/people`).then(r => r.json()).then(ps => ps.map((p: { who: string; as: string }) => `${p.as} ${p.who}`)), ws);
  const before = await page.evaluate(id => tree.find(w => w.id === id), ws);
  await page.evaluate(id => { location.hash = `#/${id}`; }, ws);
  await page.waitForSelector('#tree .row.ws.on');
  await page.evaluate(async () => { await refresh(); openWorkspaceSettings(); });
  await page.waitForSelector('#pv[open] #wperson');
  assert.equal(await put({ owners: before.owners, members: [...before.members, 'carol@demo.test'] }), 200, 'another owner adds Carol');
  await page.fill('#wperson', 'dave@demo.test');
  await page.click('[data-act=wadd]');
  await page.waitForSelector('#pv [data-act=wremove][data-p="dave@demo.test"]');
  assert.ok((await people()).includes('member carol@demo.test'));
  assert.equal(await put({ owners: before.owners, members: [...before.members, 'dave@demo.test'] }), 200, 'and another takes Carol off');
  await page.selectOption('#pv select[data-p="dave@demo.test"]', 'owner');
  await page.waitForSelector('#pv select[data-role=owner][data-p="dave@demo.test"]');
  assert.deepEqual((await people()).filter((p: string) => /carol|dave/.test(p)), ['owner dave@demo.test']);
  await page.click('#pv [data-act=wremove][data-p="dave@demo.test"]');
  await page.waitForSelector('#pv [data-act=wremove][data-p="dave@demo.test"]', { state: 'detached' });
  assert.deepEqual((await people()).filter((p: string) => /carol|dave/.test(p)), []);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#pv:not([open])', { state: 'attached' });
  assert.equal(await put({ owners: before.owners, members: before.members }), 200);
  await page.evaluate(async () => {
    while (busy || pend.size) await new Promise(ok => setTimeout(ok, 10));
    await refresh();
  });
});

test("Logins shows what needs you first, then a line for each kind, Microsoft 365's sources and the websites opening in place; ticks go by kind, Microsoft 365's sources under a tick of their own, an expired login's flagged and off", async () => {
  const rf = join(root, '.rf'), mine = join(rf, 'people', createHash('sha256').update('admin@demo.test').digest('hex').slice(0, 16));
  writeFileSync(join(rf, 'connections.json'), JSON.stringify({ graph: { type: 'graph' }, adb: { type: 'databricks' } }));
  mkdirSync(mine, { recursive: true });
  writeCatalogFile(root, { portal: { url: 'https://portal.test/', hosts: ['cdn.portal.test', 'sso.idp.test'] }, wiki: { url: 'https://wiki.test/start', hosts: [] } });
  writeFileSync(join(mine, 'logins.json'), JSON.stringify([
    { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: 'admin@demo.test', since: '2026-11-01T00:00:00Z', offers: [{ id: 'm365:onedrive', name: 'OneDrive' }, { id: 'm365:site:s1', name: 'SharePoint Reports' }] },
    { id: 'adb', kind: 'databricks', name: 'Databricks adb', since: '2026-11-01T00:00:00Z', offers: [{ id: 'adb:adb-1.azuredatabricks.net/wh1', name: 'Warehouse Finance, adb-1.azuredatabricks.net' }], expired: true },
    { id: 'web:portal', kind: 'website', name: 'portal', since: '2026-11-02T00:00:00Z', offers: [{ id: 'web:portal', name: 'portal' }], keepalive: new Date(Date.now() + 86_400_000).toISOString() },
  ]));
  const lines = () => page.$$eval('#pv .lline', ls => ls.map(l => [...l.children].map(c => (c as HTMLElement).innerText.trim()).join(' | ')));
  await page.evaluate(() => openLogins());
  await page.waitForSelector('#pv .lline');
  assert.deepEqual(await page.$$eval('#pv .pvtabs .tab', ts => ts.map(t => t.textContent)), ['Logins', 'Tokens'], "an admin's too: admins see people with rf people");
  assert.deepEqual((await page.$$eval('#pv h3', hs => hs.map(h => h.textContent))), ['Needs you', 'All']);
  const all = await lines();
  assert.equal(all[0], 'Databricks adb | expired | Sign in again', 'first, what needs you');
  assert.match(all.slice(1).join('\n'), /^Microsoft 365 \| Demo Admin · since .+ · 2 sources \| Show ▸\nDatabricks adb \| expired · 1 warehouse \| Show ▸\nWebsites\s+ⓘ \| 1 of 2 signed in \| Hide ▾/);
  await page.click('#pv [data-act=logins-show][data-id=m365]');
  assert.deepEqual(await page.locator('#pv .lsub:visible').evaluateAll(rs => rs.map(r => (r as HTMLElement).innerText.replace(/\s+/g, ' ').trim())), ['OneDrive Remove', 'SharePoint Reports Remove']);
  await page.click('#pv [data-act=logins-show][data-id=adb]');
  assert.deepEqual((await page.locator('#pv .lsub:visible').evaluateAll(rs => rs.map(r => (r as HTMLElement).innerText.replace(/\s+/g, ' ').trim()))).slice(2), ['Warehouse Finance, adb-1.azuredatabricks.net Remove'], "Databricks' warehouses, as Microsoft 365's sources");
  await page.click('#pv [data-act=logins-show][data-id=adb]');
  assert.deepEqual(await page.locator('#pv details.website > summary').allTextContents(), ['portal portal.test · signed in · no workspace access', 'wiki wiki.test · not signed in · no workspace access']);
  assert.equal(await page.locator('#pv details.website[open]').count(), 0);
  assert.equal(await page.locator('#pv details[data-shown=site-add], #site-name').count(), 0, 'no Add website without a browser service');
  await page.click('#pv details[data-shown="web:portal"] > summary');
  assert.match(await page.locator('#pv details[data-shown="web:portal"]').innerText(), /https:\/\/portal\.test\/ · since .+, keepalive paused until workspace access is approved[\s\S]*Sign in again[\s\S]*Sign out/);
  await page.click('#pv details[data-shown="site-hosts:portal"] > summary');
  assert.match(await page.locator('#pv details[data-shown="site-hosts:portal"]').innerText(), /Reaches cdn\.portal\.test[\s\S]*Reaches sso\.idp\.test/);
  assert.equal(await page.locator('#pv [data-act=host-remove], #pv [data-act=site-remove]').count(), 0, 'websites and hosts are admin-managed');
  // Signing in, those granted keepalive may tick it (defaulted checked if already kept alive), a week ahead clamped by 120s.
  const saved: unknown[] = [], routes = ['**/logins/web/portal', '**/signins/s1/view?drive', '**/signins/s1'];
  await page.route(routes[0], r => r.fulfill({ json: { id: 's1', expires: new Date(Date.now() + 600_000).toISOString() } }));
  await page.route(routes[1], r => r.fulfill({ contentType: 'text/html', body: 'live' }));
  await page.route(routes[2], r => (r.request().method() === 'POST' && saved.push(r.request().postDataJSON()), r.fulfill({ body: 'ok' })));
  await page.click('#pv [data-act=web-signin][data-id=portal]');
  assert.equal(await page.isChecked('#pv #keep'), true, 're-signing in defaults keepalive checked when already set');
  await page.click('#pv [data-act=signin-save]');
  await page.waitForSelector('#pv .lline');
  const d = Date.parse((saved[0] as { keepalive: string }).keepalive) - Date.now() - 7 * 86_400_000;
  assert.ok(d <= 0 && d > -240_000, JSON.stringify(saved));
  for (const url of routes) await page.unroute(url);
  await page.mouse.click(5, 5);
  // Deployment websites are admin-defined; signed-in users can add another account handle on a catalog site.
  const meBrowsers = (u: URL) => u.pathname === '/me';
  await page.route(meBrowsers, async r => r.fulfill({ json: { ...await (await r.fetch()).json(), browsers: true } }));
  await page.evaluate(() => { me.browsers = true; return openLogins(); });
  assert.equal(await page.locator('#pv details[data-shown=site-add], #site-name').count(), 0, 'users never see Add website in Logins');
  await page.click('#pv details[data-shown="web:portal"] > summary');
  await page.click('#pv details[data-shown="site-acct:portal"] > summary');
  await page.fill('#pv #acct-portal', 'portal-hk');
  const acctReq = page.waitForRequest(r => r.url().endsWith('/logins/web/portal') && r.method() === 'POST');
  await page.route('**/logins/web/portal', r => r.fulfill({ json: { id: 's2', expires: new Date(Date.now() + 600_000).toISOString() } }));
  await page.route('**/signins/s2/view?drive', r => r.fulfill({ contentType: 'text/html', body: 'live' }));
  await page.route('**/signins/s2', r => r.fulfill({ body: 'ok' }));
  await page.click('#pv details[data-shown="site-acct:portal"] [data-act=web-signin][data-acct="1"]');
  assert.deepEqual((await acctReq).postDataJSON(), { header: '', handle: 'portal-hk', createOnly: true });
  await page.click('#pv [data-act=unpv]');
  for (const url of ['**/logins/web/portal', '**/signins/s2/view?drive', '**/signins/s2']) await page.unroute(url);
  await page.unroute(meBrowsers);
  await page.mouse.click(5, 5);

  await page.evaluate(() => openStart('New task: series credentials', 'Start', () => {}, '', ['m365:onedrive', 'adb:adb-1.azuredatabricks.net/wh1']));
  await page.waitForSelector('#pv details.tgroup');
  const ticks = () => page.$$eval('#pv input.tick, #pv input.tickall', ts => ts.map(t => `${(t as HTMLInputElement).value === 'on' ? 'all' : (t as HTMLInputElement).value}:${(t as HTMLInputElement).checked}`));
  assert.deepEqual(await ticks(), ['all:false', 'm365:onedrive:true', 'm365:site:s1:false', 'adb:adb-1.azuredatabricks.net/wh1:false', 'web:portal:false'], 'the expired login unticked');
  assert.equal(await page.$eval('#pv details.tgroup', d => (d as HTMLDetailsElement).open), true, 'open while some of its sources are ticked and some not');
  assert.match(await page.locator('#pv .tkind', { hasText: 'Databricks' }).innerText(), /^Databricks\s+Warehouse Finance, adb-1\.azuredatabricks\.net\s+expired$/);
  await page.click('#pv details.tgroup summary .tickall');
  assert.deepEqual((await ticks()).slice(0, 3), ['all:true', 'm365:onedrive:true', 'm365:site:s1:true'], "the group's tick ticks its sources");
  await page.click('#pv details.tgroup input[value="m365:onedrive"]');
  assert.deepEqual((await ticks()).slice(0, 3), ['all:false', 'm365:onedrive:false', 'm365:site:s1:true'], 'and follows them');
  assert.deepEqual([await page.locator('#pv h3').allTextContents(), await page.textContent('#pv .consent')], [['Label', 'Series credentials'], 'By clicking Start, you explicitly consent to this series-wide selection.']);
  await page.mouse.click(5, 5);
  rmSync(join(rf, 'connections.json'));
  rmSync(join(mine, 'logins.json'));
  rmSync(join(rf, 'websites.json'));
});

test('the sign-in countdown expires locally, removes the live browser, disables Save login and never polls refused hosts', async t => {
  let polls = 0, saves = 0;
  const routes = ['**/logins/web/expiring', '**/logins/web/expiring/refused', '**/signins/short/view?drive', '**/signins/short'];
  t.after(async () => {
    for (const url of routes) await page.unroute(url);
    await page.mouse.click(5, 5);
  });
  await page.route(routes[0], r => r.fulfill({ json: { id: 'short', expires: new Date(Date.now() + 2000).toISOString() } }));
  await page.route(routes[1], r => (polls++, r.fulfill({ json: { hosts: [] } })));
  await page.route(routes[2], r => r.fulfill({ contentType: 'text/html', body: 'live' }));
  await page.route(routes[3], r => (r.request().method() === 'POST' && saves++, r.fulfill({ body: 'ok' })));
  await page.evaluate(() => {
    document.querySelector('#pv').innerHTML = '<button data-act="web-signin" data-id="expiring" data-name="expiring">Sign in</button>';
    document.querySelector('#pv').showModal();
  });
  await page.click('#pv [data-act=web-signin]');
  await page.waitForSelector('#pv iframe');
  assert.match(await page.textContent('#signin-clock'), /^0:0[12]$/);
  assert.equal(await page.isDisabled('#pv [data-act=signin-save]'), false);
  assert.equal(await page.locator('#pv [data-act=allow-host]').count(), 0);
  await page.locator('#pv').getByText('Sign-in expired. Close this and sign in again.', { exact: true }).waitFor();
  assert.equal(await page.locator('#pv iframe').count(), 0);
  assert.equal(await page.isDisabled('#pv [data-act=signin-save]'), true);
  assert.deepEqual([polls, saves], [0, 0]);
});

test('legacy grant records stay readable without inventing usage, and approval no longer promises any hosts', async () => {
  const rf = join(root, '.rf'), bob = 'bob@demo.test';
  writeCatalogFile(root, { gg: { url: 'https://gg.test/start', hosts: ['sso.gg.test'] } });
  writeFileSync(join(rf, 'grants.json'), JSON.stringify({ g1: { workspace: '1b3031035ff6', person: bob, site: 'gg', reason: 'For the weekly pull', at: '2026-11-02T00:00:00Z', state: 'pending',
    check: { risk: 'low', flags: [], summary: 'A ledger.', title: 'GG', hosts: ['sso.gg.test'], same: 'portal' } } }));
  await page.reload();
  await page.click('[data-act=waiting]');
  const asks = await page.locator('#pv [data-grant=g1]').innerText();
  assert.match(asks, /gg[\s\S]*https:\/\/gg\.test\/start[\s\S]*For the weekly pull/);
  assert.doesNotMatch(asks, /looks like|Approving lets it reach|0 runs/);
  await page.mouse.click(5, 5);
  await page.hover('.row.ws');
  await page.click('.row.ws [data-act=workspace-settings]');
  const grant = page.locator('#pv details[data-grant=g1]');
  assert.equal(await grant.getAttribute('open'), null);
  assert.equal(await grant.locator('[data-act=grant-approve]').isVisible(), false);
  await grant.locator('summary').click();
  const detail = await grant.innerText();
  assert.match(detail, /gg[\s\S]*https:\/\/gg\.test\/start[\s\S]*For the weekly pull/);
  assert.doesNotMatch(detail, /Approving lets it reach|, also sso\.gg\.test/, 'hosts are no longer part of the grant decision');
  await page.mouse.click(5, 5);
  rmSync(join(rf, 'grants.json'));
  rmSync(join(rf, 'websites.json'));
});

test('Waiting on you stays scrolled where its reader left it as live updates redraw it, and opens again at its top', async t => {
  const workspace = '1b3031035ff6', rows = Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, workspace, workspaceName: 'larkfield', person: 'bob@demo.test', personName: 'Bob', site: `ledger${i}`,
    url: `https://ledger${i}.example.test/`, at: new Date().toISOString(), state: 'pending', reason: 'For the weekly pull', description: '', check: undefined,
    profile: { what: 'A vendor ledger.', category: 'vendor', risk: 'low', flags: [] }, flags: [], adminOnly: false, adminWhy: '', use: null }));
  await page.route('**/api', async r => {
    const res = await r.fetch(), all = await res.json();
    all.find((w: any) => w.id === workspace).grants = rows;
    await r.fulfill({ response: res, json: all });
  });
  t.after(async () => { await page.unroute('**/api'); await page.reload(); });
  await page.reload();
  await page.click('[data-act=waiting]');
  await page.locator('#pv [data-grant=w29]').waitFor();
  const top = () => page.$eval('#pv .pvb', b => b.scrollTop);
  const down = await page.$eval('#pv .pvb', b => (b.scrollTop = Math.floor((b.scrollHeight - b.clientHeight) / 2)));
  assert.ok(down > 0, 'its list is longer than the dialog');
  await page.evaluate(() => render());
  assert.equal(await top(), down, 'a live update leaves it where it was');
  await page.click('#pv [data-act=unpv]');
  await page.click('[data-act=waiting]');
  assert.equal(await top(), 0, 'opened again, it starts at its top');
  await page.click('#pv [data-act=unpv]');
});

test('grant decisions say who can do what and approved usage, with workspace owners able to approve without admin escalation', async t => {
  const workspace = '1b3031035ff6', person = 'bob@demo.test';
  const base = { workspace, workspaceName: 'larkfield', person, personName: 'Bob', site: 'ledger', url: 'https://ledger.example.test/', at: new Date().toISOString(),
    reason: 'For the weekly pull', description: 'Runs may do whatever Bob can there, including submitting and approving. The reason is not an enforced limit.' };
  const rows = [
    { ...base, id: 'pending', state: 'pending', use: null },
    { ...base, id: 'used', state: 'approved', by: 'admin@demo.test', text: 'For month end.', use: { runs: 4, wrote: 2, last: '2026-11-02T12:00:00Z' } },
  ];
  await page.route('**/api', async r => {
    const res = await r.fetch(), all = await res.json();
    all.find((w: any) => w.id === workspace).grants = rows;
    await r.fulfill({ response: res, json: all });
  });
  t.after(async () => { await page.unroute('**/api'); await page.reload(); });
  await page.reload();
  await page.click('[data-act=waiting]');
  const pending = page.locator('#pv [data-grant=pending]');
  assert.match(await pending.innerText(), /Bob[\s\S]*larkfield[\s\S]*ledger[\s\S]*ledger\.example\.test/);
  assert.match(await pending.innerText(), /submitting and approving[\s\S]*Reason: For the weekly pull/);
  assert.equal(await pending.locator('[data-act=grant-approve]').count(), 1);
  await page.evaluate(() => { me.role = 'user'; renderPv(); });
  assert.equal(await pending.locator('[data-act=grant-approve]').count(), 1, 'workspace owner can approve directly');
  assert.equal(await pending.locator('[data-act=grant-deny]').count(), 1);
  await page.evaluate(() => { me.role = 'admin'; renderPv(); });
  await page.mouse.click(5, 5);
  await page.evaluate(id => { location.hash = `#/${id}`; }, workspace);
  await page.evaluate(async () => { await refresh(); openWorkspaceSettings(); });
  const used = page.locator('#pv [data-grant=used]');
  assert.equal(await used.getAttribute('open'), null);
  await used.locator('summary').click();
  await page.evaluate(() => renderPv());
  assert.equal(await used.getAttribute('open'), '', 'the grant stays expanded when redrawn');
  assert.match(await used.innerText(), /For month end\.[\s\S]*Opened in 4 runs · 2 runs wrote · last used/);
  assert.equal(await used.locator('[data-act=grant-revoke]').count(), 1);
  assert.doesNotMatch(await used.innerText(), /Approving lets|also |undefined|NaN/);
  await page.mouse.click(5, 5);
});

test("while a run's browser is open it starts folded so it never covers outputs, opens on Watch or unfold, pops over the page while taking control, and Stop browser closes only that browser without interrupting the run", async () => {
  let browsers = ['portal', 'bank'];
  const closed: string[] = [], interrupts: string[] = [], at = '**/api/instances/a5c0ff5e1f00';
  await page.route(at, async r => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...await res.json(), run: browsers.length ? { n: 3, cost: 0.1, browsers, yours: ['bank'] } : { n: 3, cost: 0.1, browsers: [], yours: [] } } });
  });
  await page.route('**/runs/*/*/close', r => (closed.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`), r.fulfill({ body: 'ok' })));
  await page.route('**/runs/*/*/view*', r => r.fulfill({ contentType: 'text/html', body: 'watching' }));
  await page.route(`${at}/interrupt`, r => (interrupts.push(r.request().method()), r.fulfill({ body: 'ok' })));
  await page.evaluate(() => { delete localStorage.player; location.hash = '#/a5c0ff5e1f01'; });
  await page.waitForSelector('#player', { state: 'hidden' });
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  const player = page.locator('#player'), src = () => player.locator('iframe').getAttribute('src');
  // Starts folded by default so Steps/Outputs stay unobstructed; bar shows Watch trigger.
  await player.locator('.plh').waitFor();
  assert.equal(await player.locator('iframe').count(), 0, 'starts folded by default');
  assert.equal(await page.locator('#bar [data-act=watch-open]').isVisible(), true, 'bar offers Watch control while folded');
  await page.click('#bar [data-act=watch-open]');
  await player.locator('iframe').waitFor();
  assert.deepEqual([await src(), await player.locator('.seg button').allInnerTexts()], ['/runs/a5c0ff5e1f00/portal/view?watch', ['portal', 'bank']]);
  assert.equal(await player.locator('[data-act=drive]').count(), 0, "portal's browser is in another person's login");
  await player.locator('[data-site=bank]').click();
  assert.equal(await src(), '/runs/a5c0ff5e1f00/bank/view?watch');
  await player.locator('[data-act=drive]').click();
  assert.deepEqual([await src(), await player.locator('.plh span').textContent(), await player.locator('.plh button').allTextContents(), await player.evaluate(p => [p.className, getComputedStyle(p).position, getComputedStyle(p).borderColor])],
    ['/runs/a5c0ff5e1f00/bank/view?drive', 'on bank, in your control', ['Give back control'], ['player drive', 'fixed', 'rgb(238, 136, 51)']], 'Take control pops it over the page, bordered orange');
  await player.locator('[data-act=drive]').click();
  assert.deepEqual([await src(), await player.getAttribute('class')], ['/runs/a5c0ff5e1f00/bank/view?watch', 'player'], 'and Give back control puts it back in its corner');
  await player.locator('[data-act=player]').click();
  assert.equal(await player.locator('iframe').count(), 0, 'folded');
  await page.reload();
  await player.locator('.plh').waitFor();
  assert.equal(await player.locator('iframe').count(), 0, 'still folded, as this browser remembers');
  await player.locator('[data-act=player]').click();
  await player.locator('iframe').waitFor();
  browsers = [];
  await player.locator('[data-act=stop-browser]').click();
  await player.waitFor({ state: 'hidden' });
  assert.deepEqual(closed, ['POST /runs/a5c0ff5e1f00/portal/close'], 'Stop browser closes only that browser session');
  assert.deepEqual(interrupts, [], 'Stop browser never interrupts the agent run');
  await page.evaluate(() => { delete localStorage.player; });
  for (const url of [at, '**/runs/*/*/close', '**/runs/*/*/view*', `${at}/interrupt`]) await page.unroute(url);
});

test('guarded browser takeover asks first, never attaches to a replacement from a stale dialog, and closes only the exact session', { timeout: 8_000 }, async t => {
  const inst = 'a5c0ff5e1f00', path = `/api/instances/${inst}`, url = `**${path}`;
  let sid = 'guard-one', manual = false;
  const closed: string[] = [], driveViews: string[] = [], closePath = '**/runs/*/*/close*', viewPath = '**/runs/*/*/view*';
  await page.route(url, async r => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...await res.json(), delta: false, run: sid
      ? { n: 3, cost: 0, browsers: ['bank'], yours: ['bank'], browserIds: { bank: sid }, browserGuard: { bank: { mode: 'enforce', manual } } }
      : { n: 3, cost: 0, browsers: [], yours: [] } } });
  });
  await page.route(viewPath, r => {
    const u = new URL(r.request().url());
    if (u.searchParams.has('drive')) driveViews.push(u.search);
    return r.fulfill({ contentType: 'text/html', body: `<body><script>
      addEventListener('message', e => { if (e.source === parent && e.origin === location.origin)
        document.body.dataset.confirmed = JSON.stringify(e.data); });
    </script></body>` });
  });
  await page.route(closePath, r => {
    closed.push(new URL(r.request().url()).search);
    sid = '';
    return r.fulfill({ body: 'ok' });
  });
  t.after(async () => {
    for (const r of [url, viewPath, closePath]) await page.unroute(r);
    await page.evaluate(() => { delete localStorage.player; });
  });
  await page.evaluate(id => { location.hash = `#/${id}`; }, inst);
  await page.reload();
  const player = page.locator('#player'), ask = page.locator('#ask');
  const take = player.getByRole('button', { name: 'Take manual control' });
  await take.click();
  assert.match(await ask.innerText(), /Agent input.*autosaves and other background actions.*Site and login limits/s);
  sid = 'guard-two';
  await page.evaluate(p => refreshCurrent(p), path);
  await ask.getByRole('button', { name: 'Take manual control' }).click();
  await ask.waitFor({ state: 'hidden' });
  assert.deepEqual(driveViews, [], 'confirmation for guard-one must not attach to guard-two');
  assert.equal(await player.getByRole('button', { name: 'Give back and close' }).count(), 0);

  await take.click();
  await ask.getByRole('button', { name: 'Take manual control' }).click();
  const frame = player.locator('iframe');
  await frame.waitFor();
  assert.equal(await frame.getAttribute('src'), `/runs/${inst}/bank/view?drive&sid=guard-two&manual=1`);
  const body = player.frameLocator('iframe').locator('body[data-confirmed]');
  await body.waitFor({ state: 'attached' });
  assert.deepEqual(JSON.parse((await body.getAttribute('data-confirmed'))!), { type: 'rf-manual-control', sid: 'guard-two' });
  assert.match(await player.innerText(), /Manual control.*business checks off/);
  await frame.evaluate(el => { el.dataset.kept = 'yes'; });
  manual = true;
  await page.evaluate(p => refreshCurrent(p), path);
  assert.equal(await frame.getAttribute('data-kept'), 'yes', 'player redraw does not disconnect a manual session');
  await player.getByRole('button', { name: 'Give back and close' }).click();
  await player.waitFor({ state: 'hidden' });
  assert.deepEqual(driveViews, ['?drive&sid=guard-two&manual=1']);
  assert.deepEqual(closed, ['?sid=guard-two']);
  const timeline = await page.evaluate(() => browserAuditRowsHtml({ http: [
    { n: 1, method: 'POST', guard: { result: 'timeout' }, dispatch: 'not_dispatched' },
    { n: 2, method: 'POST', guard: { result: 'manual' }, dispatch: 'unknown' },
  ] }));
  assert.match(timeline, /Guard timed out.*Not sent.*Manual control.*Delivery unknown/s);
});

test('a thread is a tree: a reply hangs under the comment it answers, three levels deep, past which the rest opens on its own, and a long comment folds', async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  await page.waitForSelector('#newcomment');
  const seqs = await page.evaluate(async () => {
    const out: number[] = [];
    for (const text of ['Tree root.', 'Level one.', 'Level two.', 'Level three.', 'Level four.', Array(20).fill('A long line.').join('\n')]) {
      await fetch('/api/instances/a5c0ff5e1f00/comment', { method: 'POST', body: JSON.stringify({ text, quiet: true, ...(out.length && out.length < 5 && { thread: `c${out.at(-1)}` }) }) });
      out.push((await (await fetch('/api/instances/a5c0ff5e1f00')).json()).log.at(-1).seq);
    }
    return out;
  });
  const [root, one, two, three, four, long] = seqs.map(n => `.post[data-seq="${n}"]`);
  await page.waitForSelector(`#conv ${long}`);
  assert.equal(await page.locator(`#conv ${root} > .kids > ${one} > .kids > ${two} > .kids > ${three}`).count(), 1);
  assert.equal(await page.locator(`#conv ${four}`).count(), 0);
  await page.click(`#conv ${three} > a.more:text-is("Continue this thread \u2192 1 more")`);
  await page.waitForSelector(`#conv ${four}`);
  assert.deepEqual(await page.locator('#conv a.up').allInnerTexts(), ['you: Tree root.', 'you: Level one.', 'you: Level two.']);
  await page.click('#conv > a.more:text-is("\u2190 Back to the conversation")');
  await page.waitForSelector(`#conv ${four}`, { state: 'detached' });
  assert.equal(await page.locator(`#conv ${long} > .pb.long`).count(), 1);
  await page.click(`#conv ${long} > a.more:text-is("More")`);
  await page.waitForSelector(`#conv ${long} > .pb:not(.long)`);
  await page.click(`#conv ${one} > .pa [data-act=reply]`);
  await page.fill(`#conv ${one} > .reply textarea`, 'A branch.');
  await page.click(`#conv ${one} > .reply [data-act=reply-post]`);
  await page.locator(`#conv ${one} > .kids > .post`, { hasText: 'A branch.' }).waitFor();
  assert.equal(await page.locator(`#conv ${one} > .reply:not([hidden])`).count(), 0, 'sent, its box closes');
});

test("conversation drafts and picked files stay with their instance, including an open reply at the same seq", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f07', page.url()).href);
    await tab.waitForSelector('#newcomment');
    await tab.fill('#newcomment', 'A draft for the pack');
    await tab.setInputFiles('#newfiles', { name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
    await tab.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    await tab.fill('#conv .post[data-seq="2"] > .reply textarea', 'A reply for the pack');
    await tab.setInputFiles('#conv .post[data-seq="2"] > .reply input[type=file]', { name: 'reply.txt', mimeType: 'text/plain', buffer: Buffer.from('reply') });
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f02'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    assert.equal(await tab.inputValue('#newcomment'), '');
    assert.equal(await tab.locator('#conv .post[data-seq="2"] > .reply').isHidden(), true);
    assert.equal(await tab.locator('#conv').textContent().then(s => s!.includes('The pack is built')), false);
    await tab.fill('#newcomment', 'A draft for October');
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f07'; });
    await tab.waitForSelector('#bar h1 .t:text-is("January")');
    assert.equal(await tab.inputValue('#newcomment'), 'A draft for the pack');
    assert.equal(await tab.inputValue('#conv .post[data-seq="2"] > .reply textarea'), 'A reply for the pack');
    assert.equal(await tab.locator('#conv .post[data-seq="2"] > .reply input[type=file]').evaluate((e: HTMLInputElement) => e.files![0].name), 'reply.txt');
    assert.equal(await tab.locator('#newfiles').evaluate((e: HTMLInputElement) => e.files![0].name), 'draft.txt');
    assert.equal(await tab.locator('#conv .post[data-seq="2"] > .reply').isVisible(), true);
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f02'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    assert.equal(await tab.inputValue('#newcomment'), 'A draft for October');
  } finally { await tab.close(); }
});

test("a link opened signed out lands where it points once signed in, and a session lapsing as a comment is sent keeps the comment and reply being written through signing in again", async () => {
  const context = await browser.newContext(), tab = await context.newPage();
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f07/c3', page.url()).href);
    await tab.click('a.ms');
    await tab.waitForSelector('#bar h1 .t:text-is("January")');
    await tab.waitForSelector('#conv .post.flash[data-seq="3"]');
    await tab.fill('#newcomment', 'A long careful comment');
    await tab.click('#conv .post[data-seq="3"] > .pa [data-act=reply]');
    await tab.fill('#conv .post[data-seq="3"] > .reply[data-mode=reply] textarea', 'A careful reply');
    await context.clearCookies();
    await tab.click('#log [data-act=comment]');
    await tab.click('a.ms');
    await tab.waitForSelector('#bar h1 .t:text-is("January")');
    assert.deepEqual(await Promise.all(['#newcomment', '#conv .post[data-seq="3"] > .reply[data-mode=reply] textarea'].map(s => tab.inputValue(s))), ['A long careful comment', 'A careful reply']);
  } finally { await context.close(); }
});

test("a page whose event stream fails, as behind a proxy while the server restarts, waits for the server rather than reloading, then listens again and catches up", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() }), down = (r: { fulfill: (o: object) => Promise<void> }) => r.fulfill({ status: 502, body: '' });
  try {
    await tab.route('**/api/events*', down);
    await tab.goto(new URL('/#/a5c0ff5e1f07', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("January")');
    await tab.route('**/me', down);
    await tab.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
    await tab.waitForTimeout(7000);
    await tab.unrouteAll();
    await page.evaluate(() => api('/api/instances/a5c0ff5e1f07/comment', { method: 'POST', body: JSON.stringify({ text: 'Said while it was away.', quiet: true }) }));
    await tab.waitForFunction(() => data.log.some((e: { text?: string }) => e.text === 'Said while it was away.'), null, { timeout: 15_000 });
    assert.equal(await tab.evaluate(() => (window as unknown as { kept?: boolean }).kept), true, 'never reloaded');
  } finally { await tab.close(); }
});

test("a comment or reply uploading attachments posts to its original instance after navigation", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    for (const reply of [false, true]) {
      await tab.goto(new URL('/#/a5c0ff5e1f07', page.url()).href);
      await tab.waitForSelector('#bar h1 .t:text-is("January")');
      await tab.waitForSelector('#newcomment');
      const box = reply ? '#conv .post[data-seq="2"] > .reply' : '#conv .compose';
      if (reply) await tab.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
      await tab.fill(`${box} textarea`, `Uploading ${reply ? 'reply' : 'comment'}`);
      await tab.setInputFiles(`${box} input[type=file]`, ['one', 'two'].map(name => ({ name: `${name}.txt`, mimeType: 'text/plain', buffer: Buffer.from(name) })));
      let release!: () => void, started!: () => void;
      const held = new Promise<void>(ok => { release = ok; }), uploading = new Promise<void>(ok => { started = ok; });
      const paths: string[] = [];
      await tab.route('**/attach?*', async r => {
        paths.push(new URL(r.request().url()).pathname);
        if (paths.length === 1) { started(); await held; }
        await r.continue();
      });
      const posted = tab.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/messages'));
      await tab.click(`${box} [data-act=${reply ? 'reply-post' : 'comment'}]`);
      await uploading;
      await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f02'; });
      await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
      await tab.fill('#newcomment', 'Do not clear this draft');
      release();
      const request = await posted;
      assert.equal(request.postDataJSON().instance, 'a5c0ff5e1f07');
      assert.equal(request.postDataJSON().series, undefined);
      assert.deepEqual(paths, ['/api/instances/a5c0ff5e1f07/attach', '/api/instances/a5c0ff5e1f07/attach']);
      assert.equal(request.postDataJSON().thread, reply ? 'c2' : undefined);
      await tab.waitForResponse(r => r.request() === request);
      assert.equal(await tab.inputValue('#newcomment'), 'Do not clear this draft');
      await tab.unroute('**/attach?*');
    }
  } finally { await tab.close(); }
});

test("a picture pasted into a comment, or a reply, goes with it, shown under the box until it's sent, a screenshot named for when it was pasted; pasted text stays text", async () => {
  await page.evaluate(() => { location.hash = '#/a5c0ff5e1f00'; });
  await page.waitForSelector('#newcomment');
  const paste = (at: string, text = '') => page.evaluate(([at, text]) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
    if (text) dt.setData('text/plain', text);
    document.querySelector(at)!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [at, text]);
  const names = (at: string) => page.evaluate(at => [...(document.querySelector(at) as HTMLInputElement).files!].map(f => f.name), at);
  await paste('#newcomment', 'Cells, as text');
  assert.deepEqual(await names('#newfiles'), [], 'text pastes as text');
  await paste('#newcomment');
  assert.match((await names('#newfiles')).join(), /^screenshot \d\d-\d\d-\d\d\.png$/);
  await page.waitForSelector('#newfiles + .thumbs img');
  await page.locator('#log .post:not(.ask) > .pa [data-act=reply]').first().click();
  const reply = '#log .post .reply:not([hidden]) textarea';
  await paste(reply);
  assert.match((await names(`${reply} + input[type=file]`)).join(), /^screenshot /, "a reply's too");
  await page.evaluate(at => { const i = document.querySelector(at) as HTMLInputElement; i.files = new DataTransfer().files; i.dispatchEvent(new Event('change', { bubbles: true })); }, `${reply} + input[type=file]`);
  await page.fill('#newcomment', 'As on screen.');
  await page.click('[data-act=comment]');
  await page.waitForSelector('#log .thread .post .f img[alt^="screenshot "]');
});

test('a task closed as a one-off starts a series later, by its name alone, as its only instance', async () => {
  await page.hover('.row.ws.on');
  await page.click('.row.ws.on [data-act=new-task]');
  await page.waitForSelector('#pv [data-act=start-go]');
  assert.equal(await page.locator('#pv input.tick:checked').count(), 0);
  await page.click('#pv [data-act=start-go]');
  await page.waitForSelector('#bar h1 .t:text-is("Untitled")');
  await page.fill('#newcomment', 'Quarterly stock count');
  await page.click('[data-act=comment]');
  await page.waitForSelector('#bar .state .bad:text("Run 1 failed")');
  await page.click('#bar [data-act=close]');
  await page.click('#ask button:text-is("Close task")');
  await page.click('#bar [data-act=start-series]');
  await page.fill('#ask input', 'Stock counts');
  await page.click('#ask button:text-is("Start series")');
  await page.waitForSelector('.row.ser .l:text-is("Stock counts")');
  assert.deepEqual(await page.evaluate(() => tree.flatMap(w => w.series).filter(s => s.name === 'Stock counts').map(s => [s.single, s.instances.map(i => i.status)])), [[false, ['closed']]], 'no instance starts');
});

test("a closed instance is read with its outcomes: one added on an item's card shows in a strip above it, on the item's tile, in the sidebar and in the audit", async () => {
  await page.evaluate(() => { location.hash = '#/3d70f7ca6f20'; });
  await page.waitForSelector('#bar h1 .t:text-is("2026-08-30")');
  assert.equal(await page.locator('#bar [data-act=rename]').count(), 0, 'closed instances cannot be renamed via UI');
  assert.equal((await page.request.post(new URL('/api/instances/3d70f7ca6f20/rename?as=Nope', page.url()).href)).status(), 409);
  assert.equal((await page.request.post(new URL('/api/instances/a5c0ff5e1f00/correct', page.url()).href, { data: { kind: 'wrong', text: 'Legacy route' } })).status(), 404);
  assert.equal(await page.locator('#corrs').isVisible(), false);
  await page.click('.tile .fn:text-is("AR aging")');
  await page.click('#card [data-act=outcome]');
  assert.equal(await page.locator('#ask input[type=radio]').count(), 0, 'outcomes are kind-free free text');
  await page.fill('#cref', 'C12');
  await page.selectOption('#csee', { index: 1 });
  const see = await page.$eval('#csee', s => (s as HTMLSelectElement).selectedOptions[0].textContent);
  await page.fill('#ctext', 'The rate was 5%, not 4%.');
  await page.click('#ask button:text-is("Record outcome")');
  await page.waitForSelector('#corrs:not([hidden])');
  assert.deepEqual(await page.locator('#corrs').innerText().then(t => t.split('\n').slice(0, 2)), ['Outcomes (1)', `AR aging at C12: The rate was 5%, not 4%. · see ${see}`]);
  assert.match(await page.locator('.tile:has(.fn:text-is("AR aging")) .ext').innerText(), /Outcome/);
  assert.equal(await page.textContent('.row.inst.on .corr'), 'outcome');
  await page.click('#log .seg [data-act=audit]');
  await page.locator('#audit .e', { hasText: 'recorded an outcome on AR aging at C12' }).waitFor();
  await page.click('#log .seg [data-act=audit]');
  assert.equal(await page.locator('#conv [data-act=outcome]').count(), 1, 'the instance itself takes one from the conversation');
  // An outcome recorded by someone other than the series owner surfaces in Waiting on you.
  const ws = '1b3031035ff6', before = await page.evaluate(id => tree.find(w => w.id === id), ws);
  const putWs = (body: object) => page.evaluate(([id, b]) => fetch(`/api/workspaces/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.status), [ws, body] as const);
  const bob = await browser.newPage();
  try {
    assert.equal(await putWs({ owners: [...new Set([...before.owners, 'bob@demo.test'])], members: before.members.filter((m: string) => m !== 'bob@demo.test') }), 200);
    entra.who.as = 'bob@demo.test';
    await bob.goto(new URL('/auth/login', page.url()).href);
    await bob.waitForSelector('#tree .row.ws');
    assert.equal((await bob.request.post(new URL('/api/instances/a5c0ff5e1f01/outcome', page.url()).href, { data: { text: 'The ledger total was off.' } })).status(), 200);
  } finally {
    entra.who.as = 'admin@demo.test';
    await bob.close();
    assert.equal(await putWs({ owners: before.owners, members: before.members }), 200);
  }
  await page.evaluate(() => refresh());
  await page.click('[data-act=waiting]');
  await page.locator('.wt', { hasText: '2026-11: 1 outcome recorded' }).waitFor();
});

test("a sheet shows as its workbook does: number formats, bold, colours, column widths and merged cells, without its hidden rows and columns", async () => {
  await page.evaluate(() => location.hash === '#/a5c0ff5e1f00' || new Promise(ok => { addEventListener('hashchange', ok, { once: true }); location.hash = '#/a5c0ff5e1f00'; }));
  await page.waitForSelector('#log.open');
  await page.route('**/preview/**', r => r.fulfill({ json: new URL(r.request().url()).searchParams.get('sheet') === '1' ? { name: 'Notes', truncated: false, rows: [['later']] } : { sheets: [{
    name: 'Summary', at: 0, truncated: false, rows: [['Month', 'Total', 'Hidden', 'Delta'], ['Aug', 1234.5, 1, -1500.5], ['Sep', 2, 3, 4], ['merged']],
    look: { '0,0': { b: true }, '0,1': { bg: '#FFFF00', fg: '#C00000' }, '1,1': { t: '1,234.50' }, '1,3': { t: '(1,500.50)' } }, merged: [[3, 0, 3, 3]], widths: { 0: 20 }, hidden: { rows: [2], cols: [2] },
  }, { name: 'Notes', at: 1, state: 'hidden' }] } }));
  await page.evaluate(() => preview('working/formats.xlsx'));
  const table = page.locator('#pv table.sh');
  await table.waitFor();
  assert.deepEqual(await table.locator('tr').evaluateAll(trs => trs.map(tr => [...tr.children].map(td => td.textContent))),
    [['', 'A', 'B', 'D'], ['1', 'Month', 'Total', 'Delta'], ['2', 'Aug', '1,234.50', '(1,500.50)'], ['4', 'merged']]);
  assert.equal(await table.locator('td[colspan="3"]').textContent(), 'merged', 'across the columns that show');
  assert.deepEqual(await table.evaluate(t => [
    getComputedStyle(t.querySelector('[data-ref="Summary!A1"]')!).fontWeight, getComputedStyle(t.querySelector('[data-ref="Summary!B1"]')!).backgroundColor,
    getComputedStyle(t.querySelector('[data-ref="Summary!B1"]')!).color, (t.querySelector('col:nth-child(2)') as HTMLElement).style.width]), ['600', 'rgb(255, 255, 0)', 'rgb(192, 0, 0)', '145px']);
  await page.click('#pv .tabs .btn.dim:text-is("Notes")');
  await page.locator('#pv table.sh td', { hasText: 'later' }).waitFor();
  await page.unroute('**/preview/**');
  await page.keyboard.press('Escape');
});

test("a workbook's full-sheet merge is clipped to the preview's rows and columns", async () => {
  const book = execFileSync('python3', ['-c', `
import io, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == 'xl/workbook.xml':
            data = data.replace(b'activeTab="2"', b'activeTab="0"')
        if name == 'xl/worksheets/sheet1.xml':
            data = data.replace(b'ref="A5:C5"', b'ref="A1:XFD1048576"')
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())
`], { input: readFileSync(join(app, 'test', 'formats.xlsx')) });
  writeFileSync(join(root, 'series', 'a5c0ff5e1fee', 'content', '2026-12', 'working', 'merged.xlsx'), book);
  const response = await page.request.get(new URL('/preview/a5c0ff5e1f00/working/merged.xlsx', page.url()).href);
  assert.equal(response.status(), 200);
  const sheet = (await response.json()).sheets[0];
  assert.deepEqual(sheet.merged, [[0, 0, sheet.rows.length - 1, Math.max(...sheet.rows.map((r: unknown[]) => r.length)) - 1]]);
});

test("the page expands a merge only over the cells the preview shows", async () => {
  const html = await page.evaluate(() => {
    const add = Set.prototype.add;
    let cells = 0;
    Set.prototype.add = function (value) {
      if (typeof value === 'string' && /^\d+,\d+$/.test(value) && ++cells > 6) throw new Error('merge expanded outside the preview');
      return add.call(this, value);
    };
    try {
      return sheetTable({}, { name: 'Sheet', rows: [['merged', null, null], [null, null, null]], merged: [[0, 0, 1048575, 16383]] }, true);
    } finally { Set.prototype.add = add; }
  });
  assert.match(html, /rowspan="2" colspan="3"/);
  assert.equal((html.match(/data-act="cell"/g) ?? []).length, 1);
});

test('an email previews in a frame that runs and loads nothing, and its attachments open in its place', async () => {
  await page.route('**/preview/**', r => r.fulfill({ json: new URL(r.request().url()).searchParams.get('attachment') === '1'
    ? { sheets: [{ name: 'Book', rows: [['in the attachment']], truncated: false }] }
    : { email: { headers: { Subject: 'Aging' }, html: '<p>Hello</p>', text: 'Hello', attachments: [{ name: 'book.xlsx', k: 1 }] } } }));
  await page.evaluate(() => preview('working/mail.eml'));
  const frame = page.locator('#pv iframe.mail');
  assert.deepEqual(await frame.evaluate(f => [f.getAttribute('sandbox'), f.getAttribute('srcdoc')!.includes("default-src 'none'")]), ['allow-popups allow-popups-to-escape-sandbox', true]);
  assert.equal(await page.frameLocator('#pv iframe.mail').locator('p').textContent(), 'Hello');
  await page.click('#pv [data-act=attachment]');
  await page.locator('#pv table.sh td', { hasText: 'in the attachment' }).waitFor();
  await page.click('#pv [data-act=attachment-back]');
  await frame.waitFor();
  await page.unroute('**/preview/**');
  await page.keyboard.press('Escape');
});

test("a PDF previews as its pages, each fetched as it comes into view", async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', asked: string[] = [];
  await page.route('**/preview/**', r => {
    const at = new URL(r.request().url()).searchParams.get('page');
    if (at) asked.push(at);
    return r.fulfill({ json: at ? { image: png } : { pdf: { pages: 3, shown: { 1: png } } } });
  });
  await page.evaluate(() => preview('working/pack.pdf'));
  await page.waitForSelector('#pv .pages img[data-page="2"][src]');
  assert.equal(await page.locator('#pv .pages img').count(), 3);
  assert.ok(!asked.includes('1'), 'the first came with the preview');
  await page.unroute('**/preview/**');
  await page.keyboard.press('Escape');
});

test('a Word document previews as its headings, paragraphs, lists and tables, and as LibreOffice lays it out on asking', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await page.route('**/preview/**', r => r.fulfill({ json: new URL(r.request().url()).searchParams.get('layout')
    ? { pdf: { pages: 1, shown: { 1: png } } } : { doc: [{ h: 1, text: 'Aging pack' }, { li: 'Over 90 days', level: 0 }, { table: [['Bucket', 'Amount']] }] } }));
  await page.evaluate(() => preview('working/pack.docx'));
  await page.waitForSelector('#pv .doc h1');
  assert.deepEqual(await page.locator('#pv .doc').evaluate(d => [...d.children].map(c => c.tagName + ' ' + c.textContent)), ['H1 Aging pack', 'P Over 90 days', 'TABLE BucketAmount']);
  await page.click('#pv [data-act=layout]');
  await page.waitForSelector('#pv .pages img[data-page="1"][src]');
  await page.unroute('**/preview/**');
  await page.keyboard.press('Escape');
});

test("an item's card shows its file's preview on a desktop, to scroll in place or open in full, with Download and Comment under it and no Upload", async () => {
  await page.evaluate(() => location.hash === '#/c0f4e4f28232' || new Promise(ok => { addEventListener('hashchange', ok, { once: true }); location.hash = '#/c0f4e4f28232'; }));
  await page.waitForSelector('#bar h1 .t:text-is("2026-08-23")');
  await page.click('.tile .fn:text-is("AR aging")');
  await page.waitForSelector('#card.wide .cpv table.sh td');
  assert.equal(await page.locator('#card .cpv table.sh tr').nth(1).locator('td').nth(1).textContent(), 'Customer');
  const acts = await page.locator('#card .acts .btn').allTextContents();
  assert.ok(acts.includes('Download') && !acts.includes('Preview') && !acts.includes('Upload…'), acts.join());
  await page.click('#card .acts [data-act=preview]');
  await page.waitForSelector('#pv table.sh td');
  await page.keyboard.press('Escape');
  await page.click('#card [data-act=uncard]');
});

for (const act of ['comment-on', 'thread', 'comment-cell']) test(`${act} from a card or Preview switches Audit to the conversation and focuses a visible box`, async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f02', page.url()).href);
    await tab.waitForSelector('#newcomment');
    await tab.evaluate(async () => {
      await api(`${instPath()}/comment`, { method: 'POST', body: JSON.stringify({ text: 'Check the tie-out.', item: 'tie', quiet: true }) });
      await refresh();
    });
    await tab.click('#log .seg [data-act=audit]');
    await tab.waitForSelector('#audit:not([hidden])');
    await tab.click('#steps .tile[data-item=tie]');
    await tab.waitForSelector('#card .cpv table.sh');
    if (act === 'comment-cell') {
      await tab.click('#card .acts [data-act=preview]');
      await tab.click('#pv table.sh [data-act=cell]');
      await tab.click('#pvn [data-act=comment-cell]');
    } else await tab.click(`#card [data-act=${act}] >> nth=0`);
    assert.equal(await tab.locator('#conv').isVisible(), true);
    assert.equal(await tab.locator('#audit').isVisible(), false);
    assert.equal(await tab.textContent('#log .seg .sel'), 'Conversation');
    assert.equal(await tab.evaluate(() => document.activeElement?.matches('#conv textarea') && (document.activeElement as HTMLElement).checkVisibility()), true);
  } finally { await tab.close(); }
});

test("an instance is its Inputs, Steps and Outputs, left to right, each heading whole over its tiles; hovering an item uses normal hover without shading lineage while its card names what it's made from; the list view, kept in this browser, shows each slice as a list, one over the other, sorting by a column", async () => {
  await page.evaluate(() => location.hash === '#/3d70f7ca6f20' || new Promise(ok => { addEventListener('hashchange', ok, { once: true }); location.hash = '#/3d70f7ca6f20'; }));
  await page.waitForSelector('#steps .tile .fn:text-is("Eligible AR")');
  await page.setViewportSize({ width: 1280, height: 300 });
  assert.deepEqual(await page.evaluate(() => ['#ins', '#steps', '#outs'].map(p => document.querySelector(p)!.getBoundingClientRect().left).every((x, k, xs) => !k || x > xs[k - 1])), true);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#panes .ph')].map(h => h.scrollHeight <= h.clientHeight)), [true, true, true], 'a slice that scrolls keeps its heading whole');
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.deepEqual(await page.locator('#ins .tile .fn').allTextContents(), ['Inventory at cost', 'AR aging']);
  assert.deepEqual(await page.locator('#outs .tile .fn').allTextContents(), ['Borrowing base']);
  await page.hover('#outs .tile[data-item=borrowing-base]');
  assert.equal(await page.locator('#panes .made').count(), 0, 'normal hover does not shade lineage tiles');
  assert.equal(await page.locator('#panes .far').count(), 0, 'normal hover does not shade far lineage tiles');
  await page.click('#view [data-id=list]');
  assert.equal(await page.evaluate(() => localStorage.view), 'list');
  assert.deepEqual(await page.locator('#ins .lst th').allTextContents(), ['Name', 'Source', 'Updated', 'Changed', 'Threads']);
  assert.deepEqual(await page.locator('#outs .lst th').allTextContents(), ['Name', 'Destination', 'Updated', 'Headline', 'Changed', 'Threads'], "a headline is an output's");
  assert.equal(await page.locator('#ins .lrow td:nth-child(3)').evaluateAll(cs => cs.some(c => /\bAgent\b|Alice/.test(c.textContent ?? ''))), false, 'List Updated column shows only timestamps, not uploader/Agent');
  assert.ok(await page.locator('#ins .lrow.person').count() >= 1, 'List preserves subtle .person row class');
  assert.deepEqual(await page.locator('#outs .lrow td:nth-child(5)').allTextContents(), ['changed'], 'since 2026-08-23, by content');
  assert.deepEqual(await page.locator('#steps .lrow').evaluateAll(rs => rs.map(r => [r.querySelector('.fn')!.textContent, r.children[1].textContent])), [['Eligible AR', 'AR aging']], 'a step by what it is made from');
  await page.click('#ins .lst th:text-is("Updated")');
  await page.click('#ins .lst th:text-is("Updated")');
  assert.equal(await page.locator('#ins .lst th:text-is("Updated")').getAttribute('aria-sort'), 'descending');
  assert.deepEqual(await page.evaluate(() => ['#outs', '#ins', '#steps'].map(p => document.querySelector(p)!.getBoundingClientRect().top).every((y, k, ys) => !k || y > ys[k - 1])), true, 'one over the other, Outputs first');
  await page.click('#ins .lst th:text-is("Name")');
  await page.click('#ins .lst th:text-is("Name")');
  assert.deepEqual(await page.locator('#ins .lrow .fn').allTextContents(), ['Inventory at cost', 'AR aging'], 'a second click reverses it');
  await page.click('#outs .lrow[data-item=borrowing-base]');
  assert.match(await page.locator('#card .cp').first().textContent() ?? '', /Agent made it/);
  await page.click('#card [data-act=preview]');
  await page.waitForSelector('#pv[open] .pv-prov');
  assert.match(await page.locator('#pv .pv-prov').textContent() ?? '', /Made by Agent/);
  await page.click('#pv [data-act=unpv]');
  await page.click('#card a:text-is("Eligible AR")');
  await page.waitForSelector('#card .cp:text("Made from AR aging")');
  await page.click('#card [data-act=uncard]');
  await page.click('#view [data-id=tiles]');
  await page.waitForSelector('#ins .tile');
  assert.equal(await page.locator('#panes .tile .meta').evaluateAll(ms => ms.some(m => /\bAgent\b|Alice/.test(m.textContent ?? ''))), false, 'Tile footers omit Agent and uploader name');
  assert.ok(await page.locator('#ins .tile.person').count() >= 1, 'Tiles preserve subtle .person class');
  await page.click('#ins .tile.person >> nth=0');
  assert.match(await page.locator('#card .cp').first().textContent() ?? '', /uploaded it/);
  await page.click('#card [data-act=preview]');
  await page.waitForSelector('#pv[open] .pv-prov');
  assert.match(await page.locator('#pv .pv-prov').textContent() ?? '', /Uploaded by /);
  await page.click('#pv [data-act=unpv]');
  await page.click('#card [data-act=uncard]');
});

test("a line of an item's markdown someone doesn't accept is a comment at it, by its opening words, marked where it stands", async () => {
  await page.evaluate(() => location.hash === '#/a5c0ff5e1f02' || new Promise(ok => { addEventListener('hashchange', ok, { once: true }); location.hash = '#/a5c0ff5e1f02'; }));
  await page.click('#steps .tile[data-item=notes]');
  await page.waitForSelector('#card .say .pt');
  assert.deepEqual(await page.locator('#card .say .pt').allTextContents(), ['2 checks pass', '\u2022 The ledger ties to the pack.', '\u2022 Judgment: the October accrual is carried at the September rate, as agreed with the controller.']);
  await page.click('#card .say .pt:has-text("Judgment")');
  await page.click('#pv .say .pt:has-text("Judgment")');
  await page.click('#pvn [data-act=comment-cell]');
  assert.equal(await page.textContent('.compose h3'), 'Comment on Notes at Judgment: the October accrual is carried at the September\u2026');
  await page.fill('#newcomment', 'Use the October rate.');
  await page.click('[data-act=comment]');
  await page.waitForSelector('#card .say .pt.noted:has-text("Judgment")');
  assert.equal(await page.locator('#card .say .pt.noted').count(), 1, 'the point it names, and no other');
  await page.click('#card [data-act=uncard]');
});

test("a series' + makes an instance that waits for its first upload or comment, which starts its run", async () => {
  const row = '.row.ser:has(.l:text-is("Year-end pack"))';
  await page.hover(row);
  await page.click(`${row} [data-act=new-instance]`);
  await page.fill('#ask input', '2027-01');
  assert.equal(await page.locator('#ask input.tick').count(), 0);
  const made = page.waitForResponse(r => r.url().endsWith('/api/series/a5c0ff5e1fee') && r.request().method() === 'POST');
  await page.click('#ask button[value=ok]');
  const response = await made;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { label: '2027-01', quiet: true });
  await page.waitForSelector('#bar h1 .t:text-is("2027-01")');
  await new Promise(r => setTimeout(r, 2000));
  assert.deepEqual(await page.evaluate(() => data.log.map(e => e.op)), ['create'], 'no wake, and no run');
  assert.match(await page.textContent('#bar .state') ?? '', /^No run yet/);
  await page.fill('#newcomment', 'Roll it forward.');
  await page.click('[data-act=comment]');
  await page.waitForSelector('#bar .state .bad:text("Run 1 failed")');
});

test("the site's bare address opens the sidebar's first workspace, not the first by name, which is no one's, and then names what it shows", async () => {
  const { id } = await page.evaluate(() => fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Apple' }) }).then(r => r.json()));
  await page.evaluate(id => fetch(`/api/workspaces/${id}`, { method: 'PUT', body: JSON.stringify({ owners: [] }) }), id);
  await page.evaluate(() => history.replaceState(null, '', '/'));
  await page.reload();
  await page.waitForSelector('.row.ws.on');
  assert.equal(await page.textContent('.row.ws.on .l'), 'larkfield');
  assert.equal(await page.evaluate(() => location.hash), await page.getAttribute('a.row.inst.on', 'href'));
});

test('only managers see Delete in an archive, its confirmation warns what stays, and a deleted instance has no change controls', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const origin = new URL(page.url()).origin;
  const { id, sid } = await page.evaluate(async () => {
    const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
    const { id: ws } = await post('/api/workspaces', { name: 'Deleted page', members: ['watcher@demo.test'] });
    await fetch(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ owners: ['admin@demo.test'], members: ['watcher@demo.test'] }) });
    const { id: sid } = await post('/api/series', { workspace: ws, name: 'Records' });
    const { id } = await post(`/api/series/${sid}`, { label: 'Private', quiet: true });
    await fetch(`/api/series/${sid}`, { method: 'PUT', body: JSON.stringify({ archived: true }) });
    return { id, sid };
  });
  entra.who.as = 'watcher@demo.test';
  const watcher = await browser.newPage();
  await watcher.goto(`${origin}/auth/login`);
  await watcher.goto(`${origin}/#/${id}`);
  await watcher.waitForSelector('#bar .state:text-is("Archived · read-only")');
  assert.equal(await watcher.locator('[data-act=delete]').count(), 0);
  await watcher.close();
  entra.who.as = 'admin@demo.test';
  await page.goto(`${origin}/#/${id}`);
  await page.waitForSelector('#bar .state:text-is("Archived · read-only")');
  await page.click('#bar [data-act=delete]');
  assert.match(await page.textContent('#ask') ?? '', /can.t be brought back/);
  assert.match(await page.textContent('#ask') ?? '', /Copies outside the server stay/);
  await page.getByLabel('Series name', { exact: true }).fill('Records');
  await page.getByLabel('Instance name', { exact: true }).fill('Private');
  await page.click('#ask button[value=ok]');
  await page.waitForSelector('#bar .state:text("Deleted by")');
  assert.equal(await page.locator('#bar [data-act=delete], #bar [data-act=rename], #bar [data-act=series-owner], #bar [data-act=start-series]').count(), 0);
  assert.match(await page.textContent('#ins') ?? '', /Nothing is left of it here/);
  if (!await page.locator(`a.row.inst.deleted[href="#/${id}"]`).count()) await page.click(`[data-act=toggle-closed][data-id="${sid}"]`);
  assert.equal(await page.locator(`a.row.inst.deleted[href="#/${id}"] .nm`).evaluate(el => getComputedStyle(el).textDecorationLine), 'line-through');
});

for (const [series, instance, single] of [
  ['SP', '33', false],
  ['SP & "Q" <2026> – (final)!', '33 & "Q" <Final> – done!', false],
  ['One-off & "Q" <final>!', 'One-off & "Q" <final>!', true],
] as const) test(`mindful Delete requires exact series and instance names: ${series}`, async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const posts: string[] = [];
  try {
    const target = await page.evaluate(async ({ series, instance, single }) => {
      const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
      const { id: wid } = await post('/api/workspaces', { name: `MW WORKSPACE ${series}` });
      const made = await post('/api/series', { workspace: wid, name: series, single });
      const id = single ? made.instance : (await post(`/api/series/${made.id}`, { label: instance, quiet: true })).id;
      if (single) await api(`/api/instances/${id}/rename?as=${encodeURIComponent(instance)}`, { method: 'POST' });
      return { wid, sid: made.id, id };
    }, { series, instance, single });
    await tab.route('**/api/instances/*/delete', async route => {
      posts.push(new URL(route.request().url()).pathname);
      assert.equal(route.request().method(), 'POST');
      await route.fulfill({ status: 200, body: 'ok' });
    });
    await tab.goto(new URL(`/#/${target.id}`, page.url()).href);
    await tab.click('#bar [data-act=delete]');
    const seriesInput = tab.getByLabel('Series name', { exact: true }), instanceInput = tab.getByLabel('Instance name', { exact: true });
    const button = tab.locator('#ask button[value=ok]');
    assert.deepEqual([await seriesInput.inputValue(), await instanceInput.inputValue()], ['', '']);
    const text = await tab.innerText('#ask');
    for (const expected of [`Workspace: MW WORKSPACE ${series} (${target.wid})`, `Series: ${series} (${target.sid})`, `INSTANCE: ${instance} (${target.id})`]) assert.ok(text.includes(expected), expected);
    assert.ok(await button.isDisabled());
    for (const [s, i] of [
      ['', ''], [series, ''], ['', instance], ['wrong', instance], [series, 'wrong'],
      [series.toLowerCase(), instance], [series, instance + ' '], [' ' + series, instance],
      ...(instance !== instance.toLowerCase() ? [[series, instance.toLowerCase()]] : []),
    ]) {
      await seriesInput.fill(s);
      await instanceInput.fill(i);
      assert.ok(await button.isDisabled(), JSON.stringify([s, i]));
      await instanceInput.press('Enter');
      await tab.evaluate(() => {
        const form = document.querySelector('#ask form') as HTMLFormElement, button = form.querySelector('[value=ok]') as HTMLButtonElement;
        form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: button }));
      });
      await tab.waitForSelector('#ask .err:text-is("Type both names exactly for the instance shown.")');
      assert.equal(posts.length, 0);
    }
    await tab.evaluate(() => {
      const button = document.querySelector('#ask [value=ok]') as HTMLButtonElement;
      button.disabled = false;
      button.click();
    });
    assert.equal(posts.length, 0, 'forcing the button enabled cannot bypass the submit check');
    for (const cancel of ['Cancel', 'Escape']) {
      await seriesInput.fill(series);
      await instanceInput.fill(instance);
      assert.ok(await button.isEnabled());
      if (cancel === 'Cancel') await tab.getByRole('button', { name: 'Cancel', exact: true }).click();
      else await tab.keyboard.press('Escape');
      await tab.waitForSelector('#ask', { state: 'hidden' });
      assert.deepEqual([await seriesInput.inputValue(), await instanceInput.inputValue()], ['', '']);
      await tab.click('#bar [data-act=delete]');
      assert.deepEqual([await seriesInput.inputValue(), await instanceInput.inputValue()], ['', '']);
      assert.ok(await button.isDisabled());
    }
    await seriesInput.fill(series);
    await instanceInput.fill(instance);
    assert.ok(await button.isEnabled());
    await instanceInput.press('Enter');
    await tab.waitForSelector('#ask', { state: 'hidden' });
    assert.deepEqual(posts, [`/api/instances/${target.id}/delete`]);
    assert.notEqual((await (await tab.request.get(new URL(`/api/instances/${target.id}`, tab.url()).href)).json()).doc.status, 'deleted', 'the delete request was mocked');
  } finally { await tab.close(); }
});

test('mindful Delete clears on context changes and cannot follow navigation, even before hashchange runs', async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const posts: string[] = [];
  try {
    await tab.route('**/api/instances/*/delete', async route => {
      posts.push(route.request().url());
      await route.fulfill({ status: 200, body: 'ok' });
    });
    await tab.goto(new URL('/#/a5c0ff5e1f00', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    for (const [part, field] of [['w', 'id'], ['w', 'name'], ['s', 'id'], ['s', 'name'], ['i', 'id'], ['i', 'label']]) {
      await tab.click('#bar [data-act=delete]');
      const names = await tab.evaluate(() => [cur.s.name, cur.i.label]);
      await tab.getByLabel('Series name', { exact: true }).fill(names[0]);
      await tab.getByLabel('Instance name', { exact: true }).fill(names[1]);
      await tab.evaluate(() => refresh());
      assert.ok(await tab.locator('#ask button[value=ok]').isEnabled(), 'an unchanged refresh keeps confirmations');
      await tab.evaluate(([part, field]) => {
        const before = cur, next = structuredClone(cur), form = document.querySelector('#ask form') as HTMLFormElement;
        next[part][field] += '-changed';
        land(next, shown, data, null);
        form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: form.querySelector('[value=ok]') }));
        land(before, shown, data, null);
      }, [part, field]);
      await tab.waitForSelector('#ask', { state: 'hidden' });
      assert.deepEqual(await tab.locator('#ask input').evaluateAll(inputs => inputs.map(i => (i as HTMLInputElement).value)), ['', '']);
      assert.ok(await tab.locator('#ask button[value=ok]').isDisabled());
      assert.equal(posts.length, 0);
    }
    await tab.click('#bar [data-act=delete]');
    const names = await tab.evaluate(() => [cur.s.name, cur.i.label]);
    await tab.getByLabel('Series name', { exact: true }).fill(names[0]);
    await tab.getByLabel('Instance name', { exact: true }).fill(names[1]);
    await tab.evaluate(() => {
      const form = document.querySelector('#ask form') as HTMLFormElement;
      location.hash = '#/a5c0ff5e1f02';
      form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: form.querySelector('[value=ok]') }));
    });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    await tab.waitForSelector('#ask', { state: 'hidden' });
    await tab.click('#bar [data-act=delete]');
    assert.deepEqual(await tab.locator('#ask input').evaluateAll(inputs => inputs.map(i => (i as HTMLInputElement).value)), ['', '']);
    assert.ok(await tab.locator('#ask button[value=ok]').isDisabled());
    assert.equal(posts.length, 0);
    await tab.keyboard.press('Escape');
  } finally { await tab.close(); }
});

test('a service connects path by path under Show, with no sign-in, and offers only the connected paths for explicit series selection', async () => {
  assert.equal(await page.evaluate(() => api('/connections/drop', { method: 'PUT', body: JSON.stringify({ type: 'service', url: 'http://127.0.0.1:9000', paths: 'AP/=Payables,GL/2026/', key: 'deployment-secret' }) }).then(() => 200)), 200);
  await page.evaluate(() => openLogins());
  await page.waitForSelector('#pv [data-act=logins-show][data-id=drop]');
  const svcLine = page.locator('#pv .lline', { hasText: 'Service drop' });
  assert.equal(await svcLine.locator('[data-act=service-connect]').count(), 0, 'no Connect on the service row itself');
  assert.doesNotMatch(await svcLine.innerText(), /\.rf\.internal/, 'collapsed service row softens internal mesh hostname');
  assert.match(await svcLine.innerText(), /Deployment service · 2 paths/);
  assert.match((await svcLine.locator('.sub').getAttribute('title')) ?? '', /https:\/\/drop\.rf\.internal\//);
  await page.click('#pv [data-act=logins-show][data-id=drop]');
  await page.waitForSelector('#pv [data-act=service-connect][data-offer="drop:AP/"]');
  assert.deepEqual((await page.locator('#pv .lsub[data-offer]').allTextContents()).map(t => t.replace(/\s+/g, ' ').trim()), ['Payables AP/Connect', 'GL/2026/Connect']);
  assert.match(await page.locator('#pv .lsub.svc-meta').innerText(), /Internal endpoint:\s*https:\/\/drop\.rf\.internal\//);
  await page.click('#pv [data-act=service-connect][data-offer="drop:AP/"]');
  await page.waitForSelector('#pv [data-act=unoffer][data-login=drop][data-id="drop:AP/"]');
  assert.equal(await page.locator('#pv [data-act=service-connect][data-offer="drop:GL/2026/"]').count(), 1, 'the other path waits for its own Connect');
  await page.mouse.click(5, 5);
  await page.evaluate(() => openStart('New task: series credentials', 'Start', () => {}, '', ['drop:AP/']));
  await page.waitForSelector('#pv input.tick[value="drop:AP/"]');
  assert.deepEqual(await page.locator('#pv .tkind', { hasText: 'Services' }).locator('input.tick').evaluateAll(ts => ts.map(t => [(t as HTMLInputElement).value, (t as HTMLInputElement).checked])), [['drop:AP/', true]]);
  assert.match(await page.locator('#pv .tkind', { hasText: 'Services' }).innerText(), /drop · Payables/);
  await page.mouse.click(5, 5);
  // A path that needs approval is selected only once a grant in the workspace is approved.
  assert.equal(await page.evaluate(() => api('/connections/drop', { method: 'PUT', body: JSON.stringify({ type: 'service', url: 'http://127.0.0.1:9000', paths: 'AP/=Payables,GL/2026/', approval: true }) }).then(() => 200)), 200);
  await page.evaluate(() => openStart('New task: series credentials', 'Start', () => {}, '', []));
  await page.waitForSelector('#pv input.tick[value="drop:AP/"]');
  assert.equal(await page.locator('#pv input.tick[value="drop:AP/"]').isDisabled(), true);
  assert.match(await page.locator('#pv .tickrow', { hasText: 'Payables' }).innerText(), /grant required/);
  await page.mouse.click(5, 5);
  await page.evaluate(() => openLogins());
  await page.click('#pv [data-act=logins-show][data-id=drop]');
  await page.waitForSelector('#pv [data-act=grant-ask][data-id="drop:AP/"]');
  assert.equal(await page.locator('#pv [data-act=grant-ask][data-id="drop:GL/2026/"]').count(), 0, 'only a connected path is asked for');
  await page.mouse.click(5, 5);
  // Friendly label & description show cleanly when configured on a deployment service.
  assert.equal(await page.evaluate(() => api('/connections/drop', { method: 'PUT', body: JSON.stringify({ type: 'service', url: 'http://127.0.0.1:9000', paths: 'AP/,GL/2026/', label: 'Document Store', description: 'Shared AP and GL drop folders' }) }).then(() => 200)), 200);
  await page.evaluate(() => openLogins());
  const labeledLine = page.locator('#pv .lline', { hasText: 'Document Store' });
  await labeledLine.waitFor();
  assert.match(await labeledLine.innerText(), /Shared AP and GL drop folders · 2 paths/);
  assert.doesNotMatch(await labeledLine.innerText(), /\.rf\.internal/);
  await page.click('#pv [data-act=logins-show][data-id=drop]');
  await page.click('#pv [data-act=signout-login][data-id=drop]');
  await page.waitForSelector('#pv [data-act=service-connect][data-offer="drop:AP/"]');
  await page.mouse.click(5, 5);
  await page.evaluate(() => api('/connections/drop', { method: 'DELETE' }));
});

test("website permissions are asked only in Logins, linked from series ticks without losing a comment or whole-series credential draft", async t => {
  const rf = join(root, '.rf'), mine = join(rf, 'people', createHash('sha256').update('admin@demo.test').digest('hex').slice(0, 16)), since = new Date().toISOString();
  const login = (name: string, expired = false) => ({ id: `web:${name}`, kind: 'website', name, since, offers: [{ id: `web:${name}`, name }], ...(expired && { expired }) });
  mkdirSync(mine, { recursive: true });
  writeCatalogFile(root, { ledger: { url: 'https://ledger.test/', hosts: [] }, bank: { url: 'https://bank.test/', hosts: [] }, erp: { url: 'https://erp.test/', hosts: [] } });
  writeFileSync(join(mine, 'logins.json'), JSON.stringify([login('ledger'), login('bank'), login('erp', true)]));
  t.after(async () => {
    for (const f of [join(mine, 'logins.json'), join(rf, 'websites.json'), join(rf, 'grants.json')]) rmSync(f, { force: true });
    await page.keyboard.press('Escape');
    await page.evaluate(() => refresh());
  });
  const { id } = await page.evaluate(() => api('/api/series/a5c0ff5e1fef', { method: 'POST', body: JSON.stringify({ label: '2027-02', quiet: true }) }));
  await page.evaluate(async id => { location.hash = `#/${id}`; await refresh(); }, id);
  await page.waitForSelector('#bar h1 .t:text-is("2027-02")');
  if (!await page.locator('#log.open').count()) await page.click('#bar [data-act=panel]');
  const row = (where: string, name: string) => page.locator(`${where} .tickrow:has(input.tick[value="web:${name}"])`);
  await page.fill('#newcomment', 'Pull the ledger.');
  await page.click('#bar [data-act=ticks]');
  await page.waitForSelector('#pv [data-act=series-credentials]');
  assert.equal(await row('#pv', 'ledger').locator('input').isDisabled(), true);
  assert.equal(await row('#pv', 'ledger').locator('input').isChecked(), false);
  assert.match(await row('#pv', 'ledger').innerText(), /grant required/);
  assert.equal(await page.locator('#pv [data-act=grant-ask], #pv input[placeholder*="use it for"]').count(), 0);
  await row('#pv', 'ledger').locator('[data-act=info]').click();
  await row('#pv', 'ledger').locator('[data-act=website-setup]').click();
  await page.waitForSelector('#pv details[data-shown="web:ledger"][open]');
  assert.equal(new URL(page.url()).hash, `#/${id}`, 'the link opens setup without navigating away');
  const ask = page.locator('#pv .row2:has([data-act=grant-ask][data-id=ledger])');
  assert.equal(await ask.locator('select').inputValue(), '1b3031035ff6');
  assert.equal(existsSync(join(rf, 'grants.json')), false, 'opening setup never requests permission');
  await ask.locator('input').fill('Month-end ledger pulls');
  await ask.locator('[data-act=grant-ask]').click();
  await page.locator('#pv [data-grant]', { hasText: 'Approved' }).waitFor();
  assert.equal(await page.locator('#toasts .toast').last().textContent(), "Approved at once, as you're an admin.");
  const [granted] = Object.values(JSON.parse(readFileSync(join(rf, 'grants.json'), 'utf8'))) as any[];
  assert.deepEqual([granted.site, granted.workspace, granted.reason, granted.state, granted.by], ['ledger', '1b3031035ff6', 'Month-end ledger pulls', 'approved', 'admin@demo.test']);
  await page.click('#pv [data-act=unpv]');
  assert.equal(await page.inputValue('#newcomment'), 'Pull the ledger.');
  assert.equal(await row('#pv', 'ledger').locator('input').isEnabled(), true, 'approval updates the series consent draft');
  await row('#pv', 'ledger').locator('input').check();
  assert.deepEqual(await page.evaluate(() => data.owner.logins), [], 'a draft does not silently change whole-series consent');
  await page.click('#pv [data-act=series-credentials]');
  await page.waitForFunction(() => data.owner.logins.includes('web:ledger'));
  assert.deepEqual(await page.evaluate(() => data.owner.logins), ['web:ledger'], 'only explicit selected whole-series consent is saved');
  assert.equal(await page.inputValue('#newcomment'), 'Pull the ledger.');
  await page.waitForSelector('#pv input.tick[value="web:bank"]');
  assert.equal(await row('#pv', 'ledger').locator('input').isEnabled(), true);
  assert.equal(await row('#pv', 'bank').locator('input').isDisabled(), true);
  assert.match(await row('#pv', 'erp').innerText(), /expired · grant required/);
  assert.equal(await page.evaluate(() => { const ids = [...document.querySelectorAll('[id^="tick-info-"]')].map(e => e.id); return new Set(ids).size === ids.length; }), true, 'descriptions have distinct ids');
  await row('#pv', 'bank').locator('[data-act=info]').focus();
  await row('#pv', 'bank').locator('[data-act=website-setup]').click();
  await page.waitForSelector('#pv details[data-shown="web:bank"][open]');
  await page.click('#pv [data-act=unpv]');
  await page.waitForSelector('#pv [data-act=series-credentials]');
  await page.waitForSelector('#pv input.tick[value="web:ledger"]:checked');
  assert.equal(await row('#pv', 'ledger').locator('input').isChecked(), true, 'returning from setup retains series ticks');
  await page.click('#pv [data-act=unpv]');
  await page.fill('#newcomment', '');

  await page.evaluate(async () => { await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Ledgers' }) }); await refresh(); await openLogins(); });
  await page.click('#pv details[data-shown="web:ledger"] > summary');
  const other = page.locator('#pv .row2:has([data-act=grant-ask][data-id=ledger])');
  await other.locator('select').selectOption({ label: 'Ledgers' });
  await other.locator('input').fill('Ledger pulls there too');
  await other.locator('[data-act=grant-ask]').click();
  await page.locator('#pv [data-grant]', { hasText: 'Ledgers · Approved' }).waitFor();
  assert.equal(await page.locator('#toasts .toast').last().textContent(), "Approved at once, as you're an owner of Ledgers.");
  assert.equal(Object.values(JSON.parse(readFileSync(join(rf, 'grants.json'), 'utf8'))).filter((g: any) => g.site === 'ledger' && g.state === 'approved').length, 2);
});

test("series header Notes is hover- and keyboard-accessible, targets an empty series without navigating or expanding, and creates persistent notes", async () => {
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 900 } });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f02', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    const name = 'Notes for a different series with a long name';
    const { id } = await tab.evaluate(async name => (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: '1b3031035ff6', name }) })).json(), name);
    await tab.reload();
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    assert.equal(await tab.locator('#tree [data-act=notes]:not(.row.ser > button)').count(), 0, 'notes are only series header buttons');
    const row = tab.locator('.row.ser').filter({ has: tab.locator(`a[href="#/${id}"]`) });
    const notes = row.getByRole('button', { name: `Notes on ${name}`, exact: true });
    assert.equal(await notes.getAttribute('title'), `Notes on ${name}`);
    assert.equal(await notes.locator('svg[aria-hidden=true]').count(), 1);
    assert.equal(await row.locator('.chev').innerText(), '\u25B8');
    assert.equal(await row.locator('.n').innerText(), '');
    assert.equal(await tab.locator('#tree .row.inst [data-act=notes]').count(), 0);
    await tab.locator('#find').focus();
    await tab.mouse.move(1000, 50);
    assert.equal(await notes.evaluate(el => getComputedStyle(el).opacity), '0');
    await row.hover();
    assert.equal(await notes.evaluate(el => getComputedStyle(el).opacity), '1');
    await tab.mouse.move(1000, 50);
    await row.locator('a.nm').focus();
    assert.equal(await notes.evaluate(el => getComputedStyle(el).opacity), '1', 'row focus reveals Notes');
    await tab.keyboard.press('Tab');
    assert.equal(await notes.evaluate(el => el === document.activeElement), true);
    await tab.evaluate(() => document.querySelector<HTMLElement>('.app')!.style.setProperty('--side-w', '180px'));
    const target = await notes.boundingBox(), sidebar = await tab.locator('#side').boundingBox();
    assert.ok(target!.x >= sidebar!.x && target!.x + target!.width <= sidebar!.x + sidebar!.width, 'Notes fits the narrow sidebar');
    const url = tab.url(), expanded = await tab.evaluate(() => localStorage.expanded), crumb = await tab.locator('#bar .crumb').innerText();
    for (const key of ['Enter', 'Space']) {
      await notes.press(key);
      await tab.waitForSelector('#pv .pvh b:text-is("Notes on ' + name + '")');
      assert.match(await tab.locator('#pv .pvb').innerText(), /No notes on the series yet/);
      await tab.keyboard.press('Escape');
      await tab.locator('#pv').waitFor({ state: 'hidden' });
      assert.equal(tab.url(), url);
      assert.equal(await tab.evaluate(() => localStorage.expanded), expanded);
    }
    await row.hover();
    await notes.locator('svg').click();
    await tab.fill('#notetext', 'Created on the empty series, not the instance shown');
    await tab.click('#pv [data-act=note-post]');
    await tab.waitForSelector('#pv .note .pb:text-is("Created on the empty series, not the instance shown")');
    await tab.keyboard.press('Escape');
    assert.equal(tab.url(), url);
    assert.equal(await tab.evaluate(() => localStorage.expanded), expanded);
    assert.equal(await row.locator('.n').innerText(), '', 'notes are not an open-instance status');
    assert.equal(await row.locator('.tally.open').count(), 0);
    await tab.locator('#find').focus();
    await tab.mouse.move(1000, 50);
    assert.equal(await notes.locator('.note-count').innerText(), '1');
    assert.equal(await notes.evaluate(el => getComputedStyle(el).opacity), '1', 'the open-note count is visible without hover or focus');
    await tab.reload();
    await notes.press('Enter');
    await tab.waitForSelector('#pv .note .pb:text-is("Created on the empty series, not the instance shown")');
    assert.equal(await tab.locator('#bar .crumb').innerText(), crumb, 'the series shown did not change');
  } finally {
    await tab.close();
  }
});

test("a wake carries a message; a series' notes thread takes notes from the sidebar, counted on its open instances, which its owner settles, folded with who and why; another instance's agent's note says whose it is", async () => {
  await page.evaluate(() => api('/api/series/a5c0ff5e1fee/credentials', { method: 'PUT', body: JSON.stringify({ logins: [], autonomous: true }) }));
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(new URL('/#/a5c0ff5e1f02', page.url()).href);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    if (!await tab.locator('#log.open').count()) await tab.click('#bar [data-act=panel]');
    assert.equal(await tab.locator('#conv .post[data-seq="3"] > b').innerText(), 'Agent of Year-end pack \u00b7 2026-12, for Demo Admin');
    assert.equal(await tab.locator('#conv .post[data-seq="3"] > b a').getAttribute('href'), '#/a5c0ff5e1f00');

    await tab.click('#bar [data-act=wakes]');
    const add = tab.locator('#pv .wakerow').last();
    await add.locator('.wat').fill('2031-01-06T09:00');
    await add.locator('.wtext').fill('The bank file should be in');
    await add.locator('[data-act=wake-save]').click();
    await tab.waitForSelector('#pv .wake-card[data-id]');
    assert.equal(await tab.locator('#pv .wake-card[data-id] .wake-msg').textContent(), 'The bank file should be in');
    await tab.locator('#pv .wake-card[data-id] [data-act=wake-delete]').click();
    await tab.mouse.click(5, 5);

    const count = await tab.evaluate(() => cur.s.notes);
    const inBar = (n: number) => `#bar [data-act=notes]:text-is("${n} note${n === 1 ? '' : 's'}")`;
    await tab.click('.row.ser.on > [data-act=notes]');
    await tab.waitForSelector('#pv .pvh b:text-is("Notes on Year-end pack")');
    assert.match(await tab.locator('#pv .pvb').innerText(), /No notes on the series yet/);
    await tab.fill('#notetext', 'From January the pack goes to the new bank');
    await tab.click('#pv [data-act=note-post]');
    await tab.waitForSelector('#pv .note .pb:text-is("From January the pack goes to the new bank")');
    assert.equal(await tab.locator('#pv [data-act=note-taken], #pv [data-act=note-aside]').count(), 0, 'series notes have no settle controls');
    await tab.waitForSelector(inBar(count + 1));
    await tab.mouse.click(5, 5);
    await tab.click(inBar(count + 1));
    await tab.waitForSelector('#pv .pvh b:text-is("Notes on Year-end pack")');
    await tab.waitForSelector('#pv .note .pb:text-is("From January the pack goes to the new bank")');
    await tab.mouse.click(5, 5);
    assert.equal(await tab.locator('#tree [data-act=notes]:not(.row.ser > button)').count(), 0);
  } finally {
    await tab.close();
  }
});

test("task notes use one chronological write API without settling or Waiting on you notices, keeping owner drafts intact", async () => {
  const origin = new URL(page.url()).origin, bob = 'bob@demo.test';
  const owner = await browser.newPage({ storageState: await page.context().storageState() }), writer = await browser.newPage();
  const message = async (tab: Page, selector: string) => {
    const [response] = await Promise.all([
      tab.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + '/api/messages'),
      tab.click(selector),
    ]);
    assert.equal(response.status(), 200, await response.text());
    return response;
  };
  try {
    const { id: workspace } = await (await owner.request.post(origin + '/api/workspaces', { data: { name: 'Message FYIs' } })).json();
    assert.ok((await owner.request.put(origin + '/api/workspaces/' + workspace, { data: { add: bob, as: 'member' } })).ok());
    const { id: series, instance } = await (await owner.request.post(origin + '/api/series', { data: { workspace, single: true } })).json();
    assert.notEqual(series, instance, "the task's Notes use the series id, not its instance id");
    assert.ok((await owner.request.post(origin + `/api/instances/${instance}/rename?as=Messages`)).ok());
    entra.who.as = bob;
    await writer.goto(origin + '/auth/login');
    await Promise.all([owner.goto(origin + '/#/' + instance), writer.goto(origin + '/#/' + instance)]);
    await Promise.all([
      owner.waitForSelector('#bar h1 .t:text-is("Messages")'),
      writer.waitForSelector('#bar h1 .t:text-is("Messages")'),
    ]);

    await writer.locator('#conv .compose.view-only [data-act=notes]').waitFor();
    assert.equal(await writer.locator('#newcomment').count(), 0, 'non-owner sees view-only strip instead of instance composer');
    assert.equal(await writer.locator('#panes [data-act=add]').count(), 0, 'non-owner sees no instance upload button');

    await writer.click('#conv .compose.view-only [data-act=notes]');
    assert.equal(await writer.locator('#note-request').count(), 0, 'no request-decision checkbox in chronological Series Notes');
    const advice = 'Use the <i>tie-out</i> file.';
    await writer.fill('#notetext', advice);
    const told = await message(writer, '#pv [data-act=note-post]');
    assert.deepEqual(told.request().postDataJSON(), { series, text: advice, files: [] });
    await writer.locator('#pv .note .pb', { hasText: advice }).waitFor();
    assert.equal(await writer.locator('#pv .note .pb i').count(), 0, 'note text is escaped');
    await writer.fill('#notetext', 'Second chronological note');
    const second = await message(writer, '#pv [data-act=note-post]');
    assert.deepEqual(second.request().postDataJSON(), { series, text: 'Second chronological note', files: [] });
    await writer.locator('#pv .note', { hasText: 'Second chronological note' }).waitFor();
    await writer.keyboard.press('Escape');
    await owner.locator('#bar [data-act=notes]:text-is("2 notes")').waitFor();

    assert.equal(await owner.locator('#needs .note-notice').count(), 0, 'series notes emit no Needs you FYI notice');
    await owner.fill('#newcomment', 'Owner draft kept while viewing notes');
    await owner.setInputFiles('#newfiles', { name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
    await owner.click('#bar [data-act=notes]');
    await owner.locator('#pv .note .pb', { hasText: advice }).waitFor();
    assert.equal(await owner.locator('#pv .note').count(), 2, 'the Notes panel shows chronological series notes');
    assert.equal(await owner.locator('#pv [data-act=note-taken], #pv [data-act=note-aside]').count(), 0, 'series notes have no settle controls');
    await owner.keyboard.press('Escape');
    assert.equal(await owner.inputValue('#newcomment'), 'Owner draft kept while viewing notes');
    assert.equal(await owner.locator('#newfiles').evaluate((el: HTMLInputElement) => el.files?.[0].name), 'draft.txt');
  } finally {
    entra.who.as = 'admin@demo.test';
    await Promise.all([owner.close(), writer.close()]);
  }
});

test("Transfer series changes every instance without credentials; only its owner starts requests; Mine follows series ownership and retains the current selection", async () => {
  const origin = new URL(page.url()).origin, chan = 'chan.taiman.finance-and-accounting@demo.test';
  entra.who.as = 'handed@demo.test';
  const handed = await browser.newPage();
  await handed.goto(`${origin}/auth/login`);
  entra.who.as = chan;
  const colleague = await browser.newPage();
  await colleague.goto(`${origin}/auth/login`);
  await colleague.close();
  entra.who.as = 'admin@demo.test';
  const { mine, theirs, sid, unrun, empty } = await page.evaluate(async () => {
    const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
    const { id: ws } = await post('/api/workspaces', { name: 'Handing' });
    await api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ owners: ['admin@demo.test'], members: ['handed@demo.test', 'chan.taiman.finance-and-accounting@demo.test'] }) });
    const { id: sid } = await post('/api/series', { workspace: ws, name: 'Rec', logins: [], autonomous: false });
    const { id: unrun } = await post('/api/workspaces', { name: 'Unrun' }), { id: empty } = await post('/api/series', { workspace: unrun, name: 'Empty' });
    return { sid, unrun, empty, theirs: (await post(`/api/series/${sid}`, { label: 'H1', quiet: true })).id, mine: (await post(`/api/series/${sid}`, { label: 'H2', quiet: true })).id };
  });
  await page.goto(`${origin}/#/${theirs}`);
  await page.reload();
  await page.waitForSelector('#bar [data-act=series-owner]');
  assert.deepEqual(await page.locator('#bar .btn').allTextContents(), ['Run now', 'No wake', 'Close', 'Transfer series…']);
  await page.click('#bar [data-act=series-owner]');
  await page.waitForSelector('#ownerto option', { state: 'attached' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.deepEqual(await page.locator('#ownerto option').evaluateAll(os => os.map(o => (o as HTMLOptionElement).value).sort()), ['', chan, 'handed@demo.test']);
  assert.match(await page.locator(`#ownerto option[value="${chan}"]`).textContent() ?? '', /^陳大文（財務及會計部，香港辦事處） </);
  const [select, dialog] = await Promise.all(['#ownerto', '#ask'].map(s => page.locator(s).boundingBox()));
  assert.ok(select!.x + select!.width <= dialog!.x + dialog!.width - 16, 'the picker fits a phone with a long name and address');
  assert.match(await page.textContent('#ask') ?? '', /every instance[\s\S]*No credentials transfer[\s\S]*starts no run/);
  await page.selectOption('#ownerto', 'handed@demo.test');
  const sent = page.waitForRequest(r => r.url().endsWith(`/api/series/${sid}/owner`));
  await page.click('#ask button[value=ok]');
  assert.deepEqual((await sent).postDataJSON(), { owner: 'handed@demo.test' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForFunction(() => data.owner.by === 'handed@demo.test');
  assert.equal(await page.locator('#bar [data-act=close], #bar [data-act=takeover], #bar [data-act=assign], #bar .creds').count(), 0);
  for (const id of [mine, theirs]) {
    const detail = await (await page.request.get(`${origin}/api/instances/${id}`)).json();
    assert.equal(detail.owner.by, 'handed@demo.test');
    assert.equal(detail.owner.consent, undefined);
    assert.equal(detail.log.find(e => e.op === 'create').by, 'admin@demo.test');
  }
  await handed.goto(`${origin}/#/${mine}`);
  await handed.reload();
  await handed.waitForSelector('#bar .creds:text-is("Series credentials: consent needed")');
  await handed.click('#bar .creds');
  await handed.waitForSelector('#pv [data-act=series-credentials]');
  assert.equal(await handed.locator('#pv input.tick:checked').count(), 0);
  assert.equal(await handed.isChecked('#autonomous'), true);
  await handed.click('#pv [data-act=series-credentials]');
  await handed.waitForSelector('#pv .saved:text-is("Saved")');
  await handed.keyboard.press('Escape');
  await fireFixtureRequests(root, { handing: { target: theirs, from: 'admin@demo.test', text: 'the statement is due' } });
  await page.reload();
  await page.waitForSelector('#tree .row.ws');
  assert.equal(await page.locator('#tree [data-act=req-start][data-id=handing]').count(), 0, 'a non-owner manager cannot Start');
  assert.equal((await page.request.post(`${origin}/api/requests/handing`, { data: {} })).status(), 403);
  assert.equal((await (await page.request.get(`${origin}/api/instances/${theirs}`)).json()).log.filter(e => e.op === 'wake').length, 0, 'refused Start appends no execution or provenance');
  await handed.reload();
  await handed.click('[data-act=waiting]');
  assert.match(await handed.textContent('#pv') ?? '', /asks to wake H1 Wake/s);
  const request = handed.waitForRequest(r => r.url().endsWith('/api/requests/handing') && r.method() === 'POST');
  await handed.click('#pv [data-act=req-start]');
  assert.deepEqual((await request).postDataJSON(), {});
  await handed.waitForFunction(id => cur?.i?.id === id, theirs);
  assert.equal(await handed.locator('#pv input.tick, #slabel').count(), 0, 'Start uses the existing whole-series ceiling');
  assert.deepEqual(await handed.evaluate(async id => (await api(`/api/instances/${id}`)).log.filter(e => e.op === 'wake').map(e => [e.from, e.note ?? false]), theirs), [['admin@demo.test', true], ['handed@demo.test', false]], 'request provenance stays information beside the owner’s explicit start');
  await handed.reload();
  await handed.waitForSelector('#bar h1 .t');
  assert.equal(await handed.locator('.row.waits').count(), 0, 'the request went');
  await handed.close();
  await page.goto(`${origin}/#/${mine}`);
  await page.waitForSelector(`a.row.inst[href="#/${theirs}"]`);
  await page.click('#sorter summary');
  await page.click('#sortpop [data-act=mine-only]');
  await page.keyboard.press('Escape');
  await page.waitForSelector(`a.row.inst[href="#/${theirs}"]`, { state: 'detached' });
  assert.equal(await page.locator(`a.row.inst[href="#/${mine}"]`).count(), 1, 'the selected instance stays although another person owns it');
  assert.ok(await page.locator('a.row.inst').evaluateAll(rows => rows.length > 0));
  assert.equal(await page.evaluate(() => localStorage['mine:admin@demo.test']), 'on');
  for (const at of [empty, unrun]) {
    await page.goto(`${origin}/#/${at}`);
    await page.waitForSelector(`.row.ser.on a[href="#/${empty}"]`);
    assert.equal(await page.locator(`.row.ws.on a[href="#/${unrun}"]`).count(), 1, 'the selected series and workspace stay with no instances');
  }
  await page.goto(`${origin}/#/${mine}`);
  await page.waitForSelector(`a[href="#/${unrun}"]`, { state: 'detached' });
  assert.equal(await page.locator(`a[href="#/${empty}"]`).count(), 0);
  await page.click('#sorter summary');
  await page.click('#sortpop [data-act=mine-only]');
  await page.keyboard.press('Escape');
  await page.waitForSelector(`a.row.inst[href="#/${theirs}"]`);
});

test("an expired login's banner on an instance agrees with held(): gone once closed or its series transfers away and back", async () => {
  const origin = new URL(page.url()).origin;
  const { id: ws } = await page.evaluate(async () => (await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Held needs' }) })).json()));
  await page.evaluate(async ws => fetch(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ add: 'bob@demo.test', as: 'member' }) }), ws);
  const { id: sid } = await page.evaluate(async ws => (await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'Rec', logins: [], autonomous: false }) })).json()), ws);
  const { id: i1 } = await page.evaluate(async sid => (await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: '2026-10', quiet: true }) })).json()), sid);
  const { id: i2 } = await page.evaluate(async sid => (await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: '2026-09', quiet: true }) })).json()), sid);
  entra.who.stale.add('admin@demo.test');
  await page.evaluate(async ([a, b]) => {
    await fetch(`/api/instances/${a}/comment`, { method: 'POST', body: JSON.stringify({ text: 'Go 1' }) });
    await fetch(`/api/instances/${b}/comment`, { method: 'POST', body: JSON.stringify({ text: 'Go 2' }) });
  }, [i1, i2]);
  for (let k = 0; k < 50; k++) {
    const [d1, d2] = await page.evaluate(async ([a, b]) => Promise.all([a, b].map(async x => (await fetch(`/api/instances/${x}`)).json())), [i1, i2]);
    if (d1.log.some((e: any) => e.op === 'expired') && d2.log.some((e: any) => e.op === 'expired')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  entra.who.stale.delete('admin@demo.test');
  await page.goto(`${origin}/#/${i1}`);
  await page.waitForFunction(id => cur?.i?.id === id, i1);
  await page.waitForSelector('#needs:not([hidden])');
  assert.match(await page.textContent('#needs') ?? '', /Your rollforward login has expired/);
  await page.evaluate(async ([sid, b]) => {
    await fetch(`/api/instances/${b}/close`, { method: 'POST', body: JSON.stringify({ quiet: true }) });
    await api(`/api/series/${sid}/owner`, { method: 'PUT', body: JSON.stringify({ owner: 'bob@demo.test' }) });
  }, [sid, i2]);
  const bob = await browser.newPage();
  entra.who.as = 'bob@demo.test';
  await bob.goto(`${origin}/auth/login`);
  await bob.waitForSelector('#bar h1 .t');
  await bob.evaluate(async sid => api(`/api/series/${sid}/owner`, { method: 'PUT', body: JSON.stringify({ owner: 'admin@demo.test' }) }), sid);
  await bob.close();
  entra.who.as = 'admin@demo.test';
  await page.goto(`${origin}/auth/login`);
  await page.waitForSelector('#bar h1 .t');
  await page.goto(`${origin}/#/${i1}`);
  await page.waitForFunction(id => cur?.i?.id === id, i1);
  assert.equal(await page.locator('#needs').isHidden(), true, 'gone after series transfer and sign-in');
  await page.goto(`${origin}/#/${i2}`);
  await page.waitForFunction(id => cur?.i?.id === id, i2);
  assert.equal(await page.locator('#needs').isHidden(), true, 'gone on closed instance');
});

test("while an update drains the server, the page shows a quiet line above the instance, with the sidebar folded too, until the drain ends", async () => {
  assert.equal(await page.locator('#draining').isVisible(), false);
  proc.kill('SIGUSR2');
  await page.locator('#draining', { hasText: 'An update is waiting for 0 runs to finish; new runs start after it.' }).waitFor();
  assert.match(await page.textContent('#sidefoot .release') ?? '', /^rollforward (v\d+\.\d+\.\d+|[0-9a-f]{7,})/);
  await page.click('#sidefoot [data-act=fold-side]');
  assert.equal(await page.locator('#draining').isVisible(), true, 'still shown when the sidebar is folded');
  await page.click('#sidefoot [data-act=fold-side]');
  await page.waitForSelector('#draining', { state: 'hidden', timeout: 10_000 });
});

test('previewing a missing text file shows the error rather than rendering the 404 body as file contents', async () => {
  await page.evaluate(() => preview('working/missing.md'));
  await page.waitForSelector('#pv .empty');
  assert.equal(await page.locator('#pv .say').count(), 0);
  assert.equal(await page.textContent('#pv .empty'), 'no such file');
  await page.click('#pv [data-act=unpv]');
});

test('browser Back during inline instance rename cancels the edit instead of freezing the header or renaming the previous instance', async () => {
  const origin = new URL(page.url()).origin;
  const { id: ws } = await page.evaluate(async () => (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'NavRename' }) })).json());
  const { id: sid } = await page.evaluate(async ws => (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'S' }) })).json(), ws);
  const { id: i1 } = await page.evaluate(async sid => (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'Period-A', quiet: true }) })).json(), sid);
  const { id: i2 } = await page.evaluate(async sid => (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'Period-B', quiet: true }) })).json(), sid);
  await page.goto(`${origin}/#/${i1}`);
  await page.waitForSelector('#bar h1 .t:text-is("Period-A")');
  await page.goto(`${origin}/#/${i2}`);
  await page.waitForSelector('#bar h1 .t:text-is("Period-B")');
  await page.click('#bar h1 .ren');
  await page.fill('#bar h1 input.inline', 'Period-B-Edited');
  await page.goBack();
  await page.waitForSelector('#bar h1 .t:text-is("Period-A")', { timeout: 2000 });
  assert.equal(await page.locator('#bar h1 input.inline').count(), 0);
  const labels = await page.evaluate(async ws => (await (await fetch('/api')).json()).find((w: any) => w.id === ws).series[0].instances.map((i: any) => i.label), ws);
  assert.deepEqual(labels.sort(), ['Period-A', 'Period-B']);
});

test('clicking Rename again while an inline rename saves does not start a second editor', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  let release!: () => void;
  const pending = new Promise<void>(ok => { release = ok; });
  try {
    const { id } = await page.evaluate(async () => {
      const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Rename race' }) })).json();
      const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'S' }) })).json();
      return (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'Before', quiet: true }) })).json();
    });
    await tab.goto(`${new URL(page.url()).origin}/#/${id}`);
    await tab.click('#bar h1 .ren');
    await tab.fill('#bar h1 input.inline', 'After');
    await tab.route('**/rename?*', async route => { await pending; await route.continue(); });
    const sending = tab.waitForRequest('**/rename?*');
    await tab.press('#bar h1 input.inline', 'Enter');
    await sending;
    const button = await tab.locator('#bar h1 .ren').boundingBox();
    await tab.mouse.click(button!.x + button!.width / 2, button!.y + button!.height / 2);
    release();
    await tab.waitForSelector('#bar h1 .t:text-is("After")');
    assert.equal(await tab.locator('#bar h1 input.inline').count(), 0);
    assert.deepEqual(await tab.locator('#toasts .toast').allTextContents(), []);
  } finally {
    release();
    await ctx.close();
  }
});

test('drafts in sessionStorage preserve item/cell pins and deep replies, skip cancelled reply boxes, and never leak across sign-out to another user', async () => {
  const origin = new URL(page.url()).origin;
  const { sid, inst, inst2 } = await page.evaluate(async () => {
    const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'DraftSafe' }) })).json();
    await fetch(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ add: 'bob@demo.test', as: 'member' }) });
    const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'S' }) })).json();
    const { id: inst } = await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'D1', quiet: true }) })).json();
    const { id: inst2 } = await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'D2', quiet: true }) })).json();
    await fetch(`/api/instances/${inst}/upload?name=ar.csv&pane=in&quiet=1`, { method: 'POST', body: 'a,b\n1,2\n' });
    await fetch(`/api/instances/${inst}/comment`, { method: 'POST', body: JSON.stringify({ text: 'Shallow root', quiet: true }) });
    let parent: number | undefined;
    for (let depth = 0; depth < 6; depth++) {
      const r = await fetch(`/api/instances/${inst2}/comment`, { method: 'POST', body: JSON.stringify({ text: `Depth ${depth}`, ...(parent && { thread: `c${parent}` }), quiet: true }) });
      parent = Number(r.headers.get('X-RF-Comment-Seq'));
    }
    return { sid, inst, inst2 };
  });

  const ctx = await browser.newContext(), tab = await ctx.newPage();
  try {
    entra.who.as = 'admin@demo.test';
    await tab.goto(`${origin}/#/${inst}`);
    await tab.click('a.ms');
    await tab.waitForSelector('#bar h1 .t:text-is("D1")');

    // On D1: open and cancel a shallow reply, and pin a cell comment.
    const shallow = tab.locator('#conv .post').first();
    await shallow.locator(':scope > .pa [data-act=reply]').click();
    await shallow.locator(':scope > .reply textarea').fill('Cancelled shallow reply');
    await shallow.locator(':scope > .pa [data-act=reply]').click();

    await tab.click('.tile');
    await tab.click('#card .acts [data-act=preview]');
    await tab.click('#pv table.sh [data-act=cell] >> nth=0');
    const expectedRef = await tab.locator('#pv table.sh [data-act=cell] >> nth=0').getAttribute('data-ref');
    await tab.click('#pvn [data-act=comment-cell]');
    await tab.fill('#newcomment', 'Pinned cell draft');

    // On D2: open a deep reply via Continue this thread, then lapse session on reply-post.
    await tab.goto(`${origin}/#/${inst2}`);
    await tab.waitForSelector('#bar h1 .t:text-is("D2")');
    await tab.click('a[data-act=alone]');
    const deep = tab.locator('#conv .post').last();
    const deepSeq = await deep.getAttribute('data-seq');
    await deep.locator(':scope > .pa [data-act=reply]').click();
    await deep.locator(':scope > .reply textarea').fill('Kept deep reply');

    await ctx.clearCookies();
    await deep.locator('[data-act=reply-post]').click();
    await tab.click('a.ms');
    await tab.waitForSelector('#bar h1 .t:text-is("D2")');

    await tab.click('a[data-act=alone]');
    assert.equal(await tab.inputValue(`#conv .post[data-seq="${deepSeq}"] > .reply textarea`), 'Kept deep reply');

    await tab.goto(`${origin}/#/${inst}`);
    await tab.waitForSelector('#bar h1 .t:text-is("D1")');
    assert.equal(await tab.inputValue('#newcomment'), 'Pinned cell draft');
    assert.deepEqual(await tab.evaluate(() => [draft.on, draft.ref]), ['u2', expectedRef]);
    assert.equal(await tab.locator('#conv .post').first().locator(':scope > .reply').isHidden(), true, 'cancelled reply stays closed');

    // Sign out and sign in as Bob in the same tab: Bob sees view-only while admin owns D1, and admin's draft must not leak even if Bob becomes owner.
    await tab.click('#user summary');
    await tab.click('[data-act=signout]');
    await tab.waitForSelector('a.ms');
    entra.who.as = 'bob@demo.test';
    await tab.click('a.ms');
    await tab.waitForSelector('#bar h1 .t');
    await tab.goto(`${origin}/#/${inst}`);
    await tab.waitForSelector('#bar h1 .t:text-is("D1")');
    assert.equal(await tab.locator('#newcomment').count(), 0);
    assert.equal(await tab.locator('#conv .compose.view-only').isVisible(), true);
    await page.evaluate(sid => fetch(`/api/series/${sid}/owner`, { method: 'PUT', body: JSON.stringify({ owner: 'bob@demo.test' }) }), sid);
    await tab.reload();
    await tab.waitForSelector('#newcomment');
    assert.equal(await tab.inputValue('#newcomment'), '');
  } finally {
    entra.who.as = 'admin@demo.test';
    await ctx.close();
  }
});

test('saving a wake without a date and time shows a clear prompt instead of Invalid time value', async () => {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/#/a5c0ff5e1f00`);
  await page.waitForSelector('#bar [data-act=wakes]');
  await page.click('#bar [data-act=wakes]');
  await page.waitForSelector('#pv .wakerow [data-act=wake-save]');
  await page.fill('#pv .wakerow .wat', '');
  await page.click('#pv .wakerow [data-act=wake-save]');
  await page.waitForSelector('#toasts .toast');
  const msg = await page.textContent('#toasts .toast') ?? '';
  assert.doesNotMatch(msg, /Invalid time value/i);
  assert.match(msg, /date and time/i);
  await page.click('#pv [data-act=unpv]');
});

test('cell comments on sheets whose names contain apostrophes mark the right sheet and cell instead of matching a column prefix on sheet 1', async () => {
  const origin = new URL(page.url()).origin;
  const { inst } = await page.evaluate(async () => {
    const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'SheetQuotes' }) })).json();
    const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'S' }) })).json();
    const { id: inst } = await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'L1', quiet: true }) })).json();
    const cols = Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i)).join(',');
    await fetch(`/api/instances/${inst}/upload?name=${encodeURIComponent("Q3 '26.csv")}&pane=in&quiet=1`, { method: 'POST', body: `${cols}\n${cols}\n${cols}\n` });
    await fetch(`/api/instances/${inst}/comment`, { method: 'POST', body: JSON.stringify({ item: 'u2', ref: "Q3 '26.csv!B2", text: 'Unquoted sheet ref', quiet: true }) });
    await fetch(`/api/instances/${inst}/comment`, { method: 'POST', body: JSON.stringify({ item: 'u2', ref: "'Q3 ''26.csv'!$B$3", text: 'Excel-quoted sheet ref', quiet: true }) });
    return { inst };
  });

  await page.goto(`${origin}/#/${inst}`);
  await page.waitForSelector('.tile');
  await page.click('.tile');
  await page.click('#card .acts [data-act=preview]');
  await page.waitForSelector('#pv table.sh');
  const notedRefs = await page.locator('#pv table.sh td.noted').evaluateAll(tds => tds.map(td => (td as HTMLElement).dataset.ref));
  assert.deepEqual(notedRefs, ["Q3 '26.csv!B2", "Q3 '26.csv!B3"]);
  await page.click('#pv [data-act=unpv]');
});

test('apostrophes and markup in sheet names, cells and notes stay text through comment pinning and reload', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  const name = `O'Brien"><img src=x onerror="document.documentElement.dataset.sheetXss='yes'">`;
  try {
    await tab.goto(`${new URL(page.url()).origin}/#/a5c0ff5e1f02`);
    await tab.waitForSelector('#bar h1 .t');
    await tab.route('**/preview/**', route => route.fulfill({ json: {
      sheets: [{ name, rows: [[name, 'Marked']], truncated: false }],
      threads: [{ id: 'c2', ref: `'${name.replaceAll("'", "''")}'!$B$1`, posts: [{ by: 'admin@demo.test', text: name }] }],
    } }));
    await tab.click('.tile[data-item=tie]');
    await tab.click('#card .acts [data-act=preview]');
    await tab.waitForSelector('#pv table.sh');
    assert.equal(await tab.locator('#pv td[data-act=cell]').first().textContent(), name);
    assert.deepEqual(await tab.locator('#pv td.noted').evaluateAll(tds => tds.map(td => [(td as HTMLElement).dataset.ref, (td as HTMLElement).dataset.note])), [[`${name}!B1`, `you: ${name}`]]);
    await tab.locator('#pv td[data-act=cell]').first().click();
    assert.equal(await tab.textContent('#pvn button'), `Comment on ${name}!A1`);
    await tab.click('#pvn [data-act=comment-cell]');
    await tab.fill('#newcomment', 'A safe pinned draft');
    await tab.reload();
    await tab.waitForSelector('#newcomment');
    assert.equal(await tab.inputValue('#newcomment'), 'A safe pinned draft');
    assert.deepEqual(await tab.evaluate(() => [draft.on, draft.ref]), ['tie', `${name}!A1`]);
    assert.equal(await tab.locator('#pv img, #conv img, [onerror]').count(), 0);
    assert.equal(await tab.getAttribute('html', 'data-sheet-xss'), null);
  } finally {
    await ctx.close();
  }
});

test('sidebar navigation and reload keep each draft but do not restore a cancelled reply', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  try {
    await tab.goto(`${new URL(page.url()).origin}/#/a5c0ff5e1f02`);
    await tab.fill('#newcomment', 'October draft');
    const reply = tab.locator('#conv .post[data-seq="2"] > .reply[data-mode=reply]');
    await tab.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    await reply.locator('textarea').fill('Cancelled reply');
    await reply.locator('[data-act=reply]').click();
    await tab.click('#tree a[href="#/a5c0ff5e1f00"]');
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.fill('#newcomment', 'December draft');
    await tab.click('#tree a[href="#/a5c0ff5e1f02"]');
    await tab.waitForSelector('#bar h1 .t:text-is("2026-10")');
    assert.equal(await tab.inputValue('#newcomment'), 'October draft');
    assert.equal(await reply.isHidden(), true);
    await tab.reload();
    await tab.waitForSelector('#newcomment');
    assert.equal(await tab.inputValue('#newcomment'), 'October draft');
    assert.equal(await reply.isHidden(), true);
    await tab.click('#conv .post[data-seq="2"] > .pa [data-act=reply]');
    assert.equal(await reply.locator('textarea').inputValue(), '');
    await tab.click('#tree a[href="#/a5c0ff5e1f00"]');
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    assert.equal(await tab.inputValue('#newcomment'), 'December draft');
  } finally {
    await ctx.close();
  }
});

test('Transfer series dialog when no other enabled person sees the workspace explains that instead of showing an empty select', async () => {
  const origin = new URL(page.url()).origin;
  const { inst } = await page.evaluate(async () => {
    const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'SoloOwner' }) })).json();
    const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'S' }) })).json();
    const { id: inst } = await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'Solo-1', quiet: true }) })).json();
    return { inst };
  });
  await page.goto(`${origin}/#/${inst}`);
  await page.waitForSelector('#bar [data-act=series-owner]');
  await page.click('#bar [data-act=series-owner]');
  await page.waitForSelector('#ask[open]');
  assert.equal(await page.locator('#ask #ownerto').count(), 0);
  assert.equal(await page.locator('#ask button[value=ok]').count(), 0);
  assert.match(await page.textContent('#ask p') ?? '', /enabled person can see this workspace/i);
  await page.keyboard.press('Escape');
});

test('clicking, resizing or sidebar keys before the initial identity loads cause no page error', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  const errors: string[] = [], gate = Promise.withResolvers<void>();
  tab.on('pageerror', e => errors.push(e.message));
  await tab.addInitScript(() => { localStorage.side = 'folded'; });
  await tab.route('**/me', async route => { await gate.promise; await route.continue(); });
  try {
    await tab.goto(`${new URL(page.url()).origin}/#/a5c0ff5e1f00`, { waitUntil: 'domcontentloaded' });
    await tab.mouse.click(5, 5);
    await tab.setViewportSize({ width: 600, height: 800 });
    await tab.keyboard.press('j');
    await tab.evaluate(() => new Promise(requestAnimationFrame));
    assert.deepEqual(errors, []);
  } finally {
    gate.resolve();
    await tab.unrouteAll({ behavior: 'wait' });
    await ctx.close();
  }
});

test('Enter does not submit a busy confirmation dialog twice', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  let posts = 0;
  let release!: () => void;
  const pending = new Promise<void>(ok => { release = ok; });
  try {
    await tab.goto(page.url());
    await tab.click('[data-act=new-workspace]');
    await tab.fill('#ask input', 'Only once');
    await tab.route('**/api/workspaces', async route => {
      posts++;
      await pending;
      await route.fulfill({ status: 500, body: 'Test submission held' });
    });
    await tab.press('#ask input', 'Enter');
    await tab.waitForSelector('#ask button[aria-busy]');
    await tab.press('#ask input', 'Enter');
    release();
    await tab.waitForSelector('#ask .err:text-is("Test submission held")');
    assert.equal(posts, 1);
  } finally {
    release();
    await ctx.close();
  }
});

test('a failed sign-out keeps unsent drafts through reload', async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  try {
    await tab.goto(`${new URL(page.url()).origin}/#/a5c0ff5e1f00`);
    await tab.fill('#newcomment', 'Keep this if sign-out fails');
    await tab.route('**/auth/logout', route => route.fulfill({ status: 500, body: 'Sign-out failed' }));
    await tab.click('#user summary');
    await tab.click('[data-act=signout]');
    await tab.waitForSelector('#toasts .toast:text-is("Sign-out failed")');
    await tab.reload();
    await tab.waitForSelector('#newcomment');
    assert.equal(await tab.inputValue('#newcomment'), 'Keep this if sign-out fails');
  } finally {
    await ctx.close();
  }
});

for (const kind of ['workspace', 'series']) test(`a delayed ${kind} rename does not overwrite the next settings dialog`, async () => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }), tab = await ctx.newPage();
  let release!: () => void;
  const pending = new Promise<void>(ok => { release = ok; });
  try {
    const ids = await page.evaluate(async kind => {
      const ids = [];
      for (const label of ['First settings', 'Second settings']) {
        const name = `${kind} ${label}`;
        const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name }) })).json();
        const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name }) })).json();
        ids.push(kind === 'workspace' ? ws : sid);
      }
      return ids;
    }, kind);
    const act = kind === 'workspace' ? 'workspace-settings' : 'settings', input = kind === 'workspace' ? '#wname' : '#sname';
    const openSettings = async (id: string) => {
      await tab.goto(`${new URL(page.url()).origin}/#/${id}`);
      await tab.waitForSelector(`#tree .row.on a[href="#/${id}"]`);
      await tab.evaluate(([a, i]) => (document.querySelector(`#tree [data-act=${a}][data-id="${i}"]`) as HTMLElement).click(), [act, id] as const);
      await tab.waitForSelector(`#pv[open] ${input}`);
    };
    await openSettings(ids[0]);
    await tab.fill(input, 'Renamed first settings');
    const url = `**/api/${kind === 'workspace' ? 'workspaces' : 'series'}/${ids[0]}`;
    await tab.route(url, async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      await pending;
      await route.fulfill({ status: 200, body: '{}' });
    });
    const sending = tab.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith(ids[0]));
    await tab.dispatchEvent(input, 'change');
    await sending;
    await tab.click('#pv [data-act=unpv]');
    await openSettings(ids[1]);
    const refreshed = tab.waitForResponse(r => r.url().endsWith('/api'));
    release();
    await refreshed;
    await tab.evaluate(() => renderPv());
    assert.equal(await tab.inputValue(input), `${kind} Second settings`);
    assert.equal(await tab.textContent('#pv .saved'), '');
  } finally {
    release();
    await ctx.close();
  }
});

test('Enter respects aria-busy, row settings do not hang when location.hash already matches, and #wname stays synced in settings', async () => {
  // 1. Enter twice in #tname while POST /tokens is in flight submits only once.
  let tokenPosts = 0;
  await page.route('**/tokens', async route => {
    if (route.request().method() === 'POST') {
      tokenPosts++;
      await new Promise(r => setTimeout(r, 250));
    }
    await route.continue();
  });
  await page.click('#sidefoot [data-act=logins]');
  await page.click('#pv [data-act=tokens]');
  await page.waitForSelector('#tname');
  await page.fill('#tname', 'once-only');
  await page.press('#tname', 'Enter');
  await page.press('#tname', 'Enter');
  await page.waitForSelector('#pv input[readonly]');
  await page.unroute('**/tokens');
  assert.equal(tokenPosts, 1, 'second Enter ignored while button is aria-busy');
  await page.click('#pv [data-act=unpv]');

  // 2. Clicking workspace-settings when location.hash already equals #/<ws> before cur catches up does not hang.
  const { id: ws } = await page.evaluate(async () => (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'FastGear' }) })).json());
  await page.evaluate(async () => refresh());
  await page.evaluate(ws => { history.replaceState(null, '', `#/${ws}`); }, ws);
  await page.hover(`.row.ws:has(a[href="#/${ws}"])`);
  await page.click(`.row.ws [data-act=workspace-settings][data-id="${ws}"]`);
  await page.waitForSelector('#pv #wname', { timeout: 2000 });

  // 3. Changing #wname updates pv.settings.name so re-rendering #pv keeps the new name.
  await page.fill('#wname', 'FastGearRenamed');
  await page.dispatchEvent('#wname', 'change');
  await page.waitForFunction(() => tree.some((w: any) => w.name === 'FastGearRenamed'));
  await page.evaluate(() => renderPv());
  assert.equal(await page.inputValue('#wname'), 'FastGearRenamed');
  await page.click('#pv [data-act=unpv]');
});

test('composer shows distinct hints, placeholders, and buttons for non-owner and owner without execution consent', async () => {
  const { id: ws } = await page.evaluate(async () => (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'ComposerHintWs' }) })).json());
  // Series without consent (omitting logins): owner sees Save series credentials hint + Comment button.
  const { id: s } = await page.evaluate(async ws => (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'NoConsent' }) })).json(), ws);
  const { id: inst } = await page.evaluate(async s => (await fetch(`/api/series/${s}`, { method: 'POST', body: JSON.stringify({ label: 'ComposerHintTest', quiet: true }) })).json(), s);
  await page.goto(`${page.url().split('#')[0]}#/${inst}`);
  await page.waitForFunction((id: string) => cur?.i?.id === id, inst);
  await page.waitForSelector('.compose .sub');
  assert.equal(await page.textContent('.compose .sub'), 'Save series credentials to start runs');
  assert.equal(await page.textContent('#bar .state'), 'No run yet: select series credentials, then comment or wake it, to start one');
  await page.fill('#newcomment', 'Please start this');
  await page.click('.compose [data-act=comment]');
  await page.waitForSelector('#toasts .toast:text("Kept as a note — select series credentials, then comment or wake it, to start a run")');
  assert.equal(await page.getAttribute('#newcomment', 'placeholder'), "Comment (won't start a run until you save series credentials)");
  assert.equal(await page.textContent('.compose [data-act=comment]'), 'Comment');
  assert.equal(await page.locator('#comment-quiet').count(), 0, 'owner without consent does not see quiet-staging toggle');

  // Owner WITH consent sees quiet staging toggle ("Don’t start a run").
  await page.evaluate(() => {
    const orig = { owner: data.owner, starts: data.starts, answerableAsks: data.answerableAsks };
    data.starts = true;
    render();
    (window as any).__origCompose = orig;
  });
  assert.ok(await page.$('#comment-quiet'));
  assert.equal((await page.textContent('.compose .stage-quiet'))?.trim() ?? '', 'Don’t start a run');
  assert.equal(await page.getAttribute('.compose .stage-quiet', 'title'), 'Applies to comments and replies. A run already in progress still receives them.');

  // Non-owner view of the same instance: sees view-only strip with Open Series Notes button, no composer or upload buttons.
  await page.evaluate(() => {
    data.owner = { ...data.owner, by: 'bob@demo.test' };
    data.starts = false;
    data.answerableAsks = [];
    render();
  });
  assert.match((await page.textContent('.compose.view-only .sub')) ?? '', /^Owned by .+\. View-only here — leave feedback or requests in Series Notes\.$/);
  assert.match(await page.textContent('#bar .state') ?? '', /^No run yet: .+ needs to select series credentials$/);
  assert.equal(await page.textContent('.compose.view-only [data-act=notes]'), 'Open Series Notes');
  assert.equal(await page.locator('#newcomment').count(), 0);
  assert.equal(await page.locator('#comment-request').count(), 0);
  assert.equal(await page.locator('#panes [data-act=add]').count(), 0);
  assert.equal(await page.locator('#bar [data-act=react]').count(), 0);
  await page.evaluate(() => {
    const orig = (window as any).__origCompose;
    data.owner = orig.owner;
    data.starts = orig.starts;
    data.answerableAsks = orig.answerableAsks;
    delete (window as any).__origCompose;
    render();
  });
  await page.click('#bar .state [data-act=ticks]');
  await page.waitForSelector('#pv [data-act=series-credentials]');
  await page.click('#pv [data-act=series-credentials]');
  await page.waitForSelector('#toasts .toast:text("Series credentials saved — comment or wake the instance to start a run")');
  await page.mouse.click(5, 5);
  assert.equal(await page.textContent('#bar .state'), 'No run yet');
});

test('markdown preview resolves relative image paths and dialog preserves scrollLeft on redraw', async () => {
  await page.evaluate(() => {
    pv = { title: 'notes.md', path: 'working/sub/notes.md', md: true, text: '![c](chart.png)\n![amp](a&b.png)\n![u](../../upload/x.png)\n![esc](../../../etc/passwd.png)\n![trav](working/../../x.png)\n![ext](https://evil.test/a.png)' };
    renderPv();
  });
  const imgs = await page.evaluate(() => [...document.querySelectorAll('#pv img.md')].map(i => ({ file: i.getAttribute('data-file'), src: i.getAttribute('src') })));
  const id = await page.evaluate(() => cur.i.id);
  assert.deepEqual(imgs, [
    { file: 'working/sub/chart.png', src: `/files/${id}/working/sub/chart.png` },
    { file: 'working/sub/a&b.png', src: `/files/${id}/working/sub/a%26b.png` },
    { file: 'upload/x.png', src: `/files/${id}/upload/x.png` },
  ]);

  // Dialog .pvb preserves scrollLeft across a live redraw.
  await page.evaluate(() => {
    pv = { title: 'wide.xlsx', path: 'working/wide.xlsx', sheets: [{ name: 'S1', rows: [Array.from({ length: 40 }, (_, i) => `column_${i}_value`)] }], sheet: 0 };
    renderPv();
    const b = document.querySelector('#pv .pvb') as HTMLElement;
    b.scrollLeft = 120;
    renderPv();
  });
  const left = await page.evaluate(() => (document.querySelector('#pv .pvb') as HTMLElement).scrollLeft);
  assert.ok(left > 0, `expected scrollLeft > 0 after redraw, got ${left}`);
  await page.click('#pv [data-act=unpv]');
});

test('conversation view defaults to Threaded and toggles cleanly to chronological Timeline with reply quotes', async () => {
  await page.evaluate(() => {
    delete localStorage.convView;
    ui.timeline = false;
    ui.audit = false;
    ui.open = true;
    data = {
      ...data,
      doc: { ...data.doc, status: 'open', items: [] },
      owner: { by: me.email },
      standing: {},
      waiting: [],
      log: [
        { seq: 1, op: 'create', by: me.email, at: '2026-11-27T01:00:00Z' },
        { seq: 2, op: 'comment', thread: 'c2', by: me.email, at: '2026-11-27T01:01:00Z', text: 'Thread A root' },
        { seq: 3, op: 'comment', thread: 'c3', by: 'agent', at: '2026-11-27T01:02:00Z', text: 'Thread B root' },
        { seq: 4, op: 'comment', thread: 'c2', parent: 2, by: 'agent', at: '2026-11-27T01:03:00Z', text: 'Reply to Thread A' },
      ],
    };
    threads = threadsOf();
    renderLog();
  });
  // Default: Threaded (c4 is nested inside c2's .kids, so DOM order is 2, 4, 3)
  const threadedOrder = await page.evaluate(() => [...document.querySelectorAll('#conv .post')].map(el => +(el as HTMLElement).dataset.seq!));
  assert.deepEqual(threadedOrder, [2, 4, 3]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#lh .view-seg button.sel')[0]?.textContent), 'Threaded');

  // Switch to Timeline: flat chronological order (2, 3, 4) with reply quote on c4
  await page.click('#lh .view-seg button[data-act="conv-view"]');
  const timelineOrder = await page.evaluate(() => [...document.querySelectorAll('#conv .post')].map(el => +(el as HTMLElement).dataset.seq!));
  assert.deepEqual(timelineOrder, [2, 3, 4]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#conv .kids').length), 0);
  const quote = await page.evaluate(() => document.querySelector('#conv .post[data-seq="4"] a.up')?.textContent ?? '');
  assert.match(quote, /c2: Thread A root/);
  assert.equal(await page.evaluate(() => localStorage.convView), 'timeline');

  // Switch back to Threaded
  await page.click('#lh .view-seg button[data-act="conv-view"]');
  assert.equal(await page.evaluate(() => localStorage.convView), 'threaded');
});

// An instance with a log 8,000 long and 162 items held the page for minutes: each tile scanned the log for its outcomes, and for
// each entry scanned it again for the latest duplicate. Tiles and list read the log once a render, item by item from an index.
test('the panes read a long log once a render, not once an item, in tiles and in the list, and still say outcomes, sends and versions', async () => {
  const result = await page.evaluate(() => {
    const saved = { data, threads, view: localStorage.view };
    const N = 400, M = 40, items: any[] = [], log: any[] = [{ seq: 1, op: 'create', by: me.email, at: '2026-11-27T01:00:00Z' }];
    const add = (e: any) => log.push({ seq: log.length + 1, at: '2026-11-27T02:00:00Z', ...e });
    for (let i = 0; i < M; i++) {
      items.push({ id: `i${i}`, kind: 'output', name: `F${i}`, file: `out/f${i}.txt` });
      add({ op: 'point', by: 'agent', item: `i${i}`, file: `out/f${i}.txt` });
      if (i % 5 === 0) add({ op: 'point', by: 'agent', item: `i${i}`, file: `out/f${i}.txt` });
      if (i % 4 === 0) add({ op: 'outcome', by: me.email, item: `i${i}`, text: 'ok' });
      if (i % 3 === 0) add({ op: 'delivered', by: 'agent', item: `i${i}`, to: 'x@demo.test', receipt: 'r' });
    }
    while (log.length < N) add({ op: 'hosts', run: 1 });
    data = { ...data, doc: { ...data.doc, status: 'open', items }, sums: {}, log };
    threads = threadsOf();
    let reads = 0;
    const counted = log.map(e => { const { op, ...rest } = e; return Object.defineProperty(rest, 'op', { get: () => (reads++, op), enumerable: true }); });
    data = { ...data, log: counted };
    const measure = (view: string) => {
      localStorage.view = view;
      reads = 0;
      renderPanes();
      return reads;
    };
    const tiles = measure('tiles');
    const shown = {
      outcomes: document.querySelectorAll('#outs .tile .corr').length,
      sent: document.querySelectorAll('#outs .tile .sent').length,
      v2: [...document.querySelectorAll('#outs .tile .ext')].filter(el => el.textContent!.includes('· v2')).length,
    };
    const list = innerWidth > 800 ? measure('list') : 0;
    data = saved.data;
    threads = saved.threads;
    if (saved.view === undefined) delete localStorage.view; else localStorage.view = saved.view;
    renderPanes();
    return { N, tiles, list, shown };
  });
  assert.ok(result.tiles <= 10 * result.N, `tiles read op ${result.tiles} times for a log ${result.N} long`);
  assert.ok(result.list <= 10 * result.N, `the list read op ${result.list} times for a log ${result.N} long`);
  assert.deepEqual(result.shown, { outcomes: 10, sent: 14, v2: 8 });
});

// The audit named each line's actor by scanning the log for its run, and each call's verdict by scanning it for its decision; the
// conversation scanned it for each comment's reactions and each run's end. The same long log, read a few times a render, not once a line.
test('the audit and the conversation read a long log a few times a render, not once a line, and still say who acted, verdicts, reactions and runs', async () => {
  const result = await page.evaluate(() => {
    const saved = { data, threads, lines, ui: { audit: ui.audit, timeline: ui.timeline, open: ui.open } };
    const R = 20, log: any[] = [{ seq: 1, op: 'create', by: me.email, at: '2026-11-27T01:00:00.000Z' }];
    const add = (e: any) => { const seq = log.length + 1; log.push({ seq, at: new Date(Date.parse('2026-11-27T01:00:00.000Z') + seq * 1000).toISOString(), ...e }); return seq; };
    for (let r = 1; r <= R; r++) {
      const c = add({ op: 'comment', by: me.email, text: `Ask ${r}` });
      log[c - 1].thread = `c${c}`;
      add({ op: 'react', by: me.email, on: c, up: true });
      add({ op: 'run', run: r, by: 'server', runner: me.email });
      for (let k = 0; k < 25; k++) add({ op: 'call', by: 'agent', run: r, name: 'graph', method: 'GET', path: `/x${k}`, status: 200, policy: { action: 'allow', ruleId: 'r1', decisionId: `d${r}-${k}` } });
      add({ op: 'verdict', by: 'server', run: r, decisionId: `d${r}-0`, action: 'deny', reason: 'too wide' });
      add({ op: 'done', run: r, by: 'server', cost: 0.01, rules: 1, thread: `c${c}` });
    }
    data = { ...data, doc: { ...data.doc, status: 'open', items: [] }, owner: { by: me.email }, standing: {}, waiting: [], noteStates: {}, run: null, log };
    threads = threadsOf();
    lines = [];
    let reads = 0;
    data = { ...data, log: log.map(e => { const { op, ...rest } = e; return Object.defineProperty(rest, 'op', { get: () => (reads++, op), enumerable: true }); }) };
    const measure = (f: () => void) => { reads = 0; f(); return reads; };
    Object.assign(ui, { open: true, audit: true });
    const audit = measure(() => renderAudit());
    const shownAudit = {
      yourAgent: [...document.querySelectorAll('#audit .e')].filter(el => el.textContent!.includes('Your agent called graph')).length,
      denied: [...document.querySelectorAll('#audit .e')].filter(el => el.textContent!.includes('called graph') && el.querySelector('.ba-pill.ba-warn')).length,
    };
    Object.assign(ui, { audit: false, timeline: false });
    const threaded = measure(() => renderLog(true));
    const shownConv = {
      runs: document.querySelectorAll('#conv .runl').length,
      notes: document.querySelectorAll('#conv .pnote').length,
    };
    ui.timeline = true;
    const timeline = measure(() => renderLog(true));
    data = saved.data;
    threads = saved.threads;
    lines = saved.lines;
    Object.assign(ui, saved.ui);
    renderLog(true);
    renderAudit();
    return { N: log.length, audit, threaded, timeline, shownAudit, shownConv };
  });
  for (const k of ['audit', 'threaded', 'timeline'] as const) assert.ok(result[k] <= 30 * result.N, `${k} read op ${result[k]} times for a log ${result.N} long`);
  assert.deepEqual(result.shownAudit, { yourAgent: 500, denied: 20 });
  assert.deepEqual(result.shownConv, { runs: 20, notes: 20 });
});

// Every instance event fetched the whole instance again, several MB on a long one: events that come close together share a fetch.
test('instance events that come close together share one fetch of the instance', async () => {
  const id = await page.evaluate(() => cur.i.id);
  let fetches = 0;
  const count = (r: any) => { if (new URL(r.request().url()).pathname === `/api/instances/${id}`) fetches++; return r.fallback(); };
  await page.route(`**/api/instances/${id}*`, count);
  try {
    await page.evaluate(async id => {
      for (let k = 0; k < 10; k++) { pend.add(id); drain(); await new Promise(ok => setTimeout(ok, 200)); }
      await new Promise(ok => setTimeout(ok, 1500));
    }, id);
  } finally {
    await page.unroute(`**/api/instances/${id}*`, count);
  }
  assert.ok(fetches >= 1 && fetches <= 4, `10 events over 2 s fetched the instance ${fetches} times`);
});

// A page open on a long instance heard of every instance it can see, ~25 events a minute, mostly others': each asked for a summary
// and drew the whole page again, the open instance's 8,000 entries too. Now another's event carries its row and touches the sidebar,
// a few seconds' worth at a time; a tree event takes the sidebar again, not the open instance; the open instance's own still draw it.
test('with 2,000 instances in the sidebar and one 8,000 entries long open, events for others touch only the sidebar, batched, without asking for summaries, and tree events keep the open instance', { timeout: 120_000 }, async t => {
  const X = 'a5c0ff5e1f00', origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    const realTree = await (await tab.request.get(`${origin}/api`)).json(), detail = await (await tab.request.get(`${origin}/api/instances/${X}`)).json();
    const w = realTree.find((w: any) => w.series.some((s: any) => s.instances.some((i: any) => i.id === X))), s = w.series.find((s: any) => s.instances.some((i: any) => i.id === X));
    const row = s.instances.find((i: any) => i.id === X), other = (id: string) => ({ ...row, id, label: id, status: 'closed', running: false, queued: false, asks: [], unread: false });
    for (let j = 0; j < 100; j++) w.series.push({ ...s, id: `fs${j}`, name: `Bulk ${j}`, instances: Array.from({ length: 20 }, (_, k) => other(`fk${j}-${k}`)) });
    const items = [...detail.doc.items], log = [...detail.log], at = (n: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + n * 1000).toISOString();
    const add = (e: any) => { const seq = log.length + 1; log.push({ seq, at: at(seq), ...e }); return seq; };
    add({ op: 'run', run: 900, by: 'server', runner: 'admin@demo.test' });
    for (let k = 0; k < 180; k++) {
      items.push({ id: `b${k}`, kind: k % 3 ? 'output' : 'input', name: `Bulk ${k}`, file: `out/b${k}.txt` });
      add({ op: 'point', by: 'agent', run: 900, item: `b${k}`, file: `out/b${k}.txt` });
    }
    for (let k = 0; k < 200; k++) { const c = add({ op: 'comment', by: k % 2 ? 'agent' : 'admin@demo.test', run: 900, text: `Note ${k}` }); log[c - 1].thread = `c${c}`; }
    while (log.length < 8000) add({ op: 'call', by: 'agent', run: 900, name: 'graph', method: 'GET', path: `/x${log.length}`, status: 200 });
    const big = { ...detail, doc: { ...detail.doc, items }, log };
    const asked = { summaries: 0, instance: 0, sidebar: 0 };
    await tab.route(u => u.pathname === '/api', r => (asked.sidebar++, r.fulfill({ json: realTree })));
    await tab.route(u => u.pathname === `/api/instances/${X}`, r => (asked.instance++, r.fulfill({ json: big })));
    await tab.route(u => u.pathname.endsWith('/summary'), r => (asked.summaries++, r.fulfill({ json: { ...other(r.request().url().split('/').at(-2)!), seriesNotes: { notes: 0, noteNotices: [] } } })));
    await tab.addInitScript(() => {
      const w = window as any;
      w.__streams = [];
      w.EventSource = class { url: string; readyState = 1; onmessage: any; onopen: any; onerror: any; constructor(url: string) { this.url = url; w.__streams.push(this); setTimeout(() => this.onopen?.(), 0); } close() {} };
      w.EventSource.CLOSED = 2;
    });
    await tab.goto(`${origin}/#/${X}`);
    await tab.waitForFunction(() => data?.log?.length >= 8000, undefined, { timeout: 30_000 });
    await tab.waitForTimeout(2500);
    await tab.evaluate(() => {
      const g = globalThis as any, c = g.__counts = { panes: 0, log: 0, audit: 0, side: 0, sideMs: [] as number[] };
      for (const [name, key] of [['renderPanes', 'panes'], ['renderLog', 'log'], ['renderAudit', 'audit']]) { const f = g[name]; g[name] = (...a: unknown[]) => (c[key as 'panes']++, f(...a)); }
      const side = g.renderSide;
      g.renderSide = (...a: unknown[]) => { const t = performance.now(); try { return side(...a); } finally { c.side++; c.sideMs.push(performance.now() - t); } };
    });
    Object.assign(asked, { summaries: 0, instance: 0, sidebar: 0 });
    // As a stream does, without waiting on what the page makes of it.
    const send = (data: unknown) => tab.evaluate(d => { (globalThis as any).__streams.at(-1).onmessage({ data: d }); }, JSON.stringify(data));
    const counts = () => tab.evaluate(() => (globalThis as any).__counts);

    // 50 events for others, over 5 s.
    for (let k = 0; k < 50; k++) { await send({ id: `fk${k % 10}-${k % 20}`, summary: { ...other(`fk${k % 10}-${k % 20}`), unread: true } }); await tab.waitForTimeout(100); }
    await tab.waitForTimeout(4000);
    let c = await counts();
    assert.deepEqual([c.panes, c.log, c.audit], [0, 0, 0], "others' events don't draw the open instance");
    assert.deepEqual([asked.summaries, asked.instance, asked.sidebar], [0, 0, 0], "others' events ask for nothing");
    t.diagnostic(`50 events for others: sidebar drawn ${c.side} times, slowest ${Math.max(...c.sideMs).toFixed(1)} ms`);
    assert.ok(c.side >= 1 && c.side <= 3, `50 events over 5 s drew the sidebar ${c.side} times`);
    assert.ok(Math.max(...c.sideMs) <= 100, `the sidebar of 2,000 instances took ${Math.max(...c.sideMs).toFixed(0)} ms`);
    assert.equal(await tab.evaluate(() => tree.flatMap((w: any) => w.series.flatMap((s: any) => s.instances)).find((i: any) => i.id === 'fk3-3').unread), true, 'the row the event carried is the row shown');

    // 5 tree events: the sidebar again, the open instance kept.
    for (let k = 0; k < 5; k++) { await send({ id: 'tree' }); await tab.waitForTimeout(200); }
    await tab.waitForTimeout(5000);
    assert.equal(asked.instance, 0, "a tree event doesn't fetch the open instance again");
    assert.ok(asked.sidebar >= 1 && asked.sidebar <= 3, `5 tree events took the sidebar ${asked.sidebar} times`);

    // 5 of the open instance's own events, over 1 s: drawn, without asking for its summary.
    await tab.evaluate(() => Object.assign((globalThis as any).__counts, { panes: 0, log: 0, audit: 0 }));
    for (let k = 0; k < 5; k++) { await send({ id: X, summary: row }); await tab.waitForTimeout(200); }
    await tab.waitForTimeout(2500);
    c = await counts();
    assert.ok(asked.instance >= 1 && asked.instance <= 3, `5 events for the open instance fetched it ${asked.instance} times`);
    assert.ok(c.panes >= 1, 'its own events draw the open instance');
    assert.equal(asked.summaries, 0, 'nor do they ask for its summary');
    assert.match(await tab.evaluate(() => (globalThis as any).__streams.at(-1).url), /\/api\/events\?v=2$/);

    // A row heard before a newer sidebar came is older than it: it isn't put back over it when its batch goes.
    await send({ id: 'fk1-1', summary: { ...other('fk1-1'), status: 'open' } });
    w.series.find((s: any) => s.id === 'fs1').instances.find((i: any) => i.id === 'fk1-1').status = 'closed';
    await tab.evaluate(() => refresh());
    await tab.waitForTimeout(4500);
    assert.equal(await tab.evaluate(() => tree.flatMap((w: any) => w.series.flatMap((s: any) => s.instances)).find((i: any) => i.id === 'fk1-1').status), 'closed', 'a row older than the sidebar is dropped');
  } finally {
    await tab.close();
  }
});

test('Waiting on you ignores series notes, separates red actionable count from legacy FYI note notices, and offers Dismiss all for settled notices', async () => {
  const origin = new URL(page.url()).origin;
  const noteWriter = 'note-batch-writer@demo.test';
  const noteOwner = 'note-batch-owner@demo.test';
  entra.who.as = noteOwner;
  const owner = await browser.newPage();
  await owner.goto(`${origin}/auth/login`);
  entra.who.as = noteWriter;
  const writer = await browser.newPage();
  await writer.goto(`${origin}/auth/login`);
  entra.who.as = 'admin@demo.test';
  try {
    const ws = 'wlegacynotices', s1 = 'slegacya', i1 = 'ilegacya', s2 = 'slegacyb';
    await page.evaluate(ws => api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ archived: false }) }), ws);

    // Series notes are a chronological log: never settleable (400) and emit zero Waiting on you notices.
    const { n1 } = await writer.evaluate(async ([s1, i1]) => {
      const n = await writeMessage({ series: s1, text: 'Chrono series note' });
      const denied = await fetch('/api/messages', { method: 'POST', body: JSON.stringify({ instance: i1, text: 'Blocked instance note' }) });
      if (denied.status !== 403) throw new Error(`expected 403 on non-owner instance note, got ${denied.status}`);
      return { n1: n.id };
    }, [s1, i1]);
    await owner.evaluate(async ([s1, s2, i1, n1]) => {
      const badSettle = await fetch('/api/messages', { method: 'POST', body: JSON.stringify({ series: s1, id: n1, how: 'taken', text: 'Cannot settle' }) });
      if (badSettle.status !== 400) throw new Error(`expected 400 settling series note, got ${badSettle.status}`);
      await writeMessage({ series: s2, text: 'Chrono series note on Beta' });
      // Settle the 2 legacy instance-anchored cN notes on AlphaLegacy/Jan
      await writeMessage({ instance: i1, id: 'c2', how: 'taken', text: 'Applied one' });
      await writeMessage({ instance: i1, id: 'c3', how: 'aside', text: 'Applied two' });
    }, [s1, s2, i1, n1]);

    // 1. Writer has 0 actionable and 3 legacy FYIs (2 settled cN + 1 open cN; series notes contribute 0): badge must be muted .fyi "3", no red .q
    await writer.goto(`${origin}/#/${i1}`);
    await writer.locator('.row.waits').waitFor();
    assert.equal(await writer.locator('.row.waits .q').count(), 0, 'FYIs alone never show a red actionable badge');
    assert.equal((await writer.locator('.row.waits .fyi').innerText()).trim(), '3');

    // 2. Add actionable rows: 1 question + 1 proposal + 1 request = 3 actionable rows, alongside 3 FYIs
    await writer.evaluate(([s2, i1, email]) => {
      const s = tree.flatMap(w => w.series).find(x => x.id === s2);
      const inst = tree.flatMap(w => w.series).flatMap(x => x.instances).find(x => x.id === i1);
      s.requests = [{ id: 'req1', from: 'note-batch-owner@demo.test', label: 'Feb', at: new Date().toISOString() }];
      inst.asks = [{ who: email, kind: 'question' }, { who: email, kind: 'proposal' }];
      me.role = 'admin';
      renderSide();
    }, [s2, i1, noteWriter]);
    assert.equal((await writer.locator('.row.waits .q').innerText()).trim(), '3', 'red badge counts actionable rows, never FYIs');
    assert.equal((await writer.locator('.row.waits .fyi').innerText()).trim(), '· 3', 'FYIs show separately in muted style');
    await writer.evaluate(([s2, i1]) => {
      const s = tree.flatMap(w => w.series).find(x => x.id === s2);
      const inst = tree.flatMap(w => w.series).flatMap(x => x.instances).find(x => x.id === i1);
      s.requests = []; inst.asks = []; me.role = 'user';
      renderSide();
    }, [s2, i1]);

    // 3. Open Waiting on you, verify Dismiss all settles both settled notices while keeping the open notice
    await writer.click('#tree [data-act=waiting]');
    await writer.locator('#pv .wt-head [data-act=note-dismiss-all]').waitFor();
    assert.match(await writer.locator('#pv .wt-head').innerText(), /Settled notes \(2\)/);
    assert.equal(await writer.locator('#pv .note-notice').count(), 3);
    const [dismissed] = await Promise.all([
      writer.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + '/api/messages'),
      writer.click('#pv [data-act=note-dismiss-all]'),
    ]);
    assert.deepEqual(dismissed.request().postDataJSON(), { dismissAll: 'settled' });
    await writer.locator('#pv .wt-head').waitFor({ state: 'detached' });
    assert.equal(await writer.locator('#pv .note-notice').count(), 1, 'open note notice stays');
    assert.match(await writer.locator('#pv .note-notice').innerText(), /Open FYI for writer/);
    assert.equal(await writer.locator('.row.waits .q').count(), 0);
    assert.equal((await writer.locator('.row.waits .fyi').innerText()).trim(), '1');
    await page.evaluate(ws => api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ archived: true }) }), ws);
  } finally {
    entra.who.as = 'admin@demo.test';
    await Promise.all([owner.close(), writer.close()]);
  }
});

test('strict executive instances: owner quiet staging works for comments and uploads while non-owners get view-only instance UI and Series Notes handoff', async () => {
  const origin = new URL(page.url()).origin;
  const ownerCtx = await browser.newContext(), viewerCtx = await browser.newContext();
  const owner = await ownerCtx.newPage(), viewer = await viewerCtx.newPage();
  entra.who.as = 'strict-owner@demo.test';
  await owner.goto(`${origin}/auth/login`);
  entra.who.as = 'strict-viewer@demo.test';
  await viewer.goto(`${origin}/auth/login`);
  entra.who.as = 'admin@demo.test';
  try {
    const ws = await page.evaluate(async () => {
      const { id } = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'StrictExecUI' }) });
      await api(`/api/workspaces/${id}`, { method: 'PUT', body: JSON.stringify({ owners: ['admin@demo.test'], members: ['strict-owner@demo.test', 'strict-viewer@demo.test'] }) });
      return id;
    });
    const { sid, iid } = await owner.evaluate(async ws => {
      const { id: sid } = await api('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'StrictPack', logins: [], autonomous: true }) });
      const { id: iid } = await api(`/api/series/${sid}/instances`, { method: 'POST', body: JSON.stringify({ label: 'Nov', quiet: true }) });
      return { sid, iid };
    }, ws);

    // Owner sees #comment-quiet when series can start runs; checking it stages both comments and file uploads without starting a run.
    await owner.goto(`${origin}/#/${iid}`);
    await owner.waitForSelector('#comment-quiet');
    await owner.check('#comment-quiet');
    const [commentReq] = await Promise.all([
      owner.waitForRequest(r => r.method() === 'POST' && r.url() === `${origin}/api/messages`),
      (async () => {
        await owner.fill('#newcomment', 'First staged comment');
        await owner.click('.compose [data-act=comment]');
      })(),
    ]);
    assert.deepEqual(commentReq.postDataJSON(), { instance: iid, text: 'First staged comment', files: [], quiet: true });
    await owner.waitForSelector('#conv .pb:text-is("First staged comment")');

    // Positive control: owner sees sidebar + (new-instance) for their series.
    assert.equal(await owner.locator(`[data-act=new-instance][data-id="${sid}"]`).count(), 1, 'owner has + New instance button');

    // Pane uploads via #ins Add files ignore the composer's #comment-quiet checkbox (which stays checked for comments).
    assert.equal(await owner.locator('#comment-quiet').isChecked(), true, 'Don’t start a run stays checked after staged comment');
    const [fc] = await Promise.all([
      owner.waitForEvent('filechooser'),
      owner.click('#ins [data-act=add]'),
    ]);
    const [uploadReq] = await Promise.all([
      owner.waitForRequest(r => r.method() === 'POST' && r.url().includes(`/api/instances/${iid}/upload`)),
      fc.setFiles({ name: 'staged.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') }),
    ]);
    await owner.waitForSelector('#ins .tile .fn:text-is("staged.csv")');
    assert.doesNotMatch(uploadReq.url(), /[?&]quiet=1(&|$)/, 'pane uploads do not inherit composer #comment-quiet');

    // Non-owner sees no sidebar +, no Add files, view-only compose with Open Series Notes, and read-only reactions.
    await viewer.goto(`${origin}/#/${iid}`);
    await viewer.waitForSelector('#conv .compose.view-only');
    assert.equal(await viewer.locator(`[data-act=new-instance][data-id="${sid}"]`).count(), 0, 'non-owner has no + New instance button');
    assert.equal(await viewer.locator('#panes [data-act=add]').count(), 0, 'non-owner has no Add files button');
    assert.equal(await viewer.locator('#newcomment').count(), 0, 'non-owner has no instance comment box');
    assert.equal(await viewer.locator('#conv .react, #bar .react').count(), 0, 'thumbs reactions are removed from UI');
    await viewer.click('#conv .compose.view-only [data-act=notes]');
    await viewer.waitForSelector('#pv .pvh b:text-is("Notes on StrictPack")');

    // Close the instance: plain workspace member sees no Record outcome; owner does.
    await owner.evaluate(iid => api(`/api/instances/${iid}/close`, { method: 'POST', body: '{}' }), iid);
    await viewer.reload();
    await viewer.waitForSelector('#bar .state:has-text("Closed")');
    assert.equal(await viewer.locator('#conv [data-act=outcome]').count(), 0, 'plain member sees no Record outcome on closed instance');
    await owner.reload();
    await owner.waitForSelector('#conv [data-act=outcome]');

    await page.evaluate(ws => api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ archived: true }) }), ws);
  } finally {
    entra.who.as = 'admin@demo.test';
    await Promise.all([ownerCtx.close(), viewerCtx.close()]);
  }
});

test('toggleAudit() ignores stale trace responses after switching instances', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const traceStarted = Promise.withResolvers<void>(), releaseTrace = Promise.withResolvers<void>();
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    if (!await tab.locator('#log.open').count()) await tab.click('#bar [data-act=panel]');
    await tab.route('**/api/instances/a5c0ff5e1f00/trace*', async route => {
      traceStarted.resolve();
      await releaseTrace.promise;
      await route.fulfill({ json: [{ kind: 'say', at: '2026-08-01T09:11:00.000Z', text: 'STALE_A_TRACE' }] });
    });
    await tab.click('#log .seg [data-act=audit]');
    await traceStarted.promise;
    await tab.evaluate(() => { location.hash = '#/a5c0ff5e1f01'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-11")');
    await tab.locator('#audit .e', { hasText: 'called adb' }).first().waitFor();
    releaseTrace.resolve();
    await tab.waitForTimeout(100);
    assert.equal(await tab.locator('#audit .e', { hasText: 'STALE_A_TRACE' }).count(), 0);
    assert.ok(await tab.locator('#audit .e', { hasText: 'called adb' }).count() > 0);
    assert.match(await tab.evaluate(() => linesKey), /^\/api\/instances\/a5c0ff5e1f01:/);
  } finally {
    releaseTrace.resolve();
    await tab.close();
  }
});

test('renderAudit() ignores stale linesKey from another instance', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f01`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-11")');
    await tab.evaluate(() => {
      ui.open = true;
      ui.audit = true;
      lines = [{ kind: 'say', at: '2026-08-01T09:11:00.000Z', text: 'STALE_OTHER_INSTANCE_TRACE' }];
      linesKey = '/api/instances/a5c0ff5e1f00:1';
      renderAudit();
    });
    assert.equal(await tab.locator('#audit .e', { hasText: 'STALE_OTHER_INSTANCE_TRACE' }).count(), 0);
    await tab.evaluate(() => {
      linesKey = '/api/instances/a5c0ff5e1f01:1';
      renderAudit();
    });
    assert.equal(await tab.locator('#audit .e', { hasText: 'STALE_OTHER_INSTANCE_TRACE' }).count(), 1);
  } finally {
    await tab.close();
  }
});

test('#/<workspace> pins resolved hash to the instance id so subsequent refreshes never jump series', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(`${origin}/#/1b3031035ff6`);
    await tab.waitForFunction(() => !!cur?.i?.id);
    const pinned = await tab.evaluate(() => ({ w: cur.w.id, s: cur.s.id, i: cur.i.id, hash: location.hash }));
    assert.equal(pinned.w, '1b3031035ff6');
    assert.equal(pinned.hash, `#/${pinned.i}`, 'workspace hash is pinned to the resolved instance id');

    // Make a different series in the same workspace appear running on the next /api response.
    const realTree = await (await tab.request.get(`${origin}/api`)).json();
    const ws = realTree.find((w: any) => w.id === '1b3031035ff6');
    const otherSeries = ws.series.find((s: any) => s.id !== pinned.s && !s.archived && s.instances.length);
    assert.ok(otherSeries, 'workspace has another series');
    otherSeries.instances[0].running = true;
    await tab.route(u => u.pathname === '/api', route => route.fulfill({ json: realTree }));
    await tab.evaluate(() => refresh({ keepOpen: true }));
    const after = await tab.evaluate(() => ({ s: cur.s.id, i: cur.i.id, hash: location.hash }));
    assert.deepEqual(after, { s: pinned.s, i: pinned.i, hash: `#/${pinned.i}` });
  } finally {
    await tab.close();
  }
});

test('Needs you unfolds a collapsed question for Reply or proposal for review while keeping the draft', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    const baseDetail = await (await tab.request.get(`${origin}/api/instances/a5c0ff5e1f07`)).json();
    const at = '2026-07-02T09:05:00.000Z';
    const detail = {
      ...baseDetail,
      doc: { status: 'open', items: [] },
      log: [
        { seq: 1, at: '2026-07-02T09:00:00.000Z', by: 'admin@demo.test', op: 'create', from: null, logins: [] },
        { seq: 2, at, by: 'agent', op: 'comment', thread: 'c2', text: 'Which account does it go to?', ask: 'question' },
        { seq: 3, at, by: 'agent', op: 'comment', thread: 'c3', text: 'I will send the pack.', ask: 'proposal' },
      ],
      waiting: [{ who: 'admin@demo.test', seq: 2 }, { who: 'admin@demo.test', seq: 3 }],
      answerableAsks: [2],
      decidableProposals: [3],
      standing: {},
      noteStates: {},
    };
    await tab.route(u => u.pathname === '/api/instances/a5c0ff5e1f07', route => route.fulfill({ json: detail }));
    await tab.goto(`${origin}/#/a5c0ff5e1f07`);
    await tab.waitForSelector('#bar h1 .t:text-is("January")');
    if (!await tab.locator('#log.open').count()) await tab.click('#bar [data-act=panel]');
    await tab.waitForSelector('#conv .post[data-seq="2"]');
    await tab.waitForSelector('#conv .post[data-seq="3"]');

    await tab.click('#conv .post[data-seq="2"] .fold');
    await tab.waitForSelector('#conv .post.folded[data-seq="2"]');
    await tab.click('#conv .post[data-seq="3"] .fold');
    await tab.waitForSelector('#conv .post.folded[data-seq="3"]');

    // Close the drawer so Needs you displays the per-item Reply and Review proposal links.
    await tab.click('#bar [data-act=panel]');
    await tab.click('#needs [data-act=reply][data-seq="2"]');
    assert.equal(await tab.locator('#conv .post.folded[data-seq="2"]').count(), 0);
    await tab.waitForSelector('#conv .post[data-seq="2"] > .reply[data-mode="reply"]:not([hidden])');
    assert.equal(await tab.evaluate(() => document.activeElement === document.querySelector('#conv .post[data-seq="2"] > .reply[data-mode="reply"] textarea')), true);

    const questionDraft = tab.locator('#conv .post[data-seq="2"] > .reply textarea');
    await questionDraft.fill('Keep this unfinished reply.');
    await tab.click('#bar [data-act=panel]');
    await tab.locator('#needs').getByRole('button', { name: 'Review proposal' }).click();
    const post = tab.locator('#conv .post[data-seq="3"]');
    assert.equal(await post.locator(':scope > .pb').innerText(), 'I will send the pack.');
    assert.equal(await post.locator(':scope > .reply:not([hidden])').count(), 0, 'review does not open a decision box');
    assert.equal(await post.evaluate(el => document.activeElement === el), true, 'focus starts at the proposal');
    assert.equal(await questionDraft.inputValue(), 'Keep this unfinished reply.');
  } finally {
    await tab.close();
  }
});

test('QuotaExceededError in markSeen() does not abort render() or leave previous instance tiles on screen, and seen:* entries are capped at 200', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const pageErrors: Error[] = [];
  tab.on('pageerror', err => pageErrors.push(err));
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f05`);
    await tab.waitForSelector('#steps .tile .fn:text-is("Invoices")');
    await tab.evaluate(() => {
      localStorage.removeItem('seen:/api/instances/3d70f7ca6f20');
      localStorage.setItem = () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); };
    });
    await tab.evaluate(() => { location.hash = '#/3d70f7ca6f20'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-08-30")');
    await tab.waitForSelector('#ins .tile .fn:text-is("AR aging")');
    assert.equal(await tab.locator('#steps .tile .fn:text-is("Invoices")').count(), 0);
    assert.equal(await tab.locator('#steps .tile .fn:text-is("Eligible AR")').count(), 1);
    assert.equal(pageErrors.length, 0);

    // Also verify seen:* entries are capped at 200 when localStorage works normally.
    const remaining = await tab.evaluate(() => {
      delete (localStorage as unknown as { setItem?: unknown }).setItem;
      for (let k = 0; k < 210; k++) localStorage.setItem(`seen:/api/instances/old-${k}`, '{}');
      markSeen([]);
      return Object.keys(localStorage).filter(k => k.startsWith('seen:')).length;
    });
    assert.ok(remaining <= 200, `expected <= 200 seen:* entries, got ${remaining}`);
  } finally {
    await tab.close();
  }
});

test('/ and /cli respond with frame-ancestors none and x-frame-options DENY', async () => {
  const origin = new URL(page.url()).origin;
  for (const path of ['/', '/cli']) {
    const res = await page.request.get(`${origin}${path}`);
    assert.equal(res.status(), 200, `${path} status`);
    assert.equal(res.headers()['content-security-policy'], "frame-ancestors 'none'", `${path} CSP`);
    assert.equal(res.headers()['x-frame-options'], 'DENY', `${path} X-Frame-Options`);
  }
});

test('layout polish: #lh controls never overlap or clip at 1440x900 and 1280x720', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#log.open #lh');
    for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
      await tab.setViewportSize(vp);
      const res = await tab.evaluate(() => {
        const lh = document.querySelector('#lh')!.getBoundingClientRect();
        const controls = [...document.querySelectorAll('#lh button')].map(el => {
          const r = el.getBoundingClientRect();
          return { label: el.textContent?.trim() ?? '', x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        });
        return { lh: { x: lh.x, y: lh.y, right: lh.right, bottom: lh.bottom }, controls };
      });
      assert.deepEqual(res.controls.map(c => c.label), ['Conversation', 'Audit', '×', 'Threaded', 'Timeline']);
      for (const c of res.controls) {
        assert.ok(c.width > 0 && c.height > 0, `${vp.width}x${vp.height}: ${c.label} is visible`);
        assert.ok(c.x >= res.lh.x - 1 && c.right <= res.lh.right + 1, `${vp.width}x${vp.height}: ${c.label} stays inside #lh horizontally`);
        assert.ok(c.y >= res.lh.y - 1 && c.bottom <= res.lh.bottom + 1, `${vp.width}x${vp.height}: ${c.label} stays inside #lh vertically`);
      }
      for (let i = 0; i < res.controls.length; i++) {
        for (let j = i + 1; j < res.controls.length; j++) {
          const a = res.controls[i], b = res.controls[j];
          const overlapX = Math.min(a.right, b.right) - Math.max(a.x, b.x);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
          assert.ok(overlapX <= 0.5 || overlapY <= 0.5, `${vp.width}x${vp.height}: ${a.label} and ${b.label} must not overlap`);
        }
      }
    }
  } finally {
    await tab.close();
  }
});

test('layout polish: Tiles/List/Key controls never cover the bottom Output tile', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 720 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#panes');
    const boxes = await tab.evaluate(() => {
      const items = Array.from({ length: 10 }, (_, k) => ({
        id: `out-${k}`, kind: 'output', name: `Monthly Output Report ${k + 1}`, file: `working/report_${k + 1}.xlsx`,
      }));
      data = { ...data, doc: { ...data.doc, status: 'open', items }, sums: {} };
      renderPanes();
      const outs = document.querySelector('#outs')!;
      outs.scrollTop = outs.scrollHeight;
      const last = outs.querySelector('.tile:last-of-type')!.getBoundingClientRect();
      const view = document.querySelector('#view')!.getBoundingClientRect();
      const key = document.querySelector('.key')!.getBoundingClientRect();
      return {
        last: { x: last.x, y: last.y, right: last.right, bottom: last.bottom },
        view: { x: view.x, y: view.y, right: view.right, bottom: view.bottom },
        key: { x: key.x, y: key.y, right: key.right, bottom: key.bottom },
      };
    });
    for (const [name, ctrl] of [['#view', boxes.view], ['.key', boxes.key]] as const) {
      const overlapX = Math.min(boxes.last.right, ctrl.right) - Math.max(boxes.last.x, ctrl.x);
      const overlapY = Math.min(boxes.last.bottom, ctrl.bottom) - Math.max(boxes.last.y, ctrl.y);
      assert.ok(overlapX <= 0 || overlapY <= 0, `${name} must not overlap the last output tile`);
    }
  } finally {
    await tab.close();
  }
});

test('layout polish: .say markdown tables scroll horizontally without crushing columns and More collapse stays clean', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 720 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#log.open');
    const metrics = await tab.evaluate(() => {
      const rows = Array.from({ length: 12 }, (_, k) =>
        `| 实体${k + 1} (LF HK Trading) | 利丰贸易有限公司 | HKD | ${(123456.78 + k * 1000).toFixed(2)} | 2026-12-${String(k + 10).padStart(2, '0')} | Pending Finance Approval |`,
      );
      const text = [
        'Payment funding summary for this week:',
        '',
        '| Entity Code | 付款实体名称 | Currency | Amount (HKD) | Value Date | Approval Status |',
        '| --- | --- | --- | --- | --- | --- |',
        ...rows,
      ].join('\n');
      data = {
        ...data,
        doc: { ...data.doc, status: 'open', items: [] },
        owner: { by: me.email },
        standing: {},
        waiting: [],
        log: [
          { seq: 1, at: '2026-12-09T09:00:00Z', by: me.email, op: 'create' },
          { seq: 2, at: '2026-12-09T09:05:00Z', by: 'agent', op: 'comment', thread: 'c2', text },
        ],
      };
      ui.open = true;
      ui.audit = false;
      ui.full.clear();
      threads = threadsOf();
      renderLog(true);
      const wrap = document.querySelector('#conv .post[data-seq="2"] .say .md-table') as HTMLElement;
      const collapsedRows = wrap.querySelectorAll('tr').length;
      const headerCells = [...wrap.querySelectorAll('tr:first-child td')].map(td => {
        const r = td.getBoundingClientRect();
        return { width: r.width, height: r.height };
      });
      const collapsedScrollable = wrap.scrollWidth > wrap.clientWidth;
      const overflowX = getComputedStyle(wrap).overflowX;
      return { collapsedRows, collapsedScrollable, overflowX, headerCells, hasMore: !!document.querySelector('#conv .post[data-seq="2"] a.more') };
    });
    assert.equal(metrics.overflowX, 'auto');
    assert.equal(metrics.collapsedScrollable, true, 'wide 6-column table scrolls horizontally inside .md-table');
    assert.equal(metrics.collapsedRows, 5, 'collapsed preview shows header + 4 complete rows without slicing mid-table');
    assert.equal(metrics.hasMore, true);
    for (const c of metrics.headerCells) {
      assert.ok(c.width >= 60, `header cell width ${c.width}px should not be crushed`);
      assert.ok(c.height <= 36, `header cell height ${c.height}px should stay single-line`);
    }
    await tab.click('#conv .post[data-seq="2"] a.more');
    const expandedRows = await tab.locator('#conv .post[data-seq="2"] .say .md-table tr').count();
    assert.equal(expandedRows, 13, 'clicking More expands the full 13-row table');
  } finally {
    await tab.close();
  }
});

test('layout polish: header drops thumbs, gives long ungrouped task titles full width, and renders distinct conversation action buttons', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 720 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1');
    const info = await tab.evaluate(() => {
      cur = {
        ...cur,
        s: { ...cur.s, single: true },
        i: { ...cur.i, label: 'F37M_006_Payment Processing and Weekly Bank Funding Reconciliation Review' },
      };
      renderBar();
      const title = document.querySelector('#bar h1 .title-text')!.getBoundingClientRect();
      const settings = document.querySelector('#bar [data-act=settings]')!.getBoundingClientRect();
      const replyBtn = document.querySelector('#conv .pa .pa-btn.reply-to') as HTMLElement | null;
      const replyStyle = replyBtn ? getComputedStyle(replyBtn) : null;
      return {
        titleWidth: title.width,
        titleBottom: title.bottom,
        settingsTop: settings.top,
        reactCount: document.querySelectorAll('.react, .reacts').length,
        replyBorder: replyStyle ? parseFloat(replyStyle.borderTopWidth) : 0,
      };
    });
    assert.ok(info.titleWidth >= 300, `long title should keep comfortable width, got ${info.titleWidth}px`);
    assert.ok(info.settingsTop >= info.titleBottom - 2, 'action buttons sit below the title row');
    assert.equal(info.reactCount, 0, 'thumbs up/down reactions removed from UI');
    if (info.replyBorder > 0) assert.ok(info.replyBorder >= 1, 'Reply action button has visible border');
  } finally {
    await tab.close();
  }
});

test('layout polish: modal headers avoid mid-word break-all, Wakes input fits placeholder, and /favicon.ico returns 200', async () => {
  const origin = new URL(page.url()).origin;
  const fav = await page.request.get(`${origin}/favicon.ico`);
  assert.equal(fav.status(), 200);
  assert.match(fav.headers()['content-type'] ?? '', /^image\/svg\+xml/);

  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 720 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar [data-act=wakes]');
    await tab.evaluate(() => {
      cur = { ...cur, i: { ...cur.i, label: 'Weekly payment funding reconciliation check' } };
      renderBar();
    });
    await tab.click('#bar [data-act=wakes]');
    await tab.waitForSelector('#pv[open] .wakerow .wtext');
    const modal = await tab.evaluate(() => {
      const hdr = document.querySelector('#pv .pvh b')!;
      const hs = getComputedStyle(hdr);
      const inp = document.querySelector('#pv .wakerow .wtext') as HTMLInputElement;
      const ir = inp.getBoundingClientRect();
      return {
        wordBreak: hs.wordBreak,
        overflowWrap: hs.overflowWrap,
        inputWidth: ir.width,
        placeholder: inp.placeholder,
      };
    });
    assert.equal(modal.wordBreak, 'normal');
    assert.equal(modal.overflowWrap, 'break-word');
    assert.equal(modal.placeholder, 'Message for the run (optional)');
    assert.ok(modal.inputWidth >= 300, `Wakes message input should span full modal width so placeholder is never clipped, got ${modal.inputWidth}px`);
  } finally {
    await tab.close();
  }
});

test('deep-linking #/<id> expands collapsed workspace/series and Show closed for closed instances, highlights active row, and scrolls without jumping when visible', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('a.row.inst.on[href="#/a5c0ff5e1f00"]');

    // Collapse the workspace and series completely, then deep-link to a closed instance in another series of that workspace.
    await tab.evaluate(() => {
      expanded.clear();
      localStorage.expanded = '[]';
      showClosed.clear();
      renderSide();
    });
    assert.equal(await tab.locator('#tree a.row.inst[href="#/3d70f7ca6f20"]').count(), 0, 'closed target hidden while workspace is folded');

    await tab.evaluate(() => { location.hash = '#/3d70f7ca6f20'; });
    await tab.waitForSelector('#bar h1 .t:text-is("2026-08-30")');
    await tab.waitForSelector('#tree a.row.inst.on[href="#/3d70f7ca6f20"]');
    // Workspace & series are expanded, and Show closed is expanded for that series (showing its other closed siblings too).
    assert.match(await tab.locator('#tree [data-act=toggle-closed][data-id=d83e3e5c41da]').innerText(), /^Hide closed/);
    assert.equal(await tab.locator('#tree a.row.inst[href="#/4647a9f73aac"]').count(), 1, 'closed siblings visible after Show closed auto-expansion');

    // Navigating back to an open instance keeps sidebar synced and does not jump scrollTop when row is already visible.
    await tab.evaluate(() => {
      const orig = Element.prototype.scrollIntoView;
      (window as any).__scrollCalls = 0;
      Element.prototype.scrollIntoView = function (arg?: any) {
        (window as any).__scrollCalls++;
        return orig.call(this, arg);
      };
    });
    const scrollBefore = await tab.evaluate(() => $('#tree')!.scrollTop);
    await tab.evaluate(() => { location.hash = '#/cec3e476c710'; });
    await tab.waitForSelector('#tree a.row.inst.on[href="#/cec3e476c710"]');
    const scrollAfterVisible = await tab.evaluate(() => ({ top: $('#tree')!.scrollTop, calls: (window as any).__scrollCalls }));
    assert.equal(scrollAfterVisible.top, scrollBefore, 'already-visible row does not jump sidebar scroll');
    assert.equal(scrollAfterVisible.calls, 0, 'already-visible row skips scrollIntoView');

    // Constrain #tree height so a lower row is genuinely off-screen, then deep-link to it and verify scrollIntoView({ block: "nearest" }) brings it into view.
    await tab.evaluate(() => {
      const el = $('#tree') as HTMLElement;
      el.style.maxHeight = '70px';
      el.scrollTop = 0;
      (window as any).__scrollArgs = [];
      const orig = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (arg?: any) {
        (window as any).__scrollArgs.push(arg);
        return orig.call(this, arg);
      };
      location.hash = '#/a5c0ff5e1f05';
    });
    await tab.waitForSelector('#tree a.row.inst.on[href="#/a5c0ff5e1f05"]');
    const scrolled = await tab.evaluate(() => {
      const treeEl = $('#tree')!.getBoundingClientRect();
      const rowEl = $('#tree a.row.inst.on[href="#/a5c0ff5e1f05"]')!.getBoundingClientRect();
      return {
        args: (window as any).__scrollArgs,
        inView: rowEl.top >= treeEl.top - 1 && rowEl.bottom <= treeEl.bottom + 1,
      };
    });
    assert.deepEqual(scrolled.args, [{ block: 'nearest' }]);
    assert.equal(scrolled.inView, true, 'off-screen active row scrolled into sidebar viewport');
  } finally {
    await tab.close();
  }
});


test('Historical execpolicy proposals render plain-language prose without legacy Approval scope cards', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    const xss = '<img src=x onerror="window.__epXss=1">';
    const detail = {
      doc: { rev: 1, status: 'open', items: [] },
      log: [
        { seq: 1, at: '2026-11-27T09:59:00Z', by: 'admin@demo.test', op: 'create' },
        {
          seq: 2, at: '2026-11-27T10:00:00Z', by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null,
          ask: 'proposal', run: 1, text: 'Highlight totals in yellow?',
          execpolicy: {
            action: 'graph:excel_write',
            target: "/v1.0/drives/b!T-ItM2Swakui1234567890/items/01REVWGRVB1234567890/workbook/worksheets/SAH-KOHL/range(address='I1205:I1208')/format/font",
            maxUses: 1,
          },
        },
        {
          seq: 3, at: '2026-11-27T10:01:00Z', by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null,
          ask: 'proposal', run: 1, text: 'Email partner pack?',
          execpolicy: { action: 'graph:sendMail', domains: ['partner.test', 'bank.example'], maxUses: 2 },
        },
        {
          seq: 4, at: '2026-11-27T10:02:00Z', by: 'agent', op: 'comment', thread: 'c4', item: null, ref: null,
          ask: 'proposal', run: 1, text: 'Upload Q4 workbook?',
          execpolicy: { action: 'graph:file_write', target: `/v1.0/drives/d1/root:/Finance/${xss}.xlsx:/content`, maxUses: 1 },
        },
      ],
      owner: { by: 'admin@demo.test', logins: [], ticked: [], epoch: 1, consent: { by: 'admin@demo.test', at: '2026-11-27T09:59:00Z', workspace: '1b3031035ff6', logins: [], autonomous: false } },
      starts: true, run: null, queued: false, previous: null, sums: {}, waiting: [], decidableProposals: [2, 3, 4], standing: {}, noteStates: {}, noteNotices: [], held: [],
    };
    await tab.route(u => u.pathname === '/api/instances/a5c0ff5e1f00', route => route.fulfill({ json: detail }));
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#conv .post[data-seq="2"]');

    assert.equal(await tab.locator('#conv .ep-scope').count(), 0);
    assert.match(await tab.locator('#conv .post[data-seq="2"]').innerText(), /Highlight totals in yellow\?/);
    assert.match(await tab.locator('#conv .post[data-seq="3"]').innerText(), /Email partner pack\?/);
    assert.match(await tab.locator('#conv .post[data-seq="4"]').innerText(), /Upload Q4 workbook\?/);
    assert.equal(await tab.evaluate(() => (window as any).__epXss), undefined, 'zero XSS from legacy execpolicy');
  } finally {
    await tab.close();
  }
});

test('Waiting on you groups Your work vs Admin requests, keeps action buttons nowrap, shows relative timestamps, and flags duplicate pending website hosts', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#tree [data-act=waiting]');

    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const threeDaysAgo = new Date(Date.now() - 3 * 86400_000).toISOString();
    await tab.evaluate(([twoH, threeD]) => {
      me.role = 'admin';
      me.websiteRequests = [
        { id: 'dup-1', by: 'bob@demo.test', at: twoH, slug: 'tpm-main', url: 'https://tpm.lfapps.net/app/', description: 'Very long website description designed to push the action buttons right to the edge of the waiting dialog row so any wrapping bug would immediately split Decline onto a second line', state: 'pending' },
        { id: 'dup-2', by: 'bob@demo.test', at: threeD, slug: 'tpm-alt', url: 'https://TPM.LFAPPS.NET/other/', description: 'Second proposal targeting the same host', state: 'pending' },
        { id: 'uniq-1', by: 'bob@demo.test', at: twoH, slug: 'billing-uniq', url: 'https://billing.example.com/', description: 'Unique host', state: 'pending' },
      ];
      const w = tree.find((x: any) => !x.archived && x.series.some((s: any) => !s.archived && s.instances.length));
      w.grants = [
        { id: 'g-pend', workspace: w.id, workspaceName: w.name, person: 'bob@demo.test', personName: 'Bob', site: 'erp', url: 'https://erp.example.com/', reason: 'Monthly exports', at: twoH, state: 'pending' },
      ];
      const s = w.series.find((x: any) => !x.archived && x.instances.length);
      s.instances[0].asks = [{ who: me.email, kind: 'question' }];
      s.instances[0].active = twoH;
      renderSide();
    }, [twoHoursAgo, threeDaysAgo]);

    await tab.click('#tree [data-act=waiting]');
    await tab.waitForSelector('#pv h3.wt-section');

    // Both Your work and Admin requests headers appear in order
    assert.deepEqual(await tab.locator('#pv h3.wt-section').allInnerTexts(), ['YOUR WORK', 'ADMIN REQUESTS']);

    // Duplicate pending host badge appears on both tpm.lfapps.net proposals, not on unique host
    assert.match(await tab.locator('#pv [data-webreq="dup-1"] .wt-dup').innerText(), /2 proposals for tpm\.lfapps\.net/);
    assert.match(await tab.locator('#pv [data-webreq="dup-2"] .wt-dup').innerText(), /2 proposals for tpm\.lfapps\.net/);
    assert.equal(await tab.locator('#pv [data-webreq="uniq-1"] .wt-dup').count(), 0);

    // Relative timestamps render on waiting items
    assert.match(await tab.locator('#pv [data-webreq="dup-1"] .wt-time').innerText(), /2h ago/);
    assert.match(await tab.locator('#pv [data-webreq="dup-2"] .wt-time').innerText(), /3d ago/);
    assert.match(await tab.locator('#pv [data-grant="g-pend"] .wt-time').innerText(), /2h ago/);

    // Endorse… + Decline AND Approve + Deny stay on the same row (matching vertical center)
    const endorseBox = (await tab.locator('#pv [data-webreq="dup-1"] [data-act="webreq-endorse"]').boundingBox())!;
    const declineBox = (await tab.locator('#pv [data-webreq="dup-1"] [data-act="webreq-decline"]').boundingBox())!;
    assert.ok(Math.abs(endorseBox.y - declineBox.y) < 2, `Endorse and Decline must stay on the same row (y=${endorseBox.y} vs ${declineBox.y})`);

    const approveBox = (await tab.locator('#pv [data-grant="g-pend"] [data-act="grant-approve"]').boundingBox())!;
    const denyBox = (await tab.locator('#pv [data-grant="g-pend"] [data-act="grant-deny"]').boundingBox())!;
    assert.ok(Math.abs(approveBox.y - denyBox.y) < 2, `Approve and Deny must stay on the same row (y=${approveBox.y} vs ${denyBox.y})`);
  } finally {
    await tab.close();
  }
});

test('Mark all read in the sidebar filter menu clears caller unread badges without affecting other users', async () => {
  const origin = new URL(page.url()).origin;
  const adminTab = await browser.newPage({ storageState: await page.context().storageState() });
  entra.who.as = 'bob@demo.test';
  const bobTab = await browser.newPage();
  await bobTab.goto(`${origin}/auth/login`);
  entra.who.as = 'admin@demo.test';
  try {
    await adminTab.goto(`${origin}/#/a5c0ff5e1f00`);
    await adminTab.waitForSelector('#sorter summary');
    await bobTab.goto(`${origin}/#/a5c0ff5e1f00`);
    await bobTab.waitForSelector('#sorter summary');

    // Admin creates a fresh workspace & series shared with Bob, then Bob creates an instance & comments so it is unread for Admin.
    const { id: ws } = await adminTab.evaluate(() => api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'UnreadMenuWS' }) }));
    await adminTab.evaluate(([ws]) => api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ owners: ['admin@demo.test'], members: ['bob@demo.test'] }) }), [ws]);
    const { id: sid } = await bobTab.evaluate(([ws]) => api('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'UnreadSeries', logins: [], autonomous: false }) }), [ws]);
    const { id: i1 } = await bobTab.evaluate(([sid]) => api(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: 'M1', quiet: true }) }), [sid]);
    await bobTab.evaluate(([i1]) => writeMessage({ instance: i1, text: 'Hello from Bob', quiet: true }), [i1]);
    // Also create a second instance by Admin so Bob has an unread instance of his own.
    const { id: sid2 } = await adminTab.evaluate(([ws]) => api('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'AdminSeries', logins: [], autonomous: false }) }), [ws]);
    const { id: i2 } = await adminTab.evaluate(([sid2]) => api(`/api/series/${sid2}`, { method: 'POST', body: JSON.stringify({ label: 'A1', quiet: true }) }), [sid2]);
    await adminTab.evaluate(([i2]) => writeMessage({ instance: i2, text: 'Hello from Admin', quiet: true }), [i2]);

    await adminTab.evaluate(() => refresh());
    await bobTab.evaluate(() => refresh());

    // Confirm Bob has unread on i2, and Admin has unread on i1.
    const bobUnreadBefore = await bobTab.evaluate(id => tree.flatMap((w: any) => w.series.flatMap((s: any) => s.instances)).find((i: any) => i.id === id)?.unread, i2);
    assert.equal(bobUnreadBefore, true, 'Bob sees Admin instance as unread');

    await adminTab.click('#sorter summary');
    const markBtn = adminTab.locator('#sortpop [data-act="mark-all-read"]');
    await markBtn.waitFor({ state: 'visible' });
    assert.equal(await markBtn.isDisabled(), false);
    assert.match(await markBtn.innerText(), /^Mark all read \(\d+\)$/);
    await markBtn.click();

    await adminTab.waitForFunction(() => tree.every((w: any) => w.series.every((s: any) => s.instances.every((i: any) => !i.unread))));
    await adminTab.click('#sorter summary');
    assert.equal(await markBtn.isDisabled(), true, 'Mark all read disables once 0 unread remain');

    // Bob's unread state is completely untouched!
    await bobTab.evaluate(() => refresh());
    const bobUnreadAfter = await bobTab.evaluate(id => tree.flatMap((w: any) => w.series.flatMap((s: any) => s.instances)).find((i: any) => i.id === id)?.unread, i2);
    assert.equal(bobUnreadAfter, true, 'Admin Mark all read must not clear Bob unread badges');

    await adminTab.evaluate(ws => api(`/api/workspaces/${ws}`, { method: 'PUT', body: JSON.stringify({ archived: true }) }), ws);
  } finally {
    entra.who.as = 'admin@demo.test';
    await Promise.all([adminTab.close(), bobTab.close()]);
  }
});

test('HTML (.html/.htm) files preview safely in a CSP-sandboxed iframe without running scripts, and unpreviewable files hide Open full', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 800 } });
  try {
    const dir = join(root, 'series', 'a5c0ff5e1fee', 'content', '2026-12');
    writeFileSync(join(dir, 'working', 'draft.html'),
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.test/"><script>window.parent.pwnedHtml=1;window.pwnedHtml=1;</script></head>'
      + '<body onload="window.pwnedHtml=2"><p onclick="window.pwnedHtml=3">Draft email body <strong>ready</strong></p><a href="javascript:alert(1)">bad</a><img src="https://evil.test/track.png"></body></html>');
    writeFileSync(join(dir, 'working', 'summary.htm'), '<h1>HTM Report</h1><p>All tied out.</p>');
    writeFileSync(join(dir, 'working', 'bundle.zip'), 'PK\x03\x04not-previewable');
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.evaluate(() => {
      data = {
        ...data,
        doc: {
          ...data.doc,
          items: [
            { id: 'draft', name: 'Draft email', kind: 'output', file: 'working/draft.html' },
            { id: 'summary', name: 'HTM summary', kind: 'output', file: 'working/summary.htm' },
            { id: 'bundle', name: 'Archive zip', kind: 'output', file: 'working/bundle.zip' },
          ],
        },
        log: [
          ...data.log,
          { seq: data.log.length + 1, at: '2026-11-27T11:51:00.000Z', by: 'agent', op: 'point', item: 'draft', file: 'working/draft.html' },
          { seq: data.log.length + 2, at: '2026-11-27T11:52:00.000Z', by: 'agent', op: 'point', item: 'summary', file: 'working/summary.htm' },
          { seq: data.log.length + 3, at: '2026-11-27T11:53:00.000Z', by: 'agent', op: 'point', item: 'bundle', file: 'working/bundle.zip' },
        ],
      };
      renderPanes();
    });

    await tab.click('#outs .tile[data-item=draft]');
    const cardFrame = tab.locator('#card iframe.mail');
    await cardFrame.waitFor();
    const frameAttrs = await cardFrame.evaluate(f => [f.getAttribute('sandbox'), f.getAttribute('srcdoc') ?? '']);
    assert.equal(frameAttrs[0], 'allow-popups allow-popups-to-escape-sandbox');
    assert.ok(frameAttrs[1].includes("default-src 'none'"), 'strict CSP in srcdoc');
    assert.doesNotMatch(frameAttrs[1], /<script|onclick|onload|javascript:|evil\.test/i, 'server-side sanitization stripped active content');
    assert.equal(await tab.frameLocator('#card iframe.mail').locator('p').textContent(), 'Draft email body ready');
    assert.equal(await tab.evaluate(() => (window as unknown as { pwnedHtml?: number }).pwnedHtml), undefined);
    assert.equal(await tab.locator('#card .acts [data-act=preview]').count(), 1, 'previewable .html shows Open full');
    assert.equal(await tab.locator('#card .acts a:text-is("Download")').count(), 1);

    await tab.click('#card .acts [data-act=preview]');
    await tab.locator('#pv iframe.mail').waitFor();
    assert.equal(await tab.frameLocator('#pv iframe.mail').locator('strong').textContent(), 'ready');
    await tab.keyboard.press('Escape');

    await tab.click('#outs .tile[data-item=summary]');
    await tab.locator('#card iframe.mail').waitFor();
    assert.equal(await tab.frameLocator('#card iframe.mail').locator('h1').textContent(), 'HTM Report');
    assert.equal(await tab.locator('#card .acts [data-act=preview]').count(), 1, 'previewable .htm shows Open full');

    await tab.click('#outs .tile[data-item=bundle]');
    await tab.locator('#card .cpv .empty', { hasText: 'No preview for this kind of file. Download it instead.' }).waitFor();
    assert.equal(await tab.locator('#card .acts [data-act=preview]').count(), 0, 'unpreviewable .zip hides Open full');
    assert.equal(await tab.locator('#card .acts a:text-is("Download")').count(), 1, 'Download stays visible');
  } finally {
    await tab.close();
  }
});

test('spreadsheet tile card popover widens and wraps long Column A so Column B+ are immediately visible on open', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1440, height: 900 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.route('**/preview/**/wide_report.xlsx*', r => r.fulfill({
      json: {
        sheets: [{
          name: 'Summary',
          at: 0,
          truncated: false,
          widths: { 0: 120, 1: 18, 2: 18, 3: 14 },
          rows: [
            ['Line Item Description', 'Current Period', 'Prior Period', 'Variance'],
            ['Consolidated Operating Expenses & Intercompany Elimination Adjustments for Q4 FY2026 Board Pack Review', 1234567.89, 987654.32, 0.25],
          ],
          look: { '1,1': { t: '1,234,567.89' }, '1,2': { t: '987,654.32' }, '1,3': { t: '25.0%' } },
        }],
      },
    }));
    await tab.evaluate(() => {
      data = {
        ...data,
        doc: { ...data.doc, items: [{ id: 'wide', name: 'Wide report', kind: 'output', file: 'working/wide_report.xlsx' }] },
        log: [...data.log, { seq: data.log.length + 1, at: '2026-11-27T11:51:00.000Z', by: 'agent', op: 'point', item: 'wide', file: 'working/wide_report.xlsx' }],
      };
      renderPanes();
    });
    await tab.click('#outs .tile[data-item=wide]');
    await tab.waitForSelector('#card.wide.sheet .cpv table.sh td');
    const metrics = await tab.evaluate(() => {
      const card = document.querySelector('#card')!.getBoundingClientRect();
      const log = document.querySelector('#log')!.getBoundingClientRect();
      const pvb = document.querySelector('#card .cpv .pvb')!.getBoundingClientRect();
      const colA = document.querySelector('#card [data-ref="Summary!A2"]')!.getBoundingClientRect();
      const colB = document.querySelector('#card [data-ref="Summary!B2"]')!.getBoundingClientRect();
      const colC = document.querySelector('#card [data-ref="Summary!C2"]')!.getBoundingClientRect();
      return { cardW: card.width, cardRight: card.right, logLeft: log.left, pvbRight: pvb.right, colAW: colA.width, colBRight: colB.right, colCRight: colC.right };
    });
    assert.ok(metrics.cardW >= 800, `expected widened spreadsheet card >= 800px, got ${metrics.cardW}`);
    assert.ok(metrics.cardRight <= metrics.logLeft + 1, `spreadsheet card should not overlap side panel (${metrics.cardRight} vs ${metrics.logLeft})`);
    assert.ok(metrics.colAW <= 290, `Column A should wrap/cap instead of filling popover, got ${metrics.colAW}`);
    assert.ok(metrics.colBRight <= metrics.pvbRight + 1, `Column B should be immediately visible without scrolling (${metrics.colBRight} <= ${metrics.pvbRight})`);
    assert.ok(metrics.colCRight <= metrics.pvbRight + 1, `Column C should be immediately visible without scrolling (${metrics.colCRight} <= ${metrics.pvbRight})`);
    await tab.unroute('**/preview/**/wide_report.xlsx*');
  } finally {
    await tab.close();
  }
});

test('Outputs and Inputs default to newest-first with process.md pinned first in Steps, List view puts Outputs first, and Filter files updates X of Y', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 800 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.evaluate(() => {
      delete localStorage.itemOrder;
      delete localStorage.view;
      data = {
        ...data,
        doc: {
          ...data.doc,
          items: [
            { id: 'in-old', name: 'Early statement', kind: 'input', file: 'upload/early.csv', source: 'Email inbox' },
            { id: 'in-new', name: 'Latest TB', kind: 'input', file: 'working/tb_dec.csv', source: 'ERP warehouse extract' },
            { id: 'proc', name: 'Process', kind: 'step', file: 'working/process.md' },
            { id: 'st-old', name: 'Step A', kind: 'step', file: 'working/step_a.csv' },
            { id: 'st-new', name: 'Step B', kind: 'step', file: 'working/step_b.csv' },
            { id: 'out-old', name: 'Draft pack', kind: 'output', file: 'working/draft.csv', headline: 'Initial check' },
            { id: 'out-new', name: 'Final pack', kind: 'output', file: 'working/final_pack.xlsx', headline: 'Excess up 5k', destination: 'bank@demo.test' },
            { id: 'out-ghost', name: 'Planned appendix', kind: 'output', file: null },
          ],
        },
        log: [
          { seq: 1, at: '2026-11-20T09:00:00.000Z', by: 'admin@demo.test', op: 'create', logins: [] },
          { seq: 2, at: '2026-11-20T09:01:00.000Z', by: 'agent', op: 'point', item: 'proc', file: 'working/process.md' },
          { seq: 3, at: '2026-11-21T10:00:00.000Z', by: 'admin@demo.test', op: 'upload', file: 'upload/early.csv', pane: 'in' },
          { seq: 4, at: '2026-11-22T10:00:00.000Z', by: 'agent', op: 'point', item: 'st-old', file: 'working/step_a.csv' },
          { seq: 5, at: '2026-11-23T10:00:00.000Z', by: 'agent', op: 'point', item: 'out-old', file: 'working/draft.csv' },
          { seq: 6, at: '2026-12-01T10:00:00.000Z', by: 'agent', op: 'point', item: 'in-new', file: 'working/tb_dec.csv' },
          { seq: 7, at: '2026-12-02T10:00:00.000Z', by: 'agent', op: 'point', item: 'st-new', file: 'working/step_b.csv' },
          { seq: 8, at: '2026-12-03T10:00:00.000Z', by: 'agent', op: 'point', item: 'out-new', file: 'working/final_pack.xlsx' },
          { seq: 9, at: '2026-12-04T10:00:00.000Z', by: 'agent', op: 'item', item: 'out-ghost', name: 'Planned appendix', kind: 'output' },
        ],
      };
      renderPanes();
    });

    assert.equal(await tab.textContent('#porder .sel'), 'Newest');
    assert.deepEqual(await tab.locator('#outs .tile .fn').allTextContents(), ['Final pack', 'Draft pack', 'Planned appendix']);
    assert.deepEqual(await tab.locator('#ins .tile .fn').allTextContents(), ['Latest TB', 'Early statement']);
    assert.deepEqual(await tab.locator('#steps .tile .fn').allTextContents(), ['Process', 'Step B', 'Step A'], 'process.md stays first in Steps');
    assert.deepEqual(await tab.locator('#outs .ph .c, #ins .ph .c, #steps .ph .c').allTextContents(), ['2 of 3', '2 of 2', '3 of 3']);

    await tab.click('#porder [data-id=oldest]');
    assert.deepEqual(await tab.locator('#outs .tile .fn').allTextContents(), ['Draft pack', 'Final pack', 'Planned appendix']);
    assert.deepEqual(await tab.locator('#ins .tile .fn').allTextContents(), ['Early statement', 'Latest TB']);
    assert.deepEqual(await tab.locator('#steps .tile .fn').allTextContents(), ['Process', 'Step A', 'Step B'], 'process.md stays first even in Oldest order');
    await tab.click('#porder [data-id=newest]');

    // List view puts Outputs above Inputs and Steps.
    await tab.click('#view [data-id=list]');
    const listTops = await tab.evaluate(() => ['#outs', '#ins', '#steps'].map(s => document.querySelector(s)!.getBoundingClientRect().top));
    assert.ok(listTops[0] < listTops[1] && listTops[1] < listTops[2], `expected Outputs < Inputs < Steps vertically, got ${JSON.stringify(listTops)}`);
    assert.deepEqual(await tab.locator('#outs .lrow .fn').allTextContents(), ['Final pack', 'Draft pack', 'Planned appendix']);
    await tab.click('#view [data-id=tiles]');

    // Filter files… filters by destination, headline, source, filename, and updates X of Y.
    await tab.fill('#pfilter', 'bank@demo.test');
    await tab.waitForFunction(() => document.querySelector('#outs .ph .c')?.textContent === '1 of 3' && document.querySelector('#ins .ph .c')?.textContent === '0 of 2');
    assert.deepEqual(await tab.locator('#outs .tile .fn').allTextContents(), ['Final pack']);
    assert.equal(await tab.textContent('#outs .ph .c'), '1 of 3');
    assert.equal(await tab.textContent('#ins .ph .c'), '0 of 2');
    assert.equal(await tab.locator('#ins .filter-empty').count(), 1);

    await tab.fill('#pfilter', 'excess up');
    await tab.waitForFunction(() => document.querySelector('#outs .tile .fn')?.textContent === 'Final pack' && document.querySelector('#ins .ph .c')?.textContent === '0 of 2');
    assert.deepEqual(await tab.locator('#outs .tile .fn').allTextContents(), ['Final pack']);
    assert.equal(await tab.textContent('#outs .ph .c'), '1 of 3');

    await tab.fill('#pfilter', 'erp warehouse');
    await tab.waitForFunction(() => document.querySelector('#ins .ph .c')?.textContent === '1 of 2');
    assert.deepEqual(await tab.locator('#ins .tile .fn').allTextContents(), ['Latest TB']);
    assert.equal(await tab.textContent('#ins .ph .c'), '1 of 2');

    await tab.fill('#pfilter', 'process.md');
    await tab.waitForFunction(() => document.querySelector('#steps .ph .c')?.textContent === '1 of 3');
    assert.deepEqual(await tab.locator('#steps .tile .fn').allTextContents(), ['Process']);
    assert.equal(await tab.textContent('#steps .ph .c'), '1 of 3');

    await tab.fill('#pfilter', '');
    assert.equal(await tab.textContent('#outs .ph .c'), '2 of 3');
  } finally {
    await tab.close();
  }
});

test('non-today timestamps show date and time while today stays compact HH:MM across tiles, card headers, and Audit', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 800 } });
  try {
    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    const result = await tab.evaluate(() => {
      const now = new Date();
      const todayD = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 42, 0);
      const otherMonth = now.getMonth() === 10 ? 0 : 10; // Nov unless currently Nov, else Jan
      const sameYearD = new Date(now.getFullYear(), otherMonth, 27, 11, 51, 0);
      const prevYearD = new Date(now.getFullYear() - 1, 10, 27, 11, 51, 0);
      const [todayIso, sameYearIso, prevYearIso] = [todayD, sameYearD, prevYearD].map(d => d.toISOString());
      const expectedMonth = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][otherMonth];

      data = {
        ...data,
        doc: {
          ...data.doc,
          items: [
            { id: 'today-item', name: 'Today file', kind: 'output', file: 'working/today.txt' },
            { id: 'old-item', name: 'Old file', kind: 'output', file: 'working/old.txt' },
          ],
        },
        log: [
          { seq: 1, at: prevYearIso, by: 'admin@demo.test', op: 'create', logins: [] },
          { seq: 2, at: sameYearIso, by: 'agent', op: 'point', item: 'old-item', file: 'working/old.txt' },
          { seq: 3, at: todayIso, by: 'agent', op: 'point', item: 'today-item', file: 'working/today.txt' },
        ],
      };
      renderPanes();
      const todayTileTime = document.querySelector('#outs .tile[data-item=today-item] .meta time')!;
      const oldTileTime = document.querySelector('#outs .tile[data-item=old-item] .meta time')!;

      openItem = 'old-item';
      renderCard();
      const oldCardCp = document.querySelector('#card .cp')!.textContent ?? '';
      const oldCardTitle = document.querySelector('#card .cp time')?.getAttribute('title') ?? '';

      openItem = 'today-item';
      renderCard();
      const todayCardCp = document.querySelector('#card .cp')!.textContent ?? '';
      openItem = null;
      renderCard();

      Object.assign(ui, { open: true, audit: true });
      lines = [];
      linesKey = `${instPath()}:${data.log.length}`;
      renderAudit();
      const auditTms = [...document.querySelectorAll('#audit .e .tm')].map(el => ({ text: el.textContent, title: el.getAttribute('title') }));

      return {
        expectedMonth,
        prevYear: now.getFullYear() - 1,
        todayIso, sameYearIso, prevYearIso,
        swToday: shortWhen(todayIso),
        swSameYear: shortWhen(sameYearIso),
        swPrevYear: shortWhen(prevYearIso),
        todayTile: { text: todayTileTime.textContent, title: todayTileTime.getAttribute('title') },
        oldTile: { text: oldTileTime.textContent, title: oldTileTime.getAttribute('title') },
        oldCardCp, oldCardTitle, todayCardCp,
        auditTms,
      };
    });

    assert.equal(result.swToday, '14:42');
    assert.equal(result.swSameYear, `27 ${result.expectedMonth}, 11:51`);
    assert.equal(result.swPrevYear, `27 Nov ${result.prevYear}, 11:51`);

    assert.equal(result.todayTile.text, '14:42');
    assert.ok(result.todayTile.title?.includes(result.todayIso), 'tile time title keeps full ISO');
    assert.equal(result.oldTile.text, `27 ${result.expectedMonth}, 11:51`);
    assert.ok(result.oldTile.title?.includes(result.sameYearIso), 'old tile time title keeps full ISO');

    assert.ok(result.oldCardCp.includes(`made it on 27 ${result.expectedMonth}, 11:51`), `got: ${result.oldCardCp}`);
    assert.ok(result.oldCardTitle.includes(result.sameYearIso));
    assert.ok(result.todayCardCp.includes('made it at 14:42'), `got: ${result.todayCardCp}`);

    assert.deepEqual(result.auditTms.map(t => t.text), [
      `27 Nov ${result.prevYear}, 11:51`,
      `27 ${result.expectedMonth}, 11:51`,
      '14:42',
    ]);
    assert.ok(result.auditTms[0].title?.includes(result.prevYearIso));
    assert.ok(result.auditTms[2].title?.includes(result.todayIso));
  } finally {
    await tab.close();
  }
});

test('Series Notes renders markdown safely with clickable cross-series links and blocks XSS, and Audit cleans up raw markdown in agent summaries', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 800 } });
  try {
    // Create a sibling no-space series F37M_004 with instance 2026-11 in the same workspace to verify bare ../../ cross-series links.
    const f37m = await (await tab.request.post(`${origin}/api/series`, { data: { workspace: '1b3031035ff6', name: 'F37M_004' } })).json();
    const f37mInst = await (await tab.request.post(`${origin}/api/series/${f37m.id}`, { data: { label: '2026-11', quiet: true } })).json();
    const f37mDir = join(root, 'series', f37m.id, 'content', '2026-11', 'working');
    mkdirSync(f37mDir, { recursive: true });
    writeFileSync(join(f37mDir, 'summary.txt'), 'F37M summary text');

    await tab.goto(`${origin}/#/a5c0ff5e1f00`);
    await tab.waitForSelector('#bar h1 .t:text-is("2026-12")');
    await tab.click('.row.ser.on > [data-act=notes]');
    await tab.waitForSelector('#notetext');
    const noteBody = [
      '**Important:** check [the tie-out](../../Year-end pack/2026-10/working/tie.csv), `../../Year-end pack/2026-10/working/notes.md`, and ../../F37M_004/2026-11/working/summary.txt.',
      '- See `working/code_ref` and **bold bullet**',
      '- Unsafe <script>window.noteXss=1</script><img src=x onerror="window.noteXss=2"> [bad](javascript:alert(1)) [esc](../../Year-end pack/2026-10/working/../../etc/passwd)',
    ].join('\n');
    await tab.fill('#notetext', noteBody);
    await tab.click('#pv [data-act=note-post]');
    const lastPb = tab.locator('#pv .note .pb').last();
    await lastPb.locator('strong:text-is("Important:")').waitFor();

    const noteCheck = await lastPb.evaluate(el => ({
      strongs: [...el.querySelectorAll('strong')].map(x => x.textContent),
      codes: [...el.querySelectorAll('code')].map(x => x.textContent),
      links: [...el.querySelectorAll('a[data-act=preview]')].map(a => ({ text: a.textContent, pin: a.getAttribute('data-pin') })),
      scripts: el.querySelectorAll('script').length,
      imgs: el.querySelectorAll('img').length,
      allLinks: el.querySelectorAll('a').length,
      text: el.textContent ?? '',
    }));
    assert.deepEqual(noteCheck.strongs, ['Important:', 'bold bullet']);
    assert.deepEqual(noteCheck.codes, ['working/code_ref']);
    assert.equal(noteCheck.scripts, 0);
    assert.equal(noteCheck.imgs, 0);
    assert.equal(noteCheck.allLinks, 3, 'only the three valid cross-series file links become <a> elements');
    assert.deepEqual(noteCheck.links, [
      { text: 'the tie-out', pin: JSON.stringify({ inst: 'a5c0ff5e1f02', path: 'working/tie.csv' }) },
      { text: 'notes.md', pin: JSON.stringify({ inst: 'a5c0ff5e1f02', path: 'working/notes.md' }) },
      { text: 'summary.txt', pin: JSON.stringify({ inst: f37mInst.id, path: 'working/summary.txt' }) },
    ]);
    assert.ok(!noteCheck.text.includes('**Important:**'), 'no literal asterisks for bold');
    assert.ok(noteCheck.text.includes('<script>window.noteXss=1</script>'), 'unsafe HTML stays literal escaped text');
    assert.equal(await tab.evaluate(() => (window as unknown as { noteXss?: number }).noteXss), undefined);

    // Clicking a cross-series link previews it and Escape returns to Series Notes.
    await lastPb.locator('a[data-act=preview]:text-is("summary.txt")').click();
    await tab.waitForSelector('#pv pre:text-is("F37M summary text")');
    await tab.keyboard.press('Escape');
    await tab.waitForSelector('#pv .pvh b:text-is("Notes on Year-end pack")');
    await tab.keyboard.press('Escape');

    // Audit cleans up raw **bold** and heading markers in agent say lines without permitting XSS.
    const auditCheck = await tab.evaluate(() => {
      Object.assign(ui, { open: true, audit: true });
      lines = [{
        kind: 'say',
        at: '2026-11-27T11:51:00.000Z',
        text: '## **Summary:** reconciled `working/pack.csv` and <img src=x onerror="window.auditXss=1">\nsecond line ignored',
      }];
      linesKey = `${instPath()}:${data.log.length}`;
      renderAudit();
      const row = [...document.querySelectorAll('#audit .e')].find(el => el.textContent?.includes('reconciled'))!;
      return {
        text: row.textContent ?? '',
        strongs: [...row.querySelectorAll('strong')].map(x => x.textContent),
        codes: [...row.querySelectorAll('code')].map(x => x.textContent),
        imgs: row.querySelectorAll('img').length,
        xss: (window as unknown as { auditXss?: number }).auditXss,
      };
    });
    assert.deepEqual(auditCheck.strongs, ['Summary:']);
    assert.deepEqual(auditCheck.codes, ['working/pack.csv']);
    assert.equal(auditCheck.imgs, 0);
    assert.equal(auditCheck.xss, undefined);
    assert.ok(!auditCheck.text.includes('**') && !auditCheck.text.includes('## '), `raw markdown should be cleaned up: ${auditCheck.text}`);
  } finally {
    await tab.close();
  }
});

test('unified series Wakes modal shows series and instance schedules, supports weekly multi-time, monthly, edit/pause/resume/delete, Series settings summary, and auto-promoting an ungrouped task', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState(), viewport: { width: 1280, height: 800 } });
  try {
    // Create an isolated workspace + series + open instance owned by admin with autonomous enabled
    const setup = await page.evaluate(async () => {
      const { id: ws } = await (await fetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'UnifiedWakesWS' }) })).json();
      const { id: sid } = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, name: 'CashOps', logins: [], autonomous: true }) })).json();
      const { id: inst } = await (await fetch(`/api/series/${sid}`, { method: 'POST', body: JSON.stringify({ label: '2026-12', quiet: true }) })).json();
      const task = await (await fetch('/api/series', { method: 'POST', body: JSON.stringify({ workspace: ws, single: true, logins: [], autonomous: true }) })).json();
      return { ws, sid, inst, taskId: task.id, taskInst: task.instance };
    });

    await tab.goto(`${origin}/#/${setup.inst}`);
    await tab.waitForSelector('#bar [data-act=wakes]');
    assert.equal(await tab.textContent('#bar [data-act=wakes]'), 'No wake');

    // Open unified Wakes modal from header
    await tab.click('#bar [data-act=wakes]');
    await tab.waitForSelector('#pv[open] .wake-form');
    assert.equal(await tab.textContent('#pv .pvh b'), 'Wakes of CashOps');
    assert.match(await tab.textContent('#pv .wake-banner') ?? '', /Runs automatically when due/);
    assert.doesNotMatch(await tab.textContent('#pv') ?? '', /Each occurrence asks the owner to start it/);

    // 1. Add a "New instance each time" weekly multi-time schedule (Mon–Fri, 10:00 & 13:00)
    await tab.selectOption('#pv .wake-form .wtarget', setup.sid);
    await tab.click('#pv .wake-form [data-act=wake-mode][data-mode=weekly]');
    await tab.fill('#pv .wake-form .wtime >> nth=0', '10:00');
    await tab.click('#pv .wake-form [data-act=wake-add-time]');
    await tab.fill('#pv .wake-form .wtime >> nth=1', '13:00');
    await tab.fill('#pv .wake-form .wtext', 'Pull intraday cash');
    await tab.click('#pv .wake-form [data-act=wake-save]');
    await tab.waitForSelector('#pv .wake-card');
    const card1Text = await tab.locator('#pv .wake-card').first().innerText();
    assert.match(card1Text, /New instance/);
    assert.match(card1Text, /Mon–Fri · 10:00, 13:00/);
    assert.match(card1Text, /Pull intraday cash/);
    assert.equal(await tab.textContent('#bar [data-act=wakes]'), 'Series wakes…', 'a new-instance schedule does not wake this instance');

    // 2. Add a Monthly (1st workday) schedule targeting This instance (2026-12)
    await tab.selectOption('#pv .wake-form .wtarget', setup.inst);
    await tab.click('#pv .wake-form [data-act=wake-mode][data-mode=monthly]');
    await tab.selectOption('#pv .wake-form .wmonthly-kind', 'workday-1');
    await tab.fill('#pv .wake-form .wtime >> nth=0', '09:00');
    await tab.fill('#pv .wake-form .wtext', 'Start monthly rec');
    await tab.click('#pv .wake-form [data-act=wake-save]');
    await tab.waitForFunction(() => document.querySelectorAll('#pv .wake-card').length === 2);
    const allCardsText = await tab.locator('#pv .wake-list').innerText();
    assert.match(allCardsText, /New instance/);
    assert.match(allCardsText, /Instance: 2026-12/);
    assert.match(allCardsText, /Monthly · 1st workday · 09:00/);
    assert.match(allCardsText, /Start monthly rec/);

    // 3. Edit the first schedule cleanly (updates message via PATCH)
    const seriesCard = tab.locator('#pv .wake-card', { hasText: 'Pull intraday cash' });
    await seriesCard.locator('[data-act=wake-edit]').click();
    await tab.waitForSelector('#pv .wake-form h4:text-is("Edit schedule")');
    await tab.fill('#pv .wake-form .wtext', 'Pull updated cash');
    await tab.click('#pv .wake-form [data-act=wake-save]');
    await tab.waitForSelector('#pv .wake-card .wake-msg:text-is("Pull updated cash")');

    // 4. Pause BOTH schedules -> shows Paused badges and header button shows "Paused"
    for (let i = 0; i < 2; i++) {
      await tab.locator('#pv .wake-card [data-act=wake-toggle-pause]:text-is("Pause")').first().click();
      await tab.waitForFunction(n => document.querySelectorAll('#pv .wake-card.paused').length === n, i + 1);
    }
    assert.equal(await tab.textContent('#bar [data-act=wakes]'), 'Paused');

    // 5. Resume the schedule for this instance -> header button shows its time again.
    await tab.locator('#pv .wake-card.paused', { hasText: 'Start monthly rec' }).locator('[data-act=wake-toggle-pause]').click();
    await tab.waitForFunction(() => document.querySelectorAll('#pv .wake-card.paused').length === 1);
    assert.match(await tab.textContent('#bar [data-act=wakes]') ?? '', /^Scheduled /);

    // 6. Close Wakes modal, open Series settings -> verify compact summary + Manage wakes… button (no duplicate wake form!)
    await tab.click('#pv [data-act=unpv]');
    await tab.evaluate(() => openSeriesSettings());
    await tab.waitForSelector('#pv [data-act=manage-wakes]');
    assert.equal(await tab.locator('#pv .wake-form').count(), 0, 'Series settings has no duplicate wakes form');
    assert.match(await tab.locator('#pv .wakes-summary').innerText(), /1 active schedule · 1 paused/);
    const consent = tab.locator('#pv .consent-schedules');
    assert.match(await consent.innerText(), /^1 active schedule · 1 paused/);
    assert.equal(await consent.locator('li').count(), 2);
    assert.equal(await consent.locator('li').filter({ hasText: /· paused/ }).count(), 1);
    await tab.click('#pv [data-act=manage-wakes]');
    await tab.waitForSelector('#pv .wake-card');

    // 7. Delete both schedules cleanly
    while (await tab.locator('#pv .wake-card').count() > 0) {
      const before = await tab.locator('#pv .wake-card').count();
      await tab.locator('#pv .wake-card [data-act=wake-delete]').first().click();
      await tab.waitForFunction(n => document.querySelectorAll('#pv .wake-card').length === n, before - 1);
    }
    assert.equal(await tab.textContent('#bar [data-act=wakes]'), 'No wake');
    await tab.click('#pv [data-act=unpv]');

    // 8. Auto-promote Ungrouped task -> Series when picking "New instance each time"
    await tab.goto(`${origin}/#/${setup.taskInst}`);
    await tab.waitForFunction(id => cur?.i?.id === id, setup.taskInst);
    await tab.waitForSelector('#bar [data-act=wakes]');
    assert.equal(await tab.evaluate(() => cur.s.single), true);
    await tab.click('#bar [data-act=wakes]');
    await tab.waitForSelector('#pv .wake-form .wtarget');
    await tab.selectOption('#pv .wake-form .wtarget', setup.taskId);
    await tab.waitForSelector('#pv .wake-promote-note');
    assert.match(await tab.textContent('#pv .wake-promote-note') ?? '', /Promotes this task to a series/);
    await tab.click('#pv .wake-form [data-act=wake-mode][data-mode=weekly]');
    await tab.fill('#pv .wake-form .wtext', 'Auto-promoted recurring run');
    await tab.click('#pv .wake-form [data-act=wake-save]');
    await tab.waitForSelector('#pv .wake-card .wake-msg:text-is("Auto-promoted recurring run")');
    assert.equal(await tab.evaluate(() => cur.s.single), false, 'ungrouped task was atomically promoted to a series');
    assert.equal(await tab.locator('#pv .wake-promote-note').count(), 0);
  } finally {
    await tab.close();
  }
});

test('the instance header dates only its own scheduled wakes, including a series wake with its current label', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const change = async (method: string, path: string, data?: Record<string, unknown>) => {
    const res = await tab.request.fetch(origin + path, { method, data });
    assert.ok(res.ok(), await res.text());
    return res;
  };
  try {
    const { id: ws } = await (await change('POST', '/api/workspaces', { name: 'WakeHeaderWS' })).json();
    await change('PUT', `/api/workspaces/${ws}`, { members: ['bob@demo.test'] });
    const { id: sid } = await (await change('POST', '/api/series', { workspace: ws, name: 'Wake dates', logins: [], autonomous: true })).json();
    const { id: inst } = await (await change('POST', `/api/series/${sid}`, { label: 'Current', quiet: true })).json();
    const { id: sibling } = await (await change('POST', `/api/series/${sid}`, { label: 'Sibling', quiet: true })).json();
    await change('PUT', `/api/wakes/${sibling}`, { at: '+2d' });
    await change('PUT', `/api/wakes/${inst}`, { at: '+3d', paused: true });
    const login = await entra.signIn(origin, 'bob@demo.test');
    const cookie = login.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const request = await fetch(`${origin}/api/wakes/${inst}`, {
      method: 'PUT', headers: { cookie }, body: JSON.stringify({ at: '+1d' }),
    });
    assert.equal(request.status, 200, await request.clone().text());
    assert.equal((await request.json()).request, true);

    const header = tab.locator('#bar [data-act=wakes]');
    await tab.goto(`${origin}/#/${inst}`);
    await header.waitFor();
    assert.equal(await header.innerText(), 'Series wakes…', 'sibling, request and paused wakes give no time for this instance');
    assert.equal(await header.getAttribute('title'), null);

    const labelled = await (await change('PUT', `/api/wakes/${sid}`, { at: '+4d', label: 'Current' })).json();
    await tab.reload();
    await header.waitFor();
    assert.match(await header.innerText(), /^Scheduled /);
    assert.ok((await header.getAttribute('title'))?.endsWith(labelled.at), 'an exact series label resolves to this instance');

    await change('POST', `/api/instances/${inst}/rename?as=Renamed`);
    await tab.reload();
    await header.waitFor();
    assert.equal(await header.innerText(), 'Series wakes…', 'the old label no longer resolves to this instance');

    const direct = await (await change('PUT', `/api/wakes/${inst}`, { at: '+5d' })).json();
    await change('POST', `/api/instances/${inst}/rename?as=RenamedAgain`);
    await tab.reload();
    await header.waitFor();
    assert.ok((await header.getAttribute('title'))?.endsWith(direct.at), 'a wake by instance ID follows its rename');
  } finally {
    await tab.close();
  }
});

test('Close shows the instance schedules that will end, not the series schedule, and refuses a stale confirmation', async () => {
  const origin = new URL(page.url()).origin;
  const tab = await browser.newPage({ storageState: await page.context().storageState() });
  const call = (method: string, path: string, data?: Record<string, unknown>) => tab.request.fetch(`${origin}${path}`, { method, ...(data !== undefined && { data }) });
  const json = async (r: ReturnType<typeof call>) => {
    const response = await r;
    assert.ok(response.ok(), await response.text());
    return response.json();
  };
  try {
    const series = 'a5c0ff5e1fee', inst = 'a5c0ff5e1f02';
    await json(call('PUT', `/api/wakes/${inst}`, { at: '+3d', text: 'One-time check' }));
    await json(call('PUT', `/api/wakes/${inst}`, { at: '+3d', monthly: { kind: 'last' }, paused: true, text: '<b>Monthly check</b>' }));
    const keep = await json(call('PUT', `/api/wakes/${series}`, { at: '+3d', text: 'Keep series schedule' }));
    const requester = 'bob@demo.test', login = await entra.signIn(origin, requester);
    const cookie = login.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const future = await fetch(`${origin}/api/wakes/${inst}`, { method: 'PUT', headers: { cookie },
      body: JSON.stringify({ at: '+3d', days: ['fri'], times: ['10:00'], tz: 'UTC', paused: true, text: '<b>Future check request</b>' }) });
    assert.equal(future.status, 200, await future.text());
    await fireFixtureRequests(root, { closepreview: { target: inst, from: requester, text: 'Pending check request' } });
    await tab.goto(`${origin}/#/${inst}`);
    await tab.click('#bar [data-act=close]');
    await tab.waitForSelector('#ask[open]');
    assert.match(await tab.locator('#ask .close-schedules').innerText(), /Monthly.*Rolls over/, 'ungranted admin sees the default outcome');
    const futureRows = tab.locator('#ask .close-future-requests');
    assert.equal(await futureRows.count(), 1, 'future requests have their own list');
    assert.match(await futureRows.innerText(), /Requested by bob@demo\.test.*No automatic run.*Rolls over/);
    await tab.click('#ask button:text-is("Cancel")');
    await json(call('PUT', '/capabilities', { cap: 'period-close', add: ['admin@demo.test'] }));
    await tab.click('#bar [data-act=close]');
    await tab.waitForSelector('#ask[open] .close-schedules');
    const wording = await tab.locator('#ask').innerText();
    assert.match(wording, /They won’t roll over\. Series schedules stay in place\./);
    assert.match(wording, /Once .*One-time check/);
    assert.match(wording, /Monthly .*Paused — <b>Monthly check<\/b>/);
    assert.equal(await tab.locator('#ask .close-schedules b').count(), 0, 'schedule text is shown as text');
    assert.match(await futureRows.innerText(), /<b>Future check request<\/b>.*Requested by bob@demo\.test.*No automatic run.*Ends/);
    assert.equal(await futureRows.locator('b').count(), 0, 'future request text is shown as text');
    assert.doesNotMatch(await tab.locator('#ask .close-schedules').innerText(), /Future check request/);
    assert.match(await tab.locator('#ask .close-requests').innerText(), /Pending check request/);
    assert.doesNotMatch(await tab.locator('#ask .close-requests').innerText(), /Future check request/);
    assert.doesNotMatch(wording, /Keep series schedule/);

    await json(call('PUT', `/api/wakes/${inst}`, { at: '+4d', text: 'Late schedule' }));
    await tab.click('#ask button:text-is("Close")');
    await tab.waitForSelector('#ask .err:text("Cancel and reopen Close")');
    await tab.click('#ask button:text-is("Cancel")');
    await tab.click('#bar [data-act=close]');
    await tab.waitForSelector('#ask .close-schedules li:text("Late schedule")');
    await tab.click('#ask button:text-is("Close")');
    await tab.waitForSelector('#bar .state:text("Closed · read-only")');
    const rows = (await json(call('GET', '/api'))).flatMap(w => w.series);
    const row = rows.find(s => s.id === series);
    assert.ok(row.wakes.some(k => k.id === keep.id));
    assert.ok(!row.requests.some(r => r.id === 'closepreview'));
    assert.deepEqual(row.instances.find(i => i.id === inst).wakes, []);
  } finally {
    await call('PUT', '/capabilities', { cap: 'period-close', remove: ['admin@demo.test'] });
    await tab.close();
  }
});
