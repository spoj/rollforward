import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, replaceFile, rfDir, viewStats } from '../src/system.ts';
import { compilePolicy, assign, runKind, select, RunUsage, type Context, type Policy } from '../src/routing.ts';

const c: Context = { instance: 'i', series: 's', run: 1, epoch: 2, at: '2026-12-10T00:00:00Z', kind: 'scheduled' };
const p: Policy = {
  version: 'w1', expiresAt: '2027-01-01T00:00:00Z', effectiveAt: '2026-12-09T00:00:00Z', series: { s: { stakes: 'standard', epoch: 2 } },
  configs: {
    h: { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', thinking: 'high' },
    x: { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', thinking: 'xhigh' },
    n: { provider: 'openrouter', model: 'google/gemini-4-neon', thinking: 'medium' },
  },
  rows: [
    { seriesId: 's', stakes: 'standard', kind: 'scheduled', weights: { n: 0, x: 1 } },
    { seriesId: '*', stakes: 'standard', kind: 'scheduled', weights: { h: .5, n: .5 } },
  ],
};
test('one repeatable choice, same kind and stakes only, scoped to an owner epoch', () => {
  const policy = compilePolicy(p);
  const propose = (policy: ReturnType<typeof compilePolicy>, ctx: Context) => assign(policy, ctx, true);
  assert.deepEqual(propose(policy, c), propose(policy, c));
  assert.equal(propose(policy, c).config?.thinking, 'xhigh');
  assert.equal(propose(policy, { ...c, epoch: 3 }).status, 'outside-pilot');
  assert.equal(propose(policy, { ...c, series: 'other' }).status, 'outside-pilot');
  assert.equal(propose(policy, { ...c, at: '2025-01-01T00:00:00Z' }).status, 'future');
  assert.equal(propose(policy, { ...c, kind: 'interactive' }).status, 'no-row');
  const shared = compilePolicy({ ...p, rows: p.rows.slice(1) });
  const draws = Array.from({ length: 1000 }, (_, run) => propose(shared, { ...c, run }).choice);
  const count = draws.filter(k => k === 'h').length;
  assert.ok(count > 400 && count < 600);
  assert.equal(propose(compilePolicy({ ...p, rows: [], series: { s: { epoch: 2, stakes: 'critical' } } }), c).status, 'protected');
  assert.equal(propose(policy, { ...c, kind: 'repair' }).status, 'protected');
  assert.equal(propose(policy, { ...c, at: p.expiresAt }).status, 'expired');
  assert.equal(assign(policy, c, false).probability, 1);
  assert.equal(assign(policy, c, false).choice, 'global');
  const study = compilePolicy({ ...p, rows: [{ ...p.rows[0], weights: { global: .95, x: .05 } }] });
  for (let run = 1; run <= 100; run++) {
    const d = propose(study, { ...c, run });
    assert.equal(d.choice, d.draw! < .95 ? 'global' : 'x');
    assert.equal(d.probability, d.weights[d.choice]);
  }
});
test('reject unsupported efforts, unknown models, ambiguous rows and bad weights', () => {
  for (const weights of [{ h: 1, x: 1 }, {}, { n: NaN }, { h: -.1, x: 1.1 }, { other: 1 }, { constructor: 1 }])
    assert.throws(() => compilePolicy({ ...p, rows: [{ ...p.rows[0], weights }] }));
  for (const change of [{ thinking: 'max' }, { model: 'x/not-a-real-model' }, { model: 'google/gemini-4-neon:batch' }])
    assert.throws(() => compilePolicy({ ...p, configs: { ...p.configs, n: { ...p.configs.n, ...change } } }));
  assert.throws(() => compilePolicy({ ...p, rows: [...p.rows, p.rows[0]] }));
  assert.throws(() => compilePolicy({ ...p, mode: 'live' } as Policy));
});
test('missing or corrupt files cannot stop a run, replacements refresh a cached policy', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);
  const path = join(rfDir(), 'routing.json');
  const pick = () => select(c, () => true);
  assert.deepEqual(pick(), { status: 'default', choice: 'global', probability: 1, weights: { global: 1 } });
  writeFileSync(path, '{');
  assert.equal(pick().status, 'invalid');
  replaceFile(path, JSON.stringify(p));
  for (let i = 0; i < 100; i++) assert.equal(pick().status, 'assigned');
  assert.equal(viewStats().find(v => v.name === 'routing.json')!.hits, 99);
  replaceFile(path, JSON.stringify({ ...p, version: 'w2', series: {}, rows: [] }));
  assert.equal(pick().status, 'outside-pilot');
});
test('only explicit recovery counts as repair', () => {
  assert.equal(runKind({ op: 'wake', recovery: { reason: 'oom' } }), 'repair');
  assert.equal(runKind({ op: 'wake', recovery: { reason: 'restart' } }), 'repair');
  assert.equal(runKind({ op: 'wake', recovery: { login: 'renewed' } }), 'repair');
  assert.equal(runKind({ op: 'wake', schedule: 's' }), 'scheduled');
  assert.equal(runKind({ op: 'wake', schedule: 's', immediate: true }), 'interactive');
  assert.equal(runKind({ op: 'reject' }), 'interactive');
});

test('aggregate only worker usage, distinguishing absent reasoning from zero and retaining errors', () => {
  const u = new RunUsage();
  const m = { provider: 'openrouter', model: 'a/b', content: 'secret', usage: { output: 12, reasoning: 0 } };
  u.add(m as any);
  u.add({ ...m, stopReason: 'error', usage: { input: 3 } } as any);
  assert.deepEqual(JSON.parse(JSON.stringify(u.actual())), [{ provider: 'openrouter', model: 'a/b', turns: 2, errors: 1,
    input: 3, output: 12, cacheRead: 0, cacheWrite: 0, reasoning: 0, reasoningReports: 1 }]);
});
