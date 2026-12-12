import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A 'tree' change, as any write to .rf/ makes, rechecks every series' consent (logins.ts). It reads users.json once for them all,
// not once per series: a deployment with hundreds of series parsed it hundreds of times per change, holding the event loop for
// up to seconds as runs started.
test("a tree change reads users.json once, however many series recheck their consent", () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-tree-cost-'));
  try {
    const out = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import { mock } from 'node:test';
      const system = await import('./src/system.ts');
      const reads = new Map();
      mock.module('./src/system.ts', { namedExports: { ...system, readJson: (name, fallback) => { reads.set(name, (reads.get(name) ?? 0) + 1); return system.readJson(name, fallback); } } });
      const { initSystem, saveTree, writeJson, changes } = await import('./src/system.ts');
      const { openStore, seriesDir } = await import('./src/store.ts');
      const { mkdirSync } = await import('node:fs');
      await import('./src/logins.ts');
      const { ownSeries } = await import('./test/owner-fixture.ts');
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test', series = {};
      initSystem(root);
      openStore(root);
      for (let i = 0; i < 50; i++) series['s' + i] = { name: 'Series ' + i, workspace: 'w' };
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series });
      writeJson('users.json', { [alice]: { role: 'user' } });
      for (const sid of Object.keys(series)) { mkdirSync(seriesDir(sid), { recursive: true }); ownSeries(sid, alice); }
      reads.clear();
      changes.emit('change', 'tree');
      console.log(JSON.stringify({ users: reads.get('users.json') ?? 0 }));
    `], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
    const { users } = JSON.parse(out.trim().split('\n').at(-1)!);
    assert.ok(users <= 2, `users.json was read ${users} times for one tree change over 50 series`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// confirm() runs as each run starts, upserting the person's groups from Microsoft's ID token. When nothing changes, nothing is
// written: a write emits a 'tree' change, which every open page and the consent recheck answer.
test('upserting a person with nothing new writes nothing and emits no tree change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-upsert-noop-'));
  try {
    const { initSystem, writeJson, changes, rfDir } = await import('../src/system.ts');
    const { upsertUser, users } = await import('../src/auth.ts');
    initSystem(root);
    writeJson('users.json', { 'alice@demo.test': { role: 'user', created: '2026-11-01T00:00:00.000Z', epoch: 1, groups: ['g1'] } });
    let trees = 0;
    const count = (id: string) => { if (id === 'tree') trees++; };
    changes.on('change', count);
    try {
      const file = join(rfDir(), 'users.json'), before = readFileSync(file, 'utf8'), mtime = statSync(file).mtimeMs;
      upsertUser('alice@demo.test', { groups: ['g1'] });
      assert.equal(trees, 0, 'an upsert that changes nothing emits no tree change');
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(statSync(file).mtimeMs, mtime);
      upsertUser('alice@demo.test', { groups: ['g1', 'g2'] });
      assert.equal(trees, 1, 'an upsert that changes something still writes');
      assert.deepEqual(users()['alice@demo.test'].groups, ['g1', 'g2']);
      upsertUser('bob@demo.test', {});
      assert.equal(trees, 2, 'a new person is written');
      assert.equal(users()['bob@demo.test'].role, 'user');
      upsertUser('bob@demo.test', { disabled: true });
      assert.ok(trees > 2, 'disabling is a change (it records the revocation too)');
      assert.equal(users()['bob@demo.test'].disabled, true);
    } finally { changes.off('change', count); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// pending() and the instance view take each entry's standing over a whole log, thousands of entries long. What standing() reads,
// tree.json above all, is read once for the pass, not once per entry.
test("a pass over a log's standings reads tree.json once, however long the log", () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-standing-cost-'));
  try {
    const out = execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import { mock } from 'node:test';
      const system = await import('./src/system.ts');
      const reads = new Map();
      mock.module('./src/system.ts', { namedExports: { ...system, readJson: (name, fallback) => { reads.set(name, (reads.get(name) ?? 0) + 1); return system.readJson(name, fallback); } } });
      const { initSystem, saveTree, writeJson } = await import('./src/system.ts');
      const { createInstance, openStore, seriesDir } = await import('./src/store.ts');
      const { startMessageStore } = await import('./src/message-store.ts');
      const { pending, standingOf } = await import('./src/waker.ts');
      const { ownSeries } = await import('./test/owner-fixture.ts');
      const { mkdirSync } = await import('node:fs');
      const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Series', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      mkdirSync(seriesDir('s'), { recursive: true });
      startMessageStore(seriesDir('s'));
      ownSeries('s', alice);
      const inst = createInstance('s', 'May', alice);
      for (let i = 0; i < 40; i++) inst.append(alice, 'comment', { text: 'note ' + i });
      reads.clear();
      const due = pending(inst, 0);
      const forPending = reads.get('tree.json') ?? 0;
      reads.clear();
      const st = standingOf(inst), words = inst.log.map(e => st(e)?.word).filter(Boolean);
      console.log(JSON.stringify({ forPending, forView: reads.get('tree.json') ?? 0, due: due.length, words: words.length }));
    `], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
    const r = JSON.parse(out.trim().split('\n').at(-1)!);
    assert.ok(r.words >= 40, `the comments stand: ${JSON.stringify(r)}`);
    assert.ok(r.forPending <= 2, `pending() read tree.json ${r.forPending} times over a 40-comment log`);
    assert.ok(r.forView <= 2, `a standings pass read tree.json ${r.forView} times over a 40-comment log`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('a capability listing parses the grants once per write and immediately shows a change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-caps-cost-'));
  try {
    const { initSystem, writeJson, parseCount } = await import('../src/system.ts');
    const { capabilityListing } = await import('../src/auth.ts');
    initSystem(root);
    const admin = { email: 'alice@demo.test', name: 'Alice', role: 'admin' as const, groups: [] };
    writeJson('capabilities.json', { publish: [admin.email], vpn: ['someone@demo.test'] });
    const before = parseCount();
    for (let i = 0; i < 100; i++) {
      const caps = capabilityListing(admin);
      assert.deepEqual(caps.publish, [admin.email]);
      assert.ok(!Object.hasOwn(caps, 'vpn'));
    }
    assert.equal(parseCount() - before, 1);
    writeJson('capabilities.json', { create: [admin.email] });
    const next = capabilityListing(admin);
    assert.deepEqual(next.publish, []);
    assert.deepEqual(next.create, [admin.email]);
    assert.equal(parseCount() - before, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
