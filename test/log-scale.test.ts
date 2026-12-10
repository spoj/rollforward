import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthorityFormat } from '../src/authority-format.ts';
import { createInstance, openStore, type Entry } from '../src/store.ts';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { seriesSettings } from '../src/series.ts';
import { ownSeries } from './owner-fixture.ts';

const { standingOf, pending } = await import('../src/waker.ts');
const { waitsOn, decidable, askWaitsOn, commentAt, logIndex } = await import('../src/messages.ts');
const { lender } = await import('../src/logins.ts');
const tmp = mkdtempSync(join(tmpdir(), 'rf-log-scale-')), alice = 'alice@demo.test', bob = 'bob@demo.test';
after(() => rmSync(tmp, { recursive: true, force: true }));
checkAuthorityFormat(tmp);
initSystem(tmp);
openStore(tmp);
writeJson('users.json', { [alice]: { role: 'user' }, [bob]: { role: 'user' } });
saveTree({ workspaces: { w: { name: 'Acme', owners: [alice], members: [bob] } }, series: { s: { name: 'Close', workspace: 'w' } } });
ownSeries('s', alice);

// A log as long as the longest seen, 8,000 entries, with 200 questions and proposals, each answered or decided, among runs, a
// person's comments, unstamped legacy ones, uploads and authority boundaries.
const inst = createInstance('s', 'Big', alice), log = inst.log, epoch = seriesSettings(inst.series()).epoch;
const at = '2026-10-01T00:00:00.000Z', stamp = { authorityOwner: alice, authorityEpoch: epoch };
const push = (e: Omit<Entry, 'seq' | 'at'>) => log.push({ seq: log.length + 1, at, ...e } as Entry);
let run = 0;
while (log.length < 7_990) {
  const i = log.length;
  if (i % 40 === 1) {
    run++;
    push({ by: 'server', op: 'run', run, runner: alice, initiator: alice, authority: { version: 1, owner: alice, epoch, workspace: 'w', logins: [], autonomous: false } });
  } else if (i % 40 === 2 && run <= 200) {
    const proposal = run % 2 === 0;
    push({ by: 'agent', op: 'comment', thread: `c${i + 1}`, text: `ask ${run}`, ask: proposal ? 'proposal' : 'question', run, ...(proposal ? {} : { to: bob }), ...stamp });
  } else if (i % 40 === 3 && run <= 200) {
    const ask = log[i - 1];
    push(ask.ask === 'proposal' ? { by: alice, op: 'signoff', thread: ask.thread, on: ask.seq, ...stamp } : { by: bob, op: 'comment', thread: ask.thread, parent: ask.seq, text: 'answer', ...stamp });
  } else if (i % 40 === 4) push({ by: 'server', op: 'done', run, seen: i, cost: 0, aborted: false });
  else if (i === 997 || i === 1994) push({ by: 'server', op: 'authority', owner: alice, epoch, workspace: 'w' });
  else if (i % 3 === 0) push({ by: alice, op: 'comment', thread: `c${i + 1}`, text: 'legacy, unstamped' });
  else if (i % 3 === 1) push({ by: bob, op: 'comment', thread: `c${i + 1}`, text: 'note', ...stamp });
  else push({ by: 'server', op: 'egress', host: 'pypi.org', run });
}
const current = { by: alice, epoch, workspace: 'w' };

const timed = <T>(f: () => T) => {
  const start = performance.now(), value = f();
  return { value, ms: performance.now() - start };
};

test('an 8,000-entry log with 200 asks: what waits, what stands and what is decidable take one pass, well under 100 ms', () => {
  assert.equal(log.filter(e => e.ask).length, 200);
  const waits = timed(() => waitsOn(inst, alice, 0, 0, current));
  assert.ok(waits.ms < 100, `waitsOn took ${waits.ms.toFixed(1)} ms`);
  const stand = timed(() => { const st = standingOf(inst); return log.map(e => st(e)); });
  assert.ok(stand.ms < 100, `standingOf over the log took ${stand.ms.toFixed(1)} ms`);
  const words = new Set(stand.value.map(s => s?.word));
  assert.ok(words.has('runner') && words.has('answer') && words.has('note'), [...words].join());
  const due = timed(() => pending(inst, 0));
  assert.ok(due.ms < 100, `pending took ${due.ms.toFixed(1)} ms`);
  const asks = timed(() => [log.filter(e => decidable(inst, e, alice, current, [])), log.filter(e => e.ask === 'question' && askWaitsOn(log, inst.copied, e, current) === bob)]);
  assert.ok(asks.ms < 100, `decidable and answerable asks took ${asks.ms.toFixed(1)} ms`);
  assert.deepEqual(asks.value.map(l => l.length), [0, 0], 'each ask is answered or decided');
});

test('incremental logIndex, O(1) commentAt/lender, and semantic revs ignore proxy call noise', () => {
  const askBefore = inst.askRev, convBefore = inst.convRev, outBefore = inst.outcomeRev;
  const firstAsk = log.find(e => e.ask)!;
  // Simulate a historical colliding `corrected` seq; commentAt must still resolve the real comment.
  log.push({ seq: firstAsk.seq, at, by: alice, op: 'corrected', inst: 'other', label: 'old' } as Entry);
  assert.equal(commentAt(log, `c${firstAsk.seq}`), firstAsk);

  // Append 500 noisy proxy call/send/shot entries: semantic counters stay flat and incremental logIndex stays fast.
  const t0 = performance.now();
  for (let k = 0; k < 500; k++) {
    push({ by: 'server', op: 'call', run: 200, name: 'openrouter', method: 'POST', path: '/v1/chat/completions', status: 200, bytes: 1200, cost: 0.001 });
    const ix = logIndex(log);
    assert.equal(ix.runs.get(200)?.[0]?.run, 200);
  }
  const ms = performance.now() - t0;
  assert.ok(ms < 100, `500 incremental logIndex updates took ${ms.toFixed(1)} ms`);
  assert.equal(inst.askRev, askBefore, 'proxy call entries do not bump askRev');
  assert.equal(inst.convRev, convBefore, 'proxy call entries do not bump convRev');
  assert.equal(inst.outcomeRev, outBefore, 'proxy call entries do not bump outcomeRev');
  assert.equal(lender(inst, 200).by, alice);
});
