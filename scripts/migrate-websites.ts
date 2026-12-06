import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceFile } from '../src/system.ts';
import { DEFAULT_HOST_PACKS, matchHostPacks, type CatalogWebsite } from '../src/websites.ts';
import { normalizeHostname } from '../src/shared/hosts.ts';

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
  name: string;
  site?: string;
  [k: string]: unknown;
};

export type MigrationPlan = {
  dataRoot: string;
  scannedUsers: number;
  scannedRecords: number;
  catalogSites: Record<string, CatalogWebsite>;
  loginUpdates: Array<{
    personHash: string;
    email: string;
    file: string;
    changes: Array<{ handle: string; catalogId: string }>;
  }>;
  collisions: Array<{ handle: string; origins: Array<{ origin: string; catalogId: string; users: number; activeSeries: number }> }>;
  multiAccountUsers: Array<{ email: string; catalogId: string; handles: string[] }>;
  flaggedHeaders: Array<{ origin: string; catalogId: string; header: string; email: string; kept: boolean }>;
  flaggedMalformed: Array<{ email: string; handle: string; url: string; reason: string }>;
  zeroSeriesReview: Array<{ catalogId: string; origin: string; users: number; reason: string }>;
  stats: {
    uniqueOrigins: number;
    catalogCount: number;
    packsApplied: Record<string, number>;
    activeSeriesCount: number;
    loginsStamped: number;
  };
};

const hashEmail = (email: string) => createHash('sha256').update(email).digest('hex').slice(0, 16);

function slugify(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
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

function isLikelyHttpHeader(h: string): boolean {
  const trimmed = h.trim();
  if (!trimmed || !/^[a-z0-9-]+$/i.test(trimmed)) return false;
  return /^x-[a-z0-9-]+$/i.test(trimmed) || /^(authorization|api-key|apikey)$/i.test(trimmed);
}

const SENSITIVE_REVIEW_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(citidirect|hsbcnet|db\.com|bank|treasury|bofa|jpmorgan|chase|wellsfargo|sc\.com|dbs\.com)/i, reason: 'banking/treasury domain with 0 active series' },
  { re: /(outlook\.|mail\.google|webmail|gmail\.com)/i, reason: 'webmail domain with 0 active series' },
  { re: /(-my\.sharepoint\.com|dropbox\.com|drive\.google\.com|wetransfer|box\.com)/i, reason: 'personal/cloud storage domain with 0 active series' },
];

export function planWebsiteMigration(dataRoot: string): MigrationPlan {
  const root = resolve(dataRoot);
  const rf = join(root, '.rf');
  const peopleDir = join(rf, 'people');
  const usersPath = join(rf, 'users.json');

  const hashToEmail = new Map<string, string>();
  if (existsSync(usersPath)) {
    const usersObj = JSON.parse(readFileSync(usersPath, 'utf8')) as Record<string, unknown>;
    for (const email of Object.keys(usersObj)) hashToEmail.set(hashEmail(email), email);
  }

  // Count active series referencing each (ownerHash, handle)
  const activeSeriesByUserHandle = new Map<string, number>();
  let activeSeriesCount = 0;
  const seriesRoot = join(root, 'series');
  if (existsSync(seriesRoot)) {
    for (const sid of readdirSync(seriesRoot)) {
      const sf = join(seriesRoot, sid, 'series.json');
      if (!existsSync(sf)) continue;
      try {
        const s = JSON.parse(readFileSync(sf, 'utf8'));
        const owner = typeof s.owner === 'string' ? s.owner : '';
        const consentLogins: string[] = Array.isArray(s.consent?.logins) ? s.consent.logins : [];
        const webHandles = consentLogins.filter(l => typeof l === 'string' && l.startsWith('web:')).map(l => l.slice(4));
        if (owner && webHandles.length) {
          activeSeriesCount++;
          const h = hashEmail(owner);
          for (const handle of webHandles) {
            const k = `${h}\n${handle}`;
            activeSeriesByUserHandle.set(k, (activeSeriesByUserHandle.get(k) ?? 0) + 1);
          }
        }
      } catch {}
    }
  }

  type RecordEntry = { personHash: string; email: string; handle: string; raw: LegacySite; url: string; origin: string; activeSeries: number };
  const byOrigin = new Map<string, RecordEntry[]>();
  const flaggedMalformed: MigrationPlan['flaggedMalformed'] = [];
  let scannedUsers = 0, scannedRecords = 0;

  if (existsSync(peopleDir)) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const wf = join(peopleDir, personHash, 'websites.json');
      if (!existsSync(wf)) continue;
      scannedUsers++;
      const email = hashToEmail.get(personHash) ?? personHash;
      let rawMap: Record<string, LegacySite>;
      try {
        const parsedRaw = JSON.parse(readFileSync(wf, 'utf8'));
        if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
          flaggedMalformed.push({ email, handle: '*', url: '', reason: 'websites.json is not a JSON object' });
          continue;
        }
        rawMap = parsedRaw;
      } catch (e) {
        flaggedMalformed.push({ email, handle: '*', url: '', reason: `unparseable websites.json: ${(e as Error).message}` });
        continue;
      }
      for (const [handle, raw] of Object.entries(rawMap)) {
        scannedRecords++;
        const url = typeof raw?.url === 'string' ? raw.url.trim() : '';
        const parsed = URL.parse(url);
        if (!parsed || parsed.protocol !== 'https:' || !normalizeHostname(parsed.hostname)) {
          flaggedMalformed.push({ email, handle, url, reason: 'invalid or non-https URL' });
          continue;
        }
        const origin = parsed.origin.toLowerCase();
        const activeSeries = activeSeriesByUserHandle.get(`${personHash}\n${handle}`) ?? 0;
        let list = byOrigin.get(origin);
        if (!list) byOrigin.set(origin, list = []);
        list.push({ personHash, email, handle, raw, url, origin, activeSeries });
      }
    }
  }

  // Pick candidate slug per origin
  const originMeta = new Map<string, { candidateSlug: string; totalSeries: number; entries: RecordEntry[] }>();
  const slugToOrigins = new Map<string, string[]>();
  for (const [origin, entries] of byOrigin) {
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
    const ranked = [...counts.entries()].sort((a, b) => (b[1].users - a[1].users) || (b[1].series - a[1].series) || a[0].localeCompare(b[0]));
    const candidateSlug = ranked[0][0];
    originMeta.set(origin, { candidateSlug, totalSeries, entries });
    let list = slugToOrigins.get(candidateSlug);
    if (!list) slugToOrigins.set(candidateSlug, list = []);
    list.push(origin);
  }

  // Resolve slug collisions deterministically
  const originToCatalogId = new Map<string, string>();
  const usedSlugs = new Set<string>();
  const collisions: MigrationPlan['collisions'] = [];

  for (const [slug, origins] of [...slugToOrigins.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (origins.length === 1) {
      let finalSlug = slug;
      for (let i = 2; usedSlugs.has(finalSlug); i++) finalSlug = `${slug}-${i}`;
      usedSlugs.add(finalSlug);
      originToCatalogId.set(origins[0], finalSlug);
    } else {
      const sortedOrigins = [...origins].sort((a, b) => (originMeta.get(b)!.totalSeries - originMeta.get(a)!.totalSeries) || a.localeCompare(b));
      const colRow: MigrationPlan['collisions'][number] = { handle: slug, origins: [] };
      for (const origin of sortedOrigins) {
        const disc = hostDiscriminator(origin, slug);
        let finalSlug = disc === slug ? slug : `${slug}-${disc}`;
        for (let i = 2; usedSlugs.has(finalSlug); i++) finalSlug = `${slug}-${disc}-${i}`;
        usedSlugs.add(finalSlug);
        originToCatalogId.set(origin, finalSlug);
        const meta = originMeta.get(origin)!;
        colRow.origins.push({ origin, catalogId: finalSlug, users: meta.entries.length, activeSeries: meta.totalSeries });
      }
      collisions.push(colRow);
    }
  }

  const now = new Date().toISOString();
  const catalogSites: Record<string, CatalogWebsite> = Object.create(null);
  const flaggedHeaders: MigrationPlan['flaggedHeaders'] = [];
  const zeroSeriesReview: MigrationPlan['zeroSeriesReview'] = [];
  const packsApplied: Record<string, number> = Object.create(null);
  const handleMapByPersonHash = new Map<string, Map<string, string>>();

  const existingPacksPath = join(rf, 'host-packs.json');
  let packsForMatching = DEFAULT_HOST_PACKS;
  if (existsSync(existingPacksPath)) {
    try {
      const parsedPacks = JSON.parse(readFileSync(existingPacksPath, 'utf8'));
      if (parsedPacks && typeof parsedPacks === 'object' && !Array.isArray(parsedPacks)) packsForMatching = parsedPacks;
    } catch {}
  }

  for (const [origin, catalogId] of [...originToCatalogId.entries()].sort(([, a], [, b]) => a.localeCompare(b))) {
    const { entries, totalSeries } = originMeta.get(origin)!;
    const rankedEntries = [...entries].sort((a, b) => (b.activeSeries - a.activeSeries) || a.personHash.localeCompare(b.personHash) || a.handle.localeCompare(b.handle));
    // Choose canonical URL: prefer active-series users, then most frequent URL
    const urlCounts = new Map<string, { series: number; count: number }>();
    const extraHosts = new Set<string>();
    const startHost = URL.parse(origin)!.hostname.toLowerCase();
    let keepHeader: string | undefined;
    let keepVia: string | undefined;
    let keepAlive: string | undefined;
    let keepEvery: number | undefined;
    let earliestAdded = now;
    const writebacks = new Set<boolean>();

    for (const e of rankedEntries) {
      let pm = handleMapByPersonHash.get(e.personHash);
      if (!pm) handleMapByPersonHash.set(e.personHash, pm = new Map());
      pm.set(e.handle, catalogId);

      const uc = urlCounts.get(e.url) ?? { series: 0, count: 0 };
      uc.series += e.activeSeries;
      uc.count++;
      urlCounts.set(e.url, uc);

      for (const h of e.raw.hosts ?? []) {
        const norm = h.trim().toLowerCase();
        if (norm && norm !== startHost) extraHosts.add(norm);
      }
      if (e.raw.header && e.raw.header.trim()) {
        const hdr = e.raw.header.trim();
        const kept = isLikelyHttpHeader(hdr);
        flaggedHeaders.push({ origin, catalogId, header: hdr, email: e.email, kept });
        if (kept && !keepHeader) keepHeader = hdr;
      }
      if (e.raw.via && !keepVia) keepVia = e.raw.via;
      if (e.raw.keepalive && !keepAlive) keepAlive = e.raw.keepalive;
      if (typeof e.raw.every === 'number' && e.raw.every > 0 && !keepEvery) keepEvery = e.raw.every;
      writebacks.add(e.raw.writeback !== false);
      if (e.raw.added && e.raw.added < earliestAdded) earliestAdded = e.raw.added;
    }

    const bestUrl = [...urlCounts.entries()].sort((a, b) => (b[1].series - a[1].series) || (b[1].count - a[1].count) || a[0].localeCompare(b[0]))[0][0];
    const { matchedPacks, remainingHosts } = matchHostPacks([...extraHosts].sort(), packsForMatching);
    for (const p of matchedPacks) packsApplied[p] = (packsApplied[p] ?? 0) + 1;

    catalogSites[catalogId] = {
      url: bestUrl,
      ...(matchedPacks.length && { packs: matchedPacks }),
      hosts: remainingHosts.sort(),
      writeback: writebacks.has(true) || writebacks.size === 0,
      ...(keepHeader && { header: keepHeader }),
      ...(keepVia && { via: keepVia }),
      ...(keepAlive && { keepalive: keepAlive }),
      ...(keepEvery && { every: keepEvery }),
      status: 'active',
      generation: 0,
      added: earliestAdded,
      updated_by: 'migration',
      updated_at: now,
    };

    if (totalSeries === 0) {
      for (const pat of SENSITIVE_REVIEW_PATTERNS) {
        if (pat.re.test(startHost)) {
          zeroSeriesReview.push({ catalogId, origin, users: entries.length, reason: pat.reason });
          break;
        }
      }
    }
  }

  // Detect multi-account users (multiple handles pointing to the same catalog site)
  const multiAccountUsers: MigrationPlan['multiAccountUsers'] = [];
  for (const [personHash, handleMap] of handleMapByPersonHash) {
    const byCat = new Map<string, string[]>();
    for (const [handle, cid] of handleMap) {
      let arr = byCat.get(cid);
      if (!arr) byCat.set(cid, arr = []);
      arr.push(handle);
    }
    for (const [catalogId, handles] of byCat) {
      if (handles.length > 1) {
        multiAccountUsers.push({ email: hashToEmail.get(personHash) ?? personHash, catalogId, handles: handles.sort() });
      }
    }
  }

  // Plan logins.json updates (stamping login.site without touching id or sealed files)
  const loginUpdates: MigrationPlan['loginUpdates'] = [];
  let loginsStamped = 0;
  if (existsSync(peopleDir)) {
    for (const personHash of readdirSync(peopleDir).sort()) {
      const lf = join(peopleDir, personHash, 'logins.json');
      if (!existsSync(lf)) continue;
      const handleMap = handleMapByPersonHash.get(personHash);
      if (!handleMap) continue;
      let rows: LegacyLogin[];
      try { rows = JSON.parse(readFileSync(lf, 'utf8')); } catch { continue; }
      const changes: Array<{ handle: string; catalogId: string }> = [];
      for (const l of rows) {
        if (l.kind !== 'website' || !l.id.startsWith('web:')) continue;
        const handle = l.id.slice(4);
        const catalogId = handleMap.get(handle);
        if (catalogId && l.site !== catalogId) {
          changes.push({ handle, catalogId });
          loginsStamped++;
        }
      }
      if (changes.length) {
        loginUpdates.push({ personHash, email: hashToEmail.get(personHash) ?? personHash, file: lf, changes });
      }
    }
  }

  return {
    dataRoot: root,
    scannedUsers,
    scannedRecords,
    catalogSites,
    loginUpdates,
    collisions,
    multiAccountUsers: multiAccountUsers.sort((a, b) => a.email.localeCompare(b.email) || a.catalogId.localeCompare(b.catalogId)),
    flaggedHeaders,
    flaggedMalformed,
    zeroSeriesReview,
    stats: {
      uniqueOrigins: byOrigin.size,
      catalogCount: Object.keys(catalogSites).length,
      packsApplied,
      activeSeriesCount,
      loginsStamped,
    },
  };
}

export function applyWebsiteMigration(plan: MigrationPlan, opts?: { force?: boolean }) {
  const rf = join(plan.dataRoot, '.rf');
  const websitesFile = join(rf, 'websites.json');
  const packsFile = join(rf, 'host-packs.json');
  if (existsSync(websitesFile) && !opts?.force) {
    throw new Error(`${websitesFile} already exists (pass --force to overwrite)`);
  }
  replaceFile(websitesFile, JSON.stringify({ version: 1, sites: plan.catalogSites }, null, 1));
  if (!existsSync(packsFile)) {
    replaceFile(packsFile, JSON.stringify(DEFAULT_HOST_PACKS, null, 1));
  }
  for (const upd of plan.loginUpdates) {
    const rows = JSON.parse(readFileSync(upd.file, 'utf8')) as LegacyLogin[];
    const map = new Map(upd.changes.map(c => [`web:${c.handle}`, c.catalogId]));
    const next = rows.map(l => map.has(l.id) ? { ...l, site: map.get(l.id)! } : l);
    replaceFile(upd.file, JSON.stringify(next, null, 1));
  }
}

function formatPlan(plan: MigrationPlan): string {
  const lines: string[] = [];
  lines.push(`Website Catalog Migration Plan (${plan.dataRoot})`);
  lines.push(`  Users with websites.json: ${plan.scannedUsers}`);
  lines.push(`  Personal website records: ${plan.scannedRecords} -> ${plan.stats.catalogCount} catalog sites (${plan.stats.uniqueOrigins} origins)`);
  lines.push(`  Active series preserved:  ${plan.stats.activeSeriesCount} (0 series.json edits, 0 AES-GCM re-seals)`);
  lines.push(`  Logins to stamp .site:    ${plan.stats.loginsStamped} across ${plan.loginUpdates.length} users`);
  lines.push(`  Host packs applied:       ${Object.entries(plan.stats.packsApplied).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}`);
  if (plan.collisions.length) {
    lines.push(`\nSlug collisions resolved (${plan.collisions.length}):`);
    for (const c of plan.collisions) {
      lines.push(`  ${c.handle}: ${c.origins.map(o => `${o.catalogId} (${o.origin}, ${o.users}u/${o.activeSeries}s)`).join(' | ')}`);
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
    for (const h of droppedHeaders) lines.push(`  DROP ${h.catalogId} (${h.email}): "${h.header}" (not an HTTP header name)`);
    for (const h of keptHeaders) lines.push(`  KEEP ${h.catalogId} (${h.email}): "${h.header}"`);
  }
  if (plan.zeroSeriesReview.length) {
    lines.push(`\nZero-active-series sensitive sites to review (${plan.zeroSeriesReview.length}):`);
    for (const z of plan.zeroSeriesReview) lines.push(`  ${z.catalogId}  ${z.origin}  (${z.users} user(s)) — ${z.reason}`);
  }
  if (plan.flaggedMalformed.length) {
    lines.push(`\nMalformed records skipped (${plan.flaggedMalformed.length}):`);
    for (const m of plan.flaggedMalformed) lines.push(`  ${m.email} ${m.handle}: ${m.url} (${m.reason})`);
  }
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const force = args.includes('--force');
  const asJson = args.includes('--json');
  const positional = args.filter(a => !a.startsWith('--'));
  if (positional.length !== 1) {
    console.error('Usage: node scripts/migrate-websites.ts <DATA_ROOT> [--apply] [--force] [--json]');
    process.exit(2);
  }
  const plan = planWebsiteMigration(positional[0]);
  if (apply) {
    applyWebsiteMigration(plan, { force });
    console.log(asJson ? JSON.stringify({ applied: true, ...plan }, null, 1) : `${formatPlan(plan)}\n\nAPPLIED cleanly. Legacy people/*/websites.json left untouched for rollback.`);
  } else {
    console.log(asJson ? JSON.stringify({ applied: false, ...plan }, null, 1) : `${formatPlan(plan)}\n\nDRY RUN — no files modified. Pass --apply to write .rf/websites.json and stamp login.site.`);
  }
}
