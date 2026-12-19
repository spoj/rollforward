import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authority, saveLogin, secret } from '../src/logins.ts';
import { startMessageStore } from '../src/message-store.ts';
import { createInstance, instance, openStore, type Entry } from '../src/store.ts';
import { initSystem, parseCount, readJson, readView, rfDir, saveTree, writeJson } from '../src/system.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { ownSeries } from './owner-fixture.ts';

type Guard = typeof import('../src/browser-guard.ts');
type Mode = ReturnType<Guard['guardMode']>;
const OPTIONS = { timeout: 10_000 };

if (!process.execArgv.includes('--experimental-test-module-mocks')) {
  test('RF guarded browser lifecycle (private browser service and polling stub)', { timeout: 60_000 }, () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--test', fileURLToPath(import.meta.url)], { env, stdio: 'inherit', timeout: 55_000 });
  });
} else {
  const owner = 'owner@demo.test', catalog = 'accounts', site = 'vendor', login = `web:${site}`;
  const baseSite = { url: 'https://erp.example.test/app', hosts: ['assets.example.test'], writeback: true };
  const cookie = (value: string) => ({ cookies: [{ name: 'sid', value, domain: 'erp.example.test', path: '/', expires: -1, secure: true }], origins: [] });
  const grants = { test: { workspace: 'w', person: owner, site, catalogSite: catalog, at: '', state: 'approved' } };
  const remoteSecret = 'fake_upstream_private_value';
  const log = [
    { n: 1, rec: 'http', method: 'POST', url: 'https://erp.example.test/save', status: 0, dispatch: 'unknown' },
    { n: 2, rec: 'http_end', ref: 1, status: 200, dispatch: 'dispatched', guard: { mode: 'enforce', result: 'manual', ms: 0 } },
  ];
  let httpRows: unknown[] = log, cdpRows: unknown[] = [];
  const cdpDrains: number[] = [];
  const remotes = new Set<string>(), stopped: string[] = [], opened: { id: string; path: string; body: any }[] = [], deleted: string[] = [];
  const polls = new Map<string, Parameters<Guard['startGuard']>[0]>();
  let rejectV5 = false, echo: 'missing' | 'wrong' | undefined, startFails = false, sealFails = false;
  let drainFails = false, malformedPage = false;
  let ack: 'refuse' | 'lost' | 'malformed' | undefined;
  const drains: number[] = [], deletes: string[] = [];
  let startGate: PromiseWithResolvers<void> | undefined, sealGate: PromiseWithResolvers<void> | undefined;
  let startSeen: PromiseWithResolvers<string>, sealSeen: PromiseWithResolvers<string>;
  let drainGate: { id: string; seen: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  const holdDrain = (id: string) => drainGate = { id, seen: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
  let root: string, serial = 0;

  const service = createServer(async (req, res) => {
    const { pathname } = new URL(req.url!, 'http://private.test'), [,, id, what, action] = pathname.split('/');
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (pathname === '/capabilities') return send(200, { version: 'test', auditV2: 2, seal: true, activity: true, ceiling: true, sessionsV4: true, guardV1: !rejectV5 });
    if (pathname === '/sessions' && req.method === 'GET') return send(200, [...remotes].map(id => ({ id })));
    if (req.method === 'POST' && ['/v5/sessions', '/v4/sessions', '/sessions'].includes(pathname)) {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
      const id = `test-${++serial}`;
      opened.push({ id, path: pathname, body });
      if (pathname === '/v5/sessions' && rejectV5) return send(404, { error: remoteSecret });
      remotes.add(id);
      return send(201, { id, ...(cdpRows.length && { cdpLog: `/sessions/${id}/cdp-log` }), ...(body.guard && echo !== 'missing' && { guard: echo === 'wrong' ? { v: 1, mode: 'observe', state: remoteSecret } : body.guard }) });
    }
    if (!remotes.has(id)) return send(404, { error: 'no such session' });
    if (what === 'guard' && action === 'start') {
      startSeen.resolve(id);
      await startGate?.promise;
      return startFails ? send(500, { error: remoteSecret }) : send(200, { started: true });
    }
    if (what === 'seal') {
      sealSeen.resolve(id);
      await sealGate?.promise;
      return sealFails ? send(502, { error: remoteSecret }) : send(200, { sealed: true, state: cookie(remoteSecret), logCursor: httpRows.length, cdpCursor: cdpRows.length, shotCursor: 0 });
    }
    const params = new URL(req.url!, 'http://private.test').searchParams;
    if (what === 'page') return send(200, { url: baseSite.url, password: false });
    if (what === 'shots') return send(200, { items: [], nextSeq: 0 });
    if (what === 'log' || what === 'cdp-log') {
      if (drainGate?.id === id) {
        drainGate.seen.resolve();
        await drainGate.resume.promise;
      }
      const after = Number(params.get('after')), rows = what === 'log' ? httpRows : cdpRows;
      (what === 'log' ? drains : cdpDrains).push(after);
      if (malformedPage) return send(200, { entries: [{ method: 'POST' }], nextCursor: rows.length });
      const entries = rows.slice(after, after + 500), nextCursor = after + entries.length;
      return drainFails ? send(502, { error: remoteSecret }) : send(200, { entries, nextCursor, hasMore: nextCursor < rows.length });
    }
    if (req.method === 'DELETE' && pathname === `/sessions/${id}`) {
      deletes.push(req.url!);
      if (ack === 'refuse') return send(502, { error: remoteSecret });
      if (ack === 'malformed') return send(200, {});
      remotes.delete(id);
      deleted.push(id);
      if (ack === 'lost') return res.destroy();
      // Plain DELETE on a guarded browser returns the whole reduced log, without numbers or attribution.
      const value = opened.find(x => x.id === id)?.body.ttl_s === 300 ? 'kept-alive' : remoteSecret;
      return send(200, params.get('sealed') === '1' ? { deleted: true }
        : { state: cookie(value), log: [{ method: log[0].method, url: log[0].url, status: 200 }] });
    }
    return send(404, {});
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
  const select = (forOwner: string, forCatalog: string): Mode => forOwner === owner && forCatalog === catalog
    ? readView<{ mode?: Mode }>('test-guard.json', {}).mode : undefined;
  mock.module(new URL('../src/browser-guard.ts', import.meta.url), { exports: {
    guardMode: select,
    startGuard: (opts: Parameters<Guard['startGuard']>[0]) => {
      assert.equal(readJson<Record<string, { guard?: Mode }>>('browsers.json', {})[opts.sessionId].guard, opts.mode, 'journaled before poll');
      assert.equal(opts.current(), true, 'eligible before navigation');
      polls.set(opts.sessionId, opts);
      return () => stopped.push(opts.sessionId);
    },
  } });
  const { Browsers, drainBrowserJudgments, judgeBrowserSession, keepAlive, listBrowserAudits, probeCapabilities, readBrowserAudit, reap, releaseReapHolds, resumePendingBrowserJudgments } = await import('../src/browsers.ts');
  const all: InstanceType<typeof Browsers>[] = [];
  const loginAs = (value: string, generation = 'first', keepalive?: string) => saveLogin(owner, { id: login, kind: 'website', site: catalog, name: 'Vendor', since: 'fixed', generation, keepalive, offers: [{ id: login, name: 'Vendor' }] }, JSON.stringify(cookie(value)));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rf-browser-guard-bridge-'));
    initSystem(root);
    openStore(root);
    saveTree({ workspaces: { w: { name: 'Work', owners: [owner], members: [] } }, series: { s: { name: 'Site work', workspace: 'w' } } });
    writeJson('users.json', { [owner]: { role: 'user' } });
    writeJson('grants.json', grants);
    seedCatalogSites({ [catalog]: baseSite });
    loginAs('seed');
    writeJson('test-guard.json', { mode: 'enforce' });
    polls.clear();
    remotes.clear();
    opened.length = deleted.length = stopped.length = 0;
    rejectV5 = startFails = sealFails = drainFails = malformedPage = false;
    httpRows = log;
    cdpRows = [];
    drains.length = cdpDrains.length = deletes.length = 0;
    echo = undefined;
    startSeen = Promise.withResolvers();
    sealSeen = Promise.withResolvers();
    startGate = sealGate = drainGate = undefined;
  });
  function running(decide?: ConstructorParameters<typeof Browsers>[2], autonomous = false) {
    const dir = join(root, 'series', 's');
    mkdirSync(dir, { recursive: true });
    startMessageStore(dir);
    ownSeries('s', owner, [login], autonomous);
    return runBrowsers(createInstance('s', 'Week', owner), 1, decide);
  }
  function runBrowsers(inst: ReturnType<typeof instance>, run = 1, decide?: ConstructorParameters<typeof Browsers>[2]) {
    inst.append('server', 'run', { run, runner: owner, authority: authority(inst) });
    const b = new Browsers(inst, run, decide);
    all.push(b);
    return b;
  }
  afterEach(async () => {
    startGate?.resolve();
    sealGate?.resolve();
    drainGate?.resume.resolve();
    sealFails = drainFails = malformedPage = false;
    ack = undefined;
    await Promise.allSettled(all.splice(0).map(b => b.end()));
    if (remotes.size) await (await reap()).closed;
    rmSync(root, { recursive: true, force: true });
  });
  after(() => new Promise<void>(ok => service.close(() => ok())));

  test('v5 registers and starts its poll before navigation and exposes no connection until start succeeds', OPTIONS, async () => {
    assert.equal((await probeCapabilities()).guardV1, true);
    const b = running();
    startGate = Promise.withResolvers();
    const first = b.browser(site);
    const id = await startSeen.promise;
    assert.deepEqual(opened.map(x => x.path), ['/v5/sessions']);
    assert.deepEqual(opened[0].body.guard, { v: 1, mode: 'enforce' });
    assert.equal(opened[0].body.site.siteName, catalog);
    assert.equal(opened[0].body.auditV2.v, 2);
    assert.equal(polls.get(id)?.site, site);
    assert.equal(polls.get(id)?.catalogId, catalog);
    assert.equal(b.watchable().size, 0);
    assert.equal(b.view(site), undefined);
    const pending = new PassThrough();
    assert.equal(b.connected(site, id, pending), false);
    const second = b.browser(site, pending);
    startGate.resolve();
    assert.deepEqual(await Promise.all([first, second]), [id, id]);
    assert.deepEqual([...b.watchable()], [[site, id]]);
    assert.deepEqual(b.guardedViews(), { [site]: { mode: 'enforce', manual: false } });
    pending.destroy();
  });

  test('protected creation fails closed on an old service, unconfirmed guard or failed start', OPTIONS, async () => {
    const b = running();
    for (const variant of ['unsupported', 'missing', 'wrong', 'start-failure']) {
      rejectV5 = variant === 'unsupported';
      echo = variant === 'missing' || variant === 'wrong' ? variant : undefined;
      startFails = variant === 'start-failure';
      await assert.rejects(b.browser(site), err => err instanceof Error && !err.message.includes(remoteSecret) && /guard/i.test(err.message));
      assert.equal(b.watchable().size, 0);
      assert.equal(remotes.size, 0);
      assert.equal(Object.keys(readJson('browsers.json', {})).length, 0);
    }
    assert.deepEqual(opened.map(x => x.path), Array(4).fill('/v5/sessions'));
    assert.deepEqual(deleted, opened.slice(1).map(x => x.id));
  });

  test('a grant revoked during startup stops the poll and never exposes CDP or a view', OPTIONS, async () => {
    const b = running();
    startGate = Promise.withResolvers();
    const first = assert.rejects(b.browser(site), /guarded session/);
    const id = await startSeen.promise;
    writeJson('grants.json', {});
    assert.equal(polls.get(id)?.current(), false);
    assert.equal(b.view(site), undefined);
    assert.deepEqual(stopped, [id]);
    startGate.resolve();
    await first;
    await b.end();
    assert.deepEqual(deleted, [id]);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
  });

  test('request-time current check is bounded and rejects host policy changes without a tree event', OPTIONS, async () => {
    const b = running();
    let probes = 0;
    const entries: Entry[] = [...b.inst.log, ...Array.from({ length: 8_000 }, (_, i) => ({ seq: i + 3, by: 'agent', op: 'call', at: '' }))];
    const counted = new Proxy(entries, { get(target, key, rec) { if (typeof key === 'string' && /^\d+$/.test(key)) ++probes; return Reflect.get(target, key, rec); } });
    Object.defineProperty(b.inst, 'log', { configurable: true, get: () => counted });
    const id = (await b.browser(site))!;
    const check = polls.get(id)!.current;
    probes = 0;
    for (let i = 0; i < 50; i++) assert.equal(check(), true);
    assert.ok(probes < 500, `request-time checks read ${probes} log entries`);
    const ws = readJson<any>('websites.json', {});
    ws.sites[catalog].hosts = [];
    writeFileSync(join(rfDir(), 'websites.json'), JSON.stringify(ws));
    assert.equal(check(), false);
    assert.equal(b.view(site), undefined);
    delete (b.inst as any).log;
    await b.end();
    assert.deepEqual(deleted, [id]);
  });

  test('manual handoff fences old and new agent access; disconnect is terminal and audit reconciles before replacement', OPTIONS, async () => {
    seedCatalogSites({ [catalog]: { ...baseSite, writeback: false } });
    const b = running();
    const id = (await b.browser(site))!;
    const agent = new PassThrough(), driver = new PassThrough();
    assert.equal(b.connected(site, id, agent), true);
    assert.throws(() => b.drive(site, owner, driver), /no browser/);
    assert.throws(() => b.beginManual(site, owner, 'stale', driver, () => true, () => {}), /no guarded browser/);
    assert.throws(() => b.beginManual(site, 'other@demo.test', id, driver, () => true, () => {}), /no guarded browser/);
    assert.throws(() => b.beginManual(site, owner, id, driver, () => false, () => {}), /no guarded browser/);
    assert.equal(agent.destroyed, false, 'refusals must not take the browser over');
    assert.equal(polls.get(id)?.current(), true);
    const handoff = b.beginManual(site, owner, id, driver, () => true, () => {});
    assert.equal(agent.destroyed, true, 'fenced before upgrade acknowledgement');
    assert.deepEqual(stopped, [id]);
    assert.equal(polls.get(id)?.current(), false);
    assert.equal(b.view(site, id)?.id, id, 'watching still works');
    assert.throws(() => b.connected(site, id, agent), /manual control/);
    assert.throws(() => b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}), /no guarded browser/);
    await assert.rejects(b.browser(site), /manual control/);
    await assert.rejects(b.download(site, 'file', {} as never), /manual control/);
    await assert.rejects(b.expire(site), /manual control/);
    assert.equal(b.inst.log.some(e => e.action === 'manual-drive'), false, 'not yet a successful upgrade');
    handoff.onStatus(101);
    assert.equal(b.inst.log.at(-1)?.action, 'manual-drive');
    sealGate = Promise.withResolvers();
    driver.destroy();
    assert.equal(await sealSeen.promise, id);
    assert.equal(handoff.signal.aborted, true);
    await assert.rejects(b.browser(site), /still closing/);
    assert.equal(opened.length, 1);
    sealGate.resolve();
    await wait(() => b.inst.log.some(e => e.action === 'manual-ended') && !readJson<any>('browsers.json', {})[id]);
    assert.match(String(b.inst.log.find(e => e.action === 'manual-ended')?.text), /Check current website state/);
    assert.deepEqual(stopped, [id]);
    assert.deepEqual(deleted, [id]);
    const next = (await b.browser(site))!;
    assert.notEqual(next, id);
    assert.equal(b.view(site, id), undefined);
    assert.throws(() => b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}), /no guarded browser/);
    assert.equal(polls.get(next)?.current(), true);
    const audit = readBrowserAudit(b.inst, id);
    assert.equal(audit.manifest.guard, 'enforce');
    assert.equal(audit.http[0].dispatch, 'dispatched');
    assert.equal(audit.http[0].guard.result, 'manual');
    assert.doesNotMatch(JSON.stringify([audit, b.inst.log]), new RegExp(remoteSecret));
    assert.equal(audit.policy, undefined);
  });

  test('losing guard eligibility during manual control cuts the socket, stops writeback and cannot downgrade that run', OPTIONS, async () => {
    const b = running();
    const id = (await b.browser(site))!;
    const driver = new PassThrough();
    const handoff = b.beginManual(site, owner, id, driver, () => true, () => {});
    handoff.onStatus(101);
    writeJson('test-guard.json', {});
    assert.equal(handoff.signal.aborted, true, 'monitor cuts manual upgrades without another request');
    assert.equal(driver.destroyed, true);
    await wait(() => b.inst.log.some(e => e.action === 'manual-ended') && !readJson<any>('browsers.json', {})[id]);
    await assert.rejects(b.browser(site), /protection.*no longer available/);
    assert.equal(opened.length, 1);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
  });

  test('a failed manual close stays fenced until remote recovery publishes the audit and discards returned login state', OPTIONS, async () => {
    const b = running();
    const id = (await b.browser(site))!;
    const driver = new PassThrough();
    b.beginManual(site, owner, id, driver, () => true, () => {}).onStatus(101);
    sealFails = true;
    await assert.rejects(b.close(site), e => e instanceof Error && /could not finish closing/.test(e.message) && !e.message.includes(remoteSecret));
    assert.equal(driver.destroyed, true);
    await assert.rejects(b.browser(site), /still closing/);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
    sealFails = false;
    await (await reap({ skipLive: true })).closed;
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed', 'even a returned snapshot cannot replace the owner login after manual control');
    assert.deepEqual(deleted, [id]);
    assert.equal(b.inst.log.filter(e => e.action === 'manual-ended').length, 1, 'no lookup in the original Browsers is needed');
    assert.notEqual(await b.browser(site), id);
    assert.equal(b.inst.log.filter(e => e.action === 'manual-ended').length, 1);
  });

  function reload(b: InstanceType<typeof Browsers>) {
    b.cut();
    all.splice(all.indexOf(b), 1);
    initSystem(root);
    openStore(root);
    return instance(b.inst.id);
  }
  const replacement = (inst: ReturnType<typeof instance>) => runBrowsers(inst, 2);

  for (const [day, stage] of ['live close', 'reap after failed seal', 'restart after confirmed seal'].entries()) {
    test(`a sealed manual browser releases its login during ${stage}, not its instance's audit slot`, OPTIONS, async () => {
      const now = new Date(Date.UTC(2030, 0, day + 1));
      writeJson('capabilities.json', { keepalive: [owner] });
      loginAs('seed', 'first', '2030-02-01T00:00:00Z');
      const b = running(), id = (await b.browser(site))!;
      const driver = new PassThrough();
      b.beginManual(site, owner, id, driver, () => true, () => {}).onStatus(101);
      const sealed = stage === 'restart after confirmed seal';
      if (stage !== 'live close') {
        sealFails = !sealed;
        drainFails = sealed;
        await assert.rejects(b.close(site), /could not finish closing/);
        assert.equal(readJson<any>('browsers.json', {})[id]?.phase, sealed ? 'sealed' : 'open');
        sealFails = drainFails = false;
      }
      const inst = sealed ? reload(b) : b.inst;
      if (sealed) releaseReapHolds(); // forget process-local restart holds as a new server would
      const sibling = runBrowsers(createInstance('s', 'Sibling', owner));
      if (!sealed) {
        const conn = new PassThrough();
        const waiting = sibling.browser(site, conn);
        try {
          await wait(() => sibling.inst.log.some(e => e.action === 'wait'));
          await keepAlive(now);
          assert.equal(opened.length, 1, 'active or unconfirmed manual browser still holds the login');
        } finally { conn.destroy(); }
        assert.equal(await waiting, undefined, 'a canceled waiter must not open a browser');
      }

      const gate = holdDrain(id);
      const closing = stage === 'live close' ? b.close(site) : (await reap(sealed ? undefined : { skipLive: true })).closed;
      try {
        await gate.seen.promise;
        assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'sealed');
        assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
        const same = replacement(inst);
        await assert.rejects(same.browser(site), /still closing/);
        await keepAlive(now);
        assert.deepEqual(opened.map(x => x.path), ['/v5/sessions', '/v4/sessions'], 'keepalive can run during the sealed manual drain');
        assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'kept-alive');
        assert.notEqual(await sibling.browser(site), id);
        assert.deepEqual(opened.at(-1)?.body.state, cookie('kept-alive'));
        assert.equal(remotes.has(id), true);
        await assert.rejects(same.browser(site), /still closing/);
      } finally {
        gate.resume.resolve();
        await closing;
      }
      assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'kept-alive', 'manual recovery cannot overwrite refreshed state');
      assert.equal(inst.log.filter(e => e.sessionId === id && e.action === 'manual-ended').length, 1);
      assert.equal(readBrowserAudit(inst, id).integrity.ok, true);
      assert.ok(deletes.includes(`/sessions/${id}?sealed=1`));
    });
  }

  test('a waiter still needs its grant after manual seal releases the login', OPTIONS, async () => {
    const b = running(), id = (await b.browser(site))!, driver = new PassThrough();
    b.beginManual(site, owner, id, driver, () => true, () => {}).onStatus(101);
    const sibling = runBrowsers(createInstance('s', 'Sibling', owner));
    const refused = assert.rejects(sibling.browser(site), { status: 403 });
    void refused.catch(() => {});
    await wait(() => sibling.inst.log.some(e => e.action === 'wait'));
    const gate = holdDrain(id);
    try {
      writeJson('grants.json', {});
      await gate.seen.promise;
      assert.equal(driver.destroyed, true);
      await refused;
      assert.equal(opened.length, 1);
    } finally {
      gate.resume.resolve();
      await b.end();
    }
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
  });

  test('sealed recovery of an ordinary browser still holds the login until writeback', OPTIONS, async () => {
    writeJson('capabilities.json', { keepalive: [owner] });
    loginAs('seed', 'first', '2030-02-01T00:00:00Z');
    const b = running(), id = (await b.browser(site))!;
    drainFails = true;
    await assert.rejects(b.close(site), /could not finish closing/);
    assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'sealed');
    const sibling = runBrowsers(createInstance('s', 'Sibling', owner));
    const next = sibling.browser(site);
    await wait(() => sibling.inst.log.some(e => e.action === 'wait'));
    drainFails = false;
    const gate = holdDrain(id);
    const recovery = await reap({ skipLive: true });
    try {
      await gate.seen.promise;
      await keepAlive(new Date('2030-01-04T00:00:00Z'));
      assert.equal(opened.length, 1);
      assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
    } finally {
      gate.resume.resolve();
      await recovery.closed;
    }
    assert.notEqual(await next, id);
    assert.deepEqual(opened.at(-1)?.body.state, cookie(remoteSecret));
  });

  for (const connected of [false, true]) test(`manual restart after ${connected ? '101' : 'reservation'} leaves one durable, honest warning`, OPTIONS, async () => {
    const b = running(), id = (await b.browser(site))!;
    const handoff = b.beginManual(site, owner, id, new PassThrough(), () => true, () => {});
    if (connected) handoff.onStatus(101);
    const inst = reload(b);
    assert.equal(readJson<any>('browsers.json', {})[id]?.manual, true);
    await (await reap()).closed;
    await (await reap()).closed;
    openStore(root);
    const after = instance(inst.id);
    const notices = after.log.filter(e => e.sessionId === id && e.action && e.action !== 'manual-drive');
    assert.deepEqual(notices.map(e => e.action), [connected ? 'manual-ended' : 'manual-uncertain']);
    if (!connected) assert.match(String(notices[0].text), /could not confirm/i);
    assert.match(String(notices[0].text), /Check current website state.*autosaves/);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'seed');
    assert.deepEqual(deletes, [`/sessions/${id}?sealed=1`]);
    assert.doesNotMatch(JSON.stringify(after.log), new RegExp(remoteSecret));
  });

  for (const failure of ['refuse', 'lost', 'malformed', 'notice'] as const) test(`manual recovery from publication after ${failure} failure never duplicates notices or evidence`, OPTIONS, async () => {
    seedCatalogSites({ [catalog]: { ...baseSite, writeback: false } });
    const b = running(), id = (await b.browser(site))!;
    b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}).onStatus(101);
    if (failure === 'notice') {
      const append = b.inst.append.bind(b.inst);
      b.inst.append = (by, op, fields, opts) => {
        if (fields?.action === 'manual-ended') throw Error('notice append failed');
        return append(by, op, fields, opts);
      };
    } else ack = failure;
    await assert.rejects(b.close(site));
    const inst = reload(b);
    assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'published');
    assert.equal(inst.log.filter(e => e.action === 'manual-ended').length, failure === 'notice' ? 0 : 1);
    const next = replacement(inst);
    await assert.rejects(next.browser(site), /still closing/);
    assert.equal(opened.length, 1);
    ack = undefined;
    await (await reap()).closed;
    assert.equal(inst.log.filter(e => e.action === 'manual-ended').length, 1);
    assert.equal(inst.log.filter(e => e.sessionId === id && !e.action).length, 1);
    assert.deepEqual(drains, [0]);
    assert.deepEqual(deleted, [id]);
    assert.equal(readJson<any>('browsers.json', {})[id], undefined);
    assert.notEqual(await next.browser(site), id);
  });

  test('an unsealed manual session without writeback fences a replacement run, including after restart', OPTIONS, async () => {
    seedCatalogSites({ [catalog]: { ...baseSite, writeback: false } });
    const b = running(), id = (await b.browser(site))!;
    b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}).onStatus(101);
    sealFails = true;
    await assert.rejects(b.close(site));
    const inst = reload(b), next = replacement(inst);
    assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'open');
    await assert.rejects(next.browser(site), /still closing/);
    const before = parseCount();
    for (let i = 0; i < 25; i++) await assert.rejects(next.browser(site), /still closing/);
    assert.equal(parseCount(), before, 'repeated admission checks do not reparse the journal');
    assert.equal(opened.length, 1);
    sealFails = false;
    await (await reap()).closed;
    assert.equal(inst.log.filter(e => e.action === 'manual-ended').length, 1);
    assert.notEqual(await next.browser(site), id);
  });

  test('background retries finish a sealed manual audit before releasing its run-independent slot', OPTIONS, async () => {
    const { startBrowserReap, waitForPendingBrowserAudits, hasPendingBrowserAudit } = await import('../src/browsers.ts');
    seedCatalogSites({ [catalog]: { ...baseSite, writeback: false } });
    const previous = process.env.RF_REAP_RETRY_MS;
    process.env.RF_REAP_RETRY_MS = '25';
    const reaper = await startBrowserReap();
    try {
      await reaper.closed;
      const b = running(), id = (await b.browser(site))!;
      b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}).onStatus(101);
      drainFails = true;
      await assert.rejects(b.close(site));
      const next = replacement(b.inst);
      await assert.rejects(next.browser(site), /still closing/);
      assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'sealed');
      const complete = waitForPendingBrowserAudits(b.inst.id);
      ack = 'refuse';
      drainFails = false;
      await wait(() => deletes.length > 0 && readJson<any>('browsers.json', {})[id]?.phase === 'published');
      assert.equal(hasPendingBrowserAudit(b.inst.id), true);
      await assert.rejects(next.browser(site), /still closing/);
      ack = undefined;
      assert.equal(await complete, true);
      assert.equal(hasPendingBrowserAudit(b.inst.id), false);
      assert.equal(b.inst.log.filter(e => e.action === 'manual-ended').length, 1);
      assert.deepEqual(deleted, [id]);
      assert.notEqual(await next.browser(site), id);
    } finally {
      reaper.stop();
      if (previous === undefined) delete process.env.RF_REAP_RETRY_MS;
      else process.env.RF_REAP_RETRY_MS = previous;
    }
  });

  test('an autonomous restart sees a pending handoff, then the current worker gets its terminal warning without reconnecting', OPTIONS, async t => {
    const { active, message, recover } = await import('../src/waker.ts');
    const { committed } = await import('../src/git.ts');
    const b = running(undefined, true), id = (await b.browser(site))!;
    b.beginManual(site, owner, id, new PassThrough(), () => true, () => {});
    sealFails = true;
    await assert.rejects(b.close(site));
    const inst = reload(b);
    t.mock.timers.enable({ apis: ['setTimeout'] }); // never launch a worker
    recover();
    await committed(inst.id);
    assert.equal(inst.log.at(-1)?.op, 'wake');
    const first = message(inst, 2, inst.log, true, [], authority(inst));
    assert.match(first, /manual handoff.*pending.*[Cc]heck current website state/i);
    const next = replacement(inst), steered: string[] = [];
    active.set(inst.id, { inst, n: 2, authority: authority(inst), browsers: next, view: { names: {} }, sent: inst.log.length, noted: 0, texts: new Map(),
      run: { steer: async (s: string) => { steered.push(s); } } } as never);
    try {
      sealFails = false;
      remotes.delete(id); // lost even the seal; do not claim that no manual action happened
      await (await reap()).closed;
      assert.equal(steered.length, 1);
      assert.match(steered[0], /manual-uncertain.*incomplete.*Check current website state.*autosaves/);
      assert.equal(inst.log.filter(e => e.sessionId === id && e.action).length, 1);
      assert.doesNotMatch(message(inst, 2, [], true), /manual handoff.*pending/i);
    } finally { active.delete(inst.id); }
  });

  for (const failure of ['seal', 'drain', 'malformed numbered page']) test(`guarded ${failure} outage retains the numbered spool and retries without plain DELETE`, OPTIONS, async () => {
    const b = running(), id = (await b.browser(site))!;
    const dir = join(rfDir(), 'browser-spool', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'http.jsonl'), JSON.stringify(log[0]) + '\n');
    sealFails = failure === 'seal';
    drainFails = failure === 'drain';
    malformedPage = failure === 'malformed numbered page';
    const closed = await Promise.allSettled([b.close(site)]);
    const summary = b.inst.log.find(e => e.op === 'browser' && !e.action && e.sessionId === id);
    assert.deepEqual({ deletes, requests: summary?.requests, writes: summary?.writes, closed: closed[0].status },
      { deletes: [], requests: undefined, writes: undefined, closed: 'rejected' });
    assert.equal(remotes.has(id), true);
    assert.equal(readJson<any>('browsers.json', {})[id]?.phase, sealFails ? 'open' : 'sealed');
    assert.equal(listBrowserAudits(b.inst.id).length, 0);
    sealFails = drainFails = malformedPage = false;
    await (await reap({ skipLive: true })).closed;
    assert.equal(drains.at(-1), 1);
    assert.deepEqual(deletes, [`/sessions/${id}?sealed=1`]);
    assert.deepEqual(b.inst.log.filter(e => e.sessionId === id && !e.action).map(e => [e.requests, e.writes]), [[1, 1]]);
    const audit = readBrowserAudit(b.inst, id);
    assert.equal(audit.http[0].guard.result, 'manual');
    assert.equal(audit.manifest.finalCursors.log, log.length);
    assert.equal(audit.manifest.gaps.ackGap, undefined);
    assert.equal(audit.integrity.ok, true);
  });

  const numbered = [
    { n: 1, method: 'GET', status: 200, url: 'https://erp.example.test/view' },
    { n: 2, method: 'POST', status: 200, url: 'https://erp.example.test/manual-save', guard: { mode: 'enforce', result: 'manual' }, dispatch: 'dispatched' },
    { n: 3, method: 'POST', status: 200, url: 'https://erp.example.test/autosave' },
    { n: 4, rec: '_summary' },
  ];
  const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('');

  for (const row of [1, 2]) test(`a short local write in row ${row} rolls back the whole guarded batch before the next live poll`, OPTIONS, async () => {
    const b = running(), id = (await b.browser(site))!;
    b.bySite.get(site)!.hasShots = true;
    const spool = join(rfDir(), 'browser-spool', id, 'http.jsonl');
    httpRows = numbered.slice(0, 1);
    await b.shoot();
    b.beginManual(site, owner, id, new PassThrough(), () => true, () => {}).onStatus(101);
    httpRows = numbered.slice(0, 3);
    const append = fs.appendFileSync;
    fs.appendFileSync = ((path, data, opts) => {
      if (!String(data).includes('/manual-save')) return append(path, data, opts);
      const start = row === 1 ? 0 : String(data).indexOf('\n') + 1;
      append(path, String(data).slice(0, start + 3), opts);
      throw Object.assign(new Error('short append'), { code: 'ENOSPC' });
    }) as typeof fs.appendFileSync;
    syncBuiltinESMExports();
    try { await assert.rejects(b.shoot(), /short append/); }
    finally { fs.appendFileSync = append; syncBuiltinESMExports(); }
    const rolledBack = readFileSync(spool, 'utf8');
    await b.shoot();
    httpRows = numbered;
    await b.close(site);
    assert.deepEqual(drains, [0, 1, 1, 3]);
    const audit = readBrowserAudit(b.inst, id);
    assert.deepEqual(audit.http, numbered.slice(0, 3));
    assert.equal(rolledBack, lines(numbered.slice(0, 1)));
    assert.equal(audit.manifest.gaps.spoolAnomalies, undefined);
    assert.deepEqual(b.inst.log.filter(e => e.sessionId === id && !e.action).map(e => [e.requests, e.writes]), [[3, 2]]);
    assert.deepEqual(deletes, [`/sessions/${id}?sealed=1`]);
  });

  for (const gone of [false, true]) test(`guarded startup resumes HTTP and CDP from the first hole; remote ${gone ? 'expires during repair' : 'repairs missing rows'}`, OPTIONS, async () => {
    httpRows = numbered;
    cdpRows = [1, 2, 3].map(n => ({ n, method: 'Page.navigate' }));
    const b = running(), id = (await b.browser(site))!;
    const dir = join(rfDir(), 'browser-spool', id);
    mkdirSync(dir, { recursive: true });
    // A pre-fix torn row glued to its retry, followed by valid higher numbers and a torn tail.
    writeFileSync(join(dir, 'http.jsonl'), lines([numbered[0]]) + '{"n' + lines(numbered.slice(1)) + '{"');
    writeFileSync(join(dir, 'cdp.jsonl'), lines([cdpRows[0], cdpRows[2]]));
    const inst = reload(b);
    drainFails = gone;
    const attempt = await reap();
    await attempt.closed;
    assert.deepEqual(drains, [1]);
    if (gone) {
      assert.equal(attempt.failed(), true);
      assert.deepEqual(deletes, []);
      assert.equal(readJson<any>('browsers.json', {})[id]?.phase, 'sealed');
      remotes.delete(id);
      await (await reap()).closed;
    } else {
      assert.deepEqual(cdpDrains, [1]);
      assert.deepEqual(deletes, [`/sessions/${id}?sealed=1`]);
    }
    const audit = readBrowserAudit(inst, id);
    assert.equal(audit.integrity.ok, true);
    assert.deepEqual(audit.http, gone ? [numbered[0], numbered[2]] : numbered.slice(0, 3));
    assert.deepEqual(audit.cdp, gone ? [cdpRows[0], cdpRows[2]] : cdpRows);
    assert.equal(audit.manifest.gaps.ackGap, gone ? 'remote_gone_before_drain' : undefined);
    assert.equal(inst.log.filter(e => e.action === 'audit-gap').length, gone ? 1 : 0);
    assert.deepEqual(inst.log.filter(e => e.sessionId === id && !e.action).map(e => [e.requests, e.writes]), gone ? [[2, 1]] : [[3, 2]]);
  });

  test('a torn guarded tail resumes over many pages without rescanning the growing spool per page', OPTIONS, async t => {
    httpRows = Array.from({ length: 4_000 }, (_, i) => ({ n: i + 1, method: 'GET', status: 200 }));
    const b = running(), id = (await b.browser(site))!;
    const dir = join(rfDir(), 'browser-spool', id), spool = join(dir, 'http.jsonl');
    mkdirSync(dir, { recursive: true });
    writeFileSync(spool, lines(httpRows.slice(0, 1_000)) + '{"n":1001');
    const inst = reload(b);
    const read = t.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    try { await (await reap()).closed; }
    finally { read.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(drains, [1000, 1500, 2000, 2500, 3000, 3500]);
    const reads = read.mock.calls.filter(call => call.arguments[0] === spool).length;
    assert.ok(reads > 0 && reads <= 2, `expected only load and publication, got ${reads} reads`);
    const audit = readBrowserAudit(inst, id);
    assert.equal(audit.httpTotal, httpRows.length);
    assert.equal(audit.manifest.gaps.spoolAnomalies, undefined);
    assert.deepEqual(deleted, [id]);
  });

  test('remote loss before seal retains local evidence with an explicit audit gap and check-before-retry warning', OPTIONS, async () => {
    const b = running(), id = (await b.browser(site))!;
    const dir = join(rfDir(), 'browser-spool', id);
    mkdirSync(dir, { recursive: true });
    // Even a spool recovered from the former plain-DELETE fallback must not double-count an unnumbered copy.
    writeFileSync(join(dir, 'http.jsonl'), JSON.stringify(log[0]) + '\n{"method":"POST"}\n');
    remotes.delete(id);
    await b.close(site);
    const audit = readBrowserAudit(b.inst, id);
    assert.equal(audit.integrity.ok, true);
    assert.equal(audit.http.length, 1);
    assert.equal(audit.manifest.gaps.remoteGone, true);
    assert.equal(audit.manifest.gaps.spoolAnomalies, 1);
    assert.equal(audit.manifest.gaps.ackGap, 'remote_gone_before_seal');
    const { message } = await import('../src/waker.ts');
    assert.match(message(b.inst, 1, b.inst.log), /audit-gap.*incomplete.*Check current website state/);
  });

  test('repeat guarded drains look up shots and close state without rescanning a long run', OPTIONS, async () => {
    const b = running();
    await b.browser(site);
    b.bySite.get(site)!.hasShots = true;
    let reads = 0;
    const entries = [...b.inst.log, ...Array.from({ length: 8_000 }, (_, i) => ({ seq: i + 3, by: 'agent', op: 'call', at: '' }))];
    const log = new Proxy(entries, { get(target, key, rec) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, rec); } });
    Object.defineProperty(b.inst, 'log', { configurable: true, get: () => log });
    try {
      await b.shoot();
      reads = 0;
      for (let i = 0; i < 10; i++) await b.shoot();
      assert.ok(reads < 500, `10 drains read ${reads} log entries`);
    } finally { delete (b.inst as any).log; }
  });

  test('an observe session closes on superseded login even without an open socket or guard verdict', OPTIONS, async () => {
    writeJson('test-guard.json', { mode: 'observe' });
    const b = running();
    const id = (await b.browser(site))!;
    assert.deepEqual(opened[0].body.guard, { v: 1, mode: 'observe' });
    loginAs('new', 'second');
    assert.deepEqual(stopped, [id]);
    assert.equal(polls.get(id)?.current(), false);
    assert.equal(b.view(site), undefined);
    await b.end();
    assert.deepEqual(deleted, [id]);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, 'new');
  });

  test('guarded restart recovery retains evidence without running the old post-session judge', OPTIONS, async () => {
    let decisions = 0;
    const b = running(async () => { decisions++; return { verdict: 'allow' } as never; });
    const id = (await b.browser(site))!;
    b.cut();
    await (await reap()).closed;
    const [m] = listBrowserAudits(b.inst.id);
    assert.equal(m.guard, 'enforce');
    const marker = join(rfDir(), 'browser-manifests', b.inst.id, `${id}.policy.pending`);
    assert.equal(existsSync(marker), false);
    assert.equal(await judgeBrowserSession(b.inst, m, { decide: async () => { decisions++; throw Error('not used'); } }), undefined);
    writeFileSync(marker, ''); // even a leftover marker must not run the old judge
    resumePendingBrowserJudgments();
    await drainBrowserJudgments(200);
    assert.equal(existsSync(marker), false);
    assert.equal(decisions, 0);
    assert.equal(readBrowserAudit(b.inst, id).policy, undefined);
    assert.equal(JSON.parse(secret(owner, login)).cookies[0].value, remoteSecret, 'ordinary guarded sessions retain bounded login writeback');
    assert.deepEqual(deleted, [id]);
  });

  test('v4 run browsers still use ordinary Take control without a guard or a terminal disconnect', OPTIONS, async () => {
    writeJson('test-guard.json', {});
    const b = running();
    const id = (await b.browser(site))!;
    assert.equal(opened[0].path, '/v4/sessions');
    assert.equal(opened[0].body.guard, undefined);
    assert.equal(polls.size, 0);
    const driver = new PassThrough();
    assert.equal(b.drive(site, owner, driver), id);
    const gone = once(driver, 'close');
    driver.destroy();
    await gone;
    assert.equal(await b.browser(site), id);
  });
}

async function wait(ready: () => boolean) {
  for (let i = 0; !ready(); i++) {
    assert.ok(i < 200, 'browser did not finish closing');
    await new Promise(ok => setTimeout(ok, 10));
  }
}
