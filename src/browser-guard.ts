import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildRunAuthorityAndTask, recordStage2Cost, resolveLiveExecPolicyDecider } from './connections.ts';
import { evidence, includesApproval, loadExecPolicyConfig, stage1, type Decide, type Verdict } from './execpolicy.ts';
import { DESC_V, EXTRACTOR_V, REDACT_V, SAFE_METHODS, normalizeContentType, type SafeRequestProjection } from './extract.ts';
import { guardMode, knownRead, type GuardMode, type GuardProjection } from './guard-policy.ts';
import { logIndex } from './messages.ts';
import { parseJsonSafe, sanitizeUrl, scrubFreeTextSecretsDetailed } from './redact.ts';
import { hasCredentialEvidence } from './evidence-redaction.ts';
import type { Authority } from './series.ts';
import { logHeadSeq, type Entry, type Instance } from './store.ts';
import { key } from './system.ts';

export { guardMode, type GuardMode };

type Session = {
  sessionId: string; inst: Instance; run: number; site: string; catalogId: string; owner: string;
  mode: GuardMode; decide?: Decide; current: () => boolean; onFault?: () => void;
};
type Ticket = { id: string; remainingMs: number; request: GuardProjection };
type Action = 'allow' | 'deny';
const MAX_HOLD_MS = 2_000;
const MAX_CALLS = 512;
class Gone extends Error {}

// This channel can return only one bit of permission to the browser, for one pending id.
// No callbacks to a supplied URL, no retries of decisions and no service error bodies in logs.
async function exchange(endpoint: string, signal: AbortSignal, decision?: { id: string; action: Action }) {
  const response = await fetch(endpoint, {
    method: decision ? 'POST' : 'GET', redirect: 'error', signal,
    headers: { authorization: `Bearer ${process.env.RF_BROWSER_KEY}`, ...(decision && { 'content-type': 'application/json' }) },
    ...(decision && { body: JSON.stringify(decision) }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403, 404, 410].includes(response.status)) throw new Gone();
    throw new Error('guard unavailable');
  }
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const part of response.body) {
    if ((bytes += part.length) > (decision ? 1024 : 128 * 1024)) throw new Error('guard reply too large');
    parts.push(part);
  }
  const parsed = parseJsonSafe(Buffer.concat(parts).toString());
  if (!parsed.ok || parsed.dupKeys) throw new Error('bad guard reply');
  return parsed.value;
}

function supportedType(type: unknown, hasBody: boolean) {
  if (type === undefined) return true;
  if (typeof type !== 'string') return false;
  if (/^(?:application\/(?:json|x-www-form-urlencoded)|text\/plain)(?:;\s*charset=utf-8)?$/i.test(type)) return true;
  // The browser verifies nonempty +json bodies like JSON and offers the normalized type.
  // Keep the actual subtype for judgment, but not a redacted or data-like value.
  return hasBody && /^application\/[a-z0-9_.+-]{1,122}\+json$/.test(type) && normalizeContentType(type) === type;
}

// The browser is a trusted, authenticated producer. Still reject incomplete or legacy
// projections, and only forward the data needed by the classifier, not arbitrary headers,
// extra fields, a screenshot, request outcomes or later contents of the page.
function project(site: string, r: GuardProjection): { req: SafeRequestProjection; bodyPreview?: string } | undefined {
  if (r?.descV !== DESC_V || r.redactV !== REDACT_V || r.extractorV !== EXTRACTOR_V || r.surface !== 'browser' ||
      r.kind !== 'http' || r.live || !r.target || !('site' in r.target) || r.target.site !== site ||
      (r.scheme !== 'https' && r.scheme !== 'http') || !Number.isSafeInteger(r.seq) || r.seq < 1 ||
      r.bodyComplete !== true || r.decodeComplete !== true || r.reqOmitted || r.reqTrunc || r.dupKeys || r.logoutNav ||
      !['wire', 'x-http-method', 'x-http-method-override', 'x-method-override'].includes(r.methodSource) ||
      (r.methodSource === 'wire' && r.method !== r.effectiveMethod) ||
      r.hdrConflict || r.overrideInvalid || r.overrideDowngrade || !/^[A-Z]{3,16}$/.test(r.method) || !/^[A-Z]{3,16}$/.test(r.effectiveMethod) ||
      typeof r.isWrite !== 'boolean' || !Number.isSafeInteger(r.prefixBytes) || r.prefixBytes < 0 ||
      (r.declaredBytes !== undefined && r.declaredBytes !== r.prefixBytes) ||
      (!r.isWrite && (!SAFE_METHODS.has(r.method) || r.method !== r.effectiveMethod || r.methodSource !== 'wire' || r.hdr || r.prefixBytes)) ||
      r.completeness?.transport !== 'complete' || r.completeness.decode !== (r.prefixBytes ? 'complete' : 'none') ||
      r.completeness.extract !== (r.isWrite ? 'complete' : 'none') || !Array.isArray(r.actions) || r.actions.length !== Number(r.isWrite) ||
      r.actions.some(a => a?.coverage !== 'complete' || a.family !== 'rest' || a.op !== `rest:${r.effectiveMethod}`)) return;
  // A templated query can conceal the operation itself. Even a nominal GET may
  // have an effect. Do not let a classifier fill in a missing amount, target or verb.
  if (typeof r.authority !== 'string' || !r.authority || typeof r.path !== 'string' || !r.path.startsWith('/') ||
      r.url !== `${r.scheme}://${r.authority}${r.path}` || /[?#…]|\[redacted/i.test(r.url) ||
      hasCredentialEvidence(r.url) || sanitizeUrl(r.url).url !== r.url || !supportedType(r.reqType, r.prefixBytes > 0)) return;
  const preview = r.bodyPreview;
  if (r.prefixBytes) {
    if (typeof preview !== 'string' || !preview || Buffer.byteLength(preview) > 2048 || /…|\[redacted/i.test(preview)) return;
    const scrubbed = scrubFreeTextSecretsDetailed(preview);
    if (scrubbed.redactedUnquotedSpan || scrubbed.text !== preview || hasCredentialEvidence(preview)) return;
  } else if (preview !== undefined) return;
  const { descV, redactV, extractorV, seq, scheme, authority, path, url, method, effectiveMethod, methodSource, isWrite,
    reqType, declaredBytes, prefixBytes, bodyComplete, decodeComplete } = r;
  const { transport, decode, extract } = r.completeness;
  return {
    req: {
      descV, redactV, extractorV, surface: 'browser', target: { site }, seq, t: new Date().toISOString(), kind: 'http',
      scheme, authority, path, url, method, effectiveMethod, methodSource, isWrite, reqType, declaredBytes, prefixBytes,
      bodyComplete, decodeComplete, completeness: { transport, decode, extract },
      actions: r.actions.map(({ family, op, coverage }) => ({ family, op, coverage, resource: path })),
    },
    ...(prefixBytes && { bodyPreview: preview }),
  };
}

// The model may help identify a change. It cannot manufacture a human decision. A
// repeated *visible* change under the same authority needs reconciliation, not an
// implicit retry. These keys can refuse a replay; they must never grant permission.
function claimOf(s: Session, req: SafeRequestProjection, preview?: string) {
  // Not keyed by the list of live permissions. An unrelated edit (or session,
  // owner, login alias or verdict change) must not turn a retry into a first try.
  return createHmac('sha256', key('session.key')).update('browser-change-v1\0').update(JSON.stringify([
    s.inst.id, s.catalogId, req.effectiveMethod, req.url, preview,
  ])).digest('hex');
}
const claimIndexes = new WeakMap<readonly Entry[], { count: number; keys: Map<string, number> }>();
function claimed(log: readonly Entry[], claim: string) {
  const entries = logIndex(log).byOp.get('browser-guard') ?? [];
  let index = claimIndexes.get(log);
  if (!index || index.count > entries.length) claimIndexes.set(log, index = { count: 0, keys: new Map() });
  for (; index.count < entries.length; index.count++) {
    const entry = entries[index.count];
    if (entry.by === 'server' && typeof entry.claim === 'string') index.keys.set(entry.claim, entry.seq);
  }
  return index.keys.get(claim);
}

// A separate, bounded live pool: queued retrospective audits cannot consume its slots.
// Abort the wait as well as the model call. The authoritative deadline, including
// upload capture and both directions over the network, is enforced by the browser.
let busy = 0;
const waiters = new Set<() => void>();
function wakeNext() {
  waiters.values().next().value?.();
}
async function acquire(signal: AbortSignal, mode: GuardMode) {
  for (;;) {
    const capacity = loadExecPolicyConfig().decide?.maxInFlight ?? 4;
    if (signal.aborted) {
      // A released slot can outlive the waiter woken to take it.
      if (busy < capacity) wakeNext();
      return false;
    }
    // Observations can yield; they never join the queue or take the last
    // enforcement slot when more than one is configured.
    if (mode === 'observe' && (waiters.size || busy >= Math.max(1, capacity - 1))) return false;
    if (busy < capacity) {
      busy++;
      return true;
    }
    if (waiters.size >= 64) return false;
    await new Promise<void>(resolve => {
      const wake = () => {
        signal.removeEventListener('abort', wake);
        waiters.delete(wake);
        resolve();
      };
      waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}
function release() {
  busy--;
  wakeNext();
}

export function startGuard(s: Session): () => void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(s.sessionId)) throw new Error('invalid guard session');
  const endpoint = `${process.env.RF_BROWSER_URL ?? 'http://127.0.0.1:8797'}/sessions/${s.sessionId}/guard`;
  const controller = new AbortController();
  const life = controller.signal;
  const { inst, run, owner, site, catalogId, mode } = s;
  const lease = logIndex(inst.log).runs.get(run)?.[0]?.authority as Authority | undefined;
  let calls = 0;
  // The browser keeps each HTTP outcome. Record recurring local refusals at
  // powers of two, not an unbounded stream of synchronous change notifications.
  const counts = new Map<string, number>();
  function sample(reason: string) {
    const n = (counts.get(reason) ?? 0) + 1;
    counts.set(reason, n);
    return (n & (n - 1)) === 0 ? n : undefined;
  }
  function diagnostic(reason: 'review_error' | 'poll_error' | 'session_gone') {
    if (life.aborted || inst.hole) return;
    const occurrences = sample(reason);
    if (occurrences) try {
      inst.append('server', 'browser-guard', { run, site, sessionId: s.sessionId, mode, reason, occurrences });
    } catch { /* An unavailable audit cannot authorize dispatch. */ }
  }
  if (!lease || lease.version !== 1 || lease.owner !== owner || !lease.epoch) throw new Error('missing browser authority');
  const current = () => !life.aborted && !inst.hole && s.current() && guardMode(owner, catalogId) === mode;
  const snapshot = () => buildRunAuthorityAndTask(inst, {
    owner, run, site, epoch: lease.epoch, workspace: lease.workspace, autonomous: lease.autonomous, live: { site },
  });

  async function review({ id, request, remainingMs }: Ticket, start: number) {
    if (!/^[0-9a-f]{32}$/.test(id) || !Number.isInteger(remainingMs) || remainingMs <= 0 || remainingMs > MAX_HOLD_MS) return;
    const due = start + remainingMs;
    const signal = AbortSignal.any([life, AbortSignal.timeout(remainingMs)]);
    const late = () => signal.aborted || performance.now() >= due;
    const ms = () => Math.round(performance.now() - start);
    const seq = logHeadSeq(inst.log);
    let atModel: number | undefined, facts: ReturnType<typeof evidence> | undefined;
    const answer = (action: Action, reason: string, check?: () => boolean, claim?: string, approval?: Verdict['approval']) => {
      if (life.aborted || inst.hole) return;
      // The browser's HTTP record, not this attempt, is the source of dispatch status.
      // Claim before answering: a lost reply or crash must not cause a second submission.
      const recurring = action === 'deny' && atModel === undefined;
      const occurrences = recurring && sample(reason);
      if (reason !== 'known_read' && (!recurring || occurrences)) {
        if (claim && late()) return;
        const record = inst.append('server', 'browser-guard', {
          run, site, sessionId: s.sessionId, decisionId: id, atSeq: seq, mode, action, reason,
          elapsedMs: ms(), ...(atModel !== undefined && { queuedMs: atModel }), ...(facts && { evidence: facts }),
          ...(occurrences && { occurrences }), ...(claim && { claim }), ...(approval !== undefined && { approval }),
        }, { sync: Boolean(claim) });
        if (!record.seq) return;
      }
      // A durable append can take us past a rule expiry. Recheck at the last
      // possible point, including after synchronous log notifications.
      if (late() || !current() || (check && !check()) || late()) return;
      return exchange(endpoint, signal, { id, action });
    };
    if (!current()) return;
    const visible = project(catalogId, request);
    if (!visible) return answer('deny', 'uninspectable');
    const { req, bodyPreview } = visible;
    const first = stage1(req, { mode, decisionId: id });
    if (first.action === 'deny') return answer('deny', first.ruleId);
    const key = claimOf(s, req, bodyPreview);
    if (first.action === 'allow' && knownRead(catalogId, request)) {
      return claimed(inst.log, key) ? answer('deny', 'check_previous_attempt') : answer('allow', 'known_read');
    }
    if (calls >= MAX_CALLS) return answer('deny', 'session_limit');
    const cfg = loadExecPolicyConfig();
    const decide = s.decide ?? resolveLiveExecPolicyDecider();
    if (cfg.configError || !decide) return answer('deny', 'no_decider');
    const before = snapshot();
    const { authority } = before;
    facts = evidence(authority);
    if (authority.incomplete) return answer('deny', 'incomplete_authority');
    const original = JSON.stringify(before);
    const GUARD_COMMIT_HEADROOM_MS = 200;
    const effectiveHoldMs = remainingMs > GUARD_COMMIT_HEADROOM_MS ? remainingMs - GUARD_COMMIT_HEADROOM_MS : remainingMs;
    const modelBudget = Math.min(effectiveHoldMs, cfg.decide?.deadlineMs ?? MAX_HOLD_MS);
    const modelSignal = modelBudget < remainingMs ? AbortSignal.any([signal, AbortSignal.timeout(modelBudget)]) : signal;
    const expired = () => modelSignal.aborted || performance.now() - start >= modelBudget;
    const valid = () => !expired() && current() && loadExecPolicyConfig() === cfg &&
      (s.decide ?? resolveLiveExecPolicyDecider()) === decide && original === JSON.stringify(snapshot()) && !expired();
    if (!await acquire(modelSignal, mode)) return answer('deny', expired() ? 'timeout' : 'busy');
    let result;
    try {
      if (!valid()) return answer('deny', 'stale');
      if (calls >= MAX_CALLS) return answer('deny', 'session_limit');
      calls++;
      atModel = ms();
      result = await decide({ authority, task: before.task, ...visible, beforeDispatch: true, decisionId: id,
        ruleId: 'browser_pending', stage1Action: 'escalate' }, modelSignal, () => {
          if (!valid()) throw new Error('browser review no longer current');
        });
    } catch {
      return answer('deny', expired() ? 'timeout' : 'unavailable');
    } finally {
      release();
    }
    if (!inst.hole) recordStage2Cost(inst, result, { run, person: owner });
    if (expired()) return answer('deny', 'timeout');
    if (result.action !== 'allow') return answer('deny', 'not_allowed');
    if (!valid()) return answer('deny', 'stale');
    const previous = claimed(inst.log, key);
    if (result.effect === 'read') {
      if (previous) return answer('deny', 'check_previous_attempt');
      if (result.approval !== undefined) return answer('deny', 'conflicting_effect');
      return answer('allow', 'read', valid);
    }
    if (result.effect !== 'change') return answer('deny', 'unknown_effect');
    if (!includesApproval(authority, result.approval)) return answer('deny', 'no_approval');
    // Only an identified new one-off sign-off *after* the recorded attempt
    // can authorize an identical change again. Repeat-rule edits cannot.
    if (previous && (typeof result.approval !== 'number' || result.approval <= previous))
      return answer('deny', 'check_previous_attempt');
    return answer('allow', 'change', valid, mode === 'enforce' ? key : undefined, result.approval);
  }

  async function runPoll() {
    const pending = new Set<Promise<unknown>>();
    while (!life.aborted) {
      try {
        while (pending.size > 56 && !life.aborted) await Promise.race(pending);
        if (!current()) return;
        const packet = await exchange(endpoint, AbortSignal.any([life, AbortSignal.timeout(12_000)]));
        const start = performance.now();
        const requests = (packet as { requests?: Ticket[] })?.requests;
        if (!Array.isArray(requests) || requests.length > 8) throw new Error('invalid guard batch');
        for (const ticket of requests) {
          // A lost reply is not a reason to resubmit a release. The session expires its own holds.
          const task = review(ticket, start).catch(() => diagnostic('review_error')).finally(() => pending.delete(task));
          pending.add(task);
        }
        if (!requests.length) await sleep(25, undefined, { signal: life });
      } catch (e) {
        if (e instanceof Gone) {
          diagnostic('session_gone');
          if (!life.aborted) {
            controller.abort();
            s.onFault?.();
          }
          return;
        }
        diagnostic('poll_error');
        if (!life.aborted) await sleep(150, undefined, { signal: life }).catch(() => {});
      }
    }
  }
  void runPoll();
  return () => controller.abort();
}
