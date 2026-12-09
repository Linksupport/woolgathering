/**
 * OpenAI-compatible HTTP gateway server using native `node:http`.
 *
 * Security & reliability invariants:
 * - Enforces loopback-only bind (`127.0.0.1` / `::1` / `localhost`) by default
 *   (Red Line 2); refuses `0.0.0.0` unless explicitly overridden.
 * - Delays SSE `200 text/event-stream` header flushing until the first
 *   deliverable chunk arrives, so pre-stream failures (`QUOTA`, `6004`, `404`)
 *   return clean non-2xx OpenAI JSON error bodies instead of broken 200 streams.
 * - Supports optional `extraHandler(req, res, url)` so Stage 4 Web UI & Admin API
 *   share the exact same single port (`127.0.0.1:3399`).
 */

import http from 'node:http'

import { createLogger, redactSecrets } from '#core/logger'
import { readSettings as defaultReadSettings, verifyApiKey as defaultVerifyApiKey } from '#core/storage/settings'

import { authenticateGatewayRequest, createKeyRateLimiter } from './auth.js'
import {
  SSE_DONE_FRAME,
  createCompletionMeta,
  formatNonStreamCompletion,
  formatOpenAiUsage,
  formatSseChunk,
  mapClassifiedErrorToOpenAi,
  mapFinishReason,
  openAiError,
  validateChatRequest
} from './openai-wire.js'
import { DEFAULT_RETRY_DELAYS_MS, executeChatStream, listMergedModels } from './router.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v)
  }
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > maxBytes) {
      return {
        ok: false,
        error: openAiError(413, `Request body exceeds ${maxBytes} bytes`, 'invalid_request_error', 'request_too_large')
      }
    }
    chunks.push(chunk)
  }
  if (size === 0) {
    return {
      ok: false,
      error: openAiError(400, 'Empty request body', 'invalid_request_error', 'invalid_request_error')
    }
  }
  try {
    return { ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return {
      ok: false,
      error: openAiError(400, 'Invalid JSON body', 'invalid_request_error', 'invalid_json')
    }
  }
}

function summarizePoolForHealth(pool) {
  const snap = pool.snapshot()
  const groups = {}
  for (const [key, group] of Object.entries(snap.groups)) {
    groups[key] = {
      platform: group.platform,
      unit: group.unit,
      total: group.total,
      readyCount: group.readyCount,
      accountCount: group.accountCount
    }
  }
  return {
    updatedAt: snap.updatedAt,
    autoSwitch: snap.autoSwitch,
    groups
  }
}

/**
 * Create a standalone OpenAI-compatible HTTP gateway server.
 *
 * @param {object} options
 * @param {import('#core/pool/credit-pool').CreditPool} options.pool
 * @param {(platformId: string) => object | undefined} options.getPlatform
 * @param {() => Array<object>} options.listPlatforms
 * @param {() => object} [options.readSettings]
 * @param {(key: string) => object | undefined} [options.verifyApiKey]
 * @param {string} [options.bindHost]
 * @param {number} [options.port]
 * @param {boolean} [options.allowNonLoopback]
 * @param {number[]} [options.retryDelaysMs]
 * @param {object} [options.logger]
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean> | boolean} [options.extraHandler]
 */
export function createGatewayServer(options) {
  if (!options?.pool) throw new TypeError('createGatewayServer requires options.pool')
  if (typeof options.getPlatform !== 'function') throw new TypeError('createGatewayServer requires options.getPlatform')
  if (typeof options.listPlatforms !== 'function') throw new TypeError('createGatewayServer requires options.listPlatforms')

  const readSettings = typeof options.readSettings === 'function' ? options.readSettings : defaultReadSettings
  const verifyApiKey = typeof options.verifyApiKey === 'function' ? options.verifyApiKey : defaultVerifyApiKey
  const logger = options.logger ?? createLogger({ prefix: '[woolgathering:gateway]' })
  const rateLimiter = createKeyRateLimiter()
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS
  const startedAt = Date.now()

  const settings = readSettings()
  const bindHost = typeof options.bindHost === 'string' && options.bindHost.trim().length > 0
    ? options.bindHost.trim()
    : (settings.server?.bindHost || '127.0.0.1')
  const port = typeof options.port === 'number' && Number.isInteger(options.port) && options.port >= 0
    ? options.port
    : (settings.server?.port ?? 3399)

  if (options.allowNonLoopback !== true && !LOOPBACK_HOSTS.has(bindHost)) {
    throw new Error(`Refusing non-loopback bindHost "${bindHost}" (Red Line 2: gateway must bind 127.0.0.1/localhost)`)
  }

  const handleChatCompletions = async (req, res, keyRecord) => {
    const bodyRes = await readJsonBody(req)
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.error.status, bodyRes.error.body)
      return
    }

    const validated = validateChatRequest(bodyRes.data)
    if (!validated.ok) {
      sendJson(res, validated.error.status, validated.error.body)
      return
    }

    const chatReq = validated.request
    const meta = createCompletionMeta(chatReq.model)

    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new Error('Client disconnected'))
    }
    res.on('close', onClose)

    try {
      const streamIter = executeChatStream({
        pool: options.pool,
        getPlatform: options.getPlatform,
        listPlatforms: options.listPlatforms,
        request: chatReq,
        apiKeyId: keyRecord.id,
        signal: controller.signal,
        logger,
        retryDelaysMs
      })

      if (!chatReq.stream) {
        let content = ''
        let reasoning = ''
        const toolCalls = []
        let usage
        let finishKind

        for await (const chunk of streamIter) {
          if (chunk.type === 'text-delta') {
            content += chunk.text ?? ''
          } else if (chunk.type === 'reasoning-delta') {
            reasoning += chunk.text ?? ''
          } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
            toolCalls.push({
              id: chunk.block.id,
              type: 'function',
              function: {
                name: chunk.block.name,
                arguments: chunk.block.arguments
              }
            })
          } else if (chunk.type === 'usage') {
            usage = chunk.usage
          } else if (chunk.type === 'finish') {
            finishKind = chunk.reason?.kind
          }
        }

        const payload = formatNonStreamCompletion(meta, {
          content,
          reasoning,
          toolCalls,
          finishKind,
          usage
        })
        sendJson(res, 200, payload)
        return
      }

      // Streaming SSE: delay header flush until first chunk arrives so pre-stream
      // failures still answer with clean non-2xx OpenAI JSON error bodies.
      let headersFlushed = false
      let roleSent = false
      let toolIndex = 0
      let sawToolCalls = false
      let lastUsage
      let finishKind

      const ensureSseHeaders = () => {
        if (headersFlushed) return
        headersFlushed = true
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache, no-transform')
        res.setHeader('connection', 'keep-alive')
        res.setHeader('x-accel-buffering', 'no')
      }

      const writeDelta = (delta) => {
        ensureSseHeaders()
        const payloadDelta = roleSent ? delta : { role: 'assistant', ...delta }
        roleSent = true
        res.write(formatSseChunk(meta, { delta: payloadDelta, finishReason: null }))
      }

      for await (const chunk of streamIter) {
        if (controller.signal.aborted || res.writableEnded) break

        if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
          writeDelta({ content: chunk.text })
        } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
          writeDelta({ reasoning_content: chunk.text })
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
          sawToolCalls = true
          writeDelta({
            tool_calls: [
              {
                index: toolIndex,
                id: chunk.block.id,
                type: 'function',
                function: {
                  name: chunk.block.name,
                  arguments: chunk.block.arguments
                }
              }
            ]
          })
          toolIndex += 1
        } else if (chunk.type === 'usage') {
          lastUsage = chunk.usage
        } else if (chunk.type === 'finish') {
          finishKind = chunk.reason?.kind
        }
      }

      if (!res.writableEnded && !controller.signal.aborted) {
        ensureSseHeaders()
        if (!roleSent) {
          res.write(formatSseChunk(meta, { delta: { role: 'assistant', content: '' }, finishReason: null }))
          roleSent = true
        }
        res.write(formatSseChunk(meta, {
          delta: {},
          finishReason: mapFinishReason(finishKind, sawToolCalls)
        }))
        if (chatReq.includeUsage && lastUsage) {
          res.write(formatSseChunk(meta, {
            usageOnly: true,
            usage: formatOpenAiUsage(lastUsage)
          }))
        }
        res.write(SSE_DONE_FRAME)
        res.end()
      }
    } catch (error) {
      const classified = error?.classified ?? {
        code: typeof error?.code === 'string' ? error.code : 'SERVER',
        message: error instanceof Error ? error.message : String(error)
      }
      const mapped = mapClassifiedErrorToOpenAi(classified)
      if (!res.headersSent) {
        sendJson(res, mapped.status, mapped.body)
      } else if (!res.writableEnded) {
        // Mid-stream failure after SSE headers already sent: emit OpenAI error frame and terminate.
        res.write(`data: ${JSON.stringify(mapped.body)}\n\n`)
        res.write(SSE_DONE_FRAME)
        res.end()
      }
    } finally {
      res.off('close', onClose)
    }
  }

  const requestHandler = async (req, res) => {
    const method = req.method ?? 'GET'
    const url = new URL(String(req.url ?? '/'), `http://${bindHost}`)
    const pathname = url.pathname

    try {
      if (pathname === '/health') {
        if (method !== 'GET') {
          const err = openAiError(405, `Method ${method} not allowed on /health`, 'invalid_request_error', 'method_not_allowed')
          sendJson(res, err.status, err.body)
          return
        }
        sendJson(res, 200, {
          status: 'ok',
          service: 'woolgathering',
          time: new Date().toISOString(),
          uptimeSec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
          pool: summarizePoolForHealth(options.pool)
        })
        return
      }

      if (pathname === '/v1/models' || pathname === '/v1/chat/completions') {
        const auth = authenticateGatewayRequest(req, { verifyApiKey })
        if (!auth.ok) {
          sendJson(res, auth.error.status, auth.error.body)
          return
        }

        const rate = rateLimiter.consume(auth.keyRecord)
        if (!rate.allowed) {
          const err = openAiError(
            429,
            `API key rate limit exceeded (${rate.limit} req/min). Retry after ${rate.retryAfterSec}s.`,
            'rate_limit_error',
            'rate_limit_exceeded'
          )
          sendJson(res, err.status, err.body, { 'retry-after': String(rate.retryAfterSec) })
          return
        }

        if (pathname === '/v1/models') {
          if (method !== 'GET') {
            const err = openAiError(405, `Method ${method} not allowed on /v1/models`, 'invalid_request_error', 'method_not_allowed')
            sendJson(res, err.status, err.body)
            return
          }
          const includePrefixed = url.searchParams.get('include_prefixed') === '1'
          const refresh = url.searchParams.get('refresh') === '1'
          const data = await listMergedModels({
            pool: options.pool,
            getPlatform: options.getPlatform,
            includePrefixed,
            refresh,
            logger
          })
          sendJson(res, 200, { object: 'list', data })
          return
        }

        if (method !== 'POST') {
          const err = openAiError(405, `Method ${method} not allowed on /v1/chat/completions`, 'invalid_request_error', 'method_not_allowed')
          sendJson(res, err.status, err.body)
          return
        }
        await handleChatCompletions(req, res, auth.keyRecord)
        return
      }

      if (typeof options.extraHandler === 'function') {
        const handled = await options.extraHandler(req, res, url)
        if (handled === true || res.writableEnded) return
      }

      const notFound = openAiError(404, `Unknown route: ${method} ${pathname}`, 'invalid_request_error', 'not_found')
      sendJson(res, notFound.status, notFound.body)
    } catch (error) {
      const safeMsg = redactSecrets(error instanceof Error ? error.message : String(error))
      logger.error(`网关处理异常 ${method} ${pathname}: ${safeMsg}`)
      if (!res.headersSent) {
        const err = openAiError(500, safeMsg, 'server_error', 'internal_error')
        sendJson(res, err.status, err.body)
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }

  const server = http.createServer((req, res) => {
    void requestHandler(req, res)
  })

  return {
    server,
    bindHost,
    requestedPort: port,
    /**
     * Start listening on `bindHost:port` and return `{ host, port, url }`.
     */
    start() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.off('error', onError)
          const addr = server.address()
          const actualPort = typeof addr === 'object' && addr ? addr.port : port
          const url = `http://${bindHost}:${actualPort}`
          logger.info(`OpenAI 兼容网关已监听 ${url}`)
          resolve({ host: bindHost, port: actualPort, url })
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, bindHost)
      })
    },
    /** Gracefully close the HTTP server. */
    stop() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
  }
}
