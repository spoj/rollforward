import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, replaceFile, rfDir, viewStats } from '../src/system.ts';
import { compilePolicy, assign, initializePolicy, mainOnly, publishPolicy, stock, runKind, select, RunUsage, type Context, type Policy } from '../src/routing.ts';

const c: Context = { instance: 'i', stakes: 'standard', run: 1, shared: true, at: '2026-12-10T00:00:00Z', kind: 'scheduled' };
const p: Policy = {
  configs: { main: stock, x: { ...stock, thinking: 'xhigh' }, n: { ...stock, model: 'google/gemini-4-neon', thinking: 'medium' } },
  tiers: { standard: { main: .95, x: .05 }, low: { main: .5, n: .5 }, critical: { main: 1 } },
};
test('all instances draw once from the same tier table, with effective probabilities on protected runs', () => {
  const policy = compilePolicy(p);
  assert.deepEqual(assign(policy, c), assign(policy, c));
  for (const ctx of [{ ...c, shared: false }, { ...c, kind: 'repair' as const }, { ...c, stakes: 'critical' as const }]) {
    assert.deepEqual(assign(policy, ctx), { hash: policy.hash, stakes: ctx.stakes, status: 'protected',
      choice: 'main', weights: { main: 1 }, probability: 1, config: stock });
  }
  let count = 0;
  for (let i = 1; i <= 1000; i++) {
    const ctx = { ...c, instance: 'i' + i };
    const d = assign(policy, ctx);
    assert.equal(d.choice, d.draw! < .95 ? 'main' : 'x');
    assert.equal(d.probability, d.weights[d.choice]);
    assert.equal(d.config.thinking, d.choice === 'main' ? 'high' : 'xhigh');
    const low = assign(policy, { ...ctx, stakes: 'low', kind: 'interactive' });
    if (low.choice === 'n') count++;
    else assert.equal(low.choice, 'main');
  }
  assert.ok(count > 400 && count < 600);
});
test('reject unsupported efforts, unknown models, legacy or incomplete tables and bad weights', () => {
  for (const standard of [{ main: 1, x: 1 }, {}, { n: NaN }, { n: -.1, x: 1.1 }, { other: 1 }, { constructor: 1 }])
    assert.throws(() => compilePolicy({ ...p, tiers: { ...p.tiers, standard } }));
  for (const change of [{ thinking: 'max' }, { model: 'x/not-a-real-model' }, { model: 'google/gemini-4-neon:batch' }])
    assert.throws(() => compilePolicy({ ...p, configs: { ...p.configs, n: { ...p.configs.n, ...change } } }));
  for (const bad of [null, { ...p, tiers: { low: {} } }, { ...p, configs: { ...p.configs, x: stock } },
    { ...p, series: {} }, { ...p, tiers: { ...p.tiers, critical: { x: 1 } } }, { ...p, configs: {} }])
    assert.throws(() => compilePolicy(bad as Policy));
});
test('import deployment settings once, skip writes on restart, cache reads and leave the pilot file alone', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-routing-'));
  const before = { ...process.env };
  t.after(() => {
    for (const key of ['RF_MODEL', 'RF_THINKING', 'RF_PI_ARGS']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  initSystem(root);
  const path = join(rfDir(), 'model-policy.json'), old = join(rfDir(), 'routing.json');
  writeFileSync(old, 'null');
  const prior = statSync(old).ino;
  process.env.RF_MODEL = 'openrouter/google/gemini-4-neon';
  process.env.RF_THINKING = 'medium';
  process.env.RF_PI_ARGS = '["--thinking","max"]';
  assert.throws(initializePolicy, /RF_PI_ARGS/);
  process.env.RF_PI_ARGS = '[]';
  initializePolicy();
  const inode = statSync(path).ino;
  for (const stakes of ['standard', 'critical', 'low'] as const) {
    const pick = select({ ...c, stakes });
    assert.deepEqual(pick.config, p.configs.n);
    assert.equal(pick.probability, 1);
  }
  process.env.RF_THINKING = 'high';
  initializePolicy();
  assert.equal(statSync(path).ino, inode);
  assert.deepEqual(select(c).config, p.configs.n);
  publishPolicy(p);
  const hits = () => viewStats().find(v => v.name === 'model-policy.json')!.hits;
  const start = hits();
  for (let i = 0; i < 100; i++) assert.equal(select(c).status, 'assigned');
  assert.equal(hits() - start, 99);
  assert.deepEqual(select({ ...c, shared: false }).config, stock);
  replaceFile(path, '{');
  assert.equal(select(c).status, 'invalid');
  publishPolicy(mainOnly());
  assert.deepEqual(select(c).config, stock);
  assert.equal(statSync(old).ino, prior);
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
