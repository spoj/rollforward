import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a pre-run script that cannot spawn for want of file descriptors fails its start, never the server', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-spawn-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const d of ['data', 'inst/working', 'scratch']) mkdirSync(join(tmp, d), { recursive: true });
  const script = `
    import { openSync, closeSync } from 'node:fs';
    import { initSystem } from ${JSON.stringify(new URL('../src/system.ts', import.meta.url).href)};
    import { startPreScript } from ${JSON.stringify(new URL('../src/runner.ts', import.meta.url).href)};
    initSystem(${JSON.stringify(join(tmp, 'data'))});
    const view = { instance: '/work/ws/s/i', dir: ${JSON.stringify(join(tmp, 'inst'))}, pylib: ${JSON.stringify(join(tmp, 'pylib'))}, ro: [], names: {}, series: {}, env: {} };
    const fds = [];
    try { for (;;) fds.push(openSync('/dev/null', 'r')); } catch {}
    for (const fd of fds.splice(-3)) closeSync(fd);
    const error = await startPreScript({ token: 'emfile', id: 'i', n: 1, view, skills: [], prompt: 'p' }).then(() => 'started', e => e.message);
    for (const fd of fds) closeSync(fd);
    await new Promise(r => setTimeout(r, 200));
    console.log(JSON.stringify({ error }));
  `;
  const out = execFileSync('prlimit', ['--nofile=256', process.execPath, '--input-type=module', '-e', script], {
    env: { ...process.env, RF_SCRATCH: join(tmp, 'scratch'), RF_SANDBOX_SCOPE: '' }, encoding: 'utf8',
  });
  assert.notEqual(JSON.parse(out.trim()).error, 'started');
});
