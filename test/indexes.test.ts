import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { saveSeriesSettings, seriesSettings } from '../src/series.ts';
import { changes, saveTree, tree, writeJson } from '../src/system.ts';
import { openStore, type Instance } from '../src/store.ts';

// A stand-in for Microsoft's sign-in and Graph: a library whose ticked folder has a subfolder shared with Bob, who sees only what is
// under it; a bigger library for a crawl cut by a restart; Dan's OneDrive; and a shared mailbox. Each person's access token is their refresh token,
// which is their address. Delta pages hold three items, or two messages; a cursor's token says where it is.
const ALICE = 'alice@demo.test', BOB = 'bob@demo.test', CAROL = 'carol@demo.test', DAN = 'dan@demo.test', BOX = 'team@demo.test';
const FOLDER = 'm365:item:b!d/top', PUB = 'm365:item:b!d/pub', BIG = 'm365:item:b!big/bigtop', MAIL = `m365:mail:${BOX}`, SITE = 'm365:site:host,s1,w1', ONEDRIVE = 'm365:onedrive';
const tmp = mkdtempSync(join(tmpdir(), 'rf-index-'));
let graph: Server, base = '', ix: typeof import('../src/indexes.ts'), logins: typeof import('../src/logins.ts');

type Item = Record<string, any>;
const state: Record<string, Map<string, Item>> = {}, changed: { at: string; seq: number; id: string; where: string }[] = [];
let seq = 0;
const put = (at: string, item: Item, where = '') => { (state[at] ??= new Map()).set(item.id, item); changed.push({ at, seq: ++seq, id: item.id, where }); };
const file = (d: string, id: string, name: string, parent: string, more = {}) => ({ id, name, file: {}, parentReference: { driveId: d, id: parent }, ...more });
const folder = (d: string, id: string, name: string, parent: string, more = {}) => ({ id, name, folder: {}, parentReference: { driveId: d, id: parent }, ...more });
const parentOf = (d: string, id: string) => state[d].get(id)?.parentReference?.id;
const under = (d: string, id: string, top: string) => { for (let x: string | undefined = id; x; x = parentOf(d, x)) if (x === top) return true; return false; };
const locked = new Set<string>(), closed = new Set<string>();
const sees = (who: string, d: string, id: string) => !locked.has(who) && (who !== BOB || under(d, id, 'pub'));

// What each person asked: each request inside a $batch, with its Prefer, and each $batch's size. `hold` keeps a page unanswered,
// for a crawl to be cut; `once` answers a person's next delta request with a status instead.
const asked: { who: string; url: string; prefer?: string }[] = [], batches: number[] = [];
let hold: { token: string; reached: () => void } | undefined;
let slowBatch = false;
const once = new Map<string, number>();

function delta(who: string, d: string, scope: string | undefined, token: string | null): { status: number; headers?: Record<string, string>; body: any } {
  const link = (t: string) => `${base}/v1.0/drives/${d}/${scope ? `items/${scope}` : 'root'}/delta?token=${t}`;
  if (token === 'gone') return { status: 410, body: { error: { code: 'resyncRequired' } } };
  if ((scope && !sees(who, d, scope)) || closed.has(`${who} ${d}`)) return { status: 403, body: { error: { code: 'accessDenied' } } };
  const trick = once.get(who);
  if (trick) return once.delete(who), { status: trick, headers: { 'Retry-After': '120' }, body: { error: { code: 'activityLimitReached' } } };
  const inScope = (id: string) => !scope || under(d, id, scope);
  if (token?.startsWith('s')) {
    const ids = [...new Set(changed.filter(c => c.at === d && c.seq > Number(token.slice(1))).map(c => c.id))];
    return { status: 200, body: { value: ids.map(id => state[d].get(id)!).filter(it => it.deleted || (inScope(it.id) && sees(who, d, it.id))), '@odata.deltaLink': link(`s${seq}`) } };
  }
  const [at, from] = token ? token.slice(1).split('.').map(Number) : [0, seq];
  const all = [...state[d].values()].filter(it => !it.deleted && inScope(it.id) && sees(who, d, it.id)), page = all.slice(at, at + 3);
  return { status: 200, body: { value: page, ...(at + 3 < all.length ? { '@odata.nextLink': link(`c${at + 3}.${from}`) } : { '@odata.deltaLink': link(`s${from}`) }) } };
}

// The shared mailbox: its folders, then each folder's messages; a folder that's gone answers 404.
function mail(fid: string | undefined, token: string | null): { status: number; body: any } {
  if (fid && state.mail.get(fid)?.['@removed']) return { status: 404, body: { error: { code: 'ErrorItemNotFound' } } };
  const where = fid ?? '', link = (t: string) => `${base}/v1.0/users/${encodeURIComponent(BOX)}/mailFolders/${fid ? `${fid}/messages/` : ''}delta?$deltatoken=${t}`;
  if (token?.startsWith('s')) {
    const ids = [...new Set(changed.filter(c => c.at === 'mail' && c.where === where && c.seq > Number(token.slice(1))).map(c => c.id))];
    return { status: 200, body: { value: ids.map(id => state.mail.get(id)), '@odata.deltaLink': link(`s${seq}`) } };
  }
  const [at, from] = token ? token.slice(1).split('.').map(Number) : [0, seq];
  const all = [...state.mail.values()].filter(it => !it['@removed'] && (fid ? it.parentFolderId === fid && it.subject : it.displayName)), page = all.slice(at, at + 2);
  return { status: 200, body: { value: page, ...(at + 2 < all.length ? { '@odata.nextLink': link(`c${at + 2}.${from}`) } : { '@odata.deltaLink': link(`s${from}`) }) } };
}

function answer(who: string, url: string, prefer?: string): { status: number; headers?: Record<string, string>; body: any } {
  asked.push({ who, url, prefer });
  const u = new URL(url, 'http://x'), path = decodeURIComponent(u.pathname).replace(/^\/v1\.0/, ''), token = u.searchParams.get('token') ?? u.searchParams.get('$deltatoken');
  let m;
  if ((m = /^\/drives\/([^/]+)\/(?:items\/([^/]+)|root)\/delta$/.exec(path))) return delta(who, m[1], m[2], token);
  if (path === '/me/drive/root/delta' && who === DAN) return delta(who, 'b!own', undefined, token);
  if ((m = /^\/users\/[^/]+\/mailFolders\/(?:([^/]+)\/messages\/)?delta$/.exec(path))) return mail(m[1], token);
  if (path === '/sites/host,s1,w1/drives') return { status: 200, body: u.searchParams.has('$skiptoken') ? { value: [{ id: 'b!big' }] } : { value: [{ id: 'b!d' }], '@odata.nextLink': `${base}/v1.0/sites/host,s1,w1/drives?$select=id&$skiptoken=libraries%2Bpage%2F2` } };
  return { status: 404, body: { error: { code: 'itemNotFound', message: path } } };
}

before(async () => {
  graph = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', c => (body += c)).on('end', () => {
      const send = (status: number, b: unknown, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(b));
      const path = new URL(req.url!, 'http://x').pathname, who = (req.headers.authorization ?? '').replace('Bearer ', '');
      if (path === '/.well-known/openid-configuration') return send(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` });
      if (path === '/token') {
        const r = new URLSearchParams(body).get('refresh_token');
        if (r === 'bad-app') return send(401, { error: 'invalid_client', error_description: "AADSTS7000215: Invalid client secret provided for 'app'." });
        return r === 'expired' ? send(400, { error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired.' }) : send(200, { access_token: r, expires_in: 3600 });
      }
      if (path === '/v1.0/$batch') {
        const requests = JSON.parse(body).requests as { id: string; url: string; headers?: { prefer?: string } }[];
        batches.push(requests.length);
        const responses = requests.map(r => ({ id: r.id, ...answer(who, r.url, r.headers?.prefer) }));
        if (hold && requests.some(r => r.url.includes(`token=${hold!.token}`))) return hold.reached();
        if (slowBatch) {
          slowBatch = false;
          setTimeout(() => !res.destroyed && send(200, { responses }), 250).unref();
          return;
        }
        return send(200, { responses });
      }
      const a = answer(who, req.url!);
      send(a.status, a.body, a.headers);
    });
  });
  await new Promise<void>(ok => graph.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(graph.address() as { port: number }).port}`;
  Object.assign(process.env, { RF_OIDC_ISSUER: base, RF_OIDC_CLIENT_ID: 'app', RF_PUBLIC_URL: 'http://127.0.0.1:1', RF_M365_SCOPES: 'Mail.Read Mail.Read.Shared Files.Read.All Sites.Read.All' });
  const { initSystem } = await import('../src/system.ts');
  const { upsertUser } = await import('../src/auth.ts');
  initSystem(tmp);
  openStore(tmp);
  saveTree({ workspaces: { w: { name: 'W', owners: [ALICE], members: [BOB, CAROL, DAN] } }, series: { weekly: { name: 'Weekly', workspace: 'w' } } });
  for (const p of [ALICE, BOB, CAROL, DAN]) upsertUser(p, { role: 'user' });
  (await import('../src/connections/graph.ts')).endpoints.graph = base;
  logins = await import('../src/logins.ts');
  ix = await import('../src/indexes.ts');
  put('b!d', { id: 'droot', name: 'root', root: {}, folder: {}, parentReference: { driveId: 'b!d' } });
  put('b!d', folder('b!d', 'top', 'LFM', 'droot'));
  put('b!d', file('b!d', 'f1', 'aging.xlsx', 'top'));
  put('b!d', folder('b!d', 'sub', '2026', 'top'));
  put('b!d', file('b!d', 'f2', 'march.xlsx', 'sub'));
  put('b!d', folder('b!d', 'pub', 'Shared with Bob', 'top', { shared: { scope: 'users' } }));
  put('b!d', file('b!d', 'f3', 'bob.xlsx', 'pub'));
  put('b!d', file('b!d', 'out', 'elsewhere.xlsx', 'droot'));
  put('b!big', { id: 'bigroot', name: 'root', root: {}, folder: {}, parentReference: { driveId: 'b!big' } });
  put('b!big', folder('b!big', 'bigtop', 'Big', 'bigroot'));
  for (let i = 1; i <= 8; i++) put('b!big', file('b!big', `b${i}`, `${i}.xlsx`, 'bigtop'));
  put('b!own', { id: 'oroot', name: 'root', root: {}, folder: {}, parentReference: { driveId: 'b!own' } });
  put('b!own', file('b!own', 'o1', 'notes.docx', 'oroot'));
  put('mail', { id: 'fin', displayName: 'Inbox', parentFolderId: 'mroot' }, '');
  put('mail', { id: 'fsub', displayName: 'Clients', parentFolderId: 'fin' }, '');
  put('mail', { id: 'farc', displayName: 'Archive', parentFolderId: 'mroot' }, '');
  for (const [id, f] of [['m1', 'fin'], ['m2', 'fin'], ['m3', 'fin'], ['m4', 'fsub'], ['m5', 'farc']]) put('mail', { id, subject: `Re: ${id}`, parentFolderId: f, body: { contentType: 'text', content: `about ${id}` } }, f);
});
after(async () => { await ix.stopIndexing(); graph.close(); rmSync(tmp, { recursive: true, force: true }); });

const offer = (who: string, offers: { id: string; name: string }[], since = '2026-11-01T00:00:00Z', secret = who) =>
  logins.saveLogin(who, { id: 'm365', kind: 'm365', name: 'Microsoft 365', account: who, since, offers }, secret);
const at = (who: string, offerId: string) => join(logins.personDir(who), 'index', createHash('sha256').update(offerId).digest('hex').slice(0, 16));
const cache = (who: string, offerId: string) => JSON.parse(readFileSync(`${at(who, offerId)}.json`, 'utf8'));
const feedOf = (who: string, offerId: string) => `${at(who, offerId)}.${cache(who, offerId).gen}.ndjson.zst`;
const lines = (f: string) => (existsSync(f) ? zstdDecompressSync(readFileSync(f)).toString().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
// What a feed says now: a later line for an id replaces an earlier one, and a deleted or @removed one removes it, a folder's with
// everything under it.
function now(feed: Item[]) {
  const m = new Map<string, Item>(), gone = new Set<string>(), up = (l: Item) => l.parentFolderId ?? l.parentReference?.id ?? l.parentReference?.driveId;
  for (const l of feed) l.deleted || l['@removed'] ? (m.delete(l.id), gone.add(l.id)) : (m.set(l.id, l), gone.delete(l.id));
  const dead = (id: string | undefined): boolean => id !== undefined && (gone.has(id) || (m.has(id) && dead(up(m.get(id)!))));
  return [...m.keys()].filter(id => !dead(up(m.get(id)!))).sort();
}
const until = async (done: () => boolean) => { for (let i = 0; !done(); i++) { assert.ok(i < 3000, 'it never happened'); await new Promise(ok => setTimeout(ok, 20)); } };
// The worker runs until `done`, then stops once what it's doing ends, a tidy-up after a slice included, so that what a test writes
// next doesn't race it.
async function work(done: () => boolean) {
  ix.startIndexing();
  await until(done);
  await ix.stopIndexing();
}
const settled = (who: string, ...offerIds: string[]) => () =>
  offerIds.every(o => existsSync(`${at(who, o)}.json`) && Object.values(cache(who, o).parts).every((p: any) => p.due === null || p.due > Date.now()));
// The worker catches a person's caches up now, as it would within the hour.
async function due(who: string, ...offerIds: string[]) {
  for (const o of offerIds) {
    const c = cache(who, o);
    for (const p of Object.values(c.parts) as { due: number | null }[]) p.due = Date.now();
    writeFileSync(`${at(who, o)}.json`, JSON.stringify(c));
  }
  await work(settled(who, ...offerIds));
}

// A run of `who`'s with these offers ticked, and what it reads at $RF_INDEX: it never waits.
let serial = 0;
function instance(who: string, ticked: string[]) {
  const seriesId = `selected-${++serial}`, dir = join(tmp, 'series', seriesId);
  saveTree({ ...tree(), series: { ...tree().series, [seriesId]: { name: seriesId, workspace: 'w' } } });
  saveSeriesSettings(dir, { version: 1, owner: who, epoch: 1, since: '', consent: { by: who, at: '', workspace: 'w', logins: ticked, autonomous: false } });
  return { seriesId, series: () => dir, log: [{ seq: 1, at: '', by: who, op: 'create' }, { seq: 2, at: '', by: 'server', op: 'run', run: 1, runner: who, initiator: who, authority: { version: 1, owner: who, epoch: 1, workspace: 'w', logins: ticked } }] } as unknown as Instance;
}
async function run(who: string, ticked: string[]) {
  const to = join(tmp, '.rf', 'runs', `run-${Math.random()}`);
  await ix.prepare(instance(who, ticked), to, 1);
  return (name: string) => ({ lines: lines(join(to, `${name}.ndjson.zst`)), meta: existsSync(join(to, `${name}.json`)) ? JSON.parse(readFileSync(join(to, `${name}.json`), 'utf8')) : null, file: join(to, `${name}.ndjson.zst`) });
}

test('a crawl cut by a restart goes on at the page it was on, and meanwhile a run starts at once with what is committed', async () => {
  offer(DAN, [{ id: BIG, name: 'Big' }]);
  const env = { ...process.env, ROOT: tmp, GRAPH: base, SRC: new URL('../src/', import.meta.url).href };
  const script = `const { initSystem } = await import(process.env.SRC + 'system.ts'); initSystem(process.env.ROOT);
    (await import(process.env.SRC + 'connections/graph.ts')).endpoints.graph = process.env.GRAPH;
    (await import(process.env.SRC + 'indexes.ts')).startIndexing(); setInterval(() => {}, 1000);`;
  const child = () => spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'inherit' });
  const reached = new Promise<void>(ok => { hold = { token: 'c6', reached: ok }; });
  const first = child();
  await reached;
  first.kill('SIGKILL');
  await new Promise(ok => first.on('exit', ok));
  hold = undefined;
  assert.match(cache(DAN, BIG).parts[''].link, /token=c6\./, 'the cursor is at the third page');
  // What a write cut short leaves past the committed length isn't the run's.
  appendFileSync(feedOf(DAN, BIG), zstdCompressSync(`${JSON.stringify({ id: 'b9', name: 'half-written.xlsx' })}\n`));
  const asking = asked.length, d = (await run(DAN, [BIG]))('Big');
  assert.equal(asked.length, asking, 'the run asked Graph nothing');
  assert.equal(d.lines.length, 6, 'two pages were committed');
  assert.equal(d.meta.as_of, null, 'still being built');
  const from = asked.length, second = child();
  await until(() => !!cache(DAN, BIG).parts[''].delta);
  second.kill('SIGKILL');
  await new Promise(ok => second.on('exit', ok));
  assert.match(asked.filter((a, i) => i >= from && a.who === DAN)[0].url, /token=c6\./, 'the restart asked for the third page first');
  assert.deepEqual(now(lines(feedOf(DAN, BIG))), ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'bigtop']);
});

test("each person's cache is their own delta feed, and a run gets a copy of it, once its first crawl has begun", async () => {
  offer(ALICE, [{ id: FOLDER, name: 'Folder LFM, Reports' }]);
  assert.deepEqual(ix.sources(instance(ALICE, [FOLDER]), 1), [], 'none before its first crawl');
  await work(settled(ALICE, FOLDER));
  assert.deepEqual(ix.sources(instance(ALICE, [FOLDER]), 1).map(({ o }) => o.id), [FOLDER]);
  const a = (await run(ALICE, [FOLDER]))('Folder LFM, Reports');
  assert.deepEqual(now(a.lines), ['f1', 'f2', 'f3', 'pub', 'sub', 'top']);
  assert.deepEqual(a.lines.find(l => l.id === 'pub'), state['b!d'].get('pub'), "Graph's own JSON, verbatim");
  assert.deepEqual(a.meta, { source: FOLDER, as_of: cache(ALICE, FOLDER).parts[''].as_of, deltaLinks: [`${base}/v1.0/drives/b!d/items/top/delta?token=s${seq}`] });
  assert.notEqual(statSync(a.file).ino, statSync(feedOf(ALICE, FOLDER)).ino, 'a copy, not the cache itself');
  assert.ok(asked.filter(q => q.who === ALICE).every(q => q.prefer === 'deltashowremovedasdeleted'));
  // Bob can't open the folder, so he has no cache of it; the folder shared with him he has, as his token sees it.
  offer(BOB, [{ id: FOLDER, name: 'Folder LFM, Reports' }, { id: PUB, name: 'Folder Shared with Bob, Reports' }]);
  await work(settled(BOB, FOLDER, PUB));
  const b = await run(BOB, [FOLDER, PUB]);
  assert.deepEqual(b('Folder LFM, Reports').lines, []);
  assert.equal(b('Folder LFM, Reports').meta.as_of, null);
  assert.match(cache(BOB, FOLDER).parts[''].error, /403/);
  assert.deepEqual(now(b('Folder Shared with Bob, Reports').lines), ['f3', 'pub']);
  // Someone with no cache yet gets nothing of it.
  offer(CAROL, [{ id: FOLDER, name: 'Folder LFM, Reports' }]);
  assert.equal((await run(CAROL, [FOLDER]))('Folder LFM, Reports').meta, null);
});

test('changes are appended, a later line winning', async () => {
  put('b!d', { ...state['b!d'].get('f1')!, name: 'aging v2.xlsx' });
  put('b!d', { id: 'f3', deleted: {} });
  await due(ALICE, FOLDER);
  const a = (await run(ALICE, [FOLDER]))('Folder LFM, Reports');
  assert.deepEqual(now(a.lines), ['f1', 'f2', 'pub', 'sub', 'top']);
  assert.equal(a.lines.findLast(l => l.id === 'f1').name, 'aging v2.xlsx');
});

test('a crash after a batch is appended but before its .json is replaced replays the batch and nothing else', async () => {
  appendFileSync(feedOf(ALICE, FOLDER), zstdCompressSync(`${JSON.stringify({ id: 'f9', name: 'half-written.xlsx' })}\n`));
  put('b!d', file('b!d', 'f4', 'april.xlsx', 'top'));
  await due(ALICE, FOLDER);
  const feed = lines(feedOf(ALICE, FOLDER));
  assert.ok(!feed.some(l => l.id === 'f9'));
  assert.deepEqual(feed.filter(l => l.id === 'f4'), [state['b!d'].get('f4')]);
  assert.equal(statSync(feedOf(ALICE, FOLDER)).size, cache(ALICE, FOLDER).length);
});

test('a 410 starts a new feed, leaving nothing from before the gap in the cache or a new run', async () => {
  put('b!d', file('b!d', 'gap', 'no-longer-visible.xlsx', 'top'));
  await due(ALICE, FOLDER);
  assert.ok(now(lines(feedOf(ALICE, FOLDER))).includes('gap'));
  state['b!d'].set('gap', { id: 'gap', deleted: {} });
  const c = cache(ALICE, FOLDER), old = feedOf(ALICE, FOLDER);
  c.parts[''].link = `${base}/v1.0/drives/b!d/items/top/delta?token=gone`;
  writeFileSync(`${at(ALICE, FOLDER)}.json`, JSON.stringify(c));
  const from = asked.length;
  await due(ALICE, FOLDER);
  assert.deepEqual(asked.slice(from).filter(q => q.who === ALICE).map(q => new URL(q.url, base).search).slice(0, 2), ['?token=gone', '']);
  const current = now(lines(feedOf(ALICE, FOLDER))), copy = now((await run(ALICE, [FOLDER]))('Folder LFM, Reports').lines), oldExists = existsSync(old);
  put('b!d', { id: 'gap', deleted: {} });
  await due(ALICE, FOLDER);
  assert.deepEqual(current, ['f1', 'f2', 'f4', 'pub', 'sub', 'top']);
  assert.ok(cache(ALICE, FOLDER).parts[''].delta);
  assert.equal(oldExists, false, 'the feed from before the gap is gone');
  assert.deepEqual(copy, ['f1', 'f2', 'f4', 'pub', 'sub', 'top']);
});

test('the tidy-up writes a new feed without what later lines replaced or removed, a deleted folder with everything under it, and a run copying it meanwhile gets the old feed or the new', async () => {
  // As Graph's delta does, the folder's deletion comes alone.
  put('b!d', { id: 'sub', deleted: {} });
  state['b!d'].set('f2', { id: 'f2', deleted: {} });
  await due(ALICE, FOLDER);
  // Many lines to fold, so the tidy-up takes a while.
  const c = cache(ALICE, FOLDER), f = feedOf(ALICE, FOLDER), next = `${at(ALICE, FOLDER)}.${c.gen + 1}.ndjson.zst`;
  appendFileSync(f, zstdCompressSync(Array.from({ length: 20_000 }, () => `${JSON.stringify(state['b!d'].get('f1'))}\n`).join('')));
  Object.assign(c, { length: statSync(f).size, lines: c.lines + 20_000 });
  writeFileSync(`${at(ALICE, FOLDER)}.json`, JSON.stringify(c));
  const old = readFileSync(f), copies: { racing: boolean; bytes: Buffer }[] = [];
  const copy = async () => {
    // Out of .rf/runs, which each start of the worker empties, as a copy now takes turns of the event loop.
    const racing = existsSync(next), to = join(tmp, 'races', `race-${copies.length}`);
    await ix.prepare(instance(ALICE, [FOLDER]), to, 1);
    copies.push({ racing, bytes: readFileSync(join(to, 'Folder LFM, Reports.ndjson.zst')) });
  };
  let done = false;
  const copying = (async () => { while (!done) await copy(); })();
  await due(ALICE, FOLDER);
  done = true;
  await copying;
  await copy();
  const tidied = readFileSync(feedOf(ALICE, FOLDER));
  assert.ok(copies.every(x => x.bytes.equals(old) || x.bytes.equals(tidied)), 'each copy was the old feed or the new');
  assert.ok(copies.some(x => x.racing && x.bytes.equals(old)), 'some while the new feed was being written');
  assert.ok(copies.at(-1)!.bytes.equals(tidied));
  assert.equal(existsSync(f), false, 'the old feed is gone');
  const feed = lines(feedOf(ALICE, FOLDER));
  assert.deepEqual(feed.map(l => l.id).sort(), ['f1', 'f4', 'pub', 'top']);
  assert.equal(feed.find(l => l.id === 'f1').name, 'aging v2.xlsx');
});

test('a 429 waits as Retry-After says, at the same page', async () => {
  const link = cache(ALICE, FOLDER).parts[''].link;
  once.set(ALICE, 429);
  await due(ALICE, FOLDER);
  const p = cache(ALICE, FOLDER).parts[''];
  assert.equal(p.link, link);
  assert.match(p.error, /429/);
  assert.ok(Math.abs(p.due - (Date.now() + 120_000)) < 10_000);
  assert.deepEqual(now((await run(ALICE, [FOLDER]))('Folder LFM, Reports').lines), ['f1', 'f4', 'pub', 'top']);
});

test("a person's next run resumes parts stopped after five non-transient failures, without waiting or restarting their page", async () => {
  const link = cache(ALICE, FOLDER).parts[''].link;
  for (let i = 1; i <= 5; i++) {
    once.set(ALICE, 400);
    await due(ALICE, FOLDER);
    assert.equal(cache(ALICE, FOLDER).parts[''].tries, i);
    if (i === 1) {
      const retry = cache(ALICE, FOLDER).parts[''].due;
      await run(ALICE, [FOLDER]);
      assert.equal(cache(ALICE, FOLDER).parts[''].due, retry, 'a run leaves a scheduled retry alone');
    }
  }
  assert.equal(cache(ALICE, FOLDER).parts[''].due, null);
  const from = asked.length, bytes = readFileSync(feedOf(ALICE, FOLDER)), copy = (await run(ALICE, [FOLDER]))('Folder LFM, Reports');
  assert.equal(asked.length, from, 'the copy asked Graph nothing');
  assert.deepEqual(readFileSync(copy.file), bytes);
  await new Promise(setImmediate);
  const p = cache(ALICE, FOLDER).parts[''];
  assert.notEqual(p.due, null, 'the stopped part is due again');
  assert.equal(p.tries, 0);
  assert.equal(p.link, link);
  await work(() => cache(ALICE, FOLDER).parts[''].error === null && settled(ALICE, FOLDER)());
  assert.equal(asked.slice(from).find(q => q.who === ALICE)!.url, link.slice(`${base}/v1.0`.length));
});

test('transient Graph errors (500, 502, 504 and TimeoutError) retry indefinitely with backoff capped at one hour', async () => {
  const link = cache(ALICE, FOLDER).parts[''].link;
  const statuses = [500, 502, 504, 500, 502, 504, 500];
  const expectedMin = [1, 2, 4, 8, 16, 32, 60];
  for (let i = 0; i < statuses.length; i++) {
    once.set(ALICE, statuses[i]);
    const before = Date.now();
    await due(ALICE, FOLDER);
    const p = cache(ALICE, FOLDER).parts[''];
    assert.equal(p.tries, i + 1);
    assert.notEqual(p.due, null, `attempt ${i + 1} (${statuses[i]}) never stops`);
    assert.ok(Math.abs(p.due - (before + expectedMin[i] * 60_000)) < 15_000, `attempt ${i + 1} backs off ~${expectedMin[i]}m`);
    assert.equal(p.link, link);
  }
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => origTimeout(40);
  try {
    slowBatch = true;
    const before = Date.now();
    await due(ALICE, FOLDER);
    const p = cache(ALICE, FOLDER).parts[''];
    assert.equal(p.tries, 8);
    assert.match(p.error, /^The operation was aborted due to timeout\b/);
    assert.notEqual(p.due, null);
    assert.ok(Math.abs(p.due - (before + 60 * 60_000)) < 15_000, 'TimeoutError backoff stays capped at 60m');
  } finally {
    AbortSignal.timeout = origTimeout;
    slowBatch = false;
  }
  await due(ALICE, FOLDER);
  assert.equal(cache(ALICE, FOLDER).parts[''].error, null);
  assert.equal(cache(ALICE, FOLDER).parts[''].tries, 0);
});

test('a local token-renewal 502 (such as an expired app secret) stops after five tries instead of retrying forever', async () => {
  const prevLogin = logins.logins(ALICE).find(l => l.id === 'm365')!;
  offer(ALICE, prevLogin.offers, '2026-11-03T00:00:00Z', 'bad-app');
  try {
    for (let i = 1; i <= 5; i++) {
      await due(ALICE, FOLDER);
      assert.equal(cache(ALICE, FOLDER).parts[''].tries, i);
      assert.match(cache(ALICE, FOLDER).parts[''].error, /^Microsoft did not renew the login:/);
    }
    assert.equal(cache(ALICE, FOLDER).parts[''].due, null, 'fifth failed renewal stops the part');
    assert.equal(logins.logins(ALICE).find(l => l.id === 'm365')!.expired, undefined, 'app-secret failure does not expire the user login');
  } finally {
    offer(ALICE, prevLogin.offers, '2026-11-03T01:00:00Z', ALICE);
    await due(ALICE, FOLDER);
  }
});

test('startIndexing re-arms only live offered parts stopped on transient errors, leaving 404 and expired logins paused', async () => {
  const stopWith = (who: string, offerId: string, error: string) => {
    const c = cache(who, offerId);
    Object.assign(c.parts[''], { due: null, tries: 5, error });
    writeFileSync(`${at(who, offerId)}.json`, JSON.stringify(c));
  };
  // Live offered transient stops (500, 502, 504, timeout) all resume on startup and recover.
  for (const err of [
    'Microsoft Graph answered 500: null',
    'Microsoft Graph answered 502: {"error":{"code":"UnknownError"}}',
    'Microsoft Graph answered 504: {"error":{"code":"UnknownError"}}',
    'The operation was aborted due to timeout',
  ]) {
    stopWith(ALICE, FOLDER, err);
    await work(() => cache(ALICE, FOLDER).parts[''].error === null && settled(ALICE, FOLDER)());
    assert.notEqual(cache(ALICE, FOLDER).parts[''].due, null);
    assert.equal(cache(ALICE, FOLDER).parts[''].tries, 0);
  }
  // A non-transient 404 stop stays paused across startup.
  stopWith(ALICE, FOLDER, 'Microsoft Graph answered 404: {"error":{"code":"ErrorItemNotFound"}}');
  await work(() => true);
  assert.equal(cache(ALICE, FOLDER).parts[''].due, null);
  assert.equal(cache(ALICE, FOLDER).parts[''].tries, 5);
  // Restore ALICE FOLDER to healthy.
  await due(ALICE, FOLDER);
  // An expired login with a transient stop stays paused across startup.
  const danLogin = logins.logins(DAN).find(l => l.id === 'm365')!;
  logins.saveLogin(DAN, { ...danLogin, expired: true }, DAN);
  stopWith(DAN, BIG, 'Microsoft Graph answered 502: {"error":{"code":"UnknownError"}}');
  try {
    await work(() => true);
    assert.equal(cache(DAN, BIG).parts[''].due, null);
    assert.equal(cache(DAN, BIG).parts[''].tries, 5);
  } finally {
    logins.saveLogin(DAN, { ...danLogin, expired: undefined }, DAN);
    await due(DAN, BIG);
  }
});

test('an expired login pauses its cache until its person signs in again, then it goes on at the same page', async () => {
  const link = cache(ALICE, FOLDER).parts[''].link;
  offer(ALICE, [{ id: FOLDER, name: 'Folder LFM, Reports' }], '2026-11-04T00:00:00Z', 'expired');
  await due(ALICE, FOLDER);
  assert.equal(cache(ALICE, FOLDER).parts[''].due, null);
  assert.match(cache(ALICE, FOLDER).parts[''].error, /login/);
  assert.equal((await run(ALICE, [FOLDER]))('Folder LFM, Reports').lines.length, 4, 'a run gets what there is');
  await new Promise(setImmediate);
  assert.equal(cache(ALICE, FOLDER).parts[''].due, null, 'a run leaves an expired login paused');
  const from = asked.length;
  offer(ALICE, [{ id: FOLDER, name: 'Folder LFM, Reports' }], '2026-11-04T01:00:00Z');
  await work(() => cache(ALICE, FOLDER).parts[''].error === null && settled(ALICE, FOLDER)());
  assert.equal(asked.slice(from).find(q => q.who === ALICE)!.url, link.slice(`${base}/v1.0`.length));
});

test('a line holding U+2028 or U+2029 stays one line: the tidy-up reads it whole, and the feed escapes them', async () => {
  const name = 'line\u2028and\u2029paragraph.xlsx', item = file('b!d', 'f5', name, 'top');
  // A feed written before they were escaped holds them raw, as JSON.stringify leaves them.
  const c = cache(ALICE, FOLDER), f = feedOf(ALICE, FOLDER);
  appendFileSync(f, zstdCompressSync(`${JSON.stringify(item)}\n`));
  Object.assign(c, { length: statSync(f).size, lines: c.lines + 1, base: 0 });
  writeFileSync(`${at(ALICE, FOLDER)}.json`, JSON.stringify(c));
  put('b!d', item);
  await due(ALICE, FOLDER);
  assert.ok(cache(ALICE, FOLDER).gen > c.gen, 'tidied');
  const text = zstdDecompressSync(readFileSync(feedOf(ALICE, FOLDER))).toString();
  assert.ok(!/[\u2028\u2029]/.test(text) && text.includes('\\u2028') && text.includes('\\u2029'));
  assert.deepEqual(lines(feedOf(ALICE, FOLDER)).filter(l => l.id === 'f5').map(l => l.name), [name]);
  put('b!d', { id: 'f5', deleted: {} });
  await due(ALICE, FOLDER);
});

test('losing the source deletes the cache', async () => {
  const f = feedOf(ALICE, FOLDER);
  locked.add(ALICE);
  await due(ALICE, FOLDER);
  locked.delete(ALICE);
  assert.equal(existsSync(f), false);
  assert.equal(cache(ALICE, FOLDER).length, 0);
  assert.match(cache(ALICE, FOLDER).parts[''].error, /403/);
  const a = (await run(ALICE, [FOLDER]))('Folder LFM, Reports');
  assert.deepEqual(a.lines, []);
  assert.equal(a.meta.as_of, null);
});

test("a mailbox: its folder list, then every folder's messages, 20 folders to a $batch, and what goes", async () => {
  offer(CAROL, [{ id: MAIL, name: `Mailbox ${BOX}` }]);
  const from = batches.length;
  await work(settled(CAROL, MAIL));
  const c = (await run(CAROL, [MAIL]))(`Mailbox ${BOX}`);
  assert.deepEqual(now(c.lines), ['farc', 'fin', 'fsub', 'm1', 'm2', 'm3', 'm4', 'm5']);
  assert.ok(batches.slice(from).includes(3), "the folder list's second page and two folders' first pages went in one $batch");
  assert.ok(asked.filter(q => q.who === CAROL && q.url.includes('/mailFolders/')).every(q => q.prefer?.includes('outlook.body-content-type="text"')));
  assert.equal(c.meta.deltaLinks.length, 4);
  put('mail', { id: 'm1', '@removed': { reason: 'deleted' } }, 'fin');
  put('mail', { id: 'fsub', '@removed': { reason: 'deleted' } }, '');
  await due(CAROL, MAIL);
  assert.deepEqual(now(lines(feedOf(CAROL, MAIL))), ['farc', 'fin', 'm2', 'm3', 'm5']);
  assert.equal(cache(CAROL, MAIL).parts.fsub, undefined);
  // A folder its person can no longer read goes, with its messages.
  state.mail.set('farc', { ...state.mail.get('farc'), '@removed': { reason: 'deleted' } });
  await due(CAROL, MAIL);
  assert.equal(cache(CAROL, MAIL).parts.farc, undefined);
  assert.deepEqual(lines(feedOf(CAROL, MAIL)).map(l => l.id).sort(), ['fin', 'm2', 'm3'], 'tidied');
});

test("a site: every page of its libraries, each library's root delta, and a library closed to its person goes, with what is under it", async () => {
  const from = asked.length;
  offer(CAROL, [{ id: MAIL, name: `Mailbox ${BOX}` }, { id: SITE, name: 'Site Reports' }]);
  await work(settled(CAROL, SITE));
  assert.deepEqual(asked.slice(from).filter(q => q.who === CAROL && q.url.includes('/sites/')).map(q => q.url), ['/v1.0/sites/host,s1,w1/drives?$select=id', '/v1.0/sites/host,s1,w1/drives?$select=id&$skiptoken=libraries%2Bpage%2F2']);
  const big = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'bigroot', 'bigtop'];
  assert.deepEqual(now((await run(CAROL, [SITE]))('Site Reports').lines), [...big, 'droot', 'f1', 'f4', 'out', 'pub', 'top'].sort());
  assert.equal(cache(CAROL, SITE).parts['b!d'].link.split('?')[0], `${base}/v1.0/drives/b!d/root/delta`);
  closed.add(`${CAROL} b!big`);
  await due(CAROL, SITE);
  closed.delete(`${CAROL} b!big`);
  assert.equal(cache(CAROL, SITE).parts['b!big'], undefined);
  assert.ok(cache(CAROL, SITE).parts['b!d'].delta, 'the other library goes on');
  assert.deepEqual(lines(feedOf(CAROL, SITE)).map(l => l.id).sort(), ['droot', 'f1', 'f4', 'out', 'pub', 'top'], 'tidied');
});

test('a 410 in one site library starts every library again in the new feed', async () => {
  await work(() => !!cache(CAROL, SITE).parts['b!big']?.delta && settled(CAROL, SITE)());
  put('b!d', file('b!d', 'site-gap', 'no-longer-visible.xlsx', 'top'));
  await due(CAROL, SITE);
  state['b!d'].set('site-gap', { id: 'site-gap', deleted: {} });
  const c = cache(CAROL, SITE), old = feedOf(CAROL, SITE);
  c.parts['b!big'].link = `${base}/v1.0/drives/b!big/root/delta?token=gone`;
  writeFileSync(`${at(CAROL, SITE)}.json`, JSON.stringify(c));
  const from = asked.length;
  await due(CAROL, SITE);
  const current = now(lines(feedOf(CAROL, SITE))), oldExists = existsSync(old);
  put('b!d', { id: 'site-gap', deleted: {} });
  await due(CAROL, SITE);
  assert.ok(!current.includes('site-gap'));
  assert.ok(current.includes('f1') && current.includes('b1'), 'both libraries are in the new feed');
  assert.equal(oldExists, false);
  for (const drive of ['b!d', 'b!big']) assert.ok(asked.slice(from).some(q => q.who === CAROL && q.url === `/drives/${drive}/root/delta`), `${drive} crawled from the start`);
});

test("a whole OneDrive: its person's own drive's root delta", async () => {
  offer(DAN, [{ id: BIG, name: 'Big' }, { id: ONEDRIVE, name: 'OneDrive' }]);
  await work(settled(DAN, ONEDRIVE));
  assert.deepEqual(now((await run(DAN, [ONEDRIVE]))('OneDrive').lines), ['o1', 'oroot']);
  assert.deepEqual(asked.filter(q => q.who === DAN && q.url.startsWith('/me/')).map(q => [q.url, q.prefer]), [['/me/drive/root/delta', 'deltashowremovedasdeleted']]);
});

test('rf indexes: each cache, its lines and bytes, and how it goes', async () => {
  // Each start lists Carol's libraries again, and b!big, open again, crawls again.
  await work(settled(CAROL, SITE));
  const site = ix.indexes().find(x => x.source === SITE && x.people[0].who === CAROL)!;
  assert.equal(site.kind, 'site');
  assert.equal(site.items, cache(CAROL, SITE).lines);
  assert.equal(site.bytes, cache(CAROL, SITE).length);
  assert.deepEqual(site.people.map(p => [p.who, p.phase]), [[CAROL, 'follow']]);
  assert.equal(ix.indexes().find(x => x.source === FOLDER && x.people[0].who === BOB)!.people[0].phase, 'crawl');
  assert.equal(ix.indexes().find(x => x.source === ONEDRIVE)!.kind, 'OneDrive');
});

test('removing an offer deletes its cache', async () => {
  const f = feedOf(CAROL, SITE);
  ix.forget(CAROL, SITE);
  await until(() => !existsSync(`${at(CAROL, SITE)}.json`));
  assert.equal(existsSync(f), false);
  assert.ok(existsSync(`${at(CAROL, MAIL)}.json`));
});

test("a going run's copy of a source goes as soon as it's no longer lent: unticked, or its login signed out of", async () => {
  offer(ALICE, [{ id: FOLDER, name: 'Folder' }, { id: PUB, name: 'Shared' }]);
  await work(settled(ALICE, FOLDER, PUB));
  const inst = instance(ALICE, [FOLDER, PUB]);
  const to = join(tmp, '.rf', 'runs', 'going'), copies = () => readdirSync(to).sort();
  await ix.prepare(inst, to, 1);
  const before = copies();
  assert.ok(before.includes('Folder.json') && before.includes('Shared.ndjson.zst'));
  saveSeriesSettings(inst.series(), { ...seriesSettings(inst.series()), epoch: 2, consent: { by: ALICE, at: '', workspace: 'w', logins: [PUB], autonomous: false } });
  ix.prune(inst, 1, 'going');
  assert.deepEqual(copies(), ['README.md'], 'ceiling removal retires the entire old run authority');
  const next = instance(ALICE, [PUB]);
  await ix.prepare(next, to, 1);
  assert.deepEqual(copies(), before.filter(f => !f.startsWith('Folder.')));
  logins.signOut(ALICE, 'm365');
  ix.prune(next, 1, 'going');
  assert.deepEqual(copies(), ['README.md']);
});

test('wake copies reject legacy data and become invalid on a same-time M365 reconnect', async () => {
  const o = { id: MAIL, name: `Mailbox ${BOX}` }, login = logins.logins(CAROL).find(l => l.id === 'm365')!;
  const inst = instance(CAROL, [MAIL]), lease = logins.authority(inst), to = join(tmp, 'check-copy');
  const prepare = () => ix.prepare(inst, to, lease, new AbortController().signal);
  await assert.rejects(async () => prepare(), /indexes/);
  writeJson('capabilities.json', { 'wake-check': [CAROL] });
  const previous = cache(CAROL, MAIL).gen;
  await work(() => cache(CAROL, MAIL).gen > previous && !!cache(CAROL, MAIL).parts.fin?.delta && settled(CAROL, MAIL)());
  const snapshot = await prepare();
  assert.equal(snapshot?.valid(), true);
  assert.ok(lines(join(to, `${o.name}.ndjson.zst`)).some(e => e.id === 'm2'));
  logins.saveLogin(CAROL, { ...login, generation: 'a different login with the same timestamp' }, CAROL);
  assert.equal(snapshot?.valid(), false);
  await assert.rejects(async () => prepare(), /indexes/);
});

test('a denied library invalidates a wake snapshot before any recrawl and no old rows come back', async () => {
  const who = CAROL, name = 'Site Reports', source = SITE;
  const login = logins.logins(who).find(l => l.id === 'm365')!, grant = JSON.stringify([login.generation, null]);
  logins.saveLogin(who, { ...login, offers: [...login.offers.filter(o => o.id !== source), { id: source, name }] });
  await work(() => settled(who, source)() && cache(who, source).wakeGrant === grant && ['b!d', 'b!big'].every(p => cache(who, source).parts[p]?.delta));
  const inst = instance(who, [source]), lease = logins.authority(inst);
  const snapshot = async (dir: string) => ix.prepare(inst, join(tmp, dir), lease, new AbortController().signal);
  const old = await snapshot('before-denial'), before = cache(who, source).gen;
  assert.equal(old?.valid(), true);
  let cut = false;
  const denied = `${who} b!big`;
  const remove = (person: string, offer: string) => {
    if (person !== who || offer !== source || cut) return;
    assert.equal(old?.valid(), false);
    const reset = cache(who, source);
    assert.ok(reset.gen > before);
    assert.equal(reset.length, 0);
    assert.equal(reset.parts['b!big'], undefined);
    cut = true;
  };
  changes.on('index-removed', remove);
  closed.add(denied);
  try {
    await due(who, source);
    assert.ok(cut, 'state is invalidated synchronously, before a new page can be published');
    assert.equal((await snapshot('after-denial'))?.valid(), true);
    assert.ok(lines(join(tmp, 'after-denial', `${name}.ndjson.zst`)).every(l => l.parentReference?.driveId !== 'b!big'));
  } finally {
    closed.delete(denied);
    changes.off('index-removed', remove);
  }
});

test('a delta deletion invalidates a wake snapshot even when the part is still offered', async () => {
  const who = CAROL, source = MAIL, login = logins.logins(who).find(l => l.id === 'm365')!;
  const grant = JSON.stringify([login.generation, null]);
  await work(() => cache(who, source).wakeGrant === grant && ['', 'fin'].every(p => cache(who, source).parts[p]?.delta) && settled(who, source)());
  const inst = instance(who, [source]), lease = logins.authority(inst);
  const snapshot = await ix.prepare(inst, join(tmp, 'before-mail-removal'), lease, new AbortController().signal);
  assert.equal(snapshot?.valid(), true);
  put('mail', { id: 'm2', '@removed': { reason: 'deleted' } }, 'fin');
  await due(who, source);
  assert.equal(snapshot?.valid(), false);
  assert.ok(!lines(feedOf(who, source)).some(l => l.id === 'm2'), 'the rebuilt raw feed does not carry the removed row');
});

test('wake copies reject a cache when any part is stopped even if it still has a deltaLink', async () => {
  const who = CAROL, source = MAIL, login = logins.logins(who).find(l => l.id === 'm365')!;
  const grant = JSON.stringify([login.generation, null]);
  await work(() => cache(who, source).wakeGrant === grant && ['', 'fin'].every(p => cache(who, source).parts[p]?.delta) && settled(who, source)());
  const c = cache(who, source), saved = c.parts.fin.due;
  c.parts.fin.due = null;
  c.parts.fin.error = 'Microsoft Graph answered 400: bad';
  writeFileSync(`${at(who, source)}.json`, JSON.stringify(c));
  try {
    const inst = instance(who, [source]), lease = logins.authority(inst);
    await assert.rejects(async () => ix.prepare(inst, join(tmp, 'stopped-wake'), lease, new AbortController().signal), /indexes/);
  } finally {
    c.parts.fin.due = saved;
    c.parts.fin.error = null;
    writeFileSync(`${at(who, source)}.json`, JSON.stringify(c));
  }
});

test('prepare shortens long offer names so index copies fit within 255-byte filenames, including duplicates', async () => {
  const long = `Folder ${'二零二六年度华南区供应商对账单核对归档'.repeat(3)}, ${'集团财务共享服务中心文档库'.repeat(3)}`;
  offer(DAN, [{ id: BIG, name: `${long} A` }, { id: ONEDRIVE, name: `${long} B` }]);
  await work(settled(DAN, BIG, ONEDRIVE));
  const inst = instance(DAN, [BIG, ONEDRIVE]);
  const to = join(tmp, '.rf', 'runs', 'long');
  assert.equal(await ix.prepare(inst, to, 1), true);
  const files = readdirSync(to).filter(f => f !== 'README.md');
  assert.equal(files.length, 4);
  assert.ok(files.every(f => Buffer.byteLength(f) <= 255));
  const readme = readFileSync(join(to, 'README.md'), 'utf8');
  assert.match(readme, /about hourly/);
  assert.match(readme, /Stream it line by line/);
  assert.match(readme, /wake check.*no network/i);
});

test('startIndexing removes persisted caches for unoffered or signed-out sources while preserving expired-login caches', async () => {
  const aliceOffer = { id: FOLDER, name: 'Folder LFM, Reports' };
  offer(ALICE, [aliceOffer]);
  await work(() => existsSync(`${at(ALICE, FOLDER)}.json`) && settled(ALICE, FOLDER)());
  const aliceBefore = cache(ALICE, FOLDER), aliceFeed = feedOf(ALICE, FOLDER);
  const aliceStaleGen = `${at(ALICE, FOLDER)}.${aliceBefore.gen + 3}.ndjson.zst`;
  writeFileSync(aliceStaleGen, 'stale');
  // Plant a sentinel row in ALICE's feed to verify re-offering never reuses pre-withdrawal cache bytes.
  appendFileSync(aliceFeed, zstdCompressSync(`${JSON.stringify({ id: 'withdrawn-sentinel', name: 'old.xlsx', file: {} })}\n`));
  writeFileSync(`${at(ALICE, FOLDER)}.json`, JSON.stringify({ ...aliceBefore, length: statSync(aliceFeed).size, lines: aliceBefore.lines + 1 }));

  // Ensure DAN has BIG cached and mark DAN's m365 login expired while keeping the offer.
  const danBefore = cache(DAN, BIG), danFeed = feedOf(DAN, BIG), danLogin = logins.logins(DAN).find(l => l.id === 'm365')!;
  assert.equal(existsSync(danFeed), true);

  // Remove ALICE's offer directly (simulating restart after unoffer persisted before queued forget() ran).
  logins.unoffer(ALICE, 'm365', FOLDER);
  logins.saveLogin(DAN, { ...danLogin, expired: true }, DAN);
  try {
    await work(() => true);
    assert.equal(existsSync(`${at(ALICE, FOLDER)}.json`), false, 'unoffered cache metadata removed on startup');
    assert.equal(existsSync(aliceFeed), false, 'unoffered cache feed removed on startup');
    assert.equal(existsSync(aliceStaleGen), false, 'unoffered cache extra generation removed on startup');
    assert.equal(existsSync(`${at(DAN, BIG)}.json`), true, 'expired-login cache metadata preserved on startup');
    assert.equal(existsSync(danFeed), true, 'expired-login cache feed preserved on startup');
    assert.equal(cache(DAN, BIG).gen, danBefore.gen);

    // Re-offering ALICE's source starts a fresh cache instead of reusing deleted state.
    offer(ALICE, [aliceOffer]);
    await work(() => existsSync(`${at(ALICE, FOLDER)}.json`) && settled(ALICE, FOLDER)());
    const aliceFeed2 = feedOf(ALICE, FOLDER);
    assert.ok(!lines(aliceFeed2).some(l => l.id === 'withdrawn-sentinel'), 'reoffered source never reuses withdrawn cache');

    // Signing out completely (without forget()) also clears persisted cache on startup.
    logins.signOut(ALICE, 'm365');
    await work(() => true);
    assert.equal(existsSync(`${at(ALICE, FOLDER)}.json`), false, 'signed-out cache metadata removed on startup');
    assert.equal(existsSync(aliceFeed2), false, 'signed-out cache feed removed on startup');
  } finally {
    logins.saveLogin(DAN, { ...danLogin, expired: undefined }, DAN);
    offer(ALICE, [aliceOffer]);
  }
});

test("a cache's .json a disk left torn is skipped by rf indexes and reset as the worker starts, never crashing the server", async () => {
  await work(() => existsSync(`${at(ALICE, FOLDER)}.json`) && settled(ALICE, FOLDER)());
  const json = `${at(ALICE, FOLDER)}.json`, torn = readFileSync(json, 'utf8').slice(0, 20);
  writeFileSync(json, torn);
  assert.ok(!ix.indexes().some(i => i.source === FOLDER && i.people[0].who === ALICE));
  await work(() => existsSync(json) && readFileSync(json, 'utf8') !== torn && settled(ALICE, FOLDER)());
  assert.equal(cache(ALICE, FOLDER).source, FOLDER, 'the cache starts again');
});

test('revoking an offer while prepare() is in flight does not leave the revoked copy or .json behind', () => {
  const raceRoot = mkdtempSync(join(tmpdir(), 'rf-prepare-race-'));
  try {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
      import * as fsp from 'node:fs/promises';
      import { join } from 'node:path';
      import { zstdCompressSync } from 'node:zlib';
      import { createHash } from 'node:crypto';
      let onCopy = () => {};
      mock.module('node:fs/promises', {
        namedExports: {
          ...fsp,
          copyFile: async (...args) => { await onCopy(args); return fsp.copyFile(...args); },
        },
      });
      const { initSystem, saveTree, writeJson } = await import('./src/system.ts');
      const { openStore } = await import('./src/store.ts');
      const logins = await import('./src/logins.ts');
      const { saveSeriesSettings } = await import('./src/series.ts');
      const ix = await import('./src/indexes.ts');

      const root = ${JSON.stringify(raceRoot)}, alice = 'alice@demo.test';
      const offerA = 'm365:item:d1/a', offerB = 'm365:item:d1/b';
      initSystem(root);
      openStore(root);
      saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: { s1: { name: 'S1', workspace: 'w' }, s2: { name: 'S2', workspace: 'w' } } });
      writeJson('users.json', { [alice]: { role: 'user' } });
      logins.saveLogin(alice, { id: 'm365', kind: 'm365', name: 'M365', since: '', offers: [{ id: offerA, name: 'Folder A' }, { id: offerB, name: 'Folder B' }] }, 'r');
      const idxDir = join(logins.personDir(alice), 'index');
      mkdirSync(idxDir, { recursive: true });
      for (const [offer, name] of [[offerA, 'Folder A'], [offerB, 'Folder B']]) {
        const stem = createHash('sha256').update(offer).digest('hex').slice(0, 16);
        const compressed = zstdCompressSync(JSON.stringify({ id: 'x', name }) + '\\n');
        writeFileSync(join(idxDir, stem + '.0.ndjson.zst'), compressed);
        writeFileSync(join(idxDir, stem + '.json'), JSON.stringify({
          person: alice, source: offer, name, gen: 0, length: compressed.length, lines: 1, base: 0,
          parts: { '': { link: 'x', delta: 'd', as_of: '2026-12-01T00:00:00Z', pages: 1, due: Date.now() + 3600e3, error: null, tries: 0 } },
        }));
      }

      // Case 1: unoffer single source while prepare() copy is in flight.
      const s1Dir = join(root, 'series', 's1');
      mkdirSync(s1Dir, { recursive: true });
      saveSeriesSettings(s1Dir, { version: 1, owner: alice, epoch: 1, since: '', consent: { by: alice, at: '', workspace: 'w', logins: [offerA], autonomous: false } });
      const inst1 = { seriesId: 's1', series: () => s1Dir, log: [{ seq: 1, at: '', by: alice, op: 'create' }, { seq: 2, at: '', by: 'server', op: 'run', run: 1, runner: alice, initiator: alice, authority: { version: 1, owner: alice, epoch: 1, workspace: 'w', logins: [offerA] } }] };
      const to1 = join(root, '.rf', 'runs', 'tok-1');
      onCopy = async () => { logins.unoffer(alice, 'm365', offerA); };
      assert.equal(await ix.prepare(inst1, to1, 1), false);
      assert.deepEqual(readdirSync(to1), []);

      // Case 2: two sources, first copied and written while valid, then first unoffered while second is copying
      // (which retires the run's authority epoch, so both the already-written first copy and second copy must be cleaned up).
      logins.saveLogin(alice, { id: 'm365', kind: 'm365', name: 'M365', since: '', offers: [{ id: offerA, name: 'Folder A' }, { id: offerB, name: 'Folder B' }] }, 'r');
      const s2Dir = join(root, 'series', 's2');
      mkdirSync(s2Dir, { recursive: true });
      saveSeriesSettings(s2Dir, { version: 1, owner: alice, epoch: 1, since: '', consent: { by: alice, at: '', workspace: 'w', logins: [offerA, offerB], autonomous: false } });
      const inst2 = { seriesId: 's2', series: () => s2Dir, log: [{ seq: 1, at: '', by: alice, op: 'create' }, { seq: 2, at: '', by: 'server', op: 'run', run: 1, runner: alice, initiator: alice, authority: { version: 1, owner: alice, epoch: 1, workspace: 'w', logins: [offerA, offerB] } }] };
      const to2 = join(root, '.rf', 'runs', 'tok-2');
      let calls = 0, firstAlreadyWritten = false;
      onCopy = async () => {
        if (++calls === 2) {
          firstAlreadyWritten = existsSync(join(to2, 'Folder A.json')) && existsSync(join(to2, 'Folder A.ndjson.zst'));
          logins.unoffer(alice, 'm365', offerA);
        }
      };
      assert.equal(await ix.prepare(inst2, to2, 1), false);
      assert.equal(firstAlreadyWritten, true);
      assert.deepEqual(readdirSync(to2), []);
    `], { cwd: join(import.meta.dirname, '..'), timeout: 10_000, stdio: 'pipe' });
  } catch (e) {
    assert.fail((e as { stderr: Buffer }).stderr.toString());
  } finally {
    rmSync(raceRoot, { recursive: true, force: true });
  }
});
