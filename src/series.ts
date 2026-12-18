import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMessageStore } from './message-store.ts';
import { changes, fileView, replaceFile, touchView } from './system.ts';

export type SeriesConsent = { by: string; at: string; workspace: string; logins: string[]; autonomous: boolean };
export type SeriesSettings = { version: 1; owner?: string; epoch: number; since: string; consent?: SeriesConsent };
export type Authority = { version: 1; owner: string; epoch: number; workspace: string; logins: string[]; autonomous?: boolean; repeatCredentials?: Record<string, string> };

// A series' settings, frozen, read again only once its series.json changes (system.ts fileView): the sidebar and every tree change read
// each series' (AGENTS.md). What changes them saves a new object with saveSeriesSettings.
export function seriesSettings(seriesDir: string): Readonly<SeriesSettings> {
  const p = join(seriesDir, 'series.json');
  return fileView(p, () => {
    if (!existsSync(p)) return { version: 1, epoch: 0, since: '' } as SeriesSettings;
    const settings = JSON.parse(readFileSync(p, 'utf8'));
    if (settings.version !== 1) throw new Error('legacy data: convert it to series owners first (docs/deploy.md)');
    return settings as SeriesSettings;
  }, 'series/*/series.json');
}

export function saveSeriesSettings(dir: string, settings: SeriesSettings, actor?: string) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'series.json');
  if (!existsSync(path)) startMessageStore(dir);
  replaceFile(path, JSON.stringify(settings, null, 1));
  touchView(path);
  changes.emit('change', 'tree', actor);
}
