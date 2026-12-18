// Deliberate, stopped maintenance of one closed instance; not part of serving a request or recovery.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkAuthorityFormat } from '../src/authority-format.ts';
import { dataRootLockStdio, lockDataRoot } from '../src/data-root-lock.ts';
import { instance, openStore } from '../src/store.ts';

try {
  const [dataRoot, id, ...rest] = process.argv.slice(2);
  if (!dataRoot || !id || !/^[\w-]+$/.test(id) || rest.length) throw new Error('usage: node scripts/compact.ts DATA_ROOT INSTANCE_ID');
  const root = realpathSync(dataRoot);
  lockDataRoot(root);
  checkAuthorityFormat(root, true);
  openStore(root, undefined, true);
  const inst = instance(id);
  const close = inst.log.findLast(e => e.seq > inst.copied && e.op === 'close');
  if (inst.doc.status !== 'closed' || typeof close?.commit !== 'string' || !/^[a-f0-9]{40}$/.test(close.commit))
    throw new Error(`${id}: not a closed instance with a recorded Git snapshot`);

  const hash = close.commit, dir = join(inst.dir, '.git');
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || realpathSync(dir) !== dir
    || ['objects/info/alternates', 'commondir', 'worktrees', 'gitdir', 'shallow'].some(p => lstatSync(join(dir, p), { throwIfNoEntry: false }))
    || readdirSync(dir, { recursive: true, withFileTypes: true }).some(e => e.isSymbolicLink()))
    throw new Error(`${id}: not a self-contained instance repository`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (...args: string[]) => execFileSync('git', [`--git-dir=${dir}`, ...args], {
    cwd: inst.dir, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'inherit', 'inherit', ...dataRootLockStdio()],
  });
  const check = () => {
    git('merge-base', '--is-ancestor', hash, 'refs/heads/main');
    git('fsck', '--full', '--no-dangling');
  };
  check();
  // Retain reflogs and even unreachable objects. Do not force through a Git lock or detach from our data-root lease.
  git('-c', 'core.fsync=committed,pack-metadata', '-c', 'core.fsyncMethod=fsync',
    '-c', 'pack.windowMemory=256m', '-c', 'pack.threads=1',
    '-c', 'gc.autoDetach=false', '-c', 'gc.packRefs=false', '-c', 'gc.reflogExpire=never', '-c', 'gc.reflogExpireUnreachable=never',
    '-c', 'gc.worktreePruneExpire=never', '-c', 'rerere.enabled=false',
    'gc', '--quiet', '--prune=never');
  check();
  console.log(`Compacted ${id}; its close snapshot and history are readable.`);
} catch (e) {
  console.error(`Compaction failed: ${(e as Error).message}`);
  process.exitCode = 1;
}
