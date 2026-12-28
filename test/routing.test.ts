import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, parseCount, rfDir, saveTree, tree, treeView, type Tree } from '../src/system.ts';
import { creationWeights, currentPolicy, initializePolicy, publishPolicy, seriesRoute, stock, runKind, select, RunUsage, type Context, type Policy } from '../src/routing.ts';

const c: Context = { instance: 'i', seriesId: 'a', shared: true, at: '2026-12-10T00:00:00Z', kind: 'scheduled' };
const p: Policy = {
  configs: { main: stock, x: { ...stock, thinking: 'xhigh' }, n: { ...stock, model: 'google/gemini-4-neon', thinking: 'medium' } },
  default: { n: 1 }, series: { a: { main: 95, x: 5 }, b: { main: 1, n: 1 } },
};
function fixture(t: import('node:test').TestContext, series: Tree['series'] = { a: { name: 'A', workspace: 'w' }, b: { name: 'B', workspace: 'w' } }) {
  const root = mkdtempSync(join(tmpdir(), 'rf-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [], members: [] } }, series });
}

test('each series draws directly from its own ratios; recovery and personal keys use main', t => {
  fixture(t);
  publishPolicy(p);
  const hash = seriesRoute(treeView(), 'a').revision;
  assert.deepEqual(select(c), select(c));
  for (const ctx of [{ ...c, shared: false }, { ...c, kind: 'repair' as const }]) {
    const result = select(ctx);
    assert.deepEqual({ ...result, config: { ...result.config } }, { hash, status: 'protected',
      choice: 'main', weights: { main: 1 }, probability: 1, config: stock });
  }
  let count = 0;
  for (let i = 1; i <= 1000; i++) {
    const ctx = { ...c, instance: 'i' + i };
    const d = select(ctx);
    assert.equal(d.hash, hash);
    assert.deepEqual(d.weights, { main: .95, x: .05 });
    assert.equal(d.choice, d.draw! < .95 ? 'main' : 'x');
    assert.equal(d.probability, d.weights[d.choice]);
    assert.equal(d.config.thinking, d.choice === 'main' ? 'high' : 'xhigh');
    const b = select({ ...ctx, seriesId: 'b', kind: 'interactive' });
    if (b.choice === 'n') count++;
    else assert.equal(b.choice, 'main');
  }
  assert.ok(count > 400 && count < 600);
  const first = select(c);
  publishPolicy({ ...p, default: { x: 1 }, series: { ...p.series, b: { x: 9 } } });
  assert.deepEqual(select(c), first, 'neither the template nor a peer affects this series');
  const moved = tree();
  moved.workspaces.v = moved.workspaces.w;
  moved.series.a.workspace = 'v';
  saveTree(moved);
  assert.notEqual(select(c).hash, hash, 'moving the series expires a scoped edit');
  assert.deepEqual(select(c).weights, first.weights);
});

test('ordinary runs share one draw per instance and Hong Kong day, across triggers and restarts', t => {
  fixture(t);
  publishPolicy(p);
  const start = select({ ...c, at: '2026-12-09T16:00:00.000Z' });
  const last = { ...c, kind: 'interactive' as const, at: '2026-12-10T15:59:59.999Z' };
  assert.deepEqual(select(last), start);
  assert.equal(start.drawDay, '2026-12-10');
  assert.equal(start.draw, 0.5243652671155452);
  assert.notEqual(select({ ...c, instance: 'other' }).draw, start.draw);
  for (const ctx of [{ ...c, shared: false }, { ...c, kind: 'repair' as const }]) {
    const result = select(ctx);
    assert.equal(result.status, 'protected');
    assert.equal(result.drawDay, undefined);
    assert.equal(result.draw, undefined);
  }
  initializePolicy();
  assert.deepEqual(select({ ...c, at: '2026-12-10T23:59:59+08:00' }), start);
  const tomorrow = select({ ...last, at: '2026-12-10T16:00:00.000Z' });
  assert.equal(tomorrow.drawDay, '2026-12-11');
  assert.notEqual(tomorrow.draw, start.draw);
});

test('changing the odds redraws on the next admission, not on reorder, rescale or zero weights', t => {
  fixture(t);
  publishPolicy(p);
  const first = select(c);
  assert.equal(first.choice, 'main');
  publishPolicy({ ...p, series: { ...p.series, a: { x: 50, main: 50 } } });
  const even = select(c);
  assert.equal(even.choice, 'x');
  assert.notEqual(even.draw, first.draw);
  assert.deepEqual(select({ ...c, kind: 'interactive' }), even);
  for (const a of [{ main: 50, x: 50 }, { x: 1, main: 1 }, { n: 0, main: 1, x: 1 }]) {
    publishPolicy({ ...p, series: { ...p.series, a } });
    assert.equal(select(c).draw, even.draw);
    assert.equal(select(c).choice, even.choice);
  }
  publishPolicy({ ...p, series: { ...p.series, a: { x: 1 } } });
  const changed = select(c);
  assert.notEqual(changed.hash, first.hash);
  assert.equal(changed.choice, 'x');
  assert.notEqual(changed.draw, even.draw);
  assert.equal(changed.probability, 1);
  assert.equal(select({ ...c, shared: false }).choice, 'main');
  assert.equal(select({ ...c, kind: 'repair' }).choice, 'main');
  assert.equal(select(c).choice, 'x');
  publishPolicy(p);
  assert.deepEqual(select(c), first, 'restoring the odds restores this instance-day’s draw');
});

test('moving from one model to a mix redraws even for instances already active today', t => {
  fixture(t);
  publishPolicy({ ...p, series: { ...p.series, a: { n: 100 } } });
  const runs = Array.from({ length: 100 }, (_, i) => ({ ...c, instance: String(i) }));
  const before = runs.map(select);
  assert.ok(before.every(r => r.choice === 'n'));
  publishPolicy({ ...p, series: { ...p.series, a: { main: 95, n: 5 } } });
  const after = runs.map(select);
  assert.ok(after.every((r, i) => r.draw !== before[i].draw && r.drawDay === before[i].drawDay));
  assert.deepEqual(new Set(after.map(r => r.choice)), new Set(['main', 'n']));
  assert.deepEqual(runs.map(select), after);
});

test('unsupported models, incomplete rows, old tiers and bad weights never replace a valid table', t => {
  fixture(t);
  publishPolicy(p);
  const before = currentPolicy(), file = join(rfDir(), 'tree.json'), inode = statSync(file).ino;
  publishPolicy({ ...p, series: { b: p.series.b, a: p.series.a } });
  assert.equal(statSync(file).ino, inode, 'no write for identical rows in another order');
  for (const bad of [{}, { main: 0 }, { n: NaN }, { n: -.1, x: 1.1 }, { other: 1 }, { constructor: 1 }, { main: Infinity }, { n: 1e308, x: 1e308 }]) {
    assert.throws(() => publishPolicy({ ...p, default: bad }));
    assert.throws(() => publishPolicy({ ...p, series: { ...p.series, b: bad } }));
  }
  for (const change of [{ thinking: 'max' }, { model: 'x/not-a-real-model' }, { model: 'google/gemini-4-neon:batch' }])
    assert.throws(() => publishPolicy({ ...p, configs: { ...p.configs, n: { ...p.configs.n, ...change } } }));
  for (const bad of [null, { ...p, tiers: { low: {} } }, { ...p, configs: { ...p.configs, x: stock } },
    { ...p, series: {} }, { ...p, series: { a: { x: 1 }, other: { x: 1 } } }, { ...p, configs: {} }])
    assert.throws(() => publishPolicy(bad as Policy));
  assert.deepEqual(currentPolicy(), before);
});

test('writable upgrade snapshots legacy odds once, leaves rollback files alone and never fills missing rows at run time', t => {
  const s = (name: string, stakes?: string) => ({ workspace: 'w', name, stakes });
  fixture(t, { a: s('A'), b: { ...s('B', 'low'), archived: true }, d: { ...s('D', 'critical'), single: true } });
  const old = join(rfDir(), 'model-policy.json');
  const tiers = { standard: { main: .95, x: .05 }, low: { n: 1 }, critical: { main: 1 } };
  const prior = JSON.stringify({ configs: p.configs, tiers });
  writeFileSync(old, prior);
  initializePolicy();
  const migrated = currentPolicy()!.policy;
  assert.deepEqual(JSON.parse(JSON.stringify(migrated)), { configs: p.configs, default: tiers.standard,
    series: { a: tiers.standard, b: tiers.low, d: tiers.critical } });
  assert.equal(readFileSync(old, 'utf8'), prior);
  assert.equal(select({ ...c, seriesId: 'd' }).status, 'assigned');
  publishPolicy({ ...p, series: { ...p.series, d: { x: 1 } } });
  const rollback = tree();
  rollback.series.e = { workspace: 'w', name: 'Created on old server', single: true };
  saveTree(rollback);
  t.mock.method(console, 'error', () => {});
  initializePolicy();
  assert.equal(currentPolicy().policy.series.e, null);
  assert.match(currentPolicy().error!, /missing/);
  assert.equal(select({ ...c, seriesId: 'd' }).choice, 'x');
  assert.equal(select({ ...c, seriesId: 'e' }).status, 'invalid');
  assert.equal(select({ ...c, seriesId: 'e' }).config.model, stock.model);
  const copy = creationWeights(treeView());
  copy.n = 9;
  assert.equal(treeView().routing!.default.n, 1);
});

test('report failed imports and missing metadata without erasing recoverable rows', t => {
  fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  const old = join(rfDir(), 'model-policy.json');
  writeFileSync(old, '{');
  initializePolicy();
  assert.equal(log.mock.callCount(), 1);
  assert.equal(currentPolicy().revision, 'invalid');
  assert.deepEqual(currentPolicy().policy.series, { a: null, b: null });
  assert.equal(readFileSync(old, 'utf8'), '{');
  assert.equal(select(c).status, 'invalid');
  assert.throws(() => creationWeights(treeView()));
  publishPolicy(p);
  const partial = tree();
  delete partial.routing;
  saveTree(partial);
  rmSync(old);
  initializePolicy();
  assert.equal(currentPolicy().revision, 'invalid');
  assert.deepEqual({ ...treeView().series.a.weights }, p.series.a);
});

test('a retired alternative cannot displace a valid Main on protected runs', t => {
  fixture(t);
  publishPolicy({ ...p, configs: { main: p.configs.n, x: p.configs.x, n: stock } });
  const data = tree();
  data.routing!.configs.x.model = 'retired';
  saveTree(data);
  assert.match(currentPolicy().error!, /unsupported/);
  assert.equal(select(c).status, 'invalid');
  for (const ctx of [{ ...c, shared: false }, { ...c, kind: 'repair' as const }]) {
    const picked = select(ctx);
    assert.equal(picked.status, 'protected');
    assert.deepEqual({ ...picked.config }, p.configs.n);
  }
});

test('import deployment settings once, skip writes on restart and leave the pilot file alone', t => {
  fixture(t);
  const before = { ...process.env };
  t.after(() => {
    for (const key of ['RF_MODEL', 'RF_THINKING', 'RF_PI_ARGS']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  const path = join(rfDir(), 'tree.json'), old = join(rfDir(), 'routing.json');
  writeFileSync(old, 'null');
  const prior = statSync(old).ino;
  process.env.RF_MODEL = 'openrouter/google/gemini-4-neon';
  process.env.RF_THINKING = 'medium';
  process.env.RF_PI_ARGS = '["--thinking","max"]';
  assert.throws(initializePolicy, /RF_PI_ARGS/);
  process.env.RF_PI_ARGS = '[]';
  initializePolicy();
  const inode = statSync(path).ino;
  process.env.RF_THINKING = 'high';
  initializePolicy();
  assert.equal(statSync(path).ino, inode);
  assert.deepEqual({ ...select(c).config }, p.configs.n);
  assert.equal(select(c).probability, 1);
  assert.equal(statSync(old).ino, prior);
});

test('a draw reads only one row of the cached tree, even with thousands of series', t => {
  fixture(t, Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['s' + i, { name: 'S' + i, workspace: 'w', weights: { main: 1 } }])));
  const data = tree();
  data.routing = { configs: p.configs, default: p.default };
  saveTree(data);
  const start = parseCount();
  for (let i = 0; i < 100; i++) assert.equal(select({ ...c, seriesId: 's' + i }).choice, 'main');
  assert.equal(parseCount() - start, 1);
  const single = { ...data, series: new Proxy(data.series, { ownKeys() { throw new Error('scanned the series'); } }) };
  Object.defineProperty(single.routing!, 'default', { get() { throw new Error('read the creation template'); } });
  assert.equal(seriesRoute(single, 's1').weights!.main, 1);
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
