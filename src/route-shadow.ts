import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import { fileView, rfDir } from './system.ts';

// The shadow reader never sets Pi's model. Only series explicitly listed for the current ownership epoch participate.
export type Stakes = 'low' | 'standard' | 'critical';
export type Kind = 'scheduled' | 'interactive' | 'repair';
export type Config = { provider: 'openrouter'; model: string; thinking: string };
type Row = { seriesId: string; stakes: Stakes; kind: Kind; weights: Record<string, number> };
export type Policy = {
  version: string; effectiveAt: string;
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
  if ((cause.recovery as { reason?: string })?.reason === 'oom') return 'repair';
  return cause.schedule && !cause.immediate ? 'scheduled' : 'interactive';
}

// Validate at publication and again at read time. Never silently clamp a thinking level or guess a provider.
export function compilePolicy(p: Policy) {
  if (!fields(p, ['version', 'effectiveAt', 'series', 'configs', 'rows']) || !id(p.version)
    || typeof p.effectiveAt !== 'string' || !p.effectiveAt.endsWith('Z') || !Number.isFinite(Date.parse(p.effectiveAt))
    || !object(p.series) || !object(p.configs) || !Array.isArray(p.rows)) throw new Error('invalid shadow policy');
  const configs = Object.entries(p.configs), unique = new Set<string>();
  if (!configs.length || configs.length > 32) throw new Error('expected 1–32 configurations');
  for (const [k, c] of configs) {
    if (!id(k) || !fields(c, ['provider', 'model', 'thinking']) || c.provider !== 'openrouter'
      || typeof c.model !== 'string' || !Object.hasOwn(OPENROUTER_MODELS, c.model)
      || !getSupportedThinkingLevels(OPENROUTER_MODELS[c.model as keyof typeof OPENROUTER_MODELS]).some(l => l === c.thinking))
      throw new Error('unsupported model or thinking level');
    const pair = c.model + ':' + c.thinking;
    if (unique.has(pair)) throw new Error('duplicate configuration');
    unique.add(pair);
  }
  for (const [s, v] of Object.entries(p.series)) {
    if (!id(s) || !fields(v, ['epoch', 'stakes']) || !Number.isSafeInteger(v.epoch) || v.epoch < 1 || !stakes.includes(v.stakes))
      throw new Error('invalid series');
  }
  const rows: Record<string, Row> = Object.create(null);
  for (const r of p.rows) {
    if (!fields(r, ['seriesId', 'stakes', 'kind', 'weights']) || typeof r.seriesId !== 'string'
      || !(r.seriesId === '*' || Object.hasOwn(p.series, r.seriesId)) || !stakes.includes(r.stakes) || !kinds.includes(r.kind)
      || !object(r.weights)) throw new Error('invalid row');
    const name = key(r.seriesId, r.stakes, r.kind);
    if (rows[name]) throw new Error('duplicate row');
    let sum = 0;
    for (const [k, w] of Object.entries(r.weights)) {
      if (!Object.hasOwn(p.configs, k) || !Number.isFinite(w) || w < 0 || w > 1) throw new Error('invalid weight');
      sum += w;
    }
    if (Math.abs(sum - 1) > 1e-9) throw new Error('weights must sum to one');
    rows[name] = r;
  }
  return { version: p.version, effective: Date.parse(p.effectiveAt), series: p.series, configs: p.configs, rows,
    hash: createHash('sha256').update(JSON.stringify(p)).digest('hex') };
}

export type Context = { series: string; epoch: number; kind: Kind; instance: string; run: number; at: string };
export function propose(p: ReturnType<typeof compilePolicy>, c: Context) {
  const pilot = Object.hasOwn(p.series, c.series) && p.series[c.series];
  if (!pilot || pilot.epoch !== c.epoch) return { status: 'outside-pilot' };
  const meta = { version: p.version, hash: p.hash, stakes: pilot.stakes };
  if (Date.parse(c.at) < p.effective) return { ...meta, status: 'future' };
  const r = p.rows[key(c.series, pilot.stakes, c.kind)] ?? p.rows[key('*', pilot.stakes, c.kind)];
  if (!r) return { ...meta, status: 'no-row' };
  // A repeatable draw for comparisons and offline replay. No use of the worker's random stream.
  const u = createHash('sha256').update(JSON.stringify([p.hash, c.instance, c.run, c.at])).digest().readUIntBE(0, 6) / 2 ** 48;
  let cumulative = 0, choice = '';
  for (const [k, w] of Object.entries(r.weights)) {
    if (w === 0) continue;
    choice = k;
    cumulative += w;
    if (u < cumulative) break;
  }
  return { ...meta, status: 'shadow', row: r.seriesId, weights: r.weights, choice, proposed: p.configs[choice] };
}

export function shadow(c: Context) {
  try {
    const path = join(rfDir(), 'routing-shadow.json');
    const p = fileView(path, () => {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) return null;
      if (!st.isFile() || st.size > 2 ** 20) return false;
      try { return compilePolicy(JSON.parse(readFileSync(path, 'utf8'))); }
      catch { return false; }
    }, 'routing-shadow.json');
    return p === null ? { status: 'global' } : p === false ? { status: 'invalid' } : propose(p, c);
  } catch { return { status: 'invalid' }; }
}
