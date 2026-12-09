/**
 * Local Web UI & Admin API security guards (Red Line 2).
 *
 * Defense-in-depth protections for loopback-only local control plane:
 * 1. Strict `Host` header check rejecting DNS rebinding (non-loopback hosts).
 * 2. Per-process random 256-bit Admin Token validated via `timingSafeEqual`
 *    (accepted via `X-Admin-Token` header or `HttpOnly; SameSite=Strict` cookie).
 * 3. `Origin` and `Sec-Fetch-Site` verification blocking cross-origin / cross-port
 *    and `Origin: null` CSRF attempts.
 * 4. Mutating cookie-authenticated requests additionally require a verified
 *    same-origin `Origin` or `X-Requested-With: woolgathering-ui`.
 * 5. Strict CSP / anti-clickjacking / `no-store` response headers.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

export const ADMIN_COOKIE_NAME = 'wg_admin_token'
export const REQUIRED_XHR_HEADER = 'woolgathering-ui'

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])

/**
 * Generate a fresh 256-bit random hex admin token kept strictly in memory.
 *
 * @returns {string}
 */
export function generateAdminToken() {
  return randomBytes(32).toString('hex')
}

/**
 * Return true if `hostname` refers strictly to a local loopback address.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false
  const normalized = hostname.trim().toLowerCase()
  return LOOPBACK_HOSTNAMES.has(normalized)
}

/**
 * Parse an HTTP `Host` header into `{ hostname, port }`, or `undefined` if invalid.
 *
 * @param {string | undefined} rawHost
 * @returns {{ hostname: string, port: string } | undefined}
 */
export function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return undefined
  const trimmed = rawHost.trim()
  if (trimmed.length === 0 || /[\s/@\\]/.test(trimmed)) return undefined

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx === -1) return undefined
    const hostname = trimmed.slice(0, closeIdx + 1).toLowerCase()
    const rest = trimmed.slice(closeIdx + 1)
    if (rest.length === 0) return { hostname, port: '' }
    if (!rest.startsWith(':')) return undefined
    const port = rest.slice(1)
    if (!/^\d{1,5}$/.test(port)) return undefined
    return { hostname, port }
  }

  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx === -1) {
    return { hostname: trimmed.toLowerCase(), port: '' }
  }
  if (trimmed.indexOf(':') !== colonIdx) return undefined
  const hostname = trimmed.slice(0, colonIdx).toLowerCase()
  const port = trimmed.slice(colonIdx + 1)
  if (hostname.length === 0 || !/^\d{1,5}$/.test(port)) return undefined
  return { hostname, port }
}

/**
 * Parse an HTTP `Cookie` header into a prototype-free dictionary.
 *
 * @param {string | undefined} cookieHeader
 * @returns {Record<string, string>}
 */
export function parseCookies(cookieHeader) {
  const out = Object.create(null)
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return out
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx === -1) continue
    const name = part.slice(0, eqIdx).trim()
    if (name.length === 0) continue
    const value = part.slice(eqIdx + 1).trim()
    out[name] = value
  }
  return out
}

/**
 * Constant-time token comparison.
 *
 * @param {unknown} candidate
 * @param {string} expected
 * @returns {boolean}
 */
export function safeEqualToken(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false
  if (candidate.length === 0 || expected.length === 0) return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Validate that the request's `Host` header points strictly to a loopback host.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ ok: true, hostname: string, port: string } | { ok: false, status: number, code: string, message: string }}
 */
export function validateLoopbackHost(req) {
  const parsed = parseHostHeader(req?.headers?.host)
  if (!parsed || !isLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_host',
      message: 'Forbidden Host header: only loopback hosts (127.0.0.1 / localhost / [::1]) are permitted'
    }
  }
  return { ok: true, hostname: parsed.hostname, port: parsed.port }
}

/**
 * Validate Host, Sec-Fetch-Site, Origin, Admin Token, and CSRF headers for `/admin/api/*`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} adminToken
 * @returns {{ ok: true, via: 'header' | 'cookie', host: { hostname: string, port: string } } | { ok: false, status: number, code: string, message: string }}
 */
export function validateAdminRequest(req, adminToken) {
  const hostCheck = validateLoopbackHost(req)
  if (!hostCheck.ok) return hostCheck

  const secFetchSite = typeof req?.headers?.['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : ''
  if (secFetchSite.length > 0 && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      code: 'forbidden_origin',
      message: `Cross-site request blocked (Sec-Fetch-Site: ${secFetchSite})`
    }
  }

  let hasValidSameOrigin = false
  const rawOrigin = req?.headers?.origin
  if (typeof rawOrigin === 'string' && rawOrigin.trim().length > 0) {
    const trimmedOrigin = rawOrigin.trim()
    if (trimmedOrigin.toLowerCase() === 'null') {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_origin',
        message: 'Origin "null" is not permitted on local admin endpoints'
      }
    }
    let parsedOrigin
    try {
      parsedOrigin = new URL(trimmedOrigin)
    } catch {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_origin',
        message: 'Invalid Origin header'
      }
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_origin',
        message: 'Unsupported Origin protocol'
      }
    }
    if (!isLoopbackHost(parsedOrigin.hostname)) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_origin',
        message: 'Cross-origin request blocked: non-loopback Origin'
      }
    }
    const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80')
    const hostPort = hostCheck.port || '80'
    if (originPort !== hostPort) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_origin',
        message: 'Cross-port Origin blocked'
      }
    }
    hasValidSameOrigin = true
  }

  const headerToken = typeof req?.headers?.['x-admin-token'] === 'string'
    ? req.headers['x-admin-token'].trim()
    : ''
  const cookies = parseCookies(req?.headers?.cookie)
  const cookieToken = cookies[ADMIN_COOKIE_NAME] ?? ''

  const headerValid = safeEqualToken(headerToken, adminToken)
  const cookieValid = safeEqualToken(cookieToken, adminToken)

  if (!headerValid && !cookieValid) {
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      message: 'Missing or invalid local admin token'
    }
  }

  const method = String(req?.method ?? 'GET').toUpperCase()
  if (MUTATING_METHODS.has(method) && !headerValid && cookieValid) {
    const xhrHeader = typeof req?.headers?.['x-requested-with'] === 'string'
      ? req.headers['x-requested-with'].trim()
      : ''
    if (!hasValidSameOrigin && xhrHeader !== REQUIRED_XHR_HEADER) {
      return {
        ok: false,
        status: 403,
        code: 'csrf_check_failed',
        message: 'Mutating cookie-authenticated requests require same-origin Origin or X-Requested-With header'
      }
    }
  }

  return {
    ok: true,
    via: headerValid ? 'header' : 'cookie',
    host: { hostname: hostCheck.hostname, port: hostCheck.port }
  }
}

/**
 * Apply strict browser security headers to static Web UI responses.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {{ setCookieToken?: string }} [options]
 */
export function applyStaticSecurityHeaders(res, options = {}) {
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
  )
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('cache-control', 'no-store')
  if (typeof options.setCookieToken === 'string' && options.setCookieToken.length > 0) {
    res.setHeader(
      'set-cookie',
      `${ADMIN_COOKIE_NAME}=${options.setCookieToken}; Path=/; HttpOnly; SameSite=Strict`
    )
  }
}

/**
 * Apply security headers to `/admin/api/*` JSON responses.
 *
 * @param {import('node:http').ServerResponse} res
 */
export function applyApiSecurityHeaders(res) {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
}
