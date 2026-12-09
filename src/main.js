#!/usr/bin/env node
/**
 * Standalone entry point for woolgathering.
 *
 * Boots the unit-grouped `CreditPool` (background balance polling + startup/
 * midnight check-in), the loopback-only OpenAI-compatible HTTP gateway
 * (`/v1/*`, `/health`), and optionally the local Web UI + CSRF-protected
 * Admin API (`/`, `/admin/api/*`) on the exact same single port (`127.0.0.1:3399`).
 *
 * Headless cloud/VM mode:
 *   node src/main.js --no-web --log-file --single-instance
 */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createLogger } from '#core/logger'
import { createCreditPool } from '#core/pool/credit-pool'
import {
  acquireInstanceLock,
  releaseInstanceLock,
  updateInstanceLock
} from '#core/runtime/instance-lock'
import { createFileLogSink, logFilePath } from '#core/runtime/log-sink'
import { readSettings } from '#core/storage/settings'
import { createGatewayServer } from '#gateway/server'
import '#platforms/index'
import { getPlatform, listPlatforms } from '#platforms/registry'
import { awaitPendingRefreshes } from '#platforms/workbuddy/shared/auth'
import { createWebHandler } from '#web/index'

/**
 * Parse CLI arguments for `src/main.js`.
 *
 * @param {string[]} [argv]
 * @returns {{ enableWeb: boolean, logFile: boolean, singleInstance: boolean, autoCheckin: boolean, bindHost?: string, port?: number }}
 */
export function parseMainArgs(argv = []) {
  const out = {
    enableWeb: true,
    logFile: false,
    singleInstance: false,
    autoCheckin: true,
    bindHost: undefined,
    port: undefined
  }
  const list = Array.isArray(argv) ? argv : []
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i])
    if (arg === '--no-web' || arg === '--headless') {
      out.enableWeb = false
    } else if (arg === '--log-file') {
      out.logFile = true
    } else if (arg === '--single-instance') {
      out.singleInstance = true
    } else if (arg === '--no-auto-checkin') {
      out.autoCheckin = false
    } else if (arg === '--host' && i + 1 < list.length) {
      out.bindHost = String(list[i + 1]).trim()
      i += 1
    } else if (arg.startsWith('--host=')) {
      out.bindHost = arg.slice('--host='.length).trim()
    } else if (arg === '--port' && i + 1 < list.length) {
      const parsed = Number(list[i + 1])
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        out.port = parsed
      }
      i += 1
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length))
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        out.port = parsed
      }
    }
  }
  return out
}

/**
 * Start the standalone woolgathering runtime (pool + OpenAI gateway + optional Web UI).
 *
 * @param {object} [options]
 * @param {string} [options.bindHost]
 * @param {number} [options.port]
 * @param {boolean} [options.allowNonLoopback]
 * @param {boolean} [options.autoCheckin]
 * @param {boolean} [options.startTimers]
 * @param {boolean} [options.waitInitialRefresh]
 * @param {boolean} [options.enableWeb]
 * @param {boolean} [options.logFile]
 * @param {boolean} [options.mirrorConsole]
 * @param {boolean} [options.singleInstance]
 * @param {string} [options.adminToken]
 * @param {number[]} [options.retryDelaysMs]
 * @param {object} [options.logger]
 * @param {Function} [options.extraHandler]
 */
export async function startStandaloneApp(options = {}) {
  const logger = options.logger ?? createLogger({
    prefix: '[woolgathering]',
    ...(options.logFile === true
      ? { sink: createFileLogSink({ mirrorConsole: options.mirrorConsole !== false }) }
      : {})
  })

  const settings = readSettings()
  const requestedHost = typeof options.bindHost === 'string' && options.bindHost.trim().length > 0
    ? options.bindHost.trim()
    : (settings.server?.bindHost || '127.0.0.1')
  const requestedPort = typeof options.port === 'number' && Number.isInteger(options.port) && options.port >= 0
    ? options.port
    : (settings.server?.port ?? 3399)

  let ownsLock = false
  if (options.singleInstance === true) {
    const lockRes = acquireInstanceLock({
      host: requestedHost,
      port: requestedPort,
      url: requestedPort > 0 ? `http://${requestedHost}:${requestedPort}` : ''
    })
    if (!lockRes.acquired) {
      const existingUrl = lockRes.existing?.url || `http://${lockRes.existing?.host || '127.0.0.1'}:${lockRes.existing?.port || 3399}`
      logger.info(`检测到已有运行中的 woolgathering 实例 (PID ${lockRes.existing.pid}, ${existingUrl})，跳过重复启动`)
      return {
        alreadyRunning: true,
        existing: lockRes.existing,
        host: lockRes.existing?.host || requestedHost,
        port: lockRes.existing?.port || requestedPort,
        url: existingUrl,
        stop: async () => {}
      }
    }
    ownsLock = true
  }

  let pool
  let gateway
  let web
  let bound
  try {
    pool = createCreditPool({
      getPlatform,
      logger: logger.child('pool'),
      autoCheckin: options.autoCheckin !== false
    })

    if (options.waitInitialRefresh === true) {
      await pool.refresh({ force: true }).catch((error) => {
        logger.warn(`启动初始额度刷新失败: ${error instanceof Error ? error.message : String(error)}`)
      })
    } else {
      void pool.refresh({ force: true }).catch(() => {})
    }

    if (options.startTimers !== false) {
      pool.start()
    }

    web = options.enableWeb === false
      ? undefined
      : createWebHandler({
          pool,
          getPlatform,
          listPlatforms,
          adminToken: options.adminToken,
          logger: logger.child('web')
        })

    if (web?.adminToken) {
      logger.registerSecret(web.adminToken)
    }

    const extraHandler = web && typeof options.extraHandler === 'function'
      ? async (req, res, url) => {
          if (await options.extraHandler(req, res, url)) return true
          return web.handler(req, res, url)
        }
      : (options.extraHandler ?? web?.handler)

    gateway = createGatewayServer({
      pool,
      getPlatform,
      listPlatforms,
      bindHost: options.bindHost,
      port: options.port,
      allowNonLoopback: options.allowNonLoopback,
      retryDelaysMs: options.retryDelaysMs,
      logger: logger.child('gateway'),
      extraHandler
    })

    bound = await gateway.start()
    if (ownsLock) {
      updateInstanceLock({ host: bound.host, port: bound.port, url: bound.url })
    }
  } catch (error) {
    pool?.stop?.()
    if (ownsLock) releaseInstanceLock()
    throw error
  }

  const latestSettings = readSettings()
  if ((latestSettings.apiKeys ?? []).filter((k) => k.enabled).length === 0) {
    logger.warn(
      web
        ? '当前尚未配置启用的 API Key，可在 Web 控制台创建或运行: node src/cli.js key create --name default'
        : '当前尚未配置启用的 API Key，请运行: node src/cli.js key create --name opencode'
    )
  }

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    try {
      pool.stop()
      await gateway.stop()
      await awaitPendingRefreshes().catch(() => {})
    } finally {
      if (ownsLock) releaseInstanceLock()
    }
  }

  return {
    alreadyRunning: false,
    pool,
    gateway,
    webEnabled: Boolean(web),
    ...(web ? { adminToken: web.adminToken } : {}),
    ...(options.logFile === true ? { logFile: logFilePath() } : {}),
    host: bound.host,
    port: bound.port,
    url: bound.url,
    stop
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  const parsed = parseMainArgs(process.argv.slice(2))
  const logger = createLogger({
    prefix: '[woolgathering]',
    ...(parsed.logFile ? { sink: createFileLogSink({ mirrorConsole: true }) } : {})
  })
  startStandaloneApp({
    ...parsed,
    logger
  })
    .then((app) => {
      if (app.alreadyRunning) {
        process.exit(0)
      }
      const modeDesc = app.webEnabled
        ? 'Web UI: /, OpenAI Gateway: /v1, Health: /health'
        : '无头模式: OpenAI Gateway: /v1, Health: /health (Web UI 已关闭)'
      logger.info(`服务就绪: ${app.url} (${modeDesc})${app.logFile ? ` [日志: ${app.logFile}]` : ''}`)
      const shutdown = (signalName) => {
        logger.info(`收到 ${signalName}，正在优雅关闭...`)
        void app.stop().finally(() => {
          process.exit(0)
        })
      }
      process.once('SIGINT', () => shutdown('SIGINT'))
      process.once('SIGTERM', () => shutdown('SIGTERM'))
    })
    .catch((error) => {
      logger.error(`启动失败: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}
