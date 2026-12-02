import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('startRun and runWakeCheck failing to spawn for want of file descriptors fail their start, never the server', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-spawn-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const d of ['data', 'inst/working', 'scratch']) mkdirSync(join(tmp, d), { recursive: true });
  const script = `
    import { openSync, closeSync } from 'node:fs';
    import { initSystem } from ${JSON.stringify(new URL('../src/system.ts', import.meta.url).href)};
    import { startRun } from ${JSON.stringify(new URL('../src/runner.ts', import.meta.url).href)};
    import { runWakeCheck } from ${JSON.stringify(new URL('../src/wake-check.ts', import.meta.url).href)};
    initSystem(${JSON.stringify(join(tmp, 'data'))});
    const view = { instance: '/work/ws/s/i', dir: ${JSON.stringify(join(tmp, 'inst'))}, pylib: ${JSON.stringify(join(tmp, 'pylib'))}, ro: [], names: {}, series: {}, env: {} };
    const fds = [];
    const exhaust = () => {
      try { for (;;) fds.push(openSync('/dev/null', 'r')); } catch {}
      for (const fd of fds.splice(-3)) closeSync(fd);
    };
    const release = () => { while (fds.length) closeSync(fds.pop()); };

    exhaust();
    const runErr = await startRun({ token: 'emfile-run', id: 'i', n: 1, view, skills: [], onEvent: () => {} }).then(() => 'started', e => e.message);
    release();

    exhaust();
    const checkErr = await runWakeCheck({ token: 'emfile-check', id: 'i', view, skills: [], script: 'working/check.py', signal: new AbortController().signal }).then(() => 'started', e => e.message);
    release();

    await new Promise(r => setTimeout(r, 200));
    console.log(JSON.stringify({ runErr, checkErr }));
  `;
  const out = execFileSync('prlimit', ['--nofile=256', process.execPath, '--input-type=module', '-e', script], {
    env: { ...process.env, OPENROUTER_API_KEY: 'test-key', RF_SCRATCH: join(tmp, 'scratch'), RF_SANDBOX_SCOPE: '' }, encoding: 'utf8',
  });
  const parsed = JSON.parse(out.trim());
  assert.notEqual(parsed.runErr, 'started');
  assert.notEqual(parsed.checkErr, 'started');
});
