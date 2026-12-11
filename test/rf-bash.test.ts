import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SHELL_PATH, piSettings } from '../src/runner.ts';

const wrapper = fileURLToPath(new URL('../bin/rf-bash', import.meta.url));

// Pi runs each bash tool call as `<shellPath> -c COMMAND`, as this does.
function run(command: string, limit: string, extraMs = 15_000, detached = true) {
  const started = Date.now();
  const r = spawnSync('/bin/sh', [wrapper, '-c', command], {
    env: { ...process.env, RF_BASH_TIMEOUT: limit }, encoding: 'utf8', timeout: Number(limit) * 1000 + extraMs, detached,
  });
  return { ...r, ms: Date.now() - started };
}

test('Pi runs bash through rf-bash, which the sandbox serves at /app/bin', () => {
  assert.equal(piSettings.shellPath, SHELL_PATH);
  assert.equal(SHELL_PATH, '/app/bin/rf-bash');
  assert.ok(existsSync(wrapper));
});

test('a command within the limit keeps its output and exit code and leaves zero lingering sleep processes', () => {
  for (let i = 0; i < 5; i++) {
    const r = run('echo out; echo err >&2; exit 3', '7321');
    assert.equal(r.status, 3);
    assert.equal(r.stdout, 'out\n');
    assert.equal(r.stderr, 'err\n');
    assert.ok(r.ms < 2000, `fast command took ${r.ms} ms`);
  }
  const left = spawnSync('pgrep', ['-f', 'sleep 7321'], { encoding: 'utf8' });
  assert.equal(left.stdout, '', 'no watchdog sleep left behind after normal exit');
});

test('a polling loop whose pgrep -f matches its own shell is stopped at the limit, with a note for the agent', () => {
  const r = run('sleep 600 & (sleep 7322 &) ; while pgrep -f "rf-bash-self-match" >/dev/null; do sleep 1; done # rf-bash-self-match', '2');
  assert.equal(r.error, undefined, 'the wrapper itself must end, not the test timeout');
  assert.equal(r.status, 124);
  assert.ok(r.ms < 2000 + 12_000, `took ${r.ms} ms`);
  assert.match(r.stderr, /rf: stopped after 2 s, the limit on one bash call/);
  const leftChild = spawnSync('pgrep', ['-f', 'sleep 600'], { encoding: 'utf8' });
  assert.equal(leftChild.stdout, '', 'its background child processes are stopped too');
  const leftGrandchild = spawnSync('pgrep', ['-f', 'sleep 7322'], { encoding: 'utf8' });
  assert.equal(leftGrandchild.stdout, '', 'its grandchild processes are stopped too');
});

test('detached rf-bash aborted via process.kill(-pid, SIGKILL) closes stdio immediately with zero orphans', async () => {
  const child = spawn(wrapper, ['-c', 'while true; do echo hi; sleep 0.05; done # rf-bash-abort-marker'], {
    env: { ...process.env, RF_BASH_TIMEOUT: '37' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let out = '';
  let stdoutClosed = false;
  let stderrClosed = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stdout.once('end', () => { stdoutClosed = true; });
  child.stderr.once('end', () => { stderrClosed = true; });
  child.stderr.resume();

  // Wait ~300ms (and at least one line of output) before sending Pi's group SIGKILL.
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('loop produced no output before abort')), 3000);
    const check = () => {
      if (out.includes('hi\n')) {
        clearTimeout(deadline);
        setTimeout(resolve, 250);
      } else {
        setTimeout(check, 20);
      }
    };
    check();
  });

  const killAt = Date.now();
  process.kill(-child.pid!, 'SIGKILL');

  const closed = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for rf-bash close after group SIGKILL')), 3000)),
  ]);
  const elapsedMs = Date.now() - killAt;
  assert.equal(closed.signal, 'SIGKILL');
  assert.equal(stdoutClosed, true, 'stdout pipe must close promptly');
  assert.equal(stderrClosed, true, 'stderr pipe must close promptly');
  assert.ok(elapsedMs < 1000, `expected < 1000ms close after kill(-pid, SIGKILL), took ${elapsedMs}ms`);

  const leftLoop = spawnSync('pgrep', ['-f', 'rf-bash-abort-marker'], { encoding: 'utf8' });
  assert.equal(leftLoop.stdout, '', 'no surviving loop shell after group SIGKILL');
  const leftWatchdog = spawnSync('pgrep', ['-f', 'sleep 37'], { encoding: 'utf8' });
  assert.equal(leftWatchdog.stdout, '', 'no surviving watchdog sleep after group SIGKILL');
});

test('non-detached invocation still enforces RF_BASH_TIMEOUT and exits 124', () => {
  const r = run('sleep 7325 & wait', '2', 15_000, false);
  assert.equal(r.error, undefined);
  assert.equal(r.status, 124);
  assert.match(r.stderr, /rf: stopped after 2 s, the limit on one bash call/);
  const left = spawnSync('pgrep', ['-f', 'sleep 7325'], { encoding: 'utf8' });
  assert.equal(left.stdout, '', 'non-detached timeout fallback stops background children too');
});

test("a command's own exit 124 before the limit is not reported as the limit", () => {
  const r = run('exit 124', '5');
  assert.equal(r.status, 124);
  assert.doesNotMatch(r.stderr, /rf: stopped/);
});

test('an invalid or all-zero RF_BASH_TIMEOUT falls back to the default instead of disabling the limit', () => {
  for (const bad of ['abc', '0', '00', '000']) {
    const r = spawnSync('/bin/sh', [wrapper, '-c', 'sleep 0.15; ps -o pid= -g "$(ps -o pgid= -p $$ | tr -d " ")" | wc -l'], {
      env: { ...process.env, RF_BASH_TIMEOUT: bad }, encoding: 'utf8', timeout: 10_000, detached: true,
    });
    assert.equal(r.status, 0, `${bad}: ${r.stderr}`);
    // Process group has runner + command shell + ps/wc + live watchdog subshell (>= 3 procs while running).
    assert.ok(Number(r.stdout.trim()) >= 3, `RF_BASH_TIMEOUT=${bad} must keep watchdog alive on default timeout, saw ${r.stdout.trim()} procs`);
  }
});

test('other invocations go to bash unchanged', () => {
  const r = spawnSync('/bin/sh', [wrapper, '--version'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /GNU bash/);
});

test('concurrent fast commands with long RF_BASH_TIMEOUT exit promptly without hanging or leaking watchdogs', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, () => new Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }>((resolve, reject) => {
    const started = Date.now();
    const c = spawn('/bin/sh', [wrapper, '-c', 'echo fast; exit 7'], {
      env: { ...process.env, RF_BASH_TIMEOUT: '7321' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const timer = setTimeout(() => {
      try { process.kill(-c.pid!, 'SIGKILL'); } catch {}
      reject(new Error('rf-bash hung on fast command'));
    }, 5000);
    c.stdout.resume();
    c.stderr.resume();
    c.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ms: Date.now() - started });
    });
  })));
  for (const r of results) {
    assert.equal(r.code, 7);
    assert.equal(r.signal, null);
    assert.ok(r.ms < 5000, `fast command took ${r.ms} ms`);
  }
});
