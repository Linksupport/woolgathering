/**
 * Application home directory, safe path resolution, atomic JSON writes, and
 * current-user-only file/directory permission hardening.
 *
 * Uses `$WOOLGATHERING_HOME` (evaluated dynamically at call time so isolated tests
 * can override it without re-importing), defaulting to `~/.woolgathering`.
 * On POSIX, permissions are locked down with `chmod 0700`/`0600`.
 * On Windows, permissions are locked down via `icacls` using the current process
 * SID from `whoami /user` (never `%USERNAME%`).
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const WINDOWS_SID_RE = /\b(S-1-\d+(?:-\d+)+)\b/

let cachedWindowsSid
let stagingCounter = 0

function assertSafeSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('At least one storage path segment is required')
  }
  for (const segment of segments) {
    if (typeof segment !== 'string' || segment.length === 0) {
      throw new Error('Storage path segment must be a non-empty string')
    }
    if (
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\') ||
      segment.includes('\0') ||
      isAbsolute(segment) ||
      /^[A-Za-z]:/.test(segment)
    ) {
      throw new Error(`Unsafe storage path segment: ${segment}`)
    }
  }
}

/**
 * Resolve `$WOOLGATHERING_HOME` dynamically, falling back to `~/.woolgathering`.
 *
 * @returns {string}
 */
export function woolgatheringHome() {
  const raw = typeof process.env.WOOLGATHERING_HOME === 'string'
    ? process.env.WOOLGATHERING_HOME.trim()
    : ''
  return raw.length > 0 ? resolve(raw) : join(homedir(), '.woolgathering')
}

/**
 * Resolve the current process user's Windows SID (`S-1-...`) via `whoami /user`.
 * Returns `undefined` on non-Windows platforms.
 *
 * @param {object} [options]
 * @param {boolean} [options.bypassCache]
 * @returns {string | undefined}
 */
export function currentWindowsSid(options = {}) {
  if (process.platform !== 'win32') return undefined
  if (options?.bypassCache !== true && typeof cachedWindowsSid === 'string' && cachedWindowsSid.length > 0) {
    return cachedWindowsSid
  }

  let output
  try {
    output = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true
    })
  } catch (error) {
    throw new Error(`Failed to resolve current Windows SID via whoami: ${error instanceof Error ? error.message : String(error)}`)
  }

  const match = WINDOWS_SID_RE.exec(String(output ?? ''))
  if (!match) {
    throw new Error('whoami /user did not return a valid Windows SID')
  }

  cachedWindowsSid = match[1]
  return cachedWindowsSid
}

/**
 * Restrict a file or directory to the current OS user only.
 * Never silently swallows permission command failures.
 *
 * @param {string} targetPath
 * @param {object} [options]
 * @param {boolean} [options.isDirectory]
 * @param {boolean} [options.bypassCache]
 * @returns {{ ok: true, method: 'posix' } | { ok: true, method: 'icacls', sid: string }}
 */
export function restrictToCurrentUser(targetPath, options = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new TypeError('targetPath must be a non-empty string')
  }

  const isDirectory = options?.isDirectory === true
  const resolved = resolve(targetPath)

  if (process.platform !== 'win32') {
    chmodSync(resolved, isDirectory ? 0o700 : 0o600)
    return { ok: true, method: 'posix' }
  }

  const sid = currentWindowsSid(options)
  const permSpec = isDirectory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`
  execFileSync('icacls', [resolved, '/inheritance:r', '/grant:r', permSpec], {
    encoding: 'utf8',
    windowsHide: true
  })
  return { ok: true, method: 'icacls', sid }
}

/**
 * Ensure `$WOOLGATHERING_HOME` exists and optionally harden its ACLs.
 *
 * @param {object} [options]
 * @param {boolean} [options.restrictAccess]
 * @returns {string}
 */
export function ensureHomeDir(options = {}) {
  const dir = woolgatheringHome()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (options?.restrictAccess === true) {
    restrictToCurrentUser(dir, { isDirectory: true })
  }
  return dir
}

/**
 * Ensure a relative subdirectory under `$WOOLGATHERING_HOME` exists.
 *
 * @param {...string} segments
 * @returns {string}
 */
export function ensureStorageDir(...segments) {
  assertSafeSegments(segments)
  const dir = join(woolgatheringHome(), ...segments)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/**
 * Resolve a safe relative file path under `$WOOLGATHERING_HOME`.
 *
 * @param {...string} segments
 * @returns {string}
 */
export function storageFilePath(...segments) {
  assertSafeSegments(segments)
  return join(woolgatheringHome(), ...segments)
}

/**
 * Ensure and return the per-platform data directory under `$WOOLGATHERING_HOME/platforms/<scope>`.
 *
 * @param {string} scope
 * @returns {string}
 */
export function platformDataDir(scope) {
  return ensureStorageDir('platforms', scope)
}

/**
 * Read a UTF-8 JSON file, returning `fallback` when missing or invalid JSON.
 *
 * @template T
 * @param {string} filePath
 * @param {T} [fallback]
 * @returns {any}
 */
export function readJsonFile(filePath, fallback = undefined) {
  try {
    const raw = readFileSync(resolve(filePath), 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

/**
 * Write JSON atomically in the target directory (preventing EXDEV), with optional
 * pre-rename directory/staging ACL hardening and backup rotation.
 *
 * @param {string} targetPath
 * @param {unknown} value
 * @param {object} [options]
 * @param {boolean} [options.pretty]
 * @param {number} [options.mode]
 * @param {number} [options.dirMode]
 * @param {boolean} [options.restrictDir]
 * @param {boolean} [options.restrictAccess]
 * @param {string} [options.backupPath]
 * @returns {string}
 */
export function writeJsonAtomic(targetPath, value, options = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new TypeError('targetPath must be a non-empty string')
  }

  const serialized = JSON.stringify(value, null, options?.pretty === true ? 2 : 0)
  if (serialized === undefined) {
    throw new TypeError('Cannot serialize undefined value to JSON')
  }
  const content = `${serialized}\n`

  const resolvedTarget = resolve(targetPath)
  const parentDir = dirname(resolvedTarget)
  const fileMode = options?.mode ?? 0o600
  const dirMode = options?.dirMode ?? 0o700
  const restrictAccess = options?.restrictAccess === true
  const restrictDir = options?.restrictDir === true || restrictAccess

  mkdirSync(parentDir, { recursive: true, mode: dirMode })
  if (restrictDir) {
    restrictToCurrentUser(parentDir, { isDirectory: true })
  }

  const staging = join(parentDir, `.${basename(resolvedTarget)}.${process.pid}.${++stagingCounter}.tmp`)

  try {
    writeFileSync(staging, content, { encoding: 'utf8', mode: fileMode })
    if (restrictAccess) {
      restrictToCurrentUser(staging, { isDirectory: false })
    }

    if (typeof options?.backupPath === 'string' && options.backupPath.length > 0) {
      const resolvedBackup = resolve(options.backupPath)
      mkdirSync(dirname(resolvedBackup), { recursive: true, mode: dirMode })
      try {
        renameSync(resolvedTarget, resolvedBackup)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }

    renameSync(staging, resolvedTarget)

    if (restrictAccess) {
      restrictToCurrentUser(resolvedTarget, { isDirectory: false })
      if (process.platform !== 'win32' && options?.mode !== undefined) {
        chmodSync(resolvedTarget, fileMode)
      }
    } else if (process.platform !== 'win32' && options?.mode !== undefined) {
      chmodSync(resolvedTarget, fileMode)
    }
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // Ignore staging cleanup error so the original failure is preserved.
    }
    throw error
  }

  return resolvedTarget
}
