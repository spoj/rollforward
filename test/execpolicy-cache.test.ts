import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FAST_PATH_HALF_LIFE_MS,
  FAST_PATH_MAX_ENTRIES,
  buildFastPathKey,
  evictSeriesExecPolicyCache,
  execPolicyCacheSize,
  flushExecPolicyCacheSync,
  loadExecPolicyCache,
  lookupFastPath,
  recordFastPathVerdict,
  resetExecPolicyCacheForTests,
} from '../src/execpolicy-cache.ts'
import type { SafeRequestProjection } from '../src/extract.ts'
import { changes, initSystem } from '../src/system.ts'
import { migrateFixtureMessages, writeLegacyFixtureTree } from './owner-fixture.ts'

const temps: string[] = []
function makeTmp(prefix = 'rf-ep-cache-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function makeSafe(overrides: Partial<SafeRequestProjection> = {}): SafeRequestProjection {
  return {
    descV: 1,
    redactV: 1,
    extractorV: 1,
    surface: 'api',
    target: { connection: 'erp' },
    seq: 1,
    t: '2026-12-04T00:00:00.000Z',
    kind: 'http',
    scheme: 'https',
    authority: 'ERP.Example.COM',
    path: '/AP/items',
    url: 'https://ERP.Example.COM/AP/items?page=1',
    method: 'POST',
    effectiveMethod: 'POST',
    methodSource: 'wire',
    isWrite: true,
    prefixBytes: 20,
    bodyComplete: true,
    decodeComplete: true,
    completeness: { transport: 'complete', decode: 'complete', extract: 'complete' },
    actions: [{ family: 'rest', op: 'POST', resource: '/AP/items', coverage: 'complete' }],
    ...overrides,
  }
}

afterEach(() => {
  resetExecPolicyCacheForTests()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

test('buildFastPathKey normalizes authority and fails closed on missing series/epoch or redacted query params', () => {
  const safe = makeSafe()
  const key = buildFastPathKey({ seriesId: 's1', authorityEpoch: 3, safe, projHash: '0123456789abcdef' })
  assert.equal(key, 's1\x003\x00api\x00erp\x00erp.example.com\x00POST\x000123456789abcdef')

  const browserKey = buildFastPathKey({
    seriesId: 's1',
    authorityEpoch: 3,
    surface: 'browser',
    target: 'portal',
    safe: makeSafe({ surface: 'browser', target: { site: 'portal' }, authority: 'App.Portal.COM' }),
    projHash: 'fedcba9876543210',
  })
  assert.equal(browserKey, 's1\x003\x00browser\x00portal\x00app.portal.com\x00POST\x00fedcba9876543210')

  assert.equal(buildFastPathKey({ seriesId: '', authorityEpoch: 1, safe, projHash: 'abc' }), undefined)
  assert.equal(buildFastPathKey({ seriesId: undefined, authorityEpoch: 1, safe, projHash: 'abc' }), undefined)
  assert.equal(buildFastPathKey({ seriesId: 's1', authorityEpoch: undefined, safe, projHash: 'abc' }), undefined)
  assert.equal(buildFastPathKey({ seriesId: 's1', authorityEpoch: Number.NaN, safe, projHash: 'abc' }), undefined)

  for (const url of [
    'https://erp.example.com/AP/items?op=<str>',
    'https://erp.example.com/AP/items?token=<key>',
    'https://erp.example.com/AP/items?sig=[REDACTED]',
  ]) {
    assert.equal(buildFastPathKey({ seriesId: 's1', authorityEpoch: 1, safe: makeSafe({ url }), projHash: 'abc' }), undefined)
  }
})

test('lookupFastPath requires effAllow >= 5, effDeny < 0.01, matching model, and applies 7-day decay + 5% audit', () => {
  const key = buildFastPathKey({ seriesId: 's1', authorityEpoch: 1, safe: makeSafe(), projHash: '0123456789abcdef' })!
  const model = 'typesafe/jev-1.14'
  const t0 = 1_700_000_000_000

  for (let i = 1; i <= 4; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'systemone:allow', model, payloadSensitive: 0.1 }, `00000001-d${i}`, t0)
    assert.equal(lookupFastPath(key, model, '00000001-check', t0), undefined)
  }

  recordFastPathVerdict(key, { action: 'allow', reason: 'systemone:allow', model, payloadSensitive: 0.1 }, '00000001-d5', t0)

  // Wrong model misses even when eligible
  assert.equal(lookupFastPath(key, 'microsoft/microsoft-decision-1.1', '00000001-check', t0), undefined)

  // Eligible non-audit hit (1 % 20 !== 0)
  const hit1 = lookupFastPath(key, model, '00000001-check', t0)
  assert.deepEqual(hit1, {
    verdict: {
      action: 'allow',
      reason: 'fastpath:allow eff=5.0',
      model,
      cached: true,
      dedupOf: '00000001-d5',
    },
    audit: false,
  })

  // Deterministic 5% audit hits (0x00000000 % 20 === 0, 0x00000014 % 20 === 0) and NaN fallback stays false
  assert.equal(lookupFastPath(key, model, '00000000-audit', t0)?.audit, true)
  assert.equal(lookupFastPath(key, model, '00000014-audit', t0)?.audit, true)
  assert.equal(lookupFastPath(key, model, 'not-hex-id', t0)?.audit, false)
  assert.equal(lookupFastPath(key, model, '', t0)?.audit, false)

  // 7-day half-life decay drops effAllow from 5.0 -> 2.5 (miss), then 3 more allows bring it to 5.5 (hit)
  const t7d = t0 + FAST_PATH_HALF_LIFE_MS
  assert.equal(lookupFastPath(key, model, '00000001-check', t7d), undefined)
  for (let i = 6; i <= 8; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'systemone:allow', model, payloadSensitive: 0.2 }, `00000001-d${i}`, t7d)
  }
  const hitAfterDecay = lookupFastPath(key, model, '00000001-check', t7d)
  assert.equal(hitAfterDecay?.verdict.reason, 'fastpath:allow eff=5.5')
})

test('poisoning, chat-model exclusion, model reset, and error/cached non-mutation invariants', () => {
  const key = buildFastPathKey({ seriesId: 's1', authorityEpoch: 1, safe: makeSafe(), projHash: 'aaaaaaaaaaaaaaaa' })!
  const model = 'typesafe/jev-1.14'
  const t0 = 1_700_000_000_000

  // Chat model (missing payloadSensitive) or missing model never populates fast-allow
  for (let i = 0; i < 6; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'chat allow', model: 'google/gemini-2.5-flash' }, `c${i}`, t0)
    recordFastPathVerdict(key, { action: 'allow', reason: 'no model', payloadSensitive: 0.05 }, `nm${i}`, t0)
    recordFastPathVerdict(key, { action: 'allow', reason: 'nan sens', model, payloadSensitive: Number.NaN }, `ns${i}`, t0)
  }
  assert.equal(execPolicyCacheSize(), 0)

  // Warm key to effAllow = 5
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, `w${i}`, t0)
  }
  assert.ok(lookupFastPath(key, model, '00000001-x', t0))

  // Transport errors and cached verdicts do NOT mutate stats or poison
  recordFastPathVerdict(key, { action: 'deny', reason: 'stage2_error', model }, 'e1', t0)
  recordFastPathVerdict(key, { action: 'deny', reason: 'no_decider' }, 'e2', t0)
  recordFastPathVerdict(key, { action: 'allow', reason: 'fastpath:allow eff=5.0', model, cached: true, dedupOf: 'w4' }, 'c-hit', t0)
  assert.equal(lookupFastPath(key, model, '00000001-x', t0)?.verdict.reason, 'fastpath:allow eff=5.0')

  // Immediate poison on payloadSensitive >= 0.5
  recordFastPathVerdict(key, { action: 'allow', reason: 'sensitive', model, payloadSensitive: 0.5 }, 'p1', t0)
  assert.equal(lookupFastPath(key, model, '00000001-x', t0), undefined)

  // Even 5 subsequent allows at t0+1d keep fast-path suppressed because effDeny ~ 0.905 >= 0.01
  const t1d = t0 + 86_400_000
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, `r${i}`, t1d)
  }
  assert.equal(lookupFastPath(key, model, '00000001-x', t1d), undefined)

  // After 50 days (>7 half-lives), effDeny decays < 0.01; 5 fresh allows re-enable fast-path
  const t50d = t0 + 50 * 86_400_000
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, `rec${i}`, t50d)
  }
  assert.ok(lookupFastPath(key, model, '00000001-x', t50d))

  // Immediate poison on deny (even without model field)
  recordFastPathVerdict(key, { action: 'deny', reason: 'model deny' }, 'd-now', t50d)
  assert.equal(lookupFastPath(key, model, '00000001-x', t50d), undefined)

  // Model change resets old model stats cleanly
  const otherModel = 'microsoft/microsoft-decision-1.1'
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model: otherModel, payloadSensitive: 0.05 }, `m${i}`, t50d)
  }
  assert.ok(lookupFastPath(key, otherModel, '00000001-x', t50d))
  assert.equal(lookupFastPath(key, model, '00000001-x', t50d), undefined)
})

test('LRU cap at 4096 entries, stale pruning, persistence, verifyOnly isolation, and series eviction', () => {
  const dir = makeTmp()
  initSystem(dir)
  let treeEvents = 0
  const onChange = (id: string) => { if (id === 'tree') treeEvents++ }
  changes.on('change', onChange)

  try {
    loadExecPolicyCache(dir)
    const model = 'typesafe/jev-1.14'
    const now = Date.now()
    const staleAt = now - 35 * 86_400_000 // effAllow=1 decays to 0.03125 (<0.1)

    // 1 stale entry + 4095 active entries = 4096
    const staleKey = buildFastPathKey({ seriesId: 's-stale', authorityEpoch: 1, safe: makeSafe(), projHash: '0000000000000000' })!
    recordFastPathVerdict(staleKey, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, 'stale', staleAt)

    const key0 = buildFastPathKey({ seriesId: 's0', authorityEpoch: 1, safe: makeSafe(), projHash: '0000000000000001' })!
    for (let j = 0; j < 5; j++) {
      recordFastPathVerdict(key0, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, `k0-${j}`, now)
    }

    for (let i = 2; i <= FAST_PATH_MAX_ENTRIES; i++) {
      const k = buildFastPathKey({ seriesId: 's-bulk', authorityEpoch: 1, safe: makeSafe(), projHash: i.toString(16).padStart(16, '0') })!
      recordFastPathVerdict(k, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, `b-${i}`, now)
    }
    assert.equal(execPolicyCacheSize(), FAST_PATH_MAX_ENTRIES)

    // Touch key0 to promote it in LRU, then insert key4097 -> stale entry pruned first so key0 & bulk stay!
    assert.ok(lookupFastPath(key0, model, '00000001-touch', now))
    const extra1 = buildFastPathKey({ seriesId: 's-extra', authorityEpoch: 1, safe: makeSafe(), projHash: 'ffffffffffffff01' })!
    recordFastPathVerdict(extra1, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, 'ex1', now)
    assert.equal(execPolicyCacheSize(), FAST_PATH_MAX_ENTRIES)
    assert.ok(lookupFastPath(key0, model, '00000001-kept', now))

    // Insert one more active entry -> capacity stays bounded at 4096 via LRU eviction of oldest
    const extra2 = buildFastPathKey({ seriesId: 's-extra', authorityEpoch: 1, safe: makeSafe(), projHash: 'ffffffffffffff02' })!
    recordFastPathVerdict(extra2, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, 'ex2', now)
    assert.equal(execPolicyCacheSize(), FAST_PATH_MAX_ENTRIES)
    assert.ok(lookupFastPath(key0, model, '00000001-still-kept', now))

    // Flush sync writes atomic JSON without ever emitting 'tree'
    flushExecPolicyCacheSync()
    assert.equal(treeEvents, 0, 'cache persistence must NEVER emit tree change events')
    const cacheFile = join(dir, '.rf', 'execpolicy-cache.json')
    assert.equal(existsSync(cacheFile), true)

    // Reload from disk restores warmed entry
    resetExecPolicyCacheForTests()
    loadExecPolicyCache(dir)
    assert.ok(lookupFastPath(key0, model, '00000001-reloaded', now))

    // Evict series s0 -> removes s0 while preserving s-bulk; flush persists updated file
    assert.equal(evictSeriesExecPolicyCache('s0'), 1)
    assert.equal(lookupFastPath(key0, model, '00000001-evicted', now), undefined)
    flushExecPolicyCacheSync()
    const rawAfter = readFileSync(cacheFile, 'utf8')
    assert.equal(rawAfter.includes('"s0\\u0000'), false)

    // verifyOnly mode reads cache but never mutates disk on flush
    loadExecPolicyCache(dir, { verifyOnly: true })
    const keyVo = buildFastPathKey({ seriesId: 's-vo', authorityEpoch: 1, safe: makeSafe(), projHash: '1111111111111111' })!
    recordFastPathVerdict(keyVo, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, 'vo', now)
    flushExecPolicyCacheSync()
    assert.equal(readFileSync(cacheFile, 'utf8'), rawAfter, 'verifyOnly must not write execpolicy-cache.json')

    // Missing or corrupt file starts empty without throwing
    writeFileSync(cacheFile, '{not-valid-json')
    loadExecPolicyCache(dir)
    assert.equal(execPolicyCacheSize(), 0)
    rmSync(cacheFile)
    loadExecPolicyCache(dir)
    assert.equal(execPolicyCacheSize(), 0)
  } finally {
    changes.off('change', onChange)
  }
})

test('server.ts loads cache, excludes it from .rf-backups, evicts on authority boundary, respects --verify-only, and flushes on SIGTERM', { timeout: 15000 }, async t => {
  const root = makeTmp('rf-srv-epc-')
  const alice = 'alice@example.test'
  const bob = 'bob@example.test'
  const token = 'rft_ep_cache_srv_test'
  const at = '2026-12-01T00:00:00.000Z'
  const consent = { by: alice, at, workspace: 'w', logins: [], autonomous: false }
  const model = 'typesafe/jev-1.14'

  for (const dir of [join(root, '.rf'), join(root, 'series', 's1'), join(root, 'series', 's2'), join(root, 'agents')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeLegacyFixtureTree(root, {
    workspaces: { w: { name: 'Work', owners: [alice], members: [bob] } },
    series: {
      s1: { name: 'Series One', workspace: 'w' },
      s2: { name: 'Series Two', workspace: 'w' },
    },
  })
  writeFileSync(join(root, 'series', 's1', 'series.json'), JSON.stringify({ version: 1, owner: alice, epoch: 1, since: at, consent }))
  writeFileSync(join(root, 'series', 's2', 'series.json'), JSON.stringify({ version: 1, owner: alice, epoch: 1, since: at, consent }))
  writeFileSync(join(root, '.rf', 'users.json'), JSON.stringify({
    [alice]: { role: 'admin', created: at, epoch: 1 },
    [bob]: { role: 'user', created: at, epoch: 1 },
  }))
  writeFileSync(join(root, '.rf', 'tokens.json'), JSON.stringify({
    [createHash('sha256').update(token).digest('hex')]: { id: 'epc', email: alice, name: 'test', created: at, expires: '2099-01-01T00:00:00Z', epoch: 1 },
  }))
  writeFileSync(join(root, '.rf', 'connections.json'), '{}')
  migrateFixtureMessages(root)

  const k1 = buildFastPathKey({ seriesId: 's1', authorityEpoch: 1, safe: makeSafe(), projHash: '1111111111111111' })!
  const k2 = buildFastPathKey({ seriesId: 's2', authorityEpoch: 1, safe: makeSafe(), projHash: '2222222222222222' })!
  const cachePath = join(root, '.rf', 'execpolicy-cache.json')
  const now = Date.now()
  writeFileSync(cachePath, JSON.stringify({
    version: 1,
    entries: [
      [k1, { effAllow: 6, effDeny: 0, updatedAt: now, model, lastDecisionId: 'd-s1' }],
      [k2, { effAllow: 6, effDeny: 0, updatedAt: now, model, lastDecisionId: 'd-s2' }],
    ],
  }))

  const probe = createServer()
  await new Promise<void>(ok => probe.listen(0, '127.0.0.1', ok))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>(ok => probe.close(() => ok()))

  const app = spawn(process.execPath, ['src/server.ts', root, String(port)], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOME: root,
      RF_SCRATCH: join(root, 'scratch'),
      RF_OIDC_ISSUER: 'http://127.0.0.1:1',
      RF_OIDC_CLIENT_ID: 'local',
      RF_PUBLIC_URL: 'http://127.0.0.1',
      RF_OIDC_REDIRECT_URI: 'http://127.0.0.1/auth/callback',
      RF_MIN_FREE_GB: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (app.exitCode === null) {
      app.kill('SIGTERM')
      await once(app, 'exit')
    }
  })

  let out = ''
  let err = ''
  app.stderr.on('data', b => { err += b })
  const base = await new Promise<string>((ok, fail) => {
    app.once('exit', n => fail(new Error(`server exited ${n}: ${err}`)))
    app.stdout.on('data', b => {
      out += b
      const m = /^rollforward on (http:\/\/127\.0\.0\.1:\d+)/m.exec(out)
      if (m) ok(m[1])
    })
  })

  // Startup .rf-backups excluded execpolicy-cache.json
  const snaps = readdirSync(join(root, '.rf-backups'))
  assert.ok(snaps.length >= 1)
  assert.equal(existsSync(join(root, '.rf-backups', snaps.at(-1)!, 'execpolicy-cache.json')), false)

  // Authority transition on s1 (transfer owner alice -> bob, bumping epoch 1 -> 2) triggers authorityBoundaries -> evictSeriesExecPolicyCache('s1')
  const transfer = await fetch(`${base}/api/series/s1/owner`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ owner: bob }),
  })
  assert.equal(transfer.status, 200, await transfer.text())

  // SIGTERM flushes execpolicy-cache.json synchronously after drains
  app.kill('SIGTERM')
  const [code] = await once(app, 'exit')
  assert.equal(code, 0)

  const persisted = JSON.parse(readFileSync(cachePath, 'utf8')) as { version: number; entries: Array<[string, unknown]> }
  assert.equal(persisted.version, 1)
  assert.deepEqual(persisted.entries.map(([k]) => k), [k2], 's1 evicted on authority boundary, s2 preserved on SIGTERM flush')
})
