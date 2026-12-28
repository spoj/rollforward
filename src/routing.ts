import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { rfDir, saveTree, tree, treeView, type Tree } from './system.ts';

export type Kind = 'scheduled' | 'interactive' | 'repair';
export type Config = { provider: 'openrouter'; model: string; thinking: string };
export type Weights = Record<string, number>;
export type Policy = { configs: Record<string, Config>; default: Weights; series: Record<string, Weights> };
export const stock: Config = { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', thinking: 'high' };
export const mainOnly = (main = stock): Policy => ({
  configs: { main }, default: { main: 1 }, series: {},
});
export const models = Object.entries(OPENROUTER_MODELS)
  .filter(([model]) => !model.endsWith(':batch'))
  .map(([model, spec]) => ({ model, levels: getSupportedThinkingLevels(spec) }))
  .sort((a, b) => a.model.localeCompare(b.model));
const levels = new Map(models.map(m => [m.model, m.levels]));
const id = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(v);
const object = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v: object, keys: readonly string[]) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
export function runKind(cause: { op: string; schedule?: unknown; immediate?: unknown; recovery?: unknown }): Kind {
  if (cause.op !== 'wake') return 'interactive';
  if (cause.recovery) return 'repair';
  return cause.schedule && !cause.immediate ? 'scheduled' : 'interactive';
}

// Keep the published ratios for editing and revision checks. Runs record the probabilities they drew from.
export function probabilities(weights: Weights, configs: Policy['configs'], legacy = false) {
  if (!object(weights)) throw new Error('expected model weights');
  const entries = Object.keys(weights).sort().map(k => [k, weights[k]] as const);
  let sum = 0;
  for (const [k, w] of entries) {
    if (!Object.hasOwn(configs, k) || !Number.isFinite(w) || w < 0 || (legacy && w > 1)) throw new Error('invalid weight');
    sum += w;
  }
  if (!Number.isFinite(sum) || sum <= 0 || (legacy && Math.abs(sum - 1) > 1e-9)) throw new Error('invalid weight total');
  return Object.fromEntries(entries.map(([k, w]) => [k, w / sum]));
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function checkConfigs(table: Policy['configs']) {
  if (!object(table) || !Object.hasOwn(table, 'main')) throw new Error('expected a main model');
  const configs = Object.entries(table), unique = new Set<string>();
  if (configs.length > 32) throw new Error('expected at most 32 configurations');
  for (const [k, c] of configs) {
    if (!id(k) || !fields(c, ['provider', 'model', 'thinking']) || c.provider !== 'openrouter'
      || !levels.get(c.model)?.some(l => l === c.thinking)) throw new Error('unsupported model or thinking level');
    const pair = c.model + ':' + c.thinking;
    if (unique.has(pair)) throw new Error('duplicate configuration');
    unique.add(pair);
  }
}

// A revision for the admin's complete table, distinct from a single series' revision.
// A series created by a downgraded server may be missing its weights: expose that gap, never infer a row.
export function currentPolicy(t = treeView()) {
  const { configs, default: template } = t.routing ?? mainOnly();
  const series = Object.fromEntries(Object.entries(t.series).map(([sid, s]) => [sid, s.weights ?? null]));
  const policy = { configs, default: template, series };
  const revision = t.routing ? digest(policy) : 'invalid';
  let error: string | undefined;
  try {
    if (!t.routing) throw new Error('worker routing is not configured');
    checkPolicy(policy, t);
  } catch (e) { error = (e as Error).message; }
  return { revision, policy, ...(error && { error }) };
}

function checkPolicy(policy: Pick<Policy, 'configs' | 'default'> & { series: Record<string, Weights | null> }, t: Tree) {
  if (!fields(policy, ['configs', 'default', 'series']) || !fields(policy.series, Object.keys(t.series)))
    throw new Error('provide configurations, creation weights and weights for every series ID');
  checkConfigs(policy.configs);
  probabilities(policy.default, policy.configs);
  for (const weights of Object.values(policy.series)) {
    if (!weights) throw new Error('missing series weights');
    probabilities(weights, policy.configs);
  }
}

export function publishPolicy(policy: Policy, by?: string, t = tree()) {
  checkPolicy(policy, t);
  const { configs, default: template } = policy;
  const routing = { configs, default: template };
  let changed = JSON.stringify(t.routing) !== JSON.stringify(routing);
  t.routing = routing;
  for (const [sid, weights] of Object.entries(policy.series)) {
    changed ||= JSON.stringify(t.series[sid].weights) !== JSON.stringify(weights);
    t.series[sid].weights = weights;
  }
  if (changed) saveTree(t, by);
}

export function creationWeights(t: Tree) {
  if (!t.routing) throw new Error('worker routing is not configured');
  checkConfigs(t.routing.configs);
  probabilities(t.routing.default, t.routing.configs);
  return { ...t.routing.default };
}

// Both the run and the workspace manager see just this row. Other series and the creation
// template affect neither its revision nor its draw. A move invalidates an outstanding edit.
export function seriesRoute(t: Tree, sid: string, protectedRun = false) {
  const configs = t.routing?.configs;
  if (!configs) throw new Error('worker routing is not configured');
  checkConfigs(protectedRun ? { main: configs.main } : configs);
  const s = t.series[sid], weights = s.weights ?? null;
  return { configs, weights, revision: digest([sid, s.workspace, configs, weights]) };
}

export type Context = { seriesId: string; kind: Kind; instance: string; at: string; shared: boolean };
export type Selection = {
  status: 'invalid' | 'protected' | 'assigned';
  hash?: string; draw?: number; drawDay?: string;
  weights: Weights; choice: string; probability: number; config: Config;
};

const hongKongDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
});

// A run keeps this choice through steering. Log the effective probabilities even for protected runs.
function assign(t: Tree, c: Context): Selection {
  const protectedRun = !c.shared || c.kind === 'repair';
  const { configs, revision: hash, weights: ratios } = seriesRoute(t, c.seriesId, protectedRun);
  if (protectedRun)
    return { hash, status: 'protected', weights: { main: 1 }, choice: 'main', probability: 1, config: configs.main };
  if (!ratios) throw new Error('missing series weights');
  // A change to this series' odds redraws immediately. Hash the same positive, normalized intervals
  // we use to select, so reordering keys, adding a disabled choice or rescaling doesn't reroll.
  const weights = probabilities(ratios, configs);
  const odds = Object.entries(weights).filter(([, w]) => w > 0);
  const drawDay = hongKongDay.format(new Date(c.at));
  const draw = createHash('sha256').update(JSON.stringify([c.instance, drawDay, odds])).digest().readUIntBE(0, 6) / 2 ** 48;
  let cumulative = 0, choice = '';
  for (const [k, w] of odds) {
    choice = k;
    cumulative += w;
    if (draw < cumulative) break;
  }
  return { hash, status: 'assigned', draw, drawDay, weights, choice, probability: weights[choice], config: configs[choice] };
}

// Check at startup as well as launch so an old override cannot silently change the chosen worker.
export function workerArgs(): string[] {
  const extra = JSON.parse(process.env.RF_PI_ARGS ?? '[]');
  if (!Array.isArray(extra) || extra.some(arg => typeof arg !== 'string' || /^--(models?|provider|thinking)(=|$)/.test(arg)))
    throw new Error('RF_PI_ARGS must be an array of extra arguments without worker model settings');
  return extra;
}

// One writable upgrade. Import the old effective choices, including archived series and
// tasks, without changing the old file or its tree fields, which an older server still uses.
function importTiers(file: string, t: Tree): Policy {
  const old = JSON.parse(readFileSync(file, 'utf8'));
  if (!fields(old, ['configs', 'tiers']) || !fields(old.tiers, ['low', 'standard', 'critical'])) throw new Error('invalid legacy policy');
  const { configs, tiers } = old;
  for (const weights of Object.values<Weights>(tiers)) probabilities(weights, configs, true);
  if (tiers.critical.main !== 1 || Object.entries(tiers.critical).some(([k, w]) => k !== 'main' && w !== 0))
    throw new Error('invalid legacy main weights');
  const series: Policy['series'] = Object.create(null);
  for (const [sid, s] of Object.entries(t.series)) {
    const tier = 'stakes' in s ? s.stakes : undefined;
    if (tier === 'critical') series[sid] = { main: 1 };
    else if (tier === 'low') series[sid] = tiers.low;
    else if (tier === undefined || tier === 'standard') series[sid] = tiers.standard;
    else throw new Error('unknown legacy tier');
  }
  return { configs, default: tiers.standard, series };
}

export function initializePolicy() {
  workerArgs();
  const t = tree();
  if (t.routing !== undefined || Object.values(t.series).some(s => s.weights !== undefined)) {
    const { error } = currentPolicy(t);
    if (error) console.error(`Check worker routing via GET /routing: ${error}`);
    return;
  }
  const file = join(rfDir(), 'model-policy.json');
  let policy: Policy | undefined;
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st) {
      if (!st.isFile() || st.size > 2 ** 20) throw new Error('invalid legacy policy file');
      policy = importTiers(file, t);
      checkPolicy(policy, t);
    }
  } catch (error) {
    console.error('Cannot import worker routing; using stock settings until an admin supplies a policy via PUT /routing', error);
    return;
  }
  if (!policy) {
    const [provider, model] = (process.env.RF_MODEL ?? 'openrouter/' + stock.model).split(/\/(.*)/);
    if (provider !== 'openrouter') throw new Error('RF_MODEL must be an OpenRouter worker for the initial import');
    policy = mainOnly({ provider, model, thinking: process.env.RF_THINKING ?? stock.thinking });
    policy.series = Object.fromEntries(Object.keys(t.series).map(sid => [sid, { main: 1 }]));
  }
  publishPolicy(policy, undefined, t);
}

export function select(c: Context): Selection {
  try { return assign(treeView(), c); }
  catch { return { status: 'invalid', weights: { main: 1 }, choice: 'main', probability: 1, config: stock }; }
}

const slug = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9._~:/+-]{1,160}$/.test(s) ? s : undefined;
function usage() {
  return { turns: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, reasoningReports: 0 };
}
type Counts = ReturnType<typeof usage>;

// One bounded summary per observed Pi configuration, excluding auxiliary HTTP requests.
export class RunUsage {
  configs = new Map<string, Counts>();
  add(m: AssistantMessage) {
    let key = JSON.stringify({ provider: slug(m.provider), model: slug(m.model), responseModel: slug(m.responseModel),
      thinking: slug(m.thinkingLevel), providerThinking: slug(m.providerThinkingLevel) });
    if (!this.configs.has(key) && this.configs.size >= 8) key = '{"other":true}';
    const totals = this.configs.get(key) ?? usage();
    this.configs.set(key, totals);
    totals.turns++;
    if (m.stopReason === 'error' || m.stopReason === 'aborted') totals.errors++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) {
      const n = m.usage?.[k];
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
        totals[k] += n;
        if (k === 'reasoning') totals.reasoningReports++;
      }
    }
  }
  actual() {
    return Array.from(this.configs, ([key, totals]) => ({ ...JSON.parse(key), ...totals }));
  }
}
