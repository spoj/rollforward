import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthorityFormat } from '../src/authority-format.ts';
import { eventsMetaFile, messagesFile } from '../src/message-store.ts';
import { createInstance, emptyTrash, instance, openStore, seriesDir, wipeAsync } from '../src/store.ts';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { ownSeries } from './owner-fixture.ts';

const alice = 'alice@demo.test';
const until = async (done: () => boolean) => { for (let i = 0; !done(); i++) { assert.ok(i < 500, 'timed out'); await new Promise(ok => setTimeout(ok, 10)); } };

function setupRoot(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'rf-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  checkAuthorityFormat(root);
  initSystem(root);
  openStore(root);
  writeJson('users.json', { [alice]: { name: 'Alice', role: 'user' } });
  saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s: { name: 'Monthly', workspace: 'w' } } });
  ownSeries('s', alice);
  return root;
}

// A folder a run left with what it made unwritable and unreadable, under names that aren't UTF-8.
function plant(dir: string) {
  mkdirSync(join(dir, 'deep', 'er'), { recursive: true });
  writeFileSync(join(dir, 'deep', 'er', 'f'), 'x');
  writeFileSync(Buffer.concat([Buffer.from(join(dir, 'deep') + '/'), Buffer.from([0xff])]), 'y');
  chmodSync(join(dir, 'deep', 'er'), 0o000);
  chmodSync(join(dir, 'deep'), 0o500);
}

test('wipeAsync frees its path at once and a worker removes what was there; emptyTrash goes on with what a restart left', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-trash-')), trash = join(tmp, 'trash');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  plant(join(tmp, 'a'));
  chmodSync(join(tmp, 'a'), 0o500);
  wipeAsync(Buffer.from(join(tmp, 'a')), trash);
  assert.equal(existsSync(join(tmp, 'a')), false, 'the path is free as the call returns');
  wipeAsync(Buffer.from(join(tmp, 'missing')), trash);
  await until(() => readdirSync(trash).length === 0);
  mkdirSync(join(trash, 'left'));
  plant(join(trash, 'left'));
  emptyTrash(trash);
  await until(() => readdirSync(trash).length === 0);
});

test("deleting an instance frees its folder at once, and what it held goes from the data root's trash", async t => {
  const root = setupRoot(t);
  const inst = createInstance('s', 'Gone', alice);
  plant(join(inst.dir, 'working'));
  inst.markDeleted(alice, {});
  inst.clear();
  assert.deepEqual(readdirSync(inst.dir).sort(), ['instance.json', 'log.jsonl', 'screen.json']);
  await until(() => readdirSync(join(root, '.trash')).length === 0);
});

test('a normal start removes an empty event folder a crash left, so --verify-only passes after it', t => {
  const root = setupRoot(t);
  const empty = join(seriesDir('s'), 'events', 'abcdef012345');
  mkdirSync(empty, { recursive: true });
  assert.throws(() => openStore(root, undefined, true), /empty event directory/);
  openStore(root);
  assert.equal(existsSync(empty), false);
  openStore(root, undefined, true);
});

test("finishing an interrupted rename rewrites the instance's instance.json with its new label", t => {
  const root = setupRoot(t);
  const before = createInstance('s', 'Draft', alice), after = createInstance('s', 'Other', alice);
  writeFileSync(eventsMetaFile(seriesDir('s'), before.id), JSON.stringify({ label: 'Final', was: 'Draft' }));
  // Renamed on disk, but the server stopped before it cleared `was`.
  writeFileSync(eventsMetaFile(seriesDir('s'), after.id), JSON.stringify({ label: 'Next', was: 'Other' }));
  rmSync(join(seriesDir('s'), 'content', 'Next'), { recursive: true, force: true });
  renameSync(after.dir, join(seriesDir('s'), 'content', 'Next'));
  openStore(root);
  for (const [id, label] of [[before.id, 'Final'], [after.id, 'Next']]) {
    assert.equal(instance(id).label, label);
    assert.deepEqual(JSON.parse(readFileSync(join(instance(id).dir, 'instance.json'), 'utf8')), { id, label, series: 's' });
  }
  openStore(root, undefined, true);
});

test("--verify-only refuses a deleted instance's messages that a normal start would purge", t => {
  const root = setupRoot(t);
  const inst = createInstance('s', 'Gone', alice);
  inst.append(alice, 'comment', { thread: 'c2', text: 'Before deletion' });
  inst.markDeleted(alice, {});
  inst.clear();
  const book = messagesFile(seriesDir('s'));
  assert.equal(readFileSync(book, 'utf8'), '');
  openStore(root, undefined, true);
  appendFileSync(book, `${JSON.stringify({ id: 1, anchor: { instance: inst.id }, kind: 'comment', entry: { seq: 2, at: new Date().toISOString(), by: alice, op: 'comment', thread: 'c2', text: 'Left behind' } })}\n`);
  assert.throws(() => openStore(root, undefined, true), /messages of deleted instance .* not purged/);
  openStore(root);
  assert.doesNotMatch(readFileSync(book, 'utf8'), /Left behind/);
  openStore(root, undefined, true);
});
