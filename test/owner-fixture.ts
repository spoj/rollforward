import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { migrateMessageCopy } from '../scripts/migrate-messages.ts';
import { AUTHORITY_FORMAT, authorityTree } from '../src/authority-format.ts';
import { eventsFile, eventsMetaFile, notesDir, readEntries } from '../src/message-store.ts';
import { seriesDir } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { replaceFile, tree, type Tree } from '../src/system.ts';
import type { Wake } from '../src/waker.ts';

export function readFixtureTree(root: string): Tree {
  const data = JSON.parse(readFileSync(join(root, '.rf/tree.json'), 'utf8'));
  return authorityTree(data.minReader === '0.7.0' ? { ...data, version: AUTHORITY_FORMAT.version, minReader: AUTHORITY_FORMAT.minReader } : data);
}
export const writeFixtureTree = (root: string, tree: Tree) => writeFileSync(join(root, '.rf/tree.json'), JSON.stringify({ ...AUTHORITY_FORMAT, tree }));
export const writeLegacyFixtureTree = (root: string, tree: Tree) => writeFileSync(join(root, '.rf/tree.json'), JSON.stringify({ ...AUTHORITY_FORMAT, minReader: '0.7.0', tree }));

export function upgradeFixtureToV2(root: string) {
  const data = JSON.parse(readFileSync(join(root, '.rf/tree.json'), 'utf8'));
  const t = data.tree as Tree;
  for (const sid of Object.keys(t.series)) {
    const sdir = join(root, 'series', sid), content = join(sdir, 'content'), checkWorking = join(content, '.check', 'working');
    mkdirSync(content, { recursive: true });
    if (!existsSync(checkWorking)) {
      mkdirSync(join(content, '.check'), { recursive: true });
      mkdirSync(checkWorking, { mode: 0o555 });
      chmodSync(checkWorking, 0o555);
    }
    const oldNotes = join(sdir, 'notes'), newNotes = notesDir(sdir);
    if (existsSync(oldNotes) && !existsSync(newNotes)) renameSync(oldNotes, newNotes);
  }
  const instRoot = join(root, 'instances');
  if (existsSync(instRoot)) {
    for (const id of readdirSync(instRoot)) {
      const src = join(instRoot, id), meta = JSON.parse(readFileSync(join(src, 'instance.json'), 'utf8')) as { series: string; label: string };
      const sdir = join(root, 'series', meta.series), ev = eventsFile(sdir, id);
      const deleted = existsSync(ev) && readEntries(ev)[0]?.op === 'delete';
      mkdirSync(join(sdir, 'events', id), { recursive: true, mode: 0o700 });
      replaceFile(eventsMetaFile(sdir, id), JSON.stringify({ label: meta.label }), true);
      const dst = deleted ? join(sdir, 'deleted', id) : join(sdir, 'content', meta.label);
      mkdirSync(join(dst, '..'), { recursive: true });
      renameSync(src, dst);
    }
    rmSync(instRoot, { recursive: true, force: true });
  }
  if (data.version !== AUTHORITY_FORMAT.version || data.minReader !== AUTHORITY_FORMAT.minReader) {
    writeFileSync(join(root, '.rf/tree.json'), JSON.stringify({ ...AUTHORITY_FORMAT, tree: t }));
  }
}

export function migrateFixtureMessages(root: string) {
  const real = realpathSync(root);
  const manifest = join(real, '.rf/tree.json');
  const data = JSON.parse(readFileSync(manifest, 'utf8'));
  if (data.version === 1) {
    writeFileSync(manifest, JSON.stringify({ ...data, version: AUTHORITY_FORMAT.version }));
  }
  for (const sid of Object.keys((data.tree as Tree)?.series ?? {})) {
    const sdir = join(real, 'series', sid), oldNotes = join(sdir, 'notes'), newNotes = notesDir(sdir);
    if (existsSync(oldNotes) && !existsSync(newNotes)) {
      mkdirSync(join(sdir, 'content'), { recursive: true });
      renameSync(oldNotes, newNotes);
    }
  }
  migrateMessageCopy(real, true);
  upgradeFixtureToV2(real);
}

// Fire these unconsented wakes in the live server so it writes request messages and their scheduler refs together.
export async function fireFixtureRequests(root: string, wakes: Record<string, Pick<Wake, 'target' | 'from' | 'label' | 'inst' | 'text'>>) {
  const path = join(root, '.rf', 'wakes.json'), at = new Date().toISOString();
  const state = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { pending: {}, fired: {}, requests: {} };
  for (const [id, wake] of Object.entries(wakes)) state.pending[id] = { ...wake, at, request: true };
  replaceFile(path, JSON.stringify(state));
  for (let i = 0; i < 200; i++) {
    const { requests } = JSON.parse(readFileSync(path, 'utf8'));
    if (Object.keys(wakes).every(id => Number.isSafeInteger(requests[id]?.message))) return;
    await new Promise(ok => setTimeout(ok, 25));
  }
  throw new Error(`fixture requests did not fire: ${Object.keys(wakes).join(', ')}`);
}

export const snapshotFiles = (root: string) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .map(e => [join(e.parentPath, e.name).slice(root.length + 1), e.isFile() ? readFileSync(join(e.parentPath, e.name)).toString('base64') : 'directory']).sort());

export function ownSeries(series: string, owner: string, logins: string[] = [], autonomous = false) {
  const dir = seriesDir(series), at = new Date().toISOString();
  saveSeriesSettings(dir, {
    version: 1, owner, epoch: seriesSettings(dir).epoch + 1, since: at,
    consent: { by: owner, at, workspace: tree().series[series].workspace, logins, autonomous },
  });
}
