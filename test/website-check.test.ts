import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, rfDir, writeJson } from '../src/system.ts';
import type { Instance } from '../src/store.ts';
import type { Trace } from '../src/logins.ts';

const root = mkdtempSync(join(tmpdir(), 'rf-website-check-')), email = 'alice@company.test';
const profile = { what: 'A business portal.', category: 'vendor', risk: 'low', flags: [] };
let mode = 'normal', exaDown = false, blockFailure = false, blocked = new Set<string>(), serial = 0;
let log: Record<string, unknown>[] = [], state: unknown = { cookies: [], origins: [] };
let logStatus = 200, deleteStatus = 200, logGate: Promise<void> | undefined, onLog: (() => void) | undefined;
let release: (() => void) | undefined, modelSeen: (() => void) | undefined, gate: Promise<void> | undefined;
const openings: any[] = [], models: any[] = [], searches: any[] = [], blockQueries: string[][] = [], deleted: string[] = [];
const service = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://service');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/blocked') {
    blockQueries.push(url.searchParams.getAll('host'));
    if (blockFailure) return void res.writeHead(503).end('{"error":"blocklists not loaded yet"}');
    return void res.end(JSON.stringify(Object.fromEntries(url.searchParams.getAll('host').map(h => [h, blocked.has(h)]))));
  }
  if (url.pathname === '/search') {
    if (exaDown) return void res.writeHead(402).end('{}');
    searches.push({ body: JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString()), key: req.headers['x-api-key'] });
    return void res.end(JSON.stringify({ results: [{ title: 'Business sign-on', url: 'https://public.test/info', highlights: ['An identity provider.'] }], ...(mode !== 'no-cost' && { costDollars: { total: 0.005 } }) }));
  }
  if (url.pathname === '/api/v1/chat/completions') {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString());
    models.push(body);
    modelSeen?.();
    await gate;
    if (mode === 'fail') return void res.writeHead(500).end('{}');
    const toolCount = body.messages.filter((m: any) => m.role === 'tool').length;
    if ((['search', 'internal'].includes(mode) && !toolCount) || (mode === 'five' && toolCount < 5) || mode === 'limit') {
      const queries = mode === 'internal' ? ['ERP.company.test operator', 'auth.vendor.test identity'] : Array.from({ length: mode === 'limit' ? 6 : 1 }, (_, i) => `auth.vendor.test identity ${i}`);
      return void res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: queries.map((query, i) => ({ id: `search-${i}`, type: 'function', function: { name: 'search', arguments: JSON.stringify({ query }) } })) } }], ...(mode !== 'no-cost' && { usage: { cost: 0.003 } }) }));
    }
    const evidence = JSON.parse(body.messages[1].content);
    const hosts = Object.fromEntries(evidence.unchecked.filter((h: string) => mode !== 'partial' || !h.startsWith('later.')).map((h: string) => [h, { verdict: h.startsWith('metrics.') ? 'refused' : h.startsWith('upload.') ? 'high' : 'pass', why: 'Its role was checked.' }]));
    return void res.end(JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({ profile, hosts })}\n\`\`\`` } }], ...(mode !== 'no-cost' && { usage: { cost: 0.003 } }) }));
  }
  if (req.method === 'GET' && url.pathname === '/capabilities') return void res.end(JSON.stringify({ version: '0.3.1', auditV2: 2, seal: true, activity: true }));
  if (req.method === 'POST' && url.pathname === '/sessions') {
    openings.push(JSON.parse(Buffer.concat(await Array.fromAsync(req as AsyncIterable<Buffer>)).toString()));
    const id = `b${++serial}`;
    return void res.writeHead(201).end(JSON.stringify({ id, seal: `/sessions/${id}/seal`, logV2: `/sessions/${id}/log`, cdpLog: `/sessions/${id}/cdp-log` }));
  }
  if (req.method === 'POST' && url.pathname.endsWith('/seal')) {
    return void res.end(JSON.stringify({ sealed: true, state, logCursor: log.length, cdpCursor: 0, shotCursor: 0, gaps: { droppedGets: 0, droppedCdp: 0, droppedShots: 0, refusedFull: 0 } }));
  }
  if (req.method === 'DELETE') {
    deleted.push(url.pathname);
    if (deleteStatus !== 200) return void res.writeHead(deleteStatus).end('{"error":"session gone"}');
    return void res.end(url.searchParams.get('sealed') === '1' ? JSON.stringify({ deleted: true }) : JSON.stringify({ state, log }));
  }
  if (url.pathname.endsWith('/log')) {
    onLog?.();
    if (logGate) await logGate;
    if (logStatus !== 200) return void res.writeHead(logStatus).end('{"error":"session gone"}');
    if (url.searchParams.has('after')) {
      const after = Number(url.searchParams.get('after') ?? '0');
      const entries = log.map((e, i) => ({ n: i + 1, ...e })).filter(e => e.n > after);
      return void res.end(JSON.stringify({ oldestCursor: log.length ? 1 : 0, nextCursor: log.length, hasMore: false, dropped: 0, entries }));
    }
    return void res.end(JSON.stringify(log));
  }
  if (url.pathname.endsWith('/page')) return void res.end(JSON.stringify({ url: 'https://erp.company.test/', password: false }));
  res.end('{}');
});
await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
Object.assign(process.env, { RF_BROWSER_URL: base, RF_BROWSER_KEY: 'browser-key', RF_PUBLIC_URL: 'https://rf.company.test' });
const { Browsers, addSite, allowHost, changeWebsite, checkWebsite, endSignIn, isSignIn, isCheckingWebsite, keepAlive, removeHost, setSite, startSignIn, websitesOf } = await import('../src/browsers.ts');
const { checkHost, setLetIn, upstreams } = await import('../src/connections.ts');
const { logins, saveLogin, secret } = await import('../src/logins.ts');
Object.assign(upstreams, { 'openrouter.ai': base, 'api.exa.ai': base });
initSystem(root);
after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  mode = 'normal'; exaDown = false; blockFailure = false; blocked = new Set(); gate = undefined; modelSeen = undefined; release = undefined;
  log = []; state = { cookies: [], origins: [] };
  openings.length = models.length = searches.length = blockQueries.length = deleted.length = 0;
  Object.assign(process.env, { OPENROUTER_API_KEY: 'server-key', EXA_API_KEY: 'exa-key' });
  delete process.env.RF_SIGNIN_S;
  writeJson('connections.json', { m365: { type: 'graph' }, db: { type: 'databricks' } });
  writeJson('internal.json', {});
  writeJson('profiles.json', {});
});
const site = async (name: string, change: object = {}) => {
  await addSite(email, name, 'https://erp.company.test/sign-in?app=erp');
  changeWebsite(email, name, change);
};
const trace = (...hosts: string[]): Trace => ({ requests: Object.fromEntries(hosts.map(h => [h, { 200: 1 }])), blocked: [], seconds: 20 });

test('open sign-ins are short, exclude own and connection hosts, and list only admin exact internal hosts', async () => {
  await site('open', { hosts: ['10.1.2.3', '*.internal.test'] });
  setLetIn(['10.1.2.3', '10.9.8.7', '*.internal.test'], 'admin@company.test', true);
  const id = await startSignIn(email, 'open', '');
  const opened = openings.at(-1);
  assert.deepEqual(opened.site.hosts, ['10.1.2.3']);
  assert.equal(opened.site.open, true);
  assert.equal(opened.site.public, undefined);
  assert.equal(opened.ttl_s, 600);
  for (const host of ['rf.company.test', '127.0.0.1', 'graph.microsoft.com', '*.azuredatabricks.net']) assert.ok(opened.site.except.includes(host), host);
  assert.equal(opened.site.hosts.includes('erp.company.test'), false);
  await endSignIn(email, id, false);
  process.env.RF_SIGNIN_S = '12';
  const next = await startSignIn(email, 'open', '');
  assert.equal(openings.at(-1).ttl_s, 12);
  await endSignIn(email, next, false);
  for (const h of ['rf.company.test', 'graph.microsoft.com', '*.company.test']) await assert.rejects(checkHost(h, true), /no website reaches it/);
});

test('one shared conversation searches with Exa and persists profile and rule/model host verdicts', async () => {
  await site('rules');
  mode = 'search';
  blocked.add('bad.company.test');
  blocked.add('10.2.3.5');
  const evidence = trace('cdn.company.test', 'bad.company.test', '10.2.3.4', '10.2.3.5', 'auth.vendor.test', 'metrics.vendor.test', 'upload.vendor.test', 'graph.microsoft.com');
  evidence.kinds = { 'auth.vendor.test': { dest: ['document'], from: ['erp.company.test'] } };
  assert.deepEqual(await checkWebsite(email, 'rules', evidence), profile);
  assert.equal(models.length, 2);
  assert.equal(searches.length, 1);
  assert.equal(searches[0].key, 'exa-key');
  assert.equal(models[0].provider.data_collection, 'deny');
  assert.equal(models[1].messages.at(-1).role, 'tool');
  assert.equal(models[1].messages.at(-2).tool_calls[0].id, models[1].messages.at(-1).tool_call_id);
  const w = websitesOf(email).rules;
  assert.deepEqual(w.profile, profile);
  assert.equal(w.checks!['cdn.company.test'].verdict, 'pass');
  assert.equal(w.checks!['bad.company.test'].verdict, 'refused');
  assert.equal(w.checks!['10.2.3.4'].verdict, 'internal');
  assert.equal(w.checks!['10.2.3.5'].verdict, 'refused');
  assert.equal(w.checks!['graph.microsoft.com'].verdict, 'refused');
  assert.equal(w.checks!['metrics.vendor.test'].verdict, 'refused');
  assert.equal(w.checks!['upload.vendor.test'].verdict, 'high');
  assert.deepEqual(w.hosts.sort(), ['auth.vendor.test', 'cdn.company.test']);
  const input = JSON.parse(models[0].messages[1].content);
  assert.deepEqual(input.evidence, evidence);
  assert.equal(JSON.stringify(input).includes('private'), false);
  const acts = readFileSync(join(rfDir(), 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const checked = acts.findLast(a => a.op === 'website-check' && a.site === 'rules');
  assert.deepEqual([checked.by, checked.evidence, checked.queries, checked.profile, checked.checks], ['server', evidence, [searches[0].body.query], profile, w.checks]);
  await checkWebsite(email, 'rules', evidence);
  assert.equal(models.length, 2, 'a successful profile and completed verdicts are cached');
});

test('only an exact starting host with passing host checks can skip the model', async () => {
  const curated = { what: 'Curated business portal.', category: 'company', risk: 'medium' };
  const record = { ...curated, by: email, at: '2026-11-20T00:00:00.000Z' };
  const evidence = trace('erp.company.test', 'cdn.erp.company.test');
  const login = (requests: Trace) => saveLogin(email, { id: 'web:curated', kind: 'website', name: 'curated', since: '', offers: [], trace: requests });
  await site('not-curated');
  writeJson('profiles.json', { 'company.test': record, 'cdn.erp.company.test': record });
  assert.deepEqual(await checkWebsite(email, 'not-curated', evidence), profile, 'neither the parent nor a dependency matches');
  assert.equal(models.length, 1);

  await site('curated');
  login(evidence);
  writeJson('profiles.json', { 'erp.company.test': record, 'upload.vendor.test': record });
  assert.deepEqual(await checkWebsite(email, 'curated'), { ...curated, flags: [], curated: true });
  assert.equal(models.length, 1);
  assert.deepEqual(blockQueries.at(-1), ['erp.company.test', 'cdn.erp.company.test']);

  const redirected = trace('erp.company.test', 'upload.vendor.test');
  redirected.kinds = { 'upload.vendor.test': { dest: ['document'], from: ['erp.company.test'] } };
  redirected.blocked = ['static.vendor.test'];
  login(redirected);
  mode = 'fail';
  assert.deepEqual(await checkWebsite(email, 'curated'), { error: 'OpenRouter answered 500' });
  mode = 'normal';
  assert.deepEqual(await checkWebsite(email, 'curated'), profile);
  assert.deepEqual(JSON.parse(models.at(-1).messages[1].content).unchecked, ['upload.vendor.test', 'static.vendor.test']);
  assert.equal(websitesOf(email).curated.checks!['upload.vendor.test'].verdict, 'high');
  assert.ok(!websitesOf(email).curated.hosts.includes('upload.vendor.test'));
  assert.equal(models.length, 3);
  assert.deepEqual(await checkWebsite(email, 'curated'), profile, 'a rejected redirect does not qualify for curation');
  assert.deepEqual(await checkWebsite(email, 'curated', evidence), profile, 'another trace does not hide the saved redirect');
});

test('a curated starting host still goes through the browser blocklist', async () => {
  await site('curated-blocked');
  writeJson('profiles.json', { 'erp.company.test': { what: 'Curated portal.', category: 'company', risk: 'low' } });
  blocked.add('erp.company.test');
  assert.deepEqual(await checkWebsite(email, 'curated-blocked'), profile);
  assert.equal(models.length, 1);
  assert.equal(websitesOf(email)['curated-blocked'].checks!['erp.company.test'].verdict, 'refused');
});

test('only an Exa-backed check tells the model to search', async () => {
  await site('with-exa');
  await checkWebsite(email, 'with-exa');
  assert.match(models[0].messages[0].content, /Search to establish/);
  assert.equal(models[0].tools[0].function.name, 'search');

  delete process.env.EXA_API_KEY;
  await site('without-exa');
  await checkWebsite(email, 'without-exa');
  assert.doesNotMatch(models[1].messages[0].content, /search/i);
  assert.equal(models[1].tools, undefined);
  assert.equal(models[1].tool_choice, undefined);
});

test('a search naming an internal host never reaches Exa, and still counts towards the five', async () => {
  await site('intranet');
  setLetIn(['erp.company.test'], 'admin@company.test', true);
  mode = 'internal';
  await checkWebsite(email, 'intranet', trace('erp.company.test', 'auth.vendor.test'));
  assert.deepEqual(searches.map(s => s.body.query), ['auth.vendor.test identity']);
  assert.match(models[1].messages.find((m: any) => m.tool_call_id === 'search-0').content, /not public search targets/);
  const acts = readFileSync(join(rfDir(), 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(acts.findLast(a => a.op === 'website-check' && a.site === 'intranet').queries, ['ERP.company.test operator', 'auth.vendor.test identity']);
});

test('model and blocklist failures store only profile.error; unchecked hosts can be retried', async () => {
  await site('retry');
  mode = 'fail';
  const evidence = trace('cdn.erp.company.test', 'auth.vendor.test');
  assert.deepEqual(await checkWebsite(email, 'retry', evidence), { error: 'OpenRouter answered 500' });
  assert.equal(websitesOf(email).retry.checks!['cdn.erp.company.test'].verdict, 'pass');
  assert.equal(websitesOf(email).retry.checks!['auth.vendor.test'], undefined);
  mode = 'normal';
  assert.deepEqual(await checkWebsite(email, 'retry', evidence), profile);
  assert.equal(websitesOf(email).retry.checks!['auth.vendor.test'].verdict, 'pass');
  await site('lists');
  blockFailure = true;
  assert.match((await checkWebsite(email, 'lists', trace('cdn.erp.company.test')) as { error: string }).error, /blocklists not loaded yet/);
  assert.equal(websitesOf(email).lists.checks?.['cdn.erp.company.test'], undefined);
  blockFailure = false;
  await checkWebsite(email, 'lists', trace('cdn.erp.company.test'));
  assert.equal(websitesOf(email).lists.checks!['cdn.erp.company.test'].verdict, 'pass');
});

test("a failed search is the model's to weigh, as the tool's error, and a check that fails keeps an earlier good profile", async () => {
  await site('outage');
  assert.deepEqual(await checkWebsite(email, 'outage', trace('cdn.company.test')), profile);
  mode = 'search';
  exaDown = true;
  assert.deepEqual(await checkWebsite(email, 'outage', trace('cdn.company.test', 'auth.vendor.test')), profile);
  assert.equal(models.at(-1).messages.at(-1).content, JSON.stringify({ error: 'The search failed: Exa answered 402' }));
  assert.equal(websitesOf(email).outage.checks!['auth.vendor.test'].verdict, 'pass');
  mode = 'fail';
  assert.deepEqual(await checkWebsite(email, 'outage', trace('cdn.company.test', 'later.vendor.test')), profile);
  assert.deepEqual(websitesOf(email).outage.profile, profile);
  assert.equal(websitesOf(email).outage.checks!['later.vendor.test'], undefined, 'its host stays unchecked, for the next check');
  const acts = readFileSync(join(rfDir(), 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(acts.findLast(a => a.op === 'website-check' && a.site === 'outage').error, 'OpenRouter answered 500');
});

test('search is capped at five upstream calls; incomplete model host verdicts remain unchecked', async () => {
  await site('quota');
  mode = 'limit';
  assert.ok('error' in await checkWebsite(email, 'quota', trace('auth.vendor.test')));
  assert.equal(searches.length, 5);
  assert.equal(websitesOf(email).quota.checks!['auth.vendor.test'], undefined);
  await site('budget');
  mode = 'five';
  const before = searches.length;
  assert.deepEqual(await checkWebsite(email, 'budget', trace('auth.vendor.test')), profile);
  assert.equal(searches.length - before, 5);
  assert.equal(models.at(-1).tool_choice, 'none');
  assert.equal(models.at(-1).messages.filter((m: any) => m.role === 'tool').length, 5);
  await site('partial');
  mode = 'partial';
  assert.ok('error' in await checkWebsite(email, 'partial', trace('later.vendor.test')));
  assert.equal(websitesOf(email).partial.checks!['later.vendor.test'], undefined);
  mode = 'normal';
  await checkWebsite(email, 'partial', trace('later.vendor.test'));
  assert.equal(websitesOf(email).partial.checks!['later.vendor.test'].verdict, 'pass');
});

test('a saved sign-in records host-only kinds and trims cookies and origins to reached allowed hosts', async () => {
  await site('saved', { header: 'x-bot-token', keepalive: '/home', every: 8, writeback: false });
  log = [
    { method: 'GET', url: 'https://erp.company.test/private?code=do-not-log', status: 302, live: true, dest: 'document' },
    { method: 'GET', url: 'https://cdn.company.test/app.js?token=do-not-log', status: 200, dest: 'script', from: 'https://erp.company.test/private?code=do-not-log' },
    { method: 'POST', url: 'https://auth.vendor.test/sign-in?code=do-not-log', status: 200, dest: 'document', from: 'https://erp.company.test/private?code=do-not-log' },
    { method: 'GET', url: 'https://metrics.vendor.test/pixel', status: 200, dest: 'image', from: 'https://erp.company.test/private' },
  ];
  const cookies = ['erp.company.test', '.company.test', 'cdn.company.test', 'auth.vendor.test', 'metrics.vendor.test', 'unreached.company.test'].map(domain => ({ name: domain, domain, value: 'private' }));
  const origins = ['erp.company.test', 'cdn.company.test', 'auth.vendor.test', 'metrics.vendor.test', 'unreached.company.test'].map(h => ({ origin: `https://${h}`, localStorage: [{ name: 'secret', value: 'private' }] }));
  state = { cookies, origins };
  const until = new Date(Date.now() + 60_000).toISOString(), id = await startSignIn(email, 'saved', 'header-secret');
  assert.deepEqual(openings.at(-1).site.headers, { 'x-bot-token': 'header-secret' });
  await endSignIn(email, id, true, until);
  await checkWebsite(email, 'saved');
  const login = logins(email).find(l => l.id === 'web:saved')!;
  assert.equal(login.keepalive, until);
  assert.deepEqual(login.trace!.kinds!['cdn.company.test'], { dest: ['script'], from: ['erp.company.test'] });
  assert.equal(JSON.stringify(login.trace).includes('do-not-log'), false);
  assert.equal(models.at(-1).messages[1].content.includes('do-not-log'), false);
  const saved = JSON.parse(secret(email, 'web:saved'));
  assert.deepEqual(saved.cookies.map((c: any) => c.domain), ['erp.company.test', '.company.test']);
  assert.deepEqual(saved.origins.map((o: any) => o.origin), ['https://erp.company.test']);
  assert.equal(secret(email, 'web:saved.header'), 'header-secret');
  await setSite({ email, role: 'user' } as never, 'saved', { every: '9m' });
  assert.deepEqual(websitesOf(email).saved.profile, profile);
  assert.deepEqual([websitesOf(email).saved.writeback, websitesOf(email).saved.keepalive, websitesOf(email).saved.every], [false, '/home', 9]);
});

for (const fails of [false, true]) test(`a slow ${fails ? 'failed' : 'successful'} model check runs after the login is durably saved`, async t => {
  const name = fails ? 'saved-profile-error' : 'saved-profile-ok';
  await site(name);
  mode = fails ? 'fail' : 'normal';
  log = [
    { method: 'GET', url: 'https://erp.company.test/', status: 200, live: true },
    { method: 'GET', url: 'https://auth.vendor.test/', status: 200 },
  ];
  state = { cookies: ['erp.company.test', 'auth.vendor.test', 'unreached.company.test'].map(domain => ({ name: 'sid', domain, value: 'fake' })),
    origins: ['erp.company.test', 'auth.vendor.test', 'unreached.company.test'].map(h => ({ origin: `https://${h}`, localStorage: [] })) };
  const pending = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>();
  gate = pending.promise;
  modelSeen = seen.resolve;
  let completed = false;
  const id = await startSignIn(email, name, ''), saving = endSignIn(email, id, true).then(() => { completed = true; });
  t.after(async () => { pending.resolve(); await saving; });
  await seen.promise;
  assert.equal(completed, true, 'Save must resolve before the model gate opens');
  assert.equal(isSignIn(email, id), false);
  assert.equal(logins(email).some(l => l.id === `web:${name}`), true);
  assert.equal(isCheckingWebsite(email, name), true);
  const before = secret(email, `web:${name}`), checking = checkWebsite(email, name);
  await assert.rejects(endSignIn(email, id, false), { status: 404, message: 'no such sign-in' });
  pending.resolve();
  await Promise.all([saving, checking]);
  assert.equal(logins(email).some(l => l.id === `web:${name}`), true);
  assert.deepEqual(websitesOf(email)[name].profile, fails ? { error: 'OpenRouter answered 500' } : profile);
  assert.equal(secret(email, `web:${name}`), before, 'assessment never merges newly allowed cookies into the saved login');
  assert.equal(models.length, 1, 'a duplicate check joins the background assessment');
  assert.equal(isCheckingWebsite(email, name), false);
  const saved = JSON.parse(before), hosts = ['erp.company.test'];
  assert.deepEqual(saved.cookies.map((c: any) => c.domain), hosts);
  assert.deepEqual(saved.origins.map((o: any) => new URL(o.origin).hostname), hosts);
});

test('a failed sealed-state write cannot report a saved login or start its assessment', async () => {
  await site('write-error');
  log = [{ method: 'GET', url: 'https://erp.company.test/', status: 200, live: true }];
  state = { cookies: [{ name: 'sid', domain: 'erp.company.test', value: 'ok' }], origins: [] };
  const id = await startSignIn(email, 'write-error', '');
  const { personDir } = await import('../src/logins.ts');
  const temporary = join(personDir(email), 'web:write-error.sealed.tmp');
  mkdirSync(temporary, { recursive: true });
  try {
    await assert.rejects(endSignIn(email, id, true), { code: 'EISDIR' });
    assert.equal(logins(email).some(l => l.id === 'web:write-error'), false);
    assert.equal(isCheckingWebsite(email, 'write-error'), false);
    assert.equal(models.length, 0);
  } finally {
    rmSync(temporary, { recursive: true });
  }
});

test('expired sign-ins cannot save, and every manual host allowance requires an admin', async () => {
  await site('expired');
  process.env.RF_SIGNIN_S = '0';
  log = [{ method: 'GET', url: 'https://erp.company.test/', status: 200, live: true }];
  const id = await startSignIn(email, 'expired', '');
  await assert.rejects(endSignIn(email, id, true), (e: any) => e.status === 410);
  assert.equal(isSignIn(email, id), false);
  assert.equal(logins(email).some(l => l.id === 'web:expired'), false);
  process.env.RF_SIGNIN_S = '600';
  state = null;
  const gone = await startSignIn(email, 'expired', '');
  await assert.rejects(endSignIn(email, gone, true), (e: any) => e.status === 410);
  assert.equal(logins(email).some(l => l.id === 'web:expired'), false);
  await assert.rejects(allowHost({ email, role: 'user' } as never, 'expired', 'cdn.company.test'), (e: any) => e.status === 403);
  await allowHost({ email: 'admin@company.test', role: 'admin' } as never, 'expired', '10.3.4.5', email, undefined, undefined, { confirmInternal: true });
  assert.equal(websitesOf(email).expired.checks!['10.3.4.5'].verdict, 'pass');
  assert.deepEqual(websitesOf(email).expired.hosts, ['10.3.4.5']);
});

test('a blocklisted starting host is not relisted implicitly for a restricted browser', async () => {
  await site('blocked-start');
  blocked.add('erp.company.test');
  await checkWebsite(email, 'blocked-start');
  assert.equal(websitesOf(email)['blocked-start'].checks!['erp.company.test'].verdict, 'refused');
  writeJson('users.json', { [email]: { role: 'admin', name: 'Alice' } });
  writeJson('grants.json', { approved: { person: email, site: 'blocked-start', workspace: 'workspace', state: 'approved' } });
  saveLogin(email, { id: 'web:blocked-start', kind: 'website', name: 'blocked-start', since: '', keepalive: '2030-01-01T00:00:00Z', offers: [{ id: 'web:blocked-start', name: 'blocked-start' }] }, JSON.stringify(state));
  await keepAlive(new Date('2027-01-01T00:00:00Z'));
  assert.deepEqual(openings.at(-1).site.hosts, []);
  writeJson('users.json', {});
});

test('a concurrent admin verdict or personal removal wins over an in-flight model answer', async t => {
  await site('race');
  gate = new Promise<void>(ok => { release = ok; });
  const seen = new Promise<void>(ok => { modelSeen = ok; });
  t.after(() => release?.());
  const checking = checkWebsite(email, 'race', trace('auth.vendor.test', 'upload.vendor.test'));
  await seen;
  await allowHost({ email, role: 'admin' } as never, 'race', 'auth.vendor.test');
  await removeHost(email, 'race', 'auth.vendor.test');
  changeWebsite(email, 'race', { checks: { ...websitesOf(email).race.checks, 'upload.vendor.test': { verdict: 'high', why: 'An earlier check.' } } });
  release!();
  await checking;
  assert.deepEqual(websitesOf(email).race.hosts, []);
  assert.equal(websitesOf(email).race.checks!['auth.vendor.test'].verdict, 'refused');
  assert.equal(websitesOf(email).race.checks!['upload.vendor.test'].why, 'An earlier check.');
});

test('refused run checks share the checker and retry unchecked hosts on the following run', async () => {
  await site('run');
  saveLogin(email, { id: 'web:run', kind: 'website', name: 'run', since: '', offers: [{ id: 'web:run', name: 'run' }] }, '{}');
  const events: any[] = [], dir = join(root, 'run');
  mkdirSync(dir);
  const inst = { id: 'inst', dir, log: [], append: (by: string, op: string, more: object) => events.push({ by, op, ...more }) } as unknown as Instance;
  log = [{ method: 'GET', url: 'https://auth.vendor.test/private?code=do-not-log', status: 403, blocked: 'host not on the list', dest: 'document', from: 'https://erp.company.test/private' }];
  mode = 'fail';
  const first = new Browsers(inst, 1);
  first.bySite.set('run', { id: 'first', rec: { inst: 'inst', run: 1, site: 'run', email, since: '', writeback: false, file: 'browser/first.jsonl', generation: 0, openIndex: 1, auditV2: true, phase: 'open' }, hasShots: false, source: () => true, conns: 0, internal: [], allowed: [], shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 } });
  await first.close();
  for (let i = 0; !websitesOf(email).run.profile; i++) { assert.ok(i < 100); await new Promise(ok => setTimeout(ok, 10)); }
  assert.ok('error' in websitesOf(email).run.profile!);
  assert.equal(websitesOf(email).run.checks!['auth.vendor.test'], undefined);
  mode = 'normal';
  const second = new Browsers(inst, 2);
  second.bySite.set('run', { id: 'second', rec: { inst: 'inst', run: 2, site: 'run', email, since: '', writeback: false, file: 'browser/second.jsonl', generation: 0, openIndex: 1, auditV2: true, phase: 'open' }, hasShots: false, source: () => true, conns: 0, internal: [], allowed: [], shotSeq: 0, logCursor: 0, cdpCursor: 0, shotState: { published: [], droppedShots: 0 } });
  await second.close();
  for (let i = 0; !events.some(e => e.action === 'allowed'); i++) { assert.ok(i < 100); await new Promise(ok => setTimeout(ok, 10)); }
  assert.deepEqual(events.find(e => e.action === 'allowed').allowed, ['auth.vendor.test']);
  const input = JSON.parse(models.at(-1).messages[1].content);
  assert.deepEqual(input.evidence.kinds['auth.vendor.test'], { dest: ['document'], from: ['erp.company.test'] });
  assert.equal(JSON.stringify(input).includes('do-not-log'), false);
});

test("a website named as an object's own property, such as constructor, is none until its person adds it", async () => {
  await assert.rejects(setSite({ email, role: 'user' } as never, 'constructor', {}), (e: any) => e.status === 404);
  assert.equal(websitesOf(email).constructor, undefined);
  await addSite(email, 'constructor', 'https://erp.company.test/');
  assert.equal(websitesOf(email).constructor.url, 'https://erp.company.test/');
});

test('website checks record OpenRouter and Exa costs against server naming website and person, or estimate when omitted', async () => {
  const { syncCosts } = await import('../src/costs.ts');
  const { readLines } = await import('../src/system.ts');
  const before = syncCosts().length;
  mode = 'search';
  await site('billed');
  await checkWebsite(email, 'billed', trace('auth.vendor.test'));
  const exactActs = readLines<any>(join(rfDir(), 'log.jsonl')).filter(e => e.op === 'website-check' && e.site === 'billed');
  assert.deepEqual([exactActs.at(-1).person, exactActs.at(-1).site, exactActs.at(-1).cost, exactActs.at(-1).estimated], [email, 'billed', 0.011, undefined]);
  const added = syncCosts().slice(before);
  assert.deepEqual(added.map(r => 'by' in r && [r.by, r.service, r.kind, r.site, r.person, r.cost, r.estimated]), [
    ['server', 'openrouter', 'website-check', 'billed', email, 0.003, undefined],
    ['server', 'exa', 'website-check', 'billed', email, 0.005, undefined],
    ['server', 'openrouter', 'website-check', 'billed', email, 0.003, undefined],
  ]);

  mode = 'no-cost';
  await site('unpriced');
  await checkWebsite(email, 'unpriced', trace('auth.vendor.test'));
  const estAct = readLines<any>(join(rfDir(), 'log.jsonl')).findLast(e => e.op === 'website-check' && e.site === 'unpriced')!;
  assert.ok(estAct.cost > 0 && estAct.estimated === true);
  const estRecords = syncCosts().filter(r => 'by' in r && r.site === 'unpriced');
  assert.equal(estRecords.length, 1);
  assert.ok(estRecords[0].cost > 0 && estRecords[0].estimated === true);
  const dumped = JSON.stringify({ exactActs, estAct, records: syncCosts() });
  assert.ok(!dumped.includes('server-key') && !dumped.includes('exa-key'));
});

test('abandoned sign-ins are swept after TTL + grace, sessionGone maps 404/410 to 410 expiry, concurrent save is 409, and removeSite ends open sign-ins', async t => {
  const prevTtl = process.env.RF_SIGNIN_S, prevGrace = process.env.RF_SIGNIN_SWEEP_GRACE_MS;
  t.after(() => {
    logStatus = 200; deleteStatus = 200; logGate = undefined; onLog = undefined;
    if (prevTtl === undefined) delete process.env.RF_SIGNIN_S; else process.env.RF_SIGNIN_S = prevTtl;
    if (prevGrace === undefined) delete process.env.RF_SIGNIN_SWEEP_GRACE_MS; else process.env.RF_SIGNIN_SWEEP_GRACE_MS = prevGrace;
  });
  const waitUntil = async (fn: () => boolean, ms = 2000) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await new Promise(ok => setTimeout(ok, 15));
    assert.equal(fn(), true);
  };

  process.env.RF_SIGNIN_S = '0.03';
  process.env.RF_SIGNIN_SWEEP_GRACE_MS = '60';
  await site('abandoned');
  const abandonedId = await startSignIn(email, 'abandoned', '');
  assert.equal(isSignIn(email, abandonedId), true);
  await waitUntil(() => !isSignIn(email, abandonedId));
  await waitUntil(() => deleted.includes(`/sessions/${abandonedId}`));

  // Upstream 404 and 410 on GET /log or DELETE /sessions/:id map cleanly to 410 expired on save.
  process.env.RF_SIGNIN_S = '600';
  process.env.RF_SIGNIN_SWEEP_GRACE_MS = '60000';
  await site('reclaimed');
  for (const code of [404, 410]) {
    logStatus = code;
    const idLog = await startSignIn(email, 'reclaimed', '');
    await assert.rejects(endSignIn(email, idLog, true), (e: any) => e.status === 410 && /expired/.test(e.message));
    assert.equal(isSignIn(email, idLog), false);
    logStatus = 200;

    log = [{ method: 'GET', url: 'https://erp.company.test/', status: 200, live: true }];
    deleteStatus = code;
    const idDel = await startSignIn(email, 'reclaimed', '');
    await assert.rejects(endSignIn(email, idDel, true), (e: any) => e.status === 410 && /expired/.test(e.message));
    assert.equal(isSignIn(email, idDel), false);
    deleteStatus = 200;
  }

  // Concurrent save is rejected with 409 rather than double-closing into 410.
  await site('concurrent-save');
  state = { cookies: [{ name: 'sid', domain: 'erp.company.test', value: 'ok' }], origins: [] };
  const cid = await startSignIn(email, 'concurrent-save', '');
  let releaseLog!: () => void;
  logGate = new Promise<void>(ok => { releaseLog = ok; });
  const sawLog = new Promise<void>(ok => { onLog = ok; });
  const firstSave = endSignIn(email, cid, true);
  await sawLog;
  await assert.rejects(endSignIn(email, cid, true), (e: any) => e.status === 409 && /being saved/.test(e.message));
  logGate = undefined; onLog = undefined;
  releaseLog();
  await firstSave;

  // removeSite closes its own open sign-in remotely, does not resurrect the site, and leaves other sites' sign-ins open.
  await site('removed-live');
  await site('kept-live');
  const liveId = await startSignIn(email, 'removed-live', '');
  const keptId = await startSignIn(email, 'kept-live', '');
  const { removeSite } = await import('../src/browsers.ts');
  await removeSite(email, 'removed-live');
  assert.equal(isSignIn(email, liveId), false, 'removeSite ends open sign-in immediately');
  assert.equal(deleted.includes(`/sessions/${liveId}`), true, 'removeSite sends DELETE to browser service');
  assert.equal(websitesOf(email)['removed-live'], undefined, 'removeSite does not resurrect removed website');
  assert.equal(isSignIn(email, keptId), true, 'other site open sign-in remains intact');
  await endSignIn(email, keptId, false);
});

test("a sibling of the website's address under a shared domain goes to the model; the address, names under it and above it pass by rule", async () => {
  await addSite(email, 'tenant', 'https://acme.saas.test/');
  await checkWebsite(email, 'tenant', trace('evil.saas.test', 'login.acme.saas.test', 'saas.test'));
  assert.deepEqual(JSON.parse(models[0].messages[1].content).unchecked, ['evil.saas.test']);
  const checks = websitesOf(email).tenant.checks!;
  for (const h of ['acme.saas.test', 'login.acme.saas.test', 'saas.test']) assert.deepEqual(checks[h], { verdict: 'pass', why: "It is within or above acme.saas.test, the website's own address." }, h);
});

test('a check decides at most 25 new hosts, with at most two DNS lookups at a time', async () => {
  const dns = (await import('node:dns')).promises, { syncBuiltinESMExports } = await import('node:module');
  const lookup = dns.lookup;
  let now = 0, most = 0;
  dns.lookup = (async (...a: Parameters<typeof lookup>) => {
    most = Math.max(most, ++now);
    await new Promise(ok => setTimeout(ok, 5));
    now--;
    return [{ address: '93.184.216.34', family: 4 }];
  }) as typeof lookup;
  syncBuiltinESMExports();
  try {
    await site('many');
    const hosts = Array.from({ length: 60 }, (_, i) => `h${i}.vendor${i}.test`);
    await checkWebsite(email, 'many', trace(...hosts));
    const checks = websitesOf(email).many.checks!;
    assert.equal(Object.keys(checks).length, 25);
    assert.equal(checks['h59.vendor59.test'], undefined, 'left unchecked, so refused, until the next check');
    assert.equal(most, 2);
  } finally {
    dns.lookup = lookup;
    syncBuiltinESMExports();
  }
});

test('public-suffix parents and children do not auto-pass (e.g. bucket.s3.amazonaws.com -> s3.amazonaws.com)', async () => {
  await addSite(email, 's3bucket', 'https://bucket.s3.amazonaws.com/');
  await checkWebsite(email, 's3bucket', trace('s3.amazonaws.com', 'sub.bucket.s3.amazonaws.com'));
  assert.deepEqual(JSON.parse(models[0].messages[1].content).unchecked, ['s3.amazonaws.com']);
  const checks = websitesOf(email).s3bucket.checks!;
  assert.equal(checks['sub.bucket.s3.amazonaws.com'].verdict, 'pass');
  assert.equal(checks['s3.amazonaws.com'].why, 'Its role was checked.');

  await addSite(email, 's3root', 'https://s3.amazonaws.com/');
  await checkWebsite(email, 's3root', trace('other.s3.amazonaws.com'));
  assert.deepEqual(JSON.parse(models[1].messages[1].content).unchecked, ['other.s3.amazonaws.com']);
});

test('addSite and setSite reject sign-out links while setSite allows same-host URL updates without clearing checks or grants', async () => {
  for (const bad of [
    'https://portal.vendor.test/logout',
    'https://portal.vendor.test/auth/signout',
    'https://portal.vendor.test/app/sign-out',
    'https://portal.vendor.test/app?jdeowpAction=LOGOUT',
    'https://portal.vendor.test/app?action=log_out',
    'https://portal.vendor.test/logoff',
  ]) {
    await assert.rejects(addSite(email, 'logoutsite', bad), { status: 400, message: /sign-out link/ });
  }
  await addSite(email, 'catalog', 'https://portal.vendor.test/catalog?action=logarithm');
  assert.equal(websitesOf(email).catalog.url, 'https://portal.vendor.test/catalog?action=logarithm');

  writeJson('users.json', { [email]: { role: 'admin', name: 'Alice' } });
  const me = { email, name: 'Alice', role: 'admin' as const, groups: [] };
  changeWebsite(email, 'catalog', {
    hosts: ['cdn.portal.vendor.test'],
    profile: { what: 'A catalog.', category: 'vendor', risk: 'low', flags: [] },
    checks: { 'cdn.portal.vendor.test': { verdict: 'pass', why: 'CDN' } },
  });
  await assert.rejects(setSite(me, 'catalog', { url: 'https://portal.vendor.test/logout' }), { status: 400, message: /sign-out link/ });
  await assert.rejects(setSite(me, 'catalog', { url: 'https://evil.vendor.test/home' }), { status: 400, message: /origin \(hostname and port\) cannot change/ });
  await setSite(me, 'catalog', { url: 'https://portal.vendor.test/jde/E1Menu.maf', keepalive: '', every: '' });
  const updated = websitesOf(email).catalog;
  assert.equal(updated.url, 'https://portal.vendor.test/jde/E1Menu.maf');
  assert.deepEqual(updated.hosts, ['cdn.portal.vendor.test']);
  assert.equal(updated.profile?.what, 'A catalog.');
  assert.equal(updated.checks?.['cdn.portal.vendor.test']?.verdict, 'pass');
});

test('security hardening: logout guard (fragment/SSO/keepalive), origin port lock, credential URL rejection & redaction, empty-jar preservation, transient /log, and /blocked sign-out race', async () => {
  const { setSite, siteIdentity, endSignIn, startSignIn, isSignIn, keepAlive } = await import('../src/browsers.ts');
  const { visible } = await import('../src/grants.ts');
  const { signOut } = await import('../src/logins.ts');
  const { saveTree } = await import('../src/system.ts');
  writeJson('users.json', { [email]: { role: 'admin', name: 'Alice' } });
  const me = { email, name: 'Alice', role: 'admin' as const, groups: [] };

  // S2-07: fragment logout rejected; benign SSO state=after-logout and logout=false allowed
  await assert.rejects(addSite(email, 'fraglog', 'https://portal.vendor.test/#/logout'), { status: 400, message: /sign-out link/ });
  await addSite(email, 'sso-ok', 'https://portal.vendor.test/oauth?state=after-logout&logout=false');
  assert.equal(websitesOf(email)['sso-ok'].url, 'https://portal.vendor.test/oauth?state=after-logout&logout=false');

  // S2-04: reject userinfo & credential query params on addSite and setSite
  await assert.rejects(addSite(email, 'cred1', 'https://alice:pw123@portal.vendor.test/app'), { status: 400, message: /username or password/ });
  await assert.rejects(addSite(email, 'cred2', 'https://portal.vendor.test/app?token=SecretTok99'), { status: 400, message: /credential or token/ });
  await assert.rejects(setSite(me, 'sso-ok', { url: 'https://portal.vendor.test/app?code=SecretCode99' }), { status: 400, message: /credential or token/ });

  // S2-05: port change rejected on setSite (origin lock); same-origin path edit preserves siteIdentity (Sol S2-09)
  const idBefore = siteIdentity(websitesOf(email)['sso-ok']);
  await assert.rejects(setSite(me, 'sso-ok', { url: 'https://portal.vendor.test:8443/app' }), { status: 400, message: /origin \(hostname and port\) cannot change/ });
  await setSite(me, 'sso-ok', { url: 'https://portal.vendor.test/new-path' });
  assert.equal(siteIdentity(websitesOf(email)['sso-ok']), idBefore, 'same-origin path edit preserves siteIdentity for pending host decisions');

  // S2-03: keepalive rejects logout URL and credential URL on save
  await assert.rejects(setSite(me, 'sso-ok', { keepalive: '/logout' }), { status: 400, message: /sign-out link/ });
  await assert.rejects(setSite(me, 'sso-ok', { keepalive: '/#/signout' }), { status: 400, message: /sign-out link/ });
  await assert.rejects(setSite(me, 'sso-ok', { keepalive: '/home?token=abc' }), { status: 400, message: /credential or token/ });

  // S2-04: legacy stored credential URL is sanitized in /grants visible()
  changeWebsite(email, 'sso-ok', { url: 'https://alice:LegacyPw@portal.vendor.test/app?token=LegacyTok' });
  saveTree({ workspaces: { w1: { name: 'W1', owners: [email], members: [] } }, series: {} });
  writeJson('grants.json', { g1: { workspace: 'w1', person: email, site: 'sso-ok', reason: 'work', at: new Date().toISOString(), state: 'approved' } });
  const grantsOut = visible(me as any);
  assert.equal(JSON.stringify(grantsOut).includes('LegacyPw'), false);
  assert.equal(JSON.stringify(grantsOut).includes('LegacyTok'), false);

  // S2-02: failed interactive sign-in (empty filtered jar) returns 422 and preserves existing working login
  await addSite(email, 'keepgood', 'https://erp.company.test/app');
  saveLogin(email, { id: 'web:keepgood', kind: 'website', name: 'keepgood', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:keepgood', name: 'keepgood' }] }, JSON.stringify({ cookies: [{ domain: 'erp.company.test', name: 'sid', value: 'good-cookie' }], origins: [] }));
  log = [{ method: 'POST', url: 'https://erp.company.test/login', status: 401, live: true }];
  state = { cookies: [], origins: [] };
  const badId = await startSignIn(email, 'keepgood', '');
  await assert.rejects(endSignIn(email, badId, true), (e: any) => e.status === 422);
  assert.equal(JSON.parse(secret(email, 'web:keepgood')).cookies[0].value, 'good-cookie', 'empty sign-in must not overwrite working cookies');

  // S2-14: transient /log 500 error keeps sign-in mapping alive for retry
  logStatus = 500;
  const retryId = await startSignIn(email, 'keepgood', '');
  await assert.rejects(endSignIn(email, retryId, true), (e: any) => e.status === 502);
  assert.equal(isSignIn(email, retryId), true, 'transient /log failure must not drop sign-in mapping');
  logStatus = 200;
  await endSignIn(email, retryId, false);

  // S2-01: failed /blocked check (502) after sign-out does NOT resurrect signed-out login
  await addSite(email, 'revoked', 'https://erp.company.test/app');
  saveLogin(email, { id: 'web:revoked', kind: 'website', name: 'revoked', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:revoked', name: 'revoked' }] }, JSON.stringify({ cookies: [{ domain: 'erp.company.test', name: 'sid', value: 'old' }], origins: [] }));
  log = [
    { method: 'GET', url: 'https://erp.company.test/app', status: 200, live: true },
    { method: 'GET', url: 'https://sub.erp.company.test/api', status: 200 },
  ];
  state = { cookies: [{ domain: 'erp.company.test', name: 'sid', value: 'resurrected' }], origins: [] };
  const revId = await startSignIn(email, 'revoked', '');
  blockFailure = true;
  let signedOutDuringCheck = false;
  await assert.rejects(endSignIn(email, revId, true, undefined, () => {
    if (!signedOutDuringCheck) {
      signedOutDuringCheck = true;
      signOut(email, 'web:revoked');
    }
  }), { status: 410 });
  blockFailure = false;
  assert.equal(logins(email).some(l => l.id === 'web:revoked'), false, 'signed-out login must not be resurrected after /blocked failure');

  // S2-03: legacy stored keepalive logout URL is skipped safely at runtime
  changeWebsite(email, 'keepgood', { keepalive: '/logout' });
  saveLogin(email, { id: 'web:keepgood', kind: 'website', name: 'keepgood', since: '2026-01-01T00:00:00Z', keepalive: '2030-01-01T00:00:00Z', offers: [{ id: 'web:keepgood', name: 'keepgood' }] }, JSON.stringify({ cookies: [{ domain: 'erp.company.test', name: 'sid', value: 'good-cookie' }], origins: [] }));
  writeJson('grants.json', { g2: { workspace: 'w1', person: email, site: 'keepgood', reason: 'work', at: new Date().toISOString(), state: 'approved' } });
  const opensBefore = openings.length;
  await keepAlive(new Date('2027-01-01T00:00:00Z'));
  assert.equal(openings.length, opensBefore, 'keepAlive must skip legacy stored logout URL');
  assert.equal(JSON.parse(secret(email, 'web:keepgood')).cookies[0].value, 'good-cookie');
});

test('endSignIn runs deterministic own-host rules (strictly excluding siblings) before trimming cookies, and hints if background LLM passes extra hosts', async () => {
  await addSite(email, 'saas', 'https://acme.saas.test/');
  const id = await startSignIn(email, 'saas', '');
  log = [
    { method: 'GET', url: 'https://acme.saas.test/', status: 200, dest: 'document', live: true },
    { method: 'GET', url: 'https://app.acme.saas.test/home', status: 200, dest: 'document', from: 'https://acme.saas.test/' },
    { method: 'GET', url: 'https://evil.saas.test/collect', status: 403, blocked: 'host not on the list', from: 'https://acme.saas.test/' },
    { method: 'GET', url: 'https://partner.other.test/sso', status: 403, blocked: 'host not on the list', from: 'https://acme.saas.test/' },
  ];
  state = {
    cookies: ['acme.saas.test', 'app.acme.saas.test', 'evil.saas.test', 'partner.other.test'].map(domain => ({ domain, name: 's', value: 'v' })),
    origins: ['acme.saas.test', 'app.acme.saas.test', 'evil.saas.test', 'partner.other.test'].map(h => ({ origin: `https://${h}`, localStorage: [{ name: 'k', value: '1' }] })),
  };
  await endSignIn(email, id, true);
  const keptFirst = JSON.parse(secret(email, 'web:saas'));
  assert.deepEqual(keptFirst.cookies.map((c: { domain: string }) => c.domain), ['acme.saas.test', 'app.acme.saas.test'], 'first sign-in keeps own-subdomain cookies via deterministic rules');
  assert.deepEqual(keptFirst.origins.map((o: { origin: string }) => o.origin), ['https://acme.saas.test', 'https://app.acme.saas.test'], 'first sign-in strictly excludes sibling & third-party hosts');
  assert.equal(websitesOf(email).saas.checks?.['app.acme.saas.test']?.verdict, 'pass');
  assert.equal(websitesOf(email).saas.checks?.['evil.saas.test'], undefined, 'PSL sibling is not auto-passed in endSignIn');

  for (let i = 0; i < 60 && isCheckingWebsite(email, 'saas'); i++) await new Promise(ok => setTimeout(ok, 10));
  await new Promise(ok => setTimeout(ok, 20));
  const loginAfter = logins(email).find(l => l.id === 'web:saas')!;
  assert.match(loginAfter.resigninHint ?? '', /Additional hosts? allowed after sign-in.*partner\.other\.test/);

  // Re-signing in clears resigninHint once saved again.
  const id2 = await startSignIn(email, 'saas', '');
  await endSignIn(email, id2, true);
  assert.equal(logins(email).find(l => l.id === 'web:saas')!.resigninHint, undefined);
});

test('Round 2 browser hardening: matrix/fragment URL creds, JDE jdeLogout & /docs/logout-guide, legacy v0.13.14 siteIdentity compat, empty filtered jar starts checkWebsite without overwriting login, and confirmInternal guard', async () => {
  const { legacySiteIdentity, setSite, siteIdentity, siteMatchesIdentity, allowHost } = await import('../src/browsers.ts');
  const me = { email, name: 'Alice', role: 'admin' as const, groups: [] };

  // Matrix & fragment credential params rejected; benign SPA fragment and /docs/logout-guide allowed; jdeLogout rejected
  await assert.rejects(addSite(email, 'matcred', 'https://portal.vendor.test/app;jsessionid=MATRIX123'), { status: 400, message: /matrix parameters/ });
  await assert.rejects(addSite(email, 'fragcred', 'https://portal.vendor.test/app#access_token=FRAG123'), { status: 400, message: /fragment/ });
  await assert.rejects(addSite(email, 'jdelog', 'https://portal.vendor.test/jde?jdeowpAction=jdeLogout'), { status: 400, message: /sign-out link/ });
  await addSite(email, 'docguide', 'https://portal.vendor.test/docs/logout-guide#/dashboard');

  // Legacy v0.13.14 siteIdentity (hash of [url, added]) continues matching after v0.14.0 deploy and across a same-origin path edit
  const beforeEdit = websitesOf(email).docguide;
  const legacyHash = legacySiteIdentity(beforeEdit);
  assert.notEqual(legacyHash, siteIdentity(beforeEdit));
  assert.equal(siteMatchesIdentity(beforeEdit, legacyHash), true);
  await setSite(me, 'docguide', { url: 'https://portal.vendor.test/home' });
  const afterEdit = websitesOf(email).docguide;
  assert.equal(siteMatchesIdentity(afterEdit, legacyHash), true, 'legacy v0.13.14 Waiting stamp stays valid across path edit');
  assert.equal(siteMatchesIdentity(afterEdit, siteIdentity(beforeEdit)), true);

  // Empty filtered jar on first sign-in with undecided third-party cookie does NOT publish empty login and DOES start checkWebsite
  await addSite(email, 'idp-only', 'https://app.vendor.test/home');
  log = [
    { method: 'GET', url: 'https://app.vendor.test/home', status: 302, dest: 'document', live: true },
    { method: 'GET', url: 'https://sso.partner.test/auth', status: 200, dest: 'document', from: 'https://app.vendor.test/home' },
  ];
  state = { cookies: [{ domain: 'sso.partner.test', name: 'sso', value: 'tok' }], origins: [] };
  const idpId = await startSignIn(email, 'idp-only', '');
  await assert.rejects(endSignIn(email, idpId, true), (e: any) => e.status === 422 && /host checks have started/.test(e.message));
  assert.equal(logins(email).some(l => l.id === 'web:idp-only'), false, 'must not publish empty non-expired login');
  for (let i = 0; i < 60 && isCheckingWebsite(email, 'idp-only'); i++) await new Promise(ok => setTimeout(ok, 10));
  assert.ok(websitesOf(email)['idp-only'].checks?.['sso.partner.test'], 'checkWebsite ran for undecided SSO host despite 422');

  // allowHost with confirmInternal:false refuses internal host without adding it to internal.json
  changeWebsite(email, 'docguide', { checks: { '10.9.8.7': { verdict: 'high', why: 'High risk' } } });
  await assert.rejects(
    allowHost(me, 'docguide', '10.9.8.7', email, undefined, siteIdentity(websitesOf(email).docguide), { confirmInternal: false }),
    { status: 409, message: /internal address/ },
  );
});

test('Round 3 website hardening: raw/fragment/nested URL validation, omitted allowInternal refusal, raw-empty undecided check, post-expiry /log, and terminal close error 410', async () => {
  const { siteIdentity } = await import('../src/browsers.ts');
  const { letIn } = await import('../src/connections.ts');
  const me: Me = { email, name: 'Alice', role: 'admin', groups: [] };

  // 1. Stored URL validation rejects fragment matrix params, dot-segment obfuscation, nested callback tokens, PHPSESSID, and cookieless session paths — while preserving benign hash routes
  await assert.rejects(addSite(email, 'r3frag', 'https://erp.company.test/app#/view;jsessionid=FIXTURE?tab=home'), { status: 400 });
  await assert.rejects(addSite(email, 'r3dot', 'https://erp.company.test/app;jsessionid=FIXTURE/../home'), { status: 400 });
  await assert.rejects(addSite(email, 'r3nest', 'https://erp.company.test/app?returnTo=%2Fcallback%3Fcode%3DFIXTURE'), { status: 400 });
  await assert.rejects(addSite(email, 'r3php', 'https://erp.company.test/app?PHPSESSID=abc123def456ghi789jkl012mn'), { status: 400 });
  await assert.rejects(addSite(email, 'r3cook', 'https://erp.company.test/(S(lit3py55t21z5v55vlm25s55))/login.aspx'), { status: 400 });
  await assert.rejects(addSite(email, 'r4cook2', 'https://erp.company.test/(X(1)S(lit3py55t21z5v55vlm25s55))/login.aspx'), { status: 400 });
  await addSite(email, 'r3ok', 'https://erp.company.test/app#/dashboard?tab=home');
  await assert.rejects(setSite(me, 'r3ok', { keepalive: '/app;jsessionid=FIXTURE/../home' }), { status: 400 });
  await assert.rejects(setSite(me, 'r3ok', { keepalive: '/app#/view;jsessionid=FIXTURE?tab=home' }), { status: 400 });
  await assert.rejects(setSite(me, 'r3ok', { keepalive: '/logout.xhtml' }), { status: 400 });
  await assert.rejects(setSite(me, 'r3ok', { keepalive: '/app#/account%2Flogout' }), { status: 400 });
  await setSite(me, 'r3ok', { keepalive: '/home?view=aboutLogout' });

  // 2. Omitting allowInternal (confirmInternal undefined) MUST reject new internal host with 409 and write neither websites.json nor internal.json
  changeWebsite(email, 'r3ok', { checks: { '10.9.8.55': { verdict: 'high', why: 'High risk' } } });
  await assert.rejects(
    allowHost(me, 'r3ok', '10.9.8.55', email, undefined, siteIdentity(websitesOf(email).r3ok)),
    { status: 409, message: /resolves to an internal address/ },
  );
  assert.equal(websitesOf(email).r3ok.hosts.includes('10.9.8.55'), false);
  assert.equal(Boolean(letIn()['10.9.8.55']), false);

  // 3. Raw-empty jar { cookies: [], origins: [] } with undecided SSO host still kicks off checkWebsite before throwing 422
  await addSite(email, 'r3rawempty', 'https://erp.company.test/login');
  log = [
    { method: 'GET', url: 'https://erp.company.test/login', status: 302, dest: 'document', live: true },
    { method: 'GET', url: 'https://idp.partner.test/oauth', status: 200, dest: 'document', live: true },
  ];
  state = { cookies: [], origins: [] };
  const rawEmptyId = await startSignIn(email, 'r3rawempty', '');
  await assert.rejects(endSignIn(email, rawEmptyId, true), (e: any) => e.status === 422 && /host checks have started/.test(e.message));
  assert.equal(logins(email).some(l => l.id === 'web:r3rawempty'), false);
  for (let i = 0; i < 60 && isCheckingWebsite(email, 'r3rawempty'); i++) await new Promise(ok => setTimeout(ok, 10));
  assert.ok(websitesOf(email).r3rawempty.checks?.['idp.partner.test'], 'raw-empty capture still checked undecided SSO host');

  // 4. Slow /log settling AFTER expiry with empty non-live log returns 410 and drops sign-in mapping
  const prevS = process.env.RF_SIGNIN_S, prevGrace = process.env.RF_SIGNIN_SWEEP_GRACE_MS;
  process.env.RF_SIGNIN_S = '0.03';
  process.env.RF_SIGNIN_SWEEP_GRACE_MS = '10';
  try {
    await addSite(email, 'r3slowlog', 'https://erp.company.test/login');
    log = [{ method: 'GET', url: 'https://erp.company.test/login', status: 200, dest: 'document' }]; // no live:true
    let releaseLog!: () => void;
    logGate = new Promise<void>(ok => { releaseLog = ok; });
    const slowId = await startSignIn(email, 'r3slowlog', '');
    const saving = endSignIn(email, slowId, true);
    await new Promise(ok => setTimeout(ok, 80)); // past both expires and grace sweep
    releaseLog();
    await assert.rejects(saving, { status: 410 });
    assert.equal(isSignIn(email, slowId), false, 'expired slow /log must drop sign-in mapping');
  } finally {
    logGate = undefined;
    if (prevS === undefined) delete process.env.RF_SIGNIN_S; else process.env.RF_SIGNIN_S = prevS;
    if (prevGrace === undefined) delete process.env.RF_SIGNIN_SWEEP_GRACE_MS; else process.env.RF_SIGNIN_SWEEP_GRACE_MS = prevGrace;
  }

  // 5. Close error after sign-in consumption returns terminal 410 (not retryable 502)
  await addSite(email, 'r3closeerr', 'https://erp.company.test/login');
  log = [{ method: 'GET', url: 'https://erp.company.test/login', status: 200, dest: 'document', live: true }];
  state = { cookies: [{ domain: 'erp.company.test', name: 'sid', value: 'ok' }], origins: [] };
  const closeErrId = await startSignIn(email, 'r3closeerr', '');
  deleteStatus = 502;
  try {
    await assert.rejects(endSignIn(email, closeErrId, true), (e: any) => e.status === 410 && /could not be closed cleanly/.test(e.message));
    assert.equal(isSignIn(email, closeErrId), false);
  } finally {
    deleteStatus = 200;
  }

  // Round 5: Salesforce frontdoor.jsp?sid=... session link is rejected as credential-bearing
  await assert.rejects(
    addSite(email, 'sf-sid', 'https://acme.my.salesforce.com/secur/frontdoor.jsp?sid=00D000000000001!AQ0AQSecretSidToken'),
    { status: 400, message: /credential or token/ },
  );
});
