import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answered, answers, binds, conversation, decidable, messageAuthority, notices, openNotes, seriesNotesTail, waitsOn } from '../src/messages.ts';
import type { Entry } from '../src/store.ts';

const at = '2026-10-01T00:00:00Z';
const owner = 'owner@example.test', named = 'named@example.test', other = 'other@example.test';
const current = { by: owner, epoch: 8, workspace: 'workspace' };
const stamp = { authorityOwner: owner, authorityEpoch: current.epoch };
const entry = (seq: number, by: string, op: string, fields: object = {}): Entry => ({ seq, at, by, op, ...fields });
const person = (seq: number, by: string, fields: object = {}) => entry(seq, by, 'comment', { thread: 'c2', ...stamp, ...fields });
const instance = (log: Entry[]) => ({ id: 'period', label: 'October', log, copied: 0, hole: false, doc: { status: 'open' as const } });
const authority = (seq: number, epoch: number) => entry(seq, 'server', 'authority', { owner, epoch, workspace: current.workspace });

for (const explicit of [true, false]) test(`only the named reply consumes a named question (${explicit ? 'parent' : 'legacy thread'})`, () => {
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'question', to: named, ...stamp });
  const link = explicit ? { parent: ask.seq } : {};
  const wrong = person(3, other, { ...link, ...(explicit && { informs: true }) });
  const inst = instance([authority(1, 8), ask, wrong]);
  const waiting = () => waitsOn(inst, owner, 0, 0, current).map(({ who, e }) => [who, e.seq]);
  assert.equal(answered(inst.log, ask), false);
  assert.equal(answers(inst, wrong, current), undefined);
  assert.equal(binds(inst, wrong, owner, current), 'note');
  assert.deepEqual(waiting(), [[named, ask.seq]]);
  const correct = person(4, named, { ...link, quiet: true });
  inst.log.push(correct);
  assert.equal(answered(inst.log, ask), true);
  assert.equal(answers(inst, correct, current), ask);
  assert.equal(binds(inst, correct, owner, current), 'answer');
  assert.deepEqual(waiting(), [[owner, correct.seq]], 'the quiet named answer remains unread for the owner');
});

test('an unstamped, unaddressed question waits for the owner recorded at reply time', () => {
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'question' });
  const wrong = person(3, other, { parent: ask.seq });
  const correct = person(4, owner, { parent: ask.seq });
  const inst = instance([authority(1, 8), ask, wrong, correct]);
  assert.equal(answered(inst.log, ask, wrong.seq), false);
  assert.equal(answers(inst, wrong), undefined);
  assert.equal(answered(inst.log, ask), true);
  assert.equal(answers(inst, correct), ask);
  assert.equal(binds(inst, correct, owner, current), 'runner');
  inst.log.push(entry(5, 'server', 'authority', { owner: other, epoch: 9, workspace: 'destination' }));
  assert.equal(answered(inst.log, ask), true, 'a later transfer does not erase a valid earlier answer');
});

for (const source of ['run', 'boundary', 'run conflicting with stamp', 'run without a later boundary']) test(`stale migrated proposal cannot bind or wait: ${source}`, () => {
  const run = entry(1, 'server', 'run', { run: 1, runner: owner,
    authority: { version: 1, owner, epoch: 7, workspace: current.workspace, logins: [] } });
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'proposal', to: named,
    ...(source !== 'boundary' && { run: 1 }), ...(source === 'run conflicting with stamp' && stamp) });
  const inst = instance([source === 'boundary' ? authority(1, 7) : run, ask]);
  if (source !== 'run without a later boundary') inst.log.push(authority(3, 8));
  const decision = entry(inst.log.length + 1, named, 'signoff', { thread: 'c2', on: ask.seq, ...stamp });
  const proof = messageAuthority(inst.log, ask);
  assert.equal(proof.stale, source !== 'run without a later boundary');
  if (!proof.stale) assert.equal(proof.epoch, 7);
  assert.deepEqual(waitsOn(inst, owner, 0, 0, current), []);
  assert.equal(answers(inst, decision, current), undefined);
  assert.equal(binds(inst, decision, owner, current), 'note');
  assert.equal(binds(inst, { ...decision, by: owner }, owner, current), 'note');
});

for (const askKind of ['proposal', true] as const) test(`legacy ${askKind === true ? 'undifferentiated ask' : 'proposal'} without authority cannot authorize work across a transfer`, () => {
  const run = entry(1, 'server', 'run', { run: 1, runner: other });
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: askKind, to: named, run: 1 });
  const decision = entry(4, named, 'signoff', { thread: 'c2', on: ask.seq, ...stamp });
  const inst = instance([run, ask, authority(3, 8)]);
  assert.deepEqual(waitsOn(inst, owner, 0, 0, current), [], 'history is not an active approval');
  inst.log.push(decision);
  assert.equal(answers(inst, decision, current), undefined);
  assert.equal(binds(inst, decision, owner, current), 'note');
});

test('advanced series authority retires unstamped approvals even without an instance boundary', () => {
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'proposal', to: named });
  const decision = entry(3, named, 'signoff', { thread: 'c2', on: 2, ...stamp });
  const inst = instance([entry(1, owner, 'create'), ask]);
  assert.deepEqual(waitsOn(inst, owner, 0, 0, current), []);
  inst.log.push(decision);
  assert.equal(binds(inst, decision, owner, current), 'note');
});

test('a legacy named question with no series authority proof does not grant collaborator execution authority after transfer', () => {
  const run = entry(1, 'server', 'run', { run: 1, runner: other });
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'question', to: named, run: 1 });
  const reply = person(4, named, { parent: ask.seq });
  const inst = instance([run, ask, authority(3, 8), reply]);
  assert.deepEqual(messageAuthority(inst.log, ask), { explicit: false, stale: false });
  assert.equal(answered(inst.log, ask), true);
  assert.equal(answers(inst, reply, current), undefined);
  assert.equal(binds(inst, reply, owner, current), 'note');
});

test('a collaborator reply carrying files does not bind as an executable named answer', () => {
  const ask = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'question', to: named, ...stamp });
  const withFile = person(3, named, { parent: ask.seq, files: ['upload/attachments/a.txt'] });
  const inst = instance([authority(1, 8), ask, withFile]);
  assert.equal(answers(inst, withFile, current), undefined);
  assert.equal(binds(inst, withFile, owner, current), 'note');
});

test('ordinary proposals can still be decided by a colleague, without giving an unnamed colleague execution standing', () => {
  const ask = entry(2, 'agent', 'comment', { ask: 'proposal', thread: 'c2', ...stamp });
  const reply = person(3, other, { parent: ask.seq });
  const decision = entry(4, other, 'reject', { thread: 'c2', on: ask.seq, ...stamp });
  const inst = instance([authority(1, 8), ask, reply, decision]);
  assert.equal(answered(inst.log, ask, reply.seq), false);
  assert.equal(answered(inst.log, ask), true);
  assert.equal(binds(inst, decision, owner, current), 'note');
});

for (const how of ['taken', 'aside']) test(`historical ${how} note-verdict rows on series notes are ignored cleanly without settling or creating notices`, () => {
  const note = entry(1, named, 'note', { text: 'A request', request: true });
  const sibling = entry(2, named, 'note', { text: 'Sibling advice' });
  const verdict = entry(1, owner, 'note-verdict', { on: 1, how });
  const rows = [{ anchor: {}, entry: note }, { anchor: {}, entry: sibling }, { anchor: {}, entry: verdict }];
  const { notes, dismissed } = conversation(rows, [], 9);
  assert.deepEqual(notes.map(n => [n.id, n.settled]), [['n1', undefined], ['n2', undefined]]);
  assert.deepEqual(openNotes(notes), [], 'openNotes returns only legacy instance-anchored cN notes');
  assert.deepEqual(notices(notes, dismissed, named, owner, 'Series'), [], 'series notes emit no Waiting on you notices');
  assert.deepEqual(notices(notes, dismissed, owner, owner, 'Series'), []);
});

test('seriesNotesTail caps at count and char budgets while keeping oldest-to-newest order and always returning the newest note', async () => {
  const { seriesNotesTail } = await import('../src/messages.ts');
  const all = Array.from({ length: 25 }, (_, i) => ({
    ...entry(i + 1, named, 'note', { text: `note ${i + 1}` }),
    id: `n${i + 1}` as const,
  }));
  const byCount = seriesNotesTail(all, 20, 8000);
  assert.equal(byCount.total, 25);
  assert.equal(byCount.omitted, 5);
  assert.deepEqual(byCount.shown.map(n => n.seq), Array.from({ length: 20 }, (_, i) => i + 6));

  const big = Array.from({ length: 10 }, (_, i) => ({
    ...entry(i + 1, named, 'note', { text: 'x'.repeat(2500) }),
    id: `n${i + 1}` as const,
  }));
  const byChars = seriesNotesTail(big, 20, 8000);
  assert.equal(byChars.shown.length, 3);
  assert.equal(byChars.omitted, 7);
  assert.deepEqual(byChars.shown.map(n => n.seq), [8, 9, 10]);

  const hugeNewest = [...all.slice(0, 2), { ...entry(3, named, 'note', { text: 'y'.repeat(12000) }), id: 'n3' as const }];
  const keptNewest = seriesNotesTail(hugeNewest, 20, 8000);
  assert.deepEqual(keptNewest.shown.map(n => n.seq), [3]);
  assert.equal(keptNewest.omitted, 2);

  // Files path lengths count toward the char budget so attachment-heavy notes do not bypass the cap.
  const manyFiles = Array.from({ length: 5 }, (_, i) => ({
    ...entry(i + 1, named, 'note', { text: 'ok', files: Array.from({ length: 40 }, (_, j) => `files/file-${i}-${j}-${'a'.repeat(40)}.csv`) }),
    id: `n${i + 1}` as const,
  }));
  const byFiles = seriesNotesTail(manyFiles, 20, 8000);
  assert.ok(byFiles.shown.length < 5 && byFiles.shown.length >= 1, 'attachment-heavy notes are capped by char budget');
  assert.equal(byFiles.omitted, 5 - byFiles.shown.length);
});

test('one long note that is not the newest is shown clipped, never pushing the older notes out of the tail', async () => {
  const { seriesNotesTail } = await import('../src/messages.ts');
  const notes = [1, 2, 3, 4].map(seq => ({ ...entry(seq, named, 'note', { text: seq === 3 ? 'z'.repeat(10_000) : `note ${seq}` }), id: `n${seq}` as const }));
  const tail = seriesNotesTail(notes);
  assert.deepEqual(tail.shown.map(n => n.seq), [1, 2, 3, 4]);
  assert.equal(tail.omitted, 0);
});

test('pre-upgrade in-flight proposal carrying noteFor nN remains decidable only by the current-epoch owner', () => {
  const prop = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'proposal', noteFor: 'n1', noteEpoch: 8, authorityOwner: owner, authorityEpoch: 8, text: 'Adopt n1' });
  const inst = instance([authority(1, 8), prop]);
  assert.equal(decidable(inst, prop, owner, current, []), true);
  assert.equal(decidable(inst, prop, named, current, []), false);
  assert.equal(decidable(inst, prop, owner, { ...current, epoch: 9 }, []), false);
  assert.equal(decidable(inst, prop, owner, { by: owner, workspace: current.workspace }, []), false);
  for (const bad of ['n0', 'nope', 'n1x']) {
    const malformed = entry(2, 'agent', 'comment', { thread: 'c2', ask: 'proposal', noteFor: bad, noteEpoch: 8, authorityOwner: owner, authorityEpoch: 8, text: 'Bad' });
    assert.equal(decidable(instance([authority(1, 8), malformed]), malformed, owner, current, []), false, `reject malformed noteFor ${bad}`);
  }
});
