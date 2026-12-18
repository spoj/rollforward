import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, type Entry, type Instance } from './store.ts';
import { canWork, changes, fileView, key, readJson, readView, replaceFile, rfDir, touchView, tree, treeView, type Tree } from './system.ts';
import { asPerson, can, usersView, type User } from './auth.ts';
import { saveSeriesSettings, seriesSettings, type Authority, type SeriesConsent, type SeriesSettings } from './series.ts';
import { seriesDir } from './store.ts';
import service from './connections/service.ts';
import { lastUpTo, logIndex } from './messages.ts';
import { getCatalogSite } from './websites.ts';
import { isDisallowedHost } from './shared/hosts.ts';

// Every login is personal: a person's sign-in to Microsoft 365, Databricks or a website, their opt-in to a deployment's service,
// or their own OpenRouter key, which, `enabled`, their runs use in place of the server's (connections.ts), kept in .rf/people/<id>/. logins.json
// lists them, each with what it offers a run, such as a mailbox, a site or a SQL warehouse; each login's secret (Microsoft's refresh
// token, a website's saved browser state) is sealed in <login id>.sealed with AES-256-GCM, its person and id as authenticated data,
// so a record copied into another person's folder won't open. Runs use their captured owner's explicitly selected series credentials.
export type Offer = { id: string; name: string; label?: string };
// A service's login says, as it's read, whether its connection asks workspace approval for each path (`approval`).
export type Login = { id: string; kind: string; name: string; site?: string; legacyHeader?: string; account?: string; since: string; generation?: string; offers: Offer[]; expired?: boolean; scopes?: string[]; enabled?: boolean; keepalive?: string; approval?: boolean };

export const loginSiteId = (l: Pick<Login, 'id' | 'site'>) => l.site ?? (l.id.startsWith('web:') ? l.id.slice(4) : l.id);
export function grantMatchesLogin(g: { site: string; catalogSite?: string }, login?: Pick<Login, 'id' | 'site'>): boolean {
  const handle = g.site.startsWith('web:') ? g.site.slice(4) : g.site;
  if (!login) return g.catalogSite === undefined || g.catalogSite === handle;
  const resolved = loginSiteId(login);
  if (g.catalogSite !== undefined) return resolved === g.catalogSite;
  return login.site === undefined || login.site === handle;
}
export const loginGeneration = (l?: Login) => l?.generation ?? l?.since;
export const personDir = (email: string) => join(rfDir(), 'people', createHash('sha256').update(email).digest('hex').slice(0, 16));
const list = (email: string) => join(personDir(email), 'logins.json');

export function logins(email: string): Login[] {
  const path = list(email);
  const all = fileView<readonly Login[]>(path, () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []), 'people/*/logins.json');
  let conns: Record<string, any> | undefined;
  return all.map(l => {
    if (l.kind !== 'service') return l;
    conns ??= readView<Record<string, any>>('connections.json', {});
    const c = conns[l.id];
    const fresh = c?.type === 'service' ? service.login({ name: l.id, ...c }) : undefined;
    // A person connects a service's paths one by one: their login offers those of the admin's current paths they connected.
    const mine = new Set(l.offers.map(o => o.id));
    const { approval: _was, ...rest } = l;
    return { ...rest, ...(fresh && { name: fresh.name }), ...(c?.approval && { approval: true }), offers: fresh ? fresh.offers.filter(o => mine.has(o.id)) : [] };
  });
}

// A service connection's offer, NAME:PREFIX, and the connection, if it's a service's current path.
export function serviceOf(offer: string, conns = readView<Record<string, any>>('connections.json', {})): { name: string; c: Record<string, any> } | undefined {
  const at = offer.indexOf(':'), name = offer.slice(0, at), c = at > 0 ? conns[name] : undefined;
  return c?.type === 'service' && c.paths?.includes(offer.slice(at + 1)) ? { name, c } : undefined;
}
// Whether a person's use of an offer in a workspace waits on its owners' approval: a path of a service set --approval true.
export const needsGrant = (offer: string, conns?: Record<string, any>) => !!serviceOf(offer, conns)?.c.approval;
type GrantLike = { state: string; site: string; person: string; workspace: string; kind?: string };
export const serviceGranted = (grants: readonly GrantLike[], person: string, offer: string, workspace: string) =>
  grants.some(g => g.kind === 'service' && g.state === 'approved' && g.site === offer && g.person === person && g.workspace === workspace);

// Connecting a service, or one of its paths: no sign-in or secret, the person's opt-in to the admin's paths, kept as they choose.
export function connectService(email: string, id: string, offer?: string) {
  const conns = readView<Record<string, any>>('connections.json', {}), c = conns[id];
  if (c?.type !== 'service') throw new HttpError(404, 'no service connection with that login');
  const fresh = service.login({ name: id, ...c });
  if (offer !== undefined && !fresh.offers.some(o => o.id === offer)) throw new HttpError(404, `${id} has no path ${offer}`);
  const had = logins(email).find(l => l.id === id);
  const keep = new Set([...(had?.offers ?? []).map(o => o.id), ...(offer === undefined ? fresh.offers.map(o => o.id) : [offer])]);
  saveLogin(email, { ...fresh, offers: fresh.offers.filter(o => keep.has(o.id)), since: had?.since ?? new Date().toISOString() });
}

// A login that becomes usable, new or signed in again after it expired, wakes the runs that waited for it (waker.ts).
export function saveLogin(email: string, login: Login, secret?: string) {
  const cur = logins(email), was = cur.find(l => l.id === login.id);
  mkdirSync(personDir(email), { recursive: true, mode: 0o700 });
  if (secret !== undefined) seal(email, login.id, secret);
  const path = list(email);
  replaceFile(path, JSON.stringify([...cur.filter(l => l.id !== login.id), login], null, 1));
  touchView(path);
  changes.emit('offers-withdrawn', email, (was?.offers ?? []).filter(o => !login.offers.some(n => n.id === o.id)).map(o => o.id));
  changes.emit('change', 'tree');
  if ((!was || was.expired) && !login.expired) changes.emit('login', email, login.id, login.name);
}

// A secret of a person's, in their folder, which `secret` reads back.
export function seal(email: string, id: string, secret: string) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key('seal.key'), iv).setAAD(Buffer.from(`${email}\n${id}`));
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  replaceFile(join(personDir(email), `${id}.sealed`), Buffer.concat([iv, c.getAuthTag(), body]));
}

export function secret(email: string, id: string): string {
  const b = readFileSync(join(personDir(email), `${id}.sealed`));
  const d = createDecipheriv('aes-256-gcm', key('seal.key'), b.subarray(0, 12)).setAAD(Buffer.from(`${email}\n${id}`));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// Signing out deletes the record, and a website's token with it.
export function signOut(email: string, id: string) {
  const cur = logins(email), was = cur.find(l => l.id === id);
  if (!was) throw new HttpError(404, `you have no login ${id}`);
  for (const s of [id, `${id}.header`]) rmSync(join(personDir(email), `${s}.sealed`), { force: true });
  const path = list(email);
  replaceFile(path, JSON.stringify(cur.filter(l => l.id !== id), null, 1));
  touchView(path);
  changes.emit('offers-withdrawn', email, was.offers.map(o => o.id));
  changes.emit('change', 'tree');
  if (id === 'openrouter' && was.expired && was.enabled) changes.emit('login', email, id, was.name);
}

export function forgetLogins(email: string) {
  rmSync(personDir(email), { recursive: true, force: true });
  touchView(list(email));
}

// An offer its person added, such as a Microsoft 365 source or a Databricks warehouse, taken off their login.
export function unoffer(email: string, id: string, offer: string) {
  const login = logins(email).find(l => l.id === id);
  if (!login) throw new HttpError(404, `you have no login ${id}`);
  if (login.kind === 'service') {
    if (!login.offers.some(o => o.id === offer)) throw new HttpError(404, `you haven't connected ${offer}`);
    // A service's last path disconnected is the service disconnected.
    if (login.offers.length === 1) return signOut(email, id);
  }
  saveLogin(email, { ...login, offers: login.offers.filter(o => o.id !== offer) });
}

// Ticks name offers of the person's own logins.
export function checkTicks(email: string, ticks: unknown, workspace?: string, existingTicks?: readonly string[]): string[] {
  const myLogins = logins(email);
  const mine = new Set(myLogins.flatMap(l => l.offers.map(o => o.id)));
  if (!Array.isArray(ticks) || !ticks.every(t => typeof t === 'string' && mine.has(t))) throw new HttpError(400, `logins must be offers of your own logins: ${JSON.stringify(ticks)}`);
  if (workspace) {
    const grants = Object.values(readJson<Record<string, { state: string; site: string; catalogSite?: string; person: string; workspace: string; kind?: string }>>('grants.json', {}));
    const byId = new Map(myLogins.map(l => [l.id, l]));
    const disallow = readView<string[]>('disallow.json', []);
    const retained = new Set(existingTicks ?? []);
    const conns = readView<Record<string, any>>('connections.json', {});
    for (const o of ticks) {
      if (needsGrant(o, conns)) {
        if (!serviceGranted(grants, email, o, workspace))
          throw new HttpError(400, `${o} needs your approved workspace grant; ask to use it under Logins, in its service's paths, before selecting it`);
        continue;
      }
      if (!o.startsWith('web:')) continue;
      const handle = o.slice(4);
      const login = byId.get(o);
      if (!grants.some(g => g.state === 'approved' && g.site === handle && g.person === email && g.workspace === workspace && grantMatchesLogin(g, login)))
        throw new HttpError(400, 'website credentials require your approved workspace grant; ask under Logins before selecting them');
      const catalogId = login ? loginSiteId(login) : handle;
      const site = getCatalogSite(catalogId);
      if (!site || site.status !== 'active') {
        if (retained.has(o)) continue;
        throw new HttpError(400, `website ${handle} is archived or no longer configured in this deployment`);
      }
      const startHost = URL.parse(site.url)?.hostname ?? '';
      if (disallow.length > 0 && isDisallowedHost(disallow, startHost)) {
        if (retained.has(o)) continue;
        throw new HttpError(403, `${startHost} is disallowed by deployment policy`);
      }
    }
  }
  return ticks;
}

// Historical instance runners came from creation, copying or assignment.
const MADE = ['create', 'duplicate', 'takeover', 'assign'];
const ranBy = (e: Entry) => e.op === 'assign' ? e.to as string : e.by;

// Who ran an instance as an entry, by its seq, was made, as the page shows history and costs count runs.
export const runnerAt = (log: Entry[], seq: number) => {
  const ix = logIndex(log);
  return ranBy(MADE.flatMap(op => lastUpTo(ix.byOp.get(op), seq - 1) ?? []).reduce((a, b) => (b.seq > a.seq ? b : a)));
};

export function ownerOf(inst: Instance | string, t?: Tree, settings?: SeriesSettings): { by: string; logins: string[]; epoch: number; workspace: string; consent?: SeriesConsent } {
  const sid = typeof inst === 'string' ? inst : inst.seriesId;
  const s = settings ?? seriesSettings(typeof inst === 'string' ? seriesDir(inst) : inst.series());
  return { by: s.owner ?? '', logins: s.consent?.logins ?? [], epoch: s.epoch, workspace: (t ?? treeView()).series[sid].workspace, consent: s.consent };
}

// Only repeat approval needs a run to keep the credential as well as the offer name. An old lease
// can't acquire new business authority by signing into another account under the same handle.
export const repeatCredential = (l: Login) => createHash('sha256').update(JSON.stringify([
  l.id, l.kind, l.account, l.site, loginGeneration(l), l.since, [...new Set(l.scopes?.map(s => s.toLowerCase()))].sort(),
])).digest('hex');

export function authority(inst: Instance | string): Authority {
  const t = treeView(), r = ownerOf(inst, t), p = asPerson(r.by);
  if (!p || !canWork(p, t.workspaces[r.workspace]))
    throw new HttpError(403, 'the series owner must be enabled and an owner or member of its workspace');
  if (!r.consent || r.consent.by !== r.by || r.consent.workspace !== r.workspace)
    throw new HttpError(403, 'the series owner must explicitly select credentials for ALL instances, including an empty selection');
  const lease: Authority = { version: 1, owner: r.by, epoch: r.epoch, workspace: r.workspace, logins: [...r.logins], autonomous: r.consent.autonomous };
  if (r.logins.length && can(p, 'repeat-approval')) {
    const selected = new Set(r.logins);
    lease.repeatCredentials = Object.fromEntries(logins(r.by).filter(l => !l.expired && loginGeneration(l) && l.offers.some(o => selected.has(o.id)))
      .map(l => [l.id, repeatCredential(l)]));
  }
  return lease;
}

export function sameAuthority(inst: Instance | string, lease: Authority, t?: Tree, settings?: SeriesSettings, us?: Record<string, User>): boolean {
  const tr = t ?? treeView(), r = ownerOf(inst, tr, settings), p = us ? (us[r.by] ? asPerson(r.by, us[r.by]) : null) : asPerson(r.by);
  return !!p && canWork(p, tr.workspaces[r.workspace])
    && lease.version === 1 && lease.owner === r.by && lease.epoch === r.epoch && lease.workspace === r.workspace
    && !!r.consent && r.consent.by === r.by && r.consent.workspace === r.workspace
    && lease.logins.every(l => r.logins.includes(l));
}

// Current consent authorizes a new run; execution uses only its captured, still-valid lease.
export function lender(inst: Instance, run?: number): { by: string; logins: string[] } {
  if (inst.id === 'try') {
    const started = logIndex(inst.log).runs.get(run)?.[0]!, lease = started.authority as Authority;
    const p = asPerson(lease.owner);
    if (!p || p.role !== 'admin') throw new HttpError(403, 'try requires an enabled admin');
    return { by: lease.owner, logins: lease.logins };
  }
  if (run === undefined) {
    const lease = authority(inst);
    return { by: lease.owner, logins: lease.logins };
  }
  const started = logIndex(inst.log).runs.get(run)?.[0]!, lease = started.authority as Authority | undefined;
  if (!lease || started.runner !== lease.owner || !sameAuthority(inst, lease))
    throw new HttpError(403, `run ${run}'s series authority has ended`);
  return { by: lease.owner, logins: [...lease.logins] };
}

changes.on('offers-withdrawn', (email: string, offers: string[]) => {
  for (const sid of Object.keys(treeView().series)) {
    const s = seriesSettings(seriesDir(sid));
    if (s.owner !== email || !s.consent?.logins.some(o => offers.includes(o))) continue;
    saveSeriesSettings(seriesDir(sid), { ...s, consent: { ...s.consent, logins: s.consent.logins.filter(o => !offers.includes(o)) }, epoch: s.epoch + 1, since: new Date().toISOString() });
  }
});

let checkingConsent = false;
// Every series' consent against its owner's current logins and grants, at each tree change: users.json and each owner's logins
// read once for them all, as a deployment has hundreds of series and this holds the event loop while it runs.
changes.on('change', (id: string) => {
  if (id !== 'tree' || checkingConsent) return;
  checkingConsent = true;
  try {
    const t = treeView(), us = usersView(), grants = Object.values(readView<Readonly<Record<string, { state: string; site: string; catalogSite?: string; person: string; workspace: string; kind?: string }>>>('grants.json', {}));
    const conns = readView<Record<string, any>>('connections.json', {});
    const offered = new Map<string, Map<string, Login>>();
    for (const [sid, meta] of Object.entries(t.series)) {
      const s = seriesSettings(seriesDir(sid));
      if (!s.consent) continue;
      const owner = s.owner!, p = us[owner] ? asPerson(owner, us[owner]) : null;
      let byOffer = offered.get(owner);
      if (!byOffer) {
        byOffer = new Map();
        for (const l of logins(owner)) for (const o of l.offers) byOffer.set(o.id, l);
        offered.set(owner, byOffer);
      }
      const ticks = s.consent.logins.filter(o => {
        const login = byOffer!.get(o);
        if (!login) return false;
        if (needsGrant(o, conns)) return serviceGranted(grants, s.owner!, o, meta.workspace);
        if (!o.startsWith('web:')) return true;
        return grants.some(g => g.state === 'approved' && g.site === o.slice(4) && g.person === s.owner && g.workspace === meta.workspace && grantMatchesLogin(g, login));
      });
      const works = !!p && canWork(p, t.workspaces[meta.workspace]) && s.consent.workspace === meta.workspace;
      if (works && ticks.length === s.consent.logins.length) continue;
      const { consent, ...rest } = s;
      saveSeriesSettings(seriesDir(sid), { ...rest, ...(works && { consent: { ...consent, logins: ticks } }), epoch: s.epoch + 1, since: new Date().toISOString() });
    }
  } finally { checkingConsent = false; }
});

// Honest post-recovery copy matching waker.ts: only autonomous runs auto-resume after re-sign-in.
export function resumeCopy(inst: Instance, run?: number): string {
  let autonomous = false;
  if (inst.id !== 'try' && run !== undefined) {
    const started = logIndex(inst.log).runs.get(run)?.[0];
    const lease = started?.authority as Authority | undefined;
    if (lease?.autonomous) {
      try { autonomous = Boolean(ownerOf(inst).consent?.autonomous); } catch {}
    }
  }
  return autonomous
    ? ', and the instance resumes automatically once they do'
    : '; once they do, the owner comments or wakes the instance to resume';
}

// The login a run may use for an offer: its lender's, if selected for the run and still offered.
export function use(inst: Instance, run: number, offer: string): { email: string; login: Login } {
  const { by, logins: ticked } = lender(inst, run);
  if (!ticked.includes(offer)) throw new HttpError(403, `${offer} is outside this run's selected series credentials; only its owner, ${by}, changes series credentials for future runs`);
  const login = logins(by).find(l => l.offers.some(o => o.id === offer));
  if (!login) throw Object.assign(new HttpError(409, `${by} no longer has a login offering ${offer}: they sign in again on the Logins page${resumeCopy(inst, run)}`), { login: offer.startsWith('web:') ? offer : offer.split(':')[0] });
  // A service path that needs approval needs it still, request by request, though the consent check drops a tick once it's revoked.
  if (inst.id !== 'try' && needsGrant(offer)) {
    const workspace = treeView().series[inst.seriesId]?.workspace ?? '';
    if (!serviceGranted(Object.values(readView<Record<string, GrantLike>>('grants.json', {})), by, offer, workspace))
      throw new HttpError(403, `${by} has no approved grant to use ${offer} in this workspace: they ask to use it on the Logins page, under its service's paths, and its owners approve it`);
  }
  return { email: by, login };
}
