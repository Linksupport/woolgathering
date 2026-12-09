/**
 * How loaded each model's backend is, from `POST /v2/chat/busy`.
 *
 * China answers `{ data: [{ model, busy_level }] }` with `idle` / `normal` /
 * `busy` / `congested`, and `unknown` for anything outside the active set.
 * Deployments without this endpoint (`hasBusy === false`, or 404 misses) leave
 * the map empty and cache the miss for {@link BUSY_TTL_MS}.
 */

import { requestJson } from '#core/http/client'

export const BUSY_TTL_MS = 50_000
export const BUSY_TIMEOUT_MS = 15_000

/** @type {Map<string, { at: number, levels: Map<string, string> }>} */
const cache = new Map()

function resolveChatRoutes(region, options = {}) {
  if (Array.isArray(options.chatRoutes)) return options.chatRoutes
  if (typeof options.chatRoutes === 'function') return options.chatRoutes(region) ?? []
  if (Array.isArray(region?.chatRoutes)) return region.chatRoutes
  if (typeof region?.endpoint === 'string' && region.endpoint.length > 0) {
    const primary = {
      endpoint: region.chatEndpoint ?? region.endpoint,
      apiDomain: region.chatApiDomain ?? region.apiDomain ?? '',
      productCode: region.productCode ?? 'workbuddy',
      ideName: region.ideName ?? 'WorkBuddy',
      ideVersion: region.version ?? region.ideVersion ?? '5.5.2',
      userAgent: region.userAgent ?? ''
    }
    if (!region.chatEndpoint || region.chatEndpoint === region.endpoint) return [primary]
    return [primary, {
      endpoint: region.endpoint,
      apiDomain: region.apiDomain ?? '',
      productCode: region.productCode ?? 'workbuddy',
      ideName: region.ideName ?? 'WorkBuddy',
      ideVersion: region.version ?? region.ideVersion ?? '5.5.2',
      userAgent: region.userAgent ?? ''
    }]
  }
  return []
}

/**
 * @param {object} region
 * @param {string[]} ids
 * @param {{ token?: string, freshToken?: (region: object) => Promise<string>, chatRoutes?: object[] | ((region: object) => object[]), timeoutMs?: number }} [options]
 * @returns {Promise<Map<string, string>>} model id -> busy level
 */
export async function fetchBusyLevels(region, ids, options = {}) {
  if (region?.hasBusy === false) return new Map()

  const regionId = region?.id ?? ''
  const cached = cache.get(regionId)
  if (cached !== undefined && Date.now() - cached.at < BUSY_TTL_MS) return cached.levels

  let token = ''
  try {
    const resolved = options.token ?? (typeof options.freshToken === 'function' ? await options.freshToken(region) : '')
    token = typeof resolved === 'string' ? resolved : ''
  } catch {
    token = ''
  }
  if (token.length === 0) return new Map()

  const [route] = resolveChatRoutes(region, options)
  if (!route?.endpoint) return new Map()

  let response
  try {
    response = await requestJson('POST', `${route.endpoint}/v2/chat/busy`, {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Domain': route.apiDomain ?? '',
      'X-Product': 'SaaS',
      'X-Product-Code': route.productCode ?? 'workbuddy',
      ...(typeof route.userAgent === 'string' && route.userAgent.length > 0 ? { 'User-Agent': route.userAgent } : {})
    }, { body: JSON.stringify({ models: ids }), timeoutMs: options.timeoutMs ?? BUSY_TIMEOUT_MS })
  } catch {
    return new Map()
  }

  const { status, json } = response
  if (status !== 200 || !Array.isArray(json?.data)) {
    const empty = new Map()
    cache.set(regionId, { at: Date.now(), levels: empty })
    return new Map()
  }

  const levels = new Map()
  for (const item of json.data) {
    if (typeof item?.model !== 'string' || typeof item?.busy_level !== 'string') continue
    levels.set(item.model, item.busy_level)
  }
  cache.set(regionId, { at: Date.now(), levels })
  return levels
}

/** Drop the cache, so a manual check sees fresh levels. */
export function invalidateBusy(regionId) {
  cache.delete(regionId)
}
