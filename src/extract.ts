import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib'
import { scrubStructuralKey } from './shared/redact.ts'
import {
  DESC_V,
  EXTRACTOR_V,
  MAX_PREFIX_BYTES,
  REDACT_V,
  SAFE_METHODS,
  decodePathSegmentsStrict,
  extractSemanticWithBody,
  isPlainRecord,
  normalizeContentType,
  parseSemanticMethods,
  sanitizeUrl,
  validateStructuralIdent,
  type Completeness,
  type RequestDescriptor,
  type SafeRequestProjection,
  type SemanticAction,
  type SemanticMethodInfo,
} from './shared/classify.ts'

export * from './shared/classify.ts'

type GraphqlOp = NonNullable<SafeRequestProjection['graphqlOp']>
const GQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/
const GQL_TOP_HEADER_RE = /\b(?:(fragment)\b|(query|mutation|subscription)(?:\s+([A-Za-z_]\w*))?)/g

function stripGraphqlStringsAndComments(query: string): { stripped: string; unterminated: boolean } {
  const out: string[] = []
  const len = query.length
  let i = 0
  while (i < len) {
    const ch = query[i]
    if (ch === '#') {
      out.push(' ')
      i++
      while (i < len && query[i] !== '\n' && query[i] !== '\r') i++
      continue
    }
    if (ch === '"') {
      if (query[i + 1] === '"' && query[i + 2] === '"') {
        i += 3
        let closed = false
        while (i < len) {
          if (query[i] === '\\' && query[i + 1] === '"' && query[i + 2] === '"' && query[i + 3] === '"') {
            i += 4
            continue
          }
          if (query[i] === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
            i += 3
            closed = true
            break
          }
          i++
        }
        if (!closed) return { stripped: '', unterminated: true }
        out.push(' ')
        continue
      }
      i++
      let closed = false
      while (i < len) {
        const c = query[i]
        if (c === '\n' || c === '\r') return { stripped: '', unterminated: true }
        if (c === '\\') {
          if (i + 1 >= len) return { stripped: '', unterminated: true }
          i += 2
          continue
        }
        if (c === '"') {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) return { stripped: '', unterminated: true }
      out.push(' ')
      continue
    }
    out.push(ch)
    i++
  }
  return { stripped: out.join(''), unterminated: false }
}

function classifyGraphqlQuery(
  query: string,
  operationName?: string,
): { op: GraphqlOp; opNames: string[]; opKinds: string[] } {
  const { stripped, unterminated } = stripGraphqlStringsAndComments(query)
  if (unterminated) return { op: 'mixed', opNames: [], opKinds: [] }
  const ops: Array<{ kind: 'query' | 'mutation' | 'subscription'; name?: string }> = []
  let depth = 0
  let pDepth = 0
  let headerStart = 0

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]
    if (ch === '(') { pDepth++; continue }
    if (ch === ')') { if (pDepth > 0) pDepth--; continue }
    if (pDepth > 0) continue
    if (ch === '{') {
      if (depth === 0) {
        const hdr = stripped.slice(headerStart, i)
        let match: RegExpExecArray | null
        let isFrag = false
        let kind: 'query' | 'mutation' | 'subscription' = 'query'
        let name: string | undefined
        GQL_TOP_HEADER_RE.lastIndex = 0
        while ((match = GQL_TOP_HEADER_RE.exec(hdr))) {
          if (match[1]) { isFrag = true; break }
          if (match[2]) {
            kind = match[2] as 'query' | 'mutation' | 'subscription'
            name = match[3]
            break
          }
        }
        if (!isFrag) ops.push({ kind, name })
      }
      depth++
    } else if (ch === '}') {
      if (depth > 0) depth--
      if (depth === 0) headerStart = i + 1
    }
  }

  const opNames = ops.map(o => o.name ?? '<anonymous>')
  const opKinds = ops.map(o => o.kind)
  if (ops.length === 0) return { op: 'mixed', opNames, opKinds }
  if (operationName) {
    const matches = ops.filter(o => o.name === operationName)
    return { op: matches.length === 1 ? matches[0].kind : 'mixed', opNames, opKinds }
  }
  return { op: ops.length === 1 ? ops[0].kind : 'mixed', opNames, opKinds }
}

export function buildApiRequestDescriptor(opts: {
  connection: string
  connectionType?: 'graph' | 'databricks' | 'service'
  upstreamBase?: string
  upstreamPathname?: string
  rawDupKeys?: boolean
  mailRecipients?: { domains: string[]; count: number; complete: boolean; attachmentCount?: number }
  fileExists?: boolean
  seq?: number
  method: string
  methods?: SemanticMethodInfo
  url: URL
  headers: Record<string, string | string[] | undefined>
  rawBody?: Buffer
  bodyComplete: boolean
  transport?: 'complete' | 'truncated' | 'not-read'
  transportReasons?: string[]
}): { descriptor: RequestDescriptor; methods: SemanticMethodInfo } {
  const methods = opts.methods ?? parseSemanticMethods(opts.method, opts.headers)
  const san = sanitizeUrl(opts.url)
  const reqType = normalizeContentType(typeof opts.headers['content-type'] === 'string' ? opts.headers['content-type'] : undefined)
  const cl = opts.headers['content-length']
  const declaredBytes = typeof cl === 'string' && /^\d+$/.test(cl.trim()) ? Number(cl.trim()) : undefined
  const bodyBuf = opts.rawBody ? (opts.bodyComplete ? opts.rawBody : opts.rawBody.subarray(0, MAX_PREFIX_BYTES)) : Buffer.alloc(0)
  const hasBodyOnSafeMethod = SAFE_METHODS.has(methods.wireMethod) && (
    bodyBuf.length > 0 || (declaredBytes !== undefined && declaredBytes > 0) || opts.headers['transfer-encoding'] !== undefined
  )
  const isWrite =
    !SAFE_METHODS.has(methods.wireMethod) ||
    !SAFE_METHODS.has(methods.effectiveMethod) ||
    methods.invalidOrConflictingOverride ||
    hasBodyOnSafeMethod

  const transport: Completeness['transport'] = opts.transport ?? (
    opts.rawBody === undefined ? 'not-read' : (opts.bodyComplete ? 'complete' : 'truncated')
  )
  const effectiveComplete = opts.bodyComplete && transport === 'complete'

  const rawEncHeader = Array.isArray(opts.headers['content-encoding'])
    ? opts.headers['content-encoding'].join(',')
    : typeof opts.headers['content-encoding'] === 'string'
      ? opts.headers['content-encoding']
      : ''
  const enc = rawEncHeader.trim().toLowerCase()
  const knownEnc = enc === 'gzip' || enc === 'x-gzip' || enc === 'deflate' || enc === 'br' || enc === 'zstd'
  let decodedBuf = bodyBuf
  let decodeError = false
  if (isWrite && bodyBuf.length > 0 && enc && enc !== 'identity') {
    if (!knownEnc) {
      decodeError = true
      decodedBuf = Buffer.alloc(0)
    } else if (effectiveComplete) {
      const maxOut = 32 * 1024 * 1024
      try {
        decodedBuf = enc === 'gzip' || enc === 'x-gzip'
          ? gunzipSync(bodyBuf, { maxOutputLength: maxOut })
          : enc === 'deflate'
            ? inflateSync(bodyBuf, { maxOutputLength: maxOut })
            : enc === 'br'
              ? brotliDecompressSync(bodyBuf, { maxOutputLength: maxOut })
              : zstdDecompressSync(bodyBuf, { maxOutputLength: maxOut })
      } catch {
        decodeError = true
        decodedBuf = Buffer.alloc(0)
      }
    }
  }

  const detailed = extractSemanticWithBody({
    url: opts.url,
    sanitizedPath: san.path,
    method: methods.wireMethod,
    effectiveMethod: methods.effectiveMethod,
    kind: 'http',
    surface: 'api',
    connectionType: opts.connectionType,
    upstreamBase: opts.upstreamBase,
    upstreamPathname: opts.upstreamPathname,
    rawDupKeys: opts.rawDupKeys,
    mailRecipients: opts.mailRecipients,
    fileExists: opts.fileExists,
    hdr: methods.hdr,
    rawHeaders: opts.headers,
    reqType,
    decodedBuf,
    decodeError: decodeError || undefined,
    bodyComplete: effectiveComplete,
    transport,
    transportReasons: opts.transportReasons,
    isWrite,
  })
  const extracted = detailed.output
  let actions = extracted.actions
  let completeness = extracted.completeness
  let graphqlOp: GraphqlOp | undefined

  if (
    opts.connectionType === 'service' &&
    isWrite &&
    methods.wireMethod !== 'DELETE' &&
    methods.effectiveMethod !== 'DELETE' &&
    actions.length === 1 &&
    actions[0].family === 'service'
  ) {
    const gqlPathRaw = opts.upstreamPathname ?? opts.url.pathname
    const gqlPathDecoded = decodePathSegmentsStrict(gqlPathRaw).decodedPath
    const isGraphqlPath = /(?:^|\/)graphql(?:\/|$)/i.test(gqlPathDecoded)
    const { isJson, parsedJson, obj } = detailed.body
    const hasPersistedBody =
      (obj !== undefined && isPlainRecord(obj.extensions) && 'persistedQuery' in obj.extensions) ||
      (isJson && Array.isArray(parsedJson) && parsedJson.length > 0 && parsedJson.some(item => isPlainRecord(item) && isPlainRecord(item.extensions) && 'persistedQuery' in item.extensions))

    if (isGraphqlPath || hasPersistedBody) {
      const dupKeys = Boolean(extracted.dupKeys)
      const fullyIntact = effectiveComplete && !decodeError && !dupKeys
      const allItems = isJson && Array.isArray(parsedJson) ? parsedJson : obj ? [obj] : []
      const batchTruncated = allItems.length > 16
      const outReasons = [...(completeness.reasons ?? [])]
      if (batchTruncated && !outReasons.includes('batch-truncated')) outReasons.push('batch-truncated')
      const gqlActions: SemanticAction[] = []
      const opsSeen: GraphqlOp[] = []

      for (let idx = 0; idx < allItems.length; idx++) {
        const rawItem = allItems[idx]
        if (!isPlainRecord(rawItem)) {
          opsSeen.push('mixed')
          if (idx < 16) gqlActions.push({ family: 'graphql', op: 'graphql:mixed', resource: san.path, coverage: 'unknown' })
          continue
        }
        const qStr = typeof rawItem.query === 'string' ? rawItem.query : undefined
        const opNameRaw = typeof rawItem.operationName === 'string' ? rawItem.operationName : undefined
        const hasPersisted = isPlainRecord(rawItem.extensions) && 'persistedQuery' in rawItem.extensions
        const safeOpName = validateStructuralIdent(opNameRaw, GQL_IDENT_RE)
        const varKeys = idx < 16 && isPlainRecord(rawItem.variables)
          ? Object.keys(rawItem.variables).slice(0, 32).map(k => scrubStructuralKey(k))
          : undefined

        if (!qStr && hasPersisted) {
          opsSeen.push('persisted')
          if (idx < 16) {
            gqlActions.push({
              family: 'graphql',
              op: 'graphql:persisted',
              resource: safeOpName ?? san.path,
              details: { ...(varKeys && { variableKeys: varKeys }) },
              coverage: 'persisted-query-unknown',
            })
          }
          continue
        }
        if (qStr) {
          const res = classifyGraphqlQuery(qStr, opNameRaw)
          const itemOp: GraphqlOp = dupKeys ? 'mixed' : res.op
          opsSeen.push(itemOp)
          if (idx < 16) {
            const safeNames = res.opNames.slice(0, 16).map(n => n === '<anonymous>' ? n : (validateStructuralIdent(n, GQL_IDENT_RE) ?? '<redacted>'))
            const resource = safeOpName ?? (safeNames.length === 1 && safeNames[0] !== '<anonymous>' && safeNames[0] !== '<redacted>' ? safeNames[0] : san.path)
            gqlActions.push({
              family: 'graphql',
              op: `graphql:${itemOp}`,
              resource,
              details: { opNames: safeNames, opKinds: res.opKinds.slice(0, 16), ...(varKeys && { variableKeys: varKeys }) },
              coverage: !fullyIntact || itemOp === 'mixed' || batchTruncated ? 'partial' : 'complete',
            })
          }
        } else {
          opsSeen.push('mixed')
          if (idx < 16) gqlActions.push({ family: 'graphql', op: 'graphql:mixed', resource: san.path, coverage: 'unknown' })
        }
      }

      let extractStatus: Completeness['extract'] = 'opaque'
      if (opsSeen.length === 0) {
        gqlActions.push({ family: 'graphql', op: 'graphql:mixed', resource: san.path, coverage: 'unknown' })
        graphqlOp = 'mixed'
      } else if (opsSeen.includes('persisted')) {
        graphqlOp = opsSeen.every(o => o === 'persisted') ? 'persisted' : 'mixed'
      } else if (opsSeen.every(o => o === 'query') && fullyIntact && !batchTruncated) {
        graphqlOp = 'query'
        extractStatus = 'complete'
      } else if (opsSeen.every(o => o === 'mutation')) {
        graphqlOp = 'mutation'
        extractStatus = fullyIntact && !batchTruncated ? 'complete' : 'partial'
      } else if (opsSeen.every(o => o === 'subscription')) {
        graphqlOp = 'subscription'
        extractStatus = fullyIntact && !batchTruncated ? 'complete' : 'partial'
      } else {
        graphqlOp = 'mixed'
      }
      actions = gqlActions
      completeness = { ...completeness, extract: extractStatus, ...(outReasons.length > 0 && { reasons: outReasons }) }
    }
  }

  const safe: SafeRequestProjection = {
    descV: DESC_V,
    redactV: REDACT_V,
    extractorV: EXTRACTOR_V,
    surface: 'api',
    target: { connection: opts.connection },
    seq: opts.seq ?? 0,
    t: new Date().toISOString(),
    kind: 'http',
    scheme: san.scheme,
    authority: san.authority,
    path: san.path,
    url: san.url,
    method: methods.wireMethod,
    effectiveMethod: methods.effectiveMethod,
    methodSource: methods.methodSource,
    isWrite,
    hdr: methods.hdr,
    hdrConflict: methods.hdrConflict || undefined,
    overrideInvalid: methods.invalidOrConflictingOverride || undefined,
    overrideDowngrade: methods.attemptedDowngrade || undefined,
    reqType,
    declaredBytes,
    prefixBytes: bodyBuf.length,
    bodyComplete: effectiveComplete,
    decodeComplete: extracted.decodeComplete,
    completeness,
    actions,
    bodyShape: extracted.bodyShape,
    ...(graphqlOp && { graphqlOp }),
    dupKeys: extracted.dupKeys,
  }

  return { descriptor: { safe }, methods }
}
