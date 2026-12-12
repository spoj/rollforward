import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { model, provider } from './connections/openrouter.ts';
import { fileView, rfDir, replaceFile, touchView } from './system.ts';

// The built-in global choice always means Pi's existing deployment settings, including future environment changes.
export type Stakes = 'low' | 'standard' | 'critical';
export type Kind = 'scheduled' | 'interactive' | 'repair';
export type Config = { provider: 'openrouter'; model: string; thinking: string };
type Row = { seriesId: string; stakes: Stakes; kind: Kind; weights: Record<string, number> };
export type Policy = {
  version: string; effectiveAt: string; expiresAt: string;
  series: Record<string, { epoch: number; stakes: Stakes }>;
  configs: Record<string, Config>;
  rows: Row[];
};
const stakes = ['low', 'standard', 'critical'];
const kinds = ['scheduled', 'interactive', 'repair'];
const id = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(v);
const object = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v: object, keys: string[]) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const key = (series: string, tier: Stakes, kind: Kind) => [series, tier, kind].join('/');

export function runKind(cause: { op: string; schedule?: unknown; immediate?: unknown; recovery?: unknown }): Kind {
  if (cause.op !== 'wake') return 'interactive';
  if (cause.recovery) return 'repair';
  return cause.schedule && !cause.immediate ? 'scheduled' : 'interactive';
}

const utc = (v: string) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === (v.includes('.') ? v : v.slice(0, -1) + '.000Z');

// Validate at publication and again at read time. Never silently clamp a thinking level or guess a provider.
export function compilePolicy(p: Policy) {
  if (!fields(p, ['version', 'effectiveAt', 'expiresAt', 'series', 'configs', 'rows']) || !id(p.version)
    || !utc(p.effectiveAt) || !utc(p.expiresAt) || Date.parse(p.expiresAt) <= Date.parse(p.effectiveAt)
    || !object(p.series) || !object(p.configs) || !Array.isArray(p.rows)) throw new Error('invalid routing policy');
  const configs = Object.entries(p.configs), unique = new Set<string>();
  if (configs.length > 32) throw new Error('expected at most 32 configurations');
  for (const [k, c] of configs) {
    if (k === 'global' || !id(k) || !fields(c, ['provider', 'model', 'thinking']) || c.provider !== 'openrouter'
      || typeof c.model !== 'string' || c.model.endsWith(':batch') || !Object.hasOwn(OPENROUTER_MODELS, c.model)
      || !getSupportedThinkingLevels(OPENROUTER_MODELS[c.model as keyof typeof OPENROUTER_MODELS]).some(l => l === c.thinking))
      throw new Error('unsupported model or thinking level');
    const pair = c.model + ':' + c.thinking;
    if (unique.has(pair)) throw new Error('duplicate configuration');
    unique.add(pair);
  }
  if (Object.keys(p.series).length > 256) throw new Error('expected at most 256 series');
  for (const [s, v] of Object.entries(p.series)) {
    if (!id(s) || !fields(v, ['epoch', 'stakes']) || !Number.isSafeInteger(v.epoch) || v.epoch < 1 || !stakes.includes(v.stakes))
      throw new Error('invalid series');
  }
  const rows: Record<string, Row> = Object.create(null);
  for (const r of p.rows) {
    if (!fields(r, ['seriesId', 'stakes', 'kind', 'weights']) || typeof r.seriesId !== 'string'
      || !(r.seriesId === '*' || Object.hasOwn(p.series, r.seriesId)) || !stakes.includes(r.stakes) || !kinds.includes(r.kind)
      || (r.seriesId !== '*' && p.series[r.seriesId].stakes !== r.stakes) || !object(r.weights)) throw new Error('invalid row');
    const name = key(r.seriesId, r.stakes, r.kind);
    if (rows[name]) throw new Error('duplicate row');
    let sum = 0;
    for (const [k, w] of Object.entries(r.weights)) {
      if ((k !== 'global' && !Object.hasOwn(p.configs, k)) || !Number.isFinite(w) || w < 0 || w > 1) throw new Error('invalid weight');
      sum += w;
    }
    if (Math.abs(sum - 1) > 1e-9) throw new Error('weights must sum to one');
    if ((r.kind === 'repair' || r.stakes === 'critical') && r.weights.global !== 1)
      throw new Error('critical and repair runs use global');
    rows[name] = r;
  }
  return { policy: p, version: p.version, effective: Date.parse(p.effectiveAt), expires: Date.parse(p.expiresAt), series: p.series, configs: p.configs, rows,
    hash: createHash('sha256').update(JSON.stringify(p)).digest('hex') };
}

export type Context = { series: string; epoch: number; kind: Kind; instance: string; run: number; at: string };
export const defaultRow = { global: 1 } as const;
type Compiled = ReturnType<typeof compilePolicy>;
export type Selection = {
  status: 'default' | 'invalid' | 'outside-pilot' | 'future' | 'expired' | 'no-row' | 'protected' | 'assigned';
  version?: string; hash?: string; stakes?: Stakes; row?: string; draw?: number;
  weights: Record<string, number>; choice: string; probability: number; config?: Config;
};
const globalChoice = (status: Selection['status']): Selection => ({ status, weights: defaultRow, choice: 'global', probability: 1 });

// A single draw per admitted run. Ineligible runs retain their actual probability one even when a study row exists.
export function assign(p: Compiled, c: Context, eligible: boolean): Selection {
  const pilot = Object.hasOwn(p.series, c.series) && p.series[c.series];
  if (!pilot || pilot.epoch !== c.epoch) return globalChoice('outside-pilot');
  const meta = { version: p.version, hash: p.hash, stakes: pilot.stakes };
  if (Date.parse(c.at) < p.effective) return { ...meta, ...globalChoice('future') };
  if (Date.parse(c.at) >= p.expires) return { ...meta, ...globalChoice('expired') };
  if (!eligible || pilot.stakes === 'critical' || c.kind === 'repair') return { ...meta, ...globalChoice('protected') };
  const r = p.rows[key(c.series, pilot.stakes, c.kind)] ?? p.rows[key('*', pilot.stakes, c.kind)];
  if (!r) return { ...meta, ...globalChoice('no-row') };
  const u = createHash('sha256').update(JSON.stringify([p.hash, c.instance, c.run, c.at])).digest().readUIntBE(0, 6) / 2 ** 48;
  let cumulative = 0, choice = '';
  for (const [k, w] of Object.entries(r.weights)) {
    if (w === 0) continue;
    choice = k;
    cumulative += w;
    if (u < cumulative) break;
  }
  return { ...meta, status: 'assigned', row: r.seriesId, draw: u, weights: r.weights, choice, probability: r.weights[choice],
    ...(choice !== 'global' && { config: p.configs[choice] }) };
}

const path = () => join(rfDir(), 'routing.json');
const LIMIT = 2 ** 20;
export function currentPolicy(): Compiled | null | false {
  try {
    const file = path();
    return fileView<Compiled | null | false>(file, () => {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st) return null;
      if (!st.isFile() || st.size > LIMIT) return false;
      try {
        const p = JSON.parse(readFileSync(file, 'utf8'));
        return p === null ? null : compilePolicy(p);
      } catch { return false; }
    }, 'routing.json');
  } catch { return false; }
}

export function publishPolicy(policy: Policy | null, check: (series: string, epoch: number) => void) {
  const data = JSON.stringify(policy);
  if (Buffer.byteLength(data) > LIMIT) throw new Error('routing policy too large');
  if (policy !== null) {
    compilePolicy(policy);
    for (const [s, v] of Object.entries(policy.series)) check(s, v.epoch);
  }
  const file = path();
  replaceFile(file, data, true);
  touchView(file);
}

export function select(c: Context, eligible: () => boolean): Selection {
  try {
    const p = currentPolicy();
    if (p === null) return globalChoice('default');
    if (p === false) return globalChoice('invalid');
    return assign(p, c, eligible());
  } catch { return globalChoice('invalid'); }
}

export const globalConfig = () => ({ provider, model, thinking: process.env.RF_THINKING ?? 'high' });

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
