import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright';
import { idp } from './idp.ts';
import { readFixtureTree, writeFixtureTree } from './owner-fixture.ts';

// A workspace's viewers see all of it and change nothing in it, whatever else they are elsewhere.
const admin = 'admin@demo.test', olga = 'olga@demo.test', alice = 'alice@demo.test', vic = 'vic@demo.test', out = 'out@demo.test';
const group = '0b8e5c8a-6d3e-4c21-9f2a-1d2e3f4a5b6c';
const tmp = mkdtempSync(join(tmpdir(), 'rf-viewer-')), root = join(tmp, 'data');
let proc: ChildProcess, base: string, entra: Awaited<ReturnType<typeof idp>>;
const cookies: Record<string, string> = {};
const call = (method: string, path: string, body?: unknown, who = olga) => fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });
async function ok(method: string, path: string, body?: unknown, who = olga) {
  const res = await call(method, path, body, who), text = await res.text();
  assert.equal(res.status, 200, `${method} ${path}: ${text}`);
  return text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text;
}
const workspace = async (id: string, who = olga) => (await ok('GET', '/api', undefined, who)).find((w: any) => w.id === id);
const signIn = async (who: string) => { cookies[who] = (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0]; };
const people = (w: any) => ({ owners: w.owners, members: w.members, viewers: w.viewers });
async function make(name: string, who = olga, ws = 'ws') {
  const { id } = await ok('POST', '/api/series', { workspace: ws, name, logins: [], autonomous: false }, who);
  return { sid: id as string, inst: (await ok('POST', `/api/series/${id}`, { label: 'Jan', quiet: true }, who)).id as string };
}

before(async () => {
  mkdirSync(join(root, '.rf'), { recursive: true });
  // ws has viewers; old is as a server before this release left it, with none.
  writeFixtureTree(root, {
    workspaces: {
      ws: { name: 'Finance', owners: [olga], members: [alice], viewers: [vic] }, old: { name: 'Old', owners: [olga], members: [vic] },
      from: { name: 'From', owners: [olga], members: [alice], viewers: [vic, out] }, into: { name: 'Into', owners: [olga], members: [] },
      vics: { name: 'Vics', owners: [vic], members: [] },
      grp: { name: 'Grouped', owners: [olga], members: [group], viewers: [vic] }, files: { name: 'Files', owners: [olga], members: [alice, out], viewers: [vic] },
    }, series: {},
  });
  writeFileSync(join(root, '.rf', 'session.key'), randomBytes(32), { mode: 0o600 });
  writeFileSync(join(root, '.rf', 'seal.key'), randomBytes(32), { mode: 0o600 });
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const env = { ...process.env, ...entra.env(base), RF_ADMINS: admin, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '25', RF_SCRATCH: join(tmp, 'scratch') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  proc = spawn(process.execPath, ['src/server.ts', root, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  proc.stderr!.on('data', d => { errors += d; });
  await new Promise<void>((resolve, reject) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && resolve());
    proc.once('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  for (const who of [admin, olga, alice, vic, out]) await signIn(who);
});

after(async () => {
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('a viewer reads everything in the workspace: its series, instances, files, conversation, notes and status', async () => {
  const { sid, inst } = await make('Reads');
  await ok('POST', `/api/instances/${inst}/upload?name=in.txt&quiet`, { x: 1 });
  await ok('POST', '/api/messages', { series: sid, text: 'From October, the new portal' });
  const w = await workspace('ws', vic);
  assert.deepEqual([w.name, w.manage, w.work], ['Finance', false, false]);
  assert.deepEqual([(await workspace('ws')).work, (await workspace('ws', alice)).work, (await workspace('ws', admin)).work], [true, true, true]);
  assert.ok(w.series.some((s: any) => s.id === sid));
  for (const path of [`/api/instances/${inst}`, `/api/instances/${inst}/trace`, `/api/instances/${inst}/summary`, `/api/series/${sid}/notes`, `/api/series/${sid}/credentials`,
    `/preview/${inst}/upload/in.txt`, `/files/${inst}/log.jsonl`, '/api/status', '/api/runs', '/api/activity', '/api/files?path=Finance'])
    assert.equal((await call('GET', path, undefined, vic)).status, 200, path);
  assert.equal((await call('GET', `/api/instances/${inst}`, undefined, out)).status, 404, 'someone outside still sees nothing');
});

test("an instance's files are downloaded by its series owner and the workspace's managers alone; a viewer and other members read them in Preview", async () => {
  const { sid, inst } = await make('Takes', alice, 'files'), png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  for (const [name, body] of [['in.txt', 'secret 42'], ['shot.png', png]] as const)
    assert.equal((await fetch(`${base}/api/instances/${inst}/upload?name=${name}&quiet`, { method: 'POST', headers: { cookie: cookies[alice] }, body })).status, 200);
  const dir = join(root, 'series', sid, 'content', 'Jan');
  mkdirSync(join(dir, 'working'), { recursive: true });
  writeFileSync(join(dir, 'working', 'out.txt'), 'total 42');
  const get = (path: string, who: string, headers: Record<string, string> = {}, method = 'GET') => fetch(base + path, { method, headers: { cookie: cookies[who], ...headers } });
  const text = `/files/${inst}/upload/in.txt`, made = `/files/${inst}/working/out.txt`, picture = `/files/${inst}/upload/shot.png`, image = { 'sec-fetch-dest': 'image' };
  // olga owns the workspace and not the series, alice the series alone; admins manage every workspace.
  for (const who of [alice, olga, admin]) for (const path of [text, made, picture])
    assert.equal((await get(path, who)).status, 200, `${who} ${path}`);
  for (const who of [vic, out]) {
    for (const path of [text, made, picture, `/files/${inst}/.git/HEAD`, `/files/${inst}/.git/config`]) {
      const res = await get(path, who), said = await res.text();
      assert.equal(res.status, 403, `${who} ${path}: ${said}`);
      assert.match(said, /^only the series owner, alice@demo\.test, or a workspace manager downloads this file; open it in Preview$/);
    }
    assert.equal((await get(text, who, image)).status, 403, 'a text file asked for as a picture');
    assert.equal((await get(picture, who, { 'sec-fetch-dest': 'document' })).status, 403, 'a picture opened by its address');
    const shown = await get(picture, who, image);
    assert.deepEqual([shown.status, Buffer.from(await shown.arrayBuffer()).equals(png)], [200, true], 'a picture the page shows');
    assert.equal((await get(text, who, {}, 'HEAD')).status, 200, 'whether an attachment is still there');
    for (const [path, says] of [['upload/in.txt', 'secret 42'], ['working/out.txt', 'total 42']])
      assert.deepEqual(await ok('GET', `/preview/${inst}/${path}`, undefined, who), { text: says });
    assert.equal((await get(`/files/${inst}/log.jsonl`, who)).status, 200, 'the log rf log reads');
  }
  // The right goes with the series, and with the role.
  await ok('PUT', `/api/series/${sid}/owner`, { owner: out });
  assert.deepEqual([(await get(text, out)).status, (await get(text, alice)).status], [200, 403], 'the new owner downloads, the old one no longer');
  await ok('PUT', '/api/workspaces/files', { add: alice, as: 'owner' });
  assert.equal((await get(text, alice)).status, 200, 'made an owner of the workspace');
  await ok('PUT', '/api/workspaces/files', { add: alice, as: 'member' });
});

test('a viewer changes nothing: every write to the workspace, its series and its instances is refused and leaves no trace', async () => {
  const { sid, inst } = await make('Writes');
  const before = (await ok('GET', `/api/instances/${inst}`)).log.length;
  const writes: [string, string, unknown?][] = [
    ['POST', '/api/series', { workspace: 'ws', name: 'Mine', logins: [], autonomous: false }],
    ['POST', '/api/series', { workspace: 'ws', single: true }],
    ['PUT', `/api/series/${sid}`, { name: 'Renamed' }], ['PUT', `/api/series/${sid}`, { archived: true }],
    ['PUT', `/api/series/${sid}/owner`, { owner: vic }], ['PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: true }],
    ['PUT', `/api/series/${sid}/routing`, { weights: { main: 1 }, revision: 'older' }],
    ['POST', `/api/series/${sid}`, { label: 'Feb' }], ['POST', `/api/series/${sid}/promote`, { name: 'P' }],
    ['POST', `/api/series/${sid}/attach?name=a.txt`, {}], ['POST', `/api/series/${sid}/notes`, { text: 'A note' }],
    ['POST', '/api/messages', { series: sid, text: 'A note' }], ['POST', '/api/messages', { instance: inst, text: 'Hello' }],
    ['POST', '/api/messages', { instance: inst, id: 'c1', how: 'approve' }], ['POST', '/api/messages', { instance: inst, id: 'c1', dismiss: 'open' }],
    ...['comment', 'signoff', 'reject', 'interrupt', 'close', 'react', 'outcome', 'delete', 'rename?as=X', 'attach?name=a.txt', 'upload?name=a.txt']
      .map((a): [string, string, unknown] => ['POST', `/api/instances/${inst}/${a}`, { text: 'x', thread: 'c1', up: true }]),
    ['PUT', `/api/wakes/${inst}`, { at: '2099-01-01' }], ['PUT', `/api/wakes/${sid}`, { at: '2099-01-01' }],
    ['PUT', '/api/workspaces/ws', { name: 'Taken' }], ['PUT', '/api/workspaces/ws', { add: vic, as: 'owner' }], ['PUT', '/api/workspaces/ws', { archived: true }],
    ['PUT', '/api/workspaces/ws/readers/old'], ['PUT', '/api/proposals/ws', { kind: 'merge', to: 'old' }],
  ];
  for (const [method, path, body] of writes) {
    const res = await call(method, path, body, vic);
    assert.equal(res.status, 403, `${method} ${path} ${JSON.stringify(body)}: ${res.status} ${await res.text()}`);
  }
  assert.match(await (await call('POST', '/api/messages', { series: sid, text: 'A note' }, vic)).text(), /you view Finance: only its owners and members/);
  assert.equal((await ok('GET', `/api/instances/${inst}`)).log.length, before);
  assert.deepEqual(await ok('GET', `/api/series/${sid}/notes`), []);
  const w = await workspace('ws');
  assert.deepEqual([w.name, w.archived, w.series.some((s: any) => s.name === 'Mine')], ['Finance', false, false]);
  assert.deepEqual(w.series.find((s: any) => s.id === sid).wakes, []);
  // A member still leaves notes and asks for wakes, as before.
  await ok('POST', '/api/messages', { series: sid, text: 'A member may' }, alice);
  await ok('PUT', `/api/wakes/${inst}`, { at: '2099-01-01' }, alice);
});

test("a wake's or a request's id gives a viewer no way to change it", async () => {
  const { sid, inst } = await make('Waking');
  const { id } = await ok('PUT', `/api/wakes/${inst}`, { at: '2099-01-01' }, alice);
  assert.equal((await call('DELETE', `/api/wakes/${id}`, undefined, vic)).status, 403);
  assert.equal((await call('PATCH', `/api/wakes/${id}`, { paused: true }, vic)).status, 403);
  await ok('PUT', `/api/wakes/${inst}`, { at: 'now' }, alice);
  let request: string | undefined;
  for (let k = 0; k < 100 && !request; k++) {
    request = (await workspace('ws')).series.find((s: any) => s.id === sid).requests[0]?.id;
    if (!request) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(request, 'a due request of a member waits on the owner');
  assert.equal((await call('POST', `/api/requests/${request}`, {}, vic)).status, 403);
  assert.equal((await call('DELETE', `/api/requests/${request}`, undefined, vic)).status, 403);
});

test('one entry has one role: adding sets it, changing it moves it, and the strongest of two lists stands', async () => {
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [vic], viewers: [] }, 'a workspace saved before viewers has none');
  await ok('PUT', '/api/workspaces/old', { add: 'Out@demo.test', as: 'viewer' });
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [vic], viewers: [out] });
  await ok('PUT', '/api/workspaces/old', { add: vic, as: 'viewer' });
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [], viewers: [out, vic] });
  await ok('PUT', '/api/workspaces/old', { add: vic, as: 'owner' });
  assert.deepEqual(people(await workspace('old')), { owners: [olga, vic], members: [], viewers: [out] });
  await ok('PUT', '/api/workspaces/old', { owners: [olga], members: [vic], viewers: [olga, vic, out] });
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [vic], viewers: [out] });
  await ok('PUT', '/api/workspaces/old', { owners: [olga], members: [] });
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [], viewers: [out] }, 'a client that knows no viewers leaves them');
  await ok('PUT', '/api/workspaces/old', { remove: out });
  assert.deepEqual(people(await workspace('old')), { owners: [olga], members: [], viewers: [] });
  assert.equal((await call('PUT', '/api/workspaces/old', { add: vic, as: 'boss' })).status, 400, 'an unknown role is refused, not taken as another');
  assert.equal((await call('PUT', '/api/workspaces/old', { viewers: ['nobody'] })).status, 400);
  assert.deepEqual((await ok('GET', '/api/workspaces/ws/people')).map((p: any) => [p.who, p.as]), [[olga, 'owner'], [alice, 'member'], [vic, 'viewer']]);
  assert.ok((readFixtureTree(root).workspaces.ws as any).viewers.includes(vic));
});

test('a viewer by email who is a member by an Entra group works as a member', async () => {
  assert.equal((await workspace('grp', vic)).work, false);
  entra.who.groups[vic] = [group];
  await signIn(vic);
  assert.equal((await workspace('grp', vic)).work, true);
  await ok('POST', '/api/series', { workspace: 'grp', name: 'By group', logins: [], autonomous: false }, vic);
  delete entra.who.groups[vic];
  await signIn(vic);
});

test("a series' owner made a viewer must hand it on first; forced, their series stops running and can't be theirs again", async () => {
  const { sid } = await make('Owned', alice);
  const refused = await call('PUT', '/api/workspaces/ws', { add: alice, as: 'viewer' });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Finance\/Owned/);
  assert.ok((await workspace('ws')).members.includes(alice), 'refused, it changed nothing');
  await ok('PUT', '/api/workspaces/ws', { add: alice, as: 'viewer', force: true });
  const s = (await workspace('ws')).series.find((s: any) => s.id === sid);
  assert.deepEqual([s.owner, s.ownerUnavailable, s.consent], [alice, true, null], 'nothing of theirs is lent any more');
  assert.equal((await call('PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: true }, alice)).status, 403);
  await ok('PUT', `/api/series/${sid}/owner`, { owner: olga });
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, { owner: alice })).status, 400, 'a viewer cannot own a series');
  assert.ok(!(await ok('GET', `/api/series/${sid}/owners`)).includes(vic), 'nor is one offered');
  await ok('PUT', '/api/workspaces/ws', { add: alice, as: 'member' });
});

test("merging a workspace keeps its viewers viewers, and promotes nobody's reading to work", async () => {
  await ok('PUT', '/api/proposals/from', { kind: 'merge', to: 'into' });
  const preview = await ok('GET', '/api/proposals/from');
  assert.deepEqual([preview.people, preview.viewers], [[alice], [vic, out]]);
  await ok('POST', '/api/proposals/from', { owners: [], members: [alice] });
  assert.deepEqual(people(await workspace('into')), { owners: [olga], members: [alice], viewers: [vic, out] });
  assert.equal((await call('POST', '/api/series', { workspace: 'into', name: 'No', logins: [], autonomous: false }, vic)).status, 403);
});

test("someone who views a workspace brings nothing into what its agents read, nor proposes to move a series of theirs there", async () => {
  assert.equal((await call('PUT', '/api/workspaces/vics/readers/ws', undefined, vic)).status, 403);
  assert.equal((await call('PUT', '/api/proposals/vics', { kind: 'merge', to: 'ws' }, vic)).status, 403);
  assert.deepEqual((await workspace('ws')).reads, []);
});

test('an addition meant for someone new is refused for someone there, whatever the page last saw, so it lowers no one', async () => {
  const res = await call('PUT', '/api/workspaces/ws', { add: alice, as: 'viewer', new: true });
  assert.deepEqual([res.status, await res.text()], [409, 'alice@demo.test is already a member here: change their role in the list']);
  assert.ok((await workspace('ws')).members.includes(alice));
});

test("a member made a viewer is no longer asked for what they can't do", async () => {
  const { inst } = await make('Asked');
  assert.ok(inst);
  const { status } = await call('PUT', '/api/workspaces/ws', { add: alice, as: 'viewer' });
  assert.equal(status, 200);
  assert.ok((await workspace('ws', alice)).series.every((s: any) => s.noteNotices.length === 0));
  await ok('PUT', '/api/workspaces/ws', { add: alice, as: 'member' });
});

test('rf people lists viewers and sets them', async () => {
  const token = (await ok('POST', '/tokens', { name: 'cli', days: 1 })).token;
  mkdirSync(join(tmp, '.config'), { recursive: true });
  writeFileSync(join(tmp, '.config', 'rollforward.json'), JSON.stringify({ url: base, token }));
  // Never synchronously: the server rf asks may itself ask the stand-in Microsoft, which answers from this process.
  const rf = async (...args: string[]) => (await promisify(execFile)(process.execPath, ['--no-warnings', 'src/rf-people.ts', ...args], { env: { ...process.env, HOME: tmp }, timeout: 60_000 })).stdout;
  assert.match(await rf('people', 'Finance'), new RegExp(`viewer ${vic}`));
  const file = join(tmp, 'people.txt');
  writeFileSync(file, `owner ${olga}\nviewer ${alice}\nmember ${vic}\n`);
  assert.match(await rf('people', 'Finance', '--set', file, '--force'), new RegExp(`${vic}: viewer -> member`));
  assert.deepEqual(people(await workspace('ws')), { owners: [olga], members: [vic], viewers: [alice] });
  writeFileSync(file, `owner ${olga}\nmember ${alice}\nviewer ${vic}\n`);
  await rf('people', 'Finance', '--set', file);
  assert.deepEqual(people(await workspace('ws')), { owners: [olga], members: [alice], viewers: [vic] });
});

async function as(browser: Browser, who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } }), [name, value] = cookies[who].split(/=(.*)/s);
  await context.addCookies([{ name, value, url: base }]);
  return context.newPage();
}

test('settings add people with a role, Viewer unless chosen, never change someone already there by adding them, and change a role in the list', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { id: ws } = await ok('PUT', '/api/workspaces/into', { owners: [olga], members: [], viewers: [] }).then(() => ({ id: 'into' })), page = await as(browser, olga);
  const role = (who: string) => page.locator(`#pv select[data-p="${who}"]`);
  const add = async (who: string, pick?: string) => { await page.fill('#wperson', who); if (pick) await page.selectOption('#wrole', pick); await page.click('[data-act=wadd]'); };
  await page.goto(`${base}/#/${ws}`);
  await page.waitForFunction(id => cur?.w?.id === id, ws);
  await page.evaluate(() => openWorkspaceSettings());
  assert.deepEqual([await page.locator('#wrole option').allTextContents(), await page.inputValue('#wrole')], [['Owner', 'Member', 'Viewer'], 'viewer']);
  assert.equal(await page.evaluate(() => document.querySelector('#wrole')!.nextElementSibling!.getAttribute('data-act')), 'wadd', 'the role is just before Add');
  await add(vic);
  await role(vic).waitFor();
  assert.deepEqual([await role(vic).inputValue(), await page.inputValue('#wrole')], ['viewer', 'viewer']);
  await add(alice, 'member');
  await role(alice).waitFor();
  assert.equal(await role(alice).inputValue(), 'member');
  // Adding the owner again, with Viewer offered, must not lower them.
  await add(olga);
  await page.waitForSelector('#toasts .toast:has-text("already an owner here")');
  assert.deepEqual(people(await workspace('into')), { owners: [olga], members: [alice], viewers: [vic] });
  // A group there already takes a new label the same way, its role as it was.
  await add(`Finance HK <${group}>`, 'member');
  await page.waitForSelector(`#pv .ut span[title="${group}"]:text-is("Finance HK")`);
  await add(`Finance SG <${group}>`);
  await page.waitForSelector(`#pv .ut span[title="${group}"]:text-is("Finance SG")`);
  assert.equal(await role(group).inputValue(), 'member');
  await page.click(`#pv [data-act=wremove][data-p="${group}"]`);
  await role(group).waitFor({ state: 'detached' });
  await role(vic).selectOption('member');
  await page.waitForSelector(`#pv select[data-role=member][data-p="${vic}"]`);
  assert.deepEqual(people(await workspace('into')).members.sort(), [alice, vic]);
  // Someone who owns a series here stays what they are, as the list says again.
  const { sid } = await make('Alice owns', alice, 'into');
  await role(alice).selectOption('viewer');
  await page.waitForSelector('#toasts .toast:has-text("Alice owns")');
  assert.equal(await role(alice).inputValue(), 'member');
  await ok('PUT', `/api/series/${sid}/owner`, { owner: olga });
  await role(alice).selectOption('viewer');
  await page.waitForSelector(`#pv select[data-role=viewer][data-p="${alice}"]`);
  assert.deepEqual(people(await workspace('into')), { owners: [olga], members: [vic], viewers: [alice] });
  await page.close();
});

test('the page offers a viewer nothing to change: they read the instance, its notes and settings, and watch its browser without control', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { sid, inst } = await make('Seen');
  await ok('POST', '/api/messages', { series: sid, text: 'From October, the new portal' });
  await ok('PUT', `/api/wakes/${inst}`, { at: '2099-01-01', text: 'Pull the bank file' });
  const page = await as(browser, vic), errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route(`**/api/instances/${inst}*`, async r => {
    const res = await r.fetch();
    // Though it named the browser as theirs, as for a series' owner just made a viewer.
    await r.fulfill({ response: res, json: { ...await res.json(), run: { n: 1, cost: 0, browsers: ['bank'], yours: ['bank'] } } });
  });
  await page.route('**/runs/*/*/view*', r => r.fulfill({ contentType: 'text/html', body: 'watching' }));
  await page.goto(`${base}/#/${inst}`);
  await page.waitForSelector('#bar .viewing:text-is("Viewer · read-only")');
  await page.click('#bar [data-act=watch-open]');
  await page.locator('#player iframe').waitFor();
  assert.equal(await page.locator('#player iframe').getAttribute('src'), `/runs/${inst}/bank/view?watch`);
  assert.equal(await page.locator('[data-act=drive], [data-act=stop-browser], [data-act=interrupt]').count(), 0);
  const changes = ['new-task', 'new-instance', 'req-start', 'req-drop', 'rename', 'close', 'delete', 'series-owner', 'wakes', 'ticks', 'add', 'comment', 'outcome', 'react'];
  assert.deepEqual(await page.locator(changes.map(a => `[data-act=${a}]`).join(', ')).evaluateAll(es => es.map(e => (e as HTMLElement).dataset).filter(d => d.id !== 'vics').map(d => d.act)), [], 'nothing but in a workspace of their own');
  assert.equal(await page.locator('#newcomment').count(), 0);
  await page.click('#conv .compose.view-only [data-act=notes]');
  await page.waitForSelector('#pv .note:has-text("From October, the new portal")');
  assert.equal(await page.locator('#notetext, [data-act=note-post]').count(), 0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => openSeriesSettings());
  await page.waitForSelector('#pv[open] .sub:text-is("Viewer · read-only")');
  assert.deepEqual(await page.locator('#pv .pvb button').allTextContents(), ['Manage wakes…']);
  await page.click('#pv [data-act=manage-wakes]');
  await page.waitForSelector('#pv .wake-msg:text-is("Pull the bank file")');
  assert.equal(await page.locator('#pv .pvb button, #pv .wake-form').count(), 0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => openWorkspaceSettings());
  await page.waitForSelector('#pv[open] .ut.people');
  assert.equal(await page.locator('#pv select, #pv #wperson, #pv [data-act=wremove]').count(), 0);
  assert.ok((await page.locator('#pv .ut.people tr').allInnerTexts()).some(x => /vic@demo\.test\s+Viewer/.test(x)));
  assert.deepEqual(errors, []);
  await page.close();
});

test('the page shows a viewer and other members a file in Preview, a picture with it, and Download to its series owner alone', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { inst } = await make('Shown', alice, 'files'), png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  for (const [name, body] of [['in.txt', 'secret 42'], ['shot.png', png], ['bundle.zip', 'PK']] as const)
    assert.equal((await fetch(`${base}/api/instances/${inst}/upload?name=${name}&quiet`, { method: 'POST', headers: { cookie: cookies[alice] }, body })).status, 200);
  for (const [who, downloads] of [[alice, 1], [vic, 0], [out, 0]] as const) {
    const page = await as(browser, who), errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/#/${inst}`);
    // An open card lies over the tiles beside its own, so it's closed first.
    const card = async (name: string) => {
      if (await page.locator('#card').isVisible()) await page.click('#card [data-act=uncard]');
      await page.click(`.tile:has(.fn:text-is("${name}"))`);
      await page.waitForSelector('#card .cpv');
    };
    await card('in');
    await page.waitForSelector('#card .cpv pre:text-is("secret 42")');
    assert.equal(await page.locator('#card a:text-is("Download")').count(), downloads, `${who}'s card`);
    await page.click('#card .acts [data-act=preview]');
    await page.waitForSelector('#pv[open] pre:text-is("secret 42")');
    assert.equal(await page.locator('#pv a:text-is("Download")').count(), downloads, `${who}'s Preview`);
    await page.keyboard.press('Escape');
    await card('shot');
    await page.waitForFunction(() => (document.querySelector('#card .cpv img') as HTMLImageElement | null)?.naturalWidth === 1);
    await card('bundle');
    await page.waitForSelector(`#card .cpv .empty:has-text("${downloads ? 'Download it instead.' : 'The series owner and workspace managers can download it.'}")`);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
