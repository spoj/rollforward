import { readJson, readView, writeJson } from './system.ts';
import { coversHostPattern, normalizeHostname } from './shared/hosts.ts';

export type HostPack = {
  description?: string;
  hosts: string[];
  updated_by?: string;
  updated_at?: string;
};

export type CatalogWebsite = {
  url: string;
  description?: string;
  packs?: string[];
  hosts: string[];
  readOnlyHosts?: string[];
  writeback: boolean;
  header?: string;
  via?: string;
  keepalive?: string;
  every?: number;
  status: 'active' | 'archived';
  generation: number;
  added: string;
  updated_by: string;
  updated_at: string;
};

export type WebsiteCatalogFile = {
  version: 1;
  sites: Record<string, CatalogWebsite>;
};

export type WebsiteRequest = {
  id: string;
  by: string;
  at: string;
  slug: string;
  url: string;
  description: string;
  state: 'pending' | 'endorsed' | 'declined';
  decided_by?: string;
  decided_at?: string;
  catalogSite?: string;
  note?: string;
};

export type WebsiteRequestsFile = {
  version: 1;
  requests: Record<string, WebsiteRequest>;
};

export const DEFAULT_HOST_PACKS: Readonly<Record<string, HostPack>> = Object.freeze({
  'entra-sso': {
    description: 'Microsoft Entra ID sign-in and auth CDN hosts',
    hosts: [
      'login.microsoftonline.com',
      'login.live.com',
      'login.windows.net',
      'aadcdn.msftauth.net',
      'aadcdn.msauth.net',
      'aadcdn.msftauthimages.net',
      'aadcdn.msauthimages.net',
      'amcdn.msftauth.net',
      'logincdn.msauth.net',
    ],
  },
  'office-cdn': {
    description: 'Microsoft 365 and SharePoint static CDN assets',
    hosts: [
      'res.cdn.office.net',
      'res-1.cdn.office.net',
      'res.public.onecdn.static.microsoft',
      'r4.res.office365.com',
      'static2.sharepointonline.com',
      'webshell.suite.office.com',
    ],
  },
  'google-fonts': {
    description: 'Google Fonts stylesheet and font CDN',
    hosts: ['fonts.googleapis.com', 'fonts.gstatic.com'],
  },
  'oracle-sso': {
    description: 'Oracle static assets',
    hosts: ['static.oracle.com'],
  },
});

const EMPTY_CATALOG: WebsiteCatalogFile = Object.freeze({ version: 1, sites: Object.create(null) });

export function hostPacksView(): Readonly<Record<string, HostPack>> {
  return readView<Record<string, HostPack>>('host-packs.json', DEFAULT_HOST_PACKS as Record<string, HostPack>);
}

export function readHostPacks(): Record<string, HostPack> {
  const raw = readJson<Record<string, HostPack> | null>('host-packs.json', null);
  const src = raw ?? DEFAULT_HOST_PACKS;
  const out: Record<string, HostPack> = Object.create(null);
  for (const [k, v] of Object.entries(src)) {
    if (!v || typeof v !== 'object') continue;
    out[k] = { ...v, hosts: Array.isArray(v.hosts) ? [...v.hosts] : [] };
  }
  return out;
}

export function saveHostPacks(next: Record<string, HostPack>): boolean {
  const prev = readJson<Record<string, HostPack> | null>('host-packs.json', null);
  if (prev !== null && JSON.stringify(prev) === JSON.stringify(next)) return false;
  writeJson('host-packs.json', next);
  return true;
}

export function catalogSitesView(): Readonly<Record<string, CatalogWebsite>> {
  const file = readView<WebsiteCatalogFile>('websites.json', EMPTY_CATALOG);
  return (file && typeof file === 'object' && file.sites && typeof file.sites === 'object') ? file.sites : EMPTY_CATALOG.sites;
}

export function getCatalogSite(slug: string): CatalogWebsite | undefined {
  const all = catalogSitesView();
  return Object.hasOwn(all, slug) ? all[slug] : undefined;
}

export function readCatalogSites(): Record<string, CatalogWebsite> {
  const file = readJson<WebsiteCatalogFile>('websites.json', { version: 1, sites: {} });
  const out: Record<string, CatalogWebsite> = Object.create(null);
  if (file?.sites && typeof file.sites === 'object') {
    for (const [k, v] of Object.entries(file.sites)) {
      if (!v || typeof v !== 'object') continue;
      out[k] = {
        ...v,
        hosts: Array.isArray(v.hosts) ? [...v.hosts] : [],
        ...(Array.isArray(v.packs) && v.packs.length ? { packs: [...v.packs] } : {}),
        ...(Array.isArray(v.readOnlyHosts) && v.readOnlyHosts.length ? { readOnlyHosts: [...v.readOnlyHosts] } : {}),
        status: v.status === 'archived' ? 'archived' : 'active',
        generation: typeof v.generation === 'number' ? v.generation : 0,
      };
    }
  }
  return out;
}

export function saveCatalogSites(sites: Record<string, CatalogWebsite>): boolean {
  const next: WebsiteCatalogFile = { version: 1, sites };
  const prev = readJson<WebsiteCatalogFile | null>('websites.json', null);
  if (prev !== null && JSON.stringify(prev) === JSON.stringify(next)) return false;
  writeJson('websites.json', next);
  return true;
}

const EMPTY_REQUESTS: WebsiteRequestsFile = Object.freeze({ version: 1, requests: Object.create(null) });

export function websiteRequestsView(): Readonly<Record<string, Readonly<WebsiteRequest>>> {
  const file = readView<WebsiteRequestsFile>('website-requests.json', EMPTY_REQUESTS);
  return (file && typeof file === 'object' && file.requests && typeof file.requests === 'object')
    ? file.requests
    : EMPTY_REQUESTS.requests;
}

export function getWebsiteRequest(id: string): Readonly<WebsiteRequest> | undefined {
  const all = websiteRequestsView();
  return Object.hasOwn(all, id) ? all[id] : undefined;
}

export function readWebsiteRequests(): Record<string, WebsiteRequest> {
  const file = readJson<WebsiteRequestsFile>('website-requests.json', { version: 1, requests: {} });
  const out: Record<string, WebsiteRequest> = Object.create(null);
  if (file?.requests && typeof file.requests === 'object') {
    for (const [k, v] of Object.entries(file.requests)) {
      if (!v || typeof v !== 'object') continue;
      out[k] = { ...v };
    }
  }
  return out;
}

export function saveWebsiteRequests(requests: Record<string, WebsiteRequest>, actor?: string): boolean {
  const next: WebsiteRequestsFile = { version: 1, requests };
  const prev = readJson<WebsiteRequestsFile | null>('website-requests.json', null);
  if (prev !== null && JSON.stringify(prev) === JSON.stringify(next)) return false;
  writeJson('website-requests.json', next, actor);
  return true;
}

export function extractHostHeaderHostnames(rawHost: string | string[] | undefined): string[] {
  if (rawHost === undefined) return [];
  const out: string[] = [];
  const items = Array.isArray(rawHost) ? rawHost : [rawHost];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const seg of item.split(',')) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const parsed = URL.parse(`http://${trimmed}`);
      const host = parsed?.hostname?.toLowerCase().replace(/\.+$/, '');
      if (host && !out.includes(host)) out.push(host);
    }
  }
  return out;
}

export function extractHostHeaderHostname(rawHost: string | string[] | undefined): string | undefined {
  return extractHostHeaderHostnames(rawHost)[0];
}

export function isSelfRollForwardHost(
  candidateHost: string,
  opts?: { publicUrl?: string; requestHost?: string | string[]; forwardedHost?: string | string[] },
): boolean {
  const host = candidateHost.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  const ownHosts = new Set<string>();
  for (const pub of [opts?.publicUrl, process.env.RF_PUBLIC_URL]) {
    if (!pub) continue;
    const h = URL.parse(pub)?.hostname?.toLowerCase().replace(/\.+$/, '');
    if (h) ownHosts.add(h);
  }
  for (const raw of [opts?.requestHost, opts?.forwardedHost]) {
    for (const h of extractHostHeaderHostnames(raw)) ownHosts.add(h);
  }
  if (ownHosts.has(host)) return true;
  for (const ownHost of ownHosts) {
    if (coversHostPattern(host, ownHost)) return true;
  }
  return false;
}

/**
 * Expand a catalog website's extra hosts (from referenced packs + explicit hosts + readOnlyHosts),
 * excluding the starting host itself. Deduplicated in stable order.
 */
export function expandedExtraHosts(
  w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>,
  packs: Readonly<Record<string, HostPack>> = hostPacksView(),
): string[] {
  const start = URL.parse(w.url)?.hostname.toLowerCase() ?? '';
  const out: string[] = [];
  const seen = new Set<string>(start ? [start] : []);
  const add = (h: string) => {
    const lc = h.trim().toLowerCase();
    if (!lc || seen.has(lc)) return;
    seen.add(lc);
    out.push(lc);
  };
  for (const packName of w.packs ?? []) {
    const pack = Object.hasOwn(packs, packName) ? packs[packName] : undefined;
    for (const h of pack?.hosts ?? []) add(h);
  }
  for (const h of w.hosts ?? []) add(h);
  for (const h of w.readOnlyHosts ?? []) add(h);
  return out;
}

/**
 * Full host list reachable by a website: starting host followed by expanded pack hosts,
 * explicit hosts, and readOnlyHosts (deduplicated).
 */
export function effectiveSiteHosts(
  w: Pick<CatalogWebsite, 'url' | 'packs' | 'hosts' | 'readOnlyHosts'>,
  packs: Readonly<Record<string, HostPack>> = hostPacksView(),
): string[] {
  const start = URL.parse(w.url)?.hostname.toLowerCase();
  const extra = expandedExtraHosts(w, packs);
  return start ? [start, ...extra] : extra;
}

/**
 * Given a set of observed/configured hostnames, identify matching Host Packs and return
 * the suggested pack names plus remaining hostnames not covered by those packs.
 */
export function matchHostPacks(
  rawHosts: readonly string[],
  packs: Readonly<Record<string, HostPack>> = hostPacksView(),
): { matchedPacks: string[]; remainingHosts: string[]; packHits: Record<string, string[]> } {
  const normalized = [...new Set(rawHosts.map(h => normalizeHostname(h) ?? h.trim().toLowerCase()).filter(Boolean))];
  const hostSet = new Set(normalized);
  const matchedPacks: string[] = [];
  const packHits: Record<string, string[]> = Object.create(null);
  const covered = new Set<string>();

  for (const [name, pack] of Object.entries(packs)) {
    const pHosts = pack.hosts.map(h => h.toLowerCase());
    const hits = pHosts.filter(h => hostSet.has(h));
    const threshold = pHosts.length <= 1 ? 1 : 2;
    if (hits.length >= threshold) {
      matchedPacks.push(name);
      packHits[name] = hits;
      for (const h of hits) covered.add(h);
    }
  }
  return {
    matchedPacks,
    remainingHosts: normalized.filter(h => !covered.has(h)),
    packHits,
  };
}
