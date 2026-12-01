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
const MAX_GQL_OP_META = 16

function isGqlNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

function isGqlNameContinue(c: number): boolean {
  return isGqlNameStart(c) || (c >= 48 && c <= 57)
}

function isGqlIgnored(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 0xfeff
}

function classifyGraphqlQuery(
  query: string,
  operationName?: string,
): { op: GraphqlOp; opNames: string[]; opKinds: string[] } {
  const mixed = () => ({ op: 'mixed' as const, opNames: [] as string[], opKinds: [] as string[] })
  const len = query.length
  const opNames: string[] = []
  const opKinds: string[] = []
  let totalOps = 0
  let firstKind: 'query' | 'mutation' | 'subscription' = 'query'
  let matchedCount = 0
  let matchedKind: 'query' | 'mutation' | 'subscription' = 'query'

  let depth = 0
  let pDepth = 0
  let declKind: 'query' | 'mutation' | 'subscription' | 'fragment' | undefined
  let declName: string | undefined
  let expectName = false
  let expectDirectiveName = false
  let fragStage = 0

  let i = 0
  while (i < len) {
    const c = query.charCodeAt(i)

    // Comment (#... until newline/EOF) at any depth
    if (c === 35) {
      i++
      while (i < len) {
        const cc = query.charCodeAt(i)
        if (cc === 10 || cc === 13) break
        i++
      }
      continue
    }

    // String ("..." or """...""") at any depth
    if (c === 34) {
      if (depth === 0 && pDepth === 0) return mixed()
      if (i + 2 < len && query.charCodeAt(i + 1) === 34 && query.charCodeAt(i + 2) === 34) {
        i += 3
        let closed = false
        while (i < len) {
          const cc = query.charCodeAt(i)
          if (
            cc === 92 &&
            i + 3 < len &&
            query.charCodeAt(i + 1) === 34 &&
            query.charCodeAt(i + 2) === 34 &&
            query.charCodeAt(i + 3) === 34
          ) {
            i += 4
            continue
          }
          if (
            cc === 34 &&
            i + 2 < len &&
            query.charCodeAt(i + 1) === 34 &&
            query.charCodeAt(i + 2) === 34
          ) {
            i += 3
            closed = true
            break
          }
          i++
        }
        if (!closed) return mixed()
        continue
      }
      i++
      let closed = false
      while (i < len) {
        const cc = query.charCodeAt(i)
        if (cc === 10 || cc === 13) return mixed()
        if (cc === 92) {
          if (i + 1 >= len) return mixed()
          i += 2
          continue
        }
        if (cc === 34) {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) return mixed()
      continue
    }

    // Parentheses
    if (c === 40) {
      if (depth === 0 && pDepth === 0) {
        if (declKind === undefined || expectDirectiveName || (declKind === 'fragment' && fragStage !== 3)) return mixed()
        expectName = false
      }
      pDepth++
      i++
      continue
    }
    if (c === 41) {
      if (pDepth === 0) return mixed()
      pDepth--
      i++
      continue
    }

    if (pDepth > 0) {
      i++
      continue
    }

    if (c === 123) {
      if (depth === 0) {
        if (expectDirectiveName || (declKind === 'fragment' && fragStage !== 3)) return mixed()
        if (declKind !== 'fragment') {
          const kind: 'query' | 'mutation' | 'subscription' = declKind ?? 'query'
          const name = declName
          totalOps++
          if (totalOps === 1) firstKind = kind
          if (operationName && name === operationName) {
            matchedCount++
            matchedKind = kind
          }
          if (opNames.length < MAX_GQL_OP_META) {
            opNames.push(name ?? '<anonymous>')
            opKinds.push(kind)
          }
        }
        declKind = undefined
        declName = undefined
        expectName = false
        fragStage = 0
      }
      depth++
      i++
      continue
    }
    if (c === 125) {
      if (depth === 0) return mixed()
      depth--
      i++
      continue
    }

    if (depth > 0) {
      i++
      continue
    }

    if (isGqlIgnored(c)) {
      i++
      continue
    }
    if (c === 64) {
      if (declKind === undefined || expectDirectiveName || (declKind === 'fragment' && fragStage !== 3)) return mixed()
      expectName = false
      expectDirectiveName = true
      i++
      continue
    }
    if (isGqlNameStart(c)) {
      const start = i
      i++
      while (i < len && isGqlNameContinue(query.charCodeAt(i))) i++
      const word = query.slice(start, i)
      if (expectDirectiveName) {
        expectDirectiveName = false
      } else if (declKind === undefined) {
        if (word === 'query' || word === 'mutation' || word === 'subscription') {
          declKind = word
          expectName = true
        } else if (word === 'fragment') {
          declKind = 'fragment'
          expectName = false
          fragStage = 0
        } else {
          return mixed()
        }
      } else if (declKind === 'fragment') {
        if (fragStage === 0 && word !== 'on') fragStage = 1
        else if (fragStage === 1 && word === 'on') fragStage = 2
        else if (fragStage === 2) fragStage = 3
        else return mixed()
      } else if (expectName) {
        declName = word
        expectName = false
      } else {
        return mixed()
      }
      continue
    }

    return mixed()
  }

  if (depth !== 0 || pDepth !== 0 || declKind !== undefined || expectDirectiveName || totalOps === 0) {
    return mixed()
  }
  if (operationName) {
    return { op: matchedCount === 1 ? matchedKind : 'mixed', opNames, opKinds }
  }
  return { op: totalOps === 1 ? firstKind : 'mixed', opNames, opKinds }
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
      let totalItems = 0
      let seenQuery = false
      let seenMutation = false
      let seenSubscription = false
      let seenPersisted = false
      let seenMixed = false
      const recordItemOp = (op: GraphqlOp) => {
        totalItems++
        if (op === 'query') seenQuery = true
        else if (op === 'mutation') seenMutation = true
        else if (op === 'subscription') seenSubscription = true
        else if (op === 'persisted') seenPersisted = true
        else seenMixed = true
      }
      const isAlreadyMixed = () =>
        seenMixed ||
        (Number(seenQuery) + Number(seenMutation) + Number(seenSubscription) + Number(seenPersisted)) > 1

      for (let idx = 0; idx < allItems.length; idx++) {
        if (idx >= 16 && isAlreadyMixed()) break
        const rawItem = allItems[idx]
        if (!isPlainRecord(rawItem)) {
          recordItemOp('mixed')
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
          recordItemOp('persisted')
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
          recordItemOp(itemOp)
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
          recordItemOp('mixed')
          if (idx < 16) gqlActions.push({ family: 'graphql', op: 'graphql:mixed', resource: san.path, coverage: 'unknown' })
        }
      }

      let extractStatus: Completeness['extract'] = 'opaque'
      if (totalItems === 0) {
        gqlActions.push({ family: 'graphql', op: 'graphql:mixed', resource: san.path, coverage: 'unknown' })
        graphqlOp = 'mixed'
      } else if (seenPersisted) {
        graphqlOp = !seenQuery && !seenMutation && !seenSubscription && !seenMixed ? 'persisted' : 'mixed'
      } else if (seenQuery && !seenMutation && !seenSubscription && !seenMixed && fullyIntact && !batchTruncated) {
        graphqlOp = 'query'
        extractStatus = 'complete'
      } else if (seenMutation && !seenQuery && !seenSubscription && !seenMixed) {
        graphqlOp = 'mutation'
        extractStatus = fullyIntact && !batchTruncated ? 'complete' : 'partial'
      } else if (seenSubscription && !seenQuery && !seenMutation && !seenMixed) {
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
