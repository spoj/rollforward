import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, parseCount, rfDir, saveTree, treeView, writeJson } from '../src/system.ts';
import { usersView } from '../src/auth.ts';
import { approved, grantsView, pruneGrants } from '../src/grants.ts';
import { logins, saveLogin } from '../src/logins.ts';

const repo = join(import.meta.dirname, '..');

test('approved() and no-change pruneGrants() read frozen views with zero extra parses or writes while preserving all grant rules', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-grants-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);

  const alice = 'alice@demo.test';
  const disabledUser = 'disabled@demo.test';
  const ghostUser = 'ghost@demo.test';
  const now = new Date().toISOString();

  saveTree({
    workspaces: {
      w1: { name: 'Work', owners: [alice], members: [disabledUser] },
    },
    series: {},
  });
  writeJson('users.json', {
    [alice]: { role: 'user', name: 'Alice' },
    [disabledUser]: { role: 'user', name: 'Disabled', disabled: true },
  });
  writeJson('grants.json', {
    g1: { workspace: 'w1', person: alice, site: 'erp', reason: 'ok', at: now, state: 'approved', by: alice, decided: now },
    g2: { workspace: 'w1', person: disabledUser, site: 'erp', reason: 'disabled retains approval', at: now, state: 'approved', by: alice, decided: now },
    g3: { workspace: 'w1', person: ghostUser, site: 'erp', reason: 'missing user with existing ws retained', at: now, state: 'pending' },
  });

  // Warm the frozen views.
  assert.equal(approved('erp', alice, 'w1'), true);
  assert.equal(approved('erp', disabledUser, 'w1'), true);
  assert.equal(approved('erp', ghostUser, 'w1'), false);
  treeView();
  usersView();
  grantsView();

  const grantsFile = join(rfDir(), 'grants.json');
  const beforeStat = statSync(grantsFile);
  const beforeBytes = readFileSync(grantsFile, 'utf8');
  const parsesBefore = parseCount();

  // Repeated approved() and no-op pruneGrants() must not re-parse or write grants.json.
  for (let i = 0; i < 5; i++) {
    assert.equal(approved('erp', alice, 'w1'), true);
    pruneGrants();
  }
  assert.equal(parseCount(), parsesBefore, 'warm approved() and no-op pruneGrants() must do 0 JSON parses');
  const afterStat = statSync(grantsFile);
  assert.equal(afterStat.ino, beforeStat.ino, 'no-op pruneGrants() must not rewrite grants.json');
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(readFileSync(grantsFile, 'utf8'), beforeBytes);

  // Frozen views remain intact and all 3 grants stay live.
  assert.equal(Object.isFrozen(grantsView()), true);
  assert.equal(grantsView().g1.state, 'approved');
  assert.equal(grantsView().g2.state, 'approved');
  assert.equal(grantsView().g3.state, 'pending');
});

test('pruneGrants() revokes missing-workspace and lost-access grants in one save and runs unused() after saving', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-grants-revoke-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initSystem(root);

  const alice = 'alice@demo.test';
  const bob = 'bob@demo.test';
  const now = new Date().toISOString();

  saveTree({
    workspaces: {
      w1: { name: 'Work', owners: [alice], members: [] },
    },
    series: {},
  });
  writeJson('users.json', {
    [alice]: { role: 'user', name: 'Alice' },
    [bob]: { role: 'user', name: 'Bob' },
  });
  saveLogin(alice, { id: 'web:missingws', kind: 'website', name: 'MissingWS', since: now, offers: [] }, 'secret1');
  saveLogin(bob, { id: 'web:erp', kind: 'website', name: 'ERP', since: now, offers: [] }, 'secret2');
  writeJson('grants.json', {
    gKeep: { workspace: 'w1', person: alice, site: 'keep', reason: 'ok', at: now, state: 'approved', by: alice, decided: now },
    gMissingWs: { workspace: 'w-gone', person: alice, site: 'missingws', reason: 'ws removed', at: now, state: 'approved', by: alice, decided: now },
    gLostAccess: { workspace: 'w1', person: bob, site: 'erp', reason: 'removed from ws', at: now, state: 'approved', by: alice, decided: now },
  });

  const beforeView = grantsView();
  pruneGrants();

  // Original frozen view object must not have been mutated.
  assert.equal(beforeView.gMissingWs.state, 'approved');
  assert.equal(beforeView.gLostAccess.state, 'approved');

  // Saved view reflects revocations and unused() signed out the revoked website logins.
  const after = grantsView();
  assert.equal(after.gKeep.state, 'approved');
  assert.equal(after.gMissingWs.state, 'revoked');
  assert.equal(after.gMissingWs.by, 'server');
  assert.equal(after.gLostAccess.state, 'revoked');
  assert.equal(after.gLostAccess.by, 'server');
  assert.equal(logins(alice).some(l => l.id === 'web:missingws'), false, 'unused() must sign out after missing-workspace revocation');
  assert.equal(logins(bob).some(l => l.id === 'web:erp'), false, 'unused() must sign out after lost-access revocation');
});

test('pruneGrants() honors RF_ADMINS effective role for visibility', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-grants-admins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { initSystem, saveTree, writeJson } from './src/system.ts';
    import { grantsView, pruneGrants } from './src/grants.ts';
    const root = ${JSON.stringify(root)}, envAdmin = 'envadmin@demo.test', now = new Date().toISOString();
    initSystem(root);
    saveTree({ workspaces: { w1: { name: 'Private', owners: ['other@demo.test'], members: [] } }, series: {} });
    writeJson('users.json', { [envAdmin]: { role: 'user', name: 'Env Admin' } });
    writeJson('grants.json', {
      g1: { workspace: 'w1', person: envAdmin, site: 'erp', reason: 'admin via RF_ADMINS', at: now, state: 'approved', by: envAdmin, decided: now },
    });
    pruneGrants();
    console.log(JSON.stringify({ state: grantsView().g1.state }));
  `], { cwd: repo, env: { ...process.env, RF_ADMINS: 'envadmin@demo.test' }, encoding: 'utf8' });
  assert.equal(JSON.parse(out.trim()).state, 'approved');
});
