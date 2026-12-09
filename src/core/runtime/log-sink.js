/**
 * Size-rotating, redacted file log sink (`$WOOLGATHERING_HOME/logs/woolgathering.log`).
 *
 * Red Line 1: Every line written to disk is passed through `redactSecrets()`
 * defensively (in addition to `createLogger()`'s built-in redaction) so
 * plaintext tokens, JWTs, or API keys are never persisted to log files.
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { redactSecrets } from '#core/logger'
import { woolgatheringHome } from '#core/storage/paths'

export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024

/**
 * Directory for rotated log files under `$WOOLGATHERING_HOME`.
 *
 * @returns {string}
 */
export function logsDir() {
  return join(woolgatheringHome(), 'logs')
}

/**
 * Absolute path to the active log file.
 *
 * @returns {string}
 */
export function logFilePath() {
  return join(logsDir(), 'woolgathering.log')
}

function rotateIfNeeded(filePath, maxBytes) {
  try {
    if (!existsSync(filePath)) return
    const st = statSync(filePath)
    if (st.size < maxBytes) return
    const backupPath = `${filePath}.1`
    rmSync(backupPath, { force: true })
    renameSync(filePath, backupPath)
  } catch {
    // Best-effort rotation; never crash caller
  }
}

/**
 * Create a logger sink that appends redacted lines to `woolgathering.log`
 * with automatic single-backup rotation when exceeding `maxBytes`.
 *
 * @param {object} [options]
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.mirrorConsole]
 * @returns {(entry: { timestamp: string, level: string, message: string }) => void}
 */
export function createFileLogSink(options = {}) {
  const maxBytes = typeof options.maxBytes === 'number' && Number.isInteger(options.maxBytes) && options.maxBytes >= 1024
    ? options.maxBytes
    : DEFAULT_MAX_LOG_BYTES
  const mirrorConsole = options.mirrorConsole === true

  return function fileLogSink(entry) {
    const safeMsg = redactSecrets(String(entry?.message ?? ''))
    const ts = typeof entry?.timestamp === 'string' ? entry.timestamp : new Date().toISOString()
    const level = typeof entry?.level === 'string' ? entry.level.toUpperCase() : 'INFO'
    const line = `${ts} ${level} ${safeMsg}\n`

    try {
      const dir = logsDir()
      mkdirSync(dir, { recursive: true })
      const target = logFilePath()
      rotateIfNeeded(target, maxBytes)
      appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Logging must never crash runtime operations
    }

    if (mirrorConsole) {
      if (level === 'ERROR') console.error(line.trimEnd())
      else if (level === 'WARN') console.warn(line.trimEnd())
      else console.log(line.trimEnd())
    }
  }
}
