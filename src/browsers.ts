import { createHash, randomBytes } from 'node:crypto';
import { connect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError, instance, newId, openFile, openFileDetailed, replaceReadOnly, type Instance } from './store.ts';
import { grantMatchesLogin, lender, loginGeneration, logins, loginSiteId, personDir, resumeCopy, saveLogin, seal, secret, signOut, use, type Login } from './logins.ts';
import { getDomain } from 'tldts';
import { buildRunAuthorityAndTask, ceilingRev, checkHost, covers, disallowedView, except, isHostDisallowed, letIn, liveStage2DeadlineMs, liveStage2SupportsImages, policyRevision, recordStage2Cost, resolveLiveExecPolicyDecider, resolvesInternal, sanitizeStage2Error, setLetIn, withStage2Slot } from './connections.ts';
import { isDisallowedHost, matchesAnyHost, normalizeHostname, parseHostPattern } from './shared/hosts.ts';
import { catalogSitesView, effectiveSiteHosts, expandedExtraHosts, getCatalogSite, getWebsiteRequest, hostPacksView, isSelfRollForwardHost, matchHostPacks, readCatalogSites, readHostPacks, readWebsiteRequests, saveCatalogSites, saveHostPacks, saveWebsiteRequests, websiteRequestsView, type CatalogWebsite, type HostPack, type WebsiteRequest } from './websites.ts';
import { asPerson, can, users, type Me } from './auth.ts';
import { approved, grantsView, unapproved } from './grants.ts';
import { act, appendLine, changes, readJson, readView, replaceFile, rfDir, touchView, tree, treeView } from './system.ts';
import { hasActiveVpnTunnel, vpnDefinitions, vpnHosts, vpnVia, type Via } from './vpns.ts';
import { compactDecision, evidence, computeProjectionHash, stage1, type BrowserWindowWrite, type CompactPolicyDecision, type Decide, type DecideImage, type DecideInput, type Verdict } from './execpolicy.ts';
import { DESC_V, EXTRACTOR_V, SAFE_METHODS, type SafeRequestProjection } from './extract.ts';
import { guardMode, startGuard, type GuardMode } from './browser-guard.ts';
import { logIndex } from './messages.ts';
import { isLogoutPath, isLogoutUrl, isSensitiveContainerKey, isSensitiveKey, isSensitiveValue, REDACT_V, redactAuditTarget, sanitizePath, sanitizeUrl, scrubText } from './redact.ts';
import { hasCredentialEvidence, redactEvidenceLabel, redactEvidenceTarget } from './evidence-redaction.ts';

// Browsers from the browser service (spoj/rollforward-browser, a repo of its own), whose one client is this server, with its key: a
// throwaway container per session, driven over CDP, whose proxy keeps to a website's hosts and logs every request. A website login is
// the browser state a session hands back when it closes: people sign in themselves, in the live view shown on the Logins page, and a
// run's browser starts from its runner's login and hands it back refreshed. The service may be on a host of its own, at an https
// address (or over a private link): runs and people reach it only through this server.

const base = process.env.RF_BROWSER_URL ?? 'http://127.0.0.1:8797', u = new URL(base), tls = u.protocol === 'https:';
const key = () => ({ authorization: `Bearer ${process.env.RF_BROWSER_KEY}` });

// The service's answer, as it streams; a refusal is a 502, as is `ms` without a byte from it: a close, which hands back a browser's
// state, may take long, so it waits RF_BROWSER_CLOSE_MS.
const CLOSE_MS = Number(process.env.RF_BROWSER_CLOSE_MS ?? 300_000);
function request(method: string, path: string, body?: unknown, ms = method === 'DELETE' ? CLOSE_MS : 120_000, signal?: AbortSignal): Promise<IncomingMessage> {
  return new Promise((ok, fail) => {
    const req = (tls ? httpsRequest : httpRequest)(base + path, { method, headers: key(), timeout: ms, signal }, res => {
      if (res.statusCode! < 300) return ok(res);
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('error', e => fail(new HttpError(502, `browser service: ${e.message}`)));
      res.on('data', c => {
        if ((size += c.length) > 64 << 20) { res.destroy(); fail(new HttpError(502, 'browser service: response exceeded 64 MB')); return; }
        chunks.push(c);
      }).on('end', () => {
        const data = Buffer.concat(chunks);
        // The service answers {error}; a proxy in front of it, such as one that ends TLS, may answer anything, and a throw here would
        // be outside the promise, ending the server.
        let why;
        try { why = JSON.parse(data.toString()).error; } catch { why = `${res.statusCode} ${data.toString().slice(0, 200)}`; }
        fail(new HttpError(502, `browser service: ${why}`, res.statusCode));
      });
    });
    req.on('error', e => fail(new HttpError(502, `the browser service at ${base} does not answer: ${e.message}`)));
    req.on('timeout', () => req.destroy(new Error(`nothing in ${ms / 1000} s`)));
    req.end(body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
}
async function call(method: string, path: string, body?: unknown, ms?: number, signal?: AbortSignal) {
  const res = await request(method, path, body, ms, signal), chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const c of res as AsyncIterable<Buffer>) {
      if ((size += c.length) > 64 << 20) { res.destroy(); throw new HttpError(502, 'browser service: response exceeded 64 MB'); }
      chunks.push(c);
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, `browser service: ${(e as Error).message}`);
  }
  return Buffer.concat(chunks);
}
const liveSessions = new Set<string>();
// Created but not registered, and our first DELETE failed. A subsequent listing
// can omit a session; retry by its known id until deletion or a definite gone.
const abandonedCreates = new Set<string>();
let inFlightSessionCreates = 0;
let sessionCreateEpoch = 0;
let browserCeilingVerified = false;
let browserIncompatibleMessage: string | undefined;
let capProbeInFlight: Promise<void> | undefined;
let lastCapProbeFailedAt = 0;
const capProbeCooldownMs = () => Math.max(0, Number(process.env.RF_CAP_PROBE_COOLDOWN_MS ?? 2_000));

export function isBrowserCeilingVerified(): boolean {
  return browserCeilingVerified;
}

export function resetBrowserCeilingVerification(): void {
  browserCeilingVerified = false;
  browserIncompatibleMessage = undefined;
  lastCapProbeFailedAt = 0;
}

export async function ensureCeilingVerified(): Promise<void> {
  if (browserCeilingVerified) return;
  const cooldown = capProbeCooldownMs();
  if (lastCapProbeFailedAt > 0 && Date.now() - lastCapProbeFailedAt < cooldown) {
    throw new HttpError(503, browserIncompatibleMessage ?? 'browser service ceiling capability is not verified yet; retry shortly');
  }
  if (!capProbeInFlight) {
    capProbeInFlight = probeCapabilities()
      .then(() => {
        lastCapProbeFailedAt = 0;
      })
      .catch(e => {
        browserCeilingVerified = false;
        lastCapProbeFailedAt = Date.now();
        const msg = e instanceof Error ? e.message : String(e);
        browserIncompatibleMessage = msg;
        throw new HttpError(503, msg, e instanceof HttpError ? e.upstreamStatus : undefined);
      })
      .finally(() => {
        capProbeInFlight = undefined;
      });
  }
  await capProbeInFlight;
  if (!browserCeilingVerified) {
    throw new HttpError(503, browserIncompatibleMessage ?? 'browser service ceiling capability is not verified yet; retry shortly');
  }
}

export async function browserJson(method: string, path: string, body?: unknown, ms?: number, signal?: AbortSignal) {
  const isV4Create = method === 'POST' && path === '/v4/sessions';
  const isV5Create = method === 'POST' && path === '/v5/sessions';
  const isCreate = isV4Create || isV5Create || (method === 'POST' && path === '/sessions');
  if ((isV4Create || isV5Create) && !browserCeilingVerified) {
    await ensureCeilingVerified();
  }
  if (isCreate) {
    inFlightSessionCreates++;
    sessionCreateEpoch++;
  }
  try {
    let raw: string;
    try {
      raw = (await call(method, path, body, ms, signal)).toString();
    } catch (e) {
      if (isV4Create && e instanceof HttpError && e.upstreamStatus === 404) {
        const msg = `browser service at ${base} does not support POST /v4/sessions: rollforward-browser >= 0.4.0 required`;
        browserCeilingVerified = false;
        browserIncompatibleMessage = msg;
        lastCapProbeFailedAt = Date.now();
        throw new HttpError(503, msg, 404);
      }
      if (isV5Create) {
        if (e instanceof HttpError && e.upstreamStatus === 404) throw new HttpError(503, 'browser service does not support guarded website sessions', 404);
        throw new HttpError(502, 'browser service could not create the guarded session', e instanceof HttpError ? e.upstreamStatus : undefined);
      }
      if (method === 'DELETE' && path.startsWith('/sessions/') && sessionGone(e)) {
        liveSessions.delete(path.slice('/sessions/'.length).split(/[/?]/)[0]);
      }
      throw e;
    }
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { throw new HttpError(502, 'browser service: invalid JSON'); }
    if (isCreate && parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
      if (isV5Create && (!SAFE_OPEN_ID_RE.test(parsed.id) || liveSessions.has(parsed.id))) {
        throw new HttpError(502, 'browser service returned an invalid guarded session id');
      }
      liveSessions.add(parsed.id);
    } else if (method === 'DELETE' && path.startsWith('/sessions/')) {
      liveSessions.delete(path.slice('/sessions/'.length).split(/[/?]/)[0]);
    }
    return parsed;
  } finally {
    if (isCreate) {
      inFlightSessionCreates--;
      sessionCreateEpoch++;
    }
  }
}
// A file in a session's browser, its parts encoded and none . or .., which would lead out of the session to the service's other calls.
export function files(id: string, path: string) {
  const parts = path.replace(/\\/g, '/').replace(/^\//, '').split('/');
  if (parts.some(p => p === '.' || p === '..')) throw new HttpError(400, `${path}: a path without . or .. in it`);
  return `/sessions/${id}/files/${parts.map(encodeURIComponent).join('/')}`;
}

// The runs' own print browser, at $RF_BROWSERS/print: no website, login or host, for a run to render what it has, such as a mail as
// HTML, and print it with page.pdf(); it reaches nothing, and closes with its last connection, for half an hour at most.
export const PRINT = 'print';
const printer = async () => (await browserJson('POST', '/sessions', { site: { hosts: [], public: true }, ttl_s: 1800 })).id as string;

const siteHostsIgnoringDisallow = (w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>) => {
  const ex = except();
  return effectiveSiteHosts(w).filter(h => !ex.some(x => covers(h, x) || covers(x, h)));
};

const allowedHosts = (w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>) => {
  const ex = except();
  return effectiveSiteHosts(w).filter(h => !ex.some(x => covers(h, x) || covers(x, h)) && (h.startsWith('*.') || !isHostDisallowed(h)));
};

// A website's keepalive page is one of its own, or one over https on a host the deployment lets it reach, such as its sign-on
// provider's sign-in address, which leads back to it: not a disallowed or excluded host, nor rollforward's own, nor one written with
// a trailing dot. A keepalive turn's browser is the website's, started there.
const KEEPALIVE_PAGE = "keepalive: a page of the website, or one over https on a host it reaches, such as its sign-in's, by its address or path, such as https://portal.example.com/app/";
const keepalivePageOk = (page: URL, w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>, opts?: WebsiteOriginCheckOpts) => {
  if (page.origin === new URL(w.url).origin) return true;
  const host = page.hostname;
  return page.protocol === 'https:' && !page.port && !host.endsWith('.') && matchesAnyHost(allowedHosts(w), host)
    && !isHostDisallowed(host) && !matchesAnyHost(except(), host) && !isSelfRollForwardHost(host, opts);
};

const exactInternalHosts = (w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts' | 'via'>) => {
  const let_ = letIn();
  return [...new Set(allowedHosts(w).filter(h => !throughVpn(w, h) && !h.startsWith('*.') && !!let_[h]))];
};

export type BrowserCapabilities = {
  version: string;
  auditV2: number;
  seal: boolean;
  activity: boolean;
  ceiling: boolean;
  sessionsV4: boolean;
  guardV1?: boolean;
};

export class BrowserIncompatibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserIncompatibleError';
  }
}

export async function probeCapabilities(): Promise<BrowserCapabilities> {
  let raw: any;
  try {
    raw = await browserJson('GET', '/capabilities', undefined, 5_000);
  } catch (e) {
    if (e instanceof HttpError && e.upstreamStatus === 404) {
      const msg = `browser service at ${base} does not expose /capabilities: rollforward-browser >= 0.4.0 required`;
      browserCeilingVerified = false;
      browserIncompatibleMessage = msg;
      throw new BrowserIncompatibleError(msg);
    }
    if (e instanceof HttpError && e.status === 502 && e.message === 'browser service: invalid JSON') {
      browserCeilingVerified = false;
      browserIncompatibleMessage = e.message;
    }
    throw e;
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    typeof raw.version !== 'string' ||
    !raw.version ||
    typeof raw.auditV2 !== 'number' ||
    !Number.isInteger(raw.auditV2) ||
    raw.auditV2 < 0 ||
    typeof raw.seal !== 'boolean' ||
    typeof raw.activity !== 'boolean' ||
    (raw.ceiling !== undefined && typeof raw.ceiling !== 'boolean') ||
    (raw.sessionsV4 !== undefined && typeof raw.sessionsV4 !== 'boolean') ||
    (raw.guardV1 !== undefined && typeof raw.guardV1 !== 'boolean')
  ) {
    browserCeilingVerified = false;
    browserIncompatibleMessage = 'browser service: malformed /capabilities response';
    throw new HttpError(502, 'browser service: malformed /capabilities response');
  }
  const caps: BrowserCapabilities = {
    version: raw.version,
    auditV2: raw.auditV2,
    seal: raw.seal,
    activity: raw.activity,
    ceiling: raw.ceiling === true,
    sessionsV4: raw.sessionsV4 === true,
    ...(typeof raw.guardV1 === 'boolean' && { guardV1: raw.guardV1 }),
  };
  if (caps.auditV2 < 2 || !caps.seal || !caps.ceiling || !caps.sessionsV4) {
    const msg = `browser service at ${base} (version ${caps.version}, auditV2=${caps.auditV2}, seal=${caps.seal}, ceiling=${caps.ceiling}, sessionsV4=${caps.sessionsV4}) is incompatible: rollforward-browser >= 0.4.0 required`;
    browserCeilingVerified = false;
    browserIncompatibleMessage = msg;
    throw new BrowserIncompatibleError(msg);
  }
  browserCeilingVerified = true;
  browserIncompatibleMessage = undefined;
  lastCapProbeFailedAt = 0;
  return caps;
}

export async function viewActivity(id: string, query?: number | { after?: number; httpAfter?: number; cdpAfter?: number }): Promise<unknown> {
  const qs = new URLSearchParams();
  if (typeof query === 'number') {
    qs.set('after', String(Math.max(0, Math.floor(query))));
  } else if (query) {
    if (query.httpAfter !== undefined) qs.set('httpAfter', String(Math.max(0, Math.floor(query.httpAfter))));
    if (query.cdpAfter !== undefined) qs.set('cdpAfter', String(Math.max(0, Math.floor(query.cdpAfter))));
    if (query.after !== undefined && query.httpAfter === undefined && query.cdpAfter === undefined) {
      qs.set('after', String(Math.max(0, Math.floor(query.after))));
    }
  } else {
    qs.set('after', '0');
  }
  try {
    return await browserJson('GET', `/sessions/${id}/view/activity?${qs.toString()}`, undefined, 5_000);
  } catch (e) {
    const upstreamStatus = e instanceof HttpError ? e.upstreamStatus : undefined;
    if (upstreamStatus === 404 || upstreamStatus === 410) throw new HttpError(404, 'activity hud not available');
    throw e;
  }
}

function wildcardHasPermittedHost(pattern: string, hardEx: readonly string[], disallow: readonly string[]): boolean {
  const base = pattern.slice(2);
  let label = 'rf-probe';
  while (disallow.some(r => r.includes(label)) || hardEx.some(r => r.includes(label))) label += '0';
  const fresh = `${label}.${base}`;
  if (matchesAnyHost(hardEx, fresh)) return false;
  if (!isDisallowedHost(disallow, fresh)) return true;
  for (const rawRule of disallow) {
    const parsed = parseHostPattern(rawRule, { allowNegated: true, allowIp: false, requireDot: true });
    if (!parsed || !parsed.negated) continue;
    const candidate = parsed.wildcard ? `${label}.${parsed.base}` : parsed.base;
    if (covers(pattern, candidate) && !matchesAnyHost(hardEx, candidate) && !isDisallowedHost(disallow, candidate)) {
      return true;
    }
  }
  return false;
}

function trimBrowserState(
  state: unknown,
  allowed: readonly string[],
  hardEx: readonly string[],
  disallow: readonly string[],
  contacted?: readonly string[],
): { cookies?: { domain?: string }[]; origins?: { origin?: string; localStorage?: unknown[] }[]; [k: string]: unknown } {
  const s = (state && typeof state === 'object' ? state : {}) as { cookies?: { domain?: string }[]; origins?: { origin?: string; localStorage?: unknown[] }[]; [k: string]: unknown };
  const hostOk = (h: string) => {
    const norm = normalizeHostname(h);
    if (!norm) return false;
    if (matchesAnyHost(hardEx, norm) || isDisallowedHost(disallow, norm)) return false;
    return allowed.some(p => covers(p, norm));
  };
  const activeHosts = contacted ? contacted.filter(hostOk) : undefined;
  return {
    ...s,
    ...(Array.isArray(s.cookies) && {
      cookies: s.cookies.filter(c => {
        const d = String(c?.domain ?? '').toLowerCase(), isDomainCookie = d.startsWith('.'), dom = d.replace(/^\./, '');
        const normDom = normalizeHostname(dom);
        if (!normDom || matchesAnyHost(hardEx, normDom) || isDisallowedHost(disallow, normDom)) return false;
        // S2-06: Apply private-PSL guard unconditionally to EVERY domain cookie before either matching branch.
        if (isDomainCookie && !getDomain(normDom, { allowPrivateDomains: true })) return false;
        if (activeHosts) {
          return activeHosts.some(h => {
            const nh = normalizeHostname(h);
            if (!nh) return false;
            if (!isDomainCookie) return normDom === nh;
            return nh === normDom || nh.endsWith(`.${normDom}`);
          });
        }
        if (!isDomainCookie) return allowed.some(p => covers(p, normDom));
        // S2-06: Require at least one permitted (non-hardEx, non-disallowed) destination within .normDom's scope.
        return allowed.some(p => {
          if (!p.startsWith('*.')) {
            const np = normalizeHostname(p);
            return Boolean(np && (np === normDom || np.endsWith(`.${normDom}`)) && !matchesAnyHost(hardEx, np) && !isDisallowedHost(disallow, np));
          }
          if (covers(p, normDom)) return true;
          const pBase = p.slice(2);
          if (pBase === normDom || pBase.endsWith(`.${normDom}`)) {
            return wildcardHasPermittedHost(p, hardEx, disallow);
          }
          return false;
        });
      }),
    }),
    ...(Array.isArray(s.origins) && {
      origins: s.origins.filter(o => {
        const h = URL.parse(String(o?.origin ?? ''))?.hostname;
        if (!h || !hostOk(h)) return false;
        return activeHosts ? activeHosts.some(ah => normalizeHostname(ah) === normalizeHostname(h)) : true;
      }),
    }),
  };
}

function canonicalPartitionKey(c: { partitionKey?: unknown; hasCrossSiteAncestor?: unknown; _crHasCrossSiteAncestor?: unknown }): string {
  const pk = c?.partitionKey;
  const cookieAnc = typeof c?.hasCrossSiteAncestor === 'boolean'
    ? c.hasCrossSiteAncestor
    : (typeof c?._crHasCrossSiteAncestor === 'boolean' ? c._crHasCrossSiteAncestor : undefined);
  if (pk === undefined || pk === null || pk === '') {
    return cookieAnc !== undefined ? `\0anc=${cookieAnc ? '1' : '0'}` : '';
  }
  if (typeof pk === 'string') {
    return `\0pk=${pk}${cookieAnc !== undefined ? `\0anc=${cookieAnc ? '1' : '0'}` : ''}`;
  }
  if (typeof pk === 'object' && !Array.isArray(pk)) {
    const obj = pk as Record<string, unknown>;
    const top = typeof obj.topLevelSite === 'string' ? obj.topLevelSite : '';
    const hasAnc = typeof obj.hasCrossSiteAncestor === 'boolean'
      ? obj.hasCrossSiteAncestor
      : (typeof obj._crHasCrossSiteAncestor === 'boolean' ? obj._crHasCrossSiteAncestor : cookieAnc);
    const extraKeys = Object.keys(obj).filter(k => k !== 'topLevelSite' && k !== 'hasCrossSiteAncestor' && k !== '_crHasCrossSiteAncestor').sort();
    const extra = extraKeys.length ? `\0ext=${JSON.stringify(extraKeys.map(k => [k, obj[k]]))}` : '';
    return `\0pk=${top}${hasAnc !== undefined ? `\0anc=${hasAnc ? '1' : '0'}` : ''}${extra}`;
  }
  return `\0pk=${JSON.stringify(pk)}`;
}

function cookieKey(c: { name?: unknown; domain?: unknown; path?: unknown; partitionKey?: unknown; hasCrossSiteAncestor?: unknown }): string {
  return `${String(c?.name ?? '')}\0${String(c?.domain ?? '').toLowerCase()}\0${String(c?.path ?? '/')}${canonicalPartitionKey(c)}`;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function mergeWritebackState(
  email: string,
  loginId: string,
  w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>,
  freshRawState: unknown,
  openedDisallow: readonly string[] = [],
  openedHardExcept?: readonly string[],
): {
  state: { cookies?: any[]; origins?: any[]; [k: string]: unknown };
  freshTrimmed: { cookies?: any[]; origins?: any[]; [k: string]: unknown };
  hadWithheld: boolean;
  prevUsable: boolean;
} {
  const curHardEx = except();
  const curDisallow = disallowedView();
  const openHardEx = openedHardExcept ?? curHardEx;
  const openDisallow = Object.isFrozen(openedDisallow) ? openedDisallow : Object.freeze([...openedDisallow]);
  const siteUniverse = effectiveSiteHosts(w);
  const allowedFor = (hx: readonly string[], dis: readonly string[]) =>
    siteUniverse.filter(h => !hx.some(x => covers(h, x) || covers(x, h)) && (h.startsWith('*.') || !isDisallowedHost(dis, h)));

  const curAllowed = allowedFor(curHardEx, curDisallow);
  const samePolicy = sameStringList(curHardEx, openHardEx) && sameStringList(curDisallow, openDisallow);
  const openAllowed = samePolicy ? curAllowed : allowedFor(openHardEx, openDisallow);

  const freshByCur = trimBrowserState(freshRawState, curAllowed, curHardEx, curDisallow);
  const freshTrimmed = samePolicy ? freshByCur : trimBrowserState(freshByCur, openAllowed, openHardEx, openDisallow);

  let prevRaw: unknown;
  try { prevRaw = JSON.parse(secret(email, loginId)); } catch { prevRaw = undefined; }
  const prevUsable = hasUsableBrowserState(prevRaw);
  const hasAnyRestriction = curHardEx.length > 0 || openHardEx.length > 0 || curDisallow.length > 0 || openDisallow.length > 0;
  if (!prevRaw || !hasAnyRestriction) {
    return { state: freshTrimmed, freshTrimmed, hadWithheld: false, prevUsable };
  }

  const prevInSite = trimBrowserState(prevRaw, siteUniverse, [], []);
  const keptByCur = trimBrowserState(prevInSite, curAllowed, curHardEx, curDisallow);
  const keptByOpen = samePolicy ? keptByCur : trimBrowserState(prevInSite, openAllowed, openHardEx, openDisallow);
  const keptCurCookies = new Set(keptByCur.cookies ?? []);
  const keptOpenCookies = new Set(keptByOpen.cookies ?? []);
  const keptCurOrigins = new Set(keptByCur.origins ?? []);
  const keptOpenOrigins = new Set(keptByOpen.origins ?? []);

  const withheldCookies = (prevInSite.cookies ?? []).filter(c => !keptCurCookies.has(c) || !keptOpenCookies.has(c));
  const withheldOrigins = (prevInSite.origins ?? []).filter(o => !keptCurOrigins.has(o) || !keptOpenOrigins.has(o));
  const hadWithheld = withheldCookies.length > 0 || withheldOrigins.length > 0;
  if (!hadWithheld) {
    return { state: freshTrimmed, freshTrimmed, hadWithheld: false, prevUsable };
  }

  // Withheld cookies/origins from open-time or close-time policy cannot be overwritten by unauthorized fresh state.
  const withheldCookieKeys = new Set(withheldCookies.map(cookieKey));
  const mergedCookies: any[] = [];
  const seenCookies = new Set<string>();
  for (const c of freshTrimmed.cookies ?? []) {
    const k = cookieKey(c);
    if (withheldCookieKeys.has(k) || seenCookies.has(k)) continue;
    seenCookies.add(k);
    mergedCookies.push(c);
  }
  for (const c of withheldCookies) {
    const k = cookieKey(c);
    if (!seenCookies.has(k)) {
      seenCookies.add(k);
      mergedCookies.push(c);
    }
  }

  const withheldOriginKeys = new Set(withheldOrigins.map(o => String(o?.origin ?? '').toLowerCase()));
  const mergedOrigins: any[] = [];
  const seenOrigins = new Set<string>();
  for (const o of freshTrimmed.origins ?? []) {
    const k = String(o?.origin ?? '').toLowerCase();
    if (withheldOriginKeys.has(k) || seenOrigins.has(k)) continue;
    seenOrigins.add(k);
    mergedOrigins.push(o);
  }
  for (const o of withheldOrigins) {
    const k = String(o?.origin ?? '').toLowerCase();
    if (!seenOrigins.has(k)) {
      seenOrigins.add(k);
      mergedOrigins.push(o);
    }
  }

  return {
    state: { ...freshTrimmed, cookies: mergedCookies, origins: mergedOrigins },
    freshTrimmed,
    hadWithheld: true,
    prevUsable,
  };
}

function readSealedHeader(email: string, id: string, expectedHeader: string, login?: Login): string {
  const path = join(personDir(email), `${id}.sealed`);
  if (!existsSync(path)) return '';
  const raw = secret(email, id);
  // Check legacyHeader binding BEFORE interpreting plaintext: '' (unknown provenance) or mismatch always fails closed.
  if (login?.legacyHeader !== undefined) {
    if (!login.legacyHeader || login.legacyHeader.toLowerCase() !== expectedHeader.toLowerCase()) {
      return '';
    }
    // If an interrupted re-seal already wrote the structured envelope for this matching header, unwrap it cleanly.
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.header === 'string' && typeof parsed.value === 'string' && Object.keys(parsed).length === 2) {
        return parsed.header.toLowerCase() === expectedHeader.toLowerCase() ? parsed.value : '';
      }
    } catch {}
    return raw;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.header === 'string' && typeof parsed.value === 'string') {
      return parsed.header.toLowerCase() === expectedHeader.toLowerCase() ? parsed.value : '';
    }
  } catch {}
  return raw;
}

function sealHeader(email: string, id: string, header: string, value: string) {
  mkdirSync(personDir(email), { recursive: true, mode: 0o700 });
  seal(email, id, JSON.stringify({ header, value }));
}

const openSession = async (
  siteName: string,
  w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts' | 'via'>,
  ttl_s: number,
  state?: unknown,
  via?: Via,
  audit = false,
  mode?: GuardMode,
  start = w.url,
): Promise<{ id: string; shots?: string; seal?: string; logV2?: string; cdpLog?: string; activity?: string; guard?: unknown }> => {
  const hosts = allowedHosts(w);
  const internal = exactInternalHosts(w);
  const hardEx = except();
  const disallow = [...disallowedView()];
  return browserJson('POST', mode ? '/v5/sessions' : '/v4/sessions', {
    ...(mode && { guard: { v: 1, mode } }),
    site: {
      siteName,
      hosts,
      ...(!internal.length && { public: true as const }),
      httpsOnlyExternal: true,
      hardExcept: hardEx,
      ...(disallow.length && { disallow }),
      start_url: start,
      via,
    },
    internalHosts: internal,
    state,
    ttl_s,
    ...(audit && {
      audit: true,
      auditV2: {
        v: 2,
        cdp: true,
        hud: true,
      },
    }),
  });
};
const open = async (siteName: string, w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts' | 'via'>, ttl_s: number, state?: unknown, via?: Via, start?: string): Promise<string> => (await openSession(siteName, w, ttl_s, state, via, false, undefined, start)).id;
const throughVpn = (w: Pick<CatalogWebsite, 'url' | 'via'>, host: string) => !!w.via && vpnHosts(w.url).some(p => covers(p, host));
const internalHosts = (w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts' | 'via'>) => [...new Set([...effectiveSiteHosts(w).filter(h => !throughVpn(w, h) && !h.startsWith('*.') && letIn()[h]), ...(w.via ? vpnHosts(w.url) : [])])];
type Entry = {
  n?: number;
  rec?: string;
  t?: string;
  method: string;
  effectiveMethod?: string;
  isWrite?: boolean;
  url: string;
  status: number;
  dest?: string;
  logoutNav?: boolean;
  from?: string;
  blocked?: string;
  error?: string;
  live?: boolean;
  liveAtEnd?: boolean;
  policy?: CompactPolicyDecision;
  [k: string]: unknown;
};
const close = (id: string): Promise<{ state: unknown; log: Entry[] }> => browserJson('DELETE', `/sessions/${id}`);
const sessionGone = (e: unknown) => e instanceof HttpError && (e.upstreamStatus === 404 || e.upstreamStatus === 410);

// A websocket passed through to the service's `path`, with the key added.
export function passUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, path: string, onGone?: () => void,
  opts?: { signal: AbortSignal; onStatus: (status: number) => void }) {
  if (opts?.signal.aborted || socket.destroyed) return;
  const port = Number(u.port || (tls ? 443 : 80));
  const dialHost = u.hostname.replace(/^\[(.*)\]$/, '$1');
  const up = tls ? tlsConnect({ host: dialHost, port, servername: isIP(dialHost) ? undefined : dialHost }) : connect(port, dialHost);
  const closeDownstream = () => {
    if (socket.destroyed) return;
    if (!socket.writableEnded || socket.writableFinished) {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 2_000);
    timer.unref?.();
    socket.once('finish', () => {
      clearTimeout(timer);
      if (!socket.destroyed) socket.destroy();
    });
    socket.once('close', () => clearTimeout(timer));
  };
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
  socket.on('close', () => up.destroy());
  if (opts) {
    const cut = () => { up.destroy(); socket.destroy(); };
    opts.signal.addEventListener('abort', cut, { once: true });
    up.once('close', () => opts.signal.removeEventListener('abort', cut));
  }
  const headers: Record<string, unknown> = { ...req.headers, host: u.host, ...key() };
  delete headers.cookie;
  // Strip all x-rf-* and x_rf_* headers so external callers can never spoof internal nonces (§3.1.1).
  for (const k of Object.keys(headers)) {
    if (/^x[-_]rf[-_]/i.test(k)) delete headers[k];
  }
  up.write(`GET ${path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  up.write(head);
  socket.pipe(up);
  if (!onGone && !opts) {
    up.once('close', closeDownstream);
    up.pipe(socket);
    return;
  }
  let prefix = Buffer.alloc(0);
  let done = false;
  const checkStatus = (line: string) => {
    const status = Number(/^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(line)?.[1]);
    if (status === 404 || status === 410) {
      try { onGone?.(); } catch {}
    }
    try { opts?.onStatus(status); } catch { socket.destroy(); }
  };
  const onEnd = () => {
    if (done) return;
    done = true;
    up.off('data', onData);
    const buffered = prefix;
    prefix = Buffer.alloc(0);
    if (buffered.length) {
      const eol = buffered.indexOf('\r\n');
      checkStatus((eol === -1 ? buffered : buffered.subarray(0, eol)).toString('latin1'));
      if (!socket.destroyed) socket.write(buffered);
    }
    if (!socket.destroyed) socket.end();
  };
  const onData = (chunk: Buffer) => {
    prefix = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
    const eol = prefix.indexOf('\r\n');
    if (eol === -1 && prefix.length < 1024) return;
    done = true;
    up.off('data', onData);
    up.off('end', onEnd);
    const buffered = prefix;
    prefix = Buffer.alloc(0);
    checkStatus((eol === -1 ? buffered : buffered.subarray(0, eol)).toString('latin1'));
    if (socket.destroyed) return;
    const ok = socket.write(buffered);
    if (up.readableEnded) {
      socket.end();
      return;
    }
    up.pipe(socket);
    if (!ok) {
      up.pause();
      socket.once('drain', () => { if (!up.destroyed && !socket.destroyed) up.resume(); });
    }
  };
  up.on('data', onData);
  up.once('end', onEnd);
  up.once('close', () => {
    prefix = Buffer.alloc(0);
    closeDownstream();
  });
}

// ---- Deployment Website Catalog (.rf/websites.json) & Host Packs (.rf/host-packs.json):
// Admins define websites centrally for the deployment (url, description, packs, hosts, readOnlyHosts, writeback, header, via,
// keepalive, every, status). People hold personal logins (web:<handle>, optionally mapped to catalog site via login.site for
// multi-account or migrated handles) and workspace grants keyed by (workspace, handle, person).

export type Website = CatalogWebsite;
export { catalogSitesView, effectiveSiteHosts, expandedExtraHosts, getCatalogSite, getWebsiteRequest, hostPacksView, matchHostPacks, readCatalogSites, readHostPacks, readWebsiteRequests, saveCatalogSites, saveHostPacks, saveWebsiteRequests, websiteRequestsView, type CatalogWebsite, type HostPack, type WebsiteRequest } from './websites.ts';

const catalogMemGenerations = new Map<string, number>();

export function resolveLoginSite(email: string, handle: string, login?: Login): { handle: string; catalogId: string; site?: CatalogWebsite; login?: Login } {
  const l = login ?? logins(email).find(x => x.id === `web:${handle}`);
  const catalogId = l?.site ?? handle;
  return { handle, catalogId, site: getCatalogSite(catalogId), login: l };
}

function catalogWebsite(slug: string): CatalogWebsite {
  const w = getCatalogSite(slug);
  if (!w) throw new HttpError(404, `no website ${slug} in this deployment`);
  return w;
}

export function catalogView(caller?: Me, includeArchived = false) {
  const showVpn = caller ? can(caller, 'vpn') : false;
  const packs = hostPacksView();
  const sites: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [slug, w] of Object.entries(catalogSitesView())) {
    if (!includeArchived && w.status !== 'active') continue;
    const { via, ...rest } = w;
    sites[slug] = {
      ...rest,
      ...(showVpn && via ? { via } : {}),
      effectiveHosts: expandedExtraHosts(w, packs),
    };
  }
  return { version: 1, sites, packs };
}

export function sitesForPerson(email: string, caller?: Me) {
  const showVpn = caller ? can(caller, 'vpn') : false;
  const packs = hostPacksView();
  const catalog = catalogSitesView();
  const out: Record<string, Record<string, unknown>> = Object.create(null);
  const project = (slug: string, w: CatalogWebsite, handle = slug) => {
    const { via, ...rest } = w;
    return {
      ...rest,
      ...(showVpn && via ? { via } : {}),
      effectiveHosts: expandedExtraHosts(w, packs),
      catalogSite: slug,
      ...(handle !== slug && { handle }),
    };
  };
  for (const [slug, w] of Object.entries(catalog)) {
    if (w.status !== 'active') continue;
    out[slug] = project(slug, w);
  }
  const seenAlias = new Set<string>();
  const myLogins = logins(email);
  const existingHandles = new Set<string>();
  for (const l of myLogins) {
    if (l.kind !== 'website' || !l.id.startsWith('web:')) continue;
    const handle = l.id.slice(4), slug = loginSiteId(l), w = Object.hasOwn(catalog, slug) ? catalog[slug] : undefined;
    existingHandles.add(handle);
    seenAlias.add(`${slug}\0${handle}`);
    if (out[handle] && slug === handle) continue;
    // S3 R2-02: Never let an aliased login (slug !== handle) hide a separate canonical catalog site at out[handle].
    let key = handle;
    if (Object.hasOwn(out, key)) {
      key = `${slug}:${handle}`;
      let n = 2;
      while (Object.hasOwn(out, key)) key = `${slug}:${handle}:${n++}`;
    }
    if (w) {
      out[key] = project(slug, w, handle);
    } else {
      out[key] = { url: '', hosts: [], effectiveHosts: [], writeback: true, status: 'archived', catalogSite: slug, handle };
    }
  }
  // Surface signed-out aliased handles that still have a live personal grant bound to an active catalog site
  // so users can restore their original handle directly from the Logins page without losing workspace approval.
  for (const g of Object.values(grantsView())) {
    if (g.person !== email || (g.state !== 'pending' && g.state !== 'approved')) continue;
    const slug = g.catalogSite, handle = g.site;
    if (!slug || slug === handle || existingHandles.has(handle) || seenAlias.has(`${slug}\0${handle}`)) continue;
    const w = Object.hasOwn(catalog, slug) ? catalog[slug] : undefined;
    if (!w || w.status !== 'active') continue;
    seenAlias.add(`${slug}\0${handle}`);
    let key = Object.hasOwn(out, handle) ? `${slug}:${handle}` : handle;
    let n = 2;
    while (Object.hasOwn(out, key)) key = `${slug}:${handle}:${n++}`;
    out[key] = project(slug, w, handle);
  }
  return out;
}

// ---- Signing in: a short open browser, with only admin-approved exact names able to reach internal addresses.
// A website that names a header, such as Retail Link's x-bot-token, which its sign-in needs and its pages never send, has the
// person's token for it on that browser's requests to its address, put there by the browser service, so the browser never holds
// it. It is sealed with their login as they save it, and used again when they sign in again without a new one; never sent for a
// run's browser.

type SignIn = { email: string; site: string; catalogSite: string; name: string; token?: string; since: number; expires: number; website: CatalogWebsite; epoch: string; generation: number; createOnly?: boolean; saving?: boolean; release?: () => void };
const signIns = new Map<string, SignIn>();
let nextSignInGen = 0;
const signInGenerations = new Map<string, { gen: number; refs: number }>();

function currentSignInGen(key: string): number {
  return signInGenerations.get(key)?.gen ?? 0;
}
function retainSignInKey(key: string): () => void {
  let entry = signInGenerations.get(key);
  if (!entry) signInGenerations.set(key, entry = { gen: 0, refs: 0 });
  entry.refs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = signInGenerations.get(key);
    if (cur && --cur.refs <= 0) signInGenerations.delete(key);
  };
}
function bumpSignInKey(key: string): number {
  const gen = ++nextSignInGen;
  const entry = signInGenerations.get(key);
  if (entry) entry.gen = gen;
  return gen;
}
export function signInGenerationCount(): number {
  return signInGenerations.size;
}

function websiteEpoch(catalogId: string, w = getCatalogSite(catalogId)): string | undefined {
  return w && JSON.stringify([rfDir(), catalogId, w.url, w.added, w.via ?? '', w.status, w.generation ?? 0, catalogMemGenerations.get(catalogId) ?? 0]);
}

function sessionEpoch(email: string, handle: string, catalogId?: string, login = logins(email).find(l => l.id === `web:${handle}`), w?: CatalogWebsite): string | undefined {
  const cid = catalogId ?? login?.site ?? handle;
  const we = websiteEpoch(cid, w ?? getCatalogSite(cid));
  return we && JSON.stringify([we, login?.since ?? null]);
}

function loginEpoch(email: string, handle: string, catalogId?: string, login = logins(email).find(l => l.id === `web:${handle}`), w?: CatalogWebsite): string | undefined {
  const cid = catalogId ?? login?.site ?? handle;
  const we = websiteEpoch(cid, w ?? getCatalogSite(cid));
  return we && JSON.stringify([we, currentSignInGen(`${email} ${handle}`), login?.since ?? null]);
}

const signInTimers = new Map<string, { wipe?: ReturnType<typeof setTimeout>; sweep?: ReturnType<typeof setTimeout> }>();
const MAX_TIMEOUT_MS = 0x7fffffff;
function signInGraceMs() {
  const n = Number(process.env.RF_SIGNIN_SWEEP_GRACE_MS ?? 60_000);
  return Number.isFinite(n) ? Math.min(MAX_TIMEOUT_MS, Math.max(0, n)) : 60_000;
}
function clearSignInTimers(id: string) {
  const timers = signInTimers.get(id);
  if (!timers) return;
  if (timers.wipe) clearTimeout(timers.wipe);
  if (timers.sweep) clearTimeout(timers.sweep);
  signInTimers.delete(id);
}
function dropSignIn(id: string) {
  clearSignInTimers(id);
  return signIns.delete(id);
}
function trackSignIn(id: string, signing: SignIn) {
  clearSignInTimers(id);
  signIns.set(id, signing);
  const remaining = Math.min(MAX_TIMEOUT_MS, Math.max(0, signing.expires - Date.now()));
  const sweepDelay = Math.min(MAX_TIMEOUT_MS, remaining + signInGraceMs());
  const wipe = setTimeout(() => {
    if (signIns.get(id) === signing) signing.token = undefined;
  }, remaining);
  wipe.unref();
  const sweep = setTimeout(() => {
    signInTimers.delete(id);
    if (signIns.get(id) === signing && !signing.saving) {
      dropSignIn(id);
      signing.release?.();
      changes.emit('change', 'tree');
      void close(id).catch(() => {});
    }
  }, sweepDelay);
  sweep.unref();
  signInTimers.set(id, { wipe, sweep });
}

function currentSignIn(s: SignIn) {
  const w = getCatalogSite(s.catalogSite);
  if (!w || w.status !== 'active' || w.header !== s.website.header || loginEpoch(s.email, s.site, s.catalogSite) !== s.epoch)
    throw new HttpError(409, 'This sign-in was superseded; sign in again.');
  return w;
}

function currentConsumedSignIn(s: SignIn) {
  try { return currentSignIn(s); }
  catch (e) {
    if (e instanceof HttpError && e.status === 409) throw new HttpError(410, e.message);
    throw e;
  }
}

export async function startSignIn(email: string, slugOrHandle: string, given: string, caller?: Me, recheck?: () => void, opts?: { handle?: string; createOnly?: boolean }): Promise<string> {
  const createOnly = opts?.createOnly === true;
  const myLogins = logins(email);
  const existing = myLogins.find(l => l.id === `web:${slugOrHandle}`);
  let handle: string, catalogId: string;
  if (existing && !opts?.handle && !createOnly) {
    handle = slugOrHandle;
    catalogId = existing.site ?? slugOrHandle;
  } else {
    catalogId = slugOrHandle;
    if (opts?.handle !== undefined && opts.handle !== '') {
      const requested = opts.handle.trim();
      if (!/^[a-z0-9][a-z0-9-]*$/.test(requested) || requested === PRINT || requested.length > 120)
        throw new HttpError(400, `handle: lowercase letters, digits and dashes (at most 120 characters), and not ${PRINT}`);
      const hasMatchingLiveGrant = Object.values(grantsView()).some(
        g => (g.state === 'pending' || g.state === 'approved') && g.person === email && g.site === requested && g.catalogSite === catalogId,
      );
      if (requested !== catalogId && getCatalogSite(requested) && !hasMatchingLiveGrant)
        throw new HttpError(409, `${requested} is already a deployment website name; choose a different account label`);
      const conflict = myLogins.find(l => l.id === `web:${requested}`);
      if (conflict && (conflict.site ?? requested) !== catalogId)
        throw new HttpError(409, `you already have a login named ${requested} for ${conflict.site ?? requested}`);
      handle = requested;
    } else {
      handle = catalogId;
    }
  }
  const handleLogin = myLogins.find(l => l.id === `web:${handle}`);
  if (createOnly && handleLogin) {
    throw new HttpError(409, `you already have a login named ${handle}; use Sign in again on that account or choose a different account label`);
  }
  const w = catalogWebsite(catalogId);
  if (w.status !== 'active') throw new HttpError(409, `${catalogId} is archived; an admin must unarchive it before signing in`);
  if (w.via && caller && !can(caller, 'vpn')) throw new HttpError(403, 'vpn capability required to open a VPN-routed website sign-in');
  const kept = `web:${handle}.header`, key = `${email} ${handle}`;
  const startHost = new URL(w.url).hostname;
  if (isHostDisallowed(startHost)) throw new HttpError(403, `${startHost} is disallowed by deployment policy`);
  let token;
  if (w.header) {
    // Only reuse a saved header seal when an existing login row is already bound to this exact catalog site.
    token = given.trim() || (handleLogin && loginSiteId(handleLogin) === catalogId ? readSealedHeader(email, kept, w.header, handleLogin) : '');
    if (!token) throw new HttpError(400, `${handle} needs your ${w.header} to sign in: give it in the box under its name, on the Logins page`);
    if (/[^\x20-\x7e]/.test(token)) throw new HttpError(400, `${w.header}: letters, digits and punctuation`);
  }
  const release = retainSignInKey(key);
  let tracked = false;
  try {
    const generation = bumpSignInKey(key);
    changes.emit('change', 'tree');
    const ttl_s = Number(process.env.RF_SIGNIN_S ?? 600), since = Date.now();
    const signing: SignIn = {
      email, site: handle, catalogSite: catalogId, name: handle, token, since, expires: since + ttl_s * 1000,
      website: w, epoch: loginEpoch(email, handle, catalogId)!, generation,
      ...(createOnly && { createOnly: true }), release,
    };
    await checkHost(startHost, !!w.via);
    const via = await vpnVia(email, w, caller);
    recheck?.();
    if (createOnly && logins(email).some(l => l.id === `web:${handle}`)) {
      throw new HttpError(409, `you already have a login named ${handle}; use Sign in again on that account or choose a different account label`);
    }
    currentSignIn(signing);
    const before = [...signIns].find(([, s]) => s.email === email && s.site === handle)?.[0];
    if (before) await endSignIn(email, before, false).catch(e => console.error(`ending the previous sign-in to ${handle}:`, e));
    recheck?.();
    if (createOnly && logins(email).some(l => l.id === `web:${handle}`)) {
      throw new HttpError(409, `you already have a login named ${handle}; use Sign in again on that account or choose a different account label`);
    }
    const current = currentSignIn(signing);
    const openedInternal = internalHosts(current);
    const exactInternal = openedInternal.filter(h => !h.startsWith('*.') && !throughVpn(current, h));
    const beforeCeilingRev = ceilingRev();
    const hardEx = except(), disallow = [...disallowedView()];
    const id = (await browserJson('POST', '/v4/sessions', {
      site: {
        siteName: catalogId,
        hosts: openedInternal,
        open: true,
        except: hardEx,
        hardExcept: hardEx,
        ...(disallow.length && { disallow }),
        httpsOnlyExternal: true,
        start_url: current.url,
        via,
        ...(token && { headers: { [current.header!]: token } }),
      },
      internalHosts: exactInternal,
      ttl_s,
    })).id;
    try {
      recheck?.();
      if (createOnly && logins(email).some(l => l.id === `web:${handle}`)) {
        throw new HttpError(409, `you already have a login named ${handle}; use Sign in again on that account or choose a different account label`);
      }
      const now = currentSignIn(signing);
      if (ceilingRev() !== beforeCeilingRev || internalHosts(now).join(',') !== openedInternal.join(',') || isHostDisallowed(new URL(now.url).hostname)) {
        throw new HttpError(409, 'This sign-in was superseded; sign in again.');
      }
    } catch (e) { await close(id).catch(() => {}); throw e; }
    trackSignIn(id, signing);
    tracked = true;
    return id;
  } finally {
    if (!tracked) release();
  }
}

export const isSignIn = (email: string, id: string) => signIns.get(id)?.email === email;

export async function endSignIns(email: string, site?: string) {
  for (const [key, entry] of signInGenerations) if (key.startsWith(`${email} `) && (!site || key === `${email} ${site}`)) entry.gen = ++nextSignInGen;
  for (const [id, s] of [...signIns]) if (s.email === email && (!site || s.site === site)) await endSignIn(email, id, false).catch(() => {});
  if (!site) {
    for (const [id, p] of [...probes]) if (p.email === email) await cancelProbeById(id, p).catch(() => {});
  }
  await cancelUnpermittedKeepAlives({ email, ...(site && { site }) });
}

export async function endSignInsForCatalogSite(catalogId: string) {
  catalogMemGenerations.set(catalogId, (catalogMemGenerations.get(catalogId) ?? 0) + 1);
  await Promise.allSettled([
    ...[...signIns].filter(([, s]) => s.catalogSite === catalogId).map(([id, s]) => endSignIn(s.email, id, false)),
    ...[...probes].filter(([, p]) => p.site === catalogId).map(([id, p]) => cancelProbeById(id, p)),
    cancelUnpermittedKeepAlives({ catalogId }),
  ]);
}

export async function endAllSignIns() {
  for (const entry of signInGenerations.values()) entry.gen = ++nextSignInGen;
  await Promise.allSettled([
    ...[...signIns].map(([id, s]) => endSignIn(s.email, id, false)),
    ...[...probes].map(([id, p]) => cancelProbeById(id, p)),
    cancelUnpermittedKeepAlives(),
  ]);
}

export async function endUnpermittedSignIns() {
  for (const [id, s] of [...signIns]) {
    const me = asPerson(s.email), w = getCatalogSite(s.catalogSite);
    if (!me || !w || w.status !== 'active' || (w.via && !can(me, 'vpn'))) await endSignIns(s.email, s.site);
  }
  for (const [id, p] of [...probes]) {
    const me = asPerson(p.email), w = getCatalogSite(p.site);
    if (!me || me.role !== 'admin' || !w || w.status !== 'active' || (w.via && !can(me, 'vpn'))) await cancelProbeById(id, p);
  }
  await cancelUnpermittedKeepAlives();
}

// ---- Admin-only probe sessions: open an interactive browser under the full ceiling to discover
// third-party hosts needed for a catalog website, discarding cookies/state completely on close.
type Probe = { email: string; site: string; since: number; expires: number; website: CatalogWebsite };
const probes = new Map<string, Probe>();
const probeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function dropProbe(id: string) {
  const t = probeTimers.get(id);
  if (t) { clearTimeout(t); probeTimers.delete(id); }
  probes.delete(id);
}

async function cancelProbeById(id: string, p: Probe) {
  if (probes.get(id) !== p) return;
  dropProbe(id);
  changes.emit('change', 'tree');
  await close(id).catch(() => {});
}

export const isProbe = (email: string, id: string) => probes.get(id)?.email === email;

export async function startProbe(by: Me, slug: string, givenHeader = '', recheck?: () => void): Promise<{ id: string; expires: string }> {
  if (by.role !== 'admin') throw new HttpError(403, 'admins probe website hosts');
  const w = catalogWebsite(slug);
  if (w.status !== 'active') throw new HttpError(409, `${slug} is archived; unarchive it before probing`);
  if (w.via && !can(by, 'vpn')) throw new HttpError(403, 'vpn capability required to probe a VPN-routed website');
  const startHost = new URL(w.url).hostname;
  if (isHostDisallowed(startHost)) throw new HttpError(403, `${startHost} is disallowed by deployment policy`);
  const token = givenHeader.trim();
  if (token && /[^\x20-\x7e]/.test(token)) throw new HttpError(400, `${w.header ?? 'header'}: letters, digits and punctuation`);
  // S1-06 / S2-05: Capture site epoch BEFORE first await and ensure URL, header, and route come from that same revision.
  const startEpoch = websiteEpoch(slug, w);
  await checkHost(startHost, !!w.via);
  const via = await vpnVia(by.email, w, by);
  recheck?.();
  for (const [oldId, p] of [...probes]) if (p.email === by.email && p.site === slug) await cancelProbeById(oldId, p);
  recheck?.();
  const preMe = asPerson(by.email), current = getCatalogSite(slug);
  if (
    !preMe ||
    preMe.role !== 'admin' ||
    !current ||
    current.status !== 'active' ||
    (current.via && !can(preMe, 'vpn')) ||
    websiteEpoch(slug, current) !== startEpoch ||
    current.header !== w.header ||
    isHostDisallowed(new URL(current.url).hostname)
  ) {
    throw new HttpError(409, 'This probe was superseded; try again.');
  }
  const ttl_s = Number(process.env.RF_SIGNIN_S ?? 600), since = Date.now(), expiresMs = since + ttl_s * 1000;
  const openedInternal = internalHosts(current);
  const exactInternal = openedInternal.filter(h => !h.startsWith('*.') && !throughVpn(current, h));
  const beforeCeilingRev = ceilingRev();
  const hardEx = except(), disallow = [...disallowedView()];
  const id = (await browserJson('POST', '/v4/sessions', {
    site: {
      siteName: slug,
      hosts: openedInternal,
      open: true,
      except: hardEx,
      hardExcept: hardEx,
      ...(disallow.length && { disallow }),
      httpsOnlyExternal: true,
      start_url: current.url,
      via,
      ...(token && current.header && { headers: { [current.header]: token } }),
    },
    internalHosts: exactInternal,
    ttl_s,
  })).id as string;
  try {
    recheck?.();
    const latestMe = asPerson(by.email), now = getCatalogSite(slug);
    if (
      !latestMe ||
      latestMe.role !== 'admin' ||
      !now ||
      now.status !== 'active' ||
      (now.via && !can(latestMe, 'vpn')) ||
      websiteEpoch(slug, now) !== startEpoch ||
      now.header !== w.header ||
      ceilingRev() !== beforeCeilingRev ||
      internalHosts(now).join(',') !== openedInternal.join(',') ||
      isHostDisallowed(new URL(now.url).hostname)
    ) throw new HttpError(409, 'This probe was superseded; try again.');
  } catch (e) {
    await close(id).catch(() => {});
    throw e;
  }
  const probe: Probe = { email: by.email, site: slug, since, expires: expiresMs, website: current };
  probes.set(id, probe);
  const timer = setTimeout(() => { void cancelProbeById(id, probe); }, Math.min(MAX_TIMEOUT_MS, ttl_s * 1000 + signInGraceMs()));
  timer.unref();
  probeTimers.set(id, timer);
  changes.emit('change', 'tree');
  return { id, expires: new Date(expiresMs).toISOString() };
}

export async function finishProbe(by: Me, id: string, analyze = true) {
  if (by.role !== 'admin') throw new HttpError(403, 'admins probe website hosts');
  const p = probes.get(id);
  if (!p || p.email !== by.email) throw new HttpError(404, 'no such probe');
  dropProbe(id);
  changes.emit('change', 'tree');
  // Always close and discard browser state (zero cookies/localStorage persisted).
  const { log } = await close(id).catch(e => {
    if (sessionGone(e)) return { state: null, log: [] as Entry[] };
    throw e;
  });
  if (!analyze) return { site: p.site, cancelled: true };
  const current = getCatalogSite(p.site) ?? p.website;
  const startHost = new URL(current.url).hostname.toLowerCase();
  const hardEx = except();
  const allowed = allowedHosts(current);
  const let_ = letIn();
  const byHost = new Map<string, { count: number; statuses: Set<number>; dests: Set<string>; blocked: boolean }>();
  for (const e of log) {
    const rawHost = URL.parse(String(e.url ?? ''))?.hostname;
    const h = rawHost ? normalizeHostname(rawHost) : null;
    if (!h || h === startHost) continue;
    if (hardEx.some(x => covers(x, h) || covers(h, x))) continue;
    let rec = byHost.get(h);
    if (!rec) byHost.set(h, rec = { count: 0, statuses: new Set(), dests: new Set(), blocked: false });
    rec.count++;
    if (typeof e.status === 'number') rec.statuses.add(e.status);
    if (typeof e.dest === 'string' && e.dest) rec.dests.add(e.dest);
    if (e.blocked) rec.blocked = true;
  }
  const hosts = await Promise.all([...byHost.entries()].sort(([a], [b]) => a.localeCompare(b)).map(async ([host, info]) => {
    const alreadyAllowed = allowed.some(pat => covers(pat, host));
    const disallowed = isHostDisallowed(host);
    const inInternalAllowlist = Boolean(let_[host]);
    const internal = inInternalAllowlist || (!throughVpn(current, host) && await resolvesInternal(host).catch(() => false));
    return {
      host,
      count: info.count,
      statuses: [...info.statuses].sort((a, b) => a - b),
      dests: [...info.dests].sort(),
      blocked: info.blocked,
      alreadyAllowed,
      disallowed,
      internal,
      inInternalAllowlist,
    };
  }));
  // S3-16: Exclude positively blocked hosts (threat blocklist / ceiling blocked) from allow recommendations
  // while retaining them in `hosts` diagnostics.
  const candidateNew = hosts.filter(h => !h.alreadyAllowed && !h.disallowed && !h.internal && !h.blocked).map(h => h.host);
  const { matchedPacks, remainingHosts, packHits } = matchHostPacks(candidateNew);
  const existingPacks = [...(current.packs ?? [])];
  const suggestedPacks = matchedPacks.filter(pk => !existingPacks.includes(pk));
  const mergedPacks = [...existingPacks, ...suggestedPacks];
  act(by.email, { op: 'site-probe', site: p.site, observed: hosts.length });
  return {
    site: p.site,
    startHost,
    hosts,
    existingPacks,
    suggestedPacks,
    mergedPacks,
    packHits,
    newHosts: remainingHosts,
  };
}

function assertNotLogoutUrl(raw: string, field: 'url' | 'keepalive' = 'url') {
  if (isLogoutUrl(raw)) {
    throw new HttpError(400, `${field}: this looks like a sign-out link, which would immediately sign runs out; use the portal address instead`);
  }
}

function assertSafeWebsiteUrl(raw: string, field: 'url' | 'keepalive' = 'url', resolved?: URL, changed = true) {
  const u = resolved ?? URL.parse(raw);
  if (!u) return;
  if (u.username || u.password) {
    throw new HttpError(400, `${field}: remove embedded username or password from the URL`);
  }
  const rawNoFrag = raw.split('#')[0];
  const rawNoQuery = rawNoFrag.split('?')[0];
  const schemeEnd = rawNoQuery.indexOf('://');
  const rawPath = schemeEnd >= 0
    ? (() => {
        const slash = rawNoQuery.indexOf('/', schemeEnd + 3);
        return slash >= 0 ? rawNoQuery.slice(slash) : '';
      })()
    : rawNoQuery;
  if (rawPath) {
    for (const rawSeg of rawPath.split('/')) {
      if (!rawSeg) continue;
      let dec = rawSeg;
      try { dec = decodeURIComponent(rawSeg); } catch {}
      const baseRaw = rawSeg.split(/;|%3b/i)[0] ?? '';
      const baseDec = dec.split(';')[0] ?? '';
      if (baseRaw === '.' || baseRaw === '..' || baseDec === '.' || baseDec === '..') {
        throw new HttpError(400, `${field}: use a normalized URL path without . or .. segments`);
      }
    }
  }
  for (const seg of u.pathname.split('/')) {
    if (!seg) continue;
    let decSeg = seg;
    try { decSeg = decodeURIComponent(seg); } catch {}
    if (decSeg.includes(';')) {
      const parts = decSeg.split(';').slice(1);
      for (const part of parts) {
        const eq = part.indexOf('=');
        if (eq < 0) {
          if (isSensitiveValue(part)) throw new HttpError(400, `${field}: remove credential or session matrix parameters from the URL`);
          continue;
        }
        const k = part.slice(0, eq), v = part.slice(eq + 1);
        if (isSensitiveKey(k) || isSensitiveContainerKey(k) || isSensitiveValue(k) || isSensitiveValue(v)) {
          throw new HttpError(400, `${field}: remove credential or session matrix parameters from the URL`);
        }
      }
    }
    if (isSensitiveValue(decSeg)) {
      throw new HttpError(400, `${field}: remove embedded credential tokens from the URL path`);
    }
  }
  for (const [k, v] of u.searchParams) {
    if (isSensitiveKey(k) || isSensitiveContainerKey(k) || isSensitiveValue(k) || isSensitiveValue(v)) {
      throw new HttpError(400, `${field}: remove credential or token query parameters from the URL`);
    }
  }
  if (changed && hasCredentialEvidence(u.href, true)) {
    throw new HttpError(400, `${field}: use a stable sign-in or portal address, not a link carrying sign-in data`);
  }
  if (rawNoFrag && redactAuditTarget(rawNoFrag) !== rawNoFrag) {
    throw new HttpError(400, `${field}: remove credential or token parameters from the URL`);
  }
  if (u.hash && u.hash.length > 1) {
    const rawFrag = u.hash.slice(1);
    let decFrag = rawFrag;
    try { decFrag = decodeURIComponent(rawFrag); } catch {}
    if (isSensitiveValue(rawFrag) || isSensitiveValue(decFrag)) {
      throw new HttpError(400, `${field}: remove credential tokens from the URL fragment`);
    }
    const qIdx = rawFrag.indexOf('?');
    const hashPath = qIdx >= 0 ? rawFrag.slice(0, qIdx) : rawFrag;
    const hashQuery = qIdx >= 0 ? rawFrag.slice(qIdx + 1) : '';
    if (hashPath && sanitizePath(hashPath) !== hashPath) {
      throw new HttpError(400, `${field}: remove credential or session tokens from the URL fragment`);
    }
    const paramCandidate = qIdx >= 0 ? hashQuery : (rawFrag.includes('=') ? rawFrag : '');
    if (paramCandidate) {
      if (redactAuditTarget(`?${paramCandidate}`) !== `?${paramCandidate}`) {
        throw new HttpError(400, `${field}: remove credential or token parameters from the URL fragment`);
      }
      for (const [k, v] of new URLSearchParams(paramCandidate)) {
        if (isSensitiveKey(k) || isSensitiveContainerKey(k) || isSensitiveValue(k) || isSensitiveValue(v)) {
          throw new HttpError(400, `${field}: remove credential or token parameters from the URL fragment`);
        }
      }
    }
  }
}

function hasUsableBrowserState(state: unknown, nowSec = Date.now() / 1000): boolean {
  if (!state || typeof state !== 'object') return false;
  const s = state as { cookies?: Array<{ expires?: unknown }>; origins?: Array<{ localStorage?: unknown[] }> };
  if (Array.isArray(s.cookies) && s.cookies.some(c => {
    if (!c || typeof c !== 'object') return false;
    const exp = c.expires;
    // Playwright uses -1/0/undefined for session cookies; positive Unix timestamps <= nowSec are already expired.
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0 && exp <= nowSec) return false;
    return true;
  })) return true;
  if (Array.isArray(s.origins) && s.origins.some(o => o && (!Array.isArray(o.localStorage) || o.localStorage.length > 0))) return true;
  return false;
}

function validatePackList(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'packs: an array of host pack names');
  const available = hostPacksView();
  const out: string[] = [];
  for (const p of raw) {
    const name = String(p ?? '').trim();
    if (!name) continue;
    if (!Object.hasOwn(available, name)) throw new HttpError(400, `packs: unknown host pack ${name}`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

async function validateHostList(raw: unknown, field: string, via: string | undefined, url: string, opts?: WebsiteOriginCheckOpts): Promise<string[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, `${field}: an array of host patterns`);
  const out: string[] = [];
  for (const item of raw) {
    const h = String(item ?? '').trim().toLowerCase();
    if (!h) continue;
    const parsedH = parseHostPattern(h, { allowNegated: false, allowIp: true, requireDot: true });
    if (parsedH && isSelfRollForwardHost(parsedH.canonical, opts))
      throw new HttpError(400, `${parsedH.canonical} is RollForward's own host and cannot be added as a website host`);
    const routed = Boolean(via && vpnHosts(url).some(p => covers(p, h)));
    const canon = await checkHost(h, routed);
    if (isSelfRollForwardHost(canon, opts))
      throw new HttpError(400, `${canon} is RollForward's own host and cannot be added as a website host`);
    if (!out.includes(canon)) out.push(canon);
  }
  return out;
}

export type WebsiteOriginCheckOpts = { publicUrl?: string; requestHost?: string | string[]; forwardedHost?: string | string[] };

export async function addCatalogSite(by: Me, name: string, input: Record<string, unknown>, recheck?: () => void, opts?: WebsiteOriginCheckOpts): Promise<{ site: string }> {
  if (by.role !== 'admin') throw new HttpError(403, 'admins manage deployment websites');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === PRINT || name.length > 120)
    throw new HttpError(400, `a website's name is lowercase letters, digits and dashes (at most 120 characters), and not ${PRINT}, the runs' own print browser`);
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!/^https:\/\/[^/]/.test(url) || !URL.canParse(url)) throw new HttpError(400, 'url: an https address, where its sign-in starts');
  if (new URL(url).hostname.endsWith('.')) throw new HttpError(400, 'url: remove trailing dot from hostname');
  assertSafeWebsiteUrl(url, 'url');
  assertNotLogoutUrl(url, 'url');
  const header = typeof input.header === 'string' ? input.header.trim() : '';
  if (header && !/^[a-z0-9-]+$/i.test(header)) throw new HttpError(400, 'header: the name of a header its sign-in needs, such as x-bot-token');
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 300) : '';
  const via = typeof input.via === 'string' ? input.via.trim() : '';
  if (via) {
    if (!can(by, 'vpn')) throw new HttpError(403, 'via: requires the explicit vpn capability');
    if (!vpnDefinitions()[via]) throw new HttpError(404, `no VPN ${via}`);
  }
  if (![undefined, true, false, 'true', 'false'].includes(input.writeback as never)) throw new HttpError(400, 'writeback: true or false');
  const writeback = input.writeback !== false && input.writeback !== 'false';
  const keepalive = typeof input.keepalive === 'string' ? input.keepalive.trim() : '';
  const keepalivePage = keepalive ? URL.parse(keepalive, url) : null;
  if (keepalive) {
    if (!keepalivePage || !(keepalivePage.origin === new URL(url).origin || (keepalivePage.protocol === 'https:' && !keepalivePage.port)))
      throw new HttpError(400, KEEPALIVE_PAGE);
    const ownPage = keepalivePage.origin === new URL(url).origin;
    assertSafeWebsiteUrl(keepalive, 'keepalive', keepalivePage, ownPage);
    assertSafeWebsiteUrl(keepalivePage.href, 'keepalive', undefined, ownPage);
    assertNotLogoutUrl(keepalivePage.href, 'keepalive');
  }
  const rawEvery = input.every === '' || input.every === undefined ? undefined : String(input.every);
  const everyMatch = rawEvery !== undefined ? /^(\d+)([mh])$/.exec(rawEvery) : null;
  if (rawEvery !== undefined && !(everyMatch && Number(everyMatch[1]) > 0)) throw new HttpError(400, 'every: minutes or hours, such as 10m or 1h');
  const packs = validatePackList(input.packs);
  const startHost = new URL(url).hostname.toLowerCase();
  if (isSelfRollForwardHost(startHost, opts))
    throw new HttpError(400, `${startHost} is RollForward's own host and cannot be added as a website`);
  await checkHost(startHost, true);
  const hosts = await validateHostList(input.hosts, 'hosts', via || undefined, url, opts);
  const readOnlyHosts = await validateHostList(input.readOnlyHosts, 'readOnlyHosts', via || undefined, url, opts);
  if (keepalivePage && !keepalivePageOk(keepalivePage, { url, packs, hosts, readOnlyHosts }, opts)) throw new HttpError(400, KEEPALIVE_PAGE);
  recheck?.();
  // S2-12: Revalidate referenced packs immediately before synchronous write so a deleted pack cannot be committed.
  validatePackList(packs);
  const all = readCatalogSites();
  if (all[name]) throw new HttpError(409, `website ${name} already exists${all[name].status === 'archived' ? ' (archived — unarchive it or pick another name)' : ''}`);
  const now = new Date().toISOString();
  all[name] = {
    url,
    ...(description && { description }),
    ...(packs.length && { packs }),
    hosts,
    ...(readOnlyHosts.length && { readOnlyHosts }),
    writeback,
    ...(header && { header }),
    ...(via && { via }),
    ...(keepalive && { keepalive }),
    ...(everyMatch && { every: Number(everyMatch[1]) * (everyMatch[2] === 'h' ? 60 : 1) }),
    status: 'active',
    generation: 0,
    added: now,
    updated_by: by.email,
    updated_at: now,
  };
  saveCatalogSites(all);
  act(by.email, { op: 'site-add', site: name, url, ...(header && { headerName: header }), ...(packs.length && { packs }), ...(hosts.length && { hosts }) });
  return { site: name };
}

function sameSiteEffectiveFields(a: CatalogWebsite, b: CatalogWebsite): boolean {
  return a.url === b.url
    && (a.description ?? '') === (b.description ?? '')
    && JSON.stringify(a.packs ?? []) === JSON.stringify(b.packs ?? [])
    && JSON.stringify(a.hosts) === JSON.stringify(b.hosts)
    && JSON.stringify(a.readOnlyHosts ?? []) === JSON.stringify(b.readOnlyHosts ?? [])
    && a.writeback === b.writeback
    && (a.header ?? '') === (b.header ?? '')
    && (a.via ?? '') === (b.via ?? '')
    && (a.keepalive ?? '') === (b.keepalive ?? '')
    && a.every === b.every
    && a.status === b.status;
}

export async function setCatalogSite(by: Me, name: string, change: Record<string, unknown>, recheck?: () => void, onMutated?: () => void, opts?: WebsiteOriginCheckOpts) {
  if (by.role !== 'admin') throw new HttpError(403, 'admins manage deployment websites');
  const keys = ['url', 'description', 'packs', 'hosts', 'readOnlyHosts', 'header', 'keepalive', 'every', 'writeback', 'internal', 'via', 'status'];
  const other = Object.keys(change).filter(k => !keys.includes(k));
  if (other.length) throw new HttpError(400, `${other.join(', ')}: a website's settings are ${keys.join(', ')}`);
  if (change.via && !can(by, 'vpn')) throw new HttpError(403, 'via: requires the explicit vpn capability');
  if (change.via !== undefined && typeof change.via !== 'string') throw new HttpError(400, 'via: a VPN name, or empty to clear');
  if (change.via && !vpnDefinitions()[String(change.via)]) throw new HttpError(404, `no VPN ${change.via}`);
  if (change.status !== undefined && change.status !== 'active' && change.status !== 'archived') throw new HttpError(400, 'status: active or archived');
  let w = catalogWebsite(name);
  const startEpoch = websiteEpoch(name, w);
  const initialHostsJson = JSON.stringify(w.hosts);
  const initialRoHostsJson = JSON.stringify(w.readOnlyHosts ?? []);
  let targetUrl = w.url;
  if (change.url !== undefined) {
    const nextUrl = typeof change.url === 'string' ? change.url.trim() : '';
    if (!/^https:\/\/[^/]/.test(nextUrl) || !URL.canParse(nextUrl)) throw new HttpError(400, 'url: an https address, where its sign-in starts');
    if (new URL(nextUrl).hostname.endsWith('.')) throw new HttpError(400, 'url: remove trailing dot from hostname');
    assertSafeWebsiteUrl(nextUrl, 'url');
    assertNotLogoutUrl(nextUrl, 'url');
    if (new URL(nextUrl).origin !== new URL(w.url).origin) throw new HttpError(400, 'url: origin (hostname and port) cannot change; add a new website for a different host or port');
    const nextHost = new URL(nextUrl).hostname.toLowerCase();
    if (isSelfRollForwardHost(nextHost, opts))
      throw new HttpError(400, `${nextHost} is RollForward's own host and cannot be added as a website`);
    await checkHost(nextHost, true);
    recheck?.();
    w = catalogWebsite(name);
    if (websiteEpoch(name, w) !== startEpoch) throw new HttpError(409, `${name} changed while updating URL; retry`);
    targetUrl = nextUrl;
  }
  const initialVia = change.via !== undefined ? String(change.via).trim() : (w.via ?? '');
  const editedPacks = change.packs !== undefined ? validatePackList(change.packs) : undefined;
  const editedHosts = change.hosts !== undefined ? await validateHostList(change.hosts, 'hosts', initialVia || undefined, targetUrl, opts) : undefined;
  const editedRoHosts = change.readOnlyHosts !== undefined ? await validateHostList(change.readOnlyHosts, 'readOnlyHosts', initialVia || undefined, targetUrl, opts) : undefined;
  if (change.hosts !== undefined || change.readOnlyHosts !== undefined) {
    recheck?.();
    w = catalogWebsite(name);
    if (websiteEpoch(name, w) !== startEpoch) throw new HttpError(409, `${name} changed while updating hosts; retry`);
    // S2-12: Reject conflicting concurrent edits to the same host list, while preserving concurrent edits to untouched fields.
    if (change.hosts !== undefined && JSON.stringify(w.hosts) !== initialHostsJson) throw new HttpError(409, `${name} hosts changed while updating; retry`);
    if (change.readOnlyHosts !== undefined && JSON.stringify(w.readOnlyHosts ?? []) !== initialRoHostsJson) throw new HttpError(409, `${name} readOnlyHosts changed while updating; retry`);
  }
  // S2-12: Revalidate referenced packs after final await and rebuild untouched fields from current site.
  const nextPacks = editedPacks !== undefined ? validatePackList(editedPacks) : [...(w.packs ?? [])];
  const nextHosts = editedHosts !== undefined ? editedHosts : [...w.hosts];
  const nextRoHosts = editedRoHosts !== undefined ? editedRoHosts : [...(w.readOnlyHosts ?? [])];
  const nextVia = change.via !== undefined ? String(change.via).trim() : (w.via ?? '');
  const x = { ...w, every: w.every && `${w.every}m`, ...change };
  const rawEvery = x.every === '' ? undefined : x.every;
  const every = rawEvery !== undefined ? /^(\d+)([mh])$/.exec(String(rawEvery)) : null;
  if (![undefined, true, false, 'true', 'false'].includes(x.writeback as never)) throw new HttpError(400, 'writeback: true or false');
  if (x.header !== undefined && x.header !== '' && !/^[a-z0-9-]+$/i.test(String(x.header))) throw new HttpError(400, 'header: the name of a header its sign-in needs, such as x-bot-token');
  // A keepalive page set before the website's hosts changed stays, as keepAlive() skips one it no longer reaches; one set anew must
  // be reached. One on another host is its sign-on provider's sign-in address, which carries sign-in data by its nature: it's still
  // checked for credentials, tokens and a sign-out.
  const keepaliveChanged = change.keepalive !== undefined;
  const nextKeepalive = keepaliveChanged ? String(change.keepalive).trim() : (w.keepalive ?? '');
  if (nextKeepalive) {
    const parsedKeepalive = URL.parse(nextKeepalive, targetUrl);
    if (!parsedKeepalive || (keepaliveChanged && !keepalivePageOk(parsedKeepalive, { url: targetUrl, packs: nextPacks, hosts: nextHosts, readOnlyHosts: nextRoHosts }, opts)))
      throw new HttpError(400, KEEPALIVE_PAGE);
    const linkCheck = keepaliveChanged && parsedKeepalive.origin === new URL(targetUrl).origin;
    assertSafeWebsiteUrl(nextKeepalive, 'keepalive', parsedKeepalive, linkCheck);
    assertSafeWebsiteUrl(parsedKeepalive.href, 'keepalive', parsedKeepalive, linkCheck);
    assertNotLogoutUrl(parsedKeepalive.href, 'keepalive');
  }
  if (rawEvery !== undefined && !(every && Number(every[1]) > 0)) throw new HttpError(400, 'every: minutes or hours, such as 10m or 1h');
  const nextStatus: 'active' | 'archived' = (change.status as 'active' | 'archived' | undefined) ?? w.status;
  const nextDesc = change.description !== undefined ? String(change.description ?? '').trim().slice(0, 300) : (w.description ?? '');
  const nextHeader = x.header !== undefined ? String(x.header).trim() : '';
  const nextWriteback = x.writeback !== false && x.writeback !== 'false';
  const viaChanged = change.via !== undefined && nextVia !== (w.via ?? '');
  const statusChanged = nextStatus !== w.status;
  const headerChanged = nextHeader !== (w.header ?? '');
  const writebackDisabled = w.writeback && !nextWriteback;
  const prevEffective = new Set(effectiveSiteHosts(w));
  const candidateNext: CatalogWebsite = {
    url: targetUrl,
    ...(nextDesc && { description: nextDesc }),
    ...(nextPacks.length && { packs: nextPacks }),
    hosts: nextHosts,
    ...(nextRoHosts.length && { readOnlyHosts: nextRoHosts }),
    writeback: nextWriteback,
    ...(nextHeader && { header: nextHeader }),
    ...(nextVia && { via: nextVia }),
    ...(nextKeepalive && { keepalive: nextKeepalive }),
    ...(every && { every: Number(every[1]) * (every[2] === 'h' ? 60 : 1) }),
    status: nextStatus,
    generation: w.generation ?? 0,
    added: w.added,
    updated_by: w.updated_by,
    updated_at: w.updated_at,
  };
  // S2-13: Compare effective fields BEFORE stamping updated_at / writing .rf/websites.json (no-op suppression).
  if (!sameSiteEffectiveFields(w, candidateNext)) {
    const nextEffective = new Set(effectiveSiteHosts(candidateNext));
    const hostsShrank = [...prevEffective].some(h => !nextEffective.has(h));
    // S2-10: Include writeback disable transitions in site-generation invalidation.
    const needsBump = viaChanged || statusChanged || headerChanged || hostsShrank || writebackDisabled;
    if (needsBump) candidateNext.generation = (w.generation ?? 0) + 1;
    candidateNext.updated_by = by.email;
    candidateNext.updated_at = new Date().toISOString();
    const all = readCatalogSites();
    if (headerChanged) {
      // S2-08: Delete .header.sealed ONLY for login entries whose resolved loginSiteId(l) equals the edited site slug.
      const peopleRoot = join(rfDir(), 'people');
      if (existsSync(peopleRoot)) {
        for (const d of readdirSync(peopleRoot, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const pdir = join(peopleRoot, d.name);
          try {
            const lf = join(pdir, 'logins.json');
            if (!existsSync(lf)) continue;
            const list = JSON.parse(readFileSync(lf, 'utf8'));
            if (Array.isArray(list)) {
              for (const l of list) {
                if (l && l.kind === 'website' && typeof l.id === 'string' && l.id.startsWith('web:') && loginSiteId(l) === name) {
                  rmSync(join(pdir, `${l.id}.header.sealed`), { force: true });
                }
              }
            }
          } catch {}
        }
      }
    }
    all[name] = candidateNext;
    saveCatalogSites(all);
    act(by.email, {
      op: statusChanged ? (nextStatus === 'archived' ? 'site-archive' : 'site-unarchive') : 'site-set',
      site: name,
      ...(change.url !== undefined && { url: targetUrl }),
      ...(change.header !== undefined && { headerName: nextHeader }),
      ...(change.status !== undefined && { status: nextStatus }),
      ...(change.via !== undefined && { via: nextVia }),
    });
    if (needsBump) {
      onMutated?.();
      await endSignInsForCatalogSite(name);
    }
  }
  if (change.internal === undefined) return;
  const next = catalogWebsite(name), let_ = change.internal === true || change.internal === 'true', beforeEpoch = websiteEpoch(name, next);
  const candidates = [...new Set(effectiveSiteHosts(next))].filter(h => !throughVpn(next, h) && !h.startsWith('*.'));
  const internalFound = let_ ? (await Promise.all(candidates.map(async h => await resolvesInternal(h) && h))).filter(Boolean) as string[] : candidates.filter(h => letIn()[h]);
  recheck?.();
  const latest = catalogWebsite(name);
  if (websiteEpoch(name, latest) !== beforeEpoch)
    throw new HttpError(409, `${name} changed while updating internal access; retry`);
  const effective = let_ ? internalFound.filter(h => !throughVpn(latest, h) && effectiveSiteHosts(latest).includes(h)) : internalFound;
  setLetIn(effective, by.email, let_);
  if (!let_ && effective.length) onMutated?.();
  if (!let_) {
    try { await revokeInternalHosts(effective); } finally { act(by.email, { op: 'internal', site: name, hosts: effective, let: let_ }); }
  } else {
    act(by.email, { op: 'internal', site: name, hosts: effective, let: let_ });
  }
}

export async function revokeInternalHosts(hosts: string[]) {
  if (!hosts.length) return;
  const targets = [...signIns].filter(([, s]) => {
    const cur = getCatalogSite(s.catalogSite);
    return [s.website, ...(cur ? [cur] : [])].some(w => hosts.some(h => !throughVpn(w, h) && effectiveSiteHosts(w).includes(h)));
  });
  const probeTargets = [...probes].filter(([, p]) => {
    const cur = getCatalogSite(p.site);
    return [p.website, ...(cur ? [cur] : [])].some(w => hosts.some(h => !throughVpn(w, h) && effectiveSiteHosts(w).includes(h)));
  });
  const all = readCatalogSites();
  let changed = false;
  for (const [slug, w] of Object.entries(all)) {
    const hitHosts = hosts.filter(h => !throughVpn(w, h) && w.hosts.includes(h));
    const hitRo = hosts.filter(h => !throughVpn(w, h) && (w.readOnlyHosts ?? []).includes(h));
    if (!hitHosts.length && !hitRo.length) continue;
    const nextRo = (w.readOnlyHosts ?? []).filter(h => !hitRo.includes(h));
    all[slug] = {
      ...w,
      hosts: w.hosts.filter(h => !hitHosts.includes(h)),
      ...(nextRo.length ? { readOnlyHosts: nextRo } : {}),
      generation: (w.generation ?? 0) + 1,
    };
    if (!nextRo.length) delete all[slug].readOnlyHosts;
    catalogMemGenerations.set(slug, (catalogMemGenerations.get(slug) ?? 0) + 1);
    changed = true;
  }
  if (changed) saveCatalogSites(all);
  let firstError: unknown;
  const closed = await Promise.allSettled([
    ...targets.map(([id, s]) => endSignIn(s.email, id, false)),
    ...probeTargets.map(([id, p]) => cancelProbeById(id, p)),
  ]);
  for (const result of closed) {
    if (result.status === 'rejected' && !(result.reason instanceof HttpError && result.reason.status === 404)) firstError ??= result.reason;
  }
  if (firstError) throw firstError;
}

export async function addCatalogHost(by: Me, slug: string, host: string, recheck?: () => void, opts?: { readOnly?: boolean; confirmInternal?: boolean } & WebsiteOriginCheckOpts) {
  if (by.role !== 'admin') throw new HttpError(403, 'admins allow website hosts');
  const before = catalogWebsite(slug), rawHost = host.trim().toLowerCase(), beforeEpoch = websiteEpoch(slug, before);
  const parsedHost = parseHostPattern(rawHost, { allowNegated: false, allowIp: true, requireDot: true });
  const h = parsedHost?.canonical ?? rawHost;
  if (parsedHost && isSelfRollForwardHost(h, opts))
    throw new HttpError(400, `${h} is RollForward's own host and cannot be added as a website host`);
  const routed = throughVpn(before, h), inside = Boolean(parsedHost && !parsedHost.wildcard && !routed && await resolvesInternal(parsedHost.base));
  if (inside && !letIn()[h] && opts?.confirmInternal !== true) {
    throw new HttpError(409, `${h} resolves to an internal address; confirm global internal access (--allow-internal or UI confirmation) to allow it for all users`);
  }
  let canon: string;
  try {
    canon = await checkHost(rawHost, routed || inside);
  } catch (e) {
    if (!routed && opts?.confirmInternal !== true && e instanceof HttpError && e.status === 400 && /internal address/i.test(e.message)) {
      throw new HttpError(409, `${h} resolves to an internal address; confirm global internal access (--allow-internal or UI confirmation) to allow it for all users`);
    }
    throw e;
  }
  if (isSelfRollForwardHost(canon, opts))
    throw new HttpError(400, `${canon} is RollForward's own host and cannot be added as a website host`);
  recheck?.();
  const w = catalogWebsite(slug);
  if (websiteEpoch(slug, w) !== beforeEpoch)
    throw new HttpError(409, `${slug} was changed while updating ${canon}; retry`);
  if (inside && !letIn()[canon] && opts?.confirmInternal !== true) {
    throw new HttpError(409, `${canon} resolves to an internal address; confirm global internal access (--allow-internal or UI confirmation) to allow it for all users`);
  }
  const all = readCatalogSites();
  const cur = all[slug];
  const alreadyPresent = opts?.readOnly
    ? (cur.readOnlyHosts ?? []).includes(canon)
    : cur.hosts.includes(canon);
  if (!alreadyPresent) {
    if (opts?.readOnly) {
      cur.readOnlyHosts = [...(cur.readOnlyHosts ?? []), canon];
    } else {
      cur.hosts = [...cur.hosts, canon];
    }
    cur.updated_by = by.email;
    cur.updated_at = new Date().toISOString();
    saveCatalogSites(all);
    act(by.email, { op: 'site-host-add', site: slug, host: canon, ...(opts?.readOnly && { readOnly: true }) });
  }
  if (inside && !letIn()[canon]) {
    setLetIn([canon], by.email, true);
    act(by.email, { op: 'internal', site: slug, hosts: [canon], let: true });
  }
}

export async function removeCatalogHost(by: Me, slug: string, host: string, onMutated?: () => void) {
  if (by.role !== 'admin') throw new HttpError(403, 'admins manage website hosts');
  const w = catalogWebsite(slug);
  const parsed = parseHostPattern(host.trim().toLowerCase(), { allowNegated: false, allowIp: true, requireDot: true });
  const h = parsed?.canonical ?? host.trim().toLowerCase();
  const inHosts = w.hosts.includes(h), inRo = (w.readOnlyHosts ?? []).includes(h);
  if (!inHosts && !inRo) {
    const allListed = [...w.hosts, ...(w.readOnlyHosts ?? [])];
    throw new HttpError(404, `${slug} doesn't list ${h}: explicit hosts are ${allListed.join(', ') || 'none'}`);
  }
  const all = readCatalogSites();
  const cur = all[slug];
  cur.hosts = cur.hosts.filter(x => x !== h);
  if (cur.readOnlyHosts) {
    cur.readOnlyHosts = cur.readOnlyHosts.filter(x => x !== h);
    if (!cur.readOnlyHosts.length) delete cur.readOnlyHosts;
  }
  cur.generation = (cur.generation ?? 0) + 1;
  cur.updated_by = by.email;
  cur.updated_at = new Date().toISOString();
  saveCatalogSites(all);
  act(by.email, { op: 'site-host-remove', site: slug, host: h });
  onMutated?.();
  await endSignInsForCatalogSite(slug);
}

export async function setHostPack(by: Me, name: string, input: { description?: string; hosts: unknown }, onMutated?: () => void, recheck?: () => void, opts?: WebsiteOriginCheckOpts): Promise<HostPack> {
  if (by.role !== 'admin') throw new HttpError(403, 'admins manage host packs');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new HttpError(400, 'pack name: lowercase letters, digits and dashes');
  if (!Array.isArray(input.hosts) || !input.hosts.length) throw new HttpError(400, 'hosts: a non-empty array of public host patterns');
  const nextHosts: string[] = [];
  for (const raw of input.hosts) {
    if (typeof raw !== 'string') throw new HttpError(400, 'hosts: each entry must be a string');
    const h = raw.trim().toLowerCase();
    const parsed = parseHostPattern(h, { allowNegated: false, allowIp: false, asciiOnly: true, requireDot: true });
    if (!parsed) throw new HttpError(400, `${raw}: a public host pattern such as login.microsoftonline.com or *.example.com`);
    if (isSelfRollForwardHost(parsed.canonical, opts))
      throw new HttpError(400, `${parsed.canonical} is RollForward's own host and cannot be added to a host pack`);
    const canon = await checkHost(parsed.canonical, false);
    if (isSelfRollForwardHost(canon, opts))
      throw new HttpError(400, `${canon} is RollForward's own host and cannot be added to a host pack`);
    if (!nextHosts.includes(canon)) nextHosts.push(canon);
  }
  recheck?.();
  const all = readHostPacks();
  const prev = all[name];
  const prevHosts = new Set(prev?.hosts ?? []);
  const shrank = [...prevHosts].some(h => !nextHosts.includes(h));
  const desc = typeof input.description === 'string' ? input.description.trim().slice(0, 200) : prev?.description;
  if (prev && prev.hosts.length === nextHosts.length && prev.hosts.every((v, i) => v === nextHosts[i]) && (prev.description ?? '') === (desc ?? '')) {
    return prev;
  }
  const prevEffectiveBySite = new Map<string, Set<string>>();
  if (shrank) {
    for (const [slug, w] of Object.entries(catalogSitesView())) {
      if (!(w.packs ?? []).includes(name)) continue;
      prevEffectiveBySite.set(slug, new Set(effectiveSiteHosts(w, all)));
    }
  }
  const pack: HostPack = {
    ...(desc ? { description: desc } : {}),
    hosts: nextHosts,
    updated_by: by.email,
    updated_at: new Date().toISOString(),
  };
  all[name] = pack;
  saveHostPacks(all);
  act(by.email, { op: 'host-pack-set', pack: name, hosts: nextHosts });
  if (shrank) {
    const affectedSites: string[] = [];
    for (const [slug, prevSet] of prevEffectiveBySite) {
      const w = getCatalogSite(slug);
      if (!w) continue;
      const nextSet = new Set(effectiveSiteHosts(w, all));
      if ([...prevSet].some(h => !nextSet.has(h))) affectedSites.push(slug);
    }
    if (affectedSites.length > 0) {
      const sites = readCatalogSites();
      let bumped = false;
      for (const slug of affectedSites) {
        if (!sites[slug]) continue;
        sites[slug].generation = (sites[slug].generation ?? 0) + 1;
        bumped = true;
      }
      if (bumped) saveCatalogSites(sites);
      onMutated?.();
      await Promise.allSettled(affectedSites.map(slug => endSignInsForCatalogSite(slug)));
    }
  }
  return pack;
}

export function removeHostPack(by: Me, name: string) {
  if (by.role !== 'admin') throw new HttpError(403, 'admins manage host packs');
  const all = readHostPacks();
  if (!Object.hasOwn(all, name)) throw new HttpError(404, `no host pack ${name}`);
  const usedBy = Object.entries(catalogSitesView()).filter(([, w]) => (w.packs ?? []).includes(name)).map(([s]) => s);
  if (usedBy.length) throw new HttpError(409, `host pack ${name} is still referenced by: ${usedBy.join(', ')}`);
  delete all[name];
  saveHostPacks(all);
  act(by.email, { op: 'host-pack-remove', pack: name });
}

// ---- Website requests (.rf/website-requests.json): users propose new websites for the deployment catalog,
// admins endorse (delegating directly to addCatalogSite) or decline them, and requesters can withdraw/dismiss.

const MAX_PENDING_WEBSITE_REQUESTS_PER_USER = 10;
const REQUEST_RECENT_MS = 14 * 86_400_000;
const endorsingRequests = new Set<string>();

export type ExistingCatalogSiteSummary = { slug: string; url: string; description: string };

export class WebsiteRequestConflictError extends HttpError {
  existing: ExistingCatalogSiteSummary[];
  exactMatch: boolean;
  constructor(message: string, existing: ExistingCatalogSiteSummary[], exactMatch: boolean) {
    super(409, message);
    this.name = 'WebsiteRequestConflictError';
    this.existing = existing;
    this.exactMatch = exactMatch;
  }
}

function normalizeOriginPath(rawUrl: string): { origin: string; pathname: string } {
  const u = new URL(rawUrl);
  const pathname = u.pathname.replace(/\/+$/, '') || '/';
  return { origin: u.origin.toLowerCase(), pathname };
}

function deriveWebsiteSlug(rawUrl: string, isTaken: (slug: string) => boolean): string {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase().replace(/^www\.(?=[^.]+\.)/, '');
  const parts = host.split('.').filter(Boolean);
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  const fit = (s: string) => s.slice(0, 120).replace(/-+$/, '');
  const valid = (s: string) => Boolean(s && /^[a-z0-9][a-z0-9-]*$/.test(s) && s !== PRINT && s.length <= 120);

  const pathLeaf = clean(u.pathname.split('/').filter(Boolean).at(-1)?.replace(/\.[a-z0-9]+$/i, '') ?? '');
  const first = fit(clean(parts[0] ?? ''));
  const firstTwo = fit(clean(parts.slice(0, 2).join('-')));
  const full = fit(clean(parts.join('-')));
  const candidates = [
    first,
    ...(pathLeaf && first ? [fit(`${first}-${pathLeaf}`)] : []),
    firstTwo,
    full,
    'website',
  ].filter(valid);

  for (const c of candidates) {
    if (!isTaken(c)) return c;
  }
  const base = (candidates[0] ?? 'website').slice(0, 110).replace(/-+$/, '') || 'website';
  for (let n = 2; n < 1000; n++) {
    const c = `${base}-${n}`;
    if (valid(c) && !isTaken(c)) return c;
  }
  return `${base}-${newId().slice(0, 6)}`;
}

export async function proposeWebsiteRequest(by: Me, input: Record<string, unknown>, recheck?: () => void, opts?: WebsiteOriginCheckOpts): Promise<WebsiteRequest> {
  if (!by?.email) throw new HttpError(401, 'sign in first');
  if (!asPerson(by.email)) throw new HttpError(403, 'account is disabled');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'request body must be a JSON object');

  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!/^https:\/\/[^/]/.test(url) || !URL.canParse(url))
    throw new HttpError(400, 'url: an https address, where its sign-in starts');
  const parsedUrl = new URL(url);
  if (parsedUrl.hostname.endsWith('.'))
    throw new HttpError(400, 'url: remove trailing dot from hostname');
  assertSafeWebsiteUrl(url, 'url');
  assertNotLogoutUrl(url, 'url');

  if (input.description !== undefined && typeof input.description !== 'string')
    throw new HttpError(400, 'description: text describing what runs use this website for');
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 300) : '';

  if (input.allowSameOrigin !== undefined && typeof input.allowSameOrigin !== 'boolean')
    throw new HttpError(400, 'allowSameOrigin: true or false');
  const allowSameOrigin = input.allowSameOrigin === true;

  const rawSlugField = input.slug !== undefined ? input.slug : input.name;
  if (rawSlugField !== undefined && typeof rawSlugField !== 'string')
    throw new HttpError(400, 'slug: lowercase letters, digits and dashes');
  const explicitSlug = typeof rawSlugField === 'string' ? rawSlugField.trim() : '';
  if (explicitSlug) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(explicitSlug) || explicitSlug === PRINT || explicitSlug.length > 120) {
      throw new HttpError(400, `slug: lowercase letters, digits and dashes (at most 120 characters), and not ${PRINT}`);
    }
  }

  // Enforce self-URL guard, ceiling (disallowedView), rollforward/connector exclusions, and reject internal IPs/hosts unless already admin-permitted via letIn().
  const startHost = parsedUrl.hostname.toLowerCase();
  if (isSelfRollForwardHost(startHost, opts))
    throw new HttpError(400, `${startHost} is RollForward's own host and cannot be proposed as a website`);
  const wasLetIn = Boolean(letIn()[startHost]);
  await checkHost(startHost, false);
  recheck?.();
  if (!asPerson(by.email)) throw new HttpError(403, 'account is disabled');
  if (isHostDisallowed(startHost)) throw new HttpError(403, `${startHost} is disallowed by deployment policy`);
  if (wasLetIn && !letIn()[startHost]) throw new HttpError(409, `${startHost} internal access was revoked; retry`);

  const { origin, pathname } = normalizeOriginPath(url);
  const catalog = catalogSitesView();
  const sameOrigin = Object.entries(catalog)
    .filter(([, w]) => w.status === 'active')
    .map(([k, w]) => {
      const p = URL.parse(w.url);
      if (!p || p.origin.toLowerCase() !== origin) return null;
      return { slug: k, url: redactEvidenceTarget(w.url), description: w.description ?? '', pathname: normalizeOriginPath(w.url).pathname };
    })
    .filter((x): x is { slug: string; url: string; description: string; pathname: string } => x !== null);
  const existingSummary: ExistingCatalogSiteSummary[] = sameOrigin.map(({ slug, url: u, description: d }) => ({ slug, url: u, description: d }));
  const exact = sameOrigin.find(x => x.pathname === pathname);
  if (exact) {
    throw new WebsiteRequestConflictError(
      `This website is already in this deployment as ${exact.slug} (${exact.url}). Sign in to ${exact.slug} instead.`,
      existingSummary,
      true,
    );
  }
  if (sameOrigin.length > 0 && !allowSameOrigin) {
    const names = sameOrigin.map(x => `${x.slug} (${x.url})`).join(', ');
    throw new WebsiteRequestConflictError(
      `A website on this host is already in this deployment: ${names}.`,
      existingSummary,
      false,
    );
  }

  const all = readWebsiteRequests();
  const myPending = Object.values(all).filter(r => r.state === 'pending' && r.by === by.email);

  let slug = explicitSlug;
  if (slug) {
    if (Object.hasOwn(catalog, slug)) {
      const status = catalog[slug].status;
      throw new HttpError(409, status === 'archived'
        ? `website ${slug} already exists (archived — ask an admin to unarchive it or pick another name)`
        : `website ${slug} already exists in this deployment`);
    }
  } else {
    slug = deriveWebsiteSlug(url, candidate =>
      Object.hasOwn(catalog, candidate) || myPending.some(r => {
        if (r.slug !== candidate) return false;
        const rp = URL.parse(r.url);
        return !rp || normalizeOriginPath(r.url).origin !== origin;
      }));
  }

  const dupPending = myPending.find(r => {
    const rp = URL.parse(r.url);
    if (rp) {
      const norm = normalizeOriginPath(r.url);
      if (norm.origin === origin && norm.pathname === pathname) return true;
    }
    return r.slug === slug;
  });
  if (dupPending) {
    throw new HttpError(409, `you already have a pending website request for ${dupPending.slug} (${redactEvidenceTarget(dupPending.url)})`);
  }

  if (myPending.length >= MAX_PENDING_WEBSITE_REQUESTS_PER_USER) {
    throw new HttpError(429, `you already have ${MAX_PENDING_WEBSITE_REQUESTS_PER_USER} pending website requests; withdraw one or wait for an admin to review them`);
  }

  const id = newId();
  const created: WebsiteRequest = {
    id,
    by: by.email,
    at: new Date().toISOString(),
    slug,
    url,
    description,
    state: 'pending',
  };
  all[id] = created;
  saveWebsiteRequests(all, by.email);
  act(by.email, { op: 'site-request', id, slug, url });
  return created;
}

export function visibleWebsiteRequests(by: Me, now = Date.now()): WebsiteRequest[] {
  const isAdmin = by.role === 'admin';
  const all = websiteRequestsView();
  const out: WebsiteRequest[] = [];
  for (const r of Object.values(all)) {
    if (r.state === 'pending') {
      if (isAdmin || r.by === by.email) out.push({ ...r });
      continue;
    }
    if (r.by !== by.email) continue;
    const ts = Date.parse(r.decided_at ?? r.at);
    if (Number.isFinite(ts) && now - ts <= REQUEST_RECENT_MS) {
      out.push({ ...r });
    }
  }
  out.sort((a, b) => b.at.localeCompare(a.at));
  return out;
}

export function withdrawWebsiteRequest(by: Me, id: string): { id: string; slug: string; state: WebsiteRequest['state'] } {
  if (!by?.email) throw new HttpError(401, 'sign in first');
  if (!asPerson(by.email)) throw new HttpError(403, 'account is disabled');
  if (endorsingRequests.has(id)) throw new HttpError(409, `website request ${id} is currently being endorsed`);
  const all = readWebsiteRequests();
  const r = Object.hasOwn(all, id) ? all[id] : undefined;
  if (!r) throw new HttpError(404, `no website request ${id}`);
  if (r.state === 'pending') {
    if (r.by !== by.email && by.role !== 'admin') throw new HttpError(404, `no website request ${id}`);
  } else {
    if (r.by !== by.email) {
      throw new HttpError(by.role === 'admin' ? 403 : 404, by.role === 'admin' ? 'only the requester can dismiss their own notice' : `no website request ${id}`);
    }
  }
  delete all[id];
  saveWebsiteRequests(all, by.email);
  act(by.email, { op: r.state === 'pending' ? 'site-request-withdraw' : 'site-request-dismiss', id, slug: r.slug });
  return { id, slug: r.slug, state: r.state };
}

export async function endorseWebsiteRequest(
  by: Me,
  id: string,
  overrides: Record<string, unknown> = {},
  recheck?: () => void,
  opts?: WebsiteOriginCheckOpts,
): Promise<{ site: string; request: WebsiteRequest }> {
  if (!by?.email) throw new HttpError(401, 'sign in first');
  if (by.role !== 'admin') throw new HttpError(403, 'admins endorse website requests');
  const liveAdmin = asPerson(by.email);
  if (!liveAdmin || liveAdmin.role !== 'admin') throw new HttpError(403, 'admins endorse website requests');
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
    throw new HttpError(400, 'request body must be a JSON object');

  const allowedKeys = ['name', 'slug', 'url', 'description', 'packs', 'hosts', 'readOnlyHosts', 'writeback', 'header', 'via', 'keepalive', 'every'];
  const unknown = Object.keys(overrides).filter(k => !allowedKeys.includes(k));
  if (unknown.length) throw new HttpError(400, `${unknown.join(', ')}: allowed fields are ${allowedKeys.join(', ')}`);

  if (endorsingRequests.has(id)) throw new HttpError(409, `website request ${id} is already being decided`);
  const existing = readWebsiteRequests()[id];
  if (!existing) throw new HttpError(404, `no website request ${id}`);
  if (existing.state !== 'pending') throw new HttpError(409, `website request ${id} is already ${existing.state}`);

  const rawName = overrides.name !== undefined ? overrides.name : overrides.slug;
  if (rawName !== undefined && typeof rawName !== 'string') throw new HttpError(400, 'name: lowercase letters, digits and dashes');
  const finalSlug = (typeof rawName === 'string' && rawName.trim()) ? rawName.trim() : existing.slug;

  if (overrides.url !== undefined && typeof overrides.url !== 'string') throw new HttpError(400, 'url: an https address, where its sign-in starts');
  const finalUrl = overrides.url !== undefined ? overrides.url.trim() : existing.url;
  if (!/^https:\/\/[^/]/.test(finalUrl) || !URL.canParse(finalUrl))
    throw new HttpError(400, 'url: an https address, where its sign-in starts');
  const parsedUrl = new URL(finalUrl);
  if (parsedUrl.hostname.endsWith('.'))
    throw new HttpError(400, 'url: remove trailing dot from hostname');
  assertSafeWebsiteUrl(finalUrl, 'url');
  assertNotLogoutUrl(finalUrl, 'url');

  if (overrides.description !== undefined && typeof overrides.description !== 'string')
    throw new HttpError(400, 'description: text');
  const finalDesc = overrides.description !== undefined ? overrides.description.trim().slice(0, 300) : existing.description;

  const via = typeof overrides.via === 'string' ? overrides.via.trim() : '';
  const finalHost = parsedUrl.hostname.toLowerCase();
  if (isSelfRollForwardHost(finalHost, opts))
    throw new HttpError(400, `${finalHost} is RollForward's own host and cannot be added as a website`);
  const routed = Boolean(via && vpnHosts(finalUrl).some(p => covers(p, finalHost)));
  const wasLetIn = Boolean(letIn()[finalHost]);

  endorsingRequests.add(id);
  try {
    // Reject internal IPs/hosts unless already admin-permitted via letIn() (or VPN-routed), plus disallow/connector ceiling.
    await checkHost(finalHost, routed);

    const catalogInput: Record<string, unknown> = {
      url: finalUrl,
      ...(finalDesc ? { description: finalDesc } : {}),
      ...(overrides.packs !== undefined && { packs: overrides.packs }),
      ...(overrides.hosts !== undefined && { hosts: overrides.hosts }),
      ...(overrides.readOnlyHosts !== undefined && { readOnlyHosts: overrides.readOnlyHosts }),
      ...(overrides.writeback !== undefined && { writeback: overrides.writeback }),
      ...(overrides.header !== undefined && { header: overrides.header }),
      ...(overrides.via !== undefined && { via: overrides.via }),
      ...(overrides.keepalive !== undefined && { keepalive: overrides.keepalive }),
      ...(overrides.every !== undefined && { every: overrides.every }),
    };

    const endorseRecheck = () => {
      recheck?.();
      const curAdmin = asPerson(by.email);
      if (!curAdmin || curAdmin.role !== 'admin') throw new HttpError(403, 'admins endorse website requests');
      if (isHostDisallowed(finalHost)) throw new HttpError(403, `${finalHost} is disallowed by deployment policy`);
      if (!routed && wasLetIn && !letIn()[finalHost]) throw new HttpError(409, `${finalHost} internal access was revoked while endorsing; retry`);
      const freshReq = readWebsiteRequests()[id];
      if (!freshReq) throw new HttpError(404, `no website request ${id}`);
      if (freshReq.state !== 'pending') throw new HttpError(409, `website request ${id} is already ${freshReq.state}`);
    };

    await addCatalogSite(by, finalSlug, catalogInput, endorseRecheck, opts);

    const all = readWebsiteRequests();
    const cur = all[id];
    const now = new Date().toISOString();
    const updated: WebsiteRequest = {
      ...(cur ?? existing),
      state: 'endorsed',
      catalogSite: finalSlug,
      decided_by: by.email,
      decided_at: now,
    };
    all[id] = updated;
    saveWebsiteRequests(all, by.email);
    act(by.email, { op: 'site-request-endorse', id, site: finalSlug, requested_by: updated.by });
    return { site: finalSlug, request: updated };
  } finally {
    endorsingRequests.delete(id);
  }
}

export function declineWebsiteRequest(by: Me, id: string, note = ''): WebsiteRequest {
  if (!by?.email) throw new HttpError(401, 'sign in first');
  if (by.role !== 'admin') throw new HttpError(403, 'admins decline website requests');
  const liveAdmin = asPerson(by.email);
  if (!liveAdmin || liveAdmin.role !== 'admin') throw new HttpError(403, 'admins decline website requests');
  if (typeof note !== 'string') throw new HttpError(400, 'note: text');
  if (endorsingRequests.has(id)) throw new HttpError(409, `website request ${id} is currently being endorsed`);

  const all = readWebsiteRequests();
  const r = Object.hasOwn(all, id) ? all[id] : undefined;
  if (!r) throw new HttpError(404, `no website request ${id}`);
  if (r.state !== 'pending') throw new HttpError(409, `website request ${id} is already ${r.state}`);

  const cleanNote = note.trim().slice(0, 300);
  const updated: WebsiteRequest = {
    ...r,
    state: 'declined',
    decided_by: by.email,
    decided_at: new Date().toISOString(),
    ...(cleanNote ? { note: cleanNote } : {}),
  };
  all[id] = updated;
  saveWebsiteRequests(all, by.email);
  act(by.email, { op: 'site-request-decline', id, slug: r.slug, ...(cleanNote && { note: cleanNote }) });
  return updated;
}

export const viewPage = async (id: string) => (await call('GET', `/sessions/${id}/view`)).toString();

// Ends a sign-in; with `save`, what the browser holds becomes the person's login to the site, replacing any before, kept alive until
// `keepalive` if given, at most 7 days ahead (keepAlive). Signing in takes requests the person makes in control of the browser, so
// with none there is nothing to save yet. What its browser did is one line of the server's output, its addresses as their hosts
// alone, as a path or a query may hold codes or tokens.
export async function endSignIn(email: string, id: string, save: boolean, keepalive?: unknown, recheck?: () => void) {
  if (!isSignIn(email, id)) throw new HttpError(404, 'no such sign-in');
  const until = keepalive === undefined ? undefined : Date.parse(String(keepalive));
  if (until !== undefined && !(until > Date.now() && until <= Date.now() + 7 * 86_400_000)) throw new HttpError(400, 'keepalive: a time within the next 7 days, until which your login is kept alive');
  const signing = signIns.get(id)!, { site, name, token, since, expires, generation } = signing, key = `${email} ${site}`;
  if (save && signing.saving) throw new HttpError(409, 'This sign-in is being saved.');
  const releaseCall = retainSignInKey(key);
  try {
    let expired = Date.now() >= expires;
    if (save && !expired) {
      signing.saving = true;
      const log = await browserJson('GET', `/sessions/${id}/log`).catch(e => {
        signing.saving = false;
        if (sessionGone(e)) {
          dropSignIn(id);
          signing.release?.();
          changes.emit('change', 'tree');
          throw new HttpError(410, 'This sign-in expired; sign in again.');
        }
        if (Date.now() >= signing.expires) {
          if (signIns.get(id) === signing) {
            dropSignIn(id);
            signing.release?.();
            changes.emit('change', 'tree');
            void close(id).catch(() => {});
          }
          throw new HttpError(410, 'This sign-in expired; sign in again.');
        }
        if (signIns.get(id) === signing && !signInTimers.has(id)) {
          trackSignIn(id, signing);
        }
        throw e;
      });
      if (signing.createOnly && logins(email).some(l => l.id === `web:${site}`)) {
        signing.saving = false;
        if (signIns.get(id) === signing) {
          dropSignIn(id);
          signing.release?.();
          changes.emit('change', 'tree');
          await close(id).catch(() => {});
        }
        throw new HttpError(409, `you already have a login named ${site}; existing login left unchanged`);
      }
      try { currentSignIn(signing); } catch (e) {
        signing.saving = false;
        if (signIns.get(id) === signing) {
          dropSignIn(id);
          signing.release?.();
          changes.emit('change', 'tree');
          await close(id).catch(() => {});
        }
        if (e instanceof HttpError && e.status === 409) throw new HttpError(410, e.message);
        throw e;
      }
      if (Date.now() >= signing.expires) {
        signing.saving = false;
        if (signIns.get(id) === signing) {
          dropSignIn(id);
          signing.release?.();
          changes.emit('change', 'tree');
          await close(id).catch(() => {});
        }
        throw new HttpError(410, 'This sign-in expired; sign in again.');
      }
      if (!log.some((e: Entry) => e.live)) {
        signing.saving = false;
        if (signIns.get(id) === signing && !signInTimers.has(id)) {
          trackSignIn(id, signing);
        }
        throw new HttpError(409, 'Sign in to the website first, then click Save login.');
      }
    }
    if (!save && currentSignInGen(key) === generation) bumpSignInKey(key);
    dropSignIn(id);
    signing.release?.();
    changes.emit('change', 'tree');
    const { state, log } = await close(id).catch(e => {
      if ((save || expired) && sessionGone(e)) return { state: null, log: [] as Entry[] };
      if (save) {
        if (Date.now() >= expires) throw new HttpError(410, 'This sign-in expired; sign in again.');
        if (signing.createOnly && logins(email).some(l => l.id === `web:${site}`)) {
          throw new HttpError(409, `you already have a login named ${site}; existing login left unchanged`);
        }
        currentConsumedSignIn(signing);
        throw new HttpError(410, `Sign-in browser could not be closed cleanly (${(e as Error).message}); sign in again.`);
      }
      throw e;
    });
    expired ||= Date.now() >= expires || state === null;
    const requests: Record<string, Record<number, number>> = Object.create(null), blocked = { count: 0, hosts: [] as string[] }, failed: string[] = [];
    for (const e of log) {
      const host = URL.parse(e.url)?.hostname;
      if (!host) {
        if (e.blocked) blocked.count++;
        else if (e.status >= 400) failed.push(`${e.method} <invalid-url> ${e.status}${e.error ? ` ${e.error}` : ''}`);
        continue;
      }
      (requests[host] ??= Object.create(null))[e.status] = (requests[host][e.status] ?? 0) + 1;
      if (e.blocked) {
        blocked.count++;
        if (!blocked.hosts.includes(host)) blocked.hosts.push(host);
      } else if (e.status >= 400) failed.push(`${e.method} ${host} ${e.status}${e.error ? ` ${e.error}` : ''}`);
    }
    const seconds = Math.round((Date.now() - since) / 1000);
    let saved = false;
    try {
      if (save && expired) throw new HttpError(410, 'This sign-in expired; sign in again.');
      if (!save) return;
      recheck?.();
      if (signing.createOnly && logins(email).some(l => l.id === `web:${site}`)) {
        throw new HttpError(409, `you already have a login named ${site}; existing login left unchanged`);
      }
      const w = currentConsumedSignIn(signing);
      const startHost = new URL(w.url).hostname;
      if (isHostDisallowed(startHost)) throw new HttpError(403, `${startHost} is disallowed by deployment policy`);
      const allowed = allowedHosts(w);
      const trimmed = trimBrowserState(state, allowed, except(), disallowedView(), Object.keys(requests));
      const rawUsable = hasUsableBrowserState(state);
      const trimmedUsable = hasUsableBrowserState(trimmed);
      if (!rawUsable || !trimmedUsable) {
        throw new HttpError(422, !rawUsable
          ? 'No usable sign-in session was captured (no cookies or site storage were retained); existing login left unchanged. Sign in again.'
          : 'No usable sign-in session was captured for allowed hosts (cookies or storage landed only on unlisted or disallowed hosts); existing login left unchanged. Ask an admin to update the website hosts, then sign in again.');
      }
      if (token && w.header) sealHeader(email, `web:${site}.header`, w.header, token);
      saveLogin(email, { id: `web:${site}`, kind: 'website', name, site: signing.catalogSite, since: new Date().toISOString(), offers: [{ id: `web:${site}`, name }], ...(until && { keepalive: new Date(until).toISOString() }) }, JSON.stringify(trimmed));
      saved = true;
    } finally {
      console.log(`sign-in ended ${JSON.stringify({ id, site, catalogSite: signing.catalogSite, email, saved, seconds, requests, blocked, failed })}`);
    }
  } finally {
    releaseCall();
  }
}

// ---- A run's browsers, at their fixed addresses, $RF_BROWSERS/NAME: one per website, opened from its runner's login, if ticked for
// the instance, at the first connection, and kept for the later ones until the run ends. Closing one keeps its request log in the
// instance's browser/, which the agent can read but not change, beside the screenshots taken after each of the agent's tool calls.
// Where a website writes a browser's state back, its default, a person has one browser there at a time: a run connecting while
// another holds it waits; the browser is released when its run ends, after five minutes with no connection, or at once once no
// connection is open while another run or a keepalive waits for it, and hands its login back refreshed, unless its person signed out
// or signed in to it anew meanwhile. Elsewhere each run's browser starts from the login as its person saved it, and nothing comes back.

// Exclusive writeback lease per person and website: owned by a run's Browsers, a keepalive turn, or startup restart recovery.
type LeaseOwner = Browsers | 'restart' | 'keepalive';
class WritebackLease {
  key: string; owner: LeaseOwner; nudge?: () => boolean; released: Promise<void>;
  private resolveRelease: () => void; waiters = 0; closing = false;
  constructor(key: string, owner: LeaseOwner, nudge?: () => boolean) {
    this.key = key; this.owner = owner; this.nudge = nudge;
    ({ promise: this.released, resolve: this.resolveRelease } = Promise.withResolvers<void>());
  }
  release() { if (leases.get(this.key) === this) leases.delete(this.key); this.resolveRelease(); }
}
const leases = new Map<string, WritebackLease>();
function tryTakeLease(key: string, owner: LeaseOwner, nudge?: () => boolean) {
  if (leases.has(key)) return undefined;
  const lease = new WritebackLease(key, owner, nudge);
  leases.set(key, lease);
  return lease;
}
async function waitForLease(lease: WritebackLease, signal?: AbortSignal, conn?: Duplex) {
  if (signal?.aborted || conn?.destroyed) return;
  lease.waiters++;
  lease.nudge?.();
  const racers: Promise<void>[] = [lease.released];
  let onAbort: (() => void) | undefined, onClose: (() => void) | undefined;
  try {
    if (signal) racers.push(new Promise<void>(ok => { if (signal.aborted) return ok(); onAbort = ok; signal.addEventListener('abort', ok, { once: true }); }));
    if (conn) racers.push(new Promise<void>(ok => { if (conn.destroyed) return ok(); onClose = ok; conn.once('close', ok); }));
    await (racers.length === 1 ? lease.released : Promise.race(racers));
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (conn && onClose) conn.off('close', onClose);
    lease.waiters--;
  }
}
export function releaseReapHolds() {
  for (const lease of [...leases.values()]) if (lease.owner === 'restart') lease.release();
}
function isEntryInstanceDeletedOrMissing(b: Opened | undefined): boolean {
  if (!b?.inst) return true;
  try {
    return isInstanceDeleted(instance(b.inst));
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return true;
    throw e;
  }
}
const isSealCursor = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const hasConfirmedManualSeal = (b: Opened) => b.manual === true && b.phase === 'sealed'
  && isSealCursor(b.sealCursors?.log) && isSealCursor(b.sealCursors?.cdp) && isSealCursor(b.sealCursors?.shot);
const needsWritebackHold = (b: Opened | undefined) =>
  Boolean(b?.auditV2 && b.writeback && b.phase !== 'published' && !b.writebackDone && !hasConfirmedManualSeal(b) && !isEntryInstanceDeletedOrMissing(b));
const IDLE_MS = Number(process.env.RF_BROWSER_IDLE_MS ?? 5 * 60_000);

// The runs' browsers open on the service, by id, in .rf/browsers.json, so those a restart cut from their runs still leave what
// their runs would have kept (reap). Backward-compatible with legacy entries (v2 fields are optional).
export type SealGaps = {
  droppedGets: number;
  droppedCdp: number;
  droppedShots: number;
  refusedFull: number;
  spoolAnomalies?: number;
  remoteGone?: boolean;
  ackGap?: string;
};

export type Opened = {
  inst: string;
  run: number;
  site: string;
  email: string;
  since: string;
  writeback: boolean;
  file: string;
  generation: number;
  siteId?: string;
  // v2 fields
  openIndex?: number;
  cdpFile?: string;
  auditV2?: boolean;
  phase?: 'open' | 'sealed' | 'published';
  sealCursors?: { log: number; cdp: number; shot: number };
  sealGaps?: SealGaps;
  sealedAt?: string;
  writebackDone?: true;
  disallow?: string[];
  hardExcept?: string[];
  loadedEmptyUnderPolicy?: boolean;
  guard?: GuardMode;
  loginGeneration?: string;
  manual?: true;
};

export type ShotManifestItem = {
  seq: number;
  at: string;
  url: string;
  trigger?: string;
  httpCursor?: number;
  cdpCursor?: number;
  file: string;
  sha256: string;
};

export type BrowserDecideVerdict = Verdict;
export type BrowserDecideInput = DecideInput;
export type BrowserDecide = Decide;

export type BrowserPolicyFlagged = {
  n?: number;
  op: string;
  ruleId: string;
  action: string;
  decisionId?: string;
  stage2?: BrowserDecideVerdict;
};

export type BrowserPolicySummary = {
  mode: string;
  totalWrites: number;
  allow: number;
  deny: number;
  escalate: number;
  flagged: BrowserPolicyFlagged[];
};

export type BrowserPolicySidecar = BrowserPolicySummary & {
  evidence?: ReturnType<typeof evidence>;
  version: 1;
  sessionId: string;
  inst: string;
  run: number;
  site: string;
  evaluatedAt: string;
  decisions: Record<string, CompactPolicyDecision & { stage2?: BrowserDecideVerdict }>;
};

export type BrowserAuditManifest = {
  version: 1;
  sessionId: string;
  openId: string;
  inst: string;
  run: number;
  site: string;
  openIndex: number;
  email: string;
  file: string;
  cdpFile?: string;
  descV: number;
  redactV: number;
  extractorV: number;
  guard?: GuardMode;
  sealedAt: string;
  finalCursors: { log: number; cdp: number; shot: number };
  gaps: SealGaps;
  artifacts: Record<string, string>;
  shots: ShotManifestItem[];
};

const journal = () => readJson<Record<string, Opened>>('browsers.json', {});
function setJournal(all: Record<string, Opened>) {
  const path = join(rfDir(), 'browsers.json');
  replaceReadOnly(path, JSON.stringify(all));
  touchView(path);
}
const updateJournal = (id: string, patch: Partial<Opened>) => {
  const all = journal();
  if (!all[id]) return false;
  all[id] = { ...all[id], ...patch };
  setJournal(all);
  return true;
};

const spoolRoot = () => join(rfDir(), 'browser-spool');
const spoolDirOf = (openId: string) => join(spoolRoot(), openId);
const manifestRoot = () => join(rfDir(), 'browser-manifests');
const instManifestDir = (instId: string) => join(manifestRoot(), instId);
const manifestPathOf = (instId: string, openId: string) => join(instManifestDir(instId), `${openId}.json`);
const policySidecarPathOf = (instId: string, openId: string) => join(instManifestDir(instId), `${openId}.policy.json`);
const policyPendingPathOf = (instId: string, openId: string) => join(instManifestDir(instId), `${openId}.policy.pending`);
const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

let pendingManifestMigration = false;
let pendingResumeOverflow = false;
let pendingResumeError = false;
export const hasPendingManifestMigration = () => pendingManifestMigration;
export const hasPendingBrowserRecovery = () => pendingManifestMigration || pendingResumeOverflow || pendingResumeError;

function purgeFlatManifestsInDir(manifestsDir: string, instId: string) {
  if (!existsSync(manifestsDir)) return;
  for (const entry of readdirSync(manifestsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const p = join(manifestsDir, entry.name);
    const raw = readFileSync(p, 'utf8');
    let m: { inst?: unknown } | undefined;
    try { m = JSON.parse(raw) as { inst?: unknown }; } catch { continue; }
    if (m?.inst === instId) {
      try { rmSync(p, { force: true }); }
      catch (e) { throw new Error(`failed to purge browser manifest ${p}: ${(e as Error).message}`, { cause: e }); }
    }
  }
}

export function migrateBrowserManifests(): number {
  const root = manifestRoot();
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pendingManifestMigration = false;
      return 0;
    }
    pendingManifestMigration = true;
    console.error(`migrating browser manifests in ${root}:`, e);
    return 0;
  }
  let moved = 0;
  let retryableFailures = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const src = join(root, entry.name);
    let raw: string;
    let m: { inst?: unknown };
    try {
      raw = readFileSync(src, 'utf8');
      m = JSON.parse(raw) as { inst?: unknown };
    } catch (e) {
      if (!(e instanceof SyntaxError)) retryableFailures++;
      console.error(`migrating browser manifest ${entry.name}:`, e);
      continue;
    }
    const instId = typeof m?.inst === 'string' ? m.inst : '';
    if (!SAFE_OPEN_ID_RE.test(instId)) continue;
    try {
      let deleted = false;
      try { deleted = isInstanceDeleted(instance(instId)); }
      catch (e) { if (e instanceof HttpError && e.status === 404) deleted = true; else throw e; }
      if (deleted) {
        rmSync(src, { force: true });
        continue;
      }
      const dstDir = instManifestDir(instId);
      mkdirSync(dstDir, { recursive: true, mode: 0o700 });
      renameSync(src, join(dstDir, entry.name));
      moved++;
    } catch (e) {
      retryableFailures++;
      console.error(`migrating browser manifest ${entry.name}:`, e);
    }
  }
  pendingManifestMigration = retryableFailures > 0;
  return moved;
}

export function purgeBrowserManifests(instId: string) {
  if (!SAFE_OPEN_ID_RE.test(instId)) return;
  rmSync(instManifestDir(instId), { recursive: true, force: true });
  purgeFlatManifestsInDir(manifestRoot(), instId);
  const backupsRoot = join(rfDir(), '..', '.rf-backups');
  if (existsSync(backupsRoot)) {
    for (const snap of readdirSync(backupsRoot)) {
      const snapManifests = join(backupsRoot, snap, 'browser-manifests');
      rmSync(join(snapManifests, instId), { recursive: true, force: true });
      purgeFlatManifestsInDir(snapManifests, instId);
    }
  }
  const j = journal();
  for (const [id, entry] of Object.entries(j)) {
    if (entry?.inst === instId && SAFE_OPEN_ID_RE.test(id)) {
      rmSync(spoolDirOf(id), { recursive: true, force: true });
    }
  }
  for (const lease of [...leases.values()]) {
    if (lease.owner === 'restart' && !Object.values(j).some(b => `${b.email} ${b.site}` === lease.key && needsWritebackHold(b))) {
      lease.release();
    }
  }
  releasePendingBrowserAuditWaiters(instId);
}

// A new run has no memory of the previous Browsers. Keep the guarded slot until its journal row is
// forgotten, even with no credential lease or after publication while the notice or DELETE is pending.
const auditPending = (b?: Opened) => b?.auditV2 && (b.phase !== 'published' || !!b.guard);
let auditIndex: { rows: Record<string, Opened>; pending: Map<string, Set<string>>; guarded: Map<string, Set<string>> } | undefined;
function journalIndex() {
  const rows = readView<Record<string, Opened>>('browsers.json', {});
  if (auditIndex?.rows === rows) return auditIndex;
  const pending = new Map<string, Set<string>>(), guarded = new Map<string, Set<string>>();
  const add = (index: Map<string, Set<string>>, key: string, id: string) => {
    let ids = index.get(key);
    if (!ids) index.set(key, ids = new Set());
    ids.add(id);
  };
  for (const [id, b] of Object.entries(rows)) {
    if (!auditPending(b)) continue;
    add(pending, b.inst, id);
    if (b.guard) add(guarded, `${b.inst} ${b.site}`, id);
  }
  return auditIndex = { rows, pending, guarded };
}

export const pendingBrowserAuditInsts = (): Set<string> => new Set(journalIndex().pending.keys());
export const hasPendingBrowserAudit = (instId: string): boolean => journalIndex().pending.has(instId);

export function pendingGuardWarning(instId: string): string {
  const { rows, pending } = journalIndex();
  const sites = new Set<string>();
  let manual = false;
  for (const id of pending.get(instId) ?? []) {
    const b = rows[id];
    if (!b.guard) continue;
    sites.add(b.site);
    if (b.manual) manual = true;
  }
  return sites.size ? ` Guarded browser recovery${manual ? ' after a manual handoff' : ''} is pending on ${[...sites].join(', ')}. Wait for recovery and check current website state before retrying; edits or autosaves may already have taken effect.` : '';
}

type AuditWaiter = { sessionIds: Set<string>; resolve: (published: boolean) => void };
const pendingAuditWaiters = new Map<string, Set<AuditWaiter>>();
let reapLoopActive = false;

function notifyAuditWaiters(forceAll = false) {
  if (!pendingAuditWaiters.size) return;
  const j = forceAll ? undefined : journalIndex().rows;
  for (const [instId, set] of [...pendingAuditWaiters]) {
    for (const w of [...set]) {
      const stillPending = !forceAll && [...w.sessionIds].some(id => auditPending(j![id]));
      if (!stillPending) {
        set.delete(w);
        w.resolve(!forceAll);
      }
    }
    if (!set.size) pendingAuditWaiters.delete(instId);
  }
}

export function releasePendingBrowserAuditWaiters(instId: string) {
  const set = pendingAuditWaiters.get(instId);
  if (!set) return;
  pendingAuditWaiters.delete(instId);
  for (const w of set) w.resolve(false);
}

export function waitForPendingBrowserAudits(instId: string): Promise<boolean> | undefined {
  if (!process.env.RF_BROWSER_URL || !reapLoopActive) return undefined;
  const sessionIds = journalIndex().pending.get(instId);
  if (!sessionIds) return undefined;
  return new Promise<boolean>(resolve => {
    let set = pendingAuditWaiters.get(instId);
    if (!set) pendingAuditWaiters.set(instId, set = new Set());
    set.add({ sessionIds, resolve });
  });
}

const MAX_SHOTS = 120;
const SAFE_OPEN_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const FINALIZE_ATTEMPTS = () => Math.max(1, Number(process.env.RF_BROWSER_FINALIZE_ATTEMPTS ?? 3));
const FINALIZE_BACKOFF_MS = () => Math.max(0, Number(process.env.RF_BROWSER_FINALIZE_BACKOFF_MS ?? 250));

type ShotSpoolState = {
  published: ShotManifestItem[];
  droppedShots: number;
  cursor?: number;
};

function readShotSpool(id: string): { state: ShotSpoolState; anomalies: number } {
  const p = join(spoolDirOf(id), 'shots.json');
  if (!existsSync(p)) return { state: { published: [], droppedShots: 0, cursor: 0 }, anomalies: 0 };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const published: ShotManifestItem[] = Array.isArray(raw?.published) ? raw.published : [];
    const cursor = typeof raw?.cursor === 'number' ? raw.cursor : Math.max(0, ...published.map(s => s.seq));
    return {
      state: {
        published,
        droppedShots: typeof raw?.droppedShots === 'number' ? raw.droppedShots : 0,
        cursor,
      },
      anomalies: 0,
    };
  } catch {
    return { state: { published: [], droppedShots: 0, cursor: 0 }, anomalies: 1 };
  }
}

function writeShotSpool(id: string, state: ShotSpoolState) {
  const dir = spoolDirOf(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFile(join(dir, 'shots.json'), JSON.stringify(state));
}

// Contained read-only write into `instDir/browser/<name>`: refuses symlinks and directory swaps using O_DIRECTORY | O_NOFOLLOW + /proc/self/fd verification.
function writeBrowserArtifact(instDir: string, rel: string, data: Buffer | string) {
  if (!rel.startsWith('browser/')) throw new HttpError(500, `invalid browser artifact path: ${rel}`);
  const name = rel.slice('browser/'.length);
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new HttpError(500, `invalid browser artifact name: ${rel}`);
  }
  const realInst = realpathSync(instDir);
  const browserDir = join(realInst, 'browser');
  const st = lstatSync(browserDir, { throwIfNoEntry: false });
  if (!st) {
    mkdirSync(browserDir, { mode: 0o755 });
  } else if (!st.isDirectory()) {
    throw new HttpError(500, 'browser artifact directory is not a regular directory');
  }
  const dfd = openSync(browserDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (process.platform === 'linux' && readlinkSync(`/proc/self/fd/${dfd}`) !== browserDir) {
      throw new HttpError(500, 'browser artifact directory escaped instance containment');
    }
    const base = process.platform === 'linux' ? `/proc/self/fd/${dfd}` : browserDir;
    const dst = `${base}/${name}`;
    const existing = lstatSync(dst, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new HttpError(500, 'browser artifact destination is not a regular file');
    const tmp = `${base}/.${name}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, data, { mode: 0o444, flag: 'wx' });
    try {
      if (process.platform === 'win32' && existing) chmodSync(dst, 0o644);
      renameSync(tmp, dst);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  } finally {
    closeSync(dfd);
  }
}

// Truncate any torn last NDJSON line (missing trailing '\n'); count anomalies into gaps instead of wedging finalize.
function repairJsonlStream(filePath: string, numberedOnly = false): { entries: any[]; maxCursor: number; anomalies: number } {
  if (!existsSync(filePath)) return { entries: [], maxCursor: 0, anomalies: 0 };
  const raw = readFileSync(filePath);
  const lastNl = raw.lastIndexOf(10);
  const end = lastNl >= 0 ? lastNl + 1 : 0;
  let anomalies = 0;
  if (end < raw.length) {
    truncateSync(filePath, end);
    anomalies++;
  }
  const entries: any[] = [];
  let maxCursor = 0;
  // Only a contiguous prefix proves a guarded drain. Leave rows after a hole on disk in case the
  // browser disappears, and merge any replay appended after them by number, once at load or publish.
  let suffix: Map<number, any> | undefined;
  if (end === 0) return { entries, maxCursor, anomalies };
  for (const line of raw.subarray(0, end - 1).toString('utf8').split('\n')) {
    if (!line.trim()) { anomalies++; continue; }
    let obj: any;
    try { obj = JSON.parse(line); } catch { anomalies++; continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { anomalies++; continue; }
    const n = obj.n;
    if (typeof n === 'number' && Number.isInteger(n) && n >= 1) {
      if (n <= maxCursor) continue;
      if (numberedOnly && (suffix || n !== maxCursor + 1)) {
        (suffix ??= new Map()).set(n, obj);
        continue;
      }
      maxCursor = n;
    } else if (numberedOnly) { anomalies++; continue; }
    entries.push(obj);
  }
  if (suffix) {
    while (suffix.has(maxCursor + 1)) {
      entries.push(suffix.get(++maxCursor));
      suffix.delete(maxCursor);
    }
    if (suffix.size) {
      anomalies++;
      for (const n of [...suffix.keys()].sort((a, b) => a - b)) entries.push(suffix.get(n));
    }
  }
  return { entries, maxCursor, anomalies };
}

function appendSpoolEntries(filePath: string, entries: any[], cursor: number): number {
  let maxCursor = cursor;
  const lines: string[] = [];
  for (const e of entries) {
    const n = typeof e?.n === 'number' ? e.n : undefined;
    if (n !== undefined) {
      if (n <= maxCursor) continue;
      maxCursor = n;
    }
    lines.push(JSON.stringify(e));
  }
  if (lines.length) {
    mkdirSync(join(filePath, '..'), { recursive: true, mode: 0o700 });
    // Roll back the whole page on a short write before a live poll retries at the old cursor.
    appendLine(filePath, lines.join('\n'), 0o600);
  }
  return maxCursor;
}

function v2ShotRelPath(b: Pick<Opened, 'run' | 'site' | 'openIndex'>, seq: number): string {
  const idx = (b.openIndex ?? 1) > 1 ? ` ${b.openIndex}` : '';
  return `browser/run ${b.run} ${b.site}${idx} s${seq}.jpg`;
}

type DrainState = { logCursor: number; cdpCursor: number; shotCursor: number; shotState: ShotSpoolState };

const isInstanceDeleted = (inst: Instance): boolean => Boolean(inst.hole || inst.doc?.status === 'deleted');

function isInstanceClosed(inst: Instance): boolean {
  if (isInstanceDeleted(inst)) return true;
  const { byOp } = logIndex(inst.log);
  return inst.doc?.status === 'closed' || Math.max(byOp.get('close')?.at(-1)?.seq ?? 0, byOp.get('abandon')?.at(-1)?.seq ?? 0) > (inst.copied ?? 0);
}

async function drainPagedStream<K extends 'logCursor' | 'cdpCursor' | 'shotCursor'>(
  state: DrainState, key: K,
  opts: { path: (c: number) => string; target?: number; tolerate404: boolean; shouldStop: () => boolean; signal?: AbortSignal; consume: (page: any, c: number) => { cursor: number; count: number } },
) {
  if (opts.target !== undefined && opts.target <= state[key]) return;
  for (;;) {
    if (opts.shouldStop()) return;
    let page: any;
    try { page = await browserJson('GET', opts.path(state[key]), undefined, 5_000, opts.signal); }
    catch (e) {
      if (opts.signal?.aborted) return;
      if (opts.tolerate404 && e instanceof HttpError && e.upstreamStatus === 404 && !(opts.target !== undefined && opts.target > state[key])) break;
      throw e;
    }
    if (opts.shouldStop()) return;
    const prev = state[key], { cursor, count } = opts.consume(page, prev);
    state[key] = cursor;
    if (!page?.hasMore || (count === 0 && cursor <= prev)) break;
  }
}

const consumeJsonlPage = (filePath: string, guarded: boolean) => (page: any, cursor: number) => {
  const entries: any[] = Array.isArray(page?.entries) ? page.entries : [];
  const next = typeof page?.nextCursor === 'number' ? page.nextCursor : 0;
  // A v5 HTTP/CDP cursor counts retained records. Never advance past evidence we didn't actually spool.
  if (guarded && (!Array.isArray(page?.entries) || entries.some((e, i) => e?.n !== cursor + i + 1)
    || (page.nextCursor !== undefined && page.nextCursor !== cursor + entries.length))) {
    throw new HttpError(502, 'malformed numbered browser audit page');
  }
  cursor = entries.length ? Math.max(cursor, appendSpoolEntries(filePath, entries, cursor), next) : Math.max(cursor, next);
  return { cursor, count: entries.length };
};

async function drainV2Streams(
  id: string,
  b: Pick<Opened, 'run' | 'site' | 'openIndex' | 'cdpFile' | 'guard'> & { hasShots?: boolean },
  inst: Instance,
  state: DrainState,
  opts: { targetCursors?: { log: number; cdp: number; shot: number }; abortIf?: () => boolean; signal?: AbortSignal } = {},
) {
  const shouldStop = () => isInstanceDeleted(inst) || Boolean(opts.abortIf?.());
  if (shouldStop()) return;
  const dir = spoolDirOf(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const loggedShots = new Set<number>((logIndex(inst.log).browserSessions.get(id) ?? []).filter(e => e.op === 'shot' && typeof e.shotSeq === 'number').map(e => e.shotSeq as number));
  const seenShotSeqs = new Set<number>(state.shotState.published.map(s => s.seq));

  // 1. Drain HTTP log pages (per-page 5s timeout only; no overall deadline)
  await drainPagedStream(state, 'logCursor', { path: c => `/sessions/${id}/log?after=${c}&limit=500`, target: opts.targetCursors?.log, tolerate404: false, shouldStop, signal: opts.signal, consume: consumeJsonlPage(join(dir, 'http.jsonl'), !!b.guard) });

  // 2. Drain CDP log pages
  if (b.cdpFile) {
    await drainPagedStream(state, 'cdpCursor', { path: c => `/sessions/${id}/cdp-log?after=${c}&limit=500`, target: opts.targetCursors?.cdp, tolerate404: true, shouldStop, signal: opts.signal, consume: consumeJsonlPage(join(dir, 'cdp.jsonl'), !!b.guard) });
  }

  // 3. Drain Shots (write file -> idempotent append -> record published -> advance cursor; one 120-shot cap)
  if (opts.targetCursors || b.hasShots !== false) {
    const shotsDone = () => state.shotState.published.length >= MAX_SHOTS || isInstanceClosed(inst);
    if (!shotsDone()) {
      await drainPagedStream(state, 'shotCursor', {
        path: c => `/sessions/${id}/shots?after=${c}`, target: opts.targetCursors?.shot, tolerate404: true, shouldStop: () => shouldStop() || shotsDone(), signal: opts.signal,
        consume: (resp, cursor) => {
          const items: any[] = Array.isArray(resp?.items) ? resp.items : [];
          let changed = false;
          const nextPublished = [...state.shotState.published];
          let nextDropped = state.shotState.droppedShots;
          let nextCursor = state.shotState.cursor ?? 0;
          const addedSeqs: number[] = [];
          const closedNow = isInstanceClosed(inst);
          for (const item of items) {
            if (typeof item?.seq !== 'number' || typeof item?.jpeg !== 'string') continue;
            if (seenShotSeqs.has(item.seq) || item.seq <= cursor) { if (item.seq > cursor) cursor = item.seq; continue; }
            const trigger = typeof item.trigger === 'string' ? item.trigger : undefined;
            if (nextPublished.length < MAX_SHOTS && !closedNow) {
              const buf = Buffer.from(item.jpeg, 'base64'), rel = v2ShotRelPath(b, item.seq);
              const meta: ShotManifestItem = {
                seq: item.seq, at: typeof item.at === 'string' ? item.at : new Date().toISOString(), url: typeof item.url === 'string' ? item.url : '',
                ...(trigger && { trigger }), ...(typeof item.httpCursor === 'number' && { httpCursor: item.httpCursor }), ...(typeof item.cdpCursor === 'number' && { cdpCursor: item.cdpCursor }),
                file: rel, sha256: sha256Hex(buf),
              };
              writeBrowserArtifact(inst.dir, rel, buf);
              if (!loggedShots.has(item.seq)) {
                inst.append('server', 'shot', { run: b.run, site: b.site, file: rel, sessionId: id, shotSeq: item.seq, capturedAt: meta.at, ...(trigger && { trigger }) });
                loggedShots.add(item.seq);
              }
              nextPublished.push(meta);
              addedSeqs.push(item.seq);
            } else {
              nextDropped++;
            }
            cursor = item.seq;
            nextCursor = Math.max(nextCursor, item.seq);
            changed = true;
          }
          if (typeof resp?.nextSeq === 'number' && resp.nextSeq > cursor) {
            cursor = resp.nextSeq;
            nextCursor = Math.max(nextCursor, resp.nextSeq);
            changed = true;
          }
          if (changed) {
            const nextShotState: ShotSpoolState = { published: nextPublished, droppedShots: nextDropped, cursor: nextCursor };
            writeShotSpool(id, nextShotState);
            state.shotState = nextShotState;
            for (const seq of addedSeqs) seenShotSeqs.add(seq);
          }
          return { cursor, count: items.length };
        },
      });
    }
    if (!shouldStop() && shotsDone() && opts.targetCursors) {
      const nextCursor = Math.max(state.shotCursor, state.shotState.cursor ?? 0, opts.targetCursors.shot);
      if (nextCursor > (state.shotState.cursor ?? 0) || nextCursor > state.shotCursor) {
        const nextShotState: ShotSpoolState = {
          published: state.shotState.published,
          droppedShots: state.shotState.droppedShots,
          cursor: nextCursor,
        };
        writeShotSpool(id, nextShotState);
        state.shotState = nextShotState;
        state.shotCursor = nextCursor;
      }
    }
  }

  if (opts.targetCursors && !shouldStop()) {
    if (state.logCursor < opts.targetCursors.log || (Boolean(b.cdpFile) && state.cdpCursor < opts.targetCursors.cdp) || state.shotCursor < opts.targetCursors.shot) {
      throw new HttpError(502, `incomplete browser audit drain for ${id}: log ${state.logCursor}/${opts.targetCursors.log}, cdp ${state.cdpCursor}/${opts.targetCursors.cdp}, shot ${state.shotCursor}/${opts.targetCursors.shot}`);
    }
  }
}

function writebackLoginState(inst: Instance, b: Opened, state: unknown) {
  let login: Login | undefined;
  let w: CatalogWebsite | undefined;
  if (b.writeback && !b.manual) try {
    const lent = use(inst, b.run, `web:${b.site}`);
    const catalogId = loginSiteId(lent.login);
    const cat = getCatalogSite(catalogId);
    if (
      lent.email === b.email &&
      approved(b.site, b.email, tree().series[inst.seriesId]?.workspace, lent.login) &&
      cat &&
      cat.status === 'active' &&
      cat.writeback === true &&
      !isHostDisallowed(new URL(cat.url).hostname) &&
      b.generation === (cat.generation ?? 0) &&
      (!b.guard || (b.siteId === catalogId && loginGeneration(lent.login) === b.loginGeneration && hasGuardMode(b.email, catalogId, b.guard)))
    ) {
      login = lent.login;
      w = cat;
    }
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
  }
  if (login && state && w && !login.expired && login.since === b.since) {
    const { state: merged, hadWithheld, prevUsable } = mergeWritebackState(b.email, login.id, w, state, b.disallow, b.hardExcept);
    const freshRawUsable = hasUsableBrowserState(state);
    const mergedUsable = hasUsableBrowserState(merged);
    // S2-07: Never let an empty raw browser snapshot overwrite a non-empty seal when policy filtering hid loaded state.
    if (!freshRawUsable && b.loadedEmptyUnderPolicy && prevUsable && !mergedUsable) return;
    if (!freshRawUsable || mergedUsable || hadWithheld) saveLogin(b.email, login, JSON.stringify(merged));
  }
}

const MAX_STAGE2_JUDGMENTS_PER_SESSION = 64;
const MAX_WRITES_PER_WINDOW = 16;
const MAX_DRILLDOWN_PER_WINDOW = 8;
const MAX_STAGE2_IMAGE_BYTES = 512 * 1024;
const MAX_BROWSER_JUDGE_WORKERS = 2;
const MAX_BROWSER_JUDGE_QUEUE = 64;
type BrowserJudgeJob = { instId: string; sessionId: string; instRef?: Instance; decide?: BrowserDecide };
const browserJudgeQueue: BrowserJudgeJob[] = [];
const browserJudgeQueuedKeys = new Set<string>();
const browserJudgeFailedThisPass = new Set<string>();
const pendingBrowserJudgments = new Set<Promise<void>>();
let overflowRefillScheduled = false;

export async function drainBrowserJudgments(ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (pendingBrowserJudgments.size > 0 || browserJudgeQueue.length > 0 || overflowRefillScheduled || pendingResumeOverflow) {
    const rem = deadline - Date.now();
    if (rem <= 0) return;
    if (!pendingBrowserJudgments.size) {
      if (browserJudgeQueue.length > 0) {
        pumpBrowserJudgeQueue();
      } else if (overflowRefillScheduled || pendingResumeOverflow) {
        overflowRefillScheduled = false;
        pendingResumeOverflow = false;
        try { resumePendingBrowserJudgments({ skipBackedOff: true }); } catch {}
      }
      if (!pendingBrowserJudgments.size) return;
    }
    await Promise.race([Promise.allSettled([...pendingBrowserJudgments]), new Promise(ok => setTimeout(ok, rem))]);
  }
}

// Post-publish observe-only policy evaluation: reads the verified published http.jsonl (never mutating it,
// never comparing container vs server clocks), runs Stage 1 on every write, then groups escalated writes by their
// nearest cursor-aligned screenshot (`manifest.shots` via `httpCursor`), collapsing in-window duplicate writes with
// `count`, attaching the verified JPEG via `images`, and running bounded per-write drill-down on window `deny`.
// Writes `<id>.policy.json` sidecar beside `<manifestsDir>/<inst>/<id>.json`.
export async function judgeBrowserSession(
  inst: Instance,
  manifest: BrowserAuditManifest,
  opts: { decide?: BrowserDecide; deadlineMs?: number; task?: string } = {},
): Promise<BrowserPolicySidecar | undefined> {
  if (manifest.guard || isInstanceDeleted(inst) || !manifest.file || !manifest.artifacts[manifest.file]) return undefined;
  if (!SAFE_OPEN_ID_RE.test(inst.id) || !SAFE_OPEN_ID_RE.test(manifest.sessionId)) return undefined;
  const res = readVerifiedWorkspaceFile(inst.dir, manifest.file, manifest.artifacts[manifest.file], MAX_AUDIT_LOG_BYTES);
  if (res.status === 'io_error') throw res.error ?? new Error(`failed reading browser audit log ${manifest.file}`);
  if (res.status !== 'ok' || !res.buf) return undefined;

  const resolveBrowserDecide = () => opts.decide ?? resolveLiveExecPolicyDecider();
  const deadlineMs = () => opts.deadlineMs ?? liveStage2DeadlineMs();

  // Anchor authority context strictly to the run that opened this browser session, never crossing a later transfer/run.
  const runEntry = inst.log.findLast(e => e.op === 'run' && e.run === manifest.run);
  const runAuth = runEntry?.authority as { epoch?: number; owner?: string; workspace?: string; autonomous?: boolean } | undefined;
  let uptoSeq: number | undefined;
  if (runEntry) {
    uptoSeq = runEntry.seq;
    for (const e of inst.log) {
      if (e.seq <= runEntry.seq) continue;
      if (e.op === 'authority' || e.op === 'duplicate' || e.op === 'run') break;
      if (e.op === 'done' && e.run === manifest.run) break;
      uptoSeq = e.seq;
    }
  }

  const sidecar: BrowserPolicySidecar = {
    version: 1,
    sessionId: manifest.sessionId,
    inst: inst.id,
    run: manifest.run,
    site: manifest.site,
    evaluatedAt: new Date().toISOString(),
    mode: 'observe',
    totalWrites: 0,
    allow: 0,
    deny: 0,
    escalate: 0,
    flagged: [],
    decisions: {},
  };

  let anyEvaluated = false;
  let stage2Calls = 0;
  let exactCostTotal = 0;
  let estCostTotal = 0;
  let hasExactCost = false;
  let hasEstCost = false;

  const flushBrowserStage2Costs = () => {
    if (!manifest.email || !(manifest.run > 0)) return;
    if (hasExactCost && exactCostTotal > 0) {
      recordStage2Cost(inst, { cost: +exactCostTotal.toFixed(9) }, { run: manifest.run, person: manifest.email });
    }
    if (hasEstCost) {
      recordStage2Cost(inst, { cost: +estCostTotal.toFixed(9), estimated: true }, { run: manifest.run, person: manifest.email });
    }
  };

  type EvaluatedWrite = {
    entry: Entry;
    safe: SafeRequestProjection;
    compact: CompactPolicyDecision & { stage2?: BrowserDecideVerdict };
    projHash: string;
    bodyPreview?: string;
    hardenedProducer: boolean;
  };
  type WriteGroup = {
    key: string;
    members: EvaluatedWrite[];
    write: BrowserWindowWrite;
  };

  const shots = [...(manifest.shots ?? [])].sort((a, b) => a.seq - b.seq);
  const nonZeroShots = shots.filter(s => typeof s.httpCursor === 'number' && s.httpCursor > 0);
  const shotPool = nonZeroShots.length ? nonZeroShots : shots;
  const nearestShotFor = (entryN: number | undefined): ShotManifestItem | undefined => {
    if (!shotPool.length) return undefined;
    if (typeof entryN !== 'number') return shotPool[0];
    let before: ShotManifestItem | undefined;
    let after: ShotManifestItem | undefined;
    for (const s of shotPool) {
      if (typeof s.httpCursor !== 'number') continue;
      if (s.httpCursor >= entryN) {
        after = s;
        break;
      }
      before = s;
    }
    return after ?? before ?? shotPool[0];
  };

  const shotImageCache = new Map<number, DecideImage | null>();
  const loadShotImage = (shot: ShotManifestItem | undefined): DecideImage | undefined => {
    if (!shot) return undefined;
    if (shotImageCache.has(shot.seq)) return shotImageCache.get(shot.seq) ?? undefined;
    const expected = manifest.artifacts[shot.file] ?? shot.sha256;
    if (!expected) {
      shotImageCache.set(shot.seq, null);
      return undefined;
    }
    const imgRes = readVerifiedWorkspaceFile(inst.dir, shot.file, expected, MAX_AUDIT_SHOT_BYTES);
    if (imgRes.status !== 'ok' || !imgRes.buf || imgRes.buf.length > MAX_STAGE2_IMAGE_BYTES) {
      shotImageCache.set(shot.seq, null);
      return undefined;
    }
    const img: DecideImage = { mimeType: 'image/jpeg', base64: imgRes.buf.toString('base64') };
    shotImageCache.set(shot.seq, img);
    return img;
  };

  const recordCostOf = (verdict: BrowserDecideVerdict) => {
    const cost = typeof verdict.cost === 'number' && Number.isFinite(verdict.cost) && verdict.cost >= 0 ? verdict.cost : 0;
    if (verdict.estimated === true) {
      estCostTotal += cost;
      hasEstCost = true;
    } else if (cost > 0) {
      exactCostTotal += cost;
      hasExactCost = true;
    }
  };

  const runWindowDecide = async (
    rep: EvaluatedWrite,
    writes: BrowserWindowWrite[],
    shot: ShotManifestItem | undefined,
    images: DecideImage[] | undefined,
    task: string,
    authority: ReturnType<typeof buildRunAuthorityAndTask>['authority'],
  ): Promise<{ verdict: BrowserDecideVerdict; failed: boolean } | undefined> => {
    if (isInstanceDeleted(inst) || stage2Calls >= MAX_STAGE2_JUDGMENTS_PER_SESSION) return undefined;
    if (authority.incomplete) return { verdict: { action: 'deny', reason: 'authority_incomplete' }, failed: true };
    stage2Calls++;
    let failed = false;
    const verdict = await withStage2Slot(async () => {
      if (isInstanceDeleted(inst)) return undefined;
      const liveDecide = resolveBrowserDecide();
      if (!liveDecide) return undefined;
      return liveDecide(
        {
          decisionId: rep.compact.decisionId,
          ruleId: rep.compact.ruleId,
          stage1Action: rep.compact.action,
          projHash: rep.projHash,
          task,
          authority,
          window: {
            site: manifest.site,
            ...(shot && { shotSeq: shot.seq, pageUrl: shot.url, ...(shot.trigger && { trigger: shot.trigger }) }),
            writes,
          },
          ...(images && { images }),
        },
        AbortSignal.timeout(images?.length ? Math.max(deadlineMs(), 15_000) : deadlineMs()),
      );
    }, 'browser').catch(err => {
      const reason = sanitizeStage2Error(err);
      console.error(`browser stage2 verdict failed (${manifest.sessionId}/${rep.compact.decisionId}):`, reason);
      failed = true;
      return { action: 'deny' as const, reason };
    });
    if (isInstanceDeleted(inst) || !verdict) return undefined;
    if (!failed) recordCostOf(verdict);
    return { verdict: shot && images ? { ...verdict, shotSeq: shot.seq } : verdict, failed };
  };

  try {
    const rawEntries: Entry[] = [];
    for (const line of res.buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') rawEntries.push(parsed);
      } catch {}
    }

    const evaluated: EvaluatedWrite[] = [];
    for (const entry of mergeHttpEntries(rawEntries) as Entry[]) {
      if (isInstanceDeleted(inst)) return undefined;
      if (entry.live || entry.liveAtEnd) continue;
      const isV2 = entry.descV === 1 && Array.isArray(entry.actions) && typeof entry.completeness === 'object';
      const isWrite = entry.isWrite === true || !SAFE_METHODS.has(String(entry.method ?? 'GET').toUpperCase());
      if (!isV2 || !isWrite || entry.blocked) continue;

      const safe = entry as unknown as SafeRequestProjection;
      const projHash = computeProjectionHash(safe);
      const decision = stage1(safe, { mode: 'observe' });
      const compact: CompactPolicyDecision & { stage2?: BrowserDecideVerdict } = compactDecision({ ...decision, projHash });
      const hardenedProducer =
        typeof entry.redactV === 'number' && entry.redactV >= REDACT_V &&
        typeof entry.extractorV === 'number' && entry.extractorV >= EXTRACTOR_V;
      const bodyPreview = typeof entry.bodyPreview === 'string' && entry.bodyPreview.length > 0 ? entry.bodyPreview : undefined;

      anyEvaluated = true;
      sidecar.totalWrites++;
      if (compact.action === 'allow') sidecar.allow++;
      else if (compact.action === 'deny') sidecar.deny++;
      else if (compact.action === 'escalate') sidecar.escalate++;

      if (typeof entry.n === 'number') sidecar.decisions[String(entry.n)] = compact;
      evaluated.push({ entry, safe, compact, projHash, bodyPreview, hardenedProducer });
    }

    const escalated = evaluated.filter(w => w.compact.action === 'escalate' && w.hardenedProducer);
    if (resolveBrowserDecide() && escalated.length > 0) {
      const { authority, task } = buildRunAuthorityAndTask(inst, {
        owner: runAuth?.owner ?? manifest.email ?? '',
        uptoSeq,
        epoch: runAuth?.epoch,
        autonomous: runAuth?.autonomous,
        run: manifest.run,
        site: manifest.site,
        taskOverride: opts.task,
      });

      sidecar.evidence = evidence(authority);
      // Group escalated writes by nearest screenshot (preserving chronological window order).
      const windows: Array<{ shot: ShotManifestItem | undefined; items: EvaluatedWrite[] }> = [];
      const windowByShot = new Map<number, { shot: ShotManifestItem | undefined; items: EvaluatedWrite[] }>();
      for (const item of escalated) {
        const shot = nearestShotFor(typeof item.entry.n === 'number' ? item.entry.n : undefined);
        const key = shot?.seq ?? 0;
        let win = windowByShot.get(key);
        if (!win) {
          win = { shot, items: [] };
          windowByShot.set(key, win);
          windows.push(win);
        }
        win.items.push(item);
      }

      const wantImages = Boolean(opts.decide || liveStage2SupportsImages());
      for (const win of windows) {
        if (isInstanceDeleted(inst)) return undefined;
        if (stage2Calls >= MAX_STAGE2_JUDGMENTS_PER_SESSION) break;
        const shotImg = wantImages ? loadShotImage(win.shot) : undefined;
        const images = shotImg ? [shotImg] : undefined;

        // Deduplicate identical (projHash, bodyPreview, completeness, hasBody) writes within the same screenshot window.
        const groups: WriteGroup[] = [];
        const groupByKey = new Map<string, WriteGroup>();
        for (const item of win.items) {
          const prevHash = item.bodyPreview ? sha256Hex(Buffer.from(item.bodyPreview, 'utf8')).slice(0, 16) : '';
          const comp = item.safe.completeness;
          const compKey = `${comp.transport}|${comp.decode}|${comp.extract}|${(comp.reasons ?? []).join(',')}`;
          const hasBody = (item.safe.prefixBytes ?? 0) > 0 ? '1' : '0';
          const gKey = `${item.projHash}\0${prevHash}\0${compKey}\0${hasBody}`;
          let g = groupByKey.get(gKey);
          if (!g) {
            g = {
              key: gKey,
              members: [],
              write: {
                method: item.safe.method,
                effectiveMethod: item.safe.effectiveMethod,
                url: item.safe.url,
                path: item.safe.path,
                ...(item.safe.reqType && { reqType: item.safe.reqType }),
                count: 0,
                ...(item.bodyPreview !== undefined && { bodyPreview: item.bodyPreview }),
                completeness: item.safe.completeness,
                ...(item.safe.dupKeys && { dupKeys: true as const }),
              },
            };
            groupByKey.set(gKey, g);
            groups.push(g);
          }
          g.members.push(item);
          g.write.count = g.members.length;
        }

        let drilled = 0;
        for (let offset = 0; offset < groups.length; offset += MAX_WRITES_PER_WINDOW) {
          if (isInstanceDeleted(inst)) return undefined;
          if (stage2Calls >= MAX_STAGE2_JUDGMENTS_PER_SESSION) break;
          const batch = groups.slice(offset, offset + MAX_WRITES_PER_WINDOW);
          const batchRes = await runWindowDecide(batch[0].members[0], batch.map(g => g.write), win.shot, images, task, authority);
          if (isInstanceDeleted(inst)) return undefined;
          if (!batchRes) break;

          if (batchRes.verdict.action === 'allow' || batchRes.failed || batch.length === 1) {
            for (const g of batch) {
              for (const m of g.members) m.compact.stage2 = batchRes.verdict;
            }
          } else {
            // Bounded per-group drill-down on window deny to isolate the offending write(s) from innocent chrome in the same window.
            for (const g of batch) {
              if (drilled < MAX_DRILLDOWN_PER_WINDOW && stage2Calls < MAX_STAGE2_JUDGMENTS_PER_SESSION) {
                drilled++;
                const subRes = await runWindowDecide(g.members[0], [g.write], win.shot, images, task, authority);
                if (isInstanceDeleted(inst)) return undefined;
                const v = subRes?.verdict ?? batchRes.verdict;
                for (const m of g.members) m.compact.stage2 = v;
              } else {
                for (const m of g.members) m.compact.stage2 = batchRes.verdict;
              }
            }
          }
        }
      }
    }

    for (const { entry, compact } of evaluated) {
      if ((compact.action === 'deny' || compact.stage2?.action === 'deny') && sidecar.flagged.length < 32) {
        const op = Array.isArray(entry.actions) && (entry.actions as any[])[0]?.op
          ? String((entry.actions as any[])[0].op)
          : String(entry.effectiveMethod ?? entry.method);
        sidecar.flagged.push({
          n: entry.n,
          op,
          decisionId: compact.decisionId,
          ruleId: compact.ruleId,
          action: compact.action,
          ...(compact.stage2 && { stage2: compact.stage2 }),
        });
      }
    }
  } finally {
    flushBrowserStage2Costs();
  }

  if (isInstanceDeleted(inst)) return undefined;
  if (anyEvaluated) {
    mkdirSync(instManifestDir(inst.id), { recursive: true, mode: 0o700 });
    replaceFile(policySidecarPathOf(inst.id, manifest.sessionId), JSON.stringify(sidecar, null, 1));
  }
  rmSync(policyPendingPathOf(inst.id, manifest.sessionId), { force: true });
  return anyEvaluated ? sidecar : undefined;
}

type RemoteDisposition = 'live' | 'gone' | 'reclaimed';
type SealResult = { state: unknown; sealCursors?: { log: number; cdp: number; shot: number }; baseGaps: SealGaps; sealedAt: string; remote: RemoteDisposition; failureReason?: 'seal_failed' | 'drain_failed' };
type SpoolInit = { drainState: DrainState; httpAnomalies: number; cdpAnomalies: number; shotAnomalies: number };

function gapsOf(f: { base: SealGaps; remoteGone: boolean; failureReason?: 'seal_failed' | 'drain_failed'; spoolAnomalies: number; droppedShots: number; incompleteDrain: boolean }): SealGaps {
  const ackGap = f.base.ackGap ?? f.failureReason ?? (f.incompleteDrain ? (f.remoteGone ? 'remote_gone_before_drain' : 'drain_incomplete') : undefined);
  const spoolAnomalies = (f.base.spoolAnomalies ?? 0) + f.spoolAnomalies;
  const remoteGone = f.base.remoteGone || f.remoteGone;
  return {
    droppedGets: f.base.droppedGets, droppedCdp: f.base.droppedCdp, droppedShots: f.droppedShots, refusedFull: f.base.refusedFull,
    ...(spoolAnomalies > 0 && { spoolAnomalies }), ...(remoteGone && { remoteGone: true }), ...(ackGap !== undefined && { ackGap }),
  };
}

function forgetSession(id: string) {
  if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
  const all = journal();
  delete all[id];
  setJournal(all);
  notifyAuditWaiters();
}

function scheduleOverflowRefill() {
  if (overflowRefillScheduled || !pendingResumeOverflow) return;
  overflowRefillScheduled = true;
  setImmediate(() => {
    overflowRefillScheduled = false;
    if (!pendingResumeOverflow) return;
    pendingResumeOverflow = false;
    try { resumePendingBrowserJudgments({ skipBackedOff: true }); } catch (e) {
      pendingResumeError = true;
      notifyRecoveryRetry();
      console.error('resuming overflowed browser judgments:', e);
    }
  });
}

function pumpBrowserJudgeQueue() {
  while (pendingBrowserJudgments.size < MAX_BROWSER_JUDGE_WORKERS && browserJudgeQueue.length > 0) {
    const job = browserJudgeQueue.shift()!;
    const key = `${job.instId}\0${job.sessionId}`;
    const jp = (async () => {
      let inst: Instance;
      try { inst = instance(job.instId); }
      catch (e) {
        if (e instanceof HttpError && e.status === 404 && job.instRef) inst = job.instRef;
        else {
          if (!(e instanceof HttpError && e.status === 404)) {
            browserJudgeFailedThisPass.add(key);
            pendingResumeError = true;
            notifyRecoveryRetry();
            console.error(`resolving instance ${job.instId} for browser session ${job.sessionId}:`, e);
          }
          return;
        }
      }
      if (isInstanceDeleted(inst)) {
        browserJudgeFailedThisPass.delete(key);
        try { rmSync(policyPendingPathOf(inst.id, job.sessionId), { force: true }); } catch {}
        return;
      }
      if (readPolicySidecar(inst.id, job.sessionId)) {
        browserJudgeFailedThisPass.delete(key);
        try { rmSync(policyPendingPathOf(inst.id, job.sessionId), { force: true }); } catch {}
        return;
      }
      let manifest: BrowserAuditManifest | undefined;
      try {
        manifest = loadAuditManifest(inst, job.sessionId);
      } catch (e) {
        if (e instanceof HttpError && (e.status === 404 || e.status === 400)) {
          browserJudgeFailedThisPass.delete(key);
          try { rmSync(policyPendingPathOf(inst.id, job.sessionId), { force: true }); } catch {}
        } else {
          browserJudgeFailedThisPass.add(key);
          pendingResumeError = true;
          notifyRecoveryRetry();
          console.error(`loading browser audit manifest ${job.sessionId} for ${inst.id}:`, e);
        }
        return;
      }
      if (manifest.guard) {
        browserJudgeFailedThisPass.delete(key);
        rmSync(policyPendingPathOf(inst.id, job.sessionId), { force: true });
        return;
      }
      await judgeBrowserSession(inst, manifest, { decide: job.decide });
      if (existsSync(policyPendingPathOf(inst.id, job.sessionId))) {
        // Missing/tampered audit left marker unresolved; defer for this refill pass so healthy overflow jobs still run.
        browserJudgeFailedThisPass.add(key);
      } else {
        browserJudgeFailedThisPass.delete(key);
      }
    })()
      .catch(e => {
        browserJudgeFailedThisPass.add(key);
        pendingResumeError = true;
        notifyRecoveryRetry();
        console.error(`judging browser session ${job.sessionId}:`, e);
      })
      .finally(() => {
        browserJudgeQueuedKeys.delete(key);
        pendingBrowserJudgments.delete(jp);
        pumpBrowserJudgeQueue();
        if (pendingResumeOverflow && (browserJudgeQueue.length <= Math.floor(MAX_BROWSER_JUDGE_QUEUE / 2) || pendingBrowserJudgments.size === 0)) {
          scheduleOverflowRefill();
        }
      });
    pendingBrowserJudgments.add(jp);
  }
}

function ensurePolicySidecar(inst: Instance, id: string, _manifest?: BrowserAuditManifest, decide?: BrowserDecide, skipBackedOff = false): boolean {
  if (isInstanceDeleted(inst)) return false;
  if (!SAFE_OPEN_ID_RE.test(inst.id) || !SAFE_OPEN_ID_RE.test(id)) return false;
  if (readPolicySidecar(inst.id, id)) {
    try { rmSync(policyPendingPathOf(inst.id, id), { force: true }); } catch {}
    return false;
  }
  const key = `${inst.id}\0${id}`;
  if (browserJudgeQueuedKeys.has(key)) return false;
  if (skipBackedOff && browserJudgeFailedThisPass.has(key)) return false;
  if (browserJudgeQueue.length >= MAX_BROWSER_JUDGE_QUEUE) {
    pendingResumeOverflow = true;
    return false;
  }
  let registered = false;
  try { instance(inst.id); registered = true; } catch {}
  browserJudgeQueuedKeys.add(key);
  browserJudgeQueue.push({ instId: inst.id, sessionId: id, ...(!registered && { instRef: inst }), decide });
  pumpBrowserJudgeQueue();
  return true;
}

export function resumePendingBrowserJudgments(opts?: { skipBackedOff?: boolean }): number {
  const skipBackedOff = opts?.skipBackedOff === true;
  if (!skipBackedOff) browserJudgeFailedThisPass.clear();
  const root = manifestRoot();
  let dirEntries;
  try {
    dirEntries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (!skipBackedOff) pendingResumeError = false;
      return 0;
    }
    pendingResumeError = true;
    notifyRecoveryRetry();
    console.error(`scanning browser manifests in ${root}:`, e);
    return 0;
  }
  let resumed = 0;
  let hadError = false;
  let overflowed = false;
  if (!skipBackedOff) pendingResumeError = false;
  for (const dirEntry of dirEntries) {
    if (!dirEntry.isDirectory() || !SAFE_OPEN_ID_RE.test(dirEntry.name)) continue;
    const instId = dirEntry.name;
    let inst: Instance;
    try { inst = instance(instId); }
    catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) {
        hadError = true;
        console.error(`loading instance ${instId} for browser judgment recovery:`, e);
      }
      continue;
    }
    if (isInstanceDeleted(inst)) continue;
    const dir = instManifestDir(instId);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        hadError = true;
        console.error(`listing browser manifests in ${dir}:`, e);
      }
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.policy.pending')) continue;
      const sessionId = file.slice(0, -'.policy.pending'.length);
      if (!SAFE_OPEN_ID_RE.test(sessionId)) continue;
      if (readPolicySidecar(instId, sessionId)) {
        try { rmSync(join(dir, file), { force: true }); } catch (e) {
          hadError = true;
          console.error(`removing completed browser policy marker ${join(dir, file)}:`, e);
        }
        continue;
      }
      if (ensurePolicySidecar(inst, sessionId, undefined, undefined, skipBackedOff)) {
        resumed++;
      } else if (browserJudgeQueue.length >= MAX_BROWSER_JUDGE_QUEUE) {
        const key = `${inst.id}\0${sessionId}`;
        if (!browserJudgeQueuedKeys.has(key) && !(skipBackedOff && browserJudgeFailedThisPass.has(key))) {
          overflowed = true;
        }
      }
    }
  }
  if (hadError) {
    pendingResumeError = true;
    notifyRecoveryRetry();
  }
  if (overflowed) pendingResumeOverflow = true;
  return resumed;
}

function loadSpool(id: string, guarded: boolean): SpoolInit {
  const dir = spoolDirOf(id), http = repairJsonlStream(join(dir, 'http.jsonl'), guarded), cdp = repairJsonlStream(join(dir, 'cdp.jsonl'), guarded), shots = readShotSpool(id);
  return {
    drainState: { logCursor: http.maxCursor, cdpCursor: cdp.maxCursor, shotCursor: Math.max(shots.state.cursor ?? 0, ...shots.state.published.map(s => s.seq)), shotState: shots.state },
    httpAnomalies: http.anomalies,
    cdpAnomalies: cdp.anomalies,
    shotAnomalies: shots.anomalies,
  };
}

async function sealAndDrain(id: string, b: Opened, inst: Instance, drainState: DrainState, remoteAvailable: boolean, lease?: WritebackLease): Promise<SealResult> {
  let state: unknown = null, sealCursors = b.sealCursors, sealedAt = b.sealedAt ?? new Date().toISOString();
  let baseGaps: SealGaps = { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0, ...b.sealGaps };
  if (!remoteAvailable) return { state, sealCursors, baseGaps, sealedAt, remote: 'gone' };

  const attempts = FINALIZE_ATTEMPTS(), backoffMs = FINALIZE_BACKOFF_MS();

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0 && backoffMs > 0) await new Promise(r => setTimeout(r, backoffMs * (1 << (attempt - 1))));
    try {
      const snap = await browserJson('POST', `/sessions/${id}/seal`, {}, CLOSE_MS);
      if (!snap || snap.sealed !== true || !isSealCursor(snap.logCursor) || !isSealCursor(snap.cdpCursor) || !isSealCursor(snap.shotCursor)) {
        throw new HttpError(502, `malformed /seal response for session ${id}`);
      }
      state = snap.state ?? null;
      sealCursors = { log: snap.logCursor, cdp: snap.cdpCursor, shot: snap.shotCursor };
      const g = snap.gaps ?? {};
      baseGaps = { droppedGets: Number(g.droppedGets) || 0, droppedCdp: Number(g.droppedCdp) || 0, droppedShots: Number(g.droppedShots) || 0, refusedFull: Number(g.refusedFull) || 0 };
      if (b.guard && b.phase === 'sealed' && b.sealCursors) {
        const prev = b.sealCursors;
        if (prev.log !== sealCursors.log || prev.cdp !== sealCursors.cdp || prev.shot !== sealCursors.shot) {
          throw new HttpError(502, 'guarded browser seal changed during recovery');
        }
      } else {
        sealedAt = new Date().toISOString();
        Object.assign(b, { phase: 'sealed' as const, sealCursors, sealGaps: baseGaps, sealedAt });
        // Never write `state` to spool or journal!
        updateJournal(id, { phase: 'sealed', sealCursors, sealGaps: baseGaps, sealedAt });
      }
      // The browser is no longer live and can never write back. The journal still fences its instance until audit and ack.
      if (lease && leases.get(lease.key) === lease && hasConfirmedManualSeal(b)) {
        if (lease.owner === 'restart') releaseUnusedReapLease(lease);
        else lease.release();
      }
      await drainV2Streams(id, b, inst, drainState, { targetCursors: sealCursors });
      return { state, sealCursors, baseGaps, sealedAt, remote: 'live' };
    } catch (e) {
      if (!(e instanceof HttpError) || e.status === 500) throw e;
      if (sessionGone(e)) return { state, sealCursors, baseGaps, sealedAt, remote: 'gone' };
      if (attempt + 1 === attempts) {
        // Plain DELETE returns an unnumbered, reduced copy of the whole v5 log and destroys the original.
        if (b.guard) throw new HttpError(502, 'guarded browser audit still pending');
        console.error(`browser audit finalize failed after ${attempts} attempts for ${id}, publishing with gaps`, e);
        return { state, sealCursors, baseGaps, sealedAt, remote: 'live', failureReason: sealCursors ? 'drain_failed' : 'seal_failed' };
      }
    }
  }
  return { state, sealCursors, baseGaps, sealedAt, remote: 'live' };
}

async function salvageUnsealedDelete(id: string, drainState: DrainState, state: unknown, source?: () => boolean): Promise<{ state: unknown; remote: RemoteDisposition }> {
  try {
    const delRes: any = await browserJson('DELETE', `/sessions/${id}`, undefined, CLOSE_MS);
    if (delRes && typeof delRes === 'object') {
      if (state == null && delRes.state != null && (!source || source())) state = delRes.state;
      if (Array.isArray(delRes.log) && delRes.log.length) drainState.logCursor = appendSpoolEntries(join(spoolDirOf(id), 'http.jsonl'), delRes.log, drainState.logCursor);
    }
    return { state, remote: 'reclaimed' };
  } catch (e) {
    if (sessionGone(e)) return { state, remote: 'gone' };
    throw e;
  }
}

function publishAndWriteback(id: string, b: Opened, inst: Instance, sr: SealResult, spool: SpoolInit, source?: () => boolean, by = 'server'): BrowserAuditManifest | undefined {
  if (isInstanceDeleted(inst)) return undefined;
  const dir = spoolDirOf(id), httpSpool = repairJsonlStream(join(dir, 'http.jsonl'), !!b.guard), cdpSpool = repairJsonlStream(join(dir, 'cdp.jsonl'), !!b.guard);
  const shotState = spool.drainState.shotState, httpEntries = httpSpool.entries as Entry[], cdpRaw = cdpSpool.entries;

  // Never mutate http.jsonl; serialize verbatim from the drained v2 log and hash BEFORE exporting to inst.dir/browser/.
  const httpBytes = Buffer.from(httpEntries.map(e => JSON.stringify(e) + '\n').join(''), 'utf8');
  const cdpBytes = cdpRaw.length ? Buffer.from(cdpRaw.map(e => JSON.stringify(e) + '\n').join(''), 'utf8') : undefined;
  const allShots = [...shotState.published].sort((a, c) => a.seq - c.seq);
  const artifacts: Record<string, string> = { [b.file]: sha256Hex(httpBytes), ...(b.cdpFile && cdpBytes && { [b.cdpFile]: sha256Hex(cdpBytes) }) };
  for (const s of allShots) artifacts[s.file] = s.sha256;

  const finalCursors = { log: httpSpool.maxCursor, cdp: cdpSpool.maxCursor, shot: Math.max(shotState.cursor ?? 0, ...allShots.map(s => s.seq)) };
  const incompleteDrain = Boolean(sr.sealCursors && (finalCursors.log < sr.sealCursors.log || (b.cdpFile && finalCursors.cdp < sr.sealCursors.cdp) || finalCursors.shot < sr.sealCursors.shot));
  if (b.guard && sr.remote === 'live' && incompleteDrain) throw new HttpError(502, 'guarded browser audit still pending');
  // Don't warn of missing evidence for local damage repaired through the sealed last record.
  const unrepaired = (stream: ReturnType<typeof repairJsonlStream>, before: number, target?: number) =>
    b.guard && target === stream.maxCursor && target === stream.entries.length ? 0 : Math.max(before, stream.anomalies);
  const droppedShots = Math.max(0, Math.max(sr.sealCursors?.shot ?? 0, finalCursors.shot) - allShots.length);
  const manifest: BrowserAuditManifest = {
    version: 1, sessionId: id, openId: id, inst: inst.id, run: b.run, site: b.site, openIndex: b.openIndex ?? 1, email: b.email, file: b.file,
    ...(b.cdpFile && cdpBytes && { cdpFile: b.cdpFile }),
    descV: DESC_V, redactV: REDACT_V, extractorV: EXTRACTOR_V, sealedAt: sr.sealedAt, finalCursors,
    ...(b.guard && { guard: b.guard }),
    gaps: gapsOf({
      base: b.guard && !sr.sealCursors && sr.remote === 'gone' ? { ...sr.baseGaps, ackGap: 'remote_gone_before_seal' } : sr.baseGaps,
      remoteGone: sr.remote === 'gone',
      failureReason: sr.failureReason,
      spoolAnomalies: unrepaired(httpSpool, spool.httpAnomalies, sr.sealCursors?.log) + unrepaired(cdpSpool, spool.cdpAnomalies, sr.sealCursors?.cdp) + spool.shotAnomalies,
      droppedShots,
      incompleteDrain,
    }),
    artifacts, shots: allShots,
  };

  const instanceClosed = isInstanceClosed(inst);
  if (!instanceClosed) {
    mkdirSync(instManifestDir(inst.id), { recursive: true, mode: 0o700 });
    replaceFile(manifestPathOf(inst.id, id), JSON.stringify(manifest, null, 1));
    if (!b.guard) replaceFile(policyPendingPathOf(inst.id, id), '');
  }

  // Export to inst.dir and append audit entry. If local export throws, RETAIN journal + spool for reap()!
  if (sr.state != null && !b.writebackDone && !b.manual) {
    if (!source || source()) writebackLoginState(inst, b, sr.state);
    b.writebackDone = true;
    updateJournal(id, { writebackDone: true });
  }
  let publishedManifest: BrowserAuditManifest | undefined;
  if (!instanceClosed) {
    writeBrowserArtifact(inst.dir, b.file, httpBytes);
    if (b.cdpFile && cdpBytes) writeBrowserArtifact(inst.dir, b.cdpFile, cdpBytes);
    publishedManifest = manifest;

    const httpReqs = httpEntries.filter(e => e.rec !== '_summary' && e.rec !== 'http_end');
    const writes = httpReqs.filter(e => !e.blocked && (e.isWrite ?? !SAFE_METHODS.has(String(e.method ?? 'GET').toUpperCase()))).length;
    const blocked = httpReqs.filter(e => e.blocked).length;
    const hosts: Record<string, number> = Object.create(null);
    for (const h of httpReqs.filter(e => e.blocked === 'host not on the list').flatMap(e => URL.parse(e.url)?.hostname || [])) hosts[h] = (hosts[h] ?? 0) + 1;
    if (!logIndex(inst.log).browserSessions.get(id)?.some(e => e.op === 'browser' && !e.action)) {
      inst.append(by, 'browser', {
        run: b.run, site: b.site, sessionId: id, ...(b.email && { login: b.email }),
        requests: httpReqs.length, writes, blocked, ...(allShots.length > 0 && { shots: allShots.length }),
        file: b.file, ...(b.cdpFile && cdpBytes && { cdpFile: b.cdpFile }), ...(Object.keys(hosts).length && { hosts }),
      });
    }
  }

  b.phase = 'published';
  updateJournal(id, { phase: 'published' });
  notifyAuditWaiters();
  return publishedManifest;
}

export const isBrowserNotice = (e: Instance['log'][number]) => e.op === 'browser' &&
  (e.action === 'manual-ended' || e.action === 'manual-uncertain' || e.action === 'manual-cancelled' || e.action === 'audit-gap');

function guardedCloseNotice(inst: Instance, id: string, b: Opened, manifest?: BrowserAuditManifest) {
  if (isInstanceClosed(inst)) return;
  const events = logIndex(inst.log).browserSessions.get(id) ?? [];
  // Publication and remote acknowledgement can each outlive this process. The synced notice itself is
  // the receipt. A reservation without a recorded 101 is not evidence that the driver never connected.
  if (events.some(isBrowserNotice)) return;
  if (!manifest) {
    try { manifest = loadAuditManifest(inst, id); }
    catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
  }
  const g = manifest?.gaps;
  const gap = !g || g.ackGap || g.spoolAnomalies || g.droppedGets || g.droppedCdp || g.droppedShots || g.refusedFull;
  if (!b.manual && !gap) return;
  const confirmed = events.some(e => e.action === 'manual-drive');
  const handoff = !b.manual ? '' : confirmed ? ' Manual control ended.' : ' RF could not confirm whether manual control connected.';
  inst.append('server', 'browser', { run: b.run, site: b.site, sessionId: id, ...(b.manual && { driver: b.email }),
    action: !b.manual ? 'audit-gap' : confirmed ? 'manual-ended' : 'manual-uncertain',
    text: `The browser on ${b.site} closed.${handoff}${gap ? ' Its audit is incomplete.' : ''} Check current website state in a fresh guarded browser before retrying; edits or autosaves may already have taken effect.` }, { sync: true });
  changes.emit('browser-notice', inst);
}

async function ackRemoteAndForget(id: string, remote: RemoteDisposition, sealed: boolean, guarded = false) {
  if (remote === 'live') {
    try {
      const ack = await browserJson('DELETE', `/sessions/${id}${sealed || guarded ? '?sealed=1' : ''}`, undefined, CLOSE_MS);
      if (guarded && ack?.deleted !== true) throw new HttpError(502, 'guarded browser deletion not confirmed');
    } catch (e) { if (!sessionGone(e)) throw e; }
  }
  forgetSession(id);
}

async function finalizeV2Session(id: string, b: Opened, inst: Instance, source?: () => boolean, remoteAvailable = true, decide?: BrowserDecide, opts?: { by?: string; lease?: WritebackLease }) {
  if (isInstanceDeleted(inst)) {
    if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
    return ackRemoteAndForget(id, remoteAvailable ? 'live' : 'gone', b.phase === 'sealed' || b.phase === 'published');
  }

  let publishedManifest: BrowserAuditManifest | undefined;
  let remote: RemoteDisposition = remoteAvailable ? 'live' : 'gone';
  let sealed = Boolean(b.sealCursors);

  if (b.phase !== 'published') {
    const spool = loadSpool(id, !!b.guard);
    const sr = await sealAndDrain(id, b, inst, spool.drainState, remoteAvailable, opts?.lease);
    sealed = Boolean(sr.sealCursors);
    if (isInstanceDeleted(inst)) {
      if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
      return ackRemoteAndForget(id, sr.remote, sealed);
    }
    if (!sealed && sr.remote === 'live') {
      if (b.guard) throw new HttpError(502, 'guarded browser seal still pending');
      ({ state: sr.state, remote: sr.remote } = await salvageUnsealedDelete(id, spool.drainState, sr.state, source));
    }
    remote = sr.remote;
    if (isInstanceDeleted(inst)) {
      if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
      return ackRemoteAndForget(id, remote, sealed);
    }
    publishedManifest = publishAndWriteback(id, b, inst, sr, spool, source, opts?.by);
  } else if (!b.guard && !readPolicySidecar(inst.id, id)) {
    let hasManifest = false;
    try {
      statSync(manifestPathOf(inst.id, id));
      hasManifest = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
    }
    if (hasManifest) {
      mkdirSync(instManifestDir(inst.id), { recursive: true, mode: 0o700 });
      replaceFile(policyPendingPathOf(inst.id, id), '');
    }
  }

  if (b.guard) guardedCloseNotice(inst, id, b, publishedManifest);
  await ackRemoteAndForget(id, remote, sealed, !!b.guard);
  if (!b.guard) ensurePolicySidecar(inst, id, publishedManifest, decide);
}

// ---- Closed-Session Browser Audit Manifest Reader & Integrity Verifier ----

export function listBrowserAudits(instId: string): BrowserAuditManifest[] {
  if (!SAFE_OPEN_ID_RE.test(instId)) return [];
  const dir = instManifestDir(instId);
  if (!existsSync(dir)) return [];
  const out: BrowserAuditManifest[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name.endsWith('.policy.json')) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, name), 'utf8')) as BrowserAuditManifest;
      if (m && m.inst === instId) out.push(m);
    } catch {}
  }
  return out.sort((a, b) => a.run - b.run || a.site.localeCompare(b.site) || a.openIndex - b.openIndex);
}

const MAX_AUDIT_LOG_BYTES = 12 * 1024 * 1024;
const MAX_AUDIT_SHOT_BYTES = 10 * 1024 * 1024;

function readVerifiedWorkspaceFile(instDir: string, rel: string, expectedSha256: string, maxBytes: number, verifyOnly = false): { buf?: Buffer; status: 'ok' | 'missing' | 'tampered' | 'io_error'; error?: NodeJS.ErrnoException } {
  const { fd, retryableError } = openFileDetailed(instDir, rel);
  if (retryableError) return { status: 'io_error', error: retryableError };
  if (fd === undefined) return { status: 'missing' };
  try {
    // Enforce byte limit both before AND during reading so a concurrently growing file can never exhaust server memory.
    const st = fstatSync(fd);
    if (st.size > maxBytes) return { status: 'tampered' };
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    const scratch = verifyOnly ? Buffer.allocUnsafe(chunkSize) : undefined;
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const bufLen = Math.min(chunkSize, remaining);
      const chunk = scratch ? scratch.subarray(0, bufLen) : Buffer.allocUnsafe(bufLen);
      const n = readSync(fd, chunk, 0, bufLen, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { status: 'tampered' };
      const slice = n === chunk.length ? chunk : chunk.subarray(0, n);
      hash.update(slice);
      if (!verifyOnly) chunks.push(slice);
    }
    if (hash.digest('hex') !== expectedSha256) return { status: 'tampered' };
    return { ...(verifyOnly ? {} : { buf: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) }), status: 'ok' };
  } finally {
    closeSync(fd);
  }
}

function loadAuditManifest(inst: Instance, sessionId: string): BrowserAuditManifest {
  if (!SAFE_OPEN_ID_RE.test(sessionId) || !SAFE_OPEN_ID_RE.test(inst.id)) throw new HttpError(400, 'invalid session id');
  const mp = manifestPathOf(inst.id, sessionId);
  let raw: string;
  try {
    raw = readFileSync(mp, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') throw new HttpError(404, 'no browser audit manifest for that session');
    throw e;
  }
  const manifest = JSON.parse(raw) as BrowserAuditManifest;
  if (manifest.inst !== inst.id) throw new HttpError(404, 'no browser audit manifest for that session');
  return manifest;
}

function mergeHttpEntries(raw: any[]): any[] {
  const endsByRef = new Map<number, any>();
  for (const e of raw) {
    if (e && e.rec === 'http_end' && typeof e.ref === 'number') {
      const prev = endsByRef.get(e.ref);
      endsByRef.set(e.ref, prev?.liveAtEnd && !e.liveAtEnd ? { ...e, liveAtEnd: true } : e);
    }
  }
  const merged: any[] = [];
  for (const e of raw) {
    if (!e || e.rec === '_summary' || e.rec === 'http_end') continue;
    const end = typeof e.n === 'number' ? endsByRef.get(e.n) : undefined;
    if (!end) {
      merged.push(e);
      continue;
    }
    const next: any = {
      ...e,
      ...(end.error && !e.error ? { error: end.error } : {}),
      ...(end.incomplete ? { incomplete: true } : {}),
      ...(end.liveAtEnd ? { liveAtEnd: true } : {}),
      ...(typeof end.status === 'number' && end.status > 0 ? { status: end.status } : {}),
      ...(typeof end.reqBytes === 'number' ? { reqBytes: end.reqBytes } : {}),
      ...(typeof end.resBytes === 'number' ? { resBytes: end.resBytes } : {}),
      ...(typeof end.ms === 'number' ? { ms: end.ms } : {}),
      ...(end.policy && !e.policy ? { policy: end.policy } : {}),
      ...(end.guard && { guard: end.guard }),
      ...((end.guard || e.guard) && typeof end.dispatch === 'string' && { dispatch: end.dispatch }),
    };
    if (!end.incomplete) delete next.incomplete;
    merged.push(next);
  }
  return merged;
}

export function readBrowserAuditShot(inst: Instance, sessionId: string, seq: number): Buffer {
  const manifest = loadAuditManifest(inst, sessionId);
  const shot = manifest.shots.find(s => s.seq === seq);
  if (!shot) throw new HttpError(404, 'no such browser audit screenshot');
  const expected = manifest.artifacts[shot.file] ?? shot.sha256;
  const res = readVerifiedWorkspaceFile(inst.dir, shot.file, expected, MAX_AUDIT_SHOT_BYTES);
  if (res.status === 'io_error') throw new HttpError(500, 'failed reading browser audit screenshot');
  if (res.status === 'missing') throw new HttpError(404, 'screenshot file missing');
  if (res.status === 'tampered' || !res.buf) throw new HttpError(409, 'screenshot integrity check failed');
  return res.buf;
}

function readPolicySidecar(instId: string, sessionId: string): BrowserPolicySidecar | undefined {
  if (!SAFE_OPEN_ID_RE.test(instId) || !SAFE_OPEN_ID_RE.test(sessionId)) return undefined;
  const p = policySidecarPathOf(instId, sessionId);
  if (!existsSync(p)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BrowserPolicySidecar) : undefined;
  } catch {
    return undefined;
  }
}

export function readBrowserAudit(inst: Instance, sessionId: string, opts: { offset?: number; limit?: number } = {}) {
  const manifest = loadAuditManifest(inst, sessionId);
  const sidecar = manifest.guard ? undefined : readPolicySidecar(inst.id, sessionId);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.min(2000, Math.max(1, Math.floor(opts.limit ?? 500)));

  const tampered: string[] = [];
  const missing: string[] = [];
  let checked = 0;

  const parseNdjson = (buf?: Buffer) => {
    if (!buf) return [];
    const rows: any[] = [];
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
    return rows;
  };

  let httpEntries: any[] = [];
  if (manifest.file && manifest.artifacts[manifest.file]) {
    checked++;
    const res = readVerifiedWorkspaceFile(inst.dir, manifest.file, manifest.artifacts[manifest.file], MAX_AUDIT_LOG_BYTES);
    if (res.status === 'missing' || res.status === 'io_error') missing.push(manifest.file);
    else if (res.status === 'tampered') tampered.push(manifest.file);
    else httpEntries = mergeHttpEntries(parseNdjson(res.buf));
  }

  let cdpEntries: any[] = [];
  let cdpSummary: any;
  if (manifest.cdpFile && manifest.artifacts[manifest.cdpFile]) {
    checked++;
    const res = readVerifiedWorkspaceFile(inst.dir, manifest.cdpFile, manifest.artifacts[manifest.cdpFile], MAX_AUDIT_LOG_BYTES);
    if (res.status === 'missing' || res.status === 'io_error') missing.push(manifest.cdpFile);
    else if (res.status === 'tampered') tampered.push(manifest.cdpFile);
    else {
      const rawCdp = parseNdjson(res.buf);
      cdpSummary = rawCdp.findLast(c => c?.rec === '_tap.summary');
      cdpEntries = rawCdp.filter(c => c && c.rec !== '_tap.summary');
    }
  }

  // A shot is hashed as its image is fetched (readBrowserAuditShot), which refuses a tampered one; here it is only found.
  const shotBase = `/api/instances/${encodeURIComponent(inst.id)}/browser-audit?session=${encodeURIComponent(sessionId)}&shot=`;
  const shots = manifest.shots.map(s => {
    const fd = openFile(inst.dir, s.file);
    if (fd === undefined) missing.push(s.file);
    else closeSync(fd);
    return { ...s, ...(fd === undefined ? { integrity: 'missing' as const } : { imageUrl: `${shotBase}${s.seq}` }) };
  });

  const httpPage = httpEntries.slice(offset, offset + limit).map(e => {
    const dec = sidecar?.decisions && typeof e?.n === 'number' ? sidecar.decisions[String(e.n)] : undefined;
    return dec && !e.policy ? { ...e, policy: dec } : e;
  });

  return {
    manifest,
    ...(sidecar && { policy: sidecar }),
    integrity: {
      ok: tampered.length === 0 && missing.length === 0,
      checked,
      tampered,
      missing,
    },
    http: httpPage,
    httpTotal: httpEntries.length,
    cdp: cdpEntries.slice(offset, offset + limit),
    cdpTotal: cdpEntries.length,
    ...(cdpSummary && { cdpSummary }),
    offset,
    limit,
    hasMore: offset + limit < Math.max(httpEntries.length, cdpEntries.length),
    shots,
  };
}

function releaseUnusedReapLease(lease: WritebackLease) {
  // One restart lease may cover more than one journal row for this login.
  const rows = readView<Record<string, Opened>>('browsers.json', {});
  if (!Object.values(rows).some(b => `${b.email} ${b.site}` === lease.key && needsWritebackHold(b))) lease.release();
}

// As the server starts, before any browser of its own opens: asserts the browser service floor, then reconciles the union of
// .rf/browsers.json, .rf/browser-spool/, and remote GET /sessions, resuming v2 sessions idempotently from phase ('open' | 'sealed' | 'published')
// and closing leftover sign-in sessions cleanly.
export async function reap(opts?: { skipLive?: boolean }) {
  // Reserve pending writeback keys synchronously from the local journal BEFORE the first network await,
  // keeping them pinned across transient probe/reap retries so new runs cannot refresh and get rolled back.
  const preLeft = journal();
  const pendingKeys = new Set<string>();
  for (const [id, b] of Object.entries(preLeft)) {
    if (opts?.skipLive && liveSessions.has(id)) continue;
    if (isEntryInstanceDeletedOrMissing(b)) {
      if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
      continue;
    }
    if (needsWritebackHold(b)) {
      const key = `${b.email} ${b.site}`;
      pendingKeys.add(key);
      const lease = tryTakeLease(key, 'restart');
      if (lease) lease.closing = true;
    }
  }
  for (const lease of [...leases.values()]) {
    if (lease.owner === 'restart' && !pendingKeys.has(lease.key)) lease.release();
  }
  try {
    await probeCapabilities();
  } catch (e) {
    if (e instanceof BrowserIncompatibleError) releaseReapHolds();
    throw e;
  }
  const createsBefore = inFlightSessionCreates;
  const createEpochBefore = sessionCreateEpoch;
  const preRemoteJournalIds = new Set(Object.keys(journal()));
  const sessions: { id: string }[] = await browserJson('GET', '/sessions', undefined, 10_000);
  const createRaced = Boolean(opts?.skipLive && (createsBefore > 0 || inFlightSessionCreates > 0 || sessionCreateEpoch !== createEpochBefore));
  const remoteIds = new Set([...sessions.map(o => o.id), ...abandonedCreates]);
  const postRemoteJournal = journal();
  const left: Record<string, Opened> = {};
  let deferredConcurrent = false;
  for (const [id, b] of Object.entries(postRemoteJournal)) {
    if (opts?.skipLive && liveSessions.has(id)) continue;
    if (opts?.skipLive && !preRemoteJournalIds.has(id) && !remoteIds.has(id)) {
      deferredConcurrent = true;
      continue;
    }
    left[id] = b;
  }
  if (opts?.skipLive) {
    for (const id of liveSessions) remoteIds.delete(id);
    for (const id of [...remoteIds]) {
      if (!left[id] && (postRemoteJournal[id] || createRaced)) {
        remoteIds.delete(id);
        if (!postRemoteJournal[id]) deferredConcurrent = true;
      }
    }
  }
  const spoolIds = new Set<string>(existsSync(spoolRoot()) ? readdirSync(spoolRoot()).filter(n => SAFE_OPEN_ID_RE.test(n)) : []);

  let hadFailure = false;
  migrateBrowserManifests();
  resumePendingBrowserJudgments();
  if (hasPendingBrowserRecovery()) hadFailure = true;

  // Close and drop pre-v2 journal entries lacking `auditV2` without writing v2 phase fields that openStore() rejects.
  for (const [id, b] of Object.entries(left)) {
    if (!b.auditV2) {
      try {
        await ackRemoteAndForget(id, remoteIds.has(id) ? 'live' : 'gone', false);
      } catch (e) {
        hadFailure = true;
        console.error(`the browser service: legacy browser ${id} did not close cleanly`, e);
      }
      delete left[id];
      remoteIds.delete(id);
    }
  }

  // Clean up orphaned spool directories that have neither a journal entry nor a remote session.
  const currentJournal = journal();
  const journalIds = new Set(Object.keys(currentJournal));
  for (const sp of spoolIds) {
    if (opts?.skipLive && liveSessions.has(sp)) continue;
    if (!journalIds.has(sp) && !remoteIds.has(sp)) rmSync(spoolDirOf(sp), { recursive: true, force: true });
  }

  const unionIds = [...new Set([...remoteIds, ...Object.keys(left)])];
  const unkeyed: string[] = [];
  const byKey = new Map<string, string[]>();
  for (const id of unionIds) {
    const b = left[id];
    if (needsWritebackHold(b)) {
      const key = `${b.email} ${b.site}`;
      let list = byKey.get(key);
      if (!list) { list = []; byKey.set(key, list); }
      list.push(id);
    } else {
      unkeyed.push(id);
    }
  }

  const stillHeldKeys = new Set<string>(byKey.keys());
  for (const b of Object.values(currentJournal)) {
    if (needsWritebackHold(b)) stillHeldKeys.add(`${b.email} ${b.site}`);
  }
  for (const lease of [...leases.values()]) {
    if (lease.owner === 'restart' && !stillHeldKeys.has(lease.key)) lease.release();
  }

  const reapOne = async (id: string, lease?: WritebackLease) => {
    const b = left[id];
    try {
      if (b) {
        const latest = journal()[id];
        if (!latest) return;
        let inst: Instance | undefined;
        try { inst = instance(latest.inst); } catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
        if (!inst) {
          if (SAFE_OPEN_ID_RE.test(id)) rmSync(spoolDirOf(id), { recursive: true, force: true });
          await ackRemoteAndForget(id, remoteIds.has(id) ? 'live' : 'gone', latest.phase === 'sealed' || latest.phase === 'published');
        } else {
          try { await finalizeV2Session(id, latest, inst, undefined, remoteIds.has(id), undefined, { lease }); }
          catch (e) { if (!latest.guard) throw e; throw new Error('guarded browser recovery failed'); }
        }
      } else {
        if (opts?.skipLive && (liveSessions.has(id) || journal()[id])) return;
        try { await close(id); } catch (e) { if (!sessionGone(e)) throw e; }
        abandonedCreates.delete(id);
      }
    } catch (e) {
      hadFailure = true;
      console.error(`the browser service: browser ${id}, left open by a restart, did not close cleanly`, e);
    }
  };

  const tasksByInst = new Map<string, Promise<void>[]>();
  const trackInst = (id: string, p: Promise<void>) => {
    const instId = left[id]?.inst;
    if (!instId) return;
    let list = tasksByInst.get(instId);
    if (!list) tasksByInst.set(instId, list = []);
    list.push(p);
  };
  const tasks: Promise<void>[] = unkeyed.map(id => {
    const p = reapOne(id);
    trackInst(id, p);
    return p;
  });
  for (const [key, ids] of byKey) {
    const existing = leases.get(key);
    if (!opts?.skipLive && existing && existing.owner !== 'restart') existing.release();
    const cur = leases.get(key);
    const initialLease = cur?.owner === 'restart' ? cur : tryTakeLease(key, 'restart');
    if (initialLease) initialLease.closing = true;
    const doneById = new Map<string, PromiseWithResolvers<void>>();
    for (const id of ids) {
      const d = Promise.withResolvers<void>();
      doneById.set(id, d);
      trackInst(id, d.promise);
    }
    tasks.push((async () => {
      let lease = initialLease;
      while (!lease) {
        lease = tryTakeLease(key, 'restart');
        if (lease) { lease.closing = true; break; }
        const other = leases.get(key);
        if (other) await waitForLease(other);
      }
      try {
        for (const id of ids) {
          try { await reapOne(id, lease); }
          finally { doneById.get(id)!.resolve(); }
        }
      } finally {
        for (const d of doneById.values()) d.resolve();
        if (leases.get(key) === lease) releaseUnusedReapLease(lease);
      }
    })());
  }

  return {
    closed: Promise.all(tasks),
    closedFor: (instId: string): Promise<unknown> | undefined => {
      const list = tasksByInst.get(instId);
      return list ? Promise.all(list) : undefined;
    },
    failed: () => hadFailure || deferredConcurrent,
  };
}

let scheduleReapRetry: (() => void) | undefined;
let scheduleLocalRecoveryRetry: (() => void) | undefined;
function notifyRecoveryRetry() {
  scheduleReapRetry?.();
  scheduleLocalRecoveryRetry?.();
}
export function registerLocalRecoveryRetry(fn?: () => void) {
  scheduleLocalRecoveryRetry = fn;
}

export type BrowserReapHandle = {
  closed?: Promise<unknown>;
  closedFor?: (instId: string) => Promise<unknown> | undefined;
  pending: ReadonlySet<string>;
  stop(): void;
};

export async function startBrowserReap(): Promise<BrowserReapHandle> {
  browserCeilingVerified = false;
  browserIncompatibleMessage = undefined;
  const pending = pendingBrowserAuditInsts();
  let timer: NodeJS.Timeout | undefined, stopped = false, active = true, rerun = false;
  const baseMs = Math.max(10, Number(process.env.RF_REAP_RETRY_MS ?? 5_000));
  const maxMs = Math.max(baseMs, Number(process.env.RF_REAP_RETRY_MAX_MS ?? 5 * 60_000));
  const stopLoop = (releaseWaiters: boolean) => {
    if (scheduleReapRetry === triggerRetry) {
      scheduleReapRetry = undefined;
      reapLoopActive = false;
      if (releaseWaiters) notifyAuditWaiters(true);
    }
  };
  const retry = (attempt: number) => {
    if (stopped || !process.env.RF_BROWSER_URL) {
      stopLoop(true);
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped) return;
      active = true;
      rerun = false;
      let retryNext = false;
      try {
        const r = await reap({ skipLive: true });
        await r.closed;
        retryNext = r.failed();
      } catch (e) {
        if (e instanceof BrowserIncompatibleError) {
          releaseReapHolds();
          stopLoop(true);
          console.error('the browser service is incompatible; stopping reap retries:', e.message);
          return;
        }
        console.error('the browser service: startup reap retry failed', e);
        retryNext = true;
      } finally {
        active = false;
        notifyAuditWaiters();
      }
      if (stopped) return;
      if (retryNext) { rerun = false; retry(attempt + 1); }
      else if (rerun) { rerun = false; retry(1); }
    }, Math.min(maxMs, baseMs * (1 << Math.min(attempt - 1, 10))));
    timer.unref();
  };
  const triggerRetry = () => {
    if (stopped) return;
    if (active) { rerun = true; return; }
    if (timer) return;
    retry(1);
  };
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    stopLoop(true);
    releaseReapHolds();
  };
  scheduleReapRetry = triggerRetry;
  reapLoopActive = true;
  try {
    const r = await reap();
    const done = r.closed.finally(() => {
      active = false;
      notifyAuditWaiters();
      if (stopped) return;
      if (r.failed() || rerun) { rerun = false; retry(1); }
    });
    return { closed: done, closedFor: r.closedFor, pending, stop };
  } catch (e) {
    active = false;
    if (e instanceof BrowserIncompatibleError) {
      stopLoop(true);
      throw e;
    }
    console.error('the browser service: browsers a restart left open are still open', e);
    rerun = false;
    retry(1);
    return { pending, stop };
  }
}

const hasGuardMode = (email: string, catalogId: string, mode: GuardMode) => {
  try { return guardMode(email, catalogId) === mode; } catch { return false; }
};

// Watch only active and opening website browsers, not the fleet. A tree change can change an existing session's admission.
const guardChecks = new Set<() => void>();
changes.on('change', (id: string) => {
  if (id === 'tree') for (const check of guardChecks) check();
});

type ManualDrive = {
  conn: Duplex;
  active: boolean;
  current: () => boolean;
  life: AbortController;
  timer: NodeJS.Timeout;
};

type Guarded = {
  mode: GuardMode;
  manual?: ManualDrive;
  ready: boolean;
  agent: AbortController;
  audit: AbortController;
  current: () => boolean;
  stop?: () => void;
  unmonitor?: () => void;
};

type Enrollment = {
  current(): boolean;
  stop(): void;
  finishOpen(uncertain: boolean, id?: string): void;
  signal: AbortSignal;
  retired?: Promise<unknown>;
};
type ModeRetirement = { id?: string; pending: boolean; unknown?: boolean };

type Open = {
  id: string;
  enrollment?: Enrollment;
  guard?: Guarded;
  rec: Opened;
  hasShots: boolean;
  lease?: WritebackLease;
  epoch?: string;
  source?: () => boolean;
  conns: number;
  used?: boolean;
  via?: Via;
  internal: string[];
  allowed: string[];
  policyRev: string;
  idle?: NodeJS.Timeout;
  shot?: Buffer;
  shotSeq: number;
  logCursor: number;
  cdpCursor: number;
  shotState: ShotSpoolState;
  shotPoll?: NodeJS.Timeout;
  draining?: Promise<void>;
  releaseSignInRef?: () => void;
};

export class Browsers {
  inst: Instance;
  run: number;
  bySite = new Map<string, Open>();
  private opening = new Map<string, Promise<string | undefined>>();
  private closing = new Set<Promise<unknown>>();
  private guardedCatalogs = new Set<string>();
  private enrollmentChecks = new Map<string, Set<() => boolean>>();
  private modeRetirements = new Map<string, Set<ModeRetirement>>();
  private opens = new Map<string, number>();
  private refused = new Set<string>();
  private expired = new Set<string>();
  private conns = new Map<Duplex, string>();
  private state: 'live' | 'cut' | 'ended' = 'live';
  private life = new AbortController();
  private get ended() { return this.state !== 'live'; }
  private get cutted() { return this.state === 'cut'; }
  private decide?: BrowserDecide;
  shots = 0;
  constructor(inst: Instance, run: number, decide?: BrowserDecide) {
    this.inst = inst;
    this.run = run;
    if (typeof decide === 'function') this.decide = decide;
  }

  private logExpired(login: string, since: string, site: string, runner: string) {
    const key = `${login}:${since}`;
    if (this.expired.has(key)) return;
    this.expired.add(key);
    this.inst.append('server', 'expired', { run: this.run, login, name: site, runner });
  }

  private modeFor(email: string, catalogId: string): GuardMode | undefined {
    if (this.inst.id === 'try' || this.run <= 0) return undefined;
    try {
      const mode = guardMode(email, catalogId);
      if (mode) this.guardedCatalogs.add(catalogId);
      return mode;
    } catch { throw new HttpError(503, 'browser guard configuration is invalid'); }
  }

  private checkCatalog(catalogId: string) {
    for (const check of this.enrollmentChecks.get(catalogId) ?? []) check();
    const retiring = this.modeRetirements.get(catalogId);
    if (!retiring) return;
    let journal: Readonly<Record<string, Opened>> | undefined;
    for (const hold of retiring) {
      if (hold.unknown) throw new HttpError(409, `cannot confirm browser startup for ${catalogId} after a guard change; end this run and check the website before retrying`);
      if (hold.pending || (hold.id && (abandonedCreates.has(hold.id) || (journal ??= readView<Record<string, Opened>>('browsers.json', {}))[hold.id]))) {
        throw new HttpError(409, `a browser for ${catalogId} is still closing after a guard change`);
      }
      retiring.delete(hold);
    }
    this.modeRetirements.delete(catalogId);
  }

  // Register before POST: v4 may navigate during creation, so we must collect
  // its id even if revoked, then retire it without exposing it to RF callers.
  private monitorEnrollment(site: string, email: string, catalogId: string, mode?: GuardMode): Enrollment {
    const life = new AbortController();
    let hold: ModeRetirement | undefined;
    const checks = this.enrollmentChecks.get(catalogId) ?? new Set<() => boolean>();
    this.enrollmentChecks.set(catalogId, checks);
    const release = () => {
      const retiring = this.modeRetirements.get(catalogId);
      if (hold) retiring?.delete(hold);
      if (!retiring?.size) this.modeRetirements.delete(catalogId);
    };
    const current = () => {
      if (!hold) {
        if (this.ended || life.signal.aborted) return false;
        try {
          if (this.modeFor(email, catalogId) === mode && (mode || !this.guardedCatalogs.has(catalogId))) return true;
        } catch { /* Invalid enrollment is not permission to use v4. */ }
        hold = { pending: true };
        const retiring = this.modeRetirements.get(catalogId) ?? new Set<ModeRetirement>();
        retiring.add(hold);
        this.modeRetirements.set(catalogId, retiring);
        enrollment.stop();
      }
      const b = this.bySite.get(site);
      if (b?.enrollment === enrollment) {
        const retiring = hold;
        retiring.id = b.id;
        enrollment.retired = this.close(site).then(release, () => {
          retiring.pending = false;
          this.logEnrollmentCleanupFailure(site);
        });
      }
      return false;
    };
    const enrollment: Enrollment = {
      current, signal: life.signal,
      stop: () => {
        guardChecks.delete(current);
        checks.delete(current);
        if (!checks.size && this.enrollmentChecks.get(catalogId) === checks) this.enrollmentChecks.delete(catalogId);
        life.abort();
      },
      finishOpen: (uncertain, id) => {
        if (!hold || enrollment.retired) return;
        if (!uncertain) return release();
        // A listing hides starting browsers. Without an id there is no way
        // to prove this particular create is gone during the current run.
        hold.pending = false;
        hold.id = id;
        hold.unknown = !id;
      },
    };
    guardChecks.add(current);
    checks.add(current);
    return enrollment;
  }

  private logEnrollmentCleanupFailure(site: string) {
    if (!isInstanceDeleted(this.inst)) this.inst.append('server', 'browsers', { run: this.run, error: `the browser on ${site} could not finish closing after a guard change` });
  }

  private checkRetirement(site: string) {
    if (site === PRINT) return;
    const ids = journalIndex().guarded.get(`${this.inst.id} ${site}`);
    if (!ids) return;
    const current = this.bySite.get(site)?.id;
    if (!current || ids.size !== 1 || !ids.has(current)) {
      throw new HttpError(409, `the previous guarded browser on ${site} is still closing; wait for recovery and check current website state before retrying`);
    }
  }

  private makeGuard(site: string, catalogId: string, b: Open, mode: GuardMode, opened: CatalogWebsite, writeEpoch?: string, loginGen?: string): Guarded {
    const email = b.rec.email, workspace = treeView().series[this.inst.seriesId]?.workspace;
    let grantView: ReturnType<typeof grantsView> | undefined, granted = false;
    let policyInputs: readonly unknown[] = [], policyMatches = false;
    const readonlyHosts = (w: CatalogWebsite) => (w.readOnlyHosts ?? []).join(',');
    const current = () => {
      if (this.ended || this.bySite.get(site) !== b || this.inst.doc.status !== 'open' || this.inst.closing || this.inst.hole
        || (b.lease && (leases.get(b.lease.key) !== b.lease || b.lease.closing))) return false;
      try {
        if (!b.enrollment?.current()) return false;
        const cur = use(this.inst, this.run, `web:${site}`);
        const w = getCatalogSite(catalogId);
        if (cur.email !== email || cur.login.id !== `web:${site}` || cur.login.expired || loginSiteId(cur.login) !== catalogId || loginGeneration(cur.login) !== loginGen
          || !workspace || !w || w.status !== 'active' || loginEpoch(email, site, catalogId, cur.login, w) !== writeEpoch) return false;
        const grants = grantsView();
        if (grantView !== grants) {
          granted = Object.values(grants).some(g => g.kind !== 'service' && g.state === 'approved' && g.person === email
            && g.site === site && g.workspace === workspace && grantMatchesLogin(g, cur.login));
          grantView = grants;
        }
        if (!granted) return false;
        if (w.via) {
          const p = asPerson(email);
          if (!b.via || !p || !can(p, 'vpn') || !vpnDefinitions()[w.via] || !hasActiveVpnTunnel(email, w.via, b.via.token)) return false;
        }
        const inputs = [w, hostPacksView(), letIn(), disallowedView(), readView('connections.json', {}), ceilingRev()];
        if (inputs.some((v, i) => v !== policyInputs[i])) {
          const host = new URL(w.url).hostname;
          policyMatches = !isHostDisallowed(host) && !matchesAnyHost(except(), host)
            && w.writeback === opened.writeback && readonlyHosts(w) === readonlyHosts(opened)
            && allowedHosts(w).join(',') === b.allowed.join(',') && internalHosts(w).join(',') === b.internal.join(',')
            && policyRevision(w.packs ?? []) === b.policyRev;
          policyInputs = inputs;
        }
        return policyMatches;
      } catch { return false; }
    };
    return { mode, current, ready: false, agent: new AbortController(), audit: new AbortController() };
  }

  private logGuardCleanupFailure(site: string) {
    if (isInstanceDeleted(this.inst)) return;
    this.inst.append('server', 'browsers', { run: this.run, error: `the guarded browser on ${site} could not finish closing; recovery will retry` });
  }

  private fenceAgent(guard: Guarded) {
    guard.agent.abort();
    const stop = guard.stop;
    guard.stop = undefined;
    stop?.();
  }

  private stopGuard(b: Open) {
    b.enrollment?.stop();
    const guard = b.guard;
    if (!guard) return;
    guard.unmonitor?.();
    guard.audit.abort();
    this.fenceAgent(guard);
    if (guard.manual) {
      clearInterval(guard.manual.timer);
      guard.manual.life.abort();
      guard.manual.conn.destroy();
    }
  }

  private mustAllowAgent(site: string, b?: Open) {
    if (b?.enrollment && !b.enrollment.current()) throw new HttpError(409, `browser guard access changed on ${site}`);
    if (b?.guard?.manual) throw new HttpError(409, `${site} is in the owner's manual control; wait for that browser to close, then check the website's state before retrying`);
    if (b?.guard && (b.guard.agent.signal.aborted || !b.guard.current())) {
      if (!this.ended && this.bySite.get(site) === b) void this.close(site).catch(() => this.logGuardCleanupFailure(site));
      throw new HttpError(409, `agent access to the guarded browser on ${site} ended`);
    }
  }

  // The login a browser on a website may use now, and the run's browser there if open: checked at every call and new connection,
  // and as its lending changes. One its runner must sign in to again is logged, so the instance carries on once they do.
  async lent(site: string, quiet = false) {
    try {
      if (this.ended) throw new HttpError(409, 'run stopped');
      this.checkRetirement(site);
      // A try's stand-in instance (cli.ts) is in no workspace: any approved grant of its runner's does.
      const { email, login } = use(this.inst, this.run, `web:${site}`), had = this.bySite.get(site), ws = treeView().series[this.inst.seriesId]?.workspace;
      if (!quiet) this.mustAllowAgent(site, had);
      if (!approved(site, email, ws, login)) throw Object.assign(new HttpError(403, unapproved(email, site, ws, login)), { refused: true });
      if (login.expired) throw Object.assign(new HttpError(409, `${email}'s login to ${site} has expired: they sign in to it again on the Logins page${resumeCopy(this.inst, this.run)}`), { login: login.id, since: loginGeneration(login) ?? '' });
      const catalogId = loginSiteId(login);
      this.checkCatalog(catalogId);
      const w = getCatalogSite(catalogId);
      if (!w) throw Object.assign(new HttpError(403, `${catalogId} is not configured in this deployment; this run goes on without it`), { refused: true });
      if (w.status !== 'active') throw Object.assign(new HttpError(403, `${catalogId} is archived; this run goes on without it`), { refused: true });
      const epoch = sessionEpoch(email, site, catalogId, login, w);
      const startHost = new URL(w.url).hostname;
      if (isHostDisallowed(startHost)) throw Object.assign(new HttpError(403, `${site} (${startHost}) is blocked by deployment policy; this run goes on without it`), { refused: true });
      if (had) {
        if (had.rec.email !== email || had.epoch !== epoch) throw new HttpError(409, `this run's browser on ${site} has a superseded login`);
        // S2 P0: Check locally known policy/host revocations and destroy attached sockets BEFORE any network await (vpnVia).
        const nowAllowedPre = new Set(allowedHosts(w));
        if (had.internal.join(',') !== internalHosts(w).join(',') || had.allowed.some(h => !nowAllowedPre.has(h)) || had.policyRev !== policyRevision(w.packs ?? [])) {
          await this.close(site);
          if (quiet) return { email, login, catalogId, website: w, had: undefined, via: undefined };
          return this.lent(site, quiet);
        }
      }
      const via = await vpnVia(email, w), current = use(this.inst, this.run, `web:${site}`), latestCatalogId = loginSiteId(current.login), latest = getCatalogSite(latestCatalogId);
      if (this.ended || current.email !== email || current.login.expired || !latest || latest.status !== 'active' || sessionEpoch(email, site, latestCatalogId, current.login, latest) !== epoch) throw new HttpError(409, `this run's login to ${site} changed while connecting`);
      if (this.bySite.get(site) !== had) return this.lent(site, quiet);
      if (!approved(site, email, treeView().series[this.inst.seriesId]?.workspace, current.login)) throw Object.assign(new HttpError(403, `${email}'s grant to use ${site} was revoked; this run goes on without it`), { refused: true });
      if (isHostDisallowed(new URL(latest.url).hostname)) throw Object.assign(new HttpError(403, `${site} is blocked by deployment policy; this run goes on without it`), { refused: true });
      this.checkRetirement(site);
      this.checkCatalog(latestCatalogId);
      if (!quiet) this.mustAllowAgent(site, had);
      const mode = this.modeFor(email, latestCatalogId);
      if (had && (had.guard?.mode !== mode || (had.guard && !had.guard.current()))) {
        await this.close(site);
        if (quiet) return { email, login: current.login, catalogId: latestCatalogId, website: latest, had: undefined, via, mode };
        return this.lent(site, quiet);
      }
      if (this.guardedCatalogs.has(latestCatalogId) && !mode) throw new HttpError(409, `guard protection for ${latestCatalogId} is no longer available in this run`);
      if (had) {
        const nowAllowed = new Set(allowedHosts(latest));
        if (had.via?.token !== via?.token || had.via?.url !== via?.url || had.internal.join(',') !== internalHosts(latest).join(',') || had.allowed.some(h => !nowAllowed.has(h)) || had.policyRev !== policyRevision(latest.packs ?? [])) {
          await this.close(site);
          if (quiet) return { email, login: current.login, catalogId: latestCatalogId, website: latest, had: undefined, via };
          return this.lent(site, quiet);
        }
      }
      return { email, login: current.login, catalogId: latestCatalogId, website: latest, had, via, mode };
    } catch (e) {
      if (!quiet) {
        const { login, since, refused } = e as { login?: string; since?: string; refused?: true };
        if (login) this.logExpired(login, since ?? '', site, this.inst.log.find(e => e.op === 'run' && e.run === this.run)!.runner as string);
        if (refused && !this.refused.has(site)) this.inst.append('server', 'browser', { run: this.run, site, action: 'refused', why: (e as Error).message });
        if (refused) this.refused.add(site);
      }
      throw e;
    }
  }

  // The run's browser on a website, for a connection `conn`: undefined if that went away while it waited.
  async browser(site: string, conn?: Duplex): Promise<string | undefined> {
    for (let waited = false; ; waited = true) {
      if (this.ended) return undefined;
      lender(this.inst, this.run);
      let lent;
      try { lent = site === PRINT ? { email: '', login: undefined, catalogId: PRINT, website: undefined, had: this.bySite.get(site), via: undefined, mode: undefined } : await this.lent(site); }
      catch (e) { if (this.ended) return undefined; throw e; }
      const { email, login, catalogId, website: w, had, via, mode } = lent;
      if (this.ended || conn?.destroyed) return undefined;
      this.checkRetirement(site);
      if (this.bySite.get(site) !== had || (w && this.modeFor(email, catalogId) !== mode)) continue;
      this.mustAllowAgent(site, had);
      if (had && (!had.guard || had.guard.ready)) return had.id;
      if (this.opening.has(site)) return this.opening.get(site);
      // Re-read enrollment after an async service probe, before sending a create.
      if (w && !browserCeilingVerified) { await ensureCeilingVerified(); continue; }
      const writeback = !!w?.writeback, key = `${email} ${site}`, other = writeback ? leases.get(key) : undefined;
      if (other) {
        if (this.ended || conn?.destroyed) return undefined;
        if (!waited) this.inst.append('server', 'browser', { run: this.run, site, login: email, action: 'wait', held: other.owner instanceof Browsers ? `${tree().series[other.owner.inst.seriesId]?.name}/${other.owner.inst.label}` : other.owner });
        await waitForLease(other, this.life.signal, conn);
        if (this.ended || conn?.destroyed) return undefined;
        continue;
      }
      const internal = w ? internalHosts(w) : [], allowed = w ? allowedHosts(w) : [], pRev = policyRevision(w?.packs ?? []);
      const openedDisallow = w ? Object.freeze([...disallowedView()]) : [];
      const openedHardExcept = w ? except() : [];
      let rawState: unknown;
      if (w) {
        try { rawState = JSON.parse(secret(email, login!.id)); }
        catch (e) {
          if (!mode) throw e;
          throw new HttpError(409, `could not read the saved login for ${site}; sign in again on the Logins page`);
        }
      }
      const state = w ? trimBrowserState(rawState, allowed, openedHardExcept, openedDisallow) : undefined;
      const loadedEmptyUnderPolicy = Boolean(w && hasUsableBrowserState(rawState) && !hasUsableBrowserState(state));
      const reuseEpoch = w ? sessionEpoch(email, site, catalogId, login, w) : undefined;
      const releaseSignInRef = w ? retainSignInKey(key) : undefined;
      const writeEpoch = w ? loginEpoch(email, site, catalogId, login, w) : undefined;
      const source = w ? () => {
        if (loginEpoch(email, site, catalogId) !== writeEpoch) return false;
        try {
          const cur = use(this.inst, this.run, `web:${site}`);
          return cur.email === email && !cur.login.expired && approved(site, email, treeView().series[this.inst.seriesId]?.workspace, cur.login);
        } catch (e) {
          if (e instanceof HttpError) return false;
          throw e;
        }
      } : undefined;
      let lease: WritebackLease | undefined;
      if (writeback) {
        lease = tryTakeLease(key, this, () => this.nudge(site, lease!));
        if (!lease) { releaseSignInRef?.(); continue; }
      }
      const generation = w?.generation ?? 0, loginGen = loginGeneration(login);
      const enrollment = w && this.run > 0 && this.inst.id !== 'try' ? this.monitorEnrollment(site, email, catalogId, mode) : undefined;
      const opening = w ? openSession(catalogId, w, 7200, state, via, this.run > 0, mode) : printer().then(id => ({ id, shots: undefined, seal: undefined, cdpLog: undefined, guard: undefined }));
      let registered = false, uncertainCreate = false, createdId: string | undefined;
      const ready = opening.then(async ({ id, shots: shotsPath, cdpLog, guard: echoed }) => {
        createdId = typeof id === 'string' && SAFE_OPEN_ID_RE.test(id) ? id : undefined;
        if (mode && (!createdId || !echoed || typeof echoed !== 'object' || !('v' in echoed) || echoed.v !== 1 || !('mode' in echoed) || echoed.mode !== mode)) {
          throw new HttpError(502, 'browser service did not confirm the requested guard');
        }
        const n = (this.opens.get(site) ?? 0) + 1;
        const suffix = n > 1 ? ` ${n}` : '';
        const file = `browser/run ${this.run} ${site}${suffix}.jsonl`;
        const hasShots = Boolean(shotsPath);
        const cdpFile = cdpLog ? `browser/run ${this.run} ${site}${suffix}.cdp.jsonl` : undefined;
        const rec: Opened = {
          inst: this.inst.id, run: this.run, site, email, since: login?.since ?? '', writeback, file, generation,
          openIndex: n, ...(cdpFile && { cdpFile }), auditV2: true, phase: 'open' as const,
          ...(openedDisallow.length && { disallow: [...openedDisallow] }),
          ...(openedHardExcept.length && { hardExcept: openedHardExcept }),
          ...(loadedEmptyUnderPolicy && { loadedEmptyUnderPolicy: true }),
          ...(mode && { guard: mode, siteId: catalogId, loginGeneration: loginGen }),
        };
        const b: Open = { id, rec, hasShots, lease, enrollment, epoch: reuseEpoch, source, conns: 0, via, internal, allowed, policyRev: pRev, shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 }, releaseSignInRef };
        if (mode && w) b.guard = this.makeGuard(site, catalogId, b, mode, w, writeEpoch, loginGen);
        setJournal({ ...journal(), [id]: rec });
        this.opens.set(site, n);
        this.bySite.set(site, b);
        registered = true;
        if (!this.ended && enrollment && !enrollment.current()) {
          await enrollment.retired;
          throw new HttpError(409, `browser guard access changed while opening ${site}`);
        }
        const guard = b.guard;
        if (guard) {
          try {
            if (!guard.current()) throw new HttpError(409, 'website access changed while opening its guarded browser');
            const check = () => {
              if (guard.current() && (!guard.manual || guard.manual.current())) return true;
              if (!this.ended && this.bySite.get(site) === b) void this.close(site).catch(() => this.logGuardCleanupFailure(site));
              return false;
            };
            guardChecks.add(check);
            guard.unmonitor = () => { guardChecks.delete(check); };
            try {
              guard.stop = startGuard({ sessionId: id, inst: this.inst, run: this.run, site, catalogId, owner: email, mode: guard.mode,
                decide: this.decide, current: () => !guard.manual && !guard.agent.signal.aborted && check(),
                onFault: () => { if (!guard.manual && !guard.agent.signal.aborted) this.evictGone(site, id); } });
              if (guard.agent.signal.aborted) this.fenceAgent(guard);
            } catch { throw new HttpError(502, 'could not start the browser guard'); }
            let started;
            try { started = await browserJson('POST', `/sessions/${id}/guard/start`, {}, 35_000, guard.agent.signal); }
            catch { throw new HttpError(502, 'browser service did not start the guarded session'); }
            if (started?.started !== true || !guard.current()) throw new HttpError(502, 'guarded session did not start with current access');
            guard.ready = true;
          } catch (e) {
            if (this.bySite.get(site) === b) await this.close(site).catch(() => this.logGuardCleanupFailure(site));
            if (this.ended) return undefined;
            throw e instanceof HttpError ? e : new HttpError(502, 'could not start the guarded browser');
          }
        }
        if (w && !this.cutted && !this.ended) {
          b.shotPoll = setInterval(() => { void this.drain(b).catch(() => {}); }, 15_000);
          b.shotPoll.unref?.();
        }
        changes.emit('change', this.inst.id); // for its instance's page to show it
        if (this.ended) {
          if (!this.cutted) await this.close(site);
          else releaseSignInRef?.();
          return undefined;
        }
        try {
          lender(this.inst, this.run);
          if (site !== PRINT && (await this.lent(site)).had?.id !== id) return undefined;
        } catch (e) {
          if (this.cutted) { releaseSignInRef?.(); return undefined; }
          await this.close(site);
          throw e;
        }
        this.idle(site, b);
        return id;
      }).catch(async e => {
        if (!registered) {
          if (mode || enrollment?.signal.aborted) {
            if (createdId) {
              try { await close(createdId); }
              catch (err) {
                if (!sessionGone(err)) {
                  abandonedCreates.add(createdId);
                  uncertainCreate = true;
                  scheduleReapRetry?.();
                }
              } finally { liveSessions.delete(createdId); }
            } else if (!(e instanceof HttpError && e.upstreamStatus === 404)) {
              // A v5 refusal precedes navigation, which needs a separate start
              // call. Still reap in case a proxy lost the service's response.
              const status = e instanceof HttpError ? e.upstreamStatus : undefined;
              uncertainCreate = !mode || (status !== 400 && status !== 503);
              scheduleReapRetry?.();
            }
          }
          releaseSignInRef?.();
        }
        if (lease && !lease.closing) lease.release();
        throw e;
      }).finally(() => {
        this.opening.delete(site);
        enrollment?.finishOpen(uncertainCreate, createdId);
        if (!registered || this.ended) enrollment?.stop();
      });
      this.opening.set(site, ready);
      return ready;
    }
  }

  // A connection to the run's browser on `site`, which it holds while any is open.
  connected(site: string, id: string, conn: Duplex): boolean;
  connected(site: string, conn: Duplex): boolean;
  connected(site: string, idOrConn: string | Duplex, maybeConn?: Duplex): boolean {
    if (this.ended) throw new HttpError(409, 'run stopped');
    lender(this.inst, this.run);
    const id = typeof idOrConn === 'string' ? idOrConn : undefined;
    const conn = typeof idOrConn === 'string' ? maybeConn! : idOrConn;
    const b = this.bySite.get(site);
    if (!b || (id !== undefined && b.id !== id) || (b.enrollment && !b.enrollment.current())) return false;
    this.mustAllowAgent(site, b);
    if (b.guard && !b.guard.ready) return false;
    b.used = true;
    b.conns++;
    this.conns.set(conn, site);
    clearTimeout(b.idle);
    b.idle = undefined;
    conn.on('close', () => {
      this.conns.delete(conn);
      if (!--b.conns && this.bySite.get(site) === b) this.idle(site, b);
    });
    return true;
  }

  // A connection that opened `site` closed before attaching: once the current turn settles, if no sibling connection attached,
  // treat the browser as idle so a waiting run or keepalive does not wait IDLE_MS.
  abandoned(site: string, id: string) {
    setTimeout(() => {
      if (this.ended) return;
      const b = this.bySite.get(site);
      if (!b || b.id !== id || b.conns > 0 || b.used) return;
      b.used = true;
      this.idle(site, b);
    }, 0);
  }

  // A stop cuts every connection to the run's browsers; the browsers stay open for end()/close() to seal and writeback
  // (or for the next start's reap() on process shutdown). Keep signInGenerations refs held until close()'s finally unless shutting down.
  cut(releaseRefs = false) {
    this.state = 'cut';
    this.life.abort();
    for (const b of this.bySite.values()) {
      this.stopGuard(b);
      clearTimeout(b.idle);
      b.idle = undefined;
      clearInterval(b.shotPoll);
      if (releaseRefs) b.releaseSignInRef?.();
    }
    for (const c of this.conns.keys()) c.destroy();
  }

  private idle(site: string, b: Open) {
    clearTimeout(b.idle);
    b.idle = undefined;
    if (this.ended || b.conns > 0 || b.guard?.manual) return;
    if (!b.rec.writeback && site !== PRINT) return;
    const wait = site === PRINT || (b.used && b.lease && b.lease.waiters > 0) ? 0 : IDLE_MS;
    b.idle = setTimeout(() => this.close(site).catch(e => this.inst.append('server', 'browsers', { run: this.run, error: e.message })), wait).unref();
  }

  private nudge(site: string, lease: WritebackLease): boolean {
    if (leases.get(lease.key) !== lease) return false;
    if (lease.closing) return true;
    if (this.ended) return false;
    const b = this.bySite.get(site);
    if (!b || b.conns > 0 || !b.used || b.guard?.manual) return false;
    clearTimeout(b.idle);
    b.idle = undefined;
    void this.close(site).catch(e => this.inst.append('server', 'browsers', { run: this.run, error: e.message }));
    return true;
  }

  async closeUnlent() {
    await Promise.all([...this.bySite.keys()].filter(site => site !== PRINT).map(async site => {
      const guard = this.bySite.get(site)?.guard;
      if (guard) { if (!guard.current() || (guard.manual && !guard.manual.current())) await this.close(site); }
      else try { await this.lent(site, true); } catch { await this.close(site); }
    }));
  }

  // Whether this run opened or started opening any website browser (anything other than the offline print browser).
  websites(): boolean {
    return [...this.opens.keys(), ...this.opening.keys(), ...this.bySite.keys()].some(site => site !== PRINT);
  }

  // The run's open browsers on websites, which whoever sees its instance may watch, by website, with their sessions.
  watchable(): Map<string, string> {
    return new Map([...this.bySite].filter(([site, b]) => site !== PRINT && (!b.guard || b.guard.ready)).map(([site, b]) => [site, b.id]));
  }

  view(site: string, sid?: string | null): { id: string; guarded: boolean } | undefined {
    const b = this.bySite.get(site);
    if (this.ended || site === PRINT || !b || (sid != null && b.id !== sid) || (b.enrollment && !b.enrollment.current()) || (b.guard && (!b.guard.ready || !b.guard.current()))) return;
    return { id: b.id, guarded: !!b.guard };
  }

  guardedViews() {
    return Object.fromEntries([...this.bySite].flatMap(([site, b]) => b.guard?.ready ? [[site, { mode: b.guard.mode, manual: !!b.guard.manual }]] : []));
  }

  // Those of them in `email`'s login, which they may take control of from the page.
  yours(email: string): string[] {
    return [...this.bySite].filter(([, b]) => b.rec.email === email && (!b.guard || b.guard.ready)).map(([site]) => site);
  }

  // Its person taking control of the run's browser on `site` over `conn`, which holds it open as the agent's connections do: logged
  // as theirs.
  drive(site: string, email: string, conn: Duplex): string {
    const b = this.bySite.get(site);
    if (!b || b.rec.email !== email || b.guard || !this.connected(site, b.id, conn)) throw new HttpError(404, `no browser of this run on ${site} in your login`);
    this.inst.append(email, 'browser', { run: this.run, site, action: 'drive' });
    return b.id;
  }

  // Reserve the exact page before dialing its drive socket. Only the browser service can turn off its guard, on a successful upgrade.
  beginManual(site: string, email: string, sid: string, conn: Duplex, may: () => boolean, notify: () => void) {
    const b = this.bySite.get(site), guard = b?.guard;
    if (!b || !guard?.ready || guard.manual || b.id !== sid || b.rec.email !== email || conn.destroyed || !guard.current() || !may()) {
      throw new HttpError(404, `no guarded browser of this run on ${site} available for manual control in your login`);
    }
    // A driver could sign in to a different account. Never write back this session's state,
    // even across restart or if the upgrade succeeded remotely but RF never got its answer.
    if (!updateJournal(sid, { manual: true })) throw new HttpError(409, 'no journal for the guarded browser');
    b.rec.manual = true;
    const deadline = performance.now() + 10_000;
    const current = () => {
      try { return !conn.destroyed && (manual.active || performance.now() < deadline) && may(); }
      catch { return false; }
    };
    const retire = () => {
      if (!this.ended && this.bySite.get(site) === b) void this.close(site).catch(() => this.logGuardCleanupFailure(site));
    };
    const timer = setInterval(() => { if (!guard.current() || !current()) retire(); }, 1_000).unref();
    const manual: ManualDrive = { conn, active: false, current, life: new AbortController(), timer };
    guard.manual = manual;
    conn.once('close', retire);
    clearTimeout(b.idle);
    this.fenceAgent(guard);
    for (const [agent, on] of this.conns) if (on === site) agent.destroy();
    changes.emit('change', this.inst.id);
    return {
      signal: manual.life.signal,
      onStatus: (status: number) => {
        if (status !== 101) return; // pass the refusal through; the disconnect then retires this session
        if (!guard.current() || !current()) return retire();
        manual.active = true;
        this.inst.append(email, 'browser', { run: this.run, site, sessionId: sid, action: 'manual-drive',
          text: `The owner took manual control of the browser on ${site}. Agent browser input is paused until it closes.` }, { sync: true });
        notify();
      },
    };
  }

  // The agent found the website signed out: the runner's login is marked expired, and logged so, for them to sign in again, which
  // wakes the instance, and its browser closes.
  async expire(site: string): Promise<string> {
    this.checkRetirement(site);
    this.mustAllowAgent(site, this.bySite.get(site));
    const { email, login } = use(this.inst, this.run, `web:${site}`);
    saveLogin(email, { ...login, expired: true });
    this.logExpired(login.id, loginGeneration(login) ?? '', site, email);
    try {
      await this.close(site);
    } catch (e) {
      this.inst.append('server', 'browsers', { run: this.run, error: (e as Error).message });
    }
    return `recorded: ${site} signed ${email} out; they sign in to it again on the Logins page${resumeCopy(this.inst, this.run)}`;
  }

  // A file in the machine of the run's browser on `site`, such as a download where Playwright says it is, streamed, and logged as a
  // call to the website, as a refusal is.
  async download(site: string, path: string, res: ServerResponse) {
    let status = 200, bytes = 0;
    try {
      const { had } = await this.lent(site);
      if (!had || (had.guard && !had.guard.ready)) throw new HttpError(409, `no browser on ${site} in this run: connect to it at $RF_BROWSERS/${site} first`);
      this.mustAllowAgent(site, had);
      let file: IncomingMessage;
      try {
        file = await request('GET', files(had.id, path), undefined, undefined, had.guard?.agent.signal ?? had.enrollment?.signal);
      } catch (e) {
        if (sessionGone(e) && (e.upstreamStatus === 410 || /no such session|session gone/i.test(e.message))) {
          this.evictGone(site, had.id);
        }
        if (had.guard) throw new HttpError(502, 'guarded browser download failed');
        throw e;
      }
      try {
        if (this.ended) throw new HttpError(409, 'run stopped');
        this.mustAllowAgent(site, had);
        lender(this.inst, this.run);
      } catch (e) { file.destroy(); throw e; }
      file.on('data', c => (bytes += c.length));
      res.writeHead(200, { 'content-type': file.headers['content-type'] ?? 'application/octet-stream' });
      await pipeline(file, res);
    } catch (e) {
      status = (e as HttpError).status ?? 500;
      throw e;
    } finally {
      this.inst.append('agent', 'call', { run: this.run, name: site, method: 'GET', path: '/downloads', status, bytes });
    }
  }

  // The run ended: its browsers close, and a connection still waiting for its person's browser on a website gets none.
  async end() {
    this.state = 'ended';
    this.life.abort();
    this.close();
    const settled = await Promise.allSettled([
      ...this.closing,
      ...[...this.opening.values()].map(p => p.catch(() => {})),
    ]);
    if (this.bySite.size) await this.close();
    if (this.closing.size) {
      const rest = await Promise.allSettled([...this.closing]);
      const restFailed = rest.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (restFailed) throw restFailed.reason;
    }
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  // Evict a session that the browser service reported gone (404/410) so polling stops and the next connection opens a fresh browser.
  // Run normal finalization so TTL-sealed audited sessions still salvage state and audit tail via /seal.
  evictGone(site: string, id: string, skipConn?: Duplex) {
    const b = this.bySite.get(site);
    if (this.ended || b?.id !== id || (skipConn && b.guard?.manual)) return;
    void this.close(site, { skipConn }).catch(e => this.inst.append('server', 'browsers', { run: this.run, error: (e as Error).message }));
  }

  private drain(b: Open): Promise<void> {
    if (this.inst.hole || this.ended) return Promise.resolve();
    if (b.draining) return b.draining;
    const p = this.doDrain(b).finally(() => {
      if (b.draining === p) b.draining = undefined;
    });
    b.draining = p;
    return p;
  }

  private async doDrain(b: Open): Promise<void> {
    const state = { logCursor: b.logCursor, cdpCursor: b.cdpCursor, shotCursor: b.shotSeq, shotState: b.shotState };
    try {
      await drainV2Streams(b.id, { ...b.rec, hasShots: b.hasShots }, this.inst, state, {
        abortIf: () => this.ended || Boolean(b.guard && this.bySite.get(b.rec.site) !== b),
        signal: b.guard?.audit.signal ?? b.enrollment?.signal,
      });
    } catch (e) {
      if (sessionGone(e)) this.evictGone(b.rec.site, b.id);
      throw e;
    } finally {
      b.logCursor = Math.max(b.logCursor, state.logCursor);
      b.cdpCursor = Math.max(b.cdpCursor, state.cdpCursor);
      b.shotSeq = Math.max(b.shotSeq, state.shotCursor);
      b.shotState = state.shotState;
    }
  }

  // Audit screenshots for each open browser: drains event-triggered JPEGs from the browser service for audited website runs;
  // offline print browsers capture via /screenshot, capped at MAX_SHOTS.
  async shoot(opts?: { printOnly?: boolean }) {
    await Promise.all([...this.bySite].map(async ([site, b]) => {
      if (site === PRINT) {
        if (this.shots >= MAX_SHOTS) return;
        let png: Buffer;
        try {
          png = await call('GET', `/sessions/${b.id}/screenshot`);
        } catch (e) {
          if (sessionGone(e)) this.evictGone(site, b.id);
          throw e;
        }
        if (this.ended || this.inst.hole || this.shots >= MAX_SHOTS || b.shot?.equals(png)) return;
        b.shot = png;
        const file = `browser/run ${this.run} ${site} ${++this.shots}.png`;
        writeBrowserArtifact(this.inst.dir, file, png);
        this.inst.append('server', 'shot', { run: this.run, site, file });
        return;
      }
      if (!opts?.printOnly && b.hasShots) await this.drain(b);
    }));
  }

  // The run's browsers, or the one on `only`, close: each leaves its request log, and one that writes its state back hands its login
  // back refreshed, unless it expired or its person signed in to it anew since the browser opened, which a stale state would
  // overwrite, and lets the next run have its person's browser there.
  close(only?: string, opts?: { skipConn?: Duplex; by?: string }) {
    const targets = [...this.bySite].filter(([site]) => !only || site === only);
    const closing = Promise.allSettled(targets.map(async ([site, b]) => {
      const { id, rec, lease, source, idle, shotPoll } = b;
      this.bySite.delete(site);
      this.stopGuard(b);
      clearTimeout(idle);
      clearInterval(shotPoll);
      if (lease) lease.closing = true;
      for (const [conn, on] of this.conns) if (on === site && conn !== opts?.skipConn) conn.destroy();
      try {
        await b.draining?.catch(() => {});
        await finalizeV2Session(id, journal()[id] ?? rec, this.inst, source, true, this.decide, { by: opts?.by, lease });
      } catch (e) {
        if (!b.guard) throw e;
        throw new HttpError(502, `guarded browser on ${site} could not finish closing`);
      } finally {
        b.releaseSignInRef?.();
        liveSessions.delete(id);
        const cur = journalIndex().rows[id];
        if (lease) {
          if (needsWritebackHold(cur)) {
            lease.owner = 'restart';
            lease.closing = true;
            lease.nudge = undefined;
          } else {
            lease.release();
          }
        }
        if (cur) scheduleReapRetry?.();
      }
    })).then(results => {
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    }).finally(() => this.closing.delete(closing));
    if (targets.length) changes.emit('change', this.inst.id);
    this.closing.add(closing);
    return closing;
  }
}

// ---- Keeping logins alive: those admins grant keepalive may keep their login to a website alive as they sign in to it, until a
// time at most 7 days ahead, so that runs that come while they're away, such as a weekday's at 8:00, find it signed in. Every
// `every` minutes a person's website gives, 10 unless it gives one, such as 8 for a site that ends sessions left idle after 12,
// the server loads its keepalive page, or else its address, in their login's browser, while they keep a live login there alive and
// may still use the website, unless an active run of theirs holds that browser (an idle run browser with no open connections hands
// off immediately); where the website writes its state back, the turn holds it, so a run that connects meanwhile waits. The browser
// keeps the website's allowed hosts and packs (under deployment ceiling/disallow rules) and polls briefly for silent SSO redirects
// to settle back onto the website's own address, where a keepalive page on another of its hosts, such as its identity provider's
// sign-in address with a hint that skips a choice of sign-in, leads; a page asking for a password, a sign-out page, or one that remains elsewhere means the
// login expired, as rf expired says and the server's output does, and else the browser's state is the login. Turns run side by side, at
// most KEEPALIVE_TURNS at once, whichever sweep started them, so a round of slow pages takes minutes, not a site's idle timeout; a
// sweep doesn't wait for another's turns. A turn that fails comes again KEEPALIVE_RETRY_MS later, or `every` if sooner, not a round.
const KEEPALIVE_TURNS = 8, KEEPALIVE_RETRY_MS = 2 * 60_000;
const KEEPALIVE_SETTLE_MAX_MS = 240_000, KEEPALIVE_POLL_MAX_MS = 60_000;
const keepaliveSettleMs = () => {
  const raw = process.env.RF_KEEPALIVE_SETTLE_MS?.trim();
  if (!raw) return 15_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, KEEPALIVE_SETTLE_MAX_MS) : 15_000;
};
const keepalivePollMs = () => {
  const raw = process.env.RF_KEEPALIVE_POLL_MS?.trim();
  if (!raw) return 500;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, KEEPALIVE_POLL_MAX_MS) : 500;
};
const isTransientNavError = (e: unknown): boolean =>
  e instanceof HttpError && !sessionGone(e)
  && /execution context was destroyed|most likely because of a navigation|frame was detached|cannot find context/i.test(e.message);
const nextTurn = new Map<string, number>();
type ActiveKeepAlive = {
  email: string;
  site: string;
  catalogId: string;
  sessionId?: string;
  cancelled: boolean;
  policyAborted?: boolean;
  wake?: () => void;
  closing?: Promise<void>;
  current: () => boolean;
  policyStale?: () => boolean;
};
const queuedKeepAlives = new Set<string>();
const activeKeepAlives = new Map<string, ActiveKeepAlive>();
let turning = 0;
const turnWaiters: (() => void)[] = [];

export async function cancelUnpermittedKeepAlives(filter?: { email?: string; site?: string; catalogId?: string }) {
  if (!activeKeepAlives.size) return;
  const closes: Promise<void>[] = [];
  for (const ka of activeKeepAlives.values()) {
    const matchesFilter = !filter
      || ((!filter.email || ka.email === filter.email)
        && (!filter.site || ka.site === filter.site)
        && (!filter.catalogId || ka.catalogId === filter.catalogId));
    if (!matchesFilter) continue;
    const permLost = !ka.current();
    const stale = !permLost && !!ka.policyStale?.();
    if (permLost || stale) {
      if (stale) ka.policyAborted = true;
      ka.cancelled = true;
      ka.wake?.();
      if (ka.sessionId && !ka.closing) {
        const sid = ka.sessionId;
        ka.closing = close(sid).then(() => {}, () => {});
        closes.push(ka.closing);
      }
    }
  }
  if (closes.length) await Promise.allSettled(closes);
}

changes.on('change', (id: string) => {
  if (id === 'tree' && activeKeepAlives.size > 0) void cancelUnpermittedKeepAlives();
});

export async function keepAlive(now?: Date) {
  const started = Date.now(), sweep = now ? now.getTime() : started;
  const nowMs = () => (now ? sweep + (Date.now() - started) : Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const keeping = Object.entries(users()).filter(([email, u]) => { const p = asPerson(email, u); return p && can(p, 'keepalive'); }).map(([email]) => email);
  const turns: Promise<void>[] = [];
  for (const email of keeping) for (const login of logins(email)) {
    if (login.kind !== 'website' || !login.id.startsWith('web:') || login.expired || !login.keepalive) continue;
    const site = login.id.slice(4), catalogId = loginSiteId(login), w = getCatalogSite(catalogId);
    if (!w || w.status !== 'active') continue;
    const key = `${email} ${site}`;
    if (queuedKeepAlives.has(key) || activeKeepAlives.has(key)) continue;
    if (sweep < (nextTurn.get(key) ?? 0)) continue;
    const releaseRef = retainSignInKey(key);
    const epoch = loginEpoch(email, site, catalogId, login, w);
    let viaToken: string | undefined;
    const current = () => {
      const p = asPerson(email), after = logins(email).find(l => l.id === login.id), latest = getCatalogSite(catalogId);
      if (!p || !can(p, 'keepalive') || !latest || latest.status !== 'active' || after?.expired
        || loginEpoch(email, site, catalogId, after, latest) !== epoch || (after?.keepalive ?? '') <= nowIso()
        || (latest.keepalive ?? '') !== (w.keepalive ?? '') || !approved(site, email, undefined, after)) return false;
      if (latest.via && (!can(p, 'vpn') || !vpnDefinitions()[latest.via] || (viaToken !== undefined && !hasActiveVpnTunnel(email, latest.via, viaToken)))) return false;
      const host = new URL(latest.url).hostname;
      return !isHostDisallowed(host) && !matchesAnyHost(except(), host);
    };
    if (!current()) { releaseRef(); continue; }
    const other = leases.get(key);
    if (other) {
      other.nudge?.();
      releaseRef();
      continue;
    }
    queuedKeepAlives.add(key);
    const every = (w.every ?? 10) * 60_000;
    nextTurn.set(key, sweep + every);
    turns.push((async () => {
      let entered = false;
      let lease: WritebackLease | undefined;
      let ka: ActiveKeepAlive | undefined;
      try {
        while (turning >= KEEPALIVE_TURNS) await new Promise<void>(ok => turnWaiters.push(ok));
        turning++;
        entered = true;
        queuedKeepAlives.delete(key);
        if (!current()) return;
        lease = w.writeback ? tryTakeLease(key, 'keepalive') : undefined;
        // A run took its browser there while the turn waited: nudged, as above, and the next sweep's.
        if (w.writeback && !lease) {
          leases.get(key)?.nudge?.();
          nextTurn.delete(key);
          return;
        }
        ka = { email, site, catalogId, cancelled: false, current };
        activeKeepAlives.set(key, ka);
        const via = await vpnVia(email, w);
        viaToken = via?.token;
        if (ka.cancelled || !current()) return;
        const page = new URL(w.keepalive ?? w.url, w.url), home = new URL(w.url);
        if (isLogoutUrl(page.href)) {
          console.error(`keeping ${email}'s login to ${site} alive: skipped sign-out URL ${redactEvidenceTarget(page.href)}`);
          return;
        }
        if (!keepalivePageOk(page, w)) {
          console.error(`keeping ${email}'s login to ${site} alive: skipped ${redactAuditTarget(page.origin + page.pathname)}, on no host the website reaches`);
          return;
        }
        const kaAllowed = allowedHosts(w);
        const kaInternal = internalHosts(w);
        const kaPolicyRev = policyRevision(w.packs ?? []);
        const kaCeilingRev = ceilingRev();
        const kaDisallow = Object.freeze([...disallowedView()]);
        const hardEx = except();
        ka.policyStale = () => {
          if (ceilingRev() !== kaCeilingRev) return true;
          const latest = getCatalogSite(catalogId);
          if (!latest) return true;
          const nowAllowed = new Set(allowedHosts(latest));
          return policyRevision(latest.packs ?? []) !== kaPolicyRev
            || internalHosts(latest).join(',') !== kaInternal.join(',')
            || kaAllowed.some(h => !nowAllowed.has(h));
        };
        const rawSealed = JSON.parse(secret(email, login.id));
        const kaState = trimBrowserState(rawSealed, kaAllowed, hardEx, kaDisallow);
        const turnNowSec = nowMs() / 1000;
        const fullSiteSealed = trimBrowserState(rawSealed, effectiveSiteHosts(w), [], []);
        const loadedUsable = hasUsableBrowserState(kaState, turnNowSec);
        // S1-11 / S1 R2-09: Skip keepalive cleanly without opening browser or marking expired when policy filtering hides all usable state.
        if ((kaDisallow.length > 0 || hardEx.length > 0) && hasUsableBrowserState(fullSiteSealed, turnNowSec) && !loadedUsable) {
          return;
        }
        const id = await open(catalogId, w, 300, kaState, via, page.href);
        ka.sessionId = id;
        let shown: { url: string; password: boolean } | undefined, state: unknown, closeLog: Entry[] = [];
        const sleepSettle = (ms: number) => new Promise<void>(ok => {
          const t = setTimeout(() => { ka!.wake = undefined; ok(); }, ms);
          t.unref();
          ka!.wake = () => { clearTimeout(t); ka!.wake = undefined; ok(); };
        });
        try {
          const settleDeadline = Date.now() + keepaliveSettleMs();
          const pollMs = keepalivePollMs();
          for (;;) {
            if (ka.cancelled || !current()) break;
            if (ka.policyStale()) { ka.policyAborted = true; break; }
            try {
              shown = await browserJson('GET', `/sessions/${id}/page`);
            } catch (e) {
              if (ka.cancelled || !current()) break;
              if (ka.policyStale()) { ka.policyAborted = true; break; }
              const remain = settleDeadline - Date.now();
              if (isTransientNavError(e) && remain > 0) {
                await sleepSettle(Math.min(pollMs, remain));
                continue;
              }
              throw e;
            }
            if (ka.cancelled || !shown || !current()) break;
            if (ka.policyStale()) { ka.policyAborted = true; break; }
            const curUrl = URL.parse(shown.url);
            if (shown.password || !curUrl) break;
            const isHttp = curUrl.protocol === 'https:' || curUrl.protocol === 'http:';
            if (curUrl.protocol === home.protocol && curUrl.origin === home.origin) break;
            const onAllowedHost = isHttp
              && matchesAnyHost(kaAllowed, curUrl.hostname)
              && !isDisallowedHost(kaDisallow, curUrl.hostname)
              && !isHostDisallowed(curUrl.hostname)
              && !matchesAnyHost(hardEx, curUrl.hostname)
              && !matchesAnyHost(except(), curUrl.hostname)
              && !isLogoutUrl(shown.url);
            if (!onAllowedHost) break;
            const remain = settleDeadline - Date.now();
            if (remain <= 0) break;
            await sleepSettle(Math.min(pollMs, remain));
          }
        } finally {
          ka.wake = undefined;
          if (ka.closing) {
            await ka.closing;
            state = null;
          } else {
            const closingP = close(id).catch(e => {
              if (sessionGone(e)) return { state: null, log: [] as Entry[] };
              throw e;
            });
            ka.closing = closingP.then(() => {}, () => {});
            ({ state, log: closeLog } = await closingP);
          }
        }
        // S1-11: Do not persist expiry or overwrite state if ceiling/policy changed during the keepalive turn.
        if ((ka.policyAborted || ka.policyStale()) && current()) {
          nextTurn.set(key, sweep + Math.min(KEEPALIVE_RETRY_MS, every));
          return;
        }
        if (ka.cancelled || !shown || !current()) return;
        const after = logins(email).find(l => l.id === login.id)!, at = URL.parse(shown.url);
        const onTargetOrigin = !!at && at.protocol === home.protocol && at.origin === home.origin;
        const hitLogoutNav = closeLog.some(e => e && !e.blocked && e.dispatch !== 'not_dispatched' && e.dispatch !== 'unknown' && (
          e.logoutNav === true ||
          (!(typeof e.extractorV === 'number' && e.extractorV >= 2) && typeof e.url === 'string' && (!e.dest || e.dest === 'document') && isLogoutPath(e.url))
        ));
        const shownSan = at ? sanitizeUrl(shown.url).url : '';
        const hasBlockedDoc = (u: string) => Boolean(u)
          && closeLog.some(e => e && Boolean(e.blocked) && e.dispatch === 'not_dispatched' && (!e.dest || e.dest === 'document') && typeof e.url === 'string' && e.url === u)
          && !closeLog.some(e => e && !e.blocked && e.dispatch !== 'not_dispatched' && typeof e.url === 'string' && e.url === u);
        const shownWasProxyBlocked = !shown.password && !hitLogoutNav && !!at && (
          (onTargetOrigin && isLogoutUrl(shown.url) && hasBlockedDoc(shownSan))
          || (!onTargetOrigin
            && (at.protocol === 'https:' || at.protocol === 'http:')
            && matchesAnyHost(effectiveSiteHosts(w), at.hostname)
            && (isDisallowedHost(kaDisallow, at.hostname) || matchesAnyHost(hardEx, at.hostname))
            && hasBlockedDoc(shownSan))
        );
        if (shownWasProxyBlocked) {
          nextTurn.set(key, sweep + Math.min(KEEPALIVE_RETRY_MS, every));
          return;
        }
        const pageOver = shown.password || !onTargetOrigin || isLogoutUrl(shown.url) || hitLogoutNav;
        if (!pageOver && state == null) {
          nextTurn.set(key, sweep + Math.min(KEEPALIVE_RETRY_MS, every));
          return;
        }
        const saveNowSec = nowMs() / 1000;
        const mergedResult = state != null ? mergeWritebackState(email, login.id, w, state, kaDisallow, hardEx) : null;
        // S2 P1#7: Determine expiry from fresh permitted browser state BEFORE merging withheld entries for persistence.
        const emptyState = mergedResult != null && !hasUsableBrowserState(loadedUsable ? mergedResult.freshTrimmed : mergedResult.state, saveNowSec);
        const over = pageOver || emptyState;
        saveLogin(email, over ? { ...after, expired: true } : after, over ? undefined : JSON.stringify(mergedResult!.state));
        if (over) console.log(`keeping ${email}'s login to ${site} alive: it expired, as ${shown.password ? 'a page asking for a password' : (isLogoutUrl(shown.url) || hitLogoutNav) ? 'a sign-out page' : emptyState ? 'an empty session' : 'a page elsewhere'} showed, at ${at && !hasCredentialEvidence(at.href) ? redactAuditTarget(at.origin + at.pathname) : redactEvidenceTarget(shown.url || '(empty)')}`);
      } catch (e) {
        if (ka?.policyAborted && current()) {
          nextTurn.set(key, sweep + Math.min(KEEPALIVE_RETRY_MS, every));
        } else if (!ka?.cancelled) {
          nextTurn.set(key, sweep + Math.min(KEEPALIVE_RETRY_MS, every));
          console.error(`keeping ${email}'s login to ${site} alive: ${redactEvidenceLabel((e as Error)?.message ?? String(e))}`);
        }
      } finally {
        queuedKeepAlives.delete(key);
        if (ka) activeKeepAlives.delete(key);
        releaseRef();
        lease?.release();
        if (entered) {
          turning--;
          turnWaiters.shift()?.();
        }
      }
    })());
  }
  await Promise.all(turns);
}

// A run's browsers at $RF_BROWSERS/NAME, its token's path: GET NAME/json/version, CDP's discovery, as Playwright's connect_over_cdp
// asks it; GET NAME/downloads/PATH, a file in that browser's machine; and the CDP websocket at NAME itself, passed to the service.
// $RF_BROWSERS itself says what's there and how it's used: the websites ticked for the run, by its runner's names for them.
const BROWSERS = `Each website ticked for this run is a browser signed in as your runner, at $RF_BROWSERS/NAME for Playwright's connect_over_cdp, NAME
being your runner's name for it; another runner may name the same website otherwise. The run's connections share its browser, and
where a website writes its state back, a run of your runner's that holds it makes another wait. A download is at
$RF_BROWSERS/NAME/downloads/PATH, PATH its path on the browser's machine; a file you upload is at most 50 MB.
When a page request is refused with "host not on the list" or "disallowed by policy", only an admin may update the website's hosts or deployment disallow list.
$RF_BROWSERS/print reaches nothing, for rendering to PDF with page.pdf(): your connections share it, so give each page a tab of its
own (new_page()).
Ticked for this run:`;
export async function serveBrowsers(b: Browsers, base: string, [site, what, ...path]: string[], req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'GET' && !site) {
    const { by, logins: ticked } = lender(b.inst, b.run);
    const mine = ticked.filter(l => l.startsWith('web:')).map(l => {
      const handle = l.slice(4), resolved = resolveLoginSite(by, handle);
      return resolved.site && resolved.site.status === 'active' && !isHostDisallowed(new URL(resolved.site.url).hostname) ? [handle, resolved.site] as const : null;
    }).filter((x): x is readonly [string, CatalogWebsite] => x !== null);
    return void res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(`${BROWSERS}\n${mine.map(([s, w]) => `  ${s}  ${redactEvidenceTarget(w.url)}`).join('\n') || '  no website'}\n`);
  }
  if (req.method === 'GET' && what === 'json' && path.join('/').replace(/\/$/, '') === 'version') {
    if (site !== PRINT) await b.lent(site);
    lender(b.inst, b.run);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ webSocketDebuggerUrl: `ws://${req.headers.host}${base}/${site}` }));
  }
  if (req.method === 'GET' && what === 'downloads') return b.download(site, path.map(decodeURIComponent).join('/'), res);
  throw new HttpError(404, `$RF_BROWSERS/${site} is the CDP address of this run's browser there; curl $RF_BROWSERS says how they're used`);
}

export async function upgradeBrowser(b: Browsers, site: string, req: IncomingMessage, socket: Duplex, head: Buffer) {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = await b.browser(site, socket);
      if (!id) {
        if (!socket.destroyed) socket.end(`HTTP/1.1 409 ${STATUS_CODES[409]}\r\ncontent-type: text/plain\r\n\r\nrun stopped\n`);
        return;
      }
      if (socket.destroyed) {
        b.abandoned(site, id);
        return;
      }
      if (b.connected(site, id, socket) === false) {
        if (socket.destroyed) return;
        continue;
      }
      passUpgrade(req, socket, head, `/sessions/${id}/cdp`, () => b.evictGone(site, id, socket));
      return;
    }
    if (!socket.destroyed) socket.end(`HTTP/1.1 503 ${STATUS_CODES[503]}\r\ncontent-type: text/plain\r\n\r\nbrowser closed while connecting\n`);
  } catch (e) {
    const status = (e as HttpError).status ?? 500;
    if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: text/plain\r\n\r\n${(e as Error).message}\n`);
  }
}
