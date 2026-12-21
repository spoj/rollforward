import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const change of ['Stop', 'expiry', 'grant removal', 'edit', 'no change']) test(`opening prompt uses current repeat approvals after worker readiness: ${change}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-repeat-startup-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { asPerson } from './src/auth.ts';
      import { connectService } from './src/logins.ts';
      import { repeatSettings, workerRepeats } from './src/repeat.ts';
      import { createInstance, openStore } from './src/store.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      const root = ${JSON.stringify(root)}, change = ${JSON.stringify(change)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      writeJson('capabilities.json', { 'repeat-approval': [alice] });
      writeJson('connections.json', { reports: { type: 'service', paths: ['drafts/'], url: 'http://demo.test/' } });
      connectService(alice, 'reports');
      ownSeries('s', alice, ['reports:drafts/']);
      const inst = createInstance('s', 'Starting', alice);
      const expires = Date.now() + 60_000, instruction = 'Save the weekly report as a draft.';
      const terms = { kind: 'connection', name: 'reports', instruction, action: 'save draft', target: 'weekly report',
        conditions: 'Only after reconciliation', expires: new Date(expires).toISOString() };
      const settings = body => repeatSettings('s', asPerson(alice), body);
      const saved = settings({ op: 'add', revision: settings().revision, rule: terms });
      const id = saved.rules[0].rule.id;
      const starting = Promise.withResolvers(), startup = Promise.withResolvers(), turning = Promise.withResolvers(), settled = Promise.withResolvers();
      const steers = [];
      let emit;
      mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async o => { emit = o.onEvent; starting.resolve(); return startup.promise; } } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      const { active, kick } = await import('./src/waker.ts');
      const comment = inst.append(alice, 'comment', { text: 'Start checking the report.' });
      kick(inst);
      await starting.promise;
      const a = active.get(inst.id);
      assert.equal(workerRepeats(inst, a.authority)[0].instruction, instruction, 'the captured lease can use the original rule');
      const edited = 'Save only the reconciled totals as a draft.';
      if (change === 'Stop') settings({ op: 'stop', id, revision: saved.revision });
      if (change === 'expiry') mock.timers.enable({ apis: ['Date'], now: expires });
      if (change === 'grant removal') writeJson('capabilities.json', {});
      if (change === 'edit') settings({ op: 'edit', id, revision: saved.revision, rule: { ...terms, instruction: edited } });
      const queuedTexts = a.texts.size;
      startup.resolve({
        turn: async text => {
          emit({ type: 'message_start', message: { role: 'user', content: text } });
          emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
          turning.resolve(text);
          return { settled: settled.promise };
        },
        steer: async text => { steers.push(text); }, stop: async () => {},
      });
      const text = await turning.promise;
      assert.equal(text.includes(instruction), change === 'no change', 'never deliver a stale repeat instruction');
      assert.equal(text.includes(edited), change === 'edit', 'deliver new terms, not the original');
      assert.equal(text.includes('Repeat approvals for this series'), change !== 'grant removal');
      assert.ok(text.includes('Repeat history: an empty list'), 'even after Stop, expiry or revocation, do not revive an older instruction');
      assert.ok(text.includes('Authority epoch ' + a.authority.epoch + '.'));
      assert.match(text, /Start checking the report/);
      assert.equal(queuedTexts, 0, 'no undelivered draft is bound to a log position');
      assert.equal(a.delivered, comment.seq, 'the acknowledged opening text advances delivery');
      assert.equal(a.texts.size, 0, 'the exact delivered text consumes its binding');
      settled.resolve({ aborted: false });
      await new Promise(ok => setImmediate(ok));
      await a.ended;
      assert.deepEqual(steers, [], 'startup changes are already reflected in the first prompt');
      assert.equal(inst.log.findLast(e => e.op === 'done')?.seen, comment.seq);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0', RF_EXECPOLICY_MODE: 'enforce' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const action of ['remove', 'lease', 'lease-calls']) for (const result of ['resolve', 'reject']) test(`a starting run retires fully before deletion or drain completes: ${action}, ${result}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-starting-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import * as connections from './src/connections.ts';
      import { initSystem, saveTree, tree, changes, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, action = ${JSON.stringify(action)}, result = ${JSON.stringify(result)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] }, w2: { name: 'Elsewhere', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(root + '/series/s', { recursive: true }); ownSeries('s', alice);
      const starting = Promise.withResolvers(), startup = Promise.withResolvers(), stopping = Promise.withResolvers(), stopped = Promise.withResolvers(), charged = Promise.withResolvers();
      let turns = 0, steers = 0, stops = 0, calls = action === 'lease-calls';
      const run = { turn: async () => { turns++; }, steer: async () => { steers++; }, stop: async () => { stops++; stopping.resolve(); await stopped.promise; } };
      mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => { starting.resolve(); return startup.promise; } } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      mock.module('./src/connections.ts', { namedExports: { ...connections, hasCalls: () => calls, abortCalls: () => {}, drainCalls: () => charged.promise } });
      const { active, byToken, drain, drained, kick, remove, updating } = await import('./src/waker.ts');
      const inst = createInstance('s', 'Starting', alice);
      mkdirSync(inst.dir + '/working', { recursive: true });
      const marker = inst.dir + '/working/kept';
      writeFileSync(marker, 'kept until every sandbox stops');
      inst.append(alice, 'comment', { text: 'Work.' });
      kick(inst);
      await starting.promise;
      const a = active.get(inst.id), index = root + '/.rf/runs/' + a.token;
      assert.equal(a.run, undefined);
      assert.ok(a.ready && existsSync(index));
      drain();
      let deleted = false;
      const deletion = action === 'remove' ? remove(inst, alice, () => ({ cost: 0, runs: [] })).then(() => { deleted = true; }) : undefined;
      if (action.startsWith('lease')) {
        const t = tree();
        t.series.s.workspace = 'w2';
        saveTree(t);
        changes.emit('change', 'tree');
      }
      await new Promise(ok => setImmediate(ok));
      assert.equal(byToken.has(a.token), false, 'a cut revokes its token even before Pi is ready');
      assert.equal(updating(), 1, 'one run is counted once even while it is both active and retiring');
      assert.equal(drained(), false);
      assert.equal(deleted, false);
      const ending = a.ended;
      assert.ok(ending, 'a cut with calls is already tracked as retiring');
      if (action === 'lease-calls') {
        result === 'resolve' ? startup.resolve(run) : startup.reject(new Error('startup failed'));
        await new Promise(ok => setImmediate(ok));
        assert.equal(turns, 0, 'a revoked starting run cannot prompt while its calls drain');
        assert.equal(a.timer, undefined, 'a revoked starting run cannot arm a time limit');
        inst.append(alice, 'comment', { text: 'A late instruction.' });
        kick(inst);
        assert.equal(steers, 0, 'a revoked run cannot be steered while its calls drain');
      }
      calls = false;
      charged.resolve();
      await new Promise(ok => setImmediate(ok));
      assert.equal(drained(), false, 'draining calls alone cannot retire a starting sandbox');
      if (result === 'resolve') {
        startup.resolve(run);
        await stopping.promise;
        assert.equal(drained(), false, 'finish cannot remove retiring while stop is pending');
        assert.equal(existsSync(index), true);
        assert.equal(deleted, false);
        assert.equal(existsSync(marker), true, 'remove waits for the sandbox before inst.clear');
        stopped.resolve();
      } else startup.reject(new Error('startup failed'));
      await ending;
      await deletion;
      assert.equal(drained(), true);
      assert.equal(existsSync(index), false);
      assert.equal(turns, 0, 'a cut during startup never sends an initial prompt');
      assert.equal(stops, result === 'resolve' ? 1 : 0);
      assert.equal(a.done, true);
      if (action !== 'remove') assert.equal(inst.log.filter(e => e.op === 'done').length, 1);
      if (deletion) assert.equal(existsSync(marker), false);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const phase of ['startup', 'prompt']) test(`shutdown sends no new work after a pending ${phase} completes, leaving the run for recovery`, () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-stopping-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { existsSync, mkdirSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      import { committed } from './src/git.ts';
      const root = ${JSON.stringify(root)}, phase = ${JSON.stringify(phase)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(root + '/series/s', { recursive: true });
      ownSeries('s', alice, [], true);
      const starting = Promise.withResolvers(), startup = Promise.withResolvers(), turning = Promise.withResolvers(), prompt = Promise.withResolvers();
      let turns = 0, steers = 0;
      const run = { turn: async () => { turns++; turning.resolve(); await prompt.promise; return { settled: new Promise(() => {}) }; }, steer: async () => { steers++; }, stop: async () => {} };
      mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => { starting.resolve(); return startup.promise; } } });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      const { active, byToken, kick, recover, stop } = await import('./src/waker.ts');
      const inst = createInstance('s', 'Stopping', alice);
      inst.append(alice, 'comment', { text: 'Work.' });
      kick(inst);
      await starting.promise;
      const a = active.get(inst.id), index = root + '/.rf/runs/' + a.token;
      if (phase === 'prompt') { startup.resolve(run); await turning.promise; }
      stop();
      inst.append(alice, 'comment', { text: 'A late instruction.' });
      startup.resolve(run);
      prompt.resolve();
      await new Promise(ok => setImmediate(ok));
      assert.equal(turns, phase === 'startup' ? 0 : 1, 'shutdown cannot send an initial prompt after startup completes');
      assert.equal(steers, 0, 'shutdown cannot flush instructions after prompt acknowledgement');
      assert.equal(a.timer, undefined, 'shutdown cannot arm a new time limit');
      assert.equal(active.size, 0);
      assert.equal(byToken.size, 0);
      assert.equal(a.done, false, 'shutdown leaves the run unfinished for recovery');
      assert.equal(existsSync(index), true, 'restart still has the token needed to remove scratch');
      recover();
      assert.equal(inst.log.findLast(e => e.op === 'done').error, 'a restart cut the run');
      assert.ok(inst.log.findLast(e => e.op === 'wake'));
      await committed(inst.id);
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0' }, timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a run already in active is not double-counted in starting when startWaiting runs, and a startRun failure after logging releases its slot', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-starting-slots-'));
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
      saveTree({
        workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
        series: { s1: { name: 'One', workspace: 'w' }, s2: { name: 'Two', workspace: 'w' }, s3: { name: 'Three', workspace: 'w' } },
      });
      writeJson('users.json', { [alice]: { role: 'user' } });
      for (const s of ['s1', 's2', 's3']) { mkdirSync(root + '/series/' + s, { recursive: true }); ownSeries(s, alice, [], true); }

      const gates = new Map();
      const started = [];
      const runFor = (id, settled, onEvent) => ({
        turn: async prompt => {
          onEvent({ type: 'message_start', message: { role: 'user', content: prompt } });
          onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
          return { settled };
        },
        steer: async () => {},
        stop: async () => {},
      });
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async ({ id, onEvent }) => {
            started.push(id);
            const g = gates.get(id);
            g?.started.resolve();
            if (g?.startup) return g.startup.promise;
            return runFor(id, g?.settled ? g.settled.promise : Promise.resolve({ aborted: false }), onEvent);
          },
        },
      });
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      const { active, kick, stop } = await import('./src/waker.ts');

      const i1 = createInstance('s1', 'R1', alice);
      const i2 = createInstance('s2', 'R2', alice);
      const i3 = createInstance('s3', 'R3', alice);
      gates.set(i1.id, { started: Promise.withResolvers(), startup: Promise.withResolvers() });
      gates.set(i2.id, { started: Promise.withResolvers(), settled: Promise.withResolvers() });
      gates.set(i3.id, { started: Promise.withResolvers(), settled: Promise.withResolvers() });

      i1.append(alice, 'comment', { text: 'go1' });
      i2.append(alice, 'comment', { text: 'go2' });
      kick(i1);
      kick(i2);
      await Promise.all([gates.get(i1.id).started.promise, gates.get(i2.id).started.promise]);
      assert.equal(active.size, 2);

      // Queue i3 while RF_MAX_RUNS=2 is full (i1 is still pending inside startRun).
      i3.append(alice, 'comment', { text: 'go3' });
      kick(i3);
      await new Promise(r => setTimeout(r, 1700));
      assert.equal(active.has(i3.id), false);

      // Finish i2: i3 must immediately take the second slot even though i1 is still awaiting startRun!
      gates.get(i2.id).settled.resolve({ aborted: false });
      await gates.get(i3.id).started.promise;
      assert.equal(active.get(i3.id)?.inst.id, i3.id, 'queued waiting run immediately takes freed slot');

      // Part 2: startRun rejecting after loggedRun=true calls finishRun() inside begin(), freeing the slot for a queued run.
      const s4 = 's4', s5 = 's5';
      saveTree({
        workspaces: { w: { name: 'Work', owners: [alice], members: [] } },
        series: {
          s1: { name: 'One', workspace: 'w' }, s2: { name: 'Two', workspace: 'w' }, s3: { name: 'Three', workspace: 'w' },
          s4: { name: 'Four', workspace: 'w' }, s5: { name: 'Five', workspace: 'w' },
        },
      });
      for (const s of [s4, s5]) { mkdirSync(root + '/series/' + s, { recursive: true }); ownSeries(s, alice, [], true); }

      gates.get(i3.id).settled.resolve({ aborted: false });
      await new Promise(r => setTimeout(r, 50));

      const i4 = createInstance(s4, 'R4', alice);
      const i5 = createInstance(s5, 'R5', alice);
      gates.set(i4.id, { started: Promise.withResolvers(), startup: Promise.withResolvers() });
      gates.set(i5.id, { started: Promise.withResolvers(), settled: Promise.withResolvers() });
      i4.append(alice, 'comment', { text: 'go4' });
      kick(i4);
      await gates.get(i4.id).started.promise;
      assert.equal(active.size, 2);

      i5.append(alice, 'comment', { text: 'go5' });
      kick(i5);
      await new Promise(r => setTimeout(r, 1700));
      assert.equal(active.has(i5.id), false);

      // Rejecting i4's startRun triggers catch (loggedRun=true) -> finishRun() inside begin().
      gates.get(i4.id).startup.reject(new Error('synthetic startRun failure'));
      await gates.get(i5.id).started.promise;
      assert.equal(active.get(i5.id)?.inst.id, i5.id, 'startRun failure inside begin() immediately frees slot for waiting run');
      assert.match(i4.log.findLast(e => e.op === 'done')?.error ?? '', /synthetic startRun failure/);

      gates.get(i5.id).settled.resolve({ aborted: false });
      stop();
      gates.get(i1.id).startup.resolve({ turn: async () => ({ settled: new Promise(() => {}) }), steer: async () => {}, stop: async () => {} });
      await new Promise(r => setTimeout(r, 100));
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '2' }, timeout: 15_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
