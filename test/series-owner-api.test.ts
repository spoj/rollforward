import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { idp } from './idp.ts';
import { migrateFixtureMessages, writeLegacyFixtureTree } from './owner-fixture.ts';

const admin = 'admin@demo.test', alice = 'alice@demo.test', bob = 'bob@demo.test', colleague = 'colleague@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-owner-api-')), root = join(tmp, 'data');
let proc: ChildProcess, base: string, entra: Awaited<ReturnType<typeof idp>>;
const cookies: Record<string, string> = {};
const request = (method: string, path: string, body?: unknown, who = admin) => fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });
async function json(path: string, who = admin) {
  const res = await request('GET', path, undefined, who);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}
async function ok(method: string, path: string, body: unknown, who = admin) {
  const res = await request(method, path, body, who);
  assert.equal(res.status, 200, await res.clone().text());
  return res;
}
const settings = (sid: string) => JSON.parse(readFileSync(join(root, 'series', sid, 'series.json'), 'utf8'));
async function series(name: string, who = alice, extra = {}) {
  return (await (await ok('POST', '/api/series', { workspace: 'ws', name, logins: [], autonomous: false, ...extra }, who)).json()).id as string;
}

before(async () => {
  mkdirSync(join(root, '.rf'), { recursive: true });
  writeLegacyFixtureTree(root, {
    workspaces: { ws: { name: 'Workspace', owners: [admin], members: [alice, bob, colleague] }, dest: { name: 'Destination', owners: [admin], members: [alice, bob] } },
    series: { history: { name: 'History', workspace: 'ws' }, unowned: { name: 'Unowned', workspace: 'ws' }, noted: { name: 'Noted', workspace: 'dest' } },
  });
  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify({ [alice]: { role: 'user' } }));
  writeFileSync(join(root, '.rf', 'session.key'), randomBytes(32), { mode: 0o600 });
  writeFileSync(join(root, '.rf', 'seal.key'), randomBytes(32), { mode: 0o600 });
  writeFileSync(join(root, '.rf', 'execpolicy-cache.json'), JSON.stringify({ version: 1, entries: [] }));
  mkdirSync(join(root, '.rf', 'browser-spool'), { recursive: true });
  writeFileSync(join(root, '.rf', 'browser-spool', 'ephemeral.json'), '{}');
  mkdirSync(join(root, '.rf', 'browser-manifests', 'historical'), { recursive: true });
  writeFileSync(join(root, '.rf', 'browser-manifests', 'historical', 'sess1.json'), '{"inst":"historical"}');
  mkdirSync(join(root, '.rf', 'runs', 'r1'), { recursive: true });
  writeFileSync(join(root, '.rf', 'runs', 'r1', 'meta.json'), '{}');
  mkdirSync(join(root, '.rf', 'ca'), { recursive: true });
  writeFileSync(join(root, '.rf', 'ca', 'ca.key'), 'private-ca-key', { mode: 0o600 });
  writeFileSync(join(root, '.rf', 'ca', 'ca.crt'), 'public-ca-cert');
  const aliceHash = createHash('sha256').update(alice).digest('hex').slice(0, 16);
  mkdirSync(join(root, '.rf', 'people', aliceHash, 'index'), { recursive: true });
  writeFileSync(join(root, '.rf', 'people', aliceHash, 'index', 'mail.ndjson.zst'), 'cache');
  mkdirSync(join(root, 'series', 'history'), { recursive: true });
  mkdirSync(join(root, 'series', 'unowned'));
  writeFileSync(join(root, 'series', 'unowned', 'series.json'), JSON.stringify({ version: 1, epoch: 0, since: '' }));
  const at = '2026-10-01T00:00:00.000Z';
  writeFileSync(join(root, 'series', 'history', 'series.json'), JSON.stringify({ version: 1, owner: alice, epoch: 1, since: at, consent: { by: alice, at, workspace: 'ws', logins: [], autonomous: false } }));
  for (const [id, label] of [['historical', 'Past'], ['historical-current', 'Present']]) {
    const inst = join(root, 'instances', id);
    mkdirSync(join(inst, 'working'), { recursive: true });
    mkdirSync(join(inst, 'upload'));
    writeFileSync(join(inst, 'instance.json'), JSON.stringify({ label, series: 'history' }));
    writeFileSync(join(inst, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
    const entries: object[] = [
      { by: colleague, op: 'create', logins: [] },
      { by: 'server', op: 'run', run: 1, runner: 'executor@demo.test', initiator: 'initiator@demo.test', upto: 1 },
      { by: 'server', op: 'done', run: 1, seen: 1, cost: 0.25, aborted: false },
      { by: 'agent', op: 'comment', thread: 'c4', text: 'Approve content?', ask: 'proposal', to: colleague, run: 1 },
    ];
    if (id === 'historical-current') {
      entries.push(
        { by: 'agent', op: 'comment', thread: 'c5', text: 'Approve stamped content?', ask: 'proposal', to: colleague, run: 1, authorityOwner: alice, authorityEpoch: 1 },
        { by: 'agent', op: 'comment', thread: 'c6', text: 'Need confirmation?', ask: 'question', to: colleague, run: 1, authorityOwner: alice, authorityEpoch: 1 },
      );
    }
    writeFileSync(join(inst, 'log.jsonl'), entries.map((e, i) => JSON.stringify({ seq: i + 1, at, ...e }) + '\n').join(''));
  }
  const caused = join(root, 'instances', 'caused');
  mkdirSync(join(caused, 'working'), { recursive: true });
  mkdirSync(join(caused, 'upload'));
  writeFileSync(join(caused, 'instance.json'), JSON.stringify({ label: 'Cause', series: 'history' }));
  writeFileSync(join(caused, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
  writeFileSync(join(caused, 'log.jsonl'), [
    { by: colleague, op: 'create' },
    { by: alice, op: 'comment', text: 'Initiate', authorityOwner: alice, authorityEpoch: 1 },
    { by: 'server', op: 'run', run: 1, runner: alice, initiator: alice, provenance: { cause: 2 }, authority: { version: 1, owner: alice, epoch: 1, workspace: 'ws', logins: [], autonomous: false }, upto: 2 },
    { by: 'server', op: 'done', run: 1, seen: 2, cost: 0.1, aborted: false },
  ].map((e, i) => JSON.stringify({ seq: i + 1, at, ...e }) + '\n').join(''));
  // An earlier version's proposal for a series note, in flight across the upgrade.
  mkdirSync(join(root, 'series', 'noted', 'notes'), { recursive: true });
  writeFileSync(join(root, 'series', 'noted', 'series.json'), JSON.stringify({ version: 1, owner: alice, epoch: 1, since: at, consent: { by: alice, at, workspace: 'dest', logins: [], autonomous: false } }));
  writeFileSync(join(root, 'series', 'noted', 'notes', 'log.jsonl'), JSON.stringify({ seq: 1, at, by: bob, op: 'note', text: 'Use the new template' }) + '\n');
  const noted = join(root, 'instances', 'noted-proposal');
  mkdirSync(join(noted, 'working'), { recursive: true });
  mkdirSync(join(noted, 'upload'));
  writeFileSync(join(noted, 'instance.json'), JSON.stringify({ label: 'Proposed', series: 'noted' }));
  writeFileSync(join(noted, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(noted, 'log.jsonl'), [
    { by: alice, op: 'create', authorityOwner: alice, authorityEpoch: 1 },
    { by: 'agent', op: 'comment', thread: 'c2', text: 'Adopt n1?', ask: 'proposal', noteFor: 'n1', noteEpoch: 1, authorityOwner: alice, authorityEpoch: 1 },
  ].map((e, i) => JSON.stringify({ seq: i + 1, at, ...e }) + '\n').join(''));
  const nowAt = new Date().toISOString();
  for (const [id, label, tail] of [
    ['autoclosed', 'AutoClosed', [{ by: 'server', op: 'close' }, { by: 'server', op: 'outcome', text: 'Closed automatically after 24h idle' }]],
    ['legacyaband', 'LegacyAband', [{ by: bob, op: 'abandon' }]],
    ['peeroutcome', 'PeerOutcome', [{ by: alice, op: 'close' }, { by: colleague, op: 'outcome', text: 'Adjusted after close' }]],
  ] as const) {
    const dir = join(root, 'instances', id);
    mkdirSync(join(dir, 'working'), { recursive: true });
    mkdirSync(join(dir, 'upload'));
    writeFileSync(join(dir, 'instance.json'), JSON.stringify({ label, series: 'history' }));
    writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'closed', items: [] }));
    writeFileSync(join(dir, 'log.jsonl'), [{ by: alice, op: 'create' }, ...tail].map((e, i) => JSON.stringify({ seq: i + 1, at: nowAt, ...e }) + '\n').join(''));
  }
  for (const who of [alice, bob]) {
    const dir = join(root, '.rf', 'people', createHash('sha256').update(who).digest('hex').slice(0, 16));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'logins.json'), JSON.stringify([{ id: 'synthetic', kind: 'synthetic', name: 'Synthetic', since: at, offers: [{ id: 'source:x', name: 'X' }, { id: 'source:y', name: 'Y' }, { id: 'web:unapproved', name: 'Unapproved' }] }]));
  }
  migrateFixtureMessages(root);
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
  for (const who of [admin, alice, bob, colleague]) {
    const res = await entra.signIn(base, who);
    cookies[who] = res.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  }
});

after(async () => {
  if (proc?.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); }
  entra?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('startup refuses legacy authority before backups, recovery or other data mutation', () => {
  const legacy = join(tmp, 'legacy');
  mkdirSync(join(legacy, '.rf'), { recursive: true });
  const raw = '{"workspaces":{},"series":{}}';
  writeFileSync(join(legacy, '.rf', 'tree.json'), raw);
  const child = spawnSync(process.execPath, ['src/server.ts', legacy, '0'], { env: { ...process.env, ...entra.env(base) }, encoding: 'utf8', timeout: 5000 });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /legacy data: convert it with scripts\/migrate-storage-v2\.ts \(docs\/deploy\.md\)/);
  assert.equal(readFileSync(join(legacy, '.rf', 'tree.json'), 'utf8'), raw);
  assert.equal(existsSync(join(legacy, '.rf-backups')), false);
  assert.equal(existsSync(join(legacy, '.rf', 'authority-format.json')), false);
});

test('startup .rf-backups excludes master keys, ca.key, browser-spool, runs, and per-user index caches', () => {
  const snaps = readdirSync(join(root, '.rf-backups'));
  assert.ok(snaps.length >= 1, 'startup created a .rf-backups snapshot');
  const snap = join(root, '.rf-backups', snaps.at(-1)!);
  const aliceHash = createHash('sha256').update(alice).digest('hex').slice(0, 16);
  assert.equal(existsSync(join(snap, 'tree.json')), true);
  assert.equal(existsSync(join(snap, 'ca', 'ca.crt')), true);
  for (const excluded of ['session.key', 'seal.key', 'execpolicy-cache.json', 'browser-spool', 'browser-manifests', 'index', 'runs', join('ca', 'ca.key'), join('people', aliceHash, 'index')]) {
    assert.equal(existsSync(join(snap, excluded)), false, `.rf-backups must not copy ${excluded}`);
  }
});

test('server auto-close outcomes and legacy abandons do not surface in recentOutcomes Waiting', async () => {
  const insts = (await json('/api', alice)).flatMap((w: any) => w.series).find((s: any) => s.id === 'history').instances;
  const byId = (id: string) => insts.find((i: any) => i.id === id);
  assert.equal(byId('autoclosed').outcomes, 1);
  assert.equal(byId('autoclosed').recentOutcomes, 0, 'server auto-close outcome must not pollute Waiting');
  assert.equal(byId('legacyaband').outcomes, 1, 'legacy abandon projects into outcomes');
  assert.equal(byId('legacyaband').recentOutcomes, 0, 'legacy abandon must not pollute Waiting');
  assert.equal(byId('peeroutcome').recentOutcomes, 1, 'collaborator outcome still surfaces in Waiting');
});

test('managers are told about missing and ineligible series owners', async () => {
  const ownership = async (who = admin) => (await json('/api/status', who)).ownership;
  assert.equal((await json('/api')).flatMap(w => w.series).find(s => s.id === 'unowned').ownerUnavailable, true);
  assert.deepEqual((await ownership()).find(s => s.path === 'Workspace/Unowned'), { id: 'unowned', path: 'Workspace/Unowned', text: 'Unowned has no owner' });
  assert.deepEqual(await ownership(colleague), []);
  const sid = await series('Unavailable', bob);
  await ok('PUT', `/users/${bob}`, { disabled: true });
  assert.match((await ownership()).find(s => s.id === sid).text, /can no longer run Unavailable/);
  await ok('PUT', `/users/${bob}`, { disabled: false });
  const signed = await entra.signIn(base, bob);
  cookies[bob] = signed.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  assert.equal((await ownership()).some(s => s.id === sid), false);
  await ok('PUT', '/api/workspaces/ws', { remove: bob, force: true });
  assert.equal((await ownership()).some(s => s.id === sid), true);
  await ok('PUT', '/api/workspaces/ws', { add: bob, as: 'member' });
  await ok('PUT', `/api/series/${sid}`, { archived: true });
  assert.equal((await ownership()).some(s => s.id === sid), false);
});

test("a decision on an earlier version's proposal for a series note still names the note, so a rollback finds it settled", async () => {
  await ok('POST', '/api/messages', { instance: 'noted-proposal', id: 'c2', how: 'reject', quiet: true }, alice);
  const decision = (await json('/api/instances/noted-proposal', alice)).log.at(-1);
  assert.equal(decision.op, 'reject');
  assert.equal(decision.noteDecision, true);
  assert.equal(decision.noteFor, 'n1');
});

test('non-owners cannot create instances, comment, upload, or react inside an instance; series notes are a chronological log without settling or notices', async () => {
  const sid = await series('Inbox');
  assert.equal((await request('POST', `/api/series/${sid}`, { label: 'Jan', quiet: true }, colleague)).status, 403);
  const { id } = await (await ok('POST', `/api/series/${sid}`, { label: 'Jan', quiet: true }, alice)).json();
  assert.equal((await request('POST', '/api/messages', { instance: id, text: 'Rate changed' }, colleague)).status, 403);
  assert.equal((await request('POST', `/api/instances/${id}/upload?name=note.txt`, { text: 'New input' }, colleague)).status, 403);
  const { id: n } = await (await ok('POST', '/api/messages', { series: sid, text: 'Rate changed' }, colleague)).json();
  const notices = async () => (await json('/api/status', alice)).noteNotices.filter(x => x.path === 'Workspace/Inbox');
  assert.deepEqual(await notices(), [], 'series notes emit no Waiting on you notices');
  const list = await json(`/api/series/${sid}/notes`, alice);
  assert.deepEqual(list.map(x => [x.id, x.by, x.text, x.settled]), [[n, colleague, 'Rate changed', undefined]]);
  await ok('POST', '/api/messages', { instance: id, text: 'Thanks', quiet: true }, alice);
  await json(`/api/instances/${id}`, alice);
  await ok('PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: true }, alice);
  await ok('PUT', `/api/wakes/${id}`, { at: '2099-01-01' }, alice);
  assert.equal((await request('POST', '/api/messages', { series: sid, id: n, how: 'taken', text: 'Checked the rate' }, alice)).status, 400, 'series notes cannot be settled');
  assert.deepEqual(await notices(), []);
  const historical = (await json('/api')).flatMap(w => w.series).find(s => s.id === 'history').instances.find(i => i.id === 'historical');
  assert.equal(historical.asks.some(a => a.started), false, 'a run has read the historical creation');
  assert.deepEqual((await json('/api/instances/historical', colleague)).waiting, [{ who: alice, seq: 4 }], 'unstamped legacy proposal falls back to owner rather than waiting on colleague');
  assert.equal((await request('POST', '/api/instances/historical-current/react', { on: 5, up: true }, colleague)).status, 403);
  await ok('POST', '/api/instances/historical-current/react', { on: 5, up: true }, alice);
  assert.deepEqual((await json('/api/instances/historical-current', colleague)).waiting, [{ who: alice, seq: 4 }, { who: colleague, seq: 5 }, { who: colleague, seq: 6 }], 'reacting and opening acknowledge no agent proposal');
});

test('series notes do not appear in Waiting on you or the old Waiting feed', async () => {
  const sid = await series('Legacy Waiting');
  const { id } = await (await ok('POST', `/api/series/${sid}`, { label: 'Jan', quiet: true }, alice)).json();
  assert.equal((await request('POST', '/api/messages', { instance: id, text: 'Method for this period.' }, colleague)).status, 403);
  const n = (await (await ok('POST', '/api/messages', { series: sid, text: 'Method for later periods.' }, colleague)).json()).id;
  const n2 = (await (await ok('POST', '/api/messages', { series: sid, text: 'Second note.' }, colleague)).json()).id;
  const waits = async (who: string) => (await json('/api/status', who)).asks.filter(a => a.path.startsWith('Workspace/Legacy Waiting'));
  assert.deepEqual(await waits(alice), []);
  assert.deepEqual(await waits(colleague), []);
  assert.deepEqual((await json('/api/status', alice)).noteNotices.filter(a => a.path.startsWith('Workspace/Legacy Waiting')), []);
  assert.deepEqual((await json('/api/status', colleague)).noteNotices.filter(a => a.path.startsWith('Workspace/Legacy Waiting')), []);
  assert.equal((await request('POST', '/api/messages', { series: sid, id: n2, dismiss: 'open' }, alice)).status, 400);
  assert.equal((await request('POST', '/api/messages', { series: sid, id: n, how: 'aside', text: 'Unneeded.' }, alice)).status, 400);
  const listed = await json(`/api/series/${sid}/notes`, alice);
  assert.deepEqual(listed.map(x => [x.id, x.text]), [[n, 'Method for later periods.'], [n2, 'Second note.']]);
});

test('admins author series without a capability grant', async () => {
  assert.equal((await request('POST', '/api/series', { workspace: 'ws', name: 'Admin series' })).status, 200);
});

test('creation establishes sole owner; omitted selection is not empty consent; tasks retain owner on promotion', async () => {
  const sid = await series('Explicit');
  assert.equal(settings(sid).owner, alice);
  assert.deepEqual(settings(sid).consent.logins, []);
  const omitted = await (await ok('POST', '/api/series', { workspace: 'ws', name: 'Omitted' }, alice)).json();
  assert.equal(settings(omitted.id).owner, alice);
  assert.equal(settings(omitted.id).consent, undefined);
  const task = await (await ok('POST', '/api/series', { workspace: 'ws', single: true, logins: [], autonomous: false }, alice)).json();
  assert.equal((await json(`/api/instances/${task.instance}`)).owner.by, alice);
  await ok('PUT', `/api/series/${task.id}/credentials`, { logins: [], autonomous: false }, alice);
  assert.equal((await request('POST', `/api/series/${task.id}/promote`, { name: 'Promoted' }, colleague)).status, 403, 'regular member cannot promote another owner\'s task');
  await ok('POST', `/api/series/${task.id}/promote`, { name: 'Promoted' }, admin);
  assert.equal(settings(task.id).owner, alice);
});

test('legacy creation credentials cannot silently authorize a whole-series ceiling', async () => {
  const res = await request('POST', '/api/series', { workspace: 'ws', name: 'Stale client', logins: [] }, alice);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /series.*autonomous|update.*client/i);
});

test('only the series owner creates new instances; collaborator and non-owner admin creation is refused', async () => {
  const sid = await series('Creators');
  for (const who of [colleague, admin]) {
    assert.equal((await request('POST', `/api/series/${sid}`, { label: who }, who)).status, 403);
    assert.equal((await request('POST', `/api/series/${sid}/instances`, { label: who }, who)).status, 403);
  }
  const { id } = await (await ok('POST', `/api/series/${sid}`, { label: 'OwnerInst', quiet: true }, alice)).json();
  const detail = await json(`/api/instances/${id}`, alice);
  assert.equal(detail.log[0].by, alice);
  assert.equal(detail.owner.by, alice);
  assert.equal(detail.runner, undefined);
  assert.equal(detail.queued, false);
  assert.equal(detail.log.some(e => e.op === 'wake'), false);
  assert.equal((await request('POST', `/api/series/${sid}`, { label: 'Old client', logins: [] }, alice)).status, 410);
});

test('old assignment, credentials and sharing endpoints are explicit 410 failures', async () => {
  for (const action of ['assign', 'takeover', 'logins', 'assignees']) {
    assert.equal((await request(action === 'assignees' ? 'GET' : 'POST', `/api/instances/historical/${action}`, action === 'assignees' ? undefined : {})).status, 410);
  }
  assert.equal((await request('PUT', '/api/series/history', { share: true, logins: [] })).status, 410);
});

test('only owner selects an explicit credential ceiling; additions preserve epoch and reductions invalidate it', async () => {
  const sid = await series('Ceiling');
  const path = `/api/series/${sid}/credentials`, epoch = settings(sid).epoch;
  assert.equal((await request('PUT', path, { logins: ['source:x'], autonomous: false })).status, 403);
  assert.equal((await request('PUT', path, { autonomous: false }, alice)).status, 400);
  assert.equal((await request('PUT', path, { logins: [], autonomous: 'yes' }, alice)).status, 400);
  assert.equal((await request('PUT', path, { logins: ['not-offered'], autonomous: false }, alice)).status, 400);
  await ok('PUT', path, { logins: ['source:x'], autonomous: true }, alice);
  assert.equal(settings(sid).epoch, epoch);
  assert.deepEqual(settings(sid).consent.logins, ['source:x']);
  const saved = settings(sid);
  assert.equal((await request('PUT', path, { logins: ['source:x', 'web:unapproved'], autonomous: true }, alice)).status, 400);
  assert.deepEqual(settings(sid), saved, 'invalid website selection neither succeeds silently nor destroys existing consent');
  await ok('PUT', path, { logins: ['source:x', 'source:y'], autonomous: true }, alice);
  assert.equal(settings(sid).epoch, epoch);
  await ok('PUT', path, { logins: ['source:x'], autonomous: true }, alice);
  assert.equal(settings(sid).epoch, epoch + 1);
  await ok('PUT', path, { logins: [], autonomous: false }, alice);
  assert.equal(settings(sid).epoch, epoch + 2);
  assert.deepEqual(settings(sid).consent.logins, []);
});

test('a named collaborator can decide only an explicitly stamped current-epoch proposal, not an unstamped legacy one, and named answers are text-only', async () => {
  const path = '/api/instances/historical-current';
  const before = await json(path, colleague);
  assert.deepEqual(before.waiting, [{ who: alice, seq: 4 }, { who: colleague, seq: 5 }, { who: colleague, seq: 6 }], 'unstamped legacy proposal falls back to owner; stamped asks wait on colleague');
  assert.deepEqual(before.decidableProposals, [5]);
  assert.deepEqual(before.answerableAsks, [6]);
  assert.equal((await request('POST', path + '/signoff', { thread: 'c4' }, colleague)).status, 409, 'unstamped legacy proposal cannot grant collaborator execution authority');
  assert.equal((await json(path, colleague)).log.length, before.log.length, 'refused unstamped signoff appends nothing');
  // Qualified named question answer rejects files and extra control fields (403) with zero log mutation, and accepts text-only reply.
  const att = await (await fetch(base + path + '/attach?name=owner.txt', { method: 'POST', headers: { cookie: cookies[alice] }, body: 'owner-file' })).json() as { file: string };
  assert.equal((await request('POST', path + '/comment', { thread: 'c6', text: 'With file', files: [att.file] }, colleague)).status, 403, 'named answer with files is refused');
  for (const extra of [{ to: alice }, { ask: 'question' }, { request: true }, { for: 'n1' }]) {
    assert.equal((await request('POST', path + '/comment', { thread: 'c6', text: 'Extra field', ...extra }, colleague)).status, 403, `named answer with ${Object.keys(extra)[0]} is refused`);
  }
  assert.equal((await json(path, colleague)).log.length, before.log.length, 'refused answers append nothing');
  await ok('POST', path + '/comment', { thread: 'c6', text: 'Text-only confirmation' }, colleague);
  await ok('POST', path + '/signoff', { thread: 'c5' }, colleague);
  assert.equal((await request('POST', path + '/comment', { thread: 'c5', text: 'A named collaborator reply' }, colleague)).status, 403);
  assert.equal((await request('POST', path + '/upload?name=note.txt', { text: 'Collaborator input' }, colleague)).status, 403);
  const detail = await json(path);
  assert.equal(detail.log.find(e => e.op === 'signoff').by, colleague);
  assert.equal(detail.standing[detail.log.find(e => e.op === 'signoff').seq], 'answer');
  assert.equal(detail.queued, true);
  assert.equal(detail.log.filter(e => e.op === 'run').length, 1);
  assert.equal((await request('POST', path + '/close', {}, colleague)).status, 403);
});

test('transfer clears consent, updates all projections and retains immutable execution history', async () => {
  const before = await json('/api/runs'), epoch = settings('history').epoch;
  const closedHistory = readFileSync(join(root, 'series/history/content/Cause/log.jsonl'), 'utf8');
  assert.equal(before.find(r => r.path.endsWith('/Past')).runner, 'executor@demo.test');
  assert.equal(before.find(r => r.path.endsWith('/Past')).initiator, 'initiator@demo.test');
  assert.deepEqual(before.find(r => r.path.endsWith('/Cause')).started, { op: 'comment', by: alice });
  const owners = await json('/api/series/history/owners');
  assert.ok(owners.includes(bob));
  assert.equal((await request('PUT', '/api/series/history/owner', { owner: bob }, colleague)).status, 403);
  assert.equal((await request('PUT', '/api/series/history/owner', { owner: 'group-id' })).status, 400);
  await ok('PUT', '/api/series/history/owner', { owner: bob });
  assert.equal(settings('history').owner, bob);
  assert.equal(readFileSync(join(root, 'series/history/content/Cause/log.jsonl'), 'utf8'), closedHistory, 'transfer does not append bookkeeping to closed records');
  assert.equal(settings('history').consent, undefined);
  assert.equal(settings('history').epoch, epoch + 1);
  const detail = await json('/api/instances/historical');
  assert.equal(detail.owner.by, bob);
  assert.equal(detail.starts, false);
  assert.equal(detail.log.at(-1).op, 'authority');
  const listed = (await json('/api')).flatMap(w => w.series).find(s => s.id === 'history');
  assert.equal(listed.owner, bob);
  assert.equal(listed.instances[0].owner, bob);
  assert.equal(listed.instances[0].assigned, undefined);
  assert.equal((await json('/api/status')).assigned, undefined);
  assert.deepEqual(await json('/api/runs'), before);
  await ok('PUT', '/api/series/history/credentials', { logins: [], autonomous: false }, bob);
  const held = await json('/api/instances/historical', bob);
  assert.equal(held.starts, true);
  assert.equal((await request('POST', '/api/instances/historical/signoff', { thread: 'c4' }, colleague)).status, 409);
  assert.equal((await request('POST', '/api/messages', { instance: 'historical', id: 'c4', how: 'reject' }, bob)).status, 409);
  const after = await json('/api/instances/historical', bob);
  assert.deepEqual(after.log, held.log, 'a stale legacy proposal records no decision');
  assert.deepEqual(after.waiting, []);
  assert.deepEqual(after.decidableProposals, []);
  assert.equal(after.queued, false);
  await ok('PUT', '/api/series/history/owner', { owner: alice }, bob);
  assert.equal(settings('history').epoch, epoch + 2);
  assert.equal(settings('history').consent, undefined);
});

test('a collaborator cannot delete the owner\'s authorized schedule', async () => {
  const sid = await series('Protected schedule', alice, { autonomous: true });
  const wake = await (await ok('PUT', `/api/wakes/${sid}`, { at: '2099-01-01', label: 'Next' }, alice)).json();
  assert.equal((await request('DELETE', `/api/wakes/${wake.id}`, undefined, colleague)).status, 403);
  await ok('DELETE', `/api/wakes/${wake.id}`, undefined, alice);
});

test('requests route to current owner and only that owner can Start either target kind', async () => {
  const sid = await series('Requests');
  const { id: existing } = await (await ok('POST', `/api/series/${sid}`, { label: 'Existing', quiet: true }, alice)).json();
  for (const target of [sid, existing]) {
    await ok('PUT', `/api/wakes/${target}`, { at: 'now', ...(target === sid && { label: 'Requested' }), text: 'Collaborator request' }, colleague);
    let pending;
    for (let n = 0; n < 100; n++) {
      pending = (await json('/api')).flatMap(w => w.series).find(s => s.id === sid).requests.find(r => target === sid ? !r.target : r.target === existing);
      if (pending) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(pending, 'wake became a non-executing request');
    assert.equal(pending.who, alice);
    for (const who of [admin, colleague]) assert.equal((await request('POST', `/api/requests/${pending.id}`, {}, who)).status, 403);
    assert.equal((await request('POST', `/api/requests/${pending.id}`, { logins: [] }, alice)).status, 410);
    const accepted = await (await ok('POST', `/api/requests/${pending.id}`, {}, alice)).json();
    const detail = await json(`/api/instances/${accepted.id}`);
    assert.equal(detail.owner.by, alice);
    assert.equal(detail.log.filter(e => e.op === 'run').length, 0);
    assert.equal(detail.queued, true);
  }
});

test('unresolved migrated series stay readable without inferring creator, newest runner or admin', async () => {
  const listed = (await json('/api')).flatMap(w => w.series).find(s => s.id === 'unowned');
  assert.equal(listed.owner, null);
  await ok('PUT', '/api/series/unowned/owner', { owner: alice });
  assert.equal(settings('unowned').owner, alice);
  assert.equal(settings('unowned').consent, undefined);
});

test('a workspace manager transfers ownership without lending execution consent', async () => {
  const sid = await series('Manager assignment');
  await ok('PUT', `/api/series/${sid}/owner`, { owner: bob });
  assert.equal(settings(sid).owner, bob);
  assert.equal(settings(sid).consent, undefined);
  assert.equal((await request('PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: false })).status, 403);
  assert.equal((await request('POST', '/api/series', { workspace: 'ws', name: 'Authoring' })).status, 200);
});

test('an enabled workspace member can receive ownership before their first sign-in', async () => {
  const incoming = 'incoming@demo.test', sid = await series('Incoming');
  await ok('PUT', '/users', { roles: { [incoming]: 'user' } });
  await ok('PUT', '/api/workspaces/ws', { add: incoming });
  assert.ok((await json(`/api/series/${sid}/owners`)).includes(incoming));
  await ok('PUT', `/api/series/${sid}/owner`, { owner: incoming });
  assert.equal(settings(sid).owner, incoming);
  assert.equal(settings(sid).consent, undefined);
});

test('membership safeguard includes empty owned series; force withdraws consent without replacement', async () => {
  const sid = await series('Empty ownership', bob);
  assert.equal((await request('PUT', '/api/workspaces/ws', { remove: bob })).status, 409);
  await ok('PUT', '/api/workspaces/ws', { remove: bob, force: true });
  assert.equal(settings(sid).owner, bob);
  assert.equal(settings(sid).consent, undefined);
  assert.equal(settings(sid).epoch, 2);
  await ok('PUT', '/api/workspaces/ws', { add: bob });
  assert.equal(settings(sid).consent, undefined);
});

test('move preserves owner and clears workspace-bound authority', async () => {
  const sid = await series('Moving');
  const inst = await (await ok('POST', `/api/series/${sid}`, { label: 'Period', quiet: true }, alice)).json();
  const closed = await (await ok('POST', `/api/series/${sid}`, { label: 'Closed', quiet: true }, alice)).json();
  await ok('POST', `/api/instances/${closed.id}/close`, { quiet: true }, alice);
  await json(`/api/instances/${inst.id}`);
  await ok('PUT', '/api/proposals/ws', { kind: 'move', series: sid, to: 'dest' });
  await ok('POST', '/api/proposals/ws', { owners: [], members: [] });
  assert.equal(settings(sid).owner, alice);
  assert.equal(settings(sid).consent, undefined);
  assert.equal(settings(sid).epoch, 2);
  await ok('PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: false }, alice);
  assert.equal(settings(sid).consent.workspace, 'dest');
  const row = (await json('/api')).flatMap(w => w.series).flatMap(s => s.instances).find(i => i.id === inst.id);
  assert.equal(row.unread, false, 'the accepting manager does not receive unread news of their own authority withdrawal');
  const openDetail = await json(`/api/instances/${inst.id}`);
  assert.deepEqual(
    openDetail.log.filter((e: { op: string }) => e.op === 'authority').map((e: { by: string; owner: string; epoch: number; workspace: string }) => ({ by: e.by, owner: e.owner, epoch: e.epoch, workspace: e.workspace })),
    [{ by: admin, owner: alice, epoch: 2, workspace: 'ws' }, { by: admin, owner: alice, epoch: 2, workspace: 'dest' }],
  );
  const closedDetail = await json(`/api/instances/${closed.id}`);
  assert.equal(closedDetail.log.some((e: { op: string }) => e.op === 'authority'), false, 'closed history is unchanged');
});

test('merge records destination workspace authority boundary on open instances without mutating closed history', async () => {
  const { id: srcWs } = await (await ok('POST', '/api/workspaces', { name: 'Merge Source' })).json();
  await ok('PUT', `/api/workspaces/${srcWs}`, { members: [alice] });
  const { id: sid } = await (await ok('POST', '/api/series', { workspace: srcWs, name: 'Merged', logins: [], autonomous: false }, alice)).json();
  const openInst = await (await ok('POST', `/api/series/${sid}`, { label: 'Open', quiet: true }, alice)).json();
  const closedInst = await (await ok('POST', `/api/series/${sid}`, { label: 'Done', quiet: true }, alice)).json();
  await ok('POST', `/api/instances/${closedInst.id}/close`, { quiet: true }, alice);
  await json(`/api/instances/${openInst.id}`);
  await ok('PUT', `/api/proposals/${srcWs}`, { kind: 'merge', to: 'dest' });
  await ok('POST', `/api/proposals/${srcWs}`, { owners: [], members: [] });
  assert.equal(settings(sid).epoch, 2);
  const row = (await json('/api')).flatMap(w => w.series).flatMap(s => s.instances).find(i => i.id === openInst.id);
  assert.equal(row.unread, false, 'the accepting manager sees no unread news before opening the instance');
  const openDetail = await json(`/api/instances/${openInst.id}`);
  assert.deepEqual(
    openDetail.log.filter((e: { op: string }) => e.op === 'authority').map((e: { by: string; owner: string; epoch: number; workspace: string }) => ({ by: e.by, owner: e.owner, epoch: e.epoch, workspace: e.workspace })),
    [{ by: admin, owner: alice, epoch: 2, workspace: srcWs }, { by: admin, owner: alice, epoch: 2, workspace: 'dest' }],
  );
  const closedDetail = await json(`/api/instances/${closedInst.id}`);
  assert.equal(closedDetail.log.some((e: { op: string }) => e.op === 'authority'), false);
});

test('deletion retains the captured executor and initiator, not the current owner or original creator', async () => {
  await ok('POST', '/api/instances/historical/delete', {});
  const row = (await json('/api/runs')).find(r => r.path.endsWith('/Past'));
  assert.equal(row.runner, 'executor@demo.test');
  assert.equal(row.initiator, 'initiator@demo.test');
  assert.equal(row.cost, 0.25);
});

test('signout explicitly withdraws owner authority before later sign-in', async () => {
  const sid = await series('Signout', bob), epoch = settings(sid).epoch;
  await ok('PUT', `/users/${bob}`, { signout: true });
  assert.equal(settings(sid).owner, bob);
  assert.equal(settings(sid).epoch, epoch + 1);
  assert.equal(settings(sid).consent, undefined);
  const res = await entra.signIn(base, bob);
  cookies[bob] = res.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  assert.equal(settings(sid).consent, undefined);
});

test('disable revokes even empty owned series and enabling never restores old consent', async () => {
  const sid = await series('Disable', bob);
  await ok('PUT', `/users/${bob}`, { disabled: true });
  assert.equal(settings(sid).consent, undefined);
  const epoch = settings(sid).epoch;
  await ok('PUT', `/users/${bob}`, { disabled: false });
  const res = await entra.signIn(base, bob);
  cookies[bob] = res.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  assert.equal(settings(sid).consent, undefined);
  assert.equal(settings(sid).epoch, epoch);
  await ok('PUT', `/api/series/${sid}/credentials`, { logins: [], autonomous: false }, bob);
});

test('run-read legacy notes disappear, quiet answers wait, and agent asks and notes keep their reply lifecycle', async () => {
  const { waitsOn } = await import('../src/messages.ts');
  const log = [
    { seq: 1, op: 'create', by: colleague },
    { seq: 2, op: 'comment', by: colleague },
    { seq: 3, op: 'upload', by: colleague },
    { seq: 4, op: 'comment', by: 'agent', ask: 'question', thread: 'c4' },
    { seq: 5, op: 'comment', by: 'agent', note: true, thread: 'c5' },
    { seq: 6, op: 'done', by: 'server', seen: 3 },
    { seq: 7, op: 'comment', by: colleague },
  ];
  const waiting = () => waitsOn({ copied: 0, log }, alice, 0, 0).map(x => x.e.seq);
  assert.deepEqual(waiting(), [4, 5, 7]);
  log.push({ seq: 8, op: 'authority', by: alice });
  assert.deepEqual(waiting(), [4, 5, 7]);
  log.push({ seq: 9, op: 'wake', by: 'server' });
  assert.deepEqual(waiting(), [4, 5, 7]);
  log.push({ seq: 10, op: 'react', by: alice });
  assert.deepEqual(waiting(), [4, 5]);
});

test('authority mutation persists epoch and revokes tokens synchronously before waiting for physical retirement', async () => {
  const source = readFileSync('src/server.ts', 'utf8'), start = source.indexOf('function changeAuthority('), end = source.indexOf('\nfunction withdrawOwner(', start);
  const events: string[] = [], settings = { version: 1, owner: bob, epoch: 9, since: 'now' };
  let finish!: () => void, token = true;
  const retired = new Promise<void>(resolve => { finish = resolve; });
  const change = runInNewContext(stripTypeScriptTypes(source.slice(start, end)) + '\nchangeAuthority', {
    saveSeriesSettings: (_dir, s) => { assert.equal(s.epoch, 9); events.push('saved'); },
    seriesDir: sid => sid,
    retireSeries: () => { token = false; events.push('revoked'); return retired; },
  });
  let done = false;
  const result = change('target', settings, admin, 'transfer').then(() => { done = true; });
  assert.equal(token, false);
  assert.deepEqual(events, ['saved', 'revoked']);
  await Promise.resolve();
  assert.equal(done, false);
  finish();
  await result;
  assert.equal(done, true);
});

test('R9-2: Close still checks ownership and unpublished browser audit with deferred compaction', async () => {
  const sid = await series('PendingAuditClose', alice);
  const created = await (await ok('POST', `/api/series/${sid}/instances`, { label: 'pending-audit' }, alice)).json() as { id: string };
  const browsersPath = join(root, '.rf', 'browsers.json');
  const prev = existsSync(browsersPath) ? readFileSync(browsersPath, 'utf8') : undefined;
  const cap = 'defer-close-compaction';
  await ok('PUT', '/capabilities', { cap, add: [alice] });
  try {
    writeFileSync(browsersPath, JSON.stringify({
      'sess-open': { inst: created.id, run: 1, site: 'erp', email: alice, since: '', writeback: false, file: 'browser/run 1 erp.jsonl', auditV2: true, phase: 'open' },
    }));
    // Non-owner must receive 403 even while an audited browser session is pending (no 409 state oracle)
    const rNonOwner = await request('POST', `/api/instances/${created.id}/close`, {}, bob);
    assert.equal(rNonOwner.status, 403);
    const rOpen = await request('POST', `/api/instances/${created.id}/close`, {}, alice);
    assert.equal(rOpen.status, 409);
    assert.match(await rOpen.text(), /browser audit is still finishing/);
    // Instance must NOT be stuck with closing=true after 409 rejection (subsequent rename/edits stay allowed)
    const rRename = await request('POST', `/api/instances/${created.id}/rename?as=pending-audit-renamed`, {}, alice);
    assert.equal(rRename.status, 200, await rRename.text());

    writeFileSync(browsersPath, JSON.stringify({
      'sess-open': { inst: created.id, run: 1, site: 'erp', email: alice, since: '', writeback: false, file: 'browser/run 1 erp.jsonl', auditV2: true, phase: 'sealed' },
    }));
    const rSealed = await request('POST', `/api/instances/${created.id}/close`, {}, alice);
    assert.equal(rSealed.status, 409);

    // Already-published session awaiting only remote DELETE ack does not block close
    writeFileSync(browsersPath, JSON.stringify({
      'sess-open': { inst: created.id, run: 1, site: 'erp', email: alice, since: '', writeback: false, file: 'browser/run 1 erp.jsonl', auditV2: true, phase: 'published' },
    }));
    const dir = join(root, 'series', sid, 'content', 'pending-audit-renamed');
    const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    assert.equal(init.status, 0, init.stderr?.toString());
    const lock = join(dir, '.git', 'gc.pid');
    writeFileSync(lock, `${process.pid} ${hostname()}`);
    const rPub = await request('POST', `/api/instances/${created.id}/close`, {}, alice);
    assert.equal(rPub.status, 200, await rPub.text());
    assert.ok(existsSync(lock), 'Close did not try to compact the closed instance');
    rmSync(lock);
  } finally {
    await ok('PUT', '/capabilities', { cap, remove: [alice] });
    if (prev !== undefined) writeFileSync(browsersPath, prev);
    else rmSync(browsersPath, { force: true });
  }
});
