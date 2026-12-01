import type { IncomingHttpHeaders } from 'node:http';
import { calculateCost } from '@earendil-works/pi-ai/models';
import { OPENROUTER_CLASSIFIER_MODELS, OPENROUTER_IMAGE_MODELS, OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import { HttpError } from '../store.ts';
import { sanitizePath } from '../shared/redact.ts';
import type { Request } from '../connections.ts';

// OpenRouter, any model and any request, with the server's key or its runner's own, one of the server's own connections
// (connections.ts): Pi's own calls to its model go through it too. Whatever body a request carries, by any method to any path, is
// a JSON object, which goes on asking only for providers that don't collect its data.
export const name = 'openrouter', host = 'openrouter.ai', key = 'OPENROUTER_API_KEY';
// The model runs and the shared website check use, RF_MODEL.
export const [provider, model] = (process.env.RF_MODEL ?? 'openrouter/anthropic/claude-opus-5.5').split(/\/(.*)/);

// The JSON object a check's answer holds: some models fence it in ```json despite response_format, which JSON.parse refuses.
export function answer(content: string) {
  return JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
}

// Cap per-request output reservation so concurrent runs don't hit 402 credit-reservation collisions (e.g. Pi's 128k default).
export const DEFAULT_MAX_TOKENS_CAP = 65_536;
export function maxTokensCap(): number {
  const raw = process.env.RF_OPENROUTER_MAX_TOKENS?.trim();
  if (!raw) return DEFAULT_MAX_TOKENS_CAP;
  if (raw === '0') return 0;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_TOKENS_CAP;
}

export function check({ method, url, json, body }: Request): unknown {
  if (!body?.length) return undefined;
  if (typeof json !== 'object' || json === null) throw new HttpError(403, `${method} ${sanitizePath(url.pathname)}: its body is a JSON object, sent as application/json, which goes on asking only for providers that don't collect its data`);
  const out: Record<string, unknown> = { ...json, provider: { ...json.provider, data_collection: 'deny' } };
  const cap = maxTokensCap();
  if (cap) {
    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens'] as const) {
      if (typeof out[field] === 'number' && out[field] > cap) out[field] = cap;
    }
  }
  return out;
}

// Every answer's usage has its cost, as Responses' has it in its response.
export const cost = (j: any): number | undefined => {
  const c = j?.usage?.cost ?? j?.response?.usage?.cost;
  return typeof c === 'number' && Number.isFinite(c) ? c : undefined;
};

export function generationId(headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>, events: any[]): string | undefined {
  const h = headers['x-generation-id'];
  return [typeof h === 'string' ? h : h?.[0], ...events.map(e => e?.id ?? e?.response?.id ?? e?.request_id)]
    .find((id): id is string => typeof id === 'string' && /^gen-[\w-]+$/.test(id));
}

// Fallback when neither the answer's usage nor /api/v1/generation yielded a charged cost.
export const RETRY_429_DELAYS_MS = [3000, 6000, 12000, 20000, 30000];
export const RETRY_429_MAX_DELAY_MS = 60_000;

export function parseRetryAfterMs(header: string | string[] | null | undefined, now = Date.now()): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs)) return Math.max(0, Math.ceil(secs * 1000));
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, at - now);
  return undefined;
}

export function retryDelayMs(
  attempt: number,
  retryAfter?: string | string[] | null,
  opts: { delaysMs?: readonly number[]; maxDelayMs?: number; jitterMs?: number; random?: () => number; now?: number } = {},
): number | undefined {
  const delays = opts.delaysMs ?? RETRY_429_DELAYS_MS;
  if (attempt < 0 || attempt >= delays.length) return undefined;
  const maxDelay = opts.maxDelayMs ?? RETRY_429_MAX_DELAY_MS;
  const parsed = parseRetryAfterMs(retryAfter, opts.now);
  if (parsed !== undefined) return parsed <= maxDelay ? parsed : undefined;
  const jitter = Math.floor((opts.random ?? Math.random)() * (opts.jitterMs ?? 1500));
  return Math.min(maxDelay, delays[attempt] + jitter);
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(t); resolve(false); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function estimate(path: string, reqJson: any, events: any[], bytes: number): number {
  const slug = typeof reqJson?.model === 'string' ? reqJson.model : model;
  if (path.endsWith('/embeddings')) {
    const u = events.findLast(e => e?.usage)?.usage;
    const tokens = typeof u?.prompt_tokens === 'number' ? u.prompt_tokens : typeof u?.total_tokens === 'number' ? u.total_tokens
      : Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(reqJson?.input ?? '')) / 4));
    return +(tokens * 0.1 / 1_000_000).toFixed(6);
  }
  if (path.endsWith('/audio/speech')) {
    const chars = typeof reqJson?.input === 'string' ? reqJson.input.length : bytes;
    return +(Math.max(1, chars) * 0.015 / 1000).toFixed(6);
  }
  let hasInput = false, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, outChars = 0;
  for (const e of events) {
    const u = e?.usage ?? e?.response?.usage ?? e?.message?.usage;
    if (u && typeof u === 'object') {
      const cr = u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens;
      const cw = u.cache_creation_input_tokens ?? u.prompt_tokens_details?.cache_write_tokens ?? u.input_tokens_details?.cache_write_tokens;
      const cw1 = u.cache_creation?.ephemeral_1h_input_tokens;
      if (typeof cr === 'number') cacheRead = Math.max(cacheRead, cr);
      if (typeof cw === 'number') cacheWrite = Math.max(cacheWrite, cw);
      if (typeof cw1 === 'number') cacheWrite1h = Math.max(cacheWrite1h, cw1);
      if (typeof u.prompt_tokens === 'number') {
        hasInput = true;
        input = Math.max(0, u.prompt_tokens - (u.prompt_tokens_details?.cached_tokens ?? 0) - (u.prompt_tokens_details?.cache_write_tokens ?? 0));
      } else if (typeof u.input_tokens === 'number') {
        if (u.input_tokens > 0 || cacheRead > 0 || cacheWrite > 0) hasInput = true;
        input = u.input_tokens_details
          ? Math.max(0, u.input_tokens - (u.input_tokens_details.cached_tokens ?? 0) - (u.input_tokens_details.cache_write_tokens ?? 0))
          : Math.max(input, u.input_tokens);
      }
      const out = u.output_tokens ?? u.completion_tokens;
      if (typeof out === 'number') output = Math.max(output, out);
    }
    const delta = e?.delta?.text ?? e?.delta?.partial_json ?? e?.choices?.[0]?.delta?.content ?? e?.delta;
    outChars += e?.output_chars ?? (typeof delta === 'string' ? delta.length : 0);
  }
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  if (path.endsWith('/images')) {
    const img = OPENROUTER_IMAGE_MODELS[slug as keyof typeof OPENROUTER_IMAGE_MODELS];
    if (img && (hasInput || output > 0)) return +calculateCost(img as any, { input, output, cacheRead, cacheWrite, totalTokens: input + output, cost: { ...zero } }).total.toFixed(6);
    const count = typeof reqJson?.n === 'number' && reqJson.n > 0 ? reqJson.n : 1;
    return +(0.04 * count).toFixed(6);
  }
  if (!hasInput) input = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(reqJson ?? {})) / 4));
  if (!output && (outChars || bytes)) output = Math.max(1, Math.ceil((outChars || bytes) / 4));
  const m = OPENROUTER_MODELS[slug as keyof typeof OPENROUTER_MODELS]
    ?? OPENROUTER_CLASSIFIER_MODELS[slug as keyof typeof OPENROUTER_CLASSIFIER_MODELS]
    ?? OPENROUTER_MODELS[model as keyof typeof OPENROUTER_MODELS]
    ?? { cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } };
  return +calculateCost(m as any, { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, ...(cacheWrite1h && { cacheWrite1h }), cost: { ...zero } }).total.toFixed(6);
}
