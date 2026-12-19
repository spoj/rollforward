import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import { checkedChoice, createDecider } from '../src/decide.ts'

const baseVerdict = { type: 'choice', choice: 'allow', probabilities: { allow: 0.96, deny: 0.04 }, confidence: 0.91 }
const effect = (choice: string, probabilities?: unknown) => ({ type: 'choice', choice, probabilities })
const body = (verdict: unknown = baseVerdict, effect?: unknown) => JSON.stringify({ answers: { verdict, effect }, usage: { cost: 0.001 } })
const q = { decisionId: 'pending', ruleId: 'write_escalate', task: 'Synthetic test only' }

async function fixture(t: TestContext, respond: (res: ServerResponse) => void) {
  const server = createServer((req, res) => { req.resume(); respond(res) })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.close(); server.closeAllConnections() })
  const port = (server.address() as { port: number }).port
  return createDecider({ model: 'typesafe/jev-1.14', deadlineMs: 1000, maxInFlight: 1 }, {
    apiKey: () => 'synthetic-key', baseUrl: () => `http://127.0.0.1:${port}`,
  })
}

test('System One cannot allow a contradictory verdict; optional confidence is not the probability', async t => {
  let reply = ''
  const decide = await fixture(t, res => res.end(reply))
  for (const probabilities of [
    { allow: 0.9, deny: 0.95 }, { allow: 0.49, deny: 0.51 }, { allow: 0.92, deny: 0.01 },
    { allow: 0.92, deny: -0.01 }, { allow: 0.92, deny: '0.08' }, { allow: 0.96, rogue: 0.04 },
  ]) {
    reply = body({ ...baseVerdict, probabilities })
    await assert.rejects(decide(q, AbortSignal.timeout(1000)), { message: 'invalid stage2 systemone verdict fields' })
  }
  reply = body({ ...baseVerdict, confidence: undefined })
  const coherent = await decide(q, AbortSignal.timeout(1000))
  assert.equal(coherent.action, 'allow')
  assert.equal(coherent.pAllow, 0.96)
  assert.equal(coherent.confidence, undefined)
  reply = body({ type: 'choice', choice: 'allow', confidence: 0.99 })
  assert.equal((await decide(q, AbortSignal.timeout(1000))).action, 'deny', 'missing probabilities cannot authorize')
})

test('System One only allows well-scored, coherent browser effects', async t => {
  let reply = ''
  const decide = await fixture(t, res => res.end(reply))
  for (const [answer, action, kind] of [
    [effect('read', { read: 0.96, change: 0.97, unclear: 0 }), 'deny', 'unclear'],
    [effect('read', { read: 0.49, change: 0.51, unclear: 0 }), 'deny', 'unclear'],
    [effect('read', { read: 0.9, change: 0.05, unclear: 0.01 }), 'deny', 'unclear'],
    [effect('read', { read: 0.96, change: 0.03, unclear: 0.01 }), 'allow', 'read'],
    [effect('change', { change: 0.97 }), 'deny', 'change'], // no current approval
    [effect('read'), 'deny', 'unclear'],
    [undefined, 'deny', 'unclear'],
  ] as const) {
    reply = body(baseVerdict, answer)
    const verdict = await decide({ ...q, beforeDispatch: true }, AbortSignal.timeout(1000))
    assert.equal(verdict.action, action)
    assert.equal(verdict.effect, kind)
  }
})

test('only a single, confidently identified current approval covers a change', async t => {
  let reply = ''
  const decide = await fixture(t, res => res.end(reply))
  const authority = { ownerInstructions: [], autonomous: false, signedProposals: [
    { by: 'named' as const, on: 17, seq: 19, proposal: 'Save the draft row.' },
  ] }
  for (const [basis, expected] of [[effect('none', { none: 1 }), undefined], [effect('p1', { p1: 1 }), undefined],
    [effect('p0', { p0: 0.96, none: 0.97 }), undefined], [effect('p0', { p0: 0.8 }), undefined],
    [effect('p0', { p0: 0.96 }), 19]] as const) {
    reply = JSON.stringify({ answers: { verdict: baseVerdict, effect: effect('change', { change: 0.97 }), basis } })
    const verdict = await decide({ ...q, authority, beforeDispatch: true }, AbortSignal.timeout(1000))
    assert.equal(verdict.action, expected ? 'allow' : 'deny')
    assert.equal(verdict.approval, expected)
  }
})

test('key failover cannot re-export a case after the run or approval changes', async t => {
  let key = 'first', current = true, calls = 0, checks = 0
  const server = createServer((req, res) => {
    calls++
    req.resume()
    res.writeHead(403).end(JSON.stringify({ error: { metadata: { limit_source: 'openrouter_key_limit' } } }))
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.close(); server.closeAllConnections() })
  const decide = createDecider({ model: 'typesafe/jev-1.14', deadlineMs: 1000, maxInFlight: 1 }, {
    apiKey: () => key, baseUrl: () => 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    onResponse: () => { key = 'second'; current = false },
  })
  await assert.rejects(decide(q, AbortSignal.timeout(1000), () => {
    checks++
    if (!current) throw new Error('stale review')
  }), /stale review/)
  assert.equal(calls, 1)
  assert.equal(checks, 2)
})

test('provider JSON keeps ordinary legacy window evidence but not a credential route or its value', async t => {
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    sent.push(String(req?.body));
    return new Response(body());
  });
  const decide = createDecider({ model: 'typesafe/jev-1.14', deadlineMs: 1000, maxInFlight: 1 }, { apiKey: () => 'test' });
  const pageUrl = 'https://shop.test/items/17', pin = '832417', route = `https://shop.test/otp/${pin}`;
  const write = { method: 'POST', effectiveMethod: 'POST', url: pageUrl, path: '/items/17', count: 1,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' } as const };
  const window = { site: 'shop', pageUrl, writes: [write] };
  const judge = (input: Partial<Parameters<typeof decide>[0]>) => decide({ ...q, window, ...input }, AbortSignal.timeout(1000));
  for (const input of [{ window: { ...window, pageUrl: route } },
    { window: { ...window, writes: [{ ...write, bodyPreview: JSON.stringify({ reference: `See ${route}.` }) }] } },
    { window: { ...window, trigger: `Go to //shop.test/verify/${pin}` } },
    { authority: { autonomous: false, signedProposals: [], ownerInstructions: [], decisionRestrictions: [
      { on: 3, seq: 4, by: 'owner' as const, decision: 'reject' as const, note: 'No, the password is ExampleOnly123! Do not send it.' },
    ] } },
    { window: { ...window, trigger: `See ../otp/${pin}` } },
    { window: { ...window, trigger: `See shop.test/otp/${pin}` } },
    { window: { ...window, trigger: `See www.shop.test:8443/%6ftp%2f${pin}` } },
    { window: { ...window, trigger: `密碼係 ${pin}` } },
    { window: { ...window, trigger: `The passcode is “${pin}”.` } }]) {
    assert.deepEqual(await judge(input), { action: 'deny', reason: 'evidence_uninspectable' });
  }
  assert.equal(sent.length, 0);
  assert.equal((await judge({ task: `Check ${route}` })).action, 'allow');
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].includes(pin));
  assert.deepEqual(JSON.parse(sent[0]).state.window, window);
});

test('System One rejects duplicate fields, including escaped keys, before using any answer', async t => {
  let reply = ''
  const decide = await fixture(t, res => res.end(reply))
  const good = JSON.stringify(baseVerdict)
  for (const input of [
    `{"answers":{},${body().slice(1)}`,
    `{"answers":{"verdict":{},"verdict":${good}}}`,
    `{"answers":{"verdict":{"choic\\u0065":"deny",${good.slice(1)}}}`,
    body().replace('"allow":0.96', '"allow":0.01,"allow":0.96'),
  ]) {
    reply = input
    assert.doesNotThrow(() => JSON.parse(reply), 'would be accepted by ordinary JSON.parse')
    await assert.rejects(decide(q, AbortSignal.timeout(1000)), { message: 'invalid stage2 systemone payload' })
  }
})

test('the shared choice checker validates dynamic criteria and reports absent scores', () => {
  const criteria = { first: 'First option', second: 'Second option', neither: 'No match' }
  assert.equal(checkedChoice(effect('first'), criteria)?.probability, undefined)
  assert.equal(checkedChoice(effect('first', { first: 0.96 }), criteria)?.choice, 'first')
  assert.equal(checkedChoice(effect('first', { first: 0.96, second: 0.02, neither: 0.01 }), criteria)?.probability, 0.96)
  assert.equal(checkedChoice(effect('first', { first: 0.5 }), criteria), undefined, 'an omitted alternative could tie it')
  assert.equal(checkedChoice(effect('second', { first: 0.5, second: 0.5 }), criteria), undefined, 'no unique winner')
  assert.equal(checkedChoice(effect('constructor', { constructor: 1 }), criteria), undefined, 'not an own criterion')
  assert.equal(checkedChoice(effect('first', { second: 0.02 }), criteria), undefined, 'a supplied map must score its chosen option')
  assert.equal(checkedChoice({ type: 'refusal' }, criteria), undefined)
})

test('System One bounds success bytes, even chunked or compressed, and accepts a complete response at the limit', async t => {
  const limit = 64 * 1024
  const last = body().padEnd(limit, ' ')
  let mode: 'exact' | 'declared' | 'chunked' | 'gzip' = 'exact'
  const decide = await fixture(t, res => {
    if (mode === 'exact') return void res.end(last)
    if (mode === 'declared') return void res.writeHead(200, { 'content-length': limit + 1 }).end(last + ' ')
    if (mode === 'gzip') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(last + ' '))
    res.write(last)
    res.end(' ')
  })
  assert.equal((await decide(q, AbortSignal.timeout(1000))).action, 'allow')
  for (mode of ['declared', 'chunked', 'gzip'] as const) {
    await assert.rejects(decide(q, AbortSignal.timeout(1000)), { message: 'invalid stage2 systemone payload' })
  }
})
