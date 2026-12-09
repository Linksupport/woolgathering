/**
 * WorkBuddy plugin authentication protocol, token lifecycle, and decoupled keepalive.
 *
 *   POST /v2/plugin/auth/state?platform=…   -> { state, authUrl }
 *   GET  /v2/plugin/auth/token?state=…      -> { accessToken, refreshToken, … }
 *   GET  /v2/plugin/login/account?state=…   -> { uid, nickname, enterpriseId, … }
 *   POST /v2/plugin/auth/token/refresh      -> rotated tokens
 *
 * Secrets live exclusively in `credentials.json` (`#core/storage/credentials`) and
 * non-secret profile metadata lives in `accounts.json` (`#core/storage/accounts`).
 * `updatedAt` in `credentials.json` strictly records the last token issue/renewal
 * timestamp so `freshToken()` can apply 10m soft async / 18m hard sync keepalive
 * independently of balance polling.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import {
  STATE_TIMEOUT_MS,
  formatWhen,
  readString,
  requestJson,
  responseCode,
  responseData,
  responseMessage,
  sleep,
  tokenExpiryMs,
  tokenNickname
} from '#core/http/client'
import { createLogger } from '#core/logger'
import { getAccount, listAccounts, updateAccount } from '#core/storage/accounts'
import {
  deleteCredential,
  getCredentialSummary,
  hasCredential,
  readCredentialSecret,
  setCredential,
  updateCredential
} from '#core/storage/credentials'
import { woolgatheringHome } from '#core/storage/paths'
import { readSettings } from '#core/storage/settings'
import { clearLoggedOut, markLoggedOut } from '#platforms/workbuddy/shared/catalog/model-prefs'

export const TOKEN_SOFT_KEEPALIVE_MS = 10 * 60_000
export const TOKEN_HARD_EXPIRE_MS = 18 * 60_000
export const REFRESH_SKEW_MS = 24 * 3600_000
export const LOGIN_TIMEOUT_MS = 5 * 60_000
export const POLL_INTERVAL_MS = 1_500

const AUTH_STATE_PATH = '/v2/plugin/auth/state'
const AUTH_TOKEN_PATH = '/v2/plugin/auth/token'
const AUTH_REFRESH_PATH = '/v2/plugin/auth/token/refresh'
const LOGIN_ACCOUNT_PATH = '/v2/plugin/login/account'
const CODE_TOKEN_NOT_READY = 11217

/** @type {Map<string, { url: string, startedAt: number, done?: Promise<object> }>} */
export const pendingLogins = new Map()

const generations = new Map()
const refreshInFlight = new Map()

function resolveLogger(config, options = {}) {
  if (options?.logger) return options.logger
  const prefix = typeof config?.id === 'string' && config.id.length > 0 ? `[${config.id}]` : '[workbuddy]'
  return createLogger({ prefix })
}

function registerTokens(logger, accessToken, refreshToken) {
  if (typeof accessToken === 'string' && accessToken.length > 0) {
    logger?.registerSecret?.(accessToken)
  }
  if (typeof refreshToken === 'string' && refreshToken.length > 0) {
    logger?.registerSecret?.(refreshToken)
  }
}

function authHeaders(config, extra = {}) {
  return {
    ...(typeof config?.apiDomain === 'string' && config.apiDomain.length > 0 ? { 'X-Domain': config.apiDomain } : {}),
    ...(typeof config?.userAgent === 'string' && config.userAgent.length > 0 ? { 'User-Agent': config.userAgent } : {}),
    ...extra
  }
}

function resolvePositiveMs(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate
    }
  }
  return undefined
}

function configuredSoftKeepaliveMs() {
  try {
    return readSettings()?.refresh?.tokenKeepaliveIntervalMs
  } catch {
    return undefined
  }
}

export function resolveAccountId(accountOrId) {
  if (typeof accountOrId === 'string') return accountOrId.trim()
  if (typeof accountOrId === 'object' && accountOrId !== null && typeof accountOrId.id === 'string') {
    return accountOrId.id.trim()
  }
  return ''
}

export function authGeneration(accountOrId) {
  const accountId = resolveAccountId(accountOrId)
  return accountId.length > 0 ? (generations.get(accountId) ?? 0) : 0
}

export function bumpAuthGeneration(accountOrId) {
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) return 0
  const next = (generations.get(accountId) ?? 0) + 1
  generations.set(accountId, next)
  pendingLogins.delete(accountId)
  return next
}

export function pendingRefreshCount() {
  return refreshInFlight.size
}

export async function awaitPendingRefreshes() {
  while (refreshInFlight.size > 0) {
    await Promise.allSettled([...refreshInFlight.values()])
  }
}

export function openInBrowser(url) {
  if (typeof url !== 'string' || url.length === 0) return false
  if (process.platform === 'win32') {
    try {
      const child = spawn('cmd', ['/c', 'start', '""', `"${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true
      })
      child.on('error', () => {})
      child.unref()
      return true
    } catch {
      return false
    }
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

export function decorateAuthUrl(authUrl, config = {}) {
  try {
    const url = new URL(authUrl)
    url.searchParams.set('version', config?.version ?? '5.5.2')
    url.searchParams.set('loginSessionId', randomUUID())
    return url.toString()
  } catch {
    return typeof authUrl === 'string' ? authUrl : ''
  }
}

async function fetchAuthState(config) {
  const platform = config?.loginPlatform ?? config?.platform ?? 'workbuddy'
  const url = `${config.endpoint}${AUTH_STATE_PATH}?platform=${encodeURIComponent(platform)}`
  const headers = authHeaders(config, {
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true'
  })
  const { status, json } = await requestJson('POST', url, headers, { timeoutMs: STATE_TIMEOUT_MS })
  if (status !== 200) {
    throw new Error(`auth/state HTTP ${status}${responseMessage(json) ? `: ${responseMessage(json)}` : ''}`)
  }
  const data = responseData(json)
  const state = readString(data, 'state')
  const authUrl = readString(data, 'authUrl')
  if (state.length === 0) throw new Error('auth/state 响应缺少 state')
  if (authUrl.length === 0) throw new Error('auth/state 响应缺少 authUrl')
  return { state, authUrl }
}

async function pollAuthToken(config, state, options = {}, isStillValid = () => true) {
  const pollIntervalMs = typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 0
    ? options.pollIntervalMs
    : POLL_INTERVAL_MS
  const loginTimeoutMs = typeof options.loginTimeoutMs === 'number' && Number.isFinite(options.loginTimeoutMs) && options.loginTimeoutMs > 0
    ? options.loginTimeoutMs
    : LOGIN_TIMEOUT_MS
  const url = `${config.endpoint}${AUTH_TOKEN_PATH}?state=${encodeURIComponent(state)}`
  const headers = authHeaders(config, { 'X-No-Authorization': 'true' })
  const deadline = Date.now() + loginTimeoutMs

  for (;;) {
    if (!isStillValid()) return undefined
    if (Date.now() >= deadline) throw new Error('登录超时（5 分钟）')
    if (pollIntervalMs > 0) await sleep(pollIntervalMs)
    if (!isStillValid()) return undefined

    const { status, json } = await requestJson('GET', url, headers)
    if (status === 200) {
      const data = responseData(json)
      if (data === undefined) continue
      const accessToken = readString(data, 'accessToken')
      if (accessToken.length === 0) continue
      return {
        accessToken,
        refreshToken: readString(data, 'refreshToken'),
        expiresIn: typeof data.expiresIn === 'number' ? data.expiresIn : 0,
        refreshExpiresIn: typeof data.refreshExpiresIn === 'number' ? data.refreshExpiresIn : 0,
        domain: readString(data, 'domain')
      }
    }
    if (responseCode(json) === CODE_TOKEN_NOT_READY) continue
    throw new Error(`auth/token HTTP ${status}${responseMessage(json) ? `: ${responseMessage(json)}` : ''}`)
  }
}

async function fetchAccountProfile(config, token, state) {
  const url = `${config.endpoint}${LOGIN_ACCOUNT_PATH}?state=${encodeURIComponent(state)}`
  const headers = authHeaders(config, {
    'X-Domain': token.domain.length > 0 ? token.domain : config.apiDomain,
    Authorization: `Bearer ${token.accessToken}`,
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true'
  })
  const { status, json } = await requestJson('GET', url, headers)
  if (status !== 200) return { uid: '', nickname: '', enterpriseId: '', accountType: '' }
  const data = responseData(json) ?? {}
  return {
    uid: readString(data, 'uid'),
    nickname: readString(data, 'nickname'),
    enterpriseId: readString(data, 'enterpriseId'),
    accountType: readString(data, 'type')
  }
}

export async function beginLogin(accountOrId, config, options = {}) {
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) {
    throw new Error('accountId must be a non-empty string')
  }

  const existing = pendingLogins.get(accountId)
  if (existing !== undefined) {
    return {
      started: false,
      url: existing.url,
      pending: true,
      done: existing.done ?? Promise.resolve({ ok: false, reason: '登录初始化中' })
    }
  }

  const logger = resolveLogger(config, options)
  const generation = authGeneration(accountId)
  const expectedHome = woolgatheringHome()
  const startedAt = Date.now()

  let resolveDeferredDone
  const deferredDone = new Promise((resolve) => {
    resolveDeferredDone = resolve
  })
  pendingLogins.set(accountId, { url: '', startedAt, done: deferredDone })

  let authUrl
  let state
  try {
    const fetched = await fetchAuthState(config)
    state = fetched.state
    authUrl = decorateAuthUrl(fetched.authUrl, config)
  } catch (error) {
    if (authGeneration(accountId) === generation) {
      pendingLogins.delete(accountId)
    }
    const reason = error instanceof Error ? error.message : String(error)
    resolveDeferredDone({ ok: false, reason })
    throw error
  }

  const isStillValid = () => authGeneration(accountId) === generation && woolgatheringHome() === expectedHome

  if (!isStillValid()) {
    const cancelledOutcome = { ok: false, cancelled: true, reason: '账号已切换' }
    resolveDeferredDone(cancelledOutcome)
    return { started: false, url: '', pending: false, done: deferredDone }
  }

  if (options.open !== false) {
    const openFn = typeof options.openInBrowser === 'function' ? options.openInBrowser : openInBrowser
    openFn(authUrl)
  }

  const done = (async () => {
    try {
      const token = await pollAuthToken(config, state, options, isStillValid)
      if (!token || !isStillValid()) {
        logger.info(`${config?.id ?? 'workbuddy'} ${accountId}: 登录结果已过期（期间退出或切换账号），不写回`)
        return { ok: false, cancelled: true, reason: '账号已切换' }
      }

      registerTokens(logger, token.accessToken, token.refreshToken)

      const account = await fetchAccountProfile(config, token, state)
      if (!isStillValid()) {
        logger.info(`${config?.id ?? 'workbuddy'} ${accountId}: 登录结果已过期（期间退出或切换账号），不写回`)
        return { ok: false, cancelled: true, reason: '账号已切换' }
      }

      const now = Date.now()
      const rawExpiry = token.expiresIn > 0 ? now + token.expiresIn * 1000 : (tokenExpiryMs(token.accessToken) ?? 0)
      const expiresAt = Number.isFinite(rawExpiry) && rawExpiry >= 0 ? rawExpiry : 0
      const rawRefreshExpiry = token.refreshExpiresIn > 0 ? now + token.refreshExpiresIn * 1000 : 0
      const refreshExpiresAt = Number.isFinite(rawRefreshExpiry) && rawRefreshExpiry >= 0 ? rawRefreshExpiry : 0

      setCredential(accountId, {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt,
        refreshExpiresAt,
        domain: token.domain || config.apiDomain || ''
      })

      const nickname = account.nickname.length > 0 ? account.nickname : tokenNickname(token.accessToken)
      const existingAccount = getAccount(accountId)
      if (existingAccount) {
        updateAccount(accountId, {
          uid: account.uid,
          nickname,
          accountType: account.accountType,
          lastLoginAt: now,
          meta: {
            ...(existingAccount.meta ?? {}),
            enterpriseId: account.enterpriseId
          }
        })
      }

      if (typeof config?.id === 'string' && config.id.length > 0) {
        clearLoggedOut(config.id, { dir: options.dataDir })
      }

      const stored = {
        ok: true,
        accountId,
        nickname,
        uid: account.uid,
        expiresAt,
        refreshable: token.refreshToken.length > 0
      }

      logger.info(`${config?.id ?? 'workbuddy'} ${accountId}: 已登录 ${nickname || account.uid || '(未知)'}`)
      await options.onSuccess?.(stored)
      return stored
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: 登录失败 — ${reason}`)
      return { ok: false, reason }
    } finally {
      if (authGeneration(accountId) === generation) {
        pendingLogins.delete(accountId)
      }
    }
  })()

  done.then(resolveDeferredDone, (error) => {
    resolveDeferredDone({ ok: false, reason: error instanceof Error ? error.message : String(error) })
  })

  pendingLogins.set(accountId, { url: authUrl, startedAt, done })
  return { started: true, url: authUrl, pending: false, done }
}

async function performRefresh(accountId, config, options = {}, context = {}) {
  const logger = resolveLogger(config, options)
  const generation = context.generation ?? authGeneration(accountId)
  const expectedHome = context.expectedHome ?? woolgatheringHome()
  const secret = readCredentialSecret(accountId)

  if (!secret || typeof secret.refreshToken !== 'string' || secret.refreshToken.length === 0) {
    return { refreshed: false, reason: '未登录' }
  }
  if (typeof secret.accessToken !== 'string' || secret.accessToken.length === 0) {
    return { refreshed: false, reason: '缺少访问令牌' }
  }

  registerTokens(logger, secret.accessToken, secret.refreshToken)

  const expiresAt = typeof secret.expiresAt === 'number' && Number.isFinite(secret.expiresAt) ? secret.expiresAt : 0
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const lazy = options.force !== true && options.rotate !== true
  if (lazy && expiresAt > 0 && expiresAt - now > REFRESH_SKEW_MS) {
    return { refreshed: false, reason: '仍然有效' }
  }

  const domain = secret.domain || config?.apiDomain || ''
  const headers = authHeaders(config, {
    ...(domain.length > 0 ? { 'X-Domain': domain } : {}),
    Authorization: `Bearer ${secret.accessToken}`,
    'X-Refresh-Token': secret.refreshToken,
    'X-Auth-Refresh-Source': 'ide-main'
  })

  let status
  let json
  try {
    ({ status, json } = await requestJson('POST', `${config.endpoint}${AUTH_REFRESH_PATH}`, headers))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: 续期请求异常 — ${reason}`)
    return { refreshed: false, reason }
  }

  if (status !== 200) {
    const message = responseMessage(json)
    logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: 续期失败 HTTP ${status}${message.length > 0 ? `: ${message}` : ''}`)
    return { refreshed: false, reason: `HTTP ${status}` }
  }

  const data = responseData(json) ?? {}
  const nextAccess = readString(data, 'accessToken')
  if (nextAccess.length === 0) {
    logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: 续期响应为空`)
    return { refreshed: false, reason: '续期响应为空' }
  }

  registerTokens(logger, nextAccess, readString(data, 'refreshToken'))

  if (authGeneration(accountId) !== generation || woolgatheringHome() !== expectedHome) {
    logger.info(`${config?.id ?? 'workbuddy'} ${accountId}: 续期结果已过期（期间退出或切换账号），不写回`)
    return { refreshed: false, reason: '账号或环境已切换' }
  }

  const writeNow = Date.now()
  const nextRefresh = readString(data, 'refreshToken')
  const expiresIn = typeof data.expiresIn === 'number' ? data.expiresIn : 0
  const refreshExpiresIn = typeof data.refreshExpiresIn === 'number' ? data.refreshExpiresIn : 0
  const rawNextExpiresAt = expiresIn > 0 ? writeNow + expiresIn * 1000 : (tokenExpiryMs(nextAccess) ?? 0)
  const nextExpiresAt = Number.isFinite(rawNextExpiresAt) && rawNextExpiresAt >= 0 ? rawNextExpiresAt : 0
  const rawNextRefreshExpiresAt = refreshExpiresIn > 0 ? writeNow + refreshExpiresIn * 1000 : (secret.refreshExpiresAt ?? 0)
  const nextRefreshExpiresAt = Number.isFinite(rawNextRefreshExpiresAt) && rawNextRefreshExpiresAt >= 0 ? rawNextRefreshExpiresAt : 0
  const nextDomain = readString(data, 'domain') || domain

  updateCredential(accountId, {
    accessToken: nextAccess,
    refreshToken: nextRefresh.length > 0 ? nextRefresh : secret.refreshToken,
    expiresAt: nextExpiresAt,
    refreshExpiresAt: nextRefreshExpiresAt,
    domain: nextDomain
  })

  logger.info(`${config?.id ?? 'workbuddy'} ${accountId}: 访问令牌已续期`)
  return { refreshed: true }
}

export async function refreshAccount(accountOrId, config, options = {}) {
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) {
    return { refreshed: false, reason: '缺少账号 ID' }
  }
  const expectedHome = woolgatheringHome()
  const generation = authGeneration(accountId)
  const flightKey = `${expectedHome}\0${accountId}\0${generation}`
  const running = refreshInFlight.get(flightKey)
  if (running !== undefined) return running
  const task = performRefresh(accountId, config, options, { expectedHome, generation }).finally(() => {
    if (refreshInFlight.get(flightKey) === task) {
      refreshInFlight.delete(flightKey)
    }
  })
  refreshInFlight.set(flightKey, task)
  return task
}

export async function freshToken(accountOrId, config, options = {}) {
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) return ''

  const secret = readCredentialSecret(accountId)
  if (!secret || typeof secret.accessToken !== 'string' || secret.accessToken.length === 0) {
    return ''
  }

  registerTokens(options.logger, secret.accessToken, secret.refreshToken)

  const softMs = resolvePositiveMs(
    options.softKeepaliveMs,
    options.tokenKeepaliveIntervalMs,
    configuredSoftKeepaliveMs(),
    TOKEN_SOFT_KEEPALIVE_MS
  )
  const hardMs = resolvePositiveMs(options.hardExpireMs, TOKEN_HARD_EXPIRE_MS)
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const hasUpdatedAt = typeof secret.updatedAt === 'number' && Number.isFinite(secret.updatedAt) && secret.updatedAt > 0
  const age = hasUpdatedAt ? now - secret.updatedAt : Number.POSITIVE_INFINITY
  const expiresAt = secret.expiresAt > 0 ? secret.expiresAt : (tokenExpiryMs(secret.accessToken) ?? 0)
  const jwtExpired = expiresAt > 0 && now >= expiresAt

  if (!hasUpdatedAt || jwtExpired || age > hardMs) {
    await refreshAccount(accountId, config, { ...options, rotate: true }).catch(() => undefined)
    const refreshed = readCredentialSecret(accountId)
    registerTokens(options.logger, refreshed?.accessToken, refreshed?.refreshToken)
    return refreshed?.accessToken ?? ''
  }

  if (age >= softMs && age <= hardMs) {
    if (options.backgroundRefresh !== false) {
      void refreshAccount(accountId, config, { ...options, rotate: true }).catch(() => {})
    }
    return secret.accessToken
  }

  return secret.accessToken
}

export async function logoutAccount(accountOrId, config, options = {}) {
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) return { loggedOut: false }

  const logger = resolveLogger(config, options)
  bumpAuthGeneration(accountId)
  const { deleted } = deleteCredential(accountId)

  const platformId = config?.id
  if (typeof platformId === 'string' && platformId.length > 0) {
    const accounts = listAccounts({ platform: platformId })
    const anyRemaining = accounts.some((acc) => acc.id !== accountId && hasCredential(acc.id))
    if (!anyRemaining) {
      markLoggedOut(platformId, { dir: options.dataDir })
    }
  }

  logger.info(`${platformId ?? 'workbuddy'} ${accountId}: 已退出登录，凭据已删除`)
  return { loggedOut: deleted }
}

export function accountIdentity(accountOrId) {
  const accountId = resolveAccountId(accountOrId)
  return accountId.length > 0 ? accountId : undefined
}

export function accountStatus(accountOrId, config) {
  const accountId = resolveAccountId(accountOrId)
  const summary = accountId.length > 0 ? getCredentialSummary(accountId) : undefined
  const account = accountId.length > 0 ? getAccount(accountId) : undefined
  const pending = accountId.length > 0 && pendingLogins.has(accountId)
  const label = config?.displayName || config?.id || 'WorkBuddy'

  let nickname = typeof account?.nickname === 'string' && account.nickname.length > 0 ? account.nickname : ''
  const uid = typeof account?.uid === 'string' ? account.uid : ''
  let expiresAt = typeof summary?.expiresAt === 'number' ? summary.expiresAt : 0
  const updatedAt = typeof summary?.updatedAt === 'number' ? summary.updatedAt : 0
  const refreshable = summary?.hasRefreshToken === true

  if (summary?.hasAccessToken && (nickname.length === 0 || expiresAt <= 0)) {
    const secret = readCredentialSecret(accountId)
    if (secret?.accessToken) {
      if (nickname.length === 0) nickname = tokenNickname(secret.accessToken)
      if (expiresAt <= 0) expiresAt = tokenExpiryMs(secret.accessToken) ?? 0
    }
  }

  if (!summary?.hasAccessToken) {
    return {
      loggedIn: false,
      expired: false,
      refreshable: false,
      nickname,
      uid,
      expiresAt: 0,
      updatedAt,
      pending,
      text: `${label} (${accountId || 'unknown'}): 未登录${pending ? ' — 浏览器授权进行中' : ''}`
    }
  }

  const expired = expiresAt > 0 && Date.now() >= expiresAt
  const loggedIn = !expired
  const displayNick = nickname.length > 0 ? nickname : '(未知)'

  return {
    loggedIn,
    expired,
    refreshable,
    nickname,
    uid,
    expiresAt,
    updatedAt,
    pending,
    text: `${label} (${accountId}): ${expired ? '已过期' : '已登录'}，账号 ${displayNick}，到期 ${formatWhen(expiresAt)}，可续期：${refreshable ? '是' : '否'}`
  }
}
