#!/usr/bin/env node
/**
 * Woolgathering CLI for platform inspection, account management, login,
 * token refresh, balance queries, daily check-in, and model listing.
 *
 * Security: never emits plaintext `accessToken` or `refreshToken` to stdout,
 * stderr, or logs; scrubs all emitted lines via `redactSecrets()`.
 */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { formatWhen } from '#core/http/client'
import { createLogger, redactSecrets } from '#core/logger'
import { createCreditPool } from '#core/pool/credit-pool'
import {
  addAccount,
  getAccount,
  listAccounts,
  removeAccount
} from '#core/storage/accounts'
import {
  deleteCredential,
  getCredentialSummary,
  hasCredential,
  readCredentialSecret
} from '#core/storage/credentials'
import {
  createApiKey,
  readSettings,
  revokeApiKey
} from '#core/storage/settings'
import { getPlatform, listPlatformInfos } from '#platforms/registry'
import '#platforms/index'
import {
  awaitPendingRefreshes,
  bumpAuthGeneration
} from '#platforms/workbuddy/shared/auth'

const VALUE_FLAGS = new Set(['platform', 'label', 'id', 'name', 'rpm'])

const USAGE_TEXT = [
  '用法: woolgathering <command> [options]',
  '',
  '命令:',
  '  platforms                                           列出已注册平台及能力',
  '  account list                                        列出所有账号及凭据摘要',
  '  account add --platform <id> [--label <name>]        添加账号并登录',
  '              [--no-login] [--no-open] [--no-wait]',
  '  account login <id> [--no-open] [--no-wait]          登录指定账号',
  '  account logout <id>                                 退出账号并删除凭据',
  '  account remove <id> --yes                           删除账号及关联凭据',
  '  account refresh <id>                                强制刷新访问令牌',
  '  credits [id]                                        查询单号或全部账号余额（按平台/单位汇总）',
  '  pool [--json]                                       查看按平台/单位分组的额度池与签到状态',
  '  checkin <id|--all>                                  执行每日签到（支持单号或全量并刷新额度池）',
  '  models <id> [--refresh]                             列出账号可用模型',
  '  probe <id> [--json]                                 执行零积分模型可用性探测并持久化屏蔽不可用模型',
  '  key list                                            列出网关 API Key（不含明文）',
  '  key create --name <name> [--rpm <n>]                创建网关 API Key（明文仅展示一次）',
  '  key revoke <id> --yes                               吊销指定 API Key'
].join('\n')

/**
 * Parse CLI arguments into command, subcommand, positional arguments, and flags.
 *
 * @param {string[]} [argv]
 * @returns {{ command: string, subcommand: string, args: string[], positionals: string[], flags: Record<string, string | boolean> }}
 */
export function parseCliArgs(argv = []) {
  const positionals = []
  const flags = {}
  const list = Array.isArray(argv) ? argv : []

  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i])
    if (arg === '--') {
      for (let j = i + 1; j < list.length; j += 1) {
        positionals.push(String(list[j]))
      }
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        const key = arg.slice(2, eq)
        const value = arg.slice(eq + 1)
        if (key.length > 0) flags[key] = value
      } else {
        const key = arg.slice(2)
        if (VALUE_FLAGS.has(key)) {
          const next = list[i + 1]
          if (next !== undefined && !String(next).startsWith('--')) {
            flags[key] = String(next)
            i += 1
          } else {
            flags[key] = ''
          }
        } else if (key.length > 0) {
          flags[key] = true
        }
      }
      continue
    }
    if (arg === '-h') {
      flags.help = true
      continue
    }
    if (arg === '-y') {
      flags.yes = true
      continue
    }
    positionals.push(arg)
  }

  return {
    command: positionals[0] ?? '',
    subcommand: positionals[1] ?? '',
    args: positionals.slice(1),
    positionals,
    flags
  }
}

function makeWriter(target, fallback, secrets) {
  return (text = '') => {
    const scrubbed = redactSecrets(String(text), secrets)
    if (typeof target === 'function') {
      target(scrubbed)
      return
    }
    if (target && typeof target.write === 'function') {
      target.write(`${scrubbed}\n`)
      return
    }
    fallback(scrubbed)
  }
}

function syncKnownSecrets(secrets, logger) {
  for (const account of listAccounts()) {
    if (!hasCredential(account.id)) continue
    const secret = readCredentialSecret(account.id)
    if (!secret) continue
    if (typeof secret.accessToken === 'string' && secret.accessToken.length >= 8) {
      secrets.add(secret.accessToken)
      logger?.registerSecret?.(secret.accessToken)
    }
    if (typeof secret.refreshToken === 'string' && secret.refreshToken.length >= 8) {
      secrets.add(secret.refreshToken)
      logger?.registerSecret?.(secret.refreshToken)
    }
  }
}

function formatCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') return ''
  return Object.entries(capabilities)
    .map(([key, enabled]) => `${key}=${enabled === true ? 'on' : 'off'}`)
    .join(', ')
}

function roundCredits(value) {
  return Math.round(value * 100) / 100
}

/**
 * Execute a CLI invocation and return a numeric exit code (`0` or `1`).
 *
 * @param {string[]} [argv]
 * @param {object} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv = [], io = {}) {
  const secrets = new Set()
  const out = makeWriter(io.stdout, (line) => console.log(line), secrets)
  const outErr = makeWriter(io.stderr, (line) => console.error(line), secrets)

  const logger = io.logger ?? createLogger({
    prefix: '[woolgathering:cli]',
    level: 'warn',
    secrets,
    sink(entry) {
      if (entry.level === 'error' || entry.level === 'warn') {
        outErr(entry.message)
      } else {
        out(entry.message)
      }
    }
  })

  syncKnownSecrets(secrets, logger)

  const parsed = parseCliArgs(argv)
  const { command, subcommand, positionals, flags } = parsed

  try {
    if (flags.help === true || command === '' || command === 'help') {
      out(USAGE_TEXT)
      return 0
    }

    if (command === 'platforms') {
      const infos = listPlatformInfos()
      if (infos.length === 0) {
        out('暂无已注册平台')
        return 0
      }
      for (const info of infos) {
        out(`${info.id}\t${info.displayName}\tunit=${info.creditUnit}\t${formatCapabilities(info.capabilities)}`)
      }
      return 0
    }

    if (command === 'account') {
      if (subcommand === 'list') {
        const accounts = listAccounts()
        if (accounts.length === 0) {
          out('暂无账号')
          return 0
        }
        for (const account of accounts) {
          const summary = getCredentialSummary(account.id)
          const loggedIn = summary?.hasAccessToken === true ? 'logged-in' : 'logged-out'
          const refreshable = summary?.hasRefreshToken === true ? 'refreshable' : 'no-refresh'
          const exp = summary?.expiresAt > 0 ? formatWhen(summary.expiresAt) : '未知'
          const parts = [
            account.id,
            `platform=${account.platform}`,
            ...(account.label ? [`label=${JSON.stringify(account.label)}`] : []),
            ...(account.nickname ? [`nickname=${JSON.stringify(account.nickname)}`] : []),
            ...(account.uid ? [`uid=${account.uid}`] : []),
            `enabled=${account.enabled}`,
            `status=${loggedIn}`,
            refreshable,
            `expiresAt=${exp}`,
            ...(account.lastCheckinDay ? [`lastCheckinDay=${account.lastCheckinDay}`] : [])
          ]
          out(parts.join(' | '))
        }
        return 0
      }

      if (subcommand === 'add') {
        const platformId = typeof flags.platform === 'string' ? flags.platform.trim() : ''
        const platform = platformId.length > 0 ? getPlatform(platformId) : undefined
        if (!platform) {
          const available = listPlatformInfos().map((info) => info.id).join(', ')
          outErr(`无效或缺失 --platform（当前可用: ${available || '无'}）`)
          return 1
        }
        const label = typeof flags.label === 'string' ? flags.label : undefined
        const account = addAccount({
          platform: platformId,
          ...(label !== undefined ? { label } : {})
        })
        out(`已添加账号: ${account.id} (${account.platform})`)

        if (flags['no-login'] === true) {
          return 0
        }

        const loginRes = await platform.beginLogin(account, {
          open: flags['no-open'] !== true,
          ...(typeof io.openInBrowser === 'function' ? { openInBrowser: io.openInBrowser } : {}),
          ...(io.pollIntervalMs !== undefined ? { pollIntervalMs: io.pollIntervalMs } : {}),
          ...(io.loginTimeoutMs !== undefined ? { loginTimeoutMs: io.loginTimeoutMs } : {}),
          logger
        })
        out(`登录链接: ${loginRes.url}`)

        if (flags['no-wait'] === true) {
          return 0
        }

        const outcome = await loginRes.done
        syncKnownSecrets(secrets, logger)
        if (!outcome?.ok) {
          outErr(`登录失败: ${outcome?.reason ?? '未知原因'}`)
          return 1
        }
        out(`登录成功: ${outcome.accountId} (${outcome.nickname || outcome.uid || '已登录'})`)
        return 0
      }

      if (subcommand === 'login') {
        const id = positionals[2] ?? ''
        if (!id) {
          outErr('用法: account login <id> [--no-open] [--no-wait]')
          return 1
        }
        const account = getAccount(id)
        if (!account) {
          outErr(`账号不存在: ${id}`)
          return 1
        }
        const platform = getPlatform(account.platform)
        if (!platform) {
          outErr(`未知平台: ${account.platform}`)
          return 1
        }

        const loginRes = await platform.beginLogin(account, {
          open: flags['no-open'] !== true,
          ...(typeof io.openInBrowser === 'function' ? { openInBrowser: io.openInBrowser } : {}),
          ...(io.pollIntervalMs !== undefined ? { pollIntervalMs: io.pollIntervalMs } : {}),
          ...(io.loginTimeoutMs !== undefined ? { loginTimeoutMs: io.loginTimeoutMs } : {}),
          logger
        })
        out(`登录链接: ${loginRes.url}`)

        if (flags['no-wait'] === true) {
          return 0
        }

        const outcome = await loginRes.done
        syncKnownSecrets(secrets, logger)
        if (!outcome?.ok) {
          outErr(`登录失败: ${outcome?.reason ?? '未知原因'}`)
          return 1
        }
        out(`登录成功: ${outcome.accountId} (${outcome.nickname || outcome.uid || '已登录'})`)
        return 0
      }

      if (subcommand === 'logout') {
        const id = positionals[2] ?? ''
        if (!id) {
          outErr('用法: account logout <id>')
          return 1
        }
        const account = getAccount(id)
        if (!account) {
          outErr(`账号不存在: ${id}`)
          return 1
        }
        const platform = getPlatform(account.platform)
        if (platform && typeof platform.logout === 'function') {
          await platform.logout(account, { logger })
        } else {
          bumpAuthGeneration(id)
          deleteCredential(id)
        }
        out(`已退出账号并清理凭据: ${id}`)
        return 0
      }

      if (subcommand === 'remove') {
        const id = positionals[2] ?? ''
        if (!id) {
          outErr('用法: account remove <id> --yes')
          return 1
        }
        if (flags.yes !== true) {
          outErr('删除账号需要显式传入确认参数 --yes')
          return 1
        }
        const account = getAccount(id)
        if (!account) {
          outErr(`账号不存在: ${id}`)
          return 1
        }
        bumpAuthGeneration(id)
        const platform = getPlatform(account.platform)
        if (platform && typeof platform.logout === 'function') {
          await platform.logout(account, { logger })
        } else {
          deleteCredential(id)
        }
        deleteCredential(id)
        removeAccount(id)
        out(`已删除账号及凭据: ${id}`)
        return 0
      }

      if (subcommand === 'refresh') {
        const id = positionals[2] ?? ''
        if (!id) {
          outErr('用法: account refresh <id>')
          return 1
        }
        const account = getAccount(id)
        if (!account) {
          outErr(`账号不存在: ${id}`)
          return 1
        }
        const platform = getPlatform(account.platform)
        if (!platform) {
          outErr(`未知平台: ${account.platform}`)
          return 1
        }
        const res = await platform.refreshToken(account, { force: true, logger })
        syncKnownSecrets(secrets, logger)
        if (!res?.refreshed) {
          outErr(`刷新失败 (${id}): ${res?.reason ?? '未知原因'}`)
          return 1
        }
        out(`刷新成功: ${id}`)
        return 0
      }

      outErr(`未知 account 子命令: ${subcommand || '(空)'}`)
      outErr(USAGE_TEXT)
      return 1
    }

    if (command === 'credits') {
      const targetId = positionals[1]
      if (targetId !== undefined && targetId.length > 0) {
        const account = getAccount(targetId)
        if (!account) {
          outErr(`账号不存在: ${targetId}`)
          return 1
        }
        const platform = getPlatform(account.platform)
        if (!platform) {
          outErr(`未知平台: ${account.platform}`)
          return 1
        }
        const res = await platform.getCredits(account, { logger })
        syncKnownSecrets(secrets, logger)
        if (!res?.ok) {
          outErr(`查询余额失败 (${account.id}): ${res?.reason ?? '未知原因'}`)
          return 1
        }
        const unit = res.unit || platform.creditUnit || 'credits'
        const remaining = typeof res.remaining === 'number' ? res.remaining : (typeof res.total === 'number' ? res.total : 0)
        const daily = typeof res.daily === 'number' ? res.daily : 0
        out(`${account.id} [${account.platform}/${unit}]: remaining=${remaining}, daily=${daily}`)
        return 0
      }

      const accounts = listAccounts()
      if (accounts.length === 0) {
        out('暂无账号')
        return 0
      }

      const groups = new Map()
      for (const account of accounts) {
        const platform = getPlatform(account.platform)
        if (!platform) {
          outErr(`账号 ${account.id}: 未知平台 ${account.platform}`)
          continue
        }
        try {
          const res = await platform.getCredits(account, { logger })
          syncKnownSecrets(secrets, logger)
          if (!res?.ok) {
            outErr(`账号 ${account.id} (${account.platform}): 查询失败 — ${res?.reason ?? '未知原因'}`)
            continue
          }
          const unit = res.unit || platform.creditUnit || 'credits'
          const remaining = typeof res.remaining === 'number' ? res.remaining : (typeof res.total === 'number' ? res.total : 0)
          const daily = typeof res.daily === 'number' ? res.daily : 0
          out(`${account.id} [${account.platform}/${unit}]: remaining=${remaining}, daily=${daily}`)
          const groupKey = `${account.platform}/${unit}`
          const current = groups.get(groupKey) ?? { platform: account.platform, unit, total: 0, count: 0 }
          current.total = roundCredits(current.total + remaining)
          current.count += 1
          groups.set(groupKey, current)
        } catch (error) {
          outErr(`账号 ${account.id} (${account.platform}): 查询异常 — ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      if (groups.size > 0) {
        out('分组汇总:')
        for (const [groupKey, group] of groups) {
          out(`  ${groupKey}: ${group.total} ${group.unit} (${group.count} 个账号)`)
        }
      }
      return 0
    }

    if (command === 'pool') {
      const pool = createCreditPool({
        getPlatform,
        logger,
        autoCheckin: false
      })
      const snap = await pool.refresh({ force: true })
      syncKnownSecrets(secrets, logger)

      if (flags.json === true) {
        out(JSON.stringify(snap, null, 2))
        return 0
      }

      const groupEntries = Object.entries(snap.groups)
      if (groupEntries.length === 0) {
        out('暂无账号')
        return 0
      }

      for (const [groupKey, group] of groupEntries) {
        const mixedTag = group.mixedUnits ? ' [多单位警告]' : ''
        out(`[${groupKey}] 总计=${group.total} ${group.unit} (daily=${group.daily}) | 就绪 ${group.readyCount}/${group.accountCount}${mixedTag}`)
        for (const acc of group.accounts) {
          const bal = acc.ok
            ? `${acc.remaining} ${acc.unit} (daily=${acc.daily})`
            : `— (${acc.reason || acc.status})`
          let checkinText = ''
          if (acc.checkin?.supported === true) {
            if (acc.checkin.todayCheckedIn === true) {
              checkinText = ` | 签到=已签到(连续${acc.checkin.streakDays}天)`
            } else if (acc.checkin.active === true) {
              checkinText = ' | 签到=今日未签到'
            } else if (acc.checkin.lastClaimReason) {
              checkinText = ` | 签到=${acc.checkin.lastClaimReason}`
            } else {
              checkinText = ' | 签到=未知'
            }
          }
          out(`  - ${acc.id} (${acc.label}) | status=${acc.status} | ${bal}${checkinText}`)
        }
      }
      return 0
    }

    if (command === 'checkin') {
      const id = positionals[1] ?? ''
      if (flags.all === true || id === 'all') {
        const pool = createCreditPool({
          getPlatform,
          logger,
          autoCheckin: false
        })
        const outcomes = await pool.runAutoCheckin('手动批量')
        syncKnownSecrets(secrets, logger)
        if (outcomes.length === 0) {
          out('没有可签到的已登录账号')
          return 0
        }
        let failures = 0
        for (const item of outcomes) {
          if (item.result === 'claimed') {
            out(`签到成功 (${item.accountId}): 获得 ${item.credit ?? 0} 积分，连续签到 ${item.streakDays ?? 0} 天`)
          } else if (item.result === 'already') {
            out(`今日已签到 (${item.accountId}): ${item.reason || '今天已签到'}`)
          } else if (item.result === 'inactive') {
            out(`暂无签到活动 (${item.accountId}): ${item.reason}`)
          } else {
            failures += 1
            outErr(`签到失败 (${item.accountId}): ${item.reason || '未知原因'}`)
          }
        }
        const snap = pool.snapshot()
        const groupEntries = Object.entries(snap.groups)
        if (groupEntries.length > 0) {
          out('刷新后分组汇总:')
          for (const [groupKey, group] of groupEntries) {
            out(`  ${groupKey}: ${group.total} ${group.unit} (就绪 ${group.readyCount}/${group.accountCount})`)
          }
        }
        return failures === outcomes.length ? 1 : 0
      }

      if (!id) {
        outErr('用法: checkin <id|--all>')
        return 1
      }
      const account = getAccount(id)
      if (!account) {
        outErr(`账号不存在: ${id}`)
        return 1
      }
      const platform = getPlatform(account.platform)
      if (!platform) {
        outErr(`未知平台: ${account.platform}`)
        return 1
      }
      if (typeof platform.checkin !== 'function' || platform.capabilities?.checkin === false) {
        out(`账号 ${account.id} (${account.platform}) 不支持签到`)
        return 0
      }
      const res = await platform.checkin(account, { logger })
      syncKnownSecrets(secrets, logger)
      if (res?.supported === false) {
        out(`账号 ${account.id} (${account.platform}) 不支持签到`)
        return 0
      }
      if (res?.claimed === true) {
        out(`签到成功 (${account.id}): 获得 ${res.credit ?? 0} 积分，连续签到 ${res.streakDays ?? 0} 天`)
        return 0
      }
      if (res?.already === true) {
        out(`今日已签到 (${account.id}): ${res.reason ?? '今天已签到'}`)
        return 0
      }
      outErr(`签到失败 (${account.id}): ${res?.reason ?? '未知原因'}`)
      return 1
    }

    if (command === 'key') {
      if (subcommand === 'list') {
        const keys = readSettings().apiKeys ?? []
        if (keys.length === 0) {
          out('暂无 API Key')
          return 0
        }
        for (const item of keys) {
          const rpmText = typeof item.rateLimitRpm === 'number' ? ` | rpm=${item.rateLimitRpm}` : ''
          out(`${item.id} | name="${item.name}" | prefix=${item.prefix}... | enabled=${item.enabled}${rpmText} | createdAt=${formatWhen(item.createdAt)}`)
        }
        return 0
      }

      if (subcommand === 'create') {
        const name = typeof flags.name === 'string' && flags.name.trim().length > 0
          ? flags.name.trim()
          : (positionals[2] ?? '').trim()
        if (!name) {
          outErr('用法: key create --name <name> [--rpm <n>]')
          return 1
        }
        let rateLimitRpm
        if (typeof flags.rpm === 'string' && flags.rpm.trim().length > 0) {
          const parsed = Number.parseInt(flags.rpm.trim(), 10)
          if (!Number.isInteger(parsed) || parsed < 1) {
            outErr('--rpm 必须是大于等于 1 的整数')
            return 1
          }
          rateLimitRpm = parsed
        }
        const { keyRecord, plaintextKey } = createApiKey(name, rateLimitRpm !== undefined ? { rateLimitRpm } : {})
        out(`已创建 API Key: id=${keyRecord.id}, name="${keyRecord.name}"${rateLimitRpm ? `, rpm=${rateLimitRpm}` : ''}`)
        // Plaintext API key is displayed ONCE on creation per contract (never logged or stored).
        const rawLine = `API Key (仅显示一次，请妥善保存): ${plaintextKey}`
        if (typeof io.stdout === 'function') io.stdout(rawLine)
        else if (io.stdout && typeof io.stdout.write === 'function') io.stdout.write(`${rawLine}\n`)
        else console.log(rawLine)
        return 0
      }

      if (subcommand === 'revoke') {
        const id = positionals[2] ?? ''
        if (!id) {
          outErr('用法: key revoke <id> --yes')
          return 1
        }
        if (flags.yes !== true) {
          outErr('吊销 API Key 需要显式传入 --yes')
          return 1
        }
        const res = revokeApiKey(id)
        if (!res.revoked) {
          outErr(`API Key 不存在: ${id}`)
          return 1
        }
        out(`已吊销 API Key: ${id}`)
        return 0
      }

      outErr(`未知 key 子命令: ${subcommand || '(空)'}`)
      outErr(USAGE_TEXT)
      return 1
    }

    if (command === 'models') {
      const id = positionals[1] ?? ''
      if (!id) {
        outErr('用法: models <id> [--refresh]')
        return 1
      }
      const account = getAccount(id)
      if (!account) {
        outErr(`账号不存在: ${id}`)
        return 1
      }
      const platform = getPlatform(account.platform)
      if (!platform) {
        outErr(`未知平台: ${account.platform}`)
        return 1
      }
      const models = await platform.listModels(account, { refresh: flags.refresh === true, logger })
      syncKnownSecrets(secrets, logger)
      if (!Array.isArray(models) || models.length === 0) {
        out(`暂无可用模型 (${account.id})`)
        return 0
      }
      for (const model of models) {
        const modalities = Array.isArray(model.inputModalities) ? model.inputModalities.join(',') : 'text'
        const parts = [
          model.id,
          ...(model.name && model.name !== model.id ? [`name=${model.name}`] : []),
          ...(model.credits ? [`credits=${model.credits}`] : []),
          ...(typeof model.contextWindow === 'number' ? [`context=${model.contextWindow}`] : []),
          `input=${modalities}`
        ]
        out(parts.join(' | '))
      }
      return 0
    }

    if (command === 'probe') {
      const id = positionals[1] ?? ''
      if (!id) {
        outErr('用法: probe <id> [--json]')
        return 1
      }
      const account = getAccount(id)
      if (!account) {
        outErr(`账号不存在: ${id}`)
        return 1
      }
      if (!hasCredential(account.id)) {
        outErr(`账号未登录: ${id}`)
        return 1
      }
      const platform = getPlatform(account.platform)
      if (!platform || typeof platform.sweepModels !== 'function') {
        outErr(`平台 ${account.platform} 不支持零积分可用性探测`)
        return 1
      }
      const models = await platform.listModels(account, { refresh: true, logger })
      const ids = (models ?? []).map((m) => m.id).filter((mid) => typeof mid === 'string' && mid.length > 0)
      if (ids.length === 0) {
        out(`账号 ${account.id} 当前未拉取到模型目录`)
        return 0
      }
      const sweep = await platform.sweepModels(account, ids, { logger })
      syncKnownSecrets(secrets, logger)
      const results = Array.isArray(sweep?.results) ? sweep.results : []
      const available = []
      const warn = []
      const unavailable = []
      for (const item of results) {
        const st = item?.state
        if (st === 'dead' || st === 'denied' || st === 'blocked' || st === 'auth' || st === 'down') {
          unavailable.push(item)
        } else if (st === 'busy' || st === 'throttled' || st === 'noquota') {
          warn.push(item)
        } else {
          available.push(item)
        }
      }
      if (flags.json === true) {
        out(JSON.stringify({
          accountId: account.id,
          platform: account.platform,
          total: results.length,
          availableCount: available.length,
          warnCount: warn.length,
          unavailableCount: unavailable.length,
          available: available.map((r) => ({ id: r.id, state: r.state, ms: r.ms })),
          warn: warn.map((r) => ({ id: r.id, state: r.state, detail: r.detail, ms: r.ms })),
          unavailable: unavailable.map((r) => ({ id: r.id, state: r.state, detail: r.detail, ms: r.ms }))
        }, null, 2))
        return 0
      }
      out(`账号 ${account.id} (${account.platform}) 零积分探测完成: 共 ${results.length} 个 | 可用 ${available.length} | 繁忙/限额 ${warn.length} | 不可用 ${unavailable.length}`)
      if (unavailable.length > 0) {
        out('不可用模型（已自动从 /v1/models 过滤）:')
        for (const item of unavailable) {
          out(`  - ${item.id} [${item.state}] ${item.detail || ''}`.trimEnd())
        }
      }
      if (warn.length > 0) {
        out('繁忙 / 临时限额模型:')
        for (const item of warn) {
          out(`  - ${item.id} [${item.state}] ${item.detail || ''}`.trimEnd())
        }
      }
      return 0
    }

    outErr(`未知命令: ${command}`)
    outErr(USAGE_TEXT)
    return 1
  } catch (error) {
    outErr(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    await awaitPendingRefreshes().catch(() => {})
  }
}

const isMain = typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(redactSecrets(error instanceof Error ? error.message : String(error)))
      process.exitCode = 1
    })
}
