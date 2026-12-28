import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { brotliDecompressSync, createBrotliDecompress, createGunzip, createInflate, createZstdDecompress, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { HttpError, logHeadSeq, seriesDir, type Entry, type Instance } from './store.ts';
import { lookup } from 'node:dns/promises';
import { getDomain } from 'tldts';
import { act, changes, isPrivate, key, readJson, readView, treeView, writeJson } from './system.ts';
import { seriesSettings, type Authority } from './series.ts';
import { claimApiRepeat, eligibleRepeats, graphRepeatTrial, needsRepeatReview, type RepeatOperation } from './repeat.ts';
import { currentMessage, isPerson, logIndex, namedAskTarget, notes as readSeriesNotes, type LogIndex } from './messages.ts';
import { recordCost } from './costs.ts';
import { buildApiRequestDescriptor, hasDeclaredJsonValuePrefix, MAX_PREFIX_BYTES, parseSemanticMethods, SAFE_METHODS, type SemanticAction } from './extract.ts';
import { REDACTED, redactAuditTarget, sanitizePath, scanJsonDuplicateKeys } from './shared/redact.ts';
import { coversHostPattern, isDisallowedHost, normalizeHostname, parseHostPattern } from './shared/hosts.ts';
import { hostPacksView } from './websites.ts';
import { compactDecision, evidence, includesApproval, computeProjectionHash, loadExecPolicyConfig, MAX_AUTHORITY_JSON_BYTES, onExecPolicyConfigReload, resolveExecPolicyMode, stage1, type AuthorityContext, type AuthorityReferent, type CompactPolicyDecision, type Decide, type DecideInput, type Decision, type ExecPolicyConfig, type OwnerInstruction, type OwnerReply, type SeriesAuthorityNote, type Verdict } from './execpolicy.ts';
import { createDecider, modelSupportsImages } from './decide.ts';
import { scrubFreeTextSecretsDetailed, scrubText } from './redact.ts';
import { hasCredentialEvidence, redactEvidenceLabel, redactEvidenceTarget } from './evidence-redaction.ts';
import type { EntraLogin } from './auth.ts';
import { token, tokenScopes } from './entra.ts';
import { lender, loginGeneration, logins, resumeCopy, saveLogin, secret, use, type Login, type Offer } from './logins.ts';
import graph, { graphScopesAvailable } from './connections/graph.ts';
import { graphDraftDeadline, graphDraftScopesAvailable, graphDraftTrial, isGraphDraftSend, reviewGraphDraftSend } from './connections/graph-draft-send.ts';
import databricks from './connections/databricks.ts';
import service, { normalizeServiceUpstreamBase } from './connections/service.ts';
import * as openrouter from './connections/openrouter.ts';
import * as exa from './connections/exa.ts';

// Connections: the outside systems runs reach, which admins keep with rf connection set NAME TYPE: each a name, a type and the
// type's settings, in .rf/connections.json. A type is a module under connections/, saying how its person connects and what that
// login offers runs; for a system reached over HTTPS, the hosts it serves, which requests to them may go and the links its answers
// hold.
//
// A run reaches those hosts as they are, with real tools and the vendors' own docs: the sandbox's proxy ends TLS for them, as the
// host, with rollforward's own certificate authority (ca.ts), which runs trust. Each request is checked against the type's policy
// and the instance's ticks, has its Authorization replaced by the runner's token or the deployment service's key, and goes on; the answer comes back as it is, and
// a `call` entry logs it. A link an answer held, such as an upload session's, or redirected to, goes through for that run, as it
// is, with no credential added, while the offer that allowed the answer may still be used. A refusal is a 403 with the reason (JSON for JSON APIs, plain text otherwise), logged too.
//
// The server's own connections, OpenRouter and Exa, each a module under connections/ too, are every run's while the server has
// its key, which no person lends: a request is checked against its policy and has the key put in for the run's stand-in, and what
// its answer cost adds to the run's.

export type Connection = { name: string; type: string; [setting: string]: any };
export type Request = { method: string; url: URL; headers: Record<string, string | string[] | undefined>; json?: any; body?: Buffer; target?: string };
type CheckedRequest = { offer: string; json?: unknown; redirect?: string | true; pathname?: string; requiredScopes?: string[] };
export type Type = {
  settings(input: Record<string, unknown>): Record<string, unknown>;
  // Its person's login: Entra with its scope, or a credential-free service with its offers.
  login(c: Connection): (EntraLogin | { id: string; kind: string; name: string; scope?: undefined; offers: Offer[] });
  hosts?(c: Connection): string[];
  // The offer a request needs ticked, its JSON body as it goes on, if the type rewrote it, and the origin where its answer's
  // Location is a link (true accepts any Location, still granting only its exact URL); or a refusal.
  // Async policy and link work checkpoints before each new outbound request, including after awaiting credentials.
  check?(c: Connection, runner: string, ticks: string[], r: Request, checkpoint: () => void): Promise<CheckedRequest> | CheckedRequest;
  links?(answer: any, path: string, email: string, ticks: string[], checkpoint: () => void, method?: string, status?: number): Array<string | { url: string; kind: 'upload_session' | 'download' | 'redirect' }> | Promise<Array<string | { url: string; kind: 'upload_session' | 'download' | 'redirect' }>>;
  // What a run's environment holds for it, given the instance's ticks.
  env?(c: Connection, ticks: string[]): Record<string, string>;
};
export const types: Record<string, Type> = { graph, databricks, service };

export const connections = (): Connection[] => Object.entries(readView<Record<string, any>>('connections.json', {})).map(([name, c]) => ({ name, ...c }));

// Whether a host, exact or *.domain for any name under the domain, covers another, which may be either too.
export const covers = (pattern: string, host: string) => coversHostPattern(pattern, host);
export const reached = (w: { url: string; hosts: string[] }) => [new URL(w.url).hostname, ...w.hosts];
// Whether a host is at an internal address, as an intranet's is; one that doesn't resolve isn't. Two lookups at a time, each a
// thread of libuv's pool of four, which file reads share.
let resolving = 0;
const resolveWaiting: (() => void)[] = [];
export async function resolvesInternal(h: string) {
  if (resolving >= 2) await new Promise<void>(ok => resolveWaiting.push(ok));
  else resolving++;
  try {
    return (await lookup(h, { all: true }).catch(() => [])).some(isPrivate);
  } finally {
    const next = resolveWaiting.shift();
    if (next) next(); else resolving--;
  }
}

// Monotonic ceiling revision counters:
// - ceilingRev() advances on disallow, internal, or effective connector except() changes.
// - globalCeilingRev() advances on disallow or effective connector except() changes (affecting all browsers globally).
let _ceilingRev = 0;
let _globalCeilingRev = 0;
export const ceilingRev = (): number => _ceilingRev;
export const globalCeilingRev = (): number => _globalCeilingRev;
export function bumpCeilingRev(): number { return ++_ceilingRev; }
export function bumpGlobalCeilingRev(): number {
  _globalCeilingRev++;
  return ++_ceilingRev;
}

// The exact hosts at internal addresses an admin let websites reach, as an intranet's ERP and its sign-on: once each, for everyone's,
// so any website at one reaches it with no admin again; .rf/internal.json, by host, who let it and when.
export const letIn = () => readView<Record<string, { by: string; at: string }>>('internal.json', {});
export function setLetIn(hosts: string[], by: string, let_: boolean) {
  const all = readJson<Record<string, { by: string; at: string }>>('internal.json', {}), at = new Date().toISOString();
  let changed = false;
  for (const h of hosts) {
    if (let_) {
      if (!all[h]) { all[h] = { by, at }; changed = true; }
    } else if (Object.hasOwn(all, h)) {
      delete all[h];
      changed = true;
    }
  }
  if (changed) {
    writeJson('internal.json', all);
    bumpCeilingRev();
  }
}

// Deployment-level disallow ceiling (.rf/disallow.json): ASCII exact hosts, *.domain wildcards, and ! allow-exceptions.
// Longest-suffix specificity wins; deny wins on tie; hard invariants (except()) always outrank ! exceptions.
const MAX_DISALLOW_RULES = 2000;
export const disallowedView = (): readonly string[] => readView<string[]>('disallow.json', []);
export const disallowed = (): string[] => readJson<string[]>('disallow.json', []);
const sameRuleSet = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  return b.every(r => setA.has(r));
};
export function normalizeDisallowRule(raw: string): string {
  const parsed = parseHostPattern(String(raw ?? ''), { allowNegated: true, allowIp: false, asciiOnly: true, requireDot: true });
  if (!parsed) throw new HttpError(400, `${raw}: a host rule such as outlook.office.com, *.dropbox.com, or !lfshare.sharepoint.com`);
  if (parsed.wildcard && !getDomain(parsed.base, { allowPrivateDomains: true })) {
    throw new HttpError(400, `${raw}: a wildcard stays within one registrable domain, such as *.example.com`);
  }
  return parsed.canonical;
}
export function setDisallowed(rawRules: unknown): { rules: string[]; changed: boolean } {
  if (!Array.isArray(rawRules)) throw new HttpError(400, 'rules: an array of host rules');
  if (rawRules.length > MAX_DISALLOW_RULES) throw new HttpError(400, `rules: at most ${MAX_DISALLOW_RULES} disallow rules allowed`);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const r of rawRules) {
    if (typeof r !== 'string') throw new HttpError(400, 'rules: each entry must be a string');
    const c = normalizeDisallowRule(r);
    if (!seen.has(c)) {
      seen.add(c);
      next.push(c);
    }
  }
  const prev = disallowed();
  const prevCanon: string[] = [];
  const prevSeen = new Set<string>();
  for (const r of prev) {
    const c = parseHostPattern(String(r ?? ''), { allowNegated: true, allowIp: false, asciiOnly: true, requireDot: true })?.canonical ?? r;
    if (!prevSeen.has(c)) {
      prevSeen.add(c);
      prevCanon.push(c);
    }
  }
  const changed = prev.length !== prevCanon.length || !sameRuleSet(prevCanon, next);
  if (!changed) return { rules: prev, changed: false };
  writeJson('disallow.json', next);
  bumpGlobalCeilingRev();
  return { rules: next, changed: true };
}
export function patchDisallowed(patch: unknown): { rules: string[]; changed: boolean } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HttpError(400, 'patch: an object with add and/or remove arrays of host rules');
  }
  const obj = patch as Record<string, unknown>;
  const unknownKeys = Object.keys(obj).filter(k => k !== 'add' && k !== 'remove');
  if (unknownKeys.length) throw new HttpError(400, `unknown fields: ${unknownKeys.join(', ')}; use add and/or remove`);
  if (obj.add === undefined && obj.remove === undefined) {
    throw new HttpError(400, 'give add and/or remove arrays of host rules');
  }
  if (obj.add !== undefined && Array.isArray(obj.add) && obj.add.length > MAX_DISALLOW_RULES) {
    throw new HttpError(400, `rules: at most ${MAX_DISALLOW_RULES} disallow rules allowed`);
  }
  const normList = (raw: unknown, field: string): string[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, `${field}: an array of host rules`);
    const out: string[] = [];
    for (const r of raw) {
      if (typeof r !== 'string') throw new HttpError(400, `${field}: each entry must be a string`);
      out.push(normalizeDisallowRule(r));
    }
    return out;
  };
  const toAdd = normList(obj.add, 'add');
  const toRemove = new Set(normList(obj.remove, 'remove'));
  const prev = disallowed();
  const prevCanon: string[] = [];
  const prevSeen = new Set<string>();
  for (const r of prev) {
    const c = parseHostPattern(String(r ?? ''), { allowNegated: true, allowIp: false, asciiOnly: true, requireDot: true })?.canonical ?? r;
    if (!prevSeen.has(c)) {
      prevSeen.add(c);
      prevCanon.push(c);
    }
  }
  const next: string[] = [];
  const seen = new Set<string>();
  for (const c of prevCanon) {
    if (toRemove.has(c) || seen.has(c)) continue;
    seen.add(c);
    next.push(c);
  }
  for (const c of toAdd) {
    if (seen.has(c)) continue;
    seen.add(c);
    next.push(c);
  }
  if (next.length > MAX_DISALLOW_RULES) throw new HttpError(400, `rules: at most ${MAX_DISALLOW_RULES} disallow rules allowed`);
  const changed = prev.length !== prevCanon.length || !sameRuleSet(prevCanon, next);
  if (!changed) return { rules: prev, changed: false };
  writeJson('disallow.json', next);
  bumpGlobalCeilingRev();
  return { rules: next, changed: true };
}
export function isHostDisallowed(host: string): boolean {
  const rules = disallowedView();
  return rules.length > 0 && isDisallowedHost(rules, host);
}
export function policyRevision(packNames?: readonly string[]): string {
  const ex = except().map(h => h.toLowerCase()).sort();
  const dis = [...disallowedView()].sort();
  const internal = Object.keys(letIn()).sort();
  const packs = hostPacksView();
  const usedPacks = packNames === undefined
    ? Object.entries(packs).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.hosts])
    : [...new Set(packNames)].sort().map(k => [k, Object.hasOwn(packs, k) ? packs[k].hosts : []]);
  return JSON.stringify([ex, dis, internal, usedPacks]);
}

// rollforward's own hosts, and its browser and tunnel services', which no website reaches, nor an open sign-in, as a connection's
// hosts aren't.
const rollforward = () => [process.env.RF_PUBLIC_URL, process.env.RF_BROWSER_URL ?? 'http://127.0.0.1:8797', process.env.RF_TUNNEL_URL, process.env.RF_TUNNEL_PROXY].flatMap(u => URL.parse(u ?? '')?.hostname || []);
export const except = () => [...rollforward(), ...connections().flatMap(c => types[c.type].hosts?.(c) ?? [])];

// What a website may reach (browsers.ts): never rollforward's own host, a host a connection serves, or a host blocked by
// .rf/disallow.json; a wildcard stays within one registrable domain (PSL including private suffixes); and never an internal address
// unless an admin lets websites reach that exact host in .rf/internal.json.
export async function checkHost(h: string, internal: boolean): Promise<string> {
  const parsed = parseHostPattern(h, { allowNegated: false, allowIp: true, requireDot: true });
  if (!parsed || parsed.base.startsWith('[')) throw new HttpError(400, `${h}: a host, such as sso.example.com, or *.example.com for any name under it`);
  const canon = parsed.canonical, base = parsed.base;
  if (parsed.wildcard && !getDomain(base, { allowPrivateDomains: true })) throw new HttpError(400, `${h}: a wildcard stays within one registrable domain, such as *.example.com`);
  if (rollforward().some(o => covers(canon, o))) throw new HttpError(400, `${canon} is rollforward's own: no website reaches it`);
  const other = connections().find(c => types[c.type].hosts?.(c).some(host => covers(canon, host) || covers(host, canon)));
  if (other) throw new HttpError(400, `${canon} is ${other.name}'s: no website reaches it`);
  if (!parsed.wildcard && isHostDisallowed(base)) throw new HttpError(403, `${canon} is disallowed by deployment policy`);
  if (!internal && !parsed.wildcard && !letIn()[base] && await resolvesInternal(base)) throw new HttpError(400, `${canon} is at an internal address: a website reaches one only where an admin lets it`);
  return canon;
}

export async function addInternalHost(rawHost: string, by: string): Promise<string> {
  const h = normalizeHostname(String(rawHost ?? '').trim());
  if (!h || !h.includes('.') || h.startsWith('[')) throw new HttpError(400, `${rawHost}: an exact hostname, such as e1.example.com`);
  if (rollforward().some(o => covers(h, o))) throw new HttpError(400, `${h} is rollforward's own: no website reaches it`);
  const other = connections().find(c => types[c.type].hosts?.(c).some(host => covers(h, host) || covers(host, h)));
  if (other) throw new HttpError(400, `${h} is ${other.name}'s: no website reaches it`);
  setLetIn([h], by, true);
  return h;
}

export async function setConnection(name: string, input: Record<string, unknown>, by: string, onBeforeWrite?: (settings: Record<string, unknown>) => void): Promise<Connection> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new HttpError(400, 'a connection\'s name is lowercase letters, digits and dashes');
  if (name === 'print') throw new HttpError(409, "print is the runs' own print browser, $RF_BROWSERS/print: name it otherwise");
  const type = types[String(input.type)];
  if (!type) throw new HttpError(400, `type: one of ${Object.keys(types).join(', ')}`);
  if (input.type === 'service' && !normalizeHostname(`${name}.rf.internal`, { asciiOnly: true })) {
    throw new HttpError(400, `${name}: a service connection name must form a valid DNS label (at most 63 characters, not ending in a dash)`);
  }
  const settings = type.settings(input);
  const all = readJson<Record<string, any>>('connections.json', {});
  let sealed = input.type === 'service' ? all[name]?.key : undefined;
  if (input.type === 'service' && input.key !== undefined) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key('seal.key'), iv).setAAD(Buffer.from(`service\n${name}`));
    const body = Buffer.concat([cipher.update(String(input.key), 'utf8'), cipher.final()]);
    sealed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }
  onBeforeWrite?.(settings);
  const beforeEx = new Set(except().map(h => h.toLowerCase()));
  all[name] = { type: input.type, ...settings, ...(sealed && { key: sealed }), updated_by: by, updated_at: new Date().toISOString() };
  writeJson('connections.json', all);
  const afterEx = new Set(except().map(h => h.toLowerCase()));
  if (beforeEx.size !== afterEx.size || [...afterEx].some(h => !beforeEx.has(h))) bumpGlobalCeilingRev();
  const { key: _key, ...saved } = all[name];
  return { name, ...saved };
}

// People's logins to a connection removed stay theirs to sign out of; no run can use them.
export function removeConnection(name: string) {
  const all = readJson<Record<string, any>>('connections.json', {});
  if (!all[name]) throw new HttpError(404, `no connection ${name}`);
  const beforeEx = new Set(except().map(h => h.toLowerCase()));
  delete all[name];
  writeJson('connections.json', all);
  const afterEx = new Set(except().map(h => h.toLowerCase()));
  if (beforeEx.size !== afterEx.size || [...afterEx].some(h => !beforeEx.has(h))) bumpGlobalCeilingRev();
}

export const loginOf = (c: Connection) => types[c.type].login(c);
// The connection a login is for, by the login's id.
export const byLogin = (id: string) => connections().find(c => loginOf(c).id === id);
// The connections allowed by the current consent, or the narrower run lease.
export const reachable = (inst: Instance, run?: number) => {
  const ticks = lender(inst, run).logins;
  return connections().filter(c => ticks.some(t => t === loginOf(c).id || t.startsWith(`${loginOf(c).id}:`)));
};

// What a run, as the proxy knows it, has: its instance, its number, the links its connections' answers held, each the name of
// the connection that gave it, the offer that allowed it, and its kind, and what its calls have cost.
export type LinkKind = 'upload_session' | 'download' | 'redirect';
type Link = { name: string; offer: string; kind?: LinkKind };
export type CallRun = { inst: Instance; n: number; runner: string; links: Map<string, Link>; cost: number; estimated?: boolean; stopped?: boolean; live?: () => boolean };

// A run's links by host, counted, for intercepts(); a run keeps its latest 2,000 links, as one paging through a large listing
// would otherwise gather them without end.
const linkHosts = new WeakMap<Map<string, Link>, Map<string, number>>();
function addLink(a: CallRun, url: URL, link: Link) {
  let hosts = linkHosts.get(a.links);
  if (!hosts) linkHosts.set(a.links, hosts = new Map());
  if (!a.links.has(url.href)) {
    if (a.links.size >= 2000) {
      const oldest = a.links.keys().next().value!, h = new URL(oldest).host, n = hosts.get(h)! - 1;
      a.links.delete(oldest);
      if (n) hosts.set(h, n); else hosts.delete(h);
    }
    hosts.set(url.host, (hosts.get(url.host) ?? 0) + 1);
  }
  a.links.set(url.href, link);
}

let customDecider: Decide | undefined;
let configDeciderModel: string | undefined;
let configDeciderPrompt: string | undefined;
let configDecider: Decide | undefined;
let stage2InFlight = 0;
const stage2Waiters: Array<{ kind: 'api' | 'browser'; wake: () => void }> = [];
let liveApiStage2InFlight = 0;
const liveApiStage2Waiters: Array<() => void> = [];
const pendingVerdicts = new Set<Promise<void>>();
const runEntries = new WeakMap<CallRun, Entry>();

function currentStage2Cap(): number {
  return Math.max(1, loadExecPolicyConfig().decide?.maxInFlight ?? 4);
}

export function liveStage2DeadlineMs(): number {
  return loadExecPolicyConfig().decide?.deadlineMs ?? 8_000;
}

function wakeStage2Waiters() {
  const cap = currentStage2Cap();
  while (stage2Waiters.length > 0 && stage2InFlight < cap) {
    const w = stage2Waiters.shift()!;
    w.wake();
  }
  while (liveApiStage2Waiters.length > 0 && liveApiStage2InFlight < cap) {
    liveApiStage2Waiters.shift()!();
  }
}

onExecPolicyConfigReload(() => wakeStage2Waiters());

function releaseStage2Slot() {
  stage2InFlight--;
  wakeStage2Waiters();
}

function releaseLiveApiStage2Slot() {
  liveApiStage2InFlight--;
  wakeStage2Waiters();
}

async function acquireLiveApiStage2Slot(signal: AbortSignal): Promise<boolean> {
  while (liveApiStage2InFlight >= currentStage2Cap()) {
    if (signal.aborted) return false;
    const ok = await new Promise<boolean>(resolve => {
      const wake = () => { signal.removeEventListener('abort', onAbort); resolve(true); };
      const onAbort = () => {
        const idx = liveApiStage2Waiters.indexOf(wake);
        if (idx >= 0) liveApiStage2Waiters.splice(idx, 1);
        resolve(false);
      };
      liveApiStage2Waiters.push(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if (!ok) return false;
  }
  if (signal.aborted) return false;
  liveApiStage2InFlight++;
  return true;
}

export async function withStage2Slot<T>(fn: () => Promise<T>, kind: 'api' | 'browser' = 'browser'): Promise<T> {
  while (stage2InFlight >= currentStage2Cap()) {
    await new Promise<void>(wake => stage2Waiters.push({ kind, wake }));
  }
  stage2InFlight++;
  try {
    return await fn();
  } finally {
    releaseStage2Slot();
  }
}

export function setExecPolicyDecider(fn: Decide | undefined) {
  customDecider = fn;
}

export function getExecPolicyDecider(): Decide | undefined {
  return customDecider ?? configDecider;
}

export function configureExecPolicy(cfg: ExecPolicyConfig) {
  if (cfg.decide) {
    configDeciderModel = cfg.decide.model;
    configDeciderPrompt = cfg.judgePrompt;
    configDecider = createDecider(cfg.decide, {
      apiKey: () => serverKey() || process.env.OPENROUTER_FALLBACK_KEY || '',
      baseUrl: () => upstreams['openrouter.ai'] ?? 'https://openrouter.ai',
      edgePrompt: cfg.judgePrompt,
      onResponse: (k, status, body) => keyOut(k, status, body, 'POST'),
    });
  } else {
    configDeciderModel = undefined;
    configDeciderPrompt = undefined;
    configDecider = undefined;
  }
}

function resolveDecider(cfg: ExecPolicyConfig): Decide | undefined {
  if (customDecider) return customDecider;
  if (!cfg.decide) return undefined;
  if (!configDecider || configDeciderModel !== cfg.decide.model || configDeciderPrompt !== cfg.judgePrompt) configureExecPolicy(cfg);
  return configDecider;
}

export function resolveLiveExecPolicyDecider(): Decide | undefined {
  return resolveDecider(loadExecPolicyConfig());
}

export function liveStage2SupportsImages(): boolean {
  if (customDecider) return true;
  const cfg = loadExecPolicyConfig();
  return Boolean(cfg.decide && modelSupportsImages(cfg.decide.model));
}

export function sanitizeStage2Error(err: unknown): string {
  // Provider and decider errors can echo case evidence, not just keys. Only fixed diagnostics can leave this path.
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'stage2_timeout';
    if (/^stage2 HTTP [1-5][0-9]{2}$/.test(err.message)) return err.message;
    if (err.message.startsWith('invalid stage2 systemone')) return 'stage2_invalid_payload';
  }
  return 'stage2_error';
}

// Generous bounds so Stage 2 receives full context without artificial starvation; the decider's own
// per-model contextWindow check enforces the true upstream ceiling before any API call.
const MAX_AUTHORITY_SOURCE_CHARS = 128 * 1024;
const MAX_AUTHORITY_RECORD_CHARS = 64 * 1024;
const MAX_ANCHOR_CHARS = 256;
const MAX_OWNER_INPUTS = 256;
const MAX_LIVE_APPROVALS = 64;
const MAX_REFERENCE_DEPTH = 32;
const MAX_REFERENTS = 256;
const TRIVIAL_ACK_RE = /^(ok(ay)?|thanks?( you)?|thx|ty|got it|looks? good|lgtm|great|nice|cool|sure|noted|good|yes|yep|yeah|好|好的|收到|谢谢|謝謝|可以|没问题|沒問題|👍+|👌+)[.!?。！,\s]*$/i;
const isTrivialAck = (s: unknown) => typeof s === 'string' && s.length <= 24 && TRIVIAL_ACK_RE.test(s.trim());

type SignedProposal = AuthorityContext['signedProposals'][number];
type DecisionRestriction = NonNullable<AuthorityContext['decisionRestrictions']>[number];
type DecisionSource = { entry: Entry; by: SignedProposal['by']; ask?: Entry };
type OwnerInput = { entry: Entry } | DecisionSource & { decision: DecisionRestriction['decision']; missingTarget?: true };

const hasAnchor = (e: Entry) => e.item != null || e.ref != null;
const hasFiles = (e: Entry) => e.files !== undefined && (!Array.isArray(e.files) || e.files.length > 0);
const CTRL_OR_BIDI_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/iu;
const intact = (s: string) => {
  if (!s.isWellFormed() || /\[redacted(?::seg)?\]/iu.test(s) || CTRL_OR_BIDI_RE.test(s)) return false;
  const scrubbed = scrubFreeTextSecretsDetailed(s);
  return !scrubbed.redactedUnquotedSpan && scrubbed.text === s && !hasCredentialEvidence(s);
};
function sanitizeAuthorityText(s: string): { text: string; redacted?: true } | null {
  if (!s.isWellFormed() || CTRL_OR_BIDI_RE.test(s)) return null;
  if (s.length > MAX_AUTHORITY_SOURCE_CHARS) return null;
  const scrubbed = scrubFreeTextSecretsDetailed(s);
  if (scrubbed.redactedUnquotedSpan) return null;
  const text = scrubbed.text;
  if (text.length > MAX_AUTHORITY_RECORD_CHARS || hasCredentialEvidence(text)) return null;
  const redacted = scrubbed.text !== s || /\[redacted(?::seg)?\]/iu.test(s);
  return { text: text.trim(), ...(redacted && { redacted: true as const }) };
}
function sanitizeAuthorityFiles(raw: unknown): readonly string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return undefined;
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const base = item.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
    if (!base || base.length > MAX_ANCHOR_CHARS || !intact(base)) return null;
    names.push(base);
  }
  return Object.freeze(names);
}
const anchorPart = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ANCHOR_CHARS
  && v.trim() === v && !/[\r\n\t\u2028\u2029]/u.test(v) && intact(v);

type AuthorityRecord = Omit<OwnerInstruction, 'seq'>;
const scrubbedAuthorityRecords = new WeakMap<Entry, { raw: unknown; parent: unknown; on: unknown; thread: unknown; ask: unknown;
  item: unknown; ref: unknown; files: unknown; record: AuthorityRecord | null }>();
function authorityRecord(e: Entry): AuthorityRecord | null {
  const cached = scrubbedAuthorityRecords.get(e);
  // A malformed recorded decision cannot be interpreted as an unconditional yes.
  if (e.op === 'signoff' && e.approved !== undefined && typeof e.approved !== 'boolean') return null;
  // Do not reinterpret an immutable post against changed cached text, links or anchors.
  if (cached) return cached.raw === e.text && cached.parent === e.parent && cached.on === e.on && cached.thread === e.thread
    && cached.ask === e.ask && cached.item === e.item && cached.ref === e.ref && cached.files === e.files ? cached.record : null;
  // Decision notes are optional; callers require text (or attachment filenames) for proposals and owner comments.
  const { text = '', item, ref } = e;
  let record: AuthorityRecord | null = null;
  const files = sanitizeAuthorityFiles(e.files);
  const clean = typeof text === 'string' ? sanitizeAuthorityText(text) : null;
  if (files !== null && clean !== null) {
    const extra = { ...(files && { files: [...files] }), ...(clean.redacted && { redacted: true as const }) };
    if (!hasAnchor(e)) record = { text: clean.text, ...extra };
    else if (e.op === 'comment' && anchorPart(item) && (ref == null || anchorPart(ref)))
      record = { text: clean.text, anchor: Object.freeze({ item, ...(ref != null && { ref }) }), ...extra };
  }
  scrubbedAuthorityRecords.set(e, { raw: e.text, parent: e.parent, on: e.on, thread: e.thread, ask: e.ask, item, ref, files: e.files, record });
  return record;
}

// undefined is a new post; null is an ambiguous or malformed link, never a standalone direction.
function postParent(e: Entry, ix: LogIndex): number | undefined | null {
  if (e.parent !== undefined || e.on !== undefined) {
    if (e.parent !== undefined && e.on !== undefined && e.parent !== e.on) return null;
    const on = e.parent ?? e.on;
    return typeof on === 'number' && Number.isSafeInteger(on) && on > 0 ? on : null;
  }
  if (e.thread === undefined || e.thread === null || e.thread === `c${e.seq}`) return undefined;
  if (typeof e.thread !== 'string' || !/^c[1-9]\d{0,15}$/.test(e.thread)) return null;
  // Before replies had a parent, the thread names a unique possible referent only if just its root preceded this reply.
  const posts = ix.postsByThread.get(e.thread), root = Number(e.thread.slice(1));
  return posts?.[0]?.seq === root && (posts[1]?.seq ?? Infinity) >= e.seq ? root : null;
}

// Only eligible entries supply authority. The scan remembers open proposals, resolutions and active
// sign-offs, with a separate cursor for historical observations, so those don't reset a live scan.
type AuthorityScan = {
  idx: number;
  seq: number;
  boundary: number;
  epoch?: number;
  authorityBoundary: 'none' | 'matched' | 'other';
  proposals: Map<number, Entry>;
  legacyResolutions: Map<unknown, number>;
  inputs: OwnerInput[];
  overflow: boolean;
  signed: Map<number, DecisionSource>;
};
const authorityScans = new WeakMap<readonly Entry[], Map<string, AuthorityScan>>();

function collectAuthority(
  st: AuthorityScan,
  autonomous: boolean,
  log: readonly Entry[],
  ix: LogIndex,
  current: Parameters<typeof currentMessage>[2],
): AuthorityContext {
  const authority: AuthorityContext = { autonomous, ownerInstructions: [], signedProposals: [] };
  const replies: OwnerReply[] = [];
  const restrictions: DecisionRestriction[] = [];
  const referents: AuthorityReferent[] = [];
  const quoted = new Set<number>();
  let incomplete = st.overflow || st.signed.size > MAX_LIVE_APPROVALS;
  // Include the maximum fixed envelope and a separator for every record.
  let remaining = MAX_AUTHORITY_JSON_BYTES - Buffer.byteLength(JSON.stringify({
    ...authority, ownerReplies: [], contextOnly: [], decisionRestrictions: [], incomplete: true,
  }));
  const keep = <T>(list: T[], value: T) => {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > remaining) { incomplete = true; return false; }
    remaining -= bytes;
    list.push(value);
    return true;
  };
  const quoteChain = (post: Entry, on: unknown, expected?: Entry) => {
    if (log[post.seq - 1] !== post) return false;
    const path: AuthorityReferent[] = [];
    for (let depth = 0; depth < MAX_REFERENCE_DEPTH; depth++) {
      if (typeof on !== 'number' || !Number.isSafeInteger(on) || on <= st.boundary || on >= post.seq) return false;
      const target = ix.bySeq.get(on);
      // Posts occupy their own position. A missing/replaced row or legacy outcome backlink isn't a text version.
      if (!target || (expected && target !== expected) || target !== log[on - 1] || target.op !== 'comment' || target.thread !== post.thread
        || !currentMessage(log, target, current, post.seq - 1, ix)) return false;
      const record = authorityRecord(target);
      const parent = postParent(target, ix);
      // Only a thread root carries a tile/cell. A reply inherits it through the exact parent chain.
      if (!record?.text || parent === null || (record.anchor && parent !== undefined)) return false;
      if (!quoted.has(on)) path.push({
        seq: on,
        kind: target.ask === 'proposal' || target.ask === 'question' ? target.ask : target.ask === true ? 'legacy-ask' : 'comment',
        ...record, ...(parent !== undefined && { inReplyTo: parent }),
      });
      if (parent === undefined) {
        if (referents.length + path.length > MAX_REFERENTS) return false;
        for (const ref of path.reverse()) {
          if (!keep(referents, ref)) return false;
          quoted.add(ref.seq);
        }
        return true;
      }
      on = parent;
      post = target;
      expected = undefined;
    }
    return false;
  };

  for (const input of st.inputs) {
    const { entry } = input;
    const record = authorityRecord(entry);
    if (!record) { incomplete = true; continue; }
    if (!('decision' in input)) {
      const parent = postParent(entry, ix);
      if ((!record.text && !record.files?.length) || parent === null || (record.anchor && (parent !== undefined || log[entry.seq - 1] !== entry))
        || (parent !== undefined && !quoteChain(entry, parent))) incomplete = true;
      else if (parent === undefined) keep(authority.ownerInstructions, { seq: entry.seq, ...record });
      else keep(replies, { seq: entry.seq, inReplyTo: parent, text: record.text, ...(record.files && { files: record.files }), ...(record.redacted && { redacted: true as const }) });
      continue;
    }
    const note = record.text;
    if (input.missingTarget || typeof entry.on !== 'number' || !quoteChain(entry, entry.on, input.ask)) {
      incomplete = true;
      continue;
    }
    keep(restrictions, {
      on: entry.on, seq: entry.seq, by: input.by, decision: input.decision, ...(note && { note }), ...(record.files && { files: record.files }), ...(record.redacted && { redacted: true as const }),
    });
  }
  if (st.signed.size <= MAX_LIVE_APPROVALS) {
    for (const { entry, by, ask } of st.signed.values()) {
      const context = ask && authorityRecord(ask);
      const sigRec = authorityRecord(entry);
      const note = sigRec?.text;
      if (!ask || !context?.text || note === undefined || context.text.length + note.length > MAX_AUTHORITY_RECORD_CHARS) {
        incomplete = true;
        continue;
      }
      const parent = postParent(ask, ix);
      const { text: proposal, anchor, files: propFiles, redacted: propRedacted } = context;
      if (parent === null || (anchor && (parent !== undefined || log[ask.seq - 1] !== ask))
        || (parent !== undefined && !quoteChain(ask, parent))) {
        incomplete = true;
        continue;
      }
      const files = propFiles || sigRec?.files ? [...(propFiles ?? []), ...(sigRec?.files ?? [])] : undefined;
      const redacted = propRedacted || sigRec?.redacted;
      keep(authority.signedProposals, {
        on: ask.seq, seq: entry.seq, by, proposal, ...(note && { note }), ...(anchor && { anchor }), ...(parent !== undefined && { inReplyTo: parent }), ...(files && { files }), ...(redacted && { redacted: true as const }),
      });
    }
  }
  if (replies.length) authority.ownerReplies = replies;
  if (referents.length) authority.contextOnly = referents.sort((a, b) => a.seq - b.seq);
  if (restrictions.length) authority.decisionRestrictions = restrictions.sort((a, b) => a.seq - b.seq);
  if (incomplete) authority.incomplete = true;
  return authority;
}

export function instanceAuthorityContext(
  inst: Instance,
  owner: string,
  opts?: { uptoSeq?: number; epoch?: number; workspace?: string; autonomous?: boolean },
): AuthorityContext {
  const autonomous = opts?.autonomous !== undefined
    ? Boolean(opts.autonomous)
    : (inst.seriesId ? Boolean(seriesSettings(seriesDir(inst.seriesId)).consent?.autonomous) : false);
  const ownerLower = owner.trim().toLowerCase();
  if (!ownerLower) return { autonomous, ownerInstructions: [], signedProposals: [], incomplete: true };

  const log = inst.log, uptoSeq = opts?.uptoSeq ?? Infinity;
  const copyBoundary = inst.copied <= uptoSeq ? inst.copied : 0;
  let scans = authorityScans.get(log);
  if (!scans) authorityScans.set(log, scans = new Map());
  const key = JSON.stringify([owner, opts?.epoch, opts?.workspace, uptoSeq < logHeadSeq(log)]);
  let st = scans.get(key);
  if (!st || st.idx > log.length || st.seq > uptoSeq) {
    st = {
      idx: 0, seq: 0, boundary: 0, epoch: opts?.epoch, authorityBoundary: 'none',
      proposals: new Map(), legacyResolutions: new Map(), inputs: [], overflow: false, signed: new Map(),
    };
  }
  // Old authority epochs should not leave an unbounded number of scan cursors on an open instance.
  scans.delete(key);
  scans.set(key, st);
  if (scans.size > 4) scans.delete(scans.keys().next().value!);
  const ix = logIndex(log);

  const matchesActiveEpoch = (e: Entry) => {
    if (e.authorityOwner !== undefined) {
      if (typeof e.authorityOwner !== 'string' || e.authorityOwner.toLowerCase() !== ownerLower) return false;
      if (typeof e.authorityEpoch !== 'number') return false;
      if (st.epoch !== undefined && e.authorityEpoch !== st.epoch) return false;
    } else if (typeof e.authorityEpoch === 'number') {
      if (st.epoch !== undefined && e.authorityEpoch !== st.epoch) return false;
    } else if (st.authorityBoundary === 'other' || ((opts?.epoch ?? 0) > 1 && st.authorityBoundary === 'none')) {
      return false;
    }
    return true;
  };
  const ownerAct = (e: Entry) => isPerson(e) && !e.note && !e.informs && e.by.toLowerCase() === ownerLower && matchesActiveEpoch(e);
  // A boundary or an unstamped decision can supply history, not proof that the human had
  // current execution consent. New decisions record the owner and epoch when appended.
  const stampedDecision = (e: Entry) => isPerson(e) && e.authorityOwner === owner
    && typeof e.authorityEpoch === 'number' && Number.isSafeInteger(e.authorityEpoch) && e.authorityEpoch > 0 && matchesActiveEpoch(e);
  const hasRestriction = (e: Entry) => e.text !== undefined && !isTrivialAck(e.text);
  const mandatory = (input: OwnerInput) => {
    if (st.inputs.length < MAX_OWNER_INPUTS) st.inputs.push(input);
    else st.overflow = true;
  };

  for (; st.idx < log.length; st.idx++) {
    const e = log[st.idx];
    if ((e.op === 'corrected' || e.op === 'said') && e.seq !== st.idx + 1) continue;
    if (e.seq > uptoSeq) break;
    st.seq = e.seq;
    if (e.op === 'duplicate' || e.op === 'authority') {
      st.boundary = e.seq;
      st.proposals.clear();
      st.legacyResolutions.clear();
      st.inputs = [];
      st.overflow = false;
      st.signed.clear();
      if (e.op === 'authority') {
        if (opts?.epoch === undefined && typeof e.epoch === 'number') st.epoch = e.epoch;
        st.authorityBoundary = (opts?.epoch === undefined || e.epoch === opts.epoch)
          && (e.owner === undefined || e.owner === owner)
          && (opts?.workspace === undefined || e.workspace === undefined || e.workspace === opts.workspace) ? 'matched' : 'other';
      }
      continue;
    }
    if (e.op === 'comment') {
      // Only a standalone acknowledgment with no target or attachment can be ignored.
      if (ownerAct(e) && (!isTrivialAck(e.text) || hasFiles(e) || hasAnchor(e) || postParent(e, ix) !== undefined)) mandatory({ entry: e });
      else if (e.by === 'agent' && (e.ask === 'proposal' || e.ask === true) && !e.note && !e.informs
        && (matchesActiveEpoch(e) || (e.authorityOwner === undefined && e.authorityEpoch === undefined))) {
        st.proposals.set(e.seq, e);
      }
    } else if (e.op === 'close' || e.op === 'abandon') {
      st.proposals.clear();
      st.signed.clear();
    } else if ((e.op === 'resolve' || e.op === 'signoff') && e.on === undefined && e.parent === undefined && e.thread) {
      st.legacyResolutions.set(e.thread, e.seq);
      // A thread-only legacy decision may settle the thread, but cannot approve a particular action.
      if (e.op === 'signoff' && e.approved !== false && ownerAct(e) && (stampedDecision(e) || hasRestriction(e)))
        mandatory({ entry: e, by: 'owner', decision: 'retired', missingTarget: true });
    } else if (typeof e.on === 'number' && (e.op === 'signoff' || e.op === 'reject' || e.op === 'dismiss' || e.op === 'withdraw')) {
      const copied = Math.max(st.boundary, copyBoundary);
      if (e.note || e.informs || e.on <= copied || e.on >= e.seq) continue;
      const active = st.signed.get(e.on);
      const ask = st.proposals.get(e.on) ?? active?.ask;
      const byOwner = ownerAct(e);
      const current = { by: owner, epoch: st.epoch ?? (typeof e.authorityEpoch === 'number' ? e.authorityEpoch : undefined), workspace: opts?.workspace };
      if (!ask) {
        const target = ix.bySeq.get(e.on);
        // A recorded current decision whose proposal is missing is not an empty, complete case.
        // Non-owner decisions need the server's current owner/epoch stamp even to signal missing evidence.
        const stamped = stampedDecision(e);
        const targetIsAsk = target?.op === 'comment' && target.by === 'agent'
          && (target.ask === 'question' || target.ask === 'proposal' || target.ask === true);
        if (!targetIsAsk && !active && (byOwner || stamped)) {
          const by = byOwner ? 'owner' : 'named';
          if (e.op === 'signoff' && e.approved !== false) {
            if (stamped) st.signed.set(e.on, { entry: e, by });
            else if (hasRestriction(e)) mandatory({ entry: e, by, decision: 'retired', missingTarget: true });
          } else if (e.op === 'reject' || (e.op === 'signoff' && e.approved === false) || (e.op === 'dismiss' && byOwner))
            mandatory({ entry: e, by, decision: e.op === 'dismiss' ? 'dismiss' : 'reject', missingTarget: true });
        }
        // E.g. a dismiss note on a question: useful only as a restriction.
        if (targetIsAsk && target.ask === 'question' && byOwner && e.op === 'dismiss' && e.text !== undefined
          && currentMessage(log, target, current, e.seq - 1, ix)) mandatory({ entry: e, ask: target, by: 'owner', decision: 'dismiss' });
        continue;
      }
      if (ask.thread !== e.thread) continue;
      st.proposals.delete(e.on);
      const byNamed = !byOwner && !!e.thread && stampedDecision(e)
        && namedAskTarget(log, copied, e.by, ask, current, 'proposal', e.seq - 1);
      if ((!byOwner && !byNamed) || !currentMessage(log, ask, current, e.seq - 1)
        || (ask.noteFor && !(typeof current.epoch === 'number' && ask.noteEpoch === current.epoch))) continue;
      const by = byOwner ? 'owner' : 'named';
      if (e.op === 'reject' || (e.op === 'signoff' && e.approved === false) || (e.op === 'dismiss' && byOwner)) {
        st.signed.delete(e.on);
        mandatory({ entry: e, ask, by, decision: active ? 'revoked' : e.op === 'dismiss' ? 'dismiss' : 'reject' });
        if (active?.by === 'owner' && active.entry.text !== undefined && !isTrivialAck(active.entry.text))
          mandatory({ entry: active.entry, ask: active.ask, by: 'owner', decision: 'retired' });
      } else if (e.op === 'signoff' && !active && (st.legacyResolutions.get(ask.thread) ?? 0) < ask.seq) {
        if (stampedDecision(e) && currentMessage(log, e, current, e.seq, ix) && ask.execpolicy === undefined)
          st.signed.set(e.on, { entry: e, ask, by });
        else if (byOwner && hasRestriction(e)) {
          // Unproven approvals and retired policy scopes can't grant permission; the note may still limit it.
          mandatory({ entry: e, ask, by: 'owner', decision: 'retired' });
        }
      }
    } else if (e.op === 'done' && e.by === 'server' && !e.aborted && !e.error) {
      const retiredUpTo = typeof e.seen === 'number' ? e.seen : e.seq;
      // Sign-offs are inserted in seq order. Each is retired at most once, even across many done entries.
      for (const [on, signed] of st.signed) {
        if (signed.entry.seq > retiredUpTo) break;
        st.signed.delete(on);
        if (signed.by === 'owner' && signed.entry.text !== undefined && !isTrivialAck(signed.entry.text))
          mandatory({ entry: signed.entry, ask: signed.ask, by: 'owner', decision: 'retired' });
      }
    }
  }

  return collectAuthority(st, autonomous, log, ix, { by: owner, epoch: st.epoch, workspace: opts?.workspace });
}

export function recordStage2Cost(
  inst: Instance,
  verdict: Pick<Verdict, 'cost' | 'estimated'>,
  opts?: { run?: number; person?: string; onCost?: (cost: number, estimated?: boolean) => void },
) {
  const cost = typeof verdict.cost === 'number' && Number.isFinite(verdict.cost) && verdict.cost >= 0 ? verdict.cost : 0;
  const estimated = verdict.estimated === true;
  if (!(cost > 0 || estimated)) return;
  opts?.onCost?.(cost, estimated || undefined);
  try {
    if (opts?.person && opts?.run !== undefined && opts.run > 0) {
      recordCost({
        at: new Date().toISOString(),
        service: 'openrouter',
        inst: inst.id,
        run: opts.run,
        person: opts.person,
        cost,
        ...(estimated && { estimated: true }),
      });
    } else if (opts?.person && inst.id === 'try' && opts?.run === 0) {
      recordCost({
        at: new Date().toISOString(),
        by: 'server',
        service: 'openrouter',
        kind: 'try',
        person: opts.person,
        cost,
        ...(estimated && { estimated: true }),
      });
    }
  } catch (e) {
    console.error('stage2 cost:', e);
  }
}

function instanceTaskSummary(inst: Instance, opts?: { run?: number; site?: string }): string {
  const seriesName = inst.seriesId ? treeView().series[inst.seriesId]?.name : undefined;
  const base = seriesName ? `${seriesName} / ${inst.label}` : inst.label;
  const header = opts?.site ? `${base}${opts.run !== undefined ? ` run ${opts.run}` : ''} (${opts.site})` : base;
  return redactEvidenceLabel(header).slice(0, 1500);
}

export function buildRunAuthorityAndTask(
  inst: Instance,
  opts: { owner: string; uptoSeq?: number; epoch?: number; workspace?: string; autonomous?: boolean; run?: number; site?: string; taskOverride?: string;
    // Opt in explicitly at dispatch. Retrospective windows must never borrow a later approval.
    live?: { site: string; connection?: never } | { connection: string; site?: never; operation?: RepeatOperation } },
): { authority: AuthorityContext; task: string; repeatRevision?: string } {
  const authority = instanceAuthorityContext(inst, opts.owner, {
    uptoSeq: opts.uptoSeq,
    epoch: opts.epoch,
    workspace: opts.workspace,
    autonomous: opts.autonomous,
  });
  const task = opts.taskOverride !== undefined
    ? redactEvidenceLabel(opts.taskOverride).slice(0, 1500)
    : instanceTaskSummary(inst, { run: opts.run, site: opts.site });
  let repeatRevision: string | undefined;
  if (opts.live && opts.run !== undefined) {
    const lease = logIndex(inst.log).runs.get(opts.run)?.[0]?.authority as Authority | undefined;
    if (lease?.version === 1 && lease.workspace === opts.workspace) {
      const { revision, rules, incomplete } = eligibleRepeats(inst, { ...opts.live, owner: opts.owner, epoch: opts.epoch, lease });
      if (incomplete) authority.incomplete = true;
      if (rules.length) {
        authority.repeatApprovals = rules;
        if (Buffer.byteLength(JSON.stringify(authority)) > MAX_AUTHORITY_JSON_BYTES) authority.incomplete = true;
      }
      // Include the effective revision in the local snapshot, never in the model prompt.
      if (revision) repeatRevision = revision;
    }
  }
  // Include owner-authored series notes stamped with matching { owner, epoch, workspace } (never agent/collaborator/prior-epoch notes).
  // Fail closed (authority.incomplete = true) if messages.jsonl cannot be read, any in-scope owner note is uninspectable, or budget overflows.
  const ownerLower = opts.owner.trim().toLowerCase();
  if (!authority.incomplete && inst.seriesId && ownerLower && opts.epoch !== undefined && opts.workspace !== undefined) {
    const sdir = seriesDir(inst.seriesId);
    const notesPath = join(sdir, 'messages.jsonl');
    if (existsSync(notesPath)) {
      let allNotes: ReturnType<typeof readSeriesNotes>;
      try {
        allNotes = readSeriesNotes(sdir);
      } catch {
        authority.incomplete = true;
        allNotes = [];
      }
      if (!authority.incomplete) {
        let cutoffMs: number | undefined;
        if (opts.uptoSeq !== undefined) {
          for (let i = inst.log.length - 1; i >= 0; i--) {
            const e = inst.log[i];
            if (e.seq <= opts.uptoSeq && typeof e.at === 'string') {
              const t = Date.parse(e.at);
              if (Number.isFinite(t)) { cutoffMs = t; break; }
            }
          }
        }
        const ownerNotes = allNotes.filter(n => {
          if (n.op !== 'note' || n.request) return false;
          if (typeof n.by !== 'string' || n.by.toLowerCase() !== ownerLower) return false;
          if (typeof n.authorityOwner !== 'string' || n.authorityOwner.toLowerCase() !== ownerLower) return false;
          if (n.authorityEpoch !== opts.epoch || n.authorityWorkspace !== opts.workspace) return false;
          if (cutoffMs !== undefined) {
            const nt = typeof n.at === 'string' ? Date.parse(n.at) : NaN;
            if (!Number.isFinite(nt)) { authority.incomplete = true; return false; }
            if (nt > cutoffMs) return false;
          }
          return true;
        });
        if (!authority.incomplete && ownerNotes.length) {
          const picked: SeriesAuthorityNote[] = [];
          let rem = MAX_AUTHORITY_JSON_BYTES - Buffer.byteLength(JSON.stringify(authority)) - 64;
          for (const n of ownerNotes) {
            const clean = typeof n.text === 'string' ? sanitizeAuthorityText(n.text) : null;
            const files = sanitizeAuthorityFiles(n.files);
            if (!clean || files === null) {
              authority.incomplete = true;
              break;
            }
            if (!clean.text && !files?.length) continue;
            const item: SeriesAuthorityNote = {
              seq: n.seq,
              ...(typeof n.at === 'string' && { at: n.at }),
              text: clean.text,
              ...(files && { files: [...files] }),
              ...(clean.redacted && { redacted: true as const }),
            };
            const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
            if (bytes > rem) {
              authority.incomplete = true;
              break;
            }
            rem -= bytes;
            picked.push(item);
          }
          if (!authority.incomplete && picked.length) authority.seriesNotes = picked;
        }
      }
    }
  }
  return repeatRevision ? { authority, task, repeatRevision } : { authority, task };
}

export function judgeLater(
  inst: Instance,
  input: DecideInput,
  opts?: {
    decide?: Decide;
    deadlineMs?: number;
    maxInFlight?: number;
    run?: number;
    person?: string;
    onCost?: (cost: number, estimated?: boolean) => void;
  },
): Promise<void> {
  const isDeleted = () => Boolean(inst.hole || inst.doc?.status === 'deleted');
  if (isDeleted()) return Promise.resolve();
  const cfg = loadExecPolicyConfig();
  const fn = opts?.decide ?? resolveDecider(cfg);
  if (!fn) return Promise.resolve();
  const maxInFlight = opts?.maxInFlight ?? cfg.decide?.maxInFlight ?? 4;
  const deadlineMs = opts?.deadlineMs ?? cfg.decide?.deadlineMs ?? 8000;
  const common = {
    ...(opts?.run !== undefined && { run: opts.run }),
    decisionId: input.decisionId,
    ruleId: input.ruleId,
    ...(input.stage1Action && { stage1Action: input.stage1Action }),
    ...(input.projHash && { projHash: input.projHash }),
  };
  if (input.authority?.incomplete || stage2InFlight >= maxInFlight) {
    try {
      inst.append('server', 'verdict', {
        ...common,
        ...(input.authority?.incomplete
          ? { verdict: { action: 'deny', reason: 'authority_incomplete' } }
          : { status: 'skipped', reason: 'max_in_flight' }),
      });
    } catch (e) {
      console.error('stage2 verdict:', e);
    }
    return Promise.resolve();
  }
  stage2InFlight++;
  const t0 = performance.now();
  const p = fn(input, AbortSignal.timeout(deadlineMs))
    .then(
      verdict => {
        if (isDeleted()) return;
        recordStage2Cost(inst, verdict, { run: opts?.run, person: opts?.person, onCost: opts?.onCost });
        inst.append('server', 'verdict', {
          ...common,
          verdict,
          elapsedMs: Math.round(performance.now() - t0),
        });
      },
      err => {
        const reason = sanitizeStage2Error(err);
        console.error(`stage2 verdict failed (${input.decisionId}):`, reason);
        if (isDeleted()) return;
        inst.append('server', 'verdict', {
          ...common,
          status: 'error',
          reason,
          elapsedMs: Math.round(performance.now() - t0),
        });
      },
    )
    .catch(e => {
      console.error('stage2 verdict:', e);
    })
    .finally(() => {
      releaseStage2Slot();
      pendingVerdicts.delete(p);
    });
  pendingVerdicts.add(p);
  return p;
}

export async function drainVerdicts(ms = 5000): Promise<void> {
  if (!pendingVerdicts.size) return;
  await Promise.race([Promise.allSettled([...pendingVerdicts]), new Promise(ok => setTimeout(ok, ms))]);
}

// Tests point a host at a stand-in.
export const upstreams: Record<string, string> = {};

const own = (host: string) => [openrouter, exa].find(s => s.host === host && process.env[s.key]);

export const intercepts = (a: CallRun, rawHost: string): 'intercept' | 'deny' | 'passthrough' => {
  const host = normalizeHostname(rawHost) ?? rawHost.toLowerCase();
  if (own(host) || linkHosts.get(a.links)?.has(host)) return 'intercept';
  const conns = connections();
  if (conns.some(c => (types[c.type].hosts?.(c) ?? []).some(h => !h.startsWith('*.') && h === host))) return 'intercept';
  const wildcardMatches = conns.filter(c => (types[c.type].hosts?.(c) ?? []).some(h => h.startsWith('*.') && covers(h, host)));
  if (!wildcardMatches.length) return 'passthrough';
  let ticks: string[] = [];
  try { ticks = lender(a.inst, a.n).logins; } catch {}
  return wildcardMatches.some(c => ticks.some(t => t.startsWith(`${loginOf(c).id}:${host}/`))) ? 'intercept' : 'deny';
};

const HOP = ['connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

// The sends going: each logged as sent, its answer not yet, and in-flight OpenRouter/Exa calls recording their cost.
const sending = new Set<IncomingMessage>();
const inFlight = new WeakMap<CallRun, Set<Promise<void>>>();
const abortHooks = new WeakMap<CallRun, Set<() => void>>();

export const hasCalls = (a: CallRun) => (inFlight.get(a)?.size ?? 0) > 0;
export function abortCalls(a: CallRun) {
  for (const fn of abortHooks.get(a) ?? []) fn();
}
export async function drainCalls(a: CallRun, ms = 5000) {
  const set = inFlight.get(a);
  if (!set?.size) return;
  await Promise.race([Promise.allSettled([...set]), new Promise(ok => setTimeout(ok, ms))]);
}

// Once the sends going are answered and logged, or `ms` on, as a stop waits (server.ts).
export async function answered(ms: number) {
  for (const until = Date.now() + ms; sending.size && Date.now() < until;) await new Promise(ok => setTimeout(ok, 100));
}

function parseEvents(text: string): any[] {
  const trimmed = text.trimStart();
  const raw = trimmed.startsWith('{') ? [trimmed]
    : text.split(/\r?\n/).filter(l => /^data:\s*\{/.test(l)).map(l => l.replace(/^data:\s*/, ''));
  const out: any[] = [];
  for (const s of raw) try { out.push(JSON.parse(s)); } catch {}
  return out;
}

async function providerText(r: Response): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const b of r.body ?? []) {
    if ((bytes += b.length) > 8 * 1024 * 1024) throw new Error('provider response exceeds 8 MiB');
    chunks.push(Buffer.from(b));
  }
  return Buffer.concat(chunks).toString();
}

const GEN_RETRIES_MS = [150, 400];
async function generationCost(genId: string, apiKey: string): Promise<number | undefined> {
  if (!apiKey) return undefined;
  const base = upstreams['openrouter.ai'] ?? 'https://openrouter.ai', signal = AbortSignal.timeout(4000);
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${base}/api/v1/generation?id=${encodeURIComponent(genId)}`, {
        headers: { authorization: `Bearer ${apiKey}` }, signal,
      });
      if (r.ok) {
        const d = JSON.parse(await providerText(r))?.data;
        const c = d?.total_cost ?? d?.usage;
        return typeof c === 'number' && Number.isFinite(c) ? c : undefined;
      }
      await r.body?.cancel();
      if (r.status !== 404 || i >= GEN_RETRIES_MS.length) return undefined;
    } catch {
      return undefined;
    }
    await new Promise(ok => setTimeout(ok, GEN_RETRIES_MS[i]));
  }
}

async function resolveCost(
  s: typeof openrouter | typeof exa, method: string, path: string, reqJson: any,
  status: number, headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  type: string, events: any[], bytes: number, cut: boolean, apiKey: string,
): Promise<{ cost: number; estimated: boolean }> {
  const nonBillable = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (s === openrouter && nonBillable) return { cost: 0, estimated: false };
  const inline = events.map(s.cost).findLast(x => x !== undefined);
  if (inline !== undefined) return { cost: inline, estimated: false };
  if (nonBillable) return { cost: 0, estimated: false };
  const streamed = type.includes('event-stream');
  if (s === openrouter) {
    const genId = openrouter.generationId(headers, events);
    if (genId && (status < 400 || cut || streamed || !path.endsWith('/images'))) {
      const charged = await generationCost(genId, apiKey);
      if (charged !== undefined) return { cost: charged, estimated: false };
    }
    if (status >= 400 && !cut && !streamed) return { cost: 0, estimated: false };
    return { cost: openrouter.estimate(path, reqJson, events, bytes), estimated: true };
  }
  if (status >= 400 && !cut && !streamed) return { cost: 0, estimated: false };
  return { cost: exa.estimate(path, reqJson), estimated: true };
}

export async function serverCall(
  serviceName: 'openrouter' | 'exa', path: string, json: Record<string, any>,
  cause: { kind: 'website-check' | 'try'; site?: string; person: string }, timeoutMs = 120_000, checkpoint?: () => void,
): Promise<{ ok: boolean; status: number; data: any; cost: number; estimated: boolean }> {
  const s = serviceName === 'openrouter' ? openrouter : exa;
  const apiKey = s === openrouter ? serverKey() : process.env[s.key] ?? '';
  const url = new URL(path, `https://${s.host}`), raw = Buffer.from(JSON.stringify(json));
  const out = s.check({ method: 'POST', url, headers: { 'content-type': 'application/json' }, json, body: raw }) ?? json;
  const target = `${upstreams[s.host] ?? `https://${s.host}`}${url.pathname}${url.search}`;
  let r: Response | undefined, text = '', failed: Error | undefined, abortedBetweenAttempts = false;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    for (let attempt = 0; ; attempt++) {
      checkpoint?.();
      r = await fetch(target, {
        method: 'POST', signal,
        headers: { authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(out),
      });
      if (s === openrouter && r.status === 429) {
        const delay = openrouter.retryDelayMs(attempt, r.headers.get('retry-after'));
        if (delay !== undefined) {
          await r.body?.cancel().catch(() => {});
          if (await openrouter.sleepAbortable(delay, signal)) {
            checkpoint?.();
            continue;
          }
          abortedBetweenAttempts = true;
          signal.throwIfAborted();
        }
      }
      break;
    }
    text = await providerText(r);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    failed = new Error(redactApiKeys((e as Error).message, apiKey));
  }
  const type = r?.headers.get('content-type') ?? '', events = parseEvents(text);
  const headers: Record<string, string> = {};
  r?.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (s === openrouter && r && !failed) keyOut(apiKey, r.status, events.at(-1), 'POST');
  const { cost, estimated } = abortedBetweenAttempts
    ? { cost: 0, estimated: false }
    : await resolveCost(s, 'POST', url.pathname, json, r?.status ?? 502, headers, type, events, Buffer.byteLength(text), !!failed, apiKey);
  if ((!failed && r!.status < 400) || cost > 0 || estimated) {
    recordCost({
      at: new Date().toISOString(), by: 'server', service: serviceName, kind: cause.kind,
      ...(cause.site && { site: cause.site }), person: cause.person, cost, ...(estimated && { estimated: true }),
    });
  }
  if (failed) throw Object.assign(failed, { cost, estimated });
  return { ok: r!.ok, status: r!.status, data: events.at(-1), cost, estimated };
}

export type CreditError = { at: string; message: string };
export type KeyInfo = {
  usage: number;
  usage_daily: number | null;
  limit: number | null;
  remaining: number | null;
  reset: string | null;
  fetched_at: string;
  low_credit: boolean;
  // Which of the server's keys calls use: OPENROUTER_API_KEY, or OPENROUTER_FALLBACK_KEY.
  key?: 'primary' | 'fallback';
  // What all the server's keys spent today, if OpenRouter said for each.
  usage_daily_all?: number | null;
  // Account-wide 402 credit exhaustion latched from a shared-key call, cleared on the next billable 2xx.
  credit_error?: CreditError;
};

// The server's OpenRouter keys: OPENROUTER_API_KEY, such as one with a daily limit, and OPENROUTER_FALLBACK_KEY, such as a monthly
// one, which calls use while the first has under RF_KEY_SWITCH_USD (50) left, or has answered 403 openrouter_key_limit, until a
// check finds its credit back, as once its limit resets. Account-wide 402 credit exhaustion never switches keys; instead it latches
// credit_error for admins until a shared-key billable call succeeds. Each key's state is OpenRouter's, fetched at most every
// RF_KEY_TTL_MS (3m), and just after each UTC midnight, when its daily limits reset (refreshKeys()).
type KeyState = { info: KeyInfo | null; at: number; inFlight: Promise<KeyInfo | null> | null };
const keyStates = new Map<string, KeyState>(), spent = new Set<string>();
let using: 'primary' | 'fallback' = 'primary', creditError: CreditError | null = null;
const switchUsd = () => Number(process.env.RF_KEY_SWITCH_USD ?? 50);
export const serverKeys = () => [process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_FALLBACK_KEY].filter((k): k is string => !!k);
function redactApiKeys(msg: string, ...extraKeys: Array<string | undefined>): string {
  const keys = new Set<string>([...serverKeys(), process.env.EXA_API_KEY ?? '', ...extraKeys.map(k => k ?? '')]);
  let out = msg;
  for (const k of keys) if (k) out = out.replaceAll(k, '[redacted]');
  return out;
}
export const openrouterCreditError = (): CreditError | null => creditError;

// Every key checked again now, as just after OpenRouter's daily limits reset at UTC midnight.
export function refreshKeys() {
  for (const st of keyStates.values()) st.at = 0;
  return keyStatus();
}

export function resetKeyCache() {
  keyStates.clear();
  spent.clear();
  using = 'primary';
  creditError = null;
}

// The key the server's calls to OpenRouter go with now; a switch is logged.
export function serverKey(): string {
  const primary = process.env.OPENROUTER_API_KEY ?? '', fallback = process.env.OPENROUTER_FALLBACK_KEY ?? '';
  const left = keyStates.get(primary)?.info?.remaining ?? null;
  const now = fallback && (spent.has(primary) || (left !== null && left < switchUsd())) ? 'fallback' : 'primary';
  if (now !== using) {
    using = now;
    act('server', { op: 'openrouter key', using: now, ...(left !== null && { primary_remaining: left }) });
    console.log(`OpenRouter calls now use the ${now} key${left !== null ? `, the primary having $${left.toFixed(2)} left` : ''}`);
    changes.emit('change', 'tree');
  }
  return now === 'fallback' ? fallback : primary;
}

// Track OpenRouter shared-key outcomes: switch to the fallback key ONLY on 403 openrouter_key_limit (never on 402 account-wide
// credits or policy/moderation 403s); latch 402 credit_error once per outage and clear it on the next billable 2xx.
export function keyOut(key: string, status = 403, body?: any, method = 'POST') {
  if (key !== process.env.OPENROUTER_API_KEY && key !== process.env.OPENROUTER_FALLBACK_KEY) return;
  if (status >= 200 && status < 300) {
    if (creditError && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      creditError = null;
      act('server', { op: 'openrouter credit', recovered: true });
      changes.emit('change', 'tree');
    }
    return;
  }
  if (status === 402) {
    if (!creditError) {
      const raw = typeof body?.error?.message === 'string' ? body.error.message.replace(/\s+/g, ' ').trim() : '';
      const cleaned = redactApiKeys(raw, key).slice(0, 200);
      const message = cleaned || 'OpenRouter account credits exhausted (402)';
      creditError = { at: new Date().toISOString(), message };
      const which = key === process.env.OPENROUTER_FALLBACK_KEY ? 'fallback' : 'primary';
      act('server', { op: 'openrouter credit', status: 402, key: which, message });
      console.error(`OpenRouter shared ${which} key answered 402: ${message}`);
      changes.emit('change', 'tree');
    }
    return;
  }
  if (status !== 403 || body?.error?.metadata?.limit_source !== 'openrouter_key_limit') return;
  if (key !== process.env.OPENROUTER_API_KEY || !process.env.OPENROUTER_FALLBACK_KEY) return;
  spent.add(key);
  serverKey();
}

export function isLowCredit(remaining: number | null, limit: number | null): boolean {
  if (remaining === null) return false;
  const lowUsd = Number(process.env.RF_LOW_CREDIT_USD ?? 50);
  return remaining < lowUsd || (limit !== null && limit > 0 && remaining < limit * 0.1);
}

// OpenRouter's view of the key calls use now, each of the server's keys checked again once its last check is RF_KEY_TTL_MS old, with
// label and key omitted.
export async function keyStatus(): Promise<KeyInfo | null> {
  const keys = serverKeys();
  if (!keys.length) {
    resetKeyCache();
    return null;
  }
  const prevLow = keyStates.get(serverKey())?.info?.low_credit ?? false;
  await Promise.all(keys.map(keyInfo));
  const k = serverKey(), info = keyStates.get(k)?.info;
  if (!info) return null;
  const low = isLowCredit(info.remaining, info.limit);
  if (low !== prevLow) changes.emit('change', 'tree');
  const daily = keys.map(k => keyStates.get(k)?.info?.usage_daily ?? null);
  return {
    ...info, low_credit: low, key: using,
    usage_daily_all: daily.includes(null) ? null : (daily as number[]).reduce((t, d) => t + d, 0),
    ...(creditError && { credit_error: creditError }),
  };
}

async function keyInfo(apiKey: string): Promise<KeyInfo | null> {
  const st = keyStates.get(apiKey) ?? { info: null, at: 0, inFlight: null };
  keyStates.set(apiKey, st);
  if (st.inFlight) return st.inFlight;
  if (st.at && Date.now() - st.at < Number(process.env.RF_KEY_TTL_MS ?? 180_000)) return st.info;
  st.inFlight = (async () => {
    try {
      const base = upstreams['openrouter.ai'] ?? 'https://openrouter.ai';
      const r = await fetch(`${base}/api/v1/key`, {
        headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000),
      });
      if (r.ok) {
        const d = JSON.parse(await providerText(r))?.data;
        if (d && typeof d.usage === 'number' && Number.isFinite(d.usage)) {
          const limit = typeof d.limit === 'number' && Number.isFinite(d.limit) ? d.limit : null;
          const remaining = typeof d.limit_remaining === 'number' && Number.isFinite(d.limit_remaining) ? d.limit_remaining : null;
          st.info = {
            usage: d.usage,
            usage_daily: typeof d.usage_daily === 'number' && Number.isFinite(d.usage_daily) ? d.usage_daily : null,
            limit,
            remaining,
            reset: typeof d.limit_reset === 'string' ? d.limit_reset : null,
            fetched_at: new Date().toISOString(),
            low_credit: isLowCredit(remaining, limit),
          };
          if (remaining === null || remaining >= switchUsd()) spent.delete(apiKey);
        }
      }
    } catch {
      // Keep last cached value until next TTL window; never expose the key or upstream error.
    } finally {
      st.at = Date.now();
      st.inFlight = null;
    }
    return st.info;
  })();
  return st.inFlight;
}

const expiredLogged = new WeakMap<CallRun, Set<string>>();
function logExpired(a: CallRun, login: string, since: string, name: string, runner: string) {
  let set = expiredLogged.get(a);
  if (!set) expiredLogged.set(a, set = new Set());
  const key = `${login}:${since}`;
  if (set.has(key)) return;
  set.add(key);
  a.inst.append('server', 'expired', { run: a.n, login, name, runner });
}

// Spec §2.5 PrefixReader: pauses a streamed write after reading <=64 KiB (distinguishing exact 64 KiB EOF from >64 KiB
// truncation) or 10s timeout so enforce-mode execpolicy inspects the body BEFORE dialing upstream, then replays buffered
// chunks + remaining live stream on allow with backpressure.
async function readStreamPrefix(
  req: IncomingMessage,
  maxBytes = MAX_PREFIX_BYTES,
  timeoutMs = 10_000,
): Promise<{ prefix: Buffer; replayChunks: Buffer[]; eof: boolean; timedOut: boolean; aborted: boolean }> {
  return new Promise(resolve => {
    const prefixChunks: Buffer[] = [];
    const overflowChunks: Buffer[] = [];
    let prefixLen = 0;
    let total = 0;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (eof: boolean, timedOut: boolean, aborted: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onAbort);
      req.off('close', onClose);
      if (!eof && !aborted) req.pause();
      const prefix = prefixChunks.length === 1
        ? prefixChunks[0]
        : prefixChunks.length
          ? Buffer.concat(prefixChunks, prefixLen)
          : Buffer.alloc(0);
      const replayChunks = overflowChunks.length ? [...prefixChunks, ...overflowChunks] : prefixChunks;
      resolve({ prefix, replayChunks, eof, timedOut, aborted });
    };
    const onData = (b: Buffer) => {
      if (!b.length) return;
      total += b.length;
      if (prefixLen < maxBytes) {
        const need = maxBytes - prefixLen;
        if (b.length <= need) {
          prefixChunks.push(b);
          prefixLen += b.length;
        } else {
          prefixChunks.push(b.subarray(0, need));
          prefixLen = maxBytes;
          overflowChunks.push(b.subarray(need));
        }
      } else {
        overflowChunks.push(b);
      }
      // Strictly distinguish exact 64 KiB EOF (wait for 'end') from >64 KiB (> maxBytes -> pause immediately).
      if (total > maxBytes) finish(false, false, false);
    };
    const onEnd = () => finish(true, false, false);
    const onAbort = () => finish(false, false, true);
    const onClose = () => { if (!req.readableEnded) finish(false, false, true); };
    if (req.readableEnded) return finish(true, false, false);
    timer = setTimeout(() => finish(false, true, false), timeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onAbort);
    req.once('close', onClose);
    req.resume();
  });
}

// A selected offer can survive a reconnect or even removal of its connection. Pin both before
// waiting for the body, metadata or renewal, then check the bearer actually obtained for this write.
function pinWrite(c: Connection, by: string, host: string) {
  const connection = () => readView<Record<string, unknown>>('connections.json', {})[c.name];
  const before = connection(), base = upstreams[host], { id, kind } = loginOf(c);
  const current = () => logins(by).find(l => l.id === id);
  const original = current(), generation = loginGeneration(original);
  return (selected?: Login, bearer?: string, permitted?: (scopes?: readonly string[]) => boolean) => {
    if (!before || connection() !== before || upstreams[host] !== base)
      throw new HttpError(409, `${c.name} settings changed during request; retry`);
    const now = selected ?? current();
    if (!generation || original?.kind !== kind || !now || now.kind !== kind || now.id !== id ||
        now.account !== original.account || loginGeneration(now) !== generation)
      throw new HttpError(409, `${c.name} login changed during request; retry`);
    if (original.expired || now.expired)
      throw Object.assign(new HttpError(409, `${c.name} login expired; reconnect on the Logins page`), { login: id, since: generation });
    if (bearer !== undefined && (!permitted?.(tokenScopes(by, id, generation, bearer)) ||
        ((kind === 'm365' || now.scopes !== undefined) && !permitted(now.scopes))))
      throw new HttpError(409, `${c.name} token expired or missing required permissions; reconnect on the Logins page`);
  };
}

// A custom adapter need not honour cancellation. Stop waiting even then; the monotonic deadline
// is also checked before dispatch in case a slow synchronous answer wins the timer race.
async function reviewWrite(decide: Decide, input: DecideInput, deadline: number, closed: AbortSignal, beforeRequest: () => void): Promise<Verdict> {
  const signal = AbortSignal.any([closed, AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())))]);
  const cancelled = Promise.withResolvers<Verdict>();
  const stop = () => cancelled.resolve({ action: 'deny', reason: 'stage2_error' });
  const check = () => {
    signal.throwIfAborted();
    beforeRequest();
  };
  signal.addEventListener('abort', stop, { once: true });
  let acquired = false;
  try {
    check();
    acquired = await acquireLiveApiStage2Slot(signal);
    if (!acquired) return { action: 'deny', reason: 'stage2_error' };
    check();
    return await Promise.race([cancelled.promise, decide(input, signal, check)]);
  } catch (err) {
    console.error(`stage2 verdict failed (${input.decisionId}):`, sanitizeStage2Error(err));
    return { action: 'deny', reason: 'stage2_error' };
  } finally {
    if (acquired) releaseLiveApiStage2Slot();
    signal.removeEventListener('abort', stop);
  }
}

export async function call(a: CallRun, rawHost: string, req: IncomingMessage, res: ServerResponse) {
  const host = normalizeHostname(rawHost) ?? rawHost.toLowerCase();
  const started = performance.now(), startedAt = new Date().toISOString();
  const method = req.method!;
  let name = host, path = redactEvidenceTarget(req.url ?? '/'), offer = '', privateDraft = false;
  const checkpoint = () => {
    if (a.stopped) throw new HttpError(409, 'run stopped');
    if (offer) return use(a.inst, a.n, offer);
    lender(a.inst, a.n);
  };
  const current = () => {
    try { checkpoint(); return true; }
    catch (e) { if (!(e instanceof HttpError)) throw e; return false; }
  };
  // A request that may write, to anything but the server's own services, is logged as it goes too, so a cut leaves it as sent,
  // and a stop waits for its answer.
  let sent: number | undefined, digest: { hash: Hash; size: number } | undefined, draftAttempt = false;
  let auditMeta: {
    effectiveMethod?: string;
    isWrite?: boolean;
    hdr?: Record<string, string>;
    hdrConflict?: true;
    actions?: SemanticAction[];
    completeness?: { transport: string; decode: string; extract: string; reasons?: string[] };
    dupKeys?: true;
    policy?: CompactPolicyDecision;
  } | undefined;
  const log = (status: number, bytes: number, more?: object) => {
    a.inst.append('agent', 'call', {
      run: a.n, name, method, path, status, bytes, startedAt,
      ...(sent && { sent }),
      ...(draftAttempt && { draftAttempt }),
      ...(digest && { sha256: digest.hash.copy().digest('hex'), size: digest.size }),
      ...(auditMeta && { ...auditMeta }),
      ...more,
    });
    sending.delete(req);
  };
  let jsonApi = false;
  let apiKey = '';
  try {
    const url = URL.parse(req.url!, `https://${host}`);
    if (!url) throw new HttpError(403, `invalid request target: ${path}`);
    const credentialTarget = path === REDACTED || redactEvidenceTarget(url.href) === REDACTED;
    if (credentialTarget) path = REDACTED;
    // A stale run can fail the first lender() check. Don't wait for a valid lease to mask the target.
    const draftTarget = host === 'graph.microsoft.com' && a.inst.id !== 'try' && !SAFE_METHODS.has(method) && isGraphDraftSend(url.pathname);
    if (draftTarget) { privateDraft = true; path = '/graph/draft/send'; }
    const link = a.links.get(url.href), s = link ? undefined : own(host);
    if (link) { name = link.name; if (!privateDraft && !credentialTarget) path = url.origin + sanitizePath(url.pathname); }
    // Of the connections that take the host, the one a tick names it under, as a Databricks workspace's warehouse does, or the first.
    const serving = link || s ? [] : connections().filter(c => types[c.type].hosts?.(c).some(h => covers(h, host)));
    jsonApi = !!s || serving.some(c => c.type === 'graph' || c.type === 'databricks');
    // The runner's own OpenRouter key, where they use it, in place of the server's, never falling back to it.
    const runner = a.runner, { by: runOwner, logins: ticked } = lender(a.inst, a.n), mine = s === openrouter ? logins(runner).find(l => l.id === 'openrouter' && l.enabled) : undefined;
    const c = serving.find(c => ticked.some(t => t.startsWith(`${loginOf(c).id}:${host}/`))) ?? serving[0];
    const draftSelected = draftTarget && graphDraftTrial(a.inst.seriesId, runOwner);
    const parsedMethods = parseSemanticMethods(method, req.headers);
    const bodyExpected = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
    const mayWrite = !SAFE_METHODS.has(parsedMethods.wireMethod) || !SAFE_METHODS.has(parsedMethods.effectiveMethod) ||
      parsedMethods.invalidOrConflictingOverride || bodyExpected;
    let runEntry = runEntries.get(a);
    if (c && !runEntry) {
      runEntry = logIndex(a.inst.log).runs.get(a.n)?.[0];
      if (runEntry) runEntries.set(a, runEntry);
    }
    const runAuth = runEntry?.authority as Authority | undefined;
    const instWorkspace = runAuth?.workspace ?? (c && a.inst.seriesId ? treeView().series[a.inst.seriesId]?.workspace : undefined);
    const instOwner = runAuth?.owner ?? a.runner;
    const scope = { workspaceId: instWorkspace, seriesId: a.inst.seriesId || undefined };
    const initialPolicy = c && mayWrite && resolveExecPolicyMode(scope) === 'enforce' ? loadExecPolicyConfig() : undefined;
    const pinned = c && initialPolicy ? pinWrite(c, runOwner, host) : undefined;
    const draftArmed = c?.type === 'graph' && draftSelected && !!initialPolicy;
    const repeatPolicy = () => (c?.type === 'graph' && graphRepeatTrial(a.inst.seriesId, runOwner)) ||
      needsRepeatReview(a.inst.seriesId, runOwner, runAuth);
    const repeatTrial = !!pinned && repeatPolicy();
    const draftDeadline = graphDraftDeadline(started, initialPolicy?.decide?.deadlineMs);
    const draftBase = upstreams[host] ?? url.origin;
    let authorizeDraft: ((check: () => void) => Promise<string>) | undefined;
    let bearer: string | undefined, permitted: ((scopes?: readonly string[]) => boolean) | undefined;
    const disconnected = () => req.aborted || res.destroyed || res.closed || res.writableEnded || res.socket?.destroyed;
    const prepare = () => {
      const selected = checkpoint();
      if (!pinned) return;
      if (disconnected() || (a.live && !a.live())) throw new HttpError(409, 'caller disconnected or run stopped');
      if (loadExecPolicyConfig() !== initialPolicy || resolveExecPolicyMode(scope) !== 'enforce' ||
          (draftTarget && draftSelected !== graphDraftTrial(a.inst.seriesId, runOwner)) || repeatTrial !== repeatPolicy())
        throw new HttpError(409, 'policy changed during request; retry');
      if (selected && selected.email !== runOwner) throw new HttpError(409, 'credential owner changed');
      pinned(selected?.login, bearer, permitted);
      return selected?.login;
    };
    jsonApi = !!s || c?.type === 'graph' || c?.type === 'databricks';
    name = link?.name ?? c?.name ?? s?.name ?? host;
    privateDraft = draftArmed || (draftSelected && !c && !link);
    path = privateDraft ? '/graph/draft/send' : credentialTarget ? REDACTED
      : link ? url.origin + sanitizePath(url.pathname) : redactAuditTarget(url.pathname + url.search);
    // A target such as //elsewhere/… or https://elsewhere/… would take the request, and the credential put in, to another host, and
    // one such as http://HOST/… to it in the clear.
    if (url.origin !== `https://${host}`) throw new HttpError(403, `${host} takes requests for https://${host}, not ${url.origin}`);
    if (method === 'TRACE') throw new HttpError(403, 'a TRACE would echo the credential put in');
    if (link) use(a.inst, a.n, link.offer);
    if (mine?.expired) throw Object.assign(new HttpError(409, `${runner}'s own OpenRouter key is out of credits: they save another, or stop using it, on the Logins page${resumeCopy(a.inst, a.n)}`), { login: 'openrouter', since: loginGeneration(mine) ?? '' });
    if (!link && !c && !s) throw new HttpError(403, `${redactEvidenceTarget(url.origin + url.pathname)} is no link a connection's answer gave this run`);
    // A draft send never has a body. Don't wait for one, or for credentials, just to refuse an unsupported send.
    if (draftArmed && bodyExpected) throw new HttpError(403, 'protected Graph draft send must not have a request body');
    // Gate granted links before policy: allow GET/HEAD on any link, and PUT/DELETE only on upload_session links.
    if (link) {
      const cleanMethod = parsedMethods.effectiveMethod === method && !parsedMethods.invalidOrConflictingOverride && !parsedMethods.attemptedDowngrade;
      const allowedOnLink = cleanMethod && (
        method === 'GET' || method === 'HEAD' ||
        (link.kind === 'upload_session' && (method === 'PUT' || method === 'DELETE'))
      );
      if (!allowedOnLink) throw new HttpError(403, `${method} is not allowed on this granted link`);
    }
    // A POST's or PATCH's body, a JSON one, or any to the server's own services, is read whole, for the policy, up to 32 MB, the
    // most any of their hosts takes; a JSON body goes on as the JSON it read, as it rewrote
    // it, never as bytes another parser might read otherwise, such as a key twice. A deployment's service streams through a bounded
    // 64 KiB prefix read first (keeping large binary and non-JSON streams flowing with backpressure), and continues buffering up to
    // 32 MB (forwarded verbatim) for JSON writes carrying a JSON/whitespace prefix or Content-Encoding.
    const isJson = /json/i.test(String(req.headers['content-type']));
    // A file's content, PUT …/content, streams on as its bytes, a JSON file's too.
    let raw: Buffer | undefined, lastSeg = '';
    try { lastSeg = decodeURIComponent(url.pathname.split('/').pop() ?? '').toLowerCase(); } catch {}
    const serviceUpstreamBase = c?.type === 'service' ? normalizeServiceUpstreamBase(c.url) : undefined;
    const serviceSnapshot = c?.type === 'service'
      ? { url: serviceUpstreamBase, key: c.key ?? '', updatedAt: c.updated_at ?? '' }
      : undefined;
    const verifyServiceConnection = () => {
      if (!serviceSnapshot || !c) return;
      const now = connections().find(x => x.name === c.name && x.type === 'service');
      if (
        !now ||
        normalizeServiceUpstreamBase(now.url) !== serviceSnapshot.url ||
        (now.key ?? '') !== serviceSnapshot.key ||
        (now.updated_at ?? '') !== serviceSnapshot.updatedAt
      ) {
        throw new HttpError(409, `${c.name} settings changed during request; retry`);
      }
    };
    if (
      !link && !draftArmed &&
      c?.type !== 'service' &&
      (s || ['POST', 'PATCH'].includes(method) || ['POST', 'PATCH'].includes(parsedMethods.effectiveMethod) || (method === 'PUT' && isJson && lastSeg !== 'content'))
    ) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const b of req as AsyncIterable<Buffer>) {
        if ((size += b.length) > 32 * 2 ** 20) throw new HttpError(413, `a request's body to ${host} holds 32 MB at most, but for a file's content, which streams`);
        chunks.push(b);
      }
      raw = Buffer.concat(chunks);
    }
    let json: any;
    let rawDupKeys = false;
    let decodedRequestEncoding = false;
    if (c?.type !== 'service' && isJson && raw?.length) {
      const rawEncHeader = Array.isArray(req.headers['content-encoding'])
        ? req.headers['content-encoding'].join(',')
        : typeof req.headers['content-encoding'] === 'string'
          ? req.headers['content-encoding']
          : '';
      const reqEnc = rawEncHeader.trim().toLowerCase();
      let jsonBuf = raw;
      if (reqEnc && reqEnc !== 'identity') {
        const maxOut = 32 * 2 ** 20;
        try {
          if (reqEnc === 'gzip' || reqEnc === 'x-gzip') jsonBuf = gunzipSync(raw, { maxOutputLength: maxOut });
          else if (reqEnc === 'deflate') jsonBuf = inflateSync(raw, { maxOutputLength: maxOut });
          else if (reqEnc === 'br') jsonBuf = brotliDecompressSync(raw, { maxOutputLength: maxOut });
          else if (reqEnc === 'zstd') jsonBuf = zstdDecompressSync(raw, { maxOutputLength: maxOut });
          else throw new HttpError(400, 'unsupported Content-Encoding on JSON request body');
          decodedRequestEncoding = true;
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, 'invalid compressed JSON request body');
        }
      }
      const rawText = jsonBuf.toString('utf8');
      try {
        json = JSON.parse(rawText);
      } catch {
        // Fixed diagnostic so malformed OpenRouter/Exa/API JSON never leaks prompt or body fragments into log.jsonl.
        throw new HttpError(400, 'invalid JSON request body');
      }
      if (!s) rawDupKeys = scanJsonDuplicateKeys(rawText);
    }
    const r = { method, url, headers: req.headers, json, body: raw, target: req.url! };
    let out = json, auth: Record<string, string> = {}, as = '', ticks: string[] = [], redirect: string | true | undefined, targetPath = url.pathname;
    prepare();
    if (c) {
      const checked = await types[c.type].check!(c, runOwner, ticks = ticked, r, prepare), login = loginOf(c) as EntraLogin;
      prepare();
      out = checked.json ?? json;
      redirect = checked.redirect;
      targetPath = checked.pathname ?? url.pathname;
      const selected = use(a.inst, a.n, offer = checked.offer);
      as = selected.email;
      if (pinned && as !== runOwner) throw new HttpError(409, 'credential owner changed');
      pinned?.(selected.login);
      if (c.type === 'service') {
        let k = process.env[`RF_SERVICE_KEY_${c.name.toUpperCase().replaceAll('-', '_')}`];
        if (c.key) {
          const b = Buffer.from(c.key, 'base64'), decipher = createDecipheriv('aes-256-gcm', key('seal.key'), b.subarray(0, 12)).setAAD(Buffer.from(`service\n${c.name}`));
          decipher.setAuthTag(b.subarray(12, 28));
          k = Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8');
        }
        if (!k) throw new HttpError(502, `${c.name}: set --key or RF_SERVICE_KEY_${c.name.toUpperCase().replaceAll('-', '_')}`);
        auth = { authorization: `Bearer ${k}`, 'x-rf-runner': as, 'x-rf-instance': a.inst.id, 'x-rf-run': String(a.n), 'x-rf-series': a.inst.seriesId, 'x-rf-workspace': a.inst.seriesId ? treeView().series[a.inst.seriesId]?.workspace ?? '' : '' };
      } else {
        const draft = draftArmed && offer.startsWith('m365:mail:') && isGraphDraftSend(targetPath);
        if (pinned) permitted = draft ? scopes => graphDraftScopesAvailable(scopes, offer !== `m365:mail:${as}`)
          : c.type === 'graph' ? scopes => graphScopesAvailable(scopes, checked.requiredScopes ?? [])
          : scopes => c.type === 'databricks' && !!scopes?.some(s => login.scope.includes(s) || s === 'user_impersonation');
        const authorize = async (check: () => void) => {
          bearer = await token(as, login.id, login.scope, check);
          if (pinned) check();
          return auth.authorization = `Bearer ${bearer}`;
        };
        if (draft) authorizeDraft = authorize;
        else await authorize(prepare);
      }
    }
    if (s) {
      // The key goes in both headers SDKs send one in: Authorization, and x-api-key, as Anthropic's, Pi's among them, and Exa's do.
      out = s.check(r);
      if (s === openrouter) {
        const now = logins(runner).find(l => l.id === 'openrouter');
        const nowEnabled = !!now?.enabled;
        if (mine ? (!nowEnabled || now!.since !== mine.since || now!.expired) : nowEnabled)
          throw new HttpError(409, 'the selected model key changed before sending; retry under current consent');
      }
      apiKey = mine ? secret(runner, 'openrouter') : s === openrouter ? serverKey() : process.env[s.key]!;
      auth = { authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey };
    }
    let body = out === undefined ? raw : Buffer.from(JSON.stringify(out));
    const rewroteEncodedBody = decodedRequestEncoding && out !== undefined;
    prepare();
    if (link) use(a.inst, a.n, link.offer);

    // Unified RequestDescriptor + pure transport projection + execpolicy admission for non-LLM, non-link API connections.
    const isWrite =
      !SAFE_METHODS.has(parsedMethods.wireMethod) ||
      !SAFE_METHODS.has(parsedMethods.effectiveMethod) ||
      parsedMethods.invalidOrConflictingOverride ||
      (body !== undefined ? body.length > 0 : bodyExpected);
    let prefixChunks: Buffer[] | undefined;
    let prefixEof = false;
    let deferredJudge: DecideInput | undefined;
    let beforeDial: (() => void) | undefined;
    if (!s && !link) {
      // Whole-body extraction when already buffered; single readStreamPrefix mechanism for body-bearing streamed writes in all modes.
      let effectiveRaw: Buffer | undefined = body !== undefined ? body : (!bodyExpected ? Buffer.alloc(0) : undefined);
      let bodyComplete = effectiveRaw !== undefined;
      let transport: 'complete' | 'truncated' | 'not-read' = effectiveRaw !== undefined ? 'complete' : 'not-read';
      let transportReasons: string[] | undefined;

      if (body === undefined && isWrite && bodyExpected) {
        const pr = await readStreamPrefix(req, MAX_PREFIX_BYTES, 10_000);
        if (pr.aborted) {
          if (!res.headersSent) res.destroy();
          return;
        }
        prefixChunks = pr.replayChunks;
        prefixEof = pr.eof;
        if (pr.timedOut) {
          effectiveRaw = undefined;
          bodyComplete = false;
          transport = 'not-read';
          transportReasons = ['prefix-timeout'];
        } else {
          const reqEncHeader = Array.isArray(req.headers['content-encoding'])
            ? req.headers['content-encoding'].join(',')
            : typeof req.headers['content-encoding'] === 'string'
              ? req.headers['content-encoding']
              : '';
          const hasNonIdentityEnc = Boolean(reqEncHeader.trim() && reqEncHeader.trim().toLowerCase() !== 'identity');
          const shouldBufferServiceJson =
            !pr.eof &&
            c?.type === 'service' &&
            isJson &&
            (hasDeclaredJsonValuePrefix(pr.prefix) || hasNonIdentityEnc);
          if (shouldBufferServiceJson) {
            const chunks: Buffer[] = [...pr.replayChunks];
            let size = chunks.reduce((n, b) => n + b.length, 0);
            if (size > 32 * 2 ** 20) throw new HttpError(413, `a request's body to ${host} holds 32 MB at most, but for a file's content, which streams`);
            for await (const b of req as AsyncIterable<Buffer>) {
              if ((size += b.length) > 32 * 2 ** 20) throw new HttpError(413, `a request's body to ${host} holds 32 MB at most, but for a file's content, which streams`);
              chunks.push(b);
            }
            body = Buffer.concat(chunks);
            prefixChunks = undefined;
            prefixEof = false;
            effectiveRaw = body;
            bodyComplete = true;
            transport = 'complete';
            transportReasons = undefined;
          } else {
            effectiveRaw = pr.prefix;
            bodyComplete = pr.eof;
            transport = pr.eof ? 'complete' : 'truncated';
            if (!pr.eof) {
              transportReasons = c?.type === 'graph' && method === 'PUT' && lastSeg === 'content'
                ? ['prefix-only', 'file-content-stream']
                : ['prefix-only'];
            }
          }
        }
        // Recheck run/authority/offer and service connection settings after awaiting streamed prefix/buffered body bytes.
        prepare();
        verifyServiceConnection();
      }

      const cfg = loadExecPolicyConfig();
      const effectiveMode = resolveExecPolicyMode(scope);
      if (isWrite && effectiveMode === 'enforce' && !pinned) throw new HttpError(409, 'policy changed during request; retry');
      const guardedDraft = draftArmed && offer.startsWith('m365:mail:') && isGraphDraftSend(targetPath);
      if (guardedDraft) {
        privateDraft = true;
        path = '/graph/draft/send'; // No mailbox or draft ID in the trial audit or judge projection.
      }
      const descHeaders = rewroteEncodedBody
        ? Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'content-encoding'))
        : req.headers;
      const { descriptor, methods, bodyPreview } = buildApiRequestDescriptor({
        connection: name,
        rawDupKeys: rawDupKeys || undefined,
        method,
        methods: parsedMethods,
        url: new URL(`${url.origin}${guardedDraft ? path : targetPath + url.search}`),
        headers: descHeaders,
        rawBody: effectiveRaw,
        bodyComplete,
        transport,
        transportReasons,
      });
      const admissionAtSeq = logHeadSeq(a.inst.log);
      const projHash = computeProjectionHash(descriptor.safe);

      let decision: Decision = cfg.configError
        ? { decisionId: randomUUID(), mode: 'enforce', action: 'deny', ruleId: 'policy_config_error', projHash }
        : {
            ...stage1(descriptor.safe, { mode: effectiveMode }),
            projHash,
          };

      let context: ReturnType<typeof evidence> | undefined;
      const setAudit = () => {
        auditMeta = Object.fromEntries(Object.entries({
          effectiveMethod: methods.effectiveMethod !== method ? methods.effectiveMethod : undefined,
          isWrite: descriptor.safe.isWrite,
          hdr: methods.hdr,
          hdrConflict: methods.hdrConflict || undefined,
          actions: !credentialTarget && descriptor.safe.actions.length ? descriptor.safe.actions : undefined,
          completeness: descriptor.safe.completeness,
          dupKeys: descriptor.safe.dupKeys,
          policy: { ...compactDecision(decision), atSeq: admissionAtSeq, ...(context && { evidence: context }) },
        }).filter(([, v]) => v !== undefined)) as typeof auditMeta;
      };

      const refusePolicy = (incomplete = false) => {
        // A new sign-off can't resolve missing evidence. Expose that local hold,
        // never the verdict's reason or any part of a person's instruction.
        const ruleId = incomplete ? 'authority_incomplete' : decision.ruleId;
        setAudit();
        log(403, 0, { refused: `blocked by policy: ${ruleId}` });
        if (res.headersSent) return void res.destroy();
        if (jsonApi) res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', connection: 'close' }).end(`${JSON.stringify({ error: { code: 'rf_policy', ruleId, decisionId: decision.decisionId } })}\n`);
        else res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(`blocked by policy: ${ruleId} (decisionId=${decision.decisionId})\n`);
      };

      if (cfg.configError || (effectiveMode !== 'observe' && decision.action === 'deny')) {
        refusePolicy();
        return;
      }

      if (decision.action === 'escalate' && credentialTarget) {
        decision.stage2 = { action: 'deny', reason: 'evidence_uninspectable' };
        if (effectiveMode === 'enforce') return refusePolicy();
      } else if (decision.action === 'escalate') {
        const decide = resolveDecider(cfg);
        const deadlineMs = cfg.decide?.deadlineMs ?? 8000;
        // Raw bytes and headers are for the local operation check only. Do not
        // attach them to the judge payload, repeat terms, request log or audit.
        const operation = { host, method, target: req.url!, pathname: targetPath, search: url.search, headers: req.headers, offer, raw, body };
        const authorityOpts = {
          owner: instOwner,
          epoch: runAuth?.epoch,
          workspace: runAuth?.workspace,
          autonomous: runAuth?.autonomous,
          run: a.n,
          ...(c && effectiveMode === 'enforce' && { live: { connection: c.name, operation } }),
        };
        const buildDecideInput = ({ authority, task }: ReturnType<typeof buildRunAuthorityAndTask>): DecideInput => {
          context = evidence(authority);
          return {
            decisionId: decision.decisionId,
            ruleId: decision.ruleId,
            stage1Action: decision.action,
            projHash,
            task,
            authority,
            req: descriptor.safe,
            ...(bodyPreview !== undefined && { bodyPreview }),
          };
        };
        if (effectiveMode === 'enforce') {
          const deadline = guardedDraft ? draftDeadline : performance.now() + deadlineMs;
          const closed = new AbortController(), close = () => closed.abort();
          const reviewed = buildRunAuthorityAndTask(a.inst, { ...authorityOpts, uptoSeq: admissionAtSeq });
          const reviewedSnapshot = JSON.stringify(reviewed);
          // An outbound recheck can stop a second read or key retry. The adapter
          // may translate that stop to a generic denial; retain the local cause.
          let incomplete = reviewed.authority.incomplete;
          const authorityFailure = () => {
            const latest = buildRunAuthorityAndTask(a.inst, authorityOpts);
            if (latest.authority.incomplete) {
              incomplete = true;
              return 'authority_incomplete';
            }
            return JSON.stringify(latest) !== reviewedSnapshot ? 'authority_changed' : undefined;
          };
          const staleReason = () => {
            if (loadExecPolicyConfig() !== cfg || resolveExecPolicyMode(scope) !== effectiveMode || resolveDecider(cfg) !== decide)
              return 'policy_changed';
            prepare();
            verifyServiceConnection();
            const changed = authorityFailure();
            if (changed) return changed;
            if (closed.signal.aborted || disconnected() || performance.now() >= deadline)
              return guardedDraft ? 'draft_evidence_timeout' : 'stage2_error';
          };
          const beforeRequest = () => {
            if (staleReason()) throw new HttpError(409, 'API review is no longer current');
          };
          const input = buildDecideInput(reviewed);
          const hasRules = !!reviewed.authority.repeatApprovals?.length;
          // No fallback to a read classification or an unbound allow after the
          // daily claim, Stop, or an unsupported operation filters out the rule.
          const classify = hasRules || (repeatTrial && c?.type !== 'graph');
          const needsChange = guardedDraft || (c?.type === 'graph' && (repeatTrial || hasRules));
          if (classify) input.classifyEffect = true;
          if (needsChange) input.requireChangeApproval = true;
          const authorizedChange = (v: Verdict) => includesApproval(reviewed.authority, v.approval)
            && (v.effect === 'change' || (v.effect === undefined && !classify));
          if (reviewed.authority.incomplete) {
            decision.stage2 = { action: 'deny', reason: 'authority_incomplete' };
          } else if (needsChange && !reviewed.authority.signedProposals.length && !hasRules) {
            decision.stage2 = { action: 'deny', reason: 'draft_no_approval' };
          } else if (!decide) {
            decision.stage2 = { action: 'deny', reason: 'no_decider' };
          } else {
            res.once('close', close);
            try {
              decision.stage2 = guardedDraft ? await reviewGraphDraftSend({
                pathname: targetPath, search: url.search, method, hasBody: bodyExpected || !!body?.length,
                headers: req.headers, base: draftBase, authorize: authorizeDraft!, runner: as, offer,
                deadline, signal: closed.signal, authorityCurrent: () => !authorityFailure(), authorizedChange,
                checkpoint: () => {
                  if (!authorizeDraft || resolveDecider(cfg) !== decide)
                    throw new HttpError(409, 'draft send access changed');
                  const login = prepare();
                  if (bearer === undefined && login?.scopes && !permitted?.(login.scopes))
                    throw new HttpError(409, 'draft send credential lacks current scopes');
                },
              }, (graphDraftSend, signal, check) => decide({ ...input, graphDraftSend }, signal, check))
                : await reviewWrite(decide, input, deadline, closed.signal, beforeRequest);
            } finally { res.off('close', close); }
          }
          recordStage2Cost(a.inst, decision.stage2, {
            run: a.n,
            person: a.runner,
            onCost: (c, est) => {
              a.cost += c;
              if (est) a.estimated = true;
            },
          });
          // A read-only SQL POST can pass without borrowing a write rule.
          const read = !needsChange && classify && decision.stage2.effect === 'read' && decision.stage2.approval === undefined;
          if (decision.stage2.action === 'allow' && (needsChange || classify || decision.stage2.approval !== undefined)
              && !read && !authorizedChange(decision.stage2)) {
            const { model, pAllow, confidence, cost, estimated } = decision.stage2;
            decision.stage2 = {
              action: 'deny',
              reason: 'no_matching_approval',
              ...(model !== undefined && { model }),
              ...(pAllow !== undefined && { pAllow }),
              ...(confidence !== undefined && { confidence }),
              ...(cost !== undefined && { cost }),
              ...(estimated !== undefined && { estimated }),
            };
          }
          if (decision.stage2.action !== 'allow') {
            refusePolicy(incomplete);
            return;
          }
          if ((a.live && !a.live()) || a.stopped || !current()) {
            throw new HttpError(409, 'run stopped');
          }
          // Check after the wait, and once more at the dial: even writing the send audit can
          // outlast the review or trigger synchronous listeners.
          const changed = staleReason();
          if (changed) {
            decision.stage2 = { ...(guardedDraft && decision.stage2), action: 'deny', reason: changed };
            refusePolicy(changed === 'authority_incomplete');
            return;
          }
          const ref = decision.stage2.approval;
          beforeDial = () => {
            beforeRequest();
            if (typeof ref !== 'string') return;
            // The send audit itself can run synchronous listeners. Do not spend
            // the day until everything else has passed, including that last check.
            let claimed = false;
            try { claimed = !!c && claimApiRepeat(a.inst, a.n, c.name, operation, ref, reviewed.repeatRevision); }
            catch { /* An uncertain marker cannot release this request. */ }
            draftAttempt = claimed && !!reviewed.authority.repeatApprovals?.some(r => r.id === ref && r.draft);
            if (!claimed || closed.signal.aborted || disconnected() || performance.now() >= deadline)
              throw new HttpError(409, 'cannot verify repeat attempt; check the destination before retrying');
          };
        } else if (decide) {
          // This write does not wait for the judge. Review the case that was sent, not later changes.
          deferredJudge = buildDecideInput(buildRunAuthorityAndTask(a.inst, { ...authorityOpts, uptoSeq: admissionAtSeq }));
        }
      }

      if (descriptor.safe.isWrite || decision.action !== 'allow' || methods.hdr || methods.hdrConflict || descriptor.safe.dupKeys) {
        setAudit();
      }
    }

    if (!s && isWrite) {
      if (c?.type === 'service') digest = { hash: createHash('sha256'), size: 0 };
      sent = a.inst.append('agent', 'send', {
        run: a.n, name, method, path,
        ...(auditMeta?.effectiveMethod && { effectiveMethod: auditMeta.effectiveMethod }),
      }).seq;
      sending.add(req);
    } else if (s) {
      sending.add(req);
    }
    const doneWork = Promise.withResolvers<void>();
    if (s || sent !== undefined) {
      let set = inFlight.get(a);
      if (!set) inFlight.set(a, set = new Set());
      set.add(doneWork.promise);
    }
    const registerAbort = (fn: () => void) => {
      let set = abortHooks.get(a);
      if (!set) abortHooks.set(a, set = new Set());
      set.add(fn);
      return () => set!.delete(fn);
    };
    const verifyModelKey = () => {
      if (a.stopped || !current()) throw new HttpError(409, 'run stopped');
      if (s === openrouter) {
        const now = logins(runner).find(l => l.id === 'openrouter');
        const nowEnabled = !!now?.enabled;
        if (mine ? (!nowEnabled || now!.since !== mine.since || loginGeneration(now) !== loginGeneration(mine) || now!.expired) : nowEnabled)
          throw new HttpError(409, 'the selected model key changed before retrying; retry under current consent');
      }
    };
    try {
      beforeDial?.();
      // A Location where the check lets one go, as a redirect's, is a link for this run before the run can follow it.
      const answer = await forward(`${c?.type === 'service' ? (serviceUpstreamBase ?? c.url) : upstreams[host] ?? url.origin}${targetPath}${url.search}`, req, res, {
        auth, body, stripContentEncoding: rewroteEncodedBody, digest, prefixChunks, prefixEof, keep: !link && c?.type !== 'service', service: !!s, retry429: s === openrouter, registerAbort,
        beforeRetry: s === openrouter ? verifyModelKey : undefined,
        location: to => { const l = URL.parse(to); if (l && (redirect === true || l.origin === redirect)) addLink(a, l, { name, offer, kind: 'redirect' }); },
      });
      // An answer's links go through for this run; what a service's answer cost, whole, in its stream's events, from OpenRouter's
      // generation endpoint, or estimated where none could be learned, adds to the run's as it comes.
      if (c && types[c.type].links && /json/i.test(answer.type)) {
        if (answer.invalidJson) console.error(`${name}: invalid JSON metadata on ${method} ${privateDraft ? path : targetPath} (${answer.status}, ${answer.bytes} bytes)`);
        if (answer.parsed !== undefined && current()) {
          try {
            const links = await types[c.type].links!(answer.parsed, targetPath, as, ticks, checkpoint, method, answer.status);
            checkpoint();
            for (const entry of links) {
              const rawUrl = typeof entry === 'string' ? entry : entry.url;
              const kind: LinkKind = typeof entry === 'string' ? 'download' : entry.kind;
              addLink(a, new URL(rawUrl), { name, offer, kind });
            }
          } catch (e) { if (current()) throw e; }
        }
      }
      const { cost, estimated } = !s ? { cost: 0, estimated: false }
        : await resolveCost(s, method, url.pathname, json, answer.status, answer.headers, answer.type, answer.events, answer.bytes, !!answer.cut, apiKey);
      a.cost += cost;
      if (estimated) a.estimated = true;
      if (s && (cost > 0 || estimated)) {
        const at = new Date().toISOString(), svc = s === openrouter ? 'openrouter' : 'exa';
        if (a.inst.id === 'try' && a.n === 0) {
          recordCost({ at, by: 'server', service: svc, kind: 'try', person: runner, cost, ...(estimated && { estimated: true }), ...(mine && { own: true }) });
        } else if (a.n > 0) {
          recordCost({ at, service: svc, inst: a.inst.id, run: a.n, person: runner, cost, ...(estimated && { estimated: true }), ...(mine && { own: true }) });
        }
      }
      const failed = answer.failed && redactApiKeys(answer.failed, apiKey);
      const usage = s === openrouter ? openrouter.telemetry(answer.events, !!answer.cut) : undefined;
      log(failed ? 502 : answer.status, failed ? 0 : answer.bytes, s ? { ...(typeof json?.model === 'string' && json.model && { model: json.model }), cost, ...(estimated && { estimated: true }), ...usage, ...(failed && { failed }) } : answer.incomplete ? { incomplete: true } : undefined);
      if (s === openrouter && !mine && !answer.failed) keyOut(apiKey, answer.status, answer.events.at(-1), method);
      if (mine && answer.status === 402) {
        // A revoked lease, a disabled key, or a replacement key must not receive a late expiry.
        if (!current()) return;
        const now = logins(runner).find(l => l.id === mine.id);
        if (!now?.enabled || now.since !== mine.since || loginGeneration(now) !== loginGeneration(mine)) return;
        saveLogin(runner, { ...now, expired: true });
        logExpired(a, 'openrouter', loginGeneration(now) ?? '', 'OpenRouter', runner);
      }
    } finally {
      sending.delete(req);
      inFlight.get(a)?.delete(doneWork.promise);
      doneWork.resolve();
      // Judged whether or not the upstream answered: a reset write may still have reached it.
      if (deferredJudge) {
        void judgeLater(a.inst, deferredJudge, {
          run: a.n,
          person: a.runner,
          onCost: (c, est) => {
            a.cost += c;
            if (est) a.estimated = true;
          },
        });
      }
    }
  } catch (e) {
    // A refusal, or an expired login, is the server's answer; anything else, a failure to reach the host.
    const err = e as Error & { status?: number; login?: string; since?: string }, status = e instanceof HttpError ? err.status! : 502;
    const msg = privateDraft
      ? sent === undefined ? 'protected Graph draft send refused before dispatch' : 'protected Graph draft send result unavailable'
      : hasCredentialEvidence(err.message) ? 'request failed on a protected URL' : scrubText(redactApiKeys(err.message, apiKey)).text;
    if (err.login && current()) logExpired(a, err.login, err.since ?? '', byLogin(err.login) ? loginOf(byLogin(err.login)!).name : err.login, a.runner);
    log(status, 0, e instanceof HttpError ? { refused: msg } : { failed: msg });
    if (res.headersSent) return void res.destroy();
    if (jsonApi) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(`${JSON.stringify({ error: { code: 'rf_proxy', message: msg } })}\n`);
    else res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(`${msg}\n`);
  }
}

// The request goes on as it came, but for its credential and the hop's own headers; the answer comes back as it is, its Location
// told first, and, where it's kept, JSON as text or an event stream's data events scanned as chunks pass without buffering the
// stream. A run gone before its answer on a non-service write leaves it read to its end; on an OpenRouter or Exa stream, closing
// cancels the upstream stream so its partial cost can be looked up.
function maxKeepBytes(): number {
  const raw = process.env.RF_PROXY_META_BYTES;
  if (raw === undefined || !raw.trim()) return 8 * 1024 * 1024;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8 * 1024 * 1024;
}

function forward(target: string, req: IncomingMessage, res: ServerResponse, o: {
  auth: Record<string, string>; body?: Buffer; stripContentEncoding?: boolean; digest?: { hash: Hash; size: number };
  prefixChunks?: Buffer[];
  prefixEof?: boolean;
  keep: boolean;
  service?: boolean; retry429?: boolean; beforeRetry?: () => void; registerAbort?: (fn: () => void) => () => void; location(to: string): void;
}) {
  return new Promise<{ status: number; bytes: number; type: string; text: string; parsed?: unknown; invalidJson?: boolean; events: any[]; headers: IncomingHttpHeaders; cut?: boolean; incomplete?: boolean; failed?: string }>((ok, fail) => {
    // X-RF- headers are the server's, X_RF_ too, which some servers read as the same.
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'authorization' && k !== 'host' && !HOP.includes(k) && !/^x[-_]rf[-_]/.test(k) && !(o.stripContentEncoding && k === 'content-encoding')));
    let settled = false, unregister: (() => void) | undefined, retryTimer: NodeJS.Timeout | undefined;
    const clearRetry = () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; } };
    const done = (v: { status: number; bytes: number; type: string; text: string; parsed?: unknown; invalidJson?: boolean; events: any[]; headers: IncomingHttpHeaders; cut?: boolean; incomplete?: boolean; failed?: string }) => {
      if (settled) return;
      settled = true;
      clearRetry();
      unregister?.();
      ok(v);
    };
    const die = (e: Error) => {
      if (settled) return;
      settled = true;
      clearRetry();
      unregister?.();
      fail(e);
    };
    const canRetry429 = !!o.retry429 && (o.body !== undefined || ['GET', 'HEAD', 'OPTIONS'].includes(req.method!));
    const sendAttempt = (attempt: number) => {
      if (settled) return;
      unregister?.();
      unregister = undefined;
      if (attempt > 0 && o.beforeRetry) {
        try {
          o.beforeRetry();
        } catch (e) {
          return die(e as Error);
        }
      }
      const up = (target.startsWith('https:') ? httpsRequest : httpRequest)(target, {
        // A chunked body goes on chunked: Node sends a GET's, DELETE's or OPTIONS' otherwise unframed, as a request of its own.
        method: req.method, headers: { ...headers, ...(o.body ? { 'content-length': String(o.body.length) } : req.headers['transfer-encoding'] && { 'transfer-encoding': 'chunked' }), ...o.auth },
      }, r => {
        if (canRetry429 && r.statusCode === 429 && !res.destroyed && !res.closed) {
          const delay = openrouter.retryDelayMs(attempt, r.headers['retry-after']);
          if (delay !== undefined) {
            r.on('error', () => {});
            r.resume();
            unregister?.();
            unregister = undefined;
            const cancelWait = () => {
              clearRetry();
              if (settled) return;
              res.destroy();
              done({ status: 429, bytes: 0, type: '', text: '', events: [], headers: r.headers });
            };
            if (o.service) unregister = o.registerAbort?.(cancelWait);
            res.once('close', cancelWait);
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              res.off('close', cancelWait);
              unregister?.();
              unregister = undefined;
              sendAttempt(attempt + 1);
            }, delay);
            return;
          }
        }
        if (r.headers.location) o.location(r.headers.location);
      // A status Node won't send on, such as 099, fails the request, as an unreadable answer does below.
      try {
        res.writeHead(r.statusCode!, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.includes(k))));
      } catch (e) {
        up.destroy();
        return die(e as Error);
      }
      const type = String(r.headers['content-type']), isSse = type.includes('event-stream'), isJson = /json/i.test(type);
      const kept: Buffer[] = [], events: any[] = [], enc = String(r.headers['content-encoding'] ?? '').trim().toLowerCase(), isGzip = enc === 'gzip' || enc === 'x-gzip';
      let bytes = 0, cut = false, carry = '', oversized = false;
      const pushLine = (line: string) => {
        if (!/^data:\s*\{/.test(line)) return;
        let e: any;
        try { e = JSON.parse(line.replace(/^data:\s*/, '')); } catch { return; }
        const summary = events[0] ??= { usage: {}, output_chars: 0 };
        summary.id ??= openrouter.generationId({}, [e]);
        const u = e?.usage ?? e?.response?.usage ?? e?.message?.usage;
        for (const field of ['prompt_tokens', 'input_tokens', 'output_tokens', 'completion_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
          if (typeof u?.[field] === 'number') summary.usage[field] = Math.max(summary.usage[field] ?? 0, u[field]);
        }
        for (const field of ['prompt_tokens_details', 'input_tokens_details', 'cache_creation']) {
          for (const token of ['cached_tokens', 'cache_write_tokens', 'ephemeral_1h_input_tokens']) {
            if (typeof u?.[field]?.[token] === 'number') {
              const details = summary.usage[field] ??= {};
              details[token] = Math.max(details[token] ?? 0, u[field][token]);
            }
          }
        }
        const charged = openrouter.cost(e);
        if (charged !== undefined) summary.usage.cost = charged;
        const stopReason = openrouter.extractStopReason(e);
        if (stopReason !== undefined) summary.reason = stopReason;
        const exaCost = exa.cost(e);
        if (exaCost !== undefined) summary.costDollars = { total: exaCost };
        const delta = e?.delta?.text ?? e?.delta?.partial_json ?? e?.choices?.[0]?.delta?.content ?? e?.delta;
        if (typeof delta === 'string') summary.output_chars += delta.length;
      };
      const feedText = (chunk: string) => {
        const parts = chunk.split('\n');
        for (let i = 0; i < parts.length; i++) {
          if (!oversized) {
            if (carry.length + parts[i].length > 1024 * 1024) { carry = ''; oversized = true; }
            else carry += parts[i];
          }
          if (i < parts.length - 1) {
            if (!oversized) pushLine(carry);
            carry = '';
            oversized = false;
          }
        }
      };
      const decoder = o.keep && o.service && isSse ? new StringDecoder('utf8') : undefined;
      const unzip = decoder && (isGzip ? createGunzip() : enc === 'deflate' ? createInflate() : enc === 'br' ? createBrotliDecompress() : enc === 'zstd' ? createZstdDecompress() : undefined);
      const decoded = unzip && new Promise<void>(resolve => {
        unzip.on('data', (b: Buffer) => feedText(decoder!.write(b)));
        unzip.once('end', resolve);
        unzip.once('close', resolve);
        unzip.once('error', () => { cut = true; resolve(); });
      });
      const maxKeep = maxKeepBytes();
      let tooBig = false;
      r.on('data', (b: Buffer) => {
        bytes += b.length;
        if (decoder) {
          if (unzip) unzip.write(b);
          else feedText(decoder.write(b));
        } else if (o.keep && isJson) {
          if (bytes > maxKeep) { kept.length = 0; tooBig = true; }
          else if (!tooBig) kept.push(b);
        }
      });
      const finishAnswer = () => {
        if (decoder) {
          feedText(decoder.end());
          if (carry) { pushLine(carry); carry = ''; }
        }
        let text = '', parsed: unknown, invalidJson = false, failed: string | undefined;
        if (o.keep && isJson && kept.length && !tooBig) {
          const raw = Buffer.concat(kept);
          try {
            const options = { maxOutputLength: maxKeep };
            text = (isGzip ? gunzipSync(raw, options) : enc === 'deflate' ? inflateSync(raw, options) : enc === 'br' ? brotliDecompressSync(raw, options) : enc === 'zstd' ? zstdDecompressSync(raw, options) : raw).toString();
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') {
              res.destroy();
              if (!o.service) { die(e as Error); return { status: r.statusCode!, bytes, type, text, events, headers: r.headers }; }
              cut = true;
              failed = (e as Error).message;
            }
          }
          if (text) {
            try {
              parsed = JSON.parse(text);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed);
            } catch {
              invalidJson = true;
            }
          }
        }
        return { status: r.statusCode!, bytes, type, text, parsed, ...(invalidJson && { invalidJson: true }), events, headers: r.headers, ...(cut && { cut: true }), ...(failed && { failed }) };
      };
      const abortStream = () => {
        if (r.readableEnded || settled) return;
        cut = true;
        unzip?.destroy();
        up.destroy();
        res.destroy();
        done(finishAnswer());
      };
      unregister?.();
      if (o.service) unregister = o.registerAbort?.(abortStream);
      const holdEnd = o.keep && isJson && (isGzip || enc === 'deflate' || enc === 'br' || enc === 'zstd');
      if (res.closed) {
        if (o.service && isSse) return abortStream();
        r.resume();
      } else {
        r.pipe(res, { end: !holdEnd }).once('close', () => {
          if (o.service && isSse && !r.readableEnded) abortStream();
          else r.resume();
        });
      }
      r.on('end', async () => {
        if (unzip) {
          unzip.end();
          await decoded;
        }
        const answer = finishAnswer();
        if (settled) return;
        if (holdEnd && !answer.failed && !res.closed) res.end();
        if (!o.digest || req.readableEnded) return done(answer);
        if (req.destroyed || req.aborted || req.closed || !req.socket || req.socket.destroyed || req.socket.closed) {
          up.destroy();
          return done({ ...answer, incomplete: true });
        }
        const sock = req.socket;
        const finish = () => {
          req.off('end', finish);
          req.off('error', finish);
          req.off('close', finish);
          sock.off('close', finish);
          const incomplete = !req.readableEnded;
          if (incomplete) up.destroy();
          done({ ...answer, ...(incomplete && { incomplete }) });
        };
        req.once('end', finish);
        req.once('error', finish);
        req.once('close', finish);
        sock.once('close', finish);
        req.resume();
      });
      r.on('error', e => {
        if (o.service) {
          cut = true;
          unzip?.destroy();
          res.destroy();
          done(finishAnswer());
        } else die(e);
      });
    });
      if (o.service) unregister = o.registerAbort?.(() => up.destroy(new Error('run stopped')));
      up.on('error', e => {
        if (settled) return;
        if (!o.service) return die(e);
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end('provider request failed\n');
        done({ status: 502, bytes: 0, type: '', text: '', events: [], headers: {}, cut: true });
      });
      if (o.body) {
        if (o.digest) { o.digest.hash.update(o.body); o.digest.size += o.body.length; }
        up.end(o.body);
      } else {
        const recordChunk = (b: Buffer) => {
          if (o.digest) { o.digest.hash.update(b); o.digest.size += b.length; }
        };
        const finishStreamBody = () => {
          if (up.destroyed || settled) return;
          if (o.prefixEof) {
            up.end();
          } else {
            if (o.digest) {
              req.on('data', recordChunk);
              up.once('close', () => req.resume());
            }
            req.pipe(up);
          }
        };
        if (!o.prefixEof) req.on('error', e => up.destroy(e));
        if (o.prefixChunks?.length) {
          // Replay buffered prefix chunks sequentially honoring up.write() backpressure ('drain') before piping live remainder.
          let idx = 0;
          const writeNext = () => {
            while (idx < o.prefixChunks!.length) {
              if (up.destroyed || settled) return;
              const ch = o.prefixChunks![idx++];
              recordChunk(ch);
              const ok = up.write(ch);
              if (!ok) {
                up.once('drain', writeNext);
                return;
              }
            }
            finishStreamBody();
          };
          writeNext();
        } else {
          finishStreamBody();
        }
      }
    };
    sendAttempt(0);
  });
}
