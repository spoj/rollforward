import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Entry } from './store.ts';
import { appendLine, dropTornLine, rfDir } from './system.ts';
import { model, provider } from './connections/openrouter.ts';
import { runKind, shadow } from './route-shadow.ts';

// This journal is outside the agent's view, the instance log and the change stream. Never let a sampling or disk error
// interrupt scheduling, a provider call or a commit. Only project explicitly selected fields; never stringify a whole entry.
let current = '', warnAfter = 0;
export function diagnostic(f: () => void) {
  if (!rfDir() || process.env.RF_OBSERVATIONS === 'off') return;
  try { f(); } catch {
    if (Date.now() >= warnAfter) {
      console.warn('RF observation dropped; check diagnostic storage and configuration');
      warnAfter = Date.now() + 60_000;
    }
  }
}

export function observe(build: () => Record<string, unknown>) {
  diagnostic(() => {
    const at = new Date().toISOString(), dir = join(rfDir(), 'observations'), file = join(dir, at.slice(0, 10) + '.jsonl');
    const line = JSON.stringify({ v: 1, at, ...build() });
    if (line.length > 16384) throw new Error('oversize observation');
    if (file !== current) {
      mkdirSync(dir, { mode: 0o700, recursive: true });
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!lstatSync(dir).isDirectory() || (st && !st.isFile())) throw new Error('invalid observation path');
      dropTornLine(file);
      current = file;
    }
    appendLine(file, line, 0o600);
  });
}

const slug = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9._~:/+-]{1,160}$/.test(s) ? s : undefined;
type Worker = { inst: { id: string; seriesId: string; log: Entry[] }; n: number };
const ref = (a: Worker) => ({ series: a.inst.seriesId, instance: a.inst.id, run: a.n });
function usage() {
  return { turns: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, reasoningReports: 0 };
}
type Counts = ReturnType<typeof usage>;
type Sample = { start: Entry; offset: number; configs: Map<string, Counts> };
const samples = new WeakMap<Worker, Sample>();

export function runStarted(a: Worker, start: Entry, cause: Entry, epoch: number) {
  observe(() => {
    samples.set(a, { start, offset: a.inst.log.length, configs: new Map() });
    const kind = runKind(cause), ctx = { ...ref(a), epoch, kind, at: start.at };
    const baseline = { provider: slug(provider), model: slug(model), thinking: slug(process.env.RF_THINKING ?? 'high') };
    return {
      event: 'decision', ...ctx, startSeq: start.seq, trigger: cause.op, causeSeq: cause.seq, queuedMs: start.queuedMs,
      schedule: slug(cause.schedule), retryOf: kind === 'repair' ? (cause.recovery as { run: number }).run : undefined,
      baseline, probability: 1, shadow: shadow(ctx),
    };
  });
}

// Pi assistant turns only. Auxiliary calls the worker makes through the proxy aren't changes to the worker's configuration.
export function assistantTurn(a: Worker, m: AssistantMessage) {
  diagnostic(() => {
    const s = samples.get(a);
    if (!s) return;
    let key = JSON.stringify({ provider: slug(m.provider), model: slug(m.model), responseModel: slug(m.responseModel),
      thinking: slug(m.thinkingLevel), providerThinking: slug(m.providerThinkingLevel) });
    if (!s.configs.has(key) && s.configs.size >= 8) key = '{"other":true}';
    const totals = s.configs.get(key) ?? usage();
    s.configs.set(key, totals);
    totals.turns++;
    if (m.stopReason === 'error' || m.stopReason === 'aborted') totals.errors++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) {
      const n = m.usage?.[k];
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
        totals[k] += n;
        if (k === 'reasoning') totals.reasoningReports++;
      }
    }
  });
}

export function runFinished(a: Worker, done: Entry) {
  observe(() => {
    const s = samples.get(a);
    samples.delete(a);
    if (!s) return { event: 'unpaired', ...ref(a), endSeq: done.seq };
    const counts: Record<string, number> = Object.create(null);
    // Only this run's new entries. Do not parse working files or reread the history.
    const log = a.inst.log;
    for (let i = s.offset; i < log.length; i++) {
      const e = log[i];
      if (e.seq >= done.seq) break;
      if (e.run !== a.n) continue;
      if (['send', 'point', 'item', 'remove', 'comment', 'delivered', 'browser', 'shot', 'expired', 'commit', 'outcome'].includes(e.op))
        counts[e.op] = (counts[e.op] ?? 0) + 1;
      if (e.op === 'call' && e.name !== 'openrouter' && e.name !== 'exa') {
        counts.calls = (counts.calls ?? 0) + 1;
        if (e.isWrite) counts.writes = (counts.writes ?? 0) + 1;
      }
    }
    return {
      event: 'result', ...ref(a), startedAt: s.start.at, startSeq: s.start.seq, endSeq: done.seq,
      durationMs: Date.parse(done.at) - Date.parse(s.start.at), costUsd: done.cost, estimated: !!done.estimated,
      outcome: done.oom ? 'oom' : done.error ? 'error' : done.aborted ? 'aborted' : 'done', counts,
      actual: Array.from(s.configs, ([key, totals]) => ({ ...JSON.parse(key), ...totals })),
    };
  });
}

// Count only the evidence actually passed to the decider. Absence of context differs from an empty context.
export function evidence(a?: import('./execpolicy.ts').AuthorityContext) {
  return a && { autonomous: a.autonomous, instructions: a.ownerInstructions.length, approvals: a.signedProposals.length };
}

export function judgement(v?: import('./execpolicy.ts').Verdict) {
  if (!v) return undefined;
  const status = v.reason === 'stage2_error' ? 'error' : v.reason === 'no_decider' ? 'unavailable' : v.action;
  return { status, model: slug(v.model), pAllow: v.pAllow, confidence: v.confidence, costUsd: v.cost };
}
