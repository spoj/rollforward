import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallRun } from '../src/connections.ts';
import type { Decide, DecideInput, Verdict } from '../src/execpolicy.ts';
import { idp } from './idp.ts';

const root = mkdtempSync(join(tmpdir(), 'rf-draft-dispatch-'));
const owner = 'owner@example.test', offer = `m365:mail:${owner}`, monday = Date.parse('2027-03-08T02:00:00Z');
const entra = await idp();
Object.assign(process.env, entra.env('http://127.0.0.1:1'), {
  RF_M365_SCOPES: 'Mail.ReadWrite Mail.Send', RF_EXECPOLICY_MODE: 'enforce', RF_EXECPOLICY_DECIDE_MODEL: 'off',
});
const { call, setConnection, setExecPolicyDecider, upstreams } = await import('../src/connections.ts');
const { endpoints } = await import('../src/connections/graph.ts');
const { createInstance, openStore, seriesDir } = await import('../src/store.ts');
const { asPerson } = await import('../src/auth.ts');
const { saveLogin, authority } = await import('../src/logins.ts');
const { initSystem, saveTree, tree, writeJson } = await import('../src/system.ts');
const { ownSeries } = await import('./owner-fixture.ts');
const { repeatSettings } = await import('../src/repeat.ts');
const { reloadExecPolicyConfig } = await import('../src/execpolicy.ts');
const target = '/v1.0/me/messages';
const rule = { name: 'graph', kind: 'connection' as const,
  instruction: 'Every weekday through 12 March 2027, put one copy of the factoring report in my Outlook Drafts. Never send it.',
  draft: { offer, report: 'Factoring report', through: '2027-03-12', zone: 'Asia/Hong_Kong', neverSend: true as const } };
const message = { subject: rule.draft.report, body: { contentType: 'Text', content: 'Synthetic factoring total: USD 123' } };
const posts: { path: string; method: string; content: string }[] = [];
let discardReply = false;
const upstream = createServer(async (req, res) => {
  posts.push({ path: req.url!, method: req.method!, content: Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString() });
  if (discardReply) return res.destroy();
  res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
});
await new Promise<void>(ok => upstream.listen(0, '127.0.0.1', ok));
upstreams['graph.microsoft.com'] = endpoints.graph = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
initSystem(root); openStore(root); reloadExecPolicyConfig();
saveTree({ workspaces: { w: { name: 'Test', owners: [owner], members: [] } }, series: {} });
writeJson('users.json', { [owner]: { role: 'user' } });
writeJson('capabilities.json', { 'repeat-approval': [owner] });
await setConnection('graph', { type: 'graph' }, owner);
after(() => {
  setExecPolicyDecider(undefined); upstream.close(); entra.close();
  rmSync(root, { recursive: true, force: true });
});
async function post(run: CallRun, path = target, data: unknown = message, host = 'graph.microsoft.com') {
  const proxy = createServer((req, res) => void call(run, host, req, res));
  await new Promise<void>(ok => proxy.listen(0, '127.0.0.1', ok));
  try {
    const res = await fetch(`http://127.0.0.1:${(proxy.address() as { port: number }).port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), redirect: 'error',
    });
    await res.text();
    return res.status;
  } finally { proxy.close(); }
}
let n = 0;
function trial(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: monday });
  posts.length = 0; discardReply = false;
  const id = `s${++n}`, person = asPerson(owner)!;
  process.env.RF_REPEAT_DRAFT_TRIAL = `${id}:${owner}`;
  const updated = tree(); updated.series[id] = { name: 'Test ' + id, workspace: 'w' }; saveTree(updated);
  mkdirSync(join(root, 'series', id), { recursive: true });
  saveLogin(owner, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: owner, since: new Date().toISOString(),
    generation: id, offers: [{ id: offer, name: owner }], scopes: ['Mail.ReadWrite', 'Mail.Send'] }, entra.refresh(owner));
  ownSeries(id, owner, [offer]);
  const start = (label = 'First'): CallRun => {
    const inst = createInstance(id, label, owner);
    inst.append('server', 'run', { run: 1, runner: owner, initiator: owner, authority: authority(inst) });
    return { inst, n: 1, runner: owner, links: new Map(), cost: 0 };
  };
  const run = start();
  const result = repeatSettings(id, person, { op: 'add', revision: repeatSettings(id, person).revision, rule });
  const approval = result.rules[0].rule.id;
  const stop = () => repeatSettings(id, person, { op: 'stop', id: approval, revision: result.revision });
  const requests: DecideInput[] = [];
  const approve: Decide = async q => {
    requests.push(q);
    return { action: 'allow', effect: 'change', approval, reason: 'test' };
  };
  setExecPolicyDecider(approve);
  return { id, run, start, approve, approval, requests, stop };
}

test('a named weekday draft dispatches once, survives a lost result, and never grants Send', async t => {
  const { run, start, requests, id } = trial(t);
  for (const [path, data] of [
    ['/v1.0/me/sendMail', { message }], ['/v1.0/me/messages/test/send', {}],
    [target, { ...message, toRecipients: [] }], [target + '?hidden=true', message],
    [target, { ...message, subject: 'Another report' }], [target, { ...message, body: { ...message.body, content: 'x'.repeat(5000) } }],
  ] as const) assert.equal(await post(run, path, data), 403, path);
  assert.equal(requests.length, 0); assert.equal(posts.length, 0);
  discardReply = true;
  assert.equal(await post(run), 502);
  assert.equal(requests.length, 1);
  const q = requests[0];
  assert.equal(q.authority?.repeatApprovals?.[0].instruction, rule.instruction);
  assert.equal(q.bodyPreview, JSON.stringify(message));
  assert.ok(!JSON.stringify(q).includes('authorization'));
  assert.equal(readdirSync(join(seriesDir(id), 'repeat-attempts')).length, 1);
  assert.deepEqual(posts, [{ path: target, method: 'POST', content: JSON.stringify(message) }]);
  assert.equal(await post(run), 403);
  assert.equal(await post(start('Sibling')), 403);
  assert.equal(requests.length, 1);
  discardReply = false;
  t.mock.timers.setTime(monday + 86_400_000);
  assert.equal(await post(run), 201);
  t.mock.timers.setTime(monday + 5 * 86_400_000);
  assert.equal(await post(run), 403);
  assert.equal(posts.length, 2);
  assert.deepEqual(run.inst.log.filter(e => e.op === 'call' && e.draftAttempt).map(e => e.status), [502, 201]);
  assert.ok(!JSON.stringify(run.inst.log).includes(message.body.content));
});

test('the configured adapter sees exactly the complete draft and one applicable approval, never local credentials', async t => {
  const { run } = trial(t);
  const { createDecider } = await import('../src/decide.ts');
  const sent: any[] = [];
  const judge = createServer(async (req, res) => {
    sent.push(JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString()));
    const choice = (choice: string) => ({ type: 'choice', choice, probabilities: { [choice]: 0.97 } });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: {
      verdict: choice('allow'), effect: choice('change'), basis: choice(sent.length === 1 ? 'none' : 'r0'),
    }, usage: { cost: 0.0001 } }));
  });
  await new Promise<void>(ok => judge.listen(0, '127.0.0.1', ok));
  t.after(() => { judge.close(); judge.closeAllConnections(); });
  setExecPolicyDecider(createDecider({ model: 'typesafe/jev-1.14', deadlineMs: 1000, maxInFlight: 1 },
    { apiKey: () => 'stand-in', baseUrl: () => 'http://127.0.0.1:' + (judge.address() as { port: number }).port }));
  assert.equal(await post(run), 403);
  assert.equal(await post(run), 201);
  assert.equal(await post(run), 403);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].provider, { data_collection: 'deny', zdr: true });
  assert.deepEqual(Object.keys(sent[1].questions.basis.criteria), ['none', 'r0']);
  assert.equal(sent[1].state.authority.repeatApprovals[0].instruction, rule.instruction);
  assert.equal(sent[1].state.req.bodyPreview, JSON.stringify(message));
  assert.match(sent[1].questions.verdict.instructions, /unused weekday attempt/);
  assert.match(sent[1].questions.verdict.instructions, /report content/);
  assert.doesNotMatch(JSON.stringify(sent), /stand-in|authorization|repeatRevision|repeatCredentials/i);
  assert.ok(!JSON.stringify(sent).includes('at.' + Buffer.from(owner).toString('base64url')));
  assert.equal(posts.length, 1);
});

test('the weekday claim is atomic across two reviewed periods and not spent by a bad verdict', async t => {
  const { run, start, approval } = trial(t);
  for (const result of [{}, { approval: 'unrecognized' }, { effect: 'read' }, { effect: 'unclear', approval },
    { effect: 'read', approval }, { effect: 'change' }, { effect: 'change', approval: 1 }] as const) {
    setExecPolicyDecider(async () => ({ action: 'allow', reason: 'fixture', ...result }));
    assert.equal(await post(run), 403);
  }
  assert.equal(posts.length, 0);
  const ready = Promise.withResolvers<void>();
  let entered = 0;
  setExecPolicyDecider(async () => {
    if (++entered === 2) ready.resolve();
    await ready.promise;
    return { action: 'allow', reason: 'fixture', effect: 'change', approval };
  });
  const results = await Promise.all([post(run), post(start('Second'))]);
  assert.deepEqual(results.sort(), [201, 403]);
  assert.equal(posts.length, 1);
});

test('the spent draft still needs proof after enrollment is revoked, even in another run', async t => {
  const { run, start } = trial(t);
  assert.equal(await post(run), 201);
  writeJson('capabilities.json', {});
  t.after(() => writeJson('capabilities.json', { 'repeat-approval': [owner] }));
  let submissions = 0;
  setExecPolicyDecider(async () => { submissions++; return { action: 'allow', reason: 'verdict without approval' }; });
  assert.equal(await post(run), 403);
  assert.equal(await post(start('New run')), 403);
  delete process.env.RF_REPEAT_DRAFT_TRIAL;
  assert.equal(await post(start('Still no grant')), 403);
  assert.equal(submissions, 0);
  assert.equal(posts.length, 1);
});

test('stopping the last generic approval cannot restore a verdict-only Graph write', async t => {
  const { run, start, id, stop } = trial(t);
  stop();
  delete process.env.RF_REPEAT_DRAFT_TRIAL;
  const person = asPerson(owner)!;
  const { revision, rules } = repeatSettings(id, person, { op: 'add', revision: repeatSettings(id, person).revision,
    rule: { kind: 'connection', name: 'graph', instruction: 'Save the checked report only', action: 'Create draft',
      target: 'My mailbox', conditions: 'Only this report', expires: '2027-03-10T00:00:00.000Z' } });
  const approval = rules[0].rule.id;
  setExecPolicyDecider(async () => ({ action: 'allow', effect: 'change', approval, reason: 'fixture' }));
  assert.equal(await post(run), 201);
  repeatSettings(id, person, { op: 'stop', revision, id: approval });
  setExecPolicyDecider(async () => ({ action: 'allow', reason: 'verdict without approval' }));
  assert.equal(await post(run), 403);
  assert.equal(await post(start('After Stop')), 403);
  assert.equal(posts.length, 1);
});

test('a read-only SQL POST needs a clear read, not an unrelated update approval', async t => {
  const { id, start, stop } = trial(t);
  stop();
  const host = 'adb-1.azuredatabricks.net', tick = 'dbx:' + host + '/one';
  await setConnection('dbx', { type: 'databricks' }, owner);
  upstreams[host] = endpoints.graph;
  saveLogin(owner, { id: 'dbx', kind: 'databricks', name: 'DBX', since: new Date().toISOString(), generation: id,
    offers: [{ id: tick, name: 'One' }] }, entra.refresh(owner));
  ownSeries(id, owner, [tick]);
  const run = start('Query'), person = asPerson(owner)!;
  const { revision, rules } = repeatSettings(id, person, { op: 'add', revision: repeatSettings(id, person).revision,
    rule: { kind: 'connection', name: 'dbx', instruction: 'Mark completed runs', action: 'Update the control table',
      target: 'Test table', conditions: 'Only checked rows', expires: '2027-03-10T00:00:00.000Z' } });
  const statement = (sql: string) => post(run, '/api/2.0/sql/statements', { warehouse_id: 'one', statement: sql }, host);
  setExecPolicyDecider(async () => ({ action: 'allow', effect: 'read', reason: 'fixture' }));
  assert.equal(await statement('SELECT 1'), 201);
  setExecPolicyDecider(async () => ({ action: 'allow', effect: 'read', reason: 'contradiction', approval: rules[0].rule.id }));
  assert.equal(await statement('SELECT 2'), 403);
  repeatSettings(id, person, { op: 'stop', revision, id: rules[0].rule.id });
  setExecPolicyDecider(async () => ({ action: 'allow', reason: 'verdict without approval' }));
  assert.equal(await statement('UPDATE example SET done = true'), 403);
  setExecPolicyDecider(async () => ({ action: 'allow', effect: 'change', reason: 'unbound' }));
  assert.equal(await statement('UPDATE example SET done = true'), 403);
  setExecPolicyDecider(async () => ({ action: 'allow', effect: 'read', reason: 'read' }));
  assert.equal(await statement('SELECT 3'), 201);
  assert.equal(posts.length, 2);
});

test('a Stop observed during the local send audit still prevents the dial', async t => {
  const { run, stop } = trial(t);
  const append = run.inst.append.bind(run.inst);
  let entered = false;
  t.mock.method(run.inst, 'append', (...args: Parameters<typeof append>) => {
    const record = append(...args);
    if (record.op === 'send') { entered = true; stop(); }
    return record;
  });
  assert.equal(await post(run), 409);
  assert.ok(entered);
  assert.equal(posts.length, 0);
});

for (const change of ['Stop', 'expiry', 'owner restriction'] as const) test(`weekday draft: ${change} during review prevents dispatch`, async t => {
  const { run, approval, stop } = trial(t);
  const end = Date.parse('2027-03-12T16:00:00Z'); // next midnight in Hong Kong
  if (change === 'expiry') t.mock.timers.setTime(end - 1000);
  let entered = false;
  setExecPolicyDecider(async () => {
    entered = true;
    if (change === 'Stop') stop();
    if (change === 'expiry') t.mock.timers.setTime(end);
    if (change === 'owner restriction') run.inst.append(owner, 'comment', { text: 'Hold that draft.' });
    return { action: 'allow', reason: 'fixture', effect: 'change', approval } satisfies Verdict;
  });
  assert.equal(await post(run), 403);
  assert.ok(entered); assert.equal(posts.length, 0);
});

test('holding repeat-approval grant does not block principle-based Stage 2 review on series with zero repeat history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: monday });
  posts.length = 0; discardReply = false;
  delete process.env.RF_REPEAT_DRAFT_TRIAL;
  const id = `s-no-repeat-${++n}`;
  const updated = tree(); updated.series[id] = { name: 'No Repeat ' + id, workspace: 'w' }; saveTree(updated);
  mkdirSync(join(root, 'series', id), { recursive: true });
  saveLogin(owner, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: owner, since: new Date().toISOString(),
    generation: id, offers: [{ id: offer, name: owner }], scopes: ['Mail.ReadWrite', 'Mail.Send'] }, entra.refresh(owner));
  ownSeries(id, owner, [offer]);
  const inst = createInstance(id, 'First', owner);
  inst.append('server', 'run', { run: 1, runner: owner, initiator: owner, authority: authority(inst) });
  const run: CallRun = { inst, n: 1, runner: owner, links: new Map(), cost: 0 };
  let consulted = 0;
  setExecPolicyDecider(async q => {
    consulted++;
    assert.equal(q.requireChangeApproval, undefined);
    return { action: 'allow', reason: 'reversible draft allowed by principle edge' };
  });
  assert.equal(await post(run), 201);
  assert.equal(consulted, 1);
  assert.equal(posts.length, 1);
});
