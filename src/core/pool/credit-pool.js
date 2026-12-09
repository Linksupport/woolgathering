/**
 * Platform-agnostic multi-account credit pool with unit-safe grouping,
 * integrated daily check-in scheduling, failure isolation, and failover state.
 *
 * Architectural invariants:
 * - Lives in `src/core/pool/` and NEVER imports `#platforms/*`, `#gateway/*`,
 *   or `#web/*`. Platform implementations are injected via `getPlatform`.
 * - Strictly groups accounts by `${platform}/${unit}`; balances across
 *   different platforms or units are NEVER summed together.
 * - Every upstream call is isolated per account: one broken account never
 *   breaks pool aggregation or other accounts.
 * - Auto check-in (startup + local midnight) always triggers a forced pool
 *   refresh afterward so updated balances and exhaustion recovery appear
 *   immediately.
 */

import { msUntilNextMidnight } from '#core/http/client'
import { createLogger } from '#core/logger'
import { listAccounts as defaultListAccounts } from '#core/storage/accounts'
import { hasCredential as defaultHasCredential } from '#core/storage/credentials'
import { readSettings as defaultReadSettings } from '#core/storage/settings'

import { createSessionAffinity } from './affinity.js'
import { clampCooldownUntil, selectAccount } from './failover.js'

export const DEFAULT_POOL_TTL_MS = 60_000
export const DEFAULT_CHECKIN_BOOT_DELAY_MS = 15_000
export const DEFAULT_MAX_HISTORY = 20

const roundCredits = (value) => Math.round(value * 100) / 100

function normalizeRemaining(creditsRes) {
  if (typeof creditsRes?.remaining === 'number' && Number.isFinite(creditsRes.remaining)) {
    return roundCredits(creditsRes.remaining)
  }
  if (typeof creditsRes?.total === 'number' && Number.isFinite(creditsRes.total)) {
    return roundCredits(creditsRes.total)
  }
  return 0
}

function normalizeDaily(creditsRes) {
  if (typeof creditsRes?.daily === 'number' && Number.isFinite(creditsRes.daily)) {
    return roundCredits(creditsRes.daily)
  }
  return 0
}

function inspectPackageUnits(creditsRes, defaultUnit) {
  const packages = Array.isArray(creditsRes?.packages) ? creditsRes.packages : []
  const units = new Set()
  for (const pkg of packages) {
    if (typeof pkg?.unit === 'string' && pkg.unit.trim().length > 0) {
      units.add(pkg.unit.trim())
    }
  }
  const declared = typeof creditsRes?.unit === 'string' && creditsRes.unit.trim().length > 0
    ? creditsRes.unit.trim()
    : (units.size === 1 ? [...units][0] : defaultUnit)
  const mixedUnits = units.size > 1 || (units.size === 1 && !units.has(declared))
  return { unit: declared || 'credits', mixedUnits, units: [...units] }
}

function deriveStatus(entry, now, activeAccountId) {
  if (entry.enabled === false) return 'disabled'
  if (entry.loggedIn !== true) return 'logged_out'
  if (entry.exhausted === true || (entry.ok === true && entry.remaining <= 0)) return 'exhausted'
  if (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now) return 'cooling'
  if (entry.ok === false && entry.at > 0) return 'error'
  if (entry.at === 0) return 'unknown'
  if (entry.id === activeAccountId) return 'active'
  return 'ready'
}

export class CreditPool {
  /**
   * @param {object} options
   * @param {(platformId: string) => object | undefined} options.getPlatform
   * @param {() => Array<object>} [options.listAccounts]
   * @param {(accountId: string) => boolean} [options.hasCredential]
   * @param {() => object} [options.readSettings]
   * @param {(accountId: string, modelId: string) => boolean} [options.isModelDenied]
   * @param {number} [options.ttlMs]
   * @param {number} [options.checkinBootDelayMs]
   * @param {boolean} [options.autoCheckin]
   * @param {number} [options.maxHistory]
   * @param {object} [options.logger]
   * @param {() => number} [options.now]
   * @param {object} [options.affinity]
   */
  constructor(options = {}) {
    if (typeof options.getPlatform !== 'function') {
      throw new TypeError('CreditPool requires options.getPlatform(platformId)')
    }
    this.getPlatform = options.getPlatform
    this.listAccounts = typeof options.listAccounts === 'function' ? options.listAccounts : defaultListAccounts
    this.hasCredential = typeof options.hasCredential === 'function' ? options.hasCredential : defaultHasCredential
    this.readSettings = typeof options.readSettings === 'function' ? options.readSettings : defaultReadSettings
    this.externalIsModelDenied = typeof options.isModelDenied === 'function' ? options.isModelDenied : undefined
    this.ttlMsOverride = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : undefined
    this.checkinBootDelayMs = typeof options.checkinBootDelayMs === 'number' && options.checkinBootDelayMs >= 0
      ? options.checkinBootDelayMs
      : DEFAULT_CHECKIN_BOOT_DELAY_MS
    this.autoCheckinEnabled = options.autoCheckin !== false
    this.maxHistory = typeof options.maxHistory === 'number' && Number.isInteger(options.maxHistory) && options.maxHistory > 0
      ? options.maxHistory
      : DEFAULT_MAX_HISTORY
    this.logger = options.logger ?? createLogger({ prefix: '[woolgathering:pool]' })
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.affinity = options.affinity ?? createSessionAffinity({ now: this.now })

    /** @type {Map<string, object>} */
    this.entries = new Map()
    /** @type {Map<string, Set<string>>} accountId -> denied model IDs learned at runtime */
    this.deniedModels = new Map()
    this.updatedAt = 0
    this.activeAccountId = null
    this.lastSwitch = null
    this.history = []

    /** @type {Promise<object> | undefined} */
    this.inFlight = undefined
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.refreshTimer = undefined
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.bootCheckinTimer = undefined
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.midnightCheckinTimer = undefined
    this.started = false
  }

  get ttlMs() {
    if (this.ttlMsOverride !== undefined) return this.ttlMsOverride
    const configured = this.readSettings?.()?.refresh?.balanceIntervalMs
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= 1000
      ? configured
      : DEFAULT_POOL_TTL_MS
  }

  get autoSwitch() {
    const configured = this.readSettings?.()?.failover?.autoSwitch
    return typeof configured === 'boolean' ? configured : true
  }

  /**
   * Ensure runtime entry exists for `account` while keeping existing cooldown,
   * exhaustion, and last-claim bookkeeping intact.
   */
  #syncAccountMeta(account) {
    const platform = this.getPlatform(account.platform)
    const defaultUnit = platform?.creditUnit || 'credits'
    const checkinCap = platform?.capabilities?.checkin === true
    const loggedIn = this.hasCredential(account.id) === true
    const existing = this.entries.get(account.id)

    const checkin = checkinCap
      ? {
          supported: true,
          active: existing?.checkin?.active ?? false,
          todayCheckedIn: existing?.checkin?.todayCheckedIn ?? false,
          streakDays: existing?.checkin?.streakDays ?? 0,
          todayCredit: existing?.checkin?.todayCredit ?? 0,
          dailyCredit: existing?.checkin?.dailyCredit ?? 0,
          weekProgress: Array.isArray(existing?.checkin?.weekProgress) ? [...existing.checkin.weekProgress] : [],
          lastClaimAt: existing?.checkin?.lastClaimAt ?? (typeof account.meta?.lastCheckin?.at === 'number' ? account.meta.lastCheckin.at : 0),
          lastClaimResult: existing?.checkin?.lastClaimResult ?? (typeof account.meta?.lastCheckin?.result === 'string' ? account.meta.lastCheckin.result : ''),
          lastClaimReason: existing?.checkin?.lastClaimReason ?? (typeof account.meta?.lastCheckin?.reason === 'string' ? account.meta.lastCheckin.reason : '')
        }
      : { supported: false }

    const unit = existing?.unit || defaultUnit
    const next = {
      id: account.id,
      label: account.label || account.nickname || account.id,
      platform: account.platform,
      unit,
      groupKey: `${account.platform}/${unit}`,
      enabled: account.enabled !== false,
      loggedIn,
      ok: loggedIn ? (existing?.ok ?? false) : false,
      remaining: loggedIn ? (existing?.remaining ?? 0) : 0,
      daily: loggedIn ? (existing?.daily ?? 0) : 0,
      mixedUnits: loggedIn ? (existing?.mixedUnits ?? false) : false,
      packageUnits: loggedIn && Array.isArray(existing?.packageUnits) ? [...existing.packageUnits] : [],
      reason: loggedIn ? (existing?.reason ?? '') : '未登录',
      at: existing?.at ?? 0,
      exhausted: loggedIn ? (existing?.exhausted ?? false) : false,
      cooldownUntil: loggedIn ? (existing?.cooldownUntil ?? 0) : 0,
      checkin
    }
    this.entries.set(account.id, next)
    return next
  }

  #syncAllAccountsFromStorage() {
    const accounts = this.listAccounts() ?? []
    const currentIds = new Set()
    for (const account of accounts) {
      if (!account || typeof account.id !== 'string' || account.id.length === 0) continue
      currentIds.add(account.id)
      this.#syncAccountMeta(account)
    }
    // Prune accounts deleted from storage
    for (const id of [...this.entries.keys()]) {
      if (!currentIds.has(id)) {
        this.entries.delete(id)
        this.deniedModels.delete(id)
        this.affinity.invalidateAccount(id)
        if (this.activeAccountId === id) this.activeAccountId = null
      }
    }
    return accounts
  }

  #clearExpiredCooldowns(currentNow) {
    for (const entry of this.entries.values()) {
      if (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > 0 && entry.cooldownUntil <= currentNow) {
        entry.cooldownUntil = 0
      }
    }
  }

  async #refreshSingleAccount(account) {
    const entry = this.#syncAccountMeta(account)
    const currentNow = this.now()
    const platform = this.getPlatform(account.platform)

    if (!entry.enabled) {
      entry.ok = false
      entry.reason = '已停用'
      entry.at = currentNow
      return entry
    }
    if (!entry.loggedIn) {
      entry.ok = false
      entry.remaining = 0
      entry.daily = 0
      entry.exhausted = false
      entry.cooldownUntil = 0
      entry.reason = '未登录'
      entry.at = currentNow
      return entry
    }
    if (!platform) {
      entry.ok = false
      entry.reason = `未知平台: ${account.platform}`
      entry.at = currentNow
      return entry
    }

    const defaultUnit = platform.creditUnit || 'credits'
    const supportsCheckin = platform.capabilities?.checkin === true && typeof platform.getCheckinStatus === 'function'

    const [creditsOutcome, checkinOutcome] = await Promise.all([
      (async () => {
        if (platform.capabilities?.credits === false || typeof platform.getCredits !== 'function') {
          return { ok: false, reason: '该平台不支持余额查询' }
        }
        try {
          return await platform.getCredits(account, { logger: this.logger })
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
      })(),
      (async () => {
        if (!supportsCheckin) return { supported: false }
        try {
          return await platform.getCheckinStatus(account, { logger: this.logger })
        } catch (error) {
          return { supported: true, ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
      })()
    ])

    entry.at = this.now()

    if (creditsOutcome?.ok === true) {
      const { unit, mixedUnits, units } = inspectPackageUnits(creditsOutcome, defaultUnit)
      if (mixedUnits) {
        this.logger.warn(`账号 ${account.id} (${account.platform}) 检测到多种额度单位 (${units.join(', ')})，不计入分组总计，仅单列展示`)
      }
      const remaining = normalizeRemaining(creditsOutcome)
      const daily = normalizeDaily(creditsOutcome)
      entry.ok = true
      entry.unit = unit
      entry.groupKey = `${account.platform}/${unit}`
      entry.remaining = remaining
      entry.daily = daily
      entry.mixedUnits = mixedUnits
      entry.packageUnits = units
      entry.reason = ''
      // Automatic exhaustion recovery (e.g., after midnight check-in or top-up)
      if (entry.exhausted && remaining > 0) {
        entry.exhausted = false
        this.logger.info(`账号 ${account.id} 余额已恢复（${remaining} ${unit}），自动解除耗尽标记`)
      }
    } else {
      entry.ok = false
      entry.reason = String(creditsOutcome?.reason || '余额查询失败')
      this.logger.warn(`账号 ${account.id} (${account.platform}) 余额刷新失败: ${entry.reason}`)
    }

    if (supportsCheckin) {
      const prev = entry.checkin ?? { supported: true }
      if (checkinOutcome?.supported === false) {
        entry.checkin = { supported: false }
      } else if (checkinOutcome?.ok === true) {
        entry.checkin = {
          supported: true,
          active: checkinOutcome.active === true,
          todayCheckedIn: checkinOutcome.todayCheckedIn === true,
          streakDays: typeof checkinOutcome.streakDays === 'number' ? checkinOutcome.streakDays : 0,
          todayCredit: typeof checkinOutcome.todayCredit === 'number' ? checkinOutcome.todayCredit : 0,
          dailyCredit: typeof checkinOutcome.dailyCredit === 'number' ? checkinOutcome.dailyCredit : 0,
          weekProgress: Array.isArray(checkinOutcome.weekProgress) ? [...checkinOutcome.weekProgress] : [],
          lastClaimAt: prev.lastClaimAt ?? 0,
          lastClaimResult: prev.lastClaimResult ?? '',
          lastClaimReason: prev.lastClaimReason ?? ''
        }
      } else {
        entry.checkin = {
          ...prev,
          supported: true,
          lastClaimReason: prev.lastClaimReason || String(checkinOutcome?.reason || '')
        }
      }
    } else {
      entry.checkin = { supported: false }
    }

    return entry
  }

  /**
   * Refresh all accounts (or one account when `accountId` is supplied).
   * Full refreshes are deduplicated via single-flight `inFlight` Promise and
   * gated by `ttlMs` unless `force: true`.
   *
   * @param {{ force?: boolean, accountId?: string }} [options]
   * @returns {Promise<object>}
   */
  async refresh(options = {}) {
    const force = options.force === true
    const targetId = typeof options.accountId === 'string' && options.accountId.length > 0
      ? options.accountId
      : undefined

    if (targetId !== undefined) {
      const accounts = this.#syncAllAccountsFromStorage()
      const target = accounts.find((account) => account.id === targetId)
      if (target) {
        await this.#refreshSingleAccount(target)
        this.updatedAt = this.now()
      }
      return this.snapshot()
    }

    const currentNow = this.now()
    if (!force && this.updatedAt > 0 && currentNow - this.updatedAt < this.ttlMs) {
      this.#syncAllAccountsFromStorage()
      return this.snapshot()
    }

    if (this.inFlight !== undefined) {
      return this.inFlight
    }

    const task = (async () => {
      const accounts = this.#syncAllAccountsFromStorage()
      await Promise.all(accounts.map((account) => this.#refreshSingleAccount(account).catch((error) => {
        const entry = this.entries.get(account.id)
        if (entry) {
          entry.ok = false
          entry.reason = error instanceof Error ? error.message : String(error)
          entry.at = this.now()
        }
      })))
      this.updatedAt = this.now()
      return this.snapshot()
    })().finally(() => {
      this.inFlight = undefined
    })

    this.inFlight = task
    return task
  }

  /**
   * Claim daily check-in for one account and refresh pool balances immediately.
   *
   * @param {string} accountId
   * @param {string} [reason]
   * @returns {Promise<object>}
   */
  async claimCheckin(accountId, reason = '手动') {
    const accounts = this.#syncAllAccountsFromStorage()
    const account = accounts.find((item) => item.id === accountId)
    if (!account) {
      return { accountId, ok: false, claimed: false, result: 'failed', reason: `账号不存在: ${accountId}` }
    }
    const outcome = await this.#performCheckinForAccount(account, reason)
    if (outcome.supported !== false) {
      await this.refresh({ force: true, accountId: account.id }).catch(() => {})
    }
    return outcome
  }

  /**
   * Run daily check-in across all enabled, logged-in accounts whose platforms
   * support check-in, then force-refresh the pool so balances update immediately.
   *
   * @param {string} [reason]
   * @returns {Promise<Array<object>>}
   */
  async runAutoCheckin(reason = '自动') {
    const accounts = this.#syncAllAccountsFromStorage()
    const eligible = accounts.filter((account) => {
      if (account.enabled === false) return false
      if (!this.hasCredential(account.id)) return false
      const platform = this.getPlatform(account.platform)
      return platform?.capabilities?.checkin === true && typeof platform.checkin === 'function'
    })

    const outcomes = []
    for (const account of eligible) {
      const outcome = await this.#performCheckinForAccount(account, reason)
      outcomes.push(outcome)
    }

    if (eligible.length > 0) {
      await this.refresh({ force: true }).catch((error) => {
        this.logger.warn(`签到后刷新额度池失败: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return outcomes
  }

  async #performCheckinForAccount(account, reason) {
    const entry = this.#syncAccountMeta(account)
    const platform = this.getPlatform(account.platform)
    if (!platform) {
      return { accountId: account.id, platform: account.platform, supported: false, claimed: false, result: 'failed', reason: `未知平台: ${account.platform}` }
    }
    if (platform.capabilities?.checkin !== true || typeof platform.checkin !== 'function') {
      entry.checkin = { supported: false }
      return { accountId: account.id, platform: account.platform, supported: false, claimed: false, result: 'unsupported', reason: '该平台不支持签到' }
    }
    if (!entry.loggedIn) {
      const at = this.now()
      entry.checkin = {
        ...(entry.checkin ?? { supported: true }),
        supported: true,
        lastClaimAt: at,
        lastClaimResult: 'failed',
        lastClaimReason: '未登录'
      }
      return { accountId: account.id, platform: account.platform, supported: true, claimed: false, result: 'failed', reason: '未登录' }
    }

    const at = this.now()
    try {
      const res = await platform.checkin(account, { logger: this.logger })
      if (res?.supported === false) {
        entry.checkin = { supported: false }
        return { accountId: account.id, platform: account.platform, supported: false, claimed: false, result: 'unsupported', reason: '该平台不支持签到' }
      }
      if (res?.claimed === true) {
        entry.checkin = {
          ...(entry.checkin ?? { supported: true }),
          supported: true,
          todayCheckedIn: true,
          streakDays: typeof res.streakDays === 'number' ? res.streakDays : (entry.checkin?.streakDays ?? 0),
          lastClaimAt: at,
          lastClaimResult: 'claimed',
          lastClaimReason: ''
        }
        this.logger.info(`账号 ${account.id} 自动签到成功（${reason}），获得 ${res.credit ?? 0} 积分`)
        return {
          accountId: account.id,
          platform: account.platform,
          supported: true,
          claimed: true,
          credit: res.credit ?? 0,
          streakDays: res.streakDays ?? 0,
          result: 'claimed',
          reason: ''
        }
      }
      if (res?.already === true) {
        entry.checkin = {
          ...(entry.checkin ?? { supported: true }),
          supported: true,
          todayCheckedIn: true,
          lastClaimAt: at,
          lastClaimResult: 'already',
          lastClaimReason: ''
        }
        return {
          accountId: account.id,
          platform: account.platform,
          supported: true,
          claimed: false,
          already: true,
          result: 'already',
          reason: res.reason || '今天已签到'
        }
      }
      if (res?.inactive === true) {
        const failReason = res.reason || '当前没有可领取的活动'
        entry.checkin = {
          ...(entry.checkin ?? { supported: true }),
          supported: true,
          active: false,
          lastClaimAt: at,
          lastClaimResult: 'inactive',
          lastClaimReason: failReason
        }
        return {
          accountId: account.id,
          platform: account.platform,
          supported: true,
          claimed: false,
          inactive: true,
          result: 'inactive',
          reason: failReason
        }
      }
      const failReason = res?.reason || '签到失败'
      entry.checkin = {
        ...(entry.checkin ?? { supported: true }),
        supported: true,
        lastClaimAt: at,
        lastClaimResult: 'failed',
        lastClaimReason: failReason
      }
      this.logger.warn(`账号 ${account.id} 签到未完成（${reason}）: ${failReason}`)
      return {
        accountId: account.id,
        platform: account.platform,
        supported: true,
        claimed: false,
        result: 'failed',
        reason: failReason
      }
    } catch (error) {
      const failReason = error instanceof Error ? error.message : String(error)
      entry.checkin = {
        ...(entry.checkin ?? { supported: true }),
        supported: true,
        lastClaimAt: at,
        lastClaimResult: 'failed',
        lastClaimReason: failReason
      }
      this.logger.warn(`账号 ${account.id} 签到异常（${reason}）: ${failReason}`)
      return {
        accountId: account.id,
        platform: account.platform,
        supported: true,
        claimed: false,
        result: 'failed',
        reason: failReason
      }
    }
  }

  /**
   * Mark an account as quota-exhausted (`14018`). Automatically clears when a
   * later refresh reads `remaining > 0`.
   */
  markExhausted(accountId, reason = '14018') {
    const entry = this.entries.get(accountId)
    if (entry) {
      entry.exhausted = true
      entry.reason = reason
    }
    this.logger.warn(`账号 ${accountId} 余额耗尽（${reason}）`)
  }

  /**
   * Put an account into rate-window cooldown (`6004`) until `resetAtMs`
   * (clamped to `[now + 10m fallback, now + 24h]`).
   *
   * @returns {number} effective cooldown expiry timestamp (ms)
   */
  setCooldown(accountId, resetAtMs, reason = '6004') {
    const currentNow = this.now()
    const until = clampCooldownUntil(resetAtMs, currentNow)
    const entry = this.entries.get(accountId)
    if (entry) {
      entry.cooldownUntil = until
      entry.reason = reason
    }
    this.logger.warn(`账号 ${accountId} 频率窗口超限（${reason}），冷却至 ${new Date(until).toISOString()}`)
    return until
  }

  /**
   * Clear exhaustion/cooldown flags for one account or `'all'`.
   */
  clearAccountState(accountId = 'all') {
    if (accountId === 'all') {
      for (const entry of this.entries.values()) {
        entry.exhausted = false
        entry.cooldownUntil = 0
        if (entry.ok) entry.reason = ''
      }
      return
    }
    const entry = this.entries.get(accountId)
    if (!entry) return
    entry.exhausted = false
    entry.cooldownUntil = 0
    if (entry.ok) entry.reason = ''
  }

  /**
   * Record that `accountId` lacks permission for `modelId` (`11158` / permission `11102`).
   */
  markModelDenied(accountId, modelId) {
    if (typeof accountId !== 'string' || accountId.length === 0) return
    if (typeof modelId !== 'string' || modelId.length === 0) return
    let set = this.deniedModels.get(accountId)
    if (!set) {
      set = new Set()
      this.deniedModels.set(accountId, set)
    }
    set.add(modelId)
  }

  /**
   * Check whether `accountId` is known to lack permission for `modelId`.
   */
  isModelDenied(accountId, modelId) {
    if (this.deniedModels.get(accountId)?.has(modelId) === true) return true
    if (this.externalIsModelDenied?.(accountId, modelId) === true) return true
    return false
  }

  /** Record the most recently used healthy account for display. */
  recordActive(accountId) {
    if (typeof accountId === 'string' && accountId.length > 0) {
      this.activeAccountId = accountId
    }
  }

  /** Record a failover switch event into `lastSwitch` and bounded `history`. */
  recordSwitch({ from, to, model = '', code = '', reason = '' }) {
    const event = {
      at: this.now(),
      from: String(from ?? ''),
      to: String(to ?? ''),
      model: String(model ?? ''),
      code: String(code ?? ''),
      reason: String(reason ?? '')
    }
    this.activeAccountId = event.to || this.activeAccountId
    this.lastSwitch = event
    this.history.unshift(event)
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory
    }
    const targetEntry = this.entries.get(event.to)
    const targetBal = targetEntry?.ok ? `（余额 ${targetEntry.remaining} ${targetEntry.unit}）` : ''
    this.logger.info(`账号 ${event.from} 触发切换（${event.code || event.reason}）→ ${event.to}${targetBal}`)
    return event
  }

  /**
   * Pick the best eligible account using current pool state + optional session
   * affinity key.
   *
   * @param {object} [options]
   * @param {string} [options.affinityKey]
   * @param {string} [options.preferredAccountId]
   * @param {string} [options.platformId]
   * @param {string} [options.groupKey]
   * @param {string} [options.modelId]
   * @param {Set<string> | string[]} [options.tried]
   * @param {boolean} [options.autoSwitch]
   * @returns {{ account: object, reason: string, sessionId?: string } | undefined}
   */
  pickAccount(options = {}) {
    this.#syncAllAccountsFromStorage()
    const currentNow = this.now()
    this.#clearExpiredCooldowns(currentNow)

    const affinityKey = typeof options.affinityKey === 'string' && options.affinityKey.length > 0
      ? options.affinityKey
      : undefined
    const existingBinding = affinityKey ? this.affinity.get(affinityKey) : undefined
    const preferredAccountId = options.preferredAccountId ?? existingBinding?.accountId

    const candidates = [...this.entries.values()]
    const picked = selectAccount(candidates, {
      ...options,
      now: currentNow,
      preferredAccountId,
      autoSwitch: options.autoSwitch ?? this.autoSwitch,
      isModelDenied: (accountId, modelId) => this.isModelDenied(accountId, modelId)
    })

    if (!picked) return undefined

    let sessionId
    if (affinityKey) {
      const bound = this.affinity.bind(affinityKey, picked.account.id)
      sessionId = bound.sessionId
    }
    return {
      account: { ...picked.account, status: deriveStatus(picked.account, currentNow, this.activeAccountId) },
      reason: picked.reason,
      ...(sessionId ? { sessionId } : {})
    }
  }

  /**
   * Convenience helper for reactive failover within the same `${platform}/${unit}`
   * group (unless caller overrides `groupKey` / `platformId`).
   */
  pickForFailover(tried, options = {}) {
    return this.pickAccount({
      ...options,
      tried
    })
  }

  /**
   * Return a JSON-serializable snapshot grouped strictly by `${platform}/${unit}`.
   * Never exposes tokens or merges different units.
   */
  snapshot() {
    this.#syncAllAccountsFromStorage()
    const currentNow = this.now()
    this.#clearExpiredCooldowns(currentNow)

    const groups = {}
    for (const entry of this.entries.values()) {
      const groupKey = entry.groupKey || `${entry.platform}/${entry.unit || 'credits'}`
      if (!Object.hasOwn(groups, groupKey)) {
        groups[groupKey] = {
          platform: entry.platform,
          unit: entry.unit || 'credits',
          total: 0,
          daily: 0,
          mixedUnits: false,
          mixedAccounts: [],
          accountCount: 0,
          readyCount: 0,
          accounts: []
        }
      }
      const status = deriveStatus(entry, currentNow, this.activeAccountId)
      const view = {
        id: entry.id,
        label: entry.label,
        platform: entry.platform,
        unit: entry.unit,
        groupKey,
        enabled: entry.enabled,
        loggedIn: entry.loggedIn,
        ok: entry.ok,
        remaining: entry.remaining,
        total: entry.remaining,
        daily: entry.daily,
        mixedUnits: entry.mixedUnits,
        packageUnits: Array.isArray(entry.packageUnits) ? [...entry.packageUnits] : [],
        reason: entry.reason,
        at: entry.at,
        exhausted: entry.exhausted,
        cooldownUntil: entry.cooldownUntil,
        status,
        checkin: entry.checkin?.supported === true
          ? { ...entry.checkin, weekProgress: [...(entry.checkin.weekProgress ?? [])] }
          : { supported: false }
      }

      const group = groups[groupKey]
      group.accounts.push(view)
      group.accountCount += 1
      if (entry.mixedUnits) {
        group.mixedUnits = true
        if (entry.ok && entry.loggedIn && entry.enabled) {
          group.mixedAccounts.push({
            id: entry.id,
            remaining: entry.remaining,
            units: [...view.packageUnits]
          })
        }
      } else if (entry.ok && entry.loggedIn && entry.enabled) {
        group.total = roundCredits(group.total + entry.remaining)
        group.daily = roundCredits(group.daily + entry.daily)
      }
      if (status === 'ready' || status === 'active') {
        group.readyCount += 1
      }
    }

    return {
      updatedAt: this.updatedAt,
      ttlMs: this.ttlMs,
      autoSwitch: this.autoSwitch,
      groups,
      activeAccountId: this.activeAccountId,
      lastSwitch: this.lastSwitch ? { ...this.lastSwitch } : null,
      history: this.history.map((item) => ({ ...item }))
    }
  }

  /**
   * Start background balance polling and startup/midnight check-in timers.
   * All timers are `.unref()`'d so they never block clean process shutdown.
   */
  start() {
    if (this.started) return
    this.started = true

    this.refreshTimer = setInterval(() => {
      void this.refresh({ force: true }).catch((error) => {
        this.logger.warn(`定时刷新额度池失败: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, this.ttlMs)
    this.refreshTimer.unref?.()

    if (this.autoCheckinEnabled) {
      this.bootCheckinTimer = setTimeout(() => {
        void this.runAutoCheckin('启动').catch(() => {})
      }, this.checkinBootDelayMs)
      this.bootCheckinTimer.unref?.()

      this.#scheduleMidnightCheckin()
    }
  }

  #scheduleMidnightCheckin() {
    if (!this.started || !this.autoCheckinEnabled) return
    const delay = Math.max(1000, msUntilNextMidnight(new Date(this.now())))
    this.midnightCheckinTimer = setTimeout(() => {
      void this.runAutoCheckin('午夜').catch(() => {})
      this.#scheduleMidnightCheckin()
    }, delay)
    this.midnightCheckinTimer.unref?.()
  }

  /** Stop all background timers. */
  stop() {
    this.started = false
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = undefined
    }
    if (this.bootCheckinTimer !== undefined) {
      clearTimeout(this.bootCheckinTimer)
      this.bootCheckinTimer = undefined
    }
    if (this.midnightCheckinTimer !== undefined) {
      clearTimeout(this.midnightCheckinTimer)
      this.midnightCheckinTimer = undefined
    }
  }
}

export function createCreditPool(options = {}) {
  return new CreditPool(options)
}
