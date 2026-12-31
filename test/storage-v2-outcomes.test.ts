import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthorityFormat, AUTHORITY_FORMAT } from '../src/authority-format.ts';
import { commit, committed } from '../src/git.ts';
import { eventsFile, eventsMetaFile, jsonLines, notesDir } from '../src/message-store.ts';
import { sandboxArgs } from '../src/sandbox.ts';
import { closedBefore, createInstance, instance, openStore, renameInstance, replaceReadOnly, seriesDir } from '../src/store.ts';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { authority } from '../src/logins.ts';
import { active, message, recordOutcome, remove, resolveFor, seriesView } from '../src/waker.ts';
import { ownSeries, snapshotFiles } from './owner-fixture.ts';
import { idp } from './idp.ts';

const alice = 'alice@demo.test', bob = 'bob@demo.test', admin = 'admin@demo.test';
const aliceWho = { name: 'Alice', email: alice };

function setupRoot(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'rf-v2-core-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  checkAuthorityFormat(root);
  initSystem(root);
  openStore(root);
  writeJson('users.json', {
    [alice]: { name: 'Alice', role: 'user' },
    [bob]: { name: 'Bob', role: 'user' },
    [admin]: { name: 'Admin', role: 'admin' },
  });
  return root;
}

test('sandbox bind mounts: other reachable series emit 1 series RO mount, own series pins instances for mid-run rename, RO precedes RW, /pylib outside /work, and permanent 0555 .check/working', async t => {
  const root = setupRoot(t);
  saveTree({
    workspaces: { w: { name: 'Finance', owners: [alice], members: [bob] } },
    series: {
      sa: { name: 'Payroll', workspace: 'w' },
      sb: { name: 'Treasury', workspace: 'w' },
    },
  });
  ownSeries('sa', alice, [], true);
  ownSeries('sb', alice, [], true);

  const aInsts = [];
  for (let i = 1; i <= 25; i++) {
    const inst = createInstance('sa', `A-${i}`, alice);
    if (i <= 20) await inst.close(aliceWho);
    aInsts.push(inst);
  }
  const bInsts = [];
  for (let i = 1; i <= 25; i++) {
    const inst = createInstance('sb', `B-${i}`, alice);
    if (i <= 20) await inst.close(aliceWho);
    bInsts.push(inst);
  }
  // Add a legacy abandoned instance in series A and a deleted hole in series B.
  const legAb = createInstance('sa', 'A-legacy-abandoned', alice);
  appendFileSync(eventsFile(seriesDir('sa'), legAb.id), jsonLines([{ seq: 2, at: new Date().toISOString(), by: alice, op: 'abandon' }]));
  replaceReadOnly(join(legAb.dir, 'screen.json'), JSON.stringify({ rev: 2, status: 'abandoned', items: [] }));
  const delInst = createInstance('sb', 'B-deleted', alice);
  delInst.markDeleted(alice, { cost: 0, runs: [] });
  delInst.clear();
  openStore(root);

  const openInst = instance(aInsts[24].id);
  const lease = authority(openInst);
  const v = seriesView('sa', lease, openInst);

  // Other reachable series (sb, 25 instances) uses 1 content mount; own series (sa, 26 instances + .notes)
  // pins each entry directly onto /work tmpfs so mid-run renames keep /work/Finance/Payroll/<startLabel> intact.
  const workSeriesMounts = v.ro.filter(([, dst]) => !dst.endsWith('/AGENTS.md'));
  const sbMounts = workSeriesMounts.filter(([, dst]) => dst.startsWith('/work/Finance/Treasury'));
  const saMounts = workSeriesMounts.filter(([, dst]) => dst.startsWith('/work/Finance/Payroll'));
  assert.deepEqual(sbMounts, [[join(seriesDir('sb'), 'content'), '/work/Finance/Treasury']]);
  assert.equal(saMounts.length, 27, 'own series mounts .notes plus 26 non-deleted instances');
  assert.ok(saMounts.some(([src, dst]) => src === openInst.dir && dst === '/work/Finance/Payroll/A-25'));
  // view.names includes all 51 non-deleted instances (including legacy abandoned) and excludes deleted hole.
  assert.equal(Object.keys(v.names).length, 51);
  assert.equal(v.names['/work/Finance/Payroll/A-legacy-abandoned'], legAb.id);
  assert.equal(v.names['/work/Finance/Treasury/B-deleted'], undefined);

  // Verify sandboxArgs mount ordering: work.ro BEFORE work.rw BEFORE --remount-ro /work, and /pylib RW outside /work.
  const args = sandboxArgs({
    cwd: v.instance,
    socketDir: '/tmp/sock',
    home: '/tmp/home',
    tmp: '/tmp/tmp',
    ro: [['/app/prompt.md', '/app/prompt.md']],
    rw: [[v.pylib, '/pylib']],
    work: {
      ro: v.ro.filter(([src]) => existsSync(src)),
      rw: [[join(openInst.dir, 'working'), `${v.instance}/working`], [join(openInst.dir, 'session'), `${v.instance}/session`]],
    },
    env: { PYTHONPATH: '/pylib', PIP_TARGET: '/pylib' },
  });
  const pairs: [string, string, string][] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--ro-bind' || args[i] === '--bind') pairs.push([args[i], args[i + 1], args[i + 2]]);
  }
  const workRoSb = pairs.filter(([op, , dst]) => op === '--ro-bind' && dst.startsWith('/work/Finance/Treasury'));
  assert.equal(workRoSb.length, 1, 'exactly 1 series --ro-bind mount for 25 instances in other reachable series');

  const idxOwnInstRo = args.indexOf('/work/Finance/Payroll/A-25');
  const idxWorkingRw = args.indexOf(`${v.instance}/working`);
  const idxRemountWork = args.findIndex((a, i) => a === '--remount-ro' && args[i + 1] === '/work');
  assert.ok(idxOwnInstRo > 0 && idxWorkingRw > idxOwnInstRo && idxRemountWork > idxWorkingRw,
    'instance --ro-bind precedes own working/session --bind which precedes --remount-ro /work');

  const pylibMount = pairs.find(([, , dst]) => dst === '/pylib');
  assert.deepEqual(pylibMount, ['--bind', join(seriesDir('sa'), '.pylib'), '/pylib']);
  assert.equal(args[args.indexOf('PYTHONPATH') + 1], '/pylib');
  assert.equal(args[args.indexOf('PIP_TARGET') + 1], '/pylib');

  // Missing-target wake-check uses 2 series content mounts (O(series)) and permanent empty 0555 content/.check/working.
  const checkView = seriesView('sa', lease);
  assert.deepEqual(checkView.ro.filter(([, dst]) => !dst.endsWith('/AGENTS.md')), [
    [join(seriesDir('sa'), 'content'), '/work/Finance/Payroll'],
    [join(seriesDir('sb'), 'content'), '/work/Finance/Treasury'],
  ]);
  assert.equal(checkView.instance, '/work/Finance/Payroll/.check');
  const checkWorking = join(seriesDir('sa'), 'content', '.check', 'working');
  assert.equal(statSync(checkWorking).mode & 0o777, 0o555);
  assert.deepEqual(readdirSync(checkWorking), []);
  assert.equal(resolveFor({ view: checkView }, '..'), 'sa');
  assert.equal(resolveFor({ view: checkView }, '../A-1'), aInsts[0].id);
});

test('crash-safe renameInstance recovery, guards, internal closed rename git-cleanliness, and deleted label reuse', async t => {
  const root = setupRoot(t);
  saveTree({
    workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
    series: { s: { name: 'Monthly', workspace: 'w' } },
  });
  ownSeries('s', alice);

  // 1) Normal open rename updates content/<label>, meta.json, instance.json, and dynamic Projection path.
  const inst = createInstance('s', 'Draft', alice);
  await renameInstance(inst, 'Final');
  assert.equal(inst.label, 'Final');
  assert.equal(inst.dir, join(seriesDir('s'), 'content', 'Final'));
  assert.equal(existsSync(join(seriesDir('s'), 'content', 'Draft')), false);
  assert.deepEqual(JSON.parse(readFileSync(eventsMetaFile(seriesDir('s'), inst.id), 'utf8')), { label: 'Final' });
  assert.equal(JSON.parse(readFileSync(join(inst.dir, 'instance.json'), 'utf8')).label, 'Final');
  // Projection writes to the NEW path, never the old Draft dir.
  inst.append(alice, 'comment', { thread: 'c2', text: 'After rename' });
  assert.equal(existsSync(join(seriesDir('s'), 'content', 'Draft')), false);
  assert.match(readFileSync(join(inst.dir, 'log.jsonl'), 'utf8'), /After rename/);

  // 2) Simulated crash BEFORE renameSync (meta.json has { label, was }, content/<was> still exists).
  const metaPath = eventsMetaFile(seriesDir('s'), inst.id);
  replaceReadOnly(metaPath, JSON.stringify({ label: 'Recovered', was: 'Final' }));
  chmodSync(metaPath, 0o600);
  openStore(root);
  const rec = instance(inst.id);
  assert.equal(rec.label, 'Recovered');
  assert.equal(rec.dir, join(seriesDir('s'), 'content', 'Recovered'));
  assert.equal(existsSync(join(seriesDir('s'), 'content', 'Final')), false);
  assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), { label: 'Recovered' });

  // 3) Simulated crash AFTER renameSync before clearing `was`.
  writeFileSync(metaPath, JSON.stringify({ label: 'Recovered', was: 'OldStale' }));
  openStore(root);
  assert.deepEqual(JSON.parse(readFileSync(metaPath, 'utf8')), { label: 'Recovered' });

  // 4) Closed instance refuses non-internal rename with 409, but allows internal move/merge rename without touching instance.json (git-clean!).
  await instance(inst.id).close(aliceWho);
  await assert.rejects(renameInstance(instance(inst.id), 'Blocked'), { status: 409 });
  const closedInst = instance(inst.id);
  const beforeInstanceJson = readFileSync(join(closedInst.dir, 'instance.json'), 'utf8');
  await renameInstance(closedInst, 'Recovered 2', { internal: true });
  assert.equal(closedInst.label, 'Recovered 2');
  assert.equal(closedInst.dir, join(seriesDir('s'), 'content', 'Recovered 2'));
  assert.equal(readFileSync(join(closedInst.dir, 'instance.json'), 'utf8'), beforeInstanceJson, 'internal rename preserves instance.json');
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'instance.json'], { cwd: closedInst.dir, encoding: 'utf8' }), '', 'closed internal rename leaves instance.json git-clean');

  // 5) Deleting an instance moves it to deleted/<id>/ and frees its label for reuse across restart.
  const reusable = createInstance('s', 'Q1', alice);
  await remove(reusable, alice, () => ({ cost: 0, runs: [] }));
  assert.equal(reusable.dir, join(seriesDir('s'), 'deleted', reusable.id));
  assert.equal(existsSync(join(seriesDir('s'), 'content', 'Q1')), false);
  assert.deepEqual(readdirSync(reusable.dir).sort(), ['instance.json', 'log.jsonl', 'screen.json']);
  const reused = createInstance('s', 'Q1', alice);
  assert.equal(reused.dir, join(seriesDir('s'), 'content', 'Q1'));
  openStore(root);
  assert.equal(instance(reusable.id).hole, true);
  assert.equal(instance(reusable.id).dir, join(seriesDir('s'), 'deleted', reusable.id));
  assert.equal(instance(reused.id).hole, false);
  assert.equal(instance(reused.id).dir, join(seriesDir('s'), 'content', 'Q1'));

  // 6) F1: createInstance and renameInstance reject .notes, .check, and any leading dot.
  for (const bad of ['.notes', '.check', '.hidden', '.', '..']) {
    assert.throws(() => createInstance('s', bad, alice), { status: 400 });
    await assert.rejects(renameInstance(instance(reused.id), bad), { status: 400 });
  }

  // 7) Should-fix #2: if renameSync fails after writing meta.json { label, was }, meta.json is restored to { label: old }.
  const contentDir = join(seriesDir('s'), 'content');
  const q1MetaPath = eventsMetaFile(seriesDir('s'), reused.id);
  chmodSync(contentDir, 0o555);
  try {
    await assert.rejects(renameInstance(instance(reused.id), 'Q1-fail'), /EACCES/);
  } finally {
    chmodSync(contentDir, 0o755);
  }
  assert.deepEqual(JSON.parse(readFileSync(q1MetaPath, 'utf8')), { label: 'Q1' }, 'failed renameSync restores meta.json');
  openStore(root, undefined, true);
  assert.equal(instance(reused.id).label, 'Q1', 'failed rename is NOT rolled forward on restart');
});

test('read-only openStore (--verify-only) never mutates disk, maps legacy abandoned without rewriting screen.json, and fails when repair is needed', async t => {
  const root = setupRoot(t);
  saveTree({
    workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
    series: { s: { name: 'Audit', workspace: 'w' } },
  });
  ownSeries('s', alice);

  const inst = createInstance('s', '2026-01', alice);
  // Seed a legacy abandoned instance with screen.json status === 'abandoned' and matching log.jsonl.
  const abandonEntry = { seq: 2, at: new Date().toISOString(), by: alice, op: 'abandon' };
  appendFileSync(eventsFile(seriesDir('s'), inst.id), jsonLines([abandonEntry]));
  appendFileSync(join(inst.dir, 'log.jsonl'), jsonLines([abandonEntry]));
  replaceReadOnly(join(inst.dir, 'screen.json'), JSON.stringify({ rev: 2, status: 'abandoned', items: [] }, null, 1));

  const cleanSnap = snapshotFiles(root);
  openStore(root, undefined, true);
  assert.deepEqual(snapshotFiles(root), cleanSnap, 'readOnly openStore writes zero bytes on a clean store with legacy abandoned');
  assert.equal(instance(inst.id).doc.status, 'closed');
  assert.equal(instance(inst.id).isLegacyAbandoned(), true);
  assert.equal(JSON.parse(readFileSync(join(inst.dir, 'screen.json'), 'utf8')).status, 'abandoned', 'screen.json left untouched on disk');

  // Repair case 1: torn tail in events.jsonl.
  appendFileSync(eventsFile(seriesDir('s'), inst.id), '{"seq":3');
  const tornSnap = snapshotFiles(root);
  assert.throws(() => openStore(root, undefined, true), /torn last line/);
  assert.deepEqual(snapshotFiles(root), tornSnap, 'readOnly openStore refuses torn tail without truncating');
  openStore(root); // normal repair fixes it

  // Repair case 2: interrupted rename marker in meta.json.
  const openInst = createInstance('s', '2026-02', alice);
  const metaPath = eventsMetaFile(seriesDir('s'), openInst.id);
  writeFileSync(metaPath, JSON.stringify({ label: '2026-02-new', was: '2026-02' }));
  const renameSnap = snapshotFiles(root);
  assert.throws(() => openStore(root, undefined, true), /interrupted rename/);
  assert.deepEqual(snapshotFiles(root), renameSnap, 'readOnly openStore refuses interrupted rename without renaming');
  openStore(root); // normal repair finishes rename

  // Repair case 3: out-of-sync log.jsonl projection.
  const afterRename = instance(openInst.id);
  writeFileSync(join(afterRename.dir, 'log.jsonl'), '');
  const projSnap = snapshotFiles(root);
  assert.throws(() => openStore(root, undefined, true), /projection out of sync/);
  assert.deepEqual(snapshotFiles(root), projSnap, 'readOnly openStore refuses stale projection without rewriting');
  openStore(root);

  // Repair case 4 (Should-fix #6): missing content/.check/working directory fails readOnly verification without creating it.
  const checkWorking = join(seriesDir('s'), 'content', '.check', 'working');
  rmSync(checkWorking, { recursive: true, force: true });
  const checkSnap = snapshotFiles(root);
  assert.throws(() => openStore(root, undefined, true), /missing \.check\/working/);
  assert.deepEqual(snapshotFiles(root), checkSnap, 'readOnly openStore refuses missing .check/working without creating it');
  openStore(root);
  assert.equal(existsSync(checkWorking), true);
});

test('decoupled close, kind-free outcomes, legacy projection, prompt injection, summary metrics, and HTTP routes', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-v2-http-')), root = join(tmp, 'data');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  checkAuthorityFormat(root);
  const entra = await idp();
  t.after(() => entra.close());
  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['src/server.ts', root, String(port)], {
    cwd: join(import.meta.dirname, '..'),
    env: { ...process.env, ...entra.env(base), HOME: tmp, RF_SCRATCH: join(tmp, 'scratch'), RF_ADMINS: admin, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (proc.exitCode === null) { proc.kill('SIGTERM'); await once(proc, 'exit'); } });
  let err = '';
  proc.stderr.on('data', d => { err += d; });
  await new Promise<void>((ok, fail) => {
    proc.stdout.on('data', d => String(d).includes('rollforward on') && ok());
    proc.once('exit', code => fail(new Error(`server exited ${code}: ${err}`)));
  });

  const signIn = async (who: string) => (await entra.signIn(base, who)).headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
  const adminCookie = await signIn(admin), aliceCookie = await signIn(alice), bobCookie = await signIn(bob);
  const call = (method: string, path: string, body?: unknown, cookie = aliceCookie) =>
    fetch(base + path, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });

  const { id: ws } = await (await call('POST', '/api/workspaces', { name: 'Ops' }, adminCookie)).json();
  assert.equal((await call('PUT', `/api/workspaces/${ws}`, { owners: [admin], members: [alice, bob] }, adminCookie)).status, 200);
  const { id: sid } = await (await call('POST', '/api/series', { workspace: ws, name: 'Close', logins: [], autonomous: false }, aliceCookie)).json();
  const { id: q1 } = await (await call('POST', `/api/series/${sid}`, { label: 'Q1', quiet: true }, aliceCookie)).json();
  const { id: q2 } = await (await call('POST', `/api/series/${sid}`, { label: 'Q2', quiet: true }, aliceCookie)).json();

  // /abandon and /correct routes are deleted (404).
  assert.equal((await call('POST', `/api/instances/${q1}/abandon`, {}, aliceCookie)).status, 404);
  assert.equal((await call('POST', `/api/instances/${q1}/correct`, { kind: 'wrong', text: 'old' }, aliceCookie)).status, 404);

  // /outcome refused on open instance (409).
  assert.equal((await call('POST', `/api/instances/${q1}/outcome`, { text: 'too early' }, aliceCookie)).status, 409);

  // Frictionless close freezes Q1; closed rename is refused with 409.
  assert.equal((await call('POST', `/api/instances/${q1}/close`, { quiet: true }, aliceCookie)).status, 200);
  assert.equal((await call('POST', `/api/instances/${q1}/rename?as=Q1-renamed`, {}, aliceCookie)).status, 409);

  // Non-steerer (bob, member) gets 403 on /outcome; empty text gets 400.
  assert.equal((await call('POST', `/api/instances/${q1}/outcome`, { text: 'not allowed' }, bobCookie)).status, 403);
  assert.equal((await call('POST', `/api/instances/${q1}/outcome`, { text: '   ' }, aliceCookie)).status, 400);

  // Owner (alice) records an outcome -> counts in `outcomes`, NOT in `recentOutcomes` (since by === owner).
  const r1 = await call('POST', `/api/instances/${q1}/outcome`, { text: 'owner note', see: q2 }, aliceCookie);
  assert.equal(r1.status, 200);
  let sum = await (await call('GET', `/api/instances/${q1}/summary`, undefined, aliceCookie)).json();
  assert.equal(sum.outcomes, 1);
  assert.equal(sum.recentOutcomes, 0);
  assert.equal('corrections' in sum, false);
  assert.equal('wrong' in sum, false);

  // Workspace manager (admin !== owner alice) records an outcome -> increments BOTH `outcomes` and `recentOutcomes`!
  const r2 = await call('POST', `/api/instances/${q1}/outcome`, { text: 'adjusted in Q2' }, adminCookie);
  assert.equal(r2.status, 200);
  sum = await (await call('GET', `/api/instances/${q1}/summary`, undefined, aliceCookie)).json();
  assert.equal(sum.outcomes, 2);
  assert.equal(sum.recentOutcomes, 1);

  // Verify Q1 log has `op: 'outcome'` with no `kind`, and Q2 log has `op: 'corrected'` backlink.
  const q1Detail = await (await call('GET', `/api/instances/${q1}`, undefined, aliceCookie)).json();
  const q2Detail = await (await call('GET', `/api/instances/${q2}`, undefined, aliceCookie)).json();
  const outEntries = q1Detail.log.filter((e: any) => e.op === 'outcome');
  assert.equal(outEntries.length, 2);
  assert.equal('kind' in outEntries[0], false);
  assert.equal(outEntries[0].see.inst, q2);
  assert.equal(q2Detail.log.some((e: any) => e.op === 'corrected' && e.inst === q1), true);

  // M1: PUT /api/wakes/:series allows reusing a deleted instance's label.
  const { id: qDel } = await (await call('POST', `/api/series/${sid}`, { label: 'Q-Reuse', quiet: true }, aliceCookie)).json();
  assert.equal((await call('POST', `/api/instances/${qDel}/delete`, {}, adminCookie)).status, 200);
  const reuseWake = await call('PUT', `/api/wakes/${sid}`, { at: '+1h', label: 'Q-Reuse', text: 'reused slot' }, aliceCookie);
  assert.equal(reuseWake.status, 200, await reuseWake.clone().text());

  // The owner dismisses outcomes from Waiting on you: up to the one they were shown, on their own list, with nothing logged or lost.
  const { id: sid2 } = await (await call('POST', '/api/series', { workspace: ws, name: 'Dismissals', logins: [], autonomous: false }, aliceCookie)).json();
  const { id: d1 } = await (await call('POST', `/api/series/${sid2}`, { label: 'D1', quiet: true }, aliceCookie)).json();
  assert.equal((await call('POST', `/api/instances/${d1}/close`, { quiet: true }, aliceCookie)).status, 200);
  const record = async (text: string) => assert.equal((await call('POST', `/api/instances/${d1}/outcome`, { text }, adminCookie)).status, 200);
  const dismissOutcomes = async (body: object, cookie = aliceCookie) => (await call('POST', '/api/messages', { instance: d1, ...body }, cookie)).status;
  const waits = async () => (await call('GET', `/api/instances/${d1}/summary`, undefined, aliceCookie)).json();
  const logLength = async () => (await (await call('GET', `/api/instances/${d1}`, undefined, aliceCookie)).json()).log.length;
  await record('first');
  const shown = (await waits()).lastOutcome;
  assert.equal(Number.isInteger(shown), true, 'the summary names the latest outcome that waits');
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown }, adminCookie), 403, 'only the series owner dismisses');
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown }, bobCookie), 403);
  for (const bad of [0, -1, 1.5, '3', null, true]) assert.equal(await dismissOutcomes({ dismissOutcomes: bad }), 400, `refuses ${JSON.stringify(bad)}`);
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown, how: 'dismiss' }), 400, 'takes nothing else');
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown + 1000 }), 404, 'an outcome not there yet cannot be dismissed ahead');
  assert.equal((await waits()).recentOutcomes, 1, 'a refused dismissal changes nothing');
  await record('came after the page was drawn');
  const logged = await logLength();
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown }), 200);
  let left = await waits();
  assert.deepEqual([left.outcomes, left.recentOutcomes], [2, 1], 'one recorded since still waits, and all are still counted');
  assert.ok(left.lastOutcome > shown);
  assert.equal(await dismissOutcomes({ dismissOutcomes: left.lastOutcome }), 200);
  assert.equal(await dismissOutcomes({ dismissOutcomes: shown }), 200, 'an older page dismissing again brings nothing back');
  left = await waits();
  assert.deepEqual([left.outcomes, left.recentOutcomes, left.lastOutcome], [2, 0, undefined]);
  assert.equal(await logLength(), logged, 'dismissing logs nothing on the closed instance');

  // Stop server and check in-process outcomes(), closedBefore(), and message() projection with legacy ops!
  proc.kill('SIGTERM');
  await once(proc, 'exit');

  initSystem(root);
  openStore(root);
  const q1Inst = instance(q1);
  // Append legacy correction and legacy abandon on another closed instance in same series to verify projection & closedBefore().
  const q0 = createInstance(sid, 'Q0', alice);
  await q0.close(aliceWho);
  q0.append(alice, 'correction', { kind: 'wrong', text: 'stale FX rate' });
  const qLegAb = createInstance(sid, 'Q0b', alice);
  appendFileSync(eventsFile(seriesDir(sid), qLegAb.id), jsonLines([{ seq: 2, at: new Date().toISOString(), by: alice, op: 'abandon' }]));
  openStore(root);

  assert.deepEqual(instance(q0.id).outcomes().map(o => o.text), ['wrong: stale FX rate']);
  assert.deepEqual(instance(qLegAb.id).outcomes().map(o => o.text), ['abandoned']);
  assert.equal(instance(qLegAb.id).isLegacyAbandoned(), true);

  const q2Inst = instance(q2);
  const priorClosed = closedBefore(q2Inst).map(i => i.label);
  assert.deepEqual(priorClosed, ['Q0', 'Q1'], 'closedBefore excludes legacy abandoned Q0b');

  const prompt = message(q2Inst, 1, q2Inst.log, true);
  // Q0 sorts first as a period but its correction was recorded after both Q1 outcomes.
  assert.match(prompt, /Outcomes on earlier instances: Q1: "owner note", see Q2; Q1: "adjusted in Q2"; Q0: "wrong: stale FX rate"\./);
  assert.doesNotMatch(prompt, /Q0b/);
});

test('rename succeeds during active run, returns 409 while closing, and active run /outcome enforces same-series and forces see=run.inst.id', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-v2-run-guards-')), root = join(tmp, 'data');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const out = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { mkdirSync } from 'node:fs';
    import { createServer } from 'node:net';
    import { PassThrough } from 'node:stream';
    import { mock } from 'node:test';
    import { idp } from './test/idp.ts';
    import { checkAuthorityFormat } from './src/authority-format.ts';
    import { initSystem, saveTree, writeJson } from './src/system.ts';
    import { ownSeries } from './test/owner-fixture.ts';
    import { createInstance, openStore } from './src/store.ts';

    const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
    checkAuthorityFormat(root);
    const probe = createServer();
    await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
    const port = probe.address().port, base = 'http://127.0.0.1:' + port;
    await new Promise(ok => probe.close(ok));
    const entra = await idp();
    Object.assign(process.env, entra.env(base), { RF_ADMINS: alice, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '0', RF_SCRATCH: root + '/scratch' });
    delete process.env.RF_BROWSER_URL; delete process.env.RF_TUNNEL_URL;

    let agentHandler;
    const sandbox = await import('./src/sandbox.ts');
    mock.module('./src/sandbox.ts', { namedExports: { ...sandbox, serveSandboxes: o => { agentHandler = o.agent; } } });
    process.argv = [process.execPath, 'src/server.ts', root, String(port)];
    const ready = Promise.withResolvers();
    mock.method(console, 'log', line => { if (String(line).startsWith('rollforward on')) ready.resolve(); });
    await import('./src/server.ts');
    await ready.promise;

    const { active, byToken, view } = await import('./src/waker.ts');
    const { authority } = await import('./src/logins.ts');
    const cookie = (await entra.signIn(base, alice)).headers.getSetCookie().find(c => c.startsWith('rf_session=')).split(';')[0];

    saveTree({
      workspaces: { w: { name: 'W', owners: [alice], members: [] } },
      series: { s1: { name: 'S1', workspace: 'w' }, s2: { name: 'S2', workspace: 'w' } },
    });
    mkdirSync(root + '/series/s1', { recursive: true });
    mkdirSync(root + '/series/s2', { recursive: true });
    ownSeries('s1', alice);
    ownSeries('s2', alice);

    const closed1 = createInstance('s1', '2026-01', alice);
    await closed1.close({ name: 'Alice', email: alice });
    const open1 = createInstance('s1', '2026-02', alice);
    const open2 = createInstance('s2', '2026-02', alice);

    const fakeRun = (inst, token) => ({
      inst, n: 1, runner: alice, authority: authority(inst), token, view: view(inst), workspace: 'w',
      sent: 1, noted: 0, seen: 1, delivered: 1, texts: new Map(), done: false, cost: 0, estimated: false, hosts: new Map(), links: new Map(), process: '',
    });
    const r1 = fakeRun(open1, 'tok-s1'), r2 = fakeRun(open2, 'tok-s2');
    active.set(open1.id, r1); byToken.set(r1.token, r1);
    active.set(open2.id, r2); byToken.set(r2.token, r2);

    // 1) Active run allows mid-run rename (user and own run), while cross-instance agent rename returns 403.
    const renBusy = await fetch(base + '/api/instances/' + open1.id + '/rename?as=2026-02-mid', { method: 'POST', headers: { cookie } });
    assert.equal(renBusy.status, 200);
    assert.equal(open1.label, '2026-02-mid');

    // 2) Active run calling /outcome on closed instance of SAME series succeeds and forces see = open1.id.
    async function callAgent(token, path, body) {
      const req = Object.assign(new PassThrough(), { method: 'POST', url: path, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
      req.end(JSON.stringify(body));
      let status = 0, out = '';
      const res = Object.assign(new EventEmitter(), {
        setHeader() {},
        writeHead(code) { status = code; return this; },
        end(chunk) { if (chunk) out += chunk; this.emit('finish'); },
      });
      await agentHandler(req, res, new URL(path, base)).catch(e => { status = e.status ?? 500; out = e.message; });
      return { status, body: out };
    }
    const crossRename = await callAgent('tok-s2', '/api/instances/' + open1.id + '/rename?as=hijack', {});
    assert.equal(crossRename.status, 403);
    const ownRename = await callAgent('tok-s1', '/api/instances/' + open1.id + '/rename?as=2026-02-agent', {});
    assert.equal(ownRename.status, 200, ownRename.body);
    assert.equal(open1.label, '2026-02-agent');
    const okRun = await callAgent('tok-s1', '/api/instances/' + closed1.id + '/outcome', { text: 'superseded by run' });
    assert.equal(okRun.status, 200, okRun.body);
    const lastOut = closed1.log.findLast(e => e.op === 'outcome');
    assert.equal(lastOut.text, 'superseded by run');
    assert.equal(lastOut.see.inst, open1.id, 'run outcome forces see = run.inst.id');

    // 3) Cross-series run gets 403 on /outcome; /correct gets 404 for run.
    const crossRun = await callAgent('tok-s2', '/api/instances/' + closed1.id + '/outcome', { text: 'cross series' });
    assert.equal(crossRun.status, 403);
    const oldRoute = await callAgent('tok-s1', '/api/instances/' + closed1.id + '/correct', { kind: 'wrong', text: 'old' });
    assert.equal(oldRoute.status, 404);

    // 4) inst.closing blocks rename with 409; once idle, rename succeeds.
    active.delete(open1.id); byToken.delete('tok-s1');
    open1.closing = true;
    const renClosing = await fetch(base + '/api/instances/' + open1.id + '/rename?as=2026-02-new', { method: 'POST', headers: { cookie } });
    assert.equal(renClosing.status, 409);
    open1.closing = false;
    const renOk = await fetch(base + '/api/instances/' + open1.id + '/rename?as=2026-02-new', { method: 'POST', headers: { cookie } });
    assert.equal(renOk.status, 200);
    assert.equal(open1.label, '2026-02-new');

    entra.close();
    process.exit(0);
  `], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15_000 });
  assert.equal(typeof out, 'string');
});
