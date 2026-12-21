import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { can } from '../src/auth.ts';
import { checkAuthorityFormat } from '../src/authority-format.ts';
import { cleanupStaleGitFiles, commit, committed } from '../src/git.ts';
import { eventsFile } from '../src/message-store.ts';
import { createInstance, instance, openStore } from '../src/store.ts';
import { initSystem, writeJson } from '../src/system.ts';
import { recordOutcome } from '../src/waker.ts';

const owner = { name: 'Alex', email: 'alex@example.test', role: 'admin' as const, groups: [] };
const cap = 'defer-close-compaction';
const script = join(import.meta.dirname, '..', 'scripts', 'compact.ts');
const server = join(import.meta.dirname, '..', 'src', 'server.ts');
const run = (args: string[], env = process.env) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000, env });
function fixture(t: { after: (f: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'rf-compact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  checkAuthorityFormat(root);
  initSystem(root);
  openStore(root);
  return { root, inst: createInstance('monthly', 'march', owner.email) };
}

test('only explicitly opted-in owners use deferred compaction, including administrators', () => {
  assert.equal(can(owner, cap, {}), false);
  assert.equal(can(owner, cap, { [cap]: [owner.email] }), true);
  assert.equal(can({ ...owner, role: 'user' }, cap, { [cap]: [owner.email] }), true);
});

test('Close records a readable snapshot without running either full or geometric compaction, and stopped maintenance retries safely', async t => {
  const { root, inst } = fixture(t);
  const compact = () => run([script, root, inst.id]);
  assert.match(compact().stderr, /not a closed instance/);
  const f = join(inst.dir, 'working', 'report.csv');
  writeFileSync(f, 'preliminary\n');
  const earlier = await commit(inst.id, owner, 'Preliminary');
  await committed(inst.id);
  writeFileSync(f, 'finished\n');
  const gcLock = join(inst.dir, '.git', 'gc.pid');
  writeFileSync(gcLock, `${process.pid} ${hostname()}`);
  const prev = process.env.RF_GIT_REPACK_COMMITS;
  process.env.RF_GIT_REPACK_COMMITS = '1';
  try {
    await inst.close(owner, { deferCompaction: true });
    await committed(inst.id);
  } finally {
    if (prev === undefined) delete process.env.RF_GIT_REPACK_COMMITS;
    else process.env.RF_GIT_REPACK_COMMITS = prev;
  }
  assert.ok(!existsSync(join(inst.dir, '.git', 'rf-pruned')), 'the close snapshot did not trigger periodic repack/prune either');
  assert.equal(inst.doc.status, 'closed');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  const sha = git('rev-parse', 'HEAD');
  assert.equal(inst.log.at(-1)?.commit, sha);
  assert.equal(git('show', `${sha}:working/report.csv`), 'finished');
  assert.equal(git('show', `${earlier}:working/report.csv`), 'preliminary');
  assert.throws(() => inst.keep('late.csv', f), { status: 409 });
  const events = eventsFile(inst.series(), inst.id), canonical = readFileSync(events, 'utf8');
  const unreachable = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: inst.dir, input: 'uncommitted content for retained object\n', encoding: 'utf8',
  }).trim();

  const blocked = compact();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /gc is already running/);
  assert.equal(readFileSync(events, 'utf8'), canonical);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  rmSync(gcLock);
  const done = compact();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /close snapshot and history are readable/);
  assert.equal(compact().status, 0, 'a repeated compaction is safe');
  assert.equal(git('cat-file', '-p', unreachable), 'uncommitted content for retained object');
  assert.equal(git('rev-parse', 'HEAD^'), earlier);
  openStore(root);
  assert.equal(instance(inst.id).doc.status, 'closed');
  assert.equal(readFileSync(events, 'utf8'), canonical);
  assert.equal(git('rev-parse', 'HEAD'), sha);
});

test("outcomes and backlinks keep each period's Close policy after restart and grant changes", async t => {
  const { root, inst } = fixture(t);
  const other = createInstance('monthly', 'april', owner.email);
  await other.close(owner);
  writeJson('capabilities.json', { [cap]: [owner.email] });
  await inst.close(owner, { deferCompaction: can(owner, cap) });
  openStore(root);

  const prev = process.env.RF_GIT_REPACK_COMMITS;
  process.env.RF_GIT_REPACK_COMMITS = '1';
  const synced: string[] = [], original = fs.open;
  const patched = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const fd = await original(...args), sync = fd.sync.bind(fd);
    fd.sync = async () => { await sync(); synced.push(String(args[0])); };
    return fd;
  });
  syncBuiltinESMExports();
  try {
    const march = instance(inst.id), april = instance(other.id);
    writeJson('capabilities.json', {});
    recordOutcome(march, owner.email, { text: 'Updated', see: april });
    await Promise.all([committed(march.id), committed(april.id)]);
    writeJson('capabilities.json', { [cap]: [owner.email] });
    recordOutcome(april, owner.email, { text: 'Confirmed', see: march });
    await Promise.all([committed(march.id), committed(april.id)]);
    for (const i of [march, april]) {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: i.dir, encoding: 'utf8' }).trim();
      assert.equal(git('rev-parse', 'HEAD^^'), i.terminalEvent?.commit);
      git('fsck', '--full', '--no-dangling');
      assert.equal(existsSync(join(i.dir, '.git', 'rf-pruned')), i === april, `${i.label}: periodic prune`);
      for (const rel of ['objects', 'refs/heads/main'])
        assert.equal(synced.filter(path => path === join(i.dir, '.git', rel)).length, i === march ? 2 : 0, rel);
    }
    assert.equal(march.terminalEvent?.deferCompaction, true);
    assert.equal(april.terminalEvent?.deferCompaction, undefined);
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
    if (prev === undefined) delete process.env.RF_GIT_REPACK_COMMITS;
    else process.env.RF_GIT_REPACK_COMMITS = prev;
  }
});

test('startup and maintenance refuse the data root while an offline backup or restore holds its lease', async t => {
  const { root, inst } = fixture(t);
  const lease = (args: string[]) => spawnSync('flock', ['-n', root, process.execPath, ...args], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, RF_AGENT_ROOT: '/' },
  });
  const compact = lease([script, root, inst.id]);
  assert.equal(compact.status, 1);
  assert.match(compact.stderr, /data root is already in use/);
  for (const mode of [[], ['--verify-only']]) {
    const boot = lease([server, root, '0', ...mode]);
    assert.equal(boot.status, 1, boot.stderr);
    assert.match(boot.stderr, /data root is already in use/);
  }
});

test('first server start creates a missing data root privately even under umask 022', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-private-root-')), root = join(tmp, 'new', 'data');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // Boot the actual entry point, but intentionally stop at the missing sign-in config, before listening.
  const boot = spawnSync('sh', ['-c', 'umask 022; exec "$@"', 'sh', process.execPath, server, root, '0'], {
    encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH, RF_AGENT_ROOT: '/' },
  });
  assert.match(boot.stderr, /sign-in needs an app registered/);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, '..')).mode & 0o777, 0o700);
});

test('startup Git recovery removes a stale staged ref lock and leaves the history usable', async t => {
  const { inst } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  const prior = await commit(inst.id, owner, 'Last run');
  await committed(inst.id);
  git('update-ref', 'refs/rf/staged', prior);
  const ref = join(inst.dir, '.git', 'refs', 'rf', 'staged');
  writeFileSync(ref + '.lock', prior + '\n');
  cleanupStaleGitFiles(inst.dir);
  assert.ok(!existsSync(ref));
  assert.ok(!existsSync(ref + '.lock'));
  assert.equal(git('rev-parse', 'HEAD'), prior);
  await inst.close(owner, { deferCompaction: true });
  assert.equal(inst.log.at(-1)?.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('rev-parse', 'HEAD^'), prior);
});

test('a refused snapshot left in staging does not prevent another guarded commit before restart', async t => {
  const { inst } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  const first = await commit(inst.id, owner, 'First draft');
  await committed(inst.id);
  // The refused commit was a child of main; its cleanup failed. The next snapshot is its sibling, not its child.
  const abandoned = git('-c', 'user.name=Alex', '-c', 'user.email=alex@example.test', 'commit-tree', first + '^{tree}', '-p', first, '-m', 'Abandoned');
  git('update-ref', 'refs/rf/staged', abandoned);
  writeFileSync(join(inst.dir, 'working', 'final.csv'), 'finished\n');
  await inst.close(owner, { deferCompaction: true });
  assert.equal(git('rev-parse', 'HEAD^'), first);
  assert.equal(git('show', 'HEAD:working/final.csv'), 'finished');
  assert.equal(inst.log.at(-1)?.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('for-each-ref', 'refs/rf/staged'), '');
});

test('a signalled importer cannot seal an earlier staged snapshot as the current Close', async t => {
  const { inst } = fixture(t);
  const report = join(inst.dir, 'working', 'report.csv');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  writeFileSync(report, 'preliminary\n');
  const prior = await commit(inst.id, owner, 'First draft');
  await committed(inst.id);
  // The previous guarded commit published, but removing its staging ref failed.
  git('update-ref', 'refs/rf/staged', prior);
  writeFileSync(report, 'finished\n');
  const original = childProcess.spawn;
  const patched = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    if (args[0] === 'git' && args[1].includes('fast-import'))
      return original('sh', ['-c', 'wc -c >/dev/null; kill -TERM $$'], args[2]);
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(inst.close(owner, { deferCompaction: true }), /git fast-import failed.*SIGTERM/);
  } finally { patched.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(inst.doc.status, 'open');
  assert.ok(!inst.log.some(e => e.op === 'close'));
  assert.equal(git('rev-parse', 'HEAD'), prior);
  await inst.close(owner, { deferCompaction: true });
  assert.equal(git('show', 'HEAD:working/report.csv'), 'finished');
  assert.equal(inst.log.at(-1)?.commit, git('rev-parse', 'HEAD'));
});

test('first deferred Close flushes earlier loose and packed Git objects off the event loop before sealing', async t => {
  const { root, inst } = fixture(t);
  const report = join(inst.dir, 'working', 'report.csv');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  writeFileSync(report, 'baseline\n');
  await commit(inst.id, owner, 'Older revision');
  await committed(inst.id);
  git('repack', '-ad');
  const objects = join(inst.dir, '.git', 'objects'), packDir = join(objects, 'pack');
  const oldPack = readdirSync(packDir).find(name => name.endsWith('.pack'))!;
  assert.ok(oldPack);
  git('config', 'fastimport.unpackLimit', '9999');
  writeFileSync(report, 'final report, reused in the snapshot\n');
  await delay(1100); // Cache this file's object hash, so fast-import need not write it again at Close.
  const prior = await commit(inst.id, owner, 'Latest revision');
  await committed(inst.id);
  const oid = git('rev-parse', `${prior}:working/report.csv`), fanOut = join(objects, oid.slice(0, 2));
  const loose = join(fanOut, oid.slice(2));
  assert.ok(existsSync(loose));
  assert.ok(readFileSync(join(inst.dir, '.git', 'rf-seen.json'), 'latin1').includes(oid));

  const synced = new Set<string>(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = fs.open;
  let failOnce = true;
  const patched = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const fd = await original(...args), sync = fd.sync.bind(fd);
    fd.sync = async () => {
      if (args[0] === loose && failOnce) {
        failOnce = false;
        entered.resolve();
        await release.promise;
        throw Object.assign(new Error('simulated loose-object sync failure'), { code: 'EIO' });
      }
      await sync();
      synced.add(String(args[0]));
    };
    return fd;
  });
  syncBuiltinESMExports();
  try {
    const closing = inst.close(owner, { deferCompaction: true });
    const flushed = await Promise.race([entered.promise.then(() => true), closing.then(() => false, () => false)]);
    try {
      assert.ok(flushed, 'Close must sync the reused loose blob even on first opt-in');
      await delay(1); // Simulate the disk holding up a sync while another event-loop turn runs.
      assert.equal(inst.doc.status, 'open');
      assert.equal(inst.log.some(e => e.op === 'close'), false);
    } finally { release.resolve(); }
    await assert.rejects(closing, /simulated loose-object sync failure/);
    assert.equal(git('rev-parse', 'HEAD'), prior);
    assert.equal(inst.closing, false);
    openStore(root);
    assert.equal(instance(inst.id).doc.status, 'open');
    await instance(inst.id).close(owner, { deferCompaction: true });
    for (const path of [loose, fanOut, join(packDir, oldPack), join(packDir, oldPack.replace(/\.pack$/, '.idx')), packDir, objects]) {
      assert.ok(synced.has(path), `synced ${path}`);
    }
    assert.equal(instance(inst.id).log.at(-1)?.commit, git('rev-parse', 'HEAD'));
    assert.equal(git('rev-parse', 'HEAD^'), prior);
    assert.equal(git('show', 'HEAD:working/report.csv'), 'final report, reused in the snapshot');
    git('fsck', '--full', '--no-dangling');
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
});

test('deferred Close does not seal a snapshot from an external Git object store', async t => {
  const { inst } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  const prior = await commit(inst.id, owner, 'Last run');
  await committed(inst.id);
  const alternates = join(inst.dir, '.git', 'objects', 'info', 'alternates');
  writeFileSync(alternates, '/external-objects\n');
  await assert.rejects(inst.close(owner, { deferCompaction: true }), /self-contained instance Git object store/);
  assert.equal(inst.doc.status, 'open');
  assert.equal(inst.log.some(e => e.op === 'close'), false);
  rmSync(alternates);
  assert.equal(git('rev-parse', 'HEAD'), prior);
});

test('killing the offline command cannot unlock the root while its Git child still writes', async t => {
  const { root, inst } = fixture(t);
  await inst.close(owner, { deferCompaction: true });
  const bin = join(root, 'bin'), ready = join(bin, 'ready'), release = join(bin, 'release');
  mkdirSync(bin);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg do
  if [ "$arg" = gc ]; then
    touch "$RF_TEST_READY"
    while [ ! -e "$RF_TEST_RELEASE" ]; do sleep .02; done
    exit 1
  fi
done
exec "$RF_TEST_REAL_GIT" "$@"
`, { mode: 0o700 });
  const proc = spawn(process.execPath, [script, root, inst.id], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RF_TEST_READY: ready, RF_TEST_RELEASE: release, RF_TEST_REAL_GIT: realGit },
    stdio: 'ignore',
  });
  const exited = once(proc, 'exit');
  const waitFor = async (ok: () => boolean) => {
    const until = Date.now() + 5000;
    while (!ok() && Date.now() < until) await delay(20);
    assert.ok(ok(), 'subprocess wait timed out');
  };
  const tryLease = () => spawnSync('flock', ['-n', root, 'true']).status;
  try {
    await waitFor(() => existsSync(ready));
    proc.kill('SIGKILL');
    await exited;
    assert.equal(tryLease(), 1, 'maintenance child still holds the lease after its parent exits');
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await exited;
    writeFileSync(release, '');
    await waitFor(() => tryLease() === 0);
  }
  const retry = run([script, root, inst.id]);
  assert.equal(retry.status, 0, retry.stderr);
});

test('deferred Close rechecks authority after the snapshot is built and leaves no terminal entry on refusal', async t => {
  const { root, inst } = fixture(t);
  const prior = await commit(inst.id, owner, 'Last run');
  let checks = 0;
  await assert.rejects(inst.close(owner, { deferCompaction: true, allow: () => {
    if (++checks === 2) throw new Error('authority changed during snapshot');
  } }), /authority changed during snapshot/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: inst.dir, encoding: 'utf8' }).trim(), prior);
  assert.equal(inst.closing, false);
  assert.equal(inst.log.some(e => e.op === 'close'), false);
  openStore(root);
  assert.equal(instance(inst.id).doc.status, 'open');
  await instance(inst.id).close(owner, { deferCompaction: true });
  assert.equal(instance(inst.id).doc.status, 'closed');
});
