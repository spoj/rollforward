// Child process for the live-view HTTP and socket tests. No agent worker runs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Browsers } from '../../src/browsers.ts';
import { authority, saveLogin } from '../../src/logins.ts';
import { listenRun } from '../../src/sandbox.ts';
import { createInstance } from '../../src/store.ts';
import { saveTree, writeJson } from '../../src/system.ts';
import { active, byToken, type Active } from '../../src/waker.ts';
import { seedCatalogSites } from '../catalog-fixture.ts';
import { ownSeries } from '../owner-fixture.ts';

const owner = 'owner@demo.test', viewer = 'viewer@demo.test', sites = ['plain', 'protected'];
const [root] = process.argv.slice(2);
const ready = Promise.withResolvers<string>();
const log = console.log;
console.log = (...args: unknown[]) => {
  const base = /^rollforward on (http:\/\/[^,]+),/.exec(String(args[0]))?.[1];
  if (base) ready.resolve(base);
  log(...args);
};
await import('../../src/server.ts');
const base = await ready.promise;
console.log = log;
process.send!({ base });
const [cookie] = await once(process, 'message') as [string];

saveTree({ workspaces: { w: { name: 'Work', owners: [owner], members: [], viewers: [viewer] } }, series: { s: { name: 'Site work', workspace: 'w' } } });
writeJson('capabilities.json', { 'browser-guard': [owner], vpn: [owner] });
writeJson('grants.json', Object.fromEntries(sites.map(site => [site, { workspace: 'w', person: owner, site, catalogSite: site, state: 'approved' }])));
seedCatalogSites(Object.fromEntries(sites.map(site => [site, { url: `https://${site}.example.test/app`, writeback: false }])));
for (const site of sites) {
  const id = `web:${site}`;
  saveLogin(owner, { id, site, kind: 'website', name: site, since: 'fixed', offers: [{ id, name: site }] }, JSON.stringify({ cookies: [], origins: [] }));
}
mkdirSync(join(root, 'series', 's'), { recursive: true });
ownSeries('s', owner, sites.map(site => `web:${site}`));
const inst = createInstance('s', 'Week', owner);
const selected = authority(inst);
inst.append('server', 'run', { run: 1, runner: owner, authority: selected });
const browsers = new Browsers(inst, 1);
const [v4, v5] = await Promise.all(sites.map(site => browsers.browser(site)));
assert.ok(v4 && v5);
assert.equal(browsers.view('plain', v4)?.guarded, false);
assert.equal(browsers.view('protected', v5)?.guarded, true);
const token = 'fixture-run', socketPath = join(root, 'run.sock');
const run = { inst, n: 1, runner: owner, authority: selected, workspace: 'w', browsers, token } as Active;
active.set(inst.id, run);
byToken.set(token, run);
await once(listenRun(socketPath, token), 'listening');

const post = async (path: string, body: object = {}) => {
  const r = await fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(r.status, 200, `${path}: ${r.status === 200 ? '' : await r.text()}`);
  return r;
};
const signIn = (await (await post('/logins/web/plain')).json()).id;
const probe = (await (await post('/websites/plain/probe')).json()).id;
await (await post('/vpns', { name: 'test', type: 'fortinet', gateway: 'vpn.example.test:443' })).text();
const vpn = (await (await post('/vpns/test/signins')).json()).id;
assert.ok(signIn && probe && vpn);
process.send!({ views: {
  signIn: `/signins/${signIn}/view`, probe: `/probes/${probe}/view`, vpn: `/signins/${vpn}/view`,
  v4: `/runs/${inst.id}/plain/view`, v5: `/runs/${inst.id}/protected/view`,
}, v5, agent: { socketPath, path: `/browsers/${token}/plain` } });
