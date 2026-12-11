import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (name: string, body: string, env: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), `rf-${name}-`));
  try {
    return execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson, rfDir } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      const nap = ms => new Promise(ok => setTimeout(ok, ms));
      initSystem(root);
      openStore(root);
      const series = ['s1', 's2', 's3'];
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: Object.fromEntries(series.map(s => [s, { name: s, workspace: 'w' }])) });
      writeJson('users.json', { [alice]: { role: 'user' } });
      for (const s of series) { mkdirSync(root + '/series/' + s, { recursive: true }); ownSeries(s, alice); }
      ${body}
    `], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0', ...env }, timeout: 20_000, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    assert.fail(`${(e as { stdout: string }).stdout}\n${(e as { stderr: string }).stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('a freed slot starts only as many waiting instances as there are free slots', () => {
  run('stampede', `
    const turn = Promise.withResolvers(), confirming = Promise.withResolvers();
    let confirms = 0, started = 0;
    mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => { started++; return { turn: async () => ({ settled: started === 1 ? turn.promise : new Promise(() => {}) }), steer: async () => {}, interrupt: async () => {}, stop: async () => {} }; } } });
    mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => { if (++confirms > 1) await confirming.promise; } } });
    const { kick, active, queued } = await import('./src/waker.ts');
    const insts = series.map(s => createInstance(s, 'I', alice));
    for (const i of insts) i.append(alice, 'comment', { text: 'Work.' });
    kick(insts[0]);
    while (!active.size) await nap(20);
    kick(insts[1]); kick(insts[2]);
    while (!(queued(insts[1])?.why.includes('runs are going') && queued(insts[2])?.why.includes('runs are going'))) await nap(20);
    assert.equal(confirms, 1);
    turn.resolve({ aborted: false });
    await nap(300);
    assert.equal(confirms, 2, 'one slot freed starts one waiting instance, not every one');
    process.exit(0);
  `, { RF_MAX_RUNS: '1' });
});

test("a run whose sandbox fails to stop logs it, never ending the server", () => {
  const out = run('ended', `
    // The run answers all it was sent, so nothing starts after it to wait on its end.
    const answered = async () => { const a = [...(await import('./src/waker.ts')).active.values()][0]; a.seen = a.sent; return { settled: Promise.resolve({ aborted: false }) }; };
    mock.module('./src/runner.ts', { namedExports: { ...runner, startRun: async () => ({ turn: answered, steer: async () => {}, interrupt: async () => {}, stop() { throw new Error('stop failed'); } }) } });
    mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
    const { kick } = await import('./src/waker.ts');
    const inst = createInstance('s1', 'I', alice);
    inst.append(alice, 'comment', { text: 'Work.' });
    kick(inst);
    while (!inst.log.some(e => e.op === 'done')) await nap(20);
    await nap(500);
    assert.equal(inst.log.filter(e => e.op === 'run').length, 1);
    console.log('alive');
    process.exit(0);
  `);
  assert.match(out, /alive/);
});

test('a wake tick that throws logs it, never ending the server', () => {
  const out = run('tick', `
    const { startWaking } = await import('./src/waker.ts');
    startWaking();
    writeFileSync(rfDir() + '/wakes.json', JSON.stringify({ pending: {}, fired: {}, requests: [] }));
    await nap(300);
    console.log('alive');
    process.exit(0);
  `, { RF_WAKE_TICK_MS: '50' });
  assert.match(out, /alive/);
});
