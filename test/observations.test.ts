import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { changes, initSystem, rfDir } from '../src/system.ts';
import { assistantTurn, observe, runFinished, runStarted } from '../src/observations.ts';
import type { Entry } from '../src/store.ts';
import type { AssistantMessage } from '@earendil-works/pi-ai';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rf-observations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);
  const dir = join(rfDir(), 'observations');
  return { dir, file: join(dir, new Date().toISOString().slice(0, 10) + '.jsonl') };
}

test('the model is unchanged by a 100% alternate shadow, actual turns come from Pi only, bounded to this run', t => {
  const { file } = fixture(t);
  const logs = Array.from({ length: 8000 }, (_, i) => ({ seq: i + 1, op: 'comment', run: 1 })) as Entry[];
  const at = new Date().toISOString();
  const entry = (op: string, seq: number) => ({ op, seq, at, by: 'agent', run: 2, text: 'PRIVATE' });
  const cause = { ...entry('wake', 8001), schedule: 'w' }, start = entry('run', 8002);
  logs.push(cause, start);
  const a = { inst: { id: 'i', seriesId: 's', log: new Proxy(logs, { get(target, k) {
    if (typeof k === 'string' && Number(k) < 8002) throw new Error('scanned old entries');
    return Reflect.get(target, k);
  } }) }, n: 2 };
  const cfg = { provider: 'openrouter', model: 'google/gemini-4-neon', thinking: 'medium' };
  writeFileSync(join(rfDir(), 'routing-shadow.json'), JSON.stringify({
    version: 't1', effectiveAt: '2025-01-01T00:00:00Z', series: { s: { epoch: 1, stakes: 'low' } },
    configs: { n: cfg }, rows: [{ seriesId: '*', stakes: 'low', kind: 'scheduled', weights: { n: 1 } }],
  }));
  let events = 0;
  const listener = () => { events++; };
  changes.on('change', listener);
  t.after(() => changes.off('change', listener));
  runStarted(a, start, cause, 1);
  const m = { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', thinkingLevel: 'high',
    providerThinkingLevel: 'high', usage: { output: 12, cacheRead: 20, reasoning: 4 }, content: ['PRIVATE'] } as unknown as AssistantMessage;
  assistantTurn(a, m);
  assistantTurn(a, m);
  logs.push(entry('comment', 8003), { ...entry('call', 8004), name: 'openrouter', model: 'unrelated' });
  const done = { ...entry('done', 8005), cost: .123 };
  logs.push(done);
  runFinished(a, done);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /PRIVATE|unrelated/);
  assert.equal(events, 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const [d, r] = text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(d.probability, 1);
  assert.deepEqual(d.shadow.proposed, cfg);
  assert.equal(d.baseline.model, (process.env.RF_MODEL ?? 'openrouter/anthropic/claude-opus-5.5').split(/\/(.*)/)[1]);
  assert.equal(r.actual[0].providerThinking, 'high');
  assert.equal(r.actual[0].cacheRead, 40);
  assert.equal(r.actual[0].reasoning, 8);
  assert.equal(r.actual[0].output, 24);
  assert.equal(r.costUsd, .123);
  assert.equal(r.counts.comment, 1);
  assert.equal(r.startedAt, d.at);
});

test('absent storage and disabled observations cannot change the calling path, torn tail is discarded', t => {
  const { dir, file } = fixture(t);
  t.mock.method(console, 'warn', () => {});
  writeFileSync(dir, 'unavailable');
  assert.doesNotThrow(() => observe(() => ({ event: 'a' })));
  rmSync(dir);
  const before = process.env.RF_OBSERVATIONS;
  process.env.RF_OBSERVATIONS = 'off';
  try { observe(() => ({ event: 'ignored' })); }
  finally { if (before === undefined) delete process.env.RF_OBSERVATIONS; else process.env.RF_OBSERVATIONS = before; }
  assert.equal(existsSync(file), false);
  mkdirSync(dir);
  writeFileSync(file, '{}\n{"incompl');
  observe(() => { throw new Error('ignored'); });
  observe(() => ({ event: 'ok' }));
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).event, 'ok');
});
