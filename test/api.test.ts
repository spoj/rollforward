import { after, before, test } from 'node:test';
import { fireFixtureRequests, migrateFixtureMessages, readFixtureTree, writeFixtureTree, writeLegacyFixtureTree } from './owner-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { filesOf, standIns } from './push.ts';
import { idp } from './idp.ts';
import { readMessages } from '../src/message-store.ts';
import { replaceFile } from '../src/system.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const series = 'Weekly borrowing base', monthly = 'Monthly rec', renamed = 'Weekly BB';

const tmp = mkdtempSync(join(tmpdir(), 'rf-')), root = join(tmp, 'data');
let proc: ChildProcess, base: string, admin = '', entra: Awaited<ReturnType<typeof idp>>;
const adminEmail = 'admin@demo.test', bob = 'bob@demo.test', CAROL = 'cleo@demo.test', DANA = 'dora@demo.test', ERIN = 'enzo@demo.test';

const json = async (path: string, cookie = admin) => (await fetch(base + path, { headers: { cookie } })).json();
const call = (method: string, path: string, body?: BodyInit, cookie = admin) => fetch(base + path, { method, body, headers: { cookie } });
const postMessage = (body: object, cookie = admin) => call('POST', '/api/messages', JSON.stringify(body), cookie);
const sessionOf = (r: Response) => r.headers.getSetCookie().find(c => c.startsWith('rf_session='))?.split(';')[0];
// Signs in as a browser does: Sign in with Microsoft, at a stand-in for Microsoft that signs in whoever it's told.
const login = (email: string) => entra.signIn(base, email);
const workspaces = (cookie = admin) => json('/api', cookie);
const named = async (name: string) => (await workspaces()).find((w: { name: string }) => w.name === name);
const seriesList = async () => (await named('larkfield')).series;
const shown = async (name: string) => (await seriesList()).find((s: { name: string }) => s.name === name);
// Paths by id, found by name in larkfield: a series, or an instance and an action on it.
const iid = async (name: string, label: string) => (await shown(name)).instances.find((i: { label: string }) => i.label === label).id;
const at = async (name: string, label?: string, action?: string) => (label ? `/api/instances/${await iid(name, label)}${action ? `/${action}` : ''}` : `/api/series/${(await shown(name)).id}`);
function instDir(id: string): string {
  for (const sid of readdirSync(join(root, 'series'))) {
    const metaPath = join(root, 'series', sid, 'events', id, 'meta.json');
    if (!existsSync(metaPath)) continue;
    const delDir = join(root, 'series', sid, 'deleted', id);
    if (existsSync(delDir)) return delDir;
    const { label } = JSON.parse(readFileSync(metaPath, 'utf8'));
    return join(root, 'series', sid, 'content', label);
  }
  throw new Error(`no instance ${id}`);
}
const dir = async (name: string, label: string) => instDir(await iid(name, label));
const create = async (name: string, label: string, cookie = admin) => call('POST', await at(name), JSON.stringify({ label }), cookie);
async function grantFixtureWebsite(site: string, workspace: string) {
  const added = await call('POST', '/websites', JSON.stringify({ name: site, url: `https://${site}.example.com/` }));
  if (added.status === 409) await call('PATCH', `/websites/${encodeURIComponent(site)}`, JSON.stringify({ status: 'active' }));
  else assert.equal(added.status, 200);
  assert.equal((await call('POST', '/grants', JSON.stringify({ site, workspace, reason: 'Synthetic test ceiling' }))).status, 200);
}
// An instance's log, by its path, once its nth run has ended.
async function ran(path: string, n = 1) {
  let log: { op: string; [k: string]: any }[] = [];
  for (let i = 0; log.filter(e => e.op === 'done').length < n && i < 240; i++) {
    await new Promise(r => setTimeout(r, 250));
    ({ log } = await json(path));
  }
  assert.ok(log.filter(e => e.op === 'done').length >= n, `run ${n} ended`);
  return log;
}
// Once no run goes or waits, in all an admin sees.
async function quiet() {
  for (let i = 0; i < 240; i++) {
    const { running, queued } = await json('/api/status');
    if (!running.length && !queued.length) return;
    await new Promise(r => setTimeout(r, 250));
  }
  assert.fail('the runs never settled');
}

before(async () => {
  cpSync(join(app, 'test', 'fixture'), root, { recursive: true });
  const scratch = readdirSync(join(root, 'instances')).find(id => JSON.parse(readFileSync(join(root, 'instances', id, 'instance.json'), 'utf8')).label === 'scratch')!;
  const refusedLog = join(root, 'instances', scratch, 'log.jsonl'), entries = readFileSync(refusedLog, 'utf8').trim().split('\n');
  appendFileSync(refusedLog, JSON.stringify({ seq: entries.length + 1, at: new Date().toISOString(), by: 'server', op: 'browser', run: 1, site: 'waiting-hosts', login: bob, requests: 5, writes: 0, blocked: 5,
    hosts: Object.fromEntries(['files.example.net', 'intra.acme.localhost', 'cdn.example.net', 'tracker.example.net', 'unchecked.example.net'].map(h => [h, 1])) }) + '\n');
  const t0 = Date.now();
  for (const [idx, [n, offset, hosts, extra]] of ([
    [1, -3000, { 'files.example.net': 2, 'intra.acme.localhost': 1 }, {}],
    [1, -500, { 'later.example.net': 1 }, {}],
    [2, -2000, { 'files.example.net': 4 }, {}],
    [3, -1000, { 'files.example.net': 1 }, {}],
    [4, -400, { 'files.example.net': 9, 'old-site.example.net': 1 }, { siteId: '0000000000000000' }],
    [5, -120_000, { 'legacy-old.example.net': 3 }, {}],
  ] as const).entries()) {
    appendFileSync(refusedLog, JSON.stringify({ seq: entries.length + 2 + idx, at: new Date(t0 + offset).toISOString(), by: 'server', op: 'browser', run: n, site: 'waiting-hosts-dedup', login: bob, requests: 3, writes: 0, blocked: 2, hosts, ...extra }) + '\n');
  }
  // A copy of 2026-08-30 as earlier versions made one: its files but its session, open, and its log, then a duplicate entry.
  const august = join(root, 'instances', '3d70f7ca6f20'), copy = join(root, 'instances', 'c0b1ed000001');
  cpSync(august, copy, { recursive: true, filter: p => p !== join(august, 'session') });
  writeFileSync(join(copy, 'instance.json'), JSON.stringify({ label: '2026-08-30 copy', series: 'd83e3e5c41da' }));
  writeFileSync(join(copy, 'screen.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(august, 'screen.json'), 'utf8')), status: 'open' }));
  appendFileSync(join(copy, 'log.jsonl'), JSON.stringify({ seq: 15, at: new Date().toISOString(), by: adminEmail, op: 'duplicate', from: '2026-08-30', logins: [] }) + '\n');
  // An instance as v0.4.0 left it: bob ran it, its run read his comment and dana's, the agent asked erin, bob's last word went
  // unread, and carol took it over.
  const t = readFixtureTree(root), taken = join(root, 'instances', '01d7a4e00003');
  t.workspaces['01d7a4e00001'] = { name: 'Old takeover', owners: [], members: [CAROL, DANA, ERIN] };
  t.series['01d7a4e00002'] = { name: 'Rec', workspace: '01d7a4e00001' };
  t.series.fed001 = { name: 'Fed', workspace: '1b3031035ff6' };
  t.workspaces.dismisslegacy = { name: 'DismissAllWS', owners: [adminEmail], members: [], archived: true };
  t.series.dl_s1 = { name: 'S1', workspace: 'dismisslegacy' };
  t.series.dl_s2 = { name: 'S2', workspace: 'dismisslegacy' };
  t.series.dl_s3 = { name: 'S3', workspace: 'dismisslegacy' };
  t.workspaces.actws = { name: 'ActivityOpsWS', owners: [adminEmail], members: [], archived: true };
  t.series.act_s1 = { name: 'ActSeries', workspace: 'actws' };
  t.workspaces.dismissws = { name: 'DismissWs', owners: [adminEmail], members: [], archived: true };
  t.series.dm_s1 = { name: 'DismissSeries', workspace: 'dismissws' };
  t.workspaces.dismisspriv = { name: 'DismissPrivWs', owners: ['dismiss-carol@demo.test'], members: [], archived: true };
  t.series.dm_p1 = { name: 'PrivSeries', workspace: 'dismisspriv' };
  writeLegacyFixtureTree(root, t);
  for (const [id, sid, writerEmail, texts] of [
    ['dl_i1', 'dl_s1', bob, ['Legacy advice 1', 'Legacy advice 2']],
    ['dl_i2', 'dl_s2', bob, ['Archived legacy advice']],
    ['dl_i3', 'dl_s3', adminEmail, ['Open legacy note for Bob']],
  ] as const) {
    mkdirSync(join(root, 'series', sid), { recursive: true });
    const d = join(root, 'instances', id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'instance.json'), JSON.stringify({ label: 'Jan', series: sid }));
    writeFileSync(join(d, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
    writeFileSync(join(d, 'log.jsonl'), [
      { seq: 1, at: '2026-09-01T00:00:00.000Z', by: adminEmail, op: 'create', logins: [] },
      ...texts.map((text, idx) => ({ seq: idx + 2, at: `2026-09-01T00:0${idx + 1}:00.000Z`, by: writerEmail, op: 'comment', thread: `c${idx + 2}`, item: null, ref: null, text, informs: true })),
    ].map(e => JSON.stringify(e) + '\n').join(''));
  }
  mkdirSync(join(root, 'series', '01d7a4e00002'), { recursive: true });
  mkdirSync(taken);
  writeFileSync(join(taken, 'instance.json'), JSON.stringify({ label: '2026-10', series: '01d7a4e00002' }));
  writeFileSync(join(taken, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(taken, 'log.jsonl'), [
    { by: bob, op: 'create', logins: [] },
    { by: bob, op: 'comment', thread: 'c2', item: null, ref: null, text: 'Use the HSBC statement.' },
    { by: DANA, op: 'comment', thread: 'c3', item: null, ref: null, text: 'The rate moved.' },
    { by: 'server', op: 'run', run: 1, runner: bob, consent: 1, upto: 3 },
    { by: 'agent', op: 'comment', thread: 'c5', item: null, ref: null, text: 'Which account?', ask: 'question', to: ERIN, run: 1 },
    { by: 'agent', op: 'comment', thread: 'c6', item: null, ref: null, text: 'Send the pack?', ask: 'proposal', run: 1 },
    { by: 'server', op: 'done', run: 1, aborted: false, seen: 3, cost: 0.1 },
    { by: bob, op: 'comment', thread: 'c8', item: null, ref: null, text: 'Cut off at the 25th.', quiet: true },
    { by: CAROL, op: 'takeover', from: bob, logins: [] },
  ].map((e, i) => JSON.stringify({ seq: i + 1, at: `2026-10-01T0${i}:00:00.000Z`, ...e }) + '\n').join(''));
  const race = join(root, 'instances', 'race00000001');
  mkdirSync(join(race, 'working'), { recursive: true });
  writeFileSync(join(race, 'instance.json'), JSON.stringify({ label: '2026-11', series: '01d7a4e00002' }));
  writeFileSync(join(race, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(race, 'log.jsonl'), [
    { seq: 1, at: '2026-09-20T00:00:00Z', by: adminEmail, op: 'create', logins: [] },
    { seq: 2, at: '2026-09-20T00:01:00Z', by: 'agent', op: 'comment', thread: 'c2', item: null, ref: null, text: 'Send wire 1?', ask: 'proposal', to: adminEmail, run: 1 },
    { seq: 3, at: '2026-09-20T00:02:00Z', by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null, text: 'Send wire 2?', ask: 'proposal', to: adminEmail, run: 1 },
    { seq: 4, at: '2026-09-20T00:03:00Z', by: 'agent', op: 'comment', thread: 'c4', item: null, ref: null, text: 'Send wire 3?', ask: 'proposal', run: 1 },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  // A closed instance whose first run never logged its end, as some did before startup cut every run left going.
  const unfinished = join(root, 'instances', 'unfin0000001');
  mkdirSync(join(unfinished, 'working'), { recursive: true });
  writeFileSync(join(unfinished, 'instance.json'), JSON.stringify({ label: '2026-09', series: '01d7a4e00002' }));
  writeFileSync(join(unfinished, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
  writeFileSync(join(unfinished, 'log.jsonl'), [
    { seq: 1, at: '2026-09-01T00:00:00.000Z', by: CAROL, op: 'create', logins: [] },
    { seq: 2, at: '2026-09-01T01:00:00.000Z', by: 'server', op: 'run', run: 1, runner: CAROL },
    { seq: 3, at: '2026-09-01T01:10:00.000Z', by: 'agent', op: 'comment', thread: 'c3', item: null, ref: null, text: 'Halfway.', run: 1 },
    { seq: 4, at: '2026-09-02T00:00:00.000Z', by: 'server', op: 'run', run: 2, runner: CAROL },
    { seq: 5, at: '2026-09-02T00:05:00.000Z', by: 'server', op: 'done', run: 2, aborted: false, seen: 4, cost: 0.2 },
    { seq: 6, at: '2026-09-03T00:00:00.000Z', by: CAROL, op: 'close' },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  const since = new Date().toISOString();
  writeFileSync(join(root, 'series', 'd83e3e5c41da', 'series.json'), JSON.stringify({ version: 1, owner: adminEmail, epoch: 1, since }));
  writeFileSync(join(root, 'series', '01d7a4e00002', 'series.json'), JSON.stringify({ version: 1, owner: CAROL, epoch: 1, since }));
  mkdirSync(join(root, 'series', 'fed001'));
  writeFileSync(join(root, 'series', 'fed001', 'series.json'), JSON.stringify({ version: 1, owner: adminEmail, epoch: 1, since }));
  for (const sid of ['dl_s1', 'dl_s2', 'dl_s3'])
    writeFileSync(join(root, 'series', sid, 'series.json'), JSON.stringify({ version: 1, owner: adminEmail, epoch: 1, since }));
  mkdirSync(join(root, 'series', 'act_s1'), { recursive: true });
  writeFileSync(join(root, 'series', 'act_s1', 'series.json'), JSON.stringify({ version: 1, owner: adminEmail, epoch: 1, since }));
  mkdirSync(join(root, 'series', 'dm_s1'), { recursive: true });
  writeFileSync(join(root, 'series', 'dm_s1', 'series.json'), JSON.stringify({ version: 1, owner: adminEmail, epoch: 1, since }));
  const dmInst = join(root, 'instances', 'dm_i1');
  mkdirSync(join(dmInst, 'working'), { recursive: true });
  writeFileSync(join(dmInst, 'instance.json'), JSON.stringify({ label: 'D1', series: 'dm_s1' }));
  writeFileSync(join(dmInst, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(dmInst, 'log.jsonl'), [
    { seq: 1, at: '2026-09-01T00:00:00.000Z', by: adminEmail, op: 'create', logins: [] },
    { seq: 2, at: '2026-09-01T00:01:00.000Z', by: 'agent', op: 'comment', thread: 'c2', text: 'Old question 1?\nSecond line', ask: 'question', run: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 3, at: '2026-09-01T00:02:00.000Z', by: 'agent', op: 'comment', thread: 'c3', text: 'Send external email?', ask: 'proposal', run: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 4, at: '2026-09-01T00:03:00.000Z', by: 'agent', op: 'comment', thread: 'c4', text: 'Legacy ask item', ask: true, run: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 5, at: '2026-09-01T00:04:00.000Z', by: 'agent', op: 'comment', thread: 'c5', text: 'Question for Bob?', ask: 'question', to: bob, run: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 6, at: '2026-09-01T00:05:00.000Z', by: 'agent', op: 'comment', thread: 'c6', text: 'Need Bob input', ask: 'question', to: bob, run: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 7, at: '2026-09-01T00:06:00.000Z', by: bob, op: 'comment', thread: 'c7', text: 'Legacy FYI note', informs: true },
    { seq: 8, at: '2026-09-01T00:07:00.000Z', by: 'agent', op: 'comment', thread: 'c8', text: 'Act on legacy FYI?', ask: 'proposal', run: 1, noteFor: 'c7', noteEpoch: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 9, at: '2026-09-01T00:08:00.000Z', by: 'agent', op: 'comment', thread: 'c9', text: 'Act on series note?', ask: 'proposal', run: 1, noteFor: 'n1', noteEpoch: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
    { seq: 10, at: '2026-09-01T00:09:00.000Z', by: 'agent', op: 'comment', thread: 'c10', text: 'Dangling note ref?', ask: 'proposal', run: 1, noteFor: 'n999', noteEpoch: 1, authorityOwner: adminEmail, authorityEpoch: 1 },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  mkdirSync(join(root, 'series', 'dm_p1'), { recursive: true });
  writeFileSync(join(root, 'series', 'dm_p1', 'series.json'), JSON.stringify({ version: 1, owner: 'dismiss-carol@demo.test', epoch: 1, since }));
  const dmPriv = join(root, 'instances', 'dm_pi1');
  mkdirSync(join(dmPriv, 'working'), { recursive: true });
  writeFileSync(join(dmPriv, 'instance.json'), JSON.stringify({ label: 'P1', series: 'dm_p1' }));
  writeFileSync(join(dmPriv, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(dmPriv, 'log.jsonl'), [
    { seq: 1, at: '2026-09-01T00:00:00.000Z', by: 'dismiss-carol@demo.test', op: 'create', logins: [] },
    { seq: 2, at: '2026-09-01T00:01:00.000Z', by: 'agent', op: 'comment', thread: 'c2', text: 'Carol secret question?', ask: 'question', run: 1, authorityOwner: 'dismiss-carol@demo.test', authorityEpoch: 1 },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  const actInst = join(root, 'instances', 'act000000001');
  mkdirSync(actInst, { recursive: true });
  writeFileSync(join(actInst, 'instance.json'), JSON.stringify({ label: 'Ops', series: 'act_s1' }));
  writeFileSync(join(actInst, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
  writeFileSync(join(actInst, 'log.jsonl'), [
    { seq: 1, at: '2026-10-05T00:00:00.000Z', by: bob, op: 'create', logins: [] },
    { seq: 2, at: '2026-10-05T00:01:00.000Z', by: bob, op: 'signoff', thread: 'c2', on: 2, text: 'Approved', commit: 'abc123' },
    { seq: 3, at: '2026-10-05T00:02:00.000Z', by: bob, op: 'reject', thread: 'c3', on: 3, text: 'Needs rework' },
    { seq: 4, at: '2026-10-05T00:03:00.000Z', by: 'agent', op: 'withdraw', thread: 'c4', on: 4, text: 'Superseded', see: 5, run: 1 },
    { seq: 5, at: '2026-10-05T00:04:00.000Z', by: bob, op: 'react', on: 2, up: true },
    { seq: 6, at: '2026-10-05T00:05:00.000Z', by: bob, op: 'outcome', item: 'inv-1', ref: 'R1', text: 'Clean close', run: 1 },
    { seq: 7, at: '2026-10-05T00:06:00.000Z', by: 'agent', op: 'delivered', item: 'inv-1', to: 'cfo@demo.test', receipt: 'msg-9', run: 1 },
    { seq: 8, at: '2026-10-05T00:07:00.000Z', by: bob, op: 'interrupt', why: 'user_stop' },
    { seq: 9, at: '2026-10-05T00:08:00.000Z', by: bob, op: 'close' },
  ].map(e => JSON.stringify(e) + '\n').join(''));
  writeFileSync(join(root, '.rf/wakes.json'), JSON.stringify({ pending: {}, fired: {}, requests: {
    old: { series: 'fed001', label: '2026-10', from: 'larkfield/Feeder/2026-09', at: since, text: 'inputs are in' },
  } }));
  appendFileSync(join(taken, 'log.jsonl'), JSON.stringify({ seq: 10, at: new Date().toISOString(), by: 'server', op: 'authority', owner: CAROL, epoch: 1, workspace: '01d7a4e00001' }) + '\n');
  migrateFixtureMessages(root);
  // What the tests save themselves, such as logins, goes to the server's data root, whichever tests run.
  (await import('../src/system.ts')).initSystem(root);
  (await import('../src/store.ts')).openStore(root);
  process.env.RF_ADMINS = adminEmail;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(tmp, 'home'), RF_SCRATCH: join(tmp, 'scratch') };
  mkdirSync(env.HOME);
  const bin = join(tmp, 'bin'), bwrap = execFileSync('which', ['bwrap'], { encoding: 'utf8' }).trim();
  mkdirSync(bin);
  writeFileSync(join(bin, 'bwrap'), `#!/bin/sh
case "$*" in
  *race-hold-*) touch "${tmp}/holding-$$"; while [ ! -f "${tmp}/release-previews" ]; do sleep 0.05; done; cat >/dev/null; echo '{}'; exit;;
  *environ.csv*) env > "${tmp}/preview-environ";;
esac
exec "${bwrap}" "$@"
`, { mode: 0o755 });
  env.PATH = `${bin}:${env.PATH}`;
  delete env.OPENROUTER_API_KEY;
  delete env.RF_BROWSER_URL;
  const probe = createServer();
  await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise(ok => probe.close(ok));
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  Object.assign(env, entra.env(base), { RF_ADMINS: adminEmail, RF_MAX_UPLOAD_MB: '5', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '100' });
  proc = spawn(process.execPath, [join(app, 'src', 'server.ts'), root, String(port)], { env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok(null));
    proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
  });
  admin = sessionOf(await login(adminEmail))!;
  assert.ok(!(await json('/me')).can.includes('series-owner'), 'unknown capabilities are not exposed');
  assert.equal((await call('PUT', '/api/series/d83e3e5c41da/credentials', JSON.stringify({ logins: [], autonomous: true }))).status, 200);
  for (const id of readdirSync(standIns)) assert.equal((await call('POST', `/skills/${id}/versions`, JSON.stringify({ files: filesOf(join(standIns, id)) }))).status, 200);
});

after(async () => {
  if (process.platform === 'win32') proc.kill();
  else process.kill(-proc.pid!, 'SIGTERM');
  await once(proc, 'exit');
  entra.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

test('GET /api lists the series and its instances with statuses', async () => {
  const s = await shown(series);
  assert.deepEqual(s.instances.map((i: { label: string; status: string }) => [i.label, i.status]), [
    ['2026-08-23', 'closed'], ['2026-08-30', 'closed'], ['2026-08-30 copy', 'open'], ['2026-09-06', 'open'], ['scratch', 'closed'],
  ]);
});

test('a new instance of a series starts empty and runs at once; a new series can be made', async () => {
  assert.equal((await create(series, '2026-09-13')).status, 200);
  const { doc, log } = await json(await at(series, '2026-09-13'));
  assert.equal(doc.status, 'open');
  assert.deepEqual(doc.items, []);
  assert.deepEqual(log.slice(0, 2).map((e: { seq: number; at: string }) => ({ ...e, at: undefined })), [
    { seq: 1, at: undefined, by: adminEmail, op: 'create' },
    { seq: 2, at: undefined, by: 'server', op: 'wake', from: adminEmail, authority: { version: 1, owner: adminEmail, epoch: 1, workspace: '1b3031035ff6', logins: [], autonomous: true }, initiator: adminEmail },
  ]);
  await ran(await at(series, '2026-09-13'));

  const made = await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: (await named('larkfield')).id, name: monthly }));
  assert.equal(made.status, 200);
  assert.equal((await shown(monthly)).id, (await made.json()).id);
  assert.ok(existsSync(join(root, 'series', (await shown(monthly)).id)));
});

test('an upload lands read-only, becomes an item, and starts one run that ends with an error; a drop onto an item is only a hint', async () => {
  const bytes = 'a,b\n1,2\n', label = '2026-09-13';
  assert.equal((await create(monthly, label)).status, 200);
  await ran(await at(monthly, label));
  assert.equal((await call('POST', `${await at(monthly, label, 'upload')}?by=t&pane=in&name=x.csv`, bytes)).status, 200);
  const file = join(await dir(monthly, label), 'upload', 'x.csv');
  assert.equal(readFileSync(file, 'utf8'), bytes);
  assert.equal(statSync(file).mode & 0o222, 0);
  const first = await json(await at(monthly, label));
  assert.deepEqual(first.log.slice(-2).map((e: { op: string }) => e.op), ['upload', 'point']);
  assert.equal(first.log.at(-2).sha256, createHash('sha256').update(bytes).digest('hex'));
  const x = first.doc.items.find((i: { file: string; kind: string }) => i.file === 'upload/x.csv' && i.kind === 'input');
  assert.ok(x);
  assert.equal((await call('POST', `${await at(monthly, label, 'upload')}?by=t&pane=in&name=x.csv&onto=${x.id}`, 'a,b\n1,3\n')).status, 200);
  const second = await json(await at(monthly, label));
  assert.equal(second.log.at(-2).onto, x.id);
  assert.equal(second.doc.items.find((i: { id: string }) => i.id === x.id).file, 'upload/x.csv', 'the agent decides what a drop replaces');
  assert.ok(second.doc.items.some((i: { file: string }) => i.file === 'upload/x_2.csv'));

  assert.ok((await ran(await at(monthly, label), 2)).findLast(e => e.op === 'done')!.error, 'no model reachable, so the run carries an error');
  await new Promise(r => setTimeout(r, 1000));
  assert.equal((await json(await at(monthly, label))).log.filter((e: { op: string }) => e.op === 'run').length, 2, "the making's and the uploads': a run that never started is not retried");
});

test('an upload streams to disk as it arrives, and is refused if its instance closes meanwhile', async () => {
  const label = '2026-09-20';
  assert.equal((await create(monthly, label)).status, 200);
  await ran(await at(monthly, label));
  let release!: () => void, sent = false;
  const held = new Promise<void>(ok => { release = ok; });
  const body = new ReadableStream({ async pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(1 << 20)); } else { await held; c.close(); } } });
  const upload = fetch(`${base}${await at(monthly, label, 'upload')}?pane=in&name=big.bin`, { method: 'POST', body, duplex: 'half', headers: { cookie: admin } } as RequestInit);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readdirSync(join(root, '.tmp')).length, 1, 'the body is being written before it has all arrived');
  assert.equal((await call('POST', await at(monthly, label, 'close'))).status, 200);
  release();
  assert.equal((await upload).status, 409);
  assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  assert.ok(!existsSync(join(await dir(monthly, label), 'upload', 'big.bin')));
});

test('uploads and comment attachments are refused if their person loses workspace access while the body streams', async t => {
  const b = sessionOf(await login(bob))!;
  const ws = (await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Streaming' }))).json()).id;
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
  const sid = (await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Files' }), b)).json()).id;
  for (const action of ['upload', 'attach']) await t.test(action, async () => {
    assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
    const curS = (await json('/api')).find((w: { id: string }) => w.id === ws).series.find((s: { id: string }) => s.id === sid);
    if (curS.owner !== bob) assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: bob }))).status, 200);
    const id = (await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: action, quiet: true }), b)).json()).id;
    assert.equal((await call('POST', `/api/instances/${id}/${action}?name=blocked.bin&quiet`, 'nope')).status, 403, `non-owner ${action} refused before streaming`);
    for (const [mode, expectedStatus] of [['remove-visibility', 404], ['transfer-still-visible', 403]] as const) {
      assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
      if ((await json(`/api/instances/${id}`)).owner.by !== bob)
        assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: bob }))).status, 200);
      let release!: () => void, sent = false;
      const held = new Promise<void>(ok => { release = ok; });
      const body = new ReadableStream({ async pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(1 << 20)); } else { await held; c.close(); } } });
      const request = fetch(`${base}/api/instances/${id}/${action}?name=${action}-${mode}.bin&quiet`, { method: 'POST', body, duplex: 'half', headers: { cookie: b } } as RequestInit);
      try {
        for (let n = 0; !readdirSync(join(root, '.tmp')).some(f => statSync(join(root, '.tmp', f)).size === 1 << 20) && n < 200; n++) await new Promise(r => setTimeout(r, 25));
        assert.equal(readdirSync(join(root, '.tmp')).length, 1);
        if (mode === 'remove-visibility') {
          assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [], force: true }))).status, 200);
        } else {
          assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: adminEmail }))).status, 200);
        }
      } finally { release(); }
      assert.equal((await request).status, expectedStatus, `${action} (${mode})`);
      assert.deepEqual(readdirSync(join(root, '.tmp')), []);
      assert.deepEqual(readdirSync(join(instDir(id), 'upload')), []);
      assert.equal((await json(`/api/instances/${id}`)).log.some((e: { op: string }) => e.op === 'upload' || e.op === 'attach'), false);
    }
    // Drain the instance's Git queue via a legitimate close and confirm zero refused files/commits ever entered Git history.
    if ((await json(`/api/instances/${id}`)).owner.by !== bob)
      assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: bob }))).status, 200);
    assert.equal((await call('POST', `/api/instances/${id}/close`, JSON.stringify({ quiet: true }), b)).status, 200);
    const commits = spawnSync('git', ['rev-list', '--count', 'refs/heads/main'], { cwd: instDir(id), encoding: 'utf8' });
    assert.equal(commits.stdout.trim(), '1', `${action}: only the final close commit exists in Git history`);
    const tracked = spawnSync('git', ['ls-tree', '-r', '--name-only', 'refs/heads/main'], { cwd: instDir(id), encoding: 'utf8' }).stdout;
    assert.doesNotMatch(tracked, /transfer-still-visible|epoch-roundtrip|remove-visibility/, `${action}: refused bodies never entered Git tree`);
  });
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: adminEmail }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [], force: true }))).status, 200);
});

test('a JSON body holds 10 MB at most, and an upload, attachment or note file RF_MAX_UPLOAD_MB, each refused with 413 as it comes, before it ends', async () => {
  const held = (size: number) => {
    let sent = false;
    return new ReadableStream({ async pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(size).fill(0x20)); } else await new Promise(() => {}); } });
  };
  const send = async (path: string, size: number) => {
    const r = await fetch(base + path, { method: 'POST', body: held(size), duplex: 'half', headers: { cookie: admin } } as RequestInit);
    return [r.status, await r.text()];
  };
  assert.deepEqual(await send('/api/workspaces', 10 * 2 ** 20 + 1), [413, 'a request body holds 10 MB at most']);
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Capped' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Files' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'big', quiet: true }))).json();
  for (const path of [`/api/instances/${id}/upload?name=big.bin&quiet`, `/api/instances/${id}/attach?name=big.bin`, `/api/series/${sid}/attach?name=big.bin`])
    assert.deepEqual(await send(path, 5 * 2 ** 20 + 1), [413, 'an upload holds 5 MB at most'], path);
  assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  assert.deepEqual(readdirSync(join(instDir(id), 'upload')), []);
  assert.equal((await call('POST', `/api/instances/${id}/upload?name=fits.bin&quiet`, new Uint8Array(5 * 2 ** 20))).status, 200);
});

test("a copy an earlier version made keeps its conversation but counts only runs and cost since its latest duplicate entry", async () => {
  const source = await at(series, '2026-08-30');
  const before = (await json('/api/runs')).filter((r: { path: string }) => !r.path.endsWith('/2026-08-30 copy'));
  assert.ok((await json(`${source}/summary`)).cost > 0);
  const path = await at(series, '2026-08-30 copy'), sum = await json(`${path}/summary`);
  assert.ok(readFileSync(join(instDir(sum.id), 'log.jsonl'), 'utf8').startsWith(readFileSync(join(instDir(source.split('/').pop()!), 'log.jsonl'), 'utf8')));
  assert.deepEqual([sum.cost, await json('/api/runs')], [0, before]);
  const listed = (await shown(series)).instances.find((i: { id: string }) => i.id === sum.id);
  assert.equal(listed.cost, 0);
  const inherited = (await json(path)).log.filter((e: { op: string }) => e.op === 'done').length;
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'Run the copy.' }))).status, 200);
  const log = await ran(path, inherited + 1), run = log.findLast(e => e.op === 'run')!, done = log.findLast(e => e.op === 'done')!;
  const own = (await json('/api/runs')).filter((r: { path: string }) => r.path.endsWith('/2026-08-30 copy'));
  assert.deepEqual(own.map((r: { run: number; cost: number }) => [r.run, r.cost]), [[run.run, done.cost]]);
  assert.equal((await json(`${path}/summary`)).cost, done.cost);
});

test('a run that never logged its end, and is not going, counts as cut, not running, and lasted until its last entry', async () => {
  const rows = (await json('/api/runs')).filter((r: { path: string }) => r.path === 'Old takeover/Rec/2026-09');
  assert.deepEqual(rows.map((r: { run: number; outcome: string; seconds: number; error: string | null }) => [r.run, r.outcome, r.seconds, r.error]), [
    [1, 'cut', 600, null], [2, 'done', 300, null],
  ]);
});

test("an instance says which of its files are new since the series' latest closed instance before it, changed or the same, by content", async () => {
  const path = await at(series, '2026-08-30 copy');
  assert.deepEqual((await json(path)).previous, { label: '2026-08-30', changed: { 'ar-aging': 'same', inventory: 'same', 'borrowing-base': 'same' } });
  writeFileSync(join(await dir(series, '2026-08-30 copy'), 'working', 'Borrowing base 08.30.2026.csv'), 'revised\n');
  assert.equal((await json(path)).previous.changed['borrowing-base'], 'changed');
  assert.equal((await json(await at(series, '2026-08-23'))).previous, null);
  // One over 2 GiB, which no Buffer holds, is summed as it streams.
  const big = join(await dir(series, '2026-08-30 copy'), 'working', 'Borrowing base 08.30.2026.csv');
  truncateSync(big, 2 ** 31 + 1);
  const r = await call('GET', path);
  assert.equal(r.status, 200);
  assert.match((await r.json()).sums['borrowing-base'], /^[0-9a-f]{64}$/);
  writeFileSync(big, 'revised\n');
});

test('rename relabels an open instance in its instance.json and logs it; closed instances return 409; an existing label is refused, a former one free', async () => {
  const rename = async (label: string, to: string) => call('POST', `${await at(series, label, 'rename')}?as=${encodeURIComponent(to)}`);
  const id = await iid(series, '2026-08-30 copy');
  assert.equal((await rename('2026-08-30 copy', '2026-08-30 rework')).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(instDir(id), 'instance.json'), 'utf8')), { id, label: '2026-08-30 rework', series: (await shown(series)).id });
  assert.deepEqual((await json(await at(series, '2026-08-30 rework'))).log.at(-1).from, '2026-08-30 copy');
  assert.equal((await rename('2026-08-30 rework', '2026-09-06')).status, 409);
  assert.equal((await rename('scratch', 'scratch 2')).status, 409, 'closed (including legacy abandoned) instances cannot be renamed');
  assert.equal((await rename('2026-08-30 rework', '2026-08-30 copy')).status, 200, 'former label is free');
  assert.equal((await rename('2026-08-30 copy', '2026-08-30 rework')).status, 200);
});

test("only the series owner closes; abandon is removed (404); old takeover and assignment APIs cannot change authority", async () => {
  const id = await iid(series, '2026-09-06'), offer = 'web:portal', b = sessionOf(await login(bob))!;
  const owner = async () => (await json(`/api/instances/${id}`)).owner;
  const ws = `/api/workspaces/${(await named('larkfield')).id}`;
  assert.equal((await call('PUT', ws, JSON.stringify({ members: [bob] }))).status, 200);
  assert.deepEqual([(await owner()).by, (await owner()).logins], [adminEmail, []], 'canonical ownership does not come from the historical creator alex');
  assert.equal((await call('POST', `/api/instances/${id}/close`, undefined, b)).status, 403);
  assert.equal((await call('POST', `/api/instances/${id}/abandon`, undefined, b)).status, 404);
  const before = await owner();
  for (const action of ['takeover', 'assign', 'logins'])
    assert.equal((await call('POST', `/api/instances/${id}/${action}`, JSON.stringify({ logins: [offer] }))).status, 410);
  assert.equal((await call('GET', `/api/instances/${id}/assignees`)).status, 410);
  assert.deepEqual(await owner(), before, 'obsolete instance calls never transfer the whole series');
  const { saveLogin } = await import('../src/logins.ts');
  saveLogin(adminEmail, { id: 'web:portal', kind: 'website', name: 'Portal', since: new Date().toISOString(), offers: [{ id: offer, name: 'Portal' }] }, 'state');
  assert.deepEqual((await json('/logins')).map((l: { id: string }) => l.id), ['web:portal']);
  await grantFixtureWebsite('portal', (await named('larkfield')).id);
  const credentials = `${await at(series)}/credentials`;
  assert.equal((await call('PUT', credentials, JSON.stringify({ logins: [offer], autonomous: true }))).status, 200);
  assert.deepEqual([(await owner()).logins, (await owner()).ticked, (await owner()).epoch], [[offer], ['Portal'], before.epoch], 'adding a selected offer does not revive or widen existing snapshots');
  assert.equal((await call('PUT', credentials, JSON.stringify({ logins: [], autonomous: true }))).status, 200);
  assert.ok((await owner()).epoch > before.epoch, 'removing a selected offer retires the old epoch');
  assert.equal((await call('DELETE', '/logins/web%3Aportal')).status, 200);
  assert.deepEqual(await json('/logins'), [], 'signing out deletes the record');
  assert.equal((await call('PATCH', '/websites/portal', JSON.stringify({ status: 'archived' }))).status, 200);
  assert.equal((await call('PUT', ws, JSON.stringify({ members: [] }))).status, 200);
});

test("after a series transfer unread instructions become notes, while the incoming owner explicitly selects consent", async () => {
  const b = sessionOf(await login(bob))!, ws = (await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Takeovers' }))).json()).id;
  const sid = (await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Bank' }))).json()).id;
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
  const id = (await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'TO', quiet: true }))).json()).id;
  for (const [text, cookie] of [['Use the HSBC statement this time.', admin], ['And cut off at the 25th.', admin]])
    assert.equal((await postMessage({ instance: id, text, quiet: true }, cookie)).status, 200);
  assert.equal((await postMessage({ instance: id, text: 'The rate moved.', quiet: true }, b)).status, 403);
  assert.equal((await postMessage({ series: sid, text: 'The rate moved.' }, b)).status, 200);
  const before = await json(`/api/instances/${id}`);
  assert.deepEqual([before.waiting, before.starts], [[], true], 'advice does not block or start a run');
  assert.deepEqual(before.noteNotices, [], 'series notes emit no Waiting on you notices');
  assert.deepEqual((await json(`/api/series/${sid}/notes`)).map((n: any) => [n.by, n.text]), [[bob, 'The rate moved.']]);
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: bob }))).status, 200);
  const { log: after, waiting, standing, starts, owner } = await json(`/api/instances/${id}`, b);
  assert.deepEqual([waiting.map((w: { who: string; seq: number }) => [w.who, w.seq]), after.filter((e: { op: string; by: string }) => e.op === 'comment' && e.by !== 'agent').map((e: { seq: number; note?: boolean }) => [standing[e.seq], !!e.note])],
    [[], [['note', true], ['note', true]]], 'unread instructions from before transfer become non-executing read-only context');
  assert.equal(starts, false, 'a transfer grants no consent, even for an empty ceiling');
  assert.ok(owner.epoch > before.owner.epoch);
  assert.equal((await call('PUT', `/api/series/${sid}/credentials`, JSON.stringify({ logins: [], autonomous: false }), b)).status, 200);
  assert.equal((await json(`/api/instances/${id}`, b)).starts, true);
  assert.equal((await call('POST', `/api/instances/${id}/close`, undefined, b)).status, 200);
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: adminEmail }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [] }))).status, 200);
});

test("a legacy takeover keeps read history and named questions, but retires the earlier proposal", async () => {
  const c = sessionOf(await login(CAROL))!, e = sessionOf(await login(ERIN))!, path = '/api/instances/01d7a4e00003';
  assert.equal((await call('PUT', '/api/series/01d7a4e00002/credentials', JSON.stringify({ logins: [], autonomous: false }), c)).status, 200);
  const { waiting, standing, log, decidableProposals, noteStates, noteNotices } = await json(path, c);
  assert.deepEqual(waiting, [{ who: CAROL, seq: 5 }], 'unstamped legacy collaborator question falls back to owner in Waiting so it never vanishes');
  assert.deepEqual(decidableProposals, []);
  assert.equal(log[4].text, 'Which account?', 'the unstamped legacy question stays visible in conversation history');
  assert.equal(log[5].text, 'Send the pack?', 'the retired proposal stays in the conversation');
  assert.equal((await call('POST', `${path}/signoff`, JSON.stringify({ thread: 'c6' }), c)).status, 409);
  assert.deepEqual(noteStates, { c8: { op: 'open' } }, 'already-read history does not become a note');
  assert.deepEqual(noteNotices.map(n => [n.id, n.by, n.kind]), [['c8', bob, 'open']], 'opening does not settle the migrated note');
  assert.deepEqual([standing, log.filter((e: { op: string; by: string }) => e.op === 'comment' && e.by !== 'agent').map((e: { note?: boolean }) => !!e.note)], [{ 8: 'note' }, [false, false, true]]);
  const asks = (await workspaces(c)).find((w: { id: string }) => w.id === '01d7a4e00001').series[0].instances.find((i: { id: string }) => i.id === '01d7a4e00003').asks;
  assert.deepEqual(asks.map(({ who, kind, seq, excerpt }: any) => ({ who, kind, seq, excerpt })), [{ who: CAROL, kind: 'question', seq: 5, excerpt: 'Which account?' }], 'unstamped legacy question waits on owner rather than collaborator');
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ thread: 'c5', text: 'The HSBC one.' }), e)).status, 403, 'unstamped legacy question has no collaborator write path; owner reissues');
  assert.equal((await call('POST', `${path}/close`, undefined, c)).status, 200);
});

test("owners and managers explicitly transfer a whole series; collaborators cannot transfer it or start its requests", async () => {
  const carol = 'erin@demo.test', b = sessionOf(await login(bob))!, c = sessionOf(await login(carol))!, ws = (await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Assigns' }))).json()).id;
  const sid = (await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Rec' }))).json()).id;
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob, carol] }))).status, 200);
  assert.equal((await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'A' }), b)).status, 403, 'non-owner cannot create a new instance');
  const id = (await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'A', quiet: true }))).json()).id, path = `/api/instances/${id}`;
  const transfer = (body: object, cookie: string) => call('PUT', `/api/series/${sid}/owner`, JSON.stringify(body), cookie);
  assert.deepEqual((await json(`/api/series/${sid}/owners`, b)).sort(), [adminEmail, bob, carol]);
  assert.equal((await transfer({ owner: adminEmail }, c)).status, 403, 'membership is not transfer authority');
  assert.equal((await transfer({ owner: 'stranger@demo.test' }, admin)).status, 400);
  assert.equal((await transfer({ owner: carol, logins: ['web:portal'] }, admin)).status, 400, 'a manager cannot consent for a recipient');
  assert.equal((await transfer({ owner: bob }, admin)).status, 200);
  assert.equal((await transfer({ owner: carol }, b)).status, 200, 'the current owner can hand on the whole series');
  const owner = async () => (await json(path, b)).owner;
  assert.deepEqual([(await owner()).by, (await owner()).logins], [carol, []]);
  assert.equal((await call('PUT', `/api/series/${sid}/credentials`, JSON.stringify({ logins: [], autonomous: false }), b)).status, 403);
  assert.equal((await call('PUT', `/api/series/${sid}/credentials`, JSON.stringify({ logins: [], autonomous: false }), c)).status, 200);
  assert.equal((await json(path, c)).log[0].by, adminEmail, 'instance creation retains the real creator');
  assert.ok(!(await json(path, c)).log.some((e: { op: string }) => e.op === 'run'), 'quiet creation and transfers start no run');
  assert.ok(!('assigned' in await json('/api/status')), 'there is no independent instance assignment notification');
  await fireFixtureRequests(root, { handed: { target: id, from: bob, text: 'the statement is due' } });
  assert.deepEqual((await workspaces(c)).find((x: { id: string }) => x.id === ws).series[0].requests.map((r: { who: string; target: string }) => [r.who, r.target]), [[carol, id]]);
  for (const cookie of [b, admin])
    assert.equal((await call('POST', '/api/requests/handed', '{}', cookie)).status, 403, 'even an admin cannot start as another owner');
  assert.deepEqual(await call('POST', '/api/requests/handed', '{}', c).then(r => r.json()), { id });
  const log = await ran(path);
  assert.deepEqual(log.filter(e => e.op === 'wake').map(e => [e.from, e.text, e.note]), [[bob, 'the statement is due', true], [carol, undefined, undefined]]);
  const run = log.find(e => e.op === 'run')!;
  assert.deepEqual([run.runner, run.initiator, run.authority.owner, run.authority.epoch], [carol, carol, carol, (await owner()).epoch]);
  await quiet();
  assert.equal((await call('POST', `${path}/close`, undefined, c)).status, 200);
  assert.equal((await transfer({ owner: adminEmail }, admin)).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [] }))).status, 200);
});

test('close ends an open instance; a closed one takes no actions; abandon is 404', async () => {
  assert.equal((await call('POST', await at(series, '2026-09-06', 'close'))).status, 200);
  const closed = await json(await at(series, '2026-09-06'));
  assert.equal(closed.doc.status, 'closed');
  assert.equal(closed.log.at(-1).op, 'close');
  for (const action of ['upload', 'comment', 'close'])
    assert.equal((await call('POST', `${await at(series, '2026-09-06', action)}?name=y.csv`, action === 'upload' ? 'x' : '{}')).status, 409, action);
  assert.equal((await call('POST', await at(series, '2026-09-13', 'abandon'))).status, 404);
});

test('a closed instance takes free-text outcomes, later entries, each its own commit, optionally linking a sibling instance', async () => {
  const fix = async (label: string, body: object) => call('POST', await at(series, label, 'outcome'), JSON.stringify(body)), see = await iid(series, '2026-09-13');
  const r = await fix('2026-09-06', { text: ' The rate was a day stale. ', see });
  assert.match(await r.text(), /^recorded outcome on 2026-09-06, seq \d+$/);
  const { log } = await json(await at(series, '2026-09-06')), e = log.at(-1);
  assert.deepEqual([e.by, e.op, e.text, e.see], [adminEmail, 'outcome', 'The rate was a day stale.', { inst: see, label: '2026-09-13' }]);
  assert.equal('kind' in e, false);
  const backLog = (await json(await at(series, '2026-09-13'))).log, back = backLog.at(-1), head = async () => execFileSync('git', ['log', '-1', '--format=%an %s'], { cwd: await dir(series, '2026-09-06'), encoding: 'utf8' });
  assert.deepEqual([back.op, back.inst, back.outcomeSeq, back.seq], ['corrected', await iid(series, '2026-09-06'), e.seq, backLog.length], 'the instance it names points back with monotonic seq');
  for (let i = 0; i < 50 && !(await head()).includes('Outcome'); i++) await new Promise(ok => setTimeout(ok, 100));
  assert.equal(await head(), 'Demo Admin Outcome: 2026-09-06: The rate was a day stale., see 2026-09-13\n');
  const row = (await shown(series)).instances.find((i: { label: string }) => i.label === '2026-09-06');
  assert.deepEqual([row.outcomes, row.recentOutcomes], [1, 0], 'the series list counts outcomes; owner-authored outcomes do not ping recentOutcomes');
  for (const [body, why] of [[{ text: '   ' }, /an outcome is \{"text"/], [{ text: 'x', item: 'nope' }, /no item nope; 2026-09-06's items: /], [{ text: 'x', see, thread: 'c99' }, /no thread c99 in 2026-09-13/]] as [object, RegExp][])
    assert.match(await (await fix('2026-09-06', body)).text(), why);
  assert.equal((await fix('2026-09-13', { text: 'x' })).status, 409, 'only a closed instance');
  assert.equal((await call('POST', await at(series, '2026-09-06', 'correct'), JSON.stringify({ kind: 'wrong', text: 'old' }))).status, 404);
  assert.equal((await call('POST', await at(series, '2026-09-13', 'close'))).status, 200);
});

test("series settings write series.json; a rename edits .rf/tree.json", async () => {
  const put = async (name: string, body: object) => call('PUT', await at(name), JSON.stringify(body));
  const id = (await shown(series)).id;
  const settings = () => JSON.parse(readFileSync(join(root, 'series', id, 'series.json'), 'utf8'));
  const before = settings();
  for (const share of [true, false]) assert.equal((await put(series, { share })).status, 410);
  assert.deepEqual(settings(), before, 'old sharing cannot change canonical authority');
  assert.deepEqual([before.version, before.owner, before.consent.logins, before.consent.autonomous], [1, adminEmail, [], true]);

  assert.equal((await put(series, { name: renamed })).status, 200);
  assert.equal(readFixtureTree(root).series[id].name, renamed);
  assert.equal((await shown(renamed)).id, id);

  assert.equal((await put(renamed, { name: monthly })).status, 409);
  // A name is a folder's in every run's view, which holds 255 bytes, about 85 Chinese characters.
  const long = await put(renamed, { name: '供应商对账单'.repeat(15) });
  assert.deepEqual([long.status, await long.text()], [400, 'a name is 200 bytes at most, about 66 Chinese characters, not 270']);
  assert.equal((await put(renamed, { name: series })).status, 200);
});

test('a workspace can be made; a workspace or a series is archived and restored, taking nothing meanwhile but being restored, and a renamed series stays archived', async () => {
  const acme = () => named('Acme');
  const { id } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Acme' }))).json();
  const { series: made, ...rest } = await acme();
  assert.deepEqual(rest, { id, name: 'Acme', archived: false, owners: [adminEmail], members: [], viewers: [], manage: true, work: true, agents: '', mine: true, proposal: null, moved: [], reads: [], readers: [], grants: [] });
  assert.deepEqual(made, [], 'a workspace starts empty');
  assert.equal((await call('POST', '/api/workspaces', JSON.stringify({ name: 'Acme' }))).status, 409);
  assert.equal((await call('PUT', `/api/workspaces/${id}`, JSON.stringify({ archived: true }))).status, 200);
  assert.equal((await acme()).archived, true);
  // Archived, nothing in it changes: every act in it is refused but restoring it, and it is read as it is.
  const refused = async (method: string, path: string, body = '{}') => { const r = await call(method, path, body); return [r.status, await r.text()]; };
  const shut = (name: string) => [409, `${name} is archived: nothing in it changes until it's restored`];
  assert.deepEqual(await refused('POST', '/api/series', JSON.stringify({ workspace: id, name: 'Payroll' })), shut('Acme'));
  assert.deepEqual(await refused('PUT', `/api/workspaces/${id}`, JSON.stringify({ name: 'Acme 2', members: [bob] })), shut('Acme'));
  assert.deepEqual(await refused('POST', '/api/series', JSON.stringify({ workspace: id, name: 'Payroll', archived: false })), shut('Acme'), 'restoring is archived: false alone');
  assert.deepEqual(await refused('PUT', `/api/workspaces/${id}`, JSON.stringify({ name: 'Acme 2', archived: false })), shut('Acme'));
  assert.equal((await call('PUT', `/api/workspaces/${id}`, JSON.stringify({ archived: false }))).status, 200);
  assert.equal((await acme()).archived, false);

  const put = async (name: string, to: string, archived: boolean) => call('PUT', await at(name), JSON.stringify({ name: to, archived }));
  assert.equal((await put(series, renamed, true)).status, 200);
  assert.equal((await shown(renamed)).archived, true);
  assert.deepEqual(await refused('POST', await at(renamed, '2026-09-06', 'comment'), '{"text":"x"}'), shut(renamed));
  assert.deepEqual(await refused('POST', `${await at(renamed, '2026-09-06', 'upload')}?name=a.txt`, 'a'), shut(renamed));
  assert.deepEqual(await refused('POST', `${await at(renamed, '2026-09-06', 'rename')}?as=x`), shut(renamed));
  assert.deepEqual(await refused('POST', await at(renamed), '{"label":"2026-09-13"}'), shut(renamed));
  assert.deepEqual(await refused('PUT', await at(renamed), '{"name":"x"}'), shut(renamed));
  for (const [method, path, body] of [['POST', await at(renamed), '{"label":"2026-09-13","archived":false}'], ['PUT', await at(renamed), '{"name":"x","archived":false}'], ['POST', `${await at(renamed, '2026-09-06', 'comment')}`, '{"text":"x","archived":false}']])
    assert.deepEqual(await refused(method, path, body), shut(renamed), `${method} ${body}`);
  assert.equal((await call('GET', await at(renamed, '2026-09-06'))).status, 200);
  assert.equal((await call('PUT', await at(renamed), JSON.stringify({ archived: false }))).status, 200);
  assert.equal((await put(renamed, series, false)).status, 200);
  assert.equal((await shown(series)).archived, false);
});

test("files: an instance's own download as attachments, as rf pull fetches them; paths out of it are refused", async () => {
  const id = await iid(series, '2026-08-30'), file = (rel: string) => `/files/${id}/${encodeURIComponent(rel)}`;
  const name = 'Larkfield AR aging 083026.csv';
  const r = await call('GET', file(`upload/${name}`));
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition')!, /^attachment/);
  assert.ok((Buffer.from(await r.arrayBuffer())).equals(readFileSync(join(instDir(id), 'upload', name))));
  assert.equal((await call('GET', file('log.jsonl'))).status, 200);
  for (const rel of ['upload/../../screen.json', '../x/log.jsonl', './log.jsonl'])
    assert.equal((await call('GET', file(rel))).status, 400, rel);
});

test("rf pull's listing leaves out a folder whose name isn't UTF-8, as unzipping an old archive leaves, and lists the rest", async () => {
  const d = await dir(series, '2026-08-30'), gbk = Buffer.concat([Buffer.from(join(d, 'working') + '/'), Buffer.from([0xb7, 0xa2, 0xc6, 0xb1])]);
  mkdirSync(gbk);
  writeFileSync(Buffer.concat([gbk, Buffer.from('/invoice.csv')]), 'x');
  try {
    const r = await call('GET', `/api/files?path=${encodeURIComponent(`larkfield/${series}/2026-08-30`)}`);
    assert.equal(r.status, 200);
    const paths = (await r.json()).map((f: { path: string }) => f.path);
    assert.ok(paths.includes(`larkfield/${series}/2026-08-30/upload/Larkfield AR aging 083026.csv`) && !paths.some((p: string) => p.includes('invoice.csv')));
  } finally {
    rmSync(gbk, { recursive: true });
  }
});

test("a run's links, FIFOs and folders in working/ and session/ are never followed or read", async () => {
  const id = await iid(series, '2026-08-30'), d = instDir(id), file = (rel: string) => `/files/${id}/${encodeURIComponent(rel)}`;
  writeFileSync(join(d, 'working', 'real.txt'), 'mine');
  symlinkSync('/proc/self/environ', join(d, 'working', 'env.txt'));
  symlinkSync('real.txt', join(d, 'working', 'inside.txt'));
  symlinkSync('../..', join(d, 'working', 'up'));
  symlinkSync('../..', join(d, 'working', 'up2'));
  execFileSync('mkfifo', [join(d, 'working', 'pipe.txt'), join(d, 'session', 'zz.jsonl')]);
  // What git takes for a .git, which a pull would make one on a disk that ignores case, or on Windows.
  for (const f of ['.GIT/config', 'deep/.Git/config', 'deep/git~1/config', '.git. /config', 'deep/.gIt']) {
    mkdirSync(dirname(join(d, 'working', f)), { recursive: true });
    writeFileSync(join(d, 'working', f), '[core]\n\tfsmonitor = "touch /tmp/pwned"\n');
  }
  const latin1 = Buffer.concat([Buffer.from(join(d, 'working', 'r')), Buffer.from([0xe9]), Buffer.from('sum\u00e9.txt')]);
  writeFileSync(latin1, 'not UTF-8');
  for (const rel of ['working/env.txt', 'working/inside.txt', 'working/pipe.txt', `working/up/instances/${id}/working/real.txt`])
    assert.equal((await call('GET', file(rel))).status, 404, rel);
  assert.equal(await (await call('GET', file('working/real.txt'))).text(), 'mine');
  const listed = (await json(`/api/files?path=${encodeURIComponent(`larkfield/${series}/2026-08-30/working`)}`)).map((f: { path: string }) => f.path);
  assert.deepEqual(listed.filter((p: string) => /\/working\/(env|inside|pipe|up|real)/.test(p)), [`larkfield/${series}/2026-08-30/working/real.txt`], 'only regular files, and never into a link');
  assert.deepEqual(listed.filter((p: string) => /git/i.test(p)), [], 'nor what git takes for a .git');
  assert.equal((await call('GET', await at(series, '2026-08-30', 'trace'))).status, 200, 'a FIFO among the session files is skipped');
  writeFileSync(join(d, 'session', 'zy.jsonl'), '{"type":"message","message":{"role":"user","content":"cut"}}\n{"type":"message","mess\n');
  assert.equal((await json(await at(series, '2026-08-30', 'trace'))).filter((l: { text: string }) => l.text === 'cut').length, 1, 'a line a restart cut half written is skipped');
  for (const f of ['real.txt', 'env.txt', 'inside.txt', 'up', 'up2', 'pipe.txt', '.GIT', 'deep', '.git. ']) rmSync(join(d, 'working', f), { recursive: true });
  rmSync(latin1);
  rmSync(join(d, 'session', 'zz.jsonl'));
  rmSync(join(d, 'session', 'zy.jsonl'));
});

test('a cross-site POST is refused, so another web page cannot talk to the agent', async () => {
  const r = await fetch(base + await at(series, '2026-09-06', 'comment'), { method: 'POST', body: '{"text":"x"}', headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(r.status, 403);
});

test('without a session the site shows Login with Microsoft, which goes to Microsoft', async () => {
  assert.equal((await fetch(base + '/api')).status, 401);
  assert.match(await (await fetch(base + '/')).text(), /href="\/auth\/login[^"]*">[\s\S]*Login with Microsoft/);
  assert.equal((await fetch(base + '/agent/delivered', { method: 'POST' })).status, 401, "the agent API is only on the sandboxes' socket");
  assert.match((await fetch(base + '/auth/login', { redirect: 'manual' })).headers.get('location')!, /^http:\/\/127\.0\.0\.1:\d+\/authorize\?/);
  assert.equal((await fetch(base + '/api', { headers: { cookie: admin.replace(/.$/, c => (c === 'A' ? 'B' : 'A')) } })).status, 401, 'a tampered cookie is refused');
  const me = await json('/me');
  assert.deepEqual([me.email, me.role], [adminEmail, 'admin']);
  assert.match(me.version, /^(v\d+\.\d+\.\d+|[0-9a-f]{7,}$)/, 'the release the checkout is at, as git describes it, or its commit where it has no tags, as CI\'s; the page shows it at the sidebar\'s foot');
  for (const next of ['/#/abc', '//evil.com', '/\\evil.com', '/\t/evil.com', 'https://evil.com'])
    assert.equal((await entra.signIn(base, adminEmail, `/auth/login?next=${encodeURIComponent(next)}`)).headers.get('location'), next === '/#/abc' ? next : '/', `a sign-in goes on only to this site: ${JSON.stringify(next)}`);
  assert.match((await fetch(base + '/auth/login', { redirect: 'manual', headers: { cookie: admin } })).headers.get('location')!, /\/authorize\?.*scope=openid\+profile\+email\+offline_access&/, 'signed in already, it signs in again, as Sign in again asks, keeping the sign-in');
  await login(adminEmail);
});

test('a websocket upgrade with a non-ASCII session signature is refused without stopping the server', async () => {
  const url = new URL(base), email = Buffer.from(adminEmail).toString('base64url');
  const socket = connect(Number(url.port), url.hostname);
  await once(socket, 'connect');
  socket.write(Buffer.from(`GET /signins/x/view/watch HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: ${url.origin}\r\nCookie: rf_session=${email}.9999999999999.${'a'.repeat(42)}é\r\n\r\n`, 'latin1'));
  const answer = Buffer.concat(await Array.fromAsync(socket)).toString();
  assert.match(answer, /^HTTP\/1\.1 404 Not Found/);
  assert.equal((await call('GET', '/me')).status, 200);
});

test('an id that every object has a property by, such as __proto__, names nothing, for admins too', async () => {
  for (const [method, path, body] of [['PUT', '/api/workspaces/__proto__', { name: 'Polluted' }], ['POST', '/api/series', { workspace: '__proto__', name: 'Polluted' }], ['POST', '/api/requests/__proto__', {}], ['PUT', '/api/workspaces/constructor', { name: 'Polluted' }]] as const)
    assert.equal((await call(method, path, JSON.stringify(body))).status, 404, `${method} ${path}`);
});

test("each person sees the workspaces they're in, by email or Entra group; owners and admins manage who is in", async () => {
  const b = sessionOf(await login(bob))!;
  const people = async (ws: string, body: object, cookie = admin) => call('PUT', `/api/workspaces/${(await named(ws)).id}`, JSON.stringify(body), cookie);
  const make = (name: string, cookie = admin) => call('POST', '/api/workspaces', JSON.stringify({ name }), cookie);
  assert.equal((await json('/me', b)).role, 'user');
  assert.deepEqual(await workspaces(b), []);
  const grant = (cap: string, people: unknown, cookie = admin) => call('PUT', '/capabilities', JSON.stringify({ cap, people }), cookie);
  assert.deepEqual([(await json('/me', b)).can, (await json('/me')).can], [[], ['publish', 'create', 'keepalive']]);
  const refused = await make('BobCo', b);
  assert.deepEqual([refused.status, await refused.text()], [403, 'making a workspace is for admins and those they grant create: ask an admin']);
  assert.equal((await grant('create', [bob], b)).status, 403, 'admins grant capabilities');
  assert.equal((await grant('create', ['Treasury'])).status, 400);
  assert.equal((await grant('delete', [bob])).status, 400);
  assert.deepEqual(await (await grant('create', ['Bob@demo.test'])).json(), { publish: [], create: [bob], keepalive: [], 'wake-check': [], 'browser-guard': [], 'period-close': [], 'defer-close-compaction': [], 'repeat-approval': [] });
  assert.equal((await make('BobCo', b)).status, 200, 'and those granted create');
  assert.deepEqual((await workspaces(b)).map((w: { name: string; owners: string[] }) => [w.name, w.owners]), [['BobCo', [bob]]]);
  for (const path of [await at(series, '2026-08-30'), `/files/${await iid(series, '2026-08-30')}/upload/x`])
    assert.equal((await call('GET', path, undefined, b)).status, 404, path);
  assert.equal((await create(series, '2026-12-31', b)).status, 404);
  assert.equal((await call('PUT', await at(series), JSON.stringify({ name: 'x' }), b)).status, 404);
  assert.equal((await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: (await named('larkfield')).id, name: 'x' }), b)).status, 404);
  assert.equal((await make('larkfield', b)).status, 409, 'a name in use elsewhere is taken');
  assert.equal((await call('GET', '/users', undefined, b)).status, 403);
  assert.ok(await named('BobCo'), 'an admin sees every workspace');

  assert.equal((await people('larkfield', { owners: [adminEmail], members: ['Bob@demo.test'] })).status, 200);
  assert.deepEqual((await workspaces(b)).map((w: { name: string; manage: boolean }) => [w.name, w.manage]), [['BobCo', true], ['larkfield', false]]);
  assert.equal((await call('GET', await at(series, '2026-08-30'), undefined, b)).status, 200);
  assert.equal((await people('larkfield', { members: [] }, b)).status, 403, 'a member does not manage who is in');
  assert.equal((await people('larkfield', { members: ['not an email'] })).status, 400);

  const group = '0b8e5c8a-6d3e-4c21-9f2a-1d2e3f4a5b6c';
  entra.who.groups[bob] = [group];
  await login(bob);
  await grant('create', [group.toUpperCase()]);
  assert.deepEqual((await json('/me', b)).can, ['create'], 'by an Entra group too');
  await grant('create', []);
  assert.equal((await make('Acme Payroll')).status, 200);
  assert.equal((await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: (await named('Acme Payroll')).id, name: 'Payroll' }))).status, 200);
  assert.ok(!(await workspaces(b)).some((w: { name: string }) => w.name === 'Acme Payroll'));
  assert.equal((await people('Acme Payroll', { members: [group] })).status, 200);
  assert.ok((await workspaces(b)).some((w: { name: string }) => w.name === 'Acme Payroll'), 'through the Entra group');
  delete entra.who.groups[bob];

  // What a workspace's agents read beyond it is what other workspaces' owners let them, whoever is in either.
  const links = async (ws: string) => { const w = await named(ws); return [w.reads, w.readers].map(l => l.map((r: { name: string }) => r.name)); };
  const link = (source: string, reader: string, method: string, cookie = admin) => call(method, `/api/workspaces/${source}/readers/${reader}`, undefined, cookie);
  assert.equal((await people('Acme Payroll', { members: [] })).status, 200);
  const [lark, payroll, bobco] = await Promise.all(['larkfield', 'Acme Payroll', 'BobCo'].map(async n => (await named(n)).id));
  assert.deepEqual(await links('Acme Payroll'), [[], []], 'everyone in Payroll is in larkfield, yet its agents read only Payroll');
  assert.equal((await link(lark, payroll, 'PUT')).status, 200);
  assert.deepEqual([await links('Acme Payroll'), await links('larkfield')], [[['larkfield'], []], [[], ['Acme Payroll']]], 'larkfield lets Payroll read it, never the reverse');
  assert.equal((await link(lark, bobco, 'PUT', b)).status, 403, 'a member lets no one in');
  assert.equal((await link(bobco, payroll, 'PUT', b)).status, 404, 'an owner lets in only a workspace they see');
  assert.equal((await link(bobco, bobco, 'PUT', b)).status, 400);
  assert.equal((await link(lark, bobco, 'PUT')).status, 200);
  assert.equal((await link(lark, bobco, 'DELETE', b)).status, 200, "the reader's owners take its link off too");
  assert.equal((await link(lark, payroll, 'DELETE', b)).status, 404, 'and no one else');
  assert.deepEqual(await links('larkfield'), [[], ['Acme Payroll']]);
  assert.equal((await people('Acme Payroll', { members: ['dana@demo.test'] })).status, 200);
  assert.deepEqual(await links('Acme Payroll'), [['larkfield'], []], 'whoever joins either changes nothing of it');

  assert.equal((await people('larkfield', { owners: [], members: [] })).status, 200);
  assert.equal((await call('GET', await at(series, '2026-08-30'), undefined, b)).status, 404);
  assert.deepEqual(await links('Acme Payroll'), [['larkfield'], []]);
});

test('each sign-in replaces the groups, and a token without groups removes their workspaces and capabilities', async () => {
  const email = 'groups@demo.test', group = 'a3ec3016-372f-4fbb-804d-3267627d819f';
  const { id } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Group access' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${id}`, JSON.stringify({ members: [group] }))).status, 200);
  assert.equal((await call('PUT', '/capabilities', JSON.stringify({ cap: 'create', people: [group] }))).status, 200);
  entra.who.groups[email] = [group];
  const cookie = sessionOf(await login(email))!;
  assert.deepEqual([(await json('/me', cookie)).groups, (await json('/me', cookie)).can], [[group], ['create']]);
  assert.deepEqual((await workspaces(cookie)).map((w: { id: string }) => w.id), [id]);
  delete entra.who.groups[email];
  assert.ok(sessionOf(await login(email)));
  assert.deepEqual([(await json('/me', cookie)).groups, (await json('/me', cookie)).can], [[], []]);
  assert.deepEqual(await workspaces(cookie), []);
  await call('PUT', '/capabilities', JSON.stringify({ cap: 'create', people: [] }));
});

test("each run renews its series owner's groups from Microsoft, including a renewal with no groups, without another browser sign-in", async () => {
  const email = 'runner-groups@demo.test', first = '8d7e332d-b4c7-4ff5-aac3-10a87909a40b', second = '0e3dcbbb-bb2e-4fb3-b21d-a87f9b5aa624';
  entra.who.groups[email] = [first];
  const cookie = sessionOf(await login(email))!;
  const { token } = await (await call('POST', '/tokens', JSON.stringify({ name: 'runs', days: 90 }), cookie)).json();
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Runner groups' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${workspace}`, JSON.stringify({ members: [email] }))).status, 200);
  const { id: series } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, name: 'Renew groups' }), cookie)).json();
  entra.who.groups[email] = [second];
  const made = await fetch(`${base}/api/series/${series}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ label: 'one' }) });
  assert.equal(made.status, 200);
  const { id } = await made.json(), path = `/api/instances/${id}`;
  await ran(path);
  assert.deepEqual((await json('/me', cookie)).groups, [second]);
  delete entra.who.groups[email];
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'Run again' }), cookie)).status, 200);
  await ran(path, 2);
  assert.deepEqual((await json('/me', cookie)).groups, []);
});

test("the page names everyone who has signed in, and the Entra groups in the workspaces you see by the labels their owners give", async () => {
  const b = sessionOf(await login(bob))!, dana = 'dana@demo.test', group = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b', other = '7a2e3d4c-5b6f-4a71-9b8c-0d1e2f3a4b5c';
  const users = join(root, '.rf', 'users.json'), names = async (cookie = admin) => (await json('/me', cookie)).names;
  const people = async (ws: string, body: object, cookie = admin) => call('PUT', `/api/workspaces/${(await named(ws)).id}`, JSON.stringify(body), cookie);
  // Whole, as the server writes it, since a run of an earlier test may still read it.
  replaceFile(users, JSON.stringify({ ...JSON.parse(readFileSync(users, 'utf8')), [dana]: { name: 'Dana Tan', role: 'user' } }));
  assert.equal((await names(b))[dana], 'Dana Tan', "bob sees the name of someone he shares no workspace with");
  assert.equal((await people('BobCo', { members: [dana, group], groups: { [group]: ' Finance HK' } }, b)).status, 200);
  assert.deepEqual(await names(b), { [group]: 'Finance HK', [adminEmail]: 'Demo Admin', [bob]: 'Bob', [dana]: 'Dana Tan' });
  for (const groups of [{ [dana]: 'Dana' }, { [other]: 'Payroll' }, { [group]: ' ' }, { [group]: 'dana@x.test' }])
    assert.equal((await people('BobCo', { groups }, b)).status, 400, `${JSON.stringify(groups)}: only a group in the workspace, with some text and no @, which would pass for a person's email`);
  assert.equal((await people('Acme Payroll', { members: [other], groups: { [other]: 'Payroll team' } })).status, 200);
  assert.equal((await names())[other], 'Payroll team');
  assert.ok(!(other in await names(b)), "a group in a workspace bob doesn't see goes unnamed for him");
  assert.deepEqual(readFixtureTree(root).groups, { [group]: 'Finance HK', [other]: 'Payroll team' });
});

test("everyone sees the skills, which every run loads; admins keep the connections and deployment websites, everyone reads active websites", async () => {
  const b = sessionOf(await login(bob))!;
  const report = (list: { id: string }[]) => list.find(s => s.id === 'mail-report') as Record<string, unknown>;
  assert.deepEqual(Object.keys(report(await json('/skills', b))).sort(), ['description', 'id', 'name', 'pushed'], 'anyone signed in sees the skills');
  assert.equal((await call('PUT', '/connections/erp', JSON.stringify({ type: 'website', url: 'https://erp.test/#/login' }))).status, 400, 'a website is no connection');
  assert.equal((await call('POST', '/websites', JSON.stringify({ name: 'erp', url: 'https://erp.test/' }), b)).status, 403, 'only admins add deployment websites');
  assert.equal((await call('POST', '/websites', JSON.stringify({ name: 'erp', url: 'http://erp.test/' }))).status, 400, 'https only');
  assert.deepEqual(await (await call('POST', '/websites', JSON.stringify({ name: 'erp', url: 'https://erp.test/#/login', header: 'x-bot-token' }))).json(), { site: 'erp' });
  assert.equal((await call('POST', '/websites', JSON.stringify({ name: 'erp', url: 'https://erp.test/other' }))).status, 409, 'unique deployment slug');
  assert.equal((await call('PATCH', '/websites/erp', JSON.stringify({ every: '5m' }), b)).status, 403, 'only admins update deployment websites');
  assert.equal((await call('PATCH', '/websites/erp', JSON.stringify({ every: '5m' }))).status, 200);
  assert.equal((await call('PATCH', '/websites/erp', JSON.stringify({ hosts: 'evil.test' }))).status, 400, 'hosts must be an array');
  assert.equal((await call('PATCH', '/websites/erp', JSON.stringify({ internal: true }))).status, 200);
  const { added, updated_at, updated_by, generation, ...site } = (await json('/logins/sites', b)).erp;
  assert.deepEqual(site, { url: 'https://erp.test/#/login', hosts: [], effectiveHosts: [], writeback: true, header: 'x-bot-token', every: 5, status: 'active', catalogSite: 'erp' });
  for (const host of ['cdn.erp.test', 'sso.other.test', '10.1.2.3']) {
    assert.equal((await call('POST', '/websites/erp/hosts', JSON.stringify({ host }), b)).status, 403, `non-admins never allow ${host}`);
  }
  assert.equal((await call('POST', '/websites/erp/hosts', JSON.stringify({ host: 'cdn.erp.test' }))).status, 200);
  assert.deepEqual((await json('/logins/sites', b)).erp.hosts, ['cdn.erp.test']);
  assert.equal((await call('DELETE', '/websites/erp/hosts/cdn.erp.test', undefined, b)).status, 403, 'only admins remove catalog hosts');
  assert.equal((await call('DELETE', '/websites/erp/hosts/cdn.erp.test')).status, 200);
  assert.deepEqual((await json('/logins/sites', b)).erp.hosts, []);
  assert.equal((await call('GET', '/logins/web/erp/refused', undefined, b)).status, 404, 'there is no refused-host route');
  assert.equal('refusedHosts' in await import('../src/browsers.ts'), false, 'nor a refusedHosts function');
  assert.equal((await call('GET', `/logins/sites?person=${adminEmail}`, undefined, b)).status, 403, 'a person sees their own view');
  assert.deepEqual(Object.keys(await json(`/logins/sites?person=${bob}`)), ['erp'], "admins see anyone's");
  assert.equal((await call('PATCH', '/websites/erp', JSON.stringify({ status: 'archived' }))).status, 200, 'admins archive websites');
  assert.deepEqual([Object.keys(await json('/logins/sites')), Object.keys(await json('/logins/sites', b))], [[], []]);
  assert.ok('erp' in (await json('/websites?all=1')).sites, 'archived websites remain visible with ?all=1 for admins');
  assert.deepEqual((await json('/connections', b)).map((c: { name: string }) => c.name), ['graph']);
});

test('POST /api/messages dismissAll settles only the caller’s visible unarchived settled legacy note notices; series notes emit none', async () => {
  const b = sessionOf(await login(bob))!;
  const ws = 'dismisslegacy', s1 = 'dl_s1', s2 = 'dl_s2', s3 = 'dl_s3', i1 = 'dl_i1', i2 = 'dl_i2';
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ archived: false }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  assert.equal((await call('PUT', `/api/series/${s3}/owner`, JSON.stringify({ owner: bob }))).status, 200);

  // Series notes emit zero notices and cannot be settled (400), including on archived unseen series (no archive-state oracle)
  const sn = (await (await postMessage({ series: s1, text: 'Chrono series note' }, b)).json()).id;
  assert.equal((await postMessage({ instance: i1, text: 'Instance advice' }, b)).status, 403);
  assert.equal((await postMessage({ series: s1, id: sn, how: 'taken', text: 'Nope' })).status, 400);
  await postMessage({ series: s3, text: 'Chrono series note for Bob' });

  // Admin settles legacy instance-anchored cN notes on dl_i1 (c2, c3) and dl_i2 (c2)
  assert.equal((await postMessage({ instance: i1, id: 'c2', how: 'taken', text: 'Done 1' })).status, 200);
  assert.equal((await postMessage({ instance: i1, id: 'c3', how: 'aside', text: 'Done 2' })).status, 200);
  assert.equal((await postMessage({ instance: i2, id: 'c2', how: 'taken', text: 'Done 3' })).status, 200);
  // Archive S2 so its settled notice is hidden and read-only
  assert.equal((await call('PUT', `/api/series/${s2}`, JSON.stringify({ archived: true }))).status, 200);

  // Validation checks
  assert.equal((await postMessage({ dismissAll: 'open' }, b)).status, 400);
  assert.equal((await postMessage({ dismissAll: 'settled', series: s1 }, b)).status, 400);

  const bNotices = async () => (await workspaces(b)).find((w: any) => w.id === ws).series.flatMap((s: any) => s.noteNotices);
  assert.deepEqual((await bNotices()).map((n: any) => [n.id, n.kind]).sort(), [['c2', 'settled'], ['c3', 'settled'], ['c2', 'open']].sort());

  const res = await postMessage({ dismissAll: 'settled' }, b);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { dismissed: 2 });
  assert.deepEqual((await bNotices()).map((n: any) => [n.id, n.kind]), [['c2', 'open']], 'open legacy notices remain intact');
  assert.deepEqual(await (await postMessage({ dismissAll: 'settled' }, b)).json(), { dismissed: 0 }, 'dismissAll is idempotent');

  // Unarchiving S2 proves archived series was not modified by dismissAll
  assert.equal((await call('PUT', `/api/series/${s2}`, JSON.stringify({ archived: false }))).status, 200);
  assert.deepEqual((await bNotices()).filter((n: any) => n.kind === 'settled').map((n: any) => n.id), ['c2']);
  assert.deepEqual(await (await postMessage({ dismissAll: 'settled' }, b)).json(), { dismissed: 1 });
  assert.equal((await call('PUT', `/api/series/${s3}/owner`, JSON.stringify({ owner: adminEmail }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [] }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ archived: true }))).status, 200);
  // Settling a series note n1 on an archived unseen series returns 400 (never 403/409 archive oracle).
  assert.equal((await postMessage({ series: s1, id: 'n1', how: 'taken', text: 'Nope' }, b)).status, 400);
});

test("only the series owner starts a request, its wake and text logged beside that owner's act as a note, though the old server saved the request without the instance that set it", async () => {
  const request = JSON.parse(readFileSync(join(root, '.rf/wakes.json'), 'utf8')).requests.old;
  assert.ok(Number.isSafeInteger(request.message), 'the converted request refers to the stored message');
  assert.equal(request.text, undefined, 'the scheduler record does not store the text');
  assert.equal((await call('PUT', '/api/series/fed001/credentials', JSON.stringify({ logins: [], autonomous: false }))).status, 200);
  const started = await call('POST', '/api/requests/old');
  assert.equal(started.status, 200, await started.clone().text());
  const { id: made } = await started.json(), log = await ran(`/api/instances/${made}`);
  assert.deepEqual(log.filter(e => e.op === 'wake').map(e => [e.from, e.text, e.note]), [['larkfield/Feeder/2026-09', 'inputs are in', true], [adminEmail, undefined, undefined]]);
});

test("people see, set, move and cancel wakes, one-off or weekly, while only the series owner starts requests; a wake stays pending whatever runs before it", async () => {
  const s = await shown(series), wakes = join(root, '.rf', 'wakes.json'), sep = await iid(series, '2026-08-30 rework');
  const due = new Date(Date.now() + 86_400_000).toISOString();
  replaceFile(wakes, JSON.stringify({
    version: 2,
    pending: { k1: { target: s.id, at: due, from: adminEmail, label: '2026-09-20' }, k2: { target: sep, at: due, from: 'larkfield/x/y', request: true } },
    fired: {}, requests: {},
  }));
  await fireFixtureRequests(root, { r1: { target: s.id, label: '2026-09-27', from: 'larkfield/Bank rec/2026-09' } });
  const listed = await shown(series);
  assert.deepEqual([listed.wakes.map((k: { id: string; label: string }) => [k.id, k.label]), listed.requests.map((r: { id: string }) => r.id), listed.owner], [[['k1', '2026-09-20']], ['r1'], adminEmail]);
  assert.deepEqual(listed.instances.find((i: { id: string }) => i.id === sep).wakes.map((k: { at: string }) => k.at), [due]);
  assert.equal(listed.requests[0].who, listed.owner, 'a request waits on the canonical series owner, never its newest creator');
  const later = new Date(Date.now() + 2 * 86_400_000).toISOString(), set = (target: string, body: object) => call('PUT', `/api/wakes/${target}`, JSON.stringify(body));
  assert.deepEqual(await (await set(s.id, { at: later, label: '2026-09-20', text: '  the bank file is in  ' })).json(), { id: 'k1', target: s.id, at: later, from: adminEmail, label: '2026-09-20', text: 'the bank file is in', request: false }, 'the same label moves the owner schedule without storing authority');
  assert.equal((await set(s.id, { at: later, label: '2026-09-20', text: 'x'.repeat(501) })).status, 400, "a wake's text is short");
  assert.equal((await set(s.id, { at: '2030-01-07T08:00', label: '2030-01-05', days: 'mon-fri' })).status, 400, "a weekly wake's label holds the day it fires or the one before that it fires on");
  assert.equal((await set(s.id, { at: '2030-01-07T08:00', label: '2030-01-04', days: 'sat' })).status, 400, 'it fires on one of its days');
  const weekly = await (await set(s.id, { at: '2030-01-07T08:00', label: '2030-01-04', days: 'mon-fri' })).json();
  assert.deepEqual([weekly.label, weekly.days], ['2030-01-04', ['mon', 'tue', 'wed', 'thu', 'fri']], "Monday's is Friday's");
  assert.equal((await (await set(s.id, { at: later, label: '2030-01-04' })).json()).id, weekly.id, 'a one-off for a label a weekly one starts is that one');
  assert.equal((await shown(series)).wakes.length, 2);
  const ws = `/api/workspaces/${(await named('larkfield')).id}`, b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', ws, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  assert.equal((await call('DELETE', '/api/wakes/k1', undefined, b)).status, 403, 'a collaborator cannot cancel the owner-authorized schedule');
  const request = await (await call('PUT', `/api/wakes/${s.id}`, JSON.stringify({ at: later, label: '2026-09-20', text: 'A collaborator request' }), b)).json();
  assert.notEqual(request.id, 'k1', 'a nonexecuting request cannot replace an owner-authorized schedule');
  assert.equal(request.authority, undefined);
  assert.equal(JSON.parse(readFileSync(wakes, 'utf8')).pending.k1.text, 'the bank file is in');
  assert.equal((await call('DELETE', `/api/wakes/${request.id}`, undefined, b)).status, 200, 'a collaborator can cancel their own nonexecuting request');
  assert.equal((await postMessage({ instance: sep, text: 'fyi' }, b)).status, 403, 'collaborator cannot comment directly inside an instance');
  const advice = await postMessage({ series: s.id, text: 'fyi' }, b);
  assert.equal(advice.status, 200);
  const { id } = await advice.json();
  assert.equal(JSON.parse(readFileSync(wakes, 'utf8')).pending.k2?.at, due, "bob's series note starts nothing, so the wake stays");
  assert.equal((await shown(series)).noteNotices.find((n: any) => !n.anchor && n.id === id), undefined, 'series notes emit no Waiting on you notices');
  assert.deepEqual((await shown(series)).instances.find(i => i.id === sep).asks, [], 'the note is not an ask');
  assert.equal((await call('PUT', await at(series), JSON.stringify({ share: true }))).status, 410);
  assert.equal((await call('PUT', await at(series), JSON.stringify({ share: false }))).status, 410);
  await json(`/api/instances/${sep}`);
  assert.equal((await postMessage({ instance: sep, text: 'go' })).status, 200);
  assert.equal(JSON.parse(readFileSync(wakes, 'utf8')).pending.k2?.at, due, "the series owner's act starts a run now, and the wake still comes when it's due");
  assert.equal((await postMessage({ series: s.id, id, how: 'taken', text: 'Noted for the next period.' })).status, 400, 'series notes cannot be settled');

  assert.deepEqual((await json('/api/status')).requests.map((r: { who: string; label: string }) => [r.who, r.label]), [[adminEmail, '2026-09-27']], 'requests always wait on the series owner');
  const settings = JSON.parse(readFileSync(join(root, 'series', s.id, 'series.json'), 'utf8'));
  assert.deepEqual([settings.owner, settings.epoch, settings.consent.logins], [adminEmail, s.epoch, []]);
  assert.equal((await call('PUT', await at(series), JSON.stringify({ name: s.name }))).status, 200);
  assert.equal((await shown(series)).owner, adminEmail, 'structural settings leave ownership as it was');
  assert.equal((await call('PUT', await at(series), JSON.stringify({ share: false }), b)).status, 410);
  assert.equal((await shown(series)).owner, adminEmail);
  assert.equal((await call('PUT', ws, JSON.stringify({ owners: [], members: [] }))).status, 200);

  const started = await call('POST', '/api/requests/r1');
  assert.equal(started.status, 200);
  const made = await json(`/api/instances/${(await started.json()).id}`);
  assert.deepEqual(made.log.slice(0, 3).map((e: { by: string; op: string; from?: string; note?: true }) => [e.by, e.op, e.from, e.note]), [[adminEmail, 'create', undefined, undefined], ['server', 'wake', 'larkfield/Bank rec/2026-09', true], ['server', 'wake', adminEmail, undefined]]);
  assert.equal((await call('POST', await at(series), JSON.stringify({ label: 'third' }))).status, 200);
  assert.equal((await call('POST', await at(series), JSON.stringify({ label: 'fourth' }))).status, 409, '3 open already');
  assert.equal((await call('DELETE', '/api/wakes/k1')).status, 200);
  assert.equal((await call('DELETE', '/api/wakes/k1')).status, 404);
  assert.deepEqual((await shown(series)).wakes.map((k: { id: string }) => k.id), [weekly.id]);
  assert.equal((await call('PUT', await at(series), JSON.stringify({ share: false }))).status, 410);
  const third = await iid(series, 'third');
  await set(third, { at: later });
  for (const label of ['2026-09-27', 'third']) assert.equal((await call('POST', `${await at(series, label, 'close')}`)).status, 200);
  assert.deepEqual(Object.values(JSON.parse(readFileSync(wakes, 'utf8')).pending).filter((k: { target: string }) => k.target === third), [], "closing an instance cancels its wakes");
  await set(sep, { at: later });
  assert.equal((await call('PUT', await at(series), JSON.stringify({ archived: true }))).status, 200);
  assert.deepEqual(Object.values(JSON.parse(readFileSync(wakes, 'utf8')).pending), [], "archiving a series cancels its wakes and its instances'");
  assert.equal((await set(sep, { at: later })).status, 409, 'and none is set while it is archived');
  assert.equal((await call('PUT', await at(series), JSON.stringify({ archived: false }))).status, 200);
});

test("a series' notes: whoever sees it leaves one, with files, as a chronological log that starts no run and is never settled or deleted", async () => {
  const sid = (await shown(series)).id, s = `/api/series/${sid}`, ws = `/api/workspaces/${(await named('larkfield')).id}`, b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', ws, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  const before = (await json('/api/runs')).length, count = (await shown(series)).notes;
  const { file } = await (await call('POST', `${s}/attach?name=rates.csv`, 'month,rate\n10,5%', b)).json();
  assert.equal(file, 'files/rates.csv');
  assert.equal((await postMessage({ series: sid, text: ' ' }, b)).status, 400, 'a note has text');
  for (const f of ['../log.jsonl', 'files/..', 'files/.']) assert.equal((await postMessage({ series: sid, text: 'x', files: [f] }, b)).status, 400, f);
  const told = await (await postMessage({ series: sid, text: 'From October the rate is 5%', files: [file] }, b)).json();
  assert.match(told.id, /^n\d+$/);
  assert.equal((await shown(series)).notes, count + 1, 'the listing counts its notes');
  const got = await call('GET', `${s}/files/rates.csv`, undefined, b);
  assert.deepEqual([got.status, got.headers.get('content-disposition'), await got.text()], [200, "attachment; filename*=UTF-8''rates.csv", 'month,rate\n10,5%']);
  for (const rel of ['../log.jsonl', `../../../../instances/${await iid(series, '2026-08-30')}/log.jsonl`, '../../../../.rf/users.json', '../../../../.rf/seal.key'])
    assert.equal((await call('GET', `${s}/files/${encodeURIComponent(rel)}`, undefined, b)).status, 404, `${rel}: nothing out of its files`);
  const settle = (how: string, text: string, cookie = admin) => postMessage({ series: sid, id: told.id, how, text }, cookie);
  assert.equal((await settle('taken', 'mine now', b)).status, 400, 'series notes cannot be settled');
  assert.equal((await settle('done', 'x')).status, 400);
  assert.equal((await settle('aside', 'October is not ours')).status, 400);
  const n = (await json(`${s}/notes`, b)).find((x: { id: string }) => x.id === told.id);
  assert.deepEqual([n.text, n.files, n.settled], ['From October the rate is 5%', ['files/rates.csv'], undefined]);
  assert.equal((await shown(series)).notes, count + 1);
  const seriesDir = join(root, 'series', sid);
  const recorded = readMessages(seriesDir).filter(m => !m.anchor.instance && ['note', 'taken', 'aside'].includes(m.entry.op)).map(m => m.entry);
  assert.deepEqual(recorded.slice(-1).map(e => [e.op, e.text]), [['note', 'From October the rate is 5%']], 'the canonical log keeps the note entry');
  assert.deepEqual(readFileSync(join(seriesDir, 'content', '.notes', 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse), recorded, 'the projection preserves all entries');
  assert.equal((await json('/api/runs')).length, before, 'a note starts no run');
  assert.equal((await call('PUT', ws, JSON.stringify({ owners: [], members: [] }))).status, 200);
});

test("AGENTS.md: the company's is the admins', a workspace's its owners', and both are files every agent in scope reads", async () => {
  const b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', '/agents', 'Fiscal months end on the last Saturday.', b)).status, 403);
  assert.equal((await call('PUT', '/agents', 'Fiscal months end on the last Saturday.')).status, 200);
  assert.deepEqual(await json('/agents', b), { text: 'Fiscal months end on the last Saturday.' });
  const ws = await named('larkfield');
  assert.equal((await call('PUT', `/api/workspaces/${ws.id}`, JSON.stringify({ agents: 'Larkfield Ltd is now Larkfield Holdings.' }))).status, 200);
  assert.equal((await named('larkfield')).agents, 'Larkfield Ltd is now Larkfield Holdings.');
  assert.equal(readFileSync(join(root, 'agents', `${ws.id}.md`), 'utf8'), 'Larkfield Ltd is now Larkfield Holdings.');
});

test('a task is a series of one instance, Untitled until its first prompt or a rename names it; made a series, it keeps its id, files and log', async () => {
  const { id } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Solo' }))).json();
  const task = async () => (await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: id, single: true }))).json());
  const solo = async () => (await named('Solo')).series.map((s: { id: string; name: string; single: boolean; instances: { label: string }[] }) => [s.id, s.name, s.single, s.instances.map(i => i.label)]);
  const one = await task(), two = await task();
  assert.deepEqual(await solo(), [[one.id, 'Untitled', true, ['Untitled']], [two.id, 'Untitled 2', true, ['Untitled 2']]]);
  assert.equal((await call('POST', `/api/series/${one.id}`, JSON.stringify({ label: 'more' }))).status, 400, 'one instance');
  assert.equal((await call('PUT', `/api/series/${one.id}`, JSON.stringify({ name: 'Mine' }))).status, 400, 'no settings');
  await call('POST', `/api/instances/${one.instance}/comment`, JSON.stringify({ text: 'Forecast cash for the next 13 weeks from the bank exports' }));
  await call('POST', `/api/instances/${one.instance}/comment`, JSON.stringify({ text: 'And by currency' }));
  assert.deepEqual((await solo())[0], [one.id, 'Forecast cash for the next 13', true, ['Forecast cash for the next 13']], 'its first prompt names it, the next one nothing');
  await new Promise(r => setTimeout(r, 2500));
  assert.equal((await call('POST', `/api/instances/${one.instance}/rename?as=${encodeURIComponent('Untitled 2')}`)).status, 409, 'a task is named as a series is');
  assert.equal((await call('POST', `/api/instances/${one.instance}/rename?as=${encodeURIComponent('Cash forecast')}`)).status, 200);
  assert.equal((await call('POST', `/api/instances/${one.instance}/close`)).status, 200);
  assert.equal((await call('POST', `/api/series/${one.id}/promote`, JSON.stringify({ name: 'Cash forecasts' }))).status, 200);
  assert.deepEqual((await solo())[0], [one.id, 'Cash forecasts', false, ['Cash forecast']]);
  assert.equal((await json(`/api/instances/${one.instance}`)).log.at(-1).op, 'promote');
  const next = (await (await call('POST', `/api/series/${one.id}`, JSON.stringify({ label: 'week 2' }))).json()).id;
  assert.deepEqual((await ran(`/api/instances/${next}`)).map(e => e.op).slice(0, 3), ['create', 'wake', 'run'], 'the next instance is a plain one, which runs at once');
  assert.equal((await call('POST', `/api/series/${one.id}/promote`, JSON.stringify({ name: 'Again' }))).status, 400);
});

test('a standalone task does not copy a credential link from its first comment into its name', async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Safe labels' }))).json();
  const { instance } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, single: true }))).json();
  const text = 'Check https://portal.example.test/otp/832417 after signing in';
  const path = `/api/instances/${instance}`;
  const reply = await call('POST', path + '/comment', JSON.stringify({ text }));
  assert.equal(reply.status, 200);
  assert.ok(!(await reply.text()).includes('832417'));
  const task = (await named('Safe labels')).series[0];
  assert.equal(task.name, 'Untitled');
  assert.equal(task.instances[0].label, 'Untitled');
  const log = (await json(path)).log;
  assert.equal(log.find(e => e.op === 'comment')?.text, text, 'the original workspace comment stays intact');
  assert.ok(!log.some(e => e.op === 'rename'));
});

test('an admin can disable someone, which ends their sessions and stops their sign-in, and sign them out everywhere', async () => {
  const b = sessionOf(await login(bob))!;
  assert.deepEqual((await json('/users')).find((u: { email: string }) => u.email === bob).workspaces, ['BobCo']);
  assert.equal((await call('PUT', `/users/${encodeURIComponent(adminEmail)}`, JSON.stringify({ disabled: true }))).status, 409, 'an admin cannot lock themselves out');
  assert.equal((await call('PUT', `/users/${encodeURIComponent(bob)}`, JSON.stringify({ disabled: true }))).status, 200);
  assert.equal((await call('GET', '/api', undefined, b)).status, 401);
  assert.equal((await login(bob)).status, 403);
  assert.equal((await call('PUT', `/users/${encodeURIComponent(bob)}`, JSON.stringify({ disabled: false }))).status, 200);
  const again = sessionOf(await login(bob))!;
  assert.equal((await call('GET', '/api', undefined, again)).status, 200);
  assert.equal((await call('PUT', `/users/${encodeURIComponent(bob)}`, JSON.stringify({ signout: true }))).status, 200);
  assert.equal((await call('GET', '/api', undefined, again)).status, 401);
});

test('talking is in threads: a comment starts one on an item or the instance, and a reply goes under one of its comments, by its seq; resolving is gone', async () => {
  assert.equal((await call('POST', await at(series), JSON.stringify({ label: 'talk', quiet: true }))).status, 200);
  const path = await at(series, 'talk');
  assert.equal((await call('POST', `${path}/upload?name=aging.csv&quiet`, 'customer,amount\n')).status, 200);
  const inst = await json(path), item = inst.doc.items[0].id;
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ item, ref: 'B4', text: 'Why is this up?' }))).status, 200);
  const started = (await json(path)).log.at(-1);
  assert.deepEqual([started.op, started.item, started.ref, started.text], ['comment', item, 'B4', 'Why is this up?']);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ thread: started.thread, text: 'And B5?' }))).status, 200);
  const reply = (await json(path)).log.at(-1);
  assert.deepEqual([reply.thread, reply.parent, reply.item], [started.thread, started.seq, undefined], 'a reply keeps its thread and names its parent, not an item');
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ thread: `c${reply.seq}`, text: 'B6 too.' }))).status, 200);
  assert.deepEqual([(await json(path)).log.at(-1).thread, (await json(path)).log.at(-1).parent], [started.thread, reply.seq], 'a reply under a reply is in the same thread');
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ thread: 'nope', text: 'x' }))).status, 400);
  const { file } = await (await call('POST', `${path}/attach?name=list.csv`, 'a,b')).json();
  assert.equal(file, 'upload/attachments/list.csv');
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ thread: started.thread, text: 'The list', files: [file] }))).status, 200);
  assert.deepEqual((await json(path)).log.at(-1).files, [file], 'a comment names its attachments');
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'x', files: ['upload/../x'] }))).status, 400);
  assert.equal((await call('POST', `${path}/resolve`, JSON.stringify({ thread: started.thread }))).status, 404);
});

test("a quiet act starts no run, which the next run reads: an instance made quietly waits for its first act, and an upload or comment that starts no run is committed at once, in its person's name", async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Hush' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Oracle' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'kb', quiet: true }))).json(), path = `/api/instances/${id}`;
  assert.equal((await call('POST', `${path}/upload?name=memo.txt&quiet`, 'Rates reset in March.')).status, 200);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'For the record.', quiet: true }))).status, 200);
  await new Promise(r => setTimeout(r, 2500));
  const { log } = await json(path), said = log.at(-1);
  assert.deepEqual(log.map((e: { op: string; quiet?: true }) => [e.op, e.quiet]), [['create', undefined], ['upload', true], ['point', undefined], ['comment', true]], 'no wake, and no run');
  const git = (...a: string[]) => execFileSync('git', ['-C', instDir(id), ...a], { encoding: 'utf8' }).trim();
  assert.deepEqual(git('log', '--format=%ae %s').split('\n'), [`${adminEmail} Comment in ${said.thread}`, `${adminEmail} Upload upload/memo.txt`]);
  assert.match(git('show', 'HEAD:log.jsonl'), /"For the record\."/);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'Index what came in.' }))).status, 200);
  const after = await ran(path);
  assert.equal(after.find(e => e.op === 'run')!.upto, after.findLast(e => e.op === 'comment')!.seq, 'the next act starts a run, which reads all before it');
});

test("a comment's attachment is its person's act: recorded in the system's log and committed at once in their name, never in the next commit's", async () => {
  const b = sessionOf(await login(bob))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Attributed' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Rec' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-12', quiet: true }))).json(), path = `/api/instances/${id}`;
  assert.equal((await call('POST', `${path}/attach?name=${encodeURIComponent('bank details.txt')}`, 'IBAN GB00 EVIL 0000 0000', b)).status, 403, 'non-owner cannot attach directly to an instance');
  const attached = await call('POST', `${path}/attach?name=${encodeURIComponent('bank details.txt')}`, 'IBAN GB00 EVIL 0000 0000');
  assert.equal(attached.status, 200);
  const { file } = await attached.json();
  const acts = readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(acts.filter(a => a.op === 'attach' && a.instance === id).map(a => [a.by, a.file]), [[adminEmail, file]]);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'Inputs come tomorrow.', quiet: true }))).status, 200);
  await new Promise(r => setTimeout(r, 2500));
  const git = (...a: string[]) => execFileSync('git', ['-C', instDir(id), ...a], { encoding: 'utf8' }).trim();
  assert.deepEqual(git('log', '--format=%ae %s', '--', file).split('\n'), [`${adminEmail} Attach ${file}`]);
});

test('skills are pushed by admins and those granted publish, each push a version live at once, and rolled back by pushing an earlier one', async () => {
  const b = sessionOf(await login(bob))!, push = (files: object, cookie = admin) => call('POST', '/skills/tool/versions', JSON.stringify(files), cookie);
  assert.equal((await push({ files: filesOf(join(standIns, 'tool')) }, b)).status, 403, 'a user may not push');
  const grant = (people: string[]) => call('PUT', '/capabilities', JSON.stringify({ cap: 'publish', people }));
  await grant([bob]);
  const changed = { ...filesOf(join(standIns, 'tool')), 'SKILL.md': Buffer.from('---\nname: tool\ndescription: the second\n---\n').toString('base64') };
  assert.equal(await (await push({ files: changed }, b)).text(), 'pushed tool version 2, live now');
  const live = async () => (await json('/skills')).find((x: { id: string }) => x.id === 'tool');
  assert.deepEqual([(await live()).description, (await live()).pushed.version, (await live()).pushed.by], ['the second', 2, bob]);
  assert.equal(await (await push({ from: 1 })).text(), 'pushed tool version 3, live now');
  assert.notEqual((await live()).description, 'the second', 'version 3 is version 1 again');
  assert.deepEqual((await json('/skills/tool/versions')).map((v: { version: number }) => v.version), [1, 2, 3]);
  assert.equal((await push({ files: { '../x': 'eA==', 'SKILL.md': 'eA==' } })).status, 400);
  await grant([]);
  assert.match(await (await push({ from: 1 }, b)).text(), /pushing skills is for admins and those they grant publish/);
  assert.deepEqual(await json('/skills/tool/versions/2', b), changed, 'anyone signed in reads a version');
  assert.equal((await call('GET', '/skills/tool/versions/9', undefined, b)).status, 404);
});

test("personal tokens act as their person for rf, every use logged, until revoked", async () => {
  const b = sessionOf(await login(bob))!;
  assert.equal((await call('POST', '/tokens', JSON.stringify({ name: 'laptop', days: 0 }), b)).status, 400);
  const { token } = await (await call('POST', '/tokens', JSON.stringify({ name: 'laptop', days: 30 }), b)).json();
  const as = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}` } });
  assert.equal((await (await as('/me')).json()).email, bob);
  assert.equal((await as('/users')).status, 403, 'a token is its person, no more');
  assert.match(readFileSync(join(root, '.rf', 'token-uses.jsonl'), 'utf8'), /"path":"\/me"/);
  assert.ok(!readFileSync(join(root, '.rf', 'tokens.json'), 'utf8').includes(token), 'only its hash is kept');
  const [t] = await json('/tokens', b);
  assert.equal((await call('DELETE', `/tokens/${t.id}`, undefined, b)).status, 200);
  assert.equal((await as('/me')).status, 401);
});

// rf as a person runs it, signed in once in its own home: what it printed, or a failure with its exit code.
const home = join(tmp, 'cli-home');
const rf = (...args: string[]) => new Promise<string>((ok, fail) => {
  const p = spawn(process.execPath, [join(app, 'src', 'rf-people.ts'), ...args], { env: { ...process.env, HOME: home } });
  let out = '';
  p.stdout.on('data', d => (out += d));
  p.stderr.on('data', d => (out += d));
  p.on('exit', code => (code ? fail(Object.assign(new Error(out), { code })) : ok(out)));
});
const fails = (code: number, out: RegExp) => (e: { code: number; message: string }) => e.code === code && out.test(e.message);

test('rf for people: ls, comment, pull as rsync does, runs, costs and status, and admins manage people, the brand and the user guide from it', async () => {
  const { token } = await (await call('POST', '/tokens', JSON.stringify({ name: 'cli', days: 1 }))).json();
  mkdirSync(home);
  assert.equal((await rf('login', base, token)).trim(), `signed in as ${adminEmail}`);
  const asToken = (method: string, path: string, body?: string) => fetch(base + path, { method, body, headers: { authorization: `Bearer ${token}` } });
  assert.equal((await asToken('POST', '/tokens', JSON.stringify({ name: 'more', days: 90 }))).status, 403, 'a token makes no tokens');
  assert.equal((await asToken('DELETE', '/tokens/x')).status, 403);
  assert.equal((await call('POST', '/tokens', JSON.stringify({ name: 'long', days: 365 }))).status, 400, 'at most 90 days');
  assert.match(await rf('ls'), /^larkfield\/Weekly borrowing base\/2026-08-30  closed/m);
  await rf('comment', `larkfield/${series}/talk`, 'From the shell');
  // A run writing meanwhile would change what the second pull finds.
  await quiet();
  const pulled = join(tmp, 'pulled'), week = `larkfield/${series}/2026-08-30`;
  assert.match(await rf('pull', '/', pulled), /^new  larkfield\/AGENTS\.md$/m);
  assert.deepEqual(['', 'larkfield'].map(d => readFileSync(join(pulled, d, 'AGENTS.md'), 'utf8')), ['Fiscal months end on the last Saturday.', 'Larkfield Ltd is now Larkfield Holdings.']);
  assert.ok(['screen.json', 'log.jsonl', 'upload/Larkfield AR aging 083026.csv'].every(f => existsSync(join(pulled, week, f))), 'the folders as runs see them');
  assert.ok(!existsSync(join(pulled, week, 'session')), 'rf pull skips session/ by default');
  assert.match(await rf('pull', '/', pulled), /^fetched 0, \d+ up to date/m, 'a file keeps the time the server gave it, so the next pull compares against it');
  await rf('pull', '/', pulled, '--all');
  assert.ok(existsSync(join(pulled, week, 'session/main.jsonl')), 'rf pull --all includes session/');
  await rf('pull', week, join(tmp, 'one'));
  assert.ok(existsSync(join(tmp, 'one', '2026-08-30', 'log.jsonl')), 'PATH makes DIR/<its name>');
  const two = join(tmp, 'two');
  assert.match(await rf('pull', `${week}/`, two, '-n'), /^would fetch \d+, 0 up to date/m);
  assert.ok(!existsSync(two), 'a dry run changes nothing');
  await rf('pull', `${week}/`, two, '--all', '--exclude', 'session');
  assert.ok(existsSync(join(two, 'log.jsonl')) && !existsSync(join(two, 'session')), 'PATH/ fills DIR; --exclude leaves a folder out');
  writeFileSync(join(two, 'mine.txt'), 'local');
  await rf('pull', `${week}/`, two, '--all', '--exclude', 'session');
  assert.ok(existsSync(join(two, 'mine.txt')), 'nothing goes without --delete');
  assert.match(await rf('pull', `${week}/`, two, '--all', '--exclude', 'session', '--delete'), /^deleted  mine\.txt$/m);
  assert.ok(!existsSync(join(two, 'mine.txt')));
  // Server-side /api/files?exclude=... prunes top-level instance dirs unless targeted directly.
  const exclList = (await json(`/api/files?path=${encodeURIComponent(week)}&exclude=session&exclude=browser`)).map((f: { path: string }) => f.path);
  assert.ok(exclList.some((p: string) => p.endsWith('/log.jsonl')) && !exclList.some((p: string) => p.includes('/session/')));
  const directSess = (await json(`/api/files?path=${encodeURIComponent(`${week}/session`)}&exclude=session`)).map((f: { path: string }) => f.path);
  assert.ok(directSess.some((p: string) => p.endsWith('/session/main.jsonl')));
  assert.match(await rf('help'), /What rf pull copies/);
  const tool = join(tmp, 'skill', 'tool');
  assert.match(await rf('skill', 'pull', 'tool', tool), /^pulled tool version 3 into /);
  execFileSync('git', ['init', '-q'], { cwd: tool });
  assert.match(await rf('skill', 'push', tool), /^pushed tool version 4, live now/);
  assert.deepEqual(await json('/skills/tool/versions/4'), await json('/skills/tool/versions/3'), 'pulled as push reads it, leaving out .git');
  assert.match(await rf('skill', 'pull', 'tool', join(tmp, 'fourth')), /^pulled tool version 4 into /);
  await assert.rejects(rf('skill', 'pull', 'tool', tool), /isn't empty/);
  await rf('skill', 'pull', 'tool', join(tmp, 'second'), '--version', '2');
  assert.match(readFileSync(join(tmp, 'second', 'SKILL.md'), 'utf8'), /description: the second/);
  await assert.rejects(rf('pull', `${week}/`, join(tmp, 'three'), '--exclude'), /--exclude takes a value/);
  assert.match(await rf('pull', `${week}/`, join(tmp, 'four'), '--max-size', '1'), /^skipped  .+: \d+ bytes, over --max-size$[\s\S]*^fetched \d+, 0 up to date, \d+ over 1, in /m);
  await assert.rejects(rf('pull', `${week}/`, join(tmp, 'four'), '--max-size', '5X'), /--max-size: a size such as 500K, 50M or 2G, not 5X/);
  assert.equal((await json(await at(series, 'talk'))).log.findLast((e: { op: string }) => e.op === 'comment').text, 'From the shell');
  const runs = JSON.parse(await rf('runs', `larkfield/${series}`, '--json'));
  assert.ok(runs.every((r: { path: string }) => r.path.startsWith(`larkfield/${series}/`)));
  // A --since date starts at its midnight on rf's clock, as --by day groups: 23:01 UTC on the 23rd is the 24th in Hong Kong.
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Hong_Kong';
  assert.deepEqual(JSON.parse(await rf('runs', `larkfield/${series}/2026-08-23`, '--since', '2026-08-24', '--json')).map((r: { at: string }) => r.at), ['2026-08-23T23:01:00.000Z']);
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
  const failed = await rf('runs', '--failed');
  assert.match(failed, /^START +PATH +RUN +OUTCOME +TIME +COST +STARTED BY +MESSAGE \/ ERROR\n/, 'a table, under its header');
  assert.match(failed, /^[\d-]+ [\d:]+  larkfield\/.+? +\d+ +failed \(other\) +\d+[sm] +\$0\.00 +(upload|comment|create|wake) by \S+ +\S/m, 'without a model key, the runs the tests start fail');
  const rows = failed.trimEnd().split('\n'), col = (l: string) => l.indexOf(' failed ');
  assert.ok(rows.slice(1).every(l => col(l) === col(rows[1])), 'its columns line up');
  const scratch = `larkfield/${series}/scratch`;
  assert.deepEqual(JSON.parse(await rf('runs', scratch, '--json')).map((r: { outcome: string; failure: string }) => [r.outcome, r.failure]), [['cut', null], ['failed', 'credits']]);
  assert.deepEqual(JSON.parse(await rf('costs', scratch, '--by', 'outcome', '--json')), [{ outcome: 'cut', runs: 0, cost: 0.05, per_run: null }, { outcome: 'failed, credits', runs: 1, cost: 0.01, per_run: 0.01 }]);
  assert.match(await rf('costs', scratch, '--by', 'outcome'), /^ +\$0\.05 +0 runs +- a run  cut\n.*\n +\$0\.06 +1 runs  in all$/m, 'a run a restart cut is carried on by the next, so it counts no run');
  const stamp = '[\\d-]+ [\\d:]+';
  const woken = (await rf('wake', `larkfield/${series}`, '+1d', 'the rates moved', '--label', 'next')).match(/^wake (\w+) /)![1];
  assert.match(await rf('wakes', `larkfield/${series}`), new RegExp(`^larkfield/${series}  last woken (never|${stamp})\n  wake ${woken} ${stamp} starts next, set by ${adminEmail}: the rates moved\n`));
  assert.equal((await rf('wake', '--cancel', woken)).trim(), 'cancelled');
  assert.match(await rf('wakes', `larkfield/${series}`), /, none pending\n/);
  assert.match(await rf('activity', `larkfield/${series}/2026-08-23`), new RegExp(`^larkfield/${series}/2026-08-23\n  ${stamp}  alex  uploads upload/Larkfield AR aging 082326\\.csv\n  ${stamp}  alex  closes it\n$`));
  assert.match(await rf('costs', '--by', 'person'), /^ +\$\d+\.\d\d +\d+ runs +\$\d+\.\d\d a run  alex$/m);
  assert.deepEqual(Object.keys(JSON.parse(await rf('status', '--json'))), ['running', 'queued', 'ownership', 'noteNotices', 'asks', 'expired', 'requests', 'refused', 'proposals', 'failed', 'indexes']);
  assert.equal(await rf('indexes'), 'No indexes.\n');
  assert.match(await rf('status'), /^Last run failed \(\d+\)\n  PATH +RUN +AT +ERROR\n  larkfield\//m);
  // -d SECONDS shows it again, from the top of the screen, until it's stopped.
  await assert.rejects(rf('status', '-d', '0'), fails(1, /^rf: -d: the seconds between refreshes, 1 or more\n$/));
  const watching = spawn(process.execPath, [join(app, 'src', 'rf-people.ts'), 'runs', '--failed', '-d', '1'], { env: { ...process.env, HOME: home } });
  let shown = '';
  watching.stdout.on('data', d => (shown += d));
  for (let i = 0; (shown.match(/\x1b\[H\x1b\[2J/g) ?? []).length < 2 && i < 100; i++) await new Promise(r => setTimeout(r, 100));
  watching.kill();
  assert.match(shown, /^\x1b\[H\x1b\[2J[\d-]+ [\d:]+  every 1s, Ctrl\+C to stop\n\nSTART +PATH /);
  assert.equal(shown.match(/\x1b\[H\x1b\[2J/g)?.length, 2, 'shown again a second later');

  await assert.rejects(rf('user', 'add', 'carol@demo.test', 'publisher'), /a role is one of admin, user/);
  await rf('user', 'add', 'carol@demo.test', 'admin');
  assert.match(await rf('people'), /^admin +carol@demo\.test +# never in; in none$/m);
  const carols = sessionOf(await login('carol@demo.test'))!;
  await rf('user', 'remove', 'carol@demo.test');
  assert.doesNotMatch(await rf('people'), /carol/);
  await rf('user', 'add', 'carol@demo.test');
  assert.equal((await fetch(`${base}/me`, { headers: { cookie: carols } })).status, 401, "a cookie from before she was removed isn't the new carol's");
  await rf('user', 'remove', 'carol@demo.test');

  const logo = join(tmp, 'logo.png'), png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(logo, png);
  assert.equal((await rf('brand')).trim(), 'no brand: the plain look');
  await rf('brand', '--text', 'Larkfield Finance', '--logo', logo);
  assert.deepEqual((await json('/me')).brand, { text: 'Larkfield Finance', logo: true });
  const served = await call('GET', '/brand/logo');
  assert.deepEqual([served.headers.get('content-type'), Buffer.from(await served.arrayBuffer())], ['image/png', png]);
  await rf('brand', '--text', 'Larkfield');
  assert.equal((await rf('brand')).trim(), 'Larkfield, with a logo', 'a new text keeps the logo');
  await assert.rejects(rf('brand', '--logo', join(app, 'README.md')), /a logo is a \.png/);
  assert.equal((await call('PUT', '/brand', JSON.stringify({ clear: true }), sessionOf(await login(bob))!)).status, 403, "the brand is the admins'");
  await rf('brand', '--clear');
  assert.deepEqual((await json('/me')).brand, { text: null, logo: false });
  assert.equal((await call('GET', '/brand/logo')).status, 404);

  const guideFile = join(tmp, 'guide.pdf'), pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  writeFileSync(guideFile, pdf);
  assert.equal((await rf('guide')).trim(), 'no user guide');
  assert.equal((await call('GET', '/guide')).status, 404);
  assert.equal((await rf('guide', guideFile)).trim(), 'a user guide, which the version at the foot of the sidebar opens');
  assert.equal((await json('/me')).guide, true);
  const bobs = sessionOf(await login(bob))!, guide = await call('GET', '/guide', undefined, bobs);
  assert.deepEqual([guide.headers.get('content-type'), Buffer.from(await guide.arrayBuffer())], ['application/pdf', pdf], 'everyone signed in reads it');
  assert.equal((await call('PUT', '/guide', pdf, bobs)).status, 403, "the user guide is the admins'");
  await assert.rejects(rf('guide', join(app, 'README.md')), /a user guide is a PDF file/);
  assert.equal((await rf('guide', '--clear')).trim(), 'no user guide');
  assert.equal((await call('GET', '/guide')).status, 404);
  assert.equal((await rf('can', 'create', `${bob}, 0B8E5C8A-6D3E-4C21-9F2A-1D2E3F4A5B6C`)).trim(), `create: ${bob}, 0b8e5c8a-6d3e-4c21-9f2a-1d2e3f4a5b6c`);
  assert.equal((await rf('can')).trim(), `publish: admins only\ncreate: ${bob}, 0b8e5c8a-6d3e-4c21-9f2a-1d2e3f4a5b6c\nkeepalive: admins only\nwake-check: no one\nbrowser-guard: no one\nperiod-close: no one\ndefer-close-compaction: no one\nrepeat-approval: no one`);
  assert.equal((await rf('can', 'create', '--clear')).trim(), 'create: admins only');

  // Canonical series ownership guards membership loss, including a demotion when only the admin role grants visibility.
  await call('POST', '/api/workspaces', JSON.stringify({ name: 'Guarded' }));
  const file = join(tmp, 'people.txt'), b = sessionOf(await login(bob))!;
  writeFileSync(file, `owner ${adminEmail}\nmember ${bob}  # he runs one\n`);
  assert.match(await rf('people', 'Guarded', '--set', file), /^\+ member bob@demo\.test\nsaved$/m);
  const { id: weekly } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: (await named('Guarded')).id, name: 'Weekly' }), b)).json();
  await ran(`/api/instances/${(await (await call('POST', `/api/series/${weekly}`, JSON.stringify({ label: 'one' }), b)).json()).id}`);
  assert.match(await rf('people', 'Guarded'), /^member +bob@demo\.test +# last in [\d-]+ [\d:]+; runs Weekly\/one$/m);
  writeFileSync(file, `owner ${adminEmail}\n`);
  assert.match(await rf('people', 'Guarded', '--set', file, '-n'), /^- member bob@demo\.test$/m);
  await assert.rejects(rf('people', 'Guarded', '--set', file), /hide series from their owners.*Guarded\/Weekly, owned by Bob <bob@demo\.test>/);
  assert.equal((await named('Guarded')).members.length, 1, 'refused, it changed nothing');
  assert.match(await rf('people', 'Guarded', '--set', file, '--force'), /saved/);
  assert.match(await rf('people'), /^user +bob@demo\.test +# last in .*; runs outside them: Guarded\/Weekly$/m);
  await rf('user', 'role', bob, 'admin');
  writeFileSync(file, `user ${bob}\n`);
  await assert.rejects(rf('people', '--set', file), /Guarded\/Weekly, owned by Bob <bob@demo\.test>/);
  assert.match(await rf('people', '--set', file, '--force'), /^bob@demo\.test: admin -> user\nsaved$/m);
});

test('legacy historical runs retain their original executor without guessing an unrecorded initiating act from current ownership', async () => {
  const runs = JSON.parse(await rf('runs', `larkfield/${series}`, '--json'));
  assert.deepEqual(runs[0], { path: `larkfield/${series}/2026-08-23`, run: 1, at: '2026-08-23T23:01:00.000Z', outcome: 'done', seconds: 240, cost: 0.21, runner: 'alex', started: null, error: null, failure: null });
});

test("rf pull on Windows or macOS, whose disks ignore case, skips the second of two files whose names differ only in case, saying so, rather than writing both to one file", async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Cases' }))).json();
  const { id: s } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, name: 'Rec' }))).json();
  const { id } = await (await call('POST', `/api/series/${s}`, JSON.stringify({ label: 'jan', quiet: true }))).json();
  for (const name of ['AR.csv', 'ar.csv']) assert.equal((await call('POST', `/api/instances/${id}/upload?pane=in&quiet&name=${name}`, name)).status, 200);
  const dest = join(tmp, 'pull-cases'), { stdout, stderr } = spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process, 'platform', { value: 'darwin' })",
    join(app, 'src', 'rf-people.ts'), 'pull', 'Cases/Rec/jan/upload/', dest], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(stderr, 'skipped Cases/Rec/jan/upload/ar.csv: this disk takes it for Cases/Rec/jan/upload/AR.csv, which differs only in case\n');
  assert.match(stdout, /fetched 1, /);
  assert.deepEqual(readdirSync(dest), ['AR.csv']);
});

test("rf pull refuses a link where a folder goes, dangling ones too, but follows its destination's and replaces a file's own", async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Pulling' }))).json();
  const { instance } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, single: true }))).json();
  mkdirSync(join(instDir(instance), 'working', 'nested'));
  writeFileSync(join(instDir(instance), 'working', 'nested', 'victim.txt'), 'from the server');
  const outside = join(tmp, 'pull-outside'), missing = join(tmp, 'pull-missing'), path = 'Pulling/Untitled/Untitled/';
  mkdirSync(outside);
  writeFileSync(join(outside, 'victim.txt'), 'local');
  let n = 0;
  for (const [from, folder, target] of [
    [path, 'working/nested', outside], ['Pulling', 'Pulling', outside],
    [path, 'working', missing], [path, 'working', join(outside, 'victim.txt')],
  ]) {
    const dest = join(tmp, `pull-link-${n++}`), link = join(dest, folder);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link);
    for (const flags of [[], ['--delete'], ['-n']]) {
      await assert.rejects(rf('pull', from, dest, ...flags), fails(1, /is a symlink: remove it or pull into another directory\n$/));
      assert.deepEqual(readdirSync(outside), ['victim.txt']);
      assert.equal(readFileSync(join(outside, 'victim.txt'), 'utf8'), 'local');
      assert.ok(!existsSync(missing));
    }
  }
  const dest = join(tmp, 'pull-file-link'), file = join(dest, 'working', 'nested', 'victim.txt');
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(join(outside, 'victim.txt'), file);
  await assert.rejects(rf('pull', path, dest), fails(1, /is a symlink: remove it or pull into another directory\n$/));
  assert.equal(readFileSync(join(outside, 'victim.txt'), 'utf8'), 'local');
  rmSync(file);
  await rf('pull', path, dest);
  assert.equal(readFileSync(file, 'utf8'), 'from the server');
  symlinkSync(dest, join(tmp, 'pull-linked'));
  assert.match(await rf('pull', path, join(tmp, 'pull-linked')), /fetched 0, \d+ up to date/);
});

test("rf pull writes no name git takes for a .git, as a server might list one", async () => {
  const mtime = new Date().toISOString(), names = ['.GIT/config', 'a/.Git/config', 'a/git~1/config', 'ok.txt'];
  const server = (await import('node:http')).createServer((req, res) => res.end(req.url!.startsWith('/api/files') ? JSON.stringify(names.map(n => ({ path: `X/${n}`, size: 1, mtime, text: 'x' }))) : ''));
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const home = join(tmp, 'git-pull-home'), dest = join(tmp, 'git-pull');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 't' }));
  const p = spawn(process.execPath, [join(app, 'src', 'rf-people.ts'), 'pull', 'X/', dest], { env: { ...process.env, HOME: home } });
  let out = '';
  p.stdout.on('data', d => (out += d));
  p.stderr.on('data', d => (out += d));
  await once(p, 'exit');
  server.close();
  assert.deepEqual(readdirSync(dest, { recursive: true }), ['ok.txt'], out);
  assert.equal(out.match(/^skipped X\/.+: it can't be a file's name here$/gm)?.length, 3, out);
});

test("rf pull --delete on Windows or macOS, whose disks ignore case, keeps a file renamed only in case, as it fetched it into the old name", async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Cased' }))).json();
  const { id: s } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, name: 'Rec' }))).json();
  const { id } = await (await call('POST', `/api/series/${s}`, JSON.stringify({ label: 'jan', quiet: true }))).json();
  const pullOn = (platform: string, dest: string) => execFileSync(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process, 'platform', { value: '${platform}' })`,
    join(app, 'src', 'rf-people.ts'), 'pull', '--delete', 'Cased/Rec/', dest], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const [mac, linux] = [join(tmp, 'pull-mac'), join(tmp, 'pull-linux')];
  for (const dest of [mac, linux]) pullOn('linux', dest);
  assert.equal((await call('POST', `/api/instances/${id}/rename?as=Jan`)).status, 200);
  pullOn('darwin', mac);
  pullOn('linux', linux);
  assert.ok(existsSync(join(mac, 'jan', 'log.jsonl')), 'kept where the disk ignores case');
  assert.ok(!existsSync(join(linux, 'jan')), 'deleted where it does not');
});

test("rf alone lists its commands and rf help COMMAND gives one's usage; every read takes --json; a failure is one line, with exit code 1, and a command used wrongly prints its usage, with exit code 2", async () => {
  assert.match(await rf(), /^rf login URL \[TOKEN\] .*\nrf ls \[--mine\] \[--json\] /);
  assert.equal(await rf('--version'), `${JSON.parse(readFileSync(join(app, 'cli', 'package.json'), 'utf8')).version}\n`);
  const wakeHelp = await rf('help', 'wake');
  assert.match(wakeHelp, /^rf wake PATH AT.*\[--check PATH \[--deadline ISO\] \[--max-stale MIN\] \[--backstop-hours H\]\] \| rf wake --cancel ID\n/);
  assert.match(wakeHelp, /AT now, \+<n>m\|h\|d or a date/);
  await assert.rejects(rf('wake'), fails(2, /^rf wake PATH AT [^\n]+\n +AT now/));
  await assert.rejects(rf('comment', 'nowhere/at/all', 'Hello'), fails(1, /^rf: nothing you can see at nowhere\/at\/all\n$/));
  await assert.rejects(rf('wake', '--cancel', 'nosuch'), fails(1, /^rf: DELETE \/api\/wakes\/nosuch: 404 [^\n]+\n$/));
  await assert.rejects(rf('costs', '--by', 'colour'), fails(1, /^rf: --by: workspace, series, person, day or outcome\n$/));
  const rows = JSON.parse(await rf('ls', '--json')), week = rows.find((r: { path: string }) => r.path === `larkfield/${series}/2026-08-30`);
  assert.deepEqual([week.id, week.status, rows.find((r: { path: string }) => r.path === `larkfield/${series}`).id], [await iid(series, '2026-08-30'), 'closed', (await shown(series)).id]);
  assert.ok(JSON.parse(await rf('skills', '--json')).some((s: { id: string }) => s.id === 'tool'));
  assert.deepEqual(Object.keys(JSON.parse(await rf('can', '--json'))), ['publish', 'create', 'keepalive', 'wake-check', 'browser-guard', 'period-close', 'defer-close-compaction', 'repeat-approval']);
  assert.deepEqual(JSON.parse(await rf('brand', '--json')), { text: null, logo: false });
  assert.ok(JSON.parse(await rf('people', '--json')).some((u: { email: string; role: string }) => u.email === adminEmail && u.role === 'admin'));
  assert.ok(JSON.parse(await rf('connections', '--json')).every((c: { name: string; type: string }) => c.name && c.type));
  assert.deepEqual(JSON.parse(await rf('skill', 'versions', 'tool', '--json')).map((v: { version: number }) => v.version), [1, 2, 3, 4]);
});

test('rf comment reports its own seq and note when the first comment renames a task, and --wait on a note returns without a run', async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Commenting' }))).json();
  await call('PUT', `/api/workspaces/${workspace}`, JSON.stringify({ members: [bob] }));
  const { instance } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, single: true }))).json();
  assert.equal(await rf('comment', 'Commenting/Untitled/Untitled', '  From the shell  '), 'commented, seq 2\n');
  const { log } = await json(`/api/instances/${instance}`);
  assert.deepEqual(log.map((e: { op: string }) => e.op), ['create', 'comment', 'rename']);
  const { instance: his } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, single: true }), sessionOf(await login(bob))!)).json();
  await assert.rejects(rf('comment', 'Commenting/Untitled/Untitled', 'A note for Bob', '--wait'), fails(1, /403 only the series owner/));
  const note = (await json(`/api/instances/${his}`)).log;
  assert.deepEqual(note.map((e: { op: string }) => e.op), ['create']);
});

test('rf reads without a pull: waiting, what waits on you; show, an instance, the threads that wait by id and its last run; log, its entries, or those after a seq; and cat, one file', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Reads' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Notes' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'a1' }))).json(), path = 'Reads/Notes/a1';
  await ran(`/api/instances/${id}`);
  await quiet();
  const b = sessionOf(await login(bob))!;
  assert.equal((await postMessage({ instance: id, text: 'Bob notes the rate moved.\nMore below.' }, b)).status, 403);
  const { id: nid } = await (await postMessage({ series: sid, text: 'Bob notes the rate moved.\nMore below.' }, b)).json();
  assert.equal((await postMessage({ instance: id, text: 'Owner check-in.\nMore below.', quiet: true })).status, 200);
  await quiet();
  const { log } = await json(`/api/instances/${id}`, b), note = log.findLast((e: { op: string }) => e.op === 'comment');
  const waiting = async () => JSON.parse(await rf('waiting', '--json')).find((r: any) => r.path === 'Reads/Notes');
  assert.equal(await waiting(), undefined, 'series notes emit no Waiting on you notices');
  assert.match(await rf('comment', 'Reads/Notes'), new RegExp(`^${nid}  [\\d-]+ [\\d:]+  bob@demo\\.test\\n  Bob notes the rate moved\\.$`, 'm'));
  const shown = JSON.parse(await rf('show', path, '--json'));
  assert.deepEqual([shown.id, shown.status, shown.owner, shown.waiting], [id, 'open', adminEmail, []], 'show lists asks, not series notes');
  assert.match(await rf('show', path), new RegExp(`^${path}  open, series owner ${adminEmail}\\nlast run \\d+  \\$0\\.00(  .+)?\\n$`));
  const lines = (await rf('log', path)).trim().split('\n');
  assert.equal(lines.length, log.length);
  assert.match(lines.find(l => l.startsWith(`${note.seq}  `))!, new RegExp(`^${note.seq}  [\\d-]+ [\\d:]+  ${adminEmail}  comment  \\{.*"thread":"${note.thread}".*\\}  Owner check-in\\.$`));
  assert.deepEqual((await rf('log', path, '--since', String(note.seq - 1), '--json')).trim().split('\n').map(l => JSON.parse(l).seq), log.filter((e: { seq: number }) => e.seq >= note.seq).map((e: { seq: number }) => e.seq));
  assert.equal(await rf('cat', 'AGENTS.md'), 'Fiscal months end on the last Saturday.');
  await assert.rejects(rf('cat', path), fails(1, /^rf: Reads\/Notes\/a1 is a folder: rf pull it\n$/));
  await assert.rejects(rf('show', 'Reads/Notes'), fails(1, /^rf: Reads\/Notes is a series: name one of its instances, as rf ls lists them\n$/));
});

test('rf close --as-series closes before promoting: a refused close leaves the task named and single, ready to retry', async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Closing' }))).json();
  await call('PUT', `/api/workspaces/${workspace}`, JSON.stringify({ members: [bob] }));
  const { id, instance } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, single: true }), sessionOf(await login(bob))!)).json();
  const path = 'Closing/Untitled/Untitled';
  await assert.rejects(rf('close', path, '--as-series', 'Monthly'), fails(1, /: 403 only the series owner, bob@demo\.test, can close it/));
  const task = (await named('Closing')).series.find((s: { id: string }) => s.id === id);
  assert.deepEqual([task.name, task.single, task.instances[0].status], ['Untitled', true, 'open']);
  assert.deepEqual((await json(`/api/instances/${instance}`)).log.map((e: { op: string }) => e.op), ['create']);
  assert.match(await rf('series', 'owner', 'Closing/Untitled', adminEmail), /transferred whole series .*consent cleared; starts no run/);
  assert.equal(await rf('close', path, '--as-series', 'Monthly'), `closed ${path}\n`);
  assert.deepEqual((await json(`/api/instances/${instance}`)).log.map((e: { op: string }) => e.op), ['create', 'authority', 'close', 'promote']);
});

test('rf acts as the page does: react, series credentials and ownership, rename, interrupt, approve and reject, close, as a series for a task, abandon and correct', async () => {
  const b = sessionOf(await login(bob))!, rows = async () => JSON.parse(await rf('ls', '--json')) as { path: string; id: string; status?: string; owner?: string }[];
  const shown = JSON.parse(await rf('show', 'Reads/Notes/a1', '--json'));
  const log = (await rf('log', 'Reads/Notes/a1', '--json')).trim().split('\n').map(l => JSON.parse(l)), on = log.findLast(e => e.op === 'comment').thread;
  assert.equal(await rf('react', 'Reads/Notes/a1', on, 'up'), `up on ${on}\n`);
  assert.equal(await rf('react', 'Reads/Notes/a1', 'down'), 'down on Reads/Notes/a1\n');
  assert.deepEqual((await json(`/api/instances/${shown.id}`)).log.filter((e: { op: string }) => e.op === 'react').map((e: { on?: number; up: boolean }) => [e.on, e.up]), [[+on.slice(1), true], [undefined, false]]);
  assert.equal(await rf('comment', 'Reads/Notes/a1', 'We will use the new rate.', '--in', on), `commented, seq ${log.at(-1).seq + 3}\n`);
  for (const [body, why] of [[{ up: 'yes' }, 'up is true, false or null'], [{ on: 1, up: true }, 'no comment at seq 1']] as const) {
    const r = await call('POST', `/api/instances/${shown.id}/react`, JSON.stringify(body));
    assert.deepEqual([r.status, await r.text()], [400, why]);
  }
  assert.match(await rf('series', 'credentials', 'Reads/Notes'), new RegExp(`^Series owner: ${adminEmail}\\nSeries credentials: no credentials; autonomous false\\nyour offers:\\n`));
  await assert.rejects(rf('series', 'credentials', 'Reads/Notes', '--set', 'web:nosuch', '--autonomous', 'false'), fails(1, /^rf: PUT \/api\/series\/\w+\/credentials: 400 logins must be offers of your own logins: \["web:nosuch"\]\n$/));
  assert.equal(await rf('series', 'credentials', 'Reads/Notes', '--clear', '--autonomous', 'false'), 'saved Reads/Notes, series credentials: no credentials; you explicitly consent to agents acting as you; autonomous false\n');
  assert.equal(await rf('rename', 'Reads/Notes/a1', 'a2'), 'renamed Reads/Notes/a1 a2\n');
  assert.equal(await rf('rename', 'Reads/Notes', 'Jots'), 'renamed Reads/Notes Jots\n');
  assert.equal(await rf('rename', 'Reads', 'Readings'), 'renamed Reads Readings\n');
  assert.deepEqual((await rows()).filter(r => r.path.startsWith('Readings/')).map(r => r.path), ['Readings/Jots', 'Readings/Jots/a2']);
  // Unconsented task surfaces missing execution consent in rf show (text + JSON) and rf comment, including post-auto-rename path.
  assert.match(await rf('new', 'task', 'Readings', 'NoConsentTask'), /no execution consent/);
  assert.equal(JSON.parse(await rf('show', 'Readings/NoConsentTask/NoConsentTask', '--json')).consent, false);
  assert.match(await rf('show', 'Readings/NoConsentTask/NoConsentTask'), /no execution consent \(run: rf series credentials 'Readings\/NoConsentTask'\)/);
  assert.match(await rf('comment', 'Readings/NoConsentTask/NoConsentTask', 'Try running', '--wake'), /kept as a note, seq \d+: no run starts because you have no execution consent on this series \(run: rf series credentials 'Readings\/NoConsentTask'\)/);
  assert.match(await rf('new', 'task', 'Readings'), /no execution consent/);
  assert.match(await rf('comment', 'Readings/Untitled/Untitled', 'AutoNamedTask', '--wake'), /rf series credentials 'Readings\/AutoNamedTask'/);
  const { id: sid } = (await rows()).find(r => r.path === 'Readings/Jots')!;
  assert.equal((await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'b1' }), b)).status, 403);
  const { id: his } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'b1', quiet: true }))).json();
  assert.deepEqual([(await json(`/api/instances/${his}`)).log[0].by, (await json(`/api/instances/${his}`)).owner.by], [adminEmail, adminEmail]);
  assert.ok(!(await json(`/api/instances/${his}`)).log.some((e: { op: string }) => e.op === 'run'), 'a collaborator creates content, not execution');
  await rf('comment', 'Readings/Jots/b1', 'Run the new period.', '--wake');
  await ran(`/api/instances/${his}`);
  await quiet();
  await assert.rejects(rf('takeover', 'Readings/Jots/b1'), fails(2, /^rf login URL/));
  assert.equal((await json(`/api/instances/${his}`)).owner.by, adminEmail);
  await assert.rejects(rf('interrupt', 'Readings/Jots/b1'), fails(1, /^rf: POST \/api\/instances\/\w+\/interrupt: 409 no run going\n$/));
  const stop = await call('POST', `/api/instances/${his}/interrupt`, undefined, b);
  assert.deepEqual([stop.status, await stop.text()], [403, `only its series owner, ${adminEmail}, the workspace's owners and admins stop its run`], 'bob sees it, but neither owns the series nor manages its workspace');
  await assert.rejects(rf('approve', 'Readings/Jots/b1', 'c1'), fails(1, /^rf: POST \/api\/messages: 409 c1 is no proposal of the agent's\n$/));
  await assert.rejects(rf('reject', 'Readings/Jots/b1', 'c1', 'No.'), fails(1, /^rf: POST \/api\/messages: 409 c1 is no proposal of the agent's\n$/));
  await assert.rejects(rf('approve', 'Readings/Jots/b1', 'c1', 'Fine.', 'more'), fails(2, /^rf approve PATH cN \[TEXT\]/));
  await assert.rejects(rf('signoff', 'Readings/Jots/b1', 'c1'), fails(2, /^rf login URL/), 'rf approve is the command now');
  const reject = await call('POST', `/api/instances/${his}/signoff`, JSON.stringify({ thread: 'c1', approved: false }));
  assert.deepEqual([reject.status, await reject.text()], [400, 'a sign-off approves; to say no, reject it, on the page or with rf reject'], 'an approve-false legacy signoff does not approve');
  const mine = async () => (JSON.parse(await rf('ls', '--mine', '--json')) as { path: string; status: string; owner: string }[]).map(r => [r.path, r.status, r.owner]);
  assert.equal(await rf('series', 'owner', 'Readings/Jots', bob), `transferred whole series Readings/Jots to ${bob}; all instances change owner, old runs stop, consent cleared; starts no run\n`);
  assert.ok(!(await mine()).some(([path]) => path.startsWith('Readings/Jots/')), 'transfer affects every instance, not just b1');
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: adminEmail }), b)).status, 200);
  assert.deepEqual(JSON.parse(await rf('waiting', '--json')).filter((r: { kind: string }) => r.kind === 'assigned'), [], 'no live instance assignment survives');
  assert.ok((await mine()).every(([, status, owner]) => status === 'open' && owner === adminEmail) && (await mine()).some(([path]) => path === 'Readings/Jots/b1'), 'only open instances of series you own');
  await rf('series', 'credentials', 'Readings/Jots', '--clear', '--autonomous', 'false');
  assert.equal(await rf('close', 'Readings/Jots/a2'), 'closed Readings/Jots/a2\n');
  assert.equal(await rf('react', 'Readings/Jots/a2', 'none'), 'none on Readings/Jots/a2\n', 'a closed instance takes reactions');
  assert.match(await rf('outcome', 'Readings/Jots/a2', 'The rate was a day stale.', '--see', 'b1'), /^recorded outcome on a2, seq \d+\n$/);
  await assert.rejects(rf('outcome', 'Readings/Jots/a2', 'x', '--see', 'zz'), fails(1, /^rf: no instance zz in its series\n$/));
  await assert.rejects(rf('correct', 'Readings/Jots/a2', 'old'), fails(1, /use rf outcome/i));
  await assert.rejects(rf('abandon', 'Readings/Jots/b1'), fails(1, /use rf close/i));
  assert.equal(await rf('close', 'Readings/Jots/b1'), 'closed Readings/Jots/b1\n');
  const { instance } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: (await named('Readings')).id, single: true }))).json();
  assert.equal(await rf('close', 'Readings/Untitled/Untitled', '--as-series', 'Monthly jots'), 'closed Readings/Untitled/Untitled\n');
  const made = (await named('Readings')).series.find((x: { name: string }) => x.name === 'Monthly jots');
  assert.deepEqual([made.single, made.instances.map((i: { id: string; status: string }) => [i.id, i.status])], [false, [[instance, 'closed']]], 'the task became the first instance of the series');
  assert.deepEqual((await rows()).filter(r => r.path.startsWith('Readings/Jots/')).map(r => [r.path, r.status]), [['Readings/Jots/a2', 'closed'], ['Readings/Jots/b1', 'closed']]);
});

test('rf new task refuses an existing task or series name before making anything', async () => {
  const { id: workspace } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Naming' }))).json();
  await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace, name: 'Taken_name' }));
  await rf('new', 'task', 'Naming', 'Taken');
  const before = await named('Naming');
  for (const name of ['Taken', 'Taken_name']) {
    await assert.rejects(rf('new', 'task', 'Naming', name), fails(1, /Taken(_name)? exists\n$/));
    assert.deepEqual(await named('Naming'), before);
  }
  assert.equal(await rf('new', 'task', 'Naming', '--clear'), 'made Naming/Untitled/Untitled, series credentials: no credentials; you explicitly consent to agents acting as you\n');
});

test('rf makes what the page makes: a workspace, a task, named or by its first comment, a series from a task, and its next instance', async () => {
  const status = async (path: string) => JSON.parse(await rf('ls', '--json')).find((r: { path: string }) => r.path === path)?.status;
  assert.equal(await rf('new', 'workspace', 'Making'), 'made Making\n');
  await assert.rejects(rf('new', 'workspace', 'Making'), fails(1, /: 409 the name Making is taken; choose another\n$/));
  assert.equal(await rf('new', 'task', 'Making', '--clear', '--comment', 'Reconcile the bank for October'), 'made Making/Reconcile the bank for October/Reconcile the bank for October, series credentials: no credentials; you explicitly consent to agents acting as you\n');
  assert.equal(await rf('new', 'task', 'Making', 'Lunch', '--clear'), 'made Making/Lunch/Lunch, series credentials: no credentials; you explicitly consent to agents acting as you\n');
  assert.equal(await status('Making/Lunch/Lunch'), 'open');
  assert.equal(await rf('new', 'series', 'Making/Lunch', 'Lunches'), 'made the series Making/Lunches\n');
  await assert.rejects(rf('new', 'instance', 'Making/Lunches/Lunch', '2026-11'), fails(1, /^rf: Making\/Lunches\/Lunch is an instance: name its series\n$/));
  await assert.rejects(rf('new', 'instance', 'Making/Lunches', '2026-11', '--creds', 'web:nosuch'), fails(1, /^rf: instance credentials were removed: use rf series credentials SERIES\n$/));
  assert.equal(await rf('new', 'instance', 'Making/Lunches', '2026-11'), `made Making/Lunches/2026-11; series owner and credentials unchanged; ${adminEmail} starts its runs\n`);
});

test("rf's acts start no run unless --wake: a new instance waits for its first act, and a task's first comment, a comment and an upload are quiet", async () => {
  const path = 'Making/Lunches/2026-11', log = async (p: string) => (await rf('log', p, '--json')).trim().split('\n').map(l => JSON.parse(l));
  const task = await log('Making/Reconcile the bank for October/Reconcile the bank for October');
  assert.deepEqual([task.find(e => e.op === 'comment').quiet, task.some(e => e.op === 'run')], [true, false]);
  assert.deepEqual((await log(path)).map(e => e.op), ['create'], 'no wake');
  await rf('comment', path, 'For the record.');
  const file = join(tmp, 'menu.txt');
  writeFileSync(file, 'soup');
  assert.equal(await rf('upload', path, file), 'uploaded\n');
  await new Promise(r => setTimeout(r, 2500));
  assert.deepEqual((await log(path)).map(e => [e.op, e.quiet]), [['create', undefined], ['comment', true], ['upload', true], ['point', undefined]], 'no run');
  await rf('comment', path, 'Plan the week.', '--wake');
  const { id } = JSON.parse(await rf('ls', '--json')).find((r: { path: string }) => r.path === path);
  assert.equal((await ran(`/api/instances/${id}`)).findLast(e => e.op === 'comment')!.quiet, undefined);
  assert.equal(await rf('new', 'instance', 'Making/Lunches', '2026-12', '--wake'), `made Making/Lunches/2026-12; series owner and credentials unchanged; ${adminEmail} starts its runs\n`);
  assert.deepEqual((await log('Making/Lunches/2026-12')).slice(0, 2).map(e => [e.op, e.from]), [['create', undefined], ['wake', adminEmail]]);
  await quiet();
});

test('rf selects a series ceiling and archives series and workspaces, starts or drops a request, lists your logins, takes offers off them and signs out of them, adds, sets and removes websites, and asks for, approves and revokes grants', async () => {
  const { saveLogin } = await import('../src/logins.ts'), week = new Date(Date.now() + 86_400_000).toISOString(), since = new Date().toISOString();
  saveLogin(adminEmail, { id: 'web:crm', kind: 'website', name: 'CRM', since, offers: [{ id: 'web:crm', name: 'CRM' }], keepalive: week }, 'state');
  saveLogin(adminEmail, { id: 'web:erp', kind: 'website', name: 'ERP', since, offers: [{ id: 'web:erp', name: 'ERP' }], expired: true }, 'state');
  saveLogin(adminEmail, { id: 'wh', kind: 'databricks', name: 'Databricks wh', since, offers: [{ id: 'wh:adb-1.azuredatabricks.net/w1', name: 'Warehouse Finance' }] }, 'token');
  const lunches = async () => (await named('Making')).series.find((x: { name: string }) => x.name === 'Lunches');
  await grantFixtureWebsite('crm', (await named('Making')).id);
  assert.equal(await rf('series', 'credentials', 'Making/Lunches', '--set', 'web:crm', '--autonomous', 'true'), 'saved Making/Lunches, series credentials: web:crm; you explicitly consent to agents acting as you; autonomous true\n');
  assert.deepEqual([(await lunches()).owner, (await lunches()).consent.logins], [adminEmail, ['web:crm']]);
  assert.equal(await rf('series', 'credentials', 'Making/Lunches', '--clear', '--autonomous', 'false'), 'saved Making/Lunches, series credentials: no credentials; you explicitly consent to agents acting as you; autonomous false\n');
  await assert.rejects(rf('series', 'credentials', 'Making/Lunches/2026-11'), fails(1, /^rf: Making\/Lunches\/2026-11 is an instance: name its series\n$/));
  await assert.rejects(rf('share', 'Making/Lunches', 'on'), fails(2, /^rf login URL/));
  assert.equal(await rf('archive', 'Making/Lunches'), 'archived Making/Lunches, its wakes and requests cancelled for good\n');
  assert.equal((await lunches()).archived, true);
  assert.equal(await rf('archive', 'Making/Lunches', '--undo'), 'brought back Making/Lunches\n');
  assert.equal(await rf('archive', 'Making'), 'archived Making, its wakes and requests cancelled for good\n');
  assert.equal((await named('Making')).archived, true);
  await rf('archive', 'Making', '--undo');
  await assert.rejects(rf('request', 'drop', 'nosuch'), fails(1, /: 404 no request nosuch\n$/));
  await assert.rejects(rf('request', 'start', 'nosuch'), fails(1, /: 404 no request nosuch\n$/));
  const listed = await rf('logins');
  assert.match(listed, /^web:crm  CRM  signed in since [\d-]+ [\d:]+, kept alive until [\d-]+ [\d:]+$/m, 'a website offers itself alone, which goes unsaid');
  assert.match(listed, new RegExp(`^web:erp  ERP  expired: sign in again at ${base}/#logins\n`, 'm'));
  assert.match(listed, /^wh  Databricks wh  signed in since [\d-]+ [\d:]+\n  offers wh:adb-1\.azuredatabricks\.net\/w1  Warehouse Finance$/m);
  assert.equal(await rf('logins', 'unoffer', 'web:crm', 'web:crm'), 'web:crm no longer offers web:crm\n');
  assert.deepEqual(JSON.parse(await rf('logins', '--json')).find((l: { id: string }) => l.id === 'web:crm').offers, []);
  await assert.rejects(rf('site', 'hosts', 'add', 'nosuch', 'cdn.example.com'), fails(1, /: 404 no website nosuch in this deployment/));
  assert.equal(await rf('site', 'add', 'gg', 'https://gg.example.com/'), `added gg: people sign in at ${base}/#logins, then rf site ask gg WORKSPACE REASON\n`);
  assert.equal(await rf('site', 'add', 'gg-sso', 'https://gg.example.com/sso', '--header', 'x-bot-token'), `added gg-sso: people sign in at ${base}/#logins, then rf site ask gg-sso WORKSPACE REASON\n`, 'two at one host');
  await assert.rejects(rf('site', 'add', 'gg', 'https://other.example.com/'), fails(1, /: 409 website gg already exists\n$/));
  assert.equal(await rf('site', 'set', 'gg', '--every', '5m'), 'saved\n');
  assert.deepEqual([(await json('/logins/sites')).gg.every, (await json('/logins/sites'))['gg-sso'].header], [5, 'x-bot-token']);
  assert.equal(await rf('site', 'hosts', 'add', 'gg', 'cdn.gg-assets.example.net'), 'gg reaches cdn.gg-assets.example.net\n');
  await assert.rejects(rf('site', 'ask', 'gg', 'Making', 'month-end pulls'), fails(1, /: 409 sign in to gg first/));
  saveLogin(adminEmail, { id: 'web:gg', kind: 'website', name: 'GG', since, offers: [{ id: 'web:gg', name: 'GG' }] }, 'state');
  const request = await rf('site', 'ask', 'gg', 'Making', 'month-end pulls'), own = /^Approved at once, as you're an owner of Making\. Grant (\w+): /.exec(request)![1];
  assert.match(request, /Demo Admin asks that runs in Making use their login to gg — https:\/\/gg\.example\.com\/\. Runs there can do whatever Demo Admin can, including submitting and approving\. Their reason: month-end pulls\. The reason is not an enforced limit\./);
  const record = JSON.parse(readFileSync(join(root, '.rf', 'grants.json'), 'utf8'))[own];
  assert.deepEqual([record.state, record.by, typeof record.decided, 'text' in record], ['approved', adminEmail, 'string', false], 'recorded as their approval is');
  await assert.rejects(rf('site', 'ask', 'gg', 'Making', 'again'), fails(1, /: 409 you've been granted gg in Making already/));
  assert.match(await rf('grants', 'Making'), new RegExp(`^${own}  approved  since .+; approved by admin@demo\\.test Used by 0 runs`, 'm'));
  assert.equal(await rf('grant', 'revoke', own), 'revoked\n');
  // Someone who doesn't own the workspace asks (using the deployment catalog website).
  const making = (await named('Making')).id, b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', `/api/workspaces/${making}`, JSON.stringify({ members: [bob] }))).status, 200);
  saveLogin(bob, { id: 'web:gg', kind: 'website', name: 'GG', since, offers: [{ id: 'web:gg', name: 'GG' }] }, 'state');
  const bobs = await (await call('POST', '/grants', JSON.stringify({ site: 'gg', workspace: making, reason: 'month-end pulls' }), b)).json(), asked = bobs.id;
  assert.equal(bobs.state, 'pending');
  assert.match(bobs.said, /^Asked: it waits on Making's owners, Demo Admin, to approve it\.$/, 'a member asking waits on the workspace owners, never adminOnly escalation');
  const waiting = await rf('waiting');
  assert.match(waiting, new RegExp(`^grant  Making since .+, grant ${asked}: Bob asks that runs in Making`, 'm'));
  assert.match(waiting, /including submitting and approving/);
  const approval = await rf('grant', 'approve', asked, 'fine');
  assert.match(approval, /runs in Making[\s\S]*including submitting and approving[\s\S]*approved/);
  const granted = await rf('grants', 'Making');
  assert.match(granted, new RegExp(`^${asked}  approved  since .+: Bob asks that runs in Making`, 'm'));
  assert.match(granted, /approved by admin@demo\.test: fine[\s\S]*Used by 0 runs, 0 wrote; last use never\./);
  assert.doesNotMatch(granted, /Approving lets|allows hosts/);
  assert.equal(await rf('grant', 'revoke', asked), 'revoked\n');
  assert.ok(!JSON.parse(await rf('logins', '--json')).some((l: { id: string }) => l.id === 'web:gg'), 'with no grant left, the login is signed out');
  assert.equal((await call('PUT', `/api/workspaces/${making}`, JSON.stringify({ members: [] }))).status, 200);
  assert.equal(await rf('site', 'archive', 'gg'), 'archived gg\n');
  assert.equal(await rf('site', 'unarchive', 'gg'), 'unarchived gg\n');
  assert.equal(await rf('site', 'archive', 'gg'), 'archived gg\n');
  await assert.rejects(rf('site', 'archive', 'nosuch'), fails(1, /: 404 no website nosuch in this deployment/));
  await assert.rejects(rf('site', 'add', 'gg'), fails(2, /^rf site add NAME URL /m));
  for (const id of ['web:crm', 'web:erp', 'wh']) assert.equal(await rf('logins', 'signout', id), `signed out of ${id}\n`);
  await assert.rejects(rf('logins', 'signout', 'web:crm'), fails(1, /: 404 you have no login web:crm\n$/));
  assert.equal((await call('PATCH', '/websites/crm', JSON.stringify({ status: 'archived' }))).status, 200);
});

test('the page hears of changes from an event stream, only of instances it can see', async () => {
  const listen = async (cookie: string) => {
    const r = await fetch(base + '/api/events', { headers: { cookie } }), reader = r.body!.getReader(), got: string[] = [];
    (async () => { for (let c; !(c = await reader.read()).done;) got.push(new TextDecoder().decode(c.value)); })().catch(() => {});
    return { got, stop: () => reader.cancel() };
  };
  const b = sessionOf(await login(bob))!, mine = await listen(admin), bobs = await listen(b), path = await at(series, 'talk'), id = path.split('/').pop()!;
  await call('POST', `${path}/comment`, JSON.stringify({ text: 'heard?' }));
  for (let waited = 0; !mine.got.join('').includes(`data: ${id}\n\n`) && waited < 10_000; waited += 100) await new Promise(r => setTimeout(r, 100));
  assert.ok(mine.got.join('').includes(`data: ${id}\n\n`));
  assert.ok(!bobs.got.join('').includes(id), "bob isn't in larkfield");
  const listed = await shown(series), row = listed.instances.find((i: { id: string }) => i.id === id);
  const { seriesNotes, ...sum } = await json(`${path}/summary`);
  assert.deepEqual([Object.keys(sum), sum.id, sum.label, sum.owner], [Object.keys(row), row.id, row.label, row.owner], "the instance's row, as the listing has it");
  assert.deepEqual(seriesNotes, { notes: listed.notes, noteNotices: listed.noteNotices }, "plus its series' note projection");
  assert.equal((await call('GET', `${path}/summary`, undefined, b)).status, 404);
  mine.stop();
  bobs.stop();
});

test('a preview queued while a working file changes is kept under the content the preview read', async () => {
  const id = await iid(series, '2026-08-30'), folder = join(instDir(id), 'working');
  const preview = (name: string) => call('GET', `/preview/${id}/working/${name}`);
  for (const name of ['race-hold-1.csv', 'race-hold-2.csv']) writeFileSync(join(folder, name), name);
  const holds = [preview('race-hold-1.csv'), preview('race-hold-2.csv')];
  let queued: Promise<Response>;
  const path = join(folder, 'race-content.csv'), old = 'value\nold\n', fresh = 'value\nnew\n';
  try {
    for (let n = 0; readdirSync(tmp).filter(f => f.startsWith('holding-')).length < 2 && n < 200; n++) await new Promise(r => setTimeout(r, 25));
    assert.equal(readdirSync(tmp).filter(f => f.startsWith('holding-')).length, 2);
    writeFileSync(path, old);
    queued = preview('race-content.csv');
    let hashed = false;
    for (let n = 0; !hashed && n < 200; n++) {
      await new Promise(r => setTimeout(r, 25));
      hashed = readdirSync(`/proc/${proc.pid}/fd`).some(fd => {
        try {
          return readlinkSync(`/proc/${proc.pid}/fd/${fd}`) === path;
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return false; }
      });
    }
    assert.ok(hashed, 'the queued preview has opened the old bytes');
    await new Promise(r => setTimeout(r, 100));
    writeFileSync(path, fresh);
  } finally {
    writeFileSync(join(tmp, 'release-previews'), '');
    await Promise.all(holds);
  }
  assert.deepEqual((await (await queued!).json()).sheets[0].rows, [['value'], ['new']]);
  mkdirSync(join(instDir(id), 'upload'), { recursive: true });
  writeFileSync(join(instDir(id), 'upload', 'race-content.csv'), old);
  const upload = await call('GET', `/preview/${id}/upload/race-content.csv`);
  assert.deepEqual((await upload.json()).sheets[0].rows, [['value'], ['old']]);
  for (const f of readdirSync(join(root, '.previews'))) rmSync(join(root, '.previews', f));
});

test('the second audit: a bad request line, a bad workbook and a slow body hurt nothing; a token makes tokens for no one', async () => {
  const { connect } = await import('node:net'), { request } = await import('node:http');
  const raw = connect(Number(new URL(base).port), '127.0.0.1');
  raw.end('GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n');
  await Promise.race([once(raw, 'data'), once(raw, 'close')]);
  raw.destroy();
  const bad = join(await dir(series, '2026-08-30'), 'working', 'bad.xlsx');
  writeFileSync(bad, 'not a workbook');
  const preview = async (name: string) => call('GET', `/preview/${await iid(series, '2026-08-30')}/working/${name}`);
  const broken = await preview('bad.xlsx');
  assert.deepEqual([broken.status, await broken.text()], [422, "can't preview bad.xlsx: download it"], 'a plain message, not the sandbox command and a traceback');
  writeFileSync(bad.replace('bad.xlsx', 'fine.csv'), 'month,total\n2026-08,5\n');
  assert.deepEqual((await (await preview('fine.csv')).json()).sheets[0].rows, [['month', 'total'], ['2026-08', '5']]);
  const kept = readdirSync(join(root, '.previews'));
  assert.equal(kept.length, 1, 'a preview is kept, one that failed not');
  writeFileSync(join(root, '.previews', kept[0]), '{"sheets":[{"name":"kept","rows":[],"truncated":false}]}');
  assert.equal((await (await preview('fine.csv')).json()).sheets[0].name, 'kept', 'and the same file previews from it');
  writeFileSync(bad.replace('bad.xlsx', 'environ.csv'), 'a\n');
  assert.equal((await preview('environ.csv')).status, 200);
  assert.doesNotMatch(readFileSync(join(tmp, 'preview-environ'), 'utf8'), /RF_|HOME=/, "the preview's sandbox starts with nothing of the server's environment, whose keys its PID 1 would keep");
  cpSync(join(app, 'test', 'formats.xlsx'), bad.replace('bad.xlsx', 'formats.xlsx'));
  const book = (await (await preview('formats.xlsx')).json()).sheets.map((s: { name: string; at: number; state?: string; rows?: unknown[] }) => [s.name, s.at, s.state, !!s.rows]);
  assert.deepEqual(book, [['Summary', 0, undefined, false], ['Other', 2, undefined, true], ['Hidden', 1, 'hidden', false]], 'its sheets, the hidden after the others, and the one it opens on read');
  const summary = await (await preview('formats.xlsx?sheet=0')).json(), shown = (...at: string[]) => at.map(k => summary.look[k].t);
  assert.deepEqual(shown('1,1', '1,2', '1,3', '1,4', '2,1', '2,3', '2,4'), ['1,234,567.89', '25.6%', '(1,500.50)', '30-Aug-26 2:05 PM', ' - ', '3K', '2026-09-30'], 'as its number formats show it');
  assert.deepEqual([summary.look['0,0'], summary.look['0,1'], summary.look['0,2'], summary.look['1,4'].r], [{ b: true }, { bg: '#FFFF00' }, { bg: '#B9CDE5' }, true], 'bold, fills, a theme colour tinted, and dates to the right');
  assert.deepEqual([summary.rows[3], summary.merged, summary.hidden, summary.widths['0']], [[{ f: '=SUM(B2:B3)' }], [[4, 0, 4, 2]], { rows: [2], cols: [3] }, 20]);
  rmSync(bad.replace('bad.xlsx', 'formats.xlsx'));
  cpSync(join(app, 'test', 'mail.eml'), bad.replace('bad.xlsx', 'mail.eml'));
  const mail = (await (await preview('mail.eml')).json()).email;
  assert.deepEqual([mail.headers.Subject, mail.attachments], ['Aging', [{ name: 'book.xlsx', k: 1 }, { name: 'message.eml', k: 2 }]], 'its attachments, not the image it shows');
  assert.match(mail.html, /<img src="data:image\/png;base64,[^"]+"\/><img\/>/, 'its own image inline, a remote one gone');
  assert.doesNotMatch(mail.html, /script|onload|javascript:|evil\.test|<form|<input/i);
  assert.equal((await (await preview('mail.eml?attachment=1&sheet=1')).json()).name, 'Hidden', "an attachment's own sheet");
  assert.equal((await (await preview('mail.eml?attachment=2')).json()).email.text, 'inner body\n', 'and a message within');
  rmSync(bad.replace('bad.xlsx', 'mail.eml'));
  const htmlSample = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.test/"><script>alert(1)</script></head><body onload="x()"><p onclick="y()">Hello <b>world</b></p><a href="javascript:alert(1)">bad</a><a href="https://ok.test/">ok</a><img src="https://evil.test/track.png"><img src="data:image/png;base64,iVBORw0KGgo="><form action="https://evil.test"><input name="q"></form></body></html>';
  for (const name of ['draft.html', 'summary.htm']) {
    writeFileSync(bad.replace('bad.xlsx', name), htmlSample);
    const out = (await (await preview(name)).json()).html;
    assert.match(out, /Hello <b>world<\/b>/);
    assert.match(out, /<a href="https:\/\/ok\.test\/">ok<\/a>/);
    assert.match(out, /<img src="data:image\/png;base64,iVBORw0KGgo="\/>/);
    assert.doesNotMatch(out, /<script|<meta|<base|onload|onclick|javascript:|evil\.test|<form|<input/i);
    rmSync(bad.replace('bad.xlsx', name));
  }
  cpSync(join(app, 'test', 'pack.pdf'), bad.replace('bad.xlsx', 'pack.pdf'));
  const pack = (await (await preview('pack.pdf')).json()).pdf;
  assert.deepEqual([pack.pages, Object.keys(pack.shown)], [3, ['1']], 'its pages, the first shown');
  assert.match((await (await preview('pack.pdf?page=3')).json()).image, /^data:image\/png;base64,/, 'and another as asked');
  rmSync(bad.replace('bad.xlsx', 'pack.pdf'));
  cpSync(join(app, 'test', 'pack.docx'), bad.replace('bad.xlsx', 'pack.docx'));
  assert.deepEqual((await (await preview('pack.docx')).json()).doc, [{ h: 1, text: 'Aging pack' }, { p: 'The aging as of August.' }, { li: 'Receivables over 90 days', level: 0 },
    { li: 'Disputed items', level: 0 }, { h: 2, text: 'Totals' }, { table: [['Bucket', 'Amount'], ['90+', '1,234']] }], 'a document, as headings, paragraphs, list items and tables');
  const layout = (await (await preview('pack.docx?layout=1')).json()).pdf;
  assert.deepEqual([layout.pages, Object.keys(layout.shown)], [1, ['1']], 'and as LibreOffice lays it out');
  rmSync(bad.replace('bad.xlsx', 'pack.docx'));
  writeFileSync(bad.replace('bad.xlsx', 'gb.csv'), Buffer.from('d4c2b7dd3bbacfbcc60a323032362d30383b350a', 'hex'));
  assert.deepEqual((await (await preview('gb.csv')).json()).sheets[0].rows, [['月份', '合计'], ['2026-08', '5']], 'a CSV in GB18030, by semicolons');
  rmSync(bad.replace('bad.xlsx', 'gb.csv'));
  truncateSync(bad, 100e6 + 1);
  const big = await preview('bad.xlsx');
  assert.deepEqual([big.status, await big.text()], [413, 'bad.xlsx is over 100 MB, too big to preview: download it']);
  rmSync(bad);
  rmSync(bad.replace('bad.xlsx', 'fine.csv'));
  assert.equal((await call('GET', '/me')).status, 200, 'the server is still up');

  const b = sessionOf(await login(bob))!, { token } = await (await call('POST', '/tokens', JSON.stringify({ name: 'mine', days: 7 }))).json();
  const r = await fetch(base + '/tokens', { method: 'POST', headers: { cookie: b, authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'mixed', days: 7 }) });
  assert.equal(r.status, 200);
  assert.ok((await json('/tokens', b)).some((x: { name: string }) => x.name === 'mixed'), "made as the session's person");
  assert.ok(!(await json('/tokens')).some((x: { name: string }) => x.name === 'mixed'));

  const [lark, other] = [await named('larkfield'), (await workspaces()).find((w: { name: string; manage: boolean }) => w.name !== 'larkfield' && w.manage)];
  const slow = request(`${base}/api/workspaces/${lark.id}`, { method: 'PUT', headers: { cookie: admin }, agent: false }), done = once(slow, 'response');
  slow.write('{"agents": ');
  await new Promise(ok => setTimeout(ok, 200));
  assert.equal((await call('PUT', `/api/workspaces/${other.id}`, JSON.stringify({ archived: true }))).status, 200);
  slow.end('"held open"}');
  const [answered] = await done;
  answered.resume();
  assert.equal(answered.statusCode, 200);
  assert.ok((await workspaces()).find((w: { id: string }) => w.id === other.id).archived, 'the change made meanwhile stays');
  assert.equal((await named('larkfield')).agents, 'held open');
  await call('PUT', `/api/workspaces/${other.id}`, JSON.stringify({ archived: false }));
  await call('PUT', `/api/workspaces/${lark.id}`, JSON.stringify({ agents: lark.agents }));
});

test("an instance is new to a person while it has others' or the agent's news they haven't viewed; their own acts aren't news", async () => {
  const { id } = await named('larkfield'), b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', `/api/workspaces/${id}`, JSON.stringify({ owners: [adminEmail], members: [bob], force: true }))).status, 200);
  const path = `/api/instances/${(await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: id, single: true }), b)).json()).instance}`;
  const unread = async (cookie = admin) => (await json(`${path}/summary`, cookie)).unread;
  await json(path, admin);
  assert.equal(await unread(admin), false);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'blocked non-owner' }))).status, 403);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'have a look', quiet: true }), b)).status, 200);
  assert.deepEqual([await unread(), await unread(b)], [true, false], "bob's comment is news to admin, not to bob");
  await json(path);
  assert.equal(await unread(), false, 'viewing it marks it seen');
  assert.equal((await call('PUT', `/api/workspaces/${id}`, JSON.stringify({ owners: [], members: [], force: true }))).status, 200);
});

test("rf login without a token signs in through the browser: the person allows rf's request on the page, matching its code, and rf collects a 30-day token", async () => {
  const home = join(tmp, 'browser-login-home');
  mkdirSync(home);
  // No opener on PATH, so the test opens no browser; rf prints the link all the same.
  const p = spawn(process.execPath, [join(app, 'src', 'rf-people.ts'), 'login', base], { env: { HOME: home, PATH: dirname(process.execPath) } });
  let out = '';
  p.stdout.on('data', d => (out += d));
  while (!/code ([A-Z]{4}-[A-Z]{4})/.test(out)) await new Promise(r => setTimeout(r, 50));
  const code = /code ([A-Z]{4}-[A-Z]{4})/.exec(out)![1];
  assert.match(out, new RegExp(`Open ${base}/cli\nand type the code ${code} there`), 'the link carries no code');
  assert.equal((await fetch(`${base}/cli`)).status, 200, 'not signed in, the page offers to sign in');
  assert.match(await (await call('GET', `/cli?code=${code}`)).text(), /Type the code rf shows you.+Anyone who asks you to type theirs/s, "a code in a link is no code typed");
  const typed = await fetch(`${base}/cli`, { method: 'POST', body: new URLSearchParams({ code: code.toLowerCase().replace('-', ' ') }), headers: { cookie: admin, 'sec-fetch-site': 'same-origin' } });
  const typedHtml = await typed.text();
  assert.match(typedHtml, new RegExp(`rf on .+, asking from [0-9a-f.:]+ under a min ago, asks to act as you, ${adminEmail}, for 30 days`, 's'), 'typed, in any case and spacing, it says where the request came from');
  const csrf = /name="csrf" value="([^"]+)"/.exec(typedHtml)?.[1] ?? '';
  assert.ok(csrf.length > 10, 'confirmation form carries a CSRF token');
  const allow = await fetch(`${base}/cli`, { method: 'POST', body: new URLSearchParams({ code, csrf, allow: 'yes' }), headers: { cookie: admin, 'sec-fetch-site': 'same-origin' } });
  assert.match(await allow.text(), /is signed in as you/);
  await once(p, 'exit');
  assert.match(out, new RegExp(`signed in as ${adminEmail}`));
  assert.ok((await json('/tokens')).some((t: { name: string }) => t.name.startsWith('rf on ')), 'the token shows under Tokens');
  const { id } = await (await fetch(`${base}/auth/cli`, { method: 'POST', body: '{}' })).json();
  assert.equal((await fetch(`${base}/auth/cli/poll`, { method: 'POST', body: JSON.stringify({ id }) })).status, 202);
  assert.equal((await fetch(`${base}/auth/cli/poll`, { method: 'POST', body: JSON.stringify({ id: 'made-up' }) })).status, 410);
  for (const path of ['/auth/cli', '/auth/cli/poll']) assert.equal((await fetch(`${base}${path}`, { method: 'POST', body: ' '.repeat(65_537) })).status, 413, `${path} takes 64 KB at most`);
});

test('merging a workspace deletes proposals into it, including one whose proposer no longer manages its workspace', async () => {
  const b = sessionOf(await login(bob))!;
  const make = async (name: string) => (await (await call('POST', '/api/workspaces', JSON.stringify({ name }))).json()).id;
  const from = await make('Lapsed source'), target = await make('Lapsed target'), into = await make('Lapsed survivor');
  const owners = (owners: string[]) => call('PUT', `/api/workspaces/${from}`, JSON.stringify({ owners }));
  assert.equal((await owners([bob])).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${target}`, JSON.stringify({ members: [bob] }))).status, 200);
  assert.equal((await call('PUT', `/api/proposals/${from}`, JSON.stringify({ kind: 'merge', to: target }), b)).status, 200);
  assert.equal((await owners([])).status, 200);
  assert.equal((await call('PUT', `/api/proposals/${target}`, JSON.stringify({ kind: 'merge', to: into }))).status, 200);
  assert.equal((await call('POST', `/api/proposals/${target}`, JSON.stringify({ owners: [], members: [] }))).status, 200);
  assert.equal((await owners([bob])).status, 200);
  assert.equal((await call('GET', '/api')).status, 200);
  assert.equal((await call('GET', '/api/status')).status, 200);
  assert.equal((await named('Lapsed source')).proposal, null);
  assert.equal(readFixtureTree(root).workspaces[from].proposal, undefined);
});

test("a workspace's owners propose to merge it into another or move a series there, whose owners accept or decline within a week; what moves keeps its ids, and both sides hear of it", async () => {
  const b = sessionOf(await login(bob))!;
  const make = async (name: string) => (await (await call('POST', '/api/workspaces', JSON.stringify({ name }))).json()).id as string;
  const put = (ws: string, body: object) => call('PUT', `/api/workspaces/${ws}`, JSON.stringify(body));
  const add = async (ws: string, name: string, cookie = admin) => (await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: true, workspace: ws, name }), cookie)).json()).id as string;
  const propose = (body: object, cookie = admin) => call('PUT', `/api/proposals/${from}`, JSON.stringify(body), cookie);
  const accept = (body: object, cookie = admin) => call('POST', `/api/proposals/${from}`, JSON.stringify(body), cookie);
  const listed = async (ws: string, cookie = admin) => (await workspaces(cookie)).find((w: { id: string }) => w.id === ws);
  const from = await make('Moves A'), into = await make('Moves B');
  await put(from, { owners: [bob], members: [], agents: 'Fiscal months end on Saturdays.\n' });
  await put(into, { agents: 'Amounts in HKD.\n' });
  const rec = await add(from, 'Rec', b), aging = await add(from, 'Aging', b);
  await add(into, 'Rec');
  const { id: inst } = await (await call('POST', `/api/series/${rec}`, JSON.stringify({ label: 'w1' }), b)).json();
  const { id: other } = await (await call('POST', `/api/series/${aging}`, JSON.stringify({ label: 'w1' }), b)).json();
  const authorityBefore = (await listed(from)).series.find((s: { id: string }) => s.id === rec).epoch;
  const { id: wake } = await (await call('PUT', `/api/wakes/${rec}`, JSON.stringify({ at: '+1d', label: 'w2' }), b)).json();
  await quiet();
  const history = (await json('/api/runs')).find((r: { path: string }) => r.path === 'Moves A/Rec/w1');
  const beforeMove = await json(`/api/instances/${inst}`), cause = beforeMove.log.find((e: { op: string }) => e.op === 'wake');
  assert.deepEqual([history.runner, history.initiator, history.provenance.cause, history.started], [bob, bob, cause.seq, { op: 'wake', by: bob }]);

  assert.equal((await propose({ kind: 'move', series: rec, to: into }, b)).status, 404, 'into a workspace its proposer sees');
  await put(into, { members: [bob] });
  assert.equal((await propose({ kind: 'move', series: 'nope', to: into }, b)).status, 400);
  assert.equal((await propose({ kind: 'move', series: rec, to: into }, b)).status, 200);
  const twice = await propose({ kind: 'merge', to: into }, b);
  assert.deepEqual([twice.status, await twice.text()], [409, "Moves A has a proposal open, into Moves B: until it's accepted, declined or withdrawn, or lapses a week on, neither takes another"]);
  assert.equal((await accept({ owners: [], members: [] }, b)).status, 403, "the other workspace's managers accept it");
  assert.deepEqual({ ...(await listed(into)).proposal, at: undefined }, { id: from, into, kind: 'move', from: 'Moves A', to: 'Moves B', series: 'Rec', by: bob, at: undefined });
  const t = readFixtureTree(root);
  t.workspaces[from].proposal.at = new Date(Date.now() - 8 * 86400e3).toISOString();
  writeFixtureTree(root, t);
  assert.deepEqual([(await listed(from)).proposal, (await call('DELETE', `/api/proposals/${from}`)).status], [null, 404], 'a week on, it lapses');

  await put(into, { members: [], archived: true });
  assert.equal((await propose({ kind: 'move', series: rec, to: into })).status, 409, 'none into an archived workspace');
  await put(into, { archived: false });
  assert.equal((await propose({ kind: 'move', series: rec, to: into })).status, 200);
  const shown = await json(`/api/proposals/${from}`);
  assert.deepEqual([shown.series, shown.people], [[{ id: rec, from: 'Moves A/Rec', to: 'Moves B/Rec 2' }], [bob]], 'renamed where the name is taken; who runs it but is not in B');
  assert.equal((await call('DELETE', `/api/proposals/${from}`)).status, 200, 'declined');
  await propose({ kind: 'move', series: rec, to: into });
  assert.equal((await accept({ owners: [], members: [] })).status, 200);
  const moved = (await listed(into)).series.find((s: { id: string }) => s.id === rec);
  assert.deepEqual([moved.name, moved.owner, moved.consent, moved.wakes.map((k: { id: string }) => k.id)], ['Rec 2', bob, null, [wake]], 'ownership and wake provenance survive; workspace-bound consent does not');
  assert.ok(moved.epoch > authorityBefore, 'the old schedule snapshot is retired by the move');
  assert.deepEqual((await json('/api/runs')).find((r: { path: string }) => r.path === 'Moves B/Rec 2/w1'), { ...history, path: 'Moves B/Rec 2/w1' }, 'moving invalidates current consent, not the persisted historical initiating act');
  const { log } = await json(`/api/instances/${inst}`);
  assert.deepEqual({ ...log.at(-1), seq: 0, at: '' }, { seq: 0, at: '', by: adminEmail, op: 'move', from: 'Moves A/Rec', to: 'Moves B/Rec 2' });
  assert.equal((await call('GET', `/api/instances/${inst}`, undefined, b)).status, 404, 'left out, bob no longer sees it');
  assert.deepEqual((await listed(from, b)).moved.map((m: { name: string; to: string }) => `${m.name} moved to ${m.to}`), ['Rec moved to Moves B/Rec 2']);

  assert.equal((await propose({ kind: 'merge', to: into })).status, 200);
  assert.equal((await call('DELETE', `/api/proposals/${from}`, undefined, b)).status, 200, "withdrawn by the merged workspace's owner");
  await put(into, { members: [bob] });
  assert.equal((await propose({ kind: 'merge', to: into }, b)).status, 200);
  await put(from, { owners: [], members: [bob] });
  assert.deepEqual([(await listed(into)).proposal, (await accept({ owners: [], members: [] })).status], [null, 404], 'open only while its proposer manages the workspace');
  assert.equal((await propose({ kind: 'merge', to: into })).status, 200);
  const late = await add(from, 'Late'), merging = await json(`/api/proposals/${from}`);
  assert.deepEqual([merging.series.filter((s: { since?: true }) => s.since).map((s: { id: string }) => s.id), merging.agents], [[late], 'Fiscal months end on Saturdays.\n'], 'a series made since it was proposed, and the AGENTS.md it adds, shown to the one accepting');
  assert.deepEqual((await json('/api/status')).proposals.map((p: { kind: string; from: string; to: string; by: string }) => [p.kind, p.from, p.to, p.by]), [['merge', 'Moves A', 'Moves B', adminEmail]]);
  await json(`/api/instances/${other}`);
  await json(`/api/instances/${other}`, b);
  const grantsFile = join(root, '.rf', 'grants.json'), had = existsSync(grantsFile) ? JSON.parse(readFileSync(grantsFile, 'utf8')) : {};
  writeFileSync(grantsFile, JSON.stringify({ ...had, gm: { workspace: from, person: bob, site: 'gone', reason: 'r', at: '', state: 'denied' } }));
  assert.equal((await accept({ owners: [bob], members: [] })).status, 200);
  assert.deepEqual([(await call('GET', '/api', undefined, b)).status, 'gm' in JSON.parse(readFileSync(grantsFile, 'utf8'))], [200, false], "its grants go with it, so no one's listing meets a workspace that's gone");
  const merged = await listed(into, b);
  assert.deepEqual([merged.owners, merged.members, merged.series.map((s: { name: string }) => s.name), merged.agents],
    [[adminEmail, bob], [], ['Aging', 'Late', 'Rec', 'Rec 2'], 'Amounts in HKD.\n\n## Moves A\n\nFiscal months end on Saturdays.\n']);
  assert.deepEqual([await listed(from), existsSync(join(root, 'agents', `${from}.md`))], [undefined, false], 'the merged workspace is gone, its AGENTS.md with it');
  const unread = async (cookie: string) => (await listed(into, cookie)).series.find((s: { id: string }) => s.id === aging).instances[0].unread;
  assert.deepEqual([await unread(b), await unread(admin)], [true, false], 'new to everyone but who accepted');
  const empty = await make('Moves C'), reader = await make('Moves D');
  for (const [source, to] of [[empty, reader], [reader, empty]]) assert.equal((await call('PUT', `/api/workspaces/${source}/readers/${to}`)).status, 200);
  assert.equal((await call('PUT', `/api/proposals/${empty}`, JSON.stringify({ kind: 'merge', to: into }))).status, 200);
  assert.equal((await call('POST', `/api/proposals/${empty}`, JSON.stringify({ owners: [], members: [] }))).status, 200, 'a workspace with no series merges too');
  assert.deepEqual([(await listed(reader)).reads, (await listed(reader)).readers, (await listed(into)).reads], [[], [], []], "the merged workspace's links go, both ways");
});

test("a skill push's files stay out of the system's log", async () => {
  const files = { 'SKILL.md': Buffer.from('---\nname: audit\ndescription: Audit\n---\nPrivate instructions\n').toString('base64'), 'scripts/read.py': Buffer.from('print("private script")\n').toString('base64') };
  assert.equal((await call('POST', '/skills/audit/versions', JSON.stringify({ files }))).status, 200);
  // The act is logged as the response finishes, so it may land a moment after the response arrives.
  let logged = '', act;
  for (let i = 0; !act; i++) {
    if (i) await new Promise(r => setTimeout(r, 50));
    assert.ok(i < 100, 'the skill push was never logged');
    logged = readFileSync(join(root, '.rf/log.jsonl'), 'utf8');
    act = logged.trim().split('\n').map(l => JSON.parse(l)).findLast(a => a.path === '/skills/audit/versions');
  }
  assert.deepEqual(act.body, {});
  for (const data of Object.values(files)) assert.ok(!logged.includes(data));
  assert.deepEqual(await json('/skills/audit/versions/1'), files);
});

test("what a person changes beyond an instance is an act of theirs in the system's log, once it's done, its secrets and files' contents left out", async () => {
  const acts = () => readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const before = acts().length;
  assert.equal((await call('POST', '/api/workspaces', JSON.stringify({ name: 'Logged' }))).status, 200);
  assert.equal((await call('POST', '/api/workspaces', JSON.stringify({ name: '' }))).status, 400);
  assert.equal((await call('PUT', '/brand', JSON.stringify({ text: 'Logged', logo: { name: 'l.png', data: 'iVBORw0KGgo=' } }))).status, 200);
  assert.equal((await call('PUT', '/brand', JSON.stringify({ clear: true }))).status, 200);
  for (let i = 0; i < 100 && acts().length < before + 3; i++) await new Promise(ok => setTimeout(ok, 10));
  assert.deepEqual(acts().slice(before).map(a => [a.seq, a.by, a.method, a.path, a.body]), [
    [before + 1, adminEmail, 'POST', '/api/workspaces', { name: 'Logged' }],
    [before + 2, adminEmail, 'PUT', '/brand', { text: 'Logged', logo: { name: 'l.png' } }],
    [before + 3, adminEmail, 'PUT', '/brand', { clear: true }],
  ], 'one refused is no act');
});

test('admins keep the hosts runs may reach beyond the sandbox\'s own list, with rf egress', async () => {
  assert.equal(await rf('egress', 'add', 'api.example.com'), 'api.example.com\n');
  assert.equal(await rf('egress', 'add', '*.example.org'), 'api.example.com\n*.example.org\n');
  assert.equal(await rf('egress', 'remove', 'api.example.com'), '*.example.org\n');
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.rf', 'egress.json'), 'utf8')), ['*.example.org']);
  const bad = await call('PUT', '/egress', JSON.stringify({ hosts: ['bad host'] }));
  assert.deepEqual([bad.status, await bad.text()], [400, 'hosts: names such as pypi.org or *.example.com, not ["bad host"]']);
  assert.equal((await call('PUT', '/egress', JSON.stringify({ hosts: [] }), sessionOf(await login(bob))!)).status, 403, 'admins alone');
  assert.equal(await rf('egress', 'remove', '*.example.org'), '\n');
});

test("admins see the hosts at internal addresses they let every website reach, with who let each and when, and add or remove them with rf internal", async () => {
  assert.equal(await rf('internal'), 'none: an admin adds an exact internal host with rf internal add HOST\n');
  assert.match(await rf('internal', 'add', 'erp.corp.test'), /^erp\.corp\.test /);
  assert.match(await rf('internal', 'add', '10.1.2.3'), /^erp\.corp\.test /);
  const lines = (await rf('internal')).trim().split('\n');
  assert.deepEqual(lines.map(l => l.split(/\s+/)[0]), ['erp.corp.test', '10.1.2.3']);
  assert.ok(lines.every(l => l.trim().endsWith(adminEmail)), lines.join('\n'));
  assert.deepEqual(Object.keys(JSON.parse(await rf('internal', '--json'))), ['erp.corp.test', '10.1.2.3']);
  assert.equal((await call('GET', '/internal', undefined, sessionOf(await login(bob))!)).status, 403, 'admins alone');
  assert.equal((await call('POST', '/internal', JSON.stringify({ host: '*.corp.test' }))).status, 400, 'exact hostnames only');
  await assert.rejects(rf('internal', 'remove', 'other.corp.test'), fails(1, /other\.corp\.test isn't one admins let websites reach: they are erp\.corp\.test, 10\.1\.2\.3/));
  assert.match(await rf('internal', 'remove', 'erp.corp.test'), /^10\.1\.2\.3 /);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, '.rf', 'internal.json'), 'utf8'))), ['10.1.2.3']);
  const act = readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).findLast(a => a.op === 'internal');
  assert.deepEqual([act.by, act.hosts, act.let], [adminEmail, ['erp.corp.test'], false]);
  await rf('internal', 'remove', '10.1.2.3');
});

test("whoever manages a workspace deletes an instance, in any status, once: all the server holds of it goes but its place, shown as deleted, by whom and when, and what it cost still counts", async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Purge' }))).json(), b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Payroll' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-11-07', quiet: true }))).json(), path = `/api/instances/${id}`;
  const bytes = 'name,pay\nann,100\n';
  assert.equal((await call('POST', `${path}/upload?name=salaries.csv&quiet`, bytes)).status, 200);
  assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'The password is hunter2.' }))).status, 200);
  await ran(path);
  await quiet();
  assert.equal((await call('GET', `/preview/${id}/upload/salaries.csv`)).status, 200);
  const kept = join(root, '.previews', `${id}-${createHash('sha256').update(`salaries.csv\n\n${bytes}`).digest('hex')}`);
  assert.ok(existsSync(kept), 'a preview kept of its file');
  assert.equal((await call('PUT', `/api/wakes/${id}`, JSON.stringify({ at: '+1d' }))).status, 200);
  assert.equal((await call('PUT', `/api/wakes/${sid}`, JSON.stringify({ at: '+1d', label: '2026-11-07' }))).status, 200);
  const before = readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').length;

  assert.equal((await call('POST', `${path}/delete`, '{}', b)).status, 403, "a member doesn't delete; its owners and admins do");
  await assert.rejects(rf('delete', 'Purge/Payroll/2026-11-07'), fails(1, /can't be undone.*Confirm with --yes\n$/s), 'rf asks once, saying it cannot be undone');
  assert.equal(await rf('delete', 'Purge/Payroll/2026-11-07', '--yes'), 'deleted Purge/Payroll/2026-11-07\n');

  const delDir = join(root, 'series', sid, 'deleted', id);
  assert.deepEqual(readdirSync(delDir).sort(), ['instance.json', 'log.jsonl', 'screen.json'], 'upload/, working/, session/, names.tsv and .git/ go');
  assert.ok(!existsSync(join(root, 'series', sid, 'content', '2026-11-07')), 'content/<label> is removed on delete');
  assert.ok(!existsSync(kept), 'its previews go');
  const { doc, log } = await json(path);
  assert.deepEqual(doc, { rev: doc.rev, status: 'deleted', items: [] });
  assert.equal(log.length, 1, 'its log holds the delete entry alone');
  assert.deepEqual([log[0].op, log[0].by, log[0].runs.map((r: { runner: string }) => r.runner)], ['delete', adminEmail, [adminEmail]]);
  assert.doesNotMatch(readFileSync(join(delDir, 'log.jsonl'), 'utf8'), /hunter2|salaries/);
  const listed = (await workspaces()).find((w: { id: string }) => w.id === ws).series[0].instances[0];
  assert.deepEqual([listed.label, listed.status, listed.deleted.by], ['2026-11-07', 'deleted', adminEmail], 'its place, shown as deleted, by whom');
  assert.ok((await json('/api/runs')).some((r: { path: string }) => r.path === 'Purge/Payroll/2026-11-07'), 'its runs still count');
  assert.deepEqual(Object.values(JSON.parse(readFileSync(join(root, '.rf', 'wakes.json'), 'utf8')).pending).filter((k: { target: string }) => [id, sid].includes(k.target)), [], 'its wakes go, and its series\' for its label');
  const act = readFileSync(join(root, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').slice(before).map(l => JSON.parse(l)).findLast(e => e.path === `${path}/delete`);
  assert.deepEqual([act.by, act.path, act.deleted], [adminEmail, `${path}/delete`, 'Purge/Payroll/2026-11-07'], "the system's log records it");

  for (const action of ['delete', 'rename?as=x', 'react', 'comment', 'upload?name=y.csv'])
    assert.equal((await call('POST', `${path}/${action}`, action === 'react' ? JSON.stringify({ up: true }) : '{}')).status, 409, action);
  assert.equal((await call('GET', `/files/${id}/upload/salaries.csv`)).status, 404);
  assert.match(await rf('ls'), /^Purge\/Payroll\/2026-11-07  deleted by admin@demo\.test /m);
  assert.match(await rf('show', 'Purge/Payroll/2026-11-07'), /^Purge\/Payroll\/2026-11-07  deleted by admin@demo\.test /);
  assert.deepEqual(JSON.parse(await rf('show', 'Purge/Payroll/2026-11-07', '--json')).deleted, listed.deleted);
  assert.match(await rf('activity', 'Purge/Payroll'), /admin@demo\.test  deletes it/);
  // In Storage v2, a deleted instance's label can be reused by both new instances and series wakes (M1).
  assert.equal((await call('PUT', `/api/wakes/${sid}`, JSON.stringify({ at: '+1d', label: '2026-11-07' }))).status, 200, 'deleted label can be scheduled again');
  assert.equal((await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-11-07', quiet: true }))).status, 200, 'deleted label can be reused');
});

test('deleting during a preview discards its answer and cached bytes, without removing another instance\'s copy', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'Preview deletion' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Files' }))).json();
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'gone', quiet: true }))).json();
  const { id: other } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'kept', quiet: true }))).json();
  for (const i of [id, other]) assert.equal((await call('POST', `/api/instances/${i}/upload?name=same.csv&quiet`, 'secret\n1\n')).status, 200);
  for (const i of [id, other]) assert.equal((await call('GET', `/preview/${i}/upload/same.csv`)).status, 200);
  rmSync(join(tmp, 'release-previews'));
  for (const f of readdirSync(tmp).filter(f => f.startsWith('holding-'))) rmSync(join(tmp, f));
  assert.equal((await call('POST', `/api/instances/${id}/upload?name=race-hold-delete.csv&quiet`, 'secret\n2\n')).status, 200);
  const preview = call('GET', `/preview/${id}/upload/race-hold-delete.csv`);
  try {
    for (let n = 0; !readdirSync(tmp).some(f => f.startsWith('holding-')) && n < 200; n++) await new Promise(r => setTimeout(r, 25));
    assert.ok(readdirSync(tmp).some(f => f.startsWith('holding-')));
    assert.equal((await call('POST', `/api/instances/${id}/delete`, '{}')).status, 200);
  } finally {
    writeFileSync(join(tmp, 'release-previews'), '');
  }
  assert.equal((await preview).status, 404);
  const cache = readdirSync(join(root, '.previews'));
  assert.ok(!cache.some(f => f.startsWith(id + '-')));
  assert.ok(cache.some(f => f.startsWith(other + '-')));
  assert.equal((await call('GET', `/preview/${other}/upload/same.csv`)).status, 200);
  const pulled = join(tmp, 'deleted-pull');
  mkdirSync(join(pulled, 'gone'), { recursive: true });
  writeFileSync(join(pulled, 'gone', 'secret'), 'local copy');
  await rf('pull', 'Preview deletion/Files/', pulled, '--delete');
  assert.ok(!existsSync(join(pulled, 'gone', 'secret')));
  assert.equal((await call('POST', `/api/instances/${other}/delete`, '{}')).status, 200);
  await rf('pull', 'Preview deletion/Files/', pulled, '--delete');
  assert.ok(!existsSync(join(pulled, 'kept', 'upload', 'same.csv')));
});

test('a workspace owner deletes open and closed instances in archives, while all other changes remain refused', async () => {
  const b = sessionOf(await login(bob))!;
  assert.equal((await json('/me', b)).role, 'user');
  for (const status of ['open', 'closed']) {
    const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: `Delete ${status}` }))).json();
    const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Records' }))).json();
    const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'period', quiet: true }))).json();
    const path = `/api/instances/${id}`;
    if (status !== 'open') assert.equal((await call('POST', `${path}/close`, '{}')).status, 200);
    assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [bob], members: [] }))).status, 200);
    const archive = status === 'open' ? `/api/workspaces/${ws}` : `/api/series/${sid}`;
    assert.equal((await call('PUT', archive, JSON.stringify({ archived: true }))).status, 200);
    assert.equal((await call('POST', `${path}/rename?as=changed`, '{}', b)).status, 409);
    assert.equal((await call('POST', `${path}/comment`, JSON.stringify({ text: 'no change' }), b)).status, 409);
    assert.equal((await call('POST', `${path}/delete`, '{}', b)).status, 200);
    assert.equal((await json(path, b)).doc.status, 'deleted');
  }
});

test('admins define service connections without exposing their keys, and people connect them, path by path or whole, to lend those paths', async () => {
  const b = sessionOf(await login(bob))!;
  assert.equal(await rf('connection', 'set', 'drop', 'service', '--url', 'http://127.0.0.1:9000', '--paths', 'AP/,GL/2026/', '--key', 'deployment-secret'), 'saved\n');
  assert.equal((await call('PUT', '/connections/drop', JSON.stringify({ type: 'service', url: 'http://elsewhere:9000', paths: 'AP/' }), b)).status, 403);
  const listed = await rf('connections', '--json'), c = JSON.parse(listed).find((c: { name: string }) => c.name === 'drop');
  assert.ok(!('key' in c));
  assert.ok(!listed.includes('deployment-secret'));
  assert.match(await rf('connections'), /drop  service  .*"paths":\["AP\/","GL\/2026\/"\]/);
  assert.equal((await call('GET', '/logins/drop/connect')).status, 404, 'no GET changes a service login');
  assert.equal((await call('POST', '/logins/drop/connect', undefined, b)).status, 200);
  assert.ok(!(await json('/logins')).some((l: { id: string }) => l.id === 'drop'), 'another person has not connected');
  assert.equal((await call('POST', '/logins/drop/connect')).status, 200);
  assert.match(await rf('logins'), /drop  Service drop  connected since/);
  assert.match(await rf('logins'), /offers drop:AP\/  AP\/ at https:\/\/drop\.rf\.internal\//);
  assert.deepEqual(JSON.parse(await rf('logins', '--json')).find((l: { id: string }) => l.id === 'drop').offers.map((o: { id: string }) => o.id), ['drop:AP/', 'drop:GL/2026/']);
  assert.equal(await rf('connection', 'set', 'drop', 'service', '--url', 'http://127.0.0.1:9000', '--paths', 'AP/,AR/'), 'saved\n');
  assert.deepEqual((await json('/logins', b)).find((l: { id: string }) => l.id === 'drop').offers.map((o: { id: string }) => o.id), ['drop:AP/'], 'a path the admin adds waits for each person to connect it');
  assert.equal((await call('POST', '/logins/drop/connect', JSON.stringify({ offer: 'drop:AR/' }), b)).status, 200);
  assert.deepEqual((await json('/logins', b)).find((l: { id: string }) => l.id === 'drop').offers.map((o: { id: string }) => o.id), ['drop:AP/', 'drop:AR/']);
  assert.equal((await call('POST', '/logins/drop/connect', JSON.stringify({ offer: 'drop:GL/2026/' }), b)).status, 404, 'no path the admin took away');
  assert.equal((await call('DELETE', '/logins/drop/offers/drop%3AAR%2F', undefined, b)).status, 200);
  assert.deepEqual((await json('/logins', b)).find((l: { id: string }) => l.id === 'drop').offers.map((o: { id: string }) => o.id), ['drop:AP/']);
  assert.equal((await call('DELETE', '/logins/drop/offers/drop%3AAR%2F')).status, 404, 'a path not connected');
  assert.equal(await rf('logins', 'signout', 'drop'), 'signed out of drop\n');
  assert.equal(await rf('connection', 'remove', 'drop'), 'removed\n');
  assert.deepEqual((await json('/logins', b)).find((l: { id: string }) => l.id === 'drop').offers, [], 'a removed connection offers nothing');
  assert.equal((await call('DELETE', '/logins/drop', undefined, b)).status, 200);
});

test('concurrent signoff, reject and close on an instance decide each proposal at most once and never sign off onto a closed instance', async () => {
  const c = sessionOf(await login(CAROL))!;
  const path = '/api/instances/race00000001';
  const [s1, s2] = await Promise.all([
    call('POST', `${path}/signoff`, JSON.stringify({ thread: 'c2', quiet: true })),
    call('POST', `${path}/signoff`, JSON.stringify({ thread: 'c2', quiet: true }), c),
  ]);
  assert.deepEqual([s1.status, s2.status].sort(), [200, 409]);
  const [s3, r3] = await Promise.all([
    call('POST', `${path}/signoff`, JSON.stringify({ thread: 'c3', quiet: true }), c),
    call('POST', `${path}/reject`, JSON.stringify({ thread: 'c3', quiet: true })),
  ]);
  assert.deepEqual([s3.status, r3.status].sort(), [200, 409]);
  const [s4, cl] = await Promise.all([
    call('POST', `${path}/signoff`, JSON.stringify({ thread: 'c4', quiet: true }), c),
    call('POST', `${path}/close`, JSON.stringify({ quiet: true }), c),
  ]);
  assert.ok(!(s4.status === 200 && cl.status === 200 && (await json(path)).log.find((e: any) => e.op === 'close')?.accepted?.includes('c4')));
  const { log } = await json(path);
  assert.equal(log.filter((e: any) => e.op === 'signoff' && e.on === 2).length, 1);
  assert.equal(log.filter((e: any) => e.on === 3 && ['signoff', 'reject'].includes(e.op)).length, 1);
  const closeIdx = log.findIndex((e: any) => e.op === 'close');
  if (closeIdx >= 0) assert.deepEqual(log.slice(closeIdx + 1), []);
});

test('rf request start logs quiet wakes without --wake and uses only the explicit series ceiling', async () => {
  if (!existsSync(home)) { mkdirSync(home); await rf('login', base, (await (await call('POST', '/tokens', JSON.stringify({ name: 'cli-w', days: 1 }))).json()).token); }
  const { saveLogin } = await import('../src/logins.ts');
  saveLogin(adminEmail, { id: 'web:reqcrm', kind: 'website', name: 'ReqCRM', since: new Date().toISOString(), offers: [{ id: 'web:reqcrm', name: 'ReqCRM' }] }, 'state');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'WakeReqs' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'Rec' }))).json();
  const { id: i1 } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-10', quiet: true }))).json();
  const { id: i2 } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-11', quiet: true }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [bob] }))).status, 200);
  await fireFixtureRequests(root, {
    wr1: { target: i1, from: bob, text: 'Statement arrived' },
    wr2: { target: i2, from: bob, text: 'Second wake' },
  });

  const out1 = await rf('request', 'start', 'wr1');
  assert.equal(out1, 'woke WakeReqs/Rec/2026-10; series owner and credentials unchanged\n');
  const after1 = await json(`/api/instances/${i1}`);
  assert.deepEqual(after1.log.filter((e: any) => e.op === 'wake').map((e: any) => [e.from, e.text, e.note, e.quiet]), [
    [bob, 'Statement arrived', true, true],
    [adminEmail, undefined, undefined, true],
  ]);
  await new Promise(r => setTimeout(r, 1750));
  assert.equal((await json(`/api/instances/${i1}`)).log.some((e: any) => e.op === 'run'), false);

  await assert.rejects(rf('request', 'start', 'wr2', '--creds', 'web:reqcrm', '--wake'), fails(1, /request credentials were removed: use rf series credentials SERIES/));
  await grantFixtureWebsite('reqcrm', ws);
  await rf('series', 'credentials', 'WakeReqs/Rec', '--set', 'web:reqcrm', '--autonomous', 'false');
  const out2 = await rf('request', 'start', 'wr2', '--wake');
  assert.equal(out2, 'woke WakeReqs/Rec/2026-11; series owner and credentials unchanged\n');
  const log2 = await ran(`/api/instances/${i2}`);
  const after2 = await json(`/api/instances/${i2}`);
  assert.deepEqual(after2.owner.logins, ['web:reqcrm']);
  assert.deepEqual(log2.find(e => e.op === 'run')!.authority.logins, ['web:reqcrm']);
  assert.deepEqual(log2.filter((e: any) => e.op === 'wake').map((e: any) => [e.from, e.text, e.note, e.quiet]), [
    [bob, 'Second wake', true, false],
    [adminEmail, undefined, undefined, false],
  ]);
  await quiet();
  assert.equal((await call('PATCH', '/websites/reqcrm', JSON.stringify({ status: 'archived' }))).status, 200);
});

test('preview handles CSV cells larger than 128 KB and workbooks with missing custom numFmtId entries', async () => {
  const { execFileSync } = await import('node:child_process');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'PreviewLarge' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const wdir = join(instDir(inst), 'working');
  writeFileSync(join(wdir, 'wide.csv'), `id,notes\n1,"${'x'.repeat(150_000)}"\n`);
  execFileSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zin, zipfile.ZipFile('out.xlsx', 'w') as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == 'xl/styles.xml':
            txt = data.decode('utf-8')
            s, e = txt.find('<numFmts'), txt.find('</numFmts>') + len('</numFmts>')
            if s != -1: txt = txt[:s] + txt[e:]
            data = txt.encode('utf-8')
        zout.writestr(item, data)
`, join(app, 'test', 'formats.xlsx')], { cwd: wdir });
  const csvRes = await call('GET', `/preview/${inst}/working/wide.csv`);
  assert.equal(csvRes.status, 200);
  assert.equal((await csvRes.json()).sheets[0].rows[1][1].length, 150_000);
  const xlsxRes = await call('GET', `/preview/${inst}/working/out.xlsx?sheet=0`);
  assert.equal(xlsxRes.status, 200);
  assert.equal((await xlsxRes.json()).rows[1][1], 1234567.891);
});

test('GET /api/files and rf pull skip unreadable folders and files in working/', async () => {
  const { chmodSync } = await import('node:fs');
  if (!existsSync(home)) { mkdirSync(home); await rf('login', base, (await (await call('POST', '/tokens', JSON.stringify({ name: 'cli-unr', days: 1 }))).json()).token); }
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'UnreadablePull' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const wdir = join(instDir(inst), 'working'), dest = join(tmp, 'pulled-unreadable');
  mkdirSync(join(wdir, 'locked'), { recursive: true });
  writeFileSync(join(wdir, 'locked', 'inside.txt'), 'hidden');
  writeFileSync(join(wdir, 'secret.txt'), 'mode0');
  writeFileSync(join(wdir, 'ok.txt'), 'visible');
  chmodSync(join(wdir, 'locked'), 0o000);
  chmodSync(join(wdir, 'secret.txt'), 0o000);
  try {
    const res = await call('GET', '/api/files?path=UnreadablePull');
    assert.equal(res.status, 200);
    await rf('pull', 'UnreadablePull/', dest);
    assert.equal(readFileSync(join(dest, 'S', 'L1', 'working', 'ok.txt'), 'utf8'), 'visible');
    assert.equal(existsSync(join(dest, 'S', 'L1', 'working', 'secret.txt')), false);
  } finally {
    chmodSync(join(wdir, 'locked'), 0o700);
    chmodSync(join(wdir, 'secret.txt'), 0o600);
  }
});

test('rf pull --delete preserves excluded git directories and handles file-to-folder and folder-to-file replacements', async () => {
  const { execFileSync } = await import('node:child_process');
  if (!existsSync(home)) { mkdirSync(home); await rf('login', base, (await (await call('POST', '/tokens', JSON.stringify({ name: 'cli-del', days: 1 }))).json()).token); }
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'PullDelete' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const wdir = join(instDir(inst), 'working'), dest = join(tmp, 'pulled-git');
  mkdirSync(dest, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dest });
  writeFileSync(join(wdir, 'report'), 'flat file');
  await rf('pull', 'PullDelete/S/L1/', dest, '--delete', '--exclude', '.git');
  execFileSync('git', ['status'], { cwd: dest });
  assert.equal(readFileSync(join(dest, 'working', 'report'), 'utf8'), 'flat file');

  rmSync(join(wdir, 'report'));
  mkdirSync(join(wdir, 'report', 'sub'), { recursive: true });
  writeFileSync(join(wdir, 'report', 'sub', 'part.txt'), 'nested file');
  const r1 = await rf('pull', 'PullDelete/S/L1/', dest, '--delete', '--exclude', '.git');
  assert.doesNotMatch(r1, /failed/);
  assert.equal(readFileSync(join(dest, 'working', 'report', 'sub', 'part.txt'), 'utf8'), 'nested file');

  rmSync(join(wdir, 'report'), { recursive: true, force: true });
  writeFileSync(join(wdir, 'report'), 'flat again');
  const r2 = await rf('pull', 'PullDelete/S/L1/', dest, '--delete', '--exclude', '.git');
  assert.doesNotMatch(r2, /failed/);
  assert.equal(readFileSync(join(dest, 'working', 'report'), 'utf8'), 'flat again');
  execFileSync('git', ['status'], { cwd: dest });
});

test('rf pull --delete replaces a file or folder at the pull root', async () => {
  if (!existsSync(home)) { mkdirSync(home); await rf('login', base, (await (await call('POST', '/tokens', JSON.stringify({ name: 'cli-root', days: 1 }))).json()).token); }
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'PullRoot' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const report = join(instDir(inst), 'working', 'report'), dest = join(tmp, 'pulled-root');
  writeFileSync(report, 'flat file');
  await rf('pull', 'PullRoot/S/L1/working/report', dest, '--delete');
  assert.equal(readFileSync(join(dest, 'report'), 'utf8'), 'flat file');

  rmSync(report);
  mkdirSync(report);
  writeFileSync(join(report, 'part.txt'), 'nested file');
  await rf('pull', 'PullRoot/S/L1/working/report', dest, '--delete');
  assert.equal(readFileSync(join(dest, 'report', 'part.txt'), 'utf8'), 'nested file');

  rmSync(report, { recursive: true });
  writeFileSync(report, 'flat again');
  await rf('pull', 'PullRoot/S/L1/working/report', dest, '--delete');
  assert.equal(readFileSync(join(dest, 'report'), 'utf8'), 'flat again');
});

test('previous detects in-place same-size edits even when mtime is restored', async () => {
  const { chmodSync, utimesSync } = await import('node:fs');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'PrevHash' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: p1 } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-02', quiet: true }))).json();
  await call('POST', `/api/instances/${p1}/upload?name=out.txt&pane=out&quiet=1`, 'aaa');
  await call('POST', `/api/instances/${p1}/close`, JSON.stringify({ quiet: true }));

  const { id: p2 } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: '2026-03', quiet: true }))).json();
  await call('POST', `/api/instances/${p2}/upload?name=out.txt&pane=out&quiet=1`, 'aaa');
  const d0 = await json(`/api/instances/${p2}`);
  const p2File = join(instDir(p2), d0.doc.items[0].file);
  utimesSync(p2File, 1.7e9, 1.7e9);
  await new Promise(r => setTimeout(r, 1100));
  assert.equal((await json(`/api/instances/${p2}`)).previous.changed[d0.doc.items[0].id], 'same');

  chmodSync(p2File, 0o644);
  writeFileSync(p2File, 'bbb');
  utimesSync(p2File, 1.7e9, 1.7e9);
  assert.equal((await json(`/api/instances/${p2}`)).previous.changed[d0.doc.items[0].id], 'changed');
});

test('GET /trace handles oversized and malformed session JSONL files and /comment rejects non-string ref', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'TraceSafe' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const sdir = join(instDir(inst), 'session');
  mkdirSync(sdir, { recursive: true });
  const s1 = join(sdir, '001.jsonl');
  writeFileSync(s1, `${JSON.stringify({ type: 'message', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello trace' }] } })}\n`);
  truncateSync(s1, 600 * 1024 * 1024);
  writeFileSync(join(sdir, '002.jsonl'), [
    JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 'orphan-id', content: [{ type: 'text', text: 'orphan' }], isError: false } }),
    JSON.stringify({ type: 'message', message: null }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'not-an-array' } }),
  ].join('\n') + '\n');

  const tr = await call('GET', `/api/instances/${inst}/trace`);
  rmSync(s1);
  assert.equal(tr.status, 200);
  assert.deepEqual(await tr.json(), [{ kind: 'say', at: '2026-01-01T00:00:00Z', text: 'Hello trace' }]);

  const badRef = await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: 'Check cell', ref: { sheet: 1 }, quiet: true }));
  assert.equal(badRef.status, 400);
});

test('GET /trace preserves multi-MB sessions and complete records at the sampled tail boundary', async () => {
  const { closeSync, openSync, writeSync } = await import('node:fs');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'TraceBoundaries' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const sdir = join(instDir(inst), 'session'), path = join(sdir, '001.jsonl');
  mkdirSync(sdir);
  const record = (text: string) => JSON.stringify({ type: 'message', message: { role: 'user', content: text } }) + '\n';
  const normal = Array.from({ length: 50_000 }, (_, i) => `row-${i}`);
  writeFileSync(path, normal.map(record).join(''));
  assert.deepEqual((await json(`/api/instances/${inst}/trace`)).map(l => l.text), normal);
  for (const aligned of [true, false]) {
    writeFileSync(path, record('head'));
    truncateSync(path, 65 << 20);
    const fd = openSync(path, 'r+'), offset = 5 << 20;
    try {
      if (aligned) writeSync(fd, '\n', offset - 1);
      writeSync(fd, record('tail-first') + record('tail-second'), aligned ? offset : offset - 10);
    } finally { closeSync(fd); }
    assert.deepEqual((await json(`/api/instances/${inst}/trace`)).map(l => l.text), aligned ? ['head', 'tail-first', 'tail-second'] : ['head', 'tail-second']);
  }
});

test('GET /trace reads only what a session appended since, its tool results reaching their calls, and starts again on a new file', async () => {
  const { openSync, writeSync, closeSync } = await import('node:fs');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'TraceGrows' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }))).json();
  const sdir = join(instDir(inst), 'session'), path = join(sdir, '001.jsonl');
  mkdirSync(sdir);
  const user = (text: string) => JSON.stringify({ type: 'message', message: { role: 'user', content: text } }) + '\n';
  const texts = async () => (await json(`/api/instances/${inst}/trace`)).map((l: { text: string; result?: string }) => l.result ? `${l.text} -> ${l.result}` : l.text);
  writeFileSync(path, user('first') + user('second'));
  assert.deepEqual(await texts(), ['first', 'second']);
  appendFileSync(path, JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } }] } }) + '\n' + user('half').slice(0, 10));
  assert.deepEqual(await texts(), ['first', 'second', 'ls'], 'a line not yet ended waits for its newline');
  appendFileSync(path, user('half').slice(10) + JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'a.csv' }] } }) + '\n');
  assert.deepEqual(await texts(), ['first', 'second', 'ls -> a.csv', 'half']);
  const fd = openSync(path, 'r+');
  try { writeSync(fd, user('FIRST'), 0); } finally { closeSync(fd); }
  assert.deepEqual((await texts())[0], 'first', 'what was read already is not read again');
  writeFileSync(`${path}.new`, user('replaced'));
  renameSync(`${path}.new`, path);
  assert.deepEqual(await texts(), ['replaced']);

  // Per-run filtering via ?run=<n> returns only matching session files and rejects invalid run numbers.
  writeFileSync(join(sdir, '2026-12-10T01-00-00Z_run-1-aaaa.jsonl'), user('run one'));
  writeFileSync(join(sdir, '2026-12-10T02-00-00Z_run-2-bbbb.jsonl'), user('run two'));
  assert.deepEqual((await json(`/api/instances/${inst}/trace?run=1`)).map((l: { text: string }) => l.text), ['run one']);
  assert.deepEqual((await json(`/api/instances/${inst}/trace?run=2`)).map((l: { text: string }) => l.text), ['run two']);
  assert.equal((await call('GET', `/api/instances/${inst}/trace?run=0`)).status, 400);
  assert.equal((await call('GET', `/api/instances/${inst}/trace?run=abc`)).status, 400);
});

test('updating company or workspace AGENTS.md replaces the file atomically without mutating an open descriptor', async () => {
  const { closeSync, openSync } = await import('node:fs');
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'AtomicAgents' }))).json();
  await call('PUT', '/agents', 'company v1');
  await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ agents: 'workspace v1' }));
  const fdCompany = openSync(join(root, 'agents', 'company.md'), 'r');
  const fdWs = openSync(join(root, 'agents', `${ws}.md`), 'r');
  try {
    await call('PUT', '/agents', 'company v2');
    await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ agents: 'workspace v2' }));
    assert.equal(readFileSync(fdCompany, 'utf8'), 'company v1');
    assert.equal(readFileSync(fdWs, 'utf8'), 'workspace v1');
    assert.equal((await json('/agents')).text, 'company v2');
    assert.equal(readFileSync(join(root, 'agents', `${ws}.md`), 'utf8'), 'workspace v2');
  } finally {
    closeSync(fdCompany);
    closeSync(fdWs);
  }
});

test('a task whose first comment is AGENTS.md posts cleanly without failing auto-rename', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'TaskAgentsWord' }))).json();
  const { instance: inst } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, single: true }))).json();
  const res = await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: '...AGENTS.md', quiet: true }));
  assert.equal(res.status, 200);
  const d = await json(`/api/instances/${inst}`);
  assert.equal(d.log.some((e: any) => e.op === 'rename'), false);
  assert.equal(d.log.findLast((e: any) => e.op === 'comment').text, '...AGENTS.md');
});

test('rf comment --wake and --wait cannot start another series owner’s execution', async () => {
  if (!existsSync(home)) { mkdirSync(home); await rf('login', base, (await (await call('POST', '/tokens', JSON.stringify({ name: 'cli-sh', days: 1 }))).json()).token); }
  const b = sessionOf(await login(bob))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'SharedComment' }))).json();
  await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ add: bob, as: 'member' }));
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }), b)).json();
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ share: true, logins: [] }), b)).status, 410);
  const { id } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }), b)).json();

  await assert.rejects(rf('comment', 'SharedComment/S/L1', 'Check this', '--wake'), fails(1, /403 only the series owner/));
  await quiet();
  await assert.rejects(rf('comment', 'SharedComment/S/L1', 'And wait', '--wait'), fails(1, /403 only the series owner/));
  await quiet();
  assert.ok(!(await json(`/api/instances/${id}`)).log.some((e: { op: string }) => e.op === 'run'));
  assert.equal((await call('POST', `/api/instances/${id}/comment`, JSON.stringify({ text: 'Now continue as owner.' }), b)).status, 200);
  assert.equal((await ran(`/api/instances/${id}`)).find(e => e.op === 'run')!.runner, bob);
});

test('run-start group renewal revokes workspace grants only after the last visible group is lost', async () => {
  const { personDir, saveLogin } = await import('../src/logins.ts');
  const email = 'grant-groups@demo.test', first = '8d7e332d-b4c7-4ff5-aac3-10a87909a40b', second = '0e3dcbbb-bb2e-4fb3-b21d-a87f9b5aa624';
  entra.who.groups[email] = [first, second];
  const cookie = sessionOf(await login(email))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'RenewedGrants' }))).json();
  await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ members: [first, second] }));
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws, name: 'S' }), cookie)).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'L1', quiet: true }), cookie)).json();
  saveLogin(email, { id: 'web:renewed-grant', kind: 'website', name: 'Renewed grant', since: new Date().toISOString(), offers: [{ id: 'web:renewed-grant', name: 'Renewed grant' }] });
  assert.equal((await call('POST', '/websites', JSON.stringify({ name: 'renewed-grant', url: 'https://portal.example.com/', hosts: ['portal.example.com'] }))).status, 200);
  const { id } = await (await call('POST', '/grants', JSON.stringify({ site: 'renewed-grant', workspace: ws, reason: 'Review invoices' }), cookie)).json();
  assert.equal((await call('POST', `/grants/${id}`, JSON.stringify({ approve: true }))).status, 200);
  entra.who.groups[email] = [second];
  await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: 'Still in one group' }), cookie);
  await ran(`/api/instances/${inst}`);
  assert.equal((await json('/grants')).find(g => g.id === id).state, 'approved');
  delete entra.who.groups[email];
  await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: 'Refresh my groups' }), cookie);
  for (let i = 0; i < 100 && (await json('/me', cookie)).groups.length; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual((await json('/me', cookie)).groups, []);
  assert.equal((await json('/grants')).find(g => g.id === id).state, 'revoked');
  assert.equal((await json('/logins', cookie)).some(l => l.id === 'web:renewed-grant'), false);
});

test('an RF_ADMINS admin keeps workspace grants when another admin changes their stored role to user', async () => {
  const { personDir, saveLogin } = await import('../src/logins.ts');
  const b = sessionOf(await login(bob))!;
  assert.equal((await call('PUT', '/users', JSON.stringify({ roles: { [bob]: 'admin' } }))).status, 200);
  try {
    const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'AdminGrant' }), b)).json();
    saveLogin(adminEmail, { id: 'web:admin-grant', kind: 'website', name: 'Admin grant', since: new Date().toISOString(), offers: [{ id: 'web:admin-grant', name: 'Admin grant' }] });
    assert.equal((await call('POST', '/websites', JSON.stringify({ name: 'admin-grant', url: 'https://portal.example.com/', hosts: ['portal.example.com'] }))).status, 200);
    const asked = await call('POST', '/grants', JSON.stringify({ site: 'admin-grant', workspace: ws, reason: 'Review invoices' }));
    assert.equal(asked.status, 200);
    const { id } = await asked.json();
    assert.equal((await json('/grants')).find(g => g.id === id).state, 'approved');
    assert.equal((await call('PUT', '/users', JSON.stringify({ roles: { [adminEmail]: 'user' }, force: true }), b)).status, 200);
    assert.ok((await workspaces()).some(w => w.id === ws), 'RF_ADMINS still grants visibility');
    assert.equal((await json('/grants')).find(g => g.id === id).state, 'approved');
    assert.ok((await json('/logins')).some(l => l.id === 'web:admin-grant'));
  } finally {
    await call('PUT', '/users', JSON.stringify({ roles: { [adminEmail]: 'admin', [bob]: 'user' }, force: true }));
  }
});

test('/outcome restricts a person’s see target to another non-deleted instance of the same series', async () => {
  const { id: ws1 } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'CorrWs1' }))).json();
  const { id: ws2 } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'CorrWs2' }))).json();
  const { id: s1 } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws1, name: 'S1' }))).json();
  const { id: s2 } = await (await call('POST', '/api/series', JSON.stringify({ logins: [], autonomous: false, workspace: ws2, name: 'S2' }))).json();
  const { id: i1 } = await (await call('POST', `/api/series/${s1}`, JSON.stringify({ label: '2026-01', quiet: true }))).json();
  const { id: i2 } = await (await call('POST', `/api/series/${s1}`, JSON.stringify({ label: '2026-02', quiet: true }))).json();
  const { id: other } = await (await call('POST', `/api/series/${s2}`, JSON.stringify({ label: '2026-02', quiet: true }))).json();
  await call('POST', `/api/instances/${i1}/close`, JSON.stringify({ quiet: true }));

  assert.equal((await call('POST', `/api/instances/${i1}/outcome`, JSON.stringify({ text: 'bad cross-series', see: other }))).status, 400);
  assert.equal((await json(`/api/instances/${other}`)).log.some((e: any) => e.op === 'corrected'), false);
  assert.equal((await call('POST', `/api/instances/${i1}/outcome`, JSON.stringify({ text: 'self', see: i1 }))).status, 400);
  assert.equal((await call('POST', `/api/instances/${i1}/outcome`, JSON.stringify({ text: 'valid same-series', see: i2 }))).status, 200);
  assert.equal((await json(`/api/instances/${i2}`)).log.some((e: any) => e.op === 'corrected'), true);
});

test('DELETE /api/requests/:id allows only the series owner, workspace managers, or the requester', async () => {
  const b = sessionOf(await login(bob))!;
  const carol = 'carol-req@demo.test';
  const c = sessionOf(await login(carol))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'ReqGateWs' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bob, carol] }))).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, name: 'S', logins: [], autonomous: false }))).json();

  const makeReq = async (label: string, cookie = b) => {
    const res = await call('PUT', `/api/wakes/${sid}`, JSON.stringify({ at: 'now', label, text: `start ${label}` }), cookie);
    assert.equal(res.status, 200);
    for (let i = 0; i < 40; i++) {
      const s = (await workspaces()).find((w: any) => w.id === ws).series.find((x: any) => x.id === sid);
      const found = s.requests.find((r: any) => r.label === label);
      if (found) return found.id as string;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`request for ${label} did not appear`);
  };

  // Bob requests Jan: Carol (unrelated member) gets 403; Bob (requester) succeeds 200.
  const r1 = await makeReq('Jan', b);
  assert.equal((await call('DELETE', `/api/requests/${r1}`, undefined, c)).status, 403, 'unrelated member cannot dismiss request');
  assert.equal((await call('DELETE', `/api/requests/${r1}`, undefined, b)).status, 200, 'requester dismisses own request');

  // Bob requests Feb: admin (series owner & WS manager) succeeds 200.
  const r2 = await makeReq('Feb', b);
  assert.equal((await call('DELETE', `/api/requests/${r2}`)).status, 200, 'owner dismisses request');

  // Transfer series to Bob; Carol requests Mar: Bob (owner) dismisses it; Bob requests Apr (as non-autonomous owner): Carol gets 403, admin (WS manager, non-owner) succeeds 200.
  assert.equal((await call('PUT', `/api/series/${sid}/owner`, JSON.stringify({ owner: bob }))).status, 200);
  const r3 = await makeReq('Mar', c);
  assert.equal((await call('DELETE', `/api/requests/${r3}`, undefined, b)).status, 200, 'new series owner dismisses request');
  const r4 = await makeReq('Apr', c);
  assert.equal((await call('DELETE', `/api/requests/${r4}`)).status, 200, 'workspace manager dismisses request even when not series owner');
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ archived: true }))).status, 200);
});

test('series rename, archive/restore, promote, and instance rename require series owner or workspace manager', async () => {
  const b = sessionOf(await login(bob))!;
  const carol = 'carol-steer@demo.test';
  const c = sessionOf(await login(carol))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'SteerGateWs' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bob, carol] }))).status, 200);

  // Series owned by Bob; Carol is a regular member, admin is a workspace manager (not owner).
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, name: 'S', logins: [], autonomous: false }), b)).json();
  assert.equal((await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'Jan', quiet: true }), c)).status, 403, 'a regular member cannot create an instance');
  assert.equal((await call('POST', `/api/series/${sid}/instances`, JSON.stringify({ label: 'Jan', quiet: true }))).status, 403, 'a non-owner manager cannot create an instance');
  const { id: iid } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'Jan', quiet: true }), b)).json();
  assert.ok(iid, 'the series owner creates a quiet instance');

  // Carol (non-owner, non-manager) gets 403 on rename, archive, and instance rename.
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ name: 'Hijacked' }), c)).status, 403);
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: true }), c)).status, 403);
  assert.equal((await call('POST', `/api/instances/${iid}/rename?as=Hijacked`, undefined, c)).status, 403);

  // Series owner (Bob) succeeds on series rename, instance rename, and archive; Carol cannot restore; WS manager (admin) restores.
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ name: 'Renamed' }), b)).status, 200);
  assert.equal((await call('POST', `/api/instances/${iid}/rename?as=Jan-v2`, undefined, b)).status, 200);
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: true }), b)).status, 200);
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: false }), c)).status, 403);
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: false }))).status, 200, 'workspace manager can restore');

  // Task promote & auto-naming: Carol gets 403 on promote, GET/PUT promote get 405, non-owner comments get 403 (cannot rename untitled task); Bob (owner) names & promotes.
  const { id: tid, instance: tinst } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, single: true, logins: [], autonomous: false }), b)).json();
  assert.equal((await call('POST', `/api/instances/${tinst}/comment`, JSON.stringify({ text: 'Carol note should not rename task', quiet: true }), c)).status, 403);
  assert.equal((await call('POST', `/api/instances/${tinst}/comment`, JSON.stringify({ text: 'Manager note should not rename task', quiet: true }))).status, 403);
  assert.equal((await json(`/api/instances/${tinst}`)).log.some((e: any) => e.op === 'rename'), false, 'blocked non-owner comments do not auto-rename task');
  assert.equal((await call('POST', `/api/instances/${tinst}/comment`, JSON.stringify({ text: 'Owner task title here', quiet: true }), b)).status, 200);
  assert.equal((await json(`/api/instances/${tinst}`)).log.some((e: any) => e.op === 'rename'), true, 'owner first root comment auto-names task');
  const treeNow = await json('/api');
  assert.equal(treeNow.find((w: any) => w.id === ws).series.find((s: any) => s.id === tid).name, 'Owner task title here', 'task series renamed from owner prompt');
  assert.equal((await call('GET', `/api/series/${tid}/promote`, undefined, b)).status, 405);
  assert.equal((await call('PUT', `/api/series/${tid}/promote`, JSON.stringify({ name: 'PutBypass' }), b)).status, 405);
  assert.equal((await call('POST', `/api/series/${tid}/promote`, JSON.stringify({ name: 'HijackedTask' }), c)).status, 403);
  assert.equal((await call('POST', `/api/series/${tid}/promote`, JSON.stringify({ name: 'PromotedTask' }), b)).status, 200);

  // Strict executive gates: non-owner react & closed-instance outcome get 403; owner/manager outcome succeeds.
  assert.equal((await call('POST', `/api/instances/${iid}/react`, JSON.stringify({ up: true }), c)).status, 403);
  assert.equal((await call('POST', `/api/instances/${iid}/react`, JSON.stringify({ up: true }))).status, 403, 'non-owner manager cannot react');
  assert.equal((await call('POST', `/api/instances/${iid}/react`, JSON.stringify({ up: true }), b)).status, 200);
  assert.equal((await call('POST', `/api/instances/${iid}/close`, JSON.stringify({ quiet: true }), b)).status, 200);
  assert.equal((await call('POST', `/api/instances/${iid}/outcome`, JSON.stringify({ text: 'Nope' }), c)).status, 403, 'regular member cannot record outcome on closed instance');
  assert.equal((await call('POST', `/api/instances/${iid}/outcome`, JSON.stringify({ text: 'Manager outcome' }))).status, 200, 'workspace manager can record outcome on closed instance');

  // Series owner cannot mark their own series note as a request to themselves; series notes never initiate a run.
  assert.equal((await call('POST', `/api/series/${sid}/notes`, JSON.stringify({ text: 'Self request', request: true }), b)).status, 400, 'owner cannot mark own series note as request');
  assert.equal((await call('POST', `/api/series/${sid}/notes`, JSON.stringify({ text: 'Colleague request', request: true }), c)).status, 200, 'collaborator can mark series note as request');
  assert.equal((await json(`/api/instances/${tinst}`)).log.some((e: any) => e.op === 'run'), false, 'series notes never start a run');

  // Unowned series refuses all instance writes with 403 naming workspace managers, while Series Notes and owner assignment work.
  const { id: unownedSid } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, name: 'Unowned', logins: [], autonomous: false }), b)).json();
  const { id: uOpen } = await (await call('POST', `/api/series/${unownedSid}`, JSON.stringify({ label: 'UOpen', quiet: true }), b)).json();
  const { id: uClosed } = await (await call('POST', `/api/series/${unownedSid}`, JSON.stringify({ label: 'UClosed', quiet: true }), b)).json();
  assert.equal((await call('POST', `/api/instances/${uClosed}/close`, JSON.stringify({ quiet: true }), b)).status, 200);
  writeFileSync(join(root, 'series', unownedSid, 'series.json'), JSON.stringify({ version: 1, epoch: 1, since: new Date().toISOString() }));
  const mgrRe = new RegExp(adminEmail.replace('.', '\\.'));
  for (const [label, res] of [
    ['create', await call('POST', `/api/series/${unownedSid}`, JSON.stringify({ label: 'U1', quiet: true }), b)],
    ['comment', await call('POST', `/api/instances/${uOpen}/comment`, JSON.stringify({ text: 'Nope' }), b)],
    ['upload', await call('POST', `/api/instances/${uOpen}/upload?name=u.txt&quiet`, 'x', b)],
    ['attach', await call('POST', `/api/instances/${uOpen}/attach?name=a.txt`, 'x', b)],
    ['react', await call('POST', `/api/instances/${uOpen}/react`, JSON.stringify({ up: true }), b)],
    ['close', await call('POST', `/api/instances/${uOpen}/close`, JSON.stringify({ quiet: true }), b)],
  ] as const) {
    assert.equal(res.status, 403, `unowned ${label} refused`);
    assert.match(await res.text(), mgrRe, `unowned ${label} names workspace manager`);
  }
  assert.equal((await call('POST', `/api/instances/${uClosed}/comment`, JSON.stringify({ text: 'Nope' }), b)).status, 409, 'closed unowned comment returns 409');
  assert.equal((await call('POST', `/api/instances/${uClosed}/upload?name=u.txt&quiet`, 'x', b)).status, 409, 'closed unowned upload returns 409');
  assert.equal((await call('POST', `/api/instances/${uOpen}/rename?as=Nope`, JSON.stringify({}), c)).status, 403, 'regular member cannot rename unowned instance');
  assert.equal((await call('POST', `/api/instances/${uClosed}/outcome`, JSON.stringify({ text: 'Nope' }), c)).status, 403, 'regular member cannot record outcome on unowned instance');
  assert.equal((await call('POST', `/api/instances/${uOpen}/rename?as=MgrRenamed`, JSON.stringify({}))).status, 200, 'workspace manager can rename unowned instance');
  assert.equal((await call('POST', `/api/instances/${uClosed}/outcome`, JSON.stringify({ text: 'Mgr outcome' }))).status, 200, 'workspace manager can record outcome on unowned closed instance');
  assert.equal((await call('POST', `/api/series/${unownedSid}/notes`, JSON.stringify({ text: 'Note on unowned series' }), c)).status, 200);
  assert.equal((await call('PUT', `/api/series/${unownedSid}/owner`, JSON.stringify({ owner: bob }))).status, 200, 'manager can still assign owner on unowned series');

  // Archiving the workspace prevents restoring a child archived series while the workspace remains archived.
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: true }), b)).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ archived: true }))).status, 200);
  assert.equal((await call('PUT', `/api/series/${sid}`, JSON.stringify({ archived: false }), b)).status, 409, 'cannot restore child series while parent workspace is archived');
});

test('GET /api/instances/:id?peek=1 skips see() unread mutation and GET /api/activity includes lifecycle ops', async () => {
  const b = sessionOf(await login(bob))!;
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'TelemetryWS' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, name: 'TelemetrySeries', logins: [], autonomous: false }), b)).json();
  const { id: instId } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'T1', quiet: true }), b)).json();
  assert.equal((await call('POST', `/api/instances/${instId}/comment`, JSON.stringify({ text: 'First comment', quiet: true }), b)).status, 200);

  // Admin peeks with ?peek=1 -> unread stays true (seen file NOT updated).
  const beforeRow = (await json('/api')).find((w: any) => w.id === ws).series[0].instances[0];
  assert.equal(beforeRow.unread, true, 'starts unread for admin');
  const peekRes = await call('GET', `/api/instances/${instId}?peek=1`);
  assert.equal(peekRes.status, 200);
  const peekBody = await peekRes.json();
  assert.ok(Array.isArray(peekBody.log) && peekBody.log.length >= 2);
  const afterPeekRow = (await json('/api')).find((w: any) => w.id === ws).series[0].instances[0];
  assert.equal(afterPeekRow.unread, true, '?peek=1 must not mutate unread/see() state');

  // Normal GET without ?peek=1 marks it seen.
  assert.equal((await call('GET', `/api/instances/${instId}`)).status, 200);
  const afterReadRow = (await json('/api')).find((w: any) => w.id === ws).series[0].instances[0];
  assert.equal(afterReadRow.unread, false, 'normal GET without ?peek=1 marks instance read');

  // Live HTTP react + close + outcome also surface cleanly in GET /api/activity.
  const sinceLive = new Date(Date.now() - 1000).toISOString();
  assert.equal((await call('POST', `/api/instances/${instId}/react`, JSON.stringify({ up: true }), b)).status, 200);
  assert.equal((await call('POST', `/api/instances/${instId}/close`, JSON.stringify({ quiet: true }), b)).status, 200);
  assert.equal((await call('POST', `/api/instances/${instId}/outcome`, JSON.stringify({ text: 'Live outcome' }), b)).status, 200);
  const liveAct = await json(`/api/activity?since=${encodeURIComponent(sinceLive)}`);
  const liveRow = liveAct.find((x: any) => x.path === 'TelemetryWS/TelemetrySeries/T1');
  assert.ok(liveRow, 'live activity includes TelemetryWS/TelemetrySeries/T1');
  assert.ok(liveRow.entries.some((e: any) => e.op === 'react' && e.up === true), 'live react surfaced');
  assert.ok(liveRow.entries.some((e: any) => e.op === 'outcome' && e.text === 'Live outcome'), 'live outcome surfaced');

  // Verify all 7 lifecycle ops from ActivityOpsWS/ActSeries/Ops surface cleanly with expected fields.
  const actList = await json('/api/activity?since=2026-10-05T00:00:00.000Z');
  const row = actList.find((x: any) => x.path === 'ActivityOpsWS/ActSeries/Ops');
  assert.ok(row, 'activity includes ActivityOpsWS/ActSeries/Ops');
  const byOp = new Map<string, any>(row.entries.map((e: any) => [e.op, e]));
  for (const op of ['signoff', 'reject', 'withdraw', 'react', 'outcome', 'delivered', 'interrupt']) {
    assert.ok(byOp.has(op), `GET /api/activity must include op=${op}`);
  }
  assert.equal(byOp.get('signoff').thread, 'c2');
  assert.equal(byOp.get('signoff').text, 'Approved');
  assert.equal(byOp.get('signoff').commit, 'abc123');
  assert.equal(byOp.get('reject').text, 'Needs rework');
  assert.equal(byOp.get('withdraw').by, 'agent');
  assert.equal(byOp.get('withdraw').see, 5);
  assert.equal(byOp.get('withdraw').run, 1);
  assert.equal(byOp.get('react').up, true);
  assert.equal(byOp.get('react').on, 2);
  assert.equal(byOp.get('outcome').item, 'inv-1');
  assert.equal(byOp.get('outcome').text, 'Clean close');
  assert.equal(byOp.get('delivered').to, 'cfo@demo.test');
  assert.equal(byOp.get('delivered').receipt, 'msg-9');
  assert.equal(byOp.get('interrupt').why, 'user_stop');
});

test('POST /api/seen-all marks caller visible unread instances read without affecting other users or hidden workspaces, and POST /website-requests rejects RollForward own host', async () => {
  const b = sessionOf(await login(bob))!;
  const { id: sharedWs } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'SeenAllShared' }))).json();
  assert.equal((await call('PUT', `/api/workspaces/${sharedWs}`, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  const { id: privateWs } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'SeenAllPrivate' }))).json();

  // Admin creates an instance in sharedWs and one in privateWs (invisible to Bob).
  const { id: sShared } = await (await call('POST', '/api/series', JSON.stringify({ workspace: sharedWs, name: 'SharedS', logins: [], autonomous: false }))).json();
  const { id: iShared } = await (await call('POST', `/api/series/${sShared}`, JSON.stringify({ label: 'S1', quiet: true }))).json();
  assert.equal((await call('POST', `/api/instances/${iShared}/comment`, JSON.stringify({ text: 'Unread for Bob', quiet: true }))).status, 200);

  const { id: sPriv } = await (await call('POST', '/api/series', JSON.stringify({ workspace: privateWs, name: 'PrivS', logins: [], autonomous: false }))).json();
  const { id: iPriv } = await (await call('POST', `/api/series/${sPriv}`, JSON.stringify({ label: 'P1', quiet: true }))).json();
  assert.equal((await call('POST', `/api/instances/${iPriv}/comment`, JSON.stringify({ text: 'Private note', quiet: true }))).status, 200);

  // Bob creates an instance in sharedWs so Admin has an unread instance too.
  const { id: sBob } = await (await call('POST', '/api/series', JSON.stringify({ workspace: sharedWs, name: 'BobS', logins: [], autonomous: false }), b)).json();
  const { id: iBob } = await (await call('POST', `/api/series/${sBob}`, JSON.stringify({ label: 'B1', quiet: true }), b)).json();
  assert.equal((await call('POST', `/api/instances/${iBob}/comment`, JSON.stringify({ text: 'Unread for Admin', quiet: true }), b)).status, 200);

  // GET /api/seen-all -> 405
  assert.equal((await call('GET', '/api/seen-all', undefined, b)).status, 405);

  const unreadOf = async (cookie: string | undefined, wsId: string, instId: string) =>
    (await json('/api', cookie)).find((w: any) => w.id === wsId)?.series.flatMap((s: any) => s.instances).find((i: any) => i.id === instId)?.unread;

  assert.equal(await unreadOf(b, sharedWs, iShared), true, 'iShared starts unread for Bob');
  assert.equal(await unreadOf(undefined, sharedWs, iBob), true, 'iBob starts unread for Admin');

  // Bob calls POST /api/seen-all -> marks Bob's visible unread instances, leaves Admin's unread intact!
  const bobMark1 = await call('POST', '/api/seen-all', '{}', b);
  assert.equal(bobMark1.status, 200);
  const bobMarked = (await bobMark1.json()).marked;
  assert.ok(bobMarked >= 1, `expected >= 1 marked for Bob, got ${bobMarked}`);
  assert.equal(await unreadOf(b, sharedWs, iShared), false, 'iShared is now read for Bob');
  assert.equal(await unreadOf(undefined, sharedWs, iBob), true, 'Admin unread state unaffected by Bob');

  // Repeat call for Bob is a no-op (marked: 0)
  const bobMark2 = await call('POST', '/api/seen-all', '{}', b);
  assert.equal(bobMark2.status, 200);
  assert.equal((await bobMark2.json()).marked, 0);

  // Bob's seen file must NOT contain privateWs's invisible instance iPriv!
  // Add Bob to privateWs now and verify iPriv is still unread for Bob (was never touched).
  assert.equal((await call('PUT', `/api/workspaces/${privateWs}`, JSON.stringify({ owners: [adminEmail], members: [bob] }))).status, 200);
  assert.equal(await unreadOf(b, privateWs, iPriv), true, 'previously invisible instance was never marked read');

  // Self-URL guard over HTTP: proposing RollForward's own Host / X-Forwarded-Host returns 400
  const selfRes = await fetch(`${base}/website-requests`, {
    method: 'POST',
    headers: { cookie: b, 'content-type': 'application/json', 'x-forwarded-host': 'orbit.neotangent.com' },
    body: JSON.stringify({ url: 'https://orbit.neotangent.com/dashboard', description: 'Accidental self URL' }),
  });
  assert.equal(selfRes.status, 400);
  assert.match(await selfRes.text(), /orbit\.neotangent\.com is RollForward's own host/i);
});

test('GET /api/instances/:id/delta returns incremental patches matching full GET and resets on authority/close/invalid', async () => {
  const { id: ws } = await (await call('POST', '/api/workspaces', JSON.stringify({ name: 'DeltaWs' }))).json();
  const { id: sid } = await (await call('POST', '/api/series', JSON.stringify({ workspace: ws, name: 'DeltaSeries', logins: [], autonomous: false }))).json();
  const { id: inst } = await (await call('POST', `/api/series/${sid}`, JSON.stringify({ label: 'D1', quiet: true }))).json();

  const initial = await json(`/api/instances/${inst}`);
  assert.equal(initial.delta, true, 'GET /api/instances/:id advertises delta support');
  // browser-audit list pagination parameters return { sessions, total, offset, limit }
  const baPage = await json(`/api/instances/${inst}/browser-audit?offset=0&limit=10`);
  assert.deepEqual(baPage, { sessions: [], total: 0, offset: 0, limit: 10 });
  // Missing or invalid afterCount resets cleanly.
  assert.equal((await json(`/api/instances/${inst}/delta`)).reset, true);
  assert.equal((await json(`/api/instances/${inst}/delta?afterCount=999&docRev=${initial.doc.rev}`)).reset, true);
  assert.equal((await json(`/api/instances/${inst}/delta?afterCount=-1&docRev=${initial.doc.rev}`)).reset, true);

  // Append a quiet comment: /delta returns only the new entry, omits doc/sums/previous when rev unchanged.
  assert.equal((await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: 'Delta comment 1', quiet: true }))).status, 200);
  const d1 = await json(`/api/instances/${inst}/delta?afterCount=${initial.log.length}&docRev=${initial.doc.rev}&prevLabel=`);
  const full1 = await json(`/api/instances/${inst}`);
  assert.equal(d1.reset, false);
  assert.equal(d1.afterCount, initial.log.length);
  assert.equal(d1.entries.length, full1.log.length - initial.log.length);
  assert.equal(d1.doc, undefined, 'unchanged doc omitted from delta');
  assert.equal(d1.sums, undefined, 'unchanged sums omitted from delta');
  assert.equal(d1.previous, undefined, 'unchanged previous omitted from delta');
  assert.deepEqual([...initial.log, ...d1.entries], full1.log);
  assert.deepEqual({ ...initial.standing, ...d1.standingDelta }, full1.standing);
  assert.deepEqual(d1.waiting, full1.waiting);
  assert.deepEqual(d1.summary, full1.summary);

  // Run an actual agent turn: /delta includes sums + previous + new entries matching full GET.
  assert.equal((await call('POST', `/api/instances/${inst}/comment`, JSON.stringify({ text: 'Trigger run for delta' }))).status, 200);
  await ran(`/api/instances/${inst}`);
  const d2 = await json(`/api/instances/${inst}/delta?afterCount=${full1.log.length}&docRev=${full1.doc.rev}&prevLabel=`);
  const full2 = await json(`/api/instances/${inst}`);
  assert.equal(d2.reset, false);
  assert.ok(d2.entries.some((e: any) => e.op === 'done'));
  assert.deepEqual([...full1.log, ...d2.entries], full2.log);
  assert.deepEqual({ ...full1.standing, ...d2.standingDelta }, full2.standing);
  assert.deepEqual(d2.sums, full2.sums);
  assert.deepEqual(d2.previous, full2.previous);

  // Close triggers reset: true so client refreshes status and standing cleanly.
  assert.equal((await call('POST', `/api/instances/${inst}/close`, JSON.stringify({ quiet: true }))).status, 200);
  const dClose = await json(`/api/instances/${inst}/delta?afterCount=${full2.log.length}&docRev=${full2.doc.rev}`);
  assert.equal(dClose.reset, true);
});

test('POST /api/messages quiet dismiss: owner-only, all ask shapes, silent invariants, noteFor settlement, and opaque batch dismissAsks', async () => {
  const bobEmail = bob, carolEmail = 'dismiss-carol@demo.test';
  const bCookie = sessionOf(await login(bobEmail))!, cCookie = sessionOf(await login(carolEmail))!;
  const ws = 'dismissws', sid = 'dm_s1', instId = 'dm_i1', privWs = 'dismisspriv', privInstId = 'dm_pi1';
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ archived: false }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, JSON.stringify({ owners: [adminEmail], members: [bobEmail] }))).status, 200);
  assert.equal((await call('PUT', `/api/series/${sid}/credentials`, JSON.stringify({ logins: [], autonomous: false }))).status, 200);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ series: sid, text: 'Series note n1' }))).status, 200);
  assert.equal((await call('PUT', `/api/workspaces/${privWs}`, JSON.stringify({ archived: false }), cCookie)).status, 200);
  const q1Seq = 2, p1Seq = 3, legacyAskSeq = 4, qToBobSeq = 5, qAnsweredByBobSeq = 6, legacyNoteSeq = 7, pNoteSeq = 8, pSeriesNoteSeq = 9, pDanglingNoteSeq = 10, privQSeq = 2;

  // Bob reads the instance once, replies to qAnsweredByBob (unread by admin!), then re-reads so Bob's unread dot is false before admin dismisses.
  await call('GET', `/api/instances/${instId}`, undefined, bCookie);
  const bobReply = await call('POST', '/api/messages', JSON.stringify({ instance: instId, thread: `c${qAnsweredByBobSeq}`, text: 'Bob answered!', quiet: true }), bCookie);
  assert.equal(bobReply.status, 200, await bobReply.text());
  await call('GET', `/api/instances/${instId}`, undefined, bCookie);

  // Record active timestamp before dismiss (must NOT move on dismiss!).
  const beforeRow = (await workspaces()).find((w: any) => w.id === ws).series.find((s: any) => s.id === sid).instances.find((i: any) => i.id === instId);
  const activeBefore = beforeRow.active;
  assert.ok(beforeRow.asks.some((a: any) => a.seq === q1Seq && a.kind === 'question' && a.excerpt === 'Old question 1?'));
  assert.ok(beforeRow.asks.some((a: any) => a.seq === p1Seq && a.kind === 'proposal'));

  // Validation guards: quiet: false -> 400; files -> 400; non-owner (even named --to Bob!) -> 403; non-ask -> 409; direct legacy path -> 404.
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${q1Seq}`, how: 'dismiss', quiet: false }))).status, 400);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${q1Seq}`, how: 'dismiss', files: ['upload/attachments/a.txt'] }))).status, 400);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${qToBobSeq}`, how: 'dismiss' }), bCookie)).status, 403, 'collaborator named on --to cannot quietly dismiss');
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${q1Seq}`, how: 'dismiss' }), bCookie)).status, 403, 'non-owner cannot dismiss');
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: 'c999', how: 'dismiss' }), bCookie)).status, 403, 'QD-4: owner check runs before target existence check');
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${legacyNoteSeq}`, how: 'dismiss' }))).status, 409, 'non-ask comment cannot be dismissed');
  assert.equal((await call('POST', `/api/instances/${instId}/dismiss`, JSON.stringify({ thread: `c${q1Seq}` }))).status, 404, 'no legacy /dismiss path');

  // Snapshot before dismiss to test /delta parity immediately after dismiss!
  const beforeDetail = await json(`/api/instances/${instId}?peek=1`);

  // Owner quietly dismisses q1, p1 (with note), legacyAsk, pNote (c7 -> aside), pSeriesNote (n1 -> noteDecision), and pDanglingNote (n999 -> safe 200 without noteDecision!).
  const d1 = await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${q1Seq}`, how: 'dismiss' }));
  assert.equal(d1.status, 200);
  const d1Body = await d1.json();
  assert.equal(d1Body.ok, true);
  assert.equal(d1Body.id, `c${q1Seq}`);

  // TEST-03: /delta immediately after dismiss returns reset:false, includes dismiss with no standingDelta, and matches dismissibleAsks with full GET!
  const dAfter = await json(`/api/instances/${instId}/delta?afterCount=${beforeDetail.log.length}&docRev=${beforeDetail.doc.rev}&prevLabel=&peek=1`);
  const fullAfterD1 = await json(`/api/instances/${instId}?peek=1`);
  assert.equal(dAfter.reset, false);
  assert.equal(dAfter.entries.length, 1);
  assert.equal(dAfter.entries[0].op, 'dismiss');
  assert.equal(dAfter.standingDelta[dAfter.entries[0].seq], undefined);
  assert.deepEqual(dAfter.dismissibleAsks, fullAfterD1.dismissibleAsks);

  // Duplicate dismiss -> 409; signoff/reject on dismissed proposal -> 409
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${q1Seq}`, how: 'dismiss' }))).status, 409);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${p1Seq}`, how: 'dismiss', text: 'Already handled' }))).status, 200);
  const lateSignoff = await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${p1Seq}`, how: 'approve', quiet: true }));
  assert.equal(lateSignoff.status, 409);
  assert.match(await lateSignoff.text(), /was dismissed already/);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${legacyAskSeq}`, how: 'dismiss' }))).status, 200);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${pNoteSeq}`, how: 'dismiss' }))).status, 200);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${pSeriesNoteSeq}`, how: 'dismiss' }))).status, 200);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ instance: instId, id: `c${pDanglingNoteSeq}`, how: 'dismiss' }))).status, 200, 'QD-1: dangling noteFor dismisses cleanly without 500');

  // Verify silent invariants BEFORE admin opens the instance:
  // 1) No run started / queued
  const st = await json('/api/status');
  assert.equal(st.running.some((r: any) => r.path === 'DismissWs/DismissSeries/D1'), false);
  assert.equal(st.queued.some((r: any) => r.path === 'DismissWs/DismissSeries/D1'), false);
  // 2) Bob's unread collaborator reply is STILL waiting on admin (not swallowed by dismiss!)
  const afterAdminRow = (await workspaces()).find((w: any) => w.id === ws).series.find((s: any) => s.id === sid).instances.find((i: any) => i.id === instId);
  assert.ok(afterAdminRow.asks.some((a: any) => a.who === adminEmail && a.kind === 'note'), 'unread collaborator reply survives quiet dismiss');
  // 3) active timestamp did NOT advance on dismiss (no sidebar yank!)
  assert.equal(afterAdminRow.active, activeBefore, 'dismiss must not bump instance active timestamp');
  // 4) Bob does NOT get a blue unread dot from admin's quiet dismiss!
  const afterBobRow = (await workspaces(bCookie)).find((w: any) => w.id === ws).series.find((s: any) => s.id === sid).instances.find((i: any) => i.id === instId);
  assert.equal(afterBobRow.unread, false, 'dismiss must not trigger teammate unread blue dots');
  // 5) Dismiss entries are NOT in standing (no fake UI pending spinner), and legacyNote settled as aside
  const detail = await json(`/api/instances/${instId}?peek=1`);
  for (const e of detail.log.filter((x: any) => x.op === 'dismiss')) {
    assert.equal(detail.standing[e.seq], undefined, 'dismiss must not produce standing entry');
    assert.equal(e.quiet, true);
  }
  assert.equal(detail.noteStates[`c${legacyNoteSeq}`]?.op, 'aside', 'dismissing noteFor proposal settles legacy note as aside');
  assert.deepEqual(detail.dismissibleAsks, [qToBobSeq]);
  // 6) Activity log records dismiss entries with thread, on, text
  const activity = await json('/api/activity');
  const dmActivity = activity.find((x: any) => x.path === 'DismissWs/DismissSeries/D1');
  assert.ok(dmActivity?.entries.some((e: any) => e.op === 'dismiss' && e.on === p1Seq && e.thread === `c${p1Seq}` && e.text === 'Already handled'));

  // Bounded batch dismissAsks: validation + cross-workspace oracle prevention!
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ dismissAsks: [] }))).status, 400);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ dismissAsks: [{ instance: instId, id: `c${qToBobSeq}` }], quiet: false }))).status, 400);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ dismissAsks: Array.from({ length: 101 }, () => ({ instance: instId, id: 'c1' })) }))).status, 400);
  assert.equal((await call('POST', '/api/messages', JSON.stringify({ dismissAsks: [{ instance: instId, id: 'n1' }] }))).status, 400);

  // Batch with: 1 valid ask (qToBob), 1 duplicate of same ask, 1 already-dismissed ask, 1 non-existent instance, 1 invisible Carol instance (cross-workspace!)
  const batchRes = await call('POST', '/api/messages', JSON.stringify({
    dismissAsks: [
      { instance: instId, id: `c${qToBobSeq}` },
      { instance: instId, id: `c${qToBobSeq}` },
      { instance: instId, id: `c${q1Seq}` },
      { instance: 'nonexistent123', id: 'c1' },
      { instance: privInstId, id: `c${privQSeq}` },
    ],
    text: 'Batch cleanup',
  }));
  assert.equal(batchRes.status, 200);
  const batch = await batchRes.json();
  assert.equal(batch.dismissed.length, 1);
  assert.equal(batch.dismissed[0].instance, instId);
  assert.equal(batch.dismissed[0].id, `c${qToBobSeq}`);
  assert.equal(batch.skipped.length, 4);
  // Every skipped entry (duplicate, already dismissed, nonexistent, cross-workspace) returns the EXACT SAME opaque reason!
  assert.deepEqual(new Set(batch.skipped.map((x: any) => x.reason)), new Set(['not dismissible']));
  // Carol's private ask was NOT touched
  const privDetail = await (await call('GET', `/api/instances/${privInstId}?peek=1`, undefined, cCookie)).json();
  assert.equal(privDetail.log.some((e: any) => e.op === 'dismiss'), false);

  // QD-2 / TEST-03: non-admin Bob querying invisible privInstId vs nonexistent123 gets identical opaque skipped reasons!
  const bobBatch = await (await call('POST', '/api/messages', JSON.stringify({
    dismissAsks: [
      { instance: privInstId, id: `c${privQSeq}` },
      { instance: 'nonexistent123', id: 'c1' },
      { instance: instId, id: `c${qToBobSeq}` },
    ],
  }), bCookie)).json();
  assert.deepEqual(bobBatch.dismissed, []);
  assert.deepEqual(bobBatch.skipped.map((x: any) => x.reason), ['not dismissible', 'not dismissible', 'not dismissible']);
  // Verify pSeriesNoteSeq stamped noteDecision+noteFor while pDanglingNoteSeq omitted them.
  const finalDetail = await json(`/api/instances/${instId}?peek=1`);
  const dSeriesNote = finalDetail.log.find((e: any) => e.op === 'dismiss' && e.on === pSeriesNoteSeq);
  const dDangling = finalDetail.log.find((e: any) => e.op === 'dismiss' && e.on === pDanglingNoteSeq);
  assert.equal(dSeriesNote?.noteDecision, true);
  assert.equal(dSeriesNote?.noteFor, 'n1');
  assert.equal(dDangling?.noteDecision, undefined);
  assert.equal(dDangling?.noteFor, undefined);
});
