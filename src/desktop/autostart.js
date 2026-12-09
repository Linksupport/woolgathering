/**
 * Windows per-user silent autostart manager (`HKCU\...\Run`).
 *
 * Uses `execFileSync('reg.exe', [...])` with strict argument arrays (zero shell
 * interpolation) and injectable runners for clean offline testing.
 */

import { execFileSync as defaultExecFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export const AUTOSTART_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const AUTOSTART_VALUE_NAME = 'woolgathering'

const DEFAULT_VBS_PATH = fileURLToPath(new URL('../../desktop/woolgathering.vbs', import.meta.url))

/**
 * Default absolute path to `desktop/woolgathering.vbs` in this checkout.
 *
 * @returns {string}
 */
export function defaultVbsLauncherPath() {
  return DEFAULT_VBS_PATH
}

/**
 * Build the Windows HKCU Run command string for silent tray startup.
 *
 * @param {object} [options]
 * @param {string} [options.vbsPath]
 * @returns {string}
 */
export function buildAutostartCommand(options = {}) {
  const vbsPath = typeof options.vbsPath === 'string' && options.vbsPath.trim().length > 0
    ? options.vbsPath.trim()
    : defaultVbsLauncherPath()
  return `wscript.exe //nologo "${vbsPath}" -Silent`
}

function parseRegQueryValue(output, valueName) {
  if (typeof output !== 'string') return ''
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.toLowerCase().startsWith(valueName.toLowerCase())) continue
    const match = /^\S+\s+REG_\w+\s+(.+)$/i.exec(trimmed)
    if (match) return match[1].trim()
  }
  return ''
}

/**
 * Query whether Windows login autostart is currently enabled for the current user.
 *
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {typeof defaultExecFileSync} [options.execFileSync]
 * @returns {{ supported: boolean, enabled: boolean, command: string }}
 */
export function getAutostartStatus(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, enabled: false, command: '' }
  }
  const run = typeof options.execFileSync === 'function' ? options.execFileSync : defaultExecFileSync
  try {
    const out = run('reg.exe', ['query', AUTOSTART_REG_KEY, '/v', AUTOSTART_VALUE_NAME], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const command = parseRegQueryValue(String(out ?? ''), AUTOSTART_VALUE_NAME)
    return { supported: true, enabled: command.length > 0, command }
  } catch {
    return { supported: true, enabled: false, command: '' }
  }
}

/**
 * Enable or disable Windows login silent autostart in `HKCU\...\Run`.
 *
 * @param {boolean} enabled
 * @param {object} [options]
 * @param {string} [options.vbsPath]
 * @param {string} [options.platform]
 * @param {typeof defaultExecFileSync} [options.execFileSync]
 * @returns {{ supported: boolean, enabled: boolean, command: string }}
 */
export function setAutostartEnabled(enabled, options = {}) {
  if (typeof enabled !== 'boolean') {
    throw new TypeError('setAutostartEnabled requires a boolean')
  }
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, enabled: false, command: '' }
  }
  const run = typeof options.execFileSync === 'function' ? options.execFileSync : defaultExecFileSync

  if (enabled) {
    const command = buildAutostartCommand(options)
    run('reg.exe', ['add', AUTOSTART_REG_KEY, '/v', AUTOSTART_VALUE_NAME, '/t', 'REG_SZ', '/d', command, '/f'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return { supported: true, enabled: true, command }
  }

  try {
    run('reg.exe', ['delete', AUTOSTART_REG_KEY, '/v', AUTOSTART_VALUE_NAME, '/f'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch {
    // Ignore when the registry value does not exist
  }
  return { supported: true, enabled: false, command: '' }
}

/**
 * Helper to resolve standard Windows shortcut directories without hardcoded drive letters.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ desktopDir: string, startMenuDir: string }}
 */
export function resolveWindowsShortcutDirs(env = process.env) {
  const userProfile = env.USERPROFILE || ''
  const appData = env.APPDATA || ''
  return {
    desktopDir: userProfile ? join(userProfile, 'Desktop') : '',
    startMenuDir: appData ? join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : ''
  }
}
