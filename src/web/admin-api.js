/**
 * Local Admin JSON API (`/admin/api/*`) mounted on the single loopback port.
 *
 * Contract guarantees (see `docs/ADMIN_API.md`):
 * - Every request passes Host + Origin/Sec-Fetch-Site + Admin Token checks first.
 * - Never returns `accessToken`, `refreshToken`, or `keyHash` in any response
 *   (`plaintextKey` is returned once only on `POST /admin/api/keys`).
 * - Rejects non-loopback `server.bindHost` updates (Red Line 2).
 * - Deleting an account cancels pending login, wipes `credentials.json`, removes
 *   from `accounts.json`, and prunes in-memory pool/affinity state.
 */

import { createLogger, redactSecrets } from '#core/logger'
import {
  addAccount as defaultAddAccount,
  getAccount as defaultGetAccount,
  listAccounts as defaultListAccounts,
  removeAccount as defaultRemoveAccount,
  updateAccount as defaultUpdateAccount
} from '#core/storage/accounts'
import {
  deleteCredential as defaultDeleteCredential,
  hasCredential as defaultHasCredential
} from '#core/storage/credentials'
import {
  createApiKey as defaultCreateApiKey,
  readSettings as defaultReadSettings,
  revokeApiKey as defaultRevokeApiKey,
  setApiKeyEnabled as defaultSetApiKeyEnabled,
  updateSettings as defaultUpdateSettings
} from '#core/storage/settings'

import { applyApiSecurityHeaders, isLoopbackHost, validateAdminRequest } from './security.js'

const MAX_ADMIN_BODY_BYTES = 256 * 1024

function sendAdminJson(res, status, payload) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  applyApiSecurityHeaders(res)
  res.end(JSON.stringify(payload))
}

function sendAdminError(res, status, code, message) {
  sendAdminJson(res, status, {
    error: {
      code,
      message: redactSecrets(String(message || 'Request failed'))
    }
  })
}

async function readOptionalJsonBody(req, maxBytes = MAX_ADMIN_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > maxBytes) {
      return { ok: false, status: 413, code: 'request_too_large', message: `Body exceeds ${maxBytes} bytes` }
    }
    chunks.push(chunk)
  }
  if (size === 0) return { ok: true, data: {} }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, code: 'invalid_json', message: 'Request body must be a JSON object' }
    }
    return { ok: true, data: parsed }
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'Invalid JSON body' }
  }
}

function sanitizeApiKeyRecord(record) {
  const out = {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    enabled: record.enabled === true,
    createdAt: record.createdAt
  }
  if (record.rateLimitRpm !== undefined) {
    out.rateLimitRpm = record.rateLimitRpm
  }
  return out
}

function sanitizeSettings(settings) {
  return {
    version: settings.version,
    server: {
      bindHost: settings.server.bindHost,
      port: settings.server.port
    },
    failover: {
      autoSwitch: settings.failover.autoSwitch
    },
    refresh: {
      balanceIntervalMs: settings.refresh.balanceIntervalMs,
      tokenKeepaliveIntervalMs: settings.refresh.tokenKeepaliveIntervalMs
    }
  }
}

function decodePathSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw)
    return decoded.length > 0 ? decoded : undefined
  } catch {
    return undefined
  }
}

function formatCreditsRate(rawCredits) {
  if (typeof rawCredits !== 'string' || rawCredits.trim().length === 0) return ''
  const match = /(\d+(?:\.\d+)?)/.exec(rawCredits)
  if (!match) return rawCredits.trim()
  return `${match[1]}x`
}

function mergeModelBadges(model) {
  const out = []
  const seen = new Set()
  if (Array.isArray(model?.badges)) {
    for (const badge of model.badges) {
      const label = typeof badge?.label === 'string' ? badge.label.trim() : ''
      if (label.length === 0 || seen.has(label)) continue
      seen.add(label)
      out.push({ label, ...(typeof badge.color === 'string' && badge.color.length > 0 ? { color: badge.color } : {}) })
    }
  }
  const promoLabel = typeof model?.promotion?.label === 'string' ? model.promotion.label.trim() : ''
  if (promoLabel.length > 0 && !seen.has(promoLabel)) {
    seen.add(promoLabel)
    out.push({
      label: promoLabel,
      ...(typeof model.promotion.color === 'string' && model.promotion.color.length > 0 ? { color: model.promotion.color } : {})
    })
  }
  return out
}

const UNUSABLE_PROBE_STATES = new Set(['dead', 'denied'])

/**
 * Create the `/admin/api/*` HTTP request handler.
 *
 * @param {object} options
 * @param {import('#core/pool/credit-pool').CreditPool} options.pool
 * @param {(platformId: string) => object | undefined} options.getPlatform
 * @param {() => Array<object>} options.listPlatforms
 * @param {string} options.adminToken
 * @param {object} [options.logger]
 * @param {object} [options.storage]
 */
export function createAdminApiHandler(options) {
  if (!options?.pool) throw new TypeError('createAdminApiHandler requires options.pool')
  if (typeof options.getPlatform !== 'function') throw new TypeError('createAdminApiHandler requires options.getPlatform')
  if (typeof options.listPlatforms !== 'function') throw new TypeError('createAdminApiHandler requires options.listPlatforms')
  if (typeof options.adminToken !== 'string' || options.adminToken.length === 0) {
    throw new TypeError('createAdminApiHandler requires a non-empty options.adminToken')
  }

  const { pool, getPlatform, listPlatforms, adminToken } = options
  const logger = options.logger ?? createLogger({ prefix: '[woolgathering:admin]' })

  const storage = {
    listAccounts: options.storage?.listAccounts ?? defaultListAccounts,
    getAccount: options.storage?.getAccount ?? defaultGetAccount,
    addAccount: options.storage?.addAccount ?? defaultAddAccount,
    updateAccount: options.storage?.updateAccount ?? defaultUpdateAccount,
    removeAccount: options.storage?.removeAccount ?? defaultRemoveAccount,
    deleteCredential: options.storage?.deleteCredential ?? defaultDeleteCredential,
    hasCredential: options.storage?.hasCredential ?? defaultHasCredential,
    readSettings: options.storage?.readSettings ?? defaultReadSettings,
    updateSettings: options.storage?.updateSettings ?? defaultUpdateSettings,
    createApiKey: options.storage?.createApiKey ?? defaultCreateApiKey,
    setApiKeyEnabled: options.storage?.setApiKeyEnabled ?? defaultSetApiKeyEnabled,
    revokeApiKey: options.storage?.revokeApiKey ?? defaultRevokeApiKey
  }

  /** @type {Map<string, { url: string, startedAt: number, pending: boolean }>} */
  const pendingLoginMeta = new Map()

  async function triggerLogin(account, platform, openBrowser = false) {
    if (typeof platform.beginLogin !== 'function') {
      throw new Error(`平台 ${platform.id} 不支持登录`)
    }
    const res = await platform.beginLogin(account, { open: openBrowser === true, logger })
    const url = typeof res?.url === 'string' ? res.url : ''
    const startedAt = Date.now()
    const isPending = res?.pending !== false

    if (isPending) {
      pendingLoginMeta.set(account.id, { url, startedAt, pending: true })
    }

    if (res?.done && typeof res.done.then === 'function') {
      void res.done
        .then((outcome) => {
          pendingLoginMeta.delete(account.id)
          if (outcome?.ok === true) {
            void pool.refresh({ force: true, accountId: account.id }).catch(() => {})
          }
        })
        .catch(() => {
          pendingLoginMeta.delete(account.id)
        })
    } else if (!isPending) {
      pendingLoginMeta.delete(account.id)
    }

    return {
      accountId: account.id,
      started: res?.started === true,
      pending: isPending,
      url
    }
  }

  function buildAccountsView() {
    const snap = pool.snapshot()
    const poolById = new Map()
    for (const group of Object.values(snap.groups)) {
      for (const acc of group.accounts) {
        poolById.set(acc.id, acc)
      }
    }

    const stored = storage.listAccounts()
    return stored.map((acc) => {
      const runtime = poolById.get(acc.id)
      const platform = getPlatform(acc.platform)
      const pending = pendingLoginMeta.get(acc.id)
      return {
        id: acc.id,
        seq: acc.seq,
        platform: acc.platform,
        platformDisplayName: platform?.displayName ?? acc.platform,
        label: acc.label,
        uid: acc.uid,
        nickname: acc.nickname,
        accountType: acc.accountType,
        enabled: acc.enabled,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
        ...(acc.lastLoginAt !== undefined ? { lastLoginAt: acc.lastLoginAt } : {}),
        loggedIn: runtime?.loggedIn ?? storage.hasCredential(acc.id),
        status: runtime?.status ?? (acc.enabled ? 'unknown' : 'disabled'),
        unit: runtime?.unit ?? (platform?.creditUnit || 'credits'),
        groupKey: runtime?.groupKey ?? `${acc.platform}/${platform?.creditUnit || 'credits'}`,
        ok: runtime?.ok ?? false,
        remaining: runtime?.remaining ?? 0,
        daily: runtime?.daily ?? 0,
        mixedUnits: runtime?.mixedUnits ?? false,
        packageUnits: runtime?.packageUnits ?? [],
        reason: runtime?.reason ?? '',
        exhausted: runtime?.exhausted ?? false,
        cooldownUntil: runtime?.cooldownUntil ?? 0,
        at: runtime?.at ?? 0,
        checkin: runtime?.checkin ?? { supported: platform?.capabilities?.checkin === true },
        pendingLogin: pending
          ? { active: true, url: pending.url, startedAt: pending.startedAt }
          : { active: false, url: '', startedAt: 0 }
      }
    })
  }

  async function buildAccountModelsView(account, platform, { refresh = false } = {}) {
    const loggedIn = storage.hasCredential(account.id)
    const hasBusy = platform?.capabilities?.hasBusy === true && typeof platform.getBusyLevels === 'function'
    const freeProbe = platform?.capabilities?.freeProbe === true

    const rawModels = loggedIn && typeof platform?.listModels === 'function'
      ? await platform.listModels(account, { refresh, logger })
      : []

    const ids = rawModels.map((m) => m.id).filter((id) => typeof id === 'string' && id.length > 0)

    let busyMap = new Map()
    if (loggedIn && hasBusy && ids.length > 0) {
      try {
        busyMap = await platform.getBusyLevels(account, ids, { refresh, logger })
        if (!(busyMap instanceof Map)) busyMap = new Map()
      } catch {
        busyMap = new Map()
      }
    }

    const availabilityLedger = typeof platform?.getModelAvailability === 'function'
      ? platform.getModelAvailability(account)
      : { savedAt: 0, lastSweepAt: 0, models: {} }
    const availById = availabilityLedger?.models ?? {}

    const prefs = typeof platform?.getModelPrefs === 'function'
      ? platform.getModelPrefs()
      : { enabled: [], loggedOut: false, updatedAt: 0 }
    const prefsConfigured = typeof prefs?.updatedAt === 'number' && prefs.updatedAt > 0
    const enabledSet = new Set(Array.isArray(prefs?.enabled) ? prefs.enabled : [])

    let availableCount = 0
    let warnCount = 0
    let unavailableCount = 0
    let probedAvailableCount = 0
    let untestedCount = 0
    let enabledCount = 0

    const models = rawModels.map((model) => {
      const avail = Object.hasOwn(availById, model.id) ? availById[model.id] : undefined
      const state = typeof avail?.state === 'string' ? avail.state : 'untested'
      const rawBusy = busyMap.get(model.id)
      const busyLevel = typeof rawBusy === 'string' && rawBusy.length > 0 ? rawBusy : 'unknown'

      const unusable = UNUSABLE_PROBE_STATES.has(state) || busyLevel === 'unavailable'
      const isWarn = !unusable && (
        state === 'busy' ||
        state === 'throttled' ||
        state === 'noquota' ||
        busyLevel === 'busy' ||
        busyLevel === 'congested'
      )
      const light = unusable
        ? 'red'
        : (isWarn ? 'yellow' : (state === 'ok' ? 'green' : 'gray'))

      if (unusable) {
        unavailableCount += 1
      } else {
        availableCount += 1
        if (isWarn) warnCount += 1
        if (state === 'untested') untestedCount += 1
        else probedAvailableCount += 1
      }

      const enabled = prefsConfigured ? enabledSet.has(model.id) : !unusable
      if (enabled) enabledCount += 1

      const promoDiscount = typeof model?.promotion?.discounted === 'string' && model.promotion.discounted.length > 0
        ? formatCreditsRate(model.promotion.discounted)
        : ''

      return {
        id: model.id,
        name: model.name || model.id,
        credits: promoDiscount || formatCreditsRate(model.credits),
        rawCredits: typeof model.credits === 'string' ? model.credits : '',
        badges: mergeModelBadges(model),
        ...(model.promotion ? { promotion: model.promotion } : {}),
        busyLevel,
        availability: avail
          ? { state, detail: avail.detail || '', at: avail.at || 0, ...(typeof avail.ms === 'number' ? { ms: avail.ms } : {}) }
          : { state: 'untested', detail: '', at: 0 },
        light,
        unusable,
        enabled,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
        inputModalities: Array.isArray(model.inputModalities) ? model.inputModalities : ['text'],
        ...(model.reasoning ? { reasoning: model.reasoning } : {}),
        description: model.descriptionZh || model.descriptionEn || ''
      }
    })

    return {
      accountId: account.id,
      platform: account.platform,
      loggedIn,
      models,
      summary: {
        total: models.length,
        availableCount,
        warnCount,
        unavailableCount,
        probedAvailableCount,
        untestedCount,
        enabledCount,
        savedAt: availabilityLedger?.savedAt ?? 0,
        lastSweepAt: availabilityLedger?.lastSweepAt ?? 0,
        prefsConfigured,
        capabilities: { hasBusy, freeProbe }
      }
    }
  }

  /**
   * Handle `/admin/api/*` requests. Returns `true` if handled, `false` otherwise.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {Promise<boolean>}
   */
  return async function handleAdminApi(req, res, url) {
    const pathname = url.pathname
    if (pathname !== '/admin/api' && !pathname.startsWith('/admin/api/')) {
      return false
    }

    const check = validateAdminRequest(req, adminToken)
    if (!check.ok) {
      sendAdminError(res, check.status, check.code, check.message)
      return true
    }

    const method = String(req.method ?? 'GET').toUpperCase()

    try {
      // GET /admin/api/platforms
      if (pathname === '/admin/api/platforms') {
        if (method !== 'GET') {
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
        const platforms = listPlatforms().map((p) => ({
          id: p.id,
          displayName: p.displayName,
          creditUnit: p.creditUnit,
          capabilities: { ...(p.capabilities ?? {}) }
        }))
        sendAdminJson(res, 200, { platforms })
        return true
      }

      // GET /admin/api/pool
      if (pathname === '/admin/api/pool') {
        if (method !== 'GET') {
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
        if (url.searchParams.get('refresh') === '1') {
          await pool.refresh({ force: true })
        }
        sendAdminJson(res, 200, { pool: pool.snapshot() })
        return true
      }

      // POST /admin/api/pool/refresh
      if (pathname === '/admin/api/pool/refresh') {
        if (method !== 'POST') {
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
        const snap = await pool.refresh({ force: true })
        sendAdminJson(res, 200, { pool: snap })
        return true
      }

      // POST /admin/api/pool/clear-state
      if (pathname === '/admin/api/pool/clear-state') {
        if (method !== 'POST') {
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
        const bodyRes = await readOptionalJsonBody(req)
        if (!bodyRes.ok) {
          sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
          return true
        }
        const target = typeof bodyRes.data.accountId === 'string' && bodyRes.data.accountId.trim().length > 0
          ? bodyRes.data.accountId.trim()
          : 'all'
        pool.clearAccountState(target)
        sendAdminJson(res, 200, { cleared: target, pool: pool.snapshot() })
        return true
      }

      // POST /admin/api/checkin (batch check-in across all supported accounts)
      if (pathname === '/admin/api/checkin') {
        if (method !== 'POST') {
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
        const results = await pool.runAutoCheckin('手动批量')
        sendAdminJson(res, 200, { results, pool: pool.snapshot() })
        return true
      }

      // /admin/api/accounts
      if (pathname === '/admin/api/accounts') {
        if (method === 'GET') {
          sendAdminJson(res, 200, { accounts: buildAccountsView() })
          return true
        }
        if (method === 'POST') {
          const bodyRes = await readOptionalJsonBody(req)
          if (!bodyRes.ok) {
            sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
            return true
          }
          const platformId = typeof bodyRes.data.platform === 'string' ? bodyRes.data.platform.trim() : ''
          if (platformId.length === 0) {
            sendAdminError(res, 400, 'invalid_request', 'Field "platform" is required')
            return true
          }
          const platform = getPlatform(platformId)
          if (!platform) {
            sendAdminError(res, 400, 'unknown_platform', `Unknown platform: ${platformId}`)
            return true
          }
          const label = typeof bodyRes.data.label === 'string' ? bodyRes.data.label.trim() : ''
          const account = storage.addAccount({ platform: platformId, label })
          pool.snapshot()

          const startLogin = bodyRes.data.startLogin !== false
          let login
          if (startLogin) {
            try {
              login = await triggerLogin(account, platform, bodyRes.data.openBrowser === true)
            } catch (loginErr) {
              login = {
                accountId: account.id,
                started: false,
                pending: false,
                url: '',
                error: redactSecrets(loginErr instanceof Error ? loginErr.message : String(loginErr))
              }
            }
          }
          sendAdminJson(res, 201, { account, ...(login ? { login } : {}) })
          return true
        }
        sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
        return true
      }

      // /admin/api/accounts/:id[/action[/subaction]]
      if (pathname.startsWith('/admin/api/accounts/')) {
        const rest = pathname.slice('/admin/api/accounts/'.length)
        const parts = rest.split('/')
        if (parts.length >= 1 && parts.length <= 3) {
          const accountId = decodePathSegment(parts[0])
          if (!accountId) {
            sendAdminError(res, 400, 'invalid_request', 'Invalid account id')
            return true
          }
          const action = parts[1]
          const subaction = parts[2]

          const existing = storage.getAccount(accountId)
          if (!existing) {
            sendAdminError(res, 404, 'not_found', `Account "${accountId}" not found`)
            return true
          }

          if (action === 'models') {
            const platform = getPlatform(existing.platform)
            if (!platform) {
              sendAdminError(res, 400, 'unknown_platform', `Platform "${existing.platform}" not registered`)
              return true
            }
            if (subaction === undefined) {
              if (method !== 'GET') {
                sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
                return true
              }
              const refresh = url.searchParams.get('refresh') === '1'
              const view = await buildAccountModelsView(existing, platform, { refresh })
              sendAdminJson(res, 200, view)
              return true
            }
            if (subaction === 'probe') {
              if (method !== 'POST') {
                sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
                return true
              }
              if (!storage.hasCredential(existing.id)) {
                sendAdminError(res, 400, 'not_logged_in', `Account "${accountId}" is not logged in`)
                return true
              }
              if (typeof platform.sweepModels !== 'function') {
                sendAdminError(res, 400, 'unsupported', `Platform "${existing.platform}" does not support availability probe`)
                return true
              }
              const bodyRes = await readOptionalJsonBody(req)
              if (!bodyRes.ok) {
                sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
                return true
              }
              let targetIds = Array.isArray(bodyRes.data.modelIds)
                ? bodyRes.data.modelIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
                : []
              if (targetIds.length === 0) {
                const current = await platform.listModels(existing, { refresh: true, logger })
                targetIds = current.map((m) => m.id)
              }
              const sweep = await platform.sweepModels(existing, targetIds, { logger })
              const view = await buildAccountModelsView(existing, platform, { refresh: true })
              sendAdminJson(res, 200, { ...view, probedCount: sweep?.results?.length ?? 0 })
              return true
            }
            if (subaction === 'prefs') {
              if (method !== 'PATCH') {
                sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
                return true
              }
              if (typeof platform.setModelsEnabled !== 'function') {
                sendAdminError(res, 400, 'unsupported', `Platform "${existing.platform}" does not support model prefs`)
                return true
              }
              const bodyRes = await readOptionalJsonBody(req)
              if (!bodyRes.ok) {
                sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
                return true
              }
              const ids = Array.isArray(bodyRes.data.ids)
                ? bodyRes.data.ids.filter((id) => typeof id === 'string' && id.trim().length > 0)
                : []
              if (typeof bodyRes.data.enabled !== 'boolean') {
                sendAdminError(res, 400, 'invalid_request', 'Field "enabled" must be a boolean')
                return true
              }
              const prevPrefs = typeof platform.getModelPrefs === 'function' ? platform.getModelPrefs() : { updatedAt: 0 }
              if (prevPrefs.updatedAt === 0 && bodyRes.data.enabled === false && Array.isArray(bodyRes.data.allIds) && bodyRes.data.allIds.length > 0) {
                platform.setModelsEnabled(bodyRes.data.allIds, true)
              }
              const saved = platform.setModelsEnabled(ids, bodyRes.data.enabled)
              const nextPrefs = typeof platform.getModelPrefs === 'function' ? platform.getModelPrefs() : { enabled: [], updatedAt: Date.now() }
              sendAdminJson(res, 200, { ok: saved.saved === true, enabledIds: nextPrefs.enabled, updatedAt: nextPrefs.updatedAt })
              return true
            }
          }

          if (subaction !== undefined) {
            sendAdminError(res, 404, 'not_found', `Unknown admin route: ${method} ${pathname}`)
            return true
          }

          if (action === undefined) {
            if (method === 'PATCH') {
              const bodyRes = await readOptionalJsonBody(req)
              if (!bodyRes.ok) {
                sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
                return true
              }
              const patch = {}
              if ('label' in bodyRes.data) patch.label = bodyRes.data.label
              if ('enabled' in bodyRes.data) patch.enabled = bodyRes.data.enabled
              const updated = storage.updateAccount(accountId, patch)
              pool.snapshot()
              sendAdminJson(res, 200, { account: updated })
              return true
            }
            if (method === 'DELETE') {
              pendingLoginMeta.delete(accountId)
              const platform = getPlatform(existing.platform)
              if (platform && typeof platform.logout === 'function') {
                try {
                  await platform.logout(existing, { logger })
                } catch {
                  // Continue cleanup even if platform logout throws
                }
              }
              storage.deleteCredential(accountId)
              storage.removeAccount(accountId)
              pool.snapshot()
              sendAdminJson(res, 200, { removed: true, accountId })
              return true
            }
            sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
            return true
          }

          if (action === 'login') {
            if (method !== 'POST') {
              sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
              return true
            }
            const bodyRes = await readOptionalJsonBody(req)
            if (!bodyRes.ok) {
              sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
              return true
            }
            const platform = getPlatform(existing.platform)
            if (!platform) {
              sendAdminError(res, 400, 'unknown_platform', `Platform "${existing.platform}" not registered`)
              return true
            }
            const login = await triggerLogin(existing, platform, bodyRes.data.openBrowser === true)
            sendAdminJson(res, 200, login)
            return true
          }

          if (action === 'logout') {
            if (method !== 'POST') {
              sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
              return true
            }
            pendingLoginMeta.delete(accountId)
            const platform = getPlatform(existing.platform)
            if (platform && typeof platform.logout === 'function') {
              await platform.logout(existing, { logger })
            } else {
              storage.deleteCredential(accountId)
            }
            await pool.refresh({ force: true, accountId }).catch(() => {})
            sendAdminJson(res, 200, { ok: true, accountId })
            return true
          }

          if (action === 'checkin') {
            if (method !== 'POST') {
              sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
              return true
            }
            const outcome = await pool.claimCheckin(accountId, '手动')
            sendAdminJson(res, 200, { outcome, pool: pool.snapshot() })
            return true
          }
        }
      }

      // /admin/api/keys
      if (pathname === '/admin/api/keys') {
        if (method === 'GET') {
          const settings = storage.readSettings()
          sendAdminJson(res, 200, {
            keys: (settings.apiKeys ?? []).map(sanitizeApiKeyRecord)
          })
          return true
        }
        if (method === 'POST') {
          const bodyRes = await readOptionalJsonBody(req)
          if (!bodyRes.ok) {
            sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
            return true
          }
          const name = bodyRes.data.name
          const keyOpts = {}
          if (bodyRes.data.rateLimitRpm !== undefined && bodyRes.data.rateLimitRpm !== null && bodyRes.data.rateLimitRpm !== '') {
            keyOpts.rateLimitRpm = Number(bodyRes.data.rateLimitRpm)
          }
          const { keyRecord, plaintextKey } = storage.createApiKey(name, keyOpts)
          sendAdminJson(res, 201, {
            key: sanitizeApiKeyRecord(keyRecord),
            plaintextKey
          })
          return true
        }
        sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
        return true
      }

      // /admin/api/keys/:id
      if (pathname.startsWith('/admin/api/keys/')) {
        const rawId = pathname.slice('/admin/api/keys/'.length)
        if (!rawId.includes('/')) {
          const keyId = decodePathSegment(rawId)
          if (!keyId) {
            sendAdminError(res, 400, 'invalid_request', 'Invalid key id')
            return true
          }
          if (method === 'PATCH') {
            const bodyRes = await readOptionalJsonBody(req)
            if (!bodyRes.ok) {
              sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
              return true
            }
            const updated = storage.setApiKeyEnabled(keyId, bodyRes.data.enabled)
            if (!updated) {
              sendAdminError(res, 404, 'not_found', `API key "${keyId}" not found`)
              return true
            }
            sendAdminJson(res, 200, { key: sanitizeApiKeyRecord(updated) })
            return true
          }
          if (method === 'DELETE') {
            const resRevoke = storage.revokeApiKey(keyId)
            if (!resRevoke.revoked) {
              sendAdminError(res, 404, 'not_found', `API key "${keyId}" not found`)
              return true
            }
            sendAdminJson(res, 200, { revoked: true, id: keyId })
            return true
          }
          sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
          return true
        }
      }

      // /admin/api/settings
      if (pathname === '/admin/api/settings') {
        if (method === 'GET') {
          const settings = storage.readSettings()
          const hostHeader = req.headers.host || `${settings.server.bindHost}:${settings.server.port}`
          sendAdminJson(res, 200, {
            settings: sanitizeSettings(settings),
            gatewayUrl: `http://${hostHeader}/v1`
          })
          return true
        }
        if (method === 'PATCH') {
          const bodyRes = await readOptionalJsonBody(req)
          if (!bodyRes.ok) {
            sendAdminError(res, bodyRes.status, bodyRes.code, bodyRes.message)
            return true
          }
          const prev = storage.readSettings()
          const patch = {}
          if (bodyRes.data.server !== undefined) {
            if (typeof bodyRes.data.server !== 'object' || bodyRes.data.server === null || Array.isArray(bodyRes.data.server)) {
              sendAdminError(res, 400, 'invalid_request', 'settings.server must be an object')
              return true
            }
            if (bodyRes.data.server.bindHost !== undefined) {
              if (!isLoopbackHost(bodyRes.data.server.bindHost)) {
                sendAdminError(res, 400, 'forbidden_bind_host', 'Red Line 2: bindHost must be loopback (127.0.0.1 / localhost / ::1)')
                return true
              }
            }
            patch.server = bodyRes.data.server
          }
          if (bodyRes.data.failover !== undefined) patch.failover = bodyRes.data.failover
          if (bodyRes.data.refresh !== undefined) patch.refresh = bodyRes.data.refresh

          const updated = storage.updateSettings(patch)
          const restartRequired =
            updated.server.bindHost !== prev.server.bindHost ||
            updated.server.port !== prev.server.port
          sendAdminJson(res, 200, {
            settings: sanitizeSettings(updated),
            restartRequired
          })
          return true
        }
        sendAdminError(res, 405, 'method_not_allowed', `Method ${method} not allowed`)
        return true
      }

      sendAdminError(res, 404, 'not_found', `Unknown admin route: ${method} ${pathname}`)
      return true
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        sendAdminError(res, 400, 'invalid_request', error.message)
        return true
      }
      const msg = redactSecrets(error instanceof Error ? error.message : String(error))
      logger.error(`Admin API 异常 ${method} ${pathname}: ${msg}`)
      sendAdminError(res, 500, 'internal_error', msg)
      return true
    }
  }
}
