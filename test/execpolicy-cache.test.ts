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
  FAST_PATH_PERSIST_DEBOUNCE_MS,
  buildFastPathKey,
  evictSeriesExecPolicyCache,
  execPolicyCacheSize,
  flushExecPolicyCacheSync,
  loadExecPolicyCache,
  lookupFastPath,
  recordFastPathVerdict,
  resetExecPolicyCacheForTests,
  withCacheModel,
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
    'https://erp.example.com/AP/items?k=<key>&page=1',
    'https://erp.example.com/AP/items?sig=[REDACTED:seg]',
  ]) {
    const qSafe = makeSafe({ url })
    const qKey = buildFastPathKey({ seriesId: 's1', authorityEpoch: 1, safe: qSafe, projHash: '0123456789abcdef' })
    assert.equal(qKey, undefined)
    for (let i = 0; i < 6; i++) {
      recordFastPathVerdict(qKey, { action: 'allow', reason: 'ok', model: 'typesafe/jev-1.14', payloadSensitive: 0.05 }, `q-${i}`)
    }
    assert.equal(lookupFastPath(qKey, 'typesafe/jev-1.14', '00000001-q'), undefined)
  }
  assert.equal(execPolicyCacheSize(), 0, 'query-value bypass disables cache writes')
})

test('key isolation across seriesId, authorityEpoch, surface, target, authority, effectiveMethod, projHash, and model, plus query bypass on warmed hash', () => {
  const model = 'typesafe/jev-1.14'
  const t0 = 1_700_000_000_000
  const baseSafe = makeSafe()
  const baseArgs = { seriesId: 's1', authorityEpoch: 1, safe: baseSafe, projHash: '0123456789abcdef' }
  const baseKey = buildFastPathKey(baseArgs)!

  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(baseKey, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, `iso-${i}`, t0)
  }
  assert.equal(lookupFastPath(baseKey, model, '00000001-hit', t0)?.verdict.action, 'allow')

  // Case-insensitive authority maps to the exact same key and hits
  const upperAuthKey = buildFastPathKey({ ...baseArgs, safe: makeSafe({ authority: 'erp.example.com' }) })!
  assert.equal(upperAuthKey, baseKey)
  assert.equal(lookupFastPath(upperAuthKey, model, '00000001-case', t0)?.verdict.action, 'allow')

  // Differing along ANY single key dimension must miss
  const isolatedKeys: Array<[string, string | undefined]> = [
    ['seriesId', buildFastPathKey({ ...baseArgs, seriesId: 's2' })],
    ['authorityEpoch', buildFastPathKey({ ...baseArgs, authorityEpoch: 2 })],
    ['surface', buildFastPathKey({ ...baseArgs, surface: 'browser', target: 'erp' })],
    ['target', buildFastPathKey({ ...baseArgs, safe: makeSafe({ target: { connection: 'erp2' } }) })],
    ['authority', buildFastPathKey({ ...baseArgs, safe: makeSafe({ authority: 'other.example.com' }) })],
    ['effectiveMethod', buildFastPathKey({ ...baseArgs, safe: makeSafe({ effectiveMethod: 'PUT' }) })],
    ['projHash', buildFastPathKey({ ...baseArgs, projHash: '0123456789abcde0' })],
  ]
  for (const [dim, k] of isolatedKeys) {
    assert.ok(k && k !== baseKey, `${dim} must produce distinct key`)
    assert.equal(lookupFastPath(k, model, '00000001-miss', t0), undefined, `${dim} isolation must miss`)
  }
  assert.equal(lookupFastPath(baseKey, 'microsoft/microsoft-decision-1.1', '00000001-model', t0), undefined, 'model isolation must miss')

  // Query-value bypass fails closed for BOTH reads and writes even when sharing the same projHash
  for (const qUrl of [
    'https://erp.example.com/AP/items?op=<str>',
    'https://erp.example.com/AP/items?<key>=1',
    'https://erp.example.com/AP/items?sig=[REDACTED]',
  ]) {
    const bypassKey = buildFastPathKey({ ...baseArgs, safe: makeSafe({ url: qUrl }) })
    assert.equal(bypassKey, undefined)
    assert.equal(lookupFastPath(bypassKey, model, '00000001-bypass', t0), undefined)
    recordFastPathVerdict(bypassKey, { action: 'deny', reason: 'deny', model }, 'bypass-deny', t0)
  }
  // Baseline key remains unpoisoned
  assert.equal(lookupFastPath(baseKey, model, '00000001-still', t0)?.verdict.action, 'allow')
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

  // Deterministic 5% audit hits (0x00000000 % 20 === 0, 0x00000014 % 20 === 0) return fast-allow AND audit=true; NaN fallback stays false
  const auditHit1 = lookupFastPath(key, model, '00000000-audit', t0)
  assert.equal(auditHit1?.audit, true)
  assert.equal(auditHit1?.verdict.action, 'allow')
  assert.equal(auditHit1?.verdict.cached, true)
  assert.equal(lookupFastPath(key, model, '00000014-audit', t0)?.audit, true)
  assert.equal(lookupFastPath(key, model, 'not-hex-id', t0)?.audit, false)
  assert.equal(lookupFastPath(key, model, '', t0)?.audit, false)

  let auditCount = 0
  for (let i = 0; i < 200; i++) {
    const id = `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
    if (lookupFastPath(key, model, id, t0)?.audit) auditCount++
  }
  assert.equal(auditCount, 10, 'deterministic drift-audit sampling is exact 5% (10/200)')

  // Tiny decay just past t0 drops effAllow=5.0 -> <5 (miss); 1 more allow restores hit
  assert.equal(lookupFastPath(key, model, '00000001-check', t0 + 1000), undefined)

  // 7-day half-life decay drops effAllow from 5.0 -> 2.5 (miss), then 3 more allows bring it to 5.5 (hit)
  const t7d = t0 + FAST_PATH_HALF_LIFE_MS
  assert.equal(lookupFastPath(key, model, '00000001-check', t7d), undefined)
  for (let i = 6; i <= 8; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'systemone:allow', model, payloadSensitive: 0.2 }, `00000001-d${i}`, t7d)
  }
  const hitAfterDecay = lookupFastPath(key, model, '00000001-check', t7d)
  assert.equal(hitAfterDecay?.verdict.reason, 'fastpath:allow eff=5.5')

  // Feeding drifted async verdict after a 5% audit hit immediately poisons the entry
  const driftAudit = lookupFastPath(key, model, '00000000-drift', t7d)
  assert.equal(driftAudit?.audit, true)
  assert.equal(driftAudit?.verdict.action, 'allow')
  recordFastPathVerdict(key, { action: 'deny', reason: 'systemone:deny drift', model, payloadSensitive: 0.9 }, '00000000-drift', t7d)
  assert.equal(lookupFastPath(key, model, '00000001-post-drift', t7d), undefined)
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

  // Transport error on empty key must NOT insert an entry
  recordFastPathVerdict(key, { action: 'deny', reason: 'stage2_error', model }, 'e0', t0)
  assert.equal(execPolicyCacheSize(), 0)

  // Boundary: payloadSensitive = 0.49 (< 0.5) credits allow across 5 calls
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.49 }, `w${i}`, t0)
  }
  assert.ok(lookupFastPath(key, model, '00000001-x', t0))

  // Transport errors and cached verdicts do NOT mutate stats or poison
  recordFastPathVerdict(key, { action: 'deny', reason: 'stage2_error', model }, 'e1', t0)
  recordFastPathVerdict(key, { action: 'deny', reason: 'no_decider' }, 'e2', t0)
  recordFastPathVerdict(key, { action: 'allow', reason: 'fastpath:allow eff=5.0', model, cached: true, dedupOf: 'w4' }, 'c-hit', t0)
  const afterErr = lookupFastPath(key, model, '00000001-x', t0)
  assert.equal(afterErr?.verdict.reason, 'fastpath:allow eff=5.0')
  assert.equal(afterErr?.verdict.dedupOf, 'w4')

  // Immediate poison on payloadSensitive >= 0.5 (zeroes effAllow and sets effDeny = 1)
  recordFastPathVerdict(key, { action: 'allow', reason: 'sensitive', model, payloadSensitive: 0.5 }, 'p1', t0)
  assert.equal(lookupFastPath(key, model, '00000001-x', t0), undefined)

  // Even 5 subsequent allows at t0+1d keep fast-path suppressed because effDeny ~ 0.905 >= 0.01
  const t1d = t0 + 86_400_000
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, `r${i}`, t1d)
  }
  assert.equal(lookupFastPath(key, model, '00000001-x', t1d), undefined)

  // At 46 days after lastDenyAt (on a freshly poisoned key), effDeny = 2^(-46/7) ~ 0.0105 >= 0.01 -> still suppressed even with 6 allows!
  const tPoison = t0 + 2 * 86_400_000
  recordFastPathVerdict(key, { action: 'deny', reason: 'deny', model }, 'p2', tPoison)
  const t46d = tPoison + 46 * 86_400_000
  for (let i = 0; i < 6; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, `d46-${i}`, t46d)
  }
  assert.equal(lookupFastPath(key, model, '00000001-x', t46d), undefined, 'effDeny >= 0.01 blocks fast-allow')

  // After >47 days (>6.65 half-lives) from last poison, effDeny < 0.01; verify effAllow had been zeroed on poison (4 allows < 5, 5th hits at eff=5.0)
  const tFresh = tPoison + 100 * 86_400_000
  for (let i = 0; i < 4; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, `rec-${i}`, tFresh)
    assert.equal(lookupFastPath(key, model, '00000001-x', tFresh), undefined)
  }
  recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.05 }, 'rec-4', tFresh)
  assert.equal(lookupFastPath(key, model, '00000001-x', tFresh)?.verdict.reason, 'fastpath:allow eff=5.0')

  // withCacheModel normalizes dated System One models and attaches configured model on deny/sensitive
  assert.equal(withCacheModel({ action: 'allow', reason: 'ok', model: 'typesafe/jev-1.14-20261117', payloadSensitive: 0.1 }, model).model, model)
  assert.equal(withCacheModel({ action: 'deny', reason: 'no' }, model).model, model)
  assert.equal(withCacheModel({ action: 'allow', reason: 'ok', payloadSensitive: 0.1 }, model).model, undefined)
  assert.equal(withCacheModel({ action: 'allow', reason: 'ok', model: 'm1' }, undefined).model, 'm1')

  // Immediate poison on deny (even without model field)
  recordFastPathVerdict(key, { action: 'deny', reason: 'model deny' }, 'd-now', tFresh)
  assert.equal(lookupFastPath(key, model, '00000001-x', tFresh), undefined)

  // Model change resets old model stats cleanly
  const otherModel = 'microsoft/microsoft-decision-1.1'
  for (let i = 0; i < 5; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model: otherModel, payloadSensitive: 0.05 }, `m${i}`, tFresh)
  }
  assert.ok(lookupFastPath(key, otherModel, '00000001-x', tFresh))
  assert.equal(lookupFastPath(key, model, '00000001-x', tFresh), undefined)
})

test('debounced async persistence to .rf/execpolicy-cache.json batches writes, emits zero tree events, and leaves no temp files', async () => {
  const dir = makeTmp('rf-ep-debounce-')
  initSystem(dir)
  let treeEvents = 0
  const onChange = (id: string) => { if (id === 'tree') treeEvents++ }
  changes.on('change', onChange)

  const origSetTimeout = globalThis.setTimeout
  let debounceTimers = 0
  let unrefCalled = false
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const delay = ms === FAST_PATH_PERSIST_DEBOUNCE_MS ? (debounceTimers++, 25) : ms
    const handle = origSetTimeout(fn, delay, ...args)
    const origUnref = handle.unref.bind(handle)
    handle.unref = () => {
      if (ms === FAST_PATH_PERSIST_DEBOUNCE_MS) unrefCalled = true
      return origUnref()
    }
    return handle
  }) as typeof setTimeout

  try {
    loadExecPolicyCache(dir)
    const key = buildFastPathKey({ seriesId: 's-deb', authorityEpoch: 1, safe: makeSafe(), projHash: '1234567890abcdef' })!
    const model = 'typesafe/jev-1.14'
    const now = Date.now()
    const cacheFile = join(dir, '.rf', 'execpolicy-cache.json')

    for (let i = 0; i < 5; i++) {
      recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model, payloadSensitive: 0.1 }, `deb-${i}`, now)
    }
    assert.equal(existsSync(cacheFile), false, 'write is debounced, not synchronous per verdict')
    assert.equal(debounceTimers, 1, 'burst of 5 verdicts schedules only 1 debounced timer')
    assert.equal(unrefCalled, true, 'debounce timer calls .unref()')

    await new Promise(ok => origSetTimeout(ok, 80))
    assert.equal(existsSync(cacheFile), true, 'debounced persistAsync wrote .rf/execpolicy-cache.json')
    assert.equal(treeEvents, 0, 'debounced persistAsync must NEVER emit tree change events')
    assert.equal(readdirSync(join(dir, '.rf')).some(f => f.startsWith('execpolicy-cache.json.tmp-')), false, 'no leftover tmp files')

    resetExecPolicyCacheForTests()
    loadExecPolicyCache(dir)
    assert.equal(lookupFastPath(key, model, '00000001-reloaded', now)?.verdict.action, 'allow')
  } finally {
    globalThis.setTimeout = origSetTimeout
    changes.off('change', onChange)
  }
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

    // Missing, wrong-version, or corrupt file starts empty without throwing
    writeFileSync(cacheFile, '{not-valid-json')
    loadExecPolicyCache(dir)
    assert.equal(execPolicyCacheSize(), 0)
    writeFileSync(cacheFile, JSON.stringify({ version: 2, entries: [] }))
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

  // --verify-only boots against existing cache without touching or rewriting execpolicy-cache.json
  const beforeVerifyRaw = readFileSync(cachePath, 'utf8')
  const probeVo = createServer()
  await new Promise<void>(ok => probeVo.listen(0, '127.0.0.1', ok))
  const portVo = (probeVo.address() as { port: number }).port
  await new Promise<void>(ok => probeVo.close(() => ok()))
  const appVo = spawn(process.execPath, ['src/server.ts', root, String(portVo), '--verify-only'], {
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
    if (appVo.exitCode === null) {
      appVo.kill('SIGTERM')
      await once(appVo, 'exit')
    }
  })
  let outVo = '', errVo = ''
  appVo.stderr.on('data', b => { errVo += b })
  await new Promise<void>((ok, fail) => {
    appVo.once('exit', n => fail(new Error(`verify-only exited ${n}: ${errVo}`)))
    appVo.stdout.on('data', b => {
      outVo += b
      if (/^rollforward on http:\/\/127\.0\.0\.1:\d+/m.test(outVo)) ok()
    })
  })
  appVo.kill('SIGTERM')
  const [codeVo] = await once(appVo, 'exit')
  assert.equal(codeVo, 0)
  assert.equal(readFileSync(cachePath, 'utf8'), beforeVerifyRaw, '--verify-only must not mutate execpolicy-cache.json')
})

test('flushExecPolicyCacheSync persists a deny even if a debounced write was mid-flight (S1-12 / S4-03)', () => {
  const dir = makeTmp()
  loadExecPolicyCache(dir)
  const key = buildFastPathKey({
    seriesId: 's-race',
    authorityEpoch: 1,
    safe: makeSafe(),
    projHash: '0123456789abcdef',
  })!
  const t0 = Date.now()
  for (let i = 0; i < 6; i++) {
    recordFastPathVerdict(key, { action: 'allow', reason: 'ok', model: 'typesafe/jev-1.14', payloadSensitive: 0.05 }, `w-${i}`, t0)
  }
  flushExecPolicyCacheSync()
  assert.ok(lookupFastPath(key, 'typesafe/jev-1.14', '00000001-warm', t0))

  // Deny invalidates in memory; immediate sync flush must overwrite the disk allow
  recordFastPathVerdict(key, { action: 'deny', reason: 'drift', model: 'typesafe/jev-1.14', payloadSensitive: 0.9 }, 'd-1', t0 + 10)
  flushExecPolicyCacheSync()

  loadExecPolicyCache(dir)
  assert.equal(lookupFastPath(key, 'typesafe/jev-1.14', '00000001-reloaded', t0 + 20), undefined, 'reloaded cache must not resurrect denied allow')
})

test('buildFastPathKey rejects incomplete extraction/decode and shortened URLs/paths while keeping bodyless writes eligible (R2-S2-04/05)', () => {
  const base = { seriesId: 's1', authorityEpoch: 1, projHash: '0123456789abcdef' }
  // Malformed JSON (extract: opaque) -> ineligible
  assert.equal(buildFastPathKey({
    ...base,
    safe: makeSafe({ completeness: { transport: 'complete', decode: 'complete', extract: 'opaque', reasons: ['json-parse-failed'] } }),
  }), undefined)
  // Decoded overflow -> ineligible
  assert.equal(buildFastPathKey({
    ...base,
    safe: makeSafe({ completeness: { transport: 'complete', decode: 'truncated', extract: 'partial', reasons: ['encoded-prefix-limit'] } }),
  }), undefined)
  // Shortened URL or path (truncation ellipsis) -> ineligible
  assert.equal(buildFastPathKey({
    ...base,
    safe: makeSafe({ url: 'https://erp.example.com/AP/items?a=1…z=2' }),
  }), undefined)
  assert.equal(buildFastPathKey({
    ...base,
    safe: makeSafe({ path: '/AP/very/long…/items' }),
  }), undefined)
  // Genuinely bodyless write (decode: none, prefixBytes: 0, extract: complete) -> eligible
  assert.ok(buildFastPathKey({
    ...base,
    safe: makeSafe({
      method: 'DELETE',
      effectiveMethod: 'DELETE',
      prefixBytes: 0,
      declaredBytes: 0,
      completeness: { transport: 'complete', decode: 'none', extract: 'complete' },
    }),
  }))
})
