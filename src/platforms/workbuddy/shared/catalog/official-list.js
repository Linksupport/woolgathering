/**
 * The account's own model list, imported from a web-console session, stored
 * per account using multi-account schema v2 in `official-<region>.json` with
 * transparent v1 migration.
 */

import { join } from 'node:path'

import { platformDataDir, readJsonFile, writeJsonAtomic } from '#core/storage/paths'
import { entryFromMeta, isAdvertisableId } from './catalog.js'

const LIST_VERSION = 2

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

function listDir(options) {
  return options?.dir ?? platformDataDir('workbuddy')
}

function listPath(regionId, options) {
  return join(listDir(options), `official-${regionId}.json`)
}

/**
 * One captured item: either a bare id or a model record from the console
 * payload, normalized via {@link entryFromMeta}.
 */
function normalizeItem(item) {
  if (typeof item === 'string') return { id: item }
  if (typeof item !== 'object' || item === null) return undefined
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (id.length === 0) return undefined
  return { ...entryFromMeta(id, item), id }
}

function readStore(regionId, options = {}) {
  const parsed = readJsonFile(listPath(regionId, options))
  if (typeof parsed !== 'object' || parsed === null) {
    return { version: LIST_VERSION, accounts: Object.create(null) }
  }
  if (parsed.version === 1) {
    if (!Array.isArray(parsed.ids)) {
      return { version: LIST_VERSION, accounts: Object.create(null) }
    }
    const ids = parsed.ids.filter((id) => typeof id === 'string' && id.length > 0)
    if (ids.length === 0) {
      return { version: LIST_VERSION, accounts: Object.create(null) }
    }
    const key = accountKeyOf(parsed.account)
    const accounts = Object.create(null)
    accounts[key] = {
      importedAt: typeof parsed.importedAt === 'number' ? parsed.importedAt : 0,
      from: typeof parsed.from === 'string' ? parsed.from : 'import',
      ids,
      entries: Array.isArray(parsed.entries) ? parsed.entries : []
    }
    return { version: LIST_VERSION, accounts }
  }
  if (parsed.version === LIST_VERSION && typeof parsed.accounts === 'object' && parsed.accounts !== null) {
    return {
      version: LIST_VERSION,
      accounts: toNullProtoRecord(parsed.accounts)
    }
  }
  return { version: LIST_VERSION, accounts: Object.create(null) }
}

/** @returns {{ ids: string[], entries: object[], importedAt: number, from: string } | undefined} */
export function readOfficialList(regionId, account, options = {}) {
  const store = readStore(regionId, options)
  const key = accountKeyOf(account)
  const bucket = Object.hasOwn(store.accounts, key) ? store.accounts[key] : undefined
  if (typeof bucket !== 'object' || bucket === null || !Array.isArray(bucket.ids)) return undefined
  const ids = bucket.ids.filter((id) => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return undefined
  const entries = Array.isArray(bucket.entries) ? bucket.entries : []
  return {
    ids,
    entries,
    importedAt: typeof bucket.importedAt === 'number' ? bucket.importedAt : 0,
    from: typeof bucket.from === 'string' ? bucket.from : 'import'
  }
}

/**
 * Store or clear the account list for `options.account` without clobbering
 * other accounts' lists.
 *
 * @param {string} regionId
 * @param {(string | object)[]} models ids or captured model records
 * @param {{ account?: string, from?: string, dir?: string }} [options]
 * @returns {{ saved: boolean, count: number, cleared?: boolean, withMeta?: number }}
 */
export function writeOfficialList(regionId, models, options = {}) {
  try {
    const store = readStore(regionId, options)
    const key = accountKeyOf(options.account)
    const byId = new Map()
    for (const item of models ?? []) {
      const entry = normalizeItem(item)
      if (entry === undefined) continue
      const rich = typeof item === 'object' && item !== null && Object.keys(item).some((k) => k !== 'id')
      const previous = byId.get(entry.id)
      byId.set(entry.id, {
        entry: { ...(previous?.entry ?? {}), ...entry },
        rich: rich || previous?.rich === true
      })
    }
    if (byId.size === 0) {
      delete store.accounts[key]
      writeJsonAtomic(listPath(regionId, options), store)
      return { saved: true, count: 0, cleared: true }
    }
    const ids = [...byId.keys()]
    const entries = ids.filter((id) => byId.get(id).rich).map((id) => byId.get(id).entry)
    store.accounts[key] = {
      importedAt: Date.now(),
      from: typeof options.from === 'string' && options.from.length > 0 ? options.from : 'import',
      ids,
      entries
    }
    writeJsonAtomic(listPath(regionId, options), store)
    return { saved: true, count: ids.length, withMeta: entries.length }
  } catch {
    return { saved: false, count: 0 }
  }
}

/**
 * Fields an import may fill in when the live sources do not have them.
 * `credits` is intentionally excluded because pricing is live-only.
 */
const ENRICHABLE = ['name', 'descriptionZh', 'descriptionEn', 'contextWindow', 'maxTokens', 'defaultEffort', 'requiredUserType']

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function enrich(entry, captured) {
  if (captured === undefined) return entry
  const patch = {}
  for (const field of ENRICHABLE) {
    if (entry[field] === undefined && captured[field] !== undefined) patch[field] = captured[field]
  }
  const levels = [...new Set([
    ...(entry.efforts === undefined ? [] : Object.keys(entry.efforts)),
    ...(captured.efforts === undefined ? [] : Object.keys(captured.efforts))
  ])]
  if (levels.length > 0) patch.efforts = Object.fromEntries(levels.map((level) => [level, level]))
  if (captured.input !== undefined && captured.input.length > (entry.input === undefined ? 0 : entry.input.length)) {
    patch.input = captured.input
  }
  const changed = Object.entries(patch).filter(([field, value]) => !same(entry[field], value))
  return changed.length === 0 ? entry : { ...entry, ...Object.fromEntries(changed) }
}

/**
 * Apply the list to a catalog: mark members `official`, demote the rest, enrich
 * members whose live entry is missing fields, and append unknown members while
 * filtering out non-advertisable ids (aliases/presets).
 *
 * @param {object[]} entries
 * @returns {{ entries: object[], added: number, enriched: number, official: number }}
 */
export function applyOfficialList(entries, list) {
  if (list === undefined) {
    return { entries, added: 0, enriched: 0, official: entries.filter((entry) => entry.official === true).length }
  }
  const captured = new Map((list.entries ?? []).map((entry) => [entry.id, entry]))
  const advertised = entries.filter((entry) => isAdvertisableId(entry.id))
  const wanted = new Set(list.ids.filter((id) => isAdvertisableId(id)))
  const seen = new Set(advertised.map((entry) => entry.id))
  let enriched = 0
  const marked = advertised.map((entry) => {
    const withMeta = enrich(entry, captured.get(entry.id))
    if (withMeta !== entry) enriched += 1
    return (wanted.has(entry.id) === (withMeta.official === true) ? withMeta : { ...withMeta, official: wanted.has(entry.id) })
  })
  const appended = [...wanted]
    .filter((id) => !seen.has(id))
    .map((id) => {
      const meta = captured.get(id)
      return meta === undefined
        ? { id, name: id, input: ['text'], official: true, imported: true }
        : { ...meta, official: true, imported: true }
    })
  return { entries: [...marked, ...appended], added: appended.length, enriched, official: wanted.size }
}
