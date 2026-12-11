import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('an interrupt during natural turn cost draining stops the sandbox and marks the run aborted', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-finish-race-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as connections from './src/connections.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(root + '/series/s', { recursive: true });
      ownSeries('s', alice);
      const turned = Promise.withResolvers(), settled = Promise.withResolvers(), draining = Promise.withResolvers(), charge = Promise.withResolvers(), rpc = Promise.withResolvers();
      let stops = 0;
      const run = {
        turn: async () => { turned.resolve(); return { settled: settled.promise }; },
        steer: async () => {}, interrupt: () => rpc.promise,
        stop: async () => { stops++; },
      };
      mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => run } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      mock.module('./src/connections.ts', { namedExports: { ...connections,
        hasCalls: () => true, abortCalls: () => {}, drainCalls: () => { draining.resolve(); return charge.promise; },
      } });
      const { active, interruptRun, kick } = await import('./src/waker.ts');
      const inst = createInstance('s', 'Race', alice);
      inst.append(alice, 'comment', { text: 'Work.' });
      kick(inst);
      await turned.promise;
      const a = active.get(inst.id);
      settled.resolve({ aborted: false });
      await draining.promise;
      const interrupted = interruptRun(a);
      charge.resolve();
      await new Promise(ok => setImmediate(ok));
      rpc.resolve();
      await interrupted;
      assert.equal(stops, 1, 'interrupt stops the sandbox once');
      const dones = inst.log.filter(e => e.op === 'done');
      assert.equal(dones.length, 1);
      assert.equal(dones[0].aborted, true);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const phase of ['before-log', 'before-sandbox']) test(`pre-sandbox failures release the memory reservation and try each due sibling once: ${phase}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-start-cycle-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(root + '/series/s', { recursive: true });
      ownSeries('s', alice);
      const phase = ${JSON.stringify(phase)};
      process.env.RF_MIN_FREE_GB = '6';
      const os = await import('node:os'), indexes = await import('./src/indexes.ts');
      mock.method(os.default, 'freemem', () => 6.5 * 2 ** 30);
      (await import('node:module')).syncBuiltinESMExports();
      let confirms = 0, attempts = 0;
      mock.method(console, 'error', () => {});
      if (phase === 'before-log') mock.module('./src/runner.ts', { namedExports: { ...runner, pylib: () => { attempts++; throw new Error('ENOSPC'); } } });
      else mock.module('./src/indexes.ts', { namedExports: { ...indexes, prepare: () => { attempts++; throw new Error('ENOSPC'); } } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {
        if (++confirms > 2) throw Object.assign(new Error('repeated confirmation'), { status: 401 });
      } } });
      const { active, byToken, kick } = await import('./src/waker.ts');
      const first = createInstance('s', 'First', alice), second = createInstance('s', 'Second', alice);
      for (const inst of [first, second]) inst.append(alice, 'comment', { text: 'Work.' });
      kick(first);
      kick(second);
      await new Promise(ok => setTimeout(ok, 2000));
      assert.equal(confirms, 2, 'each due sibling is tried once without a phantom memory reservation or an infinite retry');
      assert.equal(attempts, 2);
      assert.equal(active.size, 0);
      assert.equal(byToken.size, 0);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a run ended while prompt acknowledgement is pending cannot steer or arm a new limit timer', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-ended-prompt-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(root + '/series/s', { recursive: true });
      ownSeries('s', alice);
      process.env.RF_LIMIT_MIN = '120';
      const turning = Promise.withResolvers(), prompt = Promise.withResolvers();
      let steers = 0, limits = 0;
      const timeout = globalThis.setTimeout;
      mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => { if (ms === 120 * 60000) limits++; return timeout(fn, ms, ...args); });
      const run = {
        turn: async () => { turning.resolve(); await prompt.promise; return { settled: new Promise(() => {}) }; },
        steer: async () => { steers++; }, interrupt: async () => {}, stop: async () => {},
      };
      mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => run } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      const { active, interruptRun, kick } = await import('./src/waker.ts');
      const inst = createInstance('s', 'Prompt', alice);
      inst.append(alice, 'comment', { text: 'Work.' });
      kick(inst);
      await turning.promise;
      await interruptRun(active.get(inst.id));
      inst.append(alice, 'comment', { text: 'A later instruction.' });
      prompt.resolve();
      await new Promise(ok => setImmediate(ok));
      assert.equal(steers, 0);
      assert.equal(limits, 0);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
