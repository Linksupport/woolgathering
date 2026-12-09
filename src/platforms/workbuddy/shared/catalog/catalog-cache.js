/**
 * On-disk cache of the model catalog.
 *
 * Every successful live read is merged into `catalog-<region>.json` by model
 * id: new ids are added, existing ids get refreshed, and absent ids survive
 * until `lastSeen` ages past {@link ENTRY_TTL_MS}. Volatile fields
 * ({@link VOLATILE_FIELDS}) are stripped on both write and read, and writes
 * atomically rotate the replaced snapshot to `catalog-<region>.prev.json`.
 */

import { join } from 'node:path'

import { platformDataDir, readJsonFile, writeJsonAtomic } from '#core/storage/paths'
import { isCatalogModelId, withConsistentEfforts } from './catalog.js'

export const CACHE_VERSION = 1

/**
 * How long an entry the deployment no longer lists survives in the cache.
 * Seven days of the model's own silence (`lastSeen`).
 */
export const ENTRY_TTL_MS = 7 * 24 * 3600_000

/** Modality order used across catalog entries. */
const MODALITY_ORDER = ['text', 'image']

/**
 * Fields that are not cached across snapshots.
 * Stripped on write and on read so stale pricing/promos never leak.
 */
export const VOLATILE_FIELDS = new Set(['credits', 'promotion', 'canDisableThinking'])

function cacheDir(options) {
  return options?.dir ?? platformDataDir('workbuddy')
}

function cachePath(regionId, options) {
  return join(cacheDir(options), `catalog-${regionId}.json`)
}

function previousPath(regionId, options) {
  return join(cacheDir(options), `catalog-${regionId}.prev.json`)
}

function readFile(filePath, now = Date.now()) {
  const parsed = readJsonFile(filePath)
  if (parsed?.version !== CACHE_VERSION) return undefined
  if (!Array.isArray(parsed.entries)) return undefined
  if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return undefined
  return {
    entries: parsed.entries
      .filter((entry) => isCatalogModelId(entry?.id))
      .map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => !VOLATILE_FIELDS.has(key))))
      .filter((entry) => entry.preset !== true)
      .filter((entry) => now - (typeof entry.lastSeen === 'number' && Number.isFinite(entry.lastSeen) ? entry.lastSeen : parsed.savedAt) <= ENTRY_TTL_MS),
    source: typeof parsed.source === 'string' ? parsed.source : 'unknown',
    savedAt: parsed.savedAt,
    liveCount: typeof parsed.liveCount === 'number' ? parsed.liveCount : parsed.entries.length
  }
}

/** @returns {{ entries: object[], source: string, savedAt: number, liveCount: number } | undefined} */
export function readCatalogCache(regionId, options = {}) {
  const now = typeof options?.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const cached = readFile(cachePath(regionId, options), now)
  return cached === undefined || cached.entries.length === 0 ? undefined : cached
}

/**
 * Merge one live read into the cache and store it atomically with a `.prev.json`
 * backup of the prior snapshot.
 *
 * @returns {{ saved: boolean, total: number, added: number }}
 */
export function writeCatalogCache(regionId, source, entries, options = {}) {
  try {
    const now = typeof options?.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
    const target = cachePath(regionId, options)
    const previous = readFile(target, now)
    const byId = new Map()
    for (const entry of previous?.entries ?? []) {
      const lastSeen = typeof entry.lastSeen === 'number' && Number.isFinite(entry.lastSeen) ? entry.lastSeen : previous.savedAt
      if (now - lastSeen > ENTRY_TTL_MS) continue
      byId.set(entry.id, {
        ...entry,
        firstSeen: typeof entry.firstSeen === 'number' ? entry.firstSeen : previous.savedAt,
        lastSeen
      })
    }
    const before = byId.size
    for (const entry of entries) {
      const known = byId.get(entry.id)
      byId.set(entry.id, {
        ...known,
        ...definedOnly(entry),
        ...(known === undefined ? {} : carryForward(known, entry)),
        firstSeen: known?.firstSeen ?? now,
        lastSeen: now
      })
      for (const field of VOLATILE_FIELDS) delete byId.get(entry.id)[field]
    }

    writeJsonAtomic(target, {
      version: CACHE_VERSION,
      savedAt: now,
      source,
      liveCount: entries.length,
      entries: [...byId.values()]
    }, { backupPath: previousPath(regionId, options) })

    return { saved: true, total: byId.size, added: byId.size - before }
  } catch {
    return { saved: false, total: entries.length, added: 0 }
  }
}

/** Drop own properties whose value is `undefined`, so a spread cannot erase. */
function definedOnly(entry) {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))
}

/**
 * What the previous record knows and the fresh one does not. A missing key and
 * an explicitly empty list are treated the same: neither is evidence that the
 * capability went away.
 */
function carryForward(known, entry) {
  const carried = {}
  for (const [key, value] of Object.entries(known)) {
    if (key === 'firstSeen' || key === 'lastSeen' || key === 'id' || VOLATILE_FIELDS.has(key)) continue
    const fresh = entry[key]
    if (fresh === undefined || (Array.isArray(fresh) && fresh.length === 0) || (typeof fresh === 'object' && fresh !== null && !Array.isArray(fresh) && Object.keys(fresh).length === 0)) {
      carried[key] = value
    }
  }
  const modalities = new Set([...(known.input ?? []), ...(entry.input ?? [])])
  if (modalities.size > 0) carried.input = MODALITY_ORDER.filter((modality) => modalities.has(modality))
  const levels = { ...(known.efforts ?? {}), ...(entry.efforts ?? {}) }
  if (Object.keys(levels).length > 0) carried.efforts = levels
  return withConsistentEfforts({ ...entry, ...carried }, [known.defaultEffort])
}
