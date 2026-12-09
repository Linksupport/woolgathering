/**
 * Platform-agnostic account selection, cooldown clamping, and failover policy.
 *
 * Pure policy layer: depends on neither `src/platforms/*` nor any HTTP transport.
 * All platform-specific details (credits, rate-window reset timestamps, model
 * denials) arrive as normalized account snapshots and callbacks.
 */

/** Fallback cooldown when a `6004` rate window lacks a parseable future reset time. */
export const DEFAULT_COOLDOWN_MS = 10 * 60_000
/** Upper cap so a malformed upstream reset timestamp can never freeze an account forever. */
export const MAX_COOLDOWN_MS = 24 * 3600_000

/**
 * Clamp a rate-window reset timestamp into `(now, now + MAX_COOLDOWN_MS]`.
 * Falls back to `now + DEFAULT_COOLDOWN_MS` when `resetAtMs` is absent, invalid,
 * or not strictly in the future.
 *
 * @param {number | undefined} resetAtMs
 * @param {number} [now]
 * @returns {number}
 */
export function clampCooldownUntil(resetAtMs, now = Date.now()) {
  if (typeof resetAtMs !== 'number' || !Number.isFinite(resetAtMs) || resetAtMs <= now) {
    return now + DEFAULT_COOLDOWN_MS
  }
  return Math.min(resetAtMs, now + MAX_COOLDOWN_MS)
}

/**
 * Parse a client-supplied model identifier into `{ platformId, modelId }`.
 *
 * Bare names (`glm-5.3`) are the primary path; explicit prefixes
 * (`workbuddy-cn/glm-5.3`) are recognized only when the prefix matches one of
 * `knownPlatforms`, so model IDs containing `/` from other providers are not
 * misinterpreted.
 *
 * @param {string} rawModel
 * @param {Iterable<string>} [knownPlatforms]
 * @returns {{ platformId: string | undefined, modelId: string }}
 */
export function parseModelTarget(rawModel, knownPlatforms = []) {
  const trimmed = String(rawModel ?? '').trim()
  if (trimmed.length === 0) return { platformId: undefined, modelId: '' }
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) {
    return { platformId: undefined, modelId: trimmed }
  }
  const prefix = trimmed.slice(0, slash)
  const known = knownPlatforms instanceof Set ? knownPlatforms : new Set(knownPlatforms)
  if (known.has(prefix)) {
    return {
      platformId: prefix,
      modelId: trimmed.slice(slash + 1)
    }
  }
  return { platformId: undefined, modelId: trimmed }
}

/**
 * Determine whether an account snapshot is currently eligible to serve a request.
 *
 * @param {object} account
 * @param {object} [options]
 * @returns {boolean}
 */
export function isAccountEligible(account, options = {}) {
  if (!account || typeof account !== 'object') return false
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const tried = options.tried instanceof Set ? options.tried : new Set(options.tried ?? [])

  if (account.enabled === false) return false
  if (account.loggedIn !== true) return false
  if (tried.has(account.id)) return false
  if (account.exhausted === true) return false
  if (typeof account.cooldownUntil === 'number' && account.cooldownUntil > now) return false
  if (typeof options.platformId === 'string' && options.platformId.length > 0 && account.platform !== options.platformId) {
    return false
  }
  if (typeof options.groupKey === 'string' && options.groupKey.length > 0 && account.groupKey !== options.groupKey) {
    return false
  }
  if (typeof options.modelId === 'string' && options.modelId.length > 0 && typeof options.isModelDenied === 'function') {
    if (options.isModelDenied(account.id, options.modelId) === true) return false
  }
  // Known zero balance: proactively skip instead of wasting an upstream 14018 round-trip.
  if (account.ok === true && (typeof account.remaining === 'number' ? account.remaining : 0) <= 0) {
    return false
  }
  return true
}

/**
 * Select the best account from normalized pool candidates.
 *
 * Selection order:
 * 1. Sticky `preferredAccountId` when eligible (preserves `prompt_cache_key`,
 *    and automatically switches back once a `6004` cooldown expires).
 * 2. Tier 1 — known funded accounts (`ok === true && remaining > 0`), sorted by
 *    `remaining` descending, `daily` descending, then original order.
 * 3. Tier 2 — degraded fallback (`ok !== true`, e.g. meter API hiccup), used
 *    only when Tier 1 is empty so billing outages do not block inference.
 *
 * When `autoSwitch === false`:
 * - If `preferredAccountId` is provided, only that account may be picked (never switches).
 * - If `tried` already has entries (a failover attempt after failure), returns `undefined`.
 *
 * @param {Array<object>} candidates
 * @param {object} [options]
 * @returns {{ account: object, reason: 'sticky' | 'highest-balance' | 'fallback-unknown' } | undefined}
 */
export function selectAccount(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const tried = options.tried instanceof Set ? options.tried : new Set(options.tried ?? [])
  const autoSwitch = options.autoSwitch !== false
  const preferredId = typeof options.preferredAccountId === 'string' && options.preferredAccountId.length > 0
    ? options.preferredAccountId
    : undefined

  // Failover disabled: do not switch after an attempted failure.
  if (!autoSwitch && tried.size > 0) return undefined

  const eligible = list.filter((account) => isAccountEligible(account, { ...options, tried }))
  if (eligible.length === 0) return undefined

  if (preferredId !== undefined) {
    const sticky = eligible.find((account) => account.id === preferredId)
    if (sticky !== undefined) {
      return { account: sticky, reason: 'sticky' }
    }
    if (!autoSwitch) return undefined
  }

  // Tier 1: known positive balance, highest remaining first.
  const funded = eligible
    .filter((account) => account.ok === true && (typeof account.remaining === 'number' ? account.remaining : 0) > 0)
    .sort((a, b) => {
      const remDiff = (b.remaining ?? 0) - (a.remaining ?? 0)
      if (remDiff !== 0) return remDiff
      const dailyDiff = (b.daily ?? 0) - (a.daily ?? 0)
      if (dailyDiff !== 0) return dailyDiff
      return String(a.id).localeCompare(String(b.id))
    })

  if (funded.length > 0) {
    return { account: funded[0], reason: 'highest-balance' }
  }

  // Tier 2: logged-in accounts whose balance has not yet been read or whose meter API errored.
  const unknownBalance = eligible.filter((account) => account.ok !== true)
  if (unknownBalance.length > 0) {
    return { account: unknownBalance[0], reason: 'fallback-unknown' }
  }

  return undefined
}
