import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupStaleGitFiles, commit, committed, forget, pack } from '../src/git.ts';

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, maxBuffer: 64 << 20 });

test('forget fences new history immediately but waits for commits and packing already queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-git-')), who = { name: 'Agent', email: 'agent@x' };
  writeFileSync(join(dir, 'file'), 'kept');
  const gate = Promise.withResolvers<void>(), queued = commit(dir, who, 'Last run', gate.promise), packing = pack(dir);
  let forgotten = false;
  const done = forget(dir).then(() => { forgotten = true; });
  await assert.rejects(commit(dir, who, 'Too late'), /deleted/);
  await assert.rejects(pack(dir), /deleted/);
  assert.equal(forgotten, false);
  gate.resolve();
  await Promise.all([queued, packing, done]);
  assert.equal(git(dir, 'log', '-1', '--format=%s').toString().trim(), 'Last run');
  rmSync(dir, { recursive: true, force: true });
});

test('a commit holds the whole folder, every file whatever its size or name, and links as links; nothing a run leaves bends it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-git-')), big = randomBytes(5 << 20), w = (rel: string, data: string | Buffer) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), data);
  };
  w('log.jsonl', '{"seq":1}\n');
  w('upload/AR aging.csv', 'a,b\n');
  utimesSync(join(dir, 'upload/AR aging.csv'), 1.7e9, 1.7e9);
  w('working/run.sh', 'echo hi\n');
  chmodSync(join(dir, 'working/run.sh'), 0o755);
  w('working/big.bin', big);
  w('working/.gitignore', '*\n');
  w('working/repo/.git/HEAD', 'ref: refs/heads/main\n');
  w('working/repo/kept.txt', 'kept\n');
  w('working/.GIT/config', 'x\n');
  w('working/git~1', 'x\n');
  w('working/a\\.git', 'x\n');
  w('working/\\.git', 'kept: git takes a backslash first\n');
  symlinkSync('x', join(dir, 'working/.gitmodules'));
  w('working/two\nlines.txt', 'odd\n');
  writeFileSync(Buffer.concat([Buffer.from(join(dir, 'working') + '/'), Buffer.from([0xe9, 0x2e, 0x74, 0x78, 0x74])]), 'latin-1 name\n');
  symlinkSync('/etc/passwd', join(dir, 'working/passwd'));
  execFileSync('mkfifo', [join(dir, 'working/fifo')]);

  await new Promise(ok => setTimeout(ok, 1100)); // so the next commit keeps what it read of each file
  const first = await commit(dir, { name: 'Ann <Lee>', email: 'ann@x.com' }, 'Close 2026-09\n\nSigned-off-by: Ann Lee <ann@x.com>');
  assert.match(first, /^[0-9a-f]{40}$/);
  const files = git(dir, 'ls-tree', '-r', '-z', '--full-tree', first).toString().split('\0').filter(Boolean).map(l => [l.split(' ')[0], l.split('\t')[1]]);
  assert.deepEqual(files.map(([, p]) => p).sort(), ['log.jsonl', 'upload/AR aging.csv', 'working/.gitignore', 'working/big.bin', 'working/passwd', 'working/repo/kept.txt', 'working/run.sh', 'working/two\nlines.txt', 'working/\\.git', 'working/\ufffd.txt'].sort(), 'all but what git refuses');
  assert.deepEqual(Object.fromEntries(files.filter(([, p]) => ['working/run.sh', 'working/passwd', 'log.jsonl'].includes(p)).map(([m, p]) => [p, m])), { 'log.jsonl': '100644', 'working/run.sh': '100755', 'working/passwd': '120000' });
  assert.equal(git(dir, 'show', `${first}:working/passwd`).toString(), '/etc/passwd', 'the link, never what it points to');
  assert.ok(git(dir, 'show', `${first}:working/big.bin`).equals(big));
  assert.equal(git(dir, 'log', '-1', '--format=%an|%ae|%B', first).toString().trim(), 'Ann Lee|ann@x.com|Close 2026-09\n\nSigned-off-by: Ann Lee <ann@x.com>');
  assert.equal(git(dir, 'status', '--porcelain', '--', 'upload').toString(), '', 'the index is the commit, for a run to diff against');

  w('working/run.sh', 'echo bye\n');
  const [second, third] = await Promise.all([commit(dir, { name: 'agent', email: 'agent@x' }, 'Run 2'), commit(dir, { name: 'agent', email: 'agent@x' }, 'Run 2, again')]);
  assert.equal(git(dir, 'rev-parse', `${third}^`).toString().trim(), second, 'one at a time');
  assert.equal(git(dir, 'rev-parse', `${second}^`).toString().trim(), first);
  assert.equal(git(dir, 'diff', '--name-only', first, second).toString(), 'working/run.sh\n', 'the files read before, unread');
  writeFileSync(join(dir, 'upload/AR aging.csv'), 'a,c\n');
  utimesSync(join(dir, 'upload/AR aging.csv'), 1.7e9, 1.7e9);
  const fourth = await commit(dir, { name: 'agent', email: 'agent@x' }, 'Same size, same time');
  assert.equal(git(dir, 'show', `${fourth}:upload/AR aging.csv`).toString(), 'a,c\n', 'a file changed in place, its time put back, is read again');
  rmSync(dir, { recursive: true, force: true });
});

test("a commit refuses a folder whose files' holes, what sparse files read as zeros but never hold, are over 4 GB in all, rather than read them", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-git-')), who = { name: 'Agent', email: 'agent@x' };
  writeFileSync(join(dir, 'kept.txt'), 'kept');
  execFileSync('truncate', ['-s', '5G', join(dir, 'sparse.bin')]);
  const started = Date.now();
  await assert.rejects(commit(dir, who, 'Run 1'), /^Error: sparse\.bin has holes, as a sparse file does, and the folder's files have over 4 GB of them in all, which a commit would read in full: remove it$/);
  assert.ok(Date.now() - started < 5000, 'unread');
  rmSync(join(dir, 'sparse.bin'));
  await commit(dir, who, 'Run 1');
  assert.equal(git(dir, 'show', 'HEAD:kept.txt').toString(), 'kept');
  rmSync(dir, { recursive: true, force: true });
});

test('a commit skips symlinks inside a .gitmodules directory while keeping regular files there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-git-')), who = { name: 'Agent', email: 'agent@x' };
  mkdirSync(join(dir, 'working', '.gitmodules', 'nested'), { recursive: true });
  mkdirSync(join(dir, 'working', 'gitmod~1'), { recursive: true });
  writeFileSync(join(dir, 'working', '.gitmodules', 'kept.txt'), 'plain\n');
  symlinkSync('target', join(dir, 'working', '.gitmodules', 'sub'));
  symlinkSync('target', join(dir, 'working', '.gitmodules', 'nested', 'deep'));
  symlinkSync('target', join(dir, 'working', 'gitmod~1', 'short'));
  const hash = await commit(dir, who, 'Run 1');
  const paths = git(dir, 'ls-tree', '-r', '--name-only', hash).toString().trim().split('\n');
  assert.deepEqual(paths, ['working/.gitmodules/kept.txt']);
  rmSync(dir, { recursive: true, force: true });
});

test('commit and pack refuse an unknown relative instance id instead of targeting a relative directory', async () => {
  const who = { name: 'Agent', email: 'agent@x' };
  await assert.rejects(commit('nonexistent-id-1234', who, 'Run 1'), /no directory for instance nonexistent-id-1234/);
  await assert.rejects(pack('nonexistent-id-1234'), /no directory for instance nonexistent-id-1234/);
});

test('periodic geometric repack runs serialized on the commit queue, sets delta attributes, and recover cleans tmp packs', async () => {
  const prev = process.env.RF_GIT_REPACK_COMMITS;
  process.env.RF_GIT_REPACK_COMMITS = '3';
  const dir = mkdtempSync(join(tmpdir(), 'rf-git-repack-')), who = { name: 'Agent', email: 'agent@x' };
  try {
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(dir, 'log.jsonl'), `${'{"seq":' + i + '}\n'.repeat(20)}`);
      await commit(dir, who, `Run ${i}`);
    }
    await committed(dir);
    assert.equal(readFileSync(join(dir, '.git', 'info', 'attributes'), 'utf8'), 'log.jsonl delta\nscreen.json delta\n');
    const packDir = join(dir, '.git', 'objects', 'pack');
    const packs = readdirSync(packDir).filter(f => f.endsWith('.pack'));
    assert.ok(packs.length >= 1 && packs.length <= 2, `expected geometric repack to consolidate packs, got ${packs.length}`);
    assert.ok(existsSync(join(dir, '.git', 'rf-pruned')), 'weekly prune stamp recorded');
    // Stale tmp pack/idx/lock files (including git repack's .tmp-<pid>-pack-*) are removed while real packs stay untouched.
    writeFileSync(join(packDir, 'tmp_pack_stale'), 'x');
    writeFileSync(join(packDir, 'tmp_idx_stale'), 'x');
    writeFileSync(join(packDir, '.tmp-99999-pack-abcdef.pack'), 'x');
    writeFileSync(join(dir, '.git', 'gc.pid'), '12345');
    cleanupStaleGitFiles(dir);
    assert.equal(existsSync(join(packDir, 'tmp_pack_stale')), false);
    assert.equal(existsSync(join(packDir, 'tmp_idx_stale')), false);
    assert.equal(existsSync(join(packDir, '.tmp-99999-pack-abcdef.pack')), false);
    assert.equal(existsSync(join(dir, '.git', 'gc.pid')), false);
    assert.deepEqual(readdirSync(packDir).filter(f => f.endsWith('.pack')), packs);
  } finally {
    if (prev === undefined) delete process.env.RF_GIT_REPACK_COMMITS;
    else process.env.RF_GIT_REPACK_COMMITS = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
