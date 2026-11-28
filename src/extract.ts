import crypto from 'node:crypto'
import { key as systemKey, rfDir } from './system.ts'
import {
  DESC_V,
  EXTRACTOR_V,
  MAX_PREFIX_BYTES,
  REDACT_V,
  SAFE_METHODS,
  canonicalSqlPayload,
  canonicalTargetPayload,
  extractSemantic as sharedExtractSemantic,
  normalizeContentType,
  parseSemanticMethods,
  sanitizeUrl,
  type Completeness,
  type ExtractInput,
  type ExtractOutput,
  type RequestDescriptor,
  type SafeRequestProjection,
  type SemanticMethodInfo,
} from './shared/classify.ts'

export * from './shared/classify.ts'

// Temporary HMAC wrapper removed in S4.
let cachedHmacDir = ''
let cachedHmacKey: Buffer | undefined
let fallbackEphemeralKey: Buffer | undefined

export function getPolicyHmacKey(): Buffer {
  const dir = rfDir()
  if (dir) {
    if (cachedHmacKey && cachedHmacDir === dir) return cachedHmacKey
    cachedHmacKey = crypto.createHmac('sha256', systemKey('seal.key')).update('rf:execpolicy:hmac:v1').digest()
    cachedHmacDir = dir
    return cachedHmacKey
  }
  if (!fallbackEphemeralKey) fallbackEphemeralKey = crypto.randomBytes(32)
  return fallbackEphemeralKey
}

const hmacDigest = (hmacKey?: Buffer) => {
  const k = hmacKey ?? getPolicyHmacKey()
  return (payload: string) => crypto.createHmac('sha256', k).update(payload).digest('hex')
}

export function computeTargetDigest(
  input: Parameters<typeof canonicalTargetPayload>[0],
  hmacKey?: Buffer,
): string {
  return hmacDigest(hmacKey)(canonicalTargetPayload(input))
}

export function computeSqlContextDigest(
  input: Parameters<typeof canonicalSqlPayload>[0],
  hmacKey?: Buffer,
): string {
  return hmacDigest(hmacKey)(canonicalSqlPayload(input))
}

export function extractSemantic(input: ExtractInput & { hmacKey?: Buffer }): ExtractOutput {
  return sharedExtractSemantic({
    ...input,
    digest: input.digest ?? hmacDigest(input.hmacKey),
  })
}

export function buildApiRequestDescriptor(opts: {
  connection: string
  connectionType?: 'graph' | 'databricks' | 'service'
  mailRecipients?: { domains: string[]; count: number; complete: boolean; attachmentCount?: number }
  fileExists?: boolean
  hmacKey?: Buffer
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

  const extracted = extractSemantic({
    url: opts.url,
    sanitizedPath: san.path,
    method: methods.wireMethod,
    effectiveMethod: methods.effectiveMethod,
    kind: 'http',
    surface: 'api',
    connectionType: opts.connectionType,
    mailRecipients: opts.mailRecipients,
    fileExists: opts.fileExists,
    hmacKey: opts.hmacKey,
    hdr: methods.hdr,
    rawHeaders: opts.headers,
    reqType,
    decodedBuf: bodyBuf,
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
