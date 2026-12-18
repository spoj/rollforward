import { needs } from '../auth.ts';
import { graphScopesAvailable } from './graph.ts';
import { HttpError } from '../store.ts';
import { scanJsonDuplicateKeys, scrubFreeTextSecrets, sanitizePath } from '../shared/redact.ts';
import type { Verdict } from '../execpolicy.ts';

// A draft's destinations are evidence, not authority. Do not put IDs, revision, display names or free text on the wire to the judge.
export type GraphDraftSendFacts = Readonly<{
  kind: 'graph_draft_send';
  from: string;
  sender: string;
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  replyTo: readonly string[];
}>;

// Explicit, server-side opt-in for one series and its named owner (no wildcards or implicit admin exemption).
export function graphDraftTrial(series: string, owner: string): boolean {
  return !!series && !!owner && process.env.RF_EXECPOLICY_GRAPH_DRAFT_SEND_TRIAL?.trim() === `${series}:${owner}`;
}

// Identify mailbox send variants for the trial. Graph still runs its own access checks; unsupported variants do not get a read plan.
export function isGraphDraftSend(path: string): boolean {
  try {
    const [, version, resource, part, sub, ...rest] = path.split('/').map(s => decodeURIComponent(s).toLowerCase());
    if (version !== 'v1.0' && version !== 'beta') return false;
    const collection = resource === 'me' ? part : resource === 'users' ? sub : undefined;
    return /^(?:messages|mailfolders)(?:\(|$)/.test(collection ?? '') &&
      [part, sub, ...rest].at(-1)?.replace(/\(.*$/, '').split('.').at(-1) === 'send';
  } catch { return false; }
}

export function graphDraftScopesAvailable(scopes: readonly string[] | undefined, shared: boolean): boolean {
  return graphScopesAvailable(scopes, shared
    ? ['Mail.Read', 'Mail.Send', 'Mail.Read.Shared', 'Mail.Send.Shared']
    : ['Mail.Read', 'Mail.Send']);
}

const MAX_DRAFT_REVIEW_MS = 2000;
export const graphDraftDeadline = (started: number, configuredMs?: number) => started + Math.min(MAX_DRAFT_REVIEW_MS, configuredMs ?? MAX_DRAFT_REVIEW_MS);
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_FACT_BYTES = 4 * 1024;
const MAX_ADDRESSES = 40;
const MAX_IN_FLIGHT = 4;
const SELECT = 'id,changeKey,isDraft,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo';
const SAFE_SEND_HEADERS = new Set(['host', 'authorization', 'connection', 'content-length', 'content-type',
  'accept', 'accept-encoding', 'accept-language', 'user-agent', 'sec-fetch-mode', 'prefer']);
let inFlight = 0;

class DraftRefusal extends Error {}
const unavailable = () => new DraftRefusal('draft_evidence_unavailable');

// Strict subset of plain SMTP addresses. Drop names and unsafe values rather than silently clipping or replacing parts of addresses.
const SMTP = /^[a-z0-9_+\-]+(?:\.[a-z0-9_+\-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
function smtp(value: unknown, bearer: string): string {
  if (typeof value !== 'string' || value.length > 254 || value.indexOf('@') > 64 || value.trim() !== value || !SMTP.test(value) ||
      scrubFreeTextSecrets(value) !== value || sanitizePath(value.split('@', 1)[0]) !== value.split('@', 1)[0] ||
      (bearer.length >= 8 && value.includes(bearer))) throw unavailable();
  return value;
}

async function selectedMessage(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  let eof = false;
  try {
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
        Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw unavailable();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) { eof = true; break; }
      if ((size += value.byteLength) > MAX_RESPONSE_BYTES) throw unavailable();
      chunks.push(value);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    if (scanJsonDuplicateKeys(text)) throw unavailable();
    return JSON.parse(text);
  } finally {
    if (!eof) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type DraftCheck = {
  pathname: string;
  search: string;
  method: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  hasBody: boolean;
  offer: string;
  runner: string;
  base: string;
  authorize: (checkpoint: () => void) => Promise<string>;
  deadline: number;
  signal: AbortSignal;
  // Checks current limits, liveness, mode, connection and login generation against this pending send.
  checkpoint: () => void;
  authorityCurrent: () => boolean;
  authorizedChange: (v: Verdict) => boolean;
};

function readPlan(o: DraftCheck) {
  const unsupported = () => new DraftRefusal('draft_evidence_unsupported');
  const m = /^\/(v1\.0|beta)\/(me|users\/([^/]+))\/messages\/([a-z0-9_+=-]{1,1024})\/(?:microsoft\.graph\.)?send$/i.exec(o.pathname);
  if (!m || o.method !== 'POST' || o.search || o.hasBody || Object.keys(o.headers).some(h => !SAFE_SEND_HEADERS.has(h))) throw unsupported();
  const [, version, , mailbox, id] = m;
  const box = smtp(mailbox ? decodeURIComponent(mailbox) : o.runner, '').toLowerCase();
  if (o.offer !== `m365:mail:${box}`) throw unsupported();
  try {
    needs('Mail.Read', 'read mail');
    if (box !== o.runner) needs('Mail.Read.Shared', 'read shared mailboxes');
  } catch { throw unavailable(); }
  const prefer = o.headers.prefer;
  if (prefer !== undefined && (typeof prefer !== 'string' || !/^IdType="ImmutableId"$/i.test(prefer))) throw unsupported();
  // Only two literal path templates; parameters validated as single names above. No request query, arbitrary header or response link.
  const resource = mailbox ? `/users/${mailbox}` : '/me';
  const target = `${o.base}/${version}${resource}/messages/${id}?$select=${SELECT}`;
  const headers = { accept: 'application/json', 'cache-control': 'no-cache', ...(prefer !== undefined && { prefer: 'IdType="ImmutableId"' }) };
  return { target, headers, id, box };
}

async function snapshot(plan: ReturnType<typeof readPlan>, authorization: string, signal: AbortSignal, check: () => void) {
  const response = await fetch(plan.target, { method: 'GET', headers: { ...plan.headers, authorization }, redirect: 'error', signal });
  const j = await selectedMessage(response);
  check();
  if (!j || j.id !== plan.id || j.isDraft !== true || typeof j.changeKey !== 'string' ||
      !j.changeKey.length || j.changeKey.length > 1024 || Object.keys(j).some(k => /@odata\.nextlink$/i.test(k))) throw unavailable();
  const revision: string = j.changeKey;
  let count = 0;
  const bearer = authorization.slice('Bearer '.length);
  const addr = (r: any) => smtp(r?.emailAddress?.address, bearer);
  const list = (arr: unknown) => {
    if (!Array.isArray(arr) || (count += arr.length) > MAX_ADDRESSES) throw unavailable();
    return Object.freeze(arr.map(addr));
  };
  const from = addr(j.from), sender = addr(j.sender);
  // Graph's hard mail boundary applies to stored drafts too; no inference about absent or mismatched fields.
  if (from.toLowerCase() !== plan.box || sender.toLowerCase() !== plan.box) throw unavailable();
  const facts: GraphDraftSendFacts = Object.freeze({
    kind: 'graph_draft_send', from, sender, to: list(j.toRecipients), cc: list(j.ccRecipients),
    bcc: list(j.bccRecipients), replyTo: list(j.replyTo),
  });
  const exact = JSON.stringify(facts);
  if ((!facts.to.length && !facts.cc.length && !facts.bcc.length) || Buffer.byteLength(exact) > MAX_FACT_BYTES) throw unavailable();
  return { revision, exact, facts };
}

// Model responses / errors may echo recipients. Only fixed labels and finite numeric telemetry leave this function.
function telemetry(v?: Verdict): Pick<Verdict, 'cost' | 'estimated' | 'pAllow' | 'confidence'> {
  return { ...(Number.isFinite(v?.cost) && { cost: v!.cost }), ...(v?.estimated === true && { estimated: true as const }),
    ...(Number.isFinite(v?.pAllow) && { pAllow: v!.pAllow }), ...(Number.isFinite(v?.confidence) && { confidence: v!.confidence }) };
}

export async function reviewGraphDraftSend(o: DraftCheck, judge: (facts: GraphDraftSendFacts, signal: AbortSignal, beforeRequest: () => void) => Promise<Verdict>): Promise<Verdict> {
  const remaining = Math.floor(o.deadline - performance.now());
  if (remaining <= 0) return { action: 'deny', reason: 'draft_evidence_timeout' };
  if (inFlight >= MAX_IN_FLIGHT) return { action: 'deny', reason: 'draft_evidence_busy' };
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(remaining)]);
  const timedOut = () => signal.aborted || performance.now() >= o.deadline;
  const check = () => {
    if (timedOut()) throw new DraftRefusal('draft_evidence_timeout');
    try { o.checkpoint(); } catch { throw new DraftRefusal('draft_evidence_stale_access'); }
    if (timedOut()) throw new DraftRefusal('draft_evidence_timeout');
  };
  // Rebuild the case immediately before each Graph read and each submission, not on every
  // credential checkpoint (which can be shared with unrelated callers).
  const beforeRequest = () => {
    check();
    if (!o.authorityCurrent()) throw new DraftRefusal('authority_changed');
    if (timedOut()) throw new DraftRefusal('draft_evidence_timeout');
  };
  const wait = async <T>(start: () => Promise<T>): Promise<T> => {
    check();
    const pending = Promise.withResolvers<never>();
    const onAbort = () => pending.reject(new DraftRefusal('draft_evidence_timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([pending.promise, Promise.resolve().then(() => { check(); return start(); })]);
    } finally { signal.removeEventListener('abort', onAbort); }
  };
  let judging = false, verdict: Verdict | undefined;
  inFlight++;
  try {
    check();
    const plan = readPlan(o);
    const authorization = await wait(() => o.authorize(() => {
      try { check(); }
      // An abandoned waiter must not break Entra renewal for another authorized caller.
      catch { throw new HttpError(409, 'draft send no longer admitted'); }
    }));
    const read = () => {
      beforeRequest();
      return snapshot(plan, authorization, signal, check);
    };
    const before = await read();
    judging = true;
    verdict = await wait(() => {
      beforeRequest();
      return judge(before.facts, signal, beforeRequest);
    });
    judging = false;
    check();
    if (verdict.action !== 'allow') return { action: 'deny', reason: 'draft_review_denied', ...telemetry(verdict) };
    // No second disclosure on an unbound allow, conflicting read verdict or
    // a model-supplied identifier which the local authority never offered.
    beforeRequest();
    if (!o.authorizedChange(verdict)) return { action: 'deny', reason: 'draft_no_approval', ...telemetry(verdict) };
    const after = await read();
    if (before.revision !== after.revision || before.exact !== after.exact) throw new DraftRefusal('draft_evidence_changed');
    return { action: 'allow', reason: 'draft_review_allowed', approval: verdict.approval, effect: 'change', ...telemetry(verdict) };
  } catch (e) {
    return { action: 'deny', reason: timedOut() ? 'draft_evidence_timeout' : e instanceof DraftRefusal ? e.message : judging ? 'draft_review_error' : 'draft_evidence_unavailable', ...telemetry(verdict) };
  } finally {
    inFlight--;
  }
}
