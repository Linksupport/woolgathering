/**
 * Availability ledger: which models actually answer, isolated per account.
 *
 * Uses multi-account schema v2 in `availability-<region>.json` with transparent
 * migration from single-account v1 ledgers.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { platformDataDir, readJsonFile, writeJsonAtomic } from '#core/storage/paths'

const LEDGER_VERSION = 2
/** How long a probe verdict is trusted before the model is swept again. */
export const AVAILABILITY_TTL_MS = 12 * 3600_000
/** Minimum interval between automatic sweeps. */
export const SWEEP_MIN_INTERVAL_MS = 24 * 3600_000

const PROBE_CONCURRENCY = 3
const PROBE_TIMEOUT_MS = 30_000

/** States that keep a model out of the picker's usable group. */
const UNUSABLE_STATES = new Set(['dead', 'denied'])

function accountKeyOf(account) {
  return typeof account === 'string' && account.length > 0 ? account : '_default'
}

function toNullProtoRecord(source) {
  const out = Object.create(null)
  if (typeof source === 'object' && source !== null) {
    for (const [k, v] of Object.entries(source)) {
      out[k] = v
    }
  }
  return out
}

function mapToNullProtoRecord(map) {
  const out = Object.create(null)
  for (const [k, v] of map) {
    out[k] = v
  }
  return out
}

function ledgerDir(options) {
  return options?.dir ?? platformDataDir('workbuddy')
}

function ledgerPath(regionId, options) {
  return join(ledgerDir(options), `availability-${regionId}.json`)
}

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
 * Read one *probe* response as a verdict.
 *
 * Distinguishes `11102 service info not found` (`dead`) from `11102 authorized
 * users` / `11158` (`denied`), parameter-layer rejections (`11133`, `11151` ->
 * `ok`), queueing (`6020` -> `busy`), channel blocks (`11128` -> `blocked`),
 * auth errors (`401`/`403` -> `auth`), 5xx (`down`), and `429` subtypes
 * (`14018` -> `noquota`, busy wording -> `busy`, `6004`/rate-window ->
 * `throttled`, bare `429` -> 4xx `ok`).
 */
export function classifyProbe(status, body) {
  const text = typeof body === 'string' ? body : ''
  if (/11102|service info not found/i.test(text)) {
    if (/authorized users|not authorized|unauthorized/i.test(text)) {
      const message = /"msg":"([^"]{0,60})/.exec(text)?.[1] ?? ''
      return { state: 'denied', detail: `账号无权限（11102${message.length > 0 ? ` ${message}` : ''}）` }
    }
    return { state: 'dead', detail: '模型不存在（11102 service info not found）' }
  }
  if (/11158|is not allowed for user type/i.test(text)) {
    const type = /user type \[([^\]]{0,40})\]/i.exec(text)?.[1] ?? ''
    return { state: 'denied', detail: `账号无权限（11158${type.length > 0 ? `，用户类型 ${type}` : ''}）` }
  }
  if (/11133|rejected by the model provider|Invalid request parameters/i.test(text)) {
    return { state: 'ok', detail: '模型存在（探测请求未产生消耗）' }
  }
  if (/11151|message has empty content/i.test(text)) {
    return { state: 'ok', detail: '模型存在（探测请求未产生消耗）' }
  }
  if (/6020|queue\.waiting/i.test(text)) return { state: 'busy', detail: '模型排队中（可用但繁忙）' }
  if (/11128|unapproved channel|request illegal|first message is not system/i.test(text)) {
    return { state: 'blocked', detail: `请求被网关拒绝（11128 ${/"(?:msg|error_description)":"([^"]{0,40})/.exec(text)?.[1] ?? ''}）` }
  }
  if (status === 401 || status === 403) return { state: 'auth', detail: `凭据被拒（HTTP ${status}）` }
  if (status >= 500) return { state: 'down', detail: `上游故障（HTTP ${status}）` }
  if (status === 429) {
    if (/14018|credits exhausted|insufficient_quota/i.test(text)) {
      return { state: 'noquota', detail: '积分已用尽（HTTP 429 code 14018）' }
    }
    if (/模型繁忙|模型正忙|model (?:is )?(?:currently )?busy/i.test(text)) {
      return { state: 'busy', detail: '模型繁忙（稍后重试）' }
    }
    if (/6004|exceeds frequency limit|usage exceeds|超出频率限制|频率限制|reset at/i.test(text)) {
      return { state: 'throttled', detail: `频率超限（HTTP 429${/6004/.test(text) ? ' code 6004' : ''}）` }
    }
  }
  if (status === 200) return { state: 'ok', detail: '' }
  if (status >= 400 && status < 500) {
    const message = /"msg":"([^"]{0,60})/.exec(text)?.[1] ?? ''
    return { state: 'ok', detail: `模型存在（HTTP ${status}${message.length > 0 ? ` ${message}` : ''}）` }
  }
  const message = /"msg":"([^"]{0,60})/.exec(text)?.[1] ?? ''
  return { state: 'error', detail: `HTTP ${status}${message.length > 0 ? ` ${message}` : ''}` }
}

/**
 * The probe body, per deployment capability.
 * CN (`freeProbe: true`) sends `messages: []`; INTL sends an empty system
 * message with `max_tokens: 1`.
 */
export function probeBody(region, id) {
  if (region?.freeProbe === true) return { model: id, messages: [], stream: true }
  return { model: id, messages: [{ role: 'system', content: '' }], stream: true, max_tokens: 1 }
}

/**
 * Ask one model whether it is usable, with the cheapest shape that deployment
 * answers (see {@link probeBody}).
 *
 * @returns {Promise<{ id: string, state: string, detail: string, at: number, ms: number }>}
 */
export async function probeModel(region, id, options = {}) {
  const started = Date.now()
  const record = (state, detail) => ({ id, state, detail, at: Date.now(), ms: Date.now() - started })
  let token = ''
  try {
    const resolved = options.token ?? (typeof options.freshToken === 'function' ? await options.freshToken(region) : '')
    token = typeof resolved === 'string' ? resolved : ''
  } catch {
    token = ''
  }
  const [route] = resolveChatRoutes(region, options)
  if (token.length === 0) return record('auth', '未登录')
  if (!route?.endpoint) return record('error', '未配置聊天路由')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS)
  try {
    const response = await fetch(`${route.endpoint}/v2/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        'X-Domain': route.apiDomain ?? '',
        'X-Product': 'SaaS',
        'X-Product-Code': route.productCode ?? 'workbuddy',
        'X-Agent-Purpose': 'conversation',
        'X-IDE-Name': route.ideName ?? 'WorkBuddy',
        'X-IDE-Type': route.ideName ?? 'WorkBuddy',
        'X-IDE-Version': route.ideVersion ?? '5.5.2',
        ...(typeof route.userAgent === 'string' && route.userAgent.length > 0 ? { 'User-Agent': route.userAgent } : {}),
        'X-Conversation-ID': randomUUID().replace(/-/g, ''),
        'X-Conversation-Message-ID': randomUUID(),
        'X-Conversation-Request-ID': randomUUID()
      },
      body: JSON.stringify(probeBody(region, id)),
      signal: controller.signal
    })
    if (response.status === 200) {
      await response.body?.cancel().catch(() => {})
      return record('ok', '')
    }
    const body = await response.text().catch(() => '')
    const verdict = classifyProbe(response.status, body)
    return record(verdict.state, verdict.detail)
  } catch (error) {
    return record('error', String(error?.message ?? error).slice(0, 80))
  } finally {
    clearTimeout(timer)
  }
}

/** Whether a sweep may run now; `manual` callers skip this check. */
export function sweepDue(regionId, minIntervalMs = SWEEP_MIN_INTERVAL_MS, now = Date.now(), account, options = {}) {
  const last = readAvailability(regionId, account, options).lastSweepAt
  return { due: now - last >= minIntervalMs, lastSweepAt: last }
}

/** Probe a list of ids, a few at a time, and persist every verdict. */
export async function runSweep(region, ids, options = {}) {
  const interval = options.minIntervalMs ?? SWEEP_MIN_INTERVAL_MS
  const account = options.account ?? (typeof options.accountIdOf === 'function' ? await options.accountIdOf(region) : undefined)
  if (options.manual !== true) {
    const due = sweepDue(region.id, interval, Date.now(), account, options)
    if (due.due !== true) return { skipped: true, reason: 'interval', lastSweepAt: due.lastSweepAt, results: [] }
  }
  let token = ''
  try {
    const resolved = options.token ?? (typeof options.freshToken === 'function' ? await options.freshToken(region) : '')
    token = typeof resolved === 'string' ? resolved : ''
  } catch {
    token = ''
  }
  const results = []
  let cursor = 0
  const concurrency = Math.max(1, options.concurrency ?? PROBE_CONCURRENCY)
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor]
      cursor += 1
      const result = await probeModel(region, id, { ...options, token })
      results.push(result)
      options.onResult?.(result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, () => worker()))
  if (results.length > 0) writeAvailability(region.id, results, account, options)
  markSwept(region.id, account, options)
  return { skipped: false, results, account }
}

function readStore(regionId, options = {}) {
  const parsed = readJsonFile(ledgerPath(regionId, options))
  if (typeof parsed !== 'object' || parsed === null) {
    return { version: LEDGER_VERSION, accounts: Object.create(null) }
  }
  if (parsed.version === 1) {
    if (typeof parsed.models !== 'object' || parsed.models === null) {
      return { version: LEDGER_VERSION, accounts: Object.create(null) }
    }
    const key = accountKeyOf(parsed.account)
    const accounts = Object.create(null)
    accounts[key] = {
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      lastSweepAt: typeof parsed.lastSweepAt === 'number' ? parsed.lastSweepAt : 0,
      models: toNullProtoRecord(parsed.models)
    }
    return { version: LEDGER_VERSION, accounts }
  }
  if (parsed.version === LEDGER_VERSION && typeof parsed.accounts === 'object' && parsed.accounts !== null) {
    return {
      version: LEDGER_VERSION,
      accounts: toNullProtoRecord(parsed.accounts)
    }
  }
  return { version: LEDGER_VERSION, accounts: Object.create(null) }
}

/**
 * Read availability verdicts for one account.
 *
 * @param {string} regionId
 * @param {string} [account]
 * @param {{ dir?: string }} [options]
 * @returns {{ savedAt: number, lastSweepAt: number, models: Map<string, {state: string, detail: string, at: number}> }}
 */
export function readAvailability(regionId, account, options = {}) {
  const store = readStore(regionId, options)
  const key = accountKeyOf(account)
  const bucket = Object.hasOwn(store.accounts, key) ? store.accounts[key] : undefined
  if (typeof bucket !== 'object' || bucket === null) {
    return { savedAt: 0, lastSweepAt: 0, models: new Map() }
  }
  const modelsObj = typeof bucket.models === 'object' && bucket.models !== null ? bucket.models : {}
  return {
    savedAt: typeof bucket.savedAt === 'number' ? bucket.savedAt : 0,
    lastSweepAt: typeof bucket.lastSweepAt === 'number' ? bucket.lastSweepAt : 0,
    models: new Map(Object.entries(modelsObj))
  }
}

function writeStore(regionId, store, options = {}) {
  writeJsonAtomic(ledgerPath(regionId, options), store)
}

/** Merge verdicts by id for `account` (preserving other accounts) and store them. */
export function writeAvailability(regionId, results, account, options = {}) {
  try {
    const store = readStore(regionId, options)
    const key = accountKeyOf(account)
    const existing = Object.hasOwn(store.accounts, key) && typeof store.accounts[key] === 'object' && store.accounts[key] !== null
      ? store.accounts[key]
      : {}
    const models = new Map(typeof existing.models === 'object' && existing.models !== null ? Object.entries(existing.models) : [])
    const now = Date.now()
    for (const result of results) {
      if (typeof result?.id !== 'string' || result.id.length === 0) continue
      models.set(result.id, {
        state: String(result.state ?? 'error'),
        detail: String(result.detail ?? ''),
        at: typeof result.at === 'number' ? result.at : now,
        ...(typeof result.ms === 'number' ? { ms: result.ms } : {})
      })
    }
    store.accounts[key] = {
      savedAt: now,
      lastSweepAt: typeof existing.lastSweepAt === 'number' ? existing.lastSweepAt : 0,
      models: mapToNullProtoRecord(models)
    }
    writeStore(regionId, store, options)
    return true
  } catch {
    return false
  }
}

/** Record that a full sweep just ran for `account` without touching other accounts. */
function markSwept(regionId, account, options = {}) {
  try {
    const store = readStore(regionId, options)
    const key = accountKeyOf(account)
    const existing = Object.hasOwn(store.accounts, key) && typeof store.accounts[key] === 'object' && store.accounts[key] !== null
      ? store.accounts[key]
      : {}
    const now = Date.now()
    store.accounts[key] = {
      savedAt: typeof existing.savedAt === 'number' && existing.savedAt > 0 ? existing.savedAt : now,
      lastSweepAt: now,
      models: toNullProtoRecord(existing.models)
    }
    writeStore(regionId, store, options)
    return true
  } catch {
    return false
  }
}

/** Ids the ledger currently groups as unusable (`dead` or `denied` within TTL). */
export function unusableModelIds(regionId, now = Date.now(), account, options = {}) {
  const unusable = new Set()
  for (const [id, entry] of readAvailability(regionId, account, options).models) {
    if (!UNUSABLE_STATES.has(entry?.state)) continue
    if (typeof entry.at !== 'number' || now - entry.at > AVAILABILITY_TTL_MS) continue
    unusable.add(id)
  }
  return unusable
}

/** Delisted (`dead`) model ids within TTL. */
export function deadModelIds(regionId, now = Date.now(), account, options = {}) {
  const dead = new Set()
  for (const [id, entry] of readAvailability(regionId, account, options).models) {
    if (entry?.state !== 'dead') continue
    if (typeof entry.at !== 'number' || now - entry.at > AVAILABILITY_TTL_MS) continue
    dead.add(id)
  }
  return dead
}

/** Summary of stored verdicts for an account. */
export function availabilitySummary(regionId, account, options = {}) {
  const ledger = readAvailability(regionId, account, options)
  const counts = new Map()
  for (const entry of ledger.models.values()) {
    const state = String(entry?.state ?? 'error')
    counts.set(state, (counts.get(state) ?? 0) + 1)
  }
  return {
    savedAt: ledger.savedAt,
    total: ledger.models.size,
    counts: Object.fromEntries(counts),
    models: [...ledger.models.entries()].map(([id, entry]) => ({ id, ...entry }))
  }
}
