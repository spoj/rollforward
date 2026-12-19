import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Set the synthetic deployment before loading auth.ts (scopes fixed at module load).
process.env.RF_M365_SCOPES = 'Mail.ReadWrite Mail.ReadWrite.Shared';
const { asPerson } = await import('../src/auth.ts');
const { initSystem, saveTree, writeJson } = await import('../src/system.ts');
const { createInstance, openStore, seriesDir } = await import('../src/store.ts');
const { ownSeries } = await import('./owner-fixture.ts');
const { authority, saveLogin } = await import('../src/logins.ts');
const { claimApiRepeat, eligibleRepeats, repeatSettings, workerRepeats } = await import('../src/repeat.ts');
const owner = 'owner@example.test', offer = `m365:mail:${owner}`, shared = 'm365:mail:accounts@example.test';
const monday = Date.parse('2027-03-08T05:00:00Z'); // midnight in New York before DST
const login = { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: owner, since: '2026', generation: 'a',
  offers: [offer, shared].map(id => ({ id, name: id })), scopes: ['Mail.ReadWrite', 'Mail.ReadWrite.Shared'] };
const rule = { kind: 'connection' as const, name: 'graph', instruction: 'Every weekday, one factoring report in my Outlook Drafts. Never send it.',
  draft: { offer, report: 'Factoring report', through: '2027-03-15', zone: 'America/New_York', neverSend: true as const } };
const msg = { subject: rule.draft.report, body: { contentType: 'Text', content: 'Synthetic report, total 23' } };
function operation(target = '/v1.0/me/messages', data: unknown = msg, addressed = offer) {
  const raw = Buffer.from(JSON.stringify(data));
  return { host: 'graph.microsoft.com', method: 'POST', target, pathname: target, search: '', headers: { 'content-type': 'application/json' }, offer: addressed, raw, body: raw };
}
function fixture(t: TestContext, selected = [offer, shared]) {
  t.mock.timers.enable({ apis: ['Date'], now: monday });
  const root = mkdtempSync(join(tmpdir(), 'rf-draft-repeat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.RF_EXECPOLICY_MODE = 'enforce';
  process.env.RF_REPEAT_DRAFT_TRIAL = `s:${owner}`;
  initSystem(root); openStore(root);
  saveTree({ workspaces: { w: { name: 'Work', owners: [owner], members: [] } }, series: { s: { name: 'Reports', workspace: 'w' } } });
  writeJson('users.json', { [owner]: { role: 'user' } });
  writeJson('capabilities.json', { 'repeat-approval': [owner] });
  writeJson('connections.json', { graph: { type: 'graph' } });
  saveLogin(owner, login);
  ownSeries('s', owner, selected);
  const me = asPerson(owner)!;
  const settings = () => repeatSettings('s', me);
  const add = (draft: object = {}, fields = {}) => repeatSettings('s', me, { op: 'add', revision: settings().revision,
    rule: { ...rule, draft: { ...rule.draft, ...draft }, ...fields } }).rules.at(-1)!.rule;
  const lease = authority('s');
  const start = (label: string) => {
    const inst = createInstance('s', label, owner);
    inst.append('server', 'run', { run: 1, runner: owner, authority: lease });
    return inst;
  };
  const inst = start('First'), sibling = start('Second');
  const review = (op = operation()) => eligibleRepeats(inst, { owner, lease, epoch: lease.epoch, connection: 'graph', operation: op });
  const claim = (id: string, revision: string, op = operation(), which = inst) => claimApiRepeat(which, 1, 'graph', op, id, revision);
  const worker = () => workerRepeats(inst, lease);
  return { root, me, settings, add, inst, sibling, lease, review, claim, worker };
}

test('positive offer, enrollment, credential, deployment and complete owner limits, no prose upgrade', t => {
  const { settings, add, review, worker, inst, lease } = fixture(t, [offer]);
  assert.deepEqual(settings().mailboxes, [{ name: 'graph', offer }]);
  for (const bad of [{ neverSend: false }, { offer: shared }, { report: '' }, { report: 'Two\nreports' }, { report: 'token=synthetic' },
    { zone: 'EST' }, { zone: 'Asia/Nowhere' }, { through: '2027-02-30' }, { through: 'March 12' }, { through: '2027-03-07' }, { through: undefined }, { max: 2 }])
    assert.throws(() => add(bad), { status: 400 });
  for (const bad of [{ action: 'Send' }, { target: 'other' }, { expires: '2099-01-01T00:00:00.000Z' }]) assert.throws(() => add({}, bad), { status: 400 });
  const saved = add();
  assert.equal(saved.expires, '2027-03-16T04:00:00.000Z');
  assert.deepEqual(worker(), [saved]);
  assert.throws(() => repeatSettings('s', asPerson(owner)!, { revision: settings().revision, op: 'edit', id: saved.id,
    rule: { kind: 'connection', name: 'graph', instruction: rule.instruction, action: saved.action, conditions: saved.conditions,
      target: saved.target, expires: saved.expires } }), { status: 400 });
  assert.deepEqual(eligibleRepeats(inst, { owner, lease, epoch: lease.epoch, connection: 'graph' }).rules, []);
  assert.deepEqual(workerRepeats(inst, { ...lease, logins: [shared] }), []);
  for (const trial of ['', 's:*', 'x:' + owner, 's:other@example.test']) {
    process.env.RF_REPEAT_DRAFT_TRIAL = trial;
    assert.deepEqual(worker(), []); assert.deepEqual(review().rules, []); assert.deepEqual(settings().mailboxes, []);
  }
  process.env.RF_REPEAT_DRAFT_TRIAL = `s:${owner}`;
  for (const mode of ['observe', 'shadow']) {
    process.env.RF_EXECPOLICY_MODE = mode;
    assert.deepEqual(worker(), []); assert.deepEqual(review().rules, []); assert.deepEqual(settings().mailboxes, []);
  }
  process.env.RF_EXECPOLICY_MODE = 'enforce';
  for (const changed of [{ account: 'someone@example.test' }, { scopes: undefined }, { scopes: ['Mail.Send'] }, { generation: 'b' }, { expired: true }]) {
    saveLogin(owner, { ...login, ...changed });
    assert.deepEqual(review().rules, []); assert.deepEqual(worker(), []);
  }
  saveLogin(owner, { ...login, scopes: ['MAIL.READWRITE.SHARED', 'mail.readwrite'] });
  assert.deepEqual(worker(), [saved]);
});

test('draft-only evidence and final claim both exclude every unsupported operation', t => {
  const { add, review, claim } = fixture(t), saved = add(), { revision } = review();
  const ok = operation();
  assert.deepEqual(review().rules, [saved]);
  const bad = [
    ...['/v1.0/me/sendMail', '/v1.0/me/messages/id/send', '/v1.0/me/messages/id/microsoft.graph.send', '/v1.0/me/messages/id/reply',
      '/v1.0/me/messages/id/forward', '/v1.0/$batch', '/beta/me/messages', '/v1.0/me/mailFolders/inbox/messages', '/v1.0/me/messages/',
      '/v1.0/users/accounts@example.test/messages'].map(path => operation(path)),
    { ...ok, method: 'PATCH' }, { ...ok, offer: shared }, { ...ok, search: '?$expand=foo' }, { ...ok, host: 'other.test' },
    { ...ok, target: '/v1.0/me/../me/messages' }, { ...ok, target: '/v1.0/me/messages?' }, { ...ok, raw: Buffer.alloc(0) },
    { ...ok, raw: Buffer.from(ok.raw.toString().replace('{', '{"subject":"forged",')) }, { ...ok, body: Buffer.from('{}') },
    ...['content-encoding', 'prefer', 'x-http-method-override', 'x-method-override', 'x_ms_method'].map(k => ({ ...ok, headers: { ...ok.headers, [k]: 'send' } })),
    ...['text/plain', 'application/json; charset=utf-16', 'message/rfc822'].map(v => ({ ...ok, headers: { 'content-type': v } })),
    ...[{ subject: 'other' }, { from: owner }, { toRecipients: [] }, { attachments: [] }, { '@odata.type': 'send' }, { isDraft: false },
      { body: { ...msg.body, contentType: 'HTML' } }, { body: { ...msg.body, more: true } }, ...['', 'password=synthetic', 'a '.repeat(3000)].map(content => ({ body: { ...msg.body, content } }))]
      .map(fields => operation(ok.target, { ...msg, ...fields })),
  ];
  for (const op of bad) {
    assert.deepEqual(review(op).rules, []);
    assert.equal(claim(saved.id, revision, op), false);
  }
  const replaced = operation(ok.target, { ...msg, body: { ...msg.body, content: 'Different totals after the decision' } });
  assert.deepEqual(review(replaced).rules, [saved]);
  assert.equal(claim(saved.id, revision, replaced), false, 'no substitution of another syntactically valid draft after review');
  assert.equal(claim('another', revision), false);
  assert.equal(claim(saved.id, revision), true);
});

test('a weekday report must fit the complete preview, measured in bytes, without rewriting its text', t => {
  const { add, review, claim, settings } = fixture(t), saved = add();
  const report = (content: string) => operation(undefined, { ...msg, body: { ...msg.body, content } });
  const limit = '總 '.repeat(512);
  assert.equal(Buffer.byteLength(limit), 2048);
  const exact = report(limit), before = review(exact);
  assert.deepEqual(before.rules, [saved]);
  for (const text of [limit + '!', '{"total": 10}', 'A' + '\n'.repeat(2047)]) {
    const op = report(text);
    assert.deepEqual(review(op).rules, []);
    assert.equal(claim(saved.id, before.revision, op), false);
    assert.equal(settings().rules[0].attemptUsedOn, undefined);
  }
  assert.equal(claim(saved.id, before.revision, exact), true);
});

test('once per local weekday across interrupted attempts, siblings, restart, edit, Stop and re-add', t => {
  const { root, me, add, settings, inst, sibling, review, worker, claim } = fixture(t);
  const saved = add(), id = saved.id, first = review();
  assert.equal(settings().rules[0].attemptUsedOn, undefined);
  assert.equal(claim(id, first.revision), true);
  assert.equal(settings().rules[0].attemptUsedOn, '2027-03-08');
  assert.equal(claim(id, first.revision, operation(), sibling), false);
  assert.deepEqual(worker(), []);
  const dir = join(seriesDir('s'), 'repeat-attempts'), files = readdirSync(dir);
  assert.equal(files.length, 1); assert.match(files[0], /^[0-9a-f]{64}$/);
  assert.doesNotMatch(readFileSync(join(dir, files[0]), 'utf8'), /Factoring|Synthetic|@/);
  assert.ok(!JSON.stringify(inst.log).includes('Factoring'));
  initSystem(root);
  assert.equal(claim(id, first.revision), false);
  repeatSettings('s', me, { op: 'edit', revision: settings().revision, id, rule: { ...rule, instruction: 'Only the factoring report. Never send.' } });
  assert.deepEqual(worker(), []);
  repeatSettings('s', me, { op: 'stop', revision: settings().revision, id });
  const added = add();
  assert.deepEqual(worker(), []);
  const at = (iso: string) => t.mock.timers.setTime(Date.parse(iso));
  at('2027-03-09T04:59:59Z'); assert.deepEqual(worker(), []);
  at('2027-03-09T05:00:00Z'); const second = review(); assert.deepEqual(second.rules, [added]);
  assert.equal(settings().rules[0].attemptUsedOn, undefined);
  at('2027-03-10T05:00:00Z'); assert.equal(claim(added.id, second.revision), false, 'no approval carried into a different day');
  assert.equal(claim(added.id, review().revision), true);
  at('2027-03-13T05:00:00Z'); assert.deepEqual(review().rules, []); assert.deepEqual(worker(), []);
  at('2027-03-15T03:59:59Z'); assert.deepEqual(review().rules, []);
  at('2027-03-15T04:00:00Z'); const last = review(); assert.deepEqual(last.rules, [added]);
  at('2027-03-16T03:59:59Z'); assert.deepEqual(worker(), [added]);
  at('2027-03-16T04:00:00Z'); assert.deepEqual(worker(), []); assert.equal(claim(added.id, last.revision), false);
});

test('the last check uses the indexed run, and neither an absent reference nor a one-off consumes a repeat', t => {
  const { inst, add, review, claim } = fixture(t);
  const saved = add(), { revision } = review();
  const entries = [...inst.log, ...Array.from({ length: 10000 }, (_, i) => ({ ...inst.log[0], seq: i + 3, op: 'comment' }))];
  let reads = 0;
  Object.defineProperty(inst, 'log', { value: new Proxy(entries, { get(a, k) { reads++; return Reflect.get(a, k); } }) });
  for (const ref of [undefined, 1]) assert.equal(claimApiRepeat(inst, 1, 'graph', operation(), ref, revision), false);
  assert.equal(claimApiRepeat(inst, 2, 'graph', operation(), saved.id, revision), false);
  const built = reads;
  for (let n = 0; n < 30; n++) assert.equal(claim(saved.id, 'superseded'), false);
  assert.ok(reads - built < 300, 'no fresh log scan per dispatch check');
  assert.equal(claim(saved.id, revision), true);
});

test('shared mailbox has its own scope and claim; Stop or edit during judgment wins', t => {
  const { add, me, settings, review, worker, claim } = fixture(t);
  const other = add({ offer: shared }), self = add();
  const op = operation('/v1.0/users/accounts@example.test/messages', msg, shared);
  assert.deepEqual(review(op).rules, [other]);
  assert.deepEqual(review().rules, [self]);
  const before = review(op).revision;
  repeatSettings('s', me, { op: 'edit', revision: settings().revision, id: other.id, rule: { ...rule, draft: other.draft!, instruction: 'Draft for accounts. Never send.' } });
  assert.equal(claim(other.id, before, op), false);
  assert.equal(claim(other.id, review(op).revision, op), true);
  assert.deepEqual(worker(), [self]);
  const seen = review().revision;
  repeatSettings('s', me, { op: 'stop', revision: settings().revision, id: self.id });
  assert.equal(claim(self.id, seen), false);
  saveLogin(owner, { ...login, scopes: ['Mail.ReadWrite'] });
  assert.deepEqual(settings().mailboxes, [{ name: 'graph', offer }]);
});
