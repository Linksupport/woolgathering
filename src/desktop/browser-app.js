/**
 * Standalone frameless desktop app-window launcher using system-installed
 * Microsoft Edge / Google Chrome (`--app=<url>`), with zero bundled browser bloat.
 *
 * Uses dynamic environment variables (`ProgramFiles`, `ProgramFiles(x86)`,
 * `LOCALAPPDATA`) rather than hardcoded drive letters so it works across any
 * Windows installation.
 */

import { spawn } from 'node:child_process'
import { existsSync as defaultExistsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { runtimeDir } from '#core/runtime/instance-lock'

const DEFAULT_WIDTH = 1220
const DEFAULT_HEIGHT = 820

/**
 * Return ordered Chromium-based browser executable candidates for the given OS.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [platform]
 * @returns {Array<{ name: string, executable: string }>}
 */
export function defaultBrowserCandidates(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const roots = [
      env['ProgramFiles(x86)'],
      env.ProgramFiles,
      env.LOCALAPPDATA
    ].filter((dir) => typeof dir === 'string' && dir.trim().length > 0)

    const specs = [
      { name: 'Microsoft Edge', rel: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
      { name: 'Google Chrome', rel: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
      { name: 'Brave', rel: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'] }
    ]

    const out = []
    const seen = new Set()
    for (const spec of specs) {
      for (const root of roots) {
        const executable = join(root, ...spec.rel)
        const key = executable.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ name: spec.name, executable })
      }
    }
    return out
  }

  if (platform === 'darwin') {
    return [
      { name: 'Microsoft Edge', executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { name: 'Google Chrome', executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'Brave', executable: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' }
    ]
  }

  return [
    { name: 'Microsoft Edge', executable: '/usr/bin/microsoft-edge' },
    { name: 'Google Chrome', executable: '/usr/bin/google-chrome' },
    { name: 'Chromium', executable: '/usr/bin/chromium' },
    { name: 'Chromium', executable: '/usr/bin/chromium-browser' }
  ]
}

/**
 * Locate the first installed app-mode-capable Chromium browser.
 *
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.existsSync]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.platform]
 * @returns {{ name: string, executable: string } | undefined}
 */
export function findAppBrowser(options = {}) {
  const exists = typeof options.existsSync === 'function' ? options.existsSync : defaultExistsSync
  const candidates = defaultBrowserCandidates(options.env, options.platform)
  for (const candidate of candidates) {
    if (exists(candidate.executable)) return candidate
  }
  return undefined
}

/**
 * Dedicated isolated browser profile directory for the standalone app window.
 *
 * @returns {string}
 */
export function appProfileDir() {
  return join(runtimeDir(), 'app-profile')
}

/**
 * Build CLI arguments for launching a standalone frameless `--app` window.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {string} [options.profileDir]
 * @param {number} [options.width]
 * @param {number} [options.height]
 * @returns {string[]}
 */
export function buildAppWindowArgs(url, options = {}) {
  const profileDir = typeof options.profileDir === 'string' && options.profileDir.length > 0
    ? options.profileDir
    : appProfileDir()
  const width = Number.isInteger(options.width) && options.width >= 400 ? options.width : DEFAULT_WIDTH
  const height = Number.isInteger(options.height) && options.height >= 300 ? options.height : DEFAULT_HEIGHT

  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    '--disable-extensions',
    '--disable-sync',
    '--disable-features=msImplicitSignIn,msEdgeAccountConsistency',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps'
  ]
}

function openWithSystemDefault(url, spawnFn, platform) {
  if (platform === 'win32') {
    const child = spawnFn('cmd', ['/c', 'start', '""', `"${url}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true
    })
    child?.on?.('error', () => {})
    child?.unref?.()
    return true
  }
  const cmd = platform === 'darwin' ? 'open' : 'xdg-open'
  const child = spawnFn(cmd, [url], { detached: true, stdio: 'ignore' })
  child?.on?.('error', () => {})
  child?.unref?.()
  return true
}

/**
 * Open the local woolgathering Web UI in a standalone desktop app window
 * (Edge / Chrome `--app` mode), falling back to the OS default browser if none found.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.existsSync]
 * @param {typeof spawn} [options.spawn]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.platform]
 * @param {string} [options.profileDir]
 * @param {number} [options.width]
 * @param {number} [options.height]
 * @returns {{ ok: boolean, mode: 'app-window' | 'default-browser', browser?: string, executable?: string }}
 */
export function openDesktopAppWindow(url, options = {}) {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new TypeError('openDesktopAppWindow requires a non-empty URL')
  }
  const spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn
  const platform = options.platform ?? process.platform
  const browser = findAppBrowser(options)

  if (browser) {
    const profileDir = typeof options.profileDir === 'string' && options.profileDir.length > 0
      ? options.profileDir
      : appProfileDir()
    try {
      mkdirSync(profileDir, { recursive: true })
    } catch {
      // Best-effort profile creation
    }
    const args = buildAppWindowArgs(url, { ...options, profileDir })
    const child = spawnFn(browser.executable, args, {
      detached: true,
      stdio: 'ignore'
    })
    child?.on?.('error', () => {})
    child?.unref?.()
    return {
      ok: true,
      mode: 'app-window',
      browser: browser.name,
      executable: browser.executable
    }
  }

  openWithSystemDefault(url, spawnFn, platform)
  return { ok: true, mode: 'default-browser' }
}
