import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asPerson, can, graphScopes, type Me } from './auth.ts';
import { logins, loginGeneration, loginSiteId, repeatCredential, type Login } from './logins.ts';
import { loadExecPolicyConfig, resolveExecPolicyMode } from './execpolicy.ts';
import { guardMode } from './guard-policy.ts';
import { parseJsonSafe, scrubFreeTextSecretsDetailed } from './redact.ts';
import { hasCredentialEvidence } from './evidence-redaction.ts';
import { seriesSettings, type Authority } from './series.ts';
import { HttpError, repeatNames, seriesDir, type Instance } from './store.ts';
import { canWork, changes, deepFreeze, fileView, readView, replaceFile, touchView, treeView } from './system.ts';
import { logIndex } from './messages.ts';
import { draftAttempt, draftMatches, draftTerms, mailOffer, type DraftLimit, type RepeatOperation } from './repeat-draft.ts';
export type { RepeatOperation } from './repeat-draft.ts';
import { getCatalogSite } from './websites.ts';

// Business authority, never a login or a grant. One owner-authored instruction and its limits, not an
// interpretation of a conversation. All terms apply together; an edit replaces the entire instruction.
type Destination = { kind: 'site' | 'connection'; name: string };
type Terms = Destination & { instruction: string; action: string; target: string; conditions: string; expires: string; draft?: DraftLimit };
export type RepeatRule = Readonly<Terms & { id: string; at: string }>;
type RecordOfRule = { original: RepeatRule; rule: RepeatRule; binding: string };
type Scope = { series: string; workspace: string; owner: string; epoch: number };
type State = Scope & {
  version: 1; previous: string; nonce: string; op: 'add' | 'edit' | 'stop'; id: string; at: string; records: RecordOfRule[];
};
type Head = { revision: string; state: State };
const MAX_RULES = 4;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exact = (o: unknown, keys: string[]) => !!o && typeof o === 'object' && !Array.isArray(o)
  && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const instant = (s: string) => typeof s === 'string' && s.length === 24 && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const destination = (d: Destination) => (d.kind === 'site' || d.kind === 'connection') && typeof d.name === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(d.name);
const terms = ['instruction', 'action', 'target', 'conditions'] as const;
function validate(rule: Terms, from: number) {
  if (!destination(rule)) throw new HttpError(400, 'choose a website or API connection');
  if (Object.hasOwn(rule, 'draft')) {
    const limits = draftTerms(rule.draft!);
    if (rule.kind !== 'connection' || Object.entries(limits).some(([k, v]) => rule[k as keyof Terms] !== v))
      throw new HttpError(400, 'the draft limits do not match the instruction');
  }
  if (!instant(rule.expires) || Date.parse(rule.expires) <= from) throw new HttpError(400, 'choose a future expiry in UTC (ISO with milliseconds)');
  if (!terms.every(k => typeof rule[k] === 'string' && rule[k].trim() && rule[k].isWellFormed() && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(rule[k])))
    throw new HttpError(400, 'give the instruction, action, target and conditions in plain text');
  if (terms.reduce((n, k) => n + rule[k].length, 0) > 2000) throw new HttpError(400, 'use at most 2,000 characters across the instruction and limits');
}

const unsafeTerms = (r: Terms) => (['name', ...terms] as const).some(k => {
  const scrubbed = scrubFreeTextSecretsDetailed(r[k]);
  return scrubbed.redactedUnquotedSpan || scrubbed.text !== r[k] || hasCredentialEvidence(r[k]);
});
const unsafeRules = new WeakSet<RepeatRule>();

// Only the head grants authority. Archive its predecessor before publishing the next head by durable
// rename. A crash can leave an extra copy, never a partly applied Stop. Neither file is mounted in runs.
const pathOf = (sid: string) => join(seriesDir(sid), repeatNames.head);
function readHead(sid: string): Head | undefined {
  const path = pathOf(sid);
  return fileView(path, () => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    try {
      if (!stat.isFile() || stat.size > 256 * 1024) throw Error();
      const head: Head = JSON.parse(readFileSync(path, 'utf8')), s = head.state;
      if (s.version !== 1 || s.series !== sid || head.revision !== digest(s) || !Array.isArray(s.records) || s.records.length > MAX_RULES) throw Error();
      for (const { rule, original, binding } of s.records) {
        if (!instant(rule.at) || !instant(original.at) || !rule.id || rule.id !== original.id || !binding) throw Error();
        validate(rule, Date.parse(rule.at));
        validate(original, Date.parse(original.at));
        // Older writers could save credentials. Preserve history, but never use those terms.
        if (unsafeTerms(rule)) unsafeRules.add(rule);
      }
      return head;
    } catch { throw new HttpError(409, 'cannot verify the repeat approvals for this series'); }
  }, 'series/*/repeats.json');
}
function save(state: State, old?: Head) {
  const path = pathOf(state.series);
  if (old) {
    const dir = join(seriesDir(state.series), repeatNames.history);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    replaceFile(join(dir, `${old.revision}.json`), JSON.stringify(old), true);
  }
  try { replaceFile(path, JSON.stringify({ revision: digest(state), state }), true); }
  finally { touchView(path); }
}

// Bind a handle to the signed-in account and catalog entry, and a connector to its actual configuration
// and selected offers. Reusing a name or adding another mailbox must not broaden an old instruction.
// Policy and permission are separate. The pair keeps requiring proof even
// after a grant is revoked; both granting and using a repeat still require can().
export function graphRepeatTrial(series: string, owner: string) {
  return !!series && (process.env.RF_REPEAT_DRAFT_TRIAL ?? '').split(',').some(pair => pair.trim() === `${series}:${owner}`);
}

// Stop leaves an empty head. A new worker can still be warned that an older
// instruction may have been superseded, without exposing any retired terms.
export function hasRepeatHistory(series: string, lease: Authority) {
  if (!series || lease.version !== 1) return false;
  const state = readHead(series)?.state;
  return !!state && state.owner === lease.owner && state.epoch === lease.epoch && state.workspace === lease.workspace;
}

// Neither Stop nor revoking the grant may relax proof for a protected request.
export function needsRepeatReview(series: string, owner: string, lease?: Authority) {
  if (!series || lease?.version !== 1 || lease.owner !== owner) return false;
  return !!lease.repeatCredentials || hasRepeatHistory(series, lease);
}
function graphWriteScope(login: Login, scope: string) {
  return graphScopes.includes(scope) && !!login.scopes?.some(s => s.toLowerCase() === scope.toLowerCase());
}
function destinations({ owner, workspace, series }: Scope, ticks: readonly string[], lease?: Authority) {
  const mine = new Map(logins(owner).map(l => [l.id, l])), selected = new Set(ticks), captured = lease && new Set(lease.logins);
  const conns = readView<Record<string, { type: string }>>('connections.json', {});
  function stamp(login: Login) {
    if (!loginGeneration(login) || login.expired) return;
    const stamp = repeatCredential(login);
    if (!lease || lease.repeatCredentials?.[login.id] === stamp) return stamp;
  }
  function draftOffers(name: string) {
    const l = mine.get('m365');
    return l?.account === owner && conns[name]?.type === 'graph' && graphRepeatTrial(series, owner) && graphWriteScope(l, 'Mail.ReadWrite')
      ? l.offers.map(o => o.id).filter(id => mailOffer(id) && selected.has(id) && (!captured || captured.has(id))
        && (id === 'm365:mail:' + owner || graphWriteScope(l, 'Mail.ReadWrite.Shared'))) : [];
  }
  function binding(d: Destination & { draft?: DraftLimit }) {
    const { kind, name } = d;
    if (kind === 'site') {
      const login = mine.get(`web:${name}`);
      if (!login || login.kind !== 'website' || !selected.has(login.id) || (captured && !captured.has(login.id)) || login.expired) return;
      const catalog = loginSiteId(login), site = getCatalogSite(catalog);
      const token = stamp(login);
      if (!token || site?.status !== 'active') return;
      try { if (guardMode(owner, catalog) === 'enforce') return digest([kind, name, token, catalog, site]); }
      catch { /* bad deployment settings cannot authorize or prevent Stop */ }
      return;
    }
    if (loadExecPolicyConfig().configError || resolveExecPolicyMode({ seriesId: series, workspaceId: workspace }) !== 'enforce') return;
    const c = conns[name];
    if (!c || !['graph', 'databricks', 'service'].includes(c.type)) return;
    const login = mine.get(c.type === 'graph' ? 'm365' : name);
    if (!login || login.kind !== (c.type === 'graph' ? 'm365' : c.type) || login.expired) return;
    if (d.draft && !draftOffers(name).includes(d.draft.offer)) return;
    const offers = login.offers.filter(o => selected.has(o.id)).map(o => o.id).sort();
    const token = stamp(login);
    if (!token || !offers.length || (captured && !offers.every(id => captured.has(id)))) return;
    if (c.type === 'graph' && (login.account !== owner || !offers.some(o => {
      if (o.startsWith('m365:mail:')) return ['Mail.ReadWrite', 'Mail.Send'].some(scope =>
        graphWriteScope(login, scope) && (o === 'm365:mail:' + owner || graphWriteScope(login, scope + '.Shared')));
      return graphWriteScope(login, o.startsWith('m365:site:') ? 'Sites.ReadWrite.All' : 'Files.ReadWrite.All');
    }))) return;
    return digest([kind, name, token, c, offers]);
  }
  // Only the owner form builds the picker. The dispatch path checks at most four named destinations.
  const choices = () => [
    ...Array.from(selected).filter(t => t.startsWith('web:')).map(t => ({ kind: 'site' as const, name: t.slice(4) })),
    ...Object.keys(conns).map(name => ({ kind: 'connection' as const, name })),
  ].filter(destination).flatMap(d => { const stamp = binding(d); return stamp ? [{ ...d, stamp }] : []; });
  return { binding, choices, draftOffers };
}

function records(s: Scope, head?: Head) {
  const old = head?.state;
  return old && old.epoch === s.epoch && old.owner === s.owner && old.workspace === s.workspace ? old.records : [];
}
const same = (a: Destination, b: Destination) => a.kind === b.kind && a.name === b.name;
const current = (r: RepeatRule, now: number) => Date.parse(r.at) <= now && now < Date.parse(r.expires);
const empty = deepFreeze({ revision: '', rules: [] as readonly RepeatRule[] });
type Eligible = { readonly revision: string; readonly rules: readonly RepeatRule[]; readonly incomplete?: true };
function applicable(inst: Instance, owner: string, epoch: number | undefined, now: number, lease: Authority, dest?: Destination, operation?: RepeatOperation): Eligible {
  if (!inst.seriesId || inst.id === 'try' || inst.hole || inst.closing || inst.doc.status !== 'open' || !Number.isSafeInteger(epoch)) return empty;
  const series = inst.seriesId, t = treeView(), s = t.series[series], p = owner && asPerson(owner);
  if (!s || s.archived || !p || !can(p, 'repeat-approval')) return empty;
  const workspace = s.workspace, w = t.workspaces[workspace], settings = seriesSettings(seriesDir(series)), consent = settings.consent;
  if (!w || w.archived || !canWork(p, w) || settings.owner !== owner || settings.epoch !== epoch || consent?.by !== owner
    || consent.workspace !== workspace || lease.version !== 1 || lease.workspace !== workspace || !lease.logins.every(o => consent.logins.includes(o))) return empty;
  const head = readHead(series), rows = records({ series, owner, workspace, epoch }, head);
  if (!head || !rows.length) return empty;
  const { binding } = destinations({ series, workspace, owner, epoch }, consent.logins, lease);
  let incomplete = false;
  const days: string[] = [], rules: RepeatRule[] = [];
  for (const { rule, binding: stamp } of rows) {
    if (dest && !same(rule, dest) || !current(rule, now) || binding(rule) !== stamp) continue;
    // Do not silently drop a potentially limiting instruction and approve from the remainder.
    if (unsafeRules.has(rule)) { incomplete = true; continue; }
    if (rule.draft) {
      if (dest && (!operation || !draftMatches(rule.draft, owner, operation))) continue;
      const attempt = draftAttempt(series, rule.draft, now);
      if (!attempt || attempt.used) continue;
      days.push(attempt.day);
    }
    rules.push(rule);
  }
  // Bind even a syntactically valid replacement report to its own review. Neither this snapshot
  // nor the request itself is part of the returned rules or audit.
  const reviewed = days.length && operation ? [operation.target, operation.body?.toString()] : undefined;
  return deepFreeze({ revision: digest([head.revision, dest, rules.map(r => r.id), days, reviewed]), rules, ...(incomplete && { incomplete: true as const }) });
}

// Compare revision again with a fresh time after any wait. A match is evidence, not a verdict:
// the judge still checks the particular effect against every term; the caller checks lease and grants.
export function eligibleRepeats(inst: Instance, opts: { owner: string; epoch?: number; site?: string; connection?: string; lease?: Authority; operation?: RepeatOperation }, now = Date.now()): Eligible {
  if ((opts.site === undefined) === (opts.connection === undefined)) return empty;
  const d: Destination = opts.site !== undefined ? { kind: 'site', name: opts.site } : { kind: 'connection', name: opts.connection! };
  if (opts.lease?.version !== 1 || opts.lease.owner !== opts.owner || opts.lease.epoch !== opts.epoch) return empty;
  return destination(d) ? applicable(inst, opts.owner, opts.epoch, now, opts.lease, d, opts.operation) : empty;
}
export const workerRepeats = (inst: Instance, lease: Authority) => applicable(inst, lease.owner, lease.epoch, Date.now(), lease).rules;

// The caller verifies the verdict and all other authority. Nothing may await between this and dispatch.
export function claimApiRepeat(inst: Instance, run: number, connection: string, operation: RepeatOperation,
  approval: number | string | undefined, reviewedRevision: string | undefined): boolean {
  if (typeof approval !== 'string' || !reviewedRevision) return false;
  const start = logIndex(inst.log).runs.get(run)?.[0], lease = start?.authority as Authority | undefined;
  if (!lease || start?.runner !== lease.owner) return false;
  const now = Date.now(), fresh = eligibleRepeats(inst, { owner: lease.owner, epoch: lease.epoch, lease, connection, operation }, now);
  const rule = fresh.rules.find(r => r.id === approval);
  if (fresh.incomplete || !rule || fresh.revision !== reviewedRevision) return false;
  if (!rule.draft) return true;
  const attempt = draftAttempt(inst.seriesId, rule.draft, now);
  if (!attempt || attempt.used || !attempt.claim(rule.id)) return false;
  // The durable marker can straddle local midnight. Do not spend the next day's
  // permission against a case reviewed for yesterday (or dispatch on a weekend).
  const end = Date.now();
  return current(rule, end) && draftAttempt(inst.seriesId, rule.draft, end)?.day === attempt.day;
}

type Change = { op: 'add' | 'edit' | 'stop'; revision: string; id?: string; rule?: Terms | Destination & { instruction: string; draft: DraftLimit } };
function submitted(input: Change['rule']): Terms {
  if (input && exact(input, ['kind', 'name', 'instruction', 'draft'])) return { ...input, ...draftTerms(input.draft!) };
  if (!input || !exact(input, ['kind', 'name', ...terms, 'expires'])) throw new HttpError(400, 'give the destination, instruction, limits and expiry');
  return input as Terms;
}
export function parseRepeatChange(bytes: Buffer): Change {
  if (bytes.length > 32768) throw new HttpError(413, 'a repeat approval request holds at most 32 KB');
  const parsed = isUtf8(bytes) && parseJsonSafe(bytes.toString());
  if (!parsed || !parsed.ok || parsed.dupKeys) throw new HttpError(400, 'give one JSON object with each field only once');
  return parsed.value as Change; // shape and field values checked against the current scope below
}

// Caller is a freshly authenticated person (including the request's group restrictions), never a run.
// The owner must have seen this series, epoch, destination selection and previous revision. No awaits.
export function repeatSettings(series: string, me: Me, change?: Change) {
  const t = treeView(), s = t.series[series], w = s && t.workspaces[s.workspace];
  if (!w || !canWork(me, w) || !can(me, 'repeat-approval')) throw new HttpError(403, 'repeat approvals require the explicit repeat-approval capability and workspace access');
  const settings = seriesSettings(seriesDir(series)), { epoch, consent } = settings, owner = me.email, workspace = s.workspace;
  if (settings.owner !== owner) throw new HttpError(403, 'only the series owner manages repeat approvals');
  if (w.archived || s.archived) throw new HttpError(409, 'this series is archived');
  const scope = { series, workspace, owner, epoch }, head = readHead(series), rows = records(scope, head);
  const ticks = consent?.by === owner && consent.workspace === workspace ? consent.logins : [];
  const { choices: available, draftOffers } = destinations(scope, ticks), choices = available(), now = Date.now();
  const mailboxes = choices.filter(d => d.kind === 'connection').flatMap(({ name }) => draftOffers(name).map(offer => ({ name, offer })));
  const choice = (d: Terms) => choices.find(c => same(c, d) && (!d.draft || mailboxes.some(m => m.name === d.name && m.offer === d.draft!.offer)));
  const view = (snapshot?: Head) => ({
    ...scope, mailboxes, revision: digest([scope, snapshot?.revision, choices, mailboxes]), choices: choices.map(({ kind, name }) => ({ kind, name })),
    rules: records(scope, snapshot).map(({ rule, original, binding }) => {
      const status = !current(rule, now) ? 'expired' : !unsafeRules.has(rule) && choice(rule)?.stamp === binding ? 'active' : 'unavailable';
      const attempt = status === 'active' && rule.draft ? draftAttempt(series, rule.draft, now) : undefined;
      return { rule, original, status, ...(attempt?.used && { attemptUsedOn: attempt.day }) };
    }),
  });
  const seen = view(head);
  if (change === undefined) return seen;
  const op = change?.op;
  if (!['add', 'edit', 'stop'].includes(op) || !exact(change, ['op', 'revision', ...op === 'add' ? [] : ['id'], ...op === 'stop' ? [] : ['rule']]))
    throw new HttpError(400, 'add, edit or stop a repeat approval');
  if (change.revision !== seen.revision) throw new HttpError(409, 'repeat approvals or credentials changed; reopen and review them');
  const before = op === 'add' ? undefined : rows.find(r => r.rule.id === change.id);
  if (op !== 'add' && (!before || op === 'edit' && !current(before.rule, now))) throw new HttpError(409, 'this repeat approval has ended');
  const id = before?.rule.id ?? randomUUID(), at = new Date(now).toISOString();
  const next = rows.filter(r => r !== before && Date.parse(r.rule.expires) > now);
  if (op !== 'stop') {
    const input = submitted(change.rule);
    if (before && !!input.draft !== !!before.rule.draft) throw new HttpError(400, 'stop this approval before changing its type');
    validate(input, now);
    // Don't send credentials to runs or the judge. Redacting in place could remove a qualification.
    if (unsafeTerms(input)) throw new HttpError(400, 'remove possible credentials from the destination, instruction and limits');
    const binding = choice(input)?.stamp;
    if (!binding) throw new HttpError(400, 'choose a current website or API connection selected for this series');
    if (next.length >= MAX_RULES) throw new HttpError(409, `stop a rule first; at most ${MAX_RULES} repeat approvals per series`);
    if (before?.binding === binding && same(before.rule, input) && before.rule.expires === input.expires
      && terms.every(k => before.rule[k] === input[k])) return seen;
    const rule = { ...input, id, at };
    next.push({ rule, original: before?.original ?? rule, binding });
  }
  save({ ...scope, version: 1, op, id, at, nonce: randomUUID(), previous: head?.revision ?? '', records: next }, head);
  changes.emit('repeats', series);
  return view(readHead(series));
}
