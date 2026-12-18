import { asPerson, can } from './auth.ts';
import { parseJsonSafe, sanitizeUrl } from './redact.ts';
import { HttpError } from './store.ts';
import type { SafeRequestProjection } from './extract.ts';

export type GuardMode = 'enforce' | 'observe';
export type GuardProjection = SafeRequestProjection & {
  bodyPreview?: string; logoutNav?: true; reqOmitted?: string; reqTrunc?: true;
};
type SitePolicy = { mode: GuardMode; reads: Set<string> };
let cached: { raw: string; sites: Map<string, SitePolicy> } | undefined;

// Deployments, not workers, identify sites by catalogue id. No pattern, login alias or
// method-wide exception: only an exact, reviewed, query-free HTTPS GET can skip Stage 2.
function readUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 1024 || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9._/-]*$/.test(raw)) return false;
  const u = URL.parse(raw);
  return !!u && u.href === raw && sanitizeUrl(u).url === raw;
}

function policies(): Map<string, SitePolicy> {
  const raw = process.env.RF_BROWSER_GUARD ?? '';
  if (cached?.raw === raw) return cached.sites;
  const sites = new Map<string, SitePolicy>();
  if (raw) {
    const invalid = () => new HttpError(503, 'invalid RF_BROWSER_GUARD: expected catalogue sites, mode and optional exact HTTPS reads');
    if (raw.length > 65536) throw invalid();
    const parsed = parseJsonSafe(raw);
    if (!parsed.ok || parsed.dupKeys || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) throw invalid();
    for (const [site, p] of Object.entries(parsed.value)) {
      if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(site) || site === 'print' || !p || typeof p !== 'object' || Array.isArray(p) ||
          Object.keys(p).some(k => k !== 'mode' && k !== 'reads') || (p.mode !== 'enforce' && p.mode !== 'observe') ||
          (p.reads !== undefined && (!Array.isArray(p.reads) || !p.reads.every(readUrl)))) throw invalid();
      sites.set(site, { mode: p.mode, reads: new Set(p.reads ?? []) });
    }
  }
  cached = { raw, sites };
  return sites;
}

export function guardMode(owner: string, catalogId: string): GuardMode | undefined {
  const site = policies().get(catalogId);
  if (!site) return;
  const person = asPerson(owner);
  if (person && can(person, 'browser-guard')) return site.mode;
}

export function knownRead(catalogId: string, request: GuardProjection): boolean {
  return request.kind === 'http' && request.scheme === 'https' && !request.isWrite && !request.logoutNav &&
    request.method === 'GET' && request.effectiveMethod === 'GET' && request.methodSource === 'wire' &&
    !request.hdr && !request.hdrConflict && !request.overrideInvalid && !request.overrideDowngrade &&
    !request.bodyPreview && request.prefixBytes === 0 && (request.declaredBytes ?? 0) === 0 && request.url === `https://${request.authority}${request.path}` &&
    policies().get(catalogId)?.reads.has(request.url) === true;
}
