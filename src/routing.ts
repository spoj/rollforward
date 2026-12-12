import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { fileView, rfDir, replaceFile, touchView } from './system.ts';

export const stakes = ['low', 'standard', 'critical'] as const;
export type Stakes = typeof stakes[number];
export type Kind = 'scheduled' | 'interactive' | 'repair';
export type Config = { provider: 'openrouter'; model: string; thinking: string };
type Weights = Record<string, number>;
export type Policy = { configs: Record<string, Config>; tiers: Record<Stakes, Weights> };
export const stock: Config = { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', thinking: 'high' };
export const mainOnly = (main = stock): Policy => ({
  configs: { main }, tiers: { low: { main: 1 }, standard: { main: 1 }, critical: { main: 1 } },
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

// Validate the complete table both on publication and on loading a changed file.
export function compilePolicy(p: Policy) {
  if (!fields(p, ['configs', 'tiers']) || !object(p.configs) || !Object.hasOwn(p.configs, 'main')
    || !fields(p.tiers, stakes)) throw new Error('expected a main model and all three tiers');
  const configs = Object.entries(p.configs), unique = new Set<string>();
  if (configs.length > 32) throw new Error('expected at most 32 configurations');
  for (const [k, c] of configs) {
    if (!id(k) || !fields(c, ['provider', 'model', 'thinking']) || c.provider !== 'openrouter'
      || !levels.get(c.model)?.some(l => l === c.thinking)) throw new Error('unsupported model or thinking level');
    const pair = c.model + ':' + c.thinking;
    if (unique.has(pair)) throw new Error('duplicate configuration');
    unique.add(pair);
  }
  for (const tier of stakes) {
    const weights = p.tiers[tier];
    if (!object(weights)) throw new Error('expected weights for each tier');
    let sum = 0;
    for (const [k, w] of Object.entries(weights)) {
      if (!Object.hasOwn(p.configs, k) || !Number.isFinite(w) || w < 0 || w > 1) throw new Error('invalid weight');
      if (tier === 'critical' && k !== 'main' && w !== 0) throw new Error('critical runs use main');
      sum += w;
    }
    if (Math.abs(sum - 1) > 1e-9 || (tier === 'critical' && weights.main !== 1)) throw new Error('weights must sum to one');
  }
  return { policy: p, hash: createHash('sha256').update(JSON.stringify(p)).digest('hex') };
}

export type Context = { stakes: Stakes; kind: Kind; instance: string; run: number; at: string; shared: boolean };
type Compiled = ReturnType<typeof compilePolicy>;
export type Selection = {
  status: 'invalid' | 'protected' | 'assigned';
  hash?: string; stakes: Stakes; draw?: number;
  weights: Weights; choice: string; probability: number; config: Config;
};

// A run keeps this choice through steering. Log the effective probabilities even for protected runs.
export function assign({ policy, hash }: Compiled, c: Context): Selection {
  const tier = c.stakes, { configs, tiers } = policy;
  if (!c.shared || tier === 'critical' || c.kind === 'repair')
    return { hash, stakes: tier, status: 'protected', weights: { main: 1 }, choice: 'main', probability: 1, config: configs.main };
  const weights = tiers[tier];
  const draw = createHash('sha256').update(JSON.stringify([hash, c.instance, c.run, c.at])).digest().readUIntBE(0, 6) / 2 ** 48;
  let cumulative = 0, choice = '';
  for (const [k, w] of Object.entries(weights)) {
    if (w === 0) continue;
    choice = k;
    cumulative += w;
    if (draw < cumulative) break;
  }
  return { hash, stakes: tier, status: 'assigned', draw, weights, choice, probability: weights[choice], config: configs[choice] };
}

const path = () => join(rfDir(), 'model-policy.json');
const LIMIT = 2 ** 20;
export function currentPolicy(): Compiled | null | false {
  try {
    const file = path();
    return fileView<Compiled | null | false>(file, () => {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st) return null;
      if (!st.isFile() || st.size > LIMIT) return false;
      try { return compilePolicy(JSON.parse(readFileSync(file, 'utf8'))); }
      catch { return false; }
    }, 'model-policy.json');
  } catch { return false; }
}

export function publishPolicy(policy: Policy) {
  compilePolicy(policy);
  const file = path();
  replaceFile(file, JSON.stringify(policy), true);
  touchView(file);
}

// Check at startup as well as launch so an old override cannot silently change the chosen worker.
export function workerArgs(): string[] {
  const extra = JSON.parse(process.env.RF_PI_ARGS ?? '[]');
  if (!Array.isArray(extra) || extra.some(arg => typeof arg !== 'string' || /^--(models?|provider|thinking)(=|$)/.test(arg)))
    throw new Error('RF_PI_ARGS must be an array of extra arguments without worker model settings');
  return extra;
}

// One import on a writable start. Never overwrite an existing table, including a damaged one.
export function initializePolicy() {
  workerArgs();
  const current = currentPolicy();
  if (current === false) console.error('Invalid model-policy.json, using stock settings until an admin replaces the policy via PUT /routing');
  if (current !== null) return;
  const [provider, model] = (process.env.RF_MODEL ?? 'openrouter/' + stock.model).split(/\/(.*)/);
  if (provider !== 'openrouter') throw new Error('RF_MODEL must be an OpenRouter worker for the initial import');
  publishPolicy(mainOnly({ provider, model, thinking: process.env.RF_THINKING ?? stock.thinking }));
}

export function select(c: Context): Selection {
  const p = currentPolicy();
  if (p && stakes.includes(c.stakes)) return assign(p, c);
  return { stakes: c.stakes, status: 'invalid', weights: { main: 1 }, choice: 'main', probability: 1, config: stock };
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
