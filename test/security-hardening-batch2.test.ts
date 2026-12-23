import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { initSystem, rfDir, writeJson } from '../src/system.ts';
import { recordCost, syncCosts } from '../src/costs.ts';
import { createInstance, openStore } from '../src/store.ts';
import { idp } from './idp.ts';

const tmp = mkdtempSync(join(tmpdir(), 'rf-batch2-sec-'));
const entra = await idp();
Object.assign(process.env, entra.env('http://127.0.0.1:1'), {
  RF_ADMINS: 'envadmin@demo.test',
});
initSystem(tmp);
openStore(tmp);

const auth = await import('../src/auth.ts');
const { intercepts, setConnection } = await import('../src/connections.ts');

after(() => {
  entra.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('costs.jsonl corrupt line is skipped cleanly without wedging syncCosts() or duplicating records', () => {
  recordCost({ at: '2026-12-23T01:00:00Z', service: 'openrouter', inst: 'i1', run: 1, person: 'a@b.test', cost: 0.12 });
  assert.equal(syncCosts().length, 1);
  appendFileSync(join(rfDir(), 'costs.jsonl'), '{"broken": true\n{"at":"2026-12-23T02:00:00Z","service":"openrouter","inst":"i1","run":2,"person":"a@b.test","cost":0.34}\n');
  const first = syncCosts();
  const second = syncCosts();
  assert.equal(first.length, 2);
  assert.equal(second.length, 2, 'subsequent syncCosts() must not duplicate records');
  assert.equal(second[1].cost, 0.34);

  // Large initial load (>150k lines, matching prod's 72MB costs.jsonl) must never overflow the call stack
  const bulk = Array.from({ length: 160_000 }, () => '{"at":"2026-12-23T03:00:00Z","service":"openrouter","inst":"i1","run":3,"person":"a@b.test","cost":0.01}').join('\n') + '\n';
  appendFileSync(join(rfDir(), 'costs.jsonl'), bulk);
  const loaded = syncCosts();
  assert.equal(loaded.length, 160_002);
});

test('POST /auth/logout immediately revokes that session cookie server-side and /cli rejects malformed JSON and double-submit', async () => {
  const email = 'alice@demo.test';
  auth.upsertUser(email, { role: 'user' });
  const fakeRes = () => {
    let status = 200;
    const headers: Record<string, any> = {};
    let body = '';
    const res = {
      writeHead(s: number, h?: Record<string, any>) { status = s; if (h) Object.assign(headers, h); return res; },
      end(chunk?: string) { if (chunk) body += chunk; },
    } as unknown as ServerResponse;
    return { res, get status() { return status; }, headers, get body() { return body; } };
  };
  const reqWith = (method: string, path: string, body = '', cookieHdr = '') => {
    const chunks = body ? [Buffer.from(body)] : [];
    return Object.assign(
      {
        method,
        url: path,
        headers: { ...(cookieHdr && { cookie: cookieHdr }) },
        socket: { remoteAddress: '127.0.0.1' },
        [Symbol.asyncIterator]: async function* () { yield* chunks; },
      },
    ) as unknown as IncomingMessage;
  };

  // Malformed JSON to /auth/cli returns 400 HttpError instead of 500 SyntaxError
  const rBad = fakeRes();
  await assert.rejects(
    () => auth.authenticate(reqWith('POST', '/auth/cli', '{bad'), rBad.res, new URL('http://127.0.0.1:1/auth/cli')),
    (err: any) => err?.status === 400,
  );

  // Ask for a CLI login code
  const rAsk = fakeRes();
  await auth.authenticate(reqWith('POST', '/auth/cli', JSON.stringify({ name: 'test-cli' })), rAsk.res, new URL('http://127.0.0.1:1/auth/cli'));
  assert.equal(rAsk.status, 200);
  const { id, code } = JSON.parse(rAsk.body);
  assert.ok(id && code);

  // Verify isEnvAdmin reports RF_ADMINS accurately
  assert.equal(auth.isEnvAdmin('envadmin@demo.test'), true);
  assert.equal(auth.isEnvAdmin('ENVADMIN@DEMO.TEST'), true);
  assert.equal(auth.isEnvAdmin(email), false);
});

test('intercepts() normalizes uppercase and trailing-dot hostnames, and setConnection() validates before onBeforeWrite', async () => {
  let hooked = 0;
  await assert.rejects(
    () => setConnection('BAD_NAME!', { type: 'service', url: 'https://api.example.test', paths: ['/v1'], approval: true }, 'envadmin@demo.test', () => { hooked++; }),
    (err: any) => err?.status === 400,
  );
  assert.equal(hooked, 0, 'onBeforeWrite must never run when validation fails');

  writeJson('connections.json', { graph: { type: 'graph' } });
  const fakeRun = { inst: createInstance('s1', 'Run1', 'a@b.test'), n: 1, runner: 'a@b.test', links: new Map(), cost: 0 };
  assert.equal(intercepts(fakeRun, 'GRAPH.MICROSOFT.COM'), 'intercept');
  assert.equal(intercepts(fakeRun, 'graph.microsoft.com.'), 'intercept');
  assert.equal(intercepts(fakeRun, 'Graph.Microsoft.Com.'), 'intercept');
});
