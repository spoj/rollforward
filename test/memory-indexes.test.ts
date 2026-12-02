import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The server's in-memory indexes (docs/system.md, Storage): each series' instances by label, kept as instances are made and
// renamed, so what lists a series reads its own instances, not every instance on the server; and what reads them sees what's there.
const tmp = mkdtempSync(join(tmpdir(), 'rf-indexes-'));
process.env.RF_SCRATCH = join(tmp, 'scratch');
const { initSystem, saveTree, tree, writeJson } = await import('../src/system.ts');
const { createInstance, instances, instancesBySeries, labels, openStore, renameInstance, seriesDir, seriesIndexStats, verifyIndexes } = await import('../src/store.ts');
const { startMessageStore } = await import('../src/message-store.ts');
const { readView, viewStats, replaceFile, rfDir } = await import('../src/system.ts');
const { usersView, asPerson, can, upsertUser } = await import('../src/auth.ts');
const { writeFileSync } = await import('node:fs');
const alice = 'alice@demo.test';

initSystem(tmp);
openStore(tmp);
saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: {} });
writeJson('users.json', { [alice]: { role: 'user' } });
function newSeries(sid: string) {
  saveTree({ ...tree(), series: { ...tree().series, [sid]: { name: sid, workspace: 'w' } } });
  mkdirSync(seriesDir(sid), { recursive: true });
  startMessageStore(seriesDir(sid));
}

test("a series' instances come by label, numbers in order, as they're made and renamed", async () => {
  newSeries('a');
  newSeries('b');
  for (const label of ['10', '2', '1']) createInstance('a', label, alice);
  const b1 = createInstance('b', 'May', alice);
  assert.deepEqual(labels('a').map(l => l.label), ['1', '2', '10']);
  assert.deepEqual(labels('b').map(l => l.label), ['May']);
  assert.deepEqual(instances('a').map(i => i.label), ['1', '2', '10']);
  createInstance('a', '3', alice);
  assert.deepEqual(labels('a').map(l => l.label), ['1', '2', '3', '10'], 'a new instance is listed at once, in order');
  await renameInstance(b1, 'June');
  assert.deepEqual(labels('b').map(l => l.label), ['June'], 'a rename is listed at once');
  assert.deepEqual(instancesBySeries()('a').map(i => i.label), ['1', '2', '3', '10']);
  assert.deepEqual(labels('none'), []);
  assert.deepEqual(verifyIndexes(), [], 'the index agrees with a fresh scan');
});

test("reading a series' instances doesn't scan every instance, however often", () => {
  newSeries('many');
  for (let i = 0; i < 30; i++) createInstance('many', `p${i}`, alice);
  const before = seriesIndexStats().scanned;
  for (let k = 0; k < 50; k++) { labels('many'); instances('a'); instancesBySeries()('b'); }
  assert.equal(seriesIndexStats().scanned - before, 0, 'no instance was scanned to answer them');
});

test("what a caller does with a series' listing doesn't change the index", () => {
  const got = labels('a');
  got.pop();
  assert.throws(() => { (got[0] as { label: string }).label = 'x'; });
  assert.deepEqual(labels('a').map(l => l.label), ['1', '2', '3', '10']);
});

// ---- Read-only views of .rf/ files (system.ts readView): parsed once per write, frozen, and new as soon as the file changes,
// whether through writeJson or not.

test('a view parses its file once per write, is frozen, and changes with the file however it was written', () => {
  writeJson('views-probe.json', { a: 1 });
  const first = readView('views-probe.json', {}) as { a: number };
  assert.equal(first.a, 1);
  assert.equal(readView('views-probe.json', {}), first, 'the same object until the file changes');
  assert.throws(() => { (first as { a: number }).a = 2; }, TypeError, 'frozen: no reader changes it for the next');
  writeJson('views-probe.json', { a: 2 });
  assert.equal((readView('views-probe.json', {}) as { a: number }).a, 2, 'a writeJson is seen at once');
  replaceFile(join(rfDir(), 'views-probe.json'), JSON.stringify({ a: 3 }));
  assert.equal((readView('views-probe.json', {}) as { a: number }).a, 3, 'a write past writeJson is seen too');
  writeFileSync(join(rfDir(), 'views-probe.json'), JSON.stringify({ a: 44 }));
  assert.equal((readView('views-probe.json', {}) as { a: number }).a, 44, 'and one in place');
  const s = viewStats().find(v => v.name === 'views-probe.json')!;
  assert.ok(s.hits >= 1 && s.misses === 4, JSON.stringify(s));
});

test('who a person is and what they may do read users.json and capabilities.json once, not per call, and see a change at once', () => {
  writeJson('capabilities.json', { publish: [alice] });
  asPerson(alice); can(asPerson(alice)!, 'publish');
  const before = viewStats().filter(v => ['users.json', 'capabilities.json'].includes(v.name)).reduce((n, v) => n + v.misses, 0);
  for (let i = 0; i < 500; i++) { const me = asPerson(alice)!; can(me, 'publish'); can(me, 'create'); }
  const after = viewStats().filter(v => ['users.json', 'capabilities.json'].includes(v.name)).reduce((n, v) => n + v.misses, 0);
  assert.equal(after - before, 0, 'no further parse for 500 people checks');
  upsertUser(alice, { groups: ['g9'] });
  assert.deepEqual(asPerson(alice)!.groups, ['g9'], 'a write is seen at once');
  const me = asPerson(alice)!;
  me.groups.push('mine');
  assert.deepEqual(asPerson(alice)!.groups, ['g9'], "a caller's change to its person stays its own");
  assert.equal(Object.isFrozen(usersView()), true);
});

test("seeing an instance tells that person's own pages, not everyone's", async () => {
  const { see, changes } = await import('../src/system.ts');
  const heard: string[] = [];
  const onChange = (id: string) => heard.push(`change ${id}`), onSeen = (email: string, id: string) => heard.push(`seen ${email} ${id}`);
  changes.on('change', onChange);
  changes.on('seen', onSeen);
  try {
    see(alice, 'i-seen', 7);
    see(alice, 'i-seen', 7);
  } finally { changes.off('change', onChange); changes.off('seen', onSeen); }
  assert.deepEqual(heard, [`seen ${alice} i-seen`], 'one seen event for the person, no change for everyone, and none again for the same seq');
});

test('key() caches session.key and seal.key via fileView and reloads when changed on disk', async () => {
  const { key } = await import('../src/system.ts');
  const k1 = key('session.key'), k2 = key('session.key');
  assert.deepEqual(k1, k2);
  const seal1 = key('seal.key');
  const before = viewStats().filter(v => v.name === 'session.key' || v.name === 'seal.key');
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(key('session.key'), k1);
    assert.deepEqual(key('seal.key'), seal1);
  }
  const after = viewStats().filter(v => v.name === 'session.key' || v.name === 'seal.key');
  assert.equal(after.reduce((n, v) => n + v.misses, 0), before.reduce((n, v) => n + v.misses, 0));
  assert.ok(after.reduce((n, v) => n + v.hits, 0) >= before.reduce((n, v) => n + v.hits, 0) + 100);
  const rotated = Buffer.alloc(32, 0xab);
  writeFileSync(join(rfDir(), 'session.key'), rotated);
  assert.deepEqual(key('session.key'), rotated);
});

test.after(() => rmSync(tmp, { recursive: true, force: true }));
