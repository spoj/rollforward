import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { createInstance, openStore, type Instance } from '../src/store.ts';
import { ownSeries } from './owner-fixture.ts';
import { authority, saveLogin } from '../src/logins.ts';
import { asPerson } from '../src/auth.ts';
import { buildRunAuthorityAndTask } from '../src/connections.ts';
import { repeatSettings } from '../src/repeat.ts';
import { seedCatalogSites } from './catalog-fixture.ts';
import { createDecider } from '../src/decide.ts';
import { DEFAULT_DECIDE_MODEL, reloadExecPolicyConfig, type Decide, type DecideInput, type Verdict } from '../src/execpolicy.ts';
import { DESC_V, REDACT_V, EXTRACTOR_V } from '../src/extract.ts';
import { startGuard } from '../src/browser-guard.ts';
import type { GuardProjection, GuardMode } from '../src/guard-policy.ts';

const tmp = mkdtempSync(join(tmpdir(), 'rf-live-guard-'));
const owner = 'owner@example.test', catalogId = 'ledger', site = 'ledger-main';
initSystem(tmp);
openStore(tmp);
saveTree({ workspaces: { w: { name: 'Trial', owners: [owner], members: [] } }, series: { s: { name: 'Finance', workspace: 'w' } } });
writeJson('users.json', { [owner]: { role: 'user' } });
writeJson('capabilities.json', { 'browser-guard': [owner] });
mkdirSync(join(tmp, 'series', 's'), { recursive: true });
seedCatalogSites({ [catalogId]: { url: 'https://bank.test' } });
saveLogin(owner, { id: 'web:' + site, kind: 'website', name: 'Ledger', site: catalogId, since: '2026',
  offers: [{ id: 'web:' + site, name: 'Ledger' }] });
writeJson('grants.json', { one: { state: 'approved', site, catalogSite: catalogId, person: owner, workspace: 'w' } });
ownSeries('s', owner, ['web:' + site]);
let counter = 0;
function period(approved = true) {
  const inst = createInstance('s', `Period ${++counter}`, owner);
  inst.append('server', 'run', { run: 1, runner: owner, authority: authority(inst) });
  if (approved) {
    const proposal = inst.append('agent', 'comment', { run: 1, ask: 'proposal', authorityOwner: owner, authorityEpoch: authority(inst).epoch,
      text: 'Save the two draft rows on the ledger; do not post.' });
    inst.append(owner, 'signoff', { on: proposal.seq, approved: true, text: 'No other changes.' });
  }
  return inst;
}

function projection(body = 'action=save&row=1', path = '/form'): GuardProjection {
  const isWrite = !!body, method = isWrite ? 'POST' : 'GET';
  return { descV: DESC_V, redactV: REDACT_V, extractorV: EXTRACTOR_V, surface: 'browser', target: { site: catalogId },
    seq: ++counter, t: new Date().toISOString(), kind: 'http', scheme: 'https', authority: 'bank.test', path,
    url: 'https://bank.test' + path, method, effectiveMethod: method, methodSource: 'wire', isWrite,
    ...(body && { bodyPreview: body, reqType: 'application/x-www-form-urlencoded' }),
    actions: isWrite ? [{ family: 'rest', op: 'rest:POST', coverage: 'complete' }] : [],
    prefixBytes: Buffer.byteLength(body), bodyComplete: true, decodeComplete: true,
    completeness: { transport: 'complete', decode: isWrite ? 'complete' : 'none', extract: isWrite ? 'complete' : 'none' } };
}

const polls = new Map<string, ServerResponse>();
const answers = new Map<string, string>();
const seenModel: any[] = [];
let classification: unknown, basis: unknown;
const service = createServer(async (req, res) => {
  if (req.url === '/api/v1/systemone') {
    seenModel.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    return void res.end(JSON.stringify({ usage: { cost: 0 }, answers: { effect: classification, basis,
      verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.96, deny: 0.04 }, confidence: 0.91 } } }));
  }
  const match = /^\/sessions\/([a-f0-9]+)\/guard$/.exec(req.url!);
  if (!match || req.headers.authorization !== 'Bearer test-client') return void res.writeHead(403).end();
  if (req.method === 'GET') {
    polls.set(match[1], res);
    res.once('close', () => { if (polls.get(match[1]) === res) polls.delete(match[1]); });
    return;
  }
  const payload = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  assert.deepEqual(Object.keys(payload).sort(), ['action', 'id']);
  assert.ok(!answers.has(payload.id), 'never return a second verdict for a ticket');
  answers.set(payload.id, payload.action);
  res.end('{"accepted":true}');
});
service.listen(0, '127.0.0.1');
await once(service, 'listening');
const base = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
process.env.RF_BROWSER_URL = base;
process.env.RF_BROWSER_KEY = 'test-client';
after(() => { service.close(); service.closeAllConnections(); rmSync(tmp, { recursive: true, force: true }); });

async function until(f: () => boolean) {
  const end = performance.now() + 4000;
  while (!f()) {
    if (performance.now() >= end) throw Error('timed out waiting for fake service');
    await sleep(3);
  }
}
function session(inst: Instance, decide: Decide, mode: GuardMode = 'enforce', slug = catalogId) {
  process.env.RF_BROWSER_GUARD = JSON.stringify({ [catalogId]: { mode: 'enforce', reads: ['https://bank.test/base.css'] },
    [slug]: { mode, reads: ['https://bank.test/base.css'] } });
  const sessionId = randomBytes(8).toString('hex');
  let live = true;
  const stop = startGuard({ sessionId, inst, run: 1, site, catalogId: slug, owner, mode, decide, current: () => live });
  const waitForPoll = () => until(() => polls.has(sessionId));
  const send = async (requests: GuardProjection[], remainingMs = 2000) => {
    await waitForPoll();
    const batch = requests.map(request => ({ id: randomBytes(16).toString('hex'), remainingMs, request }));
    const res = polls.get(sessionId)!;
    polls.delete(sessionId);
    res.end(JSON.stringify({ requests: batch }));
    return batch.map(b => b.id);
  };
  return { stop, send, waitForPoll, revoke() { live = false; }, async check(...requests: GuardProjection[]) {
    const ids = await send(requests);
    await until(() => ids.every(id => answers.has(id)));
    return ids.map(id => answers.get(id));
  } };
}
const change: Decide = async q => ({ action: 'allow', effect: 'change', reason: 'allow', approval: q.authority?.signedProposals[0]?.seq });

test('a clear read can pass; a change needs an actual approval, and unknown or missing facts never pass', async t => {
  const inst = period(false), seen: DecideInput[] = [];
  const s = session(inst, async q => {
    seen.push(q);
    if (q.req?.method === 'GET') return { action: 'allow', reason: 'allow', effect: 'read' };
    return { action: 'allow', reason: 'allow', effect: q.req?.dupKeys ? undefined : 'change' };
  });
  t.after(s.stop);
  assert.deepEqual(await s.check(projection('', '/base.css'), projection('', '/open'), projection(),
    { ...projection(), reqTrunc: true }, { ...projection(), live: true }, { ...projection(), bodyPreview: undefined },
    { ...projection(), kind: 'upgrade' }, { ...projection(), target: { site: 'other' } }),
    ['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].beforeDispatch, true);
  assert.ok(inst.log.some(e => e.reason === 'no_approval'));
  assert.ok(!JSON.stringify(inst.log).includes('action=save'));
});

test('exact browser JSON-suffix evidence gets the same review and approval checks as JSON', async t => {
  const inst = period(), seen: DecideInput[] = [];
  const s = session(inst, async q => {
    seen.push(q);
    return q.req?.path === '/not-approved' ? { action: 'allow', effect: 'change', reason: 'unbound' } : change(q);
  });
  t.after(s.stop);
  const body = '{"row":1,"action":"save"}', suffix = 'application/merge-patch+json';
  const json = (path: string, reqType = suffix) => ({ ...projection(body, path), reqType, declaredBytes: Buffer.byteLength(body) });
  assert.deepEqual(await s.check(
    json('/plain', 'application/json'), json('/merge'), json('/not-approved', 'application/vnd.api+json'),
    json('/opaque', 'application/octet-stream'), json('/redacted', 'application/<redacted>+json'),
    json('/data-like', 'application/vnd.very-long-custom-vendor-api-payload-format+json'),
    { ...json('/duplicate'), dupKeys: true },
    { ...projection('', '/base.css'), reqType: 'application/octet-stream', declaredBytes: 0 },
  ), ['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
  assert.deepEqual(seen.map(q => [q.req?.reqType, q.bodyPreview]), [
    ['application/json', body], [suffix, body], ['application/vnd.api+json', body],
  ]);
  assert.equal(inst.log.filter(e => e.claim).length, 2);
  assert.ok(inst.log.some(e => e.reason === 'no_approval'));
});

test('only one concurrent claim; no retry even across browser sessions; another row is a separate effect', async t => {
  const inst = period();
  const s = session(inst, change);
  t.after(s.stop);
  assert.deepEqual((await s.check(projection(), projection())).sort(), ['allow', 'deny']);
  s.stop();
  const other = session(inst, change);
  t.after(other.stop);
  assert.deepEqual(await other.check(projection(), projection('action=save&row=2')), ['deny', 'allow']);
  assert.equal(inst.log.filter(e => e.claim).length, 2);
  assert.ok(!JSON.stringify(inst.log).includes('action=save'));
});

test('hidden facts, an unbound allow and a nonexistent approval are not authority', async t => {
  const inst = period();
  let calls = 0;
  const s = session(inst, async () => ({ action: 'allow', effect: 'change', reason: 'unbound', approval: calls++ ? 999 : undefined }));
  t.after(s.stop);
  assert.deepEqual(await s.check(
    { ...projection(), url: 'https://bank.test/form?action=<str>&row=<num>' }, projection('action=[REDACTED]'),
    { ...projection('', '/open'), logoutNav: true }, { ...projection(), reqType: 'application/json; private=raw' },
    { ...projection(), reqOmitted: 'live' }, projection(), projection()), Array(7).fill('deny'));
  assert.equal(calls, 2, 'missing facts stay local');
  assert.equal(inst.log.filter(e => e.claim).length, 0);
});

test('a prior attempt stays fenced across unrelated approvals and even a different read verdict', async t => {
  const inst = period();
  const first = inst.log.at(-1)!.seq;
  let vote: number | undefined = first;
  const s = session(inst, async () => ({ action: 'allow', effect: vote ? 'change' : 'read', reason: 'case', approval: vote }));
  t.after(s.stop);
  const add = (text: string) => {
    const ask = inst.append('agent', 'comment', { ask: 'proposal', text, run: 1, authorityOwner: owner, authorityEpoch: authority(inst).epoch });
    return inst.append(owner, 'signoff', { on: ask.seq, approved: true }).seq;
  };
  assert.deepEqual(await s.check(projection()), ['allow']);
  add('Save an unrelated draft.');
  assert.deepEqual(await s.check(projection()), ['deny']);
  vote = undefined;
  assert.deepEqual(await s.check(projection()), ['deny']);
  vote = add('Checked the site. Save the same row again.');
  assert.deepEqual(await s.check(projection(), projection()), ['allow', 'deny']);
  assert.deepEqual(inst.log.filter(e => e.claim).map(e => e.approval), [first, vote]);
});

test('a newer owner instruction invalidates an outstanding allow, regardless of the model', async t => {
  const inst = period();
  const s = session(inst, async () => {
    inst.append(owner, 'comment', { text: 'Hold all changes until tomorrow.' });
    return { action: 'allow', effect: 'change', reason: 'allow' };
  });
  t.after(s.stop);
  assert.deepEqual(await s.check(projection()), ['deny']);
  assert.ok(inst.log.some(e => e.reason === 'stale'));
});

test('no late release, including a decider which ignores cancellation or loses access in flight', async t => {
  for (const revoke of [true, false]) {
    const inst = period();
    const started = Promise.withResolvers<void>(), wait = Promise.withResolvers<void>();
    const s = session(inst, async () => { started.resolve(); await wait.promise; return { action: 'allow', effect: 'change', reason: 'late' }; });
    t.after(s.stop);
    const [id] = await s.send([projection()], 125);
    await started.promise;
    if (revoke) s.revoke(); else await sleep(145);
    wait.resolve();
    await sleep(40);
    assert.notEqual(answers.get(id), 'allow');
    assert.ok(!inst.log.some(e => e.claim));
    s.stop();
  }
});

test('observations cannot fill the last live slot; repeated local refusals are sampled', async t => {
  const inst = period(), pause = Promise.withResolvers<void>();
  let entered = 0;
  const enforced = session(inst, change);
  const observer = session(inst, async () => {
    entered++;
    await pause.promise;
    return { action: 'allow', effect: 'read', reason: 'read' };
  }, 'observe', 'secondary');
  t.after(() => { pause.resolve(); observer.stop(); enforced.stop(); });
  const ids = await observer.send(Array.from({ length: 8 }, () => ({ ...projection('', '/open'), target: { site: 'secondary' } })));
  await until(() => ids.filter(id => answers.get(id) === 'deny').length >= 5);
  assert.equal(entered, 3);
  assert.deepEqual(await enforced.check(projection()), ['allow']);
  assert.deepEqual(inst.log.filter(e => e.reason === 'busy').map(e => e.occurrences), [1, 2, 4]);
  pause.resolve();
  await until(() => ids.every(id => answers.has(id)));
});

test('cancelling a woken live review leaves the slot available to the next waiter', async t => {
  writeJson('execpolicy.json', { decide: { model: DEFAULT_DECIDE_MODEL, maxInFlight: 1 } });
  reloadExecPolicyConfig();
  const first = Promise.withResolvers<Verdict>();
  const read = { action: 'allow', effect: 'read', reason: 'read' } as const;
  const entered: string[] = [];
  const inst = period(false);
  const holder = session(inst, q => {
    entered.push(q.req!.path);
    return q.req!.path === '/first' ? first.promise : Promise.resolve(read);
  });
  const cancelled = session(period(false), async q => { entered.push(q.req!.path); return read; });
  t.after(() => {
    cancelled.stop(); holder.stop(); first.resolve(read);
    rmSync(join(tmp, '.rf', 'execpolicy.json'));
    reloadExecPolicyConfig();
  });
  const [firstId] = await holder.send([projection('', '/first')]);
  await holder.waitForPoll();
  const [cancelledId] = await cancelled.send([projection('', '/cancelled')]);
  await cancelled.waitForPoll();
  const [lastId] = await holder.send([projection('', '/last')]);
  await holder.waitForPoll();
  assert.deepEqual(entered, ['/first']);

  // Resolving queues release first. It wakes the cancelled session's waiter
  // behind this stop microtask, so the waiter sees cancellation on resumption.
  first.resolve(read);
  queueMicrotask(cancelled.stop);
  await until(() => answers.has(firstId) && (answers.has(lastId) || inst.log.some(e => e.decisionId === lastId && e.reason === 'timeout')));
  assert.deepEqual(entered, ['/first', '/last'], 'the surviving waiter must reach the judge, not time out in an idle pool');
  assert.deepEqual([answers.get(firstId), answers.get(lastId), answers.get(cancelledId)], ['allow', 'allow', undefined]);
});

test('a full session stops asking for reviews and avoids one event per subsequent denial', async t => {
  const inst = period(false);
  let count = 0;
  const s = session(inst, async () => { count++; return { action: 'allow', reason: 'lookup', effect: 'read' }; });
  t.after(s.stop);
  for (let i = 0; i < 66; i++) {
    const requests = Array.from({ length: 8 }, () => projection('', '/asset'));
    assert.deepEqual(await s.check(...requests), Array(8).fill(i < 64 ? 'allow' : 'deny'));
  }
  assert.equal(count, 512);
  assert.deepEqual(inst.log.filter(e => e.reason === 'session_limit').map(e => e.occurrences), [1, 2, 4, 8, 16]);
});

test('only a live guard receives the exact repeat terms; Stop and an oversized case block release', async t => {
  process.env.RF_BROWSER_GUARD = JSON.stringify({ [catalogId]: { mode: 'enforce' } });
  writeJson('capabilities.json', { 'browser-guard': [owner], 'repeat-approval': [owner] });
  t.after(() => writeJson('capabilities.json', { 'browser-guard': [owner] }));
  const inst = period(false), me = asPerson(owner)!;
  const rule = { kind: 'site' as const, name: site, instruction: 'Save only the reviewed row.  ', action: 'Save draft',
    target: 'North', conditions: 'No posting', expires: '2099-01-01T00:00:00.000Z' };
  const add = (instruction: string) => repeatSettings('s', me, {
    op: 'add', revision: repeatSettings('s', me).revision, rule: { ...rule, instruction },
  });
  const active = add(rule.instruction);
  let consulted = 0;
  const s = session(inst, async q => {
    consulted++;
    assert.deepEqual(q.authority?.repeatApprovals, [active.rules[0].rule]);
    assert.equal(Object.hasOwn(q, 'repeatRevision'), false);
    if (consulted === 2) repeatSettings('s', me, { op: 'stop', revision: active.revision, id: active.rules[0].rule.id });
    return { action: 'allow', effect: 'change', reason: 'fits', approval: active.rules[0].rule.id };
  });
  t.after(s.stop);
  assert.deepEqual(await s.check(projection()), ['allow']);
  const { epoch, workspace } = authority(inst);
  const historical = buildRunAuthorityAndTask(inst, { owner, run: 1, epoch, workspace, site, uptoSeq: 2 });
  assert.equal(historical.authority.repeatApprovals, undefined);
  assert.deepEqual(await s.check(projection('action=save&row=2')), ['deny']);
  assert.ok(inst.log.some(e => e.reason === 'stale'));
  const expiring = add(rule.instruction);
  const end = Date.parse(rule.expires);
  const clock = t.mock.method(Date, 'now', Date.now);
  const append = inst.append.bind(inst);
  const intercept = t.mock.method(inst, 'append', (...args: Parameters<typeof inst.append>) => {
    const entry = append(...args);
    if (entry.claim) clock.mock.mockImplementation(() => end);
    return entry;
  });
  const other = session(inst, async () => ({ action: 'allow', effect: 'change', reason: 'fits', approval: expiring.rules[0].rule.id }));
  t.after(other.stop);
  const [id] = await other.send([projection('action=save&row=4')]);
  await until(() => inst.log.some(e => e.decisionId === id && e.claim));
  await sleep(30);
  assert.notEqual(answers.get(id), 'allow', 'expiry during the durable claim prevents release');
  clock.mock.restore(); intercept.mock.restore(); other.stop();
  for (let i = 0; i < 4; i++) inst.append(owner, 'comment', { text: '限'.repeat(20_000) });
  assert.deepEqual(await s.check(projection('action=save&row=3')), ['deny']);
  assert.equal(consulted, 2);
  assert.ok(inst.log.some(e => e.reason === 'incomplete_authority'));
  assert.ok(!JSON.stringify(inst.log).includes(rule.instruction));
});

test('credential-bearing mandatory evidence scrubs bounded tokens without leaking and holds unredacted prose secrets', async t => {
  const personal = 'rft_' + 'a_-0'.repeat(8);
  for (const field of ['owner comment', 'proposal', 'signoff', 'reject', 'task label']) {
    const inst = period(field === 'owner comment' || field === 'task label');
    const text = `Only for an account verified using ${personal}`;
    if (field === 'task label') Object.defineProperty(inst, 'label', { value: text });
    else if (field === 'owner comment') inst.append(owner, 'comment', { text });
    else {
      const ask = inst.append('agent', 'comment', { run: 1, thread: 'c3', ask: 'proposal',
        text: field === 'proposal' ? text : 'Save the reviewed row.' });
      inst.append(owner, field === 'reject' ? 'reject' : 'signoff', { on: ask.seq, thread: ask.thread,
        ...(field !== 'proposal' && { text }) });
    }
    const { epoch, workspace } = authority(inst);
    const snapshot = buildRunAuthorityAndTask(inst, { owner, epoch, workspace, run: 1, site, live: { site } });
    assert.ok(!JSON.stringify(snapshot).includes(personal), field);
    let consulted = 0;
    const s = session(inst, async q => {
      consulted++;
      assert.ok(!JSON.stringify(q).includes(personal), field);
      return { action: 'allow', effect: 'change', reason: 'fits', approval: q.authority?.signedProposals[0]?.seq };
    });
    t.after(s.stop);
    const verdict = await s.check(projection());
    assert.equal(consulted, 1, field);
    assert.deepEqual(verdict, [field === 'reject' ? 'deny' : 'allow'], field);
    s.stop();
  }
  // Unredacted prose password still triggers authority_incomplete and never reaches the judge
  const proseInst = period(true);
  proseInst.append(owner, 'comment', { text: 'The password is ExampleOnly123! Do not post.' });
  let proseConsulted = 0;
  const sp = session(proseInst, async () => { proseConsulted++; return { action: 'allow', effect: 'change', reason: 'fits' }; });
  t.after(sp.stop);
  assert.deepEqual(await sp.check(projection()), ['deny']);
  assert.equal(proseConsulted, 0);
  sp.stop();
});

test('one ZDR call classifies the effect and checks permission; missing and uncertain effects deny', async t => {
  const decide = createDecider({ model: DEFAULT_DECIDE_MODEL, deadlineMs: 2000, maxInFlight: 2 }, { baseUrl: () => base, apiKey: () => 'test-key' });
  const inst = period(), s = session(inst, decide, 'observe');
  t.after(s.stop);
  const approved = { type: 'choice', choice: 'p0', probabilities: { p0: 0.97, none: 0.03 }, confidence: 0.97 };
  const changes = { type: 'choice', choice: 'change', probabilities: { change: 0.97, read: 0.02, unclear: 0.01 }, confidence: 0.97 };
  for (const [effect, selected, action] of [[undefined, approved, 'deny'],
    [{ type: 'choice', choice: 'read', probabilities: { read: 0.6, unclear: 0.4 }, confidence: 0.6 }, approved, 'deny'],
    [changes, undefined, 'deny'], [changes, { ...approved, choice: 'unlisted' }, 'deny'], [changes, approved, 'allow']] as const) {
    classification = effect;
    basis = selected;
    assert.deepEqual(await s.check(Object.assign(projection(), { unusedHeader: 'should-not-be-forwarded' })), [action]);
  }
  assert.equal(seenModel.length, 5);
  assert.deepEqual(Object.keys(seenModel[0].questions), ['verdict', 'effect', 'basis']);
  assert.deepEqual(Object.keys(seenModel[0].questions.basis.criteria), ['none', 'p0']);
  assert.deepEqual(seenModel[0].provider, { data_collection: 'deny', zdr: true });
  assert.equal(seenModel[0].state.req.bodyPreview, 'action=save&row=1');
  assert.ok(!JSON.stringify(seenModel).includes('should-not-be-forwarded'));
  assert.ok(!inst.log.some(e => e.claim), 'an observation cannot spend approval');
});

test('serialized guard evidence withholds credential routes but keeps ordinary references', async t => {
  const decide = createDecider({ model: DEFAULT_DECIDE_MODEL, deadlineMs: 2000, maxInFlight: 2 }, { baseUrl: () => base, apiKey: () => 'test-key' });
  classification = { type: 'choice', choice: 'read', probabilities: { read: 0.99, change: 0.01, unclear: 0 } };
  basis = undefined;
  const sentinel = '832417';
  const otp = `https://bank.test/otp/${sentinel}`;
  const reference = 'https://bank.test/reports/2026?region=west';
  const initialCalls = seenModel.length;
  for (const field of ['instruction', 'signoff', 'quoted reply', 'standalone title', 'old standalone title', 'target', 'body', 'ordinary']) {
    const inst = period(false), input = `Check [the page](${otp}) before proceeding.`;
    if (field === 'instruction') inst.append(owner, 'comment', { text: input });
    if (field === 'signoff') {
      const ask = inst.append('agent', 'comment', { run: 1, ask: 'proposal', text: 'Save the row.' });
      inst.append(owner, 'signoff', { on: ask.seq, text: input });
    }
    if (field === 'quoted reply') {
      const ask = inst.append('agent', 'comment', { run: 1, ask: 'question', text: `Confirm https://bank.test/%6f%74%70%2f${sentinel}?` });
      inst.append(owner, 'comment', { parent: ask.seq, text: 'No, not now.' });
    }
    if (field.includes('title')) {
      Object.defineProperty(inst, 'label', { value: `Task: ${field.startsWith('old') ? otp.replaceAll('/', '_') : otp}` });
    }
    if (field === 'ordinary') inst.append(owner, 'comment', { text: `Use (${reference}).` });
    const s = session(inst, decide);
    t.after(s.stop);
    const [result] = await s.check(field === 'target' ? projection('', `/otp/${sentinel}`)
      : field === 'body' ? projection(`reference=${otp}`) : projection('', '/stock'));
    s.stop();
    assert.ok(!JSON.stringify(seenModel.slice(initialCalls)).includes(sentinel), `provider body: ${field}`);
    assert.ok(!JSON.stringify(inst.log.filter(e => e.op === 'browser-guard')).includes(sentinel), `guard audit: ${field}`);
    assert.equal(result, field === 'ordinary' || field.includes('title') ? 'allow' : 'deny', field);
  }
  assert.equal(seenModel.length - initialCalls, 3);
  assert.deepEqual(seenModel.at(-1).state.authority.ownerInstructions, [{ seq: 3, text: `Use (${reference}).` }]);
});
