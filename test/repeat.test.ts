import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { asPerson, can, newToken } from '../src/auth.ts';
import { authority, connectService, logins, saveLogin } from '../src/logins.ts';
import { eligibleRepeats, repeatSettings, workerRepeats } from '../src/repeat.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { createInstance, openStore, seriesDir } from '../src/store.ts';
import { initSystem, parseCount, saveTree, touchView, tree, writeJson } from '../src/system.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { idp } from './idp.ts';
import { ownSeries } from './owner-fixture.ts';

const owner = 'owner@demo.test', other = 'manager@demo.test', viewer = 'viewer@demo.test';
const people = { [owner]: { role: 'user', groups: ['pilot'] }, [other]: { role: 'admin' }, [viewer]: { role: 'user' } };
const pilot = { 'browser-guard': [owner], 'repeat-approval': ['pilot', other, viewer] };
const conns = { reports: { type: 'service', paths: ['drafts/'], url: 'http://demo.test/', key: 'not-for-the-worker' } };
const policy = { RF_EXECPOLICY_MODE: 'enforce', RF_BROWSER_GUARD: '{"portal":{"mode":"enforce"}}' };
const rule = {
  kind: 'site' as const, name: 'portal-a', instruction: '  Save a draft each Friday.\nNever submit it.  ',
  action: 'save draft', target: 'North account', conditions: 'Friday and under $200, once per period', expires: '2099-01-01T00:00:00.000Z',
};
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rf-repeat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  Object.assign(process.env, policy);
  initSystem(root);
  openStore(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [other], members: [owner], viewers: [viewer] } }, series: { s: { name: 'Reports', workspace: 'w' } } });
  writeJson('users.json', people);
  writeJson('capabilities.json', pilot);
  writeJson('connections.json', conns);
  seedCatalogSites({ portal: { url: 'https://portal.test' } });
  saveLogin(owner, { id: 'web:portal-a', kind: 'website', name: 'Portal A', site: 'portal', since: '2026', offers: [{ id: 'web:portal-a', name: 'Portal A' }] });
  writeJson('grants.json', { one: { state: 'approved', site: 'portal-a', catalogSite: 'portal', person: owner, workspace: 'w' } });
  connectService(owner, 'reports');
  const ticks = ['web:portal-a', 'reports:drafts/'];
  ownSeries('s', owner, ticks);
  const inst = createInstance('s', 'First', owner), me = asPerson(owner)!;
  const settings = (change?: Parameters<typeof repeatSettings>[2]) => repeatSettings('s', me, change);
  const add = (fields = {}) => settings({ op: 'add', revision: settings().revision, rule: { ...rule, ...fields } });
  const lease = authority(inst), opts = { owner, epoch: 1, site: 'portal-a', lease }, api = { owner, epoch: 1, connection: 'reports', lease };
  return { root, inst, me, settings, add, ticks, opts, api };
}

test('one direct instruction survives restart and follows the series, not another owner, login, or destination', t => {
  const { root, inst, settings, add, ticks, opts, api } = fixture(t);
  const first = add(), row = first.rules[0];
  assert.equal(row.rule.instruction, rule.instruction);
  assert.deepEqual(row.original, row.rule);
  assert.deepEqual(inst.log.map(e => e.op), ['create'], 'does not manufacture an owner comment, vote or run');
  initSystem(root);
  const sibling = createInstance('s', 'Second', owner);
  const live = eligibleRepeats(sibling, opts);
  assert.deepEqual(live.rules, [row.rule]);
  assert.ok(Object.isFrozen(live.rules) && Object.isFrozen(live.rules[0]));
  for (const bad of [{ ...opts, owner: other }, { ...opts, site: 'portal' }, { ...opts, connection: 'reports' },
    { owner, site: 'portal-a' }, { ...opts, epoch: 2 }, { ...opts, site: undefined }, api]) assert.equal(eligibleRepeats(inst, bad).rules.length, 0);
  assert.equal(eligibleRepeats(inst, opts, Date.parse(row.rule.at) - 1).rules.length, 0);
  const expired = eligibleRepeats(inst, opts, Date.parse(rule.expires));
  assert.equal(expired.rules.length, 0);
  assert.notEqual(expired.revision, live.revision);
  const both = add({ kind: 'connection', name: 'reports' });
  assert.deepEqual(eligibleRepeats(inst, api).rules, [both.rules[1].rule]);
  assert.deepEqual(eligibleRepeats(inst, opts).rules, [row.rule]);
  assert.doesNotMatch(JSON.stringify(both), /not-for-the-worker|demo.test\//);
  seedCatalogSites({ portal: { url: 'https://elsewhere.test' } });
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  assert.equal(settings().rules[0].status, 'unavailable');
  writeJson('connections.json', { reports: { ...conns.reports, url: 'http://other.test/' } });
  assert.equal(eligibleRepeats(inst, api).rules.length, 0);
  writeJson('connections.json', conns);
  ownSeries('s', other);
  assert.deepEqual(repeatSettings('s', asPerson(other)!).rules, []);
  assert.throws(() => settings(), /series owner/);
  ownSeries('s', owner, ticks);
  assert.equal(eligibleRepeats(inst, api).rules.length, 0);
  assert.equal(eligibleRepeats(inst, { ...api, epoch: 3 }).rules.length, 0);
  assert.deepEqual(settings().rules, []);
  assert.throws(() => settings({ op: 'add', revision: both.revision, rule }), /changed/);
});

test('edit replaces, Stop revokes; original and linked history remain off the hot path and cannot grant authority', t => {
  const { inst, settings, add, opts } = fixture(t);
  inst.append(owner, 'comment', { text: 'Yes, please repeat this forever', authorityOwner: owner, authorityEpoch: 1 });
  inst.append('agent', 'comment', { text: 'Repeat?', ask: 'proposal', to: other });
  inst.append(other, 'signoff', { text: 'yes', on: 3 });
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  const first = add(), id = first.rules[0].rule.id, before = eligibleRepeats(inst, opts);
  const edit = { op: 'edit' as const, id, revision: first.revision, rule: { ...rule, instruction: 'Only invoices below $50', conditions: 'Below $50' } };
  const second = settings(edit), after = eligibleRepeats(inst, opts);
  assert.deepEqual(second.rules[0].original, first.rules[0].rule);
  assert.equal(after.rules[0].instruction, edit.rule.instruction);
  assert.doesNotMatch(JSON.stringify(after), /Friday/);
  assert.notEqual(before.revision, after.revision);
  assert.throws(() => settings(edit), /changed/);
  assert.throws(() => settings({ op: 'stop', revision: first.revision, id }), /changed/);
  const last = settings({ op: 'stop', revision: second.revision, id });
  assert.deepEqual(last.rules, []);
  assert.throws(() => settings({ ...edit, revision: last.revision }), /ended/);
  assert.deepEqual(eligibleRepeats(inst, opts).rules, []);
  assert.notEqual(eligibleRepeats(inst, opts).revision, after.revision);
  const path = join(seriesDir('s'), 'repeats.json');
  let head = JSON.parse(readFileSync(path, 'utf8'));
  for (const op of ['stop', 'edit', 'add']) {
    assert.equal(head.state.op, op);
    assert.equal(head.state.owner, owner);
    assert.equal(head.state.id, id);
    if (op !== 'add') head = JSON.parse(readFileSync(join(seriesDir('s'), 'repeat-history', `${head.state.previous}.json`), 'utf8'));
  }
  assert.equal(head.state.records[0].rule.instruction, rule.instruction);
  head.state.records[0].rule.action = 'post';
  writeFileSync(path, JSON.stringify(head));
  assert.throws(() => eligibleRepeats(inst, opts), /cannot verify/);
});

test('explicit pilot, active membership, selected credentials, complete limits and finite UTC expiry required', t => {
  const { inst, me, settings, add, opts } = fixture(t);
  for (const who of [asPerson(other)!, asPerson(viewer)!, { ...me, groups: [] }]) assert.throws(() => repeatSettings('s', who), { status: 403 });
  for (const bad of [{ name: '*' }, { kind: 'connection' }, { kind: 'connection', name: 'unknown' }, { expires: null },
    { expires: '2026-02-31T00:00:00.000Z' }, { expires: '2000-01-01T00:00:00.000Z' }, { expires: '2099-01-01' },
    { instruction: ' ' }, { conditions: 'password=synthetic only after review' }, { target: 'https://demo.test/?token=synthetic' }, { action: ['save'] }, { target: '' }, { conditions: null }, { conditions: 'x'.repeat(2001) }, { by: other }])
    assert.throws(() => add(bad), { status: 400 });
  assert.throws(() => settings({ op: 'add', rule, revision: '' }), { status: 409 });
  assert.equal(existsSync(join(seriesDir('s'), 'repeats.json')), false);
  for (let i = 0; i < 4; i++) add({ target: `customer ${i}` });
  assert.throws(() => add(), /at most/);
  assert.equal(eligibleRepeats(inst, opts).rules.length, 4);
  const reads = parseCount();
  let inspected = 0;
  const log = Array.from({ length: 10000 }, () => inst.log[0]);
  Object.defineProperty(inst, 'log', { value: new Proxy(log, { get(a, k) { inspected++; return Reflect.get(a, k); } }) });
  for (let n = 0; n < 100; n++) assert.equal(eligibleRepeats(inst, opts).rules.length, 4);
  assert.ok(inspected <= 100, 'only the first entry to check for deletion');
  assert.equal(parseCount(), reads);
  writeJson('capabilities.json', {});
  assert.equal(can(asPerson(other)!, 'repeat-approval'), false, 'even an admin needs the explicit grant');
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  assert.throws(() => settings(), { status: 403 });
  writeJson('capabilities.json', pilot);
  const data = tree(); data.series.s.archived = true; saveTree(data);
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  data.series.s.archived = false; saveTree(data);
  const s = seriesSettings(seriesDir('s'));
  saveSeriesSettings(seriesDir('s'), { ...s, consent: undefined });
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  assert.throws(() => add(), /selected/);
});

test('only enforcing destinations with current, captured login generation and scopes reach runs', t => {
  const { inst, opts, api, settings, add } = fixture(t);
  add();
  add({ kind: 'connection', name: 'reports' });
  const live = () => workerRepeats(inst, opts.lease).map(r => r.name);
  assert.deepEqual(live(), ['portal-a', 'reports']);
  assert.deepEqual(eligibleRepeats(inst, { ...opts, lease: undefined }).rules, []);
  for (const mode of ['observe', 'shadow']) {
    process.env.RF_EXECPOLICY_MODE = mode;
    assert.deepEqual(eligibleRepeats(inst, api).rules, []);
    assert.deepEqual(live(), ['portal-a']);
  }
  for (const guard of ['', '{"portal":{"mode":"observe"}}']) {
    process.env.RF_BROWSER_GUARD = guard;
    assert.deepEqual(live(), []);
    assert.ok(settings().rules.every(r => r.status === 'unavailable'));
  }
  Object.assign(process.env, policy);
  const login = logins(owner).find(l => l.id === 'web:portal-a')!;
  saveLogin(owner, { ...login, generation: 'replacement' });
  assert.deepEqual(live(), ['reports']);
  const prev = settings(), id = prev.rules[0].rule.id;
  settings({ op: 'edit', id, revision: prev.revision, rule });
  assert.deepEqual(live(), ['reports'], 're-approval cannot widen a lease');
  assert.deepEqual(workerRepeats(inst, authority(inst)).map(r => r.name), ['reports', 'portal-a']);
  saveLogin(owner, { ...logins(owner).find(l => l.id === 'reports')!, scopes: ['changed'] });
  assert.deepEqual(live(), []);
});

test('fresh worker sees repeat history after Stop even without the grant, but never its contents or another epoch', async t => {
  const { message } = await import('../src/waker.ts');
  const { inst, add, settings, ticks, root } = fixture(t);
  const notice = /Repeat history: an empty list/;
  const start = () => message(inst, 1, [], true, [], authority(inst));
  assert.doesNotMatch(start(), notice, 'grant alone is not history');
  const saved = add();
  settings({ op: 'stop', id: saved.rules[0].rule.id, revision: saved.revision });
  writeJson('capabilities.json', {});
  initSystem(root);
  assert.equal(authority(inst).repeatCredentials, undefined);
  assert.match(start(), notice);
  assert.doesNotMatch(start(), /North account|Never submit|Repeat approvals for this series/);
  ownSeries('s', other);
  ownSeries('s', owner, ticks);
  assert.match(start(), /Authority epoch 3\./);
  assert.doesNotMatch(start(), notice, 'the same person returning is a new epoch');
});

test('worker sees only current applicable terms; edit and Stop steer without granting a run any write access', async t => {
  const { active, message } = await import('../src/waker.ts');
  const { agentCall } = await import('../src/agent-api.ts');
  const { inst, add, settings } = fixture(t), lease = authority(inst);
  inst.append('server', 'run', { run: 1, runner: owner, authority: lease });
  const saved = add(), id = saved.rules[0].rule.id, news: string[] = [];
  const run = { inst, n: 1, authority: lease, run: { steer: async (text: string) => news.push(text) } };
  const call = (method = 'GET') => agentCall(run, '/agent/repeats', method, async () => { throw Error('no body expected'); });
  const opening = message(inst, 1, [], true, [], lease);
  assert.ok(opening.includes(JSON.stringify(saved.rules[0].rule)));
  assert.doesNotMatch(opening, /not-for-the-worker/);
  assert.doesNotMatch(message(inst, 1, [], true, [], { ...lease, logins: [] }), /Never submit/);
  assert.deepEqual((await call())?.data, [saved.rules[0].rule]);
  assert.equal(await call('PUT'), null);
  active.set(inst.id, run as unknown as import('../src/waker.ts').Active);
  try {
    const edit = settings({ op: 'edit', id, revision: saved.revision, rule: { ...rule, instruction: 'Draft only' } });
    assert.deepEqual((await call())?.data, [edit.rules[0].rule]);
    settings({ op: 'stop', id, revision: edit.revision });
    assert.deepEqual((await call())?.data, []);
    assert.equal(news.length, 2);
    assert.ok(news.every(s => s.includes('rf repeats') && !s.includes('Draft only')));
    assert.deepEqual(inst.log.map(e => e.op), ['create', 'run']);
  } finally { active.delete(inst.id); }
});

async function server(t: TestContext, outlook = false) {
  const { root, inst, opts, api, ticks } = fixture(t), identity = await idp();
  if (outlook) {
    writeJson('connections.json', { ...conns, graph: { type: 'graph' } });
    const mail = 'm365:mail:' + owner, shared = 'm365:mail:reports@demo.test';
    saveLogin(owner, { id: 'm365', kind: 'm365', name: 'Microsoft 365', since: '2026', account: owner, generation: 'abc',
      scopes: ['Mail.ReadWrite', 'Mail.ReadWrite.Shared'], offers: [{ id: shared, name: 'Reports' }, { id: mail, name: 'Mine' }] });
    ownSeries('s', owner, [...ticks, shared, mail]);
  }
  const token = newToken(owner, 'test', 1), admin = newToken(other, 'test', 1);
  const image = join(root, 'agent');
  mkdirSync(join(image, 'usr'), { recursive: true });
  const proc = spawn(process.execPath, ['src/server.ts', root, '0'], { env: {
    ...policy, ...(outlook && { RF_REPEAT_DRAFT_TRIAL: 's:' + owner, RF_M365_SCOPES: 'Mail.ReadWrite Mail.ReadWrite.Shared' }), PATH: process.env.PATH, HOME: root, ...identity.env('http://127.0.0.1:0'), RF_AGENT_ROOT: image,
    RF_HOST: '127.0.0.1', RF_MAX_RUNS: '0', RF_SCRATCH: join(root, 'scratch'),
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { identity.close(); if (proc.exitCode === null) { proc.kill(); await once(proc, 'exit'); } });
  let errors = '';
  proc.stderr!.on('data', d => errors += d);
  const base = await new Promise<string>((resolve, reject) => {
    proc.stdout!.on('data', d => { const m = String(d).match(/rollforward on (http:\/\/127\.0\.0\.1:\d+)/); if (m) resolve(m[1]); });
    proc.once('exit', () => reject(Error(errors)));
  });
  return { base, root, inst, token, admin, opts, api };
}

for (const [kind, personal] of Object.entries({
  token: 'rft_' + 'a_-0'.repeat(8), link: 'https://portal.test/otp/832417',
  prose: 'the password is ExampleOnly123!', address: 'www.portal.test/otp/832417',
})) test(`credentials are refused for new repeat terms and a risky old head holds only its destination (${kind})`, async t => {
  const { inst, add, settings } = fixture(t), lease = authority(inst);
  const { message } = await import('../src/waker.ts');
  const { agentCall } = await import('../src/agent-api.ts');
  const { buildRunAuthorityAndTask, judgeLater } = await import('../src/connections.ts');
  inst.append('server', 'run', { run: 1, runner: owner, authority: lease });
  for (const field of ['instruction', 'action', 'target', 'conditions']) {
    assert.throws(() => add({ [field]: `Only with ${personal} after review` }), (err: Error & { status?: number }) => err.status === 400 && !err.message.includes(personal));
  }
  add({ conditions: 'This row will be replaced with an old rule.' });
  const safe = add({ target: 'Safe site row: https://portal.test/drafts/832418' }).rules[1].rule;
  const connectionRule = add({ kind: 'connection', name: 'reports' }).rules[2].rule;

  // Simulate a head written before the recognizer rejected these personal tokens.
  const path = join(seriesDir('s'), 'repeats.json');
  const head = JSON.parse(readFileSync(path, 'utf8'));
  const old = head.state.records[0];
  old.original.conditions = old.rule.conditions = `Only with ${personal} after review`;
  head.revision = createHash('sha256').update(JSON.stringify(head.state)).digest('hex');
  writeFileSync(path, JSON.stringify(head));
  touchView(path);

  const run = { inst, n: 1, authority: lease };
  const worker = await agentCall(run, '/agent/repeats', 'GET', async () => { throw Error('no body expected'); });
  assert.deepEqual(worker?.data, [safe, connectionRule]);
  const opening = message(inst, 1, [], true, [], lease);
  assert.ok(opening.includes(JSON.stringify(safe)));
  assert.ok(!opening.includes(personal));
  const snapshot = (live: NonNullable<Parameters<typeof buildRunAuthorityAndTask>[1]['live']>) =>
    buildRunAuthorityAndTask(inst, { owner, run: 1, epoch: lease.epoch, workspace: lease.workspace, live });
  const site = snapshot({ site: 'portal-a' }), connection = snapshot({ connection: 'reports' });
  assert.ok(!JSON.stringify(site).includes(personal));
  assert.deepEqual(site.authority.repeatApprovals, [safe]);
  assert.equal(site.authority.incomplete, true, 'absence of a mandatory limit is not permission');
  assert.equal(connection.authority.incomplete, undefined);
  assert.deepEqual(connection.authority.repeatApprovals, [connectionRule]);
  let calls = 0;
  const judge = ({ authority, task }: typeof site) => judgeLater(inst, { decisionId: 'test', ruleId: 'write_escalate', authority, task }, {
    decide: async q => { calls++; assert.ok(!JSON.stringify(q).includes(personal)); return { action: 'allow', reason: 'local test' }; },
  });
  await judge(site);
  assert.equal(calls, 0);
  await judge(connection);
  assert.equal(calls, 1);
  const view = settings();
  assert.equal(view.rules[0].status, 'unavailable');
  assert.ok(readFileSync(path, 'utf8').includes(personal), 'history is not rewritten on read');
  settings({ op: 'stop', id: old.rule.id, revision: view.revision });
  assert.equal(snapshot({ site: 'portal-a' }).authority.incomplete, undefined);
});

test('HTTP: only the owner writes, no second confirmation, stale editor refused, no instruction in global audit', { timeout: 20000 }, async t => {
  const { base, root, token, admin } = await server(t);
  const call = (data?: unknown, who = token) => fetch(`${base}/api/series/s/repeats`, { headers: { authorization: `Bearer ${who}` },
    ...(data !== undefined && { method: 'PUT', body: JSON.stringify(data) }) });
  const ok = async (data?: unknown) => { const r = await call(data); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  assert.equal((await call(undefined, admin)).status, 403);
  const first = await ok();
  assert.deepEqual(first.rules, []);
  const input = { op: 'add', revision: first.revision, rule };
  assert.equal((await call(input, admin)).status, 403);
  const duplicate = JSON.stringify(input).replace('"action":', '"ac\\u0074ion":"publish","action":');
  const ambiguous = await fetch(base + '/api/series/s/repeats', { method: 'PUT', headers: { authorization: 'Bearer ' + token }, body: duplicate });
  assert.equal(ambiguous.status, 400, 'do not silently discard one action');
  const saved = await ok(input), id = saved.rules[0].rule.id;
  assert.equal(saved.rules[0].rule.instruction, rule.instruction);
  assert.equal((await call(input)).status, 409);
  const edited = await ok({ op: 'edit', revision: saved.revision, id, rule: { ...rule, target: 'South' } });
  assert.equal(edited.rules[0].original.target, rule.target);
  assert.equal(edited.rules[0].rule.target, 'South');
  assert.deepEqual((await ok({ op: 'stop', revision: edited.revision, id })).rules, []);
  assert.deepEqual((await ok()).rules, []);
  const global = join(root, '.rf', 'log.jsonl');
  if (existsSync(global)) assert.doesNotMatch(readFileSync(global, 'utf8'), /Never submit|North account|South/);
});

test('page: unsent words to a weekday Outlook rule, explicit missing facts, one save, no post or schedule', { timeout: 30000 }, async t => {
  const { chromium } = await import('playwright');
  const { base, inst, token, admin } = await server(t, true), browser = await chromium.launch();
  t.after(() => browser.close());
  const open = async (auth: string) => {
    const page = await browser.newPage({ extraHTTPHeaders: { authorization: 'Bearer ' + auth } });
    page.setDefaultTimeout(5000);
    await page.goto(base + '/#/' + inst.id);
    await page.waitForSelector('#lh .view-seg');
    return page;
  };
  const manager = await open(admin);
  assert.equal(await manager.locator('[data-act=repeat-compose]').count(), 0);
  const page = await open(token), writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.method() + ' ' + new URL(r.url()).pathname); });
  const words = '  Every weekday through 31 January, put one copy of the factoring report in my Outlook Drafts. Never send it.\n';
  await page.fill('#newcomment', words);
  assert.match(await page.innerText('#repeat-hint'), /Not approved .*factoring report .*31 January .*year needed.*Time zone needed/);
  const start = async () => {
    await page.getByRole('button', { name: 'Record as repeat' }).click();
    await page.waitForSelector('#repeat-instruction');
  };
  await start();
  assert.equal(await page.inputValue('#repeat-instruction'), words);
  assert.equal(await page.inputValue('#repeat-year'), '');
  assert.equal(await page.inputValue('#repeat-zone'), '');
  assert.equal(await page.inputValue('#repeat-report'), 'factoring report');
  assert.match(await page.innerText('#repeat-box option:checked'), /owner@demo.test · graph/);
  for (const text of ['Never send', 'No schedule created', 'At most one draft per weekday', '31 January', '2,048 UTF-8 bytes']) assert.ok((await page.innerText('#pv')).includes(text));
  await page.click('[data-act=repeat-save]');
  assert.equal(writes.filter(w => w.endsWith('/repeats')).length, 0);
  await page.click('[data-act=repeat-cancel]');
  assert.equal(await page.inputValue('#newcomment'), words);
  await start();
  await page.fill('#repeat-year', '2099');
  await page.fill('#repeat-zone', 'Asia/Hong_Kong');
  await page.click('[data-act=repeat-save]');
  await page.waitForSelector('[data-act=repeat-stop]');
  assert.equal(await page.inputValue('#newcomment'), '');
  assert.equal(await page.isVisible('#repeat-hint'), false);
  assert.deepEqual(writes.filter(w => /repeat|wake|message|comment|consent|login/.test(w)), ['PUT /api/series/s/repeats']);
  const read = async () => (await page.request.get(base + '/api/series/s/repeats')).json();
  const saved = (await read()).rules[0];
  assert.deepEqual(saved.rule, saved.original);
  assert.equal(saved.rule.instruction, words);
  assert.deepEqual(saved.rule.draft, { offer: 'm365:mail:' + owner, report: 'factoring report', through: '2099-01-31', zone: 'Asia/Hong_Kong', neverSend: true });
  assert.equal(saved.rule.expires, '2099-01-31T16:00:00.000Z');
  assert.match(await page.innerText('#pv'), /2,048 UTF-8 bytes/);
  assert.match(await page.innerText('#pv'), /2099-01-31 inclusive \(Asia\/Hong_Kong\)/);
  await page.click('[data-act=repeat-edit]');
  await page.fill('#repeat-instruction', 'Only if all entries were reconciled. Never send.');
  await page.click('[data-act=repeat-save]');
  await page.click('#pv details summary');
  assert.ok((await page.textContent('#pv details'))?.includes(words));
  await page.click('[data-act=repeat-stop]');
  await page.getByText('No repeat approvals.', { exact: true }).waitFor();
  await page.click('#pv [data-act=unpv]');
  const full = words.replace('31 January', '31 January 2099 (Asia/Hong_Kong)');
  await page.fill('#newcomment', full);
  await start();
  assert.equal(await page.inputValue('#repeat-through'), '2099-01-31');
  assert.equal(await page.inputValue('#repeat-zone'), 'Asia/Hong_Kong');
  await page.click('[data-act=repeat-cancel]');
  await page.fill('#newcomment', 'Please draft something in their mailbox every Friday.');
  await start();
  for (const k of ['box', 'zone', 'through', 'report']) assert.equal(await page.inputValue('#repeat-' + k), '');
  await page.click('[data-act=repeat-cancel]');
  await page.fill('#newcomment', full);
  await page.check('#comment-quiet');
  await page.click('#conv [data-act=comment]');
  await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>('#newcomment')?.value);
  assert.deepEqual((await read()).rules, [], 'a plain Comment, even matching exactly, grants no approval');
});

test('page: repeat as first input, plain-text scope, Edit, Stop and stale editor', { timeout: 30000 }, async t => {
  const { chromium } = await import('playwright');
  const { base, inst, token, admin, opts, api } = await server(t), browser = await chromium.launch();
  t.after(() => browser.close());
  const open = async (auth = token) => {
    const page = await browser.newPage({ extraHTTPHeaders: { authorization: 'Bearer ' + auth } });
    page.setDefaultTimeout(5000);
    await page.goto(base + '/#/' + inst.id);
    await page.waitForSelector('#lh .view-seg');
    return page;
  };
  const manager = await open(admin);
  assert.equal(await manager.locator('[data-act=repeats]').count(), 0);
  const page = await open();
  let writes = 0;
  page.on('request', req => { if (req.method() === 'PUT' && req.url().endsWith('/repeats')) writes++; });
  await page.click('#lh [data-act=repeats]');
  const instruction = '\n  Repeat <img src=x onerror=alert(1)> & only drafts.  ';
  for (const k of ['instruction', 'action', 'target', 'conditions'] as const)
    await page.fill('#repeat-' + k, k === 'instruction' ? instruction : rule[k]);
  await page.selectOption('#repeat-place', { label: 'Website · portal-a' });
  await page.fill('#repeat-end', '2099-01-01T00:00');
  await page.click('[data-act=repeat-save]');
  await page.waitForSelector('[data-act=repeat-stop]');
  assert.equal(writes, 1);
  assert.equal(await page.locator('#pv img').count(), 0);
  const summary = await page.textContent('#pv');
  for (const term of [instruction, rule.action, rule.target, rule.conditions, '2099-01-01 00:00 UTC']) assert.ok(summary?.includes(term), `${term} not in ${summary}`);
  const second = await open();
  await second.click('#lh [data-act=repeats]');
  await second.click('[data-act=repeat-edit]');
  await page.click('[data-act=repeat-edit]');
  assert.equal(await page.inputValue('#repeat-instruction'), instruction);
  await page.fill('#repeat-instruction', 'Draft only. No transfers.');
  await page.click('[data-act=repeat-save]');
  await page.click('#pv details summary');
  assert.ok((await page.textContent('#pv details'))?.includes(instruction));
  assert.equal(eligibleRepeats(inst, opts).rules[0].instruction, 'Draft only. No transfers.');
  await page.click('[data-act=repeat-stop]');
  await page.getByText('No repeat approvals.', { exact: true }).waitFor();
  assert.equal(writes, 3);
  await second.click('[data-act=repeat-save]');
  await second.locator('#pvn[role=alert]').waitFor();
  assert.match(await second.innerText('#pvn'), /changed/);
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  await page.click('#pv [data-act=unpv]');
  await page.click('#side [data-act=settings][data-id=s]');
  await page.click('#pv [data-act=repeats]');
  await page.selectOption('#repeat-place', { label: 'API · reports' });
  for (const k of ['instruction', 'action', 'target', 'conditions'] as const) await page.fill('#repeat-' + k, rule[k]);
  await page.fill('#repeat-end', '2099-01-01T00:00');
  await page.click('[data-act=repeat-save]');
  await page.waitForSelector('[data-act=repeat-stop]');
  assert.equal(eligibleRepeats(inst, api).rules.length, 1);
  assert.equal(eligibleRepeats(inst, opts).rules.length, 0);
  assert.deepEqual(inst.log.map(e => e.op), ['create']);
});
