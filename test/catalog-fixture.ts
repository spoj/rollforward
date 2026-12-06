import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from '../src/system.ts';
import type { CatalogWebsite } from '../src/websites.ts';

export type PartialCatalogSite = Partial<CatalogWebsite> & { url: string };

export function normalizeCatalogSites(all: Record<string, PartialCatalogSite>): Record<string, CatalogWebsite> {
  const out: Record<string, CatalogWebsite> = Object.create(null);
  for (const [slug, s] of Object.entries(all)) {
    out[slug] = {
      url: s.url,
      ...(s.description && { description: s.description }),
      ...(s.packs?.length && { packs: [...s.packs] }),
      hosts: Array.isArray(s.hosts) ? [...s.hosts] : [],
      ...(s.readOnlyHosts?.length && { readOnlyHosts: [...s.readOnlyHosts] }),
      writeback: s.writeback !== false,
      ...(s.header && { header: s.header }),
      ...(s.via && { via: s.via }),
      ...(s.keepalive && { keepalive: s.keepalive }),
      ...(s.every !== undefined && { every: s.every }),
      status: s.status === 'archived' ? 'archived' : 'active',
      generation: typeof s.generation === 'number' ? s.generation : 0,
      added: s.added ?? '2026-01-01T00:00:00.000Z',
      updated_by: s.updated_by ?? 'admin@test',
      updated_at: s.updated_at ?? '2026-01-01T00:00:00.000Z',
    };
  }
  return out;
}

export function seedCatalogSites(all: Record<string, PartialCatalogSite>) {
  writeJson('websites.json', { version: 1, sites: normalizeCatalogSites(all) });
}

export function writeCatalogFile(root: string, all: Record<string, PartialCatalogSite>) {
  writeFileSync(join(root, '.rf', 'websites.json'), JSON.stringify({ version: 1, sites: normalizeCatalogSites(all) }, null, 1));
}
