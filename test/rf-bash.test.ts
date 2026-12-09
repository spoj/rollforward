import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SHELL_PATH, piSettings } from '../src/runner.ts';

const wrapper = fileURLToPath(new URL('../bin/rf-bash', import.meta.url));

// Pi runs each bash tool call as `<shellPath> -c COMMAND`, as this does.
function run(command: string, limit: string, extraMs = 15_000) {
  const started = Date.now();
  const r = spawnSync('/bin/sh', [wrapper, '-c', command], {
    env: { ...process.env, RF_BASH_TIMEOUT: limit }, encoding: 'utf8', timeout: Number(limit) * 1000 + extraMs, detached: true,
  });
  return { ...r, ms: Date.now() - started };
}

test('Pi runs bash through rf-bash, which the sandbox serves at /app/bin', () => {
  assert.equal(piSettings.shellPath, SHELL_PATH);
  assert.equal(SHELL_PATH, '/app/bin/rf-bash');
  assert.ok(existsSync(wrapper));
});

test('a command within the limit keeps its output and exit code', () => {
  const r = run('echo out; echo err >&2; exit 3', '5');
  assert.equal(r.status, 3);
  assert.equal(r.stdout, 'out\n');
  assert.equal(r.stderr, 'err\n');
});

test('a polling loop whose pgrep -f matches its own shell is stopped at the limit, with a note for the agent', () => {
  const r = run('sleep 600 & while pgrep -f "rf-bash-self-match" >/dev/null; do sleep 1; done # rf-bash-self-match', '2');
  assert.equal(r.error, undefined, 'the wrapper itself must end, not the test timeout');
  assert.equal(r.status, 124);
  assert.ok(r.ms < 2000 + 12_000, `took ${r.ms} ms`);
  assert.match(r.stderr, /rf: stopped after 2 s, the limit on one bash call/);
  const left = spawnSync('pgrep', ['-f', 'sleep 600'], { encoding: 'utf8' });
  assert.equal(left.stdout, '', 'its background processes are stopped too');
});

test("a command's own exit 124 before the limit is not reported as the limit", () => {
  const r = run('exit 124', '5');
  assert.equal(r.status, 124);
  assert.doesNotMatch(r.stderr, /rf: stopped/);
});

test('an invalid RF_BASH_TIMEOUT falls back to the default instead of no limit', () => {
  const r = spawnSync('/bin/sh', [wrapper, '-c', 'echo ok'], { env: { ...process.env, RF_BASH_TIMEOUT: 'abc' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ok\n');
});

test('other invocations go to bash unchanged', () => {
  const r = spawnSync('/bin/sh', [wrapper, '--version'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /GNU bash/);
});
