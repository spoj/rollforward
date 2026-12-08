import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDomain } from 'tldts';
import {
  DEFAULT_HOST_PACKS,
  effectiveSiteHosts,
  type CatalogWebsite,
  type HostPack,
} from '../src/websites.ts';
import { normalizeHostname, parseHostPattern } from '../src/shared/hosts.ts';
import {
  isLogoutUrl,
  isSensitiveContainerKey,
  isSensitiveKey,
  isSensitiveValue,
  redactAuditTarget,
  sanitizePath,
} from '../src/redact.ts';

type LegacySite = {
  url?: string;
  hosts?: string[];
  writeback?: boolean;
  via?: string;
  header?: string;
  keepalive?: string;
  every?: number;
  added?: string;
};

type LegacyLogin = {
  id: string;
  kind: string;
  name?: string;
  site?: string;
  legacyHeader?: string;
  offers?: Array<{ id: string; name?: string }>;
  [k: string]: unknown;
};

type LegacyGrant = {
  workspace: string;
  person: string;
  site: string;
  reason?: string;
  at?: string;
  state: string;
  by?: string;
  decided?: string;
  text?: string;
  catalogSite?: string;
  [k: string]: unknown;
};

export type SanitizedUrlRecord = {
  catalogId: string;
  email: string;
  handle: string;
  origin: string;
  pathname: string;
  sanitizedUrl: string;
  strippedTransientParams: string[];
  strippedSensitiveParams: string[];
  archivedLogout: boolean;
  reason: string;
};

export type SuggestedPackRecord = {
  catalogId: string;
  pack: string;
  matchedHosts: string[];
  extraHosts: string[];
};

export type UrlChangeRecord = {
  catalogId: string;
  email: string;
  handle: string;
  activeSeries: number;
  pathnameChanged: boolean;
  strippedTransientParams: string[];
  strippedSensitiveParams: string[];
  sanitizedUrl: string;
  reason: string;
};

export type CuratedSiteSpec = {
  url: string;
  description?: string;
  packs?: string[];
  hosts?: string[];
  readOnlyHosts?: string[];
  writeback?: boolean;
  header?: string;
  via?: string;
  keepalive?: string;
  every?: number;
  status?: 'active' | 'archived';
  allowLoginUrl?: boolean;
  allowOriginChange?: boolean | string[];
};

export type CuratedOriginPathPrefixRule = {
  origin: string;
  pathPrefix: string;
  catalogId: string;
};

export type CuratedRecordMappings = {
  byPersonHandle?: Record<string, string>;
  byOriginHandle?: Record<string, string>;
  byOriginPathPrefix?: CuratedOriginPathPrefixRule[];
  byOrigin?: Record<string, string>;
  grantFallbackByHandle?: Record<string, string>;
};

export type CuratedMigrationSpec = {
  version: 1;
  allowUnmapped?: boolean;
  allowOriginChange?: boolean;
  hostPacks?: Record<string, HostPack>;
  sites: Record<string, CuratedSiteSpec>;
  recordMappings: CuratedRecordMappings;
};

export type MigrationPlan = {
  dataRoot: string;
  mode?: 'curated';
  scannedUsers: number;
  scannedRecords: number;
  hostPacks: Record<string, HostPack>;
  catalogSites: Record<string, CatalogWebsite>;
  loginUpdates: Array<{
    personHash: string;
    email: string;
    file: string;
    changes: Array<{ handle: string; catalogId: string; legacyHeader?: string }>;
  }>;
  grantUpdates: Array<{
    grantId: string;
    workspace: string;
    person: string;
    handle: string;
    catalogSite: string;
  }>;
  collisions: Array<{
    handle: string;
    origins: Array<{ origin: string; catalogId: string; users: number; activeSeries: number }>;
  }>;
  originSplits: Array<{
    origin: string;
    groups: Array<{
      catalogId: string;
      pathname: string;
      hasQuery: boolean;
      hasHash: boolean;
      header: string;
      users: number;
      activeSeries: number;
    }>;
  }>;
  multiAccountUsers: Array<{ email: string; catalogId: string; handles: string[] }>;
  flaggedHeaders: Array<{ origin: string; catalogId: string; handle: string; header: string; email: string; kept: boolean }>;
  flaggedMalformed: Array<{ email: string; handle: string; url: string; reason: string }>;
  sanitizedUrls: SanitizedUrlRecord[];
  urlChanges: UrlChangeRecord[];
  suggestedPacks: SuggestedPackRecord[];
  zeroSeriesReview: Array<{ catalogId: string; origin: string; users: number; reason: string }>;
  warnings: string[];
  errors: string[];
  seriesVerification: {
    activeSeriesCount: number;
    archivedSeriesCount: number;
    activeSelectionsChecked: number;
    activeSeriesPathnameChanges: number;
    activeSeriesUrlChanges: number;
    stateFilesPresent: number;
    stateFilesMissing: number;
    decryptionVerified: false;
    decryptionNote: string;
  };
  stats: {
    uniqueOrigins: number;
    catalogCount: number;
    activeCatalogCount: number;
    archivedCatalogCount: number;
    packsApplied: Record<string, number>;
    packsSuggestedCount: number;
    activeSeriesCount: number;
    archivedSeriesCount: number;
    activeSeriesPathnameChanges: number;
    loginsStamped: number;
    legacyHeadersStamped: number;
    grantsBackfilled: number;
    sanitizedUrlCount: number;
    errorCount: number;
    warningCount: number;
  };
};

export type ApplyOptions = {
  force?: boolean;
  onBeforeWrite?: (step: 'grants' | 'logins' | 'packs' | 'catalog', filePath: string) => void;
};

export type ApplyResult = {
  applied: true;
  alreadyComplete: boolean;
  grantsUpdated: number;
  loginFilesUpdated: number;
  packsWritten: boolean;
  catalogWritten: boolean;
};

export type ParsedCliArgs =
  | { kind: 'help' }
  | { kind: 'run'; dataRoot: string; mode: 'dry-run' | 'apply'; force: boolean; curated?: string }
  | { kind: 'error'; message: string };

const hashEmail = (email: string) => createHash('sha256').update(email).digest('hex').slice(0, 16);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const TRANSIENT_QUERY_PARAMS = new Set([
  '_adf.ctrl-state',
  '_adf.no-new-window-redirect',
  '_afrloop',
  '_afrwindowmode',
  '_afrwindowid',
  '_afrfs',
  '_afrmt',
  '_afrmfw',
  '_afrmfh',
  '_afrmfdw',
  '_afrmfdh',
  '_afrmfc',
  '_afrmfci',
  '_afrmfm',
  '_afrmfr',
  '_afrmfg',
  '_afrmfs',
  '_afrmfo',
  'jdeowpbackbuttonprotect',
]);

const PERSONAL_SENSITIVE_QUERY_PARAMS = new Set([
  'state',
  'xsdata',
  'sdata',
  'token',
  'code',
  'ovuser',
  'teamscid',
  'folderctid',
  'clickparams',
  'resumepath',
  'continuelink',
  'logouthost',
  'ruuid',
]);

const LOGOUT_SEGMENT_BROAD_RE = /(?:^|[^a-z])(?:logout|logoff|signout|sign[-_]?out|log[-_]?out)(?:$|[^a-z])/i;
const LOGIN_SEGMENT_RE = /(?:^|[^a-z])(?:login\d*|log[-_]?in|signin\d*|sign[-_]?in|authorization\.oauth2)(?:\.[a-z0-9]+)?$/i;
const CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_CATALOG_SLUG_LEN = 120;

const KNOWN_TYPO_HEADERS = new Set([
  'e1system',
  'air8portal',
  'homepage',
  'focusdaraextract',
  'mtdstatement',
  'powerbi',
]);

const SENSITIVE_REVIEW_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(citidirect|hsbcnet|db\.com|bank|treasury|bofa|jpmorgan|chase|wellsfargo|sc\.com|dbs\.com)/i, reason: 'banking/treasury domain with 0 active series' },
  { re: /(outlook\.|mail\.google|webmail|gmail\.com)/i, reason: 'webmail domain with 0 active series' },
  { re: /(-my\.sharepoint\.com|dropbox\.com|drive\.google\.com|wetransfer|box\.com)/i, reason: 'personal/cloud storage domain with 0 active series' },
];

const GENERIC_PATH_SEGMENTS = new Set([
  'faces', 'index', 'main', 'home', 'default', 'listing', 'portal', 'app', 'web', 'sites', 'lists', 'shared', 'documents', 'r', 'f', 'l',
]);

const MAX_SLUG_LEN = 64;

function slugify(raw: string, maxLen = MAX_SLUG_LEN): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen).replace(/-+$/g, '');
  return s && s !== 'print' ? s : 'site';
}

function hostDiscriminator(origin: string, slug: string): string {
  const host = URL.parse(origin)?.hostname.toLowerCase() ?? 'site';
  const labels = host.split('.').filter(Boolean);
  const nonTld = labels.length > 1 ? labels.slice(0, -1) : labels;
  const meaningful = nonTld.filter(p => p !== 'www' && p !== 'login' && p !== 'portal' && p !== 'app' && p !== slug);
  if (meaningful.length) return slugify(meaningful[0]);
  const first = nonTld[0];
  return slugify(first && first !== slug ? first : 'alt');
}

export function isLikelyHttpHeader(h: string): boolean {
  const trimmed = h.trim();
  if (!trimmed || !/^[a-z0-9-]+$/i.test(trimmed)) return false;
  if (trimmed.startsWith('-') || trimmed.endsWith('-') || trimmed.includes('--')) return false;
  return !KNOWN_TYPO_HEADERS.has(trimmed.toLowerCase());
}

export function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const stripped = pathname.replace(/\/+$/, '');
  return stripped || '/';
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function isMigrationLogoutUrl(raw: string): boolean {
  if (isLogoutUrl(raw)) return true;
  const u = URL.parse(raw);
  if (!u) return false;
  for (const rawSeg of u.pathname.split('/')) {
    if (!rawSeg) continue;
    let dec = rawSeg;
    try { dec = decodeURIComponent(rawSeg); } catch {}
    const baseRaw = rawSeg.split(/;|%3b/i)[0] ?? '';
    const baseDec = dec.split(';')[0] ?? '';
    if (LOGOUT_SEGMENT_BROAD_RE.test(baseRaw) || LOGOUT_SEGMENT_BROAD_RE.test(baseDec)) return true;
  }
  for (const [k] of u.searchParams) {
    if (k.toLowerCase() === 'logouthost') return true;
  }
  return false;
}

/**
 * Detect login/auth redirect page paths or SPA hash routes (e.g. /login, /login2.jsf, /SignIn.aspx,
 * /sessions/new, /as/authorization.oauth2, #/login) that break keepalive or OAuth entry when used as
 * an active catalog start URL. Intentionally inspects path/hash only (not hostname, e.g. login.example.com/).
 */
export function isLikelyLoginUrl(raw: string): boolean {
  const u = URL.parse(raw.trim());
  if (!u) return false;
  if (/\/sessions\/new(?:\/|$)/i.test(u.pathname)) return true;
  for (const rawSeg of u.pathname.split('/')) {
    if (!rawSeg) continue;
    let dec = rawSeg;
    try { dec = decodeURIComponent(rawSeg); } catch {}
    const baseRaw = rawSeg.split(/;|%3b/i)[0] ?? '';
    const baseDec = dec.split(';')[0] ?? '';
    if (LOGIN_SEGMENT_RE.test(baseRaw) || LOGIN_SEGMENT_RE.test(baseDec)) return true;
  }
  if (u.hash && u.hash.length > 1) {
    const hashPath = u.hash.slice(1).split('?')[0];
    for (const rawSeg of hashPath.split('/')) {
      if (!rawSeg) continue;
      let dec = rawSeg;
      try { dec = decodeURIComponent(rawSeg); } catch {}
      if (LOGIN_SEGMENT_RE.test(rawSeg) || LOGIN_SEGMENT_RE.test(dec)) return true;
    }
  }
  return false;
}

function isSensitiveParamPair(k: string, v: string, rawPair?: string): boolean {
  if (PERSONAL_SENSITIVE_QUERY_PARAMS.has(k.toLowerCase())) return true;
  if (isSensitiveKey(k) || isSensitiveContainerKey(k) || isSensitiveValue(k) || isSensitiveValue(v)) return true;
  if (rawPair) {
    const rawProbe = `https://check.invalid/?${rawPair}`;
    if (redactAuditTarget(rawProbe) !== rawProbe) return true;
  }
  const encProbe = `https://check.invalid/?${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
  if (redactAuditTarget(encProbe) !== encProbe) return true;
  return false;
}

/**
 * Exact mirror of src/browsers.ts POST /websites validation (assertSafeWebsiteUrl + assertNotLogoutUrl + https/hostname rules),
 * plus migration's broader logout-path detection (e.g. sso_Logout.sso).
 */
export function validateCatalogUrl(raw: string, field: 'url' | 'keepalive' = 'url'): string[] {
  const issues: string[] = [];
  const trimmed = raw.trim();
  if (!/^https:\/\/[^/]/.test(trimmed) || !URL.canParse(trimmed)) {
    return [`${field}: must be a valid https address`];
  }
  const u = new URL(trimmed);
  if (u.hostname.endsWith('.') || !normalizeHostname(u.hostname)) {
    issues.push(`${field}: invalid hostname or trailing dot`);
  }
  if (isMigrationLogoutUrl(trimmed)) {
    issues.push(`${field}: looks like a sign-out/logout link`);
  }
  if (u.username || u.password) {
    issues.push(`${field}: remove embedded username or password from the URL`);
  }
  const rawNoFrag = trimmed.split('#')[0];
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
        issues.push(`${field}: URL path contains . or .. segment`);
        break;
      }
    }
  }
  for (const seg of u.pathname.split('/')) {
    if (!seg) continue;
    let decSeg = seg;
    try { decSeg = decodeURIComponent(seg); } catch {}
    if (decSeg.includes(';')) {
      for (const part of decSeg.split(';').slice(1)) {
        const eq = part.indexOf('=');
        if (eq < 0) {
          if (isSensitiveValue(part)) issues.push(`${field}: credential or session matrix parameter in URL path`);
          continue;
        }
        const k = part.slice(0, eq), v = part.slice(eq + 1);
        if (isSensitiveKey(k) || isSensitiveContainerKey(k) || isSensitiveValue(k) || isSensitiveValue(v)) {
          issues.push(`${field}: credential or session matrix parameter (${isSensitiveValue(k) ? '[REDACTED]' : k}) in URL path`);
        }
      }
    }
    if (isSensitiveValue(decSeg)) {
      issues.push(`${field}: embedded credential token in URL path`);
    }
  }
  const sensitiveQueryNames = new Set<string>();
  for (const [k, v] of u.searchParams) {
    if (
      PERSONAL_SENSITIVE_QUERY_PARAMS.has(k.toLowerCase()) ||
      isSensitiveKey(k) ||
      isSensitiveContainerKey(k) ||
      isSensitiveValue(k) ||
      isSensitiveValue(v)
    ) {
      sensitiveQueryNames.add(isSensitiveValue(k) ? '[REDACTED]' : k);
    }
  }
  if (sensitiveQueryNames.size) {
    issues.push(`${field}: sensitive query parameter(s): ${[...sensitiveQueryNames].sort().join(', ')}`);
  }
  if (rawNoFrag && redactAuditTarget(rawNoFrag) !== rawNoFrag) {
    if (!sensitiveQueryNames.size) {
      issues.push(`${field}: contains credential or token parameter rejected by audit redactor`);
    }
  }
  if (u.hash && u.hash.length > 1) {
    const rawFrag = u.hash.slice(1);
    let decFrag = rawFrag;
    try { decFrag = decodeURIComponent(rawFrag); } catch {}
    if (isSensitiveValue(rawFrag) || isSensitiveValue(decFrag)) {
      issues.push(`${field}: credential token in URL fragment`);
    }
    const qIdx = rawFrag.indexOf('?');
    const hashPath = qIdx >= 0 ? rawFrag.slice(0, qIdx) : rawFrag;
    const hashQuery = qIdx >= 0 ? rawFrag.slice(qIdx + 1) : '';
    if (hashPath && sanitizePath(hashPath) !== hashPath) {
      issues.push(`${field}: credential or session token in URL fragment path`);
    }
    const paramCandidate = qIdx >= 0 ? hashQuery : (rawFrag.includes('=') ? rawFrag : '');
    if (paramCandidate) {
      const hashBadNames = new Set<string>();
      for (const [k, v] of new URLSearchParams(paramCandidate)) {
        if (
          PERSONAL_SENSITIVE_QUERY_PARAMS.has(k.toLowerCase()) ||
          isSensitiveKey(k) ||
          isSensitiveContainerKey(k) ||
          isSensitiveValue(k) ||
          isSensitiveValue(v)
        ) {
          hashBadNames.add(isSensitiveValue(k) ? '[REDACTED]' : k);
        }
      }
      if (hashBadNames.size) {
        issues.push(`${field}: sensitive fragment parameter(s): ${[...hashBadNames].sort().join(', ')}`);
      } else if (redactAuditTarget(`?${paramCandidate}`) !== `?${paramCandidate}`) {
        issues.push(`${field}: fragment parameter rejected by audit redactor`);
      }
    }
  }
  return issues;
}

function filterRawParamString(
  rawQuery: string,
  prefixForNames: string,
  stripSensitive: boolean,
): {
  keptRawPairs: string[];
  keptCanonicalPairs: Array<[string, string]>;
  strippedTransient: string[];
  strippedSensitive: string[];
} {
  const keptRawPairs: string[] = [];
  const keptCanonicalPairs: Array<[string, string]> = [];
  const strippedTransient: string[] = [];
  const strippedSensitive: string[] = [];
  if (!rawQuery) return { keptRawPairs, keptCanonicalPairs, strippedTransient, strippedSensitive };

  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawK = eq >= 0 ? part.slice(0, eq) : part;
    const rawV = eq >= 0 ? part.slice(eq + 1) : '';
    const k = safeDecode(rawK);
    const v = safeDecode(rawV);
    const safeK = isSensitiveValue(k) ? '[REDACTED]' : k;
    const nameLabel = prefixForNames ? `${prefixForNames}${safeK}` : safeK;
    if (TRANSIENT_QUERY_PARAMS.has(k.toLowerCase())) {
      if (!strippedTransient.includes(nameLabel)) strippedTransient.push(nameLabel);
      continue;
    }
    if (stripSensitive && isSensitiveParamPair(k, v, part)) {
      if (!strippedSensitive.includes(nameLabel)) strippedSensitive.push(nameLabel);
      continue;
    }
    keptRawPairs.push(part);
    keptCanonicalPairs.push([k, v]);
  }
  return { keptRawPairs, keptCanonicalPairs, strippedTransient, strippedSensitive };
}

type ProcessedUrl = {
  origin: string;
  normalizedPathname: string;
  canonicalQuery: string;
  canonicalHash: string;
  finalUrl: string;
  strippedTransientParams: string[];
  strippedSensitiveParams: string[];
  archivedLogout: boolean;
  validationErrors: string[];
  sanitizeReason: string;
};

function processLegacyUrl(rawUrl: string, activeSeries: number): ProcessedUrl | null {
  const trimmed = rawUrl.trim();
  if (!/^https:\/\/[^/]/.test(trimmed) || !URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' || parsed.hostname.endsWith('.') || !normalizeHostname(parsed.hostname)) return null;

  const origin = parsed.origin.toLowerCase();
  const normPath = normalizePathname(parsed.pathname);
  const logoutDetected = isMigrationLogoutUrl(trimmed);

  // Step 1: Strip ONLY transient params first, to verify whether an active-series URL still fails POST /websites validation.
  const hashIdx = trimmed.indexOf('#');
  const noFrag = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFrag = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const qIdx = noFrag.indexOf('?');
  const rawQuery = qIdx >= 0 ? noFrag.slice(qIdx + 1) : '';

  const transientOnlyQ = filterRawParamString(rawQuery, '', false);
  let transientOnlyHash = hashIdx >= 0 ? `#${rawFrag}` : '';
  const transientStripped = [...transientOnlyQ.strippedTransient];
  if (rawFrag) {
    const fqIdx = rawFrag.indexOf('?');
    if (fqIdx >= 0) {
      const hPath = rawFrag.slice(0, fqIdx);
      const hQuery = rawFrag.slice(fqIdx + 1);
      const tfh = filterRawParamString(hQuery, '#', false);
      for (const p of tfh.strippedTransient) if (!transientStripped.includes(p)) transientStripped.push(p);
      transientOnlyHash = tfh.keptRawPairs.length ? `#${hPath}?${tfh.keptRawPairs.join('&')}` : (hPath ? `#${hPath}` : '');
    } else if (rawFrag.includes('=')) {
      const tfh = filterRawParamString(rawFrag, '#', false);
      for (const p of tfh.strippedTransient) if (!transientStripped.includes(p)) transientStripped.push(p);
      transientOnlyHash = tfh.keptRawPairs.length ? `#${tfh.keptRawPairs.join('&')}` : '';
    }
  }
  const afterTransientUrl = `${origin}${parsed.pathname || '/'}${transientOnlyQ.keptRawPairs.length ? `?${transientOnlyQ.keptRawPairs.join('&')}` : ''}${transientOnlyHash}`;
  const issuesAfterTransient = validateCatalogUrl(afterTransientUrl, 'url');

  // Step 2: Strip sensitive query & fragment parameters (recording param NAMES only, NEVER values).
  const fullQ = filterRawParamString(rawQuery, '', true);
  const strippedSensitive = [...fullQ.strippedSensitive];
  let cleanHash = hashIdx >= 0 ? `#${rawFrag}` : '';
  let canonicalHash = cleanHash;
  if (rawFrag) {
    const fqIdx = rawFrag.indexOf('?');
    if (fqIdx >= 0) {
      const hPath = rawFrag.slice(0, fqIdx);
      const hQuery = rawFrag.slice(fqIdx + 1);
      const fh = filterRawParamString(hQuery, '#', true);
      for (const p of fh.strippedSensitive) if (!strippedSensitive.includes(p)) strippedSensitive.push(p);
      cleanHash = fh.keptRawPairs.length ? `#${hPath}?${fh.keptRawPairs.join('&')}` : (hPath ? `#${hPath}` : '');
      const sortedH = [...fh.keptCanonicalPairs].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      canonicalHash = sortedH.length
        ? `#${hPath}?${sortedH.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : (hPath ? `#${hPath}` : '');
    } else if (rawFrag.includes('=')) {
      const fh = filterRawParamString(rawFrag, '#', true);
      for (const p of fh.strippedSensitive) if (!strippedSensitive.includes(p)) strippedSensitive.push(p);
      cleanHash = fh.keptRawPairs.length ? `#${fh.keptRawPairs.join('&')}` : '';
      const sortedH = [...fh.keptCanonicalPairs].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      canonicalHash = sortedH.length
        ? `#${sortedH.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : '';
    }
  }

  let finalUrl = `${origin}${parsed.pathname || '/'}${fullQ.keptRawPairs.length ? `?${fullQ.keptRawPairs.join('&')}` : ''}${cleanHash}`;
  let finalNormPath = normPath;
  const sortedQ = [...fullQ.keptCanonicalPairs].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  let canonicalQuery = sortedQ.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  let archivedLogout = false;
  let sanitizeReason = '';
  const validationErrors: string[] = [];

  if (logoutDetected || isMigrationLogoutUrl(finalUrl)) {
    if (activeSeries === 0) {
      finalUrl = `${origin}/`;
      finalNormPath = '/';
      canonicalQuery = '';
      canonicalHash = '';
      archivedLogout = true;
      sanitizeReason = 'logout URL with 0 active series sanitized to origin root and archived';
    } else {
      validationErrors.push(`active-series URL is a logout link and cannot be published automatically`);
      sanitizeReason = 'logout URL on active series (fatal)';
    }
  } else if (activeSeries > 0 && issuesAfterTransient.length > 0) {
    // S3-02: Active series URL still fails POST /websites validation after stripping transient params -> fatal on --apply.
    for (const issue of issuesAfterTransient) {
      validationErrors.push(`active-series URL fails catalog validation after stripping transient params (${issue})`);
    }
    sanitizeReason = strippedSensitive.length
      ? `active-series URL had sensitive param(s) [${strippedSensitive.join(', ')}]`
      : `active-series URL fails validation`;
  } else {
    const remainingIssues = validateCatalogUrl(finalUrl, 'url');
    if (remainingIssues.length > 0) {
      for (const issue of remainingIssues) validationErrors.push(issue);
    } else if (strippedSensitive.length > 0) {
      sanitizeReason = `stripped sensitive query/fragment param(s): ${strippedSensitive.join(', ')}`;
    }
  }

  return {
    origin,
    normalizedPathname: finalNormPath,
    canonicalQuery,
    canonicalHash,
    finalUrl,
    strippedTransientParams: transientStripped,
    strippedSensitiveParams: strippedSensitive,
    archivedLogout,
    validationErrors,
    sanitizeReason,
  };
}

function cleanPathSegmentHint(pathname: string): string {
  const segs = pathname
    .split('/')
    .filter(Boolean)
    .map(seg => {
      let dec = seg;
      try { dec = decodeURIComponent(seg); } catch {}
      const noExt = dec.replace(/\.(?:maf|jsf|jsp|aspx?|php|html?|xhtml|do|nsf|xsp|sso|cfm|action|cgi)$/i, '');
      return slugify(noExt);
    })
    .filter(s => s && s !== 'site');

  for (let i = segs.length - 1; i >= 0; i--) {
    if (!GENERIC_PATH_SEGMENTS.has(segs[i]) && !/^\d+$/.test(segs[i])) {
      return segs[i].slice(0, 28).replace(/-+$/g, '') || 'path';
    }
  }
  return segs.length ? segs[segs.length - 1].slice(0, 28).replace(/-+$/g, '') : '';
}

function cleanSecondaryHint(pathname: string, canonicalQuery: string, canonicalHash: string, keptHeader: string): string {
  const pathHint = cleanPathSegmentHint(pathname);
  if (pathHint) return pathHint;
  if (canonicalQuery) {
    const params = new URLSearchParams(canonicalQuery);
    for (const key of ['cmp', 'selectedCompanyId', 'mi', 'RENDER_MAFLET', 'appKind', 'id']) {
      const v = params.get(key);
      if (v) {
        const s = slugify(v).slice(0, 20).replace(/-+$/g, '');
        if (s && s !== 'site') return s;
      }
    }
    const firstKey = params.keys().next().value;
    if (firstKey) {
      const s = slugify(firstKey).slice(0, 20).replace(/-+$/g, '');
      if (s && s !== 'site') return s;
    }
  }
  if (canonicalHash) {
    const hHint = cleanPathSegmentHint(canonicalHash.replace(/^#/, '').split('?')[0]);
    if (hHint) return hHint;
  }
  if (!keptHeader && pathname === '/') return 'root';
  return '';
}

function matchFullHostPacksOnly(
  startHost: string,
  extraHosts: readonly string[],
  packs: Readonly<Record<string, HostPack>>,
): {
  matchedPacks: string[];
  remainingHosts: string[];
  suggestedPacks: Array<{ pack: string; matchedHosts: string[]; extraHosts: string[] }>;
} {
  const normalizedExtra = [...new Set(extraHosts.map(h => normalizeHostname(h) ?? h.trim().toLowerCase()).filter(h => h && h !== startHost))].sort();
  const allCovered = new Set<string>([startHost, ...normalizedExtra]);
  const matchedPacks: string[] = [];
  const packCoveredExtra = new Set<string>();
  const suggestedPacks: Array<{ pack: string; matchedHosts: string[]; extraHosts: string[] }> = [];

  for (const [name, pack] of Object.entries(packs).sort(([a], [b]) => a.localeCompare(b))) {
    const pHosts = [...new Set(pack.hosts.map(h => normalizeHostname(h) ?? h.trim().toLowerCase()).filter(Boolean))];
    if (!pHosts.length) continue;
    const hits = pHosts.filter(h => allCovered.has(h));
    const missing = pHosts.filter(h => !allCovered.has(h));
    if (missing.length === 0) {
      // S3-11: Auto-substitute ONLY when 100% of the pack's effective hosts are already covered!
      matchedPacks.push(name);
      for (const h of pHosts) {
        if (h !== startHost) packCoveredExtra.add(h);
      }
    } else if (hits.length >= 2) {
      // Partial match (>=2 matching hosts, <100% coverage): dry-run suggestion ONLY, zero widening!
      suggestedPacks.push({ pack: name, matchedHosts: hits.sort(), extraHosts: missing.sort() });
    }
  }

  return {
    matchedPacks,
    remainingHosts: normalizedExtra.filter(h => !packCoveredExtra.has(h)),
    suggestedPacks,
  };
}

function readJsonChecked(path: string, label: string, errors: string[]): { ok: true; value: unknown } | { ok: false } {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    errors.push(`${label}: refusing to read symlink`);
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (e) {
    errors.push(`${label}: invalid JSON (${(e as Error).message})`);
    return { ok: false };
  }
}

type TreeMeta = {
  workspaces: Record<string, { name?: string; archived?: boolean }>;
  series: Record<string, { name?: string; workspace?: string; archived?: boolean }>;
};

function loadTreeMeta(rf: string, errors: string[]): TreeMeta | null {
  const treePath = join(rf, 'tree.json');
  if (!existsSync(treePath)) return null;
  const parsed = readJsonChecked(treePath, '.rf/tree.json', errors);
  if (!parsed.ok) return null;
  if (!isPlainObject(parsed.value)) {
    errors.push('.rf/tree.json: expected a JSON object');
    return null;
  }
  const env = parsed.value;
  if (
    env.format !== 'rollforward-series-owner' ||
    env.version !== 2 ||
    env.state !== 'complete' ||
    !isPlainObject(env.tree) ||
    !isPlainObject(env.tree.workspaces) ||
    !isPlainObject(env.tree.series)
  ) {
    errors.push('.rf/tree.json: expected complete v2 rollforward-series-owner envelope (version=2, state="complete") with tree.workspaces and tree.series');
    return null;
  }
  return {
    workspaces: env.tree.workspaces as TreeMeta['workspaces'],
    series: env.tree.series as TreeMeta['series'],
  };
}

function canonicalCatalogForCompare(raw: unknown): string | null {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.sites)) return null;
  const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');
  const out: Record<string, unknown> = Object.create(null);
  for (const slug of Object.keys(raw.sites).sort()) {
    const s = raw.sites[slug];
    if (!isPlainObject(s)) return null;
    if (typeof s.url !== 'string' || validateCatalogUrl(s.url, 'url').length > 0) return null;
    if (s.status !== 'active' && s.status !== 'archived') return null;
    if (!isStrArray(s.hosts)) return null;
    if (s.packs !== undefined && !isStrArray(s.packs)) return null;
    if (s.readOnlyHosts !== undefined && !isStrArray(s.readOnlyHosts)) return null;
    if (typeof s.writeback !== 'boolean') return null;
    if (s.description !== undefined && typeof s.description !== 'string') return null;
    if (s.header !== undefined && typeof s.header !== 'string') return null;
    if (s.via !== undefined && typeof s.via !== 'string') return null;
    if (s.keepalive !== undefined && typeof s.keepalive !== 'string') return null;
    if (s.every !== undefined && (typeof s.every !== 'number' || !Number.isFinite(s.every) || s.every <= 0)) return null;
    if (s.generation !== undefined && (typeof s.generation !== 'number' || !Number.isInteger(s.generation) || s.generation < 0)) return null;
    if (s.updated_by !== undefined && typeof s.updated_by !== 'string') return null;
    out[slug] = {
      url: s.url,
      description: s.description ?? '',
      packs: s.packs ? [...s.packs].sort() : [],
      hosts: [...s.hosts].sort(),
      readOnlyHosts: s.readOnlyHosts ? [...s.readOnlyHosts].sort() : [],
      writeback: s.writeback,
      header: s.header ?? '',
      via: s.via ?? '',
      keepalive: s.keepalive ?? '',
      every: s.every ?? 0,
      status: s.status,
      generation: s.generation ?? 0,
      updated_by: s.updated_by ?? '',
    };
  }
  return JSON.stringify({ version: 1, sites: out });
}

function canonicalPacksForCompare(raw: unknown): string | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const name of Object.keys(raw).sort()) {
    const p = raw[name];
    if (!isPlainObject(p) || !Array.isArray(p.hosts) || !p.hosts.every(h => typeof h === 'string')) return null;
    if (p.description !== undefined && typeof p.description !== 'string') return null;
    out[name] = {
      description: p.description ?? '',
      hosts: [...p.hosts].map(h => h.trim().toLowerCase()).sort(),
    };
  }
  return JSON.stringify(out);
}

let tmpCounter = 0;

function assertNotSymlink(targetPath: string, label?: string): void {
  if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink${label ? ` (${label})` : ''}: ${targetPath}`);
  }
}

function replaceFileMigration(targetPath: string, data: string): void {
  assertNotSymlink(dirname(targetPath), 'parent directory');
  assertNotSymlink(targetPath, 'target file');
  const tmpPath = `${targetPath}.migrate.${process.pid}.${++tmpCounter}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmpPath, targetPath);
    const dirFd = openSync(dirname(targetPath), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function assertNoActiveServerOrLock(rf: string): void {
  assertNotSymlink(rf, '.rf directory');
  const pidPath = join(rf, 'server.pid');
  assertNotSymlink(pidPath, '.rf/server.pid');
  if (existsSync(pidPath)) {
    const rawPid = readFileSync(pidPath, 'utf8').trim();
    const pid = Number.parseInt(rawPid, 10);
    if (isPidAlive(pid)) {
      throw new Error(
        `Refusing to apply: active server PID ${pid} found in ${pidPath}. Stop rollforward v0.14.0 and verify exit before applying migration.`,
      );
    }
  }
}

export function planWebsiteMigration(dataRoot: string): MigrationPlan {
  const root = resolve(dataRoot);
  const rf = join(root, '.rf');
  const peopleDir = join(rf, 'people');
  const usersPath = join(rf, 'users.json');
  const grantsPath = join(rf, 'grants.json');
  const existingPacksPath = join(rf, 'host-packs.json');

  const errors: string[] = [];
  const warnings: string[] = [];

  const rfStat = lstatSync(rf, { throwIfNoEntry: false });
  if (rfStat?.isSymbolicLink()) {
    errors.push(`${rf}: refusing to follow symlinked .rf directory`);
  } else if (!rfStat || !rfStat.isDirectory()) {
    errors.push(`${rf}: missing .rf directory`);
  } else {
    const pidPath = join(rf, 'server.pid');
    const pidStat = lstatSync(pidPath, { throwIfNoEntry: false });
    if (pidStat?.isSymbolicLink()) {
      errors.push(`${pidPath}: refusing to follow symlinked server.pid`);
    } else if (pidStat) {
      const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        warnings.push(`Active server PID ${pid} detected in .rf/server.pid — stop rollforward v0.14.0 and verify exit before applying migration`);
      }
    }
    if (lstatSync(peopleDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      errors.push(`${peopleDir}: refusing to follow symlinked people directory`);
    }
  }

  // 1. Validate and load users.json
  const hashToEmail = new Map<string, string>();
  const knownUsers = new Set<string>();
  if (existsSync(usersPath)) {
    const res = readJsonChecked(usersPath, '.rf/users.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/users.json: expected a JSON object');
      } else {
        for (const email of Object.keys(res.value)) {
          hashToEmail.set(hashEmail(email), email);
          knownUsers.add(email);
        }
      }
    }
  }

  // 2. Validate and load host-packs.json (if present), else DEFAULT_HOST_PACKS
  let packsForMatching: Record<string, HostPack> = Object.create(null);
  for (const [k, v] of Object.entries(DEFAULT_HOST_PACKS)) {
    packsForMatching[k] = { ...v, hosts: [...v.hosts] };
  }
  if (existsSync(existingPacksPath)) {
    const res = readJsonChecked(existingPacksPath, '.rf/host-packs.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/host-packs.json: expected a JSON object');
      } else {
        const loaded: Record<string, HostPack> = Object.create(null);
        for (const [packName, rawPack] of Object.entries(res.value)) {
          if (!isPlainObject(rawPack) || !Array.isArray(rawPack.hosts) || !rawPack.hosts.every(h => typeof h === 'string')) {
            errors.push(`.rf/host-packs.json: invalid pack definition for "${packName}"`);
            continue;
          }
          loaded[packName] = {
            ...(typeof rawPack.description === 'string' ? { description: rawPack.description } : {}),
            hosts: [...rawPack.hosts],
            ...(typeof rawPack.updated_by === 'string' ? { updated_by: rawPack.updated_by } : {}),
            ...(typeof rawPack.updated_at === 'string' ? { updated_at: rawPack.updated_at } : {}),
          };
        }
        packsForMatching = loaded;
      }
    }
  }

  // 3. Validate and load grants.json
  const grantsMap = new Map<string, LegacyGrant>();
  const approvedGrantsByKey = new Set<string>();
  if (existsSync(grantsPath)) {
    const res = readJsonChecked(grantsPath, '.rf/grants.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/grants.json: expected a JSON object');
      } else {
        for (const [grantId, rawGrant] of Object.entries(res.value)) {
          if (
            !isPlainObject(rawGrant) ||
            typeof rawGrant.workspace !== 'string' ||
            typeof rawGrant.person !== 'string' ||
            typeof rawGrant.site !== 'string' ||
            typeof rawGrant.state !== 'string'
          ) {
            errors.push(`.rf/grants.json: invalid grant shape for "${grantId}"`);
            continue;
          }
          const g = rawGrant as LegacyGrant;
          grantsMap.set(grantId, g);
          if (g.state === 'approved') {
            approvedGrantsByKey.add(`${g.workspace}\n${g.person}\n${g.site}`);
          }
        }
      }
    }
  }

  // 4. Enumerate series (authoritative tree.json if present, else series/* directory)
  const treeMeta = loadTreeMeta(rf, errors);
  const seriesRoot = join(root, 'series');
  const seriesIds: string[] = [];
  if (treeMeta) {
    seriesIds.push(...Object.keys(treeMeta.series).sort());
  } else if (existsSync(seriesRoot)) {
    for (const sid of readdirSync(seriesRoot).sort()) {
      const st = lstatSync(join(seriesRoot, sid), { throwIfNoEntry: false });
      if (st?.isDirectory()) seriesIds.push(sid);
    }
  }

  type ActiveSeriesSelection = {
    seriesId: string;
    workspace: string;
    owner: string;
    ownerHash: string;
    handle: string;
  };
  const activeSeriesSelections: ActiveSeriesSelection[] = [];
  const activeSeriesByUserHandle = new Map<string, number>();
  let activeSeriesCount = 0;
  let archivedSeriesCount = 0;

  for (const sid of seriesIds) {
    const sf = join(seriesRoot, sid, 'series.json');
    if (!existsSync(sf)) {
      if (treeMeta) errors.push(`series/${sid}/series.json: missing series settings referenced by .rf/tree.json`);
      continue;
    }
    const res = readJsonChecked(sf, `series/${sid}/series.json`, errors);
    if (!res.ok) continue;
    if (!isPlainObject(res.value)) {
      errors.push(`series/${sid}/series.json: expected a JSON object`);
      continue;
    }
    const s = res.value as Record<string, unknown>;
    if (s.consent !== undefined) {
      if (!isPlainObject(s.consent)) {
        errors.push(`series/${sid}/series.json: invalid consent object`);
        continue;
      }
      if (s.consent.logins !== undefined && (!Array.isArray(s.consent.logins) || !s.consent.logins.every(x => typeof x === 'string'))) {
        errors.push(`series/${sid}/series.json: consent.logins must be an array of strings`);
        continue;
      }
    }
    const treeSeries = treeMeta?.series[sid];
    const wsId = typeof treeSeries?.workspace === 'string'
      ? treeSeries.workspace
      : (isPlainObject(s.consent) && typeof s.consent.workspace === 'string' ? s.consent.workspace : '');
    const treeWs = wsId && treeMeta ? treeMeta.workspaces[wsId] : undefined;
    const isArchived = Boolean(
      treeSeries?.archived ||
      treeWs?.archived ||
      s.archived === true ||
      s.seriesArchived === true ||
      s.wsArchived === true,
    );

    const consentLogins: string[] = isPlainObject(s.consent) && Array.isArray(s.consent.logins)
      ? (s.consent.logins as string[])
      : [];
    const webHandles = consentLogins.filter(l => l.startsWith('web:')).map(l => l.slice(4));
    if (!webHandles.length) continue;

    if (isArchived) {
      archivedSeriesCount++;
      continue;
    }

    activeSeriesCount++;
    const owner = typeof s.owner === 'string' ? s.owner.trim() : '';
    if (!owner) {
      errors.push(`series/${sid}/series.json: active series has web:* consent ticks (${webHandles.join(', ')}) but no owner`);
      continue;
    }
    if (!knownUsers.has(owner)) {
      errors.push(`series/${sid}/series.json: active series owner "${owner}" is missing from .rf/users.json`);
    }
    const consentObj = s.consent as Record<string, unknown>;
    if (typeof consentObj.by !== 'string' || consentObj.by !== owner) {
      errors.push(`series/${sid}/series.json: active series consent.by does not match owner "${owner}"`);
    }
    if (typeof consentObj.workspace !== 'string' || !consentObj.workspace || (treeSeries?.workspace && consentObj.workspace !== treeSeries.workspace)) {
      errors.push(`series/${sid}/series.json: active series consent.workspace does not match authoritative workspace${treeSeries?.workspace ? ` "${treeSeries.workspace}"` : ''}`);
    }
    const ownerHash = hashEmail(owner);
    for (const handle of webHandles) {
      const k = `${ownerHash}\n${handle}`;
      activeSeriesByUserHandle.set(k, (activeSeriesByUserHandle.get(k) ?? 0) + 1);
      activeSeriesSelections.push({ seriesId: sid, workspace: wsId, owner, ownerHash, handle });
    }
  }

  // 5. Scan & validate all people/*/websites.json
  type RecordEntry = {
    personHash: string;
    email: string;
    handle: string;
    raw: LegacySite;
    rawUrl: string;
    processed: ProcessedUrl;
    keptHeader: string;
    rawHeader: string;
    via: string;
    activeSeries: number;
    groupKey: string;
  };

  const groups = new Map<string, RecordEntry[]>();
  const legacyEntryByUserHandle = new Map<string, RecordEntry>();
  const flaggedMalformed: MigrationPlan['flaggedMalformed'] = [];
  const allUniqueOrigins = new Set<string>();
  let scannedUsers = 0;
  let scannedRecords = 0;

  if (existsSync(peopleDir)) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const pDir = join(peopleDir, personHash);
      if (!lstatSync(pDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const wf = join(pDir, 'websites.json');
      if (!existsSync(wf)) continue;
      scannedUsers++;
      const email = hashToEmail.get(personHash) ?? personHash;
      const res = readJsonChecked(wf, `.rf/people/${personHash}/websites.json (${email})`, errors);
      if (!res.ok) {
        flaggedMalformed.push({ email, handle: '*', url: '', reason: 'unparseable websites.json' });
        continue;
      }
      if (!isPlainObject(res.value)) {
        errors.push(`.rf/people/${personHash}/websites.json (${email}): expected a JSON object`);
        flaggedMalformed.push({ email, handle: '*', url: '', reason: 'websites.json is not a JSON object' });
        continue;
      }
      const rawMap = res.value as Record<string, unknown>;
      for (const [handle, rawVal] of Object.entries(rawMap)) {
        scannedRecords++;
        if (!isPlainObject(rawVal)) {
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": entry is not a JSON object`);
          flaggedMalformed.push({ email, handle, url: '', reason: 'site entry is not a JSON object' });
          continue;
        }
        const raw = rawVal as LegacySite;
        if (raw.hosts !== undefined && (!Array.isArray(raw.hosts) || !raw.hosts.every(h => typeof h === 'string'))) {
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": hosts must be an array of strings`);
          flaggedMalformed.push({ email, handle, url: '', reason: 'hosts is not a string array' });
          continue;
        }
        const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
        const activeSeries = activeSeriesByUserHandle.get(`${personHash}\n${handle}`) ?? 0;
        const processed = processLegacyUrl(rawUrl, activeSeries);
        if (!processed) {
          flaggedMalformed.push({ email, handle, url: '', reason: 'invalid or non-https URL' });
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": invalid or non-https URL`);
          continue;
        }
        if (raw.keepalive !== undefined && typeof raw.keepalive === 'string' && raw.keepalive.trim()) {
          const ka = raw.keepalive.trim();
          const parsedKa = URL.parse(ka, processed.finalUrl);
          if (!parsedKa || parsedKa.origin.toLowerCase() !== processed.origin) {
            errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": invalid keepalive URL (must resolve to the same origin)`);
          } else {
            const kaIssues = validateCatalogUrl(parsedKa.href, 'keepalive');
            if (kaIssues.length) {
              errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": invalid keepalive URL (${kaIssues.join('; ')})`);
            }
          }
        }
        allUniqueOrigins.add(processed.origin);

        const rawHeader = typeof raw.header === 'string' ? raw.header.trim() : '';
        const keptHeader = rawHeader && isLikelyHttpHeader(rawHeader) ? rawHeader.toLowerCase() : '';
        const via = typeof raw.via === 'string' ? raw.via.trim() : '';
        const writeback = raw.writeback !== false;
        const rawKeepalive = typeof raw.keepalive === 'string' ? raw.keepalive.trim() : '';
        const resolvedKeepalive = rawKeepalive
          ? (URL.parse(rawKeepalive, processed.finalUrl)?.href ?? rawKeepalive)
          : '';
        const every = typeof raw.every === 'number' && Number.isFinite(raw.every) && raw.every > 0 ? raw.every : 0;
        const groupKey = [
          processed.origin,
          processed.normalizedPathname,
          processed.canonicalQuery,
          processed.canonicalHash,
          keptHeader,
          via,
          writeback ? 'wb1' : 'wb0',
          resolvedKeepalive,
          String(every),
          processed.archivedLogout ? 'archived-logout' : 'active',
        ].join('\0');

        const entry: RecordEntry = {
          personHash,
          email,
          handle,
          raw,
          rawUrl,
          processed,
          keptHeader,
          rawHeader,
          via,
          activeSeries,
          groupKey,
        };
        legacyEntryByUserHandle.set(`${personHash}\n${handle}`, entry);
        let list = groups.get(groupKey);
        if (!list) groups.set(groupKey, list = []);
        list.push(entry);
      }
    }
  }

  // 6. Compute per-group metadata and deterministic human-friendly slug assignment
  type GroupMeta = {
    groupKey: string;
    origin: string;
    normalizedPathname: string;
    canonicalQuery: string;
    canonicalHash: string;
    keptHeader: string;
    archivedLogout: boolean;
    totalSeries: number;
    entries: RecordEntry[];
    rankedSlugs: string[];
    preferredSlug: string;
    baseSlug: string;
  };

  const groupMetas: GroupMeta[] = [];
  const preferredSlugToOrigins = new Map<string, Set<string>>();

  for (const [groupKey, entries] of groups) {
    const counts = new Map<string, { users: number; series: number }>();
    let totalSeries = 0;
    for (const e of entries) {
      totalSeries += e.activeSeries;
      const slug = slugify(e.handle);
      const c = counts.get(slug) ?? { users: 0, series: 0 };
      c.users++;
      c.series += e.activeSeries;
      counts.set(slug, c);
    }
    const rankedSlugs = [...counts.entries()]
      .sort((a, b) => (b[1].users - a[1].users) || (b[1].series - a[1].series) || a[0].localeCompare(b[0]))
      .map(([slug]) => slug);
    const preferredSlug = rankedSlugs[0];
    const first = entries[0];
    const meta: GroupMeta = {
      groupKey,
      origin: first.processed.origin,
      normalizedPathname: first.processed.normalizedPathname,
      canonicalQuery: first.processed.canonicalQuery,
      canonicalHash: first.processed.canonicalHash,
      keptHeader: first.keptHeader,
      archivedLogout: first.processed.archivedLogout,
      totalSeries,
      entries,
      rankedSlugs,
      preferredSlug,
      baseSlug: preferredSlug,
    };
    groupMetas.push(meta);

    let origSet = preferredSlugToOrigins.get(preferredSlug);
    if (!origSet) preferredSlugToOrigins.set(preferredSlug, origSet = new Set());
    origSet.add(meta.origin);
  }

  const crossOriginCollidingSlugs = new Set<string>();
  for (const [slug, origSet] of preferredSlugToOrigins) {
    if (origSet.size > 1) crossOriginCollidingSlugs.add(slug);
  }

  for (const m of groupMetas) {
    if (crossOriginCollidingSlugs.has(m.preferredSlug)) {
      const disc = hostDiscriminator(m.origin, m.preferredSlug);
      if (disc === m.preferredSlug) {
        m.baseSlug = m.preferredSlug;
      } else {
        const suffix = `-${disc.slice(0, 24).replace(/-+$/g, '') || 'alt'}`;
        const stem = slugify(m.preferredSlug, Math.max(1, MAX_SLUG_LEN - suffix.length));
        m.baseSlug = slugify(`${stem}${suffix}`, MAX_SLUG_LEN);
      }
    }
  }

  // Sort groups: highest active series first, then user count, then deterministic key.
  // Primary claimants for each (origin, baseSlug) claim baseSlug first; secondary groups on the same origin
  // prefer their own unused legacy slug, falling back to <baseSlug>-<cleanPathSegment> or <baseSlug>-<n>.
  const byOriginBase = new Map<string, GroupMeta[]>();
  for (const m of groupMetas) {
    const k = `${m.origin}\0${m.baseSlug}`;
    let list = byOriginBase.get(k);
    if (!list) byOriginBase.set(k, list = []);
    list.push(m);
  }
  const primaryGroups: GroupMeta[] = [];
  const secondaryGroups: GroupMeta[] = [];
  for (const list of byOriginBase.values()) {
    list.sort((a, b) =>
      (b.totalSeries - a.totalSeries) ||
      (b.entries.length - a.entries.length) ||
      a.groupKey.localeCompare(b.groupKey),
    );
    primaryGroups.push(list[0]);
    for (let i = 1; i < list.length; i++) secondaryGroups.push(list[i]);
  }

  primaryGroups.sort((a, b) =>
    (b.totalSeries - a.totalSeries) ||
    (b.entries.length - a.entries.length) ||
    a.baseSlug.localeCompare(b.baseSlug) ||
    a.origin.localeCompare(b.origin) ||
    a.groupKey.localeCompare(b.groupKey),
  );
  secondaryGroups.sort((a, b) =>
    (b.totalSeries - a.totalSeries) ||
    (b.entries.length - a.entries.length) ||
    a.origin.localeCompare(b.origin) ||
    a.groupKey.localeCompare(b.groupKey),
  );

  const usedSlugs = new Set<string>();
  const groupToCatalogId = new Map<string, string>();

  const claimUnique = (candidate: string): string => {
    const clean = slugify(candidate, MAX_SLUG_LEN);
    if (!usedSlugs.has(clean)) {
      usedSlugs.add(clean);
      return clean;
    }
    for (let i = 2; ; i++) {
      const suffix = `-${i}`;
      const stem = slugify(clean, Math.max(1, MAX_SLUG_LEN - suffix.length));
      const next = `${stem}${suffix}`;
      if (!usedSlugs.has(next)) {
        usedSlugs.add(next);
        return next;
      }
    }
  };

  for (const m of primaryGroups) {
    groupToCatalogId.set(m.groupKey, claimUnique(m.baseSlug));
  }

  for (const m of secondaryGroups) {
    // Prefer an unused distinct legacy slug from this secondary group's own handles (never stealing a cross-origin slug)
    const unusedOwnHandle = m.rankedSlugs.find(s => !usedSlugs.has(s) && !crossOriginCollidingSlugs.has(s));
    if (unusedOwnHandle) {
      usedSlugs.add(unusedOwnHandle);
      groupToCatalogId.set(m.groupKey, unusedOwnHandle);
      continue;
    }
    const hint = cleanSecondaryHint(m.normalizedPathname, m.canonicalQuery, m.canonicalHash, m.keptHeader);
    const candidate = hint && hint !== m.baseSlug ? `${m.baseSlug}-${hint}` : m.baseSlug;
    groupToCatalogId.set(m.groupKey, claimUnique(candidate));
  }

  // Record cross-origin collisions cleanly (one row per colliding legacy handle, using primary catalogId per origin)
  const collisions: MigrationPlan['collisions'] = [];
  for (const slug of [...crossOriginCollidingSlugs].sort()) {
    const matching = groupMetas
      .filter(m => m.preferredSlug === slug)
      .sort((a, b) => (b.totalSeries - a.totalSeries) || (b.entries.length - a.entries.length) || a.groupKey.localeCompare(b.groupKey));
    const byOriginAgg = new Map<string, { catalogId: string; users: number; activeSeries: number }>();
    for (const m of matching) {
      const prev = byOriginAgg.get(m.origin);
      if (!prev) {
        byOriginAgg.set(m.origin, {
          catalogId: groupToCatalogId.get(m.groupKey)!,
          users: m.entries.length,
          activeSeries: m.totalSeries,
        });
      } else {
        prev.users += m.entries.length;
        prev.activeSeries += m.totalSeries;
      }
    }
    const originsList = [...byOriginAgg.entries()]
      .sort((a, b) => (b[1].activeSeries - a[1].activeSeries) || a[0].localeCompare(b[0]))
      .map(([origin, info]) => ({ origin, ...info }));
    collisions.push({ handle: slug, origins: originsList });
  }

  // Record same-origin splits (origins that produced >1 catalog site)
  const groupsByOrigin = new Map<string, GroupMeta[]>();
  for (const m of groupMetas) {
    let arr = groupsByOrigin.get(m.origin);
    if (!arr) groupsByOrigin.set(m.origin, arr = []);
    arr.push(m);
  }
  const originSplits: MigrationPlan['originSplits'] = [];
  for (const [origin, list] of [...groupsByOrigin.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (list.length <= 1) continue;
    originSplits.push({
      origin,
      groups: list
        .map(m => ({
          catalogId: groupToCatalogId.get(m.groupKey)!,
          pathname: m.normalizedPathname,
          hasQuery: Boolean(m.canonicalQuery),
          hasHash: Boolean(m.canonicalHash),
          header: m.keptHeader,
          users: m.entries.length,
          activeSeries: m.totalSeries,
        }))
        .sort((a, b) => (b.activeSeries - a.activeSeries) || a.catalogId.localeCompare(b.catalogId)),
    });
  }

  // 7. Build catalogSites, host pack substitutions (100% coverage only), sanitizedUrls, urlChanges, headers
  const now = new Date().toISOString();
  const catalogSites: Record<string, CatalogWebsite> = Object.create(null);
  const flaggedHeaders: MigrationPlan['flaggedHeaders'] = [];
  const sanitizedUrls: SanitizedUrlRecord[] = [];
  const urlChanges: UrlChangeRecord[] = [];
  const suggestedPacks: SuggestedPackRecord[] = [];
  const zeroSeriesReview: MigrationPlan['zeroSeriesReview'] = [];
  const packsApplied: Record<string, number> = Object.create(null);
  const handleMapByPersonHash = new Map<string, Map<string, { catalogId: string; rawHeader: string; keptHeader: string }>>();

  const sortedMetas = [...groupMetas].sort((a, b) =>
    groupToCatalogId.get(a.groupKey)!.localeCompare(groupToCatalogId.get(b.groupKey)!),
  );

  for (const m of sortedMetas) {
    const catalogId = groupToCatalogId.get(m.groupKey)!;
    const rankedEntries = [...m.entries].sort(
      (a, b) => (b.activeSeries - a.activeSeries) || a.personHash.localeCompare(b.personHash) || a.handle.localeCompare(b.handle),
    );
    const startHost = new URL(m.origin).hostname.toLowerCase();
    const urlCounts = new Map<string, { series: number; count: number }>();
    const extraHosts = new Set<string>();
    let keepHeader: string | undefined;
    let keepVia: string | undefined;
    let keepAlive: string | undefined;
    let keepEvery: number | undefined;
    let earliestAdded = now;
    const writebacks = new Set<boolean>();

    for (const e of rankedEntries) {
      let pm = handleMapByPersonHash.get(e.personHash);
      if (!pm) handleMapByPersonHash.set(e.personHash, pm = new Map());
      pm.set(e.handle, { catalogId, rawHeader: e.rawHeader, keptHeader: e.keptHeader });

      const uc = urlCounts.get(e.processed.finalUrl) ?? { series: 0, count: 0 };
      uc.series += e.activeSeries;
      uc.count++;
      urlCounts.set(e.processed.finalUrl, uc);

      for (const h of e.raw.hosts ?? []) {
        const norm = normalizeHostname(h) ?? h.trim().toLowerCase();
        if (norm && norm !== startHost) extraHosts.add(norm);
      }

      if (e.rawHeader) {
        const kept = Boolean(e.keptHeader);
        flaggedHeaders.push({
          origin: m.origin,
          catalogId,
          handle: e.handle,
          header: e.rawHeader,
          email: e.email,
          kept,
        });
        if (kept && !keepHeader) keepHeader = e.keptHeader;
      }

      if (e.via && !keepVia) keepVia = e.via;
      if (e.raw.keepalive && !keepAlive) keepAlive = e.raw.keepalive;
      if (typeof e.raw.every === 'number' && e.raw.every > 0 && !keepEvery) keepEvery = e.raw.every;
      writebacks.add(e.raw.writeback !== false);
      if (e.raw.added && e.raw.added < earliestAdded) earliestAdded = e.raw.added;

      // Record validation errors (never including raw secret param values)
      for (const errMsg of e.processed.validationErrors) {
        errors.push(`${catalogId} (${e.email} web:${e.handle}): ${errMsg}`);
      }

      // Record sanitized URLs (param names ONLY, never values; omit rejected URLs completely)
      if (e.processed.strippedSensitiveParams.length > 0 || e.processed.archivedLogout) {
        sanitizedUrls.push({
          catalogId,
          email: e.email,
          handle: e.handle,
          origin: m.origin,
          pathname: e.processed.validationErrors.length ? '' : normalizePathname(new URL(e.rawUrl).pathname),
          sanitizedUrl: e.processed.validationErrors.length ? '' : e.processed.finalUrl,
          strippedTransientParams: e.processed.strippedTransientParams,
          strippedSensitiveParams: e.processed.strippedSensitiveParams,
          archivedLogout: e.processed.archivedLogout,
          reason: e.processed.sanitizeReason,
        });
        if (e.processed.archivedLogout) {
          warnings.push(`${catalogId} (${e.email} web:${e.handle}): logout URL sanitized to ${e.processed.finalUrl} and marked archived (0 active series)`);
        }
      }
    }

    const bestUrl = [...urlCounts.entries()].sort(
      (a, b) => (b[1].series - a[1].series) || (b[1].count - a[1].count) || a[0].localeCompare(b[0]),
    )[0][0];

    // S3-02 final check: every published catalog URL MUST pass POST /websites validation!
    const finalUrlIssues = validateCatalogUrl(bestUrl, 'url');
    if (finalUrlIssues.length && !m.entries.some(e => e.processed.validationErrors.length > 0)) {
      errors.push(`${catalogId}: final catalog URL failed validation (${finalUrlIssues.join('; ')})`);
    }

    // Track per-entry URL changes vs final chosen bestUrl (ignoring cosmetic bare-origin slash / empty-query equivalents)
    const bestHref = new URL(bestUrl).href;
    for (const e of rankedEntries) {
      const origHref = new URL(e.rawUrl).href;
      if (origHref !== bestHref || e.processed.strippedTransientParams.length > 0 || e.processed.strippedSensitiveParams.length > 0 || e.processed.archivedLogout) {
        const origNormPath = normalizePathname(new URL(e.rawUrl).pathname);
        const finalNormPath = normalizePathname(new URL(bestUrl).pathname);
        const pathnameChanged = origNormPath !== finalNormPath;
        const rejectedUrl = e.processed.validationErrors.length > 0 || finalUrlIssues.length > 0;
        const reasons: string[] = [];
        if (e.processed.archivedLogout) reasons.push('logout URL sanitized to origin root & archived');
        if (e.processed.strippedTransientParams.length) reasons.push(`stripped transient params [${e.processed.strippedTransientParams.join(', ')}]`);
        if (e.processed.strippedSensitiveParams.length) reasons.push(`stripped sensitive params [${e.processed.strippedSensitiveParams.join(', ')}]`);
        if (!reasons.length) reasons.push('URL normalized (trailing slash/query order)');
        urlChanges.push({
          catalogId,
          email: e.email,
          handle: e.handle,
          activeSeries: e.activeSeries,
          pathnameChanged,
          strippedTransientParams: e.processed.strippedTransientParams,
          strippedSensitiveParams: e.processed.strippedSensitiveParams,
          sanitizedUrl: rejectedUrl ? '' : bestUrl,
          reason: reasons.join('; '),
        });
      }
    }

    // S3-11: Auto-substitute packs ONLY on 100% effective host coverage; record partial matches as suggestions
    const { matchedPacks, remainingHosts, suggestedPacks: siteSuggestions } = matchFullHostPacksOnly(
      startHost,
      [...extraHosts],
      packsForMatching,
    );
    for (const p of matchedPacks) packsApplied[p] = (packsApplied[p] ?? 0) + 1;
    for (const s of siteSuggestions) suggestedPacks.push({ catalogId, ...s });

    const catalogEntry: CatalogWebsite = {
      url: bestUrl,
      ...(matchedPacks.length && { packs: matchedPacks }),
      hosts: remainingHosts.sort(),
      writeback: writebacks.has(true) || writebacks.size === 0,
      ...(keepHeader && { header: keepHeader }),
      ...(keepVia && { via: keepVia }),
      ...(keepAlive && { keepalive: keepAlive }),
      ...(keepEvery && { every: keepEvery }),
      status: m.archivedLogout ? 'archived' : 'active',
      generation: 0,
      added: earliestAdded,
      updated_by: 'migration',
      updated_at: now,
    };

    // S3-11 invariant check: effective hosts must NEVER exceed union of legacy hosts + startHost!
    const legacyUnion = new Set<string>([startHost, ...extraHosts]);
    const widened = effectiveSiteHosts(catalogEntry, packsForMatching).filter(h => !legacyUnion.has(h));
    if (widened.length) {
      errors.push(`${catalogId}: internal invariant failed — pack substitution widened hosts by [${widened.join(', ')}]`);
    }

    catalogSites[catalogId] = catalogEntry;

    if (m.totalSeries === 0 && !m.archivedLogout) {
      for (const pat of SENSITIVE_REVIEW_PATTERNS) {
        if (pat.re.test(startHost)) {
          zeroSeriesReview.push({ catalogId, origin: m.origin, users: m.entries.length, reason: pat.reason });
          break;
        }
      }
    }
  }

  // Record header-split warnings when an origin was split due to differing header requirements
  for (const split of originSplits) {
    const distinctHeaders = new Set(split.groups.map(g => g.header));
    if (distinctHeaders.size > 1) {
      warnings.push(
        `Header conflict split on ${split.origin}: ${split.groups.map(g => `${g.catalogId} (${g.header || 'no header'})`).join(' vs ')}`,
      );
    }
  }

  // 8. Detect multi-account users (same person, multiple handles pointing to the same catalog site)
  const multiAccountUsers: MigrationPlan['multiAccountUsers'] = [];
  for (const [personHash, handleMap] of handleMapByPersonHash) {
    const byCat = new Map<string, string[]>();
    for (const [handle, info] of handleMap) {
      let arr = byCat.get(info.catalogId);
      if (!arr) byCat.set(info.catalogId, arr = []);
      arr.push(handle);
    }
    for (const [catalogId, handles] of byCat) {
      if (handles.length > 1) {
        multiAccountUsers.push({
          email: hashToEmail.get(personHash) ?? personHash,
          catalogId,
          handles: handles.sort(),
        });
      }
    }
  }

  // 9. Plan logins.json updates (site + legacyHeader) & build lookup for active series verification
  const loginUpdates: MigrationPlan['loginUpdates'] = [];
  const loginsByPersonHandle = new Map<string, LegacyLogin>();
  let loginsStamped = 0;
  let legacyHeadersStamped = 0;

  if (existsSync(peopleDir)) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const pDir = join(peopleDir, personHash);
      if (!lstatSync(pDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const lf = join(pDir, 'logins.json');
      if (!existsSync(lf)) continue;
      const email = hashToEmail.get(personHash) ?? personHash;
      const res = readJsonChecked(lf, `.rf/people/${personHash}/logins.json (${email})`, errors);
      if (!res.ok) continue;
      if (!Array.isArray(res.value)) {
        errors.push(`.rf/people/${personHash}/logins.json (${email}): expected a JSON array`);
        continue;
      }
      const rows = res.value as unknown[];
      const handleMap = handleMapByPersonHash.get(personHash);
      const changes: Array<{ handle: string; catalogId: string; legacyHeader?: string }> = [];

      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.id !== 'string' || typeof row.kind !== 'string') {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): invalid login row shape`);
          continue;
        }
        const l = row as LegacyLogin;
        if (l.kind !== 'website' || !l.id.startsWith('web:')) continue;
        const handle = l.id.slice(4);
        loginsByPersonHandle.set(`${personHash}\n${handle}`, l);

        if (!Array.isArray(l.offers) || l.offers.length === 0 || !l.offers.every(o => isPlainObject(o) && typeof o.id === 'string') || !l.offers.some(o => o.id === l.id)) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login ${l.id} has missing or invalid offers array`);
        }

        const mapped = handleMap?.get(handle);
        if (l.site !== undefined && (typeof l.site !== 'string' || !l.site.trim())) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login web:${handle} has invalid existing site value`);
          continue;
        }
        const existingSite = typeof l.site === 'string' ? l.site : undefined;
        // S3 R2-01: Backfill ABSENT login.site only; disagreeing existing binding is a fatal conflict!
        if (existingSite !== undefined && mapped && existingSite !== mapped.catalogId) {
          errors.push(
            `.rf/people/${personHash}/logins.json (${email}): website login web:${handle} already has site="${existingSite}", conflicting with planned catalogSite "${mapped.catalogId}"`,
          );
          continue;
        }
        const catalogId = existingSite ?? mapped?.catalogId;
        if (!catalogId || !Object.hasOwn(catalogSites, catalogId)) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login web:${handle} has no matching catalog website${existingSite ? ` (existing site="${existingSite}")` : ''}`);
          continue;
        }

        // S2-09: Stamp legacyHeader on unstamped logins when web:<handle>.header.sealed exists OR legacy site had a header
        const headerSealPath = join(pDir, `web:${handle}.header.sealed`);
        const hasHeaderSeal = existsSync(headerSealPath);
        const rawHdrLower = mapped?.rawHeader ? mapped.rawHeader.toLowerCase() : '';
        const keptHdrLower = mapped?.keptHeader ? mapped.keptHeader.toLowerCase() : '';
        let desiredLegacyHeader: string | undefined;
        if (existingSite === undefined) {
          if (hasHeaderSeal) {
            desiredLegacyHeader = rawHdrLower; // '' fails closed if header seal exists without legacy header name
          } else if (keptHdrLower) {
            desiredLegacyHeader = keptHdrLower;
          }
        }

        const siteNeedsUpdate = existingSite === undefined;
        const headerNeedsUpdate = desiredLegacyHeader !== undefined && l.legacyHeader !== desiredLegacyHeader;
        if (siteNeedsUpdate || headerNeedsUpdate) {
          changes.push({
            handle,
            catalogId,
            ...(desiredLegacyHeader !== undefined ? { legacyHeader: desiredLegacyHeader } : {}),
          });
          if (siteNeedsUpdate) loginsStamped++;
          if (headerNeedsUpdate) legacyHeadersStamped++;
        }
      }

      if (changes.length) {
        loginUpdates.push({ personHash, email, file: lf, changes });
      }
    }
  }

  // 10. Plan Grant.catalogSite backfill (S2-01 / S3-03 / S3 R2-01 locked contract)
  const grantUpdates: MigrationPlan['grantUpdates'] = [];
  for (const [grantId, g] of [...grantsMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const personHash = hashEmail(g.person);
    const mapped = handleMapByPersonHash.get(personHash)?.get(g.site);
    if (g.catalogSite !== undefined && (typeof g.catalogSite !== 'string' || !g.catalogSite.trim())) {
      errors.push(`.rf/grants.json: grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) has invalid existing catalogSite`);
      continue;
    }
    const existingCatalogSite = typeof g.catalogSite === 'string' ? g.catalogSite : undefined;
    // S3 R2-01: Backfill ABSENT grant.catalogSite only; disagreeing existing binding is a fatal conflict!
    if (existingCatalogSite !== undefined && mapped && existingCatalogSite !== mapped.catalogId) {
      errors.push(
        `.rf/grants.json: grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) already has catalogSite="${existingCatalogSite}", conflicting with planned catalogSite "${mapped.catalogId}"`,
      );
      continue;
    }
    if (existingCatalogSite !== undefined && !Object.hasOwn(catalogSites, existingCatalogSite)) {
      if (g.state === 'approved' || g.state === 'pending') {
        errors.push(`.rf/grants.json: live ${g.state} grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) references unknown catalogSite "${existingCatalogSite}"`);
      } else {
        warnings.push(`.rf/grants.json: historical ${g.state} grant "${grantId}" (${g.person}, handle ${g.site}) references unknown catalogSite "${existingCatalogSite}"`);
      }
      continue;
    }
    const resolvedCatalogId = existingCatalogSite ?? mapped?.catalogId;
    if (!resolvedCatalogId) {
      if (g.state === 'approved' || g.state === 'pending') {
        errors.push(`.rf/grants.json: live ${g.state} grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) has no matching legacy websites.json entry`);
      } else {
        warnings.push(`.rf/grants.json: historical ${g.state} grant "${grantId}" (${g.person}, handle ${g.site}) has no legacy websites.json entry; catalogSite left unset`);
      }
      continue;
    }
    if (existingCatalogSite === undefined) {
      grantUpdates.push({
        grantId,
        workspace: g.workspace,
        person: g.person,
        handle: g.site,
        catalogSite: resolvedCatalogId,
      });
    }
  }

  // 11. S3-08 & S3-01: Strict active-series dependency & landing-pathname verification
  let activeSeriesPathnameChanges = 0;
  let activeSeriesUrlChanges = 0;
  let stateFilesPresent = 0;
  let stateFilesMissing = 0;

  for (const sel of activeSeriesSelections) {
    const userHandleKey = `${sel.ownerHash}\n${sel.handle}`;
    const mapped = handleMapByPersonHash.get(sel.ownerHash)?.get(sel.handle);
    const legacyEntry = legacyEntryByUserHandle.get(userHandleKey);
    const catalogSite = mapped ? catalogSites[mapped.catalogId] : undefined;

    if (!mapped || !catalogSite) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) has no resolved catalog website`);
    } else if (catalogSite.status !== 'active') {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) resolved to archived catalog site "${mapped.catalogId}"`);
    } else if (legacyEntry) {
      const origNormPath = normalizePathname(new URL(legacyEntry.rawUrl).pathname);
      const finalNormPath = normalizePathname(new URL(catalogSite.url).pathname);
      if (origNormPath !== finalNormPath) {
        activeSeriesPathnameChanges++;
        errors.push(
          `series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) would change landing pathname (${origNormPath} -> ${finalNormPath} on ${mapped.catalogId})`,
        );
      }
      if (new URL(legacyEntry.rawUrl).href !== new URL(catalogSite.url).href) {
        activeSeriesUrlChanges++;
      }
    }

    // Join to logins.json + offer (require valid non-empty offers array containing web:<handle>)
    const login = loginsByPersonHandle.get(userHandleKey);
    if (!login) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) missing login row in .rf/people/${sel.ownerHash}/logins.json`);
    } else if (!Array.isArray(login.offers) || login.offers.length === 0 || !login.offers.some(o => isPlainObject(o) && o.id === `web:${sel.handle}`)) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) login does not offer web:${sel.handle}`);
    }

    // Join to approved workspace grant in .rf/grants.json (exact authoritative workspace required; no any-workspace fallback)
    if (!sel.workspace) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) has no authoritative workspace`);
    } else if (!approvedGrantsByKey.has(`${sel.workspace}\n${sel.owner}\n${sel.handle}`)) {
      errors.push(
        `series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}, workspace ${sel.workspace}) has no approved grant in .rf/grants.json`,
      );
    }

    // Check sealed state file existence (reported separately from AES-GCM decryption)
    const sealPath = join(peopleDir, sel.ownerHash, `web:${sel.handle}.sealed`);
    const sealStat = lstatSync(sealPath, { throwIfNoEntry: false });
    if (sealStat?.isFile() && sealStat.size > 0) {
      stateFilesPresent++;
    } else {
      stateFilesMissing++;
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) missing sealed state file .rf/people/${sel.ownerHash}/web:${sel.handle}.sealed`);
    }
  }

  const activeCatalogCount = Object.values(catalogSites).filter(s => s.status === 'active').length;
  const archivedCatalogCount = Object.values(catalogSites).filter(s => s.status === 'archived').length;

  return {
    dataRoot: root,
    scannedUsers,
    scannedRecords,
    hostPacks: packsForMatching,
    catalogSites,
    loginUpdates,
    grantUpdates,
    collisions,
    originSplits,
    multiAccountUsers: multiAccountUsers.sort((a, b) => a.email.localeCompare(b.email) || a.catalogId.localeCompare(b.catalogId)),
    flaggedHeaders,
    flaggedMalformed,
    sanitizedUrls,
    urlChanges,
    suggestedPacks,
    zeroSeriesReview,
    warnings,
    errors,
    seriesVerification: {
      activeSeriesCount,
      archivedSeriesCount,
      activeSelectionsChecked: activeSeriesSelections.length,
      activeSeriesPathnameChanges,
      activeSeriesUrlChanges,
      stateFilesPresent,
      stateFilesMissing,
      decryptionVerified: false,
      decryptionNote: 'AES-GCM decryption not performed offline (seal.key not loaded); login IDs and AAD (${email}\\nweb:${handle}) are preserved unchanged.',
    },
    stats: {
      uniqueOrigins: allUniqueOrigins.size,
      catalogCount: Object.keys(catalogSites).length,
      activeCatalogCount,
      archivedCatalogCount,
      packsApplied,
      packsSuggestedCount: suggestedPacks.length,
      activeSeriesCount,
      archivedSeriesCount,
      activeSeriesPathnameChanges,
      loginsStamped,
      legacyHeadersStamped,
      grantsBackfilled: grantUpdates.length,
      sanitizedUrlCount: sanitizedUrls.length,
      errorCount: errors.length,
      warningCount: warnings.length,
    },
  };
}

const CURATED_TOP_KEYS = new Set(['version', 'allowUnmapped', 'allowOriginChange', 'hostPacks', 'sites', 'recordMappings']);
const CURATED_SITE_KEYS = new Set([
  'url', 'description', 'packs', 'hosts', 'readOnlyHosts', 'writeback',
  'header', 'via', 'keepalive', 'every', 'status', 'allowLoginUrl', 'allowOriginChange',
]);
const CURATED_MAPPING_KEYS = new Set(['byPersonHandle', 'byOriginHandle', 'byOriginPathPrefix', 'byOrigin', 'grantFallbackByHandle']);
const CURATED_PREFIX_RULE_KEYS = new Set(['origin', 'pathPrefix', 'catalogId']);

function validateCuratedOrigin(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^https:\/\/[^/\s]+$/.test(trimmed)) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.hostname.endsWith('.') || !normalizeHostname(parsed.hostname)) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  if (parsed.origin.toLowerCase() !== trimmed.toLowerCase()) return null;
  return parsed.origin.toLowerCase();
}

function validateCuratedHostEntry(
  raw: unknown,
  opts: { allowIp: boolean },
): { ok: true; canonical: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'must not be empty' };
  if (trimmed.endsWith('.')) return { ok: false, reason: `trailing dot not allowed ("${trimmed}")` };
  const parsed = parseHostPattern(trimmed.toLowerCase(), {
    allowNegated: false,
    allowIp: opts.allowIp,
    asciiOnly: true,
    requireDot: true,
  });
  if (!parsed || parsed.base.startsWith('[')) {
    return { ok: false, reason: `invalid host pattern "${trimmed}"` };
  }
  if (parsed.wildcard && !getDomain(parsed.base, { allowPrivateDomains: true })) {
    return { ok: false, reason: `wildcard "${trimmed}" must stay within one registrable domain` };
  }
  return { ok: true, canonical: parsed.canonical };
}

function matchesOriginPathPrefix(normPathname: string, rawPrefix: string): boolean {
  const pref = normalizePathname(rawPrefix);
  if (pref === '/') return true;
  return normPathname === pref || normPathname.startsWith(`${pref}/`);
}

function sanitizeUrlForReport(rawUrl: string): string {
  const processed = processLegacyUrl(rawUrl, 0);
  if (processed && processed.validationErrors.length === 0) return processed.finalUrl;
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return '[invalid-url]';
  const safePath = sanitizePath(parsed.pathname || '/');
  return `${parsed.origin.toLowerCase()}${safePath}`;
}

export function loadCuratedMigrationSpec(specPath: string): CuratedMigrationSpec {
  const resolved = resolve(specPath);
  const raw = JSON.parse(readFileSync(resolved, 'utf8'));
  if (!isPlainObject(raw)) {
    throw new Error(`${resolved}: curated plan must be a JSON object`);
  }
  return raw as CuratedMigrationSpec;
}

export function planCuratedWebsiteMigration(
  dataRoot: string,
  curatedSpecOrPath: CuratedMigrationSpec | string,
): MigrationPlan {
  const root = resolve(dataRoot);
  const rf = join(root, '.rf');
  const peopleDir = join(rf, 'people');
  const usersPath = join(rf, 'users.json');
  const grantsPath = join(rf, 'grants.json');
  const vpnsPath = join(rf, 'vpns.json');
  const existingPacksPath = join(rf, 'host-packs.json');

  const errors: string[] = [];
  const warnings: string[] = [];

  const rfStat = lstatSync(rf, { throwIfNoEntry: false });
  if (rfStat?.isSymbolicLink()) {
    errors.push(`${rf}: refusing to follow symlinked .rf directory`);
  } else if (!rfStat || !rfStat.isDirectory()) {
    errors.push(`${rf}: missing .rf directory`);
  } else {
    const pidPath = join(rf, 'server.pid');
    const pidStat = lstatSync(pidPath, { throwIfNoEntry: false });
    if (pidStat?.isSymbolicLink()) {
      errors.push(`${pidPath}: refusing to follow symlinked server.pid`);
    } else if (pidStat) {
      const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        warnings.push(`Active server PID ${pid} detected in .rf/server.pid — stop rollforward v0.14.0 and verify exit before applying migration`);
      }
    }
    if (lstatSync(peopleDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      errors.push(`${peopleDir}: refusing to follow symlinked people directory`);
    }
  }

  // 1. Validate and load users.json
  const hashToEmail = new Map<string, string>();
  const knownUsers = new Set<string>();
  if (existsSync(usersPath)) {
    const res = readJsonChecked(usersPath, '.rf/users.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/users.json: expected a JSON object');
      } else {
        for (const email of Object.keys(res.value)) {
          hashToEmail.set(hashEmail(email), email);
          knownUsers.add(email);
        }
      }
    }
  }

  // 2. Load existing host-packs.json (if present), else DEFAULT_HOST_PACKS (curated spec.hostPacks overlays on top)
  let packsForMatching: Record<string, HostPack> = Object.create(null);
  for (const [k, v] of Object.entries(DEFAULT_HOST_PACKS)) {
    packsForMatching[k] = { ...v, hosts: [...v.hosts] };
  }
  if (existsSync(existingPacksPath)) {
    const res = readJsonChecked(existingPacksPath, '.rf/host-packs.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/host-packs.json: expected a JSON object');
      } else {
        const loaded: Record<string, HostPack> = Object.create(null);
        for (const [packName, rawPack] of Object.entries(res.value)) {
          if (!isPlainObject(rawPack) || !Array.isArray(rawPack.hosts) || !rawPack.hosts.every(h => typeof h === 'string')) {
            errors.push(`.rf/host-packs.json: invalid pack definition for "${packName}"`);
            continue;
          }
          loaded[packName] = {
            ...(typeof rawPack.description === 'string' ? { description: rawPack.description } : {}),
            hosts: [...rawPack.hosts],
            ...(typeof rawPack.updated_by === 'string' ? { updated_by: rawPack.updated_by } : {}),
            ...(typeof rawPack.updated_at === 'string' ? { updated_at: rawPack.updated_at } : {}),
          };
        }
        packsForMatching = loaded;
      }
    }
  }

  // Load known VPNs if vpns.json exists
  const knownVpns = new Set<string>();
  if (existsSync(vpnsPath)) {
    const res = readJsonChecked(vpnsPath, '.rf/vpns.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/vpns.json: expected a JSON object');
      } else {
        for (const name of Object.keys(res.value)) knownVpns.add(name);
      }
    }
  }

  // 3. Load and rigorously validate the curated migration spec
  let specVal: unknown = curatedSpecOrPath;
  if (typeof curatedSpecOrPath === 'string') {
    const resolvedSpec = resolve(curatedSpecOrPath);
    try {
      specVal = JSON.parse(readFileSync(resolvedSpec, 'utf8'));
    } catch (e) {
      errors.push(`curated plan (${resolvedSpec}): failed to read/parse JSON (${(e as Error).message})`);
      specVal = null;
    }
  }

  const now = new Date().toISOString();
  const catalogSites: Record<string, CatalogWebsite> = Object.create(null);
  const siteOriginAllow = new Map<string, boolean | Set<string>>();
  const definedSlugs = new Set<string>();
  const byPersonHandle = new Map<string, string>();
  const byOriginHandle = new Map<string, string>();
  const byOriginPathPrefix: Array<{ origin: string; pathPrefix: string; normLen: number; catalogId: string }> = [];
  const byOrigin = new Map<string, string>();
  const grantFallbackByHandle = new Map<string, string>();
  let allowUnmapped = false;
  let globalAllowOriginChange = false;

  if (!isPlainObject(specVal)) {
    if (specVal !== null) errors.push('curated plan: expected a JSON object');
  } else {
    for (const k of Object.keys(specVal)) {
      if (!CURATED_TOP_KEYS.has(k)) errors.push(`curated plan: unknown top-level key "${k}"`);
    }
    if (specVal.version !== 1) {
      errors.push(`curated plan: version must be 1 (got ${JSON.stringify(specVal.version)})`);
    }
    if (specVal.allowUnmapped !== undefined) {
      if (typeof specVal.allowUnmapped !== 'boolean') {
        errors.push('curated plan: allowUnmapped must be a boolean');
      } else {
        allowUnmapped = specVal.allowUnmapped;
      }
    }
    if (specVal.allowOriginChange !== undefined) {
      if (typeof specVal.allowOriginChange !== 'boolean') {
        errors.push('curated plan: allowOriginChange must be a boolean');
      } else {
        globalAllowOriginChange = specVal.allowOriginChange;
      }
    }

    // Merge & validate curated hostPacks onto packsForMatching
    if (specVal.hostPacks !== undefined) {
      if (!isPlainObject(specVal.hostPacks)) {
        errors.push('curated plan: hostPacks must be a JSON object');
      } else {
        for (const [packName, rawPack] of Object.entries(specVal.hostPacks).sort(([a], [b]) => a.localeCompare(b))) {
          if (!CATALOG_SLUG_RE.test(packName) || packName.length > MAX_CATALOG_SLUG_LEN) {
            errors.push(`curated plan hostPacks["${packName}"]: invalid pack name (lowercase letters, digits, dashes, max ${MAX_CATALOG_SLUG_LEN} chars)`);
            continue;
          }
          if (!isPlainObject(rawPack)) {
            errors.push(`curated plan hostPacks["${packName}"]: expected a JSON object`);
            continue;
          }
          if (!Array.isArray(rawPack.hosts) || rawPack.hosts.length === 0) {
            errors.push(`curated plan hostPacks["${packName}"]: hosts must be a non-empty array of public host patterns`);
            continue;
          }
          const cleanHosts: string[] = [];
          let packValid = true;
          for (const h of rawPack.hosts) {
            const checked = validateCuratedHostEntry(h, { allowIp: false });
            if (!checked.ok) {
              errors.push(`curated plan hostPacks["${packName}"]: invalid host (${checked.reason})`);
              packValid = false;
            } else if (!cleanHosts.includes(checked.canonical)) {
              cleanHosts.push(checked.canonical);
            }
          }
          if (rawPack.description !== undefined && typeof rawPack.description !== 'string') {
            errors.push(`curated plan hostPacks["${packName}"]: description must be a string`);
            packValid = false;
          }
          if (packValid) {
            const desc = typeof rawPack.description === 'string' ? rawPack.description.trim().slice(0, 200) : undefined;
            packsForMatching[packName] = {
              ...(desc ? { description: desc } : {}),
              hosts: cleanHosts,
              updated_by: 'migration',
              updated_at: now,
            };
          }
        }
      }
    }

    // Validate curated sites
    if (!isPlainObject(specVal.sites) || Object.keys(specVal.sites).length === 0) {
      errors.push('curated plan: sites must be a non-empty object mapping catalog slugs to site definitions');
    } else {
      for (const [slug, rawSite] of Object.entries(specVal.sites).sort(([a], [b]) => a.localeCompare(b))) {
        if (!CATALOG_SLUG_RE.test(slug) || slug === 'print' || slug.length > MAX_CATALOG_SLUG_LEN) {
          errors.push(`curated site "${slug}": invalid slug (lowercase letters, digits, dashes, max ${MAX_CATALOG_SLUG_LEN} chars, not "print")`);
          continue;
        }
        definedSlugs.add(slug);
        if (!isPlainObject(rawSite)) {
          errors.push(`curated site "${slug}": expected a JSON object`);
          continue;
        }
        for (const k of Object.keys(rawSite)) {
          if (!CURATED_SITE_KEYS.has(k)) errors.push(`curated site "${slug}": unknown key "${k}"`);
        }

        let status: 'active' | 'archived' = 'active';
        if (rawSite.status !== undefined) {
          if (rawSite.status !== 'active' && rawSite.status !== 'archived') {
            errors.push(`curated site "${slug}": status must be "active" or "archived"`);
          } else {
            status = rawSite.status;
          }
        }

        let allowLoginUrl = false;
        if (rawSite.allowLoginUrl !== undefined) {
          if (typeof rawSite.allowLoginUrl !== 'boolean') {
            errors.push(`curated site "${slug}": allowLoginUrl must be a boolean`);
          } else {
            allowLoginUrl = rawSite.allowLoginUrl;
          }
        }

        if (rawSite.allowOriginChange !== undefined) {
          if (typeof rawSite.allowOriginChange === 'boolean') {
            siteOriginAllow.set(slug, rawSite.allowOriginChange);
          } else if (Array.isArray(rawSite.allowOriginChange)) {
            const set = new Set<string>();
            for (const orig of rawSite.allowOriginChange) {
              const norm = typeof orig === 'string' ? validateCuratedOrigin(orig) : null;
              if (!norm) {
                errors.push(`curated site "${slug}": invalid allowOriginChange origin ${JSON.stringify(orig)}`);
              } else {
                set.add(norm);
              }
            }
            siteOriginAllow.set(slug, set);
          } else {
            errors.push(`curated site "${slug}": allowOriginChange must be a boolean or array of https:// origins`);
          }
        }

        const rawUrl = typeof rawSite.url === 'string' ? rawSite.url.trim() : '';
        const urlIssues = rawUrl ? validateCatalogUrl(rawUrl, 'url') : ['url: required https address'];
        for (const issue of urlIssues) {
          errors.push(`curated site "${slug}": ${issue}`);
        }
        if (!urlIssues.length && status === 'active' && isLikelyLoginUrl(rawUrl) && !allowLoginUrl) {
          errors.push(`curated site "${slug}": url looks like a login/auth page; use the app landing URL or set allowLoginUrl: true if intentional`);
        }

        const parsedUrl = !urlIssues.length ? URL.parse(rawUrl) : null;
        const startHost = parsedUrl?.hostname.toLowerCase() ?? '';
        const siteOrigin = parsedUrl?.origin.toLowerCase() ?? '';

        let description: string | undefined;
        if (rawSite.description !== undefined) {
          if (typeof rawSite.description !== 'string') {
            errors.push(`curated site "${slug}": description must be a string`);
          } else {
            const trimmedDesc = rawSite.description.trim().slice(0, 300);
            if (trimmedDesc) description = trimmedDesc;
          }
        }

        const packs: string[] = [];
        if (rawSite.packs !== undefined) {
          if (!Array.isArray(rawSite.packs)) {
            errors.push(`curated site "${slug}": packs must be an array of host pack names`);
          } else {
            for (const p of rawSite.packs) {
              if (typeof p !== 'string' || !p.trim()) {
                errors.push(`curated site "${slug}": pack name must be a non-empty string`);
                continue;
              }
              const name = p.trim();
              if (!Object.hasOwn(packsForMatching, name)) {
                errors.push(`curated site "${slug}": unknown host pack "${name}"`);
                continue;
              }
              if (!packs.includes(name)) packs.push(name);
            }
          }
        }

        const parseHostField = (field: 'hosts' | 'readOnlyHosts', val: unknown): string[] => {
          if (val === undefined) return [];
          if (!Array.isArray(val)) {
            errors.push(`curated site "${slug}": ${field} must be an array of host patterns`);
            return [];
          }
          const out: string[] = [];
          for (const item of val) {
            const checked = validateCuratedHostEntry(item, { allowIp: true });
            if (!checked.ok) {
              errors.push(`curated site "${slug}" ${field}: ${checked.reason}`);
              continue;
            }
            if (checked.canonical !== startHost && !out.includes(checked.canonical)) {
              out.push(checked.canonical);
            }
          }
          return out.sort();
        };

        const hosts = parseHostField('hosts', rawSite.hosts);
        const readOnlyHosts = parseHostField('readOnlyHosts', rawSite.readOnlyHosts);

        let writeback = true;
        if (rawSite.writeback !== undefined) {
          if (typeof rawSite.writeback !== 'boolean') {
            errors.push(`curated site "${slug}": writeback must be a boolean`);
          } else {
            writeback = rawSite.writeback;
          }
        }

        let header: string | undefined;
        if (rawSite.header !== undefined) {
          if (typeof rawSite.header !== 'string') {
            errors.push(`curated site "${slug}": header must be a string`);
          } else if (rawSite.header.trim()) {
            const hTrim = rawSite.header.trim();
            if (!isLikelyHttpHeader(hTrim)) {
              errors.push(`curated site "${slug}": invalid HTTP header name "${hTrim}"`);
            } else {
              header = hTrim.toLowerCase();
            }
          }
        }

        let via: string | undefined;
        if (rawSite.via !== undefined) {
          if (typeof rawSite.via !== 'string') {
            errors.push(`curated site "${slug}": via must be a string`);
          } else if (rawSite.via.trim()) {
            const vTrim = rawSite.via.trim();
            if (!CATALOG_SLUG_RE.test(vTrim) || vTrim.length > MAX_CATALOG_SLUG_LEN) {
              errors.push(`curated site "${slug}": invalid via VPN name "${vTrim}"`);
            } else if (!knownVpns.has(vTrim)) {
              errors.push(`curated site "${slug}": via VPN "${vTrim}" not found in .rf/vpns.json`);
            } else {
              via = vTrim;
            }
          }
        }

        let keepalive: string | undefined;
        if (rawSite.keepalive !== undefined) {
          if (typeof rawSite.keepalive !== 'string') {
            errors.push(`curated site "${slug}": keepalive must be a string`);
          } else if (rawSite.keepalive.trim()) {
            const ka = rawSite.keepalive.trim();
            if (/^https?:\/\//i.test(ka)) {
              const kaRawHost = URL.parse(ka)?.hostname ?? '';
              if (kaRawHost.endsWith('.')) {
                errors.push(`curated site "${slug}": keepalive hostname must not have a trailing dot`);
              }
            }
            const parsedKa = parsedUrl ? URL.parse(ka, rawUrl) : null;
            if (!parsedKa || parsedKa.origin.toLowerCase() !== siteOrigin) {
              errors.push(`curated site "${slug}": keepalive must resolve to the same origin as url`);
            } else {
              const kaIssues = validateCatalogUrl(parsedKa.href, 'keepalive');
              for (const issue of kaIssues) {
                errors.push(`curated site "${slug}": ${issue}`);
              }
              if (!kaIssues.length && status === 'active' && isLikelyLoginUrl(parsedKa.href) && !allowLoginUrl) {
                errors.push(`curated site "${slug}": keepalive looks like a login/auth page`);
              }
              keepalive = ka;
            }
          }
        }

        let every: number | undefined;
        if (rawSite.every !== undefined) {
          if (typeof rawSite.every !== 'number' || !Number.isFinite(rawSite.every) || rawSite.every <= 0) {
            errors.push(`curated site "${slug}": every must be a positive number of minutes`);
          } else {
            every = rawSite.every;
          }
        }

        if (parsedUrl) {
          catalogSites[slug] = {
            url: rawUrl,
            ...(description ? { description } : {}),
            ...(packs.length ? { packs } : {}),
            hosts,
            ...(readOnlyHosts.length ? { readOnlyHosts } : {}),
            writeback,
            ...(header ? { header } : {}),
            ...(via ? { via } : {}),
            ...(keepalive ? { keepalive } : {}),
            ...(every !== undefined ? { every } : {}),
            status,
            generation: 0,
            added: now,
            updated_by: 'migration',
            updated_at: now,
          };
        }
      }
    }

    // Validate recordMappings
    const rawMappings = specVal.recordMappings;
    if (!isPlainObject(rawMappings)) {
      errors.push('curated plan: recordMappings must be a JSON object');
    } else {
      for (const k of Object.keys(rawMappings)) {
        if (!CURATED_MAPPING_KEYS.has(k)) errors.push(`curated plan recordMappings: unknown key "${k}"`);
      }

      const checkTarget = (ctx: string, target: unknown): string | null => {
        if (typeof target !== 'string' || !target.trim()) {
          errors.push(`${ctx}: catalogId must be a non-empty string`);
          return null;
        }
        if (!definedSlugs.has(target)) {
          errors.push(`${ctx}: references undefined catalog site "${target}"`);
          return null;
        }
        return target;
      };

      if (rawMappings.byPersonHandle !== undefined) {
        if (!isPlainObject(rawMappings.byPersonHandle)) {
          errors.push('curated plan recordMappings.byPersonHandle: expected a JSON object');
        } else {
          for (const [key, target] of Object.entries(rawMappings.byPersonHandle)) {
            const sep = key.indexOf(':');
            if (sep <= 0 || sep === key.length - 1 || key.indexOf(':', sep + 1) !== -1) {
              errors.push(`curated plan recordMappings.byPersonHandle["${key}"]: key must be "<email>:<handle>"`);
              continue;
            }
            const emailPart = key.slice(0, sep).trim().toLowerCase();
            const handlePart = key.slice(sep + 1).trim();
            if (!emailPart || !handlePart) {
              errors.push(`curated plan recordMappings.byPersonHandle["${key}"]: empty email or handle`);
              continue;
            }
            const normKey = `${emailPart}:${handlePart}`;
            if (byPersonHandle.has(normKey)) {
              errors.push(`curated plan recordMappings.byPersonHandle: duplicate normalized key "${normKey}"`);
              continue;
            }
            const checked = checkTarget(`curated plan recordMappings.byPersonHandle["${key}"]`, target);
            if (checked) byPersonHandle.set(normKey, checked);
          }
        }
      }

      if (rawMappings.byOriginHandle !== undefined) {
        if (!isPlainObject(rawMappings.byOriginHandle)) {
          errors.push('curated plan recordMappings.byOriginHandle: expected a JSON object');
        } else {
          for (const [key, target] of Object.entries(rawMappings.byOriginHandle)) {
            const sep = key.indexOf('|');
            if (sep <= 0 || sep === key.length - 1 || key.indexOf('|', sep + 1) !== -1) {
              errors.push(`curated plan recordMappings.byOriginHandle["${key}"]: key must be "<origin>|<handle>"`);
              continue;
            }
            const normOrigin = validateCuratedOrigin(key.slice(0, sep));
            const handlePart = key.slice(sep + 1).trim();
            if (!normOrigin || !handlePart) {
              errors.push(`curated plan recordMappings.byOriginHandle["${key}"]: invalid https:// origin or handle`);
              continue;
            }
            const normKey = `${normOrigin}|${handlePart}`;
            if (byOriginHandle.has(normKey)) {
              errors.push(`curated plan recordMappings.byOriginHandle: duplicate normalized key "${normKey}"`);
              continue;
            }
            const checked = checkTarget(`curated plan recordMappings.byOriginHandle["${key}"]`, target);
            if (checked) byOriginHandle.set(normKey, checked);
          }
        }
      }

      if (rawMappings.byOriginPathPrefix !== undefined) {
        if (!Array.isArray(rawMappings.byOriginPathPrefix)) {
          errors.push('curated plan recordMappings.byOriginPathPrefix: expected an array');
        } else {
          for (let i = 0; i < rawMappings.byOriginPathPrefix.length; i++) {
            const rule = rawMappings.byOriginPathPrefix[i];
            const ctx = `curated plan recordMappings.byOriginPathPrefix[${i}]`;
            if (!isPlainObject(rule)) {
              errors.push(`${ctx}: expected a JSON object`);
              continue;
            }
            for (const k of Object.keys(rule)) {
              if (!CURATED_PREFIX_RULE_KEYS.has(k)) errors.push(`${ctx}: unknown key "${k}"`);
            }
            const normOrigin = typeof rule.origin === 'string' ? validateCuratedOrigin(rule.origin) : null;
            if (!normOrigin) {
              errors.push(`${ctx}: invalid https:// origin ${JSON.stringify(rule.origin)}`);
              continue;
            }
            if (typeof rule.pathPrefix !== 'string' || !rule.pathPrefix.startsWith('/')) {
              errors.push(`${ctx}: pathPrefix must be a string starting with "/"`);
              continue;
            }
            const checked = checkTarget(ctx, rule.catalogId);
            if (checked) {
              const normPref = normalizePathname(rule.pathPrefix);
              byOriginPathPrefix.push({
                origin: normOrigin,
                pathPrefix: rule.pathPrefix,
                normLen: normPref === '/' ? 0 : normPref.length,
                catalogId: checked,
              });
            }
          }
        }
      }

      if (rawMappings.byOrigin !== undefined) {
        if (!isPlainObject(rawMappings.byOrigin)) {
          errors.push('curated plan recordMappings.byOrigin: expected a JSON object');
        } else {
          for (const [origKey, target] of Object.entries(rawMappings.byOrigin)) {
            const normOrigin = validateCuratedOrigin(origKey);
            if (!normOrigin) {
              errors.push(`curated plan recordMappings.byOrigin["${origKey}"]: invalid https:// origin`);
              continue;
            }
            if (byOrigin.has(normOrigin)) {
              errors.push(`curated plan recordMappings.byOrigin: duplicate normalized origin "${normOrigin}"`);
              continue;
            }
            const checked = checkTarget(`curated plan recordMappings.byOrigin["${origKey}"]`, target);
            if (checked) byOrigin.set(normOrigin, checked);
          }
        }
      }

      if (rawMappings.grantFallbackByHandle !== undefined) {
        if (!isPlainObject(rawMappings.grantFallbackByHandle)) {
          errors.push('curated plan recordMappings.grantFallbackByHandle: expected a JSON object');
        } else {
          for (const [handleKey, target] of Object.entries(rawMappings.grantFallbackByHandle)) {
            if (!handleKey.trim()) {
              errors.push('curated plan recordMappings.grantFallbackByHandle: empty handle key');
              continue;
            }
            const checked = checkTarget(`curated plan recordMappings.grantFallbackByHandle["${handleKey}"]`, target);
            if (checked) grantFallbackByHandle.set(handleKey, checked);
          }
        }
      }
    }
  }

  // 4. Validate and load grants.json
  const grantsMap = new Map<string, LegacyGrant>();
  const approvedGrantsByKey = new Set<string>();
  if (existsSync(grantsPath)) {
    const res = readJsonChecked(grantsPath, '.rf/grants.json', errors);
    if (res.ok) {
      if (!isPlainObject(res.value)) {
        errors.push('.rf/grants.json: expected a JSON object');
      } else {
        for (const [grantId, rawGrant] of Object.entries(res.value)) {
          if (
            !isPlainObject(rawGrant) ||
            typeof rawGrant.workspace !== 'string' ||
            typeof rawGrant.person !== 'string' ||
            typeof rawGrant.site !== 'string' ||
            typeof rawGrant.state !== 'string'
          ) {
            errors.push(`.rf/grants.json: invalid grant shape for "${grantId}"`);
            continue;
          }
          const g = rawGrant as LegacyGrant;
          grantsMap.set(grantId, g);
          if (g.state === 'approved') {
            approvedGrantsByKey.add(`${g.workspace}\n${g.person}\n${g.site}`);
          }
        }
      }
    }
  }

  // 5. Enumerate series (authoritative tree.json if present, else series/* directory)
  const treeMeta = loadTreeMeta(rf, errors);
  const seriesRoot = join(root, 'series');
  const seriesIds: string[] = [];
  if (treeMeta) {
    seriesIds.push(...Object.keys(treeMeta.series).sort());
  } else if (existsSync(seriesRoot)) {
    for (const sid of readdirSync(seriesRoot).sort()) {
      const st = lstatSync(join(seriesRoot, sid), { throwIfNoEntry: false });
      if (st?.isDirectory()) seriesIds.push(sid);
    }
  }

  type ActiveSeriesSelection = {
    seriesId: string;
    workspace: string;
    owner: string;
    ownerHash: string;
    handle: string;
  };
  const activeSeriesSelections: ActiveSeriesSelection[] = [];
  const activeSeriesByUserHandle = new Map<string, number>();
  let activeSeriesCount = 0;
  let archivedSeriesCount = 0;

  for (const sid of seriesIds) {
    const sf = join(seriesRoot, sid, 'series.json');
    if (!existsSync(sf)) {
      if (treeMeta) errors.push(`series/${sid}/series.json: missing series settings referenced by .rf/tree.json`);
      continue;
    }
    const res = readJsonChecked(sf, `series/${sid}/series.json`, errors);
    if (!res.ok) continue;
    if (!isPlainObject(res.value)) {
      errors.push(`series/${sid}/series.json: expected a JSON object`);
      continue;
    }
    const s = res.value as Record<string, unknown>;
    if (s.consent !== undefined) {
      if (!isPlainObject(s.consent)) {
        errors.push(`series/${sid}/series.json: invalid consent object`);
        continue;
      }
      if (s.consent.logins !== undefined && (!Array.isArray(s.consent.logins) || !s.consent.logins.every(x => typeof x === 'string'))) {
        errors.push(`series/${sid}/series.json: consent.logins must be an array of strings`);
        continue;
      }
    }
    const treeSeries = treeMeta?.series[sid];
    const wsId = typeof treeSeries?.workspace === 'string'
      ? treeSeries.workspace
      : (isPlainObject(s.consent) && typeof s.consent.workspace === 'string' ? s.consent.workspace : '');
    const treeWs = wsId && treeMeta ? treeMeta.workspaces[wsId] : undefined;
    const isArchived = Boolean(
      treeSeries?.archived ||
      treeWs?.archived ||
      s.archived === true ||
      s.seriesArchived === true ||
      s.wsArchived === true,
    );

    const consentLogins: string[] = isPlainObject(s.consent) && Array.isArray(s.consent.logins)
      ? (s.consent.logins as string[])
      : [];
    const webHandles = consentLogins.filter(l => l.startsWith('web:')).map(l => l.slice(4));
    if (!webHandles.length) continue;

    if (isArchived) {
      archivedSeriesCount++;
      continue;
    }

    activeSeriesCount++;
    const owner = typeof s.owner === 'string' ? s.owner.trim() : '';
    if (!owner) {
      errors.push(`series/${sid}/series.json: active series has web:* consent ticks (${webHandles.join(', ')}) but no owner`);
      continue;
    }
    if (!knownUsers.has(owner)) {
      errors.push(`series/${sid}/series.json: active series owner "${owner}" is missing from .rf/users.json`);
    }
    const consentObj = s.consent as Record<string, unknown>;
    if (typeof consentObj.by !== 'string' || consentObj.by !== owner) {
      errors.push(`series/${sid}/series.json: active series consent.by does not match owner "${owner}"`);
    }
    if (typeof consentObj.workspace !== 'string' || !consentObj.workspace || (treeSeries?.workspace && consentObj.workspace !== treeSeries.workspace)) {
      errors.push(`series/${sid}/series.json: active series consent.workspace does not match authoritative workspace${treeSeries?.workspace ? ` "${treeSeries.workspace}"` : ''}`);
    }
    const ownerHash = hashEmail(owner);
    for (const handle of webHandles) {
      const k = `${ownerHash}\n${handle}`;
      activeSeriesByUserHandle.set(k, (activeSeriesByUserHandle.get(k) ?? 0) + 1);
      activeSeriesSelections.push({ seriesId: sid, workspace: wsId, owner, ownerHash, handle });
    }
  }

  // 6. Scan people/*/websites.json and resolve every personal record through curated priority rules
  const resolveCuratedCatalogId = (email: string, handle: string, origin: string, normPathname: string): string | undefined => {
    // Tier 1: exact byPersonHandle
    const t1 = byPersonHandle.get(`${email.toLowerCase()}:${handle}`);
    if (t1) return t1;
    // Tier 2: byOriginHandle
    const t2 = byOriginHandle.get(`${origin}|${handle}`);
    if (t2) return t2;
    // Tier 3: byOriginPathPrefix (longest matching segment-bounded prefix wins; first rule breaks ties)
    let bestPrefix: { normLen: number; catalogId: string } | undefined;
    for (const rule of byOriginPathPrefix) {
      if (rule.origin !== origin) continue;
      if (matchesOriginPathPrefix(normPathname, rule.pathPrefix)) {
        if (!bestPrefix || rule.normLen > bestPrefix.normLen) {
          bestPrefix = rule;
        }
      }
    }
    if (bestPrefix) return bestPrefix.catalogId;
    // Tier 4: byOrigin
    return byOrigin.get(origin);
  };

  type CuratedLegacyEntry = {
    personHash: string;
    email: string;
    handle: string;
    rawUrl: string;
    origin: string;
    normPathname: string;
    rawHeader: string;
    keptHeader: string;
    activeSeries: number;
    catalogId: string;
  };

  const handleMapByPersonHash = new Map<string, Map<string, { catalogId: string; rawHeader: string; keptHeader: string }>>();
  const legacyEntryByUserHandle = new Map<string, CuratedLegacyEntry>();
  const flaggedMalformed: MigrationPlan['flaggedMalformed'] = [];
  const flaggedHeaders: MigrationPlan['flaggedHeaders'] = [];
  const sanitizedUrls: SanitizedUrlRecord[] = [];
  const urlChanges: UrlChangeRecord[] = [];
  const zeroSeriesReview: MigrationPlan['zeroSeriesReview'] = [];
  const allUniqueOrigins = new Set<string>();
  const siteUsers = new Map<string, number>();
  const siteActiveSeries = new Map<string, number>();
  let scannedUsers = 0;
  let scannedRecords = 0;

  if (existsSync(peopleDir) && !lstatSync(peopleDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const pDir = join(peopleDir, personHash);
      if (!lstatSync(pDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const wf = join(pDir, 'websites.json');
      if (!existsSync(wf)) continue;
      scannedUsers++;
      const email = hashToEmail.get(personHash) ?? personHash;
      const res = readJsonChecked(wf, `.rf/people/${personHash}/websites.json (${email})`, errors);
      if (!res.ok) {
        flaggedMalformed.push({ email, handle: '*', url: '', reason: 'unparseable websites.json' });
        continue;
      }
      if (!isPlainObject(res.value)) {
        errors.push(`.rf/people/${personHash}/websites.json (${email}): expected a JSON object`);
        flaggedMalformed.push({ email, handle: '*', url: '', reason: 'websites.json is not a JSON object' });
        continue;
      }
      const rawMap = res.value as Record<string, unknown>;
      for (const [handle, rawVal] of Object.entries(rawMap)) {
        scannedRecords++;
        if (!isPlainObject(rawVal)) {
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": entry is not a JSON object`);
          flaggedMalformed.push({ email, handle, url: '', reason: 'site entry is not a JSON object' });
          continue;
        }
        const raw = rawVal as LegacySite;
        if (raw.hosts !== undefined && (!Array.isArray(raw.hosts) || !raw.hosts.every(h => typeof h === 'string'))) {
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": hosts must be an array of strings`);
          flaggedMalformed.push({ email, handle, url: '', reason: 'hosts is not a string array' });
          continue;
        }
        const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
        const parsedLegacy = /^https:\/\/[^/]/.test(rawUrl) ? URL.parse(rawUrl) : null;
        if (!parsedLegacy || parsedLegacy.protocol !== 'https:' || parsedLegacy.hostname.endsWith('.') || !normalizeHostname(parsedLegacy.hostname)) {
          flaggedMalformed.push({ email, handle, url: '', reason: 'invalid or non-https URL' });
          errors.push(`.rf/people/${personHash}/websites.json (${email}) handle "${handle}": invalid or non-https URL`);
          continue;
        }

        const legacyOrigin = parsedLegacy.origin.toLowerCase();
        const legacyNormPath = normalizePathname(parsedLegacy.pathname);
        allUniqueOrigins.add(legacyOrigin);

        const activeSeries = activeSeriesByUserHandle.get(`${personHash}\n${handle}`) ?? 0;
        const rawHeader = typeof raw.header === 'string' ? raw.header.trim() : '';
        const keptHeader = rawHeader && isLikelyHttpHeader(rawHeader) ? rawHeader.toLowerCase() : '';
        const catalogId = resolveCuratedCatalogId(email, handle, legacyOrigin, legacyNormPath);

        if (!catalogId) {
          const safeUrl = sanitizeUrlForReport(rawUrl);
          if (!allowUnmapped) {
            errors.push(`Unmapped website record: ${email} web:${handle} (${safeUrl})`);
          } else {
            warnings.push(`Unmapped website record skipped (allowUnmapped=true): ${email} web:${handle} (${safeUrl})`);
          }
          continue;
        }

        const targetSite = catalogSites[catalogId];
        if (!targetSite) {
          // Site slug existed in spec.sites but failed site validation above (error already recorded).
          continue;
        }

        // Origin compatibility guard
        const targetOrigin = new URL(targetSite.url).origin.toLowerCase();
        if (legacyOrigin !== targetOrigin) {
          const siteAllow = siteOriginAllow.get(catalogId);
          const allowed = globalAllowOriginChange || siteAllow === true || (siteAllow instanceof Set && siteAllow.has(legacyOrigin));
          if (!allowed) {
            errors.push(
              `Cross-origin remap blocked: ${email} web:${handle} (${legacyOrigin} -> "${catalogId}" ${targetOrigin}); set allowOriginChange to permit`,
            );
          } else {
            warnings.push(
              `Cross-origin remap permitted: ${email} web:${handle} (${legacyOrigin} -> "${catalogId}" ${targetOrigin})`,
            );
          }
        }

        // Track earliest legacy added timestamp on the curated catalog site
        if (typeof raw.added === 'string' && raw.added && raw.added < targetSite.added) {
          targetSite.added = raw.added;
        }

        let pm = handleMapByPersonHash.get(personHash);
        if (!pm) handleMapByPersonHash.set(personHash, pm = new Map());
        pm.set(handle, { catalogId, rawHeader, keptHeader });

        legacyEntryByUserHandle.set(`${personHash}\n${handle}`, {
          personHash,
          email,
          handle,
          rawUrl,
          origin: legacyOrigin,
          normPathname: legacyNormPath,
          rawHeader,
          keptHeader,
          activeSeries,
          catalogId,
        });

        siteUsers.set(catalogId, (siteUsers.get(catalogId) ?? 0) + 1);
        siteActiveSeries.set(catalogId, (siteActiveSeries.get(catalogId) ?? 0) + activeSeries);

        if (rawHeader) {
          flaggedHeaders.push({
            origin: legacyOrigin,
            catalogId,
            handle,
            header: rawHeader,
            email,
            kept: Boolean(keptHeader && targetSite.header === keptHeader),
          });
        }

        // UI handle collision advisory (legacy handle != mapped slug while handle is an active catalog slug)
        if (handle !== catalogId && Object.hasOwn(catalogSites, handle) && catalogSites[handle].status === 'active') {
          warnings.push(
            `UI handle collision: ${email} web:${handle} maps to "${catalogId}" (${targetSite.status}) while "${handle}" is an active catalog site`,
          );
        }

        // Record sanitized URLs & URL changes without ever logging secret param values
        const processed = processLegacyUrl(rawUrl, 0);
        const origHref = parsedLegacy.href;
        const targetHref = new URL(targetSite.url).href;
        const finalNormPath = normalizePathname(new URL(targetSite.url).pathname);
        const pathnameChanged = legacyNormPath !== finalNormPath;
        if (processed && (processed.strippedSensitiveParams.length > 0 || processed.archivedLogout)) {
          sanitizedUrls.push({
            catalogId,
            email,
            handle,
            origin: legacyOrigin,
            pathname: legacyNormPath,
            sanitizedUrl: targetSite.url,
            strippedTransientParams: processed.strippedTransientParams,
            strippedSensitiveParams: processed.strippedSensitiveParams,
            archivedLogout: processed.archivedLogout,
            reason: processed.sanitizeReason || 'replaced by curated catalog URL',
          });
        }
        if (origHref !== targetHref || (processed && (processed.strippedTransientParams.length > 0 || processed.strippedSensitiveParams.length > 0 || processed.archivedLogout))) {
          const reasons: string[] = [];
          if (legacyOrigin !== targetOrigin) reasons.push(`origin remapped (${legacyOrigin} -> ${targetOrigin})`);
          if (pathnameChanged) reasons.push(`curated start_url (${legacyNormPath} -> ${finalNormPath})`);
          if (processed?.archivedLogout) reasons.push('legacy logout URL replaced by curated URL');
          if (processed?.strippedTransientParams.length) reasons.push(`stripped transient params [${processed.strippedTransientParams.join(', ')}]`);
          if (processed?.strippedSensitiveParams.length) reasons.push(`stripped sensitive params [${processed.strippedSensitiveParams.join(', ')}]`);
          if (!reasons.length) reasons.push('URL normalized to curated catalog URL');
          urlChanges.push({
            catalogId,
            email,
            handle,
            activeSeries,
            pathnameChanged,
            strippedTransientParams: processed?.strippedTransientParams ?? [],
            strippedSensitiveParams: processed?.strippedSensitiveParams ?? [],
            sanitizedUrl: targetSite.url,
            reason: reasons.join('; '),
          });
        }
      }
    }
  }

  // Count referenced packs & sensitive 0-series active sites
  const packsApplied: Record<string, number> = Object.create(null);
  for (const [slug, site] of Object.entries(catalogSites)) {
    for (const p of site.packs ?? []) {
      packsApplied[p] = (packsApplied[p] ?? 0) + 1;
    }
    if (site.status === 'active' && (siteActiveSeries.get(slug) ?? 0) === 0) {
      const startHost = new URL(site.url).hostname.toLowerCase();
      for (const pat of SENSITIVE_REVIEW_PATTERNS) {
        if (pat.re.test(startHost)) {
          zeroSeriesReview.push({
            catalogId: slug,
            origin: new URL(site.url).origin.toLowerCase(),
            users: siteUsers.get(slug) ?? 0,
            reason: pat.reason,
          });
          break;
        }
      }
    }
  }

  // 7. Detect multi-account users
  const multiAccountUsers: MigrationPlan['multiAccountUsers'] = [];
  for (const [personHash, handleMap] of handleMapByPersonHash) {
    const byCat = new Map<string, string[]>();
    for (const [handle, info] of handleMap) {
      let arr = byCat.get(info.catalogId);
      if (!arr) byCat.set(info.catalogId, arr = []);
      arr.push(handle);
    }
    for (const [catalogId, handles] of byCat) {
      if (handles.length > 1) {
        multiAccountUsers.push({
          email: hashToEmail.get(personHash) ?? personHash,
          catalogId,
          handles: handles.sort(),
        });
      }
    }
  }

  // 8. Plan logins.json updates (site + legacyHeader)
  const loginUpdates: MigrationPlan['loginUpdates'] = [];
  const loginsByPersonHandle = new Map<string, LegacyLogin>();
  const resolvedLoginSiteByPersonHandle = new Map<string, string>();
  let loginsStamped = 0;
  let legacyHeadersStamped = 0;

  if (existsSync(peopleDir) && !lstatSync(peopleDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const pDir = join(peopleDir, personHash);
      if (!lstatSync(pDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const lf = join(pDir, 'logins.json');
      if (!existsSync(lf)) continue;
      const email = hashToEmail.get(personHash) ?? personHash;
      const res = readJsonChecked(lf, `.rf/people/${personHash}/logins.json (${email})`, errors);
      if (!res.ok) continue;
      if (!Array.isArray(res.value)) {
        errors.push(`.rf/people/${personHash}/logins.json (${email}): expected a JSON array`);
        continue;
      }
      const rows = res.value as unknown[];
      const handleMap = handleMapByPersonHash.get(personHash);
      const changes: Array<{ handle: string; catalogId: string; legacyHeader?: string }> = [];

      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.id !== 'string' || typeof row.kind !== 'string') {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): invalid login row shape`);
          continue;
        }
        const l = row as LegacyLogin;
        if (l.kind !== 'website' || !l.id.startsWith('web:')) continue;
        const handle = l.id.slice(4);
        loginsByPersonHandle.set(`${personHash}\n${handle}`, l);

        if (!Array.isArray(l.offers) || l.offers.length === 0 || !l.offers.every(o => isPlainObject(o) && typeof o.id === 'string') || !l.offers.some(o => o.id === l.id)) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login ${l.id} has missing or invalid offers array`);
        }

        const mapped = handleMap?.get(handle);
        const fallbackSlug = !mapped ? byPersonHandle.get(`${email.toLowerCase()}:${handle}`) : undefined;
        const plannedSlug = mapped?.catalogId ?? fallbackSlug;

        if (l.site !== undefined && (typeof l.site !== 'string' || !l.site.trim())) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login web:${handle} has invalid existing site value`);
          continue;
        }
        const existingSite = typeof l.site === 'string' ? l.site : undefined;
        if (existingSite !== undefined && plannedSlug && existingSite !== plannedSlug) {
          errors.push(
            `.rf/people/${personHash}/logins.json (${email}): website login web:${handle} already has site="${existingSite}", conflicting with planned catalogSite "${plannedSlug}"`,
          );
          continue;
        }
        const catalogId = existingSite ?? plannedSlug;
        if (!catalogId || !Object.hasOwn(catalogSites, catalogId)) {
          errors.push(`.rf/people/${personHash}/logins.json (${email}): website login web:${handle} has no matching catalog website${existingSite ? ` (existing site="${existingSite}")` : ''}`);
          continue;
        }
        resolvedLoginSiteByPersonHandle.set(`${personHash}\n${handle}`, catalogId);

        const headerSealPath = join(pDir, `web:${handle}.header.sealed`);
        const hasHeaderSeal = existsSync(headerSealPath);
        const rawHdrLower = mapped?.rawHeader ? mapped.rawHeader.toLowerCase() : '';
        const keptHdrLower = mapped?.keptHeader ? mapped.keptHeader.toLowerCase() : '';
        let desiredLegacyHeader: string | undefined;
        if (existingSite === undefined) {
          if (hasHeaderSeal) {
            desiredLegacyHeader = rawHdrLower;
          } else if (keptHdrLower) {
            desiredLegacyHeader = keptHdrLower;
          }
        }

        const siteNeedsUpdate = existingSite === undefined;
        const headerNeedsUpdate = desiredLegacyHeader !== undefined && l.legacyHeader !== desiredLegacyHeader;
        if (siteNeedsUpdate || headerNeedsUpdate) {
          changes.push({
            handle,
            catalogId,
            ...(desiredLegacyHeader !== undefined ? { legacyHeader: desiredLegacyHeader } : {}),
          });
          if (siteNeedsUpdate) loginsStamped++;
          if (headerNeedsUpdate) legacyHeadersStamped++;
        }
      }

      if (changes.length) {
        loginUpdates.push({ personHash, email, file: lf, changes });
      }
    }
  }

  // 9. Plan Grant.catalogSite backfill (with Tier 5 grantFallbackByHandle for orphaned/signed-out grants)
  const grantUpdates: MigrationPlan['grantUpdates'] = [];
  const approvedGrantCatalogsByKey = new Map<string, Set<string>>();
  for (const [grantId, g] of [...grantsMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const personHash = hashEmail(g.person);
    const mapped = handleMapByPersonHash.get(personHash)?.get(g.site);
    const plannedSlug = mapped?.catalogId
      ?? byPersonHandle.get(`${g.person.toLowerCase()}:${g.site}`)
      ?? grantFallbackByHandle.get(g.site);

    if (g.catalogSite !== undefined && (typeof g.catalogSite !== 'string' || !g.catalogSite.trim())) {
      errors.push(`.rf/grants.json: grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) has invalid existing catalogSite`);
      continue;
    }
    const existingCatalogSite = typeof g.catalogSite === 'string' ? g.catalogSite : undefined;
    if (existingCatalogSite !== undefined && plannedSlug && existingCatalogSite !== plannedSlug) {
      errors.push(
        `.rf/grants.json: grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) already has catalogSite="${existingCatalogSite}", conflicting with planned catalogSite "${plannedSlug}"`,
      );
      continue;
    }
    if (existingCatalogSite !== undefined && !Object.hasOwn(catalogSites, existingCatalogSite)) {
      if (g.state === 'approved' || g.state === 'pending') {
        errors.push(`.rf/grants.json: live ${g.state} grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) references unknown catalogSite "${existingCatalogSite}"`);
      } else {
        warnings.push(`.rf/grants.json: historical ${g.state} grant "${grantId}" (${g.person}, handle ${g.site}) references unknown catalogSite "${existingCatalogSite}"`);
      }
      continue;
    }
    const resolvedCatalogId = existingCatalogSite ?? plannedSlug;
    if (!resolvedCatalogId || !Object.hasOwn(catalogSites, resolvedCatalogId)) {
      if (g.state === 'approved' || g.state === 'pending') {
        errors.push(`.rf/grants.json: unmapped live ${g.state} grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) has no matching curated website`);
      } else {
        warnings.push(`.rf/grants.json: historical ${g.state} grant "${grantId}" (${g.person}, handle ${g.site}) has no matching curated website; catalogSite left unset`);
      }
      continue;
    }
    if ((g.state === 'approved' || g.state === 'pending') && catalogSites[resolvedCatalogId].status !== 'active') {
      warnings.push(
        `.rf/grants.json: live ${g.state} grant "${grantId}" (${g.person}, workspace ${g.workspace}, handle ${g.site}) maps to archived catalog site "${resolvedCatalogId}"`,
      );
    }
    if (g.state === 'approved') {
      const gk = `${g.workspace}\n${g.person}\n${g.site}`;
      let set = approvedGrantCatalogsByKey.get(gk);
      if (!set) approvedGrantCatalogsByKey.set(gk, set = new Set());
      set.add(resolvedCatalogId);
    }
    if (existingCatalogSite === undefined) {
      grantUpdates.push({
        grantId,
        workspace: g.workspace,
        person: g.person,
        handle: g.site,
        catalogSite: resolvedCatalogId,
      });
    }
  }

  // 10. Strict active-series verification (0 active series may lose web:<handle> login/grant/sealed-state resolution)
  let activeSeriesPathnameChanges = 0;
  let activeSeriesUrlChanges = 0;
  let stateFilesPresent = 0;
  let stateFilesMissing = 0;

  for (const sel of activeSeriesSelections) {
    const userHandleKey = `${sel.ownerHash}\n${sel.handle}`;
    const mapped = handleMapByPersonHash.get(sel.ownerHash)?.get(sel.handle);
    const legacyEntry = legacyEntryByUserHandle.get(userHandleKey);
    const resolvedCatalogId = mapped?.catalogId ?? resolvedLoginSiteByPersonHandle.get(userHandleKey);
    const catalogSite = resolvedCatalogId ? catalogSites[resolvedCatalogId] : undefined;

    if (!resolvedCatalogId || !catalogSite) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) has no resolved catalog website`);
    } else if (catalogSite.status !== 'active') {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) resolved to archived catalog site "${resolvedCatalogId}"`);
    } else if (legacyEntry) {
      const finalNormPath = normalizePathname(new URL(catalogSite.url).pathname);
      if (legacyEntry.normPathname !== finalNormPath) {
        activeSeriesPathnameChanges++;
      }
      if (new URL(legacyEntry.rawUrl).href !== new URL(catalogSite.url).href) {
        activeSeriesUrlChanges++;
      }
    }

    const login = loginsByPersonHandle.get(userHandleKey);
    if (!login) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) missing login row in .rf/people/${sel.ownerHash}/logins.json`);
    } else if (!Array.isArray(login.offers) || login.offers.length === 0 || !login.offers.some(o => isPlainObject(o) && o.id === `web:${sel.handle}`)) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) login does not offer web:${sel.handle}`);
    }

    if (!sel.workspace) {
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) has no authoritative workspace`);
    } else {
      const gk = `${sel.workspace}\n${sel.owner}\n${sel.handle}`;
      if (!approvedGrantsByKey.has(gk)) {
        errors.push(
          `series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}, workspace ${sel.workspace}) has no approved grant in .rf/grants.json`,
        );
      } else if (resolvedCatalogId && !approvedGrantCatalogsByKey.get(gk)?.has(resolvedCatalogId)) {
        errors.push(
          `series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}, workspace ${sel.workspace}) approved grant does not bind to catalog site "${resolvedCatalogId}"`,
        );
      }
    }

    const sealPath = join(peopleDir, sel.ownerHash, `web:${sel.handle}.sealed`);
    const sealStat = lstatSync(sealPath, { throwIfNoEntry: false });
    if (sealStat?.isFile() && sealStat.size > 0) {
      stateFilesPresent++;
    } else {
      stateFilesMissing++;
      errors.push(`series/${sel.seriesId}: active web:${sel.handle} (owner ${sel.owner}) missing sealed state file .rf/people/${sel.ownerHash}/web:${sel.handle}.sealed`);
    }
  }

  const activeCatalogCount = Object.values(catalogSites).filter(s => s.status === 'active').length;
  const archivedCatalogCount = Object.values(catalogSites).filter(s => s.status === 'archived').length;

  return {
    dataRoot: root,
    mode: 'curated',
    scannedUsers,
    scannedRecords,
    hostPacks: packsForMatching,
    catalogSites,
    loginUpdates,
    grantUpdates,
    collisions: [],
    originSplits: [],
    multiAccountUsers: multiAccountUsers.sort((a, b) => a.email.localeCompare(b.email) || a.catalogId.localeCompare(b.catalogId)),
    flaggedHeaders,
    flaggedMalformed,
    sanitizedUrls,
    urlChanges,
    suggestedPacks: [],
    zeroSeriesReview,
    warnings,
    errors,
    seriesVerification: {
      activeSeriesCount,
      archivedSeriesCount,
      activeSelectionsChecked: activeSeriesSelections.length,
      activeSeriesPathnameChanges,
      activeSeriesUrlChanges,
      stateFilesPresent,
      stateFilesMissing,
      decryptionVerified: false,
      decryptionNote: 'AES-GCM decryption not performed offline (seal.key not loaded); login IDs and AAD (${email}\\nweb:${handle}) are preserved unchanged.',
    },
    stats: {
      uniqueOrigins: allUniqueOrigins.size,
      catalogCount: Object.keys(catalogSites).length,
      activeCatalogCount,
      archivedCatalogCount,
      packsApplied,
      packsSuggestedCount: 0,
      activeSeriesCount,
      archivedSeriesCount,
      activeSeriesPathnameChanges,
      loginsStamped,
      legacyHeadersStamped,
      grantsBackfilled: grantUpdates.length,
      sanitizedUrlCount: sanitizedUrls.length,
      errorCount: errors.length,
      warningCount: warnings.length,
    },
  };
}

export function applyWebsiteMigration(plan: MigrationPlan, opts?: ApplyOptions): ApplyResult {
  if (plan.errors.length > 0) {
    const preview = plan.errors.slice(0, 10).map(e => `  - ${e}`).join('\n');
    const more = plan.errors.length > 10 ? `\n  ... and ${plan.errors.length - 10} more error(s)` : '';
    throw new Error(`Refusing to apply migration with ${plan.errors.length} validation error(s):\n${preview}${more}`);
  }

  const rf = join(plan.dataRoot, '.rf');
  assertNoActiveServerOrLock(rf);

  const lockPath = join(rf, 'migrate-websites.lock');
  assertNotSymlink(lockPath, '.rf/migrate-websites.lock');
  let lockFd: number | undefined;
  try {
    lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeFileSync(lockFd, `${process.pid}\n`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      const existingPid = (() => {
        try { return Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10); } catch { return NaN; }
      })();
      if (isPidAlive(existingPid)) {
        throw new Error(`Another migration process (PID ${existingPid}) holds ${lockPath}`);
      }
      throw new Error(`Stale migration lock ${lockPath} exists; inspect and remove it before retrying`);
    }
    throw e;
  }

  try {
    const grantsFile = join(rf, 'grants.json');
    const packsFile = join(rf, 'host-packs.json');
    const websitesFile = join(rf, 'websites.json');
    assertNotSymlink(grantsFile, '.rf/grants.json');
    assertNotSymlink(packsFile, '.rf/host-packs.json');
    assertNotSymlink(websitesFile, '.rf/websites.json');
    for (const upd of plan.loginUpdates) {
      assertNotSymlink(dirname(upd.file), 'person directory');
      assertNotSymlink(upd.file, 'logins.json');
    }

    const plannedCatalogObj = { version: 1 as const, sites: plan.catalogSites };
    const plannedCanon = canonicalCatalogForCompare(plannedCatalogObj);
    const plannedPacksCanon = canonicalPacksForCompare(plan.hostPacks);

    let catalogMatchesExisting = false;
    if (existsSync(websitesFile)) {
      let existingCanon: string | null = null;
      try {
        existingCanon = canonicalCatalogForCompare(JSON.parse(readFileSync(websitesFile, 'utf8')));
      } catch {
        existingCanon = null;
      }
      if (existingCanon !== null && existingCanon === plannedCanon) {
        catalogMatchesExisting = true;
      } else if (!opts?.force) {
        throw new Error(`${websitesFile} already exists and diverges from planned catalog (pass --force to overwrite)`);
      }
    }

    let packsNeedWrite = !existsSync(packsFile);
    if (!packsNeedWrite) {
      let existingPacksCanon: string | null = null;
      try {
        existingPacksCanon = canonicalPacksForCompare(JSON.parse(readFileSync(packsFile, 'utf8')));
      } catch {
        existingPacksCanon = null;
      }
      if (existingPacksCanon === null || existingPacksCanon !== plannedPacksCanon) {
        if (!existsSync(websitesFile) || opts?.force) {
          packsNeedWrite = true;
        } else {
          throw new Error(`${packsFile} already exists and diverges from planned host packs (pass --force to overwrite)`);
        }
      }
    }

    // Crash-safe write order (S3-09):
    // 1. Backfill catalogSite on grants in .rf/grants.json
    let grantsUpdated = 0;
    if (plan.grantUpdates.length > 0 && existsSync(grantsFile)) {
      const grantsRaw = JSON.parse(readFileSync(grantsFile, 'utf8')) as Record<string, LegacyGrant>;
      const updateMap = new Map(plan.grantUpdates.map(u => [u.grantId, u.catalogSite]));
      let dirty = false;
      const nextGrants: Record<string, LegacyGrant> = Object.create(null);
      for (const [id, g] of Object.entries(grantsRaw)) {
        const target = updateMap.get(id);
        if (target) {
          if (g.catalogSite !== undefined && g.catalogSite !== target) {
            throw new Error(`Refusing to overwrite existing grant "${id}" catalogSite "${g.catalogSite}" with "${target}"`);
          }
          if (g.catalogSite === undefined) {
            nextGrants[id] = { ...g, catalogSite: target };
            grantsUpdated++;
            dirty = true;
          } else {
            nextGrants[id] = g;
          }
        } else {
          nextGrants[id] = g;
        }
      }
      if (dirty) {
        opts?.onBeforeWrite?.('grants', grantsFile);
        replaceFileMigration(grantsFile, JSON.stringify(nextGrants, null, 1));
      }
    }

    // 2. Stamp site (and legacyHeader where applicable) in people/<hash>/logins.json
    let loginFilesUpdated = 0;
    for (const upd of plan.loginUpdates) {
      const rows = JSON.parse(readFileSync(upd.file, 'utf8')) as LegacyLogin[];
      const map = new Map(upd.changes.map(c => [`web:${c.handle}`, c]));
      let dirty = false;
      const next = rows.map(l => {
        const change = map.get(l.id);
        if (!change) return l;
        if (l.site !== undefined && l.site !== change.catalogId) {
          throw new Error(`Refusing to overwrite existing login "${l.id}" site "${l.site}" with "${change.catalogId}"`);
        }
        const patched: LegacyLogin = {
          ...l,
          site: l.site ?? change.catalogId,
          ...(change.legacyHeader !== undefined ? { legacyHeader: change.legacyHeader } : {}),
        };
        if (l.site !== patched.site || l.legacyHeader !== patched.legacyHeader) dirty = true;
        return patched;
      });
      if (dirty) {
        opts?.onBeforeWrite?.('logins', upd.file);
        replaceFileMigration(upd.file, JSON.stringify(next, null, 1));
        loginFilesUpdated++;
      }
    }

    // 3. Write .rf/host-packs.json (if absent, or updated by curated plan before cutover / with --force)
    let packsWritten = false;
    if (packsNeedWrite) {
      opts?.onBeforeWrite?.('packs', packsFile);
      replaceFileMigration(packsFile, JSON.stringify(plan.hostPacks, null, 1));
      packsWritten = true;
    }

    // 4. Write .rf/websites.json LAST as the completion marker!
    let catalogWritten = false;
    if (!catalogMatchesExisting || opts?.force) {
      opts?.onBeforeWrite?.('catalog', websitesFile);
      replaceFileMigration(websitesFile, JSON.stringify(plannedCatalogObj, null, 1));
      catalogWritten = true;
    }

    const alreadyComplete = catalogMatchesExisting && !opts?.force && grantsUpdated === 0 && loginFilesUpdated === 0 && !packsWritten && !catalogWritten;
    return { applied: true, alreadyComplete, grantsUpdated, loginFilesUpdated, packsWritten, catalogWritten };
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch {}
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

export function formatMigrationPlan(plan: MigrationPlan): string {
  const lines: string[] = [];
  lines.push(`Website Catalog Migration Plan${plan.mode === 'curated' ? ' [CURATED]' : ''} (${plan.dataRoot})`);
  lines.push(`  Users with websites.json:    ${plan.scannedUsers}`);
  lines.push(`  Personal website records:    ${plan.scannedRecords} -> ${plan.stats.catalogCount} catalog sites (${plan.stats.activeCatalogCount} active, ${plan.stats.archivedCatalogCount} archived; ${plan.stats.uniqueOrigins} origins)`);
  lines.push(`  Active series verified:      ${plan.seriesVerification.activeSeriesCount} (${plan.seriesVerification.activeSelectionsChecked} selections; ${plan.seriesVerification.archivedSeriesCount} archived skipped; 0 series.json edits, 0 AES-GCM re-seals)`);
  lines.push(`  Active pathname changes:     ${plan.seriesVerification.activeSeriesPathnameChanges} (active URL normalizations: ${plan.seriesVerification.activeSeriesUrlChanges})`);
  lines.push(`  Sealed state files checked:  ${plan.seriesVerification.stateFilesPresent} present, ${plan.seriesVerification.stateFilesMissing} missing (${plan.seriesVerification.decryptionNote})`);
  lines.push(`  Logins to stamp:             ${plan.stats.loginsStamped} site bindings, ${plan.stats.legacyHeadersStamped} legacyHeader stamps across ${plan.loginUpdates.length} users`);
  lines.push(`  Grants to backfill:          ${plan.stats.grantsBackfilled} catalogSite bindings`);
  if (plan.mode === 'curated') {
    lines.push(`  Host packs referenced:       ${Object.entries(plan.stats.packsApplied).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}`);
  } else {
    lines.push(`  Host packs auto-substituted: ${Object.entries(plan.stats.packsApplied).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'} (100% coverage only; 0 hosts widened)`);
    lines.push(`  Host packs suggested:        ${plan.suggestedPacks.length} partial match(es) (review only; not auto-applied)`);
  }

  if (plan.collisions.length) {
    lines.push(`\nCross-origin slug collisions resolved (${plan.collisions.length}):`);
    for (const c of plan.collisions) {
      lines.push(`  ${c.handle}: ${c.origins.map(o => `${o.catalogId} (${o.origin}, ${o.users}u/${o.activeSeries}s)`).join(' | ')}`);
    }
  }

  if (plan.originSplits.length) {
    lines.push(`\nSame-origin distinct path/query/header splits (${plan.originSplits.length} origins):`);
    for (const s of plan.originSplits) {
      lines.push(`  ${s.origin}:`);
      for (const g of s.groups) {
        const meta = [
          `path=${g.pathname}`,
          g.hasQuery ? 'query' : '',
          g.hasHash ? 'hash' : '',
          g.header ? `header=${g.header}` : '',
        ].filter(Boolean).join(', ');
        lines.push(`    -> ${g.catalogId} (${g.users}u/${g.activeSeries}s; ${meta})`);
      }
    }
  }

  if (plan.sanitizedUrls.length) {
    lines.push(`\nSanitized URLs — param names only, values never logged (${plan.sanitizedUrls.length}):`);
    for (const s of plan.sanitizedUrls) {
      const transientNote = s.strippedTransientParams.length ? ` transient=[${s.strippedTransientParams.join(', ')}]` : '';
      const sensitiveNote = s.strippedSensitiveParams.length ? ` sensitive=[${s.strippedSensitiveParams.join(', ')}]` : '';
      lines.push(`  ${s.catalogId} (${s.email} web:${s.handle}):${sensitiveNote}${transientNote}${s.archivedLogout ? ' [logout->root, ARCHIVED]' : ''}${s.sanitizedUrl ? ` -> ${s.sanitizedUrl}` : ' [rejected — URL omitted]'}`);
    }
  }

  const transientChanges = plan.urlChanges.filter(c => c.strippedTransientParams.length > 0 && c.strippedSensitiveParams.length === 0);
  if (transientChanges.length) {
    lines.push(`\nURL transient-parameter normalizations (${transientChanges.length}):`);
    for (const c of transientChanges) {
      lines.push(`  ${c.catalogId} (${c.email} web:${c.handle}, ${c.activeSeries}s): stripped [${c.strippedTransientParams.join(', ')}]${c.sanitizedUrl ? ` -> ${c.sanitizedUrl}` : ' [rejected — URL omitted]'}`);
    }
  }

  if (plan.suggestedPacks.length) {
    lines.push(`\nPartial host-pack suggestions — NOT auto-applied (${plan.suggestedPacks.length}):`);
    for (const s of plan.suggestedPacks) {
      lines.push(`  ${s.catalogId}: pack "${s.pack}" matched ${s.matchedHosts.length} host(s); would add [${s.extraHosts.join(', ')}]`);
    }
  }

  if (plan.multiAccountUsers.length) {
    lines.push(`\nMulti-account users preserved (${plan.multiAccountUsers.length}):`);
    for (const m of plan.multiAccountUsers) lines.push(`  ${m.email} -> ${m.catalogId}: [${m.handles.join(', ')}]`);
  }

  const droppedHeaders = plan.flaggedHeaders.filter(h => !h.kept);
  const keptHeaders = plan.flaggedHeaders.filter(h => h.kept);
  if (plan.flaggedHeaders.length) {
    lines.push(`\nHeaders audited (${keptHeaders.length} kept, ${droppedHeaders.length} dropped typos):`);
    for (const h of droppedHeaders) lines.push(`  DROP ${h.catalogId} (${h.email} web:${h.handle}): "${h.header}" (not an HTTP header name)`);
    for (const h of keptHeaders) lines.push(`  KEEP ${h.catalogId} (${h.email} web:${h.handle}): "${h.header}"`);
  }

  if (plan.zeroSeriesReview.length) {
    lines.push(`\nZero-active-series sensitive sites to review (${plan.zeroSeriesReview.length}):`);
    for (const z of plan.zeroSeriesReview) lines.push(`  ${z.catalogId}  ${z.origin}  (${z.users} user(s)) — ${z.reason}`);
  }

  if (plan.flaggedMalformed.length) {
    lines.push(`\nMalformed records (${plan.flaggedMalformed.length}):`);
    for (const m of plan.flaggedMalformed) lines.push(`  ${m.email} web:${m.handle} (field=url): ${m.reason}`);
  }

  if (plan.warnings.length) {
    lines.push(`\nWarnings (${plan.warnings.length}):`);
    for (const w of plan.warnings) lines.push(`  WARN: ${w}`);
  }

  if (plan.errors.length) {
    lines.push(`\nFATAL ERRORS — apply blocked (${plan.errors.length}):`);
    for (const err of plan.errors) lines.push(`  ERROR: ${err}`);
  }

  return lines.join('\n');
}

export const CLI_USAGE =
  'Usage: node scripts/migrate-websites.ts <DATA_ROOT> [--curated <plan.json>] [--dry-run | --apply [--force]] [-h|--help]';

export function parseMigrationCliArgs(argv: readonly string[]): ParsedCliArgs {
  let dryRun = false;
  let apply = false;
  let force = false;
  let curated: string | undefined;
  let endOfFlags = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (arg === '-h' || arg === '--help') return { kind: 'help' };
      if (arg === '--dry-run') { dryRun = true; continue; }
      if (arg === '--apply') { apply = true; continue; }
      if (arg === '--force') { force = true; continue; }
      if (arg === '--curated') {
        if (curated !== undefined) return { kind: 'error', message: '--curated specified more than once' };
        const next = argv[++i];
        if (next === undefined || !next.trim() || next.startsWith('-')) {
          return { kind: 'error', message: '--curated requires a plan file path' };
        }
        curated = next;
        continue;
      }
      if (arg.startsWith('--curated=')) {
        if (curated !== undefined) return { kind: 'error', message: '--curated specified more than once' };
        const val = arg.slice('--curated='.length);
        if (!val.trim()) return { kind: 'error', message: '--curated requires a plan file path' };
        curated = val;
        continue;
      }
      return { kind: 'error', message: `Unknown option: ${arg}` };
    }
    positional.push(arg);
  }

  if (dryRun && apply) {
    return { kind: 'error', message: 'Cannot combine --dry-run and --apply' };
  }
  if (force && !apply) {
    return { kind: 'error', message: '--force can only be used with --apply' };
  }
  if (positional.length !== 1) {
    return {
      kind: 'error',
      message: positional.length === 0 ? 'Missing required <DATA_ROOT> argument' : `Expected exactly 1 <DATA_ROOT> argument, got ${positional.length}`,
    };
  }
  return {
    kind: 'run',
    dataRoot: positional[0],
    mode: apply ? 'apply' : 'dry-run',
    force,
    ...(curated !== undefined ? { curated } : {}),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseMigrationCliArgs(process.argv.slice(2));
  if (parsed.kind === 'help') {
    console.log(CLI_USAGE);
    process.exit(0);
  }
  if (parsed.kind === 'error') {
    console.error(`Error: ${parsed.message}\n${CLI_USAGE}`);
    process.exit(2);
  }

  const plan = parsed.curated !== undefined
    ? planCuratedWebsiteMigration(parsed.dataRoot, parsed.curated)
    : planWebsiteMigration(parsed.dataRoot);
  if (parsed.mode === 'apply') {
    if (plan.errors.length > 0) {
      console.error(formatMigrationPlan(plan));
      console.error(`\nABORTED — ${plan.errors.length} fatal error(s) found; no files modified.`);
      process.exit(1);
    }
    const res = applyWebsiteMigration(plan, { force: parsed.force });
    console.log(formatMigrationPlan(plan));
    if (res.alreadyComplete) {
      console.log('\nALREADY COMPLETE — existing .rf/websites.json matches planned catalog and all grants/logins are stamped.');
    } else {
      console.log(
        `\nAPPLIED cleanly (grants=${res.grantsUpdated}, loginFiles=${res.loginFilesUpdated}, packs=${res.packsWritten ? 'written' : 'kept'}, catalog=${res.catalogWritten ? 'written' : 'unchanged'}).` +
        '\nNOTE: Ensure rollforward v0.14.0 remained stopped during backup and migration. Untouched people/*/websites.json supports rollback ONLY before v0.15.0 accepts new writes; post-write rollback requires restoring the full stopped pre-cutover snapshot (.rf/ + people/ + series/).',
      );
    }
  } else {
    console.log(formatMigrationPlan(plan));
    console.log(
      plan.errors.length > 0
        ? `\nDRY RUN — ${plan.errors.length} FATAL ERROR(S) would block --apply. No files modified.`
        : '\nDRY RUN — no files modified. Stop rollforward v0.14.0, verify exit, take a full data-root backup (.rf/ + people/ + series/), then pass --apply.',
    );
    if (plan.errors.length > 0) process.exit(1);
  }
}
