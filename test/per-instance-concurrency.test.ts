import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pylib } from '../src/runner.ts';

const repoRoot = join(import.meta.dirname, '..');

test('two instances in the same series run concurrently: /api & /api/status report both, noted() steers both, ref-counted mount barrier holds rename until all mounts finish, archive blocks until all finish, and retireSeries retires all', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-per-inst-conc-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync } from 'node:fs';
      import { createServer } from 'node:net';
      import { idp } from './test/idp.ts';
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      const entra = await idp(), probe = createServer();
      await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
      const port = probe.address().port, base = 'http://127.0.0.1:' + port;
      await new Promise(ok => probe.close(ok));
      Object.assign(process.env, entra.env(base), {
        RF_ADMINS: alice, RF_HOST: '127.0.0.1', RF_MAX_RUNS: '4', RF_MIN_FREE_GB: '0', RF_SCRATCH: root + '/scratch',
      });
      for (const name of ['RF_BROWSER_URL', 'RF_TUNNEL_URL', 'OPENROUTER_API_KEY', 'EXA_API_KEY']) delete process.env[name];

      const runner = await import('./src/runner.ts');
      const authEntra = await import('./src/entra.ts');
      const gates = new Map();
      const steered = new Map();
      mock.module('./src/entra.ts', { namedExports: { ...authEntra, confirm: async () => {} } });
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          startRun: async ({ id, onEvent }) => {
            const g = gates.get(id);
            g.mountEntered.resolve();
            await g.mountRelease.promise;
            return {
              turn: async text => {
                onEvent({ type: 'message_start', message: { role: 'user', content: text } });
                onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
                g.turned.resolve();
                return { settled: g.settled.promise };
              },
              steer: async text => { (steered.get(id) ?? steered.set(id, []).get(id)).push(text); },
              interrupt: async () => { g.settled.resolve({ aborted: true }); },
              stop: async () => {},
            };
          },
        },
      });

      const { initSystem, saveTree, writeJson } = await import('./src/system.ts');
      const { openStore, createInstance } = await import('./src/store.ts');
      const { ownSeries } = await import('./test/owner-fixture.ts');
      const { addNote } = await import('./src/messages.ts');
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s1: { name: 'Close', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'admin' } });
      mkdirSync(root + '/series/s1', { recursive: true });
      ownSeries('s1', alice, [], true);

      process.argv = [process.execPath, 'src/server.ts', root, String(port)];
      const ready = Promise.withResolvers();
      mock.method(console, 'log', line => { if (String(line).startsWith('rollforward on')) ready.resolve(); });
      await import('./src/server.ts');
      await ready.promise;

      const cookie = (await entra.signIn(base, alice)).headers.getSetCookie().find(c => c.startsWith('rf_session=')).split(';')[0];
      const { active, activeInSeries, busy, isMounting, kick, noted, retireSeries, setWake } = await import('./src/waker.ts');

      const i1 = createInstance('s1', 'Jan', alice);
      const i2 = createInstance('s1', 'Feb', alice);
      const mkGate = () => ({
        mountEntered: Promise.withResolvers(),
        mountRelease: Promise.withResolvers(),
        turned: Promise.withResolvers(),
        settled: Promise.withResolvers(),
      });
      gates.set(i1.id, mkGate());
      gates.set(i2.id, mkGate());

      // Start BOTH instances of series s1 concurrently and hold both inside startRun() (ref-count = 2 on mount barrier!)
      i1.append(alice, 'comment', { thread: 'c2', text: 'Work Jan' });
      i2.append(alice, 'comment', { thread: 'c2', text: 'Work Feb' });
      kick(i1);
      kick(i2);
      await Promise.all([gates.get(i1.id).mountEntered.promise, gates.get(i2.id).mountEntered.promise]);
      assert.equal(isMounting('s1'), true, 'mount barrier active while both runs mount');
      assert.equal(activeInSeries('s1').length, 2, 'both instances of s1 active simultaneously');
      assert.equal(busy('s1'), true);

      // Rename i1 while BOTH mounts are in flight -> must wait!
      let renameDone = false;
      const renameReq = fetch(base + '/api/instances/' + i1.id + '/rename?as=Jan-Renamed', { method: 'POST', headers: { cookie } })
        .then(async r => { renameDone = true; return { status: r.status, body: await r.json() }; });
      await new Promise(r => setTimeout(r, 120));
      assert.equal(renameDone, false, 'rename blocked while both mounts are active');

      // Release i2 mount FIRST -> i1 is STILL mounting, so ref-counted barrier MUST stay true and keep blocking rename!
      gates.get(i2.id).mountRelease.resolve();
      await gates.get(i2.id).turned.promise;
      await new Promise(r => setTimeout(r, 120));
      assert.equal(isMounting('s1'), true, 'ref-counted mount barrier stays held until ALL concurrent mounts finish');
      assert.equal(renameDone, false, 'rename MUST stay blocked while i1 mount is still in flight');

      // Now release i1 mount -> barrier drops to 0 -> rename immediately succeeds while BOTH runs stay active!
      gates.get(i1.id).mountRelease.resolve();
      await gates.get(i1.id).turned.promise;
      const renRes = await renameReq;
      assert.equal(renRes.status, 200);
      assert.equal(i1.label, 'Jan-Renamed');
      assert.equal(isMounting('s1'), false);
      assert.equal(active.has(i1.id), true);
      assert.equal(active.has(i2.id), true);

      // /api and /api/status report BOTH instances as running!
      const apiList = await (await fetch(base + '/api', { headers: { cookie } })).json();
      const s1Insts = apiList[0].series[0].instances;
      assert.equal(s1Insts.find(x => x.id === i1.id).running, true);
      assert.equal(s1Insts.find(x => x.id === i2.id).running, true);
      const status = await (await fetch(base + '/api/status', { headers: { cookie } })).json();
      assert.equal(status.running.length, 2, '/api/status lists BOTH concurrent same-series runs');
      assert.deepEqual(status.running.map(r => r.path).sort(), ['Work/Close/Feb', 'Work/Close/Jan-Renamed']);

      // setWake() from each concurrent run resolves its own active entry independently!
      const w1 = setWake(i1.id, { at: '2099-01-01T00:00:00Z', from: 'Work/Close/Jan-Renamed', inst: i1.id, text: 'w1' });
      const w2 = setWake(i2.id, { at: '2099-01-01T00:00:00Z', from: 'Work/Close/Feb', inst: i2.id, text: 'w2' });
      assert.equal(w1.request, false);
      assert.equal(w2.request, false);

      // noted('s1') steers BOTH active runs! And an agent note from i1 steers i2 WITHOUT self-steering i1!
      addNote(root + '/series/s1', alice, 'note', { text: 'Shared rate update' });
      noted('s1');
      assert.ok((steered.get(i1.id) ?? []).some(t => t.includes('Shared rate update')), 'i1 steered by human series note');
      assert.ok((steered.get(i2.id) ?? []).some(t => t.includes('Shared rate update')), 'i2 steered by human series note');
      const i1Before = (steered.get(i1.id) ?? []).length;
      const i2Before = (steered.get(i2.id) ?? []).length;
      addNote(root + '/series/s1', 'agent', 'note', { text: 'Note from Jan', run: 1, runner: alice, see: { inst: i1.id, label: i1.label } });
      noted('s1');
      assert.equal((steered.get(i1.id) ?? []).length, i1Before, 'i1 does not self-steer its own note');
      assert.equal((steered.get(i2.id) ?? []).length, i2Before + 1, 'sibling i2 IS steered by i1 series note');

      // Archiving series or workspace returns 409 while runs are active!
      assert.equal((await fetch(base + '/api/series/s1', { method: 'PUT', headers: { cookie }, body: JSON.stringify({ archived: true }) })).status, 409);
      assert.equal((await fetch(base + '/api/workspaces/w', { method: 'PUT', headers: { cookie }, body: JSON.stringify({ archived: true }) })).status, 409);

      // Finish i1 while i2 remains active -> archive STILL returns 409!
      gates.get(i1.id).settled.resolve({ aborted: false });
      for (let k = 0; k < 50 && active.has(i1.id); k++) await new Promise(r => setTimeout(r, 20));
      assert.equal(active.has(i1.id), false);
      assert.equal(active.has(i2.id), true);
      assert.equal((await fetch(base + '/api/series/s1', { method: 'PUT', headers: { cookie }, body: JSON.stringify({ archived: true }) })).status, 409);

      // Start i1 again so BOTH are active, then retireSeries('s1') retires BOTH cleanly!
      gates.set(i1.id, mkGate());
      gates.get(i1.id).mountRelease.resolve();
      i1.append(alice, 'comment', { thread: 'c9', text: 'Second run Jan' });
      kick(i1);
      await gates.get(i1.id).turned.promise;
      assert.equal(activeInSeries('s1').length, 2);
      await retireSeries('s1');
      assert.equal(activeInSeries('s1').length, 0);
      assert.equal(busy('s1'), false);

      entra.close();
      process.exit(0);
    `], { cwd: repoRoot, timeout: 25_000, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    assert.fail(`${(e as { stdout?: string }).stdout ?? ''}\n${(e as { stderr?: string }).stderr ?? ''}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared series/.pylib concurrency: snapshotPylib retries moved-dir race when a sibling run is active and fails fast when alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-pylib-conc-'));
  try {
    // 1. Direct pylib() removes startup hooks and hashes normal packages cleanly
    const libDir = join(root, '.pylib'), instDir = join(root, 'inst');
    mkdirSync(join(libDir, 'pkg'), { recursive: true });
    mkdirSync(instDir, { recursive: true });
    writeFileSync(join(libDir, 'pkg', 'mod.py'), 'X = 1\n');
    writeFileSync(join(libDir, 'sitecustomize.py'), 'BAD = 1\n');
    const h = pylib(libDir, instDir);
    assert.match(h, /^[a-f0-9]{64}$/);
    const tsv = readFileSync(join(instDir, 'pylib.tsv'), 'utf8');
    assert.ok(tsv.includes('pkg/mod.py'));
    assert.equal(tsv.includes('sitecustomize.py'), false);

    // 2. snapshotPylib retries up to 3 times on "a folder moved" when a sibling run is active in the same series,
    //    and does NOT retry when no sibling run is active!
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { mkdirSync } from 'node:fs';
      import * as runner from './src/runner.ts';
      import * as entra from './src/entra.ts';
      import { initSystem, saveTree, writeJson } from './src/system.ts';
      import { ownSeries } from './test/owner-fixture.ts';
      import { createInstance, openStore } from './src/store.ts';

      const root = ${JSON.stringify(root + '/waker')}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'W', owners: [alice], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' }, s2: { name: 'S2', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      for (const s of ['s1', 's2']) { mkdirSync(root + '/series/' + s, { recursive: true }); ownSeries(s, alice, [], true); }

      let failMap = new Map();
      let callsByInst = new Map();
      const turned = new Map();
      const settled = new Map();
      mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });
      mock.module('./src/runner.ts', {
        namedExports: {
          ...runner,
          pylib: (dir, instDir) => {
            const left = failMap.get(instDir) ?? 0;
            callsByInst.set(instDir, (callsByInst.get(instDir) ?? 0) + 1);
            if (left > 0) {
              failMap.set(instDir, left - 1);
              throw new Error('a folder moved during the Python package listing');
            }
            return runner.pylib(dir, instDir);
          },
          startRun: async ({ id }) => ({
            turn: async () => { turned.get(id)?.resolve(); return { settled: settled.get(id).promise }; },
            steer: async () => {},
            interrupt: async () => {},
            stop: async () => {},
          }),
        },
      });
      mock.method(console, 'error', () => {});

      const { active, kick, stop } = await import('./src/waker.ts');
      const i1 = createInstance('s1', 'A', alice);
      const i2 = createInstance('s1', 'B', alice);
      const solo = createInstance('s2', 'Solo', alice);
      for (const i of [i1, i2, solo]) { turned.set(i.id, Promise.withResolvers()); settled.set(i.id, Promise.withResolvers()); }

      // Start i1 first so s1 has an active sibling
      i1.append(alice, 'comment', { thread: 'c2', text: 'Go A' });
      kick(i1);
      await turned.get(i1.id).promise;
      assert.equal(active.has(i1.id), true);

      // i2 encounters 2 transient moved-folder races while sibling i1 is active -> retries & succeeds on 3rd attempt!
      failMap.set(i2.dir, 2);
      i2.append(alice, 'comment', { thread: 'c2', text: 'Go B' });
      kick(i2);
      await turned.get(i2.id).promise;
      assert.equal(callsByInst.get(i2.dir), 3, 'retried transient moved-folder race while sibling was active');
      assert.equal(active.has(i2.id), true);

      // solo in s2 (NO sibling active!) encounters 1 moved-folder error -> fails fast on attempt 1 without retry!
      failMap.set(solo.dir, 1);
      solo.append(alice, 'comment', { thread: 'c2', text: 'Go Solo' });
      kick(solo);
      await new Promise(r => setTimeout(r, 1800));
      assert.equal(callsByInst.get(solo.dir), 1, 'must fail fast without retry when no sibling is active');
      assert.equal(active.has(solo.id), false);

      stop();
      process.exit(0);
    `], { cwd: repoRoot, env: { ...process.env, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '4' }, timeout: 15_000, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    assert.fail(`${(e as { stdout?: string }).stdout ?? ''}\n${(e as { stderr?: string }).stderr ?? ''}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
