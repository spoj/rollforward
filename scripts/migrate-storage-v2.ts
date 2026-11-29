import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkSeriesAuthority } from '../src/authority-format.ts';
import { eventsFile, messageFloor, messagesFile, projectInstance, readEntries, readMessages, validateInstanceLog, type StoredMessage } from '../src/message-store.ts';
import { folderName, type Doc, type Entry, type Meta } from '../src/store.ts';
import { replaceFile, type Tree } from '../src/system.ts';

const SOURCE_FORMAT = { format: 'rollforward-series-owner', version: 1, minReader: '0.8.0', state: 'complete' } as const;
const TARGET_FORMAT = { format: 'rollforward-series-owner', version: 2, minReader: '0.13.0', state: 'complete' } as const;

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const INVALID_LABEL_CHARS = /[/\\\x00-\x1f\x7f\x85\u2028\u2029]/;

export type AbandonedInstance = {
  id: string;
  label: string;
  seriesId: string;
  seriesName: string;
  workspaceId: string;
  workspaceName: string;
};

export type MigrationReport = {
  status: 'dry run' | 'converted';
  series: number;
  instances: number;
  active: number;
  deleted: number;
  notesMoved: number;
  abandoned: AbandonedInstance[];
};

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function validateV1Envelope(raw: unknown): Tree {
  if (!record(raw)) throw new Error('.rf/tree.json: invalid JSON envelope');
  if (raw.format === TARGET_FORMAT.format && raw.version === TARGET_FORMAT.version) {
    throw new Error('COPY is already version 2 or partially converted (no resume state): delete COPY and re-copy from ORIGINAL');
  }
  if (raw.format === SOURCE_FORMAT.format && raw.version === SOURCE_FORMAT.version && raw.state !== 'complete') {
    throw new Error('COPY has incomplete v1 state (no resume state): delete COPY and re-copy from ORIGINAL');
  }
  const keys = Object.keys(raw);
  if (raw.format !== SOURCE_FORMAT.format || raw.version !== SOURCE_FORMAT.version || raw.minReader !== SOURCE_FORMAT.minReader
    || raw.state !== SOURCE_FORMAT.state || keys.length !== 5 || 'workspaces' in raw || 'series' in raw
    || !record(raw.tree) || !record(raw.tree.workspaces) || !record(raw.tree.series)) {
    throw new Error('unsupported format: expected complete v1 rollforward-series-owner envelope (minReader 0.8.0)');
  }
  for (const [id, w] of Object.entries(raw.tree.workspaces)) {
    if (!/^[\w-]+$/.test(id) || !record(w) || typeof w.name !== 'string'
      || !Array.isArray(w.owners) || !w.owners.every((p: unknown) => typeof p === 'string')
      || !Array.isArray(w.members) || !w.members.every((p: unknown) => typeof p === 'string')) {
      throw new Error(`.rf/tree.json: invalid workspace ${id}`);
    }
  }
  for (const [id, s] of Object.entries(raw.tree.series)) {
    if (!/^[\w-]+$/.test(id) || !record(s) || typeof s.name !== 'string'
      || typeof s.workspace !== 'string' || !Object.hasOwn(raw.tree.workspaces, s.workspace)) {
      throw new Error(`.rf/tree.json: invalid series ${id}`);
    }
  }
  return raw.tree as Tree;
}

function assertSeparateDirectories(original: string, copy: string) {
  const origResolved = resolve(original), copyResolved = resolve(copy);
  const a = lstatSync(origResolved, { throwIfNoEntry: false });
  const b = lstatSync(copyResolved, { throwIfNoEntry: false });
  if (!a || !a.isDirectory() || realpathSync(origResolved) !== origResolved) {
    throw new Error('ORIGINAL must be an existing real directory, not a symlink');
  }
  if (!b || !b.isDirectory() || realpathSync(copyResolved) !== copyResolved) {
    throw new Error('COPY must be an existing real directory, not a symlink');
  }
  const origPrefix = origResolved.endsWith(sep) ? origResolved : origResolved + sep;
  const copyPrefix = copyResolved.endsWith(sep) ? copyResolved : copyResolved + sep;
  if ((a.dev === b.dev && a.ino === b.ino) || copyResolved.startsWith(origPrefix) || origResolved.startsWith(copyPrefix)) {
    throw new Error('COPY must be a separate directory from ORIGINAL, and neither may contain the other');
  }
  return { origRoot: origResolved, copyRoot: copyResolved, copyStat: b };
}

function scanGitMetadata(instDir: string, dev: number) {
  const gitPath = join(instDir, '.git');
  const gitStat = lstatSync(gitPath, { throwIfNoEntry: false });
  if (!gitStat) return;
  if (gitStat.dev !== dev || gitStat.isSymbolicLink()) {
    throw new Error(`${gitPath}: symlink or cross-filesystem .git entry in COPY`);
  }
  if (gitStat.isFile()) {
    const content = readFileSync(gitPath, 'utf8');
    if (content.includes('instances/')) {
      throw new Error(`${gitPath}: gitdir file references instances/`);
    }
    return;
  }
  if (!gitStat.isDirectory()) {
    throw new Error(`${gitPath}: unexpected non-directory .git entry`);
  }

  const checkForInstancesRef = (filePath: string) => {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) return;
    if (st.dev !== dev || !st.isFile()) throw new Error(`${filePath}: unexpected non-regular git metadata file`);
    const text = readFileSync(filePath, 'utf8');
    if (text.includes('instances/')) {
      throw new Error(`${filePath}: git metadata references instances/`);
    }
  };
  checkForInstancesRef(join(gitPath, 'objects', 'info', 'alternates'));
  checkForInstancesRef(join(gitPath, 'config'));

  const stack = [gitPath];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.dev !== dev) throw new Error(`${full}: cross-filesystem entry inside .git`);
      if (st.isSymbolicLink()) throw new Error(`${full}: symlink inside .git`);
      if (entry.name.endsWith('.lock')) {
        throw new Error(`${full}: stale git lock file`);
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && entry.name === 'gitdir') {
        const text = readFileSync(full, 'utf8');
        if (text.includes('instances/')) {
          throw new Error(`${full}: gitdir file references instances/`);
        }
      }
    }
  }
}

export function migrateStorageV2(
  original: string,
  copy: string,
  opts: { apply?: boolean; progress?: (line: string) => void } = {},
): MigrationReport {
  const apply = !!opts.apply;
  const progress = opts.progress;
  const { copyRoot: root, copyStat: st } = assertSeparateDirectories(original, copy);

  // Check for nested mountpoints inside COPY.
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line =>
    line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))).startsWith(prefix))) {
    throw new Error('COPY must not contain nested mountpoints');
  }

  // Walk ALL files in COPY to refuse hard-linked files (nlink > 1, e.g. cp -al) or cross-filesystem entries.
  {
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const fst = lstatSync(full);
        if (fst.dev !== st.dev) {
          throw new Error(`${full}: cross-filesystem entry in COPY`);
        }
        if (fst.isDirectory()) {
          stack.push(full);
        } else if (fst.isFile() && fst.nlink > 1) {
          throw new Error(`${full}: hard-linked file in COPY (nlink=${fst.nlink}); copy ORIGINAL without hard links`);
        }
      }
    }
  }

  function pathIs(path: string, kind: 'file' | 'directory', optional = false): boolean {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (!found && optional) return false;
    if (!found || found.dev !== st.dev || (kind === 'file' ? !found.isFile() || found.nlink !== 1 : !found.isDirectory())) {
      throw new Error(`${path}: expected a private regular ${kind} in COPY (no symlinks, hard links, or other filesystems)`);
    }
    return true;
  }

  function absent(path: string, message?: string) {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new Error(message ?? `${path}: unexpected temporary or partial migration state`);
    }
  }

  // Ensure no .tmp/ entries exist.
  const tmpDir = join(root, '.tmp');
  if (pathIs(tmpDir, 'directory', true)) {
    const leftover = readdirSync(tmpDir);
    if (leftover.length) {
      throw new Error(`${tmpDir}: contains ${leftover.length} staging entr${leftover.length === 1 ? 'y' : 'ies'} (${leftover.slice(0, 5).join(', ')})`);
    }
  }

  const rf = join(root, '.rf');
  const manifest = join(rf, 'tree.json');
  pathIs(rf, 'directory');
  pathIs(manifest, 'file');
  absent(manifest + '.tmp');

  const before = readFileSync(manifest, 'utf8');
  let rawEnvelope: unknown;
  try { rawEnvelope = JSON.parse(before); } catch { throw new Error(`${manifest}: invalid JSON`); }
  const tree = validateV1Envelope(rawEnvelope);

  const seriesRoot = join(root, 'series');
  const instancesRoot = join(root, 'instances');
  const hasSeriesRoot = pathIs(seriesRoot, 'directory', true);
  const hasInstancesRoot = pathIs(instancesRoot, 'directory', true);

  const seriesIds = Object.keys(tree.series).sort();
  if (seriesIds.length && !hasSeriesRoot) {
    throw new Error(`${seriesRoot}: missing series directory`);
  }

  // Check for unexpected entries in series/ or partial v2 directories.
  if (hasSeriesRoot) {
    for (const name of readdirSync(seriesRoot).sort()) {
      const dir = join(seriesRoot, name);
      if (name.endsWith('.tmp')) throw new Error(`${dir}: unexpected temporary entry`);
      pathIs(dir, 'directory');
      if (!/^[\w-]+$/.test(name)) throw new Error(`${dir}: invalid series directory name`);
      absent(join(dir, 'content'), `${dir}/content already exists (partial v2 state, no resume): delete COPY and re-copy from ORIGINAL`);
      absent(join(dir, 'deleted'), `${dir}/deleted already exists (partial v2 state, no resume): delete COPY and re-copy from ORIGINAL`);
      if (!Object.hasOwn(tree.series, name)) {
        const extra = readdirSync(dir);
        if (extra.some(e => e !== '.pylib')) {
          throw new Error(`${dir}: orphan series directory not in .rf/tree.json`);
        }
      }
    }
  }

  // Validate series metadata, messages.jsonl, optional notes/ and events/.
  const byInstanceMessages = new Map<string, StoredMessage[]>();
  const messageAnchorSeries = new Map<string, Set<string>>();
  const seriesHasNotes = new Map<string, boolean>();
  const seriesEventIds = new Map<string, Set<string>>();

  for (const sid of seriesIds) {
    const sDir = join(seriesRoot, sid);
    pathIs(sDir, 'directory');
    pathIs(join(sDir, 'series.json'), 'file');
    absent(join(sDir, 'series.json.tmp'));
    absent(join(sDir, 'content'), `${sDir}/content already exists (partial v2 state, no resume): delete COPY and re-copy from ORIGINAL`);
    absent(join(sDir, 'deleted'), `${sDir}/deleted already exists (partial v2 state, no resume): delete COPY and re-copy from ORIGINAL`);

    const msgPath = messagesFile(sDir);
    pathIs(msgPath, 'file');
    absent(msgPath + '.tmp');
    const floorPath = messageFloor(sDir);
    absent(floorPath + '.tmp');
    if (pathIs(floorPath, 'file', true)) {
      const floor = Number(readFileSync(floorPath, 'utf8'));
      if (!Number.isSafeInteger(floor) || floor <= 0) throw new Error(`${floorPath}: invalid message ID floor`);
    }

    const messages = readMessages(sDir);
    for (const m of messages) {
      if (m.anchor.instance) {
        let list = byInstanceMessages.get(m.anchor.instance);
        if (!list) byInstanceMessages.set(m.anchor.instance, list = []);
        list.push(m);
        let owners = messageAnchorSeries.get(m.anchor.instance);
        if (!owners) messageAnchorSeries.set(m.anchor.instance, owners = new Set());
        owners.add(sid);
      }
    }

    const notesDir = join(sDir, 'notes');
    const hasNotes = pathIs(notesDir, 'directory', true);
    if (hasNotes) {
      const notesLog = join(notesDir, 'log.jsonl');
      absent(notesLog + '.tmp');
      if (pathIs(notesLog, 'file', true)) readEntries(notesLog);
    }
    seriesHasNotes.set(sid, hasNotes);

    const eventsDir = join(sDir, 'events');
    const evIds = new Set<string>();
    if (pathIs(eventsDir, 'directory', true)) {
      for (const name of readdirSync(eventsDir).sort()) {
        const instEvDir = join(eventsDir, name);
        if (name.endsWith('.tmp') || !/^[\w-]+$/.test(name)) throw new Error(`${instEvDir}: invalid events directory entry`);
        pathIs(instEvDir, 'directory');
        absent(join(instEvDir, 'meta.json'), `${instEvDir}/meta.json already exists (partial v2 state, no resume): delete COPY and re-copy from ORIGINAL`);
        absent(join(instEvDir, 'meta.json.tmp'));
        const evPath = eventsFile(sDir, name);
        pathIs(evPath, 'file');
        absent(evPath + '.tmp');
        evIds.add(name);
      }
    }
    seriesEventIds.set(sid, evIds);
  }

  // Validate series authority (series.json fields and consent invariants).
  checkSeriesAuthority(root, tree);

  // Validate instances/.
  const instanceIds = hasInstancesRoot ? readdirSync(instancesRoot).sort() : [];
  type InstancePlan = {
    id: string;
    seriesId: string;
    label: string;
    sourceDir: string;
    deleted: boolean;
    abandoned: boolean;
  };
  const instancePlans: InstancePlan[] = [];
  const labelsBySeries = new Map<string, Map<string, string>>();
  const abandoned: AbandonedInstance[] = [];
  const seenEventPairs = new Set<string>();

  for (const id of instanceIds) {
    const instDir = join(instancesRoot, id);
    if (id.endsWith('.tmp') || !/^[\w-]+$/.test(id)) throw new Error(`${instDir}: invalid instance directory name`);
    pathIs(instDir, 'directory');

    const metaPath = join(instDir, 'instance.json');
    const screenPath = join(instDir, 'screen.json');
    const logPath = join(instDir, 'log.jsonl');
    pathIs(metaPath, 'file');
    pathIs(screenPath, 'file');
    absent(metaPath + '.tmp');
    absent(screenPath + '.tmp');
    absent(logPath + '.tmp');

    let meta: Meta;
    try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { throw new Error(`${metaPath}: invalid JSON`); }
    if (!record(meta) || typeof meta.series !== 'string' || !Object.hasOwn(tree.series, meta.series) || typeof meta.label !== 'string' || !meta.label) {
      throw new Error(`${metaPath}: invalid instance metadata or unknown series`);
    }

    let screen: Doc;
    try { screen = JSON.parse(readFileSync(screenPath, 'utf8')); } catch { throw new Error(`${screenPath}: invalid JSON`); }
    if (!record(screen) || !Number.isSafeInteger(screen.rev) || screen.rev < 0
      || !['open', 'closed', 'abandoned', 'deleted'].includes(screen.status) || !Array.isArray(screen.items)) {
      throw new Error(`${screenPath}: invalid screen metadata`);
    }

    const sDir = join(seriesRoot, meta.series);
    const evPath = eventsFile(sDir, id);
    pathIs(evPath, 'file');
    const events: Entry[] = readEntries(evPath);
    if (!events.length) throw new Error(`${evPath}: empty events log`);
    const projected = projectInstance(evPath, events, byInstanceMessages.get(id) ?? []);
    if (pathIs(logPath, 'file', true)) {
      const logRows = readEntries(logPath);
      validateInstanceLog(logPath, logRows);
    }

    // Deleted is derived strictly from events (log[0].op === 'delete'), NOT screen.status.
    const deleted = events[0].op === 'delete';
    seenEventPairs.add(`${meta.series}/${id}`);

    // Validate non-deleted label against folderName() rules and check duplicates within the series.
    if (!deleted) {
      if (!meta.label || INVALID_LABEL_CHARS.test(meta.label)) {
        throw new Error(`${metaPath}: invalid instance label ${JSON.stringify(meta.label)}`);
      }
      let normalized: string;
      try { normalized = folderName(meta.label); } catch (e) {
        throw new Error(`${metaPath}: invalid instance label ${JSON.stringify(meta.label)}: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (normalized !== meta.label) {
        throw new Error(`${metaPath}: instance label ${JSON.stringify(meta.label)} fails folderName() validation`);
      }
      let used = labelsBySeries.get(meta.series);
      if (!used) labelsBySeries.set(meta.series, used = new Map());
      if (used.has(meta.label)) {
        throw new Error(`series ${meta.series}: duplicate instance label ${JSON.stringify(meta.label)} (${used.get(meta.label)} and ${id})`);
      }
      used.set(meta.label, id);
    }

    // Scan .git for alternates/config/gitdir references to instances/ and stale *.lock files.
    scanGitMetadata(instDir, st.dev);

    const copiedSeq = projected.findLast(e => e.op === 'duplicate')?.seq ?? 0;
    const isAbandoned = !deleted && (screen.status === 'abandoned' || events.some(e => e.op === 'abandon' && e.seq > copiedSeq));
    if (isAbandoned) {
      const series = tree.series[meta.series];
      const workspace = tree.workspaces[series.workspace];
      abandoned.push({
        id,
        label: meta.label,
        seriesId: meta.series,
        seriesName: series.name,
        workspaceId: series.workspace,
        workspaceName: workspace.name,
      });
    }

    instancePlans.push({
      id,
      seriesId: meta.series,
      label: meta.label,
      sourceDir: instDir,
      deleted,
      abandoned: isAbandoned,
    });
  }

  // Ensure every events/<id> matches a known instance in that series, and every message anchor matches.
  for (const [sid, evIds] of seriesEventIds) {
    for (const id of evIds) {
      if (!seenEventPairs.has(`${sid}/${id}`)) {
        throw new Error(`${join(seriesRoot, sid, 'events', id)}: orphan events directory with no matching instances/${id}`);
      }
    }
  }
  const instSeriesById = new Map(instancePlans.map(p => [p.id, p.seriesId]));
  for (const [instId, sids] of messageAnchorSeries) {
    const actualSid = instSeriesById.get(instId);
    if (!actualSid) throw new Error(`messages anchor to unknown instance ${instId}`);
    for (const sid of sids) {
      if (sid !== actualSid) {
        throw new Error(`series ${sid} messages anchor to instance ${instId} which belongs to series ${actualSid}`);
      }
    }
  }

  const activeCount = instancePlans.filter(p => !p.deleted).length;
  const deletedCount = instancePlans.length - activeCount;
  const notesCount = [...seriesHasNotes.values()].filter(Boolean).length;

  progress?.(`Preflight OK: ${seriesIds.length} series, ${instancePlans.length} instances (${activeCount} active, ${deletedCount} deleted), ${notesCount} notes dir${notesCount === 1 ? '' : 's'} to move`);
  if (abandoned.length) {
    progress?.(`Legacy abandoned instances (${abandoned.length}) — will become visible in content/<label> unless deleted before cutover:`);
    for (const a of abandoned) {
      progress?.(`  - ${a.workspaceName}/${a.seriesName} (${a.seriesId})  label=${JSON.stringify(a.label)}  id=${a.id}`);
    }
  } else {
    progress?.('Legacy abandoned instances: 0');
  }

  if (apply) {
    if (readFileSync(manifest, 'utf8') !== before) {
      throw new Error('COPY changed during preflight');
    }
    progress?.('Apply: marking .rf/tree.json as v2 incomplete');
    replaceFile(manifest, JSON.stringify({ ...TARGET_FORMAT, state: 'incomplete', tree }), true);

    const touchedDirs = new Set<string>([root]);
    if (hasSeriesRoot) touchedDirs.add(seriesRoot);

    for (const sid of seriesIds) {
      const sDir = join(seriesRoot, sid);
      const contentDir = join(sDir, 'content');
      const checkDir = join(contentDir, '.check');
      const checkWorkingDir = join(checkDir, 'working');
      mkdirSync(checkWorkingDir, { recursive: true });
      chmodSync(checkWorkingDir, 0o555);

      if (seriesHasNotes.get(sid)) {
        renameSync(join(sDir, 'notes'), join(contentDir, '.notes'));
      }
      touchedDirs.add(sDir);
      touchedDirs.add(contentDir);
      touchedDirs.add(checkDir);
      touchedDirs.add(checkWorkingDir);
    }

    for (const plan of instancePlans) {
      const sDir = join(seriesRoot, plan.seriesId);
      const evDir = join(sDir, 'events', plan.id);
      mkdirSync(evDir, { recursive: true, mode: 0o700 });
      // Write authoritative events/<id>/meta.json durably BEFORE renaming the instance directory.
      replaceFile(join(evDir, 'meta.json'), JSON.stringify({ label: plan.label }), true);
      touchedDirs.add(join(sDir, 'events'));
      touchedDirs.add(evDir);

      if (plan.deleted) {
        const deletedDir = join(sDir, 'deleted');
        mkdirSync(deletedDir, { recursive: true });
        renameSync(plan.sourceDir, join(deletedDir, plan.id));
        touchedDirs.add(deletedDir);
      } else {
        const contentDir = join(sDir, 'content');
        renameSync(plan.sourceDir, join(contentDir, plan.label));
        touchedDirs.add(contentDir);
      }
    }

    if (hasInstancesRoot) {
      const remaining = readdirSync(instancesRoot);
      if (remaining.length) {
        throw new Error(`${instancesRoot}: expected empty after moving all instances, found ${remaining.join(', ')}`);
      }
      rmdirSync(instancesRoot);
    }

    for (const dir of touchedDirs) {
      syncDirectory(dir);
    }

    progress?.('Apply: marking .rf/tree.json as v2 complete');
    replaceFile(manifest, JSON.stringify({ ...TARGET_FORMAT, tree }), true);
  }

  return {
    status: apply ? 'converted' : 'dry run',
    series: seriesIds.length,
    instances: instancePlans.length,
    active: activeCount,
    deleted: deletedCount,
    notesMoved: notesCount,
    abandoned,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [original, copy, mode, ...extra] = process.argv.slice(2);
  try {
    if (!original || !copy || extra.length || ![undefined, '--dry-run', '--apply'].includes(mode)) {
      throw new Error('usage: node scripts/migrate-storage-v2.ts ORIGINAL COPY [--dry-run | --apply]');
    }
    const report = migrateStorageV2(original, copy, {
      apply: mode === '--apply',
      progress: line => console.error(line),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
