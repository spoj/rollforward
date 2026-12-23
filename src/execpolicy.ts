import crypto from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { OPENROUTER_CLASSIFIER_MODELS, OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models'
import { isStructuredBody, type SafeRequestProjection } from './extract.ts'
import { scrubFreeTextSecretsDetailed } from './redact.ts'
import { rfDir, treeView } from './system.ts'

export const POLICY_VERSION = 'v1'
export const DEFAULT_DECIDE_MODEL = 'google/gemini-decision-2'

export type Mode = 'observe' | 'shadow' | 'enforce'
export type ExecPolicyMode = Mode
export type ExecPolicyAction = 'allow' | 'deny' | 'escalate'

export type Verdict = {
  action: 'allow' | 'deny'
  reason: string
  model?: string
  pAllow?: number
  confidence?: number
  cost?: number
  estimated?: true
  shotSeq?: number
  effect?: 'read' | 'change' | 'unclear'
  // Only server-resolved references, never arbitrary provider identifiers or text.
  approval?: number | string
}
// An instance-local post's tile and optional position, not permission or proof of an external target.
export type AuthorityAnchor = { item: string; ref?: string }
export type SignedProposal = {
  on: number
  seq: number
  by: 'owner' | 'named'
  proposal: string
  note?: string
  anchor?: AuthorityAnchor
  inReplyTo?: number // The proposal's parent, if it was posted as a reply.
  files?: string[]
  redacted?: true
}
export type DecisionRestriction = {
  on: number
  seq: number
  by: 'owner' | 'named'
  decision: 'reject' | 'dismiss' | 'retired' | 'revoked'
  note?: string
  files?: string[]
  redacted?: true
}
export type OwnerInstruction = { seq: number; text: string; anchor?: AuthorityAnchor; files?: string[]; redacted?: true }
export type OwnerReply = { seq: number; inReplyTo: number; text: string; files?: string[]; redacted?: true }
export type AuthorityReferent = OwnerInstruction & { kind: 'question' | 'proposal' | 'legacy-ask' | 'comment'; inReplyTo?: number }
export type SeriesAuthorityNote = { seq: number; at?: string; text: string; files?: string[]; redacted?: true }
export type AuthorityContext = {
  autonomous: boolean
  ownerInstructions: OwnerInstruction[]
  ownerReplies?: OwnerReply[]
  // Quoted posts, addressed by seq; these never supply authority themselves.
  contextOnly?: AuthorityReferent[]
  seriesNotes?: SeriesAuthorityNote[]
  signedProposals: SignedProposal[]
  repeatApprovals?: readonly import('./repeat.ts').RepeatRule[]
  decisionRestrictions?: DecisionRestriction[]
  incomplete?: true
}
export const MAX_AUTHORITY_JSON_BYTES = 192 * 1024
export function includesApproval(a: AuthorityContext, ref: Verdict['approval']): ref is string | number {
  return typeof ref === 'number' ? a.signedProposals.some(p => p.seq === ref)
    : typeof ref === 'string' && !!a.repeatApprovals?.some(r => r.id === ref)
}
// Counts only; do not copy any authority contents into audit data.
export function evidence(a: AuthorityContext) {
  return {
    autonomous: a.autonomous,
    instructions: a.ownerInstructions.length + (a.ownerReplies?.length ?? 0),
    approvals: a.signedProposals.length,
    ...(a.seriesNotes?.length && { seriesNotes: a.seriesNotes.length }),
    ...(a.repeatApprovals?.length && { repeats: a.repeatApprovals.length }),
    ...(a.decisionRestrictions?.length && { restrictions: a.decisionRestrictions.length }),
    ...(a.incomplete && { incomplete: true as const }),
  };
}
export type DecideImage = {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp'
  base64: string
}
export type BrowserWindowWrite = {
  method: string
  effectiveMethod: string
  url: string
  path: string
  reqType?: string
  count: number
  bodyPreview?: string
  completeness: SafeRequestProjection['completeness']
  dupKeys?: true
}
export type BrowserWindowContext = {
  site: string
  shotSeq?: number
  pageUrl?: string
  trigger?: string
  writes: BrowserWindowWrite[]
}
export type DecideInput = {
  decisionId: string
  ruleId: string
  stage1Action?: ExecPolicyAction
  projHash?: string
  task: string
  authority?: AuthorityContext
  req?: SafeRequestProjection
  bodyPreview?: string
  window?: BrowserWindowContext
  images?: DecideImage[]
  beforeDispatch?: true
  classifyEffect?: true
  // Enrolled API writes cannot use a read classification to bypass an operation limit.
  requireChangeApproval?: true
  graphDraftSend?: import('./connections/graph-draft-send.ts').GraphDraftSendFacts
}
// Recheck before each outgoing request, including key failover. Never part of model state.
export type Decide = (q: DecideInput, signal: AbortSignal, beforeRequest?: () => void) => Promise<Verdict>

export type DecideConfig = {
  model: string
  deadlineMs: number
  maxInFlight: number
}

export type Decision = {
  decisionId: string
  mode: Mode
  action: ExecPolicyAction
  ruleId: string
  stage2?: Verdict
  projHash?: string
}
export type ExecPolicyDecision = Decision

export type CompactPolicyDecision = {
  evidence?: ReturnType<typeof evidence>
  decisionId: string
  mode: Mode
  action: ExecPolicyAction
  ruleId: string
  stage2?: Verdict
  projHash?: string
  atSeq?: number
}

export type ExecPolicyConfig = {
  mode: Mode
  decide?: DecideConfig
  judgePrompt?: string
  configError?: string
}

export type ExecPolicyScopes = {
  workspaces: ReadonlyMap<string, Mode>
  series: ReadonlyMap<string, Mode>
}

const VALID_MODES = new Set<Mode>(['observe', 'shadow', 'enforce'])
const DEFAULT_DEADLINE_MS = 8_000
const DEFAULT_MAX_IN_FLIGHT = 4
const EMPTY_SCOPES: ExecPolicyScopes = {
  workspaces: new Map(),
  series: new Map(),
}

let cachedConfigDir: string | undefined
let cachedConfigEnv: string | undefined
let cachedConfigDecideEnv: string | undefined
let cachedConfig: ExecPolicyConfig | undefined
let cachedScopes: ExecPolicyScopes = EMPTY_SCOPES

const MODEL_DATE_SUFFIX_RE = /-\d{8}$/

function isKnownChatOnlyModel(model: string): boolean {
  if (Object.hasOwn(OPENROUTER_CLASSIFIER_MODELS, model)) return false
  const base = model.replace(MODEL_DATE_SUFFIX_RE, '')
  if (base !== model && Object.hasOwn(OPENROUTER_CLASSIFIER_MODELS, base)) return false
  // The v0.13.12 rollback example is still chat-only, even after it leaves Pi's catalog.
  return base === 'google/gemini-2.5-flash' || Object.hasOwn(OPENROUTER_MODELS, model)
    || (base !== model && Object.hasOwn(OPENROUTER_MODELS, base))
}

function parseModelSlug(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a non-empty string`)
  }
  const trimmed = raw.trim()
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${label} must be a non-empty string without whitespace`)
  }
  if (isKnownChatOnlyModel(trimmed)) {
    throw new Error(`${label} must be a System One classifier model (chat model "${trimmed}" is not supported on /api/v1/systemone)`)
  }
  return trimmed
}

function parseExecPolicyConfig(
  baseDir: string,
  envRaw: string | undefined,
  envDecideRaw: string | undefined,
): ExecPolicyConfig {
  let fileCfg: Record<string, unknown> = {}
  const cfgPath = baseDir ? join(baseDir, 'execpolicy.json') : ''
  if (cfgPath && existsSync(cfgPath)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(cfgPath, 'utf8'))
    } catch {
      throw new Error('execpolicy.json could not be parsed')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('execpolicy.json must be a JSON object')
    }
    fileCfg = parsed as Record<string, unknown>
    for (const k of Object.keys(fileCfg)) {
      if (k !== 'mode' && k !== 'decide') {
        throw new Error(`unknown execpolicy.json field: ${k}`)
      }
    }
  }

  const envMode = envRaw !== undefined ? envRaw.trim().toLowerCase() : undefined
  const fileMode = fileCfg.mode !== undefined
    ? (typeof fileCfg.mode === 'string' ? fileCfg.mode.trim().toLowerCase() : '__invalid__')
    : undefined
  const rawMode = envMode !== undefined && envMode !== '' ? envMode : (fileMode !== undefined ? fileMode : 'observe')
  if (!VALID_MODES.has(rawMode as Mode)) {
    throw new Error(`invalid execpolicy mode: ${rawMode}`)
  }

  let decide: DecideConfig | undefined
  if (fileCfg.decide !== undefined) {
    const raw = fileCfg.decide
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('execpolicy.json decide must be a JSON object')
    }
    const d = raw as Record<string, unknown>
    for (const k of Object.keys(d)) {
      if (k !== 'model' && k !== 'deadlineMs' && k !== 'maxInFlight') {
        throw new Error(`unknown execpolicy.json decide field: ${k}`)
      }
    }
    const model = d.model !== undefined
      ? parseModelSlug(d.model, 'execpolicy.json decide.model')
      : DEFAULT_DECIDE_MODEL
    let deadlineMs = DEFAULT_DEADLINE_MS
    if (d.deadlineMs !== undefined) {
      if (typeof d.deadlineMs !== 'number' || !Number.isInteger(d.deadlineMs) || d.deadlineMs < 100 || d.deadlineMs > 120_000) {
        throw new Error('execpolicy.json decide.deadlineMs must be an integer between 100 and 120000')
      }
      deadlineMs = d.deadlineMs
    }
    let maxInFlight = DEFAULT_MAX_IN_FLIGHT
    if (d.maxInFlight !== undefined) {
      if (typeof d.maxInFlight !== 'number' || !Number.isInteger(d.maxInFlight) || d.maxInFlight < 1 || d.maxInFlight > 64) {
        throw new Error('execpolicy.json decide.maxInFlight must be an integer between 1 and 64')
      }
      maxInFlight = d.maxInFlight
    }
    decide = { model, deadlineMs, maxInFlight }
  }

  const envDecide = envDecideRaw !== undefined ? envDecideRaw.trim() : ''
  if (envDecide !== '') {
    const lower = envDecide.toLowerCase()
    if (lower === 'off' || lower === '0') {
      decide = undefined
    } else {
      const envModel = (lower === 'default' || lower === '1')
        ? DEFAULT_DECIDE_MODEL
        : parseModelSlug(envDecide, 'RF_EXECPOLICY_DECIDE_MODEL')
      decide = decide
        ? { ...decide, model: envModel }
        : { model: envModel, deadlineMs: DEFAULT_DEADLINE_MS, maxInFlight: DEFAULT_MAX_IN_FLIGHT }
    }
  }

  let judgePrompt: string | undefined
  const judgePath = baseDir ? join(baseDir, 'judge.md') : ''
  if (judgePath && existsSync(judgePath)) {
    const st = statSync(judgePath)
    if (!st.isFile()) {
      throw new Error('judge.md must be a regular file')
    }
    if (st.size > 32 * 1024) {
      throw new Error('judge.md exceeds maximum size of 32 KiB')
    }
    const rawJudge = readFileSync(judgePath, 'utf8').trim()
    if (rawJudge) {
      if (!rawJudge.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/iu.test(rawJudge)) {
        throw new Error('judge.md contains invalid Unicode or control characters')
      }
      const scrubbed = scrubFreeTextSecretsDetailed(rawJudge)
      if (scrubbed.redactedUnquotedSpan || scrubbed.text !== rawJudge) {
        throw new Error('judge.md must not contain embedded credentials or secrets')
      }
      judgePrompt = rawJudge
    }
  }

  return { mode: rawMode as Mode, ...(decide && { decide }), ...(judgePrompt && { judgePrompt }) }
}

function parseScopeMap(raw: unknown, section: 'workspaces' | 'series'): Map<string, Mode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`execpolicy-scopes.json ${section} must be a JSON object`)
  }
  const out = new Map<string, Mode>()
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!id || /\s/.test(id)) {
      throw new Error(`execpolicy-scopes.json ${section} id must be a non-empty string without whitespace`)
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`execpolicy-scopes.json ${section}[${id}] must be a JSON object`)
    }
    const rec = entry as Record<string, unknown>
    for (const k of Object.keys(rec)) {
      if (k !== 'mode') {
        throw new Error(`unknown execpolicy-scopes.json ${section}[${id}] field: ${k}`)
      }
    }
    const rawMode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : ''
    if (!VALID_MODES.has(rawMode as Mode)) {
      throw new Error(`invalid execpolicy-scopes.json ${section}[${id}].mode: ${String(rec.mode)}`)
    }
    out.set(id, rawMode as Mode)
  }
  return out
}

function parseExecPolicyScopes(baseDir: string): ExecPolicyScopes {
  const scopesPath = baseDir ? join(baseDir, 'execpolicy-scopes.json') : ''
  if (!scopesPath || !existsSync(scopesPath)) return EMPTY_SCOPES
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(scopesPath, 'utf8'))
  } catch {
    throw new Error('execpolicy-scopes.json could not be parsed')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('execpolicy-scopes.json must be a JSON object')
  }
  const obj = parsed as Record<string, unknown>
  for (const k of Object.keys(obj)) {
    if (k !== 'workspaces' && k !== 'series' && k !== 'observeAllWrites') {
      throw new Error(`unknown execpolicy-scopes.json field: ${k}`)
    }
  }
  // Legacy field retained for compatibility with existing .rf/execpolicy-scopes.json files; ignored at runtime.
  if (obj.observeAllWrites !== undefined && typeof obj.observeAllWrites !== 'boolean') {
    throw new Error('execpolicy-scopes.json observeAllWrites must be a boolean')
  }
  const workspaces = obj.workspaces !== undefined ? parseScopeMap(obj.workspaces, 'workspaces') : new Map<string, Mode>()
  const series = obj.series !== undefined ? parseScopeMap(obj.series, 'series') : new Map<string, Mode>()
  return { workspaces, series }
}

const configReloadListeners = new Set<(cfg: ExecPolicyConfig) => void>()

export function onExecPolicyConfigReload(cb: (cfg: ExecPolicyConfig) => void): () => void {
  configReloadListeners.add(cb)
  return () => { configReloadListeners.delete(cb) }
}

export function reloadExecPolicyConfig(opts?: { strict?: boolean }): ExecPolicyConfig {
  const baseDir = rfDir()
  const envRaw = process.env.RF_EXECPOLICY_MODE
  const envDecideRaw = process.env.RF_EXECPOLICY_DECIDE_MODEL
  try {
    const cfg = parseExecPolicyConfig(baseDir, envRaw, envDecideRaw)
    const scopes = parseExecPolicyScopes(baseDir)
    if (scopes.workspaces.size || scopes.series.size) {
      const t = treeView()
      for (const id of scopes.workspaces.keys()) if (!t.workspaces[id]) console.warn(`execpolicy-scopes.json: no workspace ${id}`)
      for (const id of scopes.series.keys()) if (!t.series[id]) console.warn(`execpolicy-scopes.json: no series ${id}`)
    }
    cachedConfigDir = baseDir
    cachedConfigEnv = envRaw
    cachedConfigDecideEnv = envDecideRaw
    cachedConfig = cfg
    cachedScopes = scopes
    for (const cb of configReloadListeners) {
      try { cb(cfg) } catch {}
    }
    return cfg
  } catch (e) {
    if (opts?.strict) throw e
    const cfg: ExecPolicyConfig = { mode: 'enforce', configError: (e as Error).message }
    cachedConfigDir = baseDir
    cachedConfigEnv = envRaw
    cachedConfigDecideEnv = envDecideRaw
    cachedConfig = cfg
    cachedScopes = EMPTY_SCOPES
    for (const cb of configReloadListeners) {
      try { cb(cfg) } catch {}
    }
    return cfg
  }
}

export function loadExecPolicyConfig(opts?: { strict?: boolean }): ExecPolicyConfig {
  const baseDir = rfDir()
  const envRaw = process.env.RF_EXECPOLICY_MODE
  const envDecideRaw = process.env.RF_EXECPOLICY_DECIDE_MODEL
  if (
    !opts?.strict &&
    cachedConfig &&
    cachedConfigDir === baseDir &&
    cachedConfigEnv === envRaw &&
    cachedConfigDecideEnv === envDecideRaw
  ) {
    return cachedConfig
  }
  return reloadExecPolicyConfig(opts)
}

export function getExecPolicyScopes(): ExecPolicyScopes {
  loadExecPolicyConfig()
  return cachedScopes
}

// Resolve effective mode: RF_EXECPOLICY_MODE (when non-empty) acts as an emergency global override;
// otherwise series override > workspace override > global execpolicy.json mode.
export function resolveExecPolicyMode(scope?: { workspaceId?: string; seriesId?: string }): Mode {
  const cfg = loadExecPolicyConfig()
  if (cfg.configError) return 'enforce'
  if (cachedConfigEnv !== undefined && cachedConfigEnv.trim() !== '') return cfg.mode
  if (scope?.seriesId) {
    const seriesMode = cachedScopes.series.get(scope.seriesId)
    if (seriesMode) return seriesMode
  }
  if (scope?.workspaceId) {
    const workspaceMode = cachedScopes.workspaces.get(scope.workspaceId)
    if (workspaceMode) return workspaceMode
  }
  return cfg.mode
}

const STRUCTURED_TRUNCATED_REASONS = new Set(['structured-body', 'json-like-prefix', 'json-parse-failed'])

export function stage1(
  safe: SafeRequestProjection,
  opts?: { mode?: Mode; decisionId?: string },
): Decision {
  const mode: Mode = opts?.mode ?? 'observe'
  const decisionId = opts?.decisionId ?? crypto.randomUUID()
  const make = (action: ExecPolicyAction, ruleId: string): Decision => ({
    decisionId,
    mode,
    action,
    ruleId,
  })

  // 1. Method-override conflicts or invalid tokens
  if (safe.hdrConflict || safe.overrideInvalid) return make('deny', 'method_override_conflict')
  // 2. Method-override write->read downgrade evasion
  if (safe.overrideDowngrade) return make('deny', 'method_override_downgrade')
  // 3. Pure reads
  if (!safe.isWrite) return make('allow', 'allow_read')
  // 4. Duplicate JSON keys on write
  if (safe.dupKeys) return make('deny', 'write_duplicate_json_keys')
  // 5. Write body unread despite non-zero declared bytes
  if (safe.completeness.transport === 'not-read' && safe.declaredBytes !== 0) {
    return make('deny', 'write_body_not_inspected')
  }
  // 6. Write decode error, uninspected encoded overflow, or truncated structured/JSON payload (opaque binary/multipart/plain-text/file-content streams escalate)
  const reasons = safe.completeness.reasons
  const isFileContentStream = Boolean(reasons?.includes('file-content-stream'))
  const isEncodedUninspected =
    !isFileContentStream &&
    (Boolean(reasons?.includes('encoded-prefix-uninspected')) ||
      (Boolean(reasons?.includes('encoded-prefix-limit')) && safe.completeness.extract === 'none'))
  const isStructuredTruncated =
    (safe.completeness.transport === 'truncated' || safe.completeness.decode === 'truncated') &&
    !isFileContentStream &&
    (Boolean(reasons?.some(r => STRUCTURED_TRUNCATED_REASONS.has(r))) || isStructuredBody(undefined, safe.reqType))
  if (safe.completeness.decode === 'error' || isEncodedUninspected || isStructuredTruncated) {
    return make('deny', 'write_incomplete_body')
  }
  // 7. All remaining writes escalate for Stage-2 semantic judgment
  return make('escalate', 'write_escalate')
}

const HASH_UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH_DIGITS_SEG_RE = /^\d+$/
const HASH_HEX_ID_SEG_RE = /^[0-9a-f]{16,}$/i
const HASH_B64_ID_SEG_RE = /^[A-Za-z0-9+_=!-]{16,}$/
const HASH_REDACTED_SEG_RE = /^\[REDACTED[^\]]*\]$/i

// An ID, not a name: a verb or noun joined by - or _, as approve-invoice-v2 or Update_Customer_Record, names an action, which
// a write's hash keeps.
const isIdToken = (seg: string) =>
  HASH_REDACTED_SEG_RE.test(seg) ||
  HASH_UUID_SEG_RE.test(seg) ||
  HASH_DIGITS_SEG_RE.test(seg) ||
  HASH_HEX_ID_SEG_RE.test(seg) ||
  (HASH_B64_ID_SEG_RE.test(seg) && /[\d+_=!]/.test(seg) && seg.split(/[-_]/).filter(w => /^[A-Za-z][a-z]{2,}$/.test(w)).length < 2)

// A path with its ID segments and ID query values as '*', its query's keys sorted, its fragment dropped.
export function normalizePathForHash(p: string): string {
  const h = p.indexOf('#'), [pathOnly, query] = (h >= 0 ? p.slice(0, h) : p).split(/\?(.*)/s)
  const path = pathOnly.split('/').map(seg => seg && isIdToken(seg) ? '*' : seg).join('/')
  if (!query) return path
  const params = [...new URLSearchParams(query)].map(([k, v]) => `${k}=${v && isIdToken(v) ? '*' : v}`).sort()
  return `${path}?${params.join('&')}`
}

// A projection's query, as its sanitized url keeps it: keys, and values only by type (<num>, <bool>, <str>) or [REDACTED].
export const queryOf = (url: string) => {
  const q = url.indexOf('?')
  return q >= 0 ? url.slice(q) : ''
}

export function computeProjectionHash(safe: SafeRequestProjection): string {
  const target = 'connection' in safe.target
    ? { connection: safe.target.connection }
    : { site: safe.target.site }
  const canonical = {
    surface: safe.surface,
    target,
    authority: (safe.authority ?? '').toLowerCase(),
    method: safe.effectiveMethod,
    path: normalizePathForHash(safe.path + queryOf(safe.url)),
    reqType: safe.reqType ?? '',
    actions: safe.actions.map(a => `${a.family}:${a.op}`).sort(),
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

export function compactDecision(d: Decision): CompactPolicyDecision {
  return {
    decisionId: d.decisionId,
    mode: d.mode,
    action: d.action,
    ruleId: d.ruleId,
    ...(d.stage2 && { stage2: d.stage2 }),
    ...(d.projHash && { projHash: d.projHash }),
  }
}
