#!/usr/bin/env node
/**
 * Zero-dependency Windows desktop shortcut, icon, and autostart installer.
 *
 * Usage:
 *   node scripts/install-desktop.mjs --status
 *   node scripts/install-desktop.mjs --install
 *   node scripts/install-desktop.mjs --autostart on|off
 *   node scripts/install-desktop.mjs --uninstall
 */

import { execFileSync as defaultExecFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readInstanceLock, runtimeDir } from '#core/runtime/instance-lock'
import { logFilePath } from '#core/runtime/log-sink'
import {
  defaultVbsLauncherPath,
  getAutostartStatus,
  resolveWindowsShortcutDirs,
  setAutostartEnabled
} from '#desktop/autostart'
import { findAppBrowser } from '#desktop/browser-app'

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * Generate a valid 32x32 32-bit RGBA Windows `.ico` binary in pure JavaScript
 * (blue-to-green gradient circle with crisp `WG` monogram, zero external assets).
 *
 * @returns {Buffer}
 */
export function buildAppIconIco() {
  const width = 32
  const height = 32
  const xorSize = width * height * 4
  const andRowBytes = Math.ceil(width / 32) * 4
  const andSize = andRowBytes * height
  const dibHeaderSize = 40
  const imageSize = dibHeaderSize + xorSize + andSize
  const totalSize = 6 + 16 + imageSize

  const buf = Buffer.alloc(totalSize)

  // ICONDIR (6 bytes)
  buf.writeUInt16LE(0, 0) // reserved
  buf.writeUInt16LE(1, 2) // type: ICO
  buf.writeUInt16LE(1, 4) // count: 1

  // ICONDIRENTRY (16 bytes)
  buf.writeUInt8(width, 6)
  buf.writeUInt8(height, 7)
  buf.writeUInt8(0, 8)
  buf.writeUInt8(0, 9)
  buf.writeUInt16LE(1, 10) // planes
  buf.writeUInt16LE(32, 12) // bpp
  buf.writeUInt32LE(imageSize, 14)
  buf.writeUInt32LE(22, 18) // offset

  // BITMAPINFOHEADER (40 bytes)
  const dibOffset = 22
  buf.writeUInt32LE(dibHeaderSize, dibOffset)
  buf.writeInt32LE(width, dibOffset + 4)
  buf.writeInt32LE(height * 2, dibOffset + 8) // XOR + AND mask height
  buf.writeUInt16LE(1, dibOffset + 12)
  buf.writeUInt16LE(32, dibOffset + 14)
  buf.writeUInt32LE(0, dibOffset + 16) // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, dibOffset + 20)

  // Simple 5x7 pixel glyphs for "W" and "G"
  const glyphW = [
    '10001',
    '10001',
    '10001',
    '10101',
    '10101',
    '11011',
    '10001'
  ]
  const glyphG = [
    '01110',
    '10001',
    '10000',
    '10111',
    '10001',
    '10001',
    '01110'
  ]

  const isGlyphPixel = (x, y) => {
    const gy = Math.floor((y - 9) / 2)
    if (gy < 0 || gy >= 7) return false
    const wx = Math.floor((x - 5) / 2)
    if (wx >= 0 && wx < 5 && glyphW[gy][wx] === '1') return true
    const gx = Math.floor((x - 17) / 2)
    if (gx >= 0 && gx < 5 && glyphG[gy][gx] === '1') return true
    return false
  }

  const pixelOffset = dibOffset + dibHeaderSize
  const cx = 15.5
  const cy = 15.5
  const radius = 14.5

  for (let y = 0; y < height; y += 1) {
    // BMP pixel data is stored bottom-up
    const rowIndex = height - 1 - y
    for (let x = 0; x < width; x += 1) {
      const idx = pixelOffset + (rowIndex * width + x) * 4
      const dx = x - cx
      const dy = y - cy
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > radius) {
        buf[idx] = 0
        buf[idx + 1] = 0
        buf[idx + 2] = 0
        buf[idx + 3] = 0
        continue
      }
      if (isGlyphPixel(x, y)) {
        // Dark ink monogram (#0b1017) in BGRA
        buf[idx] = 0x17
        buf[idx + 1] = 0x10
        buf[idx + 2] = 0x0b
        buf[idx + 3] = 0xff
      } else {
        // Blue (#3b82f6) to Green (#22c55e) diagonal gradient in BGRA
        const t = Math.min(1, Math.max(0, (x + y) / (width + height - 2)))
        const r = Math.round(0x3b + (0x22 - 0x3b) * t)
        const g = Math.round(0x82 + (0xc5 - 0x82) * t)
        const b = Math.round(0xf6 + (0x5e - 0xf6) * t)
        buf[idx] = b
        buf[idx + 1] = g
        buf[idx + 2] = r
        buf[idx + 3] = 0xff
      }
    }
  }

  return buf
}

export function iconFilePath() {
  return join(runtimeDir(), 'woolgathering.ico')
}

export function writeAppIcon(targetPath = iconFilePath()) {
  mkdirSync(resolve(targetPath, '..'), { recursive: true })
  const ico = buildAppIconIco()
  writeFileSync(targetPath, ico)
  return targetPath
}

function createWindowsLnk({ lnkPath, targetPath, args, workingDir, iconPath, description }, execFn) {
  mkdirSync(resolve(lnkPath, '..'), { recursive: true })
  const psScript = [
    '$ws = New-Object -ComObject WScript.Shell',
    '$sc = $ws.CreateShortcut($env:WG_LNK_PATH)',
    '$sc.TargetPath = $env:WG_LNK_TARGET',
    '$sc.Arguments = $env:WG_LNK_ARGS',
    '$sc.WorkingDirectory = $env:WG_LNK_WORKDIR',
    '$sc.Description = $env:WG_LNK_DESC',
    'if ($env:WG_LNK_ICON) { $sc.IconLocation = "$($env:WG_LNK_ICON),0" }',
    '$sc.Save()'
  ].join('; ')

  execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      WG_LNK_PATH: lnkPath,
      WG_LNK_TARGET: targetPath,
      WG_LNK_ARGS: args,
      WG_LNK_WORKDIR: workingDir,
      WG_LNK_DESC: description,
      WG_LNK_ICON: iconPath
    }
  })
}

/**
 * Install Desktop and Start Menu shortcuts pointing to `wscript.exe` + `woolgathering.vbs`.
 *
 * @param {object} [options]
 */
export function installDesktopShortcuts(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, installed: [] }
  }
  const execFn = typeof options.execFileSync === 'function' ? options.execFileSync : defaultExecFileSync
  const dirs = options.dirs ?? resolveWindowsShortcutDirs(options.env)
  const vbsPath = options.vbsPath ?? defaultVbsLauncherPath()
  const iconPath = writeAppIcon(options.iconPath ?? iconFilePath())

  const installed = []
  const targets = [
    dirs.desktopDir ? join(dirs.desktopDir, 'woolgathering.lnk') : '',
    dirs.startMenuDir ? join(dirs.startMenuDir, 'woolgathering.lnk') : ''
  ].filter(Boolean)

  for (const lnkPath of targets) {
    createWindowsLnk(
      {
        lnkPath,
        targetPath: 'wscript.exe',
        args: `//nologo "${vbsPath}"`,
        workingDir: PROJECT_ROOT,
        iconPath,
        description: 'woolgathering - Local AI Credit Pool & OpenAI Gateway'
      },
      execFn
    )
    installed.push(lnkPath)
  }

  return { supported: true, iconPath, installed }
}

/**
 * Remove Desktop & Start Menu shortcuts and disable login autostart.
 * Does NOT remove user accounts, credentials, or settings.
 *
 * @param {object} [options]
 */
export function uninstallDesktopShortcuts(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, removed: [], autostartDisabled: false }
  }
  const dirs = options.dirs ?? resolveWindowsShortcutDirs(options.env)
  const candidates = [
    dirs.desktopDir ? join(dirs.desktopDir, 'woolgathering.lnk') : '',
    dirs.startMenuDir ? join(dirs.startMenuDir, 'woolgathering.lnk') : ''
  ].filter(Boolean)

  const removed = []
  for (const lnkPath of candidates) {
    if (existsSync(lnkPath)) {
      rmSync(lnkPath, { force: true })
      removed.push(lnkPath)
    }
  }
  const autoRes = setAutostartEnabled(false, options)
  return { supported: true, removed, autostartDisabled: !autoRes.enabled }
}

/**
 * Collect current desktop integration status (non-sensitive).
 *
 * @param {object} [options]
 */
export function getDesktopStatus(options = {}) {
  const dirs = options.dirs ?? resolveWindowsShortcutDirs(options.env)
  const desktopShortcut = dirs.desktopDir ? join(dirs.desktopDir, 'woolgathering.lnk') : ''
  const startMenuShortcut = dirs.startMenuDir ? join(dirs.startMenuDir, 'woolgathering.lnk') : ''
  const browser = findAppBrowser(options)
  const autostart = getAutostartStatus(options)
  const activeInstance = readInstanceLock() ?? null

  return {
    platform: options.platform ?? process.platform,
    browser: browser ?? null,
    shortcuts: {
      desktop: { path: desktopShortcut, exists: desktopShortcut ? existsSync(desktopShortcut) : false },
      startMenu: { path: startMenuShortcut, exists: startMenuShortcut ? existsSync(startMenuShortcut) : false }
    },
    autostart,
    logFile: logFilePath(),
    activeInstance
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  const argv = process.argv.slice(2)
  const asJson = argv.includes('--json')
  const print = (obj, fallbackText) => {
    if (asJson) console.log(JSON.stringify(obj, null, 2))
    else console.log(fallbackText)
  }

  if (argv.includes('--uninstall')) {
    const res = uninstallDesktopShortcuts()
    print(res, `已卸载桌面入口（移除 ${res.removed.length} 个快捷方式，已关闭开机自启；账号与凭据已保留）`)
  } else if (argv.includes('--autostart')) {
    const idx = argv.indexOf('--autostart')
    const val = (argv[idx + 1] ?? '').toLowerCase()
    if (val !== 'on' && val !== 'off') {
      console.error('用法: node scripts/install-desktop.mjs --autostart on|off')
      process.exitCode = 1
    } else {
      const res = setAutostartEnabled(val === 'on')
      print(res, res.enabled ? `已开启 Windows 开机静默托盘自启` : '已关闭 Windows 开机自启')
    }
  } else if (argv.includes('--install')) {
    const res = installDesktopShortcuts()
    print(res, `已创建桌面与开始菜单快捷方式：\n${res.installed.map((p) => `  - ${p}`).join('\n')}`)
  } else {
    const status = getDesktopStatus()
    print(
      status,
      [
        `woolgathering 桌面集成状态 (${status.platform}):`,
        `  应用窗口浏览器: ${status.browser ? `${status.browser.name} (${status.browser.executable})` : '未检测到 Edge/Chrome（将回落默认浏览器）'}`,
        `  桌面快捷方式:   ${status.shortcuts.desktop.exists ? '已安装' : '未安装'} (${status.shortcuts.desktop.path || '—'})`,
        `  开始菜单入口:   ${status.shortcuts.startMenu.exists ? '已安装' : '未安装'} (${status.shortcuts.startMenu.path || '—'})`,
        `  开机静默自启:   ${status.autostart.enabled ? '已开启' : '未开启'}`,
        `  日志文件位置:   ${status.logFile}`,
        `  当前运行实例:   ${status.activeInstance ? `PID ${status.activeInstance.pid} @ ${status.activeInstance.url}` : '未通过桌面启动器运行'}`
      ].join('\n')
    )
  }
}
