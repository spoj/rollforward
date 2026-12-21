import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Locator } from 'playwright';
import { idp } from './idp.ts';
import { migrateFixtureMessages, writeLegacyFixtureTree } from './owner-fixture.ts';

const owner = 'owner@example.test', named = 'reviewer@example.test', at = '2026-12-01T00:00:00.000Z';
const stamp = { authorityOwner: owner, authorityEpoch: 1 };
const restriction = 'Save this version only. Do not submit or repeat it.';
const sendRestriction = 'Send this statement only. Do not send it to anyone else.';
const recordWarning = 'Until the owner saves Series credentials, approving closes this proposal for the record. It won’t authorize the agent now or later.';
const recorded = 'Approval recorded only';
const plain = [
  'Save the [finished statement](working/statement.md) in the review folder.',
  ...Array.from({ length: 16 }, (_, n) => `Line ${n + 1}: reconcile totals against the signed statement before saving the checked version.`),
  restriction,
].join('\n\n');
const table = [
  'Send the [finished statement](working/statement.md) to accounts@example.test.', '',
  '| Order reference | Amount |', '| --- | --- |',
  ...Array.from({ length: 15 }, (_, n) => `| ORDER-${'A'.repeat(42)}-${n + 1} | ${100 + n} USD |`), '',
  sendRestriction,
].join('\n');

async function checkFull(post: Locator, ending = restriction) {
  const body = post.locator(':scope > .pb'), approve = post.locator(':scope > .pa [data-act=approve]');
  await approve.waitFor();
  assert.ok((await body.innerText()).endsWith(ending), 'the last restriction is present');
  assert.equal(await post.locator(':scope > [data-act=more], :scope > .pb.long').count(), 0);
  assert.equal(await post.locator(':scope > .reply[data-mode=reply]').count(), 0, 'a proposal never offers Reply');
  assert.equal(await body.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).maskImage === 'none'), true);
  const bodyBox = (await body.boundingBox())!;
  assert.ok((await approve.boundingBox())!.y >= bodyBox.y + bodyBox.height, 'Approve is below the whole body');
  return approve;
}

test('the owner and a named approver review complete proposals before deciding, with and without consent', { timeout: 60_000 }, async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-proposals-page-')), root = join(tmp, 'data'), dir = join(root, 'instances', 'i1');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(root, '.rf'), { recursive: true });
  mkdirSync(join(root, 'series', 's1'), { recursive: true });
  mkdirSync(join(dir, 'working'), { recursive: true });
  writeLegacyFixtureTree(root, { workspaces: { w1: { name: 'Finance', owners: [owner], members: [named] } }, series: { s1: { name: 'Statements', workspace: 'w1' } } });
  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify({ [owner]: { role: 'user' }, [named]: { role: 'user' } }));
  writeFileSync(join(root, 'series', 's1', 'series.json'), JSON.stringify({ version: 1, owner, epoch: 1, since: at }));
  writeFileSync(join(dir, 'instance.json'), JSON.stringify({ series: 's1', label: 'December' }));
  writeFileSync(join(dir, 'screen.json'), JSON.stringify({ rev: 1, status: 'open', items: [] }));
  writeFileSync(join(dir, 'working', 'statement.md'), '# Final statement\nTotal: 234 USD.\n');
  const log = [
    { by: owner, op: 'create' },
    { by: 'agent', op: 'comment', thread: 'c2', text: 'The checks are finished.' },
    { by: 'agent', op: 'comment', thread: 'c2', parent: 2, text: plain, ask: 'proposal', ...stamp },
    { by: 'agent', op: 'comment', thread: 'c4', text: table, ask: 'proposal', to: named, ...stamp },
    { by: 'agent', op: 'comment', thread: 'c5', text: plain, ask: true },
    { by: 'agent', op: 'comment', thread: 'c6', text: plain, ask: 'proposal', ...stamp },
    { by: owner, op: 'reject', thread: 'c6', on: 6, text: 'Superseded.' },
    { by: 'agent', op: 'comment', thread: 'c8', text: 'File the previous statement.', ask: true },
    { by: owner, op: 'signoff', thread: 'c8', on: 8, commit: 'a'.repeat(40) },
  ];
  writeFileSync(join(dir, 'log.jsonl'), log.map((e, n) => JSON.stringify({ seq: n + 1, at, ...e }) + '\n').join(''));
  migrateFixtureMessages(root);

  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(ok => probe.close(() => ok()));
  const origin = `http://127.0.0.1:${port}`, entra = await idp();
  const proc = spawn(process.execPath, ['src/server.ts', root, String(port)], {
    env: { PATH: process.env.PATH, HOME: tmp, LANG: 'C.UTF-8', ...entra.env(origin), RF_AGENT_ROOT: process.env.RF_AGENT_ROOT, RF_ADMINS: 'admin@example.test', RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_SCRATCH: join(tmp, 'scratch') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await new Promise<void>((ok, fail) => {
      proc.stdout.on('data', d => String(d).includes('rollforward on') && ok());
      proc.once('exit', code => fail(new Error(`server exited ${code}`)));
    });
    browser = await chromium.launch();
    const open = async (email: string, mobile = false) => {
      const page = await browser!.newPage({ ...(mobile && { viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true }) });
      entra.who.as = email;
      await page.goto(`${origin}/auth/login`);
      await page.waitForSelector('#sidefoot [data-act=logins]', { state: 'attached' });
      await page.goto(`${origin}/#/i1`);
      await page.waitForSelector('#bar h1 .t:text-is("December")');
      return page;
    };
    const desktop = await open(owner);
    const ownerPost = desktop.locator('#conv .post[data-seq="3"]');
    const directApprove = await checkFull(ownerPost);
    const warning = ownerPost.getByText(recordWarning, { exact: true });
    assert.equal(await warning.isVisible(), true, 'the record-only warning is visible before approving');
    const warningId = await warning.getAttribute('id');
    assert.ok(warningId);
    assert.equal(await directApprove.getAttribute('aria-describedby'), warningId);
    await checkFull(desktop.locator('#conv .post[data-seq="5"]'));
    const history = desktop.locator('#conv .post[data-seq="6"]');
    assert.equal(await history.locator(':scope > [data-act=more]').count(), 1, 'history still uses More');
    assert.equal(await history.locator(':scope > .pa').count(), 0);
    await desktop.locator('#conv .post[data-seq="2"] > .fold').click();
    assert.equal(await ownerPost.count(), 0, 'collapsing the parent hides the proposal and all its actions');
    await desktop.locator('#tree [data-act=waiting]').click();
    const inbox = desktop.locator('#pv .wt-proposal[data-seq="3"]');
    assert.equal(await inbox.locator('[data-act=approve], [data-mode=approve]').count(), 0);
    await inbox.getByRole('link').click();
    await ownerPost.locator(':scope > .pb a[data-act=preview]').click();
    await desktop.waitForSelector('#pv[open] .pvh b:text-is("statement.md")');
    await desktop.keyboard.press('Escape');
    await desktop.locator('#log').getByRole('button', { name: 'Timeline' }).click();
    await checkFull(ownerPost);
    await ownerPost.locator(':scope > .pa [data-mode=approve]').click();
    const approveWithNote = ownerPost.locator(':scope > .reply[data-mode=approve] [data-act=approve-note]');
    assert.equal(await warning.isVisible(), true, 'the warning remains visible with the approval note open');
    assert.equal(await approveWithNote.getAttribute('aria-describedby'), warningId);
    await ownerPost.locator(':scope > .reply[data-mode=approve] textarea').fill('Filed for the record.');
    await desktop.route('**/api/messages', async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      // Save consent after the sign-off was written, before the page refreshes after the POST.
      const saved = await desktop.request.put(`${origin}/api/series/s1/credentials`, { data: { logins: [], autonomous: false } });
      assert.equal(saved.status(), 200);
      assert.equal((await saved.json()).epoch, 1);
      await route.fulfill({ response });
    }, { times: 1 });
    await approveWithNote.click();
    await desktop.locator(`#toasts .toast:text-is("${recorded}")`).waitFor();
    const historicalDecision = desktop.locator(`#conv .post > .pb:text-is("${recorded}: Filed for the record.")`);
    await historicalDecision.waitFor();
    await desktop.reload();
    await historicalDecision.waitFor();
    await desktop.locator('#conv .post[data-seq="9"] > .pb:text-is("Approved")').waitFor();
    assert.equal(await desktop.getByText(recordWarning, { exact: true }).count(), 0, 'no warning on proposals still open after saving consent');
    await desktop.locator('#log').getByRole('button', { name: 'Audit' }).click();
    await desktop.locator('#audit').getByText(/recorded approval only for c3/).waitFor();
    await desktop.locator('#audit').getByText(/approved c8/).waitFor();

    const phone = await open(named, true);
    assert.equal(await phone.locator('#log.open').count(), 0);
    assert.equal(await phone.locator('#needs [data-mode=approve], #needs [data-act=approve]').count(), 0);
    await phone.locator('#needs').getByRole('button', { name: 'Review proposal' }).tap();
    const namedPost = phone.locator('#conv .post[data-seq="4"]');
    const approve = await checkFull(namedPost, sendRestriction);
    assert.equal(await namedPost.locator('.md-table tr').count(), 16, 'no table rows lost');
    assert.equal(await namedPost.locator('.md-table').evaluate(el => el.scrollWidth > el.clientWidth), true, 'the wide table scrolls locally');
    assert.equal(await phone.locator('#log').evaluate(el => el.scrollWidth === el.clientWidth), true, 'the panel does not scroll sideways');
    assert.equal(await namedPost.evaluate(el => {
      const header = document.querySelector('#lh')!.getBoundingClientRect();
      const top = el.getBoundingClientRect().top;
      return top >= header.bottom && top < header.bottom + 40;
    }), true, 'review on a phone starts at the top of the proposal, not the decision');
    assert.equal(await phone.locator('#conv .post[data-seq="5"] > .pa, #conv .post[data-seq="4"] [data-act=ask-dismiss]').count(), 0, 'no decisions on the owner-only ask and no quiet dismiss');
    await approve.tap();
    await phone.locator('#toasts .toast:text-is("Approved")').waitFor();
    await namedPost.locator('.kids .post > .pb:text-is("Approved")').waitFor();
    assert.equal(await namedPost.locator(':scope > .pa').count(), 0);
    const detail = await (await phone.request.get(`${origin}/api/instances/i1`)).json();
    assert.deepEqual(detail.log.filter(e => e.op === 'signoff').map(e => [e.on, e.by, e.authorityOwner, e.authorityEpoch]),
      [[8, owner, undefined, undefined], [3, owner, owner, undefined], [4, named, owner, 1]]);
    assert.deepEqual(detail.waiting, [{ who: owner, seq: 5 }], 'each decision settled only its own proposal');
  } finally {
    await browser?.close();
    entra.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill('SIGKILL');
      await exited;
    }
  }
});
