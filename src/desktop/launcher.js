#!/usr/bin/env node
/**
 * Desktop runtime launcher for woolgathering.
 *
 * Capabilities:
 * - Single-instance lock (`instance.json`): a second launch automatically opens
 *   the standalone desktop window of the already-running instance and exits 0.
 * - Rotating, redacted file logging under `$WOOLGATHERING_HOME/logs/woolgathering.log`.
 * - Launches the single-port `startStandaloneApp()` (Gateway + Web UI + Admin API).
 * - Supports `--tray-managed` (gracefully shuts down when parent tray closes `stdin`).
 */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createLogger } from '#core/logger'
import {
  acquireInstanceLock,
  releaseInstanceLock,
  updateInstanceLock
} from '#core/runtime/instance-lock'
import { createFileLogSink, logFilePath } from '#core/runtime/log-sink'
import { readSettings } from '#core/storage/settings'

import { startStandaloneApp } from '../main.js'
import { openDesktopAppWindow } from './browser-app.js'

/**
 * Parse desktop launcher CLI flags.
 *
 * @param {string[]} argv
 */
export function parseLauncherArgs(argv = []) {
  const out = {
    openWindow: true,
    trayManaged: false,
    logFile: true,
    bindHost: undefined,
    port: undefined
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--no-window') out.openWindow = false
    else if (arg === '--tray-managed') out.trayManaged = true
    else if (arg === '--no-log-file') out.logFile = false
    else if (arg === '--host' && i + 1 < argv.length) {
      out.bindHost = argv[i + 1]
      i += 1
    } else if (arg === '--port' && i + 1 < argv.length) {
      const parsed = Number(argv[i + 1])
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        out.port = parsed
      }
      i += 1
    }
  }
  return out
}

/**
 * Start the desktop-managed woolgathering runtime with single-instance protection
 * and rotating file logging.
 *
 * @param {object} [options]
 */
export async function launchDesktopRuntime(options = {}) {
  const settings = readSettings()
  const targetHost = options.bindHost ?? settings.server?.bindHost ?? '127.0.0.1'
  const targetPort = options.port ?? settings.server?.port ?? 3399

  const openWindowFn = typeof options.openWindowFn === 'function' ? options.openWindowFn : openDesktopAppWindow
  const shouldOpenWindow = options.openWindow !== false

  const logger = options.logger ?? createLogger({
    prefix: '[woolgathering:desktop]',
    sink: options.logFile === false
      ? undefined
      : createFileLogSink({ mirrorConsole: options.trayManaged !== true })
  })

  const lockRes = acquireInstanceLock({
    host: targetHost,
    port: targetPort,
    url: targetPort > 0 ? `http://${targetHost}:${targetPort}` : ''
  })

  if (!lockRes.acquired) {
    const existingUrl = lockRes.existing?.url || `http://${lockRes.existing?.host || '127.0.0.1'}:${lockRes.existing?.port || 3399}`
    logger.info(`检测到已有运行中的 woolgathering 实例 (PID ${lockRes.existing.pid}, ${existingUrl})，直接唤起控制台窗口`)
    let windowResult
    if (shouldOpenWindow) {
      windowResult = openWindowFn(existingUrl)
    }
    return {
      alreadyRunning: true,
      existing: lockRes.existing,
      url: existingUrl,
      windowResult,
      stop: async () => {}
    }
  }

  let app
  try {
    app = await startStandaloneApp({
      bindHost: options.bindHost,
      port: options.port,
      autoCheckin: options.autoCheckin,
      startTimers: options.startTimers,
      waitInitialRefresh: options.waitInitialRefresh,
      logger
    })
  } catch (error) {
    releaseInstanceLock()
    throw error
  }

  if (app.adminToken) {
    logger.registerSecret(app.adminToken)
  }

  updateInstanceLock({ host: app.host, port: app.port, url: app.url })
  logger.info(`桌面服务就绪: ${app.url} (日志: ${logFilePath()})`)

  let windowResult
  if (shouldOpenWindow) {
    try {
      windowResult = openWindowFn(app.url)
      logger.info(`已打开桌面窗口 (${windowResult.mode}${windowResult.browser ? `: ${windowResult.browser}` : ''})`)
    } catch (error) {
      logger.warn(`自动打开桌面窗口失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    try {
      await app.stop()
    } finally {
      releaseInstanceLock()
    }
  }

  return {
    alreadyRunning: false,
    app,
    host: app.host,
    port: app.port,
    url: app.url,
    logFile: logFilePath(),
    windowResult,
    stop
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  const parsed = parseLauncherArgs(process.argv.slice(2))
  launchDesktopRuntime(parsed)
    .then((runtime) => {
      if (runtime.alreadyRunning) {
        process.exit(0)
      }
      const shutdown = (reason) => {
        void runtime.stop().finally(() => {
          process.exit(0)
        })
      }
      process.once('SIGINT', () => shutdown('SIGINT'))
      process.once('SIGTERM', () => shutdown('SIGTERM'))
      if (parsed.trayManaged) {
        process.stdin.resume()
        process.stdin.once('end', () => shutdown('tray-eof'))
        process.stdin.once('close', () => shutdown('tray-close'))
      }
    })
    .catch((error) => {
      console.error(`woolgathering 桌面启动失败: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}
