import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from './store.ts';
import { everyone, forgetPerson, isIn, key, readJson, readView, rfDir, tree, writeJson } from './system.ts';
import { forgetLogins, logins, saveLogin, type Offer } from './logins.ts';
import { keepSignIn } from './entra.ts';
import { themeLogo } from './theme.ts';

// Sign-in with a Microsoft account. People press "Login with Microsoft" and type nothing: the button goes to Microsoft Entra ID
// (OpenID Connect, code flow with PKCE), at RF_OIDC_ISSUER, for the app RF_OIDC_CLIENT_ID, which the server needs to start. The server
// redeems the code, with the app's secret if it has one.

// Admins manage people and skills, from rf, and grant users capabilities.
export type Role = 'admin' | 'user';
export const ROLES: Role[] = ['admin', 'user'];
export type User = { name?: string; role: Role; disabled?: boolean; sub?: string; oid?: string; groups?: string[]; epoch?: number; revoked_before?: number; revoked_epoch?: number; created?: string; last_login?: string };
export type Me = { email: string; name: string; role: Role; groups: string[] };
// Capabilities beyond what every user has, each granted by admins to people and Entra groups: publish, pushing skills, which every
// run loads; create, making workspaces; and keepalive, keeping one's website logins alive (browsers.ts), which loads the website
// every few minutes. All other capabilities require explicit grants, even for admins.
export const CAPS = ['publish', 'create', 'keepalive', 'vpn', 'wake-check', 'browser-guard', 'period-close', 'defer-close-compaction', 'repeat-approval'], capabilities = () => readJson<Record<string, string[]>>('capabilities.json', {});
// For what only reads them, such as can() on every request: frozen, parsed once per write (system.ts readView).
export const capabilitiesView = (): Readonly<Record<string, readonly string[]>> => readView('capabilities.json', {});
export const can = (me: Me, cap: string, grants?: ReturnType<typeof capabilitiesView>) => (cap !== 'vpn' || !!process.env.RF_TUNNEL_URL)
  && ((me.role === 'admin' && (cap === 'publish' || cap === 'create' || cap === 'keepalive')) || isIn(me, (grants ?? capabilitiesView())[cap] ?? []));

export function capabilityListing(me: Me) {
  const grants = capabilitiesView();
  return Object.fromEntries(CAPS.filter(c => c !== 'vpn' || can(me, c, grants)).map(c => [c, grants[c] ?? []]));
}

const env = process.env;
const oidc = {
  issuer: env.RF_OIDC_ISSUER?.replace(/\/$/, ''), clientId: env.RF_OIDC_CLIENT_ID ?? '', clientSecret: env.RF_OIDC_CLIENT_SECRET ?? '',
  scopes: env.RF_OIDC_SCOPES ?? 'openid profile email',
};

export type PublicOriginConfig = {
  publicUrl: string;
  origin: string;
  redirect: string;
  redirectPath: string;
  secure: boolean;
  pendingPort: boolean;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const EPHEMERAL_LOOPBACK_RE = /^(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):0(?=$|[/?#])/i;

function inspectOriginUrl(raw: string, label: string, requestedPort: number | undefined, boundPort: number | undefined): { value: string; url: URL; pendingPort: boolean } {
  if (!URL.canParse(raw)) throw new Error(`${label} must be a valid http:// or https:// URL`);
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must use http:// or https://`);
  if (url.port === '0') {
    const eligible = url.protocol === 'http:' && !url.username && !url.password
      && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) && EPHEMERAL_LOOPBACK_RE.test(raw);
    if (!eligible) {
      throw new Error(`${label} port :0 is only allowed for plain http loopback addresses (127.0.0.1, localhost, [::1]) without userinfo`);
    }
    if (requestedPort !== 0) {
      throw new Error(`${label} port :0 requires PORT=0`);
    }
    if (boundPort !== undefined) {
      if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
        throw new Error(`bound port must be an integer 1..65535, not ${boundPort}`);
      }
      const value = raw.replace(EPHEMERAL_LOOPBACK_RE, `$1:${boundPort}`);
      return { value, url: new URL(value), pendingPort: false };
    }
    return { value: raw, url, pendingPort: true };
  }
  return { value: raw, url, pendingPort: false };
}

// Resolves RF_PUBLIC_URL and RF_OIDC_REDIRECT_URI into a unified config separating the normalized WebSocket origin
// from the exact OIDC redirect_uri string (preserving trailing slashes). Ephemeral :0 expansion is strictly scoped
// to explicit plain-HTTP loopback URLs when CLI PORT=0.
export function resolvePublicOriginConfig(
  rawPublicUrl: string | undefined,
  rawRedirectUri: string | undefined,
  opts: { requestedPort?: number; boundPort?: number } = {},
): PublicOriginConfig {
  if (typeof rawPublicUrl !== 'string' || !rawPublicUrl) {
    throw new Error('RF_PUBLIC_URL must be a valid http:// or https:// URL');
  }
  const pub = inspectOriginUrl(rawPublicUrl, 'RF_PUBLIC_URL', opts.requestedPort, opts.boundPort);
  const publicUrl = pub.value.replace(/\/$/, '');
  if (rawRedirectUri !== undefined) {
    const red = inspectOriginUrl(rawRedirectUri, 'RF_OIDC_REDIRECT_URI', opts.requestedPort, opts.boundPort);
    return {
      publicUrl,
      origin: pub.url.origin,
      redirect: red.value,
      redirectPath: red.url.pathname,
      secure: pub.url.protocol === 'https:',
      pendingPort: pub.pendingPort || red.pendingPort,
    };
  }
  const redirect = `${publicUrl}/auth/callback`;
  return {
    publicUrl,
    origin: pub.url.origin,
    redirect,
    redirectPath: new URL(redirect).pathname,
    secure: pub.url.protocol === 'https:',
    pendingPort: pub.pendingPort,
  };
}

const rawPublicUrl = env.RF_PUBLIC_URL;
const rawRedirectUri = env.RF_OIDC_REDIRECT_URI;
let originConfig: PublicOriginConfig | undefined;
let originConfigError: Error | undefined;
if (rawPublicUrl) {
  try {
    originConfig = resolvePublicOriginConfig(rawPublicUrl, rawRedirectUri, { requestedPort: 0 });
  } catch (err) {
    originConfigError = err as Error;
  }
}

function requireResolvedOrigin(): PublicOriginConfig {
  if (originConfigError) throw originConfigError;
  if (!originConfig) throw new Error('RF_PUBLIC_URL is not configured');
  if (originConfig.pendingPort) throw new Error('public origin port :0 has not been bound yet');
  return originConfig;
}

export function bindPublicOriginPort(boundPort: number): PublicOriginConfig {
  if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    throw new Error(`bound port must be an integer 1..65535, not ${boundPort}`);
  }
  originConfig = resolvePublicOriginConfig(rawPublicUrl, rawRedirectUri, { requestedPort: 0, boundPort });
  originConfigError = undefined;
  return originConfig;
}

export function publicOrigin(): string {
  return requireResolvedOrigin().origin;
}

export function redirectPath(): string {
  return originConfig?.redirectPath ?? '/auth/callback';
}
// A person's Microsoft 365 login asks the same app for delegated Graph access: RF_M365_SCOPES, by default reading mail, shared
// mailboxes, files and sites. The server keeps its refresh token.
export const graphScopes = (env.RF_M365_SCOPES ?? 'Mail.Read Mail.Read.Shared Files.Read.All Sites.Read.All').split(/[\s,]+/).filter(Boolean);
// Whether logins ask for a Read permission, or the ReadWrite one that holds it, as a tenant may have granted only that.
const grants = (scope: string) => graphScopes.includes(scope) || graphScopes.includes(scope.replace('.Read', '.ReadWrite'));
// Refuses a request that needs a permission this server's logins don't ask for, saying which.
export function needs(scope: string, what: string) {
  if (!grants(scope)) throw new HttpError(409, `this server's Microsoft 365 logins don't ${what}: RF_M365_SCOPES has no ${scope}`);
}
// The Graph permissions a token answer says Microsoft granted, and those this server asks for that a login's last answer lacked,
// which its person reconnects to grant.
const granted = (scope: string | undefined) => scope?.split(' ').map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '')).filter(s => s && !['openid', 'profile', 'email', 'offline_access'].includes(s.toLowerCase()));
export const ungranted = (login: { scopes?: string[] }) => graphScopes.filter(s => login.scopes && !login.scopes.some(g => g.toLowerCase() === s.toLowerCase()));
// What an Entra login asks for: OpenID's own scopes and its connection's, such as Graph's permissions.
const entraScope = (scope: string[]) => ['openid', 'email', 'offline_access', ...scope].join(' ');
// A connection's Entra login, as connections.ts describes it: its id, kind and name, its scope, and the offers it makes, unless
// they are its person's to add, as Microsoft 365's are.
export type EntraLogin = { id: string; kind: string; name: string; scope: string[]; offers?: Offer[] };
const admins = new Set((env.RF_ADMINS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
export const isEnvAdmin = (email: string) => admins.has(email.trim().toLowerCase());
const domains = (env.RF_ALLOWED_DOMAINS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const apiScope = (env.RF_API_SCOPE ?? 'access_as_user').trim();
const SESSION_MS = Number(env.RF_SESSION_HOURS ?? 12) * 3_600_000;

export function users(): Record<string, User> {
  return readJson<Record<string, User>>('users.json', {});
}
// The people for what only reads them (readView); users() stays for what changes them.
export const usersView = (): Readonly<Record<string, Readonly<User>>> => readView('users.json', {});

const revokedPrincipals = () => readJson<Record<string, number>>('revoked-principals.json', {});
function recordRevocation(email: string, oid?: string, at = Date.now()) {
  const rev = revokedPrincipals();
  rev[email] = Math.max(rev[email] ?? 0, at);
  if (oid) rev[oid] = Math.max(rev[oid] ?? 0, at);
  writeJson('revoked-principals.json', rev);
}

// A record as JSON with its keys in order, so two alike but for the order their fields were set in compare equal.
const canonical = (v: unknown) => JSON.stringify(v, (_, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

// Nothing new, as when each run's confirm() finds the same groups, writes nothing: a write is a tree change, which every open page
// and the consent recheck of every series answer.
export function upsertUser(email: string, change: Partial<User>): User {
  const all = users(), id = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(id)) throw new HttpError(400, `not an email address: ${email}`);
  const before = all[id] ? canonical(all[id]) : undefined;
  // A new person's epoch is the time, so a cookie from someone of that address removed before is not theirs.
  all[id] = { role: 'user', created: new Date().toISOString(), ...(!all[id] && { epoch: Date.now() }), ...all[id], ...change };
  // Disabling: a new epoch makes every cookie signed for the old one stop working, and revoked_before invalidates prior JWTs.
  if (change.disabled) {
    all[id].epoch = (all[id].epoch ?? 0) + 1;
    all[id].revoked_before = Date.now();
    all[id].revoked_epoch = all[id].epoch;
    recordRevocation(id, all[id].oid, all[id].revoked_before);
  }
  if (canonical(all[id]) === before) return all[id];
  writeJson('users.json', all);
  return all[id];
}

export function removeUser(email: string) {
  const all = users();
  if (!all[email]) throw new HttpError(404, `no user ${email}`);
  recordRevocation(email, all[email].oid, Date.now());
  delete all[email];
  writeJson('users.json', all);
  const caps = capabilities();
  let changed = false;
  for (const [cap, people] of Object.entries(caps)) {
    if (!people.includes(email)) continue;
    caps[cap] = people.filter(p => p !== email);
    changed = true;
  }
  if (changed) writeJson('capabilities.json', caps);
  forgetPerson(email);
  forgetLogins(email);
  for (const t of myTokens(email)) revokeToken(email, t.id);
}

// Personal tokens, for power users' rf: each acts as its person until it expires, is revoked, or its person is disabled or signed
// out everywhere. .rf/tokens.json keeps only their hashes; .rf/token-uses.jsonl logs every use.
type Token = { id: string; email: string; name: string; created: string; expires: string; epoch: number };
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const tokens = () => readJson<Record<string, Token>>('tokens.json', {});

export function newToken(email: string, name: string, days: number): string {
  if (!name || name.length > 80 || !(days >= 1 && days <= 90)) throw new HttpError(400, 'a token has a name of at most 80 characters and lasts 1 to 90 days');
  const all = tokens(), now = Date.now();
  if (Object.values(all).filter(t => t.email === email && t.expires > new Date(now).toISOString()).length >= 50) throw new HttpError(409, 'at most 50 personal tokens; revoke one first');
  const token = `rft_${randomBytes(24).toString('base64url')}`;
  all[digest(token)] = { id: randomBytes(6).toString('hex'), email, name, created: new Date(now).toISOString(), expires: new Date(now + days * 86_400_000).toISOString(), epoch: users()[email].epoch ?? 0 };
  writeJson('tokens.json', all);
  return token;
}

export const myTokens = (email: string) => Object.values(tokens()).filter(t => t.email === email).map(({ id, name, created, expires }) => ({ id, name, created, expires }));

export function revokeToken(email: string, id: string) {
  writeJson('tokens.json', Object.fromEntries(Object.entries(tokens()).filter(([, t]) => t.email !== email || t.id !== id)));
}

// A person as the server knows them now, an admin where RF_ADMINS says so; no one once removed or disabled.
export function asPerson(email: string, u: Readonly<User> | undefined = usersView()[email]): Me | null {
  return u && !u.disabled ? { email, name: u.name ?? email, role: admins.has(email) ? 'admin' : u.role, groups: [...(u.groups ?? [])] } : null;
}

function bearer(req: IncomingMessage, url: URL, record = true): Me | null {
  const token = /^Bearer (rft_\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) return null;
  const t = readView<Record<string, Token>>('tokens.json', {})[digest(token)], u = t && usersView()[t.email];
  if (!u || u.disabled || (u.epoch ?? 0) !== t.epoch || t.expires < new Date().toISOString()) throw new HttpError(401, 'this token has expired or was revoked');
  if (record) appendFileSync(join(rfDir(), 'token-uses.jsonl'), JSON.stringify({ at: new Date().toISOString(), token: t.id, email: t.email, method: req.method, path: url.pathname }) + '\n');
  return asPerson(t.email, u);
}

const admitted = new WeakMap<IncomingMessage, { me: Me; url: URL; caps: string[]; entraJwt?: { email: string; oid: string; epoch: number; exp: number; groups: string[] } }>();

// Revalidate the credential, not just its person; pre-body permission checks cannot survive changed authority.
export function recheckRequest(req: IncomingMessage, refresh = false) {
  const before = admitted.get(req);
  if (!before) return; // Sandbox requests authenticate by their run, not a person's credential.
  let now: Me | null;
  if (before.entraJwt) {
    const j = before.entraJwt;
    const u = j.exp > Date.now() ? usersView()[j.email] : undefined;
    if (!u || u.disabled || u.oid !== j.oid || (u.epoch ?? 0) !== j.epoch) now = null;
    else {
      const p = asPerson(j.email, u);
      now = p ? { ...p, groups: p.groups.filter(g => j.groups.includes(g)) } : null;
    }
  } else {
    now = bearer(req, before.url, false) ?? session(req);
  }
  const { me, caps } = before;
  if (!now) throw new HttpError(401, 'sign in first');
  if (now.email !== me.email || !refresh && (now.role !== me.role || now.groups.length !== me.groups.length || now.groups.some(g => !me.groups.includes(g)) || caps.some(c => !can(now, c))))
    throw new HttpError(403, 'permissions changed during the request; try again');
  return now;
}

export function signOutEverywhere(email: string) {
  const all = users();
  if (!all[email]) throw new HttpError(404, `no user ${email}`);
  all[email].epoch = (all[email].epoch ?? 0) + 1;
  all[email].revoked_before = Date.now();
  all[email].revoked_epoch = all[email].epoch;
  recordRevocation(email, all[email].oid, all[email].revoked_before);
  writeJson('users.json', all);
}

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url').toString();
const mac = (data: string) => createHmac('sha256', key('session.key')).update(data).digest('base64url');
const same = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

function cookies(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map(c => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
}

function cookie(name: string, value: string, maxAge: number, path = '/') {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${requireResolvedOrigin().secure ? '; Secure' : ''}`;
}

function sessionParts(req: IncomingMessage) {
  const [email = '', exp = '', sig = ''] = (cookies(req).rf_session ?? '').split('.');
  return { id: unb64(email), exp, sig };
}

export function session(req: IncomingMessage): Me | null {
  const { id, exp, sig } = sessionParts(req), u = usersView()[id];
  if (!u || !(Number(exp) > Date.now()) || !same(sig, mac(`${id} ${exp} ${u.epoch ?? 0}`))) return null;
  const lid = logoutId(req);
  if (lid) {
    const until = revokedSessions.get(lid);
    if (until !== undefined) {
      if (until > Date.now()) return null;
      revokedSessions.delete(lid);
    }
  }
  return asPerson(id, u);
}

// Clearing the cookie in another tab cannot change the original Upgrade/SSE request,
// nor invalidate a copied cookie before expiry. Track live sockets and revoked session
// digests (until their own exp) by the verified session's signed fields.
const logoutSockets = new Map<string, Set<Duplex>>();
const revokedSessions = new Map<string, number>();
const MAX_REVOKED_SESSIONS = 10_000;
function logoutId(req: IncomingMessage) {
  const { id, exp, sig } = sessionParts(req);
  if (id && exp && sig) return createHash('sha256').update(JSON.stringify([id, exp, sig])).digest('hex');
}
export function closeOnLogout(req: IncomingMessage, socket: Duplex) {
  const id = logoutId(req);
  if (!id || !session(req) || socket.destroyed) return void socket.destroy();
  let set = logoutSockets.get(id);
  if (!set) logoutSockets.set(id, set = new Set());
  set.add(socket);
  socket.once('close', () => {
    set.delete(socket);
    if (!set.size && logoutSockets.get(id) === set) logoutSockets.delete(id);
  });
}
function disconnectSession(req: IncomingMessage) {
  const id = logoutId(req);
  if (!id) return;
  const now = Date.now(), exp = Number(sessionParts(req).exp);
  if (Number.isFinite(exp) && exp > now) {
    for (const [k, until] of revokedSessions) if (until <= now) revokedSessions.delete(k);
    while (revokedSessions.size >= MAX_REVOKED_SESSIONS) {
      const oldest = revokedSessions.keys().next().value;
      if (oldest === undefined) break;
      revokedSessions.delete(oldest);
    }
    revokedSessions.set(id, exp);
  }
  for (const socket of logoutSockets.get(id) ?? []) socket.destroy();
  logoutSockets.delete(id);
}

// Lets someone in whom Microsoft has vouched for: records them, with the Entra groups their token names (once the
// app is set to send them), then sets the session cookie. Entra's sub differs for each app, but its tenant and object ids (oid, kept as
// tid/oid) name the person whatever the app, so a record from before them, made through an app since replaced, takes them at its
// next sign-in; another issuer's sub must match.
function admit(res: ServerResponse, email: string, name: string | undefined, who: { sub?: string; oid?: string }, groups: string[], next: string, extra: string[], refresh?: string) {
  const known = users()[email];
  if (!known && env.RF_AUTO_PROVISION === '0' && !admins.has(email)) return page(res, 403, `${email} has no access yet. Ask an admin to add you.`);
  if (known?.disabled) return page(res, 403, `${email} is disabled. Ask an admin.`);
  if (who.oid ? known?.oid && known.oid !== who.oid : known?.sub && who.sub && known.sub !== who.sub) return page(res, 403, `${email} belongs to another Microsoft account.`);
  const u = upsertUser(email, { name: name ?? known?.name, ...(who.sub && { sub: who.sub }), ...(who.oid && { oid: who.oid }), groups, last_login: new Date().toISOString(), ...(admins.has(email) && { role: 'admin' as Role }) });
  keepSignIn(email, refresh);
  const exp = String(Date.now() + SESSION_MS);
  res.writeHead(302, { location: next, 'set-cookie': [cookie('rf_session', `${b64(email)}.${exp}.${mac(`${email} ${exp} ${u.epoch ?? 0}`)}`, SESSION_MS / 1000), ...extra] });
  res.end();
  return 'signed-in' as const;
}

// The sign-in pages wear the page's theme (web/css/signin.css and the theme RF_THEME names): a box in the middle, with the brand's
// logo, else the theme's, whose one button goes to Microsoft.
const APP = 'RollForward';
const DEFAULT_FAVICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%2315181d'/%3E%3Cpath d='M9 10l6 6-6 6M17 10l6 6-6 6' fill='none' stroke='%23fff' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E";
const SHIELD = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1 13.5 3v4.2c0 3.4-2.3 6.3-5.5 7.8-3.2-1.5-5.5-4.4-5.5-7.8V3z" fill="currentColor"/><path class="tick" d="M5.6 8.1 7.3 9.8l3.2-3.4" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const shell = (title: string, box: string) => {
  const { logo } = readView<{ logo?: string }>('brand.json', {});
  const img = logo ? '<img class="logo" src="/brand/logo" alt="">' : themeLogo ? '<img class="logo theme" src="/css/logo" alt="">' : '';
  const icon = logo ? '/brand/logo' : DEFAULT_FAVICON;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<link rel="icon" href="${icon}"><link rel="stylesheet" href="/css/signin.css"><link rel="stylesheet" href="/css/theme.css">
<main><div class="box">${img}${box}</div></main>`;
};
const button = (href: string) => `<a class="ms" href="${href}">${SHIELD}Login with Microsoft</a>`;

const unframedHtml = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
};

function page(res: ServerResponse, status: number, text: string, extraCookies?: string[]) {
  res.writeHead(status, extraCookies?.length ? { ...unframedHtml, 'set-cookie': extraCookies } : unframedHtml);
  res.end(shell('rollforward', `<h1>${APP}</h1><p class="bad">${esc(text)}</p>${button('/auth/login')}`) + "\n<script>history.replaceState(null, '', '/')</script>");
}

// The address's #/ID or #/ID/cN, which the server never sees, goes along in next.
function signInPage(res: ServerResponse, next: string) {
  res.writeHead(200, unframedHtml);
  res.end(shell('Sign in · rollforward', `<h1>Welcome to ${APP}</h1><p>Recurring tasks, files in and files out.</p>${button(`/auth/login?next=${encodeURIComponent(next)}`)}`)
    + "\n<script>document.querySelector('a.ms').href += encodeURIComponent(location.hash)</script>");
}

// rf login URL, without a token, signs in through the browser, as gh auth login --web does: rf asks for a request, whose code the
// person types on the page (/cli) and allows within 10 minutes, and rf collects the token that makes. Only rf holds the request's
// id, which collects it, and only its terminal shows the code, never a link, so a link someone sends allows nothing.
type Asked = { name: string; code: string; at: number; from: string; token?: string; denied?: boolean };
const asked = new Map<string, Asked>();
const pending = (match: (id: string, a: Asked) => boolean) => [...asked].find(([id, a]) => Date.now() - a.at < 600_000 && match(id, a));

// A body before its sender is known, of 64 KB at most.
async function small(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) > 65_536) throw new HttpError(413, 'over 64 KB');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString();
}

// Up to 1,000 requests wait at once, each for 10 minutes.
function parseSmallJson(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

async function ask(req: IncomingMessage, res: ServerResponse) {
  const { name } = parseSmallJson(await small(req));
  for (const [id, a] of asked) if (Date.now() - a.at >= 600_000) asked.delete(id);
  if (asked.size >= 1000) throw new HttpError(429, 'too many sign-in requests wait: try again in a few minutes');
  const id = randomBytes(24).toString('base64url'), letters = [...randomBytes(8)].map(b => 'BCDFGHJKLMNPQRSTVWXZ'[b % 20]).join('');
  const rawFrom = env.RF_TRUST_PROXY === '1' && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',').at(-1)!.trim()
    : (req.socket.remoteAddress ?? 'unknown');
  const from = rawFrom || 'unknown';
  asked.set(id, { name: String(name || 'rf').slice(0, 80), code: `${letters.slice(0, 4)}-${letters.slice(4)}`, at: Date.now(), from });
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, code: asked.get(id)!.code }));
}

async function collect(req: IncomingMessage, res: ServerResponse) {
  const { id } = parseSmallJson(await small(req)), a = typeof id === 'string' ? pending(i => i === id)?.[1] : undefined;
  const [status, text] = !a ? [410, 'the sign-in request expired: run rf login URL again'] : a.denied ? [403, 'denied on the page'] : !a.token ? [202, 'waiting'] : [200, JSON.stringify({ token: a.token })];
  if (status !== 202 && typeof id === 'string') asked.delete(id);
  res.writeHead(status, { 'content-type': status === 200 ? 'application/json' : 'text/plain' }).end(text);
}

// The page that allows a request, as the session's own person: a token could make no tokens.
export async function cli(req: IncomingMessage, res: ServerResponse, url: URL) {
  const own = session(req);
  if (!own) throw new HttpError(403, 'tokens are made on the page');
  const form = req.method === 'POST' ? new URLSearchParams(await small(req)) : new URLSearchParams();
  recheckRequest(req);
  const freshOwn = session(req);
  if (!freshOwn) throw new HttpError(401, 'sign in first');
  const typed = (form.get('code') ?? '').toUpperCase().replace(/[^A-Z]/g, ''), a = typed && pending((_, a) => !a.token && !a.denied && a.code.replace('-', '') === typed)?.[1];
  const show = (body: string) => res.writeHead(200, unframedHtml).end(shell('rf login · rollforward', `<h1>${APP}</h1>${body}`));
  if (!typed) return show(`<form method="post" action="/cli"><p>Type the code rf shows you.</p><input name="code" required autofocus autocomplete="off" placeholder="ABCD-EFGH" style="width:100%;margin:0 0 14px;padding:10px;font:600 18px monospace;letter-spacing:2px;text-transform:uppercase"><button class="ms">Next</button></form>
<p class="bad" style="margin:16px 0 0">Type only a code rf showed on your own computer. Anyone who asks you to type theirs is asking for your access.</p>`);
  if (!a) return show('<p class="bad">No sign-in request has that code: it expired, was answered, or was mistyped. Run rf login URL again.</p>');
  const csrf = mac(`cli ${freshOwn.email} ${usersView()[freshOwn.email]?.epoch ?? 0} ${a.code}`);
  if (form.get('allow')) {
    const sentCsrf = form.get('csrf') ?? '';
    if (!sentCsrf || !same(sentCsrf, csrf)) throw new HttpError(403, 'invalid confirmation token; reload the page and try again');
  }
  if (form.get('allow') === 'yes') a.token = newToken(freshOwn.email, a.name, 30);
  else if (form.get('allow')) a.denied = true;
  if (form.get('allow')) return show(`<p>${a.token ? `${esc(a.name)} is signed in as you. You can close this tab; the token is under Tokens, where you can revoke it.` : 'Denied. rf is not signed in.'}</p>`);
  show(`<p><b>${esc(a.name)}</b>, asking from ${esc(a.from)} ${Math.round((Date.now() - a.at) / 60_000) || 'under a'} min ago, asks to act as you, ${esc(freshOwn.email)}, for 30 days: what you do on this site, from a shell or a desktop agent. Its name is what it says of itself.</p>
<form method="post" action="/cli"><input type="hidden" name="code" value="${esc(a.code)}"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="ms" name="allow" value="yes">Allow</button><p></p><button class="ms" name="allow" value="no">Deny</button></form>`);
}

let discovered: { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri?: string; end_session_endpoint?: string } | undefined;

type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };
let jwksCache: { keys: Jwk[]; fetchedAt: number; uri: string } | undefined;
const JWKS_TTL_MS = 3_600_000;
const JWKS_MIN_REFRESH_MS = 60_000;
const JWT_ALGS: Record<string, string> = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512' };

async function fetchJwks(uri: string, force = false): Promise<Jwk[]> {
  if (!/^https:/.test(uri) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) throw new HttpError(502, 'the jwks_uri must use https');
  const now = Date.now();
  if (!force && jwksCache && jwksCache.uri === uri && now - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;
  if (force && jwksCache && jwksCache.uri === uri && now - jwksCache.fetchedAt < JWKS_MIN_REFRESH_MS) return jwksCache.keys;
  const r = await fetch(uri, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new HttpError(502, `Microsoft's signing keys did not load (${r.status})`);
  const body = await r.json().catch(() => ({})) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new HttpError(502, 'invalid JWKS response');
  jwksCache = { keys: body.keys, fetchedAt: now, uri };
  return body.keys;
}

function expectedTenantId(issuerUrl: string): string | undefined {
  const tid = /^https:\/\/(?:login\.microsoftonline\.com|sts\.windows\.net)\/([^/]+)/i.exec(issuerUrl)?.[1];
  if (!tid || ['common', 'organizations', 'consumers'].includes(tid.toLowerCase())) return undefined;
  return tid;
}

function issuerMatches(iss: unknown, expected: string, ver?: unknown): boolean {
  if (typeof iss !== 'string') return false;
  const norm = (s: string) => s.replace(/\/$/, '');
  const nIss = norm(iss), nExp = norm(expected);
  const tid = expectedTenantId(expected);
  if (!tid) return nIss === nExp;
  if (ver === '2.0') return nIss === `https://login.microsoftonline.com/${tid}/v2.0`;
  if (ver === '1.0') return nIss === `https://sts.windows.net/${tid}`;
  return nIss === nExp;
}

function isSigningRsaJwk(k: Jwk, alg: string): boolean {
  if (k.kty !== 'RSA') return false;
  if (k.use && k.use !== 'sig') return false;
  if (Array.isArray(k.key_ops) && !k.key_ops.includes('verify')) return false;
  if (k.alg && k.alg !== alg) return false;
  return true;
}

export async function verifyEntraJwt(token: string): Promise<{ me: Me; exp: number; oid: string; epoch: number; jwtGroups: string[] }> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'invalid bearer token');
  const [headerB64, payloadB64, sigB64] = parts;
  let header: Record<string, any>, claims: Record<string, any>;
  try {
    header = JSON.parse(unb64(headerB64));
    claims = JSON.parse(unb64(payloadB64));
  } catch {
    throw new HttpError(401, 'invalid bearer token');
  }
  if (!header || typeof header !== 'object' || Array.isArray(header) || !claims || typeof claims !== 'object' || Array.isArray(claims)) {
    throw new HttpError(401, 'invalid bearer token');
  }
  const nodeAlg = typeof header.alg === 'string' ? JWT_ALGS[header.alg] : undefined;
  if (!nodeAlg) throw new HttpError(401, 'unsupported bearer token algorithm');

  const d = await discovery();
  if (!d.jwks_uri) throw new HttpError(502, 'OIDC discovery has no jwks_uri');
  let keys = await fetchJwks(d.jwks_uri);
  const matchKey = (k: Jwk) => isSigningRsaJwk(k, header.alg) && (!header.kid || k.kid === header.kid);
  let candidates = keys.filter(matchKey);
  if (!candidates.length && header.kid) {
    keys = await fetchJwks(d.jwks_uri, true);
    candidates = keys.filter(matchKey);
  }
  const signed = Buffer.from(`${headerB64}.${payloadB64}`);
  const sig = Buffer.from(sigB64, 'base64url');
  const verified = candidates.some(jwk => {
    try {
      return verify(nodeAlg, signed, createPublicKey({ key: jwk, format: 'jwk' }), sig);
    } catch {
      return false;
    }
  });
  if (!verified) throw new HttpError(401, 'invalid bearer token signature');

  const now = Date.now();
  if (typeof claims.exp !== 'number' || !(claims.exp * 1000 > now)) throw new HttpError(401, 'bearer token has expired');
  if (typeof claims.nbf === 'number' && claims.nbf * 1000 > now + 60_000) throw new HttpError(401, 'bearer token is not yet valid');
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) throw new HttpError(401, 'bearer token missing iat');

  // Reject ID tokens and app-only tokens; require the delegated RF API scope.
  if (claims.nonce !== undefined || claims.idtyp === 'app') throw new HttpError(401, 'bearer token is not a delegated API access token');
  const scopes = typeof claims.scp === 'string' ? claims.scp.trim().split(/\s+/).filter(Boolean) : [];
  if (!apiScope || !scopes.includes(apiScope)) throw new HttpError(401, 'bearer token lacks required delegated scope');
  if (claims.ver !== undefined && claims.ver !== '1.0' && claims.ver !== '2.0') throw new HttpError(401, 'unsupported bearer token version');

  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!oidc.clientId || (!aud.includes(oidc.clientId) && !aud.includes(`api://${oidc.clientId}`))) throw new HttpError(401, 'bearer token audience does not match');
  if (!issuerMatches(claims.iss, d.issuer, claims.ver)) throw new HttpError(401, 'bearer token issuer does not match');

  if (typeof claims.tid !== 'string' || !claims.tid || typeof claims.oid !== 'string' || !claims.oid) {
    throw new HttpError(403, 'bearer token missing stable tenant/object identifier');
  }
  const reqTid = expectedTenantId(d.issuer);
  if (reqTid && claims.tid !== reqTid) throw new HttpError(401, 'bearer token tenant does not match');

  const oid = `${claims.tid}/${claims.oid}`;
  const all = users();
  const rev = revokedPrincipals();
  if (rev[oid] && claims.iat * 1000 < rev[oid]) {
    throw new HttpError(401, 'this token was revoked; sign in again');
  }
  const oidMatches = Object.entries(all).filter(([, u]) => u.oid === oid).map(([k]) => k);
  if (oidMatches.length > 1) throw new HttpError(403, 'ambiguous Microsoft account binding; sign in via the browser');
  if (oidMatches.length === 0) throw new HttpError(403, 'sign in via the browser first to link this Microsoft account');
  const email = oidMatches[0];
  if (domains.length) {
    if (!domains.includes(email.split('@')[1])) {
      throw new HttpError(403, `${email} is not in an allowed domain`);
    }
    const tokenEmail = String(claims.preferred_username ?? claims.upn ?? claims.email ?? '').toLowerCase();
    if (!tokenEmail.includes('@') || !domains.includes(tokenEmail.split('@')[1])) {
      throw new HttpError(403, `${tokenEmail || 'bearer token'} is not in an allowed domain`);
    }
  }

  const known = all[email];
  if (known.disabled) throw new HttpError(403, `${email} is disabled`);
  // Fence fresh JWT admission if an older server incremented `epoch` (e.g. sign-out during rollback) without updating `revoked_epoch`.
  if (known.revoked_epoch === undefined) {
    known.revoked_epoch = known.epoch ?? 0;
    writeJson('users.json', all);
  } else if ((known.epoch ?? 0) > known.revoked_epoch) {
    const floor = Math.max(known.revoked_before ?? 0, Date.now());
    known.revoked_before = floor;
    known.revoked_epoch = known.epoch ?? 0;
    recordRevocation(email, known.oid, floor);
    writeJson('users.json', all);
  }
  const revokedBefore = Math.max(rev[oid] ?? 0, rev[email] ?? 0, known.revoked_before ?? 0);
  if (revokedBefore && claims.iat * 1000 < revokedBefore) {
    throw new HttpError(401, 'this token was revoked; sign in again');
  }

  // Never auto-provision or mutate stored users/groups from replayable bearer JWTs; fail closed when groups claim is absent.
  const jwtGroups = Array.isArray(claims.groups) ? claims.groups.map(String) : [];
  const baseMe = asPerson(email, known);
  if (!baseMe) throw new HttpError(403, `${email} is disabled`);
  const me: Me = { ...baseMe, groups: baseMe.groups.filter(g => jwtGroups.includes(g)) };
  return { me, exp: claims.exp * 1000, oid, epoch: known.epoch ?? 0, jwtGroups };
}

async function discovery() {
  if (discovered) return discovered;
  const r = await fetch(`${oidc.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new HttpError(502, `Microsoft's sign-in configuration did not load (${r.status})`);
  const d = await r.json();
  // The token comes straight from the token endpoint, so TLS vouches for it (OpenID Connect Core 3.1.3.7); only a local test provider may skip TLS.
  if (!/^https:/.test(d.token_endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(d.token_endpoint)) throw new HttpError(502, 'the token endpoint must use https');
  return (discovered = d);
}

// Each sign-in keeps its state in a cookie of its own, named by the state, so sign-ins started in several tabs don't overwrite each other.
const pendingCookie = (state: string) => `rf_oidc_${state}`;

// Sends the browser to Microsoft to sign in, or, with `connect`, for that signed-in person to give a login of theirs.
async function microsoft(res: ServerResponse, next: string, connect?: { login: EntraLogin; email: string }) {
  const d = await discovery();
  const state = randomBytes(16).toString('base64url'), nonce = randomBytes(16).toString('base64url'), verifier = randomBytes(32).toString('base64url');
  const pending = b64(JSON.stringify({ state, nonce, verifier, next, exp: Date.now() + 600_000, ...connect }));
  const to = new URL(d.authorization_endpoint);
  const { redirect } = requireResolvedOrigin();
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: oidc.clientId, redirect_uri: redirect, scope: connect ? entraScope(connect.login.scope) : `${oidc.scopes} offline_access`, state, nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...(connect ? { login_hint: connect.email } : { prompt: 'select_account' }),
  })) to.searchParams.set(k, v);
  res.writeHead(302, { location: to.href, 'set-cookie': cookie(pendingCookie(state), `${pending}.${mac(pending)}`, 600) });
  res.end();
}

type Pending = { state: string; nonce: string; verifier: string; next: string; exp: number; login?: EntraLogin; email?: string };

// The sign-in this browser started under `state`, if it is still good.
function pendingOf(req: IncomingMessage, state: string): Pending | undefined {
  const [pending = '', sig = ''] = (/^[\w-]+$/.test(state) ? cookies(req)[pendingCookie(state)] ?? '' : '').split('.');
  const p = pending && same(sig, mac(pending)) ? JSON.parse(unb64(pending)) : undefined;
  return p && p.exp > Date.now() && p.state === state ? p : undefined;
}

function expired(req: IncomingMessage, res: ServerResponse) {
  // Already signed in, as after going back to this address or finishing in another tab: carry on rather than complain.
  if (session(req)) return void res.writeHead(302, { location: '/' }).end();
  page(res, 400, 'The sign-in took too long or came from another browser. Try again.');
}

// Shared strict OIDC ID-token claim verification for both sign-in and delegated connection logins.
async function verifyIdClaims(res: ServerResponse, claims: any, p: Pending, clearPending: string[]): Promise<{
  email: string; name?: string; who: { sub?: string; oid?: string }; groups: string[];
} | null> {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    page(res, 401, 'The sign-in token did not check out.', clearPending);
    return null;
  }
  const d = await discovery(), aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== d.issuer || !aud.includes(oidc.clientId) || !(Number(claims.exp) * 1000 > Date.now()) || claims.nonce !== p.nonce) {
    page(res, 401, 'The sign-in token did not check out.', clearPending);
    return null;
  }
  const reqTid = expectedTenantId(d.issuer);
  if (reqTid && claims.tid && claims.tid !== reqTid) {
    page(res, 401, 'The sign-in token tenant does not match.', clearPending);
    return null;
  }
  if (claims.xms_edov === false) {
    page(res, 403, 'Your email address is not verified by your directory.', clearPending);
    return null;
  }
  const email = String(claims.email ?? claims.preferred_username ?? claims.upn ?? '').toLowerCase();
  if (!email.includes('@')) {
    page(res, 403, 'Your account has no email address.', clearPending);
    return null;
  }
  if (domains.length && !domains.includes(email.split('@')[1])) {
    page(res, 403, `${email} is not in an allowed domain.`, clearPending);
    return null;
  }
  return {
    email,
    name: typeof claims.name === 'string' ? claims.name : undefined,
    who: { ...(typeof claims.sub === 'string' && claims.sub && { sub: claims.sub }), ...(typeof claims.oid === 'string' && claims.oid && { oid: `${claims.tid}/${claims.oid}` }) },
    groups: Array.isArray(claims.groups) ? claims.groups.map(String) : [],
  };
}

// Checks an ID token's claims against this sign-in, then lets its person in, keeping the sign-in itself, which each of their runs
// renews first (entra.ts).
async function finishSignIn(res: ServerResponse, claims: any, p: Pending, refresh?: string) {
  const clearPending = [cookie(pendingCookie(p.state), '', 0)];
  const verified = await verifyIdClaims(res, claims, p, clearPending);
  if (!verified) return;
  return admit(res, verified.email, verified.name, verified.who, verified.groups, p.next, clearPending, refresh);
}

async function callback(req: IncomingMessage, res: ServerResponse, url: URL) {
  const p = pendingOf(req, url.searchParams.get('state') ?? '');
  if (!p) return expired(req, res);
  const clearPending = [cookie(pendingCookie(p.state), '', 0)];
  if (url.searchParams.get('error')) return page(res, 401, `Microsoft refused: ${url.searchParams.get('error_description') ?? url.searchParams.get('error')}`, clearPending);
  const d = await discovery();
  const { redirect } = requireResolvedOrigin();
  const r = await fetch(d.token_endpoint, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: url.searchParams.get('code') ?? '', redirect_uri: redirect, client_id: oidc.clientId, code_verifier: p.verifier,
      ...(oidc.clientSecret && { client_secret: oidc.clientSecret }),
    }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || typeof t.id_token !== 'string') return page(res, 401, `Microsoft did not sign you in: ${t.error_description ?? t.error ?? r.status}`, clearPending);
  // Straight from the token endpoint over TLS, so the token's signature needn't be checked (OpenID Connect Core 3.1.3.7).
  let claims: any;
  try {
    const parts = t.id_token.split('.');
    if (parts.length !== 3 || !parts[1]) throw new Error();
    claims = JSON.parse(unb64(parts[1]));
  } catch {
    return page(res, 401, 'The sign-in token could not be read.', clearPending);
  }
  if (p.login) return finishLogin(req, res, claims, t, p);
  return finishSignIn(res, claims, p, t.refresh_token);
}

export async function connect(res: ServerResponse, email: string, login: EntraLogin) {
  await microsoft(res, '/#logins', { login, email });
}

// Keeps the login of the person who asked for it, with the offers its connection makes, or, for Microsoft 365, nothing until they
// add it, and on signing in again what they had added.
async function finishLogin(req: IncomingMessage, res: ServerResponse, claims: any, t: { refresh_token?: string; scope?: string }, p: Pending) {
  const clearPending = [cookie(pendingCookie(p.state), '', 0)];
  const { id, kind, name, offers } = p.login!;
  if (session(req)?.email !== p.email) return page(res, 401, `Sign in to rollforward first, then connect ${name}.`, clearPending);
  const verified = await verifyIdClaims(res, claims, p, clearPending);
  if (!verified) return;
  const { email, who } = verified;
  if (email !== p.email) return page(res, 403, `That was ${email}'s Microsoft account; connect your own, ${p.email}.`, clearPending);
  const known = users()[email];
  if (who.oid ? known?.oid && known.oid !== who.oid : known?.sub && who.sub && known.sub !== who.sub) {
    return page(res, 403, `${email} belongs to another Microsoft account.`, clearPending);
  }
  if (!t.refresh_token) return page(res, 502, 'Microsoft gave no refresh token, so the login could not be kept: the app needs offline_access.', clearPending);
  const scopes = id === 'm365' && granted(t.scope);
  saveLogin(email, { id, kind, name, account: email, since: new Date().toISOString(), ...(id === 'm365' && { generation: randomUUID() }), offers: offers ?? logins(email).find(l => l.id === id)?.offers ?? [], ...(scopes && { scopes }) }, t.refresh_token);
  res.writeHead(302, { location: p.next, 'set-cookie': clearPending }).end();
  return 'signed-in' as const;
}

// Fresh access and ID tokens for a person's login, and the refresh token that replaces theirs. Microsoft refusing the login answers 401,
// as for one expired, revoked, made through another app or wanting multi-factor sign-in again, for its person to sign in again. A refusal that names this server's own
// app, as when its secret expired, is the server's to mend, and answers 502, as other failures do; one that wants the person's
// consent to permissions the server asks for anew carries `consent`.
export async function renew(refreshToken: string, scope: string[], checkpoint?: () => void, signal?: AbortSignal): Promise<{ access: string; idToken: string; refresh: string; expires: number; scopes?: string[] }> {
  signal?.throwIfAborted();
  checkpoint?.();
  const d = await discovery();
  signal?.throwIfAborted();
  checkpoint?.();
  const timeout = AbortSignal.timeout(20_000);
  const r = await fetch(d.token_endpoint, {
    method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: oidc.clientId, scope: entraScope(scope), ...(oidc.clientSecret && { client_secret: oidc.clientSecret }) }),
  });
  const t = await r.json().catch(() => ({}));
  signal?.throwIfAborted();
  const refused = ['invalid_grant', 'unauthorized_client', 'interaction_required'].includes(t.error) || (t.error === 'invalid_client' && !String(t.error_description).includes(`'${oidc.clientId}'`));
  if (!r.ok || !t.access_token) throw Object.assign(new HttpError(refused ? 401 : 502, `Microsoft did not renew the login: ${(t.error_description ?? t.error ?? r.status).toString().split('\r\n')[0]}`), { consent: t.suberror === 'consent_required' });
  return { access: t.access_token, idToken: t.id_token, refresh: t.refresh_token ?? refreshToken, expires: Date.now() + (Number(t.expires_in ?? 3600) - 120) * 1000, scopes: granted(t.scope) };
}

// Where a sign-in goes once done: a path on this site, as a browser reads it, which takes \ for /; anything but printable Latin-1,
// which a Location header can't hold, goes home.
const nextOf = (url: URL | URLSearchParams) => {
  const n = (url instanceof URL ? url.searchParams : url).get('next') ?? '/';
  return n.startsWith('/') && !/^\/[\\/]/.test(n) && !/[^\x20-\x7e\xa0-\xff]/.test(n) ? n : '/';
};

// Who is asking, or the result of answering a sign-in route.
export async function authenticate(req: IncomingMessage, res: ServerResponse, url: URL, record = true): Promise<Me | 'signed-in' | null> {
  if (url.pathname === '/auth/login') await microsoft(res, nextOf(url));
  else if (url.pathname === redirectPath() && url.searchParams.has('state') && (url.searchParams.has('code') || url.searchParams.has('error'))) {
    // Microsoft's return, which may be the site's own root if that is what the app registers.
    return await callback(req, res, url) ?? null;
  } else if (url.pathname === '/auth/cli' && req.method === 'POST') await ask(req, res);
  else if (url.pathname === '/auth/cli/poll' && req.method === 'POST') await collect(req, res);
  else if (url.pathname === '/auth/info' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ clientId: oidc.clientId, resource: oidc.clientId ? `api://${oidc.clientId}` : '', scope: oidc.clientId ? `api://${oidc.clientId}/${apiScope}` : '' }));
  } else if (url.pathname === '/auth/logout' && req.method === 'POST') {
    const { publicUrl } = requireResolvedOrigin();
    disconnectSession(req);
    const end = (await discovery().catch(() => undefined))?.end_session_endpoint;
    disconnectSession(req); // also cut upgrades racing the identity-provider lookup
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': cookie('rf_session', '', 0) });
    res.end(JSON.stringify({ next: end ? `${end}?post_logout_redirect_uri=${encodeURIComponent(publicUrl + '/')}` : '/' }));
  } else {
    const jwtMatch = /^Bearer ([^\s.]+\.[^\s.]+\.[^\s.]+)$/.exec(req.headers.authorization ?? '');
    let me = bearer(req, url, record);
    let entraJwt: { email: string; oid: string; epoch: number; exp: number; groups: string[] } | undefined;
    if (!me && jwtMatch && record) {
      const verified = await verifyEntraJwt(jwtMatch[1]);
      me = verified.me;
      entraJwt = { email: verified.me.email, oid: verified.oid, epoch: verified.epoch, exp: verified.exp, groups: verified.jwtGroups };
    }
    me ??= session(req);
    if (me) {
      admitted.set(req, { me, url, caps: CAPS.filter(c => can(me, c)), ...(entraJwt && { entraJwt }) });
      return me;
    }
    if (!['/', '/cli'].includes(url.pathname) || req.method !== 'GET') throw new HttpError(401, 'sign in first');
    signInPage(res, url.pathname + url.search);
  }
  return null;
}

export function checkConfig(requestedPort?: number) {
  if (![undefined, '0', '1'].includes(env.RF_AUTO_PROVISION)) throw new Error(`RF_AUTO_PROVISION is 0 or 1, not ${JSON.stringify(env.RF_AUTO_PROVISION)}`);
  if (!oidc.issuer || !oidc.clientId || !rawPublicUrl) throw new Error('sign-in needs an app registered in Microsoft Entra ID: RF_OIDC_ISSUER, RF_OIDC_CLIENT_ID and RF_PUBLIC_URL (and RF_OIDC_CLIENT_SECRET unless the app is a public client)');
  originConfig = resolvePublicOriginConfig(rawPublicUrl, rawRedirectUri, { requestedPort });
  originConfigError = undefined;
}
