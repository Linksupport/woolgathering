/**
 * Which models the user wants offered.
 *
 * Default is off for everything, and `enabled-<region>.json` stores only the
 * ids the user enabled. Logging out sets `loggedOut: true` without erasing the
 * `enabled` set so preferences survive across sessions.
 */

import { join } from 'node:path'

import { platformDataDir, readJsonFile, writeJsonAtomic } from '#core/storage/paths'

export const PREFS_VERSION = 2

function prefsDir(options) {
  return options?.dir ?? platformDataDir('workbuddy')
}

function prefsPath(regionId, options) {
  return join(prefsDir(options), `enabled-${regionId}.json`)
}

const idSet = (value) => new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.length > 0) : [])

/** @returns {{ enabled: Set<string>, loggedOut: boolean, updatedAt: number }} */
export function readPrefs(regionId, options = {}) {
  const parsed = readJsonFile(prefsPath(regionId, options))
  if (parsed?.version === 1) {
    return { enabled: idSet(parsed.on), loggedOut: parsed.loggedOut === true, updatedAt: 0 }
  }
  if (parsed?.version !== PREFS_VERSION) return { enabled: new Set(), loggedOut: false, updatedAt: 0 }
  return {
    enabled: idSet(parsed.enabled),
    loggedOut: parsed.loggedOut === true,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
  }
}

function write(regionId, prefs, options = {}) {
  try {
    writeJsonAtomic(prefsPath(regionId, options), {
      version: PREFS_VERSION,
      updatedAt: Date.now(),
      ...(prefs.loggedOut === true ? { loggedOut: true } : {}),
      enabled: [...prefs.enabled].sort()
    })
    return true
  } catch {
    return false
  }
}

/**
 * Whether a model is offered.
 *
 * @param {{ enabled: Set<string>, loggedOut?: boolean }} prefs
 * @param {string} id
 */
export function isEnabled(prefs, id) {
  if (prefs.loggedOut === true) return false
  return prefs.enabled.has(id)
}

/**
 * Mark the region as logged out while preserving the user's `enabled` set.
 */
export function markLoggedOut(regionId, options = {}) {
  const prefs = readPrefs(regionId, options)
  if (prefs.loggedOut === true) return { saved: true, alreadyOut: true }
  return { saved: write(regionId, { ...prefs, loggedOut: true }, options) }
}

/** Clear the logged-out marker; called when a login succeeds. */
export function clearLoggedOut(regionId, options = {}) {
  const prefs = readPrefs(regionId, options)
  if (prefs.loggedOut !== true) return { saved: true }
  return { saved: write(regionId, { ...prefs, loggedOut: false }, options) }
}

/**
 * Record the user's choices, clearing any stale `loggedOut` marker.
 *
 * @returns {{ saved: boolean, on: number, off: number }}
 */
export function setEnabled(regionId, ids, enabled, options = {}) {
  const prefs = readPrefs(regionId, options)
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue
    if (options.reset === true) {
      prefs.enabled.delete(id)
      continue
    }
    if (enabled) prefs.enabled.add(id)
    else prefs.enabled.delete(id)
  }
  return { saved: write(regionId, { ...prefs, loggedOut: false }, options), on: prefs.enabled.size, off: 0 }
}
