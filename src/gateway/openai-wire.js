/**
 * OpenAI Chat Completions wire formatter, validator, and error translator.
 *
 * Contract guarantees (see `docs/GATEWAY_API.md`):
 * - Every SSE chunk of a single request shares the exact same `id` and `created`.
 * - Every non-2xx error response uses standard OpenAI `{ error: { message, type, param, code } }`
 *   and never leaks upstream WorkBuddy `{ code, msg }` payloads or plaintext secrets.
 * - Supports streaming (`stream: true`), non-streaming (`stream: false`),
 *   `reasoning_content`, and `tool_calls`.
 */

import { randomUUID } from 'node:crypto'

import { redactSecrets } from '#core/logger'

/**
 * Generate per-request completion metadata shared across every SSE chunk.
 *
 * @param {string} model
 * @param {number} [nowMs]
 * @returns {{ id: string, created: number, model: string }}
 */
export function createCompletionMeta(model, nowMs = Date.now()) {
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    created: Math.floor(nowMs / 1000),
    model: String(model ?? '')
  }
}

/**
 * Construct a standard OpenAI error response descriptor.
 *
 * @param {number} status
 * @param {string} message
 * @param {string} type
 * @param {string} code
 * @param {string | null} [param]
 * @returns {{ status: number, body: { error: { message: string, type: string, param: string | null, code: string } } }}
 */
export function openAiError(status, message, type, code, param = null) {
  return {
    status,
    body: {
      error: {
        message: redactSecrets(String(message || 'Request failed')),
        type,
        param,
        code
      }
    }
  }
}

/**
 * Map a normalized platform/router error classification into HTTP status +
 * OpenAI error payload.
 *
 * @param {{ code?: string, message?: string, status?: number }} classified
 * @returns {{ status: number, body: { error: { message: string, type: string, param: string | null, code: string } } }}
 */
export function mapClassifiedErrorToOpenAi(classified) {
  const code = typeof classified?.code === 'string' ? classified.code : 'SERVER'
  const message = typeof classified?.message === 'string' && classified.message.length > 0
    ? classified.message
    : 'Upstream request failed'

  switch (code) {
    case 'QUOTA':
      return openAiError(429, message, 'insufficient_quota', 'insufficient_quota')
    case 'RATE_WINDOW_EXCEEDED':
    case 'RATE_LIMIT':
      return openAiError(429, message, 'rate_limit_error', 'rate_limit_exceeded')
    case 'MODEL_NOT_FOUND':
      return openAiError(404, message, 'invalid_request_error', 'model_not_found', 'model')
    case 'MODEL_DENIED':
      return openAiError(403, message, 'permission_error', 'model_not_permitted', 'model')
    case 'CONTEXT_WINDOW_EXCEEDED':
      return openAiError(400, message, 'invalid_request_error', 'context_length_exceeded', 'messages')
    case 'INVALID_REQUEST':
      return openAiError(400, message, 'invalid_request_error', 'invalid_request_error')
    case 'MISSING_CREDENTIAL':
    case 'NO_AVAILABLE_ACCOUNT':
      return openAiError(503, message, 'service_unavailable_error', 'no_available_account')
    case 'TRANSPORT':
      return openAiError(502, message, 'server_error', 'upstream_transport_error')
    case 'AUTH':
    case 'SERVER':
    case 'EMPTY_RESPONSE':
    default:
      return openAiError(502, message, 'server_error', 'upstream_error')
  }
}

/**
 * Validate and normalize a `POST /v1/chat/completions` JSON body.
 *
 * @param {unknown} body
 * @returns {{ ok: true, request: object } | { ok: false, error: ReturnType<typeof openAiError> }}
 */
export function validateChatRequest(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return {
      ok: false,
      error: openAiError(400, 'Request body must be a JSON object', 'invalid_request_error', 'invalid_request_error')
    }
  }

  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model.length === 0) {
    return {
      ok: false,
      error: openAiError(400, 'Missing required field: model', 'invalid_request_error', 'invalid_request_error', 'model')
    }
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return {
      ok: false,
      error: openAiError(400, 'Field "messages" must be a non-empty array', 'invalid_request_error', 'invalid_request_error', 'messages')
    }
  }

  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return {
      ok: false,
      error: openAiError(400, 'Field "stream" must be a boolean', 'invalid_request_error', 'invalid_request_error', 'stream')
    }
  }

  if (body.temperature !== undefined && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature))) {
    return {
      ok: false,
      error: openAiError(400, 'Field "temperature" must be a finite number', 'invalid_request_error', 'invalid_request_error', 'temperature')
    }
  }

  const rawMaxTokens = body.max_tokens ?? body.maxTokens
  if (rawMaxTokens !== undefined && (!Number.isInteger(rawMaxTokens) || rawMaxTokens <= 0)) {
    return {
      ok: false,
      error: openAiError(400, 'Field "max_tokens" must be a positive integer', 'invalid_request_error', 'invalid_request_error', 'max_tokens')
    }
  }

  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    return {
      ok: false,
      error: openAiError(400, 'Field "tools" must be an array', 'invalid_request_error', 'invalid_request_error', 'tools')
    }
  }

  const request = {
    model,
    messages: body.messages,
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
    ...(typeof body.system === 'string' ? { system: body.system } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(rawMaxTokens !== undefined ? { maxTokens: rawMaxTokens } : {}),
    ...(body.stop !== undefined ? { stop: body.stop } : {}),
    ...(body.tools !== undefined ? { tools: body.tools } : {}),
    ...(typeof (body.reasoning_effort ?? body.reasoningEffort) === 'string'
      ? { reasoningEffort: body.reasoning_effort ?? body.reasoningEffort }
      : {})
  }

  return { ok: true, request }
}

/**
 * Map internal `finish.reason.kind` to OpenAI `finish_reason`.
 *
 * @param {string | undefined} kind
 * @param {boolean} [hasToolCalls]
 * @returns {'stop' | 'length' | 'tool_calls' | 'content_filter'}
 */
export function mapFinishReason(kind, hasToolCalls = false) {
  if (kind === 'tool-calls') return 'tool_calls'
  if (kind === 'max-tokens') return 'length'
  if (kind === 'content-filter' || kind === 'refusal') return 'content_filter'
  if (hasToolCalls) return 'tool_calls'
  return 'stop'
}

/**
 * Convert internal usage object into OpenAI `usage` shape.
 *
 * @param {object | undefined} usage
 * @returns {object | undefined}
 */
export function formatOpenAiUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const cached = typeof usage.cacheReadTokens === 'number' && usage.cacheReadTokens > 0 ? usage.cacheReadTokens : 0
  const input = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const promptTokens = input + cached
  const completionTokens = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
  const reasoningTokens = typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0 ? usage.reasoningTokens : 0

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoningTokens > 0 ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {})
  }
}

/**
 * Format one OpenAI SSE `data: ...` frame carrying consistent `id` and `created`.
 *
 * @param {{ id: string, created: number, model: string }} meta
 * @param {object} frame
 * @param {object} [frame.delta]
 * @param {string | null} [frame.finishReason]
 * @param {object} [frame.usage]
 * @param {boolean} [frame.usageOnly]
 * @returns {string}
 */
export function formatSseChunk(meta, frame = {}) {
  const payload = {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: frame.usageOnly === true
      ? []
      : [
          {
            index: 0,
            delta: frame.delta ?? {},
            finish_reason: frame.finishReason ?? null
          }
        ]
  }
  if (frame.usage !== undefined) {
    payload.usage = frame.usage
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

export const SSE_DONE_FRAME = 'data: [DONE]\n\n'

/**
 * Format an aggregated non-streaming OpenAI `chat.completion` JSON payload.
 *
 * @param {{ id: string, created: number, model: string }} meta
 * @param {{ content: string, reasoning?: string, toolCalls?: Array<object>, finishKind?: string, usage?: object }} aggregated
 * @returns {object}
 */
export function formatNonStreamCompletion(meta, aggregated) {
  const toolCalls = Array.isArray(aggregated.toolCalls) ? aggregated.toolCalls : []
  const hasTools = toolCalls.length > 0
  const content = typeof aggregated.content === 'string' ? aggregated.content : ''
  const message = {
    role: 'assistant',
    content: content.length === 0 && hasTools ? null : content,
    ...(typeof aggregated.reasoning === 'string' && aggregated.reasoning.length > 0
      ? { reasoning_content: aggregated.reasoning }
      : {}),
    ...(hasTools ? { tool_calls: toolCalls } : {})
  }

  const formattedUsage = formatOpenAiUsage(aggregated.usage)

  return {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model: meta.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(aggregated.finishKind, hasTools)
      }
    ],
    ...(formattedUsage ? { usage: formattedUsage } : {})
  }
}
