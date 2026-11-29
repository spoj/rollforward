import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { migrateStorageV2 } from '../scripts/migrate-storage-v2.ts';
import { instance, openStore } from '../src/store.ts';
import { checkAuthorityFormat } from '../src/authority-format.ts';

const SCRIPT = join(process.cwd(), 'scripts', 'migrate-storage-v2.ts');

type FixtureInstance = {
  id: string;
  series: string;
  label: string;
  status: 'open' | 'closed' | 'abandoned' | 'deleted';
  events: Record<string, unknown>[];
  withGit?: boolean;
};

function makeV1Fixture(root: string, opts: {
  instances?: FixtureInstance[];
  withNotes?: boolean;
  withBrowserManifest?: boolean;
} = {}) {
  const wsId = 'ws0000000001';
  const s1Id = 'ser000000001';
  const s2Id = 'ser000000002';

  const tree = {
    workspaces: {
      [wsId]: { name: 'Finance', owners: ['alice@example.com'], members: ['bob@example.com'] },
    },
    series: {
      [s1Id]: { name: 'Monthly Close', workspace: wsId },
      [s2Id]: { name: 'Empty Series', workspace: wsId },
    },
  };

  mkdirSync(join(root, '.rf'), { recursive: true });
  writeFileSync(join(root, '.rf', 'tree.json'), JSON.stringify({
    format: 'rollforward-series-owner',
    version: 1,
    minReader: '0.8.0',
    state: 'complete',
    tree,
  }));

  for (const sid of [s1Id, s2Id]) {
    const sDir = join(root, 'series', sid);
    mkdirSync(sDir, { recursive: true });
    writeFileSync(join(sDir, 'series.json'), JSON.stringify({
      version: 1,
      epoch: 1,
      since: '2026-01-01T00:00:00.000Z',
      owner: 'alice@example.com',
    }));
    writeFileSync(join(sDir, 'messages.jsonl'), '');
  }

  if (opts.withNotes !== false) {
    const notesDir = join(root, 'series', s1Id, 'notes');
    mkdirSync(join(notesDir, 'files'), { recursive: true });
    const noteEntry = { seq: 1, at: '2026-02-01T10:00:00.000Z', by: 'bob@example.com', op: 'note', text: 'Remember accruals', files: ['files/note.txt'] };
    writeFileSync(join(notesDir, 'log.jsonl'), JSON.stringify(noteEntry) + '\n');
    writeFileSync(join(notesDir, 'files', 'note.txt'), 'accrual checklist\n');
    writeFileSync(
      join(root, 'series', s1Id, 'messages.jsonl'),
      JSON.stringify({ id: 1, anchor: {}, kind: 'comment', entry: noteEntry }) + '\n',
    );
  }

  const defaultInstances: FixtureInstance[] = opts.instances ?? [
    {
      id: 'instopen0001',
      series: s1Id,
      label: '2026-04',
      status: 'open',
      events: [{ seq: 1, at: '2026-04-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' }],
    },
    {
      id: 'instclos0002',
      series: s1Id,
      label: '2026-03',
      status: 'closed',
      events: [
        { seq: 1, at: '2026-03-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' },
        { seq: 2, at: '2026-03-05T00:00:00.000Z', by: 'alice@example.com', op: 'close' },
      ],
      withGit: true,
    },
    {
      id: 'instaban0003',
      series: s1Id,
      label: '2026-02-draft',
      status: 'abandoned',
      events: [
        { seq: 1, at: '2026-02-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' },
        { seq: 2, at: '2026-02-02T00:00:00.000Z', by: 'alice@example.com', op: 'abandon' },
      ],
    },
    {
      id: 'instdele0004',
      series: s1Id,
      label: '2026-01',
      status: 'deleted',
      events: [{ seq: 1, at: '2026-01-10T00:00:00.000Z', by: 'alice@example.com', op: 'delete' }],
    },
  ];

  mkdirSync(join(root, 'instances'), { recursive: true });
  for (const inst of defaultInstances) {
    const instDir = join(root, 'instances', inst.id);
    mkdirSync(join(instDir, 'upload'), { recursive: true });
    mkdirSync(join(instDir, 'working'), { recursive: true });
    writeFileSync(join(instDir, 'instance.json'), JSON.stringify({ label: inst.label, series: inst.series }));
    writeFileSync(join(instDir, 'screen.json'), JSON.stringify({ rev: 1, status: inst.status, items: [] }, null, 1));
    const lines = inst.events.map(e => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(join(instDir, 'log.jsonl'), lines);
    const evDir = join(root, 'series', inst.series, 'events', inst.id);
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, 'events.jsonl'), lines);

    if (inst.withGit) {
      writeFileSync(join(instDir, 'working', 'report.txt'), 'final numbers\n');
      execFileSync('git', ['init', '-q'], { cwd: instDir });
      execFileSync('git', ['config', 'user.email', 'alice@example.com'], { cwd: instDir });
      execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: instDir });
      execFileSync('git', ['add', '-A'], { cwd: instDir });
      execFileSync('git', ['commit', '-q', '-m', 'close period'], { cwd: instDir });
    }
  }

  if (opts.withBrowserManifest !== false) {
    const mDir = join(root, '.rf', 'browser-manifests', 'instclos0002');
    mkdirSync(mDir, { recursive: true });
    writeFileSync(join(mDir, 'sess1.json'), JSON.stringify({ version: 2, sessionId: 'sess1' }));
  }

  return { wsId, s1Id, s2Id };
}

function makePair(opts?: Parameters<typeof makeV1Fixture>[1]) {
  const base = mkdtempSync(join(tmpdir(), 'rf-migrate-v2-'));
  const orig = join(base, 'original');
  const copy = join(base, 'copy');
  mkdirSync(orig);
  const ids = makeV1Fixture(orig, opts);
  cpSync(orig, copy, { recursive: true });
  return { base, orig, copy, ...ids };
}

function cleanup(base: string) {
  // Restore write bits on 0555 .check directories so rmSync can remove them cleanly.
  const relax = (dir: string) => {
    if (!existsSync(dir)) return;
    try { chmodSync(dir, 0o700); } catch {}
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) relax(join(dir, d.name));
    }
  };
  relax(base);
  rmSync(base, { recursive: true, force: true });
}

test('dry-run reports legacy abandoned instances and leaves COPY untouched', () => {
  const { base, orig, copy, s1Id } = makePair();
  try {
    const logs: string[] = [];
    const report = migrateStorageV2(orig, copy, { apply: false, progress: l => logs.push(l) });
    assert.equal(report.status, 'dry run');
    assert.equal(report.series, 2);
    assert.equal(report.instances, 4);
    assert.equal(report.active, 3);
    assert.equal(report.deleted, 1);
    assert.equal(report.notesMoved, 1);
    assert.equal(report.abandoned.length, 1);
    assert.deepEqual(report.abandoned[0], {
      id: 'instaban0003',
      label: '2026-02-draft',
      seriesId: s1Id,
      seriesName: 'Monthly Close',
      workspaceId: 'ws0000000001',
      workspaceName: 'Finance',
    });
    assert.ok(logs.some(l => l.includes('2026-02-draft') && l.includes('instaban0003')));

    // Verify COPY was not modified at all.
    assert.equal(JSON.parse(readFileSync(join(copy, '.rf', 'tree.json'), 'utf8')).version, 1);
    assert.ok(existsSync(join(copy, 'instances', 'instopen0001')));
    assert.ok(!existsSync(join(copy, 'series', s1Id, 'content')));
    assert.ok(!existsSync(join(copy, 'series', s1Id, 'events', 'instopen0001', 'meta.json')));
  } finally {
    cleanup(base);
  }
});

test('preflight refuses same directory as ORIGINAL and nested directories', () => {
  const { base, orig, copy } = makePair();
  try {
    assert.throws(() => migrateStorageV2(orig, orig), /separate directory/);
    const nested = join(orig, 'nested-copy');
    cpSync(copy, nested, { recursive: true });
    assert.throws(() => migrateStorageV2(orig, nested), /separate directory|contain/);
  } finally {
    cleanup(base);
  }
});

test('preflight refuses duplicate non-deleted labels in the same series', () => {
  const { base, orig, copy } = makePair({
    instances: [
      { id: 'inst00000001', series: 'ser000000001', label: '2026-05', status: 'open', events: [{ seq: 1, at: '2026-05-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' }] },
      { id: 'inst00000002', series: 'ser000000001', label: '2026-05', status: 'closed', events: [{ seq: 1, at: '2026-05-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' }, { seq: 2, at: '2026-05-02T00:00:00.000Z', by: 'alice@example.com', op: 'close' }] },
    ],
  });
  try {
    assert.throws(() => migrateStorageV2(orig, copy), /duplicate instance label "2026-05"/);
  } finally {
    cleanup(base);
  }
});

test('preflight refuses invalid labels (.notes, .check, leading dot, slash, AGENTS.md, >200 bytes)', () => {
  for (const badLabel of ['.notes', '.check', '.hidden', '.', '..', '2026/05', 'AGENTS.md', 'a'.repeat(201)]) {
    const { base, orig, copy } = makePair({
      instances: [
        { id: 'inst00000001', series: 'ser000000001', label: badLabel, status: 'open', events: [{ seq: 1, at: '2026-05-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' }] },
      ],
    });
    try {
      assert.throws(() => migrateStorageV2(orig, copy), /invalid instance label/);
    } finally {
      cleanup(base);
    }
  }
});

test('preflight refuses .git alternates, config, or gitdir referencing instances/ and stale .lock files', () => {
  const { base, orig, copy } = makePair();
  try {
    const altPath = join(copy, 'instances', 'instclos0002', '.git', 'objects', 'info', 'alternates');
    mkdirSync(join(copy, 'instances', 'instclos0002', '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(altPath, '/data/instances/instother/objects\n');
    assert.throws(() => migrateStorageV2(orig, copy), /references instances\//);
    rmSync(altPath);

    // Stale .git/index.lock
    const lockPath = join(copy, 'instances', 'instclos0002', '.git', 'index.lock');
    writeFileSync(lockPath, '');
    assert.throws(() => migrateStorageV2(orig, copy), /stale git lock file/);
    rmSync(lockPath);

    // .git/config referencing instances/
    const cfgPath = join(copy, 'instances', 'instclos0002', '.git', 'config');
    const origCfg = readFileSync(cfgPath, 'utf8');
    writeFileSync(cfgPath, origCfg + '\n[remote "old"]\n\turl = /data/instances/instother\n');
    assert.throws(() => migrateStorageV2(orig, copy), /references instances\//);
  } finally {
    cleanup(base);
  }
});

test('preflight refuses partial v2 content/ or deleted/ dir, .tmp entries, and metadata symlinks', () => {
  const { base, orig, copy, s1Id } = makePair();
  try {
    // Partial content/ dir (refuses resume)
    mkdirSync(join(copy, 'series', s1Id, 'content'));
    assert.throws(() => migrateStorageV2(orig, copy), /partial v2 state.*delete COPY and re-copy from ORIGINAL/);
    rmSync(join(copy, 'series', s1Id, 'content'), { recursive: true });

    // Non-empty .tmp/
    mkdirSync(join(copy, '.tmp', 'deadbeef1234'), { recursive: true });
    assert.throws(() => migrateStorageV2(orig, copy), /staging entry/);
    rmSync(join(copy, '.tmp', 'deadbeef1234'), { recursive: true });

    // Symlink on metadata file
    const target = join(base, 'outside.json');
    writeFileSync(target, readFileSync(join(copy, 'series', s1Id, 'series.json')));
    rmSync(join(copy, 'series', s1Id, 'series.json'));
    symlinkSync(target, join(copy, 'series', s1Id, 'series.json'));
    assert.throws(() => migrateStorageV2(orig, copy), /private regular file/);
  } finally {
    cleanup(base);
  }
});

test('deleted state is determined strictly from events (not screen.status)', () => {
  const { base, orig, copy, s1Id } = makePair({
    instances: [
      // Deleted in events, even though screen.json still says 'open' (simulating crash mid-delete)
      {
        id: 'insthole0001',
        series: 'ser000000001',
        label: '2026-06',
        status: 'open',
        events: [{ seq: 1, at: '2026-06-01T00:00:00.000Z', by: 'alice@example.com', op: 'delete' }],
      },
      // Active instance reusing the same label '2026-06'
      {
        id: 'instlive0002',
        series: 'ser000000001',
        label: '2026-06',
        status: 'open',
        events: [{ seq: 1, at: '2026-06-02T00:00:00.000Z', by: 'alice@example.com', op: 'create' }],
      },
    ],
  });
  try {
    const report = migrateStorageV2(orig, copy, { apply: true });
    assert.equal(report.status, 'converted');
    assert.equal(report.active, 1);
    assert.equal(report.deleted, 1);
    assert.ok(existsSync(join(copy, 'series', s1Id, 'deleted', 'insthole0001', 'instance.json')));
    assert.ok(existsSync(join(copy, 'series', s1Id, 'content', '2026-06', 'instance.json')));
    assert.deepEqual(JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', 'insthole0001', 'meta.json'), 'utf8')), { label: '2026-06' });
    assert.deepEqual(JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', 'instlive0002', 'meta.json'), 'utf8')), { label: '2026-06' });
  } finally {
    cleanup(base);
  }
});

test('--apply migrates full realistic v1 tree cleanly and keeps closed git repo 100% clean', () => {
  const { base, orig, copy, s1Id, s2Id } = makePair();
  try {
    // Run via CLI subprocess to exercise argument parsing and JSON stdout.
    const dryOut = execFileSync(process.execPath, [SCRIPT, orig, copy, '--dry-run'], { encoding: 'utf8' });
    const dryJson = JSON.parse(dryOut);
    assert.equal(dryJson.status, 'dry run');
    assert.equal(dryJson.abandoned.length, 1);

    const applyOut = execFileSync(process.execPath, [SCRIPT, orig, copy, '--apply'], { encoding: 'utf8' });
    const applyJson = JSON.parse(applyOut);
    assert.equal(applyJson.status, 'converted');
    assert.equal(applyJson.series, 2);
    assert.equal(applyJson.instances, 4);
    assert.equal(applyJson.active, 3);
    assert.equal(applyJson.deleted, 1);
    assert.equal(applyJson.notesMoved, 1);

    // instances/ removed completely.
    assert.ok(!existsSync(join(copy, 'instances')));

    // .rf/tree.json upgraded to v2 complete.
    const envelope = JSON.parse(readFileSync(join(copy, '.rf', 'tree.json'), 'utf8'));
    assert.equal(envelope.format, 'rollforward-series-owner');
    assert.equal(envelope.version, 2);
    assert.equal(envelope.minReader, '0.13.0');
    assert.equal(envelope.state, 'complete');
    assert.ok(envelope.tree.series[s1Id]);

    // Active (open, closed, legacy abandoned) moved into series/<sid>/content/<label>/.
    for (const [id, label] of [
      ['instopen0001', '2026-04'],
      ['instclos0002', '2026-03'],
      ['instaban0003', '2026-02-draft'],
    ]) {
      assert.ok(existsSync(join(copy, 'series', s1Id, 'content', label, 'instance.json')));
      assert.deepEqual(
        JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', id, 'meta.json'), 'utf8')),
        { label },
      );
    }

    // Deleted moved into series/<sid>/deleted/<id>/ with meta.json written.
    assert.ok(existsSync(join(copy, 'series', s1Id, 'deleted', 'instdele0004', 'instance.json')));
    assert.ok(!existsSync(join(copy, 'series', s1Id, 'content', '2026-01')));
    assert.deepEqual(
      JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', 'instdele0004', 'meta.json'), 'utf8')),
      { label: '2026-01' },
    );

    // Notes moved from series/<sid>/notes -> series/<sid>/content/.notes with attachments intact.
    assert.ok(!existsSync(join(copy, 'series', s1Id, 'notes')));
    assert.equal(
      readFileSync(join(copy, 'series', s1Id, 'content', '.notes', 'files', 'note.txt'), 'utf8'),
      'accrual checklist\n',
    );
    assert.ok(existsSync(join(copy, 'series', s1Id, 'content', '.notes', 'log.jsonl')));

    // .check/working created empty with mode 0555 on every series (including empty series), matching ensureSeriesContent.
    for (const sid of [s1Id, s2Id]) {
      const checkDir = join(copy, 'series', sid, 'content', '.check');
      const checkWorking = join(checkDir, 'working');
      assert.ok(existsSync(checkWorking));
      assert.deepEqual(readdirSync(checkWorking), []);
      assert.equal(statSync(checkWorking).mode & 0o777, 0o555);
    }

    // Browser manifests preserved intact.
    assert.deepEqual(
      JSON.parse(readFileSync(join(copy, '.rf', 'browser-manifests', 'instclos0002', 'sess1.json'), 'utf8')),
      { version: 2, sessionId: 'sess1' },
    );

    // Migrated closed instance git repo is 100% clean.
    const gitStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: join(copy, 'series', s1Id, 'content', '2026-03'),
      encoding: 'utf8',
    });
    assert.equal(gitStatus, '');

    // ORIGINAL is completely untouched.
    assert.equal(JSON.parse(readFileSync(join(orig, '.rf', 'tree.json'), 'utf8')).version, 1);
    assert.ok(existsSync(join(orig, 'instances', 'instclos0002')));

    // Re-running on converted COPY refuses cleanly (no resume state).
    assert.throws(() => migrateStorageV2(orig, copy, { apply: false }), /already version 2.*delete COPY and re-copy from ORIGINAL/);
    assert.throws(() => migrateStorageV2(orig, copy, { apply: true }), /already version 2.*delete COPY and re-copy from ORIGINAL/);
  } finally {
    cleanup(base);
  }
});

test('Should-fix #4: preflight refuses hard-linked regular files anywhere in COPY (protects ORIGINAL against cp -al)', () => {
  const { base, orig, copy } = makePair();
  try {
    const workFile = join(copy, 'instances', 'instopen0001', 'working', 'shared.txt');
    const origWorkFile = join(orig, 'instances', 'instopen0001', 'working', 'shared.txt');
    writeFileSync(origWorkFile, 'original bytes\n');
    linkSync(origWorkFile, workFile);
    assert.throws(() => migrateStorageV2(orig, copy), /hard-linked file in COPY/);
  } finally {
    cleanup(base);
  }
});

test('F2 + e2e --verify-only: legacy deleted hole with invalid folder label migrates and boots read-only cleanly', async () => {
  const { base, orig, copy, s1Id } = makePair({
    instances: [
      {
        id: 'instopen0001',
        series: 'ser000000001',
        label: '2026-04',
        status: 'open',
        events: [{ seq: 1, at: '2026-04-01T00:00:00.000Z', by: 'alice@example.com', op: 'create' }],
      },
      {
        id: 'insthole0002',
        series: 'ser000000001',
        label: '..legacy/bad',
        status: 'deleted',
        events: [{ seq: 1, at: '2026-01-10T00:00:00.000Z', by: 'alice@example.com', op: 'delete' }],
      },
      {
        id: 'insthole0003',
        series: 'ser000000001',
        label: '.notes',
        status: 'deleted',
        events: [{ seq: 1, at: '2026-01-11T00:00:00.000Z', by: 'alice@example.com', op: 'delete' }],
      },
    ],
  });
  try {
    // Strip upload/ and working/ from deleted tombstones so they match real v1 cleared holes.
    for (const dir of [orig, copy]) {
      for (const id of ['insthole0002', 'insthole0003']) {
        rmSync(join(dir, 'instances', id, 'upload'), { recursive: true, force: true });
        rmSync(join(dir, 'instances', id, 'working'), { recursive: true, force: true });
      }
      writeFileSync(join(dir, '.rf', 'users.json'), JSON.stringify({ 'alice@example.com': { role: 'admin', epoch: 1 } }));
      writeFileSync(join(dir, '.rf', 'connections.json'), '{}');
      mkdirSync(join(dir, 'agents'), { recursive: true });
    }

    const report = migrateStorageV2(orig, copy, { apply: true });
    assert.equal(report.status, 'converted');
    assert.equal(report.active, 1);
    assert.equal(report.deleted, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', 'insthole0002', 'meta.json'), 'utf8')), { label: '..legacy/bad' });
    assert.deepEqual(JSON.parse(readFileSync(join(copy, 'series', s1Id, 'events', 'insthole0003', 'meta.json'), 'utf8')), { label: '.notes' });

    // Read-only openStore succeeds cleanly on the migrated copy!
    checkAuthorityFormat(copy, true);
    openStore(copy, undefined, true);
    assert.equal(instance('insthole0002').hole, true);
    assert.equal(instance('insthole0002').label, '..legacy/bad');
    assert.equal(instance('insthole0003').hole, true);
    assert.equal(instance('insthole0003').label, '.notes');

    // End-to-end boot via `node src/server.ts COPY PORT --verify-only`!
    const probe = createServer();
    await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(ok => probe.close(() => ok()));
    const app = spawn(process.execPath, ['src/server.ts', copy, String(port), '--verify-only'], {
      cwd: process.cwd(),
      env: {
        ...process.env, HOME: base, RF_SCRATCH: join(base, 'scratch'),
        RF_OIDC_ISSUER: 'http://127.0.0.1:1', RF_OIDC_CLIENT_ID: 'local',
        RF_PUBLIC_URL: 'http://127.0.0.1', RF_OIDC_REDIRECT_URI: 'http://127.0.0.1/auth/callback',
        RF_MIN_FREE_GB: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let info = '', errors = '';
    app.stderr.on('data', b => { errors += b; });
    try {
      await new Promise<void>((ok, fail) => {
        app.once('exit', code => fail(new Error(`--verify-only exited ${code}: ${errors}`)));
        app.stdout.on('data', b => {
          info += b;
          if (/rollforward on http:\/\/127\.0\.0\.1:\d+, .*\(verification only\)/.test(info)) ok();
        });
      });
    } finally {
      if (app.exitCode === null) { app.kill('SIGTERM'); await once(app, 'exit'); }
    }
  } finally {
    cleanup(base);
  }
});
