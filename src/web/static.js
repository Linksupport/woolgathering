/**
 * Static asset server for the native zero-framework Web UI (`src/web/public/`).
 *
 * Security invariants:
 * - Explicit file allowlist only (zero path traversal surface).
 * - Enforces loopback `Host` header check before serving any asset.
 * - Issues per-process `HttpOnly; SameSite=Strict` Admin Token cookie on `GET /`.
 * - Enforces strict CSP (`script-src 'self'`), `X-Frame-Options: DENY`, and `nosniff`.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { applyStaticSecurityHeaders, validateLoopbackHost } from './security.js'

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url))

const ASSET_ALLOWLIST = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8', setCookie: true },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8', setCookie: true },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8', setCookie: false },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8', setCookie: false }
})

/**
 * Create static Web UI handler for `/`, `/styles.css`, `/app.js`, and `/favicon.ico`.
 *
 * @param {object} options
 * @param {string} options.adminToken
 * @param {string} [options.publicDir]
 */
export function createStaticUiHandler(options) {
  if (typeof options?.adminToken !== 'string' || options.adminToken.length === 0) {
    throw new TypeError('createStaticUiHandler requires a non-empty options.adminToken')
  }
  const adminToken = options.adminToken
  const publicDir = typeof options.publicDir === 'string' && options.publicDir.length > 0
    ? options.publicDir
    : PUBLIC_DIR

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {boolean}
   */
  return function handleStaticUi(req, res, url) {
    const pathname = url.pathname
    if (pathname === '/favicon.ico') {
      const hostCheck = validateLoopbackHost(req)
      if (!hostCheck.ok) {
        res.statusCode = 403
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end(hostCheck.message)
        return true
      }
      res.statusCode = 204
      applyStaticSecurityHeaders(res)
      res.end()
      return true
    }

    const entry = Object.hasOwn(ASSET_ALLOWLIST, pathname) ? ASSET_ALLOWLIST[pathname] : undefined
    if (!entry) return false

    const hostCheck = validateLoopbackHost(req)
    if (!hostCheck.ok) {
      res.statusCode = hostCheck.status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: { code: hostCheck.code, message: hostCheck.message } }))
      return true
    }

    const method = String(req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: `Method ${method} not allowed` } }))
      return true
    }

    const content = readFileSync(join(publicDir, entry.file))
    res.statusCode = 200
    res.setHeader('content-type', entry.contentType)
    applyStaticSecurityHeaders(res, entry.setCookie ? { setCookieToken: adminToken } : {})
    if (method === 'HEAD') {
      res.end()
    } else {
      res.end(content)
    }
    return true
  }
}
