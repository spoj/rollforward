import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const repoRoot = join(import.meta.dirname, '..');

function runIsolated(script: string, timeout = 35_000) {
  const root = mkdtempSync(join(tmpdir(), 'rf-batch4-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      const root = ${JSON.stringify(root)};
      ${script}
    `], { cwd: repoRoot, timeout, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    assert.fail(`${(e as { stdout?: string }).stdout ?? ''}\n${(e as { stderr?: string }).stderr ?? ''}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Batch 4 (A1-1 & A1-2): disabled user stops M365 token renewal/indexing and re-enable does not poison fresh Entra JWTs', () => {
  runIsolated(`
    import assert from 'node:assert/strict';
    import { createServer } from 'node:http';
    import { idp } from './test/idp.ts';
    const entra = await idp();
    let graphCalls = 0, tokenCalls = 0;
    const graphSrv = createServer((req, res) => {
      graphCalls++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: [] }));
    });
    await new Promise(ok => graphSrv.listen(0, '127.0.0.1', ok));
    const graphUrl = 'http://127.0.0.1:' + graphSrv.address().port;

    Object.assign(process.env, entra.env('http://127.0.0.1:41234'), { RF_ADMINS: 'admin@demo.test' });
    const { initSystem } = await import('./src/system.ts');
    initSystem(root);
    const { upsertUser, users, verifyEntraJwt, setEntraConfig } = await import('./src/auth.ts');
    const { saveLogin, logins } = await import('./src/logins.ts');
    const { token, checkLogins } = await import('./src/entra.ts');
    const { endpoints } = await import('./src/connections/graph.ts');
    const { track } = await import('./src/indexes.ts');
    endpoints.graph = graphUrl;

    const alice = 'alice@demo.test';
    upsertUser(alice, { role: 'user', oid: 'oid-alice', name: 'Alice' });
    saveLogin(alice, {
      id: 'm365', kind: 'm365', name: 'Microsoft 365', account: alice,
      since: '2026-12-01T00:00:00Z',
      offers: [
        { id: 'm365:mail:' + alice, name: 'Mailbox ' + alice },
        { id: 'm365:site:host,s1,w1', name: 'Site S1' },
      ],
    }, entra.refresh(alice));

    // A1-2: Disable sets revoked_epoch === epoch, so re-enabling does not leave epoch > revoked_epoch
    upsertUser(alice, { disabled: true });
    const disabledUser = users()[alice];
    assert.equal(disabledUser.revoked_epoch, disabledUser.epoch, 'upsertUser(disabled:true) syncs revoked_epoch to epoch');

    // A1-1: Disabled user token() throws 409 without marking login expired, checkLogins & track skip them
    let err;
    try { await token(alice, 'm365', ['Mail.Read']); } catch (e) { err = e; }
    assert.ok(err && err.status === 409 && !err.login, 'token() rejects disabled user with 409 without { login } expiry marker');
    assert.equal(logins(alice).find(l => l.id === 'm365')?.expired, undefined, 'disabled user M365 login is not falsely marked expired');
    await checkLogins([{ id: 'm365', scope: ['Mail.Read'] }]);
    track(alice);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(graphCalls, 0, 'disabled user triggers zero Graph indexing calls');

    // Re-enable user: revoked_epoch stays synced with epoch
    upsertUser(alice, { disabled: false });
    const reenabled = users()[alice];
    assert.equal(reenabled.revoked_epoch, reenabled.epoch, 're-enabled user keeps revoked_epoch === epoch');

    // Audit Angle A #1: disabling user mid-Graph-fetch throws HttpError(409), NOT ReferenceError
    const midHit = Promise.withResolvers();
    const midRelease = Promise.withResolvers();
    let midErrors = [];
    const origErr = console.error;
    console.error = (...args) => { midErrors.push(args.map(String).join(' ')); };
    const graphMid = createServer(async (req, res) => {
      midHit.resolve();
      await midRelease.promise;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: [] }));
    });
    await new Promise(ok => graphMid.listen(0, '127.0.0.1', ok));
    endpoints.graph = 'http://127.0.0.1:' + graphMid.address().port;
    track(alice);
    await Promise.race([midHit.promise, new Promise((_, rej) => setTimeout(() => rej(new Error('expected Graph fetch')), 3000))]);
    upsertUser(alice, { disabled: true });
    midRelease.resolve();
    await new Promise(r => setTimeout(r, 150));
    console.error = origErr;
    assert.equal(midErrors.some(m => m.includes('ReferenceError')), false, 'mid-indexing disable must not throw ReferenceError: ' + midErrors.join('; '));

    graphMid.closeAllConnections?.(); graphMid.close();
    graphSrv.close();
    entra.close();
    process.exit(0);
  `);
});

test('Batch 4 (A1-3, A2-1, A2-2, A2-3, A2-4, A4-1): CSRF Origin/CLI token, fd-anchored walk(), ?sha256= guards, trace budgets, preview ?sheet= canonicalization, and monotonic corrected seq', () => {
  runIsolated(`
    import assert from 'node:assert/strict';
    import { createServer as createNet } from 'node:net';
    import { chmodSync, mkdirSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { createHash } from 'node:crypto';
    import { mock } from 'node:test';
    import { idp } from './test/idp.ts';

    const entra = await idp();
    const probe = createNet();
    await new Promise(ok => probe.listen(0, '127.0.0.1', ok));
    const port = probe.address().port, base = 'http://127.0.0.1:' + port;
    await new Promise(ok => probe.close(ok));

    const alice = 'alice@demo.test';
    Object.assign(process.env, entra.env(base), {
      RF_ADMINS: alice, RF_HOST: '127.0.0.1', RF_MAX_RUNS: '2', RF_MIN_FREE_GB: '0', RF_SCRATCH: root + '/scratch',
    });
    for (const k of ['RF_TUNNEL_URL', 'OPENROUTER_API_KEY', 'EXA_API_KEY']) delete process.env[k];

    const { initSystem, saveTree, writeJson } = await import('./src/system.ts');
    const { openStore, createInstance, instance, logHeadSeq } = await import('./src/store.ts');
    const { ownSeries } = await import('./test/owner-fixture.ts');
    const { recordOutcome } = await import('./src/waker.ts');
    const { instanceAuthorityContext } = await import('./src/connections.ts');
    initSystem(root);
    openStore(root);
    saveTree({
      workspaces: { w1: { name: 'Work', owners: [alice], members: [] } },
      series: { s1: { name: 'Sec', workspace: 'w1' } },
    });
    writeJson('users.json', { [alice]: { role: 'admin', name: 'Alice' } });
    mkdirSync(root + '/series/s1', { recursive: true });
    ownSeries('s1', alice, [], true);

    process.argv = [process.execPath, 'src/server.ts', root, String(port)];
    const ready = Promise.withResolvers();
    mock.method(console, 'log', l => { if (String(l).startsWith('rollforward on')) ready.resolve(); });
    await import('./src/server.ts');
    await ready.promise;

    const cookie = (await entra.signIn(base, alice)).headers.getSetCookie().find(c => c.startsWith('rf_session=')).split(';')[0];

    // A1-3: Cross-origin POST without Sec-Fetch-Site rejected by Origin check
    const csrfOrigin = await fetch(base + '/api/workspaces', {
      method: 'POST',
      headers: { cookie, origin: 'http://evil.demo.test', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Evil' }),
    });
    assert.equal(csrfOrigin.status, 403, 'cross-origin POST without Sec-Fetch-Site blocked by Origin check');

    // A1-3: GET /logins/m365/connect with cross-origin Referer and no Sec-Fetch-Site returns 403
    const badConnect = await fetch(base + '/logins/m365/connect', {
      headers: { cookie, referer: 'http://evil.demo.test/trap' },
      redirect: 'manual',
    });
    assert.equal(badConnect.status, 403, 'cross-origin Referer without Sec-Fetch-Site blocked on /logins/:id/connect');

    // A1-3: POST /cli allow=yes without CSRF token rejected with 403 and mints no token
    const asked = await (await fetch(base + '/auth/cli', { method: 'POST', body: JSON.stringify({ name: 'csrf-probe' }) })).json();
    const badAllow = await fetch(base + '/cli', {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ code: asked.code, allow: 'yes' }),
    });
    assert.equal(badAllow.status, 403, 'POST /cli allow=yes without csrf rejected with 403');
    const pollAfterBad = await fetch(base + '/auth/cli/poll', { method: 'POST', body: JSON.stringify({ id: asked.id }) });
    assert.equal(pollAfterBad.status, 202, 'no token minted after CSRF-rejected /cli submit');

    // A2-1: fd-anchored walk() skips symlinks and chmod 000 dirs without 500 or host leak
    const i1 = createInstance('s1', '2026-11', alice);
    const outsideDir = join(root, 'secret-outside');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');
    writeFileSync(join(i1.dir, 'working', 'ok.txt'), 'hello');
    symlinkSync(outsideDir, join(i1.dir, 'working', 'escape-link'));
    const noPerm = join(i1.dir, 'working', 'locked');
    mkdirSync(noPerm);
    chmodSync(noPerm, 0o000);
    const filesList = await (await fetch(base + '/api/files', { headers: { cookie } })).json();
    chmodSync(noPerm, 0o700);
    assert.ok(filesList.some(f => f.path.endsWith('/working/ok.txt')), 'walk lists normal file');
    assert.equal(filesList.some(f => f.path.includes('secret.txt') || f.path.includes('escape-link')), false, 'walk never traverses symlink');

    // Audit Angle B #5: Unix domain socket in working/ does not 500 walk() (ENXIO skipped)
    const sockPath = join(i1.dir, 'working', 'a.sock');
    const unixSrv = createNet();
    await new Promise(ok => unixSrv.listen(sockPath, ok));
    const filesWithSock = await fetch(base + '/api/files', { headers: { cookie } });
    unixSrv.close();
    assert.equal(filesWithSock.status, 200, 'walk skips Unix domain socket without 500');
    assert.ok((await filesWithSock.json()).some(f => f.path.endsWith('/working/ok.txt')));

    // A2-2 + Audit Angle B #2: HEAD with ?sha256= verifies hash without creating temp file AND enforces sparse/size limits
    const okHash = createHash('sha256').update('hello').digest('hex');
    const headOk = await fetch(base + '/files/' + i1.id + '/working/ok.txt?sha256=' + okHash, { method: 'HEAD', headers: { cookie } });
    assert.equal(headOk.status, 200);
    assert.equal(readdirSync(join(root, '.tmp')).length, 0, 'HEAD ?sha256= leaves zero temp files');
    const getOk = await fetch(base + '/files/' + i1.id + '/working/ok.txt?sha256=' + okHash, { headers: { cookie } });
    assert.equal(getOk.status, 200);
    assert.equal(await getOk.text(), 'hello');
    const sparsePath = join(i1.dir, 'working', 'sparse.bin');
    writeFileSync(sparsePath, 'x');
    truncateSync(sparsePath, 300 << 20); // 300 MiB sparse hole
    const sparsePin = await fetch(base + '/files/' + i1.id + '/working/sparse.bin?sha256=' + '0'.repeat(64), { headers: { cookie } });
    assert.equal(sparsePin.status, 413, 'sparse working/ file >256MiB holes rejected with 413 on ?sha256=');
    const sparseHead = await fetch(base + '/files/' + i1.id + '/working/sparse.bin?sha256=' + '0'.repeat(64), { method: 'HEAD', headers: { cookie } });
    assert.equal(sparseHead.status, 413, 'HEAD sparse working/ file rejected with 413 on ?sha256=');
    const bigPreview = await fetch(base + '/preview/' + i1.id + '/working/sparse.bin?sha256=' + '0'.repeat(64), { headers: { cookie } });
    assert.equal(bigPreview.status, 413, '>100MB preview rejected with 413 before ?sha256= copy');

    // Audit Angle B #1 (P0): repeated failing previews on a broken file never double-close fd (zero 500/EBADF)
    writeFileSync(join(i1.dir, 'working', 'broken.xlsx'), 'not a real xlsx archive'.repeat(2000));
    const prevStatuses = await Promise.all(Array.from({ length: 12 }, () =>
      fetch(base + '/preview/' + i1.id + '/working/broken.xlsx', { headers: { cookie } }).then(r => r.status)));
    assert.ok(prevStatuses.every(st => st === 422), 'failing previews must return 422 without EBADF 500: ' + JSON.stringify(prevStatuses));

    // A2-3: chmod 000 session/ returns [] (not 500), and huge user line gets clipped to <= 64 KiB + ellipsis
    const sdir = join(i1.dir, 'session');
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, '001_run-1.jsonl'), JSON.stringify({ type: 'message', timestamp: '2026-12-11T00:00:00Z', message: { role: 'user', content: 'A'.repeat(200_000) } }) + '\\n');
    const trClipped = await (await fetch(base + '/api/instances/' + i1.id + '/trace', { headers: { cookie } })).json();
    assert.equal(trClipped.length, 1);
    assert.ok(trClipped[0].text.length <= 65_540, 'trace text clipped to <= 64 KiB');
    chmodSync(sdir, 0o000);
    const trLocked = await fetch(base + '/api/instances/' + i1.id + '/trace', { headers: { cookie } });
    chmodSync(sdir, 0o700);
    assert.equal(trLocked.status, 200);
    assert.deepEqual(await trLocked.json(), []);

    // A4-1: Instance.append ignores reserved overrides; recordOutcome keeps monotonic seq & preserves authority context
    const closedInst = createInstance('s1', '2026-10', alice);
    for (let k = 0; k < 20; k++) closedInst.append(alice, 'comment', { thread: 'c' + (k + 2), text: 'pad ' + k });
    closedInst.append(alice, 'close', {});
    closedInst.doc = { ...closedInst.doc, status: 'closed' };
    closedInst.save();

    const openInst = createInstance('s1', '2026-12', alice);
    const safeE = openInst.append('agent', 'note-test', { seq: 9999, op: 'evil', by: 'evil' });
    assert.equal(safeE.seq, 2, 'Instance.append never allows fields to overwrite seq');
    assert.equal(safeE.op, 'note-test');
    assert.equal(safeE.by, 'agent');
    const outcome = recordOutcome(closedInst, alice, { text: 'Rate updated', see: openInst });
    const corr = openInst.log.at(-1);
    assert.equal(corr.op, 'corrected');
    assert.equal(corr.seq, openInst.log.length, 'corrected entry has monotonic seq in openInst');
    assert.equal(corr.outcomeSeq, outcome.seq, 'corrected entry preserves outcomeSeq');
    assert.equal(logHeadSeq(openInst.log), openInst.log.length);

    // Legacy resilience: manually push a historical non-monotonic corrected entry (seq: 500) and verify authorityContext still sees later owner comments
    const afterIdx = openInst.log.length;
    openInst.log.push({ seq: 500, at: new Date().toISOString(), by: alice, op: 'corrected', inst: closedInst.id, label: '2026-10' });
    assert.equal(logHeadSeq(openInst.log), afterIdx, 'logHeadSeq skips legacy non-monotonic corrected seq');
    openInst.log.push({ seq: afterIdx + 2, at: new Date().toISOString(), by: alice, op: 'comment', thread: 'c' + (afterIdx + 2), text: 'Send final payment now', authorityOwner: alice, authorityEpoch: 1 });
    const authCtx = instanceAuthorityContext(openInst, alice, { epoch: 1, uptoSeq: afterIdx + 2 });
    assert.ok(authCtx.ownerInstructions.some(t => t.text.includes('Send final payment now')), 'instanceAuthorityContext not blinded by legacy non-monotonic corrected entry');

    entra.close();
    process.exit(0);
  `);
});

test('Batch 4 (A2-5): Instance.put() uses O(V+E) Kahn algorithm without freeze and bounds item/edge counts', () => {
  runIsolated(`
    import assert from 'node:assert/strict';
    import { initSystem, saveTree } from './src/system.ts';
    import { openStore, createInstance } from './src/store.ts';
    initSystem(root);
    openStore(root);
    saveTree({ workspaces: { w1: { name: 'W', owners: ['a@b.test'], members: [] } }, series: { s1: { name: 'S', workspace: 'w1' } } });
    const inst = createInstance('s1', 'Perf', 'a@b.test');

    // 1,500 reverse-chained items (would take seconds/minutes in O(N^2)) finishes fast in O(V+E)
    const n = 1500;
    const items = Array.from({ length: n }, (_, k) => ({
      id: 'i' + k, name: 'Item ' + k, kind: 'step', file: null,
      ...(k + 1 < n ? { from: ['i' + (k + 1), 'i' + (k + 1)] } : {}),
    }));
    const t0 = Date.now();
    const rev = inst.put(JSON.stringify({ rev: inst.doc.rev, items }), 1);
    const ms = Date.now() - t0;
    assert.equal(rev, 2);
    assert.ok(ms < 2000, 'O(V+E) put of 1500 reverse-chained items took ' + ms + 'ms');

    // Cycle detection still catches cycle cleanly
    assert.throws(() => inst.put(JSON.stringify({
      rev: inst.doc.rev,
      items: [
        { id: 'a', name: 'A', kind: 'step', file: null, from: ['b'] },
        { id: 'b', name: 'B', kind: 'step', file: null, from: ['a'] },
      ],
    }), 1), /from goes round in a circle among a, b/);

    // >2,000 items rejected with 400
    const tooMany = Array.from({ length: 2001 }, (_, k) => ({ id: 'x' + k, name: 'X', kind: 'step', file: null }));
    assert.throws(() => inst.put(JSON.stringify({ rev: inst.doc.rev, items: tooMany }), 1), /too many items on screen/);

    // Audit Angle B #7: >20,000 invalid edges throws 400 immediately without building giant error string
    const badEdges = [{ id: 'e0', name: 'Bad', kind: 'step', file: null, from: Array.from({ length: 25_000 }, () => 'missing') }];
    let edgeErr;
    try { inst.put(JSON.stringify({ rev: inst.doc.rev, items: badEdges }), 1); } catch (e) { edgeErr = e; }
    assert.ok(edgeErr && edgeErr.status === 400 && /too many item dependencies/i.test(edgeErr.message) && edgeErr.message.length < 200,
      'excess edges rejected promptly with compact 400 message');
  `);
});

test('Batch 4 (A3-1): setHostPack() bumps website generation on host-set shrink', () => {
  runIsolated(`
    import assert from 'node:assert/strict';
    import { initSystem, writeJson } from './src/system.ts';
    import { addCatalogSite, setHostPack } from './src/browsers.ts';
    import { getCatalogSite } from './src/websites.ts';
    initSystem(root);
    const admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] };
    writeJson('users.json', { [admin.email]: { role: 'admin', name: 'Admin' } });
    await setHostPack(admin, 'sso-pack', { hosts: ['auth.example.com', 'cdn.example.com'] });
    await addCatalogSite(admin, 'erp', { url: 'https://erp.example.com/', packs: ['sso-pack'] });
    const genBefore = getCatalogSite('erp')?.generation ?? 0;
    await setHostPack(admin, 'sso-pack', { hosts: ['auth.example.com'] });
    const genAfter = getCatalogSite('erp')?.generation ?? 0;
    assert.equal(genAfter, genBefore + 1, 'shrinking host pack increments affected site generation on disk');
  `);
});

test('Batch 4 (A4-3): streamed service write settles promptly with incomplete:true on mid-body client disconnect after early upstream response', () => {
  runIsolated(`
    import assert from 'node:assert/strict';
    import { createServer } from 'node:http';
    import { connect } from 'node:net';
    import { initSystem, saveTree, writeJson } from './src/system.ts';
    import { openStore, createInstance } from './src/store.ts';
    import { ownSeries } from './test/owner-fixture.ts';
    import { saveLogin, ownerOf } from './src/logins.ts';
    import { call, drainCalls, setConnection } from './src/connections.ts';
    initSystem(root);
    openStore(root);
    const alice = 'alice@demo.test';
    saveTree({ workspaces: { w1: { name: 'W', owners: [alice], members: [] } }, series: { s1: { name: 'S', workspace: 'w1' } } });
    writeJson('users.json', { [alice]: { role: 'admin', name: 'Alice' } });
    const inst = createInstance('s1', 'StreamTest', alice);

    // Upstream immediately replies 413 + Connection: close before reading body
    const upstream = createServer((req, res) => {
      res.writeHead(413, { connection: 'close', 'content-type': 'text/plain' }).end('too large');
    });
    await new Promise(ok => upstream.listen(0, '127.0.0.1', ok));
    const upPort = upstream.address().port;

    await setConnection('svc', { type: 'service', url: 'http://127.0.0.1:' + upPort, paths: 'upload/', key: 'secret-k' }, 'admin');
    saveLogin(alice, { id: 'svc', kind: 'service', name: 'Svc', since: '2026-12-01T00:00:00Z', offers: [{ id: 'svc:upload/', name: 'Upload' }] });
    ownSeries('s1', alice, ['svc:upload/'], true);
    const r = ownerOf(inst);
    const lease = { version: 1, owner: r.by, epoch: r.epoch, workspace: r.workspace, logins: r.logins, autonomous: true };
    inst.append('agent', 'run', { run: 1, runner: alice, authority: lease });

    const run = { inst, n: 1, runner: alice, authority: lease, cost: 0, estimated: false, links: new Map(), live: () => true };
    const proxy = createServer((req, res) => { call(run, 'svc.rf.internal', req, res).catch(() => { if (!res.writableEnded) res.writeHead(500).end(); }); });
    await new Promise(ok => proxy.listen(0, '127.0.0.1', ok));
    const pPort = proxy.address().port;

    // Send >64 KiB chunked POST header + partial body (streamed write), then immediately destroy client socket on receiving 413!
    await new Promise(resolve => {
      const sock = connect(pPort, '127.0.0.1', () => {
        sock.write('POST /upload/file HTTP/1.1\\r\\nHost: svc.rf.internal\\r\\nTransfer-Encoding: chunked\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n10000\\r\\n' + 'a'.repeat(65536) + '\\r\\n');
      });
      sock.on('data', () => { sock.destroy(); resolve(undefined); });
      sock.on('close', () => resolve(undefined));
    });

    const t0 = Date.now();
    await drainCalls(run);
    const ms = Date.now() - t0;
    assert.ok(ms < 1500, 'drainCalls settled promptly instead of hanging (took ' + ms + 'ms)');
    const callEntry = inst.log.find(e => e.op === 'call');
    assert.ok(callEntry, 'call audit entry was recorded rather than dropped');
    assert.equal(callEntry.status, 413, 'expected 413, got: ' + JSON.stringify(callEntry));
    assert.equal(callEntry.incomplete, true, 'call entry marked incomplete:true: ' + JSON.stringify(callEntry));

    proxy.closeAllConnections?.(); proxy.close();
    upstream.closeAllConnections?.(); upstream.close();
    process.exit(0);
  `);
});

test('Batch 4 (A5-02 & A5-03 CLI): CLI rejects URL path traversal IDs locally and prefers live instances over deleted tombstones', async t => {
  const hits: string[] = [];
  const srv = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === '/api') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{
        id: 'w1', name: 'Finance', mine: true, manage: true, owners: ['a@b.test'], members: [], readers: [], grants: [], moved: [],
        series: [{
          id: 's1', name: 'Monthly', owner: 'a@b.test', wakes: [], requests: [], notes: 0, noteNotices: [],
          instances: [
            { id: 'dead1', label: '2026-12', status: 'deleted', deleted: { by: 'a@b.test', at: '2026-12-10T00:00:00Z' }, owner: 'a@b.test', asks: [], wakes: [] },
            { id: 'live2', label: '2026-12', status: 'open', owner: 'a@b.test', asks: [], wakes: [] },
          ],
        }],
      }]));
    }
    if (req.url === '/api/instances/live2') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        doc: { rev: 1, status: 'open', items: [] },
        log: [{ seq: 1, at: '2026-12-11T00:00:00Z', by: 'a@b.test', op: 'create' }],
        owner: { by: 'a@b.test', consent: true, ticked: [] }, waiting: [],
      }));
    }
    res.writeHead(404).end('not found');
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const home = mkdtempSync(join(tmpdir(), 'rf-b4-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: baseUrl, token: 'rft_dummy' }));

  const rfPeople = join(repoRoot, 'src', 'rf-people.ts');
  const rfAgent = join(repoRoot, 'src', 'rf.ts');

  // A5-02: traversal IDs rejected locally with zero HTTP calls
  for (const args of [
    ['request', 'start', '../instances/live2/delete'],
    ['request', 'drop', '../instances/live2'],
    ['wake', '--cancel', '../../logins/m365'],
    ['wake', '--pause', '../x'],
    ['wake', '--resume', '../x'],
    ['grant', 'revoke', '../users/admin@demo.test'],
    ['skill', 'pull', 'myskill', '--version', '../1'],
  ]) {
    const r = spawnSync(process.execPath, [rfPeople, ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, `${args.join(' ')} must fail locally`);
    assert.match(r.stderr, /invalid /i);
  }
  assert.deepEqual(hits, [], 'rejected traversal IDs never send HTTP requests');

  // Sandbox rf.ts rejects traversal wake IDs locally too
  const rAgent = spawnSync(process.execPath, [rfAgent, 'wake', '--cancel', '../bad'], { env: { ...process.env, RF_URL: baseUrl, RF_TOKEN: 't' }, encoding: 'utf8' });
  assert.notEqual(rAgent.status, 0);
  assert.match(rAgent.stderr, /invalid wake id/i);

  // A5-03: rf show resolves recreated live instance 'live2', not earlier deleted tombstone 'dead1'
  await execFileAsync(process.execPath, [rfPeople, 'show', 'Finance/Monthly/2026-12'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.ok(hits.includes('GET /api/instances/live2'), 'CLI targeted live2 instead of deleted tombstone dead1');
  assert.equal(hits.includes('GET /api/instances/dead1'), false);
});

test('Batch 4 (A5-01 & A5-03 Frontend): SSE tree removal auto-closes stale Close/Workspace modals without mutating another target, and markdown links prefer live instance over deleted tombstone', async t => {
  const html = readFileSync(join(repoRoot, 'web/index.html'), 'utf8');
  const css = readFileSync(join(repoRoot, 'web/css/layout.css'), 'utf8');
  const theme = readFileSync(join(repoRoot, 'web/css/theme-default.css'), 'utf8');
  let sseRes: import('node:http').ServerResponse | null = null;
  const srv = createServer((req, res) => {
    const p = new URL(req.url!, 'http://127.0.0.1').pathname;
    if (p === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    if (p === '/css/layout.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(css);
    if (p === '/css/theme.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(theme);
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(':\n\n');
      sseRes = res;
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => { sseRes?.end(); srv.closeAllConnections?.(); srv.close(); });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));

  const owner = 'matthew@demo.test';
  let ws1Present = true;
  let s2Present = true;
  let w2Present = true;
  const makeTree = () => [
    ...(ws1Present ? [{
      id: 'w1', name: 'WS One', mine: true, manage: true, archived: false, owners: [owner], members: [], readers: [], reads: [], grants: [], moved: [], agents: 'ws1 agents',
      series: [{
        id: 's1', name: 'Series One', single: false, owner, archived: false, consent: { by: owner, workspace: 'w1', logins: [], autonomous: true }, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [
          { id: 'dead-dec', label: '2026-12', status: 'deleted', deleted: { by: owner, at: '2026-12-10T00:00:00Z' }, rev: 1, running: false, queued: false, asks: [], wakes: [], owner, cost: 0, created: '2026-12-10T00:00:00Z', active: '2026-12-10T00:00:00Z', unread: false, outcomes: 0, notes: 0 },
          { id: 'live-dec', label: '2026-12', status: 'open', rev: 1, running: false, queued: false, asks: [], wakes: [], owner, cost: 0, created: '2026-12-11T00:00:00Z', active: '2026-12-11T00:00:00Z', unread: false, outcomes: 0, notes: 0 },
          { id: 'i1', label: '2026-11', status: 'open', rev: 1, running: false, queued: false, asks: [], wakes: [], owner, cost: 0, created: '2026-12-11T00:00:00Z', active: '2026-12-11T00:00:00Z', unread: false, outcomes: 0, notes: 0 },
        ],
      }],
    }] : []),
    ...(w2Present ? [{
      id: 'w2', name: 'WS Two', mine: true, manage: true, archived: false, owners: [owner], members: [], readers: [], reads: [], grants: [], moved: [], proposal: { id: 'w2', kind: 'merge', from: 'w2', fromName: 'WS Two', to: 'w3', toName: 'WS Three', by: owner, at: '2026-12-11T08:00:00Z' }, agents: 'ws2 agents',
      series: s2Present ? [{
        id: 's2', name: 'Series Two', single: false, owner, archived: false, epoch: 1, consent: { by: owner, workspace: 'w2', logins: [], autonomous: true }, wakes: [], requests: [], notes: 0, noteNotices: [],
        instances: [
          { id: 'i2', label: '2026-11', status: 'open', rev: 1, running: false, queued: false, asks: [], wakes: [], owner, cost: 0, created: '2026-12-11T00:00:00Z', active: '2026-12-11T00:00:00Z', unread: false, outcomes: 0, notes: 0 },
        ],
      }] : [],
    }] : []),
    {
      id: 'w3', name: 'WS Three', mine: true, manage: true, archived: false, owners: [owner], members: [], readers: [], reads: [], grants: [], moved: [], agents: 'ws3 agents',
      series: [],
    },
  ];
  const detail = (id: string, extraLog: unknown[] = []) => ({
    delta: true, doc: { rev: 1, status: 'open', items: id === 'i1' ? [{ id: 'o-local', kind: 'output', name: 'vat.xlsx', file: 'working/vat.xlsx', destination: 'Winnie Liu, in-instance' }] : [] },
    log: [{ seq: 1, at: '2026-12-11T08:00:00Z', by: owner, op: 'create' }, ...extraLog],
    standing: {}, starts: true, queued: false, run: null,
    owner: { by: owner, epoch: 1, since: '2026-12-01T00:00:00Z', consent: { by: owner, workspace: id === 'i2' ? 'w2' : 'w1', logins: [], autonomous: true }, logins: [], ticked: [] },
    previous: null, sums: {}, waiting: [], decidableProposals: [], answerableAsks: [], dismissibleAsks: [], noteStates: {}, noteNotices: [], held: [],
    summary: makeTree().flatMap(w => w.series.flatMap(s => s.instances)).find(i => i.id === id),
  });
  const mutations: string[] = [];

  await page.route(u => u.pathname !== '/api/events', async r => {
    const u = new URL(r.request().url());
    if (r.request().method() !== 'GET') mutations.push(`${r.request().method()} ${u.pathname}`);
    if (u.pathname === '/me') return r.fulfill({ json: { email: owner, name: 'Matthew Wong', role: 'admin', can: ['create'], names: { [owner]: 'Matthew Wong' }, brand: {}, browsers: true } });
    if (u.pathname === '/api') return r.fulfill({ json: makeTree() });
    if (u.pathname === '/logins') return r.fulfill({ json: [] });
    if (u.pathname === '/api/instances/i1') return r.fulfill({ json: detail('i1', [{ seq: 2, at: '2026-12-11T08:05:00Z', by: 'agent', op: 'comment', thread: 'c2', text: 'See [report.csv](../2026-12/working/report.csv) and [note](../2026-12#c5)' }]) });
    if (u.pathname === '/api/instances/i2') return r.fulfill({ json: detail('i2') });
    if (u.pathname === '/api/instances/i1/close' && r.request().method() === 'GET') return r.fulfill({ json: {
      identity: { instance: 'i1', label: '2026-11', owner, epoch: 1, workspace: 'w1', workspaceName: 'WS One', series: 's1', seriesName: 'Series One', task: false },
      schedules: [], requests: [], asks: [], scheduleRevision: '1'.repeat(64), endSchedules: false,
    } });
    if (u.pathname.endsWith('/delta')) return r.fulfill({ json: { reset: true } });
    if (u.pathname.endsWith('/trace')) return r.fulfill({ json: [] });
    if (r.request().method() === 'PUT' && u.pathname === '/api/series/s2/credentials') { s2Present = false; return r.fulfill({ json: { ok: true } }); }
    if (r.request().method() === 'DELETE' && u.pathname === '/api/proposals/w2') { w2Present = false; return r.fulfill({ json: { ok: true } }); }
    if (r.request().method() !== 'GET') return r.fulfill({ json: { ok: true } });
    return r.continue();
  });

  await page.goto(`${baseUrl}/#/i1`);
  await page.waitForSelector('#conv .post[data-seq="2"]');

  // A5-03: Markdown file link and #c5 link resolve to 'live-dec', NOT 'dead-dec'!
  const filePin = JSON.parse((await page.locator('#conv .post[data-seq="2"] a[data-act="preview"]').getAttribute('data-pin')) ?? '{}');
  assert.equal(filePin.inst, 'live-dec', 'markdown file link targets live-dec over deleted tombstone dead-dec');
  const crefInst = await page.locator('#conv .post[data-seq="2"] a.cref').getAttribute('data-inst');
  assert.equal(crefInst, 'live-dec', 'markdown #cN link targets live-dec over deleted tombstone dead-dec');
  assert.equal(await page.locator('#outs .tile[data-item="o-local"] .tile-st.pending').count(), 0, 'in-instance destination suppresses misleading Pending');

  // A5-01: Open Close dialog on i1; SSE tree refresh removes w1 -> #ask closes automatically!
  await page.click('#bar [data-act="close"]');
  await page.waitForSelector('#ask[open]');
  ws1Present = false;
  sseRes?.write(`data: ${JSON.stringify({ id: 'tree' })}\n\n`);
  await page.waitForFunction(() => !document.querySelector('#ask[open]'));
  await page.waitForSelector('#tree a.row.inst.on[href="#/i2"]');
  assert.deepEqual(mutations, [], 'disappearing target closes #ask without closing i2');

  // Audit Angle C #3: Series settings save when series vanishes mid-refresh auto-closes cleanly without TypeError
  await page.click('#tree .row.ser.on button[data-act="settings"]');
  await page.waitForSelector('#pv[open] [data-act="series-credentials"]');
  await page.click('#pv [data-act="series-credentials"]');
  await page.waitForFunction(() => !document.querySelector('#pv[open]'));

  // Re-open Workspace Settings on w2 and verify #pv is bound to w2, then Audit Angle C #2: proposal-drop when w2 vanishes mid-refresh does not crash
  await page.click('#tree .row.ws.on button[data-act="workspace-settings"]');
  await page.waitForSelector('#pv[open]');
  assert.equal(await page.locator('#pv #agents').inputValue(), 'ws2 agents');
  await page.click('#pv [data-act="proposal-drop"]');
  await page.waitForFunction(() => !document.querySelector('#pv[open]'));
  assert.deepEqual(pageErrors, [], 'zero frontend TypeErrors after land() auto-close');
});
