import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, treeView, writeJson } from '../src/system.ts';
import { createInstance, openStore, seriesDir } from '../src/store.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { newToken } from '../src/auth.ts';
import { namedTo } from '../src/messages.ts';
import { standing } from '../src/waker.ts';

const repo = join(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(r => s.close(() => r()));
  return port;
}

async function startServer(root: string, extraEnv: Record<string, string> = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.ts', root, String(port)], {
    cwd: repo,
    env: {
      ...process.env,
      RF_HOST: '127.0.0.1',
      RF_PUBLIC_URL: `http://127.0.0.1:${port}`,
      RF_OIDC_ISSUER: 'https://login.microsoftonline.com/test/v2.0',
      RF_OIDC_CLIENT_ID: 'test-client',
      RF_MIN_FREE_GB: '0',
      RF_MAX_RUNS: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const ready = await new Promise<boolean>(resolve => {
    const t = setTimeout(() => resolve(false), 10_000);
    const check = () => { if (out.includes(`http://127.0.0.1:${port}`)) { clearTimeout(t); resolve(true); } };
    child.stdout.on('data', check);
    child.once('exit', () => { clearTimeout(t); resolve(false); });
  });
  if (!ready) { child.kill('SIGKILL'); throw new Error(`server did not start:\n${out}\n${err}`); }
  return {
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(r => child.once('exit', () => r()));
      }
    },
  };
}

function seedMissingBoundary(root: string, opts: { consent: boolean }) {
  const alice = 'alice@demo.test', bob = 'bob@demo.test', carol = 'carol@demo.test', dave = 'dave@demo.test';
  initSystem(root);
  openStore(root);
  saveTree({
    workspaces: { w1: { name: 'Work', owners: [alice], members: [bob, carol, dave] } },
    series: { s1: { name: 'Monthly', workspace: 'w1' } },
  });
  writeJson('users.json', {
    [alice]: { role: 'user', name: 'Alice' },
    [bob]: { role: 'user', name: 'Bob' },
    [carol]: { role: 'user', name: 'Carol' },
    [dave]: { role: 'user', name: 'Dave' },
  });
  mkdirSync(join(root, 'series', 's1'), { recursive: true });
  // Epoch 2 is active in series.json (owned by bob), simulating a transfer whose epoch-2 authority boundary
  // was not yet written into the instance log after an earlier epoch-1 boundary.
  saveSeriesSettings(seriesDir('s1'), {
    version: 1,
    owner: bob,
    epoch: 2,
    since: new Date().toISOString(),
    ...(opts.consent && { consent: { by: bob, at: new Date().toISOString(), workspace: 'w1', logins: [], autonomous: true } }),
  });

  const inst = createInstance('s1', '2026-12', alice);
  // Surviving epoch-1 boundary in log (no epoch-2 boundary follows).
  inst.append('server', 'authority', { owner: alice, epoch: 1, workspace: 'w1' });
  // Current epoch-2 run and named question to carol.
  inst.append('server', 'run', {
    run: 1, runner: bob,
    authority: { version: 1, owner: bob, epoch: 2, workspace: 'w1', logins: [], autonomous: true },
  });
  const ask1 = inst.append('agent', 'comment', {
    thread: `c${inst.log.length + 1}`,
    text: 'Carol, confirm code?',
    ask: 'question',
    to: carol,
    run: 1,
    authorityOwner: bob,
    authorityEpoch: 2,
  });
  const ask2 = inst.append('agent', 'comment', {
    thread: `c${inst.log.length + 1}`,
    text: 'Carol, second question via legacy route?',
    ask: 'question',
    to: carol,
    run: 1,
    authorityOwner: bob,
    authorityEpoch: 2,
  });
  inst.append('server', 'done', { run: 1, aborted: false, seen: ask2.seq, cost: 0, estimated: false });
  return { inst, ask1, ask2, alice, bob, carol, dave };
}

test('standing() uses append-equivalent prospective stamping and namedTo() requires a non-empty thread', t => {
  const root = mkdtempSync(join(tmpdir(), 'rf-informs-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { inst, ask1, bob, carol } = seedMissingBoundary(root, { consent: true });
  const tView = treeView();
  const s = seriesSettings(inst.series());

  // namedTo rejects asks without a valid thread.
  assert.equal(namedTo(inst.log, inst.copied, carol, { ...ask1, thread: undefined }, { by: bob, epoch: 2, workspace: 'w1' }, 'question'), false);
  assert.equal(namedTo(inst.log, inst.copied, carol, { ...ask1, thread: '' }, { by: bob, epoch: 2, workspace: 'w1' }, 'question'), false);
  assert.equal(namedTo(inst.log, inst.copied, carol, ask1, { by: bob, epoch: 2, workspace: 'w1' }, 'question'), true);

  // With consent: prospective named answer classifies as 'answer' despite missing epoch-2 boundary.
  const stWithConsent = standing(inst, {
    seq: inst.log.length + 1, at: '', by: carol, op: 'comment',
    thread: ask1.thread, parent: ask1.seq, text: 'Code is 5056',
  }, inst.log.length, tView, s);
  assert.deepEqual(stWithConsent, { word: 'answer', starts: true });

  // Without consent: append() omits authorityEpoch, so prospective classification must match (never falsely claim 'answer').
  saveSeriesSettings(seriesDir('s1'), { version: 1, owner: bob, epoch: 2, since: new Date().toISOString() });
  const sNoConsent = seriesSettings(inst.series());
  const stNoConsent = standing(inst, {
    seq: inst.log.length + 1, at: '', by: carol, op: 'comment',
    thread: ask1.thread, parent: ask1.seq, text: 'Code is 5056',
  }, inst.log.length, tView, sNoConsent);
  assert.deepEqual(stNoConsent, { word: 'note', starts: false });
});

test('HTTP named answers under a missing epoch-2 boundary persist as answers (never informs:true) and fail closed without consent', async t => {
  // Part A: With consent, both POST /api/messages and legacy /comment persist clean answers (no informs:true).
  const root1 = mkdtempSync(join(tmpdir(), 'rf-informs-http1-'));
  t.after(() => rmSync(root1, { recursive: true, force: true }));
  const { inst: inst1, ask1, ask2, carol, dave } = seedMissingBoundary(root1, { consent: true });
  const carolTok = newToken(carol, 'carol', 7);
  const daveTok = newToken(dave, 'dave', 7);
  const srv1 = await startServer(root1);
  t.after(() => srv1.stop());

  const carolH = { authorization: `Bearer ${carolTok}`, 'content-type': 'application/json' };
  const daveH = { authorization: `Bearer ${daveTok}`, 'content-type': 'application/json' };

  // Unnamed collaborator cannot answer -> 403.
  const unnamed = await fetch(`${srv1.base}/api/messages`, {
    method: 'POST', headers: daveH,
    body: JSON.stringify({ instance: inst1.id, thread: ask1.thread, text: 'wrong person' }),
  });
  assert.equal(unnamed.status, 403);

  // Unified POST /api/messages -> 200, no informs, authorityEpoch=2.
  const r1 = await fetch(`${srv1.base}/api/messages`, {
    method: 'POST', headers: carolH,
    body: JSON.stringify({ instance: inst1.id, thread: ask1.thread, text: 'Confirmed 5056' }),
  });
  assert.equal(r1.status, 200);

  // Duplicate reply to the already-answered ask -> 403.
  const dup = await fetch(`${srv1.base}/api/messages`, {
    method: 'POST', headers: carolH,
    body: JSON.stringify({ instance: inst1.id, thread: ask1.thread, text: 'duplicate reply' }),
  });
  assert.equal(dup.status, 403);

  // Legacy POST /api/instances/:id/comment -> 200, no informs, authorityEpoch=2.
  const r2 = await fetch(`${srv1.base}/api/instances/${inst1.id}/comment`, {
    method: 'POST', headers: carolH,
    body: JSON.stringify({ thread: ask2.thread, text: 'Confirmed legacy' }),
  });
  assert.equal(r2.status, 200);

  const detail = await (await fetch(`${srv1.base}/api/instances/${inst1.id}`, { headers: { authorization: carolH.authorization } })).json() as {
    log: { seq: number; by: string; op: string; text?: string; informs?: boolean; authorityEpoch?: number }[];
  };
  const carolReplies = detail.log.filter(e => e.op === 'comment' && e.by === carol);
  assert.equal(carolReplies.length, 2);
  for (const e of carolReplies) {
    assert.equal(e.informs, undefined, 'valid named answer must never persist informs:true');
    assert.equal(e.authorityEpoch, 2);
  }
  await srv1.stop();

  // Part B: Without consent under missing epoch-2 boundary, non-owner answer fails closed with 403 (never writes informs:true).
  const root2 = mkdtempSync(join(tmpdir(), 'rf-informs-http2-'));
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  const { inst: inst2, ask1: askNoConsent, carol: carol2 } = seedMissingBoundary(root2, { consent: false });
  const carol2Tok = newToken(carol2, 'carol2', 7);
  const srv2 = await startServer(root2);
  t.after(() => srv2.stop());

  const denied = await fetch(`${srv2.base}/api/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${carol2Tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ instance: inst2.id, thread: askNoConsent.thread, text: 'no consent reply' }),
  });
  assert.equal(denied.status, 403);
  const detail2 = await (await fetch(`${srv2.base}/api/instances/${inst2.id}`, { headers: { authorization: `Bearer ${carol2Tok}` } })).json() as {
    log: { by: string; op: string; informs?: boolean }[];
  };
  assert.equal(detail2.log.some(e => e.by === carol2 || e.informs === true), false);
  await srv2.stop();
});
