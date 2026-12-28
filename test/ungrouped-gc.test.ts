import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, tree, writeJson } from '../src/system.ts';
import { committed } from '../src/git.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { createInstance, HttpError, instance, openStore, seriesDir } from '../src/store.ts';
import { saveSeriesSettings } from '../src/series.ts';
import { held, sweepIdleUngrouped, UNGROUPED_IDLE_MS } from '../src/waker.ts';
import { serverCall, upstreams } from '../src/connections.ts';
import { ask, grants } from '../src/grants.ts';
import { personDir, saveLogin } from '../src/logins.ts';
import { createServer } from 'node:http';

test('sweepIdleUngrouped closes idle tasks for a pilot owner even if packing would fail, leaving recent and recurring instances open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-ungrouped-gc-'));
  const prev = process.env.RF_GIT_REPACK_COMMITS;
  try {
    initSystem(root);
    openStore(root);
    writeJson('users.json', {
      'alice@example.com': { role: 'user', name: 'Alice', epoch: 1 },
      'bob@example.com': { role: 'user', name: 'Bob', epoch: 1 },
    });
    const t = tree();
    t.workspaces.w1 = { name: 'Main', owners: ['alice@example.com'], members: ['alice@example.com'] };
    t.series.s_old = { name: 'Old Task', workspace: 'w1', single: true };
    t.series.s_new = { name: 'New Task', workspace: 'w1', single: true };
    t.series.s_rec = { name: 'Monthly Close', workspace: 'w1' };
    saveTree(t);

    const oldInst = createInstance('s_old', 'Old Task', 'alice@example.com');
    const newInst = createInstance('s_new', 'New Task', 'alice@example.com');
    const recInst = createInstance('s_rec', '2026-11', 'alice@example.com');

    // Backdate oldInst and recInst last log timestamps by 25h; keep newInst fresh.
    const now = Date.now();
    const oldAt = new Date(now - UNGROUPED_IDLE_MS - 3_600_000).toISOString();
    oldInst.log.at(-1)!.at = oldAt;
    recInst.log.at(-1)!.at = oldAt;
    saveSeriesSettings(seriesDir('s_old'), { version: 1, owner: 'alice@example.com', epoch: 1, since: oldAt });
    writeJson('capabilities.json', { 'defer-close-compaction': ['alice@example.com'] });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: oldInst.dir });
    const lock = join(oldInst.dir, '.git', 'gc.pid');
    writeFileSync(lock, `${process.pid} ${hostname()}`);

    process.env.RF_GIT_REPACK_COMMITS = '1';
    const closed = await sweepIdleUngrouped(now);
    await committed(oldInst.id);
    assert.ok(existsSync(lock));
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD^'], { cwd: oldInst.dir, encoding: 'utf8' }).trim(), oldInst.terminalEvent?.commit);
    assert.ok(!existsSync(join(oldInst.dir, '.git', 'rf-pruned')), 'the automatic outcome must not repack or prune');
    assert.deepEqual(closed, [oldInst.id]);
    assert.equal(instance(oldInst.id).doc.status, 'closed');
    assert.equal(instance(oldInst.id).log.at(-2)?.op, 'close');
    assert.equal(instance(oldInst.id).log.at(-1)?.op, 'outcome');
    assert.equal(instance(oldInst.id).log.at(-1)?.by, 'server');
    assert.equal(instance(oldInst.id).log.at(-1)?.text, 'Closed automatically after 24h idle');
    assert.equal(instance(newInst.id).doc.status, 'open');
    assert.equal(instance(recInst.id).doc.status, 'open');
  } finally {
    if (prev === undefined) delete process.env.RF_GIT_REPACK_COMMITS;
    else process.env.RF_GIT_REPACK_COMMITS = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweepIdleUngrouped skips single:true open instances that have a pending wake', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-ungrouped-gc-wake-'));
  try {
    initSystem(root);
    openStore(root);
    writeJson('users.json', {
      'alice@example.com': { role: 'user', name: 'Alice', epoch: 1 },
      'bob@example.com': { role: 'user', name: 'Bob', epoch: 1 },
    });
    const t = tree();
    t.workspaces.w1 = { name: 'Main', owners: ['alice@example.com'], members: ['alice@example.com'] };
    t.series.s_waked = { name: 'Scheduled Task', workspace: 'w1', single: true };
    t.series.s_idle = { name: 'Idle Task', workspace: 'w1', single: true };
    saveTree(t);

    const wakedInst = createInstance('s_waked', 'Scheduled Task', 'alice@example.com');
    const idleInst = createInstance('s_idle', 'Idle Task', 'alice@example.com');

    const now = Date.now();
    const oldAt = new Date(now - UNGROUPED_IDLE_MS - 3_600_000).toISOString();
    wakedInst.log.at(-1)!.at = oldAt;
    idleInst.log.at(-1)!.at = oldAt;

    writeJson('wakes.json', {
      pending: {
        w1: { target: wakedInst.id, at: new Date(now + 3_600_000).toISOString(), from: 'alice@example.com', text: 'check later' },
      },
      requests: {},
      fired: {},
      checks: [],
    });

    const closed = await sweepIdleUngrouped(now);
    assert.deepEqual(closed, [idleInst.id]);
    assert.equal(instance(wakedInst.id).doc.status, 'open');
    assert.equal(instance(idleInst.id).doc.status, 'closed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweepIdleUngrouped skips archived series/workspaces and respects abandon guard (P1 #7, #8)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-ungrouped-gc-arch-'));
  try {
    initSystem(root);
    openStore(root);
    writeJson('users.json', {
      'alice@example.com': { role: 'user', name: 'Alice', epoch: 1 },
      'bob@example.com': { role: 'user', name: 'Bob', epoch: 1 },
    });
    const t = tree();
    t.workspaces.w1 = { name: 'Main', owners: ['alice@example.com'], members: ['alice@example.com'] };
    t.workspaces.w_arch = { name: 'Archived', owners: ['alice@example.com'], members: ['alice@example.com'], archived: '2026-11-01T00:00:00Z' };
    t.series.s_arch = { name: 'Archived Task', workspace: 'w1', single: true, archived: '2026-11-01T00:00:00Z' };
    t.series.s_warch = { name: 'In Archived WS', workspace: 'w_arch', single: true };
    t.series.s_guard = { name: 'Guarded Task', workspace: 'w1', single: true };
    saveTree(t);

    const archInst = createInstance('s_arch', 'Archived Task', 'alice@example.com');
    const warchInst = createInstance('s_warch', 'In Archived WS', 'alice@example.com');
    const guardInst = createInstance('s_guard', 'Guarded Task', 'alice@example.com');

    const now = Date.now();
    const oldAt = new Date(now - UNGROUPED_IDLE_MS - 3_600_000).toISOString();
    archInst.log.at(-1)!.at = oldAt;
    warchInst.log.at(-1)!.at = oldAt;
    guardInst.log.at(-1)!.at = oldAt;

    // P1 #7: close allow guard throwing aborts auto-close without creating a spurious Close commit or .git
    await assert.rejects(guardInst.close({ name: 'server', email: 'server' }, { quiet: true, skipFileCheck: true, allow: () => { throw new Error('guarded'); } }), /guarded/);
    assert.equal(instance(guardInst.id).doc.status, 'open');
    assert.equal(existsSync(join(guardInst.dir, '.git')), false, 'aborted close must not create a Close commit');

    // P1 #8: archived series and archived workspaces are skipped
    const closed = await sweepIdleUngrouped(now);
    assert.deepEqual(closed, [guardInst.id]);
    assert.equal(instance(archInst.id).doc.status, 'open');
    assert.equal(instance(warchInst.id).doc.status, 'open');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweepIdleUngrouped respects RF_UNGROUPED_GC_OWNERS allowlist, rejects empty list, and skips due work (P1-E, P1-F)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-ungrouped-gc-pilot-'));
  const prevOwners = process.env.RF_UNGROUPED_GC_OWNERS;
  try {
    initSystem(root);
    openStore(root);
    writeJson('users.json', {
      'alice@example.com': { role: 'user', name: 'Alice', epoch: 1 },
      'bob@example.com': { role: 'user', name: 'Bob', epoch: 1 },
    });
    const t = tree();
    t.workspaces.w1 = { name: 'Main', owners: ['alice@example.com', 'bob@example.com'], members: [] };
    t.series.s_alice = { name: 'Alice Idle', workspace: 'w1', single: true };
    t.series.s_bob = { name: 'Bob Idle', workspace: 'w1', single: true };
    t.series.s_due = { name: 'Alice Due', workspace: 'w1', single: true };
    t.series.s_held = { name: 'Alice Login Held', workspace: 'w1', single: true };
    saveTree(t);

    const aliceInst = createInstance('s_alice', 'Alice Idle', 'alice@example.com');
    const bobInst = createInstance('s_bob', 'Bob Idle', 'bob@example.com');
    const dueInst = createInstance('s_due', 'Alice Due', 'alice@example.com');
    dueInst.append('alice@example.com', 'comment', { text: 'please run this', authorityEpoch: 1, authorityOwner: 'alice@example.com' });
    const heldInst = createInstance('s_held', 'Alice Login Held', 'alice@example.com');
    heldInst.append('alice@example.com', 'comment', { text: 'needs entra', authorityEpoch: 1, authorityOwner: 'alice@example.com' });
    heldInst.append('server', 'expired', {
      login: 'entra',
      runner: 'alice@example.com',
      initiator: 'alice@example.com',
      authority: { version: 1, owner: 'alice@example.com', epoch: 1, workspace: 'w1', logins: [], autonomous: true },
    });

    const writeSettings = (sid: string, owner: string) => {
      const at = new Date().toISOString();
      saveSeriesSettings(seriesDir(sid), { version: 1, owner, epoch: 1, since: at, consent: { by: owner, at, workspace: 'w1', logins: [], autonomous: true } });
    };
    writeSettings('s_alice', 'alice@example.com');
    writeSettings('s_bob', 'bob@example.com');
    writeSettings('s_due', 'alice@example.com');
    writeSettings('s_held', 'alice@example.com');

    assert.equal(held(heldInst, 'entra', 'alice@example.com'), true, 'fixture task should be login-held');

    const now = Date.now();
    const oldAt = new Date(now - UNGROUPED_IDLE_MS - 3_600_000).toISOString();
    aliceInst.log.at(-1)!.at = oldAt;
    bobInst.log.at(-1)!.at = oldAt;
    dueInst.log.at(-1)!.at = oldAt;
    heldInst.log.at(-1)!.at = oldAt;

    // Empty/whitespace-only RF_UNGROUPED_GC_OWNERS must disable GC, never select everyone
    process.env.RF_UNGROUPED_GC_OWNERS = ' ,  ';
    assert.deepEqual(await sweepIdleUngrouped(now), []);
    assert.equal(instance(aliceInst.id).doc.status, 'open');
    assert.equal(instance(bobInst.id).doc.status, 'open');

    // Named pilot owner selects only alice's idle task, skipping bob's, alice's due task, and alice's login-held task (P1-6)
    process.env.RF_UNGROUPED_GC_OWNERS = 'alice@example.com';
    const closed = await sweepIdleUngrouped(now);
    assert.deepEqual(closed, [aliceInst.id]);
    assert.equal(instance(aliceInst.id).doc.status, 'closed');
    assert.equal(instance(bobInst.id).doc.status, 'open');
    assert.equal(instance(dueInst.id).doc.status, 'open');
    assert.equal(instance(heldInst.id).doc.status, 'open', 'login-held task must NOT be closed by GC');
  } finally {
    if (prevOwners === undefined) delete process.env.RF_UNGROUPED_GC_OWNERS;
    else process.env.RF_UNGROUPED_GC_OWNERS = prevOwners;
    rmSync(root, { recursive: true, force: true });
  }
});

test('serverCall honors checkpoint before 429 resend (P1-G)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-servercall-checkpoint-'));
  let hits = 0;
  const upstream = createServer((_req, res) => {
    hits++;
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });
  await new Promise<void>(ok => upstream.listen(0, '127.0.0.1', ok));
  const port = (upstream.address() as { port: number }).port;
  const prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test';
  try {
    initSystem(root);
    upstreams['openrouter.ai'] = `http://127.0.0.1:${port}`;
    let checks = 0;
    await assert.rejects(
      () => serverCall(
        'openrouter',
        '/api/v1/chat/completions',
        { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
        { kind: 'website-check', site: 'example.com', person: 'alice@example.com' },
        5_000,
        () => {
          checks++;
          if (checks >= 2) throw Object.assign(new Error('revoked during backoff'), { status: 409 });
        },
      ),
      /revoked during backoff/,
    );
    assert.equal(hits, 1, 'must not send a second upstream request after checkpoint fails during 429 backoff');
  } finally {
    delete upstreams['openrouter.ai'];
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
    upstream.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('grants.ask enforces request recheck before saving or self-approving a grant (P1-5)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-grants-recheck-'));
  try {
    initSystem(root);
    writeJson('users.json', {
      'alice@example.com': { role: 'admin', name: 'Alice', groups: [], epoch: 1 },
    });
    const t = tree();
    t.workspaces.w1 = { name: 'Main', owners: ['alice@example.com'], members: [] };
    saveTree(t);
    seedCatalogSites({ erp: { url: 'https://erp.example.com/', added: new Date().toISOString() } });
    saveLogin('alice@example.com', { id: 'web:erp', kind: 'web', name: 'erp', offers: [{ id: 'web:erp', name: 'erp' }], since: new Date().toISOString() }, JSON.stringify({ cookies: [] }));

    await assert.rejects(
      () => ask(
        { email: 'alice@example.com', name: 'Alice', role: 'admin', groups: [] },
        'erp',
        'w1',
        'need erp',
        () => { throw new HttpError(401, 'sign in first'); },
      ),
      /sign in first/,
    );
    assert.equal(Object.keys(grants()).length, 0, 'expired/revoked credential must not save or self-approve a grant');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
