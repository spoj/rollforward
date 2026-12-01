import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib'
import {
  DESC_V,
  EXTRACTOR_V,
  MAX_PREFIX_BYTES,
  REDACT_V,
  SAFE_METHODS,
  extractSemantic,
  normalizeContentType,
  parseSemanticMethods,
  sanitizeUrl,
  type Completeness,
  type RequestDescriptor,
  type SafeRequestProjection,
  type SemanticMethodInfo,
} from './shared/classify.ts'

export * from './shared/classify.ts'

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

  const extracted = extractSemantic({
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
    completeness: extracted.completeness,
    actions: extracted.actions,
    bodyShape: extracted.bodyShape,
    dupKeys: extracted.dupKeys,
  }

  return { descriptor: { safe }, methods }
}
