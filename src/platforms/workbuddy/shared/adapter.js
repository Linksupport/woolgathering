/**
 * WorkBuddy OpenAI-compatible SSE LLM adapter.
 *
 * Pure protocol adapter with zero DSH harness coupling:
 * - normalizes standard OpenAI messages via `#platforms/workbuddy/shared/sse/openai-input`
 * - enforces WorkBuddy semantic headers, primary/fallback `chatRoutes()`,
 *   `11128` session rotation without mutating caller-isolated `this.sessionId`,
 *   and `401/403` forced token renewal (skipping `11158` / `11102` / `11128`)
 * - classifies upstream errors in strict 429 order with `6004` `resetAt` parsing
 *   and `11102` pure (`MODEL_NOT_FOUND`/`dead`) vs permission (`MODEL_DENIED`/`denied`) split
 */

import { createHash, randomUUID } from 'node:crypto'

import { createLogger } from '#core/logger'
import { readAvailability, writeAvailability } from '#platforms/workbuddy/shared/catalog/availability'
import { fetchModelEntries } from '#platforms/workbuddy/shared/catalog/catalog'
import { readCatalogCache, writeCatalogCache } from '#platforms/workbuddy/shared/catalog/catalog-cache'
import { isEnabled, readPrefs } from '#platforms/workbuddy/shared/catalog/model-prefs'
import { applyOfficialList, readOfficialList } from '#platforms/workbuddy/shared/catalog/official-list'
import { classifyEnding } from '#platforms/workbuddy/shared/sse/endings'
import { normalizeOpenAiMessages, sanitizeSystem } from '#platforms/workbuddy/shared/sse/openai-input'
import { RECOVERY_ROUNDS, continuationMessages, mergeUsage, shiftChunk } from '#platforms/workbuddy/shared/sse/recovery'
import { SSE_DONE, readSse } from '#platforms/workbuddy/shared/sse/sse'
import { freshToken, refreshAccount, resolveAccountId } from './auth.js'

export const CATALOG_TTL_MS = 10 * 60_000

const RESET_TIME_RE = /((?:19|20)[0-9]{2}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z| ?(?:UTC|GMT)(?:[+-][0-9]{1,2}(?::?[0-9]{2})?)?| ?[+-][0-9]{1,2}(?::?[0-9]{2})?)?)/i
const RESET_AT_RE = /reset at ([0-9T:.+\-Z ]+(?:(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?)?)/i

const effortName = (id) => id.charAt(0).toUpperCase() + id.slice(1)

function positiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function hasUsableToolName(name) {
  return typeof name === 'string' && name.trim().length > 0
}

function normalizeToolArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0) return '{}'
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? trimmed : '{}'
  } catch {
    return '{}'
  }
}

function isTruncatedArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0) return false
  try {
    JSON.parse(trimmed)
    return false
  } catch {
    return true
  }
}

function normalizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const fn = tool.type === 'function' && typeof tool.function === 'object' && tool.function !== null
      ? tool.function
      : tool
    if (!hasUsableToolName(fn.name)) continue
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {})
      }
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Chat routes in preference order: dedicated chat gateway first, web host as fallback
 * when `config.chatEndpoint` differs from `config.endpoint`.
 *
 * @param {object} config
 * @returns {Array<object>}
 */
export function chatRoutes(config) {
  if (Array.isArray(config?.chatRoutes) && config.chatRoutes.length > 0) {
    return config.chatRoutes
  }
  const primary = {
    endpoint: config?.chatEndpoint ?? config?.endpoint,
    apiDomain: config?.chatApiDomain ?? config?.apiDomain ?? '',
    productCode: config?.productCode ?? 'workbuddy',
    ideName: config?.ideName ?? 'WorkBuddy',
    ideVersion: config?.version ?? config?.ideVersion ?? '5.5.2',
    userAgent: config?.userAgent ?? ''
  }
  if (!config?.chatEndpoint || config.chatEndpoint === config.endpoint) {
    return [primary]
  }
  return [
    primary,
    {
      endpoint: config.endpoint,
      apiDomain: config.apiDomain ?? '',
      productCode: config?.productCode ?? 'workbuddy',
      ideName: config?.ideName ?? 'WorkBuddy',
      ideVersion: config?.version ?? config?.ideVersion ?? '5.5.2',
      userAgent: config?.userAgent ?? ''
    }
  ]
}

/**
 * Construct a normalized `LlmError` preserving `code`, `status`, `resetAt`,
 * and `failure` metadata.
 *
 * @param {string} message
 * @param {string} code
 * @param {object} [extra]
 * @returns {Error}
 */
export function llmError(message, code, extra = {}) {
  const error = new Error(message)
  error.name = 'LlmError'
  error.code = code
  Object.assign(error, extra)
  error.failure = {
    message,
    code,
    ...(extra.status === undefined ? {} : { status: extra.status }),
    ...(extra.resetAt === undefined ? {} : { resetAt: extra.resetAt })
  }
  return error
}

function errorDetail(body) {
  const text = typeof body === 'string' ? body : ''
  try {
    const data = JSON.parse(text)
    const localized = typeof data?.displayMsg?.zh === 'string' ? data.displayMsg.zh : undefined
    const parts = [
      localized,
      typeof data?.error?.message === 'string' ? data.error.message : undefined,
      typeof data?.msg === 'string' ? data.msg : undefined,
      typeof data?.message === 'string' ? data.message : undefined
    ].filter((value) => value !== undefined)
    if (parts.length > 0) return parts.join(' ')
  } catch {
    // fall through to raw body slice
  }
  return text.slice(0, 400)
}

function extractResetString(body) {
  if (typeof body !== 'string' || body.length === 0) return undefined
  const direct = RESET_TIME_RE.exec(body)?.[1]?.trim()
  if (direct && direct.length > 0) return direct
  const fallback = RESET_AT_RE.exec(body)?.[1]?.trim()
  return fallback && fallback.length > 0 ? fallback : undefined
}

function normalizeResetDateString(raw) {
  let text = raw.trim()
  if (text.length === 0) return ''
  text = text.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
  text = text.replace(/\s*(?:UTC|GMT)\s*$/i, 'Z')
  text = text.replace(
    /\s*(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?\s*$/i,
    (_, sign, hh, mm) => `${sign}${hh.padStart(2, '0')}:${(mm ?? '00').padStart(2, '0')}`
  )
  text = text.replace(/\s+Z$/i, 'Z')
  return text
}

/**
 * Parse a WorkBuddy reset timestamp string (e.g. `"2026-10-24 09:54:53 UTC+8"`,
 * `"2026-10-24 09:54:53 GMT+08:00"`, `"2026-10-24T09:54:53Z"`) or extract it from
 * an upstream response body into epoch milliseconds.
 *
 * @param {string | undefined} resetStr
 * @param {string} [body]
 * @returns {number | undefined}
 */
export function parseResetAt(resetStr, body) {
  const candidate = typeof resetStr === 'string' && resetStr.trim().length > 0
    ? resetStr.trim()
    : extractResetString(body)
  if (!candidate) return undefined
  const normalized = normalizeResetDateString(candidate)
  if (!normalized) return undefined
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function isUnapprovedChannel(body) {
  const text = typeof body === 'string' ? body : ''
  return /unapproved channel/i.test(text) || /Illegal API invocation/i.test(text)
}

function isModelEntitlementOrChannelError(body) {
  const text = typeof body === 'string' ? body : ''
  return /11158|is not allowed for user type/i.test(text)
    || /11102|service info not found/i.test(text)
    || isUnapprovedChannel(text)
}

export function httpErrorCode(status, body) {
  const text = typeof body === 'string' ? body : ''
  if (/11158|is not allowed for user type/i.test(text)) return 'MODEL_DENIED'
  if (/11102/i.test(text) && /authorized users|not authorized|unauthorized/i.test(text)) return 'MODEL_DENIED'
  if (/11102|service info not found/i.test(text)) return 'MODEL_NOT_FOUND'
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 && isUnapprovedChannel(text)) return 'BLOCKED'
  if (status === 400 && /context|too long|prompt is too long/i.test(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

function queueNotice(body) {
  let parsed
  try {
    parsed = JSON.parse(typeof body === 'string' ? body : '')
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const message = typeof parsed.msg === 'string' ? parsed.msg : ''
  if (parsed.code !== 6020 && !message.startsWith('queue.waiting')) return undefined
  const data = typeof parsed.data === 'object' && parsed.data !== null ? parsed.data : {}
  return {
    position: typeof data.queue_position === 'number' ? data.queue_position : undefined
  }
}

/**
 * Classify a non-2xx upstream response into a typed `LlmError`.
 *
 * Strict 429 evaluation order (Red Line 6):
 * 1. `6020` / `queue.waiting` -> `RATE_LIMIT`
 * 2. `模型繁忙` / `模型正忙` / `model busy` -> `RATE_LIMIT`
 * 3. `14018` / `credits exhausted` / `insufficient_quota` -> `QUOTA`
 * 4. `6004` / `exceeds frequency limit` / `usage exceeds` / `超出频率限制` / `频率限制` / `reset at` -> `RATE_WINDOW_EXCEEDED` (with `resetAt` ms timestamp)
 * 5. Fallback `httpErrorCode(status, body)`
 *
 * @param {string} provider
 * @param {number} status
 * @param {string} body
 * @returns {Error}
 */
export function requestFailure(provider, status, body) {
  const text = typeof body === 'string' ? body : ''
  const queue = queueNotice(text)
  if (queue !== undefined) {
    const position = queue.position === undefined ? '' : `（队列第 ${queue.position} 位）`
    return llmError(`${provider}: 模型排队中${position}，将自动重试`, 'RATE_LIMIT', { status })
  }
  if (/模型繁忙|模型正忙|model (?:is )?(?:currently )?busy/i.test(text)) {
    return llmError(`${provider}: 模型繁忙，将自动重试（不是插件或网络问题）；上游原文：${errorDetail(text).slice(0, 200)}`, 'RATE_LIMIT', { status })
  }
  if (/14018|credits exhausted|insufficient_quota/i.test(text)) {
    return llmError(`${provider}: 积分已用尽，请到上游充值后再试（不是插件或网络问题）；上游原文：${errorDetail(text).slice(0, 200)}`, 'QUOTA', { status })
  }
  if (/6004|exceeds frequency limit|usage exceeds|超出频率限制|频率限制|reset at/i.test(text)) {
    const reset = extractResetString(text)
    const resetAt = parseResetAt(reset, text)
    const parts = [`${provider}: 用量频率超限（账号配额，不是插件或网络问题）`]
    if (reset !== undefined && reset.length > 0) parts.push(`额度将于 ${reset} 重置`)
    if (/switch to the other models?|切换其他模型/i.test(text)) parts.push('期间可以换用其它模型')
    parts.push(`上游原文：${errorDetail(text).slice(0, 200)}`)
    return llmError(parts.join('；'), 'RATE_WINDOW_EXCEEDED', {
      status,
      ...(resetAt === undefined ? {} : { resetAt })
    })
  }
  return llmError(`${provider}: ${errorDetail(text)}`, httpErrorCode(status, text), { status })
}

function describeCut({ receivedBytes, startedAt, lastDataAt, lastDelta }) {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  const silence = ((Date.now() - lastDataAt) / 1000).toFixed(1)
  const size = receivedBytes < 1024 ? `${receivedBytes} B` : `${(receivedBytes / 1024).toFixed(1)} kB`
  return `收到 ${size}，用时 ${elapsed}s，最后一段数据在 ${silence}s 前，中断时正在输出${lastDelta}`
}

export class WorkBuddyAdapter {
  /**
   * @param {object} config - Platform deployment configuration (`id`, `endpoint`, `apiDomain`, etc.).
   * @param {object} [options]
   * @param {string | { id: string }} [options.account]
   * @param {string} [options.accountId]
   * @param {object} [options.logger]
   * @param {string} [options.dataDir]
   * @param {string} [options.sessionId]
   */
  constructor(config, options = {}) {
    this.config = config
    this.platformId = config.id
    this.accountId = resolveAccountId(options.account ?? options.accountId)
    this.logger = options.logger ?? createLogger({ prefix: `[${config.id}]` })
    this.dataDir = options.dataDir
    this.sessionId = options.sessionId || randomUUID().replace(/-/g, '')
    this.catalog = undefined
    this.catalogAt = 0
    this.catalogSource = 'none'
    this.catalogCachedAt = undefined
  }

  dirOptions() {
    return this.dataDir ? { dir: this.dataDir } : {}
  }

  rotateIdentity() {
    this.sessionId = randomUUID().replace(/-/g, '')
  }

  invalidateCatalog() {
    this.catalog = undefined
    this.catalogAt = 0
    this.catalogSource = 'none'
    this.catalogCachedAt = undefined
  }

  async models(options = {}) {
    if (options.refresh === true) {
      this.invalidateCatalog()
    }
    const fresh = this.catalog !== undefined && Date.now() - this.catalogAt < CATALOG_TTL_MS
    if (fresh) return this.catalog

    const dirOpts = this.dirOptions()
    let loaded
    try {
      loaded = await fetchModelEntries(this.config, {
        freshToken: (cfg) => freshToken(this.accountId, cfg, { logger: this.logger }),
        logger: this.logger
      })
    } catch (error) {
      loaded = { entries: [], source: 'none', reasons: [String(error?.message ?? error)] }
    }

    const imported = readOfficialList(this.platformId, this.accountId, dirOpts)
    if (loaded.entries.length > 0) {
      const applied = applyOfficialList(loaded.entries, imported)
      const cached = readCatalogCache(this.platformId, dirOpts)
      if (cached !== undefined) {
        const live = new Set(applied.entries.map((entry) => entry.id))
        const recovered = cached.entries.filter((entry) => !live.has(entry.id))
        if (recovered.length > 0) {
          this.logger.info(`${this.platformId}: 实时目录未列出 ${recovered.length} 个缓存模型，仍按缓存提供（${recovered.map((entry) => entry.id).join('、')}）`)
          this.catalog = applyOfficialList([...applied.entries, ...recovered], imported).entries
        } else {
          this.catalog = applied.entries
        }
      } else {
        this.catalog = applied.entries
      }
      this.catalogSource = loaded.source
      this.catalogCachedAt = undefined
      if (imported !== undefined && applied.added > 0) {
        this.logger.info(`${this.platformId}: 账号名单补入 ${applied.added} 个上游目录没有的模型`)
      }
      const written = writeCatalogCache(this.platformId, loaded.source, loaded.entries, dirOpts)
      if (written.saved && written.added > 0) {
        this.logger.info(`${this.platformId}: 目录缓存追加 ${written.added} 个模型，累计 ${written.total} 个`)
      }
    } else {
      const cached = readCatalogCache(this.platformId, dirOpts)
      if (cached !== undefined) {
        this.catalog = applyOfficialList(cached.entries, imported).entries
        this.catalogSource = 'cache'
        this.catalogCachedAt = cached.savedAt
        this.logger.warn(`${this.platformId}: 两个目录接口都没取到，使用本地缓存（${this.catalog.length} 个可用模型，上次实时读到 ${cached.liveCount} 个 / ${new Date(cached.savedAt).toLocaleString()}，来源 ${cached.source}）— ${loaded.reasons.join('；')}`)
      } else if (imported !== undefined) {
        this.catalog = applyOfficialList([], imported).entries
        this.catalogSource = 'import'
        this.catalogCachedAt = undefined
        this.logger.warn(`${this.platformId}: 取不到目录，只有导入的账号名单（${this.catalog.length} 个）— ${loaded.reasons.join('；')}`)
      } else {
        const token = await freshToken(this.accountId, this.config, { logger: this.logger })
        if (token.length > 0) {
          this.logger.warn(`${this.platformId}: 取不到模型列表，且没有本地缓存 — ${loaded.reasons.join('；')}`)
        }
        this.catalog = []
        this.catalogSource = 'none'
        this.catalogCachedAt = undefined
      }
    }

    this.catalogAt = Date.now()
    return this.catalog
  }

  availability() {
    return readAvailability(this.platformId, this.accountId, this.dirOptions()).models
  }

  rememberUnusable(model, code, rawBodyOrDetail) {
    const text = String(rawBodyOrDetail ?? '')
    const isDenied = code === 'MODEL_DENIED'
      || /11158|is not allowed for user type/i.test(text)
      || (/11102/i.test(text) && /authorized users|not authorized|unauthorized/i.test(text))

    if (isDenied) {
      let detail
      if (/11158|is not allowed for user type/i.test(text)) {
        const type = /user type \[([^\]]{0,40})\]/i.exec(text)?.[1] ?? ''
        detail = `账号无权限（11158${type.length > 0 ? `，用户类型 ${type}` : ''}）`
      } else if (/11102/i.test(text)) {
        const msg = /"msg":"([^"]{0,60})/.exec(text)?.[1] ?? errorDetail(text).slice(0, 60)
        detail = `账号无权限（11102${msg.length > 0 ? ` ${msg}` : ''}）`
      } else {
        detail = '账号无权限（MODEL_DENIED）'
      }
      writeAvailability(
        this.platformId,
        [{ id: model, state: 'denied', detail, at: Date.now() }],
        this.accountId,
        this.dirOptions()
      )
      this.invalidateCatalog()
      return
    }

    if (code === 'MODEL_NOT_FOUND' || /11102|service info not found/i.test(text)) {
      writeAvailability(
        this.platformId,
        [{ id: model, state: 'dead', detail: '模型不存在（11102 service info not found）', at: Date.now() }],
        this.accountId,
        this.dirOptions()
      )
      this.invalidateCatalog()
    }
  }

  async entryOf(model) {
    const catalog = await this.models()
    return catalog.find((entry) => entry.id === model)
  }

  cachedEntryOf(model) {
    if (this.catalog !== undefined) {
      return this.catalog.find((entry) => entry.id === model)
    }
    const dirOpts = this.dirOptions()
    const cached = readCatalogCache(this.platformId, dirOpts)
    const imported = readOfficialList(this.platformId, this.accountId, dirOpts)
    if (cached !== undefined) {
      const applied = applyOfficialList(cached.entries, imported)
      return applied.entries.find((entry) => entry.id === model)
    }
    if (imported !== undefined) {
      return applyOfficialList([], imported).entries.find((entry) => entry.id === model)
    }
    return undefined
  }

  async listModels(options = {}) {
    if (options.refresh === true) {
      this.invalidateCatalog()
    }
    const catalog = await this.models()
    let entries = catalog
    if (options.enabledOnly === true) {
      const prefs = readPrefs(this.platformId, this.dirOptions())
      entries = catalog.filter((entry) => isEnabled(prefs, entry.id))
    }
    return entries.map((entry) => {
      const levels = entry?.efforts === undefined ? [] : Object.keys(entry.efforts)
      return {
        id: entry.id,
        name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
        provider: this.platformId,
        inputModalities: [...(entry.input ?? ['text'])],
        ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
        ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
        ...(entry.credits === undefined ? {} : { credits: entry.credits }),
        ...(entry.descriptionZh === undefined ? {} : { descriptionZh: entry.descriptionZh }),
        ...(entry.descriptionEn === undefined ? {} : { descriptionEn: entry.descriptionEn }),
        ...(entry.promotion === undefined ? {} : { promotion: entry.promotion }),
        ...(Array.isArray(entry.badges) && entry.badges.length > 0 ? { badges: entry.badges } : {}),
        ...(entry.requiredUserType === undefined ? {} : { requiredUserType: entry.requiredUserType }),
        ...(levels.length === 0 ? {} : {
          reasoning: {
            efforts: levels.map((id) => ({ id, name: effortName(id) })),
            ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort })
          }
        }),
        ...(entry.official === undefined ? {} : { official: entry.official })
      }
    })
  }

  async resolveModel(modelId) {
    const entry = await this.entryOf(modelId)
    const levels = entry?.efforts === undefined ? [] : Object.keys(entry.efforts)
    return {
      id: modelId,
      name: typeof entry?.name === 'string' && entry.name.length > 0 ? entry.name : modelId,
      provider: this.platformId,
      inputModalities: [...(entry?.input ?? ['text'])],
      ...(entry?.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
      ...(entry?.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
      ...(levels.length === 0 ? {} : {
        reasoning: {
          efforts: levels.map((id) => ({ id, name: effortName(id) })),
          ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort })
        }
      })
    }
  }

  sanitizeSystem(text) {
    return sanitizeSystem(text)
  }

  buildBody(options, model, entry, sessionId = this.sessionId) {
    const messages = normalizeOpenAiMessages(options.messages, { system: options.system })
    const body = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      prompt_cache_key: sessionId
    }
    const tools = normalizeTools(options.tools)
    if (tools !== undefined) body.tools = tools
    if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
      body.temperature = options.temperature
    }
    if (typeof options.stop === 'string' && options.stop.length > 0) {
      body.stop = options.stop
    } else if (Array.isArray(options.stop) && options.stop.length > 0) {
      body.stop = options.stop
    }
    const maxTokens = positiveInt(options.maxTokens ?? options.max_tokens) ?? entry?.maxTokens
    if (maxTokens !== undefined) body.max_tokens = maxTokens

    const levels = entry?.efforts === undefined ? [] : Object.keys(entry.efforts)
    const requestedEffort = options.reasoningEffort ?? options.reasoning_effort
    const preferred = levels.includes(requestedEffort)
      ? requestedEffort
      : (levels.includes(entry?.defaultEffort) ? entry.defaultEffort : undefined)
    const effort = preferred ?? (levels.includes('high') ? 'high' : levels[0])
    if (effort !== undefined) body.reasoning_effort = effort
    return body
  }

  routes() {
    return chatRoutes(this.config)
  }

  headers(token, route, model, messageId, sessionId = this.sessionId) {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      'X-Domain': route.apiDomain ?? '',
      'X-Product': 'SaaS',
      'X-Product-Code': route.productCode ?? 'workbuddy',
      'X-Agent-Purpose': 'conversation',
      'X-Agent-Intent': 'craft',
      'X-Agent-Runtime': 'local-agent',
      'X-IDE-Name': route.ideName ?? 'WorkBuddy',
      'X-IDE-Type': route.ideName ?? 'WorkBuddy',
      'X-IDE-Version': route.ideVersion ?? '5.5.2',
      ...(typeof route.userAgent === 'string' && route.userAgent.length > 0 ? { 'User-Agent': route.userAgent } : {}),
      'X-Session-ID': sessionId,
      'X-Model-ID': model,
      'X-Conversation-ID': sessionId,
      'X-Conversation-Message-ID': messageId,
      'X-Conversation-Request-ID': messageId,
      'X-Request-ID': messageId
    }
  }

  messageIdFor(options, sessionId = this.sessionId) {
    const messages = options.messages ?? []
    let index = -1
    for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
      if (messages[cursor]?.role === 'user') {
        index = cursor
        break
      }
    }
    const last = index === -1 ? undefined : messages[index]
    const text = typeof last?.content === 'string'
      ? last.content
      : (Array.isArray(last?.content) ? last.content.map((block) => String(block?.text ?? '')).join('') : '')
    return createHash('sha1').update(`${sessionId}:${index}:${messages.length}:${text}`).digest('hex').slice(0, 32)
  }

  async send(token, body, signal, route, model, messageId, sessionId = this.sessionId) {
    try {
      return await fetch(`${route.endpoint}/v2/chat/completions`, {
        method: 'POST',
        headers: this.headers(token, route, model, messageId, sessionId),
        body,
        signal
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw llmError(`${this.platformId}: 传输失败 — ${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error })
    }
  }

  async *stream(options) {
    let messages = options.messages
    let offset = 0
    let totalUsage
    let tools = options.tools

    for (let round = 0; round <= RECOVERY_ROUNDS; round += 1) {
      const attempt = yield* this.streamRound({ ...options, messages, tools }, offset)
      totalUsage = mergeUsage(totalUsage, attempt.usage)
      const recover = round < RECOVERY_ROUNDS && this.recoverable(attempt)
      if (!recover) {
        if (totalUsage !== undefined) yield { type: 'usage', usage: totalUsage }
        if (attempt.finish !== undefined) {
          yield totalUsage !== undefined ? { ...attempt.finish, usage: totalUsage } : attempt.finish
        }
        return
      }
      this.logger.warn(`${this.platformId}: ${options.model} ${attempt.note}，自动续写一次`)
      messages = [...messages, ...continuationMessages(attempt)]
      tools = undefined
      offset = attempt.maxIndex + 1
    }
  }

  recoverable(attempt) {
    if (attempt.aborted) return false
    const kind = attempt.finish?.reason?.kind
    const code = attempt.finish?.reason?.failure?.code
    if (kind === 'error' && code === 'TRANSPORT') return true
    return kind === 'stop'
      && attempt.sawReasoning
      && !attempt.sawText
      && !attempt.sawTool
      && attempt.reasoning.trim().length > 0
  }

  async *streamRound(options, offset) {
    const model = options.model
    const entry = this.cachedEntryOf(model)
    let token = await freshToken(this.accountId, this.config, { logger: this.logger })
    if (token.length === 0) {
      throw llmError(`${this.platformId}: 未登录或缺少凭据`, 'MISSING_CREDENTIAL')
    }
    this.logger?.registerSecret?.(token)

    const hasCustomSession = typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
    let roundSessionId = hasCustomSession ? options.sessionId.trim() : this.sessionId
    const payload = () => JSON.stringify(this.buildBody(options, model, entry, roundSessionId))
    let messageId = this.messageIdFor(options, roundSessionId)
    const routes = this.routes()
    let route = routes[0]
    if (!route?.endpoint) {
      throw llmError(`${this.platformId}: 未配置聊天路由`, 'INVALID_REQUEST')
    }

    let response = await this.send(token, payload(), options.signal, route, model, messageId, roundSessionId)
    let rejection = ''
    if (!response.ok) {
      rejection = await response.text().catch(() => '')

      if (isUnapprovedChannel(rejection)) {
        roundSessionId = randomUUID().replace(/-/g, '')
        if (!hasCustomSession) {
          this.sessionId = roundSessionId
        }
        messageId = this.messageIdFor(options, roundSessionId)
        this.logger.warn(`${this.platformId}: 网关判为未获批渠道，已换会话标识重试一次`)
        response = await this.send(token, payload(), options.signal, route, model, messageId, roundSessionId)
        rejection = response.ok ? '' : await response.text().catch(() => '')
        if (!response.ok && routes[1] !== undefined && isUnapprovedChannel(rejection)) {
          this.logger.warn(`${this.platformId}: 主通道仍被拒，改走 ${routes[1].endpoint}`)
          route = routes[1]
          response = await this.send(token, payload(), options.signal, route, model, messageId, roundSessionId)
          rejection = response.ok ? '' : await response.text().catch(() => '')
        }
      } else if ((response.status === 401 || response.status === 403) && !isModelEntitlementOrChannelError(rejection)) {
        const rotated = await refreshAccount(this.accountId, this.config, { force: true, logger: this.logger })
        if (rotated.refreshed) {
          token = await freshToken(this.accountId, this.config, { logger: this.logger })
          if (token.length > 0) {
            this.logger?.registerSecret?.(token)
            response = await this.send(token, payload(), options.signal, route, model, messageId, roundSessionId)
            rejection = response.ok ? '' : await response.text().catch(() => '')
          }
        }
      }
    }

    if (!response.ok) {
      const failure = requestFailure(this.platformId, response.status, rejection)
      this.rememberUnusable(model, failure.code, rejection)
      throw failure
    }

    const summary = {
      finish: undefined,
      usage: undefined,
      text: '',
      reasoning: '',
      sawText: false,
      sawReasoning: false,
      sawTool: false,
      maxIndex: -1,
      aborted: false,
      note: ''
    }

    for await (const chunk of this.consumeSse(response, options)) {
      if (chunk.type === 'usage') {
        summary.usage = mergeUsage(summary.usage, chunk.usage)
        continue
      }
      if (chunk.type === 'finish') {
        summary.finish = chunk
        continue
      }
      if (chunk.type === 'text-delta') {
        summary.text += chunk.text ?? ''
        if ((chunk.text ?? '').trim() !== '') summary.sawText = true
      }
      if (chunk.type === 'reasoning-delta') {
        summary.reasoning += chunk.text ?? ''
        if ((chunk.text ?? '').trim() !== '') summary.sawReasoning = true
      }
      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') summary.sawTool = true
      if (typeof chunk.index === 'number' && chunk.index > summary.maxIndex) summary.maxIndex = chunk.index
      yield offset === 0 ? chunk : shiftChunk(chunk, offset)
    }

    summary.aborted = options.signal?.aborted === true
    summary.note = summary.finish?.reason?.kind === 'error'
      ? `在 finish_reason/[DONE] 之前中断（${summary.finish.reason.failure?.code ?? 'unknown'}）`
      : '只给出思考没有正文就收尾'
    return summary
  }

  async *consumeSse(response, options) {
    if (response.body === null || response.body === undefined) {
      throw llmError(`${this.platformId}: 响应没有正文`, 'EMPTY_RESPONSE')
    }
    const blocks = []
    let nextIndex = 0
    let finishReason
    const toolCalls = new Map()
    const toolOrder = []
    const toolIds = new Map()
    let streamEnded = false
    const startedAt = Date.now()
    const state = { receivedBytes: 0, lastDataAt: startedAt }
    let lastDelta = '无内容'
    let outputTokens
    let responseId

    const finishChunk = (reason) => ({
      type: 'finish',
      reason,
      response: {
        kind: 'workbuddy',
        version: 1,
        api: 'openai-completions',
        provider: this.platformId,
        model: options.model,
        ...(responseId === undefined ? {} : { responseId }),
        stopReason: finishReason ?? reason.kind,
        ...(outputTokens === undefined ? {} : { outputTokens }),
        blocks: blocks.map((block) => ({ type: block.kind }))
      }
    })

    const textBlock = () => {
      let block = blocks.find((candidate) => candidate.kind === 'text')
      if (block === undefined) {
        block = { index: nextIndex++, kind: 'text', text: '' }
        blocks.push(block)
      }
      return block
    }

    const reasoningBlock = () => {
      let block = blocks.find((candidate) => candidate.kind === 'reasoning')
      if (block === undefined) {
        block = { index: nextIndex++, kind: 'reasoning', text: '' }
        blocks.push(block)
      }
      return block
    }

    try {
      for await (const payload of readSse(response, state)) {
        if (payload === SSE_DONE) {
          streamEnded = true
          break
        }
        let data
        try {
          data = JSON.parse(payload)
        } catch {
          continue
        }
        if (data.choices === undefined && typeof data.code === 'number' && data.code !== 0) {
          throw llmError(`${this.platformId}: code=${data.code} ${errorDetail(payload)}`, 'INVALID_REQUEST')
        }
        if (data.error !== undefined) {
          throw llmError(`${this.platformId}: ${data.error?.message ?? '未知错误'}`, 'SERVER')
        }
        const choice = data.choices?.[0]
        const delta = choice?.delta
        if (responseId === undefined && typeof data.id === 'string' && data.id.length > 0) responseId = data.id
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0) finishReason = choice.finish_reason

        if (typeof delta?.content === 'string' && delta.content.length > 0) {
          const block = textBlock()
          if (block.text.length === 0) yield { type: 'block-start', index: block.index, blockType: 'text' }
          block.text += delta.content
          lastDelta = '正文'
          yield { type: 'text-delta', index: block.index, text: delta.content }
        }
        if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
          const block = reasoningBlock()
          if (block.text.length === 0) yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          block.text += delta.reasoning_content
          lastDelta = '思考'
          yield { type: 'reasoning-delta', index: block.index, text: delta.reasoning_content }
        }
        for (const call of delta?.tool_calls ?? []) {
          const wireIndex = call.index ?? 0
          if (typeof call.id === 'string' && call.id.length > 0) toolIds.set(wireIndex, call.id)
          const callId = toolIds.get(wireIndex) ?? `call_${wireIndex}`
          let block = toolCalls.get(wireIndex)
          if (block === undefined) {
            block = { index: nextIndex++, text: '', callId, announced: false, name: undefined }
            toolCalls.set(wireIndex, block)
          }
          block.callId = callId
          if (typeof call.function?.name === 'string' && call.function.name.length > 0) block.name = call.function.name
          lastDelta = '工具调用'
          const fragment = call.function?.arguments ?? ''
          block.text += fragment
          if (!block.announced) {
            if (!hasUsableToolName(block.name)) continue
            block.announced = true
            toolOrder.push(block.index)
          }
        }
        if (data.usage !== undefined && data.usage !== null) {
          const promptTokens = data.usage.prompt_tokens ?? 0
          const cachedTokens = data.usage.prompt_tokens_details?.cached_tokens ?? data.usage.prompt_cache_hit_tokens ?? 0
          const reasoningTokens = data.usage.completion_tokens_details?.reasoning_tokens
          outputTokens = data.usage.completion_tokens ?? 0
          yield {
            type: 'usage',
            usage: {
              inputTokens: cachedTokens > 0 ? promptTokens - cachedTokens : promptTokens,
              outputTokens: data.usage.completion_tokens ?? 0,
              ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
              ...(typeof reasoningTokens === 'number' && reasoningTokens > 0 ? { reasoningTokens } : {})
            }
          }
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const detail = describeCut({ receivedBytes: state.receivedBytes, startedAt, lastDataAt: state.lastDataAt, lastDelta })
      this.logger.warn(`${this.platformId}: ${options.model} 的响应在网络层中断（${detail}；${error instanceof Error ? error.message : String(error)}），按传输错误上报，可自动重试`)
      yield finishChunk({
        kind: 'error',
        failure: {
          message: `${this.platformId}: 响应流在网络层中断（${detail}；可重试的传输错误）`,
          code: 'TRANSPORT'
        }
      })
      return
    }

    let blockCount = 0
    for (const index of toolOrder) {
      const block = [...toolCalls.values()].find((candidate) => candidate.index === index)
      if (block === undefined || !hasUsableToolName(block.name)) continue
      if (isTruncatedArguments(block.text)) continue
      blockCount += 1
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: block.callId, name: block.name, argumentsDelta: block.text }
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: block.callId,
          name: block.name,
          arguments: normalizeToolArguments(block.text)
        }
      }
    }
    const prose = blocks.find((block) => block.kind === 'text')
    if (prose !== undefined) {
      blockCount += 1
      yield { type: 'block-end', index: prose.index, block: { type: 'text', text: prose.text } }
    }
    const reasoning = blocks.find((block) => block.kind === 'reasoning')
    if (reasoning !== undefined && reasoning.text.trim().length > 0) {
      blockCount += 1
      yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } }
    }

    const argsTruncated = [...toolCalls.values()].some((block) => isTruncatedArguments(block.text))
    const orphanCalls = [...toolCalls.values()].filter((block) => !hasUsableToolName(block.name) && block.text.trim().length > 0)
    const ending = classifyEnding({
      streamEnded,
      finishReason,
      argsTruncated,
      orphanCalls: orphanCalls.length,
      blockCount,
      hasTools: toolOrder.length > 0
    }, this.platformId)

    if (ending.note === 'cut' || ending.note === 'args-cut') {
      const detail = describeCut({ receivedBytes: state.receivedBytes, startedAt, lastDataAt: state.lastDataAt, lastDelta })
      const what = ending.note === 'cut' ? '的响应在 finish_reason/[DONE] 之前中断' : '的工具调用参数在传输中被截断'
      this.logger.warn(`${this.platformId}: ${options.model} ${what}（${detail}），按传输错误上报，可自动重试`)
      ending.failure.message = `${ending.failure.message}（${detail}；可重试的传输错误）`
    } else if (orphanCalls.length > 0) {
      this.logger.warn(`${this.platformId}: ${options.model} 收到 ${orphanCalls.length} 个工具调用分片但始终没有工具名（finish_reason=${finishReason ?? '(无)'}），按传输错误上报，可自动重试`)
    } else if (ending.note === 'args-budget') {
      this.logger.warn(`${this.platformId}: ${options.model} 的工具调用参数被输出上限截断，本步按 max-tokens 上报`)
    } else if (ending.kind === 'error' && ending.failure.code === 'INVALID_REQUEST') {
      this.logger.warn(`${this.platformId}: ${options.model} 的上游拒绝/过滤了本次回答（finish_reason=${finishReason}），不重试`)
    } else if (ending.note === 'budget' || ending.note === 'empty-budget') {
      this.logger.warn(`${this.platformId}: ${options.model} 的输出达到上限，本步被截断（输出 ${outputTokens ?? '未知'} tokens）`)
    } else if (ending.note === 'done-without-reason') {
      this.logger.warn(`${this.platformId}: ${options.model} 的响应以 [DONE] 收尾但没有 finish_reason，按 stop 处理（输出 ${outputTokens ?? '未知'} tokens）`)
    } else if (ending.kind === 'stop' && finishReason !== undefined && !['stop', 'end_turn', 'stop_sequence'].includes(finishReason)) {
      this.logger.warn(`${this.platformId}: ${options.model} 返回了未识别的 finish_reason=${finishReason}，按 stop 处理`)
    }

    yield finishChunk(ending)
  }
}
