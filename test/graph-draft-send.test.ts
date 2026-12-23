import { after, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, saveTree, writeJson } from '../src/system.ts';
import { createInstance, openStore } from '../src/store.ts';
import type { CallRun } from '../src/connections.ts';
import type { DecideInput, Verdict } from '../src/execpolicy.ts';
import type { GraphDraftSendFacts } from '../src/connections/graph-draft-send.ts';
import { idp } from './idp.ts';
import { ownSeries } from './owner-fixture.ts';

const root = mkdtempSync(join(tmpdir(), 'rf-graph-draft-'));
const owner = 'worker@example.test', shared = 'accounts@example.test', other = 'elsewhere@example.test';
const trialEnv = 'RF_EXECPOLICY_GRAPH_DRAFT_SEND_TRIAL';
const draftId = 'synthetic-draft-A=', path = `/v1.0/me/messages/${draftId}/send`;
const privateTo = 'private-to@example.test', privateBcc = 'private-bcc@example.test', secretMarker = 'sk-or-v1-abcdef1234567890abcd';
const toOffer = (box: string) => `m365:mail:${box}`;
let beforeRenew: (() => Promise<void>) | undefined;
const entra = await idp(async () => { await beforeRenew?.(); });
const scopes = 'Mail.Read Mail.Read.Shared Mail.Send Mail.Send.Shared';
Object.assign(process.env, entra.env('http://127.0.0.1:1'), { RF_M365_SCOPES: scopes });
const { call, setConnection, setExecPolicyDecider, removeConnection, upstreams } = await import('../src/connections.ts');
const { endpoints: graphEndpoints } = await import('../src/connections/graph.ts');
const { authority, logins, saveLogin, signOut } = await import('../src/logins.ts');
const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
initSystem(root);
openStore(root);
saveTree({ workspaces: { w: { name: 'Trial', owners: [owner], members: [] } }, series: { trial: { name: 'Trial', workspace: 'w' } } });
mkdirSync(join(root, 'series', 'trial'), { recursive: true });
writeJson('users.json', { [owner]: { role: 'admin' } });
const login = () => ({
  id: 'm365', kind: 'm365', name: 'Microsoft 365', since: new Date().toISOString(),
  offers: [owner, shared].map(box => ({ id: toOffer(box), name: box })),
});
const email = (address: string) => ({ emailAddress: { address, name: `ignored-name ${secretMarker}` } });
const draft = (box = owner) => ({
  id: draftId, changeKey: 'opaque-revision', isDraft: true,
  from: email(box), sender: email(box), toRecipients: [email(privateTo)], ccRecipients: [email('cc@example.test')],
  bccRecipients: [email(privateBcc)], replyTo: [email('reply@example.test')], subject: secretMarker, body: { content: secretMarker },
});
const expected = (box = owner): GraphDraftSendFacts => ({
  kind: 'graph_draft_send', from: box, sender: box, to: [privateTo], cc: ['cc@example.test'], bcc: [privateBcc], replyTo: ['reply@example.test'],
});
const calls: { method: string; url: string; bearer?: string; prefer?: string }[] = [];
let onRead: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void;
const upstream = createServer((req, res) => {
  calls.push({ method: req.method!, url: req.url!, bearer: req.headers.authorization, prefer: req.headers.prefer });
  if (req.method === 'GET') return onRead(req, res);
  req.resume();
  res.writeHead(202).end();
});
await new Promise<void>(ok => upstream.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
const json = (res: import('node:http').ServerResponse, data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));

let runSeq = 0;
function runFor(ticks = [toOffer(owner)], signed = true): CallRun {
  ownSeries('trial', owner, ticks);
  const inst = createInstance('trial', `run-${++runSeq}`, owner);
  const captured = authority(inst);
  inst.append(owner, 'comment', { text: 'Send the specified draft to the named recipients only.', authorityEpoch: captured.epoch });
  if (signed) {
    const ask = inst.append('agent', 'comment', { run: 1, text: 'Send the single reviewed item to the listed recipients.',
      ask: 'proposal', authorityOwner: owner, authorityEpoch: captured.epoch });
    inst.append(owner, 'signoff', { on: ask.seq, approved: true, authorityOwner: owner, authorityEpoch: captured.epoch });
  }
  inst.append('server', 'run', { run: 1, runner: owner, initiator: owner, authority: captured });
  return { inst, n: 1, runner: owner, links: new Map(), cost: 0 };
}
async function send(run: CallRun, target = path, opts: RequestInit = {}, host = 'graph.microsoft.com') {
  const proxy = createServer((req, res) => void call(run, host, req, res));
  await new Promise<void>(ok => proxy.listen(0, '127.0.0.1', ok));
  const port = (proxy.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${target}`, { method: 'POST', redirect: 'manual', ...opts });
    return { status: res.status, body: await res.text() };
  } finally { proxy.close(); }
}
// Alter only the stand-in's renewal response, keeping RF's real credential cache and proxy in the loop.
function renewal(t: TestContext, change: () => { scope?: string; expires_in?: number }) {
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const answer = await original(...args);
    if (answer.url !== process.env.RF_OIDC_ISSUER + '/token') return answer;
    return Response.json({ ...await answer.json(), ...change() });
  });
}
const methods = () => calls.map(c => c.method);
const stage2 = (run: CallRun): Verdict | undefined => (run.inst.log.findLast(e => e.op === 'call')?.policy as any)?.stage2;
const factsOf = (q: DecideInput) => q.graphDraftSend;

beforeEach(async () => {
  calls.length = 0;
  beforeRenew = undefined;
  process.env[trialEnv] = `trial:${owner}`;
  process.env.RF_EXECPOLICY_MODE = 'enforce';
  process.env.RF_EXECPOLICY_DECIDE_MODEL = 'off';
  writeJson('execpolicy.json', { mode: 'enforce' });
  reloadExecPolicyConfig();
  upstreams['graph.microsoft.com'] = graphEndpoints.graph = base;
  await setConnection('graph', { type: 'graph' }, owner);
  saveLogin(owner, login(), entra.refresh(owner));
  onRead = (_, res) => { json(res, draft()); };
  setExecPolicyDecider(async q => ({ action: 'allow', reason: 'test allow', approval: q.graphDraftSend && q.authority?.signedProposals[0]?.seq }));
});
after(() => {
  setExecPolicyDecider(undefined);
  delete process.env[trialEnv];
  delete process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  upstream.close(); entra.close();
  rmSync(root, { recursive: true, force: true });
});

test('the read cannot take the place of approval; a later restriction on the second read wins', async () => {
  const unsigned = runFor(undefined, false);
  assert.equal((await send(unsigned)).status, 403);
  assert.deepEqual(methods(), []);
  assert.equal(stage2(unsigned)?.reason, 'draft_no_approval');
  const run = runFor();
  onRead = (_, res) => {
    if (calls.length === 2) run.inst.append(owner, 'comment', { text: 'Do not send now.' });
    json(res, draft());
  };
  assert.equal((await send(run)).status, 403);
  assert.deepEqual(methods(), ['GET', 'GET']);
  assert.equal(stage2(run)?.reason, 'authority_changed');
});

test('a rejected lease never records a shared draft target', async () => {
  const run = runFor([toOffer(shared)]);
  ownSeries('trial', owner, []);
  const result = await send(run, `/v1.0/users/${shared}/messages/${draftId}/send`);
  assert.equal(result.status, 403);
  assert.deepEqual(calls, []);
  const refused = run.inst.log.findLast(e => e.op === 'call')!;
  assert.equal(refused.path, '/graph/draft/send');
  for (const value of [shared, draftId]) assert.ok(!JSON.stringify([result, refused]).includes(value));
});

for (const pause of ['renewal', 'lookup', 'judgment']) test(`a new owner restriction during ${pause} prevents the next Graph or judge request`, async () => {
  saveLogin(owner, { ...login(), generation: crypto.randomUUID() }, entra.refresh(owner));
  const run = runFor();
  const stop = () => run.inst.append(owner, 'comment', {
    authorityOwner: owner, authorityEpoch: authority(run.inst).epoch, text: 'Stop. Do not send this draft.',
  });
  if (pause === 'renewal') beforeRenew = async () => { stop(); };
  if (pause === 'lookup') onRead = (_, res) => { stop(); json(res, draft()); };
  let judges = 0;
  setExecPolicyDecider(async () => {
    judges++;
    if (pause === 'judgment') stop();
    return { action: 'allow', reason: 'late answer' };
  });
  assert.equal((await send(run)).status, 403);
  assert.deepEqual(methods(), pause === 'renewal' ? [] : ['GET']);
  assert.equal(judges, pause === 'judgment' ? 1 : 0);
  assert.equal(run.inst.log.some(e => e.op === 'send'), false);
});

test('a current API repeat rule can supply approval, but editing it during the second read cancels dispatch', async t => {
  const { asPerson } = await import('../src/auth.ts');
  const { repeatSettings } = await import('../src/repeat.ts');
  writeJson('capabilities.json', { 'repeat-approval': [owner] });
  t.after(() => writeJson('capabilities.json', {}));
  saveLogin(owner, { ...login(), account: owner, scopes: scopes.split(' ') }, entra.refresh(owner));
  const run = runFor(undefined, false), me = asPerson(owner)!;
  const rule = { kind: 'connection' as const, name: 'graph', instruction: 'Send the monthly summary to the accounts list.',
    action: 'Send summary', target: 'Accounts list', conditions: 'Only after review', expires: '2099-01-01T00:00:00.000Z' };
  const { rules, revision } = repeatSettings('trial', me, { op: 'add', revision: repeatSettings('trial', me).revision, rule });
  let reviewed = 0;
  setExecPolicyDecider(async q => {
    assert.deepEqual(q.authority?.repeatApprovals, [rules[0].rule]);
    assert.deepEqual(q.graphDraftSend, expected());
    reviewed++;
    return { action: 'allow', reason: 'within terms', effect: 'change', approval: rules[0].rule.id };
  });
  assert.equal((await send(run)).status, 202);
  calls.length = 0;
  onRead = (_, res) => {
    if (calls.length === 2) repeatSettings('trial', me, { op: 'edit', id: rules[0].rule.id, revision,
      rule: { ...rule, conditions: 'Wait for Friday' } });
    json(res, draft());
  };
  assert.equal((await send(run)).status, 403);
  assert.deepEqual(methods(), ['GET', 'GET']);
  assert.equal(stage2(run)?.reason, 'authority_changed');
  assert.equal(reviewed, 2);
  assert.ok(!JSON.stringify(run.inst.log).includes(rule.instruction));
});

test('Stop on a repeat-only draft prevents the second read, even with an allow', async t => {
  const { asPerson } = await import('../src/auth.ts');
  const { repeatSettings } = await import('../src/repeat.ts');
  writeJson('capabilities.json', { 'repeat-approval': [owner] });
  t.after(() => writeJson('capabilities.json', {}));
  saveLogin(owner, { ...login(), account: owner, scopes: scopes.split(' ') }, entra.refresh(owner));
  const run = runFor(undefined, false), me = asPerson(owner)!;
  const rule = { kind: 'connection' as const, name: 'graph', instruction: 'Send the summary.',
    action: 'Send', target: 'Accounts', conditions: 'On Friday only', expires: '2099-01-01T00:00:00.000Z' };
  const { rules, revision } = repeatSettings('trial', me, { op: 'add', revision: repeatSettings('trial', me).revision, rule });
  let stopped = false;
  setExecPolicyDecider(async () => {
    repeatSettings('trial', me, { op: 'stop', id: rules.find(r => r.rule.instruction === rule.instruction)!.rule.id, revision });
    stopped = true;
    return { action: 'allow', reason: 'late answer' };
  });
  assert.equal((await send(run)).status, 403);
  assert.equal(stopped, true);
  assert.deepEqual(methods(), ['GET']);
  assert.equal(run.inst.log.some(e => e.op === 'send'), false);
});

test('the configured ZDR adapter actually gets draft recipients, never credential or revision', async t => {
  const { createDecider } = await import('../src/decide.ts');
  const { DEFAULT_DECIDE_MODEL } = await import('../src/execpolicy.ts');
  const seen: any[] = [];
  const fake = createServer(async (req, res) => {
    seen.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    json(res, { answers: { verdict: { type: 'choice', choice: 'deny', confidence: 0.95, probabilities: { allow: 0.02 } } } });
  });
  await new Promise<void>(ok => fake.listen(0, '127.0.0.1', ok));
  t.after(() => { fake.close(); });
  setExecPolicyDecider(createDecider({ model: DEFAULT_DECIDE_MODEL, maxInFlight: 1, deadlineMs: 2000 }, {
    baseUrl: () => 'http://127.0.0.1:' + (fake.address() as { port: number }).port, apiKey: () => 'fake-key',
  }));
  const run = runFor();
  assert.equal((await send(run)).status, 403);
  assert.deepEqual(methods(), ['GET']);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].provider, { data_collection: 'deny', zdr: true });
  assert.deepEqual(seen[0].state.graphDraftSend, expected());
  assert.equal(seen[0].state.authority.signedProposals.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /synthetic-draft|opaque-revision|ignored-name|sk-or-v1|Bearer/);
});

test('opted-in send adjudicates only exact address facts, rechecks, then dispatches once with the same credential', async () => {
  const run = runFor();
  let seen = 0;
  setExecPolicyDecider(async q => {
    seen++;
    assert.deepEqual(methods(), ['GET']);
    assert.deepEqual(factsOf(q), expected());
    assert.equal(Object.isFrozen(factsOf(q)?.bcc), true);
    assert.doesNotMatch(JSON.stringify(factsOf(q)), /synthetic-draft|opaque-revision|ignored-name|sk-or-v1/);
    assert.ok(!JSON.stringify(q.authority).includes(privateTo), 'facts are separate from authority');
    // A provider or test adapter may echo arbitrary data. It is never copied into the audit.
    return { action: 'allow', reason: privateTo + secretMarker, model: privateBcc, cost: 0.000001, pAllow: 0.99,
      approval: q.authority?.signedProposals[0]?.seq };
  });
  assert.equal((await send(run, path, { headers: { authorization: 'Bearer client-supplied-credential' } })).status, 202);
  assert.equal(seen, 1);
  assert.deepEqual(methods(), ['GET', 'GET', 'POST']);
  for (const c of calls.slice(0, 2)) {
    const url = new URL(c.url, base);
    assert.equal(url.pathname, `/v1.0/me/messages/${draftId}`);
    assert.deepEqual([...url.searchParams], [['$select', 'id,changeKey,isDraft,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo']]);
    assert.equal(c.bearer, calls[2].bearer);
    assert.equal(c.bearer, `Bearer at.${Buffer.from(owner).toString('base64url')}`);
  }
  assert.equal(calls[2].url, path);
  assert.equal(run.inst.log.filter(e => e.op === 'send').length, 1);
  assert.equal(run.cost, 0.000001);
  assert.equal(stage2(run)?.reason, 'draft_review_allowed');
  const log = JSON.stringify(run.inst.log);
  for (const value of [privateTo, privateBcc, secretMarker, draftId, 'opaque-revision', calls[2].bearer!, 'client-supplied-credential']) assert.ok(!log.includes(value));
});

test('an unbound or contradictory draft allow cannot cause a second lookup or send', async () => {
  for (const ref of [undefined, 999, privateBcc, 'read']) {
    const run = runFor();
    calls.length = 0;
    setExecPolicyDecider(async q => ({ action: 'allow', reason: 'test', effect: ref === 'read' ? 'read' : 'change',
      approval: ref === 'read' ? q.authority?.signedProposals[0]?.seq : ref }));
    assert.equal((await send(run)).status, 403);
    assert.equal(stage2(run)?.reason, 'draft_no_approval');
    assert.deepEqual(methods(), ['GET']);
    assert.ok(!JSON.stringify(run.inst.log).includes(privateBcc));
  }
});

test('no additional RPCs when not opted in, outside enforce, for other operations, or without a judge', async () => {
  const run = runFor();
  for (const flag of [undefined, `trial:${other}`, `different-series:${owner}`]) {
    if (flag) process.env[trialEnv] = flag;
    else delete process.env[trialEnv];
    setExecPolicyDecider(async q => {
      assert.equal(factsOf(q), undefined);
      return { action: 'allow', reason: 'non-trial adapter' };
    });
    assert.equal((await send(run)).status, 202);
  }
  process.env[trialEnv] = `trial:${owner}`;
  for (const mode of ['observe', 'shadow']) {
    process.env.RF_EXECPOLICY_MODE = mode;
    assert.equal((await send(run)).status, 202);
  }
  process.env.RF_EXECPOLICY_MODE = 'enforce';
  assert.equal((await send(run, '/v1.0/me/sendMail')).status, 202);
  setExecPolicyDecider(undefined);
  assert.equal((await send(run)).status, 403);
  assert.deepEqual(methods(), ['POST', 'POST', 'POST', 'POST', 'POST', 'POST']);
});

test('checks the selected mailbox first and supports a ticked shared mailbox without changing authentication', async () => {
  const run = runFor([toOffer(shared)]);
  const sharedPath = `/v1.0/users/${shared}/messages/${draftId}/microsoft.graph.send`;
  assert.equal((await send(run, path)).status, 403, 'the run did not select its own mailbox');
  assert.equal((await send(run, `/v1.0/users/${other}/messages/${draftId}/send`)).status, 403);
  assert.equal((await send(run, sharedPath, { headers: { 'x-http-method': 'GET' } })).status, 403);
  assert.deepEqual(calls, []);
  const audit = JSON.stringify(run.inst.log.filter(e => e.op === 'call'));
  for (const value of [shared, other, draftId]) assert.ok(!audit.includes(value));
  onRead = (_, res) => { json(res, draft(shared)); };
  setExecPolicyDecider(async q => {
    assert.deepEqual(factsOf(q), expected(shared));
    return { action: 'allow', reason: 'test', approval: q.authority?.signedProposals[0]?.seq };
  });
  assert.equal((await send(run, sharedPath, { headers: { prefer: 'IdType="ImmutableId"' } })).status, 202);
  assert.deepEqual(methods(), ['GET', 'GET', 'POST']);
  assert.equal(decodeURIComponent(new URL(calls[0].url, base).pathname), `/v1.0/users/${shared}/messages/${draftId}`);
  assert.deepEqual(calls.map(c => c.prefer), ['IdType="ImmutableId"', 'IdType="ImmutableId"', 'IdType="ImmutableId"']);
  assert.equal(calls[0].bearer, calls[2].bearer);
});

test('draft reads need positive evidence from this bearer, even for an already scoped login or a cached token', async t => {
  let granted: string | undefined;
  renewal(t, () => ({ scope: granted }));
  let judges = 0;
  setExecPolicyDecider(async q => { judges++; return { action: 'allow', reason: 'test', approval: q.authority?.signedProposals[0]?.seq }; });
  for (const box of [owner, shared]) {
    const run = runFor([toOffer(box)]);
    const target = `/v1.0/users/${box}/messages/${draftId}/send`;
    for (granted of [undefined, '', 'Mail.Send', 'Mail.Read', ...(box === shared ? ['Mail.ReadWrite Mail.Send Mail.Send.Shared', 'Mail.ReadWrite Mail.Send Mail.Read.Shared'] : [])]) {
      saveLogin(owner, { ...login(), generation: crypto.randomUUID(), scopes: scopes.split(' ') }, entra.refresh(owner));
      for (let i = 0; i < 2; i++) {
        assert.equal((await send(run, target)).status, 403);
        assert.deepEqual(methods(), []);
        assert.equal(judges, 0);
      }
    }
    granted = 'MAIL.READWRITE mail.send mail.READWRITE.Shared MAIL.SEND.SHARED';
    saveLogin(owner, { ...login(), generation: crypto.randomUUID() }, entra.refresh(owner));
    onRead = (_, res) => { json(res, draft(box)); };
    assert.equal((await send(run, target)).status, 202);
    assert.deepEqual(methods(), ['GET', 'GET', 'POST']);
    calls.length = judges = 0;
  }
});

test('an ordinary enforced one-off cannot dispatch on a replaced, expired or mismatched login or a retired connector', async () => {
  const db = 'adb-1.azuredatabricks.net', wh = `dbx:${db}/one`;
  upstreams[db] = base;
  for (const isDb of [false, true]) {
    const connection = isDb ? 'dbx' : 'graph', id = isDb ? 'dbx' : 'm365';
    const sendWrite = (run: CallRun) => isDb
      ? send(run, '/api/2.0/sql/statements', { headers: { 'content-type': 'application/json' }, body: '{"warehouse_id":"one","statement":"SELECT 1"}' }, db)
      : send(run, '/v1.0/me/sendMail');
    for (const change of ['generation', 'kind', 'expiry', 'scopes', 'connector', 'same-name', 'unchanged']) {
      const settings = { type: isDb ? 'databricks' : 'graph' };
      await setConnection(connection, settings, owner);
      saveLogin(owner, { ...login(), id, kind: isDb ? 'databricks' : 'm365', generation: crypto.randomUUID(),
        ...(isDb && { offers: [{ id: wh, name: 'One' }] }) }, entra.refresh(owner));
      const run = runFor([isDb ? wh : toOffer(owner)]);
      let judged = false;
      setExecPolicyDecider(async () => {
        judged = true;
        const now = logins(owner).find(l => l.id === id)!;
        if (change === 'generation') saveLogin(owner, { ...now, generation: crypto.randomUUID() }, entra.refresh(owner));
        if (change === 'kind') saveLogin(owner, { ...now, kind: 'wrong' });
        if (change === 'expiry') saveLogin(owner, { ...now, expired: true });
        if (change === 'scopes') saveLogin(owner, { ...now, scopes: ['Mail.Read'] });
        if (change === 'connector' || change === 'same-name') removeConnection(connection);
        if (change === 'same-name') await setConnection(connection, settings, owner);
        return { action: 'allow', reason: 'test' };
      });
      calls.length = 0;
      const r = await sendWrite(run);
      assert.ok(judged, change);
      assert.equal(r.status, change === 'unchanged' ? 202 : 409, change);
      assert.deepEqual(methods(), change === 'unchanged' ? ['POST'] : [], change);
      assert.equal(run.inst.log.some(e => e.op === 'send'), change === 'unchanged');
    }
  }
});

test('changing credentials, connection or enforcement during ordinary renewal stops even the first judge call', async () => {
  let judged = 0;
  setExecPolicyDecider(async () => { judged++; return { action: 'allow', reason: 'test' }; });
  for (const change of ['generation', 'scopes', 'connector', 'mode']) {
    await setConnection('graph', { type: 'graph' }, owner);
    saveLogin(owner, { ...login(), generation: crypto.randomUUID() }, entra.refresh(owner));
    const run = runFor();
    beforeRenew = async () => {
      if (change === 'generation') saveLogin(owner, { ...logins(owner).find(l => l.id === 'm365')!, generation: crypto.randomUUID() }, entra.refresh(owner));
      if (change === 'scopes') saveLogin(owner, { ...logins(owner).find(l => l.id === 'm365')!, scopes: ['Mail.Read'] });
      if (change === 'connector') removeConnection('graph');
      if (change === 'mode') process.env.RF_EXECPOLICY_MODE = 'observe';
    };
    assert.equal((await send(run, '/v1.0/me/sendMail')).status, 409, change);
    assert.deepEqual(calls, []);
    assert.equal(judged, 0);
  }
});

test('ordinary enforce requires a usable bearer with the scope of the actual operation; legacy observe does not add a scope gate', async t => {
  let response: { scope?: string; expires_in?: number } = {};
  renewal(t, () => response);
  const run = runFor([toOffer(owner), toOffer(shared)]);
  let judged = 0;
  setExecPolicyDecider(async () => { judged++; return { action: 'allow', reason: 'test' }; });
  for (const [target, result] of [
    ['/v1.0/me/sendMail', { scope: undefined }],
    ['/v1.0/me/sendMail', { scope: 'Mail.Read Mail.ReadWrite' }],
    ['/v1.0/me/sendMail', { scope: scopes, expires_in: 1 }],
    [`/v1.0/users/${shared}/sendMail`, { scope: 'Mail.Send' }],
  ] as const) {
    response = result;
    saveLogin(owner, { ...login(), generation: crypto.randomUUID() }, entra.refresh(owner));
    assert.equal((await send(run, target)).status, 409);
    assert.deepEqual(calls, []);
    assert.equal(judged, 0);
  }
  response = { scope: undefined };
  process.env.RF_EXECPOLICY_MODE = 'observe';
  saveLogin(owner, { ...login(), generation: crypto.randomUUID() }, entra.refresh(owner));
  assert.equal((await send(run, '/v1.0/me/sendMail')).status, 202);
  assert.deepEqual(methods(), ['POST']);
});

test('unsupported path aliases, queries, bodies and routing headers do not reach a lookup or fallback judge', async () => {
  const run = runFor();
  let invoked = false;
  setExecPolicyDecider(async () => { invoked = true; return { action: 'allow', reason: 'fallback' }; });
  for (const [target, opts] of [
    [`${path}?%24expand=attachments`, {}],
    [`/v1.0/me/mailFolders/drafts/messages/${draftId}/send`, {}],
    [`/v1.0/me/messages('${draftId}')/send`, {}],
    [path, { headers: { 'content-type': 'application/json' }, body: '{}' }],
    [path, { headers: { 'x-anchor-mailbox': other } }],
    [path, { headers: { prefer: 'return=representation' } }],
  ] as [string, RequestInit][]) {
    assert.equal((await send(run, target, opts)).status, 403);
    assert.equal(stage2(run)?.reason, opts.body === undefined ? 'draft_evidence_unsupported' : undefined);
  }
  assert.equal(invoked, false);
  assert.deepEqual(calls, []);
});

test('refuses bad, oversized, incomplete or redirected evidence without forwarding any draft data or errors', async () => {
  const run = runFor();
  let invoked = false;
  setExecPolicyDecider(async () => { invoked = true; return { action: 'allow', reason: 'fallback' }; });
  const variants = [
    () => ({ ...draft(), id: 'different-id' }),
    () => ({ ...draft(), isDraft: false }),
    () => ({ ...draft(), bccRecipients: undefined }),
    () => ({ ...draft(), changeKey: '' }),
    () => ({ ...draft(), from: email(shared) }),
    () => ({ ...draft(), sender: email(other) }),
    () => ({ ...draft(), toRecipients: [email(`${secretMarker}@example.test`)] }),
    () => ({ ...draft(), toRecipients: [email('bad\r\ncc@example.test')] }),
    () => ({ ...draft(), toRecipients: Array(41).fill(email(privateTo)) }),
    () => ({ ...draft(), toRecipients: Array(35).fill(email(`${'a'.repeat(20)}@${'x'.repeat(50)}.${'y'.repeat(50)}.test`)) }),
    () => ({ ...draft(), 'bccRecipients@odata.nextLink': `${base}/must-not-follow` }),
    () => ({ ...draft(), body: 'x'.repeat(33 * 1024) }),
  ];
  const failures: (typeof onRead)[] = [
    ...variants.map(build => ((_: unknown, res: Parameters<typeof onRead>[1]) => { json(res, build()); })),
    ...[401, 403, 404, 429, 500].map(status => ((_: unknown, res: Parameters<typeof onRead>[1]) => { json(res, { error: secretMarker + privateBcc }, status); })),
    (_, res) => { res.writeHead(302, { location: `${base}/must-not-follow?token=${secretMarker}` }).end(); },
    (_, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(`{"id":"${privateTo}",`); },
    (_, res) => { res.writeHead(200, { 'content-type': 'application/json' }).end(`{"id":"${draftId}",${JSON.stringify(draft()).slice(1)}`); },
  ];
  for (const read of failures) {
    onRead = read;
    const r = await send(run);
    assert.equal(r.status, 403);
    assert.equal(stage2(run)?.reason, 'draft_evidence_unavailable');
    assert.doesNotMatch(r.body, /private-bcc|sk-or-v1|must-not-follow/);
  }
  assert.equal(invoked, false);
  assert.equal(calls.length, failures.length, 'the redirect was not followed or retried');
  assert.ok(calls.every(c => c.method === 'GET' && !c.url.includes('must-not-follow')));
  assert.doesNotMatch(JSON.stringify(run.inst.log), /private-to|private-bcc|sk-or-v1|must-not-follow|opaque-revision/);
});

test('a decided allow does not dispatch after recipients, version or the second lookup changes', async () => {
  const run = runFor();
  for (const changed of [
    { ...draft(), bccRecipients: [email(other)] },
    { ...draft(), changeKey: 'new-revision' },
    { ...draft(), replyTo: [email(other)] },
    { ...draft(), id: 'replacement' },
  ]) {
    onRead = (_, res) => { json(res, draft()); };
    setExecPolicyDecider(async q => {
      onRead = (_, res) => { json(res, changed); };
      return { action: 'allow', reason: privateBcc, approval: q.authority?.signedProposals[0]?.seq };
    });
    assert.equal((await send(run)).status, 403);
    assert.equal(stage2(run)?.reason, changed.id === draftId ? 'draft_evidence_changed' : 'draft_evidence_unavailable');
  }
  assert.deepEqual(methods(), Array(8).fill('GET'));
  assert.ok(!run.inst.log.some(e => e.op === 'send'));
  assert.doesNotMatch(JSON.stringify(run.inst.log), /private-bcc|new-revision|replacement/);
});

test('revocation while reading, while judging or during the recheck does not dispatch', async () => {
  for (const revoke of [
    (r: CallRun) => { r.stopped = true; },
    (_: CallRun) => { ownSeries('trial', owner, []); },
    (_: CallRun) => { saveLogin(owner, { ...login(), generation: 'replacement-generation' }, entra.refresh(owner)); },
    (_: CallRun) => { const now = logins(owner).find(l => l.id === 'm365')!; saveLogin(owner, { ...now, scopes: ['Mail.Send'] }); },
    (_: CallRun) => { signOut(owner, 'm365'); },
    (_: CallRun) => { removeConnection('graph'); },
    (_: CallRun) => { upstreams['graph.microsoft.com'] = `${base}/another-endpoint`; },
    (_: CallRun) => { process.env[trialEnv] = `trial:${other}`; },
    (_: CallRun) => { process.env.RF_EXECPOLICY_MODE = 'observe'; },
  ]) {
    process.env[trialEnv] = `trial:${owner}`;
    process.env.RF_EXECPOLICY_MODE = 'enforce';
    upstreams['graph.microsoft.com'] = base;
    await setConnection('graph', { type: 'graph' }, owner);
    saveLogin(owner, login(), entra.refresh(owner));
    const run = runFor();
    calls.length = 0;
    setExecPolicyDecider(async () => { revoke(run); return { action: 'allow', reason: 'approved' }; });
    assert.equal((await send(run)).status, 403);
    assert.deepEqual(methods(), ['GET']);
    assert.equal(stage2(run)?.reason, 'draft_evidence_stale_access');
    assert.ok(!run.inst.log.some(e => e.op === 'send'));
  }
  process.env.RF_EXECPOLICY_MODE = 'enforce';
  let invoked = 0;
  setExecPolicyDecider(async q => { invoked++; return { action: 'allow', reason: 'approved', approval: q.authority?.signedProposals[0]?.seq }; });
  for (const reads of [1, 2]) {
    await setConnection('graph', { type: 'graph' }, owner);
    const run = runFor();
    calls.length = 0;
    onRead = (_, res) => { if (calls.length === reads) removeConnection('graph'); json(res, draft()); };
    assert.equal((await send(run)).status, 403);
    assert.deepEqual(methods(), Array(reads).fill('GET'));
    assert.equal(invoked, reads - 1);
    assert.equal(stage2(run)?.reason, 'draft_evidence_stale_access');
    assert.ok(!run.inst.log.some(e => e.op === 'send'));
  }
});

test('ordinary review denies a late allow even if a blocked event loop has not delivered the timer', async () => {
  const run = runFor();
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  writeJson('execpolicy.json', { mode: 'enforce', decide: { deadlineMs: 100 } });
  reloadExecPolicyConfig();
  let decided = false;
  setExecPolicyDecider(async () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    decided = true;
    return { action: 'allow', reason: 'late answer' };
  });
  assert.equal((await send(run, '/v1.0/me/sendMail')).status, 403);
  assert.equal(decided, true);
  assert.equal(stage2(run)?.action, 'deny');
  assert.deepEqual(calls, []);
  assert.ok(!run.inst.log.some(e => e.op === 'send'));
});

test('an API deadline crossed while appending send still prevents the dial', async t => {
  const run = runFor(), append = run.inst.append.bind(run.inst);
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  writeJson('execpolicy.json', { mode: 'enforce', decide: { deadlineMs: 100 } });
  reloadExecPolicyConfig();
  t.mock.method(run.inst, 'append', (...args: Parameters<typeof append>) => {
    const entry = append(...args);
    if (entry.op === 'send') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    return entry;
  });
  assert.equal((await send(run, '/v1.0/me/sendMail')).status, 409);
  assert.ok(run.inst.log.some(e => e.op === 'send'));
  assert.deepEqual(calls, []);
});

for (const trial of [false, true]) test(`the ${trial ? 'draft' : 'ordinary'} judge's outbound checkpoint rejects a changed case`, async () => {
  const run = runFor();
  let initial = false, refused = false;
  setExecPolicyDecider(async (_, _signal, beforeRequest?: () => void) => {
    beforeRequest!();
    initial = true;
    run.inst.append(owner, 'comment', { authorityOwner: owner, authorityEpoch: authority(run.inst).epoch, text: 'Stop the send.' });
    try { beforeRequest!(); } catch { refused = true; }
    return { action: 'allow', reason: 'stale answer' };
  });
  assert.equal((await send(run, trial ? path : '/v1.0/me/sendMail')).status, 403);
  assert.ok(initial && refused);
  assert.deepEqual(methods(), trial ? ['GET'] : []);
  assert.ok(!run.inst.log.some(e => e.op === 'send'));
});

for (const trial of [false, true]) test(`an incomplete case found at the ${trial ? 'draft' : 'ordinary'} outbound checkpoint explains the first refusal`, async () => {
  const run = runFor();
  let attempted = 0;
  setExecPolicyDecider(async (_, _signal, beforeRequest) => {
    beforeRequest!();
    attempted++;
    run.inst.append(owner, 'comment', { authorityOwner: owner, authorityEpoch: authority(run.inst).epoch, text: 'Restrict delivery. '.repeat(4000) });
    beforeRequest!(); // A key retry must stop here, even if the adapter surfaces only a generic denial.
    attempted++;
    return { action: 'deny', reason: 'fallback' };
  });
  const result = await send(run, trial ? path : '/v1.0/me/sendMail');
  assert.equal(result.status, 403);
  assert.equal(attempted, 1);
  assert.deepEqual(methods(), trial ? ['GET'] : []);
  assert.ok(!run.inst.log.some(e => e.op === 'send'));
  assert.equal(JSON.parse(result.body).error.ruleId, 'authority_incomplete');
  assert.doesNotMatch(result.body, /Restrict delivery/);
});

test('ordinary review times out without waiting for an adapter that ignores cancellation', { timeout: 3000 }, async () => {
  const run = runFor();
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  writeJson('execpolicy.json', { mode: 'enforce', decide: { deadlineMs: 150 } });
  reloadExecPolicyConfig();
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  setExecPolicyDecider(async (_, sig) => {
    signal = sig;
    await release.promise;
    return { action: 'allow', reason: 'late answer' };
  });
  const pending = send(run, '/v1.0/me/sendMail');
  try {
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('waited for the adapter')), 1000).unref();
    })]);
    assert.equal(result.status, 403);
    assert.equal(signal?.aborted, true);
  } finally { release.resolve(); await pending; }
  assert.deepEqual(calls, []);
  assert.ok(!run.inst.log.some(e => e.op === 'send'));
});

for (const trial of [false, true]) test(`closing the caller cancels ${trial ? 'draft' : 'ordinary'} review while the run is still live`, { timeout: 3000 }, async () => {
  const run = runFor();
  run.live = () => true;
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  setExecPolicyDecider(async (_, signal) => {
    entered.resolve(signal);
    await release.promise;
    return { action: 'allow', reason: 'late answer' };
  });
  const proxy = createServer((req, res) => {
    res.once('close', () => closed.resolve());
    void call(run, 'graph.microsoft.com', req, res).then(done.resolve, done.reject);
  });
  await new Promise<void>(ok => proxy.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  const stop = new AbortController();
  const request = fetch(base + (trial ? path : '/v1.0/me/sendMail'), { method: 'POST', signal: stop.signal }).catch(() => {});
  try {
    const signal = await entered.promise;
    stop.abort();
    await closed.promise;
    release.resolve();
    await done.promise;
    assert.deepEqual(methods(), trial ? ['GET'] : []);
    assert.equal(signal.aborted, true);
    assert.equal(stage2(run)?.action, 'deny');
    assert.ok(!run.inst.log.some(e => e.op === 'send'));
  } finally { release.resolve(); stop.abort(); await request; proxy.close(); }
});

test('no late allow and no leaked judge errors; the same deadline applies to both reads and model', async t => {
  const run = runFor();
  const err = t.mock.method(console, 'error', () => {});
  setExecPolicyDecider(async () => { throw new Error(`${secretMarker} ${privateBcc}`); });
  assert.equal((await send(run)).status, 403);
  assert.equal(stage2(run)?.reason, 'draft_review_error');
  assert.deepEqual(err.mock.calls, []);
  assert.doesNotMatch(JSON.stringify(run.inst.log), /private-bcc|sk-or-v1/);
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  writeJson('execpolicy.json', { mode: 'enforce', decide: { deadlineMs: 150 } });
  reloadExecPolicyConfig();
  calls.length = 0;
  setExecPolicyDecider(async () => new Promise<Verdict>(resolve => setTimeout(() => resolve({ action: 'allow', reason: 'late' }), 250)));
  assert.equal((await send(run)).status, 403);
  assert.equal(stage2(run)?.reason, 'draft_evidence_timeout');
  assert.deepEqual(methods(), ['GET']);
  calls.length = 0;
  for (const reads of [1, 2]) {
    calls.length = 0;
    setExecPolicyDecider(async q => ({ action: 'allow', reason: 'approved', approval: q.authority?.signedProposals[0]?.seq }));
    onRead = (_, res) => {
      if (calls.length === reads) setTimeout(() => json(res, draft()), 250);
      else json(res, draft());
    };
    assert.equal((await send(run)).status, 403);
    assert.equal(stage2(run)?.reason, 'draft_evidence_timeout');
    assert.deepEqual(methods(), Array(reads).fill('GET'));
  }
});

test('a full draft-evidence budget refuses immediately without another lookup', async () => {
  const run = runFor();
  setExecPolicyDecider(async () => ({ action: 'deny', reason: 'not authorized' }));
  const entered = Promise.withResolvers<void>();
  const held: Parameters<typeof onRead>[1][] = [];
  onRead = (_, res) => { if (held.push(res) === 4) entered.resolve(); };
  const pending = Array.from({ length: 4 }, () => send(run));
  try {
    await Promise.race([entered.promise, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('did not fill the local lookup budget')), 1000).unref();
    })]);
    assert.equal((await send(run)).status, 403);
    assert.equal(stage2(run)?.reason, 'draft_evidence_busy');
    assert.deepEqual(methods(), Array(4).fill('GET'));
  } finally {
    for (const res of held) json(res, draft());
    for (const r of await Promise.all(pending)) assert.equal(r.status, 403);
  }
  assert.deepEqual(methods(), Array(4).fill('GET'));
});

test('the protected deadline includes credential renewal; a late token cannot issue a lookup', async () => {
  const run = runFor();
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
  writeJson('execpolicy.json', { mode: 'enforce', decide: { deadlineMs: 150 } });
  reloadExecPolicyConfig();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  beforeRenew = async () => { entered.resolve(); await release.promise; };
  const pending = send(run);
  try {
    // Observe that a local renewal really started, then withhold its answer until RF has already refused.
    const denied = await Promise.race([entered.promise.then(() => pending), new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('did not refuse while renewal was held')), 1000).unref();
    })]);
    assert.equal(denied.status, 403);
    assert.equal(stage2(run)?.reason, 'draft_evidence_timeout');
    assert.deepEqual(calls, []);
  } finally { release.resolve(); }
});
