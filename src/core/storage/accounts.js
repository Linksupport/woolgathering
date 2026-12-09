/**
 * Account metadata storage (`accounts.json`), strictly separated from secrets.
 *
 * Invariants:
 * - Secret-shaped keys (`accessToken`, `refreshToken`, `token`, `secret`,
 *   `password`, `apiKey`, `authorization`, `x-refresh-token`) are rejected
 *   recursively on any input or `meta` payload.
 * - Sequence numbers (`seq`) are monotonically allocated, clamped on read
 *   (`nextSeq >= maxExistingSeq + 1`), collision-advanced for auto-generated
 *   `${platform}-${seq}` IDs, and never decremented or reused on removal.
 */

import { readJsonFile, storageFilePath, writeJsonAtomic } from './paths.js'

const ACCOUNTS_VERSION = 1

const FORBIDDEN_SECRET_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'token',
  'secret',
  'password',
  'apikey',
  'authorization',
  'x-refresh-token'
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNoSecretKeys(value, path = '', seen = new Set()) {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) {
    throw new Error(`Circular reference detected in account payload${path ? ` at ${path}` : ''}`)
  }
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        assertNoSecretKeys(value[i], `${path}[${i}]`, seen)
      }
      return
    }

    for (const [key, child] of Object.entries(value)) {
      const nextPath = path ? `${path}.${key}` : key
      if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
        throw new Error(`Forbidden secret key "${nextPath}" cannot be stored in accounts.json`)
      }
      assertNoSecretKeys(child, nextPath, seen)
    }
  } finally {
    seen.delete(value)
  }
}

function cloneRecord(record) {
  return {
    ...record,
    meta: isPlainObject(record.meta) ? structuredClone(record.meta) : {}
  }
}

function normalizeStoredAccount(raw) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.id !== 'string' || raw.id.length === 0) return undefined
  if (typeof raw.platform !== 'string' || raw.platform.length === 0) return undefined

  const now = Date.now()
  const record = {
    id: raw.id,
    seq: typeof raw.seq === 'number' && Number.isInteger(raw.seq) && raw.seq >= 1 ? raw.seq : 0,
    platform: raw.platform,
    label: typeof raw.label === 'string' ? raw.label : '',
    uid: typeof raw.uid === 'string' ? raw.uid : '',
    nickname: typeof raw.nickname === 'string' ? raw.nickname : '',
    accountType: typeof raw.accountType === 'string' ? raw.accountType : '',
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    meta: isPlainObject(raw.meta) ? structuredClone(raw.meta) : {},
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  }

  if (typeof raw.lastLoginAt === 'number' && Number.isFinite(raw.lastLoginAt) && raw.lastLoginAt >= 0) {
    record.lastLoginAt = raw.lastLoginAt
  }
  if (typeof raw.lastCheckinDay === 'string') {
    record.lastCheckinDay = raw.lastCheckinDay
  }

  return record
}

/**
 * Absolute path to `accounts.json` under `$WOOLGATHERING_HOME`.
 *
 * @returns {string}
 */
export function accountsFilePath() {
  return storageFilePath('accounts.json')
}

/**
 * Read normalized account state, clamping `nextSeq` above all stored sequence numbers.
 *
 * @returns {{ version: 1, nextSeq: number, accounts: Array<object> }}
 */
export function readAccountsState() {
  const parsed = readJsonFile(accountsFilePath())
  const rawAccounts = Array.isArray(parsed?.accounts) ? parsed.accounts : []
  const accounts = []
  let maxExistingSeq = 0

  for (const item of rawAccounts) {
    const normalized = normalizeStoredAccount(item)
    if (!normalized) continue
    if (normalized.seq > maxExistingSeq) maxExistingSeq = normalized.seq
    accounts.push(normalized)
  }

  const storedNextSeq =
    typeof parsed?.nextSeq === 'number' && Number.isInteger(parsed.nextSeq) && parsed.nextSeq >= 1
      ? parsed.nextSeq
      : 1

  const nextSeq = Math.max(storedNextSeq, maxExistingSeq + 1, 1)

  return {
    version: ACCOUNTS_VERSION,
    nextSeq,
    accounts
  }
}

/**
 * List accounts, optionally filtered by `platform` and/or `enabled`.
 *
 * @param {object} [filter]
 * @param {string} [filter.platform]
 * @param {boolean} [filter.enabled]
 * @returns {Array<object>}
 */
export function listAccounts(filter = {}) {
  const state = readAccountsState()
  return state.accounts
    .filter((account) => {
      if (typeof filter?.platform === 'string' && filter.platform.length > 0 && account.platform !== filter.platform) {
        return false
      }
      if (typeof filter?.enabled === 'boolean' && account.enabled !== filter.enabled) {
        return false
      }
      return true
    })
    .map(cloneRecord)
}

/**
 * Get a single account by ID.
 *
 * @param {string} id
 * @returns {object | undefined}
 */
export function getAccount(id) {
  if (typeof id !== 'string' || id.length === 0) return undefined
  const found = readAccountsState().accounts.find((account) => account.id === id)
  return found ? cloneRecord(found) : undefined
}

/**
 * Add a new account and persist atomically.
 *
 * @param {object} input
 * @returns {object}
 */
export function addAccount(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('Account input must be a plain object')
  }
  assertNoSecretKeys(input)

  const platform = typeof input.platform === 'string' ? input.platform.trim() : ''
  if (platform.length === 0) {
    throw new Error('Account platform must be a non-empty string')
  }

  for (const key of ['label', 'uid', 'nickname', 'accountType', 'lastCheckinDay']) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new TypeError(`Account ${key} must be a string`)
    }
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new TypeError('Account enabled must be a boolean')
  }
  if (input.meta !== undefined && !isPlainObject(input.meta)) {
    throw new TypeError('Account meta must be a plain object')
  }
  if (input.lastLoginAt !== undefined && (typeof input.lastLoginAt !== 'number' || !Number.isFinite(input.lastLoginAt) || input.lastLoginAt < 0)) {
    throw new TypeError('Account lastLoginAt must be a finite non-negative number')
  }

  const state = readAccountsState()
  const existingIds = new Set(state.accounts.map((account) => account.id))

  let seq = state.nextSeq
  let id
  if ('id' in input && input.id !== undefined) {
    if (typeof input.id !== 'string' || input.id.trim().length === 0) {
      throw new Error('Account id must be a non-empty string')
    }
    id = input.id.trim()
    if (existingIds.has(id)) {
      throw new Error(`Account "${id}" already exists`)
    }
  } else {
    while (existingIds.has(`${platform}-${seq}`)) {
      seq += 1
    }
    id = `${platform}-${seq}`
  }

  state.nextSeq = seq + 1

  const now = Date.now()
  const record = {
    id,
    seq,
    platform,
    label: input.label ?? '',
    uid: input.uid ?? '',
    nickname: input.nickname ?? '',
    accountType: input.accountType ?? '',
    enabled: input.enabled ?? true,
    meta: input.meta ? structuredClone(input.meta) : {},
    createdAt: now,
    updatedAt: now
  }

  if (input.lastLoginAt !== undefined) record.lastLoginAt = input.lastLoginAt
  if (input.lastCheckinDay !== undefined) record.lastCheckinDay = input.lastCheckinDay

  state.accounts.push(record)
  writeJsonAtomic(accountsFilePath(), state, { pretty: true })
  return cloneRecord(record)
}

/**
 * Update allowed metadata fields on an existing account.
 *
 * @param {string} id
 * @param {object} patch
 * @returns {object | undefined}
 */
export function updateAccount(id, patch) {
  if (!isPlainObject(patch)) {
    throw new TypeError('Account patch must be a plain object')
  }
  assertNoSecretKeys(patch)

  if ('id' in patch && patch.id !== id) {
    throw new Error('Cannot change account id')
  }

  for (const key of ['label', 'uid', 'nickname', 'accountType', 'lastCheckinDay']) {
    if (key in patch && patch[key] !== undefined && typeof patch[key] !== 'string') {
      throw new TypeError(`Account ${key} must be a string`)
    }
  }
  if ('enabled' in patch && patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
    throw new TypeError('Account enabled must be a boolean')
  }
  if ('meta' in patch && patch.meta !== undefined && !isPlainObject(patch.meta)) {
    throw new TypeError('Account meta must be a plain object')
  }
  if ('lastLoginAt' in patch && patch.lastLoginAt !== undefined) {
    if (typeof patch.lastLoginAt !== 'number' || !Number.isFinite(patch.lastLoginAt) || patch.lastLoginAt < 0) {
      throw new TypeError('Account lastLoginAt must be a finite non-negative number')
    }
  }

  if (typeof id !== 'string' || id.length === 0) {
    if ('seq' in patch) throw new Error('Cannot change account seq')
    return undefined
  }

  const state = readAccountsState()
  const index = state.accounts.findIndex((account) => account.id === id)
  if (index === -1) {
    if ('seq' in patch) throw new Error('Cannot change account seq')
    return undefined
  }

  const current = state.accounts[index]
  if ('seq' in patch && patch.seq !== current.seq) {
    throw new Error('Cannot change account seq')
  }

  const next = cloneRecord(current)
  for (const key of ['label', 'uid', 'nickname', 'accountType', 'enabled', 'lastLoginAt', 'lastCheckinDay']) {
    if (key in patch && patch[key] !== undefined) {
      next[key] = patch[key]
    }
  }
  if ('meta' in patch && patch.meta !== undefined) {
    next.meta = structuredClone(patch.meta)
  }
  next.updatedAt = Date.now()

  state.accounts[index] = next
  writeJsonAtomic(accountsFilePath(), state, { pretty: true })
  return cloneRecord(next)
}

/**
 * Remove an account by ID without decrementing or resetting `nextSeq`.
 *
 * @param {string} id
 * @returns {{ removed: boolean, account?: object }}
 */
export function removeAccount(id) {
  if (typeof id !== 'string' || id.length === 0) return { removed: false }

  const state = readAccountsState()
  const index = state.accounts.findIndex((account) => account.id === id)
  if (index === -1) return { removed: false }

  const [removed] = state.accounts.splice(index, 1)
  writeJsonAtomic(accountsFilePath(), state, { pretty: true })
  return { removed: true, account: cloneRecord(removed) }
}
