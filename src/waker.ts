import { addAbortListener } from 'node:events';
import { freemem } from 'node:os';
import { closeSync, existsSync, fstatSync, mkdirSync, readdirSync, readFileSync, readSync, realpathSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import { agentsFile, closedBefore, createInstance, ensureSeriesContent, HttpError, instance, instances, instancesBySeries, labels, newId, nextFreeLabel as freeLabel, openFile, seriesDir, type Entry, type Instance } from './store.ts';
import { pylib, startRun, type Run, type TurnEnd, type View } from './runner.ts';
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { prepare, prune, type Snapshot } from './indexes.ts';
import { act, canSee, canWork, changes, deepFreeze, memo, readJson, readView, rfDir, treeView, type Tree, writeJson } from './system.ts';
import { asPerson, can, usersView, type Me, type User } from './auth.ts';
import { hasPendingBrowserAudit, isBrowserNotice, pendingBrowserAuditInsts, pendingGuardWarning, PRINT, purgeBrowserManifests, releasePendingBrowserAuditWaiters, waitForPendingBrowserAudits, type Browsers } from './browsers.ts';
import { catalogSitesView, getCatalogSite } from './websites.ts';
import { seriesSettings, type Authority, type SeriesSettings } from './series.ts';
import { pushed, skills } from './skills.ts';
import { AGENT, cleanupStaleGitFiles, commit, committed, forget, gitIdle, pauseRepacks, type Who } from './git.ts';
import { authority, grantMatchesLogin, logins, loginSiteId, ownerOf, runnerAt, sameAuthority, type Login } from './logins.ts';
import { confirm } from './entra.ts';
import { grantsView, pruneGrants } from './grants.ts';
import { abortCalls, connections, drainCalls, hasCalls, isHostDisallowed, loginOf, types } from './connections.ts';
import { runKind, RunUsage, select } from './routing.ts';
import { runWakeCheck } from './wake-check.ts';
import { hasRepeatHistory, workerRepeats } from './repeat.ts';
import { askWaitsOn, binds, conversation, isPerson, lastUpTo, logIndex, openNotes, SERIES_NOTE_CHARS, SERIES_NOTES_TAIL_CHARS, seriesNotesTail, type Note } from './messages.ts';
import { appendMessage, messagesAt, notesDir, syncNotes, visibleInstanceFiles } from './message-store.ts';
import { scrubText } from './redact.ts';
import { redactEvidenceTarget } from './evidence-redaction.ts';

// What runs when: one run at a time per instance, at most RF_MAX_RUNS at once, started by people's acts and by wakes.
const LIMIT_MS = Number(process.env.RF_LIMIT_MIN ?? 120) * 60_000;
const MAX_RUNS = Number(process.env.RF_MAX_RUNS ?? 20);
// Memory binds first: no run starts while less than RF_MIN_FREE_GB is free; waiting ones start as runs end, or at the next tick. Each
// run started in the last minute asks 1 GB more, about what one takes as it loads, which free memory doesn't show yet. 0 checks no
// memory, as for tests on a small machine.
const MIN_FREE = Number(process.env.RF_MIN_FREE_GB ?? 6) * 2 ** 30;
const started: number[] = [];
// An update's drain (scripts/update.ts): from SIGUSR2 until RF_DRAIN_MIN after the latest, no run starts, as though every slot
// were taken. What would start waits, as for a slot, and starts if the drain lapses or, as an update means, after the restart
// (recover()).
const DRAIN_MS = Number(process.env.RF_DRAIN_MIN ?? 15) * 60_000;
if (!Number.isFinite(DRAIN_MS) || DRAIN_MS < 0 || DRAIN_MS > 2_147_483_647) throw new Error('RF_DRAIN_MIN must be between 0 and 35791 minutes');
let draining: NodeJS.Timeout | undefined;
const full = (starts = 0) => !!draining || active.size + checking.size + starts >= MAX_RUNS || (MIN_FREE > 0 && freemem() < MIN_FREE + started.filter(t => t > Date.now() - 60_000).length * 2 ** 30);
export const MAX_OPEN = 3;
export const UNGROUPED_IDLE_MS = 24 * 60 * 60 * 1000;
const SPACING_MS = 15 * 60_000, MAX_WAKES = 20;

export type Active = { usage?: RunUsage; inst: Instance; n: number; runner: string; authority: Authority; token: string; view: View; workspace: string; run?: Run; sent: number; noted: number; seen: number; delivered: number; texts: Map<string, number>; done: boolean; cost: number; estimated: boolean; failed?: string; hosts: Map<string, boolean>; links: Map<string, { name: string; offer: string }>; browsers?: Browsers; timer?: NodeJS.Timeout; process: string; thread?: string;
  // Its Pi as it starts, and once its Pi, sandbox and browsers have stopped, after it ends; whether its stop was asked for, from when
  // its token opens nothing (server.ts running()).
  ready?: Promise<Run>; ended?: Promise<unknown>; stopped?: boolean; interrupted?: boolean; cut?: string };
export const active = new Map<string, Active>();
export const activeInSeries = (seriesId: string): Active[] => [...active.values()].filter(a => a.inst.seriesId === seriesId);
export const byToken = new Map<string, Active>();
const debounce = new Map<string, NodeJS.Timeout>();
const waiting = new Set<Instance>();
const queuedWhyMap = new Map<string, string>();
const retiring = new Set<Active>();
export const isRetiring = (instId: string): boolean => [...retiring].some(a => a.inst.id === instId);

type Check = { id: string; key: string; wake: Wake; seriesId: string; label?: string; inst?: Instance; rolloverFrom?: Instance; authority: Authority; token: string; cancel: AbortController; signal?: AbortSignal; view?: View; indexes?: Snapshot; indexCut?: AbortController; ended?: Promise<void> };
const checking = new Map<string, Check>();
const busyInst = (instId: string) => active.has(instId) || checking.has(instId);
export const busy = (series: string) => activeInSeries(series).length > 0 || [...checking.values()].some(c => c.seriesId === series);
// Brief pre-spawn mount setup guard: ref-counted per series so concurrent instance startups in the same series
// hold the barrier until every bwrap bind-mount completes (not the full duration of an active Pi run).
const mounting = new Map<string, Set<Promise<void>>>();
export const isMounting = (seriesId: string): boolean => (mounting.get(seriesId)?.size ?? 0) > 0;
export async function waitForMount(seriesId: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isMounting(seriesId)) {
    const activeSet = [...(mounting.get(seriesId) ?? [])];
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: NodeJS.Timeout | undefined;
    const hit = await Promise.race([
      Promise.all(activeSet).then(() => false),
      new Promise<boolean>(ok => { timer = setTimeout(() => ok(true), left); timer.unref(); }),
    ]);
    clearTimeout(timer);
    if (hit) return false;
  }
  return true;
}
function beginMount(seriesId: string): () => void {
  const d = Promise.withResolvers<void>();
  let set = mounting.get(seriesId);
  if (!set) { set = new Set(); mounting.set(seriesId, set); }
  set.add(d.promise);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const cur = mounting.get(seriesId);
    cur?.delete(d.promise);
    if (cur && cur.size === 0) mounting.delete(seriesId);
    d.resolve();
  };
}

function sees(i: Instance, t = treeView()) {
  const r = ownerOf(i), owner = asPerson(r.by);
  return !!owner && !!r.consent && r.consent.by === r.by && r.consent.workspace === r.workspace && canWork(owner, t.workspaces[t.series[i.seriesId].workspace]);
}
// A run's Pi stopped, and its copies of indexes gone.
function end(token: string, run: Run | Promise<Run>) {
  return Promise.resolve(run).then(r => r.stop().catch(e => console.error('a run left its scratch folder', e)), () => {})
    .finally(() => rmSync(join(rfDir(), 'runs', token), { recursive: true, force: true }));
}

function seenBefore(inst: Instance): number {
  return Math.max((logIndex(inst.log).byOp.get('done')?.at(-1)?.seen as number | undefined) ?? 0, inst.copied);
}

const isOomRecovery = (e: Entry) => e.op === 'wake' && (e.recovery as { reason?: string } | undefined)?.reason === 'oom';

// Human acts carry the owner/epoch at append time; autonomous entries carry an immutable lease.
export type Standing = { word: 'runner' | 'answer' | 'note'; starts: boolean };
// Whether an entry can stand at all: a wake, or a person's or a note's upload, comment, signoff, reject or dismiss.
const stands = (e: Entry) => e.op === 'wake' || (['upload', 'comment', 'signoff', 'reject', 'dismiss'].includes(e.op) && (isPerson(e) || !!e.note));
export function standing(inst: Instance, e: Entry, upto = inst.log.length, t?: Tree, settings?: SeriesSettings, us?: Record<string, User>): Standing | undefined {
  if (!stands(e)) return undefined;
  if (inst.doc.status !== 'open') return e.note ? { word: 'note', starts: false } : undefined;
  const r = ownerOf(inst, t, settings), line = lastUpTo(logIndex(inst.log).byOp.get('authority'), upto)?.seq ?? 0;
  const epoch = e.authorityEpoch ?? (e.seq > inst.log.length ? r.epoch : undefined);
  const owner = (e.authorityOwner ?? (e.seq > inst.log.length ? r.by : runnerAt(inst.log, e.seq))) as string | undefined;
  const lease = e.authority as Authority | undefined;
  const stale = e.op === 'wake' ? !lease || !sameAuthority(inst, lease, t, settings, us) : epoch !== r.epoch;
  if ((e.seq < line && e.seq <= readAt(inst, line)) || (stale && e.seq <= seenBefore(inst))) return undefined;
  if (e.op === 'dismiss') return (e.seq < line || stale || e.by !== r.by || e.informs || e.note) ? { word: 'note', starts: false } : undefined;
  const sameSeries = !e.inst || (() => { try { return instance(e.inst as string).seriesId === inst.seriesId; } catch { return false; } })();
  const hasConsent = !!r.consent && r.consent.by === r.by && r.consent.workspace === r.workspace;
  const target = e.seq > inst.log.length && e.op !== 'wake' && isPerson(e)
    ? { ...e, ...(e.authorityOwner === undefined && { authorityOwner: r.by || null }), ...(e.authorityEpoch === undefined && hasConsent && { authorityEpoch: r.epoch }) }
    : e;
  const word = e.seq < line || e.note || e.informs || stale ? 'note'
    : e.op !== 'wake' ? binds(inst, target, owner, r)
    : lease && (e.recovery || e.initiator === lease.owner) && sameSeries ? 'runner' : 'note';
  const valid = e.op === 'wake' ? !stale && sameSeries && (!(e.recovery || (e.schedule && !e.immediate)) || (!!lease?.autonomous && !!r.consent?.autonomous))
    : epoch === r.epoch && owner === r.by;
  return { word, starts: !!r.by && !!r.consent && valid && !e.quiet && e.seq > Math.max(line, inst.copied) && (word !== 'note' || (e.op === 'wake' && !!e.schedule && !!e.check)) };
}
// Read history stays history across an authority boundary; unread instructions become notes.
function readAt(inst: Instance, line: number): number {
  const ix = logIndex(inst.log), key = `readAt:${line}:${inst.copied}`;
  if (!ix.memo.has(key)) {
    const runs = (ix.byOp.get('run') ?? []).filter(e => e.seq < line).length;
    ix.memo.set(key, Math.max(inst.copied, ...(ix.byOp.get('done') ?? []).filter(e => (e.run as number) <= runs).map(e => (e.seen as number | undefined) ?? 0)));
  }
  return ix.memo.get(key) as number;
}
// A wake as it fires: its standing, which its entry keeps.
const woken = (inst: Instance, wake: Woken) => standing(inst, { seq: inst.log.length + 1, at: '', by: 'server', op: 'wake', ...wake })!;

// standing() over a pass of a log: what it reads, tree.json, the series' settings and users.json, each parsed whole on every call,
// read once for the pass and only once an entry can stand, rather than per entry, as logs run to thousands of entries.
export function standingOf(inst: Instance): (e: Entry, upto?: number) => Standing | undefined {
  let read: { t: Tree; settings: SeriesSettings; us: Record<string, User> } | undefined;
  return (e, upto = inst.log.length) => {
    if (!stands(e)) return undefined;
    read ??= { t: treeView(), settings: seriesSettings(inst.series()), us: usersView() };
    return standing(inst, e, upto, read.t, read.settings, read.us);
  };
}

export function pending(inst: Instance, seen: number, upto = inst.log.length): Entry[] {
  const st = standingOf(inst);
  return inst.log.filter(e => e.seq > seen && e.seq <= upto && st(e, upto)?.starts);
}

// Whether an instance has something for a run: what came since its last run, or since an Interrupt or a failed or cut run, which
// waits for the next act; nothing while its series or its workspace is archived, which does no work until it's restored.
// A quiet archive interrupt cancels only the pending OOM wake before it, preserving any later owner comment across restore.
function stopped(inst: Instance): number {
  let cut = 0;
  for (let i = 0; i < inst.log.length; i++) {
    const e = inst.log[i];
    if (e.op === 'interrupt' && e.why === 'archived') {
      const w = inst.log.slice(0, i).findLast(isOomRecovery);
      if (w) cut = Math.max(cut, w.seq);
    } else if (e.op === 'interrupt' || (e.op === 'expired' && !e.run) || (e.op === 'done' && (e.aborted || e.error))) {
      cut = Math.max(cut, e.seq);
    }
  }
  return cut;
}
const due = (inst: Instance) => inst.doc.status === 'open' && !inst.closing && pending(inst, Math.max(seenBefore(inst), stopped(inst))).length > 0
  && !archived(treeView(), inst.seriesId);

// What a run is told of: people's acts, other instances' agents' notes, and the server's wakes, expired logins, uploads made items,
// renames and a run cut or failed; not the server's bookkeeping, such as a run's start, its hosts and screenshots, which the log keeps.
const told = (e: Entry) => isPerson(e) || !!e.note || ['wake', 'wake-check', 'expired', 'point', 'rename'].includes(e.op)
  || isBrowserNotice(e) || (e.op === 'done' && (!!e.aborted || !!e.error));

// A series' conversation is its whole message book run through, which the sidebar and each summary ask for: made again only once a
// message comes, or what it reads of an instance changes, its label, status, copy point or log, or the series' epoch moves on.
const conversations = new Map<string, { key: string; value: ReturnType<typeof conversation> }>();
export function seriesConversation(id: string, periods = instances(id), epoch = seriesSettings(seriesDir(id)).epoch) {
  const rows = messagesAt(seriesDir(id));
  const key = `${rows.length}:${rows.at(-1)?.id ?? 0}:${epoch}:${periods.map(i => `${i.id},${i.label},${i.doc.status},${i.copied},${i.convRev},${i.hole ? 1 : 0}`).join(';')}`;
  return memo('series conversations', conversations, id, key, () => conversation(rows, periods, epoch));
}

export const PROMPT_ASKS_MAX_COUNT = 20;
export const PROMPT_ASKS_MAX_CHARS = 6000;
export const PROMPT_OUTCOMES_MAX_COUNT = 10;
export const PROMPT_OUTCOMES_MAX_CHARS = 3000;
export const PROMPT_HERE_MAX_COUNT = 20;
export const PROMPT_HERE_MAX_CHARS = 6000;

function jsonCodeUnitLen(code: number): number {
  if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) return 2;
  if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) return 6;
  return 1;
}

function jsonClipPromptText(raw: unknown, maxJsonChars: number, suffix: string): string {
  const str = String(raw ?? '');
  const full = JSON.stringify(str);
  if (full.length <= maxJsonChars) return full;
  const tail = `\u2026 (${suffix})`;
  const tailJsonLen = JSON.stringify(tail).length - 2;
  const budget = Math.max(0, maxJsonChars - 2 - tailJsonLen);
  let used = 0, end = 0;
  while (end < str.length) {
    const code = str.charCodeAt(end);
    const isSurrogatePair = code >= 0xd800 && code <= 0xdbff && end + 1 < str.length
      && str.charCodeAt(end + 1) >= 0xdc00 && str.charCodeAt(end + 1) <= 0xdfff;
    const step = isSurrogatePair ? 2 : 1;
    const add = isSurrogatePair ? 2 : jsonCodeUnitLen(code);
    if (used + add > budget) break;
    used += add;
    end += step;
  }
  return JSON.stringify(str.slice(0, end) + tail);
}

type PromptPart = { prefix: string; text: unknown; postfix?: string; suffix: string };
function tailPromptItems<T>(
  items: readonly T[],
  build: (item: T) => PromptPart,
  maxCount: number,
  maxChars: number,
): { shown: string[]; total: number; omitted: number } {
  if (!items.length) return { shown: [], total: 0, omitted: 0 };
  const picked: string[] = [];
  let chars = 0;
  for (let i = items.length - 1; i >= 0 && picked.length < maxCount; i--) {
    const sep = picked.length > 0 ? 2 : 0;
    const { prefix, text, postfix = '', suffix } = build(items[i]);
    const overhead = prefix.length + postfix.length;
    const remaining = maxChars - chars - sep;
    const rawJson = JSON.stringify(String(text ?? ''));
    const full = `${prefix}${rawJson}${postfix}`;
    if (picked.length === 0) {
      const cap = Math.max(2, maxChars - overhead);
      const s = full.length <= maxChars ? full : `${prefix}${jsonClipPromptText(text, cap, suffix)}${postfix}`;
      picked.push(s);
      chars = s.length;
      continue;
    }
    if (full.length <= remaining) {
      picked.push(full);
      chars += sep + full.length;
      continue;
    }
    const textBudget = Math.min(2000, remaining - overhead);
    const tailLen = JSON.stringify(`\u2026 (${suffix})`).length;
    if (textBudget < tailLen + 16) break;
    const s = `${prefix}${jsonClipPromptText(text, textBudget, suffix)}${postfix}`;
    if (chars + sep + s.length > maxChars) break;
    picked.push(s);
    chars += sep + s.length;
  }
  picked.reverse();
  return { shown: picked, total: items.length, omitted: items.length - picked.length };
}

export function message(...args: Parameters<typeof prepareMessage>): string {
  return prepareMessage(...args)();
}

// Prepare the captured context now; resolve repeat approvals only at delivery, within that lease.
function prepareMessage(inst: Instance, n: number, entries: Entry[], first = false, open: readonly Note[] = [], lease = (inst.log.find(e => e.op === 'run' && e.run === n)?.authority as Authority | undefined) ?? authority(inst), names: View['names'] = {}, seriesOmitted = 0): () => string {
  const t = treeView(), us = usersView(), who = (by: string) => `${us[by]?.name || by} <${by}>`, stOf = standingOf(inst);
  const by = lease.owner, ticked = lease.logins, set = [...wakesOf(inst.id), ...wakesOf(inst.seriesId)];
  const myLogins = logins(by), loginById = new Map(myLogins.map(l => [l.id, l]));
  const offers = new Map(myLogins.flatMap(l => l.offers.map(o => [o.id, o.label ? `${o.label}, ${o.name}` : o.name])));
  const delegated = (l: string) => {
    if (l.startsWith('web:')) {
      const site = getCatalogSite(loginById.get(l)?.site ?? l.slice(4));
      if (site) return `${l} at ${redactEvidenceTarget(site.url)}`;
    }
    return offers.has(l) ? `${l} (${offers.get(l)})` : l;
  };
  // The label selects earlier periods; when the outcome was recorded determines what fits in the tail.
  const periods = first ? instances(inst.seriesId) : [];
  const otherOpen = periods.filter(i => i.id !== inst.id && i.doc.status === 'open' && !i.closing && !i.hole).map(i => i.label);
  const allOutcomes = closedBefore(inst, periods).flatMap(i => i.outcomes().map(e => ({ i, e })))
    .sort((a, b) => Date.parse(a.e.at) - Date.parse(b.e.at));
  const reachableSeries = allOutcomes.length ? new Set([inst.seriesId, ...reach(t, inst.seriesId)]) : undefined;
  const outcomesTail = tailPromptItems(allOutcomes, ({ i, e }) => {
    const see = e.see;
    const seeLabel = see && (() => {
      try {
        const s = instance(see.inst);
        if (s.hole || !reachableSeries!.has(s.seriesId)) return see.label;
        return s.seriesId === inst.seriesId ? s.label : `${t.series[s.seriesId]?.name ?? ''}/${s.label}`.replace(/^\//, '');
      } catch { return see.label; }
    })();
    return {
      prefix: `${i.label}${e.item ? ` ${e.item}${e.ref ? `@${e.ref}` : ''}` : ''}: `,
      text: e.text,
      postfix: see ? `, see ${seeLabel}${see.thread ? ` ${see.thread}` : ''}` : '',
      suffix: 'truncated; full outcome in earlier log.jsonl',
    };
  }, PROMPT_OUTCOMES_MAX_COUNT, PROMPT_OUTCOMES_MAX_CHARS);
  const from = (e: Note) => {
    if (e.by !== 'agent') return who(e.by);
    const see = e.see as { inst: string; label: string } | undefined;
    let label = see?.label ?? inst.label;
    if (see) {
      // Older notes can point at a deleted origin or a series since moved outside the recipient's reach.
      let origin: Instance | undefined;
      try { origin = instance(see.inst); } catch (err) { if (!(err instanceof HttpError) || err.status !== 404) throw err; }
      if (origin && !origin.hole && t.series[origin.seriesId]?.workspace === t.series[inst.seriesId].workspace) label = `${named(t, origin.seriesId)}/${origin.label}`;
    }
    return `the agent of ${label}, run ${e.run}, for ${who(e.runner as string)}`;
  };
  const clipNote = (raw: unknown, max: number) => {
    const str = String(raw ?? '');
    if (str.length <= max) return str;
    let end = max;
    const c = str.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return `${str.slice(0, end)}… (truncated; full note in ../.notes/log.jsonl)`;
  };
  const noteFiles = (e: Note) => {
    const fs = Array.isArray(e.files) ? e.files : [];
    const shown: string[] = [];
    let chars = 0;
    for (const f of fs) {
      const part = `, ../.notes/${f}`;
      if (shown.length >= 20 || (shown.length > 0 && chars + part.length > SERIES_NOTE_CHARS)) break;
      shown.push(part);
      chars += part.length;
    }
    return shown.join('') + (shown.length < fs.length ? `, (+${fs.length - shown.length} more in ../.notes/log.jsonl)` : '');
  };
  const paths = new Map(Object.entries(names).map(([path, id]) => [id, path]));
  // Bound synchronous I/O per prompt, including files that grow while being read. Filter the prompt, not the mounted log.
  let remaining = 64 * 1024 * 1024, chunk: Buffer | undefined;
  const files = (e: Entry) => visibleInstanceFiles(e, inst.id, id => id === inst.id || paths.has(id)).filter(f => {
    const { inst: id, path, sha256 } = typeof f === 'string' ? { inst: inst.id, path: f, sha256: undefined } : f;
    let target: Instance;
    try { target = instance(id); } catch { return false; }
    if (target.hole) return false;
    const fd = openFile(target.dir, path);
    if (fd === undefined) return false;
    try {
      if (sha256 === undefined) return true;
      if (fstatSync(fd).size > remaining) return false;
      const hash = createHash('sha256'), buf = chunk ??= Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, remaining + 1), null);
        if (!n) return hash.digest('hex') === sha256.toLowerCase();
        remaining -= n;
        if (remaining < 0) return false;
        hash.update(buf.subarray(0, n));
      }
    } catch {
      return false;
    } finally { closeSync(fd); }
  });
  const curAuth = { by, epoch: lease.epoch, workspace: lease.workspace };
  const asks = first ? inst.log.flatMap(e => {
    const forWho = askWaitsOn(inst.log, inst.copied, e, curAuth);
    return forWho ? [{ e, forWho }] : [];
  }) : [];
  const asksTail = tailPromptItems(asks, ({ e, forWho }) => ({
    prefix: `c${e.seq}, ${e.ask === 'proposal' ? 'proposal' : 'question'} for ${who(forWho)}, `,
    text: e.text,
    suffix: 'truncated; full ask in log.jsonl',
  }), PROMPT_ASKS_MAX_COUNT, PROMPT_ASKS_MAX_CHARS);
  const series = open.filter(e => !e.anchor), here = open.filter(e => e.anchor);
  const hereFiles = (e: Note) => {
    const fs = files(e);
    const shown: string[] = [];
    let chars = 0;
    for (const f of fs) {
      const part = `, ${typeof f === 'string' ? f : f.inst === inst.id ? f.path : `${paths.get(f.inst)}/${f.path}`}`;
      if (shown.length >= 20 || (shown.length > 0 && chars + part.length > SERIES_NOTE_CHARS)) break;
      shown.push(part);
      chars += part.length;
    }
    return shown.join('') + (shown.length < fs.length ? `, (+${fs.length - shown.length} more in log.jsonl)` : '');
  };
  const hereTail = tailPromptItems(here, e => ({
    prefix: `${e.id}, on ${e.anchor!.label}${e.anchor!.item ? ` ${e.anchor!.item}` : ''}${e.anchor!.ref ? `@${e.anchor!.ref}` : ''}, from ${from(e)} at ${e.at}, `,
    text: e.text,
    postfix: `${hereFiles(e)}${e.request ? ' [request]' : ''}${e.proposal ? ' [proposal pending]' : ''}`,
    suffix: 'truncated; full note in log.jsonl',
  }), PROMPT_HERE_MAX_COUNT, PROMPT_HERE_MAX_CHARS);
  const owner = first ? asPerson(by) : null;
  const catalog = first && by && lease.workspace ? catalogSitesView() : undefined;
  const untickedApproved = catalog
    ? [...new Set(
        Object.values(grantsView())
          .filter(g => {
            if (g.state !== 'approved' || g.person !== by || g.workspace !== lease.workspace || ticked.includes(`web:${g.site}`)) return false;
            const login = loginById.get(`web:${g.site}`);
            if (!grantMatchesLogin(g, login)) return false;
            const cid = g.catalogSite ?? (login ? loginSiteId(login) : g.site);
            const site = Object.hasOwn(catalog, cid) ? catalog[cid] : undefined;
            return Boolean(site && site.status === 'active' && !isHostDisallowed(new URL(site.url).hostname));
          })
          .map(g => g.site),
      )].sort()
    : [];
  const skipped = entries.filter(e => e.op === 'wake' && e.skippedChecks && typeof e.skippedChecks === 'object')
    .map(e => e.skippedChecks as SkippedChecks);
  const intro = `Instance ${inst.label}, run ${n}.`
    + (first ? ` Its series owner and captured execution person is ${who(by)}, who delegates ${ticked.map(delegated).join(', ') || 'no login'} to you. Authority epoch ${lease.epoch}. Approvals from an earlier epoch are history, not authorization for this owner.${lease.autonomous && owner && can(owner, 'wake-check') ? ' Your series owner has the wake-check capability.' : ''}${untickedApproved.length ? ` Unticked approved websites in this workspace: ${untickedApproved.join(', ')} (names only; ask them to tick what you need).` : ''}` : '')
    + (first ? pendingGuardWarning(inst.id) : '');
  const body = (otherOpen.length ? ` Other open periods at start: ${JSON.stringify(otherOpen)}.` : '')
    + (first && set.length ? ` Pending wakes: ${set.map(k => `${k.id}, ${k.target === inst.id ? 'waking this instance' : k.label ? `starting ${k.label}` : 'starting a new instance'} at ${k.at}${describeCadence(k)}${k.paused ? ' [paused]' : ''}, from ${k.from}${k.request ? ', a request' : ''}${k.text ? `, saying ${JSON.stringify(k.text)}` : ''}${k.check ? `, check ${k.check}${k.deadline ? ` with deadline ${k.deadline}` : ''}${k.maxStaleMin ? `, max-stale ${k.maxStaleMin}m` : ''}${k.backstopHours ? `, backstop ${k.backstopHours}h` : ''}${k.skipCount ? ` (${k.skipCount} skipped since ${k.skipSince})` : ''}` : ''}`).join('; ')}.` : '')
    + (outcomesTail.shown.length ? ` Outcomes on earlier instances${outcomesTail.omitted ? ` (latest ${outcomesTail.shown.length} of ${outcomesTail.total}; older in earlier instances' log.jsonl)` : ''}: ${outcomesTail.shown.join('; ')}.` : '')
    + (asksTail.shown.length ? ` Pending ${asksTail.total === 1 ? 'reply' : 'replies'}${asksTail.omitted ? ` (latest ${asksTail.shown.length} of ${asksTail.total}; older in log.jsonl)` : ''}: ${asksTail.shown.join('; ')}.` : '')
    + (series.length ? ` ${first ? 'Series notes' : 'New series notes'}${seriesOmitted ? ` (latest ${series.length} of ${series.length + seriesOmitted}; older in ../.notes/log.jsonl)` : ''}: ${series.map((e, i) => `n${e.seq}, from ${from(e)} at ${e.at}, ${JSON.stringify(clipNote(e.text, i === series.length - 1 ? SERIES_NOTES_TAIL_CHARS : SERIES_NOTE_CHARS))}${noteFiles(e)}${e.request ? ' [request]' : ''}`).join('; ')}.` : '')
    + (hereTail.shown.length ? ` Open notes on this instance${hereTail.omitted ? ` (latest ${hereTail.shown.length} of ${hereTail.total}; older in log.jsonl)` : ''}: ${hereTail.shown.join('; ')}.` : '')
    + (skipped.length ? ` Skipped wake checks before this run: ${skipped.map(s => `${s.count} (${s.since} to ${s.until}${s.lastMessage ? `, last: ${JSON.stringify(s.lastMessage)}` : ''})`).join('; ')}.` : '')
    + ' New log entries:\n'
    + entries.filter(told).map(e => JSON.stringify({ ...e, ...(e.op === 'wake' && { gate: undefined }),
      ...(e.op === 'done' && { actual: undefined }), ...(stOf(e)?.word === 'note' && { note: true }),
      ...(e.files && { files: files(e) }) })).join('\n');
  return () => {
    const currentOwner = first && asPerson(by);
    const repeats = currentOwner && can(currentOwner, 'repeat-approval')
      ? ` Repeat approvals for this series (refresh with rf repeats before use): ${JSON.stringify(workerRepeats(inst, lease))}.` : '';
    const history = currentOwner && hasRepeatHistory(inst.seriesId, lease)
      ? ' Repeat history: an empty list does not revive older instructions. Rules may have changed, stopped, expired or become unavailable.' : '';
    return intro + history + repeats + body;
  };
}

// What a series' agent may read: the other series of its workspace, and those of each workspace whose managers let its workspace's
// agents read it, its readers.
export const reads = (t: Tree, ws: string) => Object.keys(t.workspaces).filter(o => t.workspaces[o].readers?.includes(ws));

export function reach(t: Tree, seriesId: string): string[] {
  const ws = t.series[seriesId].workspace, read = [ws, ...reads(t, ws)];
  return Object.keys(t.series).filter(id => id !== seriesId && read.includes(t.series[id].workspace)).sort((a, b) => named(t, a).localeCompare(named(t, b)));
}

export const named = (t: Tree, seriesId: string) => `${t.workspaces[t.series[seriesId].workspace].name}/${t.series[seriesId].name}`;
export const archived = (t: Tree, seriesId: string) => !!(t.series[seriesId].archived || t.workspaces[t.series[seriesId].workspace].archived);

// The run's view of the data, by name, built when it starts:
// - 1 read-only bind mount per other reachable series (`series/<sid>/content` -> `/work/<workspace>/<series>`),
//   exposing every non-deleted instance (`<label>/`) and `.notes/`.
// - For the own series when running an instance (`cwdInst`), each non-deleted instance and `.notes/` are
//   bind-mounted directly onto the `/work` tmpfs so renaming an open instance on the host mid-run keeps its
//   start-of-run sandbox path (`/work/<workspace>/<series>/<startLabel>`, `working/`, `session/`) attached to its
//   inode while host-side reads and commits follow `inst.dir` dynamically.
// - For a missing-target wake-check (`!cwdInst`), the own series also uses 1 `content/` mount (`.check` never renames).
export function view(inst: Instance, lease = authority(inst)): View {
  return seriesView(inst.seriesId, lease, inst);
}

export function seriesView(seriesId: string, lease: Authority, cwdInst?: Instance): View {
  const t = treeView(), at = (id: string) => `/work/${named(t, id)}`, series = [seriesId, ...reach(t, seriesId)];
  const names = Object.fromEntries(series.flatMap(id => instances(id).filter(i => !i.hole && i.doc.status !== 'deleted').map(i => {
    i.syncLog();
    return [`${at(id)}/${i.label}`, i.id];
  })));
  for (const id of series) syncNotes(seriesDir(id));
  if (!cwdInst) ensureSeriesContent(seriesId);
  const hasText = (p: string) => {
    try { return readFileSync(p, 'utf8').trim().length > 0; } catch { return false; }
  };
  const agents = [...new Set(series.map(id => t.series[id].workspace))]
    .map(w => [agentsFile(w), `/work/${t.workspaces[w].name}/AGENTS.md`] as [string, string])
    .filter(([p]) => hasText(p));
  let seriesMounts: [string, string][];
  if (cwdInst) {
    const ownDir = seriesDir(seriesId), ownAt = at(seriesId), ownNotes = notesDir(ownDir);
    if (existsSync(ownDir) && !existsSync(ownNotes)) mkdirSync(ownNotes, { recursive: true });
    seriesMounts = [
      ...(existsSync(ownNotes) ? [[ownNotes, `${ownAt}/.notes`] as [string, string]] : []),
      ...instances(seriesId).filter(i => !i.hole && i.doc.status !== 'deleted').map(i => [i.dir, `${ownAt}/${i.label}`] as [string, string]),
      ...series.slice(1).map(id => [join(seriesDir(id), 'content'), at(id)] as [string, string]),
    ];
  } else {
    seriesMounts = series.map(id => [join(seriesDir(id), 'content'), at(id)] as [string, string]);
  }
  const target = cwdInst ? `${at(seriesId)}/${cwdInst.label}` : `${at(seriesId)}/.check`;
  const ro: [string, string][] = [...(hasText(agentsFile()) ? [[agentsFile(), '/work/AGENTS.md'] as [string, string]] : []), ...agents, ...seriesMounts];
  return {
    instance: target,
    dir: cwdInst ? cwdInst.dir : seriesDir(seriesId),
    pylib: join(seriesDir(seriesId), '.pylib'),
    ro,
    names, series: Object.fromEntries(series.map(id => [at(id), id])), env: Object.assign({}, ...connections().filter(c => lease.logins.some(o => o === loginOf(c).id || o.startsWith(`${loginOf(c).id}:`))).map(c => types[c.type].env?.(c, lease.logins))),
  };
}

// Not a wake, log entry or vote. Starting workers get the current list in the opening prompt instead.
changes.on('repeats', (sid: string) => {
  for (const a of activeInSeries(sid)) if (!a.stopped && a.run) {
    a.run.steer('Series repeat approvals changed. Discard the earlier list and read rf repeats before acting. An empty list does not revive older instructions.')
      .catch(err => !a.stopped && finishRun(a, true, String(err)));
  }
});

// A retry can finish an older browser while a replacement worker is running. Warn whoever is working now, without starting a run.
changes.on('browser-notice', (inst: Instance) => kick(inst, true));

// A note on a series reaches every active run of it going at once.
export function noted(seriesId: string) {
  for (const a of active.values()) if (a.inst.seriesId === seriesId && a.run) flush(a);
}

export function kick(inst: Instance, quiet = false) {
  const a = active.get(inst.id);
  if (a) return a.run && flush(a);
  if (quiet || !due(inst)) return;
  const check = checking.get(inst.id);
  if (check) queuedWhyMap.set(inst.id, `checking a scheduled wake for ${check.inst?.label ?? check.label ?? inst.label}`);
  else if (!queuedWhyMap.has(inst.id)) queuedWhyMap.set(inst.id, 'starting');
  clearTimeout(debounce.get(inst.id));
  debounce.set(inst.id, setTimeout(() => { debounce.delete(inst.id); start(inst); }, 1500));
}

function flush(a: Active) {
  if (a.stopped) return;
  const all = seriesConversation(a.inst.seriesId).notes, local = new Set(all.filter(e => e.anchor?.inst === a.inst.id).map(e => e.seq));
  const entries = a.inst.log.filter((e, idx) => !((e.op === 'corrected' || e.op === 'said') && e.seq !== idx + 1) && e.seq > a.sent && (e.by !== 'agent' || e.note));
  const newSeriesAll = all.filter(e => !e.anchor && e.seq > a.noted);
  // Never steer a run's own series notes back into itself.
  const newSeries = newSeriesAll.filter(e => !(e.by === 'agent' && e.run === a.n && (e.see as { inst?: string } | undefined)?.inst === a.inst.id));
  const steerTail = seriesNotesTail(newSeries);
  const freshLocal = openNotes(all, a.inst.id).filter(e => e.seq > a.sent);
  const fresh = [...steerTail.shown, ...freshLocal];
  // What it is told of reaches it at once, notes too (never steering solely for a quiet dismiss).
  if (!entries.some(e => told(e) && e.op !== 'dismiss') && !fresh.length) {
    a.noted = newSeriesAll.at(-1)?.seq ?? a.noted;
    return;
  }
  const prevSent = a.sent;
  const text = message(a.inst, a.n, entries.filter(e => !local.has(e.seq)), false, fresh, a.authority, a.view.names, steerTail.omitted);
  a.sent = entries.at(-1)?.seq ?? a.sent;
  a.noted = newSeriesAll.at(-1)?.seq ?? a.noted;
  a.texts.set(text, a.sent);
  if (a.sent !== prevSent) changes.emit('change', a.inst.id);
  a.run!.steer(text).catch(err => !a.stopped && finishRun(a, true, String(err)));
}

// What a timer starts, as a kick's, logs what fails rather than ending the server.
const starting = new Map<string, Set<symbol>>();
const startingCount = () => {
  let n = 0;
  for (const id of starting.keys()) if (!busyInst(id)) n++;
  return n;
};
const dropStarting = (instId: string, token: symbol): boolean => {
  const s = starting.get(instId);
  if (!s || !s.delete(token)) return false;
  if (s.size === 0) starting.delete(instId);
  return true;
};
const start = (inst: Instance) => {
  clearTimeout(debounce.get(inst.id));
  debounce.delete(inst.id);
  if (stopping || busyInst(inst.id)) return Promise.resolve();
  const token = Symbol(inst.id);
  let set = starting.get(inst.id);
  if (!set) { set = new Set(); starting.set(inst.id, set); }
  set.add(token);
  return begin(inst, token)
    .catch(e => console.error(`a run of ${inst.id} failed to start`, e))
    .finally(() => {
      if (dropStarting(inst.id, token) && waiting.size) startWaiting();
    });
};

const runnable = (i: Instance) => due(i) && sees(i) && !held(i, 'entra', ownerOf(i).by);
function bail(inst: Instance) {
  if (!busyInst(inst.id) || !due(inst)) queuedWhyMap.delete(inst.id);
  changes.emit('change', inst.id);
}

const hasSiblingPylibWriter = (seriesId: string, instId: string) =>
  activeInSeries(seriesId).some(a => a.inst.id !== instId)
  || [...retiring].some(a => a.inst.seriesId === seriesId && a.inst.id !== instId);

const isPylibMoveRace = (err: unknown) => {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOTEMPTY' || /a folder moved during (the Python package listing|deletion)/.test(err.message);
};

async function snapshotPylib(pylibDir: string, inst: Instance): Promise<string> {
  const delays = [25, 50, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try {
      return pylib(pylibDir, inst.dir);
    } catch (err) {
      if (attempt < delays.length && isPylibMoveRace(err) && hasSiblingPylibWriter(inst.seriesId, inst.id)) {
        await new Promise(r => setTimeout(r, delays[attempt]));
        if (stopping || inst.doc.status !== 'open' || inst.hole) throw err;
        continue;
      }
      throw err;
    }
  }
}

async function begin(inst: Instance, startToken?: symbol): Promise<void> {
  const instId = inst.id, series = inst.seriesId;
  // No replacement writer starts until every old process, browser, and commit of this instance has retired.
  if ([...retiring].some(a => a.inst.id === instId) && (!queuedWhyMap.has(instId) || queuedWhyMap.get(instId) === 'starting')) {
    queuedWhyMap.set(instId, 'retiring a previous run');
  }
  await Promise.all([...retiring].filter(a => a.inst.id === instId).map(a => a.ended));
  await committed(instId);
  if ([...retiring].some(a => a.inst.id === instId)) return begin(inst, startToken);
  const lastRun = inst.log.findLast(e => e.op === 'run');
  const seen = seenBefore(inst);
  // A kick that starts nothing ends the instance's queued state all the same: pages that showed it should hear.
  if (stopping || busyInst(instId) || !due(inst)) {
    if (!stopping && due(inst)) {
      const cBusy = checking.get(instId);
      if (cBusy) queuedWhyMap.set(instId, `checking a scheduled wake for ${cBusy.inst?.label ?? cBusy.label ?? inst.label}`);
    }
    return bail(inst);
  }
  if (full()) { queuedWhyMap.set(instId, fullWhy()); waiting.add(inst); return; }
  // Confirmation may wait across transfers: recheck the captured epoch, not email equality.
  if (!sees(inst)) return bail(inst);
  const cause = pending(inst, Math.max(seen, stopped(inst))).at(-1)!, lease = (cause.authority as Authority | undefined) ?? authority(inst);
  if (!sameAuthority(inst, lease)) return bail(inst);
  const runner = lease.owner, initiator = cause.op === 'wake' ? cause.initiator : cause.by;
  if (held(inst, 'entra', runner)) return bail(inst);
  try {
    await confirm(runner);
    pruneGrants();
  } catch (e) {
    const left = !!(e as { left?: boolean }).left && ownerOf(inst).by === runner;
    if (stopping || inst.doc.status !== 'open' || (!left && !due(inst))) return bail(inst);
    if (!left && !sameAuthority(inst, lease)) return bail(inst);
    if (!left && ((e as { superseded?: boolean }).superseded || [...retiring].some(a => a.inst.id === instId) || inst.log.findLast(e => e.op === 'run') !== lastRun || pending(inst, Math.max(seen, stopped(inst))).at(-1) !== cause)) return begin(inst, startToken);
    if ((e as HttpError).status !== 401) {
      console.error(`a run of ${instId} waits a minute: Microsoft didn't confirm ${runner}'s sign-in`, e);
      queuedWhyMap.set(instId, 'Microsoft sign-in confirmation retry');
      return void setTimeout(() => kick(inst), 60_000).unref();
    }
    inst.append('server', 'expired', { cause: cause.seq, login: 'entra', name: 'rollforward', runner, authority: lease, initiator, error: (e as Error).message, ...((e as { left?: boolean }).left && { left: true }) });
    return bail(inst);
  }
  const recheckReady = (): 'ok' | 'bail' | 'retry' | 'wait' => {
    if (stopping || busyInst(instId) || !due(inst)) {
      if (!stopping && due(inst)) {
        const cBusy = checking.get(instId);
        if (cBusy) queuedWhyMap.set(instId, `checking a scheduled wake for ${cBusy.inst?.label ?? cBusy.label ?? inst.label}`);
      }
      return 'bail';
    }
    if (!sameAuthority(inst, lease)) return 'bail';
    if ([...retiring].some(a => a.inst.id === instId) || inst.log.findLast(e => e.op === 'run') !== lastRun || pending(inst, Math.max(seen, stopped(inst))).at(-1) !== cause) return 'retry';
    if (full()) return 'wait';
    // Losing workspace visibility never chooses a replacement owner.
    if (!sees(inst)) return 'bail';
    return 'ok';
  };
  const preState = recheckReady();
  if (preState === 'bail') return bail(inst);
  if (preState === 'retry') return begin(inst, startToken);
  if (preState === 'wait') { queuedWhyMap.set(instId, fullWhy()); waiting.add(inst); return; }
  let pylibHash: string;
  try {
    pylibHash = await snapshotPylib(join(seriesDir(series), '.pylib'), inst);
  } catch (err) {
    if (!stopping && inst.doc.status === 'open' && !inst.hole && isPylibMoveRace(err) && hasSiblingPylibWriter(series, instId) && due(inst)) {
      queuedWhyMap.set(instId, 'waiting for a sibling run’s Python package update');
      setTimeout(() => kick(inst), 1000).unref();
      return;
    }
    if (stopping || inst.doc.status !== 'open' || inst.hole) return bail(inst);
    throw err;
  }
  const postState = recheckReady();
  if (postState === 'bail') return bail(inst);
  if (postState === 'retry') return begin(inst, startToken);
  if (postState === 'wait') { queuedWhyMap.set(instId, fullWhy()); waiting.add(inst); return; }
  const endMount = beginMount(series);
  let a: Active, n: number, opening: () => string, live: { id: string; dir: string }[];
  try {
    n = inst.log.filter(e => e.op === 'run').length + 1;
    const entries = inst.log.filter((e, idx) => !((e.op === 'corrected' || e.op === 'said') && e.seq !== idx + 1) && e.seq > seen && (e.by !== 'agent' || e.note)), left = seriesConversation(series).notes;
    const local = new Set(left.filter(e => e.anchor?.inst === instId).map(e => e.seq));
    const work = view(inst, lease);
    const tail = seriesNotesTail(left);
    opening = prepareMessage(inst, n, entries.filter(e => !local.has(e.seq)), true, [...tail.shown, ...openNotes(left, instId)], lease, work.names, tail.omitted);
    // Authority and carried code are captured before the process starts.
    // The versions live as its Pi starts, which it uses to its end.
    live = skills().map(s => ({ ...s, dir: realpathSync(s.dir) }));
    a = {
      inst, n, usage: new RunUsage(), runner: lease.owner, authority: lease, token: randomUUID(), view: work, workspace: lease.workspace,
      sent: entries.at(-1)!.seq, noted: left.findLast(e => !e.anchor)?.seq ?? 0, seen, delivered: seen, texts: new Map(), done: false, cost: 0, estimated: false, hosts: new Map(), links: new Map(),
      process: processOf(inst), thread: pending(inst, seen)[0]?.thread as string | undefined,
    };
    a.live = () => !a.stopped && active.get(instId) === a;
    active.set(instId, a);
    byToken.set(a.token, a);
    if (startToken) dropStarting(instId, startToken);
  } catch (err) {
    endMount();
    throw err;
  }
  let settled: Promise<TurnEnd>, loggedRun = false;
  try {
    // Whose OpenRouter key it starts with, its runner's own or the server's (connections.ts), never the key.
    const key = logins(lease.owner).some(l => l.id === 'openrouter' && l.enabled) ? 'own' : 'shared';
    const agents = Object.fromEntries(a.view.ro.filter(([p, at]) => at.endsWith('/AGENTS.md') && existsSync(p)).map(([p, at]) => [at, createHash('sha256').update(readFileSync(p)).digest('hex')]));
    const firstPendingAt = pending(inst, Math.max(seen, stopped(inst)))[0]?.at ?? cause.at;
    const sinceMs = Date.parse(firstPendingAt);
    const queuedMs = Number.isFinite(sinceMs) ? Math.max(0, Date.now() - sinceMs) : 0;
    const queuedWhy = queuedWhyMap.get(instId) ?? 'immediate';
    queuedWhyMap.delete(instId);
    const kind = runKind(cause);
    const selection = select({ seriesId: inst.seriesId, instance: instId,
      kind, at: new Date().toISOString(), shared: key === 'shared' });
    const route = { ...selection, kind, seriesId: inst.seriesId, epoch: lease.epoch, instanceId: instId };
    const provenance = { cause: cause.seq, ...(cause.op === 'wake' && {
      from: cause.from, schedule: cause.schedule, gate: cause.gate, previousStops: (cause.skippedChecks as SkippedChecks | undefined)?.count,
      inst: cause.inst, run: cause.sourceRun, recovery: cause.recovery,
    }) };
    inst.append('server', 'run', { run: n, route, runner: lease.owner, initiator, authority: lease, provenance,
      agents, pylib: pylibHash, upto: a.sent, skills: Object.fromEntries(live.map(s => [s.id, pushed(s).version])), key, queuedMs, queuedWhy });
    loggedRun = true;
    const causeSchedule = cause.op === 'wake' && typeof cause.schedule === 'string' ? cause.schedule : undefined;
    clearSkipStreak(inst, causeSchedule);
    // Copies of the indexes of what its runner ticked, on the indexes' own disk, read-only at $RF_INDEX.
    const index = join(rfDir(), 'runs', a.token);
    mkdirSync(index, { recursive: true });
    let indexed: boolean;
    try {
      indexed = await prepare(inst, index, n);
    } catch (err) {
      if (a.stopped) rmSync(index, { recursive: true, force: true });
      throw err;
    }
    if (a.stopped) {
      rmSync(index, { recursive: true, force: true });
      return;
    }
    if (indexed) prune(inst, n, a.token);
    if (indexed && readdirSync(index).some(f => f.endsWith('.json'))) {
      a.view.ro.push([index, '/index']);
      a.view.env.RF_INDEX = '/index';
    }
    started.push(Date.now());
    started.splice(0, started.length - MAX_RUNS);
    a.ready = startRun({ config: selection.config, token: a.token, id: instId, n, view: a.view, skills: live, onEvent: e => byToken.has(a.token) && heard(byToken.get(a.token)!, e) });
    try {
      a.run = await a.ready;
    } finally {
      endMount();
    }
    // Cut as it started (leases(), remove(), stop()).
    if (a.stopped) return;
    // Resolve live repeat terms and bind the exact prompt without yielding before sending it.
    const text = opening();
    a.texts.set(text, a.sent);
    ({ settled } = await a.run.turn(text));
    if (a.stopped) return;
  } catch (err) {
    endMount();
    if (loggedRun) await finishRun(a, true, String(err));
    else { active.delete(instId); byToken.delete(a.token); bail(inst); if (waiting.size) startWaiting(); throw err; }
    return;
  } finally {
    endMount();
  }
  flush(a);
  a.timer = setTimeout(() => { finishRun(a, true, 'time limit').catch(e => console.error(`run ${n} of ${inst.id} failed to end`, e)); }, LIMIT_MS);
  settled.then(({ aborted, error, oom }) => finishRun(a, aborted, error ?? a.failed, oom)).catch(e => console.error(`run ${n} of ${inst.id} failed to end`, e));
}

// What its Pi says as a run goes, the run now its token's.
function heard(a: Active, e: JsonAgentSessionEvent) {
  if (e.type === 'message_end' || e.type === 'tool_execution_end') changes.emit('change', a.inst.id); // the audit shows the run as it goes
  if (e.type === 'tool_execution_end' && a.browsers?.bySite.has(PRINT)) a.browsers.shoot({ printOnly: true }).catch(err => console.error(`run ${a.n} of ${a.inst.id}: no screenshot`, err));
  if (e.type === 'message_end' && e.message.role === 'assistant') {
    a.usage?.add(e.message);
    a.failed = e.message.stopReason === 'error' ? e.message.errorMessage ?? 'the model failed' : undefined; // a later success clears it
    if (!['error', 'aborted'].includes(e.message.stopReason ?? '')) a.seen = Math.max(a.seen, a.delivered);
  }
  if (e.type !== 'message_start' || e.message.role !== 'user') return;
  const c = e.message.content;
  const text = typeof c === 'string' ? c : c.map(b => (b.type === 'text' ? b.text : '')).join('');
  const seq = a.texts.get(text);
  a.texts.delete(text);
  if (seq) a.delivered = Math.max(a.delivered, seq);
}

// The process a run starts from: its instance's working/process.md, or, until it has one, that of the series' latest closed instance
// before it by label. A rule is one of its list items. One over 1 MB is none, as a run may leave a file of any size.
function processOf(inst: Instance): string {
  const prev = closedBefore(inst).at(-1);
  return processMd(inst.dir) ?? (prev && processMd(prev.dir)) ?? '';
}
function processMd(dir: string): string | undefined {
  const fd = openFile(dir, 'working/process.md');
  if (fd === undefined) return undefined;
  try {
    const b = Buffer.alloc(2 ** 20 + 1), n = readSync(fd, b, 0, b.length, 0);
    return n < b.length ? b.toString('utf8', 0, n) : undefined;
  } finally {
    closeSync(fd);
  }
}
const rules = (was: string, now: string) => {
  const old = new Set(was.split('\n').map(l => l.trim()));
  return now.split('\n').filter(l => /^\s*([-*+]|\d+[.)])\s/.test(l) && !old.has(l.trim())).length;
};

function revokeRun(a: Active, releaseRefs = false) {
  a.stopped = true;
  clearTimeout(a.timer);
  byToken.delete(a.token);
  a.browsers?.cut(releaseRefs);
  abortCalls(a);
}

async function finishRun(a: Active, aborted: boolean, error?: string, oom = false, allowOomRetry = oom) {
  if (a.done || stopping) return;
  const mayRetry = allowOomRetry && oom && !a.stopped && !a.interrupted && !a.cut;
  revokeRun(a);
  if (hasCalls(a)) await drainCalls(a);
  finish(a, aborted, error, oom, mayRetry);
}

export function commitSubject(n: number, error?: string): string {
  if (!error) return `Run ${n}`;
  const line = error
    .replace(/\r?\n[\s\S]*/, '')
    .replace(/https?:\/\/\S+/gi, '[url]');
  const clean = scrubText(line).text
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\b(?:api[_-]?key|access[_-]?token|secret)\s*[=:]\s*\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return `Run ${n}: failed`;
  const prefix = `Run ${n}: `, max = 120 - prefix.length;
  return prefix + (clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean);
}

function finish(a: Active, aborted: boolean, error?: string, oom = false, allowOomRetry = oom): Entry | undefined {
  if (a.done || stopping) return;
  aborted ||= !!a.interrupted;
  a.done = true;
  revokeRun(a);
  const series = a.inst.seriesId;
  active.delete(a.inst.id);
  const prevDone = a.inst.log.findLast(e => e.seq > a.inst.copied && e.op === 'done');
  const closing = a.browsers?.end().catch(e => a.inst.append('server', 'browsers', { run: a.n, error: e.message }));
  // The rules it added to the process, or reworded, for the thread whose entry started it, where they were likely agreed.
  const added = rules(a.process, processMd(a.inst.dir) ?? a.process);
  const done = a.inst.append('server', 'done', {
    run: a.n, actual: a.usage?.actual(), aborted, seen: a.seen, cost: +a.cost.toFixed(6), estimated: a.estimated,
    ...(error && { error }), ...(oom && { oom: true }), ...(added && { rules: added, thread: a.thread }),
  });
  clearSkipStreak(a.inst);
  // On a confirmed kernel OOM kill, wake at most 1 consecutive fresh run under current autonomous consent.
  if (allowOomRetry && !a.interrupted && !a.cut && a.run && a.inst.doc.status === 'open' && !a.inst.closing && !archived(treeView(), series) && sees(a.inst)
    && a.authority.autonomous && ownerOf(a.inst).consent?.autonomous && sameAuthority(a.inst, a.authority) && !prevDone?.oom) {
    a.inst.append('server', 'wake', {
      reason: `Run ${a.n} hit the memory limit and was killed by the kernel; check working/ and logs to see what already ran before continuing, and stream or chunk large files instead of loading them into memory.`,
      from: 'server', cause: done.seq, initiator: a.runner,
      authority: a.authority, recovery: { run: a.n, reason: 'oom' },
    });
  }
  // The run's changes are one commit, with the names.tsv they were written under, which the instance's next run and its other
  // commits wait for, once its browsers and sandbox have stopped.
  const handle = a.run ?? a.ready;
  if (!handle) rmSync(join(rfDir(), 'runs', a.token), { recursive: true, force: true });
  const stopped = !handle ? undefined : end(a.token, handle);
  const closed = Promise.all([closing, stopped]);
  const committed = commit(a.inst.id, AGENT, commitSubject(a.n, error), closed).catch(e => a.inst.append('server', 'commit', { run: a.n, error: e.message }));
  retiring.add(a);
  a.ended = Promise.all([closed, committed]).catch(e => console.error(`run ${a.n} of ${a.inst.id} failed to stop`, e)).finally(() => {
    retiring.delete(a);
    if (draining) changes.emit('change', 'tree'); // the page counts the runs an update waits for
  });
  // One that never started, as with a missing API key, waits for the next act rather than retrying itself at once.
  if (a.run && due(a.inst)) start(a.inst);
  startWaiting();
  return done;
}

// A run is a lease on its series and authority: its own series moving, its runner no longer seeing its workspace, or its authority
// ending cuts it at once, its token first, so nothing more goes out. Changes to its read view wait for the next run.
function leases() {
  const t = treeView();
  for (const a of active.values()) {
    const ws = t.series[a.inst.seriesId].workspace;
    const why = ws !== a.workspace ? CUT.moved : !sees(a.inst, t) ? CUT.runner
      : !sameAuthority(a.inst, a.authority) ? CUT.authority : undefined;
    if (why) cut(a, why);
  }
  if (checking.size) {
    const w = wakesView();
    for (const c of checking.values()) {
      if (!currentCheck(c, w, t)) c.cancel.abort();
      else if (c.indexes && !c.indexes.valid()) c.indexCut?.abort();
    }
  }
}

// A run cut, its token first, so nothing more goes out, then its browsers and its sandbox; its instance carries on in a new run.
export async function interruptRun(a: Active) {
  a.interrupted = true;
  revokeRun(a);
  if (a.run) await Promise.race([a.run.interrupt(), new Promise(r => setTimeout(r, 1500))]);
  await finishRun(a, true);
  await a.ended;
}

export async function retireSeries(seriesId: string) {
  const runs = activeInSeries(seriesId), checks = [...checking.values()].filter(c => c.seriesId === seriesId);
  for (const c of checks) c.cancel.abort();
  for (const inst of instances(seriesId)) {
    clearTimeout(debounce.get(inst.id));
    debounce.delete(inst.id);
    waiting.delete(inst);
    queuedWhyMap.delete(inst.id);
  }
  for (const a of runs) {
    a.interrupted = true;
    revokeRun(a);
  }
  await Promise.all([...runs.map(a => finishRun(a, true, CUT.authority)), ...checks.map(c => c.ended)]);
  await Promise.all([...retiring].filter(a => a.inst.seriesId === seriesId).map(a => a.ended));
  await Promise.all(instances(seriesId).filter(i => !i.hole).map(i => committed(i.id)));
}

function cut(a: Active, why: string) {
  if (a.done || a.cut || stopping) return;
  a.cut = why;
  revokeRun(a);
  const after = () => {
    const done = finish(a, true, why);
    if (!done) return;
    if (a.authority.autonomous && ownerOf(a.inst).consent?.autonomous && sameAuthority(a.inst, a.authority)) {
      a.inst.append('server', 'wake', { reason: `Run ${a.n} was cut: ${why}; carry on`, from: 'server', cause: done.seq, initiator: a.runner, authority: a.authority, recovery: { run: a.n, reason: why } });
      kick(a.inst);
    }
    return a.ended;
  };
  if (!hasCalls(a)) { after(); return; }
  retiring.add(a);
  a.ended = drainCalls(a).then(() => after()).catch(e => console.error(`run ${a.n} of ${a.inst.id} failed to stop`, e)).finally(() => retiring.delete(a));
}

// Deleting an instance (store.ts markDeleted()) cuts a run going or queued for it, and cancels and waits on any in-flight wake
// checks whose view includes it (leaving those wakes pending to re-fire without it); other in-flight runs in reach are not cut or
// waited on. Its wakes go, and its series' one-off wakes for its label, or all of a task's. Requests to or from it go too. Once
// nothing runs in its folder, its last commit is done and its runs' browsers have logged what they did, it becomes a hole. `fields`
// says what it cost, as its runs ended.
export async function remove(inst: Instance, by: string, fields: () => Record<string, unknown>): Promise<Entry> {
  const t = treeView(), task = !!t.series[inst.seriesId].single;
  inst.doc.status = 'deleted';
  const preDeleteMounts = [...(mounting.get(inst.seriesId) ?? [])];
  clearTimeout(debounce.get(inst.id));
  debounce.delete(inst.id);
  waiting.delete(inst);
  queuedWhyMap.delete(inst.id);
  const runs = [...active.values()].filter(a => a.inst === inst);
  const checks = [...checking.values()].filter(c => c.inst === inst || c.view && Object.values(c.view.names).includes(inst.id));
  for (const c of checks) c.cancel.abort();
  for (const a of runs) revokeRun(a);
  for (const a of runs) if (hasCalls(a)) await drainCalls(a);
  for (const a of runs) finish(a, true, CUT.deleted);
  const w = wakes();
  for (const [id, k] of Object.entries(w.pending)) if (k.target === inst.id || (k.target === inst.seriesId && (task || (k.label === inst.label && !isRecurring(k))))) delete w.pending[id];
  for (const [id, r] of Object.entries(w.requests)) if (r.inst === inst.id || r.target === inst.id
    || (r.series === inst.seriesId && (task || !r.target && r.label === inst.label))) delete w.requests[id];
  delete w.fired[inst.id];
  saveWakes(w);
  const commits = forget(inst.id), deleted = inst.markDeleted(by, fields());
  releasePendingBrowserAuditWaiters(inst.id);
  act(by, { method: 'POST', path: `/api/instances/${inst.id}/delete`, deleted: `${named(t, inst.seriesId)}/${inst.label}` });
  // Re-scan checks after markDeleted() in case any check populated c.view during drainCalls().
  const moreChecks = [...checking.values()].filter(c => c.inst === inst || (c.view && Object.values(c.view.names).includes(inst.id)));
  for (const c of moreChecks) c.cancel.abort();
  const allChecks = [...new Set([...checks, ...moreChecks])];
  await Promise.all([...[...retiring].filter(a => a.inst === inst).map(a => a.ended), ...allChecks.map(c => c.ended), commits, ...preDeleteMounts]);
  inst.clear();
  purgeBrowserManifests(inst.id);
  return deleted;
}
changes.on('change', (id: string) => id === 'tree' && leases());
changes.on('index-removed', (owner: string, offer: string) => {
  for (const c of checking.values()) if (c.authority.owner === owner && c.indexes?.offers.includes(offer)) c.indexCut?.abort();
});

// A stop, as a restart's, cuts every run, its token first, so nothing more goes out, then its connections to its browsers, and
// starts none; each Pi goes on, for what it had sent to be answered, until the server is gone. No run ends meanwhile: the next
// start ends them as a restart cut them (recover()), and closes their browsers (browsers.ts reap()).
let stopping = false;
export function stop() {
  stopping = true;
  clearTimeout(draining);
  byToken.clear();
  queuedWhyMap.clear();
  for (const a of active.values()) revokeRun(a, true);
  active.clear();
  for (const c of checking.values()) c.cancel.abort();
}

// A second signal only renews its deadline. Drained, no run goes.
export function drain() {
  if (!DRAIN_MS) return;
  const was = draining;
  clearTimeout(draining);
  pauseRepacks(true);
  draining = setTimeout(() => { draining = undefined; pauseRepacks(false); changes.emit('change', 'tree'); startWaiting(); }, DRAIN_MS).unref();
  if (!was) changes.emit('change', 'tree');
}
export const drained = () => !!draining && !active.size && !retiring.size && !checking.size && gitIdle();
// The runs a drain waits for, or null with none.
export const updating = () => (draining ? new Set([...active.values(), ...retiring]).size + checking.size : null);

// Each that starts holds a slot until its run is active or it waits again.
function startWaiting() {
  for (const i of waiting) {
    if (full(startingCount())) break;
    waiting.delete(i);
    start(i);
  }
}

function fullWhy(): string {
  return draining
    ? 'an update waits for the runs going to finish'
    : active.size + checking.size >= MAX_RUNS
      ? `${MAX_RUNS} runs are going, the most RF_MAX_RUNS allows`
      : 'too little memory is free (RF_MIN_FREE_GB)';
}

// Why an instance waits to run, if it does, and since when: the first of what its run would read.
export function queued(inst: Instance): { why: string; since: string } | undefined {
  const a = active.get(inst.id), check = checking.get(inst.id), ret = isRetiring(inst.id);
  if (a || inst.doc.status !== 'open' || !(debounce.has(inst.id) || waiting.has(inst) || ((check || ret) && due(inst)))) return;
  const why = check ? `checking a scheduled wake for ${check.inst?.label ?? check.label ?? inst.label}` : ret ? 'retiring a previous run' : debounce.has(inst.id) ? 'starting' : fullWhy();
  return { why, since: pending(inst, seenBefore(inst))[0]?.at ?? new Date().toISOString() };
}

// Each history keeps its Close policy, not the current owner's grant. The annotation is already on record;
// unlike Close, there's no further decision to make when publishing the snapshot.
function commitOutcome(inst: Instance, who: Who, message: string, cause: number) {
  const guard = inst.terminalEvent?.deferCompaction === true ? { deferCompaction: true, allow() {} } : undefined;
  return commit(inst.id, who, message, undefined, guard).catch(err => inst.append('server', 'commit', { cause, error: err.message }));
}

// An outcome annotation: a closed instance is never changed, but takes free-text outcome entries on itself or an item/ref,
// optionally linking a sibling instance `see` (and `thread`), which records a `corrected` backlink. Each closed instance it
// lands in is committed asynchronously; an open `see` commits on its next run.
export function recordOutcome(inst: Instance, by: string, o: { item?: string; ref?: string; text: string; see?: Instance; thread?: string; run?: number }) {
  const run = o.run && { run: o.run };
  const e = inst.append(by, 'outcome', { ...run, ...(o.item && { item: o.item }), ...(o.ref && { ref: o.ref }), text: o.text, ...(o.see && { see: { inst: o.see.id, label: o.see.label, ...(o.thread && { thread: o.thread }) } }) });
  const f = o.see?.append(by, 'corrected', { ...run, inst: inst.id, label: inst.label, outcomeSeq: e.seq, ...(o.item && { item: o.item }) });
  const who = by === 'agent' || by === 'server' ? AGENT : { name: usersView()[by]?.name ?? by, email: by };
  const summaryText = o.text.replace(/\s+/g, ' ').slice(0, 80);
  for (const [i, m, x] of [[inst, `Outcome: ${o.item ?? inst.label}: ${summaryText}${o.see ? `, see ${o.see.label}` : ''}`, e], [o.see, `Outcome on ${inst.label}${o.item ? ` ${o.item}` : ''}: ${summaryText}`, f]] as const)
    if (i?.doc.status === 'closed') void commitOutcome(i, who, m, x!.seq);
  return e;
}

// Schedules retain target authority and independent setter/source-run provenance.
// Unconsented or revoked schedules become requests, never execution as their clicker.
const WAKE_BACKSTOP_HOURS = 24;
function wakeBackstopHours(override?: number): number {
  if (override !== undefined) return override;
  const raw = process.env.RF_WAKE_BACKSTOP_HOURS;
  if (raw === undefined || !raw.trim()) return WAKE_BACKSTOP_HOURS;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours > 0 ? hours : WAKE_BACKSTOP_HOURS;
}
export type SkippedChecks = { count: number; since: string; until: string; lastMessage?: string };
export type MonthlyRule =
  | { kind: 'day'; day: number }
  | { kind: 'last' }
  | { kind: 'workday'; n: number }
  | { kind: 'last-workday' };
export type Wake = {
  target: string; at: string; from: string; immediate?: boolean; label?: string; inst?: string; sourceRun?: number;
  days?: string[]; monthly?: MonthlyRule; times?: string[]; tz?: string; paused?: boolean; rollover?: boolean;
  text?: string; request?: boolean; check?: string; deadline?: string;
  deadlineTarget?: string; deadlineLabel?: string; maxStaleMin?: number; backstopHours?: number; rev?: number;
  skipCount?: number; skipSince?: string; lastSkipAt?: string; lastSkipMessage?: string;
};
export const isRecurring = (k: Pick<Wake, 'days' | 'monthly'>): boolean => Boolean((k.days && k.days.length > 0) || k.monthly);
function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}
export function formatMonthly(m: MonthlyRule): string {
  if (m.kind === 'day') return `day ${m.day}`;
  if (m.kind === 'last') return 'last day';
  if (m.kind === 'last-workday') return 'last workday';
  return `${ordinal(m.n)} workday`;
}
function describeCadence(k: Pick<Wake, 'days' | 'monthly' | 'times' | 'tz'>): string {
  const timePart = k.times?.length ? ` at ${k.times.join(', ')}` : '';
  const tzPart = k.tz ? ` (${k.tz})` : '';
  if (k.days?.length) return `, then each ${k.days.join(', ')}${timePart}${tzPart}`;
  if (k.monthly) return `, then monthly (${formatMonthly(k.monthly)})${timePart}${tzPart}`;
  return '';
}
export type Request = { series: string; label: string; from: string; at: string; inst?: string; text?: string; target?: string; message?: number };
export type SeriesWakeCheck = {
  at: string; series: string; label: string; schedule: string; check: string;
  runner: string; from: string; seconds: number; message: string;
};
const MAX_CHECKS_PER_SERIES = 20;
function trimSeriesChecks(list: SeriesWakeCheck[]): SeriesWakeCheck[] {
  const counts = new Map<string, number>(), kept: SeriesWakeCheck[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i], n = (counts.get(c.series) ?? 0) + 1;
    if (n <= MAX_CHECKS_PER_SERIES) { counts.set(c.series, n); kept.push(c); }
  }
  return kept.reverse();
}
type Wakes = { version?: number; pending: Record<string, Wake>; fired: Record<string, string>; requests: Record<string, Request>; checks?: SeriesWakeCheck[] };

const NO_WAKES: Wakes = { pending: {}, fired: {}, requests: {} };
export function wakes(): Wakes {
  return resolved(readJson<Wakes>('wakes.json', NO_WAKES));
}
// What only reads the wakes, as rows and listings for every page after each step of a run: wakes() once per write of wakes.json
// or change of a message book one of its requests is in, frozen.
const wakeViews = new Map<string, { key: string; value: Wakes }>();
let wakesSeen: Wakes | undefined, wakesWritten = 0;
export function wakesView(): Wakes {
  const raw = readView<Wakes>('wakes.json', NO_WAKES);
  if (raw !== wakesSeen) { wakesSeen = raw; wakesWritten++; }
  const books = [...new Set(Object.values(raw.requests ?? {}).map(r => r?.series))].map(sid => {
    const rows = typeof sid === 'string' && /^[\w-]+$/.test(sid) ? messagesAt(seriesDir(sid)) : [];
    return `${rows.length}:${rows.at(-1)?.id ?? 0}`;
  });
  return memo('wakes', wakeViews, '', `${wakesWritten}|${books.join(',')}`, () => deepFreeze(wakes()));
}

// Keep the request scope in its pointer too: a tombstone can explain a missing row even after the canonical body has been purged.
function resolved(stored: Wakes): Wakes {
  if (!stored?.requests || typeof stored.requests !== 'object' || Array.isArray(stored.requests)) throw new Error('invalid scheduler requests');
  let t: Tree | undefined;
  for (const [id, r] of Object.entries(stored.requests)) {
    if (!r || !/^[\w-]+$/.test(id) || Object.keys(r).some(k => !['series', 'label', 'target', 'inst', 'message'].includes(k)))
      throw new Error('invalid wake request reference');
    const { series, label, target, inst: source, message } = r;
    if (typeof series !== 'string' || !/^[\w-]+$/.test(series) || typeof label !== 'string' || !label
      || (target !== undefined && (typeof target !== 'string' || !/^[\w-]+$/.test(target)))
      || (source !== undefined && (typeof source !== 'string' || !/^[\w-]+$/.test(source)))
      || typeof message !== 'number' || !Number.isSafeInteger(message) || message <= 0) throw new Error(`invalid wake request reference ${id}`);
    const rows = messagesAt(seriesDir(series)), row = rows.find(m => m.id === message);
    if (row && (row.entry.op !== 'request' || row.entry.requestId !== id || row.anchor.instance !== target
      || row.entry.label !== label || row.entry.source !== source)) throw new Error(`invalid wake request reference ${id}`);
    if (rows.some(m => m.id > message && m.anchor.instance === target && m.entry.op === 'request-decision'
      && m.entry.requestId === id && m.entry.request === message)) {
      delete stored.requests[id];
    } else if (row) {
      const { from, at, text } = row.entry;
      Object.assign(r, { from, at, ...(text !== undefined && { text }) });
    } else {
      const book = (t ??= treeView()).series[series];
      if (book) try {
        const to = target ? instance(target) : undefined, from = source ? instance(source) : undefined;
        if ((!to || to.seriesId === series) && (to?.hole || from?.hole
          || ((!to || book.single) && labels(series).some(l => (book.single || l.label === label) && instance(l.id).hole)))) {
          delete stored.requests[id];
          continue;
        }
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 404) throw err;
      }
      throw new Error(`invalid wake request reference ${id}`);
    }
  }
  return stored;
}

function saveWakes(w: Wakes) {
  const requests = Object.create(null);
  for (const [id, r] of Object.entries(w.requests)) {
    const { from, at, text, series, target, label, inst: source } = r;
    let message = r.message;
    if (message === undefined) {
      // A recurring wake can outlive the instance that set it or a deleted slot. Do not recreate its request body.
      if ((source && instance(source).hole) || (target ? instance(target).hole : labels(series).some(l => l.label === label && instance(l.id).hole))) continue;
      const dir = seriesDir(series), recorded = messagesAt(dir).findLast(m => m.entry.op === 'request' && m.entry.requestId === id
        && m.entry.at === at && m.anchor.instance === target && m.entry.label === label && m.entry.source === source
        && m.entry.from === from && m.entry.text === text);
      message = recorded?.id ?? appendMessage(dir, target ? { instance: target } : {},
        { seq: 1, by: source ? 'agent' : from, op: 'request', requestId: id, at, from, label, ...(source && { source }), ...(text !== undefined && { text }) }).id;
    }
    requests[id] = { series, label, ...(source && { inst: source }), ...(target && { target }), message };
  }
  writeJson('wakes.json', { ...w, version: 2, requests });
}
const publicWake = (id: string, k: Wake): Wake & { id: string } => {
  const { rev: _r, ...shown } = k;
  return { id, ...shown };
};
const byAt = (a: { at: string }, b: { at: string }) => a.at.localeCompare(b.at);
export const wakesOf = (target: string, w = wakesView()) => Object.entries(w.pending).filter(([, k]) => k.target === target)
  .map(([id, k]) => publicWake(id, k)).sort(byAt);
// Each target's pending wakes as wakesOf gives them, from one pass, for what lists many targets at once; a target's are sorted only
// once it's asked for, as with wakesOf, so a bad one fails only what asks for its target.
export function wakesByTarget(w = wakesView()): (target: string) => (Wake & { id: string })[] {
  const by = new Map<string, (Wake & { id: string })[]>(), sorted = new Set<string>();
  for (const [id, k] of Object.entries(w.pending)) {
    const ks = by.get(k.target), pub = publicWake(id, k);
    if (ks) ks.push(pub);
    else by.set(k.target, [pub]);
  }
  return target => {
    const ks = by.get(target) ?? [];
    if (!sorted.has(target)) { ks.sort(byAt); sorted.add(target); }
    return [...ks];
  };
}

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], dayOf = (d: Date) => WEEK[(d.getDay() + 6) % 7];
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dateIn = (label?: string) => label?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
const serverLocalTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const dtfCache = new Map<string, Intl.DateTimeFormat>();
function getDtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    dtfCache.set(tz, f);
  }
  return f;
}
export function validateTz(tz: unknown): string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 100) throw new HttpError(400, 'tz: must be a valid IANA time zone (such as Asia/Hong_Kong)');
  const trimmed = tz.trim();
  try {
    getDtf(trimmed);
    return trimmed;
  } catch {
    throw new HttpError(400, `tz: unknown IANA time zone ${trimmed}`);
  }
}
type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: string };
function zonedParts(d: Date, tz: string): ZonedParts {
  const parts = getDtf(tz).formatToParts(d);
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, weekday = 'mon';
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') weekday = p.value.toLowerCase().slice(0, 3);
  }
  return { year, month, day, hour, minute, second, weekday };
}
function zonedToUtc(y: number, m: number, d: number, H: number, M: number, S: number, tz: string, ms = 0): Date {
  const targetMs = Date.UTC(y, m - 1, d, H, M, S);
  const wallMs = (u: number) => {
    const p = zonedParts(new Date(u), tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  const offsetAt = (u: number) => wallMs(u) - u;
  const u1 = targetMs - offsetAt(targetMs);
  const u2 = targetMs - offsetAt(u1);
  if (wallMs(u2) === targetMs) {
    const earlier = targetMs - offsetAt(u2 - 3 * 3_600_000);
    return new Date((earlier < u2 && wallMs(earlier) === targetMs ? earlier : u2) + ms);
  }
  if (wallMs(u1) === targetMs) {
    const earlier = targetMs - offsetAt(u1 - 3 * 3_600_000);
    return new Date((earlier < u1 && wallMs(earlier) === targetMs ? earlier : u1) + ms);
  }
  // Spring-forward gap: use pre-transition offset so wall time shifts forward by the gap duration.
  return new Date(targetMs - offsetAt(u1 - 3 * 3_600_000) + ms);
}
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const weekdayOfYmd = (year: number, month: number, day: number) => WEEK[(new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7];
function addDaysYmd(year: number, month: number, day: number, delta: number) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
const fmtYmd = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function ymdInTz(d: Date, tz?: string): string {
  if (!tz) return ymd(d);
  const p = zonedParts(d, tz);
  return fmtYmd(p.year, p.month, p.day);
}
function dayOfInTz(d: Date, tz?: string): string {
  return tz ? zonedParts(d, tz).weekday : dayOf(d);
}
function monthlyDayOf(year: number, month: number, rule: MonthlyRule): number {
  const last = daysInMonth(year, month);
  if (rule.kind === 'day') return Math.min(rule.day, last);
  if (rule.kind === 'last') return last;
  const isWorkday = (d: number) => {
    const wd = weekdayOfYmd(year, month, d);
    return wd !== 'sat' && wd !== 'sun';
  };
  if (rule.kind === 'last-workday') {
    for (let d = last; d >= 1; d--) if (isWorkday(d)) return d;
    return last;
  }
  const workdays: number[] = [];
  for (let d = 1; d <= last; d++) if (isWorkday(d)) workdays.push(d);
  return workdays[Math.min(rule.n, workdays.length) - 1];
}
export function parseDays(input: string | string[]): string[] | undefined {
  const raw = Array.isArray(input) ? input.join(',') : String(input);
  const on = new Set<string>();
  for (const part of raw.toLowerCase().split(',').map(p => p.trim()).filter(Boolean)) {
    const segs = part.split('-');
    if (segs.length > 2) throw new HttpError(400, `days: such as mon-fri or mon,wed,fri, not ${raw}`);
    const [a, b = a] = segs.map(d => WEEK.indexOf(d));
    if (a < 0 || b < 0) throw new HttpError(400, `days: such as mon-fri or mon,wed,fri, not ${raw}`);
    for (let d = a; on.add(WEEK[d]), d !== b; d = (d + 1) % 7);
  }
  const days = WEEK.filter(d => on.has(d));
  return days.length ? days : undefined;
}
export function parseTimes(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 48)
    throw new HttpError(400, 'times: an array of 1 to 24 HH:MM times (24-hour, e.g. ["10:00", "13:00"])');
  const set = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') throw new HttpError(400, 'times: each time must be an HH:MM string');
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
    if (!m) throw new HttpError(400, `times: invalid 24h time ${JSON.stringify(raw)} (use HH:MM)`);
    set.add(`${m[1].padStart(2, '0')}:${m[2]}`);
  }
  const sorted = [...set].sort();
  if (sorted.length < 1 || sorted.length > 24)
    throw new HttpError(400, 'times: an array of 1 to 24 unique HH:MM times');
  return sorted;
}
export function parseMonthly(input: unknown): MonthlyRule {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new HttpError(400, 'monthly: expected { kind: "day", day } | { kind: "last" } | { kind: "workday", n } | { kind: "last-workday" }');
  const obj = input as Record<string, unknown>;
  if (obj.kind === 'day') {
    const day = Number(obj.day);
    if (!Number.isSafeInteger(day) || day < 1 || day > 31) throw new HttpError(400, 'monthly.day: integer from 1 to 31');
    return { kind: 'day', day };
  }
  if (obj.kind === 'last') return { kind: 'last' };
  if (obj.kind === 'workday') {
    const n = Number(obj.n);
    if (!Number.isSafeInteger(n) || n < 1 || n > 23) throw new HttpError(400, 'monthly.n: integer from 1 to 23');
    return { kind: 'workday', n };
  }
  if (obj.kind === 'last-workday') return { kind: 'last-workday' };
  throw new HttpError(400, `monthly.kind: expected day, last, workday, or last-workday, not ${String(obj.kind)}`);
}
// The next of `days` after d, or by -1 the one before it, at d's time of day.
function step(d: Date, days: string[], by: 1 | -1, tz?: string): Date {
  if (!tz) {
    const n = new Date(d);
    do n.setDate(n.getDate() + by); while (!days.includes(dayOf(n)));
    return n;
  }
  const p = zonedParts(d, tz);
  let cur = { year: p.year, month: p.month, day: p.day };
  do cur = addDaysYmd(cur.year, cur.month, cur.day, by); while (!days.includes(weekdayOfYmd(cur.year, cur.month, cur.day)));
  return zonedToUtc(cur.year, cur.month, cur.day, p.hour, p.minute, p.second, tz);
}
export function nextOccurrence(
  fromDate: Date,
  schedule: { days?: string[]; monthly?: MonthlyRule; times?: string[]; tz?: string; at?: string },
  inclusive = false,
): Date | undefined {
  const { days, monthly, times } = schedule;
  if ((!days || !days.length) && !monthly) return undefined;
  const tz = schedule.tz || serverLocalTz();
  const fromMs = fromDate.getTime();
  const slots = times?.length
    ? [...times].sort().map(t => {
        const [h, m] = t.split(':').map(Number);
        return { hour: h, minute: m, second: 0, ms: 0 };
      })
    : (() => {
        const ref = schedule.at ? new Date(schedule.at) : fromDate;
        const validRef = Number.isNaN(ref.getTime()) ? fromDate : ref;
        const rp = zonedParts(validRef, tz);
        return [{ hour: rp.hour, minute: rp.minute, second: rp.second, ms: validRef.getUTCMilliseconds() }];
      })();
  const p = zonedParts(fromDate, tz);
  const ok = (cand: Date) => (inclusive ? cand.getTime() >= fromMs : cand.getTime() > fromMs);
  if (days?.length) {
    for (let offset = 0; offset <= 8; offset++) {
      const day = addDaysYmd(p.year, p.month, p.day, offset);
      if (!days.includes(weekdayOfYmd(day.year, day.month, day.day))) continue;
      let best: Date | undefined;
      for (const s of slots) {
        const cand = zonedToUtc(day.year, day.month, day.day, s.hour, s.minute, s.second, tz, s.ms);
        if (ok(cand) && (!best || cand.getTime() < best.getTime())) best = cand;
      }
      if (best) return best;
    }
    return undefined;
  }
  if (monthly) {
    for (let mo = 0; mo <= 24; mo++) {
      const year = p.year + Math.floor((p.month - 1 + mo) / 12);
      const month = ((p.month - 1 + mo) % 12) + 1;
      const day = monthlyDayOf(year, month, monthly);
      let best: Date | undefined;
      for (const s of slots) {
        const cand = zonedToUtc(year, month, day, s.hour, s.minute, s.second, tz, s.ms);
        if (ok(cand) && (!best || cand.getTime() < best.getTime())) best = cand;
      }
      if (best) return best;
    }
  }
  return undefined;
}

export function stepWeeklyLabel(
  label: string | undefined,
  fromAt: string | Date,
  toAt: string | Date,
  days: string[] | undefined,
  fromTz?: string,
  toTz = fromTz,
): string | undefined {
  const date = dateIn(label);
  if (!date || !days?.length) return label;
  const was = fromAt instanceof Date ? fromAt : new Date(fromAt);
  const next = toAt instanceof Date ? toAt : new Date(toAt);
  if (Number.isNaN(was.getTime()) || Number.isNaN(next.getTime())) return label;
  const wasYmd = ymdInTz(was, fromTz), nextYmd = ymdInTz(next, toTz);
  const prevNextYmd = ymdInTz(step(next, days, -1, toTz), toTz);
  if (wasYmd === nextYmd && (date === nextYmd || date === prevNextYmd)) return label;
  return label!.replace(date, date === wasYmd ? nextYmd : prevNextYmd);
}

export function resumeSchedule(k: Pick<Wake, 'at' | 'days' | 'monthly' | 'times' | 'tz' | 'label'>, now = new Date()): { at: string; label?: string } {
  if (!isRecurring(k) || Date.parse(k.at) > now.getTime()) return { at: k.at, ...(k.label !== undefined && { label: k.label }) };
  const was = new Date(k.at), next = nextOccurrence(now, k, false);
  if (!next) return { at: k.at, ...(k.label !== undefined && { label: k.label }) };
  const nextLabel = stepWeeklyLabel(k.label, was, next, k.days, k.tz, k.tz);
  return { at: next.toISOString(), ...(nextLabel !== undefined && { label: nextLabel }) };
}

// The days a wake first due `at` recurs on, from mon-fri or mon,wed,fri, or none from '', with a series' label's date checked.
export function weekly(text: string | string[], at: Date, label?: string, tz?: string): string[] | undefined {
  const days = parseDays(text), date = dateIn(label);
  if (!days) return undefined;
  const atDay = dayOfInTz(at, tz), atYmd = ymdInTz(at, tz);
  if (!days.includes(atDay)) throw new HttpError(400, `${atYmd} is a ${atDay}, not one of the days it recurs on`);
  const prevYmd = ymdInTz(step(at, days, -1, tz), tz);
  if (label !== undefined && date !== atYmd && date !== prevYmd)
    throw new HttpError(400, `a weekly wake's label holds the date it first fires, ${atYmd}, or the one before it that it fires on, ${prevYmd}`);
  return days;
}

// A series' one-off wake for a label pending already moves it, or is one a recurring wake starting that label has made; any other adds
// up, unless the same is pending, to 20 a target.
export function setWake(target: string, wake: Omit<Wake, 'target'>, caller?: Me): Wake & { id: string } {
  const w = wakes(), t = treeView(), sid = t.series[target] ? target : instance(target).seriesId, s = seriesSettings(seriesDir(sid));
  if (wake.inst) {
    const srcInst = instance(wake.inst);
    if (srcInst.seriesId !== sid) throw new HttpError(403, `${named(t, sid)} is another series: runs can only wake their own series`);
  }
  const p = s.owner && asPerson(s.owner), source = wake.inst ? active.get(wake.inst) : undefined;
  const effectiveOwner = p && caller && caller.email === s.owner ? { ...p, groups: p.groups.filter(g => caller.groups.includes(g)) } : p;
  const immediate = !wake.inst && wake.from === s.owner && wake.at <= new Date().toISOString();
  const owned = wake.inst
    ? source?.inst.id === wake.inst && byToken.has(source.token) && source.runner === s.owner && sameAuthority(source.inst, source.authority)
    : wake.from === s.owner;
  if (wake.check && (!owned || immediate || !effectiveOwner || !can(effectiveOwner, 'wake-check')))
    throw new HttpError(403, 'a wake check needs a scheduled wake of your own series and the wake-check capability');
  const k: Wake = { ...wake, target, immediate: immediate || undefined, request: !owned, ...(source && { sourceRun: source.n }) }, recurring = isRecurring(k), labelled = k.label !== undefined && !recurring;
  // A recurring one keeps its time of day; fire() spaces it.
  if (!recurring && !k.immediate) k.at = new Date(Math.min(k.deadline ? Date.parse(k.deadline) : Infinity, Math.max(Date.parse(k.at), Date.parse(w.fired[target] ?? '1970-01-01') + SPACING_MS))).toISOString();
  const [id = newId(), was] = Object.entries(w.pending).find(([, p]) => p.target === target && p.label === k.label
    && !!p.immediate === !!k.immediate && !!p.request === !!k.request
    && !!p.inst === !!k.inst
    && (!k.request || (p.from === k.from && p.inst === k.inst))
    && (labelled || (p.at === k.at && String(p.days) === String(k.days) && JSON.stringify(p.monthly ?? null) === JSON.stringify(k.monthly ?? null) && String(p.times) === String(k.times) && (p.tz ?? '') === (k.tz ?? '')))) ?? [];
  if (!was && Object.values(w.pending).filter(p => p.target === target).length >= MAX_WAKES) throw new HttpError(409, `${MAX_WAKES} wakes are pending for it: cancel one first`);
  if (!(labelled && was && isRecurring(was))) {
    const preserveSkip = !!(was && isRecurring(was) && recurring && was.check && k.check && was.skipCount && was.skipSince);
    const rev = (k.check || was?.check || was?.rev !== undefined) ? (was?.rev ?? 0) + 1 : undefined;
    w.pending[id] = {
      ...k,
      ...(rev !== undefined && { rev }),
      ...(preserveSkip && { skipCount: was!.skipCount, skipSince: was!.skipSince, lastSkipAt: was!.lastSkipAt, lastSkipMessage: was!.lastSkipMessage }),
    };
  }
  saveWakes(w);
  return publicWake(id, w.pending[id]);
}

export function updateWake(id: string, updater: (was: Wake) => Wake): Wake & { id: string } {
  const w = wakes(), was = w.pending[id];
  if (!was) throw new HttpError(404, 'no such wake pending');
  const next = updater(was);
  if (next.target !== was.target && Object.values(w.pending).filter(p => p.target === next.target).length >= MAX_WAKES)
    throw new HttpError(409, `${MAX_WAKES} wakes are pending for it: cancel one first`);
  const rev = (next.check || was.check || was.rev !== undefined) ? (was.rev ?? 0) + 1 : undefined;
  w.pending[id] = { ...next, ...(rev !== undefined && { rev }) };
  saveWakes(w);
  return publicWake(id, w.pending[id]);
}

export function cancelWake(id: string) {
  const w = wakes();
  delete w.pending[id];
  saveWakes(w);
}

// Every wake and request for these series and instances, as they are archived.
export function cancelWakes(targets: string[]) {
  const target = new Set(targets), w = wakes();
  let changed = false;
  for (const [id, k] of Object.entries(w.pending)) if (target.has(k.target)) { delete w.pending[id]; changed = true; }
  for (const [id, r] of Object.entries(w.requests)) {
    if (target.has(r.series) || (r.target !== undefined && target.has(r.target))) { delete w.requests[id]; changed = true; }
  }
  if (changed) saveWakes(w);
}

export const canRollAtClose = (k: Wake) => isRecurring(k) && (!k.inst || k.inst === k.target);

type Rollover = ReadonlySet<string> | 'preserve' | 'arm' | null;
function rolloverOf(inst: Instance, t: Tree, historical: 'preserve' | 'arm'): Rollover {
  if (t.series[inst.seriesId]?.single || archived(t, inst.seriesId)) return null;
  const recorded = inst.terminalEvent?.rolloverWakes;
  return Array.isArray(recorded) ? new Set(recorded) : historical;
}

// Read the recorded decision, not today's grants. Only present wakes can be armed; never recreate an ended or moved one.
function settleClosedWakes(closed: ReadonlyMap<string, Rollover>) {
  if (!closed.size) return;
  const w = wakes();
  let changed = false;
  for (const [id, k] of Object.entries(w.pending)) {
    const disposition = closed.get(k.target);
    if (disposition === undefined) continue;
    const keep = disposition === 'preserve' ? isRecurring(k) && k.rollover === true
      : (disposition === 'arm' || disposition?.has(id)) && canRollAtClose(k);
    if (!keep) { delete w.pending[id]; changed = true; }
    else if (k.rollover !== true) { k.rollover = true; delete k.immediate; changed = true; }
  }
  for (const [id, r] of Object.entries(w.requests)) {
    if (r.target !== undefined && closed.has(r.target)) { delete w.requests[id]; changed = true; }
  }
  if (changed) saveWakes(w);
}

export function onInstanceClosed(instId: string) {
  settleClosedWakes(new Map([[instId, rolloverOf(instance(instId), treeView(), 'arm')]]));
}

// Archiving cancels any pending logged OOM retry wake with a targeted quiet interrupt so restore never revives it
// while preserving any later queued owner comment.
export function cancelPendingOom(insts: Instance[], by: string) {
  for (const inst of insts) {
    if (inst.hole || inst.doc.status !== 'open') continue;
    const p = pending(inst, Math.max(seenBefore(inst), stopped(inst)));
    if (p.some(isOomRecovery)) {
      clearTimeout(debounce.get(inst.id));
      debounce.delete(inst.id);
      waiting.delete(inst);
      inst.append(by, 'interrupt', { quiet: true, why: 'archived' });
    }
  }
}

export function seriesWakeChecks(): SeriesWakeCheck[] {
  const list = wakesView().checks;
  return Array.isArray(list) ? list : [];
}

export function dropRequest(id: string, by: string, how: 'started' | 'dismissed'): Request {
  const w = wakes(), r = w.requests[id];
  if (!r) throw new HttpError(404, `no request ${id}`);
  appendMessage(seriesDir(r.series), r.target ? { instance: r.target } : {},
    { seq: 1, at: new Date().toISOString(), by, op: 'request-decision', requestId: id, request: r.message, how });
  delete w.requests[id];
  saveWakes(w);
  return r;
}

// Creation records its real actor; only an authorized wake can initiate execution.
export function startWith(seriesId: string, label: string, by: string, wakes: Woken[]): Instance {
  if (instances(seriesId).filter(i => i.doc.status === 'open').length >= MAX_OPEN) throw new HttpError(409, `${MAX_OPEN} instances of ${treeView().series[seriesId].name} are open: a new one waits until one closes`);
  return wakeWith(createInstance(seriesId, label, by), wakes);
}

// Wakes an instance, each wake logged with who set it and its text, a note unless it's the owner's word (standing()).
type Woken = { from: string; immediate?: boolean; text?: string; inst?: string; sourceRun?: number; quiet?: boolean; note?: boolean; authority?: Authority; initiator?: string; schedule?: string; check?: string; closed?: { inst: string; seq: number }; skippedChecks?: SkippedChecks };
export function wakeWith(inst: Instance, wakes: Woken[]): Instance {
  if (inst.doc.status !== 'open' || inst.closing) throw new HttpError(409, `${inst.label} is ${inst.closing ? 'closing' : inst.doc.status}`);
  for (const wake of wakes) {
    const r = ownerOf(inst);
    const lease = wake.authority ?? (!wake.inst && wake.from === r.by && r.consent ? authority(inst) : undefined);
    const fields = { ...wake, authority: lease, initiator: lease?.owner };
    inst.append('server', 'wake', { ...fields, ...(woken(inst, fields).word === 'note' && { note: true }) });
  }
  if (wakes.some(w => !w.quiet)) kick(inst);
  return inst;
}

function wakeConfig(k?: Wake) {
  if (!k) return undefined;
  const { skipCount: _c, skipSince: _s, lastSkipAt: _a, lastSkipMessage: _m, ...rest } = k;
  return rest;
}

function skippedOf(wake: Wake, fallbackUntil: string): SkippedChecks | undefined {
  if (!wake.skipCount || !wake.skipSince) return undefined;
  return { count: wake.skipCount, since: wake.skipSince, until: wake.lastSkipAt ?? fallbackUntil, ...(wake.lastSkipMessage !== undefined && { lastMessage: wake.lastSkipMessage }) };
}

function clearSkipStreak(inst: Instance, scheduleId?: string) {
  const w = wakes();
  let changed = false;
  for (const [id, k] of Object.entries(w.pending)) {
    const matchesInstance = k.target === inst.id || k.deadlineTarget === inst.id;
    const matchesSeriesWake = k.target === inst.seriesId && (scheduleId === id || (k.label !== undefined && k.label === inst.label));
    if ((matchesInstance || matchesSeriesWake) && (k.skipCount || k.skipSince || k.lastSkipAt || k.lastSkipMessage)) {
      delete k.skipCount;
      delete k.skipSince;
      delete k.lastSkipAt;
      delete k.lastSkipMessage;
      changed = true;
    }
  }
  if (changed) saveWakes(w);
}

function advanceWake(w: Wakes, id: string, wake: Wake, opts?: { clearDeadline?: boolean; nowMs?: number }) {
  const { deadlineTarget, deadlineLabel, skipCount: _c, skipSince: _s, lastSkipAt: _a, lastSkipMessage: _m, ...k } = wake;
  // A backstop never edits the recurring schedule's time or label, including if an older server reads it.
  if (deadlineTarget || deadlineLabel) {
    const { deadline: _d, ...rest } = k;
    w.pending[id] = rest;
    return;
  }
  delete w.pending[id];
  if (!isRecurring(k)) return;
  const was = new Date(k.at), next = nextOccurrence(was, k, false);
  if (!next) return;
  const date = dateIn(k.label);
  const nextLabel = date && k.days?.length
    ? (() => {
        const wasYmd = ymdInTz(was, k.tz), nextYmd = ymdInTz(next, k.tz);
        if (wasYmd === nextYmd) return k.label;
        return k.label!.replace(date, date === wasYmd ? nextYmd : wasYmd);
      })()
    : k.label;
  const { deadline: oldDeadline, ...base } = k;
  const nowMs = opts?.nowMs ?? Date.now();
  const deadlineMs = oldDeadline ? Date.parse(oldDeadline) : NaN;
  const keepDeadline = !opts?.clearDeadline && Number.isFinite(deadlineMs) && deadlineMs > nowMs && next.getTime() < deadlineMs ? oldDeadline : undefined;
  w.pending[id] = {
    ...base,
    ...(keepDeadline ? { deadline: keepDeadline } : {}),
    immediate: undefined,
    at: next.toISOString(),
    ...(nextLabel !== undefined ? { label: nextLabel } : {}),
  };
}

function scheduled(wake: Wake, id: string, from: string, lease: Authority, text = wake.text): Woken {
  return { from, immediate: wake.immediate, text, inst: wake.inst, sourceRun: wake.sourceRun, authority: lease, initiator: lease.owner, schedule: id };
}

export function wakeCheckStatus(inst: Instance): { at: string; message: string; schedule?: string } | undefined {
  if (inst.doc.status !== 'open') return;
  const e = inst.log.findLast(e => ['wake-check', 'run', 'authority', 'duplicate'].includes(e.op));
  if (e?.op === 'wake-check') return { at: e.at, message: e.message as string,
    ...(typeof e.schedule === 'string' && { schedule: e.schedule }) };
}

function currentCheck(c: Check, w = wakesView(), t = treeView()) {
  const { seriesId, inst, authority: lease } = c, owner = asPerson(lease.owner);
  const target = inst ?? seriesId;
  if (stopping || c.cancel.signal.aborted || !owner || !can(owner, 'wake-check')
    || !sameAuthority(target, lease) || !ownerOf(target).consent?.autonomous || archived(t, seriesId)
    || JSON.stringify(wakeConfig(w.pending[c.id])) !== JSON.stringify(wakeConfig(c.wake))) return false;
  if (inst) {
    if (inst.doc.status !== 'open' || inst.closing || (t.series[c.wake.target] && inst.label !== c.wake.label)) return false;
  } else {
    if (instances(seriesId).filter(i => i.doc.status === 'open').length >= MAX_OPEN) return false;
    // If any instance with the target label now exists (open, closing, closed, abandoned, or deleted),
    // invalidate this missing-target check so fire() re-resolves against the real instance.
    if (c.label && instances(seriesId).some(i => !i.hole && i.label === c.label)) return false;
  }
  const reachable = [seriesId, ...reach(t, seriesId)];
  return !c.view || Object.values(c.view.series).every(id => reachable.includes(id));
}

// Unlike a run's token, this opens only the two read-only routes in server.ts, never the proxy or a browser.
export function wakeCheckView(token: string) {
  const c = [...checking.values()].find(c => c.token === token);
  if (c?.view && !c.signal?.aborted && currentCheck(c) && (!c.indexes || c.indexes.valid())) return { inst: c.inst, label: c.label, view: c.view };
}

function checkReason(failure: string) {
  switch (failure) {
    case 'timed out': return 'timeout';
    case 'script not found in working/': return 'missing';
    case 'index cache is stale': return 'stale';
    case 'index snapshot changed': return 'invalidated';
    case 'could not prepare the read-only check': return 'preparation';
    default: return failure ? 'check-error' : undefined;
  }
}

async function checkWake(c: Check, from: string) {
  const { seriesId, inst, wake, id, token, authority: lease } = c, started = Date.now(), runDir = join(rfDir(), 'runs', token);
  const index = join(runDir, 'index');
  const deadline = wake.deadline ? Date.parse(wake.deadline) : Infinity, expires = Math.min(deadline, started + 60_000);
  const indexCut = c.indexCut = new AbortController();
  const budget = AbortSignal.timeout(Math.max(1, expires - started)), signal = c.signal = AbortSignal.any([budget, c.cancel.signal, indexCut.signal]);
  const checkpoint = () => {
    signal.throwIfAborted();
    if (Date.now() >= expires || !currentCheck(c) || (c.indexes && !c.indexes.valid())) throw new HttpError(409, 'the check can no longer run');
  };
  let result: Awaited<ReturnType<typeof runWakeCheck>> | undefined, failure = '', retryAgainstTarget = false, deferredActiveHost = false;
  let host: Instance | undefined;
  let endMount = () => {}, createdInst: Instance | undefined;
  const hostBusy = (h?: Instance) => Boolean(h && h.doc.status === 'open' && (active.has(h.id) || isRetiring(h.id)));
  const checkHostNotBusy = () => {
    checkpoint();
    if (hostBusy(host)) {
      deferredActiveHost = true;
      throw new HttpError(409, 'wake check host is running');
    }
  };
  try {
    // The wake stays pending until decided, including across a restart. A slow confirmation or cache copy cannot hold its budget.
    const aborted = Promise.withResolvers<never>(), listen = addAbortListener(signal, () => aborted.reject(signal.reason));
    let script: string | undefined;
    try {
      script = await Promise.race([(async () => {
        checkpoint();
        await confirm(lease.owner, checkpoint, signal);
        checkpoint();
        endMount = beginMount(seriesId);
        const author = wake.inst ? (() => { try { const a = instance(wake.inst); return !a.hole && a.doc.status !== 'deleted' && a.seriesId === seriesId ? a : undefined; } catch { return undefined; } })() : undefined;
        const candidates: (Instance | undefined)[] = inst
          ? [inst, author, closedBefore(inst).at(-1)]
          : [
              c.rolloverFrom,
              author,
              ...instances(seriesId)
                .filter(i => i.doc.status === 'closed' && !i.isLegacyAbandoned() && (!c.label || i.label.localeCompare(c.label, 'en', { numeric: true }) < 0))
                .sort((a, b) => b.label.localeCompare(a.label, 'en', { numeric: true })),
              ...instances(seriesId)
                .filter(i => i.doc.status === 'open' && (!c.label || i.label.localeCompare(c.label, 'en', { numeric: true }) < 0))
                .sort((a, b) => b.label.localeCompare(a.label, 'en', { numeric: true })),
            ];
        for (const i of candidates) {
          if (!i || i.seriesId !== seriesId || i.hole || i.doc.status === 'deleted' || i.isLegacyAbandoned()) continue;
          const fd = openFile(i.dir, wake.check!);
          if (fd === undefined) continue;
          closeSync(fd);
          host = i;
          break;
        }
        if (hostBusy(host)) {
          deferredActiveHost = true;
          return;
        }
        const v = c.view = inst ? view(inst, lease) : seriesView(seriesId, lease);
        const hostPath = host && Object.keys(v.names).find(p => v.names[p] === host!.id);
        const script = hostPath ? `${hostPath}/${wake.check}` : undefined;
        if (!script) { failure = 'script not found in working/'; return; }
        mkdirSync(index, { recursive: true });
        const indexes = await prepare(inst ?? seriesId, index, lease, signal, wake.maxStaleMin);
        checkHostNotBusy();
        if (indexes) {
          c.indexes = indexes;
          checkHostNotBusy();
          v.ro.push([index, '/index']);
          v.env.RF_INDEX = '/index';
        }
        return script;
      })(), aborted.promise]);
    } catch (e) {
      endMount();
      if (deferredActiveHost) return;
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`wake-check prepare failed (${seriesId}/${wake.check}):`, scrubText(msg).text.slice(0, 300));
      failure = /stale/i.test(msg) ? 'index cache is stale'
        : /not ready/i.test(msg) ? 'index cache is not ready'
        : /copy limit|exceeds/i.test(msg) ? 'index copy limit exceeded'
        : 'could not prepare the read-only check';
    } finally {
      listen[Symbol.dispose]();
    }
    if (deferredActiveHost) {
      endMount();
      return;
    }
    if (script) {
      // Release the series mount barrier once bwrap has mounted and bridged, while keeping checking[c.key] until exit.
      const live = skills().map(s => ({ id: s.id, dir: realpathSync(s.dir) }));
      try { result = await runWakeCheck({ token, id: inst?.id ?? '', view: c.view!, skills: live, script, signal, checkpoint: checkHostNotBusy, onMounted: endMount }); }
      catch (e) {
        if (deferredActiveHost) return;
        failure = (e as Error).message;
      } finally { endMount(); }
    } else {
      endMount();
    }
    const w = wakes(), at = Date.now(), now = new Date(at).toISOString();
    const liveWake = w.pending[id];
    if (!liveWake || !currentCheck(c, w)) {
      retryAgainstTarget = !inst && !!liveWake && !!c.label
        && instances(seriesId).some(i => !i.hole && i.label === c.label && !i.closing);
      return;
    }
    const forced = at >= deadline || (budget.aborted && expires === deadline);
    if (budget.aborted || at >= expires) { result = undefined; failure = 'timed out'; }
    else if (indexCut.signal.aborted || (c.indexes && !c.indexes.valid())) { result = undefined; failure = 'index snapshot changed'; }
    advanceWake(w, id, liveWake, { clearDeadline: forced });
    w.fired[liveWake.target] = now;
    if (!forced && result?.decision === 'stop') {
      const skipState = {
        skipCount: (liveWake.skipCount ?? 0) + 1,
        skipSince: liveWake.skipSince ?? now,
        lastSkipAt: now,
        lastSkipMessage: result.message,
      };
      const seconds = Math.round((Date.now() - started) / 1000);
      if (inst) {
        if (wakeCheckStatus(inst)?.message !== result.message) inst.append('server', 'wake-check', {
          message: result.message, seconds, runner: lease.owner, from, schedule: id, check: liveWake.check,
        });
      } else {
        const list = Array.isArray(w.checks) ? w.checks : [];
        list.push({ at: now, series: seriesId, label: c.label ?? '', schedule: id, check: liveWake.check!, runner: lease.owner, from, seconds, message: result.message });
        w.checks = trimSeriesChecks(list);
      }
      const next = w.pending[id];
      if (liveWake.deadline) {
        if (!next) w.pending[id] = { ...liveWake, at: liveWake.deadline, ...skipState };
        else {
          Object.assign(next, skipState);
          if (next.at >= liveWake.deadline) {
            next.deadline = liveWake.deadline;
            if (next.at > liveWake.deadline) {
              if (inst) next.deadlineTarget = inst.id;
              else if (c.rolloverFrom) next.deadlineTarget = c.rolloverFrom.id;
              else if (c.label) next.deadlineLabel = c.label;
              else next.deadlineTarget = seriesId;
            }
          }
        }
      } else if (next) {
        Object.assign(next, skipState);
      }
    } else {
      const text = forced ? liveWake.text : failure ? `wake check failed: ${failure}` : result?.message;
      const skippedChecks = skippedOf(liveWake, now);
      const wakeEntry = { ...scheduled(liveWake, id, from, lease, text), gate: forced ? 'deadline' : checkReason(failure) ?? 'continue', ...(!forced && { check: liveWake.check, note: true }), ...(skippedChecks && { skippedChecks }) };
      if (inst) {
        const hadQueuedWhy = queuedWhyMap.has(inst.id);
        wakeWith(inst, [wakeEntry]);
        if (!hadQueuedWhy) queuedWhyMap.delete(inst.id);
      } else if (instances(seriesId).filter(i => i.doc.status === 'open').length < MAX_OPEN) {
        const spawnLabel = c.label ?? freeLabel(seriesId, 'Untitled');
        const created = createdInst = startWith(seriesId, spawnLabel, liveWake.inst ? 'agent' : liveWake.from, [wakeEntry]);
        if (c.rolloverFrom) {
          w.fired[created.id] = now;
          if (w.pending[id]) {
            w.pending[id].target = created.id;
            delete w.pending[id].rollover;
            if (w.pending[id].inst) { w.pending[id].inst = created.id; delete w.pending[id].sourceRun; }
          }
        }
      } else {
        addRequest(w, { series: seriesId, label: c.label ?? freeLabel(seriesId, 'Untitled'), from, at: now, ...(liveWake.inst && { inst: liveWake.inst }), ...(liveWake.text && { text: liveWake.text }) }, isRecurring(liveWake));
      }
    }
    saveWakes(w);
  } finally {
    endMount();
    checking.delete(c.key);
    rmSync(runDir, { recursive: true, force: true });
    if (!stopping) {
      const wakeTarget = inst ?? createdInst;
      if (wakeTarget) {
        if (runnable(wakeTarget) && !busyInst(wakeTarget.id)) {
          clearTimeout(debounce.get(wakeTarget.id));
          debounce.delete(wakeTarget.id);
          start(wakeTarget);
        } else if (inst) {
          bail(inst);
        }
      }
      startWaiting();
      if (draining) changes.emit('change', 'tree');
      if (retryAgainstTarget) queueMicrotask(tick);
    }
  }
}

function addRequest(w: Wakes, r: Request, coalesce: boolean, id = newId()) {
  if (coalesce && Object.values(w.requests).some(x => x.series === r.series && (r.target ? x.target === r.target : !x.target && x.label === r.label))) return;
  w.requests[id] = r;
}

export function fire() {
  if (stopping) return;
  startWaiting();
  const w = wakes(), now = new Date().toISOString(), t = treeView();
  const ready = Object.entries(w.pending)
    .filter(([, wake]) => !wake.paused)
    .map(([id, wake]) => ({ id, wake, at: wake.deadlineTarget || wake.deadlineLabel ? wake.deadline! : wake.at }))
    .filter(k => k.at <= now).sort((a, b) => a.at.localeCompare(b.at));
  let changed = false;
  for (const { id, wake } of ready) {
    try {
      const recurring = isRecurring(wake), target = wake.deadlineTarget ?? wake.target, label = wake.deadlineTarget ? undefined : (wake.deadlineLabel ?? wake.label);
      const deadline = !!wake.deadline && wake.deadline <= now, backstop = deadline && (wake.deadlineTarget || wake.deadlineLabel || wake.at <= wake.deadline!);
      const backstopHrs = wakeBackstopHours(wake.backstopHours);
      const recurringDue = recurring && !deadline && !!wake.skipCount && !!wake.skipSince
        && (Date.parse(now) - Date.parse(wake.skipSince) >= backstopHrs * 3_600_000);
      if (!wake.immediate && !backstop && !recurringDue && Date.parse(w.fired[target] ?? '1970-01-01') + SPACING_MS > Date.parse(now)) continue;
      // One a person set goes only while they may see its workspace, and a run's only for its own series.
      const targetSeries = t.series[target] ? target : instance(target).seriesId, wsId = t.series[targetSeries].workspace, ws = t.workspaces[wsId];
      if ([...checking.values()].some(c => c.id === id)) continue;
      let src: Instance | undefined;
      if (wake.inst) {
        try { src = instance(wake.inst); } catch {}
        if (!src || src.seriesId !== targetSeries || t.series[src.seriesId]?.workspace !== wsId) {
          delete w.pending[id];
          changed = true;
          console.log(`a wake for ${named(t, targetSeries)} went unfired, as the instance that set it is in another series`);
          continue;
        }
      }
      const setter = asPerson(wake.from);
      if (wake.request && !wake.inst && wake.from.includes('@') && !(setter && canWork(setter, ws))) {
        delete w.pending[id];
        changed = true;
        console.log(`a wake ${wake.from} set went unfired, as they can ${setter && canSee(setter, ws) ? 'now only view' : 'no longer see'} ${ws.name}`);
        continue;
      }
      const s = seriesSettings(seriesDir(targetSeries)), owner = s.owner && asPerson(s.owner);
      const known = t.series[target] ? (label ? instances(target).find(i => !i.hole && i.label === label)?.id : undefined) : target, knownInst = known ? instance(known) : undefined;
      if (knownInst?.hole) {
        if (recurring && wake.deadlineTarget && wake.target !== wake.deadlineTarget) advanceWake(w, id, wake, { clearDeadline: deadline, nowMs: Date.parse(now) });
        else delete w.pending[id];
        changed = true;
        continue;
      }
      // Defer without consuming or advancing the wake while a close/abandon is still committing or packing.
      if (knownInst?.closing) continue;
      const closedInstanceTarget = Boolean(!t.series[target] && knownInst && knownInst.doc.status !== 'open');
      const isRollover = Boolean(closedInstanceTarget && recurring && wake.rollover === true && !t.series[targetSeries].single && (!wake.inst || wake.inst === known));
      if (closedInstanceTarget && !isRollover) {
        if (recurring && wake.deadlineTarget && wake.target !== wake.deadlineTarget) advanceWake(w, id, wake, { clearDeadline: deadline, nowMs: Date.parse(now) });
        else delete w.pending[id];
        changed = true;
        console.log(`a wake for ${named(t, knownInst!.seriesId)}/${knownInst!.label} found it ${knownInst!.doc.status}, so it woke nothing`);
        continue;
      }
      // Where the run that set it is now, though it was renamed or moved since.
      const from = src ? `${named(t, src.seriesId)}/${src.label}` : wake.from;
      const siblingWake = Boolean(wake.inst && known && known !== wake.inst && !isRollover);
      const authorized = !siblingWake && wake.request === false && !!s.consent && s.consent.by === s.owner && s.consent.workspace === wsId
        && !!owner && canWork(owner, ws)
        && (s.consent.autonomous || (!!wake.immediate && !wake.inst && wake.from === s.owner));
      if (!authorized) {
        advanceWake(w, id, wake, { clearDeadline: deadline, nowMs: Date.parse(now) });
        changed = true;
        if (!isRollover && knownInst && knownInst.doc.status !== 'open') {
          console.log(`a wake for ${named(t, knownInst.seriesId)}/${knownInst.label} found it ${knownInst.doc.status}, so it woke nothing`);
          continue;
        }
        const reqTarget = isRollover ? undefined : (known ?? (t.series[target] ? undefined : target));
        const reqLabel = isRollover
          ? freeLabel(targetSeries, 'Untitled')
          : knownInst ? knownInst.label : (label ?? freeLabel(targetSeries, 'Untitled'));
        addRequest(w, { series: targetSeries, label: reqLabel, ...(reqTarget && { target: reqTarget }), from, at: now, ...(wake.inst && { inst: wake.inst }), ...(wake.text && { text: wake.text }) }, recurring, recurring ? newId() : id);
        continue;
      }
      const lease = authority(targetSeries);
      const inst = isRollover ? undefined : knownInst;
      if (inst && wake.skipSince && inst.log.some(e => e.op === 'run' && Date.parse(e.at) > Date.parse(wake.skipSince!))) {
        delete wake.skipCount;
        delete wake.skipSince;
        delete wake.lastSkipAt;
        delete wake.lastSkipMessage;
        changed = true;
      }
      const recurringBackstop = recurring && !deadline && !!wake.skipCount && !!wake.skipSince
        && (Date.parse(now) - Date.parse(wake.skipSince) >= backstopHrs * 3_600_000);
      const canStart = inst ? inst.doc.status === 'open' : instances(targetSeries).filter(i => i.doc.status === 'open').length < MAX_OPEN;
      const checkKey = inst ? inst.id : targetSeries;
      if (canStart && wake.check && !deadline && !recurringBackstop && !wake.immediate && can(owner, 'wake-check') && (!inst || (!active.has(inst.id) && !due(inst)))) {
        if (checking.has(checkKey) || (inst ? (active.has(inst.id) || [...retiring].some(a => a.inst.id === inst.id)) : false) || full(startingCount())) continue;
        // Do not create a new open instance before the check decides `continue`: a `stop` leaves zero empty instances on disk.
        const c: Check = {
          id, key: checkKey, wake, seriesId: targetSeries, label: inst?.label ?? (isRollover ? undefined : label), inst,
          ...(isRollover && { rolloverFrom: knownInst }),
          authority: lease, token: randomUUID(), cancel: new AbortController(),
        };
        checking.set(checkKey, c);
        c.ended = checkWake(c, from).catch(e => console.error(`a wake check for ${inst?.id ?? targetSeries} failed to settle`, e));
        continue;
      }
      advanceWake(w, id, wake, { clearDeadline: deadline, nowMs: Date.parse(now) });
      changed = true;
      w.fired[target] = now;
      if (!canStart) {
        if (inst) console.log(`a wake found ${named(t, inst.seriesId)}/${inst.label} ${inst.doc.status}, so it woke nothing`);
        else addRequest(w, { series: targetSeries, label: (isRollover ? undefined : label) ?? freeLabel(targetSeries, 'Untitled'), from, at: now, ...(wake.inst && { inst: wake.inst }), ...(wake.text && { text: wake.text }) }, recurring);
      } else {
        const skippedChecks = skippedOf(wake, now);
        const wakeText = recurringBackstop
          ? `recurring wake-check backstop reached after ${backstopHrs}h / ${wake.skipCount} skipped ${wake.skipCount === 1 ? 'check' : 'checks'}${wake.text ? `: ${wake.text}` : ''}`
          : wake.text;
        const gate = deadline ? 'deadline' : recurringBackstop ? 'backstop' : wake.immediate ? 'immediate' : wake.check ? 'bypass' : 'unconfigured';
        const entry = { ...scheduled(wake, id, from, lease, wakeText), gate, ...(skippedChecks && { skippedChecks }) };
        if (inst) wakeWith(inst, [entry]);
        else {
          const spawnLabel = (isRollover ? undefined : label) ?? freeLabel(targetSeries, 'Untitled');
          const created = startWith(targetSeries, spawnLabel, wake.inst ? 'agent' : wake.from, [entry]);
          if (isRollover) {
            w.fired[created.id] = now;
            if (w.pending[id]) {
              w.pending[id].target = created.id;
              delete w.pending[id].rollover;
              if (w.pending[id].inst) { w.pending[id].inst = created.id; delete w.pending[id].sourceRun; }
            }
          }
        }
      }
    } catch (e) {
      console.error(`wake ${id} failed to fire`, e);
    }
  }
  if (changed) saveWakes(w);
  if (ungroupedGcConfig().enabled) {
    void sweepIdleUngrouped().catch(e => console.error('ungrouped gc sweep failed', e));
  }
}

const sweeping = new Set<string>();

function ungroupedGcConfig(): { enabled: boolean; owners?: Set<string> } {
  const raw = process.env.RF_UNGROUPED_GC_OWNERS;
  if (raw !== undefined) {
    const set = new Set(raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    return set.size ? { enabled: true, owners: set } : { enabled: false };
  }
  return process.env.RF_UNGROUPED_GC === '1' ? { enabled: true } : { enabled: false };
}

function hasLoginHold(inst: Instance): boolean {
  const owner = ownerOf(inst).by;
  if (!owner) return false;
  const expiredLogins = new Set(
    inst.log
      .filter(e => e.op === 'expired' && !e.left && e.runner === owner && typeof e.login === 'string')
      .map(e => e.login as string),
  );
  for (const login of expiredLogins) {
    if (held(inst, login, owner, login !== 'openrouter')) return true;
  }
  return false;
}

// What reads a log, due() and hasLoginHold(), goes last, as a sweep asks this of every task.
function isIdleUngroupedEligible(sid: string, inst: Instance, now: number, idleMs: number, allowedOwners?: Set<string>, ignoreClosing = false, t = treeView(), w = wakesView()): boolean {
  if (inst.hole || (!ignoreClosing && inst.closing) || inst.doc.status !== 'open') return false;
  const lastMs = Date.parse(inst.activeAt);
  if (!Number.isFinite(lastMs) || now - lastMs < idleMs) return false;
  const s = t.series[sid];
  if (!s || !s.single || archived(t, sid) || busy(sid)) return false;
  if (allowedOwners) {
    const owner = ownerOf(sid, t).by?.toLowerCase();
    if (!owner || !allowedOwners.has(owner)) return false;
  }
  if (debounce.has(inst.id) || waiting.has(inst) || starting.has(inst.id)) return false;
  for (const k of Object.values(w.pending)) {
    if (k.target === inst.id || k.target === sid) return false;
  }
  for (const r of Object.values(w.requests)) {
    if (r.series === sid || r.inst === inst.id) return false;
  }
  return !due(inst) && !hasLoginHold(inst);
}

const SKIP_SWEEP = Symbol('skip-sweep');

// Auto-close open Ungrouped (single: true) instances that have been idle for >= 24h;
// recurring series stay on their existing MAX_OPEN cap.
export async function sweepIdleUngrouped(
  now = Date.now(),
  idleMs = Number(process.env.RF_UNGROUPED_IDLE_MS ?? UNGROUPED_IDLE_MS),
): Promise<string[]> {
  if (!Number.isFinite(idleMs) || idleMs <= 0) return [];
  const cfg = ungroupedGcConfig();
  if (process.env.RF_UNGROUPED_GC_OWNERS !== undefined && !cfg.enabled) return [];
  const allowedOwners = cfg.owners;
  const t = treeView(), w = wakesView(), bySeries = instancesBySeries(), pendingAudits = pendingBrowserAuditInsts(), closed: string[] = [];
  for (const [sid, s] of Object.entries(t.series)) {
    if (!s.single || archived(t, sid) || busy(sid)) continue;
    for (const inst of bySeries(sid)) {
      if (sweeping.has(inst.id) || pendingAudits.has(inst.id)) continue;
      if (!isIdleUngroupedEligible(sid, inst, now, idleMs, allowedOwners, false, t, w)) continue;
      sweeping.add(inst.id);
      try {
        const owner = asPerson(ownerOf(inst, t).by);
        await inst.close(AGENT, {
          quiet: true,
          skipFileCheck: true,
          deferCompaction: !!owner && can(owner, 'defer-close-compaction'),
          allow: () => {
            if (hasPendingBrowserAudit(inst.id)) throw SKIP_SWEEP;
            if (!isIdleUngroupedEligible(sid, inst, Math.max(now, Date.now()), idleMs, allowedOwners, true)) throw SKIP_SWEEP;
          },
        });
        const text = 'Closed automatically after 24h idle';
        const o = inst.append('server', 'outcome', { text });
        await commitOutcome(inst, AGENT, `Outcome: ${text}`, o.seq);
        cancelWakes([inst.id]);
        changes.emit('change', inst.id);
        changes.emit('change', 'tree');
        closed.push(inst.id);
      } catch (e) {
        if (e === SKIP_SWEEP) continue;
        console.error(`failed to auto-close idle ungrouped instance ${inst.id}`, e);
      } finally {
        sweeping.delete(inst.id);
      }
    }
  }
  return closed;
}

// Why a run was cut, its done's error, which `rf runs` tells from a failure: a restart, or a change that broke its lease (leases()).
// Either way its instance is woken to carry on.
export const CUT = { restart: 'a restart cut the run', authority: 'its series authority ended', moved: 'its series moved', runner: 'its series owner can no longer execute it', deleted: 'its instance was deleted' };
// Legacy cut reasons no longer emitted, retained so `cachedRunsOf()` still classifies historical log.jsonl `done` entries as `'cut'`.
export const LEGACY_CUT: readonly string[] = ['its reach narrowed', 'an instance in its reach was deleted'];

// Recovery accounts for the captured executor and resumes only a still-valid captured authority.
// No git runs at startup, so interrupted commit locks can be removed.
export type ReapWait = Promise<unknown> | {
  closed?: Promise<unknown>;
  closedFor?: (instId: string) => Promise<unknown> | undefined;
  pending?: ReadonlySet<string>;
};

export function recover(after?: ReapWait) {
  // A deletion a restart cut is done: what's left of its folder goes.
  const t = treeView(), bySeries = instancesBySeries(), series = Object.keys(t.series), terminal = new Map<string, Rollover>();
  for (const id of series) for (const inst of bySeries(id)) {
    if (inst.hole) inst.clear();
    else if (inst.doc.status === 'closed') terminal.set(inst.id, rolloverOf(inst, t, 'preserve'));
  }
  settleClosedWakes(terminal);
  const isHandle = Boolean(after && typeof after === 'object' && !('then' in after));
  const globalWait = (isHandle ? (after as { closed?: Promise<unknown> }).closed : after as Promise<unknown> | undefined)?.catch(() => {});
  const closedFor = isHandle ? (after as { closedFor?: (instId: string) => Promise<unknown> | undefined }).closedFor : undefined;
  const initialPending = isHandle ? (after as { pending?: ReadonlySet<string> }).pending : undefined;
  const pendingAudits = new Set<string>([...(initialPending ?? []), ...pendingBrowserAuditInsts()]);
  for (const id of series) for (const inst of bySeries(id)) {
    if (inst.hole) continue;
    cleanupStaleGitFiles(inst.dir);
    if (inst.doc.status !== 'open') continue;
    const run = inst.log.findLast(e => e.op === 'run' || e.op === 'done');
    const hadPendingAudit = pendingAudits.has(inst.id);
    const instWait = hadPendingAudit ? (closedFor ? closedFor(inst.id)?.catch(() => {}) : globalWait) : undefined;
    if (run?.op === 'run') {
      const calls = inst.log.filter(e => e.op === 'call' && e.run === run.run);
      const cost = calls.reduce((t, e) => t + ((e.cost as number | undefined) ?? 0), 0);
      const estimated = calls.some(e => e.estimated === true);
      const done = inst.append('server', 'done', { run: run.run, aborted: true, seen: seenBefore(inst), cost: +cost.toFixed(6), estimated, error: CUT.restart });
      const held = Math.max(inst.log.findLast(e => e.op === 'authority')?.seq ?? 0, inst.log.findLast(e => e.op === 'interrupt')?.seq ?? 0);
      const lease = run.authority as Authority | undefined;
      if (lease?.autonomous && ownerOf(inst).consent?.autonomous && sameAuthority(inst, lease) && (held < run.seq || pending(inst, held).length)) inst.append('server', 'wake', { reason: `A restart cut run ${run.run}; carry on`, from: 'server', cause: done.seq, initiator: run.initiator, authority: lease, recovery: { run: run.run, reason: CUT.restart } });
      commit(inst.id, AGENT, `Run ${run.run}: ${CUT.restart}`, instWait).catch(e => inst.append('server', 'commit', { run: run.run, error: e.message }));
    }
    if (hadPendingAudit) {
      const auditLabel = run ? `Run ${run.run}: browser audit` : 'Browser audit';
      const watchAudit = (commitIfCleared: boolean) => {
        if (commitIfCleared && !inst.hole && inst.doc.status === 'open' && !hasPendingBrowserAudit(inst.id)) {
          void commit(inst.id, AGENT, auditLabel).catch(e => inst.append('server', 'commit', { ...(run && { run: run.run }), error: e.message }));
          return;
        }
        const auditWait = waitForPendingBrowserAudits(inst.id);
        if (!auditWait) return;
        void auditWait.then(published => {
          if (!published || inst.hole || inst.doc.status !== 'open') return;
          return commit(inst.id, AGENT, auditLabel).catch(e => inst.append('server', 'commit', { ...(run && { run: run.run }), error: e.message }));
        });
      };
      if (instWait) void instWait.then(() => watchAudit(run?.op !== 'run'));
      else watchAudit(run?.op !== 'run');
    }
    kick(inst);
  }
}

// Whether a login of `who`'s that expired holds an instance's runs: the instance is open and theirs, a run of theirs met it since
// the last assign, they haven't unticked or stopped using it since, no sign-in woke it since, and (when checking current state)
// the login in logins(who) is still expired or missing its ticked offers.
export function held(inst: Instance, login: string, who: string, ticked = true, t?: Tree, settings?: SeriesSettings, us?: Record<string, User>, checkCurrentLogin = true, currentLogin?: Login | null): boolean {
  if (inst.doc.status !== 'open') return false;
  const r = ownerOf(inst, t, settings);
  if (r.by !== who) return false;
  if (ticked && !['entra', 'openrouter'].includes(login) && !r.logins.some(t => t === login || t.startsWith(`${login}:`))) return false;
  const hit = inst.log.findLast(e => e.op === 'expired' && !e.left && e.login === login && e.runner === who);
  const run = hit?.run && inst.log.find(e => e.op === 'run' && e.run === hit.run), lease = (hit?.authority ?? (run && run.authority)) as Authority | undefined;
  if (!hit || !lease || !sameAuthority(inst, lease, t, settings, us) || inst.log.some(e => e.seq > hit.seq && ((e.op === 'wake' && e.login === login) || standing(inst, e, inst.log.length, t, settings, us)?.starts))) return false;
  let loadedLogin: Login | undefined;
  const resolveLogin = () => {
    if (currentLogin !== undefined) return currentLogin ?? undefined;
    if (loadedLogin === undefined) loadedLogin = logins(who).find(x => x.id === login);
    return loadedLogin;
  };
  if (ticked && login === 'openrouter' && !resolveLogin()?.enabled) return false;
  if (checkCurrentLogin && login !== 'entra') {
    const l = resolveLogin();
    if (login === 'openrouter') {
      if (!l?.enabled || !l.expired) return false;
    } else if (l && !l.expired && !r.logins.some(t => (t === login || t.startsWith(`${login}:`)) && !l.offers.some(o => o.id === t))) {
      return false;
    }
  }
  return true;
}

// An open instance whose run met its runner's expired login carries on when they sign in to it again, or stop using an expired key.
changes.on('login', (email: string, id: string, name: string) => {
  for (const sid of Object.keys(treeView().series)) for (const inst of instances(sid).filter(i => i.doc.status === 'open' && ownerOf(i).by === email)) {
    if (!held(inst, id, email, id !== 'openrouter', undefined, undefined, undefined, false)) continue;
    const hit = inst.log.findLast(e => e.op === 'expired' && !e.left && e.login === id && e.runner === email)!, run = inst.log.find(e => e.op === 'run' && e.run === hit.run);
    const lease = (hit.authority ?? run?.authority) as Authority;
    const autonomous = !!lease.autonomous && !!ownerOf(inst).consent?.autonomous;
    inst.append('server', 'wake', { ...(!autonomous && { quiet: true }), reason: id === 'openrouter' && !logins(email).find(l => l.id === 'openrouter')?.enabled ? `${email} stopped using their OpenRouter key` : `${email} signed in to ${name} again`, from: email, login: id, authority: hit.authority ?? run!.authority, initiator: hit.initiator ?? run!.initiator, recovery: { run: run?.run, login: id } });
    if (autonomous) kick(inst);
  }
});

// What a timer fires logs what fails rather than ending the server.
function tick() {
  try {
    fire();
  } catch (e) {
    console.error('firing wakes failed', e);
  }
}

export function startWaking(after?: ReapWait) {
  recover(after);
  tick();
  setInterval(tick, Number(process.env.RF_WAKE_TICK_MS ?? 60_000)).unref();
}

// A folder as a run sees it from its instance's, by the names it started with: an instance, such as . for its own, ../<label> or
// ../../<series>/<label>, or a series, such as .., ../../<series> or ../../../<workspace>/<series>; answered by id.
export function resolveFor(a: { view: View }, folder: string): string {
  const path = posix.normalize(posix.join(a.view.instance, folder)), id = a.view.series[path] ?? a.view.names[path];
  if (id) return id;
  if (a.view.series[posix.dirname(path)]) throw new HttpError(404, `no instance ${posix.basename(path)} in ${posix.basename(posix.dirname(path))}`);
  throw new HttpError(404, `no series you can read at ${folder}`);
}
