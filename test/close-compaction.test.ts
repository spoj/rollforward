import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { can } from '../src/auth.ts';
import { checkAuthorityFormat } from '../src/authority-format.ts';
import { commit, committed } from '../src/git.ts';
import { eventsFile } from '../src/message-store.ts';
import { createInstance, instance, openStore } from '../src/store.ts';
import { initSystem } from '../src/system.ts';

const owner = { name: 'Alex', email: 'alex@example.test', role: 'admin' as const, groups: [] };
const cap = 'defer-close-compaction';
const script = join(import.meta.dirname, '..', 'scripts', 'compact.ts');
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

test('startup and maintenance refuse the data root while an offline backup or restore holds its lease', async t => {
  const { root, inst } = fixture(t);
  const lease = (args: string[]) => spawnSync('flock', ['-n', root, process.execPath, ...args], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, RF_AGENT_ROOT: '/' },
  });
  const compact = lease([script, root, inst.id]);
  assert.equal(compact.status, 1);
  assert.match(compact.stderr, /data root is already in use/);
  for (const mode of [[], ['--verify-only']]) {
    const boot = lease([join(import.meta.dirname, '..', 'src', 'server.ts'), root, '0', ...mode]);
    assert.equal(boot.status, 1, boot.stderr);
    assert.match(boot.stderr, /data root is already in use/);
  }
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
