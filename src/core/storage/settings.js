/**
 * Application settings (`settings.json`) and SHA-256 hashed API key management.
 *
 * - `readSettings()` tolerates missing/corrupt fields on disk by normalizing to
 *   safe defaults.
 * - `updateSettings(patch)` strictly validates caller-provided values and throws
 *   `TypeError`/`RangeError` without writing on invalid inputs.
 * - Plaintext API keys (`sk-wg-...`) are returned once on creation and never
 *   stored; verification uses `crypto.timingSafeEqual` on SHA-256 digests.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readJsonFile, storageFilePath, writeJsonAtomic } from './paths.js'

const SETTINGS_VERSION = 1
const MIN_INTERVAL_MS = 1000
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

export const DEFAULT_SETTINGS = Object.freeze({
  version: SETTINGS_VERSION,
  server: Object.freeze({
    bindHost: '127.0.0.1',
    port: 3399
  }),
  apiKeys: Object.freeze([]),
  failover: Object.freeze({
    autoSwitch: true
  }),
  refresh: Object.freeze({
    balanceIntervalMs: 60_000,
    tokenKeepaliveIntervalMs: 10 * 60_000
  })
})

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidPort(port) {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

function isValidIntervalMs(ms) {
  return typeof ms === 'number' && Number.isInteger(ms) && ms >= MIN_INTERVAL_MS
}

function normalizeStoredApiKey(raw) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.id !== 'string' || raw.id.length === 0) return undefined
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return undefined
  if (typeof raw.keyHash !== 'string' || !SHA256_HEX_RE.test(raw.keyHash)) return undefined
  if (typeof raw.prefix !== 'string' || raw.prefix.length === 0) return undefined

  const record = {
    id: raw.id,
    name: raw.name.trim(),
    keyHash: raw.keyHash.toLowerCase(),
    prefix: raw.prefix,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt >= 0 ? raw.createdAt : 0
  }

  if (typeof raw.rateLimitRpm === 'number' && Number.isInteger(raw.rateLimitRpm) && raw.rateLimitRpm >= 1) {
    record.rateLimitRpm = raw.rateLimitRpm
  }

  return record
}

function validateStrictApiKeyRecord(raw, index) {
  if (!isPlainObject(raw)) {
    throw new TypeError(`apiKeys[${index}] must be a plain object`)
  }
  if ('plaintextKey' in raw || 'key' in raw || 'secret' in raw) {
    throw new TypeError(`apiKeys[${index}] must not contain plaintext key fields`)
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new TypeError(`apiKeys[${index}].id must be a non-empty string`)
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    throw new TypeError(`apiKeys[${index}].name must be a non-empty string`)
  }
  if (typeof raw.keyHash !== 'string' || !SHA256_HEX_RE.test(raw.keyHash)) {
    throw new TypeError(`apiKeys[${index}].keyHash must be a 64-char SHA-256 hex digest`)
  }
  if (typeof raw.prefix !== 'string' || raw.prefix.length === 0) {
    throw new TypeError(`apiKeys[${index}].prefix must be a non-empty string`)
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new TypeError(`apiKeys[${index}].enabled must be a boolean`)
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
    throw new TypeError(`apiKeys[${index}].createdAt must be a finite non-negative number`)
  }
  if (raw.rateLimitRpm !== undefined) {
    if (typeof raw.rateLimitRpm !== 'number' || Number.isNaN(raw.rateLimitRpm)) {
      throw new TypeError(`apiKeys[${index}].rateLimitRpm must be a number`)
    }
    if (!Number.isInteger(raw.rateLimitRpm) || raw.rateLimitRpm < 1) {
      throw new RangeError(`apiKeys[${index}].rateLimitRpm must be an integer >= 1`)
    }
  }

  const out = {
    id: raw.id.trim(),
    name: raw.name.trim(),
    keyHash: raw.keyHash.toLowerCase(),
    prefix: raw.prefix,
    enabled: raw.enabled,
    createdAt: raw.createdAt
  }
  if (raw.rateLimitRpm !== undefined) out.rateLimitRpm = raw.rateLimitRpm
  return out
}

/**
 * Return a fresh mutable copy of `DEFAULT_SETTINGS`.
 *
 * @returns {object}
 */
export function getDefaultSettings() {
  return {
    version: SETTINGS_VERSION,
    server: {
      bindHost: DEFAULT_SETTINGS.server.bindHost,
      port: DEFAULT_SETTINGS.server.port
    },
    apiKeys: [],
    failover: {
      autoSwitch: DEFAULT_SETTINGS.failover.autoSwitch
    },
    refresh: {
      balanceIntervalMs: DEFAULT_SETTINGS.refresh.balanceIntervalMs,
      tokenKeepaliveIntervalMs: DEFAULT_SETTINGS.refresh.tokenKeepaliveIntervalMs
    }
  }
}

/**
 * Absolute path to `settings.json` under `$WOOLGATHERING_HOME`.
 *
 * @returns {string}
 */
export function settingsFilePath() {
  return storageFilePath('settings.json')
}

/**
 * Read `settings.json`, normalizing any missing or corrupt fields to defaults.
 *
 * @returns {object}
 */
export function readSettings() {
  const defaults = getDefaultSettings()
  const parsed = readJsonFile(settingsFilePath())
  if (!isPlainObject(parsed)) return defaults

  const rawServer = isPlainObject(parsed.server) ? parsed.server : {}
  const rawFailover = isPlainObject(parsed.failover) ? parsed.failover : {}
  const rawRefresh = isPlainObject(parsed.refresh) ? parsed.refresh : {}
  const rawApiKeys = Array.isArray(parsed.apiKeys) ? parsed.apiKeys : []

  const apiKeys = []
  for (const item of rawApiKeys) {
    const normalized = normalizeStoredApiKey(item)
    if (normalized) apiKeys.push(normalized)
  }

  return {
    version: SETTINGS_VERSION,
    server: {
      bindHost:
        typeof rawServer.bindHost === 'string' && rawServer.bindHost.trim().length > 0
          ? rawServer.bindHost.trim()
          : defaults.server.bindHost,
      port: isValidPort(rawServer.port) ? rawServer.port : defaults.server.port
    },
    apiKeys,
    failover: {
      autoSwitch:
        typeof rawFailover.autoSwitch === 'boolean'
          ? rawFailover.autoSwitch
          : defaults.failover.autoSwitch
    },
    refresh: {
      balanceIntervalMs: isValidIntervalMs(rawRefresh.balanceIntervalMs)
        ? rawRefresh.balanceIntervalMs
        : defaults.refresh.balanceIntervalMs,
      tokenKeepaliveIntervalMs: isValidIntervalMs(rawRefresh.tokenKeepaliveIntervalMs)
        ? rawRefresh.tokenKeepaliveIntervalMs
        : defaults.refresh.tokenKeepaliveIntervalMs
    }
  }
}

/**
 * Strictly validate and persist partial settings updates.
 * Throws `TypeError` or `RangeError` without writing on any invalid field.
 *
 * @param {object} patch
 * @returns {object}
 */
export function updateSettings(patch) {
  if (!isPlainObject(patch)) {
    throw new TypeError('Settings patch must be a plain object')
  }

  const next = readSettings()

  if ('server' in patch && patch.server !== undefined) {
    if (!isPlainObject(patch.server)) {
      throw new TypeError('settings.server must be a plain object')
    }
    if ('bindHost' in patch.server && patch.server.bindHost !== undefined) {
      if (typeof patch.server.bindHost !== 'string') {
        throw new TypeError('settings.server.bindHost must be a string')
      }
      const trimmedHost = patch.server.bindHost.trim()
      if (trimmedHost.length === 0) {
        throw new RangeError('settings.server.bindHost must be a non-empty string')
      }
      next.server.bindHost = trimmedHost
    }
    if ('port' in patch.server && patch.server.port !== undefined) {
      if (typeof patch.server.port !== 'number' || Number.isNaN(patch.server.port)) {
        throw new TypeError('settings.server.port must be a number')
      }
      if (!isValidPort(patch.server.port)) {
        throw new RangeError('settings.server.port must be an integer between 1 and 65535')
      }
      next.server.port = patch.server.port
    }
  }

  if ('failover' in patch && patch.failover !== undefined) {
    if (!isPlainObject(patch.failover)) {
      throw new TypeError('settings.failover must be a plain object')
    }
    if ('autoSwitch' in patch.failover && patch.failover.autoSwitch !== undefined) {
      if (typeof patch.failover.autoSwitch !== 'boolean') {
        throw new TypeError('settings.failover.autoSwitch must be a boolean')
      }
      next.failover.autoSwitch = patch.failover.autoSwitch
    }
  }

  if ('refresh' in patch && patch.refresh !== undefined) {
    if (!isPlainObject(patch.refresh)) {
      throw new TypeError('settings.refresh must be a plain object')
    }
    if ('balanceIntervalMs' in patch.refresh && patch.refresh.balanceIntervalMs !== undefined) {
      if (typeof patch.refresh.balanceIntervalMs !== 'number' || Number.isNaN(patch.refresh.balanceIntervalMs)) {
        throw new TypeError('settings.refresh.balanceIntervalMs must be a number')
      }
      if (!isValidIntervalMs(patch.refresh.balanceIntervalMs)) {
        throw new RangeError(`settings.refresh.balanceIntervalMs must be an integer >= ${MIN_INTERVAL_MS}`)
      }
      next.refresh.balanceIntervalMs = patch.refresh.balanceIntervalMs
    }
    if ('tokenKeepaliveIntervalMs' in patch.refresh && patch.refresh.tokenKeepaliveIntervalMs !== undefined) {
      if (typeof patch.refresh.tokenKeepaliveIntervalMs !== 'number' || Number.isNaN(patch.refresh.tokenKeepaliveIntervalMs)) {
        throw new TypeError('settings.refresh.tokenKeepaliveIntervalMs must be a number')
      }
      if (!isValidIntervalMs(patch.refresh.tokenKeepaliveIntervalMs)) {
        throw new RangeError(`settings.refresh.tokenKeepaliveIntervalMs must be an integer >= ${MIN_INTERVAL_MS}`)
      }
      next.refresh.tokenKeepaliveIntervalMs = patch.refresh.tokenKeepaliveIntervalMs
    }
  }

  if ('apiKeys' in patch && patch.apiKeys !== undefined) {
    if (!Array.isArray(patch.apiKeys)) {
      throw new TypeError('settings.apiKeys must be an array')
    }
    next.apiKeys = patch.apiKeys.map((item, idx) => validateStrictApiKeyRecord(item, idx))
  }

  writeJsonAtomic(settingsFilePath(), next, { pretty: true })
  return next
}

/**
 * Compute the lowercase hex SHA-256 digest of a plaintext API key.
 *
 * @param {string} plaintextKey
 * @returns {string}
 */
export function hashApiKey(plaintextKey) {
  if (typeof plaintextKey !== 'string' || plaintextKey.length === 0) {
    throw new TypeError('plaintextKey must be a non-empty string')
  }
  return createHash('sha256').update(plaintextKey, 'utf8').digest('hex')
}

/**
 * Create a new gateway API key, storing only its SHA-256 `keyHash` and `prefix`.
 * Returns `{ keyRecord, plaintextKey }` once at creation time.
 *
 * @param {string} name
 * @param {object} [options]
 * @param {number} [options.rateLimitRpm]
 * @returns {{ keyRecord: object, plaintextKey: string }}
 */
export function createApiKey(name, options = {}) {
  if (typeof name !== 'string') {
    throw new TypeError('API key name must be a string')
  }
  const trimmedName = name.trim()
  if (trimmedName.length === 0) {
    throw new RangeError('API key name must be a non-empty string')
  }

  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError('API key options must be a plain object')
  }
  if (options?.rateLimitRpm !== undefined) {
    if (typeof options.rateLimitRpm !== 'number' || Number.isNaN(options.rateLimitRpm)) {
      throw new TypeError('rateLimitRpm must be a number')
    }
    if (!Number.isInteger(options.rateLimitRpm) || options.rateLimitRpm < 1) {
      throw new RangeError('rateLimitRpm must be an integer >= 1')
    }
  }

  const plaintextKey = `sk-wg-${randomBytes(24).toString('hex')}`
  const keyHash = hashApiKey(plaintextKey)
  const prefix = plaintextKey.slice(0, 12)

  const keyRecord = {
    id: randomUUID(),
    name: trimmedName,
    keyHash,
    prefix,
    enabled: true,
    createdAt: Date.now()
  }
  if (options?.rateLimitRpm !== undefined) {
    keyRecord.rateLimitRpm = options.rateLimitRpm
  }

  const settings = readSettings()
  settings.apiKeys.push(keyRecord)
  writeJsonAtomic(settingsFilePath(), settings, { pretty: true })

  return {
    keyRecord: { ...keyRecord },
    plaintextKey
  }
}

/**
 * Verify a plaintext API key against stored SHA-256 hashes using `timingSafeEqual`.
 * Returns the matching enabled `keyRecord`, or `undefined` if missing/disabled.
 *
 * @param {string} plaintextKey
 * @returns {object | undefined}
 */
export function verifyApiKey(plaintextKey) {
  if (typeof plaintextKey !== 'string' || plaintextKey.length === 0) return undefined

  const candidateDigest = createHash('sha256').update(plaintextKey, 'utf8').digest()
  const settings = readSettings()
  let matched

  for (const entry of settings.apiKeys) {
    if (typeof entry.keyHash !== 'string' || !SHA256_HEX_RE.test(entry.keyHash)) continue
    const storedDigest = Buffer.from(entry.keyHash, 'hex')
    if (storedDigest.length !== candidateDigest.length) continue
    if (timingSafeEqual(candidateDigest, storedDigest)) {
      matched = entry
    }
  }

  if (!matched || matched.enabled !== true) return undefined
  return { ...matched }
}

/**
 * Enable or disable a stored API key by ID.
 *
 * @param {string} id
 * @param {boolean} enabled
 * @returns {object | undefined}
 */
export function setApiKeyEnabled(id, enabled) {
  if (typeof enabled !== 'boolean') {
    throw new TypeError('enabled must be a boolean')
  }
  if (typeof id !== 'string' || id.length === 0) return undefined

  const settings = readSettings()
  const entry = settings.apiKeys.find((item) => item.id === id)
  if (!entry) return undefined

  entry.enabled = enabled
  writeJsonAtomic(settingsFilePath(), settings, { pretty: true })
  return { ...entry }
}

/**
 * Permanently remove a stored API key by ID.
 *
 * @param {string} id
 * @returns {{ revoked: boolean, keyRecord?: object }}
 */
export function revokeApiKey(id) {
  if (typeof id !== 'string' || id.length === 0) return { revoked: false }

  const settings = readSettings()
  const index = settings.apiKeys.findIndex((item) => item.id === id)
  if (index === -1) return { revoked: false }

  const [removed] = settings.apiKeys.splice(index, 1)
  writeJsonAtomic(settingsFilePath(), settings, { pretty: true })
  return { revoked: true, keyRecord: { ...removed } }
}
