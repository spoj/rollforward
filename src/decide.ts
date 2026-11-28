import { readFileSync } from 'node:fs'
import type { Decide, DecideConfig, Verdict } from './execpolicy.ts'
import { scrubText } from './redact.ts'

let cachedSystemPrompt: string | undefined
function defaultSystemPrompt(): string {
  if (cachedSystemPrompt === undefined) {
    cachedSystemPrompt = readFileSync(new URL('../prompts/decide.md', import.meta.url), 'utf8').trim()
  }
  return cachedSystemPrompt
}

const VERDICT_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'execpolicy_verdict',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'reason'],
      properties: {
        action: { type: 'string', enum: ['allow', 'deny'] },
        reason: { type: 'string', maxLength: 240 },
      },
    },
  },
} as const

export function createDecider(
  cfg: DecideConfig,
  opts?: { apiKey?: () => string; baseUrl?: () => string; prompt?: string },
): Decide {
  const systemPrompt = opts?.prompt ?? defaultSystemPrompt()
  return async (q, signal): Promise<Verdict> => {
    const apiKey = opts?.apiKey?.() ?? process.env.OPENROUTER_API_KEY ?? ''
    if (!apiKey) throw new Error('missing OpenRouter API key')
    const base = (opts?.baseUrl?.() ?? 'https://openrouter.ai').replace(/\/$/, '')
    const res = await fetch(`${base}/api/v1/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        max_tokens: 256,
        provider: { data_collection: 'deny' },
        response_format: VERDICT_SCHEMA,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify({ ruleId: q.ruleId, task: q.task, req: q.req }) },
        ],
      }),
    })
    if (!res.ok) throw new Error(`stage2 HTTP ${res.status}`)
    const data = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty stage2 response')
    const parsed = JSON.parse(content) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid stage2 payload')
    const { action, reason } = parsed
    if ((action !== 'allow' && action !== 'deny') || typeof reason !== 'string' || !reason.trim()) {
      throw new Error('invalid stage2 verdict fields')
    }
    return { action, reason: scrubText(reason.trim()).text.slice(0, 240) }
  }
}
