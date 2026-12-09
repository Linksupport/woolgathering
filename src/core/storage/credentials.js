/**
 * Credential storage (`credentials.json`), strictly separated from `accounts.json`.
 *
 * Security invariants:
 * - Every write ensures `$WOOLGATHERING_HOME` and `credentials.json` are
 *   restricted to the current OS user (`0600` on POSIX, `icacls` current-user
 *   SID on Windows), including pre-rename staging ACL hardening.
 * - Management/summary APIs never return `accessToken` or `refreshToken`.
 * - Only `readCredentialSecret(accountId)` returns the raw token bundle for
 *   internal runtime transport/refresh callers.
 */

import { readJsonFile, storageFilePath, writeJsonAtomic } from './paths.js'

const CREDENTIALS_VERSION = 1

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readCredentialsStore() {
  const parsed = readJsonFile(credentialsFilePath())
  const rawCreds = isPlainObject(parsed?.credentials) ? parsed.credentials : {}
  const credentials = Object.create(null)

  for (const [accountId, entry] of Object.entries(rawCreds)) {
    if (typeof accountId !== 'string' || accountId.length === 0 || !isPlainObject(entry)) continue
    Object.defineProperty(credentials, accountId, {
      value: {
        accessToken: typeof entry.accessToken === 'string' ? entry.accessToken : '',
        refreshToken: typeof entry.refreshToken === 'string' ? entry.refreshToken : '',
        expiresAt: typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt) && entry.expiresAt >= 0 ? entry.expiresAt : 0,
        refreshExpiresAt: typeof entry.refreshExpiresAt === 'number' && Number.isFinite(entry.refreshExpiresAt) && entry.refreshExpiresAt >= 0 ? entry.refreshExpiresAt : 0,
        domain: typeof entry.domain === 'string' ? entry.domain : '',
        updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? entry.updatedAt : 0
      },
      enumerable: true,
      writable: true,
      configurable: true
    })
  }

  return {
    version: CREDENTIALS_VERSION,
    credentials
  }
}

function writeCredentialsStore(store) {
  const plainCredentials = Object.create(null)
  for (const [accountId, entry] of Object.entries(store.credentials)) {
    Object.defineProperty(plainCredentials, accountId, {
      value: entry,
      enumerable: true,
      writable: true,
      configurable: true
    })
  }
  return writeJsonAtomic(
    credentialsFilePath(),
    { version: CREDENTIALS_VERSION, credentials: plainCredentials },
    {
      pretty: true,
      mode: 0o600,
      restrictDir: true,
      restrictAccess: true
    }
  )
}

function validateNonNegativeFiniteNumber(value, fieldName) {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new TypeError(`Credential ${fieldName} must be a number`)
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Credential ${fieldName} must be a finite non-negative number`)
  }
}

function toSummary(accountId, entry) {
  return {
    accountId,
    hasAccessToken: typeof entry.accessToken === 'string' && entry.accessToken.length > 0,
    hasRefreshToken: typeof entry.refreshToken === 'string' && entry.refreshToken.length > 0,
    expiresAt: entry.expiresAt,
    refreshExpiresAt: entry.refreshExpiresAt,
    domain: entry.domain,
    updatedAt: entry.updatedAt
  }
}

/**
 * Absolute path to `credentials.json` under `$WOOLGATHERING_HOME`.
 *
 * @returns {string}
 */
export function credentialsFilePath() {
  return storageFilePath('credentials.json')
}

/**
 * Check whether an account has a stored non-empty access token.
 *
 * @param {string} accountId
 * @returns {boolean}
 */
export function hasCredential(accountId) {
  if (typeof accountId !== 'string' || accountId.length === 0) return false
  const store = readCredentialsStore()
  return Object.hasOwn(store.credentials, accountId) && store.credentials[accountId].accessToken.length > 0
}

/**
 * Return a token-free credential summary for an account.
 *
 * @param {string} accountId
 * @returns {object | undefined}
 */
export function getCredentialSummary(accountId) {
  if (typeof accountId !== 'string' || accountId.length === 0) return undefined
  const store = readCredentialsStore()
  if (!Object.hasOwn(store.credentials, accountId)) return undefined
  return toSummary(accountId, store.credentials[accountId])
}

/**
 * Return token-free summaries for all stored credentials.
 *
 * @returns {Array<object>}
 */
export function listCredentialSummaries() {
  const store = readCredentialsStore()
  return Object.entries(store.credentials).map(([accountId, entry]) => toSummary(accountId, entry))
}

/**
 * Store or replace a credential bundle with `0600` + Windows SID ACL hardening.
 * Returns a token-free summary.
 *
 * @param {string} accountId
 * @param {object} bundle
 * @returns {object}
 */
export function setCredential(accountId, bundle) {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) {
    throw new Error('accountId must be a non-empty string')
  }
  if (!isPlainObject(bundle)) {
    throw new TypeError('Credential bundle must be a plain object')
  }
  if (typeof bundle.accessToken !== 'string' || bundle.accessToken.trim().length === 0) {
    throw new Error('Credential accessToken must be a non-empty string')
  }
  if (bundle.refreshToken !== undefined && typeof bundle.refreshToken !== 'string') {
    throw new TypeError('Credential refreshToken must be a string')
  }
  if (bundle.domain !== undefined && typeof bundle.domain !== 'string') {
    throw new TypeError('Credential domain must be a string')
  }
  if (bundle.expiresAt !== undefined) {
    validateNonNegativeFiniteNumber(bundle.expiresAt, 'expiresAt')
  }
  if (bundle.refreshExpiresAt !== undefined) {
    validateNonNegativeFiniteNumber(bundle.refreshExpiresAt, 'refreshExpiresAt')
  }

  const normalizedId = accountId.trim()
  const store = readCredentialsStore()
  const entry = {
    accessToken: bundle.accessToken,
    refreshToken: bundle.refreshToken ?? '',
    expiresAt: bundle.expiresAt ?? 0,
    refreshExpiresAt: bundle.refreshExpiresAt ?? 0,
    domain: bundle.domain ?? '',
    updatedAt: Date.now()
  }

  store.credentials[normalizedId] = entry
  writeCredentialsStore(store)
  return toSummary(normalizedId, entry)
}

/**
 * Validate and merge partial updates into an existing credential entry.
 * Returns `undefined` if `accountId` does not exist; otherwise returns a token-free summary.
 *
 * @param {string} accountId
 * @param {object} patch
 * @returns {object | undefined}
 */
export function updateCredential(accountId, patch) {
  if (!isPlainObject(patch)) {
    throw new TypeError('Credential patch must be a plain object')
  }
  if ('accessToken' in patch) {
    if (typeof patch.accessToken !== 'string' || patch.accessToken.trim().length === 0) {
      throw new Error('Credential accessToken must be a non-empty string')
    }
  }
  if ('refreshToken' in patch && patch.refreshToken !== undefined && typeof patch.refreshToken !== 'string') {
    throw new TypeError('Credential refreshToken must be a string')
  }
  if ('domain' in patch && patch.domain !== undefined && typeof patch.domain !== 'string') {
    throw new TypeError('Credential domain must be a string')
  }
  if ('expiresAt' in patch && patch.expiresAt !== undefined) {
    validateNonNegativeFiniteNumber(patch.expiresAt, 'expiresAt')
  }
  if ('refreshExpiresAt' in patch && patch.refreshExpiresAt !== undefined) {
    validateNonNegativeFiniteNumber(patch.refreshExpiresAt, 'refreshExpiresAt')
  }

  if (typeof accountId !== 'string' || accountId.length === 0) return undefined

  const store = readCredentialsStore()
  if (!Object.hasOwn(store.credentials, accountId)) return undefined

  const current = store.credentials[accountId]
  const next = {
    accessToken: 'accessToken' in patch ? patch.accessToken : current.accessToken,
    refreshToken: 'refreshToken' in patch && patch.refreshToken !== undefined ? patch.refreshToken : current.refreshToken,
    expiresAt: 'expiresAt' in patch && patch.expiresAt !== undefined ? patch.expiresAt : current.expiresAt,
    refreshExpiresAt: 'refreshExpiresAt' in patch && patch.refreshExpiresAt !== undefined ? patch.refreshExpiresAt : current.refreshExpiresAt,
    domain: 'domain' in patch && patch.domain !== undefined ? patch.domain : current.domain,
    updatedAt: Date.now()
  }

  store.credentials[accountId] = next
  writeCredentialsStore(store)
  return toSummary(accountId, next)
}

/**
 * Delete a stored credential entry if present.
 *
 * @param {string} accountId
 * @returns {{ deleted: boolean }}
 */
export function deleteCredential(accountId) {
  if (typeof accountId !== 'string' || accountId.length === 0) return { deleted: false }

  const store = readCredentialsStore()
  if (!Object.hasOwn(store.credentials, accountId)) return { deleted: false }

  delete store.credentials[accountId]
  writeCredentialsStore(store)
  return { deleted: true }
}

/**
 * Internal-only runtime secret reader for upstream transport and token refresh.
 * Never expose this output over HTTP/Admin/UI APIs or logs.
 *
 * @param {string} accountId
 * @returns {{ accessToken: string, refreshToken: string, expiresAt: number, refreshExpiresAt: number, domain: string, updatedAt: number } | undefined}
 */
export function readCredentialSecret(accountId) {
  if (typeof accountId !== 'string' || accountId.length === 0) return undefined
  const store = readCredentialsStore()
  if (!Object.hasOwn(store.credentials, accountId)) return undefined
  return { ...store.credentials[accountId] }
}
