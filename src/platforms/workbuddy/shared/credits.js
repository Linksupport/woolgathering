/**
 * WorkBuddy credits balance and daily check-in via `/v2/billing/meter/*`.
 *
 *   POST /v2/billing/meter/get-user-resource        -> credit packages of an account
 *   POST /v2/billing/meter/checkin-activity-status  -> activity + today's check-in state
 *   POST /v2/billing/meter/daily-checkin            -> claim today's credits
 *
 * Uses decoupled `freshToken()` (10m soft / 18m hard keepalive) so frequent balance
 * queries do not trigger redundant renewals, while still performing a single forced
 * renewal retry (`refreshAccount(..., { force: true })`) on HTTP 401.
 */

import { localDayKey, requestJson, responseCode, responseMessage } from '#core/http/client'
import { createLogger } from '#core/logger'
import { getAccount, updateAccount } from '#core/storage/accounts'
import { readCredentialSecret } from '#core/storage/credentials'
import { freshToken, refreshAccount, resolveAccountId } from './auth.js'

export const USER_RESOURCE_PATH = '/v2/billing/meter/get-user-resource'
export const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
export const DAILY_CHECKIN_PATH = '/v2/billing/meter/daily-checkin'
export const METER_TIMEOUT_MS = 30_000

const CODE_ALREADY_CLAIMED = new Set([10001, 1001])
const CODE_INACTIVE = new Set([1002, 1003])

function resolveLogger(config, options = {}) {
  if (options?.logger) return options.logger
  const prefix = typeof config?.id === 'string' && config.id.length > 0 ? `[${config.id}]` : '[workbuddy]'
  return createLogger({ prefix })
}

export function checkinSupported(config) {
  return config?.capabilities?.checkin === true
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined

  let normalized = trimmed.replace(
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/,
    '$1T$2'
  )
  normalized = normalized.replace(
    /\s*(?:UTC|GMT)\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i,
    (_, sign, hh, mm) => `${sign}${hh.padStart(2, '0')}:${(mm ?? '00').padStart(2, '0')}`
  )
  normalized = normalized.replace(/\s*(?:UTC|GMT)$/i, 'Z')

  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : undefined
}

function creditHeaders(token, config) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Domain': config?.apiDomain ?? '',
    'X-Product': 'SaaS',
    'X-Product-Code': config?.productCode ?? 'workbuddy',
    ...(typeof config?.userAgent === 'string' && config.userAgent.length > 0 ? { 'User-Agent': config.userAgent } : {})
  }
}

async function postMeterRaw(accountId, config, path, options = {}) {
  const logger = resolveLogger(config, options)
  const token = await freshToken(accountId, config, { ...options, logger })
  if (token.length === 0) {
    return { status: 0, json: null, reason: '未登录' }
  }
  logger?.registerSecret?.(token)

  const url = `${config.endpoint}${path}`
  const timeoutMs = options.timeoutMs ?? METER_TIMEOUT_MS

  let response
  try {
    response = await requestJson('POST', url, creditHeaders(token, config), {
      body: '{}',
      timeoutMs
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: meter 请求异常 — ${reason}`)
    return { status: 0, json: null, reason }
  }

  if (response.status === 401) {
    const refreshed = await refreshAccount(accountId, config, { ...options, logger, force: true })
    if (refreshed.refreshed === true) {
      const nextSecret = readCredentialSecret(accountId)
      const nextToken = nextSecret?.accessToken ?? ''
      if (nextToken.length > 0) {
        logger?.registerSecret?.(nextToken)
        logger?.registerSecret?.(nextSecret?.refreshToken)
        try {
          response = await requestJson('POST', url, creditHeaders(nextToken, config), {
            body: '{}',
            timeoutMs
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          logger.warn(`${config?.id ?? 'workbuddy'} ${accountId}: meter 重试异常 — ${reason}`)
          return { status: 0, json: null, reason }
        }
      }
    }
  }

  return response
}

async function postMeter(accountId, config, path, options = {}) {
  const { status, json, reason } = await postMeterRaw(accountId, config, path, options)
  if (status === 0) {
    return { ok: false, reason: reason || '请求失败' }
  }
  if (status !== 200) {
    const message = responseMessage(json)
    return { ok: false, reason: message.length > 0 ? message : `HTTP ${status}`, code: responseCode(json) }
  }
  const code = responseCode(json)
  if (code !== 0) {
    return { ok: false, reason: responseMessage(json) || `code ${code}`, code }
  }
  return { ok: true, data: json?.data }
}

function optionalPreciseNumber(source, key) {
  const precise = source?.[`${key}Precise`]
  if (typeof precise === 'string') {
    const parsed = Number.parseFloat(precise)
    if (Number.isFinite(parsed)) return parsed
  }
  if (typeof precise === 'number' && Number.isFinite(precise)) return precise
  const raw = source?.[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function stringField(source, key) {
  const value = source?.[key]
  return typeof value === 'string' ? value : ''
}

function packageActive(entry, now) {
  if (entry?.Status === 3) return false
  const expiredAt = parseTimestampMs(entry?.ExpiredTime)
  if (expiredAt !== undefined && expiredAt <= now) return false
  const deductionEnd = typeof entry?.DeductionEndTime === 'number' ? entry.DeductionEndTime : 0
  if (deductionEnd > 0 && now >= deductionEnd) return false
  return true
}

function attributeOf(entry, key) {
  const attributes = entry?.AccountAttributes
  if (!Array.isArray(attributes)) return ''
  for (const attribute of attributes) {
    if (attribute?.Key === key && typeof attribute.Value === 'string') return attribute.Value
    if (attribute?.Key === key && typeof attribute.Value === 'number') return String(attribute.Value)
  }
  return ''
}

const round = (value) => Math.round(value * 100) / 100

export async function fetchCredits(accountOrId, config, options = {}) {
  const unit = config?.creditUnit || 'credits'
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) {
    return { supported: true, ok: false, remaining: 0, total: 0, daily: 0, unit, packages: [], reason: '未指定账号' }
  }

  const result = await postMeter(accountId, config, USER_RESOURCE_PATH, options)
  if (!result.ok) {
    return { supported: true, ok: false, remaining: 0, total: 0, daily: 0, unit, packages: [], reason: result.reason }
  }

  const accounts =
    result.data?.Response?.Data?.Accounts ??
    result.data?.PackageList ??
    result.data?.Accounts
  if (!Array.isArray(accounts)) {
    return { supported: true, ok: false, remaining: 0, total: 0, daily: 0, unit, packages: [], reason: '余额响应无法解析' }
  }

  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const packages = []
  let total = 0
  let daily = 0

  for (const entry of accounts) {
    if (typeof entry !== 'object' || entry === null) continue
    const active = packageActive(entry, now)
    const remaining = optionalPreciseNumber(entry, 'CycleCapacityRemain') ?? optionalPreciseNumber(entry, 'CapacityRemain') ?? 0
    const size = optionalPreciseNumber(entry, 'CycleCapacitySize') ?? optionalPreciseNumber(entry, 'CapacitySize') ?? 0
    const grantedBy = stringField(entry, 'grantSource') || attributeOf(entry, 'grantSource')
    if (!active) continue
    total += remaining
    if (grantedBy.startsWith('daily')) daily += remaining
    packages.push({
      name: stringField(entry, 'PackageName') || stringField(entry, 'SubProductName') || stringField(entry, 'PackageCode'),
      unit: stringField(entry, 'CapacityUnit') || stringField(entry, 'OriginUnit') || unit,
      remaining,
      size,
      grantedBy,
      expiresAt: stringField(entry, 'CycleEndTime') || stringField(entry, 'ExpiredTime')
    })
  }

  const roundedTotal = round(total)
  return {
    supported: true,
    ok: true,
    remaining: roundedTotal,
    total: roundedTotal,
    daily: round(daily),
    unit,
    packages
  }
}

export async function fetchCheckinStatus(accountOrId, config, options = {}) {
  if (!checkinSupported(config)) return { supported: false }
  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) return { supported: true, ok: false, reason: '未指定账号' }

  const result = await postMeter(accountId, config, CHECKIN_STATUS_PATH, options)
  if (!result.ok) return { supported: true, ok: false, reason: result.reason }

  const data = result.data ?? {}
  const rawStreakDays = data.streak_days ?? data.streakDays
  const rawDailyCredit = data.daily_credit ?? data.dailyCredit
  const rawTodayCredit = data.today_credit ?? data.todayCredit
  const rawWeekProgress = data.week_progress ?? data.weekProgress
  const rawWeekCheckinDays = data.week_checkin_days ?? data.weekCheckinDays

  return {
    supported: true,
    ok: true,
    active: data.active === true,
    todayCheckedIn: (data.today_checked_in ?? data.todayCheckedIn) === true,
    streakDays: typeof rawStreakDays === 'number' && Number.isFinite(rawStreakDays) ? rawStreakDays : 0,
    dailyCredit: typeof rawDailyCredit === 'number' && Number.isFinite(rawDailyCredit) ? rawDailyCredit : 0,
    todayCredit: typeof rawTodayCredit === 'number' && Number.isFinite(rawTodayCredit) ? rawTodayCredit : 0,
    weekProgress: Array.isArray(rawWeekProgress)
      ? rawWeekProgress.filter((day) => typeof day === 'boolean')
      : (typeof rawWeekProgress === 'number' && Number.isFinite(rawWeekProgress) ? rawWeekProgress : []),
    activityName: stringField(data, 'activity_name') || stringField(data, 'activityName'),
    weekCheckinDays: typeof rawWeekCheckinDays === 'number' && Number.isFinite(rawWeekCheckinDays)
      ? rawWeekCheckinDays
      : (Array.isArray(rawWeekCheckinDays) ? rawWeekCheckinDays : 0)
  }
}

function rememberCheckin(accountId, outcome) {
  try {
    const existing = getAccount(accountId)
    if (!existing) return
    const day = localDayKey()
    const at = Date.now()
    updateAccount(accountId, {
      lastCheckinDay: day,
      meta: {
        ...(existing.meta ?? {}),
        lastCheckin: { day, at, ...outcome }
      }
    })
  } catch {
    // Bookkeeping only — never let it fail the claim path.
  }
}

export async function claimDailyCheckin(accountOrId, config, options = {}) {
  if (!checkinSupported(config)) {
    return { supported: false, claimed: false, reason: '该平台不支持签到' }
  }

  const accountId = resolveAccountId(accountOrId)
  if (accountId.length === 0) {
    return { supported: true, claimed: false, reason: '未指定账号' }
  }

  const { status, json, reason } = await postMeterRaw(accountId, config, DAILY_CHECKIN_PATH, options)
  if (status === 0) {
    return { supported: true, claimed: false, reason: reason || '未登录' }
  }

  const code = responseCode(json)
  let outcome
  if (CODE_ALREADY_CLAIMED.has(code)) {
    outcome = { supported: true, claimed: false, already: true, reason: responseMessage(json) || '今天已签到' }
  } else if (CODE_INACTIVE.has(code)) {
    outcome = { supported: true, claimed: false, inactive: true, reason: responseMessage(json) || '当前没有可领取的活动' }
  } else if (status !== 200 || code !== 0) {
    outcome = { supported: true, claimed: false, reason: responseMessage(json) || `HTTP ${status}` }
  } else {
    const data = json?.data ?? {}
    const rawStreakDays = data.streak_days ?? data.streakDays
    outcome = {
      supported: true,
      claimed: true,
      credit: typeof data.credit === 'number' && Number.isFinite(data.credit) ? data.credit : 0,
      streakDays: typeof rawStreakDays === 'number' && Number.isFinite(rawStreakDays) ? rawStreakDays : 0,
      isStreakDay: (data.is_streak_day ?? data.isStreakDay) === true
    }
  }

  rememberCheckin(accountId, outcome)
  return outcome
}
