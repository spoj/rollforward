import { creationWeights, currentPolicy, initializePolicy, models, probabilities, publishPolicy, seriesRoute } from './routing.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isUtf8 } from 'node:buffer';
import { closeSync, constants, cpSync, createReadStream, createWriteStream, existsSync, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, read, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, type Dir, type Dirent, type ReadStream } from 'node:fs';
import { access, opendir, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentsFile, closedBefore, createInstance, ensureSeriesContent, findInstance, keep, logHeadSeq, renameInstance, HttpError, instance, instances, instancesBySeries, labels, newId, openFile, openStore, folderName, seriesDir, seriesIndexStats, verifyIndexes, type Entry, type Instance } from './store.ts';
import { AGENT, commit, committed, drainGit, refused } from './git.ts';
import { lockDataRoot } from './data-root-lock.ts';
import { serveSandboxes, userland } from './sandbox.ts';
import { agentRoot, id as agentId } from './agent.ts';
import { checkTheme, stylesheet, themeLogo } from './theme.ts';
import { checkAuthorityFormat } from './authority-format.ts';
import { asPerson, usersView, authenticate, bindPublicOriginPort, CAPS, can, capabilities, capabilityListing, checkConfig, cli, closeOnLogout, connect, isEnvAdmin, myTokens, newToken, publicOrigin, recheckRequest, redirectPath, removeUser, revokeToken, ROLES, session, signOutEverywhere, ungranted, upsertUser, users, type Me, type Role, type User } from './auth.ts';
import { act, bypassing, canManage, canSee, canWork, changes, dismissOutcomes, dropTornLine, everyone, initSystem, isPeople, readJson, readView, replaceFile, rfDir, saveTree, see, seeMany, seen, tree, treeView, fileView, memo, parseCount, verifyViews, viewStats, withoutCaches, writeJson, type Tree, type Workspace } from './system.ts';
import { checkTicks, connectService, grantMatchesLogin, logins, runnerAt, ownerOf, sameAuthority, saveLogin, signOut, unoffer } from './logins.ts';
import { agentCall } from './agent-api.ts';
import { parseRepeatChange, repeatSettings } from './repeat.ts';
import { scanJsonDuplicateKeys } from './redact.ts';
import { hasCredentialEvidence } from './evidence-redaction.ts';
import { checkLogins } from './entra.ts';
import { addInternalHost, answered as callsAnswered, byLogin, call, configureExecPolicy, connections, types as connectionTypes, disallowedView, drainVerdicts, except, intercepts, keyStatus, openrouterCreditError, patchDisallowed, refreshKeys, letIn, loginOf, removeConnection, setConnection, setDisallowed, setLetIn, upstreams } from './connections.ts';
import { getExecPolicyScopes, reloadExecPolicyConfig } from './execpolicy.ts';
import { syncCosts } from './costs.ts';
import { addCatalogHost, addCatalogSite, Browsers, cancelUnpermittedKeepAlives, catalogView, declineWebsiteRequest, drainBrowserJudgments, endAllSignIns, endSignIn, endSignIns, endUnpermittedSignIns, endorseWebsiteRequest, finishProbe, hasPendingBrowserAudit, hasPendingBrowserRecovery, hostPacksView, isProbe, isSignIn, keepAlive, listBrowserAudits, migrateBrowserManifests, passUpgrade, proposeWebsiteRequest, readBrowserAudit, readBrowserAuditShot, registerLocalRecoveryRetry, removeCatalogHost, removeHostPack, resumePendingBrowserJudgments, revokeInternalHosts, setCatalogSite, setHostPack, sitesForPerson, startBrowserReap, startProbe, startSignIn, viewActivity, viewPage, visibleWebsiteRequests, WebsiteRequestConflictError, withdrawWebsiteRequest, type WebsiteOriginCheckOpts } from './browsers.ts';
import { addVpn, cancelVpnSignIn, disconnectVpn, dropUnpermittedVpns, endAllVpnSignIns, isVpnSignIn, reapVpns, removeVpn, saveVpnSignIn, startVpnSignIn, vpns } from './vpns.ts';
import { ask, decide, forgetGrants, forgetWorkspace, grandfatherService, grantsView, lapse, pruneGrants, revoke, visible } from './grants.ts';
import { offer } from './connections/graph.ts';
import { addWarehouse } from './connections/databricks.ts';
import { forget, indexes, prune, startIndexing, track } from './indexes.ts';
import { find, killTree, sample, startOf, type Monitor, type Sandbox } from './monitor.ts';
import { saveSeriesSettings, seriesSettings, type SeriesSettings } from './series.ts';
import { openSkills, pushed, pushSkill, skills, versionFiles, versionsOf } from './skills.ts';
import { answered as askAnswered, askWaitsOn, commentAt, currentMessage, decidable, dismissible, isPerson, logIndex, namedTo, notices, post, waitsOn, type ScopedNote } from './messages.ts';
import { appendMessage, noteEntries, notesDir } from './message-store.ts';
import { active, activeInSeries, archived, busy, byToken, cancelPendingOom, cancelWake, cancelWakes, canRollAtClose, drain, drained, dropRequest, held, interruptRun, isMounting, isRecurring, isRetiring, kick, named, nextOccurrence, noted, onInstanceClosed, parseDays, parseMonthly, parseTimes, queued, recordOutcome, remove, resumeSchedule, retireSeries, resolveFor, seriesWakeChecks, setWake, standing, standingOf, startWaking, startWith, stepWeeklyLabel, stop, updateWake, updating, validateTz, waitForMount, wakes, wakesView, wakesByTarget, seriesConversation, wakeWith, weekly, wakeCheckStatus, wakeCheckView, reads, CUT, LEGACY_CUT, type Active, type Request, type Wake } from './waker.ts';

const root = resolve(process.argv[2]);
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = join(app, 'web', 'index.html');
checkTheme();
// The release this checkout is at, as git describes it; an image built without .git has none.
const version = existsSync(join(app, '.git')) ? execFileSync('git', ['describe', '--tags', '--always'], { cwd: app, encoding: 'utf8' }).trim() : null;
const exec = promisify(execFile);
const rawPort = process.argv[3];
const port = rawPort === undefined ? 8780 : /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be an integer 0..65535, not ${JSON.stringify(rawPort)}`);
const verifyOnly = process.argv[4] === '--verify-only';
if (process.argv[4] !== undefined && (!verifyOnly || process.argv.length !== 5)) throw new Error('usage: node src/server.ts DATA_ROOT PORT [--verify-only]');
const host = verifyOnly ? '127.0.0.1' : process.env.RF_HOST ?? '127.0.0.1';
const tmpDir = join(root, '.tmp'), previews = join(root, '.previews');
if (!existsSync(join(agentRoot, 'usr'))) throw new Error(`no agent image at ${agentRoot}: node scripts/agent.ts unpacks agent-${agentId}, which this checkout runs`);
if (!verifyOnly) mkdirSync(root, { recursive: true, mode: 0o700 });
lockDataRoot(root);
checkAuthorityFormat(root, verifyOnly);
initSystem(root, verifyOnly);
const initExecCfg = reloadExecPolicyConfig({ strict: true });
configureExecPolicy(initExecCfg);
openStore(root, verifyOnly ? undefined : () => {
  // Back up .rf/ after canonical validation but before repairs, keeping the newest five without disposable caches or master keys.
  const rfDir = join(root, '.rf'), backups = join(root, '.rf-backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  cpSync(rfDir, join(backups, new Date().toISOString().replace(/[:.]/g, '-')), {
    recursive: true,
    filter: p => {
      const parts = relative(rfDir, p).split(sep);
      return !['index', 'runs', 'session.key', 'seal.key', 'browser-spool', 'browser-manifests', 'execpolicy-cache.json'].includes(parts[0])
        && !parts[0].startsWith('execpolicy-cache.json.')
        && !(parts[0] === 'people' && parts[2] === 'index')
        && !(parts[0] === 'ca' && parts[1] === 'ca.key');
    },
  });
  for (const old of readdirSync(backups).sort().slice(0, -5)) rmSync(join(backups, old), { recursive: true });
}, verifyOnly);
const periodCloseSeries = (() => {
  const configured = process.env.RF_PERIOD_CLOSE_SERIES?.trim();
  if (!configured) return new Set<string>();
  const ids = configured.split(',').map(id => id.trim()), series = treeView().series;
  if (ids.some(id => !/^[\w-]+$/.test(id) || !Object.hasOwn(series, id))) {
    console.error('Invalid RF_PERIOD_CLOSE_SERIES: period-close pilot disabled. Use exact, existing series IDs.');
    return new Set<string>();
  }
  return new Set(ids);
})();
const authorityKey = (epoch: number, workspace: string) => `${epoch}:${workspace}`;
const authorityBoundaries = new Map(Object.entries(tree().series).map(([sid, s]) => [sid, authorityKey(seriesSettings(seriesDir(sid)).epoch, s.workspace)]));
changes.on('change', (id: string, actor?: string) => {
  if (id !== 'tree') return;
  const t = treeView();
  for (const sid of [...authorityBoundaries.keys()]) {
    if (!t.series[sid]) {
      authorityBoundaries.delete(sid);
    }
  }
  for (const [sid, s] of Object.entries(t.series)) {
    const settings = seriesSettings(seriesDir(sid)), next = authorityKey(settings.epoch, s.workspace), previous = authorityBoundaries.get(sid);
    authorityBoundaries.set(sid, next);
    if (previous !== undefined && previous !== next) {
      for (const i of instances(sid)) if (i.doc.status === 'open')
        i.append(actor ?? 'server', 'authority', { owner: settings.owner, epoch: settings.epoch, workspace: s.workspace });
    }
  }
});
// A new data root starts with one connection, Microsoft 365's, graph.
if (!verifyOnly && !existsSync(join(root, '.rf', 'connections.json'))) writeJson('connections.json', { graph: { type: 'graph', updated_by: 'server', updated_at: new Date().toISOString() } });

// A file's sha256, kept by its inode, size and nanosecond change times once a second old, as each view of an instance compares its
// files again; streamed, as a run may leave a file of any size.
const MAX_SUMS_CACHE = 10_000;
const sums = new Map<string, [string, string]>();
async function sha256(inst: Instance, file: string): Promise<string | undefined> {
  const fd = openFile(inst.dir, file);
  if (fd === undefined) return undefined;
  const st = fstatSync(fd, { bigint: true }), key = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const cacheKey = `${inst.id}:${file}`;
  const fresh = st.ctimeNs > BigInt(Date.now() - 1000) * 1_000_000n, hit = sums.get(cacheKey);
  if (hit?.[0] === key) {
    closeSync(fd);
    sums.delete(cacheKey);
    sums.set(cacheKey, hit);
    return hit[1];
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream('', { fd })) hash.update(chunk);
  const sum = hash.digest('hex');
  if (!fresh) {
    if (sums.has(cacheKey)) sums.delete(cacheKey);
    sums.set(cacheKey, [key, sum]);
    while (sums.size > MAX_SUMS_CACHE) sums.delete(sums.keys().next().value!);
  }
  return sum;
}

// The series' latest closed instance before this one, by label, and whether each of this one's files is new since it, changed or
// the same, by content, as its item of the same id had it.
async function previous(inst: Instance, items = inst.doc.items, currentSums?: Record<string, string | undefined>) {
  const prev = closedBefore(inst).at(-1);
  if (!prev) return null;
  return { label: prev.label, changed: Object.fromEntries(await Promise.all(items.filter(i => i.file).map(async i => {
    const was = prev.doc.items.find(p => p.id === i.id)?.file;
    const now = was && (currentSums ? currentSums[i.id] : await sha256(inst, i.file!));
    return [i.id, !was ? 'new' : now && now === await sha256(prev, was) ? 'same' : 'changed'];
  }))) };
}

// A free name among a workspace's series: the name, else the name 2, 3 and on.
function freeName(t: Tree, ws: string, name: string): string {
  const taken = new Set(Object.values(t.series).filter(s => s.workspace === ws).map(s => s.name));
  const fit = (suffix: string) => {
    let s = '';
    for (const c of name) if (Buffer.byteLength(s + c + suffix) <= 200) s += c; else break;
    return s + suffix;
  };
  let n = fit('');
  for (let k = 2; taken.has(n); k++) n = fit(` ${k}`);
  return n;
}

checkConfig(port);
if (!verifyOnly) {
  initializePolicy();
  const retirementOps = new Set(['call', 'done', 'commit', 'browser', 'browsers', 'shot', 'egress', 'expired']);
  for (const [sid, s] of Object.entries(tree().series)) {
    const settings = seriesSettings(seriesDir(sid));
    for (const i of instances(sid)) if (i.doc.status === 'open') {
      const last = i.log.findLast(e => e.op === 'authority');
      if (!last || last.epoch !== settings.epoch || last.workspace === s.workspace) continue;
      const priorRuns = new Set(i.log.filter(e => e.seq < last.seq && e.op === 'run').map(e => e.run));
      const tail = i.log.filter(e => e.seq > last.seq);
      const safeTail = tail.every((e, idx) =>
        (e.op === 'move' && idx === tail.length - 1)
        || (retirementOps.has(e.op) && typeof e.run === 'number' && priorRuns.has(e.run))
      );
      if (last.owner === settings.owner && safeTail)
        i.append('server', 'authority', { owner: settings.owner, epoch: settings.epoch, workspace: s.workspace });
      else
        console.error(`skipped authority workspace heal for ${sid}/${i.id}: owner mismatch or later entries after seq ${last.seq}`);
    }
  }
  openSkills(root);
  for (const dir of [tmpDir, previews]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
  }
}

// A request's body, JSON or a screen, of 10 MB at most, refused as it comes past that.
async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) > 10 * 2 ** 20) throw new HttpError(413, 'a request body holds 10 MB at most');
    chunks.push(c);
  }
  recheckRequest(req);
  return Buffer.concat(chunks);
}

// An upload, an attachment or a note's file, as it streams to disk, refused as it comes past RF_MAX_UPLOAD_MB.
const maxUpload = Number(process.env.RF_MAX_UPLOAD_MB ?? 2048);
async function* capped(chunks: AsyncIterable<Buffer>) {
  let size = 0;
  for await (const c of chunks) {
    if ((size += c.length) > maxUpload * 2 ** 20) throw new HttpError(413, `an upload holds ${maxUpload} MB at most`);
    yield c;
  }
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json' });
  res.end(typeof data === 'string' ? data : JSON.stringify(data));
}

// Long-lived instances can have tens of MB of calls. Keep the whole log and its offsets, but compress the
// page's own fetch, not cross-site loads, runs, files or live streams. Never cache a person's snapshot.
let packing = 0;
async function sendDetail(req: IncomingMessage | undefined, res: ServerResponse, detail: unknown) {
  if (res.destroyed) return;
  const body = JSON.stringify(detail);
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'private, no-store');
  res.setHeader('vary', 'Accept-Encoding, Sec-Fetch-Site, Sec-Fetch-Dest');
  // Only the browser's explicit, unweighted gzip offer. Fall back to plain JSON rather than queue large bodies.
  const gzip = req?.headers['accept-encoding']?.toLowerCase().split(',').map(s => s.trim()).filter(s => /^gzip\b/.test(s));
  if (body.length < 64 * 1024 || packing >= 2 || req?.method !== 'GET' || req.headers['sec-fetch-site'] !== 'same-origin'
    || req.headers['sec-fetch-dest'] !== 'empty' || gzip?.length !== 1 || gzip[0] !== 'gzip') {
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-encoding': 'gzip' });
  packing++;
  try {
    await pipeline([body], createGzip({ level: 1 }), res);
  } finally {
    packing--;
  }
}

function sendLiveView(res: ServerResponse, html: string, guarded = false) {
  res.writeHead(200, {
    'content-type': 'text/html',
    'content-security-policy': "frame-ancestors 'self'",
    'x-frame-options': 'SAMEORIGIN',
    ...(guarded && { 'cache-control': 'no-store' }),
  }).end(html);
}

async function sendStream(stream: ReadStream, res: ServerResponse) {
  if (res.destroyed) {
    stream.destroy();
    if (!stream.closed) await new Promise<void>(resolve => stream.once('close', resolve));
    return;
  }
  try {
    await pipeline(stream, res);
  } catch (e) {
    stream.destroy();
    if (!['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_UNABLE_TO_PIPE', 'ECONNRESET', 'EPIPE'].includes((e as NodeJS.ErrnoException).code!)) throw e;
  } finally {
    if (!stream.closed) await new Promise<void>(resolve => stream.once('close', resolve));
  }
}

// A run, on its sandbox's socket, by its token: on /api a caller like any person, with the few rights api() gives a run; on /agent
// what only a run has, its series' skills and its runner's logins and browsers.
type Caller = Me & { run?: Active };
// A run by its token, until its stop is asked for: nothing it sends from then on counts, however long it takes to end.
const running = (token: string) => { const a = byToken.get(token); return a?.stopped ? undefined : a; };
async function agent(req: IncomingMessage, res: ServerResponse, url: URL) {
  const token = req.headers.authorization?.replace('Bearer ', '') ?? '', a = running(token);
  if (!a) {
    const check = wakeCheckView(token);
    if (!check) throw new HttpError(401, 'no run for this token');
    if (req.method === 'GET' && ((check.inst && url.pathname === `/api/instances/${check.inst.id}/screen`) || (!check.inst && url.pathname === '/api/check/screen')))
      return send(res, 200, check.inst ? check.inst.doc : { rev: 1, status: 'open', items: [], ...(check.label && { label: check.label }) });
    if (req.method === 'GET' && url.pathname === '/api/resolve') {
      const id = resolveFor(check, url.searchParams.get('path') ?? '');
      return send(res, 200, { id, kind: treeView().series[id] ? 'series' : 'instance' });
    }
    throw new HttpError(403, 'a wake check is read-only');
  }
  if (url.pathname.startsWith('/api/')) return api({ email: 'agent', name: 'Agent', role: 'user', groups: [], run: a }, req, res, url);
  // Browsers and deliveries: rf expired, rf delivered (see agent-api.ts).
  const r = await agentCall(a, url.pathname, req.method ?? 'GET', async () => {
    const bytes = await body(req);
    if (running(a.token) !== a) throw new HttpError(409, 'its run has ended');
    return bytes;
  });
  if (r) return send(res, r.status, r.data);
  throw new HttpError(404, 'not found');
}

function mustSee(me: Me, w: Workspace | undefined): Workspace {
  if (!w || !canSee(me, w)) throw new HttpError(404, 'no such workspace');
  return w;
}

function mustWork(me: Me, w: Workspace | undefined): Workspace {
  const seen = mustSee(me, w);
  if (!canWork(me, seen)) throw new HttpError(403, `you view ${seen.name}: only its owners and members change anything in it`);
  return seen;
}

function mustKeepNotes(sid: string, s = tree().series[sid]) {
  if (s.single && instances(sid).some(i => i.doc.status === 'deleted')) throw new HttpError(409, `${s.name} was deleted`);
}

function mustUnarchived(by: string, sid: string, effective: Me, isRun = false) {
  const now = tree(), s = now.series[sid], ws = now.workspaces[s.workspace], shut = [ws, s].find(x => x?.archived);
  const fresh = isRun && effective ? effective : asPerson(by);
  const who = fresh ? (effective && !isRun ? { ...fresh, groups: fresh.groups.filter(g => effective.groups.includes(g)) } : fresh) : null;
  if (!who) throw new HttpError(401, 'sign in');
  if (!isRun) mustWork(who, ws);
  if (shut) throw new HttpError(409, `${shut.name} is archived: nothing in it changes until it's restored`);
  return { ws, who, now };
}

// What going runs are no longer lent goes: their browsers, and their copies of indexes.
async function closeUnlent() {
  const t = tree(), retiring: Promise<void>[] = [];
  for (const [sid, s] of Object.entries(t.series)) {
    const settings = seriesSettings(seriesDir(sid)), p = settings.owner && asPerson(settings.owner);
    if (!settings.consent) retiring.push(retireSeries(sid));
    else if (!p || !canWork(p, t.workspaces[s.workspace])) {
      const { consent, ...rest } = settings;
      retiring.push(changeAuthority(sid, { ...rest, epoch: settings.epoch + 1, since: new Date().toISOString() }));
    }
  }
  for (const a of active.values()) prune(a.inst, a.n, a.token);
  await Promise.all([...retiring, ...[...active.values()].map(a => a.browsers?.closeUnlent()), cancelUnpermittedKeepAlives()]);
}
// Attach rejection handling in the same synchronous turn as closeUnlent() so concurrent remote cleanup can never trigger an unhandled rejection.
const settleClose = (p: Promise<unknown>): Promise<{ ok: true } | { ok: false; err: unknown }> =>
  p.then(() => ({ ok: true as const }), err => ({ ok: false as const, err }));

const runState = (inst: Instance, mine: Active | undefined, by: string) => {
  if (!mine) return null;
  const startedAt = inst.log.findLast(e => e.op === 'run' && e.run === mine.n)?.at;
  const watch = mine.browsers?.watchable(), guarded = mine.browsers?.guardedViews();
  return {
    n: mine.n,
    cost: +mine.cost.toFixed(6),
    ...(mine.estimated && { estimated: true }),
    ...(startedAt && { startedAt }),
    sent: mine.sent,
    browsers: [...(watch?.keys() ?? [])],
    browserIds: Object.fromEntries(watch ?? []),
    ...(guarded && Object.keys(guarded).length > 0 && { browserGuard: guarded }),
    yours: mine.browsers?.yours(by) ?? [],
  };
};

// A run's browser on a website, for whoever sees its instance to watch, its viewers too, or for who works there to take control of,
// as only its login's person may (browsers.ts): the run's browsers, and its session on the browser service.
function watched(me: Me, id: string, site: string, how = 'watch', sid?: string | null) {
  const t = treeView(), inst = instance(id), a = active.get(inst.id);
  (how === 'watch' ? mustSee : mustWork)(me, t.workspaces[t.series[inst.seriesId].workspace]);
  const b = a?.browsers?.view(site, sid);
  if (!b) throw new HttpError(404, `no matching browser of a run on ${site}`);
  return { browsers: a!.browsers!, inst, ...b };
}

// What waits in an open instance, which each listing and /api/status ask of every one: made again only once its log, its copy
// point, its series' settings, its owner's reading of it or its run's change.
const waited = new Map<string, { key: string; value: { who: string; e: Entry }[] }>();
function waits(inst: Instance, workspace: string, settings = seriesSettings(inst.series())): { who: string; e: Entry }[] {
  if (inst.doc.status !== 'open') return [];
  const by = settings.owner ?? '', a = active.get(inst.id), opened = seen(by).at[inst.id] ?? 0, runSeen = a ? a.seen : 0;
  const key = `${inst.askRev}:${inst.copied}:${settingsKey(settings)}:${workspace}:${opened}:${runSeen}`;
  return memo('waits', waited, inst.id, key, () => waitsOn(inst, by, opened, runSeen, { epoch: settings.epoch, workspace }));
}

function asked(r: Request): string | null {
  return seriesSettings(seriesDir(r.series)).owner ?? null;
}

const requestLabel = (r: Request) => r.target ? labels(r.series).find(l => l.id === r.target)?.label ?? r.label : r.label;

function hidden(t: Tree, us: Record<string, User>): string[] {
  return Object.entries(t.series).flatMap(([sid, s]) => {
    const by = seriesSettings(seriesDir(sid)).owner, p = by && asPerson(by, us[by]);
    return by && (!p || !canWork(p, t.workspaces[s.workspace])) ? [`${named(t, sid)}, owned by ${us[by]?.name ? `${us[by].name} <${by}>` : by}`] : [];
  });
}


function guard(before: string[], after: string[], force: unknown) {
  const lost = after.filter(x => !before.includes(x));
  if (lost.length && !force) throw new HttpError(409, `this would hide series from their owners or leave them only viewing, so their runs couldn't use their logins: ${lost.join('; ')}. Transfer their ownership to someone who stays first`);
}

// The cached sidebar projection also depends on series authority, including consent additions that keep the same epoch.
const kept = new WeakMap<Instance, { key: string; asks: { who: string; kind: string; seq: number; at: string; excerpt: string }[]; owner: string; outcomes: number; otherOutcomes: { seq: number; at: string }[] }>();
function askExcerpt(text: unknown): string {
  const line = String(text ?? '').split(/\r?\n/).find(l => l.trim())?.trim() ?? '';
  if (line.length <= 140) return line;
  let end = 140;
  const c = line.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return line.slice(0, end) + '\u2026';
}

function shouldSettleNoteOnDismiss(inst: Instance, askTarget: Entry, epoch: unknown): boolean {
  if (typeof askTarget.noteFor !== 'string' || typeof epoch !== 'number' || askTarget.noteEpoch !== epoch) return false;
  if (/^n[1-9]\d*$/.test(askTarget.noteFor)) {
    const n = Number(askTarget.noteFor.slice(1));
    return Number.isSafeInteger(n) && noteEntries(inst.series())[n - 1]?.op === 'note';
  }
  if (/^c[1-9]\d*$/.test(askTarget.noteFor)) {
    return seriesConversation(inst.seriesId, undefined, epoch).notes.some(
      n => n.id === askTarget.noteFor && n.anchor?.inst === inst.id && !n.settled && n.proposal?.inst === inst.id && n.proposal.seq === askTarget.seq,
    );
  }
  return false;
}
function owner(inst: Instance, t?: Tree, settings?: SeriesSettings, us = usersView()) {
  const s = settings ?? seriesSettings(inst.series()), r = ownerOf(inst, t, s), offers = logins(r.by).flatMap(l => l.offers);
  return { ...r, name: us[r.by]?.name ?? r.by, since: s.since, ticked: r.logins.map(id => offers.find(o => o.id === id)?.name ?? id) };
}

// Whom the page names: whoever has signed in, by their Entra name, as colleagues see each other in the directory; and the Entra
// groups in the workspaces `me` sees, by the labels their owners write, which may say more about a team than its members would.
function names(me: Me) {
  const t = treeView(), seen = Object.values(t.workspaces).filter(w => canSee(me, w));
  return {
    ...Object.fromEntries(Object.entries(t.groups ?? {}).filter(([g]) => seen.some(w => everyone(w).includes(g)))),
    ...Object.fromEntries(Object.entries(usersView()).filter(([, u]) => u.name).map(([email, u]) => [email, u.name])),
  };
}

// What makes an instance new to a person, when someone else or the agent did it: a run's end, a comment, an approval, a rejection, a
// withdrawal, an upload, an assign, a close, a deletion, or a move to another workspace that someone else accepted.
const NEWS = ['done', 'comment', 'signoff', 'reject', 'withdraw', 'upload', 'takeover', 'assign', 'authority', 'close', 'abandon', 'delete', 'move'];

// What an instance's runs cost, since its latest duplication, a deleted one's as its deletion kept it.
const costOf = (i: Instance) => +i.log.slice(i.log.findLastIndex(e => e.op === 'duplicate') + 1).reduce((t, e) => t + (['done', 'delete'].includes(e.op) ? e.cost as number : 0), 0).toFixed(6);
const estimatedOf = (i: Instance) => i.log.slice(i.log.findLastIndex(e => e.op === 'duplicate') + 1).some(e => ['done', 'delete'].includes(e.op) && e.estimated === true);

// The page lists every instance after each step of a run, so this reads the owner from the series' settings, which a listing reads
// once for all of a series' instances, not ownerOf's whole tree.json.
// A series' settings as its instances' summaries key on them: once per settings object, which seriesSettings() keeps until its file
// changes, not once per instance per request.
const settingsKeys = new WeakMap<object, string>();
const settingsKey = (s: Readonly<SeriesSettings>) => { let k = settingsKeys.get(s); if (k === undefined) settingsKeys.set(s, k = JSON.stringify(s)); return k; };
function summary(i: Instance, me: Me, workspace: string, w8 = wakesView(), settings = seriesSettings(i.series()), wakesFor = wakesByTarget(w8)) {
  const email = me.email, by = settings.owner ?? '', freshPass = bypassing();
  const a = active.get(i.id), runSeen = a ? a.seen : 0;
  const key = `${i.doc.status}:${i.askRev}:${i.outcomeRev}:${i.copied}:${settingsKey(settings)}:${workspace}:${seen(by).at[i.id]}:${runSeen}`;
  const s = seen(email), last = i.log.at(-1), seenSeq = s.at[i.id] ?? 0;
  let unread = false;
  if (last && last.at > s.since && (last.seq > seenSeq || last.op === 'corrected' || last.op === 'said')) {
    const scan = freshPass ? i.log : i.newsEntries;
    for (let idx = scan.length - 1; idx >= 0; idx--) {
      const e = scan[idx];
      if (freshPass && !NEWS.includes(e.op)) continue;
      if (e.seq <= seenSeq) break;
      if (e.by !== email && e.accepted_by !== email) {
        unread = e.at > s.since;
        break;
      }
    }
  }
  let k = freshPass ? undefined : kept.get(i);
  if (k?.key !== key) {
    const out = i.outcomes();
    k = {
      key,
      asks: waits(i, workspace, settings).map(({ who, e }) => ({
        who,
        kind: e.ask === true ? 'ask' : (e.ask as string | undefined) ?? 'note',
        seq: e.seq,
        at: e.at,
        excerpt: askExcerpt(e.text),
      })),
      owner: by,
      outcomes: out.length,
      otherOutcomes: out.filter(e => e.by !== by && e.by !== 'server' && i.log[e.seq - 1]?.op !== 'abandon').map(({ seq, at }) => ({ seq, at })),
    };
    if (!freshPass) kept.set(i, k);
  }
  const cost = freshPass ? costOf(i) : i.totalCost;
  const estimated = freshPass ? estimatedOf(i) : i.costEstimated;
  const dismissed = seen(by).outcomes?.[i.id] ?? 0, waiting = k.otherOutcomes.filter(e => e.seq > dismissed && fresh(e.at));
  const activeAt = freshPass ? (i.log.findLast(e => e.op !== 'dismiss') ?? last)!.at : i.activeAt;
  return {
    id: i.id, label: i.label, status: i.doc.status, rev: i.doc.rev, running: active.has(i.id), queued: !!queued(i),
    asks: k.asks, wakeCheck: wakeCheckStatus(i), wakes: wakesFor(i.id), fired: w8.fired[i.id] ?? null, owner: k.owner, cost, ...(estimated && { estimated: true }), created: i.log[0].at, active: activeAt,
    unread, outcomes: k.outcomes,
    // A deleted instance's hole: who deleted it, and when.
    deleted: i.hole ? { by: i.log[0].by, at: i.log[0].at } : null,
    // Outcomes recorded by someone other than the series owner surface in Waiting for a week, or until the owner dismisses them, up to
    // the latest their page showed.
    recentOutcomes: waiting.length, ...(waiting.length && { lastOutcome: waiting.at(-1)!.seq }),
  };
}

// A proposal lapses, and a series moved out stops showing where it was, a week on.
const fresh = (at: string) => Date.now() - Date.parse(at) < 7 * 86400e3;
// The proposals open, each by the id of the workspace it merges or moves a series out of, into the one it names, while whoever
// proposed it still manages that workspace.
const proposals = (t: Tree) => Object.entries(t.workspaces).filter(([, w]) => {
  const by = w.proposal && fresh(w.proposal.at) && asPerson(w.proposal.by);
  return !!by && canManage(by, w);
}).map(([id, w]) => {
  const p = w.proposal!;
  return { id, into: p.to, kind: p.kind, from: w.name, to: t.workspaces[p.to].name, series: p.series ? t.series[p.series].name : null, by: p.by, at: p.at };
});

// A wakes() result's pending wakes by target and its requests by series, grouped once per result, not scanned whole per series.
type Wakes8 = ReturnType<typeof wakes>;
const wakeGroups = new WeakMap<Wakes8, {
  byTarget: Map<string, [string, Wake][]>;
  requestsBySeries: Map<string, [string, Request][]>;
  requestsByTarget: Map<string, [string, Request][]>;
}>();
function grouped(w8: Wakes8) {
  let g = wakeGroups.get(w8);
  if (g) return g;
  g = { byTarget: new Map(), requestsBySeries: new Map(), requestsByTarget: new Map() };
  const add = <T>(map: Map<string, T[]>, key: string, row: T) => {
    const list = map.get(key);
    if (list) list.push(row); else map.set(key, [row]);
  };
  for (const e of Object.entries(w8.pending)) add(g.byTarget, e[1].target, e);
  for (const e of Object.entries(w8.requests)) {
    add(g.requestsBySeries, e[1].series, e);
    if (e[1].target !== undefined) add(g.requestsByTarget, e[1].target, e);
  }
  wakeGroups.set(w8, g);
  return g;
}

const EMPTY_SCHEDULE_REV = createHash('sha256').update('[]').digest('hex').slice(0, 16);

function seriesOwnerSchedules(sid: string, seriesName: string, w8 = wakesView(), periods?: readonly Instance[]) {
  const byTarget = grouped(w8).byTarget;
  const insts = periods ?? labels(sid);
  let hasAny = (byTarget.get(sid)?.length ?? 0) > 0;
  if (!hasAny) {
    for (const l of insts) {
      if ((byTarget.get(l.id)?.length ?? 0) > 0) { hasAny = true; break; }
    }
  }
  if (!hasAny) return { schedules: [], scheduleRevision: EMPTY_SCHEDULE_REV };
  const instById = new Map(insts.map(l => [l.id, l.label]));
  const schedules = [sid, ...instById.keys()].flatMap(target => byTarget.get(target) ?? [])
    .filter(([, k]) => k.request === false)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([wid, k]) => ({
      id: wid, target: k.target, targetLabel: instById.get(k.target) ?? seriesName,
      at: k.at, ...(k.deadline && { deadline: k.deadline }), ...(k.label && { label: k.label }),
      ...(k.days && { days: k.days }), ...(k.monthly && { monthly: k.monthly }),
      ...(k.times && { times: k.times }), ...(k.tz && { tz: k.tz }), ...(k.paused && { paused: true }),
      from: k.from, ...(k.text && { text: k.text }), ...(k.check && { check: k.check }),
    }));
  const scheduleRevision = schedules.length ? createHash('sha256').update(JSON.stringify(schedules)).digest('hex').slice(0, 16) : EMPTY_SCHEDULE_REV;
  return { schedules, scheduleRevision };
}

function closePlan(inst: Instance, t: Tree, who: Me, settings: Readonly<SeriesSettings>) {
  const sid = inst.seriesId, s = t.series[sid], log = inst.log;
  const identity = {
    instance: inst.id, label: inst.label, series: sid, seriesName: s.name, task: !!s.single,
    workspace: s.workspace, workspaceName: t.workspaces[s.workspace].name, owner: who.email, epoch: settings.epoch,
    rename: logIndex(log).byOp.get('rename')?.at(-1)?.seq ?? 0,
  };
  const endSchedules = periodCloseSeries.has(sid) && can(who, 'period-close');
  const { byTarget, requestsByTarget } = grouped(wakesView());
  const schedules = (byTarget.get(inst.id) ?? []).map(([id, k]) => {
    const { at, days, monthly, times, tz, paused, text, check } = k;
    // Like fire(), only an explicit false is eligible to run. Don't expose a run's stored source path.
    const requestOnly = k.request !== false;
    return { id, at, days, monthly, times, tz, paused, text, check, rollsOver: !endSchedules && !s.single && canRollAtClose(k),
      ...(requestOnly && { requestOnly, from: k.inst ? 'agent' : k.from }) };
  });
  const requests = (requestsByTarget.get(inst.id) ?? []).map(([id, { at, from, text, message }]) => ({ id, at, from, text, message }));
  const current = { by: who.email, epoch: settings.epoch, workspace: s.workspace };
  const asks = inst.asking(who.email).filter(e => currentMessage(log, e, current))
    .map(e => ({ id: `c${e.seq}`, text: askExcerpt(e.text) }));
  const impact = { identity, endSchedules, schedules, requests, asks };
  const scheduleRevision = createHash('sha256').update(JSON.stringify(impact)).digest('hex');
  return { ...impact, scheduleRevision, requiresConfirmation: endSchedules && !!(schedules.length || requests.length || asks.length) };
}

// Each workspace's series by name, once per tree view rather than a pass over every series per workspace per request.
const seriesBySpace = new WeakMap<Tree, Map<string, [string, Tree['series'][string]][]>>();
function seriesOf(t: Tree) {
  let by = seriesBySpace.get(t);
  if (by) return by;
  by = new Map();
  for (const e of Object.entries(t.series)) by.set(e[1].workspace, [...(by.get(e[1].workspace) ?? []), e]);
  for (const list of by.values()) list.sort((a, b) => a[1].name.localeCompare(b[1].name));
  seriesBySpace.set(t, by);
  return by;
}

function listing(me: Me, shared?: { t: Tree; w8: ReturnType<typeof wakes>; us: Record<string, User>; instancesOf: ReturnType<typeof instancesBySeries>; settingsOf: (sid: string) => SeriesSettings }) {
  const t = shared?.t ?? treeView(), w8 = shared?.w8 ?? wakesView(), wakesFor = wakesByTarget(w8), us = shared?.us ?? usersView(), instancesOf = shared?.instancesOf ?? instancesBySeries(), settingsOf = shared?.settingsOf ?? ((sid: string) => seriesSettings(seriesDir(sid))), open = proposals(t), granted = visible(me).filter(g => ['pending', 'approved'].includes(g.state)), byName = (a: [string, { name: string }], b: [string, { name: string }]) => a[1].name.localeCompare(b[1].name);
  return Object.entries(t.workspaces).filter(([, w]) => canSee(me, w)).sort(byName).map(([id, w]) => {
    const series = (seriesOf(t).get(id) ?? []).map(([sid, s]) => {
      const settings = settingsOf(sid), { owner, consent, epoch, since } = settings, person = owner && asPerson(owner, us[owner]);
      const periods = instancesOf(sid), discussion = seriesConversation(sid, periods, epoch);
      const { scheduleRevision } = seriesOwnerSchedules(sid, s.name, w8, periods);
      return {
        id: sid, name: s.name, archived: !!s.archived, single: !!s.single, owner: owner ?? null, ownerUnavailable: !person || !canWork(person, w), epoch, since, consent: consent ?? null,
        scheduleRevision,
        wakes: wakesFor(sid), fired: w8.fired[sid] ?? null, notes: discussion.notes.filter(n => !n.anchor).length,
        noteNotices: s.archived || w.archived || !canWork(me, w) ? [] : notices(discussion.notes, discussion.dismissed, me.email, owner, s.name),
        requests: (grouped(w8).requestsBySeries.get(sid) ?? []).map(([id, r]) => ({
          id, ...r, label: requestLabel(r), who: asked(r),
        })),
        instances: periods.map(i => summary(i, me, id, w8, settings, wakesFor)),
      };
    });

    const mine = w.owners.includes(me.email) || series.some(s => s.owner === me.email || instancesOf(s.id).some(i => bypassing() ? i.log.some(e => isPerson(e) && e.by === me.email) : i.actedPeople.has(me.email)));
    return {
      id, name: w.name, archived: !!w.archived, owners: w.owners, members: w.members, viewers: w.viewers ?? [], manage: canManage(me, w), work: canWork(me, w), agents: fileView(agentsFile(id), () => text(agentsFile(id)), 'agents/*.md'), mine,
      proposal: open.find(p => p.id === id || p.into === id) ?? null, moved: (w.moved ?? []).filter(m => fresh(m.at)),
      // The workspaces its agents read, and those whose agents read it, as each one's managers let them.
      reads: reads(t, id).map(o => ({ id: o, name: t.workspaces[o].name })), readers: (w.readers ?? []).map(o => ({ id: o, name: t.workspaces[o].name })),
      // The grants to use websites here, asked or approved: all of them for its managers, else one's own.
      grants: granted.filter(g => g.workspace === id),
      series,
    };
  });
}

// ---- rf cache, admins': what the server keeps in memory to answer the page, and what a person's sidebar costs to compute. A check
// computes it as that person twice, from the caches and afresh, and says how long each took, how much it parsed, how big it is and
// whether the two agree, by the path where they first differ, never what either holds: an admin learns the cost of someone's view,
// not its content. One check runs at a time, as each holds the event loop for a sidebar's computation.
const CHECK_SLOW_MS = 100;
let cacheChecking = false;
const mb = (n: number) => Math.round(n / 2 ** 20);
function cacheReport() {
  const m = process.memoryUsage();
  return { indexes: seriesIndexStats(), views: viewStats(), memory: { rss: mb(m.rss), heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal) }, uptime: Math.round(process.uptime()) };
}
// Where two answers first differ, by keys and indexes alone.
function firstDiff(a: unknown, b: unknown, at = ''): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return at || '(root)';
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return `${at || '(root)'} (length)`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], Array.isArray(a) ? `${at}[${k}]` : `${at}.${k}`);
    if (d) return d;
  }
  return at || '(root)';
}
async function cacheCheck(by: Me, body: Record<string, unknown>) {
  const email = String(body.email ?? '').trim().toLowerCase(), threshold = body.threshold === undefined ? CHECK_SLOW_MS : Number(body.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0) throw new HttpError(400, 'threshold: milliseconds above 0');
  const who = asPerson(email);
  if (!who) throw new HttpError(404, `no enabled person ${email}`);
  if (cacheChecking) throw new HttpError(429, 'a cache check is running: try again once it ends');
  cacheChecking = true;
  try {
    act(by.email, { op: 'cache check', as: email });
    const timed = <T>(f: () => T) => { const p = parseCount(), t0 = performance.now(), v = f(); return { v, ms: Math.round(performance.now() - t0), parses: parseCount() - p }; };
    const warm = timed(() => listing(who)), cold = timed(() => withoutCaches(() => listing(who)));
    const shown = JSON.stringify(warm.v), fresh = JSON.stringify(cold.v);
    const p = parseCount(), t0 = performance.now(), st = JSON.stringify(await status(who)), stMs = Math.round(performance.now() - t0), stParses = parseCount() - p;
    const series = warm.v.flatMap(w => w.series);
    return {
      as: email, role: who.role, threshold,
      sees: { workspaces: warm.v.length, series: series.length, instances: series.reduce((n, s) => n + s.instances.length, 0) },
      endpoints: [
        { path: '/api', ms: warm.ms, freshMs: cold.ms, bytes: Buffer.byteLength(shown), parses: warm.parses, freshParses: cold.parses, slow: warm.ms > threshold,
          agrees: shown === fresh, ...(shown !== fresh && { differsAt: firstDiff(warm.v, cold.v) }) },
        { path: '/api/status', ms: stMs, bytes: Buffer.byteLength(st), parses: stParses, slow: stMs > threshold },
      ],
    };
  } finally { cacheChecking = false; }
}
// An instance's runs started since `since`, and since its latest duplication: when, how each ended, its cost, whose it was and what started it. A deleted instance's are
// as its deletion kept them, for the totals: when, how each ended, its cost and whose it was.
type RunRow = { route?: unknown; actual?: unknown; run: number; at: string; outcome: string; failure: string | null; seconds: number; cost: number; estimated?: true; runner: string; initiator?: string; provenance?: unknown; started: { op: string; by: string } | null; error: string | null };
type CachedRun = RunRow & { key?: 'own' | 'shared'; exaCost?: number; openrouterByDay?: Record<string, { cost: number; estimated?: true }> };
type InternalRun = {
  route?: unknown;
  run: number;
  at: string;
  atMs: number;
  lastAtMs: number;
  done?: Entry;
  runner: string;
  initiator?: string;
  provenance?: unknown;
  started: { op: string; by: string } | null;
  key?: 'own' | 'shared';
  exaCost: number;
  openrouterByDay?: Record<string, { cost: number; estimated?: true }>;
  materialized?: CachedRun;
};
type RunsCache = { log: object; len: number; baseSeq: number; byRun: Map<number, InternalRun>; list: InternalRun[] };
const runsKept = new WeakMap<Instance, RunsCache>();

function materializeRun(r: InternalRun, activeRun?: Active): CachedRun {
  const going = !r.done && !!activeRun && activeRun.n === r.run;
  if (!going && r.materialized) return r.materialized;
  const d = r.done;
  const error = d?.error as string | undefined;
  const outcome = going ? 'running' : !d ? 'cut' : !error ? (d.aborted ? 'interrupted' : 'done') : (Object.values(CUT).includes(error) || LEGACY_CUT.includes(error)) ? 'cut' : 'failed';
  const estimated = d ? d.estimated === true : going && !!activeRun?.estimated;
  const exaCost = +r.exaCost.toFixed(6);
  let openrouterByDay: Record<string, { cost: number; estimated?: true }> | undefined;
  if (r.openrouterByDay) {
    openrouterByDay = Object.create(null);
    for (const [day, v] of Object.entries(r.openrouterByDay)) {
      openrouterByDay![day] = { cost: +v.cost.toFixed(6), ...(v.estimated && { estimated: true as const }) };
    }
  }
  const row: CachedRun = {
    run: r.run, at: r.at, outcome,
    failure: outcome !== 'failed' ? null : d?.oom ? 'memory' : /\b402\b|credits/i.test(error!) ? 'credits' : /\b403\b|terms of service|usage polic|flagged/i.test(error!) ? 'policy' : error === 'time limit' ? 'time limit' : 'other',
    seconds: Math.round(((d ? Date.parse(d.at) : going ? Date.now() : r.lastAtMs) - r.atMs) / 1000),
    cost: d ? d.cost as number : going ? +activeRun!.cost.toFixed(6) : 0,
    ...(estimated && { estimated: true as const }),
    runner: r.runner,
    ...(r.initiator !== undefined && { initiator: r.initiator }),
    ...(r.provenance && { provenance: r.provenance }),
    ...(r.route && { route: r.route }), ...(d?.actual && { actual: d.actual }),
    started: r.started,
    error: error ?? null,
    ...(r.key && { key: r.key }),
    ...(exaCost && { exaCost }),
    ...(openrouterByDay && { openrouterByDay }),
  };
  if (!going) r.materialized = row;
  return row;
}

function cachedRunsOf(i: Instance): CachedRun[] {
  if (i.hole) return ((i.log[0].runs ?? []) as CachedRun[]).map(r => ({ ...r, started: null, error: null }));
  const activeRun = active.get(i.id);
  let c = runsKept.get(i);
  if (!c || c.log !== i.log || c.len > i.log.length) {
    c = { log: i.log, len: 0, baseSeq: 0, byRun: new Map(), list: [] };
    runsKept.set(i, c);
  }
  if (c.len < i.log.length) {
    const ix = logIndex(i.log);
    for (; c.len < i.log.length; c.len++) {
      const e = i.log[c.len];
      if (e.op === 'duplicate') {
        c.baseSeq = e.seq;
        c.byRun.clear();
        c.list.length = 0;
        continue;
      }
      if (e.op === 'run') {
        const causeSeq = (e.provenance as { cause?: number } | undefined)?.cause;
        const cause = typeof causeSeq === 'number' && causeSeq > c.baseSeq ? ix.bySeq.get(causeSeq) : undefined;
        const atMs = Date.parse(e.at);
        const rec: InternalRun = {
          run: e.run as number,
          at: e.at,
          atMs,
          lastAtMs: atMs,
          runner: (e.runner as string | undefined) ?? runnerAt(i.log, e.seq),
          ...(typeof e.initiator === 'string' && { initiator: e.initiator }),
          ...(e.provenance && { provenance: e.provenance }),
          ...(e.route && { route: e.route }),
          started: cause ? { op: cause.op, by: cause.op === 'wake' ? cause.from as string : cause.by } : null,
          ...(e.key && { key: e.key as 'own' | 'shared' }),
          exaCost: 0,
        };
        c.byRun.set(rec.run, rec);
        c.list.push(rec);
        continue;
      }
      if (typeof e.run === 'number') {
        const rec = c.byRun.get(e.run);
        if (!rec) continue;
        rec.lastAtMs = Date.parse(e.at);
        rec.materialized = undefined;
        if (e.op === 'done') {
          rec.done = e;
        } else if (e.op === 'call') {
          if (e.name === 'exa') rec.exaCost += (e.cost as number | undefined) ?? 0;
          else if (e.name === 'openrouter' && rec.key !== 'own') {
            const day = e.at.slice(0, 10);
            rec.openrouterByDay ??= Object.create(null);
            const prev = rec.openrouterByDay![day] ??= { cost: 0 };
            prev.cost += (e.cost as number | undefined) ?? 0;
            if (e.estimated) prev.estimated = true;
          }
        }
      }
    }
  }
  return c.list.map(r => materializeRun(r, activeRun));
}

type WakeCheckRow = Omit<RunRow, 'run'> & { run: null; outcome: 'wake-check-stop'; message?: string };

function wakeChecksOf(i: Instance): WakeCheckRow[] {
  if (i.hole) return (i.log[0].wakeChecks ?? []) as WakeCheckRow[];
  return i.log.slice(i.copied).filter(e => e.op === 'wake-check').map(e => ({
    run: null, outcome: 'wake-check-stop', at: e.at, seconds: e.seconds as number, cost: 0, runner: e.runner as string,
    started: { op: 'wake', by: e.from as string }, failure: null, error: null, message: e.message as string, provenance: { schedule: e.schedule },
  }));
}

function runsOf(i: Instance, since = ''): (RunRow | WakeCheckRow)[] {
  return [
    ...cachedRunsOf(i).map(({ key: _k, exaCost: _e, openrouterByDay: _o, ...r }) => r),
    ...wakeChecksOf(i),
  ].filter(r => r.at >= since);
}

// Every run in what `me` sees, started since `since`, by where it ran.
function runs(me: Me, since: string) {
  const t = treeView();
  const visible = Object.entries(t.series).filter(([, s]) => canSee(me, t.workspaces[s.workspace]));
  const visibleIds = new Set(visible.map(([sid]) => sid));
  const instRuns = visible.flatMap(([sid]) => instances(sid).flatMap(i => runsOf(i, since).map(r => ({ path: `${named(t, sid)}/${i.label}`, ...r }))));
  const seriesChecks = seriesWakeChecks()
    .filter(c => visibleIds.has(c.series) && c.at >= since)
    .map(c => ({
      path: `${named(t, c.series)}/${c.label}`,
      run: null, outcome: 'wake-check-stop' as const, at: c.at, seconds: c.seconds, cost: 0,
      runner: c.runner, started: { op: 'wake', by: c.from }, failure: null, error: null,
      message: c.message, provenance: { schedule: c.schedule },
    }));
  return [...instRuns, ...seriesChecks].sort((x, y) => x.at.localeCompare(y.at));
}

// What people and the agent said, what people uploaded, closed and deleted, and each run's failure, per instance `me` sees, since
// `since`.
const ACTIVITY_OPS = new Set(['comment', 'signoff', 'reject', 'withdraw', 'dismiss', 'react', 'outcome', 'delivered', 'interrupt']);
function activity(me: Me, since: string) {
  const t = treeView();
  return Object.entries(t.series).filter(([, s]) => canSee(me, t.workspaces[s.workspace])).flatMap(([sid]) => instances(sid).map(i => ({
    path: `${named(t, sid)}/${i.label}`,
    entries: i.log.filter(e => e.at >= since && ((e.op === 'done' && e.error) || ACTIVITY_OPS.has(e.op) || (isPerson(e) && ['upload', 'close', 'abandon', 'delete'].includes(e.op)))).map(e => ({
      at: e.at, by: e.by, op: e.op,
      ...(e.text !== undefined && ['comment', 'signoff', 'reject', 'withdraw', 'dismiss', 'outcome'].includes(e.op) && { text: e.text }),
      ...(e.op === 'upload' && { file: e.file }),
      ...(e.op === 'done' && { run: e.run, error: e.error }),
      ...(e.thread !== undefined && ['signoff', 'reject', 'withdraw', 'dismiss'].includes(e.op) && { thread: e.thread }),
      ...(e.on !== undefined && ['signoff', 'reject', 'withdraw', 'dismiss', 'react'].includes(e.op) && { on: e.on }),
      ...(e.op === 'signoff' && e.commit !== undefined && { commit: e.commit }),
      ...(e.op === 'withdraw' && e.see !== undefined && { see: e.see }),
      ...(e.op === 'react' && { up: e.up }),
      ...(e.op === 'outcome' && { ...(e.item !== undefined && { item: e.item }), ...(e.ref !== undefined && { ref: e.ref }), ...(e.see !== undefined && { see: e.see }) }),
      ...(e.op === 'delivered' && { item: e.item, ...(e.to !== undefined && { to: e.to }), ...(e.receipt !== undefined && { receipt: e.receipt }) }),
      ...(e.run !== undefined && ['withdraw', 'outcome', 'delivered'].includes(e.op) && { run: e.run }),
      ...(e.op === 'interrupt' && e.why !== undefined && { why: e.why }),
    })),
  })).filter(b => b.entries.length));
}

// What goes on and what is stuck in what `me` sees: runs going and queued, what waits on whom, and open instances whose last run
// failed. Admins see everyone's expired logins, others their own.
async function costs(me: Me, since: string, tz: string) {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('sv-SE', { ...(tz && { timeZone: tz }), year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new HttpError(400, `invalid timezone: ${tz}`);
  }
  const dayOf = (iso: string) => fmt.format(new Date(iso));
  const t = treeView(), records = syncCosts(), isAdmin = me.role === 'admin';
  type DayRun = { at: string; path: string; workspace: string; series: string; run: number; person: string; outcome: string; failure: string | null; cost: number; estimated?: true; key?: 'own' | 'shared' };
  type ServerItem = { kind: 'website-check' | 'try'; site?: string; person: string; calls: number; cost: number; estimated?: true };
  type DayEntry = {
    day: string; cost: number; runs_count: number; estimated?: true;
    by_workspace: Record<string, { runs: number; cost: number; estimated?: true }>;
    by_person: Record<string, { runs: number; cost: number; estimated?: true }>;
    runs: DayRun[];
    server?: { cost: number; estimated?: true; items: ServerItem[] };
  };
  const byDay = new Map<string, { runs: DayRun[]; server: Map<string, ServerItem> }>();
  const bucket = (d: string) => {
    let b = byDay.get(d);
    if (!b) byDay.set(d, b = { runs: [], server: new Map() });
    return b;
  };
  for (const [sid, s] of Object.entries(t.series)) {
    const w = t.workspaces[s.workspace];
    if (!canSee(me, w)) continue;
    const seriesName = `${w.name}/${s.name}`;
    for (const i of instances(sid)) for (const r of cachedRunsOf(i)) {
      if (r.at < since) continue;
      bucket(dayOf(r.at)).runs.push({
        at: r.at, path: `${seriesName}/${i.label}`, workspace: w.name, series: seriesName,
        run: r.run, person: r.runner, outcome: r.outcome, failure: r.failure, cost: r.cost,
        ...(r.estimated && { estimated: true }), ...(r.key && { key: r.key }),
      });
    }
  }
  if (isAdmin) for (const e of records) {
    if (!('by' in e) || e.at < since) continue;
    const b = bucket(dayOf(e.at)), k = `${e.kind}\0${e.site ?? ''}\0${e.person}`;
    const prev = b.server.get(k) ?? { kind: e.kind, ...(e.site && { site: e.site }), person: e.person, calls: 0, cost: 0 };
    prev.calls++;
    prev.cost = +(prev.cost + e.cost).toFixed(6);
    if (e.estimated) prev.estimated = true;
    b.server.set(k, prev);
  }
  const counted = (r: { outcome: string }) => r.outcome === 'cut' ? 0 : 1;
  const days: DayEntry[] = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, b]) => {
    b.runs.sort((x, y) => x.at.localeCompare(y.at));
    const byWs: DayEntry['by_workspace'] = Object.create(null), byPerson: DayEntry['by_person'] = Object.create(null);
    let runCost = 0, runCount = 0, est = false;
    for (const r of b.runs) {
      const c = counted(r);
      runCost += r.cost;
      runCount += c;
      if (r.estimated) est = true;
      const w = byWs[r.workspace] ??= { runs: 0, cost: 0 };
      w.runs += c; w.cost = +(w.cost + r.cost).toFixed(6);
      if (r.estimated) w.estimated = true;
      const p = byPerson[r.person] ??= { runs: 0, cost: 0 };
      p.runs += c; p.cost = +(p.cost + r.cost).toFixed(6);
      if (r.estimated) p.estimated = true;
    }
    const items = [...b.server.values()].sort((x, y) => y.cost - x.cost);
    const srvCost = items.reduce((s, x) => s + x.cost, 0), srvEst = items.some(x => x.estimated);
    if (srvEst) est = true;
    return {
      day, cost: +(runCost + (isAdmin ? srvCost : 0)).toFixed(6), runs_count: runCount, ...(est && { estimated: true }),
      by_workspace: byWs, by_person: byPerson, runs: b.runs,
      ...(isAdmin && { server: { cost: +srvCost.toFixed(6), ...(srvEst && { estimated: true }), items } }),
    };
  });
  if (!isAdmin) return { days };
  const k = await keyStatus();
  if (!k) return { days };
  const utcDay = new Date().toISOString().slice(0, 10);
  const trackedRuns = new Set<string>();
  let serverTotal = 0, serverEst = false;
  for (const e of records) {
    if (!('by' in e)) trackedRuns.add(`${e.inst}:${e.run}`);
    if (e.at.slice(0, 10) === utcDay && e.service === 'openrouter' && !e.own) {
      serverTotal += e.cost;
      if (e.estimated) serverEst = true;
    }
  }
  // Include any run on today's UTC day that predates costs.jsonl (e.g. from earlier on deploy day).
  for (const sid of Object.keys(t.series)) for (const i of instances(sid)) for (const r of cachedRunsOf(i)) {
    if (r.key === 'own' || trackedRuns.has(`${i.id}:${r.run}`)) continue;
    if (r.openrouterByDay) {
      const day = Object.hasOwn(r.openrouterByDay, utcDay) ? r.openrouterByDay[utcDay] : undefined;
      if (day) {
        serverTotal += day.cost;
        if (day.estimated) serverEst = true;
      }
    } else if (r.at.slice(0, 10) === utcDay) {
      if (i.hole && !r.key) {
        if (r.cost > 0) serverEst = true;
      } else {
        const orCost = Math.max(0, r.cost - (r.exaCost ?? 0));
        serverTotal += orCost;
        if (r.estimated && (orCost > 0 || !r.exaCost)) serverEst = true;
      }
    }
  }
  return {
    days,
    key: {
      usage: k.usage, usage_daily: k.usage_daily, limit: k.limit, remaining: k.remaining, reset: k.reset,
      fetched_at: k.fetched_at, low_credit: k.low_credit, ...(k.credit_error && { credit_error: k.credit_error }), day: utcDay,
      server_total: +serverTotal.toFixed(6), ...(serverEst && { server_estimated: true }),
      unattributed: (k.usage_daily_all ?? k.usage_daily) !== null ? +((k.usage_daily_all ?? k.usage_daily)! - serverTotal).toFixed(6) : null,
    },
  };
}

async function status(me: Me) {
  const k = !verifyOnly && me.role === 'admin' ? await keyStatus() : null;
  const t = treeView(), w8 = wakesView(), us = usersView(), instancesOf = instancesBySeries(), path = (i: Instance) => `${named(t, i.seriesId)}/${i.label}`;
  const settingsCache = new Map<string, SeriesSettings>();
  const settingsOf = (sid: string) => { let s = settingsCache.get(sid); if (!s) settingsCache.set(sid, s = seriesSettings(seriesDir(sid))); return s; };
  const listed = listing(me, { t, w8, us, instancesOf, settingsOf });
  const seen = Object.entries(t.series).filter(([, s]) => canSee(me, t.workspaces[s.workspace]));
  const activeSeries = seen.filter(([, s]) => !s.archived && !t.workspaces[s.workspace].archived);
  const activeIds = new Set(activeSeries.map(([sid]) => sid));
  const open = activeSeries.flatMap(([sid]) => instancesOf(sid).filter(i => i.doc.status === 'open'));
  const openByOwner = new Map<string, Instance[]>();
  for (const i of open) {
    const by = settingsOf(i.seriesId).owner ?? '';
    let list = openByOwner.get(by);
    if (!list) openByOwner.set(by, list = []);
    list.push(i);
  }
  const creditErr = !verifyOnly && me.role === 'admin' ? (k?.credit_error ?? openrouterCreditError()) : null;
  const noteNotices = listed.flatMap(w => w.series.flatMap(s => s.noteNotices.map(n => ({ ...n, path: `${w.name}/${s.name}${n.anchor ? `/${n.anchor.label}` : ''}` }))));
  return {
    ...(k?.low_credit && { low_credit: { remaining: k.remaining!, limit: k.limit, usage: k.usage, reset: k.reset, key: k.key } }),
    ...(creditErr && { credit_error: creditErr }),
    running: seen.flatMap(([sid]) => activeInSeries(sid)).map(a => ({ path: path(a.inst), run: a.n, owner: settingsOf(a.inst.seriesId).owner ?? '', at: a.inst.log.findLast(e => e.op === 'run')!.at, cost: +a.cost.toFixed(6), ...(a.estimated && { estimated: true }) })),
    queued: open.flatMap(i => { const q = queued(i); return q ? [{ path: path(i), owner: settingsOf(i.seriesId).owner ?? '', ...q }] : []; }),
    ownership: listed.filter(w => w.manage && !w.archived).flatMap(w => w.series.filter(s => !s.archived && s.ownerUnavailable).map(s => ({ id: s.id, path: `${w.name}/${s.name}`, text: s.owner ? `${us[s.owner]?.name ?? s.owner} can no longer run ${s.name}` : `${s.name} has no owner` }))),
    noteNotices,
    asks: [
      ...open.flatMap(i => waits(i, t.series[i.seriesId].workspace, settingsOf(i.seriesId)).map(({ who, e }) => ({
        who, path: path(i), instance: i.id, id: `c${e.seq}`, kind: e.ask === true ? 'ask' : (e.ask as string | undefined) ?? 'note',
        since: e.at, text: e.text as string, note: e.by !== 'agent' || !e.ask,
      }))),
      // rf 0.19.2 reads only asks; projected notices are not actionable asks.
      ...noteNotices.filter(n => n.kind === 'open').map(n => ({ who: me.email, path: n.path, since: n.at, text: n.text, note: true, legacyNotice: true })),
    ],
    expired: (me.role === 'admin' ? Object.keys(us) : [me.email]).flatMap(who => logins(who).filter(l => l.expired).map(l => ({
      who, login: l.name,
      holding: (openByOwner.get(who) ?? []).filter(i => held(i, l.id, who, true, t, settingsOf(i.seriesId), us, true, l)).map(path),
    }))),
    requests: Object.values(w8.requests).filter(r => activeIds.has(r.series)).map(r => ({
      who: settingsOf(r.series).owner ?? null, path: named(t, r.series), label: requestLabel(r), from: r.from, at: r.at, ...(r.target && { target: r.target }),
    })),
    refused: [],
    proposals: proposals(t).filter(p => [p.id, p.into].some(x => canSee(me, t.workspaces[x]))),
    failed: open.filter(i => !active.has(i.id)).flatMap(i => {
      const d = i.log.findLast(e => e.op === 'done');
      return d?.error ? [{ path: path(i), run: d.run as number, at: d.at, error: d.error as string }] : [];
    }),
  };
}

function* jsonlLines(dir: string, name: string): Generator<string> {
  const fd = openFile(dir, name);
  if (fd === undefined) return;
  try {
    const size = fstatSync(fd).size, buf = Buffer.allocUnsafe(65536), head = 4 << 20, tail = 60 << 20, maxLine = 8 << 20;
    let pos = 0, carry: Buffer<ArrayBufferLike> = Buffer.alloc(0), drop = false;
    while (pos < size) {
      if (size > head + tail && pos >= head && pos < size - tail) {
        pos = size - tail;
        carry = Buffer.alloc(0);
        readSync(fd, buf, 0, 1, pos - 1);
        drop = buf[0] !== 10;
      }
      const n = readSync(fd, buf, 0, Math.min(buf.length, size > head + tail && pos < head ? head - pos : size - pos), pos);
      if (!n) break;
      pos += n;
      let from = 0;
      for (let nl; (nl = buf.indexOf(10, from)) !== -1 && nl < n; from = nl + 1) {
        if (!drop && carry.length + (nl - from) <= maxLine) {
          const line = carry.length ? Buffer.concat([carry, buf.subarray(from, nl)]).toString('utf8') : buf.subarray(from, nl).toString('utf8');
          if (line) yield line;
        }
        carry = Buffer.alloc(0);
        drop = false;
      }
      if (from < n && !drop) {
        if (carry.length + (n - from) > maxLine) { carry = Buffer.alloc(0); drop = true; }
        else carry = carry.length ? Buffer.concat([carry, buf.subarray(from, n)]) : Buffer.from(buf.subarray(from, n));
      }
    }
    if (!drop && carry.length && !carry.includes(0)) yield carry.toString('utf8');
  } finally { closeSync(fd); }
}

type TraceLine = { kind: string; text: string; at?: string; result?: string; lines?: number; error?: boolean };
type Session = { ino: number; end: number; out: TraceLine[]; calls: Map<string, TraceLine>; bytes: number };

function traceLineBytes(t: TraceLine): number {
  return (t.text?.length ?? 0) + (t.result?.length ?? 0) + 128;
}

const MAX_TRACE_ITEM_TEXT = 65_536;
const MAX_TRACE_FILES = 200;
const MAX_TRACE_REQ_READ = 128 << 20;

function clipTraceText(s: string): string {
  return s.length > MAX_TRACE_ITEM_TEXT ? `${s.slice(0, MAX_TRACE_ITEM_TEXT)}…` : s;
}

function traced(s: Pick<Session, 'out' | 'calls' | 'bytes'>, line: string) {
  let e;
  try { e = JSON.parse(line); } catch { return; }
  if (e?.type !== 'message' || !e.message || typeof e.message !== 'object') return;
  const m = e.message, { out, calls } = s;
  if (m.role === 'user') {
    const raw = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b: { text?: unknown }) => typeof b?.text === 'string' ? b.text : '').join('') : '';
    const item: TraceLine = { kind: 'user', at: e.timestamp, text: clipTraceText(raw) };
    out.push(item);
    s.bytes += traceLineBytes(item);
  }
  if (m.role === 'assistant' && Array.isArray(m.content)) for (const b of m.content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      const item: TraceLine = { kind: 'say', at: e.timestamp, text: clipTraceText(b.text) };
      out.push(item);
      s.bytes += traceLineBytes(item);
    }
    if (b.type === 'toolCall' && typeof b.name === 'string') {
      const args = b.arguments && typeof b.arguments === 'object' ? b.arguments : {};
      const raw = typeof args.command === 'string' ? args.command : typeof args.path === 'string' ? args.path : JSON.stringify(args);
      const item: TraceLine = { kind: b.name, at: e.timestamp, text: clipTraceText(raw) };
      out.push(item);
      s.bytes += traceLineBytes(item);
      if (typeof b.id === 'string') calls.set(b.id, item);
    }
  }
  if (m.role === 'toolResult') {
    const hit = typeof m.toolCallId === 'string' ? calls.get(m.toolCallId) : undefined;
    if (!hit) return;
    calls.delete(m.toolCallId as string);
    const text = Array.isArray(m.content) ? m.content.map((b: { text?: unknown }) => typeof b?.text === 'string' ? b.text : '').join('') : '';
    const res = text.slice(0, 4000);
    s.bytes += res.length - (hit.result?.length ?? 0);
    Object.assign(hit, { result: res, lines: text.trimEnd().split('\n').length, error: !!m.isError });
  }
}

// A session's trace, kept by its file's inode and the bytes read of it, as a page polls it through a run: what a session appends is
// all that is read again. One over 64 MiB, which jsonlLines() samples, is read whole each time; a line a restart cut left half
// written is skipped, as Pi skips it, and one not yet ended waits for its newline.
const MAX_TRACE_CACHE = 50;
const MAX_TRACE_BYTES = 20 << 20;
const sessions = new Map<string, { files: Map<string, Session>; bytes: number }>();
let totalTraceBytes = 0;

function evictTraceInstance(id: string) {
  const prev = sessions.get(id);
  if (!prev) return;
  totalTraceBytes -= prev.bytes;
  sessions.delete(id);
}

function trimTraceCache(keepId: string, keepFiles?: Set<string>) {
  for (const id of [...sessions.keys()]) {
    if (sessions.size <= MAX_TRACE_CACHE && totalTraceBytes <= MAX_TRACE_BYTES) break;
    if (id === keepId && sessions.size > 1) continue;
    if (id === keepId) break;
    evictTraceInstance(id);
  }
  if (totalTraceBytes > MAX_TRACE_BYTES) {
    const kept = sessions.get(keepId);
    if (kept) {
      for (const [f, s] of [...kept.files.entries()]) {
        if (totalTraceBytes <= MAX_TRACE_BYTES) break;
        if (keepFiles?.has(f)) continue;
        kept.bytes -= s.bytes;
        totalTraceBytes -= s.bytes;
        kept.files.delete(f);
      }
      if (totalTraceBytes > MAX_TRACE_BYTES) evictTraceInstance(keepId);
    }
  }
}

function sessionRunNumber(filename: string): number | null {
  const m = /_run-(\d+)(?:-|\.jsonl$)/.exec(filename);
  return m ? Number(m[1]) : null;
}

function sessionTrace(inst: Instance, entry: { files: Map<string, Session>; bytes: number }, f: string, activeRunNum?: number, budget?: { readLeft: number; outLeft: number }): TraceLine[] {
  if (budget && (budget.readLeft <= 0 || budget.outLeft <= 0)) return [];
  const rel = `session/${f}`, fd = openFile(inst.dir, rel);
  if (fd === undefined) return [];
  try {
    const { ino, size } = fstatSync(fd), maxLine = 8 << 20;
    if (size > 64 << 20) {
      const old = entry.files.get(f);
      if (old) { entry.bytes -= old.bytes; totalTraceBytes -= old.bytes; entry.files.delete(f); }
      if (budget) {
        if (budget.readLeft < (64 << 20)) return [];
        budget.readLeft -= 64 << 20;
      }
      const whole = { out: [] as TraceLine[], calls: new Map<string, TraceLine>(), bytes: 0 };
      for (const line of jsonlLines(inst.dir, rel)) {
        if (budget && whole.bytes >= budget.outLeft) break;
        traced(whole, line);
      }
      if (budget) budget.outLeft = Math.max(0, budget.outLeft - whole.bytes);
      return whole.out;
    }
    let s = entry.files.get(f);
    if (!s || s.ino !== ino || size < s.end) {
      if (s) { entry.bytes -= s.bytes; totalTraceBytes -= s.bytes; entry.files.delete(f); }
      entry.files.set(f, s = { ino, end: 0, out: [], calls: new Map(), bytes: 0 });
    } else {
      entry.files.delete(f);
      entry.files.set(f, s);
    }
    if (budget && s.bytes >= budget.outLeft) {
      budget.outLeft = 0;
      return [];
    }
    const beforeBytes = s.bytes;
    const buf = Buffer.allocUnsafe(65536);
    let carry: Buffer[] = [], carried = 0, drop = false, budgetExhausted = false;
    try {
      for (let pos = s.end; pos < size;) {
        if (budget && (budget.readLeft <= 0 || s.bytes >= budget.outLeft)) { budgetExhausted = true; break; }
        const maxChunk = budget ? Math.min(buf.length, size - pos, budget.readLeft) : Math.min(buf.length, size - pos);
        const n = readSync(fd, buf, 0, maxChunk, pos);
        if (!n) break;
        if (budget) budget.readLeft -= n;
        let from = 0;
        for (let nl; (nl = buf.indexOf(10, from)) !== -1 && nl < n; from = nl + 1) {
          if (!drop && carried + nl - from <= maxLine) {
            const line = Buffer.concat([...carry, buf.subarray(from, nl)]).toString('utf8');
            if (line) traced(s, line);
          }
          carry = [];
          carried = 0;
          drop = false;
          s.end = pos + nl + 1;
          if (budget && s.bytes >= budget.outLeft) { budgetExhausted = true; break; }
        }
        if (budget && s.bytes >= budget.outLeft) { budgetExhausted = true; break; }
        if (from < n && !drop) {
          if (carried + n - from > maxLine) { carry = []; carried = 0; drop = true; }
          else { carry.push(Buffer.from(buf.subarray(from, n))); carried += n - from; }
        }
        pos += n;
      }
    } finally {
      const delta = s.bytes - beforeBytes;
      entry.bytes += delta;
      totalTraceBytes += delta;
    }
    if (budget) budget.outLeft = Math.max(0, budget.outLeft - s.bytes);
    const runNum = sessionRunNumber(f);
    if (!budgetExhausted && s.calls.size && runNum !== null && runNum !== activeRunNum && logIndex(inst.log).byOp.get('done')?.some(e => e.run === runNum)) s.calls.clear();
    return s.out;
  } finally { closeSync(fd); }
}

function trace(inst: Instance, onlyRun?: number) {
  const dir = join(inst.dir, 'session');
  if (inst.doc.status === 'deleted' || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    evictTraceInstance(inst.id);
    return [];
  }
  let rawFiles: string[];
  try { rawFiles = readdirSync(dir); }
  catch (e) { if (['EACCES', 'ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code!)) return []; throw e; }
  const allFiles = rawFiles.filter(f => f.endsWith('.jsonl')).sort();
  let entry = sessions.get(inst.id);
  if (entry) sessions.delete(inst.id);
  else entry = { files: new Map(), bytes: 0 };
  sessions.set(inst.id, entry);
  for (const [f, s] of entry.files) if (!allFiles.includes(f)) {
    entry.bytes -= s.bytes;
    totalTraceBytes -= s.bytes;
    entry.files.delete(f);
  }
  const activeRunNum = active.get(inst.id)?.n;
  const matched = onlyRun === undefined ? allFiles : allFiles.filter(f => sessionRunNumber(f) === onlyRun);
  const files = matched.length > MAX_TRACE_FILES ? matched.slice(-MAX_TRACE_FILES) : matched;
  const budget = { readLeft: MAX_TRACE_REQ_READ, outLeft: MAX_TRACE_BYTES };
  const out: TraceLine[] = [];
  for (const f of files) {
    if (budget.readLeft <= 0 || budget.outLeft <= 0) break;
    for (const item of sessionTrace(inst, entry, f, activeRunNum, budget)) out.push(item);
  }
  trimTraceCache(inst.id, new Set(files));
  return out;
}

// Files by hand, never into a link: a run may have made links anywhere in working/. Nothing named as git takes a .git, such as the
// instance's history or a run's .GIT/, which is one on a disk that ignores case, is copied.
// Asynchronous, as an instance's working/ may hold tens of thousands of files, which no other request should wait for.
const O_PATH = 0o10000000;
const SKIP_WALK_ERR = new Set(['EACCES', 'ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'ENXIO']);
type WalkedFile = { rel: string; size: number; mtime: string };

async function walk(dir: string, skipTop?: Set<string>): Promise<WalkedFile[]> {
  let rootFd: number;
  try { rootFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY); }
  catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return []; throw e; }
  let dfd: number;
  try { dfd = openSync(`/proc/self/fd/${rootFd}`, constants.O_RDONLY | constants.O_DIRECTORY); }
  catch (e) {
    closeSync(rootFd);
    if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return [];
    throw e;
  }
  const out: WalkedFile[] = [];
  const listDir = async (fd: number): Promise<Dirent[]> => {
    const entries: Dirent[] = [];
    let d: Dir;
    try { d = await opendir(`/proc/self/fd/${fd}`); }
    catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return []; throw e; }
    for await (const e of d) entries.push(e);
    return entries.sort((a, b) => Buffer.compare(Buffer.from(b.name), Buffer.from(a.name)));
  };
  const reopenRel = (rel: string, expectedDev: number, expectedIno: number): number | undefined => {
    if (!rel) {
      try { return openSync(`/proc/self/fd/${rootFd}`, constants.O_RDONLY | constants.O_DIRECTORY); }
      catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return undefined; throw e; }
    }
    let curFd: number;
    try { curFd = openSync(`/proc/self/fd/${rootFd}`, O_PATH); }
    catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return undefined; throw e; }
    try {
      for (const seg of rel.split('/')) {
        let nextFd: number;
        try { nextFd = openSync(`/proc/self/fd/${curFd}/${seg}`, O_PATH | constants.O_NOFOLLOW); }
        catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return undefined; throw e; }
        closeSync(curFd);
        curFd = nextFd;
        if (!fstatSync(curFd).isDirectory()) return undefined;
      }
      const st = fstatSync(curFd);
      if (st.dev !== expectedDev || st.ino !== expectedIno) return undefined;
      try { return openSync(`/proc/self/fd/${curFd}`, constants.O_RDONLY | constants.O_DIRECTORY); }
      catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) return undefined; throw e; }
    } finally {
      closeSync(curFd);
    }
  };
  try {
    const rootStat = fstatSync(dfd);
    const stack = [{ rel: '', entries: await listDir(dfd), dev: rootStat.dev, ino: rootStat.ino, top: true }];
    while (stack.length) {
      const frame = stack.at(-1)!, d = frame.entries.pop();
      if (!d) {
        if (stack.length === 1) break;
        stack.pop();
        const expected = stack.at(-1)!;
        let parent: number | undefined;
        try {
          const candidate = openSync(`/proc/self/fd/${dfd}/..`, constants.O_RDONLY | constants.O_DIRECTORY);
          try {
            const pst = fstatSync(candidate);
            if (pst.dev === expected.dev && pst.ino === expected.ino) parent = candidate;
            else closeSync(candidate);
          } catch (e) { closeSync(candidate); throw e; }
        } catch (e) {
          if (!SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) throw e;
        }
        while (parent === undefined && stack.length) {
          const target = stack.at(-1)!;
          parent = reopenRel(target.rel, target.dev, target.ino);
          if (parent === undefined) stack.pop();
        }
        if (parent === undefined) break;
        closeSync(dfd);
        dfd = parent;
        continue;
      }
      if (refused(d.name, false)) continue;
      const rel = frame.rel ? `${frame.rel}/${d.name}` : d.name;
      const at = `/proc/self/fd/${dfd}/${d.name}`;
      if (d.isDirectory()) {
        if (frame.top && skipTop?.has(d.name)) continue;
        let pfd: number;
        try { pfd = openSync(at, O_PATH | constants.O_NOFOLLOW); }
        catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) continue; throw e; }
        let sub: number | undefined;
        try {
          if (!fstatSync(pfd).isDirectory()) continue;
          sub = openSync(`/proc/self/fd/${pfd}`, constants.O_RDONLY | constants.O_DIRECTORY);
        } catch (e) {
          if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) continue;
          throw e;
        } finally {
          closeSync(pfd);
        }
        let st, entries;
        try {
          st = fstatSync(sub);
          entries = await listDir(sub);
        } catch (e) {
          closeSync(sub);
          if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) continue;
          throw e;
        }
        stack.push({ rel, entries, dev: st.dev, ino: st.ino, top: false });
        closeSync(dfd);
        dfd = sub;
      } else if (d.isFile()) {
        let ffd: number;
        try { ffd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
        catch (e) { if (SKIP_WALK_ERR.has((e as NodeJS.ErrnoException).code!)) continue; throw e; }
        try {
          const st = fstatSync(ffd);
          if (st.isFile()) out.push({ rel, size: st.size, mtime: st.mtime.toISOString() });
        } finally {
          closeSync(ffd);
        }
      }
    }
    return out;
  } finally {
    closeSync(dfd);
    closeSync(rootFd);
  }
}

// What rf pull copies: every file under `path` that `me` sees, in the layout runs see (workspace/series/label/ and the instance's own
// files), with its size and time; the AGENTS.md files whole, and each instance file at its /files address.
// Optional `excludes` skips matching top-level instance subdirectories (e.g. session, browser) before walking them unless targeted.
async function pullable(me: Me, path: string, excludes: string[] = []) {
  const t = treeView(), out: { path: string; size: number; mtime: string; url?: string; text?: string }[] = [];
  const skipTop = new Set(excludes.filter(e => /^[A-Za-z0-9._-]+$/.test(e)));
  // A name that isn't UTF-8, as unzipping an old archive leaves, reads back as another name, which no file has: it is left out.
  const add = async (at: string, file: string, more: { url?: string; text?: string }) => {
    const st = await stat(file).catch(() => undefined);
    if (!st) return;
    if (more.url) try { await access(file, constants.R_OK); } catch { return; }
    out.push({ path: at, size: more.text === undefined ? st.size : Buffer.byteLength(more.text), mtime: st.mtime.toISOString(), ...more });
  };
  const near = (at: string) => !path || at === path || at.startsWith(path + '/') || path.startsWith(at + '/');
  if (existsSync(agentsFile())) await add('AGENTS.md', agentsFile(), { text: text(agentsFile()) });
  for (const [wid, w] of Object.entries(t.workspaces).filter(([, w]) => canSee(me, w))) {
    if (existsSync(agentsFile(wid))) await add(`${w.name}/AGENTS.md`, agentsFile(wid), { text: text(agentsFile(wid)) });
    for (const [sid, s] of Object.entries(t.series).filter(([, s]) => s.workspace === wid)) {
      const periods = instances(sid), liveLabels = new Set(periods.filter(i => !i.hole).map(i => i.label));
      for (const inst of periods) {
        if (inst.hole && liveLabels.has(inst.label)) continue;
        const at = `${w.name}/${s.name}/${inst.label}`, dir = inst.dir;
        if (!near(at)) continue;
        inst.syncLog();
        if (inst.hole) {
          await add(`${at}/instance.json`, join(dir, 'instance.json'), { text: text(join(dir, 'instance.json')) });
          await add(`${at}/screen.json`, join(dir, 'screen.json'), { text: JSON.stringify(inst.doc) });
          await add(`${at}/log.jsonl`, join(dir, 'log.jsonl'), { text: JSON.stringify(inst.log[0]) + '\n' });
        } else {
          const targetTop = path.startsWith(at + '/') ? path.slice(at.length + 1).split('/')[0] : '';
          const skip = skipTop.size ? new Set([...skipTop].filter(x => x !== targetTop)) : undefined;
          for (const f of await walk(dir, skip)) {
            out.push({ path: `${at}/${f.rel}`, size: f.size, mtime: f.mtime, url: `/files/${inst.id}/${f.rel.split('/').map(encodeURIComponent).join('/')}` });
          }
        }
      }
    }
  }
  return out.filter(f => !path || f.path === path || f.path.startsWith(path + '/'));
}

let previewing = 0;
const MAX_PREVIEW_QUEUE = 32;
const turns: (() => void)[] = [];
let inflightPinBytes = 0;
const MAX_PIN_FILE_BYTES = 512 << 20;
const MAX_PIN_INFLIGHT_BYTES = 1024 << 20;
const MAX_PIN_HOLE_BYTES = 256n << 20n;

function leafPreviewQuery(name: string, params: URLSearchParams): string {
  const ext = extname(name).toLowerCase();
  const out = new URLSearchParams();
  if (ext === '.xlsx' || ext === '.xlsm') {
    const s = params.get('sheet');
    if (s !== null && /^\d+$/.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n)) out.set('sheet', String(n));
    }
  } else if (ext === '.pdf') {
    const p = params.get('page');
    if (p !== null && /^\d+$/.test(p)) {
      const n = Number(p);
      if (Number.isSafeInteger(n)) out.set('page', String(n));
    }
  } else if (ext === '.docx') {
    if (params.has('layout')) out.set('layout', '1');
  }
  return out.toString();
}

function mailAttachmentChain(params: URLSearchParams): { attachments: number[]; rest: URLSearchParams } {
  const entries = [...params.entries()];
  const attachments: number[] = [];
  let i = 0;
  while (i < entries.length && attachments.length < 16 && entries[i][0] === 'attachment' && /^\d+$/.test(entries[i][1])) {
    const idx = Number(entries[i][1]);
    if (!Number.isSafeInteger(idx)) break;
    attachments.push(idx);
    i++;
  }
  return { attachments, rest: new URLSearchParams(entries.slice(i)) };
}

// Borrowed-FD ReadStream helper: Node's autoClose: false only skips closing on normal EOF;
// ReadStream._destroy() unconditionally calls fs.close(fd) on destroy/error/abort.
const NO_CLOSE_FS = {
  read,
  close: (_fd: number, cb: (err: NodeJS.ErrnoException | null) => void) => { process.nextTick(cb, null); },
};

async function settleBorrowedReadStream(rs: ReadStream) {
  if (!rs.listenerCount('error')) rs.on('error', () => {});
  if (!rs.destroyed) rs.destroy();
  if (!rs.closed) await new Promise<void>(resolve => rs.once('close', resolve));
}

async function previewCachePath(instId: string, name: string, part: string, fd: number): Promise<string> {
  const sum = createHash('sha256').update(`${name}\n${part}\n`);
  const rs = createReadStream('', { fd, start: 0, autoClose: false, fs: NO_CLOSE_FS });
  try {
    for await (const c of rs) sum.update(c);
  } finally {
    await settleBorrowedReadStream(rs);
  }
  return join(previews, `${instId}-${sum.digest('hex')}`);
}

function openCachedPreview(path: string): number | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY);
    const now = new Date();
    try { futimesSync(fd, now, now); } catch {}
    return fd;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function renderPreview(inst: Instance, fd: number, name: string, part: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new HttpError(499, 'preview cancelled');
  if (previewing < 2) previewing++;
  else {
    if (turns.length >= MAX_PREVIEW_QUEUE) throw new HttpError(503, 'preview queue full; try again shortly');
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => {
        const idx = turns.indexOf(go);
        if (idx >= 0) turns.splice(idx, 1);
        reject(new HttpError(499, 'preview cancelled'));
      };
      turns.push(go);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  try {
    if (signal?.aborted) throw new HttpError(499, 'preview cancelled');
    if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
    const run = exec('bwrap', [
      '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', ...userland(), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--ro-bind', join(app, 'src', 'preview.py'), '/preview.py', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8', '--', '/opt/venv/bin/python', '/preview.py', name, part,
    ], { timeout: 30_000, maxBuffer: 64e6, env: { PATH: process.env.PATH } });
    const content = createHash('sha256').update(`${name}\n${part}\n`);
    const rs = createReadStream('', { fd, start: 0, autoClose: false, fs: NO_CLOSE_FS });
    const onAbort = () => {
      if (!rs.readableEnded && !rs.destroyed) rs.destroy();
      try { run.child.kill('SIGKILL'); } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // Destroy the ReadStream if bwrap exits early so libuv settles before the caller closes fd.
    const runSettled = run.catch(err => {
      if (!rs.readableEnded && !rs.destroyed) rs.destroy();
      throw err;
    });
    const pipeSettled = pipeline(rs, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const c of chunks) { content.update(c); yield c; }
    }, run.child.stdin!).catch(err => { try { run.child.kill('SIGKILL'); } catch {} throw err; });
    const [runRes, pipeRes] = await Promise.allSettled([runSettled, pipeSettled]);
    signal?.removeEventListener('abort', onAbort);
    await settleBorrowedReadStream(rs);
    if (signal?.aborted) throw new HttpError(499, 'preview cancelled');
    // A file preview.py can't read, as a broken or password-protected one, is a plain message.
    if (runRes.status === 'rejected' || pipeRes.status === 'rejected') throw new HttpError(422, `can't preview ${name}: download it`);
    const { stdout } = runRes.value;
    if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
    const tmp = join(tmpDir, randomUUID()), dest = join(previews, `${inst.id}-${content.digest('hex')}`);
    writeFileSync(tmp, stdout);
    renameSync(tmp, dest);
    prunePreviews(previews, dest);
    return stdout;
  } finally {
    const go = turns.shift();
    if (go) go();
    else previewing--;
  }
}

async function resolveMailPreviewPart(inst: Instance, fd: number, name: string, params: URLSearchParams, signal?: AbortSignal): Promise<string> {
  const { attachments, rest } = mailAttachmentChain(params);
  if (!attachments.length) return '';
  const baseParams = new URLSearchParams();
  for (const a of attachments) baseParams.append('attachment', String(a));
  if (rest.get('sheet') === null && rest.get('page') === null && !rest.has('layout')) return baseParams.toString();
  // Resolve the target attachment's filename via the sandboxed parent email preview so text/image attachments ignore sheet/page/layout.
  let targetName: string | undefined;
  const prefix = new URLSearchParams();
  for (const idx of attachments) {
    const prefixPart = prefix.toString(), cached = await previewCachePath(inst.id, name, prefixPart, fd);
    let raw: string;
    const hitFd = openCachedPreview(cached);
    if (hitFd !== undefined) {
      try { raw = readFileSync(hitFd, 'utf8'); } finally { closeSync(hitFd); }
    } else {
      raw = await renderPreview(inst, fd, name, prefixPart, signal);
    }
    let parsed: { email?: { attachments?: { name?: string; k?: number }[] } };
    try { parsed = JSON.parse(raw); } catch { break; }
    const found = parsed.email?.attachments?.find(a => a.k === idx);
    targetName = found?.name;
    if (!targetName) break;
    prefix.append('attachment', String(idx));
  }
  if (targetName) {
    const leaf = leafPreviewQuery(targetName, rest);
    if (leaf) for (const [k, v] of new URLSearchParams(leaf)) baseParams.append(k, v);
  }
  return baseParams.toString();
}

function previewCacheBytes(): number {
  const rawBytes = process.env.RF_PREVIEW_CACHE_BYTES;
  if (rawBytes !== undefined && rawBytes.trim()) {
    const n = Number(rawBytes);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const rawMb = process.env.RF_PREVIEW_CACHE_MB;
  if (rawMb !== undefined && rawMb.trim()) {
    const mb = Number(rawMb);
    if (Number.isFinite(mb) && mb >= 0) return Math.floor(mb * 2 ** 20);
  }
  return 256 * 2 ** 20;
}

function prunePreviews(dir: string, keepPath?: string) {
  const budget = previewCacheBytes();
  let entries: { path: string; size: number; mtimeMs: number }[];
  try {
    entries = readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      try { const st = statSync(p); return st.isFile() ? [{ path: p, size: st.size, mtimeMs: st.mtimeMs }] : []; }
      catch { return []; }
    });
  } catch { return; }
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= budget) return;
  // Evict oldest previews first; keep the freshly written entry unless it alone exceeds the budget.
  entries.sort((a, b) => (a.path === keepPath ? 1 : b.path === keepPath ? -1 : a.mtimeMs - b.mtimeMs));
  for (const e of entries) {
    if (total <= budget) break;
    rmSync(e.path, { force: true });
    total -= e.size;
  }
}

// Whoever sees an instance sees what its files hold, in Preview and as pictures on the page. A copy of the files themselves, those
// under upload/ and working/ and git's of them, is for its series' owner and those who manage its workspace. A picture the page shows
// is a browser's image load; HEAD tells no more than the page does.
function mustTake(me: Me, req: IncomingMessage, inst: Instance, rel: string, t: Tree) {
  if (!/^(upload|working|\.git)\//.test(rel) || req.method === 'HEAD') return;
  if (req.headers['sec-fetch-dest'] === 'image' && /^(upload|working)\/.*\.(png|jpe?g|gif|webp|svg)$/i.test(rel)) return;
  const owner = ownerOf(inst, t);
  if (me.email !== owner.by && !canManage(me, t.workspaces[owner.workspace]))
    throw new HttpError(403, `only the series owner${owner.by ? `, ${owner.by},` : ''} or a workspace manager downloads this file; open it in Preview`);
}

async function file(me: Me, req: IncomingMessage, res: ServerResponse, url: URL, preview: boolean) {
  const [id, ...rest] = url.pathname.split('/').slice(2).map(decodeURIComponent);
  const rel = rest.join('/');
  if (posix.normalize(rel) !== rel || rel.split('/').includes('..')) throw new HttpError(400, 'bad path');
  const inst = instance(id);
  const t = treeView();
  mustSee(me, t.workspaces[t.series[inst.seriesId].workspace]);
  if (!preview) mustTake(me, req, inst, rel, t);
  const recheckFileAccess = () => {
    const fresh = recheckRequest(req, true) ?? me;
    const liveTree = treeView(), s = liveTree.series[inst.seriesId];
    if (!s) throw new HttpError(404, 'not found');
    mustSee(fresh, liveTree.workspaces[s.workspace]);
    if (!preview) mustTake(fresh, req, inst, rel, liveTree);
  };
  if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
  if (rel === 'log.jsonl') inst.syncLog();
  const pin = url.searchParams.get('sha256');
  if (pin !== null) {
    if (!/^[a-f0-9]{64}$/i.test(pin) || !/^(upload|working)\/.+/.test(rel)) throw new HttpError(400, 'bad attachment pin');
    res.setHeader('cache-control', 'no-store');
    url.searchParams.delete('sha256');
  }
  let fd = openFile(inst.dir, rel);
  if (fd === undefined) throw new HttpError(404, 'no such file');
  let reservedPinBytes = 0;
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on('close', onClose);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (preview && st.size > 100_000_000n) throw new HttpError(413, `${basename(rel)} is over 100 MB, too big to preview: download it`);
    if (pin !== null) {
      const want = pin.toLowerCase();
      const isWorking = !rel.startsWith('upload/');
      const maxWorkingPinBytes = preview ? 100_000_000 : MAX_PIN_FILE_BYTES;
      let reserve = 0;
      if (isWorking) {
        const holeBytes = st.size > st.blocks * 512n ? st.size - st.blocks * 512n : 0n;
        if (holeBytes > MAX_PIN_HOLE_BYTES) throw new HttpError(413, 'sparse file too large to pin');
        reserve = Number(st.size);
        if (!Number.isFinite(reserve) || reserve > maxWorkingPinBytes) throw new HttpError(413, 'file too large to pin');
      }
      if (!isWorking || verifyOnly || req.method === 'HEAD') {
        const sum = createHash('sha256');
        const rs = createReadStream('', { fd, start: 0, autoClose: false, fs: NO_CLOSE_FS });
        const onAbort = () => { if (!rs.destroyed) rs.destroy(); };
        ac.signal.addEventListener('abort', onAbort, { once: true });
        let readBytes = 0;
        try {
          for await (const c of rs) {
            if (isWorking) {
              readBytes += c.length;
              if (readBytes > reserve) throw new HttpError(413, 'file grew past pin size limit');
            }
            sum.update(c);
          }
        } catch (e) {
          if (ac.signal.aborted) return;
          throw e;
        } finally {
          ac.signal.removeEventListener('abort', onAbort);
          await settleBorrowedReadStream(rs);
        }
        if (ac.signal.aborted) return;
        if (sum.digest('hex') !== want || inst.doc.status === 'deleted') throw new HttpError(404, 'Attachment unavailable');
        recheckFileAccess();
      } else {
        // Serve the verified bytes, not a second read of a working file that can change after the check.
        if (inflightPinBytes + reserve > MAX_PIN_INFLIGHT_BYTES) throw new HttpError(503, 'server busy verifying attachments; try again shortly');
        inflightPinBytes += reserve;
        reservedPinBytes = reserve;
        const name = randomUUID(), tmp = join(tmpDir, name), sum = createHash('sha256');
        const srcFd = fd;
        fd = -1;
        let copied = 0;
        try {
          await pipeline(createReadStream('', { fd: srcFd, start: 0 }), async function* (chunks: AsyncIterable<Buffer>) {
            for await (const c of chunks) {
              copied += c.length;
              if (copied > reserve) throw new HttpError(413, 'file grew past pin size limit');
              sum.update(c);
              yield c;
            }
          }, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal: ac.signal });
          if (sum.digest('hex') !== want || inst.doc.status === 'deleted') throw new HttpError(404, 'Attachment unavailable');
          recheckFileAccess();
          fd = openFile(tmpDir, name)!;
        } catch (e) {
          if (ac.signal.aborted) return;
          throw e;
        } finally {
          rmSync(tmp, { force: true });
        }
      }
    }
    if (preview) {
      // preview.py runs in the agent's userland, with no network and nothing of the host's, the server's environment included, which
      // bwrap's PID 1 inside would keep: the file, up to 100 MB, streams to its stdin. What it makes is kept, until the server
      // restarts, by the file's name and the content it was given; at most 2 run at once, the rest waiting their turn, so previews
      // never crowd out runs.
      if (fstatSync(fd).size > 100e6) throw new HttpError(413, `${basename(rel)} is over 100 MB, too big to preview: download it`);
      const name = basename(rel), ext = extname(name).toLowerCase();
      if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
      // A part of the file, as its validated renderer query asks, such as a workbook's sheet or an email's attachment, is a preview of its own.
      const part = ext === '.eml' || ext === '.msg'
        ? await resolveMailPreviewPart(inst, fd, name, url.searchParams, ac.signal)
        : leafPreviewQuery(name, url.searchParams);
      const kept = await previewCachePath(inst.id, name, part, fd);
      recheckFileAccess();
      if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
      const hitFd = openCachedPreview(kept);
      if (hitFd !== undefined) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return await sendStream(createReadStream('', { fd: hitFd }), res);
      }
      const stdout = await renderPreview(inst, fd, name, part, ac.signal);
      recheckFileAccess();
      if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(stdout);
    }
    const image = rel.match(/\.(png|jpe?g|gif|webp|svg)$/i)?.[1].toLowerCase().replace('jpg', 'jpeg').replace('svg', 'svg+xml');
    res.writeHead(200, {
      'content-type': image ? `image/${image}` : 'application/octet-stream', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      'content-disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(rel))}`,
    });
    if (res.req.method === 'HEAD') return void res.end();
    const streamFd = fd;
    fd = -1;
    await sendStream(createReadStream('', { fd: streamFd, start: 0 }), res);
  } finally {
    res.off('close', onClose);
    if (fd >= 0) closeSync(fd);
    if (reservedPinBytes) inflightPinBytes = Math.max(0, inflightPinBytes - reservedPinBytes);
  }
}

// The page's event stream: the id of each instance the person can see as it changes, and "tree" for anything else, at most one a
// second each, so the page refreshes on change instead of polling. A change reads its instance's workspace once, as the first stream
// that needs it asks, for all the streams open.
const streams = new Set<(id: string, workspace: () => Workspace) => void>();
// An instance's change comes with each entry appended, many a second: its workspace comes from the tree's view, parsed once per write.
changes.on('change', (id: string) => {
  let w: Workspace | undefined;
  const workspace = () => {
    if (!w) { const t = treeView(); w = t.workspaces[t.series[instance(id).seriesId].workspace]; }
    return w;
  };
  for (const on of streams) {
    try { on(id, workspace); } catch (err) { console.error('event stream listener failed', err); }
  }
});

// An instance's sidebar row as someone sees it, with its series' notes: what /summary answers, and what a v2 event carries.
function rowOf(inst: Instance, me: Me, t: Readonly<Tree> = treeView()) {
  const settings = seriesSettings(inst.series()), s = t.series[inst.seriesId], discussion = seriesConversation(inst.seriesId, undefined, settings.epoch);
  return { ...summary(inst, me, s.workspace, undefined, settings), seriesNotes: { notes: discussion.notes.filter(n => !n.anchor).length,
    noteNotices: archived(t, inst.seriesId) ? [] : notices(discussion.notes, discussion.dismissed, me.email, settings.owner, s.name) } };
}

// A 'tree' change reaches every open page at once; each page then asks for its whole sidebar, so its streams wait 1 to 2 s, not
// all 1 s, spreading what would land together. With v=2 an instance's change carries its row as the person sees it, made as it's
// sent, so the page needn't ask for it; without, as the CLI and older pages read it, the id alone.
const TREE_SPREAD_MS = 1000;
function events(me: Me, req: IncomingMessage, res: ServerResponse, v2 = false) {
  if (!req.headers.authorization && res.socket) closeOnLogout(req, res.socket);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).flushHeaders(); // the page hears it's open at once
  const refresh = () => {
    if (res.writableEnded) return false;
    try {
      me = recheckRequest(req, true)!;
      return true;
    } catch (e) {
      if (!(e instanceof HttpError)) console.error('event stream recheck failed', e);
      res.end();
      return false;
    }
  };
  const due = new Map<string, NodeJS.Timeout>(), seenOnly = new Set<string>(), beat = setInterval(() => { if (refresh()) res.write(': beat\n\n'); }, 30_000);
  const message = (id: string, isSeen: boolean) => {
    if (id === 'tree') return v2 ? JSON.stringify(isSeen ? { id, seen: true } : { id }) : id;
    try {
      const inst = instance(id), t = treeView(), w = t.workspaces[t.series[inst.seriesId]?.workspace];
      if (!w || !canSee(me, w)) return;
      if (!v2) return id;
      try { return JSON.stringify({ id, summary: rowOf(inst, me, t), ...(isSeen && { seen: true }) }); } catch (e) {
        if (!(e instanceof HttpError)) console.error('event row failed', id, e);
        return JSON.stringify({ id, ...(isSeen && { seen: true }) });
      }
    } catch (e) {
      if (!(e instanceof HttpError)) console.error('event row failed', id, e);
    }
  };
  const send = (id: string, isSeen = false) => {
    if (due.has(id)) {
      if (!isSeen) seenOnly.delete(id);
      return;
    }
    if (isSeen) seenOnly.add(id);
    due.set(id, setTimeout(() => {
      due.delete(id);
      const onlySeen = seenOnly.delete(id);
      if (!refresh()) return;
      const data = message(id, onlySeen);
      if (data !== undefined) res.write(`data: ${data}\n\n`);
    }, 1000 + (id === 'tree' ? Math.random() * TREE_SPREAD_MS : 0)));
  };
  const on = (id: string, workspace: () => Workspace) => {
    if (id === 'tree' ? refresh() : (!due.has(id) || seenOnly.has(id)) && canSee(me, workspace())) send(id, false);
  };
  // What this person has seen refreshes their own pages alone (system.ts see()).
  const seen = (email: string, id: string) => { if (email === me.email) send(id, true); };
  streams.add(on);
  changes.on('seen', seen);
  res.on('close', () => { streams.delete(on); changes.off('seen', seen); clearInterval(beat); for (const t of due.values()) clearTimeout(t); });
}

const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
// The deployment's brand, the admins': a text and a logo, which top the sidebar and are the page's title and icon.
const brand = () => readView<{ text?: string; logo?: string; type?: string }>('brand.json', {});
// The deployment's user guide, the admins': a PDF, which the version at the foot of the sidebar opens for everyone signed in.
const guide = () => join(rfDir(), 'guide.pdf');
// Each request's JSON body, as read, for the system's log.
const bodies = new WeakMap<IncomingMessage, object>();
const messageWrites = new WeakSet<IncomingMessage>();
const json = async (req: IncomingMessage, uniqueFields = false) => {
  const bytes = await body(req);
  if (uniqueFields && !isUtf8(bytes)) throw new HttpError(400, 'the body is UTF-8 JSON');
  const text = bytes.toString();
  let parsed;
  try { parsed = JSON.parse(text || '{}'); } catch { throw new HttpError(400, 'the body is JSON'); }
  if (uniqueFields && scanJsonDuplicateKeys(text)) throw new HttpError(400, 'give each message field only once');
  bodies.set(req, parsed);
  return parsed;
};
// Each of a workspace's people is in one of its lists, the strongest they were given.
const ROLE_LISTS = { owner: 'owners', member: 'members', viewer: 'viewers' } as const;
const isRole = (as: unknown): as is keyof typeof ROLE_LISTS => typeof as === 'string' && Object.hasOwn(ROLE_LISTS, as);
const MAX_PEOPLE = 500, TOO_MANY = `a workspace has at most ${MAX_PEOPLE} owners, ${MAX_PEOPLE} members and ${MAX_PEOPLE} viewers`;
const people = (w: { owners?: unknown; members?: unknown; viewers?: unknown }) => {
  const [owners, members, viewers] = [w.owners, w.members, w.viewers ?? []].map(list => {
    if (Array.isArray(list) && list.length > MAX_PEOPLE) throw new HttpError(400, TOO_MANY);
    if (!isPeople(list)) throw new HttpError(400, `owners, members and viewers are lists of emails and Entra group ids: ${JSON.stringify(list)}`);
    return [...new Set(list.map(p => p.toLowerCase()))];
  });
  return { owners, members: members.filter(p => !owners.includes(p)), viewers: viewers.filter(p => !owners.includes(p) && !members.includes(p)) };
};

// Workspaces, series and instances, by id. Renaming a workspace or a series edits .rf/tree.json, so it may happen mid-run; a run sees
// the new names from its next start.
// Instance controls order per instance; authority changes and initiation order per series.
const actionQueue = new Map<string, Promise<void>>();
function inOrder<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const next = (actionQueue.get(id) ?? Promise.resolve()).then(fn, fn);
  const tail = next.then(() => {}, () => {}).then(() => { if (actionQueue.get(id) === tail) actionQueue.delete(id); });
  actionQueue.set(id, tail);
  return next;
}

function changeAuthority(sid: string, settings: SeriesSettings, actor?: string): Promise<void> {
  saveSeriesSettings(seriesDir(sid), settings, actor);
  return retireSeries(sid);
}

function withdrawOwner(email: string): Promise<void[]> {
  return Promise.all(Object.keys(tree().series).flatMap(sid => {
    const { consent, ...settings } = seriesSettings(seriesDir(sid));
    return settings.owner === email ? [changeAuthority(sid, { ...settings, epoch: settings.epoch + 1, since: new Date().toISOString() })] : [];
  }));
}

function mustSteer(me: Me, sid: string, what: string, t = tree()) {
  const owner = seriesSettings(seriesDir(sid)).owner;
  const ws = t.workspaces[t.series[sid].workspace];
  if (me.email !== owner && !canManage(me, ws))
    throw new HttpError(403, `only the series owner${owner ? `, ${owner},` : ''} or a workspace manager can ${what}`);
}

function noOwnerHint(ws: Workspace): string {
  const mgrs = ws.owners.length ? `ask ${ws.owners.join(', ')} to assign an owner` : 'ask an admin to assign an owner';
  return `this series has no owner yet (${mgrs})`;
}

function mustOwnSeries(me: Me, sid: string, what: string, t = tree()) {
  const s = t.series[sid], ws = t.workspaces[s.workspace], settings = seriesSettings(seriesDir(sid));
  if (!settings.owner) throw new HttpError(403, `${noOwnerHint(ws)}; only the series owner can ${what}`);
  if (me.email !== settings.owner) throw new HttpError(403, `only the series owner, ${settings.owner}, can ${what}`);
  return { settings, workspace: s.workspace };
}

async function interrupt(inst: Instance, a: Active | undefined, me: Me) {
  const t = tree(), owner = ownerOf(inst).by;
  if (owner !== me.email && !canManage(me, t.workspaces[t.series[inst.seriesId].workspace]))
    throw new HttpError(403, `only ${owner ? `its series owner, ${owner}, ` : ''}the workspace's owners and admins stop its run`);
  if (!a?.run) throw new HttpError(409, a ? 'its run is starting: try again in a moment' : 'no run going');
  a.stopped = true;
  inst.append(me.email, 'interrupt');
  await interruptRun(a);
}

// The system monitor (monitor.ts), admins' alone, as rf top and rf kill show it: the runs going, by their sandboxes, sampled once
// for all who ask at the same time; and a process of a run killed, logged in its instance first, which its agent hears of once it
// has ended. A run is stopped as Interrupt stops it.
const sandboxes = (): Sandbox[] => {
  const t = treeView();
  return [...active.values()].flatMap(a => a.run?.pid ? [{
    pid: a.run.pid, instance: a.inst.id, path: `${named(t, a.inst.seriesId)}/${a.inst.label}`, run: a.n, runner: a.runner,
    since: a.inst.log.findLast(e => e.op === 'run' && e.run === a.n)?.at ?? '', token: a.token,
  }] : []);
};
let sampling: Promise<Monitor> | undefined;
async function monitor(me: Me, req: IncomingMessage, res: ServerResponse, url: URL) {
  if (process.platform !== 'linux') throw new HttpError(501, 'the system monitor reads /proc, which only Linux has');
  const at = url.pathname.slice('/monitor'.length);
  if (!at && req.method === 'GET') return send(res, 200, await (sampling ??= sample(sandboxes()).finally(() => { sampling = undefined; })));
  if (at === '/kill' && req.method === 'POST') {
    const { pid, start: given } = await json(req);
    if (!Number.isInteger(pid) || (given !== undefined && !Number.isInteger(given))) throw new HttpError(400, 'pid, and start if given: whole numbers, as rf top shows a process');
    // Without its start, the process the PID names now: it must still be a run's, and not the sandbox's own.
    const start = given ?? startOf(pid), { box, script } = find(pid, start, sandboxes()), inst = instance(box.instance);
    inst.append(me.email, 'kill', { run: box.run, pid, script });
    const killed = await killTree(pid, start, { box });
    if (active.has(inst.id)) kick(inst);
    return send(res, 200, { ...killed, path: box.path, run: box.run, script });
  }
  throw new HttpError(404, 'not found');
}

async function api(me: Caller, req: IncomingMessage, res: ServerResponse, url: URL) {
  let [kind, id = '', action, other = '', ...rest] = url.pathname.split('/').slice(2).map(decodeURIComponent);
  const confirmedClose = kind === 'instances' && action === 'close-confirmed';
  if (confirmedClose && (other || rest.length)) throw new HttpError(404, 'not found');
  // A run reads and writes its own instance's screen and threads, commits its folder, sets wakes, corrects closed instances and leaves
  // notes in other open ones and on series in its own workspace, and finds what a folder it can read names; nothing else here.
  const run = me.run;
  if (action === 'note-state') throw new HttpError(404, 'not found');
  const unified = url.pathname === '/api/messages' && req.method === 'POST';
  const legacy = kind === 'series' && action === 'notes' || kind === 'instances' && ['comment', 'signoff', 'reject', 'withdraw'].includes(action);
  if (legacy && (rest.length || kind === 'instances' && other || kind === 'series' && other && req.method !== 'POST')) throw new HttpError(404, 'not found');
  if (legacy && !(req.method === 'POST' || kind === 'series' && req.method === 'GET')) throw new HttpError(405, 'POST only');
  const writing = unified || legacy && req.method === 'POST';
  if (run && url.pathname === '/api/messages' && req.method === 'GET' && url.searchParams.get('mine') === '1') {
    const t = treeView(), ws = posix.dirname(posix.dirname(run.view.instance));
    const paths = new Map(Object.entries(run.view.names).map(([path, id]) => [id, path]));
    return send(res, 200, Object.entries(run.view.series).filter(([path, id]) => posix.dirname(path) === ws && t.series[id]?.workspace === run.workspace)
      .flatMap(([path, id]) => seriesConversation(id).notes.filter(n => n.by === 'agent' && n.run === run.n && n.runner === run.runner
        && (n.see as { inst?: string } | undefined)?.inst === run.inst.id && (!n.anchor || paths.has(n.anchor.inst)))
        .map(n => ({ ...n, path: (n.anchor ? paths.get(n.anchor.inst)! : path).slice('/work/'.length) }))));
  }
  if (run && !unified && !(kind === 'instances' && id === run.inst.id && ['screen', 'commit', 'withdraw'].includes(action)) && !(kind === 'instances' && ['comment', 'outcome', 'rename'].includes(action)) && !(kind === 'wakes' && ['PUT', 'PATCH', 'DELETE'].includes(req.method!)) && !(kind === 'series' && action === 'notes' && ['GET', 'POST'].includes(req.method!)) && kind !== 'resolve')
    throw new HttpError(404, 'not found');
  // The body before the tree: a request held open must not save a tree from before others' changes, such as an owner's removal.
  if (kind === 'series' && action === 'repeats' && !other && !rest.length) {
    if (run) throw new HttpError(403, 'a run cannot manage repeat approvals');
    if (req.method !== 'GET' && req.method !== 'PUT') throw new HttpError(405, 'GET or PUT repeat approvals');
    const change = req.method === 'PUT' ? parseRepeatChange(await body(req)) : undefined;
    const person = recheckRequest(req, true)!, t = treeView(), s = t.series[id];
    mustSee(person, s && t.workspaces[s.workspace]);
    mustKeepNotes(id, s);
    // Keep instructions and their history in their series, not the global request log.
    messageWrites.add(req);
    res.setHeader('cache-control', 'no-store');
    return send(res, 200, repeatSettings(id, person, change));
  }
  const payload = ['upload', 'attach', 'screen'].includes(action) ? {} : await json(req, writing || confirmedClose);
  if (run && running(run.token) !== run) throw new HttpError(409, 'its run has ended');
  if (writing) {
    recheckRequest(req);
    messageWrites.add(req);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'a message is an object');
  }
  // Installed v0.19.2 clients still use the old public routes. Convert their URL scope to the same message fields.
  if (legacy && writing) {
    if (kind === 'series') {
      payload.series = id;
      delete payload.instance;
      if (other) {
        throw new HttpError(400, 'series notes are a chronological log and cannot be settled');
      }
    } else {
      payload.instance = id;
      delete payload.series;
      if (action !== 'comment') {
        const how = action === 'signoff' ? 'approve' : action === 'withdraw' ? 'withdrawn' : 'reject';
        if ((action === 'signoff' || action === 'reject') && ((payload.id !== undefined && payload.id !== payload.thread)
          || (payload.how !== undefined && payload.how !== how))) throw new HttpError(400, 'give one proposal and decision');
        Object.assign(payload, { id: payload.thread, how });
      }
    }
  }
  if (writing) {
    if (unified && payload.dismissAll !== undefined) {
      if (run) throw new HttpError(403, 'runs cannot dismiss notices');
      if (Object.keys(payload).length !== 1 || payload.dismissAll !== 'settled') throw new HttpError(400, 'dismissAll: settled');
      const t = tree(), by = me.email, at = new Date().toISOString(), instancesOf = instancesBySeries();
      let dismissed = 0;
      for (const [sid, s] of Object.entries(t.series)) {
        const w = t.workspaces[s.workspace];
        if (!w || w.archived || s.archived || !canWork(me, w)) continue;
        const periods = instancesOf(sid);
        if (s.single && periods.some(i => i.doc.status === 'deleted')) continue;
        const dir = seriesDir(sid), settings = seriesSettings(dir), thread = seriesConversation(sid, periods, settings.epoch);
        const due = notices(thread.notes, thread.dismissed, by, settings.owner, s.name).filter(n => n.kind === 'settled');
        for (const n of due) {
          const seq = n.anchor?.seq ?? Number(n.id.slice(1));
          appendMessage(dir, n.anchor ? { instance: n.anchor.inst } : {}, { seq, by, at, op: 'dismiss-note', on: seq, notice: 'settled' });
          dismissed++;
        }
      }
      return send(res, 200, { dismissed });
    }
    if (unified && payload.dismissAsks !== undefined) {
      if (run) throw new HttpError(403, 'runs cannot dismiss asks');
      if (Object.keys(payload).some(k => !['dismissAsks', 'text', 'quiet'].includes(k)))
        throw new HttpError(400, 'dismissAsks takes only dismissAsks and optional text');
      if (payload.quiet !== undefined && typeof payload.quiet !== 'boolean') throw new HttpError(400, 'quiet must be a boolean');
      if (payload.quiet === false) throw new HttpError(400, 'dismiss is always quiet');
      if (payload.text !== undefined && typeof payload.text !== 'string') throw new HttpError(400, 'text must be a string');
      if (!Array.isArray(payload.dismissAsks) || payload.dismissAsks.length < 1 || payload.dismissAsks.length > 100)
        throw new HttpError(400, 'dismissAsks takes 1 to 100 { instance, id } entries');
      const pairs: { instance: string; id: string }[] = [];
      for (const item of payload.dismissAsks) {
        if (!item || typeof item !== 'object' || Array.isArray(item)
          || Object.keys(item).some(k => k !== 'instance' && k !== 'id')
          || typeof item.instance !== 'string' || !/^[\w-]+$/.test(item.instance)
          || typeof item.id !== 'string' || !/^c[1-9]\d*$/.test(item.id)) {
          throw new HttpError(400, 'each dismissAsks item must be { instance, id: "cN" }');
        }
        pairs.push({ instance: item.instance, id: item.id });
      }
      const note = typeof payload.text === 'string' ? payload.text.trim() : '';
      const by = me.email;
      const preTree = treeView();
      const dismissed: { instance: string; id: string; seq: number }[] = [];
      const skipped: { instance: string; id: string; reason: string }[] = [];
      for (const pair of pairs) {
        const instObj = findInstance(pair.instance);
        const preS = instObj ? preTree.series[instObj.seriesId] : undefined;
        const preW = preS ? preTree.workspaces[preS.workspace] : undefined;
        if (!instObj || !preS || !preW || !canWork(me, preW)) {
          skipped.push({ instance: pair.instance, id: pair.id, reason: 'not dismissible' });
          continue;
        }
        const did = await inOrder(instObj.id, async () => {
          const freshMe = recheckRequest(req, true)!;
          const liveTree = treeView(), liveS = liveTree.series[instObj.seriesId], liveW = liveS && liveTree.workspaces[liveS.workspace];
          if (!liveS || !liveW || !canWork(freshMe, liveW) || liveW.archived || liveS.archived
            || instObj.hole || instObj.doc.status !== 'open' || instObj.closing) return null;
          const settings = seriesSettings(instObj.series());
          if (!settings.owner || settings.owner !== by) return null;
          const target = commentAt(instObj.log, pair.id);
          const current = { by: settings.owner, epoch: settings.epoch, workspace: liveS.workspace };
          if (!target || !dismissible(instObj, target, by, current)) return null;
          const settlesNote = shouldSettleNoteOnDismiss(instObj, target, settings.epoch);
          const entry = instObj.append(by, 'dismiss', {
            thread: target.thread,
            on: target.seq,
            quiet: true,
            ...(note && { text: note }),
            ...(settlesNote && { noteDecision: true, noteFor: target.noteFor }),
          });
          return entry.seq;
        });
        if (did !== null) dismissed.push({ instance: pair.instance, id: pair.id, seq: did });
        else skipped.push({ instance: pair.instance, id: pair.id, reason: 'not dismissible' });
      }
      return send(res, 200, { dismissed, skipped });
    }
    const inst = payload.instance, sid = payload.series;
    if ((inst === undefined) === (sid === undefined) || typeof (inst ?? sid) !== 'string' || !/^[\w-]+$/.test(inst ?? sid))
      throw new HttpError(400, 'name exactly one instance or series id');
    id = inst ?? sid;
    kind = inst === undefined ? 'series' : 'instances';
    const { how, dismiss } = payload;
    if (payload.dismissOutcomes !== undefined) {
      if (run) throw new HttpError(403, 'runs cannot dismiss outcomes');
      if (inst === undefined || Object.keys(payload).length !== 2 || !Number.isSafeInteger(payload.dismissOutcomes) || payload.dismissOutcomes < 1)
        throw new HttpError(400, 'dismissOutcomes takes an instance and the seq of its latest outcome to dismiss');
      action = 'dismiss-outcomes';
    } else if (how !== undefined || dismiss !== undefined) {
      other = payload.id;
      if (typeof other !== 'string' || !/^[cn][1-9]\d*$/.test(other)) throw new HttpError(400, 'name a comment cN or a note nN');
      if (other[0] === 'c' && inst === undefined) throw new HttpError(400, 'cN needs its instance');
      if (dismiss !== undefined ? (how !== undefined || !['open', 'settled'].includes(dismiss)) : !['approve', 'reject', 'dismiss', 'taken', 'aside', 'withdrawn'].includes(how))
        throw new HttpError(400, 'invalid message decision');
      if (['approve', 'reject', 'dismiss', 'withdrawn'].includes(how)) {
        if (other[0] !== 'c') throw new HttpError(400, 'only a question or proposal can be decided, dismissed, or withdrawn');
        if (how === 'dismiss') {
          if (run) throw new HttpError(403, 'runs cannot dismiss asks; use rf settle cN withdrawn TEXT');
          if (payload.quiet !== undefined && typeof payload.quiet !== 'boolean') throw new HttpError(400, 'quiet must be a boolean');
          if (payload.quiet === false) throw new HttpError(400, 'dismiss is always quiet');
          if (payload.files !== undefined) throw new HttpError(400, 'dismiss takes no files');
          if (payload.text !== undefined && typeof payload.text !== 'string') throw new HttpError(400, 'text must be a string');
        } else if (how === 'withdrawn' ? run?.inst.id !== inst : !!run) {
          throw new HttpError(403, 'a run withdraws its own asks; people approve or reject');
        }
        action = how === 'approve' ? 'signoff' : how === 'withdrawn' ? 'withdraw' : how === 'dismiss' ? 'dismiss' : 'reject';
        if ((action === 'signoff' || action === 'reject') && payload.thread !== undefined && payload.thread !== other)
          throw new HttpError(400, 'give one proposal and decision');
        payload.thread = other;
      } else {
        if (other[0] === 'n') throw new HttpError(400, 'series notes are a chronological log and cannot be settled');
        action = 'note-state';
      }
    } else {
      if (payload.id !== undefined) throw new HttpError(400, 'a new message has no id yet');
      if (payload.ask !== undefined && !run) throw new HttpError(403, 'only a run asks or proposes');
      if (payload.execpolicy !== undefined && !(!run && kind === 'instances'))
        throw new HttpError(400, 'structured execpolicy scopes are no longer used; propose actions in plain language');
      if (kind === 'series' && [payload.ask, payload.to, payload.item, payload.ref, payload.thread, payload.for].some(v => v !== undefined))
        throw new HttpError(400, 'a series comment is not an ask, proposal, or reply on an item');
      action = kind === 'series' ? 'notes' : 'comment';
    }
  }
  if (action === 'signoff' || action === 'reject') {
    if (payload.text !== undefined && (typeof payload.text !== 'string' || !payload.text.isWellFormed()))
      throw new HttpError(400, 'text must be a string');
    if (payload.quiet !== undefined && typeof payload.quiet !== 'boolean') throw new HttpError(400, 'quiet must be a boolean');
    if (payload.approved !== undefined && typeof payload.approved !== 'boolean') throw new HttpError(400, 'approved must be a boolean');
  }
  const t = req.method === 'GET' ? treeView() : tree(), by = me.email;
  const about = t.series[kind === 'instances' ? instance(id).seriesId : kind === 'series' ? id : ''];
  if (!run && ((kind === 'instances' && ['assign', 'takeover', 'assignees', 'logins'].includes(action)) || (kind === 'series' && id && !action && req.method === 'PUT' && ('share' in payload || 'logins' in payload)))) {
    mustSee(me, about && t.workspaces[about.workspace]);
    throw new HttpError(410, 'instance assignment, instance credentials and series sharing were removed; use the explicit series owner and credentials endpoints');
  }
  // A run acts on an instance or a series in its own workspace alone, and learns nothing of one elsewhere by trying.
  if (run && (kind === 'instances' || kind === 'series') && about?.workspace !== t.series[run.inst.seriesId].workspace)
    throw new HttpError(403, `that ${kind === 'series' ? 'series' : 'instance'} is in another workspace: you can read it if it lets you, not act there`);
  const within = t.workspaces[kind === 'workspaces' ? id : about ? about.workspace : kind === 'series' ? payload.workspace : ''];
  // A viewer changes nothing in a workspace. What names it by a wake's, a request's or a proposal's id is checked there, and the
  // workspace's own settings, its owners' alone, as they're changed.
  if (!run && within && req.method !== 'GET' && kind !== 'workspaces') mustWork(me, within);
  // Archived, a workspace or a series takes nothing but being restored, a PUT of {"archived": false} alone, and an instance's deletion,
  // as what shouldn't be kept may be in one: nothing else in it changes, and none of its instances runs.
  const shut = [within, about].find(x => x?.archived);
  const restore = req.method === 'PUT' && !action && kind !== 'instances' && Object.keys(payload).join() === 'archived' && payload.archived === false
    && (kind === 'workspaces' ? shut === within : shut === about && !within?.archived);
  if (shut && req.method !== 'GET' && !restore && !(kind === 'instances' && action === 'delete')) {
    if (!run) mustSee(me, within);
    throw new HttpError(409, `${shut.name} is archived: nothing in it changes until it's restored`);
  }
  if (action === 'dismiss-outcomes') {
    const on = instance(id);
    mustOwnSeries(me, on.seriesId, 'dismiss its outcomes', t);
    if (!on.outcomes().some(e => e.seq === payload.dismissOutcomes)) throw new HttpError(404, `no outcome at seq ${payload.dismissOutcomes}`);
    dismissOutcomes(by, on.id, payload.dismissOutcomes);
    return send(res, 200, 'dismissed');
  }
  if (action === 'note-state') {
    const on = instance(id), sid = on.seriesId;
    const s = t.series[sid];
    if (!s) throw new HttpError(404, 'no such series');
    const w = t.workspaces[s.workspace];
    if (!run) mustSee(me, w);
    if (run && (run.inst.seriesId !== sid || run.inst !== on)) throw new HttpError(403, 'a run settles notes on its own instance');
    mustKeepNotes(sid, s);
    const dir = seriesDir(sid), settings = seriesSettings(dir), thread = seriesConversation(sid, undefined, settings.epoch);
    const note = thread.notes.find(n => n.id === other && n.anchor?.inst === on.id);
    if (!note) throw new HttpError(404, `no open or settled note ${other}`);
    const { how, text, see: link, dismiss } = payload;
    if (dismiss !== undefined) {
      if (run || !notices([note], thread.dismissed, by, settings.owner, s.name).some(n => n.kind === dismiss))
        throw new HttpError(404, 'this notice does not wait on you');
      appendMessage(dir, { instance: on.id }, { seq: note.seq, by, at: new Date().toISOString(), op: 'dismiss-note', on: note.seq, notice: dismiss });
      return send(res, 200, 'dismissed');
    }
    if (on.closing) throw new HttpError(409, `${on.label} is closing; wait and try again`);
    if (on.doc.status !== 'open') throw new HttpError(409, `${on.label} is ${on.doc.status}`);
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'say what changed or why it was set aside');
    if (note.settled) throw new HttpError(409, `${other} is settled already`);
    if (run ? run.runner !== settings.owner : !(settings.owner === by || canManage(me, w)))
      throw new HttpError(403, 'the series owner, its runs and workspace managers settle notes');
    if (note.request || note.proposal) throw new HttpError(409, 'a request settles only when its owner decides its proposal');
    if (link !== undefined && (!run || !commentAt(run.inst.log, link))) throw new HttpError(400, 'see must name a comment in your own run’s instance');
    post({ op: how, book: dir, inst: on, by, text, on: note, thread: link, run });
    return send(res, 200, `${other} ${how === 'taken' ? 'taken' : 'set aside'}`);
  }
  if (kind === 'resolve') {
    if (!run) throw new HttpError(404, 'not found');
    const target = resolveFor(run, url.searchParams.get('path') ?? '');
    if (!t.series[target]) {
      const targetInst = instance(target);
      if (targetInst.doc.status === 'deleted') throw new HttpError(404, `${targetInst.label} was deleted`);
    }
    return send(res, 200, { id: target, kind: t.series[target] ? 'series' : 'instance' });
  }
  if (kind === 'workspaces' && !id && req.method === 'POST') {
    if (!can(me, 'create')) throw new HttpError(403, 'making a workspace is for admins and those they grant create: ask an admin');
    const name = folderName(String(payload.name ?? ''));
    if (Object.values(t.workspaces).some(w => w.name === name)) throw new HttpError(409, `the name ${name} is taken; choose another`);
    const wid = newId();
    t.workspaces[wid] = { name, owners: [me.email], members: [] };
    saveTree(t);
    return send(res, 200, { id: wid });
  }
  if (kind === 'workspaces' && action === 'people') {
    const w = mustSee(me, t.workspaces[id]);
    if (!canManage(me, w)) throw new HttpError(403, "only the workspace's owners and admins see its people");
    const us = users(), open = Object.keys(t.series).filter(sid => t.series[sid].workspace === id).flatMap(sid => instances(sid).filter(i => i.doc.status === 'open'));
    return send(res, 200, [...w.owners.map(who => ({ who, as: 'owner' })), ...w.members.map(who => ({ who, as: 'member' })), ...(w.viewers ?? []).map(who => ({ who, as: 'viewer' }))].map(p => ({
      ...p, last_login: us[p.who]?.last_login ?? null, series: Object.entries(t.series).filter(([sid, s]) => s.workspace === id && seriesSettings(seriesDir(sid)).owner === p.who).map(([, s]) => s.name), runs: open.filter(i => ownerOf(i).by === p.who).map(i => `${t.series[i.seriesId].name}/${i.label}`),
    })));
  }
  // A workspace's managers let another workspace they see read it, and its managers or the other's take that off. What its agents
  // read, that one's people see, whoever they are; taking a link off does not immediately stop in-flight reading runs — the narrowed
  // view takes effect on their next run (the reading run's series owner, its workspace's managers, or admins can still manually interrupt it).
  if (kind === 'workspaces' && action === 'readers') {
    const w = t.workspaces[id], o = t.workspaces[other];
    if (req.method === 'PUT') {
      if (!canManage(me, mustSee(me, w))) throw new HttpError(403, "only the workspace's owners and admins let another workspace's agents read it");
      mustWork(me, o);
      if (other === id) throw new HttpError(400, "a workspace's agents read it already");
      w.readers = [...new Set([...(w.readers ?? []), other])];
    } else if (req.method === 'DELETE') {
      if (!w || !o || !(canManage(me, w) || canManage(me, o))) throw new HttpError(404, 'no such workspaces you manage');
      w.readers = (w.readers ?? []).filter(x => x !== other);
    } else throw new HttpError(405, 'PUT or DELETE');
    saveTree(t);
    return send(res, 200, 'ok');
  }
  if (kind === 'workspaces' && req.method === 'PUT') {
    const w = mustSee(me, t.workspaces[id]);
    if (!canManage(me, w)) throw new HttpError(403, "only the workspace's owners and admins change it");
    const change = payload;
    if (change.name !== undefined) {
      const name = folderName(String(change.name));
      if (name !== w.name && Object.values(t.workspaces).some(x => x.name === name)) throw new HttpError(409, `the name ${name} is taken; choose another`);
      w.name = name;
    }
    // One person or Entra group added, as an owner, a member or a viewer, or removed, changes the people as they are now, so it undoes no one
    // else's change; owners, members and viewers each replace a list whole, as rf people --set does.
    const one = change.add ?? change.remove;
    if (one !== undefined || change.owners !== undefined || change.members !== undefined || change.viewers !== undefined) {
      const as = change.as ?? 'member';
      if (!isRole(as)) throw new HttpError(400, 'as is owner, member or viewer');
      // An addition of someone new, as the page's Add box makes, never changes the role of someone here already.
      const who = String(change.add).toLowerCase(), had = change.new && (Object.keys(ROLE_LISTS) as (keyof typeof ROLE_LISTS)[]).find(r => w[ROLE_LISTS[r]]?.includes(who));
      if (had) throw new HttpError(409, `${users()[who]?.name ?? t.groups?.[who] ?? who} is already ${had === 'owner' ? 'an' : 'a'} ${had} here: change their role in the list`);
      const before = hidden(t, users()), p = String(one).toLowerCase(), but = (list: string[] = []) => list.filter(x => x !== p), now = { owners: but(w.owners), members: but(w.members), viewers: but(w.viewers) };
      if (change.add !== undefined) now[ROLE_LISTS[as]].push(p);
      Object.assign(w, people({ ...(one === undefined ? w : now), ...change }));
      guard(before, hidden(t, users()), change.force);
    }
    // Whoever manages a workspace labels its Entra groups, for everyone who sees one of them.
    for (const [g, label] of Object.entries(change.groups ?? {})) {
      if (g.includes('@') || !everyone(w).includes(g) || typeof label !== 'string' || !label.trim() || label.includes('@')) throw new HttpError(400, `a label is some text, without an @, for an Entra group in this workspace: not ${g}: ${JSON.stringify(label)}`);
      if (label.length > 120) throw new HttpError(400, 'a group label is at most 120 characters');
      (t.groups ??= {})[g] = label.trim();
    }
    // Archived, it does no work: a run going in it ends first, and what waited for one as it was archived runs once it's restored.
    const its = Object.keys(t.series).filter(sid => t.series[sid].workspace === id), itsSet = new Set(its), going = change.archived && [...active.values()].find(a => itsSet.has(a.inst.seriesId));
    if (going) throw new HttpError(409, `${named(t, going.inst.seriesId)}/${going.inst.label} is running: archive ${w.name} once its run ends, or interrupt it first`);
    const closing = change.archived && its.flatMap(instances).find(i => i.closing);
    if (closing) throw new HttpError(409, `${named(t, closing.seriesId)}/${closing.label} is closing: archive ${w.name} once it finishes`);
    if (change.archived !== undefined) w.archived = !!change.archived;
    if (change.archived) {
      cancelWakes(its.flatMap(sid => [sid, ...labels(sid).map(l => l.id)]));
      cancelPendingOom(its.flatMap(instances), by);
    }
    if (change.agents !== undefined) replaceFile(agentsFile(id), String(change.agents));
    saveTree(t);
    pruneGrants();
    await closeUnlent();
    if (change.archived === false) for (const i of its.flatMap(instances)) kick(i);
    return send(res, 200, 'ok');
  }
  // A proposal to merge a workspace into another, or to move one of its series there, is the workspace's, by its id: whoever manages
  // it proposes and withdraws, and whoever manages the other accepts or declines, within a week. Neither may be archived, or in
  // another proposal. What moves, and who joins, is worked out as it's accepted: the series keep their ids, so their instances,
  // wakes and requests go with them, and their names, but for a number on a name the other has; execution consent is withdrawn.
  if (kind === 'proposals') {
    const a = t.workspaces[id], p = proposals(t).find(p => p.id === id);
    if (req.method === 'PUT') {
      const b = mustWork(me, t.workspaces[payload.to]);
      if (!canManage(me, mustSee(me, a))) throw new HttpError(403, "only the workspace's owners and admins propose to merge it or move its series");
      if (!(payload.kind === 'merge' || (payload.kind === 'move' && t.series[payload.series]?.workspace === id)) || b === a) throw new HttpError(400, 'PUT {"kind": "merge", "to"} or {"kind": "move", "series", "to"}: one of its series, into another workspace');
      const shut = [a, b, payload.kind === 'move' ? t.series[payload.series] : undefined].find(x => x?.archived);
      if (shut) throw new HttpError(409, `${shut.name} is archived`);
      const busy = proposals(t).find(p => [p.id, p.into].some(x => x === id || x === payload.to));
      if (busy) throw new HttpError(409, `${busy.from} has a proposal open, into ${busy.to}: until it's accepted, declined or withdrawn, or lapses a week on, neither takes another`);
      a.proposal = { kind: payload.kind, to: payload.to, ...(payload.kind === 'move' ? { series: payload.series } : { had: Object.keys(t.series).filter(sid => t.series[sid].workspace === id) }), by, at: new Date().toISOString() };
      saveTree(t);
      return send(res, 200, 'ok');
    }
    const b = p && t.workspaces[p.into];
    if (!b || !(canManage(me, a) || canManage(me, b))) throw new HttpError(404, 'no proposal open for this workspace');
    if (req.method === 'DELETE') return void (delete a.proposal, saveTree(t), send(res, 200, 'ok'));
    if (!canManage(me, b)) throw new HttpError(403, `the owners of ${b.name} accept it, or decline it`);
    const moving = p.kind === 'merge' ? Object.keys(t.series).filter(sid => t.series[sid].workspace === id) : [a.proposal!.series!];
    const move = (t: Tree) => moving.map(sid => {
      const from = named(t, sid);
      Object.assign(t.series[sid], { name: freeName(t, p.into, t.series[sid].name), workspace: p.into });
      return { id: sid, from, to: named(t, sid) };
    });
    // A move previews the owner even when the series has no open instance.
    const workers = (w: Workspace) => [...w.owners, ...w.members];
    const joining = p.kind === 'merge' ? workers(a).filter(x => !workers(b).includes(x))
      : moving.flatMap(sid => {
        const owner = seriesSettings(seriesDir(sid)).owner, q = owner && asPerson(owner);
        return owner && (!q || !canWork(q, b)) ? [owner] : [];
      });
    // A merged workspace's viewers stay viewers.
    const viewing = p.kind === 'merge' ? (a.viewers ?? []).filter(x => !everyone(b).includes(x)) : [];
    // What the one accepting sees first: for a merge, the series made since it was proposed marked so, and the AGENTS.md it adds.
    if (req.method === 'GET') return send(res, 200, {
      ...p, series: move(structuredClone(t)).map(s => ({ ...s, ...(a.proposal!.had && !a.proposal!.had.includes(s.id) && { since: true }) })), people: joining, viewers: viewing,
      ...(p.kind === 'merge' && { agents: text(agentsFile(id)) }),
    });
    if (req.method !== 'POST') throw new HttpError(405, 'GET it, POST {"owners", "members"} to accept it, or DELETE to withdraw or decline it');
    const shut = [a, b, p.kind === 'move' ? t.series[a.proposal!.series!] : undefined].find(x => x?.archived);
    if (shut) throw new HttpError(409, `${shut.name} is archived`);
    const closingInst = moving.flatMap(sid => instances(sid)).find(i => i.closing);
    if (closingInst) throw new HttpError(409, `${closingInst.label} is closing; wait and try again`);
    // Moving withdraws workspace-bound consent before waiting for retirement; the owner must consent again there.
    const asked = people(payload);
    const toOwners = [...new Set([...b.owners, ...asked.owners])];
    const to = people({
      owners: toOwners,
      members: [...new Set([...b.members, ...asked.members, ...(p.kind === 'merge' ? workers(a) : [])])].filter(x => !toOwners.includes(x)),
      viewers: [...new Set([...(b.viewers ?? []), ...asked.viewers, ...viewing])],
    });
    const retirements = moving.map(sid => {
      const { consent, ...settings } = seriesSettings(seriesDir(sid));
      return changeAuthority(sid, { ...settings, epoch: settings.epoch + 1, since: new Date().toISOString() }, by);
    });
    const moved = move(t);
    Object.assign(b, to);
    if (p.kind === 'merge') {
      const add = text(agentsFile(id)), keep = text(agentsFile(p.into)).trimEnd();
      if (add) replaceFile(agentsFile(p.into), `${keep && `${keep}\n\n`}## ${a.name}\n\n${add}`);
      rmSync(agentsFile(id), { force: true });
      delete t.workspaces[id];
      forgetWorkspace(id);
      for (const o of Object.values(t.workspaces)) {
        o.readers &&= o.readers.filter(x => x !== id);
        if (o.proposal?.to === id) delete o.proposal;
      }
    } else {
      delete a.proposal;
      a.moved = [...(a.moved ?? []).filter(m => fresh(m.at)), { name: p.series!, to: moved[0].to, at: new Date().toISOString() }];
    }
    saveTree(t, by);
    await Promise.all(retirements);
    for (const m of moved) {
      const taskInst = t.series[m.id].single ? instances(m.id)[0] : undefined;
      if (taskInst && !taskInst.hole && taskInst.label !== t.series[m.id].name) {
        await inOrder(m.id, () => renameInstance(taskInst, t.series[m.id].name, { internal: true }));
      }
      for (const i of instances(m.id)) i.append(by, 'move', { from: m.from, to: m.to });
    }
    return send(res, 200, 'ok');
  }
  if (kind === 'series' && !action && (req.method === 'PUT' || !id && req.method === 'POST')
    && ['weights', 'routing', 'stakes'].some(k => Object.hasOwn(payload ?? {}, k)))
    throw new HttpError(400, 'manage model weights separately through the series routing endpoint');
  if (kind === 'series' && !id && req.method === 'POST') {
    // A series, or a task: a single series named Untitled, until its first prompt or a rename names it, and its one instance.
    const { workspace, name: asked, single, logins, autonomous = false } = payload;
    if (logins !== undefined && typeof payload.autonomous !== 'boolean') throw new HttpError(400, 'series credential selection requires an explicit autonomous boolean; update your client for whole-series consent');
    mustSee(me, t.workspaces[workspace]);
    if (typeof autonomous !== 'boolean' || (autonomous && logins === undefined)) throw new HttpError(400, 'autonomous consent requires an explicit credential selection and a boolean');
    const name = single ? freeName(t, workspace, 'Untitled') : folderName(String(asked ?? ''));
    if (Object.values(t.series).some(s => s.workspace === workspace && s.name === name)) throw new HttpError(409, `${name} exists`);
    const ticks = logins === undefined ? undefined : checkTicks(by, logins, workspace), sid = newId(), at = new Date().toISOString();
    let weights;
    try { weights = creationWeights(t); }
    catch { throw new HttpError(409, 'an admin must repair worker routing before creating a series'); }
    t.series[sid] = { name, workspace, weights, ...(single && { single: true }) };
    mkdirSync(seriesDir(sid));
    saveSeriesSettings(seriesDir(sid), { version: 1, owner: by, epoch: 1, since: at, ...(ticks && { consent: { by, at, workspace, logins: ticks, autonomous } }) });
    ensureSeriesContent(sid);
    saveTree(t);
    try {
      return send(res, 200, { id: sid, ...(single && { instance: createInstance(sid, name, by).id }) });
    } catch (e) {
      delete t.series[sid];
      saveTree(t);
      rmSync(seriesDir(sid), { recursive: true, force: true });
      throw e;
    }
  }
  if (kind === 'series') {
    const s = t.series[id];
    if (!run) mustSee(me, s && t.workspaces[s.workspace]);
    if (action === 'owners' && req.method === 'GET') return send(res, 200, Object.keys(users()).filter(email => {
      const p = asPerson(email);
      return p && canWork(p, t.workspaces[s.workspace]);
    }));
    if (action === 'credentials' && req.method === 'GET') {
      const settings = seriesSettings(seriesDir(id));
      const { schedules, scheduleRevision } = seriesOwnerSchedules(id, s.name);
      return send(res, 200, { owner: settings.owner, epoch: settings.epoch, consent: settings.consent, schedules, scheduleRevision });
    }
    if (action === 'routing' && !other && !rest.length) {
      if (!canManage(me, t.workspaces[s.workspace])) throw new HttpError(403, 'only workspace owners and admins set model weights');
      const view = () => {
        try { return seriesRoute(t, id); }
        catch { throw new HttpError(409, 'an admin must repair the model configurations'); }
      };
      if (req.method === 'GET') return send(res, 200, view());
      if (req.method !== 'PUT') throw new HttpError(405, 'use GET or PUT');
      if (!payload?.weights || typeof payload.revision !== 'string' || Object.keys(payload).length !== 2)
        throw new HttpError(400, 'provide weights and revision');
      const before = view();
      if (payload.revision !== before.revision) throw new HttpError(409, 'series routing changed; read it again');
      try { probabilities(payload.weights, before.configs); }
      catch { throw new HttpError(400, 'use nonnegative weights for configured models with a positive total'); }
      if (JSON.stringify(payload.weights) === JSON.stringify(before.weights)) return send(res, 200, before);
      s.weights = payload.weights;
      saveTree(t, by);
      return send(res, 200, view());
    }
    if (['owner', 'credentials'].includes(action) && req.method === 'PUT') return inOrder(id, async () => {
      recheckRequest(req);
      const { ws, who } = mustUnarchived(by, id, me), settings = seriesSettings(seriesDir(id)), at = new Date().toISOString();
      const closingInst = instances(id).find(i => i.closing);
      if (closingInst) throw new HttpError(409, `${closingInst.label} is closing; wait and try again`);
      if (action === 'owner') {
        if (settings.owner !== by && !canManage(who, ws)) throw new HttpError(403, 'only the current series owner or a workspace manager transfers ownership');
        if ('logins' in payload || 'autonomous' in payload || 'consent' in payload) throw new HttpError(400, 'a transfer never grants credential consent; the new owner selects credentials separately');
        const to = typeof payload.owner === 'string' ? payload.owner.toLowerCase() : '', p = asPerson(to);
        if (!p || !canWork(p, ws)) throw new HttpError(400, 'the owner must be enabled and an owner or member of the workspace');
        if (to === settings.owner) throw new HttpError(409, `${to} already owns this series`);
        await changeAuthority(id, { version: 1, owner: to, epoch: settings.epoch + 1, since: at }, by);
        return send(res, 200, 'ok');
      } else {
        if (settings.owner !== by) throw new HttpError(403, 'only the series owner selects credentials');
        if (!Array.isArray(payload.logins) || typeof payload.autonomous !== 'boolean') throw new HttpError(400, 'select logins explicitly, including [], and an autonomous boolean');
        const { schedules, scheduleRevision } = seriesOwnerSchedules(id, tree().series[id].name);
        if (payload.autonomous && schedules.length > 0 && (payload.expectedEpoch !== settings.epoch || payload.expectedSchedules !== scheduleRevision)) {
          return send(res, 409, { error: 'review the current series epoch and pending schedules before enabling autonomous runs', epoch: settings.epoch, schedules, scheduleRevision });
        }
        if (payload.expectedEpoch !== undefined && payload.expectedEpoch !== settings.epoch) {
          return send(res, 409, { error: 'series ownership or settings changed; review updated schedules and save again', epoch: settings.epoch, schedules, scheduleRevision });
        }
        if (payload.autonomous && payload.expectedSchedules !== undefined && payload.expectedSchedules !== scheduleRevision) {
          return send(res, 409, { error: 'pending schedules changed since you reviewed them; review updated schedules and save again', epoch: settings.epoch, schedules, scheduleRevision });
        }
        const was = settings.consent;
        const existingTicks = was && was.by === by && was.workspace === tree().series[id].workspace ? was.logins : undefined;
        const ticks = checkTicks(by, payload.logins, tree().series[id].workspace, existingTicks);
        const removed = !!was && (was.logins.some(l => !ticks.includes(l)) || (was.autonomous && !payload.autonomous));
        const next = { ...settings, epoch: settings.epoch + (removed ? 1 : 0), since: removed ? at : settings.since, consent: { by, at, workspace: tree().series[id].workspace, logins: ticks, autonomous: payload.autonomous } };
        if (removed) await changeAuthority(id, next, by);
        else saveSeriesSettings(seriesDir(id), next);
        act(by, { op: 'credentials', series: id, epoch: next.epoch, autonomous: payload.autonomous, logins: ticks, ...(payload.autonomous && schedules.length ? { adoptedSchedules: schedules.map(k => k.id), scheduleRevision } : {}) });
        return send(res, 200, { ok: true, epoch: next.epoch, schedules, scheduleRevision });
      }
    });
    if (['owner', 'credentials', 'owners'].includes(action)) throw new HttpError(405, 'GET owners or credentials, or PUT owner or credentials');
    if (action === 'promote') {
      if (req.method !== 'POST') throw new HttpError(405, 'POST only');
      // A task made a series, as it is, under a name of its own, its one instance the series' first.
      mustSteer(me, id, 'promote this task', t);
      if (!s.single) throw new HttpError(400, `${s.name} is a series already`);
      if (instances(id)[0].hole) throw new HttpError(409, `${s.name} was deleted`);
      const name = folderName(String(payload.name ?? ''));
      if (name !== s.name && Object.values(t.series).some(x => x.workspace === s.workspace && x.name === name)) throw new HttpError(409, `${name} exists`);
      s.name = name;
      delete s.single;
      saveTree(t);
      instances(id)[0].append(by, 'promote', { series: name });
      return send(res, 200, 'ok');
    }
    // A series or task takes comments even if nothing is running. Their attachments stay in the Notes view.
    const book = seriesDir(id);
    if (action === 'files' && req.method === 'GET') {
      const fd = openFile(join(notesDir(book), 'files'), other);
      if (fd === undefined) throw new HttpError(404, 'no such file');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(other)}` });
      return sendStream(createReadStream('', { fd }), res);
    }
    if (action === 'attach' && req.method === 'POST') {
      mustKeepNotes(id, s);
      const tmp = join(tmpDir, randomUUID());
      try {
        await pipeline(req, capped, createWriteStream(tmp));
        recheckRequest(req);
        mustUnarchived(by, id, me, !!run);
        mustKeepNotes(id);
        return send(res, 200, { file: keep(notesDir(book), 'files', url.searchParams.get('name') ?? 'file', tmp) });
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    if (action === 'notes' && req.method === 'GET') return send(res, 200, seriesConversation(id).notes.filter(n => !n.anchor));
    if (action === 'notes' && req.method === 'POST') {
      mustKeepNotes(id, s);
      const { text, files = [], request } = payload;
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'a note has text');
      if (!Array.isArray(files)) throw new HttpError(400, 'files is an array');
      if (request !== undefined && typeof request !== 'boolean') throw new HttpError(400, 'request must be true or false');
      const settings = seriesSettings(book);
      if (request && !run && by === settings.owner) throw new HttpError(400, 'only a collaborator or run asks the series owner to decide');
      for (const f of files) {
        const fd = typeof f === 'string' && /^files\/[^./][^/]*$/.test(f) ? openFile(notesDir(book), f) : undefined;
        if (fd === undefined) throw new HttpError(400, `no attachment ${f}`);
        closeSync(fd);
      }
      const noteAuth = !run && !request && settings.owner && by === settings.owner
        && settings.consent?.by === settings.owner && settings.consent.workspace === s.workspace
        ? { owner: settings.owner, epoch: settings.epoch, workspace: s.workspace }
        : undefined;
      const e = post({ op: 'note', book, by, text, files, request, run, authority: noteAuth });
      noted(id);
      return send(res, 200, run ? `noted n${e.seq} on ${named(t, id)}, which its runs read` : { id: `n${e.seq}` });
    }
    if (req.method === 'POST' && (!action || action === 'instances') && !other && !rest.length) {
      return inOrder(id, async () => {
        recheckRequest(req);
        mustUnarchived(by, id, me);
        mustOwnSeries(me, id, 'start a new instance');
        const live = tree().series[id];
        if (live?.single) throw new HttpError(400, `${live.name} is a task with one instance; promote it before creating more periods`);
        if ('logins' in payload) throw new HttpError(410, 'instance credentials were removed; only the owner selects the series credentials');
        return send(res, 200, { id: startWith(id, String(payload.label ?? ''), by, payload.quiet ? [] : [{ from: by }]).id });
      });
    }
    if (action || other || rest.length) throw new HttpError(404, 'not found');
    if (s.single) throw new HttpError(400, `${s.name} is a task with one instance; promote it before creating more periods`);
    if (req.method !== 'PUT') throw new HttpError(405, 'PUT, or POST a new instance');
    mustSteer(me, id, 'change this series', t);
    const change = payload;
    if (['owner', 'consent', 'epoch', 'autonomous'].some(k => k in change)) throw new HttpError(400, 'use the explicit series owner and credentials endpoints');
    if (change.name !== undefined && change.name !== s.name) {
      const name = folderName(String(change.name));
      if (Object.values(t.series).some(x => x.workspace === s.workspace && x.name === name)) throw new HttpError(409, `${name} exists`);
      s.name = name;
    }
    const runningHere = change.archived ? activeInSeries(id)[0] : undefined;
    if (runningHere) throw new HttpError(409, `${named(t, id)}/${runningHere.inst.label} is running: archive ${s.name} once its run ends, or interrupt it first`);
    const closing = change.archived && instances(id).find(i => i.closing);
    if (closing) throw new HttpError(409, `${named(t, id)}/${closing.label} is closing: archive ${s.name} once it finishes`);
    if (change.archived !== undefined) s.archived = !!change.archived;
    if (change.archived) {
      cancelWakes([id, ...labels(id).map(l => l.id)]);
      cancelPendingOom(instances(id), by);
    }
    saveTree(t);
    if (change.archived === false) for (const i of instances(id)) kick(i);
    return send(res, 200, 'ok');
  }
  if (kind === 'wakes') {
    // People and runs set wakes, one-off, weekly or monthly, each with a short text if they like, edit/pause them (PATCH), and cancel
    // them (DELETE): PUT names the target, an open instance (which the wake continues) or a series (which starts a new instance, unnamed
    // or with an optional legacy label); PATCH and DELETE name the wake ID. A run wakes only in its own series.
    if (!run) recheckRequest(req);
    if (['PATCH', 'PUT'].includes(req.method!) && (!payload || typeof payload !== 'object' || Array.isArray(payload)))
      throw new HttpError(400, 'request body must be a JSON object');
    const existing = ['DELETE', 'PATCH'].includes(req.method!) ? wakes().pending[id] : undefined;
    if (['DELETE', 'PATCH'].includes(req.method!) && !existing) throw new HttpError(404, 'no such wake pending');
    const to = existing?.target ?? id, sid = t.series[to] ? to : instance(to).seriesId;
    if (!run) mustWork(me, t.workspaces[t.series[sid].workspace]);
    else if (t.series[sid].workspace !== t.series[run.inst.seriesId].workspace) {
      const canRead = reads(t, t.series[run.inst.seriesId].workspace).includes(t.series[sid].workspace);
      if (['DELETE', 'PATCH'].includes(req.method!) && !canRead) throw new HttpError(404, 'no such wake pending');
      throw new HttpError(403, canRead ? `${named(t, sid)} is in another workspace: you can read it, not wake it` : 'that is in another workspace: you can read it if it lets you, not wake it');
    } else if (sid !== run.inst.seriesId) {
      if (req.method === 'DELETE') throw new HttpError(403, 'runs can only cancel wakes in their own series');
      if (req.method === 'PATCH') throw new HttpError(403, 'runs can only edit wakes in their own series');
      throw new HttpError(403, `${named(t, sid)} is another series: runs can only wake their own series`);
    }
    const wakeUsage = 'PUT {"at", "label" for a series, "days", "monthly", "times", "tz", "text"}, PATCH, or DELETE; at is now, next (with days/monthly and times), +<n>m|h|d, or a date and time such as 2026-09-14T07:00+08:00';
    const parseAtMs = (raw: unknown): number => {
      const w = String(raw ?? '').trim();
      if (!w) return NaN;
      if (w === 'now') return Date.now();
      if (/^\+\d+[mhd]$/.test(w)) return Date.now() + Number(w.slice(1, -1)) * { m: 60e3, h: 3600e3, d: 86400e3 }[w.at(-1) as 'm'];
      return Date.parse(w);
    };
    const checkPromote = (targetId: string, promote: unknown) => {
      if (!t.series[targetId]?.single) return false;
      if (promote !== true) throw new HttpError(400, `${t.series[targetId].name} is a task, with one instance: wake that`);
      if (run) throw new HttpError(403, 'runs cannot promote a task to a series');
      mustSteer(me, targetId, 'promote this task', t);
      if (instances(targetId)[0]?.hole) throw new HttpError(409, `${t.series[targetId].name} was deleted`);
      return true;
    };
    const doPromote = (targetId: string) => {
      const s = t.series[targetId];
      if (!s?.single) return;
      delete s.single;
      saveTree(t);
      instances(targetId)[0]?.append(by, 'promote', { series: s.name });
    };
    const validateCheck = (check: unknown) => {
      if (typeof check !== 'string' || check.length > 500 || !/^working\/[^\\\x00-\x1f\x7f]+\.(py|ts)$/.test(check)
        || check.split('/').some(p => !p || p === '.' || p === '..'))
        throw new HttpError(400, 'check: name one .py or .ts file under working/');
      return check;
    };
    const validateDeadline = (deadline: unknown, hasCheck: boolean, atMs: number) => {
      const until = typeof deadline === 'string' && /^\d{4}-\d{2}-\d{2}T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(deadline) ? Date.parse(deadline) : NaN;
      if (!hasCheck || !Number.isFinite(until) || until <= atMs)
        throw new HttpError(400, 'deadline: a timestamp with its offset, after the scheduled wake and only with a check');
      return new Date(until).toISOString();
    };
    const validateInt = (val: unknown, hasCheck: boolean, min: number, max: number, msg: string) => {
      const n = typeof val === 'number' ? val : typeof val === 'string' && /^\d+$/.test(val) ? Number(val) : NaN;
      if (!hasCheck || !Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, msg);
      return n;
    };
    if (req.method === 'DELETE') {
      if (!t.series[to] && instance(to).closing) throw new HttpError(409, `${instance(to).label} is closing; wait and try again`);
      const owner = seriesSettings(seriesDir(sid)).owner;
      const mayCancel = run
        ? run.runner === owner && !!run.authority.autonomous && sameAuthority(run.inst, run.authority)
        : by === owner || canManage(me, t.workspaces[t.series[sid].workspace]);
      const ownRequest = !!existing!.request && (run ? existing!.inst === run.inst.id : !existing!.inst && existing!.from === by);
      if (!mayCancel && !ownRequest) throw new HttpError(403, 'only the series owner, a workspace manager, or its authorized autonomous run cancels this schedule');
      // A person's cancellation is theirs in the system's log; a run's is recorded there too, with the wake, its instance and run.
      if (run) act('agent', { method: 'DELETE', path: url.pathname, wake: existing, inst: run.inst.id, run: run.n });
      if (!run && !t.series[to] && by === owner) see(by, to, logHeadSeq(instance(to).log));
      return void (cancelWake(id), send(res, 200, 'ok'));
    }
    if (req.method === 'PATCH') {
      const owner = seriesSettings(seriesDir(sid)).owner;
      const ws = t.workspaces[t.series[sid].workspace];
      const keys = Object.keys(payload);
      const pauseOnly = keys.length === 1 && payload.paused === true;
      if (run) {
        if (!sameAuthority(run.inst, run.authority) || run.runner !== owner || !run.authority.autonomous || existing!.inst !== run.inst.id)
          throw new HttpError(403, 'runs can only edit wakes they set on their own instance with autonomous series authority');
      } else if (existing!.request) {
        const isRequester = !existing!.inst && existing!.from === by;
        const canPause = by === owner || canManage(me, ws);
        if (!isRequester && !(canPause && pauseOnly))
          throw new HttpError(403, 'only the requester edits or resumes this wake request; the series owner or a workspace manager can only pause it');
      } else {
        const isOwner = by === owner;
        const isManager = canManage(me, ws);
        if (!isOwner && !(isManager && pauseOnly))
          throw new HttpError(403, 'only the series owner edits or resumes this schedule; a workspace manager can only pause it');
      }
      if (archived(t, sid)) throw new HttpError(409, `${named(t, sid)} is archived`);
      if (!t.series[existing!.target]) {
        const curInst = (() => { try { return instance(existing!.target); } catch { return undefined; } })();
        if (curInst?.closing) throw new HttpError(409, `${curInst.label} is closing; wait and try again`);
      }
      let nextTarget = existing!.target;
      let shouldPromote = false;
      if ('target' in payload && payload.target !== undefined) {
        if (typeof payload.target !== 'string' || !payload.target) throw new HttpError(400, 'target: series id or open instance id in the same series');
        const cand = payload.target;
        if (run && cand !== sid && cand !== run.inst.id)
          throw new HttpError(403, 'runs can only target their own series or their own instance');
        if (cand === sid) {
          shouldPromote = checkPromote(cand, payload.promote);
          nextTarget = cand;
        } else {
          let ti: Instance;
          try { ti = instance(cand); } catch { throw new HttpError(400, 'target: unknown instance in this series'); }
          if (ti.seriesId !== sid || ti.hole) throw new HttpError(403, 'target must belong to the same series');
          if (cand !== existing!.target && ti.doc.status !== 'open')
            throw new HttpError(409, `${ti.label} is ${ti.doc.status}: to record an outcome on a closed instance, use rf outcome (or Outcome… on its page)`);
          nextTarget = cand;
        }
      }
      let nextLabel = existing!.label;
      const explicitLabel = 'label' in payload;
      if (explicitLabel) {
        if (payload.label === null || payload.label === '') nextLabel = undefined;
        else if (!t.series[nextTarget]) throw new HttpError(400, 'label is only valid when targeting a series');
        else nextLabel = folderName(String(payload.label));
      } else if (!t.series[nextTarget]) {
        nextLabel = undefined;
      }
      let nextDays = existing!.days;
      let nextMonthly = existing!.monthly;
      let nextTimes = existing!.times;
      let nextTz = existing!.tz;
      if ('days' in payload) {
        nextDays = payload.days === null || payload.days === '' || (Array.isArray(payload.days) && !payload.days.length)
          ? undefined
          : parseDays(payload.days);
      }
      if ('monthly' in payload) {
        nextMonthly = payload.monthly === null ? undefined : parseMonthly(payload.monthly);
      }
      if (nextDays?.length && nextMonthly) throw new HttpError(400, 'choose either weekly days or monthly recurrence, not both');
      if ('times' in payload) {
        nextTimes = payload.times === null || (Array.isArray(payload.times) && !payload.times.length)
          ? undefined
          : parseTimes(payload.times);
      }
      if ('tz' in payload) {
        nextTz = payload.tz === null || payload.tz === '' ? undefined : validateTz(payload.tz);
      }
      const nowRecurring = isRecurring({ days: nextDays, monthly: nextMonthly });
      if (nextTimes?.length && !nowRecurring) {
        if ('times' in payload && payload.times !== null) throw new HttpError(400, 'times requires weekly days or monthly recurrence');
        nextTimes = undefined;
      }
      const recurrenceChanged = 'days' in payload || 'monthly' in payload || 'times' in payload || 'tz' in payload;
      const rawAt = typeof payload.at === 'string' ? payload.at.trim() : '';
      let nextAt = existing!.at;
      let explicitAt = false;
      let autoScheduled = false;
      if ('at' in payload && payload.at !== undefined) {
        if (payload.at === null || payload.at === '' || payload.at === 'next') {
          if (!nowRecurring) throw new HttpError(400, 'at is required for a one-off wake');
          const computed = nextOccurrence(new Date(), { days: nextDays, monthly: nextMonthly, times: nextTimes, tz: nextTz, at: existing!.at }, false);
          if (!computed) throw new HttpError(400, 'could not compute next occurrence');
          nextAt = computed.toISOString();
          autoScheduled = true;
        } else {
          const parsedMs = parseAtMs(payload.at);
          if (Number.isNaN(parsedMs)) throw new HttpError(400, 'at is now, +<n>m|h|d, or a date and time such as 2026-09-14T07:00+08:00');
          explicitAt = true;
          const first = new Date(parsedMs);
          if (nextDays?.length && !nextTimes?.length) {
            weekly(nextDays, first, nextLabel, nextTz);
            nextAt = first.toISOString();
          } else if (nowRecurring) {
            const snapped = nextOccurrence(first, { days: nextDays, monthly: nextMonthly, times: nextTimes, tz: nextTz, at: first.toISOString() }, true);
            if (!snapped) throw new HttpError(400, 'could not compute next occurrence');
            nextAt = snapped.toISOString();
          } else {
            nextAt = first.toISOString();
          }
        }
      } else if (recurrenceChanged && nowRecurring) {
        const computed = nextOccurrence(new Date(), { days: nextDays, monthly: nextMonthly, times: nextTimes, tz: nextTz, at: existing!.at }, false);
        if (computed) {
          nextAt = computed.toISOString();
          autoScheduled = true;
        }
      }
      let nextPaused = existing!.paused;
      if ('paused' in payload) {
        if (typeof payload.paused !== 'boolean') throw new HttpError(400, 'paused must be a boolean');
        nextPaused = payload.paused || undefined;
        if (existing!.paused && !payload.paused && !explicitAt && nowRecurring) {
          const resumed = resumeSchedule({ at: nextAt, days: nextDays, monthly: nextMonthly, times: nextTimes, tz: nextTz, label: nextLabel });
          if (resumed.at !== nextAt) {
            nextAt = resumed.at;
            autoScheduled = true;
          }
        }
      }
      if (explicitLabel && !explicitAt && nextDays?.length && !nextTimes?.length) {
        weekly(nextDays, new Date(nextAt), nextLabel, nextTz);
      } else if (!explicitLabel && autoScheduled && nextDays?.length && nextLabel !== undefined) {
        nextLabel = stepWeeklyLabel(nextLabel, existing!.at, nextAt, nextDays, existing!.tz, nextTz);
      }
      let nextText = existing!.text;
      if ('text' in payload) {
        if (payload.text === null) nextText = undefined;
        else if (typeof payload.text !== 'string' || payload.text.length > 500) throw new HttpError(400, "a wake's text is a short message, 500 characters at most");
        else nextText = payload.text.trim() || undefined;
      }
      const nowIso = new Date().toISOString();
      const nextImmediate = run || existing!.request
        ? false
        : ('at' in payload || recurrenceChanged)
          ? by === owner && rawAt === 'now' && nextAt <= nowIso
          : nextTarget === existing!.target && Boolean(existing!.immediate && !existing!.inst && existing!.from === owner && nextAt <= nowIso);
      let nextCheck = existing!.check;
      let nextDeadline = existing!.deadline;
      let nextMaxStale = existing!.maxStaleMin;
      let nextBackstop = existing!.backstopHours;
      if ('check' in payload) {
        if (payload.check === null || payload.check === '') {
          nextCheck = undefined;
          nextDeadline = undefined;
          nextMaxStale = undefined;
          nextBackstop = undefined;
        } else {
          nextCheck = validateCheck(payload.check);
          const ownerPerson = owner ? asPerson(owner) : null;
          const effectiveOwner = ownerPerson && !run && by === owner
            ? { ...ownerPerson, groups: ownerPerson.groups.filter(g => me.groups.includes(g)) }
            : ownerPerson;
          const ownerCanCheck = run
            ? run.runner === owner && !!effectiveOwner && can(effectiveOwner, 'wake-check')
            : by === owner && !!effectiveOwner && can(effectiveOwner, 'wake-check');
          if (existing!.request || nextImmediate || !ownerCanCheck)
            throw new HttpError(403, 'a wake check needs a scheduled wake of your own series, autonomous consent, and the wake-check capability');
        }
      }
      if (nextCheck && nextImmediate)
        throw new HttpError(403, 'a wake check needs a scheduled wake of your own series, autonomous consent, and the wake-check capability');
      const nextAtMs = Date.parse(nextAt);
      if ('deadline' in payload) {
        nextDeadline = payload.deadline === null || payload.deadline === '' ? undefined : validateDeadline(payload.deadline, !!nextCheck, nextAtMs);
      } else if (nextDeadline && (!nextCheck || Date.parse(nextDeadline) <= nextAtMs)) {
        nextDeadline = undefined;
      }
      if ('maxStaleMin' in payload) {
        nextMaxStale = payload.maxStaleMin === null ? undefined : validateInt(payload.maxStaleMin, !!nextCheck, 1, 10_080, 'maxStaleMin: an integer from 1 to 10080 minutes, and only with a check');
      }
      if ('backstopHours' in payload) {
        nextBackstop = payload.backstopHours === null ? undefined : validateInt(payload.backstopHours, !!nextCheck, 1, 168, 'backstopHours: an integer from 1 to 168 hours, and only with a check');
      }
      const resetDeadlines = explicitAt || recurrenceChanged || nextTarget !== existing!.target || 'check' in payload || 'deadline' in payload;
      const keepRollover = Boolean(existing!.rollover && nextTarget === existing!.target && nowRecurring);
      if (!t.series[nextTarget]) {
        let ti: Instance;
        try { ti = instance(nextTarget); } catch { throw new HttpError(409, 'target instance is missing: target the series or an open instance'); }
        if (ti.closing) throw new HttpError(409, `${ti.label} is closing; wait and try again`);
        if (ti.hole || (ti.doc.status !== 'open' && !keepRollover))
          throw new HttpError(409, `${ti.label} is ${ti.doc.status}: target the series or an open instance, or keep it recurring to roll over`);
      }
      const keepSkips = Boolean(nextCheck && nextCheck === existing!.check && nextTarget === existing!.target && !('check' in payload && !payload.check));
      const ownerEdit = !run && by === owner && !existing!.request && !pauseOnly;
      const nextFrom = run
        ? `${named(t, run.inst.seriesId)}/${run.inst.label}`
        : ownerEdit ? by : existing!.from;
      const nextInst = run ? run.inst.id : ownerEdit ? undefined : existing!.inst;
      const nextSourceRun = run ? run.n : ownerEdit ? undefined : existing!.sourceRun;
      const updatedWake: Wake = {
        target: nextTarget,
        at: nextAt,
        from: nextFrom,
        ...(existing!.request !== undefined && { request: existing!.request }),
        ...(nextInst && { inst: nextInst }),
        ...(nextSourceRun !== undefined && { sourceRun: nextSourceRun }),
        ...(nextImmediate && { immediate: true }),
        ...(nextLabel !== undefined && { label: nextLabel }),
        ...(nextDays?.length && { days: nextDays }),
        ...(nextMonthly && { monthly: nextMonthly }),
        ...(nextTimes?.length && { times: nextTimes }),
        ...(nextTz && { tz: nextTz }),
        ...(nextPaused && { paused: true }),
        ...(keepRollover && { rollover: true }),
        ...(nextText && { text: nextText }),
        ...(nextCheck && { check: nextCheck }),
        ...(nextDeadline && { deadline: nextDeadline }),
        ...(nextMaxStale !== undefined && { maxStaleMin: nextMaxStale }),
        ...(nextBackstop !== undefined && { backstopHours: nextBackstop }),
        ...(!resetDeadlines && existing!.deadlineTarget && { deadlineTarget: existing!.deadlineTarget }),
        ...(!resetDeadlines && existing!.deadlineLabel && { deadlineLabel: existing!.deadlineLabel }),
        ...(keepSkips && existing!.skipCount && { skipCount: existing!.skipCount, skipSince: existing!.skipSince, lastSkipAt: existing!.lastSkipAt, lastSkipMessage: existing!.lastSkipMessage }),
      };
      const updated = updateWake(id, () => updatedWake);
      if (shouldPromote) doPromote(sid);
      if (run) act('agent', { method: 'PATCH', path: url.pathname, wake: wakes().pending[id], inst: run.inst.id, run: run.n });
      return send(res, 200, updated);
    }
    if (req.method !== 'PUT') throw new HttpError(400, wakeUsage);
    const shouldPromote = checkPromote(to, payload.promote);
    const { at: when, label, days, monthly, times, tz, paused, text, check, deadline, maxStaleMin, backstopHours } = payload;
    const parsedDays = days !== undefined && days !== null && days !== '' && !(Array.isArray(days) && !days.length) ? parseDays(days) : undefined;
    const parsedMonthly = monthly !== undefined && monthly !== null ? parseMonthly(monthly) : undefined;
    if (parsedDays?.length && parsedMonthly) throw new HttpError(400, 'choose either weekly days or monthly recurrence, not both');
    const parsedTimes = times !== undefined && times !== null && !(Array.isArray(times) && !times.length) ? parseTimes(times) : undefined;
    const parsedTz = tz !== undefined && tz !== null && tz !== '' ? validateTz(tz) : undefined;
    if (paused !== undefined && typeof paused !== 'boolean') throw new HttpError(400, 'paused must be a boolean');
    const recurring = isRecurring({ days: parsedDays, monthly: parsedMonthly });
    if (parsedTimes?.length && !recurring) throw new HttpError(400, 'times requires weekly days or monthly recurrence');
    const starts = t.series[to] && label !== undefined && label !== null && String(label).trim() !== '' ? folderName(String(label)) : undefined;
    let first: Date;
    const rawWhen = when === undefined || when === null ? '' : String(when).trim();
    if (!rawWhen || rawWhen === 'next') {
      if (!recurring || !parsedTimes?.length) throw new HttpError(400, wakeUsage);
      const computed = nextOccurrence(new Date(), { days: parsedDays, monthly: parsedMonthly, times: parsedTimes, tz: parsedTz }, false);
      if (!computed) throw new HttpError(400, 'could not compute next occurrence');
      first = computed;
    } else {
      const at = parseAtMs(rawWhen);
      if (Number.isNaN(at)) throw new HttpError(400, wakeUsage);
      first = new Date(at);
      if (parsedDays?.length && !parsedTimes?.length && !parsedMonthly) {
        weekly(parsedDays, first, starts, parsedTz);
      } else if (recurring) {
        const snapped = nextOccurrence(first, { days: parsedDays, monthly: parsedMonthly, times: parsedTimes, tz: parsedTz, at: first.toISOString() }, true);
        if (!snapped) throw new HttpError(400, 'could not compute next occurrence');
        first = snapped;
      }
    }
    if (text != null && (typeof text !== 'string' || text.length > 500)) throw new HttpError(400, "a wake's text is a short message, 500 characters at most");
    const parsedCheck = check !== undefined ? validateCheck(check) : undefined;
    const parsedDeadline = deadline !== undefined ? validateDeadline(deadline, !!parsedCheck, first.getTime()) : undefined;
    const parsedMaxStale = maxStaleMin !== undefined ? validateInt(maxStaleMin, !!parsedCheck, 1, 10_080, 'maxStaleMin: an integer from 1 to 10080 minutes, and only with a check') : undefined;
    const parsedBackstop = backstopHours !== undefined ? validateInt(backstopHours, !!parsedCheck, 1, 168, 'backstopHours: an integer from 1 to 168 hours, and only with a check') : undefined;
    if (archived(t, sid)) throw new HttpError(409, `${named(t, sid)} is archived`);
    if (!t.series[to] && instance(to).closing) throw new HttpError(409, `${instance(to).label} is closing; wait and try again`);
    if (!t.series[to] && instance(to).doc.status !== 'open') throw new HttpError(409, `${instance(to).label} is ${instance(to).doc.status}: to record an outcome on a closed instance, use rf outcome (or Outcome… on its page)`);
    if (!run && parsedCheck && !can(me, 'wake-check'))
      throw new HttpError(403, 'a wake check needs a scheduled wake of your own series, autonomous consent, and the wake-check capability');
    const created = setWake(to, {
      at: first.toISOString(), from: run ? `${named(t, run.inst.seriesId)}/${run.inst.label}` : by, ...(run && { inst: run.inst.id }),
      ...(starts && { label: starts }), ...(parsedDays?.length && { days: parsedDays }),
      ...(parsedMonthly && { monthly: parsedMonthly }), ...(parsedTimes?.length && { times: parsedTimes }),
      ...(parsedTz && { tz: parsedTz }), ...(paused && { paused: true }), ...(text?.trim() && { text: text.trim() }),
      ...(parsedCheck && { check: parsedCheck }), ...(parsedDeadline && { deadline: parsedDeadline }),
      ...(parsedMaxStale !== undefined && { maxStaleMin: parsedMaxStale }),
      ...(parsedBackstop !== undefined && { backstopHours: parsedBackstop }),
    }, run ? undefined : me);
    if (shouldPromote) doPromote(to);
    if (run) act('agent', { method: 'PUT', path: url.pathname, wake: wakes().pending[created.id], inst: run.inst.id, run: run.n });
    if (!run && !t.series[to] && by === seriesSettings(seriesDir(sid)).owner) see(by, to, logHeadSeq(instance(to).log));
    return send(res, 200, created);
  }
  // Only the current owner starts a request. Its provenance stays a note beside that owner's explicit act.
  if (kind === 'requests') {
    const r = wakes().requests[id];
    if (!r) throw new HttpError(404, `no request ${id}`);
    mustWork(me, t.workspaces[t.series[r.series].workspace]);
    if (req.method === 'POST') {
      return inOrder(r.series, async () => {
        recheckRequest(req);
        mustUnarchived(by, r.series, me);
        const { settings, workspace } = mustOwnSeries(me, r.series, 'start requests');
        if (!wakes().requests[id]) throw new HttpError(404, `no request ${id}`);
        if ('logins' in payload) throw new HttpError(410, 'request credentials were removed; the owner selects the series credentials separately');
        if (!settings.consent || settings.consent.by !== by || settings.consent.workspace !== workspace) throw new HttpError(403, 'the owner must explicitly select series credentials first, including an empty selection');
        let targetInst: Instance | undefined;
        if (r.target) {
          targetInst = instance(r.target);
          if (targetInst.hole) throw new HttpError(409, `${targetInst.label} was deleted`);
          if (targetInst.doc.status !== 'open' || targetInst.closing) throw new HttpError(409, `${targetInst.label} is ${targetInst.closing ? 'closing: try again once it finishes' : targetInst.doc.status}`);
        }
        const quiet = !!payload.quiet, provenance = { from: r.from, text: r.text, inst: r.inst, note: true, quiet };
        const inst = targetInst ? wakeWith(targetInst, [provenance, { from: by, quiet }])
          : startWith(r.series, r.label, by, [provenance, { from: by, quiet }]);
        dropRequest(id, by, 'started');
        see(by, inst.id, logHeadSeq(inst.log));
        if (r.target) res.setHeader('X-RF-Woke', '1');
        return send(res, 200, { id: inst.id });
      });
    }
    if (req.method !== 'DELETE') throw new HttpError(405, 'POST to start it, or DELETE');
    const settings = seriesSettings(seriesDir(r.series)), ws = t.workspaces[t.series[r.series].workspace];
    if (by !== settings.owner && !canManage(me, ws) && r.from !== by)
      throw new HttpError(403, 'only the series owner, a workspace manager, or the requester dismisses a request');
    dropRequest(id, by, 'dismissed');
    return send(res, 200, 'ok');
  }
  if (kind !== 'instances') throw new HttpError(404, 'not found');
  const inst = instance(id);
  if (!run) mustSee(me, t.workspaces[t.series[inst.seriesId].workspace]);
  if (action === 'close' && req.method === 'GET' && !run) {
    const { who, now } = mustUnarchived(by, inst.seriesId, recheckRequest(req) ?? me);
    const { settings } = mustOwnSeries(who, inst.seriesId, 'close it, making it the record', now);
    if (inst.doc.status !== 'open' || inst.closing) throw new HttpError(409, `instance is ${inst.closing ? 'closing' : inst.doc.status}`);
    return send(res, 200, closePlan(inst, now, who, settings));
  }
  // Each entry's standing, by its seq, a note's entry saying note too; and whether a comment of yours would start a run now.
  if (!action) {
    const items = inst.doc.items;
    const itemSums = Object.fromEntries(await Promise.all(items.filter(i => i.file).map(async i => [i.id, await sha256(inst, i.file!)])));
    const prev = await previous(inst, items, itemSums);
    let liveMe = me;
    if (run) {
      if (running(run.token) !== run) throw new HttpError(401, 'run ended');
    } else {
      liveMe = recheckRequest(req, true)!;
    }
    const liveTree = treeView(), s = liveTree.series[inst.seriesId];
    if (!s) throw new HttpError(404, 'not found');
    if (!run) mustSee(liveMe, liveTree.workspaces[s.workspace]);
    if (!verifyOnly && url.searchParams.get('peek') !== '1') see(by, inst.id, logHeadSeq(inst.log));
    const mine = active.get(inst.id);
    const openNow = inst.doc.status === 'open';
    const settings = seriesSettings(inst.series()), us = usersView();
    const who = owner(inst, liveTree, settings, us), current = { ...who, workspace: s.workspace };
    const stOf = standingOf(inst), said = new Map(inst.log.flatMap(e => { const st = stOf(e); return st ? [[e.seq, st.word]] : []; }));
    const discussion = seriesConversation(inst.seriesId, undefined, who.epoch);
    const on = discussion.notes.filter(n => n.anchor?.inst === inst.id);
    return sendDetail(run ? undefined : req, res, { delta: true, doc: inst.doc, wakeCheck: wakeCheckStatus(inst), log: inst.log.map(e => said.get(e.seq) === 'note' ? { ...e, note: true } : e), standing: Object.fromEntries(said),
      starts: openNow && Boolean(standing(inst, { seq: inst.log.length + 1, at: '', by, op: 'comment' })?.starts),
      run: runState(inst, mine, by),
      queued: !!queued(inst), owner: who, previous: prev, sums: itemSums,
      waiting: waits(inst, s.workspace, settings).filter(({ e }) => e.op === 'comment').map(({ who, e }) => ({ who, seq: e.seq })),
      decidableProposals: openNow && who.by
        ? inst.log.filter(e => decidable(inst, e, by, current, discussion.notes)).map(e => e.seq) : [],
      answerableAsks: openNow && who.by && by !== who.by
        ? inst.log.filter(e => e.ask === 'question' && askWaitsOn(inst.log, inst.copied, e, current) === by).map(e => e.seq) : [],
      dismissibleAsks: openNow && who.by && by === who.by
        ? inst.log.filter(e => dismissible(inst, e, by, current)).map(e => e.seq) : [],
      noteStates: Object.fromEntries(on.map(n => [n.id, { op: n.settled?.op ?? 'open', ...(n.settled && { text: n.settled.text }), ...(n.request && { request: true }), ...(n.proposal && { proposal: n.proposal }) }])),
      noteNotices: openNow && !archived(liveTree, inst.seriesId) ? notices(on, discussion.dismissed, by, who.by, s.name).filter(n => n.kind === 'open') : [],
      held: [...new Set(inst.log.filter(e => e.op === 'expired').map(e => e.login as string))].filter(l => held(inst, l, who.by, true, liveTree, settings, us)),
      summary: { ...summary(inst, liveMe, s.workspace, undefined, settings), seriesNotes: { notes: discussion.notes.filter(n => !n.anchor).length,
        noteNotices: archived(liveTree, inst.seriesId) ? [] : notices(discussion.notes, discussion.dismissed, by, settings.owner, s.name) } } });
  }
  if (action === 'delta' && req.method === 'GET' && !run) {
    const afterParam = url.searchParams.get('afterCount');
    const afterCount = afterParam !== null && /^\d+$/.test(afterParam) ? Number(afterParam) : -1;
    const docRevParam = url.searchParams.get('docRev');
    const docRev = docRevParam !== null && /^\d+$/.test(docRevParam) ? Number(docRevParam) : NaN;
    if (afterCount < 0 || afterCount > inst.log.length || inst.hole || inst.doc.status === 'deleted') {
      return send(res, 200, { reset: true });
    }
    const docRevBefore = inst.doc.rev, logLenBefore = inst.log.length;
    const rawPre = inst.log.slice(afterCount);
    if (rawPre.some(e => e.op === 'authority' || e.op === 'duplicate' || e.op === 'delete' || e.op === 'close')) {
      return send(res, 200, { reset: true });
    }
    const prevLabelParam = url.searchParams.get('prevLabel');
    const prevChangedBefore = prevLabelParam !== null && prevLabelParam !== (closedBefore(inst).at(-1)?.label ?? '');
    const filesMayHaveChanged = docRev !== docRevBefore || prevChangedBefore || active.has(inst.id)
      || rawPre.some(e => e.op === 'done' || e.op === 'commit' || e.op === 'point' || e.op === 'upload');
    let itemSums: Record<string, string | undefined> | undefined;
    let prev: Awaited<ReturnType<typeof previous>> | undefined;
    if (filesMayHaveChanged) {
      const items = inst.doc.items;
      itemSums = Object.fromEntries(await Promise.all(items.filter(i => i.file).map(async i => [i.id, await sha256(inst, i.file!)])));
      prev = await previous(inst, items, itemSums);
    }
    // Re-validate visibility and state synchronously after disk I/O with no further awaits.
    const liveMe = recheckRequest(req, true)!;
    const liveTree = treeView(), s = liveTree.series[inst.seriesId];
    if (!s) throw new HttpError(404, 'not found');
    mustSee(liveMe, liveTree.workspaces[s.workspace]);
    if (afterCount > inst.log.length || inst.hole || inst.doc.status === 'deleted' || inst.doc.rev !== docRevBefore) {
      return send(res, 200, { reset: true });
    }
    const rawNew = inst.log.slice(afterCount);
    if (inst.log.length !== logLenBefore) {
      const concurrent = rawNew.slice(logLenBefore - afterCount);
      if (concurrent.some(e => e.op === 'done' || e.op === 'commit' || e.op === 'point' || e.op === 'upload')) {
        return send(res, 200, { reset: true });
      }
    }
    if (rawNew.some(e => e.op === 'authority' || e.op === 'duplicate' || e.op === 'delete' || e.op === 'close')) {
      return send(res, 200, { reset: true });
    }
    const stOf = standingOf(inst);
    const settings = seriesSettings(inst.series());
    const hasDone = rawNew.some(e => e.op === 'done');
    if (hasDone) {
      const ix = logIndex(inst.log);
      if (inst.doc.status !== 'open' || (ix.byOp.get('authority')?.length ?? 0) > 0) {
        return send(res, 200, { reset: true });
      }
      const dones = ix.byOp.get('done') ?? [];
      const prevSeen = Math.max((dones.findLast(e => e.seq <= afterCount)?.seen as number | undefined) ?? 0, inst.copied);
      const newSeen = Math.max((dones.at(-1)?.seen as number | undefined) ?? 0, inst.copied);
      if (newSeen > prevSeen) {
        for (let k = Math.max(0, prevSeen); k < Math.min(inst.log.length, afterCount); k++) {
          const e = inst.log[k];
          if (e.op === 'corrected' || e.op === 'said') continue;
          if (e.seq > newSeen) break;
          if ((e.op === 'wake'
            || (['upload', 'comment', 'signoff', 'reject'].includes(e.op) && (isPerson(e) || !!e.note))
            || (e.op === 'dismiss' && (isPerson(e) || !!e.note) && (e.authorityEpoch !== settings.epoch || e.by !== settings.owner || !!e.informs || !!e.note))) && !stOf(e)) {
            return send(res, 200, { reset: true });
          }
        }
      }
    }
    const docChanged = docRev !== inst.doc.rev;
    if (!verifyOnly && url.searchParams.get('peek') !== '1' && inst.log.length) see(by, inst.id, logHeadSeq(inst.log));
    const mine = active.get(inst.id);
    const openNow = inst.doc.status === 'open';
    const us = usersView();
    const who = owner(inst, liveTree, settings, us), current = { ...who, workspace: s.workspace };
    const standingDelta = Object.fromEntries(rawNew.flatMap(e => { const st = stOf(e); return st ? [[e.seq, st.word]] : []; }));
    const entries = rawNew.map(e => standingDelta[e.seq] === 'note' ? { ...e, note: true } : e);
    const discussion = seriesConversation(inst.seriesId, undefined, who.epoch);
    const on = discussion.notes.filter(n => n.anchor?.inst === inst.id);
    return send(res, 200, {
      reset: false,
      afterCount,
      entries,
      ...(docChanged && { doc: inst.doc }),
      ...(filesMayHaveChanged && { sums: itemSums, previous: prev }),
      standingDelta,
      wakeCheck: wakeCheckStatus(inst),
      starts: openNow && Boolean(standing(inst, { seq: inst.log.length + 1, at: '', by, op: 'comment' })?.starts),
      run: runState(inst, mine, by),
      queued: !!queued(inst),
      owner: who,
      waiting: waits(inst, s.workspace, settings).filter(({ e }) => e.op === 'comment').map(({ who, e }) => ({ who, seq: e.seq })),
      decidableProposals: openNow && who.by
        ? inst.log.filter(e => decidable(inst, e, by, current, discussion.notes)).map(e => e.seq) : [],
      answerableAsks: openNow && who.by && by !== who.by
        ? inst.log.filter(e => e.ask === 'question' && askWaitsOn(inst.log, inst.copied, e, current) === by).map(e => e.seq) : [],
      dismissibleAsks: openNow && who.by && by === who.by
        ? inst.log.filter(e => dismissible(inst, e, by, current)).map(e => e.seq) : [],
      noteStates: Object.fromEntries(on.map(n => [n.id, { op: n.settled?.op ?? 'open', ...(n.settled && { text: n.settled.text }), ...(n.request && { request: true }), ...(n.proposal && { proposal: n.proposal }) }])),
      noteNotices: openNow && !archived(liveTree, inst.seriesId) ? notices(on, discussion.dismissed, by, who.by, s.name).filter(n => n.kind === 'open') : [],
      held: [...new Set(inst.log.filter(e => e.op === 'expired').map(e => e.login as string))].filter(l => held(inst, l, who.by, true, liveTree, settings, us)),
      summary: { ...summary(inst, liveMe, s.workspace, undefined, settings), seriesNotes: { notes: discussion.notes.filter(n => !n.anchor).length,
        noteNotices: archived(liveTree, inst.seriesId) ? [] : notices(discussion.notes, discussion.dismissed, by, settings.owner, s.name) } },
    });
  }
  if (action === 'trace') {
    const runParam = url.searchParams.get('run');
    if (runParam !== null) {
      const n = Number(runParam);
      if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'invalid run');
      return send(res, 200, trace(inst, n));
    }
    return send(res, 200, trace(inst));
  }
  if (action === 'browser-audit' && req.method === 'GET' && !run) {
    if (inst.doc.status === 'deleted') throw new HttpError(404, 'the instance was deleted');
    const sid = url.searchParams.get('session');
    if (sid) {
      const shotParam = url.searchParams.get('shot');
      if (shotParam !== null) {
        const seq = Number(shotParam);
        if (!Number.isInteger(seq) || seq < 1) throw new HttpError(400, 'invalid shot seq');
        const buf = readBrowserAuditShot(inst, sid, seq);
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
        return void res.end(buf);
      }
      const offset = Number(url.searchParams.get('offset') ?? 0) || 0;
      const limit = Number(url.searchParams.get('limit') ?? 500) || 500;
      return send(res, 200, readBrowserAudit(inst, sid, { offset, limit }));
    }
    const all = listBrowserAudits(inst.id);
    const offsetParam = url.searchParams.get('offset'), limitParam = url.searchParams.get('limit');
    if (offsetParam !== null || limitParam !== null) {
      const offset = Math.max(0, Number(offsetParam ?? 0) || 0);
      const limit = Math.min(500, Math.max(1, Number(limitParam ?? 100) || 100));
      return send(res, 200, { sessions: all.slice(offset, offset + limit), total: all.length, offset, limit });
    }
    return send(res, 200, { sessions: all });
  }
  if (action === 'summary') return send(res, 200, rowOf(inst, me, t));
  // The screen: anyone who sees the instance reads it; only its own run writes it.
  if (action === 'screen' && req.method === 'GET') return send(res, 200, inst.doc);
  if (action === 'screen' && req.method === 'PUT' && run) {
    const text = (await body(req)).toString();
    if (running(run.token) !== run) throw new HttpError(409, 'its run has ended');
    return send(res, 200, `saved, rev ${inst.put(text, run.n)}`);
  }
  if (action === 'screen') throw new HttpError(405, "GET, or PUT by the instance's own run");
  if (req.method !== 'POST') throw new HttpError(405, 'POST only');
  if (action === 'close' || confirmedClose) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'the body is a JSON object');
    // A separate path makes an already-open confirmation fail on an older server instead of silently losing its revision check.
    if (confirmedClose) {
      if (typeof payload.scheduleRevision !== 'string' || !/^[a-f0-9]{64}$/.test(payload.scheduleRevision))
        throw new HttpError(400, 'give the current Close plan revision');
      action = 'close';
    } else if (Object.hasOwn(payload, 'scheduleRevision')) {
      throw new HttpError(400, 'reload the page to submit a confirmed Close');
    }
  }
  if (run && action === 'rename' && run.inst.id !== inst.id) throw new HttpError(403, 'a run can only rename its own instance');
  if (inst.doc.status === 'deleted') throw new HttpError(409, `${inst.label} was deleted: nothing is left of it but its place in its series`);
  if (action === 'delete') {
    // Whoever manages its workspace deletes an instance, in any status, people only: what's going for it is cut, and all the server
    // holds of it goes, but its id, label and place in its series, and who deleted it and when, with what its runs cost, for the
    // totals (waker.ts remove()); the system's log records it.
    if (!canManage(me, t.workspaces[t.series[inst.seriesId].workspace])) throw new HttpError(403, "only the workspace's owners and admins delete an instance");
    await remove(inst, by, () => {
      const wakeChecks = wakeChecksOf(inst).map(({ message, ...r }) => r);
      return { cost: costOf(inst), ...(estimatedOf(inst) && { estimated: true }), runs: cachedRunsOf(inst).map(({ started, error, ...r }) => r),
        ...(wakeChecks.length && { wakeChecks }) };
    });
    for (const p of readdirSync(previews)) if (p.startsWith(inst.id + '-')) rmSync(join(previews, p));
    for (const k of sums.keys()) if (k.startsWith(inst.id + ':')) sums.delete(k);
    evictTraceInstance(inst.id);
    return send(res, 200, 'ok');
  }
  if (action === 'rename') {
    const to = folderName(url.searchParams.get('as') ?? '');
    await inOrder(inst.seriesId, async () => {
      const validate = () => {
        recheckRequest(req);
        if (run && running(run.token) !== run) throw new HttpError(409, 'its run has ended');
        const { who } = mustUnarchived(by, inst.seriesId, me, !!run);
        const liveTree = tree();
        if (!run) mustSteer(who, inst.seriesId, 'rename this instance', liveTree);
        if (inst.hole) throw new HttpError(409, `${inst.label} was deleted`);
        if (inst.doc.status !== 'open' || inst.closing) throw new HttpError(409, `${inst.label} is ${inst.closing ? 'closing' : inst.doc.status}: only open instances can be renamed`);
        const s = liveTree.series[inst.seriesId];
        if (s.single && to !== s.name && Object.values(liveTree.series).some(x => x.workspace === s.workspace && x.name === to)) throw new HttpError(409, `${to} exists`);
      };
      validate();
      if (!run && isMounting(inst.seriesId)) await waitForMount(inst.seriesId);
      validate();
      if (isMounting(inst.seriesId)) throw new HttpError(409, 'a run or wake check is starting: try again in a moment');
      const from = inst.label;
      await renameInstance(inst, to, {
        guard: () => {
          validate();
          if (isMounting(inst.seriesId)) throw new HttpError(409, 'a run or wake check is starting: try again in a moment');
        },
        onRenamed: next => {
          const afterTree = tree(), afterS = afterTree.series[inst.seriesId];
          if (afterS?.single) {
            afterS.name = next;
            saveTree(afterTree);
          }
        },
      });
      if (run) {
        inst.append('agent', 'rename', { from, run: run.n });
      } else {
        inst.append(by, 'rename', { from });
        if (active.has(inst.id)) kick(inst);
      }
    });
    return send(res, 200, { ok: true, label: inst.label });
  }
  if (action === 'outcome') {
    // Free-text outcome annotation on a closed instance (optionally anchored to an item/ref and/or linking a sibling `see` instance).
    if (run) {
      if (run.inst.seriesId !== inst.seriesId) throw new HttpError(403, 'a run can only record outcomes on closed instances of its own series');
    } else {
      mustSteer(me, inst.seriesId, 'record an outcome on a closed instance', t);
    }
    const { item, ref, text, thread } = payload, see = run ? run.inst : payload.see ? instance(String(payload.see)) : undefined;
    if (inst.doc.status !== 'closed') throw new HttpError(409, `${inst.label} is ${inst.doc.status}: only a closed instance takes outcomes, as nothing else changes it`);
    if (see && !run) mustSee(me, t.workspaces[t.series[see.seriesId].workspace]);
    if (see?.hole) throw new HttpError(409, `${see.label} was deleted`);
    if (see && !run && (see.seriesId !== inst.seriesId || see === inst)) throw new HttpError(400, `${see.label} is not another instance in ${t.series[inst.seriesId].name}`);
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'an outcome is {"text", "item"?, "ref"?, "see"?, "thread"?} with non-empty text');
    if (item != null && !inst.doc.items.some(i => i.id === item)) throw new HttpError(400, `no item ${item}; ${inst.label}'s items: ${inst.doc.items.map(i => i.id).join(', ')}`);
    if (thread != null && !see?.threads().includes(thread)) throw new HttpError(400, `no thread ${thread} in ${see?.label ?? 'the instance it names'}`);
    const e = recordOutcome(inst, by, { ...(item != null && { item }), ...(ref && { ref: String(ref) }), text: text.trim(), ...(see && { see }), ...(thread != null && { thread }), ...(run && { run: run.n }) });
    return send(res, 200, `recorded outcome on ${inst.label}${item ? ` ${item}` : ''}, seq ${e.seq}`);
  }
  if (action === 'react' && !run) {
    // The series owner's thumbs up or down on a comment, or with no on on the instance, closed or not; null takes it back. It starts nothing:
    // a signal kept for later, which the next run reads with the rest.
    mustOwnSeries(me, inst.seriesId, 'react inside an instance', t);
    const { on, up } = payload;
    if (![true, false, null].includes(up)) throw new HttpError(400, 'up is true, false or null');
    if (on !== undefined && !inst.log.some(e => e.seq === on && e.op === 'comment')) throw new HttpError(400, `no comment at seq ${on}`);
    inst.append(by, 'react', { ...(on !== undefined && { on }), up });
    return send(res, 200, 'ok');
  }
  if (!['attach', 'upload', 'comment', 'commit', 'signoff', 'reject', 'dismiss', 'withdraw', 'interrupt', 'close'].includes(action ?? '') || (action === 'dismiss' && !unified))
    throw new HttpError(404, `no action ${action}`);
  if (inst.doc.status !== 'open' || inst.closing) throw new HttpError(409, `instance is ${inst.closing ? 'closing' : inst.doc.status}`);
  // A quiet act, by quiet in its body or, for an upload, in its query, starts nothing: its entry says so, and its next run reads it.
  const quiet = action === 'upload' ? url.searchParams.has('quiet') : !!payload.quiet;
  if (action === 'attach') {
    // A comment's attachment, kept in upload/attachments/ and named in the comment that follows; it starts nothing by itself.
    mustOwnSeries(me, inst.seriesId, 'attach files to this instance — attach files in Series Notes instead', t);
    const tmp = join(tmpDir, randomUUID());
    try {
      await pipeline(req, capped, createWriteStream(tmp));
      recheckRequest(req);
      mustUnarchived(by, inst.seriesId, me, !!run);
      mustOwnSeries(me, inst.seriesId, 'attach files to this instance — attach files in Series Notes instead');
      const file = inst.keep(url.searchParams.get('name') ?? 'file', tmp, 'upload/attachments');
      // No entry of the instance's names it until a comment does: the system's log records it, and it's committed at once in its
      // person's name, unless a run of the instance is going, whose end commits it.
      act(by, { op: 'attach', instance: inst.id, file });
      if (!active.has(inst.id)) commit(inst.id, me, `Attach ${file}`).catch(err => inst.append('server', 'commit', { error: err.message }));
      return send(res, 200, { file });
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  if (action === 'upload') {
    mustOwnSeries(me, inst.seriesId, 'upload files to this instance — attach files in Series Notes instead', t);
    const pane = url.searchParams.get('pane') === 'out' ? 'out' : 'in', tmp = join(tmpDir, randomUUID()), hash = createHash('sha256');
    try {
      await pipeline(req, capped, async function* (chunks: AsyncIterable<Buffer>) { for await (const c of chunks) { hash.update(c); yield c; } }, createWriteStream(tmp));
      recheckRequest(req);
      mustUnarchived(by, inst.seriesId, me, !!run);
      mustOwnSeries(me, inst.seriesId, 'upload files to this instance — attach files in Series Notes instead');
      const up = inst.upload(by, url.searchParams.get('name') ?? 'file', tmp, hash.digest('hex'), pane, url.searchParams.get('onto'), quiet);
      // What starts no run, quiet or a note, is committed at once in its person's name; a run going commits it as it ends.
      if (!standing(inst, up)!.starts && !active.has(inst.id)) commit(inst.id, me, `Upload ${up.file}`).catch(err => inst.append('server', 'commit', { cause: up.seq, error: err.message }));
    } finally {
      rmSync(tmp, { force: true });
    }
  } else if (action === 'comment') {
    // A comment starts a thread, on an item (at a ref, such as a cell, if given) or on the instance, or replies under one of its
    // comments, which `thread` names by its seq, as cN, a thread's own id its first comment's. Only the series owner, this instance's
    // own run, or a person explicitly named on an open current-epoch --ask --to question (text-only reply) may post inside an instance.
    const { thread, item, ref, text, files = [], ask, to, request, for: noteFor, execpolicy } = payload;
    const under = typeof thread === 'string' ? commentAt(inst.log, thread) : undefined;
    if (run && run.inst !== inst) {
      throw new HttpError(403, 'runs write notes only at series level (rf comment .. TEXT or rf comment ../../SERIES TEXT), not inside another instance');
    }
    const settings = seriesSettings(inst.series());
    const instOwner = { ...ownerOf(inst, t, settings), workspace: t.series[inst.seriesId].workspace };
    if (!run) {
      const ws = t.workspaces[instOwner.workspace];
      if (!instOwner.by) throw new HttpError(403, `${noOwnerHint(ws)}; leave feedback or requests in Series Notes`);
      if (by !== instOwner.by) {
        if (!namedTo(inst.log, inst.copied, by, under, instOwner, 'question')) {
          throw new HttpError(403, `only the series owner, ${instOwner.by}, comments here — leave feedback or requests in Series Notes`);
        }
        if (Array.isArray(files) && files.length) {
          throw new HttpError(403, 'only the series owner attaches files to an instance — attach files in Series Notes and reference them in your answer');
        }
        if (ask !== undefined || to !== undefined || request !== undefined || noteFor !== undefined || execpolicy !== undefined) {
          throw new HttpError(403, 'a named answer can only include thread, text, and quiet');
        }
      }
    }
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'a comment has text');
    if (ask !== undefined && !['question', 'proposal'].includes(ask)) throw new HttpError(400, 'ask is "question" or "proposal"');
    if (thread !== undefined && !under) throw new HttpError(400, `no comment ${thread} to reply under; this instance's threads: ${inst.threads().join(', ') || 'none yet'}`);
    if (thread === undefined && ref != null && typeof ref !== 'string') throw new HttpError(400, 'ref must be a string');
    if (thread === undefined && item != null && !inst.doc.items.some(i => i.id === item)) throw new HttpError(400, `no item ${item}; the screen's items: ${inst.doc.items.map(i => i.id).join(', ')}`);
    if (!Array.isArray(files)) throw new HttpError(400, 'files is an array');
    for (const f of files) {
      const fd = typeof f === 'string' && /^upload\/attachments\/[^/]+$/.test(f) ? openFile(inst.dir, f) : undefined;
      if (fd === undefined) throw new HttpError(400, `no attachment ${f}`);
      closeSync(fd);
    }
    const who = typeof to === 'string' ? to.toLowerCase() : undefined, p = who && asPerson(who);
    if (who && !(p && canWork(p, t.workspaces[t.series[inst.seriesId].workspace])))
      throw new HttpError(400, `${to} ${p && canSee(p, t.workspaces[t.series[inst.seriesId].workspace]) ? 'only views' : "can't see"} this instance; ask its series owner, ${ownerOf(inst).by}, or someone in its workspace`);
    if (execpolicy !== undefined) {
      throw new HttpError(400, 'structured execpolicy scopes are no longer used; propose actions in plain language');
    }
    const seq = inst.log.length + 1;
    const fields = { ...(under ? { thread: under.thread, parent: under.seq } : { thread: `c${seq}`, item: item ?? null, ref: ref ?? null }),
      text: text.trim(), ...(files.length && { files }), ...(quiet && { quiet: true }) };
    const word = !run && standing(inst, { seq, at: '', by, op: 'comment', ...fields }, inst.log.length, t, settings)?.word;
    if (!run && by !== instOwner.by && word !== 'answer') {
      throw new HttpError(403, `only the series owner, ${instOwner.by}, comments here — leave feedback or requests in Series Notes`);
    }
    if (request !== undefined) throw new HttpError(400, 'only a series note can be a request');
    let linked: ScopedNote | undefined;
    if (noteFor !== undefined) {
      if (typeof noteFor === 'string' && /^n[1-9]\d*$/.test(noteFor))
        throw new HttpError(400, 'series notes are a chronological log and cannot be linked to a proposal; use ordinary --propose TEXT');
      if (typeof noteFor !== 'string' || !/^c[1-9]\d*$/.test(noteFor) || !run || ask !== 'proposal' || (who && who !== run.runner))
        throw new HttpError(400, 'link an open instance note cN only to a proposal to your series owner in your own instance');
      linked = seriesConversation(inst.seriesId).notes.find(n => n.id === noteFor && n.anchor?.inst === inst.id);
      if (!linked || linked.settled || linked.proposal) throw new HttpError(409, `${noteFor} is not an open note without a pending proposal`);
    }
    const said = post({ op: 'comment', inst, by, text, under, item, ref, files, quiet, ask, to: who, run, word: word || undefined, noteFor: linked?.id });
    if (run) return send(res, 200, `${{ question: 'asked', proposal: 'proposed' }[ask as string] ?? 'said'} c${said.seq}${under ? `, under ${thread}` : ''}`);
    res.setHeader('X-RF-Comment-Seq', said.seq);
    // Until a task is renamed, its owner's first root prompt's opening words name it.
    const s = t.series[inst.seriesId], opening = text.trim().split(/\s+/).slice(0, 6).join(' ').replace(/^\.+/, '');
    const words = opening.slice(0, 60);
    if (s.single && !under && words && words !== 'AGENTS.md' && !hasCredentialEvidence(opening) &&
        !inst.log.some(e => e.op === 'rename' || (e.op === 'comment' && e !== said && isPerson(e) && !e.parent))) {
      await inOrder(inst.seriesId, async () => {
        if (inst.hole || inst.doc.status !== 'open' || inst.closing || isMounting(inst.seriesId)) return;
        const liveTree = tree(), liveS = liveTree.series[inst.seriesId];
        if (!liveS?.single) return;
        const from = inst.label, base = folderName(words);
        if (freeName(liveTree, liveS.workspace, base) === from) return;
        try {
          await renameInstance(inst, base, {
            guard: () => {
              if (inst.doc.status !== 'open' || inst.closing || isMounting(inst.seriesId)) throw new HttpError(409, 'busy');
              const nowTree = tree(), nowS = nowTree.series[inst.seriesId];
              if (!nowS?.single) throw new HttpError(409, 'no longer a task');
              const nextName = freeName(nowTree, nowS.workspace, base);
              if (nextName === inst.label) throw new HttpError(409, 'unchanged');
              return nextName;
            },
            onRenamed: next => {
              const afterTree = tree(), afterS = afterTree.series[inst.seriesId];
              if (afterS) {
                afterS.name = next;
                saveTree(afterTree);
              }
            },
          });
        } catch (err) {
          if (err instanceof HttpError && err.status === 409) return;
          throw err;
        }
        inst.append('server', 'rename', { from, cause: said.seq });
      });
    }
    if (inst.doc.status === 'open' && !standing(inst, said)?.starts && !active.has(inst.id)) commit(inst.id, me, `Comment in ${said.thread}`).catch(err => inst.append('server', 'commit', { cause: said.seq, error: err.message }));
  } else if (action === 'commit' && run) {
    // The agent commits the folder at a moment worth keeping, in its own name.
    const message = typeof payload.message === 'string' ? payload.message.trim() : '';
    if (!message) throw new HttpError(400, 'a commit has a message');
    const hash = await commit(inst.id, AGENT, message);
    inst.append('agent', 'commit', { run: run.n, message, commit: hash });
    return send(res, 200, `committed ${hash}`);
  } else if (['signoff', 'reject', 'dismiss', 'withdraw', 'interrupt', 'close'].includes(action)) {
    const out = await inOrder(inst.id, async () => {
      const recheck = () => {
        recheckRequest(req);
        if (run && running(run.token) !== run) throw new HttpError(409, 'its run has ended');
        const { ws, who } = mustUnarchived(by, inst.seriesId, me, !!run);
        if (inst.hole) throw new HttpError(409, `${inst.label} was deleted`);
        if (inst.doc.status !== 'open' || inst.closing) throw new HttpError(409, `instance is ${inst.closing ? 'closing' : inst.doc.status}`);
        return { ws, who, mine: active.get(inst.id) };
      };
      const before = recheck();
      if (action === 'signoff' || action === 'close') {
        if (action === 'close') mustOwnSeries(before.who, inst.seriesId, 'close it, making it the record');
        if (before.mine) throw new HttpError(409, 'wait for the run to end');
        if (action === 'close' && !isRetiring(inst.id) && hasPendingBrowserAudit(inst.id)) throw new HttpError(409, 'browser audit is still finishing; try closing again shortly');
      }
      const { thread, text, approved } = payload;
      if (action === 'dismiss') {
        const liveTree = treeView(), s = seriesSettings(inst.series()), workspace = liveTree.series[inst.seriesId].workspace;
        if (!s.owner) throw new HttpError(403, `${noOwnerHint(liveTree.workspaces[workspace])}; leave feedback or requests in Series Notes`);
        if (by !== s.owner) throw new HttpError(403, `only the series owner, ${s.owner}, can dismiss asks`);
        const target = commentAt(inst.log, thread);
        const askTarget = target?.by === 'agent' && target.ask ? target : undefined;
        if (!askTarget) throw new HttpError(409, `${thread} is no question or proposal of the agent's`);
        const current = { by: s.owner, epoch: s.epoch, workspace };
        if (!dismissible(inst, askTarget, by, current)) {
          if (askTarget.seq <= inst.copied) throw new HttpError(409, `${thread} is from before this instance was copied`);
          if (!currentMessage(inst.log, askTarget, current)) throw new HttpError(409, `${thread} is from an earlier series authority`);
          if (inst.log.some(e => e.op === 'withdraw' && e.on === askTarget.seq)) throw new HttpError(409, `the agent withdrew ${thread}`);
          const decided = inst.log.find(e => e.on === askTarget.seq && (e.op === 'signoff' || e.op === 'reject' || e.op === 'dismiss'));
          if (decided) throw new HttpError(409, `${thread} was ${decided.op === 'signoff' ? 'approved' : decided.op === 'dismiss' ? 'dismissed' : 'rejected'} already, by ${decided.by}`);
          const closed = inst.log.find(e => e.op === 'close' && (e.accepted as string[] | undefined)?.includes(thread));
          if (closed) throw new HttpError(409, `${thread} was accepted as done at the close, by ${closed.by}`);
          if (askAnswered(inst.log, askTarget, inst.log.length, s.owner)) throw new HttpError(409, `${thread} is already resolved`);
          throw new HttpError(409, `${thread} is no longer waiting`);
        }
        const note = typeof text === 'string' ? text.trim() : '';
        const settlesNote = shouldSettleNoteOnDismiss(inst, askTarget, s.epoch);
        const entry = inst.append(by, 'dismiss', {
          thread: askTarget.thread,
          on: askTarget.seq,
          quiet: true,
          ...(note && { text: note }),
          ...(settlesNote && { noteDecision: true, noteFor: askTarget.noteFor }),
        });
        return { ok: true, id: thread, seq: entry.seq };
      }
      const target = action === 'signoff' || action === 'reject' ? commentAt(inst.log, thread) : undefined;
      const ask = target?.by === 'agent' && (target.ask === true || target.ask === 'proposal') ? target : undefined;
      const currentProposal = () => {
        if (!ask) return;
        const liveTree = tree(), s = seriesSettings(inst.series()), workspace = liveTree.series[inst.seriesId].workspace;
        if (!s.owner) throw new HttpError(403, `${noOwnerHint(liveTree.workspaces[workspace])}; leave feedback or requests in Series Notes`);
        const current = { by: s.owner, epoch: s.epoch, workspace };
        const notes = ask.noteFor ? seriesConversation(inst.seriesId).notes : [];
        if (decidable(inst, ask, by, current, notes)) return;
        if (!currentMessage(inst.log, ask, current)) throw new HttpError(409, 'the proposal is from an earlier series authority');
        if (inst.log.some(e => e.op === 'withdraw' && e.on === ask.seq)) throw new HttpError(409, `the agent withdrew ${thread}`);
        const decided = inst.log.find(e => e.on === ask.seq && (e.op === 'signoff' || e.op === 'reject' || e.op === 'dismiss'));
        if (decided) throw new HttpError(409, `${thread} was ${decided.op === 'signoff' ? 'approved' : decided.op === 'dismiss' ? 'dismissed' : 'rejected'} already, by ${decided.by}`);
        const closed = inst.log.find(e => e.op === 'close' && (e.accepted as string[] | undefined)?.includes(thread));
        if (closed) throw new HttpError(409, `${thread} was accepted as done at the close, by ${closed.by}`);
        if (ask.seq <= inst.copied) throw new HttpError(409, `${thread} is from before this instance was copied`);
        if (askAnswered(inst.log, ask, inst.log.length, s.owner)) throw new HttpError(409, `${thread} is already resolved`);
        if (by === s.owner && ask.noteFor) {
          if (ask.noteEpoch !== s.epoch) throw new HttpError(403, 'only the current series owner can decide a proposal linked to a note');
          throw new HttpError(409, `${ask.noteFor} no longer waits for this proposal`);
        }
        const canBeNamed = ask.ask === 'proposal' && !ask.execpolicy && !ask.noteFor;
        if (canBeNamed && by === ask.to) throw new HttpError(409, 'the proposal is from an earlier or unverified series authority');
        throw new HttpError(403, `only the series owner, ${s.owner},${canBeNamed && ask.to ? ` or ${ask.to}` : ''} can decide this proposal`);
      };
      if (action === 'signoff' || action === 'reject') {
        // Only the series owner or the proposal's named --to addressee approves a proposal of the agent's, which `thread` names as cN,
        // or rejects it, with a note, as an ask from before questions and proposals, `ask: true`, which may have been either. Approving
        // is a sign-off, the route's and the entry's name: it commits the folder in their name, as they say yes to it, the proposal and
        // the note its message, with their Signed-off-by. Non-quiet decisions start a run under current consent. rf 0.12's reject, a
        // sign-off with approved false, is refused.
        if (approved === false) throw new HttpError(400, 'a sign-off approves; to say no, reject it, on the page or with rf reject');
        if (!ask) throw new HttpError(409, `${thread} is no proposal of the agent's`);
        currentProposal();
      }
      if (action === 'signoff' || action === 'close') {
        if (action === 'close') inst.closing = true;
        try {
          let prior;
          do {
            prior = committed(inst.id);
            await prior;
          } while (committed(inst.id) !== prior);
        } finally {
          if (action === 'close') inst.closing = false;
        }
      }
      const { ws, who, mine } = recheck();
      if (ask) {
        currentProposal();
        const note = typeof text === 'string' ? text.trim() : '';
        // A decision on an earlier version's proposal for a series note nN, which conversation() ignores, still settles it there.
        const decision = { thread: ask.thread, on: ask.seq, ...(note && { text: note }), ...(quiet && { quiet: true }), ...(ask.noteFor && { noteDecision: true, noteFor: ask.noteFor }) };
        if (action === 'reject') inst.append(by, 'reject', decision);
        else {
          if (mine) throw new HttpError(409, 'wait for the run to end');
          const scopeLine = ask.execpolicy ? `ExecPolicy-Scope: ${JSON.stringify(ask.execpolicy)}` : '';
          await commit(inst.id, who, [ask.text, scopeLine, note, `Signed-off-by: ${who.name} <${who.email}>`].filter(Boolean).join('\n\n'), undefined, {
            allow: () => {
              if (recheck().mine) throw new HttpError(409, 'wait for the run to end');
              currentProposal();
            },
            onPublished: hash => {
              inst.append(by, 'signoff', { ...decision, commit: hash });
            },
          });
        }
        return undefined;
      }
      if (action === 'withdraw' && run) {
        // The agent withdraws a question or proposal of its own still waiting, saying why, and where it was answered, if it was: see, a
        // comment's seq.
        const { thread, text, see } = payload, asks = inst.asking(run.runner), ask = asks.find(e => `c${e.seq}` === thread), at = commentAt(inst.log, see);
        if (!ask) throw new HttpError(409, `${thread} is no question or proposal of yours still waiting; those that are: ${asks.map(e => `c${e.seq}`).join(', ') || 'none'}`);
        if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'a withdrawal says why');
        if (see !== undefined && !at) throw new HttpError(400, `no comment ${see}`);
        post({ op: 'withdraw', inst, by: 'agent', on: ask, text, see: at, run });
        return `withdrew ${thread}`;
      }
      if (action === 'interrupt') {
        await interrupt(inst, mine, who);
        return 'ok';
      }
      if (action === 'close') {
        mustOwnSeries(who, inst.seriesId, 'close it, making it the record');
        if (mine) throw new HttpError(409, 'wait for the run to end');
        if (hasPendingBrowserAudit(inst.id)) throw new HttpError(409, 'browser audit is still finishing; try closing again shortly');
        const allowClose = () => {
          const { who: liveWho, now } = mustUnarchived(by, inst.seriesId, recheckRequest(req) ?? who);
          const { settings } = mustOwnSeries(liveWho, inst.seriesId, 'close it, making it the record', now);
          if (active.has(inst.id)) throw new HttpError(409, 'wait for the run to end');
          if (hasPendingBrowserAudit(inst.id)) throw new HttpError(409, 'browser audit is still finishing; try closing again shortly');
          const plan = closePlan(inst, now, liveWho, settings);
          if (plan.requiresConfirmation && !confirmedClose)
            throw new HttpError(409, 'Review the effects of closing this instance in Close on the page before continuing.');
          if (confirmedClose && payload.scheduleRevision !== plan.scheduleRevision)
            throw new HttpError(409, 'The instance or effects of closing have changed. Cancel and reopen Close to review them.');
          return { accepted: plan.asks.map(a => a.id), rolloverWakes: plan.schedules.filter(k => k.rollsOver).map(k => k.id) };
        };
        try {
          await inst.close(who, { quiet, allow: allowClose, deferCompaction: can(who, 'defer-close-compaction') });
        } finally {
          // The screen can fail to save after the close is already on record.
          if (inst.doc.status === 'closed' && inst.terminalEvent?.op === 'close') onInstanceClosed(inst.id);
        }
        return 'ok';
      }
      throw new HttpError(404, `no action ${action}`);
    });
    if (out !== undefined) return send(res, 200, out);
  } else throw new HttpError(404, `no action ${action}`);
  kick(inst, quiet);
  send(res, 200, 'ok');
}

async function admin(me: Me, req: IncomingMessage, res: ServerResponse, url: URL) {
  if (me.role !== 'admin') throw new HttpError(403, 'admins only');
  const email = decodeURIComponent(url.pathname.split('/')[2] ?? '').toLowerCase();
  if (!email) {
    if (req.method === 'PUT') {
      // Roles by email: a new email becomes a person; no one is removed.
      const { roles, force } = await json(req);
      if (!roles || typeof roles !== 'object' || Array.isArray(roles)) throw new HttpError(400, 'roles must be an object mapping emails to roles');
      const t = tree(), us = users(), after = structuredClone(us);
      for (const [e, role] of Object.entries(roles as Record<string, string>)) {
        if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new HttpError(400, `not an email address: ${e}`);
        if (!ROLES.includes(role as Role)) throw new HttpError(400, `${e}: a role is one of ${ROLES.join(', ')}`);
        if (e.toLowerCase() === me.email && role !== 'admin') throw new HttpError(409, 'you cannot lock yourself out');
        after[e.toLowerCase()] = { ...after[e.toLowerCase()], role: role as Role };
      }
      guard(hidden(t, us), hidden(t, after), force);
      for (const [e, role] of Object.entries(roles as Record<string, Role>)) upsertUser(e, { role });
      pruneGrants();
      await endUnpermittedSignIns();
      await closeUnlent();
      return send(res, 200, 'ok');
    }
    const t = tree(), us = users();
    // Include empty owned series in the demotion preview.
    const owned = Object.entries(t.series).map(([sid, s]) => ({ owner: seriesSettings(seriesDir(sid)).owner, w: t.workspaces[s.workspace], path: named(t, sid) }));
    return send(res, 200, Object.entries(us).map(([email, { sub, epoch, groups, ...u }]) => ({
      email, ...u, ...(isEnvAdmin(email) && { role: 'admin' as Role, envAdmin: true }),
      workspaces: Object.values(t.workspaces).filter(w => everyone(w).includes(email)).map(w => w.name),
      outside: owned.filter(o => o.owner === email && !canWork({ email, role: 'user', groups: groups ?? [] }, o.w)).map(o => o.path),
    })));
  }
  if (!users()[email]) throw new HttpError(404, `no user ${email}`);
  if (req.method === 'DELETE') {
    if (email === me.email) throw new HttpError(409, 'you cannot remove yourself');
    const retired = withdrawOwner(email);
    forget(email);
    forgetGrants(email);
    removeUser(email);
    await endSignIns(email);
    await dropUnpermittedVpns(email);
    await retired;
    await closeUnlent();
  } else if (req.method === 'PUT') {
    const { disabled, signout } = await json(req);
    if (email === me.email && disabled) throw new HttpError(409, 'you cannot lock yourself out');
    const retired = disabled || signout ? withdrawOwner(email) : Promise.resolve();
    if (disabled !== undefined) upsertUser(email, { disabled: !!disabled });
    if (signout) signOutEverywhere(email);
    if (disabled || signout) {
      await endSignIns(email);
      await dropUnpermittedVpns(email);
      await retired;
      await closeUnlent();
    }
  } else throw new HttpError(405, 'PUT or DELETE');
  send(res, 200, 'ok');
}

// Skills: anyone signed in may list and read them; every run loads every live one. Those who may publish push versions, with rf.
async function skillsRoute(me: Me, req: IncomingMessage, res: ServerResponse, url: URL) {
  const [id = '', action, n] = url.pathname.split('/').slice(2).map(decodeURIComponent);
  if (!id && req.method === 'GET') return send(res, 200, skills().map(s => ({ id: s.id, name: s.name, description: s.description, pushed: pushed(s) })));
  if (action === 'versions' && n && req.method === 'GET') return send(res, 200, versionFiles(id, Number(n)));
  if (action === 'versions' && req.method === 'GET') return send(res, 200, versionsOf(id));
  if (action === 'versions' && req.method === 'POST') {
    if (!can(me, 'publish')) throw new HttpError(403, 'pushing skills is for admins and those they grant publish: ask an admin');
    const { files, from } = await json(req);
    return send(res, 200, `pushed ${id} version ${pushSkill(id, from === undefined ? files : versionFiles(id, Number(from)), me.email)}, live now`);
  }
  throw new HttpError(405, 'GET, or POST a version');
}

// Connections: anyone signed in may list them, each with its login, to connect or sign in on the Logins page; admins keep them,
// with rf.
async function connectionsRoute(me: Me, req: IncomingMessage, res: ServerResponse, url: URL) {
  const name = decodeURIComponent(url.pathname.slice(13));
  if (!name && req.method === 'GET') return send(res, 200, connections().map(({ key: _key, ...c }) => ({ ...c, login: loginOf(c) })));
  if (me.role !== 'admin') throw new HttpError(403, 'admins keep connections');
  const body = req.method === 'PUT' ? await json(req) : {};
  if (req.method === 'PUT') {
    const beforeEx = new Set(except().map(h => h.toLowerCase()));
    const was = connections().find(c => c.name === name);
    // Validate connection first inside setConnection(); grandfather grants right before persisting connections.json.
    const saved = await setConnection(name, body, me.email, next => {
      if (body.type === 'service' && !was?.approval && next.approval) {
        const added = grandfatherService(name, next.paths as string[]);
        act(me.email, { op: 'connection', name, approval: true, grandfathered: added });
      }
    });
    const afterEx = except().map(h => h.toLowerCase());
    if (afterEx.some(h => !beforeEx.has(h))) {
      const closingRuns = settleClose(closeUnlent());
      await Promise.allSettled([endAllSignIns(), endAllVpnSignIns()]);
      const runRes = await closingRuns;
      if (!runRes.ok) throw runRes.err;
    }
    return send(res, 200, saved);
  }
  if (req.method === 'DELETE') return send(res, 200, (removeConnection(name), 'ok'));
  throw new HttpError(405, 'PUT or DELETE');
}

if (!verifyOnly) serveSandboxes({
  agent: async (req, res, url) => {
    try {
      await agent(req, res, url);
    } catch (err) {
      send(res, err instanceof HttpError ? err.status : 500, (err as Error).message);
    }
  },
  // The run its token is, checked again as each request comes over a connection already open.
  run: token => running(token) ? {
    egress(host, allowed) {
      const a = running(token);
      if (!a) return;
      const prev = a.hosts.get(host);
      if (prev === true || prev === allowed) return;
      a.hosts.set(host, allowed);
      a.inst.append('server', 'egress', { run: a.n, host, allowed });
    },
    browsers: () => { const a = running(token)!; return (a.browsers ??= new Browsers(a.inst, a.n)); },
    intercepts: host => intercepts(running(token)!, host),
    call: async (host, req, res) => {
      const a = running(token);
      return a ? call(a, host, req, res) : void res.writeHead(409).end('its run has ended');
    },
  } : undefined,
});

const server = createServer({ requestTimeout: 60 * 60_000 }, async (req, res) => {
  try {
    const url = new URL(req.url!, 'http://x');
    if (verifyOnly) {
      const p = url.pathname;
      if (req.method !== 'GET' || p === redirectPath() && url.searchParams.has('state') ||
        !(['/', '/me', '/logins', '/brand/logo', '/favicon.ico', '/guide', '/api', '/api/events', '/api/status', '/api/files', '/api/runs', '/api/activity', '/api/messages'].includes(p)
          || /^\/(?:css\/|files\/|api\/series\/[\w-]+\/files\/)/.test(p)
          || /^\/api\/(?:instances\/[\w-]+(?:\/(?:summary|trace|delta))?|series\/[\w-]+\/notes)$/.test(p)))
        throw new HttpError(503, 'verification only: no work starts and no writes are accepted');
    }
    const site = req.headers['sec-fetch-site'], origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (site && site !== 'same-origin') throw new HttpError(403, 'cross-site request refused');
      if (origin && origin !== publicOrigin()) throw new HttpError(403, 'cross-site request refused');
    }
    // What the sign-in pages show, before anyone signs in: the stylesheets, the theme's logo and the brand's.
    const css = req.method === 'GET' ? stylesheet(url.pathname) : undefined;
    if (css !== undefined) {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      return void res.end(css);
    }
    if (req.method === 'GET' && url.pathname === '/css/logo' && themeLogo) {
      res.writeHead(200, { 'content-type': themeLogo.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      return void res.end(readFileSync(themeLogo.file));
    }
    if (req.method === 'GET' && url.pathname === '/brand/logo') {
      const { logo, type } = brand();
      if (!logo) throw new HttpError(404, 'no logo');
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      return void res.end(Buffer.from(logo, 'base64'));
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#15181d"/><path d="M9 10l6 6-6 6M17 10l6 6-6 6" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
      return void res.end(svg);
    }
    // Whether an update may stop the server (scripts/update.ts), its answer alone, to anyone: 200 drained, else 503.
    if (req.method === 'GET' && url.pathname === '/drained') return void res.writeHead(drained() ? 200 : 503).end();
    const me = await authenticate(req, res, url, !verifyOnly);
    if (me === 'signed-in') {
      const retired = settleClose(closeUnlent());
      let firstErr: unknown;
      let hasErr = false;
      try {
        pruneGrants();
        await endUnpermittedSignIns();
        await dropUnpermittedVpns();
      } catch (e) {
        firstErr = e;
        hasErr = true;
      }
      const retRes = await retired;
      if (hasErr) throw firstErr;
      if (!retRes.ok) throw retRes.err;
      return;
    }
    if (!me) return;
    // Conversations live only in their series store. The global audit never copies text or attachment paths from them.
    if (!['GET', 'HEAD'].includes(req.method!) && !url.pathname.startsWith('/api/instances/'))
      res.on('finish', () => {
        if (res.statusCode >= 400 || messageWrites.has(req)) return;
        try { act(me.email, { method: req.method, path: url.pathname + url.search, body: bodies.get(req) }); }
        catch (e) { console.error(e); }
      });
    if (url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "frame-ancestors 'none'",
        'x-frame-options': 'DENY',
      });
      res.end(readFileSync(page));
    } else if (url.pathname === '/me') {
      const { text, logo } = brand(), k = !verifyOnly && me.role === 'admin' ? await keyStatus() : null;
      const creditErr = !verifyOnly && me.role === 'admin' ? (k?.credit_error ?? openrouterCreditError()) : null;
      send(res, 200, {
        ...me, names: names(me), browsers: !!process.env.RF_BROWSER_URL, brand: { text: text || null, logo: !!logo }, guide: existsSync(guide()), themeLogo: !!themeLogo, can: CAPS.filter(c => can(me, c)), version, draining: updating(), ...(verifyOnly && { verifyOnly: true }),
        websiteRequests: visibleWebsiteRequests(me),
        hostPacks: Object.keys(hostPacksView()),
        ...(k?.low_credit && { low_credit: { remaining: k.remaining!, limit: k.limit, usage: k.usage, reset: k.reset, key: k.key } }),
        ...(creditErr && { credit_error: creditErr }),
      });
    } else if (url.pathname === '/routing') {
      if (me.role !== 'admin') throw new HttpError(403, 'admins manage routing');
      if (req.method !== 'GET' && req.method !== 'PUT') throw new HttpError(405, 'use GET or PUT');
      const view = () => ({ ...currentPolicy(), models });
      if (req.method === 'PUT') {
        const input = await json(req);
        recheckRequest(req);
        if (!input?.policy || Object.keys(input).length !== 2) throw new HttpError(400, 'provide a policy and revision');
        const before = view();
        if (input.revision !== before.revision) throw new HttpError(409, 'routing policy changed, read GET /routing before resubmitting');
        try {
          publishPolicy(input.policy, me.email);
        } catch (e) {
          if (e instanceof HttpError || !(e instanceof Error) || 'code' in e) throw e;
          throw new HttpError(400, e.message);
        }
      }
      send(res, 200, view());
    } else if (url.pathname === '/cache' || url.pathname.startsWith('/cache/')) {
      if (me.role !== 'admin') throw new HttpError(403, 'admins inspect the caches');
      if (url.pathname === '/cache' && req.method === 'GET') send(res, 200, cacheReport());
      else if (url.pathname === '/cache/check' && req.method === 'POST') send(res, 200, await cacheCheck(me, await json(req)));
      else if (url.pathname === '/cache/verify' && req.method === 'POST') {
        const differs = [...verifyIndexes(), ...verifyViews()];
        act(me.email, { op: 'cache verify', differs: differs.length });
        send(res, 200, { agrees: !differs.length, differs });
      } else throw new HttpError(404, 'GET /cache, POST /cache/check {email, threshold} or POST /cache/verify');
    } else if (url.pathname === '/capabilities') {
      if (me.role !== 'admin') throw new HttpError(403, 'admins grant capabilities');
      if (req.method === 'PUT') {
        const payload = await json(req), { cap } = payload;
        if (!CAPS.includes(cap)) throw new HttpError(400, `a capability is one of ${CAPS.filter(c => c !== 'vpn' || can(me, c)).join(', ')}`);
        const edits = ['people', 'add', 'remove'].filter(key => Object.hasOwn(payload, key)), [key] = edits, people = payload[key];
        if (edits.length !== 1 || !isPeople(people) || key !== 'people' && !people.length) throw new HttpError(400, `${cap}: give one non-empty list of emails and Entra group ids for add or remove, or a list in people`);
        const selected = people.map(p => p.toLowerCase()), all = capabilities(), before = all[cap] ?? [];
        all[cap] = key === 'add' ? [...new Set([...before, ...selected])] : key === 'remove' ? before.filter(p => !selected.includes(p)) : selected;
        writeJson('capabilities.json', all);
        if (cap === 'vpn') {
          await endUnpermittedSignIns();
          await dropUnpermittedVpns();
          await closeUnlent();
        }
      }
      send(res, 200, capabilityListing(me));
    } else if (url.pathname === '/disallow') {
      // Deployment-level disallow ceiling (.rf/disallow.json): admins set or patch rules, closing active sign-ins and affected run browsers.
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (me.role !== 'admin') throw new HttpError(403, 'admins keep the deployment disallow list');
        const body = await json(req);
        const { rules, changed } = req.method === 'PUT' ? setDisallowed(body?.rules) : patchDisallowed(body);
        if (changed) {
          const closingRuns = settleClose(closeUnlent());
          await Promise.allSettled([endAllSignIns(), endAllVpnSignIns()]);
          const runRes = await closingRuns;
          act(me.email, { op: 'disallow', rules });
          if (!runRes.ok) throw runRes.err;
        }
      } else if (req.method !== 'GET') throw new HttpError(405, 'GET lists them; admins PUT {rules} or PATCH {add, remove}');
      send(res, 200, [...disallowedView()]);
    } else if (url.pathname === '/egress') {
      // The hosts runs may reach beyond the sandbox's own list (sandbox.ts), which admins keep.
      if (req.method === 'PUT') {
        if (me.role !== 'admin') throw new HttpError(403, 'admins keep the hosts runs may reach');
        const { hosts } = await json(req);
        if (!Array.isArray(hosts) || !hosts.every(h => typeof h === 'string' && /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h))) throw new HttpError(400, `hosts: names such as pypi.org or *.example.com, not ${JSON.stringify(hosts)}`);
        writeJson('egress.json', hosts.map(h => h.toLowerCase()));
      }
      send(res, 200, readJson<string[]>('egress.json', []));
    } else if (url.pathname === '/internal' || /^\/internal\/[^/]+$/.test(url.pathname)) {
      // The exact hosts at internal addresses admins let websites reach (connections.ts): admins list, add, or remove them.
      if (me.role !== 'admin') throw new HttpError(403, 'admins see the internal hosts they let websites reach');
      if (url.pathname === '/internal' && req.method === 'POST') {
        const { host } = await json(req) ?? {};
        const added = await addInternalHost(String(host ?? ''), me.email);
        act(me.email, { op: 'internal', hosts: [added], let: true });
      } else if (req.method === 'DELETE' && url.pathname !== '/internal') {
        const host = decodeURIComponent(url.pathname.split('/')[2]).toLowerCase();
        if (!letIn()[host]) throw new HttpError(404, `${host} isn't one admins let websites reach: they are ${Object.keys(letIn()).join(', ') || 'none'}`);
        setLetIn([host], me.email, false);
        const closingRuns = settleClose(closeUnlent());
        let revokeErr: unknown;
        let hasRevokeErr = false;
        try { await revokeInternalHosts([host]); } catch (e) { revokeErr = e; hasRevokeErr = true; }
        const runRes = await closingRuns;
        act(me.email, { op: 'internal', hosts: [host], let: false });
        if (hasRevokeErr) throw revokeErr;
        if (!runRes.ok) throw runRes.err;
      } else if (req.method !== 'GET' || url.pathname !== '/internal') throw new HttpError(405, 'GET lists them, POST /internal adds one, DELETE /internal/HOST removes one');
      send(res, 200, letIn());
    } else if (url.pathname === '/brand' && req.method === 'PUT') {
      if (me.role !== 'admin') throw new HttpError(403, "the deployment's brand is the admins'");
      const { text, logo, clear } = await json(req), b = { ...(!clear && brand()) };
      if (text !== undefined) b.text = String(text);
      if (logo) {
        const type = String(logo.name).match(/\.(png|jpe?g|gif|webp|svg)$/i)?.[1].toLowerCase().replace('jpg', 'jpeg').replace('svg', 'svg+xml');
        if (!type) throw new HttpError(400, 'a logo is a .png, .jpg, .gif, .webp or .svg file');
        Object.assign(b, { logo: String(logo.data), type: `image/${type}` });
      }
      writeJson('brand.json', b);
      send(res, 200, 'saved');
    } else if (url.pathname === '/guide' && req.method === 'GET') {
      if (!existsSync(guide())) throw new HttpError(404, 'no user guide');
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'inline; filename="user-guide.pdf"', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      res.end(readFileSync(guide()));
    } else if (url.pathname === '/guide') {
      if (me.role !== 'admin') throw new HttpError(403, "the deployment's user guide is the admins'");
      if (req.method === 'PUT') {
        const pdf = await body(req);
        if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'a user guide is a PDF file');
        replaceFile(guide(), pdf);
      } else if (req.method === 'DELETE') rmSync(guide(), { force: true });
      else throw new HttpError(405, 'GET reads it; admins PUT a PDF or DELETE it');
      changes.emit('change', 'tree', me.email);
      send(res, 200, req.method === 'PUT' ? 'saved' : 'removed');
    }
    else if (url.pathname === '/api/events') events(me, req, res, url.searchParams.get('v') === '2');
    else if (url.pathname === '/api') send(res, 200, listing(me));
    else if (url.pathname === '/api/files') send(res, 200, await pullable(me, url.searchParams.get('path') ?? '', url.searchParams.getAll('exclude')));
    else if (url.pathname === '/api/runs') send(res, 200, runs(me, url.searchParams.get('since') ?? ''));
    else if (url.pathname === '/api/costs') send(res, 200, await costs(me, url.searchParams.get('since') ?? '', url.searchParams.get('tz') ?? ''));
    else if (url.pathname === '/api/activity') send(res, 200, activity(me, url.searchParams.get('since') ?? ''));
    else if (url.pathname === '/api/status') send(res, 200, await status(me));
    else if (url.pathname === '/api/seen-all') {
      if (req.method !== 'POST') throw new HttpError(405, 'POST only');
      const s = seen(me.email), t = treeView(), periods = instancesBySeries(), entries: [string, number][] = [];
      for (const [sid, ser] of Object.entries(t.series)) {
        const w = t.workspaces[ser.workspace];
        if (!w || !canSee(me, w)) continue;
        for (const inst of periods(sid)) {
          const last = inst.log.at(-1), headSeq = logHeadSeq(inst.log);
          if (!last || headSeq <= (s.at[inst.id] ?? 0)) continue;
          const news = inst.log.findLast(e => e.by !== me.email && e.accepted_by !== me.email && NEWS.includes(e.op));
          if (news && news.at > s.since && news.seq > (s.at[inst.id] ?? 0)) entries.push([inst.id, headSeq]);
        }
      }
      send(res, 200, { marked: seeMany(me.email, entries) });
    }
    else if (req.method === 'GET' && url.pathname === '/api/messages' && url.searchParams.get('mine') === '1') {
      const t = treeView(), periods = instancesBySeries();
      send(res, 200, Object.entries(t.series).filter(([, s]) => canSee(me, t.workspaces[s.workspace])).flatMap(([id]) =>
        seriesConversation(id, periods(id)).notes.filter(n => n.by === me.email).map(n => ({ ...n, path: `${named(t, id)}${n.anchor ? `/${n.anchor.label}` : ''}` }))));
    }
    // Each index the person can see, admins all, others those they are indexing.
    else if (url.pathname === '/api/indexes') send(res, 200, indexes().filter(x => me.role === 'admin' || x.people.some(p => p.who === me.email)));
    else if (url.pathname.startsWith('/files/')) await file(me, req, res, url, false);
    else if (url.pathname.startsWith('/preview/')) await file(me, req, res, url, true);
    else if (url.pathname.startsWith('/api/')) await api(me, req, res, url);
    // The system monitor is admins' alone: to anyone else it isn't there.
    else if (url.pathname === '/monitor' || url.pathname.startsWith('/monitor/')) {
      if (me.role !== 'admin') throw new HttpError(404, 'not found');
      await monitor(me, req, res, url);
    }
    else if (url.pathname === '/agents' && req.method === 'GET') send(res, 200, { text: text(agentsFile()) });
    else if (url.pathname === '/agents' && req.method === 'PUT') {
      if (me.role !== 'admin') throw new HttpError(403, "the company's AGENTS.md is the admins'");
      replaceFile(agentsFile(), (await body(req)).toString());
      send(res, 200, 'ok');
    } else if (url.pathname === '/cli') await cli(req, res, url);
    else if (url.pathname === '/tokens' && req.method === 'GET') send(res, 200, myTokens(me.email));
    else if ((url.pathname === '/tokens' && req.method === 'POST') || (url.pathname.startsWith('/tokens/') && req.method === 'DELETE')) {
      // Made and revoked on the page only, as the session's own person: a token that could make tokens would outlive its revocation.
      const own = session(req);
      if (!own) throw new HttpError(403, 'tokens are made and revoked on the page');
      if (req.method === 'DELETE') return send(res, 200, (revokeToken(own.email, decodeURIComponent(url.pathname.slice(8))), 'ok'));
      const { name, days } = await json(req);
      if (!session(req)) throw new HttpError(401, 'sign in first');
      send(res, 200, { token: newToken(own.email, String(name ?? '').trim(), Number(days)) });
    } else if (url.pathname === '/logins' && req.method === 'GET') {
      const canKeep = can(me, 'keepalive');
      const myGrants = Object.values(grantsView()).filter(g => g.state === 'approved' && g.person === me.email);
      const nowIso = new Date().toISOString();
      send(res, 200, logins(me.email).map(l => {
        const keepActive = Boolean(!l.expired && l.keepalive && l.keepalive > nowIso);
        const keepaliveState = !keepActive ? undefined
          : !canKeep ? 'no-capability'
          : l.kind === 'website' && myGrants.some(g => g.site === l.id.slice(4) && grantMatchesLogin(g, l)) ? 'active'
          : 'no-grant';
        return { ...l, missing: ungranted(l), ...(keepaliveState && { keepaliveState }) };
      }));
    }
    // A service connected path by path, {offer: NAME:PREFIX}, or all its paths at once with no body.
    else if (/^\/logins\/[^/]+\/connect$/.test(url.pathname) && req.method === 'POST') {
      const c = byLogin(decodeURIComponent(url.pathname.split('/')[2]));
      if (c?.type !== 'service') throw new HttpError(404, 'no service connection with that login');
      const { offer } = await json(req);
      if (offer !== undefined && typeof offer !== 'string') throw new HttpError(400, 'offer: one of the service\'s paths, NAME:PREFIX');
      connectService(me.email, loginOf(c).id, offer);
      send(res, 200, 'ok');
    }
    else if (/^\/logins\/[^/]+\/connect$/.test(url.pathname)) {
      // A link on another site must not start it: Microsoft may sign in again without asking.
      if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpError(403, 'connect from the Logins page');
      if (!req.headers['sec-fetch-site'] && req.headers.referer) {
        let refOrigin = '';
        try { refOrigin = new URL(req.headers.referer).origin; } catch {}
        if (refOrigin !== publicOrigin()) throw new HttpError(403, 'connect from the Logins page');
      }
      const c = byLogin(decodeURIComponent(url.pathname.split('/')[2])), login = c && loginOf(c);
      if (!login?.scope) throw new HttpError(404, 'no connection signs in to Microsoft with that login');
      await connect(res, me.email, login);
    }
    else if (url.pathname === '/vpns' || url.pathname.startsWith('/vpns/')) {
      if (!can(me, 'vpn')) throw new HttpError(404, 'not found');
      if (url.pathname === '/vpns' && req.method === 'GET') send(res, 200, await vpns(me));
      else if (url.pathname === '/vpns' && req.method === 'POST') {
        const { name, type, gateway, servercert } = await json(req);
        addVpn(me, String(name ?? ''), { type, gateway, servercert });
        send(res, 200, 'saved');
      } else {
        const match = /^\/vpns\/([^/]+)(?:\/(signins|connection))?$/.exec(url.pathname);
        if (!match) throw new HttpError(404, 'not found');
        const name = decodeURIComponent(match[1]);
        if (!match[2] && req.method === 'DELETE') {
          try { await removeVpn(me, name); } finally { await closeUnlent(); }
          send(res, 200, 'ok');
        } else if (match[2] === 'connection' && req.method === 'DELETE') {
          try { await disconnectVpn(me, name); } finally { await closeUnlent(); }
          send(res, 200, 'ok');
        }
        else if (match[2] === 'signins' && req.method === 'POST') {
          const since = Date.now(), id = await startVpnSignIn(me, name);
          send(res, 200, { id, expires: new Date(since + Number(process.env.RF_SIGNIN_S ?? 600) * 1000).toISOString() });
        } else throw new HttpError(404, 'not found');
      }
    }
    // Deployment website catalog (.rf/websites.json) & reusable host packs (.rf/host-packs.json):
    // admins own definitions, hosts, packs, archiving, and discovery probes; users read active sites and sign in.
    else if (url.pathname === '/websites' && req.method === 'GET') {
      send(res, 200, catalogView(me, me.role === 'admin' && url.searchParams.get('all') === '1'));
    }
    else if (url.pathname === '/websites' && req.method === 'POST') {
      const data = await json(req);
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      send(res, 200, await addCatalogSite(me, String(data.name ?? ''), data, () => recheckRequest(req), { publicUrl: pub, requestHost: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] }));
    }
    else if (/^\/websites\/[^/]+$/.test(url.pathname) && req.method === 'PATCH') {
      const change = await json(req);
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      const originOpts: WebsiteOriginCheckOpts = { publicUrl: pub, requestHost: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] };
      const closingRuns: Promise<{ ok: true } | { ok: false; err: unknown }>[] = [];
      const startClose = () => { closingRuns.push(settleClose(closeUnlent())); };
      let opErr: unknown;
      let hasOpErr = false;
      try { await setCatalogSite(me, decodeURIComponent(url.pathname.split('/')[2]), change, () => recheckRequest(req), startClose, originOpts); }
      catch (e) { opErr = e; hasOpErr = true; }
      const runResults = await Promise.all(closingRuns);
      if (hasOpErr) throw opErr;
      const failedRun = runResults.find((r): r is { ok: false; err: unknown } => !r.ok);
      if (failedRun) throw failedRun.err;
      send(res, 200, 'ok');
    }
    else if (/^\/websites\/[^/]+\/hosts$/.test(url.pathname) && req.method === 'POST') {
      const data = await json(req), slug = decodeURIComponent(url.pathname.split('/')[2]), host = String(data.host ?? '');
      if (data.allowInternal !== undefined && typeof data.allowInternal !== 'boolean') throw new HttpError(400, 'allowInternal: true or false');
      if (data.readOnly !== undefined && typeof data.readOnly !== 'boolean') throw new HttpError(400, 'readOnly: true or false');
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      await addCatalogHost(me, slug, host, () => recheckRequest(req), {
        ...(data.readOnly !== undefined && { readOnly: data.readOnly }),
        ...(data.allowInternal !== undefined && { confirmInternal: data.allowInternal }),
        publicUrl: pub,
        requestHost: req.headers.host,
        forwardedHost: req.headers['x-forwarded-host'],
      });
      send(res, 200, 'ok');
    }
    else if (/^\/websites\/[^/]+\/hosts\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
      const closingRuns: Promise<{ ok: true } | { ok: false; err: unknown }>[] = [];
      const startClose = () => { closingRuns.push(settleClose(closeUnlent())); };
      let opErr: unknown;
      let hasOpErr = false;
      try { await removeCatalogHost(me, decodeURIComponent(url.pathname.split('/')[2]), decodeURIComponent(url.pathname.split('/')[4]), startClose); }
      catch (e) { opErr = e; hasOpErr = true; }
      const runResults = await Promise.all(closingRuns);
      if (hasOpErr) throw opErr;
      const failedRun = runResults.find((r): r is { ok: false; err: unknown } => !r.ok);
      if (failedRun) throw failedRun.err;
      send(res, 200, 'ok');
    }
    else if (/^\/websites\/[^/]+\/probe$/.test(url.pathname) && req.method === 'POST') {
      const slug = decodeURIComponent(url.pathname.split('/')[2]), data = await json(req);
      const started = await startProbe(me, slug, String(data.header ?? ''), () => recheckRequest(req));
      send(res, 200, { ...started, view: `/probes/${started.id}/view?drive` });
    }
    else if (/^\/probes\/\w+\/view$/.test(url.pathname) && req.method === 'GET') {
      const id = url.pathname.split('/')[2];
      if (me.role !== 'admin' || !isProbe(me.email, id)) throw new HttpError(404, 'no such probe');
      sendLiveView(res, await viewPage(id));
    }
    else if (/^\/probes\/\w+\/finish$/.test(url.pathname) && req.method === 'POST') {
      send(res, 200, await finishProbe(me, url.pathname.split('/')[2], true));
    }
    else if (/^\/probes\/\w+$/.test(url.pathname) && req.method === 'DELETE') {
      send(res, 200, await finishProbe(me, url.pathname.split('/')[2], false));
    }
    else if (url.pathname === '/host-packs' && req.method === 'GET') {
      send(res, 200, hostPacksView());
    }
    else if (/^\/host-packs\/[^/]+$/.test(url.pathname) && req.method === 'PUT') {
      const data = await json(req), name = decodeURIComponent(url.pathname.split('/')[2]);
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      const originOpts: WebsiteOriginCheckOpts = { publicUrl: pub, requestHost: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] };
      const closingRuns: Promise<{ ok: true } | { ok: false; err: unknown }>[] = [];
      const startClose = () => { closingRuns.push(settleClose(closeUnlent())); };
      let pack;
      let opErr: unknown;
      let hasOpErr = false;
      try { pack = await setHostPack(me, name, data, startClose, () => recheckRequest(req), originOpts); }
      catch (e) { opErr = e; hasOpErr = true; }
      const runResults = await Promise.all(closingRuns);
      if (hasOpErr) throw opErr;
      const failedRun = runResults.find((r): r is { ok: false; err: unknown } => !r.ok);
      if (failedRun) throw failedRun.err;
      send(res, 200, pack);
    }
    else if (/^\/host-packs\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
      removeHostPack(me, decodeURIComponent(url.pathname.split('/')[2]));
      send(res, 200, 'ok');
    }
    // Website proposals (.rf/website-requests.json): users propose websites for deployment catalog; admins endorse or decline.
    else if (url.pathname === '/website-requests' && req.method === 'GET') {
      send(res, 200, visibleWebsiteRequests(me));
    }
    else if (url.pathname === '/website-requests' && req.method === 'POST') {
      const data = await json(req);
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      send(res, 200, await proposeWebsiteRequest(me, data, () => recheckRequest(req), { publicUrl: pub, requestHost: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] }));
    }
    else if (/^\/website-requests\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
      send(res, 200, withdrawWebsiteRequest(me, decodeURIComponent(url.pathname.split('/')[2])));
    }
    else if (/^\/website-requests\/[^/]+\/endorse$/.test(url.pathname) && req.method === 'POST') {
      const data = await json(req);
      let pub: string | undefined;
      try { pub = publicOrigin(); } catch {}
      send(res, 200, await endorseWebsiteRequest(me, decodeURIComponent(url.pathname.split('/')[2]), data, () => recheckRequest(req), { publicUrl: pub, requestHost: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] }));
    }
    else if (/^\/website-requests\/[^/]+\/decline$/.test(url.pathname) && req.method === 'POST') {
      const data = await json(req);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'request body must be a JSON object');
      if (data.note !== undefined && typeof data.note !== 'string') throw new HttpError(400, 'note: text');
      send(res, 200, declineWebsiteRequest(me, decodeURIComponent(url.pathname.split('/')[2]), data.note ?? ''));
    }
    // Active deployment websites + any custom/archived login handles the person holds.
    else if (url.pathname === '/logins/sites' && req.method === 'GET') {
      const person = url.searchParams.get('person') ?? me.email;
      if (person !== me.email && me.role !== 'admin') throw new HttpError(403, `${person}'s websites are theirs`);
      send(res, 200, sitesForPerson(person, me));
    }
    // Grants: a person asks to use their login to a website in a workspace, whose owners approve or deny it, and revoke it, as its
    // person may withdraw it; revoked, that person's run browsers there in the workspace close at once.
    else if (url.pathname === '/grants' && req.method === 'GET') send(res, 200, visible(me));
    else if (url.pathname === '/grants' && req.method === 'POST') {
      const { site, workspace, reason } = await json(req);
      send(res, 200, await ask(me, String(site ?? ''), String(workspace ?? ''), String(reason ?? ''), () => recheckRequest(req)));
    }
    else if (/^\/grants\/\w+$/.test(url.pathname) && req.method === 'POST') {
      const { approve, text } = await json(req);
      send(res, 200, (decide(me, url.pathname.slice(8), approve === true, String(text ?? '')), 'ok'));
    }
    else if (/^\/grants\/\w+$/.test(url.pathname) && req.method === 'DELETE') {
      revoke(me, url.pathname.slice(8));
      await closeUnlent();
      send(res, 200, 'ok');
    }
    else if (/^\/logins\/web\/[^/]+$/.test(url.pathname) && req.method === 'POST') {
      const site = decodeURIComponent(url.pathname.slice(12)), data = await json(req), header = String(data.header ?? ''), handle = typeof data.handle === 'string' ? data.handle : undefined, since = Date.now();
      if (data.createOnly !== undefined && typeof data.createOnly !== 'boolean') throw new HttpError(400, 'createOnly: true or false');
      const createOnly = data.createOnly === true;
      const id = await startSignIn(me.email, site, header, me, () => recheckRequest(req), handle !== undefined || createOnly ? { ...(handle !== undefined && { handle }), ...(createOnly && { createOnly: true }) } : undefined);
      send(res, 200, { id, expires: new Date(since + Number(process.env.RF_SIGNIN_S ?? 600) * 1000).toISOString() });
    }
    // What a person's login offers that they add themselves: Microsoft 365's sources and Databricks' warehouses.
    else if (/^\/logins\/[^/]+\/offers$/.test(url.pathname) && req.method === 'POST') {
      const id = decodeURIComponent(url.pathname.split('/')[2]), add = String((await json(req)).add ?? '');
      const check = () => { recheckRequest(req); };
      await (id === 'm365' ? offer(me.email, add, check) : addWarehouse(me.email, id, add, check));
      recheckRequest(req);
      send(res, 200, (track(me.email), 'ok'));
    }
    else if (/^\/logins\/[^/]+\/offers\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
      const [, , id, , o] = url.pathname.split('/').map(decodeURIComponent);
      // A service's path disconnected has no index to forget.
      const indexed = logins(me.email).find(l => l.id === id)?.kind !== 'service';
      send(res, 200, (unoffer(me.email, id, o), indexed && forget(me.email, o), await closeUnlent(), 'ok'));
    }
    else if (/^\/signins\/\w+\/view$/.test(url.pathname) && req.method === 'GET') {
      const id = url.pathname.split('/')[2];
      if (!isSignIn(me.email, id) && !(can(me, 'vpn') && isVpnSignIn(me.email, id))) throw new HttpError(404, 'no such sign-in');
      sendLiveView(res, await viewPage(id));
    }
    else if (/^\/runs\/\w+\/[a-z0-9-]+\/view$/.test(url.pathname) && req.method === 'GET') {
      const [, , id, site] = url.pathname.split('/'), sid = url.searchParams.get('sid');
      const b = watched(me, id, site, 'watch', sid);
      if (b.guarded && url.searchParams.has('drive') && (!sid || url.searchParams.get('manual') !== '1'))
        throw new HttpError(409, 'confirm manual control for this guarded browser from its instance page');
      const html = await viewPage(b.id).catch(e => {
        if (!b.guarded) throw e;
        throw new HttpError(502, 'guarded browser view is unavailable');
      });
      if (b.guarded) watched(recheckRequest(req) ?? me, id, site, 'watch', b.id);
      sendLiveView(res, html, b.guarded);
    }
    else if (/^\/runs\/\w+\/[a-z0-9-]+\/view\/activity$/.test(url.pathname) && req.method === 'GET') {
      const [, , id, site] = url.pathname.split('/');
      const num = (k: string) => { const v = url.searchParams.get(k); return v !== null ? Number(v) || 0 : undefined; };
      const httpAfter = num('httpAfter'), cdpAfter = num('cdpAfter');
      const query = (httpAfter !== undefined || cdpAfter !== undefined) ? { httpAfter, cdpAfter } : (num('after') ?? 0);
      const b = watched(me, id, site, 'watch', url.searchParams.get('sid'));
      const data = await viewActivity(b.id, query).catch(e => {
        if (!b.guarded || (e instanceof HttpError && e.status === 404)) throw e;
        throw new HttpError(502, 'guarded browser activity is unavailable');
      });
      if (b.guarded) watched(recheckRequest(req) ?? me, id, site, 'watch', b.id);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data));
    }
    else if (/^\/runs\/\w+\/[a-z0-9-]+\/close$/.test(url.pathname) && req.method === 'POST') {
      if (verifyOnly) throw new HttpError(403, 'server is read-only');
      const [, , id, site] = url.pathname.split('/');
      const t = tree(), inst = instance(id), ws = t.workspaces[t.series[inst.seriesId].workspace];
      mustWork(me, ws);
      const owner = ownerOf(inst).by;
      if (owner !== me.email && !canManage(me, ws))
        throw new HttpError(403, `only ${owner ? `its series owner, ${owner}, ` : ''}the workspace's owners and admins stop its browser`);
      recheckRequest(req);
      const a = active.get(inst.id), sid = url.searchParams.get('sid'), b = a?.browsers?.view(site, sid);
      if (!b || (b.guarded && !sid)) throw new HttpError(404, `no matching browser of a run on ${site} to close`);
      await a!.browsers!.close(site, { by: me.email });
      send(res, 200, 'ok');
    }
    // Saved, a login may be kept alive, by those granted keepalive; or thrown away.
    else if (/^\/signins\/\w+$/.test(url.pathname) && req.method === 'POST') {
      const id = url.pathname.slice(9);
      if (can(me, 'vpn') && isVpnSignIn(me.email, id)) {
        try { await saveVpnSignIn(me, id, () => recheckRequest(req)); } finally { await closeUnlent(); }
        send(res, 200, 'ok');
      } else {
        const { keepalive } = await json(req);
        if (keepalive !== undefined && !can(me, 'keepalive')) throw new HttpError(403, 'keeping a login alive is for admins and those they grant keepalive: ask an admin');
        send(res, 200, (await endSignIn(me.email, id, true, keepalive, () => recheckRequest(req)), 'ok'));
      }
    }
    else if (/^\/signins\/\w+$/.test(url.pathname) && req.method === 'DELETE') {
      const id = url.pathname.slice(9);
      if (can(me, 'vpn') && isVpnSignIn(me.email, id)) {
        await cancelVpnSignIn(me, id);
        await closeUnlent();
      } else await endSignIn(me.email, id, false);
      send(res, 200, 'ok');
    }
    // Your own OpenRouter key, checked with OpenRouter as you save it, and whether your runs use it: a new one, or not using it, ends
    // its running out of credits.
    else if (url.pathname === '/logins/openrouter' && req.method === 'PUT') {
      const { key, enabled } = await json(req), was = logins(me.email).find(l => l.id === 'openrouter'), k = String(key ?? '').trim();
      if (!k && !was) throw new HttpError(400, 'your OpenRouter key: paste it to save it');
      if (k && !(await fetch(`${upstreams['openrouter.ai'] ?? 'https://openrouter.ai'}/api/v1/key`, { headers: { authorization: `Bearer ${k}` } })).ok) throw new HttpError(400, 'OpenRouter refused this key');
      recheckRequest(req);
      saveLogin(me.email, { id: 'openrouter', kind: 'key', name: 'OpenRouter', since: k ? new Date().toISOString() : was!.since, offers: [], enabled: !!enabled, ...(!k && enabled && was!.expired && { expired: true }) }, k || undefined);
      send(res, 200, 'saved');
    }
    else if (url.pathname.startsWith('/logins/') && req.method === 'DELETE') send(res, 200, (signOut(me.email, decodeURIComponent(url.pathname.slice(8))), url.pathname === '/logins/m365' && forget(me.email), await closeUnlent(), 'ok'));
    else if (url.pathname === '/users' || url.pathname.startsWith('/users/')) await admin(me, req, res, url);
    else if (url.pathname === '/skills' || url.pathname.startsWith('/skills/')) await skillsRoute(me, req, res, url);
    else if (url.pathname === '/connections' || url.pathname.startsWith('/connections/')) await connectionsRoute(me, req, res, url);
    else throw new HttpError(404, 'not found');
  } catch (err) {
    if (res.headersSent) res.destroy();
    else if (err instanceof WebsiteRequestConflictError) send(res, err.status, { error: err.message, existing: err.existing, exactMatch: err.exactMatch });
    else send(res, err instanceof HttpError ? err.status : 500, (err as Error).message);
  }
});
// A live view's websockets pass through to the browser service: a sign-in's, its own person's, to watch or drive, and a run's
// browser's, to watch (watched), or to drive for the person whose login it's in. Only from the server's own pages: the session
// cookie, SameSite=Lax, goes with a sibling subdomain's requests too.
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  if (verifyOnly) return socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
  const me = req.headers.origin === publicOrigin() ? session(req) : null, url = URL.parse(req.url!, 'http://x'), path = url?.pathname ?? '';
  const signIn = /^\/signins\/(\w+)\/(view\/(?:watch|drive))$/.exec(path), probe = /^\/probes\/(\w+)\/(view\/(?:watch|drive))$/.exec(path), run = /^\/runs\/(\w+)\/([a-z0-9-]+)\/view\/(watch|drive)$/.exec(path);
  let to, handoff: ReturnType<Browsers['beginManual']> | undefined;
  if (me && signIn && (isSignIn(me.email, signIn[1]) || can(me, 'vpn') && isVpnSignIn(me.email, signIn[1]))) {
    to = `/sessions/${signIn[1]}/${signIn[2]}`;
    const may = () => { const now = session(req); return now?.email === me.email && (isSignIn(now.email, signIn[1]) || can(now, 'vpn') && isVpnSignIn(now.email, signIn[1])); };
    const cut = (id: string) => id === 'tree' && !may() && socket.destroy();
    changes.on('change', cut);
    socket.on('close', () => changes.off('change', cut));
  }
  if (me && probe && me.role === 'admin' && isProbe(me.email, probe[1])) {
    to = `/sessions/${probe[1]}/${probe[2]}`;
    const may = () => { const now = session(req); return now?.email === me.email && now.role === 'admin' && isProbe(now.email, probe[1]); };
    const cut = (id: string) => id === 'tree' && !may() && socket.destroy();
    changes.on('change', cut);
    socket.on('close', () => changes.off('change', cut));
  }
  if (me && run) try {
    const sid = url!.searchParams.get('sid'), how = run[3], w = watched(me, run[1], run[2], how, sid);
    // It lasts while this authenticated person has access to this exact browser, not a later run's browser on the same site.
    const may = () => {
      const now = session(req);
      try { return now?.email === me.email && watched(now, run[1], run[2], how, w.id).browsers === w.browsers; }
      catch { return false; }
    };
    if (how === 'drive') {
      if (w.guarded) {
        if (!sid || url!.searchParams.get('manual') !== '1') throw new HttpError(404, 'no matching manual handoff');
        handoff = w.browsers.beginManual(run[2], me.email, sid, socket, may, () => {
          if (active.get(w.inst.id)?.browsers === w.browsers) kick(w.inst, true);
        });
      } else {
        if (url!.searchParams.has('manual')) throw new HttpError(404, 'no matching manual handoff');
        w.browsers.drive(run[2], me.email, socket);
      }
    }
    to = `/sessions/${w.id}/view/${how}`;
    if (!handoff) {
      const cut = (id: string) => id === 'tree' && !may() && socket.destroy();
      changes.on('change', cut);
      socket.on('close', () => changes.off('change', cut));
    }
  } catch {}
  if (!to) return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  closeOnLogout(req, socket);
  passUpgrade(req, socket, head, to, undefined, handoff);
});
// An update drains the server before it stops it (waker.ts drain()), heard before top-level awaits yield, as Node ends on a
// SIGUSR2 it doesn't handle.
process.on('SIGUSR2', () => { if (!verifyOnly) drain(); });
process.on('SIGHUP', () => {
  try {
    const cfg = reloadExecPolicyConfig({ strict: true });
    configureExecPolicy(cfg);
    const scopes = getExecPolicyScopes();
    const scopeInfo = scopes.workspaces.size || scopes.series.size
      ? `, scopes=${scopes.workspaces.size}w/${scopes.series.size}s`
      : '';
    console.log(`reloaded execpolicy config (mode=${cfg.mode}${cfg.decide ? `, model=${cfg.decide.model}` : ''}${scopeInfo})`);
  } catch (e) {
    console.error('execpolicy config reload failed; keeping previous config:', (e as Error).message);
  }
});
let browserReap: Awaited<ReturnType<typeof startBrowserReap>> | undefined;
if (!verifyOnly) {
  dropTornLine(join(rfDir(), 'log.jsonl'));
  let retryMig: ReturnType<typeof setInterval> | undefined;
  const armLocalRecovery = () => {
    if (process.env.RF_BROWSER_URL || retryMig) return;
    retryMig = setInterval(() => {
      try { migrateBrowserManifests(); } catch (e) { console.error('migrating browser manifests:', e); }
      try { resumePendingBrowserJudgments(); } catch (e) { console.error('resuming pending browser judgments:', e); }
      if (!hasPendingBrowserRecovery() && retryMig) {
        clearInterval(retryMig);
        retryMig = undefined;
      }
    }, 30_000);
    retryMig.unref();
  };
  if (!process.env.RF_BROWSER_URL) registerLocalRecoveryRetry(armLocalRecovery);
  try { migrateBrowserManifests(); } catch (e) { console.error('migrating browser manifests:', e); }
  try { resumePendingBrowserJudgments(); } catch (e) { console.error('resuming pending browser judgments:', e); }
  if (process.env.RF_BROWSER_URL) {
    browserReap = await startBrowserReap();
  } else if (hasPendingBrowserRecovery()) {
    armLocalRecovery();
  }
  await reapVpns().catch(e => console.error('the tunnel service: tunnels a restart left may still be open, and VPNs fail until it answers', e));
}
// A stop, as an update's, cuts the runs (waker.ts stop()) and exits once what they had sent is answered and logged, within 10 s.
process.on('SIGTERM', async () => {
  browserReap?.stop();
  if (verifyOnly) process.exit();
  stop();
  await Promise.all([callsAnswered(10_000), drainVerdicts(2_000), drainBrowserJudgments(2_000), drainGit(10_000)]);
  process.exit();
});
server.listen(port, host, () => {
  const boundPort = (server.address() as AddressInfo).port;
  if (port === 0) bindPublicOriginPort(boundPort);
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  if (verifyOnly) return console.log(`rollforward on http://${displayHost}:${boundPort}, data in ${root} (verification only)`);
  startIndexing();
  startWaking(browserReap);
  // Lapse pending grants (both website and service) every minute even in browserless setups; gate keepAlive() on RF_BROWSER_URL.
  setInterval(() => {
    lapse();
    if (process.env.RF_BROWSER_URL) keepAlive().catch(e => console.error('keeping logins alive:', e));
  }, 60_000).unref();
  // The server's OpenRouter keys, as soon as it starts, every RF_KEY_TTL_MS, and 30 s after each UTC midnight, when OpenRouter resets
  // daily limits, so calls go back to the first key at once (connections.ts serverKey()).
  if (process.env.OPENROUTER_API_KEY) keyStatus();
  setInterval(() => { if (process.env.OPENROUTER_API_KEY) keyStatus(); }, Number(process.env.RF_KEY_TTL_MS ?? 180_000)).unref();
  const midnight = () => setTimeout(() => { if (process.env.OPENROUTER_API_KEY) refreshKeys(); midnight(); }, 86_400_000 - (Date.now() % 86_400_000) + 30_000).unref();
  midnight();
  checkLogins(connections().map(loginOf).flatMap(l => l.scope ? [l] : []));
  console.log(`rollforward on http://${displayHost}:${boundPort}, data in ${root}${process.env.RF_TODAY ? `, skills take today as ${process.env.RF_TODAY} (RF_TODAY)` : ''}`);
});
