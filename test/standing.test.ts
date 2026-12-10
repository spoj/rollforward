import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstance, instances, openStore, type Entry, type Instance } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { initSystem, saveTree, tree, writeJson } from '../src/system.ts';
import { ownSeries } from './owner-fixture.ts';
import { idp } from './idp.ts';
import { committed } from '../src/git.ts';

delete process.env.OPENROUTER_API_KEY;
process.env.RF_MIN_FREE_GB = '0';
const entra = await idp();
Object.assign(process.env, entra.env('http://127.0.0.1:1'));
const { active, byToken, fire, message, retireSeries, setWake, standing, startWith, kick, view, wakes } = await import('../src/waker.ts');
const { authority } = await import('../src/logins.ts');
const { addNote, answered, answers, commentAt, notes, openNotes, post, waitsOn } = await import('../src/messages.ts');
const { keepSignIn } = await import('../src/entra.ts');
const tmp = mkdtempSync(join(tmpdir(), 'rf-standing-')), alice = 'alice@demo.test', bob = 'bob@demo.test', carol = 'carol@demo.test';
initSystem(tmp);
openStore(tmp);
const series: Record<string, { name: string; workspace: string }> = {};
let n = 0;
function seriesOf(autonomous: boolean, owner = alice): string {
  const id = `s${++n}`;
  series[id] = { name: `Series ${n}`, workspace: 'w' };
  saveTree({ workspaces: { ...tree().workspaces, w: { name: 'Acme', owners: [alice], members: [bob, carol] } }, series });
  ownSeries(id, owner, [], autonomous);
  return id;
}
writeJson('users.json', { [alice]: { role: 'user' }, [bob]: { role: 'user' }, [carol]: { role: 'user' } });
for (const p of [alice, bob, carol]) keepSignIn(p, entra.refresh(p));
after(async () => {
  await Promise.all(Object.keys(series).map(retireSeries));
  await Promise.all(Object.keys(series).flatMap(s => instances(s).map(i => committed(i.dir))));
  entra.close();
  rmSync(tmp, { recursive: true, force: true });
});

const make = (autonomous: boolean, owner = alice) => createInstance(seriesOf(autonomous, owner), `i${n}`, carol);
const runs = (i: Instance) => i.log.filter(e => e.op === 'run').length;
async function started(i: Instance) {
  kick(i);
  for (let k = 0; k < 40 && !runs(i); k++) await new Promise(r => setTimeout(r, 50));
  return runs(i) > 0;
}
const word = (i: Instance, e: Entry) => standing(i, e)!.word;

for (const autonomous of [false, true]) describe(`standing with autonomous consent ${autonomous}`, { concurrency: true }, () => {
  test('only owner comments, uploads, approvals and rejections are executable instructions', async () => {
    const i = make(autonomous), ask = i.append('agent', 'comment', { thread: 'c2', text: 'Send it?', ask: 'proposal' });
    for (const e of [i.append(alice, 'upload', { file: 'upload/a.csv', pane: 'in', onto: null, quiet: true }), i.append(alice, 'reject', { thread: 'c2', on: ask.seq, quiet: true }), i.append(alice, 'signoff', { thread: 'c2', on: ask.seq, commit: 'x', quiet: true })])
      assert.deepEqual(standing(i, e), { word: 'runner', starts: false });
    const go = i.append(alice, 'comment', { thread: 'c5', text: 'Go.' });
    assert.deepEqual(standing(i, go), { word: 'runner', starts: true });
    assert.ok(await started(i));
    assert.equal(i.log[0].by, carol, 'the creator is not the execution owner');
    assert.deepEqual(i.log.filter(e => e.op === 'run').map(e => [e.runner, e.initiator]), [[alice, alice]]);
  });

  test('owner immediate wakes need no autonomy; own-instance agent wakes do and sibling agent wakes wait on owner', async () => {
    const i = make(autonomous), lease = authority(i);
    const a = { inst: i, n: 1, runner: alice, authority: lease, token: i.id, workspace: 'w', view: view(i) } as import('../src/waker.ts').Active;
    active.set(i.seriesId, a); byToken.set(a.token, a);
    setWake(i.id, { at: new Date().toISOString(), from: 'Acme/Series/Period', inst: i.id, text: 'the file is due' });
    active.delete(i.seriesId); byToken.delete(a.token);
    fire();
    if (autonomous) assert.deepEqual(standing(i, i.log.findLast(e => e.op === 'wake')!), { word: 'runner', starts: true });
    else assert.ok(Object.values(wakes().requests).some(r => r.target === i.id));
    assert.equal(await started(i), autonomous);
    // Sibling-instance agent wake always becomes a pending owner request even when autonomous is true.
    const j = make(autonomous), sibling = createInstance(j.seriesId, 'sibling', bob), sLease = authority(sibling);
    const sa = { inst: sibling, n: 1, runner: alice, authority: sLease, token: sibling.id, workspace: 'w', view: view(sibling) } as import('../src/waker.ts').Active;
    active.set(j.seriesId, sa); byToken.set(sa.token, sa);
    setWake(j.id, { at: new Date().toISOString(), from: 'Acme/Series/sibling', inst: sibling.id, text: 'wake sibling' });
    active.delete(j.seriesId); byToken.delete(sa.token);
    fire();
    assert.ok(Object.values(wakes().requests).some(r => r.target === j.id));
    assert.equal(await started(j), false);
    const own = make(autonomous);
    setWake(own.id, { at: new Date().toISOString(), from: alice });
    fire();
    assert.ok(await started(own));
  });

  test('named replies, approvals and rejections start runs under the owner consent', async () => {
    const i = make(autonomous), stamp = { authorityOwner: alice, authorityEpoch: authority(i).epoch };
    const ask = i.append('agent', 'comment', { thread: 'c2', text: 'Which rate?', ask: 'question', to: bob, ...stamp });
    const proposal = i.append('agent', 'comment', { thread: 'c3', text: 'Send it?', ask: 'proposal', to: bob, ...stamp });
    assert.deepEqual(standing(i, i.append(bob, 'signoff', { thread: 'c3', on: proposal.seq, commit: 'x' })), { word: 'answer', starts: true });
    const rejected = i.append('agent', 'comment', { thread: 'c5', text: 'Use this?', ask: 'proposal', to: bob, ...stamp });
    assert.deepEqual(standing(i, i.append(bob, 'reject', { thread: 'c5', on: rejected.seq })), { word: 'answer', starts: true });
    const reply = i.append(bob, 'comment', { thread: 'c2', parent: ask.seq, text: 'The new one.' });
    assert.deepEqual(standing(i, reply), { word: 'answer', starts: true });
    assert.ok(await started(i));
    assert.deepEqual(i.log.filter(e => e.op === 'run').map(e => [e.runner, e.initiator]), [[alice, bob]]);
  });

  test('colleague comments, uploads, approvals and rejections are context only', async () => {
    const i = make(autonomous), ask = i.append('agent', 'comment', { thread: 'c2', text: 'Send it?', ask: 'proposal' });
    for (const e of [i.append(bob, 'upload', { file: 'upload/a.csv', pane: 'in', onto: null }), i.append(bob, 'signoff', { thread: 'c2', on: ask.seq, commit: 'x' }), i.append(bob, 'reject', { thread: 'c2', on: ask.seq })]) assert.deepEqual(standing(i, e), { word: 'note', starts: false });
    assert.deepEqual(standing(i, i.append(bob, 'comment', { text: 'Use the new rate.' })), { word: 'note', starts: false });
    assert.equal(await started(i), false);
  });

  test('another instance agent comment never initiates execution', async () => {
    const i = make(autonomous), other = createInstance(i.seriesId, 'other', bob);
    const said = i.append('agent', 'comment', { text: 'The pack went out.', run: 1, runner: alice, see: { inst: other.id, label: other.label }, note: true });
    assert.deepEqual(standing(i, said), { word: 'note', starts: false });
    assert.equal(await started(i), false);
  });

  test('a series note starts nothing and reaches the first message with its author', async () => {
    const i = make(autonomous);
    addNote(i.series(), bob, 'note', { text: 'From October the rate is 5%' });
    assert.match(message(i, 1, i.log, true, notes(i.series())), new RegExp(`Series notes: n1, from ${bob} <${bob}> at [^,]+, "From October the rate is 5%"`));
    assert.equal(await started(i), false);
  });

  test('a collaborator wake becomes a request, never an executable wake', async () => {
    const i = make(autonomous);
    setWake(i.id, { at: new Date().toISOString(), from: bob });
    fire();
    assert.ok(Object.values(wakes().requests).some(r => r.target === i.id && r.from === bob));
    assert.equal(i.log.some(e => e.op === 'wake'), false);
    assert.equal(await started(i), false);
  });

  test('owner Start preserves request provenance and creator without changing authority', async () => {
    const i = startWith(seriesOf(autonomous), 'asked', alice, [{ from: bob, text: 'please start' }, { from: alice }]);
    const [theirs, mine] = i.log.filter(e => e.op === 'wake');
    assert.deepEqual([word(i, theirs), word(i, mine)], ['note', 'runner']);
    assert.equal(theirs.from, bob);
    assert.ok(await started(i));
  });

  test('a transfer makes read context history, unread context notes, and old schedules requests until new owner consents', async () => {
    const i = make(autonomous, bob), read = i.append(bob, 'comment', { text: 'Use HSBC.', quiet: true });
    i.append('server', 'run', { run: 1, runner: bob, initiator: bob, authority: authority(i) });
    i.append('server', 'done', { run: 1, seen: read.seq, cost: 0 });
    const before = i.append(bob, 'comment', { text: 'Cut off at the 25th.', quiet: true });
    const colleague = i.append(carol, 'comment', { text: 'The rate moved.', quiet: true });
    const asked = i.append('agent', 'comment', { thread: 'c7', text: 'Which statement?', ask: 'question', to: carol, authorityOwner: bob, authorityEpoch: authority(i).epoch });
    setWake(i.id, { at: new Date().toISOString(), from: bob });
    saveSeriesSettings(i.series(), { version: 1, owner: alice, epoch: authority(i).epoch + 1, since: new Date().toISOString() });
    i.append('server', 'authority', { owner: alice, epoch: seriesSettings(i.series()).epoch, workspace: 'w', actor: bob });
    fire();
    assert.ok(Object.values(wakes().requests).some(r => r.target === i.id && r.from === bob), 'without new-owner consent, schedule becomes a request');
    ownSeries(i.seriesId, alice, [], autonomous);
    i.append('server', 'authority', { owner: alice, epoch: authority(i).epoch, workspace: 'w', actor: bob });
    assert.equal(standing(i, { ...read, quiet: undefined }), undefined);
    for (const e of [before, colleague]) assert.deepEqual(standing(i, { ...e, quiet: undefined }), { word: 'note', starts: false });
    assert.deepEqual(standing(i, i.append(carol, 'comment', { thread: 'c7', parent: asked.seq, text: 'HSBC.' })), { word: 'note', starts: false }, 'pre-transfer question cannot start a run under the new owner');
    const reasked = i.append('agent', 'comment', { thread: 'c10', text: 'Which statement now?', ask: 'question', to: carol, authorityOwner: alice, authorityEpoch: authority(i).epoch });
    assert.deepEqual(standing(i, i.append(carol, 'comment', { thread: 'c10', parent: reasked.seq, text: 'HSBC.' })), { word: 'answer', starts: true });
    assert.match(message(i, 2, i.log, true), /"text":"Cut off at the 25th\.".*"note":true/);
    kick(i);
    for (let k = 0; k < 40 && runs(i) < 2; k++) await new Promise(r => setTimeout(r, 50));
    assert.equal(runs(i), 2);
    assert.equal(i.log.filter(e => e.op === 'run').at(-1)!.runner, alice);
  });
});

for (const status of ['closed', 'abandoned'] as const) for (const hadRun of [false, true]) test(`${status} ${hadRun ? 'post-run' : 'zero-run'} acts are settled history across authority changes`, () => {
  const i = make(true);
  if (hadRun) {
    const read = i.append(alice, 'comment', { text: 'Read before closing.' });
    i.append('server', 'run', { run: 1, runner: alice, initiator: alice, authority: authority(i) });
    i.append('server', 'done', { run: 1, seen: read.seq, cost: 0.25 });
  }
  const acts = [alice, carol].flatMap(by => ['comment', 'upload', 'signoff', 'reject'].map(op => i.append(by, op, { text: 'After the last run.' })));
  acts.push(i.append('server', 'wake', { from: alice, initiator: alice, authority: authority(i) }));
  const note = i.append(carol, 'comment', { text: 'An explicit old note.', note: true });
  i.doc.status = status;
  const bytes = JSON.stringify(i.log), settled = acts.map(() => undefined);
  assert.deepEqual(acts.map(e => standing(i, e)), settled);
  assert.deepEqual(standing(i, note), { word: 'note', starts: false });
  for (const owner of [alice, bob, alice]) {
    ownSeries(i.seriesId, owner, [], false);
    assert.deepEqual(acts.map(e => standing(i, e)), settled);
    assert.deepEqual(standing(i, note), { word: 'note', starts: false });
    assert.equal(JSON.stringify(i.log), bytes);
  }
  series[i.seriesId].workspace = 'destination';
  saveTree({ ...tree(), workspaces: { ...tree().workspaces, destination: { name: 'Destination', owners: [alice], members: [bob, carol] } }, series });
  ownSeries(i.seriesId, bob);
  assert.deepEqual(acts.map(e => standing(i, e)), settled);
  assert.deepEqual(standing(i, note), { word: 'note', starts: false });
  assert.equal(JSON.stringify(i.log), bytes);
});

test('A→B→A resumes an owner-side schedule once A re-consents (D1)', () => {
  const i = make(true);
  setWake(i.id, { at: new Date(Date.now() + 3600e3).toISOString(), from: alice });
  ownSeries(i.seriesId, carol, [], true);
  ownSeries(i.seriesId, alice, [], true);
  assert.doesNotMatch(message(i, 1, [], true), /from alice@demo\.test, a request/);
});

test('withdrawn, answered, plain and pre-copy asks do not grant answer standing', () => {
  const i = make(false);
  const withdrawn = i.append('agent', 'comment', { thread: 'c2', text: 'Which rate?', ask: 'question', to: bob });
  i.append('agent', 'withdraw', { thread: 'c2', on: withdrawn.seq, text: 'Found it.' });
  const afterWithdraw = i.append(bob, 'comment', { thread: 'c2', parent: withdrawn.seq, text: 'Use 9%.' });
  assert.deepEqual(standing(i, afterWithdraw), { word: 'note', starts: false });
  assert.match(message(i, 2, [afterWithdraw]), /"note":true/);
  const asked = i.append('agent', 'comment', { thread: 'c3', text: 'Which bank?', ask: 'question', to: bob, authorityOwner: alice, authorityEpoch: authority(i).epoch });
  const first = i.append(bob, 'comment', { thread: 'c3', parent: asked.seq, text: 'HSBC.' });
  const second = i.append(bob, 'comment', { thread: 'c3', parent: asked.seq, text: 'Actually Citi.' });
  assert.deepEqual(standing(i, first), { word: 'answer', starts: true });
  assert.deepEqual(standing(i, second), { word: 'note', starts: false });
  const plain = i.append('agent', 'comment', { thread: 'c4', text: 'FYI.', to: bob, authorityOwner: alice, authorityEpoch: authority(i).epoch });
  assert.deepEqual(standing(i, i.append(bob, 'comment', { thread: 'c4', parent: plain.seq, text: 'Noted.' })), { word: 'note', starts: false });
  const copy = make(false);
  const oldAsk = copy.append('agent', 'comment', { thread: 'c2', text: 'Confirm?', ask: 'question', to: bob, authorityOwner: alice, authorityEpoch: authority(copy).epoch });
  copy.append(alice, 'close', { accepted: [`c${oldAsk.seq}`], commit: '0'.repeat(40) });
  copy.append(alice, 'duplicate', { from: 'old', logins: [] });
  assert.deepEqual(standing(copy, copy.append(bob, 'comment', { thread: 'c2', parent: oldAsk.seq, text: 'Change it.' })), { word: 'note', starts: false });
});

test('c845 to c846 and c857 to c861 and c870 preserve reply links and wait cutoffs after a legacy named answer', () => {
  const i = make(false);
  const waits = () => waitsOn(i, alice, 1, 0).map(({ who, e }) => [who, e.seq]);
  const legacy = i.append('agent', 'comment', { thread: 't1', ask: true, to: bob, text: 'Which sample?' });
  assert.deepEqual(waits(), [[bob, legacy.seq]]);
  const oldReply = i.append(bob, 'comment', { thread: 't1', text: 'The first.' });
  assert.deepEqual(standing(i, oldReply), { word: 'note', starts: false }, 'unstamped legacy ask:true does not grant collaborator execution authority');
  i.append('server', 'done', { run: 1, seen: oldReply.seq });

  const next = (seq: number) => { while (i.log.length + 1 < seq) i.append('server', 'screen', { rev: 1 }); };
  const run = { inst: i, n: 2, runner: alice };
  next(845);
  const c845 = post({ op: 'comment', inst: i, by: bob, text: '  Is the sample ready? ', files: [], quiet: true });
  const c846 = post({ op: 'comment', inst: i, by: 'agent', under: commentAt(i.log, 'c845'), text: 'Yes.', files: [], quiet: false, run });
  assert.deepEqual([c845.thread, c845.item, c845.ref, c845.text, c845.quiet], ['c845', null, null, 'Is the sample ready?', true]);
  assert.deepEqual([c846.seq, c846.thread, c846.parent, c846.item, c846.ref, c846.run], [846, 'c845', 845, undefined, undefined, 2]);
  assert.equal(answered(i.log, c845), true);
  assert.deepEqual(waits(), [[alice, 845]], "an agent reply does not acknowledge the owner's unread note");

  next(857);
  const c857 = post({ op: 'comment', inst: i, by: 'agent', text: 'Which label?', files: [], quiet: false, run, ask: 'question', to: alice });
  assert.deepEqual([c857.thread, c857.ask, c857.to], ['c857', 'question', alice]);
  assert.deepEqual(waits(), [[alice, 845], [alice, 857]]);
  assert.deepEqual(waitsOn(i, alice, 1, 845).map(({ e }) => e.seq), [857], 'reading the note in a run does not answer the ask');
  next(861);
  const c861 = post({ op: 'comment', inst: i, by: alice, under: commentAt(i.log, 'c857'), text: 'Amber.', files: [], quiet: false });
  next(870);
  const c870 = post({ op: 'comment', inst: i, by: alice, under: commentAt(i.log, 'c857'), text: 'Use the short label.', files: [], quiet: true });
  assert.deepEqual([c861, c870].map(e => [e.seq, e.thread, e.parent]), [[861, 'c857', 857], [870, 'c857', 857]]);
  assert.equal(answered(i.log, c857, 860), false);
  assert.equal(answered(i.log, c857, 861), true);
  assert.equal(answers(i, c861), c857);
  assert.equal(answers(i, c870), undefined);
  assert.deepEqual(standing(i, c861), { word: 'runner', starts: true });
  assert.deepEqual(standing(i, c870), { word: 'runner', starts: false });
  assert.deepEqual(waits(), []);
});

test('series notes stay a neutral chronological log in run prompts even when historical settlement rows exist on disk', async () => {
  const { seriesNotesTail } = await import('../src/messages.ts');
  const i = make(false), book = i.series();
  const n1 = addNote(book, bob, 'note', { text: 'First sample.' }), n2 = addNote(book, bob, 'note', { text: 'Second sample.' });
  addNote(book, alice, 'aside', { on: n1.seq, text: 'Historical aside.' });
  addNote(book, alice, 'taken', { on: n2.seq, text: 'Historical taken.' });
  post({ op: 'comment', inst: i, by: alice, text: 'Review the notes.', files: [], quiet: true });
  const run = { inst: i, n: 2, runner: alice, thread: 'c2' };
  const n5 = post({ op: 'note', book, by: bob, text: '  A new sample. ', files: ['files/sample.txt'] });
  const n6 = post({ op: 'note', book, by: 'agent', text: 'Use the amber label.', files: [], run });
  const tail = seriesNotesTail(notes(book));
  assert.deepEqual(tail.shown.map(n => n.seq), [1, 2, 5, 6]);
  assert.equal(tail.omitted, 0);
  const prompt = message(i, 2, [], true, tail.shown);
  assert.equal(prompt.split(' Series notes: ')[1],
    `n1, from ${bob} <${bob}> at ${n1.at}, "First sample."; `
    + `n2, from ${bob} <${bob}> at ${n2.at}, "Second sample."; `
    + `n5, from ${bob} <${bob}> at ${n5.at}, "A new sample.", ../.notes/files/sample.txt; `
    + `n6, from the agent of Acme/${tree().series[i.seriesId].name}/${i.label}, run 2, for ${alice} <${alice}> at ${n6.at}, "Use the amber label.". New log entries:\n`);
  assert.deepEqual(n6.see, { inst: i.id, label: i.label, thread: 'c2' });
  assert.deepEqual(notes(book).map(n => [n.seq, n.settled]), [[1, undefined], [2, undefined], [5, undefined], [6, undefined]]);
});

test('SI-1: current-epoch owner dismiss has no standing, while unread pre-transfer dismiss gets note:true across transfer', () => {
  const i = make(false);
  const ask = i.append('agent', 'comment', { thread: 'c2', text: 'Send now?', ask: 'proposal', run: 1, authorityOwner: alice, authorityEpoch: authority(i).epoch });
  const dis = i.append(alice, 'dismiss', { thread: 'c2', on: ask.seq, quiet: true, text: 'Hold off until Q2' });
  // Under current owner (alice), dismiss has no standing (starts nothing, no UI pending spinner).
  assert.equal(standing(i, dis), undefined);
  assert.doesNotMatch(message(i, 1, [dis]), /"note":true/);

  // Transfer series to bob (writes authority boundary & bumps epoch) while dis is still unread.
  ownSeries(i.seriesId, bob, [], false);
  i.append('server', 'authority', { owner: bob, epoch: authority(i).epoch, workspace: 'w' });
  assert.deepEqual(standing(i, dis), { word: 'note', starts: false }, 'unread pre-transfer dismiss downgrades to note');
  assert.match(message(i, 2, [dis]), /"op":"dismiss"[^}]*"note":true/, 'new owner prompt marks pre-transfer dismiss note:true');
});
