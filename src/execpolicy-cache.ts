import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { queryOf, type Verdict } from './execpolicy.ts'
import type { SafeRequestProjection } from './extract.ts'
import { replaceFile } from './system.ts'

export const FAST_PATH_HALF_LIFE_MS = 7 * 86_400_000
export const FAST_PATH_MAX_ENTRIES = 4096
export const FAST_PATH_MIN_EFF_ALLOW = 5
export const FAST_PATH_MAX_EFF_DENY = 0.01
export const FAST_PATH_PRUNE_EFF_ALLOW = 0.1
export const FAST_PATH_PERSIST_DEBOUNCE_MS = 10_000

const REDACTED_QUERY_RE = /<str>|<key>|\[REDACTED/

export type FastPathEntry = {
  effAllow: number
  effDeny: number
  updatedAt: number
  lastDenyAt?: number
  model: string
  lastDecisionId: string
}

export type FastPathHit = {
  verdict: Verdict
  audit: boolean
}

const entries = new Map<string, FastPathEntry>()
let cachePath: string | undefined
let verifyOnlyMode = false
let dirtyGen = 0
let persistedGen = 0
let persistTimer: ReturnType<typeof setTimeout> | undefined
let persistInFlight = false
let persistEpoch = 0
let tmpSeq = 0

function decayFactor(now: number, updatedAt: number): number {
  return 0.5 ** (Math.max(0, now - updatedAt) / FAST_PATH_HALF_LIFE_MS)
}

export function buildFastPathKey(opts: {
  seriesId?: string
  authorityEpoch?: number
  surface?: SafeRequestProjection['surface']
  target?: string
  safe: SafeRequestProjection
  projHash: string
}): string | undefined {
  const { seriesId, authorityEpoch, safe, projHash } = opts
  if (!seriesId || seriesId.includes('\0')) return undefined
  if (authorityEpoch === undefined || typeof authorityEpoch !== 'number' || !Number.isFinite(authorityEpoch)) return undefined
  if (safe.completeness.transport !== 'complete' || safe.completeness.reasons?.includes('file-content-stream')) return undefined
  if (REDACTED_QUERY_RE.test(queryOf(safe.url))) return undefined
  const surface = opts.surface ?? safe.surface
  const target = opts.target ?? ('connection' in safe.target ? safe.target.connection : safe.target.site)
  const authority = (safe.authority ?? '').toLowerCase()
  const effectiveMethod = safe.effectiveMethod
  if (!surface || !target || !effectiveMethod || !projHash) return undefined
  if (target.includes('\0') || authority.includes('\0') || effectiveMethod.includes('\0')) return undefined
  return `${seriesId}\0${authorityEpoch}\0${surface}\0${target}\0${authority}\0${effectiveMethod}\0${projHash}`
}

function pruneStale(now: number): void {
  for (const [k, e] of entries) {
    const d = decayFactor(now, e.updatedAt)
    if (e.effAllow * d < FAST_PATH_PRUNE_EFF_ALLOW && e.effDeny * d < FAST_PATH_MAX_EFF_DENY) {
      entries.delete(k)
    }
  }
}

function serializeCache(now: number): string {
  pruneStale(now)
  return JSON.stringify({ version: 1, entries: [...entries.entries()] })
}

function schedulePersist(): void {
  if (!cachePath || verifyOnlyMode || persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = undefined
    void persistAsync()
  }, FAST_PATH_PERSIST_DEBOUNCE_MS)
  persistTimer.unref()
}

async function persistAsync(): Promise<void> {
  if (persistInFlight || !cachePath || verifyOnlyMode || persistedGen >= dirtyGen) return
  persistInFlight = true
  const target = cachePath
  const epoch = persistEpoch
  const snapGen = dirtyGen
  const payload = serializeCache(Date.now())
  const tmp = `${target}.tmp-${process.pid}-${++tmpSeq}`
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    if (epoch !== persistEpoch || verifyOnlyMode || cachePath !== target) return
    await writeFile(tmp, payload, { mode: 0o600 })
    if (epoch !== persistEpoch || verifyOnlyMode || cachePath !== target) {
      await rm(tmp, { force: true }).catch(() => {})
      return
    }
    await rename(tmp, target)
    if (epoch === persistEpoch && cachePath === target) {
      persistedGen = Math.max(persistedGen, snapGen)
    }
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
  } finally {
    persistInFlight = false
    if (persistedGen < dirtyGen && !verifyOnlyMode && cachePath) schedulePersist()
  }
}

function setEntry(key: string, entry: FastPathEntry, now: number): void {
  if (entries.has(key)) {
    entries.delete(key)
  } else if (entries.size >= FAST_PATH_MAX_ENTRIES) {
    pruneStale(now)
    while (entries.size >= FAST_PATH_MAX_ENTRIES) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }
  entries.set(key, entry)
  dirtyGen++
  schedulePersist()
}

export function lookupFastPath(
  key: string | undefined,
  activeModel: string,
  decisionId: string,
  now = Date.now(),
): FastPathHit | undefined {
  if (!key || !activeModel) return undefined
  const entry = entries.get(key)
  if (!entry || entry.model !== activeModel) return undefined
  const d = decayFactor(now, entry.updatedAt)
  const effAllow = entry.effAllow * d
  const effDeny = entry.effDeny * d
  if (!(effAllow >= FAST_PATH_MIN_EFF_ALLOW && effDeny < FAST_PATH_MAX_EFF_DENY)) return undefined
  entries.delete(key)
  entries.set(key, entry)
  const prefix = Number.parseInt(decisionId.slice(0, 8), 16)
  const audit = Number.isFinite(prefix) ? (prefix % 20) === 0 : false
  return {
    verdict: {
      action: 'allow',
      reason: `fastpath:allow eff=${effAllow.toFixed(1)}`,
      model: activeModel,
      cached: true,
      dedupOf: entry.lastDecisionId,
    },
    audit,
  }
}

export function withCacheModel(verdict: Verdict, configuredModel: string | undefined): Verdict {
  if (!configuredModel) return verdict
  const hasSens = typeof verdict.payloadSensitive === 'number' && Number.isFinite(verdict.payloadSensitive)
  const needsOverride = verdict.model
    ? configuredModel !== verdict.model
    : verdict.action === 'deny' || (hasSens && verdict.payloadSensitive! >= 0.5)
  return needsOverride ? { ...verdict, model: configuredModel } : verdict
}

export function recordFastPathVerdict(
  key: string | undefined,
  verdict: Verdict,
  decisionId: string,
  now = Date.now(),
): void {
  if (!key) return
  if (verdict.reason === 'stage2_error' || verdict.reason === 'no_decider' || verdict.cached === true) return
  const hasSens = typeof verdict.payloadSensitive === 'number' && Number.isFinite(verdict.payloadSensitive)
  const existing = entries.get(key)
  if (verdict.action === 'deny' || (hasSens && verdict.payloadSensitive! >= 0.5)) {
    const model = verdict.model || existing?.model || ''
    const sameModel = Boolean(existing && (!existing.model || !verdict.model || existing.model === model))
    const prevDeny = sameModel && existing ? existing.effDeny * decayFactor(now, existing.updatedAt) : 0
    setEntry(key, {
      effAllow: 0,
      effDeny: prevDeny + 1,
      updatedAt: now,
      lastDenyAt: now,
      model,
      lastDecisionId: decisionId,
    }, now)
    return
  }
  if (verdict.action === 'allow' && hasSens && verdict.payloadSensitive! < 0.5 && verdict.model) {
    const sameModel = Boolean(existing && (!existing.model || existing.model === verdict.model))
    const d = sameModel && existing ? decayFactor(now, existing.updatedAt) : 0
    const effAllow = (sameModel && existing ? existing.effAllow * d : 0) + 1
    const effDeny = sameModel && existing ? existing.effDeny * d : 0
    setEntry(key, {
      effAllow,
      effDeny,
      updatedAt: now,
      ...(sameModel && existing?.lastDenyAt !== undefined && { lastDenyAt: existing.lastDenyAt }),
      model: verdict.model,
      lastDecisionId: decisionId,
    }, now)
  }
}

function cancelPendingPersist(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = undefined
  }
  persistEpoch++
}

export function loadExecPolicyCache(dataDir: string, opts?: { verifyOnly?: boolean }): void {
  cancelPendingPersist()
  entries.clear()
  dirtyGen = 0
  persistedGen = 0
  verifyOnlyMode = Boolean(opts?.verifyOnly)
  cachePath = dataDir ? join(dataDir, '.rf', 'execpolicy-cache.json') : undefined
  if (!cachePath || !existsSync(cachePath)) return
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const rec = raw as Record<string, unknown>
    if (rec.version !== 1 || !Array.isArray(rec.entries)) return
    const now = Date.now()
    for (const item of rec.entries) {
      if (!Array.isArray(item) || item.length !== 2) continue
      const [k, v] = item
      if (typeof k !== 'string' || !k || !v || typeof v !== 'object' || Array.isArray(v)) continue
      const e = v as Record<string, unknown>
      if (
        typeof e.effAllow !== 'number' || !Number.isFinite(e.effAllow) || e.effAllow < 0 ||
        typeof e.effDeny !== 'number' || !Number.isFinite(e.effDeny) || e.effDeny < 0 ||
        typeof e.updatedAt !== 'number' || !Number.isFinite(e.updatedAt) ||
        typeof e.model !== 'string' ||
        typeof e.lastDecisionId !== 'string' ||
        (e.lastDenyAt !== undefined && (typeof e.lastDenyAt !== 'number' || !Number.isFinite(e.lastDenyAt)))
      ) continue
      const d = decayFactor(now, e.updatedAt)
      if (e.effAllow * d < FAST_PATH_PRUNE_EFF_ALLOW && e.effDeny * d < FAST_PATH_MAX_EFF_DENY) continue
      if (entries.size >= FAST_PATH_MAX_ENTRIES) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      entries.set(k, {
        effAllow: e.effAllow,
        effDeny: e.effDeny,
        updatedAt: e.updatedAt,
        ...(e.lastDenyAt !== undefined && { lastDenyAt: e.lastDenyAt }),
        model: e.model,
        lastDecisionId: e.lastDecisionId,
      })
    }
  } catch {
    entries.clear()
  }
}

export function flushExecPolicyCacheSync(): void {
  cancelPendingPersist()
  if (!cachePath || verifyOnlyMode || persistedGen >= dirtyGen) return
  mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 })
  replaceFile(cachePath, serializeCache(Date.now()))
  persistedGen = dirtyGen
}

export function evictSeriesExecPolicyCache(seriesId: string): number {
  if (!seriesId) return 0
  const prefix = `${seriesId}\0`
  let removed = 0
  for (const k of entries.keys()) {
    if (k.startsWith(prefix)) {
      entries.delete(k)
      removed++
    }
  }
  if (removed > 0) {
    persistEpoch++
    dirtyGen++
    schedulePersist()
  }
  return removed
}

export function resetExecPolicyCacheForTests(): void {
  cancelPendingPersist()
  entries.clear()
  dirtyGen = 0
  persistedGen = 0
  cachePath = undefined
  verifyOnlyMode = false
}

export function execPolicyCacheSize(): number {
  return entries.size
}
