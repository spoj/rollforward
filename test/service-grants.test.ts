import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { asPerson, upsertUser } from '../src/auth.ts';
import { openStore } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { setConnection } from '../src/connections.ts';
import { checkTicks, connectService, logins, unoffer } from '../src/logins.ts';
import { ask, decide, grandfatherService, grantsView, revoke } from '../src/grants.ts';
import service from '../src/connections/service.ts';

// A service set --approval true: each person's use of each of its paths in a workspace is approved by its owners, as a website's.
const admin = 'admin@demo.test', olga = 'olga@demo.test', bob = 'bob@demo.test', carl = 'carl@demo.test';
let root = '';
const at = '2026-01-01T00:00:00Z';
const consent = (sid: string) => seriesSettings(join(root, 'series', sid));
const offers = (email: string, id = 'drop') => logins(email).find(l => l.id === id)?.offers.map(o => o.id) ?? [];
const svc = (paths: string, extra: Record<string, unknown> = {}) => setConnection('drop', { type: 'service', url: 'http://127.0.0.1:9000', paths, key: 'k', ...extra }, admin);

beforeEach(t => {
  root = mkdtempSync(join(tmpdir(), 'rf-service-grants-'));
  initSystem(root);
  openStore(root);
  writeJson('connections.json', {});
  upsertUser(admin, { name: 'Admin', role: 'admin' });
  for (const [e, n] of [[olga, 'Olga'], [bob, 'Bob'], [carl, 'Carl']]) upsertUser(e, { name: n, role: 'user' });
  saveTree({ workspaces: { w: { name: 'Finance', owners: [olga], members: [bob, carl] } }, series: { s: { name: 'Ledger', workspace: 'w' }, c: { name: 'Close', workspace: 'w' } } });
  t.after(() => rmSync(root, { recursive: true, force: true }));
});

test('a service path is named with PREFIX=LABEL, approval is true or false, and a person connects paths one by one', async () => {
  assert.deepEqual(service.settings({ url: 'http://h:1', paths: 'ftp/=FNA DMS, sco/ = SCO DMS,raw/', approval: 'true' }),
    { url: 'http://h:1', paths: ['ftp/', 'sco/', 'raw/'], labels: { 'ftp/': 'FNA DMS', 'sco/': 'SCO DMS' }, approval: true });
  assert.equal('approval' in service.settings({ url: 'http://h:1', paths: 'a/', approval: false }), false);
  assert.throws(() => service.settings({ url: 'http://h:1', paths: `a/=${'x'.repeat(61)}` }), /at most 60/);
  assert.throws(() => service.settings({ url: 'http://h:1', paths: 'a/', approval: 'maybe' }), /approval: true or false/);
  await svc('AP/=Payables,GL/');
  connectService(bob, 'drop', 'drop:AP/');
  assert.deepEqual(offers(bob), ['drop:AP/']);
  assert.equal(logins(bob).find(l => l.id === 'drop')!.offers[0].label, 'Payables');
  assert.throws(() => connectService(bob, 'drop', 'drop:XX/'), /no path drop:XX\//);
  connectService(bob, 'drop', 'drop:GL/');
  assert.deepEqual(offers(bob), ['drop:AP/', 'drop:GL/']);
  connectService(carl, 'drop');
  assert.deepEqual(offers(carl), ['drop:AP/', 'drop:GL/'], 'no path named: every path, as before');
  await svc('AP/=Payables,GL/,AR/');
  assert.deepEqual(offers(bob), ['drop:AP/', 'drop:GL/'], 'a path added later waits for each person to connect it');
  unoffer(bob, 'drop', 'drop:GL/');
  assert.deepEqual(offers(bob), ['drop:AP/']);
  assert.throws(() => unoffer(bob, 'drop', 'drop:GL/'), /haven't connected/);
  unoffer(bob, 'drop', 'drop:AP/');
  assert.equal(logins(bob).some(l => l.id === 'drop'), false, 'the last path disconnected is the service disconnected');
});

test('without approval a connected path is selected freely; with it, only once the workspace\'s owners approve, and revoking drops it', async () => {
  await svc('AP/,GL/');
  connectService(bob, 'drop');
  assert.deepEqual(checkTicks(bob, ['drop:AP/'], 'w'), ['drop:AP/']);
  await svc('AP/,GL/', { approval: true });
  assert.equal(logins(bob).find(l => l.id === 'drop')!.approval, true);
  assert.throws(() => checkTicks(bob, ['drop:AP/'], 'w'), /needs your approved workspace grant/);
  await assert.rejects(ask(asPerson(carl)!, 'drop:AP/', 'w', 'month end'), /connect drop:AP\/ first/);
  await assert.rejects(ask(asPerson(bob)!, 'drop:AP/', 'w', ' '), /a reason/);
  const asked = await ask(asPerson(bob)!, 'drop:AP/', 'w', 'month end');
  assert.equal(asked.state, 'pending');
  assert.match(asked.said, /Finance's owners, Olga/);
  await assert.rejects(ask(asPerson(bob)!, 'drop:AP/', 'w', 'again'), /asked for drop:AP\/ in Finance already/);
  assert.throws(() => checkTicks(bob, ['drop:AP/'], 'w'), /needs your approved workspace grant/);
  assert.throws(() => decide(asPerson(bob)!, asked.id, true, ''), /owners decide it/);
  decide(asPerson(olga)!, asked.id, true, '');
  assert.equal(grantsView()[asked.id].kind, 'service');
  assert.deepEqual(checkTicks(bob, ['drop:AP/'], 'w'), ['drop:AP/']);
  assert.throws(() => checkTicks(bob, ['drop:GL/'], 'w'), /needs your approved workspace grant/, 'each path is its own grant');
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: at, owner: bob, consent: { by: bob, at, workspace: 'w', logins: ['drop:AP/'], autonomous: false } });
  revoke(asPerson(olga)!, asked.id);
  assert.deepEqual(consent('s').consent?.logins, [], 'a revoked grant drops the tick');
  assert.equal(consent('s').epoch, 2);
  assert.ok(logins(bob).some(l => l.id === 'drop'), 'unlike a website, revoking leaves the path connected');
  const own = await ask(asPerson(olga)!, 'drop:GL/', 'w', 'mine').catch(e => e);
  assert.match(String(own.message ?? own), /connect drop:GL\/ first/);
  connectService(olga, 'drop', 'drop:GL/');
  assert.equal((await ask(asPerson(olga)!, 'drop:GL/', 'w', 'mine')).state, 'approved', 'an owner\'s own ask is approved at once');
});

test('turning approval on approves what owners already selected, once, and nothing only connected', async () => {
  await svc('AP/,GL/');
  connectService(bob, 'drop');
  connectService(carl, 'drop', 'drop:GL/');
  saveSeriesSettings(join(root, 'series', 's'), { version: 1, epoch: 1, since: at, owner: bob, consent: { by: bob, at, workspace: 'w', logins: ['drop:AP/', 'drop:GL/'], autonomous: false } });
  saveSeriesSettings(join(root, 'series', 'c'), { version: 1, epoch: 1, since: at, owner: bob, consent: { by: bob, at, workspace: 'w', logins: ['drop:AP/'], autonomous: false } });
  assert.equal(grandfatherService('drop', ['AP/', 'GL/']), 2, "bob's two paths in Finance; carl selected nothing");
  await svc('AP/,GL/', { approval: true });
  assert.deepEqual(consent('s').consent?.logins, ['drop:AP/', 'drop:GL/'], 'the selection stays');
  assert.deepEqual(consent('c').consent?.logins, ['drop:AP/']);
  assert.equal(consent('s').epoch, 1, 'and its runs are not cut');
  const made = Object.values(grantsView());
  assert.deepEqual(made.map(g => [g.person, g.site, g.workspace, g.state, g.by, g.kind]).sort(), [[bob, 'drop:AP/', 'w', 'approved', 'server', 'service'], [bob, 'drop:GL/', 'w', 'approved', 'server', 'service']]);
  assert.equal(grandfatherService('drop', ['AP/', 'GL/']), 0, 'again, nothing more');
  assert.throws(() => checkTicks(carl, ['drop:GL/'], 'w'), /needs your approved workspace grant/);
});
