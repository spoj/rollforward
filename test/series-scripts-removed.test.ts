import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { createInstance, openStore } from '../src/store.ts';
import { newToken } from '../src/auth.ts';
import { ownSeries } from './owner-fixture.ts';

const repo = join(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(r => s.close(() => r()));
  return port;
}

async function startServer(root: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.ts', root, String(port), ...extraArgs], {
    cwd: repo,
    env: {
      ...process.env,
      RF_HOST: '127.0.0.1',
      RF_PUBLIC_URL: `http://127.0.0.1:${port}`,
      RF_OIDC_ISSUER: 'https://login.microsoftonline.com/test/v2.0',
      RF_OIDC_CLIENT_ID: 'test-client',
      RF_MIN_FREE_GB: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const ready = await new Promise<boolean>(resolve => {
    const t = setTimeout(() => resolve(false), 10_000);
    const check = () => { if (out.includes(`http://127.0.0.1:${port}`)) { clearTimeout(t); resolve(true); } };
    child.stdout.on('data', check);
    child.once('exit', () => { clearTimeout(t); resolve(false); });
  });
  if (!ready) { child.kill('SIGKILL'); throw new Error(`server did not start:\n${out}\n${err}`); }
  return {
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(r => child.once('exit', () => r()));
      }
    },
  };
}

test('series-scripts routes are gone, inert disk bundles and RF_SERIES_SCRIPTS=1 are ignored, and historical start/scripts log entries stay readable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-scripts-gone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alice = 'alice@demo.test';
  initSystem(root);
  openStore(root);
  saveTree({
    workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
    series: { s1: { name: 'Monthly', workspace: 'w' } },
  });
  writeJson('users.json', { [alice]: { role: 'admin', name: 'Alice' } });
  mkdirSync(join(root, 'series', 's1'), { recursive: true });
  ownSeries('s1', alice, [], true);

  // Historical run entry with scripts version + historical op:'start' entry.
  const inst = createInstance('s1', '2026-12', alice);
  inst.append('server', 'run', { run: 1, runner: alice, scripts: 2, key: 'shared' });
  inst.append('server', 'start', { run: 1, scripts: 2, outcome: 'done', seconds: 0.4, exitCode: 0, summary: 'pre-run finished' });
  inst.append('server', 'done', { run: 1, aborted: false, seen: 1, cost: 0, estimated: false });

  // Inert pre-existing DATA/series-scripts/<sid>/ bundle on disk (including start.sh).
  const v1 = join(root, 'series-scripts', 's1', 'versions', '1');
  mkdirSync(v1, { recursive: true });
  writeFileSync(join(v1, 'start.sh'), '#!/bin/sh\necho should-never-run > /tmp/bad\n');
  writeFileSync(join(v1, '.pushed.json'), JSON.stringify({ version: 1, by: alice, at: new Date().toISOString(), base: 0 }));
  symlinkSync('versions/1', join(root, 'series-scripts', 's1', 'live'));

  const rawTok = newToken(alice, 'test', 7);

  // 1. Normal server with RF_SERIES_SCRIPTS=1 still refuses all /scripts routes (404) and serves historical logs intact.
  const srv = await startServer(root, { RF_SERIES_SCRIPTS: '1' });
  t.after(() => srv.stop());
  const H = { authorization: `Bearer ${rawTok}` };

  const getVers = await fetch(`${srv.base}/api/series/s1/scripts/versions`, { headers: H });
  assert.equal(getVers.status, 404);
  const getLive = await fetch(`${srv.base}/api/series/s1/scripts/versions/live`, { headers: H });
  assert.equal(getLive.status, 404);
  const postPush = await fetch(`${srv.base}/api/series/s1/scripts/versions`, {
    method: 'POST', headers: { ...H, 'content-type': 'application/json' },
    body: JSON.stringify({ base: 0, files: { 'a.sh': Buffer.from('echo hi').toString('base64') } }),
  });
  assert.equal(postPush.status, 404);

  const instRes = await fetch(`${srv.base}/api/instances/${inst.id}`, { headers: H });
  assert.equal(instRes.status, 200);
  const instBody = await instRes.json() as { log: { op: string; scripts?: number; outcome?: string; summary?: string }[] };
  assert.equal(instBody.log.find(e => e.op === 'run')?.scripts, 2);
  const startEntry = instBody.log.find(e => e.op === 'start');
  assert.equal(startEntry?.outcome, 'done');
  assert.equal(startEntry?.summary, 'pre-run finished');

  const runsRes = await fetch(`${srv.base}/api/runs`, { headers: H });
  assert.equal(runsRes.status, 200);
  const costsRes = await fetch(`${srv.base}/api/costs`, { headers: H });
  assert.equal(costsRes.status, 200);

  // Inert DATA/series-scripts/ directory was not modified or deleted by openStore/server startup.
  assert.equal(existsSync(join(v1, 'start.sh')), true);

  await srv.stop();

  // 2. --verify-only mode refuses /scripts/versions with 503 even when RF_SERIES_SCRIPTS=1.
  const vsrv = await startServer(root, { RF_SERIES_SCRIPTS: '1' }, ['--verify-only']);
  t.after(() => vsrv.stop());
  const vGet = await fetch(`${vsrv.base}/api/series/s1/scripts/versions`, { headers: H });
  assert.equal(vGet.status, 503);
  await vsrv.stop();
});

test('waker ignores inert DATA/series-scripts/ bundles and RF_SERIES_SCRIPTS=1, starting Pi directly with no /scripts mount', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-scripts-waker-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({
        workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
        series: { s1: { name: 'One', workspace: 'w' } },
      });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(join(root, 'series', 's1'), { recursive: true });
      ownSeries('s1', alice, [], true);

      const v1 = join(root, 'series-scripts', 's1', 'versions', '1');
      mkdirSync(v1, { recursive: true });
      writeFileSync(join(v1, 'start.sh'), '#!/bin/sh\\nexit 0\\n');
      writeFileSync(join(v1, '.pushed.json'), JSON.stringify({ version: 1, by: alice, at: new Date().toISOString(), base: 0 }));
      symlinkSync('versions/1', join(root, 'series-scripts', 's1', 'live'));

      let capturedView = null;
      const done = Promise.withResolvers();
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async ({ view, onEvent }) => {
            capturedView = view;
            return {
              turn: async prompt => {
                onEvent({ type: 'message_start', message: { role: 'user', content: prompt } });
                onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
                done.resolve();
                return { settled: Promise.resolve({ aborted: false }) };
              },
              steer: async () => {},
              stop: async () => {},
            };
          },
        },
      });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      const { kick, stop } = await import('./src/waker.ts');

      const inst = createInstance('s1', 'R1', alice);
      inst.append(alice, 'comment', { text: 'hello' });
      kick(inst);
      await done.promise;
      await new Promise(r => setTimeout(r, 150));

      assert.ok(capturedView, 'startRun must be called directly');
      assert.equal(capturedView.env.RF_SCRIPTS, undefined);
      assert.equal(capturedView.ro.some(([, dst]) => dst === '/scripts'), false);
      const runEntry = inst.log.find(e => e.op === 'run');
      assert.equal(runEntry.scripts, undefined);
      assert.equal(inst.log.some(e => e.op === 'start'), false);
      stop();
    `], { cwd: repo, env: { ...process.env, RF_MIN_FREE_GB: '0', RF_SERIES_SCRIPTS: '1' }, timeout: 15_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('built rf CLI omits series scripts from help and rejects series scripts commands', () => {
  execFileSync(process.execPath, ['--no-warnings', 'build.mjs'], { cwd: join(repo, 'cli'), stdio: 'pipe' });
  const cli = join(repo, 'cli', 'rf.mjs');
  const help = execFileSync(process.execPath, [cli, 'help'], { encoding: 'utf8', env: { ...process.env, RF_CONFIG: join(tmpdir(), 'nonexistent-rf-cfg.json') } });
  assert.doesNotMatch(help, /series scripts/i);
  const seriesHelp = execFileSync(process.execPath, [cli, 'help', 'series'], { encoding: 'utf8', env: { ...process.env, RF_CONFIG: join(tmpdir(), 'nonexistent-rf-cfg.json') } });
  assert.doesNotMatch(seriesHelp, /series scripts/i);
  let failed = false;
  try {
    execFileSync(process.execPath, [cli, 'series', 'scripts', 'versions', 'Work/Monthly'], {
      encoding: 'utf8', stdio: 'pipe',
      env: { ...process.env, RF_URL: 'http://127.0.0.1:1', RF_TOKEN: 'rft_dummy' },
    });
  } catch {
    failed = true;
  }
  assert.equal(failed, true, 'rf series scripts must fail as an unknown command');
});
