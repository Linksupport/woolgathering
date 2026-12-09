/**
 * Cross-platform single-instance runtime lock (`$WOOLGATHERING_HOME/runtime/instance.json`).
 *
 * Security & reliability invariants:
 * - Stores ONLY non-secret runtime metadata (`pid`, `host`, `port`, `url`, `startedAt`).
 * - Uses atomic exclusive file creation (`O_CREAT | O_EXCL` via `'wx'`) to prevent
 *   dual-launch races.
 * - Automatically detects and reclaims stale locks left behind by crashed processes.
 * - Only the owning PID may update or release the lock.
 */

import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { readJsonFile, woolgatheringHome, writeJsonAtomic } from '#core/storage/paths'

/**
 * Directory for non-secret runtime files under `$WOOLGATHERING_HOME`.
 *
 * @returns {string}
 */
export function runtimeDir() {
  return join(woolgatheringHome(), 'runtime')
}

/**
 * Path to the single-instance lock file.
 *
 * @returns {string}
 */
export function instanceLockPath() {
  return join(runtimeDir(), 'instance.json')
}

/**
 * Check whether an OS process with `pid` is currently alive.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Read the current single-instance lock metadata, if present and valid.
 *
 * @returns {{ pid: number, host: string, port: number, url: string, startedAt: number } | undefined}
 */
export function readInstanceLock() {
  const parsed = readJsonFile(instanceLockPath())
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined
  return {
    pid: parsed.pid,
    host: typeof parsed.host === 'string' ? parsed.host : '127.0.0.1',
    port: typeof parsed.port === 'number' && Number.isInteger(parsed.port) ? parsed.port : 0,
    url: typeof parsed.url === 'string' ? parsed.url : '',
    startedAt: typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0
  }
}

/**
 * Atomically acquire the single-instance lock.
 *
 * If another live process already owns the lock, returns `{ acquired: false, existing }`.
 * If a stale lock exists (owning PID is no longer alive), reclaims it automatically.
 *
 * @param {object} [info]
 * @param {number} [info.pid]
 * @param {string} [info.host]
 * @param {number} [info.port]
 * @param {string} [info.url]
 * @param {(pid: number) => boolean} [info.checkAlive]
 * @returns {{ acquired: true, lock: object, lockPath: string } | { acquired: false, existing: object, lockPath: string }}
 */
export function acquireInstanceLock(info = {}) {
  const dir = runtimeDir()
  mkdirSync(dir, { recursive: true })
  const lockPath = instanceLockPath()
  const pid = typeof info.pid === 'number' && Number.isInteger(info.pid) && info.pid > 0 ? info.pid : process.pid
  const checkAlive = typeof info.checkAlive === 'function' ? info.checkAlive : isPidAlive

  const lock = {
    pid,
    host: typeof info.host === 'string' && info.host.length > 0 ? info.host : '127.0.0.1',
    port: typeof info.port === 'number' && Number.isInteger(info.port) && info.port >= 0 ? info.port : 0,
    url: typeof info.url === 'string' ? info.url : '',
    startedAt: Date.now()
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let fd
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(fd, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
      closeSync(fd)
      fd = undefined
      return { acquired: true, lock, lockPath }
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
      }
      if (error?.code !== 'EEXIST') throw error

      const existing = readInstanceLock()
      if (existing && existing.pid !== pid && checkAlive(existing.pid)) {
        return { acquired: false, existing, lockPath }
      }
      // Stale or corrupt lock: clean up and retry exclusive create
      rmSync(lockPath, { force: true })
    }
  }

  const existing = readInstanceLock()
  if (existing) return { acquired: false, existing, lockPath }
  throw new Error(`Unable to acquire instance lock at ${lockPath}`)
}

/**
 * Update the bound `{ host, port, url }` on the lock owned by `ownerPid`.
 *
 * @param {{ host?: string, port?: number, url?: string }} patch
 * @param {number} [ownerPid]
 * @returns {object | undefined}
 */
export function updateInstanceLock(patch = {}, ownerPid = process.pid) {
  const existing = readInstanceLock()
  if (!existing || existing.pid !== ownerPid) return undefined
  const next = {
    ...existing,
    ...(typeof patch.host === 'string' && patch.host.length > 0 ? { host: patch.host } : {}),
    ...(typeof patch.port === 'number' && Number.isInteger(patch.port) && patch.port >= 0 ? { port: patch.port } : {}),
    ...(typeof patch.url === 'string' ? { url: patch.url } : {})
  }
  writeJsonAtomic(instanceLockPath(), next, { pretty: true })
  return next
}

/**
 * Release the single-instance lock if and only if it belongs to `ownerPid`.
 *
 * @param {number} [ownerPid]
 * @returns {boolean}
 */
export function releaseInstanceLock(ownerPid = process.pid) {
  const existing = readInstanceLock()
  if (!existing || existing.pid !== ownerPid) return false
  rmSync(instanceLockPath(), { force: true })
  return true
}
