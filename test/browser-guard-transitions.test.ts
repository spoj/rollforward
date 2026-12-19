import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { authority, saveLogin } from '../src/logins.ts';
import { startMessageStore } from '../src/message-store.ts';
import { createInstance, openStore } from '../src/store.ts';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { ownSeries } from './owner-fixture.ts';

const owner = 'owner@demo.test', catalog = 'portal', site = 'vendor', alias = 'vendor-2';
const selected = [site, alias];
const opens: { id: string; path: string }[] = [], remotes = new Set<string>();
let root = '', serial = 0, pollStatus = 200;
let firstCreate: 'lost' | 'refused' | 'bad-echo' | undefined;
let refuseDelete = false;
let createSeen: PromiseWithResolvers<string>, startSeen: PromiseWithResolvers<string>, pollSeen: PromiseWithResolvers<string>;
let upstreamClosed: PromiseWithResolvers<void>, capsSeen: PromiseWithResolvers<void>;
let capsGate: PromiseWithResolvers<void> | undefined;
let createGate: PromiseWithResolvers<void> | undefined, startGate: PromiseWithResolvers<void> | undefined;
let pollGate: PromiseWithResolvers<void> | undefined, sealGate: PromiseWithResolvers<void> | undefined;

const service = createServer(async (req, res) => {
  const { pathname } = new URL(req.url!, 'http://browser.test');
  const [, , id, part, action] = pathname.split('/');
  const send = (status: number, body: unknown) => {
    if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  if (pathname === '/capabilities') {
    capsSeen.resolve();
    await capsGate?.promise;
    return send(200, { version: 'test', auditV2: 2, ceiling: true, seal: true, activity: true, sessionsV4: true, guardV1: true });
  }
  if (pathname === '/sessions') return send(200, firstCreate === 'bad-echo' ? [] : [...remotes].map(id => ({ id })));
  if (req.method === 'POST' && (pathname === '/v4/sessions' || pathname === '/v5/sessions')) {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
    const id = `test-${++serial}`;
    opens.push({ id, path: pathname });
    remotes.add(id);
    createSeen.resolve(id);
    if (opens.length === 1) {
      await createGate?.promise;
      if (firstCreate === 'lost') { remotes.delete(id); return res.destroy(); }
      if (firstCreate === 'refused') { remotes.delete(id); return send(503, { error: 'private service detail' }); }
      if (firstCreate === 'bad-echo') return send(201, { id });
    }
    return send(201, { id, ...(body.guard && { guard: body.guard }) });
  }
  if (!remotes.has(id)) return send(404, {});
  if (part === 'guard' && action === 'start') {
    startSeen.resolve(id);
    await startGate?.promise;
    return send(200, { started: true });
  }
  if (part === 'guard' && req.method === 'GET') {
    pollSeen.resolve(id);
    await pollGate?.promise;
    return send(pollStatus, pollStatus === 200 ? { requests: [] } : { error: 'untrusted_private_upstream_error' });
  }
  if (part === 'seal') {
    await sealGate?.promise;
    return send(200, { sealed: true, state: null, logCursor: 0, cdpCursor: 0, shotCursor: 0 });
  }
  if (req.method === 'DELETE') {
    if (refuseDelete) return send(503, {});
    remotes.delete(id);
    return send(200, { deleted: true });
  }
  return send(404, {});
});
service.on('upgrade', (req, socket) => {
  assert.equal(req.headers.authorization, 'Bearer bridge-test');
  assert.equal(req.url, `/sessions/${opens.at(-1)?.id}/cdp`);
  socket.once('close', () => upstreamClosed.resolve());
  socket.once('end', () => socket.destroy());
  socket.resume();
  socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
});
service.listen(0, '127.0.0.1');
await once(service, 'listening');
Object.assign(process.env, {
  RF_BROWSER_URL: `http://127.0.0.1:${(service.address() as { port: number }).port}`,
  RF_BROWSER_KEY: 'bridge-test', RF_BROWSER_FINALIZE_ATTEMPTS: '1',
});
delete process.env.RF_TUNNEL_URL;
delete process.env.OPENROUTER_API_KEY;
delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
const { Browsers, reap, resetBrowserCeilingVerification, upgradeBrowser } = await import('../src/browsers.ts');
const runs: InstanceType<typeof Browsers>[] = [];
const grantPilot = (on: boolean) => writeJson('capabilities.json', { 'browser-guard': on ? [owner] : [] });
const enroll = (mode = 'observe') => { process.env.RF_BROWSER_GUARD = JSON.stringify({ [catalog]: { mode } }); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rf-guard-transitions-'));
  initSystem(root);
  openStore(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [owner], members: [] } }, series: { s: { name: 'Site work', workspace: 'w' } } });
  writeJson('users.json', { [owner]: { role: 'user' } });
  writeJson('grants.json', Object.fromEntries(selected.map(site => [site, { workspace: 'w', person: owner, site, catalogSite: catalog, state: 'approved' }])));
  seedCatalogSites({ [catalog]: { url: 'https://erp.example.test/app', writeback: false } });
  for (const site of selected) {
    const id = `web:${site}`;
    saveLogin(owner, { id, kind: 'website', site: catalog, name: site, since: 'fixed', offers: [{ id, name: site }] }, JSON.stringify({ cookies: [], origins: [] }));
  }
  enroll();
  grantPilot(false);
  opens.length = 0;
  pollStatus = 200;
  firstCreate = undefined;
  refuseDelete = false;
  createSeen = Promise.withResolvers();
  startSeen = Promise.withResolvers();
  pollSeen = Promise.withResolvers();
  upstreamClosed = Promise.withResolvers();
  capsSeen = Promise.withResolvers();
  capsGate = createGate = startGate = pollGate = sealGate = undefined;
});
function running() {
  const dir = join(root, 'series', 's');
  mkdirSync(dir, { recursive: true });
  startMessageStore(dir);
  ownSeries('s', owner, selected.map(site => `web:${site}`));
  const inst = createInstance('s', 'Week', owner);
  inst.append('server', 'run', { run: 1, runner: owner, authority: authority(inst) });
  const b = new Browsers(inst, 1);
  runs.push(b);
  return b;
}
afterEach(async () => {
  for (const gate of [capsGate, createGate, startGate, pollGate, sealGate]) gate?.resolve();
  await Promise.allSettled(runs.splice(0).map(b => b.end()));
  if (remotes.size) await (await reap()).closed;
  rmSync(root, { recursive: true, force: true });
});
after(() => new Promise<void>(ok => service.close(() => ok())));
const opts = { timeout: 8_000 };
async function waitFor(ready: () => boolean) {
  for (let i = 0; !ready(); i++) {
    assert.ok(i < 150, 'expected lifecycle transition did not happen');
    await sleep(10);
  }
}

test('an unconfigured v4 CDP pipe survives unrelated writes, then disconnects on catalog enrollment', opts, async t => {
  delete process.env.RF_BROWSER_GUARD;
  grantPilot(true);
  const b = running();
  const rf = createServer();
  rf.on('upgrade', (req, socket, head) => { void upgradeBrowser(b, site, req, socket, head); });
  rf.listen(0, '127.0.0.1');
  await once(rf, 'listening');
  const peer = connect((rf.address() as { port: number }).port, '127.0.0.1');
  t.after(() => { peer.destroy(); rf.close(); });
  const handshake = once(peer, 'data');
  peer.write('GET /cdp HTTP/1.1\r\nHost: rf.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  assert.match(String((await handshake)[0]), /101 Switching Protocols/);
  grantPilot(true);
  assert.ok(b.view(site, opens[0].id));
  assert.equal(peer.destroyed, false);
  const closed = once(peer, 'close');
  enroll('enforce');
  grantPilot(true);
  await Promise.all([closed, upstreamClosed.promise]);
  assert.equal(b.view(site), undefined);
  assert.deepEqual(opens.map(o => o.path), ['/v4/sessions']);
});

test('a pilot grant fences an already-connected v4 without another browser request and retires it before any alias reopens', opts, async () => {
  const b = running();
  const id = (await b.browser(site))!;
  const agent = new PassThrough(), driver = new PassThrough();
  assert.equal(b.connected(site, id, agent), true);
  assert.equal(b.drive(site, owner, driver), id);
  sealGate = Promise.withResolvers();
  grantPilot(true);
  assert.equal(agent.destroyed, true);
  assert.equal(driver.destroyed, true);
  assert.equal(b.view(site, id), undefined);
  await assert.rejects(b.browser(alias), /clos|retir/);
  assert.equal(opens.length, 1);
  sealGate.resolve();
  await waitFor(() => !remotes.has(id));
  const next = await b.browser(alias);
  assert.notEqual(next, id);
  assert.deepEqual(opens.map(o => o.path), ['/v4/sessions', '/v5/sessions']);
});

test('a grant while probing the service is applied before sending the first create', opts, async () => {
  resetBrowserCeilingVerification();
  capsGate = Promise.withResolvers();
  const b = running();
  const opening = b.browser(site);
  await capsSeen.promise;
  grantPilot(true);
  capsGate.resolve();
  assert.equal(await opening, opens[0]?.id);
  assert.deepEqual(opens.map(o => o.path), ['/v5/sessions']);
});

test('a transient pilot grant while v4 create is pending fences the reply and pins the whole catalog', opts, async () => {
  const b = running();
  createGate = Promise.withResolvers();
  const opening = b.browser(site).catch(() => undefined);
  const id = await createSeen.promise;
  grantPilot(true);
  grantPilot(false);
  await assert.rejects(b.browser(alias), /protect|clos|retir/);
  createGate.resolve();
  assert.equal(await opening, undefined);
  assert.equal(b.view(site, id), undefined);
  await waitFor(() => !remotes.has(id));
  await assert.rejects(b.browser(alias), /protect/);
  assert.deepEqual(opens.map(o => o.path), ['/v4/sessions']);
});

test('a lost v4 create across enrollment is not cleared by an empty list and requires reconciliation', opts, async () => {
  const b = running();
  firstCreate = 'lost';
  createGate = Promise.withResolvers();
  const opening = assert.rejects(b.browser(site));
  await createSeen.promise;
  grantPilot(true);
  createGate.resolve();
  await opening;
  await (await reap({ skipLive: true })).closed;
  for (const name of selected) await assert.rejects(b.browser(name), /end this run.*check the website/i);
  assert.equal(opens.length, 1);
});

test('a guarded create refusal before navigation does not strand a changed enrollment', opts, async () => {
  grantPilot(true);
  const b = running();
  firstCreate = 'refused';
  createGate = Promise.withResolvers();
  const opening = assert.rejects(b.browser(site), err => err instanceof Error && !err.message.includes('private service detail'));
  await createSeen.promise;
  enroll('enforce');
  grantPilot(true);
  createGate.resolve();
  await opening;
  assert.ok(await b.browser(alias));
  assert.deepEqual(opens.map(o => o.path), ['/v5/sessions', '/v5/sessions']);
});

test('a changed enrollment can reopen only after confirming cleanup of a rejected guard echo', opts, async () => {
  grantPilot(true);
  const b = running();
  firstCreate = 'bad-echo';
  createGate = Promise.withResolvers();
  const opening = assert.rejects(b.browser(site), /guard/);
  const id = await createSeen.promise;
  enroll('enforce');
  grantPilot(true);
  refuseDelete = true;
  createGate.resolve();
  try {
    await opening;
    assert.equal(remotes.has(id), true);
    await assert.rejects(b.browser(alias), /still closing/);
  } finally { refuseDelete = false; }
  await (await reap({ skipLive: true })).closed;
  assert.equal(remotes.has(id), false, 'retry the known id even when the listing omits it');
  assert.ok(await b.browser(alias));
  assert.deepEqual(opens.map(o => o.path), ['/v5/sessions', '/v5/sessions']);
});

test('removing eligibility after a guarded open cannot downgrade another handle of the same catalog', opts, async () => {
  grantPilot(true);
  const b = running();
  const id = (await b.browser(site))!;
  const agent = new PassThrough();
  b.connected(site, id, agent);
  grantPilot(false);
  assert.equal(agent.destroyed, true);
  await assert.rejects(b.browser(alias), /protect|clos|retir/);
  await waitFor(() => !remotes.has(id));
  await assert.rejects(b.browser(alias), /protect/);
  assert.deepEqual(opens.map(o => o.path), ['/v5/sessions']);
});

test('withdrawing enrollment before a v5 navigation acknowledgement aborts startup and fences aliases', opts, async () => {
  grantPilot(true);
  const b = running();
  startGate = Promise.withResolvers();
  const ready = b.browser(site).catch(() => undefined);
  const id = await startSeen.promise;
  delete process.env.RF_BROWSER_GUARD;
  grantPilot(true); // publish the deployment change without changing the person's capability
  await assert.rejects(b.browser(alias), /protect|clos|retir/);
  startGate.resolve();
  assert.equal(await ready, undefined);
  await waitFor(() => !remotes.has(id));
  await assert.rejects(b.browser(alias), /protect/);
  assert.deepEqual(opens.map(o => o.path), ['/v5/sessions']);
});

test('a policy edit without a tree notification still fences a delayed v4 CDP attach', opts, async () => {
  delete process.env.RF_BROWSER_GUARD;
  grantPilot(true);
  const b = running();
  const id = (await b.browser(site))!;
  const agent = new PassThrough();
  assert.equal(b.connected(site, id, agent), true);
  enroll('enforce');
  assert.equal(b.connected(site, id, new PassThrough()), false);
  assert.equal(agent.destroyed, true);
  assert.equal(b.view(site, id), undefined);
});

test('a refused download never records its decoded filename or error text in the call audit', opts, async () => {
  grantPilot(true);
  const b = running();
  const id = (await b.browser(site))!;
  b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}).onStatus(101);
  const sentinel = 'rf-test-token-shaped-sentinel?credential=private';
  await assert.rejects(b.download(site, sentinel, {} as never), /manual control/);
  const entry = b.inst.log.at(-1);
  assert.equal(entry?.op, 'call');
  assert.equal(entry?.status, 409);
  assert.doesNotMatch(JSON.stringify(entry), /rf-test-token-shaped-sentinel|credential=private/);
});

test('intentional poll cancellation at manual takeover does not report a fault or retire the driver', opts, async () => {
  grantPilot(true);
  pollGate = Promise.withResolvers();
  const b = running();
  const id = (await b.browser(site))!;
  await pollSeen.promise;
  const driver = new PassThrough();
  b.beginManual(site, owner, id, driver, () => true, () => {}).onStatus(101);
  pollStatus = 403;
  pollGate.resolve();
  await sleep(30);
  assert.equal(driver.destroyed, false);
  assert.equal(b.view(site, id)?.id, id);
  assert.equal(b.inst.log.some(e => e.op === 'browser-guard' && e.reason === 'session_gone'), false);
});

test('a terminal guard poll fault before navigation acknowledgement makes the browser unavailable', opts, async () => {
  grantPilot(true);
  pollStatus = 403;
  startGate = Promise.withResolvers();
  const opening = running();
  const ready = opening.browser(site).catch(() => undefined);
  const id = await pollSeen.promise;
  await waitFor(() => opening.inst.log.some(e => e.op === 'browser-guard' && e.reason === 'session_gone'));
  startGate.resolve();
  assert.equal(await ready, undefined);
  assert.equal(opening.view(site, id), undefined);
  await waitFor(() => !remotes.has(id));
});

test('a terminal guard poll fault after start cuts observe CDP and retires that exact browser', opts, async () => {
  grantPilot(true);
  pollGate = Promise.withResolvers();
  const b = running();
  const id = (await b.browser(site))!;
  assert.equal(await pollSeen.promise, id);
  const agent = new PassThrough();
  assert.equal(b.connected(site, id, agent), true, 'observe did not wait for a judgment or poll reply');
  pollStatus = 410;
  pollGate.resolve();
  await waitFor(() => b.inst.log.some(e => e.op === 'browser-guard' && e.reason === 'session_gone'));
  assert.equal(agent.destroyed, true);
  assert.equal(b.view(site, id), undefined);
  assert.doesNotMatch(JSON.stringify(b.inst.log), /untrusted_private_upstream_error/);
  await waitFor(() => !remotes.has(id));
});
