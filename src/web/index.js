/**
 * Unified Web UI + Local Admin API entry point (`#web/index`).
 *
 * Mounts onto `createGatewayServer({ extraHandler })` so `/v1/*`, `/health`,
 * `/admin/api/*`, and `/` all share the exact same single loopback port.
 */

import { createAdminApiHandler } from './admin-api.js'
import {
  ADMIN_COOKIE_NAME,
  REQUIRED_XHR_HEADER,
  generateAdminToken,
  isLoopbackHost,
  parseCookies,
  parseHostHeader,
  safeEqualToken,
  validateAdminRequest,
  validateLoopbackHost
} from './security.js'
import { createStaticUiHandler } from './static.js'

/**
 * Create a composed Web UI + Admin API handler with a per-process random Admin Token.
 *
 * @param {object} options
 * @param {import('#core/pool/credit-pool').CreditPool} options.pool
 * @param {(platformId: string) => object | undefined} options.getPlatform
 * @param {() => Array<object>} options.listPlatforms
 * @param {string} [options.adminToken]
 * @param {object} [options.logger]
 * @param {object} [options.storage]
 * @param {string} [options.publicDir]
 * @returns {{ adminToken: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<boolean> }}
 */
export function createWebHandler(options) {
  const adminToken = typeof options?.adminToken === 'string' && options.adminToken.length > 0
    ? options.adminToken
    : generateAdminToken()

  const handleAdminApi = createAdminApiHandler({
    ...options,
    adminToken
  })
  const handleStaticUi = createStaticUiHandler({
    adminToken,
    publicDir: options?.publicDir
  })

  return {
    adminToken,
    async handler(req, res, url) {
      if (await handleAdminApi(req, res, url)) return true
      if (handleStaticUi(req, res, url)) return true
      return false
    }
  }
}

export {
  ADMIN_COOKIE_NAME,
  REQUIRED_XHR_HEADER,
  createAdminApiHandler,
  createStaticUiHandler,
  generateAdminToken,
  isLoopbackHost,
  parseCookies,
  parseHostHeader,
  safeEqualToken,
  validateAdminRequest,
  validateLoopbackHost
}
