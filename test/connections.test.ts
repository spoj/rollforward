import { after, before, beforeEach, test } from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import type { Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { saveTree, tree, writeJson } from '../src/system.ts';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { openStore, type Instance } from '../src/store.ts';
import type { AgentRun } from '../src/agent-api.ts';

// A stand-in for Microsoft's sign-in and Graph: a SharePoint library with a folder of years of reports, the runner's OneDrive,
// someone else's OneDrive, and two mailboxes; a Databricks warehouse; and OpenRouter and Exa, the server's own. Each is reached as a
// run reaches it, through the sandbox's proxy, with the host's own address and rollforward's certificate authority, and the
// runner's login, or the server's key, put in on the way. Every item names its parent, up to its drive's root.
const ALICE = 'alice@demo.test', AP = 'ap@demo.test';
const tmp = mkdtempSync(join(tmpdir(), 'rf-conn-')), seriesDir = join(tmp, 'series', 'weekly'), instDir = join(tmp, 'mock-inst', 'w1');
const methods: string[] = [], log: { op: string; data: any }[] = [], writes: { method: string; path: string; auth?: string; type?: string; body: Buffer }[] = [];
const statements: { statement: string; warehouse_id: string }[] = [];
let graph: Server, services: Server, refreshes = 0;
const seen: string[] = [];

const lib = { driveId: 'b!d1', driveType: 'documentLibrary', siteId: 'host,site1,web1' }, alices = { driveId: 'b!own', driveType: 'business', siteId: 'host,personal,alice' };
const item = (id: string, name: string, modified: string, folder = false, parent = 'top', where = lib) =>
  ({ id, name, lastModifiedDateTime: modified, parentReference: { ...where, id: parent }, ...(folder ? { folder: {} } : { file: {} }) });
const roots: Record<string, any> = { 'b!d1': { id: 'root1', name: 'root', root: {}, folder: {}, parentReference: { driveId: 'b!d1' } }, 'b!own': { id: 'root2', name: 'root', root: {}, folder: {}, parentReference: { driveId: 'b!own' } } };
const shares: Record<string, any> = {
  'https://share.test/reports': item('y2026', '2026', '2026-01-02T00:00:00Z', true),
  'https://host/sites/reports/Shared%20Documents/LFM/2026': item('y2026', '2026', '2026-01-02T00:00:00Z', true),
  'https://host/sites/reports/Shared%20Documents/LFM': item('top', 'LFM', '2026-01-01T00:00:00Z', true, 'root1'),
  'https://host/:f:/s/reports/Tok3n?e=x': item('y2025', '2025', '2025-01-02T00:00:00Z', true),
  'https://host-my/personal/alice/Documents': roots['b!own'],
  'https://share.test/mine': item('mine', 'mine.csv', '2026-10-20T00:00:00Z', false, 'root2', alices),
  'https://share.test/bobs': item('bobs', 'bobs.csv', '2026-10-20T00:00:00Z', false, 'bobroot', { driveId: 'b!bob', driveType: 'business', siteId: 'host,personal,bob' }),
};
const folders: Record<string, ReturnType<typeof item>[]> = {
  root1: [item('top', 'LFM', '2026-01-01T00:00:00Z', true, 'root1')],
  top: [item('y2026', '2026', '2026-01-02T00:00:00Z', true), item('y2025', '2025', '2025-01-02T00:00:00Z', true)],
  y2026: [item('a', 'AGING_A_1.csv', '2026-10-20T12:00:00Z', false, 'y2026'), item('b', 'AGING_B_2.csv', '2026-10-20T12:30:00Z', false, 'y2026'), item('c', 'AGING_A_0.csv', '2026-10-19T12:00:00Z', false, 'y2026')],
};
const content: Record<string, string> = { a: 'As-Of Date,10/20/2026\nCustomer,Open\nAcme,10\n', c: '{"@microsoft.graph.downloadUrl":"https://host/download/b?tempauth=t","uploadUrl":"https://outlook.office.com/upload/s9"}' };
const drives: Record<string, any> = {
  'b!d1': { driveType: 'documentLibrary', sharePointIds: { siteUrl: 'https://host/sites/reports', siteId: 'site1', webId: 'web1' } },
  'b!own': { driveType: 'business', owner: { user: { displayName: 'Alice Ames' } }, sharePointIds: { siteUrl: 'https://host-my/personal/alice', siteId: 'personal', webId: 'alice' } },
  'b!bob': { driveType: 'business', owner: { user: { displayName: 'Bob Bell' } }, sharePointIds: { siteUrl: 'https://host/personal/bob', siteId: 'personal', webId: 'bob' } },
};
const consumerFolder = { id: 'folder', name: 'Reports', folder: {}, parentReference: { driveId: 'b!consumer' } };
const consumerFile = { id: 'file', parentReference: { driveId: 'b!consumer', id: 'folder' }, '@microsoft.graph.downloadUrl': 'https://public.bn.files.1drv.com/download/a?authkey=personal' };
const mail = [
  { id: 'm1', subject: 'FW: Request successfully processed for DEMO SUPPLIER LLC', body: { contentType: 'text', content: 'The payment run is attached.' } },
  { id: 'm2', subject: 'Something else', body: { contentType: 'text', content: 'Lunch?' } },
];
const MIME = 'Subject: FW: Request successfully processed\r\n\r\nThe payment run is attached.\r\n';
const ticks = ['m365:mail:alice@demo.test', 'm365:site:host,site1,web1'];
const started = (logins: string[], owner = ALICE) => [{ seq: 1, op: 'create', by: owner }, { seq: 2, op: 'run', run: 1, runner: owner, initiator: owner, authority: { version: 1, owner, epoch: 1, workspace: 'w', logins } }];
let serial = 0;
function selected(logins: string[], owner = ALICE) {
  const seriesId = `selected-${++serial}`, dir = join(tmp, 'series', seriesId);
  saveTree({ ...tree(), series: { ...tree().series, [seriesId]: { name: seriesId, workspace: 'w' } } });
  saveSeriesSettings(dir, { version: 1, owner, epoch: 1, since: '', consent: { by: owner, at: '', workspace: 'w', logins, autonomous: false } });
  return { seriesId, series: () => dir, log: started(logins, owner) };
}
const inst = { id: 'w1', dir: instDir, seriesId: 'weekly', log: started(ticks), doc: { items: [{ id: 'pack', name: 'Pack', kind: 'output', file: null }] }, series: () => seriesDir, append: (_by: string, op: string, data: any) => { log.push({ op, data }); return { seq: log.length }; } } as unknown as Instance;
const run: AgentRun = { inst, n: 1, token: 'run' };
let call: (path: string, body?: unknown) => Promise<{ status: number; data: unknown } | null>;
let agentCall: typeof import('../src/agent-api.ts').agentCall;
let logins: typeof import('../src/logins.ts');
// The proxy's runs, by token, each the instance the run is for.
const runs = new Map<string, Instance>(), callRuns = new Map<string, import('../src/connections.ts').CallRun>();
// What OpenRouter and Exa were asked; a stream holds after its first event until the test lets it go on.
const asked: { path: string; auth?: string; key?: string | string[]; body: unknown }[] = [];
let held = Promise.resolve();
let sock = '', ca = '', proxy: Server;
const generations = new Map<string, { cost: number; wait404?: number; delay?: number; stall?: boolean; key?: string }>();
const m365 = () => logins.logins(ALICE).find(l => l.id === 'm365')!;

// A request as a run's tool makes it: CONNECT through the proxy with the run's token, then TLS to the host, trusting what the run
// trusts, and HTTP/1.1; `data` sees the answer as it comes, and `cut` hangs up at its first bytes, as a run cut then would.
async function via(method: string, url: string, o: { body?: string | Buffer | AsyncIterable<Buffer>; headers?: Record<string, string>; token?: string; data?: (b: Buffer) => void; path?: string; cut?: boolean } = {}): Promise<{ status: number; text: string; headers: IncomingHttpHeaders }> {
  const u = new URL(url), token = o.token ?? 'run';
  const socket = await new Promise<Socket>((ok, fail) => request({ socketPath: sock, method: 'CONNECT', path: `${u.hostname}:443`, headers: { 'proxy-authorization': `Basic ${Buffer.from(`rf:${token}`).toString('base64')}` } })
    .on('connect', (r, s) => r.statusCode === 200 ? ok(s) : fail(new Error(`CONNECT answered ${r.statusCode}`))).on('error', fail).end());
  const tls = tlsConnect({ socket, servername: u.hostname, ca, ALPNProtocols: ['http/1.1'] });
  return new Promise((ok, fail) => {
    const r = httpsRequest({ host: u.hostname, path: o.path ?? u.pathname + u.search, method, headers: { authorization: 'Bearer rf', ...o.headers }, createConnection: () => tls }, res => {
      const chunks: Buffer[] = [];
      res.on('data', b => {
        chunks.push(b);
        o.data?.(b);
        if (o.cut) (tls.destroy(), ok({ status: res.statusCode!, text: '', headers: res.headers }));
      }).on('end', () => ok({ status: res.statusCode!, text: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    r.on('error', fail);
    if (o.body && typeof o.body !== 'string' && !Buffer.isBuffer(o.body)) void (async () => {
      for await (const b of o.body) if (!r.write(b)) await once(r, 'drain');
      r.end();
    })().catch(fail);
    else r.end(o.body);
  });
}
const G = 'https://graph.microsoft.com/v1.0', json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

before(async () => {
  mkdirSync(join(instDir, 'working'), { recursive: true });
  mkdirSync(seriesDir, { recursive: true });
  graph = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x'), path = decodeURIComponent(u.pathname).replace(/^\/(v1\.0|beta)/, ''), send = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const base = `http://127.0.0.1:${(graph.address() as { port: number }).port}`;
    if (path === '/.well-known/openid-configuration') return send({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` });
    if (path === '/token') {
      let body = '';
      req.on('data', c => (body += c)).on('end', () => {
        const f = new URLSearchParams(body);
        // A Databricks login renews as Azure Databricks.
        if (f.get('scope')!.includes('2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/user_impersonation'))
          return f.get('refresh_token') === 'dbx' ? send({ access_token: 'dtok', refresh_token: 'dbx', expires_in: 3600 }) : send({ error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired.' }, 400);
        // A login made before the server asked for Mail.Send renews only with the permissions it was granted.
        if (f.get('refresh_token') === 'unconsented') return f.get('scope')!.includes('Mail.Send')
          ? send({ error: 'invalid_grant', suberror: 'consent_required', error_description: "AADSTS65001: The user or administrator has not consented to use the application with ID 'app'." }, 400)
          : (refreshes++, send({ access_token: 'tok', refresh_token: 'unconsented', expires_in: 3600, scope: 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Files.Read.All Sites.Read.All openid email' }));
        if (f.get('refresh_token') === 'mfa') return send({ error: 'interaction_required', suberror: 'basic_action', error_description: `AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access '${f.get('scope')!.includes('graph.microsoft.com') ? '00000003-0000-0000-c000-000000000000' : 'app'}'.` }, 400);
        if (f.get('refresh_token') === 'unassigned') return send({ error: 'invalid_grant', error_description: "AADSTS50105: Your administrator has configured the application ('app') to block users unless they are specifically granted ('assigned') access to the application." }, 400);
        if (f.get('refresh_token') === 'old-app') return send({ error: 'invalid_client', error_description: "AADSTS7000215: Invalid client secret provided for a secret added to app 'old'." }, 401);
        if (f.get('refresh_token') === 'our-secret') return send({ error: 'invalid_client', error_description: "AADSTS7000222: The provided client secret keys for app 'app' are expired." }, 401);
        if (f.get('grant_type') !== 'refresh_token' || f.get('refresh_token') !== `r${refreshes}`) return send({ error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired.' }, 400);
        refreshes++;
        send({ access_token: 'tok', refresh_token: `r${refreshes}`, expires_in: 3600 });
      });
      return;
    }
    // Links an answer gave: an upload session's and a result's chunk, each carrying its own token.
    if (path === '/download/a') return send({ downloaded: true, auth: req.headers.authorization ?? null });
    if (path === '/blob/chunk0') return void res.writeHead(200, { 'content-type': 'text/csv', 'x-auth': String(req.headers.authorization) }).end('customer,open\nAcme,10\n');
    // A Databricks warehouse: a statement's result as external links, and the catalogue.
    if (path.startsWith('/api/')) {
      if (req.headers.authorization !== 'Bearer dtok') return void res.writeHead(401).end();
      const result = { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'customer' }, { name: 'open' }] } }, result: { external_links: [{ chunk_index: 0, external_link: 'https://dbstorage1.blob.core.windows.net/blob/chunk0?sig=x' }] } };
      if (path === '/api/2.0/sql/statements' && req.method === 'POST') return void req.on('data', b => statements.push(JSON.parse(String(b)))).on('end', () => send(result));
      if (path === '/api/2.0/sql/statements/s1') return send(result);
      if (path === '/api/2.1/unity-catalog/catalogs') return send({ catalogs: [{ name: 'finance' }] });
      if (path === '/api/2.0/sql/warehouses/wh1') return send({ id: 'wh1', name: 'Finance' });
      return send({ error_code: 'NOT_FOUND' }, 404);
    }
    methods.push(req.method!);
    if (req.method !== 'GET') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c)).on('end', () => {
        const w = { method: req.method!, path, auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) };
        writes.push(w);
        if (path === '/upload/s1') return res.writeHead(201).end();
        if (w.auth !== 'Bearer tok') return void res.writeHead(401).end();
        if (path === '/drives/b!d1/items/y2026:/report.xlsx:/content') return send({ id: 'new1', name: 'report.xlsx', eTag: '"{NEW1},1"' }, 201);
        if (path === '/drives/b!d1/items/y2026:/big.xlsx:/content') return send({ id: 'big1', name: 'big.xlsx', description: 'x'.repeat(1 << 22) }, 201);
        if (path === '/drives/b!d1/items/a' && req.method === 'PATCH') return send({ id: 'a', eTag: '"{A},2"' });
        if (path === '/me/messages') return send({ id: 'd1' }, 201);
        if (path === '/me/messages/d1/attachments/createUploadSession') return send({ uploadUrl: 'https://outlook.office.com/upload/s1?tempauth=secret' }, 201);
        if (path === '/me/sendMail' || path === '/me/messages/d1/send') return void res.writeHead(202).end();
        send({ error: { code: 'invalidRequest', message: 'not here' } }, 400);
      });
      return;
    }
    seen.push(String(req.headers.authorization));
    if (req.headers.authorization !== 'Bearer tok') return void res.writeHead(401).end();
    let m;
    if (path === '/me/drive') return send({ id: 'b!own' });
    if (path === '/drives/b!consumer/items/folder') return send(consumerFolder);
    if (path === '/drives/b!consumer/items/file') return send(consumerFile);
    if (path === '/drives/b!consumer/items/folder/children') return send({ value: [consumerFile, { id: 'outside', parentReference: { driveId: 'b!consumer' }, '@microsoft.graph.downloadUrl': 'https://public.bn.files.1drv.com/download/outside?authkey=other' }] });
    if (path === '/drives/b!consumer/items/file/content') return void res.writeHead(302, { location: consumerFile['@microsoft.graph.downloadUrl'] }).end();
    if (path === '/drives/b!d1/root:/LFM/items(1).xlsx:') return send(item('a', 'items(1).xlsx', '2026-10-20T12:00:00Z', false, 'y2026'));
    if (path === '/drives/b!d1/root:/LFM/items(1).xlsx:/content') return void res.end('parenthesized filename');
    if ((m = /^\/shares\/u!([\w-]+)\/driveItem$/i.exec(path))) return send(shares[Buffer.from(m[1], 'base64url').toString()] ?? { error: { code: 'itemNotFound' } }, shares[Buffer.from(m[1], 'base64url').toString()] ? 200 : 404);
    if ((m = /^\/shares\/u!([\w-]+)\/items\/(\w+)\/children$/i.exec(path))) return send({ value: folders[m[2]] ?? [] });
    if ((m = /^\/shares\/u!([\w-]+)\/items\/(\w+)$/i.exec(path))) return send([item('top', 'LFM', '2026-01-01T00:00:00Z', true, 'root1'), ...Object.values(folders).flat()].find(i => i.id === m![2]) ?? { error: { code: 'itemNotFound' } }, 200);
    if ((m = /^\/sites\/[^/]+\/drives\/(b!\w+)\/items\/(\w+)$/i.exec(path))) return send(m[1] === 'b!own' ? { id: m[2], parentReference: { driveId: 'b!own', id: 'root2' } } : { error: { code: 'itemNotFound' } }, m[1] === 'b!own' ? 200 : 404);
    if ((m = /^\/drives\/b!d1\/(?:items\/(\w+)|root)\/(?:children|search\(q='\w+'\))$/i.exec(path))) return send({ value: folders[m[1] ?? 'root1'] ?? [] });
    // A file's content as Graph gives OneDrive's and SharePoint's: a redirect to its download address, at its drive's own site.
    if (path === '/drives/b!d1/items/b/content') return void res.writeHead(302, { location: 'https://host/download/a?tempauth=r' }).end();
    if ((m = /^\/drives\/b!d1\/items\/(\w+)\/content$/.exec(path))) return void res.writeHead(200, m[1] === 'c' ? { 'content-type': 'application/json' } : {}).end(content[m[1]]);
    if ((m = /^\/drives\/b!d1\/items\/(\w+)$/.exec(path))) return send(m[1] === 'root1' ? roots['b!d1'] : { ...[...Object.values(folders).flat()].find(i => i.id === m![1]), ...(m[1] === 'a' && { '@microsoft.graph.downloadUrl': 'https://host/download/a?tempauth=t' }) });
    if ((m = /^\/(?:drives\/(b!\w+)|sites\/[^/]+\/drives\/(b!\w+)|users\/alice@demo\.test\/drive)\/root$/i.exec(path))) return send(roots[m[1] ?? m[2] ?? 'b!own']);
    if ((m = /^\/drives\/(b!\w+)$/.exec(path)) && drives[m[1]]) return send({ id: m[1], ...drives[m[1]] });
    if (path === '/sites/host,site1,web1') return send({ id: 'host,site1,web1', displayName: 'Reports' });
    if (path === '/sites/host,siter,webr') return send({ error: { code: 'accessDenied', message: 'not a site member' } }, 403);
    if (path === '/drives/b!d1/root:/LFM:') return send(item('top', 'LFM', '2026-01-01T00:00:00Z', true, 'root1'));
    if (path === '/me/messages') return send({ value: mail });
    if (path === '/me/messages/m1/$value') return void res.writeHead(200, { 'content-type': 'message/rfc822' }).end(MIME);
    // A draft to the bank, with the pack attached.
    if (path === `/users/${AP}/mailFolders/inbox`) return send({ id: 'inbox' });
    if (path === '/sites/demo.sharepoint.com:/sites/Finance') return send({ id: 'host,site2,web2', displayName: 'Finance' });
    send({ error: { code: 'itemNotFound', message: 'not here' } }, 404);
  });
  await new Promise<void>(ok => graph.listen(0, '127.0.0.1', ok));
  // OpenRouter and Exa, whose answers say what they cost: whole, streamed, via /api/v1/generation when cut or inline-costless, or Exa's costDollars.
  services = createServer(async (req, res) => {
    const chunks = await Array.fromAsync(req as AsyncIterable<Buffer>), body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    asked.push({ path: req.url!, auth: req.headers.authorization, key: req.headers['x-api-key'], body });
    if (req.url?.startsWith('/api/v1/generation?')) {
      const id = new URL(req.url, 'http://x').searchParams.get('id')!;
      const g = generations.get(id);
      if (!g) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":404}}');
      if (g.delay) await new Promise(ok => setTimeout(ok, g.delay));
      if (g.key && req.headers.authorization !== `Bearer ${g.key}`) return void res.writeHead(404).end('{}');
      if (g.wait404 && g.wait404-- > 0) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":404}}');
      if (g.stall) return void res.writeHead(200, { 'content-type': 'application/json' }).write('{"data":');
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { id, total_cost: g.cost, usage: g.cost } }));
    }
    if (body?.user === 'reset-before-headers') return req.socket.destroy();
    if (req.url === '/api/v1/edge-head') return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync('{"usage":{"cost":1}}'));
    if (body?.user === 'malformed-json') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"usage":');
    if (body?.user === 'compressed-error') return void res.writeHead(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync('{"error":'));
    if (body?.user === 'malformed-sse') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {broken\n\ndata: {"usage":{"cost":0.222}}\n\n');
    if (body?.user === 'broken-gzip') return void res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }).end('not gzip');
    if (body?.user === 'held-json') {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{"choices":[');
      await held;
      if (!res.destroyed) res.end(']}');
      return;
    }
    if (body?.user === 'gzip-sse') {
      return void res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }).end(gzipSync('data: {"usage":{"cost":0.123456}}\n\ndata: [DONE]\n\n'));
    }
    const stream = async (genId: string, first: object, ...events: object[]) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-generation-id': genId }).write(`: OPENROUTER PROCESSING\n\ndata: ${JSON.stringify(first)}\n\n`);
      await held;
      if (!res.destroyed) res.end(`${events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`);
    };
    if (req.url === '/api/v1/empty') return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end();
    if (req.url === '/api/v1/corrupt') return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0]));
    if (req.url === '/api/v1/odd') return void res.socket!.end('HTTP/1.1 099 Odd\r\ncontent-length: 0\r\n\r\n');
    if (req.url === '/api/v1/messages' && body?.stream === false) {
      const genId = body.metadata?.gen ?? 'gen-msg-sync';
      return void res.writeHead(200, { 'content-type': 'application/json', 'x-generation-id': genId }).end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Sync' }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 500 },
      }));
    }
    if (req.url === '/api/v1/messages') return stream(body?.metadata?.gen ?? 'gen-msg', { type: 'message_start', message: { usage: { input_tokens: 0 } } }, { type: 'message_delta', usage: { output_tokens: 3, cost: 0.002 } }, { type: 'message_stop' });
    if (req.url === '/api/v1/responses') return stream('gen-resp', { type: 'response.created', response: { id: 'gen-resp', usage: null } }, { type: 'response.completed', response: { id: 'gen-resp', usage: { cost: 0.004 } } });
    if (req.url === '/api/v1/chat/completions' && body?.stream) return stream(body.user ?? 'gen-chat-stream', { id: body.user ?? 'gen-chat-stream', choices: [{ delta: { content: 'Part ' } }] }, { id: body.user ?? 'gen-chat-stream', choices: [], usage: { cost: 0.009 } });
    if (req.url === '/api/v1/embeddings') return void res.writeHead(200, { 'content-type': 'application/json', 'x-generation-id': body?.user ?? 'gen-emb' }).end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', embedding: [0.1, 0.2] }], usage: { prompt_tokens: 500, total_tokens: 500 } }));
    if (req.url === '/api/v1/audio/speech') return void res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-generation-id': body?.user ?? 'gen-tts' }).end(Buffer.alloc(128, 7));
    if (req.url === '/api/v1/images') return void res.writeHead(200, { 'content-type': 'application/json', 'x-generation-id': 'gen-img' }).end(JSON.stringify({ data: [{ b64_json: 'AA==' }], usage: body?.user === 'no-cost' ? {} : { cost: 0.04 } }));
    if (req.url === '/contents') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [{ url: 'https://a.test', text: 'x' }], ...(body?.livecrawl !== 'omit-cost' && { costDollars: { total: 0.002 } }) }));
    if (req.url?.startsWith('/websets/')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'ws_1', costDollars: { total: 0.003 } }));
    const answer = req.url === '/search' ? { results: [], costDollars: { total: 0.005 } } : req.url === '/api/v1/models' ? { data: [] } : { choices: [{ message: { content: 'Hello' } }], usage: { cost: 0.001 } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise<void>(ok => services.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(graph.address() as { port: number }).port}`;
  Object.assign(process.env, { OPENROUTER_API_KEY: 'the-openrouter-key', EXA_API_KEY: 'the-exa-key', RF_OIDC_ISSUER: base, RF_OIDC_CLIENT_ID: 'app', RF_PUBLIC_URL: 'http://127.0.0.1:1', RF_M365_SCOPES: 'Mail.ReadWrite Mail.ReadWrite.Shared Mail.Send Mail.Send.Shared Files.ReadWrite.All Sites.Read.All' });
  const { initSystem } = await import('../src/system.ts');
  const { upsertUser } = await import('../src/auth.ts');
  const { openSkills, pushSkill } = await import('../src/skills.ts');
  const { filesOf, standIns } = await import('./push.ts');
  const { endpoints } = await import('../src/connections/graph.ts');
  const c = await import('../src/connections.ts'), { serveSandboxes } = await import('../src/sandbox.ts');
  agentCall = (await import('../src/agent-api.ts')).agentCall;
  logins = await import('../src/logins.ts');
  initSystem(tmp);
  openStore(tmp);
  saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [] } }, series: { weekly: { name: 'Weekly', workspace: 'w' } } });
  upsertUser(ALICE, { role: 'user' });
  openSkills(tmp);
  for (const id of ['mail-report', 'onedrive-report', 'portal', 'tool']) pushSkill(id, filesOf(join(standIns, id)), ALICE);
  writeJson('connections.json', {
    graph: { type: 'graph', updated_by: 'admin', updated_at: '2026-10-01T00:00:00Z' },
  });
  await c.setConnection('adb', { type: 'databricks' }, 'admin');
  endpoints.graph = base;
  for (const host of ['graph.microsoft.com', 'adb-1.azuredatabricks.net', 'host', 'outlook.office.com', 'dbstorage1.blob.core.windows.net']) c.upstreams[host] = base;
  for (const host of ['openrouter.ai', 'api.exa.ai']) c.upstreams[host] = `http://127.0.0.1:${(services.address() as { port: number }).port}`;
  logins.saveLogin(ALICE, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: ALICE, since: '2026-11-02T00:00:00Z', offers: [
    { id: `m365:mail:${ALICE}`, name: 'Mailbox' }, { id: 'm365:onedrive', name: 'OneDrive' }, { id: 'm365:site:host,site1,web1', name: 'SharePoint Reports' },
  ] }, 'r0');
  logins.saveLogin(ALICE, { id: 'adb', kind: 'databricks', name: 'Databricks adb', account: ALICE, since: '2026-11-03T00:00:00Z', offers: [{ id: 'adb:adb-1.azuredatabricks.net/wh1', name: 'Warehouse Finance, adb-1.azuredatabricks.net' }] }, 'dbx');
  ca = (await import('../src/ca.ts')).bundle();
  sock = join(tmp, 'rf.sock');
  proxy = serveSandboxes({
    agent: async (_q, s) => void s.writeHead(404).end(),
    run: token => {
      if (!runs.has(token)) return undefined;
      if (!callRuns.has(token)) callRuns.set(token, { inst: runs.get(token)!, runner: runs.get(token)!.log.find(e => e.op === 'run')!.runner as string, n: 1, links: new Map(), cost: 0 });
      const r = callRuns.get(token)!;
      return { egress(h, ok) { egressChecks.push([h, ok]); }, browsers: () => { throw new Error('no browsers here'); }, intercepts: h => c.intercepts(r, h), call: (h, q, s) => c.call(r, h, q, s) };
    },
  }).listen(sock);
  runs.set('run', inst);
  call = (path, body) => agentCall(run, path, body === undefined ? 'GET' : 'POST', async () => Buffer.from(JSON.stringify(body ?? {})));
});

after(() => {
  for (const s of [graph, services, proxy]) {
    s.close();
    s.closeAllConnections();
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(() => {
  saveSeriesSettings(seriesDir, { version: 1, owner: ALICE, epoch: 1, since: '', consent: { by: ALICE, at: '', workspace: 'w', logins: ticks, autonomous: false } });
});

const egressChecks: [string, boolean][] = [];
const share = (link: string) => `/shares/u!${Buffer.from(link).toString('base64url')}`;
const calls = () => log.filter(e => e.op === 'call').map(e => {
  assert.equal(typeof e.data.startedAt, 'string', 'every op:call records startedAt');
  assert.ok(Number.isFinite(Date.parse(e.data.startedAt)), 'op:call startedAt is a valid timestamp');
  const { startedAt: _startedAt, ...rest } = e.data;
  return rest;
});

test("rollforward's certificates are always DER that parses: a thousand hosts' each load and CA cache stays LRU-bounded", async () => {
  const { caCacheSize, contextFor } = await import('../src/ca.ts');
  for (let i = 0; i < 1000; i++) contextFor(`host${i}.test`);
  assert.ok(caCacheSize() <= 256, `CA TLS context cache must stay bounded (got ${caCacheSize()})`);
});

test("a run reads a ticked SharePoint library at Graph's own address, as Graph answers, with its runner's token put in for the run's own", async () => {
  const folder = await via('GET', `${G}${share('https://share.test/reports')}/driveItem`);
  assert.deepEqual([folder.status, JSON.parse(folder.text).name], [200, '2026']);
  assert.deepEqual(JSON.parse((await via('GET', `${G}/drives/b!d1/items/y2026/children`)).text).value.map((i: any) => i.name), ['AGING_A_1.csv', 'AGING_B_2.csv', 'AGING_A_0.csv']);
  assert.equal((await via('GET', `${G}/drives/b!d1/items/a/content`)).text, content.a);
  assert.ok(seen.length && seen.every(a => a === 'Bearer tok'), "Graph saw the runner's token, never the run's stand-in");
  assert.deepEqual(calls().at(-1)!, { run: 1, name: 'graph', method: 'GET', path: '/v1.0/drives/b!d1/items/a/content', status: 200, bytes: content.a.length });
  assert.ok(methods.length && methods.every(m => m === 'GET'));
  assert.equal(logins.secret(ALICE, 'm365'), 'r1', 'the refresh token turned over and was sealed again');
});

test('a failed parent or site lookup fails the request, not its ticks, and is retried without a cached denial', async () => {
  const fetch = globalThis.fetch, login = m365();
  try {
    for (const lookup of ['parent', 'site']) for (const failure of [429, 500, 'timeout', 403, 404]) {
      const drive = `lookup-${lookup}-${failure}`, link = `https://share.test/${drive}`, token = drive;
      const tick = lookup === 'parent' ? `m365:item:${drive}/top` : 'm365:site:host,site1,web1';
      shares[link] = item('leaf', 'leaf.csv', '', false, 'middle', { ...lib, driveId: drive });
      logins.saveLogin(ALICE, { ...login, offers: [...login.offers, { id: tick, name: tick }] });
      runs.set(token, { ...inst, ...selected([tick]) } as unknown as Instance);
      let failed = false;
      globalThis.fetch = async (input, init) => {
        const u = new URL(String(input));
        if (u.pathname === `/v1.0/drives/${drive}/items/middle` || u.pathname === `/v1.0/drives/${drive}`) {
          const parent = u.pathname.endsWith('/middle');
          if (!failed && parent === (lookup === 'parent')) {
            failed = true;
            if (failure === 'timeout') throw new DOMException('lookup timed out', 'TimeoutError');
            return Response.json({ error: { message: 'lookup failed' } }, { status: failure as number });
          }
          return Response.json(parent ? { parentReference: { id: 'top' } } : drives['b!d1']);
        }
        return fetch(input, init);
      };
      const read = () => via('GET', `${G}${share(link)}/driveItem`, { token });
      const denied = failure === 403 || failure === 404, first = await read();
      assert.equal(first.status, denied ? 403 : 502, `${drive}: ${first.text}`);
      assert.equal((await read()).status, 200, drive);
    }
  } finally {
    globalThis.fetch = fetch;
    logins.saveLogin(ALICE, login);
  }
});

test("a drive whose site Graph didn't say, as when it refused the lookup, is looked up again the next time", async () => {
  shares['https://share.test/d2'] = item('d2', 'd2.csv', '2026-10-20T00:00:00Z', false, 'd2root', { driveId: 'b!d2', driveType: 'documentLibrary', siteId: '' });
  const read = () => via('GET', `${G}${share('https://share.test/d2')}/driveItem`);
  assert.match((await read()).text, /is in no folder, file or SharePoint site ticked/);
  drives['b!d2'] = drives['b!d1'];
  assert.equal((await read()).status, 200, 'its site ticked, it reads');
});

test("the proxy refuses, with a plain 403 and why, what isn't ticked: the runner's OneDrive unticked, anyone else's, an unticked mailbox, a path climbing out, the rest of Graph", async () => {
  const refused = async (path: string, why: RegExp, headers?: Record<string, string>) => {
    const r = await via('GET', path.startsWith('https:') ? path : `${G}${path}`, { headers });
    assert.equal(r.status, 403, path);
    assert.match(r.text, why, path);
  };
  await refused('/me/drive/root/children', /is in no folder, file or SharePoint site ticked for this instance/);
  await refused(`${share('https://share.test/bobs')}/driveItem/content`, /is in no folder, file or SharePoint site ticked/);
  await refused(`/users/${AP}/messages`, /m365:mail:ap@demo.test is outside this run's selected series credentials/);
  await refused(`/me/messages/../../users/${AP}/messages`, /m365:mail:ap@demo.test is outside this run's selected series credentials/);
  await refused('/users', /the graph connection reaches mailboxes, and folders, files and SharePoint sites ticked for this instance, not \/users/);
  await refused('https://graph.microsoft.com/v2.0/me/messages', /Microsoft Graph, under \/v1.0\/ or \/beta\//);
  for (const out of ["/sites/host,site1,web1/getByPath(path='/sites/HR')/drive/root/children", "/sites/host,site1,web1/microsoft.graph.getByPath(path='/sites/HR')"]) await refused(out, /getByPath reaches any site by its path/);
  for (const out of ['/drives/b!d1/recent()', "/drives/b!d1/search(q='pay')", '/me/drive/sharedWithMe()', '/drives/b!d1/following', '/sites/host,site1,web1/drive/recent()', "/sites/host,site1,web1/drives/b!d1/search(q='pay')", '/sites/host,site1,web1/Drive/recent()', "/sites/host,site1,web1/Drives/b!d1/search(q='pay')"]) await refused(out, /lists other drives' items too/);
  for (const out of ['/sites/host,site1,web1/lists/l1/drive/sharedWithMe()', '/sites/host,site1,web1/lists/l1/Drive/recent()']) await refused(out, /read a library's files through \/drives\/ID/);
  for (const out of ['/sites/host,site1,web1/Drives/b!own/items/secret/content', '/sites/host,site1,web1/drives/b!own']) await refused(out, /is in no folder, file or SharePoint site ticked/);
  await refused('/sites/host,site1,web1/Drives/b!own/items/otp/832417', /\[REDACTED\] is in no folder/);
  assert.doesNotMatch(JSON.stringify(calls().at(-1)), /832417/);
  assert.equal((await via('PUT', `${G}/sites/host,site1,web1/Drives/b!own/items/secret/content`, { body: 'x' })).status, 403);
  for (const out of ["/sites/host,site1,web1/drives('b!own')", `${share('https://share.test/reports')}/items('y2025')/children`]) await refused(out, /name resources as \/drives\/ID/);
  await refused(`/Users/${AP}/Messages`, /m365:mail:ap@demo.test is outside this run's selected series credentials/);
  await refused('/sites/host,site1,web1/sites/other', /subsites are ticked by themselves/);
  await via('GET', `${G}/sites/host,site1,web1/drives`);
  assert.deepEqual([calls().at(-1)!.path, calls().at(-1)!.refused], ['/v1.0/sites/host,site1,web1/drives', undefined], "a ticked site's libraries, listed");
  for (const out of ['/drives/b!d1/items/y2026/children/zzz', "/drives/b!d1/items/y2026/children('zzz')", '/drives/b!d1/items/y2026/children(zzz)/content']) await refused(out, /not under another's children/);
  for (const out of ['/drives/b!d1/root:/Reports/y2026%2F..%2F..%2Fx.csv:/content', '/me/messages/', '/me//messages']) await refused(out, /each part of the path is a name/);
  await refused('/me/messages', /no X-HTTP-Method header, and no Prefer that redeems a sharing link/, { prefer: 'redeemSharingLink' });
  await refused('/me/messages', /no X-HTTP-Method header/, { 'x-http-method-override': 'DELETE' });
  await refused('/me/messages', /no X-HTTP-Method header/, { 'x-method-override': 'DELETE' });
  assert.deepEqual(calls().at(-1), { run: 1, name: 'graph', method: 'GET', path: '/v1.0/me/messages', status: 403, bytes: 0, refused: 'no X-HTTP-Method header, and no Prefer that redeems a sharing link' });
  assert.equal((await via('GET', `${G}/me/messages`, { headers: { prefer: 'outlook.body-content-type="text"' } })).status, 200);
});

test('a malformed request target is refused and logged, and the proxy keeps serving', async () => {
  const { call } = await import('../src/connections.ts');
  await assert.doesNotReject(call({ inst, runner: ALICE, n: 1, links: new Map(), cost: 0 }, 'openrouter.ai', { url: '//[', method: 'GET' } as any, { writeHead: () => ({ end() {} }) } as any));
  const r = await via('GET', 'https://openrouter.ai/', { path: '//[' });
  assert.equal(r.status, 403);
  assert.deepEqual(calls().at(-1), { run: 1, name: 'openrouter.ai', method: 'GET', path: '//[', status: 403, bytes: 0, refused: 'invalid request target: //[' });
  assert.equal((await via('GET', 'https://openrouter.ai/api/v1/models')).status, 200);
});

test('a request is for the host it was sent to, over https: a target naming another, such as //elsewhere.test/…, or http://, is refused before anything is put in', async () => {
  const before = seen.length, r = await via('GET', `${G.replace('/v1.0', '')}//elsewhere.test/v1.0/me/messages`);
  assert.deepEqual([r.status, r.headers['content-type'], JSON.parse(r.text)], [403, 'application/json; charset=utf-8', { error: { code: 'rf_proxy', message: 'graph.microsoft.com takes requests for https://graph.microsoft.com, not https://elsewhere.test' } }]);
  const clear = await via('GET', G, { path: 'http://graph.microsoft.com/v1.0/me/messages' });
  assert.deepEqual([clear.status, clear.headers['content-type'], JSON.parse(clear.text)], [403, 'application/json; charset=utf-8', { error: { code: 'rf_proxy', message: 'graph.microsoft.com takes requests for https://graph.microsoft.com, not http://graph.microsoft.com' } }], 'its token would go in the clear');
  assert.equal(seen.length, before, 'nothing reached Graph, or went on with its token');
});

test("a run reads a ticked mailbox whole: messages with their bodies, and a message's MIME", async () => {
  assert.deepEqual(JSON.parse((await via('GET', `${G}/me/messages?$select=subject,body`)).text).value.map((m: any) => m.body.content), ['The payment run is attached.', 'Lunch?']);
  const mime = await via('GET', `${G}/me/messages/m1/$value`);
  assert.deepEqual([mime.text, mime.headers['content-type']], [MIME, 'message/rfc822']);
  assert.deepEqual(calls().slice(-2).map(e => e.path), ['/v1.0/me/messages?$select=subject,body', '/v1.0/me/messages/m1/$value']);
  assert.equal((await via('GET', 'https://graph.microsoft.com/beta/me/messages/m1/$value')).text, MIME, 'beta as v1.0');
});

test('a person adds, in one box, a mailbox by its address, a site by its link, and a folder or file by any link to it', async () => {
  const { offer } = await import('../src/connections/graph.ts'), before = m365().offers.length;
  await offer(ALICE, 'AP@demo.test');
  await offer(ALICE, 'https://demo.sharepoint.com/sites/Finance/');
  await offer(ALICE, 'https://host/:f:/r/sites/reports/Shared%20Documents/LFM/2026?csf=1&web=1&e=abc');
  await offer(ALICE, 'https://host/sites/reports/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2Freports%2FShared%20Documents%2FLFM&viewid=v');
  await offer(ALICE, 'https://host/:f:/s/reports/Tok3n?e=x');
  await offer(ALICE, 'https://host-my/personal/alice/Documents');
  await offer(ALICE, 'https://host/sites/reports/Shared%20Documents/LFM/2026');
  await assert.rejects(offer(ALICE, 'ceo@demo.test'), /404/);
  await assert.rejects(offer(ALICE, 'https://host/sites/reports/nothing/here'), /404/);
  await assert.rejects(offer(ALICE, 'Finance'), /a mailbox address, or a link/);
  assert.deepEqual(m365().offers.slice(before), [
    { id: `m365:mail:${AP}`, name: `Mailbox ${AP}` }, { id: 'm365:site:host,site2,web2', name: 'Site Finance' },
    { id: 'm365:item:b!d1/top', name: 'Folder LFM, Reports' }, { id: 'm365:item:b!d1/y2025', name: 'Folder 2025, Reports' },
    { id: 'm365:item:b!own/root2', name: "Alice Ames's OneDrive" }, { id: 'm365:item:b!d1/y2026', name: 'Folder 2026, Reports' },
  ], 'the same item again replaces its offer');
});

test('adding a shared folder or file succeeds without site membership or on consumer OneDrive, and encodes # and ? in ?id= segments', async () => {
  const { offer } = await import('../src/connections/graph.ts'), was = m365();
  drives['b!restr'] = { driveType: 'documentLibrary', sharePointIds: { siteUrl: 'https://host/sites/RestrictedSite', siteId: 'siter', webId: 'webr' } };
  drives['b!pers'] = { driveType: 'personal', owner: { user: { displayName: 'Sam Consumer' } } };
  shares['https://host/:f:/s/RestrictedSite/TokShared'] = { id: 'sh1', name: 'Vendor Pack', folder: {}, parentReference: { driveId: 'b!restr' } };
  shares['https://onedrive.live.com/redir?resid=1'] = { id: 'p1', name: 'Receipt.pdf', file: {}, parentReference: { driveId: 'b!pers' } };
  shares['https://host/sites/reports/Shared%20Documents/2026%20%231%3Fdraft'] = { id: 'h1', name: '2026 #1?draft', folder: {}, parentReference: { driveId: 'b!d1' } };
  try {
    await offer(ALICE, 'https://host/:f:/s/RestrictedSite/TokShared');
    await offer(ALICE, 'https://onedrive.live.com/redir?resid=1');
    await offer(ALICE, 'https://host/sites/reports/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2Freports%2FShared%20Documents%2F2026%20%231%3Fdraft');
    assert.deepEqual(m365().offers.slice(was.offers.length), [
      { id: 'm365:item:b!restr/sh1', name: 'Folder Vendor Pack, RestrictedSite' },
      { id: 'm365:item:b!pers/p1', name: "File Receipt.pdf, Sam Consumer's OneDrive" },
      { id: 'm365:item:b!d1/h1', name: 'Folder 2026 #1?draft, Reports' },
    ]);
  } finally {
    logins.saveLogin(ALICE, was);
  }
});

test('adding Microsoft 365 sources keeps concurrent adds and removals and never restores a signed-out login', async () => {
  const { offer, scope } = await import('../src/connections/graph.ts');
  await (await import('../src/entra.ts')).token(ALICE, 'm365', scope());
  const fetch = globalThis.fetch, login = m365(), secret = logins.secret(ALICE, 'm365');
  try {
    for (const change of ['add', 'remove', 'signout']) {
      logins.saveLogin(ALICE, login, secret);
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let waiting = 0;
      globalThis.fetch = async (input, init) => {
        if (/\/users\/race[12]@demo.test\/mailFolders\/inbox$/.test(decodeURIComponent(new URL(String(input)).pathname))) {
          if (++waiting === (change === 'add' ? 2 : 1)) entered.resolve();
          await release.promise;
          return Response.json({ id: 'inbox' });
        }
        return fetch(input, init);
      };
      const pending = [offer(ALICE, 'race1@demo.test')];
      if (change === 'add') pending.push(offer(ALICE, 'race2@demo.test'));
      await entered.promise;
      if (change === 'remove') logins.unoffer(ALICE, 'm365', login.offers[0].id);
      if (change === 'signout') logins.signOut(ALICE, 'm365');
      release.resolve();
      await Promise.all(pending);
      if (change === 'signout') assert.equal(m365(), undefined);
      else assert.deepEqual(m365().offers.map(o => o.id), [
        ...login.offers.filter(o => change !== 'remove' || o.id !== login.offers[0].id).map(o => o.id),
        'm365:mail:race1@demo.test', ...(change === 'add' ? ['m365:mail:race2@demo.test'] : []),
      ], change);
    }
  } finally {
    globalThis.fetch = fetch;
    logins.saveLogin(ALICE, login, secret);
  }
});

test("a ticked folder reaches what's under it, at any depth, and a search within it; not its parent, a sibling, or a search of the whole drive", async () => {
  runs.set('run2', { ...inst, ...selected(['m365:item:b!d1/y2026']) } as unknown as Instance);
  const get = (path: string) => via('GET', `${G}${path}`, { token: 'run2' });
  assert.deepEqual(JSON.parse((await get('/drives/b!d1/items/y2026/children')).text).value.map((i: any) => i.id), ['a', 'b', 'c']);
  assert.equal((await get('/drives/b!d1/items/a/content')).text, content.a, 'a file under it');
  assert.equal((await get("/drives/b!d1/items/y2026/search(q='AGING')")).status, 200);
  for (const out of ['/drives/b!d1/items/top/children', '/drives/b!d1/items/y2025/children', "/drives/b!d1/root/search(q='AGING')", '/drives/b!d1/root:/LFM:/children'])
    assert.match((await get(out)).text, /is in no folder, file or SharePoint site ticked/, out);
  assert.equal(JSON.parse((await get(`${share('https://share.test/reports')}/driveItem`)).text).id, 'y2026', 'the ticked folder, shared');
  assert.equal(JSON.parse((await get(`${share('https://share.test/reports').replace('/shares/', '/Shares/')}/DriveItem`)).text).id, 'y2026', 'resource case is normalized without changing the base64url share token');
  assert.equal((await get('/drives/b!d1/root:/LFM/items(1).xlsx:/content')).text, 'parenthesized filename', 'a filename is not an OData resource key');
  for (const out of [`${share('https://share.test/reports')}/items/y2025/children`, `${share('https://share.test/reports')}/Items/y2025/children`, `${share('https://share.test/reports').replace('/shares/', '/Shares/')}/Items/y2025/children`])
    assert.match((await get(out)).text, /is in no folder, file or SharePoint site ticked/, out);
  for (const out of [`${share('https://share.test/reports')}/site/drive/root/children`, `${share('https://share.test/reports')}/list/items`]) assert.match((await get(out)).text, /reaches past what is ticked/, out);
});

test("links an answer gave go through for that run alone, as they are, with no credential put in, and logged without their token", async () => {
  const item = JSON.parse((await via('GET', `${G}/drives/b!d1/items/a`)).text);
  const download = await via('GET', item['@microsoft.graph.downloadUrl'], { headers: { authorization: '' } });
  assert.deepEqual(JSON.parse(download.text), { downloaded: true, auth: null });
  assert.deepEqual(calls().at(-1)!, { run: 1, name: 'graph', method: 'GET', path: 'https://host/download/a', status: 200, bytes: download.text.length });
  runs.set('other', inst);
  await assert.rejects(via('GET', item['@microsoft.graph.downloadUrl'], { token: 'other' }), /CONNECT answered 403/, "another run's, whose proxy doesn't end its host");
  assert.equal((await via('GET', `${G}/drives/b!d1/items/c/content`)).status, 200, 'a JSON file of links');
  assert.equal((await via('GET', 'https://host/download/b?tempauth=t')).status, 403, "not a link an answer gave, only a file's content");
});

test('an answer’s links stop when their source is unticked or their runner can no longer lend', async () => {
  const { upsertUser } = await import('../src/auth.ts');
  for (const source of ['download', 'redirect', 'upload']) {
    const token = `revoke-${source}`, own = { ...inst, ...selected(ticks) } as unknown as Instance;
    runs.set(token, own);
    const answer = await via(source === 'upload' ? 'POST' : 'GET', `${G}${source === 'upload' ? '/me/messages/d1/attachments/createUploadSession' : `/drives/b!d1/items/${source === 'redirect' ? 'b/content' : 'a'}`}`, { token, ...(source === 'upload' && json({ AttachmentItem: { attachmentType: 'file', name: 'pack.xlsx', size: 9 } })) });
    assert.equal(answer.status, source === 'upload' ? 201 : source === 'redirect' ? 302 : 200);
    const link = source === 'redirect' ? answer.headers.location! : JSON.parse(answer.text)[source === 'upload' ? 'uploadUrl' : '@microsoft.graph.downloadUrl'];
    let activeToken = token;
    const request = () => via(source === 'upload' ? 'PUT' : 'GET', link, { token: activeToken, headers: { authorization: '' }, ...(source === 'upload' && { body: 'PK pack!!' }) });
    assert.equal((await request()).status, source === 'upload' ? 201 : 200);
    const before = writes.length;
    saveSeriesSettings(own.series(), { ...seriesSettings(own.series()), epoch: 2, consent: { by: ALICE, at: '', workspace: 'w', logins: ticks.filter(t => t !== (source === 'upload' ? `m365:mail:${ALICE}` : 'm365:site:host,site1,web1')), autonomous: false } });
    const unticked = await request();
    assert.equal(unticked.status, 403, source);
    assert.match(unticked.text, /series authority has ended/);
    assert.deepEqual(calls().at(-1), { run: 1, name: 'graph', method: source === 'upload' ? 'PUT' : 'GET', path: link.split('?')[0], status: 403, bytes: 0, refused: unticked.text.trim() });
    assert.equal(writes.length, before, 'no unticked upload reached its host');
    activeToken = `${token}-disabled`;
    runs.set(activeToken, { ...inst, ...selected(ticks) } as unknown as Instance);
    await via(source === 'upload' ? 'POST' : 'GET', `${G}${source === 'upload' ? '/me/messages/d1/attachments/createUploadSession' : `/drives/b!d1/items/${source === 'redirect' ? 'b/content' : 'a'}`}`, { token: activeToken, ...(source === 'upload' && json({ AttachmentItem: { attachmentType: 'file', name: 'pack.xlsx', size: 9 } })) });
    assert.equal((await request()).status, source === 'upload' ? 201 : 200);
    const beforeDisabled = writes.length;
    upsertUser(ALICE, { disabled: true });
    try {
      const disabled = await request();
      assert.equal(disabled.status, 403, source);
      assert.match(disabled.text, /series authority has ended/);
    } finally {
      upsertUser(ALICE, { disabled: false });
    }
    assert.equal(writes.length, beforeDisabled, 'no disabled upload reached its host');
  }
});

test("a file's content redirected to its download address, at its drive's own site, goes through for that run alone, as the address on its driveItem does", async () => {
  runs.set('run4', inst);
  const redirect = await via('GET', `${G}/drives/b!d1/items/b/content`, { token: 'run4' });
  assert.deepEqual([redirect.status, redirect.headers.location], [302, 'https://host/download/a?tempauth=r'], "Graph's answer, as it is");
  const download = await via('GET', redirect.headers.location!, { token: 'run4', headers: { authorization: '' } });
  assert.deepEqual(JSON.parse(download.text), { downloaded: true, auth: null });
  assert.deepEqual(calls().slice(-2).map(e => [e.path, e.status]), [['/v1.0/drives/b!d1/items/b/content', 302], ['https://host/download/a', 200]]);
  await assert.rejects(via('GET', redirect.headers.location!, { token: 'other' }), /CONNECT answered 403/, "another run's");
});

for (const source of ['metadata', 'redirect']) test(`a consumer OneDrive ${source} grants only its exact download URL under a ticked offer`, async () => {
  const { offer } = await import('../src/connections/graph.ts');
  const { upstreams } = await import('../src/connections.ts');
  drives['b!consumer'] = { driveType: 'personal', owner: { user: { displayName: 'Consumer' } } };
  shares['https://1drv.ms/f/reports'] = consumerFolder;
  await offer(ALICE, 'https://1drv.ms/f/reports');
  const tick = 'm365:item:b!consumer/folder', token = `consumer-${source}`;
  const own = { ...inst, ...selected([tick]) } as unknown as Instance;
  runs.set(token, own);
  upstreams['public.bn.files.1drv.com'] = `http://127.0.0.1:${(graph.address() as { port: number }).port}`;
  const answer = await via('GET', `${G}/drives/b!consumer/items/${source === 'metadata' ? 'folder/children' : 'file/content'}`, { token });
  assert.equal(answer.status, source === 'metadata' ? 200 : 302);
  const link = source === 'metadata' ? JSON.parse(answer.text).value[0]['@microsoft.graph.downloadUrl'] : answer.headers.location!;
  const download = await via('GET', link, { token, headers: { authorization: '' } });
  assert.deepEqual(JSON.parse(download.text), { downloaded: true, auth: null });
  for (const url of [link.replace('personal', 'different'), 'https://public.bn.files.1drv.com/download/outside?authkey=other'])
    assert.equal((await via('GET', url, { token })).status, 403);
  runs.set(`consumer-other-${source}`, own);
  await assert.rejects(via('GET', link, { token: `consumer-other-${source}` }), /CONNECT answered 403/);
  saveSeriesSettings(own.series(), { ...seriesSettings(own.series()), epoch: 2, consent: { by: ALICE, at: '', workspace: 'w', logins: [], autonomous: false } });
  assert.equal((await via('GET', link, { token })).status, 403);
});

test('a login Microsoft no longer renews is marked expired, and the run is told its runner signs in again', async () => {
  logins.saveLogin(ALICE, m365(), 'stale');
  const fresh = await import(`../src/entra.ts?again=${Date.now()}`);
  await assert.rejects(fresh.token(ALICE, 'm365', []), /alice@demo.test's Microsoft 365 login has expired/);
  assert.equal(m365().expired, true);
});

test('a login Microsoft wants signed in to again, as for multi-factor authentication, is marked expired, and so is a sign-in to rollforward', async () => {
  logins.saveLogin(ALICE, { ...m365(), expired: false }, 'mfa');
  const fresh = await import(`../src/entra.ts?mfa=${Date.now()}`);
  await assert.rejects(fresh.token(ALICE, 'm365', []), /alice@demo.test's Microsoft 365 login has expired/);
  assert.equal(m365().expired, true);
  fresh.keepSignIn(ALICE, 'mfa');
  await assert.rejects(fresh.confirm(ALICE), (e: any) => e.status === 401 && /AADSTS50076/.test(e.message));
  fresh.keepSignIn(ALICE, 'unassigned');
  await assert.rejects(fresh.confirm(ALICE), (e: any) => e.status === 401 && /AADSTS50105/.test(e.message));
  const { renew } = await import('../src/auth.ts');
  await assert.rejects(renew('unconsented', ['https://graph.microsoft.com/Mail.Send']), (e: any) => e.status === 401 && e.consent === true);
});

test("a login made through another app shows as expired from the server's start", async () => {
  logins.saveLogin(ALICE, { ...m365(), expired: false }, 'old-app');
  const fresh = await import(`../src/entra.ts?app=${Date.now()}`);
  await fresh.checkLogins([{ id: 'm365', scope: [] }]);
  assert.equal(m365().expired, true);
});

test("a refusal that names the server's own app, as when its secret expired, is the server's to mend: the login stays as it is", async () => {
  logins.saveLogin(ALICE, { ...m365(), expired: false }, 'our-secret');
  const fresh = await import(`../src/entra.ts?ours=${Date.now()}`);
  await assert.rejects(fresh.token(ALICE, 'm365', []), /Microsoft did not renew the login: AADSTS7000222/);
  assert.equal(m365().expired, false);
});

test('a push takes an id of letters, digits and dashes, and a SKILL.md; a push cut short leaves nothing behind', async () => {
  const { pushSkill, skills, versionFiles, versionsOf } = await import('../src/skills.ts');
  const files = { 'SKILL.md': Buffer.from('---\nname: x\n---\n').toString('base64') };
  assert.throws(() => pushSkill('Half', files, ALICE), /a skill id is/);
  assert.throws(() => pushSkill('half', {}, ALICE), /a skill has a SKILL.md/);
  for (const bad of ['.git/HEAD', 'sub/.GIT/config', 'GIT~1/HEAD', '.pushed.json']) assert.throws(() => pushSkill('half', { ...files, [bad]: files['SKILL.md'] }, ALICE), /bad path/);
  assert.throws(() => versionsOf('../../instances'), /a skill id is/);
  mkdirSync(join(tmp, 'skills', 'versions', 'half', '1'), { recursive: true });
  symlinkSync(join('..', 'versions', 'half', '1'), join(tmp, 'skills', 'live', 'half.new'));
  assert.equal(pushSkill('half', files, ALICE), 2, 'after a version cut short, and its leftover link');
  mkdirSync(join(tmp, 'skills', 'versions', 'half', '2', '.git'), { recursive: true });
  writeFileSync(join(tmp, 'skills', 'versions', 'half', '2', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.deepEqual(Object.keys(versionFiles('half', 2)), ['SKILL.md'], 'versionFiles leaves out .git from an earlier push');
  assert.deepEqual(versionsOf('half').map(v => v.version), [2]);
  assert.ok(!skills().some(s => s.id.includes('.')));
});

test('admins keep connections, each a name, a type and its settings', async () => {
  const { connections, removeConnection, setConnection } = await import('../src/connections.ts');
  assert.deepEqual(connections().map(c => [c.name, c.type]), [['graph', 'graph'], ['adb', 'databricks']]);
  await assert.rejects(setConnection('Adb', { type: 'databricks' }, 'admin'), /a connection's name is/);
  await assert.rejects(setConnection('erp', { type: 'website', url: 'https://erp.test/' }, 'admin'), /type: one of graph, databricks, service$/);
  await setConnection('adb2', { type: 'databricks' }, 'admin');
  removeConnection('adb2');
  assert.throws(() => removeConnection('adb2'), /no connection adb2/);
});

test("websites are deployment-wide and admin-owned, with explicit hosts, packs, readOnlyHosts, settings, and archive lifecycle", async () => {
  const { addCatalogHost, addCatalogSite, catalogSitesView, removeCatalogHost, setCatalogSite } = await import('../src/browsers.ts');
  const alice = { email: ALICE, name: 'Alice', role: 'user', groups: [] } as never, admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] } as never, mine = () => {
    const { added, updated_at, updated_by, generation, ...w } = catalogSitesView().erp;
    return w;
  };
  await assert.rejects(addCatalogSite(alice, 'erp', { url: 'https://erp.test/' }), /admins manage deployment websites/);
  await addCatalogSite(admin, 'erp', { url: 'https://erp.test/' });
  await addCatalogSite(admin, 'erp-sso', { url: 'https://erp.test/sso', header: 'x-bot-token' });
  for (const [name, url, why] of [['erp', 'https://erp.test/x', /website erp already exists/], ['Erp', 'https://erp.test/', /a website's name is/], ['print', 'https://erp.test/', /a website's name is/],
    ['x', 'http://erp.test/', /url: an https address/], ['x', 'https://graph.microsoft.com/', /graph\.microsoft\.com is graph's/]])
    await assert.rejects(addCatalogSite(admin, name, { url }), why, name);
  await assert.rejects(addCatalogSite(admin, 'x', { url: 'https://x.test/', header: 'x bot' }), /header: the name of a header/);
  assert.deepEqual(mine(), { url: 'https://erp.test/', hosts: [], writeback: true, status: 'active' });
  assert.equal(catalogSitesView()['erp-sso'].header, 'x-bot-token');
  for (const [change, why] of [[{ writeback: 'maybe' }, /writeback: true or false/], [{ header: 'x bot' }, /header: the name of a header/], [{ every: '10' }, /every: minutes or hours/],
    [{ keepalive: 'https://sso.test/app/' }, /keepalive: a page of the website/], [{ keepalive: 'C:/Program Files/Git/app/' }, /keepalive: a page of the website/], [{ title: 'ERP' }, /title: a website's settings are/]])
    await assert.rejects(setCatalogSite(admin, 'erp', change), why, JSON.stringify(change));
  await assert.rejects(setCatalogSite(alice, 'erp', { writeback: 'false' }), /admins manage deployment websites/);
  await setCatalogSite(admin, 'erp', { writeback: 'false', header: 'x-bot-token', keepalive: '/app/', every: '1h' });
  assert.deepEqual(mine(), { url: 'https://erp.test/', hosts: [], writeback: false, header: 'x-bot-token', keepalive: '/app/', every: 60, status: 'active' });
  await setCatalogSite(admin, 'erp', { keepalive: 'https://erp.test/app/', every: '8m' });
  assert.deepEqual([mine().keepalive, mine().every], ['https://erp.test/app/', 8]);
  await setCatalogSite(admin, 'erp', { internal: true });
  assert.ok(!('internal' in mine()));
  // What a website may reach: not what a connection serves, and a wildcard within one registrable domain, the Public Suffix List's
  // private suffixes counting as public; another website's address it may, as one sign-on serves many.
  for (const host of ['graph.microsoft.com', '*.co.uk', '*.github.io', '*.eu.sso.test', 'erp.test', 'cdn.erp.test'])
    await assert.rejects(addCatalogHost(alice, 'erp', host), /admins allow website hosts/, host);
  assert.deepEqual(mine().hosts, [], 'even its own domain needs an admin allowance');
  for (const [host, why] of [['graph.microsoft.com', /graph\.microsoft\.com is graph's/], ['*.co.uk', /\*\.co\.uk: a wildcard stays within one registrable domain/], ['*.github.io', /\*\.github\.io: a wildcard stays/]])
    await assert.rejects(addCatalogHost(admin, 'erp', host), why, host);
  await addCatalogHost(admin, 'erp', '*.eu.sso.test');
  await addCatalogHost(admin, 'erp', 'erp.test');
  await addCatalogHost(admin, 'erp-sso', 'cdn.erp.test');
  assert.deepEqual(catalogSitesView()['erp-sso'].hosts, ['cdn.erp.test']);
  assert.deepEqual(mine().hosts, ['*.eu.sso.test', 'erp.test']);
  await removeCatalogHost(admin, 'erp', 'erp.test');
  assert.deepEqual(mine().hosts, ['*.eu.sso.test']);
  await setCatalogSite(admin, 'erp', { status: 'archived' });
  assert.equal(catalogSitesView().erp.status, 'archived');
  assert.equal(catalogSitesView()['erp-sso'].status, 'active');
  await assert.rejects(setCatalogSite(admin, 'missing', { status: 'archived' }), /no website missing/);
});

test("a website's keepalive page is one of its own, or one over https on a host it reaches, such as its identity provider's sign-in address, and not elsewhere", async () => {
  const { addCatalogSite, catalogSitesView, setCatalogSite } = await import('../src/browsers.ts');
  const admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] } as never;
  const signIn = 'https://id.eu.sso.test/realms/r/protocol/openid-connect/auth?client_id=app&response_type=code&scope=openid&kc_idp_hint=saml';
  await assert.rejects(addCatalogSite(admin, 'ka-idp', { url: 'https://erp.test/', keepalive: signIn }), /keepalive: a page of the website/, 'not a host it reaches');
  await addCatalogSite(admin, 'ka-idp', { url: 'https://erp.test/', hosts: ['*.eu.sso.test'], keepalive: signIn });
  assert.equal(catalogSitesView()['ka-idp'].keepalive, signIn);
  for (const keepalive of ['https://other.test/app/', 'http://id.eu.sso.test/realms/r/', 'https://id.eu.sso.test:8443/realms/r/'])
    await assert.rejects(setCatalogSite(admin, 'ka-idp', { keepalive }), /keepalive: a page of the website/, keepalive);
  await setCatalogSite(admin, 'ka-idp', { keepalive: '/app/' });
  assert.equal(catalogSitesView()['ka-idp'].keepalive, '/app/');
});

test("a keepalive page on another host is one the deployment lets the website reach: not a disallowed, excluded or rollforward host, nor one written with a trailing dot", async () => {
  const { addCatalogSite, catalogSitesView, setCatalogSite } = await import('../src/browsers.ts');
  const { setDisallowed } = await import('../src/connections.ts');
  const admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] } as never;
  const signIn = 'https://id.eu.sso.test/realms/r/protocol/openid-connect/auth?client_id=app&kc_idp_hint=saml';
  await addCatalogSite(admin, 'ka-policy', { url: 'https://erp.test/', hosts: ['*.eu.sso.test'] });
  for (const keepalive of ['https://id.eu.sso.test./realms/r/', 'https://erp.test./app/'])
    await assert.rejects(setCatalogSite(admin, 'ka-policy', { keepalive }), /keepalive: a page of the website/, keepalive);
  await assert.rejects(setCatalogSite(admin, 'ka-policy', { keepalive: 'https://rf.eu.sso.test/realms/r/' }, undefined, undefined, { publicUrl: 'https://rf.eu.sso.test' }), /keepalive: a page of the website/, "rollforward's own host");
  setDisallowed(['id.eu.sso.test']);
  try {
    await assert.rejects(setCatalogSite(admin, 'ka-policy', { keepalive: signIn }), /keepalive: a page of the website/, 'a disallowed host');
  } finally {
    setDisallowed([]);
  }
  const tunnel = process.env.RF_TUNNEL_URL;
  process.env.RF_TUNNEL_URL = 'https://tunnel.eu.sso.test';
  try {
    await assert.rejects(setCatalogSite(admin, 'ka-policy', { keepalive: 'https://tunnel.eu.sso.test/x' }), /keepalive: a page of the website/, 'an excluded host');
  } finally {
    if (tunnel === undefined) delete process.env.RF_TUNNEL_URL; else process.env.RF_TUNNEL_URL = tunnel;
  }
  await setCatalogSite(admin, 'ka-policy', { keepalive: `  ${signIn}  ` });
  assert.equal(catalogSitesView()['ka-policy'].keepalive, signIn, 'trimmed, as when the website is added');
});

test("a keepalive page left on a host the website no longer reaches doesn't hold up its other settings, though it can't be set anew", async () => {
  const { addCatalogSite, catalogSitesView, removeCatalogHost, setCatalogSite } = await import('../src/browsers.ts');
  const admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] } as never;
  const signIn = 'https://id.eu.sso.test/realms/r/protocol/openid-connect/auth?client_id=app&kc_idp_hint=saml';
  await addCatalogSite(admin, 'ka-left', { url: 'https://erp.test/', hosts: ['*.eu.sso.test'], keepalive: signIn });
  await removeCatalogHost(admin, 'ka-left', '*.eu.sso.test');
  await setCatalogSite(admin, 'ka-left', { description: 'ERP' });
  await setCatalogSite(admin, 'ka-left', { status: 'archived' });
  assert.deepEqual([catalogSitesView()['ka-left'].description, catalogSitesView()['ka-left'].status, catalogSitesView()['ka-left'].keepalive], ['ERP', 'archived', signIn]);
  await assert.rejects(setCatalogSite(admin, 'ka-left', { keepalive: signIn }), /keepalive: a page of the website/);
});

test("a keepalive page on another host the website reaches may be its sign-on provider's sign-in address, though not one carrying credentials, a token or a sign-out, and a page of the website's own isn't a sign-in link", async () => {
  const { addCatalogSite, catalogSitesView, setCatalogSite } = await import('../src/browsers.ts');
  const admin = { email: 'admin@demo.test', name: 'Admin', role: 'admin', groups: [] } as never;
  const auth = 'https://id-auth.eu.sso.test/realms/r/protocol/openid-connect';
  const signIn = `${auth}/auth?client_id=app&redirect_uri=${encodeURIComponent('https://erp.test/authentication/login-callback')}&response_type=code&scope=openid&code_challenge=rollforward-keepalive-rollforward-keepalive&code_challenge_method=S256&kc_idp_hint=saml`;
  await addCatalogSite(admin, 'ka-sso', { url: 'https://erp.test/', hosts: ['*.eu.sso.test'], keepalive: signIn });
  assert.equal(catalogSitesView()['ka-sso'].keepalive, signIn, 'its sign-on provider, as the website is added');
  await setCatalogSite(admin, 'ka-sso', { keepalive: '/app/' });
  await setCatalogSite(admin, 'ka-sso', { keepalive: signIn });
  assert.equal(catalogSitesView()['ka-sso'].keepalive, signIn, 'and as it is set');
  for (const [keepalive, why] of [
    ['https://user:pass@id-auth.eu.sso.test/realms/r/', /remove embedded username or password/],
    [`${signIn}&access_token=abc`, /remove credential or token/],
    [`${auth}/logout?client_id=app`, /sign-out link/],
    ['https://erp.test/login?next=%2Fapp', /not a link carrying sign-in data/],
  ] as const)
    await assert.rejects(setCatalogSite(admin, 'ka-sso', { keepalive }), why, keepalive);
  assert.equal(catalogSitesView()['ka-sso'].keepalive, signIn);
});

test('a website cannot reach a wildcard that covers Graph or Databricks', async () => {
  const { checkHost } = await import('../src/connections.ts');
  for (const host of ['*.microsoft.com', '*.azuredatabricks.net', '*.eu.azuredatabricks.net'])
    await assert.rejects(checkHost(host, false), /no website reaches it/);
  for (const host of ['*.graph.microsoft.com', '*.example.com']) await checkHost(host, false);
});

test('the proxy reaches nothing, not even what a tick is checked against, for a runner who can no longer lend their login', async () => {
  const { upsertUser } = await import('../src/auth.ts'), before = methods.length;
  upsertUser(ALICE, { disabled: true });
  assert.match((await via('GET', `${G}/drives/b!d1/items/y2026/children`)).text, /series authority has ended/);
  const { saveLogin, signOut } = await import('../src/logins.ts'), n = asked.length;
  saveLogin(ALICE, { id: 'openrouter', kind: 'key', name: 'OpenRouter', account: ALICE, since: '2026-11-04T00:00:00Z', offers: [], enabled: true } as never, 'sk-or-alice');
  assert.match((await via('POST', `${O}/chat/completions`, json({ model: 'x', messages: [] }))).text, /series authority has ended/, "nor their own model key, nor the server's in its place");
  signOut(ALICE, 'openrouter');
  upsertUser(ALICE, { disabled: false });
  assert.deepEqual([methods.length, asked.length], [before, n], 'no request reached Graph or OpenRouter');
});

test("a body the proxy reads is read only for a runner who may lend, and refused with 413 as it passes 32 MB", async () => {
  const { upsertUser } = await import('../src/auth.ts'), before = methods.length, headers = { 'content-type': 'application/json' };
  const sent = Promise.withResolvers<void>();
  async function* endless() {
    yield Buffer.from('{"message":');
    await sent.promise;
  }
  upsertUser(ALICE, { disabled: true });
  try {
    assert.match((await via('POST', `${G}/me/sendMail`, { body: endless(), headers })).text, /series authority has ended/, 'answered with the body still coming');
  } finally {
    sent.resolve();
    upsertUser(ALICE, { disabled: false });
  }
  async function* big() {
    yield Buffer.from('{"message":"');
    for (let i = 0; i < 33; i++) yield Buffer.alloc(2 ** 20, 0x61);
    yield Buffer.from('"}');
  }
  runs.set('fresh-body', { ...inst, ...selected(ticks) } as unknown as Instance);
  const r = await via('POST', `${G}/me/sendMail`, { token: 'fresh-body', body: big(), headers }).catch(e => ({ status: 0, text: String(e) }));
  assert.deepEqual([r.status, calls().at(-1)!.status], [413, 413], r.text);
  assert.equal(methods.length, before, 'none reached Graph');
});

test('rf delivered records an output delivered, with where it went and its receipt', async () => {
  assert.equal((await call('/agent/delivered', { args: ['pack', '--to', 'E1, batch 4471', '--receipt', 'document 81234'] }))!.status, 200);
  assert.deepEqual(log.at(-1), { op: 'delivered', data: { item: 'pack', to: 'E1, batch 4471', receipt: 'document 81234', run: 1 } });
  await assert.rejects(call('/agent/delivered', { args: ['nope', '--to', 'x', '--receipt', 'y'] }), /nope is no output on the screen/);
  await assert.rejects(call('/agent/delivered', { args: ['pack', '--to', 'x'] }), /rf delivered ITEM --to WHERE --receipt WHAT/);
});

test('writes go within the ticks: a file saved into a ticked folder, a message sent from a ticked mailbox, and a large attachment through its upload session', async () => {
  const saved = await via('PUT', `${G}/drives/b!d1/items/y2026:/report.xlsx:/content`, { body: 'PK report', headers: { 'content-type': 'application/octet-stream' } });
  assert.deepEqual([saved.status, JSON.parse(saved.text).id, writes.at(-1)!.body.toString()], [201, 'new1', 'PK report'], 'a new file, by its path under a folder the ticked site holds');
  const file = '{"parentReference": {"id": "y2025"}, "n": 12345678901234567890}';
  assert.deepEqual([(await via('PUT', `${G}/drives/b!d1/items/y2026:/report.xlsx:/content`, { body: file, headers: { 'content-type': 'application/json' } })).status, writes.at(-1)!.body.toString()], [201, file], "a JSON file's content, as its bytes");
  assert.equal((await via('POST', `${G}/me/sendMail`, json({ message: { subject: 'Pack', toRecipients: [{ emailAddress: { address: 'controller@demo.test' } }] } }))).status, 202);
  const [send, answer] = log.slice(-2);
  assert.deepEqual([send.op, send.data, answer.op, answer.data.sent], ['send', { run: answer.data.run, name: answer.data.name, method: 'POST', path: '/v1.0/me/sendMail' }, 'call', log.length - 1], 'a write is logged as it goes too, and its answer names it, so a cut leaves it as sent');
  assert.equal((await via('POST', `${G}/me/messages`, json({ subject: 'Pack' }))).status, 201);
  const session = JSON.parse((await via('POST', `${G}/me/messages/d1/attachments/createUploadSession`, json({ AttachmentItem: { attachmentType: 'file', name: 'pack.xlsx', size: 9 } }))).text);
  assert.equal((await via('PUT', session.uploadUrl, { body: 'PK pack!!', headers: { 'content-range': 'bytes 0-8/9', authorization: '' } })).status, 201);
  assert.deepEqual([writes.at(-1)!.path, writes.at(-1)!.auth], ['/upload/s1', undefined], 'the link as it is, with no token of ours');
  assert.equal(calls().at(-1)!.path, 'https://outlook.office.com/upload/s1', "the link's own token isn't logged");
  assert.equal((await via('POST', `${G}/me/messages/d1/send`)).status, 202);
});

test('a write whose run hangs up before its answer is read, as a run cut does, is logged as answered all the same', async () => {
  const from = log.length;
  assert.equal((await via('PUT', `${G}/drives/b!d1/items/y2026:/big.xlsx:/content`, { body: 'PK big', headers: { 'content-type': 'application/octet-stream' }, cut: true })).status, 201);
  for (let i = 0; !log.slice(from).some(e => e.op === 'call'); i++) {
    assert.ok(i < 100, 'its answer is logged');
    await new Promise(r => setTimeout(r, 50));
  }
  const [send, answer] = log.slice(from);
  assert.deepEqual([send.op, send.data.path, answer.op, answer.data.sent, answer.data.status, answer.data.bytes > 1 << 22], ['send', '/v1.0/drives/b!d1/items/y2026:/big.xlsx:/content', 'call', from + 1, 201, true]);
});

test("writes share nothing, and make, move or copy nothing outside the ticks; mail goes out as the ticked mailbox, in JSON or in MIME whose one From is it", async () => {
  runs.set('run3', { ...inst, ...selected(['m365:item:b!d1/y2026', `m365:mail:${ALICE}`]) } as unknown as Instance);
  const write = (method: string, path: string, body: unknown) => via(method, `${G}${path}`, { token: 'run3', ...json(body) }), before = writes.length;
  for (const [method, path, body, why] of [
    ['POST', '/drives/b!d1/items/a/createLink', { type: 'view', scope: 'anonymous' }, /would share it/],
    ['POST', '/drives/b!d1/items/a/invite', { recipients: [] }, /would share it/],
    ['POST', '/drives/b!d1/items/a/graph.createLink', { type: 'view', scope: 'anonymous' }, /would share it/],
    ['POST', '/drives/b!d1/items/y2026/subscriptions', { notificationUrl: 'https://elsewhere.test/hook' }, /would share it/],
    ['POST', '/drives/b!d1/items/a/assignSensitivityLabel', { sensitivityLabelId: 'none' }, /would share it/],
    ['POST', '/sites/host,site1,web1/onenote/notebooks/n1/copyNotebook', { siteId: 'elsewhere' }, /would copy it where no tick reaches/],
    ['PATCH', '/drives/b!d1/items/a', { ParentReference: { id: 'y2025' } }, /would put it in a folder no tick covers/],
    ['PATCH', '/drives/b!d1/items/a', { parentReference: { id: 'y2026', Path: '/drive/root:/x' } }, /name the folder by its parentReference's id/],
    ['POST', '/me/sendMail', { Message: { from: { emailAddress: { address: AP } } } }, /mail from alice@demo.test goes out as alice@demo.test/],
    ['POST', '/me/sendMail/', {}, /each part of the path is a name/],
    ['POST', '/me/mailFolders/inbox/messageRules', { actions: { forwardTo: [] } }, /would share it/],
    ['PATCH', '/drives/b!d1/items/a', { parentReference: { id: 'y2025' } }, /would put it in a folder no tick covers/],
    ['POST', '/drives/b!d1/items/a/copy', { parentReference: { driveId: 'b!d1', id: 'top' } }, /would put it in a folder no tick covers/],
    ['PATCH', '/drives/b!d1/items/a', { parentReference: { path: '/drives/b!own/root:' } }, /name the folder by its parentReference's id/],
    ['POST', `/users/${AP}/sendMail`, {}, /m365:mail:ap@demo.test is outside this run's selected series credentials/],
    ['POST', '/me/sendMail', { message: { from: { emailAddress: { address: AP } } } }, /mail from alice@demo.test goes out as alice@demo.test/],
  ] as [string, string, unknown, RegExp][]) {
    const r = await write(method, path, body);
    assert.equal(r.status, 403, path);
    assert.match(r.text, why, path);
  }
  const site = await write('POST', '/sites/host,site1,web1/lists/l1/items', {});
  assert.deepEqual([site.status, site.headers['content-type'], JSON.parse(site.text)], [409, 'application/json; charset=utf-8', { error: { code: 'rf_proxy', message: "this server's Microsoft 365 logins don't write SharePoint sites: RF_M365_SCOPES has no Sites.ReadWrite.All" } }], "the server's to change");
  assert.match((await via('PUT', `${G}/drives/b!d1/items/y2025:/x.csv:/content`, { token: 'run3', body: 'x' })).text, /is in no folder, file or SharePoint site ticked/);
  assert.match((await via('PATCH', `${G}/drives/b!d1/items/a`, { token: 'run3', body: JSON.stringify({ parentReference: { id: 'y2025' } }), headers: { 'content-type': 'text/plain' } })).text, /a write's body is a JSON object/);
  assert.equal(writes.length, before, 'none reached Graph');
  // Mail as MIME goes out as its From, so its headers must parse cleanly, with one From, the ticked mailbox it is sent from.
  const mime = (...headers: string[]) => Buffer.from([...headers, 'To: controller@demo.test', 'Subject: Pack', '', 'The pack is attached.'].join('\r\n')).toString('base64');
  const sendMime = (body: string, headers?: Record<string, string>, path = '/me/sendMail') => via('POST', `${G}${path}`, { token: 'run3', body, headers: { 'content-type': 'text/plain', ...headers } });
  for (const [body, why] of [
    [mime(`From: ${ALICE}`, `From: ${AP}`), /a message has one From header, not 2/],
    [mime('From: Alice', ` <${AP}>`), /its From must match the runner's mailbox/],
    [mime(`From: <=?utf-8?Q?alice?=@demo.test>`), /its From is one plain address/],
    [mime(`From: =?utf-8?B?${Buffer.from(ALICE).toString('base64')}?=`), /its From is one plain address/],
    [mime(`From: ${ALICE}`, `Sender: ${AP}`), /its Sender header would name another sender/],
    [mime(`From: ${ALICE}`, `Resent-From: ${AP}`), /its Resent-From header/],
    [mime(`From: ${ALICE}`, `resent-sender: ${AP}`), /its Resent-Sender header/],
    [mime(`From: Finance: ${ALICE};`), /its From is one plain address/],
    [mime(`From: ${ALICE}, ${AP}`), /its From is one plain address/],
    [mime(`From: ${ALICE} (${AP})`), /its From is one plain address/],
    [mime(`From : ${ALICE}`), /its MIME header at line 1 doesn't parse/],
    [mime('To: controller@demo.test'), /a message has one From header, not 0/],
    ['not base64!', /mail is a JSON object, or MIME in base64 as text\/plain/],
  ] as [string, RegExp][]) {
    const r = await sendMime(body);
    assert.equal(r.status, 403, Buffer.from(body, 'base64').toString().split('\r\n')[0]);
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.match(JSON.parse(r.text).error.message, why);
  }
  assert.match((await sendMime(mime(`From: ${ALICE}`), { 'content-type': 'application/octet-stream' })).text, /MIME in base64 as text\/plain/);
  assert.equal(writes.length, before, 'none reached Graph');
  const sent = mime('From: "Ames, Alice"', `\t<${ALICE}> `);
  assert.equal((await sendMime(sent)).status, 202, 'a folded From, with a display name');
  assert.equal(writes.at(-1)!.body.toString(), sent, 'as it came');
  assert.equal((await sendMime(mime(`From: ${ALICE.toUpperCase()}`), { 'transfer-encoding': 'chunked' })).status, 202);
  assert.equal((await sendMime(mime(`From: Alice Ames <${ALICE}>`), {}, '/me/messages')).status, 201, 'a draft, which is sent as it was made');
  // A key twice: Graph gets the JSON the check read, not bytes it might read otherwise.
  const twice = `{"message": {"from": {"emailAddress": {"address": "${AP}"}}, "from": {"emailAddress": {"address": "${ALICE}"}}, "subject": "Pack"}}`;
  assert.equal((await via('POST', `${G}/me/sendMail`, { token: 'run3', body: twice, headers: { 'content-type': 'application/json' } })).status, 202);
  assert.equal(writes.at(-1)!.body.toString(), JSON.stringify({ message: { from: { emailAddress: { address: ALICE } }, subject: 'Pack' } }));
  assert.equal((await write('PATCH', '/drives/b!d1/items/a', { name: 'aging.csv' })).status, 200, 'a rename in place');
});

test("a person adds a SQL warehouse to their Databricks login by its link, checked by reading it as them", async () => {
  const { addWarehouse } = await import('../src/connections/databricks.ts');
  await addWarehouse(ALICE, 'adb', 'https://adb-1.azuredatabricks.net/sql/warehouses/wh1?o=123');
  assert.deepEqual(logins.logins(ALICE).find(l => l.id === 'adb')!.offers, [{ id: 'adb:adb-1.azuredatabricks.net/wh1', name: 'Warehouse Finance, adb-1.azuredatabricks.net' }], 'the same twice is one');
  await assert.rejects(addWarehouse(ALICE, 'adb', 'https://adb-1.azuredatabricks.net/sql/warehouses/nope'), /Databricks answered 404 NOT_FOUND/);
  for (const link of ['https://adb-1.test/sql/warehouses/wh1', 'https://adb-1.azuredatabricks.net/jobs/1'])
    await assert.rejects(addWarehouse(ALICE, 'adb', link), /a link to a SQL warehouse of an Azure Databricks workspace/, link);
});

test('adding Databricks warehouses keeps concurrent adds and removals and never restores a signed-out login', async () => {
  const { addWarehouse } = await import('../src/connections/databricks.ts');
  const fetch = globalThis.fetch, login = logins.logins(ALICE).find(l => l.id === 'adb')!, secret = logins.secret(ALICE, 'adb');
  try {
    for (const change of ['add', 'remove', 'signout']) {
      logins.saveLogin(ALICE, login, secret);
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let waiting = 0;
      globalThis.fetch = async (input, init) => {
        if (/\/api\/2.0\/sql\/warehouses\/race[12]$/.test(new URL(String(input)).pathname)) {
          if (++waiting === (change === 'add' ? 2 : 1)) entered.resolve();
          await release.promise;
          return Response.json({ name: 'Race' });
        }
        return fetch(input, init);
      };
      const pending = [addWarehouse(ALICE, 'adb', 'https://adb-1.azuredatabricks.net/sql/warehouses/race1')];
      if (change === 'add') pending.push(addWarehouse(ALICE, 'adb', 'https://adb-1.azuredatabricks.net/sql/warehouses/race2'));
      await entered.promise;
      if (change === 'remove') logins.unoffer(ALICE, 'adb', login.offers[0].id);
      if (change === 'signout') logins.signOut(ALICE, 'adb');
      release.resolve();
      await Promise.all(pending);
      const now = logins.logins(ALICE).find(l => l.id === 'adb');
      if (change === 'signout') assert.equal(now, undefined);
      else assert.deepEqual(now!.offers.map(o => o.id), [
        ...login.offers.filter(o => change !== 'remove' || o.id !== login.offers[0].id).map(o => o.id),
        'adb:adb-1.azuredatabricks.net/race1', ...(change === 'add' ? ['adb:adb-1.azuredatabricks.net/race2'] : []),
      ], change);
    }
  } finally {
    globalThis.fetch = fetch;
    logins.saveLogin(ALICE, login, secret);
  }
});

test('Databricks requests use the connection ticked for their workspace host, not the first Databricks connection', async () => {
  const { setConnection, removeConnection, upstreams } = await import('../src/connections.ts');
  await setConnection('adb2', { type: 'databricks' }, 'admin');
  upstreams['adb-2.azuredatabricks.net'] = upstreams['adb-1.azuredatabricks.net'];
  logins.saveLogin(ALICE, { id: 'adb2', kind: 'databricks', name: 'Databricks adb2', account: ALICE, since: '2026-11-04T00:00:00Z', offers: [
    { id: 'adb2:adb-1.azuredatabricks.net/wh2', name: 'Second login, first workspace' },
    { id: 'adb2:adb-2.azuredatabricks.net/wh2', name: 'Second login, second workspace' },
  ] }, 'dbx');
  try {
    for (const [token, ticks, hosts] of [
      ['second-only', ['adb2:adb-1.azuredatabricks.net/wh2'], [['adb-1', 'adb2', 'wh2']]],
      ['two-workspaces', ['adb:adb-1.azuredatabricks.net/wh1', 'adb2:adb-2.azuredatabricks.net/wh2'], [['adb-1', 'adb', 'wh1'], ['adb-2', 'adb2', 'wh2']]],
    ] as [string, string[], string[][]][]) {
      runs.set(token, { ...inst, ...selected(ticks) } as unknown as Instance);
      for (const [host, connection, warehouse] of hosts) {
        for (const path of ['/api/2.0/sql/statements', '/api/2.0/sql/statements/s1', '/api/2.1/unity-catalog/catalogs']) {
          const post = path.endsWith('/statements');
          const answer = await via(post ? 'POST' : 'GET', `https://${host}.azuredatabricks.net${path}`, { token, ...(post && json({ statement: 'SELECT 1', warehouse_id: warehouse })) });
          assert.equal(answer.status, 200, `${token} ${host}: ${answer.text}`);
          assert.equal(calls().at(-1)!.name, connection);
        }
      }
    }
  } finally {
    logins.signOut(ALICE, 'adb2');
    removeConnection('adb2');
    delete upstreams['adb-2.azuredatabricks.net'];
  }
});

test("a run queries Databricks at its own address as the runner: statements on a warehouse ticked for its instance, whatever they do, as the runner's own grants allow, their results through the links they give, and the catalogue", async () => {
  runs.set('dbx', { ...inst, ...selected(['adb:adb-1.azuredatabricks.net/wh1']) } as unknown as Instance);
  const D = 'https://adb-1.azuredatabricks.net', go = (method: string, path: string, body?: unknown) => via(method, `${D}${path}`, { token: 'dbx', ...(body !== undefined && json(body)) });
  const r = await go('POST', '/api/2.0/sql/statements', { statement: '-- open items\nSELECT customer, open FROM ar', warehouse_id: 'wh1', disposition: 'EXTERNAL_LINKS', format: 'CSV' });
  assert.equal(r.status, 200);
  assert.deepEqual(statements.at(-1), { statement: '-- open items\nSELECT customer, open FROM ar', warehouse_id: 'wh1', disposition: 'EXTERNAL_LINKS', format: 'CSV' }, 'as the run sent it');
  const chunk = await via('GET', JSON.parse(r.text).result.external_links[0].external_link, { token: 'dbx', headers: { authorization: '' } });
  assert.deepEqual([chunk.text, chunk.headers['x-auth']], ['customer,open\nAcme,10\n', 'undefined'], 'the chunk as it is, with no token');
  assert.equal((await go('GET', '/api/2.0/sql/statements/s1')).status, 200);
  assert.deepEqual(JSON.parse((await go('GET', '/api/2.1/unity-catalog/catalogs')).text).catalogs, [{ name: 'finance' }]);
  assert.equal((await go('POST', '/api/2.0/sql/statements', { statement: 'DROP TABLE ar_old', warehouse_id: 'wh1' })).status, 200, 'whatever it does, Unity Catalog deciding');
  const { types } = await import('../src/connections.ts');
  assert.deepEqual(types.databricks.env!({ name: 'adb', type: 'databricks' } as never, ['m365:onedrive', 'adb:adb-1.azuredatabricks.net/wh1']), { DATABRICKS_TOKEN: 'rf', DATABRICKS_HOST: 'https://adb-1.azuredatabricks.net', DATABRICKS_WAREHOUSE_ID: 'wh1' }, "its CLI's and SDK's, the first warehouse ticked");
  const before = statements.length;
  for (const [method, path, body, why] of [
    ['POST', '/api/2.0/sql/statements', { statement: 'SELECT 1', warehouse_id: 'other' }, /adb:adb-1\.azuredatabricks\.net\/other is outside this run's selected series credentials/],
    ['POST', '/api/2.0/sql/statements', { statement: 'SELECT 1' }, /a statement names its warehouse_id, one ticked for the instance: wh1/],
    ['POST', '/api/2.0/jobs/run-now', { job_id: 1 }, /adb takes statements/],
    ['GET', '/api/2.0/clusters/list', undefined, /adb takes statements/],
  ] as [string, string, unknown, RegExp][]) {
    const x = await go(method, path, body);
    assert.equal(x.status, 403, path);
    assert.match(x.text, why, path);
  }
  assert.equal(statements.length, before, 'none reached the warehouse');
  const { caCacheSize } = await import('../src/ca.ts');
  const { writeJson } = await import('../src/system.ts');
  const caBefore = caCacheSize(), egressBefore = egressChecks.length;
  // Even if admin egress allowlists an unticked Databricks wildcard host, CONNECT must DENY it (no raw TLS fallback and no CA context).
  writeJson('egress.json', ['unlisted-churn-host.azuredatabricks.net']);
  try {
    await assert.rejects(via('GET', `${D}/api/2.1/unity-catalog/catalogs`), /CONNECT answered 403/, 'a run that ticked no warehouse there is refused at CONNECT before TLS');
    await assert.rejects(via('GET', 'https://unlisted-churn-host.azuredatabricks.net/api/2.1/unity-catalog/catalogs', { token: 'dbx' }), /CONNECT answered 403/, 'arbitrary wildcard host refused before TLS even when listed in admin egress');
    assert.equal(caCacheSize(), caBefore, 'refused wildcard hosts never allocate CA TLS contexts');
    assert.equal(egressChecks.slice(egressBefore).some(([h]) => h.endsWith('.azuredatabricks.net')), false, 'denied wildcard hosts never fall through to raw egress');
  } finally {
    writeJson('egress.json', []);
  }
  const adb = logins.logins(ALICE).find(l => l.id === 'adb')!;
  logins.saveLogin(ALICE, { ...adb, since: new Date().toISOString() }, 'stale');
  const gone = await go('GET', '/api/2.1/unity-catalog/catalogs');
  assert.deepEqual([gone.status, gone.headers['content-type'], JSON.parse(gone.text)], [409, 'application/json; charset=utf-8', { error: { code: 'rf_proxy', message: "alice@demo.test's Databricks adb login has expired: they sign in to it again on the Logins page" } }]);
  assert.deepEqual(log.filter(e => e.op === 'expired').at(-1)!.data, { run: 1, login: 'adb', name: 'Databricks adb', runner: ALICE }, 'the instance carries on once they sign in again');
  assert.equal(calls().at(-1)!.status, 409);
});

const O = 'https://openrouter.ai/api/v1';

test("OpenRouter is every run's, with the server's key put in for the run's: its inference asks only for providers that don't collect its data, and what each answer cost, whole or streamed, adds to the run's", async () => {
  const before = callRuns.get('run')?.cost ?? 0, ask = { model: 'openai/gpt-5-mini', messages: [{ role: 'user', content: 'Hi' }] };
  const chat = await via('POST', `${O}/chat/completions`, json({ ...ask, provider: { sort: 'price', data_collection: 'allow' } }));
  assert.deepEqual([chat.status, JSON.parse(chat.text).choices[0].message.content], [200, 'Hello']);
  assert.deepEqual(asked.at(-1), { path: '/api/v1/chat/completions', auth: 'Bearer the-openrouter-key', key: 'the-openrouter-key', body: { ...ask, provider: { sort: 'price', data_collection: 'deny' } } });
  assert.deepEqual(calls().at(-1), { run: 1, name: 'openrouter', method: 'POST', path: '/api/v1/chat/completions', status: 200, bytes: chat.text.length, model: 'openai/gpt-5-mini', cost: 0.001 });
  let go!: () => void;
  held = new Promise(ok => (go = ok));
  const message = await via('POST', `${O}/messages`, { body: JSON.stringify({ model: 'anthropic/claude-opus-5.5', max_tokens: 9, messages: [], stream: true }), headers: { 'content-type': 'application/json', authorization: '', 'x-api-key': 'rf' }, data: b => String(b).includes('message_start') && go() });
  assert.match(message.text, /^: OPENROUTER PROCESSING\n\ndata: \{"type":"message_start"[^]*data: \[DONE\]\n\n$/, 'the stream as it came, its first event before the rest was sent');
  assert.deepEqual([asked.at(-1)!.key, (asked.at(-1)!.body as any).provider, calls().at(-1)!.cost], ['the-openrouter-key', { data_collection: 'deny' }, 0.002], "Anthropic's SDKs' x-api-key");
  await via('POST', `${O}/responses`, json({ model: 'openai/gpt-5-mini', input: 'Hi', stream: true }));
  assert.equal(calls().at(-1)!.cost, 0.004, "a response's, in its last event");
  assert.deepEqual([(await via('GET', `${O}/models`)).status, calls().at(-1)!.cost], [200, 0]);
  assert.equal(+(callRuns.get('run')!.cost - before).toFixed(6), 0.007);
});

test('an answer the proxy cannot read or pass on, compressed with nothing in it, cut short, or with a status Node refuses, fails that request, logged, and the proxy keeps serving', async () => {
  const head = await via('HEAD', `${O}/empty`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(head.status, 200);
  assert.deepEqual([calls().at(-1)!.path, calls().at(-1)!.status, calls().at(-1)!.cost], ['/api/v1/empty', 200, 0]);
  assert.equal((await via('GET', `${O}/empty`, { headers: { 'accept-encoding': 'gzip' } })).status, 200);
  await via('GET', `${O}/corrupt`, { headers: { 'accept-encoding': 'gzip' } }).catch(() => {});
  assert.deepEqual([calls().at(-1)!.path, calls().at(-1)!.status, !!calls().at(-1)!.failed], ['/api/v1/corrupt', 502, true]);
  assert.equal((await via('GET', `${O}/odd`)).status, 502);
  assert.equal((await via('GET', `${O}/models`)).status, 200);
});

test("OpenRouter takes any request, with the run's key, and whatever body one carries, by any method to any path, is a JSON object, which goes on asking only for providers that don't collect its data", async () => {
  const before = asked.length;
  await via('GET', `${O}/credits`);
  await via('POST', 'https://openrouter.ai/api/alpha/responses', json({ model: 'x', input: 'Hi' }));
  assert.deepEqual(asked.slice(before).map(a => [a.path, a.key, a.body]), [['/api/v1/credits', 'the-openrouter-key', undefined], ['/api/alpha/responses', 'the-openrouter-key', { model: 'x', input: 'Hi', provider: { data_collection: 'deny' } }]]);
  const body = '{"model":"x","provider":{"data_collection":"allow"}}';
  for (const method of ['POST', 'PUT', 'DELETE']) assert.match((await via(method, `${O}/chat/completions`, { body, headers: { 'content-length': String(body.length) } })).text, /its body is a JSON object, sent as application\/json/, method);
  assert.equal(asked.length, before + 2, 'none of those reached OpenRouter');
});

test("Exa is every run's too, with the server's key: a search, whose cost adds to the run's, or anything else, and nothing once the server has no key", async () => {
  const before = callRuns.get('run')?.cost ?? 0;
  const found = await via('POST', 'https://api.exa.ai/search', { body: JSON.stringify({ query: 'Larkfield refinancing' }), headers: { 'content-type': 'application/json', authorization: '', 'x-api-key': 'rf' } });
  assert.equal(found.status, 200);
  assert.deepEqual(asked.at(-1), { path: '/search', auth: 'Bearer the-exa-key', key: 'the-exa-key', body: { query: 'Larkfield refinancing' } });
  assert.deepEqual(calls().at(-1), { run: 1, name: 'exa', method: 'POST', path: '/search', status: 200, bytes: found.text.length, cost: 0.005 });
  assert.equal(+(callRuns.get('run')!.cost - before).toFixed(6), 0.005);
  const n = asked.length;
  await via('POST', 'https://api.exa.ai/websets/v0/websets', json({}));
  assert.deepEqual([asked.at(-1)!.path, asked.at(-1)!.key], ['/websets/v0/websets', 'the-exa-key'], 'any request');
  delete process.env.EXA_API_KEY;
  await assert.rejects(via('POST', 'https://api.exa.ai/search', json({ query: 'x' })), /CONNECT answered 403/);
  process.env.EXA_API_KEY = 'the-exa-key';
  assert.equal(asked.length, n + 1, 'none once the server has no key');
});

test('a login Microsoft asks to consent to what the server asks for anew renews with what it has, and says what its person reconnects to grant', async () => {
  const { ungranted } = await import('../src/auth.ts'), fresh = await import(`../src/entra.ts?consent=${Date.now()}`), scope = ['https://graph.microsoft.com/Mail.Send'];
  logins.saveLogin(ALICE, { ...m365(), expired: false, scopes: ['Mail.ReadWrite', 'Files.Read.All', 'Sites.Read.All'] }, 'unconsented');
  assert.equal(await fresh.token(ALICE, 'm365', scope), 'tok');
  assert.deepEqual(ungranted(m365()), ['Mail.ReadWrite.Shared', 'Mail.Send', 'Mail.Send.Shared', 'Files.ReadWrite.All']);
  const n = refreshes;
  await fresh.token(ALICE, 'm365', scope);
  logins.saveLogin(ALICE, { ...m365(), since: new Date().toISOString() });
  await fresh.token(ALICE, 'm365', scope);
  assert.equal(refreshes, n + 1, 'a token is kept until its login is signed in to again');
});

test('a deployment service gets streamed requests only under the runner\'s ticked prefixes, with its key and the run\'s identity', { timeout: 30_000 }, async t => {
  const { setConnection, removeConnection, connections, loginOf, checkHost } = await import('../src/connections.ts');
  const { readJson } = await import('../src/system.ts');
  const requests: { method: string; path: string; headers: IncomingHttpHeaders; body: string; size: number; sha256: string }[] = [];
  let received: (() => void) | undefined;
  const service = createServer(async (req, res) => {
    if (req.url === '/base/AP/early') return void res.writeHead(409).end('exists');
    const hash = createHash('sha256'), chunks: Buffer[] = [];
    let size = 0;
    for await (const b of req) {
      hash.update(b);
      size += b.length;
      if (size < 4096) chunks.push(b);
      received?.();
    }
    requests.push({ method: req.method!, path: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString(), size, sha256: hash.digest('hex') });
    res.writeHead(201, { 'content-type': 'application/json', authorization: 'receipt-token', 'x-receipt': 'kept', location: 'https://elsewhere.test/receipt' }).end('{not JSON, passed unchanged}');
  });
  await new Promise<void>(ok => service.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(service.address() as { port: number }).port}/base`, S = 'https://drop.rf.internal';
  let own = { ...inst, ...selected(['drop:AP/']) } as unknown as Instance;
  runs.set('service', own);
  try {
    await t.test('settings, sealed key and offers stay generic, and a service host is no website\'s', async () => {
      for (const change of [{ url: 'https://example.test' }, { url: 'http://user:pass@example.test' }, { url: 'http://example.test/?key=x' },
        { paths: '' }, { paths: '/AP/' }, { paths: 'AP' }, { paths: 'AP/../GL/' }, { paths: 'AP/%2e/' }, { paths: 'AP//x/' }, { key: '' }])
        await assert.rejects(setConnection('drop', { type: 'service', url, paths: 'AP/,GL/2026/', ...change }, 'admin'), /url:|paths:|key:/);
      const saved = await setConnection('drop', { type: 'service', url, paths: 'AP/,GL/2026/', key: 'deployment-secret' }, 'admin');
      assert.ok(!('key' in saved));
      assert.ok(!JSON.stringify(readJson('connections.json', {})).includes('deployment-secret'));
      const c = connections().find(c => c.name === 'drop')!, login = loginOf(c);
      assert.deepEqual(login.offers, [{ id: 'drop:AP/', name: 'AP/ at https://drop.rf.internal/' }, { id: 'drop:GL/2026/', name: 'GL/2026/ at https://drop.rf.internal/' }]);
      logins.saveLogin(ALICE, { ...login, since: '2026-11-04T00:00:00Z' } as never);
      own = { ...inst, ...selected(['drop:AP/']) } as unknown as Instance;
      runs.set('service', own);
      assert.deepEqual(logins.checkTicks(ALICE, ['drop:AP/']), ['drop:AP/']);
      await assert.rejects(checkHost('drop.rf.internal', true), /drop's: no website reaches it/);
      await assert.rejects(checkHost('*.rf.internal', true), /drop's: no website reaches it/);
    });
    await t.test('method, path, query and bytes go unchanged, but credentials and identity come from the server', async () => {
      const body = '{"n": 1, "n": 2}\n';
      const r = await via('PATCH', `${S}/AP/file%20name?overwrite=1&x=%2F`, { token: 'service', body, headers: { 'content-type': 'application/json', 'x-custom': 'kept', authorization: 'Bearer stolen', 'x-rf-runner': 'fake', 'x-rf-instance': 'fake', 'x-rf-run': '99', 'x-rf-series': 'fake', 'x-rf-workspace': 'fake', 'x-rf-role': 'admin', 'x_rf_runner': 'fake' } });
      const q = requests.at(-1)!;
      assert.deepEqual([r.status, r.text, r.headers['x-receipt'], r.headers.location, r.headers.authorization], [201, '{not JSON, passed unchanged}', 'kept', 'https://elsewhere.test/receipt', 'receipt-token']);
      assert.deepEqual([q.method, q.path, q.body, q.headers['content-type'], q.headers['x-custom'], q.headers.authorization], ['PATCH', '/base/AP/file%20name?overwrite=1&x=%2F', body, 'application/json', 'kept', 'Bearer deployment-secret']);
      assert.deepEqual(['runner', 'instance', 'run', 'series', 'workspace'].map(k => q.headers[`x-rf-${k}`]), [ALICE, 'w1', '1', own.seriesId, 'w']);
      assert.deepEqual([q.headers['x-rf-role'], q.headers['x_rf_runner']], [undefined, undefined]);
      const { isWrite: svcIsWrite, actions: svcActions, completeness: svcComp, dupKeys: svcDupKeys, policy: svcPolicy, ...svcCall } = calls().at(-1)!;
      assert.deepEqual(svcCall, { run: 1, name: 'drop', method: 'PATCH', path: '/AP/file%20name?overwrite=1&x=%2F', status: 201, bytes: r.text.length, sent: log.length - 1, sha256: createHash('sha256').update(body).digest('hex'), size: Buffer.byteLength(body) });
      assert.equal(svcIsWrite, true);
      assert.equal(svcActions?.[0]?.op, 'api:PATCH');
      assert.equal((calls().at(-1) as Record<string, unknown>).bodyShape, undefined);
      assert.equal(svcComp?.transport, 'complete');
      assert.equal(svcDupKeys, true);
      assert.deepEqual([svcPolicy?.mode, svcPolicy?.action], ['observe', 'deny']);
      assert.ok(!JSON.stringify(log).includes('deployment-secret'));
    });
    await t.test('GET, HEAD and OPTIONS are reads; every other HTTP method is a write', async () => {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PROPFIND']) {
        const from = log.length;
        assert.equal((await via(method, `${S}/AP/`, { token: 'service' })).status, 201, method);
        const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
        assert.equal(log.slice(from).filter(e => e.op === 'send').length, Number(write), method);
        assert.equal(calls().at(-1)!.size, write ? 0 : undefined, method);
        assert.equal(requests.at(-1)!.method, method);
      }
    });
    await t.test('a chunked body goes on chunked whatever the method, never as a request of its own', async () => {
      const smuggled = 'GET /base/GL/2026/smuggled HTTP/1.1\r\nhost: x\r\n\r\n';
      for (const method of ['GET', 'DELETE', 'OPTIONS']) {
        assert.equal((await via(method, `${S}/AP/`, { token: 'service', body: smuggled, headers: { 'transfer-encoding': 'chunked' } })).status, 201, method);
        assert.deepEqual([requests.at(-1)!.method, requests.at(-1)!.body], [method, smuggled]);
      }
      assert.ok(!requests.some(q => q.path.includes('smuggled')));
    });
    await t.test('a TRACE, which would echo the key, is refused', async () => {
      const before = requests.length;
      assert.match((await via('TRACE', `${S}/AP/`, { token: 'service' })).text, /would echo the credential/);
      assert.equal(requests.length, before);
    });
    await t.test('ticks are prefix boundaries, and raw traversal and encoding tricks never reach the service', async () => {
      const before = requests.length;
      for (const path of ['/AP', '/APother/x', '/GL/2026/file', '/AP/../AP/file', '/AP/%2e%2e/AP/file', '/AP/.%2E/AP/file', '/AP/./file', '/AP/%2ffile', '/AP/x%5cfile', '/AP/%252e%252e/file', '/AP//file', '/AP/%00file', '/AP/%', '/AP/x#ignored', '/AP/..\\AP/file', '/AP/..;/GL/2026/file', '/AP/%2e%2e%3bx/GL/2026/file', '/AP/..%20/GL/2026/file', '/AP/.../file', '/AP/%20/file']) {
        const r = await via('PUT', S, { token: 'service', path, body: 'not sent' });
        assert.equal(r.status, 403, path);
        assert.match(r.text, /ticked prefixes: AP\//, path);
        assert.ok(calls().at(-1)!.refused, path);
      }
      assert.equal(requests.length, before);
      assert.match((await via('GET', `${S}/AP/`)).text, /ticked prefixes: none/);
    });
    await t.test('an early answer logs a stopped upload as incomplete, with the bytes received, rather than hanging the write', async t => {
      let release!: () => void;
      const held = new Promise<void>(ok => release = ok), from = log.length;
      t.after(() => release());
      const body = async function* () { yield Buffer.from('first'); await held; };
      const r = await via('PUT', `${S}/AP/early`, { token: 'service', body: body() });
      assert.deepEqual([r.status, r.text], [409, 'exists']);
      assert.equal(log.slice(from).filter(e => e.op === 'call').length, 0);
      for (let n = 0; !log.slice(from).some(e => e.op === 'call'); n++) {
        assert.ok(n < 100, 'the write was answered and hashed');
        await new Promise(ok => setTimeout(ok, 10));
      }
      assert.deepEqual([calls().at(-1)!.status, calls().at(-1)!.size, calls().at(-1)!.sha256, calls().at(-1)!.incomplete], [409, 5, createHash('sha256').update('first').digest('hex'), true]);
    });
    await t.test('a 256 MiB POST streams before its producer supplies the rest, even as application/json', async () => {
      let first!: () => void;
      const arrived = new Promise<void>(ok => first = ok), chunk = Buffer.alloc(1 << 20, 120), hash = createHash('sha256');
      received = first;
      const body = async function* () {
        hash.update(chunk);
        yield chunk;
        await arrived;
        for (let n = 1; n < 256; n++) { hash.update(chunk); yield chunk; }
      };
      const r = await via('POST', `${S}/AP/big`, { token: 'service', body: body(), headers: { 'content-type': 'application/json' } });
      received = undefined;
      assert.equal(r.status, 201);
      assert.deepEqual([requests.at(-1)!.size, calls().at(-1)!.size, calls().at(-1)!.sha256], [256 << 20, 256 << 20, hash.digest('hex')]);
      assert.equal(requests.at(-1)!.sha256, calls().at(-1)!.sha256);
    });
    await t.test('offers follow admin settings, a run keeps its starting lease, and signing out stops its use', async () => {
      await setConnection('drop', { type: 'service', url, paths: 'AP/,AR/' }, 'admin');
      // A path the admin adds is lent once its person connects it.
      logins.connectService(ALICE, 'drop', 'drop:AR/');
      assert.deepEqual(logins.logins(ALICE).find(l => l.id === 'drop')!.offers.map(o => o.id), ['drop:AP/', 'drop:AR/']);
      saveSeriesSettings(own.series(), { ...seriesSettings(own.series()), consent: { by: ALICE, at: '', workspace: 'w', logins: ['drop:AP/', 'drop:AR/'], autonomous: false } });
      assert.match((await via('GET', `${S}/AR/`, { token: 'service' })).text, /ticked prefixes: AP\//, 'a new tick waits for the next run');
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 201, 'the sealed key survives settings without --key');
      logins.signOut(ALICE, 'drop');
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 403);
      logins.saveLogin(ALICE, { ...loginOf(connections().find(c => c.name === 'drop')!), since: '2026-11-04T00:00:00Z' } as never);
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 403, 'signing back in cannot revive the revoked run');
      own = { ...inst, ...selected(['drop:AP/']) } as unknown as Instance;
      runs.set('service', own);
      callRuns.delete('service');
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 201);
      saveSeriesSettings(own.series(), { ...seriesSettings(own.series()), epoch: 2, consent: { by: ALICE, at: '', workspace: 'w', logins: [], autonomous: false } });
      assert.match((await via('GET', `${S}/AP/`, { token: 'service' })).text, /series authority has ended/);
      own = { ...inst, ...selected(['drop:AP/']) } as unknown as Instance;
      runs.set('service', own);
      callRuns.delete('service');
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 201);
      await setConnection('drop', { type: 'service', url, paths: 'AR/' }, 'admin');
      assert.match((await via('GET', `${S}/AP/`, { token: 'service' })).text, /series authority has ended/, 'an admin removing an offer stops it too');
    });
    await t.test('an environment key works, and a service that is down answers 502', async () => {
      removeConnection('drop');
      await setConnection('drop', { type: 'service', url, paths: 'AP/' }, 'admin');
      own = { ...inst, ...selected(['drop:AP/']) } as unknown as Instance;
      runs.set('service', own);
      callRuns.delete('service');
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 502, 'no key is never Bearer undefined');
      process.env.RF_SERVICE_KEY_DROP = 'environment-secret';
      assert.equal((await via('GET', `${S}/AP/`, { token: 'service' })).status, 201);
      assert.equal(requests.at(-1)!.headers.authorization, 'Bearer environment-secret');
      await new Promise<void>(ok => service.close(() => ok()));
      assert.equal((await via('PUT', `${S}/AP/file`, { token: 'service', body: 'file' })).status, 502);
      assert.ok(calls().at(-1)!.failed);
    });
  } finally {
    service.close();
    service.closeAllConnections();
    removeConnection('drop');
    logins.signOut(ALICE, 'drop');
    delete process.env.RF_SERVICE_KEY_DROP;
    runs.delete('service');
  }
});


test('a provider connection reset before response headers records an estimated cost rather than silently zero', async () => {
  const { drainCalls } = await import('../src/connections.ts');
  assert.equal((await via('POST', `${O}/chat/completions`, json({ user: 'reset-before-headers', messages: [{ role: 'user', content: 'billable request' }] }))).status, 502);
  await drainCalls(callRuns.get('run')!);
  const e = calls().at(-1)!;
  assert.ok(e.cost > 0 && e.estimated === true);
});

test('malformed JSON, malformed SSE, compressed errors, broken compression and HEAD responses do not crash accounting', async () => {
  const { drainCalls } = await import('../src/connections.ts');
  assert.equal((await via('HEAD', `${O}/edge-head`)).status, 200);
  await drainCalls(callRuns.get('run')!);
  assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0, undefined]);
  for (const user of ['malformed-json', 'compressed-error', 'malformed-sse', 'broken-gzip']) {
    const r = await via('POST', `${O}/chat/completions`, json({ user }));
    await drainCalls(callRuns.get('run')!);
    const e = calls().at(-1)!;
    assert.equal(e.status, r.status);
    assert.equal(e.failed, undefined);
    if (user === 'compressed-error') assert.deepEqual([e.cost, e.estimated], [0, undefined]);
    else if (user === 'malformed-sse') assert.deepEqual([e.cost, e.estimated], [0.222, undefined]);
    else assert.ok(e.cost > 0 && e.estimated === true);
  }
});

test('generation lookups use exactly the key that created each call, including cut personal-key streams', async () => {
  const { drainCalls } = await import('../src/connections.ts');
  const { syncCosts } = await import('../src/costs.ts');
  logins.saveLogin(ALICE, { id: 'openrouter', kind: 'key', name: 'OpenRouter', since: '2026-11-04T00:00:00Z', offers: [], enabled: true }, 'sk-or-alice');
  try {
    for (const cut of [false, true]) {
      const id = cut ? 'gen-own-cut' : 'gen-own-embed', from = asked.length;
      generations.set(id, { cost: 0.012345, key: 'sk-or-alice' });
      held = cut ? new Promise(() => {}) : Promise.resolve();
      await via('POST', `${O}/${cut ? 'chat/completions' : 'embeddings'}`, { cut, ...json({ user: id, stream: cut, input: 'test', messages: [] }) });
      await drainCalls(callRuns.get('run')!);
      assert.deepEqual(asked.slice(from).map(a => [a.path, a.auth]), [
        [`/api/v1/${cut ? 'chat/completions' : 'embeddings'}`, 'Bearer sk-or-alice'],
        [`/api/v1/generation?id=${id}`, 'Bearer sk-or-alice'],
      ]);
      assert.equal(calls().at(-1)!.cost, 0.012345);
      assert.equal(syncCosts().at(-1)!.own, true);
    }
  } finally {
    held = Promise.resolve();
    logins.signOut(ALICE, 'openrouter');
  }
  const from = asked.length;
  generations.set('gen-shared-embed', { cost: 0.00001, key: 'the-openrouter-key' });
  await via('POST', `${O}/embeddings`, json({ user: 'gen-shared-embed', input: 'test' }));
  await drainCalls(callRuns.get('run')!);
  assert.ok(asked.slice(from).every(a => a.auth === 'Bearer the-openrouter-key'));
  assert.equal(calls().at(-1)!.cost, 0.00001);
});

test('generation retries share a deadline shorter than the run drain bound, including stalled response bodies', { timeout: 10_000 }, async t => {
  const { drainCalls, hasCalls } = await import('../src/connections.ts');
  generations.set('gen-deadline', { cost: 1, wait404: 2, delay: 800, stall: true });
  await via('POST', `${O}/embeddings`, json({ input: 'test', user: 'gen-deadline' }));
  const a = callRuns.get('run')!;
  t.after(() => drainCalls(a));
  await drainCalls(a);
  assert.equal(hasCalls(a), false, 'cost lookup settled before the five-second drain limit');
  assert.ok(calls().at(-1)!.cost > 0 && calls().at(-1)!.estimated);
});

test('stopping a run aborts a stalled non-streaming provider response', async t => {
  const { abortCalls, drainCalls, hasCalls } = await import('../src/connections.ts');
  let release!: () => void;
  held = new Promise(ok => release = ok);
  t.after(async () => { release(); held = Promise.resolve(); await drainCalls(callRuns.get('run')!); });
  await via('POST', `${O}/chat/completions`, { cut: true, ...json({ user: 'held-json' }) });
  const a = callRuns.get('run')!;
  abortCalls(a);
  await drainCalls(a, 100);
  assert.equal(hasCalls(a), false, 'the provider connection was actually closed, not left behind after the drain timeout');
  assert.ok(calls().at(-1)!.cost > 0 && calls().at(-1)!.estimated);
});

test('compressed SSE is fully decoded before its cost is recorded', async () => {
  const { drainCalls } = await import('../src/connections.ts');
  await via('POST', `${O}/chat/completions`, { ...json({ user: 'gzip-sse' }) });
  await drainCalls(callRuns.get('run')!);
  assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.123456, undefined]);
});

test('cut streams and endpoints without inline usage.cost query /api/v1/generation, or fall back to an estimate marked estimated, without leaking keys', async () => {
  const { drainCalls } = await import('../src/connections.ts');
  const { syncCosts } = await import('../src/costs.ts');
  const token = 'cost-edge';
  const edgeInst = { id: 'edge1', dir: instDir, seriesId: 'weekly', log: started(ticks), doc: { items: [] }, series: () => seriesDir, append: (_by: string, op: string, data: any) => { log.push({ op, data }); return { seq: log.length }; } } as unknown as Instance;
  runs.set(token, edgeInst);
  try {
    // 1. Streaming call cut mid-way: proxy cancels upstream stream, retries 404 once on /api/v1/generation, and records exact charged cost.
    generations.set('gen-cut-1', { cost: 0.0017, wait404: 1 });
    held = new Promise(() => {}); // never resolves unless aborted
    await via('POST', `${O}/chat/completions`, { token, cut: true, ...json({ model: 'openai/gpt-5-mini', stream: true, user: 'gen-cut-1', messages: [{ role: 'user', content: 'Hi' }] }) });
    await drainCalls(callRuns.get(token)!);
    held = Promise.resolve();
    const cutCall = log.findLast(e => e.op === 'call' && e.data.path === '/api/v1/chat/completions')!.data;
    assert.deepEqual([cutCall.cost, cutCall.estimated], [0.0017, undefined], 'charged cost learned from /api/v1/generation after stream cut');
    assert.equal(asked.filter(a => a.path === '/api/v1/generation?id=gen-cut-1').length, 2, 'retried 404 while OpenRouter settled');
    assert.equal(callRuns.get(token)!.estimated, undefined);

    // 2. Non-streaming /messages, /embeddings, /images, binary /audio/speech, and Exa /contents resolve provider cost without buffering audio.
    generations.set('gen-msg-exact', { cost: 0.0063 });
    generations.set('gen-emb-exact', { cost: 0.00005 });
    generations.set('gen-tts-exact', { cost: 0.0024 });
    await via('POST', `${O}/messages`, { token, ...json({ model: 'anthropic/claude-opus-5.5', stream: false, metadata: { gen: 'gen-msg-exact' }, messages: [{ role: 'user', content: 'Hi' }] }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.0063, undefined]);
    await via('POST', `${O}/embeddings`, { token, ...json({ model: 'openai/text-embedding-3-small', input: 'embed me', user: 'gen-emb-exact' }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.00005, undefined]);
    const tts = await via('POST', `${O}/audio/speech`, { token, ...json({ model: 'openai/tts-1', input: 'Hello world', user: 'gen-tts-exact' }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([tts.status, Buffer.byteLength(tts.text), calls().at(-1)!.cost, calls().at(-1)!.estimated], [200, 128, 0.0024, undefined]);
    await via('POST', `${O}/images`, { token, ...json({ model: 'openai/gpt-image-1', prompt: 'chart' }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.04, undefined]);
    await via('POST', 'https://api.exa.ai/contents', { token, ...json({ urls: ['https://a.test'] }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.002, undefined]);

    // 3. Fallback estimation when /api/v1/generation has no record (cut stream, cache-read/write /messages, and Exa without costDollars).
    await via('POST', `${O}/messages`, { token, ...json({ model: 'anthropic/claude-opus-5.5', stream: false, metadata: { gen: 'gen-missing' }, messages: [{ role: 'user', content: 'Hi' }] }) });
    await drainCalls(callRuns.get(token)!);
    const estMsg = calls().at(-1)!;
    // 1000 * $4/M + 200 * $20/M + 5000 * $0.2/M + 500 * $5/M = 0.004 + 0.004 + 0.001 + 0.0025 = 0.0115
    assert.deepEqual([estMsg.cost, estMsg.estimated], [0.0115, true], 'fallback estimate prices input, output, cacheRead and cacheWrite');
    assert.equal(callRuns.get(token)!.estimated, true);

    held = new Promise(() => {});
    await via('POST', `${O}/chat/completions`, { token, cut: true, ...json({ model: 'openai/gpt-5-mini', stream: true, user: 'gen-unrecorded', messages: [{ role: 'user', content: 'Tell me a long story' }] }) });
    await drainCalls(callRuns.get(token)!);
    held = Promise.resolve();
    const estCut = log.findLast(e => e.op === 'call' && e.data.path === '/api/v1/chat/completions')!.data;
    assert.ok(estCut.cost > 0 && estCut.estimated === true, 'cut stream without generation stats is estimated and marked');

    await via('POST', 'https://api.exa.ai/contents', { token, ...json({ urls: ['https://a.test', 'https://b.test'], livecrawl: 'omit-cost' }) });
    await drainCalls(callRuns.get(token)!);
    assert.deepEqual([calls().at(-1)!.cost, calls().at(-1)!.estimated], [0.002, true], 'Exa response without costDollars falls back to estimate');

    // 4. cli.ts try stand-in records against server, and keys never appear in logs or costs.jsonl.
    const { upsertUser } = await import('../src/auth.ts');
    upsertUser(ALICE, { role: 'admin' });
    const tryInst = { id: 'try', dir: '', seriesId: '', log: [{ seq: 1, op: 'create', by: ALICE }, { seq: 2, op: 'run', run: 0, runner: ALICE, initiator: ALICE, authority: { version: 1, owner: ALICE, epoch: 0, workspace: '', logins: [] } }], append: () => ({ seq: 1 }) } as unknown as Instance;
    runs.set('try-tok', tryInst);
    callRuns.set('try-tok', { inst: tryInst, runner: ALICE, n: 0, links: new Map(), cost: 0 });
    await via('POST', `${O}/chat/completions`, { token: 'try-tok', ...json({ model: 'openai/gpt-5-mini', messages: [{ role: 'user', content: 'Hi' }] }) });
    await drainCalls(callRuns.get('try-tok')!);
    const records = syncCosts();
    assert.ok(records.some(r => 'by' in r && r.by === 'server' && r.kind === 'try' && r.person === ALICE && r.cost === 0.001));
    const serialized = JSON.stringify({ log, records });
    assert.ok(!serialized.includes('the-openrouter-key') && !serialized.includes('the-exa-key'), 'keys never reach logs or cost records');
  } finally {
    held = Promise.resolve();
    runs.delete(token);
    runs.delete('try-tok');
    callRuns.delete(token);
    callRuns.delete('try-tok');
  }
});

test('parentOf caches ancestor lookups per user so one runner lacking parent visibility cannot block another runner', async () => {
  const BOB = 'bob-cache@demo.test', CAROL = 'carol-cache@demo.test', { upsertUser } = await import('../src/auth.ts'), { saveTree, tree } = await import('../src/system.ts');
  if (!tree().series.weekly) saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [] } }, series: { weekly: { name: 'Weekly', workspace: 'w' } } });
  upsertUser(BOB, { role: 'admin' });
  upsertUser(CAROL, { role: 'admin' });
  logins.saveLogin(BOB, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: BOB, since: '2026-10-01T00:00:00Z', offers: [{ id: 'm365:item:b!d1/leaf-only', name: 'Leaf' }] }, 'bob-refresh');
  logins.saveLogin(CAROL, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: CAROL, since: '2026-10-01T00:00:00Z', offers: [{ id: 'm365:item:b!d1/y2026', name: '2026' }] }, 'carol-refresh');
  content.deep = 'ok-deep';
  const fetchWas = globalThis.fetch;
  let bobLookups = 0;
  try {
    globalThis.fetch = async (input, init) => {
      const u = new URL(String(input)), auth = new Headers(init?.headers).get('authorization');
      if (u.pathname.endsWith('/token')) {
        const f = new URLSearchParams(String(init?.body ?? '')), rt = f.get('refresh_token');
        if (rt === 'bob-refresh' || rt === 'carol-refresh') return Response.json({ access_token: rt === 'bob-refresh' ? 'bob-tok' : 'tok', refresh_token: rt, expires_in: 3600 });
      }
      if (u.pathname.endsWith('/drives/b!d1/items/mid-folder')) {
        if (auth === 'Bearer bob-tok') bobLookups++;
        return auth === 'Bearer bob-tok'
          ? Response.json({ error: { code: 'itemNotFound' } }, { status: 404 })
          : Response.json({ id: 'mid-folder', parentReference: { driveId: 'b!d1', id: 'y2026' } });
      }
      if (u.pathname.endsWith('/drives/b!d1/items/deep')) {
        return Response.json({ id: 'deep', name: 'deep.csv', parentReference: { driveId: 'b!d1', id: 'mid-folder' } });
      }
      if (u.pathname.endsWith('/drives/b!d1')) return Response.json({ id: 'b!d1', ...drives['b!d1'] });
      return fetchWas(input, init);
    };
    const bobInst = { ...inst, ...selected(['m365:item:b!d1/leaf-only'], BOB) } as unknown as Instance;
    const carolInst = { ...inst, ...selected(['m365:item:b!d1/y2026'], CAROL) } as unknown as Instance;
    runs.set('bob-parent', bobInst);
    runs.set('carol-parent', carolInst);
    const bobRes = await via('GET', `${G}/drives/b!d1/items/deep/content`, { token: 'bob-parent' });
    assert.equal(bobRes.status, 403);
    assert.equal(bobLookups, 1, 'Bob triggered parentOf(mid-folder)');
    const carolRes = await via('GET', `${G}/drives/b!d1/items/deep/content`, { token: 'carol-parent' });
    assert.equal(carolRes.status, 200);
    assert.equal(carolRes.text, 'ok-deep');
  } finally {
    globalThis.fetch = fetchWas;
    runs.delete('bob-parent');
    runs.delete('carol-parent');
  }
});

test('failed server calls record incurred or estimated costs while redacting keys', async () => {
  const { serverCall, upstreams } = await import('../src/connections.ts');
  const { syncCosts } = await import('../src/costs.ts');
  const prevOr = upstreams['openrouter.ai'], prevExa = upstreams['api.exa.ai'], fetchWas = globalThis.fetch;
  let mode = 'reset-headers';
  const provider = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url === '/api/v1/generation?id=gen-srv-body') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"total_cost":0.37}}');
    if (req.url === '/api/v1/generation?id=gen-srv-big') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"total_cost":0.41}}');
    if (req.url?.startsWith('/api/v1/generation')) return void res.writeHead(404).end('{}');
    if (mode === 'reset-headers') return void req.socket.destroy();
    if (mode === 'broken-gzip') return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end('not-gzip');
    if (mode === 'oversize') return void res.writeHead(200, { 'content-type': 'application/json', 'x-generation-id': 'gen-srv-big' }).end('{"x":"' + 'x'.repeat(9 * 1024 * 1024) + '"}');
    res.writeHead(200, { 'content-type': 'application/json', 'x-generation-id': 'gen-srv-body' }).write('{"usage":{"cost":0.37},"x":"');
    setTimeout(() => res.destroy(), 10);
  });
  await new Promise<void>(ok => provider.listen(0, '127.0.0.1', ok));
  const addr = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  upstreams['openrouter.ai'] = upstreams['api.exa.ai'] = addr;
  try {
    const cause = { kind: 'website-check' as const, site: 'portal', person: ALICE };
    for (const [m, exact] of [['reset-headers', null], ['reset-body', 0.37], ['broken-gzip', null], ['oversize', 0.41]] as const) {
      mode = m;
      const before = syncCosts().length;
      let caught: any;
      await serverCall('openrouter', '/api/v1/chat/completions', { model: 'openai/gpt-5-mini', messages: [{ role: 'user', content: 'hi' }] }, cause, 2000).catch(e => { caught = e; });
      assert.ok(caught instanceof Error, m);
      assert.equal(syncCosts().length, before + 1, m);
      const rec = syncCosts().at(-1)!;
      if (exact !== null) {
        assert.deepEqual([caught.cost, caught.estimated, rec.cost, rec.estimated], [exact, false, exact, undefined], m);
      } else {
        assert.ok(caught.cost > 0 && caught.estimated === true && rec.cost === caught.cost && rec.estimated === true, m);
      }
    }

    globalThis.fetch = async () => { throw new Error('leaked the-openrouter-key in transport error'); };
    let redactedErr: any;
    await serverCall('openrouter', '/api/v1/chat/completions', { model: 'openai/gpt-5-mini', messages: [] }, cause, 1000).catch(e => { redactedErr = e; });
    globalThis.fetch = fetchWas;
    assert.equal(redactedErr.message, 'leaked [redacted] in transport error');
    assert.ok(redactedErr.cost > 0 && redactedErr.estimated === true);
  } finally {
    globalThis.fetch = fetchWas;
    upstreams['openrouter.ai'] = prevOr;
    upstreams['api.exa.ai'] = prevExa;
    provider.close();
    provider.closeAllConnections();
  }
});

test('corrupt compressed JSON answers fail the request while still reconciling generation or estimated provider charges', async () => {
  const { call: proxyCall, drainCalls, upstreams } = await import('../src/connections.ts');
  const { syncCosts } = await import('../src/costs.ts');
  const prevOr = upstreams['openrouter.ai'];
  let mode: 'broken-gen' | 'broken-est' | 'valid-gen' = 'broken-gen', lookups = 0;
  const provider = createServer(async (req, res) => {
    if (req.url === '/api/v1/generation?id=gen-corrupt-json') {
      lookups++;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"total_cost":0.37}}');
    }
    if (req.url?.startsWith('/api/v1/generation')) return void res.writeHead(404).end('{}');
    for await (const _ of req) {}
    const full = gzipSync(JSON.stringify({ answer: 'ok' }));
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      ...(mode !== 'broken-est' && { 'x-generation-id': 'gen-corrupt-json' }),
    });
    res.end(mode === 'valid-gen' ? full : full.subarray(0, 12));
  });
  const callLog: any[] = [];
  const mockInst = {
    id: 'corrupt-json-inst', ...selected([]),
    append: (by: string, op: string, data: any) => { callLog.push({ by, op, ...data }); return { seq: callLog.length }; },
  } as unknown as Instance;
  let a: import('../src/connections.ts').CallRun = { inst: mockInst, runner: ALICE, n: 1, links: new Map(), cost: 0 };
  const localProxy = createServer((req, res) => void proxyCall(a, 'openrouter.ai', req, res));
  await Promise.all([
    new Promise<void>(ok => provider.listen(0, '127.0.0.1', ok)),
    new Promise<void>(ok => localProxy.listen(0, '127.0.0.1', ok)),
  ]);
  upstreams['openrouter.ai'] = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const proxyUrl = `http://127.0.0.1:${(localProxy.address() as { port: number }).port}/api/v1/chat/completions`;
  try {
    // 1. Corrupt gzip with x-generation-id: caller request fails, generation charge (0.37) is reconciled and recorded, call logged as failed 502.
    const before1 = syncCosts().length;
    await assert.rejects(fetch(proxyUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'openai/gpt-5-mini', messages: [] }) }).then(r => r.text()));
    await drainCalls(a);
    assert.equal(lookups, 1);
    assert.equal(a.cost, 0.37);
    assert.equal(a.estimated, undefined);
    assert.equal(syncCosts().length, before1 + 1);
    assert.equal(syncCosts().at(-1)!.cost, 0.37);
    assert.equal(syncCosts().at(-1)!.estimated, undefined);
    assert.equal(callLog.at(-1)!.status, 502);
    assert.ok(callLog.at(-1)!.failed);
    assert.equal(callLog.at(-1)!.cost, 0.37);

    // 2. Corrupt gzip without generation charge: caller request fails, fallback estimate recorded and marked estimated, call logged as failed 502.
    mode = 'broken-est';
    a = { inst: mockInst, runner: ALICE, n: 1, links: new Map(), cost: 0 };
    const before2 = syncCosts().length;
    await assert.rejects(fetch(proxyUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'openai/gpt-5-mini', messages: [{ role: 'user', content: 'hi' }] }) }).then(r => r.text()));
    await drainCalls(a);
    assert.ok(a.cost > 0 && a.estimated === true);
    assert.equal(syncCosts().length, before2 + 1);
    assert.equal(syncCosts().at(-1)!.estimated, true);
    assert.equal(callLog.at(-1)!.status, 502);
    assert.ok(callLog.at(-1)!.failed && callLog.at(-1)!.cost === a.cost && callLog.at(-1)!.estimated === true);

    // 3. Control: valid gzip without inline cost succeeds cleanly and resolves generation charge.
    mode = 'valid-gen';
    a = { inst: mockInst, runner: ALICE, n: 1, links: new Map(), cost: 0 };
    const res = await fetch(proxyUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'openai/gpt-5-mini', messages: [] }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { answer: 'ok' });
    await drainCalls(a);
    assert.equal(lookups, 2);
    assert.equal(a.cost, 0.37);
    assert.equal(callLog.at(-1)!.status, 200);
    assert.equal(callLog.at(-1)!.failed, undefined);
  } finally {
    upstreams['openrouter.ai'] = prevOr;
    localProxy.close();
    localProxy.closeAllConnections();
    provider.close();
    provider.closeAllConnections();
  }
});

test('OpenRouter call events persist {in, cacheR, cacheW, out, reason} across SSE and JSON responses', async () => {
  const { call: proxyCall, drainCalls, upstreams } = await import('../src/connections.ts');
  const prevOr = upstreams['openrouter.ai'];
  const provider = createServer(async (req, res) => {
    await Array.fromAsync(req);
    if (req.url === '/api/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'gen-sse-1', choices: [{ delta: { content: 'Hello' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'gen-sse-1',
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 12000, completion_tokens: 320, prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 3000 }, cost: 0.025 },
      })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (req.url === '/api/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'gen-msg-1',
        stop_reason: 'end_turn',
        usage: { input_tokens: 400, output_tokens: 150, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000, cost: 0.012 },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(ok => provider.listen(0, '127.0.0.1', ok));
  const pPort = (provider.address() as AddressInfo).port;
  upstreams['openrouter.ai'] = `http://127.0.0.1:${pPort}`;

  const callLog: any[] = [];
  const mockInst = {
    id: 'telemetry-usage-inst', ...selected([]),
    append: (_by: string, op: string, data: any) => { if (op === 'call') callLog.push(data); return { seq: callLog.length }; },
  } as unknown as Instance;
  let a: import('../src/connections.ts').CallRun = { inst: mockInst, runner: ALICE, n: 1, links: new Map(), cost: 0 };
  const localProxy = createServer((req, res) => void proxyCall(a, 'openrouter.ai', req, res));
  await new Promise<void>(ok => localProxy.listen(0, '127.0.0.1', ok));
  const localPort = (localProxy.address() as AddressInfo).port;
  try {
    const r1 = await fetch(`http://127.0.0.1:${localPort}/api/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'anthropic/claude-opus-5.5', stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    await drainCalls(a);
    const sseEntry = callLog.at(-1)!;
    assert.deepEqual(
      { model: sseEntry.model, cost: sseEntry.cost, in: sseEntry.in, cacheR: sseEntry.cacheR, cacheW: sseEntry.cacheW, out: sseEntry.out, reason: sseEntry.reason },
      { model: 'anthropic/claude-opus-5.5', cost: 0.025, in: 1000, cacheR: 8000, cacheW: 3000, out: 320, reason: 'tool_calls' },
    );

    const r2 = await fetch(`http://127.0.0.1:${localPort}/api/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'anthropic/claude-opus-5.5', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(r2.status, 200);
    await r2.text();
    await drainCalls(a);
    const msgEntry = callLog.at(-1)!;
    assert.deepEqual(
      { model: msgEntry.model, cost: msgEntry.cost, in: msgEntry.in, cacheR: msgEntry.cacheR, cacheW: msgEntry.cacheW, out: msgEntry.out, reason: msgEntry.reason },
      { model: 'anthropic/claude-opus-5.5', cost: 0.012, in: 400, cacheR: 5000, cacheW: 1000, out: 150, reason: 'end_turn' },
    );
  } finally {
    upstreams['openrouter.ai'] = prevOr;
    localProxy.close();
    localProxy.closeAllConnections();
    provider.close();
    provider.closeAllConnections();
  }
});