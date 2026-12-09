/**
 * Session-level affinity store (30-minute LRU).
 *
 * Maps `(apiKeyId, model, hash(system + firstUserMessage))` to an isolated
 * `(accountId, sessionId)` pair so:
 * - Multi-turn turns of the same conversation stay pinned to one account and
 *   keep a stable `prompt_cache_key` (`sessionId`).
 * - Concurrent clients or unrelated conversations never share a single global
 *   `sessionId` (avoiding cache pollution and `11128` channel anomalies).
 * - Failing over a conversation to a different account automatically mints a
 *   fresh `sessionId` for the new account.
 */

import { createHash, randomUUID } from 'node:crypto'

export const DEFAULT_AFFINITY_TTL_MS = 30 * 60_000
export const DEFAULT_AFFINITY_MAX_ENTRIES = 1000

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

/**
 * Derive a deterministic conversation affinity key from request metadata.
 *
 * @param {object} input
 * @param {string} [input.apiKeyId]
 * @param {string} [input.model]
 * @param {string} [input.system]
 * @param {Array<object>} [input.messages]
 * @returns {string}
 */
export function computeAffinityKey(input = {}) {
  const apiKeyId = typeof input.apiKeyId === 'string' && input.apiKeyId.trim().length > 0
    ? input.apiKeyId.trim()
    : 'anonymous'
  const model = typeof input.model === 'string' && input.model.trim().length > 0
    ? input.model.trim()
    : '*'
  const messages = Array.isArray(input.messages) ? input.messages : []

  let systemText = typeof input.system === 'string' ? input.system : ''
  if (systemText.length === 0) {
    const sysMsg = messages.find((msg) => msg && (msg.role === 'system' || msg.role === 'developer'))
    if (sysMsg) systemText = extractText(sysMsg.content)
  }

  const firstUser = messages.find((msg) => msg && msg.role === 'user')
  const firstUserText = firstUser ? extractText(firstUser.content) : ''

  const digest = createHash('sha256')
    .update(systemText)
    .update('\0')
    .update(firstUserText)
    .digest('hex')
    .slice(0, 24)

  return `${apiKeyId}:${model}:${digest}`
}

/**
 * Generate an opaque 32-char hex session identifier.
 *
 * @returns {string}
 */
export function generateSessionId() {
  return randomUUID().replace(/-/g, '')
}

/**
 * Bounded LRU store with TTL for conversation-to-account affinity.
 */
export class SessionAffinityStore {
  /**
   * @param {object} [options]
   * @param {number} [options.ttlMs]
   * @param {number} [options.maxEntries]
   * @param {() => number} [options.now]
   */
  constructor(options = {}) {
    this.ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_AFFINITY_TTL_MS
    this.maxEntries = typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : DEFAULT_AFFINITY_MAX_ENTRIES
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** @type {Map<string, { accountId: string, sessionId: string, createdAt: number, updatedAt: number }>} */
    this.entries = new Map()
  }

  /**
   * Look up an active affinity binding, refreshing LRU recency.
   *
   * @param {string} key
   * @returns {{ accountId: string, sessionId: string, createdAt: number, updatedAt: number } | undefined}
   */
  get(key) {
    if (typeof key !== 'string' || key.length === 0) return undefined
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    const currentNow = this.now()
    if (currentNow - entry.updatedAt > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    // Refresh LRU order and touch timestamp
    entry.updatedAt = currentNow
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { ...entry }
  }

  /**
   * Bind a conversation key to `accountId`.
   * Re-binding to the same account keeps its existing `sessionId`; switching
   * accounts mints a fresh `sessionId` so sessions never bleed across accounts.
   *
   * @param {string} key
   * @param {string} accountId
   * @param {{ sessionId?: string }} [options]
   * @returns {{ accountId: string, sessionId: string, createdAt: number, updatedAt: number }}
   */
  bind(key, accountId, options = {}) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('Affinity key must be a non-empty string')
    }
    if (typeof accountId !== 'string' || accountId.length === 0) {
      throw new TypeError('accountId must be a non-empty string')
    }
    const currentNow = this.now()
    const existing = this.entries.get(key)
    const alive = existing !== undefined && currentNow - existing.updatedAt <= this.ttlMs

    let sessionId
    if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      sessionId = options.sessionId
    } else if (alive && existing.accountId === accountId) {
      sessionId = existing.sessionId
    } else {
      sessionId = generateSessionId()
    }

    const next = {
      accountId,
      sessionId,
      createdAt: alive && existing.accountId === accountId ? existing.createdAt : currentNow,
      updatedAt: currentNow
    }

    this.entries.delete(key)
    this.entries.set(key, next)
    this.#evictIfNeeded(currentNow)
    return { ...next }
  }

  /**
   * Remove a single affinity binding.
   *
   * @param {string} key
   * @returns {boolean}
   */
  unbind(key) {
    return this.entries.delete(key)
  }

  /**
   * Remove all bindings pinned to a given account (e.g., on logout/removal).
   *
   * @param {string} accountId
   * @returns {number}
   */
  invalidateAccount(accountId) {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.accountId === accountId) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Evict expired entries and return how many were dropped.
   *
   * @returns {number}
   */
  prune() {
    const currentNow = this.now()
    let dropped = 0
    for (const [key, entry] of this.entries) {
      if (currentNow - entry.updatedAt > this.ttlMs) {
        this.entries.delete(key)
        dropped += 1
      }
    }
    return dropped
  }

  get size() {
    this.prune()
    return this.entries.size
  }

  clear() {
    this.entries.clear()
  }

  #evictIfNeeded(currentNow) {
    if (this.entries.size <= this.maxEntries) return
    for (const [key, entry] of this.entries) {
      if (currentNow - entry.updatedAt > this.ttlMs) {
        this.entries.delete(key)
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }
}

export function createSessionAffinity(options = {}) {
  return new SessionAffinityStore(options)
}
