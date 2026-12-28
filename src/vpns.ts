import { getDomain } from 'tldts';
import { asPerson, can, type Me } from './auth.ts';
import { browserJson } from './browsers.ts';
import { ceilingRev, checkHost, disallowedView, except, globalCeilingRev } from './connections.ts';
import { HttpError } from './store.ts';
import { act, changes, readJson, writeJson } from './system.ts';

export type Vpn = { type: 'fortinet'; gateway: string; servercert?: string };
export type VpnRow = Vpn & { name: string; connected: boolean; since?: string; error?: string };
export type Via = { url: string; token: string; hosts: string[] };
export const vpnDefinitions = () => readJson<Record<string, Vpn>>('vpns.json', {});
type SignIn = { person: string; vpn: string; definitionGeneration?: number; generation: number; globalCeilingRev: number; expires: number; saving?: boolean };
const signIns = new Map<string, SignIn>(), signInTimers = new Map<string, ReturnType<typeof setTimeout>>(), generations = new Map<string, number>(), definitionGenerations = new Map<string, number>();
const MAX_TIMEOUT_MS = 0x7fffffff;
function signInGraceMs() {
  const n = Number(process.env.RF_SIGNIN_SWEEP_GRACE_MS ?? 60_000);
  return Number.isFinite(n) ? Math.min(MAX_TIMEOUT_MS, Math.max(0, n)) : 60_000;
}
function dropSignIn(id: string) {
  const t = signInTimers.get(id);
  if (t) { clearTimeout(t); signInTimers.delete(id); }
  return signIns.delete(id);
}
function trackSignIn(id: string, signing: SignIn) {
  dropSignIn(id);
  signIns.set(id, signing);
  const remaining = Math.min(MAX_TIMEOUT_MS, Math.max(0, signing.expires - Date.now()));
  const sweepDelay = Math.min(MAX_TIMEOUT_MS, remaining + signInGraceMs());
  const t = setTimeout(() => {
    signInTimers.delete(id);
    if (signIns.get(id) === signing && !signing.saving) {
      dropSignIn(id);
      changes.emit('change', 'tree');
      void browserJson('DELETE', `/sessions/${id}`).catch(() => {});
    }
  }, sweepDelay);
  t.unref();
  signInTimers.set(id, t);
}
const tunnels = new Map<string, { person: string; vpn: string; id: string; token: string; since: string }>();
let changing: Promise<void> = Promise.resolve();

function requireVpn(me: Me) {
  if (!can(me, 'vpn')) throw new HttpError(403, 'VPN access requires an explicit vpn capability and RF_TUNNEL_URL');
}

function currentVpnSignIn(signing: SignIn) {
  const me = asPerson(signing.person), definition = vpnDefinitions()[signing.vpn];
  if (!me || !can(me, 'vpn')) throw new HttpError(403, 'VPN access requires an explicit vpn capability and an active person');
  if (!definition || definitionGenerations.get(signing.vpn) !== signing.definitionGeneration || generations.get(`${signing.person} ${signing.vpn}`) !== signing.generation || globalCeilingRev() !== signing.globalCeilingRev)
    throw new HttpError(409, 'This VPN sign-in was superseded; sign in again.');
  return definition;
}

function changeTunnel(action: () => Promise<void>) {
  changing = changing.then(action, action);
  return changing;
}

async function tunnelJson(method: string, path: string, body?: unknown) {
  const base = process.env.RF_TUNNEL_URL!.replace(/\/$/, '');
  const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${process.env.RF_TUNNEL_KEY}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) })
    .catch(e => { throw new HttpError(502, `the tunnel service at ${base} does not answer: ${e.message}`); });
  // A proxy in front of it, such as one ending TLS, may answer other than JSON.
  const answer = await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }));
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new HttpError(502, `tunnel service: ${answer.error}`);
  return answer;
}

export async function vpns(me: Me): Promise<VpnRow[]> {
  requireVpn(me);
  const remote = [...tunnels.values()].some(t => t.person === me.email) ? await tunnelJson('GET', '/tunnels') as { id: string; up: boolean }[] : [];
  return Object.entries(vpnDefinitions()).map(([name, definition]) => {
    const own = tunnels.get(`${me.email} ${name}`), status = own && remote.find(t => t.id === own.id);
    return { name, ...definition, connected: status?.up === true,
      ...(own && { since: own.since, ...(!status?.up && { error: status ? 'The VPN is down; connect again.' : 'The VPN ended; connect again.' }) }) };
  });
}

export function addVpn(me: Me, name: string, definition: Vpn) {
  requireVpn(me);
  if (me.role !== 'admin') throw new HttpError(403, 'admins define VPNs');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name.length > 120) throw new HttpError(400, "a VPN's name is lowercase letters, digits and dashes (at most 120 characters)");
  if (definition.type !== 'fortinet') throw new HttpError(400, 'type: fortinet');
  const gateway = String(definition.gateway).trim().toLowerCase(), match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+):(\d+)$/.exec(gateway);
  if (!match || !(Number(match[2]) > 0 && Number(match[2]) <= 65535)) throw new HttpError(400, 'gateway: host:port, such as vpn.example.com:10443');
  if (definition.servercert !== undefined && !/^pin-sha256:[A-Za-z0-9+/]{43}=$/.test(String(definition.servercert))) throw new HttpError(400, "servercert: the gateway's public key hash, pin-sha256:<base64>, as the tunnel service's refusal names it");
  const all = vpnDefinitions();
  if (all[name]) throw new HttpError(409, `a VPN ${name} already exists`);
  all[name] = { type: 'fortinet', gateway, ...(definition.servercert && { servercert: definition.servercert }) };
  definitionGenerations.set(name, (definitionGenerations.get(name) ?? 0) + 1);
  writeJson('vpns.json', all);
  act(me.email, { op: 'vpn-add', name, ...all[name] });
}

export async function removeVpn(me: Me, name: string) {
  requireVpn(me);
  if (me.role !== 'admin') throw new HttpError(403, 'admins define VPNs');
  if (!vpnDefinitions()[name]) throw new HttpError(404, `no VPN ${name}`);
  definitionGenerations.set(name, (definitionGenerations.get(name) ?? 0) + 1);
  for (const [key, generation] of generations) {
    if (key.endsWith(` ${name}`)) generations.set(key, generation + 1);
  }
  const activeSignIns = [...signIns].filter(([, s]) => s.vpn === name);
  for (const [id] of activeSignIns) dropSignIn(id);
  await changeTunnel(async () => {
    if (!vpnDefinitions()[name]) throw new HttpError(404, `no VPN ${name}`);
    for (const [key, tunnel] of tunnels) if (tunnel.vpn === name) {
      await tunnelJson('DELETE', `/tunnels/${tunnel.id}`);
      tunnels.delete(key);
    }
    const all = vpnDefinitions();
    delete all[name];
    writeJson('vpns.json', all);
    act(me.email, { op: 'vpn-remove', name });
  });
  changes.emit('change', 'tree');
  await Promise.allSettled(activeSignIns.filter(([, s]) => !s.saving).map(([id]) => browserJson('DELETE', `/sessions/${id}`)));
}

export async function startVpnSignIn(me: Me, name: string): Promise<string> {
  requireVpn(me);
  const definition = vpnDefinitions()[name];
  if (!definition) throw new HttpError(404, `no VPN ${name}`);
  const key = `${me.email} ${name}`, generation = (generations.get(key) ?? 0) + 1;
  generations.set(key, generation);
  const ttl_s = Number(process.env.RF_SIGNIN_S ?? 600);
  const signing: SignIn = { person: me.email, vpn: name, definitionGeneration: definitionGenerations.get(name), generation, globalCeilingRev: globalCeilingRev(), expires: Date.now() + ttl_s * 1000 };
  const start = new URL(`https://${definition.gateway}/remote/saml/start`);
  await checkHost(start.hostname, false);
  currentVpnSignIn(signing);
  for (const [id, before] of signIns) if (before.person === me.email && before.vpn === name) {
    await cancelVpnSignIn(me, id);
    currentVpnSignIn(signing);
  }
  const beforeCeilingRev = ceilingRev();
  signing.globalCeilingRev = globalCeilingRev();
  const hardEx = except(), disallow = [...disallowedView()];
  const { id } = await browserJson('POST', '/v4/sessions', { site: { siteName: `vpn:${name}`, hosts: [], open: true, except: hardEx, hardExcept: hardEx, ...(disallow.length && { disallow }), httpsOnlyExternal: true, start_url: start.href }, ttl_s });
  try {
    currentVpnSignIn(signing);
    if (ceilingRev() !== beforeCeilingRev) throw new HttpError(409, 'This VPN sign-in was superseded; sign in again.');
  } catch (e) { await browserJson('DELETE', `/sessions/${id}`).catch(() => {}); throw e; }
  trackSignIn(id, signing);
  return id;
}

export async function endAllVpnSignIns() {
  for (const [key, generation] of generations) generations.set(key, generation + 1);
  const active = [...signIns];
  for (const [id] of active) dropSignIn(id);
  if (active.length) changes.emit('change', 'tree');
  await Promise.allSettled(active.filter(([, s]) => !s.saving).map(([id]) => browserJson('DELETE', `/sessions/${id}`)));
}

export function isVpnSignIn(email: string, id: string): boolean {
  const signing = signIns.get(id), me = asPerson(email);
  return !!signing && signing.person === email && !!me && can(me, 'vpn') && Boolean(vpnDefinitions()[signing.vpn]);
}

export async function saveVpnSignIn(me: Me, id: string, recheck?: () => void) {
  requireVpn(me);
  const signing = signIns.get(id);
  if (!signing || signing.person !== me.email) throw new HttpError(404, 'no such VPN sign-in');
  if (signing.saving) throw new HttpError(409, 'This VPN sign-in is being connected.');
  signing.saving = true;
  try {
    const { state } = await browserJson('DELETE', `/sessions/${id}`).catch(e => {
      if (e instanceof HttpError && (e.upstreamStatus === 404 || e.upstreamStatus === 410)) return { state: null };
      throw e;
    });
    recheck?.();
    if (Date.now() >= signing.expires || state === null) throw new HttpError(410, 'This VPN sign-in expired; sign in again.');
    const definition = currentVpnSignIn(signing), host = new URL(`https://${definition.gateway}`).hostname;
    const cookie = state.cookies.find((c: { name: string; domain: string; value: string; expires: number }) => c.name === 'SVPNCOOKIE'
      && (c.domain === host || (c.domain.startsWith('.') && (host === c.domain.slice(1) || host.endsWith(c.domain))))
      && c.value && !/[\s;]/.test(c.value) && (c.expires <= 0 || c.expires > Date.now() / 1000));
    if (!cookie) throw new HttpError(409, 'The VPN gateway has no SVPNCOOKIE; sign in to the VPN first, then Connect.');
    await changeTunnel(async () => {
      recheck?.();
      const definition = currentVpnSignIn(signing);
      const key = `${me.email} ${signing.vpn}`, before = tunnels.get(key);
      if (before) {
        await tunnelJson('DELETE', `/tunnels/${before.id}`);
        tunnels.delete(key);
        changes.emit('change', 'tree');
      }
      recheck?.();
      currentVpnSignIn(signing);
      const { id, token } = await tunnelJson('POST', '/tunnels', { ...definition, cookie: `SVPNCOOKIE=${cookie.value}` });
      try { recheck?.(); currentVpnSignIn(signing); } catch (e) { await tunnelJson('DELETE', `/tunnels/${id}`); throw e; }
      tunnels.set(key, { person: me.email, vpn: signing.vpn, id, token, since: new Date().toISOString() });
      act(me.email, { op: 'vpn-connect', name: signing.vpn });
      changes.emit('change', 'tree');
    });
  } finally {
    dropSignIn(id);
    changes.emit('change', 'tree');
  }
}

export async function cancelVpnSignIn(me: Me, id: string) {
  requireVpn(me);
  const signing = signIns.get(id);
  if (!signing || signing.person !== me.email) throw new HttpError(404, 'no such VPN sign-in');
  dropSignIn(id);
  changes.emit('change', 'tree');
  const key = `${me.email} ${signing.vpn}`;
  if (generations.get(key) === signing.generation) generations.set(key, signing.generation + 1);
  if (!signing.saving) await browserJson('DELETE', `/sessions/${id}`).catch(e => {
    if (!(e instanceof HttpError && (e.upstreamStatus === 404 || e.upstreamStatus === 410))) throw e;
  });
}

export async function dropUnpermittedVpns(only?: string) {
  if (!process.env.RF_TUNNEL_URL) return;
  for (const [key, generation] of generations) {
    const person = key.split(' ')[0], me = asPerson(person);
    if ((only && person === only) || !me || !can(me, 'vpn')) generations.set(key, generation + 1);
  }
  for (const [id, s] of [...signIns]) {
    const me = asPerson(s.person);
    if ((only && s.person === only) || !me || !can(me, 'vpn')) {
      dropSignIn(id);
      changes.emit('change', 'tree');
      if (!s.saving) await browserJson('DELETE', `/sessions/${id}`).catch(() => {});
    }
  }
  await changeTunnel(async () => {
    for (const [key, t] of [...tunnels]) {
      const me = asPerson(t.person);
      if ((only && t.person === only) || !me || !can(me, 'vpn')) {
        await tunnelJson('DELETE', `/tunnels/${t.id}`).catch(e => console.error('disconnecting VPN tunnel:', e));
        tunnels.delete(key);
        act('server', { op: 'vpn-disconnect', person: t.person, name: t.vpn });
        changes.emit('change', 'tree');
      }
    }
  });
}

export async function disconnectVpn(me: Me, name: string) {
  requireVpn(me);
  if (!vpnDefinitions()[name]) throw new HttpError(404, `no VPN ${name}`);
  const key = `${me.email} ${name}`;
  generations.set(key, (generations.get(key) ?? 0) + 1);
  await changeTunnel(async () => {
    const tunnel = tunnels.get(key);
    if (!tunnel) return;
    await tunnelJson('DELETE', `/tunnels/${tunnel.id}`);
    tunnels.delete(key);
    act(me.email, { op: 'vpn-disconnect', name });
    changes.emit('change', 'tree');
  });
}

export async function reapVpns() {
  if (!process.env.RF_TUNNEL_URL) return;
  await changeTunnel(async () => {
    await Promise.all((await tunnelJson('GET', '/tunnels') as { id: string }[]).map(t => tunnelJson('DELETE', `/tunnels/${t.id}`)));
    tunnels.clear();
    for (const id of [...signIns.keys()]) dropSignIn(id);
  });
}

export function vpnHosts(url: string): string[] {
  const host = new URL(url).hostname, domain = getDomain(host, { allowPrivateDomains: true });
  return domain ? [domain, `*.${domain}`] : [host];
}

export function hasActiveVpnTunnel(email: string, vpnName: string, token?: string): boolean {
  const t = tunnels.get(`${email} ${vpnName}`);
  return Boolean(t && (token === undefined || t.token === token));
}

export async function vpnVia(email: string, website: { url: string; via?: string }, caller?: Me): Promise<Via | undefined> {
  if (!website.via) return;
  const effective = (p: Me | null) => (p && caller ? { ...p, groups: p.groups.filter(g => caller.groups.includes(g)) } : p);
  const me = effective(asPerson(email)), key = `${email} ${website.via}`, own = tunnels.get(key);
  if (!me || !can(me, 'vpn') || !vpnDefinitions()[website.via] || !own)
    throw Object.assign(new HttpError(409, `connect VPN ${website.via} first on the Logins page, as ${email}; this run goes on without the website`), { refused: true });
  const remote = (await tunnelJson('GET', '/tunnels').catch(e => { throw Object.assign(e, { refused: true }); }) as { id: string; up: boolean }[]).find(t => t.id === own.id);
  const current = effective(asPerson(email));
  if (!remote?.up || tunnels.get(key) !== own || !current || !can(current, 'vpn') || !vpnDefinitions()[website.via])
    throw Object.assign(new HttpError(409, `VPN ${website.via} ${remote ? 'is down' : 'ended'}; connect it again on the Logins page`), { refused: true });
  const url = process.env.RF_TUNNEL_PROXY;
  if (!url) throw Object.assign(new HttpError(409, 'RF_TUNNEL_PROXY must name the tunnel proxy the browser service can reach'), { refused: true });
  return { url, token: own.token, hosts: vpnHosts(website.url) };
}
