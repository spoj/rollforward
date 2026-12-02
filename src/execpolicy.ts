import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  E1_MUTATING_FORM_COMMANDS,
  SAFE_METHODS,
  canonicalizeJsonValue,
  canonicalizeTargetPath,
  classifySqlStatement,
  computeSqlContextDigest,
  computeTargetDigest,
  computeUpstreamBaseDigest,
  decodePathSegmentsStrict,
  effectiveAuthority,
  extractSharePointRestSubpath,
  isValidEmailDomain,
  normalizeServiceUpstreamBase,
  validateSharePointDeleteIds,
  type RequestDescriptor,
  type SafeRequestProjection,
  type SemanticAction,
} from './extract.ts'
import { isSensitiveKey, scrubText } from './redact.ts'
import { isPerson, messageAuthority } from './messages.ts'
import { HttpError, type Entry } from './store.ts'
import { rfDir, treeView } from './system.ts'

export const POLICY_VERSION = 'v1'

export type Mode = 'observe' | 'shadow' | 'enforce'
export type ExecPolicyMode = Mode
export type ExecPolicyAction = 'allow' | 'deny' | 'escalate' | 'requireApproval'

export type Verdict = {
  action: 'allow' | 'deny'
  reason: string
  model?: string
  pAllow?: number
  confidence?: number
  payloadSensitive?: number
  cost?: number
  estimated?: true
  // A browser write that reused this session's earlier verdict for the same projHash: that verdict's decisionId.
  dedupOf?: string
}
export type AuthorityContext = {
  autonomous: boolean
  ownerInstructions: string[]
  signedProposals: string[]
}
export type DecideInput = {
  decisionId: string
  ruleId: string
  stage1Action?: ExecPolicyAction
  projHash?: string
  task: string
  authority?: AuthorityContext
  req: SafeRequestProjection
}
export type Decide = (q: DecideInput, signal: AbortSignal) => Promise<Verdict>
export type Approval = { approvalRef: string }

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
  approvalRef?: string
  stage2?: Verdict
  projHash?: string
}
export type ExecPolicyDecision = Decision

export type CompactPolicyDecision = {
  decisionId: string
  mode: Mode
  action: ExecPolicyAction
  ruleId: string
  approvalRef?: string
  stage2?: Verdict
  projHash?: string
  atSeq?: number
}

export type ApprovalScope = {
  action: string
  target?: string
  targetDigest?: string
  upstreamBaseDigest?: string
  domains?: string[]
  ids?: string[]
  sql?: string
  parameters?: unknown
  sqlContextDigest?: string
  warehouseId?: string
  catalog?: string
  schema?: string
  connection?: string
  host?: string
  port?: number
  site?: string
  workspace?: string
  maxUses?: number
}

export type ApprovalContext = {
  approved: boolean
  approvalRef?: string
}

export type ExecPolicyConfig = {
  mode: Mode
  decide?: DecideConfig
  configError?: string
}

export type ExecPolicyScopes = {
  workspaces: ReadonlyMap<string, Mode>
  series: ReadonlyMap<string, Mode>
  observeAllWrites: boolean
}

export type EvaluateOptions = {
  mode?: Mode
  log?: readonly Entry[]
  uptoSeq?: number
  epoch?: number
  owner?: string
  workspace?: string
  seriesId?: string
}

const VALID_MODES = new Set<Mode>(['observe', 'shadow', 'enforce'])
const DEFAULT_DEADLINE_MS = 8_000
const DEFAULT_MAX_IN_FLIGHT = 4
const EMPTY_SCOPES: ExecPolicyScopes = {
  workspaces: new Map(),
  series: new Map(),
  observeAllWrites: false,
}

let cachedConfigDir: string | undefined
let cachedConfigEnv: string | undefined
let cachedConfig: ExecPolicyConfig | undefined
let cachedScopes: ExecPolicyScopes = EMPTY_SCOPES

function parseExecPolicyConfig(baseDir: string, envRaw: string | undefined): ExecPolicyConfig {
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
    if (typeof d.model !== 'string' || !d.model.trim()) {
      throw new Error('execpolicy.json decide.model must be a non-empty string')
    }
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
    decide = { model: d.model.trim(), deadlineMs, maxInFlight }
  }

  return { mode: rawMode as Mode, ...(decide && { decide }) }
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
  let observeAllWrites = false
  if (obj.observeAllWrites !== undefined) {
    if (typeof obj.observeAllWrites !== 'boolean') {
      throw new Error('execpolicy-scopes.json observeAllWrites must be a boolean')
    }
    observeAllWrites = obj.observeAllWrites
  }
  const workspaces = obj.workspaces !== undefined ? parseScopeMap(obj.workspaces, 'workspaces') : new Map<string, Mode>()
  const series = obj.series !== undefined ? parseScopeMap(obj.series, 'series') : new Map<string, Mode>()
  return { workspaces, series, observeAllWrites }
}

export function reloadExecPolicyConfig(opts?: { strict?: boolean }): ExecPolicyConfig {
  const baseDir = rfDir()
  const envRaw = process.env.RF_EXECPOLICY_MODE
  try {
    const cfg = parseExecPolicyConfig(baseDir, envRaw)
    const scopes = parseExecPolicyScopes(baseDir)
    if (scopes.workspaces.size || scopes.series.size) {
      const t = treeView()
      for (const id of scopes.workspaces.keys()) if (!t.workspaces[id]) console.warn(`execpolicy-scopes.json: no workspace ${id}`)
      for (const id of scopes.series.keys()) if (!t.series[id]) console.warn(`execpolicy-scopes.json: no series ${id}`)
    }
    cachedConfigDir = baseDir
    cachedConfigEnv = envRaw
    cachedConfig = cfg
    cachedScopes = scopes
    return cfg
  } catch (e) {
    if (opts?.strict) throw e
    const cfg: ExecPolicyConfig = { mode: 'enforce', configError: (e as Error).message }
    cachedConfigDir = baseDir
    cachedConfigEnv = envRaw
    cachedConfig = cfg
    cachedScopes = EMPTY_SCOPES
    return cfg
  }
}

export function loadExecPolicyConfig(opts?: { strict?: boolean }): ExecPolicyConfig {
  const baseDir = rfDir()
  const envRaw = process.env.RF_EXECPOLICY_MODE
  if (!opts?.strict && cachedConfig && cachedConfigDir === baseDir && cachedConfigEnv === envRaw) {
    return cachedConfig
  }
  return reloadExecPolicyConfig(opts)
}

export function getExecPolicyScopes(): ExecPolicyScopes {
  loadExecPolicyConfig()
  return cachedScopes
}

// Whether observe-mode writes should also run async Stage-2 telemetry (zero disk I/O per request).
// Returns false on configError or while RF_EXECPOLICY_MODE overrides every series' mode: an emergency observe
// must not judge the writes of series the scopes never put in observe.
export function shouldObserveAllWrites(): boolean {
  const cfg = loadExecPolicyConfig()
  if (cfg.configError) return false
  if (cachedConfigEnv !== undefined && cachedConfigEnv.trim() !== '') return false
  return cachedScopes.observeAllWrites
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

const HEX_64_RE = /^[a-f0-9]{64}$/i
const E1_FORM_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const DBX_IDENT_RE = /^[A-Za-z0-9_.-]{1,64}$/
const MAX_APPROVAL_USES = 20

function isValidHostname(raw: string): boolean {
  const h = raw.trim()
  if (h.length === 0 || h.length > 253) return false
  if (!HOST_RE.test(h)) return false
  return h.split('.').every(lbl => lbl.length >= 1 && lbl.length <= 63)
}

// Agent-submitted proposal scope keys ONLY: digests and free-text displays are NEVER accepted from the agent;
// the server always computes both the verbatim display fields and the keyed HMAC digests from exact concrete inputs!
const ALLOWED_SCOPE_KEYS = new Set([
  'action',
  'target',
  'domains',
  'ids',
  'sql',
  'parameters',
  'warehouseId',
  'catalog',
  'schema',
  'connection',
  'site',
  'host',
  'port',
  'workspace',
  'maxUses',
])

const CANONICAL_SCOPE_ACTIONS = new Set([
  'graph:sendMail',
  'graph:file_delete',
  'graph:excel_write',
  'databricks:sql',
  'e1_ais_write',
  'sharepoint_destructive_write',
  'http_delete',
])

function isE1AmbiguousOrMalformed(act: SemanticAction): boolean {
  if (act.family !== 'e1-ais') return false
  return (
    act.details?.conflictingActions === true ||
    act.details?.malformedE1Action === true ||
    act.details?.unattributedMutation === true
  )
}

function isE1WriteAction(act: SemanticAction): boolean {
  if (act.family !== 'e1-ais') return false
  const a = typeof act.details?.action === 'string' ? act.details.action.toUpperCase() : ''
  if (a === 'W' || a === 'C' || a === 'U' || a === 'D' || /:[WCUD]$/i.test(act.op)) return true
  if (act.details?.hasMutatingFormAction === true || isE1AmbiguousOrMalformed(act)) return true
  if (Array.isArray(act.details?.mutatingForms) && (act.details!.mutatingForms as unknown[]).length > 0) return true
  const formActions = Array.isArray(act.details?.formActions) ? (act.details!.formActions as Array<{ command?: unknown }>) : []
  return formActions.some(fa => typeof fa?.command === 'string' && E1_MUTATING_FORM_COMMANDS.has(fa.command.toLowerCase()))
}

function isSharePointDestructive(safe: SafeRequestProjection, act: SemanticAction): boolean {
  if (act.family !== 'sharepoint') return false
  return (
    safe.method === 'DELETE' ||
    safe.effectiveMethod === 'DELETE' ||
    safe.method === 'MERGE' ||
    safe.effectiveMethod === 'MERGE' ||
    safe.method === 'PATCH' ||
    safe.effectiveMethod === 'PATCH' ||
    act.op === 'sharepoint:delete' ||
    act.details?.destructiveAction === true
  )
}

function isValidExactPathTarget(raw: string): boolean {
  const s = raw.trim()
  if (!s.startsWith('/') || s.length > 2048) return false
  if (s.includes('*') || s.includes('\0') || s.includes('[REDACTED') || s.includes('#') || /[\r\n\t]/.test(s)) return false
  const qIdx = s.indexOf('?')
  const pathOnly = qIdx >= 0 ? s.slice(0, qIdx) : s
  if (pathOnly.includes('..')) return false
  const segs = pathOnly.split('/').filter(Boolean)
  // Reject broad prefixes like '/', '/v1.0', '/beta', '/v1.0/me', '/_api'
  if (segs.length < 2) return false
  const lower0 = segs[0].toLowerCase()
  if ((lower0 === 'v1.0' || lower0 === 'beta') && segs.length < 3) return false
  if ((lower0 === 'v1.0' || lower0 === 'beta') && segs[1].toLowerCase() === 'me' && segs.length < 4) return false
  return true
}

function containsRawSecret(s: string): boolean {
  return scrubText(s).text !== s
}

function digestEqual(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && HEX_64_RE.test(a) && a.toLowerCase() === b.toLowerCase()
}

// Strict server-side validator & canonicalizer for proposal `execpolicy` scopes (used by POST /api/messages & /comment).
// Rejects agent-supplied digests and displays; always derives both verbatim display fields and plain canonical SHA-256 digests on the server.
export function validateAndNormalizeApprovalScope(
  raw: unknown,
  ctx: {
    workspace: string
    connections?: ReadonlyArray<{ name: string; type: string; url?: string }>
  },
): ApprovalScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'execpolicy scope must be a JSON object')
  }
  const obj = raw as Record<string, unknown>
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_SCOPE_KEYS.has(k)) {
      throw new HttpError(400, `unknown execpolicy scope field: ${k}`)
    }
  }
  if (typeof obj.action !== 'string' || !obj.action.trim()) {
    throw new HttpError(400, 'execpolicy scope requires a canonical action')
  }
  const action = obj.action.trim()
  if (!CANONICAL_SCOPE_ACTIONS.has(action)) {
    throw new HttpError(400, `unsupported execpolicy action: ${obj.action} (supported: ${[...CANONICAL_SCOPE_ACTIONS].join(', ')})`)
  }

  let maxUses = 1
  if (obj.maxUses !== undefined) {
    if (typeof obj.maxUses !== 'number' || !Number.isInteger(obj.maxUses) || obj.maxUses < 1 || obj.maxUses > MAX_APPROVAL_USES) {
      throw new HttpError(400, `execpolicy maxUses must be an integer between 1 and ${MAX_APPROVAL_USES}`)
    }
    maxUses = obj.maxUses
  }

  const workspace = ctx.workspace.trim()
  if (!workspace) throw new HttpError(400, 'cannot attach execpolicy scope without an instance workspace')
  if (obj.workspace !== undefined) {
    if (typeof obj.workspace !== 'string' || obj.workspace.trim() !== workspace) {
      throw new HttpError(400, 'execpolicy workspace must match the instance workspace')
    }
  }

  let connection: string | undefined
  if (obj.connection !== undefined) {
    if (typeof obj.connection !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(obj.connection)) {
      throw new HttpError(400, 'execpolicy connection must be a valid connection name')
    }
    connection = obj.connection
  }

  let site: string | undefined
  if (obj.site !== undefined) {
    if (typeof obj.site !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(obj.site)) {
      throw new HttpError(400, 'execpolicy site must be a valid site name')
    }
    site = obj.site
  }
  if (site && connection) {
    throw new HttpError(400, 'execpolicy scope cannot specify both site and connection')
  }

  let port: number | undefined
  if (obj.port !== undefined) {
    if (typeof obj.port !== 'number' || !Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) {
      throw new HttpError(400, 'execpolicy port must be an integer between 1 and 65535')
    }
    port = obj.port
  }

  if (action === 'graph:sendMail') {
    if (obj.host !== undefined || port !== undefined || site !== undefined) {
      throw new HttpError(400, 'graph:sendMail scope does not accept host, port, or site')
    }
    if (!Array.isArray(obj.domains) || obj.domains.length === 0 || obj.domains.length > 16) {
      throw new HttpError(400, 'graph:sendMail scope requires 1..16 explicit recipient domains')
    }
    const domains = new Set<string>()
    for (const d of obj.domains) {
      if (typeof d !== 'string' || !isValidEmailDomain(d.trim().toLowerCase())) {
        throw new HttpError(400, 'graph:sendMail domains must be explicit plain ASCII domains (no wildcards)')
      }
      domains.add(d.trim().toLowerCase())
    }
    return {
      action,
      domains: [...domains].sort(),
      ...(connection && { connection }),
      workspace,
      maxUses,
    }
  }

  if (action === 'databricks:sql') {
    if (obj.host !== undefined || port !== undefined || site !== undefined) {
      throw new HttpError(400, 'databricks:sql scope does not accept host, port, or site')
    }
    const dbxFields: Partial<Record<'warehouseId' | 'catalog' | 'schema', string>> = {}
    for (const k of ['warehouseId', 'catalog', 'schema'] as const) {
      if (obj[k] !== undefined) {
        if (typeof obj[k] !== 'string' || !DBX_IDENT_RE.test(obj[k])) {
          throw new HttpError(400, `databricks:sql ${k} is invalid`)
        }
        dbxFields[k] = obj[k]
      }
    }
    if (typeof obj.sql !== 'string' || !obj.sql.trim() || obj.sql.length > 8192) {
      throw new HttpError(400, 'databricks:sql scope requires an exact SQL statement (1..8192 chars)')
    }
    const sqlTrimmed = obj.sql.trim()
    if (containsRawSecret(sqlTrimmed)) {
      throw new HttpError(400, 'execpolicy SQL scope must not contain raw secrets or credentials')
    }
    const cls = classifySqlStatement(sqlTrimmed)
    if (cls.hasDropOrTruncate || cls.hasMergeDelete) {
      throw new HttpError(400, 'DROP, TRUNCATE, INSERT OVERWRITE, REPLACE WHERE, and MERGE ... THEN DELETE are unconditionally denied and cannot be approved')
    }
    let canonicalParams: unknown
    if (obj.parameters !== undefined) {
      try {
        canonicalParams = canonicalizeJsonValue(obj.parameters)
      } catch {
        throw new HttpError(400, 'databricks:sql parameters exceed maximum nesting depth or size')
      }
      const serializedParams = JSON.stringify(canonicalParams)
      if (!serializedParams || serializedParams.length > 8192) {
        throw new HttpError(400, 'databricks:sql parameters exceed maximum length (8192 chars)')
      }
      if (containsRawSecret(serializedParams)) {
        throw new HttpError(400, 'execpolicy SQL parameters must not contain raw secrets or credentials')
      }
    }
    const sqlContextDigest = computeSqlContextDigest({
      sql: sqlTrimmed,
      ...(obj.parameters !== undefined && { parameters: canonicalParams }),
      ...dbxFields,
    })
    return {
      action,
      sql: sqlTrimmed,
      ...(obj.parameters !== undefined && { parameters: canonicalParams }),
      sqlContextDigest,
      ...dbxFields,
      ...(connection && { connection }),
      workspace,
      maxUses,
    }
  }

  if (action === 'e1_ais_write') {
    if (typeof obj.target !== 'string' || !E1_FORM_NAME_RE.test(obj.target.trim())) {
      throw new HttpError(400, 'e1_ais_write scope requires a concrete E1 form name target (no wildcards or paths)')
    }
    const target = obj.target.trim()
    if (containsRawSecret(target)) {
      throw new HttpError(400, 'execpolicy target must not contain raw secrets or credentials')
    }
    let host: string | undefined
    if (obj.host !== undefined) {
      if (typeof obj.host !== 'string' || !isValidHostname(obj.host)) {
        throw new HttpError(400, 'e1_ais_write host must be a valid hostname')
      }
      host = obj.host.trim().toLowerCase()
    }
    if (port !== undefined && !host) {
      throw new HttpError(400, 'execpolicy port requires host')
    }
    const e1Conn = connection
      ? ctx.connections?.find(c => c.name === connection)
      : !site && host?.endsWith('.rf.internal')
        ? ctx.connections?.find(c => c.type === 'service' && `${c.name.toLowerCase()}.rf.internal` === host)
        : undefined
    let upstreamBaseDigest: string | undefined
    if (!site && (connection || host?.endsWith('.rf.internal'))) {
      if (!e1Conn || e1Conn.type !== 'service') {
        throw new HttpError(400, 'e1_ais_write service connection or .rf.internal host must match a configured service connection')
      }
      const expectedSvcHost = `${e1Conn.name.toLowerCase()}.rf.internal`
      if (host && host !== expectedSvcHost) {
        throw new HttpError(400, 'e1_ais_write host conflicts with service connection')
      }
      if (port !== undefined && port !== 443) {
        throw new HttpError(400, 'e1_ais_write port conflicts with service connection')
      }
      upstreamBaseDigest = computeUpstreamBaseDigest(e1Conn.url)
      if (!upstreamBaseDigest) {
        throw new HttpError(400, 'e1_ais_write service connection has no valid upstream base URL')
      }
    }
    return {
      action,
      target,
      ...(upstreamBaseDigest && { upstreamBaseDigest }),
      ...(connection && { connection }),
      ...(host && { host }),
      ...(port !== undefined && { port }),
      ...(site && { site }),
      workspace,
      maxUses,
    }
  }

  // Path-targeted destructive/write scopes: graph:file_delete, graph:excel_write, sharepoint_destructive_write, http_delete
  if (typeof obj.target !== 'string' || !isValidExactPathTarget(obj.target)) {
    throw new HttpError(400, `${action} scope requires an exact concrete target path (no wildcards, redactions, or broad prefixes)`)
  }
  const rawTarget = obj.target.trim()
  if (containsRawSecret(rawTarget)) {
    throw new HttpError(400, 'execpolicy target must not contain raw secrets or credentials')
  }
  const qIdx = rawTarget.indexOf('?')
  const preUrlPathname = qIdx >= 0 ? rawTarget.slice(0, qIdx) : rawTarget
  const decodedTargetPath = decodePathSegmentsStrict(preUrlPathname)
  if (decodedTargetPath.invalidEncoding) {
    throw new HttpError(400, `${action} target contains invalid or ambiguous percent-encoding`)
  }
  const parsedTargetUrl = URL.parse(rawTarget, 'https://rf.invalid')
  if (!parsedTargetUrl) {
    throw new HttpError(400, `${action} target is not a valid URL path`)
  }
  const rawPathname = parsedTargetUrl.pathname
  const rawSearch = parsedTargetUrl.search
  const decodedTargetLower = decodedTargetPath.decodedPath.toLowerCase()

  let explicitHost: string | undefined
  if (obj.host !== undefined) {
    if (typeof obj.host !== 'string' || !isValidHostname(obj.host)) {
      throw new HttpError(400, `${action} host must be a valid hostname`)
    }
    explicitHost = obj.host.trim().toLowerCase()
  }

  const foundConn = connection
    ? ctx.connections?.find(c => c.name === connection)
    : !site && explicitHost?.endsWith('.rf.internal')
      ? ctx.connections?.find(c => c.type === 'service' && `${c.name.toLowerCase()}.rf.internal` === explicitHost)
      : undefined
  const serviceBaseRaw = foundConn?.type === 'service' && typeof foundConn.url === 'string'
    ? (URL.parse(foundConn.url)?.pathname ?? '').replace(/\/$/, '')
    : ''
  const resolvedDecodedLower = serviceBaseRaw
    ? `${decodePathSegmentsStrict(serviceBaseRaw).decodedPath}${decodedTargetPath.decodedPath}`.toLowerCase()
    : decodedTargetLower

  let surface: 'api' | 'browser' = 'api'
  let connType: string | undefined
  let host = ''
  let ids: string[] | undefined
  let bodySelector: string | undefined
  if (action === 'graph:file_delete' || action === 'graph:excel_write') {
    if (action === 'graph:excel_write' && !decodedTargetLower.includes('/workbook/')) {
      throw new HttpError(400, 'graph:excel_write target must be an exact /workbook/... path')
    }
    if (obj.ids !== undefined) throw new HttpError(400, 'ids is only valid for bulk body-selected SharePoint deletes')
    if (explicitHost !== undefined && explicitHost !== 'graph.microsoft.com') {
      throw new HttpError(400, `${action} host must be graph.microsoft.com`)
    }
    surface = 'api'
    connType = 'graph'
    host = 'graph.microsoft.com'
  } else if (action === 'sharepoint_destructive_write') {
    const spRestTarget = extractSharePointRestSubpath(resolvedDecodedLower)
    if (!spRestTarget) {
      throw new HttpError(400, 'sharepoint_destructive_write target must be a /_api/ or /_vti_bin/ path')
    }
    if (!site && foundConn?.type === 'service') {
      const expectedSvcHost = `${foundConn.name.toLowerCase()}.rf.internal`
      if (explicitHost && explicitHost !== expectedSvcHost) {
        throw new HttpError(400, 'sharepoint_destructive_write host conflicts with service connection')
      }
      if (port !== undefined && port !== 443) {
        throw new HttpError(400, 'sharepoint_destructive_write port conflicts with service connection')
      }
      host = expectedSvcHost
    } else {
      if (!explicitHost) {
        throw new HttpError(400, 'sharepoint_destructive_write requires a valid host')
      }
      if (!site && explicitHost.endsWith('.rf.internal') && ctx.connections) {
        throw new HttpError(400, 'sharepoint_destructive_write .rf.internal host must match a configured service connection')
      }
      host = explicitHost
    }
    surface = site ? 'browser' : 'api'
    connType = 'sharepoint'
    const isDeleteByIds = /\/deletebyids(?:\(|$|\/)/i.test(spRestTarget)
    if (isDeleteByIds) {
      const parsed = validateSharePointDeleteIds(obj.ids, containsRawSecret)
      if (!parsed.ok) {
        throw new HttpError(400, parsed.reason)
      }
      ids = parsed.ids
      bodySelector = parsed.bodySelector
    } else if (obj.ids !== undefined) {
      throw new HttpError(400, 'ids is only valid for bulk body-selected SharePoint deletes')
    }
  } else if (action === 'http_delete') {
    if (obj.ids !== undefined) throw new HttpError(400, 'ids is only valid for bulk body-selected SharePoint deletes')
    if (site) {
      if (!explicitHost) {
        throw new HttpError(400, 'browser http_delete scope requires host')
      }
      surface = 'browser'
      host = explicitHost
    } else if (connection) {
      surface = 'api'
      connType = foundConn?.type
      if (foundConn?.type === 'service') {
        const expectedSvcHost = `${connection.toLowerCase()}.rf.internal`
        if (explicitHost && explicitHost !== expectedSvcHost) {
          throw new HttpError(400, 'http_delete host conflicts with service connection')
        }
        if (port !== undefined && port !== 443) {
          throw new HttpError(400, 'http_delete port conflicts with service connection')
        }
        host = expectedSvcHost
      } else if (foundConn?.type === 'graph') {
        if (explicitHost && explicitHost !== 'graph.microsoft.com') {
          throw new HttpError(400, 'http_delete host conflicts with graph connection')
        }
        host = 'graph.microsoft.com'
      } else if (explicitHost) {
        host = explicitHost
      } else {
        throw new HttpError(400, 'http_delete scope requires a valid host or known connection')
      }
    } else {
      throw new HttpError(400, 'http_delete scope requires connection or site+host')
    }
    // Restrict /v1.0/ and /beta/ exemption strictly to established Graph destinations!
    const isGraphDest = connType === 'graph' || host === 'graph.microsoft.com'
    const isGraphApiPath = isGraphDest && (decodedTargetLower.startsWith('/v1.0/') || decodedTargetLower.startsWith('/beta/'))
    if (!isGraphApiPath && (resolvedDecodedLower.includes('/_api/') || resolvedDecodedLower.includes('/_vti_bin/'))) {
      throw new HttpError(400, 'SharePoint /_api/ and /_vti_bin/ deletes must use action sharepoint_destructive_write')
    }
  }

  if (port !== undefined && !host) {
    throw new HttpError(400, 'execpolicy port requires host')
  }
  const foldGraph = connType === 'graph' || host === 'graph.microsoft.com'
  const canonicalTarget = canonicalizeTargetPath(rawPathname, foldGraph) + rawSearch
  const secretCheckCandidates = [canonicalTarget, decodedTargetPath.decodedPath + rawSearch]
  if (rawSearch) {
    let decodedSearch: string
    try {
      decodedSearch = decodeURIComponent(rawSearch)
    } catch {
      throw new HttpError(400, `${action} target query contains invalid percent-encoding`)
    }
    secretCheckCandidates.push(decodedTargetPath.decodedPath + decodedSearch)
    try {
      const twice = decodeURIComponent(decodedSearch)
      if (twice !== decodedSearch) secretCheckCandidates.push(decodedTargetPath.decodedPath + twice)
    } catch {}
    const entries = [...parsedTargetUrl.searchParams.entries()]
    for (const [k, v] of entries) {
      if (!v.trim()) continue
      let kTwice = k
      try { kTwice = decodeURIComponent(k) } catch {}
      if (isSensitiveKey(k) || isSensitiveKey(kTwice)) {
        throw new HttpError(400, 'execpolicy target must not contain raw secrets or credentials')
      }
    }
    const queryPairs = '?' + entries.map(([k, v]) => `${k}=${v}`).join('&')
    secretCheckCandidates.push(queryPairs)
    try {
      const queryPairsTwice = decodeURIComponent(queryPairs)
      if (queryPairsTwice !== queryPairs) secretCheckCandidates.push(queryPairsTwice)
    } catch {}
  }
  if (secretCheckCandidates.some(containsRawSecret)) {
    throw new HttpError(400, 'execpolicy target must not contain raw secrets or credentials')
  }
  const serviceUpstreamBase = foundConn?.type === 'service' ? normalizeServiceUpstreamBase(foundConn.url) : undefined
  const targetDigest = computeTargetDigest({
    surface,
    connectionType: connType,
    host,
    ...(port !== undefined && { port }),
    rawPathname,
    rawSearch,
    ...(serviceUpstreamBase && { resourceId: serviceUpstreamBase }),
    ...(bodySelector && { bodySelector }),
  })

  return {
    action,
    target: canonicalTarget,
    ...(ids && { ids }),
    targetDigest,
    ...(connection && { connection }),
    ...(host && { host }),
    ...(port !== undefined && { port }),
    ...(site && { site }),
    workspace,
    maxUses,
  }
}

function normalizeSafeAuthority(safe: SafeRequestProjection): string {
  const raw = (safe.authority ?? '').trim().toLowerCase()
  if (!raw) return ''
  const scheme = (safe.scheme ?? 'https').toLowerCase()
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']')
    if (close < 0) return ''
    const host = raw.slice(0, close + 1)
    const rest = raw.slice(close + 1)
    if (rest.startsWith(':')) return effectiveAuthority(host, rest.slice(1), scheme)
    return effectiveAuthority(host, undefined, scheme)
  }
  const colon = raw.lastIndexOf(':')
  const host = colon > 0 ? raw.slice(0, colon) : raw
  const portPart = colon > 0 ? raw.slice(colon + 1) : undefined
  if (!isValidHostname(host) && host !== 'localhost') return ''
  return effectiveAuthority(host, portPart, scheme)
}

function matchesApprovalScope(safe: SafeRequestProjection, scope: ApprovalScope): boolean {
  if (!scope || typeof scope !== 'object' || typeof scope.action !== 'string' || !scope.action.trim()) return false
  if (scope.connection !== undefined && safe.target.connection !== scope.connection) return false
  if (scope.site !== undefined && safe.target.site !== scope.site) return false
  // Enforce every supplied host/port authority constraint across ALL scope actions (incl. E1)!
  // Resolve omitted scope.port as HTTPS default 443 (NEVER letting an http:// request match a port-443/default-HTTPS scope!).
  if (scope.port !== undefined && !scope.host) return false
  if (scope.host !== undefined) {
    const expectedAuth = effectiveAuthority(scope.host, scope.port, 'https')
    const reqAuth = normalizeSafeAuthority(safe)
    if (!reqAuth || reqAuth !== expectedAuth) return false
  }

  const actClass = scope.action.trim()
  const isDelete = safe.method === 'DELETE' || safe.effectiveMethod === 'DELETE'

  if (actClass === 'graph:sendMail') {
    if (isDelete) return false
    const mailAct = safe.actions.find(a => a.family === 'graph' && ['graph:sendMail', 'graph:send', 'graph:reply', 'graph:replyAll', 'graph:forward'].includes(a.op))
    if (!mailAct) return false
    // Fail closed unless the extractor proved complete delivery recipient coverage!
    if (mailAct.details?.recipientsComplete !== true) return false
    if (scope.targetDigest !== undefined && !digestEqual(mailAct.details?.targetDigest, scope.targetDigest)) return false
    const allowedDomains = Array.isArray(scope.domains) ? scope.domains : []
    if (!allowedDomains.length) return false
    const reqDomains = Array.isArray(mailAct.details?.recipientDomains)
      ? (mailAct.details!.recipientDomains as unknown[]).filter((d): d is string => typeof d === 'string' && d.length > 0).map(d => d.toLowerCase())
      : []
    if (!reqDomains.length) return false
    const allowedSet = new Set(allowedDomains)
    return reqDomains.every(d => allowedSet.has(d))
  }

  if (actClass === 'graph:file_delete') {
    const delAct = safe.actions.find(a => a.family === 'graph' && a.op === 'graph:file_delete')
    if (!delAct) return false
    return digestEqual(delAct.details?.targetDigest, scope.targetDigest)
  }

  if (actClass === 'graph:excel_write') {
    // Never let an excel_write approval unlock an HTTP DELETE on the same workbook path!
    if (isDelete) return false
    const xlAct = safe.actions.find(a => a.family === 'graph' && a.op === 'graph:excel_write')
    if (!xlAct) return false
    return digestEqual(xlAct.details?.targetDigest, scope.targetDigest)
  }

  if (actClass === 'databricks:sql') {
    const sqlAct = safe.actions.find(a => a.family === 'databricks' && a.op.startsWith('databricks:sql_'))
    if (!sqlAct) return false
    if (typeof scope.warehouseId === 'string' && scope.warehouseId && sqlAct.details?.warehouseId !== scope.warehouseId) return false
    return digestEqual(sqlAct.details?.sqlContextDigest, scope.sqlContextDigest)
  }

  if (actClass === 'e1_ais_write') {
    if (isDelete) return false
    const e1Act = safe.actions.find(a => isE1WriteAction(a))
    if (!e1Act || isE1AmbiguousOrMalformed(e1Act) || e1Act.details?.mutatingFormsTruncated === true) return false
    if (!/^(?:formservice|batchformservice|appstack|ais):/i.test(e1Act.op)) return false
    const hasTarget = typeof scope.target === 'string' && scope.target.trim().length > 0
    const hasDigest = scope.targetDigest !== undefined
    if (!hasTarget && !hasDigest) return false
    // Enforce EVERY supplied E1 constraint AND require every mutating form in a batch to match scope.target!
    if (hasTarget) {
      const wantForm = scope.target!.trim()
      const mutForms = Array.isArray(e1Act.details?.mutatingForms)
        ? (e1Act.details!.mutatingForms as unknown[]).filter((f): f is string => typeof f === 'string' && f.length > 0)
        : undefined
      if (mutForms && mutForms.length > 0) {
        if (!mutForms.every(f => f === wantForm)) return false
      } else if (e1Act.resource !== wantForm) {
        return false
      }
    }
    if (hasDigest) {
      if (!digestEqual(e1Act.details?.targetDigest, scope.targetDigest)) return false
    }
    const isServiceQualified = !scope.site && Boolean(scope.connection || scope.host?.toLowerCase().endsWith('.rf.internal'))
    if (scope.upstreamBaseDigest !== undefined || isServiceQualified) {
      if (!digestEqual(e1Act.details?.upstreamBaseDigest, scope.upstreamBaseDigest)) return false
    }
    return true
  }

  if (actClass === 'sharepoint_destructive_write') {
    const spAct = safe.actions.find(a => isSharePointDestructive(safe, a))
    if (!spAct) return false
    if (spAct.details?.bodySelectionIncomplete === true) return false
    if (!digestEqual(spAct.details?.targetDigest, scope.targetDigest)) return false
    if (Array.isArray(scope.ids) && spAct.details?.selectedIdCount !== scope.ids.length) return false
    return true
  }

  if (actClass === 'http_delete') {
    if (!isDelete) return false
    const actDigest = safe.actions.find(a => typeof a.details?.targetDigest === 'string')?.details?.targetDigest
    return digestEqual(actDigest, scope.targetDigest)
  }

  return false
}

// Inspects an instance's log.jsonl up to `uptoSeq` (default full log) to determine whether the current authority
// epoch has an authorized, workspace-bound, structured, unconsumed human sign-off matching `opts.safe`.
export function findCurrentEpochApproval(
  log: readonly Entry[] | undefined,
  opts?: {
    uptoSeq?: number
    epoch?: number
    owner?: string
    workspace?: string
    safe?: SafeRequestProjection
    priorBrowserUses?: Map<string, number>
  },
): ApprovalContext {
  if (!log || !log.length) return { approved: false }
  const upto = opts?.uptoSeq ?? (log.at(-1)?.seq ?? log.length)
  const slice = log.filter(e => e.seq <= upto)
  if (!slice.length) return { approved: false }

  // Find latest duplicate or authority boundary in this slice, plus inferred owner & workspace.
  let boundarySeq = 0
  let activeEpoch = opts?.epoch
  let activeOwner = opts?.owner
  let logWorkspace: string | undefined
  let creatorOwner: string | undefined
  for (const e of slice) {
    if (e.op === 'create' && isPerson(e) && !creatorOwner) {
      creatorOwner = e.by
    }
    if (e.op === 'duplicate') {
      boundarySeq = Math.max(boundarySeq, e.seq)
    } else if (e.op === 'authority') {
      boundarySeq = Math.max(boundarySeq, e.seq)
      if (typeof e.epoch === 'number') activeEpoch = e.epoch
      if (typeof e.owner === 'string') activeOwner = e.owner
      if (typeof e.workspace === 'string') logWorkspace = e.workspace
    } else if (e.op === 'run' && e.authority && typeof e.authority === 'object') {
      const ra = e.authority as { epoch?: unknown; owner?: unknown; workspace?: unknown }
      if (activeEpoch === undefined && typeof ra.epoch === 'number') activeEpoch = ra.epoch
      if (activeOwner === undefined && typeof ra.owner === 'string') activeOwner = ra.owner
      if (typeof ra.workspace === 'string') logWorkspace = ra.workspace
    }
  }
  const effectiveOwner = activeOwner ?? creatorOwner
  const expectedWorkspace = opts?.workspace ?? logWorkspace

  // If caller specified a workspace and the log's active authority belongs to a DIFFERENT workspace, deny immediately.
  if (opts?.workspace !== undefined && logWorkspace !== undefined && logWorkspace !== opts.workspace) {
    return { approved: false }
  }

  // Authorized sign-off actor: series owner (or creator in minimal logs). Fail closed when none established.
  if (!effectiveOwner) {
    return { approved: false }
  }
  const ownerLower = effectiveOwner.toLowerCase()

  let matchedApprovalRef: string | undefined
  const bySeq = new Map<number, Entry>()
  const sendSeqs = new Map<string, number[]>()
  for (const e of slice) {
    bySeq.set(e.seq, e)
    if (e.op === 'send' && typeof e.approvalRef === 'string') {
      const seqs = sendSeqs.get(e.approvalRef)
      if (seqs) seqs.push(e.seq)
      else sendSeqs.set(e.approvalRef, [e.seq])
    }
  }

  for (const e of slice) {
    if (e.seq <= boundarySeq) continue
    if (e.op !== 'signoff' || e.approved === false || !isPerson(e)) continue
    if (e.by.toLowerCase() !== ownerLower) continue

    // Signoff MUST reference a current-epoch proposal comment carrying structured execpolicy scope.
    if (typeof e.on !== 'number') continue
    const ask = bySeq.get(e.on)
    if (!ask || ask.op !== 'comment' || (ask.ask !== 'proposal' && ask.ask !== true)) continue
    if (ask.seq <= boundarySeq) continue
    const scope = ask.execpolicy as ApprovalScope | undefined
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) || typeof scope.action !== 'string' || !scope.action.trim()) {
      continue
    }

    const auth = messageAuthority(slice, e, upto)
    if (auth.stale) continue
    if (activeEpoch !== undefined && auth.epoch !== undefined && auth.epoch !== activeEpoch) continue
    if (activeOwner !== undefined && auth.owner !== undefined && auth.owner !== activeOwner) continue
    const askAuth = messageAuthority(slice, ask, upto)
    if (askAuth.stale) continue
    if (activeEpoch !== undefined && askAuth.epoch !== undefined && askAuth.epoch !== activeEpoch) continue

    // Fail-closed workspace binding: whenever expectedWorkspace is known, proposal MUST declare an exact match!
    const scopeWs = typeof scope.workspace === 'string' ? scope.workspace.trim() : ''
    if (expectedWorkspace !== undefined) {
      if (!scopeWs || scopeWs !== expectedWorkspace) continue
    } else if (scopeWs) {
      continue
    }

    // Scope matching against the evaluated request (required when opts.safe is supplied).
    if (opts?.safe && !matchesApprovalScope(opts.safe, scope)) continue

    // Count durable pre-flight `send` entries with `approvalRef === ref` against `maxUses` (default 1).
    const ref = `c${e.on}`
    const maxUses = typeof scope.maxUses === 'number' && scope.maxUses >= 1 ? scope.maxUses : 1
    const usedCount = (sendSeqs.get(ref) ?? []).filter(seq => seq > e.seq).length
    if (usedCount >= maxUses) continue

    matchedApprovalRef = ref
  }

  return {
    approved: matchedApprovalRef !== undefined,
    ...(matchedApprovalRef && { approvalRef: matchedApprovalRef }),
  }
}

const KNOWN_ALLOWED_GRAPH_OPS = new Set(['graph:draft', 'graph:mail_patch', 'graph:mail_attachment', 'graph:create_folder', 'graph:upload_session'])

export function stage1(
  safe: SafeRequestProjection,
  approval: () => Approval | undefined = () => undefined,
  opts?: { mode?: Mode; decisionId?: string },
): Decision {
  const mode: Mode = opts?.mode ?? 'observe'
  const decisionId = opts?.decisionId ?? crypto.randomUUID()
  const make = (action: ExecPolicyAction, ruleId: string, approvalRef?: string): Decision => ({
    decisionId,
    mode,
    action,
    ruleId,
    ...(approvalRef && { approvalRef }),
  })

  // 1. Method-override conflicts, invalid tokens, and write->read downgrade evasion attempts (always deny)
  if (safe.hdrConflict || safe.overrideInvalid) return make('deny', 'method_override_conflict')
  if (safe.overrideDowngrade) return make('deny', 'method_override_downgrade')

  // 2. Mandatory transport & body-integrity facts
  const hasDeleteVerb = safe.method === 'DELETE' || safe.effectiveMethod === 'DELETE'
  const escalatedFromSafe = SAFE_METHODS.has(safe.method) && !SAFE_METHODS.has(safe.effectiveMethod)
  const writeBodyNotInspected = safe.isWrite && safe.completeness.transport === 'not-read' && safe.declaredBytes !== 0
  const writeIncompleteBody = safe.isWrite && (safe.completeness.transport === 'truncated' || (safe.completeness.decode !== 'complete' && safe.completeness.decode !== 'none'))
  const writeDupKeys = safe.isWrite && Boolean(safe.dupKeys)
  const bodyIntegrityFailureRule: string | undefined = writeDupKeys
    ? 'write_duplicate_json_keys'
    : writeBodyNotInspected
      ? 'write_body_not_inspected'
      : writeIncompleteBody
        ? 'write_incomplete_body'
        : undefined
  const gateApproval = (approvedRuleId: string, unapprovedRuleId: string): Decision => {
    const ap = approval()
    if (!ap) return make('requireApproval', unapprovedRuleId)
    return bodyIntegrityFailureRule
      ? make('deny', bodyIntegrityFailureRule)
      : make('allow', approvedRuleId, ap.approvalRef)
  }

  // 3a. Unconditional action-level denies first
  for (const act of safe.actions) {
    if (act.family === 'databricks' && act.op.startsWith('databricks:sql_')) {
      if (act.details?.hasDropOrTruncate === true || act.details?.hasMergeDelete === true) {
        return make('deny', 'databricks_destructive_ddl')
      }
      if (act.details?.uninspectable === true) {
        return make('deny', 'databricks_sql_uninspectable')
      }
    }
  }

  // 3b. Action-specific deterministic rules
  for (const act of safe.actions) {
    if (act.family === 'databricks' && act.op.startsWith('databricks:sql_')) {
      const sqlClass = act.details?.sqlClass
      if (sqlClass === 'ddl' || act.details?.hasDelete === true) {
        return gateApproval('databricks_write_approved', 'databricks_ddl_or_delete')
      }
      if (act.details?.ambiguous === true || sqlClass === 'unknown') {
        return make('escalate', 'databricks_sql_unknown')
      }
      if (sqlClass === 'read' && !hasDeleteVerb && !escalatedFromSafe && !bodyIntegrityFailureRule && safe.bodyComplete && safe.decodeComplete) {
        return make('allow', 'allow_databricks_sql_read')
      }
    }

    if (act.family === 'graph' && ['graph:sendMail', 'graph:send', 'graph:reply', 'graph:replyAll', 'graph:forward'].includes(act.op)) {
      return gateApproval('graph_send_mail_approved', 'graph_send_mail')
    }

    if (act.family === 'graph' && act.op === 'graph:file_delete') {
      return gateApproval('graph_file_delete_approved', 'graph_file_delete')
    }

    if (act.family === 'graph' && act.op === 'graph:excel_write') {
      return gateApproval('graph_excel_write_approved', 'graph_excel_write')
    }

    if (act.family === 'graph' && act.op === 'graph:file_write') {
      if (writeDupKeys || writeBodyNotInspected || safe.completeness.decode === 'error') {
        return make('deny', bodyIntegrityFailureRule ?? 'write_incomplete_body')
      }
      if (!hasDeleteVerb) {
        const guarded = act.details?.hasIfMatch === true || act.details?.hasIfNoneMatchStar === true || act.details?.newFile === true
        if (!guarded) return make('escalate', 'unguarded_overwrite_no_if_match')
        if (!escalatedFromSafe) {
          return make('allow', 'allow_governed_file_write')
        }
      }
    }

    if (act.family === 'e1-ais' && isE1AmbiguousOrMalformed(act)) {
      return make('deny', 'e1_ais_ambiguous_or_malformed')
    }
    if (isE1WriteAction(act)) {
      return gateApproval('e1_ais_write_approved', 'e1_ais_write')
    }

    if (act.family === 'sharepoint') {
      if (act.coverage === 'opaque-batch') return make('deny', 'sharepoint_opaque_batch')
      if (safe.isWrite && act.details?.bodySelectionIncomplete === true) return make('deny', 'sharepoint_incomplete_selector')
      if (isSharePointDestructive(safe, act)) {
        return gateApproval('sharepoint_destructive_approved', 'sharepoint_destructive_write')
      }
      if ((safe.method === 'PUT' || safe.effectiveMethod === 'PUT') && act.details?.hasIfMatch === false) {
        if (safe.isWrite && bodyIntegrityFailureRule) return make('deny', bodyIntegrityFailureRule)
        return make('escalate', 'unguarded_overwrite_no_if_match')
      }
    }

    if (act.family === 'graphql') {
      if (safe.isWrite && bodyIntegrityFailureRule) return make('deny', bodyIntegrityFailureRule)
      if (!hasDeleteVerb) {
        if (act.coverage === 'persisted-query-unknown' || safe.graphqlOp === 'persisted') return make('escalate', 'graphql_persisted_unknown')
        if (safe.graphqlOp === 'mixed') return make('escalate', 'graphql_mixed_operation')
      }
      if (safe.graphqlOp === 'query' && !hasDeleteVerb && !escalatedFromSafe && !bodyIntegrityFailureRule && safe.bodyComplete && safe.decodeComplete) {
        return make('allow', 'allow_graphql_query')
      }
    }
  }

  // Defense in depth: never drop persisted or mixed GraphQL writes even if actions[] is empty (while letting DELETE reach the approval gate)
  if (safe.isWrite && (safe.graphqlOp === 'persisted' || safe.graphqlOp === 'mixed')) {
    if (bodyIntegrityFailureRule) return make('deny', bodyIntegrityFailureRule)
    if (!hasDeleteVerb) return make('escalate', safe.graphqlOp === 'persisted' ? 'graphql_persisted_unknown' : 'graphql_mixed_operation')
  }

  // 4. Generic DELETE across any surface
  if (hasDeleteVerb) return gateApproval('http_delete_approved', 'http_delete')

  // 5. Definite integrity/opaque denies before generic method-override escalation
  const hasOpaquePayload = safe.actions.some(a => a.coverage === 'opaque-batch' || a.coverage === 'persisted-query-unknown' || a.coverage === 'unknown')
  const isJsonLikeStream =
    Boolean(safe.reqType && /(?:^|\/|\+)json$/i.test(safe.reqType)) ||
    Boolean(safe.completeness.reasons?.includes('json-parse-failed')) ||
    Boolean(safe.completeness.reasons?.includes('json-like-prefix'))
  const isAllowableServiceStream =
    !escalatedFromSafe &&
    !hasOpaquePayload &&
    !isJsonLikeStream &&
    bodyIntegrityFailureRule === 'write_incomplete_body' &&
    safe.completeness.transport === 'truncated' &&
    safe.completeness.decode !== 'error' &&
    safe.actions.length > 0 &&
    safe.actions.every(a => a.family === 'service' && a.op.startsWith('service:'))
  if (safe.isWrite) {
    if (bodyIntegrityFailureRule && !isAllowableServiceStream) return make('deny', bodyIntegrityFailureRule)
    if (hasOpaquePayload) return make('deny', 'write_opaque_payload')
  }

  // 6. Method-override escalation from safe wire verb
  if (escalatedFromSafe) return make('escalate', 'method_override_escalation')

  // 7. Streamed service writes and unknown Graph/Databricks writes
  if (safe.isWrite) {
    if (isAllowableServiceStream) return make('allow', 'allow_service_stream')
    if (safe.actions.some(a => a.family === 'graph' && !KNOWN_ALLOWED_GRAPH_OPS.has(a.op))) {
      return make('escalate', 'graph_unknown_write')
    }
    if (safe.actions.some(a => a.family === 'databricks' && !a.op.startsWith('databricks:sql_'))) {
      return make('escalate', 'databricks_unknown_write')
    }
    if (safe.actions.some(a => a.family === 'e1-ais' && (
      a.op.startsWith('orchestrator:') ||
      a.op.startsWith('file:') ||
      a.op.startsWith('unknown:')
    ))) {
      return make('escalate', 'e1_ais_unknown_write')
    }
    return make('allow', 'allow_write_observed')
  }

  // 8. Pure read
  return make('allow', 'allow_read')
}

// Compat wrapper for existing browser callers until S6 replaces evaluateBrowserPolicySummary.
export function evaluateStage1(
  safe: SafeRequestProjection,
  mode: Mode,
  approval: ApprovalContext,
  decisionId = crypto.randomUUID(),
): Decision {
  return stage1(safe, () => (approval.approved ? { approvalRef: approval.approvalRef ?? '' } : undefined), { mode, decisionId })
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
    graphqlOp: safe.graphqlOp ?? '',
    bodyKeys: Object.keys(safe.bodyShape ?? {}).sort(),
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
    ...(d.approvalRef && { approvalRef: d.approvalRef }),
    ...(d.stage2 && { stage2: d.stage2 }),
    ...(d.projHash && { projHash: d.projHash }),
  }
}

export class ExecPolicyEngine {
  evaluate(descriptor: RequestDescriptor, opts: EvaluateOptions = {}): Decision {
    const cfg = loadExecPolicyConfig()
    const decisionId = crypto.randomUUID()
    if (cfg.configError && opts.mode === undefined) {
      return { decisionId, mode: 'enforce', action: 'deny', ruleId: 'policy_config_error' }
    }
    const mode = opts.mode ?? resolveExecPolicyMode({ workspaceId: opts.workspace, seriesId: opts.seriesId })
    let dec: Decision
    try {
      dec = stage1(
        descriptor.safe,
        () => {
          if (!opts.log?.length) return undefined
          const ap = findCurrentEpochApproval(opts.log, {
            uptoSeq: opts.uptoSeq,
            epoch: opts.epoch,
            owner: opts.owner,
            workspace: opts.workspace,
            safe: descriptor.safe,
          })
          return ap.approved && ap.approvalRef ? { approvalRef: ap.approvalRef } : undefined
        },
        { mode, decisionId },
      )
    } catch {
      return { decisionId, mode, action: mode === 'enforce' ? 'deny' : 'escalate', ruleId: 'policy_error' }
    }
    if (mode === 'enforce' && dec.action === 'escalate') {
      return { ...dec, action: 'deny' }
    }
    return dec
  }
}

export const defaultExecPolicy = new ExecPolicyEngine()
