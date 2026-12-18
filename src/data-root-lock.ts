import { spawnSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';

let lock: number | undefined;

// A lease on the directory's inode: no PID file to clean, and no writes even in verify-only mode.
// Keep the directory itself in place when restoring into it; replacing it would replace the lock too.
export function lockDataRoot(root: string) {
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  const r = spawnSync('flock', ['-n', '-x', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (r.status !== 0) {
    closeSync(fd);
    if (r.status === 75) throw new Error(`${root}: data root is already in use (server, backup, restore or maintenance)`);
    throw new Error(`${root}: flock failed: ${r.error?.message || r.stderr?.toString().trim() || r.signal || r.status}`);
  }
  lock = fd;
}

// Mutating Git commands inherit the lease. Even if the parent is killed, startup must not
// mistake a still-running Git child's locks and temporary packs for abandoned files.
export const dataRootLockStdio = () => lock === undefined ? [] : [lock];
