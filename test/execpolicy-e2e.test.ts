import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { idp } from './idp.ts';
import { writeFixtureTree } from './owner-fixture.ts';

// End-to-end minimal Stage-1 + ZDR Stage-2 + plain-language approval test:
// Real server.ts (RF_EXECPOLICY_MODE=enforce, RF_EXECPOLICY_DECIDE_MODEL=default -> typesafe/jev-1.14) +
// real sandboxed rf CLI + real POST /api/messages owner signoff + real HTTPS connections.ts proxy!
type Script = { bash: string[]; report: string; saw: string[] };
const scripts: Script[] = [];
const byPrompt = new Map<string, Script>();

const app = join(import.meta.dirname, '..');
const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-e2e-'));
const root = join(tmp, 'data');
const ADMIN = 'admin@demo.test';
const ITEM_A = 'item-q4-pack';
const ITEM_B = 'item-other-file';

let modelAndGraph: ReturnType<typeof createServer>;
let proc: ChildProcess;
let base = '';
let adminCookie = '';
let histInstId = '';
const histScope = { action: 'graph:sendMail', domains: ['partner.test'], workspace: 'w_hist', maxUses: 1 };
const entra = await idp();
const deletedPaths: string[] = [];
const createdDrafts: string[] = [];
const stage2Requests: Array<any> = [];

const textOf = (c: unknown): string => typeof c === 'string'
  ? c
  : (c as { type: string; text?: string; content?: unknown }[]).map(b => b.text ?? (b.content === undefined ? '' : textOf(b.content))).join('');
const isResult = (m: { role: string; content: unknown }) => Array.isArray(m.content) && m.content.some((b: { type: string }) => b.type === 'tool_result');

async function handleModel(req: IncomingMessage, res: ServerResponse) {
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
  const msgs: { role: string; content: unknown }[] = body.messages;
  const at = msgs.findLastIndex(m => m.role === 'user' && !isResult(m));
  const key = textOf(msgs[at].content);
  if (!byPrompt.has(key)) byPrompt.set(key, scripts.shift()!);
  const s = byPrompt.get(key)!;
  const results = msgs.slice(at + 1).filter(isResult).flatMap(m => (m.content as { type: string; content: unknown }[]).filter(b => b.type === 'tool_result'));
  s.saw = results.map(r => textOf(r.content));
  const step = s.bash[results.length];
  const bash = body.tools.find((t: { name: string }) => /bash/i.test(t.name)).name;
  const block = step === undefined
    ? { type: 'text', text: s.report }
    : { type: 'tool_use', id: `toolu_${Date.now()}_${results.length}`, name: bash, input: { command: step } };
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
  send('content_block_delta', { index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 10, cost: 0.01 } });
  send('message_stop', {});
  res.end();
}

const api = (method: string, path: string, body?: object, cookie = adminCookie) =>
  fetch(base + path, { method, headers: { cookie, ...(body && { 'content-type': 'application/json' }) }, body: body ? JSON.stringify(body) : undefined });

async function waitRun(instId: string, n: number) {
  let log: any[] = [];
  for (let i = 0; i < 200 && log.filter(e => e.op === 'done').length < n; i++) {
    await new Promise(ok => setTimeout(ok, 150));
    ({ log } = await (await api('GET', `/api/instances/${instId}`)).json());
  }
  assert.ok(log.filter(e => e.op === 'done').length >= n, `run ${n} did not finish: ${JSON.stringify(log)}`);
  return log;
}

before(async () => {
  modelAndGraph = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/v1/systemone') {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
      stage2Requests.push(body);
      const path = String(body.state?.req?.path ?? '');
      const signed = Array.isArray(body.state?.authority?.signedProposals) ? body.state.authority.signedProposals.map((p: { proposal: string }) => p.proposal).join('\n') : '';
      const allow = (path.includes('/v1.0/me/messages') && String(body.state?.req?.bodyPreview ?? '').includes('DRAFT_MARKER_OK'))
        || (path.includes(ITEM_A) && signed.includes(ITEM_A));
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: body.model,
        answers: {
          verdict: { type: 'choice', choice: allow ? 'allow' : 'deny', probabilities: { allow: allow ? 0.95 : 0.05, deny: allow ? 0.05 : 0.95 }, confidence: 0.9 },
        },
        usage: { input_tokens: 150, output_tokens: 2, cost: 0.00001 },
      }));
    }
    if (req.method === 'POST' && /^\/api\/v1\/(messages|chat\/completions)$/.test(u.pathname)) {
      return void await handleModel(req, res);
    }
    if (u.pathname === '/api/v1/key') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { label: 'sk-or-test', usage: 0, usage_daily: 0, limit: 100, limit_remaining: 100 } }));
    }
    if (req.method === 'GET' && u.pathname.startsWith(`/v1.0/drives/d1/items/${ITEM_A}`)) {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: ITEM_A, parentReference: { driveId: 'd1', id: 'root' } }));
    }
    if (req.method === 'GET' && u.pathname.startsWith(`/v1.0/drives/d1/items/${ITEM_B}`)) {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: ITEM_B, parentReference: { driveId: 'd1', id: 'root' } }));
    }
    if (req.method === 'GET' && u.pathname.startsWith('/v1.0/drives/d1')) {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'd1', driveType: 'documentLibrary', sharePointIds: { siteUrl: 'https://contoso.sharepoint.com/sites/fin', siteId: 's1', webId: 'w1' } }));
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/v1.0/drives/d1/items/')) {
      deletedPaths.push(u.pathname);
      return void res.writeHead(204).end();
    }
    if (req.method === 'POST' && u.pathname === '/v1.0/me/messages') {
      createdDrafts.push(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
      return void res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'draft-1' }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>(ok => modelAndGraph.listen(0, '127.0.0.1', ok));
  const mockUrl = `http://127.0.0.1:${(modelAndGraph.address() as { port: number }).port}`;

  const probe = createServer();
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(probe.address() as { port: number }).port}`;
  await new Promise<void>(ok => probe.close(() => ok()));

  mkdirSync(join(tmp, 'home'), { recursive: true });
  mkdirSync(join(root, '.rf'), { recursive: true });
  writeFixtureTree(root, {
    workspaces: { w_hist: { name: 'Hist', owners: [ADMIN], members: [] } },
    series: { s_hist: { name: 'Legacy', workspace: 'w_hist' } },
  });
  // Legacy .rf/execpolicy-scopes.json with observeAllWrites loads cleanly on server startup
  writeFileSync(join(root, '.rf', 'execpolicy-scopes.json'), JSON.stringify({ observeAllWrites: true }));

  // Seed historical messages.jsonl execpolicy proposal before server starts
  const { initSystem } = await import('../src/system.ts');
  const { createInstance, openStore } = await import('../src/store.ts');
  const { jsonLines, messagesFile, startMessageStore, storedMessage } = await import('../src/message-store.ts');
  const { saveSeriesSettings } = await import('../src/series.ts');
  initSystem(root);
  const histSeriesDir = join(root, 'series', 's_hist');
  mkdirSync(histSeriesDir, { recursive: true });
  saveSeriesSettings(histSeriesDir, {
    version: 1, owner: ADMIN, epoch: 1, since: '2026-11-01T00:00:00Z',
    consent: { by: ADMIN, at: '2026-11-01T00:00:00Z', workspace: 'w_hist', logins: [], autonomous: false },
  });
  startMessageStore(histSeriesDir);
  openStore(root);
  const histInst = createInstance('s_hist', '2026-10', ADMIN);
  histInstId = histInst.id;
  histInst.append('server', 'run', {
    run: 1, runner: ADMIN, initiator: ADMIN,
    authority: { version: 1, owner: ADMIN, epoch: 1, workspace: 'w_hist', logins: [] },
  });
  writeFileSync(messagesFile(histSeriesDir), jsonLines([
    storedMessage(1, { instance: histInstId }, {
      seq: histInst.log.length + 1,
      at: '2026-11-01T00:01:00Z',
      by: 'agent',
      op: 'comment',
      thread: `c${histInst.log.length + 1}`,
      item: null,
      ref: null,
      ask: 'proposal',
      run: 1,
      text: 'Legacy scoped proposal',
      execpolicy: histScope,
    }),
  ]));

  // Point both OpenRouter and Graph upstreams (including graph.ts metadata lookups) at our local stand-in!
  const preload = [
    `import { upstreams } from ${JSON.stringify(pathToFileURL(join(app, 'src', 'connections.ts')).href)};`,
    `import { endpoints } from ${JSON.stringify(pathToFileURL(join(app, 'src', 'connections/graph.ts')).href)};`,
    `upstreams['openrouter.ai'] = upstreams['graph.microsoft.com'] = endpoints.graph = ${JSON.stringify(mockUrl)};`,
  ].join(' ');

  proc = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, join(app, 'src', 'server.ts'), root, new URL(base).port], {
    env: {
      ...process.env,
      HOME: join(tmp, 'home'),
      RF_SCRATCH: join(tmp, 'scratch'),
      OPENROUTER_API_KEY: 'stand-in-key',
      RF_EXECPOLICY_MODE: 'enforce',
      RF_EXECPOLICY_DECIDE_MODEL: 'default',
      RF_M365_SCOPES: 'Mail.Read Mail.ReadWrite Mail.Send Files.Read.All Files.ReadWrite.All Sites.Read.All',
      RF_ADMINS: ADMIN,
      RF_WAKE_TICK_MS: '500',
      ...entra.env(base),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((ok, fail) => {
    proc.stdout!.on('data', d => String(d).includes('rollforward on') && ok());
    proc.on('exit', code => fail(new Error(`server exited with ${code}`)));
  });

  const signIn = await entra.signIn(base, ADMIN);
  adminCookie = signIn.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];

  // Configure graph connection + m365 login offers directly in the server's data root
  const { saveLogin } = await import('../src/logins.ts');
  const { keepSignIn } = await import('../src/entra.ts');
  keepSignIn(ADMIN, entra.refresh(ADMIN));
  saveLogin(ADMIN, {
    id: 'm365', kind: 'm365', name: 'Microsoft 365', since: '2026-11-01T00:00:00Z',
    offers: [
      { id: `m365:mail:${ADMIN}`, name: `Mailbox ${ADMIN}` },
      { id: `m365:item:d1/${ITEM_A}`, name: 'File A' },
      { id: `m365:item:d1/${ITEM_B}`, name: 'File B' },
    ],
  }, entra.refresh(ADMIN));
  assert.equal((await api('PUT', '/connections/graph', { type: 'graph' })).status, 200);
});

after(async () => {
  if (proc && proc.exitCode === null) {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
  }
  modelAndGraph?.close();
  entra.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

test('end-to-end minimal Stage 1 + ZDR Stage-2 (bodyPreview + signedProposals) + legacy scope rejection', async () => {
  const ws = await (await api('POST', '/api/workspaces', { name: 'Finance', owners: [ADMIN], members: [] })).json();
  const ser = await (await api('POST', '/api/series', {
    workspace: ws.id,
    name: 'Cleanup',
    logins: [`m365:mail:${ADMIN}`, `m365:item:d1/${ITEM_A}`, `m365:item:d1/${ITEM_B}`],
    autonomous: false,
  })).json();

  // Run 1: `--scope` fails locally in rf CLI, and agent proposes in plain language
  const run1: Script = {
    bash: [
      `rf comment . --propose --scope '{"action":"graph:file_delete","target":"/v1.0/drives/d1/items/${ITEM_A}"}' "Scoped attempt" 2>&1; echo "SCOPE_EXIT=$?"`,
      `rf comment . --propose "Approve deleting File A (${ITEM_A})"`,
    ],
    report: 'Proposed deleting File A in plain language.',
    saw: [],
  };
  scripts.push(run1);

  const inst = await (await api('POST', `/api/series/${ser.id}`, { label: '2026-11' })).json();
  // Server rejects HTTP POST /api/messages with structured execpolicy field (HTTP 400)
  const badScopeApi = await api('POST', '/api/messages', {
    instance: inst.id,
    text: 'Direct API scope attempt',
    execpolicy: { action: 'graph:file_delete', target: `/v1.0/drives/d1/items/${ITEM_A}` },
  });
  assert.equal(badScopeApi.status, 400);
  assert.match(await badScopeApi.text(), /structured execpolicy scopes are no longer used; propose actions in plain language/);

  assert.equal((await api('POST', '/api/messages', { instance: inst.id, text: 'Propose deleting File A.' })).status, 200);
  const log1 = await waitRun(inst.id, 1);

  assert.match(run1.saw[0] ?? '', /SCOPE_EXIT=1/, 'rf CLI rejects removed --scope flag');
  assert.match(run1.saw[1] ?? '', /^proposed c\d+/, 'plain-language proposal accepted via rf CLI');
  const prop = log1.find(e => e.op === 'comment' && e.ask === 'proposal');
  assert.ok(prop && !prop.execpolicy, 'plain-language proposal has no structured execpolicy');
  const qualification = 'Only that file; leave all others in place.';
  assert.equal((await api('POST', '/api/messages', { instance: inst.id, thread: `c${prop.seq}`, text: qualification, quiet: true })).status, 200);

  // Run 2 (triggered by owner signoff!):
  // 1. DELETE File B (not in signed proposal) -> 403 write_escalate (Stage 2 deny)!
  // 2. DELETE File A (in signedProposals) -> 204!
  // 3. POST draft with duplicate JSON keys -> 403 write_duplicate_json_keys (Stage 1 deny, zero Stage-2 calls)!
  // 4. POST draft with clean JSON + DRAFT_MARKER_OK + recipient + secret token + cookie -> 201, Stage 2 sees scrubbed bodyPreview over ZDR, log.jsonl NEVER stores bodyPreview or secret!
  const draftSecret = 'sk-proj-e2esecret998877665544332211';
  const draftCookie = 'sid=e2e-cookie-secret-7766';
  const draftPayload = JSON.stringify({
    subject: 'DRAFT_MARKER_OK',
    toRecipients: [{ emailAddress: { address: 'cfo@partner.test' } }],
    cookie: draftCookie,
    body: { content: `use ${draftSecret}` },
  });
  const run2: Script = {
    bash: [
      `curl -s -o /tmp/b.out -w "%{http_code}" -X DELETE "https://graph.microsoft.com/v1.0/drives/d1/items/${ITEM_B}"; echo ""; cat /tmp/b.out`,
      `curl -s -o /tmp/a1.out -w "%{http_code}" -X DELETE "https://graph.microsoft.com/v1.0/drives/d1/items/${ITEM_A}"`,
      `curl -s -o /tmp/dup.out -w "%{http_code}" -X POST -H "content-type: application/json" -d '{"subject":"a","subject":"b"}' "https://graph.microsoft.com/v1.0/me/messages"; echo ""; cat /tmp/dup.out`,
      `curl -s -o /tmp/draft.out -w "%{http_code}" -X POST -H "content-type: application/json" -d '${draftPayload}' "https://graph.microsoft.com/v1.0/me/messages"`,
    ],
    report: 'Done.',
    saw: [],
  };
  scripts.push(run2);

  const approveRes = await api('POST', '/api/messages', { instance: inst.id, id: `c${prop.seq}`, how: 'approve', text: 'Approved File A delete' });
  assert.equal(approveRes.status, 200);
  const log2 = await waitRun(inst.id, 2);
  const signoffEntry = log2.find(e => e.op === 'signoff' && e.on === prop.seq);
  assert.ok(signoffEntry?.commit);
  const commitMsg = execFileSync('git', ['show', '-s', '--format=%B', signoffEntry.commit], {
    cwd: join(root, 'series', ser.id, 'content', '2026-11'),
    encoding: 'utf8',
  });
  assert.doesNotMatch(commitMsg, /ExecPolicy-Scope:/);

  assert.match(run2.saw[0] ?? '', /^403\b[\s\S]*"ruleId":"write_escalate"/, 'File B denied by Stage 2');
  assert.match(run2.saw[1] ?? '', /^204\b/, 'File A allowed via owner-signed proposal + Stage 2');
  assert.match(run2.saw[2] ?? '', /^403\b[\s\S]*"ruleId":"write_duplicate_json_keys"/, 'duplicate JSON keys blocked by Stage 1 before Stage 2');
  assert.match(run2.saw[3] ?? '', /^201\b/, 'clean draft allowed via Stage 2 with bodyPreview');

  assert.deepEqual(deletedPaths, [`/v1.0/drives/d1/items/${ITEM_A}`]);
  assert.equal(createdDrafts.length, 1);

  // Verify Stage 2 used DEFAULT_DECIDE_MODEL (google/gemini-decision-2), mandatory ZDR, and received scrubbed bodyPreview (never raw secret)
  assert.equal(stage2Requests.length, 3, 'Stage 1 duplicate-key deny did NOT hit Stage 2');
  for (const req of stage2Requests) {
    assert.equal(req.model, 'google/gemini-decision-2');
    assert.deepEqual(req.provider, { data_collection: 'deny', zdr: true });
    assert.equal(req.state.ruleId, 'write_escalate');
    assert.deepEqual(req.state.authority.ownerReplies.map(({ inReplyTo, text }: any) => ({ inReplyTo, text })), [{ inReplyTo: prop.seq, text: qualification }]);
    assert.deepEqual(req.state.authority.contextOnly, [{ seq: prop.seq, kind: 'proposal', text: prop.text }]);
    assert.equal(req.state.authority.signedProposals.length, 1, 'reply and quoted proposal do not mint approvals');
  }
  const draftReq = stage2Requests.at(-1)!;
  assert.match(String(draftReq.state.req.bodyPreview ?? ''), /DRAFT_MARKER_OK/);
  assert.match(String(draftReq.state.req.bodyPreview ?? ''), /cfo@partner\.test/, 'bodyPreview preserves non-secret recipient for Stage 2');
  assert.equal(String(draftReq.state.req.bodyPreview ?? '').includes(draftSecret), false, 'bodyPreview must scrub secrets');
  assert.equal(String(draftReq.state.req.bodyPreview ?? '').includes(draftCookie), false, 'bodyPreview must scrub cookies');

  // Verify bodyPreview, body content, and raw secrets NEVER touch log.jsonl on disk!
  const instLogRaw = readFileSync(join(root, 'series', ser.id, 'content', '2026-11', 'log.jsonl'), 'utf8');
  assert.equal(instLogRaw.includes('bodyPreview'), false, 'bodyPreview must NEVER be persisted to log.jsonl');
  assert.equal(instLogRaw.includes('DRAFT_MARKER_OK'), false, 'body preview content must NEVER be persisted to log.jsonl');
  assert.equal(instLogRaw.includes('cfo@partner.test'), false, 'recipient email must NEVER be persisted to log.jsonl');
  assert.equal(instLogRaw.includes(draftSecret), false, 'raw secret must NEVER be persisted to log.jsonl');
  assert.equal(instLogRaw.includes(draftCookie), false, 'raw cookie must NEVER be persisted to log.jsonl');
  assert.doesNotMatch(JSON.stringify(log2.filter(e => ['call', 'send', 'verdict'].includes(e.op))), /Only that file|contextOnly|ownerReplies/);

  // Historical messages.jsonl execpolicy proposal remains readable/displayable via API
  const histRes = await api('GET', `/api/instances/${histInstId}`);
  assert.equal(histRes.status, 200);
  const histData = await histRes.json();
  const histProp = histData.log.find((e: any) => e.op === 'comment' && e.ask === 'proposal');
  assert.deepEqual(histProp?.execpolicy, histScope, 'historical messages.jsonl execpolicy comment remains readable via API');
});
