import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  liveSeriesScriptsDir,
  MAX_SERIES_SCRIPT_BYTES,
  MAX_SERIES_SCRIPT_FILES,
  openSeriesScripts,
  pushSeriesScripts,
  rollbackSeriesScripts,
  seriesScriptVersion,
  seriesScriptVersionFiles,
  seriesScriptVersions,
} from '../src/series-scripts.ts';
import { HttpError, openStore } from '../src/store.ts';
import { startMessageStore } from '../src/message-store.ts';
import { initSystem, saveTree, type Tree } from '../src/system.ts';
import { idp } from './idp.ts';
import { migrateFixtureMessages, snapshotFiles } from './owner-fixture.ts';

const execFileP = promisify(execFile);
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const rfScript = join(app, 'src', 'rf-people.ts');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>(ok => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(ok => s.close(() => ok()));
  return port;
}

// ---- Storage unit tests ----

test('series-scripts storage: push, base concurrency, rollback, realpath, and v0.13.12 isolation', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-unit-'));
  try {
    const dataRoot = join(tmp, 'data');
    mkdirSync(dataRoot, { recursive: true });
    initSystem(dataRoot);
    openStore(dataRoot);
    saveTree({
      workspaces: { w1: { name: 'W1', owners: ['carol@demo.test'], members: [] } },
      series: { ser1: { name: 'Monthly', workspace: 'w1' } },
    });
    const seriesFolder = join(dataRoot, 'series', 'ser1');
    mkdirSync(seriesFolder, { recursive: true });
    writeFileSync(join(seriesFolder, 'series.json'), JSON.stringify({ version: 1, owner: 'carol@demo.test', epoch: 1, since: '2026-01-01T00:00:00.000Z' }));
    startMessageStore(seriesFolder);
    const beforeSeriesDir = snapshotFiles(seriesFolder);

    openSeriesScripts(dataRoot);
    assert.equal(existsSync(join(dataRoot, 'series-scripts')), false, 'openSeriesScripts does not create directory on disk');
    assert.equal(liveSeriesScriptsDir('ser1'), undefined);
    assert.deepEqual(seriesScriptVersions('ser1'), []);
    assert.throws(() => seriesScriptVersion('ser1', 'live'), (e: unknown) => e instanceof HttpError && e.status === 404);

    // First push with stale base (1 instead of 0) fails with 409 naming current live version 0.
    assert.throws(
      () => pushSeriesScripts('ser1', { 'start.sh': b64('#!/bin/sh\necho hi\n') }, 'carol@demo.test', 1),
      (e: unknown) => e instanceof HttpError && e.status === 409 && /version is 0/.test(e.message),
    );

    // First push with base 0 succeeds (no SKILL.md required, nested paths + empty file allowed).
    const v1 = pushSeriesScripts('ser1', {
      'start.sh': b64('#!/bin/sh\npython3 lib/run.py\n'),
      'lib/run.py': b64('print("v1")\n'),
      'lib/__init__.py': '',
    }, 'carol@demo.test', 0);
    assert.equal(v1.version, 1);
    assert.equal(v1.by, 'carol@demo.test');
    assert.equal(v1.base, 0);
    assert.equal(v1.from, undefined);

    const liveLink = join(dataRoot, 'series-scripts', 'ser1', 'live');
    assert.equal(lstatSync(liveLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(liveLink), 'versions/1');
    assert.equal(liveSeriesScriptsDir('ser1'), realpathSync(join(dataRoot, 'series-scripts', 'ser1', 'versions', '1')));

    const marker1 = JSON.parse(readFileSync(join(dataRoot, 'series-scripts', 'ser1', 'versions', '1', '.pushed.json'), 'utf8'));
    assert.deepEqual(marker1, v1);

    // Second push with base 1 succeeds.
    const v2 = pushSeriesScripts('ser1', {
      'start.sh': b64('#!/bin/sh\necho v2\n'),
      'config.json': b64('{"k":2}\n'),
    }, 'admin@demo.test', 1);
    assert.equal(v2.version, 2);
    assert.equal(v2.by, 'admin@demo.test');
    assert.equal(v2.base, 1);
    assert.equal(readlinkSync(liveLink), 'versions/2');
    assert.equal(liveSeriesScriptsDir('ser1'), realpathSync(join(dataRoot, 'series-scripts', 'ser1', 'versions', '2')));

    // Stale base 1 fails with 409 naming current live version 2, pusher, and timestamp.
    assert.throws(
      () => pushSeriesScripts('ser1', { 'start.sh': b64('stale') }, 'carol@demo.test', 1),
      (e: unknown) => e instanceof HttpError && e.status === 409 && e.message.includes('2') && e.message.includes('admin@demo.test') && e.message.includes(v2.at),
    );

    // Rollback to version 1 with stale base 1 -> 409.
    assert.throws(
      () => rollbackSeriesScripts('ser1', 1, 'carol@demo.test', 1),
      (e: unknown) => e instanceof HttpError && e.status === 409,
    );

    // Rollback to missing version 99 -> 404.
    assert.throws(
      () => rollbackSeriesScripts('ser1', 99, 'carol@demo.test', 2),
      (e: unknown) => e instanceof HttpError && e.status === 404,
    );

    // Rollback to version 1 with base 2 creates version 3 with from: 1, base: 2.
    const v3 = rollbackSeriesScripts('ser1', 1, 'carol@demo.test', 2);
    assert.equal(v3.version, 3);
    assert.equal(v3.by, 'carol@demo.test');
    assert.equal(v3.base, 2);
    assert.equal(v3.from, 1);
    assert.equal(readlinkSync(liveLink), 'versions/3');

    const filesV1 = seriesScriptVersionFiles('ser1', 1);
    const filesV3 = seriesScriptVersionFiles('ser1', 3);
    assert.deepEqual(filesV3, filesV1);
    assert.equal('.pushed.json' in filesV3, false);
    assert.deepEqual(seriesScriptVersion('ser1', 'live'), { ...v3, files: filesV1 });
    assert.deepEqual(seriesScriptVersions('ser1'), [v1, v2, v3]);

    // Crash leftovers: staging dir and partial version dir without .pushed.json are ignored.
    const versionsDir = join(dataRoot, 'series-scripts', 'ser1', 'versions');
    mkdirSync(join(versionsDir, '4.tmp-999-deadbeef'), { recursive: true });
    mkdirSync(join(versionsDir, '4'), { recursive: true });
    writeFileSync(join(versionsDir, '4', 'half.sh'), 'partial');
    assert.deepEqual(seriesScriptVersions('ser1').map(v => v.version), [1, 2, 3]);
    assert.throws(() => seriesScriptVersionFiles('ser1', 4), (e: unknown) => e instanceof HttpError && e.status === 404);
    const v5 = pushSeriesScripts('ser1', { 'ok.sh': b64('ok') }, 'carol@demo.test', 3);
    assert.equal(v5.version, 5, 'skips abandoned version 4 directory');
    assert.equal(v5.base, 3);

    // Rollback safety: series/<sid>/ is completely untouched and openStore() succeeds cleanly.
    assert.deepEqual(snapshotFiles(seriesFolder), beforeSeriesDir, 'no files written inside series/<sid>/');
    assert.doesNotThrow(() => openStore(dataRoot));

    // Symlink containment: replacing versions/<n> with a symlink or deleting target throws (never silently returns undefined or follows)
    const outsideDir = join(tmp, 'outside-evil');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'evil.sh'), 'echo evil\n');
    writeFileSync(join(outsideDir, '.pushed.json'), JSON.stringify({ version: 5, by: 'x', at: '2026-01-01T00:00:00.000Z', base: 3 }));
    rmSync(join(versionsDir, '5'), { recursive: true, force: true });
    assert.throws(() => liveSeriesScriptsDir('ser1'), /missing series scripts version 5/);
    symlinkSync(outsideDir, join(versionsDir, '5'));
    assert.throws(() => liveSeriesScriptsDir('ser1'), /corrupt series scripts version 5/);
    assert.throws(() => seriesScriptVersionFiles('ser1', 5), /corrupt series scripts version 5/);
    assert.throws(() => seriesScriptVersions('ser1'), /corrupt series scripts version 5/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('series-scripts storage: rejects invalid ids, paths, base64, empty push, and size/count limits', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-limits-'));
  try {
    openSeriesScripts(tmp);
    const validFile = { 'a.sh': b64('hi') };

    // Invalid series IDs
    for (const badId of ['', '../escape', 'a/b', 'ser.1', 'ser 1']) {
      assert.throws(() => pushSeriesScripts(badId, validFile, 'a@b.test', 0), (e: unknown) => e instanceof HttpError && e.status === 400);
      assert.throws(() => seriesScriptVersions(badId), (e: unknown) => e instanceof HttpError && e.status === 400);
      assert.throws(() => liveSeriesScriptsDir(badId), (e: unknown) => e instanceof HttpError && e.status === 400);
    }

    // Invalid base
    for (const badBase of [-1, 1.5, NaN, Infinity, '0' as unknown as number]) {
      assert.throws(() => pushSeriesScripts('ser1', validFile, 'a@b.test', badBase), (e: unknown) => e instanceof HttpError && e.status === 400);
    }

    // Empty push
    assert.throws(() => pushSeriesScripts('ser1', {}, 'a@b.test', 0), (e: unknown) => e instanceof HttpError && e.status === 400);

    // Path traversal, dotgit, .pushed.json, backslashes, file/dir collision
    for (const badPath of [
      '',
      '.',
      '..',
      '../escape.sh',
      'a/../b.sh',
      '/abs.sh',
      'a//b.sh',
      'a/',
      'a\\b.sh',
      'a\0b.sh',
      '.git/HEAD',
      'sub/.GIT/config',
      'GIT~1/HEAD',
      '.pushed.json',
      '.pushed.json.tmp',
    ]) {
      assert.throws(
        () => pushSeriesScripts('ser1', { [badPath]: b64('x') }, 'a@b.test', 0),
        (e: unknown) => e instanceof HttpError && e.status === 400,
        `expected 400 for path ${JSON.stringify(badPath)}`,
      );
    }
    assert.throws(
      () => pushSeriesScripts('ser1', { dir: b64('x'), 'dir/file.sh': b64('y') }, 'a@b.test', 0),
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );

    // Invalid base64
    for (const badB64 of ['!!!not-base64!!!', 'abc', '====', 'YR==', 'a b c d', 123 as unknown as string]) {
      assert.throws(
        () => pushSeriesScripts('ser1', { 'x.sh': badB64 }, 'a@b.test', 0),
        (e: unknown) => e instanceof HttpError && e.status === 400,
        `expected 400 for base64 ${JSON.stringify(badB64)}`,
      );
    }

    // File count cap (> 200 rejected; exactly 200 accepted)
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < MAX_SERIES_SCRIPT_FILES + 1; i++) tooMany[`f${i}.txt`] = b64('x');
    assert.throws(
      () => pushSeriesScripts('ser1', tooMany, 'a@b.test', 0),
      (e: unknown) => e instanceof HttpError && e.status === 400 && /200/.test(e.message),
    );
    delete tooMany[`f${MAX_SERIES_SCRIPT_FILES}.txt`];
    const okCount = pushSeriesScripts('ser1', tooMany, 'a@b.test', 0);
    assert.equal(okCount.version, 1);

    // Byte size cap (> 5 MiB rejected; exact 5 MiB accepted)
    const overBuf = Buffer.alloc(MAX_SERIES_SCRIPT_BYTES + 1, 0x61);
    assert.throws(
      () => pushSeriesScripts('ser2', { 'big.bin': overBuf.toString('base64') }, 'a@b.test', 0),
      (e: unknown) => e instanceof HttpError && e.status === 400 && /5 MiB/.test(e.message),
    );
    const exactBuf = Buffer.alloc(MAX_SERIES_SCRIPT_BYTES, 0x61);
    const okSize = pushSeriesScripts('ser2', { 'exact.bin': exactBuf.toString('base64') }, 'a@b.test', 0);
    assert.equal(okSize.version, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- HTTP API + verifyOnly tests ----

type Actor = { cookie: string; token: string; email: string; home: string };

async function runRf(home: string, args: string[], cwd?: string) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [rfScript, ...args], {
      env: { ...process.env, HOME: home },
      ...(cwd ? { cwd } : {}),
      timeout: 8000,
    });
    return { code: 0, stdout, stderr };
  } catch (e: any) {
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const apiTmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-api-'));
const apiRoot = join(apiTmp, 'data');
let entra: Awaited<ReturnType<typeof idp>>;
let srv: ChildProcess;
let base = '';
let admin: Actor, owner: Actor, wsMgr: Actor, collab: Actor, outsider: Actor;

async function req(actor: Actor, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${actor.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

before(async () => {
  cpSync(join(app, 'test', 'fixture'), apiRoot, { recursive: true });
  const manifest = join(apiRoot, '.rf', 'tree.json');
  const envelope = JSON.parse(readFileSync(manifest, 'utf8'));
  const tree: Tree = envelope.tree;
  // larkfield (1b3031035ff6): wsMgr is workspace owner (NOT series owner), owner (carol) owns Bank pack, collab (bob) is member.
  tree.workspaces['1b3031035ff6'].owners = ['mgr@demo.test'];
  tree.workspaces['1b3031035ff6'].members = ['carol@demo.test', 'bob@demo.test'];
  tree.workspaces['wsother00001'] = { name: 'other-ws', owners: ['outsider@demo.test'], members: [] };
  tree.series['serbank00001'] = { name: 'Bank pack', workspace: '1b3031035ff6' };
  tree.series['sercli000001'] = { name: 'Cli pack', workspace: '1b3031035ff6' };
  writeFileSync(manifest, JSON.stringify(envelope));

  const emails = ['admin@demo.test', 'carol@demo.test', 'mgr@demo.test', 'bob@demo.test', 'outsider@demo.test'];
  writeFileSync(
    join(apiRoot, '.rf', 'users.json'),
    JSON.stringify(Object.fromEntries(emails.map(e => [e, { role: e === 'admin@demo.test' ? 'admin' : 'user', name: e.split('@')[0], created: '2026-11-15T08:00:00.000Z' }]))),
  );
  for (const [id, series] of Object.entries(tree.series)) {
    const at = '2026-11-15T08:00:00.000Z';
    mkdirSync(join(apiRoot, 'series', id), { recursive: true });
    writeFileSync(join(apiRoot, 'series', id, 'series.json'), JSON.stringify({
      version: 1,
      owner: 'carol@demo.test',
      epoch: 1,
      since: at,
      consent: { by: 'carol@demo.test', at, workspace: series.workspace, logins: [], autonomous: false },
    }));
  }
  migrateFixtureMessages(apiRoot);

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  entra = await idp();
  const srvEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TZ: 'UTC',
    HOME: join(apiTmp, 'srv-home'),
    RF_SCRATCH: join(apiTmp, 'scratch'),
    RF_MIN_FREE_GB: '0',
    RF_MAX_RUNS: '0',
    RF_ADMINS: 'admin@demo.test',
    RF_SERIES_SCRIPTS: '1',
    OPENROUTER_API_KEY: 'sk-or-test-key',
    ...entra.env(base),
  };
  mkdirSync(srvEnv.HOME!, { recursive: true });
  delete srvEnv.RF_BROWSER_URL;
  delete srvEnv.RF_TUNNEL_URL;

  srv = spawn(process.execPath, [join(app, 'src', 'server.ts'), apiRoot, String(port)], {
    env: srvEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    srv.stdout!.on('data', d => { if (String(d).includes('rollforward on')) resolve(); });
    srv.stderr!.on('data', d => process.stderr.write(d));
    srv.once('exit', code => reject(new Error(`server exited ${code}`)));
  });

  const signIn = async (email: string): Promise<Actor> => {
    const res = await entra.signIn(base, email);
    const cookie = res.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const tokRes = await fetch(`${base}/tokens`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'test', days: 7 }) });
    const { token } = await tokRes.json() as { token: string };
    const home = join(apiTmp, `home-${email.split('@')[0]}`);
    mkdirSync(join(home, '.config'), { recursive: true });
    writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: base, token }));
    return { cookie, token, email, home };
  };
  [admin, owner, wsMgr, collab, outsider] = await Promise.all(emails.map(signIn));
});

after(async () => {
  srv?.kill('SIGTERM');
  if (srv) await once(srv, 'exit');
  entra?.close();
  rmSync(apiTmp, { recursive: true, force: true });
});

test('HTTP API: auth matrix (owner, admin, non-owner workspace manager, collaborator, outsider) and pullable isolation', async () => {
  const sid = 'serbank00001';
  const versionsPath = `/api/series/${sid}/scripts/versions`;

  // Initial reads
  assert.deepEqual((await req(owner, versionsPath)).json, []);
  assert.deepEqual((await req(collab, versionsPath)).json, []);
  assert.deepEqual((await req(wsMgr, versionsPath)).json, []);
  assert.deepEqual((await req(admin, versionsPath)).json, []);
  assert.equal((await req(outsider, versionsPath)).status, 404);
  assert.equal((await req(owner, `${versionsPath}/live`)).status, 404);

  const payload1 = { base: 0, files: { 'start.sh': b64('#!/bin/sh\necho one\n'), 'lib/helper.py': b64('X = 1\n') } };

  // Collaborator, non-owner workspace manager, and outsider cannot push
  assert.equal((await req(collab, versionsPath, 'POST', payload1)).status, 403);
  assert.equal((await req(wsMgr, versionsPath, 'POST', payload1)).status, 403);
  assert.equal((await req(outsider, versionsPath, 'POST', payload1)).status, 404);

  // Series owner pushes v1
  const p1 = await req(owner, versionsPath, 'POST', payload1);
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p1.json.version, 1);
  assert.equal(p1.json.by, owner.email);
  assert.equal(p1.json.base, 0);

  // Collaborator can read versions list, version 1, and live
  const listCollab = await req(collab, versionsPath);
  assert.equal(listCollab.status, 200);
  assert.equal(listCollab.json.length, 1);
  assert.equal(listCollab.json[0].version, 1);

  const getV1 = await req(collab, `${versionsPath}/1`);
  assert.equal(getV1.status, 200);
  assert.equal(getV1.json.version, 1);
  assert.deepEqual(getV1.json.files, payload1.files);

  const getLive = await req(collab, `${versionsPath}/live`);
  assert.equal(getLive.status, 200);
  assert.deepEqual(getLive.json, getV1.json);

  // Outsider still gets 404 on version read
  assert.equal((await req(outsider, `${versionsPath}/1`)).status, 404);

  // Admin (not series owner) pushes v2
  const payload2 = { base: 1, files: { 'start.sh': b64('#!/bin/sh\necho two\n') } };
  const p2 = await req(admin, versionsPath, 'POST', payload2);
  assert.equal(p2.status, 200, p2.text);
  assert.equal(p2.json.version, 2);
  assert.equal(p2.json.by, admin.email);
  assert.equal(p2.json.base, 1);

  // Stale base -> 409 naming current version and pusher
  const stale = await req(owner, versionsPath, 'POST', { base: 1, files: { 'start.sh': b64('stale') } });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /version is 2/);
  assert.match(stale.text, /admin@demo\.test/);

  // Rollback: collaborator and non-owner workspace manager refused (403); owner succeeds -> v3
  assert.equal((await req(collab, versionsPath, 'POST', { base: 2, from: 1 })).status, 403);
  assert.equal((await req(wsMgr, versionsPath, 'POST', { base: 2, from: 1 })).status, 403);
  const rb = await req(owner, versionsPath, 'POST', { base: 2, from: 1 });
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.json.version, 3);
  assert.equal(rb.json.from, 1);
  assert.equal(rb.json.base, 2);
  assert.deepEqual((await req(owner, `${versionsPath}/live`)).json.files, payload1.files);

  // Bad requests (including unknown top-level fields and unsafe integer version)
  assert.equal((await req(owner, versionsPath, 'POST', { base: 3 })).status, 400);
  assert.equal((await req(owner, versionsPath, 'POST', { base: 3, files: payload1.files, from: 1 })).status, 400);
  assert.equal((await req(owner, versionsPath, 'POST', { base: 3, files: payload1.files, extra: true })).status, 400);
  assert.equal((await req(owner, `${versionsPath}/0`)).status, 400);
  assert.equal((await req(owner, `${versionsPath}/abc`)).status, 400);
  assert.equal((await req(owner, `${versionsPath}/99999999999999999999`)).status, 400);

  // /api/files (pullable) does NOT include series scripts
  const pullable = await req(admin, '/api/files');
  assert.equal(pullable.status, 200);
  assert.equal(pullable.json.some((f: { path: string }) => f.path.includes('start.sh') || f.path.includes('series-scripts')), false);

  // System audit log records POST without file contents
  const logLines = readFileSync(join(apiRoot, '.rf', 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const scriptPosts = logLines.filter(e => e.path === versionsPath && e.method === 'POST');
  assert.equal(scriptPosts.length, 3);
  for (const e of scriptPosts) assert.equal('files' in (e.body ?? {}), false);

  // Granting `publish` lets a visible collaborator push & roll back, while an outsider with `publish` still gets 404
  assert.equal((await req(admin, '/capabilities', 'PUT', { cap: 'publish', add: [collab.email, outsider.email] })).status, 200);
  try {
    const pubPush = await req(collab, versionsPath, 'POST', { base: 3, files: { 'start.sh': b64('#!/bin/sh\necho pub\n') } });
    assert.equal(pubPush.status, 200, pubPush.text);
    assert.equal(pubPush.json.version, 4);
    assert.equal(pubPush.json.by, collab.email);
    assert.equal((await req(outsider, versionsPath, 'POST', { base: 4, files: { 'start.sh': b64('nope') } })).status, 404);
    // Roll back to v1 as publisher -> v5, then restore state cleanly
    const pubRb = await req(collab, versionsPath, 'POST', { base: 4, from: 1 });
    assert.equal(pubRb.status, 200, pubRb.text);
    assert.equal(pubRb.json.version, 5);
    assert.equal(pubRb.json.from, 1);
  } finally {
    assert.equal((await req(admin, '/capabilities', 'PUT', { cap: 'publish', remove: [collab.email, outsider.email] })).status, 200);
  }
  // Once `publish` is revoked, collaborator is refused again (403)
  assert.equal((await req(collab, versionsPath, 'POST', { base: 5, files: { 'start.sh': b64('revoked') } })).status, 403);
});

test('HTTP API: archived series and archived workspace reject writes (409) while allowing reads (200)', async () => {
  const sid = 'serbank00001';
  const versionsPath = `/api/series/${sid}/scripts/versions`;

  // Archive series
  assert.equal((await req(owner, `/api/series/${sid}`, 'PUT', { archived: true })).status, 200);
  assert.equal((await req(collab, versionsPath)).status, 200);
  assert.equal((await req(collab, `${versionsPath}/live`)).status, 200);
  assert.equal((await req(owner, versionsPath, 'POST', { base: 5, files: { 'x.sh': b64('x') } })).status, 409);
  assert.equal((await req(admin, versionsPath, 'POST', { base: 5, files: { 'x.sh': b64('x') } })).status, 409);

  // Restore series
  assert.equal((await req(owner, `/api/series/${sid}`, 'PUT', { archived: false })).status, 200);

  // Archive workspace
  assert.equal((await req(wsMgr, '/api/workspaces/1b3031035ff6', 'PUT', { archived: true })).status, 200);
  assert.equal((await req(collab, versionsPath)).status, 200);
  assert.equal((await req(owner, versionsPath, 'POST', { base: 5, files: { 'x.sh': b64('x') } })).status, 409);
  assert.equal((await req(admin, versionsPath, 'POST', { base: 5, files: { 'x.sh': b64('x') } })).status, 409);

  // Restore workspace
  assert.equal((await req(wsMgr, '/api/workspaces/1b3031035ff6', 'PUT', { archived: false })).status, 200);
});

test('HTTP API: --verify-only allows GET reads and blocks POST writes without mutating disk', async t => {
  // Copy populated data root so we don't race with the running test server
  const verifyTmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-verify-'));
  const verifyRoot = join(verifyTmp, 'data');
  t.after(() => rmSync(verifyTmp, { recursive: true, force: true }));
  cpSync(apiRoot, verifyRoot, { recursive: true, verbatimSymlinks: true });
  const before = snapshotFiles(verifyRoot);

  const port = await freePort();
  const verifyBase = `http://127.0.0.1:${port}`;
  const verifySrv = spawn(process.execPath, [join(app, 'src', 'server.ts'), verifyRoot, String(port), '--verify-only'], {
    env: {
      ...process.env,
      HOME: join(verifyTmp, 'home'),
      RF_SCRATCH: join(verifyTmp, 'scratch'),
      RF_MIN_FREE_GB: '0',
      RF_ADMINS: 'admin@demo.test',
      RF_SERIES_SCRIPTS: '1',
      OPENROUTER_API_KEY: 'sk-or-test-key',
      ...entra.env(verifyBase),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (verifySrv.exitCode === null) { verifySrv.kill('SIGTERM'); await once(verifySrv, 'exit'); } });
  let stderr = '';
  verifySrv.stderr!.on('data', d => { stderr += d; });
  await new Promise<void>((resolve, reject) => {
    verifySrv.stdout!.on('data', d => { if (String(d).includes('(verification only)')) resolve(); });
    verifySrv.once('exit', code => reject(new Error(`verify server exited ${code}: ${stderr}`)));
  });

  const vreq = (path: string, method = 'GET', body?: unknown) => fetch(verifyBase + path, {
    method,
    headers: { authorization: `Bearer ${owner.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const sid = 'serbank00001';
  const rVersions = await vreq(`/api/series/${sid}/scripts/versions`);
  assert.equal(rVersions.status, 200);
  assert.equal((await rVersions.json()).length, 5);

  const rLive = await vreq(`/api/series/${sid}/scripts/versions/live`);
  assert.equal(rLive.status, 200);
  assert.equal((await rLive.json()).version, 5);

  const rOne = await vreq(`/api/series/${sid}/scripts/versions/1`);
  assert.equal(rOne.status, 200);
  assert.equal((await rOne.json()).version, 1);

  const rPost = await vreq(`/api/series/${sid}/scripts/versions`, 'POST', { base: 5, files: { 'x.sh': b64('x') } });
  assert.equal(rPost.status, 503);

  assert.deepEqual(snapshotFiles(verifyRoot), before, '--verify-only must not mutate disk');
});

test('HTTP API: agent run token is refused with 403 on sandbox API and GET uses cached views', async t => {
  const runTmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-run-'));
  t.after(() => rmSync(runTmp, { recursive: true, force: true }));
  const script = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { mkdirSync } from 'node:fs';
    import { createServer } from 'node:net';
    import { PassThrough } from 'node:stream';
    import { mock } from 'node:test';
    import { checkAuthorityFormat } from './src/authority-format.ts';
    import { saveTree, viewStats } from './src/system.ts';
    import { createInstance } from './src/store.ts';
    import { idp } from './test/idp.ts';
    import { ownSeries } from './test/owner-fixture.ts';

    const root = ${JSON.stringify(join(runTmp, 'data'))}, alice = 'alice@demo.test';
    checkAuthorityFormat(root);
    const probe = createServer();
    await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
    const port = probe.address().port, base = 'http://127.0.0.1:' + port;
    await new Promise(ok => probe.close(ok));
    const entra = await idp();
    Object.assign(process.env, entra.env(base), { RF_ADMINS: alice, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '0', RF_SERIES_SCRIPTS: '1', RF_SCRATCH: ${JSON.stringify(join(runTmp, 'scratch'))} });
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

    saveTree({ workspaces: { w: { name: 'W', owners: [alice], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' } } });
    mkdirSync(root + '/series/s1', { recursive: true });
    ownSeries('s1', alice);
    const inst = createInstance('s1', '2026-01', alice);
    const auth = authority(inst);
    inst.append('server', 'run', { run: 1, authority: auth, initiator: alice, runner: alice, upto: 1, key: 'shared' });
    const run = {
      inst, n: 1, runner: alice, authority: auth, token: 'run-tok-1', view: view(inst), workspace: 'w',
      sent: 1, noted: 0, seen: 1, delivered: 1, texts: new Map(), done: false, cost: 0, estimated: false, hosts: new Map(), links: new Map(), process: '',
    };
    active.set('s1', run);
    byToken.set(run.token, run);

    async function callAgent(method, path, body) {
      const req = Object.assign(new PassThrough(), { method, url: path, headers: { authorization: 'Bearer ' + run.token } });
      if (body !== undefined) req.end(JSON.stringify(body)); else req.end();
      let status = 0, out = '';
      const res = Object.assign(new EventEmitter(), {
        setHeader() {},
        writeHead(s) { status = s; return this; },
        end(d) { if (d) out += d; this.emit('finish'); },
      });
      await agentHandler(req, res, new URL('http://rf.local' + path));
      return { status, out };
    }

    // Active run token is refused with 403 on /api/series/:id/scripts/versions (both POST and GET) when enabled
    assert.equal((await callAgent('POST', '/api/series/s1/scripts/versions', { base: 0, files: { 'a.sh': 'YQ==' } })).status, 403);
    assert.equal((await callAgent('GET', '/api/series/s1/scripts/versions')).status, 403);
    // When RF_SERIES_SCRIPTS is unset, the run token gets 404 (feature absent)
    delete process.env.RF_SERIES_SCRIPTS;
    assert.equal((await callAgent('POST', '/api/series/s1/scripts/versions', { base: 0, files: { 'a.sh': 'YQ==' } })).status, 404);
    assert.equal((await callAgent('GET', '/api/series/s1/scripts/versions')).status, 404);
    process.env.RF_SERIES_SCRIPTS = '1';
    // Run token on /agent/... has no script write path (404)
    assert.equal((await callAgent('POST', '/agent/series/s1/scripts/versions', { base: 0, files: { 'a.sh': 'YQ==' } })).status, 404);
    // Run token on public HTTP server is rejected (401)
    assert.equal((await fetch(base + '/api/series/s1/scripts/versions', { method: 'POST', headers: { authorization: 'Bearer ' + run.token }, body: JSON.stringify({ base: 0, files: { 'a.sh': 'YQ==' } }) })).status, 401);

    // Repeated GETs use read-only treeView() (zero tree.json misses after warm-up)
    assert.equal((await fetch(base + '/api/series/s1/scripts/versions', { headers: { cookie } })).status, 200);
    const treeStat = () => viewStats().find(v => v.name === 'tree.json');
    const beforeMisses = treeStat()?.misses ?? 0, beforeHits = treeStat()?.hits ?? 0;
    for (let i = 0; i < 10; i++) {
      assert.equal((await fetch(base + '/api/series/s1/scripts/versions', { headers: { cookie } })).status, 200);
    }
    assert.equal((treeStat()?.misses ?? 0) - beforeMisses, 0, 'repeated GET /api/series/:id/scripts/versions should not re-parse tree.json');
    assert.equal((treeStat()?.hits ?? 0) - beforeHits, 10, 'repeated GETs should hit cached treeView()');

    entra.close();
    process.exit(0);
  `;
  await execFileP(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
    cwd: app,
    timeout: 15000,
  });
});

// ---- End-to-end CLI tests (rf series scripts) ----

test('CLI: rf series scripts push, pull, versions, rollback, conflict, non-empty refusal, and help', async t => {
  const work = mkdtempSync(join(tmpdir(), 'rf-series-scripts-cli-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const seriesPath = 'larkfield/Cli pack';

  // Help mentions all four subcommands and publisher permission
  const help = await runRf(owner.home, ['help', 'series']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /rf series scripts versions SERIES/);
  assert.match(help.stdout, /rf series scripts pull SERIES/);
  assert.match(help.stdout, /rf series scripts push SERIES DIR --base N/);
  assert.match(help.stdout, /rf series scripts rollback SERIES VERSION --base N/);
  assert.match(help.stdout, /series owner, an admin, or a publisher/);

  // Versions empty initially
  const vEmpty = await runRf(owner.home, ['series', 'scripts', 'versions', seriesPath]);
  assert.equal(vEmpty.code, 0, vEmpty.stderr);
  assert.match(vEmpty.stdout, /no scripts pushed/);
  const vEmptyJson = await runRf(owner.home, ['series', 'scripts', 'versions', seriesPath, '--json']);
  assert.equal(vEmptyJson.code, 0, vEmptyJson.stderr);
  assert.deepEqual(JSON.parse(vEmptyJson.stdout), []);

  // Build local script bundle with nested file + .git (skipped) + .pushed.json (skipped)
  const srcV1 = join(work, 'src-v1');
  mkdirSync(join(srcV1, 'lib'), { recursive: true });
  mkdirSync(join(srcV1, '.git'), { recursive: true });
  writeFileSync(join(srcV1, 'start.sh'), '#!/bin/sh\necho v1\n');
  writeFileSync(join(srcV1, 'lib', 'calc.py'), 'print(1)\n');
  writeFileSync(join(srcV1, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(srcV1, '.pushed.json'), '{"fake":true}');

  // Missing --base rejected locally
  const noBase = await runRf(owner.home, ['series', 'scripts', 'push', seriesPath, srcV1]);
  assert.equal(noBase.code, 1);
  assert.match(noBase.stderr, /--base N is required/);

  // Empty dir (only .git) rejected locally
  const onlyGit = join(work, 'only-git');
  mkdirSync(join(onlyGit, '.git'), { recursive: true });
  writeFileSync(join(onlyGit, '.git', 'HEAD'), 'ref\n');
  const emptyPush = await runRf(owner.home, ['series', 'scripts', 'push', seriesPath, onlyGit, '--base', '0']);
  assert.equal(emptyPush.code, 1);
  assert.match(emptyPush.stderr, /no files to push/);

  // Collaborator and non-owner workspace manager get 403
  const collabPush = await runRf(collab.home, ['series', 'scripts', 'push', seriesPath, srcV1, '--base', '0']);
  assert.equal(collabPush.code, 1);
  assert.match(collabPush.stderr, /403/);
  const mgrPush = await runRf(wsMgr.home, ['series', 'scripts', 'push', seriesPath, srcV1, '--base', '0']);
  assert.equal(mgrPush.code, 1);
  assert.match(mgrPush.stderr, /403/);

  // Series owner pushes v1 with --base 0
  const push1 = await runRf(owner.home, ['series', 'scripts', 'push', seriesPath, srcV1, '--base', '0']);
  assert.equal(push1.code, 0, push1.stderr);
  assert.match(push1.stdout, /pushed larkfield\/Cli pack scripts version 1 \(base 0\)/);

  // Admin pushes v2 with --base 1 --json
  const srcV2 = join(work, 'src-v2');
  mkdirSync(srcV2, { recursive: true });
  writeFileSync(join(srcV2, 'start.sh'), '#!/bin/sh\necho v2\n');
  writeFileSync(join(srcV2, 'extra.txt'), 'two\n');
  const push2 = await runRf(admin.home, ['series', 'scripts', 'push', seriesPath, srcV2, '--base', '1', '--json']);
  assert.equal(push2.code, 0, push2.stderr);
  const push2Json = JSON.parse(push2.stdout);
  assert.equal(push2Json.version, 2);
  assert.equal(push2Json.base, 1);
  assert.equal(push2Json.by, admin.email);

  // Stale --base 1 fails with 409 conflict
  const conflict = await runRf(owner.home, ['series', 'scripts', 'push', seriesPath, srcV2, '--base', '1']);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /409/);
  assert.match(conflict.stderr, /version is 2/);

  // Versions list shows v1 and v2
  const vList = await runRf(collab.home, ['series', 'scripts', 'versions', seriesPath]);
  assert.equal(vList.code, 0, vList.stderr);
  assert.match(vList.stdout, /^1\s+.*carol@demo\.test\s+base=0$/m);
  assert.match(vList.stdout, /^2\s+.*admin@demo\.test\s+base=1$/m);

  // Collaborator pulls live (default directory <series-name>-scripts in cwd)
  const pullCwd = join(work, 'pull-default');
  mkdirSync(pullCwd, { recursive: true });
  const pullLive = await runRf(collab.home, ['series', 'scripts', 'pull', seriesPath], pullCwd);
  assert.equal(pullLive.code, 0, pullLive.stderr);
  assert.match(pullLive.stdout, /pulled larkfield\/Cli pack scripts version 2 into .*Cli-pack-scripts \(push updates with --base 2\)/);
  const defaultDir = join(pullCwd, 'Cli-pack-scripts');
  assert.equal(readFileSync(join(defaultDir, 'start.sh'), 'utf8'), '#!/bin/sh\necho v2\n');
  assert.equal(readFileSync(join(defaultDir, 'extra.txt'), 'utf8'), 'two\n');

  // Pull refuses non-empty target directory
  const pullNonEmpty = await runRf(collab.home, ['series', 'scripts', 'pull', seriesPath, defaultDir]);
  assert.equal(pullNonEmpty.code, 1);
  assert.match(pullNonEmpty.stderr, /isn't empty/);

  // Pull specific --version 1 into explicit directory; .git and .pushed.json were not uploaded
  const pullV1Dir = join(work, 'pull-v1');
  const pullV1 = await runRf(collab.home, ['series', 'scripts', 'pull', seriesPath, pullV1Dir, '--version', '1']);
  assert.equal(pullV1.code, 0, pullV1.stderr);
  assert.match(pullV1.stdout, /version 1/);
  assert.match(pullV1.stdout, /--base 1/);
  assert.equal(readFileSync(join(pullV1Dir, 'start.sh'), 'utf8'), '#!/bin/sh\necho v1\n');
  assert.equal(readFileSync(join(pullV1Dir, 'lib', 'calc.py'), 'utf8'), 'print(1)\n');
  assert.equal(existsSync(join(pullV1Dir, '.git')), false);
  assert.equal(existsSync(join(pullV1Dir, '.pushed.json')), false);

  // Rollback requires --base, rejects stale --base, rejects collaborator, succeeds for owner
  const rbNoBase = await runRf(owner.home, ['series', 'scripts', 'rollback', seriesPath, '1']);
  assert.equal(rbNoBase.code, 1);
  assert.match(rbNoBase.stderr, /--base N is required/);

  const rbStale = await runRf(owner.home, ['series', 'scripts', 'rollback', seriesPath, '1', '--base', '1']);
  assert.equal(rbStale.code, 1);
  assert.match(rbStale.stderr, /409/);

  const rbCollab = await runRf(collab.home, ['series', 'scripts', 'rollback', seriesPath, '1', '--base', '2']);
  assert.equal(rbCollab.code, 1);
  assert.match(rbCollab.stderr, /403/);

  const rbOk = await runRf(owner.home, ['series', 'scripts', 'rollback', seriesPath, '1', '--base', '2']);
  assert.equal(rbOk.code, 0, rbOk.stderr);
  assert.match(rbOk.stdout, /rolled back larkfield\/Cli pack scripts to version 1 as version 3 \(base 2\)/);

  // Versions list shows v3 with from=1 and pull live matches v1
  const vAfter = await runRf(owner.home, ['series', 'scripts', 'versions', seriesPath]);
  assert.equal(vAfter.code, 0, vAfter.stderr);
  assert.match(vAfter.stdout, /^3\s+.*carol@demo\.test\s+base=2\s+from=1$/m);

  const pullV3Dir = join(work, 'pull-v3');
  const pullV3 = await runRf(owner.home, ['series', 'scripts', 'pull', seriesPath, pullV3Dir, '--json']);
  assert.equal(pullV3.code, 0, pullV3.stderr);
  const pullV3Json = JSON.parse(pullV3.stdout);
  assert.equal(pullV3Json.version, 3);
  assert.equal(pullV3Json.from, 1);
  assert.deepEqual(pullV3Json.files.sort(), ['lib/calc.py', 'start.sh']);
  assert.equal(readFileSync(join(pullV3Dir, 'start.sh'), 'utf8'), '#!/bin/sh\necho v1\n');
});

test('Waker: pins live series scripts RO at /scripts ($RF_SCRIPTS) for own series only, logs scripts version, and ignores mid-run pushes', async t => {
  const runTmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-mount-'));
  t.after(() => rmSync(runTmp, { recursive: true, force: true }));
  const script = `
    import assert from 'node:assert/strict';
    import { mkdirSync, realpathSync } from 'node:fs';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import * as runner from './src/runner.ts';
    import * as entra from './src/entra.ts';
    import { initSystem, saveTree, writeJson } from './src/system.ts';
    import { openStore, createInstance } from './src/store.ts';
    import { openSkills } from './src/skills.ts';
    import { openSeriesScripts, pushSeriesScripts } from './src/series-scripts.ts';
    import { ownSeries } from './test/owner-fixture.ts';

    const root = ${JSON.stringify(join(runTmp, 'data'))};
    const alice = 'alice@demo.test';

    initSystem(root);
    openStore(root);
    openSkills(root);
    openSeriesScripts(root);
    writeJson('users.json', { [alice]: { role: 'user', name: 'Alice' } });
    saveTree({
      workspaces: { w: { name: 'W', owners: [alice], members: [] } },
      series: {
        s1: { name: 'S1', workspace: 'w' },
        s2: { name: 'S2', workspace: 'w' },
      },
    });
    mkdirSync(join(root, 'series', 's1'), { recursive: true });
    mkdirSync(join(root, 'series', 's2'), { recursive: true });
    ownSeries('s1', alice);
    ownSeries('s2', alice);

    const captured = [];
    const gates = new Map();
    mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
    mock.module('./src/runner.ts', {
      namedExports: {
        ...runner,
        startRun: async o => {
          captured.push(o);
          const gate = Promise.withResolvers();
          gates.set(o.id + ':' + o.n, gate);
          return {
            turn: async text => {
              o.onEvent({ type: 'message_start', message: { role: 'user', content: text } });
              o.onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
              return { settled: gate.promise };
            },
            steer: async () => {},
            interrupt: async () => {},
            stop: async () => {},
          };
        },
      },
    });

    const { kick } = await import('./src/waker.ts');
    const i1 = createInstance('s1', '2026-01', alice);
    const i2 = createInstance('s2', '2026-01', alice);

    // Push v1 on s1 only (no start.sh so this test exercises RO /scripts mount pinning directly)
    pushSeriesScripts('s1', { 'helper.sh': Buffer.from('#!/bin/sh\\necho v1\\n').toString('base64') }, alice, 0);
    const v1Dir = realpathSync(join(root, 'series-scripts', 's1', 'versions', '1'));

    i1.append(alice, 'comment', { text: 'go s1' });
    i2.append(alice, 'comment', { text: 'go s2' });
    kick(i1);
    kick(i2);
    for (let k = 0; k < 120 && captured.length < 2; k++) await new Promise(r => setTimeout(r, 25));
    assert.equal(captured.length, 2, 'logs: ' + JSON.stringify({ i1: i1.log, i2: i2.log }));

    const run1 = captured.find(c => c.id === i1.id);
    const run2 = captured.find(c => c.id === i2.id);
    assert.ok(run1 && run2);

    // s1 pins v1 RO at /scripts + RF_SCRIPTS and logs scripts: 1
    assert.equal(run1.view.env.RF_SCRIPTS, '/scripts');
    assert.deepEqual(run1.view.ro.find(([, dst]) => dst === '/scripts'), [v1Dir, '/scripts']);
    const run1Log = i1.log.find(e => e.op === 'run' && e.run === 1);
    assert.equal(run1Log?.scripts, 1);

    // s2 (same workspace, no scripts pushed) sees neither /scripts nor RF_SCRIPTS nor scripts log field
    assert.equal(run2.view.env.RF_SCRIPTS, undefined);
    assert.equal(run2.view.ro.find(([, dst]) => dst === '/scripts'), undefined);
    const run2Log = i2.log.find(e => e.op === 'run' && e.run === 1);
    assert.equal(run2Log?.scripts, undefined);

    // Pushing v2 mid-run does not mutate run1's pinned dir
    pushSeriesScripts('s1', { 'helper.sh': Buffer.from('#!/bin/sh\\necho v2\\n').toString('base64') }, alice, 1);
    assert.deepEqual(run1.view.ro.find(([, dst]) => dst === '/scripts'), [v1Dir, '/scripts']);

    // Finish run1 and run2 cleanly, then trigger run 2 on i1 -> pins v2
    gates.get(i1.id + ':1').resolve({ aborted: false });
    gates.get(i2.id + ':1').resolve({ aborted: false });
    for (let k = 0; k < 120 && !i1.log.some(e => e.op === 'done' && e.run === 1); k++) await new Promise(r => setTimeout(r, 25));
    i1.append(alice, 'comment', { text: 'go s1 again' });
    kick(i1);
    for (let k = 0; k < 120 && !captured.some(c => c.id === i1.id && c.n === 2); k++) await new Promise(r => setTimeout(r, 25));
    const run1b = captured.find(c => c.id === i1.id && c.n === 2);
    assert.ok(run1b, 'run 2 should start on i1');
    const v2Dir = realpathSync(join(root, 'series-scripts', 's1', 'versions', '2'));
    assert.deepEqual(run1b.view.ro.find(([, dst]) => dst === '/scripts'), [v2Dir, '/scripts']);
    assert.equal(i1.log.find(e => e.op === 'run' && e.run === 2)?.scripts, 2);
    gates.get(i1.id + ':2').resolve({ aborted: false });
    for (let k = 0; k < 120 && !i1.log.some(e => e.op === 'done' && e.run === 2); k++) await new Promise(r => setTimeout(r, 25));

    // Corrupt live pointer on s1 triggers bail() cleanly inside try/catch (emits change, clears active/queued, logs no run)
    const { active, byToken, queued } = await import('./src/waker.ts');
    const { changes } = await import('./src/system.ts');
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'series-scripts', 's1', 'versions', '2'), { recursive: true, force: true });
    const errs = [];
    const origErr = console.error;
    console.error = (...args) => { errs.push(args.map(String).join(' ')); };
    try {
      i1.append(alice, 'comment', { text: 'try with corrupt live' });
      let bailedChange = 0;
      changes.on('change', id => { if (id === i1.id) bailedChange++; });
      kick(i1);
      for (let k = 0; k < 120 && (bailedChange === 0 || errs.length === 0); k++) await new Promise(r => setTimeout(r, 25));
      assert.ok(bailedChange >= 1, 'corrupt live pointer should emit change via bail()');
      assert.ok(errs.some(m => m.includes('missing series scripts version 2')), 'expected corrupt live error log, got: ' + JSON.stringify(errs));
      assert.equal(active.has('s1'), false, 'active map must not stay wedged after corrupt live pointer');
      assert.equal(byToken.size, 0, 'byToken map must not stay wedged after corrupt live pointer');
      assert.equal(queued(i1), undefined, 'queued() must clear after bail()');
      assert.equal(i1.log.some(e => e.op === 'run' && e.run === 3), false, 'failed pre-start must not append run entry');
    } finally {
      console.error = origErr;
    }
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
    cwd: app,
    env: {
      ...process.env,
      RF_MIN_FREE_GB: '0',
      RF_MAX_RUNS: '5',
      RF_SERIES_SCRIPTS: '1',
      RF_SCRATCH: join(runTmp, 'scratch'),
      OPENROUTER_API_KEY: 'sk-or-test-key',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `mount test failed:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
});

test('Feature gate (default off): without RF_SERIES_SCRIPTS=1, HTTP API returns 404 (503 in --verify-only), waker skips /scripts and start.sh, and prompt.md omits scripts prompt', async t => {
  const promptText = readFileSync(join(app, 'prompt.md'), 'utf8');
  assert.equal(promptText.includes('RF_SCRIPTS'), false, 'prompt.md must not mention RF_SCRIPTS');
  assert.equal(promptText.includes('/scripts/start.sh'), false, 'prompt.md must not mention /scripts/start.sh');
  assert.equal(promptText.includes('pre_run_diagnostic_output'), false, 'prompt.md must not mention pre_run_diagnostic_output');

  // 1) HTTP API + --verify-only with populated data root (serbank00001 has pushed scripts on disk) but RF_SERIES_SCRIPTS unset
  const offTmp = mkdtempSync(join(tmpdir(), 'rf-series-scripts-off-'));
  const offRoot = join(offTmp, 'data');
  t.after(() => rmSync(offTmp, { recursive: true, force: true }));
  cpSync(apiRoot, offRoot, { recursive: true, verbatimSymlinks: true });

  const port = await freePort();
  const offBase = `http://127.0.0.1:${port}`;
  const offEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(offTmp, 'home'),
    RF_SCRATCH: join(offTmp, 'scratch'),
    RF_MIN_FREE_GB: '0',
    RF_MAX_RUNS: '0',
    RF_ADMINS: 'admin@demo.test',
    OPENROUTER_API_KEY: 'sk-or-test-key',
    ...entra.env(offBase),
  };
  delete offEnv.RF_SERIES_SCRIPTS;
  delete offEnv.RF_BROWSER_URL;
  delete offEnv.RF_TUNNEL_URL;
  mkdirSync(offEnv.HOME!, { recursive: true });

  const offSrv = spawn(process.execPath, [join(app, 'src', 'server.ts'), offRoot, String(port)], {
    env: offEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (offSrv.exitCode === null) { offSrv.kill('SIGTERM'); await once(offSrv, 'exit'); } });
  let offStderr = '';
  offSrv.stderr!.on('data', d => { offStderr += d; });
  await new Promise<void>((resolve, reject) => {
    offSrv.stdout!.on('data', d => { if (String(d).includes('rollforward on')) resolve(); });
    offSrv.once('exit', code => reject(new Error(`off server exited ${code}: ${offStderr}`)));
  });

  const sid = 'serbank00001';
  for (const actor of [admin, owner]) {
    for (const p of [`/api/series/${sid}/scripts/versions`, `/api/series/${sid}/scripts/versions/live`, `/api/series/${sid}/scripts/versions/1`]) {
      const r = await fetch(offBase + p, { headers: { authorization: `Bearer ${actor.token}` } });
      assert.equal(r.status, 404, `expected 404 for GET ${p} when RF_SERIES_SCRIPTS is unset`);
    }
    const rPost = await fetch(offBase + `/api/series/${sid}/scripts/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${actor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ base: 5, files: { 'x.sh': b64('x') } }),
    });
    assert.equal(rPost.status, 404, 'expected 404 for POST scripts when RF_SERIES_SCRIPTS is unset');
  }

  // Also check --verify-only with RF_SERIES_SCRIPTS unset rejects scripts route with 503
  const vPort = await freePort();
  const vBase = `http://127.0.0.1:${vPort}`;
  const vEnv: NodeJS.ProcessEnv = { ...offEnv, ...entra.env(vBase) };
  const vSrv = spawn(process.execPath, [join(app, 'src', 'server.ts'), offRoot, String(vPort), '--verify-only'], {
    env: vEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (vSrv.exitCode === null) { vSrv.kill('SIGTERM'); await once(vSrv, 'exit'); } });
  await new Promise<void>((resolve, reject) => {
    vSrv.stdout!.on('data', d => { if (String(d).includes('(verification only)')) resolve(); });
    vSrv.once('exit', code => reject(new Error(`verify-off server exited ${code}`)));
  });
  const rVerify = await fetch(`${vBase}/api/series/${sid}/scripts/versions`, { headers: { authorization: `Bearer ${owner.token}` } });
  assert.equal(rVerify.status, 503, 'expected 503 in --verify-only when RF_SERIES_SCRIPTS is unset');

  // 2) Waker with RF_SERIES_SCRIPTS unset ignores pushed scripts & start.sh on disk
  const script = `
    import assert from 'node:assert/strict';
    import { mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import * as runner from './src/runner.ts';
    import * as entra from './src/entra.ts';
    import { initSystem, saveTree, writeJson } from './src/system.ts';
    import { openStore, createInstance } from './src/store.ts';
    import { openSkills } from './src/skills.ts';
    import { openSeriesScripts, pushSeriesScripts, seriesScriptsEnabled } from './src/series-scripts.ts';
    import { ownSeries } from './test/owner-fixture.ts';

    assert.equal(seriesScriptsEnabled(), false);
    process.env.RF_SERIES_SCRIPTS = '0';
    assert.equal(seriesScriptsEnabled(), false);
    process.env.RF_SERIES_SCRIPTS = 'true';
    assert.equal(seriesScriptsEnabled(), false);
    delete process.env.RF_SERIES_SCRIPTS;

    const root = ${JSON.stringify(join(offTmp, 'waker-data'))};
    const alice = 'alice@demo.test';
    initSystem(root);
    openStore(root);
    openSkills(root);
    openSeriesScripts(root);
    writeJson('users.json', { [alice]: { role: 'user', name: 'Alice' } });
    saveTree({ workspaces: { w: { name: 'W', owners: [alice], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' } } });
    mkdirSync(join(root, 'series', 's1'), { recursive: true });
    ownSeries('s1', alice);
    pushSeriesScripts('s1', {
      'start.sh': Buffer.from('#!/bin/bash\\necho should-not-run\\n').toString('base64'),
      'helper.sh': Buffer.from('#!/bin/sh\\necho hi\\n').toString('base64'),
    }, alice, 0);

    let preCalls = 0;
    const piCalls = [];
    mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
    mock.module('./src/runner.ts', {
      namedExports: {
        ...runner,
        startPreScript: async () => { preCalls++; throw new Error('startPreScript must not be called when RF_SERIES_SCRIPTS is unset'); },
        startRun: async o => {
          piCalls.push(o);
          return {
            turn: async text => {
              o.onEvent({ type: 'message_start', message: { role: 'user', content: text } });
              o.onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
              return { settled: Promise.resolve({ aborted: false }) };
            },
            steer: async () => {},
            interrupt: async () => {},
            stop: async () => {},
          };
        },
      },
    });

    const { kick } = await import('./src/waker.ts');
    const i1 = createInstance('s1', '2026-01', alice);
    i1.append(alice, 'comment', { text: 'go without flag' });
    kick(i1);
    for (let k = 0; k < 120 && !i1.log.some(e => e.op === 'done' && e.run === 1); k++) await new Promise(r => setTimeout(r, 25));

    assert.equal(preCalls, 0, 'start.sh must not run when RF_SERIES_SCRIPTS is unset');
    assert.equal(piCalls.length, 1, 'Pi must run directly');
    assert.equal(piCalls[0].view.env.RF_SCRIPTS, undefined, 'RF_SCRIPTS must not be set');
    assert.equal(piCalls[0].view.ro.find(([, dst]) => dst === '/scripts'), undefined, '/scripts must not be mounted');
    const runLog = i1.log.find(e => e.op === 'run' && e.run === 1);
    assert.equal(runLog?.scripts, undefined, 'run log must not record scripts version');
    assert.equal(i1.log.some(e => e.op === 'start'), false, 'must not log op:start');
    process.exit(0);
  `;
  const wakerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    RF_MIN_FREE_GB: '0',
    RF_MAX_RUNS: '5',
    RF_SCRATCH: join(offTmp, 'waker-scratch'),
    OPENROUTER_API_KEY: 'sk-or-test-key',
  };
  delete wakerEnv.RF_SERIES_SCRIPTS;
  const r = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
    cwd: app,
    env: wakerEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `waker default-off test failed:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
});
