import { HttpError, instancesBySeries, newId, type Entry, type Instance } from './store.ts';
import { act, canManage, canSee, canWork, isIn, readJson, readView, tree, treeView, writeJson } from './system.ts';
import { asPerson, users, usersView, type Me } from './auth.ts';
import { grantMatchesLogin, logins, loginSiteId, needsGrant, serviceOf, signOut, type Login } from './logins.ts';
import { seriesSettings } from './series.ts';
import { seriesDir } from './store.ts';
import { catalogSitesView, getCatalogSite } from './websites.ts';
import { disallowedView, isHostDisallowed } from './connections.ts';
import { isDisallowedHost } from './shared/hosts.ts';
import { redactEvidenceTarget } from './evidence-redaction.ts';

// Grants, in .rf/grants.json: a person's use of their login to a website in one workspace, (workspace, person, site). The person
// asks, with a reason, once they've signed in to it; one of the workspace's owners (or an admin where the workspace has none)
// approves or denies it, and may revoke it at any time, as the person may withdraw it; whoever may approve their own ask has it
// approved as they ask. A run's browser on a website opens only from its runner's login, and only where their grant in the
// instance's workspace is approved (browsers.ts). A request lapses a week after it was asked; a login to a website no approved grant
// uses is signed out a week after its sign-in; and once a person has nothing pending or approved for a website, as after a denial
// or a revocation, they're signed out of it.
// A path of a service set --approval true is granted alike: kind 'service', its site the offer, NAME:PREFIX, such as dms:sco/.
export type Grant = { workspace: string; person: string; site: string; kind?: 'service'; catalogSite?: string; reason: string; at: string; state: 'pending' | 'approved' | 'denied' | 'revoked' | 'lapsed'; by?: string; decided?: string; text?: string };
export { grantMatchesLogin };
export const grants = () => readJson<Record<string, Grant>>('grants.json', {});
// For what only reads them, as each sidebar does (system.ts readView); grants() stays for what changes them.
export const grantsView = (): Readonly<Record<string, Readonly<Grant>>> => readView('grants.json', {});
const save = (all: Record<string, Grant>) => writeJson('grants.json', all);
const WEEK = 7 * 86_400_000;
const live = (g: Readonly<Grant>) => g.state === 'pending' || g.state === 'approved';

// Whether a website's use is approved: for a person in a workspace, for a person anywhere, or for anyone.
export const approved = (site: string, person?: string, workspace?: string, login?: Pick<Login, 'id' | 'site'>) => Object.values(grantsView())
  .some(g => g.kind !== 'service' && g.state === 'approved' && g.site === site && (!person || g.person === person) && (!workspace || g.workspace === workspace) && (!login || grantMatchesLogin(g, login)));

// Each instance's browser closes since its latest duplication, read again only once its log grows.
const closes = new WeakMap<Instance, { n: number; rows: Entry[] }>();

export function visible(me: Me) {
  const t = treeView(), people = usersView();
  const shown = Object.entries(grantsView()).filter(([, g]) => {
    const w = t.workspaces[g.workspace];
    return Boolean(w) && ((g.person === me.email && canSee(me, w)) || canManage(me, w));
  });
  const counted = new Set(shown.filter(([, g]) => g.state === 'approved').map(([, g]) => g.workspace)), used = new Map<string, { runs: Set<string>; wrote: Set<string>; last: string | null }>();
  const instancesOf = instancesBySeries();
  for (const [sid, s] of Object.entries(t.series)) if (counted.has(s.workspace)) for (const inst of instancesOf(sid)) {
    let c = closes.get(inst);
    if (c?.n !== inst.log.length) closes.set(inst, c = { n: inst.log.length, rows: inst.log.slice(inst.log.findLastIndex(e => e.op === 'duplicate') + 1).filter(e => e.op === 'browser' && !e.action) });
    for (const e of c.rows) {
      const key = `${s.workspace} ${e.login} ${e.site}`, u = used.get(key) ?? { runs: new Set(), wrote: new Set(), last: null }, run = `${inst.id}:${e.run}`;
      used.set(key, u);
      u.runs.add(run);
      if ((e.writes as number) > 0) u.wrote.add(run);
      if (u.last === null || Date.parse(e.at) > Date.parse(u.last)) u.last = e.at;
    }
  }
  const loginsByPerson = new Map<string, Login[]>();
  const getLogins = (email: string) => {
    let ls = loginsByPerson.get(email);
    if (!ls) loginsByPerson.set(email, ls = logins(email));
    return ls;
  };
  const catalog = catalogSitesView(), disallow = disallowedView(), conns = readView<Record<string, any>>('connections.json', {});
  return shown.map(([id, g]) => {
    if (g.kind === 'service') {
      const s = serviceOf(g.site, conns), prefix = g.site.slice(g.site.indexOf(':') + 1), name = g.site.slice(0, g.site.indexOf(':'));
      const label = s?.c.labels?.[prefix], what = `${label ? `${label} (${g.site})` : g.site}, ${prefix} of https://${name}.rf.internal/`;
      const personName = people[g.person]?.name ?? g.person, workspaceName = t.workspaces[g.workspace].name;
      return {
        id, ...g, url: `https://${name}.rf.internal/${prefix}`, ...(label && { label }), ...(s?.c.description && { siteDescription: s.c.description }), personName, workspaceName,
        description: `${personName} asks that runs in ${workspaceName} use ${what} as them. Runs there can read and write whatever that path holds. Their reason: ${g.reason}. The reason is not an enforced limit.`,
        flags: [] as string[], adminOnly: false, adminWhy: '', ...(!s && { archived: true }), use: null,
      };
    }
    const login = getLogins(g.person).find(l => l.id === `web:${g.site}`);
    const catalogSite = g.catalogSite ?? (login && grantMatchesLogin(g, login) ? loginSiteId(login) : g.site);
    const website = Object.hasOwn(catalog, catalogSite) ? catalog[catalogSite] : undefined;
    const personName = people[g.person]?.name ?? g.person, workspaceName = t.workspaces[g.workspace].name;
    const u = used.get(`${g.workspace} ${g.person} ${g.site}`), use = g.state === 'approved' ? { runs: u?.runs.size ?? 0, wrote: u?.wrote.size ?? 0, last: u?.last ?? null } : null;
    const safeUrl = website ? redactEvidenceTarget(website.url) : '';
    const host = website ? (URL.parse(website.url)?.hostname ?? safeUrl) : g.site;
    const disallowed = website ? (disallow.length > 0 && isDisallowedHost(disallow, host)) : false;
    const archived = !website || website.status !== 'active';
    return {
      id, ...g, catalogSite, url: safeUrl, ...(website?.via && { via: website.via }), ...(website?.description && { siteDescription: website.description }), personName, workspaceName,
      description: `${personName} asks that runs in ${workspaceName} use their login to ${g.site} — ${safeUrl || host}${website?.via ? ` through client VPN ${website.via}` : ''}. Runs there can do whatever ${personName} can, including submitting and approving. Their reason: ${g.reason}. The reason is not an enforced limit.`,
      flags: [] as string[], adminOnly: false, adminWhy: '', ...(disallowed && { disallowed: true }), ...(archived && { archived: true }), use,
    };
  });
}

// Who approves a person's ask to use their website in a workspace: they do, as they ask, where they manage it; else its owners, by
// name, or an admin where it has none.
function approver(person: Me, workspace: string) {
  const t = tree(), w = t.workspaces[workspace], people = users();
  if (canManage(person, w)) return { self: true, who: isIn(person, w.owners) ? `an owner of ${w.name}` : 'an admin' };
  const owners = new Intl.ListFormat('en').format(w.owners.map(p => people[p]?.name ?? t.groups?.[p] ?? p));
  return { self: false, who: owners ? `${w.name}'s owners, ${owners}, to approve it` : 'an admin to approve it' };
}

// A run's refusal of a website for want of an approved grant, naming the next step and whose it is. A try's stand-in instance
// (cli.ts) is in no workspace.
export function unapproved(email: string, site: string, workspace?: string, login?: Pick<Login, 'id' | 'site'>) {
  if (!workspace) return `${email} has no approved grant to use ${site}: they ask for one on the Logins page, under ${site}; this run goes on without it`;
  const name = tree().workspaces[workspace].name, a = approver(asPerson(email)!, workspace);
  const curLogin = login ?? logins(email).find(l => l.id === `web:${site}`);
  const asked = Object.values(grants()).find(g => g.state === 'pending' && g.workspace === workspace && g.person === email && g.site === site && grantMatchesLogin(g, curLogin));
  return `${email} has no approved grant to use ${site} in ${name}, so this run goes on without it: ` + (asked
    ? `they asked for one on ${asked.at.slice(0, 10)}, which waits on ${a.self ? `them, as ${a.who}, to approve it under Waiting on you` : a.who}`
    : `they ask for one on the Logins page, under ${site}, choosing ${name}, ${a.self ? `and, as they're ${a.who}, it's approved at once` : `and it then waits on ${a.who}`}`);
}

// Asked by someone who may approve it, a request is approved at once, by them, as their approval of it would be.
export async function ask(me: Me, site: string, workspace: string, reason: string, recheck?: () => void): Promise<{ id: string; state: Grant['state']; said: string }> {
  if (serviceOf(site)) return askService(me, site, workspace, reason);
  const w = tree().workspaces[workspace], login = logins(me.email).find(l => l.id === `web:${site}`);
  if (!w || !canSee(me, w)) throw new HttpError(404, `no workspace ${workspace} of yours`);
  if (!canWork(me, w)) throw new HttpError(403, `you view ${w.name}: only its owners and members use logins there`);
  if (!login) throw new HttpError(409, `sign in to ${site} first, on the Logins page: you ask to use your login to it`);
  if (!reason.trim()) throw new HttpError(400, "a reason: what you'll use it for, for the workspace's owners");
  const catalogId = loginSiteId(login);
  const siteObj = getCatalogSite(catalogId);
  if (!siteObj) throw new HttpError(404, `no website ${catalogId} in this deployment`);
  if (siteObj.status !== 'active') throw new HttpError(409, `${catalogId} is archived; an admin must unarchive it before requesting access`);
  const host = new URL(siteObj.url).hostname;
  if (isHostDisallowed(host)) throw new HttpError(403, `${host} is disallowed by deployment policy`);
  const had = () => Object.values(grants()).find(g => live(g) && g.workspace === workspace && g.person === me.email && g.site === site && grantMatchesLogin(g, login));
  const asked = (g: Grant) => new HttpError(409, `you've ${g.state === 'approved' ? 'been granted' : 'asked for'} ${site} in ${w.name} already`);
  if (had()) throw asked(had()!);
  recheck?.();
  const all = grants(), id = newId();
  all[id] = { workspace, person: me.email, site, catalogSite: catalogId, reason: reason.trim().slice(0, 500), at: new Date().toISOString(), state: 'pending' };
  save(all);
  const a = approver(me, workspace);
  if (a.self) decide(me, id, true, '');
  return { id, state: a.self ? 'approved' : 'pending', said: a.self ? `Approved at once, as you're ${a.who}.` : `Asked: it waits on ${a.who}.` };
}

// A person's ask to use a path of a service set --approval true in a workspace, once they've connected it: no website, catalog or
// host to check, the path itself being what the workspace's owners approve.
function askService(me: Me, offer: string, workspace: string, reason: string): { id: string; state: Grant['state']; said: string } {
  const w = tree().workspaces[workspace];
  if (!w || !canSee(me, w)) throw new HttpError(404, `no workspace ${workspace} of yours`);
  if (!canWork(me, w)) throw new HttpError(403, `you view ${w.name}: only its owners and members use logins there`);
  if (!needsGrant(offer)) throw new HttpError(409, `${offer} needs no approval: select it in a series' credentials`);
  if (!logins(me.email).some(l => l.offers.some(o => o.id === offer))) throw new HttpError(409, `connect ${offer} first, on the Logins page: you ask to use what you connected`);
  if (!reason.trim()) throw new HttpError(400, "a reason: what you'll use it for, for the workspace's owners");
  const had = Object.values(grants()).find(g => live(g) && g.kind === 'service' && g.workspace === workspace && g.person === me.email && g.site === offer);
  if (had) throw new HttpError(409, `you've ${had.state === 'approved' ? 'been granted' : 'asked for'} ${offer} in ${w.name} already`);
  const all = grants(), id = newId();
  all[id] = { workspace, person: me.email, site: offer, kind: 'service', reason: reason.trim().slice(0, 500), at: new Date().toISOString(), state: 'pending' };
  save(all);
  const a = approver(me, workspace);
  if (a.self) decide(me, id, true, '');
  return { id, state: a.self ? 'approved' : 'pending', said: a.self ? `Approved at once, as you're ${a.who}.` : `Asked: it waits on ${a.who}.` };
}

// Turning a service's approval on keeps what its paths already do: each series whose owner has one ticked has that owner's use of
// it in the series' workspace approved, by the server, so nobody asks again for what they used before. A path connected but
// ticked nowhere gets nothing, and is asked for when it's wanted. Once, as an admin sets it, so a scan of the series is fair.
export function grandfatherService(name: string, paths: readonly string[]): number {
  const t = treeView(), all = grants(), now = new Date().toISOString(), offers = new Set(paths.map(p => `${name}:${p}`));
  const mineByPerson = new Map<string, Set<string>>();
  let added = 0;
  for (const [sid, meta] of Object.entries(t.series)) {
    const s = seriesSettings(seriesDir(sid)), owner = s.owner;
    if (!owner || !s.consent || s.consent.workspace !== meta.workspace) continue;
    let mine = mineByPerson.get(owner);
    if (!mine) mineByPerson.set(owner, mine = new Set(logins(owner).flatMap(l => l.offers.map(o => o.id))));
    for (const o of s.consent.logins) {
      if (!offers.has(o) || !mine.has(o)) continue;
      if (Object.values(all).some(g => live(g) && g.kind === 'service' && g.site === o && g.person === owner && g.workspace === meta.workspace)) continue;
      all[newId()] = { workspace: meta.workspace, person: owner, site: o, kind: 'service', reason: 'In use before approval was required', at: now, state: 'approved', by: 'server', decided: now };
      added++;
    }
  }
  if (added) save(all);
  return added;
}

export function decide(me: Me, id: string, approve: boolean, text: string) {
  const all = grants(), g = all[id], w = g && tree().workspaces[g.workspace];
  if (g?.state !== 'pending' || !w || !canSee(me, w)) throw new HttpError(404, `no request ${id} waits`);
  if (!canManage(me, w)) throw new HttpError(403, `${w.name}'s owners decide it`);
  let catalogSite = g.catalogSite;
  if (approve) {
    const login = logins(g.person).find(l => l.id === `web:${g.site}`);
    if (login) {
      if (!grantMatchesLogin(g, login)) {
        throw new HttpError(409, `${g.person}'s login ${g.site} now points to ${loginSiteId(login)}, not ${g.catalogSite ?? g.site}; ask anew for that website`);
      }
      catalogSite ??= loginSiteId(login);
    }
  }
  all[id] = { ...g, ...(catalogSite !== undefined && { catalogSite }), state: approve ? 'approved' : 'denied', by: me.email, decided: new Date().toISOString(), ...(text.trim() && { text: text.trim() }) };
  save(all);
  if (!approve) unused(g.person, g.site, g);
}

// Revoked by the workspace's owners or an admin, or withdrawn by its person, pending or approved.
export function revoke(me: Me, id: string): Grant {
  const all = grants(), g = all[id], w = g && tree().workspaces[g.workspace];
  if (!g || !live(g) || (!w && g.person !== me.email) || (w && g.person !== me.email && !canSee(me, w))) throw new HttpError(404, `no grant ${id} pending or approved`);
  if (g.person !== me.email && !canManage(me, w)) throw new HttpError(403, `${w.name}'s owners revoke it, or ${g.person}`);
  all[id] = { ...g, state: 'revoked', by: me.email, decided: new Date().toISOString() };
  save(all);
  unused(g.person, g.site, g);
  return g;
}

// Live grants in workspaces a person can no longer work in are revoked, and unused logins signed out.
export function pruneGrants() {
  const all = grantsView(), t = treeView(), us = usersView(), dropped: Readonly<Grant>[] = [];
  let next: Record<string, Grant> | undefined;
  for (const [id, g] of Object.entries(all)) {
    if (!live(g)) continue;
    const w = t.workspaces[g.workspace], u = us[g.person];
    // Disabling suspends lending, not approval; RF_ADMINS still determines the person's effective role.
    if (w && (!u || canWork(asPerson(g.person, { ...u, disabled: false })!, w))) continue;
    next ??= Object.assign(Object.create(null), all);
    next[id] = { ...g, state: 'revoked', by: 'server', decided: new Date().toISOString() };
    dropped.push(g);
  }
  if (!next) return;
  save(next);
  for (const g of dropped) unused(g.person, g.site, g);
}

// A workspace merged into another takes its grants with it: its series' runs are the other's now, whose owners approve anew.
export function forgetWorkspace(workspace: string) {
  save(Object.fromEntries(Object.entries(grants()).filter(([, g]) => g.workspace !== workspace)));
}

// A person's website removed takes their grants for it with it, and a person removed all of theirs.
export function forgetGrants(person: string, site?: string) {
  save(Object.fromEntries(Object.entries(grants()).filter(([, g]) => g.person !== person || (site !== undefined && g.site !== site))));
}

// Signed out of a website once nothing of theirs for it is pending or approved.
function unused(person: string, site: string, retiredGrant?: Readonly<Grant>) {
  const login = logins(person).find(l => l.id === `web:${site}`);
  if (!login) return;
  if (retiredGrant && !grantMatchesLogin(retiredGrant, login)) return;
  if (!Object.values(grantsView()).some(g => live(g) && g.person === person && g.site === site && grantMatchesLogin(g, login))) signOut(person, `web:${site}`);
}

// Requests a week old lapse, and logins no approved grant uses are signed out a week after their sign-in, each an act of the
// server's in the system's log.
export function lapse(now = Date.now()) {
  const all = grants(), old = Object.entries(all).filter(([, g]) => g.state === 'pending' && now - Date.parse(g.at) > WEEK);
  for (const [id, g] of old) all[id] = { ...g, state: 'lapsed', decided: new Date(now).toISOString() };
  if (old.length) save(all);
  for (const [, g] of old) unused(g.person, g.site, g);
  const out = Object.keys(users()).flatMap(email => logins(email).filter(l => l.kind === 'website' && now - Date.parse(l.since) > WEEK && !approved(l.id.slice(4), email, undefined, l)).map(l => [email, l.id]));
  for (const [email, id] of out) signOut(email, id);
  if (old.length || out.length) act('server', { op: 'lapse', grants: old.map(([id]) => id), signed_out: out });
}
