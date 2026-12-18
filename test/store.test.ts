import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInstance, instance, keep, openFile, openStore, safeName } from '../src/store.ts';
import { commit, forget } from '../src/git.ts';
import { addNote, notes } from '../src/messages.ts';
import { messagesFile } from '../src/message-store.ts';
import { act, initSystem, saveTree } from '../src/system.ts';
import { ownSeries } from './owner-fixture.ts';

const alex = { email: 'alex', name: 'Alex' };

test('deleting during a close never restores the instance or writes a close over its tombstone', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'deleted', 'alex'), gate = Promise.withResolvers<void>();
  const last = commit(inst.id, alex, 'Last run', gate.promise), closing = inst.close(alex, { deferCompaction: true });
  const forgotten = forget(inst.id);
  inst.markDeleted(alex.email, { cost: 0, runs: [] });
  const refused = assert.rejects(closing, /deleted/);
  gate.resolve();
  await Promise.all([last, forgotten, refused]);
  assert.equal(inst.doc.status, 'deleted');
  assert.deepEqual(inst.log.map(e => e.op), ['delete']);
  rmSync(tmp, { recursive: true, force: true });
});

test('Close checks item files after the preceding run finishes stopping', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-close-files-'));
  openStore(root);
  const inst = createInstance('monthly', 'closing', 'alex'), gate = Promise.withResolvers<void>();
  const file = join(inst.dir, 'working', 'pack.csv');
  writeFileSync(file, 'approved output');
  inst.put(JSON.stringify({ ...inst.doc, items: [{ id: 'pack', name: 'Pack', kind: 'output', file: 'working/pack.csv' }] }), 1);
  const last = commit(inst.id, alex, 'Last run', gate.promise), closing = inst.close(alex, { deferCompaction: true });
  const refused = assert.rejects(closing, { status: 409, message: 'pack: no file working/pack.csv' });
  rmSync(file);
  gate.resolve();
  try {
    await Promise.all([last, refused]);
    assert.equal(inst.doc.status, 'open');
    assert.equal(inst.log.some(e => e.op === 'close'), false);
    assert.equal(instance(inst.id).doc.status, 'open');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a name is a folder's and a line's: slashes, control characters and line breaks become _, and AGENTS.md, where the view binds instructions, is refused, as is a folder's name over 200 bytes", () => {
  assert.equal(safeName('Bank/rec\\Q1\nlines\u2028\u2029\x85\x7f'), 'Bank_rec_Q1_lines____');
  assert.throws(() => safeName('AGENTS.md'), /AGENTS\.md is the name of the agents' instructions/);
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  assert.throws(() => createInstance('s', '供应商对账单'.repeat(15), 'alex'), /a name is 200 bytes at most/, "a label is a folder's in a run's view, which holds 255 bytes");
  rmSync(tmp, { recursive: true, force: true });
});

test('openFile opens only what is under its base: a path that climbs with .., or is not normal, names nothing, though the file it would reach is there', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), base = join(tmp, 'a', 'b');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(tmp, 'secret'), 'x');
  writeFileSync(join(base, 'mine'), 'y');
  for (const rel of ['../../secret', 'mine/../../../secret', './mine', 'c//../mine', 'a'.repeat(260)]) assert.equal(openFile(base, rel), undefined, rel);
  assert.equal(typeof openFile(base, 'mine'), 'number');
  rmSync(tmp, { recursive: true, force: true });
});

test('an upload named attachments takes the next free name, leaving the folder for comment attachments', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('weekly', 'w1', 'alex'), incoming = join(tmp, 'incoming');
  writeFileSync(incoming, 'first');
  const up = inst.upload('alex', 'attachments', incoming, 'hash', 'in', null, true);
  assert.equal(up.file, 'upload/attachments_2');
  assert.equal(inst.doc.items[0].file, up.file);
  assert.equal(readFileSync(join(inst.dir, up.file as string), 'utf8'), 'first');
  assert.equal(statSync(join(inst.dir, up.file as string)).mode & 0o222, 0);
  writeFileSync(incoming, 'comment');
  assert.equal(inst.keep('note.txt', incoming, 'upload/attachments'), 'upload/attachments/note.txt');
  writeFileSync(incoming, 'second');
  assert.equal(inst.upload('alex', 'attachments', incoming, 'hash', 'out', null, true).file, 'upload/attachments_3');
  assert.equal(readFileSync(join(inst.dir, 'upload/attachments/note.txt'), 'utf8'), 'comment');
  rmSync(tmp, { recursive: true, force: true });
});

test('a screen starts empty; a put takes steps and from, which must name items and not go round in a circle', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), series = 'weekly';
  openStore(tmp);
  const inst = createInstance(series, 'w1', 'alex');
  assert.deepEqual(inst.doc.items, []);
  writeFileSync(join(inst.dir, 'working', 'eligible.csv'), 'a\n');
  const put = (items: object[]) => inst.put(JSON.stringify({ rev: inst.doc.rev, status: 'open', items }), 1);
  const ar = { id: 'ar', name: 'AR aging', kind: 'input', file: null };
  put([ar, { id: 'el', name: 'Eligible AR', kind: 'step', file: 'working/eligible.csv', from: ['ar'] }, { id: 'bb', name: 'Borrowing base', kind: 'output', file: null, from: ['el'] }]);
  assert.deepEqual(inst.log.filter(e => e.op === 'item').map(e => e.from), [undefined, ['ar'], ['el']]);
  assert.throws(() => put([ar, { id: 'bb', name: 'BB', kind: 'output', file: null, from: ['nope'] }]), /bb: from names no item "nope"/);
  assert.throws(() => put([{ ...ar, from: ['bb'] }, { id: 'bb', name: 'BB', kind: 'output', file: null, from: ['ar'] }]), /circle among ar, bb/);
  rmSync(tmp, { recursive: true, force: true });
});

test("an output's destination is free text, logged as it changes", async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), series = 'monthly';
  openStore(tmp);
  const inst = createInstance(series, 'm1', 'alex');
  const put = (items: object[]) => inst.put(JSON.stringify({ rev: inst.doc.rev, status: 'open', items }), 1);
  assert.throws(() => put([{ id: 'pack', name: 'Pack', kind: 'output', file: null, destination: 3 }]), /pack: destination must be a string/);
  put([{ id: 'pack', name: 'Pack', kind: 'output', file: null, destination: 'Mail to ap@demo.test' }]);
  assert.equal(inst.log.findLast(e => e.op === 'item')!.destination, 'Mail to ap@demo.test');
  rmSync(tmp, { recursive: true, force: true });
});

test("an ask from before questions and proposals waits on people until someone replies under it, the agent too, or approves or rejects it, as one from before replies named their parent did until any later word in its thread; closing accepts the ones still waiting", async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), sam = 'sam@example.com';
  openStore(tmp);
  const inst = createInstance('weekly', 'w1', 'alex');
  const ask = (thread: string, more: object = {}) => inst.append('agent', 'comment', { thread, text: 'Which?', ask: true, ...more });
  ask('c2', { item: null, ref: null });
  ask('c3', { item: null, ref: null });
  inst.append(sam, 'comment', { thread: 'c3', parent: 3, text: 'Why?' });
  const deeper = ask('c3', { parent: 4 });
  inst.append(sam, 'comment', { thread: 'c3', parent: 3, text: 'Also this.' });
  ask('c7', { item: null, ref: null });
  inst.append(sam, 'signoff', { thread: 'c7', on: 7, commit: 'x' });
  ask('c9', { item: null, ref: null });
  inst.append('agent', 'comment', { thread: 'c9', parent: 9, text: 'Found it.' });
  inst.append('agent', 'comment', { thread: 'c11', item: null, ref: null, text: 'One-off, or from now on?', ask: true });
  inst.append(sam, 'comment', { thread: 'c11', text: 'From now on.' });
  inst.append('agent', 'comment', { thread: 'c13', item: null, ref: null, text: 'Which file?', ask: true });
  inst.append(sam, 'resolve', { thread: 'c13' });
  ask('c15', { item: null, ref: null });
  inst.append(sam, 'reject', { thread: 'c15', on: 15 });
  assert.deepEqual(inst.asking().map(e => e.seq), [2, deeper.seq], "a reply elsewhere in its thread answers no ask, a reply under it, an approval or a rejection of it, the agent's own word under it and, from before, any later word do");
  await inst.close(alex);
  assert.deepEqual(inst.log.at(-1)!.accepted, ['c2', `c${deeper.seq}`]);
  rmSync(tmp, { recursive: true, force: true });
});
test("a question waits until its recipient replies, a proposal until someone decides it, and either until the agent withdraws it", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), sam = 'sam@example.com';
  openStore(tmp);
  const inst = createInstance('weekly', 'w1', 'alex');
  const ask = (kind: string) => inst.append('agent', 'comment', { thread: `c${inst.log.length + 1}`, item: null, ref: null, text: 'Which?', ask: kind, to: sam });
  const q1 = ask('question'), q2 = ask('question'), q3 = ask('question'), p1 = ask('proposal'), p2 = ask('proposal'), p3 = ask('proposal'), p4 = ask('proposal');
  inst.append('agent', 'comment', { thread: q1.thread, parent: q1.seq, text: 'Never mind.' });
  inst.append('other@example.com', 'comment', { thread: q1.thread, parent: q1.seq, text: 'An opinion, not the answer.' });
  inst.append(sam, 'comment', { thread: q2.thread, parent: q2.seq, text: 'This one.' });
  inst.append('agent', 'withdraw', { thread: q3.thread, on: q3.seq, text: 'Found it.' });
  inst.append(sam, 'comment', { thread: p1.thread, parent: p1.seq, text: 'Go ahead.' });
  inst.append(sam, 'signoff', { thread: p2.thread, on: p2.seq, commit: 'x' });
  inst.append(sam, 'reject', { thread: p3.thread, on: p3.seq, text: 'Not yet.' });
  inst.append('agent', 'withdraw', { thread: p4.thread, on: p4.seq, text: 'Sent by hand.', see: p1.seq });
  assert.deepEqual(inst.asking().map(e => e.seq), [q1.seq, p1.seq], "the agent's own word under a question, and a reply under a proposal, however worded, answer neither");
  rmSync(tmp, { recursive: true, force: true });
});
test("a copy an earlier version made starts its own history at its latest duplicate entry, as it comes and as the log is read again; a deletion's hole has none", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'copy', 'alex', []);
  const ask = inst.append('agent', 'comment', { thread: 'c2', text: 'Which?', ask: 'question' });
  assert.equal(inst.copied, 0);
  assert.deepEqual(inst.asking().map(e => e.seq), [ask.seq]);
  const first = inst.append('alex', 'duplicate', { from: 'earlier', logins: [] });
  assert.equal(inst.copied, first.seq, 'a duplicate entry counts as it comes');
  const last = inst.append('alex', 'duplicate', { from: 'earlier still', logins: [] });
  inst.append('alex', 'comment', { thread: 'c5', text: 'Go.' });
  assert.equal(inst.copied, last.seq, 'the latest counts');
  assert.deepEqual(inst.asking(), [], 'what came before it waits on no one');
  openStore(tmp);
  assert.equal(instance(inst.id).copied, last.seq, 'as the log is read again');
  instance(inst.id).markDeleted('alex', { cost: 0, runs: [] });
  assert.equal(instance(inst.id).copied, 0, 'its log is its delete entry alone');
  openStore(tmp);
  assert.equal(instance(inst.id).copied, 0, 'as a restart reads it');
  rmSync(tmp, { recursive: true, force: true });
});
test("a file the screen shows stays the agent's to change, and closing takes it as it is", async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('weekly', 'w1', 'alex'), page = join(inst.dir, 'working', 'a1.md');
  writeFileSync(page, 'a1 is right\n');
  inst.put(JSON.stringify({ rev: inst.doc.rev, status: 'open', items: [{ id: 'a1', name: 'A1', kind: 'step', file: 'working/a1.md' }] }), 1);
  assert.deepEqual(inst.log.filter(e => e.op === 'point').map(e => [e.item, e.file, e.was]), [['a1', 'working/a1.md', null]]);
  writeFileSync(page, 'changed\n');
  rmSync(page);
  await assert.rejects(inst.close(alex), { status: 409, message: 'a1: no file working/a1.md' });
  assert.equal(inst.doc.status, 'open');
  writeFileSync(page, 'changed\n');
  await inst.close(alex);
  assert.equal(inst.doc.status, 'closed');
  rmSync(tmp, { recursive: true, force: true });
});

test('a close whose commit succeeds but packing fails leaves the instance open, with no close entry, and can be retried', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'pack-fails', 'alex');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: inst.dir });
  const lock = join(inst.dir, '.git', 'gc.pid');
  writeFileSync(lock, `${process.pid} ${hostname()}`);
  await assert.rejects(inst.close(alex), /gc is already running/);
  assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: inst.dir, encoding: 'utf8' }).trim(), 'Close pack-fails');
  assert.deepEqual([inst.doc.status, JSON.parse(readFileSync(join(inst.dir, 'screen.json'), 'utf8')).status, inst.log.at(-1)!.op], ['open', 'open', 'create']);
  rmSync(lock);
  await inst.close(alex);
  assert.deepEqual([inst.doc.status, JSON.parse(readFileSync(join(inst.dir, 'screen.json'), 'utf8')).status, inst.log.at(-1)!.op], ['closed', 'closed', 'close']);
  rmSync(tmp, { recursive: true, force: true });
});

test("closing commits the folder in the runner's name, files and folders a run made unreadable made readable again; a commit that fails leaves it open", async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'm1', 'alex'), locked = join(inst.dir, 'working', 'locked.csv'), shut = join(inst.dir, 'working', 'shut');
  writeFileSync(locked, 'x\n');
  mkdirSync(shut);
  writeFileSync(join(shut, 'in.csv'), 'y\n');
  chmodSync(locked, 0);
  chmodSync(shut, 0o200);
  writeFileSync(join(inst.dir, '.git'), 'not a repository\n');
  await assert.rejects(inst.close(alex, { deferCompaction: true }), /self-contained instance Git object store/);
  assert.deepEqual([inst.doc.status, JSON.parse(readFileSync(join(inst.dir, 'screen.json'), 'utf8')).status, inst.log.at(-1)!.op], ['open', 'open', 'create']);
  rmSync(join(inst.dir, '.git'));
  await inst.close(alex);
  assert.deepEqual([statSync(locked).mode & 0o777, statSync(shut).mode & 0o777], [0o400, 0o700]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: inst.dir, encoding: 'utf8' }).trim();
  assert.equal(inst.log.at(-1)!.commit, git('rev-parse', 'HEAD'));
  assert.equal(git('log', '-1', '--format=%an <%ae>%n%B'), 'Alex <alex>\nClose m1');
  assert.deepEqual([git('show', 'HEAD:working/locked.csv'), git('show', 'HEAD:working/shut/in.csv')], ['x', 'y']);
  assert.match(git('count-objects', '-v'), /^count: 0\n[^]*^packs: 1$/m, 'closed, its history is one pack');
  rmSync(tmp, { recursive: true, force: true });
});

// A file size limit stands in for a full disk: writes past it fail part-way, as with ENOSPC.
const cutShort = (script: string) => execFileSync('bash', ['-c', `trap '' XFSZ; ulimit -f 64; exec "${process.execPath}" --input-type=module -e "$0"`, script], { encoding: 'utf8' });

test('a partial append rolls back, and a torn canonical line is dropped on restart without using the projection', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'torn', 'alex'), id = inst.id, log = join(inst.dir, 'log.jsonl');
  const [kept, code] = cutShort(`
    import { instance, openStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.ts')).href)};
    openStore(${JSON.stringify(tmp)});
    const inst = instance(${JSON.stringify(id)});
    try { for (;;) inst.append('agent', 'comment', { text: 'x'.repeat(3000) }); } catch (e) { console.log(inst.log.length, e.code); }`).trim().split(' ');
  assert.equal(code, 'EFBIG');
  openStore(tmp);
  assert.equal(instance(id).log.length, Number(kept), 'what memory holds is what the log holds');
  assert.ok(readFileSync(log, 'utf8').endsWith('\n'));
  const raw = messagesFile(join(tmp, 'series', 'monthly'));
  appendFileSync(raw, '{"id":99,"anchor":');
  writeFileSync(log, 'damaged projection\n');
  const said = t.mock.method(console, 'error', () => {});
  openStore(tmp);
  assert.equal(instance(id).log.length, Number(kept));
  assert.match(said.mock.calls[0].arguments[0], /messages\.jsonl: dropped a torn last line/);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, Number(kept));
  assert.equal(instance(id).append('alex', 'comment', { text: 'After.' }).seq, Number(kept) + 1);
  openStore(tmp);
  assert.equal(instance(id).log.at(-1)!.text, 'After.');
  rmSync(tmp, { recursive: true, force: true });
});

test("a series' canonical notes and the system's log drop a torn last line and go on by seq", t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-')), book = join(tmp, 'series', 's1'), system = join(tmp, '.rf', 'log.jsonl');
  initSystem(tmp);
  t.mock.method(console, 'error', () => {});
  addNote(book, 'alex', 'note', { text: 'First.' });
  appendFileSync(messagesFile(book), '{"id":2,"anch');
  openStore(tmp);
  assert.deepEqual(notes(book).map(n => n.seq), [1]);
  assert.equal(addNote(book, 'alex', 'note', { text: 'Second.' }).seq, 2);
  assert.deepEqual(notes(book).map(n => n.text), ['First.', 'Second.']);
  writeFileSync(system, `${JSON.stringify({ seq: 1, by: 'alex', op: 'x', text: 'é'.repeat(65_536) })}\n{"seq":2,"by`);
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try { act('alex', { op: 'y' }); } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(reads.mock.calls.every(c => c.arguments[0] !== system), 'counting audit entries does not load the whole log');
  assert.deepEqual(readFileSync(system, 'utf8').trim().split('\n').map(l => JSON.parse(l).seq), [1, 2]);
  rmSync(tmp, { recursive: true, force: true });
});

test('a read-only temporary file a write cut short left stops no later save', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'left', 'alex');
  writeFileSync(join(inst.dir, 'screen.json.tmp'), '{"rev"', { mode: 0o444 });
  inst.save();
  assert.equal(JSON.parse(readFileSync(join(inst.dir, 'screen.json'), 'utf8')).rev, inst.doc.rev);
  rmSync(tmp, { recursive: true, force: true });
});

test("a file whose name passes the 255 bytes a name holds, as an Outlook mail saved under a long subject, is kept under its stem cut short", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const inst = createInstance('monthly', 'long', 'alex'), incoming = join(tmp, 'incoming'), name = `${'发票'.repeat(45)}.xlsx`;
  for (const n of [1, 2]) {
    writeFileSync(incoming, `copy ${n}`);
    const { file } = inst.upload('alex', name, incoming, 'hash', 'in', null, true), base = (file as string).slice('upload/'.length);
    assert.ok(Buffer.byteLength(base) <= 255 && name.startsWith(base.slice(0, 80)) && base.endsWith(n === 1 ? '.xlsx' : '_2.xlsx'), base);
    assert.equal(readFileSync(join(inst.dir, file as string), 'utf8'), `copy ${n}`);
  }
  assert.equal(inst.doc.items[0].name, name.slice(0, -5), 'the item keeps the whole name');
  for (const odd of [`2026.11 ${'供应商月末应收账款及银行余额调节核对明细表'.repeat(5)}`, `年.${'中'.repeat(84)}`]) {
    for (const n of [1, 2]) {
      writeFileSync(incoming, `odd ${n}`);
      const saved = keep(tmp, 'files', odd, incoming), base = saved.slice('files/'.length);
      assert.ok(Buffer.byteLength(base) <= 255 && !base.startsWith('.'), saved);
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

test('a createInstance cut short leaves no instance behind, and openStore removes unpublished create metadata while keeping a deleted hole', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  openStore(tmp);
  const out = execFileSync('bash', ['-c', `trap '' XFSZ; ulimit -f 1; exec "${process.execPath}" --input-type=module -e "$0"`, `
    import { createInstance, labels, openStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.ts')).href)};
    import { readdirSync } from 'node:fs';
    import { join } from 'node:path';
    openStore(${JSON.stringify(tmp)});
    let code = '';
    try { createInstance('monthly', 'cut', 'alex'.repeat(300)); } catch (e) { code = e.code; }
    const content = readdirSync(join(${JSON.stringify(tmp)}, 'series', 'monthly', 'content')).filter(n => !n.startsWith('.'));
    console.log(JSON.stringify({ code, dirs: content, indexed: labels('monthly') }));
  `], { encoding: 'utf8' }).trim();
  assert.deepEqual(JSON.parse(out), { code: 'EFBIG', dirs: [], indexed: [] });

  const hole = createInstance('monthly', 'hole', 'alex');
  hole.markDeleted('alex', { cost: 0, runs: [] });
  const stray = join(tmp, 'series', 'monthly', 'content', 'stray');
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, 'log.jsonl'), '{"seq":1,"by":"al');
  assert.throws(() => openStore(tmp), /unindexed entry in content directory/, 'stray content folder without events/meta is refused');
  assert.equal(readFileSync(join(stray, 'log.jsonl'), 'utf8'), '{"seq":1,"by":"al');
  rmSync(stray, { recursive: true });
  openStore(tmp);
  assert.equal(instance(hole.id).hole, true);
  assert.equal(instance(hole.id).dir, join(tmp, 'series', 'monthly', 'deleted', hole.id));
  rmSync(tmp, { recursive: true, force: true });
});

test('deleting a one-off task clears repeat data durably, including at recovery, without touching a continuing series', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-repeat-delete-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);
  openStore(root);
  const task = 'Task', cut = 'Interrupted task', monthly = 'Monthly';
  saveTree({ workspaces: { w: { name: 'Work', owners: ['alex@example.test'], members: [] } }, series: {
    task: { name: task, workspace: 'w', single: true }, cut: { name: cut, workspace: 'w', single: true }, monthly: { name: monthly, workspace: 'w' },
  } });
  for (const sid of ['task', 'cut', 'monthly']) ownSeries(sid, 'alex@example.test', []);
  const single = createInstance('task', task, 'alex@example.test'), interrupted = createInstance('cut', cut, 'alex@example.test');
  const period = createInstance('monthly', 'March', 'alex@example.test');
  createInstance('monthly', 'April', 'alex@example.test');
  function seed(dir: string) {
    const files = ['repeats.json', 'repeats.json.tmp', 'repeat-history/old.json', 'repeat-history/old.json.tmp', 'repeat-attempts/claim'].map(name => join(dir, name));
    for (const folder of ['repeat-history', 'repeat-attempts']) mkdirSync(join(dir, folder));
    for (const file of files) writeFileSync(file, 'synthetic repeat record');
    return files;
  }
  const liveFiles = seed(single.series()), cutFiles = seed(interrupted.series()), seriesFiles = seed(period.series());
  for (const inst of [single, interrupted, period]) inst.markDeleted('alex@example.test', { cost: 0, runs: [] });
  const fsync = fs.fsyncSync;
  let repeatRemovalSynced = false;
  const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    fsync(fd);
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === single.series() && liveFiles.every(file => !existsSync(file))) repeatRemovalSynced = true;
  });
  syncBuiltinESMExports();
  try { single.clear(); }
  finally { sync.mock.restore(); syncBuiltinESMExports(); }
  period.clear();
  assert.ok(liveFiles.every(file => !existsSync(file)), 'completed task deletion removes all repeat paths');
  assert.ok(repeatRemovalSynced, 'task deletion syncs the series directory after removing its repeat data');
  assert.throws(() => openStore(root, undefined, true), /repeats\.json: deleted task repeat data not cleared/);
  assert.ok(cutFiles.every(file => existsSync(file)), 'read-only verification does not perform cleanup');
  openStore(root);
  assert.ok(instance(interrupted.id).hole);
  assert.ok(cutFiles.every(file => !existsSync(file)), 'recovery finishes task deletion after a durable tombstone');
  for (const file of seriesFiles) assert.equal(readFileSync(file, 'utf8'), 'synthetic repeat record');
  assert.doesNotThrow(() => openStore(root, undefined, true));
  openStore(root);
});

test('screen put distinguishes a missing rev from a stale rev without leaking the current rev', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-rev-'));
  openStore(tmp);
  try {
    const inst = createInstance('weekly', 'w1', 'alex');
    for (const body of [{ items: [] }, { rev: null, items: [] }]) {
      assert.throws(() => inst.put(JSON.stringify(body), 1), { status: 400, message: 'missing rev: take it from rf show and merge' });
    }
    assert.throws(() => inst.put(JSON.stringify({ rev: 99, items: [] }), 1), { status: 409, message: 'stale rev 99: each put and upload moves the screen on: run rf show and merge' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('close and abandon persist their terminal audit event before screen.json, repair on startup, prune own pending wakes on recover, and never fan out or auto-supersede', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-terminal-'));
  const { saveTree, writeJson } = await import('../src/system.ts');
  const { ownSeries } = await import('./owner-fixture.ts');
  const { recover, setWake, wakesOf, stop: stopWaker } = await import('../src/waker.ts');
  const owner = 'alex@demo.test', who = { name: 'Alex', email: owner };
  try {
    initSystem(tmp);
    openStore(tmp);
    saveTree({ workspaces: { w: { name: 'W', owners: [owner], members: [] } }, series: { monthly: { name: 'Monthly', workspace: 'w' } } });
    writeJson('users.json', { [owner]: { name: 'Alex', role: 'user' } });
    ownSeries('monthly', owner, [], true);

    // 1) Close fails if append fails: never leaves terminal screen.json or partial state, and retries cleanly.
    const failClose = createInstance('monthly', '2026-01', owner);
    const origAppend = failClose.append.bind(failClose);
    failClose.append = ((by: string, op: string, fields?: Record<string, unknown>) => {
      if (op === 'close') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return origAppend(by, op, fields);
    }) as typeof failClose.append;
    await assert.rejects(failClose.close(who, { deferCompaction: true }), /ENOSPC/);
    assert.equal(failClose.doc.status, 'open');
    assert.equal(JSON.parse(readFileSync(join(failClose.dir, 'screen.json'), 'utf8')).status, 'open');
    assert.equal(failClose.log.some(e => e.op === 'close'), false);
    failClose.append = origAppend;
    await failClose.close(who, { deferCompaction: true });
    assert.equal(failClose.doc.status, 'closed');
    assert.equal(JSON.parse(readFileSync(join(failClose.dir, 'screen.json'), 'utf8')).status, 'closed');

    // 2) Simulated crash between durable close append and screen.json save:
    // openStore() repairs screen.json, and recover() prunes pending wakes on closed instances
    // even across a second restart after screen.json is already terminal.
    const cutClose = createInstance('monthly', '20261124', owner);
    const later = createInstance('monthly', '20261125', owner);
    setWake(cutClose.id, { at: new Date(Date.now() + 3600_000).toISOString(), from: owner, text: 'pending close' });
    setWake(later.id, { at: new Date(Date.now() + 3600_000).toISOString(), from: owner, text: 'keep open wake' });

    cutClose.save = () => {
      assert.equal(JSON.parse(readFileSync(join(cutClose.dir, 'screen.json'), 'utf8')).status, 'open');
      assert.equal(cutClose.log.at(-1)!.op, 'close');
      throw new Error('simulated crash before screen save');
    };
    await assert.rejects(cutClose.close(who, { quiet: true, deferCompaction: true }), /simulated crash before screen save/);
    assert.equal(JSON.parse(readFileSync(join(cutClose.dir, 'screen.json'), 'utf8')).status, 'open');

    // First restart repairs screen.json; second restart runs with screen.json already terminal.
    openStore(tmp);
    assert.equal(instance(cutClose.id).doc.status, 'closed');
    const close = instance(cutClose.id).log.find(e => e.op === 'close')!;
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cutClose.dir, encoding: 'utf8' }).trim(), close.commit);
    assert.equal(JSON.parse(readFileSync(join(cutClose.dir, 'screen.json'), 'utf8')).status, 'closed');
    openStore(tmp);

    recover();
    assert.deepEqual(wakesOf(cutClose.id), [], 'recover() prunes pending wakes targeting closed instance');
    assert.equal(wakesOf(later.id).length, 1, 'recover() preserves pending wakes targeting open instances');
    assert.equal(instance(later.id).log.filter(e => e.op === 'wake').length, 0, 'closing 20261124 never wakes open 20261125');

    // 4) Closing an -r2 revision does NOT mutate the base closed period.
    const base = createInstance('monthly', '202611', owner);
    await base.close(who);
    const baseLogBefore = base.log.length;
    const r2 = createInstance('monthly', '202611-r2', owner);
    await r2.close(who);
    assert.equal(base.log.length, baseLogBefore, 'closing 202611-r2 does not append correction to 202611');
    assert.equal(r2.log.some(e => e.op === 'corrected'), false, 'closing 202611-r2 does not append corrected');

    // 5) Failed/in-flight close must NOT let fire() consume a due one-off wake while inst.closing is true.
    const { fire } = await import('../src/waker.ts');
    const raceInst = createInstance('monthly', '202612', owner);
    const itemFile = join(raceInst.dir, 'working', 'pack.csv');
    writeFileSync(itemFile, 'data');
    raceInst.put(JSON.stringify({ ...raceInst.doc, items: [{ id: 'pack', name: 'Pack', kind: 'output', file: 'working/pack.csv' }] }), 1);
    const gate = Promise.withResolvers<void>();
    const hold = commit(raceInst.id, who, 'Hold commit', gate.promise);
    const wakeAt = new Date(Date.now() - 1000).toISOString();
    setWake(raceInst.id, { at: wakeAt, from: owner, text: 'must survive failed close' });
    const closingPromise = raceInst.close(who);
    assert.equal(raceInst.closing, true, 'instance is mid-close');
    assert.equal(raceInst.doc.status, 'open', 'in-memory status stays open while packing');
    fire();
    assert.equal(wakesOf(raceInst.id).length, 1, 'fire() defers and does NOT consume due wake while inst.closing is true');
    rmSync(itemFile);
    gate.resolve();
    await hold;
    await assert.rejects(closingPromise, { status: 409, message: 'pack: no file working/pack.csv' });
    assert.equal(raceInst.doc.status, 'open');
    assert.equal(raceInst.closing, false);
    assert.equal(wakesOf(raceInst.id).length, 1, 'one-off wake remains pending after failed close');
    fire();
    assert.equal(wakesOf(raceInst.id).length, 0, 'one-off wake fires once instance returns to open');
    assert.equal(raceInst.log.filter(e => e.op === 'wake' && e.text === 'must survive failed close').length, 1);
  } finally {
    stopWaker();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Instance.append rejects unsafe integers and non-finite numbers before writing canonical events so startup never bricks', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-safe-num-'));
  try {
    openStore(tmp);
    const inst = createInstance('monthly', 'safe', 'alex');
    for (const bad of [1e25, Number.MAX_SAFE_INTEGER + 10, Infinity, -Infinity, NaN]) {
      assert.throws(() => inst.append('agent', 'call', { run: 1, bad }), /unrepresentable number/);
    }
    assert.equal(inst.log.length, 1, 'rejected entries never enter memory or disk');
    openStore(tmp);
    assert.equal(instance(inst.id).log.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Instance.append honors { sync: true } by fsyncing the canonical events log', async () => {
  const fsMod = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const tmp = mkdtempSync(join(tmpdir(), 'rf-sync-append-'));
  const origFsync = fsMod.fsyncSync;
  let fsyncCalls = 0;
  try {
    openStore(tmp);
    const inst = createInstance('monthly', 'sync-send', 'alex');
    fsMod.fsyncSync = ((fd: number) => {
      fsyncCalls++;
      return origFsync(fd);
    }) as typeof fsMod.fsyncSync;
    syncBuiltinESMExports();

    inst.append('agent', 'send', { run: 1, name: 'graph', method: 'POST', path: '/v1.0/me/messages' });
    assert.equal(fsyncCalls, 0, 'ordinary send append does not fsync');

    inst.append('agent', 'send', { run: 1, name: 'graph', method: 'POST', path: '/v1.0/me/sendMail', approvalRef: 'c2', decisionId: 'd1' }, { sync: true });
    assert.equal(fsyncCalls, 1, 'approval-bearing send with { sync: true } must fsync');
  } finally {
    fsMod.fsyncSync = origFsync;
    syncBuiltinESMExports();
    rmSync(tmp, { recursive: true, force: true });
  }
});

