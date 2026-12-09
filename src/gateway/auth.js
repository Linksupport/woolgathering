/**
 * Gateway API Key authentication and per-key sliding-window rate limiting.
 *
 * - Authenticates `Authorization: Bearer <key>` using `verifyApiKey()`
 *   (SHA-256 + `crypto.timingSafeEqual`).
 * - Enforces optional `keyRecord.rateLimitRpm` via a 60-second sliding window.
 */

import { verifyApiKey as defaultVerifyApiKey } from '#core/storage/settings'

import { openAiError } from './openai-wire.js'

const WINDOW_MS = 60_000

/**
 * Extract bearer token from an HTTP request's `authorization` header.
 *
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, string | string[] | undefined> }} req
 * @returns {string}
 */
export function extractBearerKey(req) {
  const raw = req?.headers?.authorization ?? req?.headers?.Authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  if (typeof header !== 'string') return ''
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(header)
  return match ? match[1] : ''
}

/**
 * Authenticate an incoming `/v1/*` gateway request.
 *
 * @param {object} req
 * @param {{ verifyApiKey?: (key: string) => object | undefined }} [options]
 * @returns {{ ok: true, keyRecord: object } | { ok: false, error: ReturnType<typeof openAiError> }}
 */
export function authenticateGatewayRequest(req, options = {}) {
  const verify = typeof options.verifyApiKey === 'function' ? options.verifyApiKey : defaultVerifyApiKey
  const key = extractBearerKey(req)
  if (key.length === 0) {
    return {
      ok: false,
      error: openAiError(401, 'Missing Authorization Bearer API key', 'authentication_error', 'invalid_api_key')
    }
  }
  const keyRecord = verify(key)
  if (!keyRecord) {
    return {
      ok: false,
      error: openAiError(401, 'Invalid or disabled API key', 'authentication_error', 'invalid_api_key')
    }
  }
  return { ok: true, keyRecord }
}

/**
 * Create a per-API-key 60-second sliding-window RPM limiter.
 *
 * @param {{ now?: () => number, windowMs?: number }} [options]
 */
export function createKeyRateLimiter(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const windowMs = typeof options.windowMs === 'number' && options.windowMs > 0 ? options.windowMs : WINDOW_MS
  /** @type {Map<string, number[]>} */
  const buckets = new Map()

  return {
    /**
     * Check and record one request for `keyRecord`.
     *
     * @param {{ id?: string, rateLimitRpm?: number }} keyRecord
     * @returns {{ allowed: true, limit?: number, remaining?: number } | { allowed: false, limit: number, remaining: 0, retryAfterSec: number }}
     */
    consume(keyRecord) {
      const limit = keyRecord?.rateLimitRpm
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
        return { allowed: true }
      }
      const keyId = String(keyRecord?.id ?? 'default')
      const currentNow = now()
      const cutoff = currentNow - windowMs
      const timestamps = (buckets.get(keyId) ?? []).filter((ts) => ts > cutoff)

      if (timestamps.length >= limit) {
        const oldest = timestamps[0] ?? currentNow
        const retryAfterMs = Math.max(1000, oldest + windowMs - currentNow)
        buckets.set(keyId, timestamps)
        return {
          allowed: false,
          limit,
          remaining: 0,
          retryAfterSec: Math.ceil(retryAfterMs / 1000)
        }
      }

      timestamps.push(currentNow)
      buckets.set(keyId, timestamps)
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - timestamps.length)
      }
    },

    reset() {
      buckets.clear()
    }
  }
}
